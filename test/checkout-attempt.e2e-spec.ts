import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { Request, Response, NextFunction } from 'express';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { AdminProductsService } from '../src/features/admin/admin-products.service';
import { checkoutApp, checkoutBody } from './checkout-http.fixture';
import { outcome, product, queued } from './order-workflow.fixture';

const db = new PrismaService();
let app: Awaited<ReturnType<typeof checkoutApp>>;
let lostId: string | undefined;
beforeAll(async () => {
  app = await checkoutApp(server => server.use((req: Request, res: Response, next: NextFunction) => {
    if (req.headers['x-fixture-drop']) {
      res.json = (body) => {
        // 응답을 끊기 전에 독립 연결에서 커밋된 주문을 확인한다.
        void db.order.findUniqueOrThrow({ where: { id: body.data.id } })
          .then(order => { lostId = order.id; })
          .finally(() => res.destroy());
        return res;
      };
    }
    next();
  }));
  await app.listen(0, '127.0.0.1');
});
afterAll(async () => { await app?.close(); await db.$disconnect(); });

function post(body: Omit<ReturnType<typeof checkoutBody>, 'items'> & { items: unknown[] }, key: string, token?: string) {
  const req = request(app.getHttpServer()).post('/api/v1/orders').set('Idempotency-Key', key);
  if (token) req.set('Authorization', 'Bearer ' + token);
  return req.send(body);
}
async function state(productId: number) {
  const orders = await db.order.findMany({
    where: { items: { some: { productId } } }, select: { id: true, items: { select: { qty: true } } },
  });
  const stock = await db.productVariant.aggregate({ where: { productId }, _sum: { stock: true } });
  return { orders: orders.length, lines: orders.flatMap(o => o.items.map(i => i.qty)), stock: stock._sum.stock };
}

