import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { arrivals } from '../demand-shift.mjs';
import { random, topology } from '../topology.mjs';
import { features, fit } from './analyze-early-warning.mjs';
import { load, manifest } from './analyze-headroom.mjs';
import { hotspotPercent } from './demand-profiles.mjs';
import { blockMeans, mean } from './demand-shift-metrics.mjs';
import { exportWarningReview } from './export-warning-review.mjs';

const widths = [100, 200];
const methods = { queue: [0, 1, 2, 3], combined: [0, 1, 2, 3, 4, 5], klFixed200: null,
  kl: [6, 7], queueKl: [0, 1, 2, 3, 6, 7], exactPast: [0, 1, 2, 3, 8, 9],
  exactPresent: [0, 1, 2, 3, 10] };
const rms = values => Math.sqrt(mean(values.map(x => x ** 2)));
const percent = x => (100 * x).toFixed(1) + '%';

function destinationKL(packets, graph, rate, epochs) {
  const { sources, destinations, maxRate } = packets;
  const counts = new Uint16Array(graph.n);
  const add = (start, end) => {
    let total = 0;
    for (let t = start; t < end; t++) {
      for (let p = t * maxRate; p < t * maxRate + rate; p++) {
        if ((sources[p] < graph.size) === (destinations[p] < graph.size)) continue;
        counts[destinations[p]]++;
        total++;
      }
    }
    return total;
  };
  const refSteps = 800;
  const refSize = add(0, refSteps);
  const reference = counts.slice();
  return epochs.map(({ t }) => widths.map(width => {
    counts.fill(0);
    const size = add(t - width, t);
    return counts.reduce((value, count, d) => {
      const p = (count + 0.5) / (size + 0.5 * graph.n);
      const q = (reference[d] + 0.5) / (refSize + 0.5 * graph.n);
      return value + p * Math.log(p / q);
    }, 0);
  }));
}

function trendScore(values) {
  let score = 0;
  for (let i = 1; i < values.length; i++) {
    for (let j = 0; j < i; j++) score += Math.sign(values[i] - values[j]);
  }
  return score;
}

function trendP(blocks) {
  const observed = trendScore(blocks);
  const order = [...blocks];
  let asLarge = 0;
  let count = 0;
  function permute(index) {
    if (index === order.length) {
      asLarge += Number(trendScore(order) >= observed);
      count++;
      return;
    }
    for (let j = index; j < order.length; j++) {
      [order[index], order[j]] = [order[j], order[index]];
      permute(index + 1);
      [order[index], order[j]] = [order[j], order[index]];
    }
  }
  permute(0);
  return asLarge / count;
}

async function readPlan(name, includeReview = false) {
  const plan = await manifest(name);
  const cache = new Map();
  const records = [];
  for (const row of plan.rows.filter(row => row.strategy === 'static_A')) {
    const { record, projection, trace, bridgeTrace, metrics } = await load(row, plan.name);
    const seed = Number(row.topology_seed);
    const key = seed + '/' + row.cross_edges;
    if (!cache.has(key)) cache.set(key, topology(seed, Number(row.cross_edges), projection.family));
    const graph = cache.get(key);
    const packets = arrivals(graph, projection.hotspots, row);
    const sha = createHash('sha256').update(Buffer.from(packets.sources.buffer))
      .update(Buffer.from(packets.destinations.buffer)).digest('hex');
    if (sha !== record.arrivalSha256) throw new Error('Arrival replay mismatch: ' + record.executionId);
    const rate = Number(row.rate);
    const change = Number(row.demand_switch_step);
    const profile = row.profile;
    const level = t => hotspotPercent(profile, t - change);
    const utilization = p => rate / projection.staleCapacityAt(p);
    const epochs = features(projection, packets, graph, row, trace, bridgeTrace);
    const divergences = destinationKL(packets, graph, rate, epochs);
    const errors = [];
    for (const [index, epoch] of epochs.entries()) {
      const target = utilization(level(epoch.t));
      const exactPast = widths.map(width => utilization(mean(Array.from({ length: width },
        (_, k) => level(epoch.t - width + k)))));
      const kind = exactPast.map(value => Math.abs(value - target) > 1e-12 ? 'transition' : 'flat');
      errors.push(...widths.map((width, i) => ({ width, kind: kind[i], step: epoch.t,
        lag: exactPast[i] - target, sampling: epoch.values[4 + i] - exactPast[i],
        total: epoch.values[4 + i] - target, nearCapacity: Math.abs(target - 1) <= 0.02,
        wrongSide: (epoch.values[4 + i] > 1) !== (target > 1) })));
      epoch.values.push(...divergences[index], ...exactPast, target);
    }
    const onset = Object.fromEntries([200, 600].map(size => {
      const offset = metrics.sustained[size].onsetOffset;
      return [size, offset === null ? null : change + offset];
    }));
    const trend = trendP(blockMeans(trace, change, trace.length, 600));
    const levels = new Set(Array.from({ length: trace.length - change }, (_, t) => level(change + t)));
    const peakUtilization = Math.max(...Array.from(levels, utilization));
    const review = includeReview ? { id: record.executionId, row, family: projection.family, change,
      trace, bridgeTrace, sustained: metrics.sustained } : undefined;
    records.push({ seed, profile, rate, epochs, errors, onset, trend, peakUtilization, review });
  }
  return records;
}

