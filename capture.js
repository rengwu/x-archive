// Free X capture. A real browser window, signed in as the account owner, opens the
// owner's own History page (Bookmarks and Likes) and keeps the post data the page
// loads. X serves nothing to headless browsers, so the window is a normal one,
// placed off screen, or on a virtual display on a server. It only navigates and
// scrolls; it never changes anything on X.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, rmSync } from 'node:fs'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { check } from './store.js'

const unwrap = (r) =>
  r?.__typename === 'TweetWithVisibilityResults'
    ? r.tweet
    : r?.rest_id && (r.details || r.legacy)
      ? r
      : null

// Posts in a timeline response, in display order. Quoted posts stay inside their parent.
export function timelineTweets(json) {
  const out = []
  const walk = (v) => {
    if (!v || typeof v !== 'object') return
    if (Array.isArray(v)) return v.forEach(walk)
    if (v.tweet_results) {
      const t = !v.promotedMetadata && unwrap(v.tweet_results.result)
      if (t) out.push(t)
      return
    }
    for (const k in v) walk(v[k])
  }
  walk(json)
  return out
}

// X also embeds the first page of a timeline in the HTML, either in a JSON script
// element or, in earlier pages, as JSON inside a string.
export function pageTweets(html) {
  const out = []
  for (const m of html.matchAll(/<script\b[^>]*\btype="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) {
    if (!m[1].includes('tweet_results')) continue
    try {
      out.push(...timelineTweets(JSON.parse(m[1])))
    } catch {}
  }
  if (out.length) return out
  for (const m of html.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    if (!m[1].includes('tweet_results')) continue
    try {
      const inner = JSON.parse('"' + m[1] + '"')
      out.push(...timelineTweets(JSON.parse(inner.slice(inner.indexOf('{')))))
    } catch {}
  }
  return out
}

const entities = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }
const decode = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (e) => entities[e])

// Reads both X's current post shape (details, url_entities, media_entities2) and the
// earlier one (legacy) that older archives hold.
export function text(t) {
  if (!t) return ''
  const note = t.note_tweet?.note_tweet_results?.result
  let s, urls
  if (note?.text) {
    s = note.text
    urls = note.entity_set?.urls
  } else {
    s = t.details?.full_text ?? t.legacy?.full_text ?? ''
    // The range is counted in the escaped text and leaves out media links.
    const range = t.details?.display_text_range || t.legacy?.display_text_range
    if (range) s = Array.from(s).slice(range[0], range[1]).join('')
    urls = t.url_entities || t.legacy?.entities?.urls
  }
  for (const u of urls || []) if (u.url && u.expanded_url) s = s.replaceAll(u.url, u.expanded_url)
  for (const m of t.legacy?.extended_entities?.media || []) if (m.url) s = s.replaceAll(m.url, '')
  return decode(s).trim()
}

// Same record shape as the API mapper in sync.js.
export function xWebPost(t, kinds) {
  const user = t.core?.user_results?.result || {}
  const handle = user.core?.screen_name || user.legacy?.screen_name || ''
  const media = []
  for (const m of t.media_entities2 || t.legacy?.extended_entities?.media || []) {
    if (!m.media_url_https) continue
    const video = m.video_info?.variants
      ?.filter((v) => v.content_type === 'video/mp4')
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0]
    media.push({
      type: m.type === 'photo' ? 'image' : 'video',
      alt: m.ext_alt_text || '',
      poster: m.media_url_https,
      full: m.type === 'photo' ? m.media_url_https + '?name=orig' : video?.url,
    })
  }
  const created = new Date(t.details?.created_at_ms ?? t.legacy?.created_at)
  return {
    title: user.core?.name || user.legacy?.name || 'X post',
    author: handle ? '@' + handle : '',
    text: text(t),
    quote: text(unwrap(t.quoted_tweet_results?.result || t.quoted_status_result?.result)),
    publishedAt: isNaN(created) ? undefined : created.toISOString(),
    url: 'https://x.com/i/status/' + t.rest_id,
    kinds,
    tags: [],
    media,
  }
}

