import fs from 'fs-extra';
import path from 'path';
import { ipcMain, dialog } from 'electron';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import { createStoreZipArchive } from '../sync/createStoreZipArchive.js';
import { makePrivateTempDir, removePrivateTempDir } from '../lib/privateTemp.js';
import { encryptFile, ENVELOPE_KIND_LIBRARY, exportPassphraseOrNull } from '../crypto/envelope.js';

import { mainWindow } from '../main.js';
import { initDB, stopSequelize, startSequelize, sequelize } from '../sequelize/index.js';
import { config, changeDbBackupFolderPath } from '../config.js';
import { convertDraftToTiptap, isDraftJson, isTiptapJson } from '../utils/draftToTiptap.js';
import { stripMediaFromTiptapDoc, stripMediaFromDraftRaw, stripMediaFromHtml } from '../sync/mediaContentFilter.js';
import { toLocalNoon } from './ArticleService.js';
import { v7 as uuidv7 } from 'uuid';
import {
    buildMediaRelPath,
    rewriteHtmlMediaPaths,
    rewriteTiptapMediaPaths,
} from '../sync/mediaPath.js';
import {
    buildMediaInfoLookup,
    relinkHtmlMedia,
    relinkTiptapMedia,
    rowToMediaInfo,
} from '../sync/mediaRelink.js';

// Mark types considered "personal" that should be removed on export (highlights,
// links that may reference local articles, quotes tied to local annotations).
// Structural formatting marks (bold, italic, underline, strike, code, super/sub)
// are intentionally preserved so exports don't lose basic text formatting.
const PERSONAL_TIPTAP_MARKS = new Set(['highlight', 'link', 'articleLink', 'articleQuote']);

// UI prefs (electron-store) live beside content.db but must not travel with library
// backup/export/import packages — they are per-machine and can reference stale ids.
const DATA_PACKAGE_SKIP_FILES = new Set(['config.json']);

function shouldCopyDataPackageEntry(srcPath) {
    return !DATA_PACKAGE_SKIP_FILES.has(path.basename(srcPath));
}

async function copyDataPackageDir(srcDir, destDir) {
    await fs.copy(srcDir, destDir, {
        filter: (src) => shouldCopyDataPackageEntry(src),
    });
}

function stripRichFormattingKeepMediaTiptap(jsonInput) {
    try {
        const content = typeof jsonInput === 'string' ? JSON.parse(jsonInput) : jsonInput;
        if (!content || content.type !== 'doc') return null;

        const processNode = (node) => {
            if (!node) return node;

            // Keep media nodes as-is
            if (['imageNode', 'audioNode', 'videoNode'].includes(node.type)) {
                return node;
            }

            // For text nodes, filter out only the "personal" marks, keep structural ones
            if (node.type === 'text') {
                const result = { ...node };
                if (Array.isArray(result.marks)) {
                    const filtered = result.marks.filter(m => m && !PERSONAL_TIPTAP_MARKS.has(m.type));
                    if (filtered.length > 0) {
                        result.marks = filtered;
                    } else {
                        delete result.marks;
                    }
                }
                return result;
            }

            // Recursively process children
            if (node.content) {
                return {
                    ...node,
                    content: node.content.map(processNode),
                };
            }

            return node;
        };

        return processNode(content);
    } catch (error) {
        console.error('Error stripping rich formatting (Tiptap):', error);
        return null;
    }
}

// Lazily-loaded JSDOM (expensive to import). Wrapped in a module-level promise
// so the first caller incurs the load cost and subsequent callers reuse it.
let jsdomPromise = null;
function getJSDOM() {
    if (!jsdomPromise) {
        jsdomPromise = import('jsdom').then(mod => mod.JSDOM);
    }
    return jsdomPromise;
}

const HTML_MEDIA_TAG_TO_TYPES = {
    videoNode: { idMapKey: 'VIDEO', pathMapKey: 'videos' },
    imageNode: { idMapKey: 'IMAGE', pathMapKey: 'images' },
    audioNode: { idMapKey: 'AUDIO', pathMapKey: 'audios' },
};

// Removes "personal" inline decorations from an HTML string — highlights
// (`<mark>`), article links (`span.link`), article quotes (`span.quote`), and
// generic anchors (`<a>`) — while preserving the inner text and surrounding
// structure. Returns null when nothing needed to change.
async function stripPersonalEditsFromHtml(html) {
    if (!html || typeof html !== 'string') return null;
    const hasMark = /<mark\b/i.test(html);
    const hasSpan = /<span\b/i.test(html);
    const hasAnchor = /<a\b/i.test(html);
    if (!hasMark && !hasSpan && !hasAnchor) return null;

    const JSDOM = await getJSDOM();
    const dom = new JSDOM(`<!DOCTYPE html><body>${html}</body>`);
    const doc = dom.window.document;
    let changed = false;

    const unwrap = (el) => {
        const parent = el.parentNode;
        if (!parent) return;
        while (el.firstChild) parent.insertBefore(el.firstChild, el);
        parent.removeChild(el);
        changed = true;
    };

    for (const el of [...doc.querySelectorAll('mark')]) unwrap(el);
    for (const el of [...doc.querySelectorAll('span.link, span.quote, span[data-url], span[data-annotation-id]')]) unwrap(el);
    for (const el of [...doc.querySelectorAll('a')]) unwrap(el);

    return changed ? doc.body.innerHTML : null;
}

async function remapMediaRefsInHtml(html, mediaIdMaps, mediaPathMaps) {
    if (!html || typeof html !== 'string') return null;
    // Fast path — nothing to rewrite
    if (!html.includes('data-type=')) return null;

    const JSDOM = await getJSDOM();
    const dom = new JSDOM(`<!DOCTYPE html><body>${html}</body>`);
    const doc = dom.window.document;
    let changed = false;

    for (const [tag, { idMapKey, pathMapKey }] of Object.entries(HTML_MEDIA_TAG_TO_TYPES)) {
        const elements = doc.querySelectorAll(`[data-type="${tag}"]`);
        for (const el of elements) {
            const oldId = el.getAttribute('id');
            if (oldId !== null && oldId !== '') {
                const idMap = mediaIdMaps && mediaIdMaps[idMapKey];
                if (idMap && idMap[oldId] !== undefined) {
                    el.setAttribute('id', String(idMap[oldId]));
                    changed = true;
                }
            }
            const oldPath = el.getAttribute('path');
            if (oldPath) {
                const pathMap = mediaPathMaps && mediaPathMaps[pathMapKey];
                if (pathMap && pathMap[oldPath] !== undefined) {
                    el.setAttribute('path', pathMap[oldPath]);
                    changed = true;
                }
            }
        }
    }

    return changed ? doc.body.innerHTML : null;
}

function remapMediaIdsInTiptapJson(jsonInput, mediaIdMaps, mediaPathMaps) {
    try {
        const content = typeof jsonInput === 'string' ? JSON.parse(jsonInput) : jsonInput;
        if (!content || content.type !== 'doc') return null;

        const typeToMediaType = { imageNode: 'IMAGE', audioNode: 'AUDIO', videoNode: 'VIDEO' };
        const typeToPathMapKey = { imageNode: 'images', audioNode: 'audios', videoNode: 'videos' };
        let changed = false;

        const processNode = (node) => {
            if (!node) return node;

            const mediaType = typeToMediaType[node.type];
            if (mediaType && node.attrs && node.attrs.id !== undefined) {
                const idMap = mediaIdMaps[mediaType];
                if (idMap && idMap[node.attrs.id] !== undefined) {
                    const newAttrs = { ...node.attrs, id: idMap[node.attrs.id] };
                    if (mediaPathMaps && node.attrs.path) {
                        const pathMapKey = typeToPathMapKey[node.type];
                        if (pathMapKey && mediaPathMaps[pathMapKey] && mediaPathMaps[pathMapKey][node.attrs.path]) {
                            newAttrs.path = mediaPathMaps[pathMapKey][node.attrs.path];
                        }
                    }
                    changed = true;
                    return { ...node, attrs: newAttrs };
                }
            }

            if (node.content) {
                return { ...node, content: node.content.map(processNode) };
            }

            return node;
        };

        const result = processNode(content);
        return changed ? JSON.stringify(result) : null;
    } catch (error) {
        console.error('Error remapping media IDs in Tiptap JSON:', error);
        return null;
    }
}

function stripRichFormattingKeepMedia(jsonString) {
    try {
        const content = typeof jsonString === 'string' ? JSON.parse(jsonString) : jsonString;
        
        // Strip all highlight styles from inline styles in all blocks
        const highlightStyles = ['HIGHLIGHT', 'HIGHLIGHT_GREEN', 'HIGHLIGHT_BLUE', 'HIGHLIGHT_PINK'];
        const strippedBlocks = content.blocks.map(block => {
            // Keep atomic blocks (images, audio, video) as-is
            if (block.type === 'atomic') {
                return block;
            }
            
            // For text blocks, remove all highlight styles from inline styles
            const filteredInlineStyles = (block.inlineStyleRanges || []).filter(
                style => !highlightStyles.includes(style.style)
            );
            
            return {
                ...block,
                inlineStyleRanges: filteredInlineStyles, // Keep all styles except HIGHLIGHT
                entityRanges: [] // Remove entity ranges (links, etc.) - media is in atomic blocks
            };
        });
        
        // Filter entities to keep only IMAGE, AUDIO, VIDEO
        const mediaEntityKeys = new Set();
        Object.entries(content.entityMap || {}).forEach(([key, entity]) => {
            if (['IMAGE', 'AUDIO', 'VIDEO'].includes(entity.type)) {
                mediaEntityKeys.add(key);
            }
        });
        
        const strippedEntityMap = {};
        mediaEntityKeys.forEach(key => {
            strippedEntityMap[key] = content.entityMap[key];
        });
        
        return {
            blocks: strippedBlocks,
            entityMap: strippedEntityMap
        };
    } catch (error) {
        console.error('Error stripping rich formatting:', error);
        return null; // If parsing fails, return null to clear the field
    }
}

