import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { random } from '../topology.mjs';
import { load, manifest, ranking } from './analyze-headroom.mjs';
import { mean } from './demand-shift-metrics.mjs';
import { profileExposure } from './demand-profiles.mjs';

const plan = await manifest('planned-runs-E013.csv');
const identity = row => [row.topology_seed, row.cross_edges, row.rate, row.route_replicate].join('/');
const groups = Map.groupBy(plan.rows, row => [identity(row), row.profile].join('/'));
if (plan.rows.length !== 1920 || groups.size !== 480) throw new Error('Unexpected E013 coverage');
const before = new Map();
const samples = [];
for (const group of groups.values()) {
  const byPolicy = new Map();
  for (const row of group) byPolicy.set(row.strategy, await load(row, plan.name));
  const fixed = byPolicy.get('static_A');
  const robust = byPolicy.get('robust_AB');
  const oracle = byPolicy.get('oracle_AB');
  const online = byPolicy.get('online_AB');
  const { row, projection } = fixed;
  const switchAt = Number(row.demand_switch_step);
  if (group.length !== 4 || byPolicy.size !== 4 || [robust, oracle, online].some(trial =>
    trial.record.arrivalSha256 !== fixed.record.arrivalSha256 || trial.row.route_seed !== row.route_seed ||
    trial.projection.old.capacity !== projection.old.capacity)) throw new Error('Mispaired E013 scenario');
  const key = identity(row);
  const prefix = fixed.trace.subarray(0, switchAt);
  if (before.has(key) && before.get(key).some((value, step) => value !== prefix[step])) {
    throw new Error('Profiles disagree before the common change point');
  }
  before.set(key, prefix);
  for (const trial of [oracle, online]) {
    const events = trial.metrics.policyEvents;
    if (!Array.isArray(events)) throw new Error('Missing policy event log');
    const firstEvent = events[0]?.step ?? fixed.trace.length;
    if (fixed.trace.subarray(0, firstEvent).some((value, i) => trial.trace[i] !== value)) {
      throw new Error('Policy changed trace before its first recorded decision');
    }
  }
  const exposure = profileExposure(row.profile);
  const rate = Number(row.rate);
  const risk = (first, second) => rate / Math.min(projection.staleCapacityAt(first), projection.staleCapacityAt(second));
  const events = online.metrics.policyEvents.filter(event => event.to === 'B');
  const firstAfter = events.find(event => event.step >= switchAt)?.step;
  const staleQueue = fixed.metrics.cumulativeQueue;
  samples.push({
    seed: Number(row.topology_seed), crossEdges: Number(row.cross_edges), rate, replicate: Number(row.route_replicate),
    profile: row.profile, oldRisk: risk(exposure.minimum600, exposure.peak600),
    updatedRisk: risk(exposure.minimum, exposure.peak), detected200: fixed.metrics.sustained[200].detectionOffset,
    detected600: fixed.metrics.sustained[600].detectionOffset, preAlarm: events.some(event => event.step < switchAt),
    alarm: events.length > 0, firstOffset: firstAfter === undefined ? null : firstAfter - switchAt,
    oracleVsOld: oracle.metrics.cumulativeQueue - staleQueue, robustVsOld: robust.metrics.cumulativeQueue - staleQueue,
    onlineVsOld: online.metrics.cumulativeQueue - staleQueue,
    onlineVsOracle: online.metrics.cumulativeQueue - oracle.metrics.cumulativeQueue,
    onlineVsRobust: online.metrics.cumulativeQueue - robust.metrics.cumulativeQueue,
    executions: [...byPolicy.values()].map(trial => trial.record.executionId).join('|'),
  });
}

const seedGroups = Map.groupBy(samples, row => row.seed);
const seeds = [...seedGroups.keys()];
const profiles = Map.groupBy(samples, row => row.profile);
const rankers = [200, 600].map(size => ranking(samples, size, seeds));
const draw = random(8101313);
const all = seeds.map(() => 1);
const weights = Array.from({ length: 2000 }, () => {
  const counts = seeds.map(() => 0);
  for (let i = 0; i < seeds.length; i++) counts[draw(seeds.length)]++;
  return counts;
});
const interval = values => {
  const ordered = values.filter(Number.isFinite).sort((a, b) => a - b);
  return ordered.length ? [ordered[Math.floor(0.025 * (ordered.length - 1))],
    ordered[Math.ceil(0.975 * (ordered.length - 1))]] : null;
};
const auc = rankers.map(ranker => {
  const estimates = ranker(all);
  const draws = weights.map(ranker);
  return { estimates, difference95: interval(draws.map(row => row.diffRate)),
    versusPeak95: interval(draws.map(row => row.diffUpdated)) };
});

const effectKeys = ['oracleVsOld', 'robustVsOld', 'onlineVsOld', 'onlineVsOracle', 'onlineVsRobust'];
function effects(rows) {
  const bySeed = Map.groupBy(rows, row => row.seed);
  return Object.fromEntries(effectKeys.map(key => {
    const seedMeans = seeds.map(seed => mean(bySeed.get(seed).map(row => row[key])));
    const simulations = weights.map(draws => draws.reduce((sum, weight, i) => sum + weight * seedMeans[i], 0) / seeds.length);
    return [key, { estimate: mean(seedMeans), ci95: interval(simulations) }];
  }));
}

