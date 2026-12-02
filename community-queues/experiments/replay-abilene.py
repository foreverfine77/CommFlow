from __future__ import annotations

import csv
import gzip
import hashlib
import json
import re
import sys
import tarfile
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import scipy
from scipy.optimize import linprog

BASE = Path(__file__).resolve().parent
ARCHIVE = BASE / "public-data" / "abilene-sndlib-native.tgz"
TOPOLOGY = BASE / "public-data" / "abilene-topology.txt"
ARCHIVE_SHA = "2f311130d77e40db88da1aa6db8055b6fce8d077bf4bae87398563e1b84e70ce"
TOPOLOGY_SHA = "cf951d6a6c007eb54f85518dc7b846ab15507d8b3216a26f4a4af4d465054db1"
STAMP = re.compile(r"-(\d{8}-\d{4})\.txt$")
FIELDS = re.compile(r"^\s*(\S+)\s+\(\s*(\S+)\s+(\S+)\s*\)\s+(.+)$", re.MULTILINE)


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def section(content, name):
    match = re.search(rf"^{name}\s*\(\s*\n(.*?)^\s*\)", content, re.MULTILINE | re.DOTALL)
    if not match:
        raise ValueError(f"Missing {name} section")
    return match.group(1)


def network():
    native = TOPOLOGY.read_text(encoding="utf-8")
    links = []
    for _, source, dest, details in FIELDS.findall(section(native, "LINKS")):
        capacity = float(details.split()[0])
        links.extend([(source, dest, capacity), (dest, source, capacity)])
    nodes = sorted({source for source, _, _ in links})
    pairs = [(source, dest) for source in nodes for dest in nodes if source != dest]
    if len(nodes) != 12 or len(links) != 30 or len(pairs) != 132:
        raise ValueError("Abilene topology dimensions disagree")
    return nodes, links, pairs