function remapMediaIdsInDraftJson(jsonString, mediaIdMaps, mediaPathMaps) {
    try {
        const content = typeof jsonString === 'string' ? JSON.parse(jsonString) : jsonString;
        if (!content || !content.entityMap) return null;

        let changed = false;
        const updatedEntityMap = { ...content.entityMap };

        // Map entity type to the path map key
        const typeToPathMapKey = { IMAGE: 'images', AUDIO: 'audios', VIDEO: 'videos' };

        for (const [key, entity] of Object.entries(updatedEntityMap)) {
            if (entity && entity.data && entity.data.id !== undefined) {
                const idMap = mediaIdMaps[entity.type];
                if (idMap && idMap[entity.data.id] !== undefined) {
                    const newData = {
                        ...entity.data,
                        id: idMap[entity.data.id]
                    };
                    // Also remap path if path maps are provided
                    if (mediaPathMaps && entity.data.path) {
                        const pathMapKey = typeToPathMapKey[entity.type];
                        if (pathMapKey && mediaPathMaps[pathMapKey] && mediaPathMaps[pathMapKey][entity.data.path]) {
                            newData.path = mediaPathMaps[pathMapKey][entity.data.path];
                        }
                    }
                    updatedEntityMap[key] = {
                        ...entity,
                        data: newData
                    };
                    changed = true;
                }
            }
        }

        if (!changed) return null;

        return JSON.stringify({
            ...content,
            entityMap: updatedEntityMap
        });
    } catch (error) {
        console.error('Error remapping media IDs in Draft.js JSON:', error);
        return null;
    }
}

function initService() {
    ipcMain.handle('DB/handleExport', () => handleExport());
    ipcMain.handle('DB/handleAdvancedExport', (event, options) => handleAdvancedExport(options));
    ipcMain.handle('DB/handleAdvancedExportZip', (event, options, passphrase) => handleAdvancedExportZip(options, passphrase));
    ipcMain.handle('DB/handleImport', async () => handleImport());
    ipcMain.handle('DB/handleMergeImport', async () => handleMergeImport());
    ipcMain.handle('DB/handleShareArticles', (event, articleIds, options) => handleShareArticles(articleIds, options));
    ipcMain.handle('DB/handleBackup', () => handleBackup());
    ipcMain.handle('DB/changeBackupDir', () => handleChangeBackupDir());
    ipcMain.handle('DB/getBackupDir', () => getBackupDir());
    ipcMain.handle('DB/migrateDraftToTiptap', () => migrateDraftToTiptap());
}

function isEmptyTiptapDoc(json) {
    if (!json) return true;
    let doc;
    try {
        doc = typeof json === 'string' ? JSON.parse(json) : json;
    } catch {
        return true;
    }
    if (!doc || doc.type !== 'doc' || !Array.isArray(doc.content) || doc.content.length === 0) {
        return true;
    }
    // A doc that only contains a single empty paragraph counts as empty for
    // migration purposes — the Draft JSON may have richer content worth carrying over.
    if (doc.content.length === 1) {
        const only = doc.content[0];
        if (only && only.type === 'paragraph' && (!only.content || only.content.length === 0)) {
            return true;
        }
    }
    return false;
}

async function migrateDraftToTiptap() {
    const Article = sequelize.models.article;
    const Comment = sequelize.models.comment;

    let convertedArticles = 0;
    let convertedComments = 0;
    let errors = [];

    const articles = await Article.findAll();
    for (const article of articles) {
        try {
            const updates = {};
            if (article.textJson && isDraftJson(article.textJson) && isEmptyTiptapDoc(article.textTiptapJson)) {
                const converted = convertDraftToTiptap(article.textJson);
                if (converted) updates.textTiptapJson = converted;
            }
            if (article.explanationJson && isDraftJson(article.explanationJson) && isEmptyTiptapDoc(article.explanationTiptapJson)) {
                const converted = convertDraftToTiptap(article.explanationJson);
                if (converted) updates.explanationTiptapJson = converted;
            }
            if (Object.keys(updates).length > 0) {
                await article.update(updates);
                convertedArticles++;
            }
        } catch (e) {
            errors.push(`Article ${article.id}: ${e.message}`);
        }
    }

    const comments = await Comment.findAll();
    for (const comment of comments) {
        try {
            if (comment.textJson && isDraftJson(comment.textJson) && isEmptyTiptapDoc(comment.tiptapTextJson)) {
                const converted = convertDraftToTiptap(comment.textJson);
                if (converted) {
                    await comment.update({ tiptapTextJson: converted });
                    convertedComments++;
                }
            }
        } catch (e) {
            errors.push(`Comment ${comment.id}: ${e.message}`);
        }
    }

    console.info(`Tiptap migration: ${convertedArticles} articles, ${convertedComments} comments converted. ${errors.length} errors.`);
    return { convertedArticles, convertedComments, errors };
}

async function handleExport() {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory'], // Open directory selection dialog
    });

    console.info('Exporting database to ', result.filePaths[0]);

    if (result.canceled) {
        console.info('Export cancelled');
        return;
    }

    const dbDir = path.dirname(config.contentDbPath);
    const dateTime = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(result.filePaths[0], `data-${dateTime}`);
    try {
        await copyDataPackageDir(dbDir, dir);
        console.info(`Database copied from ${dbDir} to ${dir} (config.json excluded)`);
        return dir;
    } catch (err) {
        console.error('Error in DBService handleExport ', err);
        throw err;
    }
}

async function handleImport() {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory'], // Open directory selection dialog
    });

    console.info('Importing database from ', result.filePaths[0]);

    if (result.canceled) {
        console.info('Import cancelled');
        return;
    }

    
    const dirOfNewData = result.filePaths[0];
    const dirOfActive = path.dirname(config.contentDbPath);
    try {
        // backup current db before importing new one
        await handleBackup();
        await stopSequelize(); // we can stop sequelize
        await copyDataPackageDir(dirOfNewData, dirOfActive);
        console.info(`Imported database copied from ${dirOfNewData} (config.json excluded)`);
        
        // Restart sequelize with retry logic
        let retries = 3;
        let lastError;
        while (retries > 0) {
            try {
                await startSequelize();
                console.info('Database connection verified after import');
                break;
            } catch (err) {
                lastError = err;
                retries--;
                if (retries === 0) {
                    console.error('Failed to restart database after all retries');
                    throw err;
                }
                console.warn(`Database connection failed, retrying... (${retries} attempts left)`);
                await new Promise(resolve => setTimeout(resolve, 500));
            }
        }
        
        return dirOfNewData;
    } catch (err) {
        console.error('Error in DBService handleImport ', err);
        throw err;
    }
}

async function handleBackup() {
    const dateTime = new Date().toISOString().replace(/[:.]/g, '-');
    const targetDir = path.join(config.dbBackupFolderPath, `data-${dateTime}`);
    const dbDir = path.dirname(config.contentDbPath);
    try {
        await copyDataPackageDir(dbDir, targetDir);
        console.info(`Original database backed up to ${targetDir} (config.json excluded)`);
        return targetDir;
    } catch (err) {
        console.error('Error in DBService handleBackup ', err);
        throw err;
    }
}

async function handleChangeBackupDir() {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory'], // Open directory selection dialog
    });

    console.info('Changeing backup dir to ', result.filePaths[0]);

    if (result.canceled) {
        console.info('Change cancelled');
        return;
    }

    changeDbBackupFolderPath(result.filePaths[0]);
    return config.dbBackupFolderPath;
}

function getBackupDir() {
    return config.dbBackupFolderPath;
}

async function handleAdvancedExport(options) {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory'],
    });

    if (result.canceled) {
        console.info('Advanced export cancelled');
        return;
    }

    const dateTime = new Date().toISOString().replace(/[:.]/g, '-');
    const exportDir = path.join(result.filePaths[0], `data-export-${dateTime}`);
    
    try {
        // Create export directory structure
        await fs.ensureDir(exportDir);
        await fs.ensureDir(path.join(exportDir, 'images'));
        await fs.ensureDir(path.join(exportDir, 'audios'));
        await fs.ensureDir(path.join(exportDir, 'videos'));

        // Copy and modify database
        const sourceDbPath = config.contentDbPath;
        const targetDbPath = path.join(exportDir, 'content.db');
        
        // First, copy the entire database
        await fs.copy(sourceDbPath, targetDbPath);
        
        // Now modify the copied database based on options
        await modifyExportedDatabase(targetDbPath, options);
        
        // Copy only the media files that are still referenced
        await copyReferencedMedia(targetDbPath, exportDir);

        console.info(`Advanced export completed to ${exportDir}`);
        return exportDir;
    } catch (err) {
        console.error('Error in DBService handleAdvancedExport ', err);
        throw err;
    }
}

