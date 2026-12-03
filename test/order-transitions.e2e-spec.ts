import { Prisma } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { OrdersService } from '../src/features/orders/orders.service';
import { OrdersMaintenance } from '../src/features/orders/orders.maintenance';
import {
  admin,
  buy,
  delayedWrite,
  orderLock,
  outcome,
  phone,
  product,
  queued,
} from './order-workflow.fixture';

jest.setTimeout(25000);
const db = new PrismaService();
const clients = [new PrismaService(), new PrismaService(), new PrismaService()];
afterAll(() => Promise.all([db, ...clients].map((c) => c.$disconnect())));

const stock = async (id: number) =>
  (await db.productVariant.findUniqueOrThrow({ where: { id } })).stock;
const order = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
const orderCount = (variantId: number) =>
  db.order.count({ where: { items: { some: { variantId } } } });

it('commits only one order for the last unit', async () => {
  const p = await product(db);
  const results = await queued(
    db,
    Prisma.sql`SELECT id FROM "ProductVariant" WHERE id=${p.variantId} FOR UPDATE`,
    clients.slice(0, 2).map((c) => () => buy(c, p)),
  );
  expect(results.map(outcome)).toEqual([[200], [409, 'OUT_OF_STOCK']]);
  expect(await orderCount(p.variantId)).toBe(1);
  expect(await stock(p.variantId)).toBe(0);
});

it('rolls back an earlier line when the last product is unavailable', async () => {
  const first = await product(db);
  const last = await product(db, 0);
  await expect(buy(clients[0], first, last)).rejects.toMatchObject({
    status: 409,
  });
  expect(await stock(first.variantId)).toBe(1);
  expect(await stock(last.variantId)).toBe(0);
  expect(await orderCount(first.variantId)).toBe(0);
  expect(await orderCount(last.variantId)).toBe(0);
});

const pairs = [
  ['cancel', 'deposit'],
  ['deposit', 'cancel'],
  ['expire', 'deposit'],
  ['deposit', 'expire'],
  ['cancel', 'expire'],
  ['expire', 'cancel'],
  ['cancel', 'cancel'],
];

it.each(pairs)(
  'serializes %s followed by %s on a waiting order',
  async (first, second) => {
    const p = await product(db);
    const { id } = await buy(db, p);
    await db.order.update({ where: { id }, data: { expiresAt: new Date(0) } });
    const results = await queued(
      db,
      orderLock(id),
      [first, second].map((action, i) => () => {
        const client = clients[i];
        if (action === 'deposit') return admin(client).deposit(id);
        if (action === 'expire')
          return new OrdersMaintenance(client)[
            'cancelExpiredAwaitingDeposit'
          ]();
        return new OrdersService(client).cancelRequest(null, id, phone, { reason: 'caller ' + i, memo: 'memo ' + i });
      }),
    );
    const canceled = first !== 'deposit';
    const conflict = second === 'deposit' || (second === 'cancel' && !canceled);
    const row = await order(id);
    console.info(
      first,
      second,
      results.map(outcome),
      row.status,
      await stock(p.variantId),
    );
    expect(results.map(outcome)).toEqual([
      [200],
      conflict ? [400, 'INVALID_ORDER_STATUS'] : [200],
    ]);
    expect(row.status).toBe(canceled ? 'CANCELED' : 'DEPOSIT_CONFIRMED');
    expect(row.canceledAt !== null).toBe(canceled);
    expect(row.cancelSource).toBe(first === 'cancel' ? 'CUSTOMER' : first === 'expire' ? 'DEPOSIT_EXPIRED' : null);
    expect(row.cancelReason).toBe(first === 'cancel' ? 'caller 0' : null);
    expect(row.cancelMemo).toBe(first === 'cancel' ? 'memo 0' : null);
    expect(await stock(p.variantId)).toBe(canceled ? 1 : 0);
    expect(await orderCount(p.variantId)).toBe(1);
    if (canceled) {
      await new OrdersService(db).cancelRequest(null, id, phone);
      expect((await order(id)).canceledAt).toEqual(row.canceledAt);
      expect(await stock(p.variantId)).toBe(1);
    }
  },
);

