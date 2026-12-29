# DinkusKit Store emails

Send receipts, shipping confirmations and optional cart reminders from
your own EmDash site. Add your logo, button color and footer in the admin.

## Send yourself a sample

1. [Set up a sender](https://dinkuskit.com/docs/store-owners/email-sender/) in **Settings → Email**.
2. Install **DinkusKit Store emails** (`dinkus-email`) from the EmDash Registry.
3. Open **Store emails → Email styling** and choose **Email me a sample order**.
   Check the inbox for the administrator who requested it.

The sample checks the sender and design. Once you connect
[Commerce](https://github.com/dinkuskit/commerce) 0.9.0 or later and run
[Courier](https://github.com/dinkuskit/courier#add-it-to-a-store) every minute,
paid orders trigger receipts automatically. Shipping confirmations start
enabled. Try a TEST order first. Its confirmations go to the store’s first
administrator with a `[Test]` label.

## Choose what shoppers receive

- **Shipping confirmations** can be switched off.
- **Cart reminders** start off. They require SMTP and include a stop link.

Open **Recent emails** for delivery results and masked addresses.
See [delivery, retries and privacy](https://github.com/dinkuskit/email/blob/main/docs/delivery.md) for troubleshooting.

## Install from code

For a code-based install, run `npm install @dinkuskit/email`. The npm and
Registry releases can differ. The linked guides follow current source,
so check your installed version. Add the import and append `email` to the
site’s existing plugin list. Here `siteOptions` stands for your current
EmDash configuration.

```js
import email from "@dinkuskit/email";

emdash({
  ...siteOptions,
  sandboxed: [...(siteOptions.sandboxed ?? []), email],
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