// Same filtering + media set as handleAdvancedExport, but wraps the result in
// a single standardized ZIP instead of leaving a loose folder for the user to
// zip with whatever tool they have. We control the ZIP encoding so non-ASCII
// media filenames survive the trip to the mobile importer (see
// writeMobileImportZip for the load-bearing properties).
//
// With a passphrase the zip is encrypted (see backend/crypto/envelope.js)
// and saved as .bltlib; the phone asks for the passphrase on import, and
// the plaintext zip is only ever written to the app's private temp folder.
// Without one it is saved as a plain .zip, for phones on an app version
// that can't decrypt.
async function handleAdvancedExportZip(options, rawPassphrase) {
    const passphrase = exportPassphraseOrNull(rawPassphrase);
    const dateTime = new Date().toISOString().replace(/[:.]/g, '-');

    const result = await dialog.showSaveDialog(mainWindow, passphrase
        ? {
            defaultPath: `data-export-${dateTime}.bltlib`,
            filters: [{ name: 'Encrypted Bulutlar library', extensions: ['bltlib'] }],
        }
        : {
            defaultPath: `data-export-${dateTime}.zip`,
            filters: [{ name: 'ZIP archive', extensions: ['zip'] }],
        });

    if (result.canceled || !result.filePath) {
        console.info('Advanced zip export cancelled');
        return;
    }

    const outputPath = result.filePath;
    const sourceDir = path.dirname(config.contentDbPath);

    // Build the trimmed content.db in a temp dir, reusing the same
    // DB-modification pipeline the folder export uses. The media files
    // themselves are streamed straight from the live data folder into the
    // zip, so we never copy them to a staging folder first.
    const tmpDir = await makePrivateTempDir('zip-export-');
    const tmpDbPath = path.join(tmpDir, 'content.db');
    const tmpZipPath = path.join(tmpDir, 'library.zip');

    try {
        await fs.copy(config.contentDbPath, tmpDbPath);
        await modifyExportedDatabase(tmpDbPath, options);

        if (passphrase) {
            await writeMobileImportZip(tmpZipPath, tmpDbPath, sourceDir);
            await encryptFile(tmpZipPath, outputPath, passphrase, ENVELOPE_KIND_LIBRARY);
        } else {
            await writeMobileImportZip(outputPath, tmpDbPath, sourceDir);
        }

        console.info(`Advanced zip export completed to ${outputPath}`);
        return outputPath;
    } catch (err) {
        console.error('Error in DBService handleAdvancedExportZip ', err);
        throw err;
    } finally {
        await removePrivateTempDir(tmpDir);
    }
}

// Media subdir keys map directly to both the DB table names and the on-disk
// subfolders the mobile import expects.
const MOBILE_MEDIA_KINDS = ['images', 'audios', 'videos'];

// Builds an index of a media directory's on-disk filenames keyed by their NFC
// form -> the actual (raw) on-disk name. Used only as a fallback when an exact
// path lookup fails, to find a file whose name is stored in a different Unicode
// normalization than the DB recorded. Read once per kind, lazily (only if some
// row misses its exact path). Returns an empty index if the dir is absent.
async function buildNfcNameIndex(dir) {
    const index = new Map();
    let names = [];
    try {
        names = await fs.readdir(dir);
    } catch (_) {
        return index; // dir may not exist yet — treat as no files
    }
    for (const name of names) {
        const key = name.normalize('NFC');
        // First writer wins; app-authored filenames don't collide across
        // normalization forms, so this only matters for pathological inputs.
        if (!index.has(key)) index.set(key, name);
    }
    return index;
}

// Resolves every media row to a { absSrcPath, entryName } pair, skipping rows
// whose file can't be found on disk (warn, don't abort). The ZIP entry name is
// always derived from the DB `path` column and NFC-normalized; the on-disk
// lookup tries the exact stored name first, then falls back to a
// normalization-insensitive match so a DB/disk normalization mismatch (e.g. a
// library migrated from macOS, where the filesystem may have decomposed names
// to NFD) packs the bytes under the correct DB-derived name instead of being
// silently dropped as "missing".
async function collectMobileMediaEntries(db, sourceDir) {
    const present = [];
    for (const kind of MOBILE_MEDIA_KINDS) {
        const rows = await db.all(`SELECT path FROM ${kind}`);
        if (rows.length === 0) continue;

        const mediaDir = path.join(sourceDir, kind);
        let nfcIndex = null; // built lazily on the first exact-path miss

        for (const row of rows) {
            if (!row.path) continue;
            // path holds a bare relative filename; basename is defensive
            // against any stray separators.
            const rawName = path.basename(row.path);
            const nfcName = rawName.normalize('NFC');
            const entryName = `${kind}/${nfcName}`;

            const exactPath = path.join(mediaDir, rawName);
            if (await fs.pathExists(exactPath)) {
                present.push({ absSrcPath: exactPath, entryName });
                continue;
            }

            if (!nfcIndex) nfcIndex = await buildNfcNameIndex(mediaDir);
            const matchedName = nfcIndex.get(nfcName);
            if (matchedName) {
                present.push({ absSrcPath: path.join(mediaDir, matchedName), entryName });
                continue;
            }

            console.warn(
                `Zip export: skipping missing media file ${exactPath} `
                + `(DB ${kind}.path=${rawName})`
            );
        }
    }
    return present;
}

// Streams a single ZIP in the mobile-import shape: content.db at the root plus
// images/ audios/ videos/ subdirs. Load-bearing properties:
//
//   1. Filename encoding — archiver sets UTF-8 names with general-purpose
//      bit 11 (EFS) on non-ASCII paths, verified by
//      backend/sync/archiverZip.test.js and scripts/verify-archiver-utf8-flag.mjs.
//   2. NFC normalization — a macOS-stored file may sit on disk with NFD
//      (decomposed) combining marks; the DB path may use a different form.
//      The entry name is always the NFC form, and the on-disk lookup is
//      normalization-insensitive so the bytes are found either way
//      (see collectMobileMediaEntries).
//   3. Entry name derives from the DB `path` column, NOT a readdir() of the
//      media folder — the mobile app looks files up by row.path. (readdir is
//      used only to *locate* bytes on a normalization mismatch, never to name
//      the entry.)
//   4. Rows whose media file is missing on disk are skipped with a warning,
//      not fatal (orphaned DB rows exist for historical reasons).
//   5. Streamed to disk via archiver — multi-GB libraries never buffer in
//      memory.
//
// Media is STORED (store: true): re-deflating already-compressed jpg/mp3/mp4
// burns CPU for no gain.
async function writeMobileImportZip(zipPath, dbPath, sourceDir) {
    const db = await open({ filename: dbPath, driver: sqlite3.Database });

    let presentEntries;
    try {
        presentEntries = await collectMobileMediaEntries(db, sourceDir);
    } finally {
        await db.close();
    }

    return new Promise((resolve, reject) => {
        const output = fs.createWriteStream(zipPath);
        const archive = createStoreZipArchive();

        let settled = false;
        const fail = (err) => {
            if (settled) return;
            settled = true;
            try { output.destroy(); } catch (_) { /* ignore */ }
            reject(err);
        };

        output.on('close', () => { if (!settled) { settled = true; resolve(); } });
        output.on('error', fail);
        archive.on('error', fail);
        // Every entry we queue was just confirmed to exist; treat any archiver
        // warning (e.g. a file vanishing mid-write) as fatal so we never ship a
        // zip whose contents silently disagree with the DB.
        archive.on('warning', fail);

        archive.pipe(output);

        archive.file(dbPath, { name: 'content.db' });
        for (const entry of presentEntries) {
            archive.file(entry.absSrcPath, { name: entry.entryName });
        }

        archive.finalize().catch(fail);
    });
}

async function modifyExportedDatabase(dbPath, options) {
    const db = await open({
        filename: dbPath,
        driver: sqlite3.Database
    });

    try {
        await db.run('BEGIN TRANSACTION');

        // 1. Filter by categories
        if (options.selectedCategories && options.selectedCategories.length > 0) {
            const categoryIds = options.selectedCategories.join(',');
            
            // Get articles that should be removed
            const articlesToRemove = await db.all(
                `SELECT id FROM articles WHERE categoryId NOT IN (${categoryIds}) OR categoryId IS NULL`
            );
            const articleIdsToRemove = articlesToRemove.map(a => a.id);
            
            if (articleIdsToRemove.length > 0) {
                const idsPlaceholder = articleIdsToRemove.join(',');
                
                // Remove associated data
                await db.run(`DELETE FROM comments WHERE articleId IN (${idsPlaceholder})`);
                await db.run(`DELETE FROM annotations WHERE articleId IN (${idsPlaceholder})`);
                await db.run(`DELETE FROM images WHERE articleId IN (${idsPlaceholder})`);
                await db.run(`DELETE FROM audios WHERE articleId IN (${idsPlaceholder})`);
                await db.run(`DELETE FROM videos WHERE articleId IN (${idsPlaceholder})`);
                await db.run(`DELETE FROM article_tag_rels WHERE articleId IN (${idsPlaceholder})`);
                await db.run(`DELETE FROM article_group_rels WHERE articleId IN (${idsPlaceholder})`);
                await db.run(`DELETE FROM article_article_rels WHERE articleId IN (${idsPlaceholder}) OR relatedArticleId IN (${idsPlaceholder})`);
                
                // Remove articles
                await db.run(`DELETE FROM articles WHERE id IN (${idsPlaceholder})`);
            }
            
            // Remove unselected categories
            await db.run(`DELETE FROM categories WHERE id NOT IN (${categoryIds})`);
        }

        // 2. Handle notes and quotes (annotations)
        if (!options.includeNotes || !options.includeQuotes) {
            if (!options.includeNotes && !options.includeQuotes) {
                // Remove all annotations
                await db.run('DELETE FROM annotations');
            } else if (!options.includeNotes) {
                // Clear notes but keep quotes
                await db.run('UPDATE annotations SET note = NULL');
            } else if (!options.includeQuotes) {
                // Clear quotes but keep notes
                await db.run('UPDATE annotations SET quote = NULL');
            }
        }

        // 3. Handle tags
        if (!options.includeTags) {
            await db.run('DELETE FROM article_tag_rels');
            await db.run('DELETE FROM tags');
        }

        // 4. Handle groups
        if (!options.includeGroups) {
            await db.run('DELETE FROM article_group_rels');
            await db.run('DELETE FROM groups');
        }

        // 5. Handle related articles
        if (!options.includeRelatedArticles) {
            await db.run('DELETE FROM article_article_rels');
        }

        // 6. Handle rich edits
        if (!options.includeRichEdits) {
            // For articles with explanationJson
            const articlesWithExplanationJson = await db.all('SELECT id, explanationJson FROM articles WHERE explanationJson IS NOT NULL');
            for (const article of articlesWithExplanationJson) {
                if (article.explanationJson) {
                    const stripped = stripRichFormattingKeepMedia(article.explanationJson);
                    if (stripped) {
                        await db.run('UPDATE articles SET explanationJson = ? WHERE id = ?', [JSON.stringify(stripped), article.id]);
                    } else {
                        await db.run('UPDATE articles SET explanationJson = NULL WHERE id = ?', [article.id]);
                    }
                }
            }
            
            // For articles with textJson
            const articlesWithTextJson = await db.all('SELECT id, textJson FROM articles WHERE textJson IS NOT NULL');
            for (const article of articlesWithTextJson) {
                if (article.textJson) {
                    const stripped = stripRichFormattingKeepMedia(article.textJson);
                    if (stripped) {
                        await db.run('UPDATE articles SET textJson = ? WHERE id = ?', [JSON.stringify(stripped), article.id]);
                    } else {
                        await db.run('UPDATE articles SET textJson = NULL WHERE id = ?', [article.id]);
                    }
                }
            }
            
            // For comments with textJson
            const commentsWithTextJson = await db.all('SELECT id, textJson FROM comments WHERE textJson IS NOT NULL');
            for (const comment of commentsWithTextJson) {
                if (comment.textJson) {
                    const stripped = stripRichFormattingKeepMedia(comment.textJson);
                    if (stripped) {
                        await db.run('UPDATE comments SET textJson = ? WHERE id = ?', [JSON.stringify(stripped), comment.id]);
                    } else {
                        await db.run('UPDATE comments SET textJson = NULL WHERE id = ?', [comment.id]);
                    }
                }
            }
        }

        // 7. Clean up orphaned tags (tags not associated with any article)
        await db.run(`
            DELETE FROM tags 
            WHERE id NOT IN (
                SELECT DISTINCT tagId FROM article_tag_rels
            )
        `);

        // 8. Clean up orphaned groups
        await db.run(`
            DELETE FROM groups 
            WHERE id NOT IN (
                SELECT DISTINCT groupId FROM article_group_rels
            )
        `);

        await db.run('COMMIT');
        
        // Vacuum to reclaim space
        await db.run('VACUUM');
        
    } catch (err) {
        await db.run('ROLLBACK');
        throw err;
    } finally {
        await db.close();
    }
}

