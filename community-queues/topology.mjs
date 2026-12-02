export function random(seed) {
  let state = seed >>> 0;
  return bound => {
    state = (state + 0x6d2b79f5) | 0;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return Math.floor(((x ^ (x >>> 14)) >>> 0) * (bound / 4294967296));
  };
}

export function shuffle(values, draw) {
  const order = Array.from(values);
  for (let i = order.length - 1; i > 0; i--) {
    const j = draw(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

export function topology(seed, crossEdges, family = 'preferential') {
  const size = 100;
  const n = 2 * size;
  const edgeCount = 680;
  const nodes = Array.from({ length: n }, (_, i) => i);
  const edges = nodes.map(() => new Set());
  const add = (a, b) => { edges[a].add(b); edges[b].add(a); };
  const draw = random(seed);
  const sides = [nodes.slice(0, size), nodes.slice(size)];
  if (family !== 'preferential' && family !== 'ring') throw new Error('Unknown topology family: ' + family);
  for (const side of sides) {
    if (family === 'ring') {
      for (let i = 0; i < size; i++) {
        add(side[i], side[(i + 1) % size]);
        add(side[i], side[(i + 2) % size]);
      }
      continue;
    }
    const preferential = [];
    for (let i = 0; i < 3; i++) {
      add(side[i], side[(i + 1) % 3]);
      preferential.push(side[i], side[i]);
    }
    for (const node of side.slice(3)) {
      while (edges[node].size < 2) {
        const neighbor = preferential[draw(preferential.length)];
        if (edges[node].has(neighbor)) continue;
        add(node, neighbor);
        preferential.push(neighbor);
      }
      preferential.push(node, node);
    }
  }
  const left = shuffle(sides[0], draw).slice(0, 12);
  const right = shuffle(sides[1], draw).slice(0, 12);
  for (let i = 0; i < left.length; i++) add(left[i], right[i]);
  const possibleCross = shuffle(left.flatMap(a => right.filter(b => !edges[a].has(b)).map(b => [a, b])), draw);
  for (const [a, b] of possibleCross.slice(0, crossEdges - left.length)) add(a, b);
  for (const side of sides) {
    const extras = (edgeCount - crossEdges) / 2 - (family === 'ring' ? 2 * size : 197);
    for (let i = 0; i < extras;) {
      const a = side[draw(size)];
      const b = side[draw(size)];
      if (a === b || edges[a].has(b)) continue;
      add(a, b);
      i++;
    }
  }
  const neighbors = edges.map(set => [...set]);
  const degree = neighbors.map(list => list.length);
  const bridge = nodes.map(a => neighbors[a].filter(b => (a < size) !== (b < size)).length);
  const betweenness = new Float64Array(n);
  const distances = [];
  for (const source of nodes) {
    const distance = new Int16Array(n).fill(-1);
    const paths = new Float64Array(n);
    const dependence = new Float64Array(n);
    const predecessors = nodes.map(() => []);
    const queue = [source];
    distance[source] = 0;
    paths[source] = 1;
    for (let i = 0; i < queue.length; i++) {
      const a = queue[i];
      for (const b of neighbors[a]) {
        if (distance[b] === -1) {
          distance[b] = distance[a] + 1;
          queue.push(b);
        }
        if (distance[b] === distance[a] + 1) {
          paths[b] += paths[a];
          predecessors[b].push(a);
        }
      }
    }
    for (let i = queue.length - 1; i > 0; i--) {
      const b = queue[i];
      for (const a of predecessors[b]) dependence[a] += paths[a] * (1 + dependence[b]) / paths[b];
      betweenness[b] += dependence[b] / 2;
    }
    if (queue.length !== n) throw new Error('Disconnected graph');
    distances.push(distance);
  }
  if (degree.reduce((sum, value) => sum + value, 0) !== 2 * edgeCount ||
      bridge.reduce((sum, value) => sum + value, 0) !== 2 * crossEdges) throw new Error('Incorrect edge counts');
  const order = shuffle(nodes, random(seed + 451));
  const top = metric => [...order].sort((a, b) => metric[b] - metric[a]).slice(0, 24);
  const groups = { degree: top(degree), betweenness: top(betweenness), bridge: top(bridge), placebo: order.slice(0, 24) };
  const groupsByNode = nodes.map(node => Object.keys(groups).filter(group => groups[group].includes(node)));
  return { seed, crossEdges, n, size, nodes, neighbors, degree, bridge, betweenness, distances, order, groups, groupsByNode };
}
