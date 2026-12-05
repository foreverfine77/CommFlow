from __future__ import annotations

import argparse
import re
import subprocess
from copy import deepcopy
from itertools import count
from pathlib import Path
from tempfile import TemporaryDirectory

from docx import Document
from docx.enum.style import WD_STYLE_TYPE
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_TAB_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Mm, Pt, RGBColor

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "output" / "docx" / "CommFlow-manuscript.docx"
REFERENCE = re.compile(r"(?P<visual>图|表)\s+(?P<visual_number>[1-9]\d*)|式\s*\((?P<eq_number>[1-9]\d*)\)")
SOURCE_LINKS = re.compile(
    r" +\[[^\]\n]+\]\(community-queues/[^)\n]+\)"
    r"(?: +· +\[[^\]\n]+\]\(community-queues/[^)\n]+\))*"
)


def element(tag, **values):
    node = OxmlElement(tag)
    for key, value in values.items():
        node.set(qn("w:" + key), str(value))
    return node


def field(paragraph, instruction, display):
    paragraph.add_run()._r.append(element("w:fldChar", fldCharType="begin"))
    code = OxmlElement("w:instrText")
    code.set(qn("xml:space"), "preserve")
    code.text = f" {instruction} "
    paragraph.add_run()._r.append(code)
    paragraph.add_run()._r.append(element("w:fldChar", fldCharType="separate"))
    paragraph.add_run(str(display))
    paragraph.add_run()._r.append(element("w:fldChar", fldCharType="end"))


def add_number(paragraph, sequence, key, serial, bookmark_id):
    paragraph._p.append(element("w:bookmarkStart", id=bookmark_id, name=key))
    field(paragraph, f"SEQ {sequence} \\* ARABIC", serial)
    paragraph._p.append(element("w:bookmarkEnd", id=bookmark_id))


def typography(style, size, east_asia="SimSun"):
    style.font.name = "Times New Roman"
    style.font.size = Pt(size)
    style.font.color.rgb = RGBColor.from_string("000000")
    fonts = style.element.get_or_add_rPr().get_or_add_rFonts()
    for attribute in ("asciiTheme", "hAnsiTheme", "eastAsiaTheme", "cstheme"):
        fonts.attrib.pop(qn("w:" + attribute), None)
    for attribute, family in (("ascii", "Times New Roman"), ("hAnsi", "Times New Roman"),
                              ("cs", "Times New Roman"), ("eastAsia", east_asia)):
        fonts.set(qn("w:" + attribute), family)


