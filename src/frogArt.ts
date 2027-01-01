// Frog art: how a frog is drawn, as plain math on pixel arrays with no browser or
// server APIs.
//
// THIS FILE IS SHARED. The same copy lives in both repos, and they must match:
//   pfdb-site    src/utils/frogArt.ts   draws frogs live on the page
//   pfdb-worker  src/frogArt.ts         draws the stored weekly set images
// After changing how frogs look, copy the file across and raise FROG_ART_VERSION,
// which makes the worker redraw every stored image.
//
// Ported from the renderer in rilinium's Splashdex
// (https://github.com/rilinium/splashdex), used with permission. Animated
// patterns follow the game's own Futile/AnimatedPattern shader.
//
// A frog is composited from grayscale game sprites, all 256×256 cells (the
// adult is the left half of each 512×256 sheet):
//   1. base    — shared body, multiplied by the base color (50% alpha for Glass)
//   2. pattern — the breed's mask, multiplied by the secondary color
//   3. extra   — a few breeds' untinted third layer
//   4. overlay — shared shading, hard-light blended over everything below

export const FROG_ART_VERSION = 1;

export type Rgb = [number, number, number];

export interface FrogLook {
  base:    Rgb;
  sec:     Rgb;
  glass:   boolean;
  chroma:  boolean;
  breedId: number;
  pattern: string;   // where each sprite loads from (URLs on the site)
  extra?:  string;
  anim?:   string;
}

export interface Pixels { data: Uint8Array | Uint8ClampedArray; w: number; h: number } // straight-alpha RGBA

// ── Records → look ────────────────────────────────────────────────────────

// Breeds keep their sprite layers in one attachment field, told apart by the
// game's own file names: frog_<id>_256.png (pattern), frog_<id>_top_256.png
// (untinted third layer; Splashdex's _extra_ spelling also accepted) and
// frog_<id>_anim.png (scrolling texture).
export const SPRITE_FIELD = 'sprites';
const PATTERN_RE = /^frog_\d+_256\.png$/i;
const EXTRA_RE   = /^frog_\d+_(top|extra)_256\.png$/i;
const ANIM_RE    = /^frog_\d+_anim\.png$/i;

// Game ids for the two mutation traits.
const GLASS_BASE_ID  = 22;
const CHROMA_SEC_ID  = 15;

type Fields = Record<string, unknown>;

function parseRgb(val: unknown): Rgb | null {
  const parts = String(val ?? '').split(',').map(s => Number(s.trim()));
  return parts.length === 3 && parts.every(n => Number.isFinite(n)) ? parts as Rgb : null;
}

// What's needed to draw a frog, from its three database records' fields (keyed by
// dbFieldName). `source` turns a sprite's file name into where to load it from.
// Null if a color is missing or the breed has no sprites uploaded.
export function buildFrogLook(breed: Fields, base: Fields, sec: Fields, source: (name: string) => string): FrogLook | null {
  const baseRgb = parseRgb(base.RGB), secRgb = parseRgb(sec.RGB);
  if (!baseRgb || !secRgb) return null;

  const files = Array.isArray(breed[SPRITE_FIELD]) ? breed[SPRITE_FIELD] as unknown[] : [];
  const names = files.map(e => (e && typeof e === 'object' ? String((e as { name?: unknown }).name ?? '') : ''));
  const find = (re: RegExp) => {
    const name = names.find(n => re.test(n));
    return name ? source(name) : undefined;
  };
  const pattern = find(PATTERN_RE);
  if (!pattern) return null;
  return {
    base:    baseRgb,
    sec:     secRgb,
    glass:   Number(base.Base_Color_ID) === GLASS_BASE_ID,
    chroma:  Number(sec.Sec_Color_ID) === CHROMA_SEC_ID,
    breedId: Number(breed.Breed_ID),
    pattern,
    extra:   find(EXTRA_RE),
    anim:    find(ANIM_RE),
  };
}

// ── Per-breed exceptions ──────────────────────────────────────────────────
// Most breeds take the default path; these mirror the game's own tables.

// Porto's pattern (its body) sits above the shading overlay, not below it.
const OVERLAY_UNDER_PATTERN = new Set([115]);

