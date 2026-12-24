// Public links to workspace files.
//
// A share is the one thing here reachable without a credential, so most of
// these tests are about what it must refuse.
//
//   node --test tests/shares.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createShare,
  resolveShare,
  revokeShare,
  listShares,
  pruneShares,
  assertShareablePath,
  contentTypeFor,
  isLive,
  shareUrl,
  syncPublicShares,
  revokeWorkspaceShares,
  moveWorkspaceShares,
} from "../src/shares.ts";

/** A throwaway FOLDRUN_DATA holding one workspace with one file in storage/. */
async function inTempData<T>(fn: (root: string, ws: string) => T | Promise<T>): Promise<T> {
  const previous = process.env.FOLDRUN_DATA;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-share-test-"));
  process.env.FOLDRUN_DATA = root;
  const ws = path.join(root, "acct", "workspaces", "desk");
  fs.mkdirSync(path.join(ws, "storage"), { recursive: true });
  fs.writeFileSync(path.join(ws, "storage", "cover.jpg"), "JPEGBYTES");
  fs.mkdirSync(path.join(ws, "memory"), { recursive: true });
  fs.writeFileSync(path.join(ws, "memory", "notes.md"), "what the desk knows");
  try {
    return await fn(root, ws);
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a share resolves to the bytes on disk", async () => {
  await inTempData(async () => {
    const share = await createShare("acct", "desk", "storage/cover.jpg");
    const hit = await resolveShare(share.token);
    assert.ok(hit, "the token just minted must resolve");
    assert.equal(fs.readFileSync(hit!.file, "utf8"), "JPEGBYTES");
    assert.equal(hit!.share.contentType, "image/jpeg");
  });
});

test("a file held by the file store — an upload, or what a run harvested — can be shared and read back", async () => {
  await inTempData(async () => {
    const { putFile } = await import("../../foldrun-core/src/storage.ts");
    await putFile("acct", "desk", "reports/q3.pdf", Buffer.from("%PDF-1.4 stored"), "user:owner@example.com");
    const share = await createShare("acct", "desk", "storage/reports/q3.pdf");
    const hit = await resolveShare(share.token);
    assert.ok(hit, "a stored file's link resolves though no file sits in the workspace folder");
    assert.equal((await hit!.read())!.toString(), "%PDF-1.4 stored");
    assert.equal(hit!.share.contentType, "application/pdf");
    await assert.rejects(createShare("acct", "desk", "storage/reports/missing.pdf"), /file not found/);
    await revokeShare("acct", share.token, "desk");
    assert.equal(await resolveShare(share.token), null);
  });
});

test("the token is long and random, never derived from the file", async () => {
  await inTempData(async () => {
    const a = await createShare("acct", "desk", "storage/cover.jpg");
    const b = await createShare("acct", "desk", "storage/cover.jpg");
    assert.notEqual(a.token, b.token, "the same file twice must not mint the same link");
    assert.ok(a.token.length >= 32, `token too short to be a credential: ${a.token.length}`);
    assert.doesNotMatch(a.token, /cover/, "a token derived from the path is a guessable share");
  });
});

// The allowlist is the security boundary. Everything an agent could be talked
// into naming has to fail here, not at the route.
test("only produced content can be shared — never how the workspace thinks", () => {
  for (const rel of [
    "memory/notes.md",
    "agents/writer/agent.md",
    "tools/post-image/tool.md",
    "knowledge/pricing.md",
    "state/cursor.md",
    "AGENTS.md",
  ]) {
    assert.throws(() => assertShareablePath(rel), /not a shareable path/, rel);
  }
  for (const rel of ["storage/cover.jpg", "files/report.pdf", "outputs/run-1/out.csv"]) {
    assert.equal(assertShareablePath(rel), rel);
  }
});

test("a path that is not a string, or a ttlDays no date holds, is the caller's plain error — never a TypeError or RangeError (FOL-199)", async () => {
  for (const rel of [7, null, {}, ["storage/cover.jpg"]]) {
    assert.throws(() => assertShareablePath(rel as unknown as string), (e: Error) => e.constructor === Error && /path must be a string/.test(e.message), String(rel));
  }
  await inTempData(async () => {
    for (const ttlDays of [1e20, Number.NaN, Infinity, "3" as unknown as number]) {
      await assert.rejects(createShare("acct", "desk", "storage/cover.jpg", { ttlDays }), (e: Error) => e.constructor === Error && /ttlDays/.test(e.message), String(ttlDays));
    }
    assert.equal((await createShare("acct", "desk", "storage/cover.jpg", { ttlDays: null })).expiresAt, null);
    assert.ok((await createShare("acct", "desk", "storage/cover.jpg", { ttlDays: 2 })).expiresAt);
  });
});

test("traversal cannot climb out of the workspace", () => {
  for (const rel of [
    "storage/../../../etc/passwd",
    "storage/../memory/notes.md",
    "/etc/passwd",
    "../keys.json",
  ]) {
    assert.throws(() => assertShareablePath(rel), /illegal path|not a shareable path/, rel);
  }
});

test("a hand-edited manifest still fails closed", async () => {
  await inTempData(async (root) => {
    const share = await createShare("acct", "desk", "storage/cover.jpg");
    // Someone (or something) rewrites the entry to point at a secret.
    const file = path.join(root, "shares.json");
    const all = JSON.parse(fs.readFileSync(file, "utf8"));
    all[0].path = "memory/notes.md";
    fs.writeFileSync(file, JSON.stringify(all));
    assert.equal(
      await resolveShare(share.token),
      null,
      "the path rule must be enforced on read, not only when the share was made",
    );
  });
});

