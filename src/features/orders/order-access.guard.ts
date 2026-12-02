import {
  BadRequestException,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import type { Request } from 'express';
import type { CurrentUser } from '../../shared/current-user';
import { ERR } from '../../shared/errors';

@Injectable()
export class OrderAccessGuard extends AuthGuard('jwt-access') {
  handleRequest<TUser = CurrentUser | null>(
    err: unknown,
    user: CurrentUser | false | null,
    _info: unknown,
    context: ExecutionContext,
  ): TUser {
    const req = context.switchToHttp().getRequest<Request>();
    const authorization = req.headers.authorization;
    if (
      authorization !== undefined &&
      (!/^Bearer [^\s,]+$/i.test(authorization) ||
        err ||
        !user ||
        !Number.isSafeInteger(user.sub) ||
        user.sub < 1 ||
        !['user', 'admin'].includes(user.role))
    ) {
      throw new UnauthorizedException({ ...ERR.AUTH_REQUIRED });
    }
    if (Object.prototype.hasOwnProperty.call(req.query, 'phone')) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: '연락처는 요청 본문으로 보내세요.',
      });
    }
    return (user || null) as TUser;
  }
}
