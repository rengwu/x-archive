// Imports an archive made by the Kaleidostash Mac app (also stash, Mosaic or xsaves)
// into X Archive. The source archive is opened read-only and never changed.
// Media is cloned from its files, so nothing is downloaded again.
import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { check, hash } from './store.js'
import { mediaPath } from './sync.js'
import { text, xWebPost } from './capture.js'

const names = ['kaleidostash', 'stash', 'mosaic', 'xsaves']

// A copy-on-write clone, so imported media takes no extra space. Node's FICLONE flag
// falls back to a full copy on macOS, so use cp -c (clonefile) there.
function clone(source, path) {
  if (process.platform === 'darwin')
    try {
      return execFileSync('cp', ['-c', source, path])
    } catch {}
  copyFileSync(source, path, constants.COPYFILE_FICLONE)
}
const database = (dir) => names.map((n) => dir + '/' + n + '.db').find((f) => existsSync(f))

export function findArchive(env = process.env) {
  const set = [env.KALEIDOSTASH_DIR, env.STASH_DIR, env.MOSAIC_DIR, env.XSAVES_DIR].find(Boolean)
  if (set) return set
  const support = homedir() + '/Library/Application Support/'
  return ['Kaleidostash', 'stash', 'mosaic', 'xsaves'].map((n) => support + n).find(database)
}

export async function importKaleidostash(s, owner, dir) {
  const file = dir && database(dir)
  check(file, 'No Kaleidostash archive found')
  const name = 'x'
  check(!s.source(owner, name)?.access, 'Disconnect the X API connection first')
  const db = new DatabaseSync(file, { readOnly: true })
  let posts = 0,
    files = 0
  try {
    const row = (id) => db.prepare('SELECT * FROM posts WHERE id=?').get(id)
    const saves = new Map()
    for (const r of db.prepare('SELECT post_id,kind FROM saves').all())
      saves.set(r.post_id, [...(saves.get(r.post_id) || []), r.kind])
    async function place(source, key, preview) {
      const path = mediaPath(s, owner, name, key)
      if (existsSync(path)) return key
      if (preview)
        await sharp(source, { limitInputPixels: 50000000 })
          .rotate()
          .resize(960, 960, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 82 })
          .toFile(path)
      else clone(source, path)
      files++
      return key
    }
    mkdirSync(mediaPath(s, owner, name, ''), { recursive: true })
    for (const [id, kinds] of saves) {
      const r = row(id)
      if (!r?.raw) continue
      const raw = JSON.parse(r.raw)
      const old = s.get(
        'SELECT payload FROM items WHERE owner=? AND source=? AND remote=?',
        owner,
        name,
        id,
      )
      const prev = old ? JSON.parse(old.payload) : {}
      const p = xWebPost(raw, [...new Set([...(prev.kinds || []), ...kinds])])
      if (!p.quote && r.quoted_id) {
        const q = row(r.quoted_id)
        if (q?.raw) p.quote = text(JSON.parse(q.raw))
      }
      const folder = dir + '/media/' + id + '/'
      const local = existsSync(folder) ? readdirSync(folder) : []
      for (const [i, m] of p.media.entries()) {
        const saved = prev.media?.find((v) => v.poster === m.poster)
        if (saved) Object.assign(m, { preview: saved.preview, original: saved.original })
        const mediaId = raw.legacy?.extended_entities?.media?.[i]?.id_str
        if (!mediaId) continue
        const original = local.find((f) => f.startsWith(mediaId + '.') && !f.includes('.poster.'))
        const poster = local.find((f) => f === mediaId + '.poster.jpg')
        try {
          if (original && m.full) m.original = await place(folder + original, hash(m.full + 'original'))
          const still = m.type === 'image' ? original : poster
          if (still) m.preview = await place(folder + still, hash(m.poster + 'preview'), true)
        } catch {
          // Leave it for the next sync to download.
        }
      }
      s.transaction(() => s.put(owner, name, id, p))
      posts++
    }
    // Kaleidostash records when it has read a timeline to the end.
    const complete = {}
    for (const kind of ['bookmark', 'like'])
      if (db.prepare('SELECT v FROM meta WHERE k=?').get('complete:' + kind)?.v === '1')
        complete[kind] = true
    const c = s.source(owner, name) || {}
    s.source(owner, name, { ...c, complete: { ...complete, ...c.complete } })
  } finally {
    db.close()
  }
  return { posts, files }
}
