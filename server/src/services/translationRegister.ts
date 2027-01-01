import type { TranslationTopologyWarning } from './translationTopology.js';

/**
 * Soft register split for knitting-pattern translation:
 * - prose: intro, description, designer notes, title blurb, marketing/story
 * - technical: materials, gauge, sizes, abbreviations, instructions, charts, finishing
 *
 * Default is technical. Prose only when positively marked. Content guards always
 * win. Never fails a job; prose word-echo findings are soft review warnings only.
 */

export type SegmentRegister = 'prose' | 'technical';

export interface ClassifiedSegment {
  id: string;
  tagName: string;
  text: string;
  register: SegmentRegister;
  isHeading: boolean;
  openingIndex: number;
  openingTag: string;
  openingEnd: number;
  innerHtml: string;
}

const TOPOLOGY_TAGS = 'h1|h2|h3|h4|p|li|th|td';

/** Explicit descriptive / marketing prose headings only (EN/ES/FR/DE/IT). */
const DESIGNER_NOTE_QUALIFIER =
  "(?:designer(?:'s)?|del diseñador|du designer|des designers?|del designer)";
const PROSE_HEADING_RE = new RegExp(
  `^(?:${DESIGNER_NOTE_QUALIFIER}\\s+(?:notes?|notas?|note|hinweise?|appunti|remarques?)|(?:notes?|notas?|note|hinweise?|appunti|remarques?)\\s+${DESIGNER_NOTE_QUALIFIER}|about(?:\\s+this\\s+pattern)?|acerca\\s+de(?:\\s+este\\s+patr[oó]n)?|sobre\\s+este\\s+patr[oó]n|à\\s+propos(?:\\s+de\\s+ce\\s+modèle)?|über\\s+dieses\\s+muster|informazioni\\s+sul\\s+modello|intro(?:duction)?|introducci[oó]n|einleitung|introduzione|descriptions?|descripci[oó]n|beschreibung|descrizione|story|historia|histoire|geschichte|storia|overview|resumen|r[eé]sum[eé]|[uü]berblick|panoramica|inspiration|inspiraci[oó]n|ispirazione|the\\s+design|el\\s+dise[nñ]o|le\\s+design|das\\s+design|il\\s+design)$`,
  'iu',
);

/**
 * Recognised technical section headings (EN/ES/FR/DE/IT), including bare Notes
 * variants. Unknown headings are also treated as technical by the classifier.
 */
const TECHNICAL_HEADING_RE =
  /^(?:materials?(?:\s+needed)?|materiales?(?:\s+necesarios)?|mat[eé]riel|materialien|materiali|yarn|hilo|laine|fil(?:s)?|garn|filo|needles?|agujas?|aiguilles?|nadeln|ferri|gauge|tension|tensi[oó]n|muestra(?:\s+de\s+tensi[oó]n)?|maschenprobe|campione|sizes?|sizing|finished\s+measurements?|tallas?|tailles?|gr[oö][sß]en|taglie|misure|abbreviations?|abreviaturas?|abr[eé]viations?|abk[uü]rzungen|abbreviazioni|(?:special\s+)?stitches?|puntos?(?:\s+especiales)?|mailles?(?:\s+sp[eé]ciales)?|maschen|punti|(?:pattern\s+)?instructions?|instrucciones?|anleitung(?:en)?|istruzioni|(?:stitch\s+)?charts?|gr[aá]ficos?|diagramme?s?|diagramme|schemi?|legend|leyenda|l[eé]gende|legende|legenda|finishing|acabado|acabados|finitions?|fertigstellung|finitura|construction|construcci[oó]n|costruzione|schematic|esquema|sch[eé]ma|techniques?|t[eé]cnicas?|techniken|body|cuerpo|corps|rumpf|corpo|sleeves?|mangas?|manches?|ärmel|maniche|yoke|canes[uú]|empi[eè]cement|passe|collar|cuello|col|kragen|collo|neck(?:band|line)?|escote|encolure|halsausschnitt|scollatura|cast\s*on|montar(?:\s+puntos)?|montage|anschlag|avvio|bind\s*off|cast\s*off|rematar|rabattre|abketten|chiudere|pattern|patr[oó]n|modèle|muster|modello|notes?|notas?|note|hinweise?|appunti|remarques?)$/iu;

