# DinkusKit Store emails

Send receipts, shipping confirmations and optional cart reminders from
your own EmDash site. Add your logo, button color and footer in the admin.

## Send yourself a sample

1. [Set up a sender](https://dinkuskit.com/docs/store-owners/email-sender/) in **Settings → Email**.
2. Install **DinkusKit Store emails** (`dinkus-email`) from the EmDash Registry.
3. Open **Store emails → Email styling** and choose **Email me a sample order**.
   Check the inbox for the administrator who requested it.

The sample checks the sender and design. To receive real order events,
connect [Commerce](https://github.com/dinkuskit/commerce) 0.9.0 or later
and run [Courier](https://github.com/dinkuskit/courier#add-it-to-a-store)
once a minute. Use a TEST order to check that connection. TEST confirmations
go to the store’s first administrator and carry a `[Test]` label.

## Choose what shoppers receive

- **Receipts** go out automatically for paid orders.
- **Shipping confirmations** start enabled. You can switch them off.
- **Cart reminders** start off. They require SMTP and include a stop link.

Open **Recent emails** for delivery results and masked addresses.
See [delivery, retries and privacy](https://github.com/dinkuskit/email/blob/main/docs/delivery.md) for troubleshooting.

## Install from code

If you manage plugins in your site configuration, use `npm install @dinkuskit/email`
instead of the Registry installation. Add the default export to your existing
sandboxed plugins and keep the other entries.

```js
import email from "@dinkuskit/email";

emdash({
  // Keep your existing site configuration and plugins.
  sandboxed: [email],
});
```

## Develop

Use the Node version in [`.nvmrc`](https://github.com/dinkuskit/email/blob/main/.nvmrc).

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

[Plugin routes](https://github.com/dinkuskit/email/blob/main/docs/delivery.md#routes) · [Release process](https://github.com/dinkuskit/email/blob/main/docs/delivery.md#release) · [DinkusKit](https://github.com/dinkuskit)
