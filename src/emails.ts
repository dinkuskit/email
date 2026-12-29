import type { PluginContext } from "emdash/plugin";
import {
  cartNews,
  normalizePair,
  orderNews,
  samePair,
  shippedNews,
  trackingDigest,
  trackingNews,
  type CartNews,
  type Kind,
  type OrderNews,
  type ShippedNews,
  type TrackingNews,
  type TrackingPair,
} from "./news.js";
import { cartReminder, orderConfirmation, shippingConfirmation, trackingUpdatedEmail, whiteContrast, type Look, type Message } from "./render.js";
import { cartMode, shippingOn, styling, type CartMode } from "./settings.js";

/**
 * Every email Store emails sends or decides not to send, one record per item of courier news, kept by
 * the news id so a repeated delivery never sends a second email. A shipping email that still waits
 * takes a later shipment under that same id. While an email waits its record holds
 * what the email needs; once it is settled only the log line stays (who, masked, what, and the result).
 */
export type State = "waiting" | "sent" | "failed" | "skipped" | "blocked" | "stopped" | "unknown";
export interface EmailRecord {
  kind: Kind;
  state: State;
  /** When it happened in Commerce, and when the news arrived here. A shipment keeps its completion time, so a later correction can be told from an earlier replay. */
  at: string;
  receivedAt: string;
  /** Last change; the Recent emails list is ordered by it, and records older than 90 days are pruned by it. */
  updatedAt: string;
  /** What the owner sees in Recent emails, such as "Order #1043 confirmed". */
  label: string;
  /** "j••••@gmail.com", or "You (test order)". */
  masked: string;
  test?: boolean;
  tries: number;
  /** When a waiting email is next due. */
  nextTry?: string;
  sentAt?: string;
  /** Why it was not sent, why it is being tried again, or why a handoff was not confirmed. */
  reason?: string;
  /** What the email needs, only while it waits. */
  news?: OrderNews | ShippedNews | TrackingNews | CartNews;
  /** Legacy plaintext carrier/tracking pair (read-only compatibility with older rows). */
  notified?: TrackingPair;
  /** Irreversible per-order SHA-256 digest of normalized carrier/tracking (no raw payload retained). */
  notifiedDigest?: string;
  /** Highest tracking update sequence observed on a parent shipped row. */
  latestSeq?: number;
  /** Lifetime count of tracking update emails sent for this order (<= 3). */
  updatesSent?: number;
  /** Highest tracking update sequence finalized into parent counters. */
  lastFinalizedSeq?: number;
  /** Active or crashed order-level tracking update send reservation. */
  claimedSeq?: number;
  claimUntil?: string;
}

