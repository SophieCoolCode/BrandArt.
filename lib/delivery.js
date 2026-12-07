// Brand Art · file delivery
// Cloudflare Pages Functions: admin page, balance payment (Stripe Checkout), file unlock, Stripe webhook, emails (Resend).
//
// Routes (wired by the small files in /functions):
//   GET  /admin                     private admin page (password)
//   GET  /admin/api/deliveries      list projects
//   POST /admin/api/deliveries      create a project and send the "project done" email
//   POST /admin/api/deliveries/:id/resend     resend the right email (pay or files)
//   POST /admin/api/deliveries/:id/mark-paid  mark paid by another method and send the files
//   GET  /pay/:id                   opens a fresh Stripe Checkout for the balance
//   GET  /files                     after payment (session_id) or the unlock box (?d=:id)
//   POST /api/unlock                checks an unlock code
//   POST /stripe/webhook            Stripe "checkout.session.completed" (backup)
//
// Secrets (Cloudflare Pages > Settings > Variables and Secrets, type Secret): ADMIN_PASSWORD, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, RESEND_API_KEY
// Plain variables (same place, or wrangler.toml): SITE_URL, FROM_EMAIL, ADMIN_EMAIL, CURRENCY
// KV namespace binding: DELIVERIES

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
const MAX_UNLOCK_TRIES = 10; // per IP per hour

