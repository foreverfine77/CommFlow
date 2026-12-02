import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { blockMeans, cutoff, mean } from './demand-shift-metrics.mjs';

const root = new URL('./runs/', import.meta.url);
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
const [header, ...lines] = (await readFile(new URL('./planned-runs.csv', import.meta.url), 'utf8')).trim().split(/\r?\n/);
const columns = header.split(',');
const manifest = lines.map(line => Object.fromEntries(line.split(',').map((value, i) => [columns[i], value])));
const graph = row => [row.topology_seed, row.cross_edges].join('/');
const condition = row => [graph(row), row.rate].join('/');
const snapshots = new Set();
const routeFiles = new Set();

async function verifyRoutes(record) {
  const batchId = basename(dirname(record.snapshot.path.replaceAll('\\', '/')));
  const archive = new URL('batches/' + batchId + '/', root);
  if (!snapshots.has(batchId)) {
    const batch = JSON.parse(await readFile(new URL('batch.json', archive), 'utf8'));
    if (hash(JSON.stringify(batch.files)) !== record.snapshot.sha256) throw new Error('Snapshot manifest hash mismatch');
    for (const [name, digest] of Object.entries(batch.files)) {
      if (hash(await readFile(new URL('source/' + name, archive))) !== digest) throw new Error('Snapshot mismatch: ' + name);
    }
    snapshots.add(batchId);
  }
  const { topology_seed, cross_edges } = record.config;
  const routes = new URL('routes/' + topology_seed + '-' + cross_edges + '/', archive);
  if (routeFiles.has(routes.href)) return;
  const bytes = await readFile(new URL('routes.json', routes));
  if (hash(bytes) !== record.routeMetadataSha256) throw new Error('Route metadata hash mismatch');
  for (const { file, sha256 } of Object.values(JSON.parse(bytes).trees)) {
    if (hash(await readFile(new URL(file, routes))) !== sha256) {
      throw new Error('Route tree hash mismatch: ' + file);
    }
  }
  routeFiles.add(routes.href);
}

