import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { courier, paid, shipped, staff, store } from "./store.mjs";

const run = ctx => plugin.hooks.cron.handler({ name: "store-emails" }, ctx);
const deliver = (ctx, topic, items) => plugin.routes["courier/inbox"].handler(courier({
  op: "deliver", from: "dinkus-commerce", topic, after: null, next: "1", items,
}), ctx);
const missing = "No email provider is configured. Install and activate an email provider plugin, then select it in Settings > Email.";
const unavailable = "Email is not configured. No email provider is available.";
const bridge = message => new Error(`Bridge call email/send failed: ${JSON.stringify({ error: message })}`);

test("a sandbox with email:send but no provider keeps confirmations due without using their retries", async () => {
  for (const failure of [Object.assign(new Error(missing), { name: "EmailNotConfiguredError" }), new Error(missing),
    new Error(`EmailNotConfiguredError: ${missing}`), new Error(unavailable), bridge(missing), bridge(unavailable)]) {
    const ctx = store();
    const first = paid(), second = shipped();
    await deliver(ctx, "order.paid", [first]);
    await deliver(ctx, "order.shipped", [second]);
    const rows = () => Promise.all([first, second].map(item => ctx.storage.emails.get(item.id)));
    const before = await rows();
    const sender = ctx.email;
    let calls = 0;
    ctx.email = { async send() { calls++; throw failure; } };
    for (let tick = 1; tick <= 5; tick++) {
      await run(ctx);
      assert.equal(calls, tick, "one missing-provider answer is enough for the batch");
      assert.deepEqual(await rows(), before);
      assert.equal(await ctx.kv.get("state:no-sender"), true);
    }
    const page = await plugin.routes.admin.handler(staff({ type: "page_load" }), ctx);
    assert.ok(page.blocks.some(block => block.title === "No email sender is set up"));
    ctx.email = sender;
    await run(ctx);
    await run(ctx);
    assert.equal(await ctx.kv.get("state:no-sender"), false);
    assert.deepEqual(ctx.sent.map(message => message.to), [first.data.email, second.data.email]);
    for (const row of await rows()) {
      assert.equal(row.state, "sent");
      assert.equal(row.tries, 1);
      assert.equal(row.news, undefined);
    }
  }
});

test("a timeout still stops retries even with a missing-provider message", async () => {
  const ctx = store();
  const item = paid();
  await deliver(ctx, "order.paid", [item]);
  ctx.email = { async send() { throw Object.assign(new Error(missing), { name: "TimeoutError" }); } };
  await run(ctx);
  const row = await ctx.storage.emails.get(item.id);
  assert.equal(row.state, "unknown");
  assert.equal(row.news, undefined);
  assert.equal(await ctx.kv.get("state:no-sender"), false);
});

test("a missing provider preserves previous refusals and does not stop expiry behind the first row", async () => {
  const ctx = store();
  const item = paid(), old = paid();
  await deliver(ctx, "order.paid", [item, old]);
  const emails = ctx.storage.emails;
  const due = { ...await emails.get(item.id), tries: 4, reason: "Failed, trying again" };
  await emails.put(item.id, due);
  await emails.put(old.id, { ...await emails.get(old.id), receivedAt: new Date(Date.now() - 4 * 86400000).toISOString() });
  ctx.fail.push(missing);
  await run(ctx);
  assert.deepEqual(await emails.get(item.id), due);
  assert.equal((await emails.get(old.id)).state, "skipped");
  assert.equal((await emails.get(old.id)).news, undefined);
  ctx.fail.push(`SMTP refused: ${missing}`);
  await run(ctx);
  assert.equal((await emails.get(item.id)).state, "failed", "a provider quoting the message is still a refusal");
  assert.equal(await ctx.kv.get("state:no-sender"), false);
});
