import { readFile, writeFile } from 'node:fs/promises';

const name = new URL('./planned-runs-E015.csv', import.meta.url);
const header = (await readFile(new URL('./planned-runs-E013.csv', import.meta.url), 'utf8')).split(/\r?\n/, 1)[0];
const rows = [header + ',topology_family'];
for (let index = 1; index <= 12; index++) {
  const seed = 7000 + 139 * index;
  const family = index % 2 ? 'ring' : 'preferential';
  for (const edges of [12, 80]) {
    for (const rate of [14, 16, 17]) {
      for (const replicate of [1, 2]) {
        const base = 30000000 + seed * 100 + replicate;
        for (const profile of ['steady', 'mild', 'strong', 'ramp', 'pulse']) {
          const id = 'E015-R' + String(rows.length).padStart(4, '0');
          rows.push(['E015', id, '1.0', 'planned', seed, edges, 90, rate, 'bridge', 'A-B', 'static_A', replicate,
            5000000 + base, base, 2000000 + base, 3000000 + base, 6000000 + seed, 4000000 + base, 7000000 + base,
            1950, '', 5550, profile, family].join(','));
        }
      }
    }
  }
}
const manifest = rows.join('\n') + '\n';
try {
  await writeFile(name, manifest, { flag: 'wx' });
} catch (error) {
  if (error.code !== 'EEXIST' || await readFile(name, 'utf8') !== manifest) throw error;
}
console.log('E015 planned configurations: ' + (rows.length - 1));

