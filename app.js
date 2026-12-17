'use strict';

/* =========================================================================
   Flashcards — a small Anki-style spaced repetition app.
   Data lives in localStorage; optional sync through a private GitHub gist.
   ========================================================================= */

/* ---------- constants ---------- */
const DATA_KEY = 'flashcards:data';
const LOCAL_KEY = 'flashcards:local';     // device-only: token, gist id, prefs
const GIST_FILE = 'flashcards-data.json';
const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const DAY_ROLLOVER_HOUR = 4;              // like Anki: a "day" starts at 4am
const LEARN_STEPS = [1, 10];              // minutes, for new cards
const RELEARN_MINS = 10;                  // a forgotten card comes back after 10 min, then again tomorrow
const BASE_MULT = 2.5;                    // "got it" multiplies the interval by this…
const MIN_MULT = 1.3;                     // …less for cards you often forget, but never below this
const LEARN_AHEAD = 20 * MIN;
const MAX_IVL = 36500;                    // days
const LIST_LIMIT = 300;

/* ---------- small utils ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const now = () => Date.now();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtText = (s) => esc(s).replace(/\n/g, '<br>');

/* Card text with the grammar hints in a different colour: anything in brackets, and labels
   after " · " that name a case ("· nominative", "· akuzatīvs", "· singular: genitive · plural:
   dative", '· "I" is dative'). Other " · " separators, like "he / she speaks · they speak",
   are left alone. */
const HINT_LABEL = /^(nominative|accusative|dative|genitive|singular|plural|nominatīvs|akuzatīvs|datīvs|ģenitīvs)\b|\bis (nominative|accusative|dative|genitive)\b/i;
function hintLine(line) {
  let out = line.replace(/\([^()]*\)/g, (m) => `<span class="card-hint">${m}</span>`);
  const sep = ' · ';
  for (let i = out.indexOf(sep); i !== -1; i = out.indexOf(sep, i + sep.length)) {
    const rest = out.slice(i + sep.length).replace(/<[^>]+>/g, '');
    if (HINT_LABEL.test(rest)) { out = `${out.slice(0, i)} <span class="card-hint">·${out.slice(i + 2)}</span>`; break; }
  }
  return out;
}
const fmtCard = (s) => esc(s).split('\n').map(hintLine).join('<br>');
const safeName = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'deck';

