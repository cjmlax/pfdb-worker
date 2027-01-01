import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {
  FROG_ART_VERSION, LOOP_FRAME_MS, PIVOT_X, PIVOT_Y, ROW_STEP, VIEW_H, VIEW_W,
  animSource, createFrogPainter, setLoopSeconds, type FrogLook, type Pixels,
} from './frogArt';

// Draws a set of frogs to WebP: always a still, and for sets with animated frogs
// a sprite sheet too. The sheet is every frame of the loop laid out in a grid,
// left to right then down. The site shows one frame at a time, chosen from the
// page's clock, so every set on a page stays in step (which browsers don't allow
// with ordinary animated images).

// Raise after changing anything in this file that affects the pictures, to have
// them all redrawn. (Changes to frogs themselves raise FROG_ART_VERSION.)
const SET_IMAGE_VERSION = 1;

// Shown at 0.2 of sprite size on the Weekly Sets page; drawn at twice that for
// high-density screens.
const SCALE = 0.4;
const STILL_QUALITY = { quality: 82, alphaQuality: 90, effort: 4, smartSubsample: true };
// Sheets can pass 1 MB, so they're compressed harder.
const SHEET_QUALITY = { quality: 65, alphaQuality: 60, effort: 6, smartSubsample: true };
// Keeps sheets within 4096px, a common limit for graphics hardware.
const MAX_COLS = 10;

// The two sprites every frog shares, copied from the site's public/sprites.
const ASSETS = path.join(__dirname, '..', 'assets');
const baseFile    = readFileSync(path.join(ASSETS, 'frog_base_256.png'));
const overlayFile = readFileSync(path.join(ASSETS, 'overlay_256.png'));

export interface SetImage {
  width:  number; // of one frame, in image pixels
  height: number;
  frames: number; // 1 for a still
  cols:   number; // frames per row of the sheet
  still:  Buffer;
  sheet:  Buffer | null;
}

// Identifies a set's picture: the same frogs, colors, sprite files and drawing
// code always give the same hash, and changing any of them gives a new one.
// Look sources must therefore identify the sprite file's version, not just its name.
export function setImageHash(looks: (FrogLook | null)[]): string {
  const h = createHash('sha256');
  h.update(JSON.stringify([SET_IMAGE_VERSION, FROG_ART_VERSION, looks]));
  h.update(baseFile).update(overlayFile);
  return h.digest('hex').slice(0, 32);
}

// Decodes a sprite to straight-alpha RGBA; `cell` crops to the left 256×256 (the
// adult frog).
async function decode(file: Buffer, cell: boolean): Promise<Pixels> {
  let img = sharp(file).toColourspace('srgb').ensureAlpha();
  if (cell) img = img.extract({ left: 0, top: 0, width: 256, height: 256 });
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) throw new Error(`sprite decoded to ${info.channels} channels`);
  return { data, w: info.width, h: info.height };
}

// Lays a frog over the frame, turned half around if it faces down.
function place(frame: Uint8ClampedArray, frameW: number, frog: Uint8ClampedArray, left: number, top: number, down: boolean): void {
  const total = VIEW_W * VIEW_H;
  for (let n = 0; n < total; n++) {
    const s = (down ? total - 1 - n : n) * 4;
    const sa = frog[s + 3] / 255;
    if (sa === 0) continue;
    const d = ((top + Math.floor(n / VIEW_W)) * frameW + left + (n % VIEW_W)) * 4;
    const k = (frame[d + 3] / 255) * (1 - sa);
    const a = sa + k;
    frame[d]     = (frog[s]     * sa + frame[d]     * k) / a;
    frame[d + 1] = (frog[s + 1] * sa + frame[d + 1] * k) / a;
    frame[d + 2] = (frog[s + 2] * sa + frame[d + 2] * k) / a;
    frame[d + 3] = a * 255;
  }
}

const even = (n: number) => Math.round(n / 2) * 2; // so frames are whole CSS pixels at half size

// Draws the set. `load` returns the file for a look's sprite source. A null look
// leaves a gap, as on the site.
export async function renderSetImage(
  looks: (FrogLook | null)[], load: (source: string) => Promise<Buffer>,
): Promise<SetImage> {
  const [base, overlay] = await Promise.all([decode(baseFile, true), decode(overlayFile, true)]);
  const frogs = await Promise.all(looks.map(async look => {
    if (!look) return null;
    const animFrom = animSource(look);
    const [pattern, extra, anim] = await Promise.all([
      load(look.pattern).then(f => decode(f, true)),
      look.extra ? load(look.extra).then(f => decode(f, true)) : null,
      animFrom ? load(animFrom.source).then(f => decode(f, animFrom.cell)) : null,
    ]);
    return {
      painter: createFrogPainter(look, { base, pattern, overlay, extra, anim }, { loop: true }),
      pixels:  new Uint8ClampedArray(VIEW_W * VIEW_H * 4),
    };
  }));

  // Full-size frame, with room for a whole sprite above and below the eye line.
  const reach = VIEW_H - PIVOT_Y;
  const fullW = (looks.length - 1) * ROW_STEP + VIEW_W;
  const fullH = reach * 2;
  const width = even(fullW * SCALE), height = even(fullH * SCALE);

  const seconds = setLoopSeconds(looks);
  const frames = seconds ? Math.round((seconds * 1000) / LOOP_FRAME_MS) : 1;
  let cols = Math.min(MAX_COLS, frames);
  while (frames % cols) cols--; // the site's playback needs full rows
  const rows = frames / cols;

  const full  = new Uint8ClampedArray(fullW * fullH * 4);
  const sheet = Buffer.alloc(width * cols * height * rows * 4);
  let still: Buffer | null = null;

  for (let n = 0; n < frames; n++) {
    full.fill(0);
    frogs.forEach((f, i) => {
      if (!f) return;
      if (n === 0 || f.painter.animated) f.painter.draw((n * LOOP_FRAME_MS) / 1000, f.pixels);
      const down = i % 2 === 1;
      // Turning around the pivot moves the sprite's corner to the far side of it.
      const left = i * ROW_STEP + (down ? PIVOT_X - (VIEW_W - PIVOT_X) : 0);
      place(full, fullW, f.pixels, left, down ? 0 : reach - PIVOT_Y, down);
    });

    // Awaited each frame, which also lets the worker answer requests in between.
    const small = await sharp(full, { raw: { width: fullW, height: fullH, channels: 4 } })
      .resize(width, height, { fit: 'fill' })
      .raw()
      .toBuffer();
    if (n === 0) still = await encode(small, width, height, STILL_QUALITY);
    const x = (n % cols) * width, y = Math.floor(n / cols) * height;
    for (let row = 0; row < height; row++) {
      small.copy(sheet, ((y + row) * width * cols + x) * 4, row * width * 4, (row + 1) * width * 4);
    }
  }

  return {
    width, height, frames, cols,
    still: still!,
    sheet: frames > 1 ? await encode(sheet, width * cols, height * rows, SHEET_QUALITY) : null,
  };
}

function encode(rgba: Buffer, width: number, height: number, quality: typeof STILL_QUALITY): Promise<Buffer> {
  return sharp(rgba, { raw: { width, height, channels: 4 } }).webp(quality).toBuffer();
}