async function handleShareArticles(articleIds, options = {}) {
    if (!articleIds || articleIds.length === 0) {
        throw new Error('No article IDs provided for sharing');
    }

    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory'],
    });

    if (result.canceled) {
        console.info('Share articles cancelled');
        return;
    }

    const dateTime = new Date().toISOString().replace(/[:.]/g, '-');
    const exportDir = path.join(result.filePaths[0], `data-share-${dateTime}`);

    try {
        // Create export directory structure
        await fs.ensureDir(exportDir);
        await fs.ensureDir(path.join(exportDir, 'images'));
        await fs.ensureDir(path.join(exportDir, 'audios'));
        await fs.ensureDir(path.join(exportDir, 'videos'));

        // Copy the entire database first
        const sourceDbPath = config.contentDbPath;
        const targetDbPath = path.join(exportDir, 'content.db');
        await fs.copy(sourceDbPath, targetDbPath);

        // Modify the copied database to keep only selected articles and apply options
        await trimDatabaseToArticles(targetDbPath, articleIds, options);

        // Copy only the media files that are still referenced
        await copyReferencedMedia(targetDbPath, exportDir);

        console.info(`Share articles export completed to ${exportDir}. Articles: ${articleIds.length}`);
        return exportDir;
    } catch (err) {
        console.error('Error in DBService handleShareArticles ', err);
        throw err;
    }
}

