import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    resolveMergedDocumentTitle,
    formatGenerationDate,
    shouldShowMergedDocumentHeader,
} from './documentHelpers.js';
import { isHtmlStringEmpty } from './htmlProcessing.js';
import { resolveExportLayout } from './exportLayout.js';
import { buildBundledFontFaceCss } from './bundledFonts.js';

// Get __dirname equivalent for ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Generate comprehensive HTML document with embedded styles
export async function generateHTMLDocument(exportData, filePath, imagesFolderPath) {
    const { article, options, annotations, tags, relatedArticles, collections, category, owner, translations } = exportData;
    const layout = resolveExportLayout(options);
    const bundledFontFaceCss = buildBundledFontFaceCss(options.fontFamily);
    
    // Build the HTML content
    let htmlContent = `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(article.title || 'Untitled Article')}</title>
    ${buildBundledFontStyles(bundledFontFaceCss)}
    <style>
        ${getEmbeddedCSS(layout)}
        ${getSeparatorOverrideCSS(options)}
    </style>
</head>
<body>
    <div class="container">
        <header class="article-header">
            ${buildArticleOwnerHTML(owner)}
            <h1 class="article-title">${escapeHtml(article.title || 'Untitled Article')}</h1>
            ${buildArticleInfoHTML(article, options)}
        </header>
        
        <main class="article-content">
            ${await buildContentSectionsHTML(article, options, imagesFolderPath, translations)}
        </main>
        
        ${buildArticleFooterHTML(await buildFooterSectionsHTML(annotations, tags, relatedArticles, collections, options, translations))}
    </div>
</body>
</html>`;

    await fs.writeFile(filePath, htmlContent, 'utf8');
}

function buildMergedDocumentHeaderHTML(options, documentTitle, translations, locale) {
    if (!shouldShowMergedDocumentHeader(options)) return '';

    const resolvedTitle = resolveMergedDocumentTitle(documentTitle, options);
    const showTitle = options?.includeDocumentTitle !== false && resolvedTitle;
    const showDate = options?.includeGenerationDate === true;
    const separatePage = options?.documentTitleSeparatePage === true;
    const formattedDate = formatGenerationDate(locale);

    const titleHtml = showTitle
        ? `<h1 class="document-title">${escapeHtml(resolvedTitle)}</h1>`
        : '';
    const dateHtml = showDate
        ? `<p class="generation-date">${escapeHtml(formattedDate)}</p>`
        : '';

    if (separatePage && (showTitle || showDate)) {
        return `<div class="title-page">${titleHtml}${dateHtml}</div>`;
    }

    if (!titleHtml && !dateHtml) return '';

    return `<header class="document-header">${titleHtml}${dateHtml}</header>`;
}

export const TOC_ARTICLE_ANCHOR_PREFIX = 'article-';

const TOC_PAGE_NUMBER_PATTERN = /<span class="toc-page-number" data-toc-index="(\d+)">[^<]*<\/span>/g;

/**
 * Fill the page-number slots of a contents section built by buildMergedHTMLString.
 * pageNumbers[i] is the 1-based page where article i starts.
 */
export function fillTableOfContentsPageNumbers(html, pageNumbers = []) {
    return html.replace(TOC_PAGE_NUMBER_PATTERN, (_match, index) => {
        const pageNumber = pageNumbers[Number(index)];
        const text = Number.isFinite(pageNumber) ? String(pageNumber) : '';
        return `<span class="toc-page-number" data-toc-index="${index}">${text}</span>`;
    });
}

function buildTableOfContentsHTML(articles, translations, position = 'end') {
    const title = translations?.contents || 'Contents';
    const entries = articles.map((article, i) => `
                <li class="toc-entry">
                    <a class="toc-link" href="#${TOC_ARTICLE_ANCHOR_PREFIX}${i}">
                        <span class="toc-text">${escapeHtml(article.title || 'Untitled Article')}</span>
                        <span class="toc-leader"></span>
                        <span class="toc-page-number" data-toc-index="${i}"></span>
                    </a>
                </li>`).join('');

    return `
        <section class="toc-page toc-${position}">
            <h2 class="toc-title">${escapeHtml(title)}</h2>
            <ol class="toc-list">${entries}
            </ol>
        </section>`;
}

