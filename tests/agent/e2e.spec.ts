/**
 * Real servers and a real agent, from dist/ (run `npm run build` first), with
 * stand-ins for `bw`, the password prompt and the desktop app.
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { FakeDesktop } from './fake-desktop.js';

const SERVER = path.resolve('dist/index.js');
const FAKES = path.resolve('tests/agent/fakes');
const supported = process.platform !== 'win32';

let home: string;
let clients: Client[];
let children: ChildProcess[];

const file = (name: string) => path.join(home, name);
const lines = (name: string) =>
  fs.existsSync(file(name))
    ? fs.readFileSync(file(name), 'utf8').trim().split('\n')
    : [];
const prompts = () => lines('prompts.log').length;
const agents = () =>
  lines('agent/agent.log').flatMap((line) =>
    line.includes('started, pid') ? [Number(line.split('pid ')[1])] : [],
  );
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(what: string, holds: () => boolean) {
  for (const end = Date.now() + 15_000; !holds();) {
    if (Date.now() > end) throw new Error(`Never: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function environment(extra: Record<string, string> = {}) {
  return {
    PATH: `${file('bin')}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: home,
    DISPLAY: ':0',
    BITWARDENCLI_APPDATA_DIR: home,
    BW_AGENT_DIRECTORY: file('agent'),
    BW_VAULT_TIMEOUT: '1h',
    ...extra,
  };
}

async function server(extra?: Record<string, string>): Promise<Client> {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: environment(extra),
      stderr: 'ignore',
    }),
  );
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const [content] = result.content as { text: string }[];
  return { isError: result.isError === true, text: content!.text };
}
const list = (client: Client) => call(client, 'list', { type: 'items' });

function login(user: string | null = 'u1') {
  fs.writeFileSync(
    file('data.json'),
    JSON.stringify({ global_account_activeAccountId: user }),
  );
}

beforeEach(() => {
  // Short: the path of a socket has to fit into 103 bytes.
  home = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'bwe-'));
  clients = [];
  children = [];
  fs.mkdirSync(file('bin'));
  fs.symlinkSync(path.join(FAKES, 'bw'), file('bin/bw'));
  for (const name of ['osascript', 'zenity']) {
    fs.symlinkSync(path.join(FAKES, 'prompt'), file(`bin/${name}`));
  }
  fs.writeFileSync(file('answer'), 'correct\n');
  login();
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  for (const child of children) child.kill('SIGKILL');
  for (const pid of agents()) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
  fs.rmSync(home, { recursive: true, force: true });
});

(supported ? describe : describe.skip)('servers that share an agent', () => {
  it('ask once, whichever comes first', async () => {
    const servers = await Promise.all([1, 2, 3, 4, 5].map(() => server()));
    const answers = await Promise.all(servers.map(list));
    for (const answer of answers) {
      expect(answer.isError).toBe(false);
      expect(answer.text).toContain('an item');
    }
    expect(prompts()).toBe(1);

    // A server that comes later finds the vault open.
    await Promise.all(clients.splice(0).map((client) => client.close()));
    expect((await list(await server())).text).toContain('an item');
    expect(prompts()).toBe(1);
    await until('one agent is left', () => {
      return agents().filter(isAlive).length === 1;
    });
  }, 60_000);

  it('lock for each other', async () => {
    const [first, second] = [await server(), await server()];
    await list(first);
    const status = JSON.parse((await call(second, 'status')).text);
    expect(status).toMatchObject({ status: 'unlocked', vaultTimeout: '1h' });
    expect(status.locksInSeconds).toBeGreaterThan(3500);

    expect((await call(second, 'lock')).text).toContain('locked');
    expect(JSON.parse((await call(first, 'status')).text)).toMatchObject({
      status: 'locked',
      locksInSeconds: null,
    });
    expect(prompts()).toBe(1);
    await list(first);
    expect(prompts()).toBe(2);
  }, 60_000);

  it('keep the vault open when one of them is killed with its group', async () => {
    const child = spawn(process.execPath, [SERVER], {
      env: environment(),
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    children.push(child);
    const send = (message: object) =>
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    let output = '';
    child.stdout!.on('data', (data) => (output += data));
    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    });
    send({ method: 'notifications/initialized' });
    send({
      id: 2,
      method: 'tools/call',
      params: { name: 'list', arguments: { type: 'items' } },
    });
    await until('the answer', () => output.includes('an item'));
    process.kill(-child.pid!, 'SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));

    expect((await list(await server())).text).toContain('an item');
    expect(prompts()).toBe(1);
  }, 60_000);

  it('end by themselves when their client does', async () => {
    const child = spawn(process.execPath, [SERVER, 'unlock'], {
      env: environment(),
      stdio: 'ignore',
    });
    children.push(child);
    const code = await new Promise((resolve) => child.once('exit', resolve));
    expect(code).toBe(0);

    const idle = spawn(process.execPath, [SERVER], {
      env: environment(),
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    children.push(idle);
    const ended = new Promise((resolve) => idle.once('exit', resolve));
    idle.stdin!.end();
    expect(await ended).toBe(0);
  }, 60_000);

  it('leave the key with the agent only', async () => {
    await list(await server());
    // Only the user may enter.
    expect(fs.statSync(file('agent')).mode & 0o777).toBe(0o700);
    const socket = fs
      .readdirSync(file('agent'))
      .find((name) => name.endsWith('.sock'))!;
    const answer = await new Promise<string>((resolve) => {
      const connection = net.createConnection(file(`agent/${socket}`));
      let text = '';
      connection.on('data', (data) => {
        text += data;
        if (text.split('\n').length > 2) connection.destroy();
      });
      connection.on('close', () => resolve(text));
      connection.write('{"id":1,"method":"state"}\n{"id":2,"method":"key"}\n');
    });
    expect(answer).toContain('"unlocked":true');
    expect(answer).toContain('Unknown request');
    const secret = Buffer.from('the user key').toString('base64');
    for (const text of [answer, ...lines('agent/agent.log')]) {
      expect(text).not.toContain(secret);
      expect(text).not.toMatch(/[A-Za-z0-9+/]{80}/);
    }
  }, 60_000);
});

(supported ? describe : describe.skip)('the agent', () => {
  it('locks after the time without use', async () => {
    const client = await server({ BW_VAULT_TIMEOUT: '1s' });
    await list(client);
    await until('locked', () => lines('calls.log').at(-1) === 'lock');
    await list(client);
    expect(prompts()).toBe(2);
  }, 60_000);

  it('locks after each tool with "immediately", not within one', async () => {
    const client = await server({ BW_VAULT_TIMEOUT: 'immediately' });
    // Reads the item, then changes it.
    await call(client, 'edit_folder', {
      id: '6f8b1c0a-0c67-4c4e-9f5e-1a2b3c4d5e6f',
      name: 'new',
    });
    expect(prompts()).toBe(1);
    await until('locked', () => lines('calls.log').includes('lock'));
    await list(client);
    expect(prompts()).toBe(2);
  }, 60_000);

  it('uses the app if it can, and the password if not', async () => {
    const socket =
      process.platform === 'darwin'
        ? 'Library/Group Containers/LTZ2PFU5D6.com.bitwarden.desktop/s.bw'
        : '.cache/com.bitwarden.desktop/s.bw';
    const desktop = await new FakeDesktop(file(socket)).start();
    try {
      const client = await server();
      expect((await list(client)).text).toContain('an item');
      expect(prompts()).toBe(0);
      expect(desktop.asked).toContain('unlockWithBiometricsForUser u1');

      desktop.behaviour.accept = false;
      await call(client, 'lock');
      expect(await list(client)).toEqual({
        isError: true,
        text: 'Unlocking was refused.',
      });
      expect(prompts()).toBe(0);
      expect((await list(client)).text).toMatch(/just refused/);

      desktop.behaviour.status = 2;
      expect((await call(client, 'unlock')).isError).toBe(false);
      expect(prompts()).toBe(1);

      const strict = await server({ BW_UNLOCK_METHOD: 'biometric' });
      await call(strict, 'lock');
      expect((await call(strict, 'unlock')).text).toMatch(
        /hardware is not available/,
      );
      expect(prompts()).toBe(1);
    } finally {
      await desktop.stop();
    }
  }, 60_000);

  it('says what is wrong', async () => {
    fs.writeFileSync(file('answer'), 'wrong\n');
    const client = await server();
    expect(await list(client)).toEqual({
      isError: true,
      text: 'Invalid master password.',
    });
    login(null);
    expect((await call(client, 'unlock')).text).toMatch(/bw login/);

    const { status, stderr } = spawnSync(process.execPath, [SERVER], {
      env: environment({ BW_VAULT_TIMEOUT: 'soon' }),
      encoding: 'utf8',
    });
    expect(status).toBe(1);
    expect(stderr).toMatch(/"soon" is not known/);
  }, 60_000);

  it('is started again after it died', async () => {
    const client = await server();
    await list(client);
    const [first] = agents();
    process.kill(first!, 'SIGKILL');
    await until('it is gone', () => !isAlive(first!));
    expect((await list(client)).text).toContain('an item');
    expect(prompts()).toBe(2);
  }, 60_000);

  it('locks when it is told to end', async () => {
    await list(await server());
    const [pid] = agents();
    process.kill(pid!, 'SIGTERM');
    await until('it is gone', () => !isAlive(pid!));
    expect(lines('calls.log').at(-1)).toBe('lock');
    expect(fs.readdirSync(file('agent'))).toEqual(['agent.log']);
  }, 60_000);

  it('can be used from a terminal', async () => {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [SERVER, ...args], {
        env: environment(),
        encoding: 'utf8',
      });
    expect(run('status').stdout).toBe(
      'Locked, timeout: 15m,on-lock,on-sleep\n',
    );
    expect(run('unlock').stdout).toBe('Vault unlocked successfully.\n');
    expect(run('status').stdout).toMatch(/^Unlocked, timeout: 1h, locks in/);
    expect(run('lock').stdout).toBe('Locked.\n');
    expect(run('dance')).toMatchObject({ status: 1 });
  }, 60_000);
});
