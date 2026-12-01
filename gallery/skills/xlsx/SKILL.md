---
name: xlsx
description: Make or change Excel spreadsheets (.xlsx) with live formulas, number formats, styled headers, tables and several sheets, using openpyxl (and pandas for the data). Use when the result someone asked for is a spreadsheet file — a model, a budget, a report table, a cleaned export — or when an existing .xlsx must be edited without breaking it.
license: FSL-1.1-ALv2
metadata:
  maintainer: foldrun
  checked: "2026-11-30"
---

# Spreadsheets with openpyxl

A spreadsheet someone opens later must still work when they change a number.
So the file carries **formulas**, not the answers you worked out in Python,
and every number a person may want to change sits in one input cell.

When foldrun's planned `generate` tool ships (FOL-288), it becomes the
default for a standard spreadsheet; this skill stays for anything it cannot
express.

## Before you start

- **Packages.** The agent declares them so every run has them:

  ```yaml
  runtime:
    packages: ["openpyxl==3.1.5", "pandas==3.1.1"]
  ```

  Mid-step, the `install` tool does the same (`install(pip, [openpyxl==3.1.5])`).
  openpyxl is MIT, pandas BSD-3-Clause.
- **Reading a file someone gave you**: for its text, use the `text` tool
  (`extract_text`), which reads XLSX, CSV, PDF and scans without code. Use
  openpyxl only when you need the cells, formulas or formats themselves.
- **Where files go**: write results under `workspace/storage/…` so the
  person can download them.

## The rules

1. **Formulas, not results.** `ws["E2"] = "=B2*C2"`, never the product you
   computed. Totals are `=SUM(E2:E9)`. Python may prepare the raw data; the
   arithmetic a reader should be able to follow lives in the sheet.
2. **One home for each assumption.** A rate, a price, a growth figure goes
   in an input cell (an `Inputs` sheet, or a labelled block at the top) and
   formulas point at it with an absolute reference (`=Inputs!$B$1`).
3. **Every number gets a format.** `#,##0` for counts, `$#,##0.00` or the
   person's currency for money, `0.0%` for rates, `yyyy-mm-dd` for dates.
   A rate stored as `0.18` and shown as `18.0%`, never the text "18%".
4. **Readable at a glance.** Bold header row, frozen panes under it, column
   widths that fit, inputs in blue font and formulas in black (the common
   modelling convention), no merged cells inside data (they break sorting
   and filtering).
5. **Tables are data.** One header row, one record per row, no blank rows or
   subtotals in the middle. Name the range as a table so it filters.
6. **Imported text stays text.** openpyxl stores any string that starts
   with `=` as a formula, so a name or label from outside such as `=1+1`
   or `=HYPERLINK(…)` would run when the file opens. For values you did not
   write yourself: `cell.value = text` then `cell.data_type = "s"` when the
   text starts with `=`; with pandas, prefix such cells with `'` first.
7. **Do not destroy what you open.** `load_workbook(path)` keeps formulas;
   `load_workbook(path, data_only=True)` gives you the last saved values
   **and saving it throws every formula away**. Never save a workbook you
   opened with `data_only=True`. Charts, images, pivot tables and macros are
   not all kept by openpyxl: if the file has them, say so before you save,
   and write to a new file name.

## Recipe: a small model with inputs, formulas and a table

```python file=make.py
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.table import Table, TableStyleInfo

rows = [("North", 1200, 0.18), ("South", 950, 0.22), ("East", 1430, 0.15), ("West", 780, 0.25)]

wb = Workbook()
ws = wb.active
ws.title = "Sales"
inputs = wb.create_sheet("Inputs")
inputs["A1"], inputs["B1"] = "Unit price", 24.5
inputs["B1"].font = Font(color="0000FF")             # blue: a number a person types
inputs["B1"].number_format = "$#,##0.00"

ws.append(["Region", "Units", "Price", "Cost rate", "Revenue", "Margin"])
for r, (region, units, rate) in enumerate(rows, start=2):
    ws.append([region, units, "=Inputs!$B$1", rate, f"=B{r}*C{r}", f"=E{r}*(1-D{r})"])
last = len(rows) + 1
total = last + 1
ws[f"A{total}"] = "Total"
for col in "BEF":
    ws[f"{col}{total}"] = f"=SUM({col}2:{col}{last})"

for cell in ws[1]:
    cell.font = Font(bold=True, color="FFFFFF")
    cell.fill = PatternFill("solid", fgColor="1F4E78")
    cell.alignment = Alignment(horizontal="center")
formats = {"B": "#,##0", "C": "$#,##0.00", "D": "0.0%", "E": "$#,##0", "F": "$#,##0"}
for col, fmt in formats.items():
    for r in range(2, total + 1):
        ws[f"{col}{r}"].number_format = fmt
ws[f"A{total}"].font = Font(bold=True)
for i, width in enumerate([12, 10, 10, 11, 12, 12], start=1):
    ws.column_dimensions[get_column_letter(i)].width = width
ws.freeze_panes = "A2"
table = Table(displayName="SalesTable", ref=f"A1:F{last}")   # the total row stays outside the table
table.tableStyleInfo = TableStyleInfo(name="TableStyleMedium2", showRowStripes=True)
ws.add_table(table)

wb.save("sales.xlsx")
print("wrote sales.xlsx")
```

