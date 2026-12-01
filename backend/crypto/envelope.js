// Encrypted envelope for exports that leave this machine: `.blt` update
// bundles and the full-library zip the mobile app imports. The payload is
// the unchanged ZIP; this layer wraps it with a passphrase the user types
// at export time. The phone asks for the same passphrase on import.
// Neither app stores the passphrase.
//
// WIRE SPEC — must stay byte-identical to the mobile reader
// (bulutlar-mobile/src/utils/crypto/envelope.ts, which has the full
// field table). Summary:
//
//   header (98 bytes)
//     "BLTE" | version=1 | kdf=1 (scrypt) | content kind | 0
//     | chunk size u32 BE | log2 N | r | p | salt[16]
//     | nonce prefix[7] | wrap nonce[12] | wrapped file key[32] | wrap tag[16]
//   records: AES-256-GCM(fileKey, prefix || index u32 BE || lastFlag, chunk,
//            AAD = header) || tag, ceil(len / chunk) of them, minimum one
//
// Passphrase bytes: NFC-normalised UTF-8, not trimmed.
// KEK = scrypt(passphrase, salt, N, r, p, 32). File key is random and
// wrapped with AES-256-GCM(KEK, wrap nonce, AAD = header[0, 38)).

import crypto from 'crypto';
import fs from 'fs/promises';

export const ENVELOPE_KIND_SYNC_BUNDLE = 1;
export const ENVELOPE_KIND_LIBRARY = 2;

export const PASSPHRASE_REQUIRED = 'PASSPHRASE_REQUIRED';
export const WRONG_PASSPHRASE = 'WRONG_PASSPHRASE';
export const MIN_PASSPHRASE_LENGTH = 8;

const MAGIC = Buffer.from('BLTE', 'latin1');
const VERSION = 1;
const KDF_SCRYPT = 1;
const HEADER_LENGTH = 98;
const WRAP_AAD_LENGTH = 38;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const CHUNK_SIZE = 1024 * 1024;

// Cost used for new exports. The phone accepts log2 N from 14 to 17;
// 2^16 with r = 8 needs 64 MiB and takes a fraction of a second there.
const DEFAULT_LOG_N = 16;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const MIN_LOG_N = 14;
const MAX_LOG_N = 17;

export class EnvelopeError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'EnvelopeError';
    }
}

function passphraseBytes(passphrase) {
    return Buffer.from(passphrase.normalize('NFC'), 'utf8');
}

function deriveKek(passphrase, salt, logN, r, p) {
    const N = 2 ** logN;
    return new Promise((resolve, reject) => {
        crypto.scrypt(passphraseBytes(passphrase), salt, KEY_LENGTH,
            { N, r, p, maxmem: 256 * r * N },
            (err, key) => (err ? reject(err) : resolve(key)));
    });
}

function recordNonce(prefix, index, last) {
    const nonce = Buffer.alloc(12);
    prefix.copy(nonce, 0);
    nonce.writeUInt32BE(index, 7);
    nonce[11] = last ? 1 : 0;
    return nonce;
}

/**
 * Exports may be unencrypted for phones on an app version that can't
 * decrypt. Returns null for "no encryption" (null/undefined/empty), or the
 * passphrase after checking it is long enough.
 */
export function exportPassphraseOrNull(passphrase) {
    if (passphrase == null || passphrase === '') return null;
    assertExportPassphrase(passphrase);
    return passphrase;
}

