/* Amer.News — Wire desk front end */

// Theme first, so the page never flashes the wrong colours.
const savedTheme = localStorage.getItem('theme') || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
document.documentElement.setAttribute('data-theme', savedTheme);

const API_WORKER_URL = 'https://amernewsapi.amerhabib.workers.dev/';
// Newsletter Worker (amernewsletter), routed on amer.news/newsletter/*.
const NEWSLETTER_URL = 'https://amer.news/newsletter/api/subscribe';
// Articles get a branded share link (amer.news/a/<code>). The amernews-links Worker
// (workers/links) counts the click, shows a preview card to link crawlers and
// redirects people to the publisher.
const SHORT_LINK_BASE = 'https://amer.news/a/';

/*
 * Manual customisation options
 * ----------------------------
 * Update these when a source is added. Names must match source_name in Baserow.
 */
const MANUAL_FILTER_OPTIONS = Object.freeze({
    languages: ['English', 'Bangla'],
    sources: [
        { name: 'Al Jazeera', language: 'English' },
        { name: 'Associated Press', language: 'English' },
        { name: 'Amar Bangla', language: 'Bangla' },
        { name: 'Amar Desh', language: 'Bangla' },
        { name: 'Bangla Tribune', language: 'Bangla' },
        { name: 'BBC', language: 'English' },
        { name: 'BD24Live', language: 'English' },
        { name: 'Dawn', language: 'English' },
        { name: 'DW', language: 'English' },
        { name: 'France24', language: 'English' },
        { name: 'JagoNews24', language: 'Bangla' },
        { name: 'NY Times', language: 'English' },
        { name: 'Prothom Alo', language: 'Bangla' },
        { name: 'RisingBD', language: 'Bangla' },
        { name: 'RT', language: 'English' },
        { name: 'The Business Standard', language: 'English' },
        { name: 'The Daily Star', language: 'English' },
        { name: 'The Guardian', language: 'English' },
        { name: 'The Times of India', language: 'English' }
    ]
});

const PAGE_CHUNK = 24;          // Stories rendered per chunk
const SERVER_PAGE_SIZE = 50;    // Rows per API request
const MAX_PAGES_PER_WALK = 8;   // Upper bound when walking pages to fill a filtered view
const LEAD_COUNT = 5;           // Top story + four "Also leading"
const CACHE_KEY = 'amernews_data';
const CACHE_TIME_KEY = 'amernews_time';
const CACHE_PAGE_KEY = 'amernews_page';
const CACHE_TTL = 3 * 60 * 1000;
const READ_HISTORY_LIMIT = 500;
const NEW_STORY_CHECK_MS = 2 * 60 * 1000;
const CONSENT_KEY = 'amernews_stats_consent';   // 'granted' | 'denied'
const OLD_CONSENT_KEY = 'amernews_consent';      // choice made about Google Analytics, before Dec 2026
const VISITOR_KEY = 'amernews_visitor';

