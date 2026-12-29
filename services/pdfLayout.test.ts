// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readImageHeader } from './imageHeader';
import { buildPatternPdfBytes, countPdfPages } from './pdfExport';
import { setNotoSansAssetLoaderForTests } from './pdfFonts';
import { collectPdfExportBlocks, planTablePlacement, planTextLinePlacement } from './pdfLayout';
import { sanitizePatternHtml } from './sanitizePatternHtml';

const PAGE_BOTTOM = 841.89 - 36;
const CONTENT_WIDTH = 595.28 - 72;

/** Header-only JPEG: enough for jsPDF to embed it at the given pixel size. */
function jpegBytes(width: number, height: number, orientation?: number): Uint8Array {
  const exif = orientation === undefined ? [] : [
    0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0, 0,
    0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 1,
    0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0,
  ];
  return Uint8Array.from([
    0xff, 0xd8, ...exif,
    0xff, 0xc0, 0x00, 0x11, 8, height >> 8, height & 255, width >> 8, width & 255,
    3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0,
    0xff, 0xd9,
  ]);
}

const jpeg = (width: number, height: number): string => (
  `data:image/jpeg;base64,${Buffer.from(jpegBytes(width, height)).toString('base64')}`
);

// These two mirror buildImageHtml / buildRowHtml in server/src/services/pdfImages.ts.
const photo = (width: number, height: number, percent: number, id = 1): string => (
  `<img src="${jpeg(width, height)}" style="display:block;max-width:${percent}%;height:auto;margin:1em auto;" alt="IMG_${id}" />`
);
const photoRow = (percent: number, members: Array<[number, number, number]>): string => (
  `<div style="display:flex;flex-wrap:nowrap;gap:0.5em;align-items:flex-start;justify-content:center;width:${percent}%;max-width:100%;margin:1em auto;">${
    members.map(([width, height, grow], index) => (
      `<img src="${jpeg(width, height)}" style="flex:${grow.toFixed(3)} 1 0;min-width:0;max-width:100%;height:auto;display:block;" alt="IMG_${index + 1}" />`
    )).join('')
  }</div>`
);
const filler = (count: number): string => (
  Array.from({ length: count }, (_, index) => `<p>Filler ${index + 1}.</p>`).join('')
);

interface DrawnPage {
  text: string;
  lines: Array<{ text: string; x: number; y: number }>;
  images: Array<{ x: number; top: number; width: number; height: number }>;
}

async function render(html: string): Promise<DrawnPage[]> {
  const bytes = await buildPatternPdfBytes(sanitizePatternHtml(html));
  const raw = new TextDecoder('latin1').decode(bytes);
  const streams = [...raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)].map((match) => match[1]);
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
  try {
    expect(doc.numPages).toBe(countPdfPages(bytes));
    const pages: DrawnPage[] = [];
    for (let number = 1; number <= doc.numPages; number += 1) {
      const content = await (await doc.getPage(number)).getTextContent();
      const lines = content.items.flatMap((item) => (
        'str' in item && item.str.trim()
          ? [{ text: item.str, x: item.transform[4] as number, y: 841.89 - (item.transform[5] as number) }]
          : []
      ));
      const images = [...streams[number - 1].matchAll(/([\d.]+) 0 0 ([\d.]+) ([\d.]+) ([\d.]+) cm\s*\/I\d+ Do/g)]
        .map((match) => ({
          width: Number(match[1]),
          height: Number(match[2]),
          x: Number(match[3]),
          top: 841.89 - Number(match[4]) - Number(match[2]),
        }));
      pages.push({ text: lines.map((line) => line.text).join(' '), lines, images });
    }
    return pages;
  } finally {
    await doc.destroy();
  }
}

const pageOf = (pages: DrawnPage[], text: string): number => pages.findIndex((page) => page.text.includes(text));

// Embedding Noto dominates export time and pdfExport.test.ts already covers it.
beforeAll(() => setNotoSansAssetLoaderForTests(() => Promise.reject(new Error('Fonts skipped'))));
afterAll(() => setNotoSansAssetLoaderForTests(null));