From a pandas DataFrame, write the data with
`df.to_excel(writer, sheet_name="Data", index=False)` inside
`pd.ExcelWriter(path, engine="openpyxl")`, then reopen the file with
openpyxl to add formulas, formats and the table.

## Check it before you hand it over

openpyxl writes formulas but never calculates them: until a spreadsheet app
opens the file, there are no values in it. So check in two steps.

```python file=check.py
import shutil, subprocess, sys, tempfile
from pathlib import Path
from openpyxl import load_workbook

path = Path(sys.argv[1])
wb = load_workbook(path)
# By the cell's type, not its text: "f" is a formula, a string written as
# text (data_type "s") is not one even when it starts with "=".
formulas = [(ws.title, c.coordinate, str(c.value)) for ws in wb.worksheets
            for row in ws.iter_rows() for c in row if c.data_type == "f"]
print(f"{len(formulas)} formulas")
problems = [f"{s}!{c}: {f}" for s, c, f in formulas if "#REF!" in f or "#NAME?" in f]

soffice = shutil.which("soffice") or shutil.which("libreoffice")
if soffice:
    out = Path(tempfile.mkdtemp())
    subprocess.run([soffice, "--headless", "--calc", "--convert-to", "xlsx", "--outdir", str(out), str(path)],
                   check=True, capture_output=True, timeout=180)
    values = load_workbook(out / (path.stem + ".xlsx"), data_only=True)   # .xlsm comes back as .xlsx
    for sheet, coord, formula in formulas:
        cell = values[sheet][coord]
        if cell.value is None or cell.data_type == "e":          # "e": #DIV/0!, #REF!, #VALUE! …
            problems.append(f"{sheet}!{coord}: {formula} -> {cell.value!r}")
    print("recalculated with LibreOffice")
else:
    print("no LibreOffice here: formulas were checked as text; values compute when the file is opened")
print("problems:", problems or "none")
sys.exit(1 if problems else 0)
```

Run `python check.py sales.xlsx`. With LibreOffice on the machine it
recalculates a copy and fails on any `#DIV/0!`, `#REF!`, `#NAME?`, `#VALUE!`
or empty result; your original file is untouched. Without it, say plainly in
your answer that the values compute when the file is opened. To have
LibreOffice in a platform step, add `system: [libreoffice-calc-nogui]` under
`runtime:` (a large package: only for agents that need the check).

Then read a few key cells back from the recalculated copy (a total, one row)
and compare them with what you expect. Say what you checked.

## Editing a workbook someone gave you

1. Copy it, and work on the copy (`report-edited.xlsx`).
2. `wb = load_workbook(path)` (never `data_only=True` for a file you will save).
3. Find cells by their header text, not by a guessed position: read row 1,
   build `{header: column_letter}`, then address cells through it.
4. Keep the file's own look: copy `font`, `fill`, `border`, `number_format`
   and `alignment` from the cell above when you add a row (`copy()` from the
   standard library, each style object), and extend any formula pattern the
   column already has.
5. Run the check above on the result.

Useful details: `ws.max_row` counts formatted empty rows too, so find the
last real row by scanning for a value; a formula reaching another file
(`[Book2.xlsx]Sheet1!A1`) cannot be recalculated here, so leave it and say
so; `.xlsm` files open with `load_workbook(path, keep_vba=True)` and are
saved with the same extension.
