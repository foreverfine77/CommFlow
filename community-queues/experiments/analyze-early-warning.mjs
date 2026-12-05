import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { arrivals } from '../demand-shift.mjs';
import { random, topology } from '../topology.mjs';
import { load, manifest } from './analyze-headroom.mjs';
import { mean } from './demand-shift-metrics.mjs';

const methods = { queue: [0, 1, 2, 3], headroom: [4, 5], combined: [0, 1, 2, 3, 4, 5] };
const names = Object.keys(methods);
const ticks = Array.from({ length: 37 }, (_, i) => 1350 + i * 100);
const budget = 0.05;
const sum = values => values.reduce((total, value) => total + value, 0);
const prefix = values => {
  const totals = new Float64Array(values.length + 1);
  for (let i = 0; i < values.length; i++) totals[i + 1] = totals[i] + values[i];
  return totals;
};
const logistic = value => 1 / (1 + Math.exp(-value));
const dot = (left, right) => left.reduce((total, value, i) => total + value * right[i], 0);

export function features(throughput, routes, graph, row, trace, bridgeTrace) {
  const { sources, destinations, maxRate } = routes;
  const { size } = graph;
  const count = trace.length;
  const cross = new Int32Array(count + 1);
  const marked = new Int32Array(count + 1);
  const hotspot = new Set(throughput.hotspots.flat());
  for (let step = 0; step < count; step++) {
    cross[step + 1] = cross[step];
    marked[step + 1] = marked[step];
    const start = step * maxRate;
    for (let packet = start; packet < start + Number(row.rate); packet++) {
      if ((sources[packet] < size) === (destinations[packet] < size)) continue;
      cross[step + 1]++;
      if (hotspot.has(destinations[packet])) marked[step + 1]++;
    }
  }
  const backlog = prefix(trace);
  const bridge = prefix(bridgeTrace);
  const slope = (data, t) => (data[t] - 2 * data[t - 100] + data[t - 200]) / 100;
  const risk = (t, width) => {
    const nCross = cross[t] - cross[t - width];
    const share = nCross ? (marked[t] - marked[t - width]) / nCross : 0.1;
    const p = Math.min(50, Math.max(0, (share - 0.1) * 100 / 0.9));
    return Number(row.rate) / throughput.staleCapacityAt(p);
  };
  return ticks.map(t => ({
    t,
    values: [trace[t - 1], bridgeTrace[t - 1], slope(backlog, t), slope(bridge, t), risk(t, 100), risk(t, 200)],
  }));
}

async function cases(plan, rows) {
  const graphs = new Map();
  const records = [];
  const ordered = [...rows].sort((a, b) => packetKey(a).localeCompare(packetKey(b)));
  let recent;
  for (const row of ordered) {
    const { record, projection, trace, bridgeTrace, metrics } = await load(row, plan.name);
    const graphId = [row.topology_seed, row.cross_edges].join('/');
    if (!graphs.has(graphId)) {
      graphs.set(graphId, topology(Number(row.topology_seed), Number(row.cross_edges), projection.family));
    }
    const graph = graphs.get(graphId);
    const key = packetKey(row);
    if (recent?.key !== key) {
      const packets = arrivals(graph, projection.hotspots, row);
      const sha = createHash('sha256').update(Buffer.from(packets.sources.buffer))
        .update(Buffer.from(packets.destinations.buffer)).digest('hex');
      recent = { key, packets, sha };
    }
    if (record.arrivalSha256 !== recent.sha) throw new Error('Arrival replay mismatch for ' + record.executionId);
    const toStep = value => value === null ? null : Number(row.demand_switch_step) + value;
    records.push({ seed: Number(row.topology_seed), id: record.executionId, family: projection.family, profile: row.profile,
      rate: Number(row.rate), edges: Number(row.cross_edges), onset: Object.fromEntries([200, 600].map(size =>
        [size, toStep(metrics.sustained[size].onsetOffset)])),
      epochs: features(projection, recent.packets, graph, row, trace, bridgeTrace) });
  }
  return records;
}

function packetKey(row) {
  return [row.topology_seed, row.cross_edges, row.route_replicate, row.profile].join('/');
}