export async function handle(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (err) {
      console.error(err && err.stack || err);
      return html(page("Something went wrong", `<h1>Something went wrong</h1><p>Please try again in a minute, or email ${esc(env.FROM_EMAIL || "hello@brandart.ca")}.</p>`), 500);
    }
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const m = request.method;

  if (path === "/admin" || path.startsWith("/admin/")) {
    if (!(await isAdmin(request, env))) {
      return new Response("Login required", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Brand Art admin", charset="UTF-8"' } });
    }
    if (path === "/admin" && m === "GET") return html(adminPage());
    if (path === "/admin/api/deliveries" && m === "GET") return json(await listDeliveries(env));
    if (path === "/admin/api/deliveries" && m === "POST") return createDelivery(request, env);
    const act = path.match(/^\/admin\/api\/deliveries\/([a-z0-9]+)\/(resend|mark-paid)$/);
    if (act && m === "POST") return act[2] === "resend" ? resend(env, act[1]) : markPaid(env, act[1], "manual");
    return json({ error: "Not found" }, 404);
  }

  const pay = path.match(/^\/pay\/([a-z0-9]+)$/);
  if (pay && m === "GET") return payRedirect(env, pay[1]);
  if (path === "/files" && m === "GET") return filesPage(env, url);
  if (path === "/api/unlock" && m === "POST") return unlock(request, env);
  if (path === "/stripe/webhook" && m === "POST") return webhook(request, env);

  return html(page("Not found", `<h1>Page not found</h1><p><a href="${esc(env.SITE_URL)}">Back to Brand Art</a></p>`), 404);
}

/* ---------------- storage ---------------- */

const getD = async (env, id) => JSON.parse((await env.DELIVERIES.get("delivery:" + id)) || "null");
const putD = (env, d) => env.DELIVERIES.put("delivery:" + d.id, JSON.stringify(d));

async function listDeliveries(env) {
  const out = [];
  let cursor;
  do {
    const r = await env.DELIVERIES.list({ prefix: "delivery:", cursor });
    for (const k of r.keys) { const d = await getD(env, k.name.slice(9)); if (d) out.push(publicD(env, d)); }
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const publicD = (env, d) => ({ ...d, payLink: `${env.SITE_URL}/pay/${d.id}` });

/* ---------------- admin ---------------- */

async function isAdmin(request, env) {
  const h = request.headers.get("Authorization") || "";
  if (!h.startsWith("Basic ") || !env.ADMIN_PASSWORD) return false;
  let decoded = "";
  try { decoded = atob(h.slice(6)); } catch { return false; }
  const pass = decoded.slice(decoded.indexOf(":") + 1);
  return safeEqual(pass, env.ADMIN_PASSWORD);
}

async function createDelivery(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
  const clientName = clean(body.clientName, 80);
  const email = clean(body.email, 120).toLowerCase();
  const project = clean(body.project, 120);
  const driveLink = clean(body.driveLink, 500);
  const alreadyPaid = body.alreadyPaid === true;
  const amount = alreadyPaid ? 0 : Math.round(Number(String(body.amount).replace(/[^0-9.]/g, "")) * 100);
  const errors = [];
  if (!clientName) errors.push("Client name is required.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push("Client email is not valid.");
  if (!project) errors.push("Project name is required.");
  if (!alreadyPaid && (!Number.isFinite(amount) || amount < 100)) errors.push("Amount must be at least $1.00.");
  if (!isDriveLink(driveLink)) errors.push("Files link must be a Google Drive link (https://drive.google.com/... or https://docs.google.com/...).");
  if (errors.length) return json({ error: errors.join(" ") }, 400);

  const d = {
    id: randomId(), clientName, email, project, amount, currency: (env.CURRENCY || "cad").toLowerCase(),
    driveLink, status: "awaiting_payment", createdAt: new Date().toISOString(), paidAt: null, code: null,
    sessionId: null, emails: []
  };
  await putD(env, d);
  if (alreadyPaid) {
    d.status = "paid"; d.paidAt = d.createdAt; d.paidVia = "paid in full upfront";
    d.code = await newCode(env, d.id);
    const sentFiles = await sendFilesEmail(env, d, true);
    d.emails.push({ type: "files_sent_paid_upfront", at: new Date().toISOString(), ok: sentFiles });
    await putD(env, d);
    return json({ ok: true, delivery: publicD(env, d), emailSent: sentFiles });
  }
  const sent = await sendDoneEmail(env, d);
  d.emails.push({ type: "project_done", at: new Date().toISOString(), ok: sent });
  await putD(env, d);
  return json({ ok: true, delivery: publicD(env, d), emailSent: sent });
}

async function resend(env, id) {
  const d = await getD(env, id);
  if (!d) return json({ error: "Project not found." }, 404);
  const ok = d.status === "paid" ? await sendFilesEmail(env, d) : await sendDoneEmail(env, d);
  d.emails.push({ type: d.status === "paid" ? "files_resent" : "project_done_resent", at: new Date().toISOString(), ok });
  await putD(env, d);
  return json({ ok, delivery: publicD(env, d) });
}

/* ---------------- payment ---------------- */

async function payRedirect(env, id) {
  const d = await getD(env, id);
  if (!d) return html(page("Link not valid", `<h1>This payment link isn't valid</h1><p>Please contact us at ${esc(env.FROM_EMAIL)}.</p>`), 404);
  if (d.status === "paid") return Response.redirect(`${env.SITE_URL}/files?d=${d.id}`, 303);
  const session = await stripe(env, "POST", "/v1/checkout/sessions", {
    mode: "payment",
    customer_email: d.email,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": d.currency,
    "line_items[0][price_data][unit_amount]": String(d.amount),
    "line_items[0][price_data][product_data][name]": `${d.project} · final balance`,
    "metadata[delivery_id]": d.id,
    "payment_intent_data[metadata][delivery_id]": d.id,
    success_url: `${env.SITE_URL}/files?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${env.SITE_URL}/files?d=${d.id}`
  });
  d.sessionId = session.id;
  await putD(env, d);
  return Response.redirect(session.url, 303);
}

async function markPaid(env, id, via, sessionId) {
  const d = await getD(env, id);
  if (!d) return json({ error: "Project not found." }, 404);
  if (d.status !== "paid") {
    d.status = "paid";
    d.paidAt = new Date().toISOString();
    d.paidVia = via;
    if (sessionId) d.sessionId = sessionId;
    d.code = await newCode(env, d.id);
    await putD(env, d);
    const ok = await sendFilesEmail(env, d);
    const okAdmin = await sendAdminPaidEmail(env, d);
    d.emails.push({ type: "files_unlocked", at: new Date().toISOString(), ok }, { type: "admin_notice", at: new Date().toISOString(), ok: okAdmin });
    await putD(env, d);
  }
  return json({ ok: true, delivery: publicD(env, d) });
}

async function newCode(env, id) {
  for (let i = 0; i < 5; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const chars = [...bytes].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
    const code = `BA-${chars.slice(0, 4)}-${chars.slice(4)}`;
    if (!(await env.DELIVERIES.get("code:" + code))) { await env.DELIVERIES.put("code:" + code, id); return code; }
  }
  throw new Error("Could not create a unique code");
}

/* ---------------- files page and unlock ---------------- */

async function filesPage(env, url) {
  const sessionId = url.searchParams.get("session_id");
  if (sessionId) {
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return html(unlockPage(env, null, "That payment reference isn't valid."), 400);
    const s = await stripe(env, "GET", "/v1/checkout/sessions/" + encodeURIComponent(sessionId));
    const id = s.metadata && s.metadata.delivery_id;
    if (s.payment_status === "paid" && id) {
      await markPaid(env, id, "stripe", s.id);
      const d = await getD(env, id);
      if (d) return html(unlockedPage(env, d));
    }
    return html(unlockPage(env, null, "We couldn't confirm this payment yet. If you just paid, wait a minute and enter the unlock code from your email."));
  }
  const id = url.searchParams.get("d");
  const d = id && /^[a-z0-9]+$/.test(id) ? await getD(env, id) : null;
  return html(unlockPage(env, d));
}

async function unlock(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const rlKey = `rl:${ip}:${new Date().toISOString().slice(0, 13)}`;
  const tries = Number((await env.DELIVERIES.get(rlKey)) || 0);
  if (tries >= MAX_UNLOCK_TRIES) return json({ error: "Too many attempts. Please try again in an hour or contact us." }, 429);
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
  const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const formatted = code.length === 10 && code.startsWith("BA") ? `BA-${code.slice(2, 6)}-${code.slice(6)}` : "";
  const id = formatted ? await env.DELIVERIES.get("code:" + formatted) : null;
  const d = id ? await getD(env, id) : null;
  if (!d || d.status !== "paid") {
    await env.DELIVERIES.put(rlKey, String(tries + 1), { expirationTtl: 3700 });
    return json({ error: "That code doesn't match a paid project. Check the email we sent you after payment." }, 404);
  }
  return json({ ok: true, project: d.project, driveLink: d.driveLink });
}

/* ---------------- Stripe ---------------- */

async function stripe(env, method, path, params) {
  const init = { method, headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } };
  if (params) {
    init.body = new URLSearchParams(params).toString();
    init.headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const r = await fetch("https://api.stripe.com" + path, init);
  const data = await r.json();
  if (!r.ok) throw new Error("Stripe error: " + (data.error && data.error.message || r.status));
  return data;
}

async function webhook(request, env) {
  const payload = await request.text();
  const sig = request.headers.get("Stripe-Signature") || "";
  if (!(await verifyStripeSignature(payload, sig, env.STRIPE_WEBHOOK_SECRET))) return new Response("Bad signature", { status: 400 });
  const event = JSON.parse(payload);
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const s = event.data.object;
    const id = s.metadata && s.metadata.delivery_id;
    if (id && s.payment_status === "paid") await markPaid(env, id, "stripe", s.id);
  }
  return json({ received: true });
}

async function verifyStripeSignature(payload, header, secret) {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(header.split(",").map(p => p.split("=")).filter(p => p.length === 2).map(([k, v]) => [k.trim(), v.trim()]));
  const all = header.split(",").filter(p => p.trim().startsWith("v1=")).map(p => p.trim().slice(3));
  const t = Number(parts.t);
  if (!t || !all.length || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  const expected = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, "0")).join("");
  return all.some(v => safeEqual(v, expected));
}

/* ---------------- email (Resend) ---------------- */

async function sendEmail(env, to, subject, bodyHtml) {
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: `Brand Art <${env.FROM_EMAIL}>`, to: [to], reply_to: env.ADMIN_EMAIL || env.FROM_EMAIL, subject, html: emailLayout(bodyHtml) })
    });
    if (!r.ok) console.error("Resend error", r.status, await r.text());
    return r.ok;
  } catch (e) { console.error("Resend failed", e); return false; }
}

