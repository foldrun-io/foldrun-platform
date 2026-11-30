---
name: docx
description: Make or change Word documents (.docx) with python-docx — headings and styles, lists, tables, images, page size and margins, headers and footers — and edit a document someone gave you without losing its formatting. Use when the deliverable is a Word file (a report, letter, contract draft, proposal, template), or when an existing .docx must be filled in or changed.
license: FSL-1.1-ALv2
metadata:
  maintainer: foldrun
  checked: "2026-11-30"
---

# Word documents with python-docx

A good .docx is built from the document's **styles** (Title, Heading 1,
List Bullet, the table style), not from hand-set fonts on every paragraph:
then the reader's navigation pane, table of contents and "change the font
everywhere" all work.

When foldrun's planned `generate` tool ships (FOL-288), it becomes the
default for a standard document from markdown; this skill stays for
anything it cannot express (an existing file's styles, exact layout, edits).

## Before you start

- **Packages**, declared by the agent:

  ```yaml
  runtime:
    packages: ["python-docx==1.2.0"]
  ```

  or mid-step with the `install` tool (`install(pip, [python-docx==1.2.0])`).
  python-docx is MIT. It imports as `docx`.
- **Reading a document** for its words: the `text` tool (`extract_text`)
  reads DOCX, PDF and scans. Use python-docx when you need its structure.
- Write the result under `workspace/storage/…`.
- python-docx cannot render a page. To look at the result, convert it to PDF
  with LibreOffice when it is on the machine
  (`soffice --headless --convert-to pdf report.docx`), then read the PDF's
  pages as images or text.

## Recipe: a report from scratch

```python file=make.py
from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK
from docx.shared import Cm, Pt, RGBColor

doc = Document()
section = doc.sections[0]
section.page_width, section.page_height = Cm(21.0), Cm(29.7)      # A4; Letter is 21.59 x 27.94
for side in ("left_margin", "right_margin", "top_margin", "bottom_margin"):
    setattr(section, side, Cm(2.2))

doc.styles["Normal"].font.name = "Calibri"
doc.styles["Normal"].font.size = Pt(11)
doc.styles["Heading 1"].font.color.rgb = RGBColor(0x1F, 0x4E, 0x78)
doc.core_properties.title = "Quarterly report"
doc.core_properties.author = "Operations"

doc.add_heading("Quarterly report", level=0)                     # level 0 = the Title style
intro = doc.add_paragraph("Prepared for the board. ")
intro.add_run("Figures are unaudited.").italic = True

doc.add_heading("Summary", level=1)
for point in ("Revenue rose 12%", "Two new regions opened", "Churn held at 3%"):
    doc.add_paragraph(point, style="List Bullet")

doc.add_heading("By region", level=1)
data = [("Region", "Revenue", "Change"), ("North", "$29,400", "+8%"), ("South", "$23,275", "+15%")]
table = doc.add_table(rows=len(data), cols=len(data[0]), style="Light Grid Accent 1")
table.alignment = WD_TABLE_ALIGNMENT.CENTER
for r, row in enumerate(data):
    for c, value in enumerate(row):
        cell = table.cell(r, c)
        cell.text = value
        if c > 0:
            cell.paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.RIGHT     # numbers line up on the right
for cell in table.rows[0].cells:
    cell.paragraphs[0].runs[0].bold = True

doc.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
doc.add_heading("Appendix", level=1)
doc.add_paragraph("Method notes.")

footer = section.footer.paragraphs[0]
footer.text = "Quarterly report — internal"
footer.alignment = WD_ALIGN_PARAGRAPH.CENTER

doc.save("report.docx")
print("wrote report.docx")
```

More you will reach for:

- **Images**: `doc.add_picture("chart.png", width=Cm(15))`; keep the width
  inside the text area (page width minus both margins). A caption is a
  paragraph after it in the `Caption` style.
- **Numbered lists**: style `List Number`. A second level:
  `List Bullet 2` / `List Number 2`.
- **Landscape pages**: add a section (`doc.add_section()`), set
  `section.orientation = WD_ORIENT.LANDSCAPE` (from `docx.enum.section`) and
  swap its `page_width` and `page_height`.
- **Table column widths**: set `cell.width` on every cell of the column;
  Word reads the cells, not the column.
- **A style the default template lacks** (`Light Grid Accent 1` and
  friends exist in python-docx's default template; another file's may
  not): check `[s.name for s in doc.styles]` before naming one.
- **Page numbers and a table of contents** are Word fields that python-docx
  does not write. Say so, or start from a template .docx that already has
  them, and open it with `Document("template.docx")`.

## Editing a document someone gave you

Work on a copy and keep their formatting. The text of a paragraph is split
into **runs** (stretches of the same formatting), and `paragraph.text = …`
replaces all of them with one plain run: bold, links and fonts in that
paragraph are gone. Change runs instead:

```python file=edit.py
import sys
from docx import Document
from docx.oxml.ns import qn

def replace(paragraph, old, new, skipped):
    """Replace text inside the text nodes (w:t) themselves.

    Setting run.text would rebuild the whole run and drop what else it holds
    (a field, a drawing, a tab), so only the text node changes. Matches that
    cross from one text node to the next (a change of formatting, a link) are
    counted before anything changes, left alone, and reported."""
    total = paragraph.text.count(old)
    if total == 0:
        return 0
    # The visible text only: runs and links, the same set paragraph.text
    # reads; a tracked insertion or deletion (w:ins, w:del) is left alone.
    runs = paragraph._p.xpath("./w:r | ./w:hyperlink/w:r")
    nodes = [t for r in runs for t in r.findall(qn("w:t")) if t.text and old in t.text]
    inside = sum(t.text.count(old) for t in nodes)
    for t in nodes:
        t.text = t.text.replace(old, new)
    if inside < total:
        skipped.append(paragraph.text[:80])
    return inside

def every_paragraph(doc):
    """Each paragraph once: a merged cell or a linked header shows up again."""
    seen = set()
    def all_of_them():
        yield from doc.paragraphs
        for table in doc.tables:
            for row in table.rows:
                for cell in row.cells:
                    yield from cell.paragraphs
        for section in doc.sections:
            yield from section.header.paragraphs
            yield from section.footer.paragraphs
    for p in all_of_them():
        if id(p._p) not in seen:
            seen.add(id(p._p))
            yield p

source, target, old, new = sys.argv[1:5]
doc = Document(source)
skipped = []
count = sum(replace(p, old, new, skipped) for p in every_paragraph(doc))
doc.save(target)
print(f"{count} replacement(s) -> {target}")
for text in skipped:
    print(f"not replaced (crosses formatting): {text!r}")
sys.exit(1 if skipped else 0)
```

`python edit.py report.docx report-v2.docx "internal" "confidential"`.
Report the count and every "not replaced" line: there the words cross a
change of formatting (half bold, a link), and the safe fix is by hand, run
by run, after reading `[(r.text, r.bold, r.italic) for r in p.runs]`.
Change text nodes, as `replace` does, never `run.text = …` on a run that
holds a field or a picture: that rebuilds the run without them. Zero
means the text was not found (it may sit in a text box or a field, which
python-docx does not reach). Nested tables need the
same walk inside `cell.tables`.

To add content in their style, read the names they use
(`{p.style.name for p in doc.paragraphs}`) and use those, not new ones.
python-docx 1.2 can add comments (`doc.add_comment(runs, text=…, author=…)`)
but not tracked changes; if the person needs their edits tracked, say so
rather than silently rewriting.

## Check it

Open the result again with python-docx and print what matters: each
paragraph's style and first words, every table's cells, the section's page
size. Compare with what was asked. If LibreOffice is there, convert to PDF
and look at the pages (`text` tool or as images) for overflowing tables and
images, empty pages and wrong breaks.
