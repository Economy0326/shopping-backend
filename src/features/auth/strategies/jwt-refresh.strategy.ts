import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-jwt';
import type { Request } from 'express';
import { readRefreshCookie } from '../auth.cookies';
import {
  digestRefresh,
  invalidRefresh,
  refreshIdentity,
  type RefreshProof,
} from '../auth-session';

@Injectable()
export class JwtRefreshStrategy extends PassportStrategy(
  Strategy,
  'jwt-refresh',
) {
  constructor() {
    super({
      jwtFromRequest: readRefreshCookie,
      secretOrKey: process.env.JWT_REFRESH_SECRET!,
      algorithms: ['HS256'],
      passReqToCallback: true,
    });
  }

  validate(
    req: Request,
    payload: Parameters<typeof refreshIdentity>[0],
  ): RefreshProof {
    const token = readRefreshCookie(req);
    if (!token) throw invalidRefresh();
    return { ...refreshIdentity(payload), tokenHash: digestRefresh(token) };
  }
}
