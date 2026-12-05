import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { simulateBackpressure } from '../backpressure.mjs';
import { bounds, prepare } from '../path-capacity-bound.mjs';
import { simulate } from '../simulation.mjs';
import { random, shuffle } from '../topology.mjs';
import { mean } from './demand-shift-metrics.mjs';
import { graphFrom } from './graph-from-edges.mjs';
import { routeLoads } from './headroom-projection.mjs';

const durationGrid = [0, 100, 250, 500, 1000, 1800, 2800];
const width = 200;
const stride = 50;
const referenceSteps = 600;
const out = new URL('./follow-up-results/', import.meta.url);
const sum = values => values.reduce((a, b) => a + b, 0);
const pct = values => values.filter(Boolean).length / values.length;
const percentile = (values, q) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))];
const sampledSeeds = Array.from({ length: 24 }, (_, i) => 35000 + i * 173);
const calibrationSeeds = Array.from({ length: 8 }, (_, i) => 16000 + i * 189);

function topology(seed) {
  const n = 40;
  const draw = random(seed);
  const pair = Array.from({ length: n }, (_, a) => Array.from({ length: a }, (_, b) => [b, a])).flat();
  for (let i = 0; i < 100; i++) {
    const graph = graphFrom(n, 1, shuffle(pair, draw).slice(0, 120));
    if (graph) return graph;
  }
  throw new Error('Unable to generate a connected graph');
}

function demand(graph, weights) {
  const total = sum(weights);
  return prepare(graph, null, (source, dest) => Math.round(100000 * weights[dest] / (total - weights[source])));
}

function input(graph, rate, steps, start, end, hot, seed, shiftPercent = 52) {
  const rng = [0, 1, 2, 3, 4].map(i => random(seed + i * 9277));
  const sources = new Uint16Array(steps * rate);
  const destinations = new Uint16Array(sources.length);
  for (let p = 0; p < sources.length; p++) {
    const source = sources[p] = rng[0](graph.n);
    const j = rng[1](graph.n - 1);
    const uniform = j + Number(j >= source);
    const shifted = rng[2](100) < shiftPercent;
    const index = rng[3](hot.length);
    const target = hot[index];
    const fallback = hot.length === 2 ? 1 : 1 + rng[4](hot.length - 1);
    destinations[p] = p >= start * rate && p < end * rate && shifted
      ? (target === source ? hot[(index + fallback) % hot.length] : target) : uniform;
  }
  return { sources, destinations, maxRate: rate };
}

function shiftedDemand(graph, hot, shiftPercent) {
  const fraction = shiftPercent / 100;
  return prepare(graph, null, (source, dest) => Math.round(100000 *
    ((1 - fraction) / (graph.n - 1) + (hot.includes(dest) ? fraction / (hot.length - Number(hot.includes(source))) : 0))));
}

function klObservations(graph, packets, steps, window = width) {
  const { maxRate, destinations } = packets;
  const counts = new Uint32Array(graph.n);
  const add = (start, end, increment) => {
    for (let p = start * maxRate; p < end * maxRate; p++) counts[destinations[p]] += increment;
  };
  add(0, referenceSteps, 1);
  const reference = [...counts].map(count => (count + 0.5) / (referenceSteps * maxRate + graph.n * 0.5));
  counts.fill(0);
  const firstEpoch = referenceSteps + width;
  add(firstEpoch - window, firstEpoch, 1);
  const epochs = [];
  for (let t = firstEpoch; t < steps; t += stride) {
    const current = [...counts];
    const kl = sum(current.map((count, dest) => {
      const p = (count + 0.5) / (window * maxRate + graph.n * 0.5);
      return p * Math.log(p / reference[dest]);
    }));
    epochs.push({ t, kl, counts: current });
    if (t + stride >= steps) break;
    add(t - window, t - window + stride, -1);
    add(t, t + stride, 1);
  }
  return epochs;
}

