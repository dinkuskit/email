import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { courier, left, paid, shipped, store } from "./store.mjs";

const door = plugin.routes["courier/inbox"];
const call = (ctx, input) => door.handler(courier(input), ctx);
const deliver = (ctx, topic, items, after = null, next = "1") => call(ctx, { op: "deliver", from: "dinkus-commerce", topic, items, after, next });
const run = ctx => plugin.hooks.cron.handler({ name: "store-emails" }, ctx);
const row = (ctx, id) => ctx.storage.emails.get(id);
const refused = async (promise, code) => assert.rejects(promise, error => error.name === "PluginRouteError" && error.code === code, code);
const MINUTE = 60_000;
/** Moves a waiting email's next try to now, as if its wait were over. */
const due = async (ctx, id) => { const r = await row(ctx, id); await ctx.storage.emails.put(id, { ...r, nextTry: new Date().toISOString() }); };

test("the inbox wants all four of Commerce's topics, each from its own bookmark", async () => {
  const ctx = store();
  const { wants } = await call(ctx, { op: "wants" });
  assert.deepEqual(wants.map(want => [want.from, want.topic, want.after, want.limit]), [
    ["dinkus-commerce", "order.paid", null, 25],
    ["dinkus-commerce", "order.shipped", null, 8],
    ["dinkus-commerce", "order.tracking_updated", null, 4],
    ["dinkus-commerce", "cart.left", null, 25],
  ]);
  assert.deepEqual(await deliver(ctx, "order.paid", [paid()], null, "b1"), { courier: 1, saved: 1, moved: true });
  const again = await call(ctx, { op: "wants" });
  assert.equal(again.wants[0].after, "b1");
  assert.equal(again.wants[1].after, null);
  assert.equal(again.wants[2].after, null);
});

test("the inbox refuses signed-in callers, other senders and unknown topics", async () => {
  const ctx = store();
  await refused(door.handler({ ...courier({ op: "wants" }), user: { id: "u1", role: 50 } }, ctx), "COURIER_ONLY");
  await refused(call(ctx, { op: "since" }), "BAD_COURIER_REQUEST");
  await refused(call(ctx, { op: "deliver", from: "dinkus-reviews", topic: "order.paid", items: [] }), "UNWANTED_TOPIC");
  await refused(call(ctx, { op: "deliver", from: "dinkus-commerce", topic: "order.refunded", items: [] }), "UNWANTED_TOPIC");
  await refused(deliver(ctx, "order.paid", Array.from({ length: 101 }, () => paid())), "BAD_COURIER_REQUEST");
});

test("a repeated delivery never sends a second email, and an older run never moves the bookmark back", async () => {
  const ctx = store();
  const item = paid();
  await deliver(ctx, "order.paid", [item], null, "b1");
  assert.deepEqual(await deliver(ctx, "order.paid", [item], null, "b1"), { courier: 1, saved: 0, moved: false });
  await run(ctx);
  await deliver(ctx, "order.paid", [item], "b1", "b2");
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
});

test("an order confirmation goes to the shopper about a minute after payment, then only its log line stays", async () => {
  const ctx = store();
  const item = paid();
  await deliver(ctx, "order.paid", [item]);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  const [email] = ctx.sent;
  assert.equal(email.to, item.data.email);
  assert.equal(email.subject, `Order #${item.data.number} confirmed`);
  for (const part of [email.text, email.html]) {
    assert.match(part, /Thank you for your order!/);
    assert.match(part, /2 × Smoky Mountain Tee \(Size: M · Colour: Black\)/);
    assert.match(part, /\$48\.00/);
    assert.match(part, /\$70\.00 USD/);
    assert.match(part, /12 Pine Street/);
    assert.match(part, /https:\/\/store\.example\.test\/track-order/);
    assert.match(part, /Questions\? Reply to this email\./);
  }
  assert.doesNotMatch(email.html, /<img/, "no logo picked and no tracking pixel");
  const kept = await row(ctx, item.id);
  assert.equal(kept.state, "sent");
  assert.equal(kept.masked, "j••••@example.test");
  assert.equal(kept.news, undefined, "the address and items are dropped once sent");
  assert.equal(JSON.stringify(kept).includes(item.data.email), false);
});

test("a taxed order's confirmation shows its Sales tax row; an untaxed one shows none", async () => {
  const ctx = store();
  const usd = minor => ({ currency: "USD", minor });
  const taxed = paid({ tax: usd("683"), total: usd("7683") }), untaxed = paid({ tax: null }), older = paid();
  await deliver(ctx, "order.paid", [taxed, untaxed, older]);
  await run(ctx);
  assert.equal(ctx.sent.length, 3);
  for (const part of [ctx.sent[0].text, ctx.sent[0].html]) {
    assert.match(part, /Sales tax/);
    assert.match(part, /\$6\.83/);
    assert.match(part, /\$76\.83 USD/);
  }
  assert.match(ctx.sent[0].text, /Shipping: \$6\.00\nSales tax: \$6\.83\nTotal: \$76\.83 USD/);
  for (const email of ctx.sent.slice(1)) assert.doesNotMatch(email.text + email.html, /Sales tax/);
  // A tax that does not read as money is news out of shape: kept as not sent, never emailed with a wrong total.
  const ctx2 = store();
  const bad = paid({ tax: { currency: "USD", minor: "6.83" } });
  await deliver(ctx2, "order.paid", [bad]);
  await run(ctx2);
  assert.equal(ctx2.sent.length, 0);
});

test("a TEST order's emails go to the store's first Administrator, marked as a test", async () => {
  const ctx = store();
  const order = paid({ test: true }), ship = shipped({ test: true });
  await deliver(ctx, "order.paid", [order]);
  await deliver(ctx, "order.shipped", [ship]);
  await run(ctx);
  assert.deepEqual(ctx.sent.map(email => email.to), ["owner@example.test", "owner@example.test"]);
  assert.ok(ctx.sent.every(email => email.subject.startsWith("[Test] ") && /TEST order/.test(email.text)));
  assert.equal((await row(ctx, order.id)).masked, "You (test order)");
});

test("a TEST order is not sent when the store has no Administrator with an address", async () => {
  const ctx = store();
  ctx.userRows.length = 0;
  const order = paid({ test: true });
  await deliver(ctx, "order.paid", [order]);
  await run(ctx);
  assert.equal(ctx.sent.length, 0);
  assert.equal((await row(ctx, order.id)).reason, "Not sent: no Administrator address for a test order");
});

