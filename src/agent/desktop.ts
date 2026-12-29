/**
 * Unlocks through the Bitwarden desktop app, with Touch ID, Windows Hello or
 * the system's authentication on Linux. The app hands over the user key the
 * way it does to its browser extension.
 *
 * The protocol is adapted from bitwarden-cli-bio, (c) 2026 Jean Regisser, MIT
 * License.
 */

import crypto from 'crypto';
import net from 'net';
import os from 'os';
import path from 'path';

export type DesktopUnlock =
  | { result: 'unlocked'; userKey: Buffer }
  | { result: 'refused' }
  | { result: 'unavailable'; reason: string };

const REPLY_TIMEOUT_MS = 10_000;
const PROMPT_TIMEOUT_MS = 60_000;
/** Older messages are ignored, as the app does. */
const MESSAGE_AGE_MS = 10_000;
const MAX_MESSAGE_BYTES = 1024 * 1024;

const BIOMETRICS_STATUS: Record<number, string> = {
  1: 'the app has to be unlocked with the master password first',
  2: 'the biometric hardware is not available',
  3: 'biometrics are not set up',
  4: 'biometrics are not set up',
  5: 'biometrics are not supported on this system',
  7: 'unlocking with biometrics is off in the app',
  8: 'unlocking with biometrics is off in the app',
};

/** Where the app listens for its browser extension. */
export function desktopSockets(): string[] {
  const home = os.homedir();
  const app = 'com.bitwarden.desktop';
  switch (process.platform) {
    case 'darwin':
      return [
        path.join(home, `Library/Group Containers/LTZ2PFU5D6.${app}/s.bw`),
        path.join(home, `Library/Caches/${app}/s.bw`),
      ];
    case 'win32': {
      const hash = crypto.createHash('sha256').update(home).digest('base64url');
      return [`\\\\.\\pipe\\${hash}.s.bw`];
    }
    default:
      return [
        path.join(
          process.env['XDG_CACHE_HOME'] || path.join(home, '.cache'),
          app,
          's.bw',
        ),
        path.join(home, '.var/app', app, 'cache', app, 's.bw'),
      ];
  }
}

interface Reply {
  messageId?: number;
  timestamp?: number;
  response?: unknown;
  userKeyB64?: string;
}

interface Outer {
  command?: string;
  appId?: string;
  sharedSecret?: string;
  message?: { iv?: string; data?: string; mac?: string };
}

class Unavailable extends Error {}

/** One conversation with the app. */
class Conversation {
  private buffer = Buffer.alloc(0);
  private secret: Buffer | null = null;
  private messageId = 0;
  private readonly appId = `bitwarden-mcp-${crypto.randomUUID()}`;
  private readonly keys = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  private waiting: {
    id: number | null;
    resolve: (reply: Reply) => void;
    reject: (error: Error) => void;
  } | null = null;

  constructor(
    private readonly socket: net.Socket,
    private readonly userId: string,
  ) {
    socket.on('data', (data) => this.receive(data));
    socket.on('error', () => {});
    socket.on('close', () => this.fail('the app closed the connection'));
  }

  /** Agree on a key for everything that follows. */
  async open(): Promise<void> {
    // The app drops connections that do not say what they are.
    this.write({ clientType: 'cli' });
    const publicKey = this.keys.publicKey
      .export({ type: 'spki', format: 'der' })
      .toString('base64');
    const reply = this.reply(null, REPLY_TIMEOUT_MS);
    this.write({
      appId: this.appId,
      message: {
        command: 'setupEncryption',
        publicKey,
        userId: this.userId,
        messageId: this.messageId++,
        timestamp: Date.now(),
      },
    });
    await reply;
  }

  async ask(command: string, timeoutMs = REPLY_TIMEOUT_MS): Promise<Reply> {
    const messageId = this.messageId++;
    const secret = this.secret!;
    const text = JSON.stringify({
      command,
      userId: this.userId,
      messageId,
      timestamp: Date.now(),
    });
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(
      'aes-256-cbc',
      secret.subarray(0, 32),
      iv,
    );
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const [ivText, dataText, macText] = [iv, data, mac(secret, iv, data)].map(
      (part) => part.toString('base64'),
    );
    const reply = this.reply(messageId, timeoutMs);
    this.write({
      appId: this.appId,
      message: {
        encryptionType: 2,
        encryptedString: `2.${ivText}|${dataText}|${macText}`,
        iv: ivText,
        data: dataText,
        mac: macText,
      },
    });
    return reply;
  }

