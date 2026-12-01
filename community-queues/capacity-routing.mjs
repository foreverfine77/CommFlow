import { readFile, writeFile } from 'node:fs/promises';
import { RoutingDiagnostics } from './routing-diagnostics.mjs';
import { schedule, simulate, traffic } from './simulation.mjs';
import { topology } from './topology.mjs';

const output = new URL('./results/', import.meta.url);
const timing = { warmup: 750, block: 600 };
const steps = timing.warmup + 3 * timing.block;
const maxRate = 56;

async function readCsv(name) {
  const [header, ...lines] = (await readFile(new URL(name, output), 'utf8')).trim().split(/\r?\n/);
  const columns = header.split(',');
  return lines.map(line => Object.fromEntries(line.split(',').map((value, i) => [columns[i], value])));
}

function toCsv(rows) {
  const columns = Object.keys(rows[0]);
  return [columns.join(','), ...rows.map(row => columns.map(column => row[column] ?? '').join(','))].join('\n') + '\n';
}

const [previousThresholds, previousScan, assignments] = await Promise.all([
  readCsv('capacity-thresholds.csv'), readCsv('capacity-scans.csv'), readCsv('capacity-assignments.csv'),
]);
const keyFor = (seed, edges, share, arm) => `${seed}/${edges}/${share}/${arm}`;
const oldKey = row => keyFor(row.seed, row.crossEdges, row.crossShare, row.arm);
const oldRuns = new Map(previousScan.filter(row => row.policy === 'full').map(row => [`${oldKey(row)}/${row.rate}`, row]));
const fullThresholds = previousThresholds.filter(row => row.policy === 'full');
const oldThresholds = new Map(fullThresholds.map(row => [oldKey(row), Number(row.estimate)]));
const graphs = new Map();
const scenarios = new Map();
const scans = [];
const thresholds = [];
const fixed = [];
const firstConsecutive = rows => rows.findIndex((row, i) => row.congested && rows[i + 1]?.congested);

for (const row of fullThresholds) {
  const { arm } = row;
  const [seed, crossEdges, crossShare] = ['seed', 'crossEdges', 'crossShare'].map(field => Number(row[field]));
  const threshold = Number(row.estimate);
  const commonRate = oldThresholds.get(keyFor(seed, crossEdges, crossShare, 'baseline'));
  if (!threshold || !commonRate) throw new Error('Missing original routing threshold');
  const id = { seed, crossEdges, crossShare, arm };
  const graphKey = `${seed}/${crossEdges}`;
  if (!graphs.has(graphKey)) {
    const graph = topology(seed, crossEdges);
    const reads = schedule(graph, graph.n, 'uniform', seed + 513 * graph.n, steps);
    const cycles = Object.fromEntries(['baseline', 'bridge', 'nonbridge'].map(arm =>
      [arm, Array.from({ length: 4 }, () => new Uint8Array(graph.n).fill(1))]));
    for (const row of assignments.filter(row => `${row.seed}/${row.crossEdges}` === graphKey)) {
      cycles.bridge[row.phase][row.bridgeRecipient] = 2;
      cycles.nonbridge[row.phase][row.nonbridgeRecipient] = 2;
      cycles.bridge[row.phase][row.donor] = 0;
      cycles.nonbridge[row.phase][row.donor] = 0;
    }
    graphs.set(graphKey, { graph, reads, cycles });
  }
  const { graph, reads, cycles } = graphs.get(graphKey);
  const scenarioKey = `${graphKey}/${crossShare}`;
  if (!scenarios.has(scenarioKey)) scenarios.set(scenarioKey, traffic(graph, steps, maxRate, crossShare, seed + 6500));
  const packets = scenarios.get(scenarioKey);
  const calculate = (rate, normalized, diagnostics) => {
    const result = simulate(graph, packets, reads, { ...timing, rate, budget: graph.n, diagnostics,
      serviceCycle: cycles[arm], normalizeQueueByService: normalized });
    if (result.misrouteFraction !== 0) throw new Error('Full information picked a higher-score candidate');
    return { ...id, rate, congested: result.congested, growth: result.growth, backlog: result.totals.at(-1),
      bridgeBacklog: result.backlogByGroup.bridge, throughput: result.throughput, cohortDelay: result.cohortDelay,
      cohortCompletion: result.cohortCompletion, extraHops: result.extraHops };
  };
  for (const [point, rate] of [['common', commonRate], ['near', threshold - 1], ['onset', threshold]]) {
    const unscaledStats = new RoutingDiagnostics(graph);
    const waitingStats = new RoutingDiagnostics(graph);
    const original = calculate(rate, false, unscaledStats);
    const waiting = calculate(rate, true, waitingStats);
    const previous = oldRuns.get(`${oldKey(row)}/${rate}`);
    if (previous && ['growth', 'backlog', 'cohortDelay'].some(field => original[field] !== Number(previous[field]))) {
      throw new Error('Original score differs from the capacity exchange run');
    }
    if (arm === 'baseline' && JSON.stringify(original) !== JSON.stringify(waiting)) {
      throw new Error('Waiting normalization changed an equal-capacity run');
    }
    fixed.push({ ...original, point, score: 'length', ...unscaledStats.summary() },
      { ...waiting, point, score: 'waiting', ...waitingStats.summary() });
  }
  if (arm === 'baseline') {
    thresholds.push({ ...id, lengthThreshold: threshold, waitingThreshold: threshold, difference: 0, previous: row.previous });
    continue;
  }
  const start = Math.max(1, threshold - 3);
  const end = Math.min(maxRate, threshold + 4);
  const series = [];
  for (let rate = start; rate <= end; rate++) series.push(calculate(rate, true));
  for (let rate = start - 1; rate >= 1 && series[0].congested; rate--) series.unshift(calculate(rate, true));
  for (let rate = end + 1; rate <= maxRate && firstConsecutive(series) === -1; rate++) series.push(calculate(rate, true));
  const index = firstConsecutive(series);
  const estimate = series[index]?.rate ?? null;
  thresholds.push({ ...id, lengthThreshold: threshold, waitingThreshold: estimate, difference: estimate === null ? null : estimate - threshold,
    previous: index > 0 && !series[index - 1].congested ? series[index - 1].rate : null });
  scans.push(...series);
  if (arm === 'nonbridge') console.log(`${scenarioKey}: bridge/nonbridge threshold changes ${thresholds.slice(-2).map(row => row.difference).join('/')}`);
}

await Promise.all([
  writeFile(new URL('capacity-routing-thresholds.csv', output), toCsv(thresholds)),
  writeFile(new URL('capacity-routing-fixed-load.csv', output), toCsv(fixed)),
  writeFile(new URL('capacity-routing-scans.csv', output), toCsv(scans)),
]);
console.log({ thresholds: thresholds.length, fixedLoadRuns: fixed.length, scanRuns: scans.length });