def style_document(doc):
    if "Footer" not in doc.styles:
        doc.styles.add_style("Footer", WD_STYLE_TYPE.PARAGRAPH).base_style = doc.styles["Normal"]
    section = doc.sections[0]
    section.page_width = Mm(210)
    section.page_height = Mm(297)
    section.top_margin = Mm(24)
    section.bottom_margin = Mm(22)
    section.left_margin = section.right_margin = Mm(25)
    section.footer_distance = Mm(11)

    for name in ("Normal", "Body Text", "First Paragraph", "Abstract", "Abstract Title",
                 "English Title", "English Abstract", "Title", "Captioned Figure",
                 "Image Caption", "Table Caption", "Bibliography", "Table Text", "Footer"):
        if name in doc.styles:
            typography(doc.styles[name], 11)

    for name in ("Normal", "Body Text", "First Paragraph"):
        style = doc.styles[name]
        spacing = style.paragraph_format
        spacing.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
        spacing.first_line_indent = Pt(22)
        spacing.space_before = Pt(0)
        spacing.space_after = Pt(5)
        spacing.line_spacing = 1.23

    for level, size in [(1, 14), (2, 12)]:
        heading = doc.styles[f"Heading {level}"]
        typography(heading, size, "SimHei")
        heading.font.bold = True
        heading.paragraph_format.space_before = Pt(11 if level == 1 else 8)
        heading.paragraph_format.space_after = Pt(5)
        heading.paragraph_format.keep_with_next = True

    for name, size, bold, east_asia in [
        ("Title", 19, True, "SimHei"),
        ("English Title", 12, True, "SimSun"),
        ("Abstract Title", 11, True, "SimHei"),
        ("Abstract", 10.5, False, "SimSun"),
        ("English Abstract", 10.5, False, "SimSun"),
        ("Image Caption", 10, False, "SimSun"),
        ("Table Caption", 10, True, "SimSun"),
        ("Bibliography", 10, False, "SimSun"),
        ("Footer", 10, False, "SimSun"),
    ]:
        if name not in doc.styles:
            continue
        style = doc.styles[name]
        typography(style, size, east_asia)
        style.font.bold = bold
        style.font.italic = False
        style.paragraph_format.line_spacing = 1.12
        style.paragraph_format.first_line_indent = Pt(0)

    for name in ("Title", "English Title", "Abstract Title"):
        if name not in doc.styles:
            continue
        style = doc.styles[name]
        style.paragraph_format.alignment = WD_ALIGN_PARAGRAPH.CENTER
        style.paragraph_format.keep_with_next = True
        style.paragraph_format.space_before = Pt(5 if name == "English Title" else 0)
        style.paragraph_format.space_after = Pt(8 if name == "Title" else 5)
        props = style.element.get_or_add_pPr()
        for border in props.findall(qn("w:pBdr")):
            props.remove(border)

    for name in ("Abstract", "English Abstract"):
        if name not in doc.styles:
            continue
        p = doc.styles[name].paragraph_format
        p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY if name == "Abstract" else WD_ALIGN_PARAGRAPH.LEFT
        p.first_line_indent = Pt(21) if name == "Abstract" else Pt(0)
        p.space_after = Pt(5)
    for name in ("Image Caption", "Table Caption"):
        p = doc.styles[name].paragraph_format
        p.space_before = Pt(4)
        p.space_after = Pt(6)
        p.keep_together = True
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        p.keep_with_next = name == "Table Caption"

    bibliography = doc.styles["Bibliography"].paragraph_format
    bibliography.alignment = WD_ALIGN_PARAGRAPH.LEFT
    bibliography.left_indent = Mm(9)
    bibliography.first_line_indent = -Mm(9)
    bibliography.tab_stops.add_tab_stop(Mm(9))
    bibliography.space_after = Pt(4)
    bibliography.keep_together = True

    footer = section.footer.paragraphs[0]
    footer.style = doc.styles["Footer"]
    footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
    footer.paragraph_format.first_line_indent = Pt(0)
    field(footer, "PAGE", 1)
    if doc.settings.element.find(qn("w:updateFields")) is None:
        doc.settings.element.append(element("w:updateFields", val="true"))


def format_table(table, doc):
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    proportions = {
        3: (0.20, 0.40, 0.40),
        4: (0.23, 0.25, 0.25, 0.27),
        5: (0.23, 0.22, 0.16, 0.21, 0.18),
    }.get(len(table.columns), (1 / len(table.columns),) * len(table.columns))
    widths = [Mm(160 * portion) for portion in proportions]
    for column, width in zip(table.columns, widths):
        column.width = width
    props = table._tbl.tblPr
    existing = props.find(qn("w:tblBorders"))
    if existing is not None:
        props.remove(existing)
    borders = element("w:tblBorders")
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        active = edge in ("top", "bottom")
        borders.append(element("w:" + edge, val="single" if active else "nil",
                               sz=6, color="404040"))
    props.append(borders)
    margins = element("w:tblCellMar")
    for edge, size in [("top", 70), ("bottom", 70), ("left", 110), ("right", 110)]:
        margins.append(element("w:" + edge, w=size, type="dxa"))
    props.append(margins)

    for index, row in enumerate(table.rows):
        row_props = row._tr.get_or_add_trPr()
        row_props.append(element("w:cantSplit"))
        if index == 0:
            row_props.append(element("w:tblHeader", val="true"))
        for col, cell in enumerate(row.cells):
            cell.width = widths[col]
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            if index == 0:
                rule = element("w:tcBorders")
                rule.append(element("w:bottom", val="single", sz=4, color="707070"))
                cell._tc.get_or_add_tcPr().append(rule)
            for paragraph in cell.paragraphs:
                if "Table Text" in doc.styles:
                    paragraph.style = doc.styles["Table Text"]
                layout = paragraph.paragraph_format
                layout.first_line_indent = Pt(0)
                layout.space_after = Pt(0)
                layout.space_before = Pt(0)
                layout.line_spacing = 1.12
                layout.keep_with_next = index == 0 or (len(table.rows) <= 5 and index < len(table.rows) - 1)
                paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER if col == 0 else WD_ALIGN_PARAGRAPH.LEFT
                for run in paragraph.runs:
                    run.bold = index == 0
                    run.font.size = Pt(10.5)


