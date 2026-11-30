// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFString, PDFNull, PDFNumber } from 'pdf-lib';
import { findLayoutFix, removeImageFitLinks } from './pdfImageFitting.js';

const PAGE_H = 800;
const MARGIN = 40; // content area: y 40..760

// markers: [{ name, page, bottom, top }]
async function buildPdf(pageCount, markers, extraDests = []) {
    const doc = await PDFDocument.create();
    const pages = Array.from({ length: pageCount }, () => doc.addPage([600, PAGE_H]));
    for (const { name, page, bottom, top } of markers) {
        const annot = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [40, bottom, 560, top], Dest: PDFString.of(name) });
        pages[page].node.addAnnot(doc.context.register(annot));
    }
    const dests = doc.context.obj({});
    for (const name of [...markers.map((m) => m.name), ...extraDests]) {
        dests.set(PDFName.of(name), doc.context.obj([pages[0].ref, PDFName.of('XYZ'), PDFNull, PDFNumber.of(800), PDFNull]));
    }
    doc.catalog.set(PDFName.of('Dests'), dests);
    return Buffer.from(await doc.save());
}

// Image block pushed to page 1: content before it ended at y=bottomOfE on page 0.
const pushed = (index, { bottomOfE, imageHeight, headerHeight = 0 }) => {
    const top = PAGE_H - MARGIN; // 760: block starts at the top of page 1
    return [
        { name: `fit-e-${index}`, page: 0, bottom: bottomOfE, top: bottomOfE + 1 },
        { name: `fit-m-${index}`, page: 1, bottom: top - 1, top },
        { name: `fit-p-${index}`, page: 1, bottom: top - 1 - headerHeight - imageHeight, top: top - 1 - headerHeight },
    ];
};

describe('findLayoutFix', () => {
    const opts = { marginTopPt: MARGIN, marginBottomPt: MARGIN };

    it('shrinks an image that is slightly too tall for the space left on the page', async () => {
        // 300pt left (340 - 40), image 320pt tall: needs ~21pt less.
        const pdf = await buildPdf(2, pushed(0, { bottomOfE: 340, imageHeight: 320 }));
        const fix = await findLayoutFix(pdf, opts);
        expect(fix.type).toBe('image');
        expect(fix.index).toBe(0);
        expect(fix.maxHeightPt).toBeCloseTo(320 - 21 - 2, 1);
    });

    it('accounts for the gap before the block and a header kept with the image', async () => {
        const pdf = await buildPdf(2, pushed(0, { bottomOfE: 440, imageHeight: 300, headerHeight: 60 }));
        // available = 440 - 40 - 18 = 382; block = 1 + 60 + 300 = 361 -> it fit, so nothing to fix
        expect(await findLayoutFix(pdf, { ...opts, gapBeforePt: { 0: 18 } })).toBeNull();
        // available = 380 - 40 - 18 = 322; excess = 39 -> image 300 -> 259
        const tight = await buildPdf(2, pushed(0, { bottomOfE: 380, imageHeight: 300, headerHeight: 60 }));
        const fix = await findLayoutFix(tight, { ...opts, gapBeforePt: { 0: 18 } });
        expect(fix.maxHeightPt).toBeCloseTo(300 - 39 - 2, 1);
    });

    it('leaves images alone when they would need to shrink by more than 25%', async () => {
        const pdf = await buildPdf(2, pushed(0, { bottomOfE: 200, imageHeight: 400 }));
        expect(await findLayoutFix(pdf, opts)).toBeNull();
    });

    it('ignores images that were not pushed and skips already fitted ones', async () => {
        const notPushed = [
            { name: 'fit-e-0', page: 0, bottom: 700, top: 701 },
            { name: 'fit-m-0', page: 0, bottom: 690, top: 691 },
            { name: 'fit-p-0', page: 0, bottom: 400, top: 690 },
        ];
        const pdf = await buildPdf(2, [...notPushed, ...pushed(1, { bottomOfE: 340, imageHeight: 320 })]);
        expect((await findLayoutFix(pdf, opts)).index).toBe(1);
        expect(await findLayoutFix(pdf, { ...opts, skipImages: [1] })).toBeNull();
    });

    it('hides a divider that ended up alone at the top of a page', async () => {
        const top = PAGE_H - MARGIN;
        const pdf = await buildPdf(3, [
            { name: 'fit-d-0', page: 0, bottom: 399, top: 400 }, // mid-page: fine
            { name: 'fit-d-1', page: 2, bottom: top - 1, top },   // at the top of page 3
        ]);
        expect(await findLayoutFix(pdf, opts)).toEqual({ type: 'divider', index: 1 });
    });

    it('fixes the earliest problem in the document first', async () => {
        const top = PAGE_H - MARGIN;
        const pdf = await buildPdf(3, [
            { name: 'fit-d-0', page: 2, bottom: top - 1, top },
            ...pushed(0, { bottomOfE: 340, imageHeight: 320 }), // problem on page 1
        ]);
        expect((await findLayoutFix(pdf, opts)).type).toBe('image');
    });
});

describe('removeImageFitLinks', () => {
    it('removes only the measuring links and their destinations', async () => {
        const pdf = await buildPdf(2, [...pushed(0, { bottomOfE: 340, imageHeight: 320 }), { name: 'article-0', page: 0, bottom: 10, top: 20 }]);
        const cleaned = await PDFDocument.load(await removeImageFitLinks(pdf));
        const names = cleaned.getPages().flatMap((page) => {
            const annots = page.node.Annots();
            return annots ? Array.from({ length: annots.size() }, (_, i) => annots.lookup(i, PDFDict).get(PDFName.of('Dest')).decodeText()) : [];
        });
        expect(names).toEqual(['article-0']);
        const dests = cleaned.catalog.lookup(PDFName.of('Dests'), PDFDict);
        expect([...dests.keys()].map((k) => k.decodeText())).toEqual(['article-0']);
    });
});
