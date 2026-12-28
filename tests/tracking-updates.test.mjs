import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { courier, paid, shipped, store } from "./store.mjs";

const door = plugin.routes["courier/inbox"];
const call = (ctx, input) => door.handler(courier(input), ctx);
const deliver = (ctx, topic, items, after = null, next = "1") =>
  call(ctx, { op: "deliver", from: "dinkus-commerce", topic, items, after, next });
const run = (ctx) => plugin.hooks.cron.handler({ name: "store-emails" }, ctx);
const row = (ctx, id) => ctx.storage.emails.get(id);
const due = async (ctx, id) => {
  const current = await row(ctx, id);
  await ctx.storage.emails.put(id, { ...current, nextTry: new Date(Date.now() - 1000).toISOString() });
};

const ACTIVATED_KEY = "courier:activated:dinkus-commerce:order.tracking_updated";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BRIDGE_LIMIT = 30;

function metered(target, take) {
  return new Proxy(target, {
    get(object, name) {
      const value = object[name];
      if (typeof value !== "function") return value;
      return (...args) => {
        take(name);
        return value.apply(object, args);
      };
    },
  });
}

function tracking(order, seq, overrides = {}) {
  const updatedAt = overrides.updatedAt ?? new Date(Date.now() + 1000).toISOString();
  const base = order.data;
  return {
    id: `${base.orderId}:tracking:${seq}`,
    at: updatedAt,
    data: {
      orderId: base.orderId,
      number: base.number,
      test: base.test,
      seq,
      updatedAt,
      email: base.email,
      name: base.name,
      carrier: overrides.carrier !== undefined ? overrides.carrier : base.carrier,
      tracking: overrides.tracking !== undefined ? overrides.tracking : base.tracking,
      lines: base.lines,
      ...(overrides.data ?? {}),
    },
  };
}

/** Seed a store with wants already called at `activatedAt` and one settled initial `order.shipped` parent. */
async function setupSentParent(overrides = {}) {
  const ctx = store();
  const activatedAt = new Date(Date.now() - 2 * MINUTE).toISOString();
  await ctx.kv.set(ACTIVATED_KEY, activatedAt);
  const ship = shipped({ carrier: "USPS", tracking: "9400 1000 0000 0000 0000 01", ...overrides });
  await deliver(ctx, "order.shipped", [ship], null, "s1");
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  // Move parent sentAt past the 30s initial send claim window so updates proceed immediately.
  const parent = await row(ctx, ship.id);
  await ctx.storage.emails.put(ship.id, { ...parent, sentAt: new Date(Date.now() - MINUTE).toISOString() });
  return { ctx, ship, activatedAt };
}

test("first-subscription activation guard skips pre-upgrade backlog younger and older than 72h", async () => {
  const ctx = store();
  const { wants } = await call(ctx, { op: "wants" });
  const trackingWant = wants.find((w) => w.topic === "order.tracking_updated");
  assert.deepEqual([trackingWant.from, trackingWant.after, trackingWant.limit], ["dinkus-commerce", null, 4]);
  const activatedAt = await ctx.kv.get(ACTIVATED_KEY);
  assert.equal(typeof activatedAt, "string");

  const ship = shipped({ carrier: "USPS", tracking: "9400 0001" });
  await deliver(ctx, "order.shipped", [ship], null, "s1");
  await run(ctx);
  const parent = await row(ctx, ship.id);
  await ctx.storage.emails.put(ship.id, { ...parent, sentAt: new Date(Date.now() - MINUTE).toISOString() });

  const youngPreUpgrade = tracking(ship, 1, {
    tracking: "9400 0002",
    updatedAt: new Date(Date.parse(activatedAt) - 5 * MINUTE).toISOString(),
  });
  const oldPreUpgrade = tracking(ship, 2, {
    tracking: "9400 0003",
    updatedAt: new Date(Date.parse(activatedAt) - 80 * HOUR).toISOString(),
  });
  const res = await deliver(ctx, "order.tracking_updated", [youngPreUpgrade, oldPreUpgrade], null, "t2");
  assert.equal(res.saved, 0);
  assert.equal(res.moved, true);
  assert.equal((await row(ctx, youngPreUpgrade.id)).state, "skipped");
  assert.equal((await row(ctx, oldPreUpgrade.id)).state, "skipped");
  await run(ctx);
  assert.equal(ctx.sent.length, 1);

  const fresh = tracking(ship, 3, { tracking: "9400 0004" });
  assert.equal((await deliver(ctx, "order.tracking_updated", [fresh], "t2", "t3")).saved, 1);
  await run(ctx);
  assert.equal(ctx.sent.length, 2);
  assert.equal(ctx.sent[1].subject, `Updated tracking for Order #${ship.data.number}`);
});

