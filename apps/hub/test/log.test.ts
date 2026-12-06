/** Log lines never carry an email address or a URL, whatever a library's error text quotes. */
import { describe, expect, it } from 'vitest';
import { errorText } from '../src/log.js';

describe('an error\'s text for a log line', () => {
  it('keeps the mailer\'s own errors as they are', () => {
    expect(errorText(new Error('email provider returned HTTP 422'))).toBe('email provider returned HTTP 422');
    expect(errorText('fetch failed')).toBe('fetch failed');
  });

  it('takes out addresses and URLs, and cuts the text to 200 characters', () => {
    expect(errorText(new Error('550 5.1.1 <jane.doe+billing@example.co.uk>: Recipient address rejected'))).toBe('550 5.1.1 <[address]>: Recipient address rejected');
    expect(errorText(new Error('to finance@acme.test, cfo@acme.test failed'))).toBe('to [address], [address] failed');
    expect(errorText(new Error('request to https://hooks.slack.com/services/T000/B000/secret failed, reason: timeout'))).toBe('request to [url] failed, reason: timeout');
    expect(errorText(new Error('connect postgres://hub:pw@db.internal:5432/hub refused'))).toBe('connect [url] refused');
    expect(errorText(new Error('x'.repeat(500)))).toHaveLength(200);
  });
});
