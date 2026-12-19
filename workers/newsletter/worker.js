// amer.news newsletter Worker
// Routes (zone amer.news): amer.news/newsletter* and www.amer.news/newsletter*
//   POST /newsletter/api/subscribe   {email, frequency, language, website(honeypot)}
//   GET  /newsletter/confirm?t=       double opt-in confirmation
//   GET  /newsletter/unsubscribe?t=   asks to confirm; POST unsubscribes (also RFC 8058 one-click)
//   GET  /newsletter/prefs?t=         change frequency / language; POST saves
// Bindings: DB (D1 amernews-newsletter). Secrets: MAIL_HOOK_URL, MAIL_HOOK_SECRET, IP_SALT.

const SITE = 'https://amer.news';
const ALLOWED_ORIGINS = ['https://amer.news', 'https://www.amer.news'];
const FREQS = ['daily', 'weekly'];
const LANGS = ['All', 'English', 'Bangla'];
const EMAIL_RE = /^[^@\s<>"'(),;:\\]+@[^@\s<>"'(),;:\\]+\.[A-Za-z]{2,}$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (path === '/newsletter/api/subscribe') return await subscribe(request, env, ctx);
      if (path === '/newsletter/confirm') return await confirm(url, env);
      if (path === '/newsletter/unsubscribe') return await unsubscribe(request, url, env);
      if (path === '/newsletter/prefs') return await prefs(request, url, env);
      if (path === '/newsletter') return Response.redirect(SITE + '/#subscribe', 302);
      return page('Not found', '<p>This page does not exist.</p>', 404);
    } catch (err) {
      console.error(err);
      if (path.startsWith('/newsletter/api/')) return json({ ok: false, error: 'Something went wrong. Please try again.' }, 500, request);
      return page('Something went wrong', '<p>Please try again in a minute.</p>', 500);
    }
  },
};

// ---------- API ----------

async function subscribe(request, env, ctx) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(request) });
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405, request);

  let body = {};
  const type = request.headers.get('content-type') || '';
  if (type.includes('application/json')) body = await request.json().catch(() => ({}));
  else { const f = await request.formData().catch(() => null); if (f) body = Object.fromEntries(f); }

  // Honeypot: bots fill every field. Pretend success.
  if (body.website) return json({ ok: true, status: 'check_inbox' }, 200, request);

  const email = String(body.email || '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return json({ ok: false, error: 'Please enter a valid email address.' }, 400, request);
  const frequency = FREQS.includes(body.frequency) ? body.frequency : 'daily';
  const language = LANGS.includes(body.language) ? body.language : 'All';

  const ip = request.headers.get('cf-connecting-ip') || '0';
  const ipHash = await sha256((env.IP_SALT || 'amernews') + ip);
  if (!(await allow(env, 'ip:' + ipHash, 10, 3600))) return json({ ok: false, error: 'Too many attempts. Please try again later.' }, 429, request);

  const existing = await env.DB.prepare('SELECT * FROM subscribers WHERE email = ?').bind(email).first();
  let row;
  if (!existing) {
    const token = randomToken();
    row = await env.DB.prepare(
      "INSERT INTO subscribers (email, token, status, frequency, language, ip_hash) VALUES (?, ?, 'pending', ?, ?, ?) RETURNING *"
    ).bind(email, token, frequency, language, ipHash).first();
  } else if (existing.status === 'active') {
    // Already subscribed: update their choices, no email needed. Same answer either way so the form does not reveal who is subscribed.
    await env.DB.prepare('UPDATE subscribers SET frequency = ?, language = ? WHERE id = ?').bind(frequency, language, existing.id).run();
    return json({ ok: true, status: 'check_inbox' }, 200, request);
  } else {
    // pending or unsubscribed: back to pending with the new choices, and resend the confirmation (rate limited).
    row = await env.DB.prepare(
      "UPDATE subscribers SET status = 'pending', frequency = ?, language = ?, unsubscribed_at = NULL WHERE id = ? RETURNING *"
    ).bind(frequency, language, existing.id).first();
  }

  // At most 3 confirmation emails per address per day.
  if (await allow(env, 'mail:' + email, 3, 86400)) ctx.waitUntil(sendConfirm(env, row));
  return json({ ok: true, status: 'check_inbox' }, 200, request);
}

