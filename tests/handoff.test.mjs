import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import { courier, paid, staff, store } from "./store.mjs";

const deliver = (ctx, items) => plugin.routes["courier/inbox"].handler(courier({ op: "deliver", from: "dinkus-commerce", topic: "order.paid", items, after: null, next: "1" }), ctx);
const run = ctx => plugin.hooks.cron.handler({ name: "store-emails" }, ctx);
const row = (ctx, id) => ctx.storage.emails.get(id);
const due = async (ctx, id) => { const kept = await row(ctx, id); await ctx.storage.emails.put(id, { ...kept, nextTry: new Date().toISOString() }); };
const TIMED_OUT = "Unknown: the handoff timed out. Not tried again, in case the sender already took it";
const DROPPED = "Unknown: the handoff dropped. Not tried again, in case the sender already took it";
const hookTimeout = () => Object.assign(new Error("Hook timeout after 5000ms"), { name: "HookTimeoutError" });
const bridgeTimeout = () => new Error('Bridge call email/send failed: {"error":"Hook timeout after 5000ms"}');
const wallTimeout = () => new Error("Plugin store-smtp exceeded wall-time limit of 30000ms during hook:email:deliver");
const abort = () => Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
const reset = () => Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
const hangup = () => new Error("socket hang up");
const readTimeout = () => Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "read" });
const headersTimeout = () => Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT", name: "HeadersTimeoutError" });
const bodyTimeout = () => Object.assign(new Error("Body Timeout Error"), { code: "UND_ERR_BODY_TIMEOUT", name: "BodyTimeoutError" });
const connectTimeout = () => Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:587"), { code: "ETIMEDOUT", syscall: "connect" });
const undiciConnectTimeout = () => Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT", name: "ConnectTimeoutError" });
const fetchConnectTimeout = () => Object.assign(new Error("fetch failed"), { cause: connectTimeout() });
const greetingTimeout = () => Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT", command: "CONN" });
const refused = () => Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:587"), { code: "ECONNREFUSED" });
const fetchRefused = () => Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:587"), { code: "ECONNREFUSED" }) });
const namedRefusal = (code, message) => () => Object.assign(new Error(message), { code });

/** The sender accepts only after the caller has already been told the handoff failed. */
function lateSender(ctx) {
  let accepted = 0;
  let release = () => {};
  const finished = new Promise(resolve => { release = resolve; });
  ctx.email.send = async message => {
    const failure = ctx.fail.shift();
    void finished.then(() => { accepted += 1; ctx.sent.push(message); });
    throw failure;
  };
  return { get accepted() { return accepted; }, finish: () => { release(); return finished; } };
}

function recentRow(page, label) {
  const table = page.blocks.find(block => block.type === "table" && block.page_action_id === "more");
  return table.rows.find(item => item.email === label);
}

test("a hook timeout is not retried after the provider accepts, including the next tick and a restart", async () => {
  const ctx = store();
  const item = paid();
  await deliver(ctx, [item]);
  const sender = lateSender(ctx);
  ctx.fail.push(hookTimeout());
  await run(ctx);
  assert.equal(sender.accepted, 0, "the deadline is reported before the provider accepts");
  const settled = await row(ctx, item.id);
  assert.equal(settled.state, "unknown");
  assert.equal(settled.reason, TIMED_OUT);
  assert.equal(settled.news, undefined, "the address and the order are dropped");
  assert.equal(JSON.stringify(settled).includes(item.data.email), false);
  assert.equal("nextTry" in settled, false);
  await sender.finish();
  assert.equal(sender.accepted, 1);

  await due(ctx, item.id);
  await run(ctx);
  assert.equal(sender.accepted, 1, "the next tick does not send a second confirmation");
  assert.equal((await row(ctx, item.id)).state, "unknown");

  const restarted = store();
  await restarted.storage.emails.put(item.id, await row(ctx, item.id));
  await run(restarted);
  assert.equal(restarted.sent.length, 0, "a restart sends nothing from the settled row");
  assert.equal((await row(restarted, item.id)).reason, TIMED_OUT);

  const page = await plugin.routes.admin.handler(staff({ type: "page_load" }), ctx);
  assert.equal(validateBlockResponse(page).valid, true, JSON.stringify(validateBlockResponse(page).errors));
  const shown = recentRow(page, settled.label);
  assert.equal(shown.result, `🟡 ${TIMED_OUT}`);
  assert.doesNotMatch(shown.result, /Sent|trying again/);
  assert.equal(JSON.stringify(page).includes(item.data.email), false);
});