async function trimDatabaseToArticles(dbPath, articleIds, options = {}) {
    const db = await open({
        filename: dbPath,
        driver: sqlite3.Database
    });

    try {
        await db.run('BEGIN TRANSACTION');

        const idsPlaceholder = articleIds.join(',');

        // Get articles that should be REMOVED (not in the selected list)
        const articlesToRemove = await db.all(
            `SELECT id FROM articles WHERE id NOT IN (${idsPlaceholder})`
        );
        const articleIdsToRemove = articlesToRemove.map(a => a.id);

        if (articleIdsToRemove.length > 0) {
            const removeIdsPlaceholder = articleIdsToRemove.join(',');

            // Remove associated data for unwanted articles
            await db.run(`DELETE FROM comments WHERE articleId IN (${removeIdsPlaceholder})`);
            await db.run(`DELETE FROM annotations WHERE articleId IN (${removeIdsPlaceholder})`);
            await db.run(`DELETE FROM images WHERE articleId IN (${removeIdsPlaceholder})`);
            await db.run(`DELETE FROM audios WHERE articleId IN (${removeIdsPlaceholder})`);
            await db.run(`DELETE FROM videos WHERE articleId IN (${removeIdsPlaceholder})`);
            await db.run(`DELETE FROM article_tag_rels WHERE articleId IN (${removeIdsPlaceholder})`);
            await db.run(`DELETE FROM article_group_rels WHERE articleId IN (${removeIdsPlaceholder})`);
            await db.run(`DELETE FROM article_article_rels WHERE articleId IN (${removeIdsPlaceholder}) OR relatedArticleId IN (${removeIdsPlaceholder})`);

            // Remove the unwanted articles themselves
            await db.run(`DELETE FROM articles WHERE id IN (${removeIdsPlaceholder})`);
        }

        // Apply export options to remaining articles

        // Always strip rich text formatting (highlights, links, etc.) as they are personal edits
        const articlesForStripping = await db.all('SELECT id, explanationJson, textJson, explanationTiptapJson, textTiptapJson FROM articles');
        for (const article of articlesForStripping) {
            if (article.explanationJson) {
                const stripped = stripRichFormattingKeepMedia(article.explanationJson);
                if (stripped) {
                    await db.run('UPDATE articles SET explanationJson = ? WHERE id = ?', [JSON.stringify(stripped), article.id]);
                }
            }
            if (article.textJson) {
                const stripped = stripRichFormattingKeepMedia(article.textJson);
                if (stripped) {
                    await db.run('UPDATE articles SET textJson = ? WHERE id = ?', [JSON.stringify(stripped), article.id]);
                }
            }
            if (article.explanationTiptapJson) {
                const stripped = stripRichFormattingKeepMediaTiptap(article.explanationTiptapJson);
                if (stripped) {
                    await db.run('UPDATE articles SET explanationTiptapJson = ? WHERE id = ?', [JSON.stringify(stripped), article.id]);
                }
            }
            if (article.textTiptapJson) {
                const stripped = stripRichFormattingKeepMediaTiptap(article.textTiptapJson);
                if (stripped) {
                    await db.run('UPDATE articles SET textTiptapJson = ? WHERE id = ?', [JSON.stringify(stripped), article.id]);
                }
            }
        }
        const commentsForStripping = await db.all('SELECT id, textJson, tiptapTextJson FROM comments WHERE textJson IS NOT NULL OR tiptapTextJson IS NOT NULL');
        for (const comment of commentsForStripping) {
            if (comment.textJson) {
                const stripped = stripRichFormattingKeepMedia(comment.textJson);
                if (stripped) {
                    await db.run('UPDATE comments SET textJson = ? WHERE id = ?', [JSON.stringify(stripped), comment.id]);
                }
            }
            if (comment.tiptapTextJson) {
                const stripped = stripRichFormattingKeepMediaTiptap(comment.tiptapTextJson);
                if (stripped) {
                    await db.run('UPDATE comments SET tiptapTextJson = ? WHERE id = ?', [JSON.stringify(stripped), comment.id]);
                }
            }
        }

        // Also strip personal edits (highlights, article links/quotes, anchors)
        // from the raw HTML columns so they don't leak if consumers fall back to
        // rendering the HTML instead of the JSON.
        const articlesForHtmlStripping = await db.all('SELECT id, explanation, text FROM articles WHERE explanation IS NOT NULL OR text IS NOT NULL');
        for (const article of articlesForHtmlStripping) {
            if (article.explanation) {
                const cleaned = await stripPersonalEditsFromHtml(article.explanation);
                if (cleaned !== null) {
                    await db.run('UPDATE articles SET explanation = ? WHERE id = ?', [cleaned, article.id]);
                }
            }
            if (article.text) {
                const cleaned = await stripPersonalEditsFromHtml(article.text);
                if (cleaned !== null) {
                    await db.run('UPDATE articles SET text = ? WHERE id = ?', [cleaned, article.id]);
                }
            }
        }
        const commentsForHtmlStripping = await db.all('SELECT id, text FROM comments WHERE text IS NOT NULL');
        for (const comment of commentsForHtmlStripping) {
            const cleaned = await stripPersonalEditsFromHtml(comment.text);
            if (cleaned !== null) {
                await db.run('UPDATE comments SET text = ? WHERE id = ?', [cleaned, comment.id]);
            }
        }

        // Handle explanation option
        if (options.explanation === false) {
            await db.run('UPDATE articles SET explanation = NULL, explanationJson = NULL, explanationTiptapJson = NULL');
        }

        // Handle mainText option
        if (options.mainText === false) {
            await db.run('UPDATE articles SET text = NULL, textJson = NULL, textTiptapJson = NULL');
        }

        // Handle comment option
        if (options.comment === false) {
            await db.run('DELETE FROM comments');
        }

        // Handle media options per type. Each deselected type drops its own
        // rows and scrubs its now-dangling nodes from every body
        // representation (HTML / Draft / Tiptap), in both articles and
        // comments. Audio and video are independent of images.
        const excludedMediaNodeTypes = new Set();
        if (options.images === false) { await db.run('DELETE FROM images'); excludedMediaNodeTypes.add('imageNode'); }
        if (options.audios === false) { await db.run('DELETE FROM audios'); excludedMediaNodeTypes.add('audioNode'); }
        if (options.videos === false) { await db.run('DELETE FROM videos'); excludedMediaNodeTypes.add('videoNode'); }

        if (excludedMediaNodeTypes.size > 0) {
            const articles = await db.all('SELECT id, explanation, text, explanationJson, textJson, explanationTiptapJson, textTiptapJson FROM articles');
            for (const article of articles) {
                // HTML fields: drop elements tagged with the excluded media type.
                if (article.explanation) {
                    const cleaned = await stripMediaFromHtml(article.explanation, excludedMediaNodeTypes);
                    if (cleaned !== article.explanation) {
                        await db.run('UPDATE articles SET explanation = ? WHERE id = ?', [cleaned, article.id]);
                    }
                }
                if (article.text) {
                    const cleaned = await stripMediaFromHtml(article.text, excludedMediaNodeTypes);
                    if (cleaned !== article.text) {
                        await db.run('UPDATE articles SET text = ? WHERE id = ?', [cleaned, article.id]);
                    }
                }
                // Draft.js fields: keep media (only personal formatting goes),
                // then remove just the excluded media atomic blocks.
                if (article.explanationJson) {
                    const stripped = stripRichFormattingKeepMedia(article.explanationJson);
                    if (stripped) {
                        const cleared = stripMediaFromDraftRaw(stripped, excludedMediaNodeTypes);
                        await db.run('UPDATE articles SET explanationJson = ? WHERE id = ?', [JSON.stringify(cleared), article.id]);
                    }
                }
                if (article.textJson) {
                    const stripped = stripRichFormattingKeepMedia(article.textJson);
                    if (stripped) {
                        const cleared = stripMediaFromDraftRaw(stripped, excludedMediaNodeTypes);
                        await db.run('UPDATE articles SET textJson = ? WHERE id = ?', [JSON.stringify(cleared), article.id]);
                    }
                }
                // Tiptap fields: same idea — strip personal marks, then drop
                // only the excluded media nodes.
                if (article.explanationTiptapJson) {
                    const stripped = stripRichFormattingKeepMediaTiptap(article.explanationTiptapJson);
                    if (stripped) {
                        const cleared = stripMediaFromTiptapDoc(stripped, excludedMediaNodeTypes);
                        await db.run('UPDATE articles SET explanationTiptapJson = ? WHERE id = ?', [JSON.stringify(cleared), article.id]);
                    }
                }
                if (article.textTiptapJson) {
                    const stripped = stripRichFormattingKeepMediaTiptap(article.textTiptapJson);
                    if (stripped) {
                        const cleared = stripMediaFromTiptapDoc(stripped, excludedMediaNodeTypes);
                        await db.run('UPDATE articles SET textTiptapJson = ? WHERE id = ?', [JSON.stringify(cleared), article.id]);
                    }
                }
            }

            // Comments embed media too — scrub them with the same rules.
            const commentsWithMedia = await db.all('SELECT id, text, textJson, tiptapTextJson FROM comments');
            for (const comment of commentsWithMedia) {
                if (comment.text) {
                    const cleaned = await stripMediaFromHtml(comment.text, excludedMediaNodeTypes);
                    if (cleaned !== comment.text) {
                        await db.run('UPDATE comments SET text = ? WHERE id = ?', [cleaned, comment.id]);
                    }
                }
                if (comment.textJson) {
                    const cleared = stripMediaFromDraftRaw(comment.textJson, excludedMediaNodeTypes);
                    await db.run('UPDATE comments SET textJson = ? WHERE id = ?', [typeof cleared === 'string' ? cleared : JSON.stringify(cleared), comment.id]);
                }
                if (comment.tiptapTextJson) {
                    const cleared = stripMediaFromTiptapDoc(comment.tiptapTextJson, excludedMediaNodeTypes);
                    await db.run('UPDATE comments SET tiptapTextJson = ? WHERE id = ?', [typeof cleared === 'string' ? cleared : JSON.stringify(cleared), comment.id]);
                }
            }
        }

        // Handle notes option (annotations)
        if (options.notes === false) {
            await db.run('DELETE FROM annotations');
        }

        // Handle tags option
        if (options.tags === false) {
            await db.run('DELETE FROM article_tag_rels');
            await db.run('DELETE FROM tags');
        }

        // Handle relatedArticles option
        if (options.relatedArticles === false) {
            await db.run('DELETE FROM article_article_rels');
        }

        // Handle collections (groups) option
        if (options.collections === false) {
            await db.run('DELETE FROM article_group_rels');
            await db.run('DELETE FROM groups');
        }

        // Clean up orphaned owners (owners not associated with any remaining article or comment)
        await db.run(`
            DELETE FROM owners 
            WHERE id NOT IN (
                SELECT DISTINCT ownerId FROM articles WHERE ownerId IS NOT NULL
                UNION
                SELECT DISTINCT ownerId FROM comments WHERE ownerId IS NOT NULL
            )
        `);

        // Clean up orphaned categories
        await db.run(`
            DELETE FROM categories 
            WHERE id NOT IN (
                SELECT DISTINCT categoryId FROM articles WHERE categoryId IS NOT NULL
            )
        `);

        // Clean up orphaned tags
        await db.run(`
            DELETE FROM tags 
            WHERE id NOT IN (
                SELECT DISTINCT tagId FROM article_tag_rels
            )
        `);

        // Clean up orphaned groups
        await db.run(`
            DELETE FROM groups 
            WHERE id NOT IN (
                SELECT DISTINCT groupId FROM article_group_rels
            )
        `);

        // Clean up lookups (not needed for sharing)
        await db.run('DELETE FROM lookups');

        await db.run('COMMIT');

        // Vacuum to reclaim space
        await db.run('VACUUM');

    } catch (err) {
        await db.run('ROLLBACK');
        throw err;
    } finally {
        await db.close();
    }
}

