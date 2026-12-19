import express from 'express'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { readFileSync, rmSync } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { z } from 'zod'
import { check, hash, secret, password, openStore } from './store.js'
import { scheduler, mediaPath, callback, exchange, request } from './sync.js'
import { login, tokenSession } from './capture.js'
import { importKaleidostash, findArchive } from './kaleidostash.js'

const filters = z.object(
  Object.fromEntries(
    ['source', 'q', 'tag', 'kind', 'author', 'media', 'cursor', 'hidden', 'limit'].map((k) => [
      k,
      z.string().max(300).optional(),
    ]),
  ),
)
const str = z.string().trim().min(1).max(80)
function clean(p) {
  p.media = p.media.map(({ type, alt, preview, original }) => ({
    type,
    alt,
    preview: !!preview,
    original: !!original,
  }))
  return p
}
export function create(env, { capture } = {}) {
  const mode = 'archive'
  check(!env.MODE || env.MODE === mode, 'Expected MODE=archive')
  check(
    new URL(env.PUBLIC_URL).origin === env.PUBLIC_URL,
    'PUBLIC_URL must be an HTTP(S) origin without a trailing slash',
  )
  const s = openStore(env.DATA_DIR || 'data', env.APP_KEY, mode)
  const jobs = scheduler(s, env, capture)
  const app = express(),
    oauth = new Map(),
    attempts = new Map()
  const secure = env.PUBLIC_URL.startsWith('https://')
  const cookie = 'cp_' + mode
  app.disable('x-powered-by')
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    })
    if (req.headers.origin && req.headers.origin !== env.PUBLIC_URL) return res.sendStatus(403)
    if (req.method !== 'GET' && !req.is('application/json')) return res.sendStatus(415)
    next()
  })
  app.use(express.json({ limit: '64kb' }))
  app.use(express.static(resolve(import.meta.dirname, 'public')))
  app.get('/icons.js', (req, res) => res.sendFile(resolve(import.meta.dirname, 'node_modules/lucide/dist/umd/lucide.min.js')))
  app.get('/health', (_, res) => res.json({ mode }))
  app.post('/login', (req, res) => {
    const { name, pass } = z.object({ name: str, pass: z.string().max(512) }).parse(req.body)
    const now = Date.now(),
      ip = req.ip
    if ((attempts.get(ip)?.until || 0) < now) attempts.set(ip, { until: now + 60000, count: 0 })
    check(++attempts.get(ip).count <= 12, 'Try again in a minute', 429)
    const user = s.get('SELECT * FROM users WHERE name=?', name)
    check(password(pass, user?.pass) && user, 'Invalid name or password', 401)
    res
      .cookie(cookie, s.issue(user.id, 'session'), {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        maxAge: 604800000,
      })
      .json({ ok: true })
  })
  app.use((req, res, next) => {
    const bearer = req.get('authorization')?.match(/^Bearer (.+)$/i)?.[1]
    const token =
      bearer ||
      req.headers.cookie
        ?.split(/; */)
        .find((x) => x.startsWith(cookie + '='))
        ?.split('=')[1]
    const auth = s.get(
      'SELECT * FROM keys WHERE digest=? AND (expires IS NULL OR expires>?)',
      hash(token || ''),
      Date.now(),
    )
    check(auth && (bearer ? auth.scope === 'mirror' : auth.scope === 'session'), 'Please sign in', 401)
    req.owner = auth.owner
    req.auth = auth
    req.personal = auth.scope === 'session'
    next()
  })
  function detail(req, id) {
    const row = s.get('SELECT * FROM items WHERE id=? AND owner=? AND removed=0', id, req.owner)
    check(row && (req.personal || !row.hidden), 'Unavailable', 404)
    return s.item(row, req.personal)
  }
  function media(req, id, index, original = false) {
    const p = detail(req, id),
      m = p.media[Number(index)]
    const key = original ? m?.original : m?.preview
    check(/^[a-f0-9]{64}$/.test(key), 'Media unavailable', 404)
    return {
      path: resolve(mediaPath(s, req.owner, p.source, key)),
      mime: original ? (m.type === 'video' ? 'video/mp4' : 'application/octet-stream') : 'image/jpeg',
    }
  }
  app.get('/api/items/:id/media/:i', (req, res) => {
    const original = req.query.original === '1'
    check(!original || req.personal, 'Preview only', 403)
    const { path, mime } = media(req, req.params.id, req.params.i, original)
    res.type(mime).sendFile(path)
  })
  // Dashboard tokens can stream a silent, scaled preview, never the original file.
  let encoders = 0
  // Keep at most eight completed short loops in archive memory. Always recheck
  // the item's visibility and credentials before returning cached bytes.
  const previews = new Map()
  // Let FFmpeg fill the player buffer immediately, then pace longer videos.
  // Older distributions ship FFmpeg without the initial burst option.
  let burst = []
  execFile('ffmpeg', ['-readrate_initial_burst', '1', '-version'], (error) => {
    if (!error) burst = ['-readrate_initial_burst', '1']
  })
  app.get('/api/items/:id/media/:i/motion', async (req, res) => {
    check(req.personal || req.auth.scope === 'mirror', 'Forbidden', 403)
    const { id, i } = req.params
    const p = detail(req, id)
    check(p.source === 'x' && /^\d+$/.test(i) && p.media[Number(i)]?.type === 'video', 'Unavailable', 404)
    const webm = req.query.format === 'webm'
    const mime = webm ? 'video/webm' : 'video/mp4'
    const { path } = media(req, id, i, true)
    const key = path + ':' + mime
    if (previews.has(key)) return res.type(mime).send(previews.get(key))
    check(encoders < 4, 'Preview busy', 503)
    // Send frames before the next keyframe, especially on high resolution inputs.
    const output = webm
      ? ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '6', '-lag-in-frames', '0',
         '-cluster_time_limit', '80', '-f', 'webm']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
         '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '80000', '-f', 'mp4']
    const child = spawn('ffmpeg', [
      '-nostdin', '-protocol_whitelist', 'file', '-threads', '4', '-filter_threads', '2',
      '-readrate', '2', ...burst, '-f', 'mov', '-i', path,
      '-map', '0:v:0', '-an', '-map_metadata', '-1', '-map_chapters', '-1',
      '-vf', 'fps=24,scale=480:480:force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-pix_fmt', 'yuv420p', '-threads', '2', '-g', '12', '-b:v', '650k', '-flush_packets', '1', ...output, 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'ignore'] })
    encoders++
    let chunks = [], size = 0
    child.stdout.on('data', (chunk) => {
      size += chunk.length
      if (size > 2 * 1024 ** 2) chunks = null
      else chunks.push(chunk)
    })
    child.once('close', (code) => {
      encoders--
      if (res.destroyed) return
      if (code === 0 && size && chunks) {
        if (previews.size >= 8) previews.delete(previews.keys().next().value)
        previews.set(key, Buffer.concat(chunks))
      }
      if (code !== 0 || !size) {
        if (!res.headersSent) return res.sendStatus(503)
        return res.destroy()
      }
      res.end()
    })
    child.on('error', () => {
      if (!res.headersSent && !res.destroyed) res.sendStatus(503)
      else res.destroy()
    })
    res.once('close', () => {
      if (child.exitCode === null) child.kill()
    })
    res.type(mime)
    child.stdout.pipe(res, { end: false })
  })
  app.use((req, res, next) => {
    if (req.auth.scope !== 'mirror') return next()
    check(req.path === '/v1/changes' && req.method === 'GET', 'Forbidden', 403)
    next()
  })
  app.get('/v1/changes', (req, res) => {
    check(req.auth.scope === 'mirror', 'Mirror token required', 403)
    const cursor = z.coerce
      .number()
      .int()
      .nonnegative()
      .parse(req.query.cursor || 0)
    const rows = s.all(
      'SELECT * FROM items WHERE owner=? AND revision>? ORDER BY revision LIMIT 101',
      req.owner,
      cursor,
    )
    const items = rows
      .slice(0, 100)
      .map((r) =>
        r.removed || r.hidden
          ? { id: r.id, removed: true }
          : { id: r.id, payload: clean(JSON.parse(r.payload)) },
      )
    res.json({ items, cursor: rows[items.length - 1]?.revision ?? cursor, more: rows.length > 100 })
  })
  app.get('/api/items', (req, res) => {
    const result = s.search(req.owner, filters.parse(req.query), true)
    result.items.forEach(clean)
    res.json(result)
  })
  app.get('/api/items/:id', (req, res) => res.json(clean(detail(req, req.params.id))))
  app.use((req, res, next) => {
    check(req.personal, 'Read only', 403)
    next()
  })
  app.post('/logout', (req, res) => {
    s.run('DELETE FROM keys WHERE digest=?', req.auth.digest)
    res.clearCookie(cookie).json({})
  })
  app.get('/me', (req, res) => {
    const owner = req.owner
    const tags = s.all(
      `SELECT tag,count(*) n FROM (
      SELECT i.id,j.value tag FROM items i,json_each(i.labels) j WHERE owner=? AND removed=0 AND hidden=0
      UNION SELECT i.id,j.value FROM items i,json_each(i.payload,'$.tags') j WHERE owner=? AND removed=0 AND hidden=0)
      GROUP BY tag ORDER BY n DESC,tag`,
      owner,
      owner,
    )
    const sources = s
      .all('SELECT source,last,message,due FROM sources WHERE owner=?', owner)
      .map((r) => ({
        ...r,
        running: jobs.running(owner, r.source),
        browser: !!s.source(owner, r.source)?.session,
      }))
    const counts = s.all(
      'SELECT source,count(*) n FROM items WHERE owner=? AND removed=0 AND hidden=0 GROUP BY source',
      owner,
    )
    res.json({
      name: s.get('SELECT name FROM users WHERE id=?', owner).name,
      mode,
      tags,
      counts,
      sources,
      views: s.all('SELECT * FROM views WHERE owner=? ORDER BY name', owner),
      enabled: !!(env.X_CLIENT_ID && env.X_SYNC_ENABLED === 'true'),
      capture: env.X_CAPTURE_ENABLED === 'true',
      key: !!s.get("SELECT 1 FROM keys WHERE owner=? AND scope!='session'", owner),
    })
  })
  app.post('/edit', (req, res) => {
    const edit = z
      .object({
        ids: z.array(z.number().int().positive()).min(1).max(500),
        note: z.string().max(8000).optional(),
        add: str.optional(),
        remove: str.optional(),
        hidden: z.boolean().optional(),
      })
      .parse(req.body)
    s.edit(req.owner, edit.ids, edit)
    res.json({})
  })
  app.post('/view', (req, res) => {
    const name = str.parse(req.body.name)
    if (req.body.filters)
      s.run(
        'INSERT OR REPLACE INTO views VALUES(?,?,?)',
        req.owner,
        name,
        JSON.stringify(filters.parse(req.body.filters)),
      )
    else s.run('DELETE FROM views WHERE owner=? AND name=?', req.owner, name)
    res.json({})
  })
  app.post('/key', (req, res) => {
    const scope = 'mirror'
    s.run('DELETE FROM keys WHERE owner=? AND scope=?', req.owner, scope)
    res.json({ token: req.body.revoke ? null : s.issue(req.owner, scope) })
  })
  app.post('/source', (req, res) => {
    const name = z.literal('x').parse(req.body.source)
    check(!jobs.running(req.owner, name), 'Wait for sync to finish')
    if (req.body.disconnect) {
      if (name === 'x') oauth.delete(req.owner)
      s.transaction(() => {
        s.run('DELETE FROM sources WHERE owner=? AND source=?', req.owner, name)
        for (const r of s.all('SELECT remote FROM items WHERE owner=? AND source=?', req.owner, name))
          s.put(req.owner, name, r.remote, null, true)
        s.run(
          "UPDATE items SET remote='disconnected:'||id,labels='[]',note='' WHERE owner=? AND source=?",
          req.owner,
          name,
        )
      })
      rmSync(mediaPath(s, req.owner, name, ''), { force: true, recursive: true })
      previews.clear()
    } else void jobs.sync(req.owner, name)
    res.json({})
  })
  // Browser capture on a server: the owner pastes the auth_token cookie from x.com.
  app.post('/x-session', (req, res) => {
    check(env.X_CAPTURE_ENABLED === 'true', 'Set X_CAPTURE_ENABLED on the server first')
    const token = z
      .string()
      .max(1024)
      .parse(req.body.token)
      .trim()
      .replace(/^auth_token=|;$/g, '')
    check(/^[0-9a-f]{20,200}$/i.test(token), 'Paste the value of the auth_token cookie')
    const previous = s.source(req.owner, 'x')
    check(!previous?.access, 'Disconnect the X API connection first')
    check(!jobs.running(req.owner, 'x'), 'Wait for the current sync to finish')
    s.source(req.owner, 'x', { ...previous, session: tokenSession(token) })
    void jobs.sync(req.owner, 'x')
    res.json({})
  })
  app.post('/oauth/start', (req, res) => {
    check(
      env.X_CLIENT_ID && env.X_SYNC_ENABLED === 'true' && !jobs.running(req.owner, 'x'),
      'Check X configuration',
    )
    const state = secret(),
      verifier = secret()
    oauth.set(req.owner, { state, verifier, expires: Date.now() + 600000 })
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: env.X_CLIENT_ID,
      redirect_uri: callback(env),
      scope: 'tweet.read users.read like.read bookmark.read offline.access',
      state,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    })
    res.json({ url: 'https://x.com/i/oauth2/authorize?' + params })
  })
  app.get('/oauth/callback', async (req, res) => {
    const auth = oauth.get(req.owner)
    check(
      auth && auth.expires > Date.now() && auth.state === req.query.state && req.query.code,
      'Expired sign-in',
    )
    oauth.delete(req.owner)
    const tokens = await exchange(env, {
      grant_type: 'authorization_code',
      code: req.query.code,
      code_verifier: auth.verifier,
      redirect_uri: callback(env),
    })
    const { data } = await (
      await request('https://api.x.com/2/users/me', { Authorization: 'Bearer ' + tokens.access })
    ).json()
    check(data?.id && tokens.refresh, 'Missing user or refresh token')
    const previous = s.source(req.owner, 'x')
    check(!previous || previous.id === data.id, 'Reconnect the same X account or disconnect it first')
    check(!jobs.running(req.owner, 'x'), 'Wait for the current sync to finish')
    s.source(req.owner, 'x', { ...previous, ...tokens, id: data.id })
    void jobs.sync(req.owner, 'x')
    res.redirect('/')
  })
  app.use((req, res) => res.sendStatus(404))
  app.use((e, req, res, next) => {
    if (res.headersSent) return next(e)
    const status = e instanceof z.ZodError ? 400 : e.status || 500
    res
      .status(status)
      .json({
        error:
          status >= 500 ? 'Request failed' : e instanceof z.ZodError ? 'Check input values' : e.message,
      })
  })
  return { app, s, jobs }
}
if (import.meta.main) {
  const env = process.env
  env.PUBLIC_URL ||= 'http://127.0.0.1:' + (env.PORT || 4311)
  const { app, s, jobs } = create(env)
  if (process.argv[2] === 'x-login') {
    // Opens a browser window on this machine to sign in to X for browser capture.
    const user = s.get('SELECT id FROM users WHERE name=?', str.parse(process.argv[3]))
    check(user, 'Create the user first')
    check(!s.source(user.id, 'x')?.access, 'Disconnect the X API connection first')
    console.log('Sign in to X in the window that opens. It closes by itself when you are done.')
    const { session } = await login(s.dir + '/x-login')
    s.source(user.id, 'x', { ...s.source(user.id, 'x'), session })
    s.run("UPDATE sources SET due=0,message='Signed in' WHERE owner=? AND source='x'", user.id)
    console.log('Signed in to X')
    s.db.close()
  } else if (process.argv[2] === 'import-kaleidostash') {
    // Copies posts and media from a Kaleidostash archive on this machine, read-only.
    const user = s.get('SELECT id FROM users WHERE name=?', str.parse(process.argv[3]))
    check(user, 'Create the user first')
    const { posts, files } = await importKaleidostash(s, user.id, process.argv[4] || findArchive())
    console.log('Imported ' + posts + ' posts and ' + files + ' media files')
    s.db.close()
  } else if (process.argv[2] === 'user') {
    const name = str.parse(process.argv[3]),
      pass = readFileSync(0, 'utf8').trim()
    check(pass.length >= 12 && pass.length <= 512, 'Use a password of 12–512 characters')
    s.run('INSERT INTO users(name,pass) VALUES(?,?)', name, password(pass))
    s.db.close()
  } else {
    app.listen(Number(env.PORT || 4311), env.HOST || '127.0.0.1', () =>
      console.log('X Archive', env.PUBLIC_URL),
    )
    setInterval(jobs.tick, 30000)
    jobs.tick()
  }
}
