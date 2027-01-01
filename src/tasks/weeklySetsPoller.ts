import { schedule as cronSchedule } from 'node-cron';
import type { FastifyInstance } from 'fastify';
import { config } from '../config';
import { errorMessage, notifyPollerFailure } from '../notify';
import { noteWeeklySetAdded } from './weeklySetImages';
import {
  resolveTableId,
  teableCreateRecordById,
  teableFieldValueExists,
  teableGetMaxNumber,
  teableBuildLookupMap,
} from '../teable';

const SETS_URL = 'https://nimblebit.com/sets.txt';

const FROGS_TABLE_ID     = 'tblgaaUnZGx1i61RCOZ';
const FROG_CODE_FIELD = 'fldXdFuyFj6NDz1qjMY'; // numeric code "base:secondary:breed", e.g. "13:2:103"

const SET_DATE_FIELD_ID  = 'fld0g2OJuIM4fScLjfS';
const SET_NAME_FIELD_ID  = 'fldGxycvkmQqAM1ACak';
const SET_CHRON_FIELD_ID = 'fldaGzZa0KXnxP6HHYm';

const FROG_FIELD_IDS = [
  'fldRIvXvkq7FC4w7BZ7', // Frog 1
  'fldfc9j6HBvPwlnoUEj', // Frog 2
  'fldAN1uTnT1uzz1TtgI', // Frog 3
  'fldyxjg67HhOS6zRzgv', // Frog 4
  'fldt55ft0SzhSfofuz9', // Frog 5
  'fldH2VSg3XE8bmTLrXr', // Frog 6
  'fldQ8hL7rZFBiAIoywb', // Frog 7
  'fldHAl67k7o9GQwB1n4', // Frog 8
] as const;

interface ParsedSet {
  weekId: string;  // YYYY-WW
  name: string;
  frogs: string[]; // numeric codes ("base:secondary:breed"), expanded by count
}

function parseWeekId(raw: string): string {
  // YYYYWW → YYYY-WW
  return `${raw.slice(0, 4)}-${raw.slice(4).padStart(2, '0')}`;
}

function parseFile(text: string): ParsedSet[] {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const sets: ParsedSet[] = [];
  for (let i = 0; i + 2 < lines.length; i += 3) {
    const weekRaw  = lines[i];
    const name     = lines[i + 1];
    const frogsRaw = lines[i + 2];
    const frogs: string[] = [];
    for (const entry of frogsRaw.split(',')) {
      // Format: count:base:secondary:breed (breed may contain spaces)
      const parts = entry.trim().split(':');
      if (parts.length < 4) continue;
      const count     = parseInt(parts[0], 10);
      const base      = parts[1];
      const secondary = parts[2];
      const breed     = parts[3];
      if (!count || !base || !secondary || !breed) continue;
      // File format is count:base:secondary:breed; the frogs table's Frog_ID is the
      // same code minus the count, e.g. file "1:13:2:103" → "13:2:103".
      const readable = `${base}:${secondary}:${breed}`;
      for (let c = 0; c < count; c++) frogs.push(readable);
    }
    if (frogs.length > 0) sets.push({ weekId: parseWeekId(weekRaw), name, frogs });
  }
  return sets;
}

// Logs a failure and sends it to the notification webhook(s).
function fail(log: FastifyInstance['log'], message: string, obj: object = {}): void {
  log.warn(obj, `Weekly sets poll: ${message}`);
  notifyPollerFailure('Weekly sets', [message]);
}

async function pollWeeklySets(log: FastifyInstance['log']): Promise<void> {
  try {
    const res = await fetch(SETS_URL);
    if (!res.ok) {
      fail(log, `HTTP ${res.status} from ${SETS_URL}`, { status: res.status });
      return;
    }

    const sets = parseFile(await res.text());
    if (sets.length === 0) {
      fail(log, 'no entries parsed from file');
      return;
    }

    const tableId = await resolveTableId('Weekly Sets');

    // Only check the most recent entry — the file lists newest-first (each new set
    // is prepended to the top), so sets[0] is the latest. Earlier entries further
    // down may contain errors already corrected manually in the database.
    const latest = sets[0];
    const exists = await teableFieldValueExists(tableId, SET_DATE_FIELD_ID, latest.weekId);
    if (exists) {
      log.info(`Weekly sets poll: ${latest.weekId} already recorded`);
      return;
    }

    const frogIndex = await teableBuildLookupMap(FROGS_TABLE_ID, FROG_CODE_FIELD);
    const frogIds: string[] = [];
    for (const readable of latest.frogs.slice(0, FROG_FIELD_IDS.length)) {
      const id = frogIndex.get(readable);
      if (!id) {
        fail(log, `unrecognized frog ${readable} in ${latest.weekId} — aborting`, { readable, week: latest.weekId });
        return;
      }
      frogIds.push(id);
    }

    const nextChron = (await teableGetMaxNumber(tableId, SET_CHRON_FIELD_ID)) + 1;
    // The text file does not include reward amounts, so Potion/Stamp are left
    // unset (blank) — fill them in manually in Teable if needed.
    const fields: Record<string, unknown> = {
      [SET_NAME_FIELD_ID]:  latest.name,
      [SET_DATE_FIELD_ID]:  latest.weekId,
      [SET_CHRON_FIELD_ID]: nextChron,
    };
    for (let i = 0; i < frogIds.length; i++) {
      fields[FROG_FIELD_IDS[i]] = [{ id: frogIds[i] }];
    }

    await teableCreateRecordById(tableId, fields);
    log.info(`Weekly sets poll: created ${latest.weekId} "${latest.name}" (chron ${nextChron})`);
    noteWeeklySetAdded(log);
  } catch (err) {
    fail(log, `failed: ${errorMessage(err)}`, { err });
  }
}

export function registerWeeklySetsPoller(log: FastifyInstance['log']): void {
  setTimeout(() => pollWeeklySets(log), 30_000);
  cronSchedule(config.weeklySets.pollCron, () => pollWeeklySets(log));
  log.info(`Weekly sets poller scheduled — cron=${config.weeklySets.pollCron}`);
}
