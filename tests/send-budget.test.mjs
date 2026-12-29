import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { courier, left, paid, shipped, staff, store } from "./store.mjs";

const door = plugin.routes["courier/inbox"];
const deliver = (ctx, topic, items, after = null, next = "1") =>
  door.handler(courier({ op: "deliver", from: "dinkus-commerce", topic, items, after, next }), ctx);
const run = (ctx, now) => plugin.hooks.cron.handler({ name: "store-emails" }, ctx, now);
const row = (ctx, id) => ctx.storage.emails.get(id);

const BRIDGE_LIMIT = 30;
const BRIDGE_TARGET = 28;
const DAY_MS = 24 * 60 * 60_000;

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

async function runMetered(ctx, tickLabel) {
  let total = 0;
  let storageKv = 0;
  const takeTotal = (kind, name) => {
    total += 1;
    if (kind === "kv" || kind === "storage") storageKv += 1;
    if (total > BRIDGE_LIMIT) {
      throw new Error(`${tickLabel}: bridge call ${total} exceeded ${BRIDGE_LIMIT} (${kind}.${name})`);
    }
  };
  const capped = {
    ...ctx,
    kv: metered(ctx.kv, (name) => takeTotal("kv", name)),
    storage: { emails: metered(ctx.storage.emails, (name) => takeTotal("storage", name)) },
    ...(ctx.media ? { media: metered(ctx.media, (name) => takeTotal("media", name)) } : {}),
    ...(ctx.users ? { users: metered(ctx.users, (name) => takeTotal("users", name)) } : {}),
    ...(ctx.email ? { email: metered(ctx.email, (name) => takeTotal("email", name)) } : {}),
  };
  await plugin.hooks.cron.handler({ name: "store-emails" }, capped);
  return { total, storageKv };
}

test("24 due emails plus 25 stale prunable rows drain cleanly across ticks within <= 28 calls and zero duplicates", async () => {
  const ctx = store();
  await ctx.kv.set("state:cart-mode", "all");
  await ctx.kv.set("state:styling", { logo: "m-logo", colour: "#2f5d3a", footer: "Thanks" });

  // Seed 25 stale (> 90 days) rows that previously exhausted 21 bridge calls before any send ran.
  const staleAt = new Date(Date.now() - 120 * DAY_MS).toISOString();
  for (let i = 0; i < 25; i++) {
    await ctx.storage.emails.put(`stale-${i}:paid`, {
      kind: "order",
      state: "sent",
      at: staleAt,
      receivedAt: staleAt,
      updatedAt: staleAt,
      sentAt: staleAt,
      label: `Order #${i + 1} confirmed`,
      masked: "o••••@example.test",
      tries: 1,
    });
  }

  // Queue 24 due emails (orders, shipments, and carts).
  const orders = Array.from({ length: 10 }, () => paid());
  const shipments = Array.from({ length: 7 }, () => shipped());
  const carts = Array.from({ length: 7 }, () => left());
  await deliver(ctx, "order.paid", orders, null, "p1");
  await deliver(ctx, "order.shipped", shipments, null, "s1");
  await deliver(ctx, "cart.left", carts, null, "c1");

  const stats = [];
  for (let tick = 0; tick < 8; tick++) {
    const counts = await runMetered(ctx, `backlog-tick-${tick}`);
    assert.ok(counts.total <= BRIDGE_TARGET, `tick ${tick} used ${counts.total} > ${BRIDGE_TARGET}`);
    assert.ok(counts.storageKv <= BRIDGE_TARGET, `tick ${tick} storage+kv ${counts.storageKv} > ${BRIDGE_TARGET}`);
    stats.push(counts);
  }

  // Sends take priority on early ticks instead of being starved by pruning.
  assert.equal(ctx.sent.length, 24);
  assert.equal(new Set(ctx.sent.map((m) => m.to)).size, 24, "every due email sent exactly once");
  for (let i = 0; i < 25; i++) {
    assert.equal(await row(ctx, `stale-${i}:paid`), null, `stale-${i}:paid pruned once budget allowed`);
  }
  assert.equal(ctx.storage.emails.rows.size, 24);
});