const money = (cents, cur) => new Intl.NumberFormat("en-CA", { style: "currency", currency: (cur || "cad").toUpperCase() }).format(cents / 100);

function sendDoneEmail(env, d) {
  const link = `${env.SITE_URL}/pay/${d.id}`;
  return sendEmail(env, d.email, `Your ${d.project} project is ready`, `
    <p>Hi ${esc(d.clientName)},</p>
    <p>Good news: your <b>${esc(d.project)}</b> project is done, and your final files are ready.</p>
    <p>To access them, please pay the remaining balance of <b>${money(d.amount, d.currency)}</b>. As soon as the payment goes through, your files unlock automatically and we email you an unlock code to keep.</p>
    ${button(link, `Pay ${money(d.amount, d.currency)} and get my files`)}
    <p style="color:#5B5557;font-size:14px">Payments are processed securely by Stripe. Questions? Just reply to this email.</p>`);
}

function sendFilesEmail(env, d, upfront) {
  const link = `${env.SITE_URL}/files?d=${d.id}`;
  const intro = upfront || d.paidVia === "paid in full upfront"
    ? `Good news: your <b>${esc(d.project)}</b> project is done. You've already paid in full, so your files are ready for you now.`
    : `Thank you, your payment is confirmed. Your <b>${esc(d.project)}</b> files are unlocked.`;
  return sendEmail(env, d.email, upfront ? `Your ${d.project} project is ready` : `Your ${d.project} files are unlocked`, `
    <p>Hi ${esc(d.clientName)},</p>
    <p>${intro}</p>
    <p>Your unlock code:</p>
    <p style="font-size:26px;font-weight:600;letter-spacing:2px;margin:8px 0 18px">${esc(d.code)}</p>
    ${button(link, "Open my files")}
    <p style="color:#5B5557;font-size:14px">Keep this email. You can come back any time, enter the code and open your files again.</p>`);
}

