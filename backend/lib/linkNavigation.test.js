// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { decideLinkAction, guardLinkNavigation } from './linkNavigation.js';

const PROD = 'file:///Applications/Bulutlar.app/Contents/Resources/app.asar/build/index.html';
const DEV = 'http://localhost:3000/';

describe('decideLinkAction', () => {
    it('sends web and mail links to the default browser', () => {
        expect(decideLinkAction('https://example.com/page', PROD)).toBe('external');
        expect(decideLinkAction('http://example.com', DEV, 'navigate')).toBe('external');
        expect(decideLinkAction('mailto:someone@example.com', PROD)).toBe('external');
    });

    it('never opens the app itself again for relative or broken links', () => {
        // How relative hrefs resolve in the packaged app and in development.
        expect(decideLinkAction('file:///some/page.html', PROD)).toBe('block');
        expect(decideLinkAction(PROD, PROD, 'open')).toBe('block');
        expect(decideLinkAction('http://localhost:3000/some/page', DEV)).toBe('block');
        expect(decideLinkAction('http://localhost:3000/some/page', DEV, 'navigate')).toBe('block');
        expect(decideLinkAction('not a url', PROD)).toBe('block');
        expect(decideLinkAction('javascript:alert(1)', PROD)).toBe('block');
    });

    it('leaves navigation within the app page alone', () => {
        expect(decideLinkAction(`${PROD}#section`, PROD, 'navigate')).toBe('allow');
        expect(decideLinkAction(`${DEV}?x=1`, DEV, 'navigate')).toBe('allow');
    });
});

describe('guardLinkNavigation', () => {
    const setup = (appUrl) => {
        const handlers = {};
        const webContents = {
            getURL: () => appUrl,
            setWindowOpenHandler: (fn) => { handlers.open = fn; },
            on: (name, fn) => { handlers[name] = fn; },
        };
        const openExternal = vi.fn();
        guardLinkNavigation(webContents, openExternal);
        return { handlers, openExternal };
    };

    it('denies every new window and opens web links externally', () => {
        const { handlers, openExternal } = setup(PROD);
        expect(handlers.open({ url: 'https://example.com' })).toEqual({ action: 'deny' });
        expect(handlers.open({ url: 'file:///x.html' })).toEqual({ action: 'deny' });
        expect(openExternal).toHaveBeenCalledTimes(1);
        expect(openExternal).toHaveBeenCalledWith('https://example.com');
    });

    it('prevents leaving the app page', () => {
        const { handlers, openExternal } = setup(DEV);
        const event = { preventDefault: vi.fn() };
        handlers['will-navigate'](event, 'https://example.com');
        expect(event.preventDefault).toHaveBeenCalled();
        expect(openExternal).toHaveBeenCalledWith('https://example.com');

        const same = { preventDefault: vi.fn() };
        handlers['will-navigate'](same, `${DEV}#top`);
        expect(same.preventDefault).not.toHaveBeenCalled();
    });
});
