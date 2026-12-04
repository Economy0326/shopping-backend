import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { hash } from 'bcryptjs';
import request from 'supertest';
import { refreshCookieName } from '../src/features/auth/auth.cookies';
import { PrismaService } from '../src/prisma/prisma.service';
import { checkoutApp } from './checkout-http.fixture';
import { queued } from './order-workflow.fixture';

jest.setTimeout(25000);

const db = new PrismaService();
let app: Awaited<ReturnType<typeof checkoutApp>>;
const auth = (path: string) =>
  request(app.getHttpServer()).post('/api/v1/auth/' + path);
const refresh = (cookie: string) => auth('refresh').set('Cookie', cookie);
const logout = (cookie: string) => auth('logout').set('Cookie', cookie);
const active = (userId: number) =>
  db.refreshSession.findMany({ where: { userId, revokedAt: null } });
const cookieOf = (res: request.Response) =>
  res.get('Set-Cookie')![0].split(';')[0];
const raw = (cookie: string) => cookie.slice(cookie.indexOf('=') + 1);

beforeAll(async () => {
  app = await checkoutApp();
  await app.listen(0, '127.0.0.1');
});
afterAll(async () => {
  await app?.close();
  await db.$disconnect();
});

async function account() {
  const credentials = {
    email: randomUUID() + '@example.invalid',
    password: randomUUID(),
  };
  const res = await auth('register').send(credentials);
  expect(res.status).toBe(200);
  const id: number = res.body.data.user.id;
  const access: string = res.body.data.accessToken;
  return { id, access, credentials, cookie: cookieOf(res) };
}

function checkDenied(res: request.Response) {
  expect(res.status).toBe(401);
  expect(res.get('Set-Cookie') === undefined).toBe(true);
  expect(res.body.data === undefined).toBe(true);
}

function expiredAccessFor(user: { id: number; access: string }) {
  const jwt = app.get(JwtService);
  const { sid } = jwt.decode(user.access);
  return jwt.sign(
    { sub: user.id, sid, type: 'access', role: 'user' },
    {
      secret: process.env.JWT_ACCESS_SECRET,
      expiresIn: -1,
    },
  );
}

async function race(
  userId: number,
  actions: (() => Promise<request.Response>)[],
) {
  const results = await queued(
    db,
    Prisma.sql`SELECT id FROM "User" WHERE id=${userId} FOR UPDATE`,
    actions,
  );
  return results as request.Response[];
}

it('rotates in the same second, persists only the full token digest and accepts only the latest cookie', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    const user = await account();
    const second = await refresh(user.cookie);
    expect(second.status).toBe(200);
    const nextCookie = cookieOf(second);
    const jwt = app.get(JwtService);
    const firstClaims = jwt.decode(raw(user.cookie));
    const nextClaims = jwt.decode(raw(nextCookie));
    expect(nextClaims.iat === firstClaims.iat).toBe(true);
    expect(nextClaims.type).toBe('refresh');
    expect(nextClaims.sid === firstClaims.sid).toBe(true);
    expect(
      typeof nextClaims.jti === 'string' && nextClaims.jti !== firstClaims.jti,
    ).toBe(true);
    expect(second.get('Set-Cookie')![0].includes('HttpOnly')).toBe(true);
    expect(JSON.stringify(second.body).includes(raw(nextCookie))).toBe(false);
    const rows = await active(user.id);
    expect(rows.length).toBe(1);
    expect(
      rows[0].tokenHash ===
        createHash('sha256').update(raw(nextCookie)).digest('hex'),
    ).toBe(true);
    checkDenied(await refresh(user.cookie));
    expect((await refresh(nextCookie)).status).toBe(200);
  } finally {
    clock.mockRestore();
  }
});

it('leaves the current session usable after malformed, missing or wrong-purpose credentials', async () => {
  const user = await account();
  checkDenied(await auth('refresh'));
  checkDenied(await refresh(refreshCookieName() + '=invalid'));
  checkDenied(await refresh(refreshCookieName() + '=' + user.access));
  expect((await refresh(user.cookie)).status).toBe(200);
});

it('requires a live database session as well as a valid refresh JWT', async () => {
  const user = await account();
  await db.refreshSession.updateMany({
    where: { userId: user.id },
    data: { expiresAt: new Date(0) },
  });
  checkDenied(await refresh(user.cookie));
});