async function sendConfirm(env, row) {
  if (!env.MAIL_HOOK_URL) return;
  try {
    const res = await fetch(env.MAIL_HOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-amernews-secret': env.MAIL_HOOK_SECRET || '' },
      body: JSON.stringify({ id: row.id }),
    });
    if (!res.ok) throw new Error('hook ' + res.status);
    await env.DB.prepare("UPDATE subscribers SET confirm_sent_at = datetime('now'), confirm_sends = confirm_sends + 1 WHERE id = ?").bind(row.id).run();
  } catch (e) {
    console.error('confirm mail failed', e);
    await env.DB.prepare("INSERT INTO sends (subscriber_id, email, kind, provider, ok, error) VALUES (?, ?, 'confirm', 'hook', 0, ?)").bind(row.id, row.email, String(e).slice(0, 300)).run();
  }
}

// ---------- Pages ----------

async function byToken(env, t) {
  if (!t || !/^[A-Za-z0-9_-]{20,64}$/.test(t)) return null;
  return env.DB.prepare('SELECT * FROM subscribers WHERE token = ?').bind(t).first();
}

async function confirm(url, env) {
  const s = await byToken(env, url.searchParams.get('t'));
  if (!s) return page('Link not valid', '<p>This confirmation link is not valid. Please <a href="' + SITE + '/#subscribe">subscribe again</a>.</p>', 404);
  if (s.status !== 'active') {
    await env.DB.prepare("UPDATE subscribers SET status = 'active', confirmed_at = datetime('now'), unsubscribed_at = NULL WHERE id = ?").bind(s.id).run();
  }
  const when = s.frequency === 'weekly' ? 'every Sunday morning' : 'every morning';
  return page("You're subscribed",
    '<p>Thanks for confirming. The Amer.News digest will arrive ' + when + ' (Bangladesh time), with ' + langLabel(s.language) + '.</p>' +
    '<p class="actions"><a class="btn" href="' + SITE + '/">Back to Amer.News</a><a href="' + prefsLink(s.token) + '">Change preferences</a></p>');
}

async function unsubscribe(request, url, env) {
  const t = url.searchParams.get('t');
  const s = await byToken(env, t);
  if (request.method === 'POST') {
    if (s && s.status !== 'unsubscribed') {
      await env.DB.prepare("UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = datetime('now') WHERE id = ?").bind(s.id).run();
    }
    // RFC 8058 one-click: mail clients POST "List-Unsubscribe=One-Click" and only need a 2xx.
    return page("You're unsubscribed", '<p>You will not get any more digests from Amer.News.</p>' +
      (s ? '<form method="post" action="/newsletter/prefs?t=' + esc(s.token) + '"><input type="hidden" name="resubscribe" value="1"><p class="actions"><button type="submit" class="btn ghost">Undo, keep me subscribed</button><a href="' + SITE + '/">Back to Amer.News</a></p></form>' : ''));
  }
  if (!s) return page('Link not valid', '<p>This unsubscribe link is not valid. If you keep getting emails, reply to one and we will remove you.</p>', 404);
  if (s.status === 'unsubscribed') return page('Already unsubscribed', '<p>' + esc(s.email) + ' is not subscribed.</p><p class="actions"><a class="btn" href="' + SITE + '/#subscribe">Subscribe again</a></p>');
  // A confirm button, so link scanners in mail systems do not unsubscribe people by opening the link.
  return page('Unsubscribe?',
    '<p>Stop sending the Amer.News digest to <strong>' + esc(s.email) + '</strong>?</p>' +
    '<form method="post"><p class="actions"><button type="submit" class="btn">Unsubscribe</button><a href="' + prefsLink(s.token) + '">Change how often instead</a></p></form>');
}

