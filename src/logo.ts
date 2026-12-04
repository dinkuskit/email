import { pluginResponse, type PluginContext } from "emdash/plugin";
import { styling } from "./settings.js";

/**
 * The email logo (store-email-styling-20261122). The logo lives in the store's Media library and the owner
 * picks it on the Store emails page; Store emails keeps only its id. Media's own links need a sign-in, which
 * a shopper's mail app does not have, so this public route serves the one image picked, read from Media each
 * time. It serves nothing else: no id is taken from the request.
 */
export const LOGO_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** An email logo is shown at most 180 pixels wide, so 1 MB is plenty; a bigger file is not served. */
export const LOGO_MAX_BYTES = 1024 * 1024;

const missing = () => pluginResponse({ status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" }, body: { kind: "text", value: "No logo" } });

type LogoMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

function hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.byteLength < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  return true;
}

/** The type the bytes actually are. The media record's mime type is the uploader's label, not this. */
function logoMime(bytes: Uint8Array): LogoMime | null {
  if (hasPrefix(bytes, [137, 80, 78, 71, 13, 10, 26, 10])) return "image/png";
  if (hasPrefix(bytes, [255, 216, 255])) return "image/jpeg";
  if (hasPrefix(bytes, [71, 73, 70, 56, 55, 97]) || hasPrefix(bytes, [71, 73, 70, 56, 57, 97])) return "image/gif";
  if (bytes.byteLength >= 12 && hasPrefix(bytes, [82, 73, 70, 70]) && bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80) return "image/webp";
  return null;
}

export async function logo(_route: unknown, ctx: PluginContext) {
  const { logo: id } = await styling(ctx);
  if (!id || !ctx.media?.readBytes) return missing();
  const file = await ctx.media.readBytes(id, { maxBytes: LOGO_MAX_BYTES }).catch(() => null);
  const bytes = file?.bytes;
  if (!file || !(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > LOGO_MAX_BYTES) return missing();
  const mime = logoMime(bytes);
  if (!mime || mime !== file.mimeType || !LOGO_TYPES.has(mime)) return missing();
  // EmDash sets the caching headers itself. The address in each email carries the image's id, so a new logo is a new address.
  return pluginResponse({ status: 200, headers: { "Content-Type": mime }, body: { kind: "bytes", value: bytes } });
}
