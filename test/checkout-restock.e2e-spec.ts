import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { AdminReturnsController } from '../src/features/admin/admin-returns.controller';
import { OrdersService } from '../src/features/orders/orders.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { checkoutApp, checkoutBody } from './checkout-http.fixture';
import { admin, buy, outcome, phone, product, queued } from './order-workflow.fixture';

const db = new PrismaService();
let app: Awaited<ReturnType<typeof checkoutApp>>;
beforeAll(async () => {
  app = await checkoutApp();
  await app.listen(0, '127.0.0.1');
});
afterAll(async () => { await app?.close(); await db.$disconnect(); });

it.each([
  ['cancel', 'restore-first'], ['cancel', 'checkout-first'],
  ['refund', 'restore-first'], ['refund', 'checkout-first'],
])('preserves both variants during %s and new checkout, %s', async (action, first) => {
  const a = await product(db, 2);
  const b = await product(db, 2);
  const original = await buy(db, b, a);
  const orders = new OrdersService(db);
  const operations = admin(db);
  if (action === 'refund') {
    await operations.deposit(original.id);
    await operations.ship(original.id, { carrier: 'KOREA_POST', trackingNo: 'fixture' });
    await orders.confirmDelivered(null, original.id, phone);
    const ret = await orders.returnRequest(null, original.id, 'fixture', '', phone);
    await new AdminReturnsController(db).approve(String(ret.id), {});
  }
  const restore = async () => action === 'refund'
    ? operations.refundLog(original.id, { amount: 200, memo: 'fixture' })
    : orders.cancelRequest(null, original.id, phone, { reason: 'fixture' });
  const body = checkoutBody(a.productId);
  body.items.push({ productId: b.productId, qty: 1 });
  const submit = async () => await request(app.getHttpServer()).post('/api/v1/orders')
    .set('Idempotency-Key', randomUUID()).send(body);
  const restoreFirst = first === 'restore-first';
  const results = await queued(db, Prisma.sql`SELECT id FROM "ProductVariant" WHERE id=${a.variantId} FOR UPDATE`,
    restoreFirst ? [restore, submit] : [submit, restore]);
  expect(outcome(results[restoreFirst ? 0 : 1])).toEqual([200]);
  const placed = results[restoreFirst ? 1 : 0] as request.Response;
  expect(placed.status).toBe(200);
  const oldOrder = await db.order.findUniqueOrThrow({
    where: { id: original.id }, include: { return: true, refundLogs: true },
  });
  expect(oldOrder.status).toBe(action === 'refund' ? 'DELIVERED' : 'CANCELED');
  expect(oldOrder.return?.status).toBe(action === 'refund' ? 'REFUNDED' : undefined);
  expect(oldOrder.refundLogs.map(log => log.amount)).toEqual(action === 'refund' ? [200] : []);
  const newOrder = await db.order.findUniqueOrThrow({
    where: { id: placed.body.data.id }, include: { checkoutAttempt: true, items: { orderBy: { variantId: 'asc' } } },
  });
  expect(newOrder.checkoutAttempt?.orderId).toBe(newOrder.id);
  expect(newOrder.status).toBe('AWAITING_DEPOSIT');
  expect(newOrder.items.map(item => [item.variantId, item.qty])).toEqual([[a.variantId, 1], [b.variantId, 1]]);
  const ids = [a.variantId, b.variantId];
  const rows = await db.productVariant.findMany({
    where: { id: { in: ids } }, orderBy: { id: 'asc' }, select: { stock: true },
  });
  expect(rows.map(v => v.stock)).toEqual([1, 1]);
  expect(await db.order.count({ where: { items: { some: { variantId: { in: ids } } } } })).toBe(2);
  expect(await db.orderItem.count({ where: { variantId: { in: ids } } })).toBe(4);
}, 20000);
