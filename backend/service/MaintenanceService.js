// MaintenanceService.
//
// DB-vs-disk consistency tools that don't belong to any single domain
// service. Currently exposes:
//
//   - maintenance/findArticlesWithHrefLinks, maintenance/removeHrefLinks:
//     find and remove real <a href> links (pasted from web pages or
//     documents) from articles' main text, explanation and comment. The
//     link text is kept. See utils/hrefLinks.js.
//
//   - maintenance/reapOrphanMedia: scans every image/audio/video row,
//     fs.stat()s the underlying file, and destroys rows whose file is
//     gone (ENOENT). Each destroy fires the existing afterDestroy hook
//     (-> sync_outbox op='delete') and bumps the parent article's
//     revision via articleService.touchArticleRevision so mobile's
//     article-upsert authoritative-media-set reconciliation stays
//     consistent.
//
// Why this exists: the media delete path is "unlink-then-destroy". If
// the destroy half ever fails (SQLITE_BUSY, hook error, ...), the file
// is gone but the row survives the rollback - producing an orphan row
// that breaks the bundle exporter (which now fails loudly on missing
// media files). This reaper is the cleanup pass.

import { ipcMain } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';

import { sequelize } from '../sequelize/index.js';
import { config } from '../config.js';
import articleService from './ArticleService.js';
import {
    findHrefLinksInField,
    removeHrefLinksFromHtml,
    removeHrefLinksFromTiptap,
} from './utils/hrefLinks.js';

const STAT_CONCURRENCY = 32;

function initService() {
    ipcMain.handle('maintenance/reapOrphanMedia', async () => await reapOrphanMedia());
    ipcMain.handle('maintenance/findArticlesWithHrefLinks', async () => await findArticlesWithHrefLinks());
    ipcMain.handle('maintenance/removeHrefLinks', async (event, articleIds) => await removeHrefLinks(articleIds));

    console.info('MaintenanceService initialized');
}

// Scans image/audio/video tables and destroys rows whose underlying
// file is missing on disk. Returns per-kind counters and a flat list
// of reaped rows for caller logging / UI feedback.
//
// Each reap runs in its own transaction so a single bad row (FK race,
// hook failure) does NOT abort the rest of the batch. Stats are run
// in batches of STAT_CONCURRENCY to keep cold-cache fs.stat latency
// reasonable on large libraries without thrashing the disk.
async function reapOrphanMedia({ concurrency = STAT_CONCURRENCY } = {}) {
    const result = {
        images: { scanned: 0, reaped: 0, errors: 0 },
        audios: { scanned: 0, reaped: 0, errors: 0 },
        videos: { scanned: 0, reaped: 0, errors: 0 },
        reapedDetails: [],
    };

    const kinds = [
        {
            kind: 'image',
            model: sequelize.models.image,
            folder: config.imagesFolderPath,
            bucket: result.images,
        },
        {
            kind: 'audio',
            model: sequelize.models.audio,
            folder: config.audiosFolderPath,
            bucket: result.audios,
        },
        {
            kind: 'video',
            model: sequelize.models.video,
            folder: config.videosFolderPath,
            bucket: result.videos,
        },
    ];

    for (const { kind, model, folder, bucket } of kinds) {
        let rows;
        try {
            rows = await model.findAll({
                attributes: ['id', 'path', 'articleId'],
                raw: true,
            });
        } catch (err) {
            console.error(`reapOrphanMedia: findAll failed for ${kind}:`, err);
            bucket.errors++;
            continue;
        }
        bucket.scanned = rows.length;

        for (let i = 0; i < rows.length; i += concurrency) {
            const batch = rows.slice(i, i + concurrency);

            // Parallel stat the batch. Each verdict says whether the
            // row is missing (ENOENT) or fine (or some other stat error
            // we should NOT treat as missing - e.g. EACCES, EBUSY).
            const verdicts = await Promise.all(batch.map(async (r) => {
                if (!r.path) {
                    // Row with NULL/empty path is corrupt enough that
                    // we treat it as an orphan: there is no file to
                    // protect, and leaving it around will keep
                    // breaking the exporter. Same downstream effect as
                    // ENOENT.
                    return { row: r, missing: true };
                }
                const absPath = path.join(folder, r.path);
                try {
                    await fs.stat(absPath);
                    return { row: r, missing: false };
                } catch (err) {
                    if (err && err.code === 'ENOENT') {
                        return { row: r, missing: true };
                    }
                    console.warn(
                        `reapOrphanMedia: stat failed for ${kind}#${r.id} `
                        + `at ${absPath}: ${err && err.message ? err.message : err}`
                    );
                    return { row: r, missing: false, statError: true };
                }
            }));

            for (const { row, missing, statError } of verdicts) {
                if (statError) bucket.errors++;
                if (!missing) continue;

                const tx = await sequelize.transaction();
                try {
                    // Re-fetch as a managed instance so destroy() fires
                    // the model's afterDestroy hook (sync_outbox).
                    // raw rows from findAll above are not Sequelize
                    // instances and won't trigger hooks on destroy.
                    const instance = await model.findByPk(row.id, { transaction: tx });
                    if (!instance) {
                        // Lost a race - row was deleted between scan
                        // and reap. Nothing to do.
                        await tx.rollback();
                        continue;
                    }
                    await instance.destroy({ transaction: tx });
                    // Bump the parent article so the next bundle
                    // upserts the article with the now-shrunken
                    // authoritative media set. Safe no-op if the
                    // article is already gone (UPDATE matches 0 rows).
                    await articleService.touchArticleRevision(row.articleId, { transaction: tx });
                    await tx.commit();
                    bucket.reaped++;
                    result.reapedDetails.push({
                        kind,
                        id: row.id,
                        articleId: row.articleId,
                        path: row.path,
                    });
                    console.warn(
                        `reapOrphanMedia: reaped ${kind}#${row.id} `
                        + `(articleId=${row.articleId}, path=${row.path})`
                    );
                } catch (err) {
                    try { await tx.rollback(); } catch (rollbackErr) {
                        console.error(
                            `reapOrphanMedia: rollback failed for ${kind}#${row.id}:`,
                            rollbackErr
                        );
                    }
                    bucket.errors++;
                    console.error(
                        `reapOrphanMedia: destroy failed for ${kind}#${row.id}:`,
                        err
                    );
                }
            }
        }
    }

    const totalScanned = result.images.scanned + result.audios.scanned + result.videos.scanned;
    const totalReaped = result.images.reaped + result.audios.reaped + result.videos.reaped;
    const totalErrors = result.images.errors + result.audios.errors + result.videos.errors;
    console.info(
        `maintenance/reapOrphanMedia: scanned=${totalScanned} reaped=${totalReaped} `
        + `errors=${totalErrors} `
        + `(images: ${result.images.scanned}/${result.images.reaped}/${result.images.errors}, `
        + `audios: ${result.audios.scanned}/${result.audios.reaped}/${result.audios.errors}, `
        + `videos: ${result.videos.scanned}/${result.videos.reaped}/${result.videos.errors})`
    );

    return result;
}