test("an expired link stops working, and a revoked one cannot come back", async () => {
  await inTempData(async () => {
    const expired = await createShare("acct", "desk", "storage/cover.jpg", { ttlDays: -1 });
    assert.equal(await resolveShare(expired.token), null, "past its expiry");

    const live = await createShare("acct", "desk", "storage/cover.jpg");
    assert.ok(await resolveShare(live.token));
    assert.equal(await revokeShare("acct", live.token), true);
    assert.equal(await resolveShare(live.token), null, "revoked");
    assert.equal(await revokeShare("acct", live.token), false, "revoking twice is not a second event");
  });
});

test("one account cannot revoke another's link", async () => {
  await inTempData(async () => {
    const share = await createShare("acct", "desk", "storage/cover.jpg");
    assert.equal(await revokeShare("someone-else", share.token), false);
    assert.ok(await resolveShare(share.token), "still live — the other account's call did nothing");
  });
});

test("a link to a file that has since been deleted resolves to nothing", async () => {
  await inTempData(async (_root, ws) => {
    const share = await createShare("acct", "desk", "storage/cover.jpg");
    fs.rmSync(path.join(ws, "storage", "cover.jpg"));
    assert.equal(await resolveShare(share.token), null);
  });
});

test("sharing a file that does not exist is refused at creation", async () => {
  await inTempData(async () => {
    await assert.rejects(() => createShare("acct", "desk", "storage/nope.jpg"), /file not found/);
  });
});

test("an unknown token is null, and so is an empty one", async () => {
  await inTempData(async () => {
    assert.equal(await resolveShare("not-a-real-token"), null);
    assert.equal(await resolveShare(""), null);
  });
});

test("listing is per account, newest first", async () => {
  await inTempData(async (root) => {
    const theirs = path.join(root, "other", "workspaces", "desk", "storage");
    fs.mkdirSync(theirs, { recursive: true });
    fs.writeFileSync(path.join(theirs, "cover.jpg"), "THEIRS");

    await createShare("acct", "desk", "storage/cover.jpg");
    await createShare("other", "desk", "storage/cover.jpg");
    const mine = await listShares("acct");
    assert.equal(mine.length, 1);
    assert.equal(mine[0].tenant, "acct");
  });
});

test("pruning drops long-dead entries and keeps live ones", async () => {
  await inTempData(async () => {
    await createShare("acct", "desk", "storage/cover.jpg", { ttlDays: -90 });
    const live = await createShare("acct", "desk", "storage/cover.jpg");
    assert.equal(await pruneShares(30), 1);
    assert.ok(await resolveShare(live.token), "the live one survives the prune");
  });
});

// An SVG is a document that can carry script, and shares are served from our
// own origin to anyone with the link.
test("svg and markdown are served as text, never as themselves", () => {
  assert.equal(contentTypeFor("storage/x.svg"), "text/plain; charset=utf-8");
  assert.equal(contentTypeFor("storage/x.md"), "text/plain; charset=utf-8");
  assert.equal(contentTypeFor("storage/x.jpg"), "image/jpeg");
  assert.equal(contentTypeFor("storage/x.unknown"), "application/octet-stream");
});

test("a link that never expires has to be asked for", async () => {
  await inTempData(async () => {
    const def = await createShare("acct", "desk", "storage/cover.jpg");
    assert.ok(def.expiresAt, "the default must expire");
    const forever = await createShare("acct", "desk", "storage/cover.jpg", { ttlDays: null });
    assert.equal(forever.expiresAt, null);
    assert.ok(isLive(forever));
  });
});

// A share whose URL says localhost is worse than an error: it gets pasted
// somewhere and fails for everyone except the person who made it.
test("a share URL refuses to be built without a public origin", () => {
  const previous = process.env.FOLDRUN_PUBLIC_URL;
  try {
    delete process.env.FOLDRUN_PUBLIC_URL;
    assert.throws(() => shareUrl("abc"), /FOLDRUN_PUBLIC_URL/);
    process.env.FOLDRUN_PUBLIC_URL = "https://app.example.com/";
    assert.equal(shareUrl("abc"), "https://app.example.com/s/abc");
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_PUBLIC_URL;
    else process.env.FOLDRUN_PUBLIC_URL = previous;
  }
});

