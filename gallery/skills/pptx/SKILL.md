---
name: pptx
description: Make or change PowerPoint decks (.pptx) with python-pptx (or PptxGenJS in Node) — 16:9 slides, a consistent layout, text that fits its box, images, native charts and speaker notes — and look at every slide before handing it over. Use when the deliverable is a presentation file, a pitch or report deck, or slides built from data, or when an existing .pptx must be changed.
license: FSL-1.1-ALv2
metadata:
  maintainer: foldrun
  checked: "2026-11-30"
---

# Decks with python-pptx

A deck is read from across a room. One idea per slide, a title that says
the point ("East leads on revenue", not "Regional data"), few words, large type,
the same margins and colours on every slide.

When foldrun's planned `generate` tool ships (FOL-288), it becomes the
default for a standard deck from markdown and a reviewed template; this
skill stays for anything a template cannot express.

## Before you start

- **Packages**, declared by the agent:

  ```yaml
  runtime:
    packages: ["python-pptx==1.0.2"]
  ```

  or the `install` tool mid-step. python-pptx is MIT and imports as `pptx`.
  In Node, PptxGenJS (MIT) does the same job: `runtime: npm: ["pptxgenjs@4.0.1"]`.
- **Reading a deck** for its words: the `text` tool (`extract_text`) reads
  PPTX. Use python-pptx when you need its shapes and layouts.
- Write the result under `workspace/storage/…`.

## Layout rules

- **16:9.** python-pptx's default is 4:3: set
  `prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)` first.
- **One grid.** Pick a margin (0.5–0.7 in) and a title band, compute every
  box from them, never place by eye. Nothing may cross the slide's edge.
- **Type sizes.** Titles 32–44 pt, body 18–28 pt, nothing under 14 pt.
  More words than fit is a sign the slide is two slides.
- **Text must fit its box.** python-pptx does not measure text, and
  PowerPoint's "shrink on overflow" only takes effect when PowerPoint opens
  the file. So size boxes for the words: about `0.55 × font size` of width
  per character and `1.3 × font size` of height per line is a fair guide.
  Shorten the words before shrinking the type.
- **Charts are native charts** (`add_chart`), so the person can edit the
  numbers; an image of a chart only when the chart type does not exist in
  PowerPoint.
- **Images** keep their proportions: give only `width` or only `height`.
- **Speaker notes** carry what is said aloud; the slide carries what is seen.

## Recipe: a three-slide 16:9 deck

```python file=make.py
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.dml.color import RGBColor
from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR, MSO_AUTO_SIZE
from pptx.util import Inches, Pt

INK, ACCENT = RGBColor(0x1A, 0x1A, 0x2E), RGBColor(0x2D, 0x6C, 0xDF)

prs = Presentation()
prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
W, H, M = prs.slide_width, prs.slide_height, Inches(0.6)
BLANK = prs.slide_layouts[6]                       # no placeholders: every box is ours

def add_text(slide, x, y, w, h, lines, size, bold=False, color=INK):
    box = slide.shapes.add_textbox(x, y, w, h)
    frame = box.text_frame
    frame.word_wrap = True
    frame.auto_size = MSO_AUTO_SIZE.NONE
    frame.vertical_anchor = MSO_ANCHOR.TOP
    for i, line in enumerate(lines if isinstance(lines, list) else [lines]):
        p = frame.paragraphs[0] if i == 0 else frame.add_paragraph()
        p.text = line
        p.font.size, p.font.bold, p.font.color.rgb = Pt(size), bold, color
        p.space_after = Pt(size * 0.4)
    return box

def title(slide, words):
    add_text(slide, M, M, W - 2 * M, Inches(1), words, 36, bold=True)

# 1 — title slide
s = prs.slides.add_slide(BLANK)
band = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, Inches(0.25), H)
band.fill.solid()
band.fill.fore_color.rgb = ACCENT
band.line.fill.background()
add_text(s, M, Inches(2.6), W - 2 * M, Inches(1.4), "Q3 review", 54, bold=True)
add_text(s, M, Inches(4.0), W - 2 * M, Inches(0.8), "Operations · November 2026", 22, color=ACCENT)
s.notes_slide.notes_text_frame.text = "Open with the one number that matters: revenue up 12%."

# 2 — the points
s = prs.slides.add_slide(BLANK)
title(s, "Revenue grew in every region")
add_text(s, M, Inches(1.8), Inches(7.5), Inches(4.5), ["Revenue up 12% on Q2", "Two regions opened", "Churn steady at 3%"], 26)
s.notes_slide.notes_text_frame.text = "One line per point; the detail is in the appendix."

# 3 — a native chart
s = prs.slides.add_slide(BLANK)
title(s, "East leads on revenue")
data = CategoryChartData()
data.categories = ["North", "South", "East", "West"]
data.add_series("Q3 revenue ($k)", (29.4, 23.3, 35.0, 19.1))
chart = s.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, M, Inches(1.7), W - 2 * M, Inches(5.2), data).chart
chart.has_title = False                            # the slide title already says it
chart.has_legend = True
chart.legend.position, chart.legend.include_in_layout = XL_LEGEND_POSITION.BOTTOM, False
series = chart.plots[0].series[0]
series.format.fill.solid()
series.format.fill.fore_color.rgb = ACCENT
s.notes_slide.notes_text_frame.text = "East leads; West is the region to watch."

prs.save("deck.pptx")
print("wrote deck.pptx")
```

