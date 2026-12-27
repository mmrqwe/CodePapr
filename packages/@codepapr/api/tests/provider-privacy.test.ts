import { expect, it } from 'vitest';
import { connectionAddress, connectionErrorText } from '../src';

it('keeps route diagnostics while hiding sensitive query parameters and URL userinfo', () => {
  const target = 'https://staff:p%40ss@gateway.example/v1?tenant=staging&api_key=key%2Bvalue&token=one&token=two';
  const display = connectionAddress(target);
  const error = connectionErrorText('Rejected ' + target + ' p@ss key+value one two', target);
  for (const message of [display, error]) {
    expect(message).toContain('gateway.example/v1?tenant=staging');
    expect(message).not.toMatch(/staff|p%40ss|p@ss|key%2Bvalue|key\+value|one|two/);
  }
});

it('masks short keys, unknown headers, encoded secrets and JSON-escaped values without damaging labels', () => {
  const profile = {
    apiKey: 'q9r',
    extraHeaders: { 'x-project': 'red"blue', 'x-token': 'q9r-long', 'x-id': 'x' },
  };
  const raw = JSON.stringify({ error: { message: 'unexpected quota exceeded: x q9r q9r-long red"blue red%22blue' } });
  const safe = connectionErrorText(raw, profile);
  expect(JSON.parse(safe).error.message).toContain('unexpected quota exceeded');
  expect(safe).not.toMatch(/ q9r|-long|red|blue| x /);
  expect(connectionErrorText('other q9r', { apiKey: 'unrelated' })).toBe('other q9r');
});

it('supports invalid and relative endpoint settings without exposing sensitive query strings', () => {
  const target = '/v1?api-key=TEST_PRIVATE_VALUE';
  const message = connectionErrorText('Could not reach ' + target + ' token TEST_PRIVATE_VALUE', target);
  expect(message).toContain('Could not reach /v1');
  expect(message).not.toContain('TEST_PRIVATE_VALUE');
});
