const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const upload = require("../lib/upload");
const google = require("../lib/google");
const crypto = require("crypto");
const http = require("http");

// fetch cannot set Host, so the upload address is checked with http.get.
const onHost = (base, path, host) => new Promise((resolve, reject) => {
  http.get(base + path, { headers: { Host: host } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject);
});

function fakePool() {
  const rows = new Map();
  return {
    rows,
    async query(sql, p) {
      if (/^select data from docs/.test(sql)) { const v = rows.get(p[0] + "/" + p[1]); return { rows: v ? [{ data: v }] : [] }; }
      if (/^\s*insert into docs/.test(sql)) { rows.set(p[0] + "/" + p[1], p[2]); return { rows: [] }; }
      throw new Error("unexpected sql " + sql);
    },
  };
}

function fakeDrive() {
  const calls = { folders: [], uploads: [], docs: {} };
  let n = 0;
  return {
    calls,
    async folder(parent, name) { calls.root = [parent, name]; return "root1"; },
    async share(id, email) { (calls.shared = calls.shared || []).push([id, email]); },
    async sendMail(m) { (calls.mail = calls.mail || []).push(m); return true; },
    async newFolder(parent, name) { calls.folders.push([parent, name]); return "f" + ++n; },
    async folderPath(root, parts) { return parts.length ? root + "/" + parts.join("/") : root; },
    async openUpload(o) { calls.uploads.push(o); return "https://www.googleapis.com/upload/drive/v3/files?upload_id=x" + ++n; },
    async writeDoc(parent, name, text) { calls.docs[parent + "/" + name] = text; return "d"; },
    async readDoc(parent, name) { return calls.docs[parent + "/" + name] || ""; },
    folderLink: (id) => "https://drive.google.com/drive/folders/" + id,
  };
}

async function serve(env = {}) {
  const app = express();
  app.set("trust proxy", 1);
  const drive = fakeDrive();
  const pool = fakePool();
  const up = upload.mount(app, { pool, client: drive, env: { UPLOAD_LINK_KEY: "Olympic", SESSION_SECRET: "s".repeat(40), APP_URL: "https://admin.example.com", UPLOAD_HOST: "upload.example.com", ...env } });
  up.admin(app);
  app.get("/secret", (req, res) => res.send("admin only"));
  app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, headers = {}) => fetch(base + "/api/upload/" + path, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "twelve-objects", ...headers }, body: JSON.stringify({ key: "olympic", ...body }) });
  return { base, drive, pool, post, up, close: () => server.close() };
}

test("names and folder paths are made safe", () => {
  assert.strictEqual(upload.cleanName("  Caroline \n Blackburn/../x "), "Caroline Blackburn .. x");
  assert.deepStrictEqual(upload.cleanDirs(["Studio", "..", "", "a/b", 5]), ["Studio", "a b", "5"]);
  assert.ok(upload.skipFile(".DS_Store") && upload.skipFile("._IMG_1.jpg") && !upload.skipFile("IMG_1.jpg"));
});

test("folder tokens cannot be forged", () => {
  const s = upload.signer("secret");
  const t = s.make({ f: "abc" });
  assert.deepStrictEqual(s.read(t), { f: "abc" });
  assert.strictEqual(s.read(Buffer.from(JSON.stringify({ f: "other" })).toString("base64url") + "." + t.split(".")[1]), null);
  assert.strictEqual(upload.signer("other").read(t), null);
});

test("the access word is checked, ignoring letter case", () => {
  assert.ok(upload.sameKey("OLYMPIC", "olympic"));
  assert.ok(!upload.sameKey("olympi", "olympic"));
  assert.ok(!upload.sameKey("", ""));
});

test("limits stop a flood", () => {
  const lim = upload.limiter(10, 60000);
  assert.ok(lim("a", 6));
  assert.ok(!lim("a", 5));
  assert.ok(lim("b", 10));
});

