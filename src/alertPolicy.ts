/**
 * Decides what deserves a Telegram message.
 *
 * At an hourly cadence, notifying on every run that finds a match means 24 identical
 * messages a day; the alert stops being read, which defeats the purpose. These are pure
 * functions over the previous notification state so they can be tested without a
 * database or a network.
 */

import type { IsoTimestamp, NotificationState, TripKey } from './types';

export const DEFAULTS = {
  /** Re-announce a still-valid deal after this long, so a silent watcher is not mistaken for a broken one. */
  reminderAfterHours: 168,
  /** Minimum drop required to call something a new best price, to ignore rounding noise. */
  minImprovement: 1,
  /** Silence between failure alerts, so an outage does not produce one message per run. */
  failureCooldownHours: 6
} as const;

export type TripAlertReason = 'no-match' | 'first-match' | 'new-best' | 'still-available' | 'no-improvement';
export type FailureAlertReason = 'first-failure' | 'still-failing' | 'cooldown';
export type RecoveryAlertReason = 'recovered' | 'nothing-to-recover';

export interface TripAlertDecision<T extends TripKey> {
  shouldNotify: boolean;
  reason: TripAlertReason;
  best: T | null;
}

/** The subset of notification state these decisions actually read. */
export type PreviousState = Partial<NotificationState> | null | undefined;

export function hoursBetween(fromIso: string | null | undefined, toIso: string | null | undefined): number {
  if (!fromIso || !toIso) return Infinity;
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  if (Number.isNaN(from) || Number.isNaN(to)) return Infinity;
  return (to - from) / 3_600_000;
}

/** Stable identity for a watch, so different targets or trip lengths track separately. */
export function watchKey(config: {
  origin: string;
  destination: string;
  durationDays: number;
  target: number;
}): string {
  return `${config.origin}-${config.destination}-p${config.durationDays}-t${config.target}`;
}

/**
 * Generic over the trip shape so the caller gets its own type back in `best`, and so a
 * test can pass a minimal fixture without inventing fields the decision never reads.
 */
export function decideTripAlert<T extends TripKey>({
  matches,
  previous,
  now,
  options = {}
}: {
  matches: readonly T[] | null | undefined;
  previous: PreviousState;
  now: IsoTimestamp;
  options?: { reminderAfterHours?: number; minImprovement?: number };
}): TripAlertDecision<T> {
  const reminderAfterHours = options.reminderAfterHours ?? DEFAULTS.reminderAfterHours;
  const minImprovement = options.minImprovement ?? DEFAULTS.minImprovement;

  const best = matches && matches.length ? matches[0]! : null;
  if (!best) return { shouldNotify: false, reason: 'no-match', best: null };

  const lastTotal = previous?.lastNotifiedTotal;
  if (lastTotal === null || lastTotal === undefined) {
    return { shouldNotify: true, reason: 'first-match', best };
  }

  if (best.total <= lastTotal - minImprovement) {
    return { shouldNotify: true, reason: 'new-best', best };
  }

  // A different itinerary at the same price is not news; a long silence is.
  if (hoursBetween(previous?.lastNotifiedAt, now) >= reminderAfterHours) {
    return { shouldNotify: true, reason: 'still-available', best };
  }

  return { shouldNotify: false, reason: 'no-improvement', best };
}

/**
 * Failures are worth knowing about, but one message per failed run would be worse than
 * silence. Alert on the first failure, then stay quiet for the cooldown.
 */
export function decideFailureAlert({
  previous,
  now,
  options = {}
}: {
  previous: PreviousState;
  now: IsoTimestamp;
  options?: { failureCooldownHours?: number };
}): { shouldNotify: boolean; reason: FailureAlertReason } {
  const failureCooldownHours = options.failureCooldownHours ?? DEFAULTS.failureCooldownHours;

  if (!previous || !previous.failureActive) {
    return { shouldNotify: true, reason: 'first-failure' };
  }

  if (hoursBetween(previous.lastFailureNotifiedAt, now) >= failureCooldownHours) {
    return { shouldNotify: true, reason: 'still-failing' };
  }

  return { shouldNotify: false, reason: 'cooldown' };
}

/** Announce recovery only if a failure was actually reported. */
export function decideRecoveryAlert({
  previous
}: {
  previous: PreviousState;
}): { shouldNotify: boolean; reason: RecoveryAlertReason } {
  if (previous && previous.failureActive) {
    return { shouldNotify: true, reason: 'recovered' };
  }
  return { shouldNotify: false, reason: 'nothing-to-recover' };
}
