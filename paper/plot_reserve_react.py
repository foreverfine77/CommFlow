import argparse
import json
import random
import statistics
from pathlib import Path

import matplotlib.pyplot as plt
from matplotlib import font_manager
from matplotlib.ticker import PercentFormatter


ROOT = Path(__file__).resolve().parents[1]
RESULTS = ROOT / "community-queues/experiments/follow-up-results"


def paired_summary(rows, policy):
    differences = [row["strategies"][policy]["area"] - row["strategies"]["reserve"]["area"] for row in rows]
    rng = random.Random(27281)
    draws = sorted(statistics.mean(rng.choices(differences, k=len(differences))) for _ in range(2000))
    return {"mean": statistics.mean(differences), "ci95": [draws[49], draws[1950]], "n": len(rows)}


def use_chinese_font(path):
    if path:
        font_manager.fontManager.addfont(path)
        font = font_manager.FontProperties(fname=path).get_name()
    else:
        available = set(font_manager.get_font_names())
        font = next((name for name in ("Microsoft YaHei", "SimHei", "Noto Sans CJK SC", "PingFang SC")
                     if name in available), None)
        if font is None:
            raise SystemExit("Pass --font with the path to a Chinese font.")
    plt.rcParams.update({"font.family": font, "axes.unicode_minus": False})


def plot_robust_lp():
    data = json.loads((RESULTS / "reserve-or-react-robust-lp.json").read_text(encoding="utf-8"))
    curve = data["curve"]
    durations = [row["duration"] for row in curve]
    fig, axes = plt.subplots(1, 2, figsize=(8.9, 3.4), layout="constrained", sharex=True)
    panels = [("全部 24 个拓扑", "v3", "lp"),
              ("两种固定分流均在容量内的 9 个拓扑", "commonCapacityV3", "commonCapacityLp")]
    for axis, (title, original, lp) in zip(axes, panels):
        axis.axhline(0, lw=1, color="#777777")
        for key, label, marker, color in [(original, "原固定分流", "o", "#145680"),
                                           (lp, "线性规划固定分流", "s", "#a85229")]:
            means = [row[key]["meanDifference"] / 1000 for row in curve]
            low, high = zip(*[[value / 1000 for value in row[key]["ci95"]] for row in curve])
            axis.plot(durations, means, marker=marker, lw=1.5, color=color, label=label)
            axis.fill_between(durations, low, high, color=color, alpha=0.16)
        axis.set(title=title, ylabel="反应减固定分流（千包·步）", xlabel="漂移时长（步）")
        axis.spines[["top", "right"]].set_visible(False)
        axis.grid(axis="y", alpha=0.2)
        axis.legend(frameon=False)
    fig.savefig(ROOT / "paper/figures/robust-lp-contrasts.png", dpi=260)
    plt.close(fig)


def plot_abilene(real, output=(ROOT / "paper/figures/abilene-composition.png",)):
    fig, (observed, injected) = plt.subplots(1, 2, figsize=(8.6, 3.5), layout="constrained")
    groups = [real["groups"][name] for name in ("all", "within1Percent", "within0.5Percent", "within0.1Percent")]
    shares = [row["compositionShare"] for row in groups]
    intervals = [[share - row["compositionShare95"][0] for row, share in zip(groups, shares)],
                 [row["compositionShare95"][1] - share for row, share in zip(groups, shares)]]
    observed.errorbar(range(len(groups)), shares, yerr=intervals, fmt="o", capsize=4, color="#145680")
    observed.set(xticks=range(4), xticklabels=["全部", "≤ 1%", "≤ 0.5%", "≤ 0.1%"],
                 ylim=(0.50, 1.01), xlabel="相邻窗口的总量变化", ylabel="源宿构成分量占比", title="真实流量矩阵")
    tests = real["constantTotalShiftInjection"]
    injected.bar([f"{float(share):.0%}" for share in tests],
                 [row["normalizedCrossingRate"] for row in tests.values()], color="#a85229")
    injected.set(ylim=(0, 0.50), xlabel="各源重新分配的流量份额", ylabel="超过容量的场景比例",
                 title="注入漂移：起始最大链路利用率 0.90")
    for ax in (observed, injected):
        ax.yaxis.set_major_formatter(PercentFormatter(1))
        ax.grid(axis="y", alpha=0.2)
        ax.set_axisbelow(True)
        ax.spines[["top", "right"]].set_visible(False)
    for path in output:
        fig.savefig(path, dpi=240)
    plt.close(fig)


