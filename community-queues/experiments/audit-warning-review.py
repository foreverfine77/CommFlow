import argparse
import csv
import json
import random
import statistics
from bisect import bisect_right
from collections import defaultdict
from pathlib import Path


METHODS = ("queue", "queueKl")


def load(folder):
    with (folder / "e015-runs.csv").open(encoding="utf-8", newline="") as file:
        runs = {row["id"]: row for row in csv.DictReader(file)}
    with (folder / "e015-epoch-scores.csv").open(encoding="utf-8", newline="") as file:
        scores = defaultdict(list)
        for row in csv.DictReader(file):
            scores[row["id"]].append((int(row["step"]), *(float(row[f"score_200_{name}"]) for name in METHODS)))
    groups = defaultdict(list)
    for run_id, row in runs.items():
        epochs = scores[run_id]
        prefix = [[], []]
        for _, *values in epochs:
            for method, value in enumerate(values):
                prefix[method].append(max(prefix[method][-1], value) if prefix[method] else value)
        onset = int(row["onset200"]) if row["onset200"] else None
        groups[row["seed"]].append((row, onset, [epoch[0] for epoch in epochs], prefix))
    return list(groups.values())


def evaluate(runs):
    controls = [prefix for _, onset, _, prefix in runs if onset is None]
    cases = [run for run in runs if run[1] is not None]
    thresholds = []
    hits = []
    for i in range(len(METHODS)):
        maxima = sorted((prefix[i][-1] for prefix in controls), reverse=True)
        threshold = maxima[int(0.05 * len(maxima))]
        thresholds.append(threshold)
        hits.append(sum(timely(steps, bisect_right(prefix[i], threshold), onset)
                        for _, onset, steps, prefix in cases))
    return (hits[1] - hits[0]) / len(cases), hits, thresholds, len(cases), len(controls)


def timely(steps, index, onset):
    return index < len(steps) and 0 < onset - steps[index] <= 600


def auc_by_rate(runs):
    rows = [(int(row["rate"]), float(row["peakTrueUtilization"]), float(row["kendallPermutationP"]) <= 0.05)
            for row, _, _, _ in runs]
    positives = [row for row in rows if row[2]]
    negatives = [row for row in rows if not row[2]]
    counts = {True: [0, 0, 0], False: [0, 0, 0]}
    for event in positives:
        for control in negatives:
            group = counts[event[0] == control[0]]
            group[0] += 1
            for i in range(2):
                group[i + 1] += (event[i] > control[i]) + 0.5 * (event[i] == control[i])
    return {name: {"pairs": n, "injectionRateAuc": rate / n, "utilizationAuc": util / n}
            for name, (n, rate, util) in zip(("sameRate", "crossRate"), (counts[True], counts[False]))}


def timing_at_nominal_change(folder, runs):
    by_id = {row["id"]: row for row, _, _, _ in runs}
    events = [row for row in by_id.values() if row["case200"] == "1"]
    at_anchor = [row for row in events if row["onset200"] == row["demandChangeStep"]]
    with (folder / "e015-alerts-all.csv").open(encoding="utf-8", newline="") as file:
        hits = [row for row in csv.DictReader(file) if row["block"] == "200" and row["method"] == "queue"
                and row["mode"] == "development" and row["status"] == "hit"]
    before = [by_id[row["id"]] for row in hits if int(row["alert"]) < int(by_id[row["id"]]["demandChangeStep"])]
    return {"labelAtNominalChange": len(at_anchor), "steadyAmongLabelsAtNominalChange": sum(
        row["profile"] == "steady" for row in at_anchor), "queueHits": len(hits), "hitsBeforeNominalChange": len(before),
        "steadyAmongHitsBeforeNominalChange": sum(row["profile"] == "steady" for row in before),
        "casesWithActualShift": sum(row["profile"] != "steady" for row in events)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("e015_folder", type=Path)
    args = parser.parse_args()
    groups = load(args.e015_folder)
    runs = [row for group in groups for row in group]
    point, hits, thresholds, cases, controls = evaluate(runs)
    if len(runs) != 720 or hits != [247, 249]:
        raise ValueError(f"Unexpected matched-budget replay: {len(runs)} runs, {hits} hits")
    rng = random.Random(152015)
    draws = sorted(evaluate([row for group in rng.choices(groups, k=len(groups)) for row in group])[0]
                   for _ in range(2000))
    se = statistics.stdev(draws)
    oracle_hits = oracle_false = grid_ceiling = 0
    for row, onset, steps, _ in runs:
        nominal_change = int(row["demandChangeStep"])
        grid_ceiling += onset is not None and any(0 < onset - step <= 600 for step in steps)
        if row["profile"] == "steady":
            continue
        alarm = bisect_right(steps, nominal_change - 1)
        oracle_hits += onset is not None and timely(steps, alarm, onset)
        oracle_false += onset is None and alarm < len(steps)
    result = {
        "block": 200, "topologyClusters": len(groups), "cases": cases, "controls": controls,
        "retrospectivelyMatchedHits": dict(zip(METHODS, hits)),
        "retrospectivelyMatchedThresholds": dict(zip(METHODS, thresholds)),
        "difference": point, "bootstrap95": [draws[49], draws[1950]], "bootstrapReplicates": len(draws),
        "approximate80PercentPowerMinimumDifference": (2.201 + 0.842) * se,
        "knownChangeImmediateAlarm": {"hits": oracle_hits, "falseAlarms": oracle_false},
        "scoringGridCeilingWithKnownOnset": grid_ceiling,
        "kendallAucByPairType": auc_by_rate(runs),
        "timingAtNominalChange": timing_at_nominal_change(args.e015_folder, runs),
    }
    (args.e015_folder / "e015-review-audit.json").write_text(
        json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
