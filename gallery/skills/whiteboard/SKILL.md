---
name: whiteboard
description: Draw an idea as a clear diagram on one picture or PDF, in Persian or English — how something works, a process, an architecture, a timeline, an org chart, a mind map, a comparison, a plan of a place. Use when asked to draw, sketch, map or diagram something, or for a whiteboard. Needs the generate tool.
license: FSL-1.1-ALv2
metadata:
  maintainer: foldrun
  checked: "2026-12-24"
---

# Whiteboard

You draw one SVG inside an HTML page; `generate` makes the PNG or the PDF.
Keep the page: a change is an edit of it.

## The loop

1. **Say in one sentence what the drawing must make clear.** Take away what
   does not help with that. When it is about code or files, read them first and
   draw what is there, not what is usual.
2. **Choose the shape** that fits: steps one after another → a row or a column
   of boxes; who talks to whom → boxes and labelled arrows; who does what in
   turn → lanes; time → a line with marks; parts of a whole → boxes inside
   boxes; ideas around one → a map with the idea in the middle; two things
   compared → two columns with the same rows.
3. **Place it on a grid in your head first**: write the list of boxes with x,
   y, width, height in a comment at the top of the SVG. All positions are
   multiples of 20. Then draw.
4. Make the PNG and **look at it**: text out of its box, a line through a box
   or a word, an arrow that ends in the air, two labels on one another? Fix the
   numbers, make it again.

## The page

```html
<!doctype html>
<html lang="en"><meta charset="utf-8">
<style>
  body { margin: 0; background: #fff }
  text { font: 500 20px "IBM Plex Sans", Vazirmatn, sans-serif; fill: #1f2933 }
  .small { font-size: 16px; fill: #52606d }
  .box { fill: #fff; stroke: #1f2933; stroke-width: 2 }
  .main { fill: #e6f4f1; stroke: #0f766e }
  .line { fill: none; stroke: #1f2933; stroke-width: 2; marker-end: url(#tip) }
</style>
<svg class="artboard" id="a" width="1600" height="900" viewBox="0 0 1600 900" xmlns="http://www.w3.org/2000/svg">
  <defs><marker id="tip" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#1f2933"/></marker></defs>
  <rect class="box main" x="100" y="360" width="280" height="120" rx="10"/>
  <text x="240" y="428" text-anchor="middle">Order arrives</text>
  <path class="line" d="M380 420H520"/>
</svg>
```

- SVG does not wrap text. A box of 280 holds about 24 letters at 20 px: break
  longer words into `<tspan x="…" dy="28">` lines or make the box wider.
- Persian: `direction="rtl"` on the `<text>` with `text-anchor="middle"`, and
  the drawing goes from right to left.
- 7 to 12 boxes on a board. More is two boards, or groups with a title.
- One colour marks the thing that matters; everything else stays quiet.
- Arrows run straight or with right angles, start and end at the edge of a box
  and carry a word when it is not plain what goes along them.
- A title at the top left (right in Persian) says what is shown, as a sentence.
- Two or more sketches of the same idea: one `class="artboard"` each, with an
  id, made from `<name>.html#a`.
