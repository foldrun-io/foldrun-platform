// The gallery's docs and video tools against the real world (13 Nov 2026):
// Context7's live API, npm, Remotion's browser download and a real render;
// and the gallery skills' own recipes, run as written (FOL-621, below).
// gallery-shelf.test.ts proves everything that can be proved offline; this
// proves the programs still work against the services they call, which
// change without telling us. CI runs it (.github/workflows/ci.yml,
// `gallery-live`) when gallery/ changes on main, and nightly; npm test
// skips it.
//
//   FOLDRUN_TEST_GALLERY_LIVE=1 node --test tests/gallery-live.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const program = (name: string) => path.join(here, "..", "gallery", "tools", name, "run.mjs");
const skip = process.env.FOLDRUN_TEST_GALLERY_LIVE === "1" ? false : "set FOLDRUN_TEST_GALLERY_LIVE=1 (network: Context7, npm, PyPI, remotion.media)";

/** A workspace with one agent folder and the `workspace` link the runner makes. */
function workspace() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "gallery-live-"));
  const agent = path.join(ws, "agents", "a");
  fs.mkdirSync(agent, { recursive: true });
  fs.symlinkSync("../..", path.join(agent, "workspace"));
  return { ws, agent };
}

function call(name: string, args: Record<string, string>, cwd: string, timeout: number) {
  const argv = Object.entries(args).flatMap(([k, v]) => [`--${k}`, v]);
  const r = spawnSync(process.execPath, [program(name), ...argv], {
    cwd, encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CONTEXT7_API_KEY: process.env.CONTEXT7_API_KEY ?? "" },
  });
  assert.equal(r.status, 0, `${name} ${argv.join(" ")} exited ${r.status}\n${r.stderr}\n${r.stdout}`);
  return r.stdout;
}

test("docs finds a library on Context7 and returns its current docs, pinned when asked", { skip, timeout: 180_000 }, () => {
  const { ws, agent } = workspace();
  const found = call("docs", { action: "search", library: "next.js", query: "app router" }, agent, 120_000);
  assert.match(found, /\/vercel\/next\.js/, "the search names Next.js's library id");

  const got = call("docs", { action: "get", library: "/vercel/next.js", query: "route handlers", max_output: "4000" }, agent, 120_000);
  assert.ok(got.length > 500, `some docs came back (${got.length} chars)`);

  const pinned = call("docs", { action: "get", library: "/vercel/next.js", version: "v15", query: "middleware", max_output: "3000", save: "workspace/storage/next-15.md" }, agent, 120_000);
  assert.ok(pinned.length > 0);
  assert.ok(fs.statSync(path.join(ws, "storage", "next-15.md")).size > 500, "save= wrote the docs into storage");
});

