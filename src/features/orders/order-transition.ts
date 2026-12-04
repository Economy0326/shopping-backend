import { HttpException } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ERR } from '../../shared/errors';

export async function transitionOrder(
  db: PrismaService,
  id: string,
  from: OrderStatus,
  data: Prisma.OrderUpdateManyMutationInput & { status: OrderStatus },
) {
  const changed = await db.order.updateMany({
    where: { id, status: from },
    data,
  });
  if (changed.count === 1) return true;

  const order = await db.order.findUnique({
    where: { id },
    select: { status: true },
  });
  if (!order)
    throw new HttpException({ ...ERR.ORDER_NOT_FOUND, details: { id } }, 404);
  // 구매확정과 배송 완료 재시도는 최초 완료 시각을 유지한다.
  if (
    data.status === OrderStatus.DELIVERED &&
    order.status === OrderStatus.DELIVERED
  )
    return true;
  throw new HttpException(
    { ...ERR.INVALID_ORDER_STATUS, details: { status: order.status } },
    400,
  );
}
