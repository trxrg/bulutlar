import { BrowserWindow } from 'electron';
import fs from 'fs/promises';
import path from 'path';
import { pathToFileURL } from 'url';
import { generateHTMLDocument, generateMergedHTMLDocument, buildMergedHTMLString, fillTableOfContentsPageNumbers } from './htmlGeneration.js';
import { resolveExportLayout, extractPrimaryFontName } from './exportLayout.js';
import { readArticlePageNumbers, addContentsLinks } from './pdfTableOfContents.js';
import { findLayoutFix, removeImageFitLinks } from './pdfImageFitting.js';

// Images are downscaled to this resolution at their printed width.
const IMAGE_TARGET_DPI = 200;
const IMAGE_JPEG_QUALITY = 0.85;

/*
 * Chromium embeds the macOS system font (a variable font) as many bulky Type 3
 * fonts, so for PDF the "System UI" choice is swapped for a bundled sans font,
 * which is embedded once as a compact subset.
 */
const PDF_SYSTEM_FONT_FALLBACK = '"Noto Sans", sans-serif';

function withPdfFont(exportData) {
    const options = exportData.options || {};
    if (extractPrimaryFontName(options.fontFamily)) return exportData;
    return { ...exportData, options: { ...options, fontFamily: PDF_SYSTEM_FONT_FALLBACK } };
}

/** Page size and margins for printToPDF; they match the @page rule of the generated HTML. */
function buildPrintOptions(layout) {
    return {
        printBackground: true,
        pageSize: layout.electronPageSize,
        margins: { ...layout.pageMarginsIn },
    };
}

/*
 * Runs in the print window before printing. Article images are embedded at
 * their original resolution (often multi-megabyte photos), and Chromium puts
 * them into the PDF as-is. Redraw each one at the resolution it is printed at
 * and re-encode it: JPEG for opaque images, PNG when there is transparency.
 * Doing this in Chromium keeps EXIF orientation exactly as it is rendered.
 * The original is kept when the re-encoded image would not be smaller.
 */
const OPTIMIZE_IMAGES_SCRIPT = (maxWidthPx, jpegQuality) => `
    (async () => {
        const maxWidthPx = ${Math.round(maxWidthPx)};
        const jpegQuality = ${jpegQuality};
        for (const img of document.querySelectorAll('img.embedded-image')) {
            try {
                if (img.src.startsWith('data:image/svg')) continue;
                await img.decode();
                const w = img.naturalWidth;
                const h = img.naturalHeight;
                if (!w || !h) continue;
                const scale = Math.min(1, maxWidthPx / w);
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(w * scale));
                canvas.height = Math.max(1, Math.round(h * scale));
                const ctx = canvas.getContext('2d');
                ctx.imageSmoothingQuality = 'high';
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

                let hasAlpha = false;
                if (!img.src.startsWith('data:image/jpeg')) {
                    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
                    for (let i = 3; i < pixels.length; i += 4) {
                        if (pixels[i] < 255) { hasAlpha = true; break; }
                    }
                }
                const optimized = hasAlpha
                    ? canvas.toDataURL('image/png')
                    : canvas.toDataURL('image/jpeg', jpegQuality);
                if (optimized.length < img.src.length) {
                    img.src = optimized;
                    await img.decode();
                }
            } catch (_) { /* keep the original image */ }
        }
    })()
`;

/*
 * Runs in the print window before printing. CSS break-after: avoid on the
 * article header is only a hint Chromium may ignore, which can leave a header
 * alone at the bottom of a page. Wrap each header together with the first block
 * of its content (paragraph, heading, list, image...) in a container that must
 * not be split, so both move to the next page together. The first block's
 * ancestors are shallow-cloned into the wrapper so descendant CSS rules such as
 * ".content-html p" still apply to it.
 */
export const KEEP_HEADERS_WITH_CONTENT_SCRIPT = `
    (() => {
        const FIRST_BLOCK = 'p, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, pre, table, figure, img, .image-container, audio, video';
        for (const header of document.querySelectorAll('.article-header')) {
            const content = header.nextElementSibling;
            if (!content || !content.classList.contains('article-content')) continue;
            const first = content.querySelector(FIRST_BLOCK);
            if (!first) continue;

            const wrapper = document.createElement('div');
            wrapper.className = 'keep-with-header';
            header.parentNode.insertBefore(wrapper, header);
            wrapper.appendChild(header);

            const chain = [];
            for (let el = first.parentElement; el && el !== content.parentElement; el = el.parentElement) {
                chain.unshift(el);
            }
            let target = wrapper;
            for (const el of chain) {
                const clone = el.cloneNode(false);
                clone.removeAttribute('id');
                clone.style.marginBottom = '0';
                clone.style.paddingBottom = '0';
                target.appendChild(clone);
                target = clone;
            }
            const originalParent = first.parentElement;
            target.appendChild(first);

            // Containers left empty by the move would still take space with their
            // margins (and can push what follows onto the next page): remove them.
            for (let el = originalParent; el && el !== content.parentElement;) {
                const parent = el.parentElement;
                if (el.children.length || el.textContent.trim()) break;
                el.remove();
                el = parent;
            }
        }
    })()
`;