function studyDayStart(t, addDays = 0) {
  const d = new Date(t - DAY_ROLLOVER_HOUR * HOUR);
  d.setHours(DAY_ROLLOVER_HOUR, 0, 0, 0);
  if (addDays) d.setDate(d.getDate() + addDays);
  return d.getTime();
}
function studyDayKey(t = now()) {
  const d = new Date(t - DAY_ROLLOVER_HOUR * HOUR);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fmtDays(d) {
  if (d < 30) return `${d}d`;
  if (d < 365) return `${+(d / 30).toFixed(1)}mo`;
  return `${+(d / 365).toFixed(1)}y`;
}
function fmtDelay(ms) {
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / MIN))}m`;
  if (ms < DAY) return `${Math.round(ms / HOUR)}h`;
  return fmtDays(Math.round(ms / DAY));
}
function fmtAgo(t) {
  if (!t) return 'never';
  const ms = now() - t;
  if (ms < MIN) return 'just now';
  return `${fmtDelay(ms)} ago`;
}

/* ---------- state ---------- */
function emptyData() {
  return { version: 1, decks: {}, cards: {}, daily: {}, stats: {}, settings: { newPerDay: 20, updatedAt: 0 } };
}
function normalize(d) {
  const e = emptyData();
  d = d && typeof d === 'object' ? d : {};
  return {
    version: 1,
    decks: d.decks || {},
    cards: d.cards || {},
    daily: d.daily || {},
    stats: d.stats || {},
    settings: { ...e.settings, ...(d.settings || {}) },
  };
}
function loadJSON(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; } catch { return fallback; }
}

let D = normalize(loadJSON(DATA_KEY, null));
let L = { token: '', gistId: '', autoSync: true, lastSync: 0, reverse: false, ...loadJSON(LOCAL_KEY, {}) };
if (!L.device) { L.device = uid(); localStorage.setItem(LOCAL_KEY, JSON.stringify(L)); } // tells devices' review logs apart

function persist({ sync = true } = {}) {
  try {
    localStorage.setItem(DATA_KEY, JSON.stringify(D));
  } catch (e) {
    toast('Could not save — browser storage is full');
  }
  if (sync) queueSync();
}
function persistLocal() { localStorage.setItem(LOCAL_KEY, JSON.stringify(L)); }

/* ---------- selectors ---------- */
const liveDecks = () => Object.values(D.decks).filter((d) => !d.deleted)
  .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
const deckCards = (deckId) => Object.values(D.cards).filter((c) => !c.deleted && c.deckId === deckId);
const isLearning = (c) => c.state === 'learning' || c.state === 'relearning';
const newIntroducedToday = (deckId) => D.daily[`${studyDayKey()}|${deckId}`] || 0;

function deckCounts(deckId) {
  const t = now(), end = studyDayStart(t, 1);
  let nw = 0, lrn = 0, rev = 0, total = 0, review = 0, learning = 0;
  for (const c of deckCards(deckId)) {
    total++;
    if (c.state === 'new') nw++;
    else if (c.state === 'review') { review++; if (c.due <= t) rev++; }
    else { learning++; if (c.due < end) lrn++; }        // lrn = learning cards due today
  }
  const newAvail = Math.min(nw, Math.max(0, D.settings.newPerDay - newIntroducedToday(deckId)));
  return { nw, newAvail, lrn, rev, total, review, learning };
}

/* ---------- mutations ---------- */
function addDeck(name) {
  const t = now();
  const d = { id: uid(), name: name.trim(), createdAt: t, updatedAt: t };
  D.decks[d.id] = d;
  persist();
  return d;
}
function renameDeck(id, name) {
  D.decks[id] = { ...D.decks[id], name: name.trim(), updatedAt: now() };
  persist();
}
function tombstone(c, t) { return { id: c.id, deckId: c.deckId, deleted: true, updatedAt: t }; }
function deleteDeck(id) {
  const t = now();
  for (const c of deckCards(id)) D.cards[c.id] = tombstone(c, t);
  D.decks[id] = { id, name: D.decks[id].name, deleted: true, updatedAt: t };
  persist();
}
let lastCreatedAt = 0;
function makeCard(deckId, front, back, extra = {}) {
  const t = lastCreatedAt = Math.max(now(), lastCreatedAt + 1);
  const c = {
    id: uid(), deckId, front, back, createdAt: t, updatedAt: t,
    state: 'new', due: 0, interval: 0, step: 0, reps: 0, reviews: 0, lapses: 0, misses: 0,
    ...extra,
  };
  D.cards[c.id] = c;
  return c;
}
function deleteCard(id) { D.cards[id] = tombstone(D.cards[id], now()); persist(); }

/* The deck's most recent import, if it was in the last 24 hours, so it can be undone.
   Imports are tagged with an importId. Imports from before that tag existed are
   recognised by their creation times: an import creates its cards a millisecond apart,
   while cards added by hand are seconds apart. */
const IMPORT_UNDO_WINDOW = DAY;
function lastImport(deckId) {
  const cards = deckCards(deckId).sort((a, b) => b.createdAt - a.createdAt);
  const newest = cards[0];
  if (!newest || now() - newest.createdAt > IMPORT_UNDO_WINDOW) return null;
  let batch;
  if (newest.importId) {
    batch = cards.filter((c) => c.importId === newest.importId);
  } else {
    batch = [newest];
    for (let i = 1; i < cards.length && !cards[i].importId; i++) {
      if (batch[batch.length - 1].createdAt - cards[i].createdAt > 2000) break;
      batch.push(cards[i]);
    }
    if (batch.length < 3) return null;      // one hand-added card (plus its reverse) isn't an import
  }
  return { cards: batch, at: newest.createdAt, studied: batch.filter((c) => c.reps).length };
}
function undoImport(batch) {
  const t = now();
  for (const c of batch.cards) D.cards[c.id] = tombstone(c, t);
  persist();
}

/* ---------- scheduling: binary "got it" / "didn't" ----------
   New cards:     1 min → 10 min → 1 day.  A miss sends them back to the start.
   Review cards:  got it → interval × multiplier.
                  didn't → 10 min → tomorrow → back to reviews at half the old interval.
   The multiplier comes from the card's own record: the larger the share of its
   reviews you've missed, the smaller it gets. Every pass dilutes old misses, so a card
   that once gave you trouble isn't held back forever. */
function cardMultiplier(c) {
  const reviews = c.reviews ?? Math.max(0, (c.reps || 0) - 2);
  const failRate = (c.lapses || 0) / (reviews + 2);       // +2 smooths the first few reviews
  return Math.max(MIN_MULT, BASE_MULT * (1 - 0.6 * failRate));
}
function graduate(n, ivl, t) {
  n.state = 'review'; n.step = 0;
  n.interval = Math.min(MAX_IVL, Math.max(1, Math.round(ivl)));
  n.due = studyDayStart(t, n.interval);
  return n;
}
/* misses: every ✗ in normal study, at any stage (new, learning, relearning, review).
   lapses: only ✗ on cards that had graduated to reviews; that's what the scheduler uses.
   Cards from before misses existed start from their lapse count, since each lapse was a miss. */
const missCount = (c) => c.misses ?? (c.lapses || 0);
function schedule(c, pass, t = now()) {
  const n = { ...c, reps: (c.reps || 0) + 1, lastReview: t, updatedAt: t };
  delete n.ease; // left over from the old 4-button scheduler
  if (!pass) { n.misses = missCount(c) + 1; n.lastMiss = t; }

  if (c.state === 'review') {
    const ivl = Math.max(1, c.interval || 1);
    n.reviews = (c.reviews ?? Math.max(0, (c.reps || 0) - 2)) + 1;
    if (!pass) {
      n.lapses = (c.lapses || 0) + 1;
      n.interval = Math.max(1, Math.round(ivl / 2));
      n.state = 'relearning'; n.step = 0;
      n.due = t + RELEARN_MINS * MIN;
      return n;
    }
    return graduate(n, Math.max(ivl + 1, ivl * cardMultiplier(n)), t);
  }

  if (c.state === 'relearning') {
    if (!pass) { n.step = 0; n.due = t + RELEARN_MINS * MIN; return n; }
    if ((c.step || 0) === 0) { n.step = 1; n.due = studyDayStart(t, 1); return n; }
    return graduate(n, c.interval || 1, t);
  }

  // new / learning
  const step = c.state === 'new' ? 0 : Math.min(c.step || 0, LEARN_STEPS.length - 1);
  n.state = 'learning';
  if (!pass) { n.step = 0; n.due = t + LEARN_STEPS[0] * MIN; return n; }
  if (step + 1 >= LEARN_STEPS.length) return graduate(n, 1, t);
  n.step = step + 1;
  n.due = t + LEARN_STEPS[n.step] * MIN;
  return n;
}
function previewLabel(c, pass, t) {
  const n = schedule(c, pass, t);
  if (n.state === 'review') return fmtDays(n.interval);
  if (n.due >= studyDayStart(t, 1)) return fmtDays(Math.round((n.due - studyDayStart(t)) / DAY));
  return fmtDelay(n.due - t);
}

/* A shuffle that's stable for a whole study day (and the same on every device), but
   different each day: cards are ordered by a hash of their id + the day. */
function shuffleKey(id, day) {
  let h = 2166136261;
  const str = `${id}|${day}`;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  // final avalanche (murmur3 fmix32): ids and days differ only in their last characters,
  // so without this the order barely changes from one day to the next
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
function pickNext(deckId, forcedId) {
  const forced = forcedId && D.cards[forcedId];
  if (forced && !forced.deleted) return { card: forced };
  const t = now();
  const cards = deckCards(deckId);
  const byDue = (a, b) => a.due - b.due;
  const lrn = cards.filter(isLearning).sort(byDue);
  if (lrn[0] && lrn[0].due <= t) return { card: lrn[0] };
  const day = studyDayKey(t);
  const byShuffle = (a, b) => shuffleKey(a.id, day) - shuffleKey(b.id, day);
  const rev = cards.filter((c) => c.state === 'review' && c.due <= t).sort(byShuffle);
  if (rev.length) return { card: rev[0] };
  if (Math.max(0, D.settings.newPerDay - newIntroducedToday(deckId)) > 0) {
    const fresh = cards.filter((c) => c.state === 'new')
      .sort(D.settings.newOrder === 'added' ? (a, b) => a.createdAt - b.createdAt : byShuffle);
    if (fresh.length) return { card: fresh[0] };
  }
  if (lrn[0] && lrn[0].due <= t + LEARN_AHEAD) return { card: lrn[0] };
  return { card: null, waitUntil: lrn[0] && lrn[0].due < studyDayStart(t, 1) ? lrn[0].due : 0 };
}

/* ---------- merge (for sync & backup import) ---------- */
function mergeMaps(a = {}, b = {}) {
  const out = { ...a };
  for (const [id, v] of Object.entries(b)) {
    if (!out[id] || (v.updatedAt || 0) > (out[id].updatedAt || 0)) out[id] = v;
  }
  return out;
}
function pruneDaily(daily) {
  const cutoff = studyDayKey(now() - 14 * DAY);
  for (const k of Object.keys(daily)) if (k.slice(0, 10) < cutoff) delete daily[k];
  return daily;
}
function mergeData(local, remote) {
  remote = normalize(remote);
  const daily = { ...local.daily };
  for (const [k, v] of Object.entries(remote.daily)) daily[k] = Math.max(daily[k] || 0, v);
  return {
    version: 1,
    decks: mergeMaps(local.decks, remote.decks),
    cards: mergeMaps(local.cards, remote.cards),
    daily: pruneDaily(daily),
    stats: mergeMaps(local.stats, remote.stats),
    settings: (remote.settings.updatedAt || 0) > (local.settings.updatedAt || 0) ? remote.settings : local.settings,
  };
}

/* ---------- import / export ---------- */
function splitLine(line, sep) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"' && cur === '') q = true;
    else if (ch === sep) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}
function cleanField(s) {
  return s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(div|p)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
function parseImport(text, sep = 'auto') {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
    .filter((l) => l.trim() && !/^#[a-z ]+:/i.test(l));
  if (!lines.length) return [];
  if (sep === 'auto') {
    const sample = lines.slice(0, 20).join('\n');
    sep = sample.includes('\t') ? '\t' : sample.includes(';') ? ';' : ',';
  }
  return lines.map((l) => splitLine(l, sep))
    .filter((f) => f.length >= 2 && f[0].trim())
    .map((f) => ({ front: cleanField(f[0]), back: cleanField(f[1]) }))
    .filter((c) => c.front);
}
function exportDeckText(id) {
  const toField = (s) => esc(s).replace(/\n/g, '<br>').replace(/\t/g, ' ');
  const rows = deckCards(id).sort((a, b) => a.createdAt - b.createdAt)
    .map((c) => `${toField(c.front)}\t${toField(c.back)}`);
  return ['#separator:tab', '#html:true', ...rows].join('\n');
}
function download(name, text, type = 'text/plain') {
  const blob = new Blob([text], { type: `${type};charset=utf-8` });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ---------- GitHub gist sync ---------- */
/* When to sync. Every gist update counts against GitHub's limit on writes (roughly 80 a
   minute / 500 an hour), so we don't sync after every answer, only at natural break points:
     - when the app opens, or you come back to it
     - when you leave the study screen, or reach "All done"
     - when you switch away from the app
     - while studying, at most once every 5 minutes as a safety net
     - other edits (adding cards, settings): 30 seconds after the last change */
const SYNC_IDLE_DELAY = 30 * 1000;
const SYNC_MAX_GAP = 5 * 60 * 1000;
let syncTimer = null, syncing = false, syncAgain = false, dirty = false;

function setSyncStatus(s, msg = '') {
  const el = $('#sync-status');
  if (!el) return;
  el.className = s;
  el.title = msg || 'Sync now';
  el.textContent = !L.token ? '' : ({
    pending: '● unsynced', syncing: '⟳ syncing…', ok: '✓ synced', error: '⚠ sync failed', offline: 'offline',
    limited: '⏸ sync paused',
  }[s] || '');
}
const isStudyView = () => ['study', 'practice'].includes(route().view);
function scheduleSync(ms) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => { syncTimer = null; sync(); }, ms);
}
function queueSync() {
  dirty = true;
  if (!L.token || !L.autoSync) return;
  if (!syncing) setSyncStatus(now() < (L.syncBlockedUntil || 0) ? 'limited' : 'pending');
  if (isStudyView()) {
    if (!syncTimer) scheduleSync(Math.max(5000, (L.lastSync || 0) + SYNC_MAX_GAP - now()));
  } else {
    scheduleSync(SYNC_IDLE_DELAY);
  }
}
/* sync now if there's anything unsent (a natural break point) */
function flushSync() {
  if (dirty && L.token && L.autoSync) sync();
}

async function gh(path, opts = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...opts,
    cache: 'no-store',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${L.token}`,
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch { /* ignore */ }
    const remaining = res.headers.get('x-ratelimit-remaining');
    const limited = res.status === 429 || (res.status === 403 && (remaining === '0' || /rate limit/i.test(msg)));
    const err = new Error(`GitHub ${res.status}: ${msg}`);
    err.rateLimited = limited;
    if (limited) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      err.waitMs = retryAfter ? retryAfter * 1000 : remaining === '0' && reset ? reset * 1000 - now() : 0;
      err.message = 'GitHub rate limit reached';
    } else if (res.status === 401) {
      err.message = 'GitHub rejected the token (expired or wrong?)';
    } else if (res.status === 403 || res.status === 404) {
      err.message = `GitHub ${res.status}: ${msg} — check the token has Gists read/write permission`;
    }
    throw err;
  }
  return res.json();
}
async function findGist() {
  for (let page = 1; page <= 5; page++) {
    const list = await gh(`/gists?per_page=100&page=${page}`);
    const hit = list.find((g) => g.files && g.files[GIST_FILE]);
    if (hit) return hit.id;
    if (list.length < 100) break;
  }
  return '';
}
/* JSON with sorted keys, so the same data always gives the same text. Comparing this
   (not raw JSON.stringify) means we only write to the gist when something really changed. */
function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}
const timeOf = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