def add_caption(paragraph, kind, index, bookmark_ids):
    text = paragraph.text
    paragraph.clear()
    label, prefix = ("图", "fig") if kind == "Figure" else ("表", "tbl")
    paragraph.add_run(label + " ")
    key = f"{prefix}{index}"
    add_number(paragraph, kind, key, index, next(bookmark_ids))
    paragraph.add_run("　" + text)
    return key


def format_equation(paragraph, math, index, bookmark_ids):
    native = [deepcopy(node) for node in math.findall(qn("m:oMath"))]
    if not native:
        raise ValueError("Expected an editable OMML equation")
    paragraph.clear()
    paragraph.alignment = WD_ALIGN_PARAGRAPH.LEFT
    spacing = paragraph.paragraph_format
    spacing.first_line_indent = Pt(0)
    spacing.space_before = Pt(4)
    spacing.space_after = Pt(5)
    spacing.keep_together = True
    spacing.keep_with_next = False
    spacing.tab_stops.clear_all()
    spacing.tab_stops.add_tab_stop(Mm(80), WD_TAB_ALIGNMENT.CENTER)
    spacing.tab_stops.add_tab_stop(Mm(160), WD_TAB_ALIGNMENT.RIGHT)
    paragraph.add_run().add_tab()
    for equation in native:
        paragraph._p.append(equation)
    paragraph.add_run().add_tab()
    paragraph.add_run("(")
    key = f"eq{index}"
    add_number(paragraph, "Equation", key, index, next(bookmark_ids))
    paragraph.add_run(")")
    return key


def add_crossrefs(doc, targets, excluded):
    seen = set()
    for paragraph in doc.paragraphs:
        if paragraph._p in excluded or paragraph.style.name in ("Bibliography", "Title"):
            continue
        runs = paragraph.runs
        positions = []
        offset = 0
        for run in runs:
            positions.append(offset)
            offset += len(run.text)
        matches = list(REFERENCE.finditer("".join(run.text for run in runs)))
        replacements = {}
        for match in matches:
            group = "visual_number" if match.group("visual") else "eq_number"
            start, end = match.span(group)
            index = next(i for i, run in enumerate(runs) if positions[i] <= start < positions[i] + len(run.text))
            if end > positions[index] + len(runs[index].text):
                raise ValueError("A cross-reference number spans more than one Word run")
            number = int(match.group(group))
            prefix = {"图": "fig", "表": "tbl"}.get(match.group("visual"), "eq")
            key = f"{prefix}{number}"
            if key not in targets:
                raise ValueError(f"Cross-reference to missing target: {key}")
            replacements.setdefault(index, []).append((start - positions[index], end - positions[index], key, number))
            seen.add(key)

        for index, references in replacements.items():
            run = runs[index]
            text = run.text
            scratch = doc.add_paragraph()
            previous = 0
            for start, end, key, number in references:
                if start > previous:
                    scratch.add_run(text[previous:start])
                field(scratch, f"REF {key} \\h", number)
                previous = end
            if previous < len(text):
                scratch.add_run(text[previous:])
            for child in list(scratch._p):
                if run._r.rPr is not None:
                    child.insert(0, deepcopy(run._r.rPr))
                run._r.addprevious(child)
            run._r.getparent().remove(run._r)
            scratch._p.getparent().remove(scratch._p)
    if seen != targets:
        raise ValueError(f"Unreferenced numbered items: {sorted(targets - seen)}")


