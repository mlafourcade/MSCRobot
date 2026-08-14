#!/usr/bin/env node
/**
 * Runs the watches in watches.json on a schedule.
 *
 * The predecessor used execSync, which has a trap here: `index.ts` exits with 1 when
 * nothing meets the target - the normal outcome - and execSync throws on any non-zero
 * exit, so every quiet run was logged as a failure. Exit codes are interpreted here:
 *
 *   0  a trip within the target was found (index.ts already notified, if warranted)
 *   1  nothing within the target - not an error
 *   2  bad configuration - fatal, the schedule is stopped
 *   3  the run itself failed - index.ts already sent a rate-limited alert
 *
 * Usage:
 *   node dist/scheduler.js                 run on the schedule from watches.json
 *   node dist/scheduler.js --once          run every watch once and exit
 *   node dist/scheduler.js --watch poa-mco-10d
 *   node dist/scheduler.js --cron "0 *\/4 * * *"
 *   node dist/scheduler.js --config other.json
 */

import 'dotenv/config';

import cron from 'node-cron';
import dayjs from 'dayjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadWatches, DEFAULT_CONFIG_PATH, type ResolvedWatch, type ResolvedWatches } from './watches';
import { parseArgs } from './config';

const SEARCH_ENTRY = path.resolve(__dirname, 'index.js');
const LOG_DIR = path.resolve(__dirname, '..', 'logs');

interface ExitMeaning {
  label: string;
  ok: boolean;
  fatal?: boolean;
}

const EXIT_MEANING: Record<number, ExitMeaning> = {
  0: { label: 'encontrou dentro do alvo', ok: true },
  1: { label: 'nada dentro do alvo', ok: true },
  2: { label: 'configuracao invalida', ok: false, fatal: true },
  3: { label: 'falha na execucao', ok: false }
};

interface WatchResult {
  watch: ResolvedWatch;
  code: number | null;
  ok: boolean;
  fatal?: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function log(message: string): void {
  const line = `[${dayjs().format('YYYY-MM-DD HH:mm:ss')}] ${message}`;
  console.log(line);

  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOG_DIR, `scheduler-${dayjs().format('YYYY-MM-DD')}.log`), `${line}\n`);
  } catch (error) {
    console.error(`nao consegui escrever o log: ${(error as Error).message}`);
  }
}

/**
 * Runs one watch as a child process, relaying its output live.
 * Never rejects: a failed watch must not take the scheduler down.
 */
function runWatch(watch: ResolvedWatch): Promise<WatchResult> {
  return new Promise((resolve) => {
    log(`> ${watch.id}: iniciando (${watch.description})`);
    const started = Date.now();

    const child = spawn(process.execPath, [SEARCH_ENTRY, ...watch.args], {
      cwd: path.resolve(__dirname, '..'),
      env: process.env
    });

    const relay = (stream: NodeJS.ReadableStream, isError: boolean): void => {
      let buffer = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) log(`  [${watch.id}] ${isError ? '! ' : ''}${line.trimEnd()}`);
        }
      });
      stream.on('end', () => {
        if (buffer.trim()) log(`  [${watch.id}] ${isError ? '! ' : ''}${buffer.trimEnd()}`);
      });
    };

    if (child.stdout) relay(child.stdout, false);
    if (child.stderr) relay(child.stderr, true);

    child.on('error', (error) => {
      log(`< ${watch.id}: nao consegui iniciar o processo: ${error.message}`);
      resolve({ watch, code: null, ok: false });
    });

    child.on('close', (code, signal) => {
      const seconds = ((Date.now() - started) / 1000).toFixed(0);

      if (signal) {
        log(`< ${watch.id}: interrompido por ${signal} apos ${seconds}s`);
        resolve({ watch, code: null, ok: false });
        return;
      }

      const meaning = code === null ? undefined : EXIT_MEANING[code];
      log(`< ${watch.id}: ${meaning ? meaning.label : `codigo inesperado ${code}`} (${seconds}s)`);
      resolve({
        watch,
        code,
        ok: Boolean(meaning?.ok),
        ...(meaning?.fatal ? { fatal: true } : {})
      });
    });
  });
}

