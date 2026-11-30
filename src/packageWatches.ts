/**
 * Loads and validates packageWatches.json - the cruise+flight analogue of watches.ts.
 *
 * Same two reasons this exists:
 *
 * 1. Dates going stale. A scheduler running for months cannot carry a hardcoded
 *    `"start": "2027-01-01"`, because that date becomes the past and every run then
 *    finds nothing new. Relative forms (`+7d`, `+2m`) are resolved on each tick.
 *
 * 2. Discovering a typo at 3am. Each watch is resolved into the exact argument list the
 *    child process (packageIndex.js) will receive and run through the same
 *    `loadPackageRunConfig` the child uses, so a bad destino or an impossible target
 *    fails when the scheduler starts, not on the first tick.
 */

import fs from 'node:fs';
import path from 'node:path';
import dayjs, { type Dayjs } from 'dayjs';
import { loadPackageRunConfig } from './packageIndex';

export const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '..', 'packageWatches.json');

export const SCHEDULE_DEFAULTS = {
  schedule: '0 */6 * * *',
  timezone: 'America/Sao_Paulo',
  jitterSeconds: 300,
  pauseBetweenWatchesSeconds: 60
} as const;

/** One entry of the `watches` array, as authored in packageWatches.json. */
export interface PackageWatchDefinition {
  id?: string;
  description?: string;
  origin?: string;
  destino?: string;
  area?: string;
  start?: string;
  minNights?: number;
  cruiseTarget?: number;
  flightTarget?: number;
  flightMaxSpanDays?: number;
  preCruiseBufferDays?: number;
  radiusKm?: number;
  maxTier?: 1 | 2 | 3;
  maxAttempts?: number;
  flightConcurrency?: number;
  graceCardsAfterTarget?: number;
  monthsAhead?: number;
  ports?: string;
  headful?: boolean;
  enabled?: boolean;
}

export interface PackageWatchesFile {
  schedule?: string;
  timezone?: string;
  jitterSeconds?: number;
  pauseBetweenWatchesSeconds?: number;
  defaults?: Partial<PackageWatchDefinition>;
  watches?: PackageWatchDefinition[];
}

export interface ResolvedPackageWatch {
  id: string;
  description: string;
  args: string[];
}

export interface ResolvedPackageWatches {
  schedule: string;
  timezone: string;
  jitterSeconds: number;
  pauseBetweenWatchesSeconds: number;
  watches: ResolvedPackageWatch[];
}

/** Accepts `2027-01-01`, `+7d` or `+2m`. Relative values are resolved against `now`. */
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
export function buildArgs(watch: PackageWatchDefinition, defaults: Partial<PackageWatchDefinition>, now: Dayjs): string[] {
  const merged = { ...defaults, ...watch };
  const args: string[] = [];

  const push = (flag: string, value: unknown, fallback?: unknown): void => {
    const resolved = value ?? fallback;
    if (resolved === undefined || resolved === null || resolved === '') return;
    args.push(flag, String(resolved));
  };

  push('--origin', merged.origin);
  if (merged.area) push('--area', merged.area);
  else push('--destino', merged.destino, 'mediterraneo');
  push('--start', resolveStartDate(merged.start, now));
  push('--min-nights', merged.minNights, 7);
  push('--cruise-target', merged.cruiseTarget);
  push('--flight-target', merged.flightTarget, 4500);
  push('--flight-max-span', merged.flightMaxSpanDays);
  push('--pre-cruise-buffer', merged.preCruiseBufferDays);
  push('--radius-km', merged.radiusKm, 500);
  push('--max-tier', merged.maxTier, 1);
  push('--max-attempts', merged.maxAttempts, 15);
  push('--flight-concurrency', merged.flightConcurrency);
  push('--grace-cards', merged.graceCardsAfterTarget);
  push('--months-ahead', merged.monthsAhead);
  push('--ports', merged.ports);

  if (merged.headful) args.push('--headful');
  return args;
}

export function parsePackageWatches(
  raw: PackageWatchesFile | null | undefined,
  { now = dayjs() }: { now?: Dayjs } = {}
): ResolvedPackageWatches {
  if (!raw || typeof raw !== 'object') throw new Error('packageWatches.json must contain an object');
  if (!Array.isArray(raw.watches)) throw new Error('packageWatches.json must contain a "watches" array');

  const settings = {
    schedule: raw.schedule ?? SCHEDULE_DEFAULTS.schedule,
    timezone: raw.timezone ?? SCHEDULE_DEFAULTS.timezone,
    jitterSeconds: raw.jitterSeconds ?? SCHEDULE_DEFAULTS.jitterSeconds,
    pauseBetweenWatchesSeconds: raw.pauseBetweenWatchesSeconds ?? SCHEDULE_DEFAULTS.pauseBetweenWatchesSeconds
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
        const loaded = loadPackageRunConfig(args);
        if ('help' in loaded) throw new Error('watch resolved to a help request - check its flags');
      } catch (error) {
        const first = (error as Error).message.split('\n')[0];
        throw new Error(`watch "${id}": ${first}`);
      }

      return {
        id,
        description: watch.description || `${watch.origin} -> ${watch.destino ?? watch.area ?? 'mediterraneo'}`,
        args
      };
    });

  if (!watches.length) throw new Error('no enabled watches in packageWatches.json');

  return { ...settings, watches };
}

export function loadPackageWatches(
  configPath: string = DEFAULT_CONFIG_PATH,
  options: { now?: Dayjs } = {}
): ResolvedPackageWatches {
  if (!fs.existsSync(configPath)) {
    throw new Error(`config file not found: ${configPath}`);
  }

  let raw: PackageWatchesFile;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as PackageWatchesFile;
  } catch (error) {
    throw new Error(`${configPath} is not valid JSON: ${(error as Error).message}`);
  }

  return parsePackageWatches(raw, options);
}
