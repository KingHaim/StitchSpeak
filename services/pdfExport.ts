import { PDF_FONT_FAMILY, registerNotoSans } from './pdfFonts';
import {
  PDF_CONTENT_HEIGHT_PT,
  PDF_HTML_REFERENCE_WIDTH_PX,
  PDF_PAGE_MARGIN_PT,
  collectPdfExportBlocks,
  getPdfImageSize,
  isSectionHeading,
  planHeadingKeepTogether,
  planKeepTogetherPlacement,
  planTablePlacement,
  planTextLinePlacement,
  readImageSizeHint,
  shouldForcePageBreakBefore,
  type PdfExportBlock,
} from './pdfLayout';

const EXPORT_WIDTH_PX = PDF_HTML_REFERENCE_WIDTH_PX;
const PAGE_MARGIN_PT = PDF_PAGE_MARGIN_PT;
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
    const match = src.match(/^data:([^;,]+)(;base64)?,(.*)$/);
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
  text: string;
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
  const rows = Array.from(table.querySelectorAll('tr'));
  const occupancy: Array<Array<PdfTableCell | 'skip' | undefined>> = [];

  rows.forEach((tr, rowIndex) => {
    if (!occupancy[rowIndex]) occupancy[rowIndex] = [];
    const htmlCells = Array.from(tr.children).filter((child) => /^(td|th)$/i.test(child.tagName));
    let column = 0;
    for (const element of htmlCells) {
      while (occupancy[rowIndex][column] === 'skip') column += 1;
      const colSpan = parseTableSpan(element.getAttribute('colspan'));
      const rowSpan = parseTableSpan(element.getAttribute('rowspan'));
      const cell: PdfTableCell = {
        text: (element.textContent || '').replace(/\s+/g, ' ').trim(),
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
      if (raw) spans.push({ text: raw, href });
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') {
      spans.push({ text: '\n', href });
      return;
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

function dataUrlToBytes(dataUrl: string): Uint8Array | null {
  const match = dataUrl.match(/^data:[^;,]+(;base64)?,([\s\S]*)$/);
  if (!match) return null;
  const isBase64 = Boolean(match[1]);
  const payload = match[2] || '';
  try {
    return isBase64 ? base64ToBytes(payload) : new TextEncoder().encode(decodeURIComponent(payload));
  } catch {
    return null;
  }
}

async function encodeImageForPdf(
  img: HTMLImageElement,
): Promise<{ data: Uint8Array; format: 'JPEG' | 'PNG' } | null> {
  const src = img.getAttribute('src') || img.src;
  if (!src) return null;

  const fromDataUrl = (dataUrl: string, format: 'JPEG' | 'PNG'): { data: Uint8Array; format: 'JPEG' | 'PNG' } | null => {
    const data = dataUrlToBytes(dataUrl);
    return data ? { data, format } : null;
  };

  // Prefer raw bytes — jsPDF 4.x refuses data-URL / base64 strings under Node's
  // filesystem permission gate, while browsers still accept them. Bytes work in both.
  if (src.startsWith('data:image/jpeg') || src.startsWith('data:image/jpg')) {
    return fromDataUrl(src, 'JPEG');
  }
  if (src.startsWith('data:image/png') && src.length < 400_000) {
    return fromDataUrl(src, 'PNG');
  }
  try {
    const canvas = document.createElement('canvas');
    const width = Math.max(1, img.naturalWidth || img.width || 400);
    const height = Math.max(1, img.naturalHeight || img.height || 300);
    const scale = Math.min(1, 1200 / width);
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) {
      return src.startsWith('data:image/') ? fromDataUrl(src, 'PNG') : null;
    }
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    return fromDataUrl(canvas.toDataURL('image/jpeg', 0.72), 'JPEG');
  } catch {
    return src.startsWith('data:image/') ? fromDataUrl(src, 'PNG') : null;
  }
}

type PatternPdf = InstanceType<typeof import('jspdf').jsPDF>;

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
  const pageHeight = pdf.internal.pageSize.getHeight();
  const left = PAGE_MARGIN_PT;
  const contentWidth = pageWidth - PAGE_MARGIN_PT * 2;
  const top = PAGE_MARGIN_PT;
  const bottom = pageHeight - PAGE_MARGIN_PT;
  const pageBodyHeight = bottom - top;
  let y = top;

  const parsed = new DOMParser().parseFromString(`<div class="pdf-pattern">${html}</div>`, 'text/html');
  const root = parsed.body.firstElementChild;
  if (!root) {
    return new Uint8Array(pdf.output('arraybuffer'));
  }

  const addPage = (): void => {
    pdf.addPage();
    y = top;
  };

  const remaining = (): number => bottom - y;

  const measureWrappedLines = (
    spans: PdfTextSpan[],
    fontSize: number,
    weight: 'normal' | 'bold',
  ): string[] => {
    pdf.setFont(fontFamily, weight);
    pdf.setFontSize(fontSize);
    const joined = spans.map((span) => span.text).join('');
    const normalized = joined.replace(/\s+/g, ' ').trim();
    if (!normalized) return [];
    // Preserve explicit newlines as hard breaks while wrapping soft lines.
    const hardLines = joined.split(/\n/);
    const lines: string[] = [];
    for (const hard of hardLines) {
      const wrapped = pdf.splitTextToSize(hard.length > 0 ? hard : ' ', contentWidth) as string[];
      if (wrapped.length === 0) lines.push('');
      else lines.push(...wrapped);
    }
    return lines.length > 0 ? lines : [''];
  };

  // Inline bold/italic inside paragraphs is intentionally dropped (known limitation).
  const writeSpans = (
    spans: PdfTextSpan[],
    fontSize: number,
    weight: 'normal' | 'bold',
    extraAfter = 6,
  ): void => {
    const meaningful = spans.some((span) => span.text.replace(/\s+/g, ' ').trim());
    if (!meaningful) return;
    pdf.setFont(fontFamily, weight);
    pdf.setFontSize(fontSize);
    pdf.setTextColor(0, 0, 0);
    const lineHeight = fontSize * 1.35;

    type Piece = { text: string; href?: string; width: number };
    const pieces: Piece[] = [];
    for (const span of spans) {
      for (const part of span.text.split(/(\n)/)) {
        if (part === '\n') {
          pieces.push({ text: '\n', href: span.href, width: 0 });
          continue;
        }
        for (const word of part.split(/(\s+)/)) {
          if (!word) continue;
          pieces.push({ text: word, href: span.href, width: pdf.getTextWidth(word) });
        }
      }
    }

    // Pre-compute soft-wrapped line count for widow/orphan control.
    const previewLines = measureWrappedLines(spans, fontSize, weight);
    const placement = planTextLinePlacement({
      lineCount: Math.max(1, previewLines.length),
      lineHeight,
      remainingOnPage: remaining(),
      pageBodyHeight,
      extraAfter,
    });
    if (placement.startOnNewPage) addPage();

    let x = left;
    let lineStarted = false;
    let linesDrawnOnPage = 0;

    const breakLine = (): void => {
      y += lineHeight;
      x = left;
      lineStarted = false;
      linesDrawnOnPage += 1;
      // When the next line would not fit, advance — widow/orphan already decided
      // whether this block should have started on a fresh page.
      if (y + lineHeight > bottom + 0.5) addPage();
    };

    if (y + lineHeight > bottom + 0.5) addPage();

    const paint = (text: string, href: string | undefined, width: number): void => {
      const baseline = (): number => y + fontSize * 0.85;
      const write = (value: string, atX: number): number => {
        if (href) return pdf.textWithLink(value, atX, baseline(), { url: href });
        pdf.text(value, atX, baseline());
        return pdf.getTextWidth(value);
      };

      if (text === '\n') {
        breakLine();
        return;
      }
      if (/^\s+$/.test(text)) {
        if (!lineStarted) return;
        if (x + width > left + contentWidth) {
          breakLine();
          return;
        }
        x += width;
        return;
      }
      if (lineStarted && x + width > left + contentWidth + 0.5) {
        breakLine();
      }
      if (!lineStarted && width > contentWidth) {
        let chunk = '';
        for (const character of text) {
          const next = chunk + character;
          if (chunk && pdf.getTextWidth(next) > contentWidth) {
            write(chunk, x);
            breakLine();
            chunk = character;
          } else {
            chunk = next;
          }
        }
        if (chunk) {
          x += write(chunk, x);
          lineStarted = true;
        }
        return;
      }
      x += write(text, x);
      lineStarted = true;
    };

    for (const piece of pieces) paint(piece.text, piece.href, piece.width);
    void linesDrawnOnPage;
    y += lineHeight + extraAfter;
  };

  const estimateTextHeight = (
    spans: PdfTextSpan[],
    fontSize: number,
    weight: 'normal' | 'bold',
    extraAfter = 6,
  ): number => {
    const lines = measureWrappedLines(spans, fontSize, weight);
    if (lines.length === 0) return 0;
    return lines.length * fontSize * 1.35 + extraAfter;
  };

  const writeTable = (table: HTMLTableElement): void => {
    const { cells, headerRowCount, columnCount } = buildPdfTableGrid(table);
    if (cells.length === 0) return;

    const colWidth = contentWidth / columnCount;
    const fontSize = 10;
    const padding = 5;
    const lineHeight = fontSize * 1.3;
    const minRowHeight = fontSize + padding * 2;

    type PreparedRow = {
      origins: Array<{ cell: PdfTableCell; lines: string[] } | null>;
      lineCount: number;
      isHeader: boolean;
      height: number;
    };

    const wrapCell = (text: string, span: number, bold: boolean): string[] => {
      pdf.setFont(fontFamily, bold ? 'bold' : 'normal');
      pdf.setFontSize(fontSize);
      const width = Math.max(24, colWidth * span - padding * 2);
      const lines = pdf.splitTextToSize(text || ' ', width) as string[];
      return lines.length > 0 ? lines : [' '];
    };

    const prepared: PreparedRow[] = cells.map((row) => {
      const origins = row.map((cell) => (
        cell ? { cell, lines: wrapCell(cell.text, cell.colSpan, cell.isHeader) } : null
      ));
      const lineCount = Math.max(1, ...origins.map((origin) => origin?.lines.length ?? 0));
      return {
        origins,
        lineCount,
        isHeader: origins.some((origin) => origin?.cell.isHeader),
        height: Math.max(minRowHeight, lineCount * lineHeight + padding * 2),
      };
    });

    const heightForLines = (count: number): number => Math.max(minRowHeight, count * lineHeight + padding * 2);

    const drawFullRow = (rowIndex: number, extendRowSpan: boolean): void => {
      const row = prepared[rowIndex];
      if (!row) return;
      let rowHeight = row.height;
      if (extendRowSpan) {
        for (const origin of row.origins) {
          if (!origin || origin.cell.rowSpan <= 1) continue;
          let extra = 0;
          for (let offset = 1; offset < origin.cell.rowSpan; offset += 1) {
            const next = prepared[rowIndex + offset];
            if (!next) break;
            extra += next.height;
          }
          rowHeight = Math.max(rowHeight, row.height + extra);
        }
      }

      if (row.isHeader) {
        pdf.setFillColor(250, 246, 241);
        pdf.rect(left, y, contentWidth, row.height, 'F');
      }
      pdf.setDrawColor(180, 160, 145);
      pdf.setLineWidth(0.4);
      pdf.setTextColor(0, 0, 0);

      row.origins.forEach((origin) => {
        if (!origin) return;
        const x = left + origin.cell.col * colWidth;
        const width = origin.cell.colSpan * colWidth;
        const boxHeight = extendRowSpan && origin.cell.rowSpan > 1 ? rowHeight : row.height;
        if (origin.cell.isHeader) {
          pdf.setFillColor(250, 246, 241);
          pdf.rect(x, y, width, boxHeight, 'F');
        }
        pdf.rect(x, y, width, boxHeight);
        pdf.setFont(fontFamily, origin.cell.isHeader ? 'bold' : 'normal');
        pdf.setFontSize(fontSize);
        origin.lines.forEach((line, lineIndex) => {
          pdf.text(line, x + padding, y + padding + fontSize * 0.85 + lineIndex * lineHeight);
        });
      });
      y += row.height;
    };

    // Last-resort mid-row wrap only when a single row is taller than the page body.
    const drawRowPossiblyWrapped = (rowIndex: number): void => {
      const row = prepared[rowIndex];
      if (!row) return;
      if (row.height <= pageBodyHeight + 0.5) {
        if (remaining() < row.height) addPage();
        const rowSpanFits = row.origins.every((origin) => {
          if (!origin || origin.cell.rowSpan <= 1) return true;
          let needed = 0;
          for (let offset = 1; offset < origin.cell.rowSpan; offset += 1) {
            const next = prepared[rowIndex + offset];
            if (!next) return false;
            needed += next.height;
          }
          return remaining() >= row.height + needed;
        });
        drawFullRow(rowIndex, rowSpanFits);
        return;
      }

      let line = 0;
      while (line < row.lineCount) {
        if (remaining() < minRowHeight) addPage();
        const maxLines = Math.max(1, Math.floor((remaining() - padding * 2) / lineHeight));
        const take = Math.min(row.lineCount - line, maxLines);
        const sliceHeight = heightForLines(take);
        if (row.isHeader) {
          pdf.setFillColor(250, 246, 241);
          pdf.rect(left, y, contentWidth, sliceHeight, 'F');
        }
        pdf.setDrawColor(180, 160, 145);
        pdf.setLineWidth(0.4);
        row.origins.forEach((origin) => {
          if (!origin) return;
          const x = left + origin.cell.col * colWidth;
          const width = origin.cell.colSpan * colWidth;
          if (origin.cell.isHeader) {
            pdf.setFillColor(250, 246, 241);
            pdf.rect(x, y, width, sliceHeight, 'F');
          }
          pdf.rect(x, y, width, sliceHeight);
          pdf.setFont(fontFamily, origin.cell.isHeader ? 'bold' : 'normal');
          pdf.setFontSize(fontSize);
          origin.lines.slice(line, line + take).forEach((textLine, lineIndex) => {
            pdf.text(textLine, x + padding, y + padding + fontSize * 0.85 + lineIndex * lineHeight);
          });
        });
        y += sliceHeight;
        line += take;
      }
    };

    const drawHeader = (): void => {
      for (let rowIndex = 0; rowIndex < headerRowCount; rowIndex += 1) {
        drawRowPossiblyWrapped(rowIndex);
      }
    };

    const plan = planTablePlacement({
      rowHeights: prepared.map((row) => row.height),
      headerRowCount,
      remainingOnPage: remaining(),
      pageBodyHeight,
      afterGap: 10,
    });

    if (plan.startOnNewPage) addPage();

    for (const [segmentIndex, segment] of plan.segments.entries()) {
      if (segmentIndex > 0) addPage();
      if (headerRowCount > 0 && (segmentIndex === 0 || segment.repeatHeader)) {
        drawHeader();
      }

      for (let rowIndex = segment.bodyStart; rowIndex < segment.bodyEnd; rowIndex += 1) {
        drawRowPossiblyWrapped(rowIndex);
      }
    }
    y += 10;
  };

  const resolveImageBox = (
    img: HTMLImageElement,
    maxWidthPt = contentWidth,
  ): { width: number; height: number } => {
    const hint = readImageSizeHint(img);
    const size = getPdfImageSize(hint, maxWidthPt, PDF_CONTENT_HEIGHT_PT);
    return { width: size.widthPt, height: size.heightPt };
  };

  const paintImageAt = async (
    img: HTMLImageElement,
    x: number,
    width: number,
    height: number,
  ): Promise<boolean> => {
    const encoded = await encodeImageForPdf(img);
    if (!encoded) return false;
    try {
      pdf.addImage(encoded.data, encoded.format, x, y, width, height, undefined, 'FAST');
      return true;
    } catch {
      return false;
    }
  };

  const writeImageBlock = async (block: PdfExportBlock): Promise<void> => {
    const gap = 8;
    const captionSpans = block.caption ? spansFromElement(block.caption) : [];
    const captionHeight = block.caption
      ? estimateTextHeight(captionSpans, 10, 'normal', 6)
      : 0;

    if (block.kind === 'image-row' && block.images.length >= 2) {
      const gapBetween = 8;
      const ratios = block.images.map((img) => {
        const ratio = Number.parseFloat(img.getAttribute('data-width-ratio') || '');
        return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
      });
      const ratioSum = ratios.reduce((sum, value) => sum + value, 0) || block.images.length;
      const boxes = block.images.map((img, index) => {
        const share = (ratios[index]! / ratioSum) * (contentWidth - gapBetween * (block.images.length - 1));
        return resolveImageBox(img, share);
      });
      const rowHeight = Math.max(...boxes.map((box) => box.height));
      const unitHeight = rowHeight + gap + captionHeight;
      const placement = planKeepTogetherPlacement({
        unitHeight,
        remainingOnPage: remaining(),
        pageBodyHeight,
      });
      if (placement.startOnNewPage) addPage();
      let scale = 1;
      if (placement.shrinkToFitPage && unitHeight > pageBodyHeight) {
        scale = (pageBodyHeight - captionHeight - gap) / rowHeight;
      }
      let x = left;
      for (let index = 0; index < block.images.length; index += 1) {
        const box = boxes[index]!;
        const width = box.width * scale;
        const height = box.height * scale;
        const painted = await paintImageAt(block.images[index]!, x, width, height);
        if (!painted) {
          writeSpans([{ text: block.images[index]!.getAttribute('alt') || '' }], 10, 'normal');
        }
        x += width + gapBetween;
      }
      y += rowHeight * scale + gap;
      if (block.caption) writeSpans(captionSpans, 10, 'normal', 6);
      return;
    }

    const img = block.images[0] ?? (block.element instanceof HTMLImageElement ? block.element : null);
    if (!img) return;
    const box = resolveImageBox(img);
    const unitHeight = box.height + gap + captionHeight;
    const placement = planKeepTogetherPlacement({
      unitHeight,
      remainingOnPage: remaining(),
      pageBodyHeight,
    });
    if (placement.startOnNewPage) addPage();
    let width = box.width;
    let height = box.height;
    if (placement.shrinkToFitPage && unitHeight > pageBodyHeight) {
      const scale = (pageBodyHeight - captionHeight - gap) / height;
      width *= scale;
      height *= scale;
    }
    const offsetX = left + Math.max(0, (contentWidth - width) / 2);
    const painted = await paintImageAt(img, offsetX, width, height);
    if (!painted) {
      writeSpans([{ text: img.getAttribute('alt') || '' }], 10, 'normal');
    } else {
      y += height + gap;
    }
    if (block.caption) writeSpans(captionSpans, 10, 'normal', 6);
  };

  const writeTextBlock = (block: PdfExportBlock): void => {
    const tag = block.element.tagName.toLowerCase();
    const weight: 'normal' | 'bold' = /^h[1-6]$/.test(tag) ? 'bold' : 'normal';
    const fontSize = headingFontSize(tag);
    const prefix = tag === 'li' ? listItemPrefix(block.element) : '';
    const spans = spansFromElement(block.element);
    if (prefix) spans.unshift({ text: prefix });
    writeSpans(spans, fontSize, weight, /^h[1-6]$/.test(tag) ? 8 : 6);
  };

  const estimateTableHeight = (table: HTMLTableElement): number => {
    const { cells, columnCount } = buildPdfTableGrid(table);
    if (cells.length === 0) return 48;
    const colWidth = contentWidth / Math.max(1, columnCount);
    const fontSize = 10;
    const padding = 5;
    const lineHeight = fontSize * 1.3;
    const minRowHeight = fontSize + padding * 2;
    pdf.setFont(fontFamily, 'normal');
    pdf.setFontSize(fontSize);
    return cells.reduce((sum, row) => {
      const lineCount = Math.max(1, ...row.map((cell) => {
        if (!cell) return 0;
        const width = Math.max(24, colWidth * cell.colSpan - padding * 2);
        return (pdf.splitTextToSize(cell.text || ' ', width) as string[]).length;
      }));
      return sum + Math.max(minRowHeight, lineCount * lineHeight + padding * 2);
    }, 10);
  };

  const estimateBlockHeight = (block: PdfExportBlock): number => {
    if (block.kind === 'hr') return 12;
    if (block.kind === 'table') {
      return estimateTableHeight(block.element as HTMLTableElement);
    }
    if (block.kind === 'image' || block.kind === 'image-row') {
      if (block.kind === 'image-row' && block.images.length >= 2) {
        const boxes = block.images.map((img) => resolveImageBox(img, contentWidth / block.images.length));
        const captionHeight = block.caption
          ? estimateTextHeight(spansFromElement(block.caption), 10, 'normal', 6)
          : 0;
        return Math.max(...boxes.map((box) => box.height)) + 8 + captionHeight;
      }
      const img = block.images[0];
      if (!img) return 40;
      const box = resolveImageBox(img);
      const captionHeight = block.caption
        ? estimateTextHeight(spansFromElement(block.caption), 10, 'normal', 6)
        : 0;
      return box.height + 8 + captionHeight;
    }
    const tag = block.element.tagName.toLowerCase();
    const weight: 'normal' | 'bold' = /^h[1-6]$/.test(tag) ? 'bold' : 'normal';
    const fontSize = headingFontSize(tag);
    const prefix = tag === 'li' ? listItemPrefix(block.element) : '';
    const spans = spansFromElement(block.element);
    if (prefix) spans.unshift({ text: prefix });
    return estimateTextHeight(spans, fontSize, weight, /^h[1-6]$/.test(tag) ? 8 : 6);
  };

  const blocks = collectPdfExportBlocks(root);
  let previous: PdfExportBlock | null = null;

  const breakPageIfNeeded = (): void => {
    // Avoid inserting a blank page when we are already at the top.
    if (y > top + 0.5) addPage();
  };

  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    if (shouldForcePageBreakBefore(previous, block)) breakPageIfNeeded();

    if (isSectionHeading(block)) {
      const headingHeight = estimateBlockHeight(block);
      const next = blocks[index + 1];
      // If the following block itself forces a page break, take the heading with it
      // so it never sits alone at the bottom of the previous page.
      if (next && shouldForcePageBreakBefore(block, next)) {
        breakPageIfNeeded();
        // Consume the break so the following block does not open yet another page.
        next.pageBreakBefore = false;
        if (next.dataPage != null) block.dataPage = next.dataPage;
      } else {
        const nextHeight = next ? Math.min(estimateBlockHeight(next), pageBodyHeight) : 0;
        const keep = planHeadingKeepTogether({
          headingHeight,
          nextBlockHeight: nextHeight,
          remainingOnPage: remaining(),
        });
        if (keep.moveToNextPage) breakPageIfNeeded();
      }
    }

    if (block.kind === 'hr') {
      if (remaining() < 12) addPage();
      pdf.setDrawColor(232, 221, 211);
      pdf.line(left, y + 4, left + contentWidth, y + 4);
      y += 12;
    } else if (block.kind === 'table') {
      writeTable(block.element as HTMLTableElement);
      if (block.caption && block.caption.tagName.toLowerCase() !== 'caption') {
        writeSpans(spansFromElement(block.caption), 10, 'normal', 6);
      }
    } else if (block.kind === 'image' || block.kind === 'image-row') {
      await writeImageBlock(block);
    } else {
      writeTextBlock(block);
      // Nested images inside a paragraph (rare) still render after the text.
      for (const img of block.images) {
        await writeImageBlock({
          kind: 'image',
          element: img,
          images: [img],
          caption: null,
          pageBreakBefore: false,
          pageBreakAfter: false,
          dataPage: null,
        });
      }
    }

    previous = block;
  }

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
