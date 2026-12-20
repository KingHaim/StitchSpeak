import { once } from 'node:events';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import { uploadPattern } from '../middleware/upload.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { translatePattern } from '../services/gemini.js';
import { chargeCreditsForJob, getBalance, refundPendingCharge, settlePendingCharge } from '../services/creditStore.js';
import { computeDocumentMetrics, translationCostFromMetrics } from '../services/pricing.js';
import { planDocumentPreview } from '../services/previewPlan.js';
import { remainingSourceHasContent } from '../services/previewCut.js';
import { slicePdfPages } from '../services/pdfSlice.js';
import { canOfferFreePreview } from '../services/freePreviewMode.js';
import {
  claimFreePreview,
  completeTranslationJob,
  createTranslationJobId,
  getLatestOpenTranslationJob,
  getOwnedTranslationJob,
  hasFreePreviewAvailable,
  publicJobView,
  releaseFreePreview,
  saveTranslationJob,
} from '../services/translationPreviewStore.js';
import { externalErrorDetails } from '../services/externalDeadline.js';
import {
  acquireTranslationLease,
  releaseTranslationLease,
  renewTranslationLease,
} from '../services/translationLeaseStore.js';
import { recordAiProcessingAcknowledgement } from '../services/legalAcknowledgementStore.js';
import { getTranslationMemoryForPrompt } from '../services/translationMemoryStore.js';
import {
  createTranslationStreamToken,
  isTranslationStreamToken,
  translationStreamDirectOrigin,
  TRANSLATION_STREAM_TOKEN_TTL_MS,
  verifyTranslationStreamToken,
} from '../services/translationStreamToken.js';

const router = Router();

// Translation invokes GPT-6.3 Astra on uploaded documents — the most expensive call in
// the app. Cap per user/IP to contain cost and quota-exhaustion abuse.
const translateRateLimit = rateLimit({ windowMs: 60_000, max: 20, name: 'translate' });
const streamTokenRateLimit = rateLimit({ windowMs: 60_000, max: 30, name: 'translate-stream-token' });

const NDJSON_CONTENT_TYPE = 'application/x-ndjson';

// US9: the terminal `done` payload can be huge (final HTML with base64-inlined
// images). Clients that opt in receive it as bounded `final` chunk events
// followed by a small terminal `done`, so the terminal event itself is never a
// single multi-megabyte write racing a proxy cut.
const FINAL_HTML_CHUNK_CHARS = 64 * 1024;

// US9 keep-alive: during long recovery/verifier phases nothing substantive
// flows for minutes. On top of the tiny `ping` heartbeat, emit a user-visible
// `status` tick whenever the stream has been quiet for this long, so proxies
// see regular traffic and the user sees the job is alive. Env override exists
// for tests only.
const STATUS_KEEPALIVE_MS = (() => {
  const raw = Number(process.env.TRANSLATE_STATUS_KEEPALIVE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 20_000;
})();

const STATUS_KEEPALIVE_MESSAGE =
  'Still working on your translation — large patterns can take a few minutes.';

// Every refunded failure tells the user their credits came back. Number-
// fidelity issues no longer fail jobs (Jaime override): they surface as
// review warnings on a successful response instead of an error here.
function clientErrorMessage(details: { message: string }): string {
  return `${details.message} Your StitchSpeak credits were refunded.`;
}

function clientWantsStream(req: Request): boolean {
  const accept = req.headers.accept;
  if (!accept) return false;
  return accept.toLowerCase().includes(NDJSON_CONTENT_TYPE);
}

// Run the multer upload but turn its errors (unsupported type, file too large)
// into clean 400 responses instead of bubbling up as generic 500s.
function uploadPatternSafe(req: Request, res: Response, next: NextFunction): void {
  uploadPattern(req, res, (err: unknown) => {
    if (err) {
      const message = err instanceof Error ? err.message : 'File upload failed.';
      res.status(400).json({ error: message });
      return;
    }
    next();
  });
}

// US9 AC3: auth for the translate stream itself. A short-lived stream token
// (minted below over the same-origin rewrite) authenticates the direct-to-
// Railway call that bypasses Vercel's 120s proxied-rewrite cap; every other
// credential falls through to the regular auth middleware.
function requireTranslateAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ') && isTranslationStreamToken(header.slice(7))) {
    const claims = verifyTranslationStreamToken(header.slice(7));
    if (!claims) {
      res.status(401).json({
        error: 'Your translation session expired. Please start the translation again.',
      });
      return;
    }
    const authenticated = req as AuthenticatedRequest;
    authenticated.userSub = claims.sub;
    authenticated.identityProvider = claims.identityProvider;
    authenticated.emailVerified = false;
    authenticated.freePreviewEligibleFromToken = claims.previewEligible;
    next();
    return;
  }
  void requireAuth(req, res, next);
}

