/**
 * Gray4 for the G2 image container (SDK 0.0.16, `updateImageRawData`): two
 * pixels per byte, the high nibble is the LEFT pixel, rows top-down, the width
 * is even (a 288 px row is 144 bytes).
 *
 * `rgba` is what `CanvasRenderingContext2D.getImageData` returns: four bytes per
 * pixel, a whole row of `width` pixels, no padding.
 *
 * Pure on purpose: the packing is the one part of the picture path that can be
 * checked without a pair of glasses.
 */
export function toGray4(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  if (width % 2 !== 0) throw new Error('Gray4 needs an even width')
  const out = new Uint8Array((width * height) / 2)
  let o = 0
  for (let y = 0; y < height; y++) {
    const row = y * width * 4
    for (let x = 0; x < width; x += 2) {
      const left = level(rgba, row + x * 4)
      const right = level(rgba, row + (x + 1) * 4)
      out[o++] = (left << 4) | right
    }
  }
  return out
}

/**
 * One pixel as a 4-bit level: BT.601 luma on the 0–255 channels, then 0…15
 * (17 = 255 / 15 — the steps of the panel are even, so rounding is enough).
 */
function level(rgba: Uint8ClampedArray | Uint8Array, i: number): number {
  const v = 0.299 * (rgba[i] ?? 0) + 0.587 * (rgba[i + 1] ?? 0) + 0.114 * (rgba[i + 2] ?? 0)
  return Math.max(0, Math.min(15, Math.round(v / 17)))
}
