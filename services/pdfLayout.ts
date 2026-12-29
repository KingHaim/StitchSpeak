/**
 * Pure layout / pagination helpers for the searchable PDF exporter.
 * Kept separate from jsPDF drawing so unit tests can assert table, image,
 * heading, widow/orphan, and page-break behaviour with synthetic fixtures.
 */

export const PDF_PAGE_MARGIN_PT = 36;
/** A4 width in points (jsPDF default). */
export const PDF_A4_WIDTH_PT = 595.28;
/** A4 height in points (jsPDF default). */
export const PDF_A4_HEIGHT_PT = 841.89;
export const PDF_CONTENT_WIDTH_PT = PDF_A4_WIDTH_PT - PDF_PAGE_MARGIN_PT * 2;
export const PDF_CONTENT_HEIGHT_PT = PDF_A4_HEIGHT_PT - PDF_PAGE_MARGIN_PT * 2;
/** Matches the HTML export canvas width used for px ↔ content-width mapping. */
export const PDF_HTML_REFERENCE_WIDTH_PX = 816;
export const MIN_ORPHAN_LINES = 2;
export const MIN_WIDOW_LINES = 2;

const PAGE_BREAK_BEFORE = /(?:^|;)\s*(?:page-break-before|break-before)\s*:\s*(?:always|page)\b/i;
const PAGE_BREAK_AFTER = /(?:^|;)\s*(?:page-break-after|break-after)\s*:\s*(?:always|page)\b/i;
const PAGE_BREAK_STYLE = /(?:^|;)\s*(?:page-break-(?:before|after)|break-(?:before|after))\s*:\s*(?:always|page)\b/i;

export type PdfBlockKind =
  | 'heading'
  | 'paragraph'
  | 'list-item'
  | 'table'
  | 'image'
  | 'image-row'
  | 'hr'
  | 'other';

export interface PdfExportBlock {
  kind: PdfBlockKind;
  element: Element;
  /** Images belonging to this block (standalone img or flex row members). */
  images: HTMLImageElement[];
  /** Optional caption kept with the preceding image / image-row. */
  caption: Element | null;
  pageBreakBefore: boolean;
  pageBreakAfter: boolean;
  dataPage: number | null;
}

export interface PdfImageSizeHint {
  naturalWidth: number;
  naturalHeight: number;
  attrWidth?: number | null;
  attrHeight?: number | null;
  styleWidthPx?: number | null;
  styleHeightPx?: number | null;
  styleMaxWidthPx?: number | null;
  styleMaxWidthPct?: number | null;
  dataWidth?: number | null;
  dataHeight?: number | null;
  dataWidthRatio?: number | null;
}

export interface PdfImageSize {
  widthPt: number;
  heightPt: number;
}