/*
 * Runs in the print window before printing (after KEEP_HEADERS_WITH_CONTENT_SCRIPT
 * and TRIM_ARTICLE_END_MARGINS_SCRIPT). Adds the measuring links described in
 * pdfImageFitting.js and applies the layout fixes found so far (image max
 * heights in pt, hidden dividers). The links are absolutely positioned, so they take no
 * space and do not change the layout (in-flow markers would, e.g. by keeping
 * margins from being dropped at page breaks). Each link points at itself
 * (Chromium only emits links whose target exists).
 * Also hides the article dividers found at the top of a page in an earlier pass.
 * Returns, in pt, the gap between each image block and the content before it.
 */
export const IMAGE_FIT_MARKERS_SCRIPT = ({ images: imageFits = {}, hiddenDividers = [] } = {}) => `
    (() => {
        const fits = ${JSON.stringify(imageFits)};
        const hiddenDividers = ${JSON.stringify(hiddenDividers)};
        const PX_TO_PT = 0.75;
        const marker = (id, host, edge) => {
            const position = getComputedStyle(host).position;
            if (!position || position === 'static') host.style.position = 'relative';
            const a = document.createElement('a');
            a.id = id;
            a.href = '#' + id;
            a.className = 'fit-marker';
            a.style.cssText = 'position:absolute;left:0;width:1px;height:1px;margin:0;padding:0;border:0;' + edge + ':0;';
            host.appendChild(a);
        };
        // Nearest element before el in the flow (not one of its ancestors).
        const previousInFlow = (el) => {
            while (el && !el.previousElementSibling) el = el.parentElement;
            return el ? el.previousElementSibling : null;
        };

        const gapBeforePt = {};
        const images = [...document.querySelectorAll('.image-container img.embedded-image')];
        images.forEach((img, index) => {
            const block = img.closest('.keep-with-header') || img.closest('.image-container');
            const prev = previousInFlow(block);
            if (prev) {
                marker('fit-e-' + index, prev, 'bottom');
                gapBeforePt[index] = (block.getBoundingClientRect().top - prev.getBoundingClientRect().bottom) * PX_TO_PT;
            }
            marker('fit-m-' + index, block, 'top');

            const probe = document.createElement('a');
            probe.id = 'fit-p-' + index;
            probe.href = '#' + probe.id;
            probe.className = 'fit-probe';
            probe.style.cssText = 'display:block;margin:0;padding:0;border:0;';
            img.replaceWith(probe);
            probe.appendChild(img);

            if (fits[index] != null) img.style.maxHeight = fits[index] + 'pt';
        });

        // Article dividers (hidden ones are those found at the top of a page earlier).
        document.querySelectorAll('.article-divider').forEach((divider, index) => {
            if (hiddenDividers.includes(index)) divider.style.display = 'none';
            else marker('fit-d-' + index, divider, 'top');
        });
        return { gapBeforePt };
    })()
`;

// Upper bound on extra print passes spent fixing page breaks (see renderWithImageFitting).
const MAX_IMAGE_FIT_PASSES = 12;

/*
 * Runs in the print window before printing. Bottom margins at the very end of an
 * article (last paragraph, last section...) would sit between its last line and
 * the following divider; when they do not fit at the bottom of a page they push
 * the divider - and with it the next article's spacing - onto the next page.
 * Trim them so the divider always sits right after the last line.
 */
export const TRIM_ARTICLE_END_MARGINS_SCRIPT = `
    (() => {
        for (const article of document.querySelectorAll('.article-separator')) {
            for (let el = article.lastElementChild; el; el = el.lastElementChild) {
                el.style.marginBottom = '0';
                el.style.paddingBottom = '0';
            }
        }
    })()
`;

/** Load an HTML file in a hidden window and print it to PDF bytes with Electron's Chromium. */
async function renderHtmlToPdfBuffer(tempHtmlPath, layout, printToPDFOverrides = {}, layoutFixes = {}) {
    return (await renderHtmlToPdf(tempHtmlPath, layout, printToPDFOverrides, layoutFixes)).pdf;
}