test("an abort, a dropped connection, a post-connect timeout, and a sandboxed hook deadline are recorded as unknown and not retried", async () => {
  const cases = [
    [bridgeTimeout, TIMED_OUT],
    [wallTimeout, TIMED_OUT],
    [readTimeout, TIMED_OUT],
    [headersTimeout, TIMED_OUT],
    [bodyTimeout, TIMED_OUT],
    [abort, DROPPED],
    [reset, DROPPED],
    [hangup, DROPPED],
    // Built-in SMTP: the server may have queued DATA and closed before its final 250 reached EmDash.
    [() => new Error("SMTP connection closed unexpectedly"), DROPPED],
    [() => new Error("SmtpDeliveryError: SMTP connection closed unexpectedly"), DROPPED],
    [() => new Error('Bridge call email/send failed: {"error":"SMTP connection closed unexpectedly"}'), DROPPED],
    [() => new Error("fetch failed"), DROPPED],
  ];
  for (const [make, reason] of cases) {
    const ctx = store();
    const item = paid();
    await deliver(ctx, [item]);
    const sender = lateSender(ctx);
    ctx.fail.push(make());
    await run(ctx);
    await sender.finish();
    const kept = await row(ctx, item.id);
    assert.equal(kept.reason, reason, make().message);
    assert.equal(kept.state, "unknown", make().message);
    assert.equal(kept.news, undefined, make().message);
    await due(ctx, item.id);
    await run(ctx);
    assert.equal(sender.accepted, 1, make().message);
  }
});

test("an explicit refusal still restores the email, retries, and delivers it once", async () => {
  const ctx = store();
  const item = paid();
  await deliver(ctx, [item]);
  ctx.fail.push("smtp refused the message");
  await run(ctx);
  const waiting = await row(ctx, item.id);
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.reason, "Failed, trying again");
  assert.equal(waiting.news.email, item.data.email);
  assert.equal(ctx.sent.length, 0);
  await due(ctx, item.id);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.sent[0].to, item.data.email);
  assert.equal((await row(ctx, item.id)).state, "sent");
  assert.equal((await row(ctx, item.id)).news, undefined);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
});

test("an SMTP refusal quoting a connection error still retries", async () => {
  const ctx = store();
  const item = paid();
  await deliver(ctx, [item]);
  ctx.fail.push("SMTP message accepted failed: 451 temporary failure: SMTP connection closed unexpectedly");
  await run(ctx);
  assert.equal((await row(ctx, item.id)).state, "waiting");
  await due(ctx, item.id);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
});

test("a timeout before the sender connection opens stays retryable and delivers once", async () => {
  const cases = [
    connectTimeout,
    undiciConnectTimeout,
    fetchConnectTimeout,
    () => Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:587"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
    greetingTimeout,
    () => Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "connect" }),
    namedRefusal("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:587"),
    namedRefusal("ENOTFOUND", "getaddrinfo ENOTFOUND smtp.example"),
    namedRefusal("EAI_AGAIN", "getaddrinfo EAI_AGAIN smtp.example"),
    namedRefusal("EHOSTUNREACH", "connect EHOSTUNREACH 10.0.0.1:587"),
    namedRefusal("ENETUNREACH", "connect ENETUNREACH 10.0.0.1:587"),
    namedRefusal("ENETDOWN", "connect ENETDOWN 10.0.0.1:587"),
  ];
  for (const make of cases) {
    const ctx = store();
    const item = paid();
    await deliver(ctx, [item]);
    ctx.email.send = async () => { throw make(); };
    await run(ctx);
    const waiting = await row(ctx, item.id);
    assert.equal(waiting.state, "waiting", make().message);
    assert.equal(waiting.reason, "Failed, trying again", make().message);
    assert.equal(waiting.news.email, item.data.email, make().message);
    assert.equal("nextTry" in waiting, true, make().message);
    assert.equal(ctx.sent.length, 0, make().message);
    ctx.email.send = async message => { ctx.sent.push(message); };
    await due(ctx, item.id);
    await run(ctx);
    assert.equal(ctx.sent.length, 1, make().message);
    assert.equal(ctx.sent[0].to, item.data.email, make().message);
    assert.equal((await row(ctx, item.id)).state, "sent", make().message);
    assert.equal((await row(ctx, item.id)).news, undefined, make().message);
    await run(ctx);
    assert.equal(ctx.sent.length, 1, make().message);
  }
});

