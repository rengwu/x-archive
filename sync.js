import { existsSync, mkdirSync, renameSync, rmSync, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import sharp from 'sharp'
import { hash, check } from './store.js'
import { capture as captureX, xWebPost, account } from './capture.js'

export const callback = (env) => env.PUBLIC_URL + '/oauth/callback'
export async function request(url, headers = {}, body, timeout = 60000) {
  const r = await fetch(url, {
    headers,
    body,
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  })
  if (!r.ok) {
    await r.body?.cancel()
    const e = new Error(
      'Source returned HTTP ' + r.status + (r.status === 401 ? ' · Reconnect your account' : ''),
    )
    e.retry = Number(r.headers.get('x-rate-limit-reset')) * 1000
    e.httpStatus = r.status
    throw e
  }
  return r
}
export async function exchange(env, params) {
  const form = new URLSearchParams(params)
  const headers = {}
  if (env.X_CLIENT_SECRET)
    headers.Authorization =
      'Basic ' + Buffer.from(env.X_CLIENT_ID + ':' + env.X_CLIENT_SECRET).toString('base64')
  else form.set('client_id', env.X_CLIENT_ID)
  const r = await (await request('https://api.x.com/2/oauth2/token', headers, form)).json()
  check(r.access_token, 'X authorization failed')
  return { access: r.access_token, refresh: r.refresh_token, expires: Date.now() + r.expires_in * 1000 }
}
export const mediaPath = (s, owner, source, key) => s.dir + '/media/' + owner + '/' + source + '/' + key
async function download(s, owner, source, url, headers = {}, original = false) {
  const key = hash(url + (original ? 'original' : 'preview'))
  const path = mediaPath(s, owner, source, key)
  if (existsSync(path)) return key
  mkdirSync(mediaPath(s, owner, source, ''), { recursive: true })
  // The request timeout covers the whole body, including large video originals.
  const r = await request(url, headers, undefined, original ? 300000 : 60000)
  let left = original ? 256 * 1024 ** 2 : 20 * 1024 ** 2
  async function* bytes() {
    for await (const chunk of r.body) {
      left -= chunk.length
      check(left >= 0, 'Media size limit exceeded')
      yield chunk
    }
  }
  try {
    const transforms = original
      ? []
      : [
          sharp({ limitInputPixels: 50000000 })
            .rotate()
            .resize(960, 960, { fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 82 }),
        ]
    await pipeline(bytes(), ...transforms, createWriteStream(path + '.part'))
    renameSync(path + '.part', path)
    return key
  } finally {
    rmSync(path + '.part', { force: true })
  }
}
export function xPost(post, includes, kinds) {
  const author = includes.users?.find((u) => u.id === post.author_id)
  const quoteId = post.referenced_tweets?.find((r) => r.type === 'quoted')?.id
  const quote = includes.tweets?.find((t) => t.id === quoteId)
  const text = (t) => t?.note_tweet?.text || t?.text || ''
  const media = []
  for (const id of post.attachments?.media_keys || []) {
    const m = includes.media?.find((m) => m.media_key === id)
    if (!m) continue
    const video = m.variants
      ?.filter((v) => v.content_type === 'video/mp4')
      .sort((a, b) => b.bit_rate - a.bit_rate)[0]
    media.push({
      type: m.type === 'photo' ? 'image' : 'video',
      alt: m.alt_text || '',
      poster: m.preview_image_url || m.url,
      full: m.url || video?.url,
    })
  }
  return {
    title: author?.name || 'X post',
    author: author ? '@' + author.username : '',
    text: text(post),
    quote: text(quote),
    publishedAt: post.created_at,
    url: 'https://x.com/i/status/' + post.id,
    kinds,
    tags: [],
    media,
  }
}
export function scheduler(s, env, capture = captureX) {
  const active = new Set()
  const running = (owner, name) => active.has(owner + ':' + name)
  async function sync(owner, name) {
    const key = owner + ':' + name
    if (active.has(key)) return
    active.add(key)
    let pending = 0,
      denied = 0
    const mark = (message, due, success = false) =>
      s.run(
        'UPDATE sources SET message=?,due=?,last=CASE WHEN ? THEN ? ELSE last END WHERE owner=? AND source=?',
        message,
        due,
        +success,
        Date.now(),
        owner,
        name,
      )
    async function file(...args) {
      try {
        return await download(s, owner, name, ...args)
      } catch (error) {
        if (error.httpStatus === 403) denied++
        else pending++
        return null
      }
    }
    // Adds a save kind to a post, keeping media already downloaded. True if the post had it.
    function merge(id, kind, make) {
      const old = s.get(
        'SELECT payload FROM items WHERE owner=? AND source=? AND remote=?',
        owner,
        name,
        id,
      )
      const prev = old ? JSON.parse(old.payload) : {}
      const kinds = new Set(prev.kinds)
      const had = kinds.has(kind)
      kinds.add(kind)
      const p = make([...kinds])
      for (const m of p.media) {
        const saved = prev.media?.find((v) => v.poster === m.poster)
        if (saved) {
          m.preview = saved.preview
          m.original = saved.original
        }
      }
      s.put(owner, name, id, p)
      return had
    }
    try {
      const c = s.source(owner, name)
      if (!c) return
      const save = () => s.source(owner, name, c)
      let more = false
      if (c.session) {
        if (env.X_CAPTURE_ENABLED !== 'true') throw new Error('X capture disabled by operator')
        const seen = new Map()
        for (const r of s.all(
          'SELECT remote,payload FROM items WHERE owner=? AND source=? AND removed=0',
          owner,
          name,
        ))
          seen.set(r.remote, new Set(JSON.parse(r.payload).kinds))
        c.complete ||= {}
        const got = await capture({
          session: c.session,
          known: (kind, id) => !!seen.get(id)?.has(kind),
          complete: c.complete,
          maxPages: Number(env.X_CAPTURE_PAGES) || 150,
        })
        s.transaction(() => {
          c.session = got.session
          // A session for a different X account starts its history over.
          const id = account(got.session)
          if (c.account && id && c.account !== id) c.complete = {}
          c.account = id || c.account
          for (const kind of ['bookmark', 'like']) {
            for (const t of got[kind].posts) merge(t.rest_id, kind, (kinds) => xWebPost(t, kinds))
            if (got[kind].ended) c.complete[kind] = true
            more ||= !c.complete[kind]
          }
          save()
        })
      } else {
        if (!c.access) throw new Error('X not signed in')
        if (env.X_SYNC_ENABLED !== 'true') throw new Error('X polling disabled by operator')
        if (Date.now() + 120000 >= c.expires) {
          const refreshed = await exchange(env, {
            grant_type: 'refresh_token',
            refresh_token: c.refresh,
          })
          Object.assign(c, refreshed, { refresh: refreshed.refresh || c.refresh })
          save()
        }
        const headers = { Authorization: 'Bearer ' + c.access }
        for (const [kind, path] of [
          ['like', 'liked_tweets'],
          ['bookmark', 'bookmarks'],
        ]) {
          const qs = new URLSearchParams({
            max_results: '50',
            'tweet.fields': 'created_at,author_id,attachments,referenced_tweets,note_tweet',
            expansions: 'author_id,attachments.media_keys,referenced_tweets',
            'media.fields': 'url,preview_image_url,variants,alt_text,type',
          })
          for (let pageNo = 0; pageNo < Number(env.X_PAGES || 2); pageNo++) {
            if (c[kind]) qs.set('pagination_token', c[kind])
            const page = await (
              await request('https://api.x.com/2/users/' + c.id + '/' + path + '?' + qs, headers)
            ).json()
            check(page.meta && (!page.errors?.length || page.data?.length), 'Incomplete X response')
            let overlap = false
            s.transaction(() => {
              for (const post of page.data || [])
                if (merge(post.id, kind, (kinds) => xPost(post, page.includes || {}, kinds)))
                  overlap = true
              c[kind] = overlap ? null : page.meta.next_token || null
              save()
            })
            if (!c[kind]) break
          }
          more = more || !!c[kind]
        }
      }
      for (const row of s.all(
        "SELECT remote,payload FROM items WHERE owner=? AND removed=0 AND json_array_length(payload,'$.media')>0",
        owner,
      )) {
        const p = JSON.parse(row.payload)
        const fetchX = async (url, full) => {
          if (!url || !/^https:\/\/(pbs|video)\.twimg\.com\//.test(url)) return null
          return file(url, {}, full)
        }
        for (const m of p.media) {
          m.preview ||= await fetchX(m.poster, false)
          m.original ||= await fetchX(m.full, true)
        }
        s.transaction(() => s.put(owner, name, row.remote, p))
      }
      const seconds = Math.max(60, Number(env.SYNC_SECONDS) || 21600)
      mark(
        [
          more ? 'Backfill in progress' : 'Up to date',
          pending ? pending + ' media pending' : '',
          denied ? denied + ' media unavailable (HTTP 403)' : '',
        ]
          .filter(Boolean)
          .join(' · '),
        Date.now() + seconds * 1000,
        true,
      )
    } catch (e) {
      const message =
        e.status || /^(Source returned|X |Browser capture)/.test(e.message)
          ? e.message
          : 'Sync failed · Check connection and credentials'
      const wait = Math.max(900, Number(env.SYNC_SECONDS) || 21600)
      mark(message, Math.max(Date.now() + wait * 1000, e.retry || 0))
    } finally {
      active.delete(key)
    }
  }
  function tick() {
    for (const r of s.all('SELECT owner,source FROM sources WHERE due<=?', Date.now()))
      void sync(r.owner, r.source)
  }
  return { tick, sync, running }
}