function trace(steps, rate, cohortStart, cohortEnd) {
  const queue = new Int32Array(steps);
  const delivery = new Uint16Array(steps);
  const delays = new Uint32Array(601);
  return { queue,
    recordStep(t, total, bridge, count) { queue[t] = total; delivery[t] = count; },
    recordDelivery(born, delay) {
      if (born >= cohortStart && born < cohortEnd && delay <= 600) delays[delay]++;
    },
    summarize() {
      const completed = sum(delays);
      let cumulative = 0;
      return { area: sum(queue), terminal: queue.at(-1), throughput: mean(delivery),
        cohortCompletion: completed / ((cohortEnd - cohortStart) * rate),
        cohortP95: completed ? delays.findIndex(n => (cumulative += n) >= completed * 0.95) : null };
    } };
}

function fixed(graph, packets, steps, rate, seed, first, second, choose, trace, refreshed) {
  const rng = random(seed);
  const planByPacket = Uint16Array.from(packets.destinations, (destination, p) => {
    const f = choose(Math.floor(p / rate), destination);
    const u = rng(2 ** 32) / 2 ** 32;
    if (f === 2) return first.mixtureSize + second.mixtureSize + Math.floor(u * refreshed.mixtureSize);
    return u >= f ? Math.floor((u - f) / (1 - f) * first.mixtureSize)
      : first.mixtureSize + Math.floor(u / f * second.mixtureSize);
  });
  const trees = first.trees.concat(second?.trees ?? [], refreshed?.trees ?? []);
  simulate(graph, packets, [], { rate, budget: 0, warmup: 0, block: steps / 3, trace,
    packetRoutes: { trees, planByPacket } });
}

function queueObservations(queue, times) {
  const sums = new Float64Array(queue.length + 1);
  for (let i = 0; i < queue.length; i++) sums[i + 1] = sums[i] + queue[i];
  return times.map(t => (sums[t] - 2 * sums[t - width] + sums[t - 2 * width]) / width);
}

function plan(graph, problem) {
  return bounds(graph, problem, graph.nodes.map(() => 4), { keepMixture: true });
}

function solution(graph, packets, steps, thresholds) {
  const epochs = klObservations(graph, packets, steps);
  const start = epochs.findIndex(epoch => epoch.kl > thresholds.kl);
  if (start < 0) return { epochs, on: null, off: null, newPlan: null, refresh: null, freshPlan: null };
  const off = epochs.findIndex((epoch, i) => i > start + 1 && epoch.kl <= thresholds.return &&
    epochs[i - 1].kl <= thresholds.return);
  const refresh = epochs.find((epoch, i) => epoch.t === epochs[start].t + width &&
    (off < 0 || i < off) && epoch.kl > thresholds.kl);
  const fit = epoch => plan(graph, demand(graph, epoch.counts.map(count => count + 0.5)));
  return { epochs, on: epochs[start].t, off: off < 0 ? null : epochs[off].t, newPlan: fit(epochs[start]),
    refresh: refresh?.t ?? null, freshPlan: refresh ? fit(refresh) : null };
}

