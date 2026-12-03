import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../src/prisma/prisma.service';
import { product, buy, queued } from './order-workflow.fixture';
import { checkoutApp, checkoutBody } from './checkout-http.fixture';

jest.setTimeout(20000);
const db = new PrismaService();
let app: Awaited<ReturnType<typeof checkoutApp>>;
beforeAll(async () => {
  app = await checkoutApp();
});
afterAll(async () => {
  await app?.close();
  await db.$disconnect();
});
const send = (data: object) =>
  request(app.getHttpServer()).post('/api/v1/orders').send(data);
const stock = async (id: number) =>
  (await db.productVariant.findUniqueOrThrow({ where: { id } })).stock;
const count = (productId: number) =>
  db.order.count({ where: { items: { some: { productId } } } });

it('merges repeated variants and snapshots the server price and quantity once', async () => {
  const p = await product(db, 5, 100);
  await db.productVariant.update({
    where: { id: p.variantId },
    data: { priceDelta: -20 },
  });
  const body = checkoutBody(p.productId);
  const res = await send({
    ...body,
    items: [
      ...body.items,
      { productId: p.productId, qty: 2, optionValues: {} },
    ],
  });
  expect(res.status).toBe(200);
  const row = await db.order.findUniqueOrThrow({
    where: { id: res.body.data.id },
    include: { items: true },
  });
  expect(row.grandTotal).toBe(240);
  expect(row.items).toHaveLength(1);
  expect(row.items[0]).toMatchObject({
    variantId: p.variantId,
    price: 80,
    qty: 3,
  });
  expect(await stock(p.variantId)).toBe(2);
});

it('rejects malformed checkout bodies without holding any stock', async () => {
  const p = await product(db, 8);
  const b = checkoutBody(p.productId);
  const line = b.items[0];
  const invalid = [
    { receiver: undefined },
    { receiver: null },
    { payment: null },
    { payment: undefined },
    { receiver: { ...b.receiver, address: null } },
    { receiver: { ...b.receiver, name: ' ' } },
    { receiver: { ...b.receiver, phone: 'no contact' } },
    {
      receiver: { ...b.receiver, address: { ...b.receiver.address, zip: ' ' } },
    },
    { items: [null] },
    { items: [[line]] },
    { items: [{ ...line, optionValues: [] }] },
    { items: [{ ...line, optionValues: null }] },
    ...[0, -1, 1.5, 2147483648].map((qty) => ({ items: [{ ...line, qty }] })),
    { items: [{ ...line, productId: 2147483648 }] },
    { items: [{ ...line, optionValues: { size: '' } }] },
    { items: [{ ...line, optionValues: { size: null } }] },
    { items: [{ ...line, optionValues: { material: 'cotton' } }] },
    { items: [{ ...line, optionValues: { size: 'unused' } }] },
    { items: [{ ...line, price: 1 }] },
    { items: [{ ...line, variantId: p.variantId }] },
    { grandTotal: 0 },
    { userId: 1 },
    { items: [{ ...line, qty: 2147483647 }, line] },
  ];
  for (const change of invalid) {
    const response = await send({ ...b, ...change });
    expect(response.status).toBe(400);
    expect(await stock(p.variantId)).toBe(8);
    expect(await count(p.productId)).toBe(0);
  }
});

it('checks database integer boundaries and keeps zero-price products', async () => {
  for (const [base, delta, qty, expected] of [
    [0, 0, 1, 200],
    [100, -100, 1, 200],
    [100, -101, 1, 400],
    [-1, 10, 1, 400],
    [2147483647, 1, 1, 400],
    [2147483647, 0, 2, 400],
    [2147483647, 0, 1, 200],
  ]) {
    const p = await product(db, 2, base);
    await db.productVariant.update({
      where: { id: p.variantId },
      data: { priceDelta: delta },
    });
    const res = await send({
      ...checkoutBody(p.productId),
      items: [{ productId: p.productId, qty }],
    });
    expect(res.status).toBe(expected);
    expect(await count(p.productId)).toBe(expected === 200 ? 1 : 0);
    expect(await stock(p.variantId)).toBe(expected === 200 ? 2 - qty : 2);
  }
  const first = await product(db, 1, 2147483647);
  const second = await product(db, 1, 1);
  const res = await send({
    ...checkoutBody(first.productId),
    items: [first, second].map(({ productId }) => ({ productId, qty: 1 })),
  });
  expect(res.status).toBe(400);
  expect(
    await Promise.all([first, second].map((p) => stock(p.variantId))),
  ).toEqual([1, 1]);
  expect(await count(first.productId)).toBe(0);
});

