import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../src/prisma/prisma.service';
import { checkoutApp, checkoutBody } from './checkout-http.fixture';
import { admin, product, phone } from './order-workflow.fixture';

const db = new PrismaService();
let app: Awaited<ReturnType<typeof checkoutApp>>;
let member: { id: number; token: string };
let other: { id: number; token: string };
const orderPath = '/api/v1/orders';
const http = () => request(app.getHttpServer());

async function account() {
  const res = await http()
    .post('/api/v1/auth/register')
    .send({ email: randomUUID() + '@example.invalid', password: randomUUID() });
  expect(res.status).toBe(200);
  return { id: res.body.data.user.id, token: res.body.data.accessToken };
}

beforeAll(async () => {
  app = await checkoutApp();
  member = await account();
  other = await account();
});
afterAll(async () => {
  await app?.close();
  await db.$disconnect();
});

async function placed(owner?: typeof member) {
  const p = await product(db, 2);
  const body = checkoutBody(p.productId);
  body.receiver.phone = '010-0000 0000';
  const req = http().post(orderPath);
  if (owner) req.set('Authorization', 'Bearer ' + owner.token);
  const res = await req.send(body);
  expect(res.status).toBe(200);
  const id: string = res.body.data.id;
  expect(id).toMatch(/^O-[0-9a-f-]{36}$/i);
  const read = async () => ({
    order: await db.order.findUniqueOrThrow({
      where: { id },
      select: { status: true, userId: true, receiverPhone: true },
    }),
    stock: (
      await db.productVariant.findUniqueOrThrow({ where: { id: p.variantId } })
    ).stock,
    returns: await db.return.count({ where: { orderId: id } }),
    refunds: await db.refundLog.count({ where: { orderId: id } }),
    orders: await db.order.count({
      where: { items: { some: { productId: p.productId } } },
    }),
  });
  expect(await read()).toMatchObject({
    order: { userId: owner?.id ?? null, receiverPhone: phone },
    stock: 1,
    orders: 1,
    returns: 0,
    refunds: 0,
  });
  return { id, read };
}

it('accepts a delivered guest return with contact in the body', async () => {
  const f = await placed();
  await admin(db).deposit(f.id);
  await admin(db).ship(f.id, { carrier: 'KOREA_POST', trackingNo: 'test' });
  await admin(db).deliver(f.id);
  const res = await http()
    .post(orderPath + '/' + f.id + '/return-request')
    .send({ phone, reason: 'fixture', memo: 'keep' });
  console.info('guest return body', res.status, res.body.error?.code);
  expect(res.status).toBe(200);
  expect(await f.read()).toMatchObject({
    order: { status: 'DELIVERED' },
    returns: 1,
    refunds: 0,
    stock: 1,
  });
  expect(
    await db.return.findUniqueOrThrow({ where: { orderId: f.id } }),
  ).toMatchObject({ reason: 'fixture', memo: 'keep' });
});

it('rejects invalid credentials before creating orders or reserving inventory', async () => {
  const p = await product(db, 4);
  const body = checkoutBody(p.productId);
  const signed = app.get(JwtService);
  const claims = { sub: member.id, role: 'user' };
  const expired = signed.sign(claims, {
    secret: process.env.JWT_ACCESS_SECRET,
    expiresIn: -1,
  });
  const wrongSignature = signed.sign(claims, { secret: randomUUID() });
  for (const header of [
    'Bearer ' + expired,
    'Bearer ' + wrongSignature,
    'Bearer invalid',
    'Basic invalid',
    '',
  ]) {
    const res = await http()
      .post(orderPath)
      .set('Authorization', header)
      .send(body);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTH_REQUIRED');
    expect(JSON.stringify(res.body)).not.toContain(phone);
    if (header) expect(JSON.stringify(res.body)).not.toContain(header.split(' ').at(-1));
  }
  expect(
    await db.order.count({
      where: { items: { some: { productId: p.productId } } },
    }),
  ).toBe(0);
  expect(
    (await db.productVariant.findUniqueOrThrow({ where: { id: p.variantId } }))
      .stock,
  ).toBe(4);
});

