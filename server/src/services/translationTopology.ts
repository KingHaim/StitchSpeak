export type TranslationTopologyWarningCode =
  | 'MISSING_ELEMENT'
  | 'EXTRA_ELEMENT'
  | 'DUPLICATE_ELEMENT'
  | 'ORDER_CHANGED'
  | 'TAG_CHANGED'
  | 'MANUAL_BREAK_CHANGED'
  | 'PAGE_BREAK_CHANGED'
  | 'LIST_LEVEL_CHANGED'
  | 'EMPTY_PARAGRAPH_CHANGED'
  | 'LANGUAGE_QA_REVIEW'
  | 'NUMBER_RESTORED'
  | 'NUMBER_UNRESTORABLE'
  | 'UNAUDITED_NUMBERS'
  | 'GLOSSARY_TERM_UNTRANSLATED'
  | 'GLOSSARY_VARIANT_MIX'
  | 'YARN_COLOUR_UNRESTORABLE'
  | 'UNTRANSLATED_ELEMENT'
  | 'PROSE_WORD_ECHO';

export interface TranslationTopologyWarning {
  code: TranslationTopologyWarningCode;
  sourceId?: string;
  message: string;
}

interface TopologyNode {
  id: string;
  tagName: string;
  openingTag: string;
  innerHtml: string;
  manualBreaks: number;
  hasPageBreak: boolean;
  isEmpty: boolean;
  listPath: string;
  openingIndex: number;
}

const TOPOLOGY_TAGS = 'h1|h2|h3|h4|p|li|th|td';
const TOPOLOGY_TAG_RE = new RegExp(`<(${TOPOLOGY_TAGS})\\b`, 'i');

/**
 * Word/RTF extractors (mammoth, etc.) wrap every table cell and list item in
 * a single <p>. Annotating both the wrapper and the inner paragraph produces
 * paired src-N / src-N+1 ids; the translator then emits only the wrapper and
 * QA reports every other id as "missing" even though the text is present.
 * Unwrap those redundant single paragraphs before ids are assigned.
 */
export function flattenRedundantInnerParagraphs(html: string): string {
  const parentPattern = /<(td|th|li)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
  return html.replace(parentPattern, (full, tagName: string, attributes: string, inner: string) => {
    const trimmed = inner.trim();
    const paragraph = trimmed.match(/^<p\b([^>]*)>([\s\S]*)<\/p\s*>$/i);
    if (!paragraph) return full;
    const paragraphInner = paragraph[2];
    if (TOPOLOGY_TAG_RE.test(paragraphInner)) return full;
    return `<${tagName}${attributes}>${paragraphInner}</${tagName}>`;
  });
}

