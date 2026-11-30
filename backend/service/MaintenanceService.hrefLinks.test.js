// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

// In-memory stand-ins for the article/comment rows and the sequelize API used.
const db = vi.hoisted(() => ({ articles: [] }));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../config.js', () => ({ config: {} }));
vi.mock('./ArticleService.js', () => ({ default: {} }));
vi.mock('../sequelize/index.js', () => {
    const row = (data) => ({
        ...data,
        update: vi.fn(async function (fields) { Object.assign(this, fields); }),
    });
    const findAll = vi.fn(async () => db.articles.filter((a) => !a.isDeleted));
    const findByPk = vi.fn(async (id) => db.articles.find((a) => a.id === id) || null);
    return {
        sequelize: {
            models: { article: { findAll, findByPk }, comment: {} },
            transaction: async (fn) => fn({}),
            __row: row,
        },
    };
});

const { sequelize } = await import('../sequelize/index.js');
const { default: service } = await import('./MaintenanceService.js');

const linkHtml = '<p>Go <a href="https://x.test">here</a></p>';
const linkDoc = { type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'text', text: 'Go ' }, { type: 'text', text: 'here', marks: [{ type: 'link', attrs: { href: 'https://x.test' } }] },
] }] };

function article(data, comments = []) {
    const a = sequelize.__row({ isDeleted: false, text: '', textTiptapJson: null, explanation: '', explanationTiptapJson: null, ...data });
    a.comments = comments.map((c) => sequelize.__row(c));
    a.getComments = vi.fn(async () => a.comments);
    return a;
}

beforeEach(() => {
    db.articles = [
        article({ id: 1, title: 'With links', text: linkHtml, textTiptapJson: linkDoc }, [{ id: 9, text: '<p><a href="/c">c</a></p>', tiptapTextJson: null }]),
        article({ id: 2, title: 'Clean', text: '<p>plain <span class="link" data-url="article:1">x</span></p>' }),
        article({ id: 3, title: 'Deleted', text: linkHtml, isDeleted: true }),
        article({ id: 4, title: 'Explanation only', explanation: linkHtml }),
    ];
});

describe('MaintenanceService href links', () => {
    it('lists non-deleted articles with links per field', async () => {
        const found = await service.findArticlesWithHrefLinks();
        expect(found.map((a) => a.id)).toEqual([1, 4]);
        expect(found[0].links).toEqual([
            { field: 'mainText', href: 'https://x.test', text: 'here' },
            { field: 'comment', href: '/c', text: 'c' },
        ]);
        expect(found[1].links).toEqual([{ field: 'explanation', href: 'https://x.test', text: 'here' }]);
    });

    it('removes links from both stored forms of each field, only for the given articles', async () => {
        const result = await service.removeHrefLinks([1, 2]);
        expect(result).toEqual({ updated: 1, failed: [] });

        const [a1, a2, , a4] = db.articles;
        expect(a1.update).toHaveBeenCalledTimes(1);
        expect(a1.text).toBe('<p>Go here</p>');
        expect(a1.textTiptapJson.content[0].content[1]).toEqual({ type: 'text', text: 'here' });
        expect(a1.comments[0].text).toBe('<p>c</p>');
        expect(a2.update).not.toHaveBeenCalled(); // nothing to remove
        expect(a4.update).not.toHaveBeenCalled(); // not selected

        expect((await service.findArticlesWithHrefLinks()).map((a) => a.id)).toEqual([4]);
    });

    it('reports articles that fail without stopping the rest', async () => {
        db.articles[0].update.mockRejectedValueOnce(new Error('busy'));
        const result = await service.removeHrefLinks([1, 4]);
        expect(result).toEqual({ updated: 1, failed: [1] });
        expect(db.articles[3].explanation).toBe('<p>Go here</p>');
    });
});
