import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { gzipSync } from 'node:zlib';
import { assignService } from './capacity-exchange.mjs';
import { blockMeans, createTrace, sustained } from './experiments/demand-shift-metrics.mjs';
import { hotspotPercent, selectProfileRoutes } from './experiments/demand-profiles.mjs';
import { project } from './experiments/headroom-projection.mjs';
import { bounds, prepare } from './path-capacity-bound.mjs';
import { schedule, simulate } from './simulation.mjs';
import { random, shuffle, topology } from './topology.mjs';

const source = new URL('./', import.meta.url);
const output = new URL('./experiments/runs/', source);
const required = ['demand-shift.mjs', 'simulation.mjs', 'topology.mjs', 'path-capacity-bound.mjs',
  'capacity-exchange.mjs', 'routing-diagnostics.mjs', 'experiments/demand-shift-metrics.mjs',
  'experiments/headroom-projection.mjs', 'experiments/demand-profiles.mjs'];
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
const json = (where, name, value) => writeFile(new URL(name, where), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });

async function readCsv(name) {
  const [header, ...lines] = (await readFile(new URL(name, source), 'utf8')).trim().split(/\r?\n/);
  const columns = header.split(',');
  return lines.map(line => Object.fromEntries(line.split(',').map((value, i) => [columns[i], value])));
}

const graphKey = row => [row.topology_seed, row.cross_edges].join('-');
const arrivalFields = ['source_seed', 'cross_flag_seed', 'destination_seed', 'hotspot_seed', 'hotspot_assignment_seed',
  'hotspot_destination_seed'];
const replicateKey = row => [graphKey(row), row.route_replicate].join('/');

function chooseHotspots(graph, seed) {
  const draw = random(seed);
  return [0, 1].map(side => shuffle(graph.nodes.filter(node =>
    Math.floor(node / graph.size) === side && !graph.bridge[node]), draw).slice(0, 10));
}

export function arrivals(graph, hotspots, row) {
  const [sourceDraw, crossDraw, destinationDraw, hotspotAssignment, hotspotDestination] =
    arrivalFields.filter(field => field !== 'hotspot_seed').map(field => random(Number(row[field])));
  const { n, size } = graph;
  // Use the same packet positions across load levels and route strategies.
  const maxRate = 18;
  const sources = new Uint16Array(Number(row.end_step_exclusive) * maxRate);
  const destinations = new Uint16Array(sources.length);
  const switchAt = Number(row.demand_switch_step);
  for (let packet = 0; packet < sources.length; packet++) {
    const node = sources[packet] = sourceDraw(n);
    const cross = crossDraw(100) < Number(row.cross_share_pct);
    const side = Math.floor(node / size);
    const offset = destinationDraw(cross ? size : size - 1);
    const useHotspot = row.profile
      ? hotspotAssignment(100) < hotspotPercent(row.profile, Math.floor(packet / maxRate) - switchAt)
      : hotspotAssignment(2) === 0;
    const hotspotIndex = hotspotDestination(10);
    const demandB = row.timeline === 'B' || (row.timeline === 'A-B' && packet >= switchAt * maxRate);
    destinations[packet] = cross
      ? (demandB && useHotspot ? hotspots[1 - side][hotspotIndex] : (1 - side) * size + offset)
      : side * size + offset + Number(offset >= node % size);
  }
  return { sources, destinations, maxRate };
}

