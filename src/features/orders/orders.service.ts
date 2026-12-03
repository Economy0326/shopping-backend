import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { OrderStatus, ReturnStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ERR } from '../../shared/errors';
import { makeId } from '../../shared/ids';
import { DB_INT_MAX } from '../../shared/db-int';
import { transitionOrder } from './order-transition';
import { parsePageSize } from '../../shared/pagination';
import { CreateOrderDto } from './dto/create-order.dto';
import type { CurrentUser, QueryParams } from '../../shared/current-user';

import { checkoutAttempt, replayCheckout } from './checkout-attempt';

type TxClient = Prisma.TransactionClient;

function addHours(d: Date, h: number) {
  return new Date(d.getTime() + h * 3600_000);
}

type OptionValues = { size?: string; color?: string };

@Injectable()
export class OrdersService {
  constructor(private readonly prisma: PrismaService) {}

  private toUserId(user: CurrentUser): number {
    const n = Number(user.sub);
    return Number.isFinite(n) ? n : 0;
  }

  private isAdmin(user: CurrentUser | null): boolean {
    return user?.role === 'admin';
  }

  private normalizePhone(phone?: string | null): string {
    return String(phone ?? '').replace(/[^0-9]/g, '');
  }

  private ensureOrderAccess(
    user: CurrentUser | null,
    order: { userId: number | null; receiverPhone: string },
    guestPhone?: string,
  ) {
    // 관리자는 모든 주문 접근 가능
    if (this.isAdmin(user)) return;

    // 회원 주문이면 로그인한 본인만 접근 가능
    if (order.userId !== null) {
      if (!user) {
        throw new ForbiddenException({ ...ERR.FORBIDDEN, details: {} } as any);
      }

      if (String(user.sub) !== String(order.userId)) {
        throw new ForbiddenException({ ...ERR.FORBIDDEN, details: {} } as any);
      }

      return;
    }

    // 비회원 주문이면 orderId + phone 검증
    const inputPhone = this.normalizePhone(guestPhone);
    const orderPhone = this.normalizePhone(order.receiverPhone);

    if (!inputPhone || inputPhone !== orderPhone) {
      throw new ForbiddenException({
        ...ERR.FORBIDDEN,
        message: '주문번호와 연락처가 일치하지 않습니다.',
        details: {},
      } as any);
    }
  }

  private async resolveVariantId(
    tx: TxClient,
    params: { productId: number; optionValues: OptionValues },
  ) {
    const { productId } = params;

    const sizeValue =
      params.optionValues?.size != null
        ? String(params.optionValues.size).trim()
        : '';
    const colorValue =
      params.optionValues?.color != null
        ? String(params.optionValues.color).trim()
        : '';

    // value가 들어왔는데 공백이면 invalid
    if (
      (params.optionValues?.size && !sizeValue) ||
      (params.optionValues?.color && !colorValue)
    ) {
      throw new HttpException(
        {
          code: 'INVALID_OPTION_COMBINATION',
          message: 'optionValues 값이 비어있습니다',
          details: { productId },
        },
        400,
      );
    }

    // 과거 주문을 위해 남긴 옵션은 기본 조합의 판매를 막지 않는다.
    if (!sizeValue && !colorValue) {
      const v = await tx.productVariant.findFirst({
        where: { productId, isActive: true, sizeOptionId: null, colorOptionId: null },
        select: { id: true },
      });
      if (v) return v.id;
      throw new HttpException(
        {
          code: 'INVALID_OPTION_COMBINATION',
          message: '옵션이 있는 상품은 optionValues가 필요합니다',
          details: { productId },
        },
        400,
      );
    }

    // value → optionId 매칭
    const [sizeOpt, colorOpt] = await Promise.all([
      sizeValue
        ? tx.productOption.findFirst({
            where: { productId, groupKey: 'size', value: sizeValue },
            select: { id: true },
          })
        : Promise.resolve(null),
      colorValue
        ? tx.productOption.findFirst({
            where: { productId, groupKey: 'color', value: colorValue },
            select: { id: true },
          })
        : Promise.resolve(null),
    ]);

    if (sizeValue && !sizeOpt) {
      throw new HttpException(
        {
          code: 'INVALID_OPTION_COMBINATION',
          message: 'optionValues.size가 상품 옵션과 일치하지 않습니다',
          details: { productId },
        },
        400,
      );
    }
    if (colorValue && !colorOpt) {
      throw new HttpException(
        {
          code: 'INVALID_OPTION_COMBINATION',
          message: 'optionValues.color가 상품 옵션과 일치하지 않습니다',
          details: { productId },
        },
        400,
      );
    }

    const sizeId = sizeOpt?.id ?? null;
    const colorId = colorOpt?.id ?? null;

    const found = await tx.productVariant.findFirst({
      where: { productId, isActive: true, sizeOptionId: sizeId, colorOptionId: colorId },
      select: { id: true },
    });

    if (!found) {
      throw new NotFoundException({
        ...ERR.VARIANT_NOT_FOUND,
        details: {
          productId,
          sizeId,
          colorId,
        },
      } as any);
    }

    return found.id;
  }

