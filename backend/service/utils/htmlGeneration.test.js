import { describe, it, expect, vi } from 'vitest';

vi.mock('./bundledFonts.js', () => ({ buildBundledFontFaceCss: () => '' }));

const { buildMergedHTMLString, fillTableOfContentsPageNumbers } = await import('./htmlGeneration.js');

const articleService = { resolveArticleEntities: async () => ({}) };
const articles = [
    { title: 'First', text: '<p>one</p>', images: [], comments: [] },
    { title: 'Second', text: '<p>two</p>', images: [], comments: [] },
];

describe('buildMergedHTMLString', () => {
    it('applies title/subtitle sizes, page size and print-safe responsive rules', async () => {
        const html = await buildMergedHTMLString(
            { articles, options: { mainText: true, titleFontSize: 30, subtitleFontSize: 13, pageSize: 'A5' }, documentTitle: 'Doc', translations: {} },
            '.', articleService, { includeTableOfContents: true },
        );
        expect(html).toMatch(/\.article-title \{\s*font-size: 30pt;/);
        expect(html).toMatch(/\.article-info \{\s*font-size: 13pt;/);
        expect(html).toMatch(/\.section-title \{\s*font-size: 18pt;/);
        expect(html).toMatch(/\.document-title \{\s*font-size: 38pt;/);
        expect(html).toMatch(/\.toc-title \{\s*font-size: 30pt;/);
        expect(html).toMatch(/size: A5;/);
        // A5 (210mm tall, 1.5cm margins): 80% of the printable height.
        expect(html).toMatch(/max-height: 5\.67in;/);
        expect(html).toContain('@media screen and (max-width: 768px)');
    });

    it('anchors article titles and fills contents page numbers', async () => {
        const html = await buildMergedHTMLString(
            { articles, options: { mainText: true }, documentTitle: 'Doc', translations: { contents: 'İçindekiler' } },
            '.', articleService, { includeTableOfContents: true },
        );
        expect(html).toContain('id="article-0"');
        expect(html).toContain('href="#article-1"');
        expect(html).toContain('İçindekiler');

        const filled = fillTableOfContentsPageNumbers(html, [3, 7]);
        expect(filled).toContain('<span class="toc-page-number" data-toc-index="0">3</span>');
        expect(filled).toContain('<span class="toc-page-number" data-toc-index="1">7</span>');
    });

    it('omits the contents section unless requested', async () => {
        const html = await buildMergedHTMLString(
            { articles, options: { mainText: true }, documentTitle: 'Doc', translations: {} },
            '.', articleService,
        );
        expect(html).not.toContain('toc-page');
        expect(html).not.toContain('id="article-0"');
    });

    it('renders owner, red title and "date (n) - date2 (n2) - explanation" line', async () => {
        const svc = { resolveArticleEntities: async () => ({ owner: { name: 'Ahmet' } }) };
        const article = {
            title: 'Başlık', text: '<p>x</p>', images: [], comments: [],
            date: '2020-03-05T12:00:00Z', number: 12, date2: '2020-03-06T12:00:00Z', number2: 1441,
            explanation: '<p>Kısa &amp; öz</p>',
        };
        const html = await buildMergedHTMLString(
            { articles: [article], options: { mainText: true, explanation: true }, documentTitle: 'Doc', translations: {} },
            '.', svc,
        );
        expect(html).toContain('<div class="article-owner">» Ahmet</div>');
        expect(html).toContain('<div class="article-info">05.03.2020 (12) - 06.03.2020 (1441) - <strong class="article-explanation">Kısa &amp; öz</strong></div>');
        expect(html).not.toContain('<section class="explanation-section">');
    });

    it('hides dates when the date is uncertain', async () => {
        const article = {
            title: 'T', text: '<p>x</p>', images: [], comments: [], isDateUncertain: true,
            date: '2020-03-05T12:00:00Z', number: 12, explanation: '<p>Açıklama</p>',
        };
        const html = await buildMergedHTMLString(
            { articles: [article], options: { mainText: true, explanation: true }, documentTitle: 'Doc', translations: {} },
            '.', articleService,
        );
        expect(html).toContain('<div class="article-info"><strong class="article-explanation">Açıklama</strong></div>');
        expect(html).not.toContain('05.03.2020');
    });

    it('removes only the separator lines that are turned off', async () => {
        const build = (opts) => buildMergedHTMLString(
            { articles, options: { mainText: true, ...opts }, documentTitle: 'Doc', translations: {} },
            '.', articleService, { includeTableOfContents: true },
        );
        expect(await build({})).not.toContain('border-bottom: none !important');
        // Dividers only between articles, never after the last one.
        const plain = await build({});
        expect(plain.match(/<div class="article-divider"><\/div>/g)).toHaveLength(articles.length - 1);
        expect(plain).toMatch(/\.article-separator \{\s*margin: 0;\s*\}/);

        const html = await build({ separatorArticleHeader: false, separatorBetweenArticles: false });
        expect(html).toMatch(/\.article-header, \.article-divider \{\s*border-top: none !important;\s*border-bottom: none !important;\s*outline: none !important;/);
        expect(html).toMatch(/\.article-divider \{\s*height: 0;/);
        expect(html).not.toMatch(/\.toc-title[^{]*\{\s*border-bottom: none/);
        expect(html).toMatch(/\.article-header \{\s*padding-bottom: 0 !important;/);
        expect(html).toMatch(/\.article-header \{\s*margin-bottom: 0\.5rem;/);
    });

    it('places the contents before or after the articles', async () => {
        const build = (tableOfContentsPosition) => buildMergedHTMLString(
            { articles, options: { mainText: true, tableOfContentsPosition }, documentTitle: 'Doc', translations: {} },
            '.', articleService, { includeTableOfContents: true },
        );
        const atEnd = await build(undefined);
        expect(atEnd.indexOf('class="toc-page toc-end"')).toBeGreaterThan(atEnd.indexOf('id="article-1"'));

        const atStart = await build('start');
        const tocAt = atStart.indexOf('class="toc-page toc-start"');
        expect(tocAt).toBeGreaterThan(-1);
        expect(tocAt).toBeLessThan(atStart.indexOf('id="article-0"'));
        expect(atStart).not.toContain('toc-end');
    });
});