function getTableOfContentsCSS(layout) {
    return `
        .toc-page {
            break-before: page;
            page-break-before: always;
        }
        /* Contents before the articles: the first article starts on a new page. */
        .toc-start {
            break-after: page;
            page-break-after: always;
        }
        .toc-title {
            font-size: ${layout.titleFontSizePt}pt;
            font-weight: bold;
            color: #2c3e50;
            margin-bottom: 1.5rem;
            padding-bottom: 1rem;
            border-bottom: 2px solid #e5e5e5;
        }
        .toc-list {
            list-style: none;
        }
        .toc-entry {
            break-inside: avoid;
            page-break-inside: avoid;
            margin-bottom: 0.4rem;
        }
        .toc-link {
            display: flex;
            align-items: last baseline;
            gap: 0.4rem;
            color: inherit;
            text-decoration: none;
        }
        .toc-text {
            flex: 0 1 auto;
        }
        .toc-leader {
            flex: 1 1 auto;
            min-width: 1.5rem;
            border-bottom: 1px dotted #999;
            transform: translateY(-0.25em);
        }
        .toc-page-number {
            flex: 0 0 auto;
            font-variant-numeric: tabular-nums;
            /* Fixed width, so filling in the numbers on the second pass cannot
               re-wrap contents lines and shift the pages after them. */
            min-width: 4ch;
            text-align: right;
        }
    `;
}

// Generate merged HTML document from multiple articles
export async function generateMergedHTMLDocument(exportData, filePath, imagesFolderPath, articleService) {
    const htmlContent = await buildMergedHTMLString(exportData, imagesFolderPath, articleService);
    await fs.writeFile(filePath, htmlContent, 'utf8');
}

/**
 * Build the merged HTML document. With includeTableOfContents, article titles get
 * anchor ids and a contents section (with empty page-number slots, see
 * fillTableOfContentsPageNumbers) is added after the last article, or before the
 * first one when options.tableOfContentsPosition is 'start'.
 */
export async function buildMergedHTMLString(exportData, imagesFolderPath, articleService, { includeTableOfContents = false } = {}) {
    const { articles, options, documentTitle, translations, locale } = exportData;
    const layout = resolveExportLayout(options);
    const bundledFontFaceCss = buildBundledFontFaceCss(options.fontFamily);
    const pageTitle = resolveMergedDocumentTitle(documentTitle, options) || 'Merged Articles';
    const documentHeaderHtml = buildMergedDocumentHeaderHTML(options, documentTitle, translations, locale);
    const contentsAtStart = includeTableOfContents && options.tableOfContentsPosition === 'start';
    
    let htmlContent = `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(pageTitle)}</title>
    ${buildBundledFontStyles(bundledFontFaceCss)}
    <style>
        ${getEmbeddedCSS(layout)}
        /*
         * Page breaks drop margins, but not padding, borders or anything inside an
         * element. So that an article after a page break starts right at the top
         * of the page, articles have no margin/padding/border of their own and the
         * gap between them is the divider's margins. The divider stays with the end
         * of the previous article (break-before: avoid; the PDF export also trims
         * the bottom margins at the end of each article so nothing sits between the
         * last line and the divider), and its bottom margin is dropped when the
         * next article starts a new page.
         */
        .article-separator {
            margin: 0;
        }
        .article-divider {
            height: 0;
            margin: 1.25rem 0;
            border-top: 2px solid #e5e5e5;
            break-before: avoid;
            page-break-before: avoid;
        }
        ${includeTableOfContents ? getTableOfContentsCSS(layout) : ''}
        ${getSeparatorOverrideCSS(options)}
    </style>
</head>
<body>
    <div class="container">
        ${documentHeaderHtml}
        ${contentsAtStart ? buildTableOfContentsHTML(articles, translations, 'start') : ''}
        
        <main class="document-content">`;

    // Process each article
    for (let i = 0; i < articles.length; i++) {
        const article = articles[i];
        
        // Resolve entities for this article
        const entityOptions = {
            includeAnnotations: options.notes || false,
            includeTags: options.tags || false,
            includeCollections: options.collections || false,
            includeRelatedArticles: options.relatedArticles || false,
            includeCategory: true,
            includeOwner: true
        };
        const { annotations, tags, collections, relatedArticles, category, owner } = await articleService.resolveArticleEntities(article, entityOptions);

        htmlContent += `
            <article class="article-separator">
                <header class="article-header">
                    ${buildArticleOwnerHTML(owner)}
                    <h2 class="article-title"${includeTableOfContents ? ` id="${TOC_ARTICLE_ANCHOR_PREFIX}${i}"` : ''}>${escapeHtml(article.title || 'Untitled Article')}</h2>
                    ${buildArticleInfoHTML(article, options)}
                </header>
                
                <div class="article-content">
                    ${await buildContentSectionsHTML(article, options, imagesFolderPath, translations)}
                </div>
                
                ${buildArticleFooterHTML(await buildFooterSectionsHTML(annotations, tags, relatedArticles, collections, options, translations))}
            </article>${i < articles.length - 1 ? `
            <div class="article-divider"></div>` : ''}`;
    }

    htmlContent += `
        </main>
        ${includeTableOfContents && !contentsAtStart ? buildTableOfContentsHTML(articles, translations, 'end') : ''}
    </div>
</body>
</html>`;

    return htmlContent;
}