function truth(onset, t) {
  return onset !== null && onset > t && onset - t <= 600;
}

function observations(records, size) {
  return records.flatMap(row => row.epochs.filter(epoch => row.onset[size] === null || epoch.t < row.onset[size])
    .map(epoch => ({ values: epoch.values, label: Number(truth(row.onset[size], epoch.t)) })));
}

export function fit(data, indices) {
  const averages = indices.map(i => mean(data.map(row => row.values[i])));
  const scales = indices.map((i, j) => Math.sqrt(mean(data.map(row => (row.values[i] - averages[j]) ** 2))) || 1);
  const input = values => [1, ...indices.map((i, j) => (values[i] - averages[j]) / scales[j])];
  const examples = data.map(({ values, label }) => ({ x: input(values), label }));
  const coeff = [Math.log((1 + sum(data.map(row => row.label))) /
    (1 + sum(data.map(row => 1 - row.label)))), ...indices.map(() => 0)];
  for (let iter = 0; iter < 1000; iter++) {
    const gradient = coeff.map(() => 0);
    for (const { x, label } of examples) {
      const error = logistic(dot(coeff, x)) - label;
      for (let i = 0; i < x.length; i++) gradient[i] += error * x[i];
    }
    for (let i = 0; i < coeff.length; i++) coeff[i] -= 0.15 *
      (gradient[i] / examples.length + (i > 0 ? 0.01 * coeff[i] : 0));
  }
  return { score: values => dot(coeff, input(values)), coefficients: coeff, average: averages, scale: scales, indices };
}

function attachScores(records, models) {
  return records.map(row => ({ ...row, epochs: row.epochs.map(epoch => ({ ...epoch,
    scores: names.map(name => models[name].score(epoch.values)) })) }));
}

function thresholds(records, size) {
  const controls = records.filter(row => row.onset[size] === null);
  if (!controls.length) throw new Error('No false-alarm controls');
  return names.map((_, col) => {
    const maxima = controls.map(row => Math.max(...row.epochs.map(epoch => epoch.scores[col]))).sort((a, b) => b - a);
    return maxima[Math.floor(budget * maxima.length)];
  });
}

function evaluate(records, size, levels) {
  return records.map(row => {
    const onset = row.onset[size];
    const result = names.map((_, i) => {
      const alert = row.epochs.find(epoch => epoch.scores[i] > levels[i])?.t ?? null;
      const lead = onset === null || alert === null ? null : onset - alert;
      const status = alert === null ? 'none' : onset === null ? 'false' :
        lead > 600 ? 'early' : lead <= 0 ? 'late' : 'hit';
      return { alert, lead, status };
    });
    return { id: row.id, seed: row.seed, family: row.family, profile: row.profile, rate: row.rate, edges: row.edges, size,
      onset, result };
  });
}

function summarize(rows) {
  const cases = rows.filter(row => row.onset !== null);
  const controls = rows.length - cases.length;
  return Object.fromEntries(names.map((name, i) => {
    const status = rows.map(row => row.result[i].status);
    const leads = rows.filter(row => row.result[i].status === 'hit').map(row => row.result[i].lead).sort((a, b) => a - b);
    const count = target => status.filter(value => value === target).length;
    const hits = count('hit');
    const falseAlarms = count('false');
    const mid = Math.floor(leads.length / 2);
    return [name, { total: rows.length, cases: cases.length, controls, hits, falseAlarms, early: count('early'),
      late: count('late'), noAlertCases: cases.length - hits - count('early') - count('late'),
      hitRate: hits / cases.length, falseRate: falseAlarms / controls,
      medianLead: leads.length ? (leads[mid] + leads[Math.floor((leads.length - 1) / 2)]) / 2 : null }];
  }));
}

function intervals(rows) {
  const bySeed = [...Map.groupBy(rows, row => row.seed).values()].map(summarize);
  const draw = random(8101515);
  const differences = Array.from({ length: 2000 }, () => {
    const order = Array.from({ length: bySeed.length }, () => bySeed[draw(bySeed.length)]);
    const cases = sum(order.map(row => row.queue.cases));
    const controls = sum(order.map(row => row.queue.controls));
    return [sum(order.map(row => row.combined.hits - row.queue.hits)) / cases,
      sum(order.map(row => row.combined.falseAlarms - row.queue.falseAlarms)) / controls];
  });
  return differences[0].map((_, col) => {
    const sorted = differences.map(row => row[col]).filter(Number.isFinite).sort((a, b) => a - b);
    return [sorted[Math.floor(0.025 * (sorted.length - 1))], sorted[Math.ceil(0.975 * (sorted.length - 1))]];
  });
}

