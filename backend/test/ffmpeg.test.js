import assert from 'node:assert/strict'
import { copyFileSync, linkSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { pcmToOggOpus, toWav } from '../dist/audio/ffmpeg.js'
import { MAX_AUDIO_BYTES } from '../dist/audio/pcm.js'

/**
 * A stand-in `ffmpeg` is the running Node binary under that name: spawned with
 * ffmpeg's arguments it rejects the first option and exits at once, before it
 * reads a byte of stdin. That is the EPIPE race the guard covers, and no real
 * system ffmpeg is touched.
 */
function fakeFfmpegDir() {
  const dir = mkdtempSync(join(tmpdir(), 'teleglass-ffmpeg-test-'))
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  const target = join(dir, name)
  try {
    // A hard link keeps the 90 MB binary out of the temp dir.
    linkSync(process.execPath, target)
  } catch {
    // A different filesystem (e.g. tmpfs) cannot hard-link: copy instead.
    copyFileSync(process.execPath, target)
  }
  return dir
}

async function withFakeFfmpeg(run) {
  const dir = fakeFfmpegDir()
  const saved = process.env.PATH
  process.env.PATH = dir + delimiter + (saved ?? '')
  try {
    await run()
  } finally {
    process.env.PATH = saved
    await rm(dir, { recursive: true, force: true })
  }
}

test('4 MB into the stdin of a process that already exited fails the call, not the process', async () => {
  await withFakeFfmpeg(async () => {
    // The whole encoder payload (~3.8 MB, the 120 s ceiling) goes into a pipe
    // whose reader is gone. Without a listener on stdin 'error' the backend
    // dies on EPIPE; the call must reject with the exit status instead.
    await assert.rejects(pcmToOggOpus(Buffer.alloc(MAX_AUDIO_BYTES)), /ffmpeg exited/)
  })
})

test('toWav reports the same exit through the shared runner', async () => {
  await withFakeFfmpeg(async () => {
    // toWav writes its input to a file, but it goes through the same
    // `runFfmpeg`: the pipe guard is one handler for both entry points.
    await assert.rejects(toWav(Buffer.alloc(4 * 1024 * 1024), 'audio/ogg'), /ffmpeg exited/)
  })
})
