import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { simulateBackpressure } from '../backpressure.mjs';
import { arrivals, packetRoutes } from '../demand-shift.mjs';
import { simulate } from '../simulation.mjs';
import { topology } from '../topology.mjs';
import { load, manifest } from './analyze-headroom.mjs';
import { mean } from './demand-shift-metrics.mjs';

const sum = values => values.reduce((a, b) => a + b, 0);
const nfmt = (value, digits = 2) => Number.isFinite(value) ? value.toFixed(digits) : '—';

function traceFor(steps, anchor, rate, bottleneck) {
  const queue = new Int32Array(steps);
  const local = new Int32Array(steps);
  const delivery = new Int32Array(steps);
  const delays = new Uint32Array(601);
  return {
    queue, local,
    recordStep(t, total, bridge, count) {
      queue[t] = total;
      delivery[t] = count;
    },
    recordNodeQueues(t, counts) {
      local[t] = counts[bottleneck];
    },
    recordDelivery(born, delay) {
      if (born < anchor + 1200 && born >= anchor && delay <= 600) delays[delay]++;
    },
    summarize() {
      const completed = sum(delays);
      let seen = 0;
      const p95 = completed ? delays.findIndex(count => (seen += count) >= 0.95 * completed) : null;
      return { cycleArea: sum(queue), finalQueue: queue.at(-1), throughput: mean(delivery),
        postArea: sum(queue.slice(anchor)), cohortP95: p95,
        cohortCompletion: completed / (1200 * rate) };
    },
  };
}

function slope(values, start, end) {
  const midpoint = (start + end - 1) / 2;
  let numerator = 0;
  let denominator = 0;
  for (let t = start; t < end; t++) {
    numerator += (t - midpoint) * values[t];
    denominator += (t - midpoint) ** 2;
  }
  return numerator / denominator;
}

const plan = await manifest('planned-runs-E015.csv');
const seeds = [...new Set(plan.rows.map(row => row.topology_seed))].sort((a, b) => Number(a) - Number(b));
const policySample = row => row.rate !== '14' && ['steady', 'strong', 'pulse'].includes(row.profile);
const selected = plan.rows.filter(row => seeds.indexOf(row.topology_seed) % 3 === 0 && row.route_replicate === '1' &&
  (policySample(row) || ['mild', 'strong'].includes(row.profile)));
const rows = [];
const slopes = [];
const delays = [];
for (const [key, cases] of Map.groupBy(selected, row => row.topology_seed + '/' + row.cross_edges)) {
  let graph;
  let plans;
  for (const row of cases) {
    const { record, projection, trace: archived } = await load(row, plan.name);
    graph ??= topology(Number(row.topology_seed), Number(row.cross_edges), projection.family);
    plans ??= await projection.loadPlans();
    const packets = arrivals(graph, projection.hotspots, row);
    const sha = createHash('sha256').update(Buffer.from(packets.sources.buffer))
      .update(Buffer.from(packets.destinations.buffer)).digest('hex');
    if (sha !== record.arrivalSha256) throw new Error('Arrival replay mismatch: ' + record.executionId);
    const steps = Number(row.end_step_exclusive);
    const rate = Number(row.rate);
    const anchor = Number(row.demand_switch_step);
    const loads = projection.staleLoadsAt({ steady: 0, mild: 25, strong: 50, pulse: 50 }[row.profile]);
    const bottleneck = loads.indexOf(Math.max(...loads));
    const serviceCycle = projection.serviceCycle;
    const signals = {};
    const comparePolicy = policySample(row);
    const strategies = comparePolicy ? ['static_A', 'online_AB', 'oracle_AB', 'robust_AB', 'backpressure',
      ...(row.profile === 'strong' ? ['delay200', 'delay600'] : [])] : ['static_A'];
    for (const strategy of strategies) {
      const trace = traceFor(steps, anchor, rate, bottleneck);
      let forwarded = null;
      if (strategy === 'backpressure') {
        ({ forwarded } = simulateBackpressure(graph, packets, { steps, rate, serviceCycle, trace }));
      } else {
        const config = strategy.startsWith('delay') ? { ...row, strategy: 'switch_to_B',
          reroute_step: anchor + Number(strategy.slice(5)) } : { ...row, strategy };
        const routes = packetRoutes(config, packets, plans, graph, projection.hotspots);
        simulate(graph, packets, [], { rate, warmup: anchor, block: (steps - anchor) / 3,
          budget: 0, serviceCycle, packetRoutes: routes, trace });
      }
      if (strategy === 'static_A' && trace.queue.some((value, t) => value !== archived[t])) {
        throw new Error('Old-route trace does not replay: ' + record.executionId);
      }
      signals[strategy] = trace;
      if (comparePolicy) rows.push({ id: record.executionId, topology: key, rate, profile: row.profile, strategy,
        forwarded, ...trace.summarize() });
    }
    if (!['mild', 'strong'].includes(row.profile)) continue;
    const capacity = mean(serviceCycle.map(phase => phase[bottleneck]));
    const prediction = Math.max(0, capacity * (rate * loads[bottleneck] - 1));
    slopes.push({ id: record.executionId, topology: key, rate, profile: row.profile, bottleneck, prediction,
      local: slope(signals.static_A.local, anchor + 600, anchor + 1200),
      network: slope(signals.static_A.queue, anchor + 600, anchor + 1200) });
    if (!comparePolicy || row.profile !== 'strong') continue;
    for (const length of [200, 600]) {
      const late = signals['delay' + length];
      const immediate = signals.oracle_AB;
      const area = (array, end) => sum(array.slice(anchor, end));
      delays.push({ id: record.executionId, topology: key, rate, length,
        prediction: prediction * length * (length + 1) / 2,
        local: area(late.local, anchor + length) - area(immediate.local, anchor + length),
        network: area(late.queue, anchor + length) - area(immediate.queue, anchor + length),
        cycle: late.summarize().cycleArea - immediate.summarize().cycleArea });
    }
  }
  console.log('Completed ' + key);
}

