import { mkdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { topology } from './topology.mjs';
import { schedule, simulate, traffic } from './simulation.mjs';

export const policies = ['uniform', 'random', 'degree', 'betweenness', 'oldest', 'bridge'];
const treatments = ['uniform', 'delay-degree', 'delay-betweenness', 'delay-bridge', 'delay-placebo'];
const sequences = [101, 202, 303, 404, 505];
const scales = [12, 80];
const shares = [10, 90];
const budgets = [4, 12, 36];
const rates = Array.from({ length: 27 }, (_, i) => 4 + 2 * i);
const maxRate = rates.at(-1);
const pilot = { warmup: 280, block: 200 };
const confirm = { warmup: 750, block: 600 };
const csv = (rows, columns) => [columns.join(','), ...rows.map(row => columns.map(key => row[key] ?? '').join(','))].join('\n') + '\n';

function threshold(series) {
  const index = series.findIndex((row, i) => row.congested && series[i + 1]?.congested);
  return index < 0 ? null : series[index].rate;
}

function runSeeds(seeds, smoke, progress) {
  const sweep = [];
  const checks = [];
  const interventions = [];
  const graphs = [];
  for (const seed of seeds) {
    for (const crossEdges of smoke ? [12] : scales) {
      const graph = topology(seed, crossEdges);
      graphs.push({ seed, crossEdges, groups: graph.groups, nodes: graph.nodes.map(node => ({
        node, degree: graph.degree[node], betweenness: graph.betweenness[node], crossDegree: graph.bridge[node],
      })) });
      const allReads = new Map();
      const steps = confirm.warmup + 3 * confirm.block;
      for (const budget of smoke ? [12] : budgets) {
        for (const policy of policies) {
          const reads = schedule(graph, budget, policy, seed + 513 * budget, steps);
          for (let t = 0; t < steps; t++) {
            if (new Set(reads.subarray(t * budget, (t + 1) * budget)).size !== budget) throw new Error('Duplicate reads');
          }
          allReads.set(`${budget}-${policy}`, reads);
        }
      }
      for (const crossShare of shares) {
        const packets = traffic(graph, steps, maxRate, crossShare, seed + 6500);
        const point = (budget, policy, rate, phase, reads, delayed) => ({ seed, crossEdges, crossShare, budget, policy, rate,
          ...simulate(graph, packets, reads, { ...phase, rate, budget, delayed }) });
        let reference;
        for (const budget of smoke ? [12] : budgets) {
          for (const policy of policies) {
            const reads = allReads.get(`${budget}-${policy}`);
            const short = (smoke ? [8, 20, 36, 52] : rates).map(rate => point(budget, policy, rate, pilot, reads));
            sweep.push(...short);
            if (smoke) continue;
            const center = threshold(short);
            const low = Math.max(1, (center ?? maxRate) - 4);
            const high = Math.min(maxRate, (center ?? maxRate) + 4);
            const long = [];
            for (let rate = low; rate <= high; rate++) long.push(point(budget, policy, rate, confirm, reads));
            // Expand the finer grid if a pilot estimate straddles the edge of the longer run's window.
            for (let rate = low - 1; rate >= 1 && long[0].congested; rate--) {
              long.unshift(point(budget, policy, rate, confirm, reads));
            }
            for (let rate = high + 1; rate <= maxRate && threshold(long) === null; rate++) {
              long.push(point(budget, policy, rate, confirm, reads));
            }
            checks.push(...long);
            if (budget === 12 && policy === 'uniform') reference = long;
          }
        }
        if (reference) {
          const center = threshold(reference);
          const testRates = center ? [center - 3, center - 1, center, center + 2] : [maxRate - 3, maxRate];
          for (const rate of testRates.filter(rate => rate >= 1 && rate <= maxRate)) {
            const reads = allReads.get('12-uniform');
            for (const policy of treatments) {
              interventions.push(point(12, policy, rate, confirm, reads, policy.startsWith('delay-') ? policy.slice(6) : undefined));
            }
          }
        }
        progress(`seed=${seed} crossEdges=${crossEdges} crossShare=${crossShare} pilot=${sweep.length} confirmed=${checks.length}`);
      }
    }
  }
  return { sweep, checks, interventions, graphs };
}

function runWorker(seed, progress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: seed });
    worker.on('message', message => {
      if (typeof message === 'string') progress(message);
      else resolve(message);
    });
    worker.on('error', reject);
    worker.on('exit', code => {
      if (code !== 0) reject(new Error(`Seed ${seed} exited with status ${code}`));
    });
  });
}

