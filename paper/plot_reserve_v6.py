import json

import matplotlib.pyplot as plt
import numpy as np

from plot_reserve_react import RESULTS, plot_abilene, use_chinese_font
from plot_reserve_validation import FIGURES, margin_plot, phase_plot, read, style


LP = '#34495a'
REACT = '#202020'
MIX = '#376f82'
HYB = '#76508b'
PHASES = ['#4984a1', '#d89147', '#a24b35', '#829a65']


def destinations(name):
    return [FIGURES / f'{name}.{suffix}' for suffix in ('png', 'pdf')]


def save(fig, name):
    for path in destinations(name):
        fig.savefig(path, dpi=300)
    plt.close(fig)


def concept():
    fig, ax = plt.subplots(figsize=(8.1, 2.9), layout='constrained')
    t = np.linspace(0, 10, 501)
    boundaries = [0, 2, 3.4, 7, 10]
    labels = ['漂移前', '等待', '首次换路后', '复原后']
    for left, right, label, color in zip(boundaries[:-1], boundaries[1:], labels, PHASES):
        ax.axvspan(left, right, alpha=0.18, color=color, lw=0)
        ax.text((left + right) / 2, 1.09, label, ha='center', va='center')
    lp = np.interp(t, [0, 2, 3.4, 6, 7, 8.4, 10], [.36, .36, .52, .49, .49, .37, .36])
    react = np.interp(t, [0, 2, 3.4, 4.7, 7, 7.75, 8.3, 10], [.22, .22, .91, .60, .52, .68, .42, .22])
    ax.plot(t, lp, color=LP, label='LP', lw=1.6)
    ax.plot(t, react, color=REACT, ls='--', label='反应', lw=1.6)
    for position in boundaries[1:-1]:
        ax.axvline(position, color='#555555', lw=.6)
    ax.set(xlim=(0, 10), ylim=(0, 1.2), ylabel='队列长度（示意）', yticks=[],
           xticks=boundaries[1:-1], xticklabels=['漂移开始', '首次换路', '需求复原'])
    ax.legend(loc='lower left', frameon=False, ncol=2)
    style(ax)
    save(fig, 'concept-four-phase')


def workflow():
    fig, ax = plt.subplots(figsize=(8.1, 2.1), layout='constrained')
    ax.axis('off')
    states = [(.13, '初始分流\n每 50 步计算 KL'), (.50, '反应配置生效\n每 50 步检查回切'),
              (.87, '切回基准分流\n本场景结束更新')]
    for x, label in states:
        ax.text(x, .70, label, ha='center', va='center', transform=ax.transAxes,
                bbox={'boxstyle': 'round,pad=.55', 'facecolor': '#edf2f5', 'edgecolor': LP, 'linewidth': .9})
    for left, right, label in [(.220, .405, '首次越过触发阈值\n估计需求并换路'),
                               (.595, .780, '连续两窗达到\n回切条件')]:
        ax.annotate('', xy=(right, .70), xytext=(left, .70), xycoords='axes fraction',
                    arrowprops={'arrowstyle': '->', 'color': LP, 'lw': .9})
        ax.text((left + right) / 2, .78, label, ha='center', va='bottom', transform=ax.transAxes)
    ax.annotate('', xy=(.50, .48), xytext=(.50, .35), xycoords='axes fraction',
                arrowprops={'arrowstyle': '-', 'color': LP, 'lw': .85, 'ls': ':'})
    ax.text(.50, .22, '可选重估：触发后 200 步仍超过触发阈值，且当步未回切',
            ha='center', va='center', transform=ax.transAxes,
            bbox={'boxstyle': 'round,pad=.45', 'facecolor': '#fff8ec', 'edgecolor': PHASES[1], 'linewidth': .8})
    save(fig, 'reserve-react-workflow-v6')


def contrast(ax, cohort, group, effect, label, color, marker, ls='-', band=True):
    durations = [row['duration'] for row in cohort['curve']]
    entries = [row[group]['effects'][effect] for row in cohort['curve']]
    y = np.array([row['mean'] for row in entries]) / 10000
    low, high = np.array([row['ci95'] for row in entries]).T / 10000
    ax.plot(durations, y, marker=marker, markersize=3.3, ls=ls, color=color, label=label)
    if band:
        ax.fill_between(durations, low, high, color=color, alpha=.12)


def format_contrast(ax, title):
    ax.set(title=title, xlabel='时长档（步）', ylabel='累计队列差（万包·步）')
    ax.axhline(0, color='#666666', lw=.75)
    style(ax)
    ax.legend(frameon=False)


def paired_mean(rows, alternative, reference):
    values = np.array([row['metrics'][alternative]['area'] - row['metrics'][reference]['area'] for row in rows])
    rng = np.random.default_rng(72924)
    bounds = np.quantile(rng.choice(values, (2000, len(values))).mean(axis=1), [.025, .975])
    return {'mean': values.mean(), 'ci95': bounds}


def main_results(independent):
    fig, axes = plt.subplots(1, 2, figsize=(8.6, 3.35), layout='constrained')
    for ax, group, title in zip(axes, ['lpWithin', 'lpOver'], ['LP 容量内（29 个）', 'LP 超载（19 个）']):
        contrast(ax, independent, group, 'reactVsLp', '反应减 LP', REACT, 'o', '--')
        format_contrast(ax, title)
    save(fig, 'reserve-react-duration-v6')