/* ---------- Small helpers ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function safeParse(str, fallback) {
    try { const v = JSON.parse(str); return v === null || v === undefined ? fallback : v; } catch (e) { return fallback; }
}
function safeUrl(value) {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    return /^https?:\/\//i.test(trimmed) ? trimmed : '';
}
function urlHostname(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}
function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function stripTags(str) {
    if (!str) return '';
    const doc = new DOMParser().parseFromString(String(str), 'text/html');
    return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
}
function isBanglaText(str) { return str ? /[\u0980-\u09FF]/.test(str) : false; }
// Some feeds stamp stories with a time in the future (a wrong time zone, or an
// end-of-day date for a print edition). Taken at face value, such a story stays
// "newest" for hours and holds the top story. Instead, a story dated more than
// 10 minutes ahead is placed at the time this browser first saw it.
const FUTURE_SLACK_MS = 10 * 60 * 1000;
const FIRST_SEEN_KEY = 'amernews_first_seen';
const firstSeen = new Map(Object.entries(safeParse(localStorage.getItem(FIRST_SEEN_KEY), {}) || {}));
let firstSeenDirty = false;
function rawTimeOf(item) {
    const t = new Date(item && item.published_at || 0).getTime();
    return Number.isNaN(t) ? 0 : t;
}
function isFutureDated(item) {
    return rawTimeOf(item) > Date.now() + FUTURE_SLACK_MS;
}
function timeOf(item) {
    const t = rawTimeOf(item);
    if (t <= Date.now() + FUTURE_SLACK_MS) return t;
    let seen = firstSeen.get(item.url);
    if (!seen) { seen = Date.now(); firstSeen.set(item.url, seen); firstSeenDirty = true; }
    return Math.min(seen, t);
}
function saveFirstSeen() {
    if (!firstSeenDirty) return;
    firstSeenDirty = false;
    const now = Date.now();
    // Keep only entries from the last 3 days.
    const entries = Array.from(firstSeen.entries()).filter(([, t]) => now - t < 3 * 86400000).slice(-500);
    try { localStorage.setItem(FIRST_SEEN_KEY, JSON.stringify(Object.fromEntries(entries))); } catch (e) { /* ignore */ }
}
function relativeTime(dateStr) {
    if (!dateStr) return '';
    const date = new Date(dateStr);
    if (date.getTime() > Date.now()) return 'Just now';
    if (Number.isNaN(date.getTime())) return '';
    const s = Math.floor((Date.now() - date) / 1000);
    if (s < 60) return 'Just now';
    const m = Math.floor(s / 60);
    if (m < 60) return m + ' min ago';
    const h = Math.floor(m / 60);
    if (h < 24) return h + ' h ago';
    const d = Math.floor(h / 24);
    if (d === 1) return 'Yesterday';
    if (d <= 7) return d + ' days ago';
    return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
function parseTags(item) {
    if (!item || !item.tags) return [];
    const pick = t => typeof t === 'string' ? t : (t && (t.value || t.name)) || null;
    let raw = item.tags;
    if (Array.isArray(raw)) return raw.map(pick).filter(Boolean);
    if (typeof raw === 'string') {
        raw = raw.trim();
        if (!raw) return [];
        try {
            const p = JSON.parse(raw.replace(/'/g, '"'));
            return Array.isArray(p) ? p.map(pick).filter(Boolean) : (typeof p === 'string' ? [p] : []);
        } catch (e) {
            return raw.replace(/[\[\]{}"']/g, '').split(',').map(t => t.trim()).filter(Boolean);
        }
    }
    return [];
}
// Branded share code: the Baserow row id in base 36, padded to 4 characters.
// The amernews-links Worker (workers/links) decodes it and redirects to the publisher.
function shortCodeFor(a) {
    if (typeof a.short_code === 'string' && /^[0-9a-z]{4,12}$/.test(a.short_code)) return a.short_code; // saved items
    const id = Number(a.id);
    return Number.isSafeInteger(id) && id > 0 ? id.toString(36).padStart(4, '0') : '';
}
function normalizeArticle(raw) {
    const a = raw || {};
    const url = safeUrl(a.url);
    const title = stripTags(a.title) || urlHostname(url);
    const summary = stripTags(a.summary);
    const source = a.source_name || a.source || 'News';
    const tags = parseTags(a).filter(t => t !== source && t !== 'Top News');
    return {
        url,
        title,
        summary,
        source,
        source_name: source,
        image_url: safeUrl(a.image_url),
        published_at: a.published_at || '',
        short_code: shortCodeFor(a),
        tags,
        language: isBanglaText(title) ? 'Bangla' : 'English',
        searchText: [title, summary, source, ...tags].join(' ').toLowerCase()
    };
}
function sourceLanguage(name) {
    const s = MANUAL_FILTER_OPTIONS.sources.find(x => x.name === name);
    return s ? s.language : null;
}

/* ---------- State ---------- */
let globalData = [];
let view = 'latest';                 // 'latest' | 'saved'
let searchTerm = '';
let displayed = PAGE_CHUNK;
let fetchPage = 1;
let hasMore = true;
let isFetching = false;
let pendingFetch = false;
let abortCtrl = null;
let requestSeq = 0;
let feedKey = '';
let lastSeen = Math.min(Number(localStorage.getItem('lastSeenTimestamp')) || 0, Date.now());
let lastUpdated = 0;

let language = (() => {
    const stored = safeParse(localStorage.getItem('newsLanguages'), ['All']);
    const v = Array.isArray(stored) ? stored : ['All'];
    return v.length === 1 && MANUAL_FILTER_OPTIONS.languages.includes(v[0]) ? v[0] : 'All';
})();
let sources = (() => {
    const stored = safeParse(localStorage.getItem('newsSources'), ['All']);
    const valid = new Set(MANUAL_FILTER_OPTIONS.sources.map(s => s.name));
    const v = (Array.isArray(stored) ? stored : []).filter(x => valid.has(x));
    return v.length ? v : ['All'];
})();
let hours = [0, 6, 24, 168].includes(Number(localStorage.getItem('newsHours'))) ? Number(localStorage.getItem('newsHours')) : 0;
let sortMode = localStorage.getItem('newsSort') === 'oldest' ? 'oldest' : 'newest';
let layout = (() => {
    const v = localStorage.getItem('newsLayout') || localStorage.getItem('newsView') || '';
    return /list|text/.test(v) ? 'list' : 'grid';
})();

let readArticles = new Set((safeParse(localStorage.getItem('readArticles'), []) || []).slice(-READ_HISTORY_LIMIT));
let bookmarks = (safeParse(localStorage.getItem('bookmarks'), []) || [])
    .map(b => typeof b === 'string' ? { url: b } : b)
    .filter(b => b && safeUrl(b.url));

function persistFilters() {
    localStorage.setItem('newsLanguages', JSON.stringify([language]));
    localStorage.setItem('newsSources', JSON.stringify(sources));
    localStorage.setItem('newsHours', String(hours));
}

/* ---------- Status, toast ---------- */
const statusQueue = [];
let statusBusy = false;
function announce(message) {
    statusQueue.push(message);
    if (statusBusy) return;
    const next = () => {
        const msg = statusQueue.shift();
        if (msg === undefined) { statusBusy = false; return; }
        statusBusy = true;
        $('#status').textContent = msg;
        setTimeout(next, 1500);
    };
    next();
}
let toastTimer;
function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

/* ---------- Clock and theme ---------- */
function updateClock() {
    const el = $('#clock');
    if (!el) return;
    const now = new Date();
    const date = now.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Dhaka' });
    const time = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dhaka' });
    el.textContent = window.innerWidth <= 720 ? time + ' DHK' : date + ' · ' + time + ' Dhaka';
}
function syncThemeButton() {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    const btn = $('#theme-btn');
    btn.setAttribute('aria-pressed', String(dark));
}
function toggleTheme() {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('theme', next);
    syncThemeButton();
}

/* ---------- Saved and read ---------- */
function isSaved(url) { return bookmarks.some(b => b.url === url); }
function saveBookmarks() {
    localStorage.setItem('bookmarks', JSON.stringify(bookmarks));
    const n = bookmarks.length;
    $('#saved-count').textContent = n;
    $('#bb-saved-count').textContent = n ? '· ' + n : '';
}
function snapshot(item) {
    return {
        url: item.url, title: item.title, summary: item.summary, source_name: item.source,
        image_url: item.image_url, published_at: item.published_at, short_code: item.short_code,
        tags: item.tags, savedAt: Date.now()
    };
}
function findArticle(url) {
    return globalData.find(a => a.url === url) || (() => {
        const b = bookmarks.find(x => x.url === url);
        return b ? normalizeArticle(b) : null;
    })();
}
function toggleSave(url) {
    const idx = bookmarks.findIndex(b => b.url === url);
    let saved;
    if (idx >= 0) { bookmarks.splice(idx, 1); saved = false; }
    else {
        const item = findArticle(url);
        if (!item) return;
        bookmarks.unshift(snapshot(item));
        saved = true;
    }
    saveBookmarks();
    $$('.story [data-url]').forEach(el => {
        if (el.dataset.url === url && el.classList.contains('save')) {
            el.setAttribute('aria-pressed', String(saved));
            el.setAttribute('aria-label', saved ? 'Remove from saved' : 'Save story');
        }
    });
    announce(saved ? 'Saved' : 'Removed from saved');
    if (view === 'saved') render();
}
function enrichBookmarks() {
    let changed = false;
    bookmarks = bookmarks.map(b => {
        if (b.title) return b;
        const item = globalData.find(a => a.url === b.url);
        if (!item) return b;
        changed = true;
        return { ...snapshot(item), savedAt: b.savedAt || Date.now() };
    });
    if (changed) saveBookmarks();
}
function markRead(url) {
    if (!url || readArticles.has(url)) return;
    readArticles.add(url);
    const list = Array.from(readArticles).slice(-READ_HISTORY_LIMIT);
    readArticles = new Set(list);
    localStorage.setItem('readArticles', JSON.stringify(list));
    $$('.story').forEach(card => {
        if (card.dataset.url === url && !card.classList.contains('is-read')) {
            card.classList.add('is-read');
            const tag = $('.story-tag', card);
            if (tag && !$('.read-mark', tag)) tag.insertAdjacentHTML('beforeend', '<span class="read-mark">Read</span>');
        }
    });
}

/* ---------- Filtering ---------- */
function activeFilterCount() {
    return (language !== 'All' ? 1 : 0) + (hours ? 1 : 0) + (sources.includes('All') ? 0 : 1);
}
function matchesFilters(item) {
    if (language !== 'All' && item.language !== language) return false;
    if (!sources.includes('All') && !sources.includes(item.source)) return false;
    if (hours && timeOf(item) < Date.now() - hours * 3600 * 1000) return false;
    if (searchTerm && !item.searchText.includes(searchTerm.toLowerCase())) return false;
    return true;
}
function filteredLatest() {
    const list = globalData.filter(matchesFilters);
    return list.sort((a, b) => timeOf(b) - timeOf(a));
}
function isDefaultQuery() {
    return !searchTerm && sources.includes('All') && language === 'All';
}
function queryKey() {
    return JSON.stringify({ q: searchTerm.toLowerCase(), s: [...sources].sort(), l: language });
}
function buildParams(page) {
    const p = new URLSearchParams({ page: String(page), size: String(SERVER_PAGE_SIZE) });
    if (searchTerm) p.set('search', searchTerm);
    else if (!sources.includes('All') && sources.length === 1) p.set('search', sources[0]);
    if (!sources.includes('All')) p.set('source', sources.join(','));
    if (language !== 'All') p.set('language', language);
    return p;
}

/* ---------- Data loading ---------- */
function addArticles(rows) {
    const seen = new Set(globalData.map(a => a.url));
    let added = 0;
    rows.forEach(r => {
        const item = normalizeArticle(r);
        if (!item.url || seen.has(item.url)) return;
        seen.add(item.url);
        globalData.push(item);
        added++;
    });
    return added;
}
function resetSession() {
    requestSeq++;
    abortCtrl?.abort();
    globalData = [];
    fetchPage = 1;
    hasMore = true;
    displayed = PAGE_CHUNK;
    feedKey = queryKey();
}
function writeCache() {
    if (!isDefaultQuery() || !globalData.length) return;
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(globalData.slice(0, 300).map(snapshot)));
        localStorage.setItem(CACHE_TIME_KEY, String(Date.now()));
        localStorage.setItem(CACHE_PAGE_KEY, String(fetchPage));
    } catch (e) { /* storage full: ignore */ }
}
function loadCache() {
    if (!isDefaultQuery()) return false;
    const t = Number(localStorage.getItem(CACHE_TIME_KEY));
    const data = safeParse(localStorage.getItem(CACHE_KEY), null);
    if (!t || !Array.isArray(data) || !data.length || Date.now() - t > CACHE_TTL) return false;
    globalData = [];
    addArticles(data);
    fetchPage = Math.max(1, Number(localStorage.getItem(CACHE_PAGE_KEY)) || 1);
    feedKey = queryKey();
    lastUpdated = t;
    return true;
}
function oldestLoaded() {
    return globalData.reduce((min, a) => Math.min(min, timeOf(a) || Infinity), Infinity);
}

async function fetchStories({ reason = 'more', reset = false } = {}) {
    if (reset || queryKey() !== feedKey) resetSession();
    if (isFetching) { pendingFetch = true; return; }
    if (!hasMore && reason === 'more') return;

    const seq = requestSeq;
    abortCtrl = new AbortController();
    isFetching = true;
    setLoading(true);
    if (!globalData.length) renderSkeletons();

    const want = displayed + LEAD_COUNT;
    let pages = 0;
    try {
        do {
            const res = await fetch(API_WORKER_URL + '?' + buildParams(fetchPage).toString(), { cache: 'no-store', signal: abortCtrl.signal });
            if (!res.ok) throw new Error('API returned HTTP ' + res.status);
            const rows = await res.json();
            if (seq !== requestSeq) return;
            const list = Array.isArray(rows) ? rows : [];
            addArticles(list);
            fetchPage++;
            pages++;
            hasMore = list.length === SERVER_PAGE_SIZE;
            // Stop walking once the time window is covered: older pages can't match.
            if (hours && oldestLoaded() < Date.now() - hours * 3600 * 1000) hasMore = hasMore && sortMode === 'oldest';
        } while (hasMore && pages < MAX_PAGES_PER_WALK && filteredLatest().length < want && (!isDefaultQuery() || hours));

        lastUpdated = Date.now();
        writeCache();
        enrichBookmarks();
        renderTicker();
        render();
        if (reason === 'refresh' || reason === 'initial') {
            if (window.scrollY < 300) markSeen();
        }
        if (reason === 'refresh') announce('Feed refreshed');
    } catch (err) {
        if (err.name === 'AbortError') return;
        console.error('Worker API error:', err);
        if (!globalData.length) renderError();
        else toast('Could not reach the news feed. Try again shortly.');
    } finally {
        if (seq === requestSeq) {
            isFetching = false;
            abortCtrl = null;
            setLoading(false);
        } else {
            isFetching = false;
        }
        if (pendingFetch) { pendingFetch = false; fetchStories({ reason: 'queued' }); }
    }
}
function setLoading(on) {
    const btn = $('#load-more');
    btn.setAttribute('aria-busy', String(on));
    btn.textContent = on ? 'Loading…' : 'Load more stories';
    $('#refresh-btn').classList.toggle('spinning', on);
    $('#stories').setAttribute('aria-busy', String(on));
}

/* ---------- New stories ---------- */
// New stories go straight into the feed when the reader is at the top of
// Latest and isn't in the middle of something; otherwise a pill offers them.
function canAutoRefresh() {
    return view === 'latest' && isDefaultQuery() && window.scrollY < 200
        && $('#customise').hidden && $('#share').hidden && $('#privacy').hidden
        && !$('#topbar').classList.contains('searching');
}
function newestTime(list) { return list.reduce((m, a) => Math.max(m, timeOf(a)), 0); }
function markSeen() {
    const t = newestTime(globalData);
    if (t > lastSeen) { lastSeen = t; localStorage.setItem('lastSeenTimestamp', String(t)); }
    $('#new-stories').hidden = true;
}
async function checkNewStories() {
    if (isFetching || document.hidden) return;
    try {
        const res = await fetch(API_WORKER_URL + '?' + new URLSearchParams({ page: '1', size: String(SERVER_PAGE_SIZE) }), { cache: 'no-store' });
        if (!res.ok) return;
        const rows = (await res.json() || []).map(normalizeArticle);
        const known = new Set(globalData.map(a => a.url));
        const fresh = rows.filter(a => a.url && !known.has(a.url) && timeOf(a) > lastSeen && matchesFilters(a));
        if (fresh.length && canAutoRefresh()) {
            await refreshTop();
            return;
        }
        if (fresh.length) {
            $('#new-stories-text').textContent = fresh.length === 1 ? '1 new story, show it' : fresh.length + ' new stories, show them';
            $('#new-stories').hidden = view !== 'latest';
            announce(fresh.length === 1 ? 'A new story is available' : fresh.length + ' new stories are available');
        }
    } catch (e) { /* background check: stay quiet */ }
}
async function showNewStories() {
    $('#new-stories').hidden = true;
    window.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    await refreshTop();
}
async function refreshTop() {
    if (isFetching) return;
    if (!isDefaultQuery()) return fetchStories({ reason: 'refresh', reset: true });
    setLoading(true);
    try {
        const res = await fetch(API_WORKER_URL + '?' + buildParams(1).toString(), { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const rows = await res.json();
        const before = globalData.length;
        addArticles(Array.isArray(rows) ? rows : []);
        const added = globalData.length - before;
        lastUpdated = Date.now();
        writeCache();
        renderTicker();
        render();
        markSeen();
        announce(added ? (added === 1 ? '1 new story added' : added + ' new stories added') : 'Feed is up to date');
    } catch (e) {
        toast('Could not reach the news feed. Try again shortly.');
    } finally {
        setLoading(false);
    }
}

/* ---------- Rendering ---------- */
const ICON_SAVE = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M6 3h12v18l-6-4-6 4z"/></svg>';
const ICON_SHARE = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M16 6l-4-4-4 4M12 2v13"/></svg>';

function tagLine(item) {
    const bn = item.language === 'Bangla';
    const parts = [item.source, item.tags[0]].filter(Boolean).map(escapeHtml).join(' · ');
    const read = readArticles.has(item.url) ? '<span class="read-mark">Read</span>' : '';
    return '<div class="story-tag"><span class="lang-dot' + (bn ? ' bn' : '') + '" aria-hidden="true"></span><span class="label">' + parts + '</span>' + read + '</div>';
}
function actions(item) {
    const saved = isSaved(item.url);
    const url = escapeHtml(item.url);
    return '<div class="story-actions">'
        + '<button class="icon-btn save" data-url="' + url + '" aria-pressed="' + saved + '" aria-label="' + (saved ? 'Remove from saved' : 'Save story') + '">' + ICON_SAVE + '</button>'
        + '<button class="icon-btn share" data-url="' + url + '" aria-label="Share story">' + ICON_SHARE + '</button>'
        + '</div>';
}
function imageHtml(item, extra = '') {
    if (!item.image_url) return '';
    const guardian = /guardian/i.test(item.source) ? ' src-guardian' : '';
    return '<a class="story-img' + guardian + '" href="' + escapeHtml(item.url) + '" target="_blank" rel="noopener" data-url="' + escapeHtml(item.url) + '" tabindex="-1" aria-hidden="true">'
        + '<img src="' + escapeHtml(item.image_url) + '" alt="" loading="lazy" decoding="async">' + extra + '</a>';
}
function titleHtml(item, level = 'h3') {
    const bn = item.language === 'Bangla' ? ' bn' : '';
    return '<' + level + ' class="story-title' + bn + '"><a href="' + escapeHtml(item.url) + '" target="_blank" rel="noopener" data-url="' + escapeHtml(item.url) + '">' + escapeHtml(item.title) + '</a></' + level + '>';
}
function cardHtml(item) {
    const classes = ['story'];
    if (!item.image_url) classes.push('text-card');
    if (readArticles.has(item.url)) classes.push('is-read');
    return '<article class="' + classes.join(' ') + '" data-url="' + escapeHtml(item.url) + '">'
        + imageHtml(item)
        + '<div class="story-body">'
        + tagLine(item)
        + titleHtml(item)
        + (item.summary ? '<p class="story-snippet">' + escapeHtml(item.summary) + '</p>' : '')
        + '<div class="story-meta"><span>' + escapeHtml(relativeTime(timeOf(item))) + '</span>' + actions(item) + '</div>'
        + '</div></article>';
}
function leadHtml(items) {
    const [top, ...rest] = items;
    const cls = 'lead-main story' + (top.image_url ? '' : ' no-img') + (readArticles.has(top.url) ? ' is-read' : '');
    const stamp = '<span class="stamp">Top story</span>';
    let html = '<article class="' + cls + '" data-url="' + escapeHtml(top.url) + '">'
        + (top.image_url ? imageHtml(top, stamp) : '')
        + tagLine(top)
        + titleHtml(top, 'h2')
        + (top.summary ? '<p class="story-snippet">' + escapeHtml(top.summary) + '</p>' : '')
        + '<div class="story-meta"><span>' + escapeHtml(relativeTime(timeOf(top))) + '</span>' + actions(top) + '</div>'
        + '</article>';
    if (rest.length) {
        html += '<aside class="also" aria-label="Also leading"><h2 class="label">Also leading</h2>'
            + rest.map(item => '<article class="also-item story' + (readArticles.has(item.url) ? ' is-read' : '') + '" data-url="' + escapeHtml(item.url) + '">'
                + tagLine(item) + titleHtml(item)
                + '<div class="story-meta"><span>' + escapeHtml(relativeTime(timeOf(item))) + '</span>' + actions(item) + '</div>'
                + '</article>').join('')
            + '</aside>';
    }
    return html;
}
function renderSkeletons() {
    const one = '<div class="skeleton" aria-hidden="true"><span class="sk-img"></span><span class="sk-line"></span><span class="sk-line short"></span></div>';
    $('#stories').innerHTML = one.repeat(8);
    $('#lead').hidden = true;
}
function renderError() {
    $('#lead').hidden = true;
    $('#stories').innerHTML = '<div class="state"><h3>The feed didn\'t load</h3><p>Amer.News couldn\'t reach its news service. Check your connection and try again.</p><button class="pill" data-action="retry">Try again</button></div>';
    $('#load-more').hidden = true;
}
function emptyHtml() {
    if (view === 'saved') return '<div class="state"><h3>Nothing saved yet</h3><p>Use the bookmark on any story to keep it here. Saved stories stay on this device.</p><button class="pill" data-action="latest">Back to Latest</button></div>';
    if (searchTerm) return '<div class="state"><h3>No results for “' + escapeHtml(searchTerm) + '”</h3><p>Try a different word, or clear the search and filters.</p><button class="pill" data-action="clear-all">Clear search and filters</button></div>';
    return '<div class="state"><h3>No stories match these filters</h3><p>Widen the time range or add more sources.</p><button class="pill" data-action="clear-all">Reset filters</button></div>';
}

function render() {
    const stories = $('#stories');
    const lead = $('#lead');
    stories.className = 'stories ' + layout;
    let rest;

    if (view === 'saved') {
        lead.hidden = true;
        rest = bookmarks.map(b => normalizeArticle(b)).filter(a => a.title);
        if (sortMode === 'oldest') rest.reverse();
        $('#section-title').textContent = 'Saved';
    } else {
        const list = filteredLatest();
        // The top story is the newest story with a believable date.
        const leadPool = list.filter(a => !isFutureDated(a));
        const leadItems = !searchTerm && list.length > LEAD_COUNT && leadPool.length >= LEAD_COUNT ? leadPool.slice(0, LEAD_COUNT) : [];
        const leadUrls = new Set(leadItems.map(a => a.url));
        if (leadItems.length) {
            lead.innerHTML = leadHtml(leadItems);
            lead.hidden = false;
        } else {
            lead.hidden = true;
        }
        rest = list.filter(a => !leadUrls.has(a.url));
        if (sortMode === 'oldest') rest.reverse();
        $('#section-title').textContent = searchTerm ? 'Results' : 'Latest';
    }

    const shown = rest.slice(0, displayed);
    stories.innerHTML = shown.length ? shown.map(cardHtml).join('') : (isFetching ? stories.innerHTML : emptyHtml());

    const more = view === 'latest' && (rest.length > displayed || hasMore);
    const moreSaved = view === 'saved' && rest.length > displayed;
    $('#load-more').hidden = !(more || moreSaved) || !shown.length;
    updateCounts();
    renderChips();
    saveFirstSeen();
    $('#last-updated').textContent = lastUpdated ? 'Last updated ' + new Date(lastUpdated).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '';
}
function updateCounts() {
    const total = view === 'saved' ? bookmarks.length : filteredLatest().length;
    const all = globalData.length;
    const n = activeFilterCount();
    const countText = view === 'saved' ? total + ' saved' : (n || searchTerm ? total + ' of ' + all + ' stories' : all + ' stories');
    $('#result-count').textContent = all || view === 'saved' ? countText : '';
    $('#customise-count').textContent = filteredLatest().length + ' of ' + all;
    $('#filters-done').textContent = 'Show ' + filteredLatest().length + ' stories';
    const badge = $('#filter-badge');
    badge.hidden = !n;
    badge.textContent = n;
    $('#customise-on').textContent = n ? n + ' on' : '';
}
function renderChips() {
    const chips = [];
    if (language !== 'All') chips.push({ label: language, key: 'language' });
    if (hours) chips.push({ label: hours === 168 ? 'Last 7 days' : 'Last ' + hours + ' hours', key: 'hours' });
    if (!sources.includes('All')) {
        if (sources.length <= 2) sources.forEach(s => chips.push({ label: s, key: 'source', value: s }));
        else chips.push({ label: sources.length + ' sources', key: 'sources' });
    }
    $('#chips').innerHTML = chips.map(c => '<span class="pill">' + escapeHtml(c.label)
        + ' <button class="chip-x" data-chip="' + c.key + '"' + (c.value ? ' data-value="' + escapeHtml(c.value) + '"' : '') + ' aria-label="Remove ' + escapeHtml(c.label) + ' filter">×</button></span>').join('');
}
function renderTicker() {
    const items = globalData.slice().sort((a, b) => timeOf(b) - timeOf(a)).slice(0, 12);
    const bar = $('#ticker');
    if (!items.length) { bar.hidden = true; return; }
    bar.hidden = false;
    const run = items.map(i => '<a href="' + escapeHtml(i.url) + '" target="_blank" rel="noopener" data-url="' + escapeHtml(i.url) + '">' + escapeHtml(i.title) + '</a>').join('<span class="sep" aria-hidden="true">/</span>');
    $('#ticker-track').innerHTML = run + '<span class="sep" aria-hidden="true">/</span><span aria-hidden="true" class="ticker-dup">' + run.replace(/<a /g, '<a tabindex="-1" ') + '</span><span class="sep" aria-hidden="true">/</span>';
}

/* ---------- Customise popover ---------- */
let lastFocus = null;
const mobileQuery = matchMedia('(max-width: 720px)');
function sourceCounts() {
    const counts = {};
    globalData.forEach(a => {
        if (language !== 'All' && a.language !== language) return;
        counts[a.source] = (counts[a.source] || 0) + 1;
    });
    return counts;
}
function renderCustomise() {
    $$('#lang-seg button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.lang === language)));
    $$('#time-row button').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.hours) === hours)));
    $$('#layout-seg-mobile button, .layout-toggle button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.layout === layout)));
    const counts = sourceCounts();
    const find = $('#source-find').value.trim().toLowerCase();
    const list = MANUAL_FILTER_OPTIONS.sources
        .filter(s => language === 'All' || s.language === language)
        .filter(s => !find || s.name.toLowerCase().includes(find));
    $('#source-row').innerHTML = list.map(s => {
        const on = !sources.includes('All') && sources.includes(s.name);
        return '<button type="button" class="pill" data-source="' + escapeHtml(s.name) + '" aria-pressed="' + on + '">'
            + '<span class="lang-dot' + (s.language === 'Bangla' ? ' bn' : '') + '" aria-hidden="true"></span>' + escapeHtml(s.name)
            + (counts[s.name] ? ' <span class="cnt">' + counts[s.name] + '</span>' : '') + '</button>';
    }).join('') || '<span class="label">No source matches</span>';
    updateCounts();
}
function openCustomise() {
    const pop = $('#customise');
    lastFocus = document.activeElement;
    renderCustomise();
    pop.hidden = false;
    $('#customise-btn').setAttribute('aria-expanded', 'true');
    document.body.classList.add('customise-open');
    if (mobileQuery.matches) { $('#scrim').hidden = false; document.body.style.overflow = 'hidden'; }
    ($('#lang-seg button[aria-pressed="true"]') || $('#customise-close')).focus();
}
function closeCustomise() {
    const pop = $('#customise');
    if (pop.hidden) return;
    pop.hidden = true;
    $('#customise-btn').setAttribute('aria-expanded', 'false');
    document.body.classList.remove('customise-open');
    if (!$('#share').hidden || !$('#privacy').hidden) return;
    $('#scrim').hidden = true;
    document.body.style.overflow = '';
    if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
}
function filtersChanged() {
    persistFilters();
    displayed = PAGE_CHUNK;
    if (!$('#customise').hidden) renderCustomise();
    if (queryKey() !== feedKey) {
        render();
        fetchStories({ reason: 'filter', reset: true });
    } else {
        render();
        if (filteredLatest().length < LEAD_COUNT + PAGE_CHUNK && hasMore) fetchStories({ reason: 'more' });
    }
}
function setLayout(next) {
    layout = next;
    localStorage.setItem('newsLayout', next);
    $$('#layout-seg-mobile button, .layout-toggle button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.layout === layout)));
    render();
}
function clearAll() {
    language = 'All'; sources = ['All']; hours = 0;
    setSearch('');
    filtersChanged();
}

/* ---------- Search ---------- */
let searchDebounce;
function setSearch(term) {
    searchTerm = term.trim();
    $('#search-input').value = searchTerm;
    $('#search-chip').hidden = !searchTerm;
    $('#search-chip-term').textContent = searchTerm;
}
function runSearch(term) {
    const next = term.trim();
    if (next === searchTerm) return;
    setSearch(next);
    if (next) track('search', next.toLowerCase());
    if (view !== 'latest') setView('latest', false);
    displayed = PAGE_CHUNK;
    render();
    fetchStories({ reason: 'search', reset: true });
}
function openMobileSearch() {
    $('#topbar').classList.add('searching');
    $('#search-input').focus();
}
function closeMobileSearch() {
    $('#topbar').classList.remove('searching');
}

/* ---------- Views ---------- */
function setView(next, doRender = true) {
    view = next;
    $$('.tab').forEach(t => t.setAttribute('aria-selected', String(t.dataset.view === view)));
    $$('.bb-item[data-view]').forEach(b => b.toggleAttribute('aria-current', b.dataset.view === view));
    $$('.bb-item[data-view="' + view + '"]').forEach(b => b.setAttribute('aria-current', 'page'));
    $('#new-stories').hidden = true;
    displayed = PAGE_CHUNK;
    if (doRender) {
        render();
        window.scrollTo({ top: 0 });
    }
}

/* ---------- Share ---------- */
let shareItem = null;
const SHARE_WAYS = ['wa', 'fb', 'x', 'mail', 'copy', 'device']; // order is stored in the stats: add new ways at the end
function shareUrlFor(item) {
    return item.short_code ? SHORT_LINK_BASE + item.short_code : item.url;
}
function openShare(url, opener) {
    const item = findArticle(url);
    if (!item) return;
    shareItem = item;
    lastFocus = opener || document.activeElement;
    const link = shareUrlFor(item);
    const text = item.title;
    $('#share-headline').textContent = item.title;
    $('#share-via').textContent = 'Via ' + item.source;
    $('#share-url').value = link;
    $('#share-wa').href = 'https://wa.me/?text=' + encodeURIComponent(text + ' ' + link);
    $('#share-fb').href = 'https://www.facebook.com/sharer/sharer.php?u=' + encodeURIComponent(link);
    $('#share-x').href = 'https://x.com/intent/post?text=' + encodeURIComponent(text) + '&url=' + encodeURIComponent(link);
    $('#share-mail').href = 'mailto:?subject=' + encodeURIComponent(text) + '&body=' + encodeURIComponent(link);
    $('#share-more').hidden = !navigator.share;
    $('#share-note').textContent = item.short_code
        ? 'The link opens the original story on ' + item.source + '. Amer.News counts the click, with no cookies.'
        : 'The link opens the original story on ' + item.source + '.';
    openSheet('#share');
}
function copyText(text) {
    const done = () => toast('Link copied');
    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else fallbackCopy(text, done);
}
function fallbackCopy(text, done) {
    const input = $('#share-url');
    input.value = text;
    input.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast('Select the link and copy it'); }
}

/* ---------- Sheets (share, privacy, newsletter) ---------- */
const SHEETS = ['#share', '#privacy', '#newsletter'];
function openSheet(sel) {
    closeCustomise();
    const sheet = $(sel);
    if (!lastFocus) lastFocus = document.activeElement;
    sheet.hidden = false;
    $('#scrim').hidden = false;
    document.body.style.overflow = 'hidden';
    ($('[data-close]', sheet) || sheet).focus();
}
function closeSheets() {
    let closed = false;
    SHEETS.forEach(sel => { if (!$(sel).hidden) { $(sel).hidden = true; closed = true; } });
    if (!closed) return false;
    $('#scrim').hidden = true;
    document.body.style.overflow = '';
    if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
    lastFocus = null;
    return true;
}
function trapFocus(e) {
    const open = SHEETS.map(s => $(s)).find(el => !el.hidden) || (mobileQuery.matches && !$('#customise').hidden ? $('#customise') : null);
    if (!open || e.key !== 'Tab') return;
    const items = $$('a[href], button:not([hidden]), input, select', open).filter(el => el.offsetParent !== null);
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

/* ---------- Stats ----------
 * Our own statistics, in place of Google Analytics: https://amerhabib.com/assets/stats.js, loaded in
 * index.html (code in the amerhabib.com repository). Page views are anonymous. After "Allow", a random
 * id is kept in this browser so new and returning readers can be counted.
 */
function stats(...call) {
    (window.statsQueue = window.statsQueue || []).push(call); // sent on straight away once stats.js has loaded
}
function track(type, item, extra) { stats('track', type, item, extra); }
function trackStory(type, url, extra) {
    const a = findArticle(url);
    if (a) track(type, a.short_code, { title: a.title, source: a.source, ...extra });
}
function allowVisitorId() {
    let id = localStorage.getItem(VISITOR_KEY);
    const isNew = !id;
    if (isNew) {
        id = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
        localStorage.setItem(VISITOR_KEY, id);
    }
    stats('allow', id, isNew);
}

/* ---------- Consent ---------- */
function setConsent(value) {
    const had = localStorage.getItem(CONSENT_KEY);
    localStorage.setItem(CONSENT_KEY, value);
    $('#consent').hidden = true;
    document.body.classList.remove('consent-showing');
    if (value === 'granted') {
        allowVisitorId();
    } else {
        localStorage.removeItem(VISITOR_KEY);
        stats('forget');
    }
    if (had !== value) track('consent', value);
    syncConsentState();
}
function syncConsentState() {
    const v = localStorage.getItem(CONSENT_KEY);
    $('#consent-state').textContent = v === 'granted' ? 'Visitor ID allowed' : v === 'denied' ? 'Visitor ID off' : 'No choice yet';
}
function initConsent() {
    // Google Analytics is gone: remove the cookies it left. A "no" given back then still counts as a no.
    document.cookie.split(';').map(c => c.split('=')[0].trim()).filter(n => /^_ga/.test(n)).forEach(n => {
        document.cookie = n + '=; Max-Age=0; path=/; domain=' + location.hostname.replace(/^(www)?\.?/, '.');
        document.cookie = n + '=; Max-Age=0; path=/';
    });
    const old = localStorage.getItem(OLD_CONSENT_KEY);
    if (old) {
        if (old === 'denied' && !localStorage.getItem(CONSENT_KEY)) localStorage.setItem(CONSENT_KEY, 'denied');
        localStorage.removeItem(OLD_CONSENT_KEY);
    }
    // Browsers that send Global Privacy Control have already answered.
    if (navigator.globalPrivacyControl && !localStorage.getItem(CONSENT_KEY)) localStorage.setItem(CONSENT_KEY, 'denied');
    if (localStorage.getItem(CONSENT_KEY) === 'granted') allowVisitorId();
    if (!localStorage.getItem(CONSENT_KEY)) { $('#consent').hidden = false; document.body.classList.add('consent-showing'); }
    syncConsentState();
}

/* ---------- Events ---------- */
function bindEvents() {
    $('#theme-btn').addEventListener('click', toggleTheme);
    $('#refresh-btn').addEventListener('click', () => { track('refresh'); refreshTop(); });
    $('#ticker-pause').addEventListener('click', e => {
        const paused = $('#ticker').classList.toggle('paused');
        e.currentTarget.setAttribute('aria-pressed', String(paused));
        e.currentTarget.setAttribute('aria-label', paused ? 'Play ticker' : 'Pause ticker');
    });

    // Tabs and bottom bar
    $$('.tab, .bb-item[data-view]').forEach(b => b.addEventListener('click', () => { track('tab', b.dataset.view); setView(b.dataset.view); }));
    $('#bb-search').addEventListener('click', openMobileSearch);

    // Search
    $('#search-form').addEventListener('submit', e => { e.preventDefault(); clearTimeout(searchDebounce); runSearch($('#search-input').value); $('#search-input').blur(); });
    $('#search-input').addEventListener('input', e => {
        clearTimeout(searchDebounce);
        const v = e.target.value;
        if (v.trim().length === 0) runSearch('');
        else if (v.trim().length >= 2) searchDebounce = setTimeout(() => runSearch(v), 450);
    });
    $('#search-close').addEventListener('click', () => { closeMobileSearch(); });
    $('#search-chip-clear').addEventListener('click', () => runSearch(''));

    // Customise
    $('#customise-btn').addEventListener('click', () => $('#customise').hidden ? openCustomise() : closeCustomise());
    $('#customise-close').addEventListener('click', closeCustomise);
    $('#filters-done').addEventListener('click', closeCustomise);
    $('#sources-link').addEventListener('click', () => { window.scrollTo({ top: 0 }); openCustomise(); });
    $('#lang-seg').addEventListener('click', e => {
        const b = e.target.closest('button'); if (!b) return;
        language = b.dataset.lang;
        if (language !== 'All') sources = sources.filter(s => s === 'All' || sourceLanguage(s) === language);
        if (!sources.length) sources = ['All'];
        track('filter', 'Language: ' + language);
        filtersChanged();
    });
    $('#time-row').addEventListener('click', e => {
        const b = e.target.closest('button'); if (!b) return;
        hours = Number(b.dataset.hours);
        track('filter', hours ? 'Last ' + hours + ' hours' : 'Any time');
        filtersChanged();
    });
    $('#source-row').addEventListener('click', e => {
        const b = e.target.closest('button'); if (!b) return;
        const name = b.dataset.source;
        let next = sources.includes('All') ? [] : sources.slice();
        if (!next.includes(name)) track('filter', 'Source: ' + name);
        next = next.includes(name) ? next.filter(s => s !== name) : next.concat(name);
        sources = next.length ? next : ['All'];
        filtersChanged();
    });
    $('#sources-all').addEventListener('click', () => { sources = ['All']; filtersChanged(); });
    $('#sources-none').addEventListener('click', () => { sources = ['All']; filtersChanged(); toast('Pick one or more sources'); });
    $('#source-find').addEventListener('input', renderCustomise);
    $('#filters-reset').addEventListener('click', () => { language = 'All'; sources = ['All']; hours = 0; $('#source-find').value = ''; filtersChanged(); });
    $$('#layout-seg-mobile button, .layout-toggle button').forEach(b => b.addEventListener('click', () => { track('layout', b.dataset.layout); setLayout(b.dataset.layout); }));
    $('#sort-select').value = sortMode;
    $('#sort-select').addEventListener('change', e => {
        sortMode = e.target.value;
        localStorage.setItem('newsSort', sortMode);
        displayed = PAGE_CHUNK;
        render();
    });
    $('#chips').addEventListener('click', e => {
        const b = e.target.closest('.chip-x'); if (!b) return;
        const k = b.dataset.chip;
        if (k === 'language') language = 'All';
        if (k === 'hours') hours = 0;
        if (k === 'sources') sources = ['All'];
        if (k === 'source') { sources = sources.filter(s => s !== b.dataset.value); if (!sources.length) sources = ['All']; }
        filtersChanged();
    });

    // Stories: save, share, read, state buttons
    document.addEventListener('click', e => {
        const save = e.target.closest('.save');
        if (save) {
            const had = bookmarks.length;
            toggleSave(save.dataset.url);
            trackStory(bookmarks.length < had ? 'unsave' : 'save', save.dataset.url);
            return;
        }
        const share = e.target.closest('.share[data-url]');
        if (share) { openShare(share.dataset.url, share); return; }
        const link = e.target.closest('a[data-url]');
        if (link) { trackStory('open', link.dataset.url); markRead(link.dataset.url); return; }
        const action = e.target.closest('[data-action]');
        if (action) {
            const a = action.dataset.action;
            if (a === 'retry') fetchStories({ reason: 'refresh', reset: true });
            if (a === 'latest') setView('latest');
            if (a === 'clear-all') clearAll();
        }
    });
    document.addEventListener('auxclick', e => { const link = e.target.closest('a[data-url]'); if (!link) return; if (e.button === 1) trackStory('open', link.dataset.url); markRead(link.dataset.url); });
    // A broken image turns its card into a text card instead of leaving a gap.
    document.addEventListener('error', e => {
        const img = e.target;
        if (!(img instanceof HTMLImageElement) || !img.closest('.story-img')) return;
        const wrap = img.closest('.story-img');
        const card = img.closest('.story');
        const stamp = $('.stamp', wrap);
        wrap.remove();
        if (card && card.classList.contains('lead-main')) card.classList.add('no-img');
        else if (card && !card.classList.contains('also-item')) card.classList.add('text-card');
        if (stamp && card) card.insertAdjacentElement('afterbegin', stamp).style.position = 'static';
    }, true);

    $('#load-more').addEventListener('click', loadMore);
    $('#new-stories').addEventListener('click', showNewStories);

    // Share sheet
    const shared = how => { if (shareItem) trackStory('share', shareItem.url, { value: SHARE_WAYS.indexOf(how) }); };
    ['wa', 'fb', 'x', 'mail'].forEach(how => $('#share-' + how).addEventListener('click', () => shared(how)));
    $('#share-copy').addEventListener('click', () => { shared('copy'); copyText($('#share-url').value); });
    $('#share-more').addEventListener('click', () => {
        if (!shareItem || !navigator.share) return;
        shared('device');
        navigator.share({ title: shareItem.title, url: shareUrlFor(shareItem) }).catch(() => {});
    });
    $$('[data-close]').forEach(b => b.addEventListener('click', closeSheets));
    $('#scrim').addEventListener('click', () => { closeSheets(); closeCustomise(); });

    // Privacy and consent
    $('#privacy-link').addEventListener('click', e => { lastFocus = e.currentTarget; openSheet('#privacy'); });
    $('#consent-details').addEventListener('click', e => { lastFocus = e.currentTarget; openSheet('#privacy'); });
    $('#consent-accept').addEventListener('click', () => setConsent('granted'));
    $('#consent-decline').addEventListener('click', () => setConsent('denied'));
    $('#privacy-accept').addEventListener('click', () => { setConsent('granted'); closeSheets(); toast('Visitor ID allowed'); });
    $('#privacy-decline').addEventListener('click', () => { setConsent('denied'); closeSheets(); toast('Visitor ID turned off'); });

    // Outside click closes the desktop popover
    document.addEventListener('pointerdown', e => {
        const pop = $('#customise');
        if (pop.hidden || mobileQuery.matches) return;
        if (!e.target.closest('.popover-anchor')) closeCustomise();
    });
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
            if (closeSheets()) return;
            if (!$('#customise').hidden) { closeCustomise(); return; }
            if ($('#topbar').classList.contains('searching')) { closeMobileSearch(); return; }
        }
        trapFocus(e);
        const typing = /input|textarea|select/i.test(document.activeElement.tagName);
        if ((e.key === 'k' && (e.metaKey || e.ctrlKey)) || (e.key === '/' && !typing)) {
            e.preventDefault();
            if (mobileQuery.matches) openMobileSearch(); else $('#search-input').focus();
        }
    });
    mobileQuery.addEventListener('change', () => { closeCustomise(); updateClock(); });

    // Infinite scroll
    if ('IntersectionObserver' in window) {
        new IntersectionObserver(entries => {
            if (entries.some(en => en.isIntersecting) && !$('#load-more').hidden && !isFetching && view === 'latest') loadMore();
        }, { rootMargin: '600px 0px' }).observe($('#sentinel'));
    }

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && lastUpdated && Date.now() - lastUpdated > CACHE_TTL) checkNewStories();
    });
}
function loadMore() {
    track('more');
    const before = displayed;
    displayed += PAGE_CHUNK;
    const restCount = view === 'saved' ? bookmarks.length : Math.max(0, filteredLatest().length - LEAD_COUNT);
    if (view === 'latest' && restCount < displayed && hasMore) fetchStories({ reason: 'more' });
    else render();
    if (displayed > before) announce('More stories loaded');
}

