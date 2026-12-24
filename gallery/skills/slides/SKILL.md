---
name: slides
description: Make a slide deck (PowerPoint, PDF) from an idea, notes or files, in Persian or English, with charts, tables, pictures and speaker notes. Use when asked for slides, a presentation, a deck, a pitch or a PowerPoint file, and to change one made this way. Needs the generate tool.
license: FSL-1.1-ALv2
metadata:
  maintainer: foldrun
  checked: "2026-12-24"
---

# Slides

You write the deck as one JSON file; `generate` turns it into a PowerPoint
file whose text, tables and charts can all be edited, and into a PDF. Keep the
JSON: a change is an edit of it and a new file, never a deck written again.

## The loop

1. **Know what it is for**: who sees it, what they should do or think after,
   how long it takes, which language. Ask only what you cannot tell from what
   you were given, in one message. With files or notes given, read them first.
2. **Write the story before the slides**: one line a slide, each a full
   sentence that says something ("Sales grew 40% after the price change", not
   "Sales"). Read alone in order, the lines must make the case. A talk of ten
   minutes is 8 to 10 slides. Show the person these lines when the deck is
   longer than six slides or the message is unclear; otherwise go on.
3. **Write `<name>.json`**, one of the layouts for each line.
4. **Make a picture of the whole deck** (`generate` format png) and look at
   it. Fix what is weak, make it again. Two rounds are normal.
5. **Make the .pptx**, and the .pdf when they will send it to somebody. Say
   where the files are and what to change by asking.

## The file

```json
{
  "accent": "#0F766E",
  "footer": "Nika Coffee · spring 2027",
  "slides": [
    { "layout": "title", "title": "Open a second branch in May", "subtitle": "Plan for the partners" },
    { "layout": "numbers", "title": "The first branch pays for itself", "numbers": [
      { "value": "14 months", "label": "to earn back what it cost" },
      { "value": "62%", "label": "of guests come back within a month" } ] },
    { "layout": "chart", "title": "Weekends carry half the week", "chart": {
      "type": "column", "labels": ["Sat", "Sun", "Mon"],
      "series": [ { "name": "Guests a day", "values": [310, 280, 120] } ] },
      "notes": "Say why Monday is low: the office next door is closed." },
    { "layout": "closing", "title": "We need a yes by 1 March", "body": "The lease offer ends that week" }
  ]
}
```

| Layout | What it takes | For |
|---|---|---|
| `title` | title, subtitle | the first slide |
| `section` | title, subtitle | a new part of a long deck |
| `content` | title, body, image | one point with its reasons; body is lines, `- ` for bullets |
| `columns` | title, columns: 2 or 3 of {title, body} | before and after, options side by side |
| `numbers` | title, numbers: 1 to 4 of {value, label} | figures worth remembering |
| `chart` | title, chart {type: bar, column, line, pie or doughnut; labels; series: [{name, values}]} | a trend or a comparison |
| `table` | title, rows (the first is the header) | exact values, 6 rows at most to be read |
| `quote` | quote, by | the words of a customer or a source |
| `image` | image, title, caption | a photo or a screenshot that speaks for itself |
| `closing` | title, body | what you ask for, how to reach you |

Text is shown as written: `**bold**` prints its stars. Any slide takes `notes`: what the speaker says, and where a figure comes from.
`image` is the name of a .png or .jpg beside the file, or `{"path": "…",
"alt": "what it shows"}`. Shrink photos to about 1600 pixels wide first: all
of them together must stay under 3 MB. `dir` is worked out from the words;
set `"dir": "rtl"` only when a Persian deck begins with English.

The template is chosen when the file is made: `default` (light, calm: work and
teaching), `dark` (a stage, a product), `editorial` (a serif, wide margins:
a report, culture), `bold` (large type, strong colour: a pitch, a launch).
Take `accent` from their logo or site when there is one.

## What makes it good

- **One idea a slide.** The title says it, the rest proves it. A slide that
  needs "and" is two slides.
- **Few words.** Three to five short lines. What you would say aloud goes to
  `notes`, not on the slide.
- **Vary the layouts.** Never three bullet slides in a row: turn a list of
  figures into `numbers`, a comparison into `columns`, a series into `chart`.
- **True figures only.** Use the numbers you were given or found, with the
  source in the notes. Never invent one, a customer or a quotation; where one
  is missing, leave the slide out or write "[your figure]" and say so.
- **A chart answers one question**, said in its title. Line for time, bar for
  long names, column for few groups, pie only for two to four parts of a whole.
- **Persian**: natural words, not translated ones; نیم‌فاصله where it belongs
  (می‌شود، نرم‌افزارها); Persian digits in a Persian sentence.
- No emoji, no "Thank you" slide, no "Any questions?": close with what you ask.

When `generate` refuses, it says which slide and why: shorten or split that
slide. Do not go round it with smaller text elsewhere.
