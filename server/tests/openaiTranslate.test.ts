import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
}));

vi.mock('../src/services/openaiClient', () => ({
  getOpenAIClient: () => ({ responses: { create: createMock } }),
}));

import {
  TRANSLATION_MODEL,
  TRANSLATION_REASONING,
  streamOpenAITranslation,
} from '../src/services/openaiTranslate';

async function* streamEvents(events: unknown[]) {
  for (const event of events) yield event;
}

describe('OpenAI translation provider', () => {
  beforeEach(() => {
    createMock.mockReset();
  });

  it('locks the translation model to GPT-6.3 Astra', () => {
    expect(TRANSLATION_MODEL).toBe('gpt-6.3-astra');
    expect(TRANSLATION_REASONING).toEqual({ effort: 'low', context: 'current_turn' });
  });

  it('streams PDF translations through Astra with a high-detail file input', async () => {
    createMock.mockResolvedValue(streamEvents([
      { type: 'response.output_text.delta', delta: '<div>' },
      { type: 'response.output_text.delta', delta: '<p>Hola</p></div>' },
      {
        type: 'response.completed',
        response: {
          output_text: '<div><p>Hola</p></div>',
          usage: { input_tokens: 120, output_tokens: 40, total_tokens: 160 },
        },
      },
    ]));

    const deltas: string[] = [];
    const result = await streamOpenAITranslation({
      systemInstruction: 'Translate the pattern.',
      userText: 'Translate this PDF.',
      pdf: { buffer: Buffer.from('%PDF fixture'), fileName: 'cardigan.pdf' },
      onDelta: (text) => deltas.push(text),
    });

    expect(createMock).toHaveBeenCalledTimes(1);
    const [body, options] = createMock.mock.calls[0];
    expect(body.model).toBe('gpt-6.3-astra');
    expect(body.reasoning).toEqual({ effort: 'low', context: 'current_turn' });
    expect(body.stream).toBe(true);
    expect(body.store).toBe(false);
    expect(body.input[0].content).toEqual([
      { type: 'input_text', text: 'Translate this PDF.' },
      {
        type: 'input_file',
        filename: 'cardigan.pdf',
        file_data: expect.stringMatching(/^data:application\/pdf;base64,/),
        detail: 'high',
      },
    ]);
    expect(options).toEqual({ signal: undefined });
    expect(deltas).toEqual(['<div>', '<p>Hola</p></div>']);
    expect(result).toEqual({
      html: '<div><p>Hola</p></div>',
      usage: { promptTokens: 120, candidateTokens: 40, totalTokens: 160 },
    });
  });

  it('sends extracted document HTML as text without a PDF attachment', async () => {
    createMock.mockResolvedValue(streamEvents([
      { type: 'response.output_text.delta', delta: '<div><p>Bonjour</p></div>' },
      {
        type: 'response.completed',
        response: { output_text: '<div><p>Bonjour</p></div>', usage: null },
      },
    ]));

    await streamOpenAITranslation({
      systemInstruction: 'Translate the document.',
      userText: '--- SOURCE PATTERN (HTML) ---<p>Hello</p>',
    });

    const [body] = createMock.mock.calls[0];
    expect(body.input[0].content).toEqual([
      { type: 'input_text', text: '--- SOURCE PATTERN (HTML) ---<p>Hello</p>' },
    ]);
  });

  it('fails when Astra stops because the HTML exceeded the output cap', async () => {
    createMock.mockResolvedValue(streamEvents([
      {
        type: 'response.incomplete',
        response: { incomplete_details: { reason: 'max_output_tokens' } },
      },
    ]));

    await expect(streamOpenAITranslation({
      systemInstruction: 'Translate the pattern.',
      userText: 'Translate this PDF.',
    })).rejects.toThrow(/too long/i);
  });
});
