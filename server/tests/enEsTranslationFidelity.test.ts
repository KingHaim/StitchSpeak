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

  it('keeps every Chart A heading and the policy paragraph when the model drops them (low hit-rate)', () => {
    const source = annotateSourceTopology(SYNTHETIC_SOURCE);
    // Model rebuilds almost nothing with matching ids — historically this
    // abandoned the source skeleton (hitRate < 0.5) and the headings vanished.
    const fakeModel = `<div>
      <h2 data-source-id="src-1" data-o="Cedar Ridge Pullover">Jersey Cedar Ridge</h2>
      <p data-source-id="src-14" data-o="Work Chart A as follows for every size.">Trabaja el Gráfico A como se indica para cada talla.</p>
    </div>`;

    const projected = projectTranslationOntoSource(source, fakeModel);
    expect(projected.html.match(/Chart A/g)?.length ?? 0).toBeGreaterThanOrEqual(6);
    expect(projected.html).toMatch(/Copyright © 2024 Cedar Ridge Designs/);
    expect(projected.omittedIds.length).toBeGreaterThanOrEqual(7);

    const chartHeadingIds = [...source.matchAll(/<h3 data-source-id="(src-\d+)">Chart A<\/h3>/g)]
      .map((match) => match[1]);
    expect(chartHeadingIds).toHaveLength(6);
    for (const id of chartHeadingIds) {
      expect(projected.omittedIds).toContain(id);
    }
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
    const result = await runOmittedSegmentRetry({
      html: projected.html,
      annotatedSourceHtml: source,
      omittedIds: projected.omittedIds,
      remainingMs: 1,
      language: 'Spanish',
    });
    expect(result.html).toContain('Chart A');
    expect(result.html).toMatch(/All rights reserved/);
    expect(result.warnings.some((warning) => (
      warning.code === 'UNTRANSLATED_ELEMENT' && /Chart A/.test(warning.message)
    ))).toBe(true);
    expect(result.warnings.some((warning) => (
      warning.code === 'UNTRANSLATED_ELEMENT' && /All rights reserved/.test(warning.message)
    ))).toBe(true);
  });
});

describe('EN→ES fidelity — lost repeat markers (*3D, 1R*)', () => {
  it('does not turn *3D, 1R* into emphasis', () => {
    const html = '<p data-o="*3D, 1R*">*3D, 1R*</p>';
    expect(sanitizeMarkdownArtifactsInHtml(html)).toBe(html);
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
