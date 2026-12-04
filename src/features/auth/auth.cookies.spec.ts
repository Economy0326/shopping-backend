import type { Response } from 'express';
import { clearRefreshCookie, setRefreshCookie } from './auth.cookies';

afterEach(() => jest.restoreAllMocks());

it.each([
  ['production', 'lax', 'false', true],
  ['development', 'none', 'false', true],
  ['development', 'strict', 'true', true],
  ['development', 'lax', 'false', false],
])(
  'uses consistent refresh-cookie attributes when setting and clearing (%s, %s)',
  (env, sameSite, setting, secure) => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: String(env),
      COOKIE_SAMESITE: String(sameSite),
      COOKIE_SECURE: String(setting),
      COOKIE_DOMAIN: '',
      REFRESH_EXPIRES_IN: '1h',
      REFRESH_COOKIE_NAME: 'fixture',
    });
    const res = { cookie: jest.fn(), clearCookie: jest.fn() };
    setRefreshCookie(res as unknown as Response, 'fixture');
    clearRefreshCookie(res as unknown as Response);
    const attributes = {
      httpOnly: true,
      sameSite,
      secure,
      domain: undefined,
      path: '/',
    };
    expect(res.cookie).toHaveBeenCalledWith('fixture', 'fixture', {
      ...attributes,
      maxAge: 3_600_000,
    });
    expect(res.clearCookie).toHaveBeenCalledWith('fixture', attributes);
  },
);
