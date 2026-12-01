# 实验台账与版本归档

实验编号指一个研究问题，运行编号指一组实际可重跑的配置。E001–E007 是对已完成工作的事后编号。E008–E010 的方案和运行号记录在取数前，状态为待运行。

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
| E008 | 均匀需求和热点需求各自能承受多大负载 | 待运行 | [方案](E008-E010-demand-shift.md#e008-两种稳态需求的负载校准) |
| E009 | 目的地突然变化后，旧分流多久开始积压 | 待运行 | [方案](E008-E010-demand-shift.md#e009-目的地需求突变) |
| E010 | 延后换方案 200 或 600 步会多积压多少 | 待运行 | [方案](E008-E010-demand-shift.md#e010-延后换路的代价) |

旧实验用各 CSV 的原始字段定位运行。例如 E007 的阈值行由 `seed / crossEdges / arm / replicate` 唯一定位，扫描行再加 `rate`。现有代码和结果的统一恢复点是 [E001–E007 本地快照](baseline-E001-E007.zip)，文件完整性可用 [SHA-256](baseline-E001-E007.zip.sha256) 核对。这个恢复点是整理时的工作区副本，各旧实验运行当时的精确提交号未记入原始记录。

## 新实验怎么留痕

- [计划运行清单](planned-runs.csv) 为每个配置分配 `E009-R0001` 形式的运行号。运行前将对应行连同协议版本、代码提交或源文件快照 SHA-256 一起保留。
- 同一配置第一次执行记为 `E009-R0001-A01`，失败或复核重跑使用 `A02` 等新后缀。保存运行时间、命令、Node.js 版本、各随机种子、输入与输出文件的 SHA-256、退出状态和偏离方案的原因。失败记录和旧文件一起保留。
- 论文数字和图注明实验编号、数据文件、使用的执行号和分析脚本提交。新增分析可更新报告版本，原始输出按执行号保留。

## 版本控制与恢复

本地 Git 可管理仿真代码、实验协议、配置和分析脚本。论文阶段可给对应提交打标签，例如 `paper-v0.1`，并在运行记录里保存完整提交号。重跑旧实验时，从对应标签在独立工作目录打开旧版。已经共享的错误提交可以用 `git revert` 留下撤销记录。将压缩快照解到空目录也能复原这次的本地文件。 [Git 工作目录](https://git-scm.com/docs/git-worktree) · [Git 撤销提交](https://git-scm.com/docs/git-revert)

当前 `E:/Communicator` 的 Git 根目录是 `E:/`，且 `community-queues` 尚未纳入跟踪。要采用 Git，宜先给仿真项目选一个独立的仓库根目录，明确跟踪范围，再做首次提交。代码托管可选 GitLab 或已有的机构 Git 服务。 [GitLab 标签文档](https://docs.gitlab.com/user/project/repository/tags/)

科研存档可分两步。实验前想保留带时间戳的方案，用 OSF Registries 预注册，需要时可设公开延迟。投稿时，用 Zenodo 发布产生论文图表的某一版代码、数据和复现说明，引用该版本的 DOI。两者都可从本地文件开始。 [OSF 注册说明](https://help.osf.io/article/770-registrations) · [Zenodo 版本说明](https://help.zenodo.org/docs/deposit/manage-versions/)
