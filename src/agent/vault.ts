/**
 * The vault as the agent holds it: unlocked at most once for all clients, and
 * locked again as its policy says.
 */

import type { CliResponse } from '../utils/types.js';
import type { UnlockResult } from '../utils/unlock.js';
import {
  DEFAULT_TIMEOUT,
  parseLockPolicy,
  SYSTEM_IDLE_MS,
  type LockPolicy,
} from './policy.js';
import type { SystemState } from './system.js';

export type UnlockMethod = 'auto' | 'biometric' | 'password';

/** Settings of a client. Those of the latest request count. */
export interface Settings {
  timeout?: string | undefined;
  method?: UnlockMethod | undefined;
}

export interface VaultState {
  unlocked: boolean;
  timeout: string;
  /** Milliseconds until the vault locks if it is not used. */
  locksInMs: number | null;
}

export interface VaultParts {
  /** Runs `bw` with the session of this process, if there is one. */
  run(command: string, parameters: readonly string[]): Promise<CliResponse>;
  /** Asks the user, and leaves the session in this process. */
  unlock(method: UnlockMethod): Promise<UnlockResult>;
  /** Drops the session of this process. */
  forget(): void;
  system: SystemState;
  now(): number;
  log(message: string): void;
}

/**
 * These work without an unlocked vault: they never ask the user, and do not
 * keep the vault open.
 */
const NEED_NO_UNLOCK: ReadonlySet<string> = new Set([
  'status',
  'generate',
  'sync',
]);

/** After the user said no, other requests do not ask again for this long. */
const REFUSED_MS = 60_000;

/** `tick` runs every second. A gap of this size means the machine slept. */
export const TICK_MS = 1000;
const SLEEP_GAP_MS = 15_000;
/** The screen lock and idle time are looked at every so many ticks. */
const SYSTEM_TICKS = 5;

export class Vault {
  private unlocked = false;
  /** Changes with every lock and unlock. */
  private generation = 0;
  private timeout = DEFAULT_TIMEOUT;
  private policy: LockPolicy = parseLockPolicy(undefined);
  private running = 0;
  private lastUsed = 0;
  private lastTick = 0;
  private ticks = 0;
  private refusedUntil = 0;
  private unlocking: Promise<UnlockResult> | null = null;
  private locking: Promise<unknown> = Promise.resolve();
  /** Clients in the middle of a tool call. */
  private readonly holders = new Set<object>();

  constructor(private readonly parts: VaultParts) {}

  get isUnlocked(): boolean {
    return this.unlocked;
  }

  /** Whether nothing is going on and nothing would be lost. */
  get isIdle(): boolean {
    return !this.unlocked && !this.unlocking && this.running === 0;
  }

  async exec(
    client: object,
    command: string,
    parameters: readonly string[],
    settings: Settings,
  ): Promise<CliResponse> {
    this.adopt(client, settings);
    if (NEED_NO_UNLOCK.has(command)) return this.parts.run(command, parameters);
    this.lastUsed = this.parts.now();

    for (let attempt = 0; ; attempt++) {
      if (!this.unlocked) {
        const result = await this.open(settings, false);
        if (!result.success) return { errorOutput: result.error };
      }
      const generation = this.generation;
      const response = await this.run(command, parameters);
      const ended =
        response.exitCode !== 0 &&
        /vault is locked/i.test(response.errorOutput ?? '');
      if (!ended || attempt > 0) return response;
      // Another program locked or unlocked the CLI, which ends the session.
      if (generation === this.generation) this.drop('ended elsewhere');
    }
  }

  async unlock(client: object, settings: Settings): Promise<UnlockResult> {
    this.adopt(client, settings);
    if (this.unlocked) {
      this.lastUsed = this.parts.now();
      return { success: true, message: 'Vault is already unlocked.' };
    }
    return this.open(settings, true);
  }

  /** Lock now, whatever is still running. */
  lock(reason: string): Promise<CliResponse> {
    this.drop(reason);
    const locked = this.locking.then(() => this.parts.run('lock', []));
    this.locking = locked.catch(() => {});
    return locked;
  }

