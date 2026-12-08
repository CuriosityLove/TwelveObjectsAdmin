// Google Drive and Gmail through a service account, with no extra packages.
// Files go straight from the artist's browser to Drive; the server only opens each upload.
const crypto = require("crypto");

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const FOLDER = "application/vnd.google-apps.folder";
const GDOC = "application/vnd.google-apps.document";

function clean(v) { return String(v || "").trim().replace(/^["']|["']$/g, ""); }

function config(env = process.env) {
  let raw = clean(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  let account = null;
  if (raw) {
    if (!raw.startsWith("{")) raw = Buffer.from(raw, "base64").toString("utf8");
    try { account = JSON.parse(raw); } catch { throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON (paste the key file, or its base64)."); }
    if (!account.client_email || !account.private_key) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key.");
  }
  return {
    account,
    parent: clean(env.UPLOAD_DRIVE_FOLDER_ID),
    // Optional: act as a Workspace user (domain-wide delegation), so files sit in that person's Drive and emails come from them.
    actAs: clean(env.GOOGLE_ACT_AS).toLowerCase(),
  };
}

function jwt(account, scope, subject, now = Math.floor(Date.now() / 1000)) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const claims = { iss: account.client_email, scope, aud: TOKEN_URL, iat: now, exp: now + 3600 };
  if (subject) claims.sub = subject;
  const body = enc({ alg: "RS256", typ: "JWT" }) + "." + enc(claims);
  return body + "." + crypto.createSign("RSA-SHA256").update(body).sign(account.private_key, "base64url");
}

function makeClient(cfg, fetchImpl = fetch) {
  const tokens = new Map();
  async function token(scope, subject) {
    const key = scope + "|" + (subject || "");
    const hit = tokens.get(key);
    if (hit && hit.exp > Date.now() + 60000) return hit.value;
    const r = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt(cfg.account, scope, subject) }),
    });
    const j = await r.json();
    if (!j.access_token) throw new Error("Google token refused: " + (j.error_description || j.error || r.status));
    tokens.set(key, { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 });
    return j.access_token;
  }
  const driveToken = () => token("https://www.googleapis.com/auth/drive", cfg.actAs);

  async function api(url, opts = {}) {
    const r = await fetchImpl(url, { ...opts, headers: { Authorization: "Bearer " + (await driveToken()), ...(opts.headers || {}) } });
    if (!r.ok) throw new Error(`Drive ${opts.method || "GET"} ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return r;
  }

  const q = (s) => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  async function findChild(parentId, name, mime) {
    const query = `'${q(parentId)}' in parents and name = '${q(name)}' and trashed = false` + (mime ? ` and mimeType = '${mime}'` : "");
    const p = new URLSearchParams({ q: query, fields: "files(id,name)", pageSize: "1", supportsAllDrives: "true", includeItemsFromAllDrives: "true" });
    const j = await (await api(`${DRIVE}/files?${p}`)).json();
    return j.files && j.files[0] ? j.files[0].id : null;
  }

  // One request at a time per folder name, so many files arriving together never make duplicate folders.
  const pending = new Map();
  function folder(parentId, name) {
    const key = parentId + "/" + name.toLowerCase();
    if (pending.has(key)) return pending.get(key);
    const p = (async () => {
      const found = await findChild(parentId, name, FOLDER);
      if (found) return found;
      const r = await api(`${DRIVE}/files?supportsAllDrives=true&fields=id`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, mimeType: FOLDER, parents: [parentId] }),
      });
      return (await r.json()).id;
    })();
    pending.set(key, p);
    p.catch(() => pending.delete(key));
    if (pending.size > 5000) pending.clear();
    return p;
  }

  async function folderPath(rootId, parts) {
    let id = rootId;
    for (const part of parts) id = await folder(id, part);
    return id;
  }

  // Opens a resumable upload. The browser then sends the bytes straight to the returned address.
  async function openUpload({ parentId, name, mime, size, origin }) {
    const headers = { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": mime || "application/octet-stream" };
    if (Number.isFinite(size)) headers["X-Upload-Content-Length"] = String(size);
    if (origin) headers.Origin = origin;
    const r = await api(`${DRIVE_UPLOAD}/files?uploadType=resumable&supportsAllDrives=true&fields=id`, {
      method: "POST", headers, body: JSON.stringify({ name, parents: [parentId] }),
    });
    const loc = r.headers.get("location");
    if (!loc) throw new Error("Drive gave no upload address");
    return loc;
  }

  // Writes text as a Google Doc, replacing the text of one with the same name.
  async function writeDoc(parentId, name, text) {
    const existing = await findChild(parentId, name, GDOC);
    if (existing) {
      await api(`${DRIVE_UPLOAD}/files/${encodeURIComponent(existing)}?uploadType=media&supportsAllDrives=true`, {
        method: "PATCH", headers: { "Content-Type": "text/plain; charset=UTF-8" }, body: text,
      });
      return existing;
    }
    const b = "to" + crypto.randomBytes(12).toString("hex");
    const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, mimeType: GDOC, parents: [parentId] })}\r\n--${b}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${text}\r\n--${b}--`;
    const r = await api(`${DRIVE_UPLOAD}/files?uploadType=multipart&supportsAllDrives=true&fields=id`, {
      method: "POST", headers: { "Content-Type": `multipart/related; boundary=${b}` }, body,
    });
    return (await r.json()).id;
  }

  async function readDoc(parentId, name) {
    const id = await findChild(parentId, name, GDOC);
    if (!id) return "";
    const r = await api(`${DRIVE}/files/${encodeURIComponent(id)}/export?mimeType=text/plain`);
    return (await r.text()).replace(/^\uFEFF/, "");
  }

  async function newFolder(parentId, name) {
    const r = await api(`${DRIVE}/files?supportsAllDrives=true&fields=id`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, mimeType: FOLDER, parents: [parentId] }),
    });
    return (await r.json()).id;
  }

  async function sendMail({ to, cc, replyTo, subject, text }) {
    if (!cfg.actAs) return false;
    const h = (s) => String(s).replace(/[\r\n]+/g, " ");
    const lines = [`From: Twelve Objects <${h(cfg.actAs)}>`, `To: ${h(to)}`];
    if (cc) lines.push(`Cc: ${h(cc)}`);
    if (replyTo) lines.push(`Reply-To: ${h(replyTo)}`);
    lines.push(`Subject: =?UTF-8?B?${Buffer.from(h(subject)).toString("base64")}?=`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", Buffer.from(text).toString("base64"));
    const t = await token("https://www.googleapis.com/auth/gmail.send", cfg.actAs);
    const r = await fetchImpl("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST", headers: { Authorization: "Bearer " + t, "Content-Type": "application/json" },
      body: JSON.stringify({ raw: Buffer.from(lines.join("\r\n")).toString("base64url") }),
    });
    if (!r.ok) throw new Error(`Gmail send ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return true;
  }

  return { folder, newFolder, folderPath, openUpload, writeDoc, readDoc, sendMail, folderLink: (id) => `https://drive.google.com/drive/folders/${id}` };
}

module.exports = { config, makeClient, jwt };