// Text fields scanned for links: where the HTML and the editor JSON live.
const ARTICLE_LINK_FIELDS = [
    { field: 'mainText', html: 'text', json: 'textTiptapJson' },
    { field: 'explanation', html: 'explanation', json: 'explanationTiptapJson' },
];
const COMMENT_LINK_FIELD = { field: 'comment', html: 'text', json: 'tiptapTextJson' };

// Every non-deleted article containing real <a href> links, with the links
// found in each text field: [{ id, title, date, isDateUncertain, links: [{ field, href, text }] }].
async function findArticlesWithHrefLinks() {
    const articles = await sequelize.models.article.findAll({
        where: { isDeleted: false },
        attributes: ['id', 'title', 'date', 'isDateUncertain', 'text', 'textTiptapJson', 'explanation', 'explanationTiptapJson'],
        include: [{ model: sequelize.models.comment, attributes: ['id', 'text', 'tiptapTextJson'] }],
        order: [['date', 'ASC'], ['id', 'ASC']],
    });

    const result = [];
    for (const article of articles) {
        const links = [];
        for (const { field, html, json } of ARTICLE_LINK_FIELDS) {
            for (const link of findHrefLinksInField(article[html], article[json])) links.push({ field, ...link });
        }
        // The comment shown with an article is its first one (see ArticleService.updateFirstCommentText).
        const comment = [...(article.comments || [])].sort((a, b) => a.id - b.id)[0];
        if (comment) {
            for (const link of findHrefLinksInField(comment[COMMENT_LINK_FIELD.html], comment[COMMENT_LINK_FIELD.json])) {
                links.push({ field: COMMENT_LINK_FIELD.field, ...link });
            }
        }
        if (links.length) {
            result.push({ id: article.id, title: article.title, date: article.date, isDateUncertain: article.isDateUncertain, links });
        }
    }
    return result;
}

// Fields of a row with the links removed from both stored forms; null when nothing changes.
function withoutHrefLinks(row, { html, json }) {
    const updates = {};
    const newHtml = removeHrefLinksFromHtml(row[html]);
    if (newHtml !== row[html]) updates[html] = newHtml;
    if (row[json] != null) {
        const { json: newJson, removed } = removeHrefLinksFromTiptap(row[json]);
        if (removed) updates[json] = newJson;
    }
    return Object.keys(updates).length ? updates : null;
}

// Remove the <a href> links (keeping their text) from the given articles.
// Each article is saved in its own transaction; returns { updated, failed: [ids] }.
async function removeHrefLinks(articleIds = []) {
    const result = { updated: 0, failed: [] };
    for (const id of articleIds) {
        try {
            await sequelize.transaction(async (transaction) => {
                const article = await sequelize.models.article.findByPk(id, { transaction });
                if (!article) return;
                const articleUpdates = Object.assign({}, ...ARTICLE_LINK_FIELDS.map((f) => withoutHrefLinks(article, f) || {}));
                const comment = (await article.getComments({ limit: 1, order: [['id', 'ASC']], transaction }))[0];
                const commentUpdates = comment ? withoutHrefLinks(comment, COMMENT_LINK_FIELD) : null;

                if (Object.keys(articleUpdates).length) await article.update(articleUpdates, { transaction });
                if (commentUpdates) await comment.update(commentUpdates, { transaction });
                if (Object.keys(articleUpdates).length || commentUpdates) result.updated++;
            });
        } catch (error) {
            console.error(`removeHrefLinks: article ${id} failed`, error);
            result.failed.push(id);
        }
    }
    console.info(`removeHrefLinks: updated ${result.updated} article(s), failed ${result.failed.length}`);
    return result;
}

const MaintenanceService = {
    initService,
    reapOrphanMedia,
    findArticlesWithHrefLinks,
    removeHrefLinks,
};

export default MaintenanceService;
