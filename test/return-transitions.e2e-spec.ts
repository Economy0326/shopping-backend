import { Prisma } from '@prisma/client';
import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { HttpExceptionFilter } from '../src/shared/http-exception.filter';
import { ResponseTransformInterceptor } from '../src/shared/response-transform.interceptor';
import { PrismaService } from '../src/prisma/prisma.service';
import { AdminReturnsController } from '../src/features/admin/admin-returns.controller';
import { OrdersService } from '../src/features/orders/orders.service';
import {
  admin,
  buy,
  delayedWrite,
  outcome,
  phone,
  product,
  queued,
} from './order-workflow.fixture';

jest.setTimeout(25000);
const db = new PrismaService();
const peers = [new PrismaService(), new PrismaService()];
afterAll(() => Promise.all([db, ...peers].map((c) => c.$disconnect())));

async function delivered(price = 100, qty = 1) {
  const p = await product(db, qty, price);
  const { id } = await buy(db, { ...p, qty });
  await admin(db).deposit(id);
  await admin(db).ship(id, { carrier: 'KOREA_POST', trackingNo: 'test' });
  await new OrdersService(db).confirmDelivered(null, id, phone);
  const request = (client: PrismaService) =>
    new OrdersService(client).returnRequest(null, id, 'test', '', phone);
  const state = async () => {
    const order = await db.order.findUniqueOrThrow({
      where: { id },
      include: { return: true, refundLogs: true },
    });
    const variant = await db.productVariant.findUniqueOrThrow({
      where: { id: p.variantId },
    });
    return {
      status: order.return?.status,
      order: order.status,
      total: order.grandTotal,
      stock: variant.stock,
      active: variant.isActive,
      amounts: order.refundLogs.map((r) => r.amount),
    };
  };
  return { ...p, id, request, state };
}

const lock = (id: number) =>
  Prisma.sql`SELECT id FROM "Return" WHERE id=${id} FOR UPDATE`;
const refund = (
  client: PrismaService,
  id: string,
  amount: number,
  memo = 'test',
) => admin(client).refundLog(id, { amount, memo });

it('translates concurrent return inserts into one request and one domain conflict', async () => {
  const f = await delivered();
  const module = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = module.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseTransformInterceptor());
  try {
    await app.init();
    const send = async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/orders/' + f.id + '/return-request')
        .query({ phone })
        .send({ reason: 'fixture' });
      return { status: res.status, body: res.body };
    };
    const results = await queued(
      db,
      Prisma.sql`LOCK TABLE "Return" IN SHARE MODE`,
      [send, send],
    );
    const rows = await db.return.findMany({ where: { orderId: f.id } });
    expect(rows).toHaveLength(1);
    expect(await f.state()).toMatchObject({
      status: 'REQUESTED',
      stock: 0,
      amounts: [],
    });
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 200,
          body: { data: { id: rows[0].id, status: 'REQUESTED' } },
        }),
        expect.objectContaining({
          status: 409,
          body: {
            error: expect.objectContaining({
              code: 'RETURN_ALREADY_EXISTS',
              details: expect.objectContaining({ returnId: rows[0].id }),
            }),
          },
        }),
      ]),
    );
  } finally {
    await app.close();
  }
});

it.each([
  ['approve', 'reject'],
  ['reject', 'approve'],
])('allows only the first decision: %s then %s', async (first, second) => {
  const f = await delivered();
  const ret = await f.request(db);
  const results = await queued(
    db,
    lock(ret.id),
    [first, second].map((action, i) => () => {
      const controller = new AdminReturnsController(peers[i]);
      return action === 'approve'
        ? controller.approve(String(ret.id), { memo: action })
        : controller.reject(String(ret.id), {
            reason: 'fixture',
            memo: action,
          });
    }),
  );
  const row = await db.return.findUniqueOrThrow({ where: { id: ret.id } });
  console.info(first, second, results.map(outcome), row.status);
  expect(results.map(outcome)).toEqual([[200], [400, 'INVALID_RETURN_STATUS']]);
  expect(row).toMatchObject({
    status: first === 'approve' ? 'APPROVED' : 'REJECTED',
    memo: first,
  });
  expect(await f.state()).toMatchObject({ stock: 0, amounts: [] });
});

