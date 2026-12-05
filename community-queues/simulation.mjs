import { random, shuffle } from './topology.mjs';

export function schedule(graph, budget, policy, seed, steps) {
  const { n, nodes, order, groups } = graph;
  const draw = random(seed);
  const reads = new Uint16Array(steps * budget);
  const used = new Int32Array(n).fill(-1);
  const oldest = shuffle(nodes, draw);
  const lastRead = new Int32Array(n).fill(-1);
  const priorities = groups[policy];
  let uniformCursor = 0;
  let priorityCursor = 0;
  for (let t = 0; t < steps; t++) {
    if (policy === 'oldest') {
      // Randomize ties without changing the precedence of older timestamps.
      const ties = nodes.map(() => draw(0x100000000));
      oldest.sort((a, b) => lastRead[a] - lastRead[b] || ties[a] - ties[b]);
    }
    for (let i = 0; i < budget; i++) {
      let node;
      do {
        if (policy === 'random') node = draw(n);
        else if (policy === 'oldest') node = oldest[i];
        else if (priorities && i < Math.floor(budget / 2)) node = priorities[priorityCursor++ % priorities.length];
        else node = order[uniformCursor++ % n];
      } while (used[node] === t);
      reads[t * budget + i] = node;
      used[node] = t;
      lastRead[node] = t;
    }
  }
  return reads;
}

export function traffic(graph, steps, maxRate, crossShare, seed) {
  const draw = random(seed);
  const { n, size } = graph;
  const sources = new Uint16Array(steps * maxRate);
  const destinations = new Uint16Array(sources.length);
  for (let i = 0; i < sources.length; i++) {
    const source = draw(n);
    const cross = draw(100) < crossShare;
    const side = Math.floor(source / size);
    const offset = draw(cross ? size : size - 1);
    sources[i] = source;
    destinations[i] = cross ? (1 - side) * size + offset : side * size + offset + Number(offset >= source % size);
  }
  return { sources, destinations, maxRate };
}

function enqueue(queued, head, tail, next, node, packet) {
  if (queued[node] === 0) head[node] = packet;
  else next[tail[node]] = packet;
  tail[node] = packet;
  next[packet] = -1;
  queued[node]++;
}

