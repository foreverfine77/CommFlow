import { readFile, writeFile } from 'node:fs/promises';
import { topology } from './topology.mjs';
import { schedule, simulate, traffic } from './simulation.mjs';

const output = new URL('./results/', import.meta.url);
const budget = 12;
const phase = { warmup: 750, block: 600 };
const steps = phase.warmup + 3 * phase.block;
const maxRate = 56;
const caliper = Math.log(1.3);
const metrics = ['growth', 'cohortDelay', 'cohortCompletion', 'extraHops', 'misrouteFraction', 'localCostGap'];

// Experiment CSVs use comma-free values and have a single header row.
async function readCsv(name) {
  const [header, ...lines] = (await readFile(new URL(name, output), 'utf8')).trim().split(/\r?\n/);
  const columns = header.split(',');
  return lines.map(line => Object.fromEntries(line.split(',').map((value, i) => [columns[i], value])));
}

function toCsv(rows, columns = Object.keys(rows[0])) {
  return [columns.join(','), ...rows.map(row => columns.map(column => row[column] ?? '').join(','))].join('\n') + '\n';
}

function match(graph) {
  const { nodes, bridge, degree, betweenness, size } = graph;
  const logScore = Array.from(betweenness, Math.log1p);
  const strata = new Map();
  for (const node of nodes) {
    const key = `${Math.floor(node / size)}/${degree[node]}`;
    if (!strata.has(key)) strata.set(key, { bridges: [], controls: [] });
    const stratum = strata.get(key);
    (bridge[node] ? stratum.bridges : stratum.controls).push(node);
  }
  const result = [];
  const byScore = (a, b) => logScore[a] - logScore[b] || a - b;
  for (const { bridges, controls } of strata.values()) {
    if (!bridges.length || !controls.length) continue;
    bridges.sort(byScore);
    controls.sort(byScore);
    const empty = { count: 0, cost: 0, pairs: [] };
    const table = Array.from({ length: bridges.length + 1 }, () => Array(controls.length + 1).fill(empty));
    const better = (a, b) => a.count > b.count || (a.count === b.count && a.cost < b.cost);
    // With absolute gaps on a sorted scale, crossing pairs can be uncrossed without raising the gaps' sum.
    for (let i = 1; i <= bridges.length; i++) {
      for (let j = 1; j <= controls.length; j++) {
        let best = table[i - 1][j];
        if (better(table[i][j - 1], best)) best = table[i][j - 1];
        const a = bridges[i - 1];
        const b = controls[j - 1];
        const gap = Math.abs(logScore[a] - logScore[b]);
        if (gap <= caliper) {
          const previous = table[i - 1][j - 1];
          const paired = { count: previous.count + 1, cost: previous.cost + gap, pairs: [...previous.pairs, [a, b]] };
          if (better(paired, best)) best = paired;
        }
        table[i][j] = best;
      }
    }
    result.push(...table[bridges.length][controls.length].pairs);
  }
  if (new Set(result.flat()).size !== 2 * result.length) throw new Error('Invalid matched groups');
  return result;
}

const [thresholds, previous] = await Promise.all([readCsv('thresholds.csv'), readCsv('delayed.csv')]);
const key = (seed, crossEdges, crossShare) => `${seed}/${crossEdges}/${crossShare}`;
const limits = new Map(thresholds.filter(row => row.policy === 'uniform' && Number(row.budget) === budget)
  .map(row => [key(row.seed, row.crossEdges, row.crossShare), Number(row.first)]));
const baselines = new Map(previous.filter(row => row.policy === 'uniform')
  .map(row => [`${key(row.seed, row.crossEdges, row.crossShare)}/${row.rate}`, row]));