  private reply(id: number | null, timeoutMs: number): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail('the app did not answer'),
        timeoutMs,
      );
      const settle = () => {
        clearTimeout(timer);
        this.waiting = null;
      };
      this.waiting = {
        id,
        resolve: (reply) => {
          settle();
          resolve(reply);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      };
    });
  }

  private fail(reason: string): void {
    this.waiting?.reject(new Unavailable(reason));
  }

  /** Each message has its length in front, in 4 bytes. */
  private write(message: unknown): void {
    const text = Buffer.from(JSON.stringify(message));
    const length = Buffer.alloc(4);
    length.writeUInt32LE(text.length);
    this.socket.write(Buffer.concat([length, text]));
  }

  private receive(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data]);
    while (this.buffer.length >= 4) {
      const end = 4 + this.buffer.readUInt32LE(0);
      if (end > MAX_MESSAGE_BYTES) {
        this.socket.destroy();
        return;
      }
      if (this.buffer.length < end) return;
      const text = this.buffer.subarray(4, end).toString('utf8');
      this.buffer = this.buffer.subarray(end);
      try {
        this.handle(JSON.parse(text) as Outer);
      } catch {
        this.fail('the app sent something unreadable');
      }
    }
  }

  private handle(outer: Outer): void {
    // This one comes without an app id.
    if (outer.command === 'verifyDesktopIPCFingerprint') {
      this.fail(
        'the app wants a fingerprint compared, which only works with its browser extension',
      );
      return;
    }
    if (outer.appId !== this.appId) return;
    switch (outer.command) {
      case 'setupEncryption':
        if (!outer.sharedSecret || this.secret) return;
        this.secret = crypto.privateDecrypt(
          {
            key: this.keys.privateKey,
            oaepHash: 'sha1',
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
          },
          Buffer.from(outer.sharedSecret, 'base64'),
        );
        if (this.waiting?.id === null) this.waiting.resolve({});
        return;
      case 'wrongUserId':
        this.fail('the app is not signed in to the account of the CLI');
        return;
      case 'invalidateEncryption':
        this.fail('the app ended the conversation');
        return;
    }
    if (!outer.message || !this.secret) return;
    const reply = this.decrypt(outer.message);
    const age = Math.abs(Date.now() - (reply.timestamp ?? 0));
    if (age <= MESSAGE_AGE_MS && reply.messageId === this.waiting?.id) {
      this.waiting?.resolve(reply);
    }
  }

  private decrypt(message: NonNullable<Outer['message']>): Reply {
    const secret = this.secret!;
    const [iv, data, given] = [message.iv, message.data, message.mac].map(
      (part) => Buffer.from(part ?? '', 'base64'),
    ) as [Buffer, Buffer, Buffer];
    const expected = mac(secret, iv, data);
    if (
      given.length !== expected.length ||
      !crypto.timingSafeEqual(given, expected)
    ) {
      throw new Error('wrong MAC');
    }
    const decipher = crypto.createDecipheriv(
      'aes-256-cbc',
      secret.subarray(0, 32),
      iv,
    );
    return JSON.parse(
      Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'),
    ) as Reply;
  }
}

function mac(secret: Buffer, iv: Buffer, data: Buffer): Buffer {
  return crypto
    .createHmac('sha256', secret.subarray(32, 64))
    .update(iv)
    .update(data)
    .digest();
}

function connect(socketPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timeout'));
    }, 5000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export async function unlockWithDesktop(
  userId: string,
  sockets: readonly string[] = desktopSockets(),
): Promise<DesktopUnlock> {
  let socket: net.Socket | null = null;
  for (const candidate of sockets) {
    socket = await connect(candidate).catch(() => null);
    if (socket) break;
  }
  if (!socket) {
    return {
      result: 'unavailable',
      reason:
        'the Bitwarden app is not running, or "Allow browser integration" is off in its settings',
    };
  }
  try {
    const app = new Conversation(socket, userId);
    await app.open();
    const { response: status } = await app.ask('getBiometricsStatusForUser');
    if (status !== 0) {
      return {
        result: 'unavailable',
        reason:
          BIOMETRICS_STATUS[status as number] ?? 'biometrics are not available',
      };
    }
    const reply = await app.ask(
      'unlockWithBiometricsForUser',
      PROMPT_TIMEOUT_MS,
    );
    if (!reply.response || !reply.userKeyB64) return { result: 'refused' };
    return {
      result: 'unlocked',
      userKey: Buffer.from(reply.userKeyB64, 'base64'),
    };
  } catch (error) {
    if (error instanceof Unavailable) {
      return { result: 'unavailable', reason: error.message };
    }
    throw error;
  } finally {
    socket.destroy();
  }
}
