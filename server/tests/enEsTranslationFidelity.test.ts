import { describe, expect, it } from 'vitest';
import {
  createDocumentSystemInstruction,
  createSystemInstruction,
  finalizeTranslatedHtml,
  runOmittedSegmentRetry,
} from '../src/services/gemini';
import {
  findUntranslatedAlignedElements,
  repairNumericSizeRunStitchTerms,
} from '../src/services/translationGlossary';
import {
  isLegalOrPolicyArtifactText,
  removePdfPageArtifacts,
} from '../src/services/pdfPageArtifacts';
import {
  restoreRepeatMarkersInHtml,
  sanitizeMarkdownArtifactsInHtml,
} from '../src/services/translationSanitizers';
import {
  annotateSourceTopology,
  auditTranslatedTopology,
  isChartTitleOrPolicyBlock,
  projectTranslationOntoSource,
  translatedContainsSourceText,
} from '../src/services/translationTopology';

/**
 * Synthetic EN→ES fixtures for three CRITICAL translation-fidelity bugs.
 * Invented pattern fragments only — not taken from any designer PDF.
 */

describe('EN→ES fidelity — dropped Chart A headings and policy/copyright', () => {
  const SYNTHETIC_SOURCE = `<div>
  <h2>Cedar Ridge Pullover</h2>
  <h3>Chart A</h3>
  <p>[IMG_1]</p>
  <h3>Chart A</h3>
  <p>[IMG_2]</p>
  <h3>Chart A</h3>
  <p>[IMG_3]</p>
  <h3>Chart A</h3>
  <p>[IMG_4]</p>
  <h3>Chart A</h3>
  <p>[IMG_5]</p>
  <h3>Chart A</h3>
  <p>[IMG_6]</p>
  <p>Work Chart A as follows for every size.</p>
  <p>Copyright © 2024 Cedar Ridge Designs. All rights reserved. Unauthorized reproduction is prohibited. See the policy at the end of this pattern for licensing terms.</p>
</div>`;

  it('falls back to translated HTML on a low hit-rate and retries only chart titles and policy', () => {
    const source = annotateSourceTopology(SYNTHETIC_SOURCE);
    // Model rebuilds almost nothing with matching ids — keep the Spanish
    // translation instead of shipping an English source skeleton.
    const fakeModel = `<div>
      <h2 data-source-id="src-1" data-o="Cedar Ridge Pullover">Jersey Cedar Ridge</h2>
      <p data-source-id="src-14" data-o="Work Chart A as follows for every size.">Trabaja el Gráfico A como se indica para cada talla.</p>
    </div>`;

    const projected = projectTranslationOntoSource(source, fakeModel);
    expect(projected.html).toContain('Jersey Cedar Ridge');
    expect(projected.html).toContain('Trabaja el Gráfico A como se indica para cada talla.');
    const visible = projected.html.replace(/<[^>]+>/g, ' ');
    expect(visible).not.toContain('Cedar Ridge Pullover');
    expect(visible).not.toContain('Work Chart A as follows for every size.');

    const chartHeadingIds = [...source.matchAll(/<h3 data-source-id="(src-\d+)">Chart A<\/h3>/g)]
      .map((match) => match[1]);
    expect(chartHeadingIds).toHaveLength(6);
    for (const id of chartHeadingIds) {
      expect(projected.omittedIds).toContain(id);
    }
    expect(projected.omittedIds).toContain(
      [...source.matchAll(/data-source-id="(src-\d+)"[^>]*>Copyright/g)][0]?.[1]
        ?? [...source.matchAll(/<p data-source-id="(src-\d+)">Copyright/g)][0]?.[1],
    );
  });

  it('keeps a mostly translated document when the model drops every data-source-id', async () => {
    const source = annotateSourceTopology(`<div>
      <h2>Cedar Ridge Pullover</h2>
      <p>Cast on 20 stitches and work in stockinette.</p>
      <h3>Chart A</h3>
      <p>Work Chart A as follows for every size.</p>
      <p>Copyright © 2024 Cedar Ridge Designs. All rights reserved.</p>
    </div>`);
    const fakeModel = `<div>
      <h2>Jersey Cedar Ridge</h2>
      <p>Monta 20 puntos y trabaja en punto jersey.</p>
      <p>Trabaja el Gráfico A como se indica para cada talla.</p>
    </div>`;

    const projected = projectTranslationOntoSource(source, fakeModel);
    expect(projected.contentFallback).toBe(true);
    expect(projected.html).toContain('Jersey Cedar Ridge');
    expect(projected.html).toContain('Monta 20 puntos y trabaja en punto jersey.');
    expect(projected.html).not.toContain('Cast on 20 stitches and work in stockinette.');
    expect(projected.html).not.toContain('Cedar Ridge Pullover');
    expect(projected.omittedIds.some((id) => /Chart A/i.test(
      source.match(new RegExp(`data-source-id="${id}"[^>]*>([^<]*)`))?.[1] ?? '',
    ))).toBe(true);

    const result = await runOmittedSegmentRetry({
      html: projected.html,
      annotatedSourceHtml: source,
      omittedIds: projected.omittedIds,
      remainingMs: 60_000,
      language: 'Spanish',
      contentFallback: projected.contentFallback === true,
      missingSegmentRetry: async (segments) => new Map(segments.map((segment) => {
        if (/Chart A/i.test(segment.sourceText)) return [segment.id, 'Gráfico A'];
        if (/Copyright/i.test(segment.sourceText)) {
          return [segment.id, '© 2024 Cedar Ridge Designs. Todos los derechos reservados.'];
        }
        if (/Cedar Ridge Pullover/i.test(segment.sourceText)) return [segment.id, 'Jersey Cedar Ridge'];
        return [segment.id, segment.sourceText];
      })),
    });

    expect(result.html).toContain('Jersey Cedar Ridge');
    expect(result.html).toContain('Monta 20 puntos y trabaja en punto jersey.');
    expect(result.html).toContain('Gráfico A');
    expect(result.html).toMatch(/Todos los derechos reservados/);
    const visible = result.html.replace(/<[^>]+>/g, ' ');
    expect(visible).not.toMatch(/Cast on 20 stitches/);
    expect(visible).not.toMatch(/All rights reserved/);
  });

  it('does not treat instructional Work Chart A prose as a chart title', () => {
    expect(isChartTitleOrPolicyBlock('h3', 'Chart A')).toBe(true);
    expect(isChartTitleOrPolicyBlock('p', 'Chart A')).toBe(true);
    expect(isChartTitleOrPolicyBlock('p', 'Work Chart A as follows for every size.')).toBe(false);
    expect(isChartTitleOrPolicyBlock('p', 'Copyright © 2024 Cedar Ridge Designs. All rights reserved.')).toBe(true);
  });

  it('keeps a complete id-stripped Spanish translation without duplicating headings or English leftovers', async () => {
    const source = annotateSourceTopology(`<div>
      <h2>Cedar Ridge Pullover</h2>
      <p>Cast on 20 stitches and work in stockinette.</p>
      <h3>Sizes</h3>
      <p>S (M) L (XL)</p>
      <h3>Chart A</h3>
      <p>Work Chart A as follows for every size.</p>
      <p>Copyright © 2024 Cedar Ridge Designs. All rights reserved.</p>
    </div>`);
    const fakeModel = `<div>
      <h2>Jersey Cedar Ridge</h2>
      <p>Monta 20 puntos y trabaja en punto jersey.</p>
      <h3>Tallas</h3>
      <p>S (M) L (XL)</p>
      <h3>Gráfico A</h3>
      <p>Trabaja el Gráfico A como se indica para cada talla.</p>
      <p>© 2024 Cedar Ridge Designs. Todos los derechos reservados.</p>
    </div>`;

    const projected = projectTranslationOntoSource(source, fakeModel);
    expect(projected.contentFallback).toBe(true);
    expect(projected.omittedIds).toEqual([]);

    const assertExactSpanishOnce = (html: string) => {
      const visible = html.replace(/<[^>]+>/g, ' ');
      expect(html.match(/<h2[^>]*>Jersey Cedar Ridge<\/h2>/g)?.length ?? 0).toBe(1);
      expect(html.match(/<h3[^>]*>Tallas<\/h3>/g)?.length ?? 0).toBe(1);
      expect(html.match(/<h3[^>]*>Gráfico A<\/h3>/g)?.length ?? 0).toBe(1);
      expect(html.match(/Todos los derechos reservados/g)?.length ?? 0).toBe(1);
      expect(html.match(/Jersey Cedar Ridge/g)?.length ?? 0).toBe(1);
      expect(visible).not.toMatch(/Cedar Ridge Pullover/);
      expect(visible).not.toMatch(/\bSizes\b/);
      expect(visible).not.toMatch(/\bChart A\b/);
      expect(visible).not.toMatch(/Work Chart A as follows/);
      expect(visible).not.toMatch(/All rights reserved/);
      expect(visible).not.toMatch(/Cast on 20 stitches/);
      const order = [
        visible.indexOf('Jersey Cedar Ridge'),
        visible.indexOf('Tallas'),
        visible.indexOf('Gráfico A'),
        visible.indexOf('Todos los derechos reservados'),
      ];
      expect(order.every((index) => index >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    };

    assertExactSpanishOnce(projected.html);

    const result = await runOmittedSegmentRetry({
      html: projected.html,
      annotatedSourceHtml: source,
      omittedIds: projected.omittedIds,
      remainingMs: 60_000,
      language: 'Spanish',
      contentFallback: true,
      missingSegmentRetry: async () => {
        throw new Error('retry must not run when nothing is missing');
      },
    });
    assertExactSpanishOnce(result.html);
    expect(result.warnings).toEqual([]);
  });

  it('warns only when content-fallback retry throws for an already-complete Spanish translation', async () => {
    const source = annotateSourceTopology(`<div>
      <h2>Cedar Ridge Pullover</h2>
      <p>Cast on 20 stitches and work in stockinette.</p>
      <h3>Sizes</h3>
      <p>S (M) L (XL)</p>
      <h3>Chart A</h3>
      <p>Work Chart A as follows for every size.</p>
      <p>Copyright © 2024 Cedar Ridge Designs. All rights reserved.</p>
    </div>`);
    const fakeModel = `<div>
      <h2>Jersey Cedar Ridge</h2>
      <p>Monta 20 puntos y trabaja en punto jersey.</p>
      <h3>Tallas</h3>
      <p>S (M) L (XL)</p>
      <h3>Gráfico A</h3>
      <p>Trabaja el Gráfico A como se indica para cada talla.</p>
      <p>© 2024 Cedar Ridge Designs. Todos los derechos reservados.</p>
    </div>`;
    const projected = projectTranslationOntoSource(source, fakeModel);
    expect(projected.contentFallback).toBe(true);

    // Even if a caller wrongly passes every source id, leftovers must not insert
    // English copies of content that is already present in Spanish.
    const allIds = [...source.matchAll(/data-source-id="(src-\d+)"/g)].map((match) => match[1]);
    const result = await runOmittedSegmentRetry({
      html: projected.html,
      annotatedSourceHtml: source,
      omittedIds: allIds,
      remainingMs: 60_000,
      language: 'Spanish',
      contentFallback: true,
      missingSegmentRetry: async () => {
        throw new Error('simulated omitted-segment retry failure');
      },
    });

    const visible = result.html.replace(/<[^>]+>/g, ' ');
    expect(result.html.match(/<h2[^>]*>Jersey Cedar Ridge<\/h2>/g)?.length ?? 0).toBe(1);
    expect(result.html.match(/<h3[^>]*>Tallas<\/h3>/g)?.length ?? 0).toBe(1);
    expect(result.html.match(/<h3[^>]*>Gráfico A<\/h3>/g)?.length ?? 0).toBe(1);
    expect(result.html.match(/Todos los derechos reservados/g)?.length ?? 0).toBe(1);
    expect(result.html.match(/Jersey Cedar Ridge/g)?.length ?? 0).toBe(1);
    expect(visible).not.toMatch(/Cedar Ridge Pullover/);
    expect(visible).not.toMatch(/\bSizes\b/);
    expect(visible).not.toMatch(/\bChart A\b/);
    expect(visible).not.toMatch(/Work Chart A as follows/);
    expect(visible).not.toMatch(/All rights reserved/);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  const PARTIAL_SOURCE = `<div>
      <h2>Cedar Ridge Pullover</h2>
      <p>Cast on 20 stitches and work in stockinette.</p>
      <h3>Sizes</h3>
      <p>S (M) L (XL)</p>
      <h3>Chart A</h3>
      <p>Work Chart A as follows for every size.</p>
      <p>Copyright © 2024 Cedar Ridge Designs. All rights reserved.</p>
    </div>`;

  const assertNoEnglishLeftovers = (html: string) => {
    const visible = html.replace(/<[^>]+>/g, ' ');
    expect(visible).not.toMatch(/Cedar Ridge Pullover/);
    expect(visible).not.toMatch(/\bSizes\b/);
    expect(visible).not.toMatch(/\bChart A\b/);
    expect(visible).not.toMatch(/Work Chart A as follows/);
    expect(visible).not.toMatch(/All rights reserved/);
    expect(visible).not.toMatch(/Cast on 20 stitches/);
  };

  it('partial drop of Chart A + copyright retries only those blocks and restores Gráfico A once', async () => {
    const source = annotateSourceTopology(PARTIAL_SOURCE);
    const fakeModel = `<div>
      <h2>Jersey Cedar Ridge</h2>
      <p>Monta 20 puntos y trabaja en punto jersey.</p>
      <h3>Tallas</h3>
      <p>S (M) L (XL)</p>
      <p>Trabaja el Gráfico A como se indica para cada talla.</p>
    </div>`;

    const projected = projectTranslationOntoSource(source, fakeModel);
    expect(projected.contentFallback).toBe(true);
    const omittedTexts = projected.omittedIds.map((id) => (
      source.match(new RegExp(`data-source-id="${id}"[^>]*>([^<]*)`))?.[1] ?? ''
    ));
    expect(omittedTexts.some((text) => /^Chart A$/i.test(text))).toBe(true);
    expect(omittedTexts.some((text) => /Copyright/i.test(text))).toBe(true);
    expect(omittedTexts.some((text) => /Cedar Ridge Pullover/i.test(text))).toBe(false);
    expect(omittedTexts.some((text) => /^Sizes$/i.test(text))).toBe(false);
    expect(omittedTexts.some((text) => /Work Chart A/i.test(text))).toBe(false);

    const result = await runOmittedSegmentRetry({
      html: projected.html,
      annotatedSourceHtml: source,
      omittedIds: projected.omittedIds,
      remainingMs: 60_000,
      language: 'Spanish',
      contentFallback: true,
      missingSegmentRetry: async (segments) => new Map(segments.map((segment) => {
        if (/^Chart A$/i.test(segment.sourceText)) return [segment.id, 'Gráfico A'];
        if (/Copyright/i.test(segment.sourceText)) {
          return [segment.id, '© 2024 Cedar Ridge Designs. Todos los derechos reservados.'];
        }
        return [segment.id, segment.sourceText];
      })),
    });

    expect(result.html.match(/Jersey Cedar Ridge/g)?.length ?? 0).toBe(1);
    expect(result.html.match(/Tallas/g)?.length ?? 0).toBe(1);
    expect(result.html.match(/<h3[^>]*>Gráfico A<\/h3>/g)?.length ?? 0).toBe(1);
    expect(result.html.match(/Todos los derechos reservados/g)?.length ?? 0).toBe(1);
    const chartHeadingAt = result.html.search(/<h3[^>]*>Gráfico A<\/h3>/);
    const order = [
      result.html.indexOf('Jersey Cedar Ridge'),
      result.html.indexOf('Tallas'),
      chartHeadingAt,
      result.html.indexOf('Trabaja el Gráfico A'),
      result.html.indexOf('Todos los derechos reservados'),
    ];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    assertNoEnglishLeftovers(result.html);
    expect(result.warnings).toEqual([]);
  });

  it('partial drop with a throwing retry never inserts English duplicates', async () => {
    const source = annotateSourceTopology(PARTIAL_SOURCE);
    const fakeModel = `<div>
      <h2>Jersey Cedar Ridge</h2>
      <p>Monta 20 puntos y trabaja en punto jersey.</p>
      <h3>Tallas</h3>
      <p>S (M) L (XL)</p>
      <p>Trabaja el Gráfico A como se indica para cada talla.</p>
    </div>`;
    const projected = projectTranslationOntoSource(source, fakeModel);
    const result = await runOmittedSegmentRetry({
      html: projected.html,
      annotatedSourceHtml: source,
      omittedIds: projected.omittedIds,
      remainingMs: 60_000,
      language: 'Spanish',
      contentFallback: true,
      missingSegmentRetry: async () => {
        throw new Error('simulated omitted-segment retry failure');
      },
    });

    expect(result.html.match(/Jersey Cedar Ridge/g)?.length ?? 0).toBe(1);
    expect(result.html.match(/Tallas/g)?.length ?? 0).toBe(1);
    expect(result.html.match(/<h2[^>]*>/g)?.length ?? 0).toBe(1);
    expect(result.html.match(/<h3[^>]*>/g)?.length ?? 0).toBe(1);
    assertNoEnglishLeftovers(result.html);
    expect(result.warnings.some((warning) => (
      warning.code === 'UNTRANSLATED_ELEMENT' && /Chart A/.test(warning.message)
    ))).toBe(true);
  });

  it('treats p>strong title lines as headings and does not duplicate them when Chart A is missing', async () => {
    const source = annotateSourceTopology(PARTIAL_SOURCE);
    const fakeModel = `<div>
      <p><strong>Jersey Cedar Ridge</strong></p>
      <p>Monta 20 puntos y trabaja en punto jersey.</p>
      <p><strong>Tallas</strong></p>
      <p>S (M) L (XL)</p>
      <p>Trabaja el Gráfico A como se indica para cada talla.</p>
      <p>© 2024 Cedar Ridge Designs. Todos los derechos reservados.</p>
    </div>`;

    const projected = projectTranslationOntoSource(source, fakeModel);
    expect(projected.contentFallback).toBe(true);
    const omittedTexts = projected.omittedIds.map((id) => (
      source.match(new RegExp(`data-source-id="${id}"[^>]*>([^<]*)`))?.[1] ?? ''
    ));
    expect(omittedTexts.some((text) => /^Chart A$/i.test(text))).toBe(true);
    expect(omittedTexts.some((text) => /Cedar Ridge Pullover/i.test(text))).toBe(false);
    expect(omittedTexts.some((text) => /^Sizes$/i.test(text))).toBe(false);
    expect(omittedTexts.some((text) => /Copyright/i.test(text))).toBe(false);

    const ok = await runOmittedSegmentRetry({
      html: projected.html,
      annotatedSourceHtml: source,
      omittedIds: projected.omittedIds,
      remainingMs: 60_000,
      language: 'Spanish',
      contentFallback: true,
      missingSegmentRetry: async (segments) => new Map(segments.map((segment) => {
        if (/^Chart A$/i.test(segment.sourceText)) return [segment.id, 'Gráfico A'];
        return [segment.id, segment.sourceText];
      })),
    });
    expect(ok.html.match(/Jersey Cedar Ridge/g)?.length ?? 0).toBe(1);
    expect(ok.html.match(/Tallas/g)?.length ?? 0).toBe(1);
    expect(ok.html.match(/Gráfico A/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(ok.html.match(/<h3[^>]*>Gráfico A<\/h3>/g)?.length ?? 0).toBe(1);
    const okVisible = ok.html.replace(/<[^>]+>/g, ' ');
    const okOrder = [
      okVisible.indexOf('Jersey Cedar Ridge'),
      okVisible.indexOf('Tallas'),
      okVisible.indexOf('Gráfico A'),
    ];
    expect(okOrder.every((index) => index >= 0)).toBe(true);
    expect([...okOrder].sort((a, b) => a - b)).toEqual(okOrder);
    assertNoEnglishLeftovers(ok.html);

    const failed = await runOmittedSegmentRetry({
      html: projected.html,
      annotatedSourceHtml: source,
      omittedIds: projected.omittedIds,
      remainingMs: 60_000,
      language: 'Spanish',
      contentFallback: true,
      missingSegmentRetry: async () => {
        throw new Error('simulated omitted-segment retry failure');
      },
    });
    expect(failed.html.match(/Jersey Cedar Ridge/g)?.length ?? 0).toBe(1);
    expect(failed.html.match(/Tallas/g)?.length ?? 0).toBe(1);
    assertNoEnglishLeftovers(failed.html);
    expect(failed.warnings.some((warning) => (
      warning.code === 'UNTRANSLATED_ELEMENT' && /Chart A/.test(warning.message)
    ))).toBe(true);
  });

  it('does not treat a short Chart A heading as present merely because another block mentions it', () => {
    expect(translatedContainsSourceText(
      { innerHtml: 'Chart A' },
      [{ innerHtml: 'Trabaja el Gráfico A. Work Chart A as follows.' }],
    )).toBe(false);

    const source = annotateSourceTopology('<div><h3>Chart A</h3><p>Work Chart A as follows.</p></div>');
    const translated = '<div><p data-source-id="src-2">Trabaja el Gráfico A como se indica.</p></div>';
    const warnings = auditTranslatedTopology(source, translated);
    expect(warnings.some((warning) => warning.code === 'MISSING_ELEMENT' && warning.sourceId === 'src-1')).toBe(true);
  });

  it('does not strip copyright/policy text as a PDF page artifact', () => {
    const policy = 'Copyright © 2024 Cedar Ridge Designs. All rights reserved. Unauthorized reproduction is prohibited.';
    expect(isLegalOrPolicyArtifactText(policy)).toBe(true);

    const cleaned = removePdfPageArtifacts(
      `<div>
        <p data-o="Cast on 20 sts.">Monta 20 pts.</p>
        <p data-o="${policy}">${policy}</p>
        <p data-o="#CedarRidge">#CedarRidge</p>
      </div>`,
      { phrases: [policy, '#CedarRidge'] },
    );
    expect(cleaned).toContain('All rights reserved');
    expect(cleaned).not.toContain('#CedarRidge');
  });

  it('prompts document and PDF translation to keep chart titles and policy text', () => {
    const documentPrompt = createDocumentSystemInstruction('Spanish', 'English');
    const pdfPrompt = createSystemInstruction('Spanish', 'English');
    for (const prompt of [documentPrompt, pdfPrompt]) {
      expect(prompt).toMatch(/CONTENT FIDELITY/i);
      expect(prompt).toMatch(/Chart A/);
      expect(prompt).toMatch(/copyright|policy|legal/i);
      expect(prompt).toMatch(/knitting-repeat markers are not Markdown/i);
      expect(prompt).toMatch(/K \(12\) 6 \(7\) 8 sts/);
    }
  });

  it('retries omitted chart headings and warns UNTRANSLATED_ELEMENT when the retry is skipped', async () => {
    const source = annotateSourceTopology(SYNTHETIC_SOURCE);
    const projected = projectTranslationOntoSource(
      source,
      '<div><h2 data-source-id="src-1">Jersey Cedar Ridge</h2></div>',
    );
    expect(projected.omittedIds.some((id) => /Chart A/i.test(
      source.match(new RegExp(`data-source-id="${id}"[^>]*>([^<]*)`))?.[1] ?? '',
    ))).toBe(true);
    const result = await runOmittedSegmentRetry({
      html: projected.html,
      annotatedSourceHtml: source,
      omittedIds: projected.omittedIds,
      remainingMs: 1,
      language: 'Spanish',
      contentFallback: projected.contentFallback === true,
    });
    // Content-fallback never inserts English leftovers — warn only.
    const visible = result.html.replace(/<[^>]+>/g, ' ');
    expect(visible).not.toMatch(/\bChart A\b/);
    expect(visible).not.toMatch(/All rights reserved/);
    expect(result.warnings.some((warning) => (
      warning.code === 'UNTRANSLATED_ELEMENT' && /Chart A/.test(warning.message)
    ))).toBe(true);
    expect(result.warnings.some((warning) => (
      warning.code === 'UNTRANSLATED_ELEMENT' && /All rights reserved/.test(warning.message)
    ))).toBe(true);
  });
});

describe('EN→ES fidelity — lost repeat markers (*3D, 1R*)', () => {
  it('does not turn *3D, 1R* or *K2, p2* into emphasis', () => {
    expect(sanitizeMarkdownArtifactsInHtml('<p data-o="*3D, 1R*">*3D, 1R*</p>'))
      .toBe('<p data-o="*3D, 1R*">*3D, 1R*</p>');
    expect(sanitizeMarkdownArtifactsInHtml('<p data-o="*K2, p2*">*K2, p2*</p>'))
      .toBe('<p data-o="*K2, p2*">*K2, p2*</p>');
  });

  it('keeps single knitting increase tokens like *M1L* instead of emphasis', () => {
    expect(sanitizeMarkdownArtifactsInHtml('<p>*M1L*</p>')).toBe('<p>*M1L*</p>');
    expect(sanitizeMarkdownArtifactsInHtml('<p>*m1r*</p>')).toBe('<p>*m1r*</p>');
    expect(sanitizeMarkdownArtifactsInHtml('<p>*KFB*</p>')).toBe('<p>*KFB*</p>');
    expect(sanitizeMarkdownArtifactsInHtml('<p>*muy importante*</p>'))
      .toBe('<p><em>muy importante</em></p>');
  });

  it('still cleans ordinary emphasis such as *muy importante*', () => {
    expect(sanitizeMarkdownArtifactsInHtml('<p>*muy importante*</p>'))
      .toBe('<p><em>muy importante</em></p>');
    expect(sanitizeMarkdownArtifactsInHtml('<p>*read carefully*</p>'))
      .toBe('<p><em>read carefully</em></p>');
  });

  it('restores a dropped marker once when the line is split by <strong>', () => {
    const html = '<p data-seg="1" data-o="*3D, 1R*"><strong>3D</strong>, 1R</p>';
    const restored = restoreRepeatMarkersInHtml(html);
    const restoredVisible = restored.html.replace(/<[^>]+>/g, '');
    expect(restoredVisible).toContain('*3D, 1R*');
    expect(restoredVisible.match(/\*/g)?.length).toBe(2);
  });

  it('restores dropped asterisks from data-o and keeps them through finalize', () => {
    const dropped = '<p data-seg="1" data-o="*3D, 1R*">3D, 1R</p>';
    const restored = restoreRepeatMarkersInHtml(dropped);
    expect(restored.html).toContain('*3D, 1R*');

    const finalized = finalizeTranslatedHtml(dropped, 'Spanish');
    expect(finalized.html).toContain('*3D, 1R*');
    expect(finalized.html).not.toMatch(/<em>3D, 1R<\/em>/);
  });
});

describe('EN→ES fidelity — untranslated size-run instructions', () => {
  const SIZE_RUN = 'K (12) 6 (7) 8 sts';

  it('localizes stitch letters on a numeric-heavy size-run line', () => {
    const html = `<p data-seg="1" data-o="${SIZE_RUN}">${SIZE_RUN}</p>`;
    const repaired = repairNumericSizeRunStitchTerms(html, 'Spanish');
    expect(repaired.html).toContain('D (12) 6 (7) 8 pts');
    const repairedVisible = repaired.html.replace(/<[^>]+>/g, ' ');
    expect(repairedVisible).not.toMatch(/(?<![A-Za-z])K(?![A-Za-z])/);
    expect(repairedVisible).not.toMatch(/\bsts\b/i);

    const finalized = finalizeTranslatedHtml(html, 'Spanish');
    expect(finalized.html).toContain('D (12) 6 (7) 8 pts');
    expect(finalized.reviewWarnings.filter((warning) => warning.code === 'UNTRANSLATED_ELEMENT')).toEqual([]);
  });

  it('does not flag yarn names, pattern IDs, needle sizes, or size labels as untranslated', () => {
    const html = `<div>
      <p data-seg="1" data-o="DROPS Nepal 0500">DROPS Nepal 0500</p>
      <p data-seg="2" data-o="DROPS 272-48">DROPS 272-48</p>
      <p data-seg="3" data-o="US 6 (4 mm)">US 6 (4 mm)</p>
      <p data-seg="4" data-o="Size S">Size S</p>
    </div>`;
    expect(findUntranslatedAlignedElements(html, 'Spanish')).toEqual([]);
    const finalized = finalizeTranslatedHtml(html, 'Spanish');
    expect(finalized.reviewWarnings.filter((warning) => warning.code === 'UNTRANSLATED_ELEMENT')).toEqual([]);
    expect(finalized.html).toContain('DROPS Nepal 0500');
    expect(finalized.html).toContain('US 6 (4 mm)');
  });

  it('emits UNTRANSLATED_ELEMENT when a craft size-run line stays English', () => {
    const html = '<p data-seg="1" data-o="Continue knitting the lace panel for 12 (14) 16 rows.">Continue knitting the lace panel for 12 (14) 16 rows.</p>';
    // Stitch-letter auto-map cannot clear this prose instruction, so the
    // whole English copy-through must still raise UNTRANSLATED_ELEMENT.
    const warnings = findUntranslatedAlignedElements(html, 'Spanish');
    expect(warnings.some((warning) => warning.code === 'UNTRANSLATED_ELEMENT')).toBe(true);

    const finalized = finalizeTranslatedHtml(html, 'Spanish');
    expect(finalized.reviewWarnings.some((warning) => warning.code === 'UNTRANSLATED_ELEMENT')).toBe(true);
  });
});
