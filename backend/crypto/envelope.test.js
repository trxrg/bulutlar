import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
    decryptFile,
    encryptFile,
    ENVELOPE_KIND_LIBRARY,
    ENVELOPE_KIND_SYNC_BUNDLE,
    exportPassphraseOrNull,
    isEnvelopeFile,
    WRONG_PASSPHRASE,
} from './envelope.js';

// Same vector as bulutlar-mobile/src/utils/crypto/__tests__/envelope.test.ts,
// which checks the phone can decrypt it. If this changes, the two apps no
// longer agree on the format.
const GOLDEN = [
    '424c544501010100001000000e08010b30557a9fc4e90e33587da2c7ec11365b',
    '80a5caef14395e83a8cdf2173c6186abd0f58b0eec88b95486696bf671b8e488',
    '61101c76bdf0b94654e0ba5093f091027cbe53c37da06cb485ef0b4304df534e',
    '95d0686dda168ba063fecdc225d33774a84d95ebd7a72efd99dfb5712e1a84a1',
    'a22a1d0e54869e30a1',
].join('');

const PASS = 'uzun bir parola ş';
let dir;

beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bulutlar-envelope-'));
});
afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
});

async function roundTrip(content, kind = ENVELOPE_KIND_SYNC_BUNDLE) {
    const src = path.join(dir, 'plain');
    const enc = path.join(dir, 'enc');
    const out = path.join(dir, 'out');
    await fs.writeFile(src, content);
    await encryptFile(src, enc, PASS, kind, { logN: 14 });
    await decryptFile(enc, out, PASS, kind);
    return fs.readFile(out);
}

describe('envelope', () => {
    it('matches the reference vector shared with mobile', async () => {
        let counter = 0;
        const det = (n) => {
            const b = Buffer.alloc(n);
            for (let i = 0; i < n; i++) b[i] = (counter++ * 37 + 11) & 0xff;
            return b;
        };
        const src = path.join(dir, 'plain');
        const enc = path.join(dir, 'enc');
        await fs.writeFile(src, 'Bulutlar şifreli dosya');
        await encryptFile(src, enc, 'test passphrase ş', ENVELOPE_KIND_SYNC_BUNDLE, { randomBytes: det, logN: 14 });
        expect((await fs.readFile(enc)).toString('hex')).toBe(GOLDEN);
    });

    it.each([0, 1, 1024 * 1024, 1024 * 1024 + 1, 2.5 * 1024 * 1024])('round-trips %i bytes', async (size) => {
        const content = crypto.randomBytes(size);
        expect((await roundTrip(content)).equals(content)).toBe(true);
    });

    it('produces a file that is detected as encrypted and is not a zip', async () => {
        const src = path.join(dir, 'plain');
        const enc = path.join(dir, 'enc');
        await fs.writeFile(src, 'PK\x03\x04 pretend zip');
        await encryptFile(src, enc, PASS, ENVELOPE_KIND_LIBRARY, { logN: 14 });
        expect(await isEnvelopeFile(enc)).toBe(true);
        expect(await isEnvelopeFile(src)).toBe(false);
        expect((await fs.readFile(enc)).includes(Buffer.from('pretend zip'))).toBe(false);
    });

    it('reports a wrong passphrase and leaves no output', async () => {
        const src = path.join(dir, 'plain');
        const enc = path.join(dir, 'enc');
        const out = path.join(dir, 'out');
        await fs.writeFile(src, 'secret');
        await encryptFile(src, enc, PASS, ENVELOPE_KIND_SYNC_BUNDLE, { logN: 14 });
        await expect(decryptFile(enc, out, 'yanlış parola', ENVELOPE_KIND_SYNC_BUNDLE))
            .rejects.toThrow(WRONG_PASSPHRASE);
        await expect(fs.access(out)).rejects.toThrow();
    });

    it('rejects a library file where a bundle is expected', async () => {
        const src = path.join(dir, 'plain');
        const enc = path.join(dir, 'enc');
        await fs.writeFile(src, 'x');
        await encryptFile(src, enc, PASS, ENVELOPE_KIND_LIBRARY, { logN: 14 });
        await expect(decryptFile(enc, path.join(dir, 'out'), PASS, ENVELOPE_KIND_SYNC_BUNDLE))
            .rejects.toMatchObject({ code: 'wrong-kind' });
    });

    it('rejects a damaged file', async () => {
        const src = path.join(dir, 'plain');
        const enc = path.join(dir, 'enc');
        await fs.writeFile(src, crypto.randomBytes(5000));
        await encryptFile(src, enc, PASS, ENVELOPE_KIND_SYNC_BUNDLE, { logN: 14 });
        const bytes = await fs.readFile(enc);
        bytes[200] ^= 1;
        await fs.writeFile(enc, bytes);
        await expect(decryptFile(enc, path.join(dir, 'out'), PASS, ENVELOPE_KIND_SYNC_BUNDLE))
            .rejects.toMatchObject({ code: 'corrupt' });
    });

    it('treats a missing passphrase as an unencrypted export', () => {
        expect(exportPassphraseOrNull(undefined)).toBeNull();
        expect(exportPassphraseOrNull(null)).toBeNull();
        expect(exportPassphraseOrNull('')).toBeNull();
        expect(exportPassphraseOrNull('long enough')).toBe('long enough');
        expect(() => exportPassphraseOrNull('short')).toThrow();
    });

    it('refuses short or empty export passphrases', async () => {
        const src = path.join(dir, 'plain');
        await fs.writeFile(src, 'x');
        await expect(encryptFile(src, path.join(dir, 'a'), '', 1)).rejects.toThrow();
        await expect(encryptFile(src, path.join(dir, 'b'), 'short', 1)).rejects.toThrow();
    });
});
