import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { random } from '../topology.mjs';
import { mean } from './demand-shift-metrics.mjs';

const seconds = 300;
// A packet represents 1,500 bytes with demand and service rates both scaled down by 100,000.
const mbits = 0.012 * 100000;
const sum = values => values.reduce((a, b) => a + b, 0);

function replay(input, day, multiplier) {
  const { routes, pairs, links } = input;
  const capacities = links.map(link => link[2] / mbits);
  const choices = pairs.map((_, pair) => routes.filter(route => route.pairIndex === pair));
  const routedDemand = choices.map(alternatives => capacities.map((_, link) =>
    sum(alternatives.map(route => route.links.includes(link) ? route.fraction : 0))));
  const rng = random(49100 + day.week);
  const choiceRng = random(58100 + day.week);
  const queues = links.map(() => ({ packets: [], head: 0 }));
  const credits = new Float64Array(pairs.length);
  const slots = new Float64Array(links.length);
  const delays = new Map();
  let born = 0;
  let delivered = 0;
  let discardedAtGaps = 0;
  let queued = 0;
  let area = 0;
  let peak = 0;
  let horizon = 0;
  const windows = [];
  for (const [i, matrix] of day.traffic.entries()) {
    if (!i || day.times[i] !== day.times[i - 1] + 5) {
      discardedAtGaps += queued;
      queued = 0;
      for (const queue of queues) {
        queue.packets.length = 0;
        queue.head = 0;
      }
      for (let p = 0; p < credits.length; p++) credits[p] = rng(2 ** 32) / 2 ** 32;
      slots.fill(0);
    }
    const rates = matrix.map(rate => rate * multiplier / mbits);
    const mlu = Math.max(...capacities.map((capacity, link) =>
      sum(rates.map((rate, pair) => rate * routedDemand[pair][link])) / capacity));
    const linkServed = new Uint32Array(links.length);
    const linkSlots = new Uint32Array(links.length);
    for (let tick = 0; tick < seconds; tick++, horizon++) {
      for (let p = 0; p < rates.length; p++) {
        credits[p] += rates[p];
        const arrivals = Math.floor(credits[p]);
        credits[p] -= arrivals;
        for (let k = 0; k < arrivals; k++) {
          const pick = choiceRng(2 ** 32) / 2 ** 32;
          let weight = 0;
          const route = choices[p].find(option => (weight += option.fraction) > pick) ?? choices[p].at(-1);
          queues[route.links[0]].packets.push({ path: route.links, hop: 0, born: horizon });
          born++;
          queued++;
        }
      }
      const moving = [];
      for (const [link, queue] of queues.entries()) {
        slots[link] += capacities[link];
        const service = Math.floor(slots[link]);
        slots[link] -= service;
        linkSlots[link] += service;
        const end = Math.min(queue.head + service, queue.packets.length);
        linkServed[link] += end - queue.head;
        for (; queue.head < end; queue.head++) {
          const packet = queue.packets[queue.head];
          packet.hop++;
          if (packet.hop === packet.path.length) {
            const delay = horizon - packet.born + 1;
            delays.set(delay, (delays.get(delay) ?? 0) + 1);
            delivered++;
            queued--;
          } else {
            moving.push(packet);
          }
        }
        if (queue.head === queue.packets.length) {
          queue.packets.length = 0;
          queue.head = 0;
        } else if (queue.head >= 1024 && queue.head * 2 >= queue.packets.length) {
          queue.packets = queue.packets.slice(queue.head);
          queue.head = 0;
        }
      }
      for (const packet of moving) queues[packet.path[packet.hop]].packets.push(packet);
      area += queued;
      peak = Math.max(peak, queued);
    }
    const servedMlu = Math.max(...Array.from(linkServed, (count, link) =>
      linkSlots[link] ? count / linkSlots[link] : 0));
    windows.push({ minute: day.times[i], queue: queued, mlu, total: sum(matrix), servedMlu });
  }
  const terminal = queues.reduce((total, queue) => total + queue.packets.length - queue.head, 0);
  if (terminal !== queued || delivered + terminal + discardedAtGaps !== born) {
    throw new Error('Abilene replay packet conservation violated');
  }
  const reportWindows = [];
  const cutoff = 0.001 * sum(capacities) * seconds;
  for (let i = 1; i + 5 < windows.length; i++) {
    if (windows[i + 5].minute - windows[i - 1].minute !== 30) continue;
    const blocks = [0, 2, 4].map(offset => (windows[i + offset].queue + windows[i + offset + 1].queue) / 2);
    reportWindows.push({ ...windows[i - 1], growth: blocks[1] - blocks[0] > cutoff && blocks[2] - blocks[1] > cutoff });
  }
  return { week: day.week, date: day.date, reportWindows, horizon, discardedAtGaps, terminal, born, delivered, area, peak,
    delays: [...delays] };
}