function compromise(graph, A, B, da, db, cycle) {
  const loads = (problem, p) => routeLoads(graph, problem, cycle, p.trees, p.mixtureSize);
  const aa = loads(da, A), ab = loads(da, B), ba = loads(db, A), bb = loads(db, B);
  let best = { peak: Infinity };
  for (let k = 0; k <= 100; k++) {
    const fraction = k / 100;
    const combine = (x, y) => Math.max(...x.map((load, i) => load + fraction * (y[i] - load)));
    const peak = Math.max(combine(aa, ab), combine(ba, bb));
    if (peak < best.peak) best = { peak, fraction };
  }
  const parts = [[da, A], [da, B], [db, A], [db, B]].map(([problem, p]) =>
    routeLoads(graph, problem, cycle, p.trees, p.mixtureSize, true));
  const constant = [...aa, ...ba];
  const changes = graph.nodes.map(d => [...parts[1][d].map((v, i) => v - parts[0][d][i]),
    ...parts[3][d].map((v, i) => v - parts[2][d][i])]);
  const peakAt = fractions => {
    const loads = [...constant];
    for (const [d, adjustment] of changes.entries()) {
      for (let i = 0; i < loads.length; i++) loads[i] += fractions[d] * adjustment[i];
    }
    return Math.max(...loads);
  };
  let targetedPeak = best.peak;
  let fractions = graph.nodes.map(() => best.fraction);
  const logPrices = constant.map(() => 0);
  const chosenCount = graph.nodes.map(() => 0);
  for (let iteration = 1; iteration <= 512; iteration++) {
    const maxPrice = Math.max(...logPrices);
    const price = logPrices.map(v => Math.exp(v - maxPrice));
    const offered = [...constant];
    for (const [d, adjustment] of changes.entries()) {
      if (sum(adjustment.map((value, i) => value * price[i])) >= 0) continue;
      chosenCount[d]++;
      for (let i = 0; i < offered.length; i++) offered[i] += adjustment[i];
    }
    for (let i = 0; i < offered.length; i++) logPrices[i] += 3 * offered[i] / targetedPeak;
    const candidate = chosenCount.map(value => value / iteration);
    const peak = peakAt(candidate);
    if (peak < targetedPeak) {
      targetedPeak = peak;
      fractions = candidate;
    }
  }
  return { ...best, fractions, targetedPeak, aa, ba, bb };
}

function ci(groups, statistic) {
  const draw = random(72924);
  const draws = Array.from({ length: 2000 }, () =>
    statistic(groups.map(() => groups[draw(groups.length)])));
  return [percentile(draws, 0.025), percentile(draws, 0.975)];
}

function median(values) {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered.length ? (ordered[Math.floor((ordered.length - 1) / 2)] + ordered[Math.floor(ordered.length / 2)]) / 2 : null;
}

function prepareTopologies(mild) {
  const networks = sampledSeeds.map(seed => {
    const graph = topology(seed);
    const cycle = [graph.nodes.map(() => 1)];
    const hot = shuffle(graph.nodes.filter(node => graph.neighbors[node].length >= 5), random(seed + 73)).slice(0, 2);
    const a = demand(graph, graph.nodes.map(() => 1));
    return { seed, graph, cycle, hot, a, A: plan(graph, a) };
  });
  // Select a common amplitude from planned loads alone, before any packet runs.
  const candidates = mild ? [25, 20, 15, 10, 5] : [52];
  const screened = [];
  for (const shiftPercent of candidates) {
    const configured = networks.map(({ graph, hot, a, A, cycle, ...rest }) => {
      const b = shiftedDemand(graph, hot, shiftPercent);
      const B = plan(graph, b);
      const robust = compromise(graph, A, B, a, b, cycle);
      return { graph, hot, cycle, a, b, A, B, robust, ...rest };
    });
    const maxUpdated = Math.max(...configured.map(({ A, B }) => Math.floor(0.92 * A.lower) / B.lower));
    const maxReserved = Math.max(...configured.map(({ A, robust }) => Math.floor(0.92 * A.lower) * robust.targetedPeak));
    screened.push({ shiftPercent, maxUpdated, maxReserved });
    if (!mild || (maxUpdated <= 0.98 && maxReserved <= 1)) return { configured, shiftPercent, screened };
  }
  throw new Error('No common mild amplitude meets the pre-simulation headroom criteria');
}

