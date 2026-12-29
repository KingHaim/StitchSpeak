import type { BeforeSendEvent } from '@vercel/analytics/react';

/**
 * Password-reset, email-verification and invite links carry a live account
 * token in the query string, and Web Analytics reports the full page URL.
 */
export function redactAccountToken(event: BeforeSendEvent): BeforeSendEvent {
  const url = new URL(event.url);
  if (!url.searchParams.has('token')) return event;
  url.searchParams.delete('token');
  return { ...event, url: url.toString() };
}