test("the connected Google account's refresh token is swapped for access, and a revoked one reads as not connected", async () => {
  const seen = [];
  let revoked = false;
  const fakeFetch = async (url, opts) => {
    seen.push([url, String(opts.body || "")]);
    if (url.includes("oauth2")) return { status: 200, json: async () => (revoked ? { error: "invalid_grant" } : { access_token: "at1", expires_in: 3600 }) };
    return { ok: true, status: 200, json: async () => ({ files: [{ id: "x" }] }), text: async () => "" };
  };
  let link = { refreshToken: "rt1", email: "am@twelveobjects.com" };
  const c = google.makeClient({ clientId: "cid", clientSecret: "sec", getLink: async () => link }, fakeFetch);
  assert.strictEqual(await c.folder("root", "Twelve Objects Uploads"), "x");
  assert.match(seen[0][1], /grant_type=refresh_token&refresh_token=rt1/);
  link = { refreshToken: "rt2", email: "am@twelveobjects.com" };
  revoked = true;
  await assert.rejects(c.folder("root", "Other"), (e) => e.code === "not_connected");
  link = null;
  await assert.rejects(c.folder("root", "Other2"), (e) => e.code === "not_connected");
});

test("the page needs the right link, and the upload address shows nothing else", async () => {
  const s = await serve();
  try {
    assert.strictEqual((await fetch(s.base + "/upload/wrong")).status, 404);
    const ok = await fetch(s.base + "/upload/Olympic");
    assert.strictEqual(ok.status, 200);
    assert.match(ok.headers.get("content-security-policy"), /connect-src 'self' https:\/\/www\.googleapis\.com/);
    const up = (p) => onHost(s.base, p, "upload.example.com");
    assert.strictEqual(await up("/olympic"), 200);
    assert.strictEqual(await up("/wrong"), 404);
    assert.strictEqual(await up("/"), 404);
    assert.strictEqual(await up("/secret"), 404);
    assert.strictEqual(await up("/upload/olympic"), 404);
    assert.strictEqual(await up("/upload-files/upload.js"), 200);
    assert.strictEqual((await fetch(s.base + "/secret")).status, 200); // other hosts are untouched
  } finally { s.close(); }
});

test("a returning artist is found by email, not by name", async () => {
  const s = await serve();
  try {
    assert.strictEqual((await s.post("start", { name: "Caroline Blackburn", email: "nope" })).status, 400);
    assert.strictEqual((await s.post("start", { name: "Caroline", email: "c@studio.com", key: "wrong" })).status, 403);
    const a = await (await s.post("start", { name: "Caroline Blackburn", email: "C@Studio.com" })).json();
    const b = await (await s.post("start", { name: "Caroline Blackbrun", email: "c@studio.com " })).json();
    assert.strictEqual(a.returning, false);
    assert.strictEqual(b.returning, true);
    assert.strictEqual(b.name, "Caroline Blackburn");
    assert.strictEqual(s.drive.calls.folders.length, 1);
    assert.deepStrictEqual(s.drive.calls.folders[0], ["root1", "Caroline Blackburn"]);
    assert.deepStrictEqual(s.drive.calls.root, ["root", "Twelve Objects Uploads"]);
    assert.match(s.drive.calls.docs["f1/Artist details"], /c@studio\.com/);
  } finally { s.close(); }
});

test("files open uploads inside the artist's folder only", async () => {
  const s = await serve({ UPLOAD_DAILY_GB: "1" });
  try {
    const { token } = await (await s.post("start", { name: "Lars Zech", email: "lars@example.de" })).json();
    assert.strictEqual((await s.post("file", { token: "forged.x", name: "a.jpg", size: 1 })).status, 401);
    assert.strictEqual((await s.post("file", { token, name: ".DS_Store", size: 1 })).status, 400);
    const r = await s.post("file", { token, name: "Walnut_01.jpg", size: 5e6, type: "image/jpeg", dirs: ["Finished Works", ".."] }, { Origin: "https://upload.example.com" });
    assert.ok((await r.json()).url.startsWith("https://www.googleapis.com/upload/"));
    const o = s.drive.calls.uploads[0];
    assert.deepStrictEqual([o.parentId, o.name, o.origin], ["f1/Finished Works", "Walnut_01.jpg", "https://upload.example.com"]);
    const evil = await s.post("file", { token, name: "b.jpg", size: 1 }, { Origin: "https://evil.example" });
    assert.strictEqual(evil.status, 200);
    assert.strictEqual(s.drive.calls.uploads[1].origin, "https://admin.example.com");
    assert.strictEqual((await s.post("file", { token, name: "huge.mov", size: 2e9 })).status, 429);
    assert.strictEqual((await s.post("file", { token, name: "c.jpg", size: 1 }, { "X-Requested-With": "" })).status, 403);
  } finally { s.close(); }
});

