import assert from "node:assert/strict";
import test from "node:test";
import type { CartNews, OrderNews, ShippedNews } from "../src/news.js";
import { cartReminder, orderConfirmation, sampleOrder, shippingConfirmation, whiteContrast, type Look } from "../src/render.js";

const TRACK = "https://store.example.test/track-order";
const POISON = `"><img src=x onerror=alert(1)>`;

function look(extra: Partial<Look> = {}): Look {
  const colour = extra.colour ?? "#2f5d3a";
  return {
    logo: null,
    colour,
    footer: "Questions? Reply to this email.",
    store: "Camp Store",
    logoUrl: null,
    trackOrder: TRACK,
    contrast: whiteContrast(colour),
    ...extra,
  };
}

function usd(minor: string): OrderNews["total"] {
  return { currency: "USD", minor };
}

function order(extra: Partial<OrderNews> = {}): OrderNews {
  return {
    orderId: "order-1",
    number: 1043,
    test: false,
    email: "jamie@example.test",
    name: "Jamie Rivera",
    shipTo: { name: "Jamie Rivera", line1: "12 Pine Street", city: "Asheville", region: "NC", postalCode: "28801", country: "US" },
    lines: [{ name: "Pine Trail Tee", options: "Size: M", quantity: 2, unitPrice: usd("2400") }],
    moreLines: 0,
    subtotal: usd("4800"),
    discount: null,
    shipping: usd("600"),
    tax: null,
    total: usd("5400"),
    ...extra,
  };
}

function shipment(extra: Partial<ShippedNews> = {}): ShippedNews {
  return {
    orderId: "order-1",
    number: 1043,
    test: false,
    email: "kim@example.test",
    name: "Kim Lee",
    carrier: "USPS",
    tracking: "9400 1000 0000 0000 0000 00",
    lines: [{ name: "Pine Trail Tee", options: "" }],
    moreLines: 0,
    ...extra,
  };
}

function cart(extra: Partial<CartNews> = {}): CartNews {
  const link = "https://store.example.test/cart/c/cap?key=secret";
  return {
    email: "taylor@example.test",
    ticked: true,
    link,
    stopLink: `${link}&stop=1`,
    lines: [{ name: "Enamel Mug", options: "", quantity: 1 }],
    moreLines: 0,
    ...extra,
  };
}