test("normalization handles NFKC, case, whitespace, removal, empty-to-non-empty, and carrier-only changes", async () => {
  const { ctx, ship } = await setupSentParent({ carrier: "USPS", tracking: "9400 1000 0001" });
  // Same tracking/carrier after NFKC, collapsing spaces, case fold, and stripping tracking whitespace.
  const sameNorm = tracking(ship, 1, { carrier: "  u\u00A0s p s  ", tracking: " 94001000\t0001 " });
  // Removal (empty/blank tracking) is never material.
  const removed = tracking(ship, 2, { carrier: "UPS", tracking: "   " });
  // Carrier-only change with non-empty tracking IS material.
  const carrierOnly = tracking(ship, 3, { carrier: "UPS", tracking: "9400 1000 0001" });
  assert.equal((await deliver(ctx, "order.tracking_updated", [sameNorm, removed, carrierOnly], null, "t3")).saved, 1);
  assert.equal((await row(ctx, sameNorm.id)).state, "skipped");
  assert.equal((await row(ctx, removed.id)).state, "skipped");
  assert.equal((await row(ctx, carrierOnly.id)).state, "waiting");
  await run(ctx);
  assert.equal(ctx.sent.length, 2);
  assert.match(ctx.sent[1].text, /Carrier: UPS/);
  assert.match(ctx.sent[1].text, /Tracking number: 9400 1000 0001/);

  // Empty-to-non-empty tracking is also material.
  const emptyStart = await setupSentParent({ carrier: null, tracking: null });
  const added = tracking(emptyStart.ship, 1, { carrier: "FedEx", tracking: "7777 8888 9999" });
  assert.equal((await deliver(emptyStart.ctx, "order.tracking_updated", [added], null, "t1")).saved, 1);
  await run(emptyStart.ctx);
  assert.equal(emptyStart.ctx.sent.length, 2);
  assert.match(emptyStart.ctx.sent[1].text, /7777 8888 9999/);
});

test("waiting parent coalesces newer tracking into initial shipping confirmation", async () => {
  const ctx = store();
  await ctx.kv.set(ACTIVATED_KEY, new Date(Date.now() - 2 * MINUTE).toISOString());
  const ship = shipped({ carrier: "USPS", tracking: "INITIAL-1" });
  await deliver(ctx, "order.shipped", [ship], null, "s1");

  const update = tracking(ship, 1, { carrier: "UPS", tracking: "COALESCED-2" });
  const res = await deliver(ctx, "order.tracking_updated", [update], null, "t1");
  assert.equal(res.saved, 0);
  assert.equal(res.moved, true);
  assert.equal((await row(ctx, update.id)).state, "skipped");
  assert.match((await row(ctx, update.id)).reason, /coalesced/);

  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.sent[0].subject, `Order #${ship.data.number} is on its way`);
  assert.match(ctx.sent[0].text, /COALESCED-2/);
  assert.match(ctx.sent[0].text, /Carrier: UPS/);
});

test("active initial send claim defers tracking update until claim window passes", async () => {
  const ctx = store();
  await ctx.kv.set(ACTIVATED_KEY, new Date(Date.now() - 2 * MINUTE).toISOString());
  const ship = shipped({ carrier: "USPS", tracking: "AAA-1" });
  await deliver(ctx, "order.shipped", [ship], null, "s1");
  await run(ctx);
  // Immediately after initial send, parent.sentAt is within the 30s claim window.
  const update = tracking(ship, 1, { carrier: "UPS", tracking: "BBB-2" });
  const deferred = await deliver(ctx, "order.tracking_updated", [update], null, "t1");
  assert.equal(deferred.moved, false);
  assert.equal(await row(ctx, update.id), null);

  const parent = await row(ctx, ship.id);
  await ctx.storage.emails.put(ship.id, { ...parent, sentAt: new Date(Date.now() - MINUTE).toISOString() });
  const accepted = await deliver(ctx, "order.tracking_updated", [update], null, "t1");
  assert.equal(accepted.saved, 1);
  assert.equal(accepted.moved, true);
  await run(ctx);
  assert.equal(ctx.sent.length, 2);
});

test("toggle off skips immediately and never sends when re-enabled", async () => {
  const { ctx, ship } = await setupSentParent({ carrier: "USPS", tracking: "ORIG-1" });
  await ctx.kv.set("state:shipping-on", false);
  const update = tracking(ship, 1, { carrier: "UPS", tracking: "NEW-2" });
  const res = await deliver(ctx, "order.tracking_updated", [update], null, "t1");
  assert.equal(res.saved, 0);
  assert.equal(res.moved, true);
  assert.equal((await row(ctx, update.id)).state, "skipped");
  assert.match((await row(ctx, update.id)).reason, /off/);
  assert.equal((await row(ctx, ship.id)).latestSeq, 1);

  await ctx.kv.set("state:shipping-on", true);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);

  // Missing parent while shipping is off settles immediately instead of revisiting after re-enable.
  const orphanCtx = store();
  await orphanCtx.kv.set(ACTIVATED_KEY, new Date(Date.now() - 2 * MINUTE).toISOString());
  await orphanCtx.kv.set("state:shipping-on", false);
  const lateShip = shipped({ carrier: "USPS", tracking: "ORPHAN-1" });
  const earlyUpd = tracking(lateShip, 1, { carrier: "UPS", tracking: "ORPHAN-2" });
  const offRes = await deliver(orphanCtx, "order.tracking_updated", [earlyUpd], null, "t1");
  assert.equal(offRes.saved, 0);
  assert.equal(offRes.moved, true);
  assert.equal((await row(orphanCtx, earlyUpd.id)).state, "skipped");
  assert.match((await row(orphanCtx, earlyUpd.id)).reason, /off/);

  await orphanCtx.kv.set("state:shipping-on", true);
  await deliver(orphanCtx, "order.shipped", [lateShip], null, "s1");
  await run(orphanCtx);
  const lateParent = await row(orphanCtx, lateShip.id);
  await orphanCtx.storage.emails.put(lateShip.id, { ...lateParent, sentAt: new Date(Date.now() - MINUTE).toISOString() });
  const replayRes = await deliver(orphanCtx, "order.tracking_updated", [earlyUpd], null, "t1");
  assert.equal(replayRes.saved, 0);
  assert.equal(replayRes.moved, false);
  assert.equal((await row(orphanCtx, earlyUpd.id)).state, "skipped");
  await run(orphanCtx);
  assert.equal(orphanCtx.sent.length, 1, "disabled update must not send after parent arrives and toggle turns on");
});

