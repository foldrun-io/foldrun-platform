---
name: design
description: Design one finished page as a picture or a PDF that is ready to post or print, in Persian or English — a poster, a flyer, a social post or story, a menu, a price list, a business card, a certificate, a banner, a one-page brochure, a screen mock-up. Use when asked to design or lay out something to look at, not to build a website. Needs the generate tool.
license: FSL-1.1-ALv2
metadata:
  maintainer: foldrun
  checked: "2026-12-24"
---

# Design

You write one HTML page that is the design; `generate` draws it with a real
browser into a PNG or a PDF. Keep the HTML: a change is an edit of it.

## The loop

1. **What it is and where it goes** decides the size: ask if you cannot tell.

   | For | Width × height |
   |---|---|
   | Instagram post | 1080 × 1350 |
   | Story, reel cover | 1080 × 1920 |
   | Square post | 1080 × 1080 |
   | Link preview, banner | 1200 × 630 |
   | Slide or screen | 1920 × 1080 |
   | A4 to print | `@page { size: A4; margin: 0 }`, as a PDF |
   | Business card | `@page { size: 85mm 55mm; margin: 0 }`, as a PDF |

2. **Decide the look in three lines** before any code: the one thing seen
   first, the type (one family for headings, one for text at most), the
   colours (paper, ink, one accent). Take them from their logo or site when
   there is one. Write them as CSS variables at the top.
3. **Write `<name>.html`**, then make the PNG and **look at it**. Ask of it:
   what is seen first? is anything cramped, cut, too small to read on a phone?
   does everything line up? Fix and make it again. Two or three rounds.
4. If they want a choice, put two or three really different directions in one
   file, each in its own `<section class="artboard" id="a">`, and make each
   from `<name>.html#a`. When one is chosen, delete the rest.

## The page

```html
<!doctype html>
<html lang="fa" dir="rtl">
<meta charset="utf-8">
<style>
  :root { --paper: #F6F1E7; --ink: #1D1B18; --accent: #B4442C; }
  * { box-sizing: border-box; margin: 0 }
  .artboard { width: 1080px; height: 1350px; background: var(--paper); color: var(--ink);
              font-family: Vazirmatn, sans-serif; padding: 96px; display: grid; overflow: hidden }
</style>
<section class="artboard" id="a">…</section>
```

- Everything is inside the page or beside it: a picture in the same folder by
  its name (`<img src="logo.png">`), no address on the internet, no script. A
  chart or an icon is SVG you write.
- Fonts that are there, by these names. For Persian: Vazirmatn (seven weights),
  Lalezar (one heavy display weight), Markazi Text (a book face). For Latin:
  Manrope, Archivo, Archivo Black, IBM Plex Sans, IBM Plex Mono, Spectral (a
  serif). Any other font must be a file beside the page.
- Set a fixed size on the artboard and let nothing run out of it.
- For print: 5 mm of safe margin inside, real black text, pictures large
  enough (300 dots an inch), and 3 mm more on every side when the printer asks
  for bleed. Say that colours on paper look a little duller than on a screen.

## What makes it good

- **One thing first.** The headline or the picture is at least three times the
  size of anything else. If everything is loud, nothing is.
- **Space.** Outer margins of 7 to 10% of the width; groups closer inside than
  between. When it feels weak, take something out before adding.
- **Type**: at most four sizes. Text to be read on a phone is 32 px or more at
  1080 wide. Lines of 45 to 70 letters.
- **Alignment**: one edge everything hangs from. Centred only for very little text.
- **Colour**: contrast of 4.5 to 1 for text; the accent in one or two places.
- **Not a machine's look**: no purple gradients, no glowing blobs, no glass
  cards, no emoji as icons, no row of three rounded boxes unless the content is
  three equal things.
- **Persian**: `lang="fa" dir="rtl"`, no letter-spacing (it breaks the joined
  letters), line height of 1.6 or more for text, Persian digits, نیم‌فاصله.
  Wrap a phone number, a handle or an address in `<bdi dir="ltr">`.
- **True words only.** Prices, dates, phone numbers and names come from the
  person. What is missing is written as [ … ] and you say so.
