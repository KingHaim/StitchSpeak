import { describe, expect, it } from 'vitest';
import {
  annotateSegmentRegister,
  auditProseWordEchoes,
  classifyHeadingRegister,
  classifySegmentRegisters,
  createProseRegisterRules,
  detectProseWordEchoes,
  forcesTechnicalContent,
  isEmphasizedParagraphHeading,
  stripSegmentRegisterAttributes,
} from '../src/services/translationRegister';
import { annotateSourceTopology } from '../src/services/translationTopology';
import {
  createDocumentSystemInstruction,
  createSystemInstruction,
} from '../src/services/gemini';

function registerByText(html: string): Map<string, string> {
  return new Map(
    classifySegmentRegisters(html).map((segment) => [segment.text, segment.register]),
  );
}

describe('classifyHeadingRegister', () => {
  it.each([
    ['Description', 'prose'],
    ['Descripción', 'prose'],
    ['About this pattern', 'prose'],
    ['Intro', 'prose'],
    ['Introduction', 'prose'],
    ['Designer notes', 'prose'],
    ["Designer's notes", 'prose'],
    ['Notas del diseñador', 'prose'],
    ['Beschreibung', 'prose'],
    ['Introduzione', 'prose'],
    ['Story', 'prose'],
    ['Materials', 'technical'],
    ['Materials Needed', 'technical'],
    ['Gauge', 'technical'],
    ['Muestra de tensión', 'technical'],
    ['Sizes', 'technical'],
    ['Abbreviations', 'technical'],
    ['Abreviaturas', 'technical'],
    ['Instructions', 'technical'],
    ['Charts', 'technical'],
    ['Finishing', 'technical'],
    ['Pattern', 'technical'],
    ['Notes', 'technical'],
    ['Note', 'technical'],
    ['Notas', 'technical'],
    ['Hinweise', 'technical'],
    ['Appunti', 'technical'],
    ['Remarques', 'technical'],
  ] as const)('classifies %s as %s', (heading, register) => {
    expect(classifyHeadingRegister(heading)).toBe(register);
  });

  it('returns null for unsure headings so the document classifier treats them as technical', () => {
    expect(classifyHeadingRegister('Lazos Sweater & Vest')).toBeNull();
    expect(classifyHeadingRegister('Baby & Toddler')).toBeNull();
    expect(classifyHeadingRegister('Brim')).toBeNull();
    expect(classifyHeadingRegister('Crown')).toBeNull();
    expect(classifyHeadingRegister('Yarn & Needles')).toBeNull();
    expect(classifyHeadingRegister('Gauge / Tension')).toBeNull();
  });
});

describe('forcesTechnicalContent', () => {
  it('detects counts, abbreviations, repeats, multi-size lists, and definitions', () => {
    expect(forcesTechnicalContent('CO 96 sts.')).toBe(true);
    expect(forcesTechnicalContent('*K2, p2* rep around')).toBe(true);
    expect(forcesTechnicalContent('*K6, k2tog* rep around (84 sts)')).toBe(true);
    expect(forcesTechnicalContent('5 (6, 7) skeins')).toBe(true);
    expect(forcesTechnicalContent('Size: S (M, L)')).toBe(true);
    expect(forcesTechnicalContent('Sizes XS (S, M, L, XL)')).toBe(true);
    expect(forcesTechnicalContent('Talla: S (M, L)')).toBe(true);
    expect(forcesTechnicalContent('Gauge: 22 sts x 30 rows = 10 cm')).toBe(true);
    expect(forcesTechnicalContent('Slip first st wyif. M1L = lift bar, k tbl')).toBe(true);
    expect(forcesTechnicalContent('A warm everyday knit with soft ease.')).toBe(false);
    // Capital M/S inside normal prose must not trip the letter size-list guard.
    expect(forcesTechnicalContent('She chose Soft Merino for the sample.')).toBe(false);
    expect(forcesTechnicalContent('A Modest silhouette with gentle ease.')).toBe(false);
  });
});