function evaluate(calibrate, test, size, score) {
  const maxScores = rows => rows.filter(row => row.onset[size] === null)
    .map(row => Math.max(...row.epochs.map(epoch => score(epoch.values)))).sort((a, b) => b - a);
  const level = rows => {
    const maxima = maxScores(rows);
    return maxima[Math.floor(0.05 * maxima.length)];
  };
  const threshold = level(calibrate);
  const matched = level(test);
  const cases = test.filter(row => row.onset[size] !== null);
  const controls = test.length - cases.length;
  const alerts = (cutoff, selected) => selected.map(row => {
    const alert = row.epochs.find(epoch => score(epoch.values) > cutoff)?.t;
    const onset = row.onset[size];
    const lead = onset - alert;
    return { seed: row.seed, onset, alert, hit: onset !== null && lead > 0 && lead <= 600,
      falseAlarm: onset === null && alert !== undefined };
  });
  const results = alerts(threshold, test);
  const matchedResults = alerts(matched, test);
  const bySeed = Object.fromEntries([...Map.groupBy(results, row => row.seed)].map(([seed, rows]) => [seed, {
    cases: rows.filter(row => row.onset !== null).length,
    hits: rows.filter(row => row.hit).length,
  }]));
  const byProfile = Object.fromEntries([...Map.groupBy(test, row => row.profile)].map(([profile, rows]) => {
    const result = alerts(threshold, rows);
    return [profile, { cases: result.filter(row => row.onset !== null).length, hits: result.filter(row => row.hit).length,
      controls: result.filter(row => row.onset === null).length, falseAlarms: result.filter(row => row.falseAlarm).length }];
  }));
  return { threshold, matched, cases: cases.length, controls, hits: results.filter(row => row.hit).length,
    falseAlarms: results.filter(row => row.falseAlarm).length, matchedHits: matchedResults.filter(row => row.hit).length,
    bySeed, byProfile };
}

function errorSummary(rows) {
  return { n: rows.length, lagRms: rms(rows.map(row => row.lag)), samplingRms: rms(rows.map(row => row.sampling)),
    totalRms: rms(rows.map(row => row.total)), lagBias: mean(rows.map(row => row.lag)),
    samplingBias: mean(rows.map(row => row.sampling)),
    crossTerm: 2 * mean(rows.map(row => row.lag * row.sampling)),
    wrongSide: mean(rows.map(row => Number(row.wrongSide))) };
}

function auc(rows, score, outcome) {
  const events = rows.filter(outcome);
  const controls = rows.filter(row => !outcome(row));
  let wins = 0;
  for (const event of events) {
    for (const control of controls) wins += (1 + Math.sign(score(event) - score(control))) / 2;
  }
  return { wins, pairs: events.length * controls.length };
}

function aucAcross(groups, score, outcome) {
  const totals = groups.map(rows => auc(rows, score, outcome));
  return totals.reduce((sum, row) => sum + row.wins, 0) / totals.reduce((sum, row) => sum + row.pairs, 0);
}

function hitInterval(reference, alternative) {
  const draw = random(177241);
  const seeds = Object.keys(reference.bySeed);
  const estimates = Array.from({ length: 2000 }, () => {
    const sample = seeds.map(() => seeds[draw(seeds.length)]);
    const hits = sample.reduce((total, seed) => total + alternative.bySeed[seed].hits - reference.bySeed[seed].hits, 0);
    return hits / sample.reduce((total, seed) => total + reference.bySeed[seed].cases, 0);
  }).sort((a, b) => a - b);
  return [estimates[49], estimates[1950]];
}

const development = (await readPlan('planned-runs-E013.csv')).sort((a, b) => a.seed - b.seed);
const train = development.slice(0, 240);
const calibrate = development.slice(240);
if (calibrate.length !== 240 || train.at(-1).seed >= calibrate[0].seed) throw new Error('Invalid development split');
const fitted = [200, 600].map(size => {
  const examples = train.flatMap(row => row.epochs.filter(({ t }) => row.onset[size] === null || t < row.onset[size])
    .map(epoch => ({ values: epoch.values, label: Number(row.onset[size] !== null && row.onset[size] - epoch.t <= 600) })));
  return { size, models: Object.fromEntries(Object.entries(methods).map(([method, indices]) =>
    [method, indices ? fit(examples, indices) : { score: values => values[7], indices: [7] }])) };
});
const reviewOutput = process.argv[2];
const test = await readPlan('planned-runs-E015.csv', Boolean(reviewOutput));
const testSeeds = [...new Set(test.map(row => row.seed))];
if (test.length !== 720 || testSeeds.length !== 12 ||
    testSeeds.some(seed => development.some(row => row.seed === seed))) throw new Error('Invalid test split');
const warning = fitted.map(({ size, models }) => ({ size, methods: Object.fromEntries(
  Object.entries(models).map(([method, { score, ...model }]) =>
    [method, { ...evaluate(calibrate, test, size, score), model }])) }));