// Owner line shown above the article title
function buildArticleOwnerHTML(owner) {
    if (!owner?.name) return '';
    return `<div class="article-owner">» ${escapeHtml(owner.name)}</div>`;
}

function formatDateWithNumber(date, number) {
    if (!date) return null;
    const dateStr = escapeHtml(new Date(date).toLocaleDateString('tr'));
    return number != null && number !== '' ? `${dateStr} (${escapeHtml(String(number))})` : dateStr;
}

// Rich-text explanation flattened to a single inline line. Tags are removed but
// entities are kept, so the result is still safe, already-escaped HTML text.
function explanationToInlineHtml(html) {
    return String(html)
        .replace(/<(br|\/p|\/div|\/li|\/h[1-6])\s*\/?>/gi, ' ')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// Info line: "Date1 (number1) - Date2 (number2) - Explanation".
// Dates are omitted when the article's date is marked as uncertain.
function buildArticleInfoHTML(article, options) {
    const parts = [];
    if (!article.isDateUncertain) {
        const date1 = formatDateWithNumber(article.date, article.number);
        const date2 = formatDateWithNumber(article.date2, article.number2);
        if (date1) parts.push(date1);
        if (date2) parts.push(date2);
    }
    if (options?.explanation && article.explanation && !isHtmlStringEmpty(article.explanation)) {
        const explanation = explanationToInlineHtml(article.explanation);
        if (explanation) parts.push(`<strong class="article-explanation">${explanation}</strong>`);
    }
    if (parts.length === 0) return '';
    return `<div class="article-info">${parts.join(' - ')}</div>`;
}

// Build main content sections HTML (the explanation is shown in the header info line)
async function buildContentSectionsHTML(article, options, imagesFolderPath, translations) {
    let contentHTML = '';
    
    // Main text section
    if (options.mainText && article.text && !isHtmlStringEmpty(article.text)) {
        contentHTML += `
            <section class="main-text-section">
                <div class="content-html">${article.text}</div>
            </section>`;
    }
    
    // Images section (moved after main text)
    if (options.images && article.images && article.images.length > 0) {
        contentHTML += `<section class="images-section">`;
        for (const image of article.images) {
            try {
                const imagePath = path.join(imagesFolderPath, image.path);
                const imageBuffer = await fs.readFile(imagePath);
                const base64Image = imageBuffer.toString('base64');
                const mimeType = getMimeType(image.path);
                
                contentHTML += `
                    <div class="image-container">
                        <img src="data:${mimeType};base64,${base64Image}" 
                             alt="${escapeHtml(image.name || 'Image')}"
                             class="embedded-image" />
                    </div>`;
            } catch (error) {
                console.error('Error embedding image:', error);
                contentHTML += `<p class="image-placeholder">[Image: ${escapeHtml(image.name)}]</p>`;
            }
        }
        contentHTML += `</section>`;
    }
    
    // Comment section (moved after images)
    if (options.comment && article.comments && article.comments.length > 0 && !isHtmlStringEmpty(article.comments[0]?.text)) {
        contentHTML += `
            <section class="comment-section">
                <h3 class="section-title">${escapeHtml(translations?.comment || 'Comment')}</h3>
                <div class="content-html">${article.comments[0].text}</div>
            </section>`;
    }
    
    
    return contentHTML;
}

// Footer (notes, tags, related articles, collections) - omitted when empty, so no
// empty box ends up at the top of a page after a page break.
function buildArticleFooterHTML(sectionsHtml) {
    if (!sectionsHtml || !sectionsHtml.trim()) return '';
    return `<footer class="article-footer">${sectionsHtml}</footer>`;
}

// Build footer sections HTML
async function buildFooterSectionsHTML(annotations, tags, relatedArticles, collections, options, translations) {
    let footerHTML = '';
    
    // Notes/Annotations
    if (options.notes && annotations && annotations.length > 0) {
        footerHTML += `
            <section class="notes-section">
                <h3 class="section-title">${escapeHtml(translations?.notes || 'Notes')}</h3>
                <ol class="notes-list">`;
        annotations.forEach((annotation) => {
            footerHTML += `<li class="note-item">${escapeHtml(annotation.note || annotation.quote || '')}</li>`;
        });
        footerHTML += `</ol>
            </section>`;
    }
    
    // Tags
    if (options.tags && tags && tags.length > 0) {
        footerHTML += `
            <section class="tags-section">
                <h3 class="section-title">${escapeHtml(translations?.tags || 'Tags')}</h3>
                <div class="tags-list">`;
        tags.forEach(tag => {
            footerHTML += `<span class="tag-item">${escapeHtml(tag.name)}</span>`;
        });
        footerHTML += `</div>
            </section>`;
    }
    
    // Related Articles
    if (options.relatedArticles && relatedArticles && relatedArticles.length > 0) {
        footerHTML += `
            <section class="related-articles-section">
                <h3 class="section-title">${escapeHtml(translations?.relatedArticles || 'Related Articles')}</h3>
                <ol class="related-articles-list">`;
        relatedArticles.forEach((relatedArticle) => {
            footerHTML += `<li class="related-article-item">${escapeHtml(relatedArticle.title)}</li>`;
        });
        footerHTML += `</ol>
            </section>`;
    }
    
    // Collections
    if (options.collections && collections && collections.length > 0) {
        footerHTML += `
            <section class="collections-section">
                <h3 class="section-title">${escapeHtml(translations?.collections || 'Collections')}</h3>
                <div class="collections-list">`;
        collections.forEach(collection => {
            footerHTML += `<span class="collection-item">${escapeHtml(collection.name)}</span>`;
        });
        footerHTML += `</div>
            </section>`;
    }
    
    return footerHTML;
}

function buildBundledFontStyles(bundledFontFaceCss = '') {
    if (!bundledFontFaceCss) return '';
    return `<style>${bundledFontFaceCss}</style>`;
}

// Get comprehensive embedded CSS
function getEmbeddedCSS(layout = {}) {
    const fontFamily = layout.fontFamilyCss || "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    const bodyFontSize = layout.fontSizeCss || '11pt';
    const pageMargin = layout.pageMarginCss || '1.5cm';
    const pageSize = layout.pageSizeCss || 'A4';
    const titleFontSize = `${layout.titleFontSizePt || 24}pt`;
    const subtitleFontSize = `${layout.subtitleFontSizePt || 11}pt`;
    const sectionTitleFontSize = `${layout.sectionTitleFontSizePt || 18}pt`;
    // Leave room for the article header, so header + a first image always fit on one page.
    const maxImageHeight = `${((layout.printableHeightIn || 10.4) * 0.8).toFixed(2)}in`;
    const documentTitleFontSize = `${layout.documentTitleFontSizePt || 30}pt`;
    const textAlign = layout.textAlignCss || 'justify';
    const lineHeight = layout.lineHeightCss || 1.625;

    return `
        /* Reset and base styles */
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }
        
        body,
        .container,
        .article-header,
        .article-content,
        .article-footer,
        .content-html,
        .content-html * {
            font-family: ${fontFamily};
        }

        body {
            font-size: ${bodyFontSize};
            line-height: ${lineHeight};
            color: #333;
        }
        
        .container {
            max-width: 800px;
            margin: 0 auto;
            padding: 2rem;
        }
        
        /* Header styles */
        /* Header + first content block, kept on one page in PDF export (see htmlToPdfGeneration.js) */
        .keep-with-header {
            break-inside: avoid;
            page-break-inside: avoid;
        }

        .document-header, .article-header {
            border-bottom: 2px solid #e5e5e5;
        }

        .document-header {
            margin-bottom: 2rem;
            padding-bottom: 1rem;
        }

        /* Same gap as between paragraphs (.content-html p) - no extra space before the content. */
        .article-header {
            margin-bottom: 0.5rem;
            padding-bottom: 0.5rem;
        }
        
        .document-title, .article-title {
            font-weight: bold;
            margin-bottom: 0.5rem;
            color: #2c3e50;
        }

        .article-title {
            color: #c0392b;
        }

        .article-owner {
            font-size: ${subtitleFontSize};
            font-weight: bold;
            margin-bottom: 0.25rem;
        }

        .generation-date {
            font-size: 1rem;
            color: #666;
            margin-top: 0.75rem;
        }

        .title-page {
            min-height: 100vh;
            display: flex;
            flex-direction: column;
            justify-content: center;
            align-items: center;
            text-align: center;
            margin-bottom: 2rem;
            page-break-after: always;
        }

        .title-page .document-title {
            margin-bottom: 1rem;
        }

        .document-title {
            font-size: ${documentTitleFontSize};
        }
        
        .article-title {
            font-size: ${titleFontSize};
        }
        
        .article-info {
            font-size: ${subtitleFontSize};
            color: #666;
        }

        .article-info .article-explanation {
            font-weight: bold;
            color: #333;
        }
        
        /* Content styles */
        .article-content, .document-content {
            margin-bottom: 2rem;
        }
        
        .explanation-section, .main-text-section, .comment-section {
            margin-bottom: 2rem;
        }
        
        .content-html {
            font-size: 1em;
            line-height: ${lineHeight};
            text-align: ${textAlign};
        }
        
        /* Preserve rich-text formatting */
        .content-html p {
            margin-bottom: 0.5rem;
            text-align: ${textAlign};
        }
        
        .content-html strong, .content-html b {
            font-weight: bold;
        }
        
        .content-html em, .content-html i {
            font-style: italic;
        }
        
        .content-html u {
            text-decoration: underline;
        }
        
        /* Handle highlight / custom inline styles */
        .content-html span[style*="background-color"] {
            padding: 2px 4px;
            border-radius: 3px;
        }
        
        .content-html sup {
            vertical-align: super;
            font-size: 0.8em;
        }
        
        .content-html sub {
            vertical-align: sub;
            font-size: 0.8em;
        }
        
        /* Section titles */
        /* Same gap to the content as between paragraphs - no extra space. */
        .section-title {
            font-size: ${sectionTitleFontSize};
            font-weight: bold;
            margin-bottom: 0.5rem;
            color: #2c3e50;
            border-bottom: 1px solid #ddd;
            padding-bottom: 0.25rem;
        }
        
        /* Media sections */
        .images-section {
            margin: 2rem 0;
        }
        
        .image-container {
            text-align: center;
            margin: 1.5rem 0;
        }
        
        .embedded-image {
            width: 100%;
            height: auto;
            border-radius: 8px;
            box-shadow: 0 4px 8px rgba(0,0,0,0.1);
        }
        
        .image-placeholder {
            font-style: italic;
            color: #999;
            text-align: center;
            padding: 1rem;
            border: 2px dashed #ddd;
            border-radius: 4px;
            margin: 1rem 0;
        }
        
        /* Footer sections */
        /* Margin only: padding is not dropped at a page break. */
        .article-footer {
            margin-top: 3rem;
        }
        
        .notes-section, .tags-section, .related-articles-section, .collections-section {
            margin-bottom: 2rem;
        }
        
        .notes-list, .related-articles-list {
            padding-left: 1.5rem;
        }
        
        .note-item, .related-article-item {
            margin-bottom: 0.5rem;
            line-height: ${lineHeight};
        }
        
        .tags-list, .collections-list {
            display: flex;
            flex-wrap: wrap;
            gap: 0.5rem;
        }
        
        .tag-item, .collection-item {
            background-color: #f1f3f4;
            color: #333;
            padding: 0.25rem 0.75rem;
            border-radius: 20px;
            font-size: 0.9rem;
            border: 1px solid #ddd;
        }
        
        /* Print styles - optimized for PDF generation */
        @media print {
            * {
                -webkit-print-color-adjust: exact !important;
                color-adjust: exact !important;
            }
            
            /* No padding: the page margins are the margins. Padding is also not
               dropped at page breaks - at the end of the document it could spill
               onto an extra, empty page. */
            .container {
                max-width: none;
                margin: 0;
                padding: 0;
            }
            
            .document-title {
                color: #2c3e50 !important;
            }

            .article-title {
                color: #c0392b !important;
            }

            .document-header, .article-header {
                break-inside: avoid;
                page-break-inside: avoid;
                break-after: avoid;
                page-break-after: avoid;
            }

            .title-page {
                /* Leave room for the container's top padding so the page does not spill over. */
                min-height: calc(100vh - 2rem);
                margin-bottom: 0;
                page-break-after: always;
                break-after: page;
            }

            .article-header + .article-content,
            .article-content > :first-child {
                break-before: avoid;
                page-break-before: avoid;
            }
            
            .section-title {
                color: #2c3e50 !important;
                page-break-after: avoid;
                margin-top: 1.5rem;
            }
            
            /* Block-level, so the image box is exactly the image (no line-box gap below it);
               needed to measure and shrink images that nearly fit on a page. */
            .embedded-image {
                display: block;
                width: 100%;
                max-height: ${maxImageHeight};
                object-fit: contain;
                box-shadow: none;
                page-break-inside: avoid;
                margin: 1rem auto;
            }
            
            .article-separator {
                page-break-before: auto;
                margin-top: 0;
            }
            
            .article-separator:first-child {
                page-break-before: avoid;
            }
            
            .content-html p {
                orphans: 3;
                widows: 3;
                margin-bottom: 0.5rem;
            }
            
            .notes-section, .tags-section, .related-articles-section, .collections-section {
                page-break-inside: avoid;
            }
            
            .tag-item, .collection-item {
                background-color: #f1f3f4 !important;
                border: 1px solid #ddd !important;
            }
        }
        
        /* Print page setup */
        @page {
            margin: ${pageMargin};
            size: ${pageSize};
        }
        
        body {
            margin: 0;
            padding: 0;
        }
        
        /* Responsive design (screen only: small print pages such as A5 would match too) */
        @media screen and (max-width: 768px) {
            .container {
                padding: 1rem;
            }
            
            .document-title, .article-title {
                font-size: 1.8rem;
            }
            
            .article-title {
                font-size: 1.5rem;
            }
        }
    `;
}

// Each horizontal separator line can be turned off in export options (all on by default).
export const SEPARATOR_OPTIONS = {
    separatorDocumentTitle: '.document-header',
    separatorArticleHeader: '.article-header',
    separatorBetweenArticles: '.article-divider',
    separatorSectionTitles: '.section-title',
    separatorContentsTitle: '.toc-title',
};

function getSeparatorOverrideCSS(options) {
    const selectors = Object.entries(SEPARATOR_OPTIONS)
        .filter(([key]) => options?.[key] === false)
        .map(([, selector]) => selector);
    if (selectors.length === 0) return '';
    // Without its line the article header needs no padding either: the gap to the
    // content is then just the regular paragraph spacing.
    const unpadded = [
        options?.separatorArticleHeader === false && '.article-header',
        options?.separatorSectionTitles === false && '.section-title',
    ].filter(Boolean);
    const headerPadding = unpadded.length
        ? `
        ${unpadded.join(', ')} {
            padding-bottom: 0 !important;
        }`
        : '';
    return `${selectors.join(', ')} {
            border-top: none !important;
            border-bottom: none !important;
            outline: none !important;
        }${headerPadding}`;
}

// Utility functions
function escapeHtml(text) {
    if (!text) return '';
    const div = { innerHTML: '' };
    div.textContent = text;
    return div.innerHTML || text.toString()
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getMimeType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.bmp': 'image/bmp',
        '.svg': 'image/svg+xml'
    };
    return mimeTypes[ext] || 'image/jpeg';
}