function ownTextOutsideChildBlocks(innerHtml: string): string {
  const withoutChildren = innerHtml.replace(
    new RegExp(`<(${TOPOLOGY_TAGS})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, 'gi'),
    ' ',
  );
  return decodePlainText(withoutChildren);
}

function wrapperOpeningIndexes(html: string): Set<number> {
  const wrappers = new Set<number>();
  const stack: Array<{
    tagName: string;
    openingIndex: number;
    contentStart: number;
    hasChild: boolean;
  }> = [];
  const pattern = new RegExp(`<\\/?(${TOPOLOGY_TAGS})\\b[^>]*>`, 'gi');
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(html)) !== null) {
    const tagName = match[1].toLowerCase();
    if (!match[0].startsWith('</')) {
      if (stack.length > 0) stack[stack.length - 1].hasChild = true;
      stack.push({
        tagName,
        openingIndex: match.index,
        contentStart: pattern.lastIndex,
        hasChild: false,
      });
      continue;
    }
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      if (stack[index].tagName !== tagName) continue;
      const frame = stack[index];
      const ownText = ownTextOutsideChildBlocks(html.slice(frame.contentStart, match.index));
      if (frame.hasChild && !ownText) wrappers.add(frame.openingIndex);
      stack.splice(index);
      break;
    }
  }
  return wrappers;
}

export function annotateSourceTopology(html: string): string {
  const flattened = flattenRedundantInnerParagraphs(html);
  const wrappers = wrapperOpeningIndexes(flattened);
  let nextId = 1;
  const openingPattern = new RegExp(`<(${TOPOLOGY_TAGS})\\b([^>]*)>`, 'gi');
  return flattened.replace(openingPattern, (opening, tagName: string, attributes: string, offset: number) => {
    if (/\bdata-source-id\s*=/i.test(attributes)) return opening;
    if (wrappers.has(offset)) return opening;
    return `<${tagName} data-source-id="src-${nextId++}"${attributes}>`;
  });
}

function decodePlainText(value: string): string {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** True when the "translation" is the source English copied through unchanged. */
export function isUntranslatedSourceCopy(sourceText: string, translatedText: string): boolean {
  const source = decodePlainText(sourceText);
  const translated = decodePlainText(translatedText);
  return Boolean(source) && source === translated;
}

function extractListPaths(html: string): Map<string, string> {
  const paths = new Map<string, string>();
  const listStack: string[] = [];
  const tokenPattern = /<\/?[a-z][^>]*>/gi;
  let token: RegExpExecArray | null;

  while ((token = tokenPattern.exec(html)) !== null) {
    const tag = token[0];
    const closing = /^<\//.test(tag);
    const name = tag.match(/^<\/?\s*([a-z0-9]+)/i)?.[1]?.toLowerCase() ?? '';
    if (closing) {
      if ((name === 'ul' || name === 'ol') && listStack.at(-1) === name) listStack.pop();
      continue;
    }

    if (name === 'ul' || name === 'ol') listStack.push(name);
    const id = tag.match(/\bdata-source-id\s*=\s*["']([^"']+)["']/i)?.[1];
    if (id) paths.set(id, listStack.join('/'));
  }

  return paths;
}

function parseTopology(html: string): { nodes: TopologyNode[]; counts: Map<string, number> } {
  const listPaths = extractListPaths(html);
  const nodes: TopologyNode[] = [];
  const counts = new Map<string, number>();
  const openFrames: Array<{
    id: string;
    tagName: string;
    openingTag: string;
    contentStart: number;
    openingIndex: number;
  }> = [];
  let anonymous = 0;
  const blockPattern = new RegExp(`<\\/?(${TOPOLOGY_TAGS})\\b[^>]*>`, 'gi');
  let match: RegExpExecArray | null;

  while ((match = blockPattern.exec(html)) !== null) {
    const tagName = match[1].toLowerCase();
    if (!match[0].startsWith('</')) {
      const id = match[0].match(/\bdata-source-id\s*=\s*["']([^"']+)["']/i)?.[1]
        ?? `__anonymous-${++anonymous}`;
      openFrames.push({
        id,
        tagName,
        openingTag: match[0],
        contentStart: blockPattern.lastIndex,
        openingIndex: match.index,
      });
      continue;
    }

    let frameIndex = -1;
    for (let index = openFrames.length - 1; index >= 0; index -= 1) {
      if (openFrames[index].tagName === tagName) {
        frameIndex = index;
        break;
      }
    }
    if (frameIndex < 0) continue;
    const frame = openFrames[frameIndex];
    openFrames.splice(frameIndex, 1);
    const innerHtml = html.slice(frame.contentStart, match.index);
    counts.set(frame.id, (counts.get(frame.id) ?? 0) + 1);
    nodes.push({
      id: frame.id,
      tagName,
      openingTag: frame.openingTag,
      innerHtml,
      manualBreaks: (innerHtml.match(/<br\b[^>]*>/gi) ?? []).length,
      hasPageBreak: /(?:page-break-(?:before|after)|break-(?:before|after))\s*:\s*(?:always|page)/i.test(frame.openingTag),
      isEmpty: !decodePlainText(innerHtml) && !/<(?:img|table|ul|ol)\b/i.test(innerHtml),
      listPath: listPaths.get(frame.id) ?? '',
      openingIndex: frame.openingIndex,
    });
  }

  nodes.sort((a, b) => a.openingIndex - b.openingIndex);
  return { nodes, counts };
}

/**
 * Plain text of every annotated source block, keyed by data-source-id. This is
 * the KNOWN source used to force data-o alignment onto numeric blocks the
 * model left unaligned (US6) — never derived from the translated text.
 */
export function sourceBlockTextById(annotatedSourceHtml: string): Map<string, string> {
  const texts = new Map<string, string>();
  for (const node of parseTopology(annotatedSourceHtml).nodes) {
    if (node.id.startsWith('__anonymous-') || texts.has(node.id)) continue;
    texts.set(node.id, decodePlainText(node.innerHtml));
  }
  return texts;
}

function isAnnotatedId(id: string): boolean {
  return !id.startsWith('__anonymous-');
}

function readAttribute(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  if (!match) return null;
  return match[1] ?? match[2] ?? '';
}

function escapeAttributeValue(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function elementCloseStart(node: TopologyNode): number {
  return node.openingIndex + node.openingTag.length + node.innerHtml.length;
}

function findClosingTag(html: string, closeStart: number, tagName: string): string {
  const match = html.slice(closeStart).match(/^<\/[a-z0-9]+\s*>/i);
  return match?.[0] ?? `</${tagName}>`;
}

function upsertAttribute(openingTag: string, name: string, value: string): string {
  const escaped = escapeAttributeValue(value);
  if (new RegExp(`\\b${name}\\s*=`, 'i').test(openingTag)) {
    return openingTag.replace(
      new RegExp(`\\b${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'i'),
      `${name}="${escaped}"`,
    );
  }
  return `${openingTag.slice(0, -1)} ${name}="${escaped}">`;
}

function indexTranslatedNodes(nodes: TopologyNode[]): {
  byId: Map<string, TopologyNode>;
  byDataO: Map<string, TopologyNode[]>;
} {
  const byId = new Map<string, TopologyNode>();
  const byDataO = new Map<string, TopologyNode[]>();
  for (const node of nodes) {
    if (isAnnotatedId(node.id)) byId.set(node.id, node);
    const dataO = decodePlainText(readAttribute(node.openingTag, 'data-o') ?? '');
    if (!dataO) continue;
    const existing = byDataO.get(dataO) ?? [];
    existing.push(node);
    byDataO.set(dataO, existing);
  }
  return { byId, byDataO };
}