// Cookies that a Chromium profile run with --use-mock-keychain saved for X, as
// Playwright storage-state cookies. Chromium encrypts them with a fixed mock key.
export function profileCookies(profile) {
  const file = profile + '/Default/Cookies'
  if (!existsSync(file)) return []
  let db
  try {
    db = new DatabaseSync(file, { readOnly: true })
  } catch {
    return []
  }
  try {
    const version = Number(db.prepare("SELECT value FROM meta WHERE key='version'").get()?.value || 0)
    const key = pbkdf2Sync('mock_password', 'saltysalt', 1003, 16, 'sha1')
    const query = db.prepare(
      `SELECT host_key,name,value,encrypted_value,path,expires_utc,is_secure,is_httponly,samesite
       FROM cookies WHERE host_key IN ('x.com','.x.com')`,
    )
    query.setReadBigInts(true)
    return query.all().map((r) => {
      let value = r.value
      const sealed = Buffer.from(r.encrypted_value || [])
      if (!value && sealed.length > 3) {
        const d = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
        const plain = Buffer.concat([d.update(sealed.subarray(3)), d.final()])
        value = plain.subarray(version >= 24 ? 32 : 0).toString()
      }
      const expires = Number(r.expires_utc / 1000000n) - 11644473600
      return {
        name: r.name,
        value,
        domain: r.host_key,
        path: r.path,
        expires: r.expires_utc ? expires : -1,
        httpOnly: !!r.is_httponly,
        secure: !!r.is_secure,
        sameSite: { 0: 'None', 2: 'Strict' }[Number(r.samesite)] || 'Lax',
      }
    })
  } catch {
    return []
  } finally {
    db.close()
  }
}

async function playwright() {
  try {
    return await import('playwright')
  } catch {
    throw new Error('Browser capture needs Chromium · Run npx playwright install chromium')
  }
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms))

// The session a pasted auth_token cookie stands for. X issues the rest on first load.
export const tokenSession = (token) => ({
  cookies: [
    {
      name: 'auth_token',
      value: token,
      domain: '.x.com',
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: 'None',
    },
  ],
  origins: [],
})

// A server without a screen gets a virtual one (Xvfb) for the length of a capture.
async function display() {
  if (process.platform !== 'linux' || process.env.DISPLAY) return { env: {}, stop() {} }
  for (let n = 99; n < 120; n++) {
    const socket = '/tmp/.X11-unix/X' + n
    if (existsSync(socket) || existsSync('/tmp/.X' + n + '-lock')) continue
    const x = spawn('Xvfb', [':' + n, '-screen', '0', '1280x1600x24', '-nolisten', 'tcp'], {
      stdio: 'ignore',
    })
    let failed = false
    x.on('error', () => (failed = true))
    for (let i = 0; i < 50 && !failed && x.exitCode === null && !existsSync(socket); i++)
      await pause(100)
    if (existsSync(socket)) return { env: { DISPLAY: ':' + n }, stop: () => x.kill() }
    x.kill()
    if (failed) break
  }
  throw new Error('Browser capture needs Xvfb on a server without a display')
}
// The X account a session belongs to, from its twid cookie.
export const account = (session) =>
  session?.cookies?.find((c) => c.name === 'twid')?.value?.replace(/^u%3D|^u=/, '')

// Opens an ordinary browser window, with its own profile and no automation attached,
// so X and Google accept the sign-in. The window closes itself once X has issued a
// session; the session is then read from the profile, which is deleted.
export async function login(profile, minutes = 30) {
  const { chromium } = await playwright()
  const signedIn = () => profileCookies(profile).some((c) => c.name === 'auth_token' && c.value)
  if (!signedIn()) {
    const window = spawn(
      chromium.executablePath(),
      [
        '--user-data-dir=' + profile,
        '--use-mock-keychain',
        '--no-first-run',
        '--no-default-browser-check',
        'https://x.com/i/flow/login',
      ],
      { stdio: 'ignore' },
    )
    const exited = once(window, 'exit')
    // Chromium writes cookies to disk about every 30 seconds.
    for (let waited = 0; waited < minutes * 60000 && window.exitCode === null; waited += 2000) {
      await pause(2000)
      if (signedIn()) {
        await pause(5000)
        break
      }
    }
    if (window.exitCode === null) window.kill('SIGTERM')
    await exited
  }
  check(signedIn(), 'Not signed in · Sign in to X in the window, then wait for it to close')
  const session = { cookies: profileCookies(profile), origins: [] }
  rmSync(profile, { recursive: true, force: true })
  return { session }
}