// US9 AC3 bypass, step 1: mint a short-lived, single-purpose stream token over
// the same-origin rewrite (where HttpOnly cookie auth works). The client then
// starts the long-running NDJSON stream directly against `directOrigin`, out
// of reach of Vercel's documented 120s proxied-request maximum. When no direct
// origin is configured the client keeps using the rewrite (status quo).
interface TranslationPayload {
  html: string;
  usage: { promptTokens: number; candidateTokens: number; totalTokens: number } | null;
  reviewWarnings: unknown[];
  cost: number;
  balance: number;
  preview?: boolean;
  locked?: boolean;
  jobId?: string;
  remainingCost?: number;
  fullCost?: number;
}

async function translateSlice(input: {
  language: string;
  sourceLanguage?: string;
  fileName: string;
  translationMemory: ReturnType<typeof getTranslationMemoryForPrompt>;
  recoveryBudgetCredits: number;
  visualPdf: Buffer | null | undefined;
  fallbackHtml: string;
  fallbackLabel: 'preview' | 'resume';
  onDelta?: (text: string) => void;
  onStatus?: (status: { stage: string; message: string }) => void;
}): Promise<{ html: string; usage: { promptTokens: number; candidateTokens: number; totalTokens: number } | null; reviewWarnings: unknown[] }> {
  const options = {
    translationMemory: input.translationMemory,
    recoveryBudgetCredits: input.recoveryBudgetCredits,
    onDelta: input.onDelta,
    onStatus: input.onStatus,
  };
  if (input.visualPdf && input.visualPdf.length > 0) {
    try {
      return await translatePattern(
        input.visualPdf,
        'application/pdf',
        input.language,
        input.sourceLanguage,
        options,
        input.fileName,
      );
    } catch (err) {
      console.warn(
        `[translate] Visual PDF ${input.fallbackLabel} failed; falling back to text extract:`,
        err,
      );
    }
  }
  return translatePattern(
    Buffer.from(''),
    'text/html',
    input.language,
    input.sourceLanguage,
    { ...options, sourceHtml: input.fallbackHtml },
    input.fileName,
  );
}

function extraResultFields(payload: TranslationPayload): Record<string, unknown> {
  if (!payload.preview && !payload.jobId) return {};
  return {
    preview: payload.preview === true,
    locked: payload.locked === true,
    jobId: payload.jobId,
    remainingCost: payload.remainingCost,
    fullCost: payload.fullCost,
  };
}

