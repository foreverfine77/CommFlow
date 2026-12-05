import { readFile, writeFile } from 'node:fs/promises';
import { simulate } from '../simulation.mjs';
import { random, shuffle } from '../topology.mjs';
import { mean } from './demand-shift-metrics.mjs';
import { calibrationSeeds, ci, compromise, demand, durationGrid, fixed, input, klObservations, plan, sampledSeeds, shiftedDemand,
  solution, solveRobustPaths, topology, trace } from './reserve-or-react.mjs';

const output = new URL('./follow-up-results/', import.meta.url);
const files = {
  strong: 'reserve-or-react.json',
  mild: 'reserve-or-react-mild.json',
};
const [cohort] = process.argv.slice(2);
const descriptions = {
  strong: { shiftPercent: 52, hotspotCount: 2, seeds: sampledSeeds, loads: [0.92], durations: durationGrid },
  mild: { shiftPercent: 20, hotspotCount: 2, seeds: sampledSeeds, loads: [0.72, 0.82, 0.92], durations: durationGrid },
  validation: { shiftPercent: 52, hotspotCount: 2, seeds: Array.from({ length: 48 }, (_, i) => 72000 + 211 * i),
    loads: [0.92], durations: [100, 250, 500, 750, 1000, 1800, 2200, 2800] },
  spread: { shiftPercent: 52, hotspotCount: 5, seeds: Array.from({ length: 24 }, (_, i) => 72000 + 211 * i),
    loads: [0.92], durations: [100, 250, 500, 750, 1000, 1800, 2200, 2800] },
};
descriptions.ablation = descriptions.validation;
if (!Object.hasOwn(descriptions, cohort)) throw new Error('Specify strong, mild, validation, spread, or ablation');
const { shiftPercent, hotspotCount, seeds, loads, durations } = descriptions[cohort];
const read = async name => JSON.parse(await readFile(new URL(name, output), 'utf8'));
const controls = await read(files[cohort === 'mild' ? 'mild' : 'strong']);
const legacy = files[cohort] ? (controls.strata ?? [controls]) : [];
const controlStrata = controls.strata ?? [controls];
const v4 = cohort === 'strong' ? await read('reserve-or-react-robust-lp.json') : null;
const ablation = cohort === 'ablation';
const comparisons = ablation ? await read('reserve-react-validation-v5.json') : null;
const winSizes = [50, 100];
const shortReturnThresholds = {};
const representativeSeeds = [];
const representativeTraces = [];
if (ablation) {
  for (const within of [true, false]) {
    const group = comparisons.rows.filter(row => row.duration === 500 && (row.lpUtil <= 1 + 1e-7) === within);
    group.sort((a, b) => (a.metrics.react.area - a.metrics.lp.area) - (b.metrics.react.area - b.metrics.lp.area));
    representativeSeeds.push(group[Math.floor(group.length / 2)].seed);
  }
  for (const window of winSizes) {
    const scores = [];
    for (const seed of calibrationSeeds) {
      const graph = topology(seed);
      const A = plan(graph, demand(graph, graph.nodes.map(() => 1)));
      const rate = Math.floor(loads[0] * A.lower);
      for (let replicate = 0; replicate < 10; replicate++) {
        const packets = input(graph, rate, 5400, Infinity, Infinity, [0, 1], seed * 137 + replicate);
        scores.push(...klObservations(graph, packets, 5400, window).map(epoch => epoch.kl));
      }
    }
    scores.sort((a, b) => a - b);
    shortReturnThresholds[window] = scores[Math.floor(0.95 * scores.length)];
  }
}

function routeChoices(packets, graph, allocations, seed) {
  const draw = random(seed);
  return Uint16Array.from(packets.destinations, (destination, packet) => {
    const u = draw(2 ** 32) / 2 ** 32;
    return allocations[packets.sources[packet] * graph.n + destination].find(choice => u < choice.cumulative).treeIndex;
  });
}

