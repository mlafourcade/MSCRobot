/**
 * Loads and validates watches.json.
 *
 * Two things this file exists to prevent:
 *
 * 1. Dates going stale. A scheduler that runs for months cannot carry a hardcoded
 *    `"start": "2026-09-01"`, because that date becomes the past and every run then
 *    fails validation. Relative forms (`+7d`, `+2m`) are resolved on each tick.
 *
 * 2. Discovering a typo at 3am. Each watch is resolved into the exact argument list the
 *    child process will receive and run through the real `loadConfig`, so a bad airport
 *    code or an impossible period fails when the scheduler starts, not on the first tick.
 */

import fs from 'node:fs';
import path from 'node:path';
import dayjs, { type Dayjs } from 'dayjs';
import { loadConfig } from './config';

export const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '..', 'watches.json');

export const SCHEDULE_DEFAULTS = {
  schedule: '0 * * * *',
  timezone: 'America/Sao_Paulo',
  jitterSeconds: 300,
  pauseBetweenWatchesSeconds: 30
} as const;

/** One entry of the `watches` array, as authored in watches.json. */
export interface WatchDefinition {
  id?: string;
  description?: string;
  origin?: string;
  destination?: string;
  start?: string;
  months?: number;
  period?: number;
  tolerance?: number;
  target?: number;
  candidates?: number;
  confirm?: number;
  currency?: string;
  adults?: number;
  seat?: string;
  notifyMisses?: boolean;
  headful?: boolean;
  enabled?: boolean;
}

export interface WatchesFile {
  schedule?: string;
  timezone?: string;
  jitterSeconds?: number;
  pauseBetweenWatchesSeconds?: number;
  defaults?: Partial<WatchDefinition>;
  watches?: WatchDefinition[];
}

export interface ResolvedWatch {
  id: string;
  description: string;
  args: string[];
}

export interface ResolvedWatches {
  schedule: string;
  timezone: string;
  jitterSeconds: number;
  pauseBetweenWatchesSeconds: number;
  watches: ResolvedWatch[];
}

/** Accepts `2026-09-01`, `+7d` or `+2m`. Relative values are resolved against `now`. */
export function resolveStartDate(value: string | undefined | null, now: Dayjs = dayjs()): string {
  if (value === undefined || value === null || value === '') {
    return now.add(1, 'day').format('YYYY-MM-DD');
  }

  const text = String(value).trim();
  const relative = text.match(/^\+(\d+)\s*([dmw])$/i);
  if (relative) {
    const amount = Number(relative[1]);
    const unitKey = relative[2]!.toLowerCase() as 'd' | 'w' | 'm';
    const unit = ({ d: 'day', w: 'week', m: 'month' } as const)[unitKey];
    return now.add(amount, unit).format('YYYY-MM-DD');
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new Error(`start must be YYYY-MM-DD, "+Nd", "+Nw" or "+Nm", got "${value}"`);
  }
  return text;
}

/** Builds the argv the child process receives, so config lives in exactly one format. */
export function buildArgs(
  watch: WatchDefinition,
  defaults: Partial<WatchDefinition>,
  now: Dayjs
): string[] {
  const merged = { ...defaults, ...watch };
  const args: string[] = [];

  // Required options are omitted when absent rather than passed empty, so the failure
  // reads "Missing required option: --target" instead of a confusing type complaint.
  const push = (flag: string, value: unknown, fallback?: unknown): void => {
    const resolved = value ?? fallback;
    if (resolved === undefined || resolved === null || resolved === '') return;
    args.push(flag, String(resolved));
  };

  push('--origin', merged.origin);
  push('--destination', merged.destination);
  push('--target', merged.target);
  push('--start', resolveStartDate(merged.start, now));
  push('--months', merged.months, 3);
  push('--period', merged.period, 10);
  push('--tolerance', merged.tolerance, 0);
  push('--candidates', merged.candidates, 8);
  push('--confirm', merged.confirm, 5);
  push('--currency', merged.currency, 'BRL');
  push('--adults', merged.adults, 1);
  push('--seat', merged.seat, 'economy');

  if (merged.notifyMisses) args.push('--notify-misses');
  if (merged.headful) args.push('--headful');
  return args;
}

export function parseWatches(
  raw: WatchesFile | null | undefined,
  { now = dayjs(), env = process.env }: { now?: Dayjs; env?: NodeJS.ProcessEnv } = {}
): ResolvedWatches {
  if (!raw || typeof raw !== 'object') throw new Error('watches.json must contain an object');
  if (!Array.isArray(raw.watches)) throw new Error('watches.json must contain a "watches" array');

  const settings = {
    schedule: raw.schedule ?? SCHEDULE_DEFAULTS.schedule,
    timezone: raw.timezone ?? SCHEDULE_DEFAULTS.timezone,
    jitterSeconds: raw.jitterSeconds ?? SCHEDULE_DEFAULTS.jitterSeconds,
    pauseBetweenWatchesSeconds:
      raw.pauseBetweenWatchesSeconds ?? SCHEDULE_DEFAULTS.pauseBetweenWatchesSeconds
  };

  const defaults = raw.defaults ?? {};
  const seen = new Set<string>();

  const watches = raw.watches
    .filter((watch) => watch && watch.enabled !== false)
    .map((watch, index) => {
      const id = watch.id || `watch-${index + 1}`;
      if (seen.has(id)) throw new Error(`duplicate watch id "${id}"`);
      seen.add(id);

      let args: string[];
      try {
        args = buildArgs(watch, defaults, now);
        // Validate with the same code the child process uses, so the two cannot drift.
        loadConfig(args, env);
      } catch (error) {
        const first = (error as Error).message.split('\n')[0];
        throw new Error(`watch "${id}": ${first}`);
      }

      return {
        id,
        description: watch.description || `${watch.origin} -> ${watch.destination}`,
        args
      };
    });

  if (!watches.length) throw new Error('no enabled watches in watches.json');

  return { ...settings, watches };
}

export function loadWatches(
  configPath: string = DEFAULT_CONFIG_PATH,
  options: { now?: Dayjs; env?: NodeJS.ProcessEnv } = {}
): ResolvedWatches {
  if (!fs.existsSync(configPath)) {
    throw new Error(`config file not found: ${configPath}`);
  }

  let raw: WatchesFile;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as WatchesFile;
  } catch (error) {
    throw new Error(`${configPath} is not valid JSON: ${(error as Error).message}`);
  }

  return parseWatches(raw, options);
}
