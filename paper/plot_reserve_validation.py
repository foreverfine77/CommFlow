import json
from pathlib import Path

import matplotlib.pyplot as plt
import numpy as np

from plot_reserve_react import use_chinese_font


ROOT = Path(__file__).resolve().parents[1]
RESULTS = ROOT / "community-queues/experiments/follow-up-results"
FIGURES = ROOT / "paper/figures"


def read(cohort):
    path = RESULTS / f"reserve-react-{cohort}-v5.json"
    return json.loads(path.read_text(encoding="utf-8"))


def style(axis):
    axis.grid(axis="y", alpha=0.2)
    axis.set_axisbelow(True)
    axis.spines[["top", "right"]].set_visible(False)


def phase_plot(strong, holdout, output=FIGURES / "reserve-react-phase-v5.png"):
    fig, axes = plt.subplots(1, 2, figsize=(10.1, 3.7), layout="constrained")
    for axis, cohort, stratum, title in [
            (axes[0], strong, "commonWithin", "首批两种固定分流均在容量内"),
            (axes[1], holdout, "lpWithin", "独立拓扑中的 LP 容量内子集")]:
        windows = [row for row in cohort["curve"] if row["duration"] > 0]
        x = np.arange(len(windows))
        groups = [row[stratum] for row in windows]
        positive, negative = np.zeros_like(x, dtype=float), np.zeros_like(x, dtype=float)
        for key, label, color in [("before", "漂移前", "#4984a1"), ("waiting", "漂移内等待", "#d89147"),
                                  ("afterSwitch", "首次换路后、漂移内", "#a24b35"),
                                  ("afterDrift", "需求复原后", "#829a65")]:
            values = np.array([group["components"][key] / 1e4 for group in groups])
            axis.bar(x, values, bottom=np.where(values < 0, negative, positive), color=color, label=label)
            positive += np.maximum(values, 0)
            negative += np.minimum(values, 0)
        axis.axhline(0, color="#555555", lw=0.8)
        axis.plot(x, [group["effects"]["reactVsLp"]["mean"] / 1e4 for group in groups], "ko",
                  markersize=3, label="全周期差")
        axis.set(title=f"{title}（{groups[0]['n']} 个）", xlabel="漂移时长（步）", xticks=x,
                 xticklabels=[str(row["duration"]) for row in windows])
        style(axis)
    axes[0].set_ylabel("反应减 LP（万包·步）")
    handles, labels = axes[0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="outside lower center", ncol=5, frameon=False)
    for path in ([output] if isinstance(output, Path) else output):
        fig.savefig(path, dpi=250)
    plt.close(fig)


def margin_plot(holdout, output=FIGURES / "reserve-react-margin-v5.png"):
    fig, axes = plt.subplots(2, 2, figsize=(8.8, 5.5), layout="constrained", sharex=True, sharey=True)
    for axis, duration in zip(axes.flat, (100, 500, 1800, 2800)):
        rows = [row for row in holdout["rows"] if row["duration"] == duration]
        margin = [100 * (1 - row["lpUtil"]) for row in rows]
        differences = [(row["metrics"]["react"]["area"] - row["metrics"]["lp"]["area"]) / 1e4 for row in rows]
        axis.axhline(0, color="#555555", lw=0.8)
        axis.axvline(0, color="#555555", lw=0.8, ls=":")
        axis.scatter(margin, differences, c=["#a24b35" if value < 0 else "#326b8a" for value in margin],
                     s=17, alpha=0.75)
        axis.set_yscale("symlog", linthresh=10)
        axis.set_title(f"漂移 {duration:,} 步")
        style(axis)
    fig.supxlabel("LP 固定分流余量（百分点）")
    fig.supylabel("反应减 LP（万包·步，对称对数刻度）")
    for path in ([output] if isinstance(output, Path) else output):
        fig.savefig(path, dpi=250)
    plt.close(fig)


if __name__ == "__main__":
    use_chinese_font(None)
    holdout = read("validation")
    phase_plot(read("strong"), holdout)
    margin_plot(holdout)