function claimTranslatedNode(
  sourceNode: TopologyNode,
  indexes: ReturnType<typeof indexTranslatedNodes>,
  used: Set<TopologyNode>,
): TopologyNode | undefined {
  const byId = indexes.byId.get(sourceNode.id);
  if (byId && !used.has(byId)) {
    used.add(byId);
    return byId;
  }
  const sourceText = decodePlainText(sourceNode.innerHtml);
  if (!sourceText) return undefined;
  const byDataO = (indexes.byDataO.get(sourceText) ?? []).find((node) => !used.has(node));
  if (!byDataO) return undefined;
  used.add(byDataO);
  return byDataO;
}

/**
 * Source heading tags win. The translator is also told to invent a single-h1
 * outline, so it routinely demotes extra <h1>s; this pass puts the source
 * level back on the matching id before QA runs.
 */
export function restoreSourceHeadingLevels(
  annotatedSourceHtml: string,
  translatedHtml: string,
): string {
  const sourceHeadings = parseTopology(annotatedSourceHtml).nodes.filter(
    (node) => isAnnotatedId(node.id) && /^h[1-4]$/.test(node.tagName),
  );
  const translatedById = new Map(
    parseTopology(translatedHtml).nodes.map((node) => [node.id, node]),
  );

  const changes = sourceHeadings.flatMap((sourceNode) => {
    const targetNode = translatedById.get(sourceNode.id);
    if (!targetNode || targetNode.tagName === sourceNode.tagName) return [];
    return [{ sourceNode, targetNode }];
  }).sort((a, b) => b.targetNode.openingIndex - a.targetNode.openingIndex);

  let html = translatedHtml;
  for (const { sourceNode, targetNode } of changes) {
    const closeStart = elementCloseStart(targetNode);
    const close = findClosingTag(html, closeStart, targetNode.tagName);
    const newOpen = targetNode.openingTag.replace(
      new RegExp(`^<${targetNode.tagName}\\b`, 'i'),
      `<${sourceNode.tagName}`,
    );
    html = `${html.slice(0, targetNode.openingIndex)}${newOpen}${targetNode.innerHtml}</${sourceNode.tagName}>${html.slice(closeStart + close.length)}`;
  }
  return html;
}

function openingWithAlignment(
  sourceOpening: string,
  translated: TopologyNode | undefined,
  sourceText: string,
): string {
  let opening = sourceOpening;
  const translatedDataO = translated
    ? decodePlainText(readAttribute(translated.openingTag, 'data-o') ?? '')
    : '';
  const translatedSeg = translated ? readAttribute(translated.openingTag, 'data-seg') : null;
  if (!/\bdata-o\s*=/i.test(opening) && (translatedDataO || sourceText)) {
    opening = upsertAttribute(opening, 'data-o', translatedDataO || sourceText);
  }
  if (translatedSeg && !/\bdata-seg\s*=/i.test(opening)) {
    opening = upsertAttribute(opening, 'data-seg', translatedSeg);
  }
  return opening;
}

export interface DocumentProjectionResult {
  html: string;
  matchedIds: string[];
  omittedIds: string[];
  /**
   * True when the projection kept the model's translated HTML because few ids
   * matched. In that mode, omitted-segment retry must only target content that
   * is actually missing from the translation, and must not insert English
   * leftovers for blocks that are already present without ids.
   */
  contentFallback?: boolean;
}

/** When fewer than half the source ids match, or more than this many blocks
 * are unmatched, keep the model's translated HTML instead of shipping an
 * English source skeleton into one uncapped retry. */
export const PROJECTION_OMITTED_FALLBACK_LIMIT = 30;

const STITCH_OR_CRAFT_WORD = /\b(?:k2tog|p2tog|k3tog|ssk|ssp|cdd|s2kp|sk2p|kfb|pfb|sts?|rows?|rnds?|rds?|rep|tog|yo|sl|pm|sm|knit(?:ting)?|purl|cast|bind|stitch(?:es)?|repeat|round|rounds|work|slip|marker)\b/i;

const STITCH_LETTER = /(?<![\p{L}\p{N}])[KP](?![\p{L}\p{N}])/u;

const CHART_TITLE = /\b(?:chart|gr[aá]fico|diagramme|diagram)\b/i;

const POLICY_OR_LEGAL = /\b(?:copyright|all rights reserved|unauthorized|reproduction|policy|terms of (?:use|service)|privacy|©)\b/i;

const TRANSLATED_POLICY = /©|copyright|all rights reserved|derechos\s+reservados|droits\s+r[eé]serv[eé]s|\(c\)/i;

/** True when a numeric line actually carries stitch abbreviations or craft words. */
export function hasStitchAbbreviationOrCraftWord(sourceText: string): boolean {
  return STITCH_OR_CRAFT_WORD.test(sourceText) || STITCH_LETTER.test(sourceText);
}