async function sync({ manual = false } = {}) {
  if (!L.token) { if (manual) toast('Add a GitHub token in Settings to sync'); return false; }
  if (!navigator.onLine) { setSyncStatus('offline'); return false; }
  if (now() < (L.syncBlockedUntil || 0)) {
    // GitHub asked us to wait: don't make it worse, try again when the wait is over
    const msg = `GitHub asked to pause syncing until ${timeOf(L.syncBlockedUntil)}. Your changes are saved on this device.`;
    setSyncStatus('limited', msg);
    if (manual) toast(msg);
    scheduleSync(L.syncBlockedUntil - now() + 1000);
    return false;
  }
  if (syncing) { syncAgain = true; return false; }
  clearTimeout(syncTimer); syncTimer = null;
  syncing = true; setSyncStatus('syncing');
  const wasDirty = dirty;
  try {
    if (!L.gistId) { L.gistId = await findGist(); persistLocal(); }
    let remote = null;
    if (L.gistId) {
      const g = await gh(`/gists/${encodeURIComponent(L.gistId)}`);
      const f = g.files && g.files[GIST_FILE];
      if (f) remote = JSON.parse(f.truncated ? await (await fetch(f.raw_url, { cache: 'no-store' })).text() : f.content);
    }
    if (remote) { D = mergeData(D, remote); persist({ sync: false }); }
    dirty = false;                                   // anything changed from here on is a new change
    const localText = stableStringify(D);
    if (!remote || localText !== stableStringify(remote)) {
      const files = { [GIST_FILE]: { content: localText } };
      if (L.gistId) {
        await gh(`/gists/${encodeURIComponent(L.gistId)}`, { method: 'PATCH', body: JSON.stringify({ files }) });
      } else {
        const g = await gh('/gists', {
          method: 'POST',
          body: JSON.stringify({ description: 'Flashcards app sync data (managed by the app)', public: false, files }),
        });
        L.gistId = g.id;
      }
    }
    L.lastSync = now(); L.syncBackoff = 0; L.syncBlockedUntil = 0; persistLocal();
    setSyncStatus(dirty ? 'pending' : 'ok', `Last synced ${timeOf(L.lastSync)}`);
    refreshAfterSync();
    if (manual) toast('Synced');
    return true;
  } catch (e) {
    dirty = dirty || wasDirty;
    if (e.rateLimited) {
      // wait as long as GitHub says; if it doesn't say, 1 min, then 2, 4… up to an hour
      L.syncBackoff = Math.min(HOUR, L.syncBackoff ? L.syncBackoff * 2 : MIN);
      L.syncBlockedUntil = now() + Math.max(e.waitMs || 0, L.syncBackoff);
      persistLocal();
      const msg = `GitHub asked to pause syncing until ${timeOf(L.syncBlockedUntil)}. Your changes are saved on this device.`;
      setSyncStatus('limited', msg);
      if (manual) toast(msg);
      scheduleSync(L.syncBlockedUntil - now() + 1000);
    } else {
      setSyncStatus('error', e.message);
      if (manual) toast(e.message);
    }
    return false;
  } finally {
    syncing = false;
    if (syncAgain) { syncAgain = false; if (dirty) queueSync(); }
  }
}
function refreshAfterSync() {
  const { view } = route();
  const typing = document.activeElement && document.activeElement.matches('input, textarea, select');
  if (typing || $('dialog[open]')) return;
  if (view === 'study' || view === 'practice') { if (study && !study.card) showStudy(); return; }
  if (view === 'edit' || view === 'add') return;
  render({ keepScroll: true });
}

/* ---------- toast ---------- */
let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

