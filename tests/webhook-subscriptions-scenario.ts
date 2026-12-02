// The account webhook subscriptions (FOL-683), one scenario run on both
// stores: webhook-subscriptions.test.ts on the files,
// webhook-subscriptions-db.test.ts on Postgres.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";

export interface Seen {
  headers: http.IncomingHttpHeaders;
  body: string;
  url: string;
}

/** A receiver answering `answer.status`, recording every request. */
export async function receiver(): Promise<{ port: number; seen: Seen[]; answer: { status: number }; close: () => void }> {
  const seen: Seen[] = [];
  const answer = { status: 204 };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body, url: req.url ?? "" });
      res.writeHead(answer.status).end(answer.status >= 400 ? "down" : "");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as { port: number }).port, seen, answer, close: () => server.close() };
}

/** A project's delete, as the workspace route runs it: under the project's
 *  lock (Postgres: the session-messages delete; files: the in-process hold). */
async function raceDelete(tenant: string, workspace: string, steps: () => Promise<void>): Promise<void> {
  const { deleteWorkspaceSessionMessages } = await import("../src/session-messages.ts");
  const { holdingProjectsForSubscriptions } = await import("../src/webhook-subscriptions.ts");
  await deleteWorkspaceSessionMessages(tenant, workspace, () => holdingProjectsForSubscriptions(tenant, [workspace], steps));
}

