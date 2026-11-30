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
const connectTimeout = () => Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:587"), { code: "ETIMEDOUT" });
const refused = () => Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:587"), { code: "ECONNREFUSED" });
const fetchRefused = () => Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:587"), { code: "ECONNREFUSED" }) });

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

test("an abort, a dropped connection, and a sandboxed hook deadline are recorded as unknown and not retried", async () => {
  const cases = [
    [bridgeTimeout, TIMED_OUT],
    [wallTimeout, TIMED_OUT],
    [connectTimeout, TIMED_OUT],
    [abort, DROPPED],
    [reset, DROPPED],
    [hangup, DROPPED],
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