/* ---------- routing ---------- */
const app = $('#app');
let prevHash = '#/';
function route() {
  const [view, id] = location.hash.replace(/^#\/?/, '').split('/');
  return { view: view || 'home', id: id ? decodeURIComponent(id) : '' };
}
/* card-hint display settings live on <html> as data attributes; styles.css does the rest */
function applyDisplaySettings() {
  const root = document.documentElement;
  root.dataset.hintColor = ['blue', 'grey'].includes(D.settings.hintColor) ? D.settings.hintColor : 'amber';
  root.dataset.hintTarget = D.settings.hintTarget === 'content' ? 'content' : 'labels';
}
function render({ keepScroll = false } = {}) {
  const { view, id } = route();
  clearTimeout(waitTimer);
  applyDisplaySettings();
  // the study screen is locked to the viewport (see body.studying in styles.css)
  document.body.classList.toggle('studying', view === 'study' || view === 'practice');
  if (keepScroll) {
    // redraw in place (after a sync or a rotation) without moving the page
    const y = window.scrollY;
    renderView(view, id);
    window.scrollTo(0, y);
    return;
  }
  window.scrollTo(0, 0);
  renderView(view, id);
}
function renderView(view, id) {
  switch (view) {
    case 'study': return renderStudy(id);
    case 'practice': return renderPractice(id);
    case 'deck': return renderDeck(id);
    case 'add': return renderEdit({ deckId: id });
    case 'edit': return renderEdit({ cardId: id });
    case 'settings': return renderSettings();
    case 'stats': return renderStats();
    default: return renderHome();
  }
}
window.addEventListener('hashchange', (e) => {
  prevHash = new URL(e.oldURL).hash || '#/';
  if (/^#\/(study|practice)\//.test(prevHash) && !isStudyView()) flushSync();   // finished studying
  render();
});

const countHtml = (n, cls) => `<span class="${cls}${n ? '' : ' zero'}">${n}</span>`;

/* ---------- view: home ---------- */
function renderHome() {
  const decks = liveDecks();
  app.innerHTML = `
    <div class="row-between"><h1>Decks</h1><button class="btn" data-act="new-deck">+ Deck</button></div>
    ${decks.length ? `
      <ul class="deck-list">
        ${decks.map((d) => {
          const c = deckCounts(d.id);
          return `<li class="deck">
            <a class="deck-main" href="#/study/${d.id}">
              <span class="deck-name">${esc(d.name)}</span>
              <span class="counts">${countHtml(c.newAvail, 'c-new')}${countHtml(c.lrn, 'c-lrn')}${countHtml(c.rev, 'c-rev')}</span>
            </a>
            <a class="btn ghost small" href="#/deck/${d.id}" aria-label="Manage ${esc(d.name)}">⋯</a>
          </li>`;
        }).join('')}
      </ul>
      <p class="legend muted"><span class="c-new">■</span> new · <span class="c-lrn">■</span> learning · <span class="c-rev">■</span> due — tap a deck to study, ⋯ to add or edit cards.</p>`
    : `<div class="empty">
        <p>No decks yet.</p>
        <button class="btn primary" data-act="new-deck">Create your first deck</button>
        ${L.token ? '' : `<p class="muted">Using this on your phone and PC? Set up sync in <a href="#/settings">Settings</a> first, on both devices.</p>`}
      </div>`}`;
  $$('[data-act="new-deck"]', app).forEach((b) => b.addEventListener('click', () => {
    const name = prompt('Deck name');
    if (name && name.trim()) { const d = addDeck(name); location.hash = `#/deck/${d.id}`; }
  }));
}

/* ---------- review log (one row per study day × deck × device; rows only ever
   grow on their own device, so "newest row wins" merges cleanly across devices) ---------- */
const emptyStat = () => ({ r: 0, p: 0, rr: 0, rp: 0, n: 0, ms: 0, x: 0, xp: 0 }); // x/xp = practice answers / passes
function logReview(key, c, pass, t) {
  const s = { ...emptyStat(), ...(D.stats[key] || {}) };
  s.r++; if (pass) s.p++;                                   // all answers
  if (c.state === 'review') { s.rr++; if (pass) s.rp++; }   // answers on cards you'd already learned
  if (c.state === 'new') s.n++;                             // cards seen for the first time
  s.ms += Math.min(60 * 1000, Math.max(0, t - (study.shownAt || t)));
  s.updatedAt = t;
  D.stats[key] = s;
}
function logPractice(key, pass, t) {
  const s = { ...emptyStat(), ...(D.stats[key] || {}) };
  s.x++; if (pass) s.xp++;
  s.ms += Math.min(60 * 1000, Math.max(0, t - (study.shownAt || t)));
  s.updatedAt = t;
  D.stats[key] = s;
}

/* ---------- view: study ---------- */
let study = null;
let waitTimer = null;

function renderStudy(deckId) {
  const deck = D.decks[deckId];
  if (!deck || deck.deleted) { location.hash = '#/'; return; }
  if (!study || study.deckId !== deckId || study.mode !== 'review') {
    study = { mode: 'review', deckId, card: null, shown: false, undo: [] };
  }
  showStudy();
}

/* Practice ("grind") mode: extra rounds on cards you've already studied. It never changes
   the schedule; a miss just brings the card back a few cards later in the same round. */
const PRACTICE_ROUND = 20;
const PRACTICE_RETRY_GAP = 3;
function practicePool(deckId) {
  const studied = deckCards(deckId).filter((c) => c.state !== 'new');
  const weakness = (c) => (missCount(c) ? 0 : c.state !== 'review' ? 1 : c.interval < 7 ? 2 : 3);
  return studied
    .map((c) => ({ c, k: Math.random() }))
    .sort((a, b) => weakness(a.c) - weakness(b.c) || missCount(b.c) - missCount(a.c) || a.k - b.k)
    .map((x) => x.c);
}
function startPracticeRound() {
  const seen = study.seen || new Set();
  let pool = practicePool(study.deckId);
  const unseen = pool.filter((c) => !seen.has(c.id));
  if (unseen.length) pool = unseen; else seen.clear();   // after everything's been seen, start over
  const round = pool.slice(0, PRACTICE_ROUND).map((c) => c.id);
  round.forEach((id) => seen.add(id));
  Object.assign(study, { queue: round, roundSize: round.length, missed: new Set(), seen, undo: [] });
}
function renderPractice(deckId) {
  const deck = D.decks[deckId];
  if (!deck || deck.deleted) { location.hash = '#/'; return; }
  if (!study || study.deckId !== deckId || study.mode !== 'practice') {
    study = { mode: 'practice', deckId, card: null, shown: false, undo: [] };
    startPracticeRound();
  }
  showStudy();
}
function practiceNext() {
  while (study.queue.length) {
    const c = D.cards[study.queue[0]];
    if (c && !c.deleted) return { card: c };
    study.queue.shift();                                  // deleted meanwhile
  }
  return { card: null };
}
function showStudy(forcedId) {
  clearTimeout(waitTimer);
  const deck = D.decks[study.deckId];
  const practice = study.mode === 'practice';
  const { card, waitUntil } = practice ? practiceNext() : pickNext(study.deckId, forcedId);
  study.card = card; study.shown = false; study.shownAt = now();
  const c = deckCounts(study.deckId);
  const undoBtn = `<button class="btn ghost small" data-act="undo" ${study.undo.length ? '' : 'disabled'}>↶ Undo</button>`;

  if (!card) flushSync();                               // done for now: a natural moment to sync
  if (!card && practice) {
    const total = study.roundSize, firstTry = total - study.missed.size;
    app.innerHTML = `
      <div class="done">
        <div class="big-emoji">${total ? '💪' : '📭'}</div>
        <h1>${total ? 'Round complete' : 'Nothing to practise yet'}</h1>
        <p class="muted">${total
          ? `${firstTry} of ${total} right first time. Practice doesn't change when cards are next due.`
          : `Practice uses cards you've already studied. Study a few cards in <b>${esc(deck.name)}</b> first.`}</p>
        <div class="toolbar" style="justify-content:center">
          ${total ? '<button class="btn primary" data-act="another-round">Another round</button>' : `<a class="btn primary" href="#/study/${deck.id}">Study</a>`}
          <a class="btn" href="#/">Back to decks</a>
          ${study.undo.length ? undoBtn : ''}
        </div>
      </div>`;
    bindStudy();
    return;
  }

  if (!card) {
    app.innerHTML = `
      <div class="done">
        <div class="big-emoji">🎉</div>
        <h1>All done for now</h1>
        <p class="muted">${waitUntil
          ? `More learning cards in ${fmtDelay(waitUntil - now())} — this screen will update by itself.`
          : `You've finished <b>${esc(deck.name)}</b> for today.`}</p>
        <div class="toolbar" style="justify-content:center">
          <a class="btn primary" href="#/">Back to decks</a>
          ${practicePool(deck.id).length ? `<a class="btn" href="#/practice/${deck.id}">Keep practising</a>` : ''}
          <a class="btn" href="#/add/${deck.id}">+ Add cards</a>
          ${study.undo.length ? undoBtn : ''}
        </div>
      </div>`;
    bindStudy();
    if (waitUntil) {
      waitTimer = setTimeout(() => { if (route().view === 'study') showStudy(); },
        Math.max(1000, waitUntil - LEARN_AHEAD - now() + 500));
    }
    return;
  }

  app.innerHTML = `
    <section class="study">
      <div class="study-top">
        <a href="#/" class="btn ghost small" aria-label="Back to decks">←</a>
        <span class="deck-title">${esc(deck.name)}</span>
        ${practice
          ? `<span class="practice-pill" title="Practice doesn't change your schedule">Practice · ${study.queue.length} left</span>`
          : `<span class="counts">${countHtml(c.newAvail, 'c-new')}${countHtml(c.lrn, 'c-lrn')}${countHtml(c.rev, 'c-rev')}</span>`}
      </div>
      <div class="card-view" id="card-view">
        <span class="swipe-hint fail" aria-hidden="true">✗</span>
        <span class="swipe-hint pass" aria-hidden="true">✓</span>
        <div class="card-body">
          <div class="face front">${fmtCard(card.front)}</div>
          <div class="answer" hidden><hr><div class="face back">${fmtCard(card.back)}</div></div>
        </div>
      </div>
      <div class="study-actions" id="actions">
        <button class="btn primary big" data-act="show">Show answer</button>
      </div>
      <div class="study-foot">
        ${undoBtn}
        <a class="btn ghost small" href="#/edit/${card.id}">✎ Edit</a>
      </div>
    </section>`;
  bindStudy();
  bindSwipe($('#card-view'));
}
function bindStudy() {
  app.onclick = (e) => {
    const rate = e.target.closest('[data-pass]');
    if (rate) return answer(rate.dataset.pass === '1');
    const act = e.target.closest('[data-act]');
    if (act?.dataset.act === 'show') return reveal();
    if (act?.dataset.act === 'undo') return undo();
    if (act?.dataset.act === 'another-round') { startPracticeRound(); return showStudy(); }
    if (e.target.closest('#card-view') && !study.justSwiped) reveal();
  };
}
function reveal() {
  if (!study?.card || study.shown) return;
  study.shown = true;
  $('.answer', app).hidden = false;
  $('#card-view').classList.add('revealed');
  const t = now();
  const practice = study.mode === 'practice';
  $('#actions').innerHTML = `
    <button class="btn rate fail" data-pass="0">
      <span>✗ Didn't know</span><span class="ivl">${practice ? 'comes back soon' : previewLabel(study.card, false, t)}</span>
    </button>
    <button class="btn rate pass" data-pass="1">
      <span>✓ Got it</span><span class="ivl">${practice ? 'next card' : previewLabel(study.card, true, t)}</span>
    </button>`;
}
function answer(pass) {
  const c = study?.card;
  if (!c || !study.shown) return;
  if (study.mode === 'practice') return answerPractice(c, pass);
  const t = now();
  const key = `${studyDayKey(t)}|${c.deckId}`;
  const statsKey = `${studyDayKey(t)}|${c.deckId}|${L.device}`;
  study.undo.push({ card: { ...c }, key, prevDaily: D.daily[key], statsKey, prevStats: D.stats[statsKey] });
  if (study.undo.length > 30) study.undo.shift();
  if (c.state === 'new') D.daily[key] = (D.daily[key] || 0) + 1;
  logReview(statsKey, c, pass, t);
  D.cards[c.id] = schedule(c, pass, t);
  persist();
  showStudy();
}

function answerPractice(c, pass) {
  const t = now();
  const statsKey = `${studyDayKey(t)}|${c.deckId}|${L.device}`;
  study.undo.push({ practice: true, queue: study.queue.slice(), missed: new Set(study.missed), statsKey, prevStats: D.stats[statsKey] });
  if (study.undo.length > 30) study.undo.shift();
  logPractice(statsKey, pass, t);
  study.queue.shift();
  if (!pass) {
    study.missed.add(c.id);
    study.queue.splice(Math.min(study.queue.length, PRACTICE_RETRY_GAP), 0, c.id);
  }
  persist();
  showStudy();
}

/* swipe right = got it, left = didn't know (only once the answer is showing) */
function bindSwipe(el) {
  if (!el) return;
  let startX = 0, startY = 0, dx = 0, tracking = false, horizontal = null;
  const threshold = () => Math.min(120, el.offsetWidth * 0.3);
  const setDrag = (x) => {
    const p = Math.max(-1, Math.min(1, x / threshold()));
    el.style.transform = `translateX(${x}px) rotate(${x / 25}deg)`;
    el.style.setProperty('--pass', Math.max(0, p).toFixed(2));
    el.style.setProperty('--fail', Math.max(0, -p).toFixed(2));
  };
  const reset = () => {
    el.classList.remove('dragging');
    el.style.transform = '';
    el.style.setProperty('--pass', 0);
    el.style.setProperty('--fail', 0);
  };
  el.addEventListener('pointerdown', (e) => {
    if (!study.shown || e.button > 0) return;
    tracking = true; horizontal = null; dx = 0;
    startX = e.clientX; startY = e.clientY;
  });
  el.addEventListener('pointermove', (e) => {
    if (!tracking) return;
    const x = e.clientX - startX, y = e.clientY - startY;
    if (horizontal === null && Math.hypot(x, y) > 8) {
      horizontal = Math.abs(x) > Math.abs(y);
      if (!horizontal) { tracking = false; return; }   // let vertical scrolling happen
      el.setPointerCapture(e.pointerId);
      el.classList.add('dragging');
    }
    if (horizontal) { dx = x; setDrag(dx); }
  });
  const end = () => {
    if (!tracking) return;
    tracking = false;
    if (!horizontal) return;
    study.justSwiped = true;
    setTimeout(() => { study.justSwiped = false; }, 50);
    if (Math.abs(dx) < threshold()) { reset(); return; }
    const pass = dx > 0;
    el.classList.remove('dragging');
    el.classList.add('fly');
    setDrag((pass ? 1 : -1) * window.innerWidth * 1.1);
    setTimeout(() => answer(pass), 160);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', () => { tracking = false; reset(); });
}
function undo() {
  const u = study?.undo.pop();
  if (!u) return;
  if (u.practice) {
    study.queue = u.queue; study.missed = u.missed;
    D.stats[u.statsKey] = { ...emptyStat(), ...(u.prevStats || {}), updatedAt: now() };
    persist();
    return showStudy();
  }
  D.cards[u.card.id] = { ...u.card, updatedAt: now() };
  if (u.prevDaily === undefined) delete D.daily[u.key]; else D.daily[u.key] = u.prevDaily;
  D.stats[u.statsKey] = { ...emptyStat(), ...(u.prevStats || {}), updatedAt: now() };
  persist();
  showStudy(u.card.id);
}
document.addEventListener('keydown', (e) => {
  if (!['study', 'practice'].includes(route().view) || !study) return;
  if (e.target.closest && e.target.closest('input, textarea, select')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === ' ' || e.key === 'Enter') {
    if (!study.card) return;
    e.preventDefault();
    reveal();
  } else if (study.shown && (e.key === 'ArrowLeft' || e.key === '1')) {
    e.preventDefault(); answer(false);
  } else if (study.shown && (e.key === 'ArrowRight' || e.key === '2')) {
    e.preventDefault(); answer(true);
  } else if (e.key === 'u') {
    undo();
  }
});

/* ---------- view: deck (browse / manage) ---------- */
function renderDeck(deckId) {
  const deck = D.decks[deckId];
  if (!deck || deck.deleted) { location.hash = '#/'; return; }
  const c = deckCounts(deckId);
  app.innerHTML = `
    <a href="#/" class="btn ghost small">← Decks</a>
    <h1>${esc(deck.name)}</h1>
    <div class="stats">
      <span>${c.total} cards</span><span class="c-new">${c.nw} new</span>
      <span class="c-lrn">${c.learning} learning</span>
      <span>${c.review} in review</span><span class="c-rev">${c.rev} due</span>
    </div>
    <div class="toolbar">
      <a class="btn primary" href="#/study/${deck.id}">Study</a>
      <a class="btn" href="#/practice/${deck.id}">Practice</a>
      <a class="btn" href="#/add/${deck.id}">+ Add card</a>
      <button class="btn" data-act="import">Import</button>
      <button class="btn" data-act="export">Export</button>
      <button class="btn ghost" data-act="rename">Rename</button>
      <button class="btn ghost danger" data-act="delete">Delete</button>
      ${lastImport(deck.id) ? (() => { const li = lastImport(deck.id); return `<button class="btn ghost danger" data-act="undo-import">↶ Undo last import (${li.cards.length} card${li.cards.length === 1 ? '' : 's'}, ${timeOf(li.at)})</button>`; })() : ''}
    </div>
    <input type="search" id="search" placeholder="Search cards" aria-label="Search cards">
    <p class="muted" id="list-note"></p>
    <ul class="card-list" id="card-list"></ul>

    <dialog id="import-dialog">
      <form method="dialog" id="import-form">
        <h2>Import cards</h2>
        <p class="hint">One card per line: <code>front[TAB]back</code>. Semicolon or comma separated also works.
          From Anki: <i>File → Export → Notes in Plain Text</i>.</p>
        <label>File <input type="file" name="file" accept=".txt,.tsv,.csv,text/plain,text/csv"></label>
        <label>…or paste <textarea name="text" rows="6" placeholder="labdien&#9;good afternoon"></textarea></label>
        <label>Separator
          <select name="sep">
            <option value="auto">Detect automatically</option>
            <option value="&#9;">Tab</option><option value=";">Semicolon</option><option value=",">Comma</option>
          </select>
        </label>
        <label class="check"><input type="checkbox" name="reverse"> Also add reversed cards (back → front)</label>
        <label class="check"><input type="checkbox" name="dedupe" checked> Skip cards whose front already exists</label>
        <p class="hint" id="import-preview"></p>
        <div class="toolbar">
          <button class="btn primary" value="import" id="import-go" disabled>Import</button>
          <button class="btn ghost" value="cancel" formnovalidate>Cancel</button>
        </div>
      </form>
    </dialog>`;

  const list = $('#card-list'), note = $('#list-note');
  const all = deckCards(deckId).sort((a, b) => b.createdAt - a.createdAt);
  const status = (card) => {
    const t = now();
    if (card.state === 'new') return 'new';
    if (card.due <= t) return 'due';
    return `in ${fmtDelay(card.due - t)}`;
  };
  const drawList = () => {
    const q = $('#search').value.trim().toLowerCase();
    const hits = q ? all.filter((x) => `${x.front}\n${x.back}`.toLowerCase().includes(q)) : all;
    list.innerHTML = hits.slice(0, LIST_LIMIT).map((x) => `
      <li><a href="#/edit/${x.id}">
        <span class="cl-text"><div class="cl-front">${fmtCard(x.front)}</div><div class="cl-back">${fmtCard(x.back)}</div></span>
        <span class="badge">${status(x)}</span>
      </a></li>`).join('');
    note.textContent = !all.length ? 'No cards yet — add some or import a list.'
      : hits.length > LIST_LIMIT ? `Showing ${LIST_LIMIT} of ${hits.length} — search to narrow down.`
      : q ? `${hits.length} match${hits.length === 1 ? '' : 'es'}` : '';
  };
  drawList();
  $('#search').addEventListener('input', drawList);

  app.onclick = (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'rename') {
      const name = prompt('Rename deck', deck.name);
      if (name && name.trim()) { renameDeck(deckId, name); renderDeck(deckId); }
    } else if (act === 'delete') {
      if (confirm(`Delete "${deck.name}" and its ${c.total} cards? This can't be undone.`)) {
        deleteDeck(deckId); location.hash = '#/';
      }
    } else if (act === 'export') {
      if (!c.total) return toast('Nothing to export');
      download(`${safeName(deck.name)}.txt`, exportDeckText(deckId));
    } else if (act === 'import') {
      openImport(deckId);
    } else if (act === 'undo-import') {
      const li = lastImport(deckId);
      if (!li) return;
      const n = li.cards.length;
      const note = li.studied
        ? `${li.studied} of them ${li.studied === 1 ? 'has' : 'have'} already been studied, and that progress will be lost.`
        : 'None of them have been studied yet.';
      if (confirm(`Remove the ${n} cards imported at ${timeOf(li.at)}? ${note} Your other cards aren't affected.`)) {
        undoImport(li);
        toast(`Removed ${n} card${n === 1 ? '' : 's'}`);
        renderDeck(deckId);
      }
    }
  };
}
function openImport(deckId) {
  const dlg = $('#import-dialog'), form = $('#import-form');
  let parsed = [];
  const update = async () => {
    const file = form.file.files[0];
    const text = file ? await file.text() : form.text.value;
    parsed = parseImport(text, form.sep.value);
    $('#import-preview').innerHTML = parsed.length
      ? `${parsed.length} card${parsed.length === 1 ? '' : 's'} found. First: <b>${esc(parsed[0].front)}</b> → ${esc(parsed[0].back)}`
      : (text.trim() ? 'No cards recognised — check the separator.' : '');
    $('#import-go').disabled = !parsed.length;
  };
  form.oninput = update;
  form.onchange = update;
  dlg.onclose = () => {
    if (dlg.returnValue !== 'import' || !parsed.length) return;
    const existing = new Set(deckCards(deckId).map((x) => x.front.trim().toLowerCase()));
    const importId = uid();
    let added = 0;
    for (const p of parsed) {
      const pairs = [[p.front, p.back]];
      if (form.reverse.checked && p.back) pairs.push([p.back, p.front]);
      for (const [f, b] of pairs) {
        const k = f.trim().toLowerCase();
        if (form.dedupe.checked && existing.has(k)) continue;
        existing.add(k);
        makeCard(deckId, f, b, { importId }); added++;
      }
    }
    persist();
    toast(`Imported ${added} card${added === 1 ? '' : 's'}`);
    renderDeck(deckId);
  };
  dlg.returnValue = '';
  dlg.showModal();
}

