# 仿真方法、复现与证据范围

## 仿真工具

核心是项目自写的 **离散时间、逐包网络仿真器**，用 JavaScript ES 模块（.mjs）实现。E008–E011 的执行环境记录在各批次的 batch.json 中，本次核验使用 **Node.js v24.18.0**。仿真、路径规划、归档和 E011 分析使用 Node 核心模块，无需安装 npm 依赖。早期绘图脚本使用 Python 和 Matplotlib。每一步先注入包、再读取服务前的队列、按各节点名额进行 FIFO 转发，最后记录总队列、桥接队列和送达数。两群各 100 节点，每个拓扑共 680 条边。每步转发名额总数固定为 200，路径至多比最短路多两跳。 [仿真代码](../simulation.mjs) · [拓扑生成](../topology.mjs) · [分流规划](../path-capacity-bound.mjs)

## 如何复现

从 CommFlow 仓库根目录运行下列命令。运行器跳过已有成功执行。指定重跑会新增执行后缀。

```powershell
node .\community-queues\experiments\plan-headroom.mjs
node .\community-queues\demand-shift.mjs --headroom
node .\community-queues\experiments\analyze-headroom.mjs
node .\community-queues\experiments\plan-ring-robust.mjs
node .\community-queues\demand-shift.mjs --ring-robust
node .\community-queues\experiments\analyze-ring-robust.mjs
node .\community-queues\experiments\demand-profiles.mjs
node .\community-queues\demand-shift.mjs --profiles
node .\community-queues\experiments\analyze-demand-profiles.mjs
node .\community-queues\experiments\plan-early-warning.mjs
node .\community-queues\demand-shift.mjs --early-warning
node .\community-queues\experiments\analyze-early-warning.mjs
node .\community-queues\demand-shift.mjs --rerun E009-R0004
```

批次目录保存运行源码、方案、输入和 SHA-256，还有各拓扑的热点、转发名额及两套归档路径比例。单次执行记录保留配置、种子、命令、版本、时间和输出校验和。分析检查逐步数据包守恒、输出校验和，以及配对策略换路前的队列轨迹。分析以每个配置最早的成功执行为准。 [E011 事前方案](E011-headroom.md) · [E011 运行清单](planned-runs-E011.csv)

## 三层重复性

| 要回答的问题 | 做法 | 当前证据 |
|---|---|---|
| 同一配置能否得到同样的输出？ | 固定拓扑、热区、到达和路径抽样种子，重播同一运行。 | E009-R0004 的 A02 与 A01 的逐步队列和指标文件 SHA-256 分别一致。此项是单个运行的确定性核验。 |
| 结果会不会被个别幸运种子主导？ | 换拓扑、到达和路径抽样种子。比较策略时使用同一批包。 | E011 用 12 个新拓扑种子、每条件 3 次独立到达及路径抽样，按整个拓扑种子估计区间。两档跨边共享生成种子。 |
| 换群内拓扑还能成立吗？ | E012 将优先连接的群内骨架换成环形骨架加随机连线，保留规模、跨边和转发规则。 | E012 使用 12 个新种子及两档跨边，另加兼顾两种需求的固定分流。真实拓扑、公开流量轨迹与在线需求估计仍待验证。 |

同一次需求突变中的 1,440 次执行包含多个负载、策略和随机重复。统计推断以 12 个拓扑种子为分组单位。E008–E010 提供探索证据，E011 方案和运行号在取得 E011 输出前固定。论文宜同时报告区间、不同队列分块的敏感性和未检出的执行数。立即换路和容量预测都使用已知的突变后需求，论文可将其表述为已知需求时的参照。 [仿真研究设计与随机重复](https://doi.org/10.1002/sim.8086) · [ACM SIGSIM 工件评估说明](https://sigsim.acm.org/conf/pads/2024/blog/artifact-evaluation/)

E012 的固定策略事先知道 A、B 两种可能需求。仿真前从 101 个候选权重中选定一个，两段都使用同一组分流比例。策略在网上运行时无需知道什么时候突变。逐场景用同一到达流比较旧分流、立即、延后及固定兼顾分流。 [E012 事前方案](E012-ring-robust.md) · [E012 运行清单](planned-runs-E012.csv)

E013 使用五种需求轨迹。在线组按已结束的 200 步窗口做判断，并把切换时点写入运行指标。预测分析中的滚动利用率使用已知需求轨迹。 [E013 事前方案](E013-demand-profiles.md) · [E013 运行清单](planned-runs-E013.csv)

E015 的阈值仅用 E013 的校准子集设置。分析脚本先保存模型系数、标准化参数、阈值和开发执行号，再读取独立测试记录。测试重建实际到达序列并核对哈希。队列和需求特征只读告警时点以前的窗口。 [E015 事前方案](E015-early-warning.md) · [E015 运行清单](planned-runs-E015.csv)

## E014 公开矩阵回放

使用 Python 3.11 与固定的 NumPy 2.2.6、SciPy 1.15.3。SNDlib 两份输入由脚本校验 SHA-256。从仓库根目录运行以下命令。

~~~powershell
$dataDir = Join-Path (Get-Location) 'community-queues/experiments/public-data'
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
curl.exe --fail --location --output (Join-Path $dataDir 'abilene-sndlib-native.tgz') 'https://sndlib.put.poznan.pl/download/directed-abilene-zhang-5min-over-6months-ALL-native.tgz'
curl.exe --fail --location --output (Join-Path $dataDir 'abilene-topology.txt') 'https://sndlib.put.poznan.pl/download/sndlib-networks-native/abilene.txt'
$depsDir = Join-Path $dataDir '.e014-runtime'
python -m pip install --target $depsDir numpy==2.2.6 scipy==1.15.3
$env:PYTHONPATH = $depsDir
python .\community-queues\experiments\replay-abilene.py
~~~

训练段先于留出测试段。输入是按 5 分钟汇总的真实源宿需求，排队结果来自有向链路流体模型。发布者省略的零需求按零读取，缺失的整窗保留为时间间隔缺口。压缩档无需解包到磁盘。公开数据引用按数据发布页执行。 [E014 事前方案](E014-abilene-replay.md) · [Abilene 数据格式](https://sndlib.put.poznan.pl/download/abilene-rm.txt)

