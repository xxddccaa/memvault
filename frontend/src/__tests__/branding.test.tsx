import { render } from '@testing-library/react';
import { beforeAll, describe, expect, it } from 'vitest';
import { BrandMark } from '../components/ui/BrandMark';
import { BrandMark as AuthBrandMark } from '../pages/AuthPage';

interface FsLike {
  existsSync(target: string): boolean;
  readFileSync(target: string, encoding: 'utf8'): string;
  readFileSync(target: string): Uint8Array;
}

interface PathLike {
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
}

interface ProcessLike {
  cwd(): string;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

let nodeFs: FsLike;
let nodePath: PathLike;
let frontendRoot: string;
let publicDir: string;

beforeAll(async () => {
  const fsModule = 'node:fs';
  const pathModule = 'node:path';
  const processModule = 'node:process';
  nodeFs = (await import(/* @vite-ignore */ fsModule)) as FsLike;
  nodePath = (await import(/* @vite-ignore */ pathModule)) as PathLike;
  const nodeProcess = (await import(/* @vite-ignore */ processModule)) as ProcessLike;
  const cwd = nodeProcess.cwd();
  frontendRoot = nodeFs.existsSync(nodePath.join(cwd, 'public'))
    ? cwd
    : nodePath.resolve(cwd, 'frontend');
  publicDir = nodePath.join(frontendRoot, 'public');
});

function toDataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } {
  expect(bytes.byteLength).toBeGreaterThanOrEqual(24);
  const view = toDataView(bytes);
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    expect(view.getUint8(i)).toBe(PNG_MAGIC[i]);
  }
  expect(readAscii(bytes, 12, 16)).toBe('IHDR');
  return {
    width: view.getUint32(16, false),
    height: view.getUint32(20, false),
  };
}

describe('BrandMark component', () => {
  it('renders semantic tile variant by default with aria-hidden and no hardcoded hex colors', () => {
    const { container } = render(<BrandMark />);
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('data-variant', 'tile');
    expect(svg).toHaveAttribute('viewBox', '0 0 32 32');
    expect(svg?.getAttribute('class')).toContain('bg-accent');
    expect(svg?.getAttribute('class')).toContain('text-accent-fg');
    expect(svg?.outerHTML).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('renders monochrome glyph variant inheriting currentColor and forwards className', () => {
    const { container } = render(<BrandMark variant="glyph" className="h-6 w-6 text-accent" />);
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('data-variant', 'glyph');
    expect(svg).toHaveAttribute('viewBox', '4 4 24 24');
    expect(svg?.getAttribute('class')).not.toContain('bg-accent');
    expect(svg?.getAttribute('class')).toContain('h-6 w-6 text-accent');
    expect(svg?.outerHTML).toContain('currentColor');
    expect(svg?.outerHTML).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('re-exports the shared BrandMark from AuthPage for backward compatibility', () => {
    expect(AuthBrandMark).toBe(BrandMark);
  });
});

describe('Branding HTML, manifest, and icon assets', () => {
  it('declares title, metadata, theme-color, icons, and preserves pre-paint theme script in index.html', () => {
    const html = nodeFs.readFileSync(nodePath.join(frontendRoot, 'index.html'), 'utf8');
    expect(html).toContain('<title>MemVault · 多租户 Agent 记忆库</title>');
    expect(html).toContain('name="description"');
    expect(html).toContain('media="(prefers-color-scheme: light)" content="#fafbfc"');
    expect(html).toContain('media="(prefers-color-scheme: dark)" content="#080b0c"');
    const icoTag = '<link rel="icon" type="image/x-icon" href="/favicon.ico" sizes="32x32" />';
    const svgTag = '<link rel="icon" type="image/svg+xml" href="/favicon.svg" />';
    expect(html).toContain(icoTag);
    expect(html).toContain(svgTag);
    expect(html.indexOf(icoTag)).toBeLessThan(html.indexOf(svgTag));
    expect(html).toContain('rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"');
    expect(html).toContain('rel="manifest" href="/site.webmanifest"');
    expect(html).toContain("localStorage.getItem('memvault-theme')");
  });

  it('ships valid adaptive favicon.svg with zero external references', () => {
    const svg = nodeFs.readFileSync(nodePath.join(publicDir, 'favicon.svg'), 'utf8');
    expect(svg).toContain('viewBox="0 0 32 32"');
    expect(svg).toContain('@media (prefers-color-scheme: dark)');
    expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/i);
  });

  it('ships valid PNG icons at exact required dimensions', () => {
    const expected: Array<[string, number, number]> = [
      ['apple-touch-icon.png', 180, 180],
      ['icon-192.png', 192, 192],
      ['icon-512.png', 512, 512],
    ];
    for (const [filename, width, height] of expected) {
      const bytes = nodeFs.readFileSync(nodePath.join(publicDir, filename));
      expect(readPngDimensions(bytes), filename).toEqual({ width, height });
    }
  });

  it('ships valid multi-size favicon.ico containing embedded 16x16 and 32x32 PNG entries', () => {
    const ico = nodeFs.readFileSync(nodePath.join(publicDir, 'favicon.ico'));
    const view = toDataView(ico);
    expect(view.getUint16(0, true)).toBe(0);
    expect(view.getUint16(2, true)).toBe(1);
    const count = view.getUint16(4, true);
    expect(count).toBe(2);

    const sizes: Array<{ width: number; height: number }> = [];
    for (let i = 0; i < count; i += 1) {
      const entryOffset = 6 + i * 16;
      const w = view.getUint8(entryOffset) || 256;
      const h = view.getUint8(entryOffset + 1) || 256;
      const bytesInRes = view.getUint32(entryOffset + 8, true);
      const imageOffset = view.getUint32(entryOffset + 12, true);
      const pngSlice = ico.subarray(imageOffset, imageOffset + bytesInRes);
      const dims = readPngDimensions(pngSlice);
      expect(dims).toEqual({ width: w, height: h });
      sizes.push(dims);
    }
    expect(sizes).toEqual([
      { width: 16, height: 16 },
      { width: 32, height: 32 },
    ]);
  });

  it('ships valid site.webmanifest referencing existing public icon files', () => {
    const raw = nodeFs.readFileSync(nodePath.join(publicDir, 'site.webmanifest'), 'utf8');
    const manifest = JSON.parse(raw) as {
      name: string;
      short_name: string;
      lang: string;
      start_url: string;
      display: string;
      theme_color: string;
      background_color: string;
      icons: Array<{ src: string; sizes: string; type: string }>;
    };
    expect(manifest.lang).toBe('zh-CN');
    expect(manifest.start_url).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.theme_color).toBe('#00636b');
    expect(manifest.background_color).toBe('#fafbfc');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);
    for (const icon of manifest.icons) {
      const assetPath = nodePath.join(publicDir, icon.src.replace(/^\/+/, ''));
      expect(nodeFs.existsSync(assetPath), icon.src).toBe(true);
    }
  });
});
