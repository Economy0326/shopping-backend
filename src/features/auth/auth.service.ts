import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { Response } from 'express';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import {
  digestRefresh,
  invalidRefresh,
  lockAuthUser,
  refreshIdentity,
  revokeRefreshSessions,
  type RefreshProof,
  type SessionIdentity,
} from './auth-session';
import type { AccessJwtPayload } from './strategies/jwt-access.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ERR } from '../../shared/errors';
import { setRefreshCookie, clearRefreshCookie } from './auth.cookies';
import { ChangePasswordDto } from './dto/change-password.dto';

// type은 클래스 밖에서 선언
type SessionUser = { id: number; email: string; role: 'user' | 'admin' };
type PasswordResetPayload = {
  sub: number;
  type: 'pw-reset';
};

// "15m", "14d" 같은 env 값을 seconds(number)로 변환
function parseExpiresToSeconds(input: string | undefined, fallbackSec: number) {
  if (!input) return fallbackSec;
  const m = input.trim().match(/^(\d+)\s*([smhd])$/i);
  if (!m) return fallbackSec;

  const n = Number(m[1]);
  const u = m[2].toLowerCase();
  const mul =
    u === 's' ? 1 : u === 'm' ? 60 : u === 'h' ? 3600 : u === 'd' ? 86400 : 1;

  return n * mul;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
  ) {}

  private async signAccess(user: SessionUser, sid: string) {
    const payload: AccessJwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      type: 'access',
      sid,
    };
    const expiresInSec = parseExpiresToSeconds(
      process.env.ACCESS_EXPIRES_IN,
      15 * 60,
    );

    return this.jwt.signAsync(payload, {
      secret: process.env.JWT_ACCESS_SECRET!,
      expiresIn: expiresInSec,
    });
  }

  private async signRefresh(userId: number, sid: string) {
    const expiresInSec = parseExpiresToSeconds(
      process.env.REFRESH_EXPIRES_IN,
      14 * 86400,
    );

    const exp = Math.floor(Date.now() / 1000) + expiresInSec;
    const token = await this.jwt.signAsync(
      {
        sub: userId,
        type: 'refresh',
        sid,
        jti: randomUUID(),
        exp,
      },
      {
        secret: process.env.JWT_REFRESH_SECRET!,
      },
    );
    return {
      token,
      expiresAt: new Date(exp * 1000),
      tokenHash: digestRefresh(token),
    };
  }

  private async startSession(tx: Prisma.TransactionClient, user: SessionUser) {
    const sid = randomUUID();
    const refresh = await this.signRefresh(user.id, sid);
    const accessToken = await this.signAccess(user, sid);
    await revokeRefreshSessions(tx, user.id);
    await tx.refreshSession.create({
      data: {
        id: sid,
        userId: user.id,
        tokenHash: refresh.tokenHash,
        expiresAt: refresh.expiresAt,
      },
    });
    return {
      refreshToken: refresh.token,
      result: { accessToken, user: { id: user.id, role: user.role } },
    };
  }

  private async revokeAllRefreshSessions(userId: number) {
    await this.prisma.refreshSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async register(dto: RegisterDto, res: Response) {
    const exist = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });
    if (exist) {
      throw new HttpException(
        { ...ERR.AUTH_EMAIL_EXISTS, details: {} },
        HttpStatus.CONFLICT,
      );
    }

    const pwHash = await bcrypt.hash(dto.password, 10);
    const session = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: { email: dto.email, password: pwHash, role: 'user' },
        select: { id: true, email: true, role: true },
      });
      return this.startSession(tx, user);
    });
    setRefreshCookie(res, session.refreshToken);
    return session.result;
  }

  async login(dto: LoginDto, res: Response) {
    const candidate = await this.prisma.user.findUnique({
      where: { email: dto.email },
      select: { id: true },
    });

    const invalidCredentials = () =>
      new HttpException(
        { ...ERR.AUTH_INVALID_CREDENTIALS, details: {} },
        HttpStatus.UNAUTHORIZED,
      );
    if (!candidate) throw invalidCredentials();

    const session = await this.prisma.$transaction(async (tx) => {
      await lockAuthUser(tx, candidate.id);
      const user = await tx.user.findUnique({
        where: { id: candidate.id, email: dto.email },
        select: { id: true, email: true, role: true, password: true },
      });
      if (!user || !(await bcrypt.compare(dto.password, user.password))) {
        throw invalidCredentials();
      }
      return this.startSession(tx, user);
    });
    setRefreshCookie(res, session.refreshToken);
    return session.result;
  }

  me(payload: { sub: number; email: string; role: 'user' | 'admin' }) {
    return { id: payload.sub, email: payload.email, role: payload.role };
  }

  async refresh(proof: RefreshProof, res: Response) {
    const session = await this.prisma.$transaction(async (tx) => {
      await lockAuthUser(tx, proof.sub);
      const next = await this.signRefresh(proof.sub, proof.sid);
      const rotated = await tx.refreshSession.updateMany({
        where: {
          id: proof.sid,
          userId: proof.sub,
          tokenHash: proof.tokenHash,
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { tokenHash: next.tokenHash, expiresAt: next.expiresAt },
      });
      if (rotated.count !== 1) throw invalidRefresh();
      const user = await tx.user.findUniqueOrThrow({
        where: { id: proof.sub },
        select: { id: true, email: true, role: true },
      });
      return {
        refreshToken: next.token,
        accessToken: await this.signAccess(user, proof.sid),
      };
    });
    setRefreshCookie(res, session.refreshToken);
    return { accessToken: session.accessToken };
  }

  async logout(
    access: AccessJwtPayload | undefined,
    cookie: string | null,
    res: Response,
  ) {
    let cookieIdentity: SessionIdentity | undefined;
    if (cookie) {
      try {
        cookieIdentity = refreshIdentity(
          await this.jwt.verifyAsync(cookie, {
            secret: process.env.JWT_REFRESH_SECRET!,
            algorithms: ['HS256'],
          }),
        );
      } catch {
        // 쿠키로 세션을 확인할 수 없으면 검증된 access 토큰을 사용한다.
      }
    }
    // 다른 탭이 로그인하면 쿠키와 이 요청의 access 토큰이 서로 다른 세션일 수 있다.
    const preserveCookie =
      access &&
      cookieIdentity &&
      (access.sub !== cookieIdentity.sub || access.sid !== cookieIdentity.sid);
    const accessIdentity = access?.sid
      ? { sub: access.sub, sid: access.sid }
      : undefined;
    const identity =
      accessIdentity ?? (preserveCookie ? undefined : cookieIdentity);
    if (identity) {
      const { sub, sid } = identity;
      await this.prisma.$transaction(async (tx) => {
        await lockAuthUser(tx, sub);
        // 갱신은 같은 행을 사용하고 다시 로그인하면 별도 행을 만든다.
        await tx.refreshSession.updateMany({
          where: { id: sid, userId: sub, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      });
    }
    if (!preserveCookie) clearRefreshCookie(res);
    return true;
  }

  // -------------------------
  // Password management
  // -------------------------
  async changePassword(userId: number, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, password: true },
    });
    if (!user)
      throw new HttpException(
        { ...ERR.NOT_FOUND, details: {} },
        HttpStatus.NOT_FOUND,
      );

    const ok = await bcrypt.compare(dto.currentPassword, user.password);
    if (!ok)
      throw new HttpException(
        { ...ERR.AUTH_INVALID_CREDENTIALS, details: {} },
        HttpStatus.UNAUTHORIZED,
      );

    const newHash = await bcrypt.hash(dto.newPassword, 10);

    await this.prisma.user.update({
      where: { id: userId },
      data: { password: newHash },
    });

    // 비번 변경 시 모든 refresh 세션 폐기
    await this.revokeAllRefreshSessions(userId);

    return true;
  }

  async passwordResetRequest(email: string) {
    // Always succeed to avoid user enumeration
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true },
    });
    if (!user) return true;

    const expiresInSec = parseExpiresToSeconds(
      process.env.PW_RESET_EXPIRES_IN,
      60 * 60,
    ); // default 1h
    const token = await this.jwt.signAsync(
      { sub: user.id, type: 'pw-reset' },
      {
        secret: process.env.JWT_PASSWORD_RESET_SECRET!,
        expiresIn: expiresInSec,
      },
    );

    return true;
  }

  async passwordResetConfirm(
    token: string,
    newPassword: string,
    res: Response,
  ) {
    try {
      const payload = await this.jwt.verifyAsync<PasswordResetPayload>(token, {
        secret: process.env.JWT_PASSWORD_RESET_SECRET!,
      });
      if (!payload || payload.type !== 'pw-reset' || !payload.sub) {
        throw new Error('invalid token');
      }

      const userId = Number(payload.sub);
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true },
      });
      if (!user) throw new Error('user not found');

      const newHash = await bcrypt.hash(newPassword, 10);
      await this.prisma.user.update({
        where: { id: userId },
        data: { password: newHash },
      });

      // ✅ reset 성공 시 refresh cookie clear + 모든 세션 revoke
      clearRefreshCookie(res);
      await this.revokeAllRefreshSessions(userId);

      return true;
    } catch {
      throw new HttpException(
        { ...ERR.INVALID_TOKEN, details: {} },
        HttpStatus.BAD_REQUEST,
      );
    }
  }
}