async function prefs(request, url, env) {
  const s = await byToken(env, url.searchParams.get('t'));
  if (!s) return page('Link not valid', '<p>This link is not valid.</p>', 404);
  let saved = '';
  if (request.method === 'POST') {
    const f = await request.formData();
    if (f.get('resubscribe')) {
      await env.DB.prepare("UPDATE subscribers SET status = 'active', unsubscribed_at = NULL WHERE id = ?").bind(s.id).run();
      s.status = 'active';
      saved = 'You are subscribed again.';
    } else {
      const frequency = FREQS.includes(f.get('frequency')) ? f.get('frequency') : s.frequency;
      const language = LANGS.includes(f.get('language')) ? f.get('language') : s.language;
      await env.DB.prepare('UPDATE subscribers SET frequency = ?, language = ? WHERE id = ?').bind(frequency, language, s.id).run();
      s.frequency = frequency; s.language = language;
      saved = 'Saved.';
    }
  }
  const radio = (name, value, label, cur) => '<label class="opt"><input type="radio" name="' + name + '" value="' + value + '"' + (cur === value ? ' checked' : '') + '> ' + label + '</label>';
  return page('Digest preferences',
    (saved ? '<p class="note" role="status">' + saved + '</p>' : '') +
    '<p>For <strong>' + esc(s.email) + '</strong>' + (s.status !== 'active' ? ' (currently not receiving the digest)' : '') + '.</p>' +
    '<form method="post">' +
    '<fieldset><legend>How often</legend>' + radio('frequency', 'daily', 'Daily morning digest', s.frequency) + radio('frequency', 'weekly', 'Weekly summary (Sunday)', s.frequency) + '</fieldset>' +
    '<fieldset><legend>Language</legend>' + radio('language', 'All', 'English and Bangla', s.language) + radio('language', 'English', 'English only', s.language) + radio('language', 'Bangla', 'Bangla only', s.language) + '</fieldset>' +
    '<p class="actions"><button type="submit" class="btn">Save</button>' + (s.status === 'active' ? '<a href="/newsletter/unsubscribe?t=' + esc(s.token) + '">Unsubscribe</a>' : '') + '</p>' +
    '</form>');
}

// ---------- helpers ----------

function prefsLink(t) { return SITE + '/newsletter/prefs?t=' + encodeURIComponent(t); }
function langLabel(l) { return l === 'English' ? 'English stories' : l === 'Bangla' ? 'Bangla stories' : 'English and Bangla stories'; }

async function allow(env, key, max, windowSec) {
  const r = await env.DB.prepare(
    "INSERT INTO rate (k, n, window_start) VALUES (?, 1, datetime('now')) " +
    "ON CONFLICT(k) DO UPDATE SET n = CASE WHEN window_start < datetime('now', ?) THEN 1 ELSE n + 1 END, " +
    "window_start = CASE WHEN window_start < datetime('now', ?) THEN datetime('now') ELSE window_start END RETURNING n"
  ).bind(key, '-' + windowSec + ' seconds', '-' + windowSec + ' seconds').first();
  return r.n <= max;
}

function randomToken() {
  const b = new Uint8Array(24); crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

function cors(request) {
  const o = request.headers.get('origin');
  const h = { 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type', vary: 'origin' };
  if (o && (ALLOWED_ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o))) h['access-control-allow-origin'] = o;
  return h;
}

function json(obj, status, request) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors(request) } });
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function page(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} · Amer.News</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo+Narrow:wght@600;700&family=IBM+Plex+Mono:wght@500&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
:root{--paper:#f6f6f3;--ink:#16171b;--muted:#5d5f66;--line:#d9d9d3;--wire:#c4122f}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.55 Inter,system-ui,sans-serif}
header{border-bottom:1px solid var(--ink)}header .in,main{max-width:560px;margin:0 auto;padding:0 20px}
header .in{display:flex;align-items:center;gap:10px;height:56px}
.logo{font:700 22px 'Archivo Narrow',sans-serif;color:var(--ink);text-decoration:none;letter-spacing:-.01em}.logo span{color:var(--wire)}
.label{font:500 11px 'IBM Plex Mono',monospace;letter-spacing:.08em;text-transform:uppercase;color:var(--wire)}
main{padding-top:48px;padding-bottom:64px}h1{font:700 34px/1.1 'Archivo Narrow',sans-serif;margin:8px 0 16px}
a{color:var(--ink)}a:hover{color:var(--wire)}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:18px;margin-top:24px}
.btn{display:inline-flex;align-items:center;min-height:44px;padding:0 20px;border-radius:999px;border:1px solid var(--ink);background:var(--ink);color:var(--paper);font:600 14px Inter,sans-serif;text-decoration:none;cursor:pointer}
.btn:hover{background:var(--wire);border-color:var(--wire);color:#fff}.btn.ghost{background:transparent;color:var(--ink)}
fieldset{border:0;border-top:1px solid var(--line);margin:20px 0 0;padding:14px 0 0}legend{font:500 11px 'IBM Plex Mono',monospace;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);padding:0 0 6px}
.opt{display:flex;align-items:center;gap:10px;min-height:40px}input[type=radio]{accent-color:var(--ink);width:18px;height:18px}
.note{border-left:2px solid var(--wire);padding:4px 0 4px 12px;color:var(--ink)}
</style></head><body><header><div class="in"><a class="logo" href="${SITE}/">Amer<span>.</span>News</a></div></header>
<main><div class="label">Newsletter</div><h1>${esc(title)}</h1>${body}</main></body></html>`;
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}
