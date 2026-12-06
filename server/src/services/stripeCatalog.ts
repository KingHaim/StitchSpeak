import { CREDIT_PACKS, type CreditPack } from './pricing.js';

/** Live StitchSpeak product on INNOVAI Studio S.L. (acct_1Q0A1JP9VzR6WBM9). */
export const STRIPE_PRODUCT_ID = 'prod_VlAJMB9DHDtQNp';

/**
 * Live one-time EUR prices for the credit packs. These are catalog identifiers,
 * not secrets. Env vars override them so a replaced price does not need a deploy.
 */
const DEFAULT_PRICE_IDS: Record<string, string> = {
  credits_7: 'price_1UjdyYP9VzR6WBM9oMMpbtrE',
  credits_10: 'price_1UjdyZP9VzR6WBM9O8QW2Gid',
  credits_25: 'price_1UjdyZP9VzR6WBM9Fl84NKWl',
  credits_50: 'price_1UjdyaP9VzR6WBM9IZ9FxeEn',
};

const PRICE_ENV: Record<string, string> = {
  credits_7: 'STRIPE_PRICE_CREDITS_7',
  credits_10: 'STRIPE_PRICE_CREDITS_10',
  credits_25: 'STRIPE_PRICE_CREDITS_25',
  credits_50: 'STRIPE_PRICE_CREDITS_50',
};

export function stripePriceIdForPack(packId: string): string | null {
  const envName = PRICE_ENV[packId];
  const override = envName ? process.env[envName]?.trim() : '';
  if (override) return override;
  return DEFAULT_PRICE_IDS[packId] ?? null;
}

export function stripeCatalogCoversPacks(packs: CreditPack[] = CREDIT_PACKS): boolean {
  return packs.every((pack) => Boolean(stripePriceIdForPack(pack.id)));
}
