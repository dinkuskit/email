# How Store emails delivers messages

[Configure the store’s sender](https://dinkuskit.com/docs/store-owners/email-sender/)
before connecting [Courier](https://github.com/dinkuskit/courier#add-it-to-a-store).
These details describe the code on this branch. Compare it with the
[version you installed](https://github.com/dinkuskit/email/tags).

## Which events trigger email?

| Commerce event | Delivery |
| --- | --- |
| `order.paid` | The receipt includes line items, options, discounts, shipping, any sales tax, total, delivery address and a link to `/track-order`. |
| `order.shipped` | Marking an order Completed by hand or through Ship can trigger a shipping confirmation. USPS, UPS, FedEx and DHL tracking numbers link to the carrier. |
| `order.tracking_updated` | This branch supports up to three follow-up tracking messages per order when shipping confirmations are enabled. The store must deliver that topic. |
| `cart.left` | Commerce identifies an unpaid, nonempty cart ten hours after the shopper supplied an email address. The store’s cart setting and stop list govern delivery. |

The Store emails page lets administrators switch shipping messages on or off
and choose **Off**, **Shoppers who ticked the box** or **All customers** for
cart reminders. Cart messages include both a return link and a stop link.
Use SMTP for these messages. The Cloudflare sender supports transactional mail.

## Delivery and retries

Every minute the scheduler checks up to ten due messages, oldest first.
It starts only as many as it can hand over and record within the sandbox’s
call limit. The rest stay queued for the next run without using a retry.

The plugin marks a message sent before handing it off, removing the
recipient and links from storage. It restores pending content only after
an explicit refusal. This protects against two runs sending the same email.

| Result | What happens next |
| --- | --- |
| No sender configured | The message waits. No retry is used. |
| Sender refuses or the connection never opens | Retry after 1, 5, 15 and 60 minutes, then stop. |
| Connection opens but the outcome is uncertain | Recent emails shows an unknown result. The sender may have accepted it. No automatic retry. |
| `MARKETING_BLOCKED` | The store rejected the cart message. Check the SMTP sender. No retry. |
| `CART_EMAIL_STOPPED` | Commerce found that the shopper opted out, even if the email was waiting for a retry. No retry. |

Ordinary events over a day late are skipped. Pending messages expire
after three days. Tracking updates have their own [age and ordering rules](../src/emails.ts).
A repeated completion can correct an initial shipping message while it
waits. It cannot recall a message that has already left the store.

## Permissions and privacy

The sandbox allows no external hosts. `email:send` uses the site’s sender.
`users:read` finds the first administrator for TEST orders. `media:read` and
`media:bytes:read` let the owner choose a logo and serve it from Media.

Only pending messages retain delivery content. The log keeps a masked
address, the kind of message and the outcome for 90 days. Each email
includes HTML and plain text, with no tracking pixel.

## Routes

| Route | Caller | Purpose |
| --- | --- | --- |
| `POST admin` | Administrators with `settings:manage` | Configure Store emails and view recent results. |
| `POST courier/inbox` | Store courier only | Receive the four Commerce topics above. Signed-in callers are refused. |
| `GET logo` | Public | Read the selected logo from Media, or return 404 if absent. |

Courier resumes each topic at its own bookmark. It may revisit a shipping
page after a correction arrives during a send. A retry can pick up a
correction once that visit happens. The [event definitions](../src/news.ts)
describe the payloads. Malformed items appear as **Not sent**.
See the [Courier contract](https://github.com/dinkuskit/courier/blob/main/docs/doors.md).

## Release

The [release workflow](../.github/workflows/release.yml) runs on a
`vX.Y.Z` tag matching `package.json`. Retry it on the same tag with **Run workflow**.
It checks and prepares the bundle, signs the build provenance and submits the
listing to the EmDash Registry. The owner has 30 minutes to approve the release
at releases.emdashcms.com. The recorded bundle must match the prepared bundle.

The service accepts public repositories only. See the
[release evidence](proof/registry-release-authority/) for how it verifies the
repository and workflow before writing.

The workflow mirrors the verified tag to npm after the Registry check passes.