test("a shipping confirmation carries the carrier, the tracking number and the carrier's tracking link", async () => {
  const ctx = store();
  const item = shipped();
  await deliver(ctx, "order.shipped", [item]);
  await run(ctx);
  const [email] = ctx.sent;
  assert.equal(email.subject, `Order #${item.data.number} is on its way`);
  assert.match(email.text, /Carrier: USPS/);
  assert.match(email.text, /Tracking number: 9400 1000/);
  assert.match(email.text, /tools\.usps\.com\/go\/TrackConfirmAction\?tLabels=9400100000000000000000(\s|$)/m, "the tracking link drops the spaces a label prints");
  assert.match(email.html, /Track your package/);
  assert.match(email.text, /^Smoky Mountain Tee$/m, "a shipped line without a quantity shows none");
});

test("a shipped line that carries its quantity shows it, and dropped lines are counted", async () => {
  const ctx = store();
  await deliver(ctx, "order.shipped", [shipped({ lines: [{ productId: "tee", productName: "Smoky Mountain Tee", quantity: 2 }], moreLines: 1 })]);
  await run(ctx);
  assert.match(ctx.sent[0].text, /^2 × Smoky Mountain Tee$/m);
  assert.match(ctx.sent[0].text, /^and 1 more item$/m, "lines Commerce dropped to stay under 8 KB are counted");
});

test("a shipping confirmation without a known carrier links to the order lookup page", async () => {
  const ctx = store();
  await deliver(ctx, "order.shipped", [shipped({ carrier: "Local courier", tracking: null })]);
  await deliver(ctx, "order.shipped", [shipped({ carrier: null, tracking: null })], "1", "2");
  await run(ctx);
  assert.equal(ctx.sent.length, 2);
  assert.match(ctx.sent[0].text, /Carrier: Local courier/);
  assert.match(ctx.sent[0].text, /View your order: https:\/\/store\.example\.test\/track-order/);
  assert.doesNotMatch(ctx.sent[1].text, /Carrier|Tracking number/);
});

test("shipping confirmations can be turned off; order confirmations cannot", async () => {
  const ctx = store();
  await ctx.kv.set("state:shipping-on", false);
  const ship = shipped(), order = paid();
  await deliver(ctx, "order.shipped", [ship]);
  await deliver(ctx, "order.paid", [order]);
  await run(ctx);
  assert.deepEqual(ctx.sent.map(email => email.to), [order.data.email]);
  assert.equal((await row(ctx, ship.id)).reason, "Not sent: shipping confirmations are off");
});

test("cart emails start Off, then follow the owner's choice of ticked or all", async () => {
  const ctx = store();
  const first = left();
  await deliver(ctx, "cart.left", [first]);
  await run(ctx);
  assert.equal(ctx.sent.length, 0);
  assert.equal((await row(ctx, first.id)).reason, "Not sent: cart emails are off");

  await ctx.kv.set("state:cart-mode", "ticked");
  const ticked = left(), unticked = left({ ticked: false });
  await deliver(ctx, "cart.left", [ticked, unticked], "1", "2");
  await run(ctx);
  assert.deepEqual(ctx.sent.map(email => email.to), [ticked.data.email]);
  assert.equal((await row(ctx, unticked.id)).reason, "Not sent: the shopper did not tick the box");

  await ctx.kv.set("state:cart-mode", "all");
  const anyone = left({ ticked: false });
  await deliver(ctx, "cart.left", [anyone], "2", "3");
  await run(ctx);
  assert.equal(ctx.sent.at(-1).to, anyone.data.email);
});

test("a cart email carries the cart link and the stop link in both parts, and keeps neither once sent", async () => {
  const ctx = store();
  await ctx.kv.set("state:cart-mode", "all");
  const item = left({ lines: [{ name: "Enamel Mug", quantity: 1, options: "" }], moreLines: 3 });
  await deliver(ctx, "cart.left", [item]);
  await run(ctx);
  const [email] = ctx.sent;
  assert.equal(email.subject, "You left something in your cart at Camp Store");
  for (const part of [email.text, email.html.replaceAll("&#38;", "&")]) {
    assert.ok(part.includes(item.data.link));
    assert.ok(part.includes(item.data.stopLink), "the template's guard finds /cart/c/ with stop=1");
    assert.match(part, /and 3 more items/);
  }
  const kept = JSON.stringify(await row(ctx, item.id));
  assert.equal(kept.includes("/cart/c/"), false);
  assert.equal(kept.includes(item.data.email), false);
});

test("a cart link that is not the store's own cart link is never emailed", async () => {
  const ctx = store();
  await ctx.kv.set("state:cart-mode", "all");
  const link = "https://elsewhere.example.test/cart/c/x?key=y";
  const item = left({ link, stopLink: `${link}&stop=1` });
  await deliver(ctx, "cart.left", [item]);
  await run(ctx);
  assert.equal(ctx.sent.length, 0);
  assert.equal((await row(ctx, item.id)).reason, "Not sent: the order news was out of shape");
});

test("a cart email the template's Cloudflare guard refuses is marked and not tried again", async () => {
  const ctx = store();
  await ctx.kv.set("state:cart-mode", "all");
  const item = left();
  await deliver(ctx, "cart.left", [item]);
  ctx.fail.push("MARKETING_BLOCKED: Cloudflare's sender does not allow marketing email");
  await run(ctx);
  const kept = await row(ctx, item.id);
  assert.equal(kept.state, "blocked");
  assert.equal(kept.reason, "Not sent: cart emails need an SMTP sender");
  await due(ctx, item.id).catch(() => {});
  await run(ctx);
  assert.equal(ctx.sent.length, 0);
});

test("a failed hand-over is tried again after 1, 5, 15 and 60 minutes, then given up on", async () => {
  const ctx = store();
  const item = paid();
  await deliver(ctx, "order.paid", [item]);
  ctx.fail.push("smtp down", "smtp down", "smtp down", "smtp down", "smtp down");
  const waits = [];
  for (let attempt = 1; attempt <= 5; attempt++) {
    const before = Date.now();
    await run(ctx);
    const kept = await row(ctx, item.id);
    if (attempt < 5) {
      assert.equal(kept.state, "waiting");
      assert.equal(kept.reason, "Failed, trying again");
      assert.equal(kept.tries, attempt);
      assert.ok(kept.news, "it keeps what it needs to try again");
      waits.push(Math.round((Date.parse(kept.nextTry) - before) / MINUTE));
      await run(ctx);
      assert.equal((await row(ctx, item.id)).tries, attempt, "not tried before its wait is over");
      await due(ctx, item.id);
    } else {
      assert.equal(kept.state, "failed");
      assert.equal(kept.news, undefined);
    }
  }
  assert.deepEqual(waits, [1, 5, 15, 60]);
  assert.equal(ctx.sent.length, 0);
});

