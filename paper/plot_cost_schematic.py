import argparse
from pathlib import Path

import matplotlib.pyplot as plt
import numpy as np
from matplotlib.patches import Patch

from plot_reserve_react import use_chinese_font


def main():
    parser = argparse.ArgumentParser(description="Draw qualitative queue trajectories for the cost model.")
    parser.add_argument("--font", help="Path to a Chinese font file if none is installed")
    use_chinese_font(parser.parse_args().font)
    start, change, deploy, revert, finish = -4, 0, 2, 9, 13
    ticks = np.linspace(start, finish, 6801)
    reserve = np.select(
        [ticks < change, ticks < revert],
        [3.0, 4.2 - 1.2 * np.exp(-(ticks - change) / 0.25)],
        default=3.0 + 1.2 * np.exp(-(ticks - revert) / 0.6),
    )
    react = np.select(
        [ticks < change, ticks < deploy, ticks < revert],
        [1.35, 1.35 + 2.55 * ticks, 2.25 + 4.2 * np.exp(-(ticks - deploy) / 0.95)],
        default=1.35 + 0.9 * np.exp(-(ticks - revert) / 0.7),
    )
    figure, ax = plt.subplots(figsize=(8.6, 3.7), layout="constrained")
    ax.axvspan(change, revert, color="#eeeeee", alpha=0.72)
    low, high = "#aed4c2", "#efb5aa"
    ax.fill_between(ticks, reserve, react, where=react < reserve, interpolate=True, color=low)
    ax.fill_between(ticks, reserve, react, where=react > reserve, interpolate=True, color=high)
    reserved, = ax.plot(ticks, reserve, color="#174e76", lw=2.4, label="预留分流")
    reactive, = ax.plot(ticks, react, color="#ac4a24", lw=2.4, label="检测后换路")
    for t in (change, deploy, revert):
        ax.axvline(t, color="#666666", ls=":", lw=1)
    ax.annotate("", (deploy, 7.04), (change, 7.04), arrowprops={"arrowstyle": "<->", "color": "#333333"})
    ax.text((change + deploy) / 2, 7.18, "$D$", ha="center")
    ax.text((change + revert) / 2, 7.72, "需求漂移期间", ha="center")
    ax.set(
        xlim=(start, finish), ylim=(0.2, 8.2), ylabel="全网队列长度（示意）",
        xticks=[change, deploy, revert], xticklabels=["漂移开始", "完成换路", "需求复原"], yticks=[],
    )
    ax.spines[["right", "top"]].set_visible(False)
    ax.legend(handles=[reserved, reactive, Patch(facecolor=high, label="检测后换路的队列较长"),
                       Patch(facecolor=low, label="检测后换路的队列较短")],
              loc="upper right", frameon=False, fontsize=9)
    figure.savefig(Path(__file__).resolve().parent / "figures/concept-reserve-react.png", dpi=240)
    plt.close(figure)


if __name__ == "__main__":
    main()
