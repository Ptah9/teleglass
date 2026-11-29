import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Db } from '../dist/db.js'
import { LlmService } from '../dist/llm/service.js'
import { LlmError } from '../dist/llm/provider.js'
import { Logger } from '../dist/log.js'
import { hashToken } from '../dist/tokens.js'

/**
 * v0.9: photos and static stickers as `image_url` blocks. What matters here is
 * not that base64 exists, but that it is there only when it should be:
 *   - the setting off, or a model without Vision, and the prompt is the old
 *     string, byte for byte (the provider caches on that prefix);
 *   - a spoiler is never downloaded, only named;
 *   - the second (calendar) call never pays for pictures;
 *   - base64 never reaches SQLite.
 */

const TOKEN = 'media-test-token'
const CHAT = 'user:1'
const answer = JSON.stringify({ summary: '', replies: ['Да, вижу.'] })

function config(overrides = {}) {
  return {
    apiId: 1,
    apiHash: 'a'.repeat(32),
    testDc: true,
    host: '127.0.0.1',
    port: 8787,
    dbPath: ':memory:',
    corsOrigins: [],
    encKey: randomBytes(32),
    socksProxy: null,
    mtProxy: null,
    llmBaseUrl: 'https://llm.example',
    llmApiKey: 'test-key',
    llmModel: 'deepseek-flash',
    llmModels: ['deepseek-flash', 'deepseek-v4-pro'],
    llmVisionModels: [],
    ...overrides,
  }
}

function message(id, text, extra = {}) {
  return {
    id: String(id),
    at: '2023-11-14T22:13:20.000Z',
    text,
    out: false,
    ...extra,
  }
}

const photo = (id, text = 'Photo', extra = {}) =>
  message(id, text, { media: true, photo: true, ...extra })

function setup(options = {}) {
  const cfg = config(options.config)
  const db = new Db(options.dbPath ?? ':memory:')
  db.saveSession({
    id: 's1',
    user_id: '42',
    first_name: 'Account',
    username: 'account',
    enc_session: 'v1:a:b:c',
    test_dc: 0,
    created_at: 1,
  })
  db.putAuthToken(hashToken(TOKEN), 's1', 1)
  db.putSettings(
    's1',
    {
      lang: 'ru',
      quickReply: '',
      tone: 'short',
      selectedChats: null,
      llmModel: options.model ?? 'deepseek-flash',
      prefetch: 'normal',
      media: options.media === true,
    },
    1,
  )
  const lines = []
  const log = new Logger('debug', {
    write(chunk) {
      lines.push(JSON.parse(chunk))
      return true
    },
  })
  const mediaCalls = []
  const auth = {
    async messages() {
      return options.messages ?? []
    },
    async unreadCount() {
      return 0
    },
    async mediaOf(token, chatId, messageId) {
      mediaCalls.push(messageId)
      if (options.mediaOf) return options.mediaOf(messageId)
      return { bytes: Buffer.from(`picture-${messageId}`), mime: 'image/jpeg' }
    },
  }
  const calls = []
  const answers = options.answers ?? [answer]
  const provider = {
    calls,
    async complete(messages, opts) {
      calls.push({ messages, opts })
      const next = answers[Math.min(calls.length - 1, answers.length - 1)]
      if (next instanceof Error) throw next
      return { content: next, cacheHitTokens: 0 }
    },
  }
  const service = new LlmService({
    config: cfg,
    db,
    log,
    auth,
    google: options.google,
    client: provider,
  })
  return {
    db,
    service,
    provider,
    mediaCalls,
    lines,
    event: (name) => lines.find((line) => line.event === name),
    close() {
      db.close()
    },
  }
}

test('setting off: the prompt is the old string, byte for byte, and nothing is downloaded', async () => {
  const s = setup({ messages: [message(1, 'Привет'), photo(2, 'Смотри')] })
  try {
    await s.service.replies(TOKEN, CHAT, '2')
    const user = s.provider.calls[0].messages[1]
    assert.equal(typeof user.content, 'string')
    // The exact bytes the previous version sent: a wrapper array or a marker
    // would miss the provider's prefix cache on every single request. Written
    // out by hand — comparing with `buildUser` compared the code with itself.
    assert.equal(
      user.content,
      [
        'Переписка, старые сообщения сверху:',
        'Входящее: Привет',
        'Входящее: Смотри',
        'Ответь на последнее входящее сообщение. Верни только json.',
      ].join('\n'),
    )
    assert.deepEqual(s.mediaCalls, [])
  } finally {
    s.close()
  }
})

