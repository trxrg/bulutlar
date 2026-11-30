/*
 * Real hyperlinks (<a href>) inside article text.
 *
 * The app's own links between articles are <span class="link" data-url="article:ID">
 * (the articleLink mark). Real <a href> links only arrive by pasting text from a
 * web page or a document (the editor's built-in "link" mark keeps them), and they
 * usually point to pages that do not exist for the user. These helpers find them
 * and remove them while keeping their text, in both stored forms of a text field:
 * the HTML and the editor (Tiptap) JSON.
 */

const ANCHOR_PATTERN = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
const HREF_ATTRIBUTE = /\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i;

const decodeEntities = (text) => text
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const plainText = (html) => decodeEntities(String(html).replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

/** Links in an HTML string: [{ href, text }]. Anchors without href are ignored. */
export function findHrefLinksInHtml(html) {
    if (!html || typeof html !== 'string') return [];
    const links = [];
    for (const [, attributes, inner] of html.matchAll(ANCHOR_PATTERN)) {
        const match = HREF_ATTRIBUTE.exec(attributes);
        if (!match) continue;
        const href = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
        links.push({ href, text: plainText(inner) });
    }
    return links;
}

/** Remove every <a href> tag from an HTML string, keeping its content. */
export function removeHrefLinksFromHtml(html) {
    if (!html || typeof html !== 'string') return html;
    return html.replace(ANCHOR_PATTERN, (whole, attributes, inner) => (HREF_ATTRIBUTE.test(attributes) ? inner : whole));
}

const parseJson = (json) => {
    if (typeof json !== 'string') return json;
    try {
        return JSON.parse(json);
    } catch {
        return null;
    }
};

const isLinkMark = (mark) => mark && mark.type === 'link';

/** Links in a Tiptap JSON document: [{ href, text }] (consecutive text with the same link is merged). */
export function findHrefLinksInTiptap(json) {
    const doc = parseJson(json);
    const links = [];
    let open = null; // the link currently being collected, to merge adjacent text nodes
    const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'text') {
            const mark = (node.marks || []).find(isLinkMark);
            const href = mark?.attrs?.href;
            if (href != null) {
                if (open && open.href === href) open.text += node.text || '';
                else links.push(open = { href: String(href), text: node.text || '' });
                return;
            }
        }
        open = null;
        (node.content || []).forEach(visit);
        if (node.type !== 'text') open = null;
    };
    visit(doc);
    return links.map((link) => ({ ...link, text: link.text.replace(/\s+/g, ' ').trim() }));
}

/** Remove every link mark from a Tiptap JSON document. Returns { json, removed } (json keeps the input's form). */
export function removeHrefLinksFromTiptap(json) {
    const doc = parseJson(json);
    if (!doc || typeof doc !== 'object') return { json, removed: 0 };
    let removed = 0;
    const strip = (node) => {
        if (!node || typeof node !== 'object') return node;
        const next = { ...node };
        if (Array.isArray(node.marks)) {
            const marks = node.marks.filter((mark) => !isLinkMark(mark));
            removed += node.marks.length - marks.length;
            if (marks.length) next.marks = marks;
            else delete next.marks;
        }
        if (Array.isArray(node.content)) next.content = node.content.map(strip);
        return next;
    };
    const stripped = strip(doc);
    return { json: typeof json === 'string' ? JSON.stringify(stripped) : stripped, removed };
}

/**
 * Links in one text field given both stored forms. The editor loads the JSON when
 * present, so that is what the user sees; the HTML is used otherwise.
 */
export function findHrefLinksInField(html, tiptapJson) {
    const fromJson = findHrefLinksInTiptap(tiptapJson);
    return fromJson.length ? fromJson : findHrefLinksInHtml(html);
}