it('checks membership and ownership at each order transition', async () => {
  const f = await placed(member);
  const path = orderPath + '/' + f.id;
  const foreign = 'Bearer ' + other.token;
  const denied = async (
    status: 'AWAITING_DEPOSIT' | 'SHIPPED' | 'DELIVERED',
    action: string,
  ) => {
    const before = await f.read();
    expect(before.order.status).toBe(status);
    const payload =
      action === 'return-request' ? { phone, reason: 'fixture' } : { phone };
    for (const header of [undefined, foreign]) {
      const req = http().post(path + '/' + action);
      if (header) req.set('Authorization', header);
      expect((await req.send(payload)).status).toBe(403);
    }
    expect(await f.read()).toEqual(before);
  };
  expect(
    (
      await http()
        .get(path)
        .set('Authorization', 'Bearer ' + member.token)
    ).status,
  ).toBe(200);
  expect((await http().get(path).set('Authorization', foreign)).status).toBe(
    403,
  );
  expect(
    (
      await http()
        .post(orderPath + '/guest/lookup')
        .send({ orderId: f.id, phone })
    ).status,
  ).toBe(403);
  expect(
    (
      await http()
        .post('/api/v1/admin/orders/' + f.id + '/deposit-confirm')
        .set('Authorization', foreign)
    ).status,
  ).toBe(403);
  await denied('AWAITING_DEPOSIT', 'cancel-request');
  await admin(db).deposit(f.id);
  await admin(db).ship(f.id, { carrier: 'KOREA_POST', trackingNo: 'test' });
  await denied('SHIPPED', 'confirm');
  expect(
    (
      await http()
        .post(path + '/confirm')
        .set('Authorization', 'Bearer ' + member.token)
        .send({})
    ).status,
  ).toBe(200);
  await denied('DELIVERED', 'return-request');
  expect(
    (
      await http()
        .post(path + '/return-request')
        .set('Authorization', 'Bearer ' + member.token)
        .send({ reason: 'fixture' })
    ).status,
  ).toBe(200);
});

it('checks guest contact on reads and writes and never echoes query contact', async () => {
  const f = await placed();
  const path = orderPath + '/' + f.id;
  const wrong = '01011111111';
  const notFound = await http()
    .get('/api/v1/missing-route')
    .query({ phone: wrong });
  expect(notFound.status).toBe(404);
  expect(JSON.stringify(notFound.body)).not.toContain(wrong);
  // 기존 주문에 남은 서식은 일괄 변환 없이 비교한다.
  await db.order.update({
    where: { id: f.id },
    data: { receiverPhone: '010-0000-0000' },
  });
  expect(
    (
      await http()
        .post(orderPath + '/guest/lookup')
        .send({ orderId: f.id, phone: '010 0000 0000' })
    ).status,
  ).toBe(200);
  const check = async (action: string) => {
    const before = await f.read();
    for (const contact of [undefined, wrong]) {
      const payload =
        action === 'lookup'
          ? { orderId: f.id, phone: contact }
          : { phone: contact, reason: 'fixture' };
      if (action === 'confirm') delete payload.reason;
      const res = await http()
        .post(
          action === 'lookup'
            ? orderPath + '/guest/lookup'
            : path + '/' + action,
        )
        .send(payload);
      expect([400, 403]).toContain(res.status);
      expect(JSON.stringify(res.body)).not.toContain(wrong);
    }
    const legacy = await http()
      .post(
        action === 'lookup' ? orderPath + '/guest/lookup' : path + '/' + action,
      )
      .query({ phone: wrong })
      .send(action === 'lookup' ? { orderId: f.id, phone } : { phone });
    expect(legacy.status).toBe(400);
    expect(JSON.stringify(legacy.body)).not.toContain(wrong);
    expect(JSON.stringify(legacy.body)).not.toContain(phone);
    expect(await f.read()).toEqual(before);
  };
  await check('lookup');
  await check('cancel-request');
  await admin(db).deposit(f.id);
  await admin(db).ship(f.id, { carrier: 'KOREA_POST', trackingNo: 'fixture' });
  await check('confirm');
  expect(
    (
      await http()
        .post(path + '/confirm')
        .send({ phone })
    ).status,
  ).toBe(200);
  await check('return-request');
  const second = await placed();
  expect(
    (
      await http()
        .post(orderPath + '/' + second.id + '/cancel-request')
        .send({ phone, reason: 'fixture', memo: '' })
    ).status,
  ).toBe(200);
  expect(await second.read()).toMatchObject({
    order: { status: 'CANCELED' },
    stock: 2,
    returns: 0,
    refunds: 0,
  });
});
