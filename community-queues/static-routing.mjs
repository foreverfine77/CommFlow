import { readFile, writeFile } from 'node:fs/promises';
import { bounds, prepare } from './path-capacity-bound.mjs';
import { schedule, simulate, traffic } from './simulation.mjs';
import { random, topology } from './topology.mjs';

const output = new URL('./results/', import.meta.url);
const time = { warmup: 750, block: 600 };
const ticks = time.warmup + 3 * time.block;
const maxRate = 56;
const crossShare = 90;
const routeReplicates = [1, 2];

async function readCsv(name) {
  const [header, ...lines] = (await readFile(new URL(name, output), 'utf8')).trim().split(/\r?\n/);
  const columns = header.split(',');
  return lines.map(line => Object.fromEntries(line.split(',').map((value, i) => [columns[i], value])));
}

function toCsv(rows) {
  const columns = Object.keys(rows[0]);
  return [columns.join(','), ...rows.map(row => columns.map(column => row[column] ?? '').join(','))].join('\n') + '\n';
}

const [limits, assignments, previous, controls] = await Promise.all([
  readCsv('path-capacity-bounds.csv'), readCsv('capacity-assignments.csv'),
  readCsv('capacity-routing-thresholds.csv'), readCsv('capacity-routing-fixed-load.csv'),
]);
const keyFor = ({ seed, crossEdges, arm }) => `${seed}/${crossEdges}/${arm}`;
const reference = new Map(previous.filter(row => Number(row.crossShare) === crossShare).map(row => [keyFor(row), row]));
const waiting = new Map(controls.filter(row => Number(row.crossShare) === crossShare && row.score === 'waiting')
  .map(row => [`${keyFor(row)}/${row.point}`, row]));
const graphCases = new Map();
const thresholds = [];
const scans = [];
const fixed = [];
const firstPair = rows => rows.findIndex((row, i) => row.congested && rows[i + 1]?.congested);

for (const limit of limits) {
  const { arm } = limit;
  const seed = Number(limit.seed);
  const crossEdges = Number(limit.crossEdges);
  const id = { seed, crossEdges, crossShare, arm };
  const key = `${seed}/${crossEdges}`;
  if (!graphCases.has(key)) {
    const graph = topology(seed, crossEdges);
    const packets = traffic(graph, ticks, maxRate, crossShare, seed + 6500);
    const problem = prepare(graph);
    const cycle = Array.from({ length: 4 }, () => new Uint8Array(graph.n).fill(1));
    for (const row of assignments.filter(row => Number(row.seed) === seed && Number(row.crossEdges) === crossEdges)) {
      cycle[row.phase][row.bridgeRecipient] = 2;
      cycle[row.phase][row.donor] = 0;
    }
    graphCases.set(key, { graph, packets, problem, cycle });
  }
  const { graph, packets, problem, cycle } = graphCases.get(key);
  const serviceCycle = arm === 'bridge' ? cycle : undefined;
  const slots = Uint8Array.from(graph.nodes, node => serviceCycle ? serviceCycle.reduce((sum, row) => sum + row[node], 0) : 4);
  const plan = bounds(graph, problem, slots, { keepMixture: true });
  if (plan.lower !== Number(limit.fractionalLower) || plan.upper !== Number(limit.fractionalUpper) || !plan.mixtureSize) {
    throw new Error('Static path mixture did not reproduce the declared capacity interval');
  }
  const dynamic = reference.get(keyFor(limit));
  const referenceThreshold = Number(dynamic.waitingThreshold);
  const priorOnset = Number(dynamic.lengthThreshold);
  const near = Number(waiting.get(`${keyFor(limit)}/near`).rate);
  const common = Number(waiting.get(`${keyFor(limit)}/common`).rate);
  const sharedRates = new Map([['originalScoreOnset', priorOnset], ['waitingScoreOnset', referenceThreshold],
    ['originalScoreNear', near], ['baselineOnset', common]]);

  if (thresholds.length === 0) {
    const reads = schedule(graph, graph.n, 'uniform', seed + 513 * graph.n, ticks);
    const replay = simulate(graph, packets, reads, { ...time, rate: priorOnset, budget: graph.n, serviceCycle,
      normalizeQueueByService: true });
    const saved = waiting.get(`${keyFor(limit)}/onset`);
    if (replay.growth !== Number(saved.growth) || replay.cohortDelay !== Number(saved.cohortDelay)) {
      throw new Error('Adaptive control no longer reproduces the saved run');
    }
  }

  for (const replicate of routeReplicates) {
    // Independent of traffic generation and held fixed across all scanned rates.
    const routeSeed = seed + 17837 * replicate;
    const draw = random(routeSeed);
    const planByPacket = Uint8Array.from(packets.sources, () => draw(plan.mixtureSize));
    const packetRoutes = { trees: plan.trees, planByPacket };
    const tag = { ...id, replicate, routeSeed };
    const results = new Map();
    const atRate = rate => {
      if (!results.has(rate)) {
        const result = simulate(graph, packets, [], { ...time, rate, budget: 0, packetRoutes, serviceCycle });
        results.set(rate, { ...tag, rate, congested: result.congested, growth: result.growth,
          backlog: result.totals.at(-1), bridgeBacklog: result.backlogByGroup.bridge, throughput: result.throughput,
          cohortDelay: result.cohortDelay, cohortCompletion: result.cohortCompletion, extraHops: result.extraHops });
      }
      return results.get(rate);
    };
    const minimum = Math.max(1, Math.min(referenceThreshold - 3, Math.floor(plan.lower) - 2));
    const maximum = Math.min(maxRate, Math.ceil(plan.upper) + 2);
    const series = [];
    for (let rate = minimum; rate <= maximum; rate++) series.push(atRate(rate));
    for (let rate = minimum - 1; rate >= 1 && series[0].congested; rate--) series.unshift(atRate(rate));
    for (let rate = maximum + 1; rate <= maxRate && firstPair(series) === -1; rate++) series.push(atRate(rate));
    const index = firstPair(series);
    const estimate = series[index]?.rate ?? null;
    thresholds.push({ ...tag, mixtureSize: plan.mixtureSize, adaptiveThreshold: referenceThreshold, staticThreshold: estimate,
      difference: estimate === null ? null : estimate - referenceThreshold,
      previous: index > 0 && !series[index - 1].congested ? series[index - 1].rate : null,
      fractionalLower: plan.lower, fractionalUpper: plan.upper });
    scans.push(...series);
    for (const [point, rate] of sharedRates) fixed.push({ ...atRate(rate), point });
  }
  console.log(`${key}/${arm}: adaptive=${referenceThreshold} fixed=${thresholds.slice(-2).map(row => row.staticThreshold).join('/')}`);
}

await Promise.all([
  writeFile(new URL('static-routing-thresholds.csv', output), toCsv(thresholds)),
  writeFile(new URL('static-routing-scans.csv', output), toCsv(scans)),
  writeFile(new URL('static-routing-fixed-load.csv', output), toCsv(fixed)),
]);
console.log({ cases: limits.length, routeReplicates: routeReplicates.length, scanRuns: scans.length, fixedLoadRuns: fixed.length });
