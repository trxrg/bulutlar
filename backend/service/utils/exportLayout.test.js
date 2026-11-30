import { describe, it, expect } from 'vitest';
import { resolveExportLayout } from './exportLayout.js';

describe('resolveExportLayout', () => {
    it('uses default title/subtitle sizes and A4 with normal margins', () => {
        const layout = resolveExportLayout({});
        expect(layout.titleFontSizePt).toBe(24);
        expect(layout.subtitleFontSizePt).toBe(11);
        expect(layout.documentTitleFontSizePt).toBe(30);
        expect(layout.docxTitleSize).toBe(48);
        expect(layout.pageSizeCss).toBe('A4');
        expect(layout.pageMarginCss).toBe('1.5cm 1.5cm 1.5cm 1.5cm');
        expect(layout.pageMarginsCm).toEqual({ top: 1.5, right: 1.5, bottom: 1.5, left: 1.5 });
        expect(layout.printableWidthIn).toBeCloseTo(210 / 25.4 - 2 * 1.5 / 2.54, 5);
    });

    it('clamps title and subtitle sizes and accepts strings', () => {
        expect(resolveExportLayout({ titleFontSize: '100' }).titleFontSizePt).toBe(48);
        expect(resolveExportLayout({ titleFontSize: 4 }).titleFontSizePt).toBe(12);
        expect(resolveExportLayout({ subtitleFontSize: '14' }).subtitleFontSizePt).toBe(14);
        expect(resolveExportLayout({ subtitleFontSize: 'abc' }).subtitleFontSizePt).toBe(11);
    });

    it('resolves custom margins (clamped) and page sizes', () => {
        const layout = resolveExportLayout({ pageMargin: 'custom', pageMarginCustomCm: '9', pageSize: 'Letter' });
        expect(layout.pageMarginCss).toBe('5cm 5cm 5cm 5cm');
        expect(layout.pageMarginsTwips.top).toBe(2835);
        expect(layout.electronPageSize).toBe('Letter');
        expect(layout.pdfkitPageSize).toBe('LETTER');
        expect(resolveExportLayout({ pageSize: 'nope' }).pageSizeCss).toBe('A4');
    });

    it('resolves the page number font size (default 7pt, clamped)', () => {
        expect(resolveExportLayout({}).pageNumberFontSizePt).toBe(7);
        expect(resolveExportLayout({ pageNumberFontSize: '10' }).pageNumberFontSizePt).toBe(10);
        expect(resolveExportLayout({ pageNumberFontSize: 40 }).pageNumberFontSizePt).toBe(16);
        expect(resolveExportLayout({ pageNumberFontSize: 2 }).pageNumberFontSizePt).toBe(6);
    });

    it('resolves the section title font size for PDF and Word (default 18pt, clamped)', () => {
        expect(resolveExportLayout({}).sectionTitleFontSizePt).toBe(18);
        expect(resolveExportLayout({}).docxHeadingSize).toBe(36);
        expect(resolveExportLayout({ sectionTitleFontSize: '14' }).docxHeadingSize).toBe(28);
        expect(resolveExportLayout({ sectionTitleFontSize: 99 }).sectionTitleFontSizePt).toBe(36);
    });

    it('resolves each custom margin side separately (clamped, with fallbacks)', () => {
        const layout = resolveExportLayout({
            pageMargin: 'custom',
            pageMarginCustom: { top: '2', right: 1, bottom: 0.1, left: 'abc' },
            pageMarginCustomCm: 3,
        });
        expect(layout.pageMarginsCm).toEqual({ top: 2, right: 1, bottom: 0.5, left: 3 });
        expect(layout.pageMarginCss).toBe('2cm 1cm 0.5cm 3cm');
        expect(layout.pageMarginsPt.bottom).toBeCloseTo(0.5 / 2.54 * 72, 5);
        expect(layout.pageMarginsIn.left).toBeCloseTo(3 / 2.54, 5);
        expect(layout.printableWidthIn).toBeCloseTo(210 / 25.4 - 4 / 2.54, 5);
        expect(layout.printableHeightIn).toBeCloseTo(297 / 25.4 - 2.5 / 2.54, 5);
        // Presets still apply to all sides.
        expect(resolveExportLayout({ pageMargin: 'wide', pageMarginCustom: { top: 1 } }).pageMarginsCm.top).toBe(2.5);
    });
});
