import { htmlToClipboardText } from './textUtils.js';

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/**
 * Builds the one-line article info (owner | category | date | ... | read time).
 * ctx: { getOwnerById, getCategoryById, t, hijriDateEnabled }
 */
export const buildArticleInfoText = (article, { getOwnerById, getCategoryById, t, hijriDateEnabled }) => {
    const parts = [];
    const owner = getOwnerById(article.ownerId);
    const category = getCategoryById(article.categoryId);

    if (owner?.name) parts.push(owner.name);
    if (category?.name) parts.push(category.name);

    if (!article.isDateUncertain && article.date) {
        parts.push(new Date(article.date).toLocaleDateString('tr'));
        parts.push(`(${article.number})`);
        parts.push(t(WEEKDAYS[new Date(article.date).getDay()]));

        if (hijriDateEnabled && article.date2) {
            parts.push(new Date(article.date2).toLocaleDateString('tr'));
            parts.push(`(${article.number2})`);
        }
    }

    const rawReadTime = article?.field1;
    if (rawReadTime != null && String(rawReadTime).trim() !== '') {
        const readTime = parseInt(String(rawReadTime), 10);
        if (!isNaN(readTime) && readTime > 0) {
            parts.push(`${readTime} ${readTime === 1 ? t('min read') : t('mins read')}`);
        }
    }

    return parts.join(' | ');
};

/** Künye: title + article info. */
export const buildArticleKunyeText = (article, ctx) => {
    const sections = [];
    if (article.title) sections.push(article.title);
    const info = buildArticleInfoText(article, ctx);
    if (info) sections.push(info);
    return sections.join('\n');
};

/** Full article as plain text: title, info, explanation, text, comment. */
export const buildArticleFullText = (article, ctx) => {
    const sections = [];
    if (article.title) sections.push(article.title);

    const info = buildArticleInfoText(article, ctx);
    if (info) sections.push(info);

    const explanation = htmlToClipboardText(article.explanation);
    if (explanation) sections.push(explanation);

    const mainText = htmlToClipboardText(article.text);
    if (mainText) sections.push(mainText);

    const comment = htmlToClipboardText(article.comments?.[0]?.text);
    if (comment) {
        sections.push(ctx.t('comment'));
        sections.push(comment);
    }

    return sections.join('\n\n');
};