test("bio, batch notes and the note on finishing land in the folder", async () => {
  const s = await serve();
  try {
    const { token } = await (await s.post("start", { name: "Emma Baker", email: "emma@example.co.uk" })).json();
    await s.post("bio", { token, text: "Glass artist in Somerset." });
    await s.post("note", { token, text: "photos of Torsion", files: 12 });
    await s.post("note", { token, text: "studio video", files: 1 });
    const done = await (await s.post("done", { token, files: 13, bytes: 3e9, note: "More next week" })).json();
    assert.strictEqual(s.drive.calls.docs["f1/Bio and statement"], "Glass artist in Somerset.");
    const notes = s.drive.calls.docs["f1/Upload notes"].trim().split("\n");
    assert.strictEqual(notes.length, 2);
    assert.match(notes[0], /12 files: photos of Torsion$/);
    assert.match(s.drive.calls.docs["f1/Notes from the artist"], /More next week/);
    assert.strictEqual(done.emailed, true);
  } finally { s.close(); }
});

test("the access word and Drive connection are set from the admin page", async () => {
  const s = await serve();
  try {
    await s.up.connect.save({ email: "am@twelveobjects.com", refreshToken: "rt" });
    assert.deepStrictEqual(s.pool.rows.get("uploads/_settings").link.email, "am@twelveobjects.com");
    const form = (word) => fetch(s.base + "/connect-drive/word", { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "word=" + word });
    assert.match((await form("no")).headers.get("location"), /bad=1/);
    assert.match((await form("Beverly-Hills")).headers.get("location"), /saved=1/);
    assert.strictEqual((await fetch(s.base + "/upload/olympic")).status, 404);
    assert.strictEqual((await fetch(s.base + "/upload/beverly-hills")).status, 200);
    const page = await (await fetch(s.base + "/connect-drive")).text();
    assert.match(page, /https:\/\/upload\.example\.com\/Beverly-Hills/);
    assert.strictEqual((await fetch(s.base + "/connect-drive/word", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" }, body: "word=hijack1" })).status, 403);
  } finally { s.close(); }
});

test("Yasmine hears about uploads and gets the main folder, once", async () => {
  const s = await serve();
  try {
    await s.up.connect.save({ email: "am@twelveobjects.com", refreshToken: "rt" });
    const { token } = await (await s.post("start", { name: "Sasha Court", email: "sasha@example.com" })).json();
    await s.post("start", { name: "Nicholas Lees", email: "nick@example.co.uk" });
    assert.deepStrictEqual(s.drive.calls.shared, [["root1", "ys@twelveobjects.com"]]);
    await s.post("done", { token, files: 3, bytes: 1e6 });
    assert.strictEqual(s.drive.calls.mail[0].to, "am@twelveobjects.com, ys@twelveobjects.com");
    const r = await fetch(s.base + "/connect-drive/team", { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "team=" + encodeURIComponent("ys@twelveobjects.com, studio@twelveobjects.com, not-an-email") });
    assert.match(r.headers.get("location"), /team=1/);
    assert.deepStrictEqual(s.drive.calls.shared.map((x) => x[1]), ["ys@twelveobjects.com", "studio@twelveobjects.com"]);
  } finally { s.close(); }
});