/* ---------- Sticky offset and back to top ---------- */
function syncTopbarHeight() {
    document.documentElement.style.setProperty('--topbar-h', $('#topbar').offsetHeight + 'px');
}
function setupScrollHelpers() {
    syncTopbarHeight();
    if ('ResizeObserver' in window) new ResizeObserver(syncTopbarHeight).observe($('#topbar'));
    else window.addEventListener('resize', syncTopbarHeight);
    const btn = $('#to-top');
    let ticking = false;
    const update = () => {
        const show = window.scrollY > 800;
        btn.classList.toggle('off', !show);
        btn.tabIndex = show ? 0 : -1;
        ticking = false;
    };
    window.addEventListener('scroll', () => { if (!ticking) { ticking = true; requestAnimationFrame(update); } }, { passive: true });
    btn.addEventListener('click', () => {
        const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
        $('#feed').focus({ preventScroll: true });
    });
    update();
}

/* ---------- Newsletter ---------- */
function initNewsletter() {
    const form = document.getElementById('nl-form');
    if (!form) return;
    const email = document.getElementById('nl-email');
    const btn = document.getElementById('nl-submit');
    const status = document.getElementById('nl-status');
    // Header link, footer button and the mobile Newsletter tab all open the sign-up sheet.
    // (The footer band is hard to reach because the story list keeps loading as you scroll.)
    $$('[data-newsletter]').forEach(el => el.addEventListener('click', (e) => {
        e.preventDefault();
        lastFocus = el;
        openSheet('#newsletter');
        track('newsletter', 'open');
        if (!form.classList.contains('done')) setTimeout(() => email.focus(), 50);
    }));
    if (location.hash === '#subscribe') openSheet('#newsletter');
    const say = (text, kind) => { status.textContent = text; status.className = 'nl-status' + (kind ? ' ' + kind : ''); };
    email.addEventListener('input', () => { email.removeAttribute('aria-invalid'); if (status.classList.contains('err')) say(''); });
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (btn.getAttribute('aria-busy') === 'true') return;
        const value = email.value.trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(value)) {
            email.setAttribute('aria-invalid', 'true');
            say('Please enter a valid email address.', 'err');
            email.focus();
            return;
        }
        const data = new FormData(form);
        btn.setAttribute('aria-busy', 'true');
        btn.textContent = 'Subscribing…';
        say('');
        try {
            const res = await fetch(NEWSLETTER_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: value, frequency: data.get('frequency'), language: data.get('language'), website: data.get('website') || '' })
            });
            const out = await res.json().catch(() => ({}));
            if (!res.ok || !out.ok) throw new Error(out.error || 'Something went wrong. Please try again.');
            form.classList.add('done');
            say('Almost done. Check ' + value + ' for a confirmation link.', 'ok');
            track('signup', data.get('frequency'), { source: data.get('language') });
        } catch (err) {
            track('signup_error');
            say(err.message || 'Something went wrong. Please try again.', 'err');
        } finally {
            btn.removeAttribute('aria-busy');
            btn.textContent = 'Subscribe';
        }
    });
}

/* ---------- Start ---------- */
function init() {
    updateClock();
    setTimeout(() => { updateClock(); setInterval(updateClock, 60000); }, 60000 - (Date.now() % 60000) + 50);
    syncThemeButton();
    saveBookmarks();
    setSearch('');
    bindEvents();
    setupScrollHelpers();
    initConsent();
    initNewsletter();
    renderChips();
    if (loadCache()) {
        renderTicker();
        render();
        refreshTop();
    } else {
        feedKey = queryKey();
        fetchStories({ reason: 'initial' });
    }
    setInterval(checkNewStories, NEW_STORY_CHECK_MS);
}
init();
