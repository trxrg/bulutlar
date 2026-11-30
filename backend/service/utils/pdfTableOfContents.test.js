// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFNull, PDFNumber, PDFString } from 'pdf-lib';

vi.mock('./bundledFonts.js', () => ({ buildBundledFontFaceCss: () => '' }));
const { addContentsLinks, readArticlePageNumbers } = await import('./pdfTableOfContents.js');

/*
 * Mimics Chromium's output: named /Dests for article-<i> and Link annotations on
 * the contents page(s) pointing at them. pageRoles: 'toc' | article index | 'title'.
 */
async function buildPdf(pageRoles, tocPageIndex) {
    const doc = await PDFDocument.create();
    const pages = pageRoles.map(() => doc.addPage([600, 800]));
    const dests = doc.context.obj({});
    pageRoles.forEach((role, i) => {
        if (typeof role === 'number' && !dests.has(PDFName.of(`article-${role}`))) {
            dests.set(PDFName.of(`article-${role}`), doc.context.obj([pages[i].ref, PDFName.of('XYZ'), PDFNull, PDFNumber.of(800), PDFNull]));
        }
    });
    doc.catalog.set(PDFName.of('Dests'), dests);
    const articleCount = new Set(pageRoles.filter((r) => typeof r === 'number')).size;
    for (let a = 0; a < articleCount; a++) {
        const annot = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [50, 700 - a * 20, 550, 715 - a * 20], Dest: PDFString.of(`article-${a}`) });
        pages[tocPageIndex].node.addAnnot(doc.context.register(annot));
    }
    return Buffer.from(await doc.save());
}

const linksOf = async (buffer) => {
    const doc = await PDFDocument.load(buffer);
    return doc.getPages().map((page) => {
        const annots = page.node.Annots();
        if (!annots) return [];
        return Array.from({ length: annots.size() }, (_, i) => annots.lookup(i, PDFDict)).map((a) => {
            const dest = a.get(PDFName.of('Dest'));
            if (dest instanceof PDFArray) {
                const pageIndex = doc.getPages().findIndex((p) => p.ref === dest.get(0));
                return { footer: true, toPage: pageIndex, top: dest.lookup(3, PDFNumber).asNumber() };
            }
            return { footer: false, dest: dest.decodeText() };
        });
    });
};

describe('addContentsLinks', () => {
    it('links footers to contents lines when the contents come first', async () => {
        // title page, contents, article 0 (2 pages), article 1
        const pdf = await buildPdf(['title', 'toc', 0, 0, 1], 1);
        expect(await readArticlePageNumbers(pdf, 2)).toEqual([3, 5]);

        const links = await linksOf(await addContentsLinks(pdf, 2, { footerHeightPt: 40 }));
        const footer = (page) => links[page].find((l) => l.footer);
        expect(footer(0).toPage).toBe(1); // title page -> top of contents
        expect(footer(0).top).toBe(800);
        expect(footer(1).top).toBe(800); // contents page -> top of contents
        expect(footer(2)).toMatchObject({ toPage: 1, top: 727 }); // article 0 line (715 + 12)
        expect(footer(3)).toMatchObject({ toPage: 1, top: 727 });
        expect(footer(4)).toMatchObject({ toPage: 1, top: 707 }); // article 1 line
        expect(links[1].filter((l) => !l.footer).map((l) => l.dest)).toEqual(['article-0', 'article-1']);
    });

    it('can drop the contents-to-article links and/or the footer links', async () => {
        const pdf = await buildPdf([0, 1, 'toc'], 2);

        const noArticleLinks = await linksOf(await addContentsLinks(pdf, 2, { footerHeightPt: 40, contentsToArticles: false }));
        expect(noArticleLinks[2].some((l) => !l.footer)).toBe(false);
        expect(noArticleLinks[0].find((l) => l.footer)).toMatchObject({ toPage: 2, top: 727 });

        const noFooterLinks = await linksOf(await addContentsLinks(pdf, 2, { footerHeightPt: 40, pagesToContents: false }));
        expect(noFooterLinks.flat().some((l) => l.footer)).toBe(false);
        expect(noFooterLinks[2]).toHaveLength(2);

        const none = await linksOf(await addContentsLinks(pdf, 2, { footerHeightPt: 40, contentsToArticles: false, pagesToContents: false }));
        expect(none.flat()).toHaveLength(0);
    });
});