// storage/public/ — the platform mints these, because the agent cannot.
//
// A run's sandbox is denied every private network range on purpose, so a step
// has no route to this platform's API and no way to ask for a URL. Handing
// sandboxes an API key to fix that would give every step editor rights over
// the whole account. Instead the platform publishes the directory after the
// step, and the next step reads a plain JSON file with no network at all.
test("everything in storage/public/ gets a link, written where the next step can read it", async () => {
  const previous = process.env.FOLDRUN_PUBLIC_URL;
  process.env.FOLDRUN_PUBLIC_URL = "https://example.test";
  try {
    await inTempData(async (root, ws) => {
      fs.mkdirSync(path.join(ws, "storage", "public", "gbp"), { recursive: true });
      fs.writeFileSync(path.join(ws, "storage", "public", "gbp", "nsw.jpg"), "IMG");

      const first = await syncPublicShares("acct", "desk", { withhold: () => null });
      assert.deepEqual(first.added, ["storage/public/gbp/nsw.jpg"]);
      const url = first.urls["storage/public/gbp/nsw.jpg"];
      assert.match(url, /^https:\/\/example\.test\/s\/.+/);

      const manifest = path.join(ws, "storage", "public-urls.json");
      assert.ok(fs.existsSync(manifest), "the next step reads this, so it must exist");
      assert.equal(JSON.parse(fs.readFileSync(manifest, "utf8"))["storage/public/gbp/nsw.jpg"], url);

      // The index of what is public must not itself be inside the public dir.
      assert.ok(
        !fs.existsSync(path.join(ws, "storage", "public", "public-urls.json")),
        "the manifest would otherwise publish the list of every public file",
      );

      // Running again is not a second publish — the URL has to be stable, or a
      // link handed out on one step stops matching on the next.
      const second = await syncPublicShares("acct", "desk", { withhold: () => null });
      assert.deepEqual(second.added, [], "already shared");
      assert.equal(second.urls["storage/public/gbp/nsw.jpg"], url, "the URL must not churn");
    });
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_PUBLIC_URL;
    else process.env.FOLDRUN_PUBLIC_URL = previous;
  }
});

test("a large file in storage/public/ is checked and kept from a private copy, never whole; a secret in it still withholds it", async () => {
  const previous = process.env.FOLDRUN_PUBLIC_URL, tmpBefore = process.env.TMPDIR;
  process.env.FOLDRUN_PUBLIC_URL = "https://example.test";
  try {
    await inTempData(async (root, ws) => {
      const tmp = path.join(root, "own-tmp");
      fs.mkdirSync(tmp);
      process.env.TMPDIR = tmp;
      const dir = path.join(ws, "storage", "public"), file = path.join(dir, "film.mp4");
      fs.mkdirSync(dir, { recursive: true });
      const bytes = crypto.randomBytes(9 * 1024 * 1024);
      fs.writeFileSync(file, bytes);
      fs.writeFileSync(path.join(dir, "small.txt"), "small");
      const seen: string[] = [];
      const opts = (why: string | null) => ({
        withhold: (rel: string, b: Buffer) => { seen.push(`${rel} ${b.length}`); return null; },
        withholdFile: async (rel: string, copy: string, sha: string) => {
          seen.push(`${rel} copy`);
          assert.notEqual(copy, file, "a copy nobody writes");
          // Written again while it is checked: the copy is what was hashed.
          fs.writeFileSync(file, crypto.randomBytes(9 * 1024 * 1024));
          assert.equal(crypto.createHash("sha256").update(fs.readFileSync(copy)).digest("hex"), sha);
          fs.writeFileSync(file, bytes);
          return why;
        },
      });
      const first = await syncPublicShares("acct", "desk", opts(null));
      assert.deepEqual(first.added.sort(), ["storage/public/film.mp4", "storage/public/small.txt"]);
      assert.deepEqual(seen, ["storage/public/film.mp4 copy", "storage/public/small.txt 5"]);
      const link = (await listShares("acct", "desk")).find((s) => s.path === "storage/public/film.mp4")!;
      assert.equal(link.checked, crypto.createHash("sha256").update(bytes).digest("hex"));
      const served = await resolveShare(link.token);
      assert.ok(served && Buffer.compare((await served.read())!, bytes) === 0, "the link serves the bytes");
      const second = await syncPublicShares("acct", "desk", opts("it holds the secret CRM_TOKEN"));
      assert.deepEqual(second.withheld, [{ path: "storage/public/film.mp4", why: "it holds the secret CRM_TOKEN", revoked: 1 }]);
      assert.equal(await resolveShare(link.token), null);
      assert.deepEqual(fs.readdirSync(tmp), [], "no copy left");
    });
  } finally {
    if (tmpBefore === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmpBefore;
    if (previous === undefined) delete process.env.FOLDRUN_PUBLIC_URL;
    else process.env.FOLDRUN_PUBLIC_URL = previous;
  }
});

test("no room for the private copy of a large public file: its links stay, a person's too (review, 25 Dec 2026)", async () => {
  const previous = process.env.FOLDRUN_PUBLIC_URL, tmpBefore = process.env.TMPDIR;
  process.env.FOLDRUN_PUBLIC_URL = "https://example.test";
  try {
    await inTempData(async (root, ws) => {
      const dir = path.join(ws, "storage", "public");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "film.mp4"), crypto.randomBytes(9 * 1024 * 1024));
      const opts = { withhold: () => null, withholdFile: async () => null };
      const first = await syncPublicShares("acct", "desk", opts);
      const mine = await createShare("acct", "desk", "storage/public/film.mp4", { ttlDays: null, createdBy: "a@example.com" });
      process.env.TMPDIR = path.join(root, "no-such-folder");
      const second = await syncPublicShares("acct", "desk", opts);
      assert.equal(second.withheld, undefined);
      assert.deepEqual(second.urls, first.urls, "the same URL");
      assert.ok(await resolveShare(mine.token), "the person's link still works");
      // Checked still: whole, with the other question.
      const third = await syncPublicShares("acct", "desk", { ...opts, withhold: () => "it holds the secret P" });
      assert.equal(third.withheld?.length, 1);
      assert.equal(await resolveShare(mine.token), null);
    });
  } finally {
    if (tmpBefore === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmpBefore;
    if (previous === undefined) delete process.env.FOLDRUN_PUBLIC_URL;
    else process.env.FOLDRUN_PUBLIC_URL = previous;
  }
});

