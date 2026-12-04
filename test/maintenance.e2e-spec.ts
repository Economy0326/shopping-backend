import { Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { OrdersMaintenance } from '../src/features/orders/orders.maintenance';
import { buy, orderLock, product, queued } from './order-workflow.fixture';

jest.setTimeout(25000);
const db = new PrismaService();
const clients = [new PrismaService(), new PrismaService()];
afterAll(() => Promise.all([db, ...clients].map(client => client.$disconnect())));
const day = 86_400_000;

it('uses committed deadlines after restart and restores an inactive variant once across two workers', async () => {
  const p = await product(db, 5);
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await buy(db, p)).id);
  const [expired, future, paid, recent, old] = ids;
  const past = new Date(Date.now() - 8 * day);
  await db.productVariant.update({ where: { id: p.variantId }, data: { isActive: false } });
  await db.order.updateMany({ where: { id: { in: [expired, paid] } }, data: { expiresAt: past } });
  await db.order.update({ where: { id: paid }, data: { status: 'DEPOSIT_CONFIRMED' } });
  await db.order.update({ where: { id: recent }, data: { status: 'SHIPPED', shippedAt: new Date() } });
  await db.order.update({ where: { id: old }, data: { status: 'SHIPPED', shippedAt: past } });
  const results = await queued(db, orderLock(expired), clients.map(client =>
    () => new OrdersMaintenance(client)['tick']()));
  expect(results).toEqual([undefined, undefined]);
  const states = () => Promise.all(ids.map(id => db.order.findUniqueOrThrow({
    where: { id }, select: { status: true, canceledAt: true, deliveredAt: true },
  })));
  const before = await states();
  expect(before.map(r => r.status)).toEqual(['CANCELED','AWAITING_DEPOSIT','DEPOSIT_CONFIRMED','SHIPPED','DELIVERED']);
  expect(before[0].canceledAt).toBeInstanceOf(Date);
  expect(before[4].deliveredAt).toBeInstanceOf(Date);
  expect(before[1].canceledAt).toBeNull();
  expect(before[3].deliveredAt).toBeNull();
  await new OrdersMaintenance(db)['tick']();
  expect(await states()).toEqual(before);
  expect(await db.productVariant.findUniqueOrThrow({ where: { id: p.variantId } }))
    .toMatchObject({ stock: 1, isActive: false });
});

it('moves past a full failed page, retries failed rows and continues delivery', async () => {
  const prefix = 'batch-' + randomUUID();
  const ids = Array.from({ length: 51 }, (_, i) => prefix + '-' + String(i).padStart(2, '0'));
  const data = { expiresAt: new Date('1970-01-01'), receiverName: 'fixture', receiverPhone: '0',
    zip: '', address1: '', address2: '', grandTotal: 0 };
  await db.order.createMany({ data: ids.map(id => ({ ...data, id })) });
  const shipped = await db.order.create({ data: { ...data, id: prefix + '-shipped', status: 'SHIPPED', shippedAt: data.expiresAt } });
  const worker = new OrdersMaintenance(db);
  const warnings = jest.spyOn(Logger.prototype, 'warn');
  // 실패 대상은 임시 테이블에 식별한 합성 주문으로만 제한한다.
  await db.$executeRaw`CREATE TABLE maintenance_failure (id text primary key)`;
  try {
    await db.$executeRaw`INSERT INTO maintenance_failure SELECT id FROM "Order" WHERE id >= ${ids[0]} AND id < ${ids[50]}`;
    await db.$executeRaw`CREATE FUNCTION maintenance_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF EXISTS (SELECT 1 FROM maintenance_failure WHERE id=OLD.id) THEN RAISE EXCEPTION 'fixture'; END IF; RETURN NEW; END $$`;
    await db.$executeRaw`CREATE TRIGGER maintenance_test_fail BEFORE UPDATE ON "Order" FOR EACH ROW EXECUTE FUNCTION maintenance_test_fail()`;
    const canceled = () => db.order.count({ where: { id: { in: ids }, status: 'CANCELED' } });
    await worker['tick']();
    expect(await canceled()).toBe(0);
    const reference = createHash('sha256').update(ids[0]).digest('hex').slice(0, 16);
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining('orderRef=' + reference));
    expect(JSON.stringify(warnings.mock.calls)).not.toContain(prefix);
    expect((await db.order.findUniqueOrThrow({ where: { id: shipped.id } })).status).toBe('DELIVERED');
    await worker['tick']();
    expect(await canceled()).toBe(1);
    await db.$executeRaw`DELETE FROM maintenance_failure WHERE id <> ${ids[0]}`;
    await worker['tick']();
    expect(await canceled()).toBe(50);
    await db.$executeRaw`DELETE FROM maintenance_failure`;
    // 한 페이지를 다 읽은 뒤에는 다음 페이지 끝에서 처음으로 돌아온다.
    await worker['tick']();
    await worker['tick']();
    expect(await canceled()).toBe(51);
  } finally {
    warnings.mockRestore();
    await db.$executeRaw`DROP TRIGGER IF EXISTS maintenance_test_fail ON "Order"`;
    await db.$executeRaw`DROP FUNCTION IF EXISTS maintenance_test_fail()`;
    await db.$executeRaw`DROP TABLE maintenance_failure`;
  }
});