describe('PDF export photos', () => {
  it('keeps the real aspect ratio of photos that carry no width or height', async () => {
    const [page] = await render(photo(400, 700, 40) + photo(1600, 800, 60, 2));
    expect(page.images.map((image) => image.width / image.height)).toEqual([
      expect.closeTo(400 / 700, 2), expect.closeTo(2, 2),
    ]);
    expect(page.images[0].width).toBeCloseTo(595.28 * 0.4, 0);
    expect(page.images[0].x + page.images[0].width / 2).toBeCloseTo(595.28 / 2, 0);
  });

  it('never stretches a photo whose width and height hints disagree', async () => {
    const [page] = await render(`<img src="${jpeg(400, 800)}" width="300" height="300" alt="Sleeve">`);
    expect(page.images[0].width / page.images[0].height).toBeCloseTo(0.5, 2);
  });

  it('caps a full-width photo at the text column', async () => {
    const [page] = await render(photo(3000, 1500, 100));
    expect(page.images[0].width).toBeCloseTo(CONTENT_WIDTH, 0);
    expect(page.images[0].height).toBeCloseTo(CONTENT_WIDTH / 2, 0);
  });

  it('draws a photo row side by side with its weights, centred at its own width', async () => {
    const [page] = await render(photoRow(80, [[400, 700, 1], [500, 500, 2]]));
    const [first, second] = page.images;
    expect(first.top).toBeCloseTo(second.top, 1);
    expect(second.x).toBeGreaterThan(first.x + first.width);
    expect(second.width / first.width).toBeCloseTo(2, 1);
    expect(first.width / first.height).toBeCloseTo(400 / 700, 2);
    expect(second.width / second.height).toBeCloseTo(1, 2);
    expect((first.x + second.x + second.width) / 2).toBeCloseTo(595.28 / 2, 0);
  });

  it('moves a photo and its caption to the next page at full size', async () => {
    const block = `<figure>${photo(800, 800, 50)}<figcaption>Front view</figcaption></figure>`;
    const alone = await render(block);
    const pages = await render(filler(28) + block);
    expect(pages[0].images).toHaveLength(0);
    expect(pages[1].images[0].width).toBeCloseTo(alone[0].images[0].width, 1);
    expect(pages[1].images[0].height).toBeCloseTo(alone[0].images[0].height, 1);
    expect(pages[1].text).toContain('Front view');
  });

  it('keeps a short unmarked line with the photo above it', async () => {
    for (const count of [18, 19, 20, 21, 22, 23]) {
      const pages = await render(`${filler(count)}${photo(800, 800, 50)}<p>Back view</p>`);
      expect(pageOf(pages, 'Back view')).toBe(pages.findIndex((page) => page.images.length > 0));
    }
  });

  it('wraps text beside a floated photo', async () => {
    const [page] = await render(
      `<img src="${jpeg(400, 400)}" style="float:right;width:40%" alt="Swatch"><p>${'Knit every row evenly. '.repeat(12)}</p>`,
    );
    const [image] = page.images;
    expect(image.x + image.width).toBeCloseTo(36 + CONTENT_WIDTH, 0);
    expect(page.lines[0].y).toBeLessThan(image.top + image.height);
    expect(page.lines[0].x).toBeCloseTo(36, 0);
  });

  it('draws legend symbols inside their table cell', async () => {
    const [page] = await render(`<table><tr><td><img src="${jpeg(60, 60)}" data-stitchspeak-role="legend-symbol" style="display:inline-block;max-width:48px;max-height:48px;width:auto;height:auto;" alt="IMG_1" /></td><td>Knit</td></tr></table>`);
    expect(page.images).toHaveLength(1);
    expect(page.images[0].width).toBeCloseTo(48 * (CONTENT_WIDTH / 744), 0);
  });

  it('reads dimensions and EXIF orientation from the image bytes', () => {
    expect(readImageHeader(jpegBytes(640, 480))).toEqual({ format: 'JPEG', width: 640, height: 480, orientation: 1 });
    expect(readImageHeader(jpegBytes(640, 480, 6))?.orientation).toBe(6);
    expect(readImageHeader(Uint8Array.from([1, 2, 3, 4]))).toBeNull();
  });
});

describe('PDF export tables', () => {
  const table = (rows: number): string => `<table><thead><tr><th>Talla</th><th>Medidas del cuello</th></tr></thead><tbody>${
    Array.from({ length: rows }, (_, index) => `<tr><td>Row${index + 1}x</td><td>${30 + index} cm</td></tr>`).join('')
  }</tbody></table>`;

  it('moves a table that fits on one page as a whole, wherever it lands', async () => {
    for (const count of [24, 28, 32, 35]) {
      const pages = await render(filler(count) + table(10));
      const page = pageOf(pages, 'Medidas del cuello');
      expect(pageOf(pages, 'Row1x')).toBe(page);
      expect(pageOf(pages, 'Row10x')).toBe(page);
      expect(pages.filter((entry) => entry.text.includes('Medidas del cuello'))).toHaveLength(1);
    }
  });

  it('splits an oversize table between rows and repeats the header', async () => {
    const pages = await render(filler(5) + table(80));
    expect(pages.length).toBeGreaterThan(2);
    for (const page of pages) {
      expect(page.text).toContain('Medidas del cuello');
      expect(Math.max(...page.lines.map((line) => line.y))).toBeLessThan(PAGE_BOTTOM);
    }
    for (let row = 1; row <= 80; row += 1) {
      expect(pages.filter((page) => page.text.includes(`Row${row}x`))).toHaveLength(1);
    }
  });

  it('does not split inside a rowspan group', async () => {
    const groups = Array.from({ length: 30 }, (_, index) => (
      `<tr><td rowspan="3">Group${index + 1}x</td><td>A${index + 1}x</td></tr><tr><td>B${index + 1}x</td></tr><tr><td>C${index + 1}x</td></tr>`
    )).join('');
    const pages = await render(`<table><tr><th>Size</th><th>Value</th></tr>${groups}</table>`);
    expect(pages.length).toBeGreaterThan(1);
    for (let group = 1; group <= 30; group += 1) {
      expect(pageOf(pages, `C${group}x`)).toBe(pageOf(pages, `Group${group}x`));
    }
  });

  it('plans header repeats and whole-table moves', () => {
    const rowHeights = Array.from({ length: 11 }, () => 20);
    expect(planTablePlacement({ rowHeights, headerRowCount: 1, remainingOnPage: 100, pageBodyHeight: 300 }))
      .toEqual({ startOnNewPage: true, segments: [{ bodyStart: 1, bodyEnd: 11, repeatHeader: false }] });
    expect(planTablePlacement({ rowHeights, headerRowCount: 1, remainingOnPage: 100, pageBodyHeight: 140 }).segments)
      .toEqual([
        { bodyStart: 1, bodyEnd: 5, repeatHeader: false },
        { bodyStart: 5, bodyEnd: 11, repeatHeader: true },
      ]);
  });
});