test("a large public file written while it is copied: one whole version is published, never half of each", async () => {
  const previous = process.env.FOLDRUN_PUBLIC_URL;
  process.env.FOLDRUN_PUBLIC_URL = "https://example.test";
  try {
    await inTempData(async (_root, ws) => {
      const file = path.join(ws, "storage", "public", "film.mp4");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const a = Buffer.alloc(24 * 1024 * 1024, "a"), b = Buffer.alloc(24 * 1024 * 1024, "b");
      fs.writeFileSync(file, a);
      let kinds: Set<number> = new Set();
      const pass = syncPublicShares("acct", "desk", { withhold: (_r: string, x: Buffer) => { kinds = new Set([x[0]!, x[x.length - 1]!]); return null; }, withholdFile: async (_r: string, copy: string) => { const x = fs.readFileSync(copy); kinds = new Set([x[0]!, x[x.length - 1]!]); return null; } });
      await new Promise((r) => setTimeout(r, 8));
      fs.writeFileSync(file, b);
      await pass;
      assert.equal(kinds.size, 1);
    });
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_PUBLIC_URL;
    else process.env.FOLDRUN_PUBLIC_URL = previous;
  }
});

test("auto-shared links do not expire — a public asset URL that dies is a silent breakage", async () => {
  const previous = process.env.FOLDRUN_PUBLIC_URL;
  process.env.FOLDRUN_PUBLIC_URL = "https://example.test";
  try {
    await inTempData(async (_root, ws) => {
      fs.mkdirSync(path.join(ws, "storage", "public"), { recursive: true });
      fs.writeFileSync(path.join(ws, "storage", "public", "a.jpg"), "IMG");
      await syncPublicShares("acct", "desk", { withhold: () => null });
      const share = (await listShares("acct", "desk")).find((s) => s.path === "storage/public/a.jpg");
      assert.ok(share);
      assert.equal(share!.expiresAt, null);
    });
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_PUBLIC_URL;
    else process.env.FOLDRUN_PUBLIC_URL = previous;
  }
});

test("a file in storage/public/ that holds a secret gets no link, and the link it had is revoked (FOL-782)", async () => {
  const previous = process.env.FOLDRUN_PUBLIC_URL;
  process.env.FOLDRUN_PUBLIC_URL = "https://example.test";
  try {
    await inTempData(async (_root, ws) => {
      const dir = path.join(ws, "storage", "public");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "report.txt"), "all fine");
      fs.writeFileSync(path.join(dir, "logo.png"), "IMG");
      const first = await syncPublicShares("acct", "desk", { withhold: () => null });
      assert.deepEqual(first.added, ["storage/public/logo.png", "storage/public/report.txt"]);
      const oldUrl = first.urls["storage/public/report.txt"];

      // A later step writes a secret into the file that is already public.
      fs.writeFileSync(path.join(dir, "report.txt"), "key=SECRET-VALUE-123456789");
      const withhold = (_rel: string, bytes: Buffer) => (bytes.toString("utf8").includes("SECRET-VALUE-123456789") ? "it holds the secret STRIPE_KEY" : null);
      const second = await syncPublicShares("acct", "desk", { withhold });
      assert.deepEqual(second.withheld, [{ path: "storage/public/report.txt", why: "it holds the secret STRIPE_KEY", revoked: 1 }]);
      assert.equal(second.urls["storage/public/report.txt"], undefined, "not in the manifest");
      assert.ok(second.urls["storage/public/logo.png"], "the clean file keeps its link");
      const live = (await listShares("acct", "desk")).filter((s) => !s.revokedAt && s.path === "storage/public/report.txt");
      assert.equal(live.length, 0, "the old link no longer serves it");
      assert.ok(!JSON.stringify(JSON.parse(fs.readFileSync(path.join(ws, "storage", "public-urls.json"), "utf8"))).includes(oldUrl.split("/s/")[1]!));

      // A checker that throws withholds too: unread is never published.
      const third = await syncPublicShares("acct", "desk", { withhold: (rel: string) => { if (rel.endsWith("logo.png")) throw new Error("io"); return null; } });
      assert.equal(third.withheld?.[0]?.path, "storage/public/logo.png");
      assert.match(third.withheld![0]!.why, /could not be checked/);
    });
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_PUBLIC_URL;
    else process.env.FOLDRUN_PUBLIC_URL = previous;
  }
});

// ---------- FOL-782: checked versions (owner, 15 Dec 2026) ----------

const withOrigin = async (body: () => Promise<void>, origin: string | null = "https://example.test") => {
  const previous = process.env.FOLDRUN_PUBLIC_URL;
  if (origin === null) delete process.env.FOLDRUN_PUBLIC_URL;
  else process.env.FOLDRUN_PUBLIC_URL = origin;
  try {
    await body();
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_PUBLIC_URL;
    else process.env.FOLDRUN_PUBLIC_URL = previous;
  }
};
const clean = () => null;
const served = async (url: string) => {
  const hit = await resolveShare(url.split("/s/")[1]!);
  const got = hit ? await hit.open() : null;
  return got ? Buffer.from(await new Response(got.body).arrayBuffer()).toString() : null;
};

