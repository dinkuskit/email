import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { courier, left, paid, shipped, store } from "./store.mjs";

const door = plugin.routes["courier/inbox"];
const invoke = (ctx, input) => door.handler(courier(input), ctx);
const BRIDGE_LIMIT = 30;

// A model of the Cloudflare sandbox's per-invocation bridge cap, not a count of D1 queries.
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

async function deliver(ctx, topic, after, next, items) {
  let used = 0;
  const take = name => {
    if (++used > BRIDGE_LIMIT) throw new Error(`Bridge call ${used} exceeds the invocation limit (${name})`);
  };
  const capped = { ...ctx, kv: metered(ctx.kv, take), storage: { emails: metered(ctx.storage.emails, take) } };
  const answer = await invoke(capped, { op: "deliver", from: "dinkus-commerce", topic, after, next, items });
  return { ...answer, used };
}

async function want(ctx, topic) {
  return (await invoke(ctx, { op: "wants" })).wants.find(item => item.topic === topic);
}

for (const [topic, make, count, cap] of [["order.paid", paid, 31, 25], ["cart.left", left, 31, 25], ["order.shipped", shipped, 11, 8]]) {
  test(`${topic} stays within the bridge limit and resumes from its saved bookmark`, async () => {
    const ctx = store();
    const at = new Date(Date.now() - 60_000).toISOString();
    const originals = Array.from({ length: count }, () => make({}, at));
    const shipment = topic === "order.shipped";
    // A shipment correction keeps its original item id and updates the tracking while waiting.
    const correctedAt = new Date().toISOString();
    const news = shipment ? originals.map((item, index) => ({
      ...item, at: correctedAt,
      data: { ...item.data, shippedAt: correctedAt, tracking: `CORRECTED-${index + 1}` },
    })) : originals;
    if (shipment) {
      assert.equal((await deliver(ctx, topic, null, "8", originals.slice(0, 8))).saved, 8);
      assert.equal((await deliver(ctx, topic, "8", "11", originals.slice(8))).saved, 3);
    }
    const start = shipment ? count : 0;
    const pages = [];
    for (let done = 0; done < count;) {
      const { after, limit } = await want(ctx, topic);
      assert.equal(after, start + done === 0 ? null : String(start + done));
      const items = news.slice(done, done + limit);
      done += items.length;
      const next = String(start + done);
      const result = await deliver(ctx, topic, after, next, items);
      assert.equal(result.moved, true);
      assert.equal(result.saved, shipment ? 0 : items.length);
      assert.equal(result.used, 3 + items.length * (shipment ? 3 : 1));
      pages.push(items.length);
    }
    assert.deepEqual(pages, [cap, count - cap]);
    assert.equal((await want(ctx, topic)).after, String(start + count));
    // A repeated page changes neither the current bookmark nor the saved rows.
    const replay = await deliver(ctx, topic, start ? String(start) : null, String(start + cap), news.slice(0, cap));
    assert.equal(replay.moved, false);
    assert.equal(replay.saved, 0);
    assert.equal((await want(ctx, topic)).after, String(start + count));
    assert.equal(ctx.storage.emails.rows.size, count);
    for (const item of news) {
      const row = await ctx.storage.emails.get(item.id);
      assert.equal(row.state, "waiting");
      assert.equal(row.news.email, item.data.email);
      if (shipment) assert.equal(row.news.tracking, item.data.tracking);
    }
    assert.equal(ctx.sent.length, 0, "the inbox keeps news; the scheduled sender owns the handoff");
  });
}
