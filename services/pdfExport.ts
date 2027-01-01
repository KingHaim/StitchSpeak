import { PDF_FONT_FAMILY, registerNotoSans } from './pdfFonts';
import { readImageHeader } from './imageHeader';
import {
  MIN_ORPHAN_LINES,
  MIN_WIDOW_LINES,
  PDF_HTML_REFERENCE_WIDTH_PX,
  PDF_PAGE_MARGIN_PT,
  collectPdfExportBlocks,
  floatSide,
  getPdfImageSize,
  isCentered,
  planImageRow,
  planTablePlacement,
  planTextLinePlacement,
  shouldForcePageBreakBefore,
  type PdfExportBlock,
} from './pdfLayout';

const EXPORT_WIDTH_PX = PDF_HTML_REFERENCE_WIDTH_PX;
const EMU_PER_PIXEL = 9525;
// US Letter with 1-inch margins has a 6.5 × 9-inch content area at 96 CSS px/in.
// Leave some vertical breathing room so an inline image and its paragraph mark
// cannot cross the printable boundary in Word/LibreOffice.
export const MAX_DOCX_IMAGE_WIDTH_PX = 624;
export const MAX_DOCX_IMAGE_HEIGHT_PX = 792;

const PATTERN_EXPORT_CSS = `
  .pdf-pattern {
    width: ${EXPORT_WIDTH_PX}px;
    box-sizing: border-box;
    background: #ffffff;
    color: #000000 !important;
    font-family: Arial, Helvetica, sans-serif !important;
    font-size: 16px;
    line-height: 1.75;
    padding: 32px 36px;
  }
  .pdf-pattern * {
    color: #000000 !important;
    font-family: Arial, Helvetica, sans-serif !important;
  }
  .pdf-pattern h1, .pdf-pattern h2, .pdf-pattern h3,
  .pdf-pattern h4, .pdf-pattern h5, .pdf-pattern h6 {
    color: #000000;
    margin: 1.5em 0 0.5em;
    line-height: 1.3;
    font-family: inherit;
  }
  .pdf-pattern h1 { font-size: 2rem; font-weight: 700; margin-top: 0; }
  .pdf-pattern h2 { font-size: 1.5rem; font-weight: 700; border-bottom: 1px solid #E8DDD3; padding-bottom: 0.25em; }
  .pdf-pattern h3 { font-size: 1.25rem; font-weight: 600; }
  .pdf-pattern h4 { font-size: 1.05rem; font-weight: 600; }
  .pdf-pattern p { margin: 0 0 0.75em; }
  .pdf-pattern ul, .pdf-pattern ol { margin: 0 0 0.75em 1.5rem; padding: 0; }
  .pdf-pattern ul { list-style: disc; }
  .pdf-pattern ol { list-style: decimal; }
  .pdf-pattern li { margin-bottom: 0.25em; }
  .pdf-pattern strong { font-weight: 700; }
  .pdf-pattern em { font-style: italic; }
  .pdf-pattern img { display: block; max-width: 100%; height: auto; }
  .pdf-pattern table {
    width: 100%;
    border-collapse: collapse;
    margin: 1em 0;
    font-size: 0.95rem;
  }
  .pdf-pattern th, .pdf-pattern td {
    border: 1px solid #E8DDD3;
    padding: 0.5em 0.75em;
    text-align: left;
  }
  .pdf-pattern th {
    background: #FAF6F1;
    font-weight: 600;
    color: #000000;
  }
  .pdf-pattern tr:nth-child(even) td { background: #FDFBF9; }
  .pdf-pattern hr {
    border: none;
    border-top: 1px solid #E8DDD3;
    margin: 1.5em 0;
  }
`;

function sanitizeFileName(value: string): string {
  const cleaned = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'translated-pattern';
}

function sanitizeDownloadFileName(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '');
  return cleaned || 'translated-pattern';
}

function stripFileExtension(fileName: string): string {
  return fileName.replace(/\.[^./\\]+$/, '');
}

function getPatternTitle(html: string): string {
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
  return doc.querySelector('h1')?.textContent?.trim() || 'translated-pattern';
}

function getBaseFileName(html: string): string {
  return sanitizeFileName(getPatternTitle(html));
}

export interface PatternExportOptions {
  sourceFileName?: string;
  languageCode?: string;
}

// Export filenames follow the market abbreviations commonly used by pattern
// designers. Keep these separate from the ISO 639-1 codes used internally for
// translation and glossary lookup (for example da → DK, sv → SE).
export const EXPORT_FILE_LANGUAGE_CODES: Readonly<Record<string, string>> = {
  en: 'EN',
  de: 'DE',
  fr: 'FR',
  es: 'ES',
  it: 'IT',
  nl: 'NL',
  sv: 'SE',
  no: 'NO',
  da: 'DK',
  fi: 'FI',
  pt: 'PT',
  ja: 'JP',
  ko: 'KR',
  ru: 'RU',
};

export function getExportLanguageCode(languageCode?: string): string | undefined {
  const normalized = languageCode?.trim().toLowerCase();
  if (!normalized) return undefined;
  return EXPORT_FILE_LANGUAGE_CODES[normalized] ?? normalized.toUpperCase();
}

export function getExportBaseFileName(html: string, options: PatternExportOptions = {}): string {
  const sourceBaseName = options.sourceFileName
    ? sanitizeDownloadFileName(stripFileExtension(options.sourceFileName))
    : getBaseFileName(html);
  const languageSuffix = getExportLanguageCode(options.languageCode);

  return languageSuffix ? `${sourceBaseName} ${languageSuffix}` : sourceBaseName;
}

function getExportFileName(html: string, extension: string, options?: PatternExportOptions): string {
  return `${getExportBaseFileName(html, options)}.${extension}`;
}

interface DocxImage {
  relationshipId: string;
  fileName: string;
  contentType: string;
  data: Uint8Array;
  widthEmu: number;
  heightEmu: number;
  altText: string;
}

interface DocxBuildContext {
  imageMap: WeakMap<HTMLImageElement, DocxImage>;
  titleSeen: boolean;
  previousBlockWasCoverHeading: boolean;
}

function triggerDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function htmlToPlainText(html: string): string {
  const container = document.createElement('div');
  container.innerHTML = html;

  container.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  container.querySelectorAll('li').forEach((li) => {
    li.insertAdjacentText('beforebegin', '• ');
    li.insertAdjacentText('afterend', '\n');
  });
  container
    .querySelectorAll('p, h1, h2, h3, h4, h5, h6, div, tr')
    .forEach((el) => el.insertAdjacentText('afterend', '\n'));

  const text = container.textContent || '';
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

interface TextRunOptions {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
}

function textRunProperties(options: TextRunOptions = {}): string {
  return [
    options.bold ? '<w:b/>' : '',
    options.italic ? '<w:i/>' : '',
    options.underline ? '<w:u w:val="single"/>' : '',
  ].join('');
}

function textRun(text: string, options: TextRunOptions = {}): string {
  if (!text) return '';
  const properties = textRunProperties(options);
  const body = text.split(/(\t|\n)/).map((part) => {
    if (part === '\t') return '<w:tab/>';
    if (part === '\n') return '<w:br/>';
    if (!part) return '';
    return `<w:t xml:space="preserve">${escapeXml(part)}</w:t>`;
  }).join('');

  return `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ''}${body}</w:r>`;
}

type ParagraphAlignment = 'left' | 'center' | 'right' | 'both';

function paragraph(runs: string, styleId?: string, alignment?: ParagraphAlignment): string {
  const properties = [
    styleId ? `<w:pStyle w:val="${styleId}"/>` : '',
    alignment ? `<w:jc w:val="${alignment}"/>` : '',
  ].filter(Boolean).join('');
  return `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ''}${runs}</w:p>`;
}

function isBlockElement(element: Element): boolean {
  return /^(h[1-6]|p|div|section|article|li|ul|ol|table|tbody|thead|tfoot|tr|img)$/.test(element.tagName.toLowerCase());
}

function hasBlockChildren(element: Element): boolean {
  return Array.from(element.children).some(isBlockElement);
}

function getImageExtension(contentType: string): string | null {
  switch (contentType.toLowerCase()) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    default:
      return null;
  }
}