function runStratum(loadTarget, configured, shiftPercent, mild) {
  const maxima = { kl: [], queue: [] };
  const controlKl = [];
  for (const seed of calibrationSeeds) {
    const graph = topology(seed);
    const A = plan(graph, demand(graph, graph.nodes.map(() => 1)));
    const rate = Math.floor(loadTarget * A.lower);
    for (let replicate = 0; replicate < 10; replicate++) {
      const steps = 5400;
      const packets = input(graph, rate, steps, Infinity, Infinity, [0, 1], seed * 137 + replicate);
      const epochs = klObservations(graph, packets, steps);
      const reference = trace(steps, rate, 1000, 1800);
      fixed(graph, packets, steps, rate, seed + replicate, A, null, () => 0, reference);
      const queue = queueObservations(reference.queue, epochs.map(row => row.t));
      maxima.kl.push(Math.max(...epochs.map(row => row.kl)));
      maxima.queue.push(Math.max(...queue));
      controlKl.push(...epochs.map(row => row.kl));
    }
  }
  const thresholds = { kl: percentile(maxima.kl, 0.95), queue: percentile(maxima.queue, 0.95),
    return: percentile(controlKl, 0.95) };
  const rows = [];
  const checks = [];
  for (const { seed, graph, cycle, hot, A, B, robust } of configured) {
    const rate = Math.floor(loadTarget * A.lower);
    const start = 1375 + random(seed + 19)(51);
    const oldSeed = seed * 1021;
    const s = sum(robust.ba.map(load => Math.max(0, rate * load - 1)));
    const crossingTime = Math.min(...robust.ba.map((load, node) => rate * load > 1 && load > robust.aa[node]
      ? width * (1 - rate * robust.aa[node]) / (rate * (load - robust.aa[node])) : Infinity));
    if (!mild) {
      const weakRate = Math.floor(0.22 * A.lower);
      const low = input(graph, weakRate, 2400, Infinity, Infinity, hot, oldSeed);
      for (const hopBias of mild ? [] : [0, 1]) {
        const t = trace(2400, weakRate, 1000, 1600);
        const info = simulateBackpressure(graph, low, { steps: 2400, rate: weakRate, serviceCycle: cycle, trace: t, hopBias });
        checks.push({ seed, hopBias, rate: weakRate, forwarded: info.forwarded, ...t.summarize() });
      }
    }
    for (const duration of durationGrid) {
      const end = start + duration;
      const steps = 3 * Math.ceil((end + 1150) / 3);
      const packets = input(graph, rate, steps, start, end, hot, oldSeed, shiftPercent);
      const react = solution(graph, packets, steps, thresholds);
      const variants = {
        old: [A, null, () => 0],
        reserveGlobal: [A, B, () => robust.fraction],
        reserve: [A, B, (_, destination) => robust.fractions[destination]],
        reactEarly: [A, react.newPlan, t => react.on !== null && t >= react.on && (react.off === null || t < react.off) ? 1 : 0],
        react: [A, react.newPlan, t => react.on !== null && t >= react.on && (react.off === null || t < react.off)
          ? (react.refresh !== null && t >= react.refresh ? 2 : 1) : 0, react.freshPlan],
        immediate: [A, B, t => Number(t >= start && t < end)],
        delay200: [A, B, t => Number(t >= start + 200 && t < end)],
        delay600: [A, B, t => Number(t >= start + 600 && t < end)],
      };
      const trajectories = {};
      for (const [method, [first, second, use, refreshed]] of Object.entries(variants)) {
        const measured = trajectories[method] = trace(steps, rate, start, start + 400);
        fixed(graph, packets, steps, rate, oldSeed + 313, first, second, use, measured, refreshed);
      }
      for (const hopBias of mild ? [] : [0, 1]) {
        const measured = trajectories['maxWeight' + hopBias] = trace(steps, rate, start, start + 400);
        simulateBackpressure(graph, packets, { steps, rate, serviceCycle: cycle, trace: measured, hopBias });
      }
      const ticks = react.epochs.map(row => row.t);
      const queueScores = queueObservations(trajectories.old.queue, ticks);
      const queueAlarm = ticks[queueScores.findIndex(x => x > thresholds.queue)] ?? null;
      const effectiveDelay = react.on !== null && react.on >= start && react.on < end ? react.on - start : null;
      const q = trajectories.react.queue;
      const immediate = trajectories.immediate.queue;
      const areaDiff = (start, end) => sum(q.slice(start, end).map((count, i) => count - immediate[start + i]));
      const recoveryStart = effectiveDelay === null ? null : react.on;
      let recoveryTime = null;
      if (recoveryStart !== null) {
        for (let t = recoveryStart; t + 150 <= end; t += 50) {
          if ([0, 50, 100].every(i => areaDiff(t + i, t + i + 50) / 50 <= Math.max(2, 0.1 * mean(immediate.slice(t + i, t + i + 50))))) {
            recoveryTime = t - recoveryStart;
            break;
          }
        }
      }
      rows.push({ seed, duration, start, steps, rate, realizedBaseLoad: rate / A.lower, oldUtilA: rate * Math.max(...robust.aa),
        oldUtilB: rate * Math.max(...robust.ba), oracleUtilB: rate * Math.max(...robust.bb), robustFraction: robust.fraction,
        reserveGlobalUtil: rate * robust.peak, reserveUtil: rate * robust.targetedPeak, robustFractions: robust.fractions,
        overloadSlope: s, headroomDelayLowerBound: Number.isFinite(crossingTime) && duration >= crossingTime ? crossingTime : null,
        klAlarm: react.on, refresh: react.refresh, returnToA: react.off, queueAlarm, effectiveDelay, recoveryTime,
        modeledWaitArea: effectiveDelay === null ? null : s * effectiveDelay * (effectiveDelay + 1) / 2,
        observedWaitRegret: effectiveDelay === null ? null : areaDiff(start, react.on),
        observedPostSwitchRegret: effectiveDelay === null ? null : areaDiff(react.on, steps),
        strategies: Object.fromEntries(Object.entries(trajectories).map(([name, value]) => [name, value.summarize()])) });
    }
    console.log('Completed topology seed ' + seed + ' at target load ' + loadTarget);
  }
  const curve = durationGrid.map(duration => {
    const samples = rows.filter(row => row.duration === duration);
    const difference = r => r.strategies.react.area - r.strategies.reserve.area;
    const alarms = samples.filter(row => row.effectiveDelay !== null);
    const longest = duration === durationGrid.at(-1);
    const paired = samples.map(difference);
    return { duration, meanDifference: mean(paired), ci95: ci(paired, mean),
      reactionWins: pct(paired.map(x => x < 0)), onTime: alarms.length,
      klMedianDelay: median(alarms.map(row => row.effectiveDelay)),
      queueMedianDelay: longest ? median(samples.filter(row => row.queueAlarm >= row.start && row.queueAlarm < row.start + duration)
        .map(row => row.queueAlarm - row.start)) : null,
      policies: Object.fromEntries(Object.keys(samples[0].strategies).map(name => [name,
        Object.fromEntries(Object.keys(samples[0].strategies[name]).map(key =>
          [key, mean(samples.map(row => row.strategies[name][key]).filter(Number.isFinite))]))])) };
  });
  const sanity = (mild ? [] : [0, 1]).map(hopBias => {
    const subset = checks.filter(row => row.hopBias === hopBias);
    return { hopBias, throughputFraction: mean(subset.map(row => row.throughput / row.rate)),
      completion600: mean(subset.map(row => row.cohortCompletion)), p95: mean(subset.map(row => row.cohortP95)),
      hopsPerDeliveredApprox: mean(subset.map(row => row.forwarded / (2400 * row.throughput))) };
  });
  const lowBias = checks.filter(row => row.hopBias === 1);
  if (lowBias.some(row => row.throughput / row.rate < 0.98 || row.cohortCompletion < 0.99)) {
    throw new Error('Biased Max-Weight failed the low-load sanity check');
  }
  return { loadTarget, thresholds, curve, sanity, rows, checks };
}