test("A -> B -> A revert supersedes waiting B and defers while B is in-flight", async () => {
  const { ctx, ship } = await setupSentParent({ carrier: "USPS", tracking: "TRACK-A" });
  const b = tracking(ship, 1, { carrier: "USPS", tracking: "TRACK-B" });
  const aBack = tracking(ship, 2, { carrier: "USPS", tracking: "TRACK-A" });
  await deliver(ctx, "order.tracking_updated", [b], null, "t1");
  assert.equal((await row(ctx, b.id)).state, "waiting");
  await deliver(ctx, "order.tracking_updated", [aBack], "t1", "t2");
  assert.equal((await row(ctx, aBack.id)).state, "skipped");
  assert.equal((await row(ctx, ship.id)).latestSeq, 2);

  await run(ctx);
  assert.equal(ctx.sent.length, 1, "B is superseded by A revert");
  assert.equal((await row(ctx, b.id)).state, "skipped");
  assert.match((await row(ctx, b.id)).reason, /superseded/);

  // In-flight reservation defers incoming revert until B settles.
  const inflight = await setupSentParent({ carrier: "USPS", tracking: "TRACK-A" });
  const b2 = tracking(inflight.ship, 1, { carrier: "USPS", tracking: "TRACK-B" });
  const a2 = tracking(inflight.ship, 2, { carrier: "USPS", tracking: "TRACK-A" });
  await deliver(inflight.ctx, "order.tracking_updated", [b2], null, "t1");
  const parent = await row(inflight.ctx, inflight.ship.id);
  await inflight.ctx.storage.emails.put(inflight.ship.id, {
    ...parent,
    claimedSeq: 1,
    claimUntil: new Date(Date.now() + 20_000).toISOString(),
  });
  const deferred = await deliver(inflight.ctx, "order.tracking_updated", [a2], "t1", "t2");
  assert.equal(deferred.moved, false);
  assert.equal(await row(inflight.ctx, a2.id), null);
});

test("transient 451 retries and clears lock; permanent refusal marks stopped and clears lock", async () => {
  const { ctx, ship } = await setupSentParent({ carrier: "USPS", tracking: "ORIG-1" });
  const u1 = tracking(ship, 1, { carrier: "USPS", tracking: "RETRY-2" });
  await deliver(ctx, "order.tracking_updated", [u1], null, "t1");
  ctx.fail.push("451 temporary failure, try again later");
  await run(ctx);
  const waiting = await row(ctx, u1.id);
  assert.equal(waiting.state, "waiting");
  assert.equal((await row(ctx, ship.id)).claimUntil, undefined);

  await due(ctx, u1.id);
  ctx.fail.push("550 permanent user unknown");
  await run(ctx);
  const stopped = await row(ctx, u1.id);
  assert.equal(stopped.state, "stopped");
  assert.equal((await row(ctx, ship.id)).claimUntil, undefined);
  assert.equal(ctx.sent.length, 1);
});

