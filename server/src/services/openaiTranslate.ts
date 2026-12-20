import type { ResponseInputContent } from 'openai/resources/responses/responses';
import { getOpenAIClient } from './openaiClient.js';
import { withRetry } from './providerRetry.js';

/** Flagship OpenAI model used for the main knitting-pattern translation pass. */
export const TRANSLATION_MODEL = 'gpt-6.3-astra';

/**
 * Translation is a constrained reconstruction task. Low reasoning keeps the
 * first token inside the existing stream/proxy window while still letting
 * Astra check charts, tables, and locked numbers.
 */
export const TRANSLATION_REASONING = { effort: 'low' as const, context: 'current_turn' as const };

/** Astra's documented max output. Large HTML reconstructions need the headroom. */
const TRANSLATION_MAX_OUTPUT_TOKENS = 128_000;

export interface TranslationUsage {
  promptTokens: number;
  candidateTokens: number;
  totalTokens: number;
}

export interface StreamTranslationRequest {
  systemInstruction: string;
  userText: string;
  pdf?: {
    buffer: Buffer;
    fileName?: string;
  };
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
}

function usageFromResponse(usage: { input_tokens?: number; output_tokens?: number; total_tokens?: number } | null | undefined): TranslationUsage | null {
  if (!usage) return null;
  return {
    promptTokens: usage.input_tokens ?? 0,
    candidateTokens: usage.output_tokens ?? 0,
    totalTokens: usage.total_tokens ?? 0,
  };
}

function buildUserContent(request: StreamTranslationRequest): ResponseInputContent[] {
  const content: ResponseInputContent[] = [{ type: 'input_text', text: request.userText }];
  if (request.pdf) {
    content.push({
      type: 'input_file',
      filename: request.pdf.fileName || 'pattern.pdf',
      file_data: `data:application/pdf;base64,${request.pdf.buffer.toString('base64')}`,
      detail: 'high',
    });
  }
  return content;
}

/**
 * Stream a GPT-6.3 Astra translation. Headers arrive as soon as the Responses
 * stream opens, matching the previous Gemini streaming contract used by the
 * NDJSON translate route.
 */
export async function streamOpenAITranslation(
  request: StreamTranslationRequest,
): Promise<{ html: string; usage: TranslationUsage | null }> {
  return withRetry(async () => {
    const stream = await getOpenAIClient().responses.create(
      {
        model: TRANSLATION_MODEL,
        instructions: request.systemInstruction,
        input: [
          {
            role: 'user',
            content: buildUserContent(request),
          },
        ],
        reasoning: TRANSLATION_REASONING,
        max_output_tokens: TRANSLATION_MAX_OUTPUT_TOKENS,
        store: false,
        stream: true,
      },
      { signal: request.signal },
    );

    let html = '';
    let usage: TranslationUsage | null = null;

    for await (const event of stream) {
      if (event.type === 'response.output_text.delta') {
        const delta = event.delta;
        if (typeof delta === 'string' && delta.length > 0) {
          html += delta;
          if (request.onDelta) {
            try {
              request.onDelta(delta);
            } catch (cbErr) {
              console.warn('[openai-translate] onDelta callback threw:', cbErr);
            }
          }
        }
        continue;
      }

      if (event.type === 'response.completed') {
        usage = usageFromResponse(event.response.usage);
        if (!html && typeof event.response.output_text === 'string') {
          html = event.response.output_text;
        }
        continue;
      }

      if (event.type === 'response.failed') {
        const message = event.response.error?.message || 'The translation model failed to complete the request.';
        throw new Error(message);
      }

      if (event.type === 'response.incomplete') {
        const reason = event.response.incomplete_details?.reason;
        throw new Error(
          reason === 'max_output_tokens'
            ? 'The translation was too long for one model response. Please try a shorter pattern or split the file.'
            : 'The translation model stopped before finishing. Please try again.',
        );
      }
    }

    if (!html.trim()) {
      throw new Error('The translation model returned an empty response. Please try again.');
    }

    return { html, usage };
  });
}
