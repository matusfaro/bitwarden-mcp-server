import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';

export interface DesktopBehaviour {
  status?: number;
  accept?: boolean;
  /** Sent instead of agreeing on a key. */
  instead?: 'wrongUserId' | 'verifyDesktopIPCFingerprint';
  /** Break the MAC of every answer. */
  forge?: boolean;
  /** Age of the answers. */
  ageMs?: number;
}

/** The app's side of the conversation with its browser extension. */
export class FakeDesktop {
  readonly asked: string[] = [];
  readonly first: unknown[] = [];
  private readonly sockets = new Set<net.Socket>();
  private readonly server = net.createServer((socket) => this.talk(socket));

  constructor(
    readonly socketPath: string,
    readonly behaviour: DesktopBehaviour = {},
  ) {}

  async start(): Promise<this> {
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true });
    await new Promise<void>((resolve) =>
      this.server.listen(this.socketPath, resolve),
    );
    return this;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private talk(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    let secret: Buffer | null = null;
    let messages = 0;
    const write = (message: unknown) => {
      const text = Buffer.from(JSON.stringify(message));
      const length = Buffer.alloc(4);
      length.writeUInt32LE(text.length);
      // In two pieces: a message need not arrive at once.
      socket.write(Buffer.concat([length, text.subarray(0, 5)]));
      setTimeout(() => socket.write(text.subarray(5)), 5);
    };
    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 4) {
        const end = 4 + buffer.readUInt32LE(0);
        if (buffer.length < end) return;
        const message = JSON.parse(buffer.subarray(4, end).toString('utf8'));
        buffer = buffer.subarray(end);
        if (messages++ === 0) {
          this.first.push(message);
          continue;
        }
        const { appId } = message;
        if (message.message.command === 'setupEncryption') {
          if (this.behaviour.instead) {
            write({ command: this.behaviour.instead, appId });
            continue;
          }
          secret = crypto.randomBytes(64);
          const sharedSecret = crypto
            .publicEncrypt(
              {
                key: crypto.createPublicKey({
                  key: Buffer.from(message.message.publicKey, 'base64'),
                  type: 'spki',
                  format: 'der',
                }),
                oaepHash: 'sha1',
              },
              secret,
            )
            .toString('base64');
          write({ command: 'setupEncryption', appId, sharedSecret });
          continue;
        }
        const request = this.decrypt(secret!, message.message);
        this.asked.push(`${request.command} ${request.userId}`);
        const reply: Record<string, unknown> = {
          command: request.command,
          messageId: request.messageId,
          timestamp: Date.now() - (this.behaviour.ageMs ?? 0),
        };
        if (request.command === 'getBiometricsStatusForUser') {
          reply['response'] = this.behaviour.status ?? 0;
        } else {
          const accept = this.behaviour.accept ?? true;
          reply['response'] = accept;
          if (accept) {
            reply['userKeyB64'] =
              Buffer.from('the user key').toString('base64');
          }
        }
        write({ appId, message: this.encrypt(secret!, reply) });
      }
    });
  }

  private encrypt(secret: Buffer, reply: unknown) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(
      'aes-256-cbc',
      secret.subarray(0, 32),
      iv,
    );
    const data = Buffer.concat([
      cipher.update(JSON.stringify(reply)),
      cipher.final(),
    ]);
    const mac = crypto
      .createHmac('sha256', secret.subarray(32))
      .update(iv)
      .update(data)
      .digest();
    if (this.behaviour.forge) mac[0]! ^= 1;
    return {
      encryptionType: 2,
      iv: iv.toString('base64'),
      data: data.toString('base64'),
      mac: mac.toString('base64'),
    };
  }

  private decrypt(
    secret: Buffer,
    message: { iv: string; data: string },
  ): { command: string; userId: string; messageId: number } {
    const cipher = crypto.createDecipheriv(
      'aes-256-cbc',
      secret.subarray(0, 32),
      Buffer.from(message.iv, 'base64'),
    );
    return JSON.parse(
      Buffer.concat([
        cipher.update(Buffer.from(message.data, 'base64')),
        cipher.final(),
      ]).toString('utf8'),
    );
  }
}
