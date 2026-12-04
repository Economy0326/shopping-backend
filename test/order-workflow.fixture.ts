import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { AdminOrdersController } from '../src/features/admin/admin-orders.controller';
import { AdminOrdersService } from '../src/features/admin/admin-orders.service';
import { OrdersService } from '../src/features/orders/orders.service';

export const phone = '01000000000';
export const admin = (db: PrismaService) =>
  new AdminOrdersController(db, new AdminOrdersService(db));

export async function product(db: PrismaService, stock = 1, price = 100) {
  const p = await db.product.create({
    data: {
      category: { create: { slug: randomUUID(), name: 'test' } },
      name: 'test',
      price,
      variants: { create: { stock } },
    },
    include: { variants: true },
  });
  return { productId: p.id, variantId: p.variants[0].id };
}

export function buy(
  db: PrismaService,
  ...products: { productId: number; qty?: number }[]
) {
  return new OrdersService(db).create(null, {
    items: products.map(({ productId, qty = 1 }) => ({
      productId,
      qty,
      optionValues: {},
    })),
    payment: { method: 'BANK_TRANSFER' },
    receiver: {
      name: 'fixture',
      phone,
      address: { zip: '0', address1: 'test', address2: '' },
    },
  });
}

export function orderLock(id: string) {
  return Prisma.sql`SELECT id FROM "Order" WHERE id=${id} FOR UPDATE`;
}

// 독립 연결의 쓰기가 실제 잠금 대기에 들어온 순서를 확인한 뒤 잠금을 푼다.
export async function queued(
  db: PrismaService,
  lock: Prisma.Sql,
  actions: (() => Promise<unknown>)[],
  whileLocked?: () => Promise<unknown>,
) {
  const pending: Promise<unknown>[] = [];
  try {
    await db.$transaction(
      async (tx) => {
        await tx.$executeRaw(lock);
        for (const action of actions) {
          const result = action().catch((error: unknown) => error);
          pending.push(result);
          const end = Date.now() + 3500;
          for (;;) {
            const [row] = await db.$queryRaw<
              { n: number }[]
            >`SELECT count(DISTINCT pid)::int n FROM pg_locks JOIN pg_stat_activity USING (pid)
             WHERE NOT granted AND datname=current_database()`;
            if (row.n >= pending.length) break;
            if (Date.now() >= end)
              throw Error(
                'Expected blocked PostgreSQL writers: ' + pending.length,
              );
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        if (whileLocked) await whileLocked();
      },
      { timeout: 18000 },
    );
  } finally {
    await Promise.all(pending);
  }
  return Promise.all(pending);
}

// 지연할 연결만 UPDATE 직전에 멈춰 다른 요청이 정상 API로 다음 상태까지 진행하게 한다.
export async function delayedWrite(
  db: PrismaService,
  table: 'Order' | 'Return',
  late: (connection: PrismaService) => Promise<unknown>,
  winner: () => Promise<void>,
) {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('connection_limit', '1');
  const connection = new PrismaService({ datasourceUrl: url.href });
  const target =
    table === 'Order' ? Prisma.raw('"Order"') : Prisma.raw('"Return"');
  try {
    await connection.$executeRaw`SET application_name TO 'shopping_delayed_test'`;
    await db.$executeRaw`CREATE FUNCTION test_pause_writer() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('application_name')='shopping_delayed_test' THEN
          PERFORM pg_advisory_xact_lock(921064);
        END IF;
        RETURN NULL;
      END $$`;
    await db.$executeRaw`CREATE TRIGGER test_pause_writer BEFORE UPDATE ON ${target}
      FOR EACH STATEMENT EXECUTE FUNCTION test_pause_writer()`;
    const [result] = await queued(
      db,
      Prisma.sql`SELECT pg_advisory_xact_lock(921064)`,
      [() => late(connection)],
      winner,
    );
    return result;
  } finally {
    await connection.$disconnect();
    await db.$executeRaw`DROP TRIGGER IF EXISTS test_pause_writer ON ${target}`;
    await db.$executeRaw`DROP FUNCTION IF EXISTS test_pause_writer()`;
  }
}

export function outcome(value: unknown) {
  if (value instanceof HttpException) {
    return [value.getStatus(), (value.getResponse() as { code?: string }).code];
  }
  if (value instanceof Error) throw value;
  return [200];
}
