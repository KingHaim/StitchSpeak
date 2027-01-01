import { describe, expect, it } from 'vitest';
import {
  annotateSegmentRegister,
  auditProseWordEchoes,
  classifyHeadingRegister,
  classifySegmentRegisters,
  createProseRegisterRules,
  detectProseWordEchoes,
  stripSegmentRegisterAttributes,
} from '../src/services/translationRegister';
import { annotateSourceTopology } from '../src/services/translationTopology';
import {
  createDocumentSystemInstruction,
  createSystemInstruction,
} from '../src/services/gemini';

describe('classifyHeadingRegister', () => {
  it.each([
    ['Description', 'prose'],
    ['Descripción', 'prose'],
    ['About this pattern', 'prose'],
    ['Intro', 'prose'],
    ['Introduction', 'prose'],
    ['Designer notes', 'prose'],
    ['Notes', 'prose'],
    ['Notas del diseñador', 'prose'],
    ['Beschreibung', 'prose'],
    ['Introduzione', 'prose'],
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
  ] as const)('classifies %s as %s', (heading, register) => {
    expect(classifyHeadingRegister(heading)).toBe(register);
  });

  it('returns null for unsure headings so the document classifier can fall back', () => {
    expect(classifyHeadingRegister('Lazos Sweater & Vest')).toBeNull();
    expect(classifyHeadingRegister('Baby & Toddler')).toBeNull();
  });
});

describe('classifySegmentRegisters', () => {
  it('marks opening blurb and description as prose, materials onward as technical', () => {
    const html = annotateSourceTopology(`<div>
      <h1>Lazos Sweater</h1>
      <p>This charming sweater features a delightful colour work pattern.</p>
      <h2>Description</h2>
      <p>A warm everyday knit with soft ease through the body.</p>
      <h2>Materials</h2>
      <p>Yarn A: 4 skeins.</p>
      <h2>Gauge</h2>
      <p>20 sts = 10 cm.</p>
      <h2>Instructions</h2>
      <p>Cast on 80 (88, 96) sts.</p>
    </div>`);

    const byText = new Map(
      classifySegmentRegisters(html).map((segment) => [segment.text, segment.register]),
    );

    expect(byText.get('This charming sweater features a delightful colour work pattern.')).toBe('prose');
    expect(byText.get('Description')).toBe('prose');
    expect(byText.get('A warm everyday knit with soft ease through the body.')).toBe('prose');
    expect(byText.get('Materials')).toBe('technical');
    expect(byText.get('Yarn A: 4 skeins.')).toBe('technical');
    expect(byText.get('Gauge')).toBe('technical');
    expect(byText.get('20 sts = 10 cm.')).toBe('technical');
    expect(byText.get('Cast on 80 (88, 96) sts.')).toBe('technical');
  });

  it('treats designer notes as prose even after technical sections', () => {
    const html = annotateSourceTopology(`<div>
      <h2>Materials</h2>
      <p>3 skeins.</p>
      <h2>Designer notes</h2>
      <p>I designed this for breezy spring walks.</p>
      <h2>Finishing</h2>
      <p>Weave in ends.</p>
    </div>`);

    const classified = classifySegmentRegisters(html);
    expect(classified.find((segment) => segment.text === 'Designer notes')?.register).toBe('prose');
    expect(classified.find((segment) => segment.text === 'I designed this for breezy spring walks.')?.register).toBe('prose');
    expect(classified.find((segment) => segment.text === 'Weave in ends.')?.register).toBe('technical');
  });

  it('falls back to technical for unsure mid-document headings', () => {
    const html = annotateSourceTopology(`<div>
      <h2>Materials</h2>
      <p>2 skeins.</p>
      <h2>Left Front Quirk</h2>
      <p>Work as for right front.</p>
    </div>`);

    expect(
      classifySegmentRegisters(html).find((segment) => segment.text === 'Work as for right front.')?.register,
    ).toBe('technical');
  });

  it('always classifies table cells as technical', () => {
    const html = annotateSourceTopology(
      '<div><h2>Description</h2><p>Soft blurb.</p><table><tr><th>Size</th><td>Newborn</td></tr></table></div>',
    );
    const classified = classifySegmentRegisters(html);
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
      <p>4 skeins.</p>
    </div>`));

    expect(annotated).toMatch(/<h2 data-source-id="src-\d+" data-register="prose">Description<\/h2>/);
    expect(annotated).toMatch(/<p data-source-id="src-\d+" data-register="prose">A soft everyday cardigan\.<\/p>/);
    expect(annotated).toMatch(/<h2 data-source-id="src-\d+" data-register="technical">Materials<\/h2>/);
    expect(annotated).toMatch(/<p data-source-id="src-\d+" data-register="technical">4 skeins\.<\/p>/);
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
    // Technical repeated wording stays quiet.
    expect(warnings.some((warning) => warning.sourceId === 'seg-4')).toBe(false);
  });
});

describe('Gemini prose register prompts', () => {
  it.each([
    ['PDF', createSystemInstruction('Spanish', 'English')],
    ['document', createDocumentSystemInstruction('Spanish', 'English')],
  ])('gives %s translation the prose register rules without loosening technical fidelity', (_kind, prompt) => {
    expect(prompt).toContain('PROSE vs TECHNICAL REGISTER');
    expect(prompt).toContain('native knitwear designer');
    expect(prompt).toContain('encantador … encantador');
    expect(prompt).toContain('la muestra se muestra');
    expect(prompt).toContain('presenta');
    expect(prompt).toContain('Locked glossary terms still apply');
    expect(prompt).toContain('Do not loosen numbers, sizes, abbreviations, repeat markers, or instruction wording for fluency');
    // Existing technical rules remain intact.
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