function auc(rows, size, col) {
  const samples = rows.flatMap(row => row.epochs.filter(epoch => row.onset[size] === null || epoch.t < row.onset[size])
    .map(epoch => ({ score: epoch.scores[col], label: truth(row.onset[size], epoch.t) })))
    .sort((a, b) => a.score - b.score);
  let negatives = 0;
  let positives = 0;
  let wins = 0;
  for (let i = 0; i < samples.length;) {
    let after = i + 1;
    let inGroup = Number(samples[i].label);
    while (after < samples.length && samples[after].score === samples[i].score) {
      inGroup += Number(samples[after++].label);
    }
    const tiedNegatives = after - i - inGroup;
    wins += inGroup * (negatives + tiedNegatives / 2);
    positives += inGroup;
    negatives += tiedNegatives;
    i = after;
  }
  return positives && negatives ? wins / (positives * negatives) : null;
}

function fitAndCalibrate(train, calibrate, size) {
  const development = observations(train, size);
  const models = Object.fromEntries(names.map(name => [name, fit(development, methods[name])]));
  const scoredControl = attachScores(calibrate, models);
  const levels = thresholds(scoredControl, size);
  const calibration = summarize(evaluate(scoredControl, size, levels));
  return { size, models, levels, calibration };
}

function compare({ size, models, levels, calibration }, test) {
  const scoredTest = attachScores(test, models);
  const evaluation = evaluate(scoredTest, size, levels);
  const metrics = summarize(evaluation);
  const [hitDifference95, falseDifference95] = intervals(evaluation);
  const falseDifference = metrics.combined.falseRate - metrics.queue.falseRate;
  const matchedLevels = thresholds(scoredTest, size);
  const diagnostic = summarize(evaluate(scoredTest, size, matchedLevels));
  return { size, calibration, metrics, hitDifference95, falseDifference95, diagnostic,
    pass: hitDifference95[0] > 0 && falseDifference <= 0.02,
    models: Object.fromEntries(names.map((name, i) => {
      const { score, ...info } = models[name];
      return [name, { ...info, threshold: levels[i], matchedTestThreshold: matchedLevels[i], epochAuc: auc(scoredTest, size, i) }];
    })),
    byProfile: Object.fromEntries([...Map.groupBy(evaluation, row => row.profile)].map(([key, group]) => [key, summarize(group)])),
    byFamily: Object.fromEntries([...Map.groupBy(evaluation, row => row.family)].map(([key, group]) => [key, summarize(group)])),
    evaluation };
}