test('setting on and a seeing model: image blocks with a data URL and detail low', async () => {
  const s = setup({ media: true, messages: [message(1, 'Привет'), photo(2, 'Смотри')] })
  try {
    await s.service.replies(TOKEN, CHAT, '2')
    const user = s.provider.calls[0].messages[1]
    assert.ok(Array.isArray(user.content))
    const [text, label, image] = user.content
    assert.equal(text.type, 'text')
    assert.match(text.text, /Входящее: \[фото 1\] Смотри/)
    assert.deepEqual(label, { type: 'text', text: 'Фото 1:' })
    assert.equal(image.type, 'image_url')
    assert.equal(
      image.image_url.url,
      `data:image/jpeg;base64,${Buffer.from('picture-2').toString('base64')}`,
    )
    assert.equal(image.image_url.detail, 'low')
    assert.deepEqual(s.mediaCalls, ['2'])
    // The same content must not be pushed into the prompt log either.
    assert.equal(s.event('llm.ok').images, 1)
  } finally {
    s.close()
  }
})

test('a spoiler is named, never downloaded', async () => {
  const s = setup({
    media: true,
    messages: [message(1, 'Привет'), photo(2, 'Photo', { spoiler: true })],
  })
  try {
    await s.service.replies(TOKEN, CHAT, '2')
    const user = s.provider.calls[0].messages[1]
    assert.equal(typeof user.content, 'string')
    assert.match(user.content, /Входящее: \[фото, скрыто\] Photo/)
    assert.deepEqual(s.mediaCalls, [])
  } finally {
    s.close()
  }
})

test('a model without Vision never asks for a picture, even with the setting on', async () => {
  const s = setup({
    media: true,
    model: 'deepseek-v4-pro',
    messages: [message(1, 'Привет'), photo(2, 'Смотри')],
  })
  try {
    await s.service.replies(TOKEN, CHAT, '2')
    const user = s.provider.calls[0].messages[1]
    assert.equal(typeof user.content, 'string')
    assert.doesNotMatch(user.content, /фото/)
    assert.deepEqual(s.mediaCalls, [])
  } finally {
    s.close()
  }
})

test('six pictures: the last four go, numbered in the order of the conversation', async () => {
  const messages = [message(1, 'Начало')]
  for (let id = 2; id <= 7; id++) messages.push(photo(id))
  messages.push(message(8, 'Что на фото?'))
  const s = setup({ media: true, messages })
  try {
    await s.service.replies(TOKEN, CHAT, '8')
    const user = s.provider.calls[0].messages[1]
    assert.ok(Array.isArray(user.content))
    // Four pictures, each two blocks (label + image), and the transcript text.
    assert.equal(user.content.length, 1 + 4 * 2)
    assert.equal((user.content[0].text.match(/\[фото \d\]/g) ?? []).length, 4)
    // Ids 4..7 are the last four; number 1 is the earliest of them.
    assert.match(user.content[0].text, /\[фото 1\] Photo/)
    assert.deepEqual(s.mediaCalls, ['4', '5', '6', '7'])
    const labels = user.content.filter((part) => part.type === 'text').slice(1)
    assert.deepEqual(
      labels.map((part) => part.text),
      ['Фото 1:', 'Фото 2:', 'Фото 3:', 'Фото 4:'],
    )
  } finally {
    s.close()
  }
})

test('one failed download loses its number and keeps the others', async () => {
  const s = setup({
    media: true,
    messages: [message(1, 'Привет'), photo(2), photo(3), message(4, 'Что тут?')],
    mediaOf(messageId) {
      if (messageId === '3') throw new Error('download died')
      return { bytes: Buffer.from('picture-2'), mime: 'image/jpeg' }
    },
  })
  try {
    await s.service.replies(TOKEN, CHAT, '4')
    const user = s.provider.calls[0].messages[1]
    assert.ok(Array.isArray(user.content))
    assert.equal(user.content.length, 1 + 2)
    assert.match(user.content[0].text, /\[фото 1\] Photo/)
    // The line still says "there was a picture", without a number to refer to.
    assert.match(user.content[0].text, /\[фото\] Photo/)
    assert.equal(s.event('media.failed').reason, 'download')
  } finally {
    s.close()
  }
})

