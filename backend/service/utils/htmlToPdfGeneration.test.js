import { describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';

vi.mock('electron', () => ({ BrowserWindow: class {}, app: undefined }));
vi.mock('./bundledFonts.js', () => ({ buildBundledFontFaceCss: () => '' }));

const { KEEP_HEADERS_WITH_CONTENT_SCRIPT, IMAGE_FIT_MARKERS_SCRIPT, TRIM_ARTICLE_END_MARGINS_SCRIPT } = await import('./htmlToPdfGeneration.js');

const run = (body) => {
    const dom = new JSDOM(`<body>${body}</body>`, { runScripts: 'outside-only' });
    dom.window.eval(KEEP_HEADERS_WITH_CONTENT_SCRIPT);
    return dom.window.document;
};

describe('KEEP_HEADERS_WITH_CONTENT_SCRIPT', () => {
    it('wraps the header with the first paragraph, keeping its content-html ancestors', () => {
        const doc = run(`
            <article class="article-separator">
                <header class="article-header"><h2 class="article-title" id="article-0">T</h2></header>
                <div class="article-content">
                    <section class="main-text-section"><div class="content-html"><p>one</p><p>two</p></div></section>
                </div>
            </article>`);
        const wrapper = doc.querySelector('.keep-with-header');
        expect(wrapper.parentElement.className).toBe('article-separator');
        expect(wrapper.firstElementChild.className).toBe('article-header');
        expect(wrapper.querySelector('.article-content .main-text-section .content-html p').textContent).toBe('one');
        expect(doc.querySelectorAll('#article-0')).toHaveLength(1);
        const rest = wrapper.nextElementSibling;
        expect(rest.className).toBe('article-content');
        expect([...rest.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['two']);
    });

    it('moves a whole list and skips articles without content', () => {
        const doc = run(`
            <header class="article-header">A</header>
            <main class="article-content"><div class="content-html"><ul><li><p>x</p></li></ul><p>y</p></div></main>
            <header class="article-header">B</header>
            <div class="article-content"></div>`);
        const wrappers = doc.querySelectorAll('.keep-with-header');
        expect(wrappers).toHaveLength(1);
        expect(wrappers[0].querySelector('ul li p').textContent).toBe('x');
    });

    it('removes containers left empty after moving the only block', () => {
        const doc = run(`
            <article class="article-separator">
                <header class="article-header">T</header>
                <div class="article-content"><section class="images-section"><div class="image-container"><img></div></section></div>
            </article>`);
        const article = doc.querySelector('.article-separator');
        expect(article.children).toHaveLength(1);
        expect(article.firstElementChild.className).toBe('keep-with-header');
        expect(article.querySelectorAll('.images-section')).toHaveLength(1);
    });
});

describe('IMAGE_FIT_MARKERS_SCRIPT', () => {
    const body = `
        <article class="article-separator">
            <header class="article-header">T</header>
            <div class="article-content">
                <section class="images-section">
                    <div class="image-container"><img class="embedded-image" src="a.png"></div>
                    <div class="image-container"><img class="embedded-image" src="b.png"></div>
                </section>
            </div>
        </article>
        <div class="article-divider"></div>
        <article class="article-separator"><p>next</p></article>
        <div class="article-divider"></div>
        <article class="article-separator"><p>last</p></article>`;

    const prepare = (fixes) => {
        const dom = new JSDOM(`<body>${body}</body>`, { runScripts: 'outside-only' });
        dom.window.eval(KEEP_HEADERS_WITH_CONTENT_SCRIPT);
        const result = dom.window.eval(IMAGE_FIT_MARKERS_SCRIPT(fixes));
        return { doc: dom.window.document, result };
    };

    it('adds absolutely positioned markers that take no space', () => {
        const { doc, result } = prepare();
        // Image 0 is the article's first block, so its block is the keep-with-header group.
        const group = doc.querySelector('.keep-with-header');
        const m0 = doc.getElementById('fit-m-0');
        expect(m0.parentElement).toBe(group);
        expect(m0.style.position).toBe('absolute');
        expect(m0.style.top).toBe('0px');
        expect(group.style.position).toBe('relative');

        // Image 1: block is its container; the content before it is image 0's container.
        const m1 = doc.getElementById('fit-m-1');
        expect(m1.parentElement.className).toBe('image-container');
        const e1 = doc.getElementById('fit-e-1');
        expect(e1.parentElement.querySelector('img').getAttribute('src')).toBe('a.png');
        expect(e1.style.bottom).toBe('0px');

        // The image is wrapped in a self-referencing probe link.
        expect(doc.getElementById('fit-p-1').getAttribute('href')).toBe('#fit-p-1');
        expect(doc.getElementById('fit-p-1').firstElementChild.getAttribute('src')).toBe('b.png');

        // Every divider gets a marker; gaps are reported per image.
        expect(doc.getElementById('fit-d-0').parentElement.className).toBe('article-divider');
        expect(doc.getElementById('fit-d-1')).not.toBeNull();
        expect(Object.keys(result.gapBeforePt)).toContain('1');
    });

    it('applies image max heights and hides dividers from earlier passes', () => {
        const { doc } = prepare({ images: { 1: 300 }, hiddenDividers: [1] });
        expect(doc.querySelector('#fit-p-1 img').style.maxHeight).toBe('300pt');
        expect(doc.querySelector('#fit-p-0 img').style.maxHeight).toBe('');
        const dividers = doc.querySelectorAll('.article-divider');
        expect(dividers[0].style.display).toBe('');
        expect(dividers[1].style.display).toBe('none');
        expect(doc.getElementById('fit-d-1')).toBeNull();
    });
});

describe('TRIM_ARTICLE_END_MARGINS_SCRIPT', () => {
    it('zeroes bottom margins along the last-child chain of each article', () => {
        const dom = new JSDOM(`<body><article class="article-separator"><div class="a"><p class="x">1</p><p class="y">2</p></div></article></body>`, { runScripts: 'outside-only' });
        dom.window.eval(TRIM_ARTICLE_END_MARGINS_SCRIPT);
        const doc = dom.window.document;
        expect(doc.querySelector('.a').style.marginBottom).toBe('0px');
        expect(doc.querySelector('.y').style.marginBottom).toBe('0px');
        expect(doc.querySelector('.x').style.marginBottom).toBe('');
    });
});
