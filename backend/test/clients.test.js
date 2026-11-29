import assert from 'node:assert/strict'
import test from 'node:test'
import { Api } from 'teleproto'
import { ChangeBoard } from '../dist/tg/changes.js'
import { ClientRegistry } from '../dist/tg/clients.js'

function config() {
  return {
    apiId: 1,
    apiHash: 'a'.repeat(32),
    testDc: true,
    host: '127.0.0.1',
    port: 8787,
    dbPath: ':memory:',
    corsOrigins: [],
    encKey: Buffer.alloc(32),
    socksProxy: null,
    mtProxy: null,
    llmBaseUrl: '',
    llmApiKey: null,
    llmModel: '',
    llmModels: [],
  }
}

test('the library never sleeps over a flood wait and never repeats a request', async () => {
  // `send.flood` and "no automatic retry" rest on these two options; a default
  // would make the glasses wait and the library re-send behind our back.
  const registry = new ClientRegistry(config())
  const client = registry.createPending()
  try {
    assert.equal(client.floodSleepThreshold, 0)
    assert.equal(client._requestRetries, 1)
  } finally {
    await client.destroy().catch(() => undefined)
  }
})

// ---- the feed's subscription (B1) ---------------------------------------

/** A registry with a real client that never connects: only the dispatcher runs. */
function subscription() {
  const board = new ChangeBoard()
  const registry = new ClientRegistry(config(), board)
  const client = registry.createPending()
  // The dispatcher resolves the account to fill `fromId` on outgoing messages;
  // a live client learns it from `getMe`, which needs a socket this test has not.
  client._selfInputPeer = { userId: 7 }
  registry.adopt('s1', client)
  return { board, registry, client, deliver: (update) => client._updateDispatcher.dispatch(update) }
}

const shortIncoming = () =>
  new Api.UpdateShortMessage({ id: 5, userId: 7, message: 'hi', pts: 1, ptsCount: 1, date: 1 })

const fullIncoming = () =>
  new Api.UpdateNewMessage({
    message: new Api.Message({
      id: 9,
      peerId: new Api.PeerUser({ userId: 7 }),
      date: 1,
      message: 'yo',
    }),
    pts: 3,
    ptsCount: 1,
  })

test('a direct message that arrives short wakes the feed', async () => {
  // The live bug (B1): accounts receive personal messages as `updateShortMessage`,
  // and the library expands them only after the event handlers have run.
  const sub = subscription()
  try {
    await sub.deliver(shortIncoming())
    assert.equal(sub.board.version('s1'), 1)
  } finally {
    await sub.client.destroy().catch(() => undefined)
  }
})

test('a small-group message that arrives short wakes the feed too', async () => {
  const sub = subscription()
  try {
    await sub.deliver(
      new Api.UpdateShortChatMessage({
        id: 6,
        chatId: 22,
        fromId: 7,
        message: 'grp',
        pts: 2,
        ptsCount: 1,
        date: 1,
      }),
    )
    assert.equal(sub.board.version('s1'), 1)
  } finally {
    await sub.client.destroy().catch(() => undefined)
  }
})

test('a full new message still wakes the feed', async () => {
  const sub = subscription()
  try {
    await sub.deliver(fullIncoming())
    assert.equal(sub.board.version('s1'), 1)
  } finally {
    await sub.client.destroy().catch(() => undefined)
  }
})

test('a post in a channel we read wakes the feed', async () => {
  const sub = subscription()
  try {
    await sub.deliver(
      new Api.UpdateNewChannelMessage({
        message: new Api.Message({
          id: 10,
          peerId: new Api.PeerChannel({ channelId: 99 }),
          date: 1,
          message: 'post',
        }),
        pts: 4,
        ptsCount: 1,
      }),
    )
    assert.equal(sub.board.version('s1'), 1)
  } finally {
    await sub.client.destroy().catch(() => undefined)
  }
})

test('our own send does not wake the feed we sent it from', async () => {
  const sub = subscription()
  try {
    for (const update of [
      new Api.UpdateShortMessage({
        id: 6,
        userId: 7,
        message: 'mine',
        pts: 2,
        ptsCount: 1,
        date: 1,
        out: true,
      }),
      new Api.UpdateNewChannelMessage({
        message: new Api.Message({
          id: 11,
          peerId: new Api.PeerChannel({ channelId: 99 }),
          date: 1,
          message: 'mine',
          out: true,
        }),
        pts: 5,
        ptsCount: 1,
      }),
    ]) {
      await sub.deliver(update)
    }
    assert.equal(sub.board.version('s1'), 0)
  } finally {
    await sub.client.destroy().catch(() => undefined)
  }
})

test('a read mark on our side wakes the feed, one on theirs does not', async () => {
  const sub = subscription()
  try {
    await sub.deliver(
      new Api.UpdateReadHistoryInbox({
        peer: new Api.PeerUser({ userId: 7 }),
        maxId: 5,
        stillUnreadCount: 0,
        pts: 3,
        ptsCount: 1,
      }),
    )
    assert.equal(sub.board.version('s1'), 1, 'the unread counter moved')

    await sub.deliver(
      new Api.UpdateReadHistoryOutbox({
        peer: new Api.PeerUser({ userId: 7 }),
        maxId: 5,
        pts: 4,
        ptsCount: 1,
      }),
    )
    assert.equal(sub.board.version('s1'), 1, 'someone reading us changes no counter')
  } finally {
    await sub.client.destroy().catch(() => undefined)
  }
})

test('a forgotten client is unhooked, not left with handlers', async () => {
  const sub = subscription()
  try {
    assert.equal(sub.client.listEventHandlers().length, 2)
    sub.registry.forget('s1')
    assert.equal(sub.client.listEventHandlers().length, 0)
  } finally {
    await sub.client.destroy().catch(() => undefined)
  }
})