async function handleMergeImport() {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory'],
    });

    if (result.canceled) {
        console.info('Merge import cancelled');
        return;
    }

    const sourceDir = result.filePaths[0];
    const sourceDbPath = path.join(sourceDir, 'content.db');

    // Validate source directory
    if (!await fs.pathExists(sourceDbPath)) {
        throw new Error('Selected folder does not contain a content.db file');
    }

    console.info('Merge importing database from ', sourceDir);

    try {
        // Backup current db before merging
        await handleBackup();

        // Stop Sequelize to release DB lock
        await stopSequelize();

        // Open source DB (read-only)
        const sourceDb = await open({
            filename: sourceDbPath,
            driver: sqlite3.Database
        });

        // Open active DB for writing
        const activeDb = await open({
            filename: config.contentDbPath,
            driver: sqlite3.Database
        });

        // Track old path -> new path for media files so each import gets unique filenames
        const mediaFileCopyMap = { images: {}, audios: {}, videos: {} };

        try {
            // Read all source data into memory
            const sourceOwners = await sourceDb.all('SELECT * FROM owners');
            const sourceCategories = await sourceDb.all('SELECT * FROM categories');
            const sourceTags = await sourceDb.all('SELECT * FROM tags');
            const sourceGroups = await sourceDb.all('SELECT * FROM groups');
            const sourceArticles = await sourceDb.all('SELECT * FROM articles');
            const sourceComments = await sourceDb.all('SELECT * FROM comments');
            const sourceImages = await sourceDb.all('SELECT * FROM images');
            const sourceAudios = await sourceDb.all('SELECT * FROM audios');
            const sourceVideos = await sourceDb.all('SELECT * FROM videos');
            const sourceAnnotations = await sourceDb.all('SELECT * FROM annotations');
            const sourceArticleTagRels = await sourceDb.all('SELECT * FROM article_tag_rels');
            const sourceArticleGroupRels = await sourceDb.all('SELECT * FROM article_group_rels');
            const sourceArticleArticleRels = await sourceDb.all('SELECT * FROM article_article_rels');

            // ID mapping tables: sourceId -> targetId
            const ownerIdMap = {};
            const categoryIdMap = {};
            const tagIdMap = {};
            const groupIdMap = {};
            const articleIdMap = {};
            const commentIdMap = {};
            const imageIdMap = {};
            const audioIdMap = {};
            const videoIdMap = {};

            await activeDb.run('BEGIN TRANSACTION');

            // --- 1. Owners (dedup by name) ---
            const existingOwners = await activeDb.all('SELECT id, name FROM owners');
            const existingOwnersByName = {};
            for (const o of existingOwners) {
                existingOwnersByName[o.name] = o.id;
            }
            for (const owner of sourceOwners) {
                if (owner.name && existingOwnersByName[owner.name] !== undefined) {
                    ownerIdMap[owner.id] = existingOwnersByName[owner.name];
                } else {
                    const result = await activeDb.run(
                        'INSERT INTO owners (name, ordering, field1, field2, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
                        [owner.name, owner.ordering, owner.field1, owner.field2, owner.createdAt, owner.updatedAt]
                    );
                    ownerIdMap[owner.id] = result.lastID;
                    if (owner.name) {
                        existingOwnersByName[owner.name] = result.lastID;
                    }
                }
            }

            // --- 2. Categories (dedup by name) ---
            const existingCategories = await activeDb.all('SELECT id, name FROM categories');
            const existingCategoriesByName = {};
            for (const c of existingCategories) {
                existingCategoriesByName[c.name] = c.id;
            }
            for (const cat of sourceCategories) {
                if (cat.name && existingCategoriesByName[cat.name] !== undefined) {
                    categoryIdMap[cat.id] = existingCategoriesByName[cat.name];
                } else {
                    const result = await activeDb.run(
                        'INSERT INTO categories (name, color, ordering, field1, field2, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
                        [cat.name, cat.color, cat.ordering, cat.field1, cat.field2, cat.createdAt, cat.updatedAt]
                    );
                    categoryIdMap[cat.id] = result.lastID;
                    if (cat.name) {
                        existingCategoriesByName[cat.name] = result.lastID;
                    }
                }
            }

            // --- 3. Tags (dedup by name, unique constraint) ---
            const existingTags = await activeDb.all('SELECT id, name FROM tags');
            const existingTagsByName = {};
            for (const t of existingTags) {
                existingTagsByName[t.name] = t.id;
            }
            for (const tag of sourceTags) {
                if (tag.name && existingTagsByName[tag.name] !== undefined) {
                    tagIdMap[tag.id] = existingTagsByName[tag.name];
                } else {
                    const result = await activeDb.run(
                        'INSERT INTO tags (name, ordering, field1, field2, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
                        [tag.name, tag.ordering, tag.field1, tag.field2, tag.createdAt, tag.updatedAt]
                    );
                    tagIdMap[tag.id] = result.lastID;
                    if (tag.name) {
                        existingTagsByName[tag.name] = result.lastID;
                    }
                }
            }

            // --- 4. Groups (dedup by name, unique constraint) ---
            const existingGroups = await activeDb.all('SELECT id, name FROM groups');
            const existingGroupsByName = {};
            for (const g of existingGroups) {
                existingGroupsByName[g.name] = g.id;
            }
            for (const group of sourceGroups) {
                if (group.name && existingGroupsByName[group.name] !== undefined) {
                    groupIdMap[group.id] = existingGroupsByName[group.name];
                } else {
                    const result = await activeDb.run(
                        'INSERT INTO groups (name, ordering, field1, field2, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
                        [group.name, group.ordering, group.field1, group.field2, group.createdAt, group.updatedAt]
                    );
                    groupIdMap[group.id] = result.lastID;
                    if (group.name) {
                        existingGroupsByName[group.name] = result.lastID;
                    }
                }
            }

            // --- 5. Articles (always insert new, remap ownerId & categoryId) ---
            for (const article of sourceArticles) {
                const newOwnerId = article.ownerId ? ownerIdMap[article.ownerId] || null : null;
                const newCategoryId = article.categoryId ? categoryIdMap[article.categoryId] || null : null;
                const result = await activeDb.run(
                    `INSERT INTO articles (title, date, number, date2, number2, ordering, explanation, explanationJson, explanationTiptapJson,
                        text, textJson, textTiptapJson, code, isEditable, isDateUncertain, isStarred, isPublished, isDeleted, isArchived,
                        isDraft, isHidden, isProtected, isFeatured, isPinned, isPrivate, isRead,
                        field1, field2, field3, ownerId, categoryId, createdAt, updatedAt)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [article.title, article.date, article.number, article.date2, article.number2,
                        article.ordering, article.explanation, article.explanationJson, article.explanationTiptapJson,
                        article.text, article.textJson, article.textTiptapJson, article.code,
                        article.isEditable, article.isDateUncertain, article.isStarred, article.isPublished,
                        article.isDeleted, article.isArchived, article.isDraft, article.isHidden,
                        article.isProtected, article.isFeatured, article.isPinned, article.isPrivate, article.isRead,
                        article.field1, article.field2, article.field3,
                        newOwnerId, newCategoryId,
                        article.createdAt, article.updatedAt]
                );
                articleIdMap[article.id] = result.lastID;
            }

            // --- 6. Comments (remap articleId & ownerId, track id mapping) ---
            for (const comment of sourceComments) {
                const newArticleId = comment.articleId ? articleIdMap[comment.articleId] || null : null;
                const newOwnerId = comment.ownerId ? ownerIdMap[comment.ownerId] || null : null;
                const cmtResult = await activeDb.run(
                    `INSERT INTO comments (date, text, textJson, tiptapTextJson, ordering, field1, field2, articleId, ownerId, createdAt, updatedAt)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [comment.date, comment.text, comment.textJson, comment.tiptapTextJson, comment.ordering,
                        comment.field1, comment.field2, newArticleId, newOwnerId,
                        comment.createdAt, comment.updatedAt]
                );
                commentIdMap[comment.id] = cmtResult.lastID;
            }

            // --- 7. Images (remap articleId, track id mapping, generate uuid path) ---
            for (const image of sourceImages) {
                const newArticleId = image.articleId ? articleIdMap[image.articleId] || null : null;
                const mediaUuid = image.uuid || uuidv7();
                const newPath = buildMediaRelPath(mediaUuid, {
                    name: image.name,
                    type: image.type,
                    path: image.path,
                });
                if (image.path) {
                    mediaFileCopyMap.images[image.path] = newPath;
                }
                const imgResult = await activeDb.run(
                    `INSERT INTO images (uuid, name, type, path, size, description, ordering, field1, field2, articleId, createdAt, updatedAt)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [mediaUuid, image.name, image.type, newPath, image.size, image.description,
                        image.ordering, image.field1, image.field2, newArticleId,
                        image.createdAt, image.updatedAt]
                );
                imageIdMap[image.id] = imgResult.lastID;
            }

            // --- 8. Audios (remap articleId, track id mapping, generate uuid path) ---
            for (const audio of sourceAudios) {
                const newArticleId = audio.articleId ? articleIdMap[audio.articleId] || null : null;
                const mediaUuid = audio.uuid || uuidv7();
                const newPath = buildMediaRelPath(mediaUuid, {
                    name: audio.name,
                    type: audio.type,
                    path: audio.path,
                });
                if (audio.path) {
                    mediaFileCopyMap.audios[audio.path] = newPath;
                }
                const audResult = await activeDb.run(
                    `INSERT INTO audios (uuid, name, type, path, size, description, duration, ordering, field1, field2, articleId, createdAt, updatedAt)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [mediaUuid, audio.name, audio.type, newPath, audio.size, audio.description,
                        audio.duration, audio.ordering, audio.field1, audio.field2, newArticleId,
                        audio.createdAt, audio.updatedAt]
                );
                audioIdMap[audio.id] = audResult.lastID;
            }

            // --- 9. Videos (remap articleId, track id mapping, generate uuid path) ---
            for (const video of sourceVideos) {
                const newArticleId = video.articleId ? articleIdMap[video.articleId] || null : null;
                const mediaUuid = video.uuid || uuidv7();
                const newPath = buildMediaRelPath(mediaUuid, {
                    name: video.name,
                    type: video.type,
                    path: video.path,
                });
                if (video.path) {
                    mediaFileCopyMap.videos[video.path] = newPath;
                }
                const vidResult = await activeDb.run(
                    `INSERT INTO videos (uuid, name, type, path, size, description, duration, width, height, ordering, field1, field2, articleId, createdAt, updatedAt)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [mediaUuid, video.name, video.type, newPath, video.size, video.description,
                        video.duration, video.width, video.height, video.ordering,
                        video.field1, video.field2, newArticleId,
                        video.createdAt, video.updatedAt]
                );
                videoIdMap[video.id] = vidResult.lastID;
            }

            // --- 10. Annotations (remap articleId) ---
            for (const annotation of sourceAnnotations) {
                const newArticleId = annotation.articleId ? articleIdMap[annotation.articleId] || null : null;
                await activeDb.run(
                    `INSERT INTO annotations (quote, note, ordering, field1, field2, articleId, createdAt, updatedAt)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [annotation.quote, annotation.note, annotation.ordering,
                        annotation.field1, annotation.field2, newArticleId,
                        annotation.createdAt, annotation.updatedAt]
                );
            }

            // --- 11. article_tag_rels (remap articleId & tagId) ---
            for (const rel of sourceArticleTagRels) {
                const newArticleId = rel.articleId ? articleIdMap[rel.articleId] : null;
                const newTagId = rel.tagId ? tagIdMap[rel.tagId] : null;
                if (newArticleId && newTagId) {
                    // Check for duplicate before inserting
                    const existing = await activeDb.get(
                        'SELECT 1 FROM article_tag_rels WHERE articleId = ? AND tagId = ?',
                        [newArticleId, newTagId]
                    );
                    if (!existing) {
                        await activeDb.run(
                            'INSERT INTO article_tag_rels (articleId, tagId, tagOrdering, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
                            [newArticleId, newTagId, rel.tagOrdering, rel.createdAt, rel.updatedAt]
                        );
                    }
                }
            }

            // --- 12. article_group_rels (remap articleId & groupId) ---
            for (const rel of sourceArticleGroupRels) {
                const newArticleId = rel.articleId ? articleIdMap[rel.articleId] : null;
                const newGroupId = rel.groupId ? groupIdMap[rel.groupId] : null;
                if (newArticleId && newGroupId) {
                    const existing = await activeDb.get(
                        'SELECT 1 FROM article_group_rels WHERE articleId = ? AND groupId = ?',
                        [newArticleId, newGroupId]
                    );
                    if (!existing) {
                        await activeDb.run(
                            'INSERT INTO article_group_rels (articleId, groupId, groupOrdering, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
                            [newArticleId, newGroupId, rel.groupOrdering, rel.createdAt, rel.updatedAt]
                        );
                    }
                }
            }

            // --- 13. article_article_rels (remap articleId & relatedArticleId) ---
            for (const rel of sourceArticleArticleRels) {
                const newArticleId = rel.articleId ? articleIdMap[rel.articleId] : null;
                const newRelatedArticleId = rel.relatedArticleId ? articleIdMap[rel.relatedArticleId] : null;
                if (newArticleId && newRelatedArticleId) {
                    const existing = await activeDb.get(
                        'SELECT 1 FROM article_article_rels WHERE articleId = ? AND relatedArticleId = ?',
                        [newArticleId, newRelatedArticleId]
                    );
                    if (!existing) {
                        await activeDb.run(
                            'INSERT INTO article_article_rels (articleId, relatedArticleId, relatedArticleOrdering, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
                            [newArticleId, newRelatedArticleId, rel.relatedArticleOrdering, rel.createdAt, rel.updatedAt]
                        );
                    }
                }
            }

            // --- 14. Update media IDs and paths in rich-text JSON content ---
            // Both Draft.js (entityMap) and Tiptap (videoNode/imageNode/audioNode attrs) reference
            // media records by their `id` and `path` fields. Since media records got new IDs and
            // paths in the destination DB, we need to rewrite those references in both formats.
            const mediaIdMaps = { IMAGE: imageIdMap, AUDIO: audioIdMap, VIDEO: videoIdMap };

            for (const sourceArticle of sourceArticles) {
                const newArticleId = articleIdMap[sourceArticle.id];

                // Update explanationJson (Draft)
                if (sourceArticle.explanationJson) {
                    const updatedJson = remapMediaIdsInDraftJson(sourceArticle.explanationJson, mediaIdMaps, mediaFileCopyMap);
                    if (updatedJson) {
                        await activeDb.run(
                            'UPDATE articles SET explanationJson = ? WHERE id = ?',
                            [updatedJson, newArticleId]
                        );
                    }
                }

                // Update textJson (Draft)
                if (sourceArticle.textJson) {
                    const updatedJson = remapMediaIdsInDraftJson(sourceArticle.textJson, mediaIdMaps, mediaFileCopyMap);
                    if (updatedJson) {
                        await activeDb.run(
                            'UPDATE articles SET textJson = ? WHERE id = ?',
                            [updatedJson, newArticleId]
                        );
                    }
                }

                // Update explanationTiptapJson (Tiptap)
                if (sourceArticle.explanationTiptapJson) {
                    const updatedJson = remapMediaIdsInTiptapJson(sourceArticle.explanationTiptapJson, mediaIdMaps, mediaFileCopyMap);
                    if (updatedJson) {
                        await activeDb.run(
                            'UPDATE articles SET explanationTiptapJson = ? WHERE id = ?',
                            [updatedJson, newArticleId]
                        );
                    }
                }

                // Update textTiptapJson (Tiptap)
                if (sourceArticle.textTiptapJson) {
                    const updatedJson = remapMediaIdsInTiptapJson(sourceArticle.textTiptapJson, mediaIdMaps, mediaFileCopyMap);
                    if (updatedJson) {
                        await activeDb.run(
                            'UPDATE articles SET textTiptapJson = ? WHERE id = ?',
                            [updatedJson, newArticleId]
                        );
                    }
                }

                // Update explanation HTML — rewrite embedded media <div data-type=...> refs
                if (sourceArticle.explanation) {
                    const updatedHtml = await remapMediaRefsInHtml(sourceArticle.explanation, mediaIdMaps, mediaFileCopyMap);
                    if (updatedHtml !== null) {
                        await activeDb.run(
                            'UPDATE articles SET explanation = ? WHERE id = ?',
                            [updatedHtml, newArticleId]
                        );
                    }
                }

                // Update text HTML — rewrite embedded media <div data-type=...> refs
                if (sourceArticle.text) {
                    const updatedHtml = await remapMediaRefsInHtml(sourceArticle.text, mediaIdMaps, mediaFileCopyMap);
                    if (updatedHtml !== null) {
                        await activeDb.run(
                            'UPDATE articles SET text = ? WHERE id = ?',
                            [updatedHtml, newArticleId]
                        );
                    }
                }
            }

            // Also update comment textJson / tiptapTextJson / text HTML fields
            for (const sourceComment of sourceComments) {
                const newCommentId = commentIdMap[sourceComment.id];
                if (!newCommentId) continue;

                if (sourceComment.textJson) {
                    const updatedJson = remapMediaIdsInDraftJson(sourceComment.textJson, mediaIdMaps, mediaFileCopyMap);
                    if (updatedJson) {
                        await activeDb.run(
                            'UPDATE comments SET textJson = ? WHERE id = ?',
                            [updatedJson, newCommentId]
                        );
                    }
                }

                if (sourceComment.tiptapTextJson) {
                    const updatedJson = remapMediaIdsInTiptapJson(sourceComment.tiptapTextJson, mediaIdMaps, mediaFileCopyMap);
                    if (updatedJson) {
                        await activeDb.run(
                            'UPDATE comments SET tiptapTextJson = ? WHERE id = ?',
                            [updatedJson, newCommentId]
                        );
                    }
                }

                if (sourceComment.text) {
                    const updatedHtml = await remapMediaRefsInHtml(sourceComment.text, mediaIdMaps, mediaFileCopyMap);
                    if (updatedHtml !== null) {
                        await activeDb.run(
                            'UPDATE comments SET text = ? WHERE id = ?',
                            [updatedHtml, newCommentId]
                        );
                    }
                }
            }

            await activeDb.run('COMMIT');

            console.info(`Merge import DB operations completed. Articles imported: ${sourceArticles.length}`);

        } catch (err) {
            try { await activeDb.run('ROLLBACK'); } catch (rollbackErr) { console.error('Rollback failed:', rollbackErr); }
            throw err;
        } finally {
            await sourceDb.close();
            await activeDb.close();
        }

        // Copy media files with new unique names (outside transaction - file system operations)
        const activeDir = path.dirname(config.contentDbPath);
        await copyMediaFilesWithRename(sourceDir, activeDir, 'images', mediaFileCopyMap.images);
        await copyMediaFilesWithRename(sourceDir, activeDir, 'audios', mediaFileCopyMap.audios);
        await copyMediaFilesWithRename(sourceDir, activeDir, 'videos', mediaFileCopyMap.videos);

        // Restart Sequelize
        let retries = 3;
        while (retries > 0) {
            try {
                await startSequelize();
                console.info('Database connection verified after merge import');
                break;
            } catch (err) {
                retries--;
                if (retries === 0) {
                    console.error('Failed to restart database after all retries');
                    throw err;
                }
                console.warn(`Database connection failed, retrying... (${retries} attempts left)`);
                await new Promise(resolve => setTimeout(resolve, 500));
            }
        }

        console.info(`Merge import completed from ${sourceDir}`);
        return sourceDir;

    } catch (err) {
        console.error('Error in DBService handleMergeImport ', err);
        throw err;
    }
}

