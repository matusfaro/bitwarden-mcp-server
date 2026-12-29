/**
 * When the vault locks, as set in `BW_VAULT_TIMEOUT`. The choices follow the
 * "Vault timeout" setting of the Bitwarden apps, but can be combined.
 */

/** Without input for this long, the system counts as idle, as in the apps. */
export const SYSTEM_IDLE_MS = 5 * 60_000;

export const DEFAULT_TIMEOUT = '15m,on-lock,on-sleep';

export interface LockPolicy {
  /** Lock as soon as the tool call that needed the vault has ended. */
  immediately: boolean;
  /** Lock when the vault was not used for this long. */
  afterMs: number | null;
  onScreenLock: boolean;
  onSleep: boolean;
  onIdle: boolean;
}

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

const HELP =
  'Use "never", "immediately", or a combination of a time ("15" minutes, "90s", "4h", "1d"), "on-lock", "on-sleep" and "on-idle", separated by commas.';

export function parseLockPolicy(text: string | undefined): LockPolicy {
  const value = text?.trim() || DEFAULT_TIMEOUT;
  const policy: LockPolicy = {
    immediately: false,
    afterMs: null,
    onScreenLock: false,
    onSleep: false,
    onIdle: false,
  };
  const words = value
    .toLowerCase()
    .split(',')
    .map((word) => word.trim());
  const invalid = (problem: string) =>
    new Error(`BW_VAULT_TIMEOUT "${value}": ${problem}. ${HELP}`);

  for (const word of words) {
    const time = /^(\d+(?:\.\d+)?)\s*([smhd]?)$/.exec(word);
    if (time) {
      if (policy.afterMs !== null) throw invalid('more than one time');
      const ms = Number(time[1]) * UNIT_MS[time[2] || 'm']!;
      if (ms <= 0) throw invalid('the time must be more than 0');
      policy.afterMs = ms;
      continue;
    }
    switch (word) {
      case 'immediately':
        policy.immediately = true;
        break;
      case 'on-lock':
        policy.onScreenLock = true;
        break;
      case 'on-sleep':
        policy.onSleep = true;
        break;
      case 'on-idle':
        policy.onIdle = true;
        break;
      case 'never':
        break;
      default:
        throw invalid(`"${word}" is not known`);
    }
  }
  if (
    words.length > 1 &&
    (words.includes('never') || words.includes('immediately'))
  ) {
    throw invalid('"never" and "immediately" stand alone');
  }
  return policy;
}