test("video scaffolds, installs, lists, renders a still and a short MP4", { skip, timeout: 900_000 }, () => {
  const { ws, agent } = workspace();
  const project = "workspace/storage/video/ci";
  call("video", { action: "new", project }, agent, 60_000);

  const comps = call("video", { action: "compositions", project }, agent, 600_000);
  assert.match(comps, /intro — 1920x1080, 30 fps, 150 frames/);

  call("video", { action: "still", project, composition: "intro", frame: "60", scale: "0.5" }, agent, 300_000);
  const png = path.join(ws, "storage", "video", "ci", "out", "intro-60.png");
  assert.deepEqual([...fs.readFileSync(png).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "a PNG");

  const done = call("video", { action: "render", project, composition: "intro", frames: "0-29", scale: "0.25", props: JSON.stringify({ title: "CI" }) }, agent, 600_000);
  assert.match(done, /Rendered intro .* h264/);
  const mp4 = fs.readFileSync(path.join(ws, "storage", "video", "ci", "out", "intro.mp4"));
  assert.equal(mp4.subarray(4, 8).toString("latin1"), "ftyp", "an MP4");
  assert.ok(mp4.length > 1000, `the MP4 has frames in it (${mp4.length} bytes)`);
  assert.equal(fs.existsSync(path.join(ws, "storage", "video", "ci", ".remotion-bundle")), false, "the bundle stays under node_modules, never copied back");
});

// ── The skills' own recipes (FOL-621) ──────────────────────────────────────
// A gallery skill is text an agent copies, so its examples are tested as
// written: every ```lang file=NAME block of a skill is saved under NAME and
// run in a fresh Python environment of that skill's own, holding exactly the
// versions it pins (its `packages: [...]` line), so a package one skill
// forgot is not supplied by another's. LibreOffice is used where the skill
// uses it, and required when FOLDRUN_TEST_LIBREOFFICE=1 (CI installs it).
// The Chromium recipes (pdf's html2pdf.cjs, webapp-testing's smoke.cjs) need
// a Playwright and its browser that a script in a fresh folder can require
// (NODE_PATH, as on the runner image): required when FOLDRUN_TEST_CHROMIUM=1
// (CI installs the runner image's version), else run only where present.

const skillsDir = path.join(here, "..", "gallery", "skills");
const soffice = ["soffice", "libreoffice"].find((c) => spawnSync(c, ["--version"], { encoding: "utf8" }).status === 0);
const needOffice = process.env.FOLDRUN_TEST_LIBREOFFICE === "1";
const needChromium = process.env.FOLDRUN_TEST_CHROMIUM === "1";

/** The skill's runnable blocks, written into a fresh folder. */
function recipes(skill: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skill-${skill}-`));
  const files = [path.join(skillsDir, skill, "SKILL.md")];
  const refs = path.join(skillsDir, skill, "references");
  if (fs.existsSync(refs)) for (const f of fs.readdirSync(refs)) files.push(path.join(refs, f));
  let n = 0;
  for (const f of files) {
    for (const m of fs.readFileSync(f, "utf8").matchAll(/^```\w+ file=(\S+)\n([\s\S]*?)^```$/gm)) {
      fs.writeFileSync(path.join(dir, m[1]!), m[2]!);
      n++;
    }
  }
  assert.ok(n > 0, `${skill} has runnable recipes`);
  return dir;
}

/** The pip pins the skill tells an agent to declare. */
function pins(skill: string): string[] {
  const m = /packages: (\[[^\]]*\])/.exec(fs.readFileSync(path.join(skillsDir, skill, "SKILL.md"), "utf8"));
  assert.ok(m, `${skill} declares its packages`);
  const list = JSON.parse(m![1]!) as string[];
  for (const p of list) assert.match(p, /==/, `${skill} pins ${p}`);
  return list;
}

const venvs = new Map<string, string>();
/** The Python of a virtual environment holding exactly this skill's pins. */
function python(skill: string): string {
  const had = venvs.get(skill);
  if (had) return had;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `venv-${skill}-`));
  const made = spawnSync("python3", ["-m", "venv", dir], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const bin = path.join(dir, "bin", "python");
  const got = spawnSync(bin, ["-m", "pip", "install", "--quiet", "--disable-pip-version-check", ...pins(skill)], { encoding: "utf8", timeout: 600_000 });
  assert.equal(got.status, 0, `${skill}: pip install ${pins(skill).join(" ")}\n${got.stderr}`);
  venvs.set(skill, bin);
  return bin;
}

function run(cwd: string, cmd: string, args: string[], env: Record<string, string> = {}, timeout = 180_000) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout, env: { ...process.env, ...env } });
  assert.equal(r.status, 0, `${cmd} ${args.join(" ")} exited ${r.status}\n${r.stderr}\n${r.stdout}`);
  return r.stdout;
}
/** Run with the skill's own Python; exits non-zero → a failed assertion. */
const py = (skill: string, cwd: string, ...args: string[]) => run(cwd, python(skill), args);
/** The same, for a run that must fail. */
const pyFails = (skill: string, cwd: string, ...args: string[]) => {
  const r = spawnSync(python(skill), args, { cwd, encoding: "utf8", timeout: 180_000 });
  assert.notEqual(r.status, 0, `expected ${args.join(" ")} to fail\n${r.stdout}`);
  return r;
};
const magic = (file: string, bytes: number[]) => assert.deepEqual([...fs.readFileSync(file).subarray(0, bytes.length)], bytes, file);
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const PDF = [0x25, 0x50, 0x44, 0x46];

/** A Playwright that can launch its Chromium from a script in a fresh folder,
 *  as the skills' .cjs recipes do (the runner image's global one, NODE_PATH). */
const chromium = (() => {
  if (process.env.FOLDRUN_TEST_GALLERY_LIVE !== "1") return false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-probe-"));
  fs.writeFileSync(path.join(dir, "p.cjs"), "require('playwright').chromium.launch().then((b) => b.close())");
  const r = spawnSync(process.execPath, ["p.cjs"], { cwd: dir, encoding: "utf8", timeout: 60_000 });
  if (needChromium) assert.equal(r.status, 0, `FOLDRUN_TEST_CHROMIUM=1 but Playwright's Chromium does not launch from a fresh folder:\n${r.stderr}`);
  return r.status === 0;
})();
const officeHere = () => { if (needOffice) assert.ok(soffice, "FOLDRUN_TEST_LIBREOFFICE=1 but no soffice on PATH"); };

