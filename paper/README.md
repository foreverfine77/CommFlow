# 论文与复现材料

[中文 Word 稿](../output/docx/CommFlow-中文论文稿.docx) · [论文源稿](../paper-draft.md) · [中文 PDF](../output/pdf/CommFlow-paper-zh.pdf) · [参考文献库](references.bib) · [相关工作](../related-work.md)

## 生成图表和论文

从仓库根目录执行以下命令。图表需要 Python、NumPy 和 Matplotlib，图中的中文用宋体，英文和数字用 Times New Roman。Word 版需要 Pandoc 和 python-docx。

~~~powershell
python .\paper\plot_reserve_react.py
python .\paper\plot_cost_schematic.py
python .\paper\build_word.py --output output/docx/CommFlow-中文论文稿.docx
~~~

正文图使用逐包实验的四阶段队列面积、独立拓扑的容量余量及机制消融结果。PDF 构建使用矢量图；Markdown 中保留同版 PNG 供预览与 Word 构建使用。附录提供 Abilene 构成效应图和对应表格。

## 复现论文对照

需要 Node.js 和可导入 SciPy 的 Python 3。在仓库根目录运行以下命令。如果 `python` 对应其他环境，可以通过 `COMMFLOW_PYTHON` 指向已安装 SciPy 的 Python 可执行文件。

~~~powershell
node .\community-queues\experiments\validate-reserve-react.mjs strong
node .\community-queues\experiments\validate-reserve-react.mjs mild
node .\community-queues\experiments\validate-reserve-react.mjs validation
node .\community-queues\experiments\validate-reserve-react.mjs spread
node .\community-queues\experiments\validate-reserve-react.mjs ablation
python .\paper\plot_reserve_v6.py
pandoc paper-draft.md --standalone --number-sections --metadata-file=paper/pdf.yaml --bibliography=paper/references.bib --citeproc --lua-filter=paper/number-equations.lua --pdf-engine=xelatex --resource-path=. --output=output/pdf/CommFlow-reserve-or-react-v6.pdf
~~~

脚本按场景复现已有对照。消融包含热点错配、回切窗口、复原时回切、一次规划、三档 HYB 分流比例，以及两条用于制图的逐步轨迹。[强漂移](../community-queues/experiments/follow-up-results/reserve-react-strong-v5.json) · [温和漂移](../community-queues/experiments/follow-up-results/reserve-react-mild-v5.json) · [独立拓扑](../community-queues/experiments/follow-up-results/reserve-react-validation-v5.json) · [五热点](../community-queues/experiments/follow-up-results/reserve-react-spread-v5.json) · [消融](../community-queues/experiments/follow-up-results/reserve-react-ablation-v6.json)

早期双社团示意图的静态稿与离线网页使用同一份 Three.js 场景。修改节点或示意路径后，可用以下命令重新生成。

~~~powershell
New-Item -ItemType Directory -Force tmp/three | Out-Null
curl.exe -fLsS https://cdn.jsdelivr.net/npm/three@0.180.0/build/three.core.js -o tmp/three/three.core.mjs
curl.exe -fLsS https://cdn.jsdelivr.net/npm/three@0.180.0/LICENSE -o tmp/three/three-LICENSE.txt
node paper/build_community_flow.mjs tmp/three/three.core.mjs tmp/three/three-LICENSE.txt
python paper/plot_community_flow.py --font "$env:WINDIR\Fonts\simsun.ttc" --latin-font "$env:WINDIR\Fonts\times.ttf"
~~~

在新版浏览器中打开 output/community-flow/community-flow.html，可同步旋转左右两个场景。

修改图表或公式顺序后，在 Word 中按 Ctrl+A、F9 刷新编号和交叉引用。修改引文或参考文献时，可更新源稿和 BibTeX 后重新构建，也可在 Word 中同时修改正文引文和文末条目。A4 稿件采用 GB/T 7713.2—2022 的结构与题注规则，并用 IEEE 的顺序编号和参考文献样式。[GB/T 7713.2—2022](https://openstd.samr.gov.cn/bzgk/std/newGbInfo?hcno=0B963916637B8F34B295FCF4A51A1BE5) · [IEEE Editorial Style Manual](https://journals.ieeeauthorcenter.ieee.org/create-your-ieee-journal-article/create-the-text-of-your-article/ieee-editorial-style-manual/)

## 归档内容

- 稿件、制图与排版脚本、可编辑文献库，以及用于论文的图和排版 PDF。
- E001–E015 的代码、实验方案、运行清单、各轮正式分析结果，以及重绘图 1 所需的五条原始轨迹。
- 论文引用的批次状态和复跑步骤。完整的逐包运行和路径树可以按清单重新生成。
- Abilene 发布材料保留论文中使用的汇总统计。复现步骤从 SNDlib 下载带校验值的输入，再生成 E014 汇总页指向的逐窗表、拓扑和路径明细。相应数据遵循 SNDlib 许可证。 [数据许可](https://sndlib.put.poznan.pl/LICENSE.txt)

[实验台账](../community-queues/experiments/README.md) · [仿真与数据复现](../community-queues/experiments/reproducibility.md)

