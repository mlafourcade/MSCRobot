/**
 * Lets /pausar and /retomar (or /stop and /start) control the scheduler from Telegram.
 *
 * There is no server listening for these in real time - the scheduler only runs when a
 * cron trigger wakes it up (locally or on GitHub Actions), does its work and exits. So a
 * command's effect is delayed until the next scheduled run polls for it, not instant. That
 * trade-off is what keeps this free to run: a real-time bot would need a process online
 * 24/7 to hold a connection to Telegram open.
 *
 * The Telegram update offset and the paused flag are both persisted in `control_state`
 * (see db.ts), the same SQLite file already cached between CI runs for the notification
 * dedup state - no separate storage needed.
 */

import * as db from './db';
import * as notifier from './notifier';

const OFFSET_KEY = 'telegram_update_offset';
const PAUSED_KEY = 'paused';

export type Command = 'pause' | 'resume' | 'status';

/** Maps a message's text to a command, or null when it is not one we recognize. */
export function parseCommand(text: string | null | undefined): Command | null {
  const normalized = String(text ?? '').trim().toLowerCase();
  if (normalized === '/pausar' || normalized === '/stop') return 'pause';
  if (normalized === '/retomar' || normalized === '/start') return 'resume';
  if (normalized === '/status') return 'status';
  return null;
}

export function isPaused(): boolean {
  return db.getControlValue(PAUSED_KEY) === 'true';
}

/**
 * Fetches every Telegram message received since the last check, applies any recognized
 * command (only from the configured chat - see `notifier.isOwnChat`), replies to confirm,
 * and advances the stored offset so the same message is never processed twice.
 */
export async function processPendingCommands(): Promise<void> {
  if (!notifier.isEnabled()) return;

  const offsetRaw = db.getControlValue(OFFSET_KEY);
  const offset = offsetRaw ? Number(offsetRaw) : undefined;

  const updates = await notifier.getUpdates(offset);

  for (const update of updates) {
    const chatId = update.message?.chat.id;
    if (chatId === undefined || !notifier.isOwnChat(chatId)) continue;

    const command = parseCommand(update.message?.text);
    if (command === 'pause') {
      db.setControlValue(PAUSED_KEY, 'true');
      await notifier.trySend('MSCRobot pausado. Envie /retomar (ou /start) para religar.');
    } else if (command === 'resume') {
      db.setControlValue(PAUSED_KEY, 'false');
      await notifier.trySend('MSCRobot retomado. A proxima execucao agendada vai buscar normalmente.');
    } else if (command === 'status') {
      await notifier.trySend(`Status: ${isPaused() ? 'pausado' : 'ativo'}.`);
    }
  }

  if (updates.length) {
    const lastUpdateId = updates[updates.length - 1]!.update_id;
    db.setControlValue(OFFSET_KEY, String(lastUpdateId + 1));
  }
}
