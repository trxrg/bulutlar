/*
 * What to do when the app's window is asked to open or navigate to a URL -
 * e.g. a web link pasted into an article (<a href target="_blank">) is clicked.
 *
 * Electron's default is to open such links in a NEW window of the app, or to
 * replace the app's page. For relative or broken links the address resolves to
 * the app itself, so a second copy of the app opens (with full access to the
 * database). Instead:
 *   - 'external': real web/mail links open in the user's default browser;
 *   - 'allow':    navigation within the app's own page is left alone;
 *   - 'block':    everything else is ignored.
 */

const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

const parse = (url) => {
    try {
        return new URL(url);
    } catch {
        return null;
    }
};

const isSamePage = (a, b) => a.protocol === b.protocol && a.host === b.host && a.pathname === b.pathname;

/**
 * @param {string} url     the URL being opened / navigated to
 * @param {string} appUrl  the URL of the app's own page (webContents.getURL())
 * @param {'navigate'|'open'} kind  in-place navigation, or a new window (target=_blank, window.open)
 * @returns {'allow'|'external'|'block'}
 */
export function decideLinkAction(url, appUrl, kind = 'open') {
    const target = parse(url);
    if (!target) return 'block';
    const app = parse(appUrl);
    if (app) {
        // The app's own page (e.g. a link to "#" or to the app's address): stay, but never in a new window.
        if (isSamePage(target, app)) return kind === 'navigate' ? 'allow' : 'block';
        // Other addresses on the app's own server (relative/broken links in development, served
        // from http://localhost) are not web pages either.
        if (app.protocol !== 'file:' && target.protocol === app.protocol && target.host === app.host) return 'block';
    }
    // Relative/broken links in the packaged app resolve to file: URLs and are blocked here.
    return EXTERNAL_PROTOCOLS.has(target.protocol) ? 'external' : 'block';
}

/** Route the window's link clicks through decideLinkAction (see above). */
export function guardLinkNavigation(webContents, openExternal) {
    webContents.setWindowOpenHandler(({ url }) => {
        if (decideLinkAction(url, webContents.getURL(), 'open') === 'external') openExternal(url);
        return { action: 'deny' };
    });
    webContents.on('will-navigate', (event, url) => {
        const action = decideLinkAction(url, webContents.getURL(), 'navigate');
        if (action === 'allow') return;
        event.preventDefault();
        if (action === 'external') openExternal(url);
    });
}
