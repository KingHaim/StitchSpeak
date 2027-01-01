/**
 * Layout and pagination decisions for the searchable PDF exporter. Everything
 * here is independent of jsPDF, so it can be tested on its own.
 */

export const PDF_PAGE_MARGIN_PT = 36;
/** Outer width of the HTML export, and its text column inside the 36px padding. */
export const PDF_HTML_REFERENCE_WIDTH_PX = 816;
const HTML_CONTENT_WIDTH_PX = PDF_HTML_REFERENCE_WIDTH_PX - 72;
export const MIN_ORPHAN_LINES = 2;
export const MIN_WIDOW_LINES = 2;
const EPSILON = 0.5;

const BREAK_VALUE = '(?:always|page|left|right|recto|verso)\\b';
const BREAK_BEFORE = new RegExp(`(?:^|;)\\s*(?:page-)?break-before\\s*:\\s*${BREAK_VALUE}`, 'i');
const BREAK_AFTER = new RegExp(`(?:^|;)\\s*(?:page-)?break-after\\s*:\\s*${BREAK_VALUE}`, 'i');
const BLOCK_SELECTOR = 'address,article,aside,blockquote,div,dl,figure,figcaption,h1,h2,h3,h4,h5,h6,hr,img,li,main,ol,p,pre,section,table,ul';

export type PdfBlockKind = 'heading' | 'text' | 'table' | 'image' | 'image-row' | 'hr';

export interface PdfExportBlock {
  kind: PdfBlockKind;
  element: Element;
  images: HTMLImageElement[];
  /** Caption drawn with the image or table it belongs to. */
  caption: Element | null;
  pageBreakBefore: boolean;
  /** Source page this block belongs to, when the HTML carries data-page markers. */
  dataPage: number | null;
  /** Set on the first text of a list item, which carries its bullet or number. */
  listItem: Element | null;
  listDepth: number;
}

function styleOf(element: Element): string {
  return element.getAttribute('style') ?? '';
}