export function packetRoutes(row, packets, plans, graph, hotspots) {
  if (row.strategy === 'full_waiting') return undefined;
  const draw = random(Number(row.route_seed));
  if (row.strategy === 'oracle_AB' || row.strategy === 'online_AB') {
    const { states, events } = selectProfileRoutes(row, packets, graph, hotspots);
    const { A, B } = plans;
    const planByPacket = Uint8Array.from(packets.sources, (_, packet) =>
      states[Math.floor(packet / packets.maxRate)] ? A.mixtureSize + draw(B.mixtureSize) : draw(A.mixtureSize));
    return { trees: A.trees.concat(B.trees), planByPacket, events };
  }
  if (row.strategy === 'robust_AB') {
    const aShare = (100 - plans.robust.bPercent) / 100;
    const { A, B } = plans;
    const planByPacket = Uint8Array.from(packets.sources, () => {
      const u = draw(0x100000000) / 0x100000000;
      return u < aShare ? Math.floor(u / aShare * A.mixtureSize)
        : A.mixtureSize + Math.floor((u - aShare) / (1 - aShare) * B.mixtureSize);
    });
    return { trees: A.trees.concat(B.trees), planByPacket };
  }
  const first = row.strategy === 'static_B' ? plans.B : plans.A;
  const second = row.strategy === 'switch_to_B' ? plans.B : null;
  const switchPacket = second ? Number(row.reroute_step) * packets.maxRate : Infinity;
  const trees = second ? first.trees.concat(second.trees) : first.trees;
  const planByPacket = Uint8Array.from(packets.sources, (_, packet) => packet < switchPacket
    ? draw(first.mixtureSize) : first.mixtureSize + draw(second.mixtureSize));
  return { trees, planByPacket };
}

async function prepareGraph(rows, batch) {
  const row = rows[0];
  const robust = ['E012', 'E013'].includes(row.experiment_id);
  const replication = robust || ['E011', 'E015'].includes(row.experiment_id);
  const family = row.topology_family ?? (robust ? 'ring' : 'preferential');
  const seed = Number(row.topology_seed);
  const crossEdges = Number(row.cross_edges);
  const graph = topology(seed, crossEdges, family);
  const hotspots = chooseHotspots(graph, Number(row.hotspot_seed));
  const other = topology(seed, crossEdges === 12 ? 80 : 12, family);
  if (JSON.stringify(hotspots) !== JSON.stringify(chooseHotspots(other, Number(row.hotspot_seed)))) {
    throw new Error('Hotspots differ across the two edge counts');
  }
  const cycle = Array.from({ length: 4 }, () => new Uint8Array(graph.n).fill(1));
  const assignments = replication ? assignService(graph).assignments
    : (await readCsv('results/capacity-assignments.csv')).filter(entry =>
      Number(entry.seed) === seed && Number(entry.crossEdges) === crossEdges);
  if (assignments.length !== graph.groups.bridge.length) throw new Error('Unexpected bridge service assignments');
  for (const { phase, bridgeRecipient, donor } of assignments) {
    cycle[phase][bridgeRecipient] = 2;
    cycle[phase][donor] = 0;
  }
  const slots = Uint8Array.from(graph.nodes, node => cycle.reduce((total, phase) => total + phase[node], 0));
  if (graph.groups.bridge.some(node => slots[node] !== 5)) throw new Error('Bridge capacity differs from E007');

  const plans = {
    A: bounds(graph, prepare(graph), slots, { keepMixture: true }),
    B: bounds(graph, prepare(graph, hotspots), slots, { keepMixture: true }),
  };
  if (!replication) {
    const baseline = (await readCsv('results/path-capacity-bounds.csv')).find(entry =>
      Number(entry.seed) === seed && Number(entry.crossEdges) === crossEdges && entry.arm === 'bridge');
    if (plans.A.lower !== Number(baseline.fractionalLower) || plans.A.upper !== Number(baseline.fractionalUpper)) {
      throw new Error('A split does not reproduce E007');
    }
  }

  const where = new URL('routes/' + graphKey(row) + '/', batch);
  await mkdir(where, { recursive: true });
  const description = {};
  for (const [demand, plan] of Object.entries(plans)) {
    const file = demand + '.i16.gz';
    const raw = Buffer.alloc(plan.trees.reduce((count, tree) => count + 2 * tree.length, 0));
    let offset = 0;
    for (const tree of plan.trees) {
      for (const state of tree) {
        raw.writeInt16LE(state, offset);
        offset += 2;
      }
    }
    const encoded = gzipSync(raw);
    await writeFile(new URL(file, where), encoded, { flag: 'wx' });
    description[demand] = { file, sha256: hash(encoded), lower: plan.lower, upper: plan.upper,
      count: plan.mixtureSize, fractionPerTree: 1 / plan.mixtureSize };
  }
  const routeMetadata = { topologyFamily: family, hotspots, bridgeNodes: graph.groups.bridge, serviceCycle: cycle.map(phase =>
    Array.from(phase)), trees: description, dimensions: [graph.n, 3, graph.n] };
  if (robust) {
    plans.robust = project(graph, routeMetadata, { A: plans.A.trees, B: plans.B.trees }, true).robust;
    routeMetadata.robust = plans.robust;
  }
  await json(where, 'routes.json', routeMetadata);
  return { graph, plans, hotspots, cycle };
}