// Reads each timeline from the top. When the archive already has the history
// (complete), it stops at the first post it has seen before. Otherwise it scrolls
// past known posts and stops after maxPages pages of new ones or at the end.
export async function capture({ session, known, complete = {}, maxPages = 150, visible = false }) {
  const { chromium } = await playwright()
  const screen = await display()
  let b
  try {
    b = await chromium.launch({
      headless: false,
      env: { ...process.env, ...screen.env },
      args: [
        ...(visible ? [] : ['--window-position=-2400,-2400', '--window-size=1280,1600']),
        // Containers give /dev/shm only 64 MB.
        ...(process.platform === 'linux' ? ['--disable-dev-shm-usage'] : []),
      ],
    })
  } catch (e) {
    screen.stop()
    throw e
  }
  try {
    const context = await b.newContext({
      storageState: session,
      viewport: { width: 1280, height: 1600 },
      locale: 'en-US',
    })
    // The archive downloads media itself, so the page does not need to.
    await context.route(/^https:\/\/(pbs|video)\.twimg\.com\//, (r) => r.abort())
    const page = await context.newPage()
    const result = { session }
    for (const [kind, path, operation] of [
      ['bookmark', '/i/history', /bookmark/i],
      ['like', '/i/history/likes', /like|favorite/i],
    ]) {
      const posts = new Map()
      const pending = new Set()
      let responses = 0,
        fresh = 0,
        empty = false,
        failure = null
      const take = (found) => {
        responses++
        if (!found.length) empty = true
        if (found.some((t) => !known(kind, t.rest_id))) fresh++
        for (const t of found) if (!posts.has(t.rest_id)) posts.set(t.rest_id, t)
      }
      const onResponse = (r) => {
        const document = r.request().resourceType() === 'document'
        const op = r.url().match(/\/graphql\/[^/]+\/([^/?]+)/)?.[1]
        if (!document && !operation.test(op || '')) return
        if (!r.ok()) {
          failure = r
          return
        }
        const job = (document ? r.text().then(pageTweets) : r.json().then(timelineTweets))
          .then((found) => (document ? found.length && take(found) : take(found)))
          .catch(() => {})
          .finally(() => pending.delete(job))
        pending.add(job)
      }
      page.on('response', onResponse)
      try {
        await page.goto('https://x.com' + path, { waitUntil: 'domcontentloaded' })
        for (let waited = 0; !responses && !failure && waited < 30000; waited += 500) {
          check(!/\/login|\/i\/flow\//.test(page.url()), 'X session expired · Sign in again')
          await pause(500)
          await Promise.all(pending)
        }
        let idle = 0,
          ended = false
        while (true) {
          if (failure) {
            const e = new Error('X returned HTTP ' + failure.status() + ' · Retrying later')
            e.retry = Number(failure.headers()['x-rate-limit-reset']) * 1000
            throw e
          }
          check(responses, 'X did not load your ' + kind + 's · It showed ' + new URL(page.url()).pathname)
          if (complete[kind] && [...posts.keys()].some((id) => known(kind, id))) break
          if (empty || idle >= 4) {
            ended = true
            break
          }
          if (fresh >= maxPages) break
          const before = responses
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
          await pause(1500 + Math.random() * 1500)
          await Promise.all(pending)
          idle = responses === before ? idle + 1 : 0
        }
        result[kind] = { posts: [...posts.values()], ended }
      } finally {
        page.off('response', onResponse)
      }
    }
    result.session = await context.storageState()
    return result
  } finally {
    await b.close()
    screen.stop()
  }
}