test("repeated SMTP refusals across 12 due emails stay <= 28 calls and reserve persistence budget before every send", async () => {
  const ctx = store();
  const items = Array.from({ length: 12 }, () => paid());
  await deliver(ctx, "order.paid", items, null, "p1");

  // Every email in tick 0 fails with 451; post-send retry CAS must always fit inside budget.
  for (let i = 0; i < 12; i++) ctx.fail.push("451 temporary failure");

  const tick0 = await runMetered(ctx, "refusal-tick-0");
  assert.ok(tick0.total <= BRIDGE_TARGET, `refusal tick 0 used ${tick0.total} > ${BRIDGE_TARGET}`);
  assert.equal(ctx.sent.length, 0);

  let retried = 0;
  let untouched = 0;
  for (const item of items) {
    const r = await row(ctx, item.id);
    assert.equal(r.state, "waiting", "every failed or deferred item stays waiting with retry payload");
    assert.ok(r.news, "retry payload preserved");
    if (r.tries === 1) retried++;
    else if (r.tries === 0) untouched++;
  }
  assert.ok(retried > 0 && retried < 12, `expected partial batch (${retried}), remainder deferred (${untouched})`);
  assert.equal(retried + untouched, 12);

  // Clear failures, make all rows due, and drain remaining backlog under strict meter.
  ctx.fail.length = 0;
  for (const item of items) {
    const r = await row(ctx, item.id);
    await ctx.storage.emails.put(item.id, { ...r, nextTry: new Date(Date.now() - 1000).toISOString() });
  }
  for (let tick = 1; tick <= 3; tick++) {
    const counts = await runMetered(ctx, `recovery-tick-${tick}`);
    assert.ok(counts.total <= BRIDGE_TARGET, `recovery tick ${tick} used ${counts.total} > ${BRIDGE_TARGET}`);
  }
  assert.equal(ctx.sent.length, 12);
});

test("missing provider mid-backlog and failing owner lookup stay <= 28 calls and keep rows intact", async () => {
  const ctx = store();
  const items = Array.from({ length: 10 }, () => paid());
  await deliver(ctx, "order.paid", items, null, "p1");
  ctx.fail.push("EmailNotConfiguredError: No email provider is configured. Install and activate an email provider plugin, then select it in Settings > Email.");

  const noProvider = await runMetered(ctx, "missing-provider");
  assert.ok(noProvider.total <= BRIDGE_TARGET, `missing-provider used ${noProvider.total} > ${BRIDGE_TARGET}`);
  assert.equal(await ctx.kv.get("state:no-sender"), true);
  assert.equal(ctx.sent.length, 0);
  for (const item of items) {
    const r = await row(ctx, item.id);
    assert.equal(r.state, "waiting");
    assert.equal(r.tries, 0);
    assert.ok(r.news);
  }

  // Test orders with failing users.list stay bounded and leave orders queued.
  const testCtx = store();
  const testOrders = Array.from({ length: 10 }, () => paid({ test: true, email: null }));
  await deliver(testCtx, "order.paid", testOrders, null, "t1");
  testCtx.users.list = async () => {
    throw new Error("users service unavailable");
  };
  const failedLookup = await runMetered(testCtx, "failing-owner-lookup");
  assert.ok(failedLookup.total <= BRIDGE_TARGET, `failing-owner-lookup used ${failedLookup.total} > ${BRIDGE_TARGET}`);
  assert.equal(testCtx.sent.length, 0);
  for (const item of testOrders) {
    assert.equal((await row(testCtx, item.id)).state, "waiting");
  }
});