test("news that arrives more than a day late is not emailed", async () => {
  const ctx = store();
  const item = paid({}, new Date(Date.now() - 25 * 60 * MINUTE).toISOString());
  await deliver(ctx, "order.paid", [item]);
  await run(ctx);
  assert.equal(ctx.sent.length, 0);
  assert.equal((await row(ctx, item.id)).reason, "Not sent: the news arrived more than a day late");
});

test("an order without an email address, or news out of shape, is kept as not sent", async () => {
  const ctx = store();
  const none = paid({ email: null }), broken = paid({ total: { currency: "USD", minor: "70.00" } }), noLines = shipped({ lines: [] });
  await deliver(ctx, "order.paid", [none, broken]);
  await deliver(ctx, "order.shipped", [noLines]);
  await run(ctx);
  assert.equal(ctx.sent.length, 0);
  assert.equal((await row(ctx, none.id)).reason, "Not sent: the order has no email address");
  assert.equal((await row(ctx, broken.id)).reason, "Not sent: the order news was out of shape");
  assert.equal((await row(ctx, noLines.id)).reason, "Not sent: the order news was out of shape");
});

test("with no email sender nothing is sent and nothing is lost", async () => {
  const ctx = store();
  const sender = ctx.email;
  ctx.email = undefined;
  const item = paid();
  await deliver(ctx, "order.paid", [item]);
  await run(ctx);
  assert.equal((await row(ctx, item.id)).state, "waiting");
  assert.equal(await ctx.kv.get("state:no-sender"), true);
  ctx.email = sender;
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.equal(await ctx.kv.get("state:no-sender"), false);
});

test("an email that waited 3 days is given up on, and its content dropped, with or without a sender", async () => {
  for (const sender of [true, false]) {
    for (const site of [true, false]) {
      const ctx = store();
      const item = paid();
      await deliver(ctx, "order.paid", [item]);
      const kept = await row(ctx, item.id);
      await ctx.storage.emails.put(item.id, { ...kept, receivedAt: new Date(Date.now() - 4 * 24 * 60 * MINUTE).toISOString() });
      if (!sender) ctx.email = undefined;
      if (!site) ctx.url = path => path;
      await run(ctx);
      const label = `sender ${sender}, site address ${site}`;
      assert.equal(ctx.sent.length, 0, label);
      const after = await row(ctx, item.id);
      assert.equal(after.reason, "Not sent: it could not go out for 3 days", label);
      assert.equal(after.news, undefined, label);
    }
  }
});

test("without a sender, an email the owner's choices no longer want is settled and its content dropped", async () => {
  const ctx = store();
  ctx.email = undefined;
  const item = left();
  await deliver(ctx, "cart.left", [item]);
  await run(ctx);
  const after = await row(ctx, item.id);
  assert.equal(after.reason, "Not sent: cart emails are off");
  assert.equal(after.news, undefined);
});

test("an email is marked sent with its content already dropped before the sender gets it", async () => {
  const ctx = store();
  const item = left();
  await ctx.kv.set("state:cart-mode", "ticked");
  await deliver(ctx, "cart.left", [item]);
  let during;
  const send = ctx.email.send;
  ctx.email.send = async message => { during = await row(ctx, item.id); return send(message); };
  await run(ctx);
  // A run stopped here, mid-send, leaves only the log line: no address, no cart link, and it is never sent again.
  assert.equal(during.state, "sent");
  assert.equal(during.news, undefined);
  assert.doesNotMatch(JSON.stringify(during), /example\.test\/cart|taylor/);
  assert.match(ctx.sent[0].text, /cart\/c\/cap/, "the email itself still carries the link");
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
});

test("a refused hand-over gets its content back for the next try, and the retry sends the same email", async () => {
  const ctx = store();
  const item = paid();
  await deliver(ctx, "order.paid", [item]);
  ctx.fail.push("550 mailbox unavailable");
  await run(ctx);
  const waiting = await row(ctx, item.id);
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.news.email, item.data.email);
  await due(ctx, item.id);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.sent[0].to, item.data.email);
  assert.match(ctx.sent[0].text, /Smoky Mountain Tee/);
  assert.equal((await row(ctx, item.id)).news, undefined);
});

test("one run hands over a batch within the bridge budget, oldest first; the next run sends the rest", async () => {
  const ctx = store();
  const items = Array.from({ length: 12 }, () => paid());
  await deliver(ctx, "order.paid", items);
  await run(ctx);
  assert.equal(ctx.sent.length, 7);
  assert.deepEqual(ctx.sent.map(email => email.to), items.slice(0, 7).map(item => item.data.email));
  await run(ctx);
  assert.equal(ctx.sent.length, 12);
  assert.deepEqual(ctx.sent.map(email => email.to), items.map(item => item.data.email));
});