/**
 * Runs every watch one after another. Sequential on purpose: several browsers hitting
 * Google at the same moment is exactly the pattern that earns a bot check.
 */
async function runBatch(settings: ResolvedWatches, reason: string): Promise<WatchResult[]> {
  log(`=== execucao (${reason}): ${settings.watches.length} vigia(s) ===`);
  const results: WatchResult[] = [];

  for (const [index, watch] of settings.watches.entries()) {
    if (index > 0 && settings.pauseBetweenWatchesSeconds > 0) {
      await sleep(settings.pauseBetweenWatchesSeconds * 1000);
    }
    results.push(await runWatch(watch));
  }

  const found = results.filter((r) => r.code === 0).length;
  const failed = results.filter((r) => !r.ok).length;
  log(`=== fim: ${found} com resultado, ${failed} com falha ===`);
  return results;
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));
  const configPath = flags['config'] ? path.resolve(flags['config']) : DEFAULT_CONFIG_PATH;

  let settings: ResolvedWatches;
  try {
    settings = loadWatches(configPath);
  } catch (error) {
    console.error(`Configuracao invalida: ${(error as Error).message}`);
    process.exitCode = 2;
    return;
  }

  const only = flags['watch'];
  if (only) {
    const filtered = settings.watches.filter((w) => w.id === only);
    if (!filtered.length) {
      console.error(
        `Vigia "${only}" nao existe. Disponiveis: ${settings.watches.map((w) => w.id).join(', ')}`
      );
      process.exitCode = 2;
      return;
    }
    settings = { ...settings, watches: filtered };
  }

  const expression = flags['cron'] ?? settings.schedule;
  if (!cron.validate(expression)) {
    console.error(`Expressao cron invalida: "${expression}"`);
    process.exitCode = 2;
    return;
  }

  log('MSCRobot agendador');
  log(`config: ${configPath}`);
  log(`vigias: ${settings.watches.map((w) => w.id).join(', ')}`);
  log(
    `telegram: ${process.env['TELEGRAM_TOKEN'] && process.env['TELEGRAM_CHAT_ID'] ? 'configurado' : 'AUSENTE'}`
  );

  // --once also makes this file usable from the Windows Task Scheduler, which prefers
  // a process that starts, does the work and exits over a resident daemon.
  if (flags['once'] === 'true') {
    const results = await runBatch(settings, 'once');
    process.exitCode = results.some((r) => !r.ok) ? 3 : 0;
    return;
  }

  log(`cron: ${expression} (${settings.timezone}), jitter ate ${settings.jitterSeconds}s`);

  let running = false;
  const task = cron.schedule(
    expression,
    async () => {
      // A search takes minutes; an hourly tick must never stack on top of a running one.
      if (running) {
        log('! execucao anterior ainda em andamento, pulando este disparo');
        return;
      }

      running = true;
      try {
        if (settings.jitterSeconds > 0) {
          const delay = Math.floor(Math.random() * settings.jitterSeconds);
          log(`aguardando ${delay}s de jitter antes de comecar`);
          await sleep(delay * 1000);
        }

        const results = await runBatch(settings, 'agendada');

        if (results.some((r) => r.fatal)) {
          log('! configuracao invalida detectada, parando o agendador');
          task.stop();
          process.exitCode = 2;
          return;
        }
      } catch (error) {
        log(`! erro inesperado no agendador: ${(error as Error).message}`);
      } finally {
        running = false;
        log(`proxima execucao: ${dayjs(task.getNextRun()).format('YYYY-MM-DD HH:mm:ss')}`);
      }
    },
    { timezone: settings.timezone }
  );

  log(`agendador ativo. Proxima execucao: ${dayjs(task.getNextRun()).format('YYYY-MM-DD HH:mm:ss')}`);
  log('Ctrl+C para parar. O processo precisa continuar aberto.');

  const shutdown = (signal: string): void => {
    log(`recebido ${signal}, encerrando`);
    task.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: Error) => {
  console.error(`Erro fatal no agendador: ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
