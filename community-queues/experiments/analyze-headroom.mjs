import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { basename, dirname } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { topology, random } from '../topology.mjs';
import { mean } from './demand-shift-metrics.mjs';
import { project } from './headroom-projection.mjs';

const root = new URL('./runs/', import.meta.url);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const decodeJson = async url => JSON.parse(await readFile(url, 'utf8'));
const scenarioKey = row => [row.topology_seed, row.cross_edges, row.rate, row.route_replicate].join('/');
const graphKey = row => [row.topology_seed, row.cross_edges].join('-');
const verifiedBatches = new Map();
const projections = new Map();

export async function manifest(name) {
  const [header, ...lines] = (await readFile(new URL(name, import.meta.url), 'utf8')).trim().split(/\r?\n/);
  const columns = header.split(',');
  return { name, rows: lines.map(line => Object.fromEntries(line.split(',').map((value, i) => [columns[i], value]))) };
}

async function readHashed(url, digest) {
  const data = await readFile(url);
  if (hash(data) !== digest) throw new Error('Checksum mismatch: ' + fileURLToPath(url));
  return data;
}

async function readTrees(routeDir, routes) {
  const trees = {};
  for (const [demand, plan] of Object.entries(routes.trees)) {
    const buffer = gunzipSync(await readHashed(new URL(plan.file, routeDir), plan.sha256));
    const data = new Int16Array(buffer.length / 2);
    for (let i = 0; i < data.length; i++) data[i] = buffer.readInt16LE(2 * i);
    trees[demand] = data;
  }
  return trees;
}

async function readProjection(record, row, planName) {
  // Resolve archived paths relative to the run directory so the repository can be moved.
  const batchId = basename(dirname(record.snapshot.path.replaceAll('\\', '/')));
  const batch = new URL('batches/' + batchId + '/', root);
  if (!verifiedBatches.has(batchId)) {
    const meta = await decodeJson(new URL('batch.json', batch));
    if (hash(JSON.stringify(meta.files)) !== meta.snapshotSha256) throw new Error('Invalid batch source manifest');
    for (const [name, digest] of Object.entries(meta.files)) {
      await readHashed(new URL('source/' + name, batch), digest);
    }
    verifiedBatches.set(batchId, meta);
  }
  const source = verifiedBatches.get(batchId);
  if (source.snapshotSha256 !== record.snapshot.sha256 ||
      source.files['experiments/' + planName] !== record.manifestSha256) throw new Error('Execution uses a different plan');
  const routeDir = new URL('routes/' + graphKey(row) + '/', batch);
  const projectionKey = routeDir.href + '|' + record.routeMetadataSha256;
  if (!projections.has(projectionKey)) {
    const routes = JSON.parse(await readHashed(new URL('routes.json', routeDir), record.routeMetadataSha256));
    const trees = await readTrees(routeDir, routes);
    const family = routes.topologyFamily ?? 'preferential';
    const withRobust = ['E012', 'E013'].includes(row.experiment_id);
    if (withRobust && family !== 'ring') throw new Error('Execution route archive has the wrong topology family');
    if (row.topology_family && row.topology_family !== family) throw new Error('Manifest and archived topology differ');
    const graph = topology(Number(row.topology_seed), Number(row.cross_edges), family);
    const result = project(graph, routes, trees, withRobust);
    if (withRobust && JSON.stringify(routes.robust) !== JSON.stringify(result.robust)) {
      throw new Error('The archived robust mixture disagrees with its recomputed optimum');
    }
    const loadPlans = async () => {
      const data = await readTrees(routeDir, routes);
      const plans = Object.fromEntries(Object.entries(routes.trees).map(([name, plan]) => {
        const length = data[name].length / plan.count;
        return [name, { mixtureSize: plan.count, trees: Array.from({ length: plan.count },
          (_, i) => data[name].subarray(i * length, (i + 1) * length)) }];
      }));
      return { ...plans, robust: result.robust ?? project(graph, routes, data, true).robust };
    };
    projections.set(projectionKey, { ...result, family, hotspots: routes.hotspots, serviceCycle: routes.serviceCycle, loadPlans });
  }
  return projections.get(projectionKey);
}

