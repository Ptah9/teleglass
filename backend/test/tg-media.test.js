import assert from 'node:assert/strict'
import test from 'node:test'
import { Api } from 'teleproto'
import { messageSummaryOf } from '../dist/tg/service.js'

/**
 * v0.9: what the model may be shown. `photo`/`sticker` are the candidates for
 * the context, `spoiler` is the one flag that forbids a download at all.
 */

function photoMessage(id, { spoiler = false, caption = '', ttl = 0 } = {}) {
  return new Api.Message({
    id,
    peerId: {},
    date: 1_700_000_000,
    message: caption,
    media: new Api.MessageMediaPhoto({
      spoiler,
      ...(ttl > 0 ? { ttlSeconds: ttl } : {}),
      photo: new Api.Photo({
        id: 1,
        accessHash: 1,
        fileReference: Buffer.alloc(0),
        date: 1,
        sizes: [new Api.PhotoSize({ type: 'm', w: 320, h: 240, size: 1_000 })],
        dcId: 2,
      }),
    }),
  })
}

function stickerMessage(id, { mime = 'image/webp', attributes, spoiler = false } = {}) {
  const sticker = new Api.DocumentAttributeSticker({
    alt: '',
    stickerset: new Api.InputStickerSetEmpty(),
  })
  return new Api.Message({
    id,
    peerId: {},
    date: 1_700_000_000,
    message: '',
    media: new Api.MessageMediaDocument({
      spoiler,
      document: new Api.Document({
        id: 1,
        accessHash: 1,
        fileReference: Buffer.alloc(0),
        date: 1,
        mimeType: mime,
        size: 100,
        dcId: 2,
        attributes: attributes ?? [sticker],
      }),
    }),
  })
}

test('a photo is a photo, and a spoiler is flagged next to it', () => {
  const plain = messageSummaryOf(photoMessage(1))
  assert.equal(plain.photo, true)
  assert.equal(plain.sticker, undefined)
  assert.equal(plain.spoiler, undefined)
  assert.equal(plain.text, 'Photo')

  const hidden = messageSummaryOf(photoMessage(2, { spoiler: true, caption: 'смотри' }))
  assert.equal(hidden.photo, true)
  assert.equal(hidden.spoiler, true)
  // The caption stays the message text: the glasses show it under the spoiler.
  assert.equal(hidden.text, 'смотри')
})

test('a static sticker is a picture; a TGS or a video sticker is not', () => {
  const webp = messageSummaryOf(stickerMessage(3))
  assert.equal(webp.sticker, true)
  assert.equal(webp.photo, undefined)
  assert.equal(webp.text, 'Sticker')

  const png = messageSummaryOf(stickerMessage(4, { mime: 'image/png' }))
  assert.equal(png.sticker, true)

  // Lottie: the mime alone already says "not a picture"; real TGS files also
  // carry the animated attribute.
  const tgs = messageSummaryOf(
    stickerMessage(5, {
      mime: 'application/x-tgsticker',
      attributes: [
        new Api.DocumentAttributeSticker({
          alt: '',
          stickerset: new Api.InputStickerSetEmpty(),
        }),
        new Api.DocumentAttributeAnimated(),
      ],
    }),
  )
  assert.equal(tgs.sticker, undefined)

  // A WEBM sticker is a video with the sticker attribute: a still of it is not
  // the thing the person sent.
  const webm = messageSummaryOf(
    stickerMessage(6, {
      mime: 'video/webm',
      attributes: [
        new Api.DocumentAttributeSticker({
          alt: '',
          stickerset: new Api.InputStickerSetEmpty(),
        }),
        new Api.DocumentAttributeVideo({ duration: 3, w: 512, h: 512 }),
      ],
    }),
  )
  assert.equal(webm.sticker, undefined)

  // The spoiler flag exists on documents too.
  const hidden = messageSummaryOf(stickerMessage(7, { spoiler: true }))
  assert.equal(hidden.sticker, true)
  assert.equal(hidden.spoiler, true)
})

test('a view-once photo is flagged like a spoiler: the model is not a reader', () => {
  const once = messageSummaryOf(photoMessage(9, { ttl: 60 }))
  assert.equal(once.photo, true)
  assert.equal(once.once, true)
  assert.equal(once.spoiler, undefined)
})

test('a text message carries none of the new flags', () => {
  const message = messageSummaryOf({ id: 8, date: 0, message: 'привет', out: false })
  assert.equal(message.photo, undefined)
  assert.equal(message.sticker, undefined)
  assert.equal(message.spoiler, undefined)
})
