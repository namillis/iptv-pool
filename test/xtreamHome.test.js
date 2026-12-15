const test = require("node:test");
const assert = require("node:assert");
const zlib = require("zlib");
const { XtreamIds } = require("../xtream/ids");
const { loadHome, buildView, tileCountry } = require("../xtream/api");
const { buildEvents } = require("../xtream/events");
const { channelKey, KEY_ALIASES } = require("../channelMerge");
const shipped = require("../xtream/home.json");

const gunzipJson = (buf) => JSON.parse(zlib.gunzipSync(buf).toString());

function tile(key, name, groups, extra = {}) {
  return { id: `t-${key}`, _key: key, name, logo: null, _members: [{ _pid: "p", _src: key }], _primary: [{ _pid: "p", _src: key }], _groups: groups, _epg: null, _catchup: null, archiveDays: 0, ...extra };
}

const HOME = loadHome({
  country: "US",
  categories: [
    { name: "Local", keys: ["CALL|WUSA|CBS", "CALL|WRC|NBC"] },
    { name: "Sports", keys: ["US|ESPN", "US|NOTHERE", "US|FOXSPORTS1"] },
    { name: "Kids", keys: ["US|GONE"] },
  ],
});

function fakePool() {
  return {
    channels: [
      tile("UK|SKYSPORTSMAINEVENT", "Sky Sports Main Event", ["EU | UK | SPORTS"]),
      tile("UK|BBCONE", "BBC One", ["EU | UK | GENERAL"]),
      tile("US|FOXSPORTS1", "Fox Sports 1", ["AM | USA | SPORTS"]),
      tile("US|ESPNU", "ESPNU", ["AM | USA | SPORTS"]),
      tile("US|NFLNETWORK", "NFL Network", ["AM | USA | SPORTS"]),
      tile("CALL|WRC|NBC", "NBC 4 Washington", ["AM | USA | NBC"]),
      tile("US|ESPN", "ESPN", ["AM | USA | SPORTS", "US| ESPN"]),
      tile("CALL|WUSA|CBS", "CBS 9 Washington", ["AM | USA | CBS"]),
      tile("UK|SKYNEWS", "Sky News", ["AM | USA | SPORTS"]),
    ],
    epgData: {},
  };
}

