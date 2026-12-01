import csv
from pathlib import Path
from statistics import mean

import matplotlib.pyplot as plt


results = Path(__file__).with_name('results')
with (results / 'thresholds.csv').open(newline='', encoding='utf-8') as stream:
    rows = list(csv.DictReader(stream))

fig, axes = plt.subplots(2, 2, figsize=(10, 6.8), layout='constrained')
colors = ('#3167a1', '#8c5b91', '#be532c')
for col, cross_edges in enumerate(('12', '80')):
    selected = [row for row in rows if row['crossEdges'] == cross_edges and row['budget'] == '12']
    by_key = {(row['crossShare'], row['seed'], row['policy']): row for row in selected}
    seeds = sorted({row['seed'] for row in selected})
    ax = axes[0, col]
    for i, (key, label, color) in enumerate(zip(
        ('topDegree', 'topBetweenness', 'topBridge'),
        ('High degree', 'High betweenness', 'Bridge'),
        colors,
    )):
        means = [mean(int(by_key[(share, seed, 'uniform')][key]) for seed in seeds) for share in ('10', '90')]
        ax.bar([x + (i - 1) * 0.23 for x in (0, 1)], means, width=0.22, label=label, color=color)
    ax.set_title(f'{cross_edges} cross-community edges')
    ax.set_xticks([0, 1], ['10%', '90%'])
    ax.set_ylim(0, 10)
    if col == 0:
        ax.set_ylabel('Nodes among 10 fastest-growing queues')
        ax.legend(frameon=False, fontsize=8)

    ax = axes[1, col]
    ax.axhline(0, color='#888888', linewidth=0.8)
    for j, (policy, color) in enumerate(zip(('degree', 'betweenness'), colors)):
        for x, share in enumerate(('10', '90')):
            diffs = [int(by_key[(share, seed, 'bridge')]['first']) - int(by_key[(share, seed, policy)]['first'])
                     for seed in seeds if by_key[(share, seed, 'bridge')]['first'] and by_key[(share, seed, policy)]['first']]
            center = x + (j * 2 - 1) * 0.15
            if diffs:
                offsets = [0.035 * (i - (len(diffs) - 1) / 2) for i in range(len(diffs))]
                ax.scatter([center + offset for offset in offsets], diffs, s=17, color=color, alpha=0.6)
                ax.hlines(mean(diffs), center - 0.10, center + 0.10, linewidth=2, colors=color,
                          label=f'Bridge − {policy}' if x == 0 else None)
    ax.set_xticks([0, 1], ['10%', '90%'])
    ax.set_xlim(-0.5, 1.5)
    ax.set_xlabel('Cross-community traffic share')
    ax.yaxis.get_major_locator().set_params(integer=True)
    if col == 0:
        ax.set_ylabel('Paired threshold difference (packets/step)')
        ax.legend(frameon=False, fontsize=8)

lower = min(ax.get_ylim()[0] for ax in axes[1])
upper = max(ax.get_ylim()[1] for ax in axes[1])
for ax in axes[1]:
    ax.set_ylim(lower, upper)
fig.suptitle('Congestion onset and monitoring priority at 12 reads per step')
fig.savefig(results / 'onset.png', dpi=180)