test('the calendar wave asks for no picture', async () => {
  const google = {
    connected: () => true,
    async busyWeek() {
      return { intervals: [], almostFull: false }
    },
    async busyRange() {
      return { intervals: [], almostFull: false }
    },
    async eventsWithin() {
      return []
    },
  }
  const s = setup({ media: true, google, messages: [message(1, 'Привет'), photo(2, 'Смотри')] })
  try {
    await s.service.replies(TOKEN, CHAT, '2')
    const afterFirst = s.mediaCalls.length
    assert.equal(afterFirst, 1)
    // The first answer asked no calendar question, so the wave stops early —
    // but `prepare` has already run, and it must not download the photo again.
    await s.service.calendarReplies(TOKEN, CHAT, '2')
    assert.equal(s.mediaCalls.length, afterFirst)
  } finally {
    s.close()
  }
})

test('the calendar wave replays the stored prompt: the same key, no pictures, no base64', async () => {
  // Tomorrow, midday MSK: inside the cached week, so the second call really runs.
  const fromMs = Math.ceil((Date.now() + 24 * 3600_000) / 3600_000) * 3600_000
  const msk = (ms) => `${new Date(ms + 3 * 3600_000).toISOString().slice(0, 19)}+03:00`
  const first = JSON.stringify({
    summary: '',
    replies: ['Да'],
    calendar: { from: msk(fromMs), to: msk(fromMs + 3600_000) },
  })
  const second = JSON.stringify({ replies: ['Давай в 15:00'] })
  const google = {
    connected: () => true,
    async busyWeek() {
      return { intervals: [], almostFull: false }
    },
    async busyRange() {
      return null
    },
    async eventsWithin() {
      return []
    },
  }
  const s = setup({
    media: true,
    google,
    answers: [first, second],
    messages: [message(1, 'Привет'), photo(2, 'Смотри')],
  })
  try {
    await s.service.replies(TOKEN, CHAT, '2')
    const reply = await s.service.calendarReplies(TOKEN, CHAT, '2')
    // A second provider call happened at all: the media suffix of the cache key
    // is the same on both routes, otherwise the claim would not be found.
    assert.equal(s.provider.calls.length, 2)
    assert.deepEqual(reply.replies, ['Давай в 15:00'])
    // The second call never downloads again, and never sees a picture block.
    assert.deepEqual(s.mediaCalls, ['2'])
    const replayed = s.provider.calls[1].messages
    assert.equal(typeof replayed[1].content, 'string')
    assert.match(replayed[1].content, /\[фото 1 — не сохраняется\]/)
    assert.match(replayed[1].content, /Фото 1:/)
    assert.doesNotMatch(replayed[1].content, /base64|data:image/)
  } finally {
    s.close()
  }
})

