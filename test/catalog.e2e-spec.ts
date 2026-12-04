import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { AdminProductsService } from '../src/features/admin/admin-products.service';
import { OrdersService } from '../src/features/orders/orders.service';
import { AdminOrdersController } from '../src/features/admin/admin-orders.controller';
import { AdminOrdersService } from '../src/features/admin/admin-orders.service';
import { ProductsService } from '../src/features/catalog/products.service';

const db = new PrismaService();
const admin = new AdminProductsService(db);
const orders = new OrdersService(db);
const refunds = new AdminOrdersController(db, new AdminOrdersService(db));
const phone = '01000000000';
afterAll(() => db.$disconnect());

async function fixture() {
  const slug = randomUUID();
  await db.category.create({ data: { name: 'fixture', slug } });
  const meta = { categorySlug: slug, name: 'original', price: 100 };
  const group = (key: string, values: string[]) => ({
    key,
    options: values.map((value) => ({ value, stock: 2 })),
  });
  const {
    data: { id },
  } = await admin.upsert(null, {
    ...meta,
    optionGroups: [group('size', ['M', 'L']), group('color', ['blue', 'red'])],
  });
  const rows = () =>
    db.productVariant.findMany({
      where: { productId: id },
      orderBy: { id: 'asc' },
    });
  const buy = (service = orders, size = 'M', color = 'blue') =>
    service.create(null, {
      items: [{ productId: id, qty: 1, optionValues: { size, color } }],
      payment: { method: 'BANK_TRANSFER' },
      receiver: {
        name: 'fixture',
        phone,
        address: { zip: '0', address1: 'fixture', address2: '' },
      },
    });
  return { id, meta, rows, buy };
}

it('preserves four existing combinations and the order reference on metadata edits', async () => {
  const { id, meta, rows, buy } = await fixture();
  const order = await buy();
  const original = await rows();
  await db.productVariant.updateMany({
    where: { productId: id },
    data: { stock: 1 },
  });
  const detail = await admin.detail(id);
  const edit = {
    ...meta,
    price: 150,
    description: 'edited',
    images: ['/fixture.png'],
  };
  // 이전 편집 화면은 옵션별 합계까지 되돌려 보냈다.
  await expect(
    admin.upsert(id, { ...edit, optionGroups: detail.data!.optionGroups }),
  ).rejects.toMatchObject({ status: 409 });
  await admin.upsert(id, edit);
  const updated = await rows();
  const snapshot = await db.order.findUniqueOrThrow({
    where: { id: order.id },
    include: { items: true },
  });
  console.info('catalog snapshot', {
    before: original.map((v) => v.id),
    after: updated.map((v) => v.id),
    stock: updated.map((v) => v.stock),
    reference: snapshot.items[0].variantId,
    total: snapshot.grandTotal,
  });
  expect(updated.map((v) => [v.id, v.stock])).toEqual(
    original.map((v) => [v.id, 1]),
  );
  expect(snapshot.items[0]).toMatchObject({
    variantId: original[0].id,
    price: 100,
    qty: 1,
    name: 'original',
    optionSummary: 'blue / M',
  });
  expect(snapshot.grandTotal).toBe(100);
  expect((await admin.detail(id)).data).toMatchObject({
    description: 'edited',
    price: 150,
    images: ['/fixture.png'],
  });
  await expect(
    admin.upsert(id, { ...meta, expectedUpdatedAt: detail.data!.updatedAt }),
  ).rejects.toMatchObject({ status: 409 });
});

it('keeps uneven stock and retired references through cancellation and full refund', async () => {
  const { id, meta, rows, buy } = await fixture();
  const [v, b, c, d] = await rows();
  await admin.upsert(id, {
    ...meta,
    variantEdits: [v, b, c, d].map((r, i) => ({
      id: r.id,
      stock: 3 + i,
      expectedStock: 2,
    })),
  });
  const canceled = await buy();
  const returned = await buy();
  const before = await rows();
  const detail = await admin.detail(id);
  await admin.upsert(id, {
    ...meta,
    description: 'updated',
    expectedUpdatedAt: detail.data!.updatedAt,
    variantEdits: [
      { id: v.id, isActive: false },
      { size: 'XL', color: 'green', stock: 8 },
    ],
  });
  const edited = await rows();
  expect(edited.slice(0, 4).map((r) => [r.id, r.stock])).toEqual(
    before.map((r) => [r.id, r.stock]),
  );
  expect(edited[4]).toMatchObject({ stock: 8, isActive: true });
  await expect(buy()).rejects.toThrow();
  expect(
    (await new ProductsService(db).detail(id)).data.combinations,
  ).not.toContainEqual(expect.objectContaining({ size: 'M', color: 'blue' }));
  await orders.cancelRequest(null, canceled.id, phone);
  await admin.remove(id);
  await expect(orders.detail(null, returned.id, phone)).resolves.toMatchObject({
    id: returned.id,
  });
  await expect(buy(orders, 'XL', 'green')).rejects.toThrow();
  await db.order.update({
    where: { id: returned.id },
    data: { status: 'DELIVERED' },
  });
  await orders.returnRequest(null, returned.id, 'fixture', '', phone);
  await db.return.update({
    where: { orderId: returned.id },
    data: { status: 'APPROVED' },
  });
  expect((await rows())[0].stock).toBe(2);
  await refunds.refundLog(returned.id, { amount: 100, memo: 'fixture' });
  const final = await rows();
  expect(final.map((r) => r.stock)).toEqual([3, 4, 5, 6, 8]);
  expect(final[0]).toMatchObject({ id: v.id, isActive: false });
  expect(
    await db.orderItem.count({
      where: { orderId: { in: [returned.id, canceled.id] }, variantId: v.id },
    }),
  ).toBe(2);
  expect(
    await db.refundLog.count({ where: { orderId: returned.id, amount: 100 } }),
  ).toBe(1);
  await admin.upsert(id, { ...meta, isActive: true });
  await expect(buy()).rejects.toThrow();
  await expect(buy(orders, 'XL', 'green')).resolves.toHaveProperty('id');
  console.info('inventory lifecycle', {
    ids: edited.map((r) => r.id),
    before: before.map((r) => r.stock),
    edited: edited.map((r) => r.stock),
    afterCancel: 2,
    afterRefund: final.map((r) => r.stock),
    reference: v.id,
  });
});