function reactSelector(react, delay) {
  return time => {
    if (react.on === null || time < react.on + delay || (react.off !== null && time >= react.off + delay)) return 0;
    return react.refresh !== null && time >= react.refresh + delay ? 2 : 1;
  };
}

function runReactive(graph, packets, steps, rate, seed, A, react, measured, delay) {
  fixed(graph, packets, steps, rate, seed, A, react.newPlan, reactSelector(react, delay), measured, react.freshPlan);
}

function runHybrid(graph, packets, steps, rate, seed, A, react, lpTrees, lpChoices, measured, alpha = 0.5) {
  const select = reactSelector(react, 0);
  const plans = [A, react.newPlan, react.freshPlan];
  const offsets = [lpTrees.length, lpTrees.length + A.mixtureSize,
    lpTrees.length + A.mixtureSize + (react.newPlan?.mixtureSize ?? 0)];
  const routeDraw = random(seed);
  const hedgeDraw = random(seed + 8191);
  const choices = Uint16Array.from(lpChoices, (lpChoice, packet) => {
    const regime = select(Math.floor(packet / rate));
    const chooseRoute = routeDraw(2 ** 32) / 2 ** 32;
    const hedge = hedgeDraw(4) < 4 * alpha;
    if (regime === 0 && hedge) return lpChoice;
    return offsets[regime] + Math.floor(chooseRoute * plans[regime].mixtureSize);
  });
  simulate(graph, packets, [], { rate, budget: 0, warmup: 0, block: steps / 3, trace: measured,
    packetRoutes: { trees: lpTrees.concat(...plans.filter(Boolean).map(p => p.trees)), planByPacket: choices } });
}

function shortReturn(react, epochs, threshold) {
  if (react.on === null) return null;
  const match = epochs.find((epoch, i) => epoch.t > react.on + 50 && epoch.kl <= threshold && epochs[i - 1].kl <= threshold);
  return match?.t ?? null;
}

function phases(react, other, start, cut, end, steps) {
  const partition = [0, start, cut, end, steps];
  const areas = partition.slice(1).map((stop, phase) => {
    let area = 0;
    for (let step = partition[phase]; step < stop; step++) area += react[step] - other[step];
    return area;
  });
  return Object.fromEntries(['before', 'waiting', 'afterSwitch', 'afterDrift'].map((key, i) => [key, areas[i]]));
}

function verifyPair(archived, measured) {
  if (Object.keys(archived).some(key => archived[key] !== measured[key])) {
    throw new Error('The original policy did not reproduce');
  }
}

