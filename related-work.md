# 需求变化与旧路线积压相关文献

与 CommFlow 最接近的已发表工作包括 COPE、Roughan 等人对估计流量矩阵的研究，以及 Casas 等人对稳健路由和动态分流的对照。它们已覆盖旧需求信息对路由质量的影响、稳健与动态分流的取舍，以及 Abilene 轨迹评估。CommFlow 的实证问题集中在总注入率固定、目的地分布改变时，旧分流造成的有限时间队列增长，以及延迟更新所带来的累计积压。 [COPE 原文](https://www.cs.utexas.edu/~lili/papers/pub/sigcomm06.pdf) · [Roughan 等原文](https://conferences.sigcomm.org/imc/2003/papers/p307-roughan1.pdf) · [Casas 等期刊原文](https://doi.org/10.1016/j.comcom.2010.07.009) · [CommFlow 实验与复现台账](community-queues/experiments/README.md)

## 最直接的重合

| 文献 | 已研究的问题 | CommFlow 采用的实验条件与终点 |
|---|---|---|
| Roughan、Thorup、Zhang，IMC 2003，*Traffic Engineering with Estimated Traffic Matrices* | 对比根据估计矩阵和真实矩阵优化的路由，以真实需求下的最大链路利用率评价。作者用连续后续日期数据检查首日 OSPF 配置的表现。文中指出，少量需求变化如果集中在高利用率链路上，也可能明显改变最大利用率。 [会议原文](https://conferences.sigcomm.org/imc/2003/papers/p307-roughan1.pdf) · [ACM 出版记录](https://doi.org/10.1145/948205.948237) | 改变去向时固定全网发包率、拓扑和总服务名额，对照旧分流与按新需求计算的分流。记录有限观察窗内持续积压的检出、起点与累计量。 [E008–E010 方案](community-queues/experiments/E008-E010-demand-shift.md) |
| Applegate、Cohen，IEEE/ACM Transactions on Networking 14(6)，2006，*Making Routing Robust to Changing Traffic Demands: Algorithms and Evaluation* | 在变化、不确定的需求集合上优化稳健路由，评价给定路由在丰富需求集合上的性能。这是把跨需求稳健性作为优化目标的直接先例。 [作者机构出版记录](https://research.google/pubs/making-routing-robust-to-changing-traffic-demands-algorithms-and-evaluation/) · [IEEE DOI](https://doi.org/10.1109/TNET.2006.886296) | 固定兼顾 A/B 的分流作为对照，用来量化突变前多排的队、突变后节省的积压，以及同立即或延迟换路的比较。 [E012 方案](community-queues/experiments/E012-ring-robust.md) |
| Wang、Xie、Qiu、Yang、Zhang、Greenberg，SIGCOMM 2006，*COPE: Traffic Engineering in Dynamic Networks* | 用常见需求的优化目标和意外需求的最坏性能约束做流量工程。用公开 Abilene 轨迹比较预测、需求无关及多矩阵配置，绘制最大链路利用率时间序列。第 6 节明确说明该工作聚焦最大链路利用率。 [作者原文，§4.2、§6](https://www.cs.utexas.edu/~lili/papers/pub/sigcomm06.pdf) | 逐包模型用于观察队列积压和换路等待成本；Abilene 用作有向链路流体队列的加压回放，按时间留出评估上一窗信息的风险排序。数据来源和稳健比较均有明确先例。 [E014 方案](community-queues/experiments/E014-abilene-replay.md) |
| Casas、Larroca、Rougier、Vaton，Computer Communications 35(5)，2012，*Taming Traffic Dynamics: Analysis and Improvements* | 比较离线稳健路由和在线动态分流，考虑正常与异常 OD 需求，把端到端排队时延用于 QoS 评价，同时讨论最大链路利用率与时延目标的差异。 [期刊原文](https://doi.org/10.1016/j.comcom.2010.07.009) | 明确施加目的地变化，配对比较旧路线、预先兼顾、立即切换与延迟切换，着重记录持续增长的有限窗口和累计队列。 [E009–E010 方案](community-queues/experiments/E008-E010-demand-shift.md) · [E012 方案](community-queues/experiments/E012-ring-robust.md) |

## 换路和预警的相邻工作

- **TeXCP 和 SMORE。** Kandula 等人用 TeXCP 根据实际需求和故障在线调节多路径分流。Kumar 等人的 SMORE 预先选一组候选路径，再随需求调整路径上的发送比例，报告了面向实际骨干网的评估。固定路径与实时调整如何结合，是两个系统已研究的核心问题。 [TeXCP 原文](https://www.cs.princeton.edu/courses/archive/fall08/cos561/papers/kandula05.pdf) · [SMORE，NSDI 2018](https://www.usenix.org/conference/nsdi18/presentation/kumar)
- **换路过程中的短时拥塞。** SWAN 说明多台设备应用更新的时间不同，即使更新前后的配置都可承载需求，中间过程也会发生拥塞。CommFlow 延迟对照则量化需求已变之后，继续按旧分流给新包分配路径造成的积压。该对照只在约定的时点切换新包分流，已经在途的包保持路径。 [SWAN 原文](https://www.microsoft.com/en-us/research/wp-content/uploads/2013/08/Achieving-High-Utilization-with-Software-Driven-WAN.pdf) · [E010 方案](community-queues/experiments/E008-E010-demand-shift.md#e010-延后换路的代价)
- **历史观测与需求预测。** Otoshi 等人从 Internet2 原始流量轨迹提取短期和较长期变化，并按预测规划路由。Perry 等人的 DOTE 用历史需求直接优化下一期 WAN 分流。CommFlow 的 E015 保持旧分流，以提前检出持续队列积压为终点，并在预设误报预算下对照当前队列与基于过去需求估计的余量。 [Otoshi 等，Computer Networks 2015](https://doi.org/10.1016/j.comnet.2015.05.001) · [DOTE，NSDI 2023](https://www.usenix.org/conference/nsdi23/presentation/perry) · [E015 方案](community-queues/experiments/E015-early-warning.md)
- **突发需求的瞬态队列。** Chen、Dong、Shi 给出了并行服务器在时间变化的到达率下如何利用未来到达信息的瞬态流体分析，以及在特殊模型下的渐近最优性。其决策是将到达任务分给服务员。CommFlow 的单位是沿固定多跳路径转发的包，各路径可能争用共同节点的转发名额。 [Operations Research 原文](https://pubsonline.informs.org/doi/10.1287/opre.2022.0282)
- **负荷界的近年工作。** Schneider、Vissicchio、Vanbever 的 Velo 估计链路故障和 BGP 路由变化下每条链路的最坏负荷，在运营商网络上评估。CommFlow 在合成干预中固定图结构和名额，将需求变化施加给既定路径，关注有限时间的队列轨迹。 [Velo，NSDI 2025](https://www.usenix.org/conference/nsdi25/presentation/schneider)

## 正文主张的尺度

Bramson 的 FIFO 反例说明节点平均负荷低于服务能力仍不足以推出多类 FIFO 排队网络稳定。Tassiulas 和 Ephremides 在给定可行服务集合下建立了最大权重调度的稳定区域。本文用工作量守恒给出超载下界，以空队列起跑的逐包轨迹衡量有限期性能，并另跑逐目的地 Max-Weight。 [Bramson](https://doi.org/10.1214/aoap/1177005066) · [Tassiulas–Ephremides](https://doi.org/10.1109/9.182479) · [逐包对照](community-queues/experiments/follow-up-results/packet-policies.md)

发包率扫描与复杂网络拥塞转折研究有直接联系。Guimerà 等考察并发搜索下拓扑和拥塞的耦合，Zhao 等估计固定网络上的临界注入率。CommFlow 先扫发包率定位转折，再在相同总量下改变目的地。峰值利用率的总体排序优势随积压判据改变。 [Guimerà 等](https://doi.org/10.1103/PhysRevLett.89.248701) · [Zhao 等](https://doi.org/10.1103/PhysRevE.71.026125) · [趋势敏感性](community-queues/experiments/follow-up-results/headroom-limits.md)

在固定总注入率的社团网络仿真中，按改变后的源宿需求计算旧路径的瓶颈利用率，比只用总发包率更能区分后续持续积压。用同一批到达做稳健分流与延迟换路的配对对照，可以量化突变前成本和突变后节省的积压。已知需求的风险排序与仅凭历史数据提前发警报是两种评价，后者在 E015 中加入余量后未提升队列基线的及时命中率。 [E011 容量余量](community-queues/experiments/runs/analysis/E011-2026-12-01T16-23-23-306Z-23140/summary.md) · [E012 替代拓扑](community-queues/experiments/runs/analysis/E012-2026-12-01T16-39-15-419Z-12000/summary.md) · [E015 在线预警](community-queues/experiments/runs/analysis/E015-2026-12-02T09-32-39-732Z-40008/summary.md)

这个表述把已发表的预测式流量工程、稳健分流和最大利用率计算作为方法背景，将贡献落到可复核的干预、队列终点与结果边界。Abilene 的原档比例在所用回放模型中没有产生持续积压，主压力档把需求同比放大约 13.9 倍，相关预测结果的证据来自真实需求序列驱动的链路模型。 [COPE 原文](https://www.cs.utexas.edu/~lili/papers/pub/sigcomm06.pdf) · [E014 回放结果](community-queues/experiments/runs/analysis/E014-2026-12-02T07-25-45.599915Z/summary.md)