it.each(['signature', 'expiry', 'purpose'])(
  'rejects an invalid refresh %s even with a matching stored digest',
  async (invalid) => {
    const user = await account();
    const [session] = await active(user.id);
    const token = app.get(JwtService).sign(
      {
        sub: user.id,
        sid: session.id,
        jti: randomUUID(),
        type: invalid === 'purpose' ? 'access' : 'refresh',
      },
      {
        secret:
          invalid === 'signature'
            ? randomUUID()
            : process.env.JWT_REFRESH_SECRET,
        expiresIn: invalid === 'expiry' ? -1 : 600,
      },
    );
    const tokenHash = createHash('sha256').update(token).digest('hex');
    await db.refreshSession.update({
      where: { id: session.id },
      data: { tokenHash },
    });
    checkDenied(await refresh(refreshCookieName() + '=' + token));
    const [unchanged] = await active(user.id);
    expect(unchanged.tokenHash === tokenHash).toBe(true);
  },
);

it('preserves the current token when the database rolls back rotation', async () => {
  const user = await account();
  const [before] = await active(user.id);
  await db.$executeRaw`CREATE FUNCTION fail_refresh_rotation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture rotation failure'; END $$`;
  try {
    await db.$executeRaw`CREATE TRIGGER fail_refresh_rotation AFTER UPDATE OF "tokenHash" ON "RefreshSession"
      FOR EACH ROW EXECUTE FUNCTION fail_refresh_rotation()`;
    const failed = await refresh(user.cookie);
    expect(failed.status).toBe(500);
    expect(failed.get('Set-Cookie') === undefined).toBe(true);
    const [after] = await active(user.id);
    expect(after.tokenHash === before.tokenHash).toBe(true);
    expect(after.updatedAt).toEqual(before.updatedAt);
  } finally {
    await db.$executeRaw`DROP TRIGGER IF EXISTS fail_refresh_rotation ON "RefreshSession"`;
    await db.$executeRaw`DROP FUNCTION fail_refresh_rotation()`;
  }
  expect((await refresh(user.cookie)).status).toBe(200);
});

it('requires login when the client loses the response after rotation commits', async () => {
  const user = await account();
  const [before] = await active(user.id);
  const url = new URL('/api/v1/auth/refresh', await app.getUrl());
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(
      url,
      { method: 'POST', headers: { Cookie: user.cookie } },
      (res) => {
        // 서버가 응답한 뒤 브라우저에 쿠키를 저장하기 전에 연결을 끊는다.
        res.destroy();
        resolve(res.statusCode);
      },
    );
    req.once('error', reject);
    req.end();
  });
  expect(status).toBe(200);
  const [committed] = await active(user.id);
  expect(
    committed.id === before.id && committed.tokenHash !== before.tokenHash,
  ).toBe(true);
  checkDenied(await refresh(user.cookie));
  expect((await active(user.id))[0].tokenHash === committed.tokenHash).toBe(
    true,
  );
  const login = await auth('login').send(user.credentials);
  expect(login.status).toBe(200);
  expect((await refresh(cookieOf(login))).status).toBe(200);
});

it('allows only one of two blocked HTTP refreshes to rotate the same cookie', async () => {
  const user = await account();
  const call = async () => await refresh(user.cookie);
  const [first, second] = await race(user.id, [call, call]);
  expect(first.status).toBe(200);
  checkDenied(second);
  expect((await active(user.id)).length).toBe(1);
  expect((await refresh(cookieOf(first))).status).toBe(200);
});

it.each([true, false])(
  'revokes the whole login session across rotation with logout first %s',
  async (logoutFirst) => {
    const user = await account();
    const expired = expiredAccessFor(user);
    const quit = async () =>
      await logout(user.cookie).set('Authorization', 'Bearer ' + expired);
    const renew = async () => await refresh(user.cookie);
    const [first, second] = await race(
      user.id,
      logoutFirst ? [quit, renew] : [renew, quit],
    );
    expect(first.status).toBe(200);
    const quitResponse = logoutFirst ? first : second;
    expect(quitResponse.status).toBe(200);
    expect(
      quitResponse.get('Set-Cookie')![0].startsWith(refreshCookieName() + '=;'),
    ).toBe(true);
    if (logoutFirst) checkDenied(second);
    else checkDenied(await refresh(cookieOf(first)));
    checkDenied(await refresh(user.cookie));
    expect((await active(user.id)).length).toBe(0);
  },
);

it('keeps only the last simultaneous login and ignores logout for an earlier login', async () => {
  const user = await account();
  const login = async () => await auth('login').send(user.credentials);
  const [first, second] = await race(user.id, [login, login]);
  expect([first.status, second.status]).toEqual([200, 200]);
  expect((await active(user.id)).length).toBe(1);
  checkDenied(await refresh(cookieOf(first)));
  expect(
    (await logout(user.cookie).set('Authorization', 'Bearer ' + user.access))
      .status,
  ).toBe(200);
  expect((await refresh(cookieOf(second))).status).toBe(200);
});