def trajectories(data):
    fig, axes = plt.subplots(1, 2, figsize=(8.6, 3.5), layout='constrained', sharex=True)
    for ax, row in zip(axes, sorted(data['representativeTraces'], key=lambda row: row['lpUtil'])):
        ticks = np.arange(row['steps']) - row['start']
        for key, label, color, ls in [('lp', 'LP', LP, '-'), ('react', '反应', REACT, '--'),
                                       ('oracleReturn', '复原即回切', '#a24b35', ':')]:
            ax.plot(ticks, row['queues'][key], color=color, ls=ls, label=label, lw=1.1)
        ax.axvspan(0, 500, color=PHASES[1], alpha=.14)
        if row['returnToA'] is not None:
            ax.axvline(row['returnToA'] - row['start'], color=PHASES[3], lw=.9)
        ax.set(title=f"{'LP 容量内' if row['lpUtil'] <= 1 else 'LP 超载'}（种子 {row['seed']}）",
               xlim=(-200, 1450), xlabel='距漂移开始（步）', ylabel='队列长度（包）')
        style(ax)
        ax.legend(frameon=False)
    save(fig, 'reserve-react-trajectories-v6')


def concentration(independent, spread):
    fig, ax = plt.subplots(figsize=(6.8, 3.35), layout='constrained')
    seeds = set(spread['seeds'])
    curves = []
    for row in independent['curve']:
        matched = [r for r in independent['rows'] if r['seed'] in seeds and r['duration'] == row['duration']]
        curves.append({'duration': row['duration'], 'all': {'effects': {
            'reactVsLp': paired_mean(matched, 'react', 'lp')}}})
    contrast(ax, {'curve': curves}, 'all', 'reactVsLp', '两热点', REACT, 'o', '--')
    contrast(ax, spread, 'all', 'reactVsLp', '五热点', '#a24b35', 's')
    format_contrast(ax, '同一批 24 个拓扑')
    save(fig, 'reserve-react-hotspots-v6')


def detection(data):
    fig, ax = plt.subplots(figsize=(6.8, 3.1), layout='constrained')
    observations = [row for row in data['rows'] if row['duration'] == 500]
    for within, label, color, ls in [(True, 'LP 容量内', REACT, '--'), (False, 'LP 超载', '#a24b35', '-')]:
        selected = [row for row in observations if (row['lpUtil'] <= 1 + 1e-7) == within]
        valid = sorted(row['trigger'] - row['start'] for row in selected
                       if row['trigger'] is not None and 0 <= row['trigger'] - row['start'] < 500)
        ax.step([0, *valid], np.arange(len(valid) + 1) / len(selected), where='post', color=color, ls=ls, label=label)
    ax.set(xlabel='距漂移开始（步）', ylabel='已触发拓扑比例', ylim=(0, 1.04))
    style(ax)
    ax.legend(frameon=False)
    save(fig, 'reserve-react-detection-v6')


def ablations(data, validation):
    fig, axes = plt.subplots(2, 2, figsize=(8.7, 6.35), layout='constrained')
    for row in data['curve']:
        matched = [r for r in validation['rows'] if r['duration'] == row['duration']]
        row['all']['effects']['delay100VsLp'] = paired_mean(matched, 'delay100', 'lp')
    specs = [
        (axes[0, 0], 'lpWithin', '回切规则（容量内）', [('reactVsLp', '反应：200 步窗', REACT, '--'),
            ('return50VsLp', '50 步窗', '#4984a1', '-'), ('return100VsLp', '100 步窗', '#a24b35', '-'),
            ('oracleReturnVsLp', '复原即回切', '#829a65', ':')]),
        (axes[0, 1], 'lpWithin', 'HYB 的 LP 份额（容量内）', [('reactVsLp', '反应', REACT, '--'),
            ('hybrid25VsLp', '25%', HYB, ':'), ('hybrid50VsLp', '50%', HYB, '-'), ('hybrid75VsLp', '75%', HYB, '-.')]),
        (axes[1, 0], 'all', '重估与部署（全部）', [('reactVsLp', '允许重估', REACT, '--'),
            ('onceVsLp', '一次规划', '#a24b35', '-'), ('delay100VsLp', '部署延后 100 步', MIX, ':')]),
        (axes[1, 1], 'all', '热点预测（全部）', [('reactVsLp', '反应减 LP（已知）', REACT, '--'),
            ('reactVsMismatch', '反应减 LP（错配）', '#a24b35', '-')]),
    ]
    for ax, group, title, series in specs:
        for i, (key, label, color, ls) in enumerate(series):
            contrast(ax, data, group, key, label, color, 'os^D'[i], ls, band=len(series) == 2)
        format_contrast(ax, title)
    save(fig, 'reserve-react-ablations-v6')


if __name__ == '__main__':
    use_chinese_font(None)
    plt.rcParams.update({'font.size': 10, 'pdf.fonttype': 42})
    with (RESULTS / 'reserve-react-ablation-v6.json').open(encoding='utf-8') as stream:
        data = json.load(stream)
    validation = read('validation')
    concept()
    workflow()
    main_results(validation)
    margin_plot(validation, destinations('reserve-react-margin-v6'))
    phase_plot(read('strong'), validation, destinations('reserve-react-phase-v6'))
    trajectories(data)
    concentration(validation, read('spread'))
    detection(data)
    ablations(data, validation)
    plot_abilene(json.loads((RESULTS / 'abilene-composition.json').read_text()), destinations('abilene-composition-v6'))
