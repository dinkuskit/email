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
    log: metered(ctx.log, (name) => takeTotal("log", name)),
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

  // Leave enough cleanup work to spend the remaining budget, including on a refusal tick.
  const staleAt = new Date(Date.now() - 91 * DAY_MS).toISOString();
  for (let i = 0; i < 5; i++) {
    await ctx.storage.emails.put(`expired-${i}:paid`, { state: "sent", kind: "order", updatedAt: staleAt });
  }

  // Every email in tick 0 fails with 451; post-send retry CAS must always fit inside budget.
  for (let i = 0; i < 12; i++) ctx.fail.push("451 temporary failure");

  const tick0 = await runMetered(ctx, "refusal-tick-0");
  assert.ok(tick0.total <= BRIDGE_TARGET, `refusal tick 0 used ${tick0.total} > ${BRIDGE_TARGET}`);
  assert.ok(ctx.storage.emails.rows.size < items.length + 5, "cleanup still makes progress after warnings");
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

test("sustained recurring cart arrivals with a configured logo never starve 90-day log pruning", async () => {
  const ctx = store();
  await ctx.kv.set("state:cart-mode", "all");
  await ctx.kv.set("state:styling", { logo: "m-logo", colour: "#2f5d3a", footer: "Thanks" });

  // Seed 12 expired (> 90 days) log rows alongside sustained >= 7 due cart reminders every tick.
  const expiredIds = [];
  for (let i = 0; i < 12; i++) {
    const id = `expired-log-${i}:paid`;
    expiredIds.push(id);
    const expiredAt = new Date(Date.now() - (95 + i) * DAY_MS).toISOString();
    await ctx.storage.emails.put(id, {
      kind: "order",
      state: "sent",
      at: expiredAt,
      receivedAt: expiredAt,
      updatedAt: expiredAt,
      sentAt: expiredAt,
      label: `Order #${800 + i} confirmed`,
      masked: "e••••@example.test",
      tries: 1,
    });
  }

  let cursor = null;
  let remainingExpired = expiredIds.length;
  for (let tick = 0; tick < 6; tick++) {
    // Deliver 7 brand-new due cart reminders before every tick so due work never empties.
    const batch = Array.from({ length: 7 }, () => left());
    const nextCursor = `sustained-${tick + 1}`;
    await deliver(ctx, "cart.left", batch, cursor, nextCursor);
    cursor = nextCursor;

    const sentBefore = ctx.sent.length;
    const counts = await runMetered(ctx, `sustained-tick-${tick}`);
    assert.ok(counts.total <= BRIDGE_LIMIT, `tick ${tick} used ${counts.total} > ${BRIDGE_LIMIT}`);
    assert.ok(counts.total <= BRIDGE_TARGET, `tick ${tick} used ${counts.total} > ${BRIDGE_TARGET}`);

    const sentDelta = ctx.sent.length - sentBefore;
    assert.ok(sentDelta >= 6, `tick ${tick} sent only ${sentDelta} cart reminders`);

    let stillPresent = 0;
    for (const id of expiredIds) {
      if (await row(ctx, id)) stillPresent++;
    }
    if (remainingExpired > 0) {
      const prunedThisTick = remainingExpired - stillPresent;
      assert.ok(prunedThisTick >= 1, `tick ${tick} pruned ${prunedThisTick} expired rows (starved!)`);
    } else {
      // Once no expired rows remain, prune spends only 1 query call (5 setup + 1 cart-mode + 6*3 sends + 1 query = 25).
      assert.ok(counts.total <= 25, `tick ${tick} with no expired rows used ${counts.total} > 25`);
    }
    remainingExpired = stillPresent;
  }

  assert.equal(remainingExpired, 0, "all expired log rows drained despite continuous >= 7/tick cart arrivals");
  assert.equal(new Set(ctx.sent.map((m) => m.to)).size, ctx.sent.length, "zero duplicate sends across sustained ticks");
});