it('can log out the named session with its access bearer alone', async () => {
  const user = await account();
  expect(
    (await auth('logout').set('Authorization', 'Bearer ' + user.access)).status,
  ).toBe(200);
  checkDenied(await refresh(user.cookie));
  expect((await auth('logout')).status).toBe(200);
});

it('gives an expired bearer alone no logout authority or protected access', async () => {
  const user = await account();
  const bearer = 'Bearer ' + expiredAccessFor(user);
  expect((await auth('logout').set('Authorization', bearer)).status).toBe(200);
  const me = await request(app.getHttpServer())
    .get('/api/v1/auth/me')
    .set('Authorization', bearer);
  expect(me.status).toBe(401);
  expect((await refresh(user.cookie)).status).toBe(200);
});

it('preserves both accounts when an expired bearer accompanies another account’s cookie', async () => {
  const previous = await account();
  const current = await account();
  const response = await logout(current.cookie).set(
    'Authorization',
    'Bearer ' + expiredAccessFor(previous),
  );
  expect(response.status).toBe(200);
  expect(response.get('Set-Cookie') === undefined).toBe(true);
  expect((await refresh(previous.cookie)).status).toBe(200);
  expect((await refresh(current.cookie)).status).toBe(200);
});

it.each(['same account', 'other account'])(
  'preserves a newer cookie when a stale tab logs out (%s)',
  async (scenario) => {
    const previous = await account();
    let currentCookie: string;
    if (scenario === 'same account') {
      const login = await auth('login').send(previous.credentials);
      expect(login.status).toBe(200);
      currentCookie = cookieOf(login);
    } else {
      currentCookie = (await account()).cookie;
    }
    const response = await logout(currentCookie).set(
      'Authorization',
      'Bearer ' + previous.access,
    );
    expect(response.status).toBe(200);
    expect(response.get('Set-Cookie') === undefined).toBe(true);
    checkDenied(await refresh(previous.cookie));
    expect((await refresh(currentCookie)).status).toBe(200);
  },
);

it('enforces the current admin role on requests with a previously issued access token', async () => {
  const user = await account();
  await db.user.update({ where: { id: user.id }, data: { role: 'admin' } });
  const login = await auth('login').send(user.credentials);
  expect(login.status).toBe(200);
  const bearer = 'Bearer ' + login.body.data.accessToken;
  const list = () =>
    request(app.getHttpServer())
      .get('/api/v1/admin/orders')
      .set('Authorization', bearer);
  expect((await list()).status).toBe(200);
  await db.user.update({ where: { id: user.id }, data: { role: 'user' } });
  const denied = await list();
  expect(denied.status).toBe(403);
  expect(denied.body.error.code).toBe('ADMIN_ONLY');
  const me = await request(app.getHttpServer())
    .get('/api/v1/auth/me')
    .set('Authorization', bearer);
  expect(me.body.data.role).toBe('user');
});

it('requires re-login for a bcrypt-era session and preserves existing account and order rows', async () => {
  const credentials = {
    email: randomUUID() + '@example.invalid',
    password: randomUUID(),
  };
  const user = await db.user.create({
    data: {
      email: credentials.email,
      password: await hash(credentials.password, 10),
      displayName: 'fixture',
    },
  });
  const old = app.get(JwtService).sign(
    { sub: user.id, tokenId: randomUUID() },
    {
      secret: process.env.JWT_REFRESH_SECRET,
      expiresIn: 600,
    },
  );
  const oldCookie = refreshCookieName() + '=' + old;
  const row = await db.refreshSession.create({
    data: {
      userId: user.id,
      tokenHash: await hash(old, 10),
      expiresAt: new Date(Date.now() + 600_000),
    },
  });
  const order = await db.order.create({
    data: {
      id: randomUUID(),
      userId: user.id,
      expiresAt: new Date(),
      receiverName: 'fixture',
      receiverPhone: '01000000000',
      zip: '0',
      address1: 'fixture',
      address2: '',
    },
  });
  checkDenied(await refresh(oldCookie));
  const login = await auth('login').send(credentials);
  expect(login.status).toBe(200);
  expect((await active(user.id)).length).toBe(1);
  expect(
    (await db.refreshSession.findUniqueOrThrow({ where: { id: row.id } }))
      .revokedAt !== null,
  ).toBe(true);
  checkDenied(await refresh(oldCookie));
  expect((await refresh(cookieOf(login))).status).toBe(200);
  expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toEqual(
    order,
  );
  const preserved = await db.user.findUniqueOrThrow({ where: { id: user.id } });
  expect(preserved.password === user.password).toBe(true);
  expect(preserved.displayName).toBe(user.displayName);
});
