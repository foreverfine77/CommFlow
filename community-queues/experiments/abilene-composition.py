import json
import runpy
from itertools import combinations
from pathlib import Path

import numpy as np


BASE = Path(__file__).resolve().parent


def main():
    data = runpy.run_path(str(BASE / "replay-abilene.py"))
    for source in ("ARCHIVE", "TOPOLOGY"):
        if data["digest"](data[source]) != data[source + "_SHA"]:
            raise ValueError(f"Unexpected {source} checksum")
    nodes, links, pairs = data["network"]()
    times, matrices = data["matrices"](pairs)
    capacity = np.array([link[2] for link in links])
    start_day = int(times[0] // 1440 * 1440)
    cutoff = start_day + 28 * 1440
    train = matrices[times < cutoff]
    plan, _, _ = data["fit"](data["paths"](nodes, links, pairs),
                             data["normalize"](train.mean(axis=0, keepdims=True)), capacity)
    valid = (np.diff(times) == 5) & (times[:-1] >= cutoff)
    before, after = matrices[:-1][valid], matrices[1:][valid]
    dates = times[1:][valid]
    a, b = before.sum(axis=1), after.sum(axis=1)
    positive = (a > 0) & (b > 0)
    a, b, before, after, dates = a[positive], b[positive], before[positive], after[positive], dates[positive]
    p, q = before / a[:, None], after / b[:, None]
    utilization = lambda mix: (mix @ plan / capacity).max(axis=1)
    up, uq = utilization(p), utilization(q)
    scale = (b - a) * (up + uq) / 2
    composition = (a + b) * (uq - up) / 2
    change = b * uq - a * up
    if not np.allclose(scale + composition, change, atol=1e-12):
        raise ValueError("Shapley decomposition failed to recover the change")

    # Hold the preceding source mix within each destination fixed, then substitute the new destination shares.
    destination_only = p.copy()
    for dest in nodes:
        mask = np.array([target == dest for _, target in pairs])
        old = p[:, mask].sum(axis=1)
        new = q[:, mask].sum(axis=1)
        baseline = np.divide(p[:, mask], old[:, None], out=np.full_like(p[:, mask], 1 / mask.sum()),
                             where=old[:, None] > 0)
        destination_only[:, mask] = baseline * new[:, None]
    destination_effect = (a + b) * (utilization(destination_only) - up) / 2
    weeks = (dates - start_day) // (7 * 1440)
    rel = abs(b / a - 1)
    rng = np.random.default_rng(1204)
    output = {}
    for key, mask in [("all", np.ones(len(a), dtype=bool)), ("within1Percent", rel <= 0.01),
                      ("within0.5Percent", rel <= 0.005), ("within0.1Percent", rel <= 0.001)]:
        magnitudes = np.array([abs(scale), abs(composition)])
        totals = magnitudes[:, mask].sum(axis=1)
        by_week = np.stack([magnitudes[:, mask & (weeks == week)].sum(axis=1) for week in np.unique(weeks[mask])])
        sampled = rng.choice(len(by_week), (2000, len(by_week)), replace=True)
        sums = by_week[sampled].sum(axis=1)
        shares = sums[:, 1] / sums.sum(axis=1)
        output[key] = dict(n=int(mask.sum()), weeks=len(by_week), compositionShare=float(totals[1] / totals.sum()),
                           compositionShare95=np.quantile(shares, [0.025, 0.975]).tolist(),
                           compositionDominates=float(np.mean(abs(composition[mask]) > abs(scale[mask]))),
                           absCompositionMedian=float(np.median(abs(composition[mask]))),
                           absCompositionP95=float(np.quantile(abs(composition[mask]), 0.95)),
                           absDestinationOnlyMedian=float(np.median(abs(destination_effect[mask]))),
                           absDestinationOnlyP95=float(np.quantile(abs(destination_effect[mask]), 0.95)),
                           absTotalChangeP95=float(np.quantile(abs(change[mask]), 0.95)),
                           oldMLUMedian=float(np.median(a[mask] * up[mask])),
                           oldMLUMax=float(np.max(a[mask] * up[mask])))
    sample = before[rel <= 0.01]
    offered = sample @ plan / capacity
    native = offered.max(axis=1)
    origins = np.column_stack([sample[:, [source == node for source, _ in pairs]].sum(axis=1) for node in nodes])
    plan_by_pair = dict(zip(pairs, plan))
    injected = {fraction: [] for fraction in (0.05, 0.10, 0.20)}
    for hot in combinations(nodes, 2):
        shift = np.stack([np.mean([plan_by_pair[node, dest] for dest in hot if dest != node], axis=0)
                          for node in nodes])
        new_routes = origins @ shift / capacity
        for fraction, values in injected.items():
            values.append(((1 - fraction) * offered + fraction * new_routes).max(axis=1))
    intervention = {}
    for fraction, values in injected.items():
        final = np.stack(values)
        normalized = final * 0.90 / native
        intervention[str(fraction)] = {"baseWindows": len(sample), "destinationPairs": len(values),
            "nativeCrossingRate": float(np.mean(final > 1)), "normalizedCrossingRate": float(np.mean(normalized > 1)),
            "changeAt90P05P50P95": np.quantile(normalized - 0.90, [0.05, 0.5, 0.95]).tolist()}
    result = {"trainingMatrices": len(train), "leaveOutMatrices": int((times >= cutoff).sum()),
              "constantTotalShiftInjection": intervention,
              "groups": output, "archiveSha256": data["ARCHIVE_SHA"], "topologySha256": data["TOPOLOGY_SHA"]}
    folder = BASE / "follow-up-results"
    folder.mkdir(exist_ok=True)
    (folder / "abilene-composition.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
