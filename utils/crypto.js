import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

function getEncryptionKey() {
  const raw = process.env.ENCRYPTION_KEY;
  if (!raw) {
    throw new Error('Missing ENCRYPTION_KEY environment variable');
  }

  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }

  const base64Buf = Buffer.from(raw, 'base64');
  if (base64Buf.length === 32) {
    return base64Buf;
  }

  const utf8Buf = Buffer.from(raw, 'utf8');
  if (utf8Buf.length === 32) {
    return utf8Buf;
  }

  throw new Error(
    'ENCRYPTION_KEY must resolve to 32 bytes (64 hex chars, 44 base64 chars, or 32 UTF-8 chars)'
  );
}

/**
 * Encrypt plaintext using AES-256-GCM.
 * Returns "<ivHex>:<authTagHex>:<ciphertextHex>".
 */
export function encrypt(plainText) {
  if (plainText === undefined || plainText === null || plainText === '') {
    return '';
  }

  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([
    cipher.update(String(plainText), 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt AES-256-GCM payload formatted as "<ivHex>:<authTagHex>:<ciphertextHex>".
 */
export function decrypt(payload) {
  if (!payload) return '';

  const parts = String(payload).split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted token format');
  }

  const [ivHex, authTagHex, cipherHex] = parts;
  const key = getEncryptionKey();
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const ciphertext = Buffer.from(cipherHex, 'hex');

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);

  return decrypted.toString('utf8');
}
