/**
 * How clients and the agent find and talk to each other: one line of JSON per
 * message, over a socket in a directory only this user can enter.
 */

import crypto from 'crypto';
import fs from 'fs';
import type net from 'net';
import os from 'os';
import path from 'path';
import { cliDataDirectory } from './cli-data.js';

/** Raised when an agent of an older version cannot serve newer clients. */
export const PROTOCOL = 1;

/** The limit of the system for the path of a socket. */
const MAX_SOCKET_PATH = 103;
const MAX_LINE_CHARS = 256 * 1024 * 1024;

export interface Request {
  id: number;
  method: string;
  params?: unknown;
}

export interface Reply {
  id: number;
  result?: unknown;
  error?: string;
}

export function agentDirectory(): string {
  return (
    process.env['BW_AGENT_DIRECTORY'] ||
    path.join(os.homedir(), '.bitwarden-mcp')
  );
}

/** Each login of the CLI has an agent of its own. */
export function agentSocket(): string {
  const login = crypto
    .createHash('sha256')
    .update(cliDataDirectory())
    .digest('hex')
    .slice(0, 12);
  const socket = path.join(agentDirectory(), `${login}.sock`);
  if (Buffer.byteLength(socket) > MAX_SOCKET_PATH) {
    throw new Error(
      `The path ${socket} is too long for a socket. Set BW_AGENT_DIRECTORY to a shorter one.`,
    );
  }
  return socket;
}

/**
 * Create the directory, or refuse one that others could get into: whoever can
 * reach the socket can read the vault.
 */
export function preparePrivateDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(directory);
  if (!info.isDirectory()) throw new Error(`${directory} is not a directory`);
  if (info.uid !== process.getuid?.()) {
    throw new Error(`${directory} belongs to another user`);
  }
  if (info.mode & 0o077) fs.chmodSync(directory, 0o700);
}

export function send(socket: net.Socket, message: Request | Reply): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
}

/** Calls `handle` for every message; closes the connection on garbage. */
export function receive(
  socket: net.Socket,
  handle: (message: never) => void,
): void {
  let parts: string[] = [];
  let length = 0;
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    const lines = chunk.split('\n');
    for (const [index, line] of lines.entries()) {
      parts.push(line);
      length += line.length;
      if (length > MAX_LINE_CHARS) {
        socket.destroy();
        return;
      }
      if (index === lines.length - 1) break;
      const text = parts.join('');
      parts = [];
      length = 0;
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        socket.destroy();
        return;
      }
      handle(message as never);
    }
  });
}