function isShortNonSentence(text: string): boolean {
  return text.length <= 40 && !/[.!?…]/.test(text);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when a paragraph is only a short <strong>/<b> title line. */
export function isEmphasisedTitleParagraph(innerHtml: string): boolean {
  const trimmed = innerHtml.trim();
  if (!/^<(strong|b)\b[^>]*>[\s\S]*<\/\1>$/i.test(trimmed)) return false;
  if (/<(?!\/?(?:strong|b)\b)/i.test(trimmed.replace(/^<(strong|b)\b[^>]*>|<\/(?:strong|b)>$/gi, ''))) {
    return false;
  }
  const text = decodePlainText(trimmed);
  return text.length > 0 && text.length <= 60;
}

export function isChartTitleOrPolicyBlock(tagName: string, sourceText: string): boolean {
  if (!sourceText.trim()) return false;
  if (POLICY_OR_LEGAL.test(sourceText)) return true;
  if (CHART_TITLE.test(sourceText)) {
    if (/^h[1-4]$/i.test(tagName)) return true;
    return isShortNonSentence(sourceText);
  }
  if (/^h[1-4]$/i.test(tagName)) return true;
  return false;
}

function chartLabelFromSource(sourceText: string): string | null {
  const labeled = sourceText.match(/\b(?:chart|gr[aá]fico|diagramme|diagram)\s*([A-Za-z0-9]+)\b/i);
  if (labeled?.[1]) return labeled[1];
  const bare = sourceText.trim().match(/^([A-Za-z0-9]+)$/);
  return bare?.[1] ?? null;
}

/**
 * Heading-like blocks in the translation: real h1–h4 tags, plus short
 * emphasised-only paragraphs the model sometimes emits instead of headings.
 */
function headingLikeNodes(nodes: readonly TopologyNode[]): TopologyNode[] {
  return nodes.filter((node) => {
    if (/^h[1-4]$/i.test(node.tagName)) return true;
    return node.tagName.toLowerCase() === 'p' && isEmphasisedTitleParagraph(node.innerHtml);
  });
}

/**
 * Stable tokens that survive translation for heading identity: numbers, chart
 * labels, and multi-word proper nouns (e.g. "Cedar Ridge"). Proper-noun runs
 * also emit every contiguous 2-word window so "Cedar Ridge Pullover" still
 * matches a translated title that keeps only "Cedar Ridge".
 */
export function headingInvariantTokens(sourceText: string): string[] {
  const tokens: string[] = [];
  for (const match of sourceText.matchAll(/\b\d+(?:[.,]\d+)?\b/g)) {
    tokens.push(`num:${match[0]}`);
  }
  const chartLabel = chartLabelFromSource(sourceText);
  if (chartLabel && CHART_TITLE.test(sourceText)) {
    tokens.push(`chart:${chartLabel.toLocaleLowerCase()}`);
  }
  for (const match of sourceText.matchAll(/\b[A-Z][\p{L}'-]+(?:\s+[A-Z][\p{L}'-]+)+\b/gu)) {
    const words = match[0].split(/\s+/);
    tokens.push(`name:${match[0].toLocaleLowerCase()}`);
    for (let index = 0; index < words.length - 1; index += 1) {
      tokens.push(`name:${words[index]} ${words[index + 1]}`.toLocaleLowerCase());
    }
  }
  return [...new Set(tokens)];
}

function candidateCarriesChartLabel(candidateText: string, label: string): boolean {
  const escaped = escapeRegExp(label);
  if (CHART_TITLE.test(candidateText)) {
    return new RegExp(
      `\\b(?:chart|gr[aá]fico|diagramme|diagram)\\s*${escaped}\\b`,
      'iu',
    ).test(candidateText);
  }
  return new RegExp(`^${escaped}$`, 'iu').test(candidateText.trim());
}

function candidateHasInvariantTokens(candidateText: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const nameTokens = tokens.filter((token) => token.startsWith('name:'));
  const requiredTokens = tokens.filter((token) => !token.startsWith('name:'));
  for (const token of requiredTokens) {
    if (token.startsWith('chart:')) {
      if (!candidateCarriesChartLabel(candidateText, token.slice('chart:'.length))) return false;
      continue;
    }
    if (token.startsWith('num:')) {
      if (!candidateText.includes(token.slice('num:'.length))) return false;
      continue;
    }
    return false;
  }
  if (nameTokens.length === 0) return requiredTokens.length > 0;
  // Any surviving proper-noun window is enough (Pullover may become Jersey).
  return nameTokens.some((token) => (
    new RegExp(escapeRegExp(token.slice('name:'.length)), 'iu').test(candidateText)
  ));
}

/**
 * Chart labels count only when they appear in a heading or a short title line
 * (h1–h4 or p>strong/b ≤60). Sentence paragraphs never count.
 */
