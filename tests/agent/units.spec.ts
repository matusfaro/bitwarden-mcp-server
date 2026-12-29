import { afterEach, describe, expect, it } from '@jest/globals';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import {
  agentSocket,
  preparePrivateDirectory,
} from '../../src/agent/channel.js';
import { agentSettings } from '../../src/agent/client.js';
import { activeUserId, startSession } from '../../src/agent/cli-data.js';
import { unlockWithDesktop } from '../../src/agent/desktop.js';
import { parseLockPolicy } from '../../src/agent/policy.js';
import {
  parseLoginctl,
  parseMacIdleMs,
  parseMacScreenLocked,
} from '../../src/agent/system.js';
import { FakeDesktop, type DesktopBehaviour } from './fake-desktop.js';

const scratch: string[] = [];
const environment = { ...process.env };
function directory(): string {
  const created = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'bwa-'));
  scratch.push(created);
  return created;
}
afterEach(() => {
  process.env = { ...environment };
  for (const item of scratch.splice(0)) {
    fs.rmSync(item, { recursive: true, force: true });
  }
});

describe('BW_VAULT_TIMEOUT', () => {
  const none = {
    immediately: false,
    afterMs: null,
    onScreenLock: false,
    onSleep: false,
    onIdle: false,
  };
  it('understands times, events and their combinations', () => {
    expect(parseLockPolicy(undefined)).toEqual({
      ...none,
      afterMs: 15 * 60_000,
      onScreenLock: true,
      onSleep: true,
    });
    expect(parseLockPolicy(' ')).toEqual(parseLockPolicy(undefined));
    expect(parseLockPolicy('never')).toEqual(none);
    expect(parseLockPolicy('Immediately')).toEqual({
      ...none,
      immediately: true,
    });
    for (const [text, ms] of [
      ['30', 1_800_000],
      ['90s', 90_000],
      ['0.5m', 30_000],
      ['4h', 14_400_000],
      ['30d', 2_592_000_000],
    ] as const) {
      expect(parseLockPolicy(text)).toEqual({ ...none, afterMs: ms });
    }
    expect(parseLockPolicy('1h, on-idle')).toEqual({
      ...none,
      afterMs: 3_600_000,
      onIdle: true,
    });
  });
  it('refuses what is not clear', () => {
    for (const text of [
      'soon',
      '15m,never',
      'immediately,on-lock',
      '5m,10m',
      '0',
      '-5',
      '15m,',
    ]) {
      expect(() => parseLockPolicy(text)).toThrow(/BW_VAULT_TIMEOUT/);
    }
    process.env['BW_VAULT_TIMEOUT'] = 'soon';
    expect(() => agentSettings()).toThrow(/"soon" is not known/);
    delete process.env['BW_VAULT_TIMEOUT'];
    process.env['BW_UNLOCK_METHOD'] = 'magic';
    expect(() => agentSettings()).toThrow(/BW_UNLOCK_METHOD/);
  });
});

describe('the state of the system', () => {
  it('is read from macOS', () => {
    const flag = (name: string, value: boolean) =>
      `<key>${name}</key>\n\t<${value}/>`;
    expect(parseMacScreenLocked(flag('IOConsoleLocked', false))).toBe(false);
    expect(parseMacScreenLocked(flag('IOConsoleLocked', true))).toBe(true);
    expect(
      parseMacScreenLocked(
        flag('IOConsoleLocked', false) + flag('CGSSessionScreenIsLocked', true),
      ),
    ).toBe(true);
    expect(parseMacScreenLocked('<plist/>')).toBeNull();
    expect(parseMacIdleMs('  "HIDIdleTime" = 253021388583\n')).toBeCloseTo(
      253_021,
      0,
    );
    expect(parseMacIdleMs('')).toBeNull();
  });
  it('is read from loginctl', () => {
    const text = 'LockedHint=yes\nIdleHint=yes\nIdleSinceHint=1000000000\n';
    expect(parseLoginctl(text, 1_300_000)).toEqual({
      locked: true,
      idleMs: 300_000,
    });
    expect(parseLoginctl('LockedHint=no\nIdleHint=no\n', 5)).toEqual({
      locked: false,
      idleMs: 0,
    });
    expect(parseLoginctl('', 5)).toEqual({ locked: null, idleMs: null });
  });
});