  // items는 optionValues 기반만 허용
  async create(user: CurrentUser | null, dto: CreateOrderDto, key?: string) {
    if (!dto.items?.length) {
      throw new HttpException(
        {
          code: 'VALIDATION_ERROR',
          message: 'items가 비어있습니다',
          details: {},
        },
        400,
      );
    }

    const now = new Date();
    const expiresAt = addHours(now, 12);
    const orderId = makeId('O');
    const userId = user ? this.toUserId(user) : null;
    const attempt = checkoutAttempt(key, userId, dto);

    return this.prisma.$transaction(async (tx) => {
      if (attempt) {
        const previous = await replayCheckout(tx, attempt);
        if (previous) return previous;
      }
      // receiver.address 정규화 (zip/zipcode 모두 허용)
      const zip =
        (dto.receiver.address?.zip ?? dto.receiver.address?.zipcode ?? '').trim();
      if (!zip) {
        throw new HttpException(
          {
            code: 'VALIDATION_ERROR',
            message: 'receiver.address.zip(또는 zipcode)가 필요합니다',
            details: {},
          },
          400,
        );
      }

      const confirmsPrices = dto.items[0].confirmedUnitPrice !== undefined;
      if (confirmsPrices) {
        // 관리자도 상품 행부터 갱신하므로 단가 조회부터 주문 커밋까지 같은 가격을 유지한다.
        const ids = [...new Set(dto.items.map(item => item.productId))];
        await tx.$queryRaw`SELECT id FROM "Product" WHERE id IN (${Prisma.join(ids)})
          ORDER BY id FOR SHARE`;
      }
      const byVariant = new Map<number, {
        productId: number; qty: number; variantId: number; confirmedUnitPrice?: number;
      }>();
      for (const item of dto.items) {
        const variantId = await this.resolveVariantId(tx, {
          productId: item.productId, optionValues: item.optionValues ?? {},
        });
        const previous = byVariant.get(variantId);
        if (confirmsPrices !== (item.confirmedUnitPrice !== undefined) ||
            (previous && previous.confirmedUnitPrice !== item.confirmedUnitPrice)) {
          throw new HttpException({ code: 'VALIDATION_ERROR', message: '각 조합의 확인 단가를 일관되게 입력하세요.' }, 400);
        }
        const qty = (previous?.qty ?? 0) + item.qty;
        if (!Number.isSafeInteger(item.qty) || item.qty < 1 || qty > DB_INT_MAX) {
          throw new HttpException({ code: 'VALIDATION_ERROR', message: '주문 수량 범위를 확인하세요.' }, 400);
        }
        byVariant.set(variantId, { productId: item.productId, qty, variantId, confirmedUnitPrice: item.confirmedUnitPrice });
      }
      // 입력 순서가 다른 주문도 같은 순서로 재고 행을 잠근다.
      const normalizedItems = [...byVariant.values()].sort((a, b) => a.variantId - b.variantId);

      // products 한번에 읽기
      const productIds = Array.from(
        new Set(normalizedItems.map((i) => i.productId)),
      );
      const products = await tx.product.findMany({
        where: { id: { in: productIds }, isActive: true },
        select: {
          id: true,
          name: true,
          price: true,
          images: {
            orderBy: { sortOrder: 'asc' },
            take: 1,
            select: { url: true },
          },
        },
      });

      const pMap = new Map(products.map((p) => [p.id, p]));
      if (products.length !== productIds.length) {
        throw new NotFoundException({
          ...ERR.NOT_FOUND,
          details: { what: 'product' },
        } as any);
      }

      // variants 한번에 읽기
      const variantIds = normalizedItems.map((i) => i.variantId);
      const variants = await tx.productVariant.findMany({
        where: { id: { in: variantIds } },
        select: {
          id: true,
          productId: true,
          stock: true,
          priceDelta: true,
          sizeOption: { select: { value: true } },
          colorOption: { select: { value: true } },
        },
      });

      const vMap = new Map(variants.map((v) => [v.id, v]));
      if (variants.length !== variantIds.length) {
        throw new NotFoundException({
          ...ERR.VARIANT_NOT_FOUND,
          details: {},
        } as any);
      }

      const orderItemsData: Prisma.OrderItemUncheckedCreateWithoutOrderInput[] = [];
      let grandTotal = 0;
      let priceChanged = false;
      const currentPrices: { productId: number; optionValues: OptionValues; basePrice: number; priceDelta: number }[] = [];

      // 확인 단가와 주문 스냅샷은 같은 서버 가격에서 계산한다.
      for (const it of normalizedItems) {
        const p = pMap.get(it.productId);
        const v = vMap.get(it.variantId);

        if (!p || !v)
          throw new NotFoundException({ ...ERR.NOT_FOUND, details: {} } as any);

        // variant는 반드시 해당 product 소속
        if (v.productId !== it.productId) {
          throw new HttpException(
            {
              ...ERR.INVALID_VARIANT,
              details: { productId: it.productId, variantId: it.variantId },
            },
            400,
          );
        }

        const basePrice = p.price ?? 0;
        const unitPrice = basePrice + (v.priceDelta ?? 0);
        const total = grandTotal + unitPrice * it.qty;
        if (basePrice < 0 || unitPrice < 0 || unitPrice > DB_INT_MAX || total > DB_INT_MAX) {
          throw new HttpException({ code: 'INVALID_ORDER_AMOUNT', message: '상품 가격 또는 주문 총액 범위를 확인하세요.' }, 400);
        }
        grandTotal = total;
        if (confirmsPrices) {
          priceChanged ||= it.confirmedUnitPrice !== unitPrice;
          currentPrices.push({ productId: p.id, basePrice, priceDelta: v.priceDelta ?? 0,
            optionValues: { size: v.sizeOption?.value, color: v.colorOption?.value },
          });
        }

        // 사용자에게 보여줄 옵션 요약(snapshot)
        const size = v.sizeOption?.value;
        const color = v.colorOption?.value;
        const optionSummary = [color, size].filter(Boolean).join(' / ') || null;

        orderItemsData.push({
          productId: p.id,
          variantId: v.id,
          qty: it.qty,
          price: unitPrice,
          name: p.name,
          thumbnailUrl: p.images?.[0]?.url ?? null,
          optionSummary,
        });
      }


      if (priceChanged) {
        throw new ConflictException({ code: 'ORDER_PRICE_CHANGED', message: '상품 가격이 변경되었습니다.',
          details: { total: grandTotal, lines: currentPrices },
        });
      }

      for (const it of normalizedItems) {
        const dec = await tx.productVariant.updateMany({
          where: {
            id: it.variantId, isActive: true, stock: { gte: it.qty },
            product: { isActive: true, categorySlug: { not: 'look' } },
          },
          data: { stock: { decrement: it.qty } },
        });

        if (dec.count !== 1) {
          throw new ConflictException({
            ...ERR.OUT_OF_STOCK,
            details: { variantId: it.variantId },
          } as any);
        }
      }

      const order = await tx.order.create({
        data: {
          id: orderId,
          userId,
          checkoutAttempt: attempt ? { create: attempt } : undefined,
          status: OrderStatus.AWAITING_DEPOSIT,
          createdAt: now,
          expiresAt,

          receiverName: dto.receiver.name,
          receiverPhone: dto.receiver.phone,
          receiverEmail: dto.receiver.email ?? null,

          zip,
          address1: dto.receiver.address.address1,
          address2: dto.receiver.address.address2,
          memo: dto.receiver.memo ?? null,

          //  dto에서 PaymentMethod enum으로 받으므로 그대로 넣으면 타입 OK
          paymentMethod: dto.payment.method,
          depositor: dto.payment.depositor ?? null,

          grandTotal,
          items: { create: orderItemsData },
        },
        select: { id: true },
      });

      return { id: order.id };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async list(user: CurrentUser, query: QueryParams) {
    const { page, size, skip, take } = parsePageSize(query, 20, 100);

    const isAdmin = this.isAdmin(user);

    const statusRaw = query?.status;
    const status =
      typeof statusRaw === 'string' && statusRaw in OrderStatus
        ? (statusRaw as OrderStatus)
        : undefined;

    const where: Prisma.OrderWhereInput = {
      ...(isAdmin ? {} : { userId: this.toUserId(user) }),
      ...(status ? { status } : {}),
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        select: {
          id: true,
          status: true,
          createdAt: true,
          expiresAt: true,
          canceledAt: true,
          grandTotal: true,
          items: {
            take: 1,
            select: {
              name: true,
              thumbnailUrl: true,
              optionSummary: true,
            },
          },
          _count: {
            select: {
              items: true,
            },
          },
          return: {
            select: {
              id: true,
              status: true,
              reason: true,
              memo: true,
              createdAt: true,
            },
          },
        },
      }),
    ]);

    const data = rows.map((o) => ({
      id: o.id,
      status: o.status,
      createdAt: o.createdAt.toISOString(),
      expiresAt: o.expiresAt ? o.expiresAt.toISOString() : null,
      canceledAt: o.canceledAt ? o.canceledAt.toISOString() : null,
      amounts: {
        itemsTotal: o.grandTotal,
        shippingFee: 0,
        discountTotal: 0,
        grandTotal: o.grandTotal,
      },
      representativeItem: {
        name: o.items[0]?.name ?? null,
        thumbnailUrl: o.items[0]?.thumbnailUrl ?? null,
        optionSummary: o.items[0]?.optionSummary ?? null,
      },
      itemsCount: o._count.items,
      return: o.return
        ? {
            id: o.return.id,
            status: o.return.status,
            reason: o.return.reason ?? null,
            memo: o.return.memo ?? null,
            createdAt: o.return.createdAt.toISOString(),
          }
        : null,
    }));

    return {
      data,
      meta: {
        page,
        size,
        total,
      },
    };
  }

