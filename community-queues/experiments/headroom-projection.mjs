import { prepare } from '../path-capacity-bound.mjs';

export function routeLoads(graph, problem, serviceCycle, trees, count, byDestination = false) {
  const { n } = graph;
  const { frames, stateCount, demand } = problem;
  const treeSize = n * stateCount;
  const plans = Array.isArray(trees) ? trees
    : Array.from({ length: count }, (_, i) => trees.subarray(i * treeSize, (i + 1) * treeSize));
  if (!count || plans.length !== count || plans.some(plan => plan.length !== treeSize) ||
      (!Array.isArray(trees) && trees.length !== count * treeSize)) throw new Error('Invalid route dimensions');
  const work = new Float64Array(n);
  const split = byDestination ? graph.nodes.map(() => new Float64Array(n)) : null;
  const flow = new Float64Array(stateCount);
  for (const tree of plans) {
    for (const [destination, { inflow, stages }] of frames.entries()) {
      const targetWork = split?.[destination] ?? work;
      const offset = destination * stateCount;
      flow.fill(0);
      flow.set(inflow, 2 * n);
      for (let i = stages.length - 1; i >= 0; i--) {
        const state = stages[i];
        const next = tree[offset + state];
        if (next < 0) continue;
        const packets = flow[state];
        targetWork[state % n] += packets;
        flow[next] += packets;
      }
    }
  }
  const divisor = graph.nodes.map(node => serviceCycle.reduce((sum, phase) => sum + phase[node], 0) /
    serviceCycle.length * demand * count);
  const normalize = values => values.map((value, node) => value / divisor[node]);
  return split ? split.map(normalize) : normalize(work);
}

function capacityOf(loads) {
  const maximum = Math.max(...loads);
  const capacity = 1 / maximum;
  const bottleneck = loads.indexOf(maximum);
  if (!Number.isFinite(capacity) || capacity <= 0) throw new Error('Path mixture has no valid capacity');
  return { capacity, bottleneck };
}

export function project(graph, routes, trees, withRobust = false) {
  const { serviceCycle, hotspots } = routes;
  const demandA = prepare(graph);
  const demandB = prepare(graph, hotspots);
  const evaluate = (problem, plan) => routeLoads(graph, problem, serviceCycle, trees[plan], routes.trees[plan].count);
  const aa = evaluate(demandA, 'A');
  const bb = evaluate(demandB, 'B');
  const ba = evaluate(demandB, 'A');
  const normal = capacityOf(aa);
  const updated = capacityOf(bb);
  if (Math.abs(normal.capacity - routes.trees.A.lower) > 1e-9 ||
      Math.abs(updated.capacity - routes.trees.B.lower) > 1e-9) {
    throw new Error('Projected A→A or B→B capacity differs from the path planner');
  }
  const staleLoadsAt = percent => aa.map((load, node) => load + (ba[node] - load) * percent / 50);
  const staleCapacityAt = percent => capacityOf(staleLoadsAt(percent)).capacity;
  const result = { normal, updated, old: capacityOf(ba), staleCapacityAt, staleLoadsAt };
  if (!withRobust) return result;
  const ab = evaluate(demandA, 'B');
  let best = Infinity;
  const mix = (a, b, weight) => a.map((value, node) => ((100 - weight) * value + weight * b[node]) / 100);
  for (let bPercent = 0; bPercent <= 100; bPercent++) {
    const a = mix(aa, ab, bPercent);
    const b = mix(ba, bb, bPercent);
    const load = Math.max(...a, ...b);
    if (load < best - 1e-15) {
      best = load;
      result.robust = { bPercent, capacityA: capacityOf(a).capacity, capacityB: capacityOf(b).capacity,
        worstCapacity: 1 / load, pureAWorstCapacity: 1 / Math.max(...aa, ...ba),
        pureBWorstCapacity: 1 / Math.max(...ab, ...bb) };
    }
  }
  return result;
}

