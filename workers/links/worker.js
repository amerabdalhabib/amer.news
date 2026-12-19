// Amer.News branded share links: amer.news/a/<code>
//
// <code> is the Baserow row id of the article in base 36, padded to 4 characters
// (row 1234 -> "00ya"). The site builds the same code in script.js (shortCodeFor).
//
// - People get a 302 redirect to the publisher's article.
// - Link-preview crawlers (WhatsApp, Facebook, X, Slack, ...) get a small page with
//   Open Graph tags, so the card shows the headline, summary and image under the
//   Amer.News name.
// - Each visit is counted in Workers Analytics Engine (dataset amernews_clicks), if the
//   CLICKS binding exists. No cookies, nothing stored about the visitor.
//
// Bindings: BASEROW_TOKEN (secret), BASEROW_HOST, BASEROW_TABLE_ID, CLICKS (optional).

const HOME = 'https://amer.news/';
const FALLBACK_IMAGE = 'https://amer.news/images/socialcard.jpg';
const CODE_RE = /^\/a\/([0-9a-zA-Z]{4,12})\/?$/;
const BOT_RE = /facebookexternalhit|facebot|meta-externalagent|twitterbot|whatsapp|slackbot|slack-imgproxy|linkedinbot|telegrambot|discordbot|pinterest|redditbot|applebot|googlebot|bingbot|skypeuripreview|vkshare|embedly|iframely|viber|snapchat|line-poker|linespider|mastodon|bluesky|cardyb|skype|teams|outlook|yahoo|duckduckbot|yandex|ia_archiver|preview|crawler|spider|bot\b/i;
const ROW_TTL = 3600; // seconds an article lookup stays in the edge cache

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const m = url.pathname.match(CODE_RE);
    if (!m || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return Response.redirect(HOME, 302);
    }
    const code = m[1].toLowerCase();
    const id = parseInt(code, 36);
    if (!Number.isSafeInteger(id) || id < 1) return Response.redirect(HOME, 302);

    const article = await getArticle(id, env, ctx);
    const ua = request.headers.get('user-agent') || '';
    // ?card shows the preview page in a normal browser, to check what crawlers see.
    const isBot = BOT_RE.test(ua) || url.searchParams.has('card');

    if (env.CLICKS) {
      try {
        env.CLICKS.writeDataPoint({
          indexes: [code],
          blobs: [code, article ? article.source : '', isBot ? 'preview' : 'click', request.cf?.country || '', refHost(request)],
          doubles: [id],
        });
      } catch (e) { /* counting must never block the redirect */ }
    }

    if (!article) return Response.redirect(HOME, 302);
    if (isBot) return previewPage(article, `https://amer.news/a/${code}`, url.searchParams.has('card'));

    return new Response(null, {
      status: 302,
      headers: { Location: article.url, 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'origin' },
    });
  },
};

async function getArticle(id, env, ctx) {
  const cache = caches.default;
  const key = new Request(`https://amer.news/__link-cache/${id}`);
  const hit = await cache.match(key);
  if (hit) {
    const data = await hit.json();
    return data && data.url ? data : null;
  }

  const host = env.BASEROW_HOST || 'https://baserow.amerhabib.com';
  const table = env.BASEROW_TABLE_ID || '864';
  let data = null;
  let ttl = 60; // short negative cache so a fresh article becomes reachable quickly
  try {
    const res = await fetch(`${host}/api/database/rows/table/${table}/${id}/?user_field_names=true`, {
      headers: { Authorization: `Token ${env.BASEROW_TOKEN}` },
    });
    if (res.ok) {
      const row = await res.json();
      const articleUrl = safeUrl(row.url);
      if (articleUrl) {
        data = {
          url: articleUrl,
          title: clean(row.title) || new URL(articleUrl).hostname,
          summary: clean(row.summary),
          image: safeUrl(row.image_url),
          source: clean(row.source_name),
          published: row.published_at || '',
        };
        ttl = ROW_TTL;
      }
    } else if (res.status !== 404) {
      return null; // Baserow trouble: don't cache, send people home this once
    }
  } catch (e) {
    return null;
  }
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(data || {}), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${ttl}` },
  })));
  return data;
}

function previewPage(a, shortUrl, showCard) {
  const title = esc(a.title);
  const desc = esc(truncate(a.summary || (a.source ? `Via ${a.source} on Amer.News` : 'Read it on Amer.News'), 280));
  const image = esc(a.image || FALLBACK_IMAGE);
  const target = esc(a.url);
  const via = a.source ? `Via ${esc(a.source)}` : 'Amer.News';
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Amer.News</title>
<meta name="description" content="${desc}">
<meta property="og:site_name" content="Amer.News">
<meta property="og:type" content="article">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:image" content="${image}">
<meta property="og:url" content="${esc(shortUrl)}">
${a.published ? `<meta property="article:published_time" content="${esc(a.published)}">` : ''}
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:site" content="Amer.News">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${desc}">
<meta name="twitter:image" content="${image}">
<link rel="canonical" href="${target}">
${showCard ? '' : `<meta http-equiv="refresh" content="0; url=${target}">`}
</head>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem">
<p>${via}</p>
<h1><a href="${target}">${title}</a></h1>
<p>${desc}</p>
</body>
</html>`;
  return new Response(html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
  });
}

function safeUrl(u) {
  if (typeof u !== 'string' || !u.trim()) return '';
  try {
    const p = new URL(u.trim());
    return p.protocol === 'https:' || p.protocol === 'http:' ? p.toString() : '';
  } catch (e) {
    return '';
  }
}
function clean(s) {
  return typeof s === 'string' ? s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
}
function truncate(s, n) {
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function refHost(request) {
  try { return new URL(request.headers.get('referer') || '').hostname; } catch (e) { return ''; }
}
