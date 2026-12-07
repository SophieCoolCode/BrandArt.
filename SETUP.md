# Brand Art · Website and file delivery: setup guide

This folder is the whole brandart.ca website plus the file-delivery system:

- `public/` is the website (the same page you already have).
- `functions/` and `lib/` hold the delivery system. Cloudflare runs them on its servers, so your keys and the Google Drive links are never visible in the page.
- `wrangler.toml` holds the settings.

## How it works

1. **You** open `brandart.ca/admin`, enter the client, the project, the balance due and the Google Drive link, then click **Send to client**.
2. **The client** gets an email that says the project is done and asks them to pay the balance to access the files.
3. **The client** clicks the Pay button, which opens a secure Stripe checkout for the exact amount you entered.
4. **After paying**, the client lands on `brandart.ca/files` and the Drive link appears straight away. They also get an email with an unlock code (for example `BA-7KQM-2XPD`).
5. **Later**, the client can go to `brandart.ca/files`, type the code and open the files again.
6. **You** get an email each time a balance is paid.

If a client pays another way (cash, e-Transfer), click **Mark paid** in the admin page. The client gets the files email and code the same way.

**Clients who paid in full when they ordered** don't owe anything at the end. Tick **Client already paid in full** in the admin form. The client gets a "your project is ready" email with the files link and an unlock code, and no payment request.

**To be told about full payments when clients order**, turn on email notifications for successful payments in Stripe (Settings → Notifications, or your profile's communication preferences). Stripe then emails you each time someone pays on the website.

You'll need about an hour the first time. Do everything in Stripe **test mode** first.

---

## Step 1 · Stripe (payments)

1. Create or log into your account at dashboard.stripe.com.
2. Turn on **Test mode** (top right).
3. Go to **Developers → API keys** and copy the **Secret key**, which starts with `sk_test_`. You'll paste it in step 5.

## Step 2 · Resend (sends the emails)

1. Sign up at resend.com. The free plan covers 3,000 emails a month, with a limit of 100 a day.
2. Go to **Domains → Add domain** and enter `brandart.ca`.
3. Resend shows a few DNS records. Add them where brandart.ca's DNS is managed (Cloudflare, or the company you bought the domain from), then click **Verify**.
4. Go to **API Keys → Create API key** and copy it. It starts with `re_`.

## Step 3 · GitHub (private)

1. On github.com create a **new private repository**, for example `brandart-site`.
2. Upload everything in this folder: `public`, `functions`, `lib`, `wrangler.toml`, `package.json`, `SETUP.md`.

Keep the repository private.

## Step 4 · Cloudflare storage (KV)

1. In the Cloudflare dashboard go to **Storage & Databases → KV → Create**.
2. Name it `brandart-deliveries`.
3. Copy its **ID**, open `wrangler.toml` on GitHub, replace `PASTE_YOUR_KV_NAMESPACE_ID_HERE` with it, and save.

## Step 5 · Cloudflare Pages (the website)

The delivery system only runs if Pages builds the site from GitHub. A drag-and-drop upload won't include it.

1. Go to **Workers & Pages → Create → Pages → Connect to Git** and pick `brandart-site`.
2. Set **Build command** to empty and **Build output directory** to `public`.
3. Once the project exists, go to **Settings → Variables and Secrets** and add these four as type **Secret**:

| Name | Value |
|---|---|
| `ADMIN_PASSWORD` | A long password only you know. You'll use it to open /admin. |
| `STRIPE_SECRET_KEY` | The `sk_test_` key from step 1 |
| `RESEND_API_KEY` | The `re_` key from step 2 |
| `STRIPE_WEBHOOK_SECRET` | Leave it for now and fill it in step 6 |

4. Go to **Custom domains** and add `brandart.ca`. If your current site is in another Pages project, remove the domain from that one first.

## Step 6 · Stripe webhook (the backup)

The webhook tells the site about a payment even if the client closes the browser before coming back.

1. In Stripe go to **Developers → Webhooks → Add endpoint**.
2. Set the URL to `https://brandart.ca/stripe/webhook`.
3. Select the events `checkout.session.completed` and `checkout.session.async_payment_succeeded`.
4. Copy the **Signing secret** (it starts with `whsec_`) into `STRIPE_WEBHOOK_SECRET` in Cloudflare.
5. Go to **Deployments** and click **Retry deployment** so the new secret is picked up.

## Step 7 · Test it

1. Open `https://brandart.ca/admin`. The username can be anything; the password is your `ADMIN_PASSWORD`.
2. Create a project with **your own email** as the client, a small amount (for example $1) and a real Drive link.
3. Open the email and click Pay.
4. Pay with Stripe's test card: `4242 4242 4242 4242`, any future date, any CVC.
5. Check four things:
   - The files page shows the Drive link.
   - You got the code email and the "Paid" notice.
   - The code works on `brandart.ca/files`.
   - The admin page shows the project as **Paid**.
6. Create a second project with your email and tick **Client already paid in full**. Check that you get the files email straight away, with no payment request.

## Step 8 · Go live

1. In Stripe, turn off Test mode and copy the **live** secret key (`sk_live_`).
2. Create the same webhook again in live mode and copy its live signing secret.
3. Replace both secrets in Cloudflare and retry the deployment.

---

## Good to know

- **Google Drive sharing.** Share the delivery folder as "Anyone with the link can view" so it opens for the client. Once someone has the link they could forward it, which is normal for Drive. For high-value files you can instead share the folder with the client's email after they pay.
- **The amount you enter is the final amount charged**, so include HST.
- **Unlock codes can't be guessed.** Each person gets 10 tries per hour, then has to wait.
- **If an email fails**, the admin page has a **Resend email** button. Free Resend accounts can send 100 emails a day.
- **The Stripe receipt** is still sent by Stripe itself if you turn on receipts in Stripe → Settings → Emails.