export function translatedContainsChartLabel(translatedHtml: string, sourceText: string): boolean {
  const label = chartLabelFromSource(sourceText);
  if (!label) return false;
  for (const node of headingLikeNodes(parseTopology(translatedHtml).nodes)) {
    const text = decodePlainText(node.innerHtml);
    if (!text) continue;
    if (candidateCarriesChartLabel(text, label)) return true;
    // Short non-sentence plain heading-like lines that are already h1–h4.
    if (/^h[1-4]$/i.test(node.tagName) && isShortNonSentence(text)
      && new RegExp(`(?<!\\p{L})${escapeRegExp(label)}(?!\\p{L})`, 'iu').test(text)
      && CHART_TITLE.test(text)) {
      return true;
    }
  }
  // Also allow a short non-sentence chart title line that is a plain <p>
  // (not only emphasised), still never sentence paragraphs.
  for (const node of parseTopology(translatedHtml).nodes) {
    if (node.tagName.toLowerCase() !== 'p') continue;
    if (isEmphasisedTitleParagraph(node.innerHtml)) continue; // already checked
    const text = decodePlainText(node.innerHtml);
    if (!text || !isShortNonSentence(text) || !CHART_TITLE.test(text)) continue;
    if (candidateCarriesChartLabel(text, label)) return true;
  }
  return false;
}

export function translatedContainsPolicyEquivalent(
  translatedHtml: string,
  sourceText: string,
): boolean {
  const translatedText = decodePlainText(translatedHtml);
  if (TRANSLATED_POLICY.test(translatedText)) return true;
  const year = sourceText.match(/\b(?:19|20)\d{2}\b/)?.[0];
  if (!year || !translatedText.includes(year)) return false;
  const designer = sourceText.match(
    /\b([A-Z][\p{L}'-]+(?:\s+[A-Z][\p{L}'-]+){0,3})\s+Designs?\b/u,
  )?.[1];
  if (designer && new RegExp(escapeRegExp(designer), 'i').test(translatedText)) {
    return true;
  }
  return false;
}

/**
 * In content-fallback mode, only retry blocks that are actually missing from
 * the translated HTML — never every unmatched heading id. A heading-count
 * shortfall only signals that *something* is missing; identity comes from
 * invariant tokens against translated headings / short emphasised titles.
 */
export function selectContentFallbackOmittedIds(
  annotatedSource: TopologyNode[],
  translatedHtml: string,
  unmatched: TopologyNode[],
): string[] {
  const translatedNodes = parseTopology(translatedHtml).nodes;
  const sourceHeadingNodes = annotatedSource.filter((node) => /^h[1-4]$/i.test(node.tagName));
  const translatedHeadingLike = headingLikeNodes(translatedNodes);
  const headingShortfall = Math.max(0, sourceHeadingNodes.length - translatedHeadingLike.length);

  const selected: string[] = [];
  const usedCandidates = new Set<TopologyNode>();

  for (const node of unmatched) {
    const sourceText = decodePlainText(node.innerHtml);
    if (!sourceText) continue;

    if (/^h[1-4]$/i.test(node.tagName)) {
      const tokens = headingInvariantTokens(sourceText);
      if (tokens.length === 0) {
        // No stable identity (e.g. "Sizes" → "Tallas") — cannot tell whether
        // this specific heading is the missing one; warn/insert nothing.
        continue;
      }
      const match = translatedHeadingLike.find((candidate) => (
        !usedCandidates.has(candidate)
        && candidateHasInvariantTokens(decodePlainText(candidate.innerHtml), tokens)
      ));
      if (match) {
        usedCandidates.add(match);
        continue;
      }
      // Identifiably missing. Still require a shortfall (or a chart title with
      // no label anywhere in heading-like blocks) before retrying.
      if (headingShortfall > 0 || (CHART_TITLE.test(sourceText) && !translatedContainsChartLabel(translatedHtml, sourceText))) {
        selected.push(node.id);
      }
      continue;
    }

    if (CHART_TITLE.test(sourceText) && isShortNonSentence(sourceText)) {
      if (!translatedContainsChartLabel(translatedHtml, sourceText)) {
        selected.push(node.id);
      }
      continue;
    }

    if (POLICY_OR_LEGAL.test(sourceText)) {
      if (!translatedContainsPolicyEquivalent(translatedHtml, sourceText)) {
        selected.push(node.id);
      }
    }
  }
  return selected;
}

/**
 * Content-fallback mode never inserts English leftovers into an already-
 * translated document. Missing blocks are restored only when the retry returns
 * a real translation; otherwise warn only.
 */
export function selectContentFallbackInsertIds(
  _annotatedSourceHtml: string,
  _translatedHtml: string,
  _candidateIds: readonly string[],
): string[] {
  return [];
}

/**
 * Headings, chart titles, legal/policy prose, and numeric stitch lines must
 * never ship as silent English copy-through — the omitted-segment retry needs
 * them. Yarn names, pattern IDs, needle sizes, and size labels that are
 * legitimately identical stay matched.
 */
export function shouldRetryUntranslatedCopy(
  tagName: string,
  sourceText: string,
): boolean {
  if (!sourceText.trim()) return false;
  if (isChartTitleOrPolicyBlock(tagName, sourceText)) return true;
  if (/\d/.test(sourceText) && hasStitchAbbreviationOrCraftWord(sourceText)) return true;
  if (/\b(?:knit|purl|cast|bind|row|rows|round|rounds|stitch|stitches|repeat|work|slip)\b/i.test(sourceText)) {
    return true;
  }
  return sourceText.length > 80;
}

