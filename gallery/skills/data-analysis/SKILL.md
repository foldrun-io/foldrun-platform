---
name: data-analysis
description: Analyse CSV or Excel data with pandas and chart it with matplotlib — load with stated types, clean and count what cleaning changed, summarise, chart, and write the result files (CSV, XLSX, PNG) with a short written finding. Use when asked to analyse, summarise, compare, find trends in, or chart a data file or export.
license: FSL-1.1-ALv2
metadata:
  maintainer: foldrun
  checked: "2026-11-30"
---

# Data analysis with pandas and matplotlib

An analysis is only as good as what it says about the data it dropped. Every
step below prints what it did, so the answer can say "8 rows, 1 duplicate
removed, 1 row without units left out" and the person can trust the rest.

## Before you start

- **Packages**, declared by the agent:

  ```yaml
  runtime:
    packages: ["pandas==3.1.1", "matplotlib==3.11.2", "openpyxl==3.1.5"]
  ```

  or the `install` tool mid-step. pandas is BSD-3-Clause, matplotlib uses
  its own permissive (PSF-style) licence, openpyxl (for `.xlsx` in and out)
  is MIT.
- **Input files** sit in `workspace/storage/…`; write results beside them in
  a new folder, never over the input.
- A PDF or scanned table: read it to text first with the `text` tool, or
  with the `pdf` skill's table recipe, then load that.

## The steps

1. **Look before loading everything.** Print the first lines of the file
   (`head -5 file.csv`), or `pd.read_excel(path, sheet_name=None)` to see
   the sheets. Note the delimiter, the header row, date formats, decimal
   commas, units and anything that looks like an id.
2. **Load with stated types.** Ids and codes as `"string"` (a leading zero
   is data), dates through `parse_dates=[…]` (add `dayfirst=True` for
   31/12/2026 style), money as numbers. Print the row and column counts.
3. **Clean, counting each rule.** Exact duplicate rows (never rows that
   merely share values: two real orders can be identical but for their id);
   one id with different contents is reported, not resolved by guessing;
   stray spaces and case
   in categories (`.str.strip().str.title()`); missing values (drop or
   fill, and say which: a blank price silently drops out of a sum, so
   count it); impossible values (negative quantities, dates in
   the future). Print how many rows each rule touched.
4. **Answer the question asked**: `groupby(…).agg(…)`, `pivot_table`,
   `resample("MS")` for months. Check that totals still add up to the
   cleaned data's total.
5. **Chart** one message per chart (below).
6. **Write** the tables (CSV for machines, XLSX for people) and the chart
   (PNG), then a few sentences: what the data shows, how big the effect
   is, and what was removed or assumed.

## Recipe