// Animated patterns (animatedPatternTable.csv). speed is cycles per second.
//   scroll  — the anim texture's red slides along dir (UV units per cycle),
//             tiled scaleX × scaleY times across the pose, and is drawn as a
//             glossy shine in the pattern color; the sprite gives only the outline.
//             maskEdge remaps the sprite's alpha (smoothstep low → high) to drop
//             its soft glow halo, and the result is clipped to the body sprite,
//             so the shine stays on the frog (e.g. between the back legs).
//   sparkle — stars in the anim texture flash white once per cycle, each at
//             its own moment (blue ÷ red), over the normal tinted pattern.
// loopSecs is one cycle rounded to divide evenly into Chroma's 12s; only recorded
// loops (GIF downloads, weekly set images) use it, so that mixed sets loop cleanly.
type AnimCfg =
  | { type: 'scroll'; speed: number; loopSecs: number; dirX: number; dirY: number; scaleX: number; scaleY: number;
      maskEdge: [number, number] }
  | { type: 'sparkle'; speed: number; loopSecs: number };
const ANIMATED: Record<number, AnimCfg> = {
  122: { type: 'scroll', speed: 0.25, loopSecs: 4, dirX: 0, dirY: 1, scaleX: 1.35, scaleY: 1.0, maskEdge: [0.45, 0.75] }, // Flagro
  123: { type: 'sparkle', speed: 0.174, loopSecs: 6 },                                                                // Araneum
};

// The game's pattern clock: real seconds, wrapped every 1000s. Every current
// speed is a whole number of cycles per 1000s, so the wrap is seamless.
const CLOCK_WRAP = 1000;

// Chroma sweeps the secondary color around the hue wheel: one cycle every ~12s,
// measured from an in-game recording (~30°/s). It runs on the unwrapped clock,
// since 1000s isn't a whole number of cycles.
const CHROMA_SECS = 12;

// The part of the 256 cell any layer ever reaches; the canvas covers only this.
const VX = 16, VY = 16;
export const VIEW_W = 224, VIEW_H = 184;

// ── Color helpers ─────────────────────────────────────────────────────────