test("log lines older than 90 days are deleted", async () => {
  const ctx = store();
  await ctx.storage.emails.put("old:paid", { kind: "order", state: "sent", at: "2026-01-01T00:00:00Z", receivedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", label: "Order #1 confirmed", masked: "a••••@x.test", tries: 1 });
  const item = paid();
  await deliver(ctx, "order.paid", [item]);
  await run(ctx);
  assert.equal(await row(ctx, "old:paid"), null);
  assert.ok(await row(ctx, item.id));
});

test("switching the plugin on schedules the minute run", async () => {
  const ctx = store();
  await plugin.hooks["plugin:activate"]({}, ctx);
  assert.equal(ctx.tasks.get("store-emails"), "* * * * *");
});

test("the items Commerce's outbox gives on main are taken and emailed as they are", async () => {
  // Copied from dinkuskit/commerce proof/store-emails-news-20261122/outbox-proof.log (main 37c9336), times made current
  // and the redacted cart link filled in with this store's.
  const ctx = store(), at = new Date().toISOString(), link = "https://store.example.test/cart/c/cap9?key=secret9";
  await ctx.kv.set("state:cart-mode", "ticked");
  await deliver(ctx, "order.paid", [{ id: "order-5:paid", at, data: { orderId: "order-5", number: 1005, test: false, email: "ana@buyer.test", name: "Ana Buyer",
    shipTo: { name: "Ana Buyer", line1: "1 Example Way", city: "Testville", postalCode: "00000", country: "US" },
    lines: [{ name: "Smoky Mountain Tee", options: "Size: M", quantity: 2, unitPrice: { currency: "USD", minor: "2400" } }],
    subtotal: { currency: "USD", minor: "4800" }, discount: null, shipping: { currency: "USD", minor: "600" }, total: { currency: "USD", minor: "5400" } } }]);
  await deliver(ctx, "order.shipped", [{ id: "order-1:shipped", at, data: { orderId: "order-1", number: 1001, test: false, shippedAt: at, email: "ana@buyer.test", name: "Ana Buyer",
    carrier: null, tracking: null, lines: [{ productId: "mug", productName: "Mug", quantity: 1 }, { productId: "hat", productName: "Hat", quantity: 1 }] } }]);
  await deliver(ctx, "cart.left", [{ id: "cap9:left", at, data: { email: "Cart-Shopper@Example.test", ticked: true, link, stopLink: `${link}&stop=1`,
    lines: [{ name: "hat", quantity: 1, options: "" }] } }]);
  await run(ctx);
  assert.deepEqual(ctx.sent.map(email => [email.to, email.subject]), [
    ["ana@buyer.test", "Order #1005 confirmed"], ["ana@buyer.test", "Order #1001 is on its way"],
    ["Cart-Shopper@Example.test", "You left something in your cart at Camp Store"]]);
  assert.match(ctx.sent[0].text, /2 × Smoky Mountain Tee \(Size: M\)  \$48\.00/);
  assert.match(ctx.sent[0].text, /Total: \$54\.00 USD/);
  assert.match(ctx.sent[1].text, /^1 × Mug$/m);
  assert.match(ctx.sent[1].text, /View your order: https:\/\/store\.example\.test\/track-order/, "no carrier given: no tracking link");
});

test("a cart email Commerce refuses because the shopper stopped cart emails is not sent and never tried again", async () => {
  // Stopped after the news arrived, then once more while its retry waited: Commerce's send-time check refuses both times.
  const ctx = store();
  await ctx.kv.set("state:cart-mode", "all");
  const first = left(), second = left({ email: "bo@buyer.test" });
  await deliver(ctx, "cart.left", [first, second]);
  ctx.fail.push("Plugin dinkus-commerce:0.9.0 hook email:beforeSend failed: CART_EMAIL_STOPPED: This shopper stopped cart emails.", "550 mailbox unavailable");
  await run(ctx);
  const stopped = await row(ctx, first.id);
  assert.deepEqual([stopped.state, stopped.reason, stopped.tries, "news" in stopped], ["skipped", "Not sent: the shopper stopped cart emails", 1, false]);
  assert.equal((await row(ctx, second.id)).state, "waiting");
  await due(ctx, second.id);
  ctx.fail.push("Plugin dinkus-commerce:0.9.0 hook email:beforeSend failed: CART_EMAIL_STOPPED: This shopper stopped cart emails.");
  await run(ctx);
  const retried = await row(ctx, second.id);
  assert.deepEqual([retried.state, retried.reason, retried.tries, "news" in retried], ["skipped", "Not sent: the shopper stopped cart emails", 2, false]);
  await due(ctx, first.id).catch(() => {});
  await run(ctx);
  assert.equal(ctx.sent.length, 0, "neither was ever sent");
  assert.equal((await row(ctx, first.id)).state, "skipped");
});

const OLD_TRACKING = "9400 1000 0000 0000 0000 01";
const NEW_TRACKING = "9400 1000 0000 0000 0000 02";
const trackLink = tracking => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${tracking.replaceAll(" ", "")}`;

/** The same shipment news id, first with the old tracking number and then with the corrected one. */
function correctedShipment(extra = {}) {
  const firstAt = new Date(Date.now() - 2 * MINUTE).toISOString();
  const secondAt = new Date(Date.now() - MINUTE).toISOString();
  const first = shipped({ carrier: "USPS", tracking: OLD_TRACKING }, firstAt);
  const second = {
    id: first.id,
    at: secondAt,
    data: {
      ...first.data,
      tracking: NEW_TRACKING,
      shippedAt: secondAt,
      lines: [{ productId: "cap", productName: "Trail Cap" }],
      moreLines: 1,
      ...extra,
    },
  };
  return { first, second, secondAt };
}

const parts = email => [email.text, email.html];

test("a corrected shipment that arrives while the shipping email waits is what gets sent, once", async () => {
  const ctx = store();
  const { first, second } = correctedShipment();
  assert.deepEqual(await deliver(ctx, "order.shipped", [first], null, "s1"), { courier: 1, saved: 1, moved: true });
  assert.equal((await row(ctx, first.id)).state, "waiting");
  assert.equal((await row(ctx, first.id)).news.tracking, OLD_TRACKING);
  assert.equal(ctx.sent.length, 0);
  assert.deepEqual(await deliver(ctx, "order.shipped", [second], "s1", "s2"), { courier: 1, saved: 0, moved: true });
  const waiting = await row(ctx, first.id);
  assert.equal(await ctx.storage.emails.count(), 1);
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.tries, 0);
  assert.equal(waiting.news.tracking, NEW_TRACKING);
  assert.equal(waiting.news.carrier, "USPS");
  assert.equal(waiting.news.lines[0].name, "Trail Cap");
  assert.equal(waiting.news.moreLines, 1);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  const [email] = ctx.sent;
  assert.equal(email.to, first.data.email);
  assert.equal(email.subject, `Order #${first.data.number} is on its way`);
  for (const part of parts(email)) {
    assert.ok(part.includes(`Tracking number: ${NEW_TRACKING}`), part);
    assert.ok(part.includes(trackLink(NEW_TRACKING)), part);
    assert.ok(part.includes("Trail Cap"), part);
    assert.ok(part.includes("and 1 more item"), part);
    assert.equal(part.includes(OLD_TRACKING), false, part);
    assert.equal(part.includes(trackLink(OLD_TRACKING)), false, part);
    assert.equal(part.includes("Smoky Mountain Tee"), false, part);
  }
  assert.match(email.html, /Track your package/);
  const kept = await row(ctx, first.id);
  assert.equal(kept.state, "sent");
  assert.equal(kept.news, undefined);
  assert.equal(await ctx.storage.emails.count(), 1);
});

test("the same shipment delivered again with nothing new, while the email waits, stays one email", async () => {
  const ctx = store();
  const item = shipped({ carrier: "USPS", tracking: OLD_TRACKING });
  await deliver(ctx, "order.shipped", [item], null, "s1");
  const before = await row(ctx, item.id);
  assert.deepEqual(await deliver(ctx, "order.shipped", [item], "s1", "s2"), { courier: 1, saved: 0, moved: true });
  const after = await row(ctx, item.id);
  assert.equal(await ctx.storage.emails.count(), 1);
  assert.deepEqual(after, before);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  for (const part of parts(ctx.sent[0])) assert.ok(part.includes(OLD_TRACKING));
  await deliver(ctx, "order.shipped", [item], "s2", "s3");
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
});

