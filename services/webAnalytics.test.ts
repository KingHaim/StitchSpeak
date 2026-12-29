import { describe, expect, it } from 'vitest';
import { redactAccountToken } from './webAnalytics';

describe('redactAccountToken', () => {
  it.each(['verify-email', 'reset-password', 'accept-invite'])(
    'removes the account token from /%s page views',
    (path) => {
      const event = redactAccountToken({
        type: 'pageview',
        url: `https://stitchspeak.com/${path}?token=secret&utm_source=email`,
      });
      expect(event).toEqual({
        type: 'pageview',
        url: `https://stitchspeak.com/${path}?utm_source=email`,
      });
    },
  );

  it('leaves other page views unchanged', () => {
    const event = { type: 'pageview' as const, url: 'https://stitchspeak.com/?utm_source=instagram' };
    expect(redactAccountToken(event)).toBe(event);
  });
});