describe('the place of the socket', () => {
  it('is private, and differs by login', () => {
    const home = directory();
    process.env['BW_AGENT_DIRECTORY'] = path.join(home, 'agent');
    process.env['BITWARDENCLI_APPDATA_DIR'] = '/a';
    const first = agentSocket();
    process.env['BITWARDENCLI_APPDATA_DIR'] = '/b';
    expect(agentSocket()).not.toBe(first);

    fs.mkdirSync(path.dirname(first), { mode: 0o755 });
    preparePrivateDirectory(path.dirname(first));
    expect(fs.statSync(path.dirname(first)).mode & 0o777).toBe(0o700);

    const link = path.join(home, 'link');
    fs.symlinkSync(path.dirname(first), link);
    expect(() => preparePrivateDirectory(link)).toThrow(/not a directory/);
    process.env['BW_AGENT_DIRECTORY'] = `/tmp/${'x'.repeat(100)}`;
    expect(() => agentSocket()).toThrow(/too long/);
  });
});

describe('the data file of the CLI', () => {
  it('gets the key without losing anything else', () => {
    const home = directory();
    process.env['BITWARDENCLI_APPDATA_DIR'] = home;
    expect(activeUserId()).toBeNull();
    const file = path.join(home, 'data.json');
    fs.writeFileSync(
      file,
      JSON.stringify({ global_account_activeAccountId: 'u1', other: [1] }),
    );
    expect(activeUserId()).toBe('u1');
    const session = startSession('u1', Buffer.from('the user key'));
    expect(Buffer.from(session, 'base64')).toHaveLength(64);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(data.other).toEqual([1]);
    expect(JSON.stringify(data)).not.toContain(
      Buffer.from('the user key').toString('base64'),
    );
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(home)).toEqual(['data.json']);
  });
});

describe('unlocking through the app', () => {
  async function unlock(behaviour: DesktopBehaviour) {
    const desktop = await new FakeDesktop(
      path.join(directory(), 's.bw'),
      behaviour,
    ).start();
    try {
      const answer = await unlockWithDesktop('u1', [
        '/nowhere/s.bw',
        desktop.socketPath,
      ]);
      return { answer, desktop };
    } finally {
      await desktop.stop();
    }
  }
  it('gets the user key', async () => {
    const { answer, desktop } = await unlock({});
    expect(answer).toEqual({
      result: 'unlocked',
      userKey: Buffer.from('the user key'),
    });
    expect(desktop.first).toEqual([{ clientType: 'cli' }]);
    expect(desktop.asked).toEqual([
      'getBiometricsStatusForUser u1',
      'unlockWithBiometricsForUser u1',
    ]);
  });
  it('tells a refusal from what does not work', async () => {
    expect((await unlock({ accept: false })).answer).toEqual({
      result: 'refused',
    });
    const reason = async (behaviour: DesktopBehaviour) => {
      const { answer, desktop } = await unlock(behaviour);
      // Never prompts if it cannot work.
      expect(desktop.asked).not.toContain('unlockWithBiometricsForUser u1');
      return answer;
    };
    for (const [behaviour, text] of [
      [{ status: 1 }, /unlocked with the master password first/],
      [{ status: 42 }, /not available/],
      [{ instead: 'wrongUserId' }, /account/],
      [{ instead: 'verifyDesktopIPCFingerprint' }, /fingerprint/],
      [{ forge: true }, /unreadable/],
    ] as const) {
      expect(await reason(behaviour)).toEqual({
        result: 'unavailable',
        reason: expect.stringMatching(text),
      });
    }
    expect(await unlockWithDesktop('u1', ['/nowhere/s.bw'])).toEqual({
      result: 'unavailable',
      reason: expect.stringMatching(/not running/),
    });
  });
  it('notices that the app went away', async () => {
    const socketPath = path.join(directory(), 's.bw');
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const answer = await unlockWithDesktop('u1', [socketPath]);
    server.close();
    expect(answer).toMatchObject({ result: 'unavailable' });
  });
});

it('keeps its directory out of the way', () => {
  delete process.env['BW_AGENT_DIRECTORY'];
  expect(agentSocket()).toContain(path.join(os.homedir(), '.bitwarden-mcp'));
});
