const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");

process.env.SITE_PASSWORD = "right-password";
const siteAuth = require("../siteAuth");

async function startApp(t) {
  const dir = fs.mkdtempSync(path.join(process.env.KIROCREW_SCRATCH || os.tmpdir(), "signin-"));
  fs.writeFileSync(path.join(dir, "signin.html"), "<form>sign in</form>");
  const app = express();
  app.use(siteAuth.signInRoutes(express, path.join(dir, "signin.html")));
  app.use(siteAuth.sitePassword());
  app.get("/", (req, res) => res.send("home"));
  app.get("/api/info", (req, res) => res.json({ ok: true }));
  app.get("/dashboard/data.json", (req, res) => res.json({ ok: true }));
  app.get("/tok123/manifest.json", (req, res) => res.json({ addon: true }));
  const server = app.listen(0);
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return (pathname, options = {}) => fetch(base + pathname, { redirect: "manual", ...options });
}

const signInBody = (password, next) => new URLSearchParams({ username: "gabriel", password, next });

test("signed-out pages go to the sign-in page and data answers 401, with no browser password prompt", async (t) => {
  const get = await startApp(t);
  const home = await get("/?x=1");
  assert.strictEqual(home.status, 302);
  assert.strictEqual(home.headers.get("location"), "/signin?next=%2F%3Fx%3D1");
  assert.strictEqual(home.headers.get("www-authenticate"), null);
  assert.strictEqual((await get("/api/info")).status, 401);
  assert.strictEqual((await get("/dashboard/data.json")).status, 401);
  assert.strictEqual((await get("/tok123/manifest.json")).status, 200);
  assert.strictEqual((await get("/signin")).status, 200);
});

test("the right password sets a session cookie that opens protected pages; sign out ends it", async (t) => {
  const get = await startApp(t);
  const wrong = await get("/signin", { method: "POST", body: signInBody("nope", "/") });
  assert.strictEqual(wrong.headers.get("location"), "/signin?next=%2F&error=wrong");
  assert.strictEqual(wrong.headers.get("set-cookie"), null);

  const right = await get("/signin", { method: "POST", body: signInBody("right-password", "/api/info") });
  assert.strictEqual(right.status, 303);
  assert.strictEqual(right.headers.get("location"), "/api/info");
  const setCookie = right.headers.get("set-cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookie = setCookie.split(";")[0];
  assert.strictEqual((await get("/api/info", { headers: { cookie } })).status, 200);
  assert.strictEqual((await get("/", { headers: { cookie } })).status, 200);

  const out = await get("/signout", { method: "POST" });
  assert.match(out.headers.get("set-cookie"), /site_session=;/);
});

test("scripts can still send the password as a Basic header", async (t) => {
  const get = await startApp(t);
  const auth = "Basic " + Buffer.from("any:right-password").toString("base64");
  assert.strictEqual((await get("/api/info", { headers: { authorization: auth } })).status, 200);
});

test("session tokens are tamper-proof and expire; next paths stay on this site", () => {
  const token = siteAuth.newSessionToken(1000);
  assert.ok(siteAuth.sessionTokenValid(token, 2000));
  assert.ok(!siteAuth.sessionTokenValid("1001" + token.slice(4), 2000));
  assert.ok(!siteAuth.sessionTokenValid(token, 1000 + 400 * 24 * 60 * 60 * 1000));
  assert.ok(!siteAuth.sessionTokenValid(null));
  assert.strictEqual(siteAuth.safeNextPath("//evil.example"), "/");
  assert.strictEqual(siteAuth.safeNextPath("https://evil.example"), "/");
  assert.strictEqual(siteAuth.safeNextPath("/dashboard"), "/dashboard");
});
