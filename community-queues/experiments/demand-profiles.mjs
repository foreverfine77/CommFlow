import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const levels = {
  steady: [[0, 0]],
  mild: [[0, 25]],
  strong: [[0, 50]],
  ramp: [[0, 10], [150, 20], [300, 30], [450, 40], [600, 50]],
  pulse: [[0, 50], [400, 0]],
};

export function hotspotPercent(profile, offset) {
  if (offset < 0) return 0;
  const schedule = levels[profile];
  if (!schedule) throw new Error('Unknown demand profile: ' + profile);
  return schedule.findLast(([start]) => start <= offset)[1];
}

export function profileExposure(profile) {
  const trajectory = Array.from({ length: 3600 }, (_, i) => hotspotPercent(profile, i));
  let rolling = trajectory.slice(0, 600).reduce((a, b) => a + b, 0);
  let peak600 = rolling;
  let minimum600 = rolling;
  for (let i = 600; i < trajectory.length; i++) {
    rolling += trajectory[i] - trajectory[i - 600];
    peak600 = Math.max(peak600, rolling);
    minimum600 = Math.min(minimum600, rolling);
  }
  return { peak: Math.max(...trajectory), minimum: Math.min(...trajectory),
    peak600: peak600 / 600, minimum600: minimum600 / 600 };
}

export function selectProfileRoutes(row, packets, graph, hotspots) {
  const stepCount = Number(row.end_step_exclusive);
  const rate = Number(row.rate);
  const switchAt = Number(row.demand_switch_step);
  const { size } = graph;
  const { sources, destinations, maxRate } = packets;
  const states = new Uint8Array(stepCount);
  const events = [];
  const focus = new Set(hotspots.flat());
  let state = 0;
  let cross = 0;
  let marked = 0;
  let above = 0;
  let below = 0;
  for (let step = 0; step < stepCount; step++) {
    let next = state;
    if (row.strategy === 'oracle_AB') {
      next = Number(hotspotPercent(row.profile, step - switchAt) > 0);
    } else if (step > 0 && step % 200 === 0) {
      const share = cross ? (marked / cross - 0.1) / 0.9 : null;
      above = share !== null && share >= 0.15 ? above + 1 : 0;
      below = share !== null && share <= 0.10 ? below + 1 : 0;
      if (step >= 800 && (state ? below >= 2 : above >= 2)) next = 1 - state;
      cross = 0;
      marked = 0;
    }
    if (next !== state) {
      events.push({ step, to: next ? 'B' : 'A' });
      state = next;
    }
    states[step] = state;
    if (row.strategy === 'online_AB') {
      const start = step * maxRate;
      for (let p = start; p < start + rate; p++) {
        if ((sources[p] < size) === (destinations[p] < size)) continue;
        cross++;
        if (focus.has(destinations[p])) marked++;
      }
    }
  }
  return { states, events };
}

async function plan() {
  const name = new URL('./planned-runs-E013.csv', import.meta.url);
  const header = (await readFile(new URL('./planned-runs.csv', import.meta.url), 'utf8')).split(/\r?\n/, 1)[0];
  const rows = [header + ',profile'];
  for (let index = 1; index <= 8; index++) {
    const seed = 5000 + 137 * index;
    for (const edges of [12, 80]) {
      for (const rate of [14, 16, 17]) {
        for (const replicate of [1, 2]) {
          const base = 20000000 + seed * 100 + replicate;
          for (const profile of Object.keys(levels)) {
            for (const strategy of ['static_A', 'robust_AB', 'oracle_AB', 'online_AB']) {
              const id = 'E013-R' + String(rows.length).padStart(4, '0');
              rows.push(['E013', id, '1.0', 'planned', seed, edges, 90, rate, 'bridge', 'A-B', strategy, replicate,
                5000000 + base, base, 2000000 + base, 3000000 + base, 6000000 + seed, 4000000 + base, 7000000 + base,
                1950, '', 5550, profile].join(','));
            }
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
  console.log('E013 planned configurations: ' + (rows.length - 1));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await plan();