def matrices(pairs):
    pair_index = {pair: i for i, pair in enumerate(pairs)}
    rows = []
    with tarfile.open(ARCHIVE, "r|gz") as archive:
        for member in archive:
            stamp = STAMP.search(member.name)
            if not member.isfile() or not stamp:
                continue
            date = datetime.strptime(stamp[1], "%Y%m%d-%H%M").replace(tzinfo=timezone.utc)
            native = archive.extractfile(member).read().decode("ascii")
            if not re.search(r"^\s*unit\s*=\s*MBITPERSEC\s*$", native, re.MULTILINE):
                raise ValueError(f"Unexpected traffic unit for {stamp[1]}")
            # SNDlib omits zero demands from its sparse native matrices.
            traffic = np.zeros(len(pairs))
            seen = set()
            for _, source, dest, details in FIELDS.findall(section(native, "DEMANDS")):
                pair = pair_index[source, dest]
                if pair in seen:
                    raise ValueError(f"Repeated demand for {stamp[1]}")
                seen.add(pair)
                traffic[pair] = float(details.split()[1])
            if not seen or not np.isfinite(traffic).all() or np.any(traffic < 0):
                raise ValueError(f"Invalid demands for {stamp[1]}")
            rows.append((int(date.timestamp() // 60), traffic))
    rows.sort(key=lambda item: item[0])
    times = np.array([date for date, _ in rows])
    if len(rows) != 48096 or np.any(np.diff(times) <= 0):
        raise ValueError("Incomplete or duplicate Abilene archive")
    return times, np.stack([row for _, row in rows])


def paths(nodes, links, pairs):
    adjacent = {node: [] for node in nodes}
    for i, (source, dest, _) in enumerate(links):
        adjacent[source].append((dest, i))
    distances = {}
    for target in nodes:
        distance = {target: 0}
        queue = deque([target])
        while queue:
            node = queue.popleft()
            for other, _ in adjacent[node]:
                if other not in distance:
                    distance[other] = distance[node] + 1
                    queue.append(other)
        distances[target] = distance

    choices = []
    for source, target in pairs:
        distance = distances[target]
        limit = distance[source] + 2

        def explore(node, seen, path):
            if node == target:
                return [path]
            result = []
            for other, link in adjacent[node]:
                if other not in seen and len(path) + 1 + distance[other] <= limit:
                    result.extend(explore(other, seen | {other}, path + (link,)))
            return result

        choices.append(explore(source, {source}, ()))
    return choices


def fit(choices, train, capacity):
    num_pairs = len(choices)
    num_links = len(capacity)
    columns = [(i, path) for i, alternatives in enumerate(choices) for path in alternatives]
    num_paths = len(columns)
    incidence = np.zeros((num_paths, num_links))
    fractions = np.zeros((num_pairs, num_paths + 1))
    owners = [i for i, _ in columns]
    for j, (i, path) in enumerate(columns):
        incidence[j, list(path)] = 1
        fractions[i, j] = 1
    constraints = [
        np.column_stack(((incidence * scenario[owners, None] / capacity).T, np.full(num_links, -1)))
        for scenario in train
    ]
    objective = np.r_[np.zeros(num_paths), 1]
    result = linprog(objective, A_ub=np.vstack(constraints), b_ub=np.zeros(len(train) * num_links),
                     A_eq=fractions, b_eq=np.ones(num_pairs), method="highs")
    if not result.success:
        raise ValueError("Routing linear program failed: " + result.message)
    weights = result.x[:-1]
    matrix = (fractions[:, :-1] * weights) @ incidence
    if not np.allclose(fractions[:, :-1] @ weights, 1) or np.any(weights < -1e-8):
        raise ValueError("Route mixture violated probability constraints")
    if abs(float(np.max(train @ matrix / capacity)) - result.fun) > 1e-7:
        raise ValueError("Archived mixture did not achieve the solver objective")
    description = [{"pairIndex": pair, "links": path, "fraction": float(weight)}
                   for (pair, path), weight in zip(columns, weights) if weight > 1e-9]
    return matrix, float(result.fun), description


def normalize(scenarios):
    total = scenarios.sum(axis=1)
    if np.any(total <= 0):
        raise ValueError("Training scenario has no traffic")
    return scenarios / total[:, None] * 10000


def simulate(times, old, robust, capacity, multiplier):
    queues = np.zeros((3, len(capacity)))
    sizes = np.zeros((len(times), 3))
    old_offered = old * multiplier
    robust_offered = robust * multiplier
    utilization = (old_offered / capacity).max(axis=1)
    state = False
    high = low = 0
    events = []
    for i in range(len(times)):
        if i == 0 or times[i] - times[i - 1] != 5:
            queues.fill(0)
            state = False
            high = low = 0
        else:
            risk = utilization[i - 1]
            high = high + 1 if risk > 1 else 0
            low = low + 1 if risk < 0.9 else 0
            if (not state and high >= 2) or (state and low >= 2):
                state = not state
                events.append({"minute": int(times[i]), "plan": "robust" if state else "mean"})
        offer = (old_offered[i], robust_offered[i], robust_offered[i] if state else old_offered[i])
        available = queues + offer
        delivered = np.minimum(available, capacity)
        queues = available - delivered
        sizes[i] = queues.sum(axis=1)
    return sizes, utilization, events


def windows(times, sizes, old, totals, utilization, multiplier, capacity):
    recent = np.lib.stride_tricks.sliding_window_view(times, 7)
    valid = np.flatnonzero(np.all(np.diff(recent, axis=1) == 5, axis=1)) + 1
    lookahead = valid[:, None] + np.arange(6)[None, :]
    blocks = sizes[lookahead].reshape(len(valid), 3, 2, 3).mean(axis=2)
    hit = (np.diff(blocks, axis=1) > 0.001 * sum(capacity)).all(axis=1)
    retrospect = ((old[lookahead].mean(axis=1) * multiplier) / capacity).max(axis=1)
    return valid, hit, np.stack([utilization[valid - 1], totals[valid - 1], retrospect], axis=1)


def auc(observed, scores, groups):
    positive = [scores[(groups == i) & observed] for i in np.unique(groups)]
    negative = [np.sort(scores[(groups == i) & ~observed], axis=0) for i in np.unique(groups)]
    wins = np.zeros((len(positive), len(negative), scores.shape[1]))
    counts = np.zeros(wins.shape[:2])
    for i, passed in enumerate(positive):
        for j, missed in enumerate(negative):
            counts[i, j] = len(passed) * len(missed)
            for col in range(scores.shape[1]):
                left = np.searchsorted(missed[:, col], passed[:, col], side="left")
                right = np.searchsorted(missed[:, col], passed[:, col], side="right")
                wins[i, j, col] = 0.5 * (left + right).sum()
    if counts.sum() == 0:
        return {"point": None, "difference": None, "difference95": None}
    point = wins.sum(axis=(0, 1)) / counts.sum()
    rng = np.random.default_rng(761614)
    weights = rng.multinomial(len(positive), [1 / len(positive)] * len(positive), size=2000)
    denom = np.einsum("ki,ij,kj->k", weights, counts, weights)
    diff_wins = wins[:, :, 0] - wins[:, :, 1]
    effects = np.einsum("ki,ij,kj->k", weights, diff_wins, weights)
    valid = denom > 0
    bounds = np.quantile(effects[valid] / denom[valid], [0.025, 0.975])
    return {"point": point.tolist(), "difference": float(point[0] - point[1]), "difference95": bounds.tolist()}


def main():
    if digest(ARCHIVE) != ARCHIVE_SHA or digest(TOPOLOGY) != TOPOLOGY_SHA:
        raise ValueError("Public input does not match its archived SHA-256")
    nodes, links, pairs = network()
    choices = paths(nodes, links, pairs)
    capacity = np.array([value for _, _, value in links])
    times, all_traffic = matrices(pairs)
    start_day = int(times[0] // 1440 * 1440)
    split = int(np.searchsorted(times, start_day + 28 * 1440))
    train = all_traffic[:split]
    test = all_traffic[split:]
    test_times = times[split:]
    mean = normalize(train.mean(axis=0, keepdims=True))
    indexes = np.linspace(0, len(train) - 1, num=16, dtype=int)
    multi = np.vstack([mean, normalize(train[indexes])])
    old_plan, old_goal, old_routes = fit(choices, mean, capacity)
    robust_plan, robust_goal, robust_routes = fit(choices, multi, capacity)
    old_worst = float((multi @ old_plan / capacity).max())
    if robust_goal > old_worst + 1e-7:
        raise ValueError("Training minimax objective worsened versus the feasible mean plan")
    nominal_p90 = float(np.quantile((train @ old_plan / capacity).max(axis=1), 0.9))
    if nominal_p90 <= 0:
        raise ValueError("Invalid training scale")
    common_scale = 1 / nominal_p90
    old = test @ old_plan
    robust = test @ robust_plan
    totals = test.sum(axis=1)
    name = "E014-" + datetime.now(timezone.utc).strftime("%Y-%m-%dT%H-%M-%S.%fZ")
    out = BASE / "runs" / "analysis" / name
    out.mkdir(parents=True)
    analyses = []
    with gzip.open(out / "test-windows.csv.gz", "wt", newline="", encoding="utf-8") as file:
        table = csv.writer(file)
        table.writerow(["pressure", "utc", "week", "laggedOldRisk", "laggedTotalMbps",
                        "retrospectiveOldRisk", "meanGrowth", "robustGrowth", "onlineGrowth",
                        "meanQueueMbit", "robustQueueMbit", "onlineQueueMbit"])
        for label, multiplier in [("native", 1), ("0.85", 0.85 * common_scale),
                                  ("1.00", common_scale), ("1.15", 1.15 * common_scale)]:
            sizes, utilization, events = simulate(test_times, old, robust, capacity, multiplier)
            valid, hit, scores = windows(test_times, sizes, old, totals, utilization, multiplier, capacity)
            weeks = (test_times[valid] - start_day) // (7 * 1440)
            metrics = auc(hit[:, 0], scores, weeks)
            results = {
                "pressure": label, "multiplier": multiplier, "predictionWindows": len(valid),
                "weeks": len(np.unique(weeks)), "growth": hit.sum(axis=0).tolist(), "auc": metrics,
                "cumulativeMbitHours": (sizes.sum(axis=0) * 25).tolist(),
                "peakMbit": (sizes.max(axis=0) * 300).tolist(), "switches": len(events),
                "weekly": [{"week": int(week), "windows": int(np.sum(weeks == week)),
                            "growth": hit[weeks == week].sum(axis=0).tolist()} for week in np.unique(weeks)],
            }
            analyses.append(results)
            for pos, index in enumerate(valid):
                date = datetime.fromtimestamp(int(test_times[index]) * 60, timezone.utc).isoformat()
                table.writerow([label, date, weeks[pos], *scores[pos], *hit[pos].astype(int), *(sizes[index] * 300)])
            (out / f"online-events-{label}.json").write_text(json.dumps(events) + "\n", encoding="utf-8")
    metadata = {
        "python": sys.version, "numpy": np.__version__, "scipy": scipy.__version__,
        "inputs": {ARCHIVE.name: ARCHIVE_SHA, TOPOLOGY.name: TOPOLOGY_SHA},
        "protocolSha256": digest(BASE / "E014-abilene-replay.md"), "codeSha256": digest(Path(__file__)),
        "trainMatrices": len(train), "testMatrices": len(test), "firstMinute": int(times[0]),
        "splitMinute": start_day + 28 * 1440, "lastMinute": int(times[-1]),
        "gapCountTest": int(np.sum(np.diff(test_times) != 5)), "commonScale": common_scale,
        "trainScenarioMinutes": times[indexes].tolist(), "oldMeanObjective": old_goal,
        "oldWorstOnTrainingScenarios": old_worst, "robustWorstOnTrainingScenarios": robust_goal,
        "policies": ["mean", "robust", "online"], "analyses": analyses,
    }
    (out / "statistics.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    routes = {"nodes": nodes, "links": links, "pairs": pairs, "mean": old_routes, "robust": robust_routes}
    (out / "routes.json").write_text(json.dumps(routes, indent=2) + "\n", encoding="utf-8")
    lines = [
        "# E014 Abilene 公开流量回放", "",
        f"训练 {len(train):,} 张矩阵，留出测试 {len(test):,} 张。测试段出现 {metadata['gapCountTest']:,} 处时间间隔缺口。",
        f"基准压力系数为 {common_scale:.6g}。原档压力与三个模拟压力档均列出。",
        "", "## 用上一窗预测后续积压", "",
        "| 压力 | 有效观察窗 | 旧均值分流检出数 | 旧路线风险 AUC | 只看流量 AUC | 已知未来需求 AUC | 配对差及 95% 区间 |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ]
    for row in analyses:
        result = row["auc"]
        if result["point"] is None:
            statistics = ["不适用"] * 4
        else:
            statistics = [f"{value:.3f}" for value in result["point"]]
            lower, upper = result["difference95"]
            statistics.append(f"{result['difference']:.3f} [{lower:.3f}, {upper:.3f}]")
        fields = [row["pressure"], str(row["predictionWindows"]), str(row["growth"][0]), *statistics]
        lines.append("| " + " | ".join(fields) + " |")
    primary = next(row for row in analyses if row["pressure"] == "1.00")["auc"]["difference95"]
    if primary is None:
        decision = "主档的有效观察窗只有一种结果，AUC 比较不适用。"
    else:
        decision = "主档的配对区间下限" + ("高于零，达到事前支持标准。" if primary[0] > 0 else "未高于零，未达到事前支持标准。")
    lines += ["", decision, "", "## 策略累计队列比较", "",
              "积压取测试期逐链路流体队列，单位 Mbit·小时。真实输入是源宿流量矩阵，队列量来自模型。",
              "", "| 压力 | 固定均值 | 固定稳健 | 在线切换 | 在线切换次数 |", "|---|---:|---:|---:|---:|"]
    for row in analyses:
        queues = [f"{value:,.0f}" for value in row["cumulativeMbitHours"]]
        lines.append("| " + " | ".join([row["pressure"], *queues, str(row["switches"])]) + " |")
    lines += ["", f"训练情景的最坏链路利用率由 {old_worst:.4f} 降至 {robust_goal:.4f}。"
              "训练情景归一到 10,000 Mbit/s 总需求。",
              "", "失联窗重置队列。模拟按链路独立递推，未建模逐跳传播、传输控制与包级突发。"
              "公开数据没有实际链路队列记录。 [SNDlib Abilene](https://sndlib.put.poznan.pl/abilene.overview.action)",
              "", "[逐窗数据](test-windows.csv.gz) · [统计和每周检出](statistics.json) · [固定分流](routes.json)"]
    (out / "summary.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    checksums = {path.name: digest(path) for path in sorted(out.iterdir()) if path.is_file()}
    (out / "checksums.json").write_text(json.dumps(checksums, indent=2) + "\n", encoding="utf-8")
    print(out, flush=True)


if __name__ == "__main__":
    main()

