/**
 * The agent process: holds the unlocked vault for every MCP server of this
 * user. Started by the first of them (client.ts), it outlives them all.
 */

import { runBw } from '../utils/cli.js';
import { runUnlockFlow, type UnlockResult } from '../utils/unlock.js';
import { activeUserId, startSession } from './cli-data.js';
import { unlockWithDesktop } from './desktop.js';
import { serve } from './server.js';
import { systemState } from './system.js';
import { Vault, type UnlockMethod } from './vault.js';

const log = (message: string) =>
  console.error(`${new Date().toISOString()} ${message}`);

const forget = () => {
  delete process.env['BW_SESSION'];
};

async function withDesktop(userId: string): Promise<UnlockResult | string> {
  const answer = await unlockWithDesktop(userId);
  if (answer.result === 'unavailable') return answer.reason;
  if (answer.result === 'refused') {
    return { success: false, error: 'Unlocking was refused.' };
  }
  try {
    process.env['BW_SESSION'] = startSession(userId, answer.userKey);
  } finally {
    answer.userKey.fill(0);
  }
  const { output } = await runBw('status');
  if (/"status"\s*:\s*"unlocked"/.test(output ?? '')) {
    return { success: true, message: 'Vault unlocked successfully.' };
  }
  forget();
  return 'the CLI did not accept the key of the app';
}

/** The session ends up in this process's environment, for `bw` to use. */
async function unlock(method: UnlockMethod): Promise<UnlockResult> {
  const userId = activeUserId();
  if (!userId) {
    return {
      success: false,
      error:
        'The Bitwarden CLI is not logged in. Ask the user to run "bw login" in a terminal once, then try again.',
    };
  }
  if (method !== 'password') {
    let result: UnlockResult | string;
    try {
      result = await withDesktop(userId);
    } catch (error) {
      forget();
      result = error instanceof Error ? error.message : String(error);
    }
    if (typeof result !== 'string') return result;
    log(`no unlock through the app: ${result}`);
    if (method === 'biometric') {
      return { success: false, error: `Cannot unlock: ${result}.` };
    }
  }
  return runUnlockFlow();
}

/** Runs until the agent is no longer needed. */
export async function runAgent(): Promise<void> {
  // It runs `bw` itself.
  process.env['BW_AGENT'] = 'off';
  process.umask(0o077);
  forget();
  const vault = new Vault({
    run: runBw,
    unlock,
    forget,
    system: systemState,
    now: Date.now,
    log,
  });
  const agent = await serve(vault, log);
  if (!agent) return;
  log(`started, pid ${process.pid}`);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => void agent.stop());
  }
  await agent.ended;
}
