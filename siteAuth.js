const crypto = require("crypto");

const PROTECTED_PATHS = [
  /^\/(index\.html)?$/,
  /^\/html\//,
  /^\/configure-(direct|xtream)\/?$/,
  /^\/[^/]+\/configure(-direct|-xtream|-data\.json)?\/?$/,
  /^\/api\//,
  /^\/encrypt\/?$/,
  /^\/dashboard(?:\/|$)/,
];

const MAX_FAILURES = 10;
const LOCKOUT_MS = 15 * 60 * 1000;
const failures = new Map();

function digest(value) {
  return crypto.createHash("sha256").update(String(value)).digest();
}

function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (fwd) {
    const parts = String(fwd).split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket.remoteAddress || "unknown";
}

function isLockedOut(ip, now) {
  const entry = failures.get(ip);
  if (!entry) return false;
  if (now - entry.first > LOCKOUT_MS) {
    failures.delete(ip);
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

function recordFailure(ip, now) {
  const entry = failures.get(ip);
  if (!entry || now - entry.first > LOCKOUT_MS) {
    failures.set(ip, { first: now, count: 1 });
  } else {
    entry.count++;
  }
  if (failures.size > 5000) failures.clear();
}

function clearFailures(ip) {
  failures.delete(ip);
}

function suppliedPassword(req) {
  const header = req.headers.authorization || "";
  const m = header.match(/^Basic\s+(.+)$/i);
  if (!m) return null;
  const decoded = Buffer.from(m[1], "base64").toString("utf8");
  const idx = decoded.indexOf(":");
  return idx === -1 ? decoded : decoded.slice(idx + 1);
}

function sitePasswordEnabled() {
  return !!process.env.SITE_PASSWORD;
}

// Browsers sign in on /signin and get a session cookie: "<issued ms>.<hmac>". The key comes from the site password,
// so changing SITE_PASSWORD signs every browser out.
const SESSION_COOKIE = "site_session";
const SESSION_MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;

function sessionKey() {
  return crypto.createHash("sha256").update("site-session:" + process.env.SITE_PASSWORD).digest();
}

function sessionSignature(issuedAt) {
  return crypto.createHmac("sha256", sessionKey()).update(String(issuedAt)).digest("hex");
}

function newSessionToken(now = Date.now()) {
  return `${now}.${sessionSignature(now)}`;
}

function sessionTokenValid(token, now = Date.now()) {
  const m = /^(\d+)\.([0-9a-f]{64})$/.exec(token || "");
  if (!m) return false;
  const age = now - Number(m[1]);
  if (age < 0 || age >= SESSION_MAX_AGE_MS) return false;
  return crypto.timingSafeEqual(Buffer.from(m[2], "hex"), Buffer.from(sessionSignature(m[1]), "hex"));
}

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx !== -1 && part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

function passwordMatches(supplied) {
  return supplied !== null && crypto.timingSafeEqual(digest(supplied), digest(process.env.SITE_PASSWORD));
}

function safeNextPath(next) {
  const value = String(next || "");
  return value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") ? value : "/";
}

function signInRedirect(req, res) {
  res.setHeader("Cache-Control", "no-store");
  return res.redirect(302, "/signin?next=" + encodeURIComponent(safeNextPath(req.originalUrl)));
}

function sitePassword() {
  if (!sitePasswordEnabled()) return (req, res, next) => next();

  return (req, res, next) => {
    if (!PROTECTED_PATHS.some((re) => re.test(req.path))) return next();
    if (sessionTokenValid(cookieValue(req, SESSION_COOKIE))) return next();

    const ip = clientIp(req);
    const now = Date.now();
    if (isLockedOut(ip, now)) {
      res.setHeader("Retry-After", String(Math.ceil(LOCKOUT_MS / 1000)));
      return res.status(429).send("Too many failed attempts. Try again in 15 minutes.");
    }

    // Scripts and apps can still send the password as an Authorization: Basic header.
    const supplied = suppliedPassword(req);
    if (passwordMatches(supplied)) {
      failures.delete(ip);
      return next();
    }
    if (supplied !== null) recordFailure(ip, now);

    const wantsPage = (req.method === "GET" || req.method === "HEAD") && !req.path.startsWith("/api/") && !req.path.endsWith(".json");
    if (wantsPage) return signInRedirect(req, res);
    res.setHeader("Cache-Control", "no-store");
    return res.status(401).json({ error: "Sign in required" });
  };
}

function signInRoutes(express, signInPagePath) {
  const router = express.Router();
  if (!sitePasswordEnabled()) return router;
  const form = express.urlencoded({ extended: false, limit: "4kb" });

  router.get("/signin", (req, res) => {
    if (sessionTokenValid(cookieValue(req, SESSION_COOKIE))) return res.redirect(302, safeNextPath(req.query.next));
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(signInPagePath);
  });

  router.post("/signin", form, (req, res) => {
    const next = safeNextPath(req.body && req.body.next);
    const back = (error) => res.redirect(303, `/signin?next=${encodeURIComponent(next)}&error=${error}`);
    const ip = clientIp(req);
    const now = Date.now();
    if (isLockedOut(ip, now)) return back("locked");
    if (!passwordMatches(typeof req.body?.password === "string" ? req.body.password : null)) {
      recordFailure(ip, now);
      return back("wrong");
    }
    failures.delete(ip);
    res.cookie(SESSION_COOKIE, newSessionToken(now), { maxAge: SESSION_MAX_AGE_MS, httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    return res.redirect(303, next);
  });

  router.post("/signout", (req, res) => {
    res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    return res.redirect(303, "/signin");
  });
  return router;
}

module.exports = {
  sitePassword, sitePasswordEnabled, signInRoutes, newSessionToken, sessionTokenValid, safeNextPath,
  clientIp, isLockedOut, recordFailure, clearFailures,
};