test("an automatic link serves the checked version only: a later edit is not served until a check passes it", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const f = path.join(ws, "storage", "public", "r.txt");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "version one");
      const { urls } = await syncPublicShares("acct", "desk", { withhold: clean });
      const url = urls["storage/public/r.txt"]!;
      assert.equal(await served(url), "version one");

      fs.writeFileSync(f, "version two, not checked yet");
      assert.equal(await served(url), "version one", "the link still serves the checked copy, never the unchecked edit");
      const hit = await resolveShare(url.split("/s/")[1]!);
      assert.equal((await hit?.read())?.toString(), "version one");
      assert.equal(await hit?.size(), "version one".length);

      const again = await syncPublicShares("acct", "desk", { withhold: clean });
      assert.equal(again.urls["storage/public/r.txt"], url, "the same link, now for the checked new version");
      assert.equal(await served(url), "version two, not checked yet");
    });
  });
});

test("a link minted before the check (no checked version) serves nothing until a check passes its file", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const f = path.join(ws, "storage", "public", "old.txt");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "from before");
      const legacy = await createShare("acct", "desk", "storage/public/old.txt", { ttlDays: null, createdBy: "storage/public" });
      assert.equal(await resolveShare(legacy.token), null);
      const { urls } = await syncPublicShares("acct", "desk", { withhold: clean });
      assert.ok(urls["storage/public/old.txt"]!.endsWith(legacy.token), "the same link, now checked");
      assert.equal(await served(urls["storage/public/old.txt"]!), "from before");
    });
  });
});

test("a person's own link to a public file is left alone; the manifest gets a checked automatic link", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const f = path.join(ws, "storage", "public", "m.txt");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "hello");
      const manual = await createShare("acct", "desk", "storage/public/m.txt", { ttlDays: 7, createdBy: "ana@example.com" });
      const { urls } = await syncPublicShares("acct", "desk", { withhold: clean });
      assert.ok(!urls["storage/public/m.txt"]!.endsWith(manual.token));
      const auto = (await listShares("acct", "desk")).find((x) => x.createdBy === "storage/public" && x.path === "storage/public/m.txt");
      assert.ok(auto?.checked);
    });
  });
});

test("an inconclusive check withholds the file this time but is not remembered", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const f = path.join(ws, "storage", "public", "t.txt");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "fine");
      const first = await syncPublicShares("acct", "desk", { withhold: () => { throw new Error("io"); } });
      assert.match(first.withheld![0]!.why, /could not be checked/);
      const second = await syncPublicShares("acct", "desk", { withhold: clean });
      assert.ok(second.urls["storage/public/t.txt"]);
    });
  });
});

test("pruning old links keeps the record of a version found holding a secret", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const f = path.join(ws, "storage", "public", "p.txt");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "secret inside");
      await syncPublicShares("acct", "desk", { withhold: () => "it holds the secret P" });
      assert.equal(await pruneShares(-1), 0, "nothing pruned: the only dead record is the withheld one");
      assert.equal((await listShares("acct", "desk")).length, 0, "a withheld record is not a link, and is not listed as one");
      const later = await syncPublicShares("acct", "desk", { withhold: clean });
      assert.equal(later.withheld?.[0]?.why, "an earlier run found a secret in this exact file");
    });
  });
});

test("withheld bytes stay withheld under another name", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const dir = path.join(ws, "storage", "public");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "a.txt"), "the same secret bytes");
      await syncPublicShares("acct", "desk", { withhold: () => "it holds the secret A" });
      fs.renameSync(path.join(dir, "a.txt"), path.join(dir, "renamed.txt"));
      const later = await syncPublicShares("acct", "desk", { withhold: clean });
      assert.equal(later.withheld?.[0]?.path, "storage/public/renamed.txt");
      assert.equal(later.urls["storage/public/renamed.txt"], undefined);
    });
  });
});

test("two passes at once: the one that finds a secret wins, the other mints nothing for those bytes", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const dir = path.join(ws, "storage", "public");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "c.txt"), "contested");
      const [a, b2] = await Promise.all([
        syncPublicShares("acct", "desk", { withhold: () => "it holds the secret C" }),
        syncPublicShares("acct", "desk", { withhold: clean }),
      ]);
      assert.equal(a.withheld?.[0]?.why, "it holds the secret C");
      assert.equal(b2.urls["storage/public/c.txt"], undefined, "the second pass waited and saw the first one's finding");
      assert.equal((await listShares("acct", "desk")).filter((x) => !x.revokedAt).length, 0);
    });
  });
});

test("an unreadable public file loses a person's link too", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const f = path.join(ws, "storage", "public", "big.bin");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "0123456789");
      const manual = await createShare("acct", "desk", "storage/public/big.bin", { ttlDays: 7, createdBy: "ana@example.com" });
      const prev = process.env.FOLDRUN_STORAGE_MAX_MB;
      process.env.FOLDRUN_STORAGE_MAX_MB = "0.000001";
      try {
        const r = await syncPublicShares("acct", "desk", { withhold: clean });
        assert.equal(r.withheld?.[0]?.why, "it is too large to check");
      } finally {
        if (prev === undefined) delete process.env.FOLDRUN_STORAGE_MAX_MB;
        else process.env.FOLDRUN_STORAGE_MAX_MB = prev;
      }
      assert.equal(await resolveShare(manual.token), null);
    });
  });
});