it('publishes the signed price adjustment used for each purchasable combination', async () => {
  const { id, rows, buy } = await fixture();
  const variants = await rows();
  const adjustments = [-5, 15, null, 0];
  for (const [index, variant] of variants.entries()) {
    await db.productVariant.update({ where: { id: variant.id }, data: { priceDelta: adjustments[index] } });
  }
  const { data } = await new ProductsService(db).detail(id);
  expect(data.combinations.map(combo => combo.priceDelta)).toEqual([-5, 15, 0, 0]);
  for (const combo of data.combinations) {
    const order = await buy(orders, combo.size, combo.color);
    expect(await db.orderItem.findFirstOrThrow({ where: { orderId: order.id } }))
      .toMatchObject({ price: data.price + combo.priceDelta });
  }
});

it('rolls back metadata and preceding stock edits on stale or invalid combinations', async () => {
  const { id, meta, rows, buy } = await fixture();
  const before = await rows();
  await buy();
  await expect(
    admin.upsert(id, {
      ...meta,
      name: 'rollback',
      variantEdits: [
        { id: before[1].id, expectedStock: 2, stock: 9 },
        { id: before[0].id, expectedStock: 2, stock: 9 },
      ],
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    admin.upsert(id, {
      ...meta,
      variantEdits: [{ size: 'M', color: 'blue', stock: 1 }],
    }),
  ).rejects.toThrow();
  await expect(
    admin.upsert(id, {
      ...meta,
      variantEdits: [{ id: before[0].id, expectedStock: 1, stock: -1 }],
    }),
  ).rejects.toThrow();
  expect((await rows()).map((r) => r.stock)).toEqual([1, 2, 2, 2]);
  expect((await admin.detail(id)).data!.name).toBe(meta.name);
});

it.each(['metadata', 'stock'])(
  'preserves committed orders during a concurrent %s edit',
  async (mode) => {
    const { id, meta, rows, buy } = await fixture();
    const [v] = await rows();
    const peer = new PrismaService();
    const observer = new PrismaService();
    try {
      await Promise.all([peer.$connect(), observer.$connect()]);
      // 테스트 연결이 행 잠금을 잡아 두 요청의 실행 구간을 겹친다.
      let shopping!: ReturnType<typeof buy>;
      let editing!: Promise<PromiseSettledResult<unknown>[]>;
      await db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Product" WHERE id=${id} FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM "ProductVariant" WHERE id=${v.id} FOR UPDATE`;
          shopping = buy(new OrdersService(peer));
          editing = Promise.allSettled([
            admin.upsert(id, {
              ...meta,
              description: 'concurrent',
              ...(mode === 'stock'
                ? { variantEdits: [{ id: v.id, expectedStock: 2, stock: 8 }] }
                : {}),
            }),
          ]);
          const deadline = Date.now() + 5000;
          while (true) {
            const [waiting] = await observer.$queryRaw<
              Array<{ n: number }>
            >`SELECT count(DISTINCT pid)::int n FROM pg_locks WHERE NOT granted`;
            if (waiting.n >= 2) break;
            if (Date.now() > deadline)
              throw Error('Concurrent lock wait not observed');
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        },
        { timeout: 10000 },
      );
      const [order, [edit]] = await Promise.all([shopping, editing]);
      const reader = new PrismaService();
      try {
        const row = await reader.productVariant.findUniqueOrThrow({
          where: { id: v.id },
        });
        if (edit.status === 'rejected')
          expect(edit.reason).toMatchObject({ status: 409 });
        if (mode === 'metadata') expect(edit.status).toBe('fulfilled');
        expect(row.stock).toBe(
          mode === 'stock' && edit.status === 'fulfilled' ? 7 : 1,
        );
        expect(
          await reader.orderItem.count({
            where: { orderId: order.id, variantId: v.id },
          }),
        ).toBe(1);
        console.info('concurrent', mode, edit.status, row.stock);
      } finally {
        await reader.$disconnect();
      }
    } finally {
      await Promise.all([peer.$disconnect(), observer.$disconnect()]);
    }
  },
  20000,
);