async function copyMediaFiles(sourceDir, activeDir, mediaType) {
    const sourceMediaDir = path.join(sourceDir, mediaType);
    const targetMediaDir = path.join(activeDir, mediaType);

    if (!await fs.pathExists(sourceMediaDir)) {
        return;
    }

    await fs.ensureDir(targetMediaDir);

    const files = await fs.readdir(sourceMediaDir);
    for (const file of files) {
        const sourcePath = path.join(sourceMediaDir, file);
        const targetPath = path.join(targetMediaDir, file);
        // Skip if file already exists (same filename = same file from shared export)
        if (!await fs.pathExists(targetPath)) {
            const stat = await fs.stat(sourcePath);
            if (stat.isFile()) {
                await fs.copy(sourcePath, targetPath);
            }
        }
    }
}

async function copyMediaFilesWithRename(sourceDir, activeDir, mediaType, pathMap) {
    const sourceMediaDir = path.join(sourceDir, mediaType);
    const targetMediaDir = path.join(activeDir, mediaType);

    if (!await fs.pathExists(sourceMediaDir)) {
        return;
    }

    await fs.ensureDir(targetMediaDir);

    for (const [oldPath, newPath] of Object.entries(pathMap)) {
        const sourcePath = path.join(sourceMediaDir, path.basename(oldPath));
        const targetPath = path.join(targetMediaDir, newPath);
        if (await fs.pathExists(sourcePath)) {
            await fs.copy(sourcePath, targetPath);
        }
    }
}

async function copyReferencedMedia(dbPath, exportDir) {
    const db = await open({
        filename: dbPath,
        driver: sqlite3.Database
    });

    try {
        const sourceDir = path.dirname(config.contentDbPath);
        
        // Get all image paths
        const images = await db.all('SELECT path FROM images');
        for (const img of images) {
            if (img.path) {
                const sourcePath = path.join(sourceDir, 'images', path.basename(img.path));
                const targetPath = path.join(exportDir, 'images', path.basename(img.path));
                if (await fs.pathExists(sourcePath)) {
                    await fs.copy(sourcePath, targetPath);
                }
            }
        }
        
        // Get all audio paths
        const audios = await db.all('SELECT path FROM audios');
        for (const audio of audios) {
            if (audio.path) {
                const sourcePath = path.join(sourceDir, 'audios', path.basename(audio.path));
                const targetPath = path.join(exportDir, 'audios', path.basename(audio.path));
                if (await fs.pathExists(sourcePath)) {
                    await fs.copy(sourcePath, targetPath);
                }
            }
        }
        
        // Get all video paths
        const videos = await db.all('SELECT path FROM videos');
        for (const video of videos) {
            if (video.path) {
                const sourcePath = path.join(sourceDir, 'videos', path.basename(video.path));
                const targetPath = path.join(exportDir, 'videos', path.basename(video.path));
                if (await fs.pathExists(sourcePath)) {
                    await fs.copy(sourcePath, targetPath);
                }
            }
        }
        
    } finally {
        await db.close();
    }
}

