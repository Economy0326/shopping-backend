import { createHash } from 'node:crypto';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

const batchSize = 50;
type Deadline = 'expiresAt' | 'shippedAt';
type Position = { time: Date; id: string; cutoff: Date };

@Injectable()
export class OrdersMaintenance implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrdersMaintenance.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopping = false;
  private readonly positions: Partial<Record<Deadline, Position>> = {};

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      if (this.stopping || this.running) return;
      this.running = this.tick().catch(() => {
        this.logger.error('주문 자동화 회차 실패');
      }).finally(() => { this.running = undefined; });
    }, 60_000);
  }

  async onModuleDestroy() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.running;
  }

  private async tick() {
    await this.cancelExpiredAwaitingDeposit();
    if (!this.stopping) await this.autoDeliverShipped();
  }

  private async cancelExpiredAwaitingDeposit() {
    const now = new Date();
    await this.processBatch('expiresAt', OrderStatus.AWAITING_DEPOSIT, now, id =>
      this.prisma.$transaction(async tx => {
        const changed = await tx.order.updateMany({
          where: { id, status: OrderStatus.AWAITING_DEPOSIT, expiresAt: { lt: now } },
          data: { status: OrderStatus.CANCELED, canceledAt: now, cancelSource: 'DEPOSIT_EXPIRED' },
        });
        if (!changed.count) return 0;
        const items = await tx.orderItem.findMany({
          where: { orderId: id }, orderBy: { variantId: 'asc' }, select: { variantId: true, qty: true },
        });
        for (const item of items) {
          if (item.variantId !== null) await tx.productVariant.update({
            where: { id: item.variantId }, data: { stock: { increment: item.qty } },
          });
        }
        return changed.count;
      })
    );
  }

  private async autoDeliverShipped() {
    const now = new Date();
    const cutoff = new Date(now.getTime() - 7 * 86_400_000);
    await this.processBatch('shippedAt', OrderStatus.SHIPPED, cutoff, async id => {
      const changed = await this.prisma.order.updateMany({
        where: { id, status: OrderStatus.SHIPPED, shippedAt: { lt: cutoff } },
        data: { status: OrderStatus.DELIVERED, deliveredAt: now },
      });
      return changed.count;
    });
  }

  private async processBatch(field: Deadline, status: OrderStatus, cutoff: Date, apply: (id: string) => Promise<number>) {
    const after = this.positions[field];
    const sweepCutoff = after?.cutoff ?? cutoff;
    const where: Prisma.OrderWhereInput = { status, [field]: { lt: sweepCutoff } };
    if (after) where.OR = [
      { [field]: { gt: after.time } },
      { [field]: after.time, id: { gt: after.id } },
    ];

    let rows;
    try {
      rows = await this.prisma.order.findMany({
        where, orderBy: [{ [field]: 'asc' }, { id: 'asc' }], take: batchSize,
        select: { id: true, expiresAt: true, shippedAt: true },
      });
    } catch {
      this.logger.warn(`작업 조회 실패 status=${status}`);
      return;
    }

    let changed = 0;
    let failed = 0;
    let failureSample: string | undefined;
    for (const row of rows) {
      try {
        changed += await apply(row.id);
      } catch (error) {
        failed++;
        if (!failureSample) {
          const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : 'ORDER_WRITE_FAILED';
          // 비회원 조회에 쓰는 주문번호 원문은 로그에서 제외한다.
          const reference = createHash('sha256').update(row.id).digest('hex').slice(0, 16);
          failureSample = `error=${code} orderRef=${reference}`;
        }
      }
    }
    // 실패한 앞쪽 주문이 다음 페이지를 막지 않도록 마지막 후보를 기준으로 순회한다.
    const last = rows[rows.length - 1];
    const time = last?.[field];
    this.positions[field] = rows.length === batchSize && last && time ? { id: last.id, time, cutoff: sweepCutoff } : undefined;
    const summary = `status=${status} selected=${rows.length} changed=${changed} failed=${failed}`;
    if (failureSample) this.logger.warn(summary + " " + failureSample);
    else if (rows.length) this.logger.debug(summary);
  }
}