/* ---------- view: add / edit card ---------- */
function renderEdit({ deckId, cardId }) {
  const card = cardId ? D.cards[cardId] : null;
  if (cardId && (!card || card.deleted)) { location.hash = '#/'; return; }
  const decks = liveDecks();
  const currentDeck = card ? card.deckId : deckId;
  if (!decks.length || !D.decks[currentDeck] || D.decks[currentDeck].deleted) { location.hash = '#/'; return; }
  const back = () => { location.hash = prevHash && !prevHash.startsWith('#/edit') && !prevHash.startsWith('#/add') ? prevHash : `#/deck/${currentDeck}`; };

  app.innerHTML = `
    <h1>${card ? 'Edit card' : 'Add cards'}</h1>
    <form id="card-form" autocomplete="off">
      <label>Deck
        <select name="deck">${decks.map((d) => `<option value="${d.id}" ${d.id === currentDeck ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}</select>
      </label>
      <label>Front <textarea name="front" rows="3" required>${esc(card?.front)}</textarea></label>
      <label>Back <textarea name="back" rows="3">${esc(card?.back)}</textarea></label>
      ${card ? '' : `<label class="check"><input type="checkbox" name="reverse" ${L.reverse ? 'checked' : ''}> Also add reversed card (back → front)</label>`}
      <div class="toolbar">
        <button class="btn primary" type="submit">${card ? 'Save' : 'Add'}</button>
        <button class="btn ghost" type="button" data-act="done">${card ? 'Cancel' : 'Done'}</button>
        ${card ? '<button class="btn ghost danger" type="button" data-act="delete">Delete</button>' : ''}
      </div>
      <p class="hint">${card
        ? `Reviewed ${card.reps || 0}× · ${card.state === 'new' ? 'not studied yet' : card.state === 'review' ? `interval ${fmtDays(card.interval || 1)}` : 'still learning'}${missCount(card) ? ` · missed ${missCount(card)}×` : ''}${card.lapses ? ` · forgotten after learning ${card.lapses}×` : ''}`
        : 'Tip: Ctrl+Enter adds the card. Line breaks are kept.'}</p>
      ${card && card.state !== 'new' ? '<button class="btn ghost small" type="button" data-act="reset">Reset progress (make it new again)</button>' : ''}
    </form>`;

  const form = $('#card-form');
  if (!card) form.front.focus();
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const front = form.front.value.trim(), backText = form.back.value.trim(), deck = form.deck.value;
    if (!front) return;
    if (card) {
      D.cards[card.id] = { ...D.cards[card.id], front, back: backText, deckId: deck, updatedAt: now() };
      persist();
      toast('Saved');
      back();
    } else {
      makeCard(deck, front, backText);
      L.reverse = form.reverse.checked; persistLocal();
      if (form.reverse.checked && backText) makeCard(deck, backText, front);
      persist();
      toast(form.reverse.checked && backText ? 'Added 2 cards' : 'Added');
      form.front.value = ''; form.back.value = '';
      form.front.focus();
    }
  });
  app.onclick = (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'done') back();
    else if (act === 'delete' && confirm('Delete this card?')) { deleteCard(card.id); toast('Deleted'); back(); }
    else if (act === 'reset' && confirm('Reset this card to new?')) {
      D.cards[card.id] = { ...D.cards[card.id], state: 'new', due: 0, interval: 0, step: 0, reviews: 0, lapses: 0, misses: 0, lastMiss: 0, updatedAt: now() };
      persist(); toast('Reset'); renderEdit({ cardId });
    }
  };
}

/* ---------- view: stats ---------- */
const MATURE_DAYS = 21;
let statsView = { deck: '', range: 30 };

function dayStartOffset(i) { return studyDayStart(now(), i); }               // i = 0 today, -1 yesterday…
function dayKeyOffset(i) { return studyDayKey(dayStartOffset(i) + 6 * HOUR); }
function shortDate(t) { return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); }
function pct(a, b) { return b ? Math.round((a / b) * 100) : null; }
function fmtMins(ms) { if (ms > 0 && ms < MIN) return '<1 min'; const m = Math.round(ms / MIN); return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`; }

