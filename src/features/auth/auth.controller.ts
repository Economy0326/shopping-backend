import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  UseGuards,
  HttpCode,
  NotImplementedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ExtractJwt } from 'passport-jwt';
import { readRefreshCookie } from './auth.cookies';
import type { RefreshProof } from './auth-session';
import type { AccessJwtPayload } from './strategies/jwt-access.strategy';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { JwtAccessGuard } from './guards/jwt-access.guard';
import { JwtRefreshGuard } from './guards/jwt-refresh.guard';
import { User } from '../../shared/decorators/user.decorator';
import type { CurrentUser } from '../../shared/current-user';
import { OptionalJwtAccessGuard } from './guards/optional-jwt-access.guard';
import { ChangePasswordDto } from './dto/change-password.dto';

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('register')
  @HttpCode(200)
  async register(
    @Body() dto: RegisterDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.register(dto, res);
  }

  @Post('login')
  @HttpCode(200)
  async login(
    @Body() dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.login(dto, res);
  }

  @UseGuards(JwtAccessGuard)
  @Get('me')
  me(@User() user: CurrentUser) {
    return this.auth.me(user);
  }

  @UseGuards(OptionalJwtAccessGuard)
  @Post('logout')
  @HttpCode(200)
  async logout(
    @User() user: AccessJwtPayload | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.logout(
      user,
      ExtractJwt.fromAuthHeaderAsBearerToken()(req),
      readRefreshCookie(req),
      res,
    );
  }

  @UseGuards(JwtAccessGuard)
  @Post('change-password')
  @HttpCode(200)
  async changePassword(
    @User() user: CurrentUser,
    @Body() dto: ChangePasswordDto,
  ) {
    return this.auth.changePassword(user.sub, dto);
  }

  @Post(['password-reset/request', 'password-reset/confirm'])
  passwordRecoveryUnavailable() {
    throw new NotImplementedException({
      code: 'PASSWORD_RECOVERY_UNAVAILABLE',
      message: '이메일을 통한 비밀번호 재설정은 현재 제공하지 않습니다.',
    });
  }

  @UseGuards(JwtRefreshGuard)
  @Post('refresh')
  @HttpCode(200)
  async refresh(
    @User() proof: RefreshProof,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.refresh(proof, res);
  }
}