test("an earlier shipment replay does not replace a corrected tracking number that is still waiting", async () => {
  const ctx = store();
  const { first, second } = correctedShipment();
  await deliver(ctx, "order.shipped", [second], null, "s1");
  const older = { ...first, at: new Date().toISOString(), data: { ...first.data, shippedAt: first.at } };
  await deliver(ctx, "order.shipped", [older], "s1", "s2");
  assert.equal((await row(ctx, first.id)).news.tracking, NEW_TRACKING);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  for (const part of parts(ctx.sent[0])) {
    assert.ok(part.includes(NEW_TRACKING));
    assert.equal(part.includes(OLD_TRACKING), false);
  }
});

test("a later completion time replaces the waiting shipment even when the news time does not move", async () => {
  const ctx = store();
  const at = new Date(Date.now() - MINUTE).toISOString();
  const first = shipped({ carrier: "USPS", tracking: OLD_TRACKING }, at);
  const shippedAt = new Date().toISOString();
  const second = { id: first.id, at, data: { ...first.data, tracking: NEW_TRACKING, shippedAt } };
  await deliver(ctx, "order.shipped", [first]);
  await deliver(ctx, "order.shipped", [second], "1", "2");
  assert.equal((await row(ctx, first.id)).news.tracking, NEW_TRACKING);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.ok(ctx.sent[0].text.includes(trackLink(NEW_TRACKING)));
  assert.equal(ctx.sent[0].html.includes(trackLink(OLD_TRACKING)), false);
});

test("the same completion time with a different tracking number does not replace the waiting shipment", async () => {
  const ctx = store();
  const at = new Date().toISOString();
  const first = shipped({ carrier: "USPS", tracking: OLD_TRACKING }, at);
  const second = { id: first.id, at, data: { ...first.data, tracking: NEW_TRACKING, shippedAt: at } };
  await deliver(ctx, "order.shipped", [first]);
  await deliver(ctx, "order.shipped", [second], "1", "2");
  assert.equal((await row(ctx, first.id)).news.tracking, OLD_TRACKING);
  await run(ctx);
  assert.ok(ctx.sent[0].text.includes(OLD_TRACKING));
  assert.equal(ctx.sent[0].text.includes(NEW_TRACKING), false);
});

test("a shipment correction that cannot be read leaves the waiting email as it was", async () => {
  const ctx = store();
  const { first, second } = correctedShipment();
  second.data.tracking = `9400\n${NEW_TRACKING}`;
  await deliver(ctx, "order.shipped", [first]);
  await deliver(ctx, "order.shipped", [second], "1", "2");
  assert.equal((await row(ctx, first.id)).news.tracking, OLD_TRACKING);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.ok(ctx.sent[0].text.includes(OLD_TRACKING));
});

test("a correction that arrives after the shipping email was sent does not send another", async () => {
  const ctx = store();
  const { first, second } = correctedShipment();
  await deliver(ctx, "order.shipped", [first]);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.ok(ctx.sent[0].text.includes(OLD_TRACKING));
  await deliver(ctx, "order.shipped", [second], "1", "2");
  const kept = await row(ctx, first.id);
  assert.equal(kept.state, "sent");
  assert.equal(kept.news, undefined);
  assert.equal(JSON.stringify(kept).includes(NEW_TRACKING), false);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.equal(await ctx.storage.emails.count(), 1);
});

test("a correction that arrives while the sender has the shipping email does not change that send or add one", async () => {
  const ctx = store();
  const { first, second } = correctedShipment();
  await deliver(ctx, "order.shipped", [first], null, "s1");
  const send = ctx.email.send;
  ctx.email.send = async message => {
    const claimed = await row(ctx, first.id);
    assert.equal(claimed.state, "sent");
    assert.equal(claimed.news, undefined);
    await deliver(ctx, "order.shipped", [second], "s1", "s2");
    assert.equal((await row(ctx, first.id)).state, "sent");
    assert.equal((await row(ctx, first.id)).news, undefined);
    return send(message);
  };
  await run(ctx);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  for (const part of parts(ctx.sent[0])) {
    assert.ok(part.includes(OLD_TRACKING));
    assert.equal(part.includes(NEW_TRACKING), false);
  }
});

test("a correction arriving during a refused retry is offered again before the next attempt", async () => {
  const ctx = store();
  const { first, second } = correctedShipment();
  const other = shipped({ tracking: "OTHER" });
  const page = () => deliver(ctx, "order.shipped", [second, other], "s1", "s3");
  await deliver(ctx, "order.shipped", [first], null, "s1");
  ctx.fail.push("451 temporary failure");
  await run(ctx);
  await due(ctx, first.id);

  const sender = ctx.email.send;
  let receipt;
  ctx.email.send = async () => {
    receipt = await page();
    throw new Error("451 temporary failure");
  };
  await run(ctx);
  ctx.email.send = sender;
  assert.deepEqual(receipt, { courier: 1, saved: 1, moved: false });
  assert.equal(shippedMark(await call(ctx, { op: "wants" })), "s1");
  const pending = await row(ctx, first.id);
  assert.equal(pending.state, "waiting");
  assert.equal(pending.tries, 2);
  assert.deepEqual(await page(), { courier: 1, saved: 0, moved: true });
  const corrected = await row(ctx, first.id);
  assert.equal(corrected.nextTry, pending.nextTry);
  assert.equal(corrected.tries, 2);
  assert.equal(corrected.news.tracking, NEW_TRACKING);
  await due(ctx, first.id);
  await run(ctx);
  await run(ctx);
  assert.equal(ctx.sent.length, 2);
  assert.equal(ctx.sent.filter(mail => mail.text.includes("OTHER")).length, 1);
  const sent = ctx.sent.find(mail => mail.text.includes(NEW_TRACKING));
  assert.ok(sent, "the retried confirmation has the new tracking number");
  for (const part of parts(sent)) {
    assert.ok(part.includes(trackLink(NEW_TRACKING)));
    assert.ok(!part.includes(OLD_TRACKING));
  }
  assert.equal((await row(ctx, first.id)).news, undefined);
});

test("a correction right after success can pass on the next visit without retaining content or resending", async () => {
  const ctx = store();
  const { first, second } = correctedShipment();
  await deliver(ctx, "order.shipped", [first], null, "s1");
  await run(ctx);
  const sendAgain = () => deliver(ctx, "order.shipped", [second], "s2", "s3");
  assert.equal((await deliver(ctx, "order.shipped", [first], "s1", "s2")).moved, true, "same completion can advance immediately");
  assert.equal((await sendAgain()).moved, false);
  const kept = await row(ctx, first.id);
  assert.equal(kept.news, undefined);
  assert.equal(JSON.stringify(kept).includes(NEW_TRACKING), false);
  await ctx.storage.emails.put(first.id, { ...kept, sentAt: new Date(Date.now() - MINUTE).toISOString() });
  assert.equal((await sendAgain()).moved, true);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.equal((await row(ctx, first.id)).news, undefined);
});

