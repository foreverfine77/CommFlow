import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { RoutingDiagnostics } from './routing-diagnostics.mjs';
import { schedule, simulate, traffic } from './simulation.mjs';
import { random, shuffle, topology } from './topology.mjs';

const output = new URL('./results/', import.meta.url);
const long = { warmup: 750, block: 600 };
const steps = long.warmup + 3 * long.block;
const maxRate = 56;
const period = 4;
const policies = ['uniform', 'full'];
const arms = ['baseline', 'bridge', 'nonbridge'];
const groupKey = (seed, edges, share, policy, rate) => `${seed}/${edges}/${share}/${policy}/${rate}`;

async function readCsv(name) {
  const [header, ...lines] = (await readFile(new URL(name, output), 'utf8')).trim().split(/\r?\n/);
  const columns = header.split(',');
  return lines.map(line => Object.fromEntries(line.split(',').map((value, i) => [columns[i], value])));
}

function toCsv(rows) {
  const columns = Object.keys(rows[0]);
  return [columns.join(','), ...rows.map(row => columns.map(column => row[column] ?? '').join(','))].join('\n') + '\n';
}

export function assignService(graph) {
  const { seed, crossEdges, nodes, n, size, bridge, degree } = graph;
  const draw = random(seed + 9887 + crossEdges);
  const cycles = {
    bridge: Array.from({ length: period }, () => new Uint8Array(n).fill(1)),
    nonbridge: Array.from({ length: period }, () => new Uint8Array(n).fill(1)),
  };
  const assignments = [];
  for (const community of [0, 1]) {
    const side = shuffle(nodes.filter(node => Math.floor(node / size) === community), draw);
    const recipients = side.filter(node => bridge[node] > 0).sort((a, b) => degree[b] - degree[a]);
    const available = side.filter(node => bridge[node] === 0);
    const receivers = recipients.map(node => {
      let nearest = 0;
      for (let i = 1; i < available.length; i++) {
        if (Math.abs(degree[available[i]] - degree[node]) < Math.abs(degree[available[nearest]] - degree[node])) nearest = i;
      }
      return available.splice(nearest, 1)[0];
    });
    const donors = available.slice(0, recipients.length);
    const offset = draw(period);
    for (const [i, recipient] of recipients.entries()) {
      const phase = (i + offset) % period;
      const control = receivers[i];
      const donor = donors[i];
      cycles.bridge[phase][recipient] = 2;
      cycles.nonbridge[phase][control] = 2;
      cycles.bridge[phase][donor] = 0;
      cycles.nonbridge[phase][donor] = 0;
      assignments.push({ seed, crossEdges, community, phase, bridgeRecipient: recipient, nonbridgeRecipient: control,
        donor, bridgeDegree: degree[recipient], nonbridgeDegree: degree[control], donorDegree: degree[donor] });
    }
  }
  if (new Set(assignments.flatMap(row => [row.bridgeRecipient, row.nonbridgeRecipient, row.donor])).size !== 3 * assignments.length) {
    throw new Error('A service transfer reused a node');
  }
  return { cycles, assignments };
}

function metrics(result) {
  return { congested: result.congested, growth: result.growth, backlog: result.totals.at(-1),
    bridgeBacklog: result.backlogByGroup.bridge, throughput: result.throughput, cohortDelay: result.cohortDelay,
    cohortCompletion: result.cohortCompletion, extraHops: result.extraHops,
    misrouteFraction: result.misrouteFraction, localCostGap: result.localCostGap };
}

const firstConsecutive = series => series.findIndex((row, i) => row.congested && series[i + 1]?.congested);