  async detail(user: CurrentUser | null, id: string, phone?: string) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        items: true,
        return: true,
        refundLogs: { orderBy: { createdAt: 'desc' } },
        user: { select: { id: true } },
      },
    });

    if (!order) {
      throw new NotFoundException({
        ...ERR.ORDER_NOT_FOUND,
        details: { id },
      } as any);
    }

    this.ensureOrderAccess(user, order, phone);

    return {
      id: order.id,
      status: order.status,
      createdAt: order.createdAt.toISOString(),
      expiresAt: order.expiresAt.toISOString(),
      canceledAt: order.canceledAt?.toISOString() ?? null,
      cancelSource: order.cancelSource,
      cancelReason: order.cancelReason,
      cancelMemo: order.cancelMemo,

      payment: {
        method: order.paymentMethod,
        depositor: order.depositor ?? null,
      },

      receiver: {
        name: order.receiverName,
        phone: order.receiverPhone,
        email: order.receiverEmail ?? null,
        address: {
          zip: order.zip,
          address1: order.address1,
          address2: order.address2,
        },
        memo: order.memo ?? null,
      },

      shipping: {
        carrier: order.carrier ?? null,
        trackingNo: order.trackingNo ?? null,
        shippedAt: order.shippedAt ? order.shippedAt.toISOString() : null,
        deliveredAt: order.deliveredAt ? order.deliveredAt.toISOString() : null,
      },

      amounts: {
        itemsTotal: order.grandTotal,
        shippingFee: 0,
        discountTotal: 0,
        grandTotal: order.grandTotal,
      },

      items: order.items.map((it) => ({
        id: it.id,
        productId: it.productId,
        variantId: it.variantId,
        name: it.name,
        qty: it.qty,
        unitPrice: it.price,
        lineTotal: it.price * it.qty,
        thumbnailUrl: it.thumbnailUrl ?? null,
        optionSummary: it.optionSummary ?? null,
      })),

      refundLogs: order.refundLogs.map((r) => ({
        id: r.id,
        amount: r.amount,
        memo: r.memo,
        createdAt: r.createdAt.toISOString(),
      })),

      return: order.return
        ? {
            id: order.return.id,
            status: order.return.status,
            reason: order.return.reason ?? null,
            memo: order.return.memo ?? null,
            createdAt: order.return.createdAt.toISOString(),
          }
        : null,
    };
  }

  async confirmDelivered(user: CurrentUser | null, id: string, phone?: string) {
    const order = await this.prisma.order.findUnique({ where: { id } });

    if (!order) {
      throw new NotFoundException({
        ...ERR.ORDER_NOT_FOUND,
        details: { id },
      } as any);
    }

    this.ensureOrderAccess(user, order, phone);

    return transitionOrder(this.prisma, id, OrderStatus.SHIPPED, {
      status: OrderStatus.DELIVERED, deliveredAt: new Date(),
    });
  }

  async cancelRequest(
    user: CurrentUser | null, id: string, phone?: string,
    details?: { reason?: string; memo?: string },
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: { items: { orderBy: { variantId: 'asc' } } },
    });

    if (!order) {
      throw new NotFoundException({
        ...ERR.ORDER_NOT_FOUND,
        details: { id },
      } as any);
    }

    this.ensureOrderAccess(user, order, phone);

    if (order.status === OrderStatus.CANCELED) return true;

    if (order.status !== OrderStatus.AWAITING_DEPOSIT) {
      throw new HttpException(
        { ...ERR.INVALID_ORDER_STATUS, details: { status: order.status } },
        400,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const canceled = await tx.order.updateMany({
        where: { id, status: OrderStatus.AWAITING_DEPOSIT },
        data: {
          status: OrderStatus.CANCELED, canceledAt: new Date(), cancelSource: 'CUSTOMER',
          cancelReason: details?.reason?.trim() || null, cancelMemo: details?.memo?.trim() || null,
        },
      });

      if (canceled.count !== 1) {
        const current = await tx.order.findUnique({
          where: { id },
          select: { status: true },
        });

        if (current?.status === OrderStatus.CANCELED) return;

        throw new HttpException(
          {
            ...ERR.INVALID_ORDER_STATUS,
            details: { status: current?.status },
          },
          400,
        );
      }

      for (const it of order.items) {
        if (it.variantId) {
          await tx.productVariant.update({
            where: { id: it.variantId },
            data: { stock: { increment: it.qty } },
          });
        }
      }

    });

    return true;
  }

  async returnRequest(
    user: CurrentUser | null,
    id: string,
    reason?: string,
    memo?: string,
    phone?: string,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: { status: true, userId: true, receiverPhone: true },
    });

    if (!order) {
      throw new NotFoundException({
        ...ERR.ORDER_NOT_FOUND,
        details: { id },
      } as any);
    }

    this.ensureOrderAccess(user, order, phone);

    if (order.status !== OrderStatus.DELIVERED) {
      throw new HttpException(
        { ...ERR.RETURN_NOT_ALLOWED, details: { status: order.status } },
        400,
      );
    }

    const [created] = await this.prisma.return.createManyAndReturn({
      data: {
        orderId: id,
        status: ReturnStatus.REQUESTED,
        reason: reason ?? null,
        memo: memo ?? null,
      },
      skipDuplicates: true,
      select: { id: true, status: true },
    });
    if (created) return created;

    const existing = await this.prisma.return.findUniqueOrThrow({
      where: { orderId: id },
      select: { id: true },
    });
    throw new HttpException(
      { ...ERR.RETURN_ALREADY_EXISTS, details: { returnId: existing.id } },
      409,
    );
  }
}
