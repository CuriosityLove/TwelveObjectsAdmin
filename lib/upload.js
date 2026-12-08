// The artist upload page: one shared link (with its access word) for every artist.
// An artist gives their name and email, gets their own Drive folder, and drops files straight into it.
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const google = require("./google");
const db = require("./db");

const SKIP = /^(\.ds_store|thumbs\.db|desktop\.ini|\._.*|\.spotlight-v100|\.trashes|\.fseventsd|__macosx)$/i;
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

// A name Drive and people can both read: no slashes or control characters, single spaces, not too long.
function cleanName(v, max = 120) {
  return String(v || "").normalize("NFC").replace(/[\u0000-\u001f\u007f/\\]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
}

// Folder path inside a drop, e.g. ["Studio Photos", "2026"]. Hidden and system folders are refused by the page; here we only make it safe.
function cleanDirs(dirs) {
  if (!Array.isArray(dirs)) return [];
  return dirs.map((d) => cleanName(d, 100)).filter((d) => d && d !== "." && d !== "..").slice(0, 12);
}

function skipFile(name) { return SKIP.test(String(name || "")); }

function signer(secret) {
  const mac = (s) => crypto.createHmac("sha256", secret).update("upload:" + s).digest("base64url");
  return {
    make(data) { const p = Buffer.from(JSON.stringify(data)).toString("base64url"); return p + "." + mac(p); },
    read(token) {
      const [p, m] = String(token || "").split(".");
      if (!p || !m) return null;
      const want = mac(p);
      if (m.length !== want.length || !crypto.timingSafeEqual(Buffer.from(m), Buffer.from(want))) return null;
      try { return JSON.parse(Buffer.from(p, "base64url").toString()); } catch { return null; }
    },
  };
}

function sameKey(given, key) {
  const a = Buffer.from(String(given || "").trim().toLowerCase());
  const b = Buffer.from(String(key || "").trim().toLowerCase());
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Simple counters that reset every window, enough to stop someone filling the Drive with a leaked link.
function limiter(max, windowMs) {
  const hits = new Map();
  return (id, amount = 1) => {
    const now = Date.now();
    let h = hits.get(id);
    if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(id, h); }
    if (hits.size > 20000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    if (h.n + amount > max) return false;
    h.n += amount;
    return true;
  };
}

const fmtBytes = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + " GB" : b >= 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1e3)) + " KB");
const day = () => new Date().toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "short", day: "numeric" });

