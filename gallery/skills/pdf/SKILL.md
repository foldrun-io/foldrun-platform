---
name: pdf
description: Make PDFs (from HTML through Chromium, or drawn with ReportLab), and work on existing ones — merge, split, rotate, fill a form, read text and tables — with pypdf and pdfplumber. Use when the deliverable is a PDF (a report, invoice, certificate, printable page) or when PDF files must be combined, cut up, filled in or read.
license: FSL-1.1-ALv2
metadata:
  maintainer: foldrun
  checked: "2026-11-30"
---

# PDFs

Pick the tool by the job:

| job | use | licence |
|---|---|---|
| a designed document (report, invoice, anything with layout) | HTML + CSS, printed by Chromium (Playwright) | Apache-2.0 |
| a PDF drawn from data, no browser | ReportLab | BSD |
| merge, split, rotate, fill forms, metadata, encrypt | pypdf | BSD-3-Clause |
| text and tables out of a PDF | pdfplumber | MIT |
| text out of a scan, or a quick read | the `text` tool (`extract_text`): OCR included, no code | — |

**Never use PyMuPDF (`fitz`) or anything built on it**: it is AGPL, which
foldrun does not ship or recommend. The libraries above cover its jobs.

When foldrun's planned `generate` tool ships (FOL-288), it becomes the
default for a standard PDF from markdown; this skill stays for anything it
cannot express and for work on existing PDFs.

## Before you start

- **Packages**, declared by the agent (only the ones it uses):

  ```yaml
  runtime:
    packages: ["reportlab==5.1.2", "pypdf==7.2.0", "pdfplumber==0.11.11"]
  ```

  or the `install` tool mid-step.