To use the person's own template, open it (`Presentation("brand.pptx")`),
list its layouts (`[l.name for l in prs.slide_layouts]`) and their
placeholders (`[(p.placeholder_format.idx, p.name) for p in layout.placeholders]`),
and fill placeholders by index instead of adding text boxes: the template's
fonts, colours and positions then come for free. Delete the template's own
sample slides only if they asked for that.

## Look before shipping

Two checks, both every time.

**1. The numbers.** Nothing off the slide, no box with more lines than it
holds, notes on every slide:

```python file=check.py
import sys
from pptx import Presentation
from pptx.util import Emu, Pt

prs = Presentation(sys.argv[1])
W, H = prs.slide_width, prs.slide_height
print(f"slide {Emu(W).inches:.2f} x {Emu(H).inches:.2f} in (16:9 is 1.778; this is {W / H:.3f})")
problems = []
for n, slide in enumerate(prs.slides, start=1):
    for shape in slide.shapes:
        if shape.left < 0 or shape.top < 0 or shape.left + shape.width > W or shape.top + shape.height > H:
            problems.append(f"slide {n}: '{shape.name}' crosses the slide edge")
        if not shape.has_text_frame or not shape.text_frame.text.strip():
            continue                               # a shape with no words cannot overflow
        lines, tallest = 0, Pt(18)
        for p in shape.text_frame.paragraphs:
            # A size can sit on the run or on the paragraph; 18 pt is the default.
            size = max((r.font.size or p.font.size or Pt(18) for r in p.runs), default=p.font.size or Pt(18))
            tallest = max(tallest, size)
            chars_per_line = max(1, int(shape.width / (size * 0.55)))
            lines += max(1, -(-len(p.text) // chars_per_line))
        if lines * tallest * 1.3 > shape.height:
            problems.append(f"slide {n}: '{shape.name}' holds about {lines} lines, more than fit")
    if not slide.has_notes_slide or not slide.notes_slide.notes_text_frame.text.strip():
        problems.append(f"slide {n}: no speaker notes")
print("problems:", problems or "none")
sys.exit(1 if problems else 0)
```

It is an estimate: a pass means "probably fits", a failure is real.

**2. The pictures.** Render the deck and look at every slide. With
LibreOffice on the machine (`runtime: system: [libreoffice-impress-nogui,
poppler-utils]` on the platform):

```sh
soffice --headless --convert-to pdf deck.pptx
pdftoppm -png -r 60 deck.pdf slide        # slide-1.png, slide-2.png, …
```

Read each PNG and look for: text running out of its box or overlapping,
anything touching an edge, unreadable contrast, a chart with a duplicate
title or unlabelled axis, an empty slide. LibreOffice's fonts differ a little
from PowerPoint's, so leave some room. Without LibreOffice, say in your
answer that the slides were checked by measurement only.

## PptxGenJS, the same in Node

```js
const pptxgen = require("pptxgenjs");
const pptx = new pptxgen();
pptx.layout = "LAYOUT_WIDE";                         // 13.33 x 7.5 in
const s = pptx.addSlide();
s.addText("East leads on revenue", { x: 0.6, y: 0.5, w: 12, h: 0.9, fontSize: 36, bold: true });
s.addChart(pptx.ChartType.bar,
  [{ name: "Q3 ($k)", labels: ["North", "South", "East", "West"], values: [29.4, 23.3, 35.0, 19.1] }],
  { x: 0.6, y: 1.6, w: 12, h: 5.4, barDir: "col", showValue: true });
s.addNotes("East leads.");
pptx.writeFile({ fileName: "deck.pptx" });
```

The same rules and the same two checks apply to its output.