function nodeIsOmitted(
  sourceNode: TopologyNode,
  translated: TopologyNode | undefined,
): boolean {
  if (sourceNode.isEmpty) return false;
  const sourceText = decodePlainText(sourceNode.innerHtml);
  const translatedText = translated ? decodePlainText(translated.innerHtml) : '';
  if (!translated || !translatedText) return true;
  return (
    isUntranslatedSourceCopy(sourceText, translatedText)
    && shouldRetryUntranslatedCopy(sourceNode.tagName, sourceText)
  );
}

/**
 * Rebuild the translation on the annotated source skeleton: every source id
 * and heading tag is kept, and translated inner HTML is copied on when we can
 * match by data-source-id or by data-o text. Unmatched content blocks stay as
 * source text so they can be re-translated instead of silently dropped.
 *
 * When the match rate is low or too many blocks are omitted (model stripped
 * ids or rebuilt a chart/table), fall back to the translated HTML so the
 * document is not replaced with English. Retry only omitted headings, chart
 * titles, and policy blocks and insert those at their source position.
 */
export function projectTranslationOntoSource(
  annotatedSourceHtml: string,
  translatedHtml: string,
): DocumentProjectionResult {
  const source = parseTopology(annotatedSourceHtml);
  const translated = parseTopology(translatedHtml);
  const annotatedSource = source.nodes.filter((node) => isAnnotatedId(node.id));
  if (annotatedSource.length === 0) {
    return { html: translatedHtml, matchedIds: [], omittedIds: [] };
  }

  const indexes = indexTranslatedNodes(translated.nodes);
  const used = new Set<TopologyNode>();
  const replacements = annotatedSource.map((sourceNode) => ({
    sourceNode,
    translated: claimTranslatedNode(sourceNode, indexes, used),
  }));
  const matchedIds = replacements
    .filter(({ sourceNode, translated }) => {
      if (!translated) return false;
      const sourceText = decodePlainText(sourceNode.innerHtml);
      const translatedText = decodePlainText(translated.innerHtml);
      if (!translatedText) return false;
      // Copied-through English is not a successful match for craft content.
      if (
        isUntranslatedSourceCopy(sourceText, translatedText)
        && shouldRetryUntranslatedCopy(sourceNode.tagName, sourceText)
      ) {
        return false;
      }
      return true;
    })
    .map(({ sourceNode }) => sourceNode.id);

  const omittedAll = replacements
    .filter(({ sourceNode, translated }) => nodeIsOmitted(sourceNode, translated))
    .map(({ sourceNode }) => sourceNode);
  const hitRate = matchedIds.length / annotatedSource.length;
  const useFallback = hitRate < 0.5 || omittedAll.length > PROJECTION_OMITTED_FALLBACK_LIMIT;

  if (useFallback) {
    return {
      html: restoreSourceHeadingLevels(annotatedSourceHtml, translatedHtml),
      matchedIds,
      omittedIds: selectContentFallbackOmittedIds(annotatedSource, translatedHtml, omittedAll),
      contentFallback: true,
    };
  }

  let html = annotatedSourceHtml;
  for (const { sourceNode, translated } of [...replacements].sort(
    (a, b) => b.sourceNode.openingIndex - a.sourceNode.openingIndex,
  )) {
    const sourceText = decodePlainText(sourceNode.innerHtml);
    const translatedText = translated ? decodePlainText(translated.innerHtml) : '';
    const copyThrough = Boolean(
      translated
      && translatedText
      && isUntranslatedSourceCopy(sourceText, translatedText)
      && shouldRetryUntranslatedCopy(sourceNode.tagName, sourceText),
    );
    const newInner = translated && translatedText && !copyThrough
      ? translated.innerHtml
      : sourceNode.innerHtml;
    const newOpen = openingWithAlignment(sourceNode.openingTag, translated, sourceText);
    const closeStart = elementCloseStart(sourceNode);
    html = `${html.slice(0, sourceNode.openingIndex)}${newOpen}${newInner}${html.slice(closeStart)}`;
  }

  return {
    html,
    matchedIds,
    omittedIds: omittedAll.map((node) => node.id),
  };
}

export function findOmittedContentNodes(
  annotatedSourceHtml: string,
  translatedHtml: string,
): TopologyNode[] {
  const translatedIds = new Set(
    parseTopology(translatedHtml).nodes.filter((node) => isAnnotatedId(node.id)).map((node) => node.id),
  );
  return parseTopology(annotatedSourceHtml).nodes.filter((node) => (
    isAnnotatedId(node.id) && !node.isEmpty && !translatedIds.has(node.id)
  ));
}

/**
 * True when a translated block is the counterpart of a source block even
 * without identical wording — used to anchor omitted-segment insertions next
 * to already-translated neighbors.
 */