test("pre-upgrade stored data compatibility: settings, settled logs, queued reminders, and expired logs", async () => {
  const ctx = store();
  const recentAt = new Date(Date.now() - 60_000).toISOString();
  const oldWaitingAt = new Date(Date.now() - 4 * DAY_MS).toISOString();
  const expiredAt = new Date(Date.now() - 100 * DAY_MS).toISOString();
  const usd = (minor) => ({ currency: "USD", minor });
  const preStyling = { logo: "m-logo", colour: "#2f5d3a", footer: "Pre-upgrade footer." };

  // Seed exact KV keys written by main before this change.
  await ctx.kv.set("state:shipping-on", true);
  await ctx.kv.set("state:cart-mode", "ticked");
  await ctx.kv.set("state:styling", preStyling);
  await ctx.kv.set("state:no-sender", false);
  await ctx.kv.set("state:no-address", false);
  await ctx.kv.set("courier:after:dinkus-commerce:order.paid", "paid-cursor-1");
  await ctx.kv.set("courier:after:dinkus-commerce:order.shipped", "shipped-cursor-1");
  await ctx.kv.set("courier:after:dinkus-commerce:cart.left", "cart-cursor-1");

  // 1. Expired (> 90d) pre-upgrade settled log rows across terminal states.
  await ctx.storage.emails.put("legacy-stale-sent:paid", {
    kind: "order", state: "sent", at: expiredAt, receivedAt: expiredAt, updatedAt: expiredAt,
    sentAt: expiredAt, label: "Order #900 confirmed", masked: "s••••@example.test", tries: 1,
  });
  await ctx.storage.emails.put("legacy-stale-failed:cart", {
    kind: "cart", state: "failed", at: expiredAt, receivedAt: expiredAt, updatedAt: expiredAt,
    label: "Cart reminder", masked: "f••••@example.test", tries: 5, reason: "Failed 5 times; not sent",
  });

  // 2. Recent (< 90d) pre-upgrade settled log rows (including legacy plaintext notified pair).
  await ctx.storage.emails.put("legacy-sent:shipped", {
    kind: "shipped", state: "sent", at: recentAt, receivedAt: recentAt, updatedAt: recentAt,
    sentAt: recentAt, label: "Order #901 shipped", masked: "k••••@example.test", tries: 1,
    notified: { carrier: "usps", tracking: "94000001" },
  });
  await ctx.storage.emails.put("legacy-skipped:cart", {
    kind: "cart", state: "skipped", at: recentAt, receivedAt: recentAt, updatedAt: recentAt,
    label: "Cart reminder", masked: "n••••@example.test", tries: 0, reason: "Not sent: cart emails are off",
  });

  // 3. Pre-upgrade queued/waiting rows: order, shipped, ticked cart, unticked cart, and expired (> 3d) order.
  await ctx.storage.emails.put("legacy-wait:paid", {
    kind: "order", state: "waiting", at: recentAt, receivedAt: recentAt, updatedAt: recentAt,
    label: "Order #902 confirmed", masked: "j••••@example.test", tries: 0, nextTry: recentAt,
    news: {
      orderId: "legacy-902", number: 902, test: false, email: "jamie902@example.test", name: "Jamie",
      shipTo: null, lines: [{ name: "Tee", options: "", quantity: 1, unitPrice: usd("2000") }],
      moreLines: 0, subtotal: usd("2000"), discount: null, shipping: null, tax: null, total: usd("2000"),
    },
  });
  await ctx.storage.emails.put("legacy-wait:shipped", {
    kind: "shipped", state: "waiting", at: recentAt, receivedAt: recentAt, updatedAt: recentAt,
    label: "Order #903 shipped", masked: "r••••@example.test", tries: 0, nextTry: recentAt,
    news: {
      orderId: "legacy-903", number: 903, test: false, email: "riley903@example.test", name: "Riley",
      carrier: "USPS", tracking: "9400 0000 0903", lines: [{ name: "Mug", options: "" }], moreLines: 0,
    },
  });
  const cartLink = "https://store.example.test/cart/c/legacy904?key=secret904";
  await ctx.storage.emails.put("legacy-wait-ticked:cart", {
    kind: "cart", state: "waiting", at: recentAt, receivedAt: recentAt, updatedAt: recentAt,
    label: "Cart reminder", masked: "a••••@example.test", tries: 0, nextTry: recentAt,
    news: {
      email: "alex904@example.test", ticked: true, link: cartLink, stopLink: `${cartLink}&stop=1`,
      lines: [{ name: "Cap", options: "", quantity: 1 }], moreLines: 0,
    },
  });
  const untickedLink = "https://store.example.test/cart/c/legacy905?key=secret905";
  await ctx.storage.emails.put("legacy-wait-unticked:cart", {
    kind: "cart", state: "waiting", at: recentAt, receivedAt: recentAt, updatedAt: recentAt,
    label: "Cart reminder", masked: "b••••@example.test", tries: 0, nextTry: recentAt,
    news: {
      email: "blake905@example.test", ticked: false, link: untickedLink, stopLink: `${untickedLink}&stop=1`,
      lines: [{ name: "Cap", options: "", quantity: 1 }], moreLines: 0,
    },
  });
  await ctx.storage.emails.put("legacy-wait-expired:paid", {
    kind: "order", state: "waiting", at: oldWaitingAt, receivedAt: oldWaitingAt, updatedAt: oldWaitingAt,
    label: "Order #906 confirmed", masked: "c••••@example.test", tries: 0, nextTry: oldWaitingAt,
    news: {
      orderId: "legacy-906", number: 906, test: false, email: "casey906@example.test", name: "Casey",
      shipTo: null, lines: [{ name: "Tee", options: "", quantity: 1, unitPrice: usd("2000") }],
      moreLines: 0, subtotal: usd("2000"), discount: null, shipping: null, tax: null, total: usd("2000"),
    },
  });

  // Drain across 2 ticks under strict bridge metering.
  const tick1 = await runMetered(ctx, "pre-upgrade-tick-1");
  assert.ok(tick1.total <= BRIDGE_TARGET, `pre-upgrade tick 1 used ${tick1.total} > ${BRIDGE_TARGET}`);
  const tick2 = await runMetered(ctx, "pre-upgrade-tick-2");
  assert.ok(tick2.total <= BRIDGE_TARGET, `pre-upgrade tick 2 used ${tick2.total} > ${BRIDGE_TARGET}`);

  // Queued order, shipped, and ticked cart sent with pre-upgrade styling and settled without payloads.
  assert.deepEqual(
    ctx.sent.map((m) => m.to).sort(),
    ["alex904@example.test", "jamie902@example.test", "riley903@example.test"],
  );
  for (const mail of ctx.sent) {
    assert.ok(mail.text.includes("Pre-upgrade footer."));
    assert.ok(mail.html.includes("m-logo"));
  }
  const cartMail = ctx.sent.find((m) => m.to === "alex904@example.test");
  assert.ok(cartMail.text.includes(`${cartLink}&stop=1`));
  assert.ok(cartMail.html.includes(`${cartLink}&#38;stop=1`));

  for (const id of ["legacy-wait:paid", "legacy-wait:shipped", "legacy-wait-ticked:cart"]) {
    const settled = await row(ctx, id);
    assert.equal(settled.state, "sent", `${id} settled as sent`);
    assert.equal(settled.news, undefined, `${id} dropped pending payload`);
    assert.equal(JSON.stringify(settled).includes("secret904"), false, `${id} retains no cart link`);
  }
  assert.match((await row(ctx, "legacy-wait:shipped")).notifiedDigest, /^[0-9a-f]{64}$/);
  assert.equal((await row(ctx, "legacy-wait:shipped")).notified, undefined);

  // Unticked cart and > 3-day waiting order settled as skipped with payload dropped.
  const unticked = await row(ctx, "legacy-wait-unticked:cart");
  assert.equal(unticked.state, "skipped");
  assert.equal(unticked.news, undefined);
  assert.equal(JSON.stringify(unticked).includes("secret905"), false);

  const gaveUp = await row(ctx, "legacy-wait-expired:paid");
  assert.equal(gaveUp.state, "skipped");
  assert.equal(gaveUp.news, undefined);

  // Recent settled log rows preserved untouched; expired (> 90d) rows pruned.
  assert.equal((await row(ctx, "legacy-sent:shipped")).state, "sent");
  assert.equal((await row(ctx, "legacy-skipped:cart")).state, "skipped");
  assert.equal(await row(ctx, "legacy-stale-sent:paid"), null);
  assert.equal(await row(ctx, "legacy-stale-failed:cart"), null);

  // Pre-upgrade settings and courier bookmarks remain readable and intact.
  assert.equal(await ctx.kv.get("state:shipping-on"), true);
  assert.equal(await ctx.kv.get("state:cart-mode"), "ticked");
  assert.deepEqual(await ctx.kv.get("state:styling"), preStyling);
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.paid"), "paid-cursor-1");
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.shipped"), "shipped-cursor-1");
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:cart.left"), "cart-cursor-1");

  // Admin page loads pre-upgrade settings and newly settled rows without schema errors.
  const adminPage = await plugin.routes.admin.handler(staff({ type: "page_load" }), ctx);
  assert.ok(adminPage);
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