test("a correction that lands before the send claim replaces the shipment the next run sends", async () => {
  const ctx = store();
  const { first, second } = correctedShipment();
  await deliver(ctx, "order.shipped", [first], null, "s1");
  const emails = ctx.storage.emails;
  const write = emails.compareAndSet.bind(emails);
  let raced = false;
  emails.compareAndSet = async (id, expected, data) => {
    if (!raced && data?.state === "sent") {
      raced = true;
      await deliver(ctx, "order.shipped", [second], "s1", "s2");
    }
    return write(id, expected, data);
  };
  await run(ctx);
  assert.equal(raced, true);
  assert.equal(ctx.sent.length, 0);
  assert.equal((await row(ctx, first.id)).state, "waiting");
  assert.equal((await row(ctx, first.id)).news.tracking, NEW_TRACKING);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  for (const part of parts(ctx.sent[0])) {
    assert.ok(part.includes(NEW_TRACKING));
    assert.ok(part.includes(trackLink(NEW_TRACKING)));
    assert.equal(part.includes(OLD_TRACKING), false);
  }
});

test("a refused shipping email keeps a correction that arrived while it was waiting to be tried again", async () => {
  const ctx = store();
  const { first, second } = correctedShipment();
  await deliver(ctx, "order.shipped", [first]);
  ctx.fail.push("550 mailbox unavailable");
  await run(ctx);
  assert.equal((await row(ctx, first.id)).state, "waiting");
  assert.equal((await row(ctx, first.id)).tries, 1);
  await deliver(ctx, "order.shipped", [second], "1", "2");
  const waiting = await row(ctx, first.id);
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.tries, 1);
  assert.equal(waiting.reason, "Failed, trying again");
  assert.equal(waiting.news.tracking, NEW_TRACKING);
  await due(ctx, first.id);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.ok(ctx.sent[0].text.includes(NEW_TRACKING));
  assert.equal(ctx.sent[0].text.includes(OLD_TRACKING), false);
});

test("a paid order or a left cart delivered again does not change the email that is waiting", async () => {
  const ctx = store();
  await ctx.kv.set("state:cart-mode", "all");
  const order = paid();
  const cart = left();
  await deliver(ctx, "order.paid", [order], null, "p1");
  await deliver(ctx, "cart.left", [cart], null, "c1");
  const later = new Date(Date.now() + MINUTE).toISOString();
  await deliver(ctx, "order.paid", [{ ...order, at: later, data: { ...order.data, total: { currency: "USD", minor: "1" } } }], "p1", "p2");
  await deliver(ctx, "cart.left", [{ ...cart, at: later, data: { ...cart.data, lines: [{ name: "Other Hat", quantity: 1, options: "" }] } }], "c1", "c2");
  assert.equal((await row(ctx, order.id)).news.total.minor, order.data.total.minor);
  assert.equal((await row(ctx, cart.id)).news.lines[0].name, "Enamel Mug");
  await run(ctx);
  assert.equal(ctx.sent.length, 2);
  assert.match(ctx.sent[0].text, /\$70\.00 USD/);
  assert.match(ctx.sent[1].text, /Enamel Mug/);
  assert.equal(ctx.sent[1].text.includes("Other Hat"), false);
});

test("a shipment email stored before this correction behaviour still sends, and a settled one is not sent again", async () => {
  const at = new Date().toISOString();
  const news = {
    orderId: "order-legacy", number: 1042, test: false, email: "kim@example.test", name: "Kim Lee",
    carrier: "USPS", tracking: OLD_TRACKING, lines: [{ name: "Smoky Mountain Tee", options: "" }], moreLines: 0,
  };
  const waiting = {
    kind: "shipped", state: "waiting", at, receivedAt: at, updatedAt: at, label: "Order #1042 shipped",
    masked: "k••••@example.test", tries: 0, nextTry: at, news,
  };
  const ctx = store();
  await ctx.storage.emails.put("order-legacy:shipped", waiting);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.sent[0].to, "kim@example.test");
  for (const part of parts(ctx.sent[0])) {
    assert.ok(part.includes(OLD_TRACKING));
    assert.ok(part.includes(trackLink(OLD_TRACKING)));
    assert.ok(part.includes("Smoky Mountain Tee"));
  }
  assert.equal((await row(ctx, "order-legacy:shipped")).news, undefined);

  const settled = store();
  const sentAt = new Date().toISOString();
  await settled.storage.emails.put("order-legacy:shipped", {
    kind: "shipped", state: "sent", at, receivedAt: at, updatedAt: sentAt, label: "Order #1042 shipped",
    masked: "k••••@example.test", tries: 1, sentAt,
  });
  const corrected = {
    id: "order-legacy:shipped",
    at: new Date().toISOString(),
    data: { ...news, orderId: "order-legacy", shippedAt: new Date().toISOString(), tracking: NEW_TRACKING },
  };
  await deliver(settled, "order.shipped", [corrected]);
  await run(settled);
  assert.equal(settled.sent.length, 0);
  const kept = await row(settled, "order-legacy:shipped");
  assert.equal(kept.state, "sent");
  assert.equal(kept.news, undefined);
  assert.equal(await settled.storage.emails.count(), 1);

  for (const state of ["failed", "skipped", "blocked", "unknown"]) {
    const prior = store();
    await prior.storage.emails.put("order-legacy:shipped", {
      kind: "shipped", state, at, receivedAt: at, updatedAt: at, label: "Order #1042 shipped",
      masked: "k••••@example.test", tries: 1, reason: "Not sent",
    });
    await deliver(prior, "order.shipped", [corrected]);
    await run(prior);
    assert.equal(prior.sent.length, 0, state);
    assert.equal((await row(prior, "order-legacy:shipped")).state, state, state);
    assert.equal((await row(prior, "order-legacy:shipped")).news, undefined, state);
  }
});

