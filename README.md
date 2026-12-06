
# StitchSpeak

StitchSpeak translates knitting pattern PDFs using localized terminology and includes a Gemini-powered assistant.

## Setup

### Frontend
1. `npm install`
2. Copy `.env.example` to `.env` and set `VITE_GOOGLE_CLIENT_ID` for Google sign-in.
3. `npm run dev`

### Server
1. `cd server && npm install`
2. Set environment variables: `GEMINI_API_KEY`, `OPENAI_API_KEY`, and `GOOGLE_CLIENT_ID` (same value as `VITE_GOOGLE_CLIENT_ID`).
3. `npm run dev`

All assisted features run through the Express server. Translation, chat, glossary lookup, and grading use Gemini; tech editing uses OpenAI. No API keys are exposed to the browser.

## Launch checklist

Frontend hosting (Vercel or GitHub Pages) needs:

- `VITE_GOOGLE_CLIENT_ID`
- `VITE_API_URL` pointing at the public Express server, for example `https://your-api.up.railway.app`

Server hosting needs:

- `NODE_ENV=production`
- `GEMINI_API_KEY`
- `OPENAI_API_KEY`
- `GOOGLE_CLIENT_ID` matching the frontend client ID
- `AUTH_SESSION_SECRET` with a long random value for email-account sessions
- `APP_URL` with the canonical frontend origin used in verification/reset links
- `RESEND_API_KEY` and `AUTH_EMAIL_FROM` for verification and password-reset delivery
- `FRONTEND_URL` with every public frontend origin, comma-separated
- `DATA_DIR` on a persistent volume
- `ADMIN_EMAILS` with the comma-separated Google accounts allowed to open `/admin`
- `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` when payments are live

Before switching real users on:

1. Rotate any local API keys that may have been shared outside your machine.
2. Confirm Google OAuth allows the production frontend origin.
3. Confirm the StitchSpeak Stripe webhook sends `checkout.session.completed` and `checkout.session.async_payment_succeeded` to `/api/stripe/webhook`.
4. Run `npm run check` in the repo root and `npm run build` in `server/`.
5. Open the deployed frontend and test sign-in, credit balance, checkout cancel/success, one small translation, glossary lookup, chat, history reload, and export.
6. Confirm `STRIPE_SECRET_KEY` is a live key for the Innovai account and Managed Payments is enabled in the Stripe Dashboard. Test-mode keys can create valid-looking checkout URLs but cannot accept production payments.

### Production operations

- Railway must mount its persistent volume at `/data` and set `DATA_DIR=/data`.
- Configure the Railway health check to use `/health/deep`; it verifies Gemini, OpenAI, OAuth,
  payments, webhook configuration, and both persistent stores.
- Enable automated Railway volume backups before accepting payments. Periodically
  test restoring `credits.db` and the pattern store into a non-production environment.
- The `Production health` GitHub Actions workflow checks `/health/deep` every 15
  minutes. Keep GitHub Actions failure notifications enabled for the repository.
- The same workflow checks `/health/payments`; verified webhook reconciliation
  failures trigger alerts for one hour without taking the API offline.
- The `CI` GitHub Actions workflow must pass before merging to `main`.

### Stripe Managed Payments setup

1. Accept Managed Payments in the Stripe Dashboard for the Innovai account. Stripe is the merchant of record.
2. Create a restricted key that can write Checkout Sessions and read PaymentIntents and Charges. Set it as `STRIPE_SECRET_KEY`.
3. Point a StitchSpeak-only webhook at `https://your-api.example.com/api/stripe/webhook` for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, and `charge.refunded`.
4. Set that endpoint's signing secret as `STRIPE_WEBHOOK_SECRET`.

The server creates hosted Checkout Sessions with `managed_payments.enabled` and one live price per credit pack. Credits are granted only when a verified webhook reports a paid session for that price.

## Stack

React 19, TypeScript, Vite, Tailwind CSS v4, Express, Google Gemini, OpenAI, Google Sign-In.
