import assert from 'node:assert/strict'
import test from 'node:test'
import { toGray4 } from '../src/even/gray4.ts'

/** One RGBA picture: rows top-down, the gray value repeated on R, G, B. */
function picture(rows) {
  const height = rows.length
  const width = rows[0].length
  const rgba = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const v = rows[y][x]
      rgba[i] = v
      rgba[i + 1] = v
      rgba[i + 2] = v
      rgba[i + 3] = 255
    }
  }
  return { rgba, width, height }
}

test('two pixels per byte, the high nibble is the left one', () => {
  // Black, white / 136 (level 8), 119 (level 7): 0..15 steps of 17.
  const { rgba, width, height } = picture([
    [0, 255],
    [136, 119],
  ])
  const bytes = toGray4(rgba, width, height)
  assert.deepEqual([...bytes], [0x0f, 0x87])
})

test('a full 288 x 144 frame is 144 bytes per row', () => {
  const width = 288
  const height = 144
  const rows = Array.from({ length: height }, () => new Array(width).fill(255))
  const { rgba } = picture(rows)
  const bytes = toGray4(rgba, width, height)
  assert.equal(bytes.byteLength, (width * height) / 2)
  // Every pixel is full brightness: every nibble is 15.
  assert.ok(bytes.every((byte) => byte === 0xff))
})

test('luma, not one channel: a red pixel is darker than a white one', () => {
  const { rgba, width, height } = picture([[255, 255]])
  rgba[0] = 255
  rgba[1] = 0
  rgba[2] = 0
  // 0.299 * 255 ≈ 76 → 76 / 17 ≈ 4.5 → 4 (white is 15).
  assert.deepEqual([...toGray4(rgba, width, height)], [0x4f])
})

test('an odd width is refused: rows would not stay nibble-aligned', () => {
  const { rgba } = picture([[0, 0, 0]])
  assert.throws(() => toGray4(rgba, 3, 1), /even width/)
})
