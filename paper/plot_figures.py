import argparse
import csv
import gzip
import json
import os
from pathlib import Path

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt
import numpy as np
from matplotlib import font_manager
from matplotlib.ticker import PercentFormatter

ROOT = Path(__file__).resolve().parents[1]
RUNS = ROOT / "community-queues" / "experiments" / "runs"
ANALYSIS = {
    "E011": "E011-2026-12-01T16-23-23-306Z-23140",
    "E012": "E012-2026-12-01T16-39-15-419Z-12000",
    "E013": "E013-2026-12-02T07-22-45-067Z-50200",
    "E014": "E014-2026-12-02T07-25-45.599915Z",
    "E015": "E015-2026-12-02T09-32-39-732Z-40008",
}
COLORS = {"old": "#9A382E", "now": "#00747D", "late200": "#315F9B", "late600": "#8B5C20",
          "control": "#687681", "combined": "#5B4C81"}
OUT = ROOT / "paper" / "figures"


def set_style(font_file):
    if font_file:
        font_file = Path(font_file)
        if not font_file.is_file():
            raise FileNotFoundError(font_file)
        font_manager.fontManager.addfont(font_file)
        cjk = font_manager.FontProperties(fname=font_file).get_name()
    else:
        candidates = ["Noto Sans CJK SC", "Source Han Sans SC", "Microsoft YaHei", "SimSun"]
        installed = {face.name for face in font_manager.fontManager.ttflist}
        cjk = next((name for name in candidates if name in installed), None)
        if not cjk:
            raise RuntimeError("Supply a CJK font using --font or COMMFLOW_FIGURE_FONT")
    plt.rcParams.update({
        "font.family": [cjk, "DejaVu Sans"],
        "font.size": 11.5,
        "axes.spines.top": False,
        "axes.spines.right": False,
        "axes.edgecolor": "#5D6870",
        "axes.labelcolor": "#1C2832",
        "axes.unicode_minus": False,
        "text.color": "#1C2832",
        "xtick.color": "#3C4953",
        "ytick.color": "#3C4953",
        "grid.color": "#DDE3E6",
        "grid.linewidth": .7,
        "savefig.dpi": 320,
        "pdf.fonttype": 42,
        "pdf.use14corefonts": False,
    })


def stats(experiment):
    return json.loads((RUNS / "analysis" / ANALYSIS[experiment] / "statistics.json").read_text(encoding="utf-8"))


def save(fig, name):
    for ext in ("png", "pdf"):
        fig.savefig(OUT / f"{name}.{ext}", facecolor="white")
    plt.close(fig)


def queue_trace(run_id):
    experiment = run_id.split("-")[0]
    source = RUNS / experiment / run_id / "A01" / "queues.csv.gz"
    with gzip.open(source, "rt", newline="", encoding="utf-8") as handle:
        trace = [int(row["total_queue"]) for row in csv.DictReader(handle)]
    if len(trace) != 5550:
        raise ValueError(f"Unexpected trace length: {run_id}")
    # Complete 100-step blocks starting at -600 and ending at +3600.
    return np.asarray(trace[1350:5550]).reshape(-1, 100).mean(axis=1)


def figure_traces():
    fig, ax = plt.subplots(figsize=(7.15, 3.35), layout="constrained")
    x = np.arange(-550, 3600, 100)
    cases = [
        ("E009-R0089", "需求不变", "control", "--"),
        ("E009-R0092", "沿用旧路线", "old", "-"),
        ("E010-R0045", "晚 200 步", "late200", "-."),
        ("E010-R0047", "晚 600 步", "late600", "--"),
        ("E009-R0094", "立即换路", "now", "-"),
    ]
    ax.axvspan(-600, 0, color="#EDF1F4", zorder=0)
    ax.axvline(0, color="#55606A", linewidth=.9)
    for run_id, label, color, style in cases:
        ax.plot(x, queue_trace(run_id), linestyle=style, color=COLORS[color], label=label, linewidth=1.9)
    ax.set(xlabel="距需求变化的步数", ylabel="总队列（包）", xlim=(-600, 3600))
    ax.set_xticks([-600, 0, 600, 1200, 1800, 2400, 3000, 3600])
    ax.grid(axis="y")
    ax.legend(loc="upper left", ncols=2, frameon=False, fontsize=10)
    save(fig, "fig1-queue-traces")


