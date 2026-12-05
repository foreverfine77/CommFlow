import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

const archive = new URL('./runs/analysis/E015-2026-12-02T09-32-39-732Z-40008/', import.meta.url);
const originalNames = ['queue', 'headroom', 'combined'];
const featureNames = ['totalQueuePrevious', 'bridgeQueuePrevious', 'queueChange100', 'bridgeChange100',
  'estimatedUtilization100', 'estimatedUtilization200', 'destinationKL100', 'destinationKL200',
  'truePastUtilization100', 'truePastUtilization200', 'trueCurrentUtilization'];
const csv = values => values.map(value => value ?? '').join(',') + '\n';

function score(values, model) {
  if (!model.coefficients) return values[model.indices[0]];
  return model.indices.reduce((sum, index, j) => sum +
    model.coefficients[j + 1] * ((values[index] - model.average[j]) / model.scale[j]), model.coefficients[0]);
}

function alarm(epochs, column, threshold, onset) {
  const alert = epochs.find(epoch => epoch.scores[column] > threshold)?.t ?? null;
  const lead = onset === null || alert === null ? null : onset - alert;
  const status = alert === null ? 'none' : onset === null ? 'false' : lead > 600 ? 'early' : lead <= 0 ? 'late' : 'hit';
  return { alert, lead, status };
}

function* traces(records) {
  yield 'id,step,totalQueue,bridgeQueue,delivered\n';
  for (const { review: { id, trace, bridgeTrace }, rate } of records) {
    let lines = '';
    for (let t = 0; t < trace.length; t++) {
      lines += csv([id, t, trace[t], bridgeTrace[t], (trace[t - 1] ?? 0) + rate - trace[t]]);
    }
    yield lines;
  }
}

export async function exportWarningReview(records, supplementary, output) {
  const [frozen, archivedAlerts, originalStatistics] = await Promise.all([
    readFile(new URL('frozen-calibration.json', archive), 'utf8').then(JSON.parse),
    readFile(new URL('alerts.csv', archive), 'utf8'),
    readFile(new URL('statistics.json', archive), 'utf8').then(JSON.parse),
  ]);
  const expected = new Map(archivedAlerts.trim().split(/\r?\n/).slice(1).map(line => {
    const [id, , , , , , block, onset, model, alert, lead, status] = line.split(',');
    return [[id, block, model].join('/'), csv([onset, alert, lead, status])];
  }));
  const runs = [csv(['id', 'seed', 'family', 'profile', 'rate', 'edges', 'replicate', 'demandChangeStep',
    'endStepExclusive', 'case200', 'onset200', 'detected200', 'case600', 'onset600', 'detected600',
    'kendallPermutationP', 'peakTrueUtilization', 'minimumTrueCapacityMarginAtScoringEpochs', 'area1200AfterChange'])];
  const epochs = [];
  const alarms = [csv(['id', 'block', 'method', 'mode', 'threshold', 'onset', 'alert', 'lead', 'status',
    'maximumScore'])];
  const groups = frozen.fitted.map(({ size, models, levels }, index) => {
    const added = supplementary.find(row => row.size === size).methods;
    const original = originalStatistics.results[index].models;
    return { size, models: [
      ...originalNames.map((name, i) => ({ name, model: models[name], threshold: levels[i],
        matched: original[name].matchedTestThreshold })),
      ...Object.entries(added).filter(([name]) => !originalNames.includes(name))
        .map(([name, values]) => ({ name, ...values })),
    ] };
  });
  epochs.push(csv(['id', 'step', ...featureNames, 'future1200Area', 'labelNext600Block200', 'labelNext600Block600',
    ...groups.flatMap(({ size, models }) => models.map(({ name }) => 'score_' + size + '_' + name))]));
  let validated = 0;
  for (const row of records) {
    const { review: { id, row: config, family, change, trace, sustained }, onset } = row;
    const area = new Float64Array(trace.length + 1);
    for (let i = 0; i < trace.length; i++) area[i + 1] = area[i] + trace[i];
    const label = (size, t) => Number(onset[size] !== null && onset[size] > t && onset[size] - t <= 600);
    const asStep = value => value === null ? null : change + value;
    runs.push(csv([id, row.seed, family, row.profile, row.rate, config.cross_edges, config.route_replicate, change, trace.length,
      Number(onset[200] !== null), onset[200], asStep(sustained[200].detectionOffset),
      Number(onset[600] !== null), onset[600], asStep(sustained[600].detectionOffset),
      row.trend, row.peakUtilization, Math.min(...row.epochs.map(epoch => Math.abs(1 - epoch.values[10]))),
      area[change + 1200] - area[change]]));
    const models = groups.flatMap(group => group.models);
    const scored = row.epochs.map(epoch => ({ ...epoch, scores: models.map(({ model }) => score(epoch.values, model)) }));
    for (const { t, values, scores } of scored) {
      epochs.push(csv([id, t, ...values, t + 1200 <= trace.length ? area[t + 1200] - area[t] : null,
        label(200, t), label(600, t), ...scores]));
    }
    let column = 0;
    for (const { size, models } of groups) {
      for (const { name, threshold, matched } of models) {
        for (const [mode, level] of [['development', threshold], ['testMatched', matched]]) {
          const result = alarm(scored, column, level, onset[size]);
          if (mode === 'development' && originalNames.includes(name)) {
            if (csv([onset[size], result.alert, result.lead, result.status]) !== expected.get([id, size, name].join('/'))) {
              throw new Error('Frozen alert replay mismatch: ' + [id, size, name].join('/'));
            }
            validated++;
          }
          alarms.push(csv([id, size, name, mode, level, onset[size], result.alert, result.lead, result.status,
            Math.max(...scored.map(epoch => epoch.scores[column]))]));
        }
        column++;
      }
    }
  }
  if (validated !== expected.size || records.length !== 720) throw new Error('Unexpected review export coverage');
  await mkdir(output, { recursive: true });
  await Promise.all([
    writeFile(join(output, 'e015-runs.csv'), runs.join('')),
    writeFile(join(output, 'e015-epoch-scores.csv'), epochs.join('')),
    writeFile(join(output, 'e015-alerts-all.csv'), alarms.join('')),
    pipeline(Readable.from(traces(records)), createGzip(), createWriteStream(join(output, 'e015-queue-traces.csv.gz'))),
  ]);
  console.log('Verified ' + validated + ' archived E015 alarm decisions');
}