function translatedCorrespondsToSource(sourceText: string, translatedText: string): boolean {
  if (!sourceText || !translatedText) return false;
  if (sourceText === translatedText) return true;
  const tokens = headingInvariantTokens(sourceText);
  if (tokens.length > 0 && candidateHasInvariantTokens(translatedText, tokens)) return true;
  const label = chartLabelFromSource(sourceText);
  if (
    label
    && CHART_TITLE.test(sourceText)
    && CHART_TITLE.test(translatedText)
    && candidateCarriesChartLabel(translatedText, label)
    && !isShortNonSentence(sourceText)
    && !isShortNonSentence(translatedText)
  ) {
    return true;
  }
  if (POLICY_OR_LEGAL.test(sourceText) && TRANSLATED_POLICY.test(translatedText)) return true;
  return false;
}

function findCorrespondingWorkingNode(
  workingNodes: readonly TopologyNode[],
  sourceNode: TopologyNode,
): TopologyNode | undefined {
  const sourceText = decodePlainText(sourceNode.innerHtml);
  const byId = workingNodes.find((node) => node.id === sourceNode.id);
  if (byId) return byId;
  return workingNodes.find((node) => {
    const dataO = decodePlainText(readAttribute(node.openingTag, 'data-o') ?? '');
    const visible = decodePlainText(node.innerHtml);
    if (!sourceText) return false;
    if (dataO === sourceText || visible === sourceText) return true;
    return translatedCorrespondsToSource(sourceText, visible);
  });
}

export function applyInnerHtmlBySourceId(
  html: string,
  innerHtmlById: ReadonlyMap<string, string>,
  annotatedSourceHtml?: string,
): string {
  if (innerHtmlById.size === 0) return html;
  const present = parseTopology(html).nodes
    .filter((node) => innerHtmlById.has(node.id))
    .sort((a, b) => b.openingIndex - a.openingIndex);
  let working = html;
  for (const node of present) {
    const inner = innerHtmlById.get(node.id);
    if (inner === undefined) continue;
    const closeStart = elementCloseStart(node);
    working = `${working.slice(0, node.openingIndex + node.openingTag.length)}${escapeHtmlText(inner)}${working.slice(closeStart)}`;
  }
  if (!annotatedSourceHtml) return working;

  const presentIds = new Set(parseTopology(working).nodes.map((node) => node.id));
  const sourceNodes = parseTopology(annotatedSourceHtml).nodes.filter((node) => isAnnotatedId(node.id));
  const insertions: Array<{ at: number; markup: string; sourceIndex: number }> = [];
  for (let index = 0; index < sourceNodes.length; index += 1) {
    const sourceNode = sourceNodes[index];
    const inner = innerHtmlById.get(sourceNode.id);
    if (inner === undefined || presentIds.has(sourceNode.id)) continue;
    const sourceText = decodePlainText(sourceNode.innerHtml);
    const markup = `${openingWithAlignment(sourceNode.openingTag, undefined, sourceText)}${escapeHtmlText(inner)}</${sourceNode.tagName}>`;
    const workingNodes = parseTopology(working).nodes;
    const copyThrough = workingNodes.find((node) => (
      decodePlainText(node.innerHtml) === sourceText
      && (!isAnnotatedId(node.id) || node.id === sourceNode.id)
    ));
    if (copyThrough && isUntranslatedSourceCopy(sourceText, decodePlainText(copyThrough.innerHtml))) {
      const closeStart = elementCloseStart(copyThrough);
      const newOpen = isAnnotatedId(copyThrough.id)
        ? copyThrough.openingTag
        : upsertAttribute(copyThrough.openingTag, 'data-source-id', sourceNode.id);
      working = `${working.slice(0, copyThrough.openingIndex)}${newOpen}${escapeHtmlText(inner)}${working.slice(closeStart)}`;
      presentIds.add(sourceNode.id);
      continue;
    }
    let at = -1;
    for (let previous = index - 1; previous >= 0; previous -= 1) {
      const previousTranslated = findCorrespondingWorkingNode(workingNodes, sourceNodes[previous]);
      if (!previousTranslated) continue;
      at = elementCloseStart(previousTranslated) + findClosingTag(working, elementCloseStart(previousTranslated), previousTranslated.tagName).length;
      break;
    }
    if (at < 0) {
      for (let next = index + 1; next < sourceNodes.length; next += 1) {
        const nextTranslated = findCorrespondingWorkingNode(workingNodes, sourceNodes[next]);
        if (!nextTranslated) continue;
        at = nextTranslated.openingIndex;
        break;
      }
    }
    if (at < 0) {
      const first = workingNodes[0];
      at = first ? first.openingIndex : working.length;
    }
    insertions.push({ at, markup, sourceIndex: index });
  }
  // Later source indexes first at the same anchor so earlier siblings land above them.
  for (const insertion of insertions.sort((a, b) => b.at - a.at || b.sourceIndex - a.sourceIndex)) {
    working = `${working.slice(0, insertion.at)}${insertion.markup}${working.slice(insertion.at)}`;
  }
  return working;
}

function sourceParentOf(sourceNodes: TopologyNode[], child: TopologyNode): TopologyNode | undefined {
  return sourceNodes
    .filter((node) => (
      node.openingIndex < child.openingIndex
      && elementCloseStart(node) >= elementCloseStart(child)
      && node.id !== child.id
    ))
    .sort((a, b) => b.openingIndex - a.openingIndex)[0];
}

