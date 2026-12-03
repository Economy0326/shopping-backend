import { Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { invalidRefresh, type RefreshProof } from '../auth-session';

@Injectable()
export class JwtRefreshGuard extends AuthGuard('jwt-refresh') {
  handleRequest<TUser = RefreshProof>(
    err: unknown,
    user: TUser | false | null,
  ): TUser {
    if (err) {
      if (err instanceof UnauthorizedException) {
        throw err;
      }

      throw invalidRefresh();
    }

    if (!user) {
      throw invalidRefresh();
    }

    return user;
  }
}
