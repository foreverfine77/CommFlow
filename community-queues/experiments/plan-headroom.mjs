import { readFile, writeFile } from 'node:fs/promises';

const name = new URL('./planned-runs-E011.csv', import.meta.url);
const header = (await readFile(new URL('./planned-runs.csv', import.meta.url), 'utf8')).split(/\r?\n/, 1)[0];
const lines = [header];
for (let index = 1; index <= 12; index++) {
  const seed = 1000 + 101 * index;
  for (const edges of [12, 80]) {
    for (const rate of [13, 14, 15, 16, 17]) {
      for (const replicate of [1, 2, 3]) {
        const base = 1000000 + seed * 100 + replicate;
        for (const delay of [null, 0, 200, 600]) {
          const id = 'E011-R' + String(lines.length).padStart(4, '0');
          lines.push(['E011', id, '1.0', 'planned', seed, edges, 90, rate, 'bridge', 'A-B',
            delay === null ? 'static_A' : 'switch_to_B', replicate, 5000000 + base, base,
            2000000 + base, 3000000 + base, 6000000 + seed, 4000000 + base, 7000000 + base,
            1950, delay === null ? '' : 1950 + delay, 5550].join(','));
        }
      }
    }
  }
}
const manifest = lines.join('\n') + '\n';
try {
  await writeFile(name, manifest, { flag: 'wx' });
} catch (error) {
  if (error.code !== 'EEXIST' || await readFile(name, 'utf8') !== manifest) throw error;
}
console.log('E011 planned configurations: ' + (lines.length - 1));