interface Collection {
  getVersioned(id: string): Promise<{ value: unknown; revision: string } | null>;
  compareAndSet(id: string, expectedRevision: string | null, data: unknown): Promise<{ applied: true; revision: string } | { applied: false }>;
  query(options?: { where?: Record<string, unknown>; orderBy?: Record<string, "asc" | "desc">; limit?: number; cursor?: string }):
    Promise<{ items: { id: string; data: unknown }[]; cursor?: string; hasMore?: boolean }>;
  delete(id: string): Promise<boolean>;
}
export const emails = (ctx: PluginContext) => (ctx.storage as unknown as { emails: Collection }).emails;

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** News that reaches Store emails more than a day after it happened is not emailed: a confirmation that late helps nobody. */
export const LATE_MS = DAY;
/** An email that could not go out for 3 days (no sender, or failures) is given up on. */
export const GIVE_UP_MS = 3 * DAY;
/** Waits between tries after a failed hand-over: 1, 5, 15 and 60 minutes, then it is given up on. */
export const RETRY_MINUTES = [1, 5, 15, 60];
/** EmDash sandbox per-invocation bridge call hard limit. */
export const BRIDGE_HARD_CAP = 30;
/** Target bridge call ceiling per sendDue run, leaving headroom below the 30-call sandbox cap. */
export const BRIDGE_TARGET = 28;
/** Calls reserved before admitting sends so every sendDue tick guarantees expired-log pruning progress. */
export const PRUNE_RESERVE = 2;
/** Emails handed to the sender in one run; a run is due every minute. */
export const RUN_MAX = 10;
/** Tracking update emails handed to the sender in one run, keeping bridge calls <= 28. */
export const TRACKING_RUN_MAX = 3;
/** Lifetime tracking update email cap per order (excluding initial shipping confirmation). */
export const UPDATE_SEND_CAP = 3;
/** Maximum age of an order.tracking_updated item before it is skipped as stale. */
export const STALE_UPDATE_MS = 72 * HOUR;
/** How long an orphan tracking update waits for its parent order.shipped row before skipping. */
export const NO_PARENT_WAIT_MS = 30 * MINUTE;
/** sentAt is the start of the send run, not a receipt from the sender. */
export const SEND_TIMEOUT_MS = 25_000;
// Allow a little clock skew between the two runs, in either order.
const CLAIM_WINDOW_MS = SEND_TIMEOUT_MS + 5_000;
const SMTP_STATUS = /(?:^|[\s:("'])([45][0-5]\d)(?:$|[\s\-.,)"':])/;
const SMTP_ENHANCED = /(?:^|[\s:("'])([45]\.\d+\.\d+)(?:$|[\s\-.,)"':])/;
const PERMANENT_REFUSAL = /\b5\d\d\b|permanent|invalid recipient|user unknown|mailbox unavailable|rejected/i;
function isPermanentRefusal(words: string): boolean {
  const code = SMTP_STATUS.exec(words)?.[1] ?? SMTP_ENHANCED.exec(words)?.[1];
  if (code) return code.startsWith("5");
  return PERMANENT_REFUSAL.test(words);
}
const parentIdOf = (orderId: string) => `${orderId}:shipped`;
const childIdOf = (orderId: string, seq: number) => `${orderId}:tracking:${seq}`;
const parentMatchesPair = (parent: EmailRecord | undefined, pair: TrackingPair, digest: string): boolean => {
  if (!parent) return false;
  if (parent.notifiedDigest) return parent.notifiedDigest === digest;
  if (parent.notified) return samePair(parent.notified, pair);
  if (parent.news && "tracking" in parent.news) {
    return samePair(normalizePair(parent.news.carrier, parent.news.tracking), pair);
  }
  return false;
};
const activeInitialClaim = (parent: EmailRecord, now: number) =>
  parent.state === "sent" && !!parent.sentAt && Math.abs(now - Date.parse(parent.sentAt)) < CLAIM_WINDOW_MS;
const activeUpdateClaim = (parent: EmailRecord, now: number) =>
  !!parent.claimUntil && Date.parse(parent.claimUntil) > now;
/** Log lines are kept 90 days. */
export const KEEP_MS = 90 * DAY;
const PRUNE_MAX = 20;
/** The template's Cloudflare guard refuses a cart email with this code (store-email-sender-20261122). */
const BLOCKED = /MARKETING_BLOCKED/;
/**
 * Commerce refuses a cart email at send time with this code once its shopper has stopped cart emails, even one that
 * waited or was being retried (cart-email-stop-at-send-20261123). EmDash puts the plugin and hook in front of it.
 */
const STOPPED = /CART_EMAIL_STOPPED/;
/**
 * EmDash's `email:deliver` deadline rejects the caller with "Hook timeout after 5000ms" (and a sandboxed
 * caller sees that text inside "Bridge call email/send failed") while the provider keeps running and may
 * still accept the message. A wall-time limit, an abort, a timeout after the connection is open, or a
 * dropped connection is the same kind of unknown: the email is not tried again. A connection that never
 * opened (a connect timeout, or a refused, missing, or unreachable host) never left the store, so it still retries.
 */
const UNKNOWN_TIMEOUT = "Unknown: the handoff timed out. Not tried again, in case the sender already took it";
const UNKNOWN_DROP = "Unknown: the handoff dropped. Not tried again, in case the sender already took it";
const HOST_DEADLINE = /hook timeout after \d+\s*ms|exceeded wall-time limit/i;
const TIMEOUT_TEXT = /\b(?:etimedout|und_err_(?:headers|body)_timeout)\b|\btimed out\b|\btimeout\b/i;
// EmDash's built-in SMTP sender can lose the final reply after DATA. Match the whole error
// (including its sandbox wrappers), not a server's explicit refusal quoting these words.
const SMTP_CLOSED = "SMTP connection closed unexpectedly";
const DROP_CODE = /^(?:ECONNRESET|ECONNABORTED|EPIPE|UND_ERR_SOCKET|UND_ERR_ABORTED|ABORT_ERR)$/;
const REFUSED_CODE = /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN)$/;
const DROP_TEXT = /socket hang up|\bfetch failed\b|operation was aborted|\bconnection reset\b|\baborted\b|\beconnreset\b|\beconnaborted\b|\bepipe\b|\bund_err_socket\b|\bund_err_aborted\b/i;
const POST_CONNECT = /^(?:UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/i;

function own(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

interface Clue { name: string; code: string; syscall: string; message: string }

/** The error plus a few causes, as name, code, syscall and message. A string throw has only a message. */
function clues(error: unknown): Clue[] {
  const out: Clue[] = [];
  const seen: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current != null && !seen.includes(current); depth++) {
    seen.push(current);
    if (typeof current === "string") return [...out, { name: "", code: "", syscall: "", message: current }];
    const name = own(current, "name"), code = own(current, "code"), syscall = own(current, "syscall"), message = own(current, "message");
    out.push({
      name: typeof name === "string" ? name : "",
      code: typeof code === "string" ? code : "",
      syscall: typeof syscall === "string" ? syscall : "",
      message: typeof message === "string" ? message : "",
    });
    const cause = own(current, "cause");
    if (cause === undefined) break;
    current = cause;
  }
  return out;
}

/** email:send exposes ctx.email even without a provider. Cloudflare RPC can move the error name
 * into the message; local workerd wraps it in JSON. Don't match a provider quoting those words. */
function missingProvider(error: unknown): boolean {
  if (own(error, "name") === "EmailNotConfiguredError" || own(error, "code") === "EMAIL_NOT_CONFIGURED") return true;
  const words = typeof error === "string" ? error : own(error, "message");
  const missing = "No email provider is configured. Install and activate an email provider plugin, then select it in Settings > Email.";
  if (words === `EmailNotConfiguredError: ${missing}`) return true;
  return [missing, "Email is not configured. No email provider is available."].some(message =>
    words === message || words === `Bridge call email/send failed: ${JSON.stringify({ error: message })}`);
}

/** The sender connection never opened, so the message was not handed over. */
function connectTimeout(clue: Clue): boolean {
  if (/^UND_ERR_CONNECT_TIMEOUT$/i.test(clue.code) || clue.name === "ConnectTimeoutError") return true;
  if (/\bUND_ERR_CONNECT_TIMEOUT\b/i.test(clue.message) || /\bconnect etimedout\b/i.test(clue.message)) return true;
  if (clue.syscall === "connect" && clue.code === "ETIMEDOUT") return true;
  return /^connection timeout$/i.test(clue.message.trim()) && (clue.code === "ETIMEDOUT" || clue.code === "ESOCKET");
}

/** A read, write, header, or body timeout, or a reset, after the connection existed. */
function openedThenFailed(clue: Clue): boolean {
  return clue.name === "AbortError" || DROP_CODE.test(clue.code) || POST_CONNECT.test(clue.code) || /\b(?:read|write)\s+etimedout\b/i.test(clue.message);
}

/**
 * "timeout" when a deadline or a timeout after the connection opened cut off the reply, "drop" when
 * the connection or the call was aborted, and null when the sender is known not to have taken the email.
 * A timeout while opening the connection is null: the message never left.
 */
function unknownHandoff(error: unknown): "timeout" | "drop" | null {
  const list = clues(error);
  if (list.some(({ message }) => message === SMTP_CLOSED || message === `SmtpDeliveryError: ${SMTP_CLOSED}` ||
    message === `Bridge call email/send failed: ${JSON.stringify({ error: SMTP_CLOSED })}`)) return "drop";
  const text = list.map(clue => `${clue.name}\n${clue.code}\n${clue.message}`).join("\n");
  if (list.some(connectTimeout) && !list.some(openedThenFailed)) return null;
  if (HOST_DEADLINE.test(text) || list.some(clue => clue.name === "HookTimeoutError" || clue.name === "TimeoutError") || TIMEOUT_TEXT.test(text)) return "timeout";
  if (list.some(clue => REFUSED_CODE.test(clue.code)) && !list.some(clue => clue.name === "AbortError" || DROP_CODE.test(clue.code))) return null;
  if (list.some(clue => clue.name === "AbortError" || DROP_CODE.test(clue.code)) || DROP_TEXT.test(text)) return "drop";
  return null;
}

/** "j••••@gmail.com": enough for the owner to tell emails apart, and never a whole address on the page. */
export function mask(address: string): string {
  const at = address.lastIndexOf("@");
  return `${address.slice(0, 1)}••••${address.slice(at)}`;
}

const numbered = (number: number | null, words: string) => (number === null ? `Order ${words}` : `Order #${number} ${words}`);

/** Completion time of a shipment: `shippedAt` when Commerce sent one, otherwise when the news happened. */
function completionMs(at: string, data: unknown): number {
  const happened = Date.parse(at);
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    const stamp = (data as { shippedAt?: unknown }).shippedAt;
    if (typeof stamp === "string") {
      const shipped = Date.parse(stamp);
      if (!Number.isNaN(shipped)) return shipped;
    }
  }
  return happened;
}

const completionAt = (at: string, data: unknown) => {
  const clock = completionMs(at, data);
  return Number.isNaN(clock) ? at : new Date(clock).toISOString();
};

/**
 * A later shipment for a shipping email that still waits. The wait, the try count and the time the
 * news first arrived stay as they are; the shipment, and the log fields drawn from it, change.
 * Null when this delivery must not write: the email is not waiting, the shipment cannot be read,
 * or its completion time is not later than the one already kept.
 */
export function laterShipment(record: EmailRecord, item: { at: string; data: unknown }, now: number): EmailRecord | null {
  if (record.kind !== "shipped" || record.state !== "waiting" || !record.news) return null;
  const news = shippedNews(item.data);
  if (!news) return null;
  const incoming = completionMs(item.at, item.data);
  const stored = Date.parse(record.at);
  if (Number.isNaN(incoming) || Number.isNaN(stored) || incoming <= stored) return null;
  let masked: string;
  if (news.test) masked = "You (test order)";
  else if (news.email) masked = mask(news.email);
  else return null;
  const next: EmailRecord = {
    ...record,
    at: new Date(incoming).toISOString(),
    updatedAt: new Date(now).toISOString(),
    label: numbered(news.number, "shipped"),
    masked,
    news,
  };
  if (news.test) next.test = true;
  else delete next.test;
  return next;
}

/**
 * Writes a later shipment onto the waiting email for `id`. The write lands only while that row
 * still waits, so a send that has claimed the row, or already settled it, is left untouched.
 * Read a lost race again, including the last one: the sender might now have claimed the row.
 */
export async function keepLaterShipment(ctx: PluginContext, id: string, item: { at: string; data: unknown }, now: number): Promise<"done" | "revisit" | "missed"> {
  for (let attempt = 0; ; attempt++) {
    const stored = await emails(ctx).getVersioned(id);
    const record = stored?.value as EmailRecord | undefined;
    if (!stored || !record) return "done";
    // Keep the newer completion available from Commerce in case a refusal restores the
    // old shipment. A success looks the same; the next minute can pass it without resending.
    if (record.kind === "shipped" && record.state === "sent" && record.sentAt &&
        Math.abs(now - Date.parse(record.sentAt)) < CLAIM_WINDOW_MS &&
        completionMs(item.at, item.data) > Date.parse(record.at)) {
      return "revisit";
    }
    const next = laterShipment(record, item, now);
    if (!next) return "done";
    if (attempt === 3) return "missed";
    if ((await emails(ctx).compareAndSet(id, stored.revision, next)).applied) return "done";
  }
}

/** A courier item as a record, ready to keep; a news item out of shape is kept as not sent. */
export function received(kind: Kind, item: { id: string; at: string; data: unknown }, origin: string, now: number): EmailRecord {
  const iso = new Date(now).toISOString();
  const at = kind === "shipped" ? completionAt(item.at, item.data) : item.at;
  const base = { kind, at, receivedAt: iso, updatedAt: iso, tries: 0 };
  const news = kind === "order" ? orderNews(item.data)
    : kind === "shipped" ? shippedNews(item.data)
    : kind === "tracking" ? trackingNews(item.data, item.at)
    : cartNews(item.data, origin);
  const what = { order: "confirmation", shipped: "shipping confirmation", tracking: "tracking update", cart: "cart email" }[kind];
  if (!news) return { ...base, state: "skipped", label: `An ${what} Commerce sent could not be read`, masked: "", reason: "Not sent: the order news was out of shape" };
  const label = "orderId" in news
    ? numbered(news.number, kind === "order" ? "confirmed" : kind === "shipped" ? "shipped" : "tracking updated")
    : "Cart reminder";
  const test = "test" in news && news.test;
  const to = test ? null : news.email;
  const masked = test ? "You (test order)" : to ? mask(to) : "";
  if (!test && !to) return { ...base, state: "skipped", label, masked, reason: "Not sent: the order has no email address" };
  if (now - Date.parse(item.at) > LATE_MS) return { ...base, state: "skipped", label, masked, ...(test ? { test } : {}), reason: "Not sent: the news arrived more than a day late" };
  return { ...base, state: "waiting", label, masked, ...(test ? { test } : {}), nextTry: iso, news };
}

function skipTracking(ctx: PluginContext, at: string, iso: string, label: string, masked: string, test: boolean, reason: string, code: string): EmailRecord {
  ctx.log.info("Tracking update skipped", { code });
  return { kind: "tracking", state: "skipped", at, receivedAt: iso, updatedAt: iso, tries: 0, label, masked, ...(test ? { test } : {}), reason };
}

/**
 * Keeps one `order.tracking_updated` delivery against its parent `order.shipped` row under D7 ordering.
 * Uses a shared retry budget across the batch so a contended inbox never exceeds the 30-call sandbox cap.
 */
export async function keepTrackingUpdate(
  ctx: PluginContext,
  id: string,
  item: { id: string; at: string; data: unknown },
  activatedAt: string,
  shippingEnabled: boolean,
  now: number,
  retries: { left: number },
): Promise<"saved" | "done" | "revisit"> {
  const iso = new Date(now).toISOString();
  const news = trackingNews(item.data, item.at);
  if (!news || id !== childIdOf(news.orderId, news.seq)) {
    const skipped = skipTracking(ctx, item.at, iso, "A tracking update Commerce sent could not be read", "", false, "Not sent: the order news was out of shape", "malformed");
    await emails(ctx).compareAndSet(id, null, skipped);
    return "done";
  }
  const label = numbered(news.number, "tracking updated");
  const test = news.test;
  const masked = test ? "You (test order)" : news.email ? mask(news.email) : "";
  const updatedMs = Date.parse(news.updatedAt);

  // Step 2a: existing child row (already queued or terminal) is idempotent.
  const existing = await emails(ctx).getVersioned(id);
  if (existing?.value) return "done";

  // Step 3: activation guard and 72h age cutoff.
  if (updatedMs < Date.parse(activatedAt) || now - updatedMs > STALE_UPDATE_MS) {
    await emails(ctx).compareAndSet(id, null, skipTracking(ctx, news.updatedAt, iso, label, masked, test, "Not sent: stale tracking update", "stale"));
    return "done";
  }

  const parentId = parentIdOf(news.orderId);
  const storeSkip = (reason: string, code: string) =>
    emails(ctx).compareAndSet(id, null, skipTracking(ctx, news.updatedAt, iso, label, masked, test, reason, code));

  for (;;) {
    // Step 4: read parent `<orderId>:shipped`.
    const parentStored = await emails(ctx).getVersioned(parentId);
    const parent = parentStored?.value as EmailRecord | undefined;
    if (!parentStored || !parent) {
      if (!shippingEnabled) {
        await storeSkip("Not sent: shipping confirmations are off", "disabled");
        return "done";
      }
      if (now - updatedMs < NO_PARENT_WAIT_MS) return "revisit";
      await storeSkip("Not sent: no initial shipping confirmation", "no_parent");
      return "done";
    }

    // Step 2b: genuinely superseded sequence (equal sequence replays may finish saving a missing child).
    if ((parent.latestSeq ?? 0) > news.seq) return "done";

    // Step 5: toggle off skips immediately (never defers into a later re-enable window).
    if (!shippingEnabled) {
      if ((parent.latestSeq ?? 0) < news.seq) {
        const raised = { ...parent, latestSeq: news.seq };
        if (!(await emails(ctx).compareAndSet(parentId, parentStored.revision, raised)).applied) {
          if (retries.left > 0) { retries.left--; continue; }
          return "revisit";
        }
      }
      await storeSkip("Not sent: shipping confirmations are off", "disabled");
      return "done";
    }

    // Step 6: defer while initial send or an active update send holds the order lock.
    if (activeInitialClaim(parent, now) || activeUpdateClaim(parent, now)) return "revisit";

    // Step 7 (+ Step 8 parent patch when still waiting): CAS-advance latestSeq before unchanged/cap rules.
    const needsSeqAdvance = (parent.latestSeq ?? 0) < news.seq;
    const needsWaitingPatch = parent.state === "waiting" && updatedMs >= Date.parse(parent.at);
    if (needsSeqAdvance || needsWaitingPatch) {
      const nextParent: EmailRecord = { ...parent, latestSeq: Math.max(parent.latestSeq ?? 0, news.seq) };
      if (needsWaitingPatch) {
        nextParent.at = news.updatedAt;
        nextParent.updatedAt = iso;
        if (parent.news && "tracking" in parent.news) {
          nextParent.news = { ...parent.news, carrier: news.carrier, tracking: news.tracking };
        }
      }
      if (!(await emails(ctx).compareAndSet(parentId, parentStored.revision, nextParent)).applied) {
        if (retries.left > 0) { retries.left--; continue; }
        return "revisit";
      }
    }

    // Step 8: coalesced into waiting initial shipping confirmation.
    if (parent.state === "waiting") {
      await storeSkip("Not sent: coalesced into the initial shipping confirmation", "coalesced");
      return "done";
    }

    // Step 9: non-sent parent, empty/unchanged tracking, cap reached, or missing address.
    if (parent.state !== "sent") {
      await storeSkip("Not sent: the initial shipping confirmation was not sent", "parent_not_sent");
      return "done";
    }
    const pair = normalizePair(news.carrier, news.tracking);
    if (pair.tracking === "") {
      await storeSkip("Not sent: no tracking number", "empty_tracking");
      return "done";
    }
    const digest = await trackingDigest(news.orderId, pair);
    // Defer unchanged suppression while an expired claim remains unresolved so sendDue reconciles first.
    if (parent.claimedSeq === undefined && parentMatchesPair(parent, pair, digest)) {
      await storeSkip("Not sent: tracking did not change", "unchanged");
      return "done";
    }
    if ((parent.updatesSent ?? 0) >= UPDATE_SEND_CAP) {
      await storeSkip("Not sent: tracking update limit (3) reached", "cap_reached");
      return "done";
    }
    if (!test && !news.email) {
      await storeSkip("Not sent: the order has no email address", "no_email");
      return "done";
    }

    // Step 10: queue child as waiting (after parent.latestSeq was already raised).
    const waiting: EmailRecord = {
      kind: "tracking", state: "waiting", at: news.updatedAt, receivedAt: iso, updatedAt: iso,
      tries: 0, label, masked, ...(test ? { test } : {}), nextTry: iso, news,
    };
    return (await emails(ctx).compareAndSet(id, null, waiting)).applied ? "saved" : "done";
  }
}

/** The store's first Administrator, who gets the emails of TEST orders; null when the store has none with an address. */
export async function ownerAddress(ctx: PluginContext, countOp?: () => void): Promise<string | null> {
  if (!ctx.users) return null;
  countOp?.();
  const { items } = await ctx.users.list({ role: 50, limit: 100 });
  const owner = items.filter(user => user.role >= 50 && user.email).sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  return owner?.email ?? null;
}

/** How every email looks today, from the owner's styling and the store's own addresses. */
export async function look(ctx: PluginContext, countOp?: () => void): Promise<Look> {
  countOp?.();
  const style = await styling(ctx);
  // A logo can be deleted in Media without updating the saved styling.
  let logo = null;
  if (style.logo && ctx.media) {
    countOp?.();
    logo = await ctx.media.get(style.logo).catch(() => null);
  }
  const home = ctx.url("/");
  let host = "";
  try { host = new URL(home).host; } catch { /* a site that does not know its address: the run refuses to send */ }
  return {
    ...style, store: ctx.site.name || host || "Our store", trackOrder: ctx.url("/track-order"), contrast: whiteContrast(style.colour),
    logoUrl: logo ? ctx.url(`/_emdash/api/plugins/${encodeURIComponent(ctx.plugin.id)}/logo?v=${encodeURIComponent(logo.id)}`) : null,
  };
}

function message(record: EmailRecord, looks: Look): Message {
  const news = record.news!;
  if (record.kind === "order") return orderConfirmation(looks, news as OrderNews, !!record.test);
  if (record.kind === "shipped") return shippingConfirmation(looks, news as ShippedNews, !!record.test);
  if (record.kind === "tracking") return trackingUpdatedEmail(looks, news as TrackingNews, !!record.test);
  return cartReminder(looks, news as CartNews);
}

function meterService<T extends object>(target: T, bump: () => void): T {
  return new Proxy(target, {
    get(object, prop, receiver) {
      const value = Reflect.get(object, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        bump();
        return (value as (...a: unknown[]) => unknown).apply(object, args);
      };
    },
  });
}

/** Wraps bridged plugin services once per invocation so every RPC increments `ops` accurately. */
function meterContext(ctx: PluginContext, bump: () => void): PluginContext {
  const collection = emails(ctx);
  return {
    ...ctx,
    kv: meterService(ctx.kv, bump),
    log: meterService(ctx.log, bump),
    storage: { ...ctx.storage, emails: meterService(collection, bump) } as unknown as PluginContext["storage"],
    ...(ctx.email ? { email: meterService(ctx.email, bump) } : {}),
    ...(ctx.media ? { media: meterService(ctx.media, bump) } : {}),
    ...(ctx.users ? { users: meterService(ctx.users, bump) } : {}),
  };
}

/** Clear an order-level tracking reservation held by `seq`. */
async function releaseParentClaim(
  ctx: PluginContext,
  parentId: string,
  seq: number,
  initial?: { value: EmailRecord; revision: string },
  canContinue: () => boolean = () => true,
): Promise<void> {
  if (initial && initial.value.claimedSeq === seq) {
    const { claimedSeq: _c, claimUntil: _u, ...rest } = initial.value;
    if ((await emails(ctx).compareAndSet(parentId, initial.revision, rest)).applied) return;
  }
  for (let attempt = 0; attempt < 2 && canContinue(); attempt++) {
    const stored = await emails(ctx).getVersioned(parentId);
    const parent = stored?.value as EmailRecord | undefined;
    if (!stored || !parent || parent.claimedSeq !== seq) return;
    const { claimedSeq: _c, claimUntil: _u, ...rest } = parent;
    if ((await emails(ctx).compareAndSet(parentId, stored.revision, rest)).applied) return;
  }
}

/** Finalize a tracking update send onto its parent row (idempotent on `lastFinalizedSeq`). */
async function finalizeParentClaim(
  ctx: PluginContext,
  parentId: string,
  seq: number,
  sentDigest: string | undefined,
  initial?: { value: EmailRecord; revision: string },
  canContinue: () => boolean = () => true,
): Promise<boolean> {
  const apply = (parent: EmailRecord): EmailRecord => {
    const prevFinal = parent.lastFinalizedSeq ?? 0;
    const next: EmailRecord = { ...parent };
    if (next.claimedSeq === seq) {
      delete next.claimedSeq;
      delete next.claimUntil;
    }
    if (seq > prevFinal) {
      next.updatesSent = (parent.updatesSent ?? 0) + 1;
      next.lastFinalizedSeq = seq;
      if (sentDigest) {
        next.notifiedDigest = sentDigest;
        delete next.notified;
      }
    }
    return next;
  };
  if (initial) {
    if ((await emails(ctx).compareAndSet(parentId, initial.revision, apply(initial.value))).applied) return true;
  }
  for (let attempt = 0; attempt < 2 && canContinue(); attempt++) {
    const stored = await emails(ctx).getVersioned(parentId);
    const parent = stored?.value as EmailRecord | undefined;
    if (!stored || !parent) return false;
    if ((await emails(ctx).compareAndSet(parentId, stored.revision, apply(parent))).applied) return true;
  }
  return false;
}

/** Reconcile an expired tracking reservation left by a crashed send pass. */
async function reconcileExpiredClaim(
  ctx: PluginContext,
  parentId: string,
  parentStored: { value: unknown; revision: string },
  orderId: string,
  currentSeq: number,
  countOp?: () => void,
): Promise<{ value: unknown; revision: string } | null> {
  const parent = parentStored.value as EmailRecord;
  const crashedSeq = parent.claimedSeq;
  if (crashedSeq === undefined) return parentStored;
  let shouldFinalize = false;
  let crashedDigest: string | undefined;
  if (crashedSeq !== currentSeq) {
    countOp?.();
    const claimed = await emails(ctx).getVersioned(childIdOf(orderId, crashedSeq));
    const claimedRec = claimed?.value as EmailRecord | undefined;
    if (claimedRec && (claimedRec.state === "sent" || claimedRec.state === "unknown")) {
      shouldFinalize = true;
      crashedDigest = claimedRec.notifiedDigest ?? (claimedRec.notified ? await trackingDigest(orderId, claimedRec.notified) : undefined);
    }
  }
  const next: EmailRecord = { ...parent };
  delete next.claimedSeq;
  delete next.claimUntil;
  if (shouldFinalize && crashedSeq > (parent.lastFinalizedSeq ?? 0)) {
    next.updatesSent = (parent.updatesSent ?? 0) + 1;
    next.lastFinalizedSeq = crashedSeq;
    if (crashedDigest) {
      next.notifiedDigest = crashedDigest;
      delete next.notified;
    }
  }
  countOp?.();
  if (!(await emails(ctx).compareAndSet(parentId, parentStored.revision, next)).applied) return null;
  countOp?.();
  return emails(ctx).getVersioned(parentId);
}

/** Why a waiting email will not go out after all, under the owner's choices now; null when it should go. */
async function stopped(
  ctx: PluginContext,
  record: EmailRecord,
  now: number,
  getShipping: () => Promise<boolean>,
  getCartMode: () => Promise<CartMode>,
): Promise<string | null> {
  if (now - Date.parse(record.receivedAt) > GIVE_UP_MS) return "Not sent: it could not go out for 3 days";
  if ((record.kind === "shipped" || record.kind === "tracking") && !(await getShipping())) {
    return "Not sent: shipping confirmations are off";
  }
  if (record.kind === "cart") {
    const mode = await getCartMode();
    if (mode === "off") return "Not sent: cart emails are off";
    if (mode === "ticked" && !(record.news as CartNews).ticked) return "Not sent: the shopper did not tick the box";
  }
  return null;
}

const NO_SENDER = "state:no-sender";
const NO_ADDRESS = "state:no-address";
const settle = ({ news: _news, nextTry: _next, ...rest }: EmailRecord, change: Partial<EmailRecord>): EmailRecord => ({ ...rest, ...change });

export interface RunResult { sent: number; failed: number; skipped: number; reason?: "no-sender" | "no-address" }

/**
 * One run, every minute on the site's scheduler: hands each email that is due to the store's sender,
 * oldest first. An email is marked sent before it is handed over, by a write that lands only while it
 * still waits, so two runs at once never send it twice. That write already drops the email's content
 * (address, ship-to, cart links): the content goes to the sender from memory, and is written back only
 * when the sender refuses it and it waits for another try. So an email the sender took is never sent
 * again, and a run stopped mid-send leaves only the log line. A refused hand-over waits and is tried
 * again; the fifth refusal gives it up. A connection that never opened is a refusal and waits too.
 * A timeout after the connection is open, an abort, or a dropped connection is not a refusal:
 * the sender may already have taken the email, so the content stays dropped and it is not tried again.
 * A cart email the template's Cloudflare guard refuses is not tried again. Without a sender or the
 * site's address nothing is sent, but emails still give up after 3 days, or when the owner's choices
 * no longer want them, and their content is dropped.
 */
export async function sendDue(rawCtx: PluginContext, now = Date.now()): Promise<RunResult> {
  const result: RunResult = { sent: 0, failed: 0, skipped: 0 };
  let ops = 0;
  const ctx = meterContext(rawCtx, () => { ops += 1; });
  const sendTarget = BRIDGE_TARGET - PRUNE_RESERVE;
  const sendHardCap = BRIDGE_HARD_CAP - PRUNE_RESERVE;
  const canReserve = (targetCalls: number, hardCalls = targetCalls) =>
    ops + targetCalls <= sendTarget && ops + hardCalls <= sendHardCap;
  const canKeepWorkingParent = () => ops + 2 <= sendHardCap;

  const sender = ctx.email;
  await ctx.kv.set(NO_SENDER, !sender);
  // Links in an email must be whole web addresses; a site that does not know its own would send dead ones.
  const addressed = /^https?:\/\/[^/]/.test(ctx.url("/"));
  await ctx.kv.set(NO_ADDRESS, !addressed);
  if (!sender) result.reason = "no-sender";
  else if (!addressed) result.reason = "no-address";
  const iso = new Date(now).toISOString();
  const page = await emails(ctx).query({ where: { state: "waiting", nextTry: { lte: iso } }, orderBy: { nextTry: "asc" }, limit: RUN_MAX });
  if (page.items.length > 0) {
    const looks = result.reason ? null : await look(ctx);
    let owner: string | null | undefined;
    let shippingEnabled: boolean | undefined;
    let cartSetting: CartMode | undefined;
    let trackingClaims = 0;
    const readShipping = async () => {
      if (shippingEnabled === undefined) shippingEnabled = await shippingOn(ctx);
      return shippingEnabled;
    };
    const readCartMode = async () => {
      if (cartSetting === undefined) cartSetting = await cartMode(ctx);
      return cartSetting;
    };
    for (const { id, data } of page.items) {
      const preview = (typeof data === "object" && data !== null ? data : {}) as Partial<EmailRecord>;
      const previewKind = preview.kind;
      if (previewKind === "tracking" && trackingClaims >= TRACKING_RUN_MAX) continue;
      const previewExpired = typeof preview.receivedAt === "string" && !Number.isNaN(Date.parse(preview.receivedAt)) &&
        now - Date.parse(preview.receivedAt) > GIVE_UP_MS;
      const maySend = !result.reason && !!sender && !!looks && !previewExpired;
      if (previewKind === "tracking") {
        const settingCost = !previewExpired && shippingEnabled === undefined ? 1 : 0;
        if (!maySend) {
          if (!canReserve(1 + settingCost + 1)) continue;
        } else {
          const ownerCost = preview.test && owner === undefined ? 1 : 0;
          // Reserve room for read(id) + shipping + read(parent) + optional owner + reserve + claim + send + finalize/release (+ warning or NO_SENDER under hard cap).
          if (!canReserve(1 + settingCost + 1 + ownerCost + 5, 1 + settingCost + 1 + ownerCost + 6)) continue;
        }
      } else {
        const settingCost = !previewExpired &&
          ((previewKind === "shipped" && shippingEnabled === undefined) || (previewKind === "cart" && cartSetting === undefined))
          ? 1 : 0;
        if (!maySend) {
          if (!canReserve(1 + settingCost + 1)) continue;
        } else {
          const ownerCost = preview.test && owner === undefined ? 1 : 0;
          if (!canReserve(1 + settingCost + ownerCost + 3, 1 + settingCost + ownerCost + 4)) continue;
        }
      }

      const stored = await emails(ctx).getVersioned(id);
      const record = stored?.value as EmailRecord | undefined;
      if (!stored || !record || record.state !== "waiting" || !record.news || !(record.nextTry! <= iso)) continue;
      const isTracking = record.kind === "tracking";
      if (isTracking && trackingClaims >= TRACKING_RUN_MAX) continue;

      let reason = await stopped(ctx, record, now, readShipping, readCartMode);
      if (!reason && (result.reason || !sender || !looks)) continue; // waits for a sender

      let parentId: string | undefined;
      let trackingSeq = 0;
      let trackingPair: TrackingPair | undefined;
      let trackingHash: string | undefined;
      if (!reason && isTracking) {
        const tNews = record.news as TrackingNews;
        trackingSeq = tNews.seq;
        trackingPair = normalizePair(tNews.carrier, tNews.tracking);
        trackingHash = await trackingDigest(tNews.orderId, trackingPair);
        parentId = parentIdOf(tNews.orderId);
        if (!canReserve(1)) break;
        let parentStored = await emails(ctx).getVersioned(parentId);
        let parent = parentStored?.value as EmailRecord | undefined;
        if (!parentStored || !parent) {
          reason = "Not sent: no initial shipping confirmation";
        } else {
          if (parent.claimedSeq !== undefined && (!parent.claimUntil || Date.parse(parent.claimUntil) <= now)) {
            if (!canReserve(3)) break;
            parentStored = await reconcileExpiredClaim(ctx, parentId, parentStored, tNews.orderId, trackingSeq);
            parent = parentStored?.value as EmailRecord | undefined;
            if (!parentStored || !parent) continue;
          }
          if (trackingSeq < (parent.latestSeq ?? 0)) reason = "Not sent: superseded by a newer tracking update";
          else if (parent.state !== "sent") reason = "Not sent: the initial shipping confirmation was not sent";
          else if ((parent.updatesSent ?? 0) >= UPDATE_SEND_CAP) reason = "Not sent: tracking update limit (3) reached";
          else if (trackingPair.tracking === "" || parentMatchesPair(parent, trackingPair, trackingHash)) reason = "Not sent: tracking did not change";
          else if (activeInitialClaim(parent, now)) continue;
          else if (activeUpdateClaim(parent, now) && parent.claimedSeq !== trackingSeq) continue;
        }
        if (!reason && parentStored && parent) {
          const ownerCost = record.test && owner === undefined ? 1 : 0;
          // Strict pre-mutation / pre-send reservation: never claim or send without guaranteed persistence budget.
          if (!canReserve(ownerCost + 5, ownerCost + 6)) continue;
          let to = record.test ? null : tNews.email;
          if (record.test) {
            try {
              if (owner === undefined) owner = await ownerAddress(ctx);
              to = owner;
            } catch {
              ctx.log.warn("Could not look up Administrator address for a test tracking update; leaving queued");
              continue;
            }
            if (!to) {
              if (!canReserve(1)) break;
              if ((await emails(ctx).compareAndSet(id, stored.revision, settle(record, { state: "stopped", reason: "Not sent: no Administrator address for a test order", updatedAt: iso }))).applied) {
                result.skipped++;
              }
              continue;
            }
            if (!canReserve(5, 6)) continue;
          }
          const reserved: EmailRecord = { ...parent, claimedSeq: trackingSeq, claimUntil: new Date(now + CLAIM_WINDOW_MS).toISOString() };
          const reserve = await emails(ctx).compareAndSet(parentId, parentStored.revision, reserved);
          if (!reserve.applied) continue;
          const reservedParent = { value: reserved, revision: reserve.revision };
          trackingClaims++;
          const tries = record.tries + 1;
          const claimed = settle(record, { state: "sent", sentAt: iso, updatedAt: iso, tries, notifiedDigest: trackingHash });
          delete claimed.reason;
          delete claimed.notified;
          const claim = await emails(ctx).compareAndSet(id, stored.revision, claimed);
          if (!claim.applied) {
            await releaseParentClaim(ctx, parentId, trackingSeq, reservedParent, canKeepWorkingParent);
            continue;
          }
          let refusal: unknown = null;
          try {
            await sender!.send({ to: to!, ...message(record, looks!) });
          } catch (error) {
            refusal = error ?? new Error("refused");
          }
          if (!refusal) {
            result.sent++;
            await finalizeParentClaim(ctx, parentId, trackingSeq, trackingHash, reservedParent, canKeepWorkingParent);
            continue;
          }
          const words = refusal instanceof Error ? refusal.message : String(refusal);
          const { sentAt: _sentAt, ...unsent } = claimed;
          const outcome = unknownHandoff(refusal);
          if (!outcome && missingProvider(refusal)) {
            await emails(ctx).compareAndSet(id, claim.revision, record);
            result.reason = "no-sender";
            await ctx.kv.set(NO_SENDER, true);
            await releaseParentClaim(ctx, parentId, trackingSeq, reservedParent, canKeepWorkingParent);
            continue;
          }
          result.failed++;
          if (outcome) {
            ctx.log.warn("An email's handoff to the store's email sender was not confirmed, so it was not tried again", { kind: record.kind, tries });
            await emails(ctx).compareAndSet(id, claim.revision, { ...unsent, state: "unknown", reason: outcome === "timeout" ? UNKNOWN_TIMEOUT : UNKNOWN_DROP });
            await finalizeParentClaim(ctx, parentId, trackingSeq, trackingHash, reservedParent, canKeepWorkingParent);
          } else if (tries > RETRY_MINUTES.length || isPermanentRefusal(words)) {
            ctx.log.warn("A tracking update email was permanently refused or exhausted retries", { kind: record.kind, tries });
            const { notifiedDigest: _d, ...stoppedChild } = unsent;
            await emails(ctx).compareAndSet(id, claim.revision, {
              ...stoppedChild,
              state: "stopped",
              reason: tries > RETRY_MINUTES.length ? "Failed 5 times; not sent" : "Not sent: email sender refused the update",
            });
            await releaseParentClaim(ctx, parentId, trackingSeq, reservedParent, canKeepWorkingParent);
          } else {
            ctx.log.warn("An email could not be handed to the store's email sender; it will be tried again", { kind: record.kind, tries });
            const { notifiedDigest: _d, ...retryChild } = unsent;
            await emails(ctx).compareAndSet(id, claim.revision, {
              ...retryChild, news: record.news, state: "waiting",
              nextTry: new Date(now + RETRY_MINUTES[tries - 1]! * MINUTE).toISOString(),
              reason: "Failed, trying again",
            });
            await releaseParentClaim(ctx, parentId, trackingSeq, reservedParent, canKeepWorkingParent);
          }
          continue;
        }
      }

      let to = record.test ? null : (record.news as { email: string | null }).email;
      if (!reason && record.test) {
        if (owner === undefined) {
          if (!canReserve(1)) break;
          try {
            owner = await ownerAddress(ctx);
          } catch {
            ctx.log.warn("Could not look up Administrator address for a test order; leaving queued");
            continue;
          }
        }
        to = owner;
        if (!to) reason = "Not sent: no Administrator address for a test order";
      }
      if (reason) {
        if (!canReserve(isTracking ? 2 : 1)) break;
        if (isTracking) ctx.log.info("Tracking update skipped", { reason });
        if ((await emails(ctx).compareAndSet(id, stored.revision, settle(record, { state: "skipped", reason, updatedAt: iso }))).applied) result.skipped++;
        continue;
      }
      // Claim + send + status write, with room for a refusal warning or NO_SENDER under the hard cap.
      if (!canReserve(3, 4)) break;
      const tries = record.tries + 1;
      const extra: Partial<EmailRecord> = record.kind === "shipped"
        ? { notifiedDigest: await trackingDigest((record.news as ShippedNews).orderId, normalizePair((record.news as ShippedNews).carrier, (record.news as ShippedNews).tracking)) }
        : {};
      const claimed = settle(record, { state: "sent", sentAt: iso, updatedAt: iso, tries, ...extra });
      delete claimed.reason;
      delete claimed.notified;
      const claim = await emails(ctx).compareAndSet(id, stored.revision, claimed);
      if (!claim.applied) continue;
      let refusal: unknown = null;
      try {
        await sender!.send({ to: to!, ...message(record, looks!) });
      } catch (error) {
        refusal = error ?? new Error("refused");
      }
      if (!refusal) { result.sent++; continue; }
      const words = refusal instanceof Error ? refusal.message : String(refusal);
      // The refusal may hold the shopper's address, so only the email's kind is kept and logged.
      const { sentAt: _sentAt, notifiedDigest: _notifiedDigest, ...unsent } = claimed;
      let change: EmailRecord;
      if (record.kind === "cart" && STOPPED.test(words)) {
        result.skipped++;
        await emails(ctx).compareAndSet(id, claim.revision, { ...unsent, state: "skipped", reason: "Not sent: the shopper stopped cart emails" });
        continue;
      }
      const outcome = unknownHandoff(refusal);
      if (!outcome && missingProvider(refusal)) {
        // No handoff was possible. Restore this claim's original deadline, contents and retry count.
        // Keep checking the rest of the page for expiry and opt-outs, but don't probe the sender again.
        await emails(ctx).compareAndSet(id, claim.revision, record);
        result.reason = "no-sender";
        await ctx.kv.set(NO_SENDER, true);
        continue;
      }
      result.failed++;
      if (BLOCKED.test(words)) change = { ...unsent, state: "blocked", reason: "Not sent: cart emails need an SMTP sender" };
      else if (outcome) {
        ctx.log.warn("An email's handoff to the store's email sender was not confirmed, so it was not tried again", { kind: record.kind, tries });
        change = { ...unsent, state: "unknown", reason: outcome === "timeout" ? UNKNOWN_TIMEOUT : UNKNOWN_DROP };
      } else if (tries > RETRY_MINUTES.length) {
        ctx.log.warn("An email could not be handed to the store's email sender and was given up on", { kind: record.kind, tries });
        change = { ...unsent, state: "failed", reason: "Failed 5 times; not sent" };
      } else {
        ctx.log.warn("An email could not be handed to the store's email sender; it will be tried again", { kind: record.kind, tries });
        change = { ...unsent, news: record.news, state: "waiting", nextTry: new Date(now + RETRY_MINUTES[tries - 1]! * MINUTE).toISOString(), reason: "Failed, trying again" };
      }
      // Only this run's own claim is turned back; a write that loses a race leaves the content dropped.
      await emails(ctx).compareAndSet(id, claim.revision, change);
    }
  }
  const pruneBudget = Math.min(BRIDGE_HARD_CAP - ops, Math.max(BRIDGE_TARGET - ops, PRUNE_RESERVE));
  await prune(ctx, now, pruneBudget);
  return result;
}

/** Drops log lines older than 90 days using reserved cleanup capacity plus any remaining run budget. */
async function prune(ctx: PluginContext, now: number, budget: number): Promise<void> {
  if (budget < 2) return;
  const cutoff = new Date(now - KEEP_MS).toISOString();
  const limit = Math.min(PRUNE_MAX, budget - 1);
  const { items } = await emails(ctx).query({ where: { updatedAt: { lt: cutoff } }, orderBy: { updatedAt: "asc" }, limit });
  for (const { id } of items) await emails(ctx).delete(id);
}

export interface SenderState { noSender: boolean; noAddress: boolean }
export async function senderState(ctx: PluginContext): Promise<SenderState> {
  const [noSender, noAddress] = await Promise.all([ctx.kv.get<unknown>(NO_SENDER), ctx.kv.get<unknown>(NO_ADDRESS)]);
  // Before the first run, the page reads the sender from the page's own context.
  return { noSender: noSender === null ? !ctx.email : noSender === true, noAddress: noAddress === true };
}

/** The newest emails, for the Recent emails list. */
export async function recent(ctx: PluginContext, cursor?: string) {
  const page = await emails(ctx).query({ orderBy: { updatedAt: "desc" }, limit: 20, ...(cursor ? { cursor } : {}) });
  return { items: page.items.map(({ id, data }) => ({ id, record: data as EmailRecord })), cursor: page.hasMore ? page.cursor : undefined };
}