for (const { methods: results } of warning) {
  for (const name of ['combined', 'queueKl', 'exactPast', 'exactPresent']) {
    results[name].hitDifference95 = hitInterval(results.queue, results[name]);
  }
}
const allErrors = test.flatMap(row => row.errors.map(error => ({ ...error, profile: row.profile })));
const errors = Object.fromEntries(widths.map(width => {
  const rows = allErrors.filter(row => row.width === width);
  return [width, Object.fromEntries(Object.entries({
    flat: rows.filter(row => row.kind === 'flat'), transition: rows.filter(row => row.kind === 'transition'),
    nearCapacity: rows.filter(row => row.nearCapacity), awayFromCapacity: rows.filter(row => !row.nearCapacity),
    ...Object.fromEntries([...Map.groupBy(rows, row => row.profile)]),
  }).map(([key, group]) => [key, errorSummary(group)]))];
}));
const trendOutcome = row => row.trend <= 0.05;
const trend = { total: test.length, positive: test.filter(trendOutcome).length,
  agree200: test.filter(row => trendOutcome(row) === (row.onset[200] !== null)).length,
  agree600: test.filter(row => trendOutcome(row) === (row.onset[600] !== null)).length,
  rateAuc: aucAcross([test], row => row.rate, trendOutcome),
  utilizationAuc: aucAcross([test], row => row.peakUtilization, trendOutcome),
  withinRateUtilizationAuc: aucAcross([...Map.groupBy(test, row => row.rate).values()],
    row => row.peakUtilization, trendOutcome) };
const summary = ['# 历史窗口、采样误差和需求变化预警', '',
  '复用 E013 的 240 次训练与 240 次校准和 E015 的 720 次测试。以下为事后补充分析，同一运行内的时点有关联。', '',
  '## 瓶颈利用率估计误差', '',
  '| 窗宽 | 时点 | 数量 | 滞后 RMSE | 采样 RMSE | 总 RMSE | 超载方向错误 |',
  '|---:|---|---:|---:|---:|---:|---:|'];
for (const [width, groups] of Object.entries(errors)) {
  for (const [kind, value] of Object.entries(groups)) {
    summary.push('| ' + [width, kind, value.n, ...[value.lagRms, value.samplingRms, value.totalRms]
      .map(x => x.toFixed(4)), percent(value.wrongSide)].join(' | ') + ' |');
  }
}
summary.push('', '滞后项为真实历史窗利用率减去当前真实利用率。采样项为按实际到达包估算的利用率减去真实历史窗利用率。真实历史窗先平均需求比例，再求最大节点利用率。采样项也包含热点比例截断造成的误差。超载方向以利用率是否大于 1 判断。', '',
  '## 运行级预警', '',
  '| 分块 | 方法 | 命中 | 误报 | 测试内匹配 5% 预算的命中率 | 相对队列命中率差 95% 区间（百分点） |',
  '|---:|---|---:|---:|---:|---:|');
for (const { size, methods: results } of warning) {
  for (const [method, row] of Object.entries(results)) {
    summary.push('| ' + [size, method, row.hits + '/' + row.cases + '（' + percent(row.hits / row.cases) + '）',
      row.falseAlarms + '/' + row.controls + '（' + percent(row.falseAlarms / row.controls) + '）',
      percent(row.matchedHits / row.cases), row.hitDifference95?.map(x => (100 * x).toFixed(1)).join(' 至 ') ?? '—']
      .join(' | ') + ' |');
  }
}
summary.push('', 'KL 基线对跨群包的目的地直方图加 0.5 伪计数，以每次运行最初 800 步为参考。klFixed200 直接对 200 步 KL 越阈告警，kl 联合两档 KL 窗口拟合打分。exactPast 和 exactPresent 分别把真实历史窗利用率和当前真实利用率加入队列特征。按拓扑整组重抽样 2,000 次。', '',
  '## 无斜率幅度阈值的敏感性判据', '',
  '对变化后六段 600 步的平均队列做单侧 Kendall 趋势置换检验，使用全部 720 个排列和 0.05 显著性阈值。时间依赖会影响置换显著性的解释，因此将其作为判据敏感性分析。', '',
  '检出 ' + trend.positive + '/' + trend.total + '；与 200 / 600 步分块判据分别一致 ' + trend.agree200 + ' / ' +
  trend.agree600 + ' 次。峰值利用率 AUC 为 ' + trend.utilizationAuc.toFixed(3) + '，发包率 AUC 为 ' +
  trend.rateAuc.toFixed(3) + '。只比较相同发包率的样本时，利用率 AUC 为 ' + trend.withinRateUtilizationAuc.toFixed(3) + '。');
const out = new URL('./follow-up-results/', import.meta.url);
await mkdir(out, { recursive: true });
await Promise.all([
  writeFile(new URL('headroom-limits.md', out), summary.join('\n') + '\n'),
  writeFile(new URL('headroom-limits.json', out), JSON.stringify({ testSeeds, errors, warning, trend }, null, 2) + '\n'),
]);
if (reviewOutput) await exportWarningReview(test, warning, reviewOutput);