export async function run({ smoke = false, progress = console.log } = {}) {
  if (smoke) return runSeeds([sequences[0]], true, progress).sweep;
  const batches = await Promise.all(sequences.map(seed => runWorker(seed, progress)));
  const sweep = batches.flatMap(batch => batch.sweep);
  const checks = batches.flatMap(batch => batch.checks);
  const interventions = batches.flatMap(batch => batch.interventions);
  const graphs = batches.flatMap(batch => batch.graphs);

  const output = new URL('./results/', import.meta.url);
  await mkdir(output, { recursive: true });
  const columns = ['seed', 'crossEdges', 'crossShare', 'budget', 'policy', 'rate', 'congested', 'growth', 'rise01', 'rise12',
    'backlog0', 'backlog1', 'backlog2', 'throughput', 'delay', 'extraHops', 'cohortCompletion', 'cohortDelay',
    'misrouteFraction', 'localCostGap', 'topNodes', 'topDegree', 'topBetweenness', 'topBridge', 'topPlacebo',
    'degreeBacklog', 'betweennessBacklog', 'bridgeBacklog', 'placeboBacklog'];
  const flatten = row => ({ ...row, rise01: row.rises[0], rise12: row.rises[1], backlog0: row.totals[0], backlog1: row.totals[1],
    backlog2: row.totals[2], topNodes: row.top.map(({ node, rise }) => `${node}:${rise.toFixed(6)}`).join('|'),
    topDegree: row.top.filter(item => item.groups.includes('degree')).length,
    topBetweenness: row.top.filter(item => item.groups.includes('betweenness')).length,
    topBridge: row.top.filter(item => item.groups.includes('bridge')).length,
    topPlacebo: row.top.filter(item => item.groups.includes('placebo')).length,
    degreeBacklog: row.backlogByGroup.degree, betweennessBacklog: row.backlogByGroup.betweenness,
    bridgeBacklog: row.backlogByGroup.bridge, placeboBacklog: row.backlogByGroup.placebo });
  const configurations = new Map();
  for (const row of checks) {
    const key = [row.seed, row.crossEdges, row.crossShare, row.budget, row.policy].join('/');
    if (!configurations.has(key)) configurations.set(key, []);
    configurations.get(key).push(row);
  }
  const limits = [...configurations.values()].map(series => {
    const first = threshold(series);
    const index = series.findIndex(row => row.rate === first);
    const previous = index > 0 && !series[index - 1].congested ? series[index - 1].rate : null;
    return { seed: series[0].seed, crossEdges: series[0].crossEdges, crossShare: series[0].crossShare,
      budget: series[0].budget, policy: series[0].policy, previous, first,
      ...(first === null ? {} : flatten(series[index])) };
  });
  await Promise.all([
    writeFile(new URL('pilot.csv', output), csv(sweep.map(flatten), columns)),
    writeFile(new URL('confirmed.csv', output), csv(checks.map(flatten), columns)),
    writeFile(new URL('delayed.csv', output), csv(interventions.map(flatten), columns)),
    writeFile(new URL('thresholds.csv', output), csv(limits, ['previous', 'first', ...columns])),
    writeFile(new URL('topologies.json', output), JSON.stringify(graphs) + '\n'),
  ]);
  return { pilot: sweep.length, confirmed: checks.length, delayed: interventions.length, limits: limits.length };
}

if (!isMainThread) {
  parentPort.postMessage(runSeeds([workerData], false, line => parentPort.postMessage(line)));
} else if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = await run({ smoke: process.argv.includes('--smoke') });
  console.log(Array.isArray(result) ? { smokeRuns: result.length } : result);
}
