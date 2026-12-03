import { BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { CreateOrderDto } from './dto/create-order.dto';

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function checkoutAttempt(key: string | undefined, userId: number | null, dto: CreateOrderDto) {
  if (key === undefined) return undefined;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) {
    throw new BadRequestException({ code: 'INVALID_IDEMPOTENCY_KEY', message: '주문 시도 키의 형식을 확인하세요.' });
  }
  const quantities = new Map<string, number>();
  for (const item of dto.items) {
    const identity: (string | number)[] = [
      item.productId, item.optionValues?.size?.trim() ?? '', item.optionValues?.color?.trim() ?? '',
    ];
    if (item.confirmedUnitPrice !== undefined) identity.push(item.confirmedUnitPrice);
    const combination = JSON.stringify(identity);
    quantities.set(combination, (quantities.get(combination) ?? 0) + item.qty);
  }
  const { receiver, payment } = dto;
  const address = receiver.address;
  return {
    scopeKey: digest([userId, key.toLowerCase()]),
    requestHash: digest([
      [...quantities.keys()].sort().map(combination => [combination, quantities.get(combination)]),
      receiver.name, receiver.phone, receiver.email ?? null, receiver.memo ?? null,
      (address.zip ?? address.zipcode ?? '').trim(), address.address1, address.address2,
      payment.method, payment.depositor ?? null,
    ]),
  };
}

export async function replayCheckout(tx: Prisma.TransactionClient, attempt: NonNullable<ReturnType<typeof checkoutAttempt>>) {
  // 같은 키의 선행 트랜잭션이 끝나야 성공 기록 또는 롤백 결과를 확인할 수 있다.
  const lock = Buffer.from(attempt.scopeKey, 'hex').readBigInt64BE();
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lock}::bigint)`;
  const previous = await tx.checkoutAttempt.findUnique({ where: { scopeKey: attempt.scopeKey } });
  if (!previous) return null;
  if (previous.requestHash !== attempt.requestHash) {
    throw new ConflictException({ code: 'IDEMPOTENCY_CONFLICT', message: '주문 시도와 요청 내용이 일치하지 않습니다.' });
  }
  return { id: previous.orderId };
}