test("revoking an automatic link lets its checked copy go", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const { readIndex } = await import("../../foldrun-core/src/storage.ts");
      const f = path.join(ws, "storage", "public", "g.txt");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "kept then let go");
      await syncPublicShares("acct", "desk", { withhold: clean });
      const held = () => readIndex("acct", "desk").files.filter((x) => x.path.includes("public-versions/")).length;
      assert.equal(held(), 1);
      const auto = (await listShares("acct", "desk")).find((x) => x.createdBy === "storage/public")!;
      assert.ok(await revokeShare("acct", auto.token, "desk"));
      assert.equal(held(), 0);
    });
  });
});

test("bytes found holding a secret lose their link under every name", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const dir = path.join(ws, "storage", "public");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "one.txt"), "same bytes");
      const first = await syncPublicShares("acct", "desk", { withhold: clean });
      fs.writeFileSync(path.join(dir, "two.txt"), "same bytes");
      // A run that knows the secret sees it in the copy and in the original.
      const r = await syncPublicShares("acct", "desk", { withhold: () => "it holds the secret D" });
      assert.deepEqual(r.withheld?.map((x) => x.path).sort(), ["storage/public/one.txt", "storage/public/two.txt"]);
      assert.equal(await served(first.urls["storage/public/one.txt"]!), null);
    });
  });
});

test("a public folder swapped for a link loses the links of the files beneath it, a person's included", { skip: process.platform === "win32" }, async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const sub = path.join(ws, "storage", "public", "imgs");
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, "a.txt"), "fine");
      const manual = await createShare("acct", "desk", "storage/public/imgs/a.txt", { ttlDays: 7, createdBy: "ana@example.com" });
      await syncPublicShares("acct", "desk", { withhold: clean });
      const priv = path.join(ws, "storage", "private");
      fs.mkdirSync(priv, { recursive: true });
      fs.writeFileSync(path.join(priv, "a.txt"), "private");
      fs.rmSync(sub, { recursive: true });
      fs.symlinkSync(priv, sub);
      await syncPublicShares("acct", "desk", { withhold: clean });
      assert.equal(await resolveShare(manual.token), null);
      assert.equal((await listShares("acct", "desk")).filter((x) => !x.revokedAt).length, 0);
    });
  });
});

test("without a check nothing is published", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      fs.mkdirSync(path.join(ws, "storage", "public"), { recursive: true });
      fs.writeFileSync(path.join(ws, "storage", "public", "x.txt"), "x");
      assert.deepEqual(await syncPublicShares("acct", "desk"), { added: [], urls: {} });
    });
  });
});

test("a version found holding a secret stays withheld in a later run that does not know the secret", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const f = path.join(ws, "storage", "public", "k.txt");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "token abc");
      const first = await syncPublicShares("acct", "desk", { withhold: () => "it holds the secret T" });
      assert.equal(first.withheld?.[0]?.why, "it holds the secret T");
      const later = await syncPublicShares("acct", "desk", { withhold: clean });
      assert.equal(later.withheld?.[0]?.why, "an earlier run found a secret in this exact file");
      assert.equal(later.urls["storage/public/k.txt"], undefined);
      // Fixed: different bytes, checked clean, published.
      fs.writeFileSync(f, "token gone");
      const fixed = await syncPublicShares("acct", "desk", { withhold: clean });
      assert.ok(fixed.urls["storage/public/k.txt"]);
      assert.equal(fixed.withheld, undefined);
    });
  });
});

test("a published file swapped for a link loses its automatic link", { skip: process.platform === "win32" }, async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const dir = path.join(ws, "storage", "public");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "a.txt"), "fine");
      fs.writeFileSync(path.join(ws, "storage", "secret.txt"), "private");
      const { urls } = await syncPublicShares("acct", "desk", { withhold: clean });
      fs.rmSync(path.join(dir, "a.txt"));
      fs.symlinkSync(path.join(ws, "storage", "secret.txt"), path.join(dir, "a.txt"));
      const after = await syncPublicShares("acct", "desk", { withhold: clean });
      assert.deepEqual(after.withheld, [{ path: "storage/public/a.txt", why: "it is no longer a plain file", revoked: 1 }]);
      assert.equal(await served(urls["storage/public/a.txt"]!), null);
    });
  });
});

test("the checked copy lives in the object store: it is served when the disk copy is gone, and an unchecked store write does not reach the link", async () => {
  await withOrigin(async () => {
    await inTempData(async (_root, ws) => {
      const { putFile } = await import("../../foldrun-core/src/storage.ts");
      const f = path.join(ws, "storage", "public", "o.txt");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "checked bytes");
      const { urls } = await syncPublicShares("acct", "desk", { withhold: clean });
      // The run ends: storage/ goes to the object store, the disk copy goes.
      await putFile("acct", "desk", "public/o.txt", Buffer.from("checked bytes"), "run:r1");
      fs.rmSync(f);
      assert.equal(await served(urls["storage/public/o.txt"]!), "checked bytes", "served from the store");
      // A later write lands in the store without a check: the link still
      // serves the checked copy, kept apart by its hash.
      await putFile("acct", "desk", "public/o.txt", Buffer.from("changed in the store"), "user:someone@example.com");
      assert.equal(await served(urls["storage/public/o.txt"]!), "checked bytes");
    });
  });
});

