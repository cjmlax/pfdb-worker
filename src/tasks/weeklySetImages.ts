import { schedule as cronSchedule } from 'node-cron';
import type { FastifyInstance } from 'fastify';
import { mapLimit } from '../async';
import { config } from '../config';
import { many, run } from '../db';
import { SPRITE_FIELD, buildFrogLook, type FrogLook } from '../frogArt';
import { errorMessage, notifyPollerFailure } from '../notify';
import { renderSetImage, setImageHash } from '../setImage';
import { deleteObject, putObject } from '../storage';
import { teableListByDbName, teableModifiedTimes } from '../teable';

// Pictures of every weekly set for the site's Weekly Sets page (see setImage.ts).
// Images live in the Garage bucket, named by a hash of everything that goes into
// them, and weekly_set_images records which one each set uses. A pass compares
// hashes and draws only what's missing or out of date, so it's cheap when nothing
// has changed. Passes run:
//   - when the tables involved change (their modified times are checked often)
//   - right after the weekly sets poller adds a set
//   - nightly, since modified times can miss changes that come through links
// The first pass draws every past set.

const TABLES = ['Weekly Sets', 'Breeds', 'Base Colors', 'Secondary Colors'];
const SLOTS = ['Name1', 'Name2', 'Name3', 'Name4', 'Name5', 'Name6', 'Name7', 'Name8'];
const START_DELAY_MS = 45_000;
// Time for Teable to fill in a new set's looked-up frog names.
const NEW_SET_DELAY_MS = 15_000;
// Failures in a row that point at an outage rather than one bad set.
const MAX_FAILURES_IN_ROW = 5;

export interface SetImageRow { record_id: string; hash: string; width: number; height: number; frames: number; cols: number }

export const stillKey = (hash: string) => `weekly-sets/${hash}.webp`;
export const sheetKey = (hash: string) => `weekly-sets/${hash}.sheet.webp`;

export function listSetImages(): Promise<SetImageRow[]> {
  return many<SetImageRow>('SELECT record_id, hash, width, height, frames, cols FROM weekly_set_images');
}

function saveRow(r: SetImageRow): Promise<number> {
  return run(
    `INSERT INTO weekly_set_images (record_id, hash, width, height, frames, cols, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (record_id) DO UPDATE SET hash = excluded.hash, width = excluded.width, height = excluded.height,
       frames = excluded.frames, cols = excluded.cols, updated_at = excluded.updated_at`,
    [r.record_id, r.hash, r.width, r.height, r.frames, r.cols, new Date().toISOString()],
  );
}

interface Attachment { name?: string; id?: string; token?: string; path?: string; size?: number; presignedUrl?: string }

interface PlannedSet { recordId: string; label: string; date: string; looks: (FrogLook | null)[]; hash: string }

// Reads the tables and works out what every set should look like. Also returns
// the download links for the sprites, which expire within minutes.
async function planSets(): Promise<{ sets: PlannedSet[]; recordIds: Set<string>; links: Map<string, string> }> {
  const [weekly, breeds, bases, secs] = await Promise.all(TABLES.map(t => teableListByDbName(t)));
  if (!weekly.length || !breeds.length || !bases.length || !secs.length) throw new Error('a source table came back empty');

  // Sprites are identified by file, not just name, so replacing one is noticed.
  const links = new Map<string, string>();
  const sourceOf = new Map<string, (name: string) => string>();
  for (const b of breeds) {
    const files = (Array.isArray(b.fields[SPRITE_FIELD]) ? b.fields[SPRITE_FIELD] : []) as Attachment[];
    const byName = new Map(files.map(f => {
      const source = [b.id, f.name, f.token ?? f.path ?? f.id, f.size].join('|');
      if (f.presignedUrl) links.set(source, f.presignedUrl);
      return [String(f.name), source] as const;
    }));
    sourceOf.set(b.id, name => byName.get(name)!);
  }

  // A set lists its frogs by full name: "Base Secondary Breed".
  const parts = new Map<string, () => FrogLook | null>();
  for (const base of bases) for (const sec of secs) for (const breed of breeds) {
    parts.set(`${base.fields.BaseColors} ${sec.fields.Sec_Color} ${breed.fields.Breed}`.toLowerCase(),
      () => buildFrogLook(breed.fields, base.fields, sec.fields, sourceOf.get(breed.id)!));
  }

  const sets = weekly.flatMap(r => {
    const names = SLOTS.map(s => String(r.fields[s] ?? '').trim().toLowerCase()).filter(Boolean);
    const looks = names.map(n => parts.get(n)?.() ?? null);
    if (!looks.some(Boolean)) return []; // nothing to draw yet
    const date = String(r.fields.SetDate ?? '');
    return [{ recordId: r.id, label: `${date} ${r.fields.SetName ?? ''}`.trim(), date, looks, hash: setImageHash(looks) }];
  });
  sets.sort((a, b) => b.date.localeCompare(a.date)); // newest first, as people see them
  return { sets, recordIds: new Set(weekly.map(r => r.id)), links };
}