test("a shipment correction after an ambiguous timeout leaves the unknown row alone and does not resend", async () => {
  const ctx = store();
  const { first, second } = correctedShipment();
  await deliver(ctx, "order.shipped", [first], null, "s1");
  ctx.fail.push(Object.assign(new Error("Hook timeout after 5000ms"), { name: "HookTimeoutError" }));
  await run(ctx);
  const settled = await row(ctx, first.id);
  assert.equal(settled.state, "unknown");
  assert.equal(settled.news, undefined);
  assert.deepEqual(await deliver(ctx, "order.shipped", [second], "s1", "s2"), { courier: 1, saved: 0, moved: true });
  const after = await row(ctx, first.id);
  assert.equal(after.state, "unknown");
  assert.equal(after.reason, settled.reason);
  assert.equal(after.news, undefined);
  assert.equal(JSON.stringify(after).includes(NEW_TRACKING), false);
  await run(ctx);
  assert.equal(ctx.sent.length, 0);
});

test("a corrected TEST shipment still goes to the Administrator once, with the new tracking number", async () => {
  const ctx = store();
  const firstAt = new Date(Date.now() - MINUTE).toISOString();
  const first = shipped({ test: true, carrier: "USPS", tracking: OLD_TRACKING }, firstAt);
  const secondAt = new Date().toISOString();
  const second = { id: first.id, at: secondAt, data: { ...first.data, tracking: NEW_TRACKING, shippedAt: secondAt } };
  await deliver(ctx, "order.shipped", [first]);
  await deliver(ctx, "order.shipped", [second], "1", "2");
  const waiting = await row(ctx, first.id);
  assert.equal(waiting.test, true);
  assert.equal(waiting.masked, "You (test order)");
  assert.equal(waiting.news.tracking, NEW_TRACKING);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.sent[0].to, "owner@example.test");
  assert.ok(ctx.sent[0].subject.startsWith("[Test] "));
  assert.ok(ctx.sent[0].text.includes(NEW_TRACKING));
  assert.ok(ctx.sent[0].html.includes(trackLink(NEW_TRACKING)));
  assert.equal(ctx.sent[0].text.includes(OLD_TRACKING), false);
});

test("a later shipment that carries no completion field still replaces the waiting tracking number", async () => {
  const ctx = store();
  const firstAt = new Date(Date.now() - MINUTE).toISOString();
  const first = shipped({ carrier: "USPS", tracking: OLD_TRACKING }, firstAt);
  const { shippedAt: _shippedAt, ...data } = first.data;
  const secondAt = new Date().toISOString();
  const second = { id: first.id, at: secondAt, data: { ...data, tracking: NEW_TRACKING } };
  await deliver(ctx, "order.shipped", [first]);
  await deliver(ctx, "order.shipped", [second], "1", "2");
  assert.equal((await row(ctx, first.id)).news.tracking, NEW_TRACKING);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.ok(ctx.sent[0].text.includes(NEW_TRACKING));
  assert.equal(ctx.sent[0].text.includes(OLD_TRACKING), false);
});

test("a waiting shipment stored before this correction behaviour takes a later tracking number", async () => {
  const ctx = store();
  const at = new Date(Date.now() - MINUTE).toISOString();
  const news = {
    orderId: "order-legacy", number: 1042, test: false, email: "kim@example.test", name: "Kim Lee",
    carrier: "USPS", tracking: OLD_TRACKING, lines: [{ name: "Smoky Mountain Tee", options: "" }], moreLines: 0,
  };
  await ctx.storage.emails.put("order-legacy:shipped", {
    kind: "shipped", state: "waiting", at, receivedAt: at, updatedAt: at, label: "Order #1042 shipped",
    masked: "k••••@example.test", tries: 0, nextTry: at, news,
  });
  const shippedAt = new Date().toISOString();
  await deliver(ctx, "order.shipped", [{
    id: "order-legacy:shipped", at: shippedAt,
    data: { ...news, shippedAt, tracking: NEW_TRACKING, lines: [{ productName: "Trail Cap" }], moreLines: 2 },
  }]);
  const waiting = await row(ctx, "order-legacy:shipped");
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.receivedAt, at);
  assert.equal(waiting.tries, 0);
  assert.equal(waiting.news.tracking, NEW_TRACKING);
  assert.equal(waiting.news.lines[0].name, "Trail Cap");
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  for (const part of parts(ctx.sent[0])) {
    assert.ok(part.includes(NEW_TRACKING));
    assert.ok(part.includes(trackLink(NEW_TRACKING)));
    assert.ok(part.includes("Trail Cap"));
    assert.ok(part.includes("and 2 more items"));
    assert.equal(part.includes(OLD_TRACKING), false);
  }
});

const T1 = "9400 1000 0000 0000 0000 11";
const T2 = "9400 1000 0000 0000 0000 12";
const T3 = "9400 1000 0000 0000 0000 13";
const T4 = "9400 1000 0000 0000 0000 14";
const T5 = "9400 1000 0000 0000 0000 15";
const shippedMark = answer => answer.wants.find(want => want.topic === "order.shipped").after;

/** The next three corrections of `tracking` lose the compare-and-set to `plant`. */
function loseWrites(emails, tracking, plant) {
  const write = emails.compareAndSet.bind(emails);
  let losses = 0;
  emails.compareAndSet = async (id, expected, data) => {
    if (expected !== null && data?.news?.tracking === tracking && losses < 3) {
      const current = await emails.getVersioned(id);
      losses += 1;
      await plant(write, id, current, losses);
      return write(id, expected, data);
    }
    return write(id, expected, data);
  };
  return { restore: () => { emails.compareAndSet = write; }, lost: () => losses };
}

test("a completion T5 that loses three writes to T2, T3 and T4 is not acknowledged, then the retry keeps T5", async () => {
  const ctx = store();
  const opened = Date.now() - 5 * MINUTE;
  const stamp = step => new Date(opened + step * MINUTE).toISOString();
  const first = shipped({ carrier: "USPS", tracking: T1 }, stamp(1));
  const rivals = [
    { at: stamp(2), tracking: T2 },
    { at: stamp(3), tracking: T3 },
    { at: stamp(4), tracking: T4 },
  ];
  const correction = {
    id: first.id,
    at: stamp(5),
    data: { ...first.data, tracking: T5, shippedAt: stamp(5), lines: [{ productId: "cap", productName: "Trail Cap" }], moreLines: 0 },
  };
  await deliver(ctx, "order.shipped", [first], null, "s1");
  const waiting = await row(ctx, first.id);
  assert.equal(waiting.news.tracking, T1);
  const race = loseWrites(ctx.storage.emails, T5, async (write, id, current, n) => {
    const rival = rivals[n - 1];
    await write(id, current.revision, {
      ...current.value,
      at: rival.at,
      updatedAt: rival.at,
      news: { ...current.value.news, tracking: rival.tracking },
    });
  });
  await refused(deliver(ctx, "order.shipped", [correction], "s1", "s5"), "SHIPMENT_NOT_KEPT");
  assert.equal(race.lost(), 3);
  const parked = await row(ctx, first.id);
  assert.equal(parked.state, "waiting");
  assert.equal(parked.tries, waiting.tries);
  assert.equal(parked.receivedAt, waiting.receivedAt);
  assert.equal(parked.news.tracking, T4);
  assert.equal(parked.news.lines[0].name, "Smoky Mountain Tee");
  assert.equal((await call(ctx, { op: "wants" })).wants.find(want => want.topic === "order.shipped").after, "s1");
  race.restore();
  assert.deepEqual(await deliver(ctx, "order.shipped", [correction], "s1", "s5"), { courier: 1, saved: 0, moved: true });
  assert.equal(shippedMark(await call(ctx, { op: "wants" })), "s5");
  const kept = await row(ctx, first.id);
  assert.equal(kept.state, "waiting");
  assert.equal(kept.news.tracking, T5);
  assert.equal(kept.news.lines[0].name, "Trail Cap");
  assert.equal(kept.receivedAt, waiting.receivedAt);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  for (const part of parts(ctx.sent[0])) {
    assert.ok(part.includes(T5));
    assert.ok(part.includes(trackLink(T5)));
    assert.ok(part.includes("Trail Cap"));
    assert.equal(part.includes(T4), false);
    assert.equal(part.includes(T1), false);
  }
});