test("with no public origin a withheld file's old link is still revoked", async () => {
  let url = "";
  await inTempData(async (_root, ws) => {
    const f = path.join(ws, "storage", "public", "n.txt");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, "ok");
    await withOrigin(async () => {
      url = (await syncPublicShares("acct", "desk", { withhold: clean })).urls["storage/public/n.txt"]!;
    });
    fs.writeFileSync(f, "now a secret");
    await withOrigin(async () => {
      assert.equal(process.env.FOLDRUN_PUBLIC_URL, undefined, "really no origin");
      const r = await syncPublicShares("acct", "desk", { withhold: () => "it holds the secret S" });
      assert.equal(r.withheld?.[0]?.revoked, 1);
    }, null);
    assert.equal(await resolveShare(url.split("/s/")[1]!), null);
  });
});

test("with no public origin nothing is minted and no manifest is written", async () => {
  const previous = process.env.FOLDRUN_PUBLIC_URL;
  delete process.env.FOLDRUN_PUBLIC_URL;
  try {
    await inTempData(async (_root, ws) => {
      fs.mkdirSync(path.join(ws, "storage", "public"), { recursive: true });
      fs.writeFileSync(path.join(ws, "storage", "public", "a.jpg"), "IMG");
      assert.deepEqual(await syncPublicShares("acct", "desk", { withhold: () => null }), { added: [], urls: {} });
      assert.ok(
        !fs.existsSync(path.join(ws, "storage", "public-urls.json")),
        "a manifest of links that resolve nowhere is worse than none",
      );
    });
  } finally {
    if (previous !== undefined) process.env.FOLDRUN_PUBLIC_URL = previous;
  }
});

// ---------- 30 Oct 2026 ----------

const text = async (body: ReadableStream<Uint8Array>) => Buffer.from(await new Response(body).arrayBuffer()).toString();

test("a link is served as a stream with its length, and its size is read without the bytes", async () => {
  await inTempData(async () => {
    const { putFile } = await import("../../foldrun-core/src/storage.ts");
    await putFile("acct", "desk", "reports/q3.pdf", Buffer.from("%PDF-1.4 stored"), "user:owner@example.com");
    for (const [rel, want] of [["storage/cover.jpg", "JPEGBYTES"], ["storage/reports/q3.pdf", "%PDF-1.4 stored"]]) {
      const hit = (await resolveShare((await createShare("acct", "desk", rel)).token))!;
      assert.equal(await hit.size(), want.length, `${rel}: size`);
      const opened = (await hit.open())!;
      assert.equal(opened.size, want.length);
      assert.equal(await text(opened.body), want, `${rel}: bytes`);
    }
  });
});

test("a link through a symlink is refused: only a file inside the workspace is served", async () => {
  await inTempData(async (root, ws) => {
    const outside = path.join(root, "other-acct-secret.txt");
    fs.writeFileSync(outside, "not this workspace's");
    fs.mkdirSync(path.join(ws, "outputs"), { recursive: true });
    fs.symlinkSync(outside, path.join(ws, "outputs", "x.txt"));
    await assert.rejects(createShare("acct", "desk", "outputs/x.txt"), /file not found/);
    // A link minted before the file became a symlink stops resolving too.
    fs.writeFileSync(path.join(ws, "outputs", "y.txt"), "mine");
    const share = await createShare("acct", "desk", "outputs/y.txt");
    fs.rmSync(path.join(ws, "outputs", "y.txt"));
    fs.symlinkSync(outside, path.join(ws, "outputs", "y.txt"));
    assert.equal(await resolveShare(share.token), null);
  });
});