export async function scenario(tenant: string, root: string): Promise<void> {
  const subs = await import("../src/webhook-subscriptions.ts");
  const wd = await import("../src/webhook-deliveries.ts");
  const { verifyStandard } = await import("../../foldrun-core/src/standard-webhooks.ts");
  const { sendRunNotification } = await import("../../foldrun-core/src/notify.ts");
  const rx = await receiver();
  const at = (p: string) => `http://127.0.0.1:${rx.port}${p}`;
  const dir = (ws: string) => path.join(root, tenant, "workspaces", ws);
  for (const ws of ["desk", "other"]) fs.mkdirSync(dir(ws), { recursive: true });
  try {
    // ---- a project filter holds names as projects are made, or nothing
    assert.match(subs.subscriptionProblem({ url: at("/x"), events: ["failed"], workspaces: ["Sales"] }, { partial: false }) ?? "", /kebab-case/);
    assert.equal(subs.subscriptionProblem({ url: at("/x"), events: ["failed"], workspaces: ["sales-desk"] }, { partial: false }), null);

    // ---- made, and the secret shown once
    const a = await subs.createSubscription(tenant, { url: at("/a"), events: ["failed"], description: "ops" }, "u1");
    const b = await subs.createSubscription(tenant, { url: at("/b"), events: ["completed"], workspaces: ["other"] }, "u1");
    const c = await subs.createSubscription(tenant, { url: at("/c"), events: ["*"], workspaces: ["desk"] }, "u1");
    assert.match(a.secret, /^whsec_[A-Za-z0-9+/]{43}=$/);
    assert.notEqual(a.secret, b.secret);
    assert.match(a.subscription.id, /^whs_[0-9a-f]{24}$/);
    const listed = await subs.listSubscriptions(tenant);
    assert.deepEqual(listed.map((s) => s.id), [a.subscription.id, b.subscription.id, c.subscription.id]);
    assert.ok(!JSON.stringify(listed).includes(a.secret.slice(6, 30)), "a list never carries the secret");
    assert.equal(listed[0].secretHint, `${a.secret.slice(0, 10)}…`);
    assert.equal("secret" in listed[0], false);

    // ---- a failed run in desk: A (failed, every workspace) and C (*, desk); B not
    rx.seen.length = 0;
    const run = { id: "run-s1", flow: "publish", status: "failed" as const, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), steps: [] };
    await sendRunNotification(tenant, "desk", run as never);
    assert.deepEqual(rx.seen.map((x) => x.url).sort(), ["/a", "/c"]);
    const toA = rx.seen.find((x) => x.url === "/a")!;
    const v = verifyStandard(a.secret, (n) => (toA.headers[n] as string | undefined) ?? null, toA.body);
    assert.ok(v.ok, `A's delivery is signed with A's secret: ${v.reason}`);
    assert.ok(!verifyStandard(c.secret, (n) => (toA.headers[n] as string | undefined) ?? null, toA.body).ok, "not with another's");
    assert.equal(toA.headers["x-foldrun-subscription"], a.subscription.id);
    assert.equal(toA.headers["x-foldrun-event"], "failed");
    assert.equal(JSON.parse(toA.body).runId, "run-s1");
    const logA = await wd.listSubscriptionDeliveries(tenant, a.subscription.id);
    assert.equal(logA.total, 1);
    assert.equal(logA.deliveries[0].status, "delivered");
    assert.equal(logA.deliveries[0].workspace, "desk");
    // The workspace's own notify: log never shows a subscription's delivery.
    assert.equal((await wd.listDeliveries(tenant, "desk")).total, 0);
    // Another subscription's id does not open A's delivery.
    assert.equal(await wd.getSubscriptionDelivery(tenant, c.subscription.id, logA.deliveries[0].id), null);

    // ---- the receiver is down: recorded, lined up a minute later, retried by the sweep
    rx.seen.length = 0;
    rx.answer.status = 503;
    await wd.publishSubscriptionEvent(tenant, "desk", { event: "failed", body: JSON.stringify({ text: "x", status: "failed" }) });
    const pendingA = (await wd.listSubscriptionDeliveries(tenant, a.subscription.id, { status: "pending" })).deliveries[0];
    assert.ok(pendingA, "A's failed first attempt is pending");
    assert.equal(pendingA.attempts, 1);
    const wait = Date.parse(pendingA.nextAttemptAt!) - Date.parse(pendingA.attemptLog[0].at);
    assert.ok(wait >= 55_000 && wait <= 65_000, `the next attempt is a minute later (${wait} ms)`);
    rx.answer.status = 200;
    rx.seen.length = 0;
    const swept = await wd.sweepWebhookDeliveries(Date.now() + 61_000);
    assert.ok(swept >= 2, "both pending subscription deliveries were attempted");
    const retried = await wd.getSubscriptionDelivery(tenant, a.subscription.id, pendingA.id);
    assert.equal(retried?.status, "delivered");
    assert.equal(retried?.attempts, 2);
    assert.equal(rx.seen.find((x) => x.url === "/a")?.headers["x-foldrun-delivery"], pendingA.id, "the same id on every attempt");

    // ---- redelivery: one attempt now, same id, signed afresh with a rotated secret
    const rotated = await subs.updateSubscription(tenant, a.subscription.id, { rotateSecret: true });
    assert.ok(rotated?.secret && rotated.secret !== a.secret);
    rx.seen.length = 0;
    const againDone = await wd.redeliverSubscription(tenant, a.subscription.id, pendingA.id);
    const again = againDone?.delivery;
    assert.equal(againDone?.attempt.ok, true);
    assert.equal(againDone?.attempt.manual, true);
    assert.equal(again?.attempts, 3);
    assert.equal(again?.attemptLog.at(-1)?.manual, true);
    const re = rx.seen[0];
    assert.ok(verifyStandard(rotated!.secret!, (n) => (re.headers[n] as string | undefined) ?? null, re.body).ok, "signed with the new secret");
    assert.equal(await wd.redeliverSubscription(tenant, c.subscription.id, pendingA.id), null, "not through another subscription");

    // ---- a test send: recorded as `test`, to that subscription only
    rx.seen.length = 0;
    const t = await wd.testSubscription(tenant, b.subscription.id);
    assert.equal(t?.ok, true);
    assert.deepEqual(rx.seen.map((x) => x.url), ["/b"]);
    assert.equal(rx.seen[0].headers["x-foldrun-event"], "test");
    assert.equal(t?.delivery?.event, "test");
    assert.equal(t?.delivery?.workspace, "");
    assert.equal(await wd.testSubscription(tenant, "whs_nope"), null);

    // ---- turned off by a person: no new deliveries, a pending one skipped
    rx.answer.status = 500;
    await wd.publishSubscriptionEvent(tenant, "desk", { event: "failed", body: "{}" });
    const pendingC = (await wd.listSubscriptionDeliveries(tenant, c.subscription.id, { status: "pending" })).deliveries[0];
    assert.ok(pendingC);
    await subs.updateSubscription(tenant, c.subscription.id, { enabled: false });
    rx.seen.length = 0;
    await wd.publishSubscriptionEvent(tenant, "desk", { event: "failed", body: "{}" });
    assert.equal(rx.seen.filter((x) => x.url === "/c").length, 0, "a turned-off subscription gets nothing new");
    await wd.sweepWebhookDeliveries(Date.now() + 61_000);
    assert.equal((await wd.getSubscriptionDelivery(tenant, c.subscription.id, pendingC.id))?.status, "skipped");

    // ---- switched off by the platform after days of failures, under its own key
    process.env.FOLDRUN_WEBHOOK_DISABLE_DAYS = "1";
    const key = wd.subscriptionKey(b.subscription.id);
    const t0 = Date.now() - 2 * 86400_000;
    await wd.noteEndpointResult(tenant, key, false, t0);
    assert.equal(await wd.noteEndpointResult(tenant, key, false, Date.now(), false, true), "disabled");
    assert.match((await wd.endpointDisabled(tenant, key)) ?? "", /every delivery failed/);
    assert.equal(await wd.endpointDisabled(tenant, "other"), null, "the workspace's own endpoint is untouched");
    rx.seen.length = 0;
    await wd.publishSubscriptionEvent(tenant, "other", { event: "completed", body: "{}" });
    assert.equal(rx.seen.length, 0);
    const skipped = (await wd.listSubscriptionDeliveries(tenant, b.subscription.id, { status: "skipped" })).deliveries;
    assert.equal(skipped.length, 1);
    // Recorded as not attempted is held: the caller does not publish it again under a new id.
    assert.equal(await wd.publishSubscriptionEvent(tenant, "other", { event: "completed", body: "{}" }), 1);
    rx.answer.status = 200;
    assert.equal((await wd.testSubscription(tenant, b.subscription.id))?.ok, true);
    assert.equal(await wd.endpointDisabled(tenant, key), null, "an accepted test switches it back on");
    delete process.env.FOLDRUN_WEBHOOK_DISABLE_DAYS;

    // ---- a plain notice with no notify: of the workspace's own is told once a subscription holds it
    const { sendPlainNotificationOutcome } = await import("../../foldrun-core/src/notify.ts");
    rx.answer.status = 200;
    const d = await subs.createSubscription(tenant, { url: at("/d"), events: ["alert"], workspaces: ["desk"] }, "u1");
    assert.deepEqual(await sendPlainNotificationOutcome(tenant, "desk", { event: "alert", headline: "h", detail: "x" }), { ok: true, retrying: false });
    assert.equal((await sendPlainNotificationOutcome(tenant, "other", { event: "alert", headline: "h", detail: "x" })).ok, false, "nobody holds it in other");
    rx.seen.length = 0;
    assert.equal((await sendPlainNotificationOutcome(tenant, "desk", { event: "alert", headline: "h", detail: "x" }, { accountWide: true })).ok, false, "an account-wide notice is not for a subscription scoped to desk");
    assert.equal(rx.seen.filter((x) => x.url === "/d").length, 0);

    // ---- moved to another project: a queued retry from the old one is not sent to the new receiver
    rx.answer.status = 500;
    await wd.publishSubscriptionEvent(tenant, "desk", { event: "alert", body: "{}" });
    const pendingD = (await wd.listSubscriptionDeliveries(tenant, d.subscription.id, { status: "pending" })).deliveries[0];
    assert.ok(pendingD);
    await subs.updateSubscription(tenant, d.subscription.id, { workspaces: ["other"], url: at("/d2") });
    rx.answer.status = 200;
    rx.seen.length = 0;
    await wd.sweepWebhookDeliveries(Date.now() + 61_000);
    assert.equal(rx.seen.filter((x) => x.url === "/d2").length, 0, "desk's event never reaches the new receiver");
    const movedRow = await wd.getSubscriptionDelivery(tenant, d.subscription.id, pendingD.id);
    assert.equal(movedRow?.status, "skipped");
    assert.match(movedRow?.lastError ?? "", /no longer covers desk/);

    // ---- an id from a URL is only ever a key: no prototype to write through
    assert.equal(await subs.updateSubscription(tenant, "__proto__", { enabled: false }), null);
    assert.equal(await subs.getSubscription(tenant, "constructor"), null);
    assert.equal(({} as Record<string, unknown>).enabled, undefined, "Object.prototype untouched");

    // ---- a project renamed: its name follows; deleted: a subscription naming only it is turned off, never widened
    rx.answer.status = 500;
    await wd.publishSubscriptionEvent(tenant, "other", { event: "alert", body: "{}" });
    const waiting = (await wd.listSubscriptionDeliveries(tenant, d.subscription.id, { status: "pending" })).deliveries[0];
    assert.ok(waiting);
    // a filter naming no project the account has is refused
    await assert.rejects(subs.createSubscription(tenant, { url: at("/later"), events: ["failed"], workspaces: ["other-2"] }, "u1"), /no project named other-2/);
    // a filter already naming the target (made meanwhile) is not touched by an undo
    fs.mkdirSync(dir("other-2"));
    const later = await subs.createSubscription(tenant, { url: at("/later"), events: ["failed"], workspaces: ["other-2"] }, "u1");
    fs.rmdirSync(dir("other-2"));
    const undo = await subs.retargetSubscriptionWorkspaces(tenant, "other", "other-2");
    assert.ok(undo.subs.length >= 1);
    assert.ok(undo.deliveries.includes(waiting.id));
    await subs.restoreSubscriptionWorkspaces(tenant, "other", undo);
    assert.deepEqual((await subs.getSubscription(tenant, b.subscription.id))?.workspaces, ["other"]);
    assert.deepEqual((await subs.getSubscription(tenant, later.subscription.id))?.workspaces, ["other-2"], "only what the retarget changed is put back");
    await wd.deleteSubscription(tenant, later.subscription.id);
    assert.ok((await subs.retargetSubscriptionWorkspaces(tenant, "other", "other-2")).subs.length >= 1);
    fs.renameSync(dir("other"), dir("other-2"));
    assert.deepEqual((await subs.getSubscription(tenant, b.subscription.id))?.workspaces, ["other-2"]);
    rx.answer.status = 200;
    await wd.sweepWebhookDeliveries(Date.now() + 61_000);
    assert.equal((await wd.getSubscriptionDelivery(tenant, d.subscription.id, waiting.id))?.status, "delivered", "its waiting delivery followed the name");
    // ---- events changed: a queued event it no longer lists is not sent
    rx.answer.status = 500;
    await wd.publishSubscriptionEvent(tenant, "other-2", { event: "alert", body: "{}" });
    const queued = (await wd.listSubscriptionDeliveries(tenant, d.subscription.id, { status: "pending" })).deliveries[0];
    assert.ok(queued);
    await subs.updateSubscription(tenant, d.subscription.id, { events: ["failed"] });
    rx.answer.status = 200;
    await wd.sweepWebhookDeliveries(Date.now() + 61_000);
    const unlisted = await wd.getSubscriptionDelivery(tenant, d.subscription.id, queued.id);
    assert.equal(unlisted?.status, "skipped");
    assert.match(unlisted?.lastError ?? "", /no longer lists alert/);
    // narrowed to asking: a gate's approval is not a question, a question is
    rx.answer.status = 500;
    await subs.updateSubscription(tenant, d.subscription.id, { events: ["awaiting-approval"] });
    await wd.publishSubscriptionEvent(tenant, "other-2", { event: "awaiting-approval", body: "{}" });
    await wd.publishSubscriptionEvent(tenant, "other-2", { event: "awaiting-approval", body: JSON.stringify({ asking: true }), asking: true });
    await subs.updateSubscription(tenant, d.subscription.id, { events: ["asking"] });
    rx.answer.status = 200;
    await wd.sweepWebhookDeliveries(Date.now() + 61_000);
    const gates = (await wd.listSubscriptionDeliveries(tenant, d.subscription.id, {})).deliveries.filter((r) => r.event === "awaiting-approval");
    assert.deepEqual(gates.map((r) => [JSON.parse(r.body).asking === true, r.status]).sort(), [[false, "skipped"], [true, "delivered"]]);
    await subs.retargetSubscriptionWorkspaces(tenant, "other-2", null);
    const afterDelete = await subs.getSubscription(tenant, b.subscription.id);
    assert.equal(afterDelete?.enabled, false);
    assert.deepEqual(afterDelete?.workspaces, ["other-2"], "still names what it named: not every project");
    // and its deliveries go with it: none is left to match a later project of its name
    assert.ok((await wd.deleteWorkspaceSubscriptionDeliveries(tenant, "other-2")) >= 1);
    fs.rmSync(dir("other-2"), { recursive: true });
    assert.equal((await wd.listSubscriptionDeliveries(tenant, d.subscription.id, {})).deliveries.filter((r) => r.workspace === "other-2").length, 0);

    // ---- a filter write racing a delete: it waits for the project, then finds it gone (FOL-683)
    fs.mkdirSync(dir("doomed"));
    const scoped = await subs.createSubscription(tenant, { url: at("/scoped"), events: ["*"], workspaces: ["doomed"] }, "u1");
    const anyProject = await subs.createSubscription(tenant, { url: at("/any"), events: ["*"] }, "u1");
    let racing!: Promise<unknown>;
    let publishing!: Promise<number>;
    await raceDelete(tenant, "doomed", async () => {
      racing = subs.createSubscription(tenant, { url: at("/race"), events: ["failed"], workspaces: ["doomed"] }, "u1").catch((e) => e);
      await new Promise((r) => setTimeout(r, 150));
      await subs.retargetSubscriptionWorkspaces(tenant, "doomed", null);
      await wd.deleteWorkspaceSubscriptionDeliveries(tenant, "doomed");
      // an event from a run that was finishing, after the purge, before the folder goes
      publishing = wd.publishSubscriptionEvent(tenant, "doomed", { event: "completed", body: "{}" });
      await new Promise((r) => setTimeout(r, 150));
      fs.rmSync(dir("doomed"), { recursive: true });
    });
    const raced = await racing;
    assert.ok(raced instanceof Error && /no project named doomed/.test(raced.message), "the create that raced the delete is refused, not saved under the old name");
    assert.equal((await subs.listSubscriptions(tenant)).filter((x) => x.workspaces?.includes("doomed") && x.enabled).length, 0, "no enabled filter names the deleted project");
    await publishing;
    for (const id of [scoped.subscription.id, anyProject.subscription.id]) {
      assert.equal((await wd.listSubscriptionDeliveries(tenant, id, {})).deliveries.filter((r) => r.workspace === "doomed").length, 0, "no delivery from the deleted project lands after its purge");
    }
    // switched off with its one project gone: not switched back on to hear a later project of the name
    await assert.rejects(subs.updateSubscription(tenant, scoped.subscription.id, { enabled: true }), /no project named doomed/);
    assert.equal((await subs.getSubscription(tenant, scoped.subscription.id))?.enabled, false);
    await wd.deleteSubscription(tenant, scoped.subscription.id);
    await wd.deleteSubscription(tenant, anyProject.subscription.id);

    // ---- the limit, and deleting
    for (let i = (await subs.listSubscriptions(tenant)).length; i < subs.MAX_SUBSCRIPTIONS; i++) {
      await subs.createSubscription(tenant, { url: at(`/n${i}`), events: ["failed"] }, null);
    }
    await assert.rejects(subs.createSubscription(tenant, { url: at("/over"), events: ["failed"] }, null), subs.SubscriptionLimit);
    assert.equal(await wd.deleteSubscription(tenant, a.subscription.id), true);
    assert.equal(await wd.deleteSubscription(tenant, a.subscription.id), false);
    assert.equal((await wd.listSubscriptionDeliveries(tenant, a.subscription.id)).total, 0, "its deliveries went with it");
    assert.equal(await subs.getSubscription(tenant, a.subscription.id), null);

    // ---- tenant delete takes the rest
    await wd.deleteTenantDeliveries(tenant);
    assert.equal((await subs.listSubscriptions(tenant)).length, 0);
    assert.equal((await wd.listSubscriptionDeliveries(tenant, b.subscription.id)).total, 0);
  } finally {
    rx.close();
  }
}