function solveRobustPaths(graph, a, b, trees, evaluation) {
  const { n } = graph;
  const groups = [];
  const work = new Float64Array(2 * n);
  const evaluationWork = new Float64Array(n);
  for (const destination of graph.nodes) {
    for (const source of graph.nodes) {
      if (source === destination) continue;
      const paths = new Map();
      for (const [treeIndex, tree] of trees.entries()) {
        const offset = destination * a.stateCount;
        const path = [];
        let state = 2 * n + source;
        while (state % n !== destination) {
          path.push(state % n);
          state = tree[offset + state];
          if (state < 0 || path.length > n + 1) throw new Error('Invalid candidate path');
        }
        const key = path.join(',');
        if (!paths.has(key)) paths.set(key, { treeIndex, path });
      }
      const weights = [a, b].map(problem => problem.frames[destination].inflow[source] / problem.demand);
      const evaluationWeight = evaluation ? evaluation.frames[destination].inflow[source] / evaluation.demand : 0;
      groups.push({ source, destination, weights, evaluationWeight, choices: [...paths.values()] });
    }
  }
  const solver = fileURLToPath(new URL('./robust-path-lp.py', import.meta.url));
  const solved = spawnSync(process.env.COMMFLOW_PYTHON || 'python', [solver], {
    encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    input: JSON.stringify({ nodes: n, groups: groups.map(({ weights, choices }) => ({ weights, paths: choices.map(choice => choice.path) })) }),
  });
  if (solved.error || solved.status !== 0) throw new Error(solved.error?.message ?? solved.stderr);
  const { peak, fractions } = JSON.parse(solved.stdout);
  const splits = Array(n * n);
  let index = 0;
  for (const { source, destination, weights, evaluationWeight, choices } of groups) {
    let cumulative = 0;
    const allocation = [];
    for (const { treeIndex, path } of choices) {
      const fraction = fractions[index++];
      if (!Number.isFinite(fraction) || fraction < -1e-9) throw new Error('Invalid LP path fraction');
      if (fraction <= 0) continue;
      cumulative += fraction;
      allocation.push({ treeIndex, cumulative });
      for (const [state, weight] of weights.entries()) {
        for (const node of path) work[state * n + node] += fraction * weight;
      }
      for (const node of path) evaluationWork[node] += fraction * evaluationWeight;
    }
    if (Math.abs(cumulative - 1) > 1e-7) throw new Error('LP fractions do not sum to one');
    allocation.at(-1).cumulative = 1;
    splits[source * n + destination] = allocation;
  }
  const peakA = Math.max(...work.subarray(0, n));
  const peakB = Math.max(...work.subarray(n));
  if (fractions.length !== index || !Number.isFinite(peak) || Math.abs(Math.max(peakA, peakB) - peak) > 1e-7) {
    throw new Error('Reconstructed LP load disagrees with the solver');
  }
  return { peakA, peakB, evaluationPeak: Math.max(...evaluationWork), splits, pathCount: index };
}

