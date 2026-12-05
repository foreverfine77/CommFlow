import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { arrivals } from '../demand-shift.mjs';
import { topology } from '../topology.mjs';
import { load, manifest } from './analyze-headroom.mjs';
import { selectProfileRoutes } from './demand-profiles.mjs';

const out = process.argv[2];
if (!out) throw new Error('Pass the output CSV path');
const plan = await manifest('planned-runs-E015.csv');
const { rows } = JSON.parse(await readFile(new URL('./follow-up-results/packet-policies.json', import.meta.url), 'utf8'));
const comparisons = Map.groupBy(rows.filter(row => row.profile === 'strong'), row => row.id);
const records = [];
for (const [id, comparisonsById] of comparisons) {
  const config = plan.rows.find(row => row.run_id === id.replace(/-A\d+$/, ''));
  const { record, projection } = await load(config, plan.name);
  const graph = topology(Number(config.topology_seed), Number(config.cross_edges), projection.family);
  const packets = arrivals(graph, projection.hotspots, config);
  const hash = createHash('sha256').update(Buffer.from(packets.sources.buffer))
    .update(Buffer.from(packets.destinations.buffer)).digest('hex');
  if (id !== record.executionId || hash !== record.arrivalSha256) throw new Error('Mismatched replay: ' + id);
  const online = selectProfileRoutes({ ...config, strategy: 'online_AB' }, packets, graph, projection.hotspots);
  const anchor = Number(config.demand_switch_step);
  const first = online.events.find(event => event.to === 'B');
  if (!first || first.step < anchor) throw new Error('Unexpected strong-shift trigger: ' + id);
  const costs = Object.fromEntries(comparisonsById.map(row => [row.strategy, row.cycleArea]));
  records.push([id, config.topology_seed, config.cross_edges, config.rate, config.route_replicate, anchor,
    first.step, first.step - anchor, online.events.map(event => event.step + ':' + event.to).join('|'),
    ...['static_A', 'oracle_AB', 'online_AB', 'delay200', 'delay600', 'robust_AB', 'backpressure'].map(name => costs[name]),
    costs.online_AB - costs.oracle_AB, costs.delay600 - costs.oracle_AB]);
}
if (records.length !== 16) throw new Error('Expected 16 strong-shift comparisons');
const header = 'id,seed,edges,rate,replicate,changeStep,firstOnlineSwitch,onlineDelay,onlineEvents,oldCycleArea,' +
  'oracleCycleArea,onlineCycleArea,delay200CycleArea,delay600CycleArea,robustCycleArea,maxWeightCycleArea,' +
  'onlineMinusOracle,delay600MinusOracle';
await mkdir(dirname(out), { recursive: true });
await writeFile(out, [header, ...records.map(row => row.join(','))].join('\n') + '\n');
