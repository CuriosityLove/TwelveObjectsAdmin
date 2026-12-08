// Google Drive and Gmail for the upload page, with no extra packages.
// Files go straight from the artist's browser to Drive; the server only opens each upload.
const crypto = require("crypto");

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const FOLDER = "application/vnd.google-apps.folder";
const GDOC = "application/vnd.google-apps.document";

// Scopes asked for when Anthony clicks "Connect Google Drive". drive.file only reaches files and folders this app made.
const SCOPES = ["https://www.googleapis.com/auth/drive.file", "https://www.googleapis.com/auth/gmail.send"];

// cfg: { clientId, clientSecret, getLink: async () => ({ refreshToken, email }) or null }
// The link is the Google account connected once from the admin; its refresh token lets the server act for it.
function makeClient(cfg, fetchImpl = fetch) {
  let cached = null;
  async function link() {
    const l = await cfg.getLink();
    if (!l || !l.refreshToken) { const e = new Error("Google Drive is not connected"); e.code = "not_connected"; throw e; }
    return l;
  }
  async function token() {
    const l = await link();
    if (cached && cached.rt === l.refreshToken && cached.exp > Date.now() + 60000) return cached.value;
    const r = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: l.refreshToken, client_id: cfg.clientId, client_secret: cfg.clientSecret }),
    });
    const j = await r.json();
    if (!j.access_token) {
      const e = new Error("Google refused the connection: " + (j.error_description || j.error || r.status));
      if (j.error === "invalid_grant") e.code = "not_connected";
      throw e;
    }
    cached = { value: j.access_token, rt: l.refreshToken, exp: Date.now() + (j.expires_in || 3600) * 1000 };
    return j.access_token;
  }
  const driveToken = token;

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

  // Gives a person edit access to a folder this app made. Drive tells them by email.
  async function share(fileId, email) {
    await api(`${DRIVE}/files/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true&sendNotificationEmail=true`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "user", role: "writer", emailAddress: email }),
    });
  }

  async function sendMail({ to, cc, replyTo, subject, text }) {
    const from = (await link()).email;
    const h = (s) => String(s).replace(/[\r\n]+/g, " ");
    const lines = [`From: Twelve Objects <${h(from)}>`, `To: ${h(to)}`];
    if (cc) lines.push(`Cc: ${h(cc)}`);
    if (replyTo) lines.push(`Reply-To: ${h(replyTo)}`);
    lines.push(`Subject: =?UTF-8?B?${Buffer.from(h(subject)).toString("base64")}?=`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", Buffer.from(text).toString("base64"));
    const t = await token();
    const r = await fetchImpl("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST", headers: { Authorization: "Bearer " + t, "Content-Type": "application/json" },
      body: JSON.stringify({ raw: Buffer.from(lines.join("\r\n")).toString("base64url") }),
    });
    if (!r.ok) throw new Error(`Gmail send ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return true;
  }

  return { folder, newFolder, folderPath, openUpload, writeDoc, readDoc, share, sendMail, folderLink: (id) => `https://drive.google.com/drive/folders/${id}` };
}

module.exports = { makeClient, SCOPES };
