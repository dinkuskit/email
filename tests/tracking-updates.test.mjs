import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { courier, shipped, store } from "./store.mjs";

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
    notified: { carrier: "usps", tracking: "C-3" },
  });
  await run(crash.ctx);
  assert.equal(crash.ctx.sent.length, 1, "reconciled cap=3 stops 4th send");
  assert.equal((await row(crash.ctx, crash.ship.id)).updatesSent, 3);
  assert.equal((await row(crash.ctx, crash.ship.id)).claimUntil, undefined);
  assert.deepEqual((await row(crash.ctx, crash.ship.id)).notified, { carrier: "usps", tracking: "C-3" });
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