function mount(app, { pool, env = process.env, client: injected } = {}) {
  const pub = path.join(__dirname, "..", "public", "upload");
  const key = String(env.UPLOAD_LINK_KEY || "").trim();
  let cfg = null;
  try { cfg = google.config(env); } catch (e) { console.error("upload page:", e.message); }
  const ready = !!(key && (injected || (cfg && cfg.account && (cfg.parent || cfg.actAs))));
  const client = injected || (ready ? google.makeClient(cfg) : null);
  const tokens = signer(env.SESSION_SECRET || crypto.randomBytes(32).toString("hex"));
  const appUrl = String(env.APP_URL || "").replace(/\/$/, "");
  const notify = String(env.UPLOAD_NOTIFY_EMAIL || (cfg && cfg.actAs) || "").trim();
  const thankArtist = /^(1|true|yes)$/i.test(String(env.UPLOAD_EMAIL_ARTIST || ""));
  // Every artist folder sits inside one main folder: UPLOAD_DRIVE_FOLDER_ID if given, else "Twelve Objects Uploads" in My Drive (made on first use).
  const rootName = String(env.UPLOAD_ROOT_NAME || "Twelve Objects Uploads").trim();
  const root = () => (cfg && cfg.parent ? Promise.resolve(cfg.parent) : client.folder("root", rootName));
  const dailyBytes = (Number(env.UPLOAD_DAILY_GB) || 250) * 1e9;

  const startLimit = limiter(30, 60 * 60 * 1000);
  const callLimit = limiter(4000, 60 * 60 * 1000);
  const byteLimit = limiter(dailyBytes, 24 * 60 * 60 * 1000);

  // upload.twelveobjects.com shows the upload page and nothing else: the admin is never reachable there.
  const uploadHost = String(env.UPLOAD_HOST || "").trim().toLowerCase();
  const linkBase = uploadHost ? `https://${uploadHost}/${key}` : `${appUrl}/upload/${key}`;
  if (uploadHost) {
    app.use((req, res, next) => {
      if (String(req.hostname || "").toLowerCase() !== uploadHost) return next();
      const p = req.path;
      if (p === "/healthz" || p.startsWith("/upload-files/") || p.startsWith("/api/upload/") || p === "/icons/icon-192.png") return next();
      const m = /^\/([^/]+)\/?$/.exec(p);
      if (req.method === "GET" && m && m[1] !== "upload") { req.params = { key: decodeURIComponent(m[1]) }; return page(req, res); }
      res.status(404).type("text").send("Please use the upload link Twelve Objects sent you.");
    });
  }

  function page(req, res) {
    if (!ready) return res.status(503).type("text").send("The upload page is not set up yet. Please contact cs@twelveobjects.com.");
    if (!sameKey(req.params.key, key)) return res.status(404).type("text").send("This upload link is not right. Please check the link Twelve Objects sent you, or write to cs@twelveobjects.com.");
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' https://www.googleapis.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    res.sendFile(path.join(pub, "index.html"));
  }
  app.get("/upload/:key", page);
  app.get("/upload", (req, res) => res.status(404).type("text").send("Please use the upload link Twelve Objects sent you."));
  app.use("/upload-files", express.static(pub, { maxAge: "1h", index: false }));

  const api = express.Router();
  api.use(express.json({ limit: "64kb" }));
  api.use((req, res, next) => {
    if (req.get("X-Requested-With") !== "twelve-objects") return res.status(403).json({ error: "forbidden" });
    if (!ready) return res.status(503).json({ error: "not_set_up" });
    if (!sameKey(req.body && req.body.key, key)) return res.status(403).json({ error: "bad_link" });
    if (!callLimit(req.ip)) return res.status(429).json({ error: "slow_down" });
    if (req.path !== "/start") {
      req.who = tokens.read(req.body.token);
      if (!req.who || !req.who.f) return res.status(401).json({ error: "start_again" });
    }
    next();
  });

  // Name and email in, the artist's folder out. The email finds a returning artist, so a typo in the name never makes a second folder.
  api.post("/start", async (req, res, next) => {
    try {
      const name = cleanName(req.body.name, 100);
      const email = String(req.body.email || "").trim().toLowerCase();
      if (name.length < 2) return res.status(400).json({ error: "name" });
      if (!EMAIL_RE.test(email) || email.length > 200) return res.status(400).json({ error: "email" });
      if (!startLimit(req.ip)) return res.status(429).json({ error: "slow_down" });
      const id = crypto.createHash("sha256").update(email).digest("hex").slice(0, 40);
      let rec = await db.get(pool, "uploads", id);
      const returning = !!(rec && rec.folderId);
      if (!returning) {
        const folderId = await client.newFolder(await root(), name);
        rec = { folderId, name, email, firstSeen: new Date().toISOString() };
        await client.writeDoc(folderId, "Artist details", `Name: ${name}\nEmail: ${email}\nFirst upload: ${day()}\n`);
      }
      rec.lastSeen = new Date().toISOString();
      await db.put(pool, "uploads", id, rec, "upload-page");
      res.json({ token: tokens.make({ f: rec.folderId, n: rec.name, e: email }), name: rec.name, returning });
    } catch (e) { next(e); }
  });

  // Opens one file's upload; the bytes then go from the browser straight to Drive.
  api.post("/file", async (req, res, next) => {
    try {
      const name = cleanName(req.body.name, 200);
      const size = Number(req.body.size);
      if (!name || skipFile(name)) return res.status(400).json({ error: "skip" });
      if (!Number.isFinite(size) || size < 0) return res.status(400).json({ error: "size" });
      if (!byteLimit(req.who.f, Math.max(size, 1))) return res.status(429).json({ error: "daily_limit" });
      const dirs = cleanDirs(req.body.dirs);
      const parentId = await client.folderPath(req.who.f, dirs);
      const mine = new Set([appUrl, uploadHost && `https://${uploadHost}`, `${req.protocol}://${req.get("host")}`].filter(Boolean).map((u) => new URL(u).origin));
      const origin = mine.has(req.get("Origin")) ? req.get("Origin") : appUrl || `${req.protocol}://${req.get("host")}`;
      const url = await client.openUpload({ parentId, name, mime: String(req.body.type || "").slice(0, 120) || "application/octet-stream", size, origin });
      res.json({ url });
    } catch (e) { next(e); }
  });

  api.post("/bio", async (req, res, next) => {
    try {
      const text = String(req.body.text || "").slice(0, 20000);
      await client.writeDoc(req.who.f, "Bio and statement", text);
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  // A one-line note about a batch ("photos of Tether"), added to the folder's Upload notes.
  api.post("/note", async (req, res, next) => {
    try {
      const text = cleanName(req.body.text, 300);
      if (!text) return res.json({ ok: true });
      const files = Math.max(0, Number(req.body.files) || 0);
      const line = `${day()} · ${files} ${files === 1 ? "file" : "files"}: ${text}`;
      const before = (await client.readDoc(req.who.f, "Upload notes")).trim();
      await client.writeDoc(req.who.f, "Upload notes", (before ? before + "\n" : "") + line + "\n");
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  api.post("/done", async (req, res, next) => {
    try {
      const files = Math.max(0, Number(req.body.files) || 0);
      const bytes = Math.max(0, Number(req.body.bytes) || 0);
      const note = String(req.body.note || "").slice(0, 4000).trim();
      const { n: name, e: email, f: folderId } = req.who;
      if (note) {
        const before = (await client.readDoc(folderId, "Notes from the artist")).trim();
        await client.writeDoc(folderId, "Notes from the artist", (before ? before + "\n\n" : "") + `${day()}\n${note}\n`);
      }
      let emailed = false;
      try {
        if (notify) await client.sendMail({
          to: notify, replyTo: email,
          subject: `${name} sent ${files} ${files === 1 ? "file" : "files"}`,
          text: `${name} (${email}) just finished an upload: ${files} ${files === 1 ? "file" : "files"}, ${fmtBytes(bytes)}.\n\nFolder: ${client.folderLink(folderId)}\n` + (note ? `\nTheir note:\n${note}\n` : ""),
        });
        if (thankArtist) emailed = await client.sendMail({
          to: email,
          subject: "Thank you, your files reached Twelve Objects",
          text: `Dear ${name.split(" ")[0]},\n\nThank you. Your files reached us safely, and Yasmine and Anthony will be in touch.\n\nWhenever new work leaves the studio, you can add more here, with the same email:\n${linkBase}\n\nTwelve Objects\n8906 W Olympic Blvd, Beverly Hills, CA 90211\ntwelveobjects.com`,
        });
      } catch (e) { console.error("upload email:", e.message); }
      res.json({ ok: true, emailed });
    } catch (e) { next(e); }
  });

  app.use("/api/upload", api);
  if (ready) console.log("Artist upload link: " + linkBase.replace(key, "<access word>"));
  return { ready, linkBase };
}

module.exports = { mount, cleanName, cleanDirs, skipFile, signer, sameKey, limiter };
