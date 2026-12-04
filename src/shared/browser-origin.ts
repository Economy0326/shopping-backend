import { ForbiddenException } from '@nestjs/common';
import type { CorsOptionsDelegate } from '@nestjs/common/interfaces/external/cors-options.interface';
import type { Request } from 'express';

function trustedBrowserRequest(req: Request, origins: Set<string>) {
  const { origin, referer } = req.headers;
  if (origin !== undefined) return origins.has(origin);
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;

  const site = req.headers['sec-fetch-site'];
  if (site === 'same-origin') return true;
  // 브라우저 출처 헤더를 보내지 않는 서버 클라이언트도 허용한다.
  if (!referer) return site !== 'cross-site' && site !== 'same-site';
  try {
    return origins.has(new URL(referer).origin);
  } catch {
    return false;
  }
}

export function browserCors(): CorsOptionsDelegate<Request> {
  const defaultOrigin =
    process.env.NODE_ENV === 'production' ? '' : 'http://localhost:3001';
  const origins = new Set(
    (process.env.CORS_ORIGIN ?? defaultOrigin)
      .split(',')
      .map((entry) => entry.trim())
      .filter((origin) => /^https?:\/\//.test(origin)),
  );
  return (req, callback) => {
    if (!trustedBrowserRequest(req, origins)) {
      callback(new ForbiddenException('허용되지 않은 요청 출처입니다.'), {});
      return;
    }
    callback(null, {
      origin: Boolean(req.headers.origin),
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'x-silent-auth',
        'idempotency-key',
      ],
    });
  };
}
