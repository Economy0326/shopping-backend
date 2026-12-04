import { UnauthorizedException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { ERR } from '../../shared/errors';

export type SessionIdentity = { sub: number; sid: string };
export type RefreshProof = SessionIdentity & { tokenHash: string };

export function invalidRefresh() {
  return new UnauthorizedException({
    ...ERR.AUTH_REFRESH_INVALID,
    details: {},
  });
}

export function refreshIdentity(payload: {
  sub?: unknown;
  sid?: unknown;
  type?: unknown;
  jti?: unknown;
  exp?: unknown;
}): SessionIdentity {
  if (
    payload.type !== 'refresh' ||
    typeof payload.sub !== 'number' ||
    !Number.isSafeInteger(payload.sub) ||
    payload.sub <= 0 ||
    typeof payload.sid !== 'string' ||
    !payload.sid ||
    typeof payload.jti !== 'string' ||
    !payload.jti ||
    typeof payload.exp !== 'number'
  )
    throw invalidRefresh();
  return { sub: payload.sub, sid: payload.sid };
}

export function digestRefresh(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export async function lockAuthUser(
  tx: Prisma.TransactionClient,
  userId: number,
) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
}

export function revokeRefreshSessions(
  tx: Prisma.TransactionClient,
  userId: number,
) {
  return tx.refreshSession.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