test("skill xlsx: the model recipe writes formulas, and the check passes (recalculated when LibreOffice is here)", { skip, timeout: 900_000 }, () => {
  officeHere();
  const dir = recipes("xlsx");
  assert.match(py("xlsx", dir, "make.py"), /wrote sales\.xlsx/);
  magic(path.join(dir, "sales.xlsx"), ZIP);
  const checked = py("xlsx", dir, "check.py", "sales.xlsx");
  assert.match(checked, /15 formulas/);
  assert.match(checked, soffice ? /recalculated with LibreOffice/ : /no LibreOffice here/);
  assert.match(checked, /problems: none/);
  // The check is not a rubber stamp: recalculated, a division by zero shows;
  // checked as text only, a #REF! does.
  const broken = soffice ? "=B2/0" : "=#REF!+1";
  py("xlsx", dir, "-c", `from openpyxl import load_workbook\nwb = load_workbook('sales.xlsx')\nwb['Sales']['H2'] = '${broken}'\nwb.save('bad.xlsx')`);
  assert.match(pyFails("xlsx", dir, "check.py", "bad.xlsx").stdout, /Sales!H2/);
  // Imported text kept as text (the skill's rule) is not a formula to check.
  py("xlsx", dir, "-c", "from openpyxl import load_workbook\nwb = load_workbook('sales.xlsx')\nc = wb['Sales']['H2']\nc.value = '=#REF!'\nc.data_type = 's'\nwb.save('text.xlsx')");
  assert.match(py("xlsx", dir, "check.py", "text.xlsx"), /15 formulas[\s\S]*problems: none/);
});

test("skill docx: the report recipe, and an edit that keeps runs and refuses one crossing formatting", { skip, timeout: 900_000 }, () => {
  const dir = recipes("docx");
  py("docx", dir, "make.py");
  magic(path.join(dir, "report.docx"), ZIP);
  assert.match(py("docx", dir, "edit.py", "report.docx", "report-v2.docx", "internal", "confidential"), /^1 replacement\(s\)/m);
  const read = py("docx", dir, "-c", "from docx import Document\nd = Document('report-v2.docx')\nprint([p.style.name for p in d.paragraphs][:4])\nprint(d.sections[0].footer.paragraphs[0].text)\nprint([[c.text for c in r.cells] for r in d.tables[0].rows][1])");
  assert.match(read, /\['Title', 'Normal', 'Heading 1', 'List Bullet'\]/);
  assert.match(read, /Quarterly report — confidential/);
  assert.match(read, /\['North', '\$29,400', '\+8%'\]/);
  // Words split between a bold run and a plain one are left alone and named.
  py("docx", dir, "-c", "from docx import Document\nd = Document()\np = d.add_paragraph()\np.add_run('Draft inter').bold = True\np.add_run('nal copy')\nd.save('split.docx')");
  const split = pyFails("docx", dir, "edit.py", "split.docx", "split-v2.docx", "internal", "confidential");
  assert.match(split.stdout, /not replaced \(crosses formatting\): 'Draft internal copy'/);
  assert.match(py("docx", dir, "-c", "from docx import Document\nprint([(r.text, r.bold) for r in Document('split-v2.docx').paragraphs[0].runs])"), /\[\('Draft inter', True\), \('nal copy', None\)\]/);
  // A replacement that contains the words it replaces is one success, not a
  // skip; and a field in the same run (a page number) survives the edit.
  py("docx", dir, "-c", "from docx import Document\nfrom docx.oxml import OxmlElement\nfrom docx.oxml.ns import qn\nd = Document()\nr = d.add_paragraph().add_run('draft page ')\nfc = OxmlElement('w:fldChar')\nfc.set(qn('w:fldCharType'), 'begin')\nr._r.append(fc)\nd.save('field.docx')");
  assert.match(py("docx", dir, "edit.py", "field.docx", "field-v2.docx", "draft", "draft v2"), /^1 replacement\(s\)/m);
  py("docx", dir, "-c", "from docx import Document\nd = Document()\nt = d.add_table(rows=1, cols=2)\nm = t.cell(0, 0).merge(t.cell(0, 1))\nm.text = 'draft'\nd.save('merged.docx')");
  assert.match(py("docx", dir, "edit.py", "merged.docx", "merged-v2.docx", "draft", "draft v2"), /^1 replacement\(s\)/m, "a merged cell is edited once");
  assert.match(py("docx", dir, "-c", "from docx import Document\nfrom docx.oxml.ns import qn\nr = Document('field-v2.docx').paragraphs[0].runs[0]\nprint(r.text, len(r._r.findall(qn('w:fldChar'))))"), /^draft v2 page\s+1$/m);
  if (soffice) {
    run(dir, soffice, ["--headless", "--convert-to", "pdf", "report-v2.docx"]);
    magic(path.join(dir, "report-v2.pdf"), PDF);
  }
});