function collectStats(deckId) {
  const deckIds = new Set(deckId ? [deckId] : liveDecks().map((d) => d.id));
  const byDay = {};
  const perDeck = {};
  for (const [k, s] of Object.entries(D.stats)) {
    const [day, dId] = k.split('|');
    if (!deckIds.has(dId)) continue;
    const a = (byDay[day] ||= emptyStat());
    for (const f of Object.keys(a)) a[f] += s[f] || 0;
    if (day >= dayKeyOffset(-29)) {
      const pd = (perDeck[dId] ||= emptyStat());
      for (const f of Object.keys(pd)) pd[f] += s[f] || 0;
    }
  }
  const t = now(), today0 = dayStartOffset(0), tomorrow0 = dayStartOffset(1);
  const states = { new: 0, learning: 0, young: 0, mature: 0 };
  const forecast = Array(14).fill(0);
  const hard = [];
  for (const c of Object.values(D.cards)) {
    if (c.deleted || !deckIds.has(c.deckId)) continue;
    if (c.state === 'new') { states.new++; continue; }
    if (c.state === 'review') states[(c.interval || 0) >= MATURE_DAYS ? 'mature' : 'young']++;
    else states.learning++;
    const d = c.due < tomorrow0 ? 0 : Math.round((studyDayStart(c.due) - today0) / DAY);
    if (d < 14) forecast[Math.max(0, d)]++;
    if (missCount(c)) hard.push(c);
  }
  hard.sort((a, b) => missCount(b) - missCount(a) || (b.lastMiss || b.lastReview || 0) - (a.lastMiss || a.lastReview || 0));

  let streak = 0;
  const studied = (i) => { const d = byDay[dayKeyOffset(i)]; return d && (d.r || d.x); };
  for (let i = studied(0) ? 0 : -1; studied(i); i--) streak++;
  const sum = (from) => {
    const a = emptyStat();
    for (let i = from; i <= 0; i++) { const s = byDay[dayKeyOffset(i)]; if (s) for (const f of Object.keys(a)) a[f] += s[f]; }
    return a;
  };
  return { byDay, perDeck, states, forecast, hard: hard.slice(0, 10), streak, today: { ...emptyStat(), ...(byDay[dayKeyOffset(0)] || {}) }, last30: sum(-29), hasHistory: Object.keys(byDay).length > 0 };
}

function niceStep(max, ticks = 4) {
  const raw = max / ticks, mag = 10 ** Math.floor(Math.log10(raw || 1));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => raw <= s) || 10 * mag;
  return Math.max(1, step);
}
function topRounded(x, y, w, h, r) {
  if (h <= 0) return '';
  r = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}
/* stacked bar chart: series drawn bottom→top; tip(i) returns tooltip HTML for column i */
function drawBars(host, { labels, series, tip, summary }) {
  const W = Math.max(260, host.clientWidth - 16), H = 170, padL = 30, padR = 4, padT = 10, padB = 24;
  const n = labels.length;
  const totals = labels.map((_, i) => series.reduce((s, x) => s + x.values[i], 0));
  const step = niceStep(Math.max(1, ...totals));
  const top = Math.max(step, Math.ceil(Math.max(1, ...totals) / step) * step);
  const y = (v) => padT + (H - padT - padB) * (1 - v / top);
  const slot = (W - padL - padR) / n, bw = Math.max(2, Math.min(28, slot * 0.7));
  const every = Math.ceil(n / 6);
  let g = '';
  for (let v = 0; v <= top; v += step) {
    g += `<line x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" class="grid${v === 0 ? ' base' : ''}"/>`;
    g += `<text x="${padL - 6}" y="${y(v) + 4}" text-anchor="end" class="tick">${v}</text>`;
  }
  labels.forEach((lab, i) => {
    const x = padL + slot * i + (slot - bw) / 2;
    let acc = 0;
    const live = series.filter((s) => s.values[i] > 0);
    live.forEach((s, j) => {
      const v = s.values[i], y0 = y(acc), y1 = y(acc + v);
      const h = Math.max(0, y0 - y1 - (j > 0 ? 2 : 0));      // 2px gap between stacked segments
      const isTop = j === live.length - 1;
      g += isTop
        ? `<path d="${topRounded(x, y1, bw, h, 4)}" fill="${s.color}"/>`
        : `<rect x="${x}" y="${y1}" width="${bw}" height="${h}" fill="${s.color}"/>`;
      acc += v;
    });
    if ((n - 1 - i) % every === 0) {
      const last = i === n - 1;   // keep the right-most label inside the chart
      g += `<text x="${last ? W - padR : x + bw / 2}" y="${H - 6}" text-anchor="${last ? 'end' : 'middle'}" class="tick">${lab}</text>`;
    }
  });
  host.innerHTML = `
    <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(summary)}">
      ${g}<rect class="hover-band" x="0" y="${padT}" width="${slot}" height="${H - padT - padB}" visibility="hidden"/>
    </svg>
    <div class="viz-tip" hidden></div>`;
  const svg = $('svg', host), band = $('.hover-band', host), tipEl = $('.viz-tip', host);
  const show = (e) => {
    const r = svg.getBoundingClientRect();
    const i = Math.floor(((e.clientX - r.left) * (W / r.width) - padL) / slot);   // svg may be scaled
    if (i < 0 || i >= n) return hide();
    band.setAttribute('x', padL + slot * i);
    band.setAttribute('visibility', 'visible');
    tipEl.innerHTML = tip(i);
    tipEl.hidden = false;
    const tx = Math.min(Math.max(8, padL + slot * (i + 0.5) - tipEl.offsetWidth / 2), W - tipEl.offsetWidth - 4);
    tipEl.style.left = `${tx}px`;
  };
  const hide = () => { band.setAttribute('visibility', 'hidden'); tipEl.hidden = true; };
  svg.addEventListener('pointermove', show);
  svg.addEventListener('pointerdown', show);
  svg.addEventListener('pointerleave', hide);
}

