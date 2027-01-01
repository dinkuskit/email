import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import ts from "typescript";

// The sandboxed Registry plugin is Block Kit JSON only. React and Kumo are for
// trusted native admin entries and standalone apps, never this plugin.
const FORBIDDEN_PACKAGE = String.raw`(?:react|react-dom|@cloudflare\/kumo)(?:\/[^"'\`]*)?`;
const FORBIDDEN_SPECIFIER = new RegExp(`^${FORBIDDEN_PACKAGE}$`);
const FORBIDDEN_REGISTRY_CODE = [
  // import/export from, side-effect import, import() and require(), minified or not.
  new RegExp(String.raw`(?:\bfrom|\bimport|\brequire)\s*\(?\s*(["'\`])${FORBIDDEN_PACKAGE}\1`, "g"),
  // A copy of React or Kumo inlined into the bundle.
  /(["'`])react\.(?:transitional\.)?element\1/g,
  /__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED|__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE/g,
  /node_modules\/(?:react|react-dom|@cloudflare\/kumo)\//g,
];
const RESOLUTION = { module: ts.ModuleKind.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, allowJs: true, jsx: ts.JsxEmit.Preserve };

/** Returns each React or Kumo reference found in Registry backend code. */
export function findForbiddenRegistryCode(code) {
  return [...new Set(FORBIDDEN_REGISTRY_CODE.flatMap(pattern => [...code.matchAll(pattern)].map(([match]) => match)))];
}

/** Walks the sandbox entry's local source graph, type-only and dynamic imports included, checking each bare import by name. */
export function findForbiddenSandboxImports(entry, root = process.cwd()) {
  const found = [], seen = new Set(), queue = [resolve(root, entry)];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const name = relative(root, file).replaceAll("\\", "/");
    if (/\.[jt]sx$/.test(file)) found.push(`${name} is JSX in the sandbox source graph`);
    for (const { fileName } of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
      if (FORBIDDEN_SPECIFIER.test(fileName)) found.push(`${name} imports ${fileName}`);
      if (!/^\.\.?\//.test(fileName)) continue;
      const resolved = ts.resolveModuleName(fileName, file, RESOLUTION, ts.sys).resolvedModule;
      if (!resolved) throw new Error(`${name} imports ${fileName}, which does not resolve`);
      queue.push(resolved.resolvedFileName);
    }
  }
  return found;
}
