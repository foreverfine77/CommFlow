import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { random } from '../topology.mjs';
import { mean } from './demand-shift-metrics.mjs';
import { dataset, manifest, summarize } from './analyze-headroom.mjs';

const plan = await manifest('planned-runs-E012.csv');
if (plan.rows.length !== 2160 || new Set(plan.rows.map(row => row.run_id)).size !== 2160) {
  throw new Error('Unexpected E012 manifest');
}
const samples = await dataset(plan, plan.rows, true);
const bySeed = Map.groupBy(samples, row => row.seed);
if (bySeed.size !== 12 || [...bySeed.values()].some(rows => rows.length !== 36)) {
  throw new Error('Inconsistent topology cluster coverage');
}
const estimates = [200, 600].map(size => summarize(samples, size, true));
const matchedLoads = samples.filter(row => row.rate >= 13);
const sameLoads = [200, 600].map(size => summarize(matchedLoads, size, true));

const effectKeys = ['robustVsOld', 'robustVsNow', 'robustVsLate200', 'robustVsLate600', 'robustBeforeVsOld', 'extra600vs200',
  'oldQueue', 'nowQueue', 'mixtureQueue'];
function summarizeEffects(rows) {
  const effects = Object.fromEntries(effectKeys.map(key => [key, mean(rows.map(row => row[key]))]));
  effects.robustReductionFraction = -effects.robustVsOld / effects.oldQueue;
  effects.immediateReductionFraction = (effects.oldQueue - effects.nowQueue) / effects.oldQueue;
  return effects;
}

const point = summarizeEffects(samples);
const seedEffects = [...bySeed.values()].map(rows => ({ seed: rows[0].seed, ...summarizeEffects(rows) }));
const draw = random(410812);
const replicates = Array.from({ length: 2000 }, () => {
  const group = Array.from({ length: seedEffects.length }, () => seedEffects[draw(seedEffects.length)]);
  const values = Object.fromEntries(effectKeys.map(key => [key, mean(group.map(row => row[key]))]));
  return { ...values, robustReductionFraction: -values.robustVsOld / values.oldQueue,
    immediateReductionFraction: (values.oldQueue - values.nowQueue) / values.oldQueue };
});
const intervals = Object.fromEntries(Object.keys(point).map(key => {
  const values = replicates.map(row => row[key]).sort((a, b) => a - b);
  return [key, [values[Math.floor(0.025 * (values.length - 1))], values[Math.ceil(0.975 * (values.length - 1))]]];
}));
const byLoad = [...Map.groupBy(samples, row => row.rate + '/' + row.crossEdges).values()].map(rows => ({
  rate: rows[0].rate, crossEdges: rows[0].crossEdges, scenarios: rows.length, ...summarizeEffects(rows),
}));
const byGraph = [...Map.groupBy(samples, row => row.seed + '/' + row.crossEdges).values()].map(([row]) => ({
  seed: row.seed, crossEdges: row.crossEdges, bPercent: row.bPercent, capacityA: row.robustCapacityA,
  capacityB: row.robustCapacityB, worstCapacity: row.robustWorstCapacity,
  pureAWorstCapacity: row.pureAWorstCapacity, pureBWorstCapacity: row.pureBWorstCapacity,
}));
const counts = [200, 600].map(size => ({
  size,
  stale: samples.filter(row => row['detected' + size] !== null).length,
  robust: samples.filter(row => row['robustDetected' + size] !== null).length,
  immediate: samples.filter(row => row['updatedDetected' + size] !== null).length,
}));
const rankingSupported = estimates[0].intervals.diffRate?.[0] > 0 && estimates[0].intervals.diffUpdated?.[0] > 0 &&
  estimates[0].intervals.withinRateAuc?.[0] > 0.5;
const robustSupported = intervals.robustVsOld[1] < 0;
const format = (value, digits = 3) => Number.isFinite(value) ? value.toFixed(digits) : '—';
const interval = (value, bounds, digits) => format(value, digits) +
  (bounds ? ' [' + bounds.map(number => format(number, digits)).join(', ') + ']' : '');
const report = [
  '# E012 环状群内骨架与固定兼顾分流',
  '',
  'E012 使用 12 个新拓扑种子、两档跨边、6 档负载及每个条件 3 次到达与路径重复。五种策略逐场景配对，共 432 组、2,160 次首次运行清单配置。括号为按拓扑种子整组重抽样的 95% 区间。',
  '',
  '## 积压预测能否迁移',
  '',
  '| 指标 | 12–17 包/步，200 步块 | 12–17 包/步，600 步块 | 13–17 包/步，200 步块 | 13–17 包/步，600 步块 |',
  '|---|---:|---:|---:|---:|',
];
for (const [label, key] of [['旧 A 在 B 需求下的利用率 AUC', 'oldAuc'], ['只用发包率的 AUC', 'rateAuc'],
  ['只用 B 路线利用率的 AUC', 'updatedAuc'], ['旧路线利用率相对发包率的 AUC 差', 'diffRate'],
  ['旧路线利用率相对 B 路线利用率的 AUC 差', 'diffUpdated'], ['同一发包率内的 AUC', 'withinRateAuc']]) {
  report.push('| ' + [label, ...[...estimates, ...sameLoads].map(result =>
    interval(result.estimates[key], result.intervals[key], 3))].join(' | ') + ' |');
}
report.push('', '按事前标准，E012 ' + (rankingSupported ? '支持' : '未达到支持') + '在替代拓扑上的预测比较。',
  '', '| 分块步数 | 旧路线理论超载 | 场景数 | 600 步内检出 | 1,200 步内检出 | 3,600 步内检出 | 右删失 |',
  '|---:|---|---:|---:|---:|---:|---:|');