test("skill pptx: a 16:9 deck that passes its own layout check, which catches a box off the slide and an overfull one", { skip, timeout: 900_000 }, () => {
  officeHere();
  const dir = recipes("pptx");
  py("pptx", dir, "make.py");
  magic(path.join(dir, "deck.pptx"), ZIP);
  const checked = py("pptx", dir, "check.py", "deck.pptx");
  assert.match(checked, /this is 1\.778/);
  assert.match(checked, /problems: none/);
  // Off the edge; and inside the slide but too many lines, sized on the
  // paragraph as the recipe's own add_text sizes it.
  py("pptx", dir, "-c", "from pptx import Presentation\nfrom pptx.util import Inches, Pt\np = Presentation('deck.pptx')\nb = p.slides[1].shapes.add_textbox(Inches(12), Inches(1), Inches(3), Inches(0.5))\nb.text_frame.text = 'x'\np.save('off.pptx')\np = Presentation('deck.pptx')\nb = p.slides[1].shapes.add_textbox(Inches(8.5), Inches(1.8), Inches(4), Inches(1))\nb.text_frame.word_wrap = True\nb.text_frame.paragraphs[0].text = 'word ' * 10\nb.text_frame.paragraphs[0].font.size = Pt(28)\np.save('full.pptx')\np = Presentation('deck.pptx')\nfrom pptx.enum.shapes import MSO_SHAPE\np.slides[1].shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(1), Inches(7), Inches(11), Inches(0.03))\np.save('rule.pptx')");
  assert.match(pyFails("pptx", dir, "check.py", "off.pptx").stdout, /crosses the slide edge/);
  const full = pyFails("pptx", dir, "check.py", "full.pptx").stdout;
  assert.match(full, /holds about \d+ lines, more than fit/);
  assert.doesNotMatch(full, /crosses the slide edge/);
  assert.match(py("pptx", dir, "check.py", "rule.pptx"), /problems: none/, "a thin divider with no words is not overfull");
  if (soffice) {
    run(dir, soffice, ["--headless", "--convert-to", "pdf", "deck.pptx"]);
    // pypdf from the pdf skill's environment: a reader for the test, not a pptx dependency.
    assert.match(py("pdf", dir, "-c", "from pypdf import PdfReader\nprint(len(PdfReader('deck.pdf').pages), 'slides')"), /^3 slides/m);
  }
});