it.each([
  { mode: 'distinct', requests: 100, successes: 10, orders: 10 },
  { mode: 'replay', requests: 20, successes: 20, orders: 1 },
])('measures bounded HTTP checkout contention with $requests $mode submissions', async scenario => {
  const p = await product(db, 10);
  const body = checkoutBody(p.productId);
  const sharedKey = randomUUID();
  const receiptsBefore = await db.checkoutAttempt.count();
  const returnedIds = new Set<string>();
  const counts = { successes: 0, outOfStock: 0, timeouts: 0, otherErrors: 0 };
  const limit = 8;
  let next = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let observedBlocked = 0;
  async function worker() {
    while (next < scenario.requests) {
      next++;
      peakInFlight = Math.max(peakInFlight, ++inFlight);
      try {
        const key = scenario.mode === 'distinct' ? randomUUID() : sharedKey;
        const res = await post(body, key).timeout({ deadline: 8000 });
        if (res.status === 200 && typeof res.body.data?.id === 'string') {
          counts.successes++;
          returnedIds.add(res.body.data.id);
        } else if (res.status === 409 && res.body.error?.code === 'OUT_OF_STOCK') {
          counts.outOfStock++;
        } else {
          counts.otherErrors++;
        }
      } catch (error) {
        if ((error as { timeout?: number }).timeout) counts.timeouts++;
        else counts.otherErrors++;
      } finally {
        inFlight--;
      }
    }
  }
  const workers: Promise<void>[] = [];
  try {
    await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT id FROM "ProductVariant" WHERE id=${p.variantId} FOR UPDATE`;
      for (let i = 0; i < limit; i++) workers.push(worker());
      const deadline = Date.now() + 1500;
      do {
        const [row] = await db.$queryRaw<{ n: number }[]>`
          SELECT count(DISTINCT pid)::int n FROM pg_locks JOIN pg_stat_activity USING (pid)
          WHERE NOT granted AND datname=current_database()`;
        observedBlocked = Math.max(observedBlocked, row.n);
        if (observedBlocked >= limit) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      } while (Date.now() < deadline);
    });
  } finally {
    await Promise.all(workers);
  }
  const stored = await state(p.productId);
  const measured = {
    mode: scenario.mode, requests: next, limit, peakInFlight, observedBlocked,
    ...counts, distinctIds: returnedIds.size, orders: stored.orders,
    items: stored.lines.length, units: stored.lines.reduce((a, b) => a + b, 0),
    stock: stored.stock, receipts: (await db.checkoutAttempt.count()) - receiptsBefore,
  };
  console.info('checkout contention', JSON.stringify(measured));
  expect(observedBlocked).toBeGreaterThanOrEqual(2);
  expect(measured).toMatchObject({
    requests: scenario.requests, peakInFlight: limit, successes: scenario.successes,
    outOfStock: scenario.requests - scenario.successes, timeouts: 0, otherErrors: 0,
    distinctIds: scenario.orders, orders: scenario.orders, items: scenario.orders,
    units: scenario.orders, stock: 10 - scenario.orders, receipts: scenario.orders,
  });
  expect(await db.checkoutAttempt.count({ where: { orderId: { in: [...returnedIds] } } })).toBe(scenario.orders);
}, 40000);

it.each([
  ['retire', 'catalog-first'], ['retire', 'checkout-first'],
  ['deactivate', 'catalog-first'], ['deactivate', 'checkout-first'],
])('orders an unpriced checkout against %s in %s order', async (edit, first) => {
  const p = await product(db, 2);
  const { name, categorySlug } = await db.product.findUniqueOrThrow({ where: { id: p.productId } });
  const catalog = new AdminProductsService(db);
  const change = async () => {
    if (edit === 'deactivate') return catalog.remove(p.productId);
    return catalog.upsert(p.productId, {
      name, categorySlug, variantEdits: [{ id: p.variantId, isActive: false }],
    });
  };
  const checkout = async () => await post(checkoutBody(p.productId), randomUUID());
  const catalogFirst = first === 'catalog-first';
  const receiptsBefore = await db.checkoutAttempt.count();
  const results = await queued(db, Prisma.sql`SELECT id FROM "Product" WHERE id=${p.productId} FOR UPDATE`,
    catalogFirst ? [change, checkout] : [checkout, change]);
  expect(outcome(results[catalogFirst ? 0 : 1])).toEqual([200]);
  const res = results[catalogFirst ? 1 : 0] as request.Response;
  if (catalogFirst) {
    expect([res.status, res.body.error?.code]).toEqual(
      edit === 'deactivate' ? [404, 'NOT_FOUND'] : [400, 'INVALID_OPTION_COMBINATION'],
    );
  } else {
    expect(res.status).toBe(200);
  }
  const saved = await db.product.findUniqueOrThrow({ where: { id: p.productId }, include: { variants: true } });
  expect(saved.isActive).toBe(edit !== 'deactivate');
  expect(saved.variants[0].isActive).toBe(edit !== 'retire');
  expect(await state(p.productId)).toEqual(catalogFirst
    ? { orders: 0, lines: [], stock: 2 }
    : { orders: 1, lines: [1], stock: 1 });
  expect(await db.checkoutAttempt.count() - receiptsBefore).toBe(catalogFirst ? 0 : 1);
}, 20000);

it.each(['sequential', 'concurrent', 'lost-response', 'different-keys'])('%s checkout', async mode => {
  const p = await product(db, 3);
  const body = checkoutBody(p.productId);
  const key = randomUUID();
  const send = async () => await post(body, key);
  let ids: string[];
  if (mode === 'concurrent' || mode === 'different-keys') {
    const second = mode === 'concurrent' ? key : randomUUID();
    const responses = await queued(db,
      Prisma.sql`SELECT id FROM "ProductVariant" WHERE id=${p.variantId} FOR UPDATE`,
      [send, async () => await post(body, second)]);
    ids = responses.map(value => {
      const res = value as request.Response;
      expect(res.status).toBe(200);
      return res.body.data.id;
    });
  } else if (mode === 'lost-response') {
    lostId = undefined;
    await expect(post(body, key).set('x-fixture-drop', '1')).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(lostId).toBeDefined();
    ids = [lostId!, (await send()).body.data.id];
  } else {
    ids = [(await send()).body.data.id, (await send()).body.data.id];
  }
  const count = mode === 'different-keys' ? 2 : 1;
  const actual = await state(p.productId);
  console.info(mode, 'distinct IDs', new Set(ids).size, actual);
  expect(actual).toEqual({ orders: count, lines: Array(count).fill(1), stock: 3 - count });
  expect(new Set(ids).size).toBe(count);
  expect(await db.checkoutAttempt.count({ where: { orderId: { in: ids } } })).toBe(count);
});

it('replays the normalized order after cancellation and catalog changes', async () => {
  const a = await product(db, 6);
  const b = await product(db, 2);
  await db.productVariant.update({ where: { id: a.variantId }, data: {
    sizeOption: { create: { productId: a.productId, groupKey: 'size', label: 'size', value: 'M' } },
    colorOption: { create: { productId: a.productId, groupKey: 'color', label: 'color', value: 'red' } },
  } });
  const body = checkoutBody(b.productId);
  const line = { productId: a.productId, qty: 1, optionValues: { size: ' M', color: 'red' } };
  const key = randomUUID();
  const first = await post({ ...body, items: [line, ...body.items, line] }, key);
  expect(first.status).toBe(200);
  const id = first.body.data.id;
  for (const changes of [
    { items: body.items }, { items: [{ ...line, qty: 3 }, ...body.items] },
    { receiver: { ...body.receiver, address: { ...body.receiver.address, address2: 'other' } } },
    { receiver: { ...body.receiver, phone: '01011111111' } },
    { payment: { ...body.payment, depositor: 'other' } },
  ]) {
    const conflict = await post({ ...body, items: [line, ...body.items, line], ...changes }, key);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(JSON.stringify(conflict.body)).not.toContain(id);
  }
  expect((await request(app.getHttpServer()).post('/api/v1/orders/' + id + '/cancel-request')
    .send({ phone: body.receiver.phone, reason: 'fixture' })).status).toBe(200);
  await db.product.update({ where: { id: a.productId }, data: { isActive: false, price: 300 } });
  const replay = await post({ ...body, receiver: { ...body.receiver, phone: '010-0000-0000' },
    items: [...body.items, { ...line, qty: 2, optionValues: { color: 'red', size: 'M' } }] }, key);
  expect(replay.body).toEqual(first.body);
  expect(await state(a.productId)).toEqual({ orders: 1, lines: expect.arrayContaining([2,1]), stock: 6 });
  expect((await db.order.findUniqueOrThrow({ where: { id } })).status).toBe('CANCELED');
});

it('isolates verified accounts and guests and rejects invalid credentials before replay', async () => {
  const p = await product(db, 4);
  const key = randomUUID();
  const body = checkoutBody(p.productId);
  const ids = new Set<string>();
  for (const member of [true, true, false]) {
    let token: string | undefined;
    let owner: number | null = null;
    if (member) {
      const res = await request(app.getHttpServer()).post('/api/v1/auth/register')
        .send({ email: randomUUID() + '@example.invalid', password: randomUUID() });
      token = res.body.data.accessToken;
      owner = res.body.data.user.id;
    }
    const first = await post(body, key, token);
    expect(first.status).toBe(200);
    expect((await post(body, key, token)).body).toEqual(first.body);
    const id = first.body.data.id;
    ids.add(id);
    expect((await db.order.findUniqueOrThrow({ where: { id } })).userId).toBe(owner);
  }
  expect(ids.size).toBe(3);
  expect((await post(body, key, 'invalid')).status).toBe(401);
  expect((await post(body, 'wrong')).status).toBe(400);
  expect(await state(p.productId)).toEqual({ orders: 3, lines: [1,1,1], stock: 1 });
});

it('rolls back a database failure while linking the receipt and permits a manual retry', async () => {
  const p = await product(db, 2);
  const body = checkoutBody(p.productId);
  const key = randomUUID();
  const before = await db.checkoutAttempt.count();
  await db.$executeRaw`CREATE FUNCTION fail_checkout_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture receipt write failure'; END $$`;
  try {
    await db.$executeRaw`CREATE TRIGGER fail_receipt BEFORE INSERT ON "CheckoutAttempt"
      FOR EACH ROW EXECUTE FUNCTION fail_checkout_receipt()`;
    expect((await post(body, key)).status).toBe(500);
    expect(await state(p.productId)).toEqual({ orders: 0, lines: [], stock: 2 });
    expect(await db.checkoutAttempt.count()).toBe(before);
  } finally {
    await db.$executeRaw`DROP TRIGGER IF EXISTS fail_receipt ON "CheckoutAttempt"`;
    await db.$executeRaw`DROP FUNCTION fail_checkout_receipt()`;
  }
  expect((await post(body, key)).status).toBe(200);
  expect(await state(p.productId)).toEqual({ orders: 1, lines: [1], stock: 1 });
  expect(await db.checkoutAttempt.count()).toBe(before + 1);
});

it('rolls back earlier stock writes and allows the same key after restocking', async () => {
  const a = await product(db, 1);
  const b = await product(db, 0);
  const body = checkoutBody(a.productId);
  body.items.push({ productId: b.productId, qty: 1 });
  const key = randomUUID();
  const before = await db.checkoutAttempt.count();
  expect((await post(body, key)).body.error.code).toBe('OUT_OF_STOCK');
  expect(await state(a.productId)).toEqual({ orders: 0, lines: [], stock: 1 });
  expect(await db.checkoutAttempt.count()).toBe(before);
  await db.productVariant.update({ where: { id: b.variantId }, data: { stock: 1 } });
  const first = await post(body, key);
  expect(first.status).toBe(200);
  expect((await post(body, key)).body).toEqual(first.body);
  expect(await db.checkoutAttempt.count()).toBe(before + 1);
  expect(await state(a.productId)).toEqual({ orders: 1, lines: [1,1], stock: 0 });
});