function hsvToRgb(h: number): Rgb {
  const i = Math.floor(h * 6), f = h * 6 - i;
  const q = 1 - f, t = f;
  const [r, g, b] = [[1, t, 0], [q, 1, 0], [0, 1, t], [0, q, 1], [t, 0, 1], [1, 0, q]][i % 6];
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

// Hard-light blend of overlay gray v (0–1) onto channel c (0–255) at opacity oa.
function hardLight(c: number, v: number, oa: number): number {
  const n = c / 255;
  const res = v < 0.5 ? 2 * v * n : 1 - 2 * (1 - v) * (1 - n);
  return (1 - oa) * c + oa * res * 255;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

// Bilinear sample of one channel (0–1) at UV (u, v), top-left origin, repeating.
function sampleRepeat(px: Pixels, u: number, v: number, ch: number): number {
  const { data, w, h } = px;
  const fx = u * w - 0.5, fy = v * h - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const dx = fx - x0, dy = fy - y0;
  const xa = ((x0 % w) + w) % w, xb = (xa + 1) % w;
  const ya = ((y0 % h) + h) % h, yb = (ya + 1) % h;
  const p = (x: number, y: number) => data[(y * w + x) * 4 + ch];
  return ((p(xa, ya) * (1 - dx) + p(xb, ya) * dx) * (1 - dy)
        + (p(xa, yb) * (1 - dx) + p(xb, yb) * dx) * dy) / 255;
}

// ── Loops ─────────────────────────────────────────────────────────────────

const animOf = (look: FrogLook): AnimCfg | undefined => (look.anim ? ANIMATED[look.breedId] : undefined);

// Seconds a frog takes to repeat when drawn with `loop`; null if it doesn't move.
// (Every loopSecs divides into Chroma's, so a Chroma frog always repeats with it.)
export function loopSeconds(look: FrogLook): number | null {
  return look.chroma ? CHROMA_SECS : animOf(look)?.loopSecs ?? null;
}

// Recorded loops show a frame every 80ms (12.5 a second): GIFs count time in
// hundredths of a second, and every loop is a whole number of these.
export const LOOP_FRAME_MS = 80;

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

// The shortest time in which every animated frog of a set finishes whole cycles,
// so a recording loops without a jump: 4s for Flagro alone, 6s for Araneum, 12s
// for Chroma or a mix. Null when nothing in the set moves.
export function setLoopSeconds(looks: (FrogLook | null)[]): number | null {
  const loops = looks.map(l => l && loopSeconds(l)).filter((n): n is number => !!n);
  return loops.length ? loops.reduce((a, b) => (a * b) / gcd(a, b)) : null;
}

// ── A row of frogs ────────────────────────────────────────────────────────
// Sets are drawn as in the game: frogs alternately face up and down, turned
// around a point level with their eyes, one ROW_STEP apart. In sprite pixels;
// .frog-row in the site's App.css uses the same numbers.

export const ROW_STEP = 108;
export const PIVOT_X = 112, PIVOT_Y = 62; // the turning point within a drawn frog

// ── Painter ───────────────────────────────────────────────────────────────

export interface FrogLayers {
  base:    Pixels; // 256×256 cells
  pattern: Pixels;
  overlay: Pixels;
  extra:   Pixels | null;
  anim:    Pixels | null; // see animSource
}

export interface FrogPainter {
  animated: boolean;
  // Draws the frog at a time into a VIEW_W × VIEW_H RGBA buffer.
  draw(tSec: number, out: Uint8ClampedArray): void;
}

// The animation texture a frog needs, and whether it's cropped to a 256×256 cell
// like the other sprites. Sparkle data lines up pixel-for-pixel with the sprite
// sheet; scroll textures are tiled per pose, so they keep their own size.
export function animSource(look: FrogLook): { source: string; cell: boolean } | null {
  const cfg = animOf(look);
  return cfg && look.anim ? { source: look.anim, cell: cfg.type === 'sparkle' } : null;
}

// `loop` times animated patterns by loopSecs instead of the game's exact speed.
export function createFrogPainter(
  look: FrogLook, { base, pattern, overlay, extra, anim }: FrogLayers, { loop = false }: { loop?: boolean } = {},
): FrogPainter {
  const cfg = animOf(look);
  const speed = !cfg ? 0 : loop ? 1 / cfg.loopSecs : cfg.speed;
  const scroll  = cfg?.type === 'scroll'  && anim ? cfg : null;
  const sparkle = cfg?.type === 'sparkle' && anim ? cfg : null;

  const [cr, cg, cb] = look.base;
  const baseAlpha = look.glass ? 0.5 : 1;
  const overlayFirst = OVERLAY_UNDER_PATTERN.has(look.breedId);
  const B = base.data, P = pattern.data, OV = overlay.data, X = extra?.data;

  // Sparkle: each star's peak (red), steady glow (green) and flash moment
  // (blue ÷ red, as a fraction of the cycle), read once per view pixel.
  let spR: Float32Array | null = null, spG: Float32Array | null = null, spPhase: Float32Array | null = null;
  if (sparkle && anim) {
    const n = VIEW_W * VIEW_H, A = anim.data;
    spR = new Float32Array(n); spG = new Float32Array(n); spPhase = new Float32Array(n);
    for (let y = 0, j = 0; y < VIEW_H; y++) {
      for (let x = 0; x < VIEW_W; x++, j++) {
        const i = ((y + VY) * 256 + x + VX) * 4;
        spR[j] = A[i] / 255;
        spG[j] = A[i + 1] / 255;
        spPhase[j] = Math.min(1, A[i + 2] / Math.max(A[i], 1));
      }
    }
  }

  // Scroll: the pattern's coverage — halo trimmed, clipped to the body — per view pixel.
  let scMask: Float32Array | null = null;
  if (scroll) {
    scMask = new Float32Array(VIEW_W * VIEW_H);
    const [lo, hi] = scroll.maskEdge;
    for (let y = 0, j = 0; y < VIEW_H; y++) {
      for (let x = 0; x < VIEW_W; x++, j++) {
        const i = ((y + VY) * 256 + x + VX) * 4;
        scMask[j] = smoothstep(lo, hi, P[i + 3] / 255) * smoothstep(0.5, 1, B[i + 3] / 255);
      }
    }
  }

  // Working pixel (straight alpha): color 0–255, alpha 0–1.
  let r = 0, g = 0, b = 0, a = 0;
  const over = (sr: number, sg: number, sb: number, sa: number) => {
    if (sa <= 0) return;
    const oa = sa + a * (1 - sa);
    const k = a * (1 - sa);
    r = (sr * sa + r * k) / oa;
    g = (sg * sa + g * k) / oa;
    b = (sb * sa + b * k) / oa;
    a = oa;
  };
  // Hard-light with the overlay's gray; keeps the frog's own alpha.
  const shade = (i: number) => {
    const oa = OV[i + 3] / 255;
    if (oa <= 0) return;
    const v = OV[i] / 255;
    r = hardLight(r, v, oa); g = hardLight(g, v, oa); b = hardLight(b, v, oa);
  };

  const draw = (tSec: number, o: Uint8ClampedArray) => {
    const t = tSec % CLOCK_WRAP;
    const [pr, pg, pb] = look.chroma ? hsvToRgb((tSec / CHROMA_SECS) % 1) : look.sec;
    const cycle = t * speed;
    // Scroll offset in UV units; the texture repeats, so only the fraction matters.
    const offU = scroll ? (scroll.dirX * cycle) % 1 : 0;
    const offV = scroll ? (scroll.dirY * cycle) % 1 : 0;

    let j = 0;
    for (let y = VY; y < VY + VIEW_H; y++) {
      // The shader works in Unity UVs (v up from the bottom); flip back to
      // image rows for the lookup. With dirY = 1 the texture slides downward.
      const vTex = scroll ? 1 - (((1 - y / 256) * scroll.scaleY + offV) % 1) : 0;
      for (let x = VX; x < VX + VIEW_W; x++, j += 4) {
        const i = (y * 256 + x) * 4;

        r = B[i] * cr / 255; g = B[i + 1] * cg / 255; b = B[i + 2] * cb / 255;
        a = (B[i + 3] / 255) * baseAlpha;

        if (overlayFirst) shade(i);

        const ma = P[i + 3] / 255;
        if (scroll && anim && scMask) {
          // Glossy shine from the scrolling texture; it also decides where the
          // pattern shows. The sprite contributes only its outline (alpha).
          const cover = scMask[j >> 2];
          if (cover > 0) {
            const s = sampleRepeat(anim, (x / 256) * scroll.scaleX + offU, vTex, 0);
            const pa = smoothstep(0.34, 0.72, s) * cover;
            if (pa > 0) {
              const lift = 0.6 + 0.75 * s, hi = 0.35 * smoothstep(0.78, 0.98, s) * 255;
              over(Math.min(255, pr * lift + hi), Math.min(255, pg * lift + hi), Math.min(255, pb * lift + hi), pa);
            }
          }
        } else if (ma > 0) {
          over(P[i] * pr / 255, P[i + 1] * pg / 255, P[i + 2] * pb / 255, ma);
        }

        if (sparkle && spR) {
          // White flash, a bell curve around the star's moment in the cycle,
          // laid over the pattern (it shows even where the pattern is clear).
          const k = j >> 2, peak = spR[k], glow = spG![k];
          if (peak > 0 || glow > 0) {
            const d = ((cycle - spPhase![k] + 0.5) % 1 + 1) % 1 - 0.5;
            const flash = d > -0.12 && d < 0.12 ? peak * Math.pow(2, -1636 * d * d) : 0;
            over(255, 255, 255, Math.min(1, Math.max(flash, glow)));
          }
        }

        if (X) over(X[i], X[i + 1], X[i + 2], X[i + 3] / 255);
        if (!overlayFirst) shade(i);

        o[j] = r; o[j + 1] = g; o[j + 2] = b; o[j + 3] = a * 255;
      }
    }
  };

  return { animated: look.chroma || !!(scroll || sparkle), draw };
}