test("lifetime send cap of 3 and crash reconciliation prevent duplicates or cap overrun", async () => {
  const { ctx, ship } = await setupSentParent({ carrier: "USPS", tracking: "T-0" });
  for (let i = 1; i <= 3; i++) {
    const item = tracking(ship, i, { tracking: `T-${i}` });
    assert.equal((await deliver(ctx, "order.tracking_updated", [item], i === 1 ? null : `t${i - 1}`, `t${i}`)).saved, 1);
    await run(ctx);
  }
  assert.equal(ctx.sent.length, 4);
  assert.equal((await row(ctx, ship.id)).updatesSent, 3);

  const fourth = tracking(ship, 4, { tracking: "T-4" });
  assert.equal((await deliver(ctx, "order.tracking_updated", [fourth], "t3", "t4")).saved, 0);
  assert.equal((await row(ctx, fourth.id)).state, "skipped");
  assert.match((await row(ctx, fourth.id)).reason, /limit/);

  // Crash reconciliation: child 3 claimed & sent, parent stuck at updatesSent=2 with expired claimUntil.
  const crash = await setupSentParent({ carrier: "USPS", tracking: "C-0" });
  const c3 = tracking(crash.ship, 3, { tracking: "C-3" });
  const c4 = tracking(crash.ship, 4, { tracking: "C-4" });
  await deliver(crash.ctx, "order.tracking_updated", [c4], null, "t4");
  const parent = await row(crash.ctx, crash.ship.id);
  await crash.ctx.storage.emails.put(crash.ship.id, {
    ...parent,
    updatesSent: 2,
    lastFinalizedSeq: 2,
    claimedSeq: 3,
    claimUntil: new Date(Date.now() - 1000).toISOString(),
  });
  await crash.ctx.storage.emails.put(c3.id, {
    kind: "tracking", state: "sent", at: c3.at, receivedAt: c3.at, updatedAt: c3.at,
    tries: 1, label: "Order tracking updated", masked: "k••••@example.test",
    notifiedDigest: await (async () => {
      const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([crash.ship.data.orderId, "usps", "C-3"]))));
      return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    })(),
  });
  await run(crash.ctx);
  assert.equal(crash.ctx.sent.length, 1, "reconciled cap=3 stops 4th send");
  assert.equal((await row(crash.ctx, crash.ship.id)).updatesSent, 3);
  assert.equal((await row(crash.ctx, crash.ship.id)).claimUntil, undefined);
  assert.match((await row(crash.ctx, crash.ship.id)).notifiedDigest, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(await row(crash.ctx, crash.ship.id)).includes("C-3"), false);
  assert.equal((await row(crash.ctx, c4.id)).state, "skipped");
});

