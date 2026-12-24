#!/usr/bin/env node
import fs from "node:fs";
import { isSkillAsset } from "../../foldrun-core/src/deploy-file.ts";
import path from "node:path";
// The gallery's docs, video and skills entries are generated: their sources
// are files under gallery/ (tools/<name>/tool.md + run.mjs, skills/<name>/…),
// read and tested as files, and this writes them into src/gallery.ts as the
// string literals the platform ships. Run after editing any of them:
//
//   node scripts/gallery-inject.mjs
//
// tests/gallery-sources.test.ts fails when src/gallery.ts is behind them.
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const galleryTs = process.argv[2] ?? path.join(here, "..", "src", "gallery.ts");
const root = process.argv[3] ?? path.join(here, "..", "gallery");
const rd = (p) => fs.readFileSync(path.join(root, p), "utf8");
const J = (s) => JSON.stringify(s);
const tool = (name, title, description, snippet) => `  {
    name: ${J(name)},
    kind: "tools",
    title: ${J(title)},
    description:
      ${J(description)},
    file: ${J(`${name}/tool.md`)},
    snippet: ${J(snippet)},
    content: ${J(rd(`tools/${name}/tool.md`))},
    wrapper: { file: ${J(`${name}/run.mjs`)}, content: ${J(rd(`tools/${name}/run.mjs`))} },
  },`;
