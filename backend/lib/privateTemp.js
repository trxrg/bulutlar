import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';

// New private working directory under config.tempFolderPath, for plaintext
// copies made while encrypting an export or decrypting an import. The
// folder is emptied on every launch (initConfig); callers still remove
// their own directory with removePrivateTempDir when done.
export async function makePrivateTempDir(prefix) {
    await fs.mkdir(config.tempFolderPath, { recursive: true, mode: 0o700 });
    return fs.mkdtemp(path.join(config.tempFolderPath, prefix));
}

export async function removePrivateTempDir(dir) {
    if (!dir) return;
    await fs.rm(dir, { recursive: true, force: true }).catch((err) => {
        console.warn('Could not remove temp dir', dir, err.message);
    });
}
