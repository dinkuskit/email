import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { left, paid, shipped, store } from "./store.mjs";

const door = plugin.routes["courier/inbox"];
const deliver = (ctx, topic, items) => door.handler({ input: { courier: 1, op: "deliver", from: "dinkus-commerce", topic, items, after: null, next: "1" }, request: { url: "", method: "POST", headers: {} } }, ctx);
const run = ctx => plugin.hooks.cron.handler({ name: "store-emails" }, ctx);
const POISON = `"><img src=x onerror=alert(1)>`;

test("a repeat order confirmation escapes the first shopper's text and does not copy it into the next order", async () => {
  const ctx = store();
  const first = paid({
    lines: [{ name: POISON, options: `'</script>`, quantity: 1, unitPrice: { currency: "USD", minor: "100" } }],
    shipTo: { name: `A"<script>`, line1: `12 Pine & "Oak"`, city: "Asheville", region: "NC", postalCode: "28801", country: "US" },
  });
  const second = paid({ lines: [{ name: "Quiet Mug", options: "", quantity: 1, unitPrice: { currency: "USD", minor: "1600" } }] });
  await deliver(ctx, "order.paid", [first, second]);
  await run(ctx);
  assert.equal(ctx.sent.length, 2);
  const [hostile, quiet] = ctx.sent;
  assert.equal(hostile.subject, `Order #${first.data.number} confirmed`);
  assert.doesNotMatch(hostile.subject, /[\r\n]/);
  assert.doesNotMatch(hostile.html, /<script|<img /i);
  assert.match(hostile.html, /&#60;img src=x onerror=alert\(1\)&#62;/);
  assert.match(hostile.text, /<img src=x onerror=alert\(1\)>/);
  assert.match(hostile.text, /12 Pine & "Oak"/);
  assert.equal(hostile.text.includes("&#38;"), false);
  assert.doesNotMatch(`${hostile.subject}\n${hostile.text}\n${hostile.html}`, /List-Unsubscribe/);
  assert.equal(hostile.headers, undefined);
  assert.equal(quiet.text.includes(POISON), false);
  assert.equal(quiet.html.includes("onerror="), false);
  assert.match(quiet.text, /Quiet Mug/);
  assert.match(quiet.text, /View your order: https:\/\/store\.example\.test\/track-order/);
});

test("a shipping notice escapes carrier, tracking and item text and still has a plain-text copy", async () => {
  const ctx = store();
  const item = shipped({
    carrier: "USPS <script>",
    tracking: "9400 <script>",
    lines: [{ productName: POISON }],
  });
  await deliver(ctx, "order.shipped", [item]);
  await run(ctx);
  const [email] = ctx.sent;
  assert.equal(email.subject, `Order #${item.data.number} is on its way`);
  assert.doesNotMatch(email.html, /<script|<img /i);
  assert.match(email.text, /Carrier: USPS <script>/);
  assert.match(email.text, /Tracking number: 9400 <script>/);
  assert.match(email.text, /<img src=x onerror=alert\(1\)>/);
  assert.match(email.html, /&#60;img src=x onerror=alert\(1\)&#62;/);
  assert.doesNotMatch(`${email.text}\n${email.html}`, /List-Unsubscribe/);
  assert.equal(email.text.includes("<!doctype"), false);
});

test("a cart reminder keeps one subject line and the stop link in both parts", async () => {
  const ctx = store();
  ctx.site.name = "Camp\r\nBcc: evil@example.test";
  await ctx.kv.set("state:cart-mode", "all");
  await ctx.kv.set("state:styling", { logo: null, colour: `#ff0000"><script>`, footer: "Hi\r\nBcc: evil@example.test" });
  const item = left();
  await deliver(ctx, "cart.left", [item]);
  await run(ctx);
  const [email] = ctx.sent;
  assert.equal(email.subject, "You left something in your cart at Camp Bcc: evil@example.test");
  assert.doesNotMatch(email.subject, /[\r\n]/);
  assert.equal(email.text.includes(item.data.stopLink), true);
  assert.equal(email.html.includes(item.data.stopLink.replaceAll("&", "&#38;")), true);
  assert.doesNotMatch(email.html, /<script/i);
  assert.match(email.html, /background:#2f5d3a/);
  assert.match(email.text, /Questions\? Reply to this email\./);
  assert.equal(email.text.includes("Hi\r\nBcc:"), false);
  assert.equal(email.headers, undefined);
});