async function load(row) {
  const folder = new URL(row.experiment_id + '/' + row.run_id + '/', root);
  const attempts = (await readdir(folder)).filter(name => /^A\d+$/.test(name)).sort((a, b) => +a.slice(1) - +b.slice(1));
  for (const attempt of attempts) {
    const where = new URL(attempt + '/', folder);
    let record;
    try {
      record = JSON.parse(await readFile(new URL('execution.json', where), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (record.exitCode !== 0) continue;
    if (record.executionId !== row.run_id + '-' + attempt ||
      Object.keys(row).some(key => row[key] !== record.config[key])) throw new Error('Plan mismatch: ' + row.run_id);
    await verifyRoutes(record);
    const [metrics, queues] = await Promise.all(['metrics.json', 'queues.csv.gz'].map(async name => {
      const bytes = await readFile(new URL(name, where));
      if (hash(bytes) !== record.outputs[name]) throw new Error('Output mismatch: ' + record.executionId + '/' + name);
      return bytes;
    }));
    const results = JSON.parse(metrics);
    const [, ...series] = gunzipSync(queues).toString('utf8').trim().split('\n');
    if (series.length !== Number(row.end_step_exclusive) ||
      results.finalQueue + results.totalDelivered !== Number(row.rate) * series.length) {
      throw new Error('Trace length or conservation mismatch: ' + row.run_id);
    }
    let previous = 0;
    const queue = Int32Array.from(series, (line, index) => {
      const [step, total, bridge, delivered] = line.split(',').map(Number);
      if (step !== index || bridge < 0 || bridge > total || previous + Number(row.rate) - delivered !== total) {
        throw new Error('Invalid queue trace: ' + row.run_id + '/' + index);
      }
      previous = total;
      return total;
    });
    return { row, id: record.executionId, arrival: record.arrivalSha256, metrics: results, queue };
  }
  throw new Error('No successful execution for ' + row.run_id);
}

function threshold(records) {
  const sorted = [...records].sort((a, b) => Number(a.row.rate) - Number(b.row.rate));
  const index = sorted.findIndex((record, i) => record.metrics.congested && sorted[i + 1]?.metrics.congested);
  const upper = index < 0 ? null : Number(sorted[index].row.rate);
  const lower = index > 0 && !sorted[index - 1].metrics.congested ? Number(sorted[index - 1].row.rate) : null;
  const range = index < 0 ? '扫描范围内未检出连续拥塞档' : lower === null ? '低于扫描下限或起点即拥塞' : lower + '–' + upper;
  return { lastStableRate: lower, firstCongestedRate: upper, range };
}

function recovery(delayed, immediate) {
  const { row, queue } = delayed;
  const change = Number(row.demand_switch_step);
  const reroute = Number(row.reroute_step);
  const end = Number(row.end_step_exclusive);
  const rate = Number(row.rate);
  const reference = mean(immediate.queue.slice(change + 1800, end));
  const limit = reference + Math.max(5, reference * 0.1);
  const finalBlocks = blockMeans(immediate.queue, end - 600, end, 200);
  const sustainedAtEnd = finalBlocks.slice(1).every((value, i) => (value - finalBlocks[i]) / 200 > cutoff(rate));
  if (sustainedAtEnd) return { reference, limit, recoveryStatus: 'reference_congested', afterReroute: null, afterShock: null };
  const blocks = blockMeans(queue, reroute, end, 200);
  const index = blocks.findIndex((value, i) => value <= limit && blocks[i + 1] <= limit &&
    (blocks[i + 1] - value) / 200 < cutoff(rate));
  const afterReroute = index < 0 ? null : (index + 2) * 200;
  return { reference, limit, recoveryStatus: index < 0 ? 'right_censored' : 'recovered', afterReroute,
    afterShock: index < 0 ? null : afterReroute + reroute - change };
}

function select(rows, strategy, replicate) {
  const matches = rows.filter(record => record.row.strategy === strategy && record.row.route_replicate === replicate);
  if (matches.length !== 1) throw new Error('Nonunique control: ' + strategy + '/' + replicate);
  return matches[0];
}

function subtract(treatment, control) {
  const difference = {};
  for (const metric of ['averageQueue', 'peakQueue', 'averageBridgeQueue', 'throughput', 'cumulativeQueue']) {
    difference[metric + 'Diff'] = treatment.metrics[metric] - control.metrics[metric];
  }
  if (treatment.arrival !== control.arrival) throw new Error('Paired arrivals differ: ' + treatment.id + '/' + control.id);
  return difference;
}

function checkPrefix(first, second, steps) {
  if (first.queue.subarray(0, steps).some((value, index) => second.queue[index] !== value)) {
    throw new Error('Matched queue prefixes differ: ' + first.id + '/' + second.id);
  }
}

const records = [];
for (const row of manifest) records.push(await load(row));
const groups = Map.groupBy(records, record => record.row.experiment_id);
const calibrations = [];
for (const batch of Map.groupBy(groups.get('E008'), ({ row }) =>
  [graph(row), row.timeline, row.route_replicate].join('/')).values()) {
  const { row } = batch[0];
  calibrations.push({ seed: row.topology_seed, crossEdges: row.cross_edges, demand: row.timeline, replicate: row.route_replicate,
    ...threshold(batch), executions: batch.map(record => record.id).join('|') });
}
const e009 = groups.get('E009');
const cohorts = e009.flatMap(({ row, id, metrics }) => metrics.cohorts.map(cohort => ({
  seed: row.topology_seed, crossEdges: row.cross_edges, rate: row.rate, timeline: row.timeline, strategy: row.strategy,
  replicate: row.route_replicate, execution: id, ...cohort,
})));
const e009Runs = e009.map(({ row, id, metrics }) => ({
  seed: row.topology_seed, crossEdges: row.cross_edges, rate: row.rate, timeline: row.timeline, strategy: row.strategy,
  replicate: row.route_replicate, execution: id,
  ...Object.fromEntries([200, 600].flatMap(size => ['onsetOffset', 'detectionOffset', 'rightCensoredAt']
    .map(metric => [metric + size, metrics.sustained[size][metric]]))),
  averageQueue: metrics.averageQueue, peakQueue: metrics.peakQueue, averageBridgeQueue: metrics.averageBridgeQueue,
  throughput: metrics.throughput, cumulativeQueue: metrics.cumulativeQueue,
}));
const pairs = [];
const delays = [];
const delayGroups = Map.groupBy(groups.get('E010'), ({ row }) => condition(row));
for (const [key, batch] of Map.groupBy(e009, ({ row }) => condition(row))) {
  const { row } = batch[0];
  const shared = { seed: row.topology_seed, crossEdges: row.cross_edges, rate: row.rate };
  const shock = batch.filter(record => record.row.timeline === 'A-B');
  const steady = batch.filter(record => record.row.timeline === 'A-A');
  const waiting = select(shock, 'full_waiting', '');
  checkPrefix(waiting, select(steady, 'full_waiting', ''), Number(waiting.row.demand_switch_step));
  for (const replicate of ['1', '2']) {
    const control = select(shock, 'switch_to_B', replicate);
    const old = select(shock, 'static_A', replicate);
    checkPrefix(old, select(steady, 'static_A', replicate), Number(old.row.demand_switch_step));
    checkPrefix(old, control, Number(control.row.reroute_step));
    for (const treatment of [old, waiting]) {
      pairs.push({ ...shared, replicate, treatment: treatment.row.strategy, execution: treatment.id, immediate: control.id,
        ...subtract(treatment, control) });
    }
    const trials = delayGroups.get(key).filter(record => record.row.route_replicate === replicate);
    if (trials.length !== 2) throw new Error('Missing delay comparisons: ' + key + '/' + replicate);
    for (const trial of trials) {
      checkPrefix(old, trial, Number(trial.row.reroute_step));
      delays.push({ ...shared, replicate, delaySteps: Number(trial.row.reroute_step) - Number(trial.row.demand_switch_step),
        execution: trial.id, immediate: control.id, old: old.id, waiting: waiting.id,
        ...subtract(trial, control), cumulativeVsOld: subtract(trial, old).cumulativeQueueDiff,
        cumulativeVsWaiting: subtract(trial, waiting).cumulativeQueueDiff, ...recovery(trial, control) });
    }
  }
}

const caseKey = row => [row.seed, row.crossEdges, row.rate].join('/');
const means = (items, field) => mean(items.map(item => item[field]));
const calibrationGroups = Map.groupBy(calibrations, row => [row.seed, row.crossEdges, row.demand].join('/'));
const pairGroups = Map.groupBy(pairs, row => caseKey(row));
const delaySummary = [];
for (const group of Map.groupBy(delays, row => [caseKey(row), row.delaySteps].join('/')).values()) {
  const [{ seed, crossEdges, rate, delaySteps }] = group;
  const recoveries = group.filter(row => row.recoveryStatus === 'recovered');
  delaySummary.push({ seed, crossEdges, rate, delaySteps, cumulativeVsImmediate: means(group, 'cumulativeQueueDiff'),
    cumulativeVsOld: means(group, 'cumulativeVsOld'), cumulativeVsWaiting: means(group, 'cumulativeVsWaiting'),
    meanRecoveryAfterReroute: recoveries.length === group.length ? means(recoveries, 'afterReroute') : null,
    recovered: recoveries.length, rightCensored: group.filter(row => row.recoveryStatus === 'right_censored').length,
    referenceCongested: group.filter(row => row.recoveryStatus === 'reference_congested').length });
}

const display = number => number === null ? '—' : Number(number.toFixed(2)).toString();
const bracket = group => group.map(row => row.range).join(' / ');
const censor = (group, size) => group.filter(row => row['rightCensoredAt' + size] !== null).length;
const onset = (group, size) => group.map(row => row['onsetOffset' + size] ?? '删失').join(' / ');
const report = [
  '# E008–E010 路由切换实验汇总',
  '',
  '680 个计划配置均有一条经核验的成功执行记录。分析选用每个配置最早的成功执行。队列取每步服务结束后的长度。E009 和 E010 的队列差先按路径抽样号配对，再在同一拓扑和负载内取均值。',
  '',
  '## E008 稳态校准',
  '',
  '区间左端是紧邻且未判拥塞的生成率，右端是连续两个拥塞档中的第一个。斜杠分隔两次路径抽样。扫描范围为 8–18 包/步。',
  '',
  '| 拓扑种子 | 跨边 | A 区间 | B 区间 |',
  '|---:|---:|---|---|',
];
for (const group of calibrationGroups.values()) {
  const [{ seed, crossEdges, demand }] = group;
  if (demand === 'A') report.push('| ' + [seed, crossEdges, bracket(group),
    bracket(calibrationGroups.get([seed, crossEdges, 'B'].join('/')))].join(' | ') + ' |');
}

report.push('', '## E009 目的地突变', '',
  '起点以切换后的步数表示。右删失观察期为 3,600 步。表内队列差为切换后前 1,200 步的平均总队列差，单位为包。检测时间和 A→A 对照见逐次表。六个注入窗口的交付比例和时延见 [逐次交付汇总](E009-cohorts.csv)。',
  '', '| 种子 | 跨边 | 包/步 | 旧 A 起点（200 步块） | 旧 A 起点（600 步块） | 右删失数（200 / 600） | 旧 A − 立即换路 | 全实时 − 立即换路 |',
  '|---:|---:|---:|---|---|---:|---:|---:|');
for (const [key, group] of Map.groupBy(e009Runs.filter(row => row.timeline === 'A-B' &&
  row.strategy === 'static_A'), caseKey)) {
  const [{ seed, crossEdges, rate }] = group;
  const candidates = pairGroups.get(key);
  const difference = strategy => display(means(candidates.filter(row => row.treatment === strategy), 'averageQueueDiff'));
  report.push('| ' + [seed, crossEdges, rate, onset(group, 200), onset(group, 600),
    censor(group, 200) + ' / ' + censor(group, 600), difference('static_A'), difference('full_waiting')].join(' | ') + ' |');
}
report.push('', '| 时间线 | 策略 | 执行数 | 200 步右删失数 | 600 步右删失数 |',
  '|---|---|---:|---:|---:|');
for (const group of Map.groupBy(e009Runs, row => [row.timeline, row.strategy].join('/')).values()) {
  const [{ timeline, strategy }] = group;
  report.push('| ' + [timeline, strategy, group.length, censor(group, 200), censor(group, 600)].join(' | ') + ' |');
}

report.push('', '## E010 延后换路', '',
  '累计队列差取需求突变后前 1,200 步，单位为包·步。恢复时间从实际换路时开始计，两次执行均恢复时报告均值。期末持续积压以立即换路组最后三个 200 步块判定。恢复状态按「恢复 / 右删失 / 立即换路组期末仍积压」列出。',
  '', '| 种子 | 跨边 | 包/步 | 延后步数 | 相对立即换路 | 相对旧 A | 相对全实时 | 平均恢复步数 | 恢复状态计数 |',
  '|---:|---:|---:|---:|---:|---:|---:|---:|---|');
for (const row of delaySummary) {
  report.push('| ' + [row.seed, row.crossEdges, row.rate, row.delaySteps, display(row.cumulativeVsImmediate),
    display(row.cumulativeVsOld), display(row.cumulativeVsWaiting), display(row.meanRecoveryAfterReroute),
    [row.recovered, row.rightCensored, row.referenceCongested].join(' / ')].join(' | ') + ' |');
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid;
const output = new URL('analysis/' + stamp + '/', root);
await mkdir(output, { recursive: true });
async function save(name, content) {
  await writeFile(new URL(name, output), content + '\n', { flag: 'wx' });
}
async function csv(name, rows) {
  const keys = Object.keys(rows[0]);
  const encode = value => value == null ? '' : '"' + String(value).replaceAll('"', '""') + '"';
  await save(name, [keys.join(','), ...rows.map(row => keys.map(key => encode(row[key])).join(','))].join('\n'));
}
await Promise.all([
  save('summary.md', report.join('\n')),
  save('analysis.json', JSON.stringify({ sourceSha256: hash(await readFile(new URL(import.meta.url))),
    metricsModuleSha256: hash(await readFile(new URL('./demand-shift-metrics.mjs', import.meta.url))),
    executed: records.length, executions: records.map(record => record.id) }, null, 2)),
  csv('E008-thresholds.csv', calibrations),
  csv('E009-runs.csv', e009Runs),
  csv('E009-cohorts.csv', cohorts),
  csv('E009-pairs.csv', pairs),
  csv('E010-pairs.csv', delays),
  csv('E010-by-topology.csv', delaySummary),
]);
console.log(fileURLToPath(output));