test("a file swapped for a symlink AFTER the link resolved is not served (SYMRACE)", async () => {
  await inTempData(async (root, ws) => {
    const outside = path.join(root, "other-acct-secret.txt");
    fs.writeFileSync(outside, "not this workspace's");
    fs.mkdirSync(path.join(ws, "outputs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "outputs", "z.txt"), "mine");
    const share = await createShare("acct", "desk", "outputs/z.txt");
    const hit = await resolveShare(share.token);
    assert.ok(hit);
    // resolve checked the file; an agent swaps it before the bytes are read
    fs.rmSync(path.join(ws, "outputs", "z.txt"));
    fs.symlinkSync(outside, path.join(ws, "outputs", "z.txt"));
    assert.equal(await hit!.read(), null, "read followed the link");
    assert.equal(await hit!.open(), null, "open followed the link");
    assert.equal(await hit!.size(), null, "size followed the link");
  });
});

test("a file swapped for a FIFO after the link resolved is refused and does not block (SYMRACE)", { skip: process.platform === "win32", timeout: 20_000 }, async () => {
  await inTempData(async (_root, ws) => {
    fs.mkdirSync(path.join(ws, "outputs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "outputs", "p.txt"), "mine");
    const share = await createShare("acct", "desk", "outputs/p.txt");
    const hit = await resolveShare(share.token);
    assert.ok(hit);
    fs.rmSync(path.join(ws, "outputs", "p.txt"));
    execFileSync("mkfifo", [path.join(ws, "outputs", "p.txt")]);
    assert.equal(await hit!.read(), null);
    assert.equal(await hit!.open(), null);
  });
});

test("deleting a workspace revokes its links — and only its own", async () => {
  await inTempData(async (root) => {
    fs.mkdirSync(path.join(root, "acct", "workspaces", "other", "storage"), { recursive: true });
    fs.writeFileSync(path.join(root, "acct", "workspaces", "other", "storage", "a.txt"), "a");
    const mine = await createShare("acct", "desk", "storage/cover.jpg", { ttlDays: null });
    const theirs = await createShare("acct", "other", "storage/a.txt");
    assert.equal(await revokeWorkspaceShares("acct", "desk"), 1);
    assert.equal(await resolveShare(mine.token), null);
    assert.ok(await resolveShare(theirs.token), "another workspace's link is untouched");
    // Revoked, not deleted: the list still says why the link stopped.
    assert.ok((await listShares("acct", "desk"))[0].revokedAt);
  });
});

test("renaming a workspace moves its links, and revokes a stale one left under the new name", async () => {
  await inTempData(async (root, ws) => {
    const stale = await createShare("acct", "desk", "storage/cover.jpg", { ttlDays: null });
    // Pretend `stale` was minted by a workspace called "renamed" that is gone.
    const file = path.join(root, "shares.json");
    const rows = JSON.parse(fs.readFileSync(file, "utf8"));
    rows[0].workspace = "renamed";
    fs.writeFileSync(file, JSON.stringify(rows));
    const live = await createShare("acct", "desk", "storage/cover.jpg");
    fs.renameSync(ws, path.join(root, "acct", "workspaces", "renamed"));
    assert.equal(await moveWorkspaceShares("acct", "desk", "renamed"), 1);
    const hit = await resolveShare(live.token);
    assert.equal(hit?.share.workspace, "renamed", "the link follows the workspace");
    assert.equal(await resolveShare(stale.token), null, "a link of the gone workspace does not serve this one");
  });
});

test("a file a run saved holding one of its secrets cannot be shared, and a link made before the mark serves nothing (FOL-808)", async () => {
  await inTempData(async (_root, ws) => {
    const { putFile, harvestFiles } = await import("../../foldrun-core/src/storage.ts");
    await putFile("acct", "desk", "out/debug.txt", Buffer.from("clean at first"), "run:r1");
    const before = await createShare("acct", "desk", "storage/out/debug.txt", { ttlDays: 7, createdBy: "ana@example.com" });
    assert.ok(await resolveShare(before.token));
    // The next run writes its secret into the file; its save marks it.
    fs.mkdirSync(path.join(ws, "storage", "out"), { recursive: true });
    fs.writeFileSync(path.join(ws, "storage", "out", "debug.txt"), "token=abc");
    await harvestFiles("acct", "desk", "run:r2", { check: async () => "it holds the secret CRM_TOKEN" });
    assert.equal(await resolveShare(before.token), null, "the earlier link serves nothing now");
    await assert.rejects(createShare("acct", "desk", "storage/out/debug.txt"), (e: Error & { status?: number }) => e.status === 409 && /cannot be shared: it holds the secret CRM_TOKEN/.test(e.message));
    // A person fixes it by hand: the mark goes and the same link serves again.
    // The workspace folder still holds the run's copy with the secret: the
    // link serves the store's version, the one whose mark was checked.
    await putFile("acct", "desk", "out/debug.txt", Buffer.from("fixed"), "user:ana@example.com");
    assert.equal(fs.readFileSync(path.join(ws, "storage", "out", "debug.txt"), "utf8"), "token=abc");
    const hit = await resolveShare(before.token);
    assert.equal((await hit!.read())!.toString(), "fixed");
    const opened = await hit!.open();
    assert.equal(Buffer.from(await new Response(opened!.body).arrayBuffer()).toString(), "fixed");
  });
});

test("a link to a path that is a link to a marked storage file serves nothing (FOL-808)", { skip: process.platform === "win32" }, async () => {
  await inTempData(async (_root, ws) => {
    const { harvestFiles } = await import("../../foldrun-core/src/storage.ts");
    fs.writeFileSync(path.join(ws, "storage", "debug.txt"), "token=abc");
    await harvestFiles("acct", "desk", "run:r1", { check: async () => "it holds the secret CRM_TOKEN" });
    fs.mkdirSync(path.join(ws, "outputs"), { recursive: true });
    fs.symlinkSync(path.join(ws, "storage", "debug.txt"), path.join(ws, "outputs", "alias.txt"));
    await assert.rejects(createShare("acct", "desk", "outputs/alias.txt"), /cannot be shared: it holds the secret CRM_TOKEN/);
  });
});

test("an alias to a stored file serves the store's checked version, and foldrun's own held copies cannot be shared (FOL-808)", { skip: process.platform === "win32" }, async () => {
  await inTempData(async (_root, ws) => {
    const { putFile, resolveRunInputs, holdRunInputs } = await import("../../foldrun-core/src/storage.ts");
    await putFile("acct", "desk", "notes.txt", Buffer.from("the store's version"), "user:ana@example.com");
    // The workspace mirror holds older bytes; the alias must not serve them.
    fs.writeFileSync(path.join(ws, "storage", "notes.txt"), "an older mirror copy");
    fs.mkdirSync(path.join(ws, "outputs"), { recursive: true });
    fs.symlinkSync(path.join(ws, "storage", "notes.txt"), path.join(ws, "outputs", "notes-link.txt"));
    const made = await createShare("acct", "desk", "outputs/notes-link.txt");
    const hit = await resolveShare(made.token);
    assert.equal((await hit!.read())!.toString(), "the store's version");
    await holdRunInputs("acct", "desk", "run-h2", resolveRunInputs("acct", "desk", ["notes.txt"]));
    await assert.rejects(createShare("acct", "desk", "storage/.foldrun/run-inputs/run-h2/notes.txt"), /cannot be shared|file not found|not a shareable/);
  });
});
