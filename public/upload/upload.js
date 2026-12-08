// Artist upload page. Files go from this browser straight to Google Drive in chunks,
// so a big video survives a dropped connection; the server only opens each upload.
(function () {
  "use strict";
  const parts = location.pathname.split("/").filter(Boolean);
  const KEY = decodeURIComponent((parts[0] === "upload" ? parts[1] : parts[0]) || "");
  const STORE = "to-upload:" + KEY;
  const CHUNK = 16 * 1024 * 1024; // a multiple of 256 KB, as Drive requires
  const PARALLEL = 3;
  const SKIP = /^(\.ds_store|thumbs\.db|desktop\.ini|\._.*)$/i;
  const THUMB = /^image\/(jpeg|png|gif|webp)$/;
  const $ = (id) => document.getElementById(id);

  // Who is uploading is kept only for this tab (sessionStorage): it survives a reload, but closing the tab
  // or window forgets it, so the next person on a shared computer or gallery iPad always starts blank.
  let who = null; // { token, name, email }
  try { localStorage.removeItem(STORE); } catch (e) { /* older versions kept it here */ }
  try { who = JSON.parse(sessionStorage.getItem(STORE) || "null"); } catch (e) { who = null; }

  const fmt = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + " GB" : b >= 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1e3)) + " KB");
  const plural = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function call(path, body) {
    const r = await fetch("/api/upload/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "twelve-objects" },
      body: JSON.stringify(Object.assign({ key: KEY, token: who && who.token }, body)),
    });
    let j = {};
    try { j = await r.json(); } catch (e) { /* empty */ }
    if (r.status === 401) { forget(); throw new Error("start_again"); }
    if (!r.ok) { const err = new Error(j.error || "server"); err.status = r.status; throw err; }
    return j;
  }

  // ---------- Step 1: who you are ----------
  function showReady() {
    const on = !!(who && who.token);
    $("who").hidden = on;
    $("ready").hidden = !on;
    $("ready-name").textContent = on ? who.name : "";
    $("ready-label").textContent = on && who.returning ? "Welcome back. Your folder is ready" : "Your folder is ready";
    ["step-bio", "step-drop"].forEach((id) => $(id).classList.toggle("locked", !on));
    ["bio", "batch-note", "pick-folder", "pick-files"].forEach((id) => { $(id).disabled = !on; });
    $("zone-sub").textContent = on ? "Everything goes into your folder, " + who.name : "Start with your name and email above, then drop away";
    updateDone();
  }
  function forget() { who = null; try { sessionStorage.removeItem(STORE); } catch (e) { /* private mode */ } showReady(); }
  // Clears everything on screen, so nothing from the last artist is left behind.
  function startFresh() {
    stopAll();
    clearTimeout(bioTimer);
    forget();
    groups.clear();
    queue.length = 0;
    thumbs = 0;
    looseCount = 0;
    $("groups").textContent = "";
    $("thumbs").textContent = "";
    $("list").hidden = true;
    ["name", "email", "bio", "batch-note", "note"].forEach((id) => { $(id).value = ""; });
    bioSaved = "";
    $("bio-words").textContent = "Around 150 to 300 words is ideal";
    $("bio-status").textContent = "";
    $("thanks").hidden = true;
    $("finish-form").hidden = false;
    updateDone();
    window.scrollTo({ top: 0, behavior: "smooth" });
    $("name").focus({ preventScroll: true });
  }

  $("who").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("name").value.trim(), email = $("email").value.trim();
    const hint = $("who-hint");
    if (name.length < 2) { hint.textContent = "Please add your name."; $("name").focus(); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { hint.textContent = "Please check your email."; $("email").focus(); return; }
    hint.textContent = "";
    $("start").disabled = true;
    $("start").textContent = "Making your folder...";
    try {
      who = null;
      const j = await call("start", { name, email });
      who = { token: j.token, name: j.name, email, returning: j.returning };
      try { sessionStorage.setItem(STORE, JSON.stringify(who)); } catch (e) { /* private mode: works until reload */ }
      showReady();
    } catch (err) {
      hint.textContent = err.message === "slow_down" ? "Too many tries. Please wait a few minutes." : err.message === "bad_link" ? "This link is not right. Please check the link we sent you." : "Something went wrong. Please try again in a moment.";
    } finally {
      $("start").disabled = false;
      $("start").textContent = "Start uploading";
    }
  });
  $("change").addEventListener("click", () => {
    if (running() && !confirm("Uploads are still running. Stop them and start fresh?")) return;
    startFresh();
  });

  // ---------- Step 2: bio ----------
  let bioTimer = null, bioSaved = "";
  function words() { const t = $("bio").value.trim(); return t ? t.split(/\s+/).length : 0; }
  $("bio").addEventListener("input", () => {
    const n = words();
    $("bio-words").textContent = n ? plural(n, "word") : "Around 150 to 300 words is ideal";
    $("bio-status").textContent = "Saving...";
    clearTimeout(bioTimer);
    bioTimer = setTimeout(saveBio, 1200);
  });
  async function saveBio() {
    const text = $("bio").value;
    if (text === bioSaved) { $("bio-status").textContent = text ? "Saved to your folder" : ""; return; }
    try {
      await call("bio", { text });
      bioSaved = text;
      $("bio-status").textContent = "Saved to your folder";
      updateDone();
    } catch (e) {
      $("bio-status").textContent = "Not saved yet, trying again...";
      bioTimer = setTimeout(saveBio, 5000);
    }
  }

  // ---------- Step 3: files ----------
  const groups = new Map();
  const queue = [];
  let active = 0, thumbs = 0, stopped = false, wakeLock = null;

  function running() { return queue.some((it) => it.state === "waiting" || it.state === "sending"); }

  async function walk(entry, dirs, out) {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej)).catch(() => null);
      if (file) out.push({ file, dirs });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((res) => reader.readEntries(res, () => res([])));
        if (!batch.length) break;
        for (const child of batch) await walk(child, dirs.concat(entry.name), out);
      }
    }
  }
  async function fromDrop(dt) {
    const entries = Array.from(dt.items || []).map((i) => (i.kind === "file" && i.webkitGetAsEntry ? i.webkitGetAsEntry() : null)).filter(Boolean);
    if (!entries.length) return Array.from(dt.files || []).map((file) => ({ file, dirs: [] }));
    const out = [];
    for (const e of entries) await walk(e, [], out);
    return out;
  }
  function fromPicker(list) {
    return Array.from(list || []).map((file) => {
      const parts = (file.webkitRelativePath || "").split("/").filter(Boolean);
      return { file, dirs: parts.slice(0, -1) };
    });
  }

  let looseCount = 0;
  function add(list) {
    if (!who) return;
    stopped = false;
    const keep = list.filter((x) => !SKIP.test(x.file.name));
    if (!keep.length) return;
    const note = $("batch-note").value.trim();
    if (note) { call("note", { text: note, files: keep.length }).catch(() => {}); $("batch-note").value = ""; }
    for (const x of keep) {
      const gk = x.dirs.length ? "dir:" + x.dirs[0] : "file:" + (looseCount++);
      let g = groups.get(gk);
      if (!g) { g = makeGroup(x.dirs.length ? x.dirs[0] : x.file.name, !!x.dirs.length); groups.set(gk, g); }
      const it = { file: x.file, dirs: x.dirs, group: g, sent: 0, state: "waiting", tries: 0 };
      g.items.push(it);
      queue.push(it);
      if (THUMB.test(x.file.type) && thumbs < 60) {
        thumbs++;
        const img = document.createElement("img");
        img.alt = x.file.name;
        img.loading = "lazy";
        img.src = URL.createObjectURL(x.file);
        $("thumbs").prepend(img);
      }
    }
    $("list").hidden = false;
    paint();
    pump();
  }

  const ICON_DIR = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M3 6h6l2 2h10v11H3z"/></svg>';
  const ICON_FILE = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>';
  function makeGroup(name, isDir) {
    const el = document.createElement("div");
    el.className = "group";
    el.innerHTML = (isDir ? ICON_DIR : ICON_FILE) + '<div class="g-text"><div class="g-name"></div><div class="g-meta"></div></div><div class="g-status"></div><div class="bar"><div></div></div>';
    el.querySelector(".g-name").textContent = isDir ? name + " /" : name;
    $("groups").prepend(el);
    return { name, isDir, items: [], el };
  }

  function kindLabel(g) {
    const n = g.items.length;
    if (!g.isDir) return fmt(g.items[0].file.size);
    const photos = g.items.filter((i) => /^image\//.test(i.file.type)).length;
    const videos = g.items.filter((i) => /^video\//.test(i.file.type)).length;
    const what = photos === n ? plural(n, "photo") : videos === n ? plural(n, "video") : plural(n, "file");
    return what + " · " + fmt(g.items.reduce((a, i) => a + i.file.size, 0));
  }

  let painting = false;
  function paint() {
    if (painting) return;
    painting = true;
    requestAnimationFrame(() => {
      painting = false;
      let total = 0, sent = 0, count = 0, done = 0, failed = 0;
      for (const g of groups.values()) {
        let gt = 0, gs = 0, gd = 0, gf = 0;
        for (const it of g.items) { gt += it.file.size; gs += it.state === "done" ? it.file.size : it.sent; if (it.state === "done") gd++; if (it.state === "error") gf++; }
        total += gt; sent += gs; count += g.items.length; done += gd; failed += gf;
        const pct = gt ? Math.round((gs / gt) * 100) : gd === g.items.length ? 100 : 0;
        const st = g.el.querySelector(".g-status");
        const finished = gd === g.items.length;
        g.el.querySelector(".g-meta").textContent = kindLabel(g) + (g.isDir && !finished ? " · " + gd + " of " + g.items.length + " done" : "");
        if (gf && !g.items.some((i) => i.state === "waiting" || i.state === "sending")) {
          st.className = "g-status err";
          st.innerHTML = '<button type="button" class="retry">' + plural(gf, "file") + " did not send. Try again</button>";
          st.querySelector("button").onclick = () => { g.items.forEach((i) => { if (i.state === "error") { i.state = "waiting"; i.tries = 0; queue.push(i); } }); paint(); pump(); };
        } else {
          st.className = "g-status" + (finished ? " done" : "");
          st.textContent = finished ? "Uploaded" : pct + "%";
        }
        const bar = g.el.querySelector(".bar div");
        bar.style.width = (finished ? 100 : pct) + "%";
        bar.classList.toggle("full", finished);
      }
      const pct = total ? Math.floor((sent / total) * 100) : 0;
      $("total-label").textContent = plural(count, "file") + " · " + fmt(total);
      $("total-status").textContent = done === count ? "All uploaded" : failed && !running() ? plural(failed, "file") + " need another try" : pct + "% uploaded · keep this page open";
      $("total-bar").style.width = (done === count ? 100 : pct) + "%";
      $("total-bar").classList.toggle("full", done === count);
      updateDone();
      if (running()) holdAwake(); else letSleep();
    });
  }

  function pump() {
    while (active < PARALLEL && !stopped) {
      const it = queue.find((i) => i.state === "waiting");
      if (!it) break;
      it.state = "sending";
      active++;
      send(it).then(() => { it.state = "done"; it.sent = it.file.size; }, (err) => {
        if (err && err.message === "stopped") it.state = "waiting";
        else { console.warn("upload failed", it.file.name, err); it.state = "error"; }
      }).finally(() => { active--; paint(); pump(); });
    }
  }
  function stopAll() { stopped = true; queue.forEach((i) => { if (i.xhr) i.xhr.abort(); }); }

  const fingerprint = (it) => [who.token.split(".")[0], it.dirs.join("/"), it.file.name, it.file.size, it.file.lastModified].join("|");
  function remember(it, url) { try { localStorage.setItem("to-up:" + fingerprint(it), JSON.stringify({ url, at: Date.now() })); } catch (e) { /* storage full */ } }
  function recall(it) {
    try {
      const v = JSON.parse(localStorage.getItem("to-up:" + fingerprint(it)) || "null");
      return v && Date.now() - v.at < 6 * 24 * 3600 * 1000 ? v.url : null; // Drive keeps an open upload for about a week
    } catch (e) { return null; }
  }
  function forgetUrl(it) { localStorage.removeItem("to-up:" + fingerprint(it)); }

  // One PUT to Drive. Resolves { done, next } where next is the first byte Drive still needs.
  function put(it, url, from, to) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      it.xhr = xhr;
      xhr.open("PUT", url);
      xhr.setRequestHeader("X-GUploader-No-308", "yes");
      const size = it.file.size;
      if (to === null) xhr.setRequestHeader("Content-Range", "bytes */" + size);
      else if (size > 0) xhr.setRequestHeader("Content-Range", "bytes " + from + "-" + (to - 1) + "/" + size);
      xhr.upload.onprogress = (e) => { if (to !== null) { it.sent = from + e.loaded; paint(); } };
      xhr.onload = () => {
        const s = xhr.status;
        const override = xhr.getResponseHeader("X-HTTP-Status-Code-Override");
        let body = null;
        try { body = JSON.parse(xhr.responseText || "null"); } catch (e) { body = null; }
        if ((s === 200 || s === 201) && override !== "308" && body && body.id) return resolve({ done: true });
        if (s === 308 || override === "308" || ((s === 200 || s === 201) && !(body && body.id))) {
          const range = xhr.getResponseHeader("Range");
          const m = range && /bytes=0-(\d+)/.exec(range);
          return resolve({ done: false, next: m ? Number(m[1]) + 1 : to === null ? null : to });
        }
        const err = new Error("http " + s);
        err.status = s;
        reject(err);
      };
      xhr.onerror = () => { const err = new Error("network"); err.status = 0; reject(err); };
      xhr.onabort = () => reject(new Error("stopped"));
      xhr.send(to === null ? null : it.file.slice(from, to));
    });
  }

  async function send(it) {
    const size = it.file.size;
    let url = recall(it);
    let offset = 0;
    if (url) {
      try {
        const st = await put(it, url, 0, null);
        if (st.done) return forgetUrl(it);
        offset = st.next || 0;
      } catch (e) { if (e.message === "stopped") throw e; forgetUrl(it); url = null; }
    }
    if (!url) {
      const j = await call("file", { name: it.file.name, size, type: it.file.type, dirs: it.dirs });
      url = j.url;
      remember(it, url);
    }
    it.sent = offset;
    for (;;) {
      if (stopped) throw new Error("stopped");
      const to = size === 0 ? 0 : Math.min(offset + CHUNK, size);
      try {
        const r = await put(it, url, offset, to);
        it.tries = 0;
        if (r.done) { forgetUrl(it); return; }
        offset = r.next == null ? to : r.next;
        it.sent = offset;
        if (size > 0 && offset >= size) {
          const st = await put(it, url, 0, null);
          if (st.done) { forgetUrl(it); return; }
          offset = st.next || 0;
        }
      } catch (e) {
        if (e.message === "stopped") throw e;
        if (e.status === 404 || e.status === 410) { forgetUrl(it); throw e; } // upload expired; a retry starts it fresh
        if (e.status && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) throw e;
        it.tries++;
        if (it.tries > 12) throw e;
        if (!navigator.onLine) await new Promise((r) => window.addEventListener("online", r, { once: true }));
        await sleep(Math.min(60000, 1000 * 2 ** Math.min(it.tries, 6)));
        try {
          const st = await put(it, url, 0, null);
          if (st.done) { forgetUrl(it); return; }
          if (st.next != null) offset = st.next;
        } catch (e2) { if (e2.message === "stopped") throw e2; }
        it.sent = offset;
      }
    }
  }

  async function holdAwake() {
    if (wakeLock || !("wakeLock" in navigator) || document.visibilityState !== "visible") return;
    try { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => { wakeLock = null; }); } catch (e) { wakeLock = null; }
  }
  function letSleep() { if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; } }
  document.addEventListener("visibilitychange", () => { if (running()) holdAwake(); });
  window.addEventListener("beforeunload", (e) => { if (running()) { e.preventDefault(); e.returnValue = ""; } });

  const zone = $("zone");
  ["dragenter", "dragover"].forEach((t) => zone.addEventListener(t, (e) => { e.preventDefault(); if (who) zone.classList.add("over"); }));
  zone.addEventListener("dragleave", (e) => { if (!zone.contains(e.relatedTarget)) zone.classList.remove("over"); });
  zone.addEventListener("drop", async (e) => {
    e.preventDefault();
    zone.classList.remove("over");
    if (!who) { $("name").focus(); return; }
    $("zone-sub").textContent = "Reading your files...";
    const list = await fromDrop(e.dataTransfer);
    $("zone-sub").textContent = "Everything goes into your folder, " + who.name;
    add(list);
  });
  // Dropping beside the box should never open the file in the browser instead.
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());
  ["pick-folder", "pick-files"].forEach((id) => $(id).addEventListener("change", (e) => { add(fromPicker(e.target.files)); e.target.value = ""; }));
  // Phones and some browsers cannot pick a folder; keep only the button that works.
  if (!("webkitdirectory" in document.createElement("input")) || /iPhone|iPad|Android/i.test(navigator.userAgent)) $("pick-folder-wrap").hidden = true;

  // ---------- Finish ----------
  function doneCount() { let n = 0, b = 0; queue.forEach((i) => { if (i.state === "done") { n++; b += i.file.size; } }); return { n, b }; }
  function updateDone() {
    const { n } = doneCount();
    $("done").disabled = !(who && (n > 0 || bioSaved || $("note").value.trim()));
    $("finish-line").textContent = running() ? "Files are still uploading. Keep this page open, then send." : "All done? Send it all to Yasmine and Anthony.";
  }
  $("note").addEventListener("input", updateDone);
  $("done").addEventListener("click", async () => {
    if (running() && !confirm("Some files are still uploading. Keep this page open until they finish. Send now anyway?")) return;
    const { n, b } = doneCount();
    $("done").disabled = true;
    try {
      clearTimeout(bioTimer);
      if ($("bio").value !== bioSaved) await saveBio();
      const j = await call("done", { files: n, bytes: b, note: $("note").value });
      $("thanks-name").textContent = (who.name || "").split(" ")[0];
      $("thanks-count").textContent = "Received · " + plural(n, "file");
      if (j.emailed) $("thanks-text").textContent = "Yasmine and Anthony have been told your files are in. We have also emailed you a link back here, so you can add more whenever new work leaves the studio.";
      $("finish-form").hidden = true;
      $("thanks").hidden = false;
      $("note").value = "";
      $("thanks").scrollIntoView({ behavior: "smooth", block: "center" });
    } catch (e) {
      $("finish-line").textContent = "That did not go through. Please try again.";
      $("done").disabled = false;
    }
  });
  $("fresh").addEventListener("click", startFresh);
  $("more").addEventListener("click", () => { $("thanks").hidden = true; $("finish-form").hidden = false; $("zone").scrollIntoView({ behavior: "smooth", block: "center" }); });

  showReady();
})();