async function main() {
  const oldPlan = await manifest('planned-runs-E013.csv');
  const newPlan = await manifest('planned-runs-E015.csv');
  const development = await cases(oldPlan, oldPlan.rows.filter(row => row.strategy === 'static_A'));
  const known = [...new Set(development.map(row => row.seed))].sort((a, b) => a - b);
  const train = development.filter(row => known.slice(0, 4).includes(row.seed));
  const calibrate = development.filter(row => known.slice(4).includes(row.seed));
  if (train.length !== 240 || calibrate.length !== 240) throw new Error('Unexpected E013 development split');
  const fitted = [200, 600].map(size => fitAndCalibrate(train, calibrate, size));
  const out = new URL('./runs/analysis/E015-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid + '/', import.meta.url);
  await mkdir(out, { recursive: true });
  const write = (file, data) => writeFile(new URL(file, out), data + '\n', { flag: 'wx' });
  await write('frozen-calibration.json', JSON.stringify({
    trainingIds: train.map(row => row.id), calibrationIds: calibrate.map(row => row.id), fitted,
  }, null, 2));
  const test = await cases(newPlan, newPlan.rows);
  const testSeeds = [...new Set(test.map(row => row.seed))].sort((a, b) => a - b);
  if (test.length !== 720 || testSeeds.length !== 12 ||
      testSeeds.some(seed => known.includes(seed)) || new Set(test.map(row => row.id)).size !== 720) {
    throw new Error('The split does not match the prospectively declared coverage');
  }
  const outputs = fitted.map(calibration => compare(calibration, test));
  const fmt = (x, digits = 1) => Number.isFinite(x) ? x.toFixed(digits) : '—';
  const pct = (value, digits = 1) => fmt(value * 100, digits) + '%';
  const label = { queue: '仅队列', headroom: '仅余量', combined: '队列＋余量' };
  const report = ['# E015 在线预警对照', '',
    'E013 的 240 次用于训练，240 次用于定阈值。E015 的 720 次来自 12 个新拓扑种子。三种方法每 100 步判断一次，只使用到第 t−1 步的记录。',
    '成功预警必须严格早于持续积压起点，且最多提前 600 步。区间按拓扑种子整组重抽样。'];
  for (const result of outputs) {
    const { size, calibration, metrics, diagnostic, models, hitDifference95 } = result;
    report.push('', '## ' + size + ' 步分块', '',
      '| 方法 | 校准误报率 | 独立测试命中 | 独立测试误报 | 过早 / 迟报 / 未报 | 命中中位领先步数 | 逐时点 AUC | 测试内匹配 5% 预算的命中率 |',
      '|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const name of names) {
      const row = metrics[name];
      report.push('| ' + [label[name], pct(calibration[name].falseRate),
        row.hits + '/' + row.cases + '（' + pct(row.hitRate) + '）',
        row.falseAlarms + '/' + row.controls + '（' + pct(row.falseRate) + '）',
        [row.early, row.late, row.noAlertCases].join(' / '), fmt(row.medianLead, 0),
        fmt(models[name].epochAuc, 3), pct(diagnostic[name].hitRate)].join(' | ') + ' |');
    }
    const hitDifference = metrics.combined.hitRate - metrics.queue.hitRate;
    const falseDifference = metrics.combined.falseRate - metrics.queue.falseRate;
    report.push('', '合并组相比仅队列组的命中率差为 ' + fmt(hitDifference * 100) +
      ' 个百分点，95% 区间 ' + hitDifference95.map(x => fmt(x * 100)).join(' 到 ') +
      '；测试误报率差为 ' + fmt(falseDifference * 100) + ' 个百分点。按方案' +
      (result.pass ? '达到增益标准。' : '未达到增益标准。'),
      '最后一列是同一测试集上匹配预算的事后诊断。');
  }
  report.push('', '余量估计使用过去的源宿观测、已知候选热点和固定旧路径。测试未用未来需求或突变时间生成特征。' +
    '这里研究的是预警信号。报警未改变测试队列。',
    '', '[盲测前冻结的模型及阈值](frozen-calibration.json) · [逐次执行与告警](alerts.csv) · [分需求及拓扑结果、模型和版本](statistics.json)');

  const alerts = outputs.flatMap(output => output.evaluation.flatMap(row => names.map((policy, i) => ({
    id: row.id, seed: row.seed, family: row.family, profile: row.profile, rate: row.rate, edges: row.edges, block: row.size,
    onset: row.onset, policy, ...row.result[i],
  }))));
  const columns = Object.keys(alerts[0]);
  const sources = {};
  for (const path of ['analyze-early-warning.mjs', 'analyze-headroom.mjs', '../demand-shift.mjs', '../topology.mjs',
    'headroom-projection.mjs', 'demand-profiles.mjs', 'E015-early-warning.md', oldPlan.name, newPlan.name]) {
    sources[path] = createHash('sha256').update(await readFile(new URL(path, import.meta.url))).digest('hex');
  }
  await Promise.all([
    write('summary.md', report.join('\n')),
    write('alerts.csv', [columns.join(','), ...alerts.map(row => columns.map(key => row[key] ?? '').join(','))].join('\n')),
    write('statistics.json', JSON.stringify({ trainingSeeds: known.slice(0, 4), calibrationSeeds: known.slice(4),
      testSeeds, sources, node: process.version, results: outputs.map(({ evaluation, ...info }) => info) }, null, 2)),
  ]);
  console.log(fileURLToPath(out));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();

