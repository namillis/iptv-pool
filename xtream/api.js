const crypto = require("crypto");
const fs = require("fs");
const zlib = require("zlib");
const express = require("express");
const { clientIp, isLockedOut, recordFailure, clearFailures } = require("../siteAuth");
const { XtreamIds } = require("./ids");
const { buildEvents, LIVE_SPORTS, POPULAR_TV } = require("./events");
const { categoryFor, categoryRank, guideFirst } = require("./categories");
const { cleanName } = require("../channelMerge");
const { Playback, memberUrl, convertStart, memberKey, sourceKey } = require("./playback");
const { ArchiveMemory } = require("./archive");
const LRUCache = require("../lruCache");

const COUNTRY_RE = /^[A-Z]{2,3}$/;
const USERNAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const GUIDE_MIN_AGE_MS = 15 * 60 * 1000;
const EMPTY_LIST_ACTIONS = new Set([
  "get_vod_categories",
  "get_vod_streams",
  "get_series_categories",
  "get_series",
]);
const EMPTY_OBJECT_ACTIONS = new Set(["get_vod_info", "get_series_info"]);
// An app launch plus fast scrolling through catch-up rows in a guide (one get_simple_data_table per row) can pass 100.
const API_PER_MIN = 300;
const STREAMS_PER_MIN = 30;
const STATUS_WAIT_MS = 4000;
const STATUS_REFRESH_MS = 30 * 1000;
const TABLE_TTL_MS = 5 * 60 * 1000;
const TABLE_TIMEOUT_MS = 6000;
const TABLE_CONCURRENCY = 2;
const TABLE_TRIES = 3;
const TABLE_BUDGET_MS = 9000;
const ARCHIVE_REBUILD_MS = 60 * 1000;
const LIVE_FILE_RE = /^(\d{1,10})\.(ts|m3u8)$/;
const ARCHIVE_FILE_RE = /^(\d{1,9})\.(ts|m3u8)$/;
const DURATION_RE = /^\d{1,4}$/;
// With the relay failing over by itself, the app's source list only needs the best few.
const RELAY_SOURCES_SHOWN = 3;
// The relay login for Stremio and Nuvio: how many channels they play at once, across every device.
const STREMIO_USER = { username: "stremio", maxConnections: 4, countries: [] };
const EVENTS_TTL_MS = 60 * 1000;
const LIVE_NOW_KEY = "\u0000LIVE NOW";
const POPULAR_TV_KEY = "\u0000POPULAR TV";
const HOME_KEY = "\u0000HOME|";
// The pool's own categories (xtream/categories.js), kept apart from the ids of the provider groups they replace.
const POOL_CATEGORY_KEY = "\u0000POOL|";
// See viewFor: the wait before a deferred view rebuild, and the least time between two.
const VIEW_REBUILD_DELAY_MS = 250;
const VIEW_REBUILD_GAP_MS = 15000;
const POOL_API_VERSION = 1;
const POOL_FEATURES = ["retry", "stop", "sources", "event_info", "guide_window"];
// The pool keeps 6 hours of past guide and 36 ahead (addon.js), so a window can't reach further than that.
const GUIDE_PAST_HOURS_MAX = 6;
const GUIDE_FUTURE_HOURS_MAX = 36;
// Windowed guides kept per view. Windows start on the hour, so one app asking the same window all hour needs one.
const WINDOW_GUIDES_MAX = 4;
const ATTEMPT_RE = /^\d{1,3}$/;
const SOURCE_RE = /^[a-z0-9]{1,8}\.[A-Za-z0-9_-]{1,40}$/;

/**
 * `try=N` (and `why=refused`) on a live URL, from an app that reports its attempts, plus
 * `source=` when the user picked a stream in the app; else null.
 */
function playbackSignal(query) {
  const t = query.try;
  if (typeof t !== "string" || !ATTEMPT_RE.test(t)) return null;
  const source = typeof query.source === "string" && SOURCE_RE.test(query.source) ? query.source : null;
  return { attempt: Number(t), refused: query.why === "refused", source };
}

function digest(value) {
  return crypto.createHash("sha256").update(String(value)).digest();
}

function loadUsers(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(raw.users) || !raw.users.length) throw new Error('"users" must be a non-empty list');
  const seen = new Set();
  return raw.users.map((u, i) => {
    if (!u || typeof u !== "object") throw new Error(`users[${i}] must be an object`);
    const username = String(u.username || "");
    if (!USERNAME_RE.test(username)) throw new Error(`users[${i}].username must be 1-64 letters, digits, . _ or -`);
    if (seen.has(username)) throw new Error(`Username "${username}" is used twice`);
    seen.add(username);
    if (typeof u.password !== "string" || u.password.length < 12)
      throw new Error(`User "${username}" needs a password of at least 12 characters`);
    const countries = (u.countries || []).map((c) => String(c).toUpperCase());
    for (const c of countries) if (!COUNTRY_RE.test(c)) throw new Error(`User "${username}" has an invalid country "${c}"`);
    const maxConnections = Number(u.maxConnections || 1);
    if (!Number.isInteger(maxConnections) || maxConnections < 1)
      throw new Error(`User "${username}" maxConnections must be a positive whole number`);
    return {
      username,
      passwordDigest: digest(u.password),
      maxConnections,
      countries: [...new Set(countries)].sort(),
      createdAt: Math.floor(Date.now() / 1000),
    };
  });
}

function tileCountry(key) {
  const prefix = key.slice(0, key.indexOf("|"));
  return prefix === "CALL" ? "US" : prefix;
}

function epgChannelId(epgKey) {
  return epgKey ? epgKey.replace("/", ".") : "";
}

function xmlEscape(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c])
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

