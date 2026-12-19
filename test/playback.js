import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { chromium } from 'playwright'
import sharp from 'sharp'
import { create } from '../server.js'
import { hash, secret } from '../store.js'
import { mediaPath } from '../sync.js'

test('silent playback in X Archive', async (t) => {
  async function start(mode) {
    const dir = mkdtempSync(tmpdir() + '/playback-')
    const { app, s, jobs } = create({
      MODE: mode, DATA_DIR: dir, APP_KEY: secret(), PUBLIC_URL: 'http://localhost',
    })
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.close()
      server.closeAllConnections()
      s.db.close()
      rmSync(dir, { recursive: true, force: true })
    })
    s.run("INSERT INTO users VALUES(1,'test','unused')")
    return { s, jobs, mode, url: 'http://127.0.0.1:' + server.address().port }
  }
  const archive = await start('archive')
  const dir = mediaPath(archive.s, 1, 'x', '')
  mkdirSync(dir, { recursive: true })
  const preview = hash('poster'), original = hash('movie')
  await sharp({ create: { width: 256, height: 320, channels: 3, background: '#123456' } })
    .jpeg().toFile(dir + preview)
  execFileSync('ffmpeg', [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=256x320:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1.5', '-c:v', 'libx264',
    '-c:a', 'aac', '-f', 'mp4', dir + original,
  ])
  for (let i = 0; i < 16; i++) {
    archive.s.put(1, 'x', i, {
      title: 'Test', tags: [], media: [{ type: 'video', preview, original }],
    })
  }
  const token = archive.s.issue(1, 'mirror')
  const media = '/api/items/1/media/0'
  const read = (url, token) => fetch(url, { headers: { Authorization: 'Bearer ' + token } })
  assert.equal((await read(archive.url + media + '?original=1', token)).status, 403)
  const motion = await read(archive.url + media + '/motion', token)
  assert.equal(motion.status, 200)
  const movie = Buffer.from(await motion.arrayBuffer())
  const tracks = execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', 'pipe:0',
  ], { input: movie })
  assert.equal(tracks.toString().trim(), 'video')
  const replay = await read(archive.url + media + '/motion', token)
  assert.equal(replay.headers.get('content-length'), String(movie.length))
  assert.deepEqual(Buffer.from(await replay.arrayBuffer()), movie)
  assert.equal((await read(archive.url + media + '/motion', archive.s.issue(2, 'mirror'))).status, 404)

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const { s, url, mode } = archive
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } })
  page.setDefaultTimeout(6000)
  await page.context().addCookies([{ name: 'cp_' + mode, value: s.issue(1, 'session'), url }])
  await page.goto(url)
  const clips = page.locator('.clip')
  await clips.first().waitFor()
  const playing = () => page.waitForFunction(() => {
    const v = document.querySelector('.clip video.playing')
    return v && v.muted && v.playsInline && !v.paused && v.currentTime > 0.1
  })
  const stopped = () => page.waitForSelector('.clip video', { state: 'detached' })
  const detailPlaying = () => page.waitForFunction(() => {
    const v = document.querySelector('dialog[open] video')
    return v && v.controls && v.playsInline && v.muted && !v.paused && v.currentTime > 0.1
  })
  assert.equal(await page.locator('.clip video').count(), 0)
  await clips.first().hover()
  await playing()
  await page.waitForFunction(() => document.querySelector('.playing')?.currentTime > 1)
  await page.waitForFunction(() => {
    const video = document.querySelector('.playing')
    return video && !video.paused && video.currentTime > 0.1 && video.currentTime < 1
  })
  const player = await page.locator('.clip video').elementHandle()
  await clips.first().click()
  await detailPlaying()
  await stopped()
  assert(await player.evaluate((v) => v === document.querySelector('dialog video')))
  await page.locator('dialog video').evaluate((v) => v.pause())
  assert(await player.evaluate((v) => v.paused))
  await page.locator('dialog video').evaluate((v) => v.play())
  await detailPlaying()
  await page.mouse.move(10, 10)
  await page.keyboard.press('Escape')
  await page.waitForSelector('dialog video', { state: 'detached' })
  // A missing original must not prevent another visible clip from taking over.
  await page.route(/\/media\/0(\/motion|\?original=1)/, (route) => route.fulfill({ status: 404 }), { times: 1 })
  await page.setViewportSize({ width: 390, height: 820 })
  await playing()
  assert.equal(await page.locator('.clip:not([data-src])').count(), 1)
  const active = page.locator('article:has(.playing)')
  const box = await active.boundingBox()
  assert(box.y < 460 && box.y + box.height > 460)
  const id = await active.getAttribute('data-id')
  await page.evaluate(() => scrollBy(0, 620))
  await page.waitForSelector(`article:not([data-id="${id}"]) .playing`)
  await playing()
  assert.equal(await page.locator('.clip video').count(), 1)
  await active.click()
  await page.waitForSelector('dialog[open]')
  await stopped()
  await detailPlaying()
  await page.keyboard.press('Escape')
  await playing()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await stopped()
  await clips.first().click()
  await page.waitForSelector('dialog[open] video')
  assert(await page.locator('dialog video').evaluate((v) => v.paused && v.controls))
  await page.locator('dialog video').evaluate((v) => v.play())
  await detailPlaying()
  await page.close()
  archive.s.edit(1, [1], { hidden: true })
  assert.equal((await read(archive.url + media + '/motion', token)).status, 404)
})
