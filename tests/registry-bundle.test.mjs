import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findForbiddenRegistryCode, findForbiddenSandboxImports } from "../scripts/registry-react-policy.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

// The sandboxed Registry plugin is Block Kit JSON only: React and Kumo belong to trusted native admin entries.
test("React and Kumo never reach the Registry backend.js", async () => {
  for (const code of ['import{jsx as e}from"react/jsx-runtime";', 'export{Button}from"@cloudflare/kumo";', 'import("react-dom/client");',
    'const e=Symbol.for("react.transitional.element");', "e.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;"]) {
    assert.notDeepEqual(findForbiddenRegistryCode(code), [], code);
  }
  assert.deepEqual(findForbiddenRegistryCode("export default { admin: () => ({ blocks: [] }) };"), []);
  // npm test builds and unpacks the real Registry archive first (scripts/check-registry-bundle.mjs).
  assert.deepEqual(findForbiddenRegistryCode(await readFile(join(root, ".tmp/registry-bundle/extracted/backend.js"), "utf8")), []);
});

test("React, Kumo and JSX never enter the sandbox source graph", async t => {
  assert.deepEqual(findForbiddenSandboxImports("src/plugin.ts", root), []);

  const fixture = await mkdtemp(join(tmpdir(), "email-registry-react-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await mkdir(join(fixture, "src"));
  const sandbox = async files => {
    for (const [name, source] of Object.entries(files)) await writeFile(join(fixture, "src", name), source);
    return findForbiddenSandboxImports("src/plugin.ts", fixture);
  };
  assert.deepEqual(await sandbox({ "plugin.ts": 'import { routes } from "./routes.js";\nexport default { routes };', "routes.ts": 'import "emdash";\nexport const routes = {};' }), []);
  assert.deepEqual(await sandbox({ "routes.ts": 'import { createRoot } from "react-dom/client";\nexport const routes = { createRoot };' }),
    ["src/routes.ts imports react-dom/client"]);
  assert.deepEqual(await sandbox({ "routes.ts": 'export const routes = { kumo: () => import("@cloudflare/kumo") };' }),
    ["src/routes.ts imports @cloudflare/kumo"]);
  assert.deepEqual(await sandbox({ "routes.ts": 'export { routes } from "./view.tsx";', "view.tsx": "export const routes = { view: <div /> };" }),
    ["src/view.tsx is JSX in the sandbox source graph"]);
});