function parsePositiveNumber(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number.parseFloat(trimmed);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function parseStylePixelValue(style: string, property: string): number | null {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = style.match(new RegExp(`${escaped}\\s*:\\s*([\\d.]+)px`, 'i'));
  return match ? parsePositiveNumber(match[1]) : null;
}

export function parseStylePercentValue(style: string, property: string): number | null {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = style.match(new RegExp(`${escaped}\\s*:\\s*([\\d.]+)\\s*%`, 'i'));
  return match ? parsePositiveNumber(match[1]) : null;
}

export function parseDimensionAttribute(raw: string | null | undefined): number | null {
  if (!raw || !/^\d+(?:\.\d+)?(?:px)?$/i.test(raw.trim())) return null;
  return parsePositiveNumber(raw);
}

/** Convert a CSS-pixel length on the HTML export canvas into PDF points. */
export function cssPxToContentPt(px: number, contentWidthPt = PDF_CONTENT_WIDTH_PT): number {
  return (px / PDF_HTML_REFERENCE_WIDTH_PX) * contentWidthPt;
}

/**
 * Size an image for PDF placement without stretching.
 * Prefer HTML width hints (attrs / style / data-*), else intrinsic CSS size,
 * always capped at the content width. Height always follows the natural aspect ratio.
 */
export function getPdfImageSize(
  hint: PdfImageSizeHint,
  contentWidthPt = PDF_CONTENT_WIDTH_PT,
  maxHeightPt = PDF_CONTENT_HEIGHT_PT,
): PdfImageSize {
  const naturalWidth = Math.max(1, hint.naturalWidth);
  const naturalHeight = Math.max(1, hint.naturalHeight);
  const aspect = naturalHeight / naturalWidth;

  const candidatesPt: number[] = [];

  if (hint.styleMaxWidthPct != null) {
    candidatesPt.push(contentWidthPt * (hint.styleMaxWidthPct / 100));
  }
  if (hint.dataWidthRatio != null) {
    candidatesPt.push(contentWidthPt * Math.min(1, Math.max(0.05, hint.dataWidthRatio)));
  }
  if (hint.styleWidthPx != null) candidatesPt.push(cssPxToContentPt(hint.styleWidthPx, contentWidthPt));
  if (hint.attrWidth != null) candidatesPt.push(cssPxToContentPt(hint.attrWidth, contentWidthPt));
  if (hint.dataWidth != null) candidatesPt.push(cssPxToContentPt(hint.dataWidth, contentWidthPt));
  if (hint.styleMaxWidthPx != null) candidatesPt.push(cssPxToContentPt(hint.styleMaxWidthPx, contentWidthPt));

  // Intrinsic CSS-pixel size as a last resort (mapped through the HTML canvas width).
  candidatesPt.push(cssPxToContentPt(naturalWidth, contentWidthPt));

  let widthPt = Math.min(contentWidthPt, ...candidatesPt.filter((value) => value > 0));
  let heightPt = widthPt * aspect;

  if (hint.styleHeightPx != null || hint.attrHeight != null || hint.dataHeight != null) {
    const heightHintPx = hint.styleHeightPx ?? hint.attrHeight ?? hint.dataHeight ?? null;
    if (heightHintPx != null) {
      const heightHintPt = cssPxToContentPt(heightHintPx, contentWidthPt);
      const widthFromHeight = heightHintPt / aspect;
      if (widthFromHeight < widthPt) {
        widthPt = widthFromHeight;
        heightPt = heightHintPt;
      }
    }
  }

  if (heightPt > maxHeightPt) {
    const scale = maxHeightPt / heightPt;
    widthPt *= scale;
    heightPt = maxHeightPt;
  }

  return {
    widthPt: Math.max(1, widthPt),
    heightPt: Math.max(1, heightPt),
  };
}

export function readImageSizeHint(
  image: HTMLImageElement,
  measured?: { width: number; height: number },
): PdfImageSizeHint {
  const style = image.getAttribute('style') ?? '';
  return {
    naturalWidth: Math.max(1, measured?.width || image.naturalWidth || image.width || 400),
    naturalHeight: Math.max(1, measured?.height || image.naturalHeight || image.height || 300),
    attrWidth: parseDimensionAttribute(image.getAttribute('width')),
    attrHeight: parseDimensionAttribute(image.getAttribute('height')),
    styleWidthPx: parseStylePixelValue(style, 'width'),
    styleHeightPx: parseStylePixelValue(style, 'height'),
    styleMaxWidthPx: parseStylePixelValue(style, 'max-width'),
    styleMaxWidthPct: parseStylePercentValue(style, 'max-width'),
    dataWidth: parsePositiveNumber(image.getAttribute('data-width')),
    dataHeight: parsePositiveNumber(image.getAttribute('data-height')),
    dataWidthRatio: parsePositiveNumber(image.getAttribute('data-width-ratio')),
  };
}

export function hasForcedPageBreakBefore(element: Element): boolean {
  return PAGE_BREAK_BEFORE.test(element.getAttribute('style') ?? '');
}

export function hasForcedPageBreakAfter(element: Element): boolean {
  return PAGE_BREAK_AFTER.test(element.getAttribute('style') ?? '');
}

export function readDataPage(element: Element): number | null {
  const raw = element.getAttribute('data-page');
  if (!raw) return null;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function elementHasPageBreakStyle(element: Element): boolean {
  return PAGE_BREAK_STYLE.test(element.getAttribute('style') ?? '');
}

/**
 * Force a page break when HTML carries an explicit break, or when data-page
 * advances (emitted by the text PDF extract path as <p data-page="N">).
 */
export function shouldForcePageBreakBefore(
  previous: Pick<PdfExportBlock, 'dataPage' | 'pageBreakAfter'> | null,
  current: Pick<PdfExportBlock, 'dataPage' | 'pageBreakBefore'>,
): boolean {
  if (current.pageBreakBefore) return true;
  if (previous?.pageBreakAfter) return true;
  if (
    previous?.dataPage != null
    && current.dataPage != null
    && current.dataPage > previous.dataPage
  ) {
    return true;
  }
  return false;
}

export interface TablePlacementSegment {
  /** Inclusive start body row index (header rows are 0..headerRowCount-1). */
  bodyStart: number;
  /** Exclusive end body row index. */
  bodyEnd: number;
  /** Whether to draw header rows before this body slice. */
  repeatHeader: boolean;
}

export interface TablePlacementPlan {
  /** Move to a fresh page before drawing anything. */
  startOnNewPage: boolean;
  segments: TablePlacementSegment[];
}

function sumRange(values: number[], start: number, end: number): number {
  let total = 0;
  for (let index = start; index < end; index += 1) total += values[index] ?? 0;
  return total;
}

/**
 * Decide how to place a table:
 * - If the whole table fits in the remaining space → keep it here.
 * - Else if it fits on a fresh page → move the whole table.
 * - Else split between rows (never mid-row), repeating header rows on each page.
 */
export function planTablePlacement(options: {
  rowHeights: number[];
  headerRowCount: number;
  remainingOnPage: number;
  pageBodyHeight: number;
  afterGap?: number;
}): TablePlacementPlan {
  const { rowHeights, remainingOnPage, pageBodyHeight } = options;
  const afterGap = options.afterGap ?? 0;
  const headerRowCount = Math.max(0, Math.min(options.headerRowCount, rowHeights.length));
  const bodyStart = headerRowCount;
  const totalHeight = sumRange(rowHeights, 0, rowHeights.length) + afterGap;
  const headerHeight = sumRange(rowHeights, 0, headerRowCount);

  if (rowHeights.length === 0) {
    return { startOnNewPage: false, segments: [] };
  }

  if (totalHeight <= remainingOnPage + 0.5) {
    return {
      startOnNewPage: false,
      segments: [{ bodyStart, bodyEnd: rowHeights.length, repeatHeader: false }],
    };
  }

  if (totalHeight <= pageBodyHeight + 0.5) {
    return {
      startOnNewPage: true,
      segments: [{ bodyStart, bodyEnd: rowHeights.length, repeatHeader: false }],
    };
  }

  // Oversize: split between rows only.
  const startOnNewPage = remainingOnPage < headerHeight + (rowHeights[bodyStart] ?? 0);
  const segments: TablePlacementSegment[] = [];
  let cursor = bodyStart;
  let first = true;

  while (cursor < rowHeights.length) {
    const onFreshPage = startOnNewPage || !first;
    const room = onFreshPage ? pageBodyHeight : remainingOnPage;
    const headerCost = headerRowCount > 0 ? headerHeight : 0;
    let available = room - headerCost;

    // If even one body row cannot fit with the header on the current page, skip to next.
    if (!onFreshPage && available < (rowHeights[cursor] ?? 0)) {
      first = false;
      continue;
    }

    let end = cursor;
    while (end < rowHeights.length) {
      const rowHeight = rowHeights[end] ?? 0;
      if (end > cursor && available < rowHeight) break;
      if (available < rowHeight) {
        // Single row taller than the page body: still emit it alone; renderer may wrap.
        end += 1;
        break;
      }
      available -= rowHeight;
      end += 1;
    }

    segments.push({
      bodyStart: cursor,
      bodyEnd: end,
      repeatHeader: headerRowCount > 0 && (segments.length > 0 || onFreshPage),
    });
    cursor = end;
    first = false;
  }

  if (segments.length === 0) {
    return {
      startOnNewPage: true,
      segments: [{ bodyStart, bodyEnd: rowHeights.length, repeatHeader: false }],
    };
  }

  // First segment on the original page does not "repeat" headers — they are drawn once.
  if (!startOnNewPage) {
    segments[0] = { ...segments[0]!, repeatHeader: false };
  }

  return { startOnNewPage, segments };
}

/**
 * Widow/orphan control for wrapped paragraph / list lines.
 * Prefer moving the whole block when fewer than min lines would remain on the
 * current page, and avoid leaving fewer than min lines alone on the next page.
 */
export function planTextLinePlacement(options: {
  lineCount: number;
  lineHeight: number;
  remainingOnPage: number;
  pageBodyHeight: number;
  minOrphanLines?: number;
  minWidowLines?: number;
  extraAfter?: number;
}): { startOnNewPage: boolean; segments: Array<{ startLine: number; endLine: number }> } {
  const lineCount = Math.max(0, options.lineCount);
  const lineHeight = Math.max(0.1, options.lineHeight);
  const minOrphan = options.minOrphanLines ?? MIN_ORPHAN_LINES;
  const minWidow = options.minWidowLines ?? MIN_WIDOW_LINES;
  const extraAfter = options.extraAfter ?? 0;
  const totalHeight = lineCount * lineHeight + extraAfter;

  if (lineCount === 0) return { startOnNewPage: false, segments: [] };

  if (totalHeight <= options.remainingOnPage + 0.5) {
    return { startOnNewPage: false, segments: [{ startLine: 0, endLine: lineCount }] };
  }

  const linesFittingNow = Math.floor(options.remainingOnPage / lineHeight);
  if (lineCount <= Math.floor(options.pageBodyHeight / lineHeight) && linesFittingNow < minOrphan) {
    return { startOnNewPage: true, segments: [{ startLine: 0, endLine: lineCount }] };
  }

  const segments: Array<{ startLine: number; endLine: number }> = [];
  let cursor = 0;
  let room = options.remainingOnPage;
  let first = true;

  while (cursor < lineCount) {
    const maxLines = Math.max(0, Math.floor(room / lineHeight));
    if (first && maxLines < minOrphan && lineCount > maxLines) {
      first = false;
      room = options.pageBodyHeight;
      continue;
    }
    if (maxLines <= 0) {
      first = false;
      room = options.pageBodyHeight;
      continue;
    }

    let take = Math.min(lineCount - cursor, maxLines);
    const remainingLines = lineCount - cursor - take;
    if (remainingLines > 0 && remainingLines < minWidow && take > minOrphan) {
      take = Math.max(minOrphan, take - (minWidow - remainingLines));
    }
    take = Math.max(1, take);

    segments.push({ startLine: cursor, endLine: cursor + take });
    cursor += take;
    first = false;
    room = options.pageBodyHeight;
  }

  const startOnNewPage = segments[0]?.startLine === 0
    && linesFittingNow < Math.min(minOrphan, lineCount)
    && totalHeight > options.remainingOnPage;

  return { startOnNewPage, segments };
}

/**
 * A heading must not sit alone at the bottom of a page: keep it with the next block.
 */
export function planHeadingKeepTogether(options: {
  headingHeight: number;
  nextBlockHeight: number;
  remainingOnPage: number;
}): { moveToNextPage: boolean } {
  const needed = options.headingHeight + Math.max(0, options.nextBlockHeight);
  if (needed <= options.remainingOnPage + 0.5) {
    return { moveToNextPage: false };
  }
  return { moveToNextPage: true };
}

export function isFlexImageRow(element: Element): boolean {
  if (element.tagName.toLowerCase() !== 'div') return false;
  const style = (element.getAttribute('style') ?? '').toLowerCase();
  if (!/(?:^|;)\s*display\s*:\s*flex\b/.test(style)) return false;
  const images = Array.from(element.children).filter((child) => child.tagName.toLowerCase() === 'img');
  return images.length >= 2;
}

function isCaptionLike(element: Element): boolean {
  const tag = element.tagName.toLowerCase();
  if (tag === 'caption') return true;
  if (tag !== 'p' && tag !== 'small') return false;
  const text = (element.textContent || '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > 160) return false;
  if (element.querySelector('img, table, ul, ol')) return false;
  return true;
}

function blockKindFor(element: Element): PdfBlockKind {
  const tag = element.tagName.toLowerCase();
  if (/^h[1-6]$/.test(tag)) return 'heading';
  if (tag === 'p') return 'paragraph';
  if (tag === 'li') return 'list-item';
  if (tag === 'table') return 'table';
  if (tag === 'img') return 'image';
  if (tag === 'hr') return 'hr';
  if (isFlexImageRow(element)) return 'image-row';
  return 'other';
}

function isHeadingTag(tag: string): boolean {
  return /^h[1-4]$/.test(tag);
}

/**
 * Collect top-level export blocks, preserving flex image rows and attaching
 * short caption paragraphs to the preceding image / image-row.
 */
export function collectPdfExportBlocks(root: Element): PdfExportBlock[] {
  const raw: Element[] = [];
  const walk = (element: Element): void => {
    const tag = element.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style') return;
    if (isFlexImageRow(element)) {
      raw.push(element);
      return;
    }
    if (tag === 'table' || tag === 'img' || tag === 'hr') {
      raw.push(element);
      return;
    }
    if (/^h[1-6]$/.test(tag) || tag === 'p' || tag === 'li' || tag === 'pre' || tag === 'blockquote') {
      raw.push(element);
      return;
    }
    if (element.children.length === 0) {
      if (element.textContent?.trim()) raw.push(element);
      return;
    }
    Array.from(element.children).forEach(walk);
  };
  walk(root);

  const blocks: PdfExportBlock[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const element = raw[index]!;
    const kind = blockKindFor(element);
    let caption: Element | null = null;
    if ((kind === 'image' || kind === 'image-row') && index + 1 < raw.length) {
      const next = raw[index + 1]!;
      if (isCaptionLike(next) && blockKindFor(next) === 'paragraph') {
        caption = next;
        index += 1;
      }
    }
    if (kind === 'table') {
      const tableCaption = element.querySelector(':scope > caption');
      if (tableCaption) caption = tableCaption;
    }

    const images: HTMLImageElement[] = kind === 'image-row'
      ? Array.from(element.children).filter((child): child is HTMLImageElement => (
        child instanceof HTMLImageElement
      ))
      : kind === 'image' && element instanceof HTMLImageElement
        ? [element]
        : Array.from(element.querySelectorAll(':scope img')).filter(
          (child): child is HTMLImageElement => child instanceof HTMLImageElement,
        );

    blocks.push({
      kind,
      element,
      images,
      caption,
      pageBreakBefore: hasForcedPageBreakBefore(element),
      pageBreakAfter: hasForcedPageBreakAfter(element)
        || (caption ? hasForcedPageBreakAfter(caption) : false),
      dataPage: readDataPage(element) ?? (caption ? readDataPage(caption) : null),
    });
  }
  return blocks;
}

export function isSectionHeading(block: PdfExportBlock): boolean {
  return block.kind === 'heading' && isHeadingTag(block.element.tagName.toLowerCase());
}

/**
 * Place a keep-together unit (image + caption, or heading + next) on the page.
 * Never shrink the unit to fit leftover space — move to the next page instead,
 * unless the unit itself is taller than a full page body.
 */
export function planKeepTogetherPlacement(options: {
  unitHeight: number;
  remainingOnPage: number;
  pageBodyHeight: number;
}): { startOnNewPage: boolean; shrinkToFitPage: boolean } {
  if (options.unitHeight <= options.remainingOnPage + 0.5) {
    return { startOnNewPage: false, shrinkToFitPage: false };
  }
  if (options.unitHeight <= options.pageBodyHeight + 0.5) {
    return { startOnNewPage: true, shrinkToFitPage: false };
  }
  return { startOnNewPage: true, shrinkToFitPage: true };
}