def prepare_docx(raw, output):
    doc = Document(raw)
    style_document(doc)
    paragraphs = list(doc.paragraphs)
    abstract = next(paragraph for paragraph in paragraphs if paragraph.style.name == "Abstract Title")
    abstract.clear()
    abstract.add_run("摘要")
    keywords = paragraphs[paragraphs.index(abstract) + 2]
    keywords.paragraph_format.first_line_indent = Pt(0)
    keywords.paragraph_format.space_before = Pt(2)
    keywords.paragraph_format.space_after = Pt(8)
    for shape in doc.inline_shapes:
        width = min(shape.width, Mm(156))
        shape.height = round(shape.height * width / shape.width)
        shape.width = width

    used = [int(node.get(qn("w:id"))) for node in doc.element.xpath(".//w:bookmarkStart")]
    start = max(used, default=0) + 1
    bookmark_ids = count(start)
    counters = {"Figure": 0, "Table": 0, "Equation": 0}
    targets = set()
    excluded = set()
    for paragraph in paragraphs:
        style = paragraph.style.name
        if style == "Captioned Figure":
            spacing = paragraph.paragraph_format
            spacing.first_line_indent = Pt(0)
            spacing.space_before = Pt(3)
            spacing.space_after = Pt(0)
            spacing.keep_with_next = True
            paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
        if style in ("Image Caption", "Table Caption"):
            kind = "Figure" if style == "Image Caption" else "Table"
            counters[kind] += 1
            targets.add(add_caption(paragraph, kind, counters[kind], bookmark_ids))
            excluded.add(paragraph._p)
        math = paragraph._p.find(qn("m:oMathPara"))
        if math is not None:
            counters["Equation"] += 1
            targets.add(format_equation(paragraph, math, counters["Equation"], bookmark_ids))
            excluded.add(paragraph._p)

    for table in doc.tables:
        format_table(table, doc)
    if counters["Figure"] != len(doc.inline_shapes) or counters["Table"] != len(doc.tables):
        raise ValueError(f"Unexpected numbered item coverage: {counters}")
    add_crossrefs(doc, targets, excluded)

    references = [paragraph.text for paragraph in doc.paragraphs if paragraph.style.name == "Bibliography"]
    if not references or [int(re.match(r"\[(\d+)\]", row)[1]) for row in references] != list(range(1, len(references)+1)):
        raise ValueError("Bibliography must be numbered consecutively")
    doc.core_properties.author = ""
    doc.core_properties.last_modified_by = ""
    doc.save(output)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=OUT)
    output = parser.parse_args().output.resolve()
    temp = ROOT / "tmp" / "word"
    temp.mkdir(parents=True, exist_ok=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="pandoc-", dir=temp) as subdir:
        source = Path(subdir) / "manuscript.md"
        raw = Path(subdir) / "source.docx"
        source.write_text(SOURCE_LINKS.sub("", (ROOT / "paper-draft.md").read_text(encoding="utf-8")), encoding="utf-8")
        subprocess.run(
            ["pandoc", str(source), "--standalone", "--number-sections", "--citeproc",
             "--bibliography=paper/references.bib", "--csl=paper/styles/ieee.csl",
             "--metadata=link-citations:true", "--resource-path=.", "-o", str(raw)],
            cwd=ROOT, check=True,
        )
        prepare_docx(raw, output)
    print(output)


if __name__ == "__main__":
    main()