describe('isEmphasizedParagraphHeading', () => {
  it('detects <p><strong>…</strong></p> faux headings', () => {
    expect(isEmphasizedParagraphHeading('p', '<strong>Materials</strong>')).toBe(true);
    expect(isEmphasizedParagraphHeading('p', '<b>Gauge / Tension</b>')).toBe(true);
    expect(isEmphasizedParagraphHeading('p', '<strong>Materials</strong> and more text')).toBe(false);
    expect(isEmphasizedParagraphHeading('h2', '<strong>Materials</strong>')).toBe(false);
  });
});

describe('classifySegmentRegisters', () => {
  it('keeps a real intro paragraph and About this pattern as prose', () => {
    const html = annotateSourceTopology(`<div>
      <h1>Lazos Sweater</h1>
      <p>This charming sweater features a delightful colour work pattern.</p>
      <h2>About this pattern</h2>
      <p>A warm everyday knit with soft ease through the body.</p>
      <h2>Materials</h2>
      <p>Yarn A in Coffee.</p>
    </div>`);

    const byText = registerByText(html);
    expect(byText.get('This charming sweater features a delightful colour work pattern.')).toBe('prose');
    expect(byText.get('About this pattern')).toBe('prose');
    expect(byText.get('A warm everyday knit with soft ease through the body.')).toBe('prose');
    expect(byText.get('Materials')).toBe('technical');
    expect(byText.get('Yarn A in Coffee.')).toBe('technical');
  });

  it('does not open a title window when the first heading is Materials', () => {
    const html = annotateSourceTopology(`<div>
      <h2>Materials</h2>
      <p>Any soft DK wool, colour Natural</p>
      <p>3 skeins</p>
    </div>`);

    expect(classifySegmentRegisters(html).every((segment) => segment.register === 'technical')).toBe(true);
    expect(registerByText(html).get('Any soft DK wool, colour Natural')).toBe('technical');
  });

  it('forces letter size lists and Size-labelled lines to technical even in the title window', () => {
    const html = annotateSourceTopology(`<div>
      <h1>River Cardigan</h1>
      <p>Size: S (M, L)</p>
      <p>A breezy layer for cool mornings.</p>
    </div>`);

    const byText = registerByText(html);
    expect(byText.get('Size: S (M, L)')).toBe('technical');
    expect(byText.get('A breezy layer for cool mornings.')).toBe('prose');
  });

  it('marks hat Brim/Crown instruction blocks as technical', () => {
    const html = annotateSourceTopology(`<div>
      <h1>River Hat</h1>
      <h2>Brim</h2>
      <p>CO 96 sts. *K2, p2* rep around.</p>
      <h2>Crown</h2>
      <p>*K6, k2tog* rep around (84 sts).</p>
    </div>`);

    const classified = classifySegmentRegisters(html);
    expect(classified.every((segment) => segment.register === 'technical')).toBe(true);
    expect(registerByText(html).get('CO 96 sts. *K2, p2* rep around.')).toBe('technical');
    expect(registerByText(html).get('*K6, k2tog* rep around (84 sts).')).toBe('technical');
  });

  it('treats strong-paragraph Materials headings and gauge copy as technical', () => {
    const html = annotateSourceTopology(`<div>
      <h1>Cardigan</h1>
      <p><strong>Materials</strong></p>
      <p>5 (6, 7) skeins</p>
      <p>Gauge: 22 sts x 30 rows = 10 cm</p>
    </div>`);

    const classified = classifySegmentRegisters(html);
    expect(classified.find((segment) => segment.text === 'Materials')?.isHeading).toBe(true);
    expect(classified.every((segment) => segment.register === 'technical')).toBe(true);
  });

  it('treats compound Yarn & Needles and Gauge / Tension headings as technical', () => {
    const html = annotateSourceTopology(`<div>
      <h1>Pullover</h1>
      <h2>Yarn & Needles</h2>
      <p>Choose a soft DK yarn.</p>
      <h2>Gauge / Tension</h2>
      <p>Work a blocked swatch before starting.</p>
    </div>`);

    expect(classifySegmentRegisters(html).every((segment) => segment.register === 'technical')).toBe(true);
  });

  it('treats bare Notes with abbreviations as technical', () => {
    const html = annotateSourceTopology(`<div>
      <h1>Mittens</h1>
      <h2>Notes</h2>
      <p>Slip first st of every row wyif. M1L = lift bar, k tbl.</p>
    </div>`);

    const byText = registerByText(html);
    expect(byText.get('Notes')).toBe('technical');
    expect(byText.get('Slip first st of every row wyif. M1L = lift bar, k tbl.')).toBe('technical');
  });

  it('treats designer notes as prose even after technical sections', () => {
    const html = annotateSourceTopology(`<div>
      <h2>Materials</h2>
      <p>Three skeins of soft wool.</p>
      <h2>Designer notes</h2>
      <p>I designed this for breezy spring walks.</p>
      <h2>Finishing</h2>
      <p>Weave in ends neatly.</p>
    </div>`);

    const classified = classifySegmentRegisters(html);
    expect(classified.find((segment) => segment.text === 'Designer notes')?.register).toBe('prose');
    expect(classified.find((segment) => segment.text === 'I designed this for breezy spring walks.')?.register).toBe('prose');
    expect(classified.find((segment) => segment.text === 'Weave in ends neatly.')?.register).toBe('technical');
  });

  it('ends the opening window at any later heading, including unknown ones', () => {
    const html = annotateSourceTopology(`<div>
      <h1>Soft Cardigan</h1>
      <p>A breezy layer for cool mornings.</p>
      <h2>Left Front Quirk</h2>
      <p>Work as for right front with mirrored shaping.</p>
    </div>`);

    const byText = registerByText(html);
    expect(byText.get('A breezy layer for cool mornings.')).toBe('prose');
    expect(byText.get('Left Front Quirk')).toBe('technical');
    expect(byText.get('Work as for right front with mirrored shaping.')).toBe('technical');
  });

  it('always classifies list items and table cells as technical', () => {
    const html = annotateSourceTopology(`<div>
      <h2>About this pattern</h2>
      <p>Soft blurb about the design.</p>
      <ul><li>Cast on tips from the designer.</li></ul>
      <table><tr><th>Size</th><td>Newborn</td></tr></table>
    </div>`);
    const classified = classifySegmentRegisters(html);
    expect(classified.find((segment) => segment.text === 'Soft blurb about the design.')?.register).toBe('prose');
    expect(classified.find((segment) => segment.text === 'Cast on tips from the designer.')?.register).toBe('technical');
    expect(classified.find((segment) => segment.text === 'Size')?.register).toBe('technical');
    expect(classified.find((segment) => segment.text === 'Newborn')?.register).toBe('technical');
  });
});