function profileResult([profile, rows]) {
  const offsets = rows.map(row => row.firstOffset).filter(offset => offset !== null).sort((a, b) => a - b);
  const mid = Math.floor(offsets.length / 2);
  return { profile, scenarios: rows.length, oldDetect200: rows.filter(row => row.detected200 !== null).length,
    oldDetect600: rows.filter(row => row.detected600 !== null).length, preAlarms: rows.filter(row => row.preAlarm).length,
    alarms: rows.filter(row => row.alarm).length, alarmsBefore400: offsets.filter(offset => offset < 400).length,
    medianOffset: offsets.length ? (offsets[mid] + offsets[Math.floor((offsets.length - 1) / 2)]) / 2 : null,
    ...effects(rows) };
}

function matrix(rows, column) {
  return { flagged: rows.filter(row => row[column] > 1).length,
    detected: rows.filter(row => row.detected200 !== null && row[column] > 1).length,
    missed: rows.filter(row => row.detected200 !== null && row[column] <= 1).length,
    flaggedWithoutDetection: rows.filter(row => row.detected200 === null && row[column] > 1).length };
}
const pulse = { rolling: matrix(profiles.get('pulse'), 'oldRisk'), peak: matrix(profiles.get('pulse'), 'updatedRisk') };
const byProfile = [...profiles].map(profileResult);
const format = (value, digits = 0) => Number.isFinite(value) ? value.toFixed(digits) : '—';
const formattedEffect = ({ estimate, ci95 }, digits = 0) => format(estimate, digits) +
  (ci95 ? ' [' + ci95.map(value => format(value, digits)).join(', ') + ']' : '');
const report = [
  '# E013 需求形态、积压预测与在线换路', '',
  '8 个新拓扑种子、两档跨边、三档负载、两次重复及五种需求轨迹，共 480 个配对场景和 1,920 次运行。',
  '', '| 分块步数 | 滚动 600 步利用率 AUC | 峰值利用率 AUC | 只用发包率 AUC | 滚动 − 发包率 [95% 区间] | 滚动 − 峰值 [95% 区间] |',
  '|---:|---:|---:|---:|---:|---:|',
];
for (const [i, row] of auc.entries()) {
  const { oldAuc, updatedAuc, rateAuc, diffRate, diffUpdated } = row.estimates;
  report.push('| ' + [[200, 600][i], ...[oldAuc, updatedAuc, rateAuc].map(value => format(value, 3)),
    formattedEffect({ estimate: diffRate, ci95: row.difference95 }, 3),
    formattedEffect({ estimate: diffUpdated, ci95: row.versusPeak95 }, 3)].join(' | ') + ' |');
}
report.push('', '两种利用率预测都使用已知的未来需求轨迹。峰值和滚动风险均按旧路线的繁忙节点计算。',
  '', '| 形态 | 场景数 | 旧 A 检出 200 / 600 步块 | 在线 B 触发 | 起点前触发 | 起点后 400 步内触发 | 首次触发中位延迟 |',
  '|---|---:|---:|---:|---:|---:|---:|');
const labels = { steady: '稳定 A', mild: '弱突变', strong: '强突变', ramp: '缓慢迁移', pulse: '短时脉冲' };
for (const row of byProfile) report.push('| ' + [labels[row.profile], row.scenarios, row.oldDetect200 + ' / ' + row.oldDetect600,
  row.alarms, row.preAlarms, row.alarmsBefore400, format(row.medianOffset)].join(' | ') + ' |');
report.push('', '主口径下，短脉冲用滚动利用率大于 1 标记 ' + pulse.rolling.flagged +
  ' 个，其中 ' + pulse.rolling.flaggedWithoutDetection + ' 个在观察期内未检出，另有 ' + pulse.rolling.missed +
  ' 个未标记但检出。瞬时峰值对应 ' + pulse.peak.flagged + ' 个标记、' + pulse.peak.flaggedWithoutDetection +
  ' 个标记但未检出，以及 ' + pulse.peak.missed + ' 个未标记但检出。',
  '', '## 累计队列对照', '',
  '下表为观察起点后 1,200 步的配对差，单位包·步。负值表示先列方案积压更少。区间按拓扑种子整组抽样。',
  '', '| 形态 | 已知时点 − 旧 A | 固定兼顾 − 旧 A | 在线 − 旧 A | 在线 − 已知时点 | 在线 − 固定兼顾 |',
  '|---|---:|---:|---:|---:|---:|');
for (const row of byProfile) report.push('| ' + [labels[row.profile], ...effectKeys.map(key => formattedEffect(row[key]))].join(' | ') + ' |');
report.push('', 'B 计划按 50% 额外热点需求规划。已知时点对照和在线策略共用相同的两套候选路径。在线规则知道潜在热点集合，并只使用换路前已注入的包。',
  '', '[逐场景配对](paired.csv) · [统计及源码版本](statistics.json)');

const out = new URL('./runs/analysis/E013-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid + '/', import.meta.url);
await mkdir(out, { recursive: true });
const write = (name, value) => writeFile(new URL(name, out), value + '\n', { flag: 'wx' });
const columns = Object.keys(samples[0]);
const sources = {};
for (const path of ['analyze-demand-profiles.mjs', 'demand-profiles.mjs', 'analyze-headroom.mjs',
  'headroom-projection.mjs', 'E013-demand-profiles.md', plan.name]) {
  sources[path] = createHash('sha256').update(await readFile(new URL(path, import.meta.url))).digest('hex');
}
await Promise.all([
  write('summary.md', report.join('\n')),
  write('paired.csv', [columns.join(','), ...samples.map(row => columns.map(key => row[key] ?? '').join(','))].join('\n')),
  write('statistics.json', JSON.stringify({ auc, byProfile, pulse, sources, node: process.version }, null, 2)),
]);
console.log(fileURLToPath(out));