const rows = [];
for (const seed of seeds) {
  const graph = topology(seed);
  const cycle = [graph.nodes.map(() => 1)];
  const eligible = shuffle(graph.nodes.filter(node => graph.neighbors[node].length >= 5), random(seed + 73));
  const hot = eligible.slice(0, hotspotCount);
  const a = demand(graph, graph.nodes.map(() => 1));
  const b = shiftedDemand(graph, hot, shiftPercent);
  const A = plan(graph, a);
  const B = plan(graph, b);
  const mix = compromise(graph, A, B, a, b, cycle);
  const trees = A.trees.concat(B.trees);
  const lp = solveRobustPaths(graph, a, b, trees);
  const predictedHot = ablation ? eligible.slice(hotspotCount, 2 * hotspotCount) : null;
  const predicted = ablation ? shiftedDemand(graph, predictedHot, shiftPercent) : null;
  const predictedTrees = ablation ? A.trees.concat(plan(graph, predicted).trees) : null;
  const predictedLp = ablation ? solveRobustPaths(graph, a, predicted, predictedTrees, b) : null;
  if (Math.max(lp.peakA, lp.peakB) > mix.targetedPeak + 1e-7) throw new Error('LP exceeds MIX peak');
  const start = 1375 + random(seed + 19)(51);
  const arrivalSeed = seed * 1021;
  const routeSeed = arrivalSeed + 313;
  for (const loadTarget of loads) {
    const { thresholds } = controlStrata.find(s => s.loadTarget === loadTarget);
    const archived = legacy.find(s => s.loadTarget === loadTarget)?.rows.filter(row => row.seed === seed);
    const rate = Math.floor(loadTarget * A.lower);
    for (const duration of durations) {
      const end = start + duration;
      const steps = 3 * Math.ceil((end + 1150) / 3);
      const packets = input(graph, rate, steps, start, end, hot, arrivalSeed, shiftPercent);
      const react = solution(graph, packets, steps, thresholds);
      const measure = () => trace(steps, rate, start, start + 400);
      const mixTrace = measure(), lpTrace = measure(), reactTrace = measure();
      fixed(graph, packets, steps, rate, routeSeed, A, B, (_, destination) => mix.fractions[destination], mixTrace);
      const lpRoutes = routeChoices(packets, graph, lp.splits, routeSeed);
      simulate(graph, packets, [], { rate, budget: 0, warmup: 0, block: steps / 3, trace: lpTrace,
        packetRoutes: { trees, planByPacket: lpRoutes } });
      runReactive(graph, packets, steps, rate, routeSeed, A, react, reactTrace, 0);
      const metrics = { mix: mixTrace.summarize(), lp: lpTrace.summarize(), react: reactTrace.summarize() };
      if (archived) {
        const prior = archived.find(row => row.duration === duration);
        if (prior.rate !== rate || prior.steps !== steps || prior.start !== start) throw new Error('Scenario changed');
        verifyPair(prior.strategies.reserve, metrics.mix);
        verifyPair(prior.strategies.react, metrics.react);
      }
      if (v4) verifyPair(v4.rows.find(row => row.seed === seed && row.duration === duration).lp, metrics.lp);
      const cut = Math.max(start, Math.min(end, react.on ?? end));
      const components = phases(reactTrace.queue, lpTrace.queue, start, cut, end, steps);
      if (Object.values(components).reduce((total, area) => total + area, 0) !== metrics.react.area - metrics.lp.area) {
        throw new Error('The stage areas do not sum to the full difference');
      }
      if (cohort === 'validation') {
        const delay = measure(), hybrid = measure();
        runReactive(graph, packets, steps, rate, routeSeed, A, react, delay, 100);
        runHybrid(graph, packets, steps, rate, routeSeed, A, react, trees, lpRoutes, hybrid);
        metrics.delay100 = delay.summarize();
        metrics.hybrid50 = hybrid.summarize();
      }
      let ablations;
      if (ablation) {
        const reference = comparisons.rows.find(row => row.seed === seed && row.duration === duration);
        for (const key of ['mix', 'lp', 'react']) verifyPair(reference.metrics[key], metrics[key]);
        const measured = { oracleReturn: measure(), return50: measure(), return100: measure(), once: measure(),
          mismatch: measure(), hybrid25: measure(), hybrid50: measure(), hybrid75: measure() };
        const off = { oracleReturn: Math.min(end, react.off ?? end) };
        for (const window of winSizes) off['return' + window] = shortReturn(react,
          klObservations(graph, packets, steps, window), shortReturnThresholds[window]);
        for (const key of Object.keys(off)) {
          runReactive(graph, packets, steps, rate, routeSeed, A, { ...react, off: off[key] }, measured[key], 0);
        }
        runReactive(graph, packets, steps, rate, routeSeed, A, { ...react, refresh: null }, measured.once, 0);
        const forecastRoutes = routeChoices(packets, graph, predictedLp.splits, routeSeed);
        simulate(graph, packets, [], { rate, budget: 0, warmup: 0, block: steps / 3, trace: measured.mismatch,
          packetRoutes: { trees: predictedTrees, planByPacket: forecastRoutes } });
        for (const percent of [25, 50, 75]) {
          runHybrid(graph, packets, steps, rate, routeSeed, A, react, trees, lpRoutes, measured['hybrid' + percent], percent / 100);
        }
        for (const [key, series] of Object.entries(measured)) metrics[key] = series.summarize();
        verifyPair(reference.metrics.hybrid50, metrics.hybrid50);
        const postDrift = Object.fromEntries(Object.keys(off).map(key => [key,
          phases(measured[key].queue, lpTrace.queue, start, cut, end, steps).afterDrift]));
        if (duration === 500 && representativeSeeds.includes(seed)) {
          const queues = { lp: lpTrace.queue, react: reactTrace.queue, oracleReturn: measured.oracleReturn.queue };
          representativeTraces.push({ seed, start, end, steps, trigger: react.on, returnToA: react.off,
            lpUtil: reference.lpUtil, queues: Object.fromEntries(Object.entries(queues).map(([key, values]) => [key, [...values]])) });
        }
        ablations = { off, postDrift, predictedHot, predictedUtil: rate * Math.max(predictedLp.peakA, predictedLp.peakB),
          actualUtil: rate * Math.max(predictedLp.peakA, predictedLp.evaluationPeak) };
      }
      rows.push({ seed, duration, loadTarget, rate, start, steps, hot, adaptedUtil: rate / B.lower,
        mixUtil: rate * mix.targetedPeak, lpUtil: rate * Math.max(lp.peakA, lp.peakB),
        trigger: react.on, refresh: react.refresh, returnToA: react.off, components, metrics, ablations });
    }
  }
  console.log(`${cohort}: completed topology ${seed} (${rows.length} scenarios)`);
}