const graphKeys = [...new Set(thresholds.map(row => `${row.seed}/${row.crossEdges}`))];
const matchingRows = [];
const outcomeRows = [];
const coverageRows = [];
let checkedBaseline = false;
for (const graphKey of graphKeys) {
  const [seed, crossEdges] = graphKey.split('/').map(Number);
  const graph = topology(seed, crossEdges);
  const pairs = match(graph);
  coverageRows.push({ seed, crossEdges, bridgeNodes: graph.groups.bridge.length, pairs: pairs.length });
  if (pairs.length === 0) {
    console.log(`${graphKey} has no eligible matches`);
    continue;
  }
  const bridgeGroup = pairs.map(pair => pair[0]);
  const controlGroup = pairs.map(pair => pair[1]);
  graph.groups.matchedBridge = bridgeGroup;
  graph.groups.matchedControl = controlGroup;
  for (const [bridgeNode, controlNode] of pairs) {
    matchingRows.push({ seed, crossEdges, community: Math.floor(bridgeNode / graph.size), bridgeNode, controlNode,
      degree: graph.degree[bridgeNode], bridgeBetweenness: graph.betweenness[bridgeNode],
      controlBetweenness: graph.betweenness[controlNode],
      betweennessRatio: (1 + graph.betweenness[bridgeNode]) / (1 + graph.betweenness[controlNode]) });
  }
  const reads = schedule(graph, budget, 'uniform', seed + 513 * budget, steps);
  const fixedRate = limits.get(key(seed, crossEdges, 90)) - 1;
  for (const crossShare of [10, 90]) {
    const trafficKey = key(seed, crossEdges, crossShare);
    const limit = limits.get(trafficKey);
    if (!limit || !fixedRate) throw new Error(`Missing reference threshold for ${trafficKey}`);
    const packets = traffic(graph, steps, maxRate, crossShare, seed + 6500);
    const points = [['near', limit - 1], ['onset', limit]];
    if (crossShare === 10) points.push(['fixed', fixedRate]);
    for (const [point, rate] of points) {
      const config = { ...phase, rate, budget };
      const saved = baselines.get(`${trafficKey}/${rate}`);
      let baseline = saved;
      // Check direct replay once before reusing the full sweep's exact matched baselines.
      if (!saved || !checkedBaseline) {
        baseline = simulate(graph, packets, reads, config);
        if (saved) {
          if (metrics.some(metric => baseline[metric] !== Number(saved[metric]))) throw new Error('Baseline replay differs');
          checkedBaseline = true;
        }
      }
      const delayedBridge = simulate(graph, packets, reads, { ...config, delayed: 'matchedBridge' });
      const delayedControl = simulate(graph, packets, reads, { ...config, delayed: 'matchedControl' });
      const row = { seed, crossEdges, crossShare, point, rate, budget, pairs: pairs.length };
      for (const metric of metrics) {
        row[`${metric}Baseline`] = Number(baseline[metric]);
        row[`${metric}BridgeLoss`] = delayedBridge[metric] - Number(baseline[metric]);
        row[`${metric}ControlLoss`] = delayedControl[metric] - Number(baseline[metric]);
        row[`${metric}PairedDifference`] = delayedBridge[metric] - delayedControl[metric];
      }
      row.bridgeCongested = delayedBridge.congested;
      row.controlCongested = delayedControl.congested;
      outcomeRows.push(row);
    }
  }
  console.log(`${graphKey} matched pairs=${pairs.length}`);
}
const matchedGraphs = coverageRows.filter(row => row.pairs > 0).length;
if (outcomeRows.length !== 5 * matchedGraphs || matchedGraphs === 0) throw new Error('Incomplete matched experiment');
await Promise.all([
  writeFile(new URL('matched-coverage.csv', output), toCsv(coverageRows)),
  writeFile(new URL('matched-nodes.csv', output), toCsv(matchingRows)),
  writeFile(new URL('matched-delays.csv', output), toCsv(outcomeRows)),
]);
console.log({ graphs: graphKeys.length, matchedGraphs, pairs: matchingRows.length, pairedOutcomes: outcomeRows.length });
