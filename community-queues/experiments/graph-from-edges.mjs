export function graphFrom(n, count, edges) {
  const nodes = Array.from({ length: n }, (_, i) => i);
  const size = n / count;
  const side = node => Math.floor(node / size);
  const neighbors = nodes.map(() => []);
  for (const [a, b] of edges) {
    neighbors[a].push(b);
    neighbors[b].push(a);
  }
  const distances = nodes.map(source => {
    const distance = new Int16Array(n).fill(-1);
    distance[source] = 0;
    const queue = [source];
    for (let i = 0; i < queue.length; i++) {
      const node = queue[i];
      for (const next of neighbors[node]) {
        if (distance[next] >= 0) continue;
        distance[next] = distance[node] + 1;
        queue.push(next);
      }
    }
    return distance;
  });
  if (distances[0].includes(-1)) return null;
  const bridge = nodes.map(a => neighbors[a].filter(b => side(a) !== side(b)).length);
  const boundary = nodes.filter(node => bridge[node]);
  const groups = { bridge: boundary };
  return { n, count, size, nodes, neighbors, distances, side, bridge, groups,
    groupsByNode: nodes.map(node => bridge[node] ? ['bridge'] : []),
    edges: edges.length, cross: edges.filter(([a, b]) => side(a) !== side(b)).length };
}