function hrefs(html: string): string[] {
  const found: string[] = [];
  for (const match of html.matchAll(/href="([^"]*)"/g)) {
    const raw = match[1];
    if (raw === undefined) continue;
    found.push(raw.replace(/&#(\d+);/g, (_mark, code: string) => String.fromCharCode(Number(code))));
  }
  return found;
}

function parts(message: { text: string; html: string }): string {
  return `${message.text}\n${message.html}`;
}

test("an order confirmation and a later one each keep their own words", () => {
  const first = orderConfirmation(look(), order({ lines: [{ name: "SECRET-ONE", options: "", quantity: 1, unitPrice: usd("100") }] }));
  const second = orderConfirmation(look(), order({ number: 1044, lines: [{ name: "SECRET-TWO", options: "", quantity: 1, unitPrice: usd("200") }] }));
  assert.equal(first.text.includes("SECRET-TWO"), false);
  assert.equal(second.text.includes("SECRET-ONE"), false);
  assert.match(first.text, /SECRET-ONE/);
  assert.match(second.html, /SECRET-TWO/);
  assert.equal(first.subject, "Order #1043 confirmed");
  assert.equal(second.subject, "Order #1044 confirmed");
});

test("order and shipping mail stay transactional: plain text mirrors the links, and there is no unsubscribe header", () => {
  const paid = orderConfirmation(look(), order());
  const shipped = shippingConfirmation(look(), shipment());
  const sample = sampleOrder(look());
  for (const message of [paid, shipped, sample]) {
    assert.equal(message.text.length > 0, true);
    assert.match(message.html, /<!doctype html>/);
    assert.doesNotMatch(message.text, /<!doctype|<table|<a |&#60;/);
    assert.doesNotMatch(message.subject, /[\r\n]/);
    assert.doesNotMatch(parts(message), /List-Unsubscribe|stop=1|unsubscribe/i);
    assert.equal(Object.hasOwn(message, "headers"), false);
    for (const href of hrefs(message.html)) {
      assert.equal(href.startsWith("https://"), true, href);
      assert.equal(message.text.includes(href), true, href);
    }
  }
  assert.match(paid.text, /View your order: https:\/\/store\.example\.test\/track-order/);
  assert.match(shipped.text, /Track your package: https:\/\/tools\.usps\.com\/go\/TrackConfirmAction\?tLabels=9400100000000000000000/);
  assert.equal(sample.subject, "[Sample] Order #1001 confirmed");
});

test("hostile order text cannot break out of the HTML, and the plain-text copy keeps the characters", () => {
  const message = orderConfirmation(look({
    store: "Camp\r\nBcc: evil@example.test",
    footer: "Hi\r\nBcc: evil@example.test",
    trackOrder: "javascript:alert(1)",
    logoUrl: "data:text/html,<script>alert(1)</script>",
  }), order({
    lines: [{ name: POISON, options: `'</script>`, quantity: 1, unitPrice: usd("100") }],
    shipTo: { name: `A"<script>`, line1: `12 Pine & "Oak"`, city: "Asheville", region: "NC", postalCode: "28801", country: "US" },
  }));
  assert.equal(message.subject, "Order #1043 confirmed");
  assert.doesNotMatch(message.subject, /[\r\n]|Bcc:/);
  assert.doesNotMatch(message.html, /<script|<img|javascript:|data:text/i);
  assert.doesNotMatch(message.text, /javascript:|data:text|\r/);
  assert.match(message.html, /&#60;img src=x onerror=alert\(1\)&#62;/);
  assert.match(message.text, /<img src=x onerror=alert\(1\)>/);
  assert.match(message.text, /12 Pine & "Oak"/);
  assert.equal(message.text.includes("&#38;"), false);
});

test("a shipping notice escapes the carrier and tracking number and drops a javascript order link", () => {
  const message = shippingConfirmation(look({ trackOrder: "javascript:alert(1)" }), shipment({
    carrier: `USPS <script>`,
    tracking: `9400 <script>`,
    lines: [{ name: POISON, options: "" }],
  }));
  const local = shippingConfirmation(look({ trackOrder: "javascript:alert(1)" }), shipment({ carrier: "Local courier", tracking: null }));
  assert.equal(message.subject, "Order #1043 is on its way");
  assert.doesNotMatch(message.subject, /[\r\n]/);
  assert.doesNotMatch(message.html, /<script|<img |javascript:/i);
  assert.match(message.text, /Carrier: USPS <script>/);
  assert.match(message.text, /Tracking number: 9400 <script>/);
  assert.match(message.text, /Track your package: https:\/\/tools\.usps\.com\/go\/TrackConfirmAction\?tLabels=9400%3Cscript%3E/);
  assert.match(message.text, /<img src=x onerror=alert\(1\)>/);
  assert.equal(message.text.includes("javascript:"), false);
  assert.equal(local.text.includes("javascript:"), false);
  assert.equal(local.html.includes("javascript:"), false);
  assert.doesNotMatch(parts(message), /List-Unsubscribe|unsubscribe/i);
});

test("the cart reminder puts its stop link in both parts and keeps the subject on one line", () => {
  const message = cartReminder(look({ store: "Camp\r\nBcc: evil@example.test" }), cart());
  const stop = "https://store.example.test/cart/c/cap?key=secret&stop=1";
  assert.equal(message.subject, "You left something in your cart at Camp Bcc: evil@example.test");
  assert.doesNotMatch(message.subject, /[\r\n]/);
  assert.equal(message.text.includes(stop), true);
  assert.equal(hrefs(message.html).includes(stop), true);
  assert.doesNotMatch(message.text, /<!doctype|<a /);
  assert.equal(Object.hasOwn(message, "headers"), false);
  for (const href of hrefs(message.html)) assert.equal(message.text.includes(href), true, href);
});

test("a cart link that is not http(s) is left out of both parts", () => {
  const message = cartReminder(look({ store: `</title><script>alert(1)</script>` }), cart({
    link: "javascript:alert(1)",
    stopLink: "javascript:alert(1)&stop=1",
    lines: [{ name: POISON, options: "" }],
  }));
  assert.doesNotMatch(message.subject, /[\r\n]/);
  assert.doesNotMatch(message.html, /<script|javascript:|<img /i);
  assert.match(message.html, /&#60;\/title&#62;&#60;script&#62;/);
  assert.match(message.text, /<img src=x onerror=alert\(1\)>/);
  assert.match(message.text, /<\/title><script>alert\(1\)<\/script>/);
});

test("cart links accepted by cartNews with spaces or userinfo keep both the return and mandatory stop links", () => {
  for (const [link, encodedLink] of [
    ["https://store.example.test/cart/c/cap1?key=secret1&note=gift wrap", "https://store.example.test/cart/c/cap1?key=secret1&note=gift%20wrap"],
    ["https://guest@store.example.test/cart/c/cap1?key=secret1", "https://guest@store.example.test/cart/c/cap1?key=secret1"],
  ] as const) {
    const stopLink = `${link}&stop=1`;
    const encodedStop = `${encodedLink}&stop=1`;
    const message = cartReminder(look(), cart({ link, stopLink }));
    assert.equal(message.text.includes(encodedLink), true, link);
    assert.equal(message.text.includes(encodedStop), true, link);
    assert.equal(hrefs(message.html).includes(encodedLink), true, link);
    assert.equal(hrefs(message.html).includes(encodedStop), true, link);
  }
});