/**
 * Print, then repeatedly fix the first page-break problem found in the PDF (see
 * pdfImageFitting.js) and print again:
 *  - an image pushed to the next page although it nearly fit is shrunk slightly;
 *  - an article divider that ended up alone at the top of a page is hidden (the
 *    page break already separates the articles), so the next article starts at
 *    the very top.
 * Fixes go one at a time in page order, because each one moves everything after
 * it. Returns the final PDF (still containing the measuring links) and the fixes.
 */
async function renderWithImageFitting(tempHtmlPath, layout, printToPDFOverrides = {}) {
    const layoutFixes = { images: {}, hiddenDividers: [] };
    let { pdf, fitLayout } = await renderHtmlToPdf(tempHtmlPath, layout, printToPDFOverrides, layoutFixes);
    for (let pass = 0; pass < MAX_IMAGE_FIT_PASSES; pass++) {
        let fix = null;
        try {
            fix = await findLayoutFix(pdf, {
                marginTopPt: layout.pageMarginsPt.top,
                marginBottomPt: layout.pageMarginsPt.bottom,
                gapBeforePt: fitLayout.gapBeforePt,
                skipImages: Object.keys(layoutFixes.images).map(Number),
            });
        } catch (fitError) {
            console.warn('Could not measure the PDF page breaks:', fitError);
        }
        if (!fix) break;
        if (fix.type === 'divider') layoutFixes.hiddenDividers.push(fix.index);
        else layoutFixes.images[fix.index] = fix.maxHeightPt;
        ({ pdf, fitLayout } = await renderHtmlToPdf(tempHtmlPath, layout, printToPDFOverrides, layoutFixes));
    }
    const fitted = Object.keys(layoutFixes.images).length;
    const hidden = layoutFixes.hiddenDividers.length;
    if (fitted || hidden) {
        console.info(`PDF export: shrank ${fitted} image(s) to fit at page ends, hid ${hidden} divider(s) at page tops`);
    }
    return { pdf, layoutFixes };
}

async function withoutImageFitLinks(pdf) {
    try {
        return await removeImageFitLinks(pdf);
    } catch (cleanupError) {
        console.warn('Could not remove image measuring links from PDF:', cleanupError);
        return pdf;
    }
}