  /** The tool call of a client has ended, or the client is gone. */
  release(client: object): void {
    this.holders.delete(client);
    this.lockIfImmediate();
  }

  state(): VaultState {
    this.expire();
    const { afterMs } = this.policy;
    return {
      unlocked: this.unlocked,
      timeout: this.timeout,
      locksInMs:
        this.unlocked && afterMs !== null
          ? Math.max(0, this.lastUsed + afterMs - this.parts.now())
          : null,
    };
  }

  /** Called every `TICK_MS` while the vault is unlocked. */
  async tick(): Promise<void> {
    this.expire();
    if (!this.unlocked || ++this.ticks % SYSTEM_TICKS !== 0) return;
    const { onScreenLock, onIdle } = this.policy;
    const generation = this.generation;
    const { system } = this.parts;
    const reason =
      onScreenLock && (await system.screenLocked())
        ? 'the screen is locked'
        : onIdle && ((await system.idleMs()) ?? 0) >= SYSTEM_IDLE_MS
          ? 'the system is idle'
          : null;
    // It may have been locked and unlocked again meanwhile.
    if (reason && generation === this.generation) this.autoLock(reason);
  }

  private adopt(client: object, settings: Settings): void {
    const policy = parseLockPolicy(settings.timeout);
    // By the settings the vault was left with, it may be time to lock.
    this.expire();
    this.policy = policy;
    this.timeout = settings.timeout?.trim() || DEFAULT_TIMEOUT;
    this.holders.add(client);
  }

  private expire(): void {
    const now = this.parts.now();
    const slept = this.lastTick > 0 && now - this.lastTick > SLEEP_GAP_MS;
    this.lastTick = now;
    if (!this.unlocked) return;
    const { afterMs, onSleep } = this.policy;
    if (onSleep && slept) {
      this.autoLock('the system slept');
    } else if (
      afterMs !== null &&
      this.running === 0 &&
      now - this.lastUsed >= afterMs
    ) {
      this.autoLock('it was not used');
    }
  }

  private lockIfImmediate(): void {
    const { immediately } = this.policy;
    if (immediately && this.unlocked && !this.holders.size && !this.running) {
      this.autoLock('the tool call ended');
    }
  }

  private autoLock(reason: string): void {
    this.lock(reason).then(
      ({ exitCode, errorOutput }) => {
        if (exitCode !== 0) this.parts.log(`bw lock: ${errorOutput}`);
      },
      (error) => this.parts.log(`bw lock: ${error}`),
    );
  }

  private drop(reason: string): void {
    if (this.unlocked) this.parts.log(`locked: ${reason}`);
    this.unlocked = false;
    this.generation++;
    this.parts.forget();
  }

  /** One prompt for everyone who waits. */
  private open(settings: Settings, asked: boolean): Promise<UnlockResult> {
    if (this.unlocking) return this.unlocking;
    if (!asked && this.parts.now() < this.refusedUntil) {
      return Promise.resolve({
        success: false,
        error:
          'The vault is locked, and unlocking it was just refused. Ask the user before using the unlock tool.',
      });
    }
    this.unlocking = this.ask(settings.method ?? 'auto').finally(() => {
      this.unlocking = null;
    });
    return this.unlocking;
  }

  private async ask(method: UnlockMethod): Promise<UnlockResult> {
    await this.locking;
    const generation = this.generation;
    const result = await this.parts.unlock(method);
    const now = this.parts.now();
    if (!result.success) {
      this.parts.forget();
      this.refusedUntil = now + REFUSED_MS;
      return result;
    }
    if (generation !== this.generation) {
      // Someone locked the vault while the prompt was open.
      await this.lock('locked during the prompt');
      return { success: false, error: 'The vault was locked again.' };
    }
    this.refusedUntil = 0;
    this.unlocked = true;
    this.generation++;
    this.lastUsed = this.lastTick = now;
    this.ticks = 0;
    this.parts.log('unlocked');
    return result;
  }

  private async run(
    command: string,
    parameters: readonly string[],
  ): Promise<CliResponse> {
    this.running++;
    try {
      return await this.parts.run(command, parameters);
    } finally {
      this.running--;
      this.lastUsed = this.parts.now();
      this.lockIfImmediate();
    }
  }
}
