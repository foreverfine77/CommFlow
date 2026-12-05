import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { bounds, prepare } from '../path-capacity-bound.mjs';
import { simulate } from '../simulation.mjs';
import { random, shuffle } from '../topology.mjs';
import { blockMeans, createTrace, mean, sustained } from './demand-shift-metrics.mjs';
import { routeLoads } from './headroom-projection.mjs';
import { graphFrom } from './graph-from-edges.mjs';

function synthetic(seed, count, cross) {
  const draw = random(seed);
  const n = 60;
  const size = n / count;
  const side = node => Math.floor(node / size);
  const pairs = Array.from({ length: n }, (_, a) =>
    Array.from({ length: a }, (_, b) => [b, a])).flat();
  if (cross === null) {
    // G(n,m) conditioned on connectivity. Demand labels are assigned independently of edges.
    for (let attempt = 0; attempt < 100; attempt++) {
      const graph = graphFrom(n, count, shuffle(pairs, draw).slice(0, 204));
      if (graph) return graph;
    }
    throw new Error('Unable to sample connected random graph');
  }
  const ring = (length, offset) => Array.from({ length }, (_, i) =>
    [offset + i, offset + (i + 1) % length].sort((a, b) => a - b));
  const inside = Array.from({ length: count }, (_, i) => ring(size, i * size)).flat();
  const order = shuffle(Array.from({ length: count }, (_, i) => i), draw);
  const anchors = order.map(group => group * size + draw(size));
  const crossRing = anchors.map((node, i) => [node, anchors[(i + 1) % anchors.length]].sort((a, b) => a - b));
  const outside = crossRing.slice(0, count === 2 ? 1 : count);
  const used = new Set([...inside, ...outside].map(edge => edge.join('/')));
  const remaining = pairs.filter(edge => !used.has(edge.join('/')));
  const inPool = remaining.filter(([a, b]) => side(a) === side(b));
  const outPool = remaining.filter(([a, b]) => side(a) !== side(b));
  return graphFrom(n, count, [...inside, ...outside, ...shuffle(inPool, draw).slice(0, 204 - cross - inside.length),
    ...shuffle(outPool, draw).slice(0, cross - outside.length)]);
}

function geantGraph(text) {
  const nodes = [...text.match(/^NODES\s*\(\s*\n(.*?)^\)/ms)[1].matchAll(
    /^\s*(\S+)\s+\(\s*([\d.-]+)\s+([\d.-]+)\s*\)/gm)].sort((a, b) => Number(a[2]) - Number(b[2]));
  const ids = new Map(nodes.map((match, i) => [match[1], i]));
  const edges = [...text.match(/^LINKS\s*\(\s*\n(.*?)^\)/ms)[1].matchAll(
    /^\s*\S+\s+\(\s*(\S+)\s+(\S+)\s*\)/gm)].map(match => [ids.get(match[1]), ids.get(match[2])]);
  const graph = graphFrom(nodes.length, 2, edges);
  if (graph?.n !== 22 || graph.edges !== 36) throw new Error('Unexpected GEANT topology');
  return graph;
}

function hotspotGroups(graph, seed, location, count) {
  const draw = random(seed);
  const { nodes, groups, distances, size } = graph;
  const distance = nodes.map(node => Math.min(...groups.bridge.map(bridge => distances[node][bridge])));
  return Array.from({ length: graph.count }, (_, group) => {
    const local = shuffle(nodes.slice(group * size, (group + 1) * size), draw);
    local.sort((a, b) => location === 'near' ? distance[a] - distance[b] : distance[b] - distance[a]);
    return local.slice(0, count);
  });
}

function demand(graph, intensity, hotspots) {
  const { n, size, side } = graph;
  const k = hotspots?.[0].length ?? 1;
  const selected = new Set(hotspots?.flat());
  return prepare(graph, null, (a, b) => side(a) === side(b) ? (n - size) * 1000 * k
    : 90 * (size - 1) * ((100 - intensity) * k + (selected.has(b) ? intensity * size : 0)));
}

function traffic(graph, rate, steps, anchor, intensity, hotspots, seed) {
  const { n, size, side } = graph;
  const draws = Array.from({ length: 6 }, (_, i) => random(seed + 8423 * i));
  const sources = new Uint16Array(rate * steps);
  const destinations = new Uint16Array(sources.length);
  for (let p = 0; p < sources.length; p++) {
    const origin = sources[p] = draws[0](n);
    const sourceSide = side(origin);
    const cross = draws[1](100) < 90;
    const targetGroup = draws[2](graph.count - 1);
    const other = targetGroup + Number(targetGroup >= sourceSide);
    const local = draws[3](cross ? size : size - 1);
    const focus = draws[4](100) < intensity;
    const hotspot = draws[5](hotspots?.[other].length ?? 1);
    destinations[p] = cross
      ? (p >= anchor * rate && focus ? hotspots[other][hotspot] : other * size + local)
      : sourceSide * size + local + Number(local >= origin % size);
  }
  return { sources, destinations, maxRate: rate };
}

function simulateCase(graph, rate, anchor, intensity, hotspots, seed, plan) {
  const steps = 3300;
  const packets = traffic(graph, rate, steps, anchor, intensity, hotspots, seed);
  const choose = random(seed + 57913);
  const packetRoutes = { trees: plan.trees,
    planByPacket: Uint8Array.from(packets.sources, () => choose(plan.mixtureSize)) };
  const trace = createTrace(steps, anchor, rate);
  simulate(graph, packets, [], { rate, warmup: anchor, budget: 0, block: (steps - anchor) / 3, trace, packetRoutes });
  return { area: trace.summarize().cumulativeQueue,
    onset: sustained(blockMeans(trace.queue, anchor, anchor + 1800, 200), 200, rate).onsetOffset };
}

