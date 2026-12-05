export function simulateBackpressure(graph, packets, { steps, rate, serviceCycle, trace, hopBias = 0 }) {
  if (!Number.isFinite(hopBias) || hopBias < 0) throw new Error('Invalid shortest-path bias');
  const { n, nodes, neighbors, distances } = graph;
  const { sources, destinations, maxRate } = packets;
  const queues = new Int32Array(n * n);
  const heads = new Int32Array(n * n).fill(-1);
  const tails = new Int32Array(n * n);
  const next = new Int32Array(sources.length);
  const active = nodes.map(() => new Set());
  const totals = new Int32Array(n);
  const capacity = Math.max(...serviceCycle.map(phase => phase.reduce((a, b) => a + b, 0)));
  const scheduled = new Int32Array(capacity);
  const targets = new Int32Array(capacity);
  const reserved = new Int32Array(n);
  const enqueue = (node, packet) => {
    const destination = destinations[packet];
    const key = node * n + destination;
    if (queues[key]++ === 0) {
      active[node].add(destination);
      heads[key] = packet;
    } else {
      next[tails[key]] = packet;
    }
    tails[key] = packet;
    next[packet] = -1;
    totals[node]++;
  };
  let delivered = 0;
  let forwarded = 0;
  for (let t = 0; t < steps; t++) {
    for (let p = t * maxRate; p < t * maxRate + rate; p++) enqueue(sources[p], p);
    const service = serviceCycle[t % serviceCycle.length];
    let count = 0;
    for (const node of nodes) {
      if (!service[node] || !totals[node]) continue;
      const base = node * n;
      const start = count;
      for (let slot = 0; slot < service[node]; slot++) {
        let bestWeight = 0;
        let bestDestination = -1;
        let bestNeighbor = -1;
        let bestDistance = Infinity;
        for (const d of active[node]) {
          const length = queues[base + d];
          if (reserved[d] === length) continue;
          const dist = distances[d];
          for (const neighbor of neighbors[node]) {
            const weight = length - queues[neighbor * n + d] + hopBias * (dist[node] - dist[neighbor]);
            if (weight > bestWeight || (weight > 0 && weight === bestWeight &&
                (dist[neighbor] < bestDistance || (dist[neighbor] === bestDistance &&
                  (d < bestDestination || (d === bestDestination && neighbor < bestNeighbor)))))) {
              bestWeight = weight;
              bestDestination = d;
              bestNeighbor = neighbor;
              bestDistance = dist[neighbor];
            }
          }
        }
        if (bestDestination < 0) break;
        reserved[bestDestination]++;
        scheduled[count] = base + bestDestination;
        targets[count++] = bestNeighbor;
      }
      for (let i = start; i < count; i++) reserved[scheduled[i] % n] = 0;
    }
    for (let i = 0; i < count; i++) {
      const key = scheduled[i];
      const source = Math.floor(key / n);
      const packet = heads[key];
      heads[key] = next[packet];
      if (--queues[key] === 0) active[source].delete(key % n);
      totals[source]--;
      scheduled[i] = packet;
    }
    const previous = delivered;
    forwarded += count;
    for (let i = 0; i < count; i++) {
      const packet = scheduled[i];
      const target = targets[i];
      if (target === destinations[packet]) {
        delivered++;
        const born = Math.floor(packet / maxRate);
        trace.recordDelivery(born, t - born + 1);
      } else {
        enqueue(target, packet);
      }
    }
    trace.recordStep(t, (t + 1) * rate - delivered,
      graph.groups.bridge.reduce((sum, node) => sum + totals[node], 0), delivered - previous);
  }
  if (totals.reduce((a, b) => a + b, 0) + delivered !== steps * rate) {
    throw new Error('Backpressure packet conservation violated');
  }
  return { forwarded };
}