test("skill pdf: ReportLab, merge/split/rotate, a filled form, text and a table read back, HTML through Chromium", { skip, timeout: 900_000 }, () => {
  const dir = recipes("pdf");
  py("pdf", dir, "make.py");
  magic(path.join(dir, "invoice.pdf"), PDF);
  assert.match(py("pdf", dir, "ops.py", "merged.pdf", "invoice.pdf", "invoice.pdf"), /^4 pages in merged\.pdf/m);
  assert.match(py("pdf", dir, "-c", "from pypdf import PdfReader\nprint(PdfReader('merged-rotated.pdf').pages[-1].rotation, len(PdfReader('merged-pages/page-4.pdf').pages))"), /^90 1$/m);
  // Run again: every output exists now, and nothing is written over.
  const before = fs.statSync(path.join(dir, "merged.pdf")).mtimeMs;
  assert.match(pyFails("pdf", dir, "ops.py", "merged.pdf", "invoice.pdf").stderr, /already exists/);
  assert.equal(fs.statSync(path.join(dir, "merged.pdf")).mtimeMs, before);
  const read = py("pdf", dir, "read.py", "invoice.pdf");
  assert.match(read, /Total \$1,320\.00/);
  assert.match(read, /\['Design work', '12', '\$90\.00', '\$1,080\.00'\]/);
  py("pdf", dir, "-c", "from reportlab.pdfgen import canvas\nc = canvas.Canvas('form.pdf')\nc.drawString(72, 750, 'Name:')\nc.acroForm.textfield(name='name', x=130, y=740, width=200, height=20, value='Someone Private')\nc.acroForm.checkbox(name='agree', x=130, y=695, size=16)\nc.save()");
  const filled = py("pdf", dir, "fill.py", "form.pdf", "filled.pdf", JSON.stringify({ agree: "/Yes" }));
  assert.match(filled, /filled 1 field\(s\) -> filled\.pdf/);
  assert.doesNotMatch(filled, /Someone Private/, "a field's existing value is never printed");
  assert.match(py("pdf", dir, "-c", "from pypdf import PdfReader\nf = PdfReader('filled.pdf').get_fields()\nprint(f['agree'].get('/V'), f['name'].get('/V'))"), /^\/Yes Someone Private$/m);
  assert.match(pyFails("pdf", dir, "fill.py", "form.pdf", "x.pdf", JSON.stringify({ nmae: "x" })).stderr, /no such field/);
  if (chromium) {
    fs.writeFileSync(path.join(dir, "page.html"), "<!doctype html><style>@page{size:A4;margin:18mm}</style><h1>Report</h1><p style='break-before:page'>Two</p>");
    run(dir, process.execPath, ["html2pdf.cjs", "page.html", "report.pdf"]);
    assert.match(py("pdf", dir, "-c", "from pypdf import PdfReader\nr = PdfReader('report.pdf')\nprint(len(r.pages), round(float(r.pages[0].mediabox.width)))"), /^2 595$/m);
  }
});