const cases = [];
const source = new URL('./public-data/geant-topology.txt', import.meta.url);
const geant = await readFile(source, 'utf8');
const geantSha256 = createHash('sha256').update(geant).digest('hex');
if (geantSha256 !== 'ff316c23220ff4485deafcb8701d49c353db0c80072152df3ed9023ed4b4f4ff') {
  throw new Error('Unexpected SHA-256 for the SNDlib GEANT input');
}
for (const seed of [9113, 9321, 9689]) {
  for (const count of [2, 4]) {
    for (const cross of [16, 64, null]) {
      cases.push({ seed, name: cross === null ? 'G(n,m)' : 'planted', graph: synthetic(seed, count, cross) });
    }
  }
  cases.push({ seed, name: 'GEANT', graph: geantGraph(geant) });
}
const results = [];
const topology = [];
for (const { seed, name, graph } of cases) {
  const cycle = [graph.nodes.map(() => 1)];
  const normal = demand(graph, 0);
  const plan = bounds(graph, normal, graph.nodes.map(() => 4), { keepMixture: true });
  const rate = Math.max(1, Math.floor(0.9 * plan.lower));
  const control = new Map([900, 1500].map(anchor => [anchor, simulateCase(graph, rate, anchor, 0, null, seed, plan)]));
  topology.push({ seed, name, groups: graph.count, cross: graph.cross, edges: graph.edges, load: rate / plan.lower });
  for (const k of [2, 5]) {
    for (const location of ['near', 'far']) {
      const hotspots = hotspotGroups(graph, seed + 99, location, k);
      const bridgeDistance = mean(hotspots.flat().map(node =>
        Math.min(...graph.groups.bridge.map(bridge => graph.distances[node][bridge]))));
      for (const intensity of [20, 50]) {
        const loads = routeLoads(graph, demand(graph, intensity, hotspots), cycle, plan.trees, plan.mixtureSize);
        const utilization = rate * Math.max(...loads);
        for (const anchor of [900, 1500]) {
          const { area, onset } = simulateCase(graph, rate, anchor, intensity, hotspots, seed, plan);
          results.push({ name, seed, groups: graph.count, cross: graph.cross, rate, k, location, bridgeDistance, intensity,
            anchor, utilization, area, extraArea: area - control.get(anchor).area, onset, controlOnset: control.get(anchor).onset });
        }
      }
    }
  }
  console.log([name, seed, graph.count, graph.cross].join('/'));
}
const report = ['# 需求参数面与拓扑对照', '',
  '合成拓扑各为 60 节点、204 边，比较 2 / 4 个等大小社团、16 / 64 条跨边，以及带外生需求分组的连通 G(n,m)。GEANT 采用 SNDlib 的 22 节点、36 条边，按经度平分两组用于生成受控需求。各拓扑用相同的每节点单位服务能力，发包率取基准分流容量的 90% 向下取整。GEANT 的三个种子只改变需求与路径抽样。', '',
  '对每组配置完整交叉每群 2 / 5 个热点、20% / 50% 的跨群热点份额、距分组边界较近 / 较远的位置，以及第 900 / 1,500 步变化。热点按节点到最近跨边端点的最短距离排序，同距随机打破。若图中多数节点本身为跨边端点，近远的距离可能相同。额外队列面积以相同到达随机数、同一时点窗口的稳定需求为参照。', '',
  '| 拓扑 | 分组 | 跨边 | 场景 | 积压检出 | 平均利用率 | 平均增量（包·步） | 近 / 远热点平均距边界 |',
  '|---|---:|---:|---:|---:|---:|---:|---:|'];
for (const [key, group] of Map.groupBy(results, row => [row.name, row.groups, row.name === 'planted' ? row.cross : '各图'].join(' | '))) {
  const distance = location => mean(group.filter(row => row.location === location).map(row => row.bridgeDistance)).toFixed(2);
  report.push('| ' + [key, group.length, group.filter(row => row.onset !== null).length,
    mean(group.map(row => row.utilization)).toFixed(3), mean(group.map(row => row.extraArea)).toFixed(0),
    distance('near') + ' / ' + distance('far')].join(' | ') + ' |');
}
report.push('', '## 参数分组的边际汇总', '',
  '| 参数 | 取值 | 积压检出 / 样本 | 平均额外队列（包·步） |',
  '|---|---|---:|---:|');
for (const factor of ['k', 'intensity', 'location', 'anchor']) {
  for (const [value, group] of Map.groupBy(results, row => row[factor])) {
    report.push('| ' + [factor, value, group.filter(row => row.onset !== null).length + ' / ' + group.length,
      mean(group.map(row => row.extraArea)).toFixed(0)].join(' | ') + ' |');
  }
}
report.push('', '结果提供控制参数和拓扑的交叉对照。固定等大小社团的生成法便于控制边数。LFR 可进一步检验重尾度数与不等社区大小下的表现。');
const out = new URL('./follow-up-results/', import.meta.url);
await mkdir(out, { recursive: true });
await Promise.all([
  writeFile(new URL('demand-surface.md', out), report.join('\n') + '\n'),
  writeFile(new URL('demand-surface.json', out), JSON.stringify({ geantSha256, topology, results }, null, 2) + '\n'),
]);