async function deliverTranslation(
  req: Request,
  res: Response,
  run: (hooks: {
    onDelta?: (text: string) => void;
    onStatus?: (status: { stage: string; message: string }) => void;
  }) => Promise<TranslationPayload>,
  refund: () => number,
): Promise<void> {
  if (!clientWantsStream(req)) {
    try {
      const payload = await run({});
      res.json(payload);
    } catch (err: unknown) {
      console.error('[translate] Error:', err);
      const newBalance = refund();
      const details = externalErrorDetails(err);
      res.status(details.status).json({
        error: clientErrorMessage(details),
        code: details.code,
        balance: newBalance,
      });
    }
    return;
  }

  res.status(200);
  res.setHeader('Content-Type', `${NDJSON_CONTENT_TYPE}; charset=utf-8`);
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const wantsChunkedFinal = req.body?.streamFinalChunks === 'true';
  let lastSubstantiveEventAt = Date.now();

  const writeEvent = (event: Record<string, unknown>): void => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`${JSON.stringify(event)}\n`);
  };
  const writeSubstantiveEvent = (event: Record<string, unknown>): void => {
    lastSubstantiveEventAt = Date.now();
    writeEvent(event);
  };
  const writeEventFlushed = async (event: Record<string, unknown>): Promise<void> => {
    if (res.writableEnded || res.destroyed) return;
    lastSubstantiveEventAt = Date.now();
    const ok = res.write(`${JSON.stringify(event)}\n`);
    if (!ok && !res.destroyed) {
      await Promise.race([once(res, 'drain'), once(res, 'close')]);
    }
  };

  let clientGone = false;
  req.on('aborted', () => {
    clientGone = true;
  });
  res.on('close', () => {
    if (!res.writableEnded) clientGone = true;
  });

  const heartbeat = setInterval(() => {
    if (clientGone || res.writableEnded || res.destroyed) return;
    writeEvent({ type: 'ping', t: Date.now() });
  }, 12000);
  const statusKeepalive = setInterval(() => {
    if (clientGone || res.writableEnded || res.destroyed) return;
    if (Date.now() - lastSubstantiveEventAt < STATUS_KEEPALIVE_MS) return;
    writeSubstantiveEvent({
      type: 'status',
      stage: 'working',
      message: STATUS_KEEPALIVE_MESSAGE,
    });
  }, STATUS_KEEPALIVE_MS);

  let terminalEventSent = false;
  try {
    const payload = await run({
      onDelta: (text) => {
        if (!clientGone) writeSubstantiveEvent({ type: 'delta', text });
      },
      onStatus: (status) => {
        if (!clientGone) writeSubstantiveEvent({ type: 'status', stage: status.stage, message: status.message });
      },
    });
    if (!clientGone) {
      if (wantsChunkedFinal) {
        writeSubstantiveEvent({
          type: 'status',
          stage: 'delivering',
          message: 'Delivering the translated pattern…',
        });
        for (let offset = 0; offset < payload.html.length; offset += FINAL_HTML_CHUNK_CHARS) {
          if (clientGone) break;
          await writeEventFlushed({
            type: 'final',
            chunk: payload.html.slice(offset, offset + FINAL_HTML_CHUNK_CHARS),
          });
        }
        if (!clientGone) {
          await writeEventFlushed({
            type: 'done',
            htmlChunked: true,
            usage: payload.usage,
            reviewWarnings: payload.reviewWarnings,
            cost: payload.cost,
            balance: payload.balance,
            ...extraResultFields(payload),
          });
        }
      } else {
        await writeEventFlushed({
          type: 'done',
          html: payload.html,
          usage: payload.usage,
          reviewWarnings: payload.reviewWarnings,
          cost: payload.cost,
          balance: payload.balance,
          ...extraResultFields(payload),
        });
      }
    }
    terminalEventSent = true;
    res.end();
  } catch (err: unknown) {
    console.error('[translate] Error:', err);
    const newBalance = refund();
    const details = externalErrorDetails(err);
    if (!res.headersSent) {
      terminalEventSent = true;
      res.status(details.status).json({
        error: clientErrorMessage(details),
        code: details.code,
        balance: newBalance,
      });
      return;
    }
    writeEvent({
      type: 'error',
      message: clientErrorMessage(details),
      code: details.code,
      status: details.status,
      balance: newBalance,
    });
    terminalEventSent = true;
    res.end();
  } finally {
    clearInterval(heartbeat);
    clearInterval(statusKeepalive);
    if (!terminalEventSent) {
      writeEvent({
        type: 'error',
        message: 'The translation was interrupted before it could finish. Please try again.',
        code: 'STREAM_INTERRUPTED',
        status: 500,
      });
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}

router.get('/jobs/:id', requireAuth, (req: Request, res: Response) => {
  const { userSub } = req as AuthenticatedRequest;
  const rawId = req.params.id;
  const id = typeof rawId === 'string' && rawId !== 'latest' ? rawId : null;
  const job = id ? getOwnedTranslationJob(userSub, id) : getLatestOpenTranslationJob(userSub);
  if (!job) {
    res.status(404).json({ error: 'Translation job not found.' });
    return;
  }
  res.json({
    ...publicJobView(job),
    html: job.previewHtml,
    reviewWarnings: job.reviewWarnings,
    preview: job.status === 'preview',
    cost: job.status === 'preview' ? 0 : job.fullCost,
    balance: getBalance(userSub),
  });
});

router.post('/unlock', requireTranslateAuth, translateRateLimit, async (req: Request, res: Response) => {
  const { userSub } = req as AuthenticatedRequest;
  const jobId = typeof req.body?.jobId === 'string' ? req.body.jobId : '';
  if (!jobId) {
    res.status(400).json({ error: 'Missing jobId.' });
    return;
  }

  const job = getOwnedTranslationJob(userSub, jobId);
  if (!job) {
    res.status(404).json({ error: 'Translation job not found.' });
    return;
  }
  if (job.status === 'complete') {
    res.json({
      html: job.previewHtml,
      usage: null,
      reviewWarnings: job.reviewWarnings,
      cost: 0,
      balance: getBalance(userSub),
      preview: false,
      locked: false,
      jobId: job.id,
      remainingCost: 0,
      fullCost: job.fullCost,
    });
    return;
  }

  const leaseId = acquireTranslationLease(userSub);
  if (!leaseId) {
    res.status(409).json({
      error: 'A translation is already running for this account. Wait for it to finish before starting another.',
      code: 'TRANSLATION_IN_PROGRESS',
    });
    return;
  }
  const leaseHeartbeat = setInterval(() => renewTranslationLease(userSub, leaseId), 60_000);
  leaseHeartbeat.unref();

  try {
    // Preview was never charged. Unlock costs the same as a direct paid job
    // of this document — do not subtract a preview-slice price (that double-
    // counts fixedMargin / round-up and undercharges ~EUR 0.50 jobs).
    const remainingCost = job.fullCost;
    const { ok, balance, chargeId } = chargeCreditsForJob(userSub, remainingCost, 'translation');
    if (!ok) {
      res.status(402).json({
        error: 'Insufficient credits.',
        balance,
        cost: remainingCost,
        jobId: job.id,
        remainingCost,
      });
      return;
    }
    const refund = (): number => (chargeId ? refundPendingCharge(chargeId, userSub) : balance);

    const runUnlock = async () => {
      const remainingHtml = job.remainingSourceHtml;
      let html = job.previewHtml;
      let usage = null;
      let reviewWarnings = job.reviewWarnings;
      const hasRemainingPdf = Boolean(job.remainingPdf && job.remainingPdf.length > 0);
      const hasRemainingHtml = remainingSourceHasContent(remainingHtml);
      if (hasRemainingPdf || hasRemainingHtml) {
        const translationMemory = getTranslationMemoryForPrompt(userSub, job.sourceLanguage ?? undefined, job.language);
        const result = await translateSlice({
          language: job.language,
          sourceLanguage: job.sourceLanguage ?? undefined,
          fileName: job.fileName,
          translationMemory,
          recoveryBudgetCredits: remainingCost,
          visualPdf: hasRemainingPdf ? job.remainingPdf : null,
          fallbackHtml: hasRemainingHtml ? remainingHtml : '',
          fallbackLabel: 'resume',
        });
        html = `${job.previewHtml}\n${result.html}`;
        usage = result.usage;
        reviewWarnings = [...(job.reviewWarnings ?? []), ...(result.reviewWarnings ?? [])];
      }
      if (chargeId) settlePendingCharge(chargeId);
      completeTranslationJob(job.id, html, reviewWarnings);
      return {
        html,
        usage,
        reviewWarnings,
        cost: remainingCost,
        balance,
        preview: false,
        locked: false,
        jobId: job.id,
        remainingCost: 0,
        fullCost: job.fullCost,
      } satisfies TranslationPayload;
    };

    await deliverTranslation(req, res, runUnlock, refund);
  } finally {
    clearInterval(leaseHeartbeat);
    releaseTranslationLease(userSub, leaseId);
  }
});

router.post('/stream-token', requireAuth, streamTokenRateLimit, (req: Request, res: Response) => {
  const auth = req as AuthenticatedRequest;
  res.json({
    token: createTranslationStreamToken(
      auth.userSub,
      auth.identityProvider,
      Date.now(),
      canOfferFreePreview(auth),
    ),
    expiresInSeconds: Math.floor(TRANSLATION_STREAM_TOKEN_TTL_MS / 1000),
    directOrigin: translationStreamDirectOrigin(),
  });
});

const estimateRateLimit = rateLimit({ windowMs: 60_000, max: 30, name: 'translate-estimate' });

/**
 * Per-document estimate + preview eligibility. The upload dialog must only
 * promise a free preview when this says `previewEligible: true` for the file
 * that will actually be translated. Does not claim the one-per-account grant.
 */
router.post('/estimate', requireAuth, estimateRateLimit, uploadPatternSafe, async (req: Request, res: Response) => {
  const auth = req as AuthenticatedRequest;
  const file = req.file;
  if (!file) {
    res.status(400).json({ error: 'No file provided.' });
    return;
  }

  let translationCost: number;
  let pages = 0;
  try {
    const metrics = await computeDocumentMetrics(file.buffer, file.mimetype, file.originalname);
    translationCost = translationCostFromMetrics(metrics);
    pages = metrics.pages;
  } catch (err) {
    console.error('[translate/estimate] Failed to analyze document for pricing:', err);
    res.status(400).json({ error: 'Could not read the document.' });
    return;
  }

  let previewEligible = false;
  let previewEndPage: number | null = null;
  if (canOfferFreePreview(auth) && hasFreePreviewAvailable(auth.userSub)) {
    try {
      const plan = await planDocumentPreview(file.buffer, file.mimetype, file.originalname);
      if (plan) {
        previewEligible = true;
        previewEndPage = plan.previewEndPage;
      }
    } catch (err) {
      console.warn('[translate/estimate] Preview plan failed; reporting paid path:', err);
    }
  }

  res.json({
    translationCost,
    previewEligible,
    previewEndPage,
    pages,
  });
});

router.post('/', requireTranslateAuth, translateRateLimit, uploadPatternSafe, async (req: Request, res: Response) => {
  const { userSub } = req as AuthenticatedRequest;
  const file = req.file;
  const language = req.body?.language;
  const sourceLanguage: string | undefined = req.body?.sourceLanguage || undefined;

  if (!file) {
    res.status(400).json({ error: 'No file provided.' });
    return;
  }
  if (!language || typeof language !== 'string') {
    res.status(400).json({ error: 'Missing or invalid "language" field.' });
    return;
  }
  if (req.body?.aiAcknowledged !== 'true') {
    res.status(400).json({
      error: 'Confirm the processing notice before starting a translation.',
      code: 'AI_PROCESSING_ACKNOWLEDGEMENT_REQUIRED',
    });
    return;
  }
  recordAiProcessingAcknowledgement(userSub);
  const translationMemory = getTranslationMemoryForPrompt(userSub, sourceLanguage, language);

  const leaseId = acquireTranslationLease(userSub);
  if (!leaseId) {
    res.status(409).json({
      error: 'A translation is already running for this account. Wait for it to finish before starting another.',
      code: 'TRANSLATION_IN_PROGRESS',
    });
    return;
  }
  const leaseHeartbeat = setInterval(() => renewTranslationLease(userSub, leaseId), 60_000);
  leaseHeartbeat.unref();

  try {

  // Server-authoritative billing: compute the price from the uploaded bytes and
  // deduct credits BEFORE doing any expensive Gemini work. The client never
  // decides the amount, and a request without enough credits is rejected here.
  let cost: number;
  let fullCost: number;
  try {
    const metrics = await computeDocumentMetrics(file.buffer, file.mimetype, file.originalname);
    cost = translationCostFromMetrics(metrics);
    fullCost = cost;
  } catch (err) {
    console.error('[translate] Failed to analyze document for pricing:', err);
    res.status(400).json({ error: 'Could not read the document.' });
    return;
  }

  // US10: when FREE_PREVIEW_MODE allows this account, they get one free
  // preview of the opening section. The grant is claimed only after we know
  // we can cut a source slice that leaves a meaningful remainder; if extract
  // or cut fails, or the cut covers the whole (or >50%) source, we fall
  // through to the paid full job. PDFs use the visual path on pages 1..N;
  // text extract is only a logged fallback. Mode `off` (default) never
  // claims a grant. Unlock later charges `fullCost` — the preview is free.
  let previewJobId: string | null = null;
  let previewSourceHtml: string | null = null;
  let remainingSourceHtml = '';
  let remainingPdf: Buffer | null = null;
  let previewPdf: Buffer | null = null;
  let previewEndPage: number | null = null;
  let remainingCost = 0;
  if (canOfferFreePreview(req as AuthenticatedRequest) && hasFreePreviewAvailable(userSub)) {
    try {
      const plan = await planDocumentPreview(file.buffer, file.mimetype, file.originalname);
      if (plan) {
        const jobId = createTranslationJobId();
        if (claimFreePreview(userSub, jobId)) {
          previewJobId = jobId;
          previewEndPage = plan.previewEndPage;
          previewSourceHtml = plan.previewHtml;
          remainingSourceHtml = plan.remainingHtml;
          if (plan.isPdf) {
            try {
              previewPdf = await slicePdfPages(file.buffer, 1, plan.previewEndPage);
              remainingPdf = await slicePdfPages(file.buffer, plan.previewEndPage + 1, Number.POSITIVE_INFINITY);
            } catch (err) {
              console.warn('[translate] PDF page slice failed; falling back to text extract:', err);
              previewPdf = null;
              remainingPdf = null;
            }
          }
          remainingCost = fullCost;
          cost = 0;
        }
      }
    } catch (err) {
      console.warn('[translate] Preview extract failed; continuing with a full job:', err);
    }
  }

  const { ok, balance, chargeId } = previewJobId
    ? { ok: true as const, balance: getBalance(userSub), chargeId: null }
    : chargeCreditsForJob(userSub, cost, 'translation');
  if (!ok) {
    res.status(402).json({ error: 'Insufficient credits.', balance, cost: fullCost });
    return;
  }

  // If the translation fails to produce output, give the credits back.
  const refund = (): number => (chargeId ? refundPendingCharge(chargeId, userSub) : balance);

  const translateOptions = {
    translationMemory,
    recoveryBudgetCredits: previewJobId ? fullCost : cost,
  };

  const runTranslate = (
    hooks: {
      onDelta?: (text: string) => void;
      onStatus?: (status: { stage: string; message: string }) => void;
    } = {},
  ) => {
    if (previewJobId && previewSourceHtml) {
      return translateSlice({
        language,
        sourceLanguage,
        fileName: file.originalname || 'pattern',
        translationMemory,
        recoveryBudgetCredits: fullCost,
        visualPdf: previewPdf,
        fallbackHtml: previewSourceHtml,
        fallbackLabel: 'preview',
        onDelta: hooks.onDelta,
        onStatus: hooks.onStatus,
      });
    }
    return translatePattern(
      file.buffer,
      file.mimetype,
      language,
      sourceLanguage,
      { ...translateOptions, ...hooks },
      file.originalname,
    );
  };

  const previewFields = (): Record<string, unknown> => {
    if (!previewJobId) return {};
    return {
      preview: true,
      locked: true,
      jobId: previewJobId,
      remainingCost,
      fullCost,
    };
  };

  const persistPreview = (html: string, reviewWarnings: unknown[]): void => {
    if (!previewJobId || !previewSourceHtml) return;
    saveTranslationJob({
      id: previewJobId,
      sub: userSub,
      fileName: file.originalname || 'pattern',
      language,
      sourceLanguage,
      previewHtml: html,
      remainingSourceHtml,
      remainingPdf,
      previewEndPage,
      reviewWarnings,
      remainingCost,
      fullCost,
    });
  };

  const refundPreviewGrant = (): void => {
    if (previewJobId) releaseFreePreview(userSub, previewJobId);
  };

  if (!clientWantsStream(req)) {
    try {
      const result = await runTranslate();
      if (chargeId) settlePendingCharge(chargeId);
      persistPreview(result.html, result.reviewWarnings ?? []);
      res.json({ ...result, cost, balance, ...previewFields() });
    } catch (err: any) {
      console.error('[translate] Error:', err);
      refundPreviewGrant();
      const newBalance = refund();
      const details = externalErrorDetails(err);
      res.status(details.status).json({
        error: clientErrorMessage(details),
        code: details.code,
        balance: newBalance,
      });
    }
    return;
  }

  // --- NDJSON streaming branch ---
  // Set headers and flush them immediately so the browser knows the request is alive
  // long before Gemini finishes generating. This sidesteps any intermediate proxy
  // that would otherwise buffer the full response body.
  res.status(200);
  res.setHeader('Content-Type', `${NDJSON_CONTENT_TYPE}; charset=utf-8`);
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  // Disable proxy buffering for nginx-style frontends (Railway, Cloudflare, etc).
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  // US9: new clients ask for the final HTML as bounded chunk events instead of
  // one giant terminal line. Old clients that don't send the flag keep getting
  // the full HTML inline on `done` (no version-skew breakage either way).
  const wantsChunkedFinal = req.body?.streamFinalChunks === 'true';

  // Timestamp of the last substantive event (delta/status/final/done). The
  // keep-alive status tick below only fires when the stream has been quiet.
  let lastSubstantiveEventAt = Date.now();

  const writeEvent = (event: Record<string, unknown>): void => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`${JSON.stringify(event)}\n`);
  };

  const writeSubstantiveEvent = (event: Record<string, unknown>): void => {
    lastSubstantiveEventAt = Date.now();
    writeEvent(event);
  };

  // Backpressure-aware write for the large end-of-job payload: when the socket
  // buffer is full, wait for it to drain (or the connection to die) before
  // writing more, so the whole settled result is flushed toward the client as
  // fast as the connection allows — never parked in memory behind res.end().
  const writeEventFlushed = async (event: Record<string, unknown>): Promise<void> => {
    if (res.writableEnded || res.destroyed) return;
    lastSubstantiveEventAt = Date.now();
    const ok = res.write(`${JSON.stringify(event)}\n`);
    if (!ok && !res.destroyed) {
      await Promise.race([once(res, 'drain'), once(res, 'close')]);
    }
  };

  // Best-effort: detect a real client disconnect so we can stop pushing deltas.
  // Do not use `req.close` here: for multipart uploads it can fire once the
  // request body has been consumed, long before the streaming response is done.
  let clientGone = false;
  req.on('aborted', () => {
    clientGone = true;
  });
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
    }
  });

  // Keep-alive heartbeat: some proxies (Railway edge, Cloudflare, etc.) drop a
  // streaming response if no bytes flow for a while. There can be a sizeable gap
  // before the first token (document parsing + model time-to-first-token) and
  // occasional stalls mid-generation, so emit a tiny ping the client ignores.
  const HEARTBEAT_MS = 12000;
  const heartbeat = setInterval(() => {
    if (clientGone || res.writableEnded || res.destroyed) return;
    writeEvent({ type: 'ping', t: Date.now() });
  }, HEARTBEAT_MS);

  // US9 keep-alive status ticks: long recovery/verifier phases can go minutes
  // without a delta. When the stream has been quiet, emit a user-visible
  // `status` event so intermediaries keep seeing meaningful traffic and the
  // client can show that the job is still alive.
  const statusKeepalive = setInterval(() => {
    if (clientGone || res.writableEnded || res.destroyed) return;
    if (Date.now() - lastSubstantiveEventAt < STATUS_KEEPALIVE_MS) return;
    writeSubstantiveEvent({
      type: 'status',
      stage: 'working',
      message: STATUS_KEEPALIVE_MESSAGE,
    });
  }, STATUS_KEEPALIVE_MS);

  // Hard guarantee: every streaming path ends with a terminal NDJSON event —
  // `done` or `error` — before the socket closes, never a silent drop. The
  // success and failure paths below set this flag; the finally block emits a
  // last-resort `error` if neither did (e.g. an exception thrown while
  // emitting the terminal event itself).
  let terminalEventSent = false;

  try {
    const result = await runTranslate({
      onDelta: (text) => {
        if (clientGone) return;
        writeSubstantiveEvent({ type: 'delta', text });
      },
      onStatus: (status) => {
        if (clientGone) return;
        writeSubstantiveEvent({ type: 'status', stage: status.stage, message: status.message });
      },
    });
    if (chargeId) settlePendingCharge(chargeId);
    persistPreview(result.html, result.reviewWarnings ?? []);
    if (!clientGone) {
      // US9: flush the settled result the moment translate+verifier finish.
      if (wantsChunkedFinal) {
        // The final HTML goes out as bounded `final` chunks with backpressure
        // honored, so bytes flow steadily while it drains and the terminal
        // `done` line itself stays tiny — it can't be a single multi-megabyte
        // write left racing an idle cut.
        writeSubstantiveEvent({
          type: 'status',
          stage: 'delivering',
          message: 'Delivering the translated pattern…',
        });
        for (let offset = 0; offset < result.html.length; offset += FINAL_HTML_CHUNK_CHARS) {
          if (clientGone) break;
          await writeEventFlushed({
            type: 'final',
            chunk: result.html.slice(offset, offset + FINAL_HTML_CHUNK_CHARS),
          });
        }
        if (!clientGone) {
          await writeEventFlushed({
            type: 'done',
            htmlChunked: true,
            usage: result.usage,
            reviewWarnings: result.reviewWarnings,
            cost,
            balance,
            ...previewFields(),
          });
        }
      } else {
        await writeEventFlushed({
          type: 'done',
          html: result.html,
          usage: result.usage,
          reviewWarnings: result.reviewWarnings,
          cost,
          balance,
          ...previewFields(),
        });
      }
    }
    terminalEventSent = true;
    res.end();
  } catch (err: any) {
    console.error('[translate] Error:', err);
    refundPreviewGrant();
    const newBalance = refund();
    const details = externalErrorDetails(err);
    if (!res.headersSent) {
      // Headers weren't flushed yet (rare — flushHeaders above runs before
      // translatePattern). Fall back to a regular JSON error.
      terminalEventSent = true;
      res.status(details.status).json({
        error: clientErrorMessage(details),
        code: details.code,
        balance: newBalance,
      });
      return;
    }
    // A failed stream always ends with an `error` event — never a `done` with
    // partial html — so the client can never mistake a failure for success.
    writeEvent({
      type: 'error',
      message: clientErrorMessage(details),
      code: details.code,
      status: details.status,
      balance: newBalance,
    });
    terminalEventSent = true;
    res.end();
  } finally {
    clearInterval(heartbeat);
    clearInterval(statusKeepalive);
    // Last-resort terminal event: no stream may ever close without `done` or
    // `error`. Reaching this means the paths above failed while emitting
    // their own terminal event, so keep the message generic.
    if (!terminalEventSent) {
      writeEvent({
        type: 'error',
        message: 'The translation was interrupted before it could finish. Please try again.',
        code: 'STREAM_INTERRUPTED',
        status: 500,
      });
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  }
  } finally {
    clearInterval(leaseHeartbeat);
    releaseTranslationLease(userSub, leaseId);
  }
});

export default router;
