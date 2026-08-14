/**
 * Configuration for a search run.
 *
 * Values come from named CLI flags first, then environment variables, then defaults.
 * The old positional-argument form is gone: it silently accepted a `MONTHS` value that
 * the scraper never used, which made runs look wider than they were.
 */

import dayjs from 'dayjs';
import { SEAT_CLASSES } from './tfs';
import type { SearchConfig, SeatClass } from './types';

const FLAG_ALIASES: Record<string, string> = {
  o: 'origin',
  d: 'destination',
  s: 'start',
  m: 'months',
  p: 'period',
  t: 'target'
};

export type Flags = Record<string, string>;

export function parseArgs(argv: readonly string[]): Flags {
  const flags: Flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!token.startsWith('-')) continue;

    const [rawKey, inlineValue] = token.replace(/^--?/, '').split('=');
    if (!rawKey) continue;
    const key = FLAG_ALIASES[rawKey] ?? rawKey;
    const next = argv[i + 1];

    if (inlineValue !== undefined) {
      flags[key] = inlineValue;
    } else if (next !== undefined && (next === '' || !next.startsWith('-'))) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = 'true';
    }
  }

  return flags;
}

/**
 * Airports are IATA codes; cities are Google knowledge-graph ids. Checking here means a
 * typo fails in milliseconds with a clear message, instead of launching a browser and
 * being retried three times as though it were a transient outage.
 */
function requirePlace(value: string, name: string): string {
  const text = String(value).trim();
  if (text.startsWith('/m/')) return text;

  const code = text.toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    throw new Error(`${name} must be a 3-letter IATA code or a /m/ entity id, got "${value}"`);
  }
  return code;
}

function requirePositiveInt(
  value: unknown,
  name: string,
  { min = 1, max = Infinity }: { min?: number; max?: number } = {}
): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${value}"`);
  }
  return parsed;
}

function requireSeatClass(value: string): SeatClass {
  if (!Object.prototype.hasOwnProperty.call(SEAT_CLASSES, value)) {
    throw new Error(`--seat must be one of ${Object.keys(SEAT_CLASSES).join(', ')}, got "${value}"`);
  }
  return value as SeatClass;
}

export function usage(): string {
  return [
    'Usage: node dist/index.js --origin GRU --destination MCO --start 2026-09-01 \\',
    '                         --months 3 --period 10 --target 3800 [options]',
    '',
    'Required:',
    '  -o, --origin        IATA code or /m/ entity id',
    '  -d, --destination   IATA code or /m/ entity id',
    '  -t, --target        maximum acceptable ROUND-TRIP total',
    '',
    'Optional:',
    '  -s, --start         first departure date to consider (default: tomorrow)',
    '  -m, --months        how many months to sweep from --start (default: 3)',
    '  -p, --period        trip length in days (default: 10)',
    '      --tolerance     +/- days allowed around --period (default: 0)',
    '      --candidates    max departure dates to open (default: 8)',
    '      --confirm       max pairs to verify on the results page (default: 5)',
    '      --currency      currency code requested from Google (default: BRL)',
    '      --adults        passengers, 1-9 (default: 1)',
    '      --seat          economy|premium_economy|business|first (default: economy)',
    '      --headful       run with a visible browser window',
    '      --dry-run       skip Telegram, print results only',
    '      --notify-misses also send a Telegram message when nothing meets the target',
    '',
    'Environment: TELEGRAM_TOKEN, TELEGRAM_CHAT_ID'
  ].join('\n');
}

export type LoadedConfig = ({ help: true; usage: string } & Partial<SearchConfig>) | ({ help: false } & SearchConfig);

export function loadConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): LoadedConfig {
  const flags = parseArgs(argv);

  if (flags['help'] || flags['h']) {
    return { help: true, usage: usage() };
  }

  const origin = flags['origin'] ?? env['FLIGHTS_ORIGIN'];
  const destination = flags['destination'] ?? env['FLIGHTS_DESTINATION'];
  const target = flags['target'] ?? env['FLIGHTS_TARGET'];

  const missing: string[] = [];
  if (!origin) missing.push('--origin');
  if (!destination) missing.push('--destination');
  if (target === undefined || target === null || target === '') missing.push('--target');
  if (missing.length) {
    throw new Error(`Missing required option(s): ${missing.join(', ')}\n\n${usage()}`);
  }

  const targetPrice = Number(target);
  if (!Number.isFinite(targetPrice) || targetPrice <= 0) {
    throw new Error(`--target must be a positive number, got "${target}"`);
  }

  const startInput = flags['start'] ?? env['FLIGHTS_START'] ?? dayjs().add(1, 'day').format('YYYY-MM-DD');
  const startDate = dayjs(startInput);
  if (!startDate.isValid()) {
    throw new Error(`--start must be a valid YYYY-MM-DD date, got "${startInput}"`);
  }

  if (startDate.isBefore(dayjs().startOf('day'))) {
    throw new Error(`--start is in the past (${startDate.format('YYYY-MM-DD')})`);
  }

  return {
    help: false,
    origin: requirePlace(origin!, '--origin'),
    destination: requirePlace(destination!, '--destination'),
    startDate: startDate.format('YYYY-MM-DD'),
    months: requirePositiveInt(flags['months'] ?? env['FLIGHTS_MONTHS'] ?? 3, '--months', { max: 12 }),
    durationDays: requirePositiveInt(flags['period'] ?? env['FLIGHTS_PERIOD'] ?? 10, '--period', { max: 365 }),
    toleranceDays: requirePositiveInt(flags['tolerance'] ?? 0, '--tolerance', { min: 0, max: 30 }),
    target: targetPrice,
    maxDepartureCandidates: requirePositiveInt(flags['candidates'] ?? 8, '--candidates', { max: 60 }),
    maxConfirmations: requirePositiveInt(flags['confirm'] ?? 5, '--confirm', { max: 30 }),
    currency: flags['currency'] ?? env['FLIGHTS_CURRENCY'] ?? 'BRL',
    adults: requirePositiveInt(flags['adults'] ?? 1, '--adults', { max: 9 }),
    seatClass: requireSeatClass(flags['seat'] ?? 'economy'),
    headless: flags['headful'] !== 'true',
    dryRun: flags['dry-run'] === 'true',
    notifyNearMisses: flags['notify-misses'] === 'true',
    telegram: {
      token: env['TELEGRAM_TOKEN'],
      chatId: env['TELEGRAM_CHAT_ID'] ?? env['TELEGRAM_CHAT']
    }
  };
}
