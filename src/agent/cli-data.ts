/**
 * The Bitwarden CLI's own data file. Its session storage is adapted from
 * bitwarden-cli-bio, (c) 2026 Jean Regisser, MIT License.
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const AES_CBC_256_HMAC_SHA_256 = 2;

/** Where `bw` keeps its data; each such directory is one login. */
export function cliDataDirectory(): string {
  const { env } = process;
  if (env['BITWARDENCLI_APPDATA_DIR']) {
    return path.resolve(env['BITWARDENCLI_APPDATA_DIR']);
  }
  const home = os.homedir();
  switch (process.platform) {
    case 'darwin':
      return path.join(home, 'Library/Application Support/Bitwarden CLI');
    case 'win32':
      return path.join(env['APPDATA'] ?? home, 'Bitwarden CLI');
    default:
      return path.join(
        env['XDG_CONFIG_HOME'] || path.join(home, '.config'),
        'Bitwarden CLI',
      );
  }
}

const dataFile = () => path.join(cliDataDirectory(), 'data.json');

function readData(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(dataFile(), 'utf8')) as Record<
    string,
    unknown
  >;
}

/** The account `bw` is logged in to. */
export function activeUserId(): string | null {
  try {
    const id = readData()['global_account_activeAccountId'];
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

/** Bitwarden's binary encrypted form: type, IV, MAC, ciphertext. */
export function encrypt(data: Buffer, key: Buffer): Buffer {
  if (key.length !== 64) throw new Error('The key must have 64 bytes');
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key.subarray(0, 32), iv);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const mac = crypto
    .createHmac('sha256', key.subarray(32))
    .update(iv)
    .update(encrypted)
    .digest();
  return Buffer.concat([
    Buffer.from([AES_CBC_256_HMAC_SHA_256]),
    iv,
    mac,
    encrypted,
  ]);
}

/**
 * Give `bw` the user key, as `bw unlock` does: encrypted in its data file with
 * a new session key, which only the caller gets.
 */
export function startSession(userId: string, userKey: Buffer): string {
  const session = crypto.randomBytes(64);
  const data = readData();
  data[`__PROTECTED__${userId}_user_auto`] = encrypt(userKey, session).toString(
    'base64',
  );
  // Replaced as a whole, so that nothing ever reads half a file.
  const file = fs.realpathSync(dataFile());
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), {
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  return session.toString('base64');
}
