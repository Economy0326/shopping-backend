import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  ExtractJwt,
  Strategy,
  type StrategyOptionsWithoutRequest,
} from 'passport-jwt';

export type AccessJwtPayload = {
  sub: number;
  email: string;
  role: 'user' | 'admin';
  type?: 'access';
  sid?: string;
};

@Injectable()
export class JwtAccessStrategy extends PassportStrategy(
  Strategy,
  'jwt-access',
) {
  constructor(private readonly prisma: PrismaService) {
    const options: StrategyOptionsWithoutRequest = {
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: process.env.JWT_ACCESS_SECRET!,
      algorithms: ['HS256'],
    };

    super(options);
  }

  async validate(payload: AccessJwtPayload): Promise<AccessJwtPayload> {
    if (
      (payload.type !== undefined && payload.type !== 'access') ||
      !Number.isSafeInteger(payload.sub) ||
      payload.sub <= 0 ||
      (payload.role !== 'user' && payload.role !== 'admin')
    )
      throw new UnauthorizedException();
    if (payload.role === 'admin') {
      const current = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: { role: true },
      });
      if (!current) throw new UnauthorizedException();
      return { ...payload, role: current.role };
    }
    return payload;
  }
}
