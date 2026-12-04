import test from "node:test";
import assert from "node:assert/strict";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import plugin from "../dist/plugin.mjs";
import { staff, store } from "./store.mjs";

const load = ctx => plugin.routes.admin.handler(staff({ type: "page_load" }), ctx);
const settingsLink = response => response.blocks.flatMap(block => block.elements ?? []).find(element => element.label === "Open Settings > Email");
const path = "/_emdash/admin/settings/email";

function assertValid(response) {
  const result = validateBlockResponse(response);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
}

test("Store emails opens and saves settings before the site has a public address", async () => {
  const ctx = store();
  ctx.site.url = "";
  ctx.url = path => path;
  const page = await load(ctx);
  assertValid(page);
  assert.equal(settingsLink(page), undefined);
  assert.ok(page.blocks.some(block => block.type === "context" && block.text === "Open Settings > Email from the admin sidebar."));

  const saved = await plugin.routes.admin.handler(staff({ type: "form_submit", action_id: "save_shipping", values: { shippingOn: false } }), ctx);
  assertValid(saved);
  assert.equal(saved.toast.type, "success");
  assert.equal((await load(ctx)).blocks.find(block => block.block_id === "shipping").fields[0].initial_value, false);
  assert.deepEqual(ctx.sent, []);
});

test("Store emails uses the sidebar hint when an absolute settings URL is malformed", async () => {
  const ctx = store();
  const url = ctx.url;
  ctx.url = target => target === path ? "https://[" : url(target);
  const page = await load(ctx);
  assertValid(page);
  assert.equal(settingsLink(page), undefined);
  assert.ok(page.blocks.some(block => block.type === "context" && block.text === "Open Settings > Email from the admin sidebar."));
});

test("Store emails keeps the direct settings link when the site has a public address", async () => {
  const ctx = store();
  const page = await load(ctx);
  assertValid(page);
  assert.deepEqual(settingsLink(page)?.target, { kind: "external", url: `https://store.example.test${path}` });
});