async function run() {
  const [referenceThresholds, reference] = await Promise.all([readCsv('freshness-thresholds.csv'), readCsv('freshness-reference.csv')]);
  const prior = new Map(reference.map(row => [groupKey(row.seed, row.crossEdges, row.crossShare, row.policy, row.rate), row]));
  const assignments = [];
  const thresholds = [];
  const scan = [];
  const fixedLoad = [];
  const scenarios = new Map();
  let confirmedAllOnes = false;
  for (const row of referenceThresholds) {
    const { seed, crossEdges, crossShare, uniformFirst, freshFirst } = Object.fromEntries(
      ['seed', 'crossEdges', 'crossShare', 'uniformFirst', 'freshFirst'].map(key => [key, Number(row[key])]));
    if (uniformFirst < 2 || freshFirst < 2) throw new Error('Missing reference threshold');
    const id = { seed, crossEdges, crossShare };
    const graphKey = `${seed}/${crossEdges}`;
    if (!scenarios.has(graphKey)) {
      const graph = topology(seed, crossEdges);
      const service = assignService(graph);
      const reads = Object.fromEntries(policies.map(policy => {
        const budget = policy === 'full' ? graph.n : 12;
        return [policy, schedule(graph, budget, 'uniform', seed + 513 * budget, steps)];
      }));
      scenarios.set(graphKey, { graph, reads, cycles: service.cycles });
      assignments.push(...service.assignments);
    }
    const { graph, reads, cycles } = scenarios.get(graphKey);
    const packets = traffic(graph, steps, maxRate, crossShare, seed + 6500);
    for (const policy of policies) {
      const budget = policy === 'full' ? graph.n : 12;
      const baselineThreshold = policy === 'full' ? freshFirst : uniformFirst;
      for (const arm of arms) {
        const dimension = { ...id, policy, budget, arm };
        const simulatePoint = (rate, diagnostics, serviceCycle = cycles[arm]) => {
          const result = simulate(graph, packets, reads[policy], { ...long, rate, budget, diagnostics, serviceCycle });
          if (policy === 'full' && result.misrouteFraction !== 0) throw new Error('Full information selected a worse next hop');
          return { ...dimension, rate, ...metrics(result) };
        };
        for (const [point, rate] of [['near', uniformFirst - 1], ['onset', uniformFirst]]) {
          const diagnostics = new RoutingDiagnostics(graph);
          const result = simulatePoint(rate, diagnostics);
          if (arm === 'baseline') {
            const saved = prior.get(groupKey(seed, crossEdges, crossShare, policy, rate));
            const keys = ['growth', 'backlog', 'cohortDelay', 'misrouteFraction'];
            if (!saved || keys.some(key => result[key] !== Number(saved[key]))) throw new Error('Baseline replay differs');
            if (!confirmedAllOnes) {
              const explicit = simulatePoint(rate, undefined, [new Uint8Array(graph.n).fill(1)]);
              if (JSON.stringify(explicit) !== JSON.stringify(result)) throw new Error('Explicit all-ones service changed the baseline');
              confirmedAllOnes = true;
            }
          }
          fixedLoad.push({ ...result, point, ...diagnostics.summary() });
        }
        const minimum = Math.max(1, baselineThreshold - 3);
        const maximum = Math.min(maxRate, baselineThreshold + 5);
        const series = [];
        for (let rate = minimum; rate <= maximum; rate++) series.push(simulatePoint(rate));
        for (let rate = minimum - 1; rate >= 1 && series[0].congested; rate--) series.unshift(simulatePoint(rate));
        for (let rate = maximum + 1; rate <= maxRate && firstConsecutive(series) === -1; rate++) series.push(simulatePoint(rate));
        const index = firstConsecutive(series);
        const estimate = series[index]?.rate ?? null;
        if (arm === 'baseline' && estimate !== baselineThreshold) throw new Error('Reference threshold was not reproduced');
        thresholds.push({ ...dimension, baselineThreshold, estimate,
          previous: index > 0 && !series[index - 1].congested ? series[index - 1].rate : null,
          difference: estimate === null ? null : estimate - baselineThreshold });
        scan.push(...series);
      }
    }
    console.log(`${seed}/${crossEdges}/${crossShare}: ${thresholds.slice(-6).map(result => result.estimate).join('/')}`);
  }
  await Promise.all([
    writeFile(new URL('capacity-assignments.csv', output), toCsv(assignments)),
    writeFile(new URL('capacity-thresholds.csv', output), toCsv(thresholds)),
    writeFile(new URL('capacity-scans.csv', output), toCsv(scan)),
    writeFile(new URL('capacity-fixed-load.csv', output), toCsv(fixedLoad)),
  ]);
  console.log({ scenarios: referenceThresholds.length, scanRuns: scan.length, fixedLoadRuns: fixedLoad.length });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await run();