export async function load(row, planName) {
  const dir = new URL(row.experiment_id + '/' + row.run_id + '/', root);
  const attempts = (await readdir(dir)).filter(name => /^A\d+$/.test(name)).sort((a, b) => +a.slice(1) - +b.slice(1));
  for (const attempt of attempts) {
    const where = new URL(attempt + '/', dir);
    let record;
    try {
      record = await decodeJson(new URL('execution.json', where));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (record.exitCode !== 0) continue;
    if (record.executionId !== row.run_id + '-' + attempt ||
        Object.keys(row).some(key => row[key] !== record.config[key])) throw new Error('Run mismatch: ' + row.run_id);
    const projection = await readProjection(record, row, planName);
    const metrics = JSON.parse(await readHashed(new URL('metrics.json', where), record.outputs['metrics.json']));
    const raw = await readHashed(new URL('queues.csv.gz', where), record.outputs['queues.csv.gz']);
    const [, ...lines] = gunzipSync(raw).toString('utf8').trim().split('\n');
    const rate = Number(row.rate);
    const change = Number(row.demand_switch_step);
    let queue = 0;
    let cumulative = 0;
    let preSwitchCumulative = 0;
    const bridgeTrace = new Int32Array(lines.length);
    const trace = Int32Array.from(lines, (line, index) => {
      const [step, total, bridge, delivered] = line.split(',').map(Number);
      if (step !== index || total !== queue + rate - delivered || bridge < 0 || bridge > total) {
        throw new Error('Queue conservation mismatch: ' + record.executionId + '/' + index);
      }
      queue = total;
      bridgeTrace[index] = bridge;
      if (index >= change - 1200 && index < change) preSwitchCumulative += total;
      if (index >= change && index < change + 1200) cumulative += total;
      return total;
    });
    if (trace.length !== Number(row.end_step_exclusive) || cumulative !== metrics.cumulativeQueue ||
        queue !== metrics.finalQueue) throw new Error('Queue summary mismatch: ' + record.executionId);
    return { row, record, metrics, trace, bridgeTrace, projection, preSwitchCumulative };
  }
  throw new Error('No successful execution: ' + row.run_id);
}

export async function dataset(plan, records, withRobust = false) {
  const groups = Map.groupBy(records, scenarioKey);
  const samples = [];
  for (const group of groups.values()) {
    if (group.length !== (withRobust ? 5 : 4)) throw new Error('Wrong number of matched strategies');
    const match = delay => group.find(row => row.reroute_step === delay);
    const oldRow = group.find(row => row.strategy === 'static_A');
    const { topology_seed, cross_edges, rate, route_replicate, demand_switch_step } = oldRow;
    const change = Number(demand_switch_step);
    const runs = [];
    const paired = [oldRow, match(String(change)), match(String(change + 200)), match(String(change + 600))];
    if (withRobust) paired.push(group.find(row => row.strategy === 'robust_AB'));
    if (paired.some(row => !row)) throw new Error('Missing matched strategy: ' + scenarioKey(oldRow));
    for (const row of paired) {
      runs.push(await load(row, plan.name));
    }
    const [fixed, now, late200, late600, robust] = runs;
    const signature = fixed.record.arrivalSha256;
    for (const trial of [now, late200, late600]) {
      if (trial.record.arrivalSha256 !== signature || trial.row.route_seed !== oldRow.route_seed ||
          trial.projection.old.capacity !== fixed.projection.old.capacity ||
          fixed.trace.subarray(0, Number(trial.row.reroute_step)).some((value, index) => value !== trial.trace[index])) {
        throw new Error('Paired run differs before reroute: ' + trial.record.executionId);
      }
    }
    const { normal, old: stale, updated } = fixed.projection;
    const change200 = late200.metrics.cumulativeQueue - now.metrics.cumulativeQueue;
    const change600 = late600.metrics.cumulativeQueue - now.metrics.cumulativeQueue;
    const outcomes = {};
    for (const size of [200, 600]) {
      const timing = fixed.metrics.sustained[size];
      outcomes['onset' + size] = timing.onsetOffset;
      outcomes['detected' + size] = timing.detectionOffset;
      outcomes['censored' + size] = timing.rightCensoredAt;
      if (robust) {
        outcomes['updatedDetected' + size] = now.metrics.sustained[size].detectionOffset;
        outcomes['robustDetected' + size] = robust.metrics.sustained[size].detectionOffset;
      }
    }
    if (robust) {
      if (robust.record.arrivalSha256 !== signature || robust.row.route_seed !== oldRow.route_seed ||
          JSON.stringify(robust.projection.robust) !== JSON.stringify(fixed.projection.robust)) {
        throw new Error('Robust policy is unpaired: ' + robust.record.executionId);
      }
      const oldQueue = fixed.metrics.cumulativeQueue;
      const nowQueue = now.metrics.cumulativeQueue;
      const mixtureQueue = robust.metrics.cumulativeQueue;
      Object.assign(outcomes, {
        oldQueue, nowQueue, mixtureQueue, bPercent: robust.projection.robust.bPercent,
        robustCapacityA: robust.projection.robust.capacityA, robustCapacityB: robust.projection.robust.capacityB,
        robustWorstCapacity: robust.projection.robust.worstCapacity,
        pureAWorstCapacity: robust.projection.robust.pureAWorstCapacity,
        pureBWorstCapacity: robust.projection.robust.pureBWorstCapacity,
        robustVsOld: mixtureQueue - oldQueue, robustVsNow: mixtureQueue - nowQueue,
        robustVsLate200: mixtureQueue - late200.metrics.cumulativeQueue,
        robustVsLate600: mixtureQueue - late600.metrics.cumulativeQueue,
        robustBeforeVsOld: robust.preSwitchCumulative - fixed.preSwitchCumulative,
      });
    }
    samples.push({ seed: Number(topology_seed), crossEdges: Number(cross_edges), rate: Number(rate),
      replicate: route_replicate, oldCapacity: stale.capacity, updatedCapacity: updated.capacity,
      normalCapacity: normal.capacity, oldHeadroom: stale.capacity - Number(rate),
      oldRisk: Number(rate) / stale.capacity, updatedRisk: Number(rate) / updated.capacity,
      bottleneck: stale.bottleneck, ...outcomes, updatedDetected200: now.metrics.sustained[200].detectionOffset,
      delay200: change200, delay600: change600, extra600vs200: change600 - change200,
      executions: runs.map(run => run.record.executionId).join('|') });
  }
  return samples;
}

const concordance = (a, b) => a > b ? 1 : a < b ? 0 : 0.5;

export function ranking(samples, size, seeds) {
  const seedIndex = new Map(seeds.map((seed, i) => [seed, i]));
  const k = seeds.length;
  const pairs = Array.from({ length: k * k }, () => Array(6).fill(0));
  const hits = samples.filter(row => row['detected' + size] !== null);
  const censored = samples.filter(row => row['detected' + size] === null);
  for (const hit of hits) {
    for (const miss of censored) {
      const stats = pairs[seedIndex.get(hit.seed) * k + seedIndex.get(miss.seed)];
      const rank = concordance(hit.oldRisk, miss.oldRisk);
      stats[0] += rank;
      stats[1] += concordance(hit.rate, miss.rate);
      stats[2] += concordance(hit.updatedRisk, miss.updatedRisk);
      stats[3]++;
      if (hit.rate === miss.rate) {
        stats[4] += rank;
        stats[5]++;
      }
    }
  }
  return weights => {
    const totals = Array(6).fill(0);
    for (let a = 0; a < k; a++) {
      for (let b = 0; b < k; b++) {
        const multiplier = weights[a] * weights[b];
        if (multiplier) pairs[a * k + b].forEach((value, i) => { totals[i] += multiplier * value; });
      }
    }
    const [old, rate, updated, count, within, withinCount] = totals;
    return { oldAuc: old / count, rateAuc: rate / count, updatedAuc: updated / count,
      diffRate: (old - rate) / count, diffUpdated: (old - updated) / count, withinRateAuc: within / withinCount };
  };
}

export function summarize(samples, size, withIntervals) {
  const bySeed = Map.groupBy(samples, row => row.seed);
  const seeds = [...bySeed.keys()];
  const getRanks = ranking(samples, size, seeds);
  const metrics = weights => {
    const count = weights.reduce((a, b) => a + b, 0);
    const deltas = ['delay200', 'delay600', 'extra600vs200'].map(key =>
      seeds.reduce((sum, seed, i) => sum + weights[i] * mean(bySeed.get(seed).map(row => row[key])), 0) / count);
    return { ...getRanks(weights), delay200: deltas[0], delay600: deltas[1], extra600vs200: deltas[2] };
  };
  const estimates = metrics(seeds.map(() => 1));
  const draw = random(410811);
  const simulations = [];
  if (withIntervals) {
    for (let iter = 0; iter < 2000; iter++) {
      const weights = seeds.map(() => 0);
      for (const seed of seeds) weights[draw(seeds.length)]++;
      simulations.push(metrics(weights));
    }
  }
  const intervals = {};
  for (const key of Object.keys(estimates)) {
    const values = simulations.map(sample => sample[key]).filter(Number.isFinite).sort((a, b) => a - b);
    intervals[key] = values.length ? [values[Math.floor(0.025 * (values.length - 1))],
      values[Math.ceil(0.975 * (values.length - 1))]] : null;
  }
  const split = [true, false].map(overload => {
    const group = samples.filter(row => (row.oldRisk > 1) === overload);
    const detectedBy = [600, 1200, 3600].map(horizon =>
      group.filter(row => row['detected' + size] !== null && row['detected' + size] <= horizon).length);
    return { overload, count: group.length, detectedBy, censored: group.length - detectedBy[2],
      updatedDetected: group.filter(row => row.updatedDetected200 !== null).length };
  });
  const directions = [...bySeed].map(([seed, rows]) => ({ seed, size, observations: rows.length,
    detected: rows.filter(row => row['detected' + size] !== null).length,
    meanExtra600vs200: mean(rows.map(row => row.extra600vs200)),
    positiveDelayContrast: rows.filter(row => row.extra600vs200 > 0).length }));
  return { estimates, intervals, split, directions };
}

function delayConcordance(samples, key) {
  let matches = 0;
  let pairs = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = samples[i];
    for (let j = i + 1; j < samples.length; j++) {
      const b = samples[j];
      if (a.rate !== b.rate || a.oldRisk === b.oldRisk || a[key] === b[key]) continue;
      matches += Number((a.oldRisk > b.oldRisk) === (a[key] > b[key]));
      pairs++;
    }
  }
  return { comparablePairs: pairs, concordance: matches / pairs };
}