test("three lost writes leave a claimed shipment alone and still acknowledge the batch", async () => {
  const ctx = store();
  const opened = Date.now() - 5 * MINUTE;
  const stamp = step => new Date(opened + step * MINUTE).toISOString();
  const first = shipped({ carrier: "USPS", tracking: T1 }, stamp(1));
  const correction = {
    id: first.id,
    at: stamp(5),
    data: { ...first.data, tracking: T5, shippedAt: stamp(5) },
  };
  await deliver(ctx, "order.shipped", [first], null, "s1");
  const race = loseWrites(ctx.storage.emails, T5, async (write, id, current, n) => {
    if (n < 3) {
      const at = stamp(n + 1);
      await write(id, current.revision, {
        ...current.value, at, updatedAt: at, news: { ...current.value.news, tracking: n === 1 ? T2 : T3 },
      });
      return;
    }
    const claimed = { ...current.value, state: "sent", sentAt: stamp(4), updatedAt: stamp(4), tries: 1 };
    delete claimed.news;
    delete claimed.nextTry;
    await write(id, current.revision, claimed);
  });
  assert.deepEqual(await deliver(ctx, "order.shipped", [correction], "s1", "s5"), { courier: 1, saved: 0, moved: true });
  assert.equal(race.lost(), 3);
  const kept = await row(ctx, first.id);
  assert.equal(kept.state, "sent");
  assert.equal(kept.news, undefined);
  assert.equal(JSON.stringify(kept).includes(T5), false);
  assert.equal(shippedMark(await call(ctx, { op: "wants" })), "s5");
  race.restore();
  await run(ctx);
  assert.equal(ctx.sent.length, 0);
});

test("the built sandbox keeps a v0.1.0 waiting shipment, a settled shipment, and the owner's settings", async () => {
  const at = new Date(Date.now() - MINUTE).toISOString();
  const news = {
    orderId: "order-legacy", number: 1042, test: false, email: "kim@example.test", name: "Kim Lee",
    carrier: "USPS", tracking: OLD_TRACKING, lines: [{ name: "Smoky Mountain Tee", options: "" }], moreLines: 0,
  };
  const styling = { logo: "m-logo", colour: "#123456", footer: "Write to the store." };
  const ctx = store();
  await ctx.storage.emails.put("order-legacy:shipped", {
    kind: "shipped", state: "waiting", at, receivedAt: at, updatedAt: at, label: "Order #1042 shipped",
    masked: "k••••@example.test", tries: 0, nextTry: at, news,
  });
  await ctx.storage.emails.put("order-settled:shipped", {
    kind: "shipped", state: "sent", at, receivedAt: at, updatedAt: at, label: "Order #1042 shipped",
    masked: "k••••@example.test", tries: 1, sentAt: at,
  });
  await ctx.kv.set("state:shipping-on", true);
  await ctx.kv.set("state:cart-mode", "ticked");
  await ctx.kv.set("state:styling", styling);
  await ctx.kv.set("courier:after:dinkus-commerce:order.paid", "paid-mark");
  const shippedAt = new Date().toISOString();
  const corrected = tracking => ({
    orderId: "order-legacy", number: 1042, test: false, email: "kim@example.test", name: "Kim Lee",
    carrier: "USPS", tracking, shippedAt, lines: [{ productName: "Trail Cap" }], moreLines: 0,
  });
  assert.deepEqual(await deliver(ctx, "order.shipped", [{ id: "order-legacy:shipped", at: shippedAt, data: corrected(NEW_TRACKING) }], null, "s1"), { courier: 1, saved: 0, moved: true });
  const dropped = "9400 1000 0000 0000 0000 99";
  assert.deepEqual(await deliver(ctx, "order.shipped", [{
    id: "order-settled:shipped", at: shippedAt, data: { ...corrected(dropped), orderId: "order-settled" },
  }], "s1", "s2"), { courier: 1, saved: 0, moved: true });
  const waiting = await row(ctx, "order-legacy:shipped");
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.receivedAt, at);
  assert.equal(waiting.tries, 0);
  assert.equal(waiting.news.tracking, NEW_TRACKING);
  const settled = await row(ctx, "order-settled:shipped");
  assert.equal(settled.state, "sent");
  assert.equal(settled.news, undefined);
  assert.equal(JSON.stringify(settled).includes(dropped), false);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.sent[0].to, "kim@example.test");
  for (const part of parts(ctx.sent[0])) {
    assert.ok(part.includes(NEW_TRACKING));
    assert.ok(part.includes("Write to the store."));
    assert.equal(part.includes(dropped), false);
    assert.equal(part.includes(OLD_TRACKING), false);
  }
  assert.ok(ctx.sent[0].html.includes("#123456"));
  assert.ok(ctx.sent[0].html.includes("m-logo"));
  assert.equal(await ctx.kv.get("state:shipping-on"), true);
  assert.equal(await ctx.kv.get("state:cart-mode"), "ticked");
  assert.deepEqual(await ctx.kv.get("state:styling"), styling);
  const wants = await call(ctx, { op: "wants" });
  assert.equal(wants.wants.find(want => want.topic === "order.paid").after, "paid-mark");
  assert.equal(wants.wants.find(want => want.topic === "order.shipped").after, "s2");
  assert.equal((await row(ctx, "order-settled:shipped")).state, "sent");
  assert.equal(await ctx.storage.emails.count(), 2);
});
