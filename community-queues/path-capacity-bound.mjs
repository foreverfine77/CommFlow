import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { topology } from './topology.mjs';

const output = new URL('./results/', import.meta.url);
const spareHops = 2;
const iterations = 96;
const crossShare = 90;

export function prepare(graph, hotspots, customWeights) {
  const { n, nodes, size, neighbors, distances } = graph;
  const frames = [];
  const stateCount = n * (spareHops + 1);
  const scale = hotspots ? 2 : 1;
  const demand = scale * 100 * n * size * (size - 1);
  const hotspotNodes = hotspots ? new Set(hotspots.flat()) : null;
  for (const destination of nodes) {
    const d = distances[destination];
    const order = [...nodes].sort((a, b) => d[a] - d[b]);
    const stages = new Uint16Array(stateCount);
    const offsets = new Uint32Array(stateCount + 1);
    const transitions = [];
    let stage = 0;
    for (let slack = 0; slack <= spareHops; slack++) {
      for (const node of order) {
        const state = n * slack + node;
        stages[stage] = state;
        offsets[stage++] = transitions.length;
        if (node === destination) continue;
        for (const neighbor of neighbors[node]) {
          const excess = 1 + d[neighbor] - d[node];
          if (excess <= slack) transitions.push(n * (slack - excess) + neighbor);
        }
      }
    }
    offsets[stage] = transitions.length;
    const inflow = Uint32Array.from(nodes, node => {
      if (node === destination) return 0;
      if (customWeights) return customWeights(node, destination);
      return Math.floor(node / size) === Math.floor(destination / size)
        ? scale * (100 - crossShare) * size
        : crossShare * (size - 1) * (1 + (hotspotNodes?.has(destination) ? size / hotspots[0].length : 0));
    });
    frames.push({ stages, offsets, links: Uint16Array.from(transitions), inflow });
  }
  const actual = frames.reduce((total, { inflow }) => total + inflow.reduce((a, b) => a + b, 0), 0);
  if (!actual || (!customWeights && actual !== demand)) {
    throw new Error('Origin-destination weights do not sum to the declared demand');
  }
  return { frames, stateCount, demand: actual };
}

function pricePaths(graph, problem, tolls, keepTree = false) {
  const { n } = graph;
  const cost = new Float64Array(problem.stateCount);
  const chosen = new Int16Array(problem.stateCount);
  const flow = new Float64Array(problem.stateCount);
  const work = new Float64Array(n);
  const tree = keepTree ? new Int16Array(n * problem.stateCount) : null;
  let minCost = 0;
  for (const [destination, { stages, offsets, links, inflow }] of problem.frames.entries()) {
    for (let stage = 0; stage < stages.length; stage++) {
      const state = stages[stage];
      if (offsets[stage] === offsets[stage + 1]) {
        cost[state] = 0;
        chosen[state] = -1;
        continue;
      }
      let next = links[offsets[stage]];
      for (let i = offsets[stage] + 1; i < offsets[stage + 1]; i++) {
        if (cost[links[i]] < cost[next]) next = links[i];
      }
      cost[state] = tolls[state % n] + cost[next];
      chosen[state] = next;
    }
    if (tree) tree.set(chosen, destination * problem.stateCount);
    flow.fill(0);
    flow.set(inflow, spareHops * n);
    for (let node = 0; node < n; node++) minCost += inflow[node] * cost[spareHops * n + node];
    for (let stage = stages.length - 1; stage >= 0; stage--) {
      const state = stages[stage];
      const next = chosen[state];
      if (next < 0) continue;
      work[state % n] += flow[state];
      flow[next] += flow[state];
    }
  }
  if (!Number.isSafeInteger(minCost) || minCost !== work.reduce((total, value, node) => total + value * tolls[node], 0)) {
    throw new Error('The path charges and reconstructed node work disagree');
  }
  return { minCost, work, tree };
}

export function bounds(graph, problem, slots, { keepMixture = false } = {}) {
  const logWeight = Float64Array.from(graph.bridge, degree => degree ? 0 : -2);
  const cumulative = new Float64Array(graph.n);
  const bridgeTolls = Float64Array.from(graph.bridge, degree => Number(degree > 0));
  const bridgeCost = pricePaths(graph, problem, bridgeTolls).minCost;
  const bridgeSlots = bridgeTolls.reduce((total, toll, node) => total + toll * slots[node], 0);
  let best = { upper: bridgeCost > 0 ? problem.demand * bridgeSlots / (4 * bridgeCost) : Infinity, minCost: bridgeCost,
    weightedSlots: bridgeSlots, tolls: bridgeTolls };
  let lower = 0;
  let mixtureSize = 0;
  const trees = [];
  for (let iteration = 1; iteration <= iterations; iteration++) {
    const maxWeight = Math.max(...logWeight);
    const tolls = logWeight.map((value, node) => Math.round(10000 * Math.exp(value - maxWeight) * 4 / slots[node]));
    const { minCost, work, tree } = pricePaths(graph, problem, tolls, keepMixture);
    if (tree) trees.push(tree);
    const weightedSlots = tolls.reduce((total, price, node) => total + price * slots[node], 0);
    const upper = minCost > 0 ? problem.demand * weightedSlots / (4 * minCost) : Infinity;
    if (upper < best.upper) best = { upper, minCost, weightedSlots, tolls };
    const current = work.map((value, node) => 4 * value / (slots[node] * problem.demand));
    const scale = 1 / Math.max(...current);
    let maximum = 0;
    for (let node = 0; node < graph.n; node++) {
      logWeight[node] += scale * current[node];
      cumulative[node] += work[node];
      maximum = Math.max(maximum, 4 * cumulative[node] / slots[node]);
    }
    const candidateLower = problem.demand * iteration / maximum;
    if (candidateLower > lower) {
      lower = candidateLower;
      mixtureSize = iteration;
    }
  }
  if (!Number.isFinite(best.upper) || best.upper + 1e-10 < lower) throw new Error('Fractional path bounds are inconsistent');
  return { ...best, lower, mixtureSize, trees: keepMixture ? trees.slice(0, mixtureSize) : undefined };
}

async function run() {
  const assignments = (await readFile(new URL('capacity-assignments.csv', output), 'utf8')).trim().split(/\r?\n/)
    .slice(1).map(line => line.split(',').map(Number));
  const graphs = [...new Set(assignments.map(([seed, edges]) => `${seed}/${edges}`))];
  const rows = ['seed,crossEdges,crossShare,arm,iterations,fractionalLower,fractionalUpper,demandNumerator,weightedSlots4,minimumPathCostNumerator,tollsByNode'];
  for (const key of graphs) {
    const [seed, edges] = key.split('/').map(Number);
    const graph = topology(seed, edges);
    const problem = prepare(graph);
    for (const arm of ['baseline', 'bridge']) {
      const slots = new Uint8Array(graph.n).fill(4);
      if (arm === 'bridge') {
        for (const [s, e, , , recipient, , donor] of assignments) {
          if (s !== seed || e !== edges) continue;
          slots[recipient]++;
          slots[donor]--;
        }
      }
      const result = bounds(graph, problem, slots);
      rows.push([seed, edges, crossShare, arm, iterations, result.lower, result.upper,
        problem.demand, result.weightedSlots, result.minCost, result.tolls.join('|')].join(','));
      console.log(`${key}/${arm}: ${result.lower.toFixed(2)}–${result.upper.toFixed(2)} packets per step`);
    }
  }
  await writeFile(new URL('path-capacity-bounds.csv', output), `${rows.join('\n')}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await run();