const FUNCTION_WORDS = new Set([
  'about', 'after', 'again', 'also', 'antes', 'auch', 'avec', 'como', 'con',
  'dans', 'dass', 'desde', 'dopo', 'esta', 'este', 'esto', 'from', 'have',
  'into', 'mais', 'mehr', 'nach', 'oder', 'ohne', 'over', 'para', 'pour',
  'quel', 'quoi', 'sein', 'sich', 'sous', 'sur', 'that', 'the', 'then',
  'this', 'todo', 'tous', 'tout', 'über', 'una', 'une', 'uno', 'unter',
  'upon', 'very', 'von', 'wenn', 'when', 'wird', 'with', 'zum',
]);

/** Stitch/size counts: digit beside a craft unit. */
const COUNT_UNIT_RE =
  /(?:\d+(?:[.,]\d+)?\s*(?:sts?|stitches?|rows?|rnds?|rounds?|cm|mm|in|ins|g|m|yds?|yards?)\b|\b(?:sts?|stitches?|rows?|rnds?|rounds?|cm|mm|in|ins|g|m|yds?|yards?)\s*\d+(?:[.,]\d+)?)/iu;

/** Common knitting abbreviations and k/p+digit forms. */
const KNITTING_ABBREV_RE =
  /\b(?:k2tog|ssk|skp|sk2p|s2kp|cdd|yo|m1(?:[lr]|p[lr])?|pm|sm|co|bo|rep|rnd|tbl|wyif|wyib|kfb|pfb|sl\d*|psso|[kp]\d+)\b/iu;

/** Repeat markers `*...*` or `[...]` used as stitch repeats. */
const REPEAT_MARKER_RE = /\*[^*\n]{1,120}\*|\[[^\]\n]{1,120}\]/;