- **Chromium on the platform**: the runner image with browsers carries
  Playwright and its Chromium. A step runs on it when the agent has `code`
  (Bash) and its own instructions name Playwright (say "print PDFs with
  Playwright" in the agent's prose); a `web` grant alone may put the step
  on a smaller image whose browsing happens in a separate browser pod. Use
  that copy (`require("playwright")` from a `.cjs` script): installing
  another Playwright version brings a client whose browsers are not there
  ("Executable doesn't exist").
- Write results under `workspace/storage/…`.

## Recipe: HTML to PDF with Chromium

Write the page as plain HTML and CSS: `@page { size: A4; margin: 18mm }`
(or `Letter`, or `297mm 210mm` for landscape), `break-before: page` where a
new page must start, `break-inside: avoid` on tables and figures, fonts
installed or embedded with `@font-face` from a local file. Then print it:

```js file=html2pdf.cjs
// node html2pdf.cjs page.html out.pdf
const path = require("node:path");
const { chromium } = require("playwright");

(async () => {
  const [input, output] = process.argv.slice(2);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto("file://" + path.resolve(input), { waitUntil: "networkidle" });
    await page.pdf({
      path: output,
      preferCSSPageSize: true,          // the page size and margins come from @page
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: '<div style="font-size:8px;width:100%;text-align:center">' +
        '<span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    });
    console.log("wrote", output);
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
```

Load nothing from the internet in the page (images, fonts, scripts as local
files): the sandbox may not reach it, and a print waits for it.

## Recipe: a PDF drawn with ReportLab

```python file=make.py
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.lib.units import cm
from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

styles = getSampleStyleSheet()

def page_number(canvas, doc):
    canvas.saveState()
    canvas.setFont("Helvetica", 8)
    canvas.drawRightString(A4[0] - 2 * cm, 1.2 * cm, f"Page {doc.page}")
    canvas.restoreState()

doc = SimpleDocTemplate("invoice.pdf", pagesize=A4, leftMargin=2 * cm, rightMargin=2 * cm,
                        topMargin=2 * cm, bottomMargin=2 * cm, title="Invoice 1042", author="Example Ltd")
rows = [["Item", "Qty", "Unit", "Amount"],
        ["Design work", "12", "$90.00", "$1,080.00"],
        ["Hosting (1 year)", "1", "$240.00", "$240.00"],
        ["", "", "Total", "$1,320.00"]]
table = Table(rows, colWidths=[8 * cm, 2 * cm, 3 * cm, 3.5 * cm], repeatRows=1)
table.setStyle(TableStyle([
    ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#1F4E78")),
    ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
    ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
    ("ALIGN", (1, 0), (-1, -1), "RIGHT"),
    ("LINEBELOW", (0, 0), (-1, -2), 0.25, colors.grey),
    ("FONTNAME", (2, -1), (-1, -1), "Helvetica-Bold"),
]))
story = [Paragraph("Invoice 1042", styles["Title"]),
         Paragraph("Billed to: Example Pty Ltd, 1 Sample St", styles["Normal"]),
         Spacer(1, 0.6 * cm), table, PageBreak(),
         Paragraph("Terms", styles["Heading2"]), Paragraph("Payment within 14 days.", styles["Normal"])]
doc.build(story, onFirstPage=page_number, onLaterPages=page_number)
print("wrote invoice.pdf")
```

ReportLab's built-in fonts (Helvetica, Times, Courier) cover Latin text
only. For any other script (Persian, Arabic, Chinese …) register a TrueType
font that has it (`pdfmetrics.registerFont(TTFont("Vazirmatn", "Vazirmatn.ttf"))`);
right-to-left text also needs shaping, which Chromium does and ReportLab
does not, so print RTL documents from HTML.

## Recipe: merge, split, rotate

```python file=ops.py
import sys
from pathlib import Path
from pypdf import PdfReader, PdfWriter

out, inputs = Path(sys.argv[1]), [Path(p) for p in sys.argv[2:]]
pages_dir = out.with_name(out.stem + "-pages")
rotated_path = out.with_name(out.stem + "-rotated.pdf")
# Never write over a file: not an input, not an earlier result.
try:
    pages_dir.mkdir()                      # claims the name first: a second run stops here
except FileExistsError:
    sys.exit(f"{pages_dir} already exists: choose another name or move it first")
for target in (out, rotated_path):
    if target.exists():
        pages_dir.rmdir()
        sys.exit(f"{target} already exists: choose another name or move it first")

merged = PdfWriter()                       # merge: every page of each file, in order
for name in inputs:
    merged.append(str(name))               # append(name, pages=(0, 3)) takes a range
with open(out, "xb") as f:                 # "x": fails rather than replace a file
    merged.write(f)

reader = PdfReader(out)                    # split: one file per page, in the new folder
for i, page in enumerate(reader.pages, start=1):
    single = PdfWriter()
    single.add_page(page)
    single.write(pages_dir / f"page-{i}.pdf")

rotated = PdfWriter(clone_from=out)        # rotate the last page a quarter turn clockwise
rotated.pages[-1].rotate(90)
with open(rotated_path, "xb") as f:
    rotated.write(f)
print(f"{len(reader.pages)} pages in {out}; one file per page in {pages_dir}/; {rotated_path}")
```

`python ops.py merged.pdf a.pdf b.pdf`. An encrypted input needs
`reader.decrypt(password)` first; ask for the password, never guess.

## Recipe: fill a form

List the fields before filling: their names are rarely what the printed
labels say.

```python file=fill.py
import json, sys
from pypdf import PdfReader, PdfWriter

source, target, values = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
reader = PdfReader(source)
fields = reader.get_fields() or {}
# Names and types only: a form may already hold someone's details.
print("fields:", {name: field.get("/FT") for name, field in fields.items()})   # /Tx text, /Btn box, /Ch choice
unknown = set(values) - set(fields)
if unknown:
    sys.exit(f"no such field(s): {sorted(unknown)}")
writer = PdfWriter(clone_from=reader)
for page in writer.pages:
    writer.update_page_form_field_values(page, values, auto_regenerate=False)
writer.set_need_appearances_writer(True)   # viewers redraw the filled fields
writer.write(target)
after = PdfReader(target).get_fields()
wrong = [k for k, v in values.items() if after[k].get("/V") != v]
if wrong:
    sys.exit(f"did not take: {wrong}")
print(f"filled {len(values)} field(s) -> {target}")
```

`python fill.py form.pdf filled.pdf '{"name": "Ada Lovelace", "agree": "/Yes"}'`.
A checkbox takes its "on" name (often `/Yes` or `/On`: read
`field["/_States_"]`). A PDF with no fields is a flat form: write the
answers onto a ReportLab overlay at the right coordinates and merge it onto
the page (`page.merge_page(overlay_page)`).

## Recipe: read text and tables

```python file=read.py
import logging, sys
import pdfplumber

logging.getLogger("pdfminer").setLevel(logging.ERROR)   # font warnings on browser-made PDFs are noise

with pdfplumber.open(sys.argv[1]) as pdf:
    for n, page in enumerate(pdf.pages, start=1):
        text = page.extract_text() or ""
        print(f"--- page {n}: {len(text)} characters")
        print(text)
        for table in page.extract_tables():                      # tables with ruled lines
            print("table:", table)
        if not page.extract_tables():                            # no lines: align by the words
            rows = page.extract_table({"vertical_strategy": "text", "horizontal_strategy": "text"})
            if rows:
                print("table (from word positions):", [r for r in rows if any(r)])
```

No text on a page means it is a scanned image: use the `text` tool, which
runs OCR, rather than code.

## Check it

Open every PDF you made with pypdf or pdfplumber and print the page count,
the page size (`page.mediabox`, in points: A4 is 595 × 842) and the first
words of each page; compare with what was asked. For a designed document,
look at the pages: `pdftoppm -png -r 60 out.pdf p` when poppler-utils is
installed, or open the PDF in the browser and screenshot it.
