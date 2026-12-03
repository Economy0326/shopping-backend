import { randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { compare } from 'bcryptjs';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { checkoutApp } from './checkout-http.fixture';
import { queued } from './order-workflow.fixture';

jest.setTimeout(25000);

const db = new PrismaService();
let app: Awaited<ReturnType<typeof checkoutApp>>;
const auth = (endpoint: string) => request(app.getHttpServer()).post('/api/v1/auth/' + endpoint);

beforeAll(async () => { app = await checkoutApp(); await app.listen(0, '127.0.0.1'); });
afterAll(async () => { await app?.close(); await db.$disconnect(); });

async function account() {
  const email = randomUUID() + '@example.invalid';
  const password = randomUUID();
  const res = await auth('register').send({ email, password });
  expect(res.status).toBe(200);
  const id: number = res.body.data.user.id;
  const access: string = res.body.data.accessToken;
  const cookie = res.get('Set-Cookie')![0].split(';')[0];
  return {
    id, email, password, cookie,
    me: () => request(app.getHttpServer()).get('/api/v1/auth/me').set('Authorization', 'Bearer ' + access),
    change: (currentPassword: string, newPassword: string) =>
      auth('change-password').set('Authorization', 'Bearer ' + access).send({ currentPassword, newPassword }),
    active: () => db.refreshSession.count({ where: { userId: id, revokedAt: null } }),
    hash: async () => (await db.user.findUniqueOrThrow({ where: { id }, select: { password: true } })).password,
  };
}

it('changes only the verified password and revokes its existing refresh session', async () => {
  const user = await account();
  const next = randomUUID();
  expect((await user.change(randomUUID(), next)).status).toBe(401);
  expect(await compare(user.password, await user.hash())).toBe(true);
  expect(await user.active()).toBe(1);
  expect((await user.change(user.password, next)).status).toBe(200);
  expect(await compare(next, await user.hash())).toBe(true);
  expect(await user.active()).toBe(0);
  expect((await user.me()).status).toBe(200);
  expect((await auth('refresh').set('Cookie', user.cookie)).status).toBe(401);
  expect((await auth('login').send({ email: user.email, password: next })).status).toBe(200);
});

it('rolls back password and session changes when revocation fails', async () => {
  const user = await account();
  const before = await user.hash();
  await db.$executeRaw`CREATE FUNCTION fail_password_revocation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture revocation failure'; END $$`;
  try {
    await db.$executeRaw`CREATE TRIGGER fail_password_revocation BEFORE UPDATE OF "revokedAt" ON "RefreshSession"
      FOR EACH ROW EXECUTE FUNCTION fail_password_revocation()`;
    expect((await user.change(user.password, randomUUID())).status).toBe(500);
    expect(await user.hash() === before).toBe(true);
    expect(await user.active()).toBe(1);
  } finally {
    await db.$executeRaw`DROP TRIGGER IF EXISTS fail_password_revocation ON "RefreshSession"`;
    await db.$executeRaw`DROP FUNCTION fail_password_revocation()`;
  }
  expect((await auth('refresh').set('Cookie', user.cookie)).status).toBe(200);
});

it.each([true, false])('serializes password change with refresh, change first %s', async changeFirst => {
  const user = await account();
  const next = randomUUID();
  const change = async () => await user.change(user.password, next);
  const refresh = async () => await auth('refresh').set('Cookie', user.cookie);
  const results = await queued(db, Prisma.sql`SELECT id FROM "User" WHERE id=${user.id} FOR UPDATE`,
    changeFirst ? [change, refresh] : [refresh, change]);
  const responses = results as request.Response[];
  expect(responses.map(r => r.status)).toEqual(changeFirst ? [200, 401] : [200, 200]);
  expect(await compare(next, await user.hash())).toBe(true);
  expect(await user.active()).toBe(0);
  if (!changeFirst) {
    const rotated = responses[0].get('Set-Cookie')![0].split(';')[0];
    expect((await auth('refresh').set('Cookie', rotated)).status).toBe(401);
  }
});

it('reports recovery as unavailable for existing and unknown accounts and leaves credentials intact', async () => {
  const user = await account();
  const before = await user.hash();
  for (const email of [user.email, randomUUID() + '@example.invalid']) {
    const res = await auth('password-reset/request').send({ email });
    expect(res.status).toBe(501);
    expect(res.body.error.code).toBe('PASSWORD_RECOVERY_UNAVAILABLE');
    expect(JSON.stringify(res.body).includes(email)).toBe(false);
  }
  const legacyToken = app.get(JwtService).sign({ sub: user.id, type: 'pw-reset' }, {
    secret: process.env.JWT_PASSWORD_RESET_SECRET, expiresIn: 60,
  });
  const res = await auth('password-reset/confirm').send({ token: legacyToken, newPassword: randomUUID() });
  expect(res.status).toBe(501);
  expect(res.body.error.code).toBe('PASSWORD_RECOVERY_UNAVAILABLE');
  expect(res.get('Set-Cookie')).toBeUndefined();
  expect(await user.hash() === before).toBe(true);
  expect(await user.active()).toBe(1);
});