export function translatedContainsSourceText(
  sourceNode: Pick<TopologyNode, 'innerHtml'>,
  translatedNodes: Array<Pick<TopologyNode, 'innerHtml'>>,
): boolean {
  const sourceText = decodePlainText(sourceNode.innerHtml);
  if (!sourceText) return true;
  // Short headings such as "Chart A" often appear as substrings of nearby
  // instructions ("Work Chart A as follows"). That is not evidence the
  // heading itself was kept — require a whole-block match for short,
  // non-sentence text only.
  const requireWholeBlock = sourceText.length <= 48 && !/[.!?…]/.test(sourceText);
  return translatedNodes.some((node) => {
    const translatedText = decodePlainText(node.innerHtml);
    // Identical English copied through is not a translation of this block.
    if (!translatedText || isUntranslatedSourceCopy(sourceText, translatedText)) return false;
    if (requireWholeBlock) return translatedText === sourceText;
    return translatedText.includes(sourceText);
  });
}

function missingNodeIsMergedWrapperChild(
  sourceNode: TopologyNode,
  sourceNodes: TopologyNode[],
  translatedById: Map<string, TopologyNode>,
): boolean {
  const parent = sourceParentOf(sourceNodes, sourceNode);
  if (!parent || !isAnnotatedId(parent.id)) return false;
  const translatedParent = translatedById.get(parent.id);
  if (!translatedParent) return false;
  const parentText = decodePlainText(parent.innerHtml);
  const childText = decodePlainText(sourceNode.innerHtml);
  if (!childText) return true;
  return parentText === childText;
}

export function auditTranslatedTopology(
  annotatedSourceHtml: string,
  translatedHtml: string,
): TranslationTopologyWarning[] {
  const source = parseTopology(annotatedSourceHtml);
  const translated = parseTopology(translatedHtml);
  const warnings: TranslationTopologyWarning[] = [];
  const sourceById = new Map(source.nodes.map((node) => [node.id, node]));
  const translatedById = new Map(translated.nodes.map((node) => [node.id, node]));

  for (const sourceNode of source.nodes) {
    if (!isAnnotatedId(sourceNode.id)) continue;
    const targetNode = translatedById.get(sourceNode.id);
    if (!targetNode) {
      if (sourceNode.isEmpty) continue;
      if (missingNodeIsMergedWrapperChild(sourceNode, source.nodes, translatedById)) continue;
      if (translatedContainsSourceText(sourceNode, translated.nodes)) continue;
      warnings.push({
        code: 'MISSING_ELEMENT',
        sourceId: sourceNode.id,
        message: `${sourceNode.id} is missing from the translation; review for merged or omitted content.`,
      });
      continue;
    }
    if (targetNode.tagName !== sourceNode.tagName) {
      warnings.push({
        code: 'TAG_CHANGED',
        sourceId: sourceNode.id,
        message: `${sourceNode.id} changed from <${sourceNode.tagName}> to <${targetNode.tagName}>.`,
      });
    }
    if (targetNode.manualBreaks !== sourceNode.manualBreaks) {
      warnings.push({
        code: 'MANUAL_BREAK_CHANGED',
        sourceId: sourceNode.id,
        message: `${sourceNode.id} changed its number of manual line breaks.`,
      });
    }
    if (targetNode.hasPageBreak !== sourceNode.hasPageBreak) {
      warnings.push({
        code: 'PAGE_BREAK_CHANGED',
        sourceId: sourceNode.id,
        message: `${sourceNode.id} changed an explicit page-break boundary.`,
      });
    }
    if (targetNode.listPath !== sourceNode.listPath) {
      warnings.push({
        code: 'LIST_LEVEL_CHANGED',
        sourceId: sourceNode.id,
        message: `${sourceNode.id} moved to a different list level.`,
      });
    }
    if (targetNode.isEmpty !== sourceNode.isEmpty) {
      warnings.push({
        code: 'EMPTY_PARAGRAPH_CHANGED',
        sourceId: sourceNode.id,
        message: `${sourceNode.id} changed an intentional empty/spacing paragraph.`,
      });
    }
  }

  for (const targetNode of translated.nodes) {
    if (!isAnnotatedId(targetNode.id)) continue;
    if (!sourceById.has(targetNode.id)) {
      warnings.push({
        code: 'EXTRA_ELEMENT',
        sourceId: targetNode.id,
        message: `${targetNode.id} was created during translation; review for a split or injected paragraph.`,
      });
    }
  }

  for (const [id, count] of translated.counts) {
    if (count > 1) {
      warnings.push({
        code: 'DUPLICATE_ELEMENT',
        sourceId: id,
        message: `${id} appears ${count} times in the translation.`,
      });
    }
  }

  const sourceOrder = source.nodes.map((node) => node.id).filter((id) => translatedById.has(id));
  const translatedOrder = translated.nodes.map((node) => node.id).filter((id) => sourceById.has(id));
  if (sourceOrder.join('|') !== translatedOrder.join('|')) {
    warnings.push({
      code: 'ORDER_CHANGED',
      message: 'Source elements changed order during translation.',
    });
  }

  return warnings;
}
