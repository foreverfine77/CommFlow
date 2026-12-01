import { readFile, writeFile } from 'node:fs/promises';
import { RoutingDiagnostics } from './routing-diagnostics.mjs';
import { schedule, simulate, traffic } from './simulation.mjs';
import { topology } from './topology.mjs';

const output = new URL('./results/', import.meta.url);
const budget = 12;
const maxRate = 56;
const coarse = { warmup: 280, block: 200 };
const long = { warmup: 750, block: 600 };
const steps = long.warmup + 3 * long.block;
const rateGrid = Array.from({ length: maxRate / 4 }, (_, i) => (i + 1) * 4);
const shareKey = (seed, edges, share, rate) => `${seed}/${edges}/${share}/${rate}`;

async function readCsv(name) {
  const [header, ...lines] = (await readFile(new URL(name, output), 'utf8')).trim().split(/\r?\n/);
  const columns = header.split(',');
  return lines.map(line => Object.fromEntries(line.split(',').map((value, i) => [columns[i], value])));
}

function toCsv(rows) {
  const columns = Object.keys(rows[0]);
  return [columns.join(','), ...rows.map(row => columns.map(column => row[column] ?? '').join(','))].join('\n') + '\n';
}

function firstConsecutive(series) {
  return series.findIndex((row, i) => row.congested && series[i + 1]?.congested);
}

function metrics(result) {
  return { congested: result.congested, growth: result.growth, backlog: result.totals.at(-1),
    throughput: result.throughput, cohortDelay: result.cohortDelay, cohortCompletion: result.cohortCompletion,
    extraHops: result.extraHops, misrouteFraction: result.misrouteFraction, localCostGap: result.localCostGap };
}

const [limits, paired] = await Promise.all([readCsv('thresholds.csv'), readCsv('delayed.csv')]);
const baselines = new Map(paired.filter(row => row.policy === 'uniform' && Number(row.budget) === budget)
  .map(row => [shareKey(row.seed, row.crossEdges, row.crossShare, row.rate), row]));
const scenarios = limits.filter(row => row.policy === 'uniform' && Number(row.budget) === budget);
if (!scenarios.length) throw new Error('Missing the uniform 12-read threshold sweep');
const scans = [];
const thresholds = [];
const references = [];
const substitutions = [];
const graphs = new Map();
for (const scenario of scenarios) {
  const { seed, crossEdges, crossShare, first } = Object.fromEntries(
    ['seed', 'crossEdges', 'crossShare', 'first'].map(key => [key, Number(scenario[key])]));
  if (first < 2) throw new Error('Missing baseline threshold or a positive rate below it');
  const id = { seed, crossEdges, crossShare };
  const graphKey = `${seed}/${crossEdges}`;
  if (!graphs.has(graphKey)) {
    const graph = topology(seed, crossEdges);
    const limited = schedule(graph, budget, 'uniform', seed + 513 * budget, steps);
    const all = schedule(graph, graph.n, 'uniform', seed + 513 * graph.n, steps);
    graphs.set(graphKey, { graph, limited, all });
  }
  const { graph, limited, all } = graphs.get(graphKey);
  const packets = traffic(graph, steps, maxRate, crossShare, seed + 6500);
  const full = (rate, timing, diagnostics) => simulate(graph, packets, all, { rate, budget: graph.n, ...timing, diagnostics });
  const coarseSeries = rateGrid.map(rate => {
    const result = full(rate, coarse);
    if (result.misrouteFraction !== 0) throw new Error('Full information selected a strictly worse next hop');
    return { ...id, stage: 'coarse', rate, ...metrics(result) };
  });
  const coarseStart = coarseSeries[firstConsecutive(coarseSeries)]?.rate ?? maxRate;
  const low = Math.max(1, Math.min(first - 1, coarseStart - 4));
  const high = Math.min(maxRate, Math.max(first + 1, coarseStart + 4));
  const longSeries = [];
  const finePoint = rate => ({ ...id, stage: 'long', rate, ...metrics(full(rate, long)) });
  for (let rate = low; rate <= high; rate++) longSeries.push(finePoint(rate));
  for (let rate = low - 1; rate >= 1 && longSeries[0].congested; rate--) longSeries.unshift(finePoint(rate));
  for (let rate = high + 1; rate <= maxRate && firstConsecutive(longSeries) === -1; rate++) longSeries.push(finePoint(rate));
  scans.push(...coarseSeries, ...longSeries);
  const index = firstConsecutive(longSeries);
  const freshFirst = longSeries[index]?.rate ?? null;
  thresholds.push({ ...id, uniformFirst: first, freshFirst, difference: freshFirst === null ? null : freshFirst - first,
    freshPrevious: index > 0 && !longSeries[index - 1].congested ? longSeries[index - 1].rate : null });

  for (const [point, rate] of [['near', first - 1], ['onset', first]]) {
    const monitor = new RoutingDiagnostics(graph, { replacements: true });
    const result = simulate(graph, packets, limited, { rate, budget, ...long, diagnostics: monitor });
    const cached = baselines.get(shareKey(seed, crossEdges, crossShare, rate));
    const replay = metrics(result);
    if (!cached || replay.growth !== Number(cached.growth) || replay.cohortDelay !== Number(cached.cohortDelay) ||
        replay.misrouteFraction !== Number(cached.misrouteFraction)) throw new Error('Diagnostic run differs from saved baseline');
    const freshMonitor = new RoutingDiagnostics(graph);
    const freshResult = full(rate, long, freshMonitor);
    const fresh = metrics(freshResult);
    if (fresh.misrouteFraction !== 0) throw new Error('Full information selected a strictly worse next hop');
    references.push(
      { ...id, point, rate, policy: 'uniform', budget, ...replay, ...monitor.summary() },
      { ...id, point, rate, policy: 'full', budget: graph.n, ...fresh, ...freshMonitor.summary() },
    );
    for (const stats of monitor.nodeStats) {
      const { node } = stats;
      substitutions.push({ ...id, point, rate, ...stats, isBridge: graph.bridge[node] > 0,
        highDegree: graph.groups.degree.includes(node), highBetweenness: graph.groups.betweenness.includes(node) });
    }
  }
  console.log(`${seed}/${crossEdges}/${crossShare}: uniform=${first} full=${freshFirst ?? 'outside grid'}`);
}

await Promise.all([
  writeFile(new URL('freshness-scans.csv', output), toCsv(scans)),
  writeFile(new URL('freshness-thresholds.csv', output), toCsv(thresholds)),
  writeFile(new URL('freshness-reference.csv', output), toCsv(references)),
  writeFile(new URL('single-refresh.csv', output), toCsv(substitutions)),
]);
console.log({ scenarios: scenarios.length, scanRuns: scans.length, referenceRuns: references.length, nodeRows: substitutions.length });