test('the claim in SQLite carries no base64 and no data URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'teleglass-media-'))
  const file = join(dir, 'db.sqlite')
  const s = setup({
    dbPath: file,
    media: true,
    messages: [message(1, 'Привет'), photo(2, 'Смотри')],
  })
  try {
    await s.service.replies(TOKEN, CHAT, '2')
    s.db.close()
    const direct = new DatabaseSync(file)
    const rows = direct.prepare('SELECT prompt FROM llm_claim').all()
    direct.close()
    assert.equal(rows.length, 1)
    assert.ok(!rows[0].prompt.includes('base64'))
    assert.ok(!rows[0].prompt.includes('data:image'))
    // The note keeps the numbering the text uses, so a replay reads the same.
    assert.match(rows[0].prompt, /\[фото 1 — не сохраняется\]/)
    assert.match(rows[0].prompt, /Фото 1:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a cached answer costs no download at all', async () => {
  const s = setup({ media: true, messages: [message(1, 'Привет'), photo(2, 'Смотри')] })
  try {
    await s.service.replies(TOKEN, CHAT, '2')
    assert.equal(s.mediaCalls.length, 1)
    assert.equal(s.provider.calls.length, 1)
    // Tapping a prefetched message hits the answer, not Telegram: the key is
    // built from ids, so the cache can be checked before any bytes are fetched.
    await s.service.replies(TOKEN, CHAT, '2')
    assert.deepEqual(s.mediaCalls, ['2'])
    assert.equal(s.provider.calls.length, 1)
  } finally {
    s.close()
  }
})

test('an answer that lost a picture is not cached: the next tap tries again', async () => {
  let calls = 0
  const s = setup({
    media: true,
    messages: [message(1, 'Привет'), photo(2, 'Смотри')],
    mediaOf() {
      calls += 1
      if (calls === 1) throw new Error('the first download died')
      return { bytes: Buffer.from('picture-2'), mime: 'image/jpeg' }
    },
  })
  try {
    await s.service.replies(TOKEN, CHAT, '2')
    assert.equal(s.event('llm.ok').partial, true)
    // The picture did not arrive, so the answer would be a lie for 24 hours:
    // the next request goes to the provider and to Telegram again.
    await s.service.replies(TOKEN, CHAT, '2')
    assert.equal(calls, 2)
    assert.equal(s.provider.calls.length, 2)
  } finally {
    s.close()
  }
})

test('a provider that refuses image blocks costs the pictures, not the answer', async () => {
  let calls = 0
  const seen = []
  const s = setup({ media: true, messages: [message(1, 'Привет'), photo(2, 'Смотри')] })
  s.provider.complete = async (messages) => {
    calls += 1
    seen.push(messages)
    if (Array.isArray(messages[1].content)) throw new LlmError('http')
    return { content: answer, cacheHitTokens: 0 }
  }
  try {
    const reply = await s.service.replies(TOKEN, CHAT, '2')
    assert.deepEqual(reply.replies, ['Да, вижу.'])
    assert.equal(calls, 2)
    // The retry carries the transcript only: no label without its picture.
    assert.equal(typeof seen[1][1].content, 'string')
    assert.doesNotMatch(seen[1][1].content, /Фото 1:/)
    // And the text-only answer is not remembered under the picture key: the
    // second tap goes to the provider again and pays the same two calls.
    await s.service.replies(TOKEN, CHAT, '2')
    assert.equal(calls, 4)
  } finally {
    s.close()
  }
})

test('a view-once picture is skipped like a spoiler', async () => {
  const s = setup({
    media: true,
    messages: [message(1, 'Привет'), photo(2, 'Photo', { once: true })],
  })
  try {
    await s.service.replies(TOKEN, CHAT, '2')
    const user = s.provider.calls[0].messages[1]
    assert.equal(typeof user.content, 'string')
    assert.match(user.content, /\[фото, скрыто\] Photo/)
    assert.deepEqual(s.mediaCalls, [])
    assert.equal(s.event('llm.ok').hidden, 1)
  } finally {
    s.close()
  }
})

test('auto mode (empty LLM_MODELS): the model the phone picked is the one that answers', async () => {
  const s = setup({
    config: { llmModels: [], llmModel: null },
    model: 'whatever-the-provider-lists',
    messages: [message(1, 'Привет')],
  })
  try {
    const reply = await s.service.replies(TOKEN, CHAT, '1')
    assert.deepEqual(reply.replies, ['Да, вижу.'])
    assert.equal(s.provider.calls[0].opts.model, 'whatever-the-provider-lists')
  } finally {
    s.close()
  }
})

test('auto mode with no model picked yet is a clean refusal, not a request without a model', async () => {
  const s = setup({
    config: { llmModels: [], llmModel: null },
    model: '',
    messages: [message(1, 'Привет')],
  })
  try {
    await assert.rejects(
      s.service.replies(TOKEN, CHAT, '1'),
      (err) => err.code === 'llm' && err.status === 502,
    )
    assert.equal(s.provider.calls.length, 0)
    assert.equal(s.event('llm.nomodel').event, 'llm.nomodel')
  } finally {
    s.close()
  }
})

test('auto mode with no model picked: the voice window call is not sent either', async () => {
  const s = setup({
    config: { llmModels: [], llmModel: null },
    model: '',
    messages: [message(1, 'Привет')],
  })
  try {
    const window = await s.service.window(TOKEN, CHAT, '1', 'давай завтра в 12')
    assert.equal(window, null)
    assert.equal(s.provider.calls.length, 0)
  } finally {
    s.close()
  }
})

test('the stored claim keeps the picture numbers across a gap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'teleglass-media-'))
  const file = join(dir, 'db.sqlite')
  const s = setup({
    dbPath: file,
    media: true,
    messages: [message(1, 'Привет'), photo(2), photo(3), message(4, 'Что тут?')],
    mediaOf(messageId) {
      if (messageId === '2') throw new Error('the first download died')
      return { bytes: Buffer.from(`picture-${messageId}`), mime: 'image/jpeg' }
    },
  })
  try {
    await s.service.replies(TOKEN, CHAT, '4')
    s.db.close()
    const direct = new DatabaseSync(file)
    const rows = direct.prepare('SELECT prompt FROM llm_claim').all()
    direct.close()
    // Picture 2 failed, picture 3 survived and kept the number the transcript
    // gives it: the note under «Фото 2:» says «фото 2», not «фото 1».
    assert.match(rows[0].prompt, /\[фото 2 — не сохраняется\]/)
    assert.doesNotMatch(rows[0].prompt, /\[фото 1 — не сохраняется\]/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
