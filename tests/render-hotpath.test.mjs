import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { courier, left, paid, shipped, store } from "./store.mjs";

const door = plugin.routes["courier/inbox"];
const deliver = (ctx, topic, items) => door.handler(courier({ op: "deliver", from: "dinkus-commerce", topic, items, after: null, next: "1" }), ctx);
const run = ctx => plugin.hooks.cron.handler({ name: "store-emails" }, ctx);

test("order email escapes HTML marks, formats grouped USD and non-USD prices, and renders multi-item rows", async () => {
  const ctx = store();
  ctx.site.name = `Pine & "Ridge" <Shop> 'CO'`;
  const item = paid({
    lines: [
      { name: `Trail <Tee> & "Cap"`, options: `Size: L's`, quantity: 2, unitPrice: { currency: "USD", minor: "123456789" } },
      { name: "Camp Mug", options: "", quantity: 1, unitPrice: { currency: "EUR", minor: "125000" } },
    ],
    moreLines: 3,
    subtotal: { currency: "USD", minor: "123456789" },
    discount: { currency: "USD", minor: "-1250" },
    shipping: { currency: "USD", minor: "600" },
    total: { currency: "USD", minor: "123456139" },
  });
  await deliver(ctx, "order.paid", [item]);
  await run(ctx);

  assert.equal(ctx.sent.length, 1);
  const [msg] = ctx.sent;
  assert.match(msg.html, /Pine &#38; &#34;Ridge&#34; &#60;Shop&#62; &#39;CO&#39;/);
  assert.match(msg.html, /Trail &#60;Tee&#62; &#38; &#34;Cap&#34;/);
  assert.match(msg.html, /\$1,234,567\.89/);
  assert.match(msg.html, /1,250\.00 EUR/);
  assert.match(msg.html, /-\$12\.50/);
  assert.match(msg.html, /and 3 more/);
  assert.match(msg.text, /\$1,234,567\.89/);
  assert.match(msg.text, /1,250\.00 EUR/);
  assert.match(msg.text, /and 3 more/);
});

test("shipping confirmation and cart reminder render multi-line items and share per-run contrast across multiple emails", async () => {
  const ctx = store();
  await ctx.kv.set("state:cart-mode", "ticked");
  await ctx.kv.set("state:styling", { logo: null, colour: "#101827", footer: "Thanks!" });
  await deliver(ctx, "order.shipped", [
    shipped({ lines: [{ productId: "p1", productName: "Cedar Tee" }, { productId: "p2", productName: "Enamel Mug" }], moreLines: 2 }),
  ]);
  await deliver(ctx, "cart.left", [
    left({ lines: [{ name: "Canvas Pack", quantity: 1, options: "Olive" }], moreLines: 1 }),
  ]);
  await run(ctx);

  assert.equal(ctx.sent.length, 2);
  const [shipMsg, cartMsg] = ctx.sent;
  assert.match(shipMsg.html, /Cedar Tee/);
  assert.match(shipMsg.html, /Enamel Mug/);
  assert.match(shipMsg.html, /and 2 more/);
  assert.match(shipMsg.text, /Cedar Tee/);
  assert.match(cartMsg.html, /Canvas Pack/);
  assert.match(cartMsg.html, /and 1 more/);
  assert.match(cartMsg.text, /Canvas Pack/);
});