describe('annotateSegmentRegister', () => {
  it('stamps data-register on annotated source blocks', () => {
    const annotated = annotateSegmentRegister(annotateSourceTopology(`<div>
      <h2>Description</h2>
      <p>A soft everyday cardigan.</p>
      <h2>Materials</h2>
      <p>Four skeins of merino.</p>
    </div>`));

    expect(annotated).toMatch(/<h2 data-source-id="src-\d+" data-register="prose">Description<\/h2>/);
    expect(annotated).toMatch(/<p data-source-id="src-\d+" data-register="prose">A soft everyday cardigan\.<\/p>/);
    expect(annotated).toMatch(/<h2 data-source-id="src-\d+" data-register="technical">Materials<\/h2>/);
    expect(annotated).toMatch(/<p data-source-id="src-\d+" data-register="technical">Four skeins of merino\.<\/p>/);
  });

  it('strips data-register from delivered HTML', () => {
    const html = '<p data-seg="1" data-register="prose">Hola</p>';
    expect(stripSegmentRegisterAttributes(html)).toBe('<p data-seg="1">Hola</p>');
  });
});

describe('detectProseWordEchoes', () => {
  it('flags the Spanish adjective repeat from the owner example', () => {
    expect(
      detectProseWordEchoes(
        'Este encantador jersey presenta un patrón de jacquard encantador.',
      ),
    ).toContain('encantador');
  });

  it('flags the Spanish gauge word-echo from the owner example', () => {
    expect(detectProseWordEchoes('La muestra se muestra a continuación.')).toContain('muestra');
  });

  it('does not flag natural single-use wording', () => {
    expect(
      detectProseWordEchoes('Este jersey encantador luce un precioso diseño de jacquard.'),
    ).toEqual([]);
  });
});