export function simulate(graph, packets, reads, {
  rate, budget, warmup, block, delayed, queueWeight = 0.6, diagnostics, serviceCycle, normalizeQueueByService = false,
  packetRoutes, trace,
}) {
  const { n, neighbors, distances, groups, groupsByNode } = graph;
  const totalSteps = warmup + 3 * block;
  const queued = new Int32Array(n);
  const head = new Int32Array(n).fill(-1);
  const tail = new Int32Array(n);
  const cached = new Int32Array(n);
  const previous = new Int32Array(n);
  const locked = new Uint8Array(n);
  for (const node of groups[delayed] ?? []) locked[node] = 1;
  const next = new Int32Array(packets.sources.length);
  const slack = new Uint8Array(next.length);
  const hops = new Uint16Array(next.length);
  const moving = new Int32Array(n);
  const targets = new Uint16Array(n);
  const blockSums = Array.from({ length: 3 }, () => new Float64Array(n));
  const sum = values => values.reduce((a, b) => a + b, 0);
  if (serviceCycle && (!serviceCycle.length || serviceCycle.some(row => row.length !== n ||
    sum(row) !== n || row.some(value => !Number.isInteger(value) || value < 0)))) {
    throw new Error('Each service phase must assign exactly one slot per node on average');
  }
  const serviceWeights = normalizeQueueByService && serviceCycle ? graph.nodes.map(node => {
    const average = serviceCycle.reduce((total, phase) => total + phase[node], 0) / serviceCycle.length;
    if (average === 0) throw new Error('Waiting estimate requires positive mean service at each node');
    return queueWeight / average;
  }) : null;
  const bridgeNodes = groups.bridge;
  let delivered = 0;
  let measuredDelivered = 0;
  let delaySum = 0;
  let detourSum = 0;
  let cohortSent = 0;
  let cohortDelivered = 0;
  let cohortElapsed = 0;
  let wrongTurns = 0;
  let forwarding = 0;
  let wrongCost = 0;

  for (let t = 0; t < totalSteps; t++) {
    const deliveredBefore = delivered;
    const measuring = t >= warmup;
    const service = serviceCycle?.[t % serviceCycle.length];
    const cohortEnd = warmup + 2 * block;
    const start = t * packets.maxRate;
    for (let p = start; p < start + rate; p++) {
      slack[p] = 2;
      enqueue(queued, head, tail, next, packets.sources[p], p);
    }
    if (measuring && t < cohortEnd) cohortSent += rate;
    for (let i = t * budget; i < (t + 1) * budget; i++) {
      const node = reads[i];
      cached[node] = locked[node] ? previous[node] : queued[node];
      previous[node] = queued[node];
    }
    if (measuring && diagnostics) diagnostics.recordStep(queued, service);
    let moved = 0;
    for (let node = 0; node < n; node++) {
      if (!queued[node]) continue;
      const quota = service ? Math.min(service[node], queued[node]) : 1;
      let packet = head[node];
      for (let sent = 0; sent < quota; sent++) {
        const dest = packets.destinations[packet];
        const distance = distances[dest];
        let chosen = -1;
        if (packetRoutes) {
          const tree = packetRoutes.trees[packetRoutes.planByPacket[packet]];
          const state = tree[dest * 3 * n + slack[packet] * n + node];
          chosen = state % n;
          const remaining = slack[packet] - (1 + distance[chosen] - distance[node]);
          if (!Number.isInteger(state) || state < 0 || !neighbors[node].includes(chosen) ||
              remaining < 0 || remaining !== Math.floor(state / n)) throw new Error('Invalid preassigned hop');
        } else {
          let bestScore = Infinity;
          let actualBest = Infinity;
          let chosenActual = 0;
          const list = neighbors[node];
          const offset = (packet + t) % list.length;
          for (let i = 0; i < list.length; i++) {
            const neighbor = list[(offset + i) % list.length];
            const excess = 1 + distance[neighbor] - distance[node];
            if (excess > slack[packet]) continue;
            const weight = serviceWeights ? serviceWeights[neighbor] : queueWeight;
            const score = excess + weight * (neighbor === dest ? 0 : cached[neighbor]);
            // All decisions see the same pre-service state. Actual scores only feed diagnostics.
            const actual = measuring ? excess + weight * (neighbor === dest ? 0 : queued[neighbor]) : 0;
            if (measuring && diagnostics?.replacements) diagnostics.recordCandidate(neighbor, score, actual);
            if (score < bestScore) {
              bestScore = score;
              chosen = neighbor;
              chosenActual = actual;
            }
            if (actual < actualBest) actualBest = actual;
          }
          if (chosen < 0) throw new Error('No eligible next hop');
          if (measuring) {
            forwarding++;
            const regret = chosenActual - actualBest;
            if (regret > 1e-9) wrongTurns++;
            wrongCost += regret;
            if (diagnostics) diagnostics.recordForwarding(node, chosen, chosenActual, actualBest);
          }
        }
        moving[moved] = packet;
        targets[moved++] = chosen;
        slack[packet] -= 1 + distance[chosen] - distance[node];
        hops[packet]++;
        packet = next[packet];
      }
      head[node] = packet;
    }
    // Preserve the same pre-service queue lengths for every routing decision.
    for (let node = 0; node < n; node++) {
      queued[node] -= service ? Math.min(service[node], queued[node]) : Number(queued[node] > 0);
    }
    for (let i = 0; i < moved; i++) {
      const node = targets[i];
      const packet = moving[i];
      const dest = packets.destinations[packet];
      if (node !== dest) {
        enqueue(queued, head, tail, next, node, packet);
        continue;
      }
      delivered++;
      const born = Math.floor(packet / packets.maxRate);
      if (trace) trace.recordDelivery(born, t - born + 1);
      if (born >= warmup && born < cohortEnd) {
        cohortDelivered++;
        cohortElapsed += t - born + 1;
      }
      if (measuring) {
        measuredDelivered++;
        delaySum += t - born + 1;
        const extra = hops[packet] - distances[dest][packets.sources[packet]];
        if (extra < 0 || extra > 2) throw new Error('Detour limit violated');
        detourSum += extra;
      }
    }
    if (trace) trace.recordStep(t, sum(queued), bridgeNodes.reduce((total, node) => total + queued[node], 0),
      delivered - deliveredBefore);
    trace?.recordNodeQueues?.(t, queued);
    if (measuring) {
      const row = blockSums[Math.floor((t - warmup) / block)];
      for (let node = 0; node < n; node++) row[node] += queued[node];
    }
  }

  const endQueue = sum(queued);
  if (endQueue + delivered !== totalSteps * rate) throw new Error('Packet conservation violated');
  const totals = blockSums.map(row => sum(row) / block);
  const rises = [totals[1] - totals[0], totals[2] - totals[1]].map(value => value / block);
  const growth = (rises[0] + rises[1]) / 2;
  const cutoff = Math.max(0.02, 0.005 * rate);
  const growthRank = graph.nodes.map(node => ({ node, rise: (blockSums[1][node] - blockSums[0][node]) / block ** 2 }))
    .sort((a, b) => b.rise - a.rise);
  const top = growthRank.filter(item => item.rise > 0).slice(0, 10).map(({ node, rise }) => ({ node, rise, groups: groupsByNode[node] }));
  const backlogByGroup = Object.fromEntries(Object.entries(groups).map(([key, nodes]) =>
    [key, nodes.reduce((total, node) => total + blockSums[2][node], 0) / block]));
  return {
    congested: rises.every(rise => rise > cutoff), growth, rises, totals, top, backlogByGroup,
    throughput: measuredDelivered / (3 * block),
    delay: measuredDelivered ? delaySum / measuredDelivered : null,
    extraHops: measuredDelivered ? detourSum / measuredDelivered : null,
    cohortCompletion: cohortDelivered / cohortSent,
    cohortDelay: cohortDelivered ? cohortElapsed / cohortDelivered : null,
    misrouteFraction: forwarding ? wrongTurns / forwarding : 0,
    localCostGap: forwarding ? wrongCost / forwarding : 0,
  };
}
