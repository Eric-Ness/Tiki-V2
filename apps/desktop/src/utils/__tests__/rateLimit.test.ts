import { expect, it } from 'vitest';
import { severityFor } from '../rateLimit';

it('grades a rate-limit bucket by the share that is left', () => {
  expect(severityFor(5000, 5000)).toBe('healthy');
  expect(severityFor(2500, 5000)).toBe('healthy');
  expect(severityFor(2499, 5000)).toBe('warn');
  expect(severityFor(500, 5000)).toBe('warn');
  expect(severityFor(499, 5000)).toBe('critical');
  expect(severityFor(0, 0)).toBe('unknown');
});