function base64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, '');
  // Prefer Buffer when present (Node / Vitest). jsdom's atob rejects some
  // valid JPEG payloads produced by native canvas implementations.
  const BufferCtor = (globalThis as { Buffer?: { from: (value: string, encoding: string) => Uint8Array } }).Buffer;
  if (BufferCtor) {
    return Uint8Array.from(BufferCtor.from(cleaned, 'base64'));
  }
  const binary = window.atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function sourceToImageBytes(src: string): Promise<{ contentType: string; data: Uint8Array } | null> {
  if (src.startsWith('data:')) {
    const match = src.match(/^data:([^;,]+)(;base64)?,([\s\S]*)$/);
    if (!match) return null;
    const contentType = match[1];
    const isBase64 = Boolean(match[2]);
    const payload = match[3];
    const data = isBase64
      ? base64ToBytes(payload)
      : new TextEncoder().encode(decodeURIComponent(payload));
    return { contentType, data };
  }

  try {
    const response = await fetch(src);
    if (!response.ok) return null;
    const blob = await response.blob();
    return {
      contentType: blob.type || 'image/png',
      data: new Uint8Array(await blob.arrayBuffer()),
    };
  } catch {
    return null;
  }
}

async function measureImage(src: string): Promise<{ width: number; height: number }> {
  const fallback = { width: MAX_DOCX_IMAGE_WIDTH_PX, height: Math.round(MAX_DOCX_IMAGE_WIDTH_PX * 0.75) };

  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      resolve({
        width: image.naturalWidth || fallback.width,
        height: image.naturalHeight || fallback.height,
      });
    };
    image.onerror = () => resolve(fallback);
    image.src = src;
  });
}