function sendAdminPaidEmail(env, d) {
  if (!env.ADMIN_EMAIL) return Promise.resolve(true);
  return sendEmail(env, env.ADMIN_EMAIL, `Paid: ${d.project} (${d.clientName})`, `
    <p><b>${esc(d.clientName)}</b> (${esc(d.email)}) paid the balance of <b>${money(d.amount, d.currency)}</b> for <b>${esc(d.project)}</b>.</p>
    <p>Unlock code sent: ${esc(d.code)} · Paid via: ${esc(d.paidVia || "stripe")}</p>
    ${button(`${env.SITE_URL}/admin`, "Open admin")}`);
}

const button = (href, label) => `<p style="margin:22px 0"><a href="${esc(href)}" style="display:inline-block;background:#B8385F;color:#ffffff;text-decoration:none;font-weight:600;padding:14px 24px;border-radius:999px">${esc(label)}</a></p>`;

function emailLayout(inner) {
  return `<!doctype html><html><body style="margin:0;background:#f4f1f2;font-family:Poppins,Arial,sans-serif;color:#121212">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
  <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden">
  <tr><td style="background:#121212;padding:20px 28px;color:#ffffff;font-size:20px;font-weight:600">Brand <span style="color:#D9577A">Art</span></td></tr>
  <tr><td style="padding:28px;font-size:16px;line-height:1.6">${inner}</td></tr>
  <tr><td style="background:#121212;padding:16px 28px;color:#cfc9cb;font-size:13px">Brand Art · Ottawa · brandart.ca</td></tr>
  </table></td></tr></table></body></html>`;
}

/* ---------------- pages ---------------- */

const ICON = `<svg viewBox="123 38 34 34" width="30" height="30" aria-hidden="true"><path d="M138.6 38 L123 72 L131.5 72 L135 63.5 L138.6 63.5 Z" fill="#fff"/><path d="M141.4 38 L157 72 L148.5 72 L145 63.5 L141.4 63.5 Z" fill="#D9577A"/></svg>`;