test("email copy escapes HTML, omits empty carrier, has no tracking pixels, and handles TEST orders safely", async () => {
  const { ctx, ship } = await setupSentParent({ carrier: null, tracking: "OLD-1", number: null });
  const update = tracking(ship, 1, {
    carrier: null,
    tracking: "NEW-<script>1</script>",
    data: { lines: [{ productId: "x", productName: "<b>Mug</b>" }] },
  });
  await deliver(ctx, "order.tracking_updated", [update], null, "t1");
  await run(ctx);
  const mail = ctx.sent[1];
  assert.equal(mail.subject, "Updated tracking for your order");
  assert.match(mail.html, /Your tracking information has changed/);
  assert.match(mail.html, /Your shipping details have been updated/);
  assert.doesNotMatch(mail.html, /Carrier:/);
  assert.doesNotMatch(mail.html, /<script>/);
  assert.doesNotMatch(mail.html, /<img\b[^>]*width=["']?1["']?/i);

  // TEST order routes strictly to first Administrator; transient error leaves waiting; missing admin marks stopped.
  const tctx = await setupSentParent({ test: true, email: "shopper@example.test", tracking: "TEST-0" });
  const tUpdate = tracking(tctx.ship, 1, { tracking: "TEST-1" });
  await deliver(tctx.ctx, "order.tracking_updated", [tUpdate], null, "t1");
  const origList = tctx.ctx.users.list;
  tctx.ctx.users.list = async () => { throw new Error("bridge timeout"); };
  await run(tctx.ctx);
  assert.equal((await row(tctx.ctx, tUpdate.id)).state, "waiting");
  assert.equal(tctx.ctx.sent.length, 1);

  tctx.ctx.users.list = async () => ({ items: [] });
  await run(tctx.ctx);
  assert.equal((await row(tctx.ctx, tUpdate.id)).state, "stopped");
  assert.equal(tctx.ctx.sent.length, 1, "never falls back to shopper email");

  tctx.ctx.users.list = origList;
  const tUpdate2 = tracking(tctx.ship, 2, { tracking: "TEST-2" });
  await deliver(tctx.ctx, "order.tracking_updated", [tUpdate2], "t1", "t2");
  await run(tctx.ctx);
  assert.equal(tctx.ctx.sent.length, 2);
  assert.equal(tctx.ctx.sent[1].to, "owner@example.test");
  assert.match(tctx.ctx.sent[1].subject, /^\[Test\] Updated tracking for Order #/);
});

test("bridge call counts stay <= 28 (<= 30 cap) on wants, deliver (batch 4), and sendDue (3 updates)", async () => {
  const ctx = store();
  const countCalls = async (fn) => {
    let used = 0;
    const take = (name) => {
      used++;
      if (used > BRIDGE_LIMIT) throw new Error(`Bridge call ${used} exceeded ${BRIDGE_LIMIT} (${name})`);
    };
    const capped = {
      ...ctx,
      kv: metered(ctx.kv, take),
      storage: { emails: metered(ctx.storage.emails, take) },
      email: metered(ctx.email, take),
    };
    await fn(capped);
    return used;
  };

  const wantsUsed = await countCalls((c) => call(c, { op: "wants" }));
  assert.ok(wantsUsed <= 28, `wants used ${wantsUsed}`);

  const ships = [shipped(), shipped(), shipped(), shipped()];
  for (let i = 0; i < ships.length; i++) {
    await deliver(ctx, "order.shipped", [ships[i]], i === 0 ? null : `s${i}`, `s${i + 1}`);
  }
  await run(ctx);
  for (const s of ships) {
    const p = await row(ctx, s.id);
    await ctx.storage.emails.put(s.id, { ...p, sentAt: new Date(Date.now() - MINUTE).toISOString() });
  }
  const updates = ships.map((s) => tracking(s, 1, { tracking: `B-${s.data.number}` }));
  const deliverUsed = await countCalls((c) => deliver(c, "order.tracking_updated", updates, null, "t4"));
  assert.ok(deliverUsed <= 28, `deliver(4) used ${deliverUsed}`);

  const sendUsed = await countCalls((c) => run(c));
  assert.ok(sendUsed <= 28, `sendDue(3 updates) used ${sendUsed}`);
  assert.equal(ctx.sent.length, 7, "at most 3 tracking updates sent per run");
});

test("settled rows drop raw tracking data, equal-seq replay finishes missing child, and 10-row backlog stays <= 28 calls", async () => {
  // 1. Zero raw carrier/tracking retained on settled initial or update records.
  const { ctx: rctx, ship } = await setupSentParent({ carrier: "USPS", tracking: "SECRET-TRACK-111" });
  const settledInitial = await row(rctx, ship.id);
  assert.equal(JSON.stringify(settledInitial).includes("SECRET-TRACK-111"), false);
  assert.equal(JSON.stringify(settledInitial).includes("secret-track-111"), false);
  assert.equal(settledInitial.notified, undefined);
  assert.match(settledInitial.notifiedDigest, /^[0-9a-f]{64}$/);

  const upd = tracking(ship, 1, { carrier: "FedEx", tracking: "SECRET-TRACK-222" });
  await deliver(rctx, "order.tracking_updated", [upd], null, "t1");
  await run(rctx);
  const settledParent = await row(rctx, ship.id);
  const settledChild = await row(rctx, upd.id);
  assert.equal(JSON.stringify(settledParent).includes("SECRET-TRACK-222"), false);
  assert.equal(JSON.stringify(settledChild).includes("SECRET-TRACK-222"), false);
  assert.equal(settledParent.notified, undefined);
  assert.equal(settledChild.notified, undefined);
  assert.match(settledParent.notifiedDigest, /^[0-9a-f]{64}$/);

  // 2. Equal-sequence replay completes a missing child write after parent.latestSeq was raised.
  const replay = await setupSentParent({ carrier: "USPS", tracking: "EQ-ORIG" });
  const eqItem = tracking(replay.ship, 1, { carrier: "UPS", tracking: "EQ-NEW" });
  const origCas = replay.ctx.storage.emails.compareAndSet;
  let droppedOnce = false;
  replay.ctx.storage.emails.compareAndSet = async (id, expected, data) => {
    if (!droppedOnce && id === eqItem.id && expected === null) {
      droppedOnce = true;
      return { applied: false };
    }
    return origCas(id, expected, data);
  };
  await deliver(replay.ctx, "order.tracking_updated", [eqItem], null, "t1");
  assert.equal((await row(replay.ctx, replay.ship.id)).latestSeq, 1);
  assert.equal(await row(replay.ctx, eqItem.id), null);
  const replayed = await deliver(replay.ctx, "order.tracking_updated", [eqItem], null, "t1");
  assert.equal(replayed.saved, 1);
  assert.equal((await row(replay.ctx, eqItem.id)).state, "waiting");
  await run(replay.ctx);
  assert.equal(replay.ctx.sent.length, 2);
  assert.match(replay.ctx.sent[1].text, /EQ-NEW/);

  // 3. Pre-upgrade v0.2.3 shipped rows (no new fields) remain compatible (sent + waiting + legacy notified).
  const legacy = store();
  await legacy.kv.set(ACTIVATED_KEY, new Date(Date.now() - 2 * MINUTE).toISOString());
  const oldSent = shipped({ carrier: "USPS", tracking: "OLD-SENT" });
  const oldWait = shipped({ carrier: "USPS", tracking: "OLD-WAIT" });
  const oldAt = new Date(Date.now() - 5 * MINUTE).toISOString();
  await legacy.storage.emails.put(oldSent.id, {
    kind: "shipped", state: "sent", at: oldAt, receivedAt: oldAt, updatedAt: oldAt, sentAt: oldAt,
    tries: 1, label: `Order #${oldSent.data.number} shipped`, masked: "k••••@example.test",
  });
  await deliver(legacy, "order.shipped", [oldWait], null, "s1");
  const waitingPre = await row(legacy, oldWait.id);
  await legacy.storage.emails.put(oldWait.id, { ...waitingPre, at: oldAt, receivedAt: oldAt, updatedAt: oldAt, nextTry: oldAt });
  const legacyUpdSent = tracking(oldSent, 1, { carrier: "UPS", tracking: "OLD-SENT-2" });
  const legacyUpdWait = tracking(oldWait, 1, { carrier: "UPS", tracking: "OLD-WAIT-2" });
  assert.equal((await deliver(legacy, "order.tracking_updated", [legacyUpdSent, legacyUpdWait], null, "t2")).saved, 1);
  assert.equal((await row(legacy, legacyUpdWait.id)).state, "skipped");
  await run(legacy);
  assert.equal(legacy.sent.length, 2);

  // Legacy plaintext notified still suppresses unchanged tracking without crashing.
  const pSent = await row(legacy, oldSent.id);
  await legacy.storage.emails.put(oldSent.id, { ...pSent, notified: { carrier: "ups", tracking: "OLD-SENT-2" }, notifiedDigest: undefined });
  const legacySame = tracking(oldSent, 2, { carrier: "UPS", tracking: "old-sent-2" });
  assert.equal((await deliver(legacy, "order.tracking_updated", [legacySame], "t2", "t3")).saved, 0);
  assert.equal((await row(legacy, legacySame.id)).state, "skipped");

  // 4. 10 due tracking updates with a picked logo stay <= 28 calls (zero tail reads over 30 cap).
  const backlog = store();
  await backlog.kv.set("state:styling", { logo: "m-logo", colour: "#2f5d3a", footer: "Thanks" });
  await backlog.kv.set(ACTIVATED_KEY, new Date(Date.now() - 2 * MINUTE).toISOString());
  const tenShips = Array.from({ length: 10 }, () => shipped({ carrier: "USPS", tracking: "INIT" }));
  for (let i = 0; i < tenShips.length; i++) {
    await deliver(backlog, "order.shipped", [tenShips[i]], i === 0 ? null : `s${i}`, `s${i + 1}`);
  }
  await run(backlog);
  await run(backlog);
  assert.equal(backlog.sent.length, 10);
  for (const s of tenShips) {
    const p = await row(backlog, s.id);
    await backlog.storage.emails.put(s.id, { ...p, sentAt: new Date(Date.now() - MINUTE).toISOString() });
  }
  const tenUpdates = tenShips.map((s, i) => tracking(s, 1, { tracking: `UPD-${i}` }));
  for (let i = 0; i < tenUpdates.length; i += 4) {
    await deliver(backlog, "order.tracking_updated", tenUpdates.slice(i, i + 4), i === 0 ? null : `t${i}`, `t${i + 4}`);
  }
  const perTick = [];
  for (let tick = 0; tick < 4; tick++) {
    let used = 0;
    const take = (name) => {
      used++;
      if (used > BRIDGE_LIMIT) throw new Error(`Tick ${tick} call ${used} exceeded ${BRIDGE_LIMIT} (${name})`);
    };
    const capped = {
      ...backlog,
      kv: metered(backlog.kv, take),
      storage: { emails: metered(backlog.storage.emails, take) },
      media: metered(backlog.media, take),
      email: metered(backlog.email, take),
    };
    await run(capped);
    assert.ok(used <= 28, `tick ${tick} used ${used} > 28`);
    perTick.push(used);
  }
  assert.equal(backlog.sent.length, 20, "10 initial + 10 tracking updates sent across 4 ticks");
  assert.ok(perTick.every((n) => n <= 28), `per-tick calls: ${perTick.join(", ")}`);
});

test("a refused tracking update at the end of the budget can recover a contended release", async () => {
  const ctx = store();
  await ctx.kv.set(ACTIVATED_KEY, new Date(Date.now() - 2 * MINUTE).toISOString());
  const ships = [shipped(), shipped(), shipped()];
  await deliver(ctx, "order.shipped", ships);
  await run(ctx);
  const past = new Date(Date.now() - MINUTE).toISOString();
  for (const item of ships) await ctx.storage.emails.put(item.id, { ...await row(ctx, item.id), sentAt: past });
  const updates = ships.map((item, i) => tracking(item, 1, { tracking: `CHANGE-${i}` }));
  await deliver(ctx, "order.tracking_updated", updates);

  // The last send is refused. Lose the race to clear its parent reservation on the first try.
  let used = 0;
  const take = name => assert.ok(++used <= BRIDGE_LIMIT, `call ${used} (${name})`);
  const emails = ctx.storage.emails;
  const contended = { ...emails, async compareAndSet(id, revision, data) {
    if (id === ships[2].id && !data.claimedSeq) return { applied: false };
    return emails.compareAndSet(id, revision, data);
  } };
  ctx.fail.push(null, null, "451 busy");
  await run({ ...ctx, kv: metered(ctx.kv, take), log: metered(ctx.log, take),
    storage: { emails: metered(contended, take) }, email: metered(ctx.email, take) });
  assert.equal((await row(ctx, updates[2].id)).state, "waiting");
  const parent = await row(ctx, ships[2].id);
  assert.equal(parent.claimedSeq, 1);
  await emails.put(ships[2].id, { ...parent, claimUntil: past });
  await due(ctx, updates[2].id);
  await run(ctx);
  assert.equal((await row(ctx, ships[2].id)).updatesSent, 1);
  assert.equal(ctx.sent.filter(message => message.text.includes("CHANGE-2")).length, 1);
});

test("a full shipment page never marks a confirmation sent beyond the bridge limit", async () => {
  for (const scenario of ["test", "cleanup", "refusals"]) {
    const ctx = store();
    const items = Array.from({ length: 8 }, (_, i) => shipped({ test: scenario === "test", tracking: `BOX-${i}` }));
    await deliver(ctx, "order.shipped", items);
    if (scenario === "cleanup") {
      const updatedAt = new Date(Date.now() - 91 * 24 * HOUR).toISOString();
      for (let i = 0; i < 20; i++) await ctx.storage.emails.put(`old-${i}`, { state: "sent", updatedAt });
    }
    if (scenario === "refusals") ctx.fail.push("451 busy", "451 busy", "451 busy");
    for (let tick = 0; tick < 3; tick++) {
      let used = 0;
      const take = name => {
        if (++used > BRIDGE_LIMIT) throw new Error(`${scenario}: call ${used} (${name})`);
      };
      await run({ ...ctx, kv: metered(ctx.kv, take), users: metered(ctx.users, take), log: metered(ctx.log, take),
        storage: { emails: metered(ctx.storage.emails, take) }, email: metered(ctx.email, take) });
      assert.ok(used <= BRIDGE_LIMIT);
      for (const item of items) {
        const record = await row(ctx, item.id);
        const copies = ctx.sent.filter(message => message.text.includes(item.data.tracking)).length;
        assert.equal(copies, record.state === "sent" ? 1 : 0, `${scenario}: ${item.id}`);
        if (!copies) {
          assert.equal(record.state, "waiting");
          assert.equal(record.news.tracking, item.data.tracking);
          if (record.tries) await due(ctx, item.id);
        }
      }
    }
    assert.equal(ctx.sent.length, 8);
    if (scenario === "cleanup") assert.equal(await row(ctx, "old-19"), null);
  }
});

test("mixed ordinary confirmations with refusals plus tracking update stays <= 30 calls and never claims without send room", async () => {
  const ctx = store();
  await ctx.kv.set(ACTIVATED_KEY, new Date(Date.now() - 2 * MINUTE).toISOString());
  const ship = shipped({ carrier: "USPS", tracking: "MIX-ORIG" });
  await deliver(ctx, "order.shipped", [ship], null, "s1");
  await run(ctx);
  const parent = await row(ctx, ship.id);
  await ctx.storage.emails.put(ship.id, { ...parent, sentAt: new Date(Date.now() - MINUTE).toISOString() });

  const oldTs = new Date(Date.now() - 2 * MINUTE).toISOString();
  const ordinaries = Array.from({ length: 6 }, (_, i) =>
    paid({}, new Date(Date.parse(oldTs) + i * 1000).toISOString()),
  );
  await deliver(ctx, "order.paid", ordinaries, null, "p6");
  // Place all 6 ordinary confirmations strictly ahead of the tracking update in nextTry order.
  for (let i = 0; i < ordinaries.length; i++) {
    const oRow = await row(ctx, ordinaries[i].id);
    await ctx.storage.emails.put(ordinaries[i].id, {
      ...oRow,
      nextTry: new Date(Date.now() - 20_000 + i * 1000).toISOString(),
    });
  }
  const upd = tracking(ship, 1, { carrier: "UPS", tracking: "MIX-NEW" });
  await deliver(ctx, "order.tracking_updated", [upd], null, "t1");
  const uRow = await row(ctx, upd.id);
  await ctx.storage.emails.put(upd.id, { ...uRow, nextTry: new Date(Date.now() - 1000).toISOString() });

  // First 2 ordinary confirmations suffer explicit SMTP 451 refusals; next 4 succeed.
  ctx.fail.push("451 temporary refusal", "451 temporary refusal");
  let used = 0;
  const take = (name) => {
    used++;
    if (used > BRIDGE_LIMIT) throw new Error(`Mixed run call ${used} exceeded ${BRIDGE_LIMIT} (${name})`);
  };
  const capped = {
    ...ctx,
    kv: metered(ctx.kv, take),
    storage: { emails: metered(ctx.storage.emails, take) },
    media: metered(ctx.media, take),
    users: metered(ctx.users, take),
    email: metered(ctx.email, take),
  };
  await run(capped);
  assert.ok(used <= BRIDGE_LIMIT, `mixed run used ${used}`);
  // The tracking update must remain unclaimed and waiting (never claimed as sent without send headroom).
  assert.equal((await row(ctx, upd.id)).state, "waiting");
  assert.equal((await row(ctx, upd.id)).tries, 0);
  assert.equal((await row(ctx, ship.id)).claimUntil, undefined);

  // Next tick sends the deferred tracking update cleanly.
  await run(ctx);
  assert.equal((await row(ctx, upd.id)).state, "sent");
  assert.match(ctx.sent.at(-1).text, /MIX-NEW/);
});

test("explicit 4xx temporary SMTP rejection retries even when message contains rejected text", async () => {
  const { ctx, ship } = await setupSentParent({ carrier: "USPS", tracking: "TEMP-ORIG" });
  const upd = tracking(ship, 1, { carrier: "UPS", tracking: "TEMP-NEW" });
  assert.equal((await deliver(ctx, "order.tracking_updated", [upd], null, "t1")).saved, 1);

  ctx.fail.push("451 4.7.1 Message rejected due to temporary policy failure");
  await run(ctx);
  const afterTemp = await row(ctx, upd.id);
  assert.equal(afterTemp.state, "waiting");
  assert.equal(afterTemp.tries, 1);
  assert.equal(afterTemp.news.tracking, "TEMP-NEW");
  assert.equal((await row(ctx, ship.id)).claimUntil, undefined);

  await due(ctx, upd.id);
  await run(ctx);
  assert.equal((await row(ctx, upd.id)).state, "sent");
  assert.match(ctx.sent.at(-1).text, /TEMP-NEW/);

  // Explicit 5xx refusal still stops immediately and drops payload.
  const p = await row(ctx, ship.id);
  await ctx.storage.emails.put(ship.id, { ...p, sentAt: new Date(Date.now() - MINUTE).toISOString() });
  const perm = tracking(ship, 2, { carrier: "UPS", tracking: "PERM-NEW" });
  assert.equal((await deliver(ctx, "order.tracking_updated", [perm], "t1", "t2")).saved, 1);
  ctx.fail.push("550 5.1.1 User unknown");
  await run(ctx);
  const afterPerm = await row(ctx, perm.id);
  assert.equal(afterPerm.state, "stopped");
  assert.equal(afterPerm.news, undefined);
});

test("expired reservation is reconciled before suppressing revert to initial tracking", async () => {
  const { ctx, ship } = await setupSentParent({ carrier: "USPS", tracking: "REV-A" });
  const updB = tracking(ship, 1, { carrier: "UPS", tracking: "REV-B" });
  assert.equal((await deliver(ctx, "order.tracking_updated", [updB], null, "t1")).saved, 1);

  // Simulate post-handoff crash: child 1 settled with REV-B digest, parent still at REV-A with expired claim.
  const past = new Date(Date.now() - MINUTE).toISOString();
  const child1 = await row(ctx, updB.id);
  const { news: _n, nextTry: _nt, ...childRest } = child1;
  const parent = await row(ctx, ship.id);
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([ship.data.orderId, "ups", "REV-B"])));
  const digestB = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  await ctx.storage.emails.put(updB.id, { ...childRest, state: "sent", sentAt: past, updatedAt: past, tries: 1, notifiedDigest: digestB });
  await ctx.storage.emails.put(ship.id, { ...parent, latestSeq: 1, claimedSeq: 1, claimUntil: past, updatesSent: 0 });

  // Commerce reverts to REV-A before finalizeParentClaim ever ran.
  const updA = tracking(ship, 2, { carrier: "USPS", tracking: "REV-A" });
  assert.equal((await deliver(ctx, "order.tracking_updated", [updA], "t1", "t2")).saved, 1);
  assert.equal((await row(ctx, updA.id)).state, "waiting");

  await run(ctx);
  assert.equal((await row(ctx, updA.id)).state, "sent");
  assert.equal(ctx.sent.length, 2);
  assert.match(ctx.sent[1].text, /REV-A/);
  const finalParent = await row(ctx, ship.id);
  assert.equal(finalParent.updatesSent, 2);
  assert.equal(finalParent.lastFinalizedSeq, 2);
  assert.equal(finalParent.claimedSeq, undefined);
  assert.equal(finalParent.claimUntil, undefined);
});

test("failed Administrator lookups count toward bridge budget on 8 due test tracking updates", async () => {
  const ctx = store();
  await ctx.kv.set(ACTIVATED_KEY, new Date(Date.now() - 2 * MINUTE).toISOString());
  const ships = Array.from({ length: 8 }, () => shipped({ test: true, email: null, carrier: "USPS", tracking: "TEST-INIT" }));
  for (let i = 0; i < ships.length; i++) {
    await deliver(ctx, "order.shipped", [ships[i]], i === 0 ? null : `s${i}`, `s${i + 1}`);
  }
  await run(ctx);
  await run(ctx);
  assert.equal(ctx.sent.length, 8);
  for (const s of ships) {
    const p = await row(ctx, s.id);
    await ctx.storage.emails.put(s.id, { ...p, sentAt: new Date(Date.now() - MINUTE).toISOString() });
  }
  const updates = ships.map((s, i) => tracking(s, 1, { tracking: `TEST-UPD-${i}` }));
  for (let i = 0; i < updates.length; i += 4) {
    await deliver(ctx, "order.tracking_updated", updates.slice(i, i + 4), i === 0 ? null : `t${i}`, `t${i + 4}`);
  }

  let used = 0;
  let userCalls = 0;
  const take = (name) => {
    used++;
    if (used > BRIDGE_LIMIT) throw new Error(`Failed owner lookup run call ${used} exceeded ${BRIDGE_LIMIT} (${name})`);
  };
  const failingUsers = {
    async list() {
      userCalls++;
      throw new Error("users service unavailable");
    },
    get: ctx.users.get,
    getByEmail: ctx.users.getByEmail,
  };
  const capped = {
    ...ctx,
    kv: metered(ctx.kv, take),
    storage: { emails: metered(ctx.storage.emails, take) },
    media: metered(ctx.media, take),
    users: metered(failingUsers, take),
    email: metered(ctx.email, take),
  };
  await run(capped);
  assert.ok(used <= BRIDGE_LIMIT, `failed lookup run used ${used} > ${BRIDGE_LIMIT}`);
  assert.ok(userCalls > 0, "users.list should have been attempted");
  for (const u of updates) {
    assert.equal((await row(ctx, u.id)).state, "waiting");
    assert.equal((await row(ctx, u.id)).tries, 0);
  }
});