const report = ['# Max-Weight 与逐包积压定量对照', '',
  'E015 事后配对比较，按升序每三个拓扑种子取一个种子，使用两档跨边、16 和 17 包/步、第一次路径抽样及三种需求，共 ' +
  selected.filter(policySample).length + ' 个策略比较场景。斜率部分考察弱突变和强突变，并加入 14 包/步一档。旧路线逐步总队列与归档一致。', '',
  'Max-Weight 每步按目的地维护队列，每个节点在当步转发名额内选取正队列差最大的邻居与目的地组合。全部决策共享转发前队列，同权时优先离目的地更近的邻居，再按节点编号。该策略可逐跳改变路径，使用逐目的地实时队列，并允许超过固定方案的两跳绕行限制。', '',
  '| 需求 | 策略 | 全程包·步 | 期末包数 | 全程吞吐（包/步） | 600 步内交付比例 | 已交付包 P95（步） |',
  '|---|---|---:|---:|---:|---:|---:|'];
for (const [key, group] of Map.groupBy(rows, row => row.profile + '|' + row.strategy)) {
  const stat = field => mean(group.map(row => row[field]).filter(Number.isFinite));
  report.push('| ' + [key.replace('|', ' | '), nfmt(stat('cycleArea'), 0), nfmt(stat('finalQueue'), 0),
    nfmt(stat('throughput'), 3), nfmt(100 * stat('cohortCompletion'), 1) + '%', nfmt(stat('cohortP95'), 1)].join(' | ') + ' |');
}
report.push('', '全程为 0–5,549 步，含热身、需求变化和其后观察期。时延针对变化后前 1,200 步注入的包，汇总的是各场景在 600 步内完成的包的 P95，须与按期交付比例一起解读。', '',
  '## 预测斜率与实测斜率', '',
  '| 按瓶颈工作量分组 | 场景 | 平均预测 | 平均局部实测 | 局部 MAE | 平均全网实测 | 全网 MAE |',
  '|---|---:|---:|---:|---:|---:|---:|');
for (const [key, group] of Map.groupBy(slopes, row => row.prediction > 0 ? '瓶颈超载' : '瓶颈未超载')) {
  const error = field => mean(group.map(row => Math.abs(row.prediction - row[field])));
  report.push('| ' + [key, group.length, ...[mean(group.map(row => row.prediction)), mean(group.map(row => row.local)),
    error('local'), mean(group.map(row => row.network)), error('network')].map(x => nfmt(x, 3))].join(' | ') + ' |');
}
report.push('', '预测量为旧路径在新需求下最大利用率节点的正部工作量超额 max(0, r·wᵢ − cᵢ)。实测斜率在突变后第 600 至 1,199 步用普通最小二乘拟合，单位为包/步。上游工作尚未到达瓶颈时会拉开两个量。', '',
  '## 预测积分与延迟换路', '',
  '| 换路延迟（步） | 场景 | 平均预测累积 | 换路前局部增量 | 局部 MAE | 换路前全网增量 | 全程全网增量 |',
  '|---:|---:|---:|---:|---:|---:|---:|');
for (const [length, group] of Map.groupBy(delays, row => row.length)) {
  const stat = field => mean(group.map(row => row[field]));
  report.push('| ' + [length, group.length, stat('prediction'), stat('local'), mean(group.map(row =>
    Math.abs(row.prediction - row.local))), stat('network'), stat('cycle')].map(x => nfmt(x, 0)).join(' | ') + ' |');
}
report.push('', '单位为包·步。预测用离散正斜率积分 Σ max(0, r·wᵢ − cᵢ)·t。实测增量均减去相同到达序列下立即换路的队列面积，换路前窗口截止于实际换路前一步。');
const out = new URL('./follow-up-results/', import.meta.url);
await mkdir(out, { recursive: true });
await Promise.all([
  writeFile(new URL('packet-policies.md', out), report.join('\n') + '\n'),
  writeFile(new URL('packet-policies.json', out), JSON.stringify({ rows, slopes, delays }, null, 2) + '\n'),
]);
