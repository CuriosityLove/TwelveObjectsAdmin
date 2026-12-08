# Twelve Objects Inventory

The gallery's private inventory and invoicing at **admin.twelveobjects.com**: pieces, artists, clients, agreement terms, invoices, payments owed, follow-ups, photos and files links. Sign-in is limited to @twelveobjects.com Google accounts. It installs on a phone as an app.

## How it is built

- `server.js`: Node and Express. Serves the app and a small API, and pushes live updates to open pages.
- `lib/db.js`: Postgres. Pieces, artists, clients, invoices and settings are stored as JSON records, and photos are stored in the database too.
- Invoices: built from pieces in the inventory, downloaded as branded PDFs (jsPDF, served from `node_modules`). Marking an invoice sent puts its pieces on hold; paying it in full marks them sold and schedules consignment payouts 30 days out. The default sales tax rate is in Invoice settings.
- `lib/auth.js`: Google sign-in with a signed session cookie. Only `ALLOWED_DOMAIN` accounts, plus anyone listed in `ALLOWED_EMAILS`, get in.
- `public/`: the inventory screens (`index.html`, `app.js`), the connection layer (`shim.js`), the sign-in page, and the phone install files.
- `scripts/import.js`: loads records from a JSON file. On first boot, `data/initial.json` (the sample pieces, marked Sample, with a Remove samples button) is imported automatically if the database is empty.

## Going live on Render

1. **Google sign-in.** In Google Cloud Console, open APIs & Services, then Credentials, then Create OAuth client ID.
   - Type: Web application.
   - Authorized redirect URI: `https://admin.twelveobjects.com/auth/callback`.
   - On the OAuth consent screen, choose **Internal**, so only twelveobjects.com accounts can use it.
   - Keep the client ID and secret.
2. **Render.** Go to New, then Blueprint, then choose this repository. Render reads `render.yaml` and creates the database and the app. When asked, fill in:
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
   - `ALLOWED_EMAILS` (optional): outside people allowed in, separated by commas
3. **Domain.** Where twelveobjects.com's DNS is managed, add a **CNAME** record: name `admin`, value `twelve-objects-admin.onrender.com`. Render issues the HTTPS certificate on its own.
4. Open https://admin.twelveobjects.com and sign in.

On a phone, open the site, then tap Share and Add to Home Screen (iPhone) or Install app (Android).

## Artist upload page

One shared link for every artist: **https://upload.twelveobjects.com/ACCESS-WORD**. An artist types their name and email, which makes their own folder inside **Twelve Objects Uploads** in Google Drive, writes a bio that saves as they type, and drops whole folders or any number of files of any size. Files go from the artist's browser straight to Drive in 16 MB pieces, so a big video picks up where it left off after a dropped connection. When they press "Let Twelve Objects know", you get an email with a link to their folder, and (if `UPLOAD_EMAIL_ARTIST` is on) they get a thank-you with the link back.

- Returning artists are matched by **email**, so a typo in their name never makes a second folder.
- Each artist folder holds their files (folder structure kept), plus Google Docs: *Artist details*, *Bio and statement*, *Upload notes* (one line per batch, e.g. "Dec 8, 2026 · 148 files: photos of Tether") and *Notes from the artist*.
- On upload.twelveobjects.com only the upload page exists; the admin is never reachable there. The page also works at admin.twelveobjects.com/upload/ACCESS-WORD.
- Guard rails: the access word, a signed folder pass for each artist, request limits per visitor, and `UPLOAD_DAILY_GB` (default 250 GB) per artist per day.
- Code: `lib/upload.js` (routes), `lib/google.js` (Drive and Gmail with a service account, no extra packages), `public/upload/` (the page).

### Setting it up (once)

1. **Google Cloud** (the project that holds the sign-in client): APIs & Services > Library, enable **Google Drive API** and **Gmail API**.
2. IAM & Admin > Service accounts > Create, named `artist-uploads`. Open it, Keys > Add key > JSON. Keep the downloaded file safe. Note its **Client ID** (a long number on the Details tab).
3. **Google Admin** (admin.google.com) > Security > Access and data control > API controls > Manage Domain Wide Delegation > Add new. Client ID from step 2, scopes:
   `https://www.googleapis.com/auth/drive,https://www.googleapis.com/auth/gmail.send`
   This lets the app save files into am@twelveobjects.com's Drive and send the notification emails from that address.
4. **Drive**: nothing to do. The first upload creates a main folder called **Twelve Objects Uploads** in am@twelveobjects.com's My Drive, with one folder per artist inside it. (To use a different existing folder, for example in a shared drive, set `UPLOAD_DRIVE_FOLDER_ID` to the ID after `/folders/` in its address.)
5. **Render** > twelve-objects-admin > Environment, add:
   - `GOOGLE_SERVICE_ACCOUNT_JSON`: paste the whole key file from step 2
   - `UPLOAD_LINK_KEY`: the access word in the link, e.g. `olympic` (letters only, not case sensitive)
   - `UPLOAD_HOST` = `upload.twelveobjects.com`, `GOOGLE_ACT_AS` = `am@twelveobjects.com`, `UPLOAD_NOTIFY_EMAIL` = `am@twelveobjects.com` (several allowed, comma separated), `UPLOAD_EMAIL_ARTIST` = `true`
6. **Domain**: Render > Settings > Custom Domains > add `upload.twelveobjects.com`. Where the DNS is managed, add a **CNAME**: name `upload`, value `twelve-objects-admin.onrender.com`.
7. Open https://upload.twelveobjects.com/ACCESS-WORD, upload a test file, and check it lands in Twelve Objects Uploads.

To change the access word later, change `UPLOAD_LINK_KEY`; the old link stops working.

## Local development

```
cp .env.example .env    # set DATABASE_URL; leave GOOGLE_CLIENT_ID empty to sign in as DEV_USER
npm install
npm run dev             # http://localhost:3000
npm test
```

## Backups

Render backs up paid Postgres databases automatically; see the database page in Render for restore options. A CSV of the inventory is available any time from Inventory, then Export CSV.