```python file=analyse.py
import sys
from pathlib import Path

import matplotlib
matplotlib.use("Agg")                                  # no screen in a sandbox
import matplotlib.pyplot as plt
import pandas as pd

source, out = Path(sys.argv[1]), Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)

# Text stays as written ("NA" is North America, not a blank); only an empty
# number or date counts as missing, and a date that is not one becomes NaT.
df = pd.read_csv(source, dtype={"order_id": "string", "region": "string", "product": "string"},
                 keep_default_na=False, na_values={"date": [""], "units": [""], "unit_price": [""]})
df["date"] = pd.to_datetime(df["date"], errors="coerce", format="ISO8601")
print(f"loaded {len(df)} rows, {df.shape[1]} columns")

before = len(df)
df = df.drop_duplicates()                              # only rows identical in every column
print(f"duplicate rows dropped: {before - len(df)}")
clash = df[df.duplicated("order_id", keep=False)]      # one id, different contents: report, never guess
if len(clash):
    print(f"order ids with conflicting rows (kept, check them): {sorted(clash['order_id'].unique())}")
df["region"] = df["region"].str.strip().str.title()
for col in ("date", "units", "unit_price"):          # blank or unreadable: out of every total
    missing = int(df[col].isna().sum())
    df = df.dropna(subset=[col])
    print(f"rows without {col} dropped: {missing}")
df["revenue"] = df["units"] * df["unit_price"]

by_region = (df.groupby("region", as_index=False)
               .agg(orders=("order_id", "count"), units=("units", "sum"), revenue=("revenue", "sum"))
               .sort_values("revenue", ascending=False))
by_month = df.set_index("date").resample("MS")["revenue"].sum().rename("revenue")
for name, part in (("regions", by_region["revenue"]), ("months", by_month)):
    assert abs(part.sum() - df["revenue"].sum()) < 1e-6, f"the {name} do not add up to the total"
print(by_region.to_string(index=False))

fig, ax = plt.subplots(figsize=(8, 4.5), dpi=150)
ax.bar(by_region["region"], by_region["revenue"], color="#2D6CDF")
ax.set_title("Revenue by region")
ax.set_ylabel("Revenue ($)")
ax.spines[["top", "right"]].set_visible(False)
for x, y in zip(by_region["region"], by_region["revenue"]):
    ax.annotate(f"${y:,.0f}", (x, y), ha="center", va="bottom", fontsize=9)
fig.text(0.01, 0.01, f"Source: {source.name}, {len(df)} orders after cleaning", fontsize=7, color="#666")
fig.tight_layout()
fig.savefig(out / "revenue-by-region.png")
plt.close(fig)

# A text cell that starts with = + - @ is run as a formula by spreadsheet apps
# (CSV and XLSX alike): data from outside must stay text.
def as_text(frame):
    frame = frame.copy()
    for col in frame.select_dtypes(include=["object", "string"]).columns:
        risky = frame[col].str.match(r"^[=+\-@\t\r]", na=False)
        frame.loc[risky, col] = "'" + frame.loc[risky, col]
    return frame

by_region = as_text(by_region)
by_region.to_csv(out / "by-region.csv", index=False)
with pd.ExcelWriter(out / "summary.xlsx", engine="openpyxl") as xl:
    by_region.to_excel(xl, sheet_name="By region", index=False)
    by_month.to_frame().to_excel(xl, sheet_name="By month")
print("wrote", ", ".join(sorted(p.name for p in out.iterdir())))
```

`python analyse.py workspace/storage/orders.csv workspace/storage/analysis`.
It expects `order_id, date, region, product, units, unit_price`; change the
column names and rules to the file in hand, keeping one print per rule.

## Charts that read well

- **The form follows the question**: compare categories → bars (sorted,
  starting at zero); change over time → a line; part of a whole with two or
  three parts → a stacked bar, rarely a pie; relationship → a scatter.
- **The title says the finding** when there is one ("East leads on
  revenue"); axis labels carry units; numbers formatted as people write
  them (`$1,320`, `12%`).
- **One colour** unless colour means something; a second only to pick out
  the bar or line the text talks about. No 3D, no shadows.
- **Readable**: at least 150 dpi, a figure about 8 × 4.5 in for a slide or
  page, labels at 8 pt or more. Close each figure (`plt.close(fig)`) in a
  loop, or memory grows.
- **Look at the PNG** before you report it (Read the image): clipped labels,
  overlapping ticks (rotate them or use horizontal bars) and an empty chart
  all show at a glance.

## Pitfalls worth a line in the answer

- A mean hides skew: give the median beside it for money and durations.
- Percent changes on small bases are noise; say the base.
- Time series with gaps: `resample` fills missing months with 0, which is
  not the same as "no data". Say which months had none.
- Joins: check row counts before and after a `merge`; more rows means a
  key was not unique (`validate="one_to_one"` makes pandas refuse).
- Labels from outside (names, regions, free text) that start with `=`, `+`,
  `-` or `@` become formulas when the CSV or XLSX is opened: the recipe's
  `as_text` keeps them text.
- Excel dates read as numbers are days since 1899-12-30:
  `pd.to_datetime(col, unit="D", origin="1899-12-30")`.
