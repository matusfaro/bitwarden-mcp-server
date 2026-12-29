/**
 * What the agent asks the system: whether the screen is locked and how long
 * there was no input. `null` where it cannot be told.
 */

import { execFile } from 'child_process';

export interface SystemState {
  screenLocked(): Promise<boolean | null>;
  idleMs(): Promise<number | null>;
}

function output(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: 5000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

/** From `ioreg -n Root -d1 -a`. */
export function parseMacScreenLocked(plist: string): boolean | null {
  const flags = [
    ...plist.matchAll(
      /<key>(?:IOConsoleLocked|CGSSessionScreenIsLocked)<\/key>\s*<(true|false)\/>/g,
    ),
  ];
  return flags.length ? flags.some((flag) => flag[1] === 'true') : null;
}

/** From `ioreg -c IOHIDSystem -d4 -r -k HIDIdleTime`; it counts nanoseconds. */
export function parseMacIdleMs(text: string): number | null {
  const times = [...text.matchAll(/"HIDIdleTime"\s*=\s*(\d+)/g)];
  return times.length
    ? Math.min(...times.map((time) => Number(time[1]) / 1e6))
    : null;
}

/** From `loginctl show-session`; `now` in milliseconds since 1970. */
export function parseLoginctl(
  text: string,
  now: number,
): { locked: boolean | null; idleMs: number | null } {
  const value = (name: string) =>
    new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1];
  const locked = value('LockedHint');
  const idle = value('IdleHint');
  const since = Number(value('IdleSinceHint') ?? 0) / 1000;
  return {
    locked: locked ? locked === 'yes' : null,
    idleMs:
      idle === 'yes' && since ? Math.max(0, now - since) : idle ? 0 : null,
  };
}

async function loginctl() {
  const text = await output('loginctl', [
    'show-session',
    process.env['XDG_SESSION_ID'] || 'auto',
    '-p',
    'LockedHint',
    '-p',
    'IdleHint',
    '-p',
    'IdleSinceHint',
  ]);
  return parseLoginctl(text ?? '', Date.now());
}

export const systemState: SystemState = {
  async screenLocked() {
    if (process.platform === 'linux') return (await loginctl()).locked;
    if (process.platform !== 'darwin') return null;
    const plist = await output('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a']);
    return plist === null ? null : parseMacScreenLocked(plist);
  },
  async idleMs() {
    if (process.platform === 'linux') return (await loginctl()).idleMs;
    if (process.platform !== 'darwin') return null;
    const text = await output('/usr/sbin/ioreg', [
      '-c',
      'IOHIDSystem',
      '-d4',
      '-r',
      '-k',
      'HIDIdleTime',
    ]);
    return text === null ? null : parseMacIdleMs(text);
  },
};