describe('PDF export page breaks', () => {
  it('keeps headings with whatever follows them', async () => {
    const followers: Array<[string, (page: DrawnPage) => boolean]> = [
      ['<table><tr><th>Size</th></tr><tr><td>Follower</td></tr><tr><td>S</td></tr><tr><td>M</td></tr></table>', (page) => page.text.includes('Follower')],
      [photo(800, 800, 40), (page) => page.images.length > 0],
      [`<p>Follower ${'knit to the marker and turn the work. '.repeat(12)}</p>`, (page) => page.text.includes('Follower')],
    ];
    for (const [html, isThere] of followers) {
      for (const count of [31, 33, 34, 35, 36]) {
        const pages = await render(`${filler(count)}<h2>Section</h2><h3>Neckline</h3>${html}`);
        const page = pageOf(pages, 'Neckline');
        expect(pageOf(pages, 'Section')).toBe(page);
        expect(isThere(pages[page])).toBe(true);
      }
    }
  });

  it('leaves at least two lines of a paragraph on each side of a break', async () => {
    const body = Array.from({ length: 70 }, (_, index) => `word${index}`).join(' ');
    let splits = 0;
    for (const count of [31, 32, 33, 34, 35, 36]) {
      const pages = await render(`${filler(count)}<p>${body}</p>`);
      const counts = pages.map((page) => page.lines.filter((line) => line.text.includes('word')).length).filter(Boolean);
      if (counts.length > 1) splits += 1;
      expect(counts.length === 1 || Math.min(...counts) >= 2).toBe(true);
    }
    expect(splits).toBeGreaterThan(0);
    expect(planTextLinePlacement({ lineCount: 5, lineHeight: 10, remainingOnPage: 40, pageBodyHeight: 700 }).segments)
      .toEqual([{ startLine: 0, endLine: 3 }, { startLine: 3, endLine: 5 }]);
  });

  it.each([
    ['page-break-before', '<p>One</p><p style="page-break-before:always">Two</p>'],
    ['break-before on a wrapper', '<p>One</p><div style="break-before:page"><p>Two</p></div>'],
    ['page-break-after', '<p style="page-break-after:always">One</p><p>Two</p>'],
    ['an empty break element', '<p>One</p><div style="page-break-after:always"></div><p>Two</p>'],
    ['data-page', '<p data-page="1">One</p><hr><p data-page="2">Two</p>'],
  ])('honours %s', async (_name, html) => {
    const pages = await render(html);
    expect(pages).toHaveLength(2);
    expect(pages[0].text).toContain('One');
    expect(pages[1].text).toContain('Two');
  });

  it('breaks before a heading rather than after it', async () => {
    const pages = await render('<p data-page="1">One</p><h2 data-page="1">Sleeves</h2><p data-page="2">Two</p>');
    expect(pages).toHaveLength(2);
    expect(pages[1].text).toContain('Sleeves');
    expect(pages[1].text).toContain('Two');
  });
});

describe('PDF export blocks', () => {
  const collect = (html: string) => {
    const root = document.createElement('div');
    root.innerHTML = html;
    return collectPdfExportBlocks(root);
  };

  it('treats marked-up captions as captions and leaves instructions as body text', () => {
    expect(collect('<img src="a"><p><em>Finished yoke</em></p>')).toHaveLength(1);
    expect(collect('<img src="a"><p>Foto 3: cuello terminado</p>')).toHaveLength(1);
    expect(collect('<img src="a"><p>Cast on 80 stitches and join in the round.</p>').map((block) => block.kind))
      .toEqual(['image', 'text']);
  });

  it('keeps loose text, photos and nested lists in reading order', () => {
    const blocks = collect('<div>Before<img src="a">After</div><ul><li>One<ul><li>Two</li></ul></li></ul>');
    expect(blocks.map((block) => [block.kind, block.element.textContent, block.listDepth])).toEqual([
      ['text', 'Before', 0], ['image', '', 0], ['text', 'After', 0], ['text', 'One', 1], ['text', 'Two', 2],
    ]);
    expect(blocks[4].listItem).not.toBeNull();
  });
});