test("a refused connection is a refusal, including when the message only says the fetch failed", async () => {
  for (const make of [refused, fetchRefused]) {
    const ctx = store();
    const item = paid();
    await deliver(ctx, [item]);
    ctx.email.send = async () => { throw make(); };
    await run(ctx);
    const waiting = await row(ctx, item.id);
    assert.equal(waiting.state, "waiting", make().message);
    assert.equal(waiting.reason, "Failed, trying again", make().message);
    assert.equal(waiting.news.email, item.data.email, make().message);
    ctx.email.send = async message => { ctx.sent.push(message); };
    await due(ctx, item.id);
    await run(ctx);
    assert.equal(ctx.sent.length, 1, make().message);
  }
});

test("stored rows from 0.1.0 still send, stay sent, or stay given up", async () => {
  const ctx = store();
  const waiting = paid(), retry = paid(), sent = paid(), givenUp = paid(), aged = paid(), later = paid();
  await deliver(ctx, [waiting, retry, sent, givenUp, aged, later]);
  const retryRow = await row(ctx, retry.id);
  await ctx.storage.emails.put(retry.id, { ...retryRow, tries: 1, reason: "Failed, trying again" });
  const sentRow = await row(ctx, sent.id);
  const { news: _sentNews, nextTry: _sentNext, ...sentLog } = sentRow;
  await ctx.storage.emails.put(sent.id, { ...sentLog, state: "sent", tries: 1, sentAt: sentRow.updatedAt });
  const failedRow = await row(ctx, givenUp.id);
  const { news: _failedNews, nextTry: _failedNext, ...failedLog } = failedRow;
  await ctx.storage.emails.put(givenUp.id, { ...failedLog, state: "failed", tries: 5, reason: "Failed 5 times; not sent" });
  const agedRow = await row(ctx, aged.id);
  const { news: _agedNews, nextTry: _agedNext, ...agedLog } = agedRow;
  await ctx.storage.emails.put(aged.id, { ...agedLog, state: "skipped", reason: "Not sent: it could not go out for 3 days" });
  const laterRow = await row(ctx, later.id);
  await ctx.storage.emails.put(later.id, { ...laterRow, nextTry: new Date(Date.now() + 60 * 60_000).toISOString() });

  await run(ctx);
  assert.deepEqual(ctx.sent.map(email => email.to).sort(), [waiting.data.email, retry.data.email].sort());
  assert.equal((await row(ctx, waiting.id)).state, "sent");
  assert.equal((await row(ctx, waiting.id)).news, undefined);
  assert.equal((await row(ctx, retry.id)).state, "sent");
  assert.equal((await row(ctx, sent.id)).state, "sent");
  assert.equal((await row(ctx, givenUp.id)).reason, "Failed 5 times; not sent");
  assert.equal((await row(ctx, givenUp.id)).news, undefined);
  assert.equal((await row(ctx, aged.id)).reason, "Not sent: it could not go out for 3 days");
  assert.equal((await row(ctx, later.id)).state, "waiting");
  assert.ok((await row(ctx, later.id)).news, "an email that is not due keeps its content");
  await run(ctx);
  assert.equal(ctx.sent.length, 2, "settled 0.1.0 rows are not sent on the next tick");

  const page = await plugin.routes.admin.handler(staff({ type: "page_load" }), ctx);
  assert.equal(validateBlockResponse(page).valid, true);
  assert.equal(recentRow(page, (await row(ctx, waiting.id)).label).result, "🟢 Sent");
  assert.equal(recentRow(page, (await row(ctx, givenUp.id)).label).result, "🔴 Failed 5 times; not sent");
  assert.equal(recentRow(page, (await row(ctx, aged.id)).label).result, "⚪  Not sent: it could not go out for 3 days");
});