function page(title, inner, script = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} · Brand Art</title>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;font:16px/1.6 Poppins,system-ui,sans-serif;color:#121212;background:#fff;min-height:100vh;display:flex;flex-direction:column}
.top,.foot{background:#121212;color:#fff}.top div,.foot div{max-width:980px;margin:0 auto;padding:16px 20px;display:flex;align-items:center;gap:10px}
.top a{color:#fff;text-decoration:none;font-size:20px;font-weight:500;display:flex;gap:10px;align-items:center}.top b{color:#D9577A;font-weight:500}
.foot div{font-size:14px;color:#cfc9cb}
main{flex:1;max-width:980px;width:100%;margin:0 auto;padding:48px 20px;position:relative}
h1{font-size:clamp(28px,5vw,42px);line-height:1.1;margin:0 0 12px}h2{font-size:22px;margin:0 0 10px}
p{color:#5B5557;margin:0 0 14px}.box{border:1.5px solid #ECE6E8;border-radius:20px;padding:26px;margin-top:24px;background:#fff}
label{display:block;font-size:14px;font-weight:500;margin:0 0 6px}
input,textarea{width:100%;min-height:48px;padding:10px 14px;border-radius:12px;border:1.5px solid #d9d0d3;font:16px Poppins,sans-serif}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 24px;border-radius:999px;border:0;background:#B8385F;color:#fff;font:600 15px Poppins,sans-serif;text-decoration:none;cursor:pointer}
.btn.line{background:#fff;color:#121212;border:2px solid #121212}
.err{color:#A3203F;font-size:14px;min-height:20px;margin-top:6px}.ok{color:#1B6B45}
.code{font-size:26px;font-weight:600;letter-spacing:2px}
.row{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end}.row>div{flex:1 1 220px}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:10px 8px;border-bottom:1px solid #ECE6E8;vertical-align:top}
.tag{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:600}.paid{background:#E3F3EA;color:#1B6B45}.wait{background:#FBEFF3;color:#B8385F}
.small{font-size:13px;color:#5B5557}button.mini{min-height:36px;padding:0 12px;border-radius:999px;border:1.5px solid #121212;background:#fff;font:500 13px Poppins,sans-serif;cursor:pointer;margin:2px}
.wm{position:fixed;right:-80px;bottom:-60px;width:420px;opacity:.05;z-index:-1;pointer-events:none}
:focus-visible{outline:3px solid #D9577A;outline-offset:2px}
</style></head><body>
<header class="top"><div><a href="https://brandart.ca">${ICON}<span>Brand <b>Art</b></span></a></div></header>
<svg class="wm" viewBox="123 38 34 34" aria-hidden="true"><path d="M138.6 38 L123 72 L131.5 72 L135 63.5 L138.6 63.5 Z" fill="#121212"/><path d="M141.4 38 L157 72 L148.5 72 L145 63.5 L141.4 63.5 Z" fill="#D9577A"/></svg>
<main>${inner}</main>
<footer class="foot"><div>Brand Art · Ottawa · hello@brandart.ca</div></footer>
${script ? `<script>${script}</script>` : ""}</body></html>`;
}

function unlockedPage(env, d) {
  return page("Your files", `
  <h1>Your files are unlocked</h1>
  <p>Thank you, ${esc(d.clientName)}. Your payment for <b>${esc(d.project)}</b> is confirmed.</p>
  <div class="box">
    <h2>Your unlock code</h2>
    <p class="code">${esc(d.code)}</p>
    <p>We've also emailed it to you. Use it to open your files again later.</p>
    <a class="btn" href="${esc(d.driveLink)}" target="_blank" rel="noopener">Open my files on Google Drive</a>
  </div>`);
}

function unlockPage(env, d, message) {
  const intro = d && d.status !== "paid"
    ? `<h1>Your ${esc(d.project)} project is ready</h1><p>Pay the balance of <b>${money(d.amount, d.currency)}</b> to unlock your files.</p><p><a class="btn" href="/pay/${d.id}">Pay ${money(d.amount, d.currency)}</a></p><p class="small">Already paid? Enter the unlock code from your email below.</p>`
    : `<h1>Open your files</h1><p>Enter the unlock code we emailed you after your payment.</p>`;
  return page("Open your files", `${intro}
  ${message ? `<p class="err">${esc(message)}</p>` : ""}
  <form class="box" id="f" novalidate>
    <div class="row"><div><label for="code">Unlock code</label><input id="code" autocomplete="off" placeholder="BA-XXXX-XXXX" spellcheck="false"></div>
    <button class="btn" type="submit">Unlock my files</button></div>
    <div class="err" id="e" role="alert"></div>
    <div id="out" aria-live="polite"></div>
  </form>`, `
  document.getElementById("f").addEventListener("submit", async e => {
    e.preventDefault();
    const code = document.getElementById("code").value.trim(), err = document.getElementById("e"), out = document.getElementById("out");
    err.textContent = ""; out.innerHTML = "";
    if (!code) { err.textContent = "Enter your unlock code."; return; }
    const r = await fetch("/api/unlock", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({code})});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { err.textContent = j.error || "That code didn't work."; return; }
    const p = document.createElement("p"); p.className = "ok"; p.textContent = "Unlocked: " + j.project;
    const a = document.createElement("a"); a.className = "btn"; a.href = j.driveLink; a.target = "_blank"; a.rel = "noopener"; a.textContent = "Open my files on Google Drive";
    out.append(p, a);
  });`);
}

function adminPage() {
  return page("Admin", `
  <h1>Project delivery</h1>
  <p>When a project is done: upload the final files to Google Drive, share the folder as "Anyone with the link can view", then fill this in. The client gets an email asking for the balance, and the files unlock as soon as they pay.</p>
  <form class="box" id="new" novalidate>
    <h2>Mark a project as done</h2>
    <div class="row"><div><label for="clientName">Client name</label><input id="clientName"></div><div><label for="email">Client email</label><input id="email" type="email"></div></div>
    <div class="row" style="margin-top:12px"><div><label for="project">Project name</label><input id="project" placeholder="Brand Identity · Glebe Meat Market"></div><div><label for="amount">Balance due (CAD, tax included)</label><input id="amount" inputmode="decimal" placeholder="745.00"></div></div>
    <label style="display:flex;gap:10px;align-items:center;margin-top:14px;font-weight:500;cursor:pointer"><input id="alreadyPaid" type="checkbox" style="width:20px;min-height:20px;height:20px;accent-color:#B8385F"> Client already paid in full: send the files now, no payment needed</label>
    <div style="margin-top:12px"><label for="driveLink">Google Drive link to the final files</label><input id="driveLink" placeholder="https://drive.google.com/drive/folders/..."></div>
    <p style="margin-top:16px"><button class="btn" type="submit">Send to client</button></p>
    <div class="err" id="e" role="alert"></div><div id="ok" class="ok" aria-live="polite"></div>
  </form>
  <div class="box"><h2>Projects</h2><div id="list"><p class="small">Loading…</p></div></div>`, `
  const $ = id => document.getElementById(id);
  const fmt = c => (c/100).toLocaleString("en-CA",{style:"currency",currency:"CAD"});
  const t = s => { const d = document.createElement("span"); d.textContent = s == null ? "" : s; return d.innerHTML; };
  async function load(){
    const r = await fetch("/admin/api/deliveries"); const rows = await r.json();
    if (!rows.length) { $("list").innerHTML = '<p class="small">No projects yet.</p>'; return; }
    $("list").innerHTML = '<table><tr><th>Client</th><th>Project</th><th>Balance</th><th>Status</th><th></th></tr>' + rows.map(d =>
      '<tr><td>' + t(d.clientName) + '<br><span class="small">' + t(d.email) + '</span></td><td>' + t(d.project) + '</td><td>' + fmt(d.amount) + '</td><td>' +
      (d.status === "paid" ? '<span class="tag paid">Paid</span><br><span class="small">Code ' + t(d.code) + '</span>' : '<span class="tag wait">Awaiting payment</span>') +
      '</td><td><button class="mini" data-act="resend" data-id="' + t(d.id) + '">Resend email</button>' +
      (d.status === "paid" ? '' : '<button class="mini" data-act="mark-paid" data-id="' + t(d.id) + '">Mark paid</button><button class="mini" data-copy="' + t(d.payLink) + '">Copy pay link</button>') +
      '</td></tr>').join("") + '</table>';
  }
  $("list").addEventListener("click", async e => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.copy) { try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = "Copied"; } catch { b.textContent = b.dataset.copy; } return; }
    if (b.dataset.act === "mark-paid" && !window.confirm("Mark this project as paid and send the files to the client now?")) return;
    b.disabled = true;
    const r = await fetch("/admin/api/deliveries/" + b.dataset.id + "/" + b.dataset.act, {method:"POST"});
    const j = await r.json().catch(() => ({}));
    b.textContent = r.ok && j.ok ? "Done" : "Failed"; load();
  });
  $("new").addEventListener("submit", async e => {
    e.preventDefault(); $("e").textContent = ""; $("ok").textContent = "";
    const body = {}; ["clientName","email","project","amount","driveLink"].forEach(k => body[k] = $(k).value.trim()); body.alreadyPaid = $("alreadyPaid").checked;
    const r = await fetch("/admin/api/deliveries", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(body)});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { $("e").textContent = j.error || "Something went wrong."; return; }
    $("ok").textContent = j.emailSent ? (body.alreadyPaid ? "Files sent to " : "Payment request sent to ") + body.email + "." : "Project saved, but the email failed. Use Resend email below.";
    e.target.reset(); $("amount").disabled = false; load();
  });
  $("alreadyPaid").addEventListener("change", e => { $("amount").disabled = e.target.checked; if (e.target.checked) $("amount").value = ""; });
  load();`);
}

/* ---------------- helpers ---------------- */

function html(body, status = 200) {
  return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" } });
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function clean(s, max) { return String(s == null ? "" : s).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max); }
function isDriveLink(s) {
  try { const u = new URL(s); return u.protocol === "https:" && ["drive.google.com", "docs.google.com"].includes(u.hostname); } catch { return false; }
}
function randomId() { return [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(36).padStart(2, "0")).join("").slice(0, 20).toLowerCase(); }
function safeEqual(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