def write_mild_report():
    source = RESULTS / "reserve-or-react-mild.json"
    if not source.is_file():
        return
    data = json.loads(source.read_text(encoding="utf-8"))
    lines = ["# 温和漂移与容量余量扫描", "",
             f"同一组 {len(data['sampledSeeds'])} 个测试拓扑的共同漂移份额为 {data['shiftPercent']}%。"
             "只用静态规划的利用率选择该份额。最高发包率档要求新需求适配分流的利用率不超过 0.98，且预留在两种需求下均不超过 1。",
             "", "| 基准容量目标 | 新需求适配分流余量范围 | 预留最高利用率 | 旧路漂移时超载图数 |",
             "|---:|---:|---:|---:|"]
    for stratum in data["strata"]:
        rows = [row for row in stratum["rows"] if row["duration"] == 0]
        margins = [1 - row["oracleUtilB"] for row in rows]
        lines.append(f'| {stratum["loadTarget"]:.0%} | {min(margins):.1%} 至 {max(margins):.1%} | '
                     f'{max(row["reserveUtil"] for row in rows):.3f} | {sum(row["oldUtilB"] > 1 for row in rows)} |')
    lines += ["", "面积单位为包·步。负差表示反应代价较低。区间按拓扑配对重抽样，各档分别校准触发阈值。",
              "", "| 基准容量目标 | 持续步数 | 反应减预留 | 95% 区间 | 沿用旧路面积 | 预留面积 | 反应面积 | 漂移内触发 |",
              "|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for stratum in data["strata"]:
        for row in stratum["curve"]:
            low, high = row["ci95"]
            area = [row["policies"][name]["area"] for name in ("old", "reserve", "react")]
            lines.append(f'| {stratum["loadTarget"]:.0%} | {row["duration"]} | {row["meanDifference"]:,.0f} | '
                         f'{low:,.0f} 至 {high:,.0f} | ' + " | ".join(f"{a:,.0f}" for a in area) +
                         f' | {row["onTime"]}/{len(data["sampledSeeds"])} |')
    (RESULTS / "reserve-or-react-mild.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--font", help="Path to a Chinese font file if none is installed")
    parser.add_argument("--robust-lp", action="store_true", help="Plot only the fixed-split LP comparison")
    args = parser.parse_args()
    use_chinese_font(args.font)
    if args.robust_lp:
        plot_robust_lp()
        return
    data = json.loads((RESULTS / "reserve-or-react.json").read_text(encoding="utf-8"))
    real = json.loads((RESULTS / "abilene-composition.json").read_text(encoding="utf-8"))
    plot_abilene(real)
    curve = data["curve"]
    durations = [row["duration"] for row in curve]
    records = data["rows"]
    by_duration = {duration: [row for row in records if row["duration"] == duration] for duration in durations}
    feasible = [paired_summary([row for row in rows if row["reserveUtil"] <= 1], "react")
                for rows in by_duration.values()]
    overloaded = [paired_summary([row for row in rows if row["reserveUtil"] > 1], "react")
                  for rows in by_duration.values()]
    first_only = [paired_summary(rows, "reactEarly") for rows in by_duration.values()]
    delta = [row["meanDifference"] / 1000 for row in curve]
    bottom, top = zip(*[[x / 1000 for x in row["ci95"]] for row in curve])
    fig, (cost, margin, frequency) = plt.subplots(1, 3, figsize=(11, 3.4), layout="constrained")
    cost.axhline(0, lw=1, color="#777777")
    cost.plot(durations, delta, "-o", lw=1.8, color="#003f6c", label="KL 触发后重估一次")
    cost.fill_between(durations, bottom, top, alpha=0.2, color="#003f6c")
    cost.plot(durations, [(row["policies"]["reactEarly"]["area"] - row["policies"]["reserve"]["area"]) / 1000
                          for row in curve], "--", color="#777777", label="KL 触发后不重估")
    cost.set(title="全部 24 个拓扑", ylabel="反应减预留（千包·步）", xlabel="漂移时长（步）")
    cost.legend(frameon=False)
    margin.axhline(0, lw=1, color="#777777")
    margin.plot(durations, [row["mean"] / 1000 for row in feasible], "-o", lw=1.8, color="#003f6c")
    lo, hi = zip(*[[x / 1000 for x in row["ci95"]] for row in feasible])
    margin.fill_between(durations, lo, hi, alpha=0.2, color="#003f6c")
    margin.set(title="预留利用率不超过 1 的 9 个拓扑", ylabel="反应减预留（千包·步）",
               xlabel="漂移时长（步）")
    frequency.plot(durations, [row["reactionWins"] for row in curve], "-o", label="反应代价较低", color="#003f6c")
    frequency.plot(durations, [row["onTime"] / len(data["sampledSeeds"]) for row in curve], "-s",
                   label="KL 在漂移期间触发", color="#bf5920")
    frequency.set(title="策略结果与触发", ylabel="配对运行占比", xlabel="漂移时长（步）", ylim=(-0.04, 1.04))
    frequency.yaxis.set_major_formatter(PercentFormatter(1))
    frequency.legend(frameon=False, loc="lower right")
    for ax in (cost, margin, frequency):
        ax.grid(axis="y", alpha=0.18)
        ax.spines[["top", "right"]].set_visible(False)
    fig.savefig(ROOT / "paper/figures/reserve-react-curve.png", dpi=240)
    plt.close(fig)

    longest = [row for row in records if row["duration"] == durations[-1]]
    acted = [row for row in longest if row["effectiveDelay"] is not None]
    queue_hits = [row["queueAlarm"] - row["start"] for row in longest if row["queueAlarm"] is not None and
                  row["start"] <= row["queueAlarm"] < row["start"] + row["duration"]]
    ideal = [row["headroomDelayLowerBound"] for row in longest if row["headroomDelayLowerBound"] is not None]
    recovered = [row["recoveryTime"] for row in acted if row["recoveryTime"] is not None]
    conditional = lambda x: f"{statistics.median(x):.1f}" if x else "—"
    table = ["# 目的地漂移下的预留与反应", "",
             "正差表示反应代价较高。区间按 24 个拓扑种子配对重抽样，均值曲线的连线用于显示扫描结果。", "",
             "| 漂移时长 | 在线减预留（包·步） | 95% 区间 | 在线更低 | 脉冲内触发 |",
             "|---:|---:|---:|---:|---:|"]
    for row in curve:
        lower, upper = row["ci95"]
        table.append(f'| {row["duration"]} | {row["meanDifference"]:.0f} | {lower:.0f} 至 {upper:.0f} | '
                     f'{row["reactionWins"]:.1%} | {row["onTime"]}/{len(longest)} |')
    table += ["", "## 预留利用率不超过 1 的分层与首次计划对照", "",
              "| 漂移时长 | 容量内反应减预留（包·步） | 95% 区间 | 全样本首次计划不重估减预留（包·步） | 95% 区间 |",
              "|---:|---:|---:|---:|---:|"]
    for duration, stable, early in zip(durations, feasible, first_only):
        st_lo, st_hi = stable["ci95"]
        er_lo, er_hi = early["ci95"]
        table.append(f'| {duration} | {stable["mean"]:.0f} | {st_lo:.0f} 至 {st_hi:.0f} | '
                     f'{early["mean"]:.0f} | {er_lo:.0f} 至 {er_hi:.0f} |')
    (RESULTS / "reserve-or-react-contrasts.json").write_text(
        json.dumps({"durations": durations, "reserveWithinCapacity": feasible, "reserveAboveCapacity": overloaded,
                    "firstPlanOnly": first_only}, indent=2)
        + "\n", encoding="utf-8")
    table += ["", "## 分解与基线核查", "",
              f"在最长档，旧路超载 {sum(row['oldUtilB'] > 1 for row in longest)}/{len(longest)}，"
              f"按已知新需求规划仍超载 {sum(row['oracleUtilB'] > 1 for row in longest)}/{len(longest)}。"
              f"所选预留分流的两状态最差利用率高于容量的图有 "
              f"{sum(row['reserveUtil'] > 1 for row in longest)}/{len(longest)}。",
              f"最长档 KL 在事件期间触发 {len(acted)}/{len(longest)}，条件中位延迟 "
              f"{conditional([row['effectiveDelay'] for row in acted])} 步。"
              f"队列基线及时触发 {len(queue_hits)}/{len(longest)}，条件中位延迟 {conditional(queue_hits)} 步。"
              f"已知真实输入时，利用率穿过 1 的窗口内理论时点可定义于 {len(ideal)}/{len(longest)}，"
              f"条件中位数 {conditional(ideal)} 步。该计算忽略采样噪声及决策时钟。",
              f"达到恢复判据 {len(recovered)}/{len(acted)}，条件中位恢复时间 {conditional(recovered)} 步。"
              f"用来比较的是同场景立即换路的队列。连续三个 50 步窗的队列差均不超过 2 包与参照均值 10% 的较大者时记为恢复。",
              "", "| Max-Weight | 低负载交付吞吐 / 注入率 | 低负载 600 步内交付 | 低负载 P95（步） | 转发数 / 已交付数 |",
              "|---|---:|---:|---:|---:|"]
    for row in data["sanity"]:
        table.append(f'| {row["hopBias"]} 跳数偏置 | {row["throughputFraction"]:.2%} | {row["completion600"]:.2%} | '
                     f'{row["p95"]:.1f} | {row["hopsPerDeliveredApprox"]:.2f} |')
    native = real["groups"]["within1Percent"]
    table += ["", "## Abilene 构成效应", "",
              f'总量相邻变动不超过 1% 的 {native["n"]:,} 对矩阵中，OD 构成占绝对分量总和的 '
              f'{native["compositionShare"]:.1%}。构成效应绝对值 P95 为 {100 * native["absCompositionP95"]:.2f} 个百分点。',
              "",
              "| 每源转移份额 | 原档位超过容量 | 起始 MLU 归一到 0.90 后超过容量 |",
              "|---:|---:|---:|"]
    for fraction, row in real["constantTotalShiftInjection"].items():
        table.append(f'| {float(fraction):.0%} | {row["nativeCrossingRate"]:.2%} | {row["normalizedCrossingRate"]:.2%} |')
    (RESULTS / "reserve-or-react.md").write_text("\n".join(table) + "\n", encoding="utf-8")
    write_mild_report()


if __name__ == "__main__":
    main()