async function reserve(root, row, retry, rerun) {
  const folder = new URL(row.experiment_id + '/' + row.run_id + '/', root);
  await mkdir(folder, { recursive: true });
  const attempts = (await readdir(folder)).filter(name => /^A\d+$/.test(name)).sort((a, b) => +a.slice(1) - +b.slice(1));
  if (!rerun) {
    for (const attempt of attempts) {
      try {
        const record = JSON.parse(await readFile(new URL(attempt + '/execution.json', folder), 'utf8'));
        if (record.exitCode === 0) return null;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    if (attempts.length && !retry) throw new Error(row.run_id + ' requires --retry or --rerun');
  }
  const suffix = 'A' + String(Number(attempts.at(-1)?.slice(1) ?? 0) + 1).padStart(2, '0');
  const where = new URL(suffix + '/', folder);
  await mkdir(where);
  return { where, executionId: row.run_id + '-' + suffix };
}

async function runOne(row, context, settings) {
  const reservation = await reserve(new URL(settings.root), row, settings.retry, settings.rerun);
  if (!reservation) return 'skipped';
  const { where, executionId } = reservation;
  const batch = new URL(settings.batch);
  const reference = new URL('routes/' + graphKey(row) + '/routes.json', batch);
  const { graph, plans, hotspots, cycle, packetCache, reads } = context;
  const cacheKey = [row.timeline, row.profile, row.end_step_exclusive, row.demand_switch_step,
    ...arrivalFields.map(field => row[field])].join('/');
  if (!packetCache.has(cacheKey)) {
    const packets = arrivals(graph, hotspots, row);
    const arrivalSha256 = createHash('sha256').update(Buffer.from(packets.sources.buffer))
      .update(Buffer.from(packets.destinations.buffer)).digest('hex');
    packetCache.set(cacheKey, { packets, arrivalSha256 });
  }
  const { packets, arrivalSha256 } = packetCache.get(cacheKey);
  const start = {
    executionId, startedAt: new Date().toISOString(), command: settings.command, node: process.version,
    snapshot: settings.snapshot, manifestSha256: settings.manifestSha256, assignmentSha256: settings.assignmentSha256,
    routeMetadata: fileURLToPath(reference), routeMetadataSha256: hash(await readFile(reference)),
    arrivalSha256, packetStride: packets.maxRate, deviations: [], config: row,
  };
  await json(where, 'started.json', start);
  const outputs = {};
  try {
    const rate = Number(row.rate);
    const calibration = row.experiment_id === 'E008';
    const warmup = calibration ? 750 : 1950;
    const steps = Number(row.end_step_exclusive);
    const trace = createTrace(steps, warmup, rate);
    const routes = packetRoutes(row, packets, plans, graph, hotspots);
    const result = simulate(graph, packets, routes ? [] : reads, {
      rate, budget: routes ? 0 : graph.n, warmup, block: (steps - warmup) / 3,
      serviceCycle: cycle, packetRoutes: routes, normalizeQueueByService: !routes, trace,
    });
    const metrics = { ...trace.summarize(), finalQueue: trace.queue.at(-1), finalBridgeQueue: trace.bridge.at(-1),
      totalDelivered: trace.delivered.reduce((total, count) => total + count, 0) };
    if (routes?.events) metrics.policyEvents = routes.events;
    if (calibration) {
      Object.assign(metrics, { congested: result.congested, blockMeans: result.totals, rises: result.rises });
    } else {
      metrics.sustained = Object.fromEntries([200, 600].map(size =>
        [size, sustained(blockMeans(trace.queue, warmup, steps, size), size, rate)]));
    }
    const lines = ['step,total_queue,bridge_queue,delivered'];
    for (let step = 0; step < steps; step++) {
      lines.push([step, trace.queue[step], trace.bridge[step], trace.delivered[step]].join(','));
    }
    const buffer = gzipSync(lines.join('\n') + '\n');
    await writeFile(new URL('queues.csv.gz', where), buffer, { flag: 'wx' });
    outputs['queues.csv.gz'] = hash(buffer);
    await json(where, 'metrics.json', metrics);
    outputs['metrics.json'] = hash(await readFile(new URL('metrics.json', where)));
    await json(where, 'execution.json', { ...start, endedAt: new Date().toISOString(), exitCode: 0, outputs });
    return 'completed';
  } catch (error) {
    await json(where, 'execution.json', { ...start, endedAt: new Date().toISOString(), exitCode: 1, outputs,
      error: error.stack });
    throw error;
  }
}

async function work(settings) {
  const { rows } = settings;
  const context = await prepareGraph(rows, new URL(settings.batch));
  context.packetCache = new Map();
  const { graph } = context;
  const stepCount = Math.max(...rows.map(row => Number(row.end_step_exclusive)));
  context.reads = schedule(graph, graph.n, 'uniform', Number(rows[0].topology_seed) + 513 * graph.n, stepCount);
  const counts = { completed: 0, skipped: 0, failed: 0 };
  for (const row of rows) {
    try {
      counts[await runOne(row, context, settings)]++;
    } catch (error) {
      counts.failed++;
      parentPort.postMessage({ error: row.run_id + ': ' + error.message });
    }
    if ((counts.completed + counts.skipped + counts.failed) % 10 === 0) {
      parentPort.postMessage({ progress: graphKey(row), ...counts });
    }
  }
  parentPort.postMessage({ done: graphKey(rows[0]), ...counts });
}

async function main() {
  const args = process.argv.slice(2);
  const selector = new Map([['--headroom', 'E011'], ['--ring-robust', 'E012'], ['--profiles', 'E013'],
    ['--early-warning', 'E015']]);
  const selected = selector.get(args[0]);
  if (selected) args.shift();
  const retry = args.length === 1 && args[0] === '--retry';
  const rerun = args.length === 2 && args[0] === '--rerun' && /^E(?:008|009|010|011|012|013|015)-R\d{4}$/.test(args[1]);
  if (args.length && !retry && !rerun) {
    throw new Error('Usage: node demand-shift.mjs [--headroom | --ring-robust | --profiles | --early-warning] [--retry | --rerun RUN_ID]');
  }
  const manifestFile = selected ? 'experiments/planned-runs-' + selected + '.csv' : 'experiments/planned-runs.csv';
  const manifest = await readCsv(manifestFile);
  const runCounts = { E011: 1440, E012: 2160, E013: 1920, E015: 720 };
  const counts = selected ? { [selected]: runCounts[selected] } : { E008: 440, E009: 160, E010: 80 };
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  if (new Set(manifest.map(row => row.run_id)).size !== total || manifest.length !== total ||
    Object.entries(counts).some(([key, count]) => manifest.filter(row => row.experiment_id === key).length !== count)) {
    throw new Error('The manifest has the wrong number of unique planned runs');
  }
  const graphSeeds = new Map();
  const routeSeeds = new Map();
  for (const row of manifest) {
    const signature = JSON.stringify(arrivalFields.map(field => row[field]));
    const stream = selected ? row.topology_seed + '/' + row.route_replicate : row.topology_seed;
    if (!graphSeeds.has(stream)) graphSeeds.set(stream, signature);
    if (graphSeeds.get(stream) !== signature) throw new Error('Arrival pairing varies within a planned stream');
    if (row.route_replicate) {
      const key = replicateKey(row);
      if (!routeSeeds.has(key)) routeSeeds.set(key, row.route_seed);
      if (routeSeeds.get(key) !== row.route_seed) throw new Error('Static route seed mismatch');
    }
    if (row.protocol_version !== '1.0' || row.capacity_arm !== 'bridge' || row.cross_share_pct !== '90') {
      throw new Error('Unsupported manifest protocol in ' + row.run_id);
    }
  }
  const rows = rerun ? manifest.filter(row => row.run_id === args[1]) : manifest;
  if (!rows.length) throw new Error('Unknown run ID');
  const batch = new URL('batches/' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid + '/', output);
  const snapshot = new URL('source/', batch);
  await mkdir(snapshot, { recursive: true });
  const files = {};
  const protocolFiles = {
    E011: ['experiments/E011-headroom.md', 'experiments/plan-headroom.mjs'],
    E012: ['experiments/E012-ring-robust.md', 'experiments/plan-ring-robust.mjs'],
    E013: ['experiments/E013-demand-profiles.md'],
    E015: ['experiments/E015-early-warning.md', 'experiments/plan-early-warning.mjs'],
  };
  const inputs = selected ? protocolFiles[selected]
    : ['experiments/E008-E010-demand-shift.md', 'results/capacity-assignments.csv', 'results/path-capacity-bounds.csv'];
  for (const name of [...required, manifestFile, ...inputs]) {
    const to = new URL(name, snapshot);
    await mkdir(new URL('./', to), { recursive: true });
    await copyFile(new URL(name, source), to);
    files[name] = hash(await readFile(to));
  }
  const snapshotSha256 = hash(JSON.stringify(files));
  const command = [process.execPath, ...process.argv.slice(1)];
  await json(batch, 'batch.json', { planned: rows.length, command, node: process.version, snapshotSha256, files });
  const tasks = Array.from(Map.groupBy(rows, graphKey).values());
  console.log(JSON.stringify({ started: fileURLToPath(batch), planned: rows.length }));
  let completed = 0;
  let skipped = 0;
  let failed = 0;
  await Promise.all(Array.from({ length: Math.min(4, tasks.length) }, async () => {
    while (tasks.length) {
      const group = tasks.shift();
      try {
        await new Promise((resolve, reject) => {
          const worker = new Worker(new URL('demand-shift.mjs', snapshot), { workerData: {
            rows: group, batch: batch.href, root: output.href, retry, rerun, command,
            snapshot: { path: fileURLToPath(snapshot), sha256: snapshotSha256 },
            manifestSha256: files[manifestFile],
            assignmentSha256: files['results/capacity-assignments.csv'],
          } });
          worker.on('message', message => {
            console.log(JSON.stringify(message));
            if (message.done) {
              completed += message.completed;
              skipped += message.skipped;
              failed += message.failed;
            }
          });
          worker.once('error', reject);
          worker.once('exit', code => code ? reject(new Error('Worker exited ' + code)) : resolve());
        });
      } catch (error) {
        console.error(graphKey(group[0]), error);
        failed += group.length;
      }
    }
  }));
  await json(batch, 'batch-result.json', { completed, skipped, failed, endedAt: new Date().toISOString() });
  console.log(JSON.stringify({ completed, skipped, failed }));
  if (failed || completed + skipped !== rows.length) process.exitCode = 1;
}

if (!isMainThread) await work(workerData);
else if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();