function renderStats() {
  const decks = liveDecks();
  if (statsView.deck && !decks.some((d) => d.id === statsView.deck)) statsView.deck = '';
  const S = collectStats(statsView.deck);
  const total = S.states.new + S.states.learning + S.states.young + S.states.mature;
  const recall = pct(S.last30.rp, S.last30.rr);
  const stateList = [
    { key: 'new', label: 'New', hint: 'not studied yet' },
    { key: 'learning', label: 'Learning', hint: 'in the short steps' },
    { key: 'young', label: 'Young', hint: `interval under ${MATURE_DAYS} days` },
    { key: 'mature', label: 'Mature', hint: `interval ${MATURE_DAYS}+ days` },
  ];
  const range = statsView.range;                       // 7 | 30 | 90 | 'all'
  // how many days the chart covers; "all" starts at your first study day (at least a week)
  const firstDay = Object.keys(S.byDay).sort()[0];
  const sinceFirst = firstDay ? Math.round((dayStartOffset(0) - new Date(`${firstDay}T${String(DAY_ROLLOVER_HOUR).padStart(2, '0')}:00:00`).getTime()) / DAY) + 1 : 0;
  const span = range === 'all' ? Math.max(7, sinceFirst) : range;
  const weekly = span > 120;                           // past ~4 months, one bar per week stays readable
  const rangeText = range === 'all' ? 'all time' : `the last ${range} days`;
  // time on cards (capped at a minute per answer, practice included)
  const totalMs = Object.values(S.byDay).reduce((a, d) => a + d.ms, 0);
  let rangeMs = 0;
  for (let i = -(span - 1); i <= 0; i++) rangeMs += S.byDay[dayKeyOffset(i)]?.ms || 0;

  app.innerHTML = `
    <a href="#/" class="btn ghost small">← Decks</a>
    <div class="row-between"><h1>Stats</h1></div>
    <div class="filters">
      <select id="stats-deck" aria-label="Deck">
        <option value="">All decks</option>
        ${decks.map((d) => `<option value="${d.id}" ${d.id === statsView.deck ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}
      </select>
      <div class="seg" role="group" aria-label="Time range">
        ${[7, 30, 90, 'all'].map((r) => `<button class="${r === range ? 'on' : ''}" data-range="${r}" aria-pressed="${r === range}">${r === 'all' ? 'All' : `${r}d`}</button>`).join('')}
      </div>
    </div>

    <div class="tiles">
      <div class="tile"><div class="tile-num">${S.streak}</div><div class="tile-label">day streak</div></div>
      <div class="tile"><div class="tile-num">${S.today.r + S.today.x}</div><div class="tile-label">answered today${S.today.x ? ` · ${S.today.x} practice` : ''}${S.today.ms ? ` · ${fmtMins(S.today.ms)}` : ''}</div></div>
      <div class="tile"><div class="tile-num">${recall === null ? '–' : `${recall}%`}</div><div class="tile-label">recall, last 30 days${S.last30.rr ? ` · ${S.last30.rr} reviews` : ''}</div></div>
      <div class="tile"><div class="tile-num">${S.states.mature}</div><div class="tile-label">mature cards of ${total}</div></div>
      <div class="tile tile-wide"><div class="tile-num">${totalMs ? fmtMins(totalMs) : '0 min'}</div><div class="tile-label">time studied in total${rangeMs && rangeMs !== totalMs ? ` · ${fmtMins(rangeMs)} in ${rangeText}` : ''}</div></div>
    </div>
    ${S.hasHistory ? '' : `<p class="hint">Review history starts with your next study session. Card counts and the forecast below already use all your cards.</p>`}

    <h2>Cards</h2>
    <div class="statebar" role="img" aria-label="${stateList.map((s) => `${s.label} ${S.states[s.key]}`).join(', ')}">
      ${total ? stateList.filter((s) => S.states[s.key]).map((s) => `<span class="seg-${s.key}" style="flex:${S.states[s.key]}" title="${s.label}: ${S.states[s.key]}"></span>`).join('') : '<span class="seg-empty" style="flex:1"></span>'}
    </div>
    <ul class="legend-list">
      ${stateList.map((s) => `<li><span class="swatch seg-${s.key}"></span><b>${S.states[s.key]}</b> ${s.label} <span class="muted">— ${s.hint}</span></li>`).join('')}
    </ul>

    <h2>Answers per ${weekly ? 'week' : 'day'}</h2>
    <ul class="legend-list inline">
      <li><span class="swatch pass"></span>✓ Got it</li>
      <li><span class="swatch fail"></span>✗ Didn't know</li>
      <li><span class="swatch practice"></span>Practice</li>
    </ul>
    <div class="chart" id="chart-reviews"></div>
    <details class="table-view" ${statsView.tableOpen ? 'open' : ''}><summary>Show as table</summary><div id="table-reviews"></div></details>

    <h2>Due in the next 14 days</h2>
    <div class="chart" id="chart-forecast"></div>

    ${decks.length > 1 && !statsView.deck ? `
      <h2>By deck</h2>
      <div class="table-wrap"><table class="data">
        <thead><tr><th>Deck</th><th>Cards</th><th>Due</th><th>Mature</th><th>Recall 30d</th></tr></thead>
        <tbody>${decks.map((d) => {
          const c = deckCounts(d.id), sub = collectStats(d.id), pd = S.perDeck[d.id];
          const r = pd ? pct(pd.rp, pd.rr) : null;
          return `<tr><td>${esc(d.name)}</td><td>${c.total}</td><td>${c.rev + c.lrn}</td><td>${sub.states.mature}</td><td>${r === null ? '–' : `${r}%`}</td></tr>`;
        }).join('')}</tbody>
      </table></div>` : ''}

    <h2>Most missed</h2>
    ${S.hard.length ? `<ul class="card-list">${S.hard.map((c) => `
      <li><a href="#/edit/${c.id}">
        <span class="cl-text"><div class="cl-front">${fmtCard(c.front)}</div><div class="cl-back">${fmtCard(c.back)}</div></span>
        <span class="badge">✗ ${missCount(c)}×</span>
      </a></li>`).join('')}</ul>`
    : '<p class="hint">Nothing yet. Cards you answer ✗ while studying will show up here.</p>'}`;

  // answers per day
  // one row per day, or per week (ending today) for long ranges
  const size = weekly ? 7 : 1;
  const rows = [];
  for (let end = 0; end > -span; end -= size) {
    const s = emptyStat();
    const first = Math.max(-(span - 1), end - size + 1);
    for (let i = first; i <= end; i++) {
      const d = S.byDay[dayKeyOffset(i)];
      if (d) for (const f of Object.keys(s)) s[f] += d[f] || 0;
    }
    rows.unshift({ t: dayStartOffset(first), tEnd: dayStartOffset(end), s });
  }
  const rowLabel = (r, k, long) => {
    if (!weekly) return k === rows.length - 1 ? 'Today' : shortDate(r.t);
    return long ? `${shortDate(r.t)} – ${k === rows.length - 1 ? 'today' : shortDate(r.tEnd)}` : shortDate(r.t);
  };
  const css = getComputedStyle(document.documentElement);
  const col = (v) => css.getPropertyValue(v).trim();
  drawBars($('#chart-reviews'), {
    labels: rows.map((r, k) => rowLabel(r, k, false)),
    series: [
      { name: 'Got it', color: col('--viz-pass'), values: rows.map((r) => r.s.p) },
      { name: "Didn't know", color: col('--viz-fail'), values: rows.map((r) => r.s.r - r.s.p) },
      { name: 'Practice', color: col('--viz-practice'), values: rows.map((r) => r.s.x) },
    ],
    summary: `Answers per ${weekly ? 'week' : 'day'} over ${rangeText}: ${rows.reduce((a, r) => a + r.s.r + r.s.x, 0)} in total`,
    tip: (k) => {
      const { t, s } = rows[k];
      const parts = [];
      if (s.r) parts.push(`✓ ${s.p} got it`, `✗ ${s.r - s.p} didn't know`);
      if (s.n) parts.push(`${s.n} new`);
      if (s.x) parts.push(`${s.x} practice (${s.xp} right)`);
      if (s.ms) parts.push(fmtMins(s.ms));
      return `<b>${rowLabel(rows[k], k, true)}</b><br>${parts.length ? parts.join('<br>') : 'No study'}`;
    },
  });
  const studiedRows = rows.filter((r) => r.s.r || r.s.x).reverse();
  // compact columns so it fits a phone in portrait; .table-wrap scrolls sideways if it still doesn't
  $('#table-reviews').innerHTML = studiedRows.length ? `<div class="table-wrap"><table class="data"><thead><tr>
      <th>${weekly ? 'Week' : 'Day'}</th><th title="Got it">✓</th><th title="Didn't know">✗</th><th>New</th><th title="Practice answers">Practice</th><th>Time</th>
    </tr></thead><tbody>${
    studiedRows.map((r) => `<tr><td>${rowLabel(r, rows.indexOf(r), true)}</td><td>${r.s.p}</td><td>${r.s.r - r.s.p}</td><td>${r.s.n}</td><td>${r.s.x}</td><td>${fmtMins(r.s.ms)}</td></tr>`).join('')
  }</tbody></table></div>` : '<p class="hint">No study days in this range yet.</p>';

  // forecast
  drawBars($('#chart-forecast'), {
    labels: S.forecast.map((_, i) => (i === 0 ? 'Today' : i === 1 ? 'Tmrw' : shortDate(dayStartOffset(i)))),
    series: [{ name: 'Due', color: col('--viz-due'), values: S.forecast }],
    summary: `Cards due over the next 14 days: ${S.forecast.join(', ')}`,
    tip: (i) => `<b>${i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : shortDate(dayStartOffset(i))}</b><br>${S.forecast[i]} due${i === 0 ? ' (incl. overdue)' : ''}`,
  });

  $('#stats-deck').addEventListener('change', (e) => { statsView.deck = e.target.value; renderStats(); });
  $('.table-view').addEventListener('toggle', (e) => { statsView.tableOpen = e.target.open; });
  app.onclick = (e) => {
    const r = e.target.closest('[data-range]');
    if (r) { statsView.range = r.dataset.range === 'all' ? 'all' : +r.dataset.range; renderStats(); }
  };
}
let statsResizeTimer, lastWidth = window.innerWidth;
window.addEventListener('resize', () => {
  // Only redraw for real width changes (e.g. rotating the phone). On iPhone, scrolling
  // shows/hides Safari's toolbar, which fires height-only resizes; redrawing on those
  // made the page jump while scrolling.
  if (window.innerWidth === lastWidth) return;
  lastWidth = window.innerWidth;
  clearTimeout(statsResizeTimer);
  statsResizeTimer = setTimeout(() => { if (route().view === 'stats') render({ keepScroll: true }); }, 150);
});

