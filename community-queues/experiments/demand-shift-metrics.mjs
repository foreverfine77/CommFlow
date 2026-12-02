export const cutoff = rate => Math.max(0.02, 0.005 * rate);

export function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function blockMeans(queue, start, end, size) {
  if (start < 0 || end > queue.length || (end - start) % size) throw new Error('Invalid block window');
  const means = [];
  for (let step = start; step < end; step += size) means.push(mean(queue.slice(step, step + size)));
  return means;
}

export function sustained(blocks, size, rate) {
  const rises = blocks.slice(1).map((value, i) => (value - blocks[i]) / size);
  const index = rises.findIndex((rise, i) => rise > cutoff(rate) && rises[i + 1] > cutoff(rate));
  return {
    blockMeans: blocks, rises,
    onsetOffset: index < 0 ? null : index * size,
    detectionOffset: index < 0 ? null : (index + 3) * size,
    rightCensoredAt: index < 0 ? blocks.length * size : null,
  };
}

export function createTrace(steps, anchor, rate) {
  const queue = new Int32Array(steps);
  const bridge = new Int32Array(steps);
  const delivered = new Uint16Array(steps);
  const cohorts = Array.from({ length: 6 }, () => []);
  return {
    queue, bridge, delivered,
    recordStep(step, total, bridgeTotal, count) {
      queue[step] = total;
      bridge[step] = bridgeTotal;
      delivered[step] = count;
    },
    recordDelivery(born, delay) {
      const index = Math.floor((born - anchor) / 200);
      if (index >= 0 && index < cohorts.length && delay <= 600) cohorts[index].push(delay);
    },
    summarize() {
      const window = queue.slice(anchor, anchor + 1200);
      return {
        anchor,
        averageQueue: mean(window),
        peakQueue: Math.max(...window),
        cumulativeQueue: window.reduce((sum, value) => sum + value, 0),
        averageBridgeQueue: mean(bridge.slice(anchor, anchor + 1200)),
        throughput: mean(delivered.slice(anchor, anchor + 1200)),
        cohorts: cohorts.map((delays, i) => {
          delays.sort((a, b) => a - b);
          const middle = Math.floor(delays.length / 2);
          return {
            start: anchor + 200 * i, endExclusive: anchor + 200 * (i + 1),
            injected: 200 * rate, delivered: delays.length, completion: delays.length / (200 * rate),
            median: delays.length ? (delays[middle] + delays[Math.floor((delays.length - 1) / 2)]) / 2 : null,
            p95: delays.length ? delays[Math.ceil(0.95 * delays.length) - 1] : null,
          };
        }),
      };
    },
  };
}

