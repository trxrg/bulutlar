import { describe, it, expect } from 'vitest';
import { buildBundledFontFaceCss } from './bundledFonts.js';

describe('buildBundledFontFaceCss', () => {
    it('emits truetype rules without unicode-range for the local Frugal font', () => {
        const css = buildBundledFontFaceCss('"Frugal", serif');
        expect(css).toContain("font-family: 'Frugal'");
        expect(css).toMatch(/Frugal%20NormalTr\.ttf'\) format\('truetype'\)/);
        expect(css).toMatch(/font-weight: 700;[\s\S]*Frugal%20BoldTr\.ttf/);
        expect(css).not.toContain('unicode-range');
    });

    it('keeps woff2 subset rules for fontsource fonts', () => {
        const css = buildBundledFontFaceCss('"Roboto", sans-serif');
        expect(css).toContain("format('woff2')");
        expect(css).toContain('unicode-range');
    });
});