/* ---------- view: settings ---------- */
function renderSettings() {
  app.innerHTML = `
    <a href="#/" class="btn ghost small">← Decks</a>
    <h1>Settings</h1>

    <h2>Card hints</h2>
    <div class="panel">
      <label>Highlight colour
        <select id="hint-color">
          <option value="amber" ${!['blue', 'grey'].includes(D.settings.hintColor) ? 'selected' : ''}>Amber</option>
          <option value="blue" ${D.settings.hintColor === 'blue' ? 'selected' : ''}>Blue</option>
          <option value="grey" ${D.settings.hintColor === 'grey' ? 'selected' : ''}>Light grey</option>
        </select>
      </label>
      <label>What gets the colour
        <select id="hint-target">
          <option value="labels" ${D.settings.hintTarget !== 'content' ? 'selected' : ''}>Grammar labels</option>
          <option value="content" ${D.settings.hintTarget === 'content' ? 'selected' : ''}>Card words</option>
        </select>
        <span class="hint">Grammar labels are the brackets and case names, like (informal) and · accusative.</span>
      </label>
      <div class="hint-preview" aria-label="Preview">
        <div class="face">${fmtCard('jūs būsiet (jūs būsit)')}</div>
        <div class="face">${fmtCard('your jacket (informal) · accusative')}</div>
      </div>
    </div>

    <h2>Study</h2>
    <div class="panel">
      <label>New cards per day (per deck)
        <input type="number" id="new-per-day" min="0" max="9999" inputmode="numeric" value="${D.settings.newPerDay}">
      </label>
      <label>New cards order
        <select id="new-order">
          <option value="random" ${D.settings.newOrder !== 'added' ? 'selected' : ''}>Random (recommended)</option>
          <option value="added" ${D.settings.newOrder === 'added' ? 'selected' : ''}>In the order they were added</option>
        </select>
        <span class="hint">Reviews are always shuffled, in a new order each day.</span>
      </label>
    </div>

    <h2>Sync between devices</h2>
    <div class="panel">
      <p class="hint">Cards are stored in this browser. To share them between your phone and PC, the app keeps a copy in a
        <b>secret GitHub gist</b> on your account. Do this once on each device, using the same GitHub account:</p>
      <ol class="help">
        <li>On GitHub: <b>Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token</b>.</li>
        <li>Under <b>Account permissions</b>, set <b>Gists</b> to <i>Read and write</i>. Nothing else is needed.
          <span class="muted">(A classic token with only the <code>gist</code> scope works too.)</span></li>
        <li>Paste the token below and press <b>Save &amp; sync</b>. The first device creates the gist; others find it automatically.</li>
      </ol>
      <form id="sync-form" autocomplete="off">
        <label>GitHub token
          <input type="password" name="token" value="${esc(L.token)}" placeholder="github_pat_…" spellcheck="false">
        </label>
        <label>Gist ID <span class="hint">(optional — found automatically)</span>
          <input type="text" name="gistId" value="${esc(L.gistId)}" spellcheck="false">
        </label>
        <label class="check"><input type="checkbox" name="autoSync" ${L.autoSync ? 'checked' : ''}> Sync automatically after changes</label>
        <div class="toolbar">
          <button class="btn primary" type="submit">Save &amp; sync</button>
          ${L.token ? '<button class="btn ghost danger" type="button" data-act="disconnect">Disconnect</button>' : ''}
        </div>
        <p class="hint">Last synced: ${fmtAgo(L.lastSync)}${L.gistId ? ` · <a href="https://gist.github.com/${esc(L.gistId)}" target="_blank" rel="noopener">view gist</a>` : ''}</p>
        <p class="hint">The token is kept only in this browser and can only touch your gists. If two devices change the same card before syncing, the most recent change wins.</p>
      </form>
    </div>

    <h2>Backup</h2>
    <div class="panel">
      <p class="hint">A full backup of every deck and your review progress.</p>
      <div class="toolbar">
        <button class="btn" data-act="backup">Download backup</button>
        <label class="btn" style="margin:0">Restore backup<input type="file" id="restore" accept=".json,application/json" hidden></label>
      </div>
      <p class="hint">Restoring merges with what's here; it never deletes newer changes.</p>
    </div>

    <h2>Keyboard</h2>
    <p class="hint">While studying: <code>Space</code> shows the answer, then <code>→</code> or <code>2</code> = got it, <code>←</code> or <code>1</code> = didn't know. <code>U</code> or <code>Ctrl+Z</code> undoes. On a phone, swipe the card right or left.</p>`;

  for (const [id, key] of [['#hint-color', 'hintColor'], ['#hint-target', 'hintTarget']]) {
    $(id).addEventListener('change', (e) => {
      D.settings = { ...D.settings, [key]: e.target.value, updatedAt: now() };
      persist();
      applyDisplaySettings();                 // the preview updates straight away
    });
  }
  $('#new-order').addEventListener('change', (e) => {
    D.settings = { ...D.settings, newOrder: e.target.value, updatedAt: now() };
    persist(); toast('Saved');
  });
  $('#new-per-day').addEventListener('change', (e) => {
    const v = Math.max(0, Math.min(9999, parseInt(e.target.value, 10) || 0));
    D.settings = { ...D.settings, newPerDay: v, updatedAt: now() };
    persist(); toast('Saved');
  });
  const form = $('#sync-form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    L.token = form.token.value.trim();
    L.gistId = form.gistId.value.trim();
    L.autoSync = form.autoSync.checked;
    persistLocal();
    document.activeElement?.blur();
    if (L.token) { await sync({ manual: true }); renderSettings(); }
    else { setSyncStatus(''); toast('Saved'); renderSettings(); }
  });
  $('#restore').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!data || typeof data !== 'object' || !data.cards) throw new Error('not a backup file');
      D = mergeData(D, data); persist();
      toast('Backup restored');
    } catch (err) { toast(`Couldn't restore: ${err.message}`); }
    e.target.value = '';
  });
  app.onclick = (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'backup') download(`flashcards-backup-${studyDayKey()}.json`, JSON.stringify(D), 'application/json');
    else if (act === 'disconnect' && confirm('Stop syncing on this device? Your cards stay here and in the gist.')) {
      L.token = ''; L.gistId = ''; persistLocal(); setSyncStatus(''); renderSettings();
    }
  };
}

/* ---------- startup ---------- */
$('#sync-status').addEventListener('click', () => sync({ manual: true }));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (L.token && now() - L.lastSync > 30 * 1000) sync();
    else if (route().view === 'home') render();
  } else {
    flushSync(); // switching away from the app
  }
});
window.addEventListener('online', () => { if (L.token) sync(); });
window.addEventListener('pagehide', () => flushSync());
window.addEventListener('offline', () => { if (L.token) setSyncStatus('offline'); });

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

/* ---------- debug overlay: add ?debug to the URL to see every tap, click, scroll and resize ---------- */
if (/[?&]debug\b/.test(location.search)) {
  const box = document.createElement('pre');
  box.id = 'debug-log';
  document.body.appendChild(box);
  const lines = [];
  const log = (msg) => {
    lines.push(`${(performance.now() / 1000).toFixed(2)}s ${msg}`);
    if (lines.length > 16) lines.shift();
    box.textContent = lines.join('\n');
  };
  const what = (e) => {
    const el = e.target.closest ? e.target.closest('button, a, #card-view') : null;
    const y = e.clientY ?? e.changedTouches?.[0]?.clientY;
    return `${el ? el.textContent.trim().replace(/\s+/g, ' ').slice(0, 14) : e.target.tagName} y=${Math.round(y ?? -1)}`;
  };
  for (const ev of ['touchstart', 'touchend', 'pointerdown', 'pointerup', 'click']) {
    document.addEventListener(ev, (e) => log(`${ev} ${what(e)}`), true);
  }
  addEventListener('resize', () => log(`resize innerH=${innerHeight}`));
  addEventListener('scroll', () => log(`scroll y=${Math.round(scrollY)}`), true);
  log(`start innerH=${innerHeight} ${navigator.standalone ? 'home-screen' : 'browser'}`);
}

D.daily = pruneDaily(D.daily);
render();
if (L.token) sync();