test("the built plugin loads v0.1.0 waiting, sent, failed and skipped rows and the store settings", async () => {
  const at = new Date(Date.now() - 60_000).toISOString();
  const usd = minor => ({ currency: "USD", minor });
  const news = {
    orderId: "order-legacy", number: 1101, test: false, email: "jamie-legacy@example.test", name: "Jamie Rivera",
    shipTo: { name: "Jamie Rivera", line1: "12 Pine Street", city: "Asheville", region: "NC", postalCode: "28801", country: "US" },
    lines: [{ name: "Smoky Mountain Tee", options: "Size: M", quantity: 1, unitPrice: usd("2400") }],
    moreLines: 0, subtotal: usd("2400"), discount: null, shipping: usd("600"), total: usd("3000"),
  };
  const styling = { logo: "m-logo", colour: "#123456", footer: "Write to the store." };
  const ctx = store();
  const base = { kind: "order", at, receivedAt: at, updatedAt: at, tries: 0 };
  await ctx.storage.emails.put("order-legacy:paid", {
    ...base, state: "waiting", label: "Order #1101 confirmed", masked: "j••••@example.test", nextTry: at, news,
  });
  await ctx.storage.emails.put("order-sent:paid", {
    ...base, state: "sent", label: "Order #1102 confirmed", masked: "a••••@example.test", tries: 1, sentAt: at,
  });
  await ctx.storage.emails.put("order-failed:paid", {
    ...base, state: "failed", label: "Order #1103 confirmed", masked: "b••••@example.test", tries: 5, reason: "Failed 5 times; not sent",
  });
  await ctx.storage.emails.put("order-skipped:paid", {
    ...base, state: "skipped", label: "Order #1104 confirmed", masked: "c••••@example.test", reason: "Not sent: the news arrived more than a day late",
  });
  await ctx.kv.set("state:shipping-on", false);
  await ctx.kv.set("state:cart-mode", "ticked");
  await ctx.kv.set("state:styling", styling);

  const before = await plugin.routes.admin.handler(staff({ type: "page_load" }), ctx);
  assert.equal(validateBlockResponse(before).valid, true, JSON.stringify(validateBlockResponse(before).errors));
  assert.equal(before.blocks.find(block => block.block_id === "shipping").fields[0].initial_value, false);
  assert.equal(before.blocks.find(block => block.block_id === "cart").fields[0].initial_value, "ticked");
  assert.equal(before.blocks.find(block => block.block_id === "styling").fields[0].initial_value, "#123456");
  assert.equal(before.blocks.find(block => block.block_id === "styling").fields[1].initial_value, "Write to the store.");
  assert.match(JSON.stringify(before), /\/_emdash\/api\/media\/asset\/m-logo\/logo\.png/);
  assert.equal(recentRow(before, "Order #1101 confirmed").result, "🟡 Waiting");
  assert.equal(recentRow(before, "Order #1102 confirmed").result, "🟢 Sent");
  assert.equal(recentRow(before, "Order #1103 confirmed").result, "🔴 Failed 5 times; not sent");
  assert.equal(recentRow(before, "Order #1104 confirmed").result, "⚪  Not sent: the news arrived more than a day late");

  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.sent[0].to, "jamie-legacy@example.test");
  assert.match(ctx.sent[0].html, /#123456/);
  assert.match(ctx.sent[0].html, /Write to the store\./);
  assert.match(ctx.sent[0].text, /Write to the store\./);
  assert.match(ctx.sent[0].html, /\/_emdash\/api\/plugins\/dinkus-email\/logo\?v=m-logo/);
  const delivered = await row(ctx, "order-legacy:paid");
  assert.equal(delivered.state, "sent");
  assert.equal(delivered.news, undefined);
  assert.equal(JSON.stringify(delivered).includes("jamie-legacy@example.test"), false);
  assert.equal((await row(ctx, "order-sent:paid")).state, "sent");
  assert.equal((await row(ctx, "order-sent:paid")).news, undefined);
  assert.equal((await row(ctx, "order-failed:paid")).state, "failed");
  assert.equal((await row(ctx, "order-failed:paid")).reason, "Failed 5 times; not sent");
  assert.equal((await row(ctx, "order-failed:paid")).news, undefined);
  assert.equal((await row(ctx, "order-skipped:paid")).state, "skipped");
  assert.equal((await row(ctx, "order-skipped:paid")).reason, "Not sent: the news arrived more than a day late");
  assert.equal(await ctx.kv.get("state:shipping-on"), false);
  assert.equal(await ctx.kv.get("state:cart-mode"), "ticked");
  assert.deepEqual(await ctx.kv.get("state:styling"), styling);
  await run(ctx);
  assert.equal(ctx.sent.length, 1);

  const after = await plugin.routes.admin.handler(staff({ type: "page_load" }), ctx);
  assert.equal(validateBlockResponse(after).valid, true);
  assert.equal(after.blocks.find(block => block.block_id === "shipping").fields[0].initial_value, false);
  assert.equal(after.blocks.find(block => block.block_id === "cart").fields[0].initial_value, "ticked");
  assert.equal(after.blocks.find(block => block.block_id === "styling").fields[0].initial_value, "#123456");
  assert.equal(recentRow(after, "Order #1101 confirmed").result, "🟢 Sent");
  assert.equal(JSON.stringify(after).includes("jamie-legacy@example.test"), false);
});
