// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  PDF_CONTENT_HEIGHT_PT,
  PDF_CONTENT_WIDTH_PT,
  collectPdfExportBlocks,
  getPdfImageSize,
  planHeadingKeepTogether,
  planKeepTogetherPlacement,
  planTablePlacement,
  planTextLinePlacement,
  shouldForcePageBreakBefore,
} from './pdfLayout';

function parseRoot(html: string): Element {
  const doc = new DOMParser().parseFromString(`<div class="pdf-pattern">${html}</div>`, 'text/html');
  const root = doc.body.firstElementChild;
  if (!root) throw new Error('expected root');
  return root;
}

describe('PDF table placement', () => {
  it('moves a whole table to the next page when it fits there but not in the leftover space', () => {
    const rowHeights = [24, 22, 22, 22, 22]; // header + 4 body rows
    const plan = planTablePlacement({
      rowHeights,
      headerRowCount: 1,
      remainingOnPage: 60,
      pageBodyHeight: 700,
      afterGap: 10,
    });

    expect(plan.startOnNewPage).toBe(true);
    expect(plan.segments).toEqual([
      { bodyStart: 1, bodyEnd: 5, repeatHeader: false },
    ]);
  });

  it('keeps a table on the current page when the leftover space is enough', () => {
    const rowHeights = [24, 22, 22];
    const plan = planTablePlacement({
      rowHeights,
      headerRowCount: 1,
      remainingOnPage: 200,
      pageBodyHeight: 700,
    });

    expect(plan.startOnNewPage).toBe(false);
    expect(plan.segments).toHaveLength(1);
    expect(plan.segments[0]).toMatchObject({ bodyStart: 1, bodyEnd: 3, repeatHeader: false });
  });

  it('splits an oversize table between rows and repeats the header on later pages', () => {
    const header = [28, 24];
    const body = Array.from({ length: 40 }, () => 22);
    const plan = planTablePlacement({
      rowHeights: [...header, ...body],
      headerRowCount: 2,
      remainingOnPage: 120,
      pageBodyHeight: 200,
    });

    expect(plan.segments.length).toBeGreaterThan(1);
    expect(plan.segments[0]?.bodyStart).toBe(2);
    // Never starts a segment mid-row: every bodyStart/bodyEnd lands on a row boundary.
    for (const segment of plan.segments) {
      expect(Number.isInteger(segment.bodyStart)).toBe(true);
      expect(Number.isInteger(segment.bodyEnd)).toBe(true);
      expect(segment.bodyEnd).toBeGreaterThan(segment.bodyStart);
    }
    expect(plan.segments.slice(1).every((segment) => segment.repeatHeader)).toBe(true);

    const covered = plan.segments.flatMap((segment) => (
      Array.from({ length: segment.bodyEnd - segment.bodyStart }, (_, i) => segment.bodyStart + i)
    ));
    expect(covered).toEqual(Array.from({ length: 40 }, (_, i) => i + 2));
  });
});

describe('PDF image sizing', () => {
  it('keeps the intrinsic aspect ratio and never stretches', () => {
    const landscape = getPdfImageSize({
      naturalWidth: 900,
      naturalHeight: 450,
      styleMaxWidthPct: 85,
    });
    expect(landscape.widthPt / landscape.heightPt).toBeCloseTo(2, 5);
    expect(landscape.widthPt).toBeCloseTo(PDF_CONTENT_WIDTH_PT * 0.85, 1);

    const portrait = getPdfImageSize({
      naturalWidth: 400,
      naturalHeight: 700,
      attrWidth: 400,
      attrHeight: 700,
    });
    expect(portrait.widthPt / portrait.heightPt).toBeCloseTo(400 / 700, 5);
  });

  it('moves an image to the next page instead of shrinking it into leftover space', () => {
    const imageHeight = 300;
    const placement = planKeepTogetherPlacement({
      unitHeight: imageHeight,
      remainingOnPage: 80,
      pageBodyHeight: PDF_CONTENT_HEIGHT_PT,
    });
    expect(placement.startOnNewPage).toBe(true);
    expect(placement.shrinkToFitPage).toBe(false);
  });

  it('only shrinks when the image itself is taller than a full page', () => {
    const placement = planKeepTogetherPlacement({
      unitHeight: PDF_CONTENT_HEIGHT_PT + 120,
      remainingOnPage: 40,
      pageBodyHeight: PDF_CONTENT_HEIGHT_PT,
    });
    expect(placement.startOnNewPage).toBe(true);
    expect(placement.shrinkToFitPage).toBe(true);
  });
});

describe('PDF page breaks and keep-together', () => {
  it('moves a heading near the bottom with its following block', () => {
    const plan = planHeadingKeepTogether({
      headingHeight: 30,
      nextBlockHeight: 60,
      remainingOnPage: 40,
    });
    expect(plan.moveToNextPage).toBe(true);
  });

  it('honours page-break styles and advancing data-page markers', () => {
    const root = parseRoot(`
      <p data-page="1">First page copy.</p>
      <p data-page="2">Second page copy.</p>
      <h2 style="page-break-before: always">New section</h2>
      <p style="break-after: page">Ends the page.</p>
      <p>After the break.</p>
    `);
    const blocks = collectPdfExportBlocks(root);
    expect(blocks).toHaveLength(5);

    expect(shouldForcePageBreakBefore(blocks[0]!, blocks[1]!)).toBe(true);
    expect(shouldForcePageBreakBefore(blocks[1]!, blocks[2]!)).toBe(true);
    expect(shouldForcePageBreakBefore(blocks[2]!, blocks[3]!)).toBe(false);
    expect(shouldForcePageBreakBefore(blocks[3]!, blocks[4]!)).toBe(true);
  });

  it('keeps short captions with their image and preserves flex image rows', () => {
    const root = parseRoot(`
      <div style="display:flex;width:100%;">
        <img src="data:image/png;base64,aa" width="200" height="300" alt="A" />
        <img src="data:image/png;base64,bb" width="200" height="300" alt="B" />
      </div>
      <p><em>Side-by-side details.</em></p>
      <img src="data:image/png;base64,cc" width="400" height="200" alt="C" style="max-width:70%;" />
      <p><em>Landscape caption.</em></p>
    `);
    const blocks = collectPdfExportBlocks(root);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.kind).toBe('image-row');
    expect(blocks[0]?.images).toHaveLength(2);
    expect(blocks[0]?.caption?.textContent).toMatch(/Side-by-side/);
    expect(blocks[1]?.kind).toBe('image');
    expect(blocks[1]?.caption?.textContent).toMatch(/Landscape caption/);
  });

  it('applies widow/orphan control so a single line is not left alone', () => {
    const plan = planTextLinePlacement({
      lineCount: 5,
      lineHeight: 14,
      remainingOnPage: 18,
      pageBodyHeight: 700,
    });
    expect(plan.startOnNewPage).toBe(true);
    expect(plan.segments).toEqual([{ startLine: 0, endLine: 5 }]);
  });
});