function parseStylePixelValue(style: string, property: string): number | null {
  const escapedProperty = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = style.match(new RegExp(`${escapedProperty}\\s*:\\s*([\\d.]+)px`, 'i'));
  if (!match) return null;
  const value = Number.parseFloat(match[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function parseDimensionAttribute(image: HTMLImageElement, attribute: string): number | null {
  const raw = image.getAttribute(attribute)?.trim();
  if (!raw || !/^\d+(?:\.\d+)?(?:px)?$/i.test(raw)) return null;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function getDocxImageSize(
  image: HTMLImageElement,
  measured: { width: number; height: number },
): { width: number; height: number } {
  const style = image.getAttribute('style') ?? '';
  const styledWidth = parseStylePixelValue(style, 'width') ?? parseDimensionAttribute(image, 'width');
  const styledHeight = parseStylePixelValue(style, 'height') ?? parseDimensionAttribute(image, 'height');
  const maxWidth = parseStylePixelValue(style, 'max-width');
  const maxHeight = parseStylePixelValue(style, 'max-height');

  const naturalWidth = Math.max(1, measured.width);
  const naturalHeight = Math.max(1, measured.height);
  const requestedScales = [
    styledWidth ? styledWidth / naturalWidth : null,
    styledHeight ? styledHeight / naturalHeight : null,
  ].filter((scale): scale is number => scale !== null);
  let scale = requestedScales.length > 0 ? Math.min(...requestedScales) : 1;

  const limitingScales = [
    maxWidth ? maxWidth / naturalWidth : null,
    maxHeight ? maxHeight / naturalHeight : null,
    MAX_DOCX_IMAGE_WIDTH_PX / naturalWidth,
    MAX_DOCX_IMAGE_HEIGHT_PX / naturalHeight,
  ].filter((candidate): candidate is number => candidate !== null);
  scale = Math.min(scale, ...limitingScales);

  const width = naturalWidth * scale;
  const height = naturalHeight * scale;

  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
}

function elementAlignment(element: Element): ParagraphAlignment | undefined {
  const explicit = element.getAttribute('align')?.toLowerCase();
  const style = element.getAttribute('style') ?? '';
  const styled = style.match(/(?:^|;)\s*text-align\s*:\s*(left|center|right|justify)\b/i)?.[1]?.toLowerCase();
  const value = styled ?? explicit;
  if (value === 'justify') return 'both';
  return value === 'left' || value === 'center' || value === 'right' ? value : undefined;
}

function imageRun(image: DocxImage): string {
  return `<w:r>
  <w:drawing>
    <wp:inline distT="0" distB="0" distL="0" distR="0">
      <wp:extent cx="${image.widthEmu}" cy="${image.heightEmu}"/>
      <wp:docPr id="${image.relationshipId.replace(/\D/g, '') || '1'}" name="${escapeXml(image.altText || image.fileName)}"/>
      <wp:cNvGraphicFramePr>
        <a:graphicFrameLocks noChangeAspect="1"/>
      </wp:cNvGraphicFramePr>
      <a:graphic>
        <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
          <pic:pic>
            <pic:nvPicPr>
              <pic:cNvPr id="0" name="${escapeXml(image.fileName)}"/>
              <pic:cNvPicPr/>
            </pic:nvPicPr>
            <pic:blipFill>
              <a:blip r:embed="${image.relationshipId}"/>
              <a:stretch><a:fillRect/></a:stretch>
            </pic:blipFill>
            <pic:spPr>
              <a:xfrm>
                <a:off x="0" y="0"/>
                <a:ext cx="${image.widthEmu}" cy="${image.heightEmu}"/>
              </a:xfrm>
              <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
            </pic:spPr>
          </pic:pic>
        </a:graphicData>
      </a:graphic>
    </wp:inline>
  </w:drawing>
</w:r>`;
}

function inlineRuns(node: Node, context: DocxBuildContext, options: TextRunOptions = {}): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return textRun(node.textContent ?? '', options);
  }

  if (!(node instanceof HTMLElement)) return '';

  const tagName = node.tagName.toLowerCase();
  if (tagName === 'br') {
    return '<w:r><w:br/></w:r>';
  }
  if (tagName === 'img' && node instanceof HTMLImageElement) {
    const image = context.imageMap.get(node);
    return image ? imageRun(image) : '';
  }

  const inlineStyle = node.getAttribute('style')?.toLowerCase() ?? '';
  const nextOptions: TextRunOptions = {
    bold:
      options.bold ||
      tagName === 'strong' ||
      tagName === 'b' ||
      /font-weight\s*:\s*(bold|[6-9]00)/.test(inlineStyle),
    italic:
      options.italic ||
      tagName === 'em' ||
      tagName === 'i' ||
      /font-style\s*:\s*italic/.test(inlineStyle),
    underline:
      options.underline ||
      tagName === 'u' ||
      /text-decoration[^;]*underline/.test(inlineStyle),
  };

  return Array.from(node.childNodes).map((child) => inlineRuns(child, context, nextOptions)).join('');
}

function blockToDocx(node: Element, context: DocxBuildContext, listPrefix?: string): string {
  const tagName = node.tagName.toLowerCase();
  if (tagName === 'img') {
    if (context.titleSeen) context.previousBlockWasCoverHeading = false;
    return paragraph(inlineRuns(node, context));
  }

  const runs = Array.from(node.childNodes).map((child) => inlineRuns(child, context)).join('');

  switch (tagName) {
    case 'h1': {
      const isTitle = !context.titleSeen;
      const isCoverSubtitle = context.titleSeen && context.previousBlockWasCoverHeading;
      const style = isTitle ? 'PatternTitle' : isCoverSubtitle ? 'PatternSubtitle' : 'Heading1';
      context.titleSeen = true;
      context.previousBlockWasCoverHeading = isTitle;
      return paragraph(runs, style, elementAlignment(node));
    }
    case 'h2': {
      const isCoverSubtitle = context.titleSeen && context.previousBlockWasCoverHeading;
      context.previousBlockWasCoverHeading = false;
      return paragraph(runs, isCoverSubtitle ? 'PatternSubtitle' : 'Heading2', elementAlignment(node));
    }
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const isCoverSubtitle = context.titleSeen && context.previousBlockWasCoverHeading;
      context.previousBlockWasCoverHeading = false;
      return paragraph(runs, isCoverSubtitle ? 'PatternSubtitle' : 'Heading3', elementAlignment(node));
    }
    case 'li':
      context.previousBlockWasCoverHeading = false;
      return paragraph(textRun(`${listPrefix ?? '•'} `) + runs);
    case 'tr': {
      context.previousBlockWasCoverHeading = false;
      const cellText = Array.from(node.querySelectorAll('th, td'))
        .map((cell) => cell.textContent?.trim())
        .filter(Boolean)
        .join(' | ');
      return cellText ? paragraph(textRun(cellText)) : '';
    }
    case 'p':
    case 'div':
    case 'section':
    case 'article':
      context.previousBlockWasCoverHeading = false;
      return runs.trim() ? paragraph(runs) : '';
    default:
      context.previousBlockWasCoverHeading = false;
      return runs.trim() ? paragraph(runs) : '';
  }
}

const DOCX_TABLE_WIDTH_TWIPS = 9360;

function tableCellColumnSpan(cell: Element): number {
  const raw = cell.getAttribute('colspan');
  const span = raw ? Number.parseInt(raw, 10) : 1;
  return Number.isFinite(span) && span > 1 ? span : 1;
}

function tableColumnCount(rows: HTMLTableRowElement[]): number {
  return Math.max(
    1,
    ...rows.map((row) =>
      Array.from(row.children)
        .filter((cell) => /^(td|th)$/i.test(cell.tagName))
        .reduce((sum, cell) => sum + tableCellColumnSpan(cell), 0),
    ),
  );
}

function tableCellParagraphs(cell: Element, context: DocxBuildContext): string {
  const directBlocks = Array.from(cell.children).filter((child) => isBlockElement(child));
  if (directBlocks.length === 0) {
    const runs = inlineRuns(cell, context);
    return paragraph(runs || textRun(' '));
  }

  const blocks = directBlocks
    .filter((child) => child.tagName.toLowerCase() !== 'table')
    .map((child) => blockToDocx(child, context))
    .filter(Boolean);

  return blocks.length > 0 ? blocks.join('') : paragraph(inlineRuns(cell, context) || textRun(' '));
}

function tableCellToDocx(
  cell: Element,
  context: DocxBuildContext,
  columnWidth: number,
  isHeader: boolean,
): string {
  const span = tableCellColumnSpan(cell);
  const width = Math.round(columnWidth * span);
  const gridSpan = span > 1 ? `<w:gridSpan w:val="${span}"/>` : '';
  const shading = isHeader ? '<w:shd w:fill="FAF6F1"/>' : '';

  return `<w:tc>
    <w:tcPr>
      <w:tcW w:w="${width}" w:type="dxa"/>
      ${gridSpan}
      ${shading}
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:color="E8DDD3"/>
        <w:left w:val="single" w:sz="4" w:color="E8DDD3"/>
        <w:bottom w:val="single" w:sz="4" w:color="E8DDD3"/>
        <w:right w:val="single" w:sz="4" w:color="E8DDD3"/>
      </w:tcBorders>
    </w:tcPr>
    ${tableCellParagraphs(cell, context)}
  </w:tc>`;
}

function tableToDocx(table: Element, context: DocxBuildContext): string {
  const rows = Array.from(table.querySelectorAll('tr')) as HTMLTableRowElement[];
  if (rows.length === 0) return '';

  const columnCount = tableColumnCount(rows);
  const columnWidth = DOCX_TABLE_WIDTH_TWIPS / columnCount;
  const grid = Array.from({ length: columnCount }, () => `<w:gridCol w:w="${Math.round(columnWidth)}"/>`).join('');
  const body = rows.map((row) => {
    const cells = Array.from(row.children).filter((cell) => /^(td|th)$/i.test(cell.tagName));
    if (cells.length === 0) return '';
    return `<w:tr>${cells.map((cell) =>
      tableCellToDocx(cell, context, columnWidth, cell.tagName.toLowerCase() === 'th'),
    ).join('')}</w:tr>`;
  }).join('');

  return `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="${DOCX_TABLE_WIDTH_TWIPS}" w:type="dxa"/>
      <w:tblLayout w:type="autofit"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="4" w:color="E8DDD3"/>
        <w:left w:val="single" w:sz="4" w:color="E8DDD3"/>
        <w:bottom w:val="single" w:sz="4" w:color="E8DDD3"/>
        <w:right w:val="single" w:sz="4" w:color="E8DDD3"/>
        <w:insideH w:val="single" w:sz="4" w:color="E8DDD3"/>
        <w:insideV w:val="single" w:sz="4" w:color="E8DDD3"/>
      </w:tblBorders>
    </w:tblPr>
    <w:tblGrid>${grid}</w:tblGrid>
    ${body}
  </w:tbl>`;
}

async function collectDocxImages(root: Element): Promise<DocxImage[]> {
  const images = Array.from(root.querySelectorAll('img'));
  const embeddedImages = await Promise.all(images.map(async (image, index): Promise<DocxImage | null> => {
    const src = image.getAttribute('src') ?? '';
    if (!src) return null;

    const imageBytes = await sourceToImageBytes(src);
    if (!imageBytes) return null;

    const extension = getImageExtension(imageBytes.contentType);
    if (!extension) return null;

    const measured = await measureImage(src);
    const { width, height } = getDocxImageSize(image, measured);

    return {
      relationshipId: `rId${index + 2}`,
      fileName: `image${index + 1}.${extension}`,
      contentType: imageBytes.contentType,
      data: imageBytes.data,
      widthEmu: Math.round(width * EMU_PER_PIXEL),
      heightEmu: Math.round(height * EMU_PER_PIXEL),
      altText: image.getAttribute('alt') || `Pattern image ${index + 1}`,
    };
  }));

  return embeddedImages.filter((image): image is DocxImage => image !== null);
}

async function htmlToDocxBody(html: string): Promise<{ bodyXml: string; images: DocxImage[] }> {
  const doc = new DOMParser().parseFromString(`<main>${html}</main>`, 'text/html');
  const root = doc.querySelector('main');
  if (!root) return { bodyXml: '', images: [] };

  const blocks: string[] = [];
  const images = await collectDocxImages(root);
  const imageMap = new WeakMap<HTMLImageElement, DocxImage>();
  Array.from(root.querySelectorAll('img')).forEach((image, index) => {
    const embeddedImage = images.find((candidate) => candidate.fileName === `image${index + 1}.${getImageExtension(candidate.contentType)}`);
    if (embeddedImage) imageMap.set(image, embeddedImage);
  });
  const context: DocxBuildContext = {
    imageMap,
    titleSeen: false,
    previousBlockWasCoverHeading: false,
  };

  const walk = (element: Element, listType?: 'ol' | 'ul') => {
    const tagName = element.tagName.toLowerCase();
    if (tagName === 'script' || tagName === 'style') return;

    if (tagName === 'ol' || tagName === 'ul') {
      Array.from(element.children).forEach((child) => {
        walk(child, tagName);
      });
      return;
    }

    if ((tagName === 'div' || tagName === 'section' || tagName === 'article') && hasBlockChildren(element)) {
      Array.from(element.children).forEach((child) => walk(child, listType));
      return;
    }

    if (tagName === 'table') {
      const block = tableToDocx(element, context);
      if (block) blocks.push(block);
      return;
    }

    if (tagName === 'tbody' || tagName === 'thead' || tagName === 'tfoot') {
      Array.from(element.children).forEach((child) => walk(child, listType));
      return;
    }

    if (/^(h[1-6]|p|div|section|article|li|tr|img)$/.test(tagName)) {
      const prefix = tagName === 'li' && listType === 'ol'
        ? `${Array.from(element.parentElement?.children ?? []).indexOf(element) + 1}.`
        : undefined;
      const block = blockToDocx(element, context, prefix);
      if (block) blocks.push(block);
      return;
    }

    Array.from(element.children).forEach((child) => walk(child, listType));
  };

  Array.from(root.children).forEach((child) => walk(child));
  return {
    bodyXml: blocks.length > 0 ? blocks.join('') : paragraph(textRun(htmlToPlainText(html))),
    images,
  };
}

export async function buildDocxDocumentXml(html: string): Promise<{ documentXml: string; images: DocxImage[] }> {
  const { bodyXml, images } = await htmlToDocxBody(html);
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    ${bodyXml}
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;
  return { documentXml, images };
}

/** Hard cap used by tests — a short pattern must stay well under a few MB. */
export const PATTERN_PDF_SIZE_LIMIT_BYTES = 2.5 * 1024 * 1024;

function headingFontSize(tag: string): number {
  switch (tag) {
    case 'h1': return 22;
    case 'h2': return 16;
    case 'h3': return 14;
    case 'h4': return 13;
    default: return 11;
  }
}

function decodePdfLiteral(value: string): string {
  return value
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '')
    .replace(/\\t/g, '\t')
    .replace(/\\([()\\])/g, '$1');
}

