import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { checkoutApp, checkoutBody } from './checkout-http.fixture';
import { Prisma } from '@prisma/client';
import { product, queued } from './order-workflow.fixture';

const db = new PrismaService();
let app: Awaited<ReturnType<typeof checkoutApp>>;
beforeAll(async () => { app = await checkoutApp(); });
afterAll(async () => { await app?.close(); await db.$disconnect(); });
function send(body: Omit<ReturnType<typeof checkoutBody>, 'items'> & { items: unknown[] }, key: string) {
  return request(app.getHttpServer()).post('/api/v1/orders').set('Idempotency-Key', key).send(body);
}

it('detects offsetting unit price changes, commits only confirmed prices and replays the saved order', async () => {
  const a = await product(db, 3, 110);
  const b = await product(db, 3, 100);
  await db.productVariant.update({ where: { id: b.variantId }, data: { priceDelta: -10 } });
  const body = checkoutBody(a.productId);
  const items = [a,b].map(p => ({ productId: p.productId, qty: 1, confirmedUnitPrice: 100 }));
  const key = randomUUID();
  const outdated = await send({ ...body, items }, key);
  expect(outdated.status).toBe(409);
  expect(outdated.body.error).toMatchObject({ code: 'ORDER_PRICE_CHANGED', details: {
    total: 200, lines: [
      { productId: a.productId, basePrice: 110, priceDelta: 0 },
      { productId: b.productId, basePrice: 100, priceDelta: -10 },
    ],
  } });
  const stocks = () => db.productVariant.findMany({ where: { id: { in: [a.variantId,b.variantId] } },
    orderBy: { id: 'asc' }, select: { stock: true } });
  const orders = () => db.order.count({ where: { items: { some: { productId: a.productId } } } });
  expect(await stocks()).toEqual([{ stock: 3 }, { stock: 3 }]);
  expect(await orders()).toBe(0);
  const current = { ...body, items: [{ ...items[0], confirmedUnitPrice: 110 }, { ...items[1], confirmedUnitPrice: 90 }] };
  const confirmedKey = randomUUID();
  const first = await send(current, confirmedKey);
  expect(first.status).toBe(200);
  const id = first.body.data.id;
  const order = await db.order.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { variantId: 'asc' } } } });
  expect(order.grandTotal).toBe(200);
  expect(order.items.map(i => i.price)).toEqual([110,90]);
  await db.product.update({ where: { id: a.productId }, data: { price: 999 } });
  expect((await send(current, confirmedKey)).body).toEqual(first.body);
  expect((await send({ ...body, items }, confirmedKey)).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  expect(await orders()).toBe(1);
  expect(await stocks()).toEqual([{ stock: 2 }, { stock: 2 }]);
});

it('serializes catalog price changes with checkout in either lock order', async () => {
  const p = await product(db, 2, 100);
  const body = checkoutBody(p.productId);
  const key = randomUUID();
  const submit = async (price: number) => await send({ ...body, items: [
    { ...body.items[0], confirmedUnitPrice: price },
  ] }, key);
  const [stale] = await queued(db, Prisma.sql`UPDATE "Product" SET price=110 WHERE id=${p.productId}`,
    [() => submit(100)]);
  expect((stale as request.Response).status).toBe(409);
  expect(await db.order.count({ where: { items: { some: { productId: p.productId } } } })).toBe(0);
  const [placed] = await queued(db,
    Prisma.sql`SELECT id FROM "ProductVariant" WHERE id=${p.variantId} FOR UPDATE`, [
      () => submit(110),
      async () => await db.product.update({ where: { id: p.productId }, data: { price: 120 } }),
    ]);
  const res = placed as request.Response;
  expect(res.status).toBe(200);
  const stored = await db.order.findUniqueOrThrow({ where: { id: res.body.data.id }, include: { items: true } });
  expect(stored.grandTotal).toBe(110);
  expect(stored.items[0].price).toBe(110);
  expect((await db.product.findUniqueOrThrow({ where: { id: p.productId } })).price).toBe(120);
  expect((await db.productVariant.findUniqueOrThrow({ where: { id: p.variantId } })).stock).toBe(1);
});

it('validates confirmed prices, mixed confirmations and free orders', async () => {
  const p = await product(db, 3, 0);
  const body = checkoutBody(p.productId);
  const item = body.items[0];
  const submit = (items: unknown[]) => send({ ...body, items }, randomUUID());
  for (const price of [-1, 0.5, null, '0', 2147483648]) {
    expect((await submit([{ ...item, confirmedUnitPrice: price }])).status).toBe(400);
  }
  expect((await submit([item, { ...item, confirmedUnitPrice: 0 }])).status).toBe(400);
  expect((await submit([{ ...item, confirmedUnitPrice: 0 }, { ...item, confirmedUnitPrice: 1 }])).status).toBe(400);
  expect((await submit([{ ...item, confirmedUnitPrice: 1 }])).status).toBe(409);
  const result = await submit([{ ...item, confirmedUnitPrice: 0 }]);
  expect(result.status).toBe(200);
  expect((await db.order.findUniqueOrThrow({ where: { id: result.body.data.id } })).grandTotal).toBe(0);
  expect((await db.productVariant.findUniqueOrThrow({ where: { id: p.variantId } })).stock).toBe(2);
});