async function updateSetImages(log: FastifyInstance['log']): Promise<void> {
  const { sets, recordIds, links } = await planSets();
  const rows = new Map((await listSetImages()).map(r => [r.record_id, r]));
  const byHash = new Map([...rows.values()].map(r => [r.hash, r]));
  const stale = sets.filter(s => rows.get(s.recordId)?.hash !== s.hash);
  const failures: string[] = [];
  let drawn = 0;

  if (stale.length) {
    // Download every sprite needed up front, before the links expire.
    const sources = [...new Set(stale.flatMap(s => s.looks).flatMap(l => (l ? [l.pattern, l.extra, l.anim] : [])))]
      .filter((s): s is string => !!s);
    const files = new Map<string, Buffer>();
    await mapLimit(sources, 6, async source => {
      try {
        const res = await fetch(links.get(source) ?? '');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        files.set(source, Buffer.from(await res.arrayBuffer()));
      } catch (err) {
        log.warn({ source, err: errorMessage(err) }, 'weekly set images: sprite download failed');
      }
    });
    const load = async (source: string) => {
      const file = files.get(source);
      if (!file) throw new Error(`sprite ${source.split('|')[1]} unavailable`);
      return file;
    };

    log.info(`Weekly set images: ${stale.length} to update`);
    let inRow = 0;
    for (const set of stale) {
      try {
        // Sets with identical frogs share one image.
        let image = byHash.get(set.hash);
        if (!image) {
          const { still, sheet, ...size } = await renderSetImage(set.looks, load);
          await putObject(stillKey(set.hash), still);
          if (sheet) await putObject(sheetKey(set.hash), sheet);
          image = { record_id: set.recordId, hash: set.hash, ...size };
          byHash.set(set.hash, image);
          drawn++;
        }
        const row = { ...image, record_id: set.recordId };
        await saveRow(row);
        rows.set(set.recordId, row);
        inRow = 0;
      } catch (err) {
        failures.push(`${set.label}: ${errorMessage(err)}`);
        log.warn({ set: set.label, err: errorMessage(err) }, 'weekly set images: failed');
        if (++inRow >= MAX_FAILURES_IN_ROW) {
          failures.push('Stopped early after several failures in a row.');
          break;
        }
      }
    }
  }

  // Forget deleted sets, then remove images nothing uses any more.
  for (const id of rows.keys()) {
    if (recordIds.has(id)) continue;
    await run('DELETE FROM weekly_set_images WHERE record_id = $1', [id]);
    rows.delete(id);
  }
  const used = new Set([...rows.values()].map(r => r.hash));
  for (const [hash, r] of byHash) {
    if (used.has(hash)) continue;
    await deleteObject(stillKey(hash));
    if (r.frames > 1) await deleteObject(sheetKey(hash));
  }

  log.info({ sets: sets.length, updated: stale.length, drawn, failed: failures.length }, 'weekly set images: checked');
  if (failures.length) throw new Error(failures.slice(0, 5).join('\n') + (failures.length > 5 ? `\n…and ${failures.length - 5} more` : ''));
}

// ── Scheduling ───────────────────────────────────────────────────────────

let running: Promise<boolean> | null = null;
let failing = false; // so a lasting problem sends one notification, not one per retry

// Runs a pass, after any already under way (which may have read older data).
// Resolves to whether it fully succeeded.
function requestPass(log: FastifyInstance['log']): Promise<boolean> {
  const pass: Promise<boolean> = (running ?? Promise.resolve(true)).then(async () => {
    try {
      await updateSetImages(log);
      failing = false;
      return true;
    } catch (err) {
      log.error({ err: errorMessage(err) }, 'weekly set images: pass failed');
      if (!failing) notifyPollerFailure('Weekly set images', [errorMessage(err)]);
      failing = true;
      return false;
    }
  });
  running = pass;
  void pass.then(() => { if (running === pass) running = null; });
  return pass;
}

// Called when the weekly sets poller adds a set.
export function noteWeeklySetAdded(log: FastifyInstance['log']): void {
  setTimeout(() => void requestPass(log), NEW_SET_DELAY_MS);
}

export function registerWeeklySetImages(log: FastifyInstance['log']): void {
  let done: string | null = null; // the modified times the last successful pass started from
  let seen: string | null = null;
  let busy = false;

  async function check(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const now = (await teableModifiedTimes(TABLES)).join('|');
      // Wait for two checks in a row to agree, so half-finished edits aren't drawn.
      const settled = done === null || now === seen;
      seen = now;
      if (now !== done && settled && await requestPass(log)) done = now;
    } catch (err) {
      log.warn({ err: errorMessage(err) }, 'weekly set images: change check failed');
    } finally {
      busy = false;
    }
  }

  setTimeout(() => void check(), START_DELAY_MS);
  cronSchedule(config.weeklySetImages.checkCron, () => void check());
  cronSchedule(config.weeklySetImages.fullCron, () => void requestPass(log));
  log.info(`Weekly set images scheduled — changes=${config.weeklySetImages.checkCron} full=${config.weeklySetImages.fullCron}`);
}