export function extractPdfLinks(bytes: Uint8Array): string[] {
  const raw = new TextDecoder('latin1').decode(bytes);
  const links: string[] = [];
  for (const match of raw.matchAll(/\/URI\s*\(((?:\\.|[^\\)])*)\)/g)) {
    links.push(decodePdfLiteral(match[1]));
  }
  return [...new Set(links)];
}

export function countPdfPages(bytes: Uint8Array): number {
  const raw = new TextDecoder('latin1').decode(bytes);
  const counted = raw.match(/\/Type\s*\/Page(?!s)\b/g);
  return counted?.length && counted.length > 0 ? counted.length : 1;
}

function parseTableSpan(raw: string | null): number {
  const value = raw ? Number.parseInt(raw, 10) : 1;
  return Number.isFinite(value) && value > 1 ? value : 1;
}

interface PdfTableCell {
  element: Element;
  isHeader: boolean;
  colSpan: number;
  rowSpan: number;
  col: number;
  row: number;
}

function buildPdfTableGrid(table: HTMLTableElement): {
  cells: Array<Array<PdfTableCell | null>>;
  headerRowCount: number;
  columnCount: number;
} {
  const rows = Array.from(table.querySelectorAll('tr')).filter((row) => row.closest('table') === table);
  const occupancy: Array<Array<PdfTableCell | 'skip' | undefined>> = [];

  rows.forEach((tr, rowIndex) => {
    if (!occupancy[rowIndex]) occupancy[rowIndex] = [];
    const htmlCells = Array.from(tr.children).filter((child) => /^(td|th)$/i.test(child.tagName));
    let column = 0;
    for (const element of htmlCells) {
      while (occupancy[rowIndex][column] === 'skip') column += 1;
      const colSpan = parseTableSpan(element.getAttribute('colspan'));
      const rowSpan = Math.min(parseTableSpan(element.getAttribute('rowspan')), rows.length - rowIndex);
      const cell: PdfTableCell = {
        element,
        isHeader: element.tagName.toLowerCase() === 'th',
        colSpan,
        rowSpan,
        col: column,
        row: rowIndex,
      };
      occupancy[rowIndex][column] = cell;
      for (let rowOffset = 0; rowOffset < rowSpan; rowOffset += 1) {
        if (!occupancy[rowIndex + rowOffset]) occupancy[rowIndex + rowOffset] = [];
        for (let colOffset = 0; colOffset < colSpan; colOffset += 1) {
          if (rowOffset === 0 && colOffset === 0) continue;
          occupancy[rowIndex + rowOffset][column + colOffset] = 'skip';
        }
      }
      column += colSpan;
    }
  });

  const columnCount = Math.max(1, ...occupancy.map((row) => row.length), 1);
  const cells = occupancy.map((row) => (
    Array.from({ length: columnCount }, (_, index) => {
      const value = row[index];
      return value && value !== 'skip' ? value : null;
    })
  ));

  const theadCount = table.querySelector('thead')?.querySelectorAll('tr').length ?? 0;
  let headerRowCount = theadCount;
  if (headerRowCount === 0) {
    for (const row of cells) {
      const present = row.filter((cell): cell is PdfTableCell => cell !== null);
      if (present.length > 0 && present.every((cell) => cell.isHeader)) headerRowCount += 1;
      else break;
    }
  }

  return { cells, headerRowCount, columnCount };
}

function listItemPrefix(item: Element): string {
  const parent = item.parentElement;
  if (!parent || parent.tagName.toLowerCase() !== 'ol') return '• ';
  const startRaw = Number.parseInt(parent.getAttribute('start') || '1', 10);
  const start = Number.isFinite(startRaw) ? startRaw : 1;
  const index = Array.from(parent.children)
    .filter((child) => child.tagName.toLowerCase() === 'li')
    .indexOf(item);
  return `${start + Math.max(0, index)}. `;
}

interface PdfTextSpan {
  text: string;
  href?: string;
}

