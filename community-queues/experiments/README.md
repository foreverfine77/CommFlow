# 实验台账与版本归档

实验编号指一个研究问题，运行编号指一组实际可重跑的配置。E001–E007 是对已完成工作的事后编号。E008–E010 的方案和运行号记录在取数前，680 个配置均已完成首次执行。 [实验待办](E008-E010-todo.md) · [结果汇总](runs/analysis/2026-12-01T15-44-24-815Z-43268/summary.md)

## 实验索引

| 编号 | 问题 | 状态 | 证据入口 |
|---|---|---|---|
| E001 | 流量变化是否转移瓶颈，固定读取预算时该优先更新谁 | 已完成 | [报告](../results/summary.md) · [逐种子阈值](../results/thresholds.csv) |
| E002 | 匹配度与介数后，延迟桥接组的读数有何影响 | 已完成 | [报告](../results/matched-summary.md) · [配对覆盖](../results/matched-coverage.csv) |
| E003 | 刷新一次读数能纠正多少选路，全实时读取能改善多少 | 已完成 | [报告](../results/freshness-summary.md) · [参照运行](../results/freshness-reference.csv) |
| E004 | 转移处理名额在轮询和全实时下是否都能提高阈值 | 已完成 | [报告](../results/capacity-summary.md) · [名额安排](../results/capacity-assignments.csv) |
| E005 | 按处理能力估算等待对选路有何影响 | 已完成 | [报告](../results/capacity-routing-summary.md) · [逐种子阈值](../results/capacity-routing-thresholds.csv) |
| E006 | 固定两跳绕行限制时，静态分流容量落在哪个区间 | 已完成 | [说明](../results/capacity-routing-summary.md#固定绕路限制后还能容纳多少流量) · [区间与证书](../results/path-capacity-bounds.csv) |
| E007 | 把静态分流放进随机到达和 FIFO 仿真后，阈值能到哪里 | 已完成 | [报告](../results/static-routing-summary.md) · [逐次阈值](../results/static-routing-thresholds.csv) |
| E008 | 均匀需求和热点需求各自能承受多大负载 | 已完成 440/440 | [稳态校准](runs/analysis/2026-12-01T15-44-24-815Z-43268/summary.md#e008-稳态校准) |
| E009 | 目的地突然变化后，旧分流多久开始积压 | 已完成 160/160 | [目的地突变](runs/analysis/2026-12-01T15-44-24-815Z-43268/summary.md#e009-目的地突变) |
| E010 | 延后换方案 200 或 600 步会多积压多少 | 已完成 80/80 | [延后换路](runs/analysis/2026-12-01T15-44-24-815Z-43268/summary.md#e010-延后换路) |
| E011 | 用旧路线的容量余量预测需求突变后的积压 | 已完成 1,440/1,440 | [事前方案](E011-headroom.md) · [复验结果](runs/analysis/E011-2026-12-01T16-23-23-306Z-23140/summary.md) |
| E012 | 换群内拓扑后预测能否复现，兼顾两种需求的固定分流有何代价 | 已完成 2,160/2,160 | [事前方案](E012-ring-robust.md) · [复验结果](runs/analysis/E012-2026-12-01T16-39-15-419Z-12000/summary.md) |
| E013 | 需求变化形态怎样影响积压预测和在线换路 | 已完成 1,920/1,920 | [事前方案](E013-demand-profiles.md) · [实验结果](runs/analysis/E013-2026-12-02T07-22-45-067Z-50200/summary.md) |
| E014 | 公开流量回放下的风险预测、稳健固定分流和在线换路 | 已完成，44,064 张留出矩阵 | [事前方案](E014-abilene-replay.md) · [正式结果](runs/analysis/E014-2026-12-02T07-25-45.599915Z/summary.md) |
| E015 | 容量余量在直接监测队列之外，能否更早预警 | 已完成 720/720 | [事前方案](E015-early-warning.md) · [正式结果](runs/analysis/E015-2026-12-02T09-32-39-732Z-40008/summary.md) |

旧实验用各 CSV 的原始字段定位运行。例如 E007 的阈值行由 `seed / crossEdges / arm / replicate` 唯一定位，扫描行再加 `rate`。现有代码和结果的统一恢复点是 [E001–E007 本地快照](baseline-E001-E007.zip)，文件完整性可用 [SHA-256](baseline-E001-E007.zip.sha256) 核对。这个恢复点是整理时的工作区副本，各旧实验运行当时的精确提交号未记入原始记录。

## 新实验怎么留痕

- [计划运行清单](planned-runs.csv) 为每个配置分配 `E009-R0001` 形式的运行号。运行前将对应行连同协议版本、代码提交或源文件快照 SHA-256 一起保留。
- 同一配置第一次执行记为 `E009-R0001-A01`，失败或复核重跑使用 `A02` 等新后缀。保存运行时间、命令、Node.js 版本、各随机种子、输入与输出文件的 SHA-256、退出状态和偏离方案的原因。失败记录和旧文件一起保留。
- 论文数字和图注明实验编号、数据文件、使用的执行号和分析脚本提交。新增分析可更新报告版本，原始输出按执行号保留。

## E008–E010 复现

在 `E:\Communicator\CommFlow` 下使用 Node.js 运行。

```powershell
node .\community-queues\demand-shift.mjs
node .\community-queues\experiments\analyze-demand-shift.mjs
```

运行同一清单时，已成功的配置会跳过。追加 `--retry` 可继续未完成或失败的配置。追加 `--rerun E009-R0001` 可为该配置分配下一个执行后缀。每个执行目录保存逐步队列、指标和执行元数据，各批次保存源码、输入快照和两套固定路径比例。

[方案 v1.0](E008-E010-demand-shift.md) · [首次批次状态](runs/batches/2026-12-01T15-40-13-537Z-51468/batch-result.json)

## E011 独立复验

E009–E010 用来提出容量余量假设。E011 在 12 个新拓扑种子上按事前方案检验，各条件下有三次独立重复。文件包含代码与输入快照、逐包仿真的队列输出、逐种子统计，以及同配置重播的验证说明。

[仿真工具、复现命令与证据范围](reproducibility.md) · [E011 运行清单](planned-runs-E011.csv) · [正式批次状态](runs/batches/2026-12-01T16-16-46-593Z-28604/batch-result.json)

## E012 替代拓扑和固定分流对照

换用环形群内骨架加随机边后，旧路线在新需求下的容量余量仍能改善对持续积压的预测。固定兼顾两种需求降低了突变后的累计积压，同时增加了突变前的队列。报告列出相对立即换路和两档延迟换路的配对差。

[E012 运行清单](planned-runs-E012.csv) · [正式批次状态](runs/batches/2026-12-01T16-30-50-163Z-10672/batch-result.json) · [复现命令](reproducibility.md)

## E013 需求形态与在线换路

用新的随机种子比较稳定、弱突变、强突变、渐变和 400 步脉冲。按已知需求轨迹计算时，600 步滚动利用率在主口径下优于瞬时峰值和发包率。在线换路只看已结束的窗口。它在稳定 A 中没有误切换，在全部脉冲重复中均在脉冲结束后才首次切换。

[E013 运行清单](planned-runs-E013.csv) · [正式批次状态](runs/batches/2026-12-02T07-12-21-516Z-42820/batch-result.json) · [复现命令](reproducibility.md)

## E014 公开 Abilene 流量留出回放

按时间先训练，再回放 44,064 张留出矩阵。在预先设定的主压力档，利用上一窗的旧路线瓶颈利用率优于只看全网总流量。原档比例下模型未出现持续积压。固定稳健分流在训练需求上改善了最坏链路利用率，留出段效果随压力档变化。回放使用五分钟聚合流量和链路流体模型。

[可复现输入和命令](reproducibility.md#e014-公开矩阵回放) · [统计与逐窗输出](runs/analysis/E014-2026-12-02T07-25-45.599915Z/summary.md)

## E015 在线预警对照

分析先用 E013 的两个互斥子集训练和定阈值，在打开 E015 测试输出前封存模型。独立测试中，只看队列的预警命中率为 54.3%，加入容量余量后为 51.0%。两者的测试误报率分别为 5.7% 和 4.9%。按事前标准，合并组未显示增益。按 600 步分块和事后匹配误报预算，结论方向一致。

[E015 运行清单](planned-runs-E015.csv) · [批次状态](runs/batches/2026-12-02T09-27-40-328Z-36896/batch-result.json) · [冻结的模型和阈值](runs/analysis/E015-2026-12-02T09-32-39-732Z-40008/frozen-calibration.json)

## 版本控制与恢复

本地 Git 可管理仿真代码、实验协议、配置和分析脚本。论文阶段可给对应提交打标签，例如 `paper-v0.1`，并在运行记录里保存完整提交号。重跑旧实验时，从对应标签在独立工作目录打开旧版。已经共享的错误提交可以用 `git revert` 留下撤销记录。将压缩快照解到空目录也能复原这次的本地文件。 [Git 工作目录](https://git-scm.com/docs/git-worktree) · [Git 撤销提交](https://git-scm.com/docs/git-revert)

本项目的 Git 根目录是 `E:/Communicator/CommFlow`。标签 `research-baseline-v0.1.0` 指向整理归档时的首次提交，包含 E001–E007 的代码和结果及 E008–E010 的方案。GitHub 私有远程用于备份和后续协作。 [项目仓库](https://github.com/foreverfine77/CommFlow)

科研存档可分两步。实验前想保留带时间戳的方案，用 OSF Registries 预注册，需要时可设公开延迟。投稿时，用 Zenodo 发布产生论文图表的某一版代码、数据和复现说明，引用该版本的 DOI。两者都可从本地文件开始。 [OSF 注册说明](https://help.osf.io/article/770-registrations) · [Zenodo 版本说明](https://help.zenodo.org/docs/deposit/manage-versions/)
