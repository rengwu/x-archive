import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { create } from '../server.js'
import { secret, password } from '../store.js'

const item = {
  title: 'Blue forms',
  url: 'https://example.org',
  text: 'Rotating circles',
  tags: ['print'],
  media: [],
  kinds: ['bookmark'],
}
async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return 'http://127.0.0.1:' + server.address().port
}
async function fixture(t, mode = 'archive', options = {}, deps) {
  const dir = mkdtempSync(tmpdir() + '/refs-test-')
  const env = {
    MODE: mode,
    APP_KEY: secret(),
    PUBLIC_URL: 'http://localhost',
    DATA_DIR: dir,
    ...options,
  }
  const service = create(env, deps)
  const { s } = service
  t.after(() => {
    s.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = await listen(t, service.app)
  s.run('INSERT INTO users VALUES(1,?,?)', 'user', password('demo-password'))
  const session = s.issue(1, 'session')
  const api = (path, body, token) =>
    fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : { Cookie: 'cp_' + mode + '=' + session }),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: body ? JSON.stringify(body) : undefined,
    })
  return { ...service, base, api, env }
}
test('X refreshes credentials and merges like and bookmark by string ID, no live requests', async (t) => {
  const { s, jobs } = await fixture(t, 'archive', { X_SYNC_ENABLED: 'true', X_CLIENT_ID: 'test' })
  s.source(1, 'x', { access: 'old', refresh: 'refresh', expires: 0, id: '99' })
  const seen = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    seen.push(url)
    if (url.endsWith('/token'))
      return Response.json({ access_token: 'new', refresh_token: 'rotated', expires_in: 7200 })
    assert.equal(options.headers.Authorization, 'Bearer new')
    return Response.json({
      data: [
        {
          id: '9999999999999999999',
          author_id: '77',
          text: 'saved',
          referenced_tweets: [{ id: '42', type: 'quoted' }],
        },
      ],
      includes: {
        tweets: [{ id: '42', text: 'quote' }],
        users: [{ id: '77', username: 'person', name: 'Person' }],
      },
      meta: { result_count: 1 },
    })
  })
  await jobs.sync(1, 'x')
  assert.equal(seen.length, 3)
  assert.equal(s.source(1, 'x').refresh, 'rotated')
  assert.equal(s.search(1, { q: 'quote' }).total, 1)
  assert.deepEqual(s.search(1).items[0].kinds, ['like', 'bookmark'])
})
test('browser capture maps timeline posts, merges kinds and stops at known posts once complete', async (t) => {
  const { timelineTweets } = await import('../capture.js')
  const user = { core: { screen_name: 'person', name: 'Person' } }
  const tweet = (id, extra = {}) => ({
    __typename: 'Tweet',
    rest_id: id,
    core: { user_results: { result: user } },
    legacy: {
      full_text: 'saved &amp; kept https://t.co/a https://t.co/m',
      created_at: 'Wed Oct 10 20:19:24 +0000 2018',
      entities: { urls: [{ url: 'https://t.co/a', expanded_url: 'https://example.org/a' }] },
      extended_entities: {
        media: [{ url: 'https://t.co/m', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/p.jpg' }],
      },
    },
    ...extra,
  })
  const entry = (result, extra) => ({ content: { itemContent: { tweet_results: { result }, ...extra } } })
  const timeline = {
    data: {
      bookmark_timeline_v2: {
        timeline: {
          instructions: [
            {
              type: 'TimelineAddEntries',
              entries: [
                entry(tweet('1', { quoted_status_result: { result: tweet('2') } })),
                entry({ __typename: 'TweetWithVisibilityResults', tweet: tweet('3') }),
                entry(tweet('4'), { promotedMetadata: {} }),
                entry({ __typename: 'TweetTombstone' }),
                { content: { cursorType: 'Bottom', value: 'next' } },
              ],
            },
          ],
        },
      },
    },
  }
  const posts = timelineTweets(timeline)
  assert.deepEqual(posts.map((p) => p.rest_id), ['1', '3'])
  const { pageTweets, xWebPost } = await import('../capture.js')
  const current = {
    __typename: 'Tweet',
    rest_id: '5',
    core: { user_results: { result: { core: { screen_name: 'now', name: 'Now' } } } },
    details: {
      full_text: 'A &amp; B https://t.co/l https://t.co/m',
      display_text_range: [0, 24],
      created_at_ms: Date.UTC(2026, 11, 1),
    },
    url_entities: [{ url: 'https://t.co/l', expanded_url: 'https://example.org/l' }],
    media_entities2: [
      {
        type: 'video',
        media_url_https: 'https://pbs.twimg.com/v.jpg',
        video_info: {
          variants: [
            { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/v.m3u8' },
            { content_type: 'video/mp4', bitrate: 256, url: 'https://video.twimg.com/low.mp4' },
            { content_type: 'video/mp4', bitrate: 2176, url: 'https://video.twimg.com/high.mp4' },
          ],
        },
      },
    ],
    quoted_tweet_results: { result: { __typename: 'Tweet', rest_id: '6', details: { full_text: 'inner' } } },
  }
  const html = '<script>($R=>$R.push({key:"x",response:' +
    JSON.stringify(JSON.stringify({ data: { entries: [{ content: { tweet_results: { result: current } } }] } })) +
    '}))</script>'
  const [embedded] = pageTweets(html)
  const stream = JSON.stringify([
    { kind: 1, requestId: 2, result: { kind: 0, value: { data: { entries: [entry(current)] } } } },
  ])
  assert.deepEqual(
    pageTweets('<script type="application/json" data-graphql-request-stream nonce="n">' + stream + '</script>'),
    [current],
  )
  assert.deepEqual(xWebPost(embedded, ['like']), {
    title: 'Now',
    author: '@now',
    text: 'A & B https://example.org/l',
    quote: 'inner',
    publishedAt: '2026-12-01T00:00:00.000Z',
    url: 'https://x.com/i/status/5',
    kinds: ['like'],
    tags: [],
    media: [
      { type: 'video', alt: '', poster: 'https://pbs.twimg.com/v.jpg', full: 'https://video.twimg.com/high.mp4' },
    ],
  })
  const calls = []
  const capture = async (options) => {
    calls.push({ ...options, complete: { ...options.complete } })
    return {
      session: { cookies: ['rotated'] },
      bookmark: { posts, ended: true },
      like: { posts: [posts[1]], ended: false },
    }
  }
  const fetched = [],
    local = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return local(url, options)
    fetched.push(String(url))
    return new Response(null, { status: 404 })
  })
  const off = await fixture(t, 'archive', {}, { capture })
  off.s.source(1, 'x', { session: {} })
  await off.jobs.sync(1, 'x')
  assert.equal(off.s.get('SELECT message FROM sources').message, 'X capture disabled by operator')
  assert.equal(calls.length, 0)

  const { s, jobs, api } = await fixture(t, 'archive', { X_CAPTURE_ENABLED: 'true' }, { capture })
  s.source(1, 'x', { session: { cookies: [] } })
  await jobs.sync(1, 'x')
  assert.deepEqual(calls[0].session, { cookies: [] })
  assert.deepEqual(s.source(1, 'x').session, { cookies: ['rotated'] })
  assert.deepEqual(s.source(1, 'x').complete, { bookmark: true })
  const saved = s.search(1).items
  const first = saved.find((p) => p.url.endsWith('/1'))
  assert.equal(first.text, 'saved & kept https://example.org/a')
  assert.equal(first.quote, 'saved & kept https://example.org/a')
  assert.equal(first.author, '@person')
  assert.equal(first.publishedAt, '2018-10-10T20:19:24.000Z')
  assert.deepEqual(first.kinds, ['bookmark'])
  assert.deepEqual(saved.find((p) => p.url.endsWith('/3')).kinds, ['bookmark', 'like'])
  assert.ok(fetched.length && fetched.every((url) => url.startsWith('https://pbs.twimg.com/')))
  assert.match(s.get('SELECT message FROM sources').message, /^Backfill in progress · \d+ media pending$/)
  const me = await (await api('/me')).json()
  assert.equal(me.sources[0].browser, true)
  assert.equal(me.capture, true)

  await jobs.sync(1, 'x')
  assert.equal(calls[1].known('bookmark', '1'), true)
  assert.equal(calls[1].known('like', '1'), false)
  assert.deepEqual(calls[1].complete, { bookmark: true })
})
test('X sync distinguishes forbidden media and retries missing originals without changing notes', async (t) => {
  const capture = async ({ session }) => ({
    session, bookmark: { posts: [], ended: true }, like: { posts: [], ended: true },
  })
  const { s, jobs } = await fixture(t, 'archive', { X_CAPTURE_ENABLED: 'true' }, { capture })
  s.source(1, 'x', { session: { cookies: [] } })
  const media = ['blocked', 'slow'].map((name) => ({
    type: 'video', preview: 'a'.repeat(64), full: 'https://video.twimg.com/' + name + '.mp4',
  }))
  s.put(1, 'x', '42', { ...item, media })
  s.edit(1, [1], { note: 'keep' })
  let retry = false
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('blocked.mp4')) return new Response(null, { status: 403 })
    if (!retry) throw new DOMException('Timed out', 'TimeoutError')
    return new Response('original')
  })
  await jobs.sync(1, 'x')
  const status = () => s.get('SELECT message FROM sources').message
  assert.match(status(), /1 media pending · 1 media unavailable \(HTTP 403\)/)
  retry = true
  await jobs.sync(1, 'x')
  assert.equal(status(), 'Up to date · 1 media unavailable (HTTP 403)')
  const saved = s.search(1, {}, true).items[0]
  assert.equal(saved.note, 'keep')
  assert.equal(saved.media[0].original, null)
  assert.match(saved.media[1].original, /^[a-f0-9]{64}$/)
})
test('a pasted X session connects browser capture without losing archive state', async (t) => {
  const calls = []
  const capture = async (options) => {
    calls.push(options)
    return { session: options.session, bookmark: { posts: [], ended: true }, like: { posts: [], ended: true } }
  }
  const off = await fixture(t, 'archive', {}, { capture })
  assert.equal((await off.api('/x-session', { token: 'a'.repeat(40) })).status, 400)
  const { s, api } = await fixture(t, 'archive', { X_CAPTURE_ENABLED: 'true' }, { capture })
  s.source(1, 'x', { complete: { like: true } })
  assert.equal((await api('/x-session', { token: 'not a token' })).status, 400)
  assert.equal((await api('/x-session', { token: ' auth_token=' + 'ab12'.repeat(10) + '; ' })).status, 200)
  await new Promise((r) => setTimeout(r, 50))
  const c = s.source(1, 'x')
  assert.equal(c.session.cookies[0].value, 'ab12'.repeat(10))
  assert.equal(c.session.cookies[0].domain, '.x.com')
  assert.deepEqual(c.complete, { like: true, bookmark: true })
  assert.equal(calls.length, 1)
  s.source(1, 'x', { access: 'paid' })
  assert.equal((await api('/x-session', { token: 'ab12'.repeat(10) })).status, 400)
})
test('Kaleidostash import is read-only, clones media and marks finished timelines', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { mkdirSync, writeFileSync, readFileSync, existsSync } = await import('node:fs')
  const { importKaleidostash } = await import('../kaleidostash.js')
  const { mediaPath } = await import('../sync.js')
  const sharp = (await import('sharp')).default
  const dir = mkdtempSync(tmpdir() + '/kaleidostash-test-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(dir + '/xsaves.db')
  db.exec(`CREATE TABLE posts(id TEXT PRIMARY KEY,author_id TEXT,name TEXT,handle TEXT,avatar TEXT,
      text TEXT,created_at TEXT,quoted_id TEXT,raw TEXT);
    CREATE TABLE saves(post_id TEXT,kind TEXT,sort INTEGER,PRIMARY KEY(post_id,kind));
    CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT);
    INSERT INTO meta VALUES('complete:like','1');`)
  const raw = (id, full_text, media = []) =>
    JSON.stringify({
      __typename: 'Tweet',
      rest_id: id,
      core: { user_results: { result: { core: { screen_name: 'maker', name: 'Maker' } } } },
      legacy: { full_text, created_at: 'Wed Oct 10 20:19:24 +0000 2018', extended_entities: { media } },
    })
  const photo = { id_str: '501', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/a.jpg' }
  const insert = db.prepare('INSERT INTO posts(id,quoted_id,raw) VALUES(?,?,?)')
  insert.run('10', '11', raw('10', 'saved post', [photo]))
  insert.run('11', '', raw('11', 'quoted words'))
  db.exec("INSERT INTO saves VALUES('10','bookmark',2),('10','like',1)")
  db.close()
  mkdirSync(dir + '/media/10', { recursive: true })
  const image = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#345' } })
    .jpeg()
    .toBuffer()
  writeFileSync(dir + '/media/10/501.jpg', image)
  const before = readFileSync(dir + '/xsaves.db')

  const { s } = await fixture(t, 'archive')
  assert.deepEqual(await importKaleidostash(s, 1, dir), { posts: 1, files: 2 })
  assert.deepEqual(readFileSync(dir + '/xsaves.db'), before)
  const [p] = s.search(1).items
  assert.equal(p.text, 'saved post')
  assert.equal(p.quote, 'quoted words')
  assert.deepEqual(p.kinds, ['bookmark', 'like'])
  assert.deepEqual(readFileSync(mediaPath(s, 1, 'x', p.media[0].original)), image)
  assert.equal((await sharp(mediaPath(s, 1, 'x', p.media[0].preview)).metadata()).width, 960)
  assert.deepEqual(s.source(1, 'x'), { complete: { like: true } })
  assert.deepEqual(await importKaleidostash(s, 1, dir), { posts: 1, files: 0 })
  assert.ok(existsSync(mediaPath(s, 1, 'x', p.media[0].preview)))
})
test('reads an X session from a Chromium profile saved with the mock keychain', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { mkdirSync } = await import('node:fs')
  const { pbkdf2Sync, createCipheriv, createHash } = await import('node:crypto')
  const { profileCookies } = await import('../capture.js')
  const profile = mkdtempSync(tmpdir() + '/profile-test-')
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  mkdirSync(profile + '/Default')
  const db = new DatabaseSync(profile + '/Default/Cookies')
  db.exec(`CREATE TABLE meta(key TEXT,value TEXT); INSERT INTO meta VALUES('version','24');
    CREATE TABLE cookies(host_key TEXT,name TEXT,value TEXT,encrypted_value BLOB,path TEXT,
      expires_utc INTEGER,is_secure INTEGER,is_httponly INTEGER,samesite INTEGER)`)
  const key = pbkdf2Sync('mock_password', 'saltysalt', 1003, 16, 'sha1')
  const seal = (host, value) => {
    const c = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
    const plain = Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from(value)])
    return Buffer.concat([Buffer.from('v10'), c.update(plain), c.final()])
  }
  const add = db.prepare('INSERT INTO cookies VALUES(?,?,?,?,?,?,?,?,?)')
  add.run('.x.com', 'auth_token', '', seal('.x.com', 'secret'), '/', 13500000000000000n, 1, 1, 0)
  add.run('.example.com', 'other', 'plain', null, '/', 0, 0, 0, -1)
  db.close()
  assert.deepEqual(profileCookies(profile), [
    {
      name: 'auth_token',
      value: 'secret',
      domain: '.x.com',
      path: '/',
      expires: 13500000000000000 / 1e6 - 11644473600,
      httpOnly: true,
      secure: true,
      sameSite: 'None',
    },
  ])
  assert.deepEqual(profileCookies(profile + '/missing'), [])
})

test('dashboard access only exposes visible posts and reports withdrawals', async (t) => {
  const { s, api } = await fixture(t)
  const key = s.issue(1, 'mirror')
  s.put(1, 'x', '42', item)
  s.put(2, 'x', '43', item)
  s.edit(1, [1], { note: 'private', add: 'mine' })
  const changes = async (cursor = 0) =>
    (await api('/v1/changes?cursor=' + cursor, null, key)).json()
  const page = await changes()
  assert.deepEqual(page.items, [{ id: 1, payload: item }])
  assert.equal((await api('/api/items', null, key)).status, 403)
  assert.equal((await api('/v1/changes')).status, 403)
  s.edit(1, [1], { hidden: true })
  assert.deepEqual((await changes(page.cursor)).items, [{ id: 1, removed: true }])
  await api('/key', { revoke: true })
  assert.equal((await api('/v1/changes', null, key)).status, 401)
})