test("home categories come first, in order, ranked, with the channels moved into them", () => {
  const view = buildView(fakePool(), new XtreamIds(null), ["UK", "US"], HOME);
  const cats = gunzipJson(view.categoriesGz);
  assert.deepStrictEqual(cats.map((c) => c.category_name), ["Local", "Sports", "UK | Sports", "UK | Entertainment"],
    "empty home categories are left out; pool categories of the same name join them; UK ones go after");
  const rail = (name) => gunzipJson(view.categoryStreams.get(cats.find((c) => c.category_name === name).category_id)).map((s) => s.name);
  assert.deepStrictEqual(rail("Local"), ["CBS 9 Washington", "NBC 4 Washington"]);
  assert.deepStrictEqual(rail("Sports").slice(0, 2), ["ESPN", "Fox Sports 1"], "home.json order, keys the pool doesn't have are skipped");
  assert.deepStrictEqual(rail("UK | Sports"), ["Sky News", "Sky Sports Main Event"], "a channel is filed by its own country");
  assert.deepStrictEqual(gunzipJson(view.categoryStreams.get(cats[1].category_id)).map((s) => s.name), ["ESPN", "Fox Sports 1", "ESPNU", "NFL Network"],
    "the curated channels first, then the rest of Sports");

  const streams = gunzipJson(view.streamsGz);
  assert.deepStrictEqual(streams.map((s) => s.name).slice(0, 4), ["CBS 9 Washington", "NBC 4 Washington", "ESPN", "Fox Sports 1"]);
  assert.deepStrictEqual(streams.map((s) => s.num), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const espn = streams.find((s) => s.name === "ESPN");
  assert.strictEqual(espn.category_id, cats[1].category_id, "the Guide files a channel under its one category_id");
  assert.strictEqual(espn.category_ids.length, 1, "and only that one");
  assert.strictEqual(view.homeCountry, "US");
});

test("after the hand-picked channels, a category lists channels with guide listings ahead first, each part A-Z", () => {
  const nowS = Date.now() / 1000;
  const pool = fakePool();
  pool.channels.push(
    tile("US|ZTVGUIDE", "Z Sports Guide", ["AM | USA | SPORTS"], { _epg: "p/z" }),
    tile("US|OLDGUIDE", "A Sports Old Guide", ["AM | USA | SPORTS"], { _epg: "p/old" }),
    tile("UK|BTSPORT1", "BT Sport 1", ["EU | UK | SPORTS"], { _epg: "p/bt" }),
  );
  pool.epgData = {
    "p/z": [{ s: nowS - 600, e: nowS + 600, t: "On now" }],
    "p/old": [{ s: nowS - 7200, e: nowS - 3600, t: "Ended" }],
    "p/bt": [{ s: nowS + 600, e: nowS + 3600, t: "Later" }],
  };
  const view = buildView(pool, new XtreamIds(null), ["UK", "US"], HOME);
  const cats = gunzipJson(view.categoriesGz);
  const rail = (name) => gunzipJson(view.categoryStreams.get(cats.find((c) => c.category_name === name).category_id)).map((s) => s.name);
  assert.deepStrictEqual(rail("Sports"), ["ESPN", "Fox Sports 1", "Z Sports Guide", "A Sports Old Guide", "ESPNU", "NFL Network"],
    "hand-picked first in home.json order, then the guided channel, then the rest A-Z (an ended guide counts as none)");
  assert.deepStrictEqual(rail("UK | Sports"), ["BT Sport 1", "Sky News", "Sky Sports Main Event"], "a guide that starts later counts");
});

test("the same group under different provider names is one category", () => {
  const pool = fakePool();
  pool.channels.push(tile("CALL|KNBC|NBC", "NBC 4 Los Angeles", ["|NA| USA NBC"]), tile("CALL|WMAQ|NBC", "NBC 5 Chicago", ["US| NBC ᴴᴰ/ᴿᴬᵂ ⁶⁰ᶠᵖˢ"]),
    tile("US|NBATV", "NBA TV", ["AM | USA NBA"]), tile("US|NBAGAME1", "NBA Game 1", ["US| NBA PPV"]));
  const view = buildView(pool, new XtreamIds(null), ["US"], HOME);
  const cats = gunzipJson(view.categoriesGz);
  assert.deepStrictEqual(cats.map((c) => c.category_name), ["Local", "Sports", "Local NBC", "NBA", "PPV & Events"], "browsing categories first, event slots last");
  assert.deepStrictEqual(gunzipJson(view.categoryStreams.get(cats[2].category_id)).map((s) => s.name), ["NBC 4 Los Angeles", "NBC 5 Chicago"]);
});

test("logins without the home country get only the pool categories", () => {
  const view = buildView(fakePool(), new XtreamIds(null), ["UK"], HOME);
  const cats = gunzipJson(view.categoriesGz).map((c) => c.category_name);
  assert.deepStrictEqual(cats, ["UK | Sports", "UK | Entertainment"]);
  assert.strictEqual(view.homeCountry, null);
  const all = gunzipJson(buildView(fakePool(), new XtreamIds(null), [], HOME).categoriesGz).map((c) => c.category_name);
  assert.strictEqual(all[0], "Local", "a login with no country filter gets the home categories");
});

test("home categories keep their ids across rebuilds", () => {
  const ids = new XtreamIds(null);
  const first = gunzipJson(buildView(fakePool(), ids, ["US"], HOME).categoriesGz);
  const again = gunzipJson(buildView(fakePool(), ids, ["US"], HOME).categoriesGz);
  assert.deepStrictEqual(again.map((c) => c.category_id), first.map((c) => c.category_id));
  assert.notStrictEqual(ids.categoryId("Sports"), Number(first[1].category_id), "a provider category named Sports is a different category");
});

test("bad home files are refused", () => {
  assert.throws(() => loadHome({ country: "USA1", categories: [] }), /country/);
  assert.throws(() => loadHome({ country: "US" }), /categories/);
  assert.throws(() => loadHome({ country: "US", categories: [{ keys: [] }] }), /name/);
  assert.throws(() => loadHome({ country: "US", categories: [{ name: "A", keys: ["US|X"] }, { name: "B", keys: ["US|X"] }] }), /twice/);
});

test("the shipped home.json loads and only uses keys the merge can produce", () => {
  const home = loadHome(shipped);
  assert.strictEqual(home.country, "US");
  // "Local DC", not "Local": the pool's own Local category (other cities' stations) would join a list named Local.
  assert.deepStrictEqual(home.categories.map((c) => c.name).slice(0, 5), ["Local DC", "Sports", "News", "Entertainment", "Movies"]);
  for (const key of home.slots.keys()) {
    assert.match(key, /^(US\|[A-Z0-9]+|CALL\|[KW][A-Z]{2,3}\|[A-Z]+)$/, key);
    assert.strictEqual(KEY_ALIASES[key], undefined, `${key} is folded into another key`);
    assert.strictEqual(tileCountry(key), "US", key);
  }
});

test("network names providers spell differently share one key", () => {
  const same = [
    ["US: MSNBC", "US - MS NOW", "USA MS NOW (MSNBC)"],
    ["US: FS 1", "US - FOX SPORTS 1"],
    ["US: BTN", "US - BIG TEN NETWORK"],
    ["US - NICK", "USA**:NICKELODEON"],
    ["US: EPIX", "USA: MGM", "US - MGM+ EAST"],
    ["| US | ESPNEWS", "US - ESPN NEWS"],
    ["US - FOX 5+ WASHINGTON DC (WDCA)", "US| MYTV 20 (WDCA) WASHINGTON DC"],
  ];
  for (const names of same) {
    const keys = new Set(names.map((n) => channelKey(n, "US")));
    assert.strictEqual(keys.size, 1, names.join(" / "));
  }
  assert.strictEqual(channelKey("US: MSNBC"), "US|MSNBC");
  for (const [from, to] of Object.entries(KEY_ALIASES)) assert.strictEqual(KEY_ALIASES[to], undefined, `${from} -> ${to} chains`);
});

test("Live Now lists events on home-country channels first", () => {
  const now = Date.UTC(2026, 9, 12, 23, 0);
  const tiles = [
    tile("UK|SKYSPORTSMAINEVENT", "Sky Sports Main Event", ["UK"]),
    tile("US|ESPN", "ESPN", ["US"]),
  ];
  const ev = (id, title, channel, liveBoost) => ({ id, title, start: now - 3600e3, end: now + 3600e3, sources: ["x"], channels: [{ id: channel }], assumedDay: false, liveBoost });
  const events = [ev("e1", "Rugby", "t-UK|SKYSPORTSMAINEVENT", 100), ev("e2", "Football", "t-US|ESPN", 0), ev("e3", "Cricket", "t-UK|SKYSPORTSMAINEVENT", 50)];
  const pool = {
    tileById: new Map(tiles.map((t) => [t.id, t])),
    epgData: {},
    liveEventIndex: () => new Map(events.map((e) => [e.id, e])),
    eventChannels: (e) => e.channels,
    formatEventTime: () => "",
  };
  const names = (homeCountry) => buildEvents(pool, { countries: ["UK", "US"], categoryId: 1, tileCountry, homeCountry, now }).entries.map((e) => [e.stream.name, e.stream.num]);
  assert.deepStrictEqual(names(null), [["Rugby", 1], ["Cricket", 2], ["Football", 3]]);
  assert.deepStrictEqual(names("US"), [["Football", 1], ["Rugby", 2], ["Cricket", 3]], "the rest keep their order");
});
