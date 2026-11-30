/**
 * SQLite persistence, on better-sqlite3.
 *
 * The driver is synchronous by design: SQLite calls are microseconds of local I/O, so
 * wrapping them in promises bought nothing and cost a `promisify` shim on every method.
 * Statements are prepared once and reused.
 *
 * Two tables, both keyed so that re-running a search updates rows instead of appending
 * duplicates:
 *
 *   trips             one row per (route, departure, return) with its round-trip total
 *   calendar_prices   raw calendar snapshots, kept for history and debugging
 *
 * `trips.total` is always a full round-trip price. There is no per-leg column because
 * Google Flights never exposes per-leg pricing in the calendar.
 */

import Database from 'better-sqlite3';
import type { Database as DatabaseType } from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { CalendarCell, IsoTimestamp, NotificationState, StoredTrip } from './types';

const DB_DIR = path.resolve(__dirname, '..', 'data');
export const DB_PATH = path.join(DB_DIR, 'flights.db');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS trips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    origin TEXT NOT NULL,
    destination TEXT NOT NULL,
    depart_date TEXT NOT NULL,
    return_date TEXT NOT NULL,
    trip_days INTEGER,
    total REAL NOT NULL,
    currency TEXT,
    source TEXT,
    retrieved_at TEXT NOT NULL,
    UNIQUE (origin, destination, depart_date, return_date)
  );

  CREATE TABLE IF NOT EXISTS calendar_prices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    origin TEXT NOT NULL,
    destination TEXT NOT NULL,
    leg TEXT NOT NULL,
    anchor_date TEXT NOT NULL,
    date TEXT NOT NULL,
    total REAL NOT NULL,
    currency TEXT,
    is_cheapest INTEGER DEFAULT 0,
    retrieved_at TEXT NOT NULL,
    UNIQUE (origin, destination, leg, anchor_date, date)
  );

  CREATE TABLE IF NOT EXISTS notification_state (
    watch_key TEXT PRIMARY KEY,
    last_notified_total REAL,
    last_notified_depart TEXT,
    last_notified_return TEXT,
    last_notified_at TEXT,
    last_failure_notified_at TEXT,
    failure_active INTEGER NOT NULL DEFAULT 0,
    last_run_at TEXT
  );

  CREATE TABLE IF NOT EXISTS control_state (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS packages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    watch_key TEXT NOT NULL,
    origin TEXT NOT NULL,
    area TEXT NOT NULL,
    ship TEXT,
    embark_port TEXT NOT NULL,
    nights INTEGER,
    cruise_depart_date TEXT NOT NULL,
    cruise_return_date TEXT NOT NULL,
    cruise_price REAL NOT NULL,
    airport TEXT NOT NULL,
    flight_price REAL NOT NULL,
    currency TEXT,
    total REAL NOT NULL,
    retrieved_at TEXT NOT NULL,
    UNIQUE (watch_key, embark_port, cruise_depart_date)
  );

  CREATE TABLE IF NOT EXISTS best_attempts (
    watch_key TEXT PRIMARY KEY,
    origin TEXT NOT NULL,
    area TEXT NOT NULL,
    ship TEXT,
    embark_port TEXT NOT NULL,
    nights INTEGER,
    cruise_depart_date TEXT NOT NULL,
    cruise_return_date TEXT NOT NULL,
    cruise_price REAL NOT NULL,
    airport TEXT,
    flight_price REAL,
    currency TEXT,
    total REAL NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_trips_route_total ON trips (origin, destination, total);
  CREATE INDEX IF NOT EXISTS idx_packages_watch_total ON packages (watch_key, total);
`;

let db: DatabaseType | null = null;

export function init(dbPath: string = DB_PATH): DatabaseType {
  if (db) return db;

  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  db = new Database(dbPath);
  // WAL lets a report read while a scheduled search writes.
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  return db;
}

function handle(): DatabaseType {
  if (!db) throw new Error('db.init() must be called before using the database');
  return db;
}

/** Reads a control-state value (e.g. the "paused" flag or the Telegram update offset). */
export function getControlValue(key: string): string | null {
  const row = handle().prepare('SELECT value FROM control_state WHERE key = ?').get(key) as
    | { value: string | null }
    | undefined;
  return row?.value ?? null;
}

export function setControlValue(key: string, value: string): void {
  handle()
    .prepare(
      `INSERT INTO control_state (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`
    )
    .run(key, value);
}

export interface TripInput {
  origin: string;
  destination: string;
  departDate: string;
  returnDate: string;
  tripDays?: number | null;
  total: number;
  currency?: string | null;
  source?: string | null;
  retrievedAt?: IsoTimestamp;
}

/** Inserts or updates one round-trip quote. */
export function upsertTrip(trip: TripInput): void {
  handle()
    .prepare(
      `INSERT INTO trips
         (origin, destination, depart_date, return_date, trip_days, total, currency, source, retrieved_at)
       VALUES (@origin, @destination, @departDate, @returnDate, @tripDays, @total, @currency, @source, @retrievedAt)
       ON CONFLICT (origin, destination, depart_date, return_date) DO UPDATE SET
         total = excluded.total,
         currency = excluded.currency,
         trip_days = excluded.trip_days,
         source = excluded.source,
         retrieved_at = excluded.retrieved_at`
    )
    .run({
      origin: trip.origin,
      destination: trip.destination,
      departDate: trip.departDate,
      returnDate: trip.returnDate,
      tripDays: trip.tripDays ?? null,
      total: trip.total,
      currency: trip.currency ?? null,
      source: trip.source ?? null,
      retrievedAt: trip.retrievedAt ?? new Date().toISOString()
    });
}

/**
 * Stores a calendar snapshot in a single transaction, which turns hundreds of individual
 * writes into one commit.
 */
export function saveCalendarSnapshot({
  origin,
  destination,
  leg,
  anchorDate,
  cells
}: {
  origin: string;
  destination: string;
  leg: 'departure' | 'return';
  anchorDate: string;
  cells: readonly CalendarCell[];
}): void {
  const statement = handle().prepare(
    `INSERT INTO calendar_prices
       (origin, destination, leg, anchor_date, date, total, currency, is_cheapest, retrieved_at)
     VALUES (@origin, @destination, @leg, @anchorDate, @date, @total, @currency, @isCheapest, @retrievedAt)
     ON CONFLICT (origin, destination, leg, anchor_date, date) DO UPDATE SET
       total = excluded.total,
       currency = excluded.currency,
       is_cheapest = excluded.is_cheapest,
       retrieved_at = excluded.retrieved_at`
  );

  const retrievedAt = new Date().toISOString();
  const insertMany = handle().transaction((rows: readonly CalendarCell[]) => {
    for (const cell of rows) {
      statement.run({
        origin,
        destination,
        leg,
        anchorDate,
        date: cell.date,
        total: cell.price,
        currency: cell.currency ?? null,
        isCheapest: cell.isCheapest ? 1 : 0,
        retrievedAt
      });
    }
  });

  insertMany(cells);
}

export interface PackageInput {
  watchKey: string;
  origin: string;
  area: string;
  ship?: string | null;
  embarkPort: string;
  nights?: number | null;
  cruiseDepartDate: string;
  cruiseReturnDate: string;
  cruisePrice: number;
  airport: string;
  flightPrice: number;
  currency?: string | null;
  total: number;
  retrievedAt?: IsoTimestamp;
}

/** Inserts or updates one cruise+flight package match. */
export function upsertPackage(pkg: PackageInput): void {
  handle()
    .prepare(
      `INSERT INTO packages
         (watch_key, origin, area, ship, embark_port, nights, cruise_depart_date, cruise_return_date,
          cruise_price, airport, flight_price, currency, total, retrieved_at)
       VALUES (@watchKey, @origin, @area, @ship, @embarkPort, @nights, @cruiseDepartDate, @cruiseReturnDate,
               @cruisePrice, @airport, @flightPrice, @currency, @total, @retrievedAt)
       ON CONFLICT (watch_key, embark_port, cruise_depart_date) DO UPDATE SET
         ship = excluded.ship,
         nights = excluded.nights,
         cruise_return_date = excluded.cruise_return_date,
         cruise_price = excluded.cruise_price,
         airport = excluded.airport,
         flight_price = excluded.flight_price,
         currency = excluded.currency,
         total = excluded.total,
         retrieved_at = excluded.retrieved_at`
    )
    .run({
      watchKey: pkg.watchKey,
      origin: pkg.origin,
      area: pkg.area,
      ship: pkg.ship ?? null,
      embarkPort: pkg.embarkPort,
      nights: pkg.nights ?? null,
      cruiseDepartDate: pkg.cruiseDepartDate,
      cruiseReturnDate: pkg.cruiseReturnDate,
      cruisePrice: pkg.cruisePrice,
      airport: pkg.airport,
      flightPrice: pkg.flightPrice,
      currency: pkg.currency ?? null,
      total: pkg.total,
      retrievedAt: pkg.retrievedAt ?? new Date().toISOString()
    });
}

export interface StoredPackage {
  watchKey: string;
  origin: string;
  area: string;
  ship: string | null;
  embarkPort: string;
  nights: number | null;
  cruiseDepartDate: string;
  cruiseReturnDate: string;
  cruisePrice: number;
  airport: string;
  flightPrice: number;
  currency: string | null;
  total: number;
  retrievedAt: IsoTimestamp;
}

/** Package matches for a watch at or below `target` total, cheapest first. Past sailings excluded. */
export function findPackagesBelowTarget(watchKey: string, target: number): StoredPackage[] {
  const today = new Date().toISOString().slice(0, 10);
  return handle()
    .prepare(
      `SELECT watch_key AS watchKey, origin, area, ship, embark_port AS embarkPort, nights,
              cruise_depart_date AS cruiseDepartDate, cruise_return_date AS cruiseReturnDate,
              cruise_price AS cruisePrice, airport, flight_price AS flightPrice, currency, total,
              retrieved_at AS retrievedAt
         FROM packages
        WHERE watch_key = ? AND total <= ? AND cruise_depart_date >= ?
        ORDER BY total ASC, cruise_depart_date ASC`
    )
    .all(watchKey, target, today) as StoredPackage[];
}

export interface BestAttemptInput {
  watchKey: string;
  origin: string;
  area: string;
  ship?: string | null;
  embarkPort: string;
  nights?: number | null;
  cruiseDepartDate: string;
  cruiseReturnDate: string;
  cruisePrice: number;
  airport?: string | null;
  flightPrice?: number | null;
  currency?: string | null;
  total: number;
}

export interface StoredBestAttempt {
  watchKey: string;
  origin: string;
  area: string;
  ship: string | null;
  embarkPort: string;
  nights: number | null;
  cruiseDepartDate: string;
  cruiseReturnDate: string;
  cruisePrice: number;
  airport: string | null;
  flightPrice: number | null;
  currency: string | null;
  total: number;
  firstSeenAt: IsoTimestamp;
  lastSeenAt: IsoTimestamp;
}

/**
 * Remembers the cheapest total ever seen for a watch, even when it never cleared the
 * target - so "nothing today" still has a number to compare against instead of a blank.
 * Replaces the stored attempt only when the new one is strictly cheaper; otherwise just
 * bumps `last_seen_at`, so the message can say how long that price has been the best.
 */
export function recordBestAttemptIfCheaper(attempt: BestAttemptInput, at: IsoTimestamp = new Date().toISOString()): void {
  const existing = getBestAttempt(attempt.watchKey);

  if (!existing || attempt.total < existing.total) {
    handle()
      .prepare(
        `INSERT INTO best_attempts
           (watch_key, origin, area, ship, embark_port, nights, cruise_depart_date, cruise_return_date,
            cruise_price, airport, flight_price, currency, total, first_seen_at, last_seen_at)
         VALUES (@watchKey, @origin, @area, @ship, @embarkPort, @nights, @cruiseDepartDate, @cruiseReturnDate,
                 @cruisePrice, @airport, @flightPrice, @currency, @total, @at, @at)
         ON CONFLICT (watch_key) DO UPDATE SET
           origin = excluded.origin,
           area = excluded.area,
           ship = excluded.ship,
           embark_port = excluded.embark_port,
           nights = excluded.nights,
           cruise_depart_date = excluded.cruise_depart_date,
           cruise_return_date = excluded.cruise_return_date,
           cruise_price = excluded.cruise_price,
           airport = excluded.airport,
           flight_price = excluded.flight_price,
           currency = excluded.currency,
           total = excluded.total,
           first_seen_at = excluded.first_seen_at,
           last_seen_at = excluded.first_seen_at`
      )
      .run({
        watchKey: attempt.watchKey,
        origin: attempt.origin,
        area: attempt.area,
        ship: attempt.ship ?? null,
        embarkPort: attempt.embarkPort,
        nights: attempt.nights ?? null,
        cruiseDepartDate: attempt.cruiseDepartDate,
        cruiseReturnDate: attempt.cruiseReturnDate,
        cruisePrice: attempt.cruisePrice,
        airport: attempt.airport ?? null,
        flightPrice: attempt.flightPrice ?? null,
        currency: attempt.currency ?? null,
        total: attempt.total,
        at
      });
    return;
  }

  handle()
    .prepare('UPDATE best_attempts SET last_seen_at = ? WHERE watch_key = ?')
    .run(at, attempt.watchKey);
}

/** The cheapest total ever recorded for a watch, or null if none has been seen yet. */
export function getBestAttempt(watchKey: string): StoredBestAttempt | null {
  const row = handle()
    .prepare(
      `SELECT watch_key AS watchKey, origin, area, ship, embark_port AS embarkPort, nights,
              cruise_depart_date AS cruiseDepartDate, cruise_return_date AS cruiseReturnDate,
              cruise_price AS cruisePrice, airport, flight_price AS flightPrice, currency, total,
              first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt
         FROM best_attempts
        WHERE watch_key = ?`
    )
    .get(watchKey) as StoredBestAttempt | undefined;
  return row ?? null;
}

/** Round-trip quotes at or below `target`, cheapest first. Past departures excluded. */
export function findTripsBelowTarget(origin: string, destination: string, target: number): StoredTrip[] {
  const today = new Date().toISOString().slice(0, 10);
  return handle()
    .prepare(
      `SELECT origin, destination, depart_date AS departDate, return_date AS returnDate,
              trip_days AS tripDays, total, currency, source, retrieved_at AS retrievedAt
         FROM trips
        WHERE origin = ? AND destination = ? AND total <= ? AND depart_date >= ?
        ORDER BY total ASC, depart_date ASC`
    )
    .all(origin, destination, target, today) as StoredTrip[];
}

/** Cheapest stored round trips across every route. */
export function listCheapestTrips(limit = 25): StoredTrip[] {
  return handle()
    .prepare(
      `SELECT origin, destination, depart_date AS departDate, return_date AS returnDate,
              trip_days AS tripDays, total, currency, source, retrieved_at AS retrievedAt
         FROM trips
        ORDER BY total ASC
        LIMIT ?`
    )
    .all(limit) as StoredTrip[];
}

interface NotificationRow {
  watchKey: string;
  lastNotifiedTotal: number | null;
  lastNotifiedDepart: string | null;
  lastNotifiedReturn: string | null;
  lastNotifiedAt: string | null;
  lastFailureNotifiedAt: string | null;
  failureActive: number;
  lastRunAt: string | null;
}

/** Last notification state for a watch, or null when it has never been notified. */
export function getNotificationState(key: string): NotificationState | null {
  const row = handle()
    .prepare(
      `SELECT watch_key AS watchKey,
              last_notified_total AS lastNotifiedTotal,
              last_notified_depart AS lastNotifiedDepart,
              last_notified_return AS lastNotifiedReturn,
              last_notified_at AS lastNotifiedAt,
              last_failure_notified_at AS lastFailureNotifiedAt,
              failure_active AS failureActive,
              last_run_at AS lastRunAt
         FROM notification_state
        WHERE watch_key = ?`
    )
    .get(key) as NotificationRow | undefined;

  if (!row) return null;
  return { ...row, failureActive: Boolean(row.failureActive) };
}

/** Records that an alert was sent, so the next run can tell whether anything improved. */
export function recordTripNotification(
  key: string,
  trip: { total: number; departDate: string; returnDate: string },
  at: IsoTimestamp = new Date().toISOString()
): void {
  handle()
    .prepare(
      `INSERT INTO notification_state
         (watch_key, last_notified_total, last_notified_depart, last_notified_return,
          last_notified_at, failure_active, last_run_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT (watch_key) DO UPDATE SET
         last_notified_total = excluded.last_notified_total,
         last_notified_depart = excluded.last_notified_depart,
         last_notified_return = excluded.last_notified_return,
         last_notified_at = excluded.last_notified_at,
         last_run_at = excluded.last_run_at`
    )
    .run(key, trip.total, trip.departDate, trip.returnDate, at, at);
}

export function recordFailureNotification(
  key: string,
  at: IsoTimestamp = new Date().toISOString()
): void {
  handle()
    .prepare(
      `INSERT INTO notification_state (watch_key, last_failure_notified_at, failure_active, last_run_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT (watch_key) DO UPDATE SET
         last_failure_notified_at = excluded.last_failure_notified_at,
         failure_active = 1,
         last_run_at = excluded.last_run_at`
    )
    .run(key, at, at);
}

/** Clears the failure flag after a run completes without error. */
export function clearFailureState(key: string, at: IsoTimestamp = new Date().toISOString()): void {
  handle()
    .prepare(
      `INSERT INTO notification_state (watch_key, failure_active, last_run_at)
       VALUES (?, 0, ?)
       ON CONFLICT (watch_key) DO UPDATE SET
         failure_active = 0,
         last_run_at = excluded.last_run_at`
    )
    .run(key, at);
}

export function close(): void {
  if (!db) return;
  db.close();
  db = null;
}