test("cartMode is cached once per run across 8 due cart emails", async () => {
  const ctx = store();
  await ctx.kv.set("state:cart-mode", "all");
  const carts = Array.from({ length: 8 }, () => left());
  await deliver(ctx, "cart.left", carts, null, "c1");

  let cartModeGets = 0;
  const origGet = ctx.kv.get.bind(ctx.kv);
  ctx.kv.get = async (key) => {
    if (key === "state:cart-mode") cartModeGets++;
    return origGet(key);
  };

  const t1 = await runMetered(ctx, "carts-tick-1");
  assert.ok(t1.total <= BRIDGE_TARGET, `carts tick 1 used ${t1.total} > ${BRIDGE_TARGET}`);
  assert.equal(cartModeGets, 1, "state:cart-mode read at most once per run");

  const t2 = await runMetered(ctx, "carts-tick-2");
  assert.ok(t2.total <= BRIDGE_TARGET, `carts tick 2 used ${t2.total} > ${BRIDGE_TARGET}`);
  assert.equal(ctx.sent.length, 8);
});

test("pre-upgrade stored v0.1.0/v0.2.3 rows plus stale rows run cleanly under the 30-call meter", async () => {
  const ctx = store();
  const recentAt = new Date(Date.now() - 60_000).toISOString();
  const staleAt = new Date(Date.now() - 100 * DAY_MS).toISOString();
  const usd = (minor) => ({ currency: "USD", minor });

  await ctx.storage.emails.put("legacy-stale:paid", {
    kind: "order", state: "sent", at: staleAt, receivedAt: staleAt, updatedAt: staleAt,
    sentAt: staleAt, label: "Order #900 confirmed", masked: "s••••@example.test", tries: 1,
  });
  await ctx.storage.emails.put("legacy-sent:shipped", {
    kind: "shipped", state: "sent", at: recentAt, receivedAt: recentAt, updatedAt: recentAt,
    sentAt: recentAt, label: "Order #901 shipped", masked: "k••••@example.test", tries: 1,
    notified: { carrier: "usps", tracking: "94000001" },
  });
  await ctx.storage.emails.put("legacy-wait:paid", {
    kind: "order", state: "waiting", at: recentAt, receivedAt: recentAt, updatedAt: recentAt,
    label: "Order #902 confirmed", masked: "j••••@example.test", tries: 0, nextTry: recentAt,
    news: {
      orderId: "legacy-902", number: 902, test: false, email: "jamie902@example.test", name: "Jamie",
      shipTo: null, lines: [{ name: "Tee", options: "", quantity: 1, unitPrice: usd("2000") }],
      moreLines: 0, subtotal: usd("2000"), discount: null, shipping: null, tax: null, total: usd("2000"),
    },
  });

  const counts = await runMetered(ctx, "pre-upgrade-tick");
  assert.ok(counts.total <= BRIDGE_TARGET, `pre-upgrade tick used ${counts.total} > ${BRIDGE_TARGET}`);
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.sent[0].to, "jamie902@example.test");
  assert.equal((await row(ctx, "legacy-wait:paid")).state, "sent");
  assert.equal((await row(ctx, "legacy-sent:shipped")).state, "sent");
  assert.equal(await row(ctx, "legacy-stale:paid"), null);
});

test("sibling routes (admin page_load and logo GET) stay well under the 30-call bridge cap", async () => {
  const ctx = store();
  await ctx.kv.set("state:styling", { logo: "m-logo", colour: "#2f5d3a", footer: "Thanks" });

  let used = 0;
  const take = (name) => {
    if (++used > BRIDGE_LIMIT) throw new Error(`Sibling route call ${used} exceeded ${BRIDGE_LIMIT} (${name})`);
  };
  const capped = {
    ...ctx,
    kv: metered(ctx.kv, take),
    storage: { emails: metered(ctx.storage.emails, take) },
    media: metered(ctx.media, take),
    cron: metered(ctx.cron, take),
  };

  await plugin.routes.admin.handler(staff({ type: "page_load" }), capped);
  assert.ok(used <= 15, `admin page_load used ${used}`);

  used = 0;
  const res = await plugin.routes.logo.handler({ input: undefined, request: { url: "", method: "GET", headers: {} } }, capped);
  assert.equal(res.status, 200);
  assert.ok(used <= 5, `logo GET used ${used}`);
});