test("skill data-analysis: clean (counting each rule), summarise, chart and write files that stay text", { skip, timeout: 900_000 }, () => {
  const dir = recipes("data-analysis");
  fs.writeFileSync(path.join(dir, "orders.csv"), [
    "order_id,date,region,product,units,unit_price",
    "1,2026-07-03,North,Widget,12,24.50", "2,2026-07-15,South,Widget,5,24.50", "3,2026-08-02,North,Gadget,3,99.00",
    "4,2026-08-19,East,Widget,20,24.50", "4,2026-08-19,East,Widget,20,24.50", // the same row twice
    "5,2026-08-19,East,Widget,20,24.50", // identical but for its id: a real second order
    "6,2026-09-05,West,Gadget,,99.00", "7,2026-09-21,south,Gadget,4,99.00", "8,2026-09-30,East,Gizmo,7,",
    "9,2026-09-30,=1+1,Gizmo,1,15.00", "3,2026-08-03,North,Gadget,3,99.00",
    "10,,North,Widget,1,5.00", "11,TBD,North,Widget,1,5.00", // no date: in neither total, or the two would disagree
    "12,2026-09-30,NA,Widget,1,10.00", // a region code, not a blank
    ""].join("\n"));
  const out = py("data-analysis", dir, "analyse.py", "orders.csv", "out");
  assert.match(out, /duplicate rows dropped: 1/);
  assert.match(out, /conflicting rows \(kept, check them\): \['3'\]/);
  assert.match(out, /rows without units dropped: 1/);
  assert.match(out, /rows without unit_price dropped: 1/);
  assert.match(out, /rows without date dropped: 2/);
  assert.match(out, /Na\s+1\s+1\.0\s+10\.0/);
  assert.match(out, /East\s+2\s+40\.0\s+980\.0/);
  magic(path.join(dir, "out", "revenue-by-region.png"), [0x89, 0x50, 0x4e, 0x47]);
  magic(path.join(dir, "out", "summary.xlsx"), ZIP);
  const csv = fs.readFileSync(path.join(dir, "out", "by-region.csv"), "utf8");
  assert.match(csv, /^region,orders,units,revenue\n/);
  assert.match(csv, /^'=1\+1,1,1\.0,15\.0$/m, "a label that looks like a formula stays text");
  assert.match(py("data-analysis", dir, "-c", "from openpyxl import load_workbook\nprint(sorted({c.data_type for c in load_workbook('out/summary.xlsx')['By region']['A']}))"), /^\['s'\]$/m);
});

test("skill mcp-builder: both servers answer tools/list and a call through the skill's probe", { skip, timeout: 900_000 }, () => {
  const dir = recipes("mcp-builder");
  const good = py("mcp-builder", dir, "probe.py", python("mcp-builder"), "server.py", JSON.stringify({ name: "convert_length", arguments: { value: 5, from_unit: "km", to_unit: "mi" } }));
  assert.match(good, /tool: convert_length - Convert a length/);
  assert.match(good, /tool: celsius_to_fahrenheit/);
  assert.match(good, /result: .*3\.10685/);
  assert.match(py("mcp-builder", dir, "probe.py", python("mcp-builder"), "server.py", JSON.stringify({ name: "convert_length", arguments: { value: 5, from_unit: "yd", to_unit: "mi" } })), /^isError:/m);
  // The TypeScript server, with its pinned packages where `runtime: npm:` puts
  // them for a step: reached through NODE_PATH, not a local node_modules.
  const npmPins = /npm: (\[[^\]]*"@modelcontextprotocol\/sdk@[^\]]*\])/.exec(fs.readFileSync(path.join(skillsDir, "mcp-builder", "SKILL.md"), "utf8"));
  assert.ok(npmPins, "mcp-builder declares its npm packages");
  const mods = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-npm-"));
  run(mods, "npm", ["install", "--silent", "--no-audit", "--no-fund", "--prefix", mods, ...(JSON.parse(npmPins![1]!) as string[])], {}, 600_000);
  const ts = spawnSync(python("mcp-builder"), ["probe.py", process.execPath, "server.cjs", JSON.stringify({ name: "convert_length", arguments: { value: "five", from_unit: "km", to_unit: "mi" } })],
    { cwd: dir, encoding: "utf8", timeout: 120_000, env: { ...process.env, NODE_PATH: path.join(mods, "node_modules") } });
  assert.equal(ts.status, 0, ts.stderr);
  assert.match(ts.stdout, /server: \{'name': 'units', 'version': '1\.0\.0'\}/);
  assert.match(ts.stdout, /^isError: .*expected number/m);
});

test("skill webapp-testing: wait-for and the smoke script pass a working page and fail a broken one", { skip: skip || (chromium ? false : "no Playwright with a browser here"), timeout: 300_000 }, async () => {
  const dir = recipes("webapp-testing");
  const http = await import("node:http");
  const { execFile } = await import("node:child_process");
  let page = "<!doctype html><title>Counter</title><link rel='icon' href='data:,'><h1>Counter</h1><p>Count: <output id='count'>0</output></p><button onclick=\"const n=document.getElementById('count');setTimeout(()=>{n.textContent=Number(n.textContent)+1},300)\">Add one</button>";
  const server = http.createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(page); });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const exec = (cmd: string, args: string[]) => new Promise<{ code: number; out: string }>((ok) => {
    execFile(cmd, args, { cwd: dir, timeout: 120_000 }, (err, stdout, stderr) => ok({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, out: stdout + stderr }));
  });
  try {
    const ready = await exec("sh", ["wait-for.sh", url, "10"]);
    assert.equal(ready.code, 0, ready.out);
    const pass = await exec(process.execPath, ["smoke.cjs", url, "results"]);
    assert.equal(pass.code, 0, pass.out);       // the count arrives late (300 ms a click): waited for, not raced
    assert.match(pass.out, /PASS/);
    page = page.replace("+1}", "+2}") + "<script>console.error('boom')</script>";  // 2 after one click: passes through the final 2
    const fail = await exec(process.execPath, ["smoke.cjs", url, "results"]);
    assert.equal(fail.code, 1, fail.out);
    assert.match(fail.out, /console: boom/);
    assert.match(fail.out, /after click 1 the count is 2, expected 1/);
  } finally {
    server.close();
  }
  const gone = await exec("sh", ["wait-for.sh", url, "2"]);
  assert.equal(gone.code, 1, "wait-for gives up on a closed port");
});