it('keeps inactive items out of public detail and checkout and validates admin pricing', async () => {
  const p = await product(db, 3);
  const { categorySlug } = await db.product.update({
    where: { id: p.productId },
    data: { isActive: false },
  });
  const api = request(app.getHttpServer());
  const admin = await db.user.create({
    data: { email: randomUUID() + '@example.invalid', password: 'unused', role: 'admin' },
  });
  const jwt = app
    .get(JwtService)
    .sign({ sub: admin.id, role: 'admin' }, { secret: process.env.JWT_ACCESS_SECRET });
  expect((await api.get('/api/v1/products/' + p.productId)).status).toBe(404);
  expect(
    (
      await api
        .get('/api/v1/admin/products/' + p.productId)
        .set('Authorization', 'Bearer ' + jwt)
    ).body.data.isActive,
  ).toBe(false);
  expect((await send(checkoutBody(p.productId))).status).toBe(404);
  const path = '/api/v1/admin/products';
  for (const price of [-1, 0.5, 2147483648, null]) {
    const payload = { name: 'invalid', categorySlug, price };
    expect(
      (
        await api
          .post(path)
          .set('Authorization', 'Bearer ' + jwt)
          .send(payload)
      ).status,
    ).toBe(400);
    expect(
      (
        await api
          .patch(path + '/' + p.productId)
          .set('Authorization', 'Bearer ' + jwt)
          .send(payload)
      ).status,
    ).toBe(400);
  }
  await db.product.update({
    where: { id: p.productId },
    data: { isActive: true },
  });
  await db.productVariant.update({
    where: { id: p.variantId },
    data: { priceDelta: -20 },
  });
  const invalidPrice = await api
    .patch(path + '/' + p.productId)
    .set('Authorization', 'Bearer ' + jwt)
    .send({ categorySlug, name: 'fixture', price: 10 });
  expect(invalidPrice.status).toBe(400);
  expect(
    (await db.product.findUniqueOrThrow({ where: { id: p.productId } })).price,
  ).toBe(100);
  await db.productVariant.update({
    where: { id: p.variantId },
    data: { isActive: false },
  });
  expect((await send(checkoutBody(p.productId))).status).toBeGreaterThanOrEqual(
    400,
  );
  expect(await count(p.productId)).toBe(0);
  expect(await stock(p.variantId)).toBe(3);
});

it('commits opposite input orders using the same variant lock order', async () => {
  const lo = await product(db, 2);
  const hi = await product(db, 2);
  const clients = [new PrismaService(), new PrismaService()];
  try {
    const result = await queued(
      db,
      Prisma.sql`SELECT id FROM "ProductVariant" WHERE id=${hi.variantId} FOR UPDATE`,
      [() => buy(clients[0], hi, lo), () => buy(clients[1], lo, hi)],
    );
    const stocks = await Promise.all([lo, hi].map((p) => stock(p.variantId)));
    const orders = await count(lo.productId);
    const codes = result.map((r) => {
      if (r instanceof Error && /deadlock|40P01/i.test(r.message))
        return 'deadlock';
      if (r instanceof Prisma.PrismaClientKnownRequestError) return r.code;
      return r instanceof Error ? r.name : 'completed';
    });
    console.info('opposite order result', { orders, stocks, codes });
    expect(orders).toBe(2);
    expect(stocks).toEqual([0, 0]);
    expect(result).toEqual([
      expect.objectContaining({ id: expect.any(String) }),
      expect.objectContaining({ id: expect.any(String) }),
    ]);
  } finally {
    await Promise.all(clients.map((c) => c.$disconnect()));
  }
});