async function compareRobustPaths(configured, shiftPercent) {
  const original = JSON.parse(await readFile(new URL('reserve-or-react.json', out), 'utf8'));
  const rows = [];
  for (const { seed, graph, hot, a, b, A, B, robust } of configured) {
    const rate = Math.floor(original.loadTarget * A.lower);
    const start = 1375 + random(seed + 19)(51);
    const arrivalSeed = seed * 1021;
    const trees = A.trees.concat(B.trees);
    const { peakA, peakB, splits, pathCount } = solveRobustPaths(graph, a, b, trees);
    const lpUtil = rate * Math.max(peakA, peakB);
    if (lpUtil > rate * robust.targetedPeak + 1e-7) throw new Error('LP failed to reproduce a feasible upper bound');
    for (const duration of durationGrid) {
      const archived = original.rows.find(row => row.seed === seed && row.duration === duration);
      const end = start + duration;
      const steps = 3 * Math.ceil((end + 1150) / 3);
      if (archived.rate !== rate || archived.start !== start || archived.steps !== steps ||
          Math.abs(archived.reserveUtil - rate * robust.targetedPeak) > 1e-9) {
        throw new Error('Archived run setup differs from the reproduced scenario');
      }
      const packets = input(graph, rate, steps, start, end, hot, arrivalSeed, shiftPercent);
      const v3 = trace(steps, rate, start, start + 400);
      fixed(graph, packets, steps, rate, arrivalSeed + 313, A, B, (_, destination) => robust.fractions[destination], v3);
      if (v3.summarize().area !== archived.strategies.reserve.area) throw new Error('Archived reserve area did not reproduce');
      const draw = random(arrivalSeed + 313);
      const planByPacket = Uint16Array.from(packets.destinations, (destination, packet) => {
        const u = draw(2 ** 32) / 2 ** 32;
        return splits[packets.sources[packet] * graph.n + destination].find(choice => u < choice.cumulative).treeIndex;
      });
      const lp = trace(steps, rate, start, start + 400);
      simulate(graph, packets, [], { rate, budget: 0, warmup: 0, block: steps / 3, trace: lp,
        packetRoutes: { trees, planByPacket } });
      rows.push({ seed, duration, rate, pathCount, lpUtil, lpUtilA: rate * peakA, lpUtilB: rate * peakB,
        reserveUtil: archived.reserveUtil, adaptedUtil: archived.oracleUtilB,
        reserve: archived.strategies.reserve, react: archived.strategies.react, lp: lp.summarize() });
    }
    console.log(`Checked seed ${seed}: v3 ${(rate * robust.targetedPeak).toFixed(4)}, LP ${lpUtil.toFixed(4)}`);
  }
  const summarize = (samples, baseline) => {
    const differences = samples.map(row => row.react.area - row[baseline].area);
    return { n: samples.length, meanDifference: mean(differences), ci95: ci(differences, mean),
      reactWins: differences.filter(value => value < 0).length };
  };
  const curve = durationGrid.map(duration => {
    const samples = rows.filter(row => row.duration === duration);
    const paired = samples.filter(row => row.reserveUtil <= 1);
    return { duration, v3: summarize(samples, 'reserve'), lp: summarize(samples, 'lp'),
      lpCapacity: summarize(samples.filter(row => row.lpUtil <= 1 + 1e-7), 'lp'),
      commonCapacityV3: summarize(paired, 'reserve'), commonCapacityLp: summarize(paired, 'lp') };
  });
  await writeFile(new URL('reserve-or-react-robust-lp.json', out), JSON.stringify({ shiftPercent,
    loadTarget: original.loadTarget, curve, rows }, null, 2) + '\n');
}

async function main() {
  const mild = process.argv.includes('--mild');
  const { configured, shiftPercent, screened } = prepareTopologies(mild);
  if (process.argv.includes('--robust-lp')) {
    if (mild) throw new Error('The robust LP follow-up uses the archived strong-drift run');
    await compareRobustPaths(configured, shiftPercent);
    return;
  }
  const loadTargets = mild ? [0.72, 0.82, 0.92] : [0.92];
  const strata = loadTargets.map(loadTarget => runStratum(loadTarget, configured, shiftPercent, mild));
  const content = mild ? { calibrationSeeds, sampledSeeds, shiftPercent, screened, strata } :
    { calibrationSeeds, sampledSeeds, ...strata[0] };
  await mkdir(out, { recursive: true });
  await writeFile(new URL(mild ? 'reserve-or-react-mild.json' : 'reserve-or-react.json', out),
    JSON.stringify(content, null, 2) + '\n');
}

export { calibrationSeeds, ci, compromise, demand, durationGrid, fixed, input, klObservations, plan, sampledSeeds, shiftedDemand,
  solution, solveRobustPaths, topology, trace };

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
