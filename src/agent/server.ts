/**
 * Answers the clients of one login, and makes sure that there is only one
 * agent for it.
 */

import fs from 'fs';
import net from 'net';
import path from 'path';
import type { CliResponse } from '../utils/types.js';
import {
  agentSocket,
  PROTOCOL,
  preparePrivateDirectory,
  receive,
  send,
  type Request,
} from './channel.js';
import { TICK_MS, type Settings, type Vault } from './vault.js';

/** Without clients and with a locked vault, the agent ends after this. */
const LEAVE_AFTER_MS = 60_000;
/** Another agent that starts at the same moment gets this long to take over. */
const SETTLE_MS = 200;

export interface AgentServer {
  /** Resolves when the agent is no longer needed. */
  readonly ended: Promise<void>;
  /** Lock, and stop answering. */
  stop(): Promise<void>;
}

function answers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    const done = (alive: boolean) => {
      socket.destroy();
      resolve(alive);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(2000, () => done(true));
  });
}

/** Null if another agent already serves this login. */
export async function serve(
  vault: Vault,
  log: (message: string) => void,
  leaveAfterMs = LEAVE_AFTER_MS,
): Promise<AgentServer | null> {
  const socketPath = agentSocket();
  preparePrivateDirectory(path.dirname(socketPath));
  if (await answers(socketPath)) return null;

  const clients = new Set<net.Socket>();
  let leaveAt = Date.now() + leaveAfterMs;
  let end = () => {};
  const ended = new Promise<void>((resolve) => (end = resolve));

  // Listen first and take the name afterwards, in one step: a socket with that
  // name always answers, and of two agents the last one wins.
  const mine = `${socketPath}.${process.pid}`;
  fs.rmSync(mine, { force: true });
  let ready: Promise<boolean> = Promise.resolve(true);
  const server = net.createServer((socket) => {
    clients.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      clients.delete(socket);
      leaveAt = Date.now() + leaveAfterMs;
      vault.release(socket);
    });
    receive(socket, (request: Request) => {
      void ready.then(async (serves) => {
        if (!serves) {
          socket.destroy();
          return;
        }
        const { id, method, params } = request;
        try {
          const result = await answer(socket, method, params);
          send(socket, { id, result: result ?? null });
        } catch (error) {
          send(socket, {
            id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(mine, resolve);
  });
  fs.chmodSync(mine, 0o600);
  const inode = fs.statSync(mine).ino;
  const isMine = () => {
    try {
      return fs.statSync(socketPath).ino === inode;
    } catch {
      return false;
    }
  };
  fs.renameSync(mine, socketPath);

  let stopped = false;
  const close = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    server.close();
    for (const socket of clients) socket.destroy();
    if (isMine()) fs.rmSync(socketPath, { force: true });
    end();
  };
  const stop = async () => {
    if (vault.isUnlocked) await vault.lock('the agent ends');
    close();
  };

  let ticks = 0;
  const timer = setInterval(() => {
    void vault
      .tick()
      .catch((error) => log(`${error}`))
      .then(() => {
        if (stopped) return;
        if (++ticks % 5 === 0 && !isMine()) {
          // Nobody can find this agent any more.
          log('another agent took over');
          void stop();
        } else if (clients.size || !vault.isIdle) {
          leaveAt = Date.now() + leaveAfterMs;
        } else if (Date.now() >= leaveAt) {
          close();
        }
      });
  }, TICK_MS);

  ready = new Promise((resolve) =>
    setTimeout(() => {
      const serves = isMine();
      resolve(serves);
      if (!serves) close();
    }, SETTLE_MS),
  );

  async function answer(
    client: net.Socket,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    switch (method) {
      case 'hello':
        return { protocol: PROTOCOL, pid: process.pid };
      case 'exec': {
        const { command, parameters, settings } = params as {
          command: string;
          parameters: string[];
          settings: Settings;
        };
        return vault.exec(client, command, parameters, settings);
      }
      case 'unlock':
        return vault.unlock(client, params as Settings);
      case 'lock':
        return vault.lock('asked for') satisfies Promise<CliResponse>;
      case 'state':
        return vault.state();
      case 'release':
        vault.release(client);
        return null;
      case 'stop':
        // The answer goes out before the connection closes.
        setImmediate(() => void stop());
        return null;
      default:
        throw new Error(`Unknown request: ${method}`);
    }
  }

  return (await ready) ? { ended, stop } : null;
}