async function main() {
  const previousPlan = await manifest('planned-runs.csv');
  const newPlan = await manifest('planned-runs-E011.csv');
  const exploratory = await dataset(previousPlan, previousPlan.rows.filter(row =>
    row.experiment_id === 'E010' || (row.experiment_id === 'E009' && row.timeline === 'A-B' && row.strategy !== 'full_waiting')));
  const replication = await dataset(newPlan, newPlan.rows);
  const oldResults = [200, 600].map(size => summarize(exploratory, size, false));
  const newResults = [200, 600].map(size => summarize(replication, size, true));
  const secondary = Object.fromEntries(['delay200', 'delay600', 'extra600vs200'].map(key => [key, delayConcordance(replication, key)]));

  const format = (value, digits = 3) => Number.isFinite(value) ? value.toFixed(digits) : '—';
  const effect = (stats, key, digits) => {
    const interval = stats.intervals[key];
    return format(stats.estimates[key], digits) + (interval ? ' [' + interval.map(value => format(value, digits)).join(', ') + ']' : '');
  };
  const primary = newResults[0];
  const conclusion = [
    primary.intervals.diffRate?.[0] > 0 && primary.intervals.diffUpdated?.[0] > 0,
    primary.intervals.withinRateAuc?.[0] > 0.5,
    primary.intervals.extra600vs200?.[0] > 0,
  ];
  const report = [
    '# E011 容量余量与需求突变后的积压',
    '',
    '先用 E009–E010 的 40 个配对场景探索。随后按固定方案，在 12 个新拓扑种子、两档跨边数、5 档负载和每场景 3 次重复上核验。E011 共 360 个配对场景、1,440 次执行。区间按拓扑种子整组抽样。',
    '',
    '| 结果 | 旧数据，200 步块 | 新数据，200 步块 | 新数据，600 步块 |',
    '|---|---:|---:|---:|',
  ];
  for (const [label, key, digits] of [
    ['旧路线利用率 AUC', 'oldAuc', 3], ['只用发包率的 AUC', 'rateAuc', 3],
    ['只用新路线利用率的 AUC', 'updatedAuc', 3], ['旧利用率相对发包率的 AUC 差', 'diffRate', 3],
    ['旧利用率相对新利用率的 AUC 差', 'diffUpdated', 3], ['同一发包率内的 AUC', 'withinRateAuc', 3],
    ['晚 200 步相对立即换路（包·步）', 'delay200', 0], ['晚 600 步相对立即换路（包·步）', 'delay600', 0],
    ['晚 600 步减去晚 200 步（包·步）', 'extra600vs200', 0],
  ]) report.push('| ' + [label, effect(oldResults[0], key, digits),
    ...newResults.map(result => effect(result, key, digits))].join(' | ') + ' |');

  report.push('', '按预先登记的区间标准，H1、H2、H3 分别为' +
    conclusion.map(value => value ? '支持' : '未达到支持标准').join('、') + '。600 步分块是敏感性分析。延迟成本在两种分块下使用同一队列窗口。',
    '', '## 固定阈值与检出时间', '',
    '旧路线利用率大于 1，表示按旧路发送时至少一个节点的平均转发需求超过服务能力。表内检出数是到指定时点已经能确认的次数。600 步分块最早在第 1,800 步才能确认。',
    '', '| 数据 | 块长 | 旧路线理论超载 | 次数 | 600 步内检出 | 1,200 步内检出 | 3,600 步内检出 | 右删失 |',
    '|---|---:|---|---:|---:|---:|---:|---:|');
  for (const [label, results] of [['探索', oldResults], ['复验', newResults]]) {
    results.forEach((stats, i) => {
      for (const row of stats.split) report.push('| ' + [label, [200, 600][i], row.overload ? '是' : '否',
        row.count, ...row.detectedBy, row.censored].join(' | ') + ' |');
    });
  }

  const immediate = replication.filter(row => row.updatedDetected200 !== null).length;
  const delaysPositive = replication.filter(row => row.extra600vs200 > 0).length;
  const positiveSeeds = primary.directions.filter(row => row.meanExtra600vs200 > 0).length;
  report.push('', '在 200 步口径下，立即换路也有 ' + immediate + '/360 次检出持续积压。固定利用率界线提供平均负荷的解释，有限期队列仍受随机到达与原有积压影响。',
    '', '晚 600 步比晚 200 步积压更多的配对有 ' + delaysPositive + '/360，按种子汇总时有 ' + positiveSeeds + '/12 个平均差为正。',
    '', '将旧路线利用率与延迟代价在相同发包率内比较，晚 200 步、晚 600 步及两者之间差值的排序一致率分别是 ' +
      [secondary.delay200, secondary.delay600, secondary.extra600vs200].map(value => format(value.concordance)).join('、') + '。这三项是次要描述。',
    '', '原始配对与预测输入见 [探索样本](exploratory.csv)、[复验样本](replication.csv) 和 [逐种子汇总](by-seed.csv)。');

  const output = new URL('analysis/E011-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid + '/', root);
  await mkdir(output, { recursive: true });
  const write = (name, data) => writeFile(new URL(name, output), data + '\n', { flag: 'wx' });
  async function csv(name, rows) {
    const keys = Object.keys(rows[0]);
    await write(name, [keys.join(','), ...rows.map(row => keys.map(key => row[key] ?? '').join(','))].join('\n'));
  }
  const sources = {};
  for (const name of ['analyze-headroom.mjs', 'headroom-projection.mjs', 'demand-shift-metrics.mjs', '../path-capacity-bound.mjs',
    '../topology.mjs', 'E011-headroom.md', newPlan.name, previousPlan.name]) {
    sources[name] = hash(await readFile(new URL(name, import.meta.url)));
  }
  await Promise.all([
    write('summary.md', report.join('\n')),
    write('statistics.json', JSON.stringify({ exploratory: oldResults, replication: newResults, secondary,
      sources, batches: [...verifiedBatches.keys()], node: process.version }, null, 2)),
    csv('exploratory.csv', exploratory),
    csv('replication.csv', replication),
    csv('by-seed.csv', newResults.flatMap(result => result.directions)),
  ]);
  console.log(fileURLToPath(output));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();

