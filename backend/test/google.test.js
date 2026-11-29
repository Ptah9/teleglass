import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { decrypt } from '../dist/crypto.js'
import { ContractError } from '../dist/contract.js'
import { Db } from '../dist/db.js'
import {
  EVENT_TITLE_CHARS,
  GoogleService,
  MAX_BUSY_INTERVALS,
  MAX_EVENT_TITLES,
} from '../dist/google/service.js'
import { Logger } from '../dist/log.js'
import { parseMsk } from '../dist/time.js'
import { hashToken } from '../dist/tokens.js'

const TOKEN = 'google-bearer-token'
const SESSION = 's1'
const REFRESH = 'refresh-token-value-1234'
const ACCESS = 'access-token-value-5678'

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
    llmModels: ['deepseek-flash'],
    whisperUrl: 'http://127.0.0.1:9898',
    whisperModel: 'ggml-small.bin',
    googleClientId: 'client-id',
    googleClientSecret: 'client-secret',
    googleRedirectUri: 'https://api.example/google/callback',
    ...overrides,
  }
}

/**
 * A stand-in for Google: it decides by URL, records every request and lets a
 * test break one endpoint without touching the others.
 */
function fakeGoogle(overrides = {}) {
  const calls = []
  const fetch = async (url, init = {}) => {
    const href = String(url)
    const body = typeof init.body === 'string' ? init.body : init.body?.toString()
    calls.push({ url: href, method: init.method ?? 'GET', body, headers: init.headers })
    if (overrides.fetch) {
      const custom = overrides.fetch(href, init)
      if (custom !== undefined) return custom
    }
    if (href.includes('oauth2.googleapis.com/token')) {
      const params = new URLSearchParams(body ?? '')
      if (params.get('grant_type') === 'refresh_token') {
        return jsonResponse({ access_token: ACCESS, expires_in: 3600 })
      }
      return jsonResponse({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600, scope: 'a b' })
    }
    if (href.includes('oauth2.googleapis.com/revoke')) return jsonResponse({})
    if (href.includes('users/me/calendarList')) {
      return jsonResponse({
        items: [
          { id: 'primary', summary: 'Account Name' },
          { id: 'work@example.com', summary: 'Работа' },
        ],
      })
    }
    if (href.includes('/freeBusy')) {
      return jsonResponse({
        calendars: {
          primary: { busy: overrides.busy?.primary ?? [] },
          'work@example.com': { busy: overrides.busy?.work ?? [] },
        },
      })
    }
    const eventsCall = href.match(/\/calendars\/([^/]+)\/events/)
    if (eventsCall) {
      const calendarId = decodeURIComponent(eventsCall[1])
      // A calendar that refuses: the event list skips it, freeBusy keeps its say.
      const status = overrides.eventStatus?.[calendarId]
      if (status) return jsonResponse({ error: { code: status } }, status)
      const events = overrides.events ?? {}
      if ((init.method ?? 'GET') === 'POST') {
        const event = events.status
          ? jsonResponse({ error: { code: events.status } }, events.status)
          : jsonResponse({ id: 'evt-1', htmlLink: 'https://calendar.google.com/event?eid=1' })
        return event
      }
      // The duplicate lookup: `iCalUID=…` in the query.
      if (href.includes('iCalUID=')) {
        return jsonResponse({
          items: events.existing
            ? [{ id: events.existing.id, htmlLink: events.existing.htmlLink }]
            : [],
        })
      }
      return jsonResponse({ items: overrides.eventList?.[calendarId] ?? [] })
    }
    throw new Error(`unexpected ${href}`)
  }
  return { calls, fetch }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function setup(options = {}) {
  const cfg = config(options.config)
  const db = new Db(':memory:')
  db.saveSession({
    id: SESSION,
    user_id: '42',
    first_name: 'Account',
    username: 'account',
    enc_session: 'v1:a:b:c',
    test_dc: 0,
    created_at: 1,
  })
  db.putAuthToken(hashToken(TOKEN), SESSION, 1)
  const lines = []
  const log = new Logger('debug', {
    write(chunk) {
      lines.push(chunk)
      return true
    },
  })
  const google = fakeGoogle(options.google)
  const auth = {
    sessionId(token) {
      return token === TOKEN ? SESSION : null
    },
  }
  const service = new GoogleService({ config: cfg, db, log, auth, fetch: google.fetch })
  return {
    cfg,
    db,
    lines,
    calls: google.calls,
    service,
    /** A restarted process: same database, empty in-memory caches. */
    fresh() {
      return new GoogleService({ config: cfg, db, log, auth, fetch: google.fetch })
    },
    close() {
      db.close()
    },
  }
}

/** The callback the browser would hit; returns the parsed state. */
async function connect(s) {
  const { url } = s.service.start(TOKEN)
  const state = new URL(url).searchParams.get('state')
  const result = await s.service.callback(new URLSearchParams({ state, code: 'auth-code' }))
  assert.equal(result.status, 200)
  return { state, result }
}

/** An interval inside the cached week: tomorrow 10:00 MSK for `hours`. */
function tomorrow(hours, startHour = 10) {
  const now = Date.now()
  const msk = new Date(now + 3 * 3600_000).toISOString().slice(0, 10)
  const day = new Date(`${msk}T00:00:00+03:00`).getTime() + 24 * 3600_000
  const from = day + startHour * 3600_000
  return { start: new Date(from).toISOString(), end: new Date(from + hours * 3600_000).toISOString() }
}

test('start sends the browser to Google with a 32-byte one-time state', () => {
  const s = setup()
  try {
    const { url } = s.service.start(TOKEN)
    const parsed = new URL(url)
    assert.equal(parsed.origin, 'https://accounts.google.com')
    assert.equal(parsed.searchParams.get('client_id'), 'client-id')
    assert.equal(parsed.searchParams.get('access_type'), 'offline')
    assert.equal(parsed.searchParams.get('prompt'), 'consent')
    assert.equal(parsed.searchParams.get('redirect_uri'), 'https://api.example/google/callback')
    const state = parsed.searchParams.get('state') ?? ''
    // 32 bytes base64url = 43 characters.
    assert.equal(state.length, 43)
    assert.notEqual(s.service.start(TOKEN).url, url)
    assert.equal(s.calls.length, 0)
  } finally {
    s.close()
  }
})

test('start without a session is 401, not an anonymous grant', () => {
  const s = setup()
  try {
    assert.throws(
      () => s.service.start(null),
      (err) => err instanceof ContractError && err.status === 401,
    )
  } finally {
    s.close()
  }
})

test('the callback stores an encrypted refresh token and status says connected', async () => {
  const s = setup()
  try {
    const { result } = await connect(s)
    assert.match(result.html, /Готово/)

    const row = s.db.getGoogleAuth(SESSION)
    assert.ok(row)
    // Nothing readable in the database, and the AAD binds the blob to the session.
    assert.ok(!row.refresh_enc.includes(REFRESH))
    assert.equal(decrypt(row.refresh_enc, s.cfg.encKey, `google:${SESSION}`), REFRESH)
    assert.throws(() => decrypt(row.refresh_enc, s.cfg.encKey, 'google:other'))

    const status = s.service.status(TOKEN)
    assert.equal(status.connected, true)
    assert.equal(status.needsAuth, undefined)
    assert.deepEqual(status.scopes, ['a', 'b'])
    assert.ok(status.expiresAt)

    // No token ever reaches the log.
    for (const line of s.lines) {
      assert.ok(!line.includes(REFRESH), line)
      assert.ok(!line.includes(ACCESS), line)
    }
  } finally {
    s.close()
  }
})

test('the callback rejects a forged, reused or incomplete answer without a token call', async () => {
  const s = setup()
  try {
    const forged = await s.service.callback(new URLSearchParams({ state: 'nope', code: 'x' }))
    assert.equal(forged.status, 400)
    const incomplete = await s.service.callback(new URLSearchParams({ state: 'nope' }))
    assert.equal(incomplete.status, 400)
    const denied = await s.service.callback(new URLSearchParams({ error: 'access_denied' }))
    assert.equal(denied.status, 400)

    const { state } = await connect(s)
    const reused = await s.service.callback(new URLSearchParams({ state, code: 'auth-code' }))
    assert.equal(reused.status, 400)
    // The first, valid exchange is untouched by the replay.
    assert.ok(s.db.getGoogleAuth(SESSION))
  } finally {
    s.close()
  }
})

test('freeBusy merges calendars, drops short slots and reports almost-full weeks', async () => {
  const short = tomorrow(10 / 60)
  const a = tomorrow(1, 9)
  const b = tomorrow(1, 9.5)
  const s = setup({ google: { busy: { primary: [short, a], work: [b] } } })
  try {
    await connect(s)
    const { busy } = await s.service.freeBusy(TOKEN, null, null)
    assert.ok(busy)
    // 09:00–10:00 and 09:30–10:30 merge; the 10-minute slot is noise.
    assert.equal(busy.length, 1)
    assert.equal(busy[0].from, a.start)
    assert.equal(busy[0].to, new Date(Date.parse(a.start) + 90 * 60_000).toISOString())

    // The same week comes from the cache: no second calendarList or freeBusy.
    const before = s.calls.filter((call) => call.url.includes('googleapis.com/calendar')).length
    await s.service.freeBusy(TOKEN, null, null)
    const after = s.calls.filter((call) => call.url.includes('googleapis.com/calendar')).length
    assert.equal(after, before)
    const cached = s.lines.filter((line) => line.includes('google.ok') && line.includes('"cached":true'))
    assert.equal(cached.length, 1)
  } finally {
    s.close()
  }
})

test('more than 24 intervals is "almost all week", not a 200-line prompt', async () => {
  const slots = []
  for (let i = 0; i < MAX_BUSY_INTERVALS + 1; i++) {
    // Two hours apart, so merging cannot turn the week into one interval.
    slots.push(tomorrow(0.5, 8 + i * 2))
  }
  const s = setup({ google: { busy: { primary: slots } } })
  try {
    await connect(s)
    const week = await s.service.busyWeek(SESSION)
    assert.ok(week)
    assert.equal(week.almostFull, true)
    assert.equal(week.intervals.length, MAX_BUSY_INTERVALS + 1)
  } finally {
    s.close()
  }
})

test('a Google failure is busy:null with a reason, never "free"', async () => {
  const s = setup({
    google: {
      fetch(href) {
        if (!href.includes('/freeBusy')) return undefined
        return jsonResponse({ error: 'backendError' }, 500)
      },
    },
  })
  try {
    await connect(s)
    assert.deepEqual(await s.service.freeBusy(TOKEN, null, null), { busy: null })
    const failed = s.lines.filter((line) => line.includes('google.failed') && line.includes('http'))
    assert.equal(failed.length, 1)
    // A failed answer is not cached: the next request asks Google again.
    const before = s.calls.filter((call) => call.url.includes('/freeBusy')).length
    await s.service.freeBusy(TOKEN, null, null)
    const after = s.calls.filter((call) => call.url.includes('/freeBusy')).length
    assert.equal(after, before + 1)
  } finally {
    s.close()
  }
})

test('an expired refresh token is invalid_grant: the row goes and status asks to reconnect', async () => {
  const s = setup({
    google: {
      fetch(href, init) {
        if (!href.includes('oauth2.googleapis.com/token')) return undefined
        const params = new URLSearchParams(String(init.body ?? ''))
        if (params.get('grant_type') !== 'refresh_token') return undefined
        return jsonResponse({ error: 'invalid_grant' }, 400)
      },
    },
  })
  try {
    await connect(s)
    assert.equal(s.service.status(TOKEN).connected, true)
    // `connect` leaves a live access token in memory; the revoke shows up when
    // the process asks Google again (restart, or an hour later).
    const restarted = s.fresh()
    const week = await restarted.busyWeek(SESSION)
    assert.equal(week, null)
    assert.equal(s.db.getGoogleAuth(SESSION), null)
    const status = restarted.status(TOKEN)
    assert.equal(status.connected, false)
    assert.equal(status.needsAuth, true)
  } finally {
    s.close()
  }
})

test('a request outside the cached week is no data, not an empty calendar', async () => {
  const s = setup({ google: { busy: { primary: [tomorrow(1)] } } })
  try {
    await connect(s)
    const far = new Date(Date.now() + 30 * 24 * 3600_000)
    const later = new Date(far.getTime() + 3600_000)
    assert.deepEqual(
      await s.service.freeBusy(TOKEN, far.toISOString(), later.toISOString()),
      { busy: null },
    )
    // A window inside the week is clipped to the requested bounds.
    const slot = tomorrow(1)
    const inside = await s.service.freeBusy(
      TOKEN,
      slot.start,
      new Date(Date.parse(slot.start) + 30 * 60_000).toISOString(),
    )
    assert.equal(inside.busy?.length, 1)
    assert.equal(inside.busy?.[0].to, new Date(Date.parse(slot.start) + 30 * 60_000).toISOString())
  } finally {
    s.close()
  }
})

test('disconnect revokes the grant at Google and drops the row even on failure', async () => {
  const s = setup()
  try {
    await connect(s)
    await s.service.disconnect(TOKEN)
    assert.equal(s.db.getGoogleAuth(SESSION), null)

    const revoke = s.calls.find((call) => call.url.includes('/revoke'))
    assert.ok(revoke)
    assert.equal(revoke.method, 'POST')
    assert.equal(new URLSearchParams(revoke.body).get('token'), REFRESH)
  } finally {
    s.close()
  }
})

// ---------------------------------------------------------------------------
// v0.8.2: the meeting from a reply. The window is the model's; the title is
// ours; the id makes a second tap harmless.
// ---------------------------------------------------------------------------

function eventInput(overrides = {}) {
  return {
    chatId: 'user:1',
    messageId: '42',
    title: 'Встреча · Иван',
    from: '2026-12-01T12:00:00+03:00',
    to: '2026-12-01T13:00:00+03:00',
    ...overrides,
  }
}

/** The last `events` POST the fake saw, parsed. */
function lastInsert(calls) {
  const call = [...calls].reverse().find((item) => item.url.includes('/calendars/primary/events') && item.method === 'POST')
  assert.ok(call, 'no events.insert request')
  return { call, body: JSON.parse(call.body) }
}

test('a meeting is inserted into primary in Moscow time, with a stable iCalUID', async () => {
  const s = setup()
  try {
    await connect(s)
    const created = await s.service.createEvent(TOKEN, eventInput())
    assert.equal(created.id, 'evt-1')
    assert.equal(created.htmlLink, 'https://calendar.google.com/event?eid=1')

    const first = lastInsert(s.calls)
    assert.equal(first.body.summary, 'Встреча · Иван')
    assert.deepEqual(first.body.start, {
      dateTime: '2026-12-01T12:00:00+03:00',
      timeZone: 'Europe/Moscow',
    })
    assert.deepEqual(first.body.end, {
      dateTime: '2026-12-01T13:00:00+03:00',
      timeZone: 'Europe/Moscow',
    })
    // Never attendees: the spec forbids inventing people.
    assert.equal('attendees' in first.body, false)
    assert.match(first.call.url, /\/calendars\/primary\/events\?sendUpdates=none$/)

    // A retry of the same message and window asks with the same id, so Google
    // refuses the duplicate instead of creating a second meeting.
    await s.service.createEvent(TOKEN, eventInput())
    const second = lastInsert(s.calls)
    assert.equal(second.body.iCalUID, first.body.iCalUID)
    assert.match(second.body.iCalUID, /^[A-Za-z0-9_-]{43}$/)
    // A different window is a different meeting.
    const other = await s.service.createEvent(
      TOKEN,
      eventInput({ from: '2026-12-02T12:00:00+03:00', to: '2026-12-02T13:00:00+03:00' }),
    )
    assert.equal(other.id, 'evt-1')
    const third = lastInsert(s.calls)
    assert.notEqual(third.body.iCalUID, first.body.iCalUID)
  } finally {
    s.close()
  }
})

test('the title is cut to 100 characters, ellipsis included', async () => {
  const s = setup()
  try {
    await connect(s)
    const long = 'Встреча · ' + 'Иван- '.repeat(40)
    await s.service.createEvent(TOKEN, eventInput({ title: long }))
    const { body } = lastInsert(s.calls)
    assert.equal([...body.summary].length, 100)
    assert.ok(body.summary.endsWith('…'))
  } finally {
    s.close()
  }
})

test('a duplicate iCalUID (409) returns the event that already exists', async () => {
  const s = setup({
    google: {
      events: { status: 409, existing: { id: 'evt-old', htmlLink: 'https://calendar/evt-old' } },
    },
  })
  try {
    await connect(s)
    const created = await s.service.createEvent(TOKEN, eventInput())
    assert.deepEqual(created, { id: 'evt-old', htmlLink: 'https://calendar/evt-old' })

    // The lookup goes by the id we own, not by time or title.
    const lookup = [...s.calls].reverse().find(
      (item) => item.url.includes('/calendars/primary/events') && item.method === 'GET',
    )
    assert.ok(lookup)
    assert.match(lookup.url, /iCalUID=[A-Za-z0-9_-]{43}/)
    assert.equal(
      s.lines.filter((line) => line.includes('google.ok') && line.includes('"duplicate":true')).length,
      1,
    )
  } finally {
    s.close()
  }
})

test('a Google refusal is 502, and the log carries no title', async () => {
  const s = setup({ google: { events: { status: 500 } } })
  try {
    await connect(s)
    await assert.rejects(
      s.service.createEvent(TOKEN, eventInput({ title: 'Встреча · Секрет' })),
      (err) => err instanceof ContractError && err.status === 502 && err.code === 'unknown',
    )
    const failed = s.lines.filter((line) => line.includes('google.failed'))
    assert.equal(failed.length, 1)
    assert.match(failed[0], /"reason":"event:500"/)
    for (const line of s.lines) {
      assert.ok(!line.includes('Секрет'), line)
      assert.ok(!line.includes('Иван'), line)
    }
  } finally {
    s.close()
  }
})

test('a window without from/to, or one that ends before it starts, is 400 and never sent', async () => {
  const s = setup()
  try {
    await connect(s)
    for (const bad of [
      eventInput({ from: 'not a date' }),
      eventInput({ to: '' }),
      eventInput({ from: '2026-12-01T13:00:00+03:00', to: '2026-12-01T12:00:00+03:00' }),
    ]) {
      await assert.rejects(
        s.service.createEvent(TOKEN, bad),
        (err) => err instanceof ContractError && err.status === 400,
      )
    }
    assert.equal(
      s.calls.filter((call) => call.url.includes('/calendars/primary/events')).length,
      0,
    )
  } finally {
    s.close()
  }
})

test('an event with no session is 401 and never reaches Google', async () => {
  const s = setup()
  try {
    await assert.rejects(
      s.service.createEvent(null, eventInput()),
      (err) => err instanceof ContractError && err.status === 401,
    )
    assert.equal(s.calls.length, 0)
  } finally {
    s.close()
  }
})

// ---------------------------------------------------------------------------
// v0.8.2: the names of what fills the window the first answer asked about.
// The call is best effort, narrow and silent: no titles in the log, no titles
// from a calendar that refused, no guess when nobody answered.
// ---------------------------------------------------------------------------

const WINDOW = {
  from: '2026-12-01T12:00:00+03:00',
  to: '2026-12-01T13:30:00+03:00',
}

function googleEvent(summary, fromIso, toIso, extra = {}) {
  return {
    summary,
    start: { dateTime: fromIso },
    end: { dateTime: toIso },
    status: 'confirmed',
    transparency: 'opaque',
    visibility: 'default',
    ...extra,
  }
}

/** The event lists this run asked for, as parsed URLs. */
function eventQueries(calls) {
  return calls
    .filter((call) => call.url.includes('singleEvents=true'))
    .map((call) => new URL(call.url))
}

test('the window comes back as times and titles of the same calendars', async () => {
  const s = setup({
    google: {
      eventList: {
        primary: [
          googleEvent('Физика', '2026-12-01T12:00:00+03:00', '2026-12-01T13:25:00+03:00'),
          googleEvent('Отменено', '2026-12-01T12:00:00+03:00', '2026-12-01T13:00:00+03:00', {
            status: 'cancelled',
          }),
          googleEvent('Прозрачное', '2026-12-01T12:00:00+03:00', '2026-12-01T13:00:00+03:00', {
            transparency: 'transparent',
          }),
          googleEvent('Секрет', '2026-12-01T12:30:00+03:00', '2026-12-01T13:00:00+03:00', {
            visibility: 'private',
          }),
          // An all-day event has no time we could honestly quote.
          {
            summary: 'Весь день',
            start: { date: '2026-12-01' },
            end: { date: '2026-12-02' },
            status: 'confirmed',
          },
        ],
        'work@example.com': [
          googleEvent('Созвон', '2026-12-01T12:10:00+03:00', '2026-12-01T12:40:00+03:00'),
        ],
      },
    },
  })
  try {
    await connect(s)
    const events = await s.service.eventsWithin(
      SESSION,
      Date.parse(WINDOW.from),
      Date.parse(WINDOW.to),
    )
    assert.ok(events)
    // Sorted by start; cancelled, transparent and all-day are gone.
    assert.deepEqual(events.map((event) => event.title), ['Физика', 'Созвон', ''])
    assert.equal(events[0].from, Date.parse('2026-12-01T12:00:00+03:00'))
    assert.equal(events[0].to, Date.parse('2026-12-01T13:25:00+03:00'))
    // The primary calendar never lends the account name to the prompt.
    assert.equal(events[0].calendar, '')
    assert.equal(events[1].calendar, 'Работа')

    const queries = eventQueries(s.calls)
    assert.equal(queries.length, 2)
    for (const url of queries) {
      assert.equal(url.searchParams.get('singleEvents'), 'true')
      assert.equal(url.searchParams.get('orderBy'), 'startTime')
      assert.equal(url.searchParams.get('maxResults'), '50')
      assert.equal(url.searchParams.get('timeMin'), new Date(Date.parse(WINDOW.from)).toISOString())
      assert.equal(url.searchParams.get('timeMax'), new Date(Date.parse(WINDOW.to)).toISOString())
      const fields = url.searchParams.get('fields') ?? ''
      for (const field of ['summary', 'start', 'end', 'transparency', 'status', 'visibility']) {
        assert.match(fields, new RegExp(field))
      }
    }

    // Nothing about a meeting is a diagnostic.
    for (const line of s.lines) {
      for (const word of ['Физика', 'Созвон', 'Секрет', 'Отменено', 'Прозрачное']) {
        assert.ok(!line.includes(word), `${word} reached the log: ${line}`)
      }
    }
  } finally {
    s.close()
  }
})

test('a title is cut to 40 characters, ellipsis included', async () => {
  const long = 'Очень длинное название встречи, которое никуда не помещается'
  const s = setup({
    google: {
      eventList: {
        primary: [
          googleEvent(long, '2026-12-01T12:00:00+03:00', '2026-12-01T13:00:00+03:00'),
        ],
      },
    },
  })
  try {
    await connect(s)
    const [event] = await s.service.eventsWithin(
      SESSION,
      Date.parse(WINDOW.from),
      Date.parse(WINDOW.to),
    )
    assert.equal([...event.title].length, EVENT_TITLE_CHARS)
    assert.ok(event.title.endsWith('…'))
  } finally {
    s.close()
  }
})

test('at most eight events, earliest first', async () => {
  const many = []
  for (let i = 0; i < 12; i++) {
    const start = Date.parse('2026-12-01T12:00:00+03:00') + i * 60_000
    many.push(googleEvent(`Встреча ${i}`, new Date(start).toISOString(), new Date(start + 30 * 60_000).toISOString()))
  }
  const s = setup({ google: { eventList: { primary: many } } })
  try {
    await connect(s)
    const events = await s.service.eventsWithin(
      SESSION,
      Date.parse(WINDOW.from),
      Date.parse(WINDOW.to),
    )
    assert.equal(events.length, MAX_EVENT_TITLES)
    assert.equal(events[0].title, 'Встреча 0')
    assert.equal(events[MAX_EVENT_TITLES - 1].title, `Встреча ${MAX_EVENT_TITLES - 1}`)
  } finally {
    s.close()
  }
})

test('a calendar that answers 403/404 is skipped without a word', async () => {
  const s = setup({
    google: {
      eventStatus: { 'work@example.com': 403 },
      eventList: {
        primary: [
          googleEvent('Физика', '2026-12-01T12:00:00+03:00', '2026-12-01T13:00:00+03:00'),
        ],
      },
    },
  })
  try {
    await connect(s)
    const events = await s.service.eventsWithin(
      SESSION,
      Date.parse(WINDOW.from),
      Date.parse(WINDOW.to),
    )
    assert.deepEqual(events.map((event) => event.title), ['Физика'])
    assert.equal(s.lines.filter((line) => line.includes('events:403')).length, 0)
  } finally {
    s.close()
  }
})

test('a 500 is one line with a status, and the other calendar still answers', async () => {
  const s = setup({
    google: {
      eventStatus: { 'work@example.com': 500 },
      eventList: {
        primary: [
          googleEvent('Физика', '2026-12-01T12:00:00+03:00', '2026-12-01T13:00:00+03:00'),
        ],
      },
    },
  })
  try {
    await connect(s)
    const events = await s.service.eventsWithin(
      SESSION,
      Date.parse(WINDOW.from),
      Date.parse(WINDOW.to),
    )
    assert.deepEqual(events.map((event) => event.title), ['Физика'])
    const failed = s.lines.filter((line) => line.includes('"reason":"events:500"'))
    assert.equal(failed.length, 1)
  } finally {
    s.close()
  }
})

test('no calendar answered: null, never an empty "nothing is planned"', async () => {
  const s = setup({
    google: { eventStatus: { primary: 403, 'work@example.com': 404 } },
  })
  try {
    await connect(s)
    assert.equal(
      await s.service.eventsWithin(SESSION, Date.parse(WINDOW.from), Date.parse(WINDOW.to)),
      null,
    )
    // An empty answer is "asked and nothing there", which is a different fact.
    const empty = setup({ google: { eventList: {} } })
    try {
      await connect(empty)
      assert.deepEqual(
        await empty.service.eventsWithin(
          SESSION,
          Date.parse(WINDOW.from),
          Date.parse(WINDOW.to),
        ),
        [],
      )
    } finally {
      empty.close()
    }
  } finally {
    s.close()
  }
})

test('events without a session or with a broken window are null and ask nothing', async () => {
  const s = setup()
  try {
    assert.equal(
      await s.service.eventsWithin('nobody', Date.parse(WINDOW.from), Date.parse(WINDOW.to)),
      null,
    )
    await connect(s)
    const before = s.calls.length
    assert.equal(
      await s.service.eventsWithin(SESSION, Date.parse(WINDOW.to), Date.parse(WINDOW.from)),
      null,
    )
    assert.equal(
      await s.service.eventsWithin(SESSION, Number.NaN, Date.parse(WINDOW.to)),
      null,
    )
    assert.equal(s.calls.length, before)
  } finally {
    s.close()
  }
})

// ---------------------------------------------------------------------------
// A window past the cached week asks freeBusy for its own day: the same
// request and parsing as the week, without touching the 5-minute cache.
// ---------------------------------------------------------------------------

test('busyRange asks freeBusy for the given range and leaves the week cache alone', async () => {
  const s = setup({ google: { busy: { primary: [tomorrow(1)] } } })
  const from = Date.parse('2026-12-07T00:00:00+03:00')
  const to = from + 24 * 3600_000
  try {
    await connect(s)
    const busy = await s.service.busyRange(SESSION, from, to)
    assert.ok(busy)
    assert.equal(busy.intervals.length, 1)

    const call = [...s.calls].reverse().find((item) => item.url.includes('/freeBusy'))
    assert.ok(call)
    const body = JSON.parse(call.body)
    assert.equal(body.timeMin, new Date(from).toISOString())
    assert.equal(body.timeMax, new Date(to).toISOString())
    assert.equal(body.timeZone, 'Europe/Moscow')

    // The point answer must not become the week: the next week call asks Google.
    const before = s.calls.filter((item) => item.url.includes('/freeBusy')).length
    await s.service.busyWeek(SESSION)
    const after = s.calls.filter((item) => item.url.includes('/freeBusy')).length
    assert.equal(after, before + 1)
  } finally {
    s.close()
  }
})

test('busyRange with a broken range is null and asks nothing', async () => {
  const s = setup()
  try {
    await connect(s)
    const before = s.calls.length
    assert.equal(await s.service.busyRange(SESSION, Number.NaN, Date.now()), null)
    assert.equal(await s.service.busyRange(SESSION, Date.now(), Date.now()), null)
    assert.equal(s.calls.length, before)
  } finally {
    s.close()
  }
})

// ---------------------------------------------------------------------------
// T2: one calendar asked once, "no rights" is not "free", one meeting id per
// hour, an offset-less window is Moscow time, a fresh meeting leaves the cache
// empty, one refresh token exchange, and no "connected" past the grant.
// ---------------------------------------------------------------------------

/** The `freeBusy` request bodies this run sent, parsed. */
function freeBusyBodies(calls) {
  return calls
    .filter((call) => call.url.includes('/freeBusy'))
    .map((call) => JSON.parse(call.body))
}

test('the second, primary-flagged calendarList entry is skipped with its name', async () => {
  const s = setup({
    google: {
      fetch(href) {
        if (!href.includes('users/me/calendarList')) return undefined
        return jsonResponse({
          items: [
            // What Google really returns: primary again, keyed by the account
            // address and named after its owner.
            { id: 'user@gmail.com', summary: 'Account Name', primary: true },
            { id: 'work@example.com', summary: 'Работа' },
          ],
        })
      },
      eventList: {
        primary: [googleEvent('Физика', '2026-12-01T12:00:00+03:00', '2026-12-01T13:00:00+03:00')],
        'user@gmail.com': [
          googleEvent('Дубль', '2026-12-01T12:00:00+03:00', '2026-12-01T13:00:00+03:00'),
        ],
      },
    },
  })
  try {
    await connect(s)
    await s.service.busyWeek(SESSION)

    // One `primary`, no account address: freeBusy is not asked twice for it.
    const [request] = freeBusyBodies(s.calls)
    const ids = request.items.map((item) => item.id)
    assert.deepEqual(ids, ['primary', 'work@example.com'])

    const events = await s.service.eventsWithin(
      SESSION,
      Date.parse(WINDOW.from),
      Date.parse(WINDOW.to),
    )
    assert.deepEqual(events.map((event) => event.title), ['Физика'])
    assert.deepEqual(events.map((event) => event.calendar), [''])

    // The account's address and name never reach a request or the prompt.
    const asked = eventQueries(s.calls).map((url) => url.pathname)
    assert.equal(asked.length, 2)
    for (const path of asked) assert.ok(!decodeURIComponent(path).includes('user@gmail.com'), path)
    for (const line of s.lines) {
      assert.ok(!line.includes('Account Name'), line)
      assert.ok(!line.includes('user@gmail.com'), line)
    }
  } finally {
    s.close()
  }
})

test('a calendar that answered `errors` makes the week null, never "free"', async () => {
  const s = setup({
    google: {
      fetch(href) {
        if (!href.includes('/freeBusy')) return undefined
        return jsonResponse({
          calendars: {
            primary: { busy: [] },
            // A calendar we may not read: no `busy`, only the refusal.
            'work@example.com': {
              errors: [{ domain: 'global', reason: 'forbidden', message: 'no access' }],
            },
          },
        })
      },
    },
  })
  try {
    await connect(s)
    assert.deepEqual(await s.service.freeBusy(TOKEN, null, null), { busy: null })
    assert.equal(await s.service.busyWeek(SESSION), null)
    // Not cached: a refusal is retried, not remembered as an empty week.
    const before = freeBusyBodies(s.calls).length
    assert.equal(await s.service.busyWeek(SESSION), null)
    assert.equal(freeBusyBodies(s.calls).length, before + 1)
  } finally {
    s.close()
  }
})

test('an empty `calendars` map is no data, while an empty `errors` list is fine', async () => {
  const empty = setup({
    google: {
      fetch(href) {
        if (!href.includes('/freeBusy')) return undefined
        return jsonResponse({ calendars: {} })
      },
    },
  })
  try {
    await connect(empty)
    assert.deepEqual(await empty.service.freeBusy(TOKEN, null, null), { busy: null })
  } finally {
    empty.close()
  }

  const clean = setup({
    google: {
      fetch(href) {
        if (!href.includes('/freeBusy')) return undefined
        return jsonResponse({ calendars: { primary: { busy: [], errors: [] } } })
      },
    },
  })
  try {
    await connect(clean)
    assert.deepEqual(await clean.service.freeBusy(TOKEN, null, null), { busy: [] })
  } finally {
    clean.close()
  }
})

test('the same hour written with +03:00 and with Z is one meeting id', async () => {
  const s = setup()
  try {
    await connect(s)
    await s.service.createEvent(
      TOKEN,
      eventInput({ from: '2026-12-01T12:00:00+03:00', to: '2026-12-01T13:00:00+03:00' }),
    )
    const first = lastInsert(s.calls).body
    await s.service.createEvent(
      TOKEN,
      eventInput({ from: '2026-12-01T09:00:00Z', to: '2026-12-01T10:00:00Z' }),
    )
    const second = lastInsert(s.calls).body
    assert.equal(second.iCalUID, first.iCalUID)
    assert.equal(second.start.dateTime, '2026-12-01T12:00:00+03:00')
  } finally {
    s.close()
  }
})

test('a window without an offset is Moscow wall time, an offset is honoured', async () => {
  const s = setup()
  try {
    await connect(s)
    // «в 12:00»: 12:00 MSK whatever the host zone is.
    await s.service.createEvent(TOKEN, eventInput({ from: '2026-12-01T12:00', to: '2026-12-01T13:00' }))
    const bare = lastInsert(s.calls).body
    assert.deepEqual(bare.start, { dateTime: '2026-12-01T12:00:00+03:00', timeZone: 'Europe/Moscow' })
    assert.deepEqual(bare.end, { dateTime: '2026-12-01T13:00:00+03:00', timeZone: 'Europe/Moscow' })

    // An explicit UTC offset wins: 09:00Z is the same instant as 12:00 MSK.
    await s.service.createEvent(TOKEN, eventInput({ from: '2026-12-01T09:00:00Z', to: '2026-12-01T10:00:00Z' }))
    const explicit = lastInsert(s.calls).body
    assert.equal(explicit.start.dateTime, '2026-12-01T12:00:00+03:00')
  } finally {
    s.close()
  }
})

test('parseMsk: fixed epoch on every host, +0300, lowercase z, a bare date', () => {
  // Epochs are written out on purpose: the value must not depend on the zone of
  // the machine that runs the tests (a UTC server reads these too).
  const NOON_MSK = 1796115600000 // 2026-12-01T12:00+03:00 = 09:00Z
  const MIDNIGHT_MSK = 1796072400000 // 2026-12-01T00:00+03:00

  // A bare date is midnight MSK, not midnight UTC.
  assert.equal(parseMsk('2026-12-01'), MIDNIGHT_MSK)
  assert.equal(parseMsk('2026-12-01T12:00'), NOON_MSK)
  // `+0300`, `+03:00` and lowercase `z` are the same instant.
  assert.equal(parseMsk('2026-12-01T12:00+0300'), NOON_MSK)
  assert.equal(parseMsk('2026-12-01T12:00+03:00'), NOON_MSK)
  assert.equal(parseMsk('2026-12-01T09:00z'), NOON_MSK)
  // An explicit offset wins over the Moscow default.
  assert.equal(parseMsk('2026-12-01T04:00-05:00'), NOON_MSK)
  // Nothing that is not a time.
  assert.equal(parseMsk(''), null)
  assert.equal(parseMsk('   '), null)
  assert.equal(parseMsk('завтра'), null)
  assert.equal(parseMsk(null), null)
  assert.equal(parseMsk(42), null)
})

test('a created meeting drops the week cache: the next answer is not "free"', async () => {
  const busy = { primary: [] }
  const s = setup({ google: { busy } })
  try {
    await connect(s)
    const empty = await s.service.busyWeek(SESSION)
    assert.deepEqual(empty.intervals, [])
    const before = freeBusyBodies(s.calls).length

    // The meeting now exists at Google; the cache still says the week is free.
    busy.primary = [tomorrow(1)]
    await s.service.createEvent(TOKEN, eventInput())

    const week = await s.service.busyWeek(SESSION)
    assert.equal(week.intervals.length, 1)
    assert.equal(freeBusyBodies(s.calls).length, before + 1)
  } finally {
    s.close()
  }
})

test('a 409 duplicate also drops the week cache', async () => {
  const busy = { primary: [] }
  const s = setup({
    google: {
      busy,
      events: { status: 409, existing: { id: 'evt-old', htmlLink: 'https://calendar/evt-old' } },
    },
  })
  try {
    await connect(s)
    await s.service.busyWeek(SESSION)
    const before = freeBusyBodies(s.calls).length
    const created = await s.service.createEvent(TOKEN, eventInput())
    assert.equal(created.id, 'evt-old')
    // The event exists somewhere we had not seen: the cached week is stale.
    assert.equal(freeBusyBodies(s.calls).length, before)
    await s.service.busyWeek(SESSION)
    assert.equal(freeBusyBodies(s.calls).length, before + 1)
  } finally {
    s.close()
  }
})

test('parallel callers share one refresh-token exchange', async () => {
  const s = setup()
  try {
    await connect(s)
    // A restarted process: no access token in memory, the grant in the database.
    const restarted = s.fresh()
    const from = Date.parse('2026-12-07T00:00:00+03:00')
    const [first, second] = await Promise.all([
      restarted.busyRange(SESSION, from, from + 24 * 3600_000),
      restarted.busyRange(SESSION, from + 24 * 3600_000, from + 48 * 3600_000),
    ])
    assert.ok(first)
    assert.ok(second)
    const refreshes = s.calls.filter(
      (call) =>
        call.url.includes('oauth2.googleapis.com/token') &&
        String(call.body).includes('grant_type=refresh_token'),
    )
    assert.equal(refreshes.length, 1)
  } finally {
    s.close()
  }
})

test('an old grant stays connected until Google refuses it', async () => {
  // `expiresAt` is informative (a Testing app's token dies after a week), not a
  // switch: a published app renews it, and flipping to "reconnect" while the
  // calendar still answers would send the person to a screen they do not need.
  const s = setup()
  try {
    await connect(s)
    const row = s.db.getGoogleAuth(SESSION)
    s.db.putGoogleAuth({ ...row, connected_at: Date.now() - 8 * 24 * 3600_000 })
    const status = s.service.status(TOKEN)
    assert.equal(status.connected, true)
    assert.ok(status.expiresAt)
    assert.equal(status.needsAuth, undefined)
  } finally {
    s.close()
  }
})
