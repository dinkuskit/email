import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../dist/plugin.mjs";
import { PNG, store } from "./store.mjs";
import { expectedListingMedia, fetchReleaseRecord, resolvePdsEndpoint } from "../.github/scripts/verify-registry-release.mjs";
import { prepareListingMedia } from "../scripts/registry-release-media.mjs";

const PUBLISHER = "did:plc:ekk4pjmkh3k3ql2kfoex3qt4";
const JPEG = Uint8Array.from([255, 216, 255, 224]);
const GIF = Uint8Array.from([71, 73, 70, 56, 57, 97]);
const WEBP = Uint8Array.from([82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80]);
const HTML = Uint8Array.from(new TextEncoder().encode("<html><script>alert(1)</script></html>"));

const route = { input: undefined, request: { url: "", method: "GET", headers: {} } };
const logo = (ctx) => plugin.routes.logo.handler(route, ctx);

async function picked(ctx, bytes, mimeType) {
  await ctx.kv.set("state:styling", { logo: "m-logo", colour: "#2f5d3a", footer: "Questions? Reply to this email." });
  ctx.media.readBytes = async () => ({ bytes, filename: "logo.bin", mimeType, size: bytes.byteLength });
}

test("the public logo route serves only PNG, JPEG, GIF and WebP bytes within 1 MB", async () => {
  const ctx = store();
  await picked(ctx, PNG, "image/png");
  const png = await logo(ctx);
  assert.equal(png.status, 200);
  assert.equal(new Headers(png.headers).get("content-type"), "image/png");

  await picked(ctx, JPEG, "image/jpeg");
  assert.equal((await logo(ctx)).status, 200);
  await picked(ctx, GIF, "image/gif");
  assert.equal((await logo(ctx)).status, 200);
  await picked(ctx, WEBP, "image/webp");
  assert.equal((await logo(ctx)).status, 200);

  await picked(ctx, HTML, "image/png");
  assert.equal((await logo(ctx)).status, 404);
  await picked(ctx, PNG, "image/jpeg");
  assert.equal((await logo(ctx)).status, 404);
  const oversized = new Uint8Array(1024 * 1024 + 1);
  oversized.set(PNG);
  await picked(ctx, oversized, "image/png");
  assert.equal((await logo(ctx)).status, 404);
});

test("publisher resolution does not fetch loopback, link-local, credentialed or query URLs", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new Error("fetched");
  };
  for (const did of ["did:web:127.0.0.1", "did:web:example.com@127.0.0.1", "did:web:169.254.169.254", "did:web:localhost"]) {
    calls = 0;
    await assert.rejects(() => resolvePdsEndpoint(did, fetchImpl), did);
    assert.equal(calls, 0, did);
  }

  const urls = [];
  await assert.rejects(() => resolvePdsEndpoint(PUBLISHER, async (url, init) => {
    urls.push(String(url));
    assert.equal(init?.redirect, "error");
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: PUBLISHER,
        service: [{ id: "#atproto_pds", serviceEndpoint: "http://169.254.169.254/latest/meta-data?" }],
      }),
    };
  }));
  assert.deepEqual(urls, [`https://plc.directory/${PUBLISHER}`]);

  await assert.rejects(() => resolvePdsEndpoint("did:web:pds.example.test", async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      id: "did:web:other.example.test",
      service: [{ id: "#atproto_pds", serviceEndpoint: "https://pds.example.test" }],
    }),
  })));
});

