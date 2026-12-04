import type { Request } from 'express';
import type { CorsOptionsCallback } from '@nestjs/common/interfaces/external/cors-options.interface';
import { browserCors } from './browser-origin';

const shop = 'https://shop.example.invalid';
const unrelated = 'https://other.example.invalid';

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    CORS_ORIGIN: shop,
    NODE_ENV: 'production',
  });
});
afterEach(() => jest.restoreAllMocks());

function decide(method: string, headers: Request['headers']) {
  const result = jest.fn<void, Parameters<CorsOptionsCallback>>();
  browserCors()({ method, headers } as Request, result);
  return result.mock.calls[0];
}

it('enables credentials and checkout headers for an exact origin', () => {
  const [error, options] = decide('OPTIONS', { origin: shop });
  expect(error).toBeNull();
  expect(options).toMatchObject({ credentials: true, origin: true });
  expect(options.allowedHeaders).toContain('idempotency-key');
});

it.each([
  { origin: unrelated },
  { origin: 'null' },
  { 'sec-fetch-site': 'cross-site' },
  { referer: unrelated + '/page' },
  { referer: 'unparseable' },
])('rejects a write with untrusted browser provenance', (headers) => {
  expect(decide('POST', headers)[0]).toMatchObject({ status: 403 });
});

it('preserves native clients, same-origin browser writes and trusted referers', () => {
  for (const headers of [
    {},
    { 'sec-fetch-site': 'same-origin' },
    { referer: shop + '/checkout' },
  ]) {
    expect(decide('POST', headers)[0]).toBeNull();
  }
});

it('requires deployment configuration before trusting a web origin in production', () => {
  delete process.env.CORS_ORIGIN;
  expect(decide('POST', { origin: 'http://localhost:3001' })[0]).toMatchObject({
    status: 403,
  });
  process.env.NODE_ENV = 'development';
  expect(decide('POST', { origin: 'http://localhost:3001' })[0]).toBeNull();
});