function parseStyleLength(style: string, property: string, unit: 'px' | '%'): number | null {
  const match = style.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([\\d.]+)\\s*${unit}`, 'i'));
  const value = match ? Number.parseFloat(match[1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
}

function parseLengthAttribute(element: Element, name: string): number | null {
  const raw = element.getAttribute(name)?.trim();
  if (!raw || !/^\d+(?:\.\d+)?(?:px)?$/i.test(raw)) return null;
  const value = Number.parseFloat(raw);
  return value > 0 ? value : null;
}

export interface ImageSizeContext {
  /** Real pixel size of the image data, not the element's (unloaded) naturalWidth. */
  naturalWidth: number;
  naturalHeight: number;
  /** Width of the column the image sits in. */
  availableWidth: number;
  maxHeight: number;
  /** Full text column; defines the CSS px scale. Defaults to availableWidth. */
  contentWidth?: number;
  /** Full page width; extracted photos record their width as a share of it. */
  pageWidth?: number;
}

/** Size an image from its HTML hints. The intrinsic aspect ratio always wins. */
export function getPdfImageSize(
  image: Element,
  context: ImageSizeContext,
): { width: number; height: number } {
  const contentWidth = context.contentWidth ?? context.availableWidth;
  const pxToPt = contentWidth / HTML_CONTENT_WIDTH_PX;
  const naturalWidth = Math.max(1, context.naturalWidth);
  const aspect = Math.max(1, context.naturalHeight) / naturalWidth;
  const style = styleOf(image);

  const widthPct = parseStyleLength(style, 'width', '%');
  const maxWidthPct = parseStyleLength(style, 'max-width', '%');
  const widthPx = parseStyleLength(style, 'width', 'px')
    ?? parseLengthAttribute(image, 'width') ?? parseLengthAttribute(image, 'data-width');
  const heightPx = parseStyleLength(style, 'height', 'px')
    ?? parseLengthAttribute(image, 'height') ?? parseLengthAttribute(image, 'data-height');
  const maxWidthPx = parseStyleLength(style, 'max-width', 'px');
  const maxHeightPx = parseStyleLength(style, 'max-height', 'px');

  // Photos extracted from a PDF carry alt="IMG_n" and a max-width that records
  // their share of the source page. The server clamps tiny images up to 15%.
  const sourceShare = /^IMG_\d+$/.test(image.getAttribute('alt') ?? '')
    && maxWidthPct !== null && maxWidthPct > 15 && context.pageWidth
    ? (maxWidthPct / 100) * context.pageWidth
    : null;

  let width: number;
  if (widthPct !== null) width = (widthPct / 100) * context.availableWidth;
  else if (widthPx !== null) width = widthPx * pxToPt;
  else if (heightPx !== null) width = (heightPx * pxToPt) / aspect;
  else width = sourceShare ?? naturalWidth * pxToPt;

  // Conflicting width and height form a bounding box instead of stretching.
  if (heightPx !== null) width = Math.min(width, (heightPx * pxToPt) / aspect);
  if (maxWidthPx !== null) width = Math.min(width, maxWidthPx * pxToPt);
  if (maxHeightPx !== null) width = Math.min(width, (maxHeightPx * pxToPt) / aspect);
  if (maxWidthPct !== null && sourceShare === null) {
    width = Math.min(width, (maxWidthPct / 100) * context.availableWidth);
  }
  width = Math.max(1, Math.min(width, context.availableWidth, context.maxHeight / aspect));
  return { width, height: width * aspect };
}

export function isCentered(element: Element): boolean {
  if (/(?:^|;)\s*margin\s*:[^;]*\bauto\b/i.test(styleOf(element))) return true;
  if (/(?:^|;)\s*justify-content\s*:\s*center/i.test(styleOf(element))) return true;
  const parent = element.parentElement;
  return parent !== null && /(?:^|;)\s*text-align\s*:\s*center/i.test(styleOf(parent));
}

export function floatSide(element: Element): 'left' | 'right' | null {
  const side = styleOf(element).match(/(?:^|;)\s*float\s*:\s*(left|right)\b/i)?.[1]?.toLowerCase();
  return side === 'left' || side === 'right' ? side : null;
}

function flexWeight(image: Element): number | null {
  const raw = styleOf(image).match(/(?:^|;)\s*flex(?:-grow)?\s*:\s*([\d.]+)/i)?.[1];
  const value = raw ? Number.parseFloat(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Width of a side-by-side row and of each image slot in it. */
export function planImageRow(
  row: Element,
  images: Element[],
  options: { contentWidth: number; pageWidth: number; gap: number },
): { slots: number[]; fillsSlots: boolean } {
  const pct = parseStyleLength(styleOf(row), 'width', '%');
  const rowWidth = pct === null || pct >= 100
    ? options.contentWidth
    : Math.min(options.contentWidth, (pct / 100) * options.pageWidth);
  const usable = rowWidth - options.gap * (images.length - 1);
  const weights = images.map(flexWeight);
  const fillsSlots = weights.every((weight) => weight !== null);
  const resolved = weights.map((weight) => (fillsSlots ? weight ?? 1 : 1));
  const total = resolved.reduce((sum, weight) => sum + weight, 0);
  return { slots: resolved.map((weight) => (weight / total) * usable), fillsSlots };
}

export interface TableSegment {
  bodyStart: number;
  bodyEnd: number;
  repeatHeader: boolean;
}

/**
 * Keep a table whole wherever it fits on one page. Taller tables split between
 * rows, never through a rowspan group unless the group is itself too tall.
 */
export function planTablePlacement(options: {
  rowHeights: number[];
  headerRowCount: number;
  remainingOnPage: number;
  pageBodyHeight: number;
  /** True when a rowspan ties row i to row i + 1. */
  keepWithNext?: boolean[];
  /** The table follows a heading that must not be left behind. */
  mustStartHere?: boolean;
}): { startOnNewPage: boolean; segments: TableSegment[] } {
  const { rowHeights, headerRowCount, remainingOnPage, pageBodyHeight } = options;
  const sum = (from: number, to: number): number => rowHeights.slice(from, to).reduce((a, b) => a + b, 0);
  const rowCount = rowHeights.length;
  if (rowCount === 0) return { startOnNewPage: false, segments: [] };

  const whole: TableSegment[] = [{ bodyStart: headerRowCount, bodyEnd: rowCount, repeatHeader: false }];
  const total = sum(0, rowCount);
  if (total <= remainingOnPage + EPSILON) return { startOnNewPage: false, segments: whole };
  if (total <= pageBodyHeight + EPSILON && !options.mustStartHere) {
    return { startOnNewPage: true, segments: whole };
  }
  if (headerRowCount >= rowCount) return { startOnNewPage: !options.mustStartHere, segments: whole };

  const headerHeight = sum(0, headerRowCount);
  const freshRoom = pageBodyHeight - headerHeight;
  const units: Array<{ start: number; end: number; height: number }> = [];
  for (let start = headerRowCount; start < rowCount;) {
    const limit = options.mustStartHere && units.length === 0
      ? Math.min(freshRoom, remainingOnPage - headerHeight)
      : freshRoom;
    let end = start + 1;
    while (end < rowCount && options.keepWithNext?.[end - 1]) end += 1;
    if (sum(start, end) > limit + EPSILON) end = start + 1;
    units.push({ start, end, height: sum(start, end) });
    start = end;
  }

  let room = remainingOnPage - headerHeight;
  const startOnNewPage = !options.mustStartHere && units[0].height > room + EPSILON;
  if (startOnNewPage) room = freshRoom;

  const segments: TableSegment[] = [];
  let segmentStart = headerRowCount;
  for (const unit of units) {
    if (unit.height > room + EPSILON && unit.start > segmentStart) {
      segments.push({ bodyStart: segmentStart, bodyEnd: unit.start, repeatHeader: segments.length > 0 });
      segmentStart = unit.start;
      room = freshRoom;
    }
    room -= unit.height;
  }
  segments.push({ bodyStart: segmentStart, bodyEnd: rowCount, repeatHeader: segments.length > 0 });
  return { startOnNewPage, segments };
}

/** Split wrapped lines over pages with at least two lines on either side of a break. */
export function planTextLinePlacement(options: {
  lineCount: number;
  lineHeight: number;
  remainingOnPage: number;
  pageBodyHeight: number;
}): { startOnNewPage: boolean; segments: Array<{ startLine: number; endLine: number }> } {
  const capacity = (room: number): number => Math.max(0, Math.floor((room + EPSILON) / options.lineHeight));
  const perPage = Math.max(MIN_ORPHAN_LINES + MIN_WIDOW_LINES, capacity(options.pageBodyHeight));
  const segments: Array<{ startLine: number; endLine: number }> = [];
  let startOnNewPage = false;
  let room = capacity(options.remainingOnPage);
  let line = 0;
  while (line < options.lineCount) {
    const left = options.lineCount - line;
    let take = Math.min(left, room);
    const carried = left - take;
    if (carried > 0 && carried < MIN_WIDOW_LINES) take -= MIN_WIDOW_LINES - carried;
    if (take < left && take < MIN_ORPHAN_LINES) {
      startOnNewPage = true;
      room = perPage;
      continue;
    }
    segments.push({ startLine: line, endLine: line + take });
    line += take;
    room = perPage;
  }
  return { startOnNewPage, segments };
}

function isInlineNode(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) return true;
  if (!(node instanceof Element)) return false;
  return !node.matches(`${BLOCK_SELECTOR},script,style`) && !node.querySelector(BLOCK_SELECTOR);
}

function isImage(element: Element): element is HTMLImageElement {
  return element.tagName.toLowerCase() === 'img';
}

export function isImageRow(element: Element): boolean {
  return /(?:^|;)\s*display\s*:\s*flex\b/i.test(styleOf(element))
    && element.children.length > 0
    && Array.from(element.children).every(isImage)
    && !element.textContent?.trim();
}

/** Only text that is marked up or worded as a caption, so body copy stays body copy. */
function isCaption(element: Element): boolean {
  const tag = element.tagName.toLowerCase();
  if (tag === 'figcaption') return true;
  if (tag !== 'p') return false;
  const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > 160) return false;
  if (/\bcaption\b/i.test(element.className)) return true;
  if (/^(?:photo|foto|fig(?:ure|ura|\.)?|abb(?:ildung|\.)?|bild|image|imagen|immagine)\s*\d+/i.test(text)) return true;
  const only = element.children.length === 1 ? element.children[0] : null;
  return only !== null && /^(?:em|i|small)$/i.test(only.tagName)
    && (only.textContent ?? '').replace(/\s+/g, ' ').trim() === text;
}

/** Flatten the document into drawable blocks, in reading order. */
export function collectPdfExportBlocks(root: Element): PdfExportBlock[] {
  const blocks: PdfExportBlock[] = [];
  let pendingBreak = false;
  let dataPage: number | null = null;
  let pendingListItem: Element | null = null;
  let listDepth = 0;

  const push = (kind: PdfBlockKind, element: Element): void => {
    const previous = blocks[blocks.length - 1];
    if (
      kind === 'text' && !pendingBreak && !pendingListItem && isCaption(element) && previous && !previous.caption
      && (previous.kind === 'image' || previous.kind === 'image-row')
      && !(dataPage !== null && previous.dataPage !== null && dataPage > previous.dataPage)
    ) {
      previous.caption = element;
      return;
    }
    blocks.push({
      kind,
      element,
      images: isImage(element) ? [element] : Array.from(element.querySelectorAll('img')),
      caption: kind === 'table' ? element.querySelector('caption') : null,
      pageBreakBefore: pendingBreak,
      dataPage,
      listItem: kind === 'text' ? pendingListItem : null,
      listDepth,
    });
    pendingBreak = false;
    if (kind === 'text') pendingListItem = null;
  };

  const walkChildren = (element: Element): void => {
    let inline: Node[] = [];
    const flush = (): void => {
      if (inline.some((node) => node.textContent?.trim())) {
        const paragraph = element.ownerDocument.createElement('p');
        inline.forEach((node) => paragraph.appendChild(node.cloneNode(true)));
        push('text', paragraph);
      }
      inline = [];
    };
    for (const node of Array.from(element.childNodes)) {
      const marked = node instanceof Element
        && (node.hasAttribute('data-page') || BREAK_BEFORE.test(styleOf(node)) || BREAK_AFTER.test(styleOf(node)));
      if (isInlineNode(node) && !marked) {
        inline.push(node);
        continue;
      }
      flush();
      if (node instanceof Element) walk(node);
    }
    flush();
  };

  const walk = (element: Element): void => {
    const tag = element.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style') return;
    if (BREAK_BEFORE.test(styleOf(element))) pendingBreak = true;
    const page = Number.parseFloat(element.getAttribute('data-page') ?? '');
    if (page > 0) dataPage = page;

    if (tag === 'table') push('table', element);
    else if (tag === 'hr') push('hr', element);
    else if (isImage(element)) push('image', element);
    else if (isImageRow(element)) push('image-row', element);
    else if (/^h[1-6]$/.test(tag)) push('heading', element);
    else if (tag === 'li') {
      pendingListItem = element;
      listDepth += 1;
      walkChildren(element);
      listDepth -= 1;
      pendingListItem = null;
    } else if (/^(?:p|pre|blockquote|figcaption)$/.test(tag) && !element.querySelector(BLOCK_SELECTOR)) {
      if (element.textContent?.trim()) push('text', element);
    } else walkChildren(element);

    if (BREAK_AFTER.test(styleOf(element))) pendingBreak = true;
  };

  walk(root);
  return blocks;
}

/** Explicit break styles, or a data-page marker moving on to a later source page. */
export function shouldForcePageBreakBefore(
  previous: Pick<PdfExportBlock, 'dataPage'> | null,
  current: Pick<PdfExportBlock, 'dataPage' | 'pageBreakBefore'>,
): boolean {
  if (!previous) return false;
  return current.pageBreakBefore
    || (previous.dataPage !== null && current.dataPage !== null && current.dataPage > previous.dataPage);
}
