# X Archive

A self-hosted library for X bookmarks and likes. Search posts, play downloaded media, import a Kaleidostash archive and optionally share a read-only feed with [Hyperboard](https://github.com/rengwu/hyperboard).

## Try the demo

Use Node 24 with SQLite FTS5.

```sh
git clone https://github.com/rengwu/x-archive.git
cd x-archive
npm ci
npm run demo
```

Open the printed URL and use the temporary login. The demo uses synthetic data in a temporary directory. Set `DEMO_PORT` to change the port.

## Run locally

For a new installation, create a private configuration and generate a unique key.

```sh
umask 077
cp -n .env.example .env
openssl rand -hex 32
```

Set `APP_KEY` in `.env` to that key and keep it with your backups. Use the exact browser origin for `PUBLIC_URL`. The default is [http://127.0.0.1:4311](http://127.0.0.1:4311). Set `PORT` as well if you change the port. Data is stored in `./data` unless you set `DATA_DIR`.

After installing dependencies, create a user once. In Bash, run the following and enter a password of 12–512 characters.

```bash
read -rsp 'New password ' pass
echo
printf '%s' "$pass" | node --env-file=.env server.js user alex
unset pass
npm start
```

Existing installations can reuse their original key, data directory and environment file with `node --env-file=/path/to/archive.env server.js`. The database remains `archive.sqlite`. Stop the previous service before reusing its data. Only one process should write to a data directory.

## Docker Compose

Use the same `.env` settings. Set `DATA_ROOT` to a private host directory writable by UID/GID 1000. The default is `./data`. Compose binds to loopback by default. Put a private HTTPS reverse proxy in front for remote access.

```bash
docker compose up -d --build
read -rsp 'New password ' pass
echo
printf '%s' "$pass" | docker compose exec -T x-archive node server.js user alex
unset pass
```

Keep the data directory and configuration private. Connection credentials are encrypted. The database, notes and media remain readable on disk. Stop the service before copying its data for a consistent backup.

## Import and capture

Use a screen-equipped Mac with Chromium installed via `npx playwright install chromium` for local sign-in. Install FFmpeg with libx264 and libvpx-vp9 for silent previews. The Docker image includes Chromium, Xvfb and FFmpeg.

To import an existing archive, stop the service and run `node --env-file=.env server.js import-kaleidostash alex /path/to/archive`. The source is read-only. The importer copies media and remembers completed timelines. Then restart the service.

- **Browser capture** is off by default. Set `X_CAPTURE_ENABLED=true` and restart. In Settings → X account, paste your own X session cookie value into the private field. Use Update to renew an expired session. With a local display you can instead stop the service, run `node --env-file=.env server.js x-login alex` and restart. Check the platform terms before enabling capture. Browser automation may lead to account restrictions and may break when X changes.
- **Optional paid API** requires OAuth 2.0 with PKCE, the callback `<PUBLIC_URL>/oauth/callback`, `X_CLIENT_ID` and a secret for confidential clients. Review pricing and set a budget before enabling `X_SYNC_ENABLED=true` and choosing Authorize X.
- **Sync** runs every 21,600 seconds by default. Adjust `SYNC_SECONDS` to change it. Previously observed saves accumulate. Some unlikes, deletions or visibility changes may not be detected. Disconnect deletes the local connection, its items, annotations and media.

### What to expect during capture

- On a desktop, a Chromium window opens and scrolls by itself during each sync, because X serves nothing to headless browsers. Leave it open. In Docker it runs on a virtual display.
- Images and videos stay blank in that window. Capture blocks them to load less, then downloads the media separately.
- Captured posts are saved when the scan finishes. If X limits requests partway (error 429), that scan adds nothing and posts already in the archive are kept. The next scheduled sync tries again.
- A first scan of a long history reads up to 150 pages per timeline and may reach that limit. Set `X_CAPTURE_PAGES` to change the maximum. `X_PAGES` sets the pages per sync for the paid API and defaults to 2.

## Connect Hyperboard

Create a dashboard token under Settings → Dashboard access. Set Hyperboard's `ARCHIVE_URL` to this service's reachable origin and supply the token in Hyperboard settings. The bearer token grants access to `GET /v1/changes?cursor=0` and visible media previews. Hidden items produce removal events. Private notes, personal tags and originals stay here. Replacing or revoking the token invalidates it.

FFmpeg scales silent previews to fit 480 pixels. Up to four encoders can run simultaneously. Up to eight completed previews of 2 MiB or less stay in memory for faster replay. Each request rechecks access.

## Tests

Run `npm test` for isolated service tests. Install Chromium with `npx playwright install chromium` for `npm run test:browser`. Run `npm run test:playback` with Chromium, FFmpeg and ffprobe for generated video tests.
