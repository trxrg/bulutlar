import { PDFDocument, PDFName, PDFArray, PDFDict, PDFNumber, PDFString, PDFHexString } from 'pdf-lib';

/*
 * Shrinking an image slightly so it fits in the space left at the bottom of a
 * page, instead of moving to the next page and leaving a gap.
 *
 * Before printing, IMAGE_FIT_MARKERS_SCRIPT (htmlToPdfGeneration.js) adds tiny
 * self-referencing links that take no space. Chromium turns each into a Link
 * annotation whose /Rect gives its exact page and position:
 *   fit-e-<i>  bottom edge of the content right before image i's block
 *   fit-m-<i>  top edge of image i's block (the image container, or the "keep
 *              with header" group when the image is the first thing in an article)
 *   fit-p-<i>  the image itself
 *   fit-d-<j>  top edge of article divider j
 * Two situations are fixed:
 *   - an image block pushed to the next page although it nearly fit: the image
 *     is shrunk slightly;
 *   - an article divider that ended up alone at the top of a page (Chromium may
 *     move it there although it is asked to stay with the previous article):
 *     it is hidden, so the next article starts at the very top.
 * These links are removed from the final PDF by removeImageFitLinks.
 */

export const IMAGE_FIT_PREFIX = 'fit-';
const FIT_NAME = /^fit-([empd])-(\d+)$/;

// Largest reduction applied to an image to make it fit (0.25 = down to 75% height).
export const MAX_IMAGE_SHRINK = 0.25;
// Small safety margin (pt) so rounding never pushes the shrunk image over the edge again.
const FIT_SAFETY_PT = 2;

const destName = (value) => {
    if (value instanceof PDFName) return value.decodeText();
    if (value instanceof PDFString || value instanceof PDFHexString) return value.decodeText();
    return null;
};

function forEachLinkAnnot(pdfDoc, callback) {
    pdfDoc.getPages().forEach((page, pageIndex) => {
        const annots = page.node.Annots();
        if (!annots) return;
        for (let i = annots.size() - 1; i >= 0; i--) {
            const annot = annots.lookup(i);
            if (!(annot instanceof PDFDict)) continue;
            if (annot.get(PDFName.of('Subtype')) !== PDFName.of('Link')) continue;
            callback({ annot, annots, i, pageIndex, name: destName(annot.get(PDFName.of('Dest'))) });
        }
    });
}

/** Positions of the fit markers: { images: Map index -> { e, m, p }, dividers: Map index -> d }, each { pageIndex, bottom, top }. */
function readFitMarkers(pdfDoc) {
    const images = new Map();
    const dividers = new Map();
    forEachLinkAnnot(pdfDoc, ({ annot, pageIndex, name }) => {
        const match = name && FIT_NAME.exec(name);
        if (!match) return;
        const rect = annot.lookupMaybe(PDFName.of('Rect'), PDFArray);
        if (!rect || rect.size() < 4) return;
        const [, y1, , y2] = [0, 1, 2, 3].map((k) => rect.lookup(k, PDFNumber).asNumber());
        const [, kind, indexText] = match;
        const index = Number(indexText);
        const position = { pageIndex, bottom: Math.min(y1, y2), top: Math.max(y1, y2) };
        // Keep the first fragment (earliest page, highest on the page).
        const isEarlier = (previous) => !previous || pageIndex < previous.pageIndex
            || (pageIndex === previous.pageIndex && position.top > previous.top);
        if (kind === 'd') {
            if (isEarlier(dividers.get(index))) dividers.set(index, position);
            return;
        }
        const entry = images.get(index) || {};
        if (isEarlier(entry[kind])) entry[kind] = position;
        images.set(index, entry);
    });
    return { images, dividers };
}

/**
 * Find the first page-break problem (in page order) to fix:
 *  - { type: 'image', index, maxHeightPt }: image block pushed to the next page
 *    that fits on the previous one when the image is at most maxShrink smaller;
 *  - { type: 'divider', index }: article divider alone at the top of a page.
 *
 * @param {Buffer} pdfBuffer   printed PDF containing the fit markers
 * @param {Object} options
 * @param {number} options.marginTopPt     top page margin, pt
 * @param {number} options.marginBottomPt  bottom page margin, pt
 * @param {Object<number, number>} [options.gapBeforePt]  gap (margins) between each image block and the content before it, pt
 * @param {Set<number>|number[]} [options.skipImages]  images already fitted
 * @returns {Promise<Object | null>}
 */
export async function findLayoutFix(pdfBuffer, { marginTopPt, marginBottomPt, gapBeforePt = {}, skipImages = [], maxShrink = MAX_IMAGE_SHRINK }) {
    const pdfDoc = await PDFDocument.load(pdfBuffer, { updateMetadata: false });
    const pages = pdfDoc.getPages();
    const markers = readFitMarkers(pdfDoc);
    const skipped = new Set(skipImages);
    const candidates = [];

    // Image blocks pushed to the next page.
    for (const [index, { e, m, p }] of markers.images) {
        if (skipped.has(index) || !e || !m || !p) continue;
        if (m.pageIndex !== p.pageIndex || e.pageIndex !== m.pageIndex - 1) continue;
        const available = e.bottom - marginBottomPt - (gapBeforePt[index] || 0);
        const excess = (m.top - p.bottom) - available;
        if (available <= 0 || excess <= 0) continue;
        const imageHeight = p.top - p.bottom;
        const maxHeightPt = imageHeight - excess - FIT_SAFETY_PT;
        if (maxHeightPt >= imageHeight * (1 - maxShrink)) {
            candidates.push({ type: 'image', index, maxHeightPt: Math.floor(maxHeightPt * 100) / 100, page: e.pageIndex, top: e.bottom });
        }
    }

    // Dividers alone at the top of a page.
    for (const [index, d] of markers.dividers) {
        if (d.pageIndex === 0) continue;
        const contentTop = pages[d.pageIndex].getHeight() - marginTopPt;
        if (contentTop - d.top > 2) continue;
        // Its problem shows at the end of the previous page.
        candidates.push({ type: 'divider', index, page: d.pageIndex - 1, top: -Infinity });
    }

    // Earliest in the document first: each fix moves everything after it.
    candidates.sort((a, b) => a.page - b.page || b.top - a.top);
    if (!candidates.length) return null;
    const { page, top, ...fix } = candidates[0];
    return fix;
}

/** Remove the fit-marker link annotations (and their named destinations) from a finished PDF. */
export async function removeImageFitLinks(pdfBuffer) {
    const pdfDoc = await PDFDocument.load(pdfBuffer, { updateMetadata: false });
    let removed = 0;
    forEachLinkAnnot(pdfDoc, ({ annots, i, name }) => {
        if (name && name.startsWith(IMAGE_FIT_PREFIX)) {
            annots.remove(i);
            removed++;
        }
    });
    const dests = pdfDoc.catalog.lookupMaybe(PDFName.of('Dests'), PDFDict);
    if (dests) {
        for (const key of [...dests.keys()]) {
            if (key.decodeText().startsWith(IMAGE_FIT_PREFIX)) {
                dests.delete(key);
                removed++;
            }
        }
    }
    if (removed === 0) return pdfBuffer;
    return Buffer.from(await pdfDoc.save());
}