async function renderHtmlToPdf(tempHtmlPath, layout, printToPDFOverrides = {}, layoutFixes = {}) {
    const win = new BrowserWindow({
        show: false,
        width: 1200,
        height: 1600,
        webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    try {
        // Resolves after the load event, i.e. once the embedded images have loaded.
        await win.loadURL(pathToFileURL(path.resolve(tempHtmlPath)).href);
        // Wait for bundled @font-face files before printing.
        await win.webContents.executeJavaScript(`
            (async () => {
                if (document.fonts && document.fonts.ready) {
                    try { await document.fonts.ready; } catch (_) { /* ignore */ }
                }
            })()
        `, true);
        await win.webContents.executeJavaScript(KEEP_HEADERS_WITH_CONTENT_SCRIPT, true);
        await win.webContents.executeJavaScript(TRIM_ARTICLE_END_MARGINS_SCRIPT, true);
        const fitLayout = await win.webContents.executeJavaScript(IMAGE_FIT_MARKERS_SCRIPT(layoutFixes), true);
        const maxImageWidthPx = layout.printableWidthIn * IMAGE_TARGET_DPI;
        await win.webContents.executeJavaScript(OPTIMIZE_IMAGES_SCRIPT(maxImageWidthPx, IMAGE_JPEG_QUALITY), true);
        const pdf = await win.webContents.printToPDF({ ...buildPrintOptions(layout), ...printToPDFOverrides });
        return { pdf, fitLayout: fitLayout || {} };
    } finally {
        win.destroy();
    }
}

async function removeTempFile(tempHtmlPath) {
    if (!tempHtmlPath) return;
    try {
        await fs.unlink(tempHtmlPath);
    } catch (cleanupError) {
        console.warn('Could not delete temporary HTML file:', cleanupError);
    }
}

// Generate PDF from HTML using Electron's Chromium (no Puppeteer)
export async function generateHTMLToPDF(exportData, filePath, imagesFolderPath) {
    const tempHtmlPath = filePath.replace(/\.pdf$/i, '_temp.html');
    try {
        const pdfExportData = withPdfFont(exportData);
        const layout = resolveExportLayout(pdfExportData.options);
        await generateHTMLDocument(pdfExportData, tempHtmlPath, imagesFolderPath);
        const { pdf } = await renderWithImageFitting(tempHtmlPath, layout);
        await fs.writeFile(filePath, await withoutImageFitLinks(pdf));
        console.log('PDF generated successfully using HTML-to-PDF conversion');
    } catch (error) {
        console.error('Error generating PDF from HTML:', error);
        throw error;
    } finally {
        await removeTempFile(tempHtmlPath);
    }
}

const escapeTemplateText = (text) => String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/**
 * Page-number footer for printToPDF. The whole footer strip is later turned
 * into a link to the contents (see addContentsLinks), hence the label.
 * Header/footer templates cannot use the document's web fonts; Arial/Helvetica
 * are static system fonts and embed compactly (unlike system-ui on macOS).
 */
export function buildPageNumberFooterTemplate(marginsCm, contentsLabel, fontSizePt = 7) {
    const contentsLink = contentsLabel ? `&#8593; ${escapeTemplateText(contentsLabel)}` : '';
    return `
        <div style="width:100%; box-sizing:border-box; padding:0 ${marginsCm.right}cm 0 ${marginsCm.left}cm; display:flex; align-items:center;
                    font-family:Arial, Helvetica, sans-serif; font-size:${fontSizePt}pt; color:#777;">
            <span style="flex:1"></span>
            <span class="pageNumber" style="flex:0 0 auto"></span>
            <span style="flex:1; text-align:right">${contentsLink}</span>
        </div>`;
}

/**
 * Merged PDF with page numbers and a contents section (at the start or end).
 * The first pass(es) print the document - shrinking images that nearly fit on
 * a page, see renderWithImageFitting - to learn on which page each article
 * starts; a final pass prints it again with those numbers filled in (the number
 * slots have a fixed width, so filling them in cannot shift any page). Finally
 * the links are set up as chosen (see addContentsLinks).
 */
async function generateMergedPDFWithContents(exportData, filePath, tempHtmlPath, imagesFolderPath, articleService) {
    const articleCount = exportData.articles.length;
    const layout = resolveExportLayout(exportData.options);
    const contentsToArticles = exportData.options?.tocLinksToArticles !== false;
    const pagesToContents = exportData.options?.pageLinksToContents !== false;
    const footerOptions = {
        displayHeaderFooter: true,
        headerTemplate: '<div></div>',
        footerTemplate: buildPageNumberFooterTemplate(
            layout.pageMarginsCm,
            // The "↑ Contents" label marks the footer link; drop it with the link.
            pagesToContents ? (exportData.translations?.contents || 'Contents') : '',
            layout.pageNumberFontSizePt,
        ),
    };

    const html = await buildMergedHTMLString(exportData, imagesFolderPath, articleService, { includeTableOfContents: true });

    await fs.writeFile(tempHtmlPath, html, 'utf8');
    const { pdf: firstPass, layoutFixes } = await renderWithImageFitting(tempHtmlPath, layout, footerOptions);
    const pageNumbers = await readArticlePageNumbers(firstPass, articleCount);

    await fs.writeFile(tempHtmlPath, fillTableOfContentsPageNumbers(html, pageNumbers), 'utf8');
    const secondPass = await withoutImageFitLinks(await renderHtmlToPdfBuffer(tempHtmlPath, layout, footerOptions, layoutFixes));

    let output = secondPass;
    try {
        output = await addContentsLinks(secondPass, articleCount, {
            footerHeightPt: layout.pageMarginsPt.bottom,
            contentsToArticles,
            pagesToContents,
        });
    } catch (linkError) {
        console.warn('Could not add contents links to PDF footers:', linkError);
    }
    await fs.writeFile(filePath, output);
}

// Generate merged PDF from multiple articles using Electron's Chromium
export async function generateMergedHTMLToPDF(exportData, filePath, imagesFolderPath, articleService) {
    const tempHtmlPath = filePath.replace(/\.pdf$/i, '_temp.html');
    try {
        const pdfExportData = withPdfFont(exportData);
        if (pdfExportData.options?.tableOfContents !== false && pdfExportData.articles?.length > 0) {
            await generateMergedPDFWithContents(pdfExportData, filePath, tempHtmlPath, imagesFolderPath, articleService);
        } else {
            const layout = resolveExportLayout(pdfExportData.options);
            await generateMergedHTMLDocument(pdfExportData, tempHtmlPath, imagesFolderPath, articleService);
            const { pdf } = await renderWithImageFitting(tempHtmlPath, layout);
            await fs.writeFile(filePath, await withoutImageFitLinks(pdf));
        }
        console.log('Merged PDF generated successfully using HTML-to-PDF conversion');
    } catch (error) {
        console.error('Error generating merged PDF from HTML:', error);
        throw error;
    } finally {
        await removeTempFile(tempHtmlPath);
    }
}
