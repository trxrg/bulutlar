import { describe, it, expect } from 'vitest';
import {
    findHrefLinksInHtml,
    removeHrefLinksFromHtml,
    findHrefLinksInTiptap,
    removeHrefLinksFromTiptap,
    findHrefLinksInField,
} from './hrefLinks.js';

const html = '<p>See <a target="_blank" rel="noopener noreferrer nofollow" href="https://example.com/a?x=1&amp;y=2">the <strong>page</strong></a> and '
    + '<span class="link" data-url="article:5">an article</span>, <a name="anchor">no href</a>, <a href=\'/relative\'>rel</a>.</p>';

const doc = {
    type: 'doc',
    content: [
        {
            type: 'paragraph',
            content: [
                { type: 'text', text: 'See ' },
                { type: 'text', text: 'the ', marks: [{ type: 'link', attrs: { href: 'https://example.com/a' } }] },
                { type: 'text', text: 'page', marks: [{ type: 'bold' }, { type: 'link', attrs: { href: 'https://example.com/a' } }] },
                { type: 'text', text: ' and ' },
                { type: 'text', text: 'an article', marks: [{ type: 'articleLink', attrs: { url: 'article:5' } }] },
            ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'http://nope' } }] }] },
    ],
};

describe('hrefLinks (HTML)', () => {
    it('finds only <a> tags with an href, decoding entities and inner markup', () => {
        expect(findHrefLinksInHtml(html)).toEqual([
            { href: 'https://example.com/a?x=1&y=2', text: 'the page' },
            { href: '/relative', text: 'rel' },
        ]);
        expect(findHrefLinksInHtml('')).toEqual([]);
        expect(findHrefLinksInHtml(null)).toEqual([]);
    });

    it('unwraps the links but keeps their content, article links and anchors without href', () => {
        expect(removeHrefLinksFromHtml(html)).toBe(
            '<p>See the <strong>page</strong> and <span class="link" data-url="article:5">an article</span>, <a name="anchor">no href</a>, rel.</p>',
        );
        expect(removeHrefLinksFromHtml(null)).toBe(null);
    });
});

describe('hrefLinks (Tiptap JSON)', () => {
    it('finds link marks, merging consecutive text with the same link', () => {
        expect(findHrefLinksInTiptap(doc)).toEqual([
            { href: 'https://example.com/a', text: 'the page' },
            { href: 'http://nope', text: 'x' },
        ]);
        expect(findHrefLinksInTiptap(JSON.stringify(doc))).toHaveLength(2);
        expect(findHrefLinksInTiptap('not json')).toEqual([]);
    });

    it('removes only link marks and keeps the input form', () => {
        const { json, removed } = removeHrefLinksFromTiptap(doc);
        expect(removed).toBe(3);
        expect(findHrefLinksInTiptap(json)).toEqual([]);
        const texts = json.content[0].content;
        expect(texts[1]).toEqual({ type: 'text', text: 'the ' });
        expect(texts[2].marks).toEqual([{ type: 'bold' }]);
        expect(texts[4].marks).toEqual([{ type: 'articleLink', attrs: { url: 'article:5' } }]);
        expect(doc.content[0].content[1].marks).toHaveLength(1); // input not mutated

        const fromString = removeHrefLinksFromTiptap(JSON.stringify(doc));
        expect(typeof fromString.json).toBe('string');
        expect(removeHrefLinksFromTiptap(null)).toEqual({ json: null, removed: 0 });
    });

    it('prefers the editor JSON over the HTML for a field', () => {
        expect(findHrefLinksInField(html, doc).map((l) => l.href)).toEqual(['https://example.com/a', 'http://nope']);
        expect(findHrefLinksInField(html, null).map((l) => l.href)).toEqual(['https://example.com/a?x=1&y=2', '/relative']);
    });
});
