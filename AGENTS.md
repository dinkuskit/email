# Agent Contract

Public repository for `@dinkuskit/email` — order confirmation, shipping confirmation, and abandoned-cart emails for DinkusKit Commerce stores on EmDash, sent from the store's own email sender. Assume every committed byte is public; never commit site copy, customer data, branding, credentials, or production config.

Org vision, roadmap, and contribution rules: https://github.com/dinkuskit/.github (product decisions live in `dinkuskit/dinkuskit` `.grilltrack/`: `store-email-sender-20261122`, `store-emails-plugin-20261122`, `store-email-styling-20261122`).

## Verify first

Requires Node `>=24.15.0 <25` (`.nvmrc`: `24.22.0`). Run before pushing:

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

`npm test` runs `npm run build` (`emdash-plugin validate && emdash-plugin build && node scripts/check-registry-bundle.mjs`, enforcing the 128 KiB per-file Registry limit and exact capabilities/routes) and `node --test tests/*.test.mjs`.

## Hard boundaries & traps

- **Cross-plugin boundary**: Commerce owns orders, carts, checkout opt-in, stop list, and cart links. Never write them or read Commerce data directly; receive `order.paid`, `order.shipped`, and `cart.left` only via private `courier/inbox` (`src/inbox.ts`, `plugins:manage`), which refuses every signed-in caller. Review emails belong to DinkusKit Reviews, not here.
- **Privacy & retention**: Send shopper addresses only to `ctx.email` (the store's own sender). Keep email payload fields only while pending; once settled, retain only the masked log line (purged after 90 days) and never retain cart or stop links.
- **Cart stop-link guard**: Abandoned-cart emails must include the stop link (`/cart/c/...&stop=1`) in both plain-text and HTML parts; the store template's Cloudflare guard rejects messages without it (`MARKETING_BLOCKED:`).
- **Media, admin & format**: Keep store logos in Media by ID and serve them via the single public `logo` route read from Media on demand; never copy or hardcode images. Admin UI is Block Kit only (no React admin). Emails are inline-style HTML + plain text with no tracking pixels.
- **Registry sandbox**: No `allowedHosts`; exact capabilities are `email:send`, `users:read`, `media:read`, `media:bytes:read`; exact public route is `logo` (`scripts/check-registry-bundle.mjs` fails otherwise). Any product, API, capability, or data-model change requires an approved GrillTrack ledger entry first — never hand-edit `.grilltrack/`.

## Gates

Automated review (`clawsweeper-dispatch.yml` / Spark-2 OpenClaw) is evidence, not merge authority. Never publish to npm or the EmDash Registry, deploy, merge, or modify a live store without explicit owner approval.