estimates.forEach((result, i) => {
  for (const row of result.split) report.push('| ' + [[200, 600][i], row.overload ? '是' : '否', row.count,
    ...row.detectedBy, row.censored].join(' | ') + ' |');
});

report.push('', '## 固定兼顾 A/B 的代价与收益', '',
  '累计队列差用包·步，负值表示表中先列的策略积压更少。前后各取 1,200 步。百分比为相对旧 A 的平均累计队列降幅，使用组均值之比。',
  '', '| 比较 | 效应及区间 |', '|---|---:|');
for (const [label, key] of [
  ['突变后固定兼顾 A/B − 旧 A', 'robustVsOld'], ['突变后固定兼顾 A/B − 立即换路', 'robustVsNow'],
  ['突变后固定兼顾 A/B − 晚 200 步', 'robustVsLate200'], ['突变后固定兼顾 A/B − 晚 600 步', 'robustVsLate600'],
  ['突变前固定兼顾 A/B − 旧 A', 'robustBeforeVsOld'], ['晚 600 步 − 晚 200 步', 'extra600vs200'],
]) report.push('| ' + label + ' | ' + interval(point[key], intervals[key], 0) + ' |');
for (const [label, key] of [
  ['固定兼顾 A/B 相对旧 A 的降幅（%）', 'robustReductionFraction'],
  ['立即换路相对旧 A 的降幅（%）', 'immediateReductionFraction'],
]) report.push('| ' + label + ' | ' + interval(100 * point[key], intervals[key].map(value => 100 * value), 1) + ' |');

const positiveGraphs = byGraph.filter(row => row.worstCapacity > row.pureAWorstCapacity + 1e-9).length;
const interior = byGraph.filter(row => row.bPercent > 0 && row.bPercent < 100).length;
const lowerSeeds = seedEffects.filter(row => row.robustVsOld < 0).length;
report.push('', '按事前标准，结果' + (robustSupported ? '支持' : '未达到支持') +
  '固定兼顾 A/B 降低突变后累计积压。按种子分别计算时，' + lowerSeeds + '/12 的平均差为负。',
  '24 张网络中有 ' + interior + ' 张选取两套路线的内部混合比例，有 ' + positiveGraphs +
  ' 张提高了两种需求里较低的理论容量。固定策略预先知道 A、B 都可能出现。立即换路组还事先知道突变时点。',
  '', '| 分块步数 | 旧 A 检出 | 固定兼顾 A/B 检出 | 立即换路检出 | 每策略次数 |',
  '|---:|---:|---:|---:|---:|');
for (const row of counts) report.push('| ' + [row.size, row.stale, row.robust, row.immediate, samples.length].join(' | ') + ' |');
report.push('', '[逐场景配对](paired.csv) · [按负载与跨边数](by-load.csv) · [逐拓扑种子](by-seed.csv) · [拓扑容量与混合比例](route-mixtures.csv)');

const dir = new URL('./runs/analysis/E012-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid + '/', import.meta.url);
await mkdir(dir, { recursive: true });
const write = (name, value) => writeFile(new URL(name, dir), value + '\n', { flag: 'wx' });
const csv = (name, rows) => {
  const columns = Object.keys(rows[0]);
  return write(name, [columns.join(','), ...rows.map(row => columns.map(key => row[key] ?? '').join(','))].join('\n'));
};
const sources = {};
for (const path of ['analyze-ring-robust.mjs', 'analyze-headroom.mjs', 'headroom-projection.mjs', 'demand-shift-metrics.mjs',
  '../path-capacity-bound.mjs', '../topology.mjs', 'E012-ring-robust.md', plan.name]) {
  sources[path] = createHash('sha256').update(await readFile(new URL(path, import.meta.url))).digest('hex');
}
await Promise.all([
  write('summary.md', report.join('\n')),
  write('statistics.json', JSON.stringify({ estimates, sameLoads, point, intervals, counts,
    rankingSupported, robustSupported, sources, node: process.version }, null, 2)),
  csv('paired.csv', samples), csv('by-load.csv', byLoad), csv('by-seed.csv', seedEffects), csv('route-mixtures.csv', byGraph),
]);
console.log(fileURLToPath(dir));

