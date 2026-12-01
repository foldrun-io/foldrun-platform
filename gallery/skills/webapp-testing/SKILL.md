---
name: webapp-testing
description: Test a web app in a real browser with Playwright — start its dev server, wait until it answers, drive it like a person (by role and label), assert what the page shows, take screenshots, and fail on console errors, uncaught exceptions and failed requests. Use when asked to test, check, smoke-test or verify a web page or app, reproduce a UI bug, or prove a front-end change works.
license: FSL-1.1-ALv2
metadata:
  maintainer: foldrun
  checked: "2026-11-30"
---

# Testing a web app with Playwright

A UI test proves what a person would see: the page loads, the thing they
click does what it says, and nothing breaks quietly in the console. Prove
it with evidence: screenshots and a list of every error, not "it seemed
fine".

## Before you start

- **Playwright on the platform**: the runner image with browsers carries
  Playwright (Node, Apache-2.0) and its Chromium. A step runs on it when the
  agent has `code` (Bash) and its own instructions name Playwright (say
  "test web apps with Playwright" in the agent's prose); a `web` grant alone
  may put the step on a smaller image whose browsing happens in a separate
  browser pod. Use that copy from a CommonJS script (`require("playwright")`,
  a `.cjs` file): installing another version brings a client whose browsers
  are not there ("Executable doesn't exist").
- **On your own computer**: the Playwright you run and the browsers it
  downloaded must be the same version. Read the installed version
  (`node -p "require('playwright/package.json').version"`), then
  `npx playwright@<that version> install chromium` if the browser is
  missing, or use the installed Chrome with `chromium.launch({ channel: "chrome" })`.
  A bare `npx playwright` in a folder without it fetches whatever is newest:
  always name the version.
- The `web` tool's `browse` action can also open a page and look, which is
  enough for a quick question. A test you will run again belongs in a
  script.

## 1. Start the app and wait until it answers

Start the dev server in the background and keep its output in a file:

- in a foldrun step, Bash with `run_in_background: true` (`npm run dev`),
  which answers with a job id; read its output with `job:` and stop it with
  `stop: true` when you are done;
- elsewhere, `npm run dev > server.log 2>&1 &` and note the process id.

Then wait for the address to answer, with a time limit:

```sh file=wait-for.sh
#!/bin/sh
# wait-for.sh <url> [seconds] — exit 0 once the URL answers, 1 when time runs out.
url=$1; deadline=$(( $(date +%s) + ${2:-60} ))
while :; do
  left=$(( deadline - $(date +%s) ))
  [ "$left" -gt 0 ] || break
  if curl -fs --max-time "$(( left < 2 ? left : 2 ))" -o /dev/null "$url"; then echo "ready: $url"; exit 0; fi
  sleep 1
done
echo "not ready after ${2:-60}s: $url (read the server's log)" >&2
exit 1
```

`sh wait-for.sh http://127.0.0.1:3000/ 90`. When it fails, read the server's
log before anything else: a port in use, a missing variable or a build error
is there. Bind to 127.0.0.1 and pick a free port; if the sandbox refuses to
open a port, say so instead of testing something else.

## 2. Drive it, check it, keep the evidence

```js file=smoke.cjs
// node smoke.cjs <url> [out-dir] — open the app, act like a person, check, keep evidence.
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

(async () => {
  const [url, out = "test-results"] = process.argv.slice(2);
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  const problems = [];
  const saveProblems = () => fs.writeFileSync(path.join(out, "problems.txt"), problems.join("\n") + "\n");
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on("console", (m) => { if (m.type() === "error") problems.push(`console: ${m.text()}`); });
    page.on("pageerror", (e) => problems.push(`uncaught: ${e.message}`));
    // Origin and path only: a query string may carry a signed token.
    const where = (u) => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return "(url)"; } };
    page.on("requestfailed", (r) => problems.push(`failed: ${where(r.url())} ${r.failure()?.errorText ?? ""}`));
    page.on("response", (r) => { if (r.status() >= 400) problems.push(`HTTP ${r.status()} ${where(r.url())}`); });

    await page.goto(url, { waitUntil: "domcontentloaded" });
    // Ready means the thing a person looks for is there, not a fixed sleep.
    await page.getByRole("heading", { name: "Counter" }).waitFor({ timeout: 15_000 });
    await page.screenshot({ path: path.join(out, "1-loaded.png"), fullPage: true });

    // One action, then a bounded wait for the state it should cause, then the
    // next: waiting only at the end would accept a value passed on the way.
    const add = page.getByRole("button", { name: "Add one" });
    const count = page.locator("#count");
    for (const want of ["1", "2"]) {
      await add.click();
      const seen = await count.filter({ hasText: new RegExp(`^\\s*${want}\\s*$`) }).waitFor({ timeout: 5_000 }).then(() => true, () => false);
      if (!seen) {
        const now = (await count.allTextContents()).join(" ").trim() || "(no #count on the page)";
        problems.push(`after click ${want} the count is ${now}, expected ${want}`);
        break;
      }
    }
    await page.screenshot({ path: path.join(out, "2-after-clicks.png"), fullPage: true });
  } catch (e) {
    problems.push(`stopped: ${e.message}`);
  } finally {
    await browser.close();
    saveProblems();                                 // the evidence survives a crash
  }
  console.log(problems.length ? `FAIL (${problems.length})\n${problems.join("\n")}` : "PASS");
  process.exit(problems.length ? 1 : 0);
})().catch((e) => { console.error(`could not finish: ${e.message}`); process.exit(2); });
```

Replace the heading, button and count with the app's own. Rules that keep
a test honest:

- **Find elements the way a person does**: `getByRole("button", { name })`,
  `getByLabel("Email")`, `getByText(…)`; a CSS selector or test id only
  when nothing visible names it.
- **Wait for a state, never for time**: `locator.waitFor()`,
  `page.waitForURL(…)`, `page.waitForResponse(…)`; Playwright's actions
  already wait for the element to be ready. `waitForTimeout` hides races.
  A wait for a value passes the moment it appears, so after several
  actions also check the state has settled (the request finished, the
  spinner gone) before calling the value final.
- **Every error counts.** A console error or a failed request is a finding
  even when the assertion passed; report it (some are expected, such as a
  favicon 404: name them, don't hide them).
- **Look at the screenshots** (Read the PNG). Layout faults, overlapping
  text, a blank page behind a passing assertion only show there. Take one
  at a phone width too (`{ width: 390, height: 844 }`) when the app is
  meant for phones.
- **Test the change, then the path around it**: the feature, a wrong input,
  and the page it leads to.
- Logging in: use a test account the person gives you, its password from
  `secrets:` (never typed into the script). A saved signed-in state
  (`context.storageState({ path })`) holds live session cookies: keep it in
  a temporary folder outside the project and outside `workspace/storage`,
  never commit or report it, and delete it when the test ends.

## 3. Stop and report

Stop the server (the job's `stop: true`, or `kill <pid>`), then report:
PASS or FAIL, each problem line, the screenshots' paths
(`workspace/storage/…` so the person can open them), and what was not
tested.

## A suite, not one script

For tests that stay in the repo, `@playwright/test` (Apache-2.0) at the
version the project pins: `playwright.config.ts` with a `webServer` block
(command, url, `reuseExistingServer`) starts and waits for the app by
itself, and `npx playwright test --reporter=line` runs everything; traces
on failure (`trace: "retain-on-failure"`) show each step.