function linkDisplayText(visible: string, href: string): string {
  const text = visible.replace(/\s+/g, ' ').trim();
  const url = href.trim();
  if (!text) return url;
  const stripSlash = (value: string) => value.replace(/\/+$/, '');
  const stripProtocol = (value: string) => value.replace(/^https?:\/\//i, '');
  if (stripSlash(text) === stripSlash(url)) return text;
  if (stripSlash(text) === stripSlash(stripProtocol(url))) return text;
  return `${text} (${url})`;
}

function spansFromElement(element: Element): PdfTextSpan[] {
  const spans: PdfTextSpan[] = [];
  const walk = (node: Node, href?: string): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const raw = node.textContent ?? '';
      const text = node.parentElement?.closest('pre') ? raw : raw.replace(/[ \t\r\n\f]+/g, ' ');
      if (text) spans.push({ text, href });
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') {
      spans.push({ text: '\n', href });
      return;
    }
    if (/^(?:p|div|li|h[1-6])$/.test(tag) && node !== element && spans.some((span) => span.text.trim())) {
      spans.push({ text: '\n' });
    }
    if (tag === 'a') {
      const nextHref = node.getAttribute('href')?.trim() || href;
      const visible = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (nextHref) {
        spans.push({ text: linkDisplayText(visible, nextHref), href: nextHref });
        return;
      }
    }
    Array.from(node.childNodes).forEach((child) => walk(child, href));
  };
  walk(element);
  return spans;
}

interface LoadedPdfImage {
  data: Uint8Array;
  format: 'JPEG' | 'PNG';
  width: number;
  height: number;
}

const MAX_RAW_PNG_BYTES = 300_000;
const MAX_REENCODED_IMAGE_WIDTH_PX = 1600;
const IMAGE_LOAD_TIMEOUT_MS = 10_000;

function decodeImage(bytes: Uint8Array, contentType: string): Promise<HTMLImageElement | null> {
  if (typeof URL.createObjectURL !== 'function') return Promise.resolve(null);
  const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: contentType }));
  return new Promise((resolve) => {
    const image = new Image();
    const finish = (result: HTMLImageElement | null): void => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), IMAGE_LOAD_TIMEOUT_MS);
    image.onload = () => finish(image.naturalWidth > 0 && image.naturalHeight > 0 ? image : null);
    image.onerror = () => finish(null);
    image.src = url;
  });
}

