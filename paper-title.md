# 社团网络中的拥塞机制：队列信息时效、桥接转发能力与路径分配

**英文题目**

Congestion in Community-Structured Networks: Roles of Queue-State Freshness, Bridge-Node Capacity, and Traffic Splitting

**研究问题**

在总转发能力和路径长度约束给定时，跨社团需求怎样改变队列信息、桥接节点的转发能力和路径分配对时延与拥塞阈值的作用？前七项在双社团合成网络中比较稳定需求下的机制，E008–E013 考察需求变化后的积压、恢复和换路取舍。E014 用公开骨干网流量矩阵和链路流体模型检验风险预测。 [实验台账](community-queues/experiments/README.md)

**当前证据**

在优先连接和环形加随机边两类合成拓扑上，已知突变后的需求时，计算旧路线的容量余量比单看发包率更能区分持续积压风险。预先兼顾两种需求的固定分流可以减轻突变后的积压，但会增加突变前的队列。实验衡量的是给定模型、已知需求和有限观察窗下的风险与代价。 [容量余量复验](community-queues/experiments/runs/analysis/E011-2026-12-01T16-23-23-306Z-23140/summary.md) · [替代拓扑和固定分流对照](community-queues/experiments/runs/analysis/E012-2026-12-01T16-39-15-419Z-12000/summary.md)

需求形态复验中，已知需求轨迹的滚动利用率比瞬时峰值更能判断持续积压。在线规则在稳定需求中没有触发，却来不及在 400 步脉冲内换路。Abilene 留出回放中，在统一加压后，用上一窗计算的旧路线瓶颈利用率比上一窗总流量更能区分后续的模拟积压。原档比例未产生积压，稳健固定分流在留出数据的收益随压力而变。 [需求形态复验](community-queues/experiments/runs/analysis/E013-2026-12-02T07-22-45-067Z-50200/summary.md) · [公开流量回放](community-queues/experiments/runs/analysis/E014-2026-12-02T07-25-45.599915Z/summary.md)

在仅可使用过去观测的独立预警测试中，加入容量余量没有提高队列监测的及时命中率。这限制了当前余量估计器的预警主张。旧路线容量余量仍可用于解释给定需求下的拥塞风险和比较分流方案。 [在线预警对照](community-queues/experiments/runs/analysis/E015-2026-12-02T09-32-39-732Z-40008/summary.md)
