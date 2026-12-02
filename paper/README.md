# 论文与复现材料

[论文源稿](../paper-draft.md) · [排版稿](../output/pdf/CommFlow-manuscript.pdf) · [参考文献库](references.bib) · [相关工作](../related-work.md)

## 生成图表和论文

需要 Python 3.11、NumPy、Matplotlib、Pandoc 和带有 ctex 的 XeLaTeX。论文排版配置使用 Windows 中文字体，制图使用 TeX Live 中的 Fandol 字体。以下命令从仓库根目录执行。若用其他中文字体，可把文件路径传给图表脚本的 --font 选项。

~~~powershell
$font = kpsewhich FandolHei-Regular.otf
python .\paper\plot_figures.py --font $font
.\paper\build.ps1
~~~

同一个脚本从已归档的队列轨迹和统计结果生成 PNG 与矢量 PDF。图 1 取种子 101、80 条跨边、每步 16 包和首次路径抽样的五条轨迹，用于说明时间尺度。图 2–4 使用各实验的汇总统计。PDF 的引文和参考文献由 Pandoc 根据同一份 BibTeX 自动生成。该文件也可导入 Zotero。

## 归档内容

- 稿件、制图与排版脚本、可编辑文献库，以及用于论文的图和排版 PDF。
- E001–E015 的代码、实验方案、运行清单、各轮正式分析结果，以及重绘图 1 所需的五条原始轨迹。
- 论文引用的批次状态和复跑步骤。完整的逐包运行和路径树可以按清单重新生成。
- Abilene 发布材料保留论文中使用的汇总统计。复现步骤从 SNDlib 下载带校验值的输入，再生成 E014 汇总页指向的逐窗表、拓扑和路径明细。相应数据遵循 SNDlib 许可证。 [数据许可](https://sndlib.put.poznan.pl/LICENSE.txt)

[实验台账](../community-queues/experiments/README.md) · [仿真与数据复现](../community-queues/experiments/reproducibility.md)

