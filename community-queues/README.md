# 双社团网络的队列信息更新实验

[实验编号、后续方案和归档](experiments/README.md)

## 复现

```powershell
node .\community-queues\experiment.mjs --smoke
node .\community-queues\experiment.mjs
python .\community-queues\plot.py
node .\community-queues\matched.mjs
node .\community-queues\freshness.mjs
node .\community-queues\capacity-exchange.mjs
node .\community-queues\capacity-routing.mjs
node .\community-queues\path-capacity-bound.mjs
node .\community-queues\static-routing.mjs
```

仿真只依赖 Node.js。绘图需要 Python 和 Matplotlib。正式运行在 `results` 下写入粗扫、复测、延迟干预、逐种子阈值和拓扑节点属性。`thresholds.csv` 中 `first` 是首个连续拥塞区间的起点，`previous` 是紧邻的未判拥塞点。结果中的空白表示没有观测到相应数值。

配对实验使用正式运行的 `thresholds.csv` 和 `delayed.csv`。每个桥接节点至多匹配一个同社团、同总度的非桥接节点，两节点的 `1 + 介数` 之比至多为 1.3。配对首先最大化配对数，然后最小化介数对数差的总和。`matched-coverage.csv` 保留所有拓扑的覆盖情况，包括零配对，`matched-nodes.csv` 和 `matched-delays.csv` 分别记录配对和干预结果。两次干预沿用同一轮询顺序、读取预算和数据包序列，每次只延迟一组的读数。

`freshness.mjs` 沿用相同的拓扑、到达序列、路由规则和拥塞方程。在每步读取 12 个节点的轮询轨迹上，对每次转发逐一替换一个候选下一跳的缓存读数，重算选择后记录代价改善、变差以及是否达到当时的最低代价。替换只用于事后诊断。全实时参照独立运行，每步读取全部 200 个节点。在相同生成率下比较送达、队列增长和桥接端点忙闲，也对全实时参照扫生成率估计阈值。输出 `single-refresh.csv`、`freshness-reference.csv`、`freshness-thresholds.csv` 和 `freshness-scans.csv`。

`capacity-exchange.mjs` 使用 `freshness.mjs` 生成的阈值和参照数据。它在每步 12 次轮询、每步全量读取两个条件下，分别比较原能力、向桥接节点转移名额、向度数接近的非桥接节点转移名额。每四步每个受益节点得到一个名额，对应捐出节点少一个。两种转移共用相同捐出节点和时点，每步全网始终有 200 个可分配的发送名额。多个包在同一步转发时仍按 FIFO，所有路由决定基于该步服务前的队列状态。输出 `capacity-thresholds.csv`、`capacity-fixed-load.csv`、`capacity-assignments.csv` 和 `capacity-scans.csv`。

`capacity-routing.mjs` 复用名额表，在全实时读取下比较原队列长度评分和按四步周期平均服务量折算的等待评分。输出 `capacity-routing-thresholds.csv`、`capacity-routing-fixed-load.csv` 和 `capacity-routing-scans.csv`。`path-capacity-bound.mjs` 对 90% 跨社团流量和相同的额外两跳限制，计算只约束各节点平均转发量的静态分流区间。输出 `path-capacity-bounds.csv`，包含上界使用的逐节点整数价格和核算分子。静态分流区间衡量平均服务约束下的路径分配空间，随机到达与 FIFO 下的队列稳定性仍需另作检验。

`static-routing.mjs` 重建产生静态下界的路径混合，用独立于到达序列的随机数为每个包等概率选一棵路径树。每个包使用同一棵树走完整段路径，路径分配期使用已知的源宿需求，转发时无需读取队列。每张图和能力设置使用两次独立的路径抽样，并与已有的全实时等待评分阈值配对。FIFO、发包序列、转发能力和两跳绕路限制保持一致。输出 `static-routing-thresholds.csv`、`static-routing-scans.csv` 和 `static-routing-fixed-load.csv`。

## 模型与比较

- 每张图有两个已知的 100 节点社团和 680 条无向边。社团内先生成偏好连接骨架，再加随机边。每个社团各选 12 个跨边端点。将跨边从 12 增至 80 时，两端点集合固定，同时把部分社团内边换成跨边。五个种子分别生成拓扑及到达序列。
- 每步注入固定数量的数据包。源点均匀抽取，目的点按 10% 或 90% 的跨社团概率在相应社团内均匀抽取。一个节点每步最多发送 1 包，按 FIFO 服务。先注入，再读队列，再同步路由和转发。到达目的点的包立刻离网。
- 路由比较候选下一跳的距离增量与缓存队列长度，评分为 `1 + d(next,dst) - d(now,dst) + 0.6 × cachedQueue(next)`。目的点的队列项为零。同一路径最多比最短路多走 2 跳。6 种更新策略共用该规则，配对实验的拓扑、包序列和路由平局规则相同。
- 预算为每步 4、12 或 36 次不同节点的读取。轮询使用固定的随机节点顺序，随机策略每步无放回采样，最久未读策略按上次读取时间排序并随机打破平局。高度、高介数、桥接策略将一半预算轮换分配给对应的 24 个节点，其余名额轮询全图，跳过当步已读取的节点。全局介数按无权最短路计算。桥接节点是跨社团边的端点。
- 延迟干预在每步 12 次均匀轮询下执行。应读时仍然读取当前队列，对目标组只在缓存中放入其上一次读数。分别干预 24 个高度节点、24 个高介数节点、24 个桥接节点和 24 个随机节点。各组可重叠，同次干预只延迟一组。每种干预和对应基线使用同一轮询计划。

## 统计口径

- 粗扫用 280 步预热和 3 个 200 步测量块。阈值附近的整数生成率用 750 步预热和 3 个 600 步测量块复测。如果测量块的平均总队列连续两次上升，且两段斜率都大于 `max(0.02, 0.005 × 生成率)` 包/步，就标记为拥塞。取连续两个生成率都被标记为拥塞时的较低点。该阈值依赖有限时长和扫描间隔。
- 瓶颈取首个与第二个测量块之间平均队列增长最快的 10 个节点。各类节点的计数可以重叠。报告组内名次，以及固定读取预算下同一生成率的队列、吞吐和时延差。
- `extraHops` 是已交付包相对最短路的平均额外跳数。`misrouteFraction` 是实际选择的下一跳在同一规则下用当步真实队列重算后、严格差于可用最佳下一跳的比例。真实队列重算仅用于测量。`cohortCompletion` 和 `cohortDelay` 跟踪前两个测量块注入的包，直到第三块结束。后者只覆盖这批包中已交付的部分，解读时应连同交付率。