test("a public DID still resolves to its https PDS without following redirects", async () => {
  const endpoint = await resolvePdsEndpoint("did:web:pds.example.test", async (url, init) => {
    assert.equal(String(url), "https://pds.example.test/.well-known/did.json");
    assert.equal(init?.redirect, "error");
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: "did:web:pds.example.test",
        service: [{ id: "#atproto_pds", serviceEndpoint: "https://pds.example.test" }],
      }),
    };
  });
  const parsed = new URL(endpoint);
  assert.equal(parsed.origin, "https://pds.example.test");
  assert.equal(parsed.username, "");
  assert.equal(parsed.search, "");
  assert.equal(parsed.hash, "");
  let called = false;
  await assert.rejects(() => fetchReleaseRecord("http://127.0.0.1", PUBLISHER, "dinkus-email", "1.2.3", async () => {
    called = true;
    return { ok: false, status: 500, json: async () => ({}) };
  }));
  assert.equal(called, false);
});

test("release byte verification is not replaced by a version-only check", async () => {
  const { releaseVerificationPlan } = await import("../.github/scripts/verify-registry-release.mjs");
  assert.equal(typeof releaseVerificationPlan, "function");
  assert.equal(releaseVerificationPlan({}), "http");
  assert.equal(releaseVerificationPlan({ publisherDid: PUBLISHER, bundleFile: "bundle.tar.gz" }), "pds");
  assert.throws(() => releaseVerificationPlan({ publisherDid: PUBLISHER }));
  assert.throws(() => releaseVerificationPlan({ bundleFile: "bundle.tar.gz" }));
});

test("listing checksums stay inside the manifest directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "email-media-"));
  try {
    const manifestDir = join(root, "release");
    const outside = join(root, "outside");
    await mkdir(manifestDir);
    await mkdir(outside);
    const secret = join(outside, "secret.png");
    await writeFile(secret, PNG);
    await writeFile(join(manifestDir, "icon.png"), PNG);
    const manifestPath = join(manifestDir, "emdash-plugin.jsonc");
    await writeFile(manifestPath, JSON.stringify({
      release: { artifacts: { icon: { file: secret }, screenshots: [] } },
    }));
    await assert.rejects(() => expectedListingMedia(manifestPath));
    await writeFile(manifestPath, JSON.stringify({
      release: { artifacts: { icon: { file: "./icon.png" }, screenshots: [] } },
    }));
    const media = await expectedListingMedia(manifestPath);
    assert.equal(media.icon.length, 1);
    assert.equal(media.icon[0].contentType, "image/png");
    assert.equal(media.icon[0].size, PNG.byteLength);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("listing images are not copied through a symlink out of the release directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "email-copy-"));
  try {
    const outside = join(root, "outside");
    await mkdir(join(root, "assets"), { recursive: true });
    await mkdir(join(root, "release"), { recursive: true });
    await mkdir(outside);
    await writeFile(join(root, "assets", "icon.png"), PNG);
    await symlink(outside, join(root, "release", "assets"));
    await writeFile(join(root, "release", "emdash-plugin.jsonc"), JSON.stringify({
      slug: "dinkus-email",
      version: "1.2.3",
      release: { artifacts: { icon: { file: "assets/icon.png" }, screenshots: [] } },
    }));
    await assert.rejects(() => prepareListingMedia({
      root,
      manifestFile: "release/emdash-plugin.jsonc",
      ref: "refs/tags/v1.2.3",
    }));
    assert.deepEqual(await readFile(join(outside, "icon.png")).then(() => ["wrote"], () => []), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release output cannot leave the repository", async () => {
  const { confinedReleaseDir } = await import("../.github/scripts/prepare-emdash-release.mjs");
  const root = await mkdtemp(join(tmpdir(), "email-out-"));
  try {
    const outside = join(root, "outside");
    await mkdir(join(root, "repo"));
    await mkdir(outside);
    await symlink(outside, join(root, "repo", "linked"));
    const repo = join(root, "repo");
    await assert.rejects(() => confinedReleaseDir(repo, ".."));
    await assert.rejects(() => confinedReleaseDir(repo, "/tmp"));
    await assert.rejects(() => confinedReleaseDir(repo, "linked/escape"));
    const kept = await confinedReleaseDir(repo, ".emdash-release");
    assert.equal(kept, join(repo, ".emdash-release"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