it.each(['approve', 'reject'])(
  'keeps REFUNDED when a delayed %s arrives',
  async (action) => {
    const f = await delivered();
    const ret = await f.request(db);
    const late = await delayedWrite(
      db,
      'Return',
      (client) => {
        const controller = new AdminReturnsController(client);
        return action === 'approve'
          ? controller.approve(String(ret.id), { memo: 'late' })
          : controller.reject(String(ret.id), { reason: 'late' });
      },
      async () => {
        await new AdminReturnsController(peers[0]).approve(String(ret.id), {
          memo: 'first',
        });
        await refund(peers[1], f.id, 100);
      },
    );
    expect(outcome(late)).toEqual([400, 'INVALID_RETURN_STATUS']);
    expect(await f.state()).toMatchObject({
      status: 'REFUNDED',
      amounts: [100],
      stock: 1,
    });
  },
);

async function approved(price = 100, qty = 1) {
  const f = await delivered(price, qty);
  const ret = await f.request(db);
  await new AdminReturnsController(db).approve(String(ret.id), {});
  return { ...f, returnId: ret.id };
}

it.each([-1, 0, 50, 99.5, 101])(
  'rejects refund amount %s on a 100-unit order without mutations',
  async (amount) => {
    const f = await approved();
    await expect(refund(db, f.id, amount)).rejects.toMatchObject({
      status: 400,
    });
    expect(await f.state()).toMatchObject({
      status: 'APPROVED',
      amounts: [],
      stock: 0,
      total: 100,
    });
  },
);

it('preserves the zero-total order policy', async () => {
  const f = await approved(0);
  await refund(db, f.id, 0);
  expect(await f.state()).toMatchObject({
    status: 'REFUNDED',
    amounts: [0],
    stock: 1,
    total: 0,
  });
});

it('records and restores an approved retired variant only once on concurrent refunds and retry', async () => {
  const f = await approved(100, 3);
  await db.product.update({ where: { id: f.productId }, data: { price: 125 } });
  await db.productVariant.update({
    where: { id: f.variantId },
    data: { isActive: false },
  });
  const results = await queued(
    db,
    lock(f.returnId),
    peers.map((c) => () => refund(c, f.id, 300)),
  );
  expect(results.map(outcome)).toEqual([
    [200],
    [409, 'REFUND_ALREADY_PROCESSED'],
  ]);
  await expect(refund(db, f.id, 300)).rejects.toMatchObject({ status: 409 });
  expect(await f.state()).toEqual({
    status: 'REFUNDED',
    order: 'DELIVERED',
    total: 300,
    amounts: [300],
    stock: 3,
    active: false,
  });
});

it('rolls back the decision, log and stock when the database rejects the commit', async () => {
  const f = await approved();
  // 지연 제약을 사용하면 모든 쓰기가 끝난 후 실제 COMMIT 단계에서 실패한다.
  await db.$executeRaw`CREATE FUNCTION test_refund_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture refund commit failure'; END $$`;
  await db.$executeRaw`CREATE CONSTRAINT TRIGGER test_refund_failure AFTER INSERT ON "RefundLog"
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.memo='fail-at-commit') EXECUTE FUNCTION test_refund_failure()`;
  try {
    await expect(refund(db, f.id, 100, 'fail-at-commit')).rejects.toThrow(
      /fixture refund commit failure/,
    );
    expect(await f.state()).toMatchObject({
      status: 'APPROVED',
      amounts: [],
      stock: 0,
    });
    await refund(db, f.id, 100);
    expect(await f.state()).toMatchObject({
      status: 'REFUNDED',
      amounts: [100],
      stock: 1,
    });
  } finally {
    await db.$executeRaw`DROP TRIGGER test_refund_failure ON "RefundLog"`;
    await db.$executeRaw`DROP FUNCTION test_refund_failure()`;
  }
});
