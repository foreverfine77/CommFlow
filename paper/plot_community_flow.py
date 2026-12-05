import argparse
import json

import matplotlib.pyplot as plt
from matplotlib.patches import Polygon

from plot_figures import OUT, ROOT, save, set_style


def draw_panel(ax, scene, index):
    colors = scene["palette"]
    vertices = scene["nodes"]
    for outline, fill in zip(scene["outlines"], ["#edf4f8", "#edf6f4"]):
        ax.add_patch(Polygon(outline, facecolor=fill, edgecolor=colors["outline"], lw=.7))

    def draw_path(ids, color, weight):
        xs, ys, _ = zip(*(vertices[node] for node in ids))
        ax.plot(xs, ys, color=color, lw=weight, solid_capstyle="round", solid_joinstyle="round")

    for edge in scene["wires"]:
        draw_path(edge, colors["wire"], .7)
    for edge in scene["bridges"]:
        draw_path(edge, colors["bridge"], 1.2)
    for route in scene["demands"][index]:
        draw_path(route["ids"], colors["flow"], route["width"] * .64)
    for node, (x, y, _) in sorted(enumerate(vertices), key=lambda item: -item[1][2]):
        if index and node == scene["hotspot"]:
            ax.scatter(x, y, s=116, facecolors="none", edgecolors=colors["flow"], lw=1.5, zorder=4)
        ax.scatter(x, y, s=21, color=colors["left"] if node < 12 else colors["right"],
                   edgecolors="white", lw=.55, zorder=5)
    for x, label in [(-.54, "左侧社团"), (.54, "右侧社团")]:
        ax.text(x, -.88, label, ha="center", va="center", color=colors["ink"], fontsize=11)
    ax.set_title(scene["labels"][index], loc="left", fontsize=13, pad=4)
    ax.set(xlim=(-.98, .98), ylim=(-.99, .62))
    ax.set_axis_off()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--font", required=True)
    parser.add_argument("--latin-font", required=True)
    args = parser.parse_args()
    set_style(args.font, args.latin_font)
    scene = json.loads((ROOT / "tmp" / "three" / "community-flow.json").read_text(encoding="utf-8"))
    fig, axes = plt.subplots(1, 2, figsize=(7.15, 2.32), layout="constrained")
    for index, ax in enumerate(axes):
        draw_panel(ax, scene, index)
    OUT.mkdir(parents=True, exist_ok=True)
    save(fig, "community-flow-3d")


if __name__ == "__main__":
    main()