export function assertExportPassphrase(passphrase) {
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
        throw new Error(PASSPHRASE_REQUIRED);
    }
    if ([...passphrase].length < MIN_PASSPHRASE_LENGTH) {
        throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`);
    }
}

/** True if the file starts with the envelope magic. */
export async function isEnvelopeFile(filePath) {
    const handle = await fs.open(filePath, 'r');
    try {
        const buf = Buffer.alloc(MAGIC.length);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        return bytesRead === MAGIC.length && buf.equals(MAGIC);
    } finally {
        await handle.close();
    }
}

/**
 * Encrypts `srcPath` into `destPath`. Writes to a sibling temp file first
 * and renames it into place, so a failed export never leaves a truncated
 * file under the final name.
 *
 * `opts.randomBytes` and `opts.logN` exist for tests only.
 */
export async function encryptFile(srcPath, destPath, passphrase, kind, opts = {}) {
    assertExportPassphrase(passphrase);
    const random = opts.randomBytes || crypto.randomBytes;
    const logN = opts.logN ?? DEFAULT_LOG_N;

    const header = Buffer.alloc(HEADER_LENGTH);
    MAGIC.copy(header, 0);
    header[4] = VERSION;
    header[5] = KDF_SCRYPT;
    header[6] = kind;
    header[7] = 0;
    header.writeUInt32BE(CHUNK_SIZE, 8);
    header[12] = logN;
    header[13] = SCRYPT_R;
    header[14] = SCRYPT_P;
    const salt = random(16);
    salt.copy(header, 15);
    const noncePrefix = random(7);
    noncePrefix.copy(header, 31);
    const wrapNonce = random(12);
    wrapNonce.copy(header, 38);

    const fileKey = random(KEY_LENGTH);
    const kek = await deriveKek(passphrase, salt, logN, SCRYPT_R, SCRYPT_P);
    const wrap = crypto.createCipheriv('aes-256-gcm', kek, wrapNonce);
    wrap.setAAD(header.subarray(0, WRAP_AAD_LENGTH));
    Buffer.concat([wrap.update(fileKey), wrap.final()]).copy(header, 50);
    wrap.getAuthTag().copy(header, 82);
    kek.fill(0);

    const tmpPath = `${destPath}.${crypto.randomBytes(4).toString('hex')}.partial`;
    const input = await fs.open(srcPath, 'r');
    let output = null;
    try {
        output = await fs.open(tmpPath, 'wx');
        const { size } = await input.stat();
        await output.write(header);

        const count = Math.max(1, Math.ceil(size / CHUNK_SIZE));
        const chunk = Buffer.alloc(CHUNK_SIZE);
        let position = 0;
        for (let index = 0; index < count; index++) {
            const want = Math.min(CHUNK_SIZE, size - position);
            const { bytesRead } = await input.read(chunk, 0, want, position);
            if (bytesRead !== want) throw new Error(`Source changed while encrypting: ${srcPath}`);
            position += want;
            const cipher = crypto.createCipheriv('aes-256-gcm', fileKey,
                recordNonce(noncePrefix, index, index === count - 1));
            cipher.setAAD(header);
            await output.write(Buffer.concat([
                cipher.update(chunk.subarray(0, want)), cipher.final(), cipher.getAuthTag(),
            ]));
        }
        await output.sync();
        await output.close();
        output = null;
        await fs.rename(tmpPath, destPath);
    } catch (err) {
        if (output) await output.close().catch(() => {});
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        throw err;
    } finally {
        fileKey.fill(0);
        await input.close();
    }
}

/**
 * Decrypts `srcPath` into `destPath` (desktop-side .blt import). Throws
 * Error(WRONG_PASSPHRASE) for a wrong passphrase and EnvelopeError for a
 * damaged or unsupported file; `destPath` is removed on any failure.
 */
export async function decryptFile(srcPath, destPath, passphrase, expectedKind) {
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
        throw new Error(PASSPHRASE_REQUIRED);
    }
    const input = await fs.open(srcPath, 'r');
    let output = null;
    try {
        const { size } = await input.stat();
        if (size < HEADER_LENGTH + TAG_LENGTH) {
            throw new EnvelopeError('not-envelope', 'Not an encrypted Bulutlar file');
        }
        const header = Buffer.alloc(HEADER_LENGTH);
        await input.read(header, 0, HEADER_LENGTH, 0);
        if (!header.subarray(0, 4).equals(MAGIC)) {
            throw new EnvelopeError('not-envelope', 'Not an encrypted Bulutlar file');
        }
        if (header[4] !== VERSION || header[5] !== KDF_SCRYPT) {
            throw new EnvelopeError('unsupported-version', 'This file was made by a newer version of Bulutlar');
        }
        const chunkSize = header.readUInt32BE(8);
        const logN = header[12];
        const r = header[13];
        const p = header[14];
        if (header[7] !== 0 || chunkSize < 1024 || chunkSize > 16 * 1024 * 1024
            || logN < MIN_LOG_N || logN > MAX_LOG_N || r < 1 || r > 16 || p < 1 || p > 4) {
            throw new EnvelopeError('corrupt', 'Encrypted file header is invalid');
        }
        if (expectedKind != null && header[6] !== expectedKind) {
            throw new EnvelopeError('wrong-kind', 'This encrypted file is a different kind of Bulutlar export');
        }

        const kek = await deriveKek(passphrase, header.subarray(15, 31), logN, r, p);
        let fileKey;
        try {
            const unwrap = crypto.createDecipheriv('aes-256-gcm', kek, header.subarray(38, 50));
            unwrap.setAAD(header.subarray(0, WRAP_AAD_LENGTH));
            unwrap.setAuthTag(header.subarray(82, 98));
            fileKey = Buffer.concat([unwrap.update(header.subarray(50, 82)), unwrap.final()]);
        } catch {
            throw new Error(WRONG_PASSPHRASE);
        } finally {
            kek.fill(0);
        }

        const recordSize = chunkSize + TAG_LENGTH;
        const bodyLength = size - HEADER_LENGTH;
        const count = Math.max(1, Math.ceil(bodyLength / recordSize));
        const lastSize = bodyLength - (count - 1) * recordSize;
        if (lastSize < TAG_LENGTH || lastSize > recordSize) {
            throw new EnvelopeError('corrupt', 'Encrypted file is truncated');
        }

        output = await fs.open(destPath, 'w');
        const record = Buffer.alloc(recordSize);
        let position = HEADER_LENGTH;
        const noncePrefix = header.subarray(31, 38);
        try {
            for (let index = 0; index < count; index++) {
                const last = index === count - 1;
                const want = last ? lastSize : recordSize;
                const { bytesRead } = await input.read(record, 0, want, position);
                if (bytesRead !== want) throw new EnvelopeError('corrupt', 'Encrypted file is truncated');
                position += want;
                let plain;
                try {
                    const d = crypto.createDecipheriv('aes-256-gcm', fileKey, recordNonce(noncePrefix, index, last));
                    d.setAAD(header);
                    d.setAuthTag(record.subarray(want - TAG_LENGTH, want));
                    plain = Buffer.concat([d.update(record.subarray(0, want - TAG_LENGTH)), d.final()]);
                } catch {
                    throw new EnvelopeError('corrupt', 'Encrypted file is damaged or was not made by Bulutlar');
                }
                if (plain.length > 0) await output.write(plain);
            }
        } finally {
            fileKey.fill(0);
        }
        await output.close();
        output = null;
    } catch (err) {
        if (output) await output.close().catch(() => {});
        await fs.rm(destPath, { force: true }).catch(() => {});
        throw err;
    } finally {
        await input.close();
    }
}
