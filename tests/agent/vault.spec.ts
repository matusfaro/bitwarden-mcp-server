import { beforeEach, describe, expect, it } from '@jest/globals';
import { Vault, type UnlockMethod } from '../../src/agent/vault.js';
import type { CliResponse } from '../../src/utils/types.js';
import type { UnlockResult } from '../../src/utils/unlock.js';

let now: number;
let session: number | null;
let sessions: number;
let calls: string[];
let prompts: UnlockMethod[];
let answer: () => Promise<UnlockResult>;
let screenLocked: boolean | null;
let idleMs: number | null;
let vault: Vault;
/** Runs while a command does. */
let during: (() => void | Promise<void>) | null;

const yes = { success: true, message: 'ok' } as const;
const no = { success: false, error: 'cancelled' } as const;
const client = {};
const other = {};

beforeEach(() => {
  now = 1_000_000;
  session = null;
  sessions = 0;
  calls = [];
  prompts = [];
  answer = async () => yes;
  screenLocked = false;
  idleMs = 0;
  during = null;
  vault = new Vault({
    async run(command, parameters): Promise<CliResponse> {
      calls.push([command, ...parameters].join(' '));
      const used = session;
      await during?.();
      if (['lock', 'status', 'sync'].includes(command)) return { exitCode: 0 };
      return used !== null && used === sessions
        ? { exitCode: 0, output: 'items' }
        : { exitCode: 1, errorOutput: 'Vault is locked.' };
    },
    async unlock(method) {
      prompts.push(method);
      const result = await answer();
      if (result.success) session = ++sessions;
      return result;
    },
    forget: () => (session = null),
    system: {
      screenLocked: async () => screenLocked,
      idleMs: async () => idleMs,
    },
    now: () => now,
    log: () => {},
  });
});

const list = (timeout: string, who: object = client) =>
  vault.exec(who, 'list', ['items'], { timeout });
/** Time passes, a second at a time. */
async function pass(seconds: number) {
  for (let i = 0; i < seconds; i++) {
    now += 1000;
    await vault.tick();
  }
}

describe('unlocking', () => {
  it('happens once for everyone, and only if it is needed', async () => {
    await vault.exec(client, 'status', [], {});
    await vault.exec(client, 'sync', [], {});
    expect(prompts).toHaveLength(0);
    const answers = await Promise.all([list('1h'), list('1h', other)]);
    expect(answers.map((a) => a.output)).toEqual(['items', 'items']);
    await list('1h');
    expect(prompts).toEqual(['auto']);
    expect(await vault.unlock(client, {})).toMatchObject({ success: true });
    expect(prompts).toHaveLength(1);
  });

  it('does not pester after a refusal, except when asked to', async () => {
    answer = async () => no;
    expect(await list('1h')).toEqual({ errorOutput: 'cancelled' });
    expect((await list('1h')).errorOutput).toMatch(/refused/);
    expect(prompts).toHaveLength(1);
    answer = async () => yes;
    await vault.unlock(client, { timeout: '1h' });
    expect((await list('1h')).output).toBe('items');
    expect(prompts).toHaveLength(2);
  });

  it('asks again a while after a refusal', async () => {
    answer = async () => no;
    await list('1h');
    now += 61_000;
    answer = async () => yes;
    expect((await list('1h')).output).toBe('items');
  });

  it('is repeated when another program ended the session', async () => {
    await list('1h');
    sessions++;
    const answers = await Promise.all([list('1h'), list('1h')]);
    expect(answers.map((a) => a.output)).toEqual(['items', 'items']);
    expect(prompts).toHaveLength(2);
  });

  it('does not outlive a lock during the prompt', async () => {
    let unlock = () => {};
    answer = () =>
      new Promise((resolve) => {
        unlock = () => resolve(yes);
      });
    const waiting = list('1h');
    await new Promise(setImmediate);
    await vault.lock('test');
    unlock();
    expect((await waiting).errorOutput).toMatch(/locked again/);
    expect(vault.isUnlocked).toBe(false);
    expect(session).toBeNull();
  });

  it('says which settings are wrong', async () => {
    await expect(list('soon')).rejects.toThrow(/BW_VAULT_TIMEOUT/);
    expect(prompts).toHaveLength(0);
  });
});

describe('locking', () => {
  it('follows after the time without use', async () => {
    await list('1m');
    await pass(50);
    await list('1m');
    expect(vault.state()).toEqual({
      unlocked: true,
      timeout: '1m',
      locksInMs: 60_000,
    });
    await pass(59);
    expect(vault.isUnlocked).toBe(true);
    await pass(1);
    expect(vault.isUnlocked).toBe(false);
    expect(session).toBeNull();
    expect(calls.at(-1)).toBe('lock');
  });

  it('is not put off by asking for the status', async () => {
    await list('1m');
    for (let i = 0; i < 6; i++) {
      await pass(10);
      await vault.exec(client, 'status', [], { timeout: '1m' });
    }
    expect(vault.isUnlocked).toBe(false);
  });

  it('waits for what is still running', async () => {
    during = () => pass(120);
    expect((await list('1m')).output).toBe('items');
    during = null;
    expect(vault.isUnlocked).toBe(true);
    await pass(60);
    expect(vault.isUnlocked).toBe(false);
  });

  it('is not missed when a request comes before the next check', async () => {
    await list('10m');
    now += 11 * 60_000;
    await list('10m');
    expect(prompts).toHaveLength(2);
    // A longer time in a new request does not save what had to be locked.
    now += 11 * 60_000;
    await list('never');
    expect(prompts).toHaveLength(3);
  });

  it('never happens with "never"', async () => {
    await list('never');
    screenLocked = true;
    idleMs = 1e9;
    now += 1e9;
    await pass(20);
    expect(vault.isUnlocked).toBe(true);
    expect(vault.state().locksInMs).toBeNull();
  });

  it('follows the events of the system it was told to', async () => {
    await list('on-lock');
    await pass(10);
    expect(vault.isUnlocked).toBe(true);
    screenLocked = true;
    await pass(5);
    expect(vault.isUnlocked).toBe(false);

    await list('on-idle');
    await pass(5);
    expect(vault.isUnlocked).toBe(true);
    idleMs = 5 * 60_000;
    await pass(5);
    expect(vault.isUnlocked).toBe(false);

    await list('on-sleep');
    now += 60_000;
    await vault.tick();
    expect(vault.isUnlocked).toBe(false);
  });

  it('happens at the end of the tool calls with "immediately"', async () => {
    await list('immediately');
    await list('immediately', other);
    expect(prompts).toHaveLength(1);
    vault.release(client);
    expect(vault.isUnlocked).toBe(true);
    vault.release(other);
    expect(vault.isUnlocked).toBe(false);
    vault.release(other);
    await new Promise(setImmediate);
    expect(calls.filter((call) => call === 'lock')).toHaveLength(1);
  });
});