function xmltvTime(seconds) {
  const d = new Date(seconds * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())} +0000`;
}

function panelTime(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * The home lineup from xtream/home.json: categories of hand-picked channels (by tile key, most
 * watched first) that go ahead of the provider's own, for logins that include [country]. Each
 * key may appear once, since a channel can only be in one category.
 */
function loadHome(raw) {
  const country = String(raw?.country || "").toUpperCase();
  if (!COUNTRY_RE.test(country)) throw new Error('home "country" must be a country code');
  if (!Array.isArray(raw.categories)) throw new Error('home "categories" must be a list');
  const slots = new Map();
  const categories = raw.categories.map((c, i) => {
    const name = String(c?.name || "").trim();
    if (!name) throw new Error(`home categories[${i}] needs a name`);
    if (!Array.isArray(c.keys)) throw new Error(`home category "${name}" needs a "keys" list`);
    c.keys.forEach((key, rank) => {
      if (slots.has(key)) throw new Error(`home key "${key}" is listed twice`);
      slots.set(key, { category: i, rank });
    });
    return { name, size: c.keys.length };
  });
  return { country, categories, slots };
}

const HOME = loadHome(require("./home.json"));

function buildView(pool, ids, countries, home = HOME, noArchive = null) {
  const snapshot = { channels: pool.channels, epgData: pool.epgData };
  const steps = viewSteps(snapshot, ids, ids.assignStreams(snapshot.channels), countries, home, noArchive);
  let step = steps.next();
  while (!step.done) step = steps.next(step.value === undefined ? undefined : zlib.gzipSync(step.value));
  return step.value;
}

/**
 * The same view as buildView, built in slices of at most about [sliceMs] with other work let through in between,
 * and gzipped on zlib's own threads.
 */
async function buildViewSliced(pool, ids, countries, home = HOME, noArchive = null, sliceMs = 25) {
  // The pool's channels and guide as they are now: a merge that lands while this builds replaces them.
  const snapshot = { channels: pool.channels, epgData: pool.epgData };
  const streamIds = await ids.assignStreamsSliced(snapshot.channels);
  const steps = viewSteps(snapshot, ids, streamIds, countries, home, noArchive);
  let sliceStart = performance.now();
  let step = steps.next();
  while (!step.done) {
    let reply;
    if (step.value !== undefined) {
      reply = await gzipAsync(step.value);
      sliceStart = performance.now();
    } else if (performance.now() - sliceStart >= sliceMs) {
      await new Promise((resolve) => setImmediate(resolve));
      sliceStart = performance.now();
    }
    step = steps.next(reply);
  }
  return step.value;
}

function gzipAsync(text) {
  return new Promise((resolve, reject) => zlib.gzip(text, (e, body) => (e ? reject(e) : resolve(body))));
}

// buildView's work on [snapshot]'s channels and guide, with their [streamIds]. It yields nothing where a caller can
// pause, and a JSON string where it needs that string gzipped back.
function* viewSteps({ channels, epgData }, ids, streamIds, countries, home, noArchive) {
  const wanted = countries.length ? new Set(countries) : null;
  const curated = home && (!wanted || wanted.has(home.country)) ? home : null;
  const homeLists = curated
    ? curated.categories.map((c) => ({ id: ids.categoryId(HOME_KEY + c.name), name: c.name, list: new Array(c.size) }))
    : [];
  // The rest of each home list: its curated channels come first, then every other home-country channel filed
  // under the same name ("News").
  const homeByName = new Map(homeLists.map((c) => [c.name, c]));
  for (const c of homeLists) c.rest = [];
  const homeCountry = (home || HOME).country;
  const pooled = [];
  const byCategory = new Map();
  const entries = [];
  const byStreamId = new Map();
  for (const tile of channels) {
    yield;
    const country = tileCountry(tile._key);
    if (wanted && !wanted.has(country)) continue;
    const atHome = country === homeCountry;
    const theme = categoryFor(tile._groups, tile.name, atHome);
    const name = atHome ? theme : `${country} | ${theme}`;
    const slot = curated && curated.slots.get(tile._key);
    const merged = !slot && atHome && homeByName.get(name);
    const categoryId = slot ? homeLists[slot.category].id : merged ? merged.id : ids.categoryId(POOL_CATEGORY_KEY + name);
    const catIds = [categoryId];
    const epgKey = tile._epg && epgData[tile._epg]?.length ? tile._epg : null;
    const archived = !!tile._catchup && !(noArchive && noArchive.has(tile._key));
    const stream = {
      num: 0,
      name: tile.label || tile.name,
      stream_type: "live",
      stream_id: streamIds.get(tile),
      stream_icon: tile.logo || "",
      epg_channel_id: epgChannelId(epgKey),
      added: "0",
      is_adult: "0",
      category_id: String(categoryId),
      category_ids: catIds,
      custom_sid: "",
      tv_archive: archived ? 1 : 0,
      tv_archive_duration: archived ? tile.archiveDays || 1 : 0,
      direct_source: "",
    };
    entries.push({ stream, tile, epgKey });
    byStreamId.set(stream.stream_id, tile);
    if (slot) {
      homeLists[slot.category].list[slot.rank] = stream;
      continue;
    }
    if (merged) {
      merged.rest.push(stream);
      continue;
    }
    let group = byCategory.get(categoryId);
    if (!group) {
      byCategory.set(categoryId, (group = { id: categoryId, name, theme, country: atHome ? "" : country, list: [] }));
      pooled.push(group);
    }
    group.list.push(stream);
  }
  const now = Date.now();
  const listOrder = (list) => guideFirst(list, (s) => epgData[byStreamId.get(s.stream_id)._epg], (s) => s.name, now);
  for (const group of pooled) group.list = listOrder(group.list);
  // A home list keeps its hand-picked channels on top, in home.json's order.
  const ordered = homeLists.map((c) => ({ ...c, list: [...c.list.filter(Boolean), ...listOrder(c.rest)] })).filter((c) => c.list.length);
  // Home-country categories first, then each other country's.
  pooled.sort((a, b) => a.country.localeCompare(b.country) || categoryRank(a.theme) - categoryRank(b.theme));
  ordered.push(...pooled);
  const categories = ordered.map((c) => ({ category_id: String(c.id), category_name: c.name, parent_id: 0 }));
  const streamList = [];
  const categoryStreams = new Map();
  // The full stream list is every category's list in order, so its JSON is theirs joined, not a second pass.
  const listJson = [];
  for (const c of ordered) {
    for (const s of c.list) s.num = streamList.push(s);
    const json = JSON.stringify(c.list);
    listJson.push(json.slice(1, -1));
    categoryStreams.set(String(c.id), yield json);
  }
  const categoriesGz = yield JSON.stringify(categories);
  const streamsGz = yield `[${listJson.filter(Boolean).join(",")}]`;
  return {
    channels,
    builtAt: Date.now(),
    count: streamList.length,
    entries,
    byStreamId,
    homeCountry: curated ? curated.country : null,
    categoryList: categories,
    streamList,
    categoriesGz,
    streamsGz,
    categoryStreams,
    live: null,
    guide: null,
    guideBuild: null,
  };
}

/**
 * The live events layer on top of [view]: Popular on TV and Live Sports as the first two categories, rebuilt at most
 * every [EVENTS_TTL_MS] because events start, end and change state through the day. A list with no events is left
 * out, and when both are empty the responses are the view's own.
 */
function buildLive(pool, ids, view, countries, now = Date.now()) {
  const lists = [
    { kind: "tv", name: POPULAR_TV, categoryId: ids.categoryId(POPULAR_TV_KEY) },
    // Live Sports keeps the old Live Now key, so its category id doesn't change.
    { kind: "sports", name: LIVE_SPORTS, categoryId: ids.categoryId(LIVE_NOW_KEY) },
  ];
  const byStreamId = new Map();
  const taken = new Set();
  let firstNum = 1;
  for (const l of lists) {
    l.entries = [];
    if (typeof pool.liveEventIndex !== "function") continue;
    try {
      const events = buildEvents(pool, { countries, categoryId: l.categoryId, categoryName: l.name, kind: l.kind, tileCountry, homeCountry: view.homeCountry, now, taken, firstNum });
      l.entries = events.entries;
      for (const [id, tile] of events.byStreamId) byStreamId.set(id, tile);
    } catch (e) {
      console.error(`[XTREAM] ${l.name} failed: ${e.message}`);
    }
    firstNum += l.entries.length;
  }
  const shown = lists.filter((l) => l.entries.length);
  if (!shown.length) {
    return { at: now, count: 0, byStreamId, categoriesGz: view.categoriesGz, streamsGz: view.streamsGz, eventsByCategory: new Map() };
  }
  const gz = (value) => zlib.gzipSync(JSON.stringify(value));
  const streamsOf = (l) => l.entries.map((e) => e.stream);
  return {
    at: now,
    count: shown.reduce((n, l) => n + l.entries.length, 0),
    byStreamId,
    categoriesGz: gz([...shown.map((l) => ({ category_id: String(l.categoryId), category_name: l.name, parent_id: 0 })), ...view.categoryList]),
    streamsGz: gz([...shown.flatMap(streamsOf), ...view.streamList]),
    eventsByCategory: new Map(lists.map((l) => [String(l.categoryId), l.entries.length ? gz(streamsOf(l)) : null])),
  };
}

/**
 * The guide window a pool-aware app asked for with `past_hours` / `future_hours` on xmltv.php, or null for the
 * full guide. Bounds start at the current hour, so every request in the same hour shares one built guide (and
 * ETag). Bad or out-of-range values are clamped rather than refused, since a guide is always better than none.
 */
function guideWindow(query, nowMs = Date.now()) {
  const read = (v, max) => {
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : null;
  };
  const past = read(query.past_hours, GUIDE_PAST_HOURS_MAX);
  const future = read(query.future_hours, GUIDE_FUTURE_HOURS_MAX);
  if (past === null && future === null) return null;
  const pastHours = past ?? GUIDE_PAST_HOURS_MAX;
  const futureHours = Math.max(1, future ?? GUIDE_FUTURE_HOURS_MAX);
  const hour = Math.floor(nowMs / 3600000) * 3600;
  return { pastHours, futureHours, from: hour - pastHours * 3600, to: hour + (futureHours + 1) * 3600 };
}

/** The XMLTV guide for [view]: every channel with programmes, and the programmes overlapping [window] when given. */
async function buildGuide(view, epgData, window = null) {
  const gzip = zlib.createGzip();
  const chunks = [];
  gzip.on("data", (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => {
    gzip.on("end", resolve);
    gzip.on("error", reject);
  });
  const write = async (text) => {
    if (!gzip.write(text)) await new Promise((r) => gzip.once("drain", r));
  };
  const channels = new Map();
  for (const { tile, epgKey } of view.entries) if (epgKey && !channels.has(epgKey)) channels.set(epgKey, tile);
  let programmes = 0;
  let rawBytes = 0;
  const out = async (text) => {
    rawBytes += Buffer.byteLength(text);
    await write(text);
  };
  await out('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE tv SYSTEM "xmltv.dtd">\n<tv generator-info-name="iptv-pool">\n');
  for (const [epgKey, tile] of channels) {
    const id = xmlEscape(epgChannelId(epgKey));
    const icon = tile.logo ? `<icon src="${xmlEscape(tile.logo)}"/>` : "";
    await out(`<channel id="${id}"><display-name>${xmlEscape(tile.label || tile.name)}</display-name>${icon}</channel>\n`);
  }
  for (const epgKey of channels.keys()) {
    const id = xmlEscape(epgChannelId(epgKey));
    const parts = [];
    for (const p of epgData[epgKey] || []) {
      if (window && (p.e <= window.from || p.s >= window.to)) continue;
      let xml = `<programme start="${xmltvTime(p.s)}" stop="${xmltvTime(p.e)}" channel="${id}"><title>${xmlEscape(p.t)}</title>`;
      if (p.st) xml += `<sub-title>${xmlEscape(p.st)}</sub-title>`;
      if (p.d) xml += `<desc>${xmlEscape(p.d)}</desc>`;
      if (p.c) for (const c of p.c) xml += `<category>${xmlEscape(c)}</category>`;
      if (p.l) xml += "<live/>";
      if (p.r) xml += "<previously-shown/>";
      parts.push(xml + "</programme>\n");
      programmes++;
    }
    if (parts.length) await out(parts.join(""));
  }
  await out("</tv>\n");
  gzip.end();
  await done;
  const body = Buffer.concat(chunks);
  const etag = `"${crypto.createHash("sha1").update(body).digest("hex").slice(0, 20)}"`;
  return { body, etag, rawBytes, programmes, channels: channels.size, epgData, builtAt: Date.now() };
}

function sendGzip(req, res, body, type) {
  res.setHeader("Content-Type", type);
  res.setHeader("Vary", "Accept-Encoding");
  if (/\bgzip\b/.test(req.get("accept-encoding") || "")) {
    res.setHeader("Content-Encoding", "gzip");
    return res.end(body);
  }
  return res.end(zlib.gunzipSync(body));
}

function createXtreamRouter({ usersFile, idsFile, archiveFile = null, metrics = null, getPool, log = console, fetchImpl = require("node-fetch"), now = Date.now,
  viewRebuildDelayMs = VIEW_REBUILD_DELAY_MS, viewRebuildGapMs = VIEW_REBUILD_GAP_MS, relay = null }) {
  const users = new Map(loadUsers(usersFile).map((u) => [u.username, u]));
  const ids = new XtreamIds(idsFile, { log });
  const archives = new ArchiveMemory(archiveFile, { now, log });
  const views = new Map();
  const pendingViews = new Map();
  const playback = new Playback({ now, held: (pid) => (relay ? relay.held(pid) : 0) });
  // The account state the last relayed play saw, so a refusal from a full account isn't taken as the server being blocked.
  let relayStatus = null;
  if (relay) relay.record.accountFull = (pid) => playback.isFull(pid, relayStatus, null);
  const rates = new Map();
  const tables = new LRUCache({ max: 300, ttl: TABLE_TTL_MS });
  let tablesInFlight = 0;
  const tableQueue = [];
  let statusPromise = null;
  let statusRefreshedAt = 0;

  function authenticate(req, creds) {
    const src = creds || { ...(req.body || {}), ...req.query };
    const username = typeof src.username === "string" ? src.username : "";
    const password = typeof src.password === "string" ? src.password : "";
    const ip = clientIp(req);
    const now = Date.now();
    if (isLockedOut(ip, now)) return { locked: true };
    const user = users.get(username);
    const given = digest(password);
    const ok = user ? crypto.timingSafeEqual(given, user.passwordDigest) : false;
    if (!ok) {
      recordFailure(ip, now);
      return { user: null };
    }
    clearFailures(ip);
    return { user, password };
  }

  async function poolFor() {
    const iface = await getPool();
    iface.touch();
    iface.pool.updateData().catch(() => {});
    return iface.pool;
  }

  /**
   * The login's view. A changed archive state (at most once a minute) rebuilds it right away, so a channel whose
   * catch-up stopped working stops advertising it on the next answer. [deferNewChannels] is for requests: after a
   * provider refresh they get the current view and the rebuild runs in its own turn of the event loop, so its
   * second of work doesn't stack on top of the refresh or the event index.
   */
  function viewFor(pool, user, { deferNewChannels = true } = {}) {
    const profile = user.countries.join(",");
    const view = views.get(profile);
    const archiveStale = view && view.archiveRev !== archives.revision() && now() - view.archiveAt >= ARCHIVE_REBUILD_MS;
    if (!view || archiveStale || (view.channels !== pool.channels && !deferNewChannels)) return rebuildView(pool, user, profile);
    if (view.channels !== pool.channels && !pendingViews.has(profile)) {
      // Same timing as the event index (addon.js liveEventIndex): wait so queued requests go first, and leave a gap
      // after the last build so a burst of provider refreshes rebuilds once.
      // The rebuild runs in slices, so requests keep being answered from the current view while it builds.
      const wait = Math.max(viewRebuildDelayMs, view.builtAt + viewRebuildGapMs - Date.now());
      const timer = setTimeout(() => {
        const build = rebuildViewSliced(pool, user, profile)
          .catch((e) => log.error(`[XTREAM] View "${profile || "all"}" rebuild failed: ${e.message}`))
          .finally(() => pendingViews.delete(profile));
        pendingViews.set(profile, build);
      }, wait);
      if (timer.unref) timer.unref();
      pendingViews.set(profile, timer);
    }
    return view;
  }

  // Builds the view in one go, blocking every other request while it runs.
  function rebuildView(pool, user, profile) {
    const start = Date.now();
    const archiveRev = archives.revision();
    return keepView(profile, buildView(pool, ids, user.countries, HOME, archives.hidden()), archiveRev, start, "");
  }

  async function rebuildViewSliced(pool, user, profile) {
    const start = Date.now();
    const archiveRev = archives.revision();
    return keepView(profile, await buildViewSliced(pool, ids, user.countries, HOME, archives.hidden()), archiveRev, start, " in slices");
  }

  function keepView(profile, view, archiveRev, start, how) {
    const prev = views.get(profile);
    view.archiveRev = archiveRev;
    view.archiveAt = now();
    if (prev) {
      view.guide = prev.guide;
      view.windowGuides = prev.windowGuides;
    }
    views.set(profile, view);
    log.log(`[XTREAM] View "${profile || "all"}": ${view.count} channels, streams ${view.streamsGz.length} bytes gzipped, ${Date.now() - start} ms${how}`);
    return view;
  }

  function liveFor(pool, view, user) {
    const now = Date.now();
    if (!view.live || now - view.live.at >= EVENTS_TTL_MS) {
      view.live = buildLive(pool, ids, view, user.countries, now);
      if (view.live.count) log.log(`[XTREAM] Live events "${user.countries.join(",") || "all"}": ${view.live.count} events, ${Date.now() - now} ms`);
    }
    return view.live;
  }

  /** Where a guide for [window] is kept: the view itself for the full guide, else a small per-window cache. */
  function guideSlot(view, window) {
    if (!window) return view;
    view.windowGuides ||= new Map();
    const key = `${window.from}-${window.to}`;
    let slot = view.windowGuides.get(key);
    if (!slot) {
      slot = { guide: null, guideBuild: null };
      view.windowGuides.set(key, slot);
      while (view.windowGuides.size > WINDOW_GUIDES_MAX) view.windowGuides.delete(view.windowGuides.keys().next().value);
    }
    return slot;
  }

  async function guideFor(pool, view, profile, window = null) {
    const slot = guideSlot(view, window);
    const stale = !slot.guide || (slot.guide.epgData !== pool.epgData && Date.now() - slot.guide.builtAt > GUIDE_MIN_AGE_MS);
    if (stale && !slot.guideBuild) {
      const start = Date.now();
      const label = window ? `${profile || "all"} ${window.pastHours}h back, ${window.futureHours}h ahead` : profile || "all";
      slot.guideBuild = buildGuide(view, pool.epgData, window)
        .then((g) => {
          slot.guide = g;
          log.log(`[XTREAM] Guide "${label}": ${g.channels} channels, ${g.programmes} programmes, ${g.rawBytes} bytes raw, ${g.body.length} gzipped, ${Date.now() - start} ms`);
          return g;
        })
        .finally(() => {
          slot.guideBuild = null;
        });
    }
    if (slot.guide) return slot.guide;
    return slot.guideBuild;
  }

  function overLimit(user, kind, limit) {
    const now = Date.now();
    const key = `${user.username}:${kind}`;
    let w = rates.get(key);
    if (!w || now - w.start >= 60000) rates.set(key, (w = { start: now, count: 0 }));
    return ++w.count > limit;
  }

  function tooMany(res) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({ error: "Too many requests" });
  }

  function refreshStatus(pool) {
    if (!statusPromise) {
      statusPromise = pool.accountStatus().finally(() => {
        statusPromise = null;
      });
      statusPromise.catch(() => {});
    }
    return statusPromise;
  }

  async function accountStatus(pool, { fresh = false } = {}) {
    const cached = pool.accounts;
    const age = cached ? Date.now() - cached.at : Infinity;
    if (fresh && age > STATUS_REFRESH_MS && Date.now() - statusRefreshedAt > STATUS_REFRESH_MS && !statusPromise) {
      statusRefreshedAt = Date.now();
      pool.accounts = null;
    } else if (cached) {
      if (age >= 5 * 60 * 1000) refreshStatus(pool);
      return cached.byId;
    }
    const timeout = new Promise((resolve) => setTimeout(resolve, STATUS_WAIT_MS).unref());
    const got = await Promise.race([refreshStatus(pool).catch(() => null), timeout]);
    return got || (cached ? cached.byId : null);
  }

  function xtreamChild(pool, member) {
    const child = pool.childById.get(member._pid);
    if (!child || child.providerName !== "xtream") return null;
    const { xtreamUrl, xtreamUsername, xtreamPassword } = child.config;
    return { child, base: xtreamUrl, user: xtreamUsername, pass: xtreamPassword, src: String(member._src).replace(/^iptv_live_/, "") };
  }

  function enc(v) {
    return encodeURIComponent(v);
  }

  async function limited(fn) {
    if (tablesInFlight >= TABLE_CONCURRENCY) await new Promise((r) => tableQueue.push(r));
    tablesInFlight++;
    try {
      return await fn();
    } finally {
      tablesInFlight--;
      const next = tableQueue.shift();
      if (next) next();
    }
  }

  /**
   * A channel's catch-up streams, one per provider: the one that last had listings first, then
   * the channel's usual catch-up stream, then the other providers' in failover order.
   */
  function archiveMembers(pool, tile) {
    if (!tile._catchup) return [];
    const hasArchive = (m) => m === tile._catchup || (typeof pool.catchupEnabledFor === "function" && pool.catchupEnabledFor(m));
    const picked = archives.picked(tile._key);
    const first = picked && tile._members.find((m) => memberKey(m) === picked && hasArchive(m));
    const out = [];
    const seen = new Set();
    for (const m of [first, tile._catchup, ...tile._members]) {
      if (!m || seen.has(m._pid) || !hasArchive(m) || !xtreamChild(pool, m)) continue;
      seen.add(m._pid);
      out.push(m);
    }
    return out;
  }

  function archiveMember(pool, tile) {
    return archiveMembers(pool, tile)[0] || null;
  }

  async function fetchTable(pool, member) {
    const x = xtreamChild(pool, member);
    const url = `${x.base}/player_api.php?username=${enc(x.user)}&password=${enc(x.pass)}&action=get_simple_data_table&stream_id=${enc(x.src)}`;
    const body = await limited(async () => {
      const resp = await fetchImpl(url, { timeout: TABLE_TIMEOUT_MS, headers: { "User-Agent": "IPTV pool (catchup)" } });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return resp.json();
    });
    return Array.isArray(body?.epg_listings) ? body.epg_listings : [];
  }

  /**
   * The channel's past listings from the first of its catch-up streams that has any. Archive
   * playback then uses that stream. When every one answers with an empty list, the channel stops
   * being advertised with catch-up for a while; a failed request decides nothing.
   */
  async function dataTable(pool, streamId, tile) {
    const cached = tables.get(streamId);
    if (cached) return cached;
    const members = archiveMembers(pool, tile);
    if (!members.length) return { epg_listings: [] };
    const tries = members.slice(0, TABLE_TRIES);
    const deadline = Date.now() + TABLE_BUDGET_MS;
    let failed = false;
    let tried = 0;
    for (const m of tries) {
      if (tried && Date.now() > deadline) break;
      tried++;
      try {
        const listings = await fetchTable(pool, m);
        if (!listings.length) continue;
        archives.found(tile._key, memberKey(m), m === tile._catchup);
        const out = { epg_listings: listings };
        tables.set(streamId, out);
        return out;
      } catch (e) {
        failed = true;
        log.error(`[XTREAM] Catch-up list from ${m._pid} failed: ${e.message}`);
      }
    }
    const out = { epg_listings: [] };
    if (failed) return out;
    if (tried === members.length) {
      archives.none(tile._key);
      log.log(`[XTREAM] No catch-up listings for "${tile.name}" on ${tries.map((m) => m._pid).join(", ")}`);
    }
    tables.set(streamId, out);
    return out;
  }

  async function lookup(req, res, creds, streamId) {
    const auth = authenticate(req, creds);
    if (auth.locked) {
      lockedOut(res);
      return null;
    }
    if (!auth.user) {
      res.status(401).json({ error: "Invalid login" });
      return null;
    }
    if (overLimit(auth.user, "stream", STREAMS_PER_MIN)) {
      tooMany(res);
      return null;
    }
    let pool;
    try {
      pool = await poolFor();
    } catch (e) {
      log.error(`[XTREAM] Pool unavailable: ${e.message}`);
      res.status(503).json({ error: "Pool unavailable" });
      return null;
    }
    const view = viewFor(pool, auth.user);
    const tile = view.byStreamId.get(streamId) || liveFor(pool, view, auth.user).byStreamId.get(streamId);
    if (!tile) {
      res.status(404).json({ error: "Not found" });
      return null;
    }
    return { user: auth.user, pool, tile };
  }

  function redirect(res, url) {
    res.setHeader("Location", url);
    return res.status(302).end();
  }

  function lockedOut(res) {
    res.setHeader("Retry-After", "900");
    return res.status(429).json({ error: "Too many failed attempts. Try again in 15 minutes." });
  }

  const router = express.Router();
  router.use(express.urlencoded({ extended: false, limit: "8kb" }));
  router.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.all("/player_api.php", async (req, res) => {
    const auth = authenticate(req);
    if (auth.locked) return lockedOut(res);
    if (!auth.user) return res.json({ user_info: { auth: 0 } });
    const { user, password } = auth;
    const action = String(req.query.action || req.body?.action || "");
    // pool_info is a constant answer the app checks once per run, so a busy minute never turns its features off.
    if (action !== "pool_info" && overLimit(user, "api", API_PER_MIN)) return tooMany(res);

    if (!action) {
      const now = Date.now();
      const proto = (req.get("x-forwarded-proto") || req.protocol).split(",")[0];
      const port = proto === "https" ? "443" : "80";
      return res.json({
        user_info: {
          username: user.username,
          password,
          message: "",
          auth: 1,
          status: "Active",
          exp_date: null,
          is_trial: "0",
          active_cons: String(playback.activeCount(user.username)),
          created_at: String(user.createdAt),
          max_connections: String(user.maxConnections),
          allowed_output_formats: ["ts", "m3u8"],
        },
        server_info: {
          url: req.hostname,
          port,
          https_port: "443",
          server_protocol: proto,
          rtmp_port: "0",
          timezone: "UTC",
          timestamp_now: Math.floor(now / 1000),
          time_now: panelTime(now),
        },
      });
    }
    if (EMPTY_LIST_ACTIONS.has(action)) return res.json([]);
    if (EMPTY_OBJECT_ACTIONS.has(action)) return res.json({});
    if (action === "pool_info") return res.json({ pool: 1, version: POOL_API_VERSION, features: POOL_FEATURES });
    if (action === "pool_stop") {
      const raw = req.query.stream_id ?? req.body?.stream_id;
      const streamId = raw === undefined || raw === "" ? null : Number(raw);
      if (streamId !== null && !Number.isInteger(streamId)) return res.status(400).json({ error: "Bad stream_id" });
      const released = playback.stop(user.username, streamId);
      if (released) log.log(`[XTREAM] ${user.username} stopped ${streamId ?? "all"} (${released} released)`);
      return res.json({ ok: 1, released });
    }

    let pool;
    try {
      pool = await poolFor();
    } catch (e) {
      log.error(`[XTREAM] Pool unavailable: ${e.message}`);
      return res.status(503).json({ error: "Pool unavailable" });
    }
    const view = viewFor(pool, user);
    const json = "application/json; charset=utf-8";

    if (action === "get_live_categories") return sendGzip(req, res, liveFor(pool, view, user).categoriesGz, json);
    if (action === "get_live_streams") {
      const live = liveFor(pool, view, user);
      const cat = req.query.category_id ?? req.body?.category_id;
      if (cat === undefined || cat === "" || cat === "*") return sendGzip(req, res, live.streamsGz, json);
      if (live.eventsByCategory.has(String(cat))) {
        const events = live.eventsByCategory.get(String(cat));
        return events ? sendGzip(req, res, events, json) : res.json([]);
      }
      const body = view.categoryStreams.get(String(cat));
      return body ? sendGzip(req, res, body, json) : res.json([]);
    }
    if (action === "pool_sources") {
      const streamId = Number(req.query.stream_id ?? req.body?.stream_id);
      const tile = view.byStreamId.get(streamId) || liveFor(pool, view, user).byStreamId.get(streamId);
      if (!tile) return res.json({ sources: [] });
      const nameOf = (pid) => pool.childById.get(pid)?.poolName || pid;
      if (relay && relay.enabledFor(user.username)) return res.json({ sources: relaySources(user, streamId, tile, nameOf, await accountStatus(pool)) });
      return res.json({ sources: playback.sources(user.username, streamId, tile, nameOf) });
    }
    if (action === "get_simple_data_table") {
      const streamId = Number(req.query.stream_id ?? req.body?.stream_id);
      const tile = view.byStreamId.get(streamId);
      return res.json(tile ? await dataTable(pool, streamId, tile) : { epg_listings: [] });
    }
    if (action === "get_short_epg") return res.json({ epg_listings: [] });
    return res.json([]);
  });

  router.get("/xmltv.php", async (req, res) => {
    const auth = authenticate(req);
    if (auth.locked) return lockedOut(res);
    if (!auth.user) return res.status(401).json({ error: "Invalid login" });
    let guide;
    try {
      const pool = await poolFor();
      const view = viewFor(pool, auth.user);
      guide = await guideFor(pool, view, auth.user.countries.join(","), guideWindow(req.query));
    } catch (e) {
      log.error(`[XTREAM] Guide failed: ${e.message}`);
      return res.status(503).json({ error: "Guide unavailable" });
    }
    res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
    res.setHeader("ETag", guide.etag);
    res.setHeader("Last-Modified", new Date(guide.builtAt).toUTCString());
    if (req.fresh) return res.status(304).end();
    return sendGzip(req, res, guide.body, "application/xml; charset=utf-8");
  });

  router.get("/live/:u/:p/:file", async (req, res) => {
    const m = req.params.file.match(LIVE_FILE_RE);
    if (!m) return res.status(404).json({ error: "Not found" });
    const streamId = Number(m[1]);
    const ext = m[2];
    const found = await lookup(req, res, { username: req.params.u, password: req.params.p }, streamId);
    if (!found) return;
    const { user, pool, tile } = found;
    let status = await accountStatus(pool);
    if (playback.firstChoiceFull(user, streamId, tile, status)) status = await accountStatus(pool, { fresh: true });
    const signal = playbackSignal(req.query);
    if (ext === "ts" && relay && relay.enabledFor(user.username)) return relayLive(req, res, user, streamId, tile, status, signal);
    const pick = playback.live(user, streamId, tile, ext, status, signal);
    const url = pick && memberUrl(pick.member, ext);
    if (!url) return res.status(404).json({ error: "Not found" });
    log.log(`[XTREAM] ${user.username} live ${streamId} "${tile.name}" -> ${pick.member._pid} (${pick.reason})`);
    if (metrics) metrics.play({ user: user.username, streamId, channel: tile.name, pid: pick.member._pid, reason: pick.reason, from: pick.from, attempt: signal ? signal.attempt : null });
    return redirect(res, url);
  });

  /** A channel's streams in the order the relay tries them: see SourceRecord.order. */
  function relayOrder(tile, status) {
    return relay.record.order(tile._members, memberKey, (pid) => playback.isFull(pid, status, null));
  }

  /**
   * Plays a live channel through the stream relay: registers the channel's streams, best first, and sends the
   * TV to the relay, which races them and fails over mid-show. A picked source goes first and isn't shared.
   */
  function relayLive(req, res, user, streamId, tile, status, signal) {
    relayStatus = status;
    let members = relayOrder(tile, status);
    const picked = signal && signal.source ? members.find((m) => sourceKey(m) === signal.source) : null;
    if (picked) members = [picked, ...members.filter((m) => m !== picked)];
    const candidates = [];
    for (const m of members) {
      const url = memberUrl(m, "ts");
      if (url) candidates.push({ key: memberKey(m), pid: m._pid, url, redirectOnly: relay.record.redirectOnly(m._pid) });
    }
    if (!candidates.length) return res.status(404).json({ error: "Not found" });
    const id = relay.open({
      user: user.username, userMax: user.maxConnections, streamId, channel: tile.name, channelKey: tile._key, candidates, picked: !!picked,
    });
    const reason = picked ? "relay-picked" : signal && signal.attempt > 0 ? `relay-retry ${signal.attempt}` : "relay";
    log.log(`[XTREAM] ${user.username} live ${streamId} "${tile.name}" -> relay (${candidates.slice(0, 3).map((c) => c.pid).join(", ")}${candidates.length > 3 ? ", ..." : ""}; ${reason})`);
    if (metrics) metrics.play({ user: user.username, streamId, channel: tile.name, pid: candidates[0].pid, reason, from: null, attempt: signal ? signal.attempt : null });
    const proto = (req.get("x-forwarded-proto") || req.protocol).split(",")[0];
    return redirect(res, `${proto}://${req.get("host")}/relay/${id}.ts`);
  }

  /** The best few of a channel's streams, in relay order, marking the one the login last played. */
  function relaySources(user, streamId, tile, nameOf, status) {
    const current = relay.record.currentFor(user.username, streamId);
    return relayOrder(tile, status)
      .slice(0, RELAY_SOURCES_SHOWN)
      .map((m) => {
        const label = m._quality ? m._quality.label : "";
        return {
          source: sourceKey(m),
          provider: nameOf(m._pid),
          name: cleanName(m.name),
          quality: label.replace(/\s*backup$/i, "").replace(/^Backup$/, ""),
          backup: /backup/i.test(label),
          current: current === memberKey(m),
          failed: relay.record.recentlyFailed(memberKey(m)),
        };
      });
  }

  async function archive(req, res, creds, streamId, duration, start, form, ext) {
    if (!DURATION_RE.test(String(duration))) return res.status(400).json({ error: "Bad duration" });
    const found = await lookup(req, res, creds, streamId);
    if (!found) return;
    const { user, pool, tile } = found;
    const member = archiveMember(pool, tile);
    const x = member && xtreamChild(pool, member);
    if (!x) return res.status(404).json({ error: "No archive" });
    const status = await accountStatus(pool);
    const zone = status?.get(member._pid)?.serverTimezone || "UTC";
    const local = convertStart(start, zone);
    if (!local) return res.status(400).json({ error: "Bad start" });
    playback.archive(user, streamId, member);
    log.log(`[XTREAM] ${user.username} archive ${streamId} "${tile.name}" -> ${member._pid} (${form}, ${zone})`);
    if (form === "path")
      return redirect(res, `${x.base}/timeshift/${enc(x.user)}/${enc(x.pass)}/${duration}/${local}/${enc(x.src)}.${ext}`);
    return redirect(res, `${x.base}/streaming/timeshift.php?username=${enc(x.user)}&password=${enc(x.pass)}&stream=${enc(x.src)}&start=${enc(local)}&duration=${duration}`);
  }

  router.get("/timeshift/:u/:p/:dur/:start/:file", (req, res) => {
    const m = req.params.file.match(ARCHIVE_FILE_RE);
    if (!m) return res.status(404).json({ error: "Not found" });
    return archive(req, res, { username: req.params.u, password: req.params.p }, Number(m[1]), req.params.dur, req.params.start, "path", m[2]);
  });

  router.get("/streaming/timeshift.php", (req, res) => {
    const q = req.query;
    const streamId = Number(q.stream);
    if (!Number.isInteger(streamId)) return res.status(404).json({ error: "Not found" });
    return archive(req, res, { username: q.username, password: q.password }, streamId, q.duration, q.start, "php", "ts");
  });

  router.flush = () => {
    ids.flush();
    archives.flush();
  };

  /**
   * Stremio and Nuvio play the pool's channels through the relay as one login, STREMIO_USER, whose connection limit
   * covers every device using the addon. server.js serves /<pool key>/play/<channel id>.ts with [play].
   */
  router.stremio = {
    enabled: () => !!relay && relay.enabledFor(STREMIO_USER.username),
    /** A channel's streams in relay order, from the last account check. */
    order: (pool, tile) => relayOrder(tile, pool.accounts ? pool.accounts.byId : null),
    play: async (req, res, pool, tile) => {
      if (overLimit(STREMIO_USER, "stream", STREAMS_PER_MIN)) return tooMany(res);
      return relayLive(req, res, STREMIO_USER, tile.id, tile, await accountStatus(pool), null);
    },
  };

  /** Records each provider's account and refresh state, and how many streams the pool's logins hold on it. */
  router.recordAccounts = async () => {
    if (!metrics) return;
    const { pool } = await getPool();
    const status = await refreshStatus(pool);
    const t = Date.now();
    playback.prune(t);
    const leases = new Map();
    for (const acct of playback.accounts.values()) for (const l of acct.leases) leases.set(l.pid, (leases.get(l.pid) || 0) + 1);
    for (const child of pool.children) {
      const a = status.get(child.poolId);
      metrics.account({
        pid: child.poolId,
        status: a ? (a.error ? `check failed: ${a.error}` : a.status) : "playlist",
        used: a && !a.error ? Number(a.activeConnections ?? 0) : null,
        max: a && !a.error ? Number(a.maxConnections || 0) || null : null,
        expires: a && !a.error ? a.expiresAt || null : null,
        channels: child.channels.length,
        // The relay's provider connections are the pool's own too.
        leases: (leases.get(child.poolId) || 0) + (relay ? relay.held(child.poolId) : 0),
        refreshError: child.retryAt > t ? child.lastError || "refresh failed" : null,
      });
    }
  };

  /**
   * Builds each country set's channel view, Live Now list and guide before any app asks, so the first requests after
   * a restart don't wait seconds behind them. That wait can run past an app's time limit for a quick check like
   * `pool_info`. It builds once now and again when [settled] resolves (the startup provider refresh and the ESPN
   * schedule), since either one makes the first build stale. A part that hasn't changed isn't rebuilt.
   */
  router.prebuild = async (settled = Promise.resolve()) => {
    const pool = (await getPool()).pool;
    const byProfile = new Map();
    for (const user of users.values()) {
      const profile = user.countries.join(",");
      if (!byProfile.has(profile)) byProfile.set(profile, user);
    }
    const build = async () => {
      if (typeof pool.liveEventIndex === "function") pool.liveEventIndex();
      for (const [profile, user] of byProfile) {
        // Prebuilding is off the request path, so it builds the new view now instead of deferring it.
        const view = viewFor(pool, user, { deferNewChannels: false });
        liveFor(pool, view, user);
        await guideFor(pool, view, profile);
      }
    };
    await build();
    await settled;
    await build();
  };
  return router;
}

module.exports = { createXtreamRouter, loadUsers, loadHome, HOME, buildView, buildViewSliced, buildGuide, guideWindow, tileCountry, xmltvTime, xmlEscape };