const skillFile = (file) => {
  const rel = `skills/${file}`;
  const asset = isSkillAsset(rel);
  const content = fs.readFileSync(path.join(root, rel)).toString(asset ? "base64" : "utf8");
  return `      { file: ${J(file)}, content: ${J(content)}${asset ? ', encoding: "base64"' : ""} },`;
};
const skill = (name, title, description, snippet) => {
  const dir = path.join(root, "skills", name);
  const extra = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name !== "SKILL.md" || d !== dir) extra.push(path.relative(path.join(root, "skills"), f)); } };
  walk(dir);
  return `  {
    name: ${J(name)},
    kind: "skills",
    title: ${J(title)},
    description:
      ${J(description)},
    file: ${J(`${name}/SKILL.md`)},
    snippet: ${J(snippet)},
    content: ${J(rd(`skills/${name}/SKILL.md`))},${extra.length ? `
    extra: [
${extra.map(skillFile).join("\n")}
    ],` : ""}
  },`;
};
const BEGIN = "  // ---- generated from foldrun-platform/gallery/ by scripts/gallery-inject.mjs: docs, video, skills ----";
const END = "  // ---- end generated ----";
const block = [BEGIN,
  tool("docs", "Library docs", "A library's or framework's current documentation and code examples, pinned to a version, from Context7's index — so code is written against today's API, not the model's memory. Keyless by default; an organization's own CONTEXT7_API_KEY raises the limit.", "tools: [docs]"),
  tool("video", "Video (Remotion)", "Motion graphics and video written as React code with Remotion: start a project from a template, list its compositions, render a frame to check, render the video to MP4, WebM, GIF or ProRes. Remotion needs a Company License for companies of four or more.", "tools: [video]"),
  skill("modern-website", "Modern website", "Build a modern, high-end website or web app: Astro for content sites and Next.js for apps when nothing is named, the current stack, design and motion, bundled assets, and the checks a launch-ready site passes.", "skills: [modern-website]\ntools: [write, code, web, docs]"),
  skill("slides", "Slides", "A slide deck as an editable PowerPoint file and a PDF, in Persian or English: the story first, then layouts, charts, tables, pictures and speaker notes.", "skills: [slides]\ntools: [write, generate]"),
  skill("design", "Design", "One finished page as a picture or a PDF ready to post or print: posters, social posts, menus, cards, certificates, brochures, in Persian or English.", "skills: [design]\ntools: [write, generate]"),
  skill("whiteboard", "Whiteboard", "An idea as one clear diagram, as a picture or a PDF: processes, architectures, timelines, org charts, mind maps, in Persian or English.", "skills: [whiteboard]\ntools: [write, generate]"),
  skill("motion-video", "Motion video", "Make motion graphics and short videos as React code with Remotion and the video tool — intros, animated heroes, social clips, title cards, in Persian or English.", "skills: [motion-video]\ntools: [write, code, video, docs]"),
  skill("cloudhost-deploy", "Deploy to cloudhost", "Deploy a website or app to cloudhost (cloudhost.ir) through its MCP tools: where it goes, cloudhost.toml and bindings, previews first and production only on approval, the database, cache, bucket and secrets it needs.", "skills: [cloudhost-deploy, modern-website]\ntools: [write, code, web, docs, cloudhost]"),
  skill("xlsx", "Spreadsheets (xlsx)", "Make or edit Excel spreadsheets with openpyxl and pandas: live formulas instead of pasted results, inputs in one place, number formats, styled tables, and a recalculation check with LibreOffice when it is there.", "skills: [xlsx]\ntools: [write, code, text]\nruntime:\n  packages: [\"openpyxl==3.1.5\", \"pandas==3.1.1\"]"),
  skill("docx", "Word documents (docx)", "Make or edit Word documents with python-docx: styles, headings, lists, tables, images, page setup, headers and footers, and edits to someone else's file that keep its formatting.", "skills: [docx]\ntools: [write, code, text]\nruntime:\n  packages: [\"python-docx==1.2.0\"]"),
  skill("pptx", "Slide decks (pptx)", "Make or edit PowerPoint decks with python-pptx or PptxGenJS: 16:9, one grid, text that fits, native charts, speaker notes, and a look at every slide before it ships.", "skills: [pptx]\ntools: [write, code, text]\nruntime:\n  packages: [\"python-pptx==1.0.2\"]"),
  skill("pdf", "PDF files", "Make PDFs from HTML with Chromium or with ReportLab; merge, split, rotate and fill forms with pypdf; read text and tables with pdfplumber. Open-source libraries only (no PyMuPDF).", "skills: [pdf]\ntools: [write, code, text]\nruntime:\n  packages: [\"reportlab==5.1.2\", \"pypdf==7.2.0\", \"pdfplumber==0.11.11\"]"),
  skill("data-analysis", "Data analysis", "Analyse CSV and Excel data with pandas and chart it with matplotlib: typed loading, cleaning that counts what it changed, summaries, charts that read well, and result files with a written finding.", "skills: [data-analysis]\ntools: [write, code, text]\nruntime:\n  packages: [\"pandas==3.1.1\", \"matplotlib==3.11.2\", \"openpyxl==3.1.5\"]"),
  skill("skill-creator", "Skill creator", "Write or improve a foldrun skill: folder shape, the frontmatter foldrun reads, a description the model picks it by, references and scripts, granting it, and proving it with an eval.", "skills: [skill-creator]\ntools: [write, code]"),
  skill("mcp-builder", "MCP server builder", "Build an MCP server with the official TypeScript or Python SDK: tool design and schemas, a stdio test with tools/list and tools/call, and adding it to an agent at a pinned version.", "skills: [mcp-builder]\ntools: [write, code, docs]"),
  skill("webapp-testing", "Web app testing", "Test a web app in a real browser with Playwright: start the dev server, wait until it answers, act by role and label, assert, screenshot, and fail on console errors and failed requests.", "skills: [webapp-testing]\ntools: [write, code, web]"),
  END].join("\n");
let src = fs.readFileSync(galleryTs, "utf8");
const b = src.indexOf(BEGIN);
if (b >= 0) {
  const e = src.indexOf(END, b);
  src = src.slice(0, b) + block + src.slice(e + END.length);
} else {
  const anchor = "\n];\n\n/**\n * A gallery entry as the starting content";
  if (!src.includes(anchor)) throw new Error("anchor not found");
  src = src.replace(anchor, "\n" + block + anchor);
}
fs.writeFileSync(galleryTs, src);
console.log("injected", block.length, "chars");
