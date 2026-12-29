/**
 * The MCP server's side of the agent: starts it if there is none, and asks it
 * to run `bw`. The key of the vault never gets here.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { buildBwChildEnv } from '../utils/bw-env.js';
import type { CliResponse } from '../utils/types.js';
import type { UnlockResult } from '../utils/unlock.js';
import {
  agentDirectory,
  agentSocket,
  PROTOCOL,
  preparePrivateDirectory,
  receive,
  send,
  type Reply,
} from './channel.js';
import { parseLockPolicy } from './policy.js';
import type { Settings, UnlockMethod, VaultState } from './vault.js';

const START_TIMEOUT_MS = 20_000;
const RESTART_MS = 5000;
const POLL_MS = 50;
const MAX_LOG_BYTES = 256 * 1024;

const METHODS: readonly string[] = ['auto', 'biometric', 'password'];

/** Windows has no private sockets in Node, so the server unlocks by itself. */
export function usesAgent(): boolean {
  return (
    process.env['BW_AGENT']?.toLowerCase() !== 'off' &&
    process.platform !== 'win32'
  );
}

/** Throws if one of the settings is not understood. */
export function agentSettings(): Settings {
  const timeout = process.env['BW_VAULT_TIMEOUT'];
  parseLockPolicy(timeout);
  const method = process.env['BW_UNLOCK_METHOD']?.toLowerCase() || 'auto';
  if (!METHODS.includes(method)) {
    throw new Error(`BW_UNLOCK_METHOD must be one of ${METHODS.join(', ')}`);
  }
  return { timeout, method: method as UnlockMethod };
}

/** What the agent needs besides the environment of `bw`. */
function agentEnvironment(): NodeJS.ProcessEnv {
  const extra: NodeJS.ProcessEnv = {};
  for (const name of [
    'BW_CLI_PATH',
    'BW_AGENT_DIRECTORY',
    'USER',
    'LOGNAME',
    'LANG',
    'TMPDIR',
    // To show the password prompt on Linux, and to find the app and session.
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XAUTHORITY',
    'DBUS_SESSION_BUS_ADDRESS',
    'XDG_RUNTIME_DIR',
    'XDG_CACHE_HOME',
    'XDG_CONFIG_HOME',
    'XDG_SESSION_ID',
  ]) {
    extra[name] = process.env[name];
  }
  return buildBwChildEnv(extra);
}

function startAgent(): void {
  const directory = agentDirectory();
  preparePrivateDirectory(directory);
  const file = path.join(directory, 'agent.log');
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  const log = fs.openSync(file, size > MAX_LOG_BYTES ? 'w' : 'a', 0o600);
  try {
    // In a process group of its own: whoever ends this server ends its group.
    const child = spawn(
      process.execPath,
      [fs.realpathSync(process.argv[1]!), 'agent'],
      {
        cwd: '/',
        detached: true,
        env: agentEnvironment(),
        stdio: ['ignore', 'ignore', log],
      },
    );
    child.on('error', () => {});
    child.unref();
  } finally {
    fs.closeSync(log);
  }
}

class Connection {
  private nextId = 1;
  private readonly waiting = new Map<
    number,
    { resolve(result: unknown): void; reject(error: Error): void }
  >();
  closed = false;

  constructor(private readonly socket: net.Socket) {
    socket.unref();
    receive(socket, (reply: Reply) => {
      const call = this.waiting.get(reply.id);
      if (!call) return;
      this.settle(reply.id);
      if (reply.error !== undefined) call.reject(new Error(reply.error));
      else call.resolve(reply.result);
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      this.closed = true;
      for (const [id, call] of [...this.waiting]) {
        this.settle(id);
        call.reject(
          new Error(
            'The Bitwarden agent ended during the request. Check whether it took effect before repeating it.',
          ),
        );
      }
    });
  }

  static open(): Promise<Connection | null> {
    return new Promise((resolve) => {
      const socket = net.createConnection(agentSocket());
      socket.once('connect', () => {
        socket.removeAllListeners('error');
        resolve(new Connection(socket));
      });
      socket.once('error', () => resolve(null));
    });
  }

  call<T>(method: string, params?: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.closed) {
        reject(new Error('The Bitwarden agent is gone'));
        return;
      }
      const id = this.nextId++;
      this.waiting.set(id, {
        resolve: resolve as (result: unknown) => void,
        reject,
      });
      // The process stays while an answer is due, and only then.
      this.socket.ref();
      send(this.socket, { id, method, params });
    });
  }

  close(): void {
    this.socket.destroy();
  }

  private settle(id: number): void {
    this.waiting.delete(id);
    if (!this.waiting.size) this.socket.unref();
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let connection: Promise<Connection> | null = null;

/** An agent that speaks this version's protocol, started if need be. */
async function connect(): Promise<Connection> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  let startedAt = 0;
  while (Date.now() < deadline) {
    const candidate = await Connection.open();
    if (!candidate) {
      // Another one is harmless: only one of them stays.
      if (Date.now() - startedAt > RESTART_MS) {
        startAgent();
        startedAt = Date.now();
      }
      await pause(POLL_MS);
      continue;
    }
    // It may have been the loser of two that started together.
    const hello = await candidate
      .call<{ protocol: number }>('hello')
      .catch(() => null);
    if (!hello) {
      await pause(POLL_MS);
      continue;
    }
    if (hello.protocol === PROTOCOL) return candidate;
    if (hello.protocol > PROTOCOL) {
      candidate.close();
      throw new Error(
        'The running Bitwarden agent is of a newer version. Restart this MCP server.',
      );
    }
    await candidate.call('stop').catch(() => {});
    candidate.close();
    startedAt = 0;
    await pause(POLL_MS);
  }
  throw new Error(
    `The Bitwarden agent did not start; see ${path.join(agentDirectory(), 'agent.log')}`,
  );
}

async function agent(): Promise<Connection> {
  const known = connection;
  const current = await known?.catch(() => null);
  if (current && !current.closed) return current;
  // Others may have begun to connect meanwhile.
  if (connection === known) connection = connect();
  return connection!;
}

const failure = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export async function agentExec(
  command: string,
  parameters: readonly string[],
): Promise<CliResponse> {
  try {
    return await (
      await agent()
    ).call('exec', { command, parameters, settings: agentSettings() });
  } catch (error) {
    return { errorOutput: failure(error) };
  }
}

export async function agentUnlock(): Promise<UnlockResult> {
  try {
    return await (await agent()).call('unlock', agentSettings());
  } catch (error) {
    return { success: false, error: failure(error) };
  }
}

export async function agentLock(): Promise<CliResponse> {
  try {
    return await (await agent()).call('lock');
  } catch (error) {
    return { errorOutput: failure(error) };
  }
}

export async function agentState(): Promise<VaultState> {
  return (await agent()).call('state');
}

/** A tool call has ended: with "immediately", the vault can lock. */
export async function agentRelease(): Promise<void> {
  const current = await connection?.catch(() => null);
  if (current && !current.closed) await current.call('release').catch(() => {});
}