describe('auditProseWordEchoes', () => {
  it('warns only inside prose segments and never fails the payload shape', () => {
    const html = `<div>
      <h2 data-seg="1">Description</h2>
      <p data-seg="2" data-o="This charming sweater features a delightful colour work pattern.">Este encantador jersey presenta un patrón de jacquard encantador.</p>
      <h2 data-seg="3">Materials</h2>
      <p data-seg="4" data-o="Repeat the chart. Repeat the chart.">Repite el gráfico. Repite el gráfico.</p>
      <h2 data-seg="5">Description</h2>
      <p data-seg="6" data-o="The gauge swatch is shown below.">La muestra se muestra a continuación.</p>
    </div>`;

    const warnings = auditProseWordEchoes(html);
    expect(warnings.every((warning) => warning.code === 'PROSE_WORD_ECHO')).toBe(true);
    expect(warnings.map((warning) => warning.sourceId).sort()).toEqual(['seg-2', 'seg-6']);
    expect(warnings.some((warning) => /encantador/.test(warning.message))).toBe(true);
    expect(warnings.some((warning) => /muestra/.test(warning.message))).toBe(true);
    expect(warnings.some((warning) => warning.sourceId === 'seg-4')).toBe(false);
  });

  it('prefers an existing data-register label over re-classifying translated HTML', () => {
    const html = `<div>
      <h2 data-seg="1" data-register="technical">Descripción</h2>
      <p data-seg="2" data-register="technical">Este encantador jersey presenta un patrón de jacquard encantador.</p>
      <h2 data-seg="3" data-register="prose">Notas del diseñador</h2>
      <p data-seg="4" data-register="prose">La muestra se muestra con orgullo.</p>
    </div>`;

    const warnings = auditProseWordEchoes(html);
    expect(warnings.map((warning) => warning.sourceId)).toEqual(['seg-4']);
    expect(warnings.some((warning) => warning.sourceId === 'seg-2')).toBe(false);
  });
});

describe('Gemini prose register prompts', () => {
  it.each([
    ['PDF', createSystemInstruction('Spanish', 'English')],
    ['document', createDocumentSystemInstruction('Spanish', 'English')],
  ])('gives %s translation the prose register rules without loosening technical fidelity', (_kind, prompt) => {
    expect(prompt).toContain('PROSE vs TECHNICAL REGISTER');
    expect(prompt).toContain('Default to TECHNICAL');
    expect(prompt).toContain('native knitwear designer');
    expect(prompt).toContain('encantador … encantador');
    expect(prompt).toContain('la muestra se muestra');
    expect(prompt).toContain('presenta');
    expect(prompt).toContain('Locked glossary terms still apply');
    expect(prompt).toContain('If a stitch count, knitting abbreviation, size list, or repeat marker appears inside a prose segment, follow the TECHNICAL rules');
    expect(prompt).toContain('Do not loosen numbers, sizes, abbreviations, repeat markers, or instruction wording for fluency');
    expect(prompt).not.toContain('opening paragraphs before the first technical heading');
    expect(prompt).toContain('SIZE FORMAT PRESERVATION');
    expect(prompt).toMatch(/teje 2 puntos juntos del derecho/);
  });

  it('keeps prose rules out of the technical-only size preservation helper text', () => {
    const proseOnly = createProseRegisterRules('9', 'Spanish');
    expect(proseOnly).toContain('For PROSE segments only');
    expect(proseOnly).toContain('For TECHNICAL segments');
    expect(proseOnly).not.toContain('SIZE FORMAT PRESERVATION');
  });
});