// ---------------------------------------------------------------------------
// REMOVE-IN-LATER-RELEASE: one-shot date normalization migration.
// Rewrites every article.date / article.date2 to local-noon of its current
// local calendar day, fixing rows that were stored at arbitrary times (UTC
// midnight from inline edits, or local-current-time from AddArticleModal,
// which could land in a different UTC day than the screen showed).
//
// Safe by construction: getFullYear/getMonth/getDate use the same local
// interpretation as toLocaleDateString, so no row will visually change day.
// Idempotent: re-running on already-noon-local rows is a no-op.
//
// Once shipped and confirmed run on every active install, delete:
//   - the runStartupMigrations / backfillDatesToLocalNoonOnce functions below
//   - the toLocalNoon import at the top of this file
//   - the runStartupMigrations call in backend/main.js
//   - the `dates_normalized_to_local_noon_v1` row from the lookup table
// ---------------------------------------------------------------------------
async function runStartupMigrations() {
    try {
        await backfillDatesToLocalNoonOnce();
    } catch (err) {
        console.error('[date-normalization] migration failed:', err);
    }
    try {
        await migrateMediaPathsToUuidOnce();
    } catch (err) {
        console.error('[media-path-migration] migration failed:', err);
    }
    try {
        await relinkEmbeddedMediaOnce();
    } catch (err) {
        console.error('[media-id-relink] migration failed:', err);
    }
}

async function backfillDatesToLocalNoonOnce() {
    const FLAG = 'dates_normalized_to_local_noon_v1';
    const Lookup = sequelize.models.lookup;

    const existing = await Lookup.findOne({ where: { label: FLAG } });
    if (existing && existing.value === true) return;

    console.info('[date-normalization] starting one-time backfill...');

    try {
        const backupPath = await handleBackup();
        console.info(`[date-normalization] pre-migration backup at ${backupPath}`);
    } catch (e) {
        console.error('[date-normalization] backup failed; aborting migration:', e);
        return;
    }

    await sequelize.transaction(async (t) => {
        const articles = await sequelize.models.article.findAll({
            attributes: ['id', 'date', 'date2'],
            transaction: t,
        });

        let changed = 0;
        for (const a of articles) {
            const updates = {};
            if (a.date)  updates.date  = toLocalNoon(a.date);
            if (a.date2) updates.date2 = toLocalNoon(a.date2);
            if (Object.keys(updates).length) {
                await a.update(updates, { silent: true, hooks: false, transaction: t });
                changed++;
            }
        }

        await Lookup.upsert(
            { label: FLAG, value: true },
            { transaction: t }
        );
        console.info(`[date-normalization] processed ${articles.length} rows, rewrote ${changed}`);
    });
}

async function migrateMediaPathsToUuidOnce() {
    const FLAG = 'media_paths_migrated_to_uuid_v1';
    const Lookup = sequelize.models.lookup;

    const existing = await Lookup.findOne({ where: { label: FLAG } });
    if (existing && existing.value === true) return;

    console.info('[media-path-migration] starting one-time backfill...');

    try {
        const backupPath = await handleBackup();
        console.info(`[media-path-migration] pre-migration backup at ${backupPath}`);
    } catch (e) {
        console.error('[media-path-migration] backup failed; aborting migration:', e);
        return;
    }

    const mediaEntities = [
        { modelName: 'image', folderKey: 'imagesFolderPath' },
        { modelName: 'audio', folderKey: 'audiosFolderPath' },
        { modelName: 'video', folderKey: 'videosFolderPath' },
    ];

    await sequelize.transaction(async (t) => {
        const pathMap = new Map();
        let filesRenamed = 0;
        let rowsUpdated = 0;

        for (const { modelName, folderKey } of mediaEntities) {
            const Model = sequelize.models[modelName];
            const folder = config[folderKey];
            const rows = await Model.findAll({ transaction: t });

            for (const row of rows) {
                if (!row.uuid) {
                    console.warn(`[media-path-migration] ${modelName} id=${row.id} has no uuid; skipping`);
                    continue;
                }

                const newPath = buildMediaRelPath(row.uuid, {
                    name: row.name,
                    type: row.type,
                    path: row.path,
                });
                const oldPath = row.path;
                if (!oldPath || oldPath === newPath) continue;

                const oldAbs = path.join(folder, oldPath);
                const newAbs = path.join(folder, newPath);
                const oldExists = await fs.pathExists(oldAbs);
                const newExists = await fs.pathExists(newAbs);

                if (oldExists) {
                    await fs.rename(oldAbs, newAbs);
                    filesRenamed++;
                } else if (!newExists) {
                    console.warn(
                        `[media-path-migration] missing file for ${modelName} id=${row.id}: ${oldPath}`
                    );
                }

                await Model.update(
                    { path: newPath },
                    { where: { id: row.id }, hooks: false, transaction: t }
                );
                pathMap.set(oldPath, newPath);
                rowsUpdated++;
            }
        }

        if (pathMap.size > 0) {
            const articles = await sequelize.models.article.findAll({
                attributes: ['id', 'text', 'explanation', 'textTiptapJson', 'explanationTiptapJson'],
                transaction: t,
            });
            let articlesChanged = 0;
            for (const article of articles) {
                const updates = {};
                if (article.text) {
                    const r = await rewriteHtmlMediaPaths(article.text, pathMap);
                    if (r.changed) updates.text = r.html;
                }
                if (article.explanation) {
                    const r = await rewriteHtmlMediaPaths(article.explanation, pathMap);
                    if (r.changed) updates.explanation = r.html;
                }
                if (article.textTiptapJson) {
                    const r = rewriteTiptapMediaPaths(article.textTiptapJson, pathMap);
                    if (r.changed) updates.textTiptapJson = r.doc;
                }
                if (article.explanationTiptapJson) {
                    const r = rewriteTiptapMediaPaths(article.explanationTiptapJson, pathMap);
                    if (r.changed) updates.explanationTiptapJson = r.doc;
                }
                if (Object.keys(updates).length) {
                    await sequelize.models.article.update(
                        updates,
                        { where: { id: article.id }, hooks: false, transaction: t }
                    );
                    articlesChanged++;
                }
            }

            const comments = await sequelize.models.comment.findAll({
                attributes: ['id', 'text', 'tiptapTextJson'],
                transaction: t,
            });
            let commentsChanged = 0;
            for (const comment of comments) {
                const updates = {};
                if (comment.text) {
                    const r = await rewriteHtmlMediaPaths(comment.text, pathMap);
                    if (r.changed) updates.text = r.html;
                }
                if (comment.tiptapTextJson) {
                    const r = rewriteTiptapMediaPaths(comment.tiptapTextJson, pathMap);
                    if (r.changed) updates.tiptapTextJson = r.doc;
                }
                if (Object.keys(updates).length) {
                    await sequelize.models.comment.update(
                        updates,
                        { where: { id: comment.id }, hooks: false, transaction: t }
                    );
                    commentsChanged++;
                }
            }

            console.info(
                `[media-path-migration] content rewrite: ${articlesChanged} articles, ${commentsChanged} comments`
            );
        }

        await Lookup.upsert(
            { label: FLAG, value: true },
            { transaction: t }
        );
        console.info(
            `[media-path-migration] renamed ${filesRenamed} files, updated ${rowsUpdated} media rows`
        );
    });
}

async function relinkEmbeddedMediaOnce() {
    const FLAG = 'media_embedded_ids_relinked_v1';
    const Lookup = sequelize.models.lookup;

    const existing = await Lookup.findOne({ where: { label: FLAG } });
    if (existing && existing.value === true) return;

    console.info('[media-id-relink] starting one-time embedded media relink...');

    const mediaEntities = ['image', 'audio', 'video'];

    await sequelize.transaction(async (t) => {
        const allRows = [];
        for (const modelName of mediaEntities) {
            const rows = await sequelize.models[modelName].findAll({ transaction: t });
            for (const row of rows) allRows.push(rowToMediaInfo(row));
        }
        const lookup = buildMediaInfoLookup(allRows);

        const articles = await sequelize.models.article.findAll({
            attributes: ['id', 'text', 'explanation', 'textTiptapJson', 'explanationTiptapJson'],
            transaction: t,
        });
        let articlesChanged = 0;
        for (const article of articles) {
            const updates = {};
            if (article.text) {
                const r = await relinkHtmlMedia(article.text, lookup);
                if (r.changed) updates.text = r.html;
            }
            if (article.explanation) {
                const r = await relinkHtmlMedia(article.explanation, lookup);
                if (r.changed) updates.explanation = r.html;
            }
            if (article.textTiptapJson) {
                const r = relinkTiptapMedia(article.textTiptapJson, lookup);
                if (r.changed) updates.textTiptapJson = r.doc;
            }
            if (article.explanationTiptapJson) {
                const r = relinkTiptapMedia(article.explanationTiptapJson, lookup);
                if (r.changed) updates.explanationTiptapJson = r.doc;
            }
            if (Object.keys(updates).length) {
                await sequelize.models.article.update(
                    updates,
                    { where: { id: article.id }, hooks: false, transaction: t }
                );
                articlesChanged++;
            }
        }

        const comments = await sequelize.models.comment.findAll({
            attributes: ['id', 'text', 'tiptapTextJson'],
            transaction: t,
        });
        let commentsChanged = 0;
        for (const comment of comments) {
            const updates = {};
            if (comment.text) {
                const r = await relinkHtmlMedia(comment.text, lookup);
                if (r.changed) updates.text = r.html;
            }
            if (comment.tiptapTextJson) {
                const r = relinkTiptapMedia(comment.tiptapTextJson, lookup);
                if (r.changed) updates.tiptapTextJson = r.doc;
            }
            if (Object.keys(updates).length) {
                await sequelize.models.comment.update(
                    updates,
                    { where: { id: comment.id }, hooks: false, transaction: t }
                );
                commentsChanged++;
            }
        }

        await Lookup.upsert(
            { label: FLAG, value: true },
            { transaction: t }
        );
        console.info(
            `[media-id-relink] relinked ${articlesChanged} articles, ${commentsChanged} comments`
        );
    });
}

const dbService = {
    initService,
    runStartupMigrations,
};

export default dbService;