const shipment = (trackingNo: string) => ({
  carrier: 'KOREA_POST',
  trackingNo,
});
it.each([
  ['A', 'B'],
  ['B', 'A'],
])('keeps the first waybill %s when %s competes', async (first, second) => {
  const p = await product(db);
  const { id } = await buy(db, p);
  await admin(db).deposit(id);
  const results = await queued(
    db,
    orderLock(id),
    [first, second].map(
      (n, i) => () => admin(clients[i]).ship(id, shipment(n)),
    ),
  );
  const row = await order(id);
  console.info('waybills', first, second, results.map(outcome), row.trackingNo);
  expect(results.map(outcome)).toEqual([[200], [400, 'INVALID_ORDER_STATUS']]);
  expect(row).toMatchObject({
    status: 'SHIPPED',
    ...shipment(first),
    shippedAt: expect.any(Date),
    deliveredAt: null,
  });
  await expect(admin(db).ship(id, shipment(second))).rejects.toMatchObject({
    status: 400,
  });
  expect((await order(id)).shippedAt).toEqual(row.shippedAt);
  expect(await stock(p.variantId)).toBe(0);
  expect(await orderCount(p.variantId)).toBe(1);
});

it('cannot ship over an already committed delivery', async () => {
  const p = await product(db);
  const { id } = await buy(db, p);
  await admin(db).deposit(id);
  let firstDelivery: Awaited<ReturnType<typeof order>> | undefined;
  const late = await delayedWrite(
    db,
    'Order',
    (client) => admin(client).ship(id, shipment('late')),
    async () => {
      await admin(clients[0]).ship(id, shipment('first'));
      await admin(clients[1]).deliver(id);
      firstDelivery = await order(id);
    },
  );
  expect(outcome(late)).toEqual([400, 'INVALID_ORDER_STATUS']);
  expect(firstDelivery).toMatchObject({
    status: 'DELIVERED',
    trackingNo: 'first',
    shippedAt: expect.any(Date),
    deliveredAt: expect.any(Date),
  });
  expect(await order(id)).toEqual(firstDelivery);
  expect(await stock(p.variantId)).toBe(0);
  expect(await orderCount(p.variantId)).toBe(1);
});

beforeAll(async () => {
  // 동시 요청이 같은 완료 시각을 써도 실제 쓰기 횟수를 구별한다.
  await db.$executeRaw`CREATE TABLE test_delivery_write (id text, completed timestamp)`;
  await db.$executeRaw`CREATE FUNCTION test_delivery_write_fn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO test_delivery_write VALUES (NEW.id, NEW."deliveredAt"); RETURN NEW; END $$`;
  await db.$executeRaw`CREATE TRIGGER test_delivery_write_tr AFTER UPDATE OF "deliveredAt" ON "Order"
    FOR EACH ROW EXECUTE FUNCTION test_delivery_write_fn()`;
});

it.each([
  ['user', 'admin', 'auto'],
  ['auto', 'user', 'admin'],
  ['admin', 'auto', 'user'],
])('records one delivery when %s, %s and %s compete', async (...actions) => {
  const p = await product(db);
  const { id } = await buy(db, p);
  const shippedAt = new Date('2025-01-01');
  await db.order.update({
    where: { id },
    data: { status: 'SHIPPED', shippedAt, ...shipment('first') },
  });
  const results = await queued(
    db,
    orderLock(id),
    actions.map((name, i) => () => {
      if (name === 'auto')
        return new OrdersMaintenance(clients[i])['autoDeliverShipped']();
      if (name === 'admin') return admin(clients[i]).deliver(id);
      return new OrdersService(clients[i]).confirmDelivered(null, id, phone);
    }),
  );
  expect(results.map(outcome)).toEqual([[200], [200], [200]]);
  const row = await order(id);
  expect(row).toMatchObject({
    status: 'DELIVERED',
    deliveredAt: expect.any(Date),
    shippedAt,
    trackingNo: 'first',
  });
  expect(
    await db.$queryRaw`SELECT completed FROM test_delivery_write WHERE id=${id}`,
  ).toEqual([{ completed: row.deliveredAt }]);
  expect(await stock(p.variantId)).toBe(0);
  expect(await orderCount(p.variantId)).toBe(1);
});