def figure_risk():
    original = stats("E011")["replication"][0]
    alternative = stats("E012")["estimates"][0]
    shapes = stats("E013")["auc"][0]
    public = next(row["auc"] for row in stats("E014")["analyses"] if row["pressure"] == "1.00")
    rows = [
        ("E011  优先连接", original["estimates"]["diffRate"], original["intervals"]["diffRate"]),
        ("E012  环形骨架", alternative["estimates"]["diffRate"], alternative["intervals"]["diffRate"]),
        ("E013  五种需求形态", shapes["estimates"]["diffRate"], shapes["difference95"]),
        ("E014  Abilene 加压回放", public["difference"], public["difference95"]),
    ]
    fig, ax = plt.subplots(figsize=(7.15, 2.75), layout="constrained")
    for i, (label, point, (low, high)) in enumerate(rows):
        ax.errorbar(point, i, xerr=[[point-low], [high-point]], fmt="o", color=COLORS["now"],
                    linewidth=1.45, capsize=4, markersize=6)
        ax.text(.089, i, f"{point:.3f} [{low:.3f}, {high:.3f}]", va="center", fontsize=10)
    ax.axvline(0, linestyle="--", color=COLORS["control"], linewidth=1)
    ax.set(yticks=range(len(rows)), yticklabels=[row[0] for row in rows], xlim=(-.007, .148))
    ax.set_ylim(len(rows) - .55, -.55)
    ax.set_xticks([0, .02, .04, .06, .08])
    ax.set_xlabel("相对于总发包率或总流量的 AUC 差")
    ax.grid(axis="x")
    save(fig, "fig2-risk-ranking")


def figure_tradeoff():
    archive = stats("E012")
    rows = [
        ("变化前：固定分流相对旧路线", "robustBeforeVsOld"),
        ("变化后：固定分流相对旧路线", "robustVsOld"),
        ("变化后：固定分流相对立即换路", "robustVsNow"),
        ("变化后：固定分流相对晚 200 步", "robustVsLate200"),
        ("变化后：固定分流相对晚 600 步", "robustVsLate600"),
    ]
    fig, ax = plt.subplots(figsize=(7.15, 2.85), layout="constrained")
    for i, (label, key) in enumerate(rows):
        point = archive["point"][key] / 1000
        low, high = [value / 1000 for value in archive["intervals"][key]]
        tone = COLORS["old"] if point > 0 else COLORS["now"]
        ax.errorbar(point, i, xerr=[[point-low], [high-point]], fmt="o", capsize=4, color=tone,
                    linewidth=1.45, markersize=6)
    ax.axvline(0, linestyle="--", color=COLORS["control"], linewidth=1)
    ax.set(yticks=range(len(rows)), yticklabels=[row[0] for row in rows],
           xlabel="累计队列配对差（千包·步）", xlim=(-58, 41))
    ax.set_ylim(len(rows) - .55, -.55)
    ax.grid(axis="x")
    save(fig, "fig3-switching-tradeoff")


def figure_alerts():
    data = stats("E015")["results"]
    methods = [
        ("仅队列", "queue", COLORS["late200"], "o"),
        ("仅余量", "headroom", COLORS["old"], "s"),
        ("队列与余量", "combined", COLORS["combined"], "D"),
    ]
    fig, axes = plt.subplots(1, 2, figsize=(7.15, 2.95), layout="constrained", sharex=True, sharey=True)
    for ax, row in zip(axes, data):
        for label, key, tone, marker in methods:
            result = row["metrics"][key]
            ax.plot(result["falseRate"], result["hitRate"], marker=marker, color=tone, markersize=7, label=label)
        ax.axvline(.05, linestyle="--", color=COLORS["control"], linewidth=1)
        ax.set(xlim=(-.002, .145), ylim=(-.035, .74), title=f'{row["size"]} 步分块', xlabel="运行级误报率")
        ax.set_xticks([0, .025, .05, .075, .10, .125])
        ax.xaxis.set_major_formatter(PercentFormatter(1, decimals=1))
        ax.yaxis.set_major_formatter(PercentFormatter(1, decimals=0))
        ax.grid(axis="both")
    axes[0].set_ylabel("提前预警命中率")
    axes[1].legend(loc="upper left", fontsize=9.5, frameon=False)
    save(fig, "fig4-online-warning")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--font", default=os.environ.get("COMMFLOW_FIGURE_FONT"))
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    set_style(args.font)
    figure_traces()
    figure_risk()
    figure_tradeoff()
    figure_alerts()


if __name__ == "__main__":
    main()