function summarize(samples) {
  if (!samples.length) return { n: 0 };
  const effects = {};
  const summarizeDifference = (alternative, reference) => {
    const values = samples.map(row => row.metrics[alternative].area - row.metrics[reference].area);
    return { mean: mean(values), ci95: ci(values, mean), lowerCount: values.filter(value => value < 0).length };
  };
  effects.reactVsMix = summarizeDifference('react', 'mix');
  effects.reactVsLp = summarizeDifference('react', 'lp');
  if (cohort === 'validation') {
    effects.delayVsReact = summarizeDifference('delay100', 'react');
    effects.hybridVsReact = summarizeDifference('hybrid50', 'react');
    effects.hybridVsLp = summarizeDifference('hybrid50', 'lp');
  }
  if (ablation) {
    for (const key of ['oracleReturn', 'return50', 'return100', 'once', 'hybrid25', 'hybrid50', 'hybrid75']) {
      effects[key + 'VsLp'] = summarizeDifference(key, 'lp');
      effects[key + 'VsReact'] = summarizeDifference(key, 'react');
    }
    effects.reactVsMismatch = summarizeDifference('react', 'mismatch');
  }
  const components = Object.fromEntries(Object.keys(samples[0].components).map(key =>
    [key, mean(samples.map(row => row.components[key]))]));
  return { n: samples.length, effects, components };
}

const curve = loads.flatMap(loadTarget => durations.map(duration => {
  const samples = rows.filter(row => row.loadTarget === loadTarget && row.duration === duration);
  const lpWithin = samples.filter(row => row.lpUtil <= 1 + 1e-7);
  return { loadTarget, duration, all: summarize(samples), lpWithin: summarize(lpWithin),
    lpOver: summarize(samples.filter(row => row.lpUtil > 1 + 1e-7)),
    commonWithin: summarize(lpWithin.filter(row => row.mixUtil <= 1)) };
}));
const result = { cohort, shiftPercent, hotspotCount, seeds, loads, durations, curve, rows };
if (ablation) Object.assign(result, { shortReturnThresholds, representativeTraces });
await writeFile(new URL(`reserve-react-${cohort}-${ablation ? 'v6' : 'v5'}.json`, output), JSON.stringify(result, null, 2) + '\n');