async function loadImageForPdf(img: HTMLImageElement): Promise<LoadedPdfImage | null> {
  const src = img.getAttribute('src');
  if (!src) return null;
  try {
    const source = await sourceToImageBytes(src);
    if (!source) return null;
    const header = readImageHeader(source.data);
    const raw: LoadedPdfImage | null = header
      ? { data: source.data, format: header.format, width: header.width, height: header.height }
      : null;
    const embedsAsIs = header !== null
      && (header.format === 'JPEG' ? header.orientation === 1 : source.data.length < MAX_RAW_PNG_BYTES);
    if (raw && embedsAsIs) return raw;

    // Rotated JPEGs, large PNGs and formats jsPDF cannot embed are redrawn.
    const decoded = await decodeImage(source.data, source.contentType);
    if (!decoded) return raw;
    const scale = Math.min(1, MAX_REENCODED_IMAGE_WIDTH_PX / decoded.naturalWidth);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(decoded.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(decoded.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) return raw;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(decoded, 0, 0, canvas.width, canvas.height);
    const encoded = await sourceToImageBytes(canvas.toDataURL('image/jpeg', 0.85));
    return encoded && {
      data: encoded.data,
      format: 'JPEG',
      width: decoded.naturalWidth,
      height: decoded.naturalHeight,
    };
  } catch {
    return null;
  }
}

type PatternPdf = InstanceType<typeof import('jspdf').jsPDF>;
type FontWeight = 'normal' | 'bold';
type TextLine = Array<{ text: string; href?: string; x: number }>;
type LineBox = (lineIndex: number) => { x: number; width: number };

const CAPTION_FONT_SIZE = 10;
const TABLE_FONT_SIZE = 10;
const TABLE_LINE_HEIGHT = TABLE_FONT_SIZE * 1.3;
const CELL_PADDING = 5;
const TABLE_GAP = 10;
const IMAGE_GAP = 8;
const HR_HEIGHT = 12;
const LIST_INDENT = 14;
const MAX_UNMARKED_CAPTION_LENGTH = 80;

export async function buildPatternPdfBytes(html: string): Promise<Uint8Array> {
  const { jsPDF } = await import('jspdf');
  const pdf: PatternPdf = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4', compress: false });
  let fontFamily = PDF_FONT_FAMILY;
  try {
    await registerNotoSans(pdf);
  } catch {
    // Font fetch failed — keep the built-in WinAnsi Helvetica so export still works.
    fontFamily = 'helvetica';
  }
  pdf.setFont(fontFamily, 'normal');

  const pageWidth = pdf.internal.pageSize.getWidth();
  const left = PDF_PAGE_MARGIN_PT;
  const top = PDF_PAGE_MARGIN_PT;
  const bottom = pdf.internal.pageSize.getHeight() - PDF_PAGE_MARGIN_PT;
  const contentWidth = pageWidth - PDF_PAGE_MARGIN_PT * 2;
  const pageBodyHeight = bottom - top;
  let y = top;
  let float: { side: 'left' | 'right'; width: number; bottom: number } | null = null;

  const parsed = new DOMParser().parseFromString(`<div class="pdf-pattern">${html}</div>`, 'text/html');
  const root = parsed.body.firstElementChild;
  if (!root) return new Uint8Array(pdf.output('arraybuffer'));

  const loadedImages = new Map<Element, LoadedPdfImage>();
  await Promise.all(Array.from(root.querySelectorAll('img')).map(async (img) => {
    const loaded = await loadImageForPdf(img);
    if (loaded) loadedImages.set(img, loaded);
  }));

  const addPage = (): void => {
    pdf.addPage();
    y = top;
    float = null;
  };
  const startNewPage = (): void => {
    if (y > top) addPage();
  };
  const remaining = (): number => bottom - y;
  const clearFloat = (): void => {
    if (float) y = Math.max(y, float.bottom);
    float = null;
  };

  const drawImage = (img: Element, x: number, atY: number, width: number, height: number): void => {
    const loaded = loadedImages.get(img);
    if (!loaded) return;
    try {
      pdf.addImage(loaded.data, loaded.format, x, atY, width, height, undefined, 'FAST');
    } catch (error) {
      console.warn('Could not embed an image in the PDF export:', error);
    }
  };

  // Inline bold/italic inside paragraphs is intentionally dropped (known limitation).
  const layoutLines = (spans: PdfTextSpan[], fontSize: number, weight: FontWeight, lineBox: LineBox): TextLine[] => {
    pdf.setFont(fontFamily, weight);
    pdf.setFontSize(fontSize);
    const lines: TextLine[] = [];
    let line: TextLine = [];
    let box = lineBox(0);
    let x = 0;
    let space = '';

    const breakLine = (): void => {
      lines.push(line);
      line = [];
      x = 0;
      space = '';
      box = lineBox(lines.length);
    };
    const place = (text: string, href?: string): void => {
      const last = line[line.length - 1];
      if (last && last.href === href) {
        last.text += space + text;
        x = last.x - box.x + pdf.getTextWidth(last.text);
      } else {
        x += space ? pdf.getTextWidth(space) : 0;
        line.push({ text, href, x: box.x + x });
        x += pdf.getTextWidth(text);
      }
      space = '';
    };

    for (const span of spans) {
      for (const piece of span.text.split(/(\n|[^\S\n]+)/)) {
        if (!piece) continue;
        if (piece === '\n') {
          breakLine();
        } else if (/^\s+$/.test(piece)) {
          if (line.length > 0) space = ' ';
        } else {
          if (line.length > 0 && x + pdf.getTextWidth(space + piece) > box.width) breakLine();
          let rest = piece;
          while (line.length === 0 && pdf.getTextWidth(rest) > box.width && rest.length > 1) {
            let count = 1;
            while (count < rest.length && pdf.getTextWidth(rest.slice(0, count + 1)) <= box.width) count += 1;
            place(rest.slice(0, count), span.href);
            breakLine();
            rest = rest.slice(count);
          }
          place(rest, span.href);
        }
      }
    }
    lines.push(line);
    while (lines.length > 0 && lines[0].length === 0) lines.shift();
    while (lines.length > 0 && lines[lines.length - 1].length === 0) lines.pop();
    return lines;
  };

  const drawLine = (line: TextLine, x: number, lineTop: number, fontSize: number, weight: FontWeight): void => {
    pdf.setFont(fontFamily, weight);
    pdf.setFontSize(fontSize);
    pdf.setTextColor(0, 0, 0);
    const baseline = lineTop + fontSize * 0.85;
    for (const part of line) {
      if (part.href) pdf.textWithLink(part.text, x + part.x, baseline, { url: part.href });
      else pdf.text(part.text, x + part.x, baseline);
    }
  };

  const textStyle = (block: PdfExportBlock): {
    spans: PdfTextSpan[]; fontSize: number; weight: FontWeight; after: number; indent: number;
  } => {
    const heading = block.kind === 'heading';
    const spans = spansFromElement(block.element);
    if (block.listItem) spans.unshift({ text: listItemPrefix(block.listItem) });
    return {
      spans,
      fontSize: headingFontSize(block.element.tagName.toLowerCase()),
      weight: heading ? 'bold' : 'normal',
      after: heading ? 8 : 6,
      indent: Math.max(0, block.listDepth - 1) * LIST_INDENT,
    };
  };

  const measureText = (block: PdfExportBlock): { lineCount: number; lineHeight: number; height: number } => {
    const { spans, fontSize, weight, after, indent } = textStyle(block);
    const lineCount = layoutLines(spans, fontSize, weight, () => ({ x: indent, width: contentWidth - indent })).length;
    const lineHeight = fontSize * 1.35;
    return { lineCount, lineHeight, height: lineCount * lineHeight + after };
  };

  const writeText = (block: PdfExportBlock): void => {
    const { spans, fontSize, weight, after, indent } = textStyle(block);
    const lineHeight = fontSize * 1.35;
    const layout = (): TextLine[] => {
      const startY = y;
      const beside = float;
      return layoutLines(spans, fontSize, weight, (index) => {
        if (!beside || startY + index * lineHeight >= beside.bottom) {
          return { x: indent, width: contentWidth - indent };
        }
        const taken = beside.width + IMAGE_GAP;
        return { x: indent + (beside.side === 'left' ? taken : 0), width: contentWidth - indent - taken };
      });
    };
    const plan = (lines: TextLine[]) => planTextLinePlacement({
      lineCount: lines.length, lineHeight, remainingOnPage: remaining(), pageBodyHeight,
    });

    let lines = layout();
    let placement = plan(lines);
    if (placement.startOnNewPage) {
      startNewPage();
      lines = layout();
      placement = plan(lines);
    }
    placement.segments.forEach((segment, index) => {
      if (index > 0) addPage();
      for (const line of lines.slice(segment.startLine, segment.endLine)) {
        drawLine(line, left, y, fontSize, weight);
        y += lineHeight;
      }
    });
    if (lines.length > 0) y += after;
  };

  const layoutImages = (block: PdfExportBlock, lead: number) => {
    const images = block.images.filter((img) => loadedImages.has(img));
    const captionLines = block.caption
      ? layoutLines(spansFromElement(block.caption), CAPTION_FONT_SIZE, 'normal', () => ({ x: 0, width: contentWidth }))
      : [];
    const captionHeight = captionLines.length > 0 ? captionLines.length * CAPTION_FONT_SIZE * 1.35 + 6 : 0;
    const maxHeight = Math.max(40, pageBodyHeight - lead - captionHeight - IMAGE_GAP);
    const row = block.kind === 'image-row'
      ? planImageRow(block.element, images, { contentWidth, pageWidth, gap: IMAGE_GAP })
      : null;

    const boxes = images.map((img, index) => {
      const loaded = loadedImages.get(img)!;
      if (row?.fillsSlots) {
        const width = row.slots[index];
        return { img, width, height: (width * loaded.height) / loaded.width };
      }
      return {
        img,
        ...getPdfImageSize(img, {
          naturalWidth: loaded.width,
          naturalHeight: loaded.height,
          availableWidth: row ? row.slots[index] : contentWidth,
          contentWidth,
          pageWidth,
          maxHeight: row ? Number.POSITIVE_INFINITY : maxHeight,
        }),
      };
    });
    const tallest = Math.max(0, ...boxes.map((box) => box.height));
    const scale = tallest > maxHeight ? maxHeight / tallest : 1;
    for (const box of boxes) {
      box.width *= scale;
      box.height *= scale;
    }
    const height = tallest * scale;
    const width = boxes.reduce((sum, box) => sum + box.width, 0) + IMAGE_GAP * Math.max(0, boxes.length - 1);
    return { boxes, width, height, captionLines, total: height + IMAGE_GAP + captionHeight };
  };

  const writeImages = (block: PdfExportBlock, lead: number, next: PdfExportBlock | undefined): void => {
    const layout = layoutImages(block, lead);
    if (layout.boxes.length === 0) {
      const alt = block.images.map((img) => img.getAttribute('alt') ?? '').filter((text) => text && !/^IMG_\d+$/.test(text));
      for (const element of [alt.length > 0 ? alt.join(' · ') : null, block.caption]) {
        if (!element) continue;
        const paragraph = typeof element === 'string' ? parsed.createElement('p') : element;
        if (typeof element === 'string') paragraph.textContent = element;
        writeText({ ...block, kind: 'text', element: paragraph, listItem: null, listDepth: 0 });
      }
      return;
    }

    // A short line straight after a photo is often its caption, even unmarked.
    const nextText = next?.kind === 'text' && !shouldForcePageBreakBefore(block, next)
      ? next.element.textContent?.trim() ?? ''
      : '';
    const tail = next && nextText && nextText.length <= MAX_UNMARKED_CAPTION_LENGTH ? measureText(next).height : 0;
    const wanted = layout.total + (lead + layout.total + tail <= pageBodyHeight ? tail : 0);
    if (lead === 0 && wanted > remaining() + 0.5) startNewPage();

    const side = block.kind === 'image' ? floatSide(block.element) : null;
    if (side && !block.caption && layout.width < contentWidth * 0.65) {
      const [box] = layout.boxes;
      drawImage(box.img, side === 'left' ? left : left + contentWidth - box.width, y, box.width, box.height);
      float = { side, width: box.width, bottom: y + box.height + IMAGE_GAP };
      return;
    }

    const centered = isCentered(block.element);
    let x = left + (side === 'right' ? contentWidth - layout.width : centered ? (contentWidth - layout.width) / 2 : 0);
    for (const box of layout.boxes) {
      drawImage(box.img, x, y, box.width, box.height);
      x += box.width + IMAGE_GAP;
    }
    y += layout.height + IMAGE_GAP;
    for (const line of layout.captionLines) {
      const last = line[line.length - 1];
      pdf.setFontSize(CAPTION_FONT_SIZE);
      const offset = centered && last ? (contentWidth - last.x - pdf.getTextWidth(last.text)) / 2 : 0;
      drawLine(line, left + offset, y, CAPTION_FONT_SIZE, 'normal');
      y += CAPTION_FONT_SIZE * 1.35;
    }
    if (layout.captionLines.length > 0) y += 6;
  };

  interface PreparedCell {
    cell: PdfTableCell;
    weight: FontWeight;
    lines: TextLine[];
    images: Array<{ img: Element; x: number; y: number; width: number; height: number }>;
    imageHeight: number;
    nextLine: number;
  }

  const prepareTable = (block: PdfExportBlock) => {
    const grid = buildPdfTableGrid(block.element as HTMLTableElement);
    const colWidth = contentWidth / grid.columnCount;
    const cells = grid.cells.flat().filter((cell): cell is PdfTableCell => cell !== null).map((cell): PreparedCell => {
      const width = Math.max(24, colWidth * cell.colSpan - CELL_PADDING * 2);
      const images: PreparedCell['images'] = [];
      let imageX = 0;
      let imageY = 0;
      let imageHeight = 0;
      for (const img of Array.from(cell.element.querySelectorAll('img'))) {
        const loaded = loadedImages.get(img);
        if (!loaded) continue;
        const size = getPdfImageSize(img, {
          naturalWidth: loaded.width,
          naturalHeight: loaded.height,
          availableWidth: width,
          contentWidth,
          pageWidth,
          maxHeight: pageBodyHeight / 2,
        });
        if (imageX > 0 && imageX + size.width > width) {
          imageX = 0;
          imageY = imageHeight;
        }
        images.push({ img, x: imageX, y: imageY, ...size });
        imageX += size.width + 4;
        imageHeight = Math.max(imageHeight, imageY + size.height + 4);
      }
      const weight: FontWeight = cell.isHeader ? 'bold' : 'normal';
      const lines = layoutLines(spansFromElement(cell.element), TABLE_FONT_SIZE, weight, () => ({ x: 0, width }));
      return { cell, weight, lines, images, imageHeight, nextLine: 0 };
    });

    const contentHeight = (cell: PreparedCell): number => (
      cell.imageHeight + cell.lines.length * TABLE_LINE_HEIGHT + CELL_PADDING * 2
    );
    const rowHeights = grid.cells.map(() => TABLE_FONT_SIZE + CELL_PADDING * 2);
    const keepWithNext = grid.cells.map(() => false);
    for (const item of cells) {
      if (item.cell.rowSpan === 1) {
        rowHeights[item.cell.row] = Math.max(rowHeights[item.cell.row], contentHeight(item));
      }
    }
    for (const item of cells) {
      const { row, rowSpan } = item.cell;
      if (rowSpan === 1) continue;
      const lastRow = row + rowSpan - 1;
      const spanned = rowHeights.slice(row, lastRow + 1).reduce((sum, height) => sum + height, 0);
      rowHeights[lastRow] += Math.max(0, contentHeight(item) - spanned);
      keepWithNext.fill(true, row, lastRow);
    }

    const captionLines = block.caption
      ? layoutLines(spansFromElement(block.caption), CAPTION_FONT_SIZE, 'bold', () => ({ x: 0, width: contentWidth }))
      : [];
    const captionHeight = captionLines.length > 0 ? captionLines.length * CAPTION_FONT_SIZE * 1.35 + 4 : 0;

    const sum = (from: number, to: number): number => rowHeights.slice(from, to).reduce((total, h) => total + h, 0);
    // A header that fills the table or half a page is content, not a repeatable header.
    const headerRowCount = grid.headerRowCount < rowHeights.length && sum(0, grid.headerRowCount) <= pageBodyHeight / 2
      ? grid.headerRowCount
      : 0;
    return {
      cells, colWidth, rowHeights, keepWithNext, headerRowCount, captionLines, captionHeight, sum,
      height: captionHeight + sum(0, rowHeights.length),
    };
  };

  const planTable = (table: ReturnType<typeof prepareTable>, room: number, mustStartHere: boolean) => planTablePlacement({
    rowHeights: table.rowHeights,
    headerRowCount: table.headerRowCount,
    keepWithNext: table.keepWithNext,
    remainingOnPage: room - table.captionHeight,
    pageBodyHeight: pageBodyHeight - table.captionHeight,
    mustStartHere,
  });

  const writeTable = (block: PdfExportBlock, lead: number): void => {
    const table = prepareTable(block);
    if (table.cells.length === 0) return;

    const drawCell = (item: PreparedCell, atY: number, height: number, lineCount: number): void => {
      const x = left + item.cell.col * table.colWidth;
      pdf.setDrawColor(180, 160, 145);
      pdf.setLineWidth(0.4);
      if (item.cell.isHeader) pdf.setFillColor(250, 246, 241);
      pdf.rect(x, atY, item.cell.colSpan * table.colWidth, height, item.cell.isHeader ? 'FD' : 'S');
      let textY = atY + CELL_PADDING;
      if (item.nextLine === 0 && item.images.length > 0) {
        for (const image of item.images) {
          drawImage(image.img, x + CELL_PADDING + image.x, textY + image.y, image.width, image.height);
        }
        textY += item.imageHeight;
      }
      for (const line of item.lines.slice(item.nextLine, item.nextLine + lineCount)) {
        drawLine(line, x + CELL_PADDING, textY, TABLE_FONT_SIZE, item.weight);
        textY += TABLE_LINE_HEIGHT;
      }
      item.nextLine += lineCount;
    };

    const drawRows = (start: number, end: number): void => {
      for (const item of table.cells) {
        const { row, rowSpan } = item.cell;
        const from = Math.max(row, start);
        const to = Math.min(row + rowSpan, end);
        if (from >= to) continue;
        if (row >= start) item.nextLine = 0;
        const height = table.sum(from, to);
        const imageHeight = item.nextLine === 0 ? item.imageHeight : 0;
        const fits = Math.max(0, Math.floor((height - CELL_PADDING * 2 - imageHeight + 0.5) / TABLE_LINE_HEIGHT));
        const left = item.lines.length - item.nextLine;
        drawCell(item, y + table.sum(start, from), height, to === row + rowSpan ? left : Math.min(left, fits));
      }
      y += table.sum(start, end);
    };

    // Last resort for one row that is taller than a page on its own.
    const drawSplitRow = (rowIndex: number): void => {
      const items = table.cells.filter((item) => item.cell.row === rowIndex);
      const tallestImage = Math.max(0, ...items.map((item) => item.imageHeight));
      if (tallestImage + TABLE_LINE_HEIGHT + CELL_PADDING * 2 > remaining()) addPage();
      let first = true;
      while (first || items.some((item) => item.nextLine < item.lines.length)) {
        if (!first) addPage();
        const slices = items.map((item) => {
          const imageHeight = first ? item.imageHeight : 0;
          const fits = Math.floor((remaining() - CELL_PADDING * 2 - imageHeight) / TABLE_LINE_HEIGHT);
          const count = Math.min(item.lines.length - item.nextLine, Math.max(1, fits));
          return { item, count, height: imageHeight + count * TABLE_LINE_HEIGHT + CELL_PADDING * 2 };
        });
        const height = Math.max(...slices.map((slice) => slice.height));
        for (const slice of slices) drawCell(slice.item, y, height, slice.count);
        y += height;
        first = false;
      }
    };

    const plan = planTable(table, remaining(), lead > 0);
    if (plan.startOnNewPage) startNewPage();
    for (const line of table.captionLines) {
      drawLine(line, left, y, CAPTION_FONT_SIZE, 'bold');
      y += CAPTION_FONT_SIZE * 1.35;
    }
    if (table.captionLines.length > 0) y += 4;

    plan.segments.forEach((segment, index) => {
      if (index > 0) addPage();
      if (index === 0 || segment.repeatHeader) drawRows(0, table.headerRowCount);
      const height = table.sum(segment.bodyStart, segment.bodyEnd);
      if (segment.bodyEnd - segment.bodyStart === 1 && height > remaining() + 0.5) drawSplitRow(segment.bodyStart);
      else drawRows(segment.bodyStart, segment.bodyEnd);
    });
    y += TABLE_GAP;
  };

  /** Height that must follow a heading on the same page. */
  const leadingHeight = (block: PdfExportBlock, headings: number): number => {
    if (block.kind === 'hr') return HR_HEIGHT;
    if (block.kind === 'image' || block.kind === 'image-row') return layoutImages(block, headings).total;
    if (block.kind === 'table') {
      const table = prepareTable(block);
      if (headings + table.height <= pageBodyHeight) return table.height;
      const { segments } = planTable(table, pageBodyHeight - headings, true);
      const firstRow = segments[0]?.bodyStart ?? 0;
      let end = firstRow + 1;
      while (end < (segments[0]?.bodyEnd ?? 0) && table.keepWithNext[end - 1]) end += 1;
      return table.captionHeight + table.sum(0, table.headerRowCount) + table.sum(firstRow, end);
    }
    const { lineCount, lineHeight } = measureText(block);
    return (lineCount < MIN_ORPHAN_LINES + MIN_WIDOW_LINES ? lineCount : MIN_ORPHAN_LINES) * lineHeight;
  };

  const blocks = collectPdfExportBlocks(root);
  const handledBreaks = new Set<number>();
  let headingRunEnd = 0;
  let lead = 0;

  blocks.forEach((block, index) => {
    if (block.kind !== 'text') clearFloat();
    if (!handledBreaks.has(index) && shouldForcePageBreakBefore(blocks[index - 1] ?? null, block)) startNewPage();

    if (block.kind === 'heading' && index >= headingRunEnd) {
      let end = index + 1;
      let follower: PdfExportBlock | undefined;
      for (; end < blocks.length; end += 1) {
        const candidate = blocks[end];
        if (shouldForcePageBreakBefore(blocks[end - 1], candidate)) {
          // Break before the heading instead of stranding it. A heading that
          // opens its page keeps an explicit break, as on a title page.
          if (y === top && candidate.pageBreakBefore) break;
          startNewPage();
          handledBreaks.add(end);
        }
        if (candidate.kind !== 'heading') {
          follower = candidate;
          break;
        }
      }
      headingRunEnd = end;
      const headings = blocks.slice(index, end).reduce((sum, heading) => sum + measureText(heading).height, 0);
      if (headings + (follower ? leadingHeight(follower, headings) : 0) > remaining() + 0.5) startNewPage();
      lead = follower ? headings : 0;
    }

    if (block.kind === 'heading' || block.kind === 'text') {
      writeText(block);
    } else if (block.kind === 'hr') {
      if (remaining() < HR_HEIGHT) addPage();
      pdf.setDrawColor(232, 221, 211);
      pdf.line(left, y + 4, left + contentWidth, y + 4);
      y += HR_HEIGHT;
    } else if (block.kind === 'table') {
      writeTable(block, lead);
    } else {
      writeImages(block, lead, blocks[index + 1]);
    }
    if (block.kind !== 'heading') lead = 0;
  });

  return new Uint8Array(pdf.output('arraybuffer'));
}

export async function exportPatternPdf(html: string, options?: PatternExportOptions): Promise<void> {
  const bytes = await buildPatternPdfBytes(html);
  const blob = new Blob(
    [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
    { type: 'application/pdf' },
  );
  triggerDownload(blob, getExportFileName(html, 'pdf', options));
}

export function exportPatternHtml(html: string, options?: PatternExportOptions): void {
  const title = getPatternTitle(html);
  const fileName = getExportFileName(html, 'html', options);
  const document = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title}</title>
<style>${PATTERN_EXPORT_CSS}</style>
</head>
<body>
<div class="pdf-pattern">${html}</div>
</body>
</html>`;
  triggerDownload(new Blob([document], { type: 'text/html;charset=utf-8' }), fileName);
}

export function exportPatternText(html: string, options?: PatternExportOptions): void {
  const fileName = getExportFileName(html, 'txt', options);
  const text = htmlToPlainText(html);
  triggerDownload(new Blob([text], { type: 'text/plain;charset=utf-8' }), fileName);
}

export function buildDocxStylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="PatternTitle">
    <w:name w:val="Pattern Title"/><w:basedOn w:val="Normal"/><w:next w:val="PatternSubtitle"/><w:qFormat/>
    <w:pPr><w:spacing w:before="0" w:after="80"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:color w:val="000000"/><w:b/><w:sz w:val="56"/><w:szCs w:val="56"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="PatternSubtitle">
    <w:name w:val="Pattern Subtitle"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:spacing w:before="0" w:after="240"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:color w:val="000000"/><w:b/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="320" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:color w:val="000000"/><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="280" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:color w:val="000000"/><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="220" w:after="80"/><w:outlineLvl w:val="2"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:color w:val="000000"/><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr>
  </w:style>
</w:styles>`;
}

export async function exportPatternDoc(html: string, options?: PatternExportOptions): Promise<void> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const { documentXml, images } = await buildDocxDocumentXml(html);
  const imageContentTypes = Array.from(new Set(images.map((image) => image.contentType)))
    .map((contentType) => {
      const extension = getImageExtension(contentType);
      return extension
        ? `  <Default Extension="${extension}" ContentType="${contentType}"/>`
        : '';
    })
    .filter(Boolean)
    .join('\n');

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
${imageContentTypes ? `${imageContentTypes}\n` : ''}
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`);
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  const wordFolder = zip.folder('word');
  wordFolder?.file('document.xml', documentXml);
  wordFolder?.file('styles.xml', buildDocxStylesXml());
  wordFolder?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${images.map((image) => `  <Relationship Id="${image.relationshipId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${image.fileName}"/>`).join('\n')}
</Relationships>`);

  const mediaFolder = wordFolder?.folder('media');
  images.forEach((image) => {
    mediaFolder?.file(image.fileName, image.data);
  });

  const blob = await zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  triggerDownload(blob, getExportFileName(html, 'docx', options));
}