function auc(windows, field) {
  const hits = windows.filter(row => row.growth);
  const controls = windows.filter(row => !row.growth);
  if (!hits.length || !controls.length) return null;
  let wins = 0;
  for (const hit of hits) {
    for (const control of controls) wins += (1 + Math.sign(hit[field] - control[field])) / 2;
  }
  return wins / (hits.length * controls.length);
}

const raw = await readFile(process.argv[2]);
const input = JSON.parse(raw);
const results = [];
for (const [label, multiplier] of [['native', 1], ...[0.85, 1, 1.15].map(x => [x.toFixed(2), x * input.scale])]) {
  const days = input.days.map(day => replay(input, day, multiplier));
  const windows = days.flatMap(day => day.reportWindows);
  const delays = new Map();
  for (const { delays: counts } of days) {
    for (const [delay, count] of counts) delays.set(delay, (delays.get(delay) ?? 0) + count);
  }
  const delivered = sum(days.map(day => day.delivered));
  let seen = 0;
  const p95 = [...delays.keys()].sort((a, b) => a - b).find(delay => (seen += delays.get(delay)) >= 0.95 * delivered);
  results.push({ label, multiplier, days, growth: windows.filter(row => row.growth).length, windows: windows.length,
    mluAuc: auc(windows, 'mlu'), totalAuc: auc(windows, 'total'), servedMluAuc: auc(windows, 'servedMlu'),
    averageMlu: mean(windows.map(row => row.mlu)), peakMlu: Math.max(...windows.map(row => row.mlu)),
    area: sum(days.map(day => day.area)), peak: Math.max(...days.map(day => day.peak)), p95,
    throughput: delivered / sum(days.map(day => day.horizon)), completion: delivered / sum(days.map(day => day.born)) });
  console.log('Completed ' + label);
}
const out = new URL('./follow-up-results/', import.meta.url);
await mkdir(out, { recursive: true });
const report = ['# Abilene 逐包回放与链路 MLU', '',
  '按 E014 原时间切分，以前 28 日训练均值分流。按时间排列有完整记录的留出日，从首日至末日等距取四天（UTC ' +
    input.days.map(row => row.date).join('、') + '）。每步一秒，逐条有向链路 FIFO，同一步转发的包下一步才能获得下游服务。采用等大小包，需求和容量同时按 100,000 缩小以控制包数。时延受此离散化影响。', '',
  '| 放大倍数 | 标签窗口 | 增长窗口 | 上窗需求 MLU AUC | 上窗已服务 MLU AUC | 上窗总流量 AUC | 需求 MLU 均值 / 峰值 | 累计包·秒 | 峰值包数 | 吞吐（缩比包/秒） | 已交付 P95（秒） |',
  '|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
const fmt = (x, digits = 3) => x == null ? '—' : x.toFixed(digits);
for (const row of results) {
  report.push('| ' + [fmt(row.multiplier, 2), row.windows, row.growth, fmt(row.mluAuc), fmt(row.servedMluAuc),
    fmt(row.totalAuc), fmt(row.averageMlu) + ' / ' + fmt(row.peakMlu), row.area, row.peak,
    fmt(row.throughput), row.p95].join(' | ') + ' |');
}
report.push('', '需求 MLU 为上一窗注入需求按固定分流计算的最大有向链路负载比。已服务 MLU 为上一窗最大实际服务比。增长标签取未来六个五分钟窗的逐包队列截面，沿用 E014 的三个相邻双窗均值连续增长判据。每个日历日及有缺测的片段从空队列开始。流量矩阵来自历史实测，积压与时延来自逐包回放。');
await Promise.all([
  writeFile(new URL('abilene-packets.md', out), report.join('\n') + '\n'),
  writeFile(new URL('abilene-packets.json', out), JSON.stringify({ inputSha256: createHash('sha256').update(raw).digest('hex'),
    results: results.map(({ days, ...row }) => ({ ...row, days: days.map(({ reportWindows, delays, ...day }) =>
      ({ ...day, validWindows: reportWindows.length, growth: reportWindows.filter(window => window.growth).length })) })) }, null, 2) + '\n'),
]);