/** Multi-size list such as 5 (6, 7), 80 (88, 96), or S (M, L). */
const MULTI_SIZE_LIST_RE =
  /(?:\d[\d.,/]*\s*\(\s*\d|\b(?:XXS|XS|S|M|L|XL|XXL|\dXL)\s*\()/iu;

/** Line opens with a size label (Size/Sizes/Talla/…); always technical. */
const SIZE_LABEL_LINE_RE =
  /^(?:sizes?|tallas?|tailles?|gr[oö][sß]e|taglia)\b/iu;

/** Glossary-style definition `M1L = ...` / `X = ...`. */
const DEFINITION_RE = /\b[\p{L}][\p{L}\p{N}./-]{0,16}\s*=\s*\S/u;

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

function readAttribute(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  if (!match) return null;
  return match[1] ?? match[2] ?? '';
}

function upsertAttribute(openingTag: string, name: string, value: string): string {
  if (new RegExp(`\\b${name}\\s*=`, 'i').test(openingTag)) {
    return openingTag.replace(
      new RegExp(`\\b${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'i'),
      `${name}="${value}"`,
    );
  }
  return `${openingTag.slice(0, -1)} ${name}="${value}">`;
}

function stripAttribute(html: string, name: string): string {
  return html.replace(new RegExp(`\\s*\\b${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'gi'), '');
}

function normalizeHeadingLabel(text: string): string {
  return text
    .replace(/[:.…]+$/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * True for PDF/DOCX faux headings: a paragraph whose entire content is one
 * bold/strong run.
 */
export function isEmphasizedParagraphHeading(tagName: string, innerHtml: string): boolean {
  if (tagName !== 'p') return false;
  const trimmed = innerHtml.trim();
  if (!/^<(strong|b)\b[^>]*>[\s\S]*<\/\1\s*>$/i.test(trimmed)) return false;
  const text = decodePlainText(trimmed);
  return text.length > 0 && text.length <= 120;
}

/**
 * Content that must never receive prose fluency rules — counts, abbreviations,
 * repeat markers, multi-size lists, and X = definitions.
 */
export function forcesTechnicalContent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (SIZE_LABEL_LINE_RE.test(trimmed)) return true;
  if (COUNT_UNIT_RE.test(trimmed)) return true;
  if (KNITTING_ABBREV_RE.test(trimmed)) return true;
  if (REPEAT_MARKER_RE.test(trimmed)) return true;
  if (MULTI_SIZE_LIST_RE.test(trimmed)) return true;
  if (DEFINITION_RE.test(trimmed)) return true;
  return false;
}

/**
 * Classify a heading label.
 * - explicit prose heading → 'prose'
 * - recognised technical (incl. bare Notes) → 'technical'
 * - unsure → null (caller treats as technical)
 */
export function classifyHeadingRegister(headingText: string): SegmentRegister | null {
  const label = normalizeHeadingLabel(headingText);
  if (!label) return null;
  // Designer/about notes and intro/description must win over bare "notes"/"pattern".
  if (PROSE_HEADING_RE.test(label)) return 'prose';
  if (TECHNICAL_HEADING_RE.test(label)) return 'technical';
  return null;
}

function parseRegisterNodes(html: string): ClassifiedSegment[] {
  const nodes: Array<Omit<ClassifiedSegment, 'register'>> = [];
  const openFrames: Array<{
    id: string;
    tagName: string;
    openingTag: string;
    contentStart: number;
    openingIndex: number;
    openingEnd: number;
  }> = [];
  let anonymous = 0;
  const blockPattern = new RegExp(`<\\/?(${TOPOLOGY_TAGS})\\b[^>]*>`, 'gi');
  let match: RegExpExecArray | null;

  while ((match = blockPattern.exec(html)) !== null) {
    const tagName = match[1].toLowerCase();
    if (!match[0].startsWith('</')) {
      const id = match[0].match(/\bdata-source-id\s*=\s*["']([^"']+)["']/i)?.[1]
        ?? match[0].match(/\bdata-seg\s*=\s*["']([^"']+)["']/i)?.[1]
        ?? `__anonymous-${++anonymous}`;
      openFrames.push({
        id: id.startsWith('src-') || id.startsWith('__') ? id : `seg-${id}`,
        tagName,
        openingTag: match[0],
        contentStart: blockPattern.lastIndex,
        openingIndex: match.index,
        openingEnd: blockPattern.lastIndex,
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
    const text = decodePlainText(innerHtml);
    const isHeading = /^h[1-4]$/.test(frame.tagName)
      || isEmphasizedParagraphHeading(frame.tagName, innerHtml);
    nodes.push({
      id: frame.id,
      tagName: frame.tagName,
      text,
      isHeading,
      openingIndex: frame.openingIndex,
      openingTag: frame.openingTag,
      openingEnd: frame.openingEnd,
      innerHtml,
    });
  }

  nodes.sort((a, b) => a.openingIndex - b.openingIndex);

  // Technical by default. Prose only when positively marked.
  let current: SegmentRegister = 'technical';
  let seenTitle = false;
  let inOpeningWindow = false;
  const classified: ClassifiedSegment[] = [];

  for (const node of nodes) {
    const contentForcesTech = node.tagName === 'li'
      || node.tagName === 'th'
      || node.tagName === 'td'
      || forcesTechnicalContent(node.text);

    if (node.isHeading) {
      const headingRegister = classifyHeadingRegister(node.text);
      if (!seenTitle) {
        // Title / first heading. Opening-window paragraphs follow only when
        // this is not already a recognised technical section heading
        // (Materials-first patterns must stay technical).
        seenTitle = true;
        inOpeningWindow = headingRegister !== 'technical';
        current = headingRegister === 'prose' ? 'prose' : 'technical';
      } else {
        // Any later heading — recognised or not — ends the opening window.
        inOpeningWindow = false;
        current = headingRegister === 'prose' ? 'prose' : 'technical';
      }

      const register: SegmentRegister = contentForcesTech
        ? 'technical'
        : (headingRegister === 'prose' ? 'prose' : 'technical');
      classified.push({ ...node, register });
      continue;
    }

    let register: SegmentRegister = 'technical';
    if (!contentForcesTech) {
      if (inOpeningWindow && node.tagName === 'p') {
        register = 'prose';
      } else if (current === 'prose') {
        register = 'prose';
      }
    }

    classified.push({ ...node, register });
  }

  return classified;
}

/** Classify every topology block in document order. */
export function classifySegmentRegisters(html: string): ClassifiedSegment[] {
  return parseRegisterNodes(html);
}

/**
 * Stamp data-register="prose"|"technical" on annotated source elements so the
 * translator can apply the prose register rules only where intended.
 */
export function annotateSegmentRegister(annotatedHtml: string): string {
  const classified = classifySegmentRegisters(annotatedHtml)
    .filter((node) => !node.id.startsWith('__anonymous-'))
    .sort((a, b) => b.openingIndex - a.openingIndex);

  let html = annotatedHtml;
  for (const node of classified) {
    const nextOpening = upsertAttribute(node.openingTag, 'data-register', node.register);
    if (nextOpening === node.openingTag) continue;
    html = `${html.slice(0, node.openingIndex)}${nextOpening}${html.slice(node.openingEnd)}`;
  }
  return html;
}

/** Drop data-register cues from delivered HTML (prompt-only annotation). */
export function stripSegmentRegisterAttributes(html: string): string {
  return stripAttribute(html, 'data-register');
}

/**
 * Cheap deterministic check: the same content word (length ≥ 4) appearing
 * twice in one sentence — catches adjective repeats ("encantador … encantador")
 * and noun/verb echoes ("muestra se muestra").
 */
export function detectProseWordEchoes(text: string): string[] {
  const echoes = new Set<string>();
  const sentences = text.split(/(?<=[.!?…])\s+|\n+/u).map((part) => part.trim()).filter(Boolean);
  const parts = sentences.length > 0 ? sentences : [text.trim()].filter(Boolean);

  for (const sentence of parts) {
    const tokens = sentence.match(/\p{L}{4,}/gu) ?? [];
    const counts = new Map<string, number>();
    for (const token of tokens) {
      const normalized = token.toLocaleLowerCase();
      if (FUNCTION_WORDS.has(normalized)) continue;
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
    for (const [token, count] of counts) {
      if (count >= 2) echoes.add(token);
    }
  }

  return [...echoes];
}

function resolveRegister(node: ClassifiedSegment): SegmentRegister {
  const labeled = readAttribute(node.openingTag, 'data-register');
  if (labeled === 'prose' || labeled === 'technical') return labeled;
  return node.register;
}

/**
 * Soft review warnings for word echoes inside prose segments only.
 * Prefer an existing data-register label (set before strip) over re-classifying
 * translated HTML. Never fails the job — callers only append to reviewWarnings.
 */
export function auditProseWordEchoes(html: string): TranslationTopologyWarning[] {
  const warnings: TranslationTopologyWarning[] = [];
  for (const node of classifySegmentRegisters(html)) {
    if (resolveRegister(node) !== 'prose' || !node.text) continue;
    // Headings themselves rarely need this; focus on descriptive body copy.
    if (node.isHeading) continue;
    const echoes = detectProseWordEchoes(node.text);
    if (echoes.length === 0) continue;

    const segAttr = readAttribute(node.openingTag, 'data-seg');
    const sourceId = segAttr
      ? `seg-${segAttr}`
      : (node.id.startsWith('src-') || node.id.startsWith('seg-') ? node.id : undefined);

    const quoted = echoes.map((token) => `"${token}"`).join(', ');
    warnings.push({
      code: 'PROSE_WORD_ECHO',
      ...(sourceId ? { sourceId } : {}),
      message: `Repeated wording (${quoted}) in a descriptive section; review for a more natural phrasing.`,
    });
  }
  return warnings;
}

/** Prompt rules shared by PDF and document translation system instructions. */
export function createProseRegisterRules(sectionNumber: string, language: string): string {
  return `### ${sectionNumber}. PROSE vs TECHNICAL REGISTER:
Pattern text falls into two registers. Default to TECHNICAL. When a source element carries data-register="prose" or data-register="technical", honour that label. When the attribute is absent, apply prose rules only under an explicit intro/description heading (About, Intro, Introduction, Description, Designer's notes, Story, and clear equivalents). If in doubt, treat the segment as technical.

For PROSE segments only:
- Translate the meaning the way a native knitwear designer would write it in ${language}, not word for word.
- Avoid repeating the same adjective or root word in one sentence or nearby sentences (never "encantador … encantador"; never "la muestra se muestra").
- Avoid calques such as Spanish "presenta" for English "features"; vary the verbs naturally for the target language.
- Keep the tone warm but natural. Keep every fact, size, yarn name, and number exactly.
- Locked glossary terms still apply.
- If a stitch count, knitting abbreviation, size list, or repeat marker appears inside a prose segment, follow the TECHNICAL rules for that wording.

For TECHNICAL segments: keep every existing technical, numeric, abbreviation, and instruction-fidelity rule exactly. Do not loosen numbers, sizes, abbreviations, repeat markers, or instruction wording for fluency.`;
}
