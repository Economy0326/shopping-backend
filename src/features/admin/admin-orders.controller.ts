import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
  HttpException,
} from '@nestjs/common';
import { JwtAccessGuard } from '../auth/guards/jwt-access.guard';
import { AdminGuard } from '../../shared/guards/admin.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { OrderShipDto } from '../orders/dto/order-ship.dto';
import { transitionOrder } from '../orders/order-transition';
import { OrderStatus, ReturnStatus } from '@prisma/client';
import { ERR } from '../../shared/errors';
import { OrderMapper } from '../orders/mappers/order.mapper';
import { AdminOrdersService } from './admin-orders.service';
import type { QueryParams } from '../../shared/current-user';

@UseGuards(JwtAccessGuard, AdminGuard)
@Controller('admin/orders')
export class AdminOrdersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly adminOrdersService: AdminOrdersService,
  ) {}

  @Get()
  async list(@Query() query: QueryParams) {
    // 필터/검색 로직은 service로
    return this.adminOrdersService.list(query);
  }

  @Get(':id')
  async detail(@Param('id') id: string) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            displayName: true,
            phone: true,
          },
        },
        items: true,
        return: true,
        refundLogs: { orderBy: { createdAt: 'desc' } },
      },
    });

    if (!order) {
      throw new HttpException({ ...ERR.ORDER_NOT_FOUND, details: { id } }, 404);
    }

    return OrderMapper.toAdminDetail(order);
  }

  @Post(':id/deposit-confirm')
  @HttpCode(200)
  async deposit(@Param('id') id: string) {
    return transitionOrder(this.prisma, id, OrderStatus.AWAITING_DEPOSIT, {
      status: OrderStatus.DEPOSIT_CONFIRMED,
    });
  }

  @Post(':id/ship')
  @HttpCode(200)
  async ship(@Param('id') id: string, @Body() dto: OrderShipDto) {
    // 저장하는 송장은 최초 발송 요청에서 확정한다.
    const carrier = String(dto?.carrier ?? '')
      .trim()
      .toUpperCase()
      .replace(/\s|-/g, '_');

    // trackingNo도 trim해서 저장(공백만 들어오는 케이스 방지)
    const trackingNo = String(dto?.trackingNo ?? '').trim();

    return transitionOrder(this.prisma, id, OrderStatus.DEPOSIT_CONFIRMED, {
      status: OrderStatus.SHIPPED,
      shippedAt: new Date(),
      carrier: carrier || null,
      trackingNo: trackingNo || null,
    });
  }

  @Post(':id/deliver')
  @HttpCode(200)
  async deliver(@Param('id') id: string) {
    return transitionOrder(this.prisma, id, OrderStatus.SHIPPED, {
      status: OrderStatus.DELIVERED,
      deliveredAt: new Date(),
    });
  }

  @Post(':id/refund-log')
  @HttpCode(200)
  async refundLog(
    @Param('id') id: string,
    @Body() body: { amount: number; memo: string },
  ) {
    if (
      !Number.isSafeInteger(body?.amount) ||
      body.amount < 0 ||
      typeof body.memo !== 'string' ||
      !body.memo.trim()
    ) {
      throw new HttpException(
        {
          code: 'VALIDATION_ERROR',
          message: 'amount/memo가 필요합니다',
          details: {},
        },
        400,
      );
    }

    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        return: true,
        items: { orderBy: { variantId: 'asc' } },
        refundLogs: true,
      },
    });

    if (!order) {
      throw new HttpException({ ...ERR.ORDER_NOT_FOUND, details: { id } }, 404);
    }

    if (!order.return) {
      throw new HttpException(
        {
          code: 'RETURN_NOT_FOUND',
          message: '반품 정보가 없습니다',
          details: { id },
        },
        404,
      );
    }

    if (
      order.return.status === ReturnStatus.REFUNDED ||
      order.refundLogs.length > 0
    ) {
      throw new HttpException(
        {
          code: 'REFUND_ALREADY_PROCESSED',
          message: '이미 환불 처리된 주문입니다',
          details: { id },
        },
        409,
      );
    }

    if (order.return.status !== ReturnStatus.APPROVED) {
      throw new HttpException(
        {
          code: 'INVALID_RETURN_STATUS',
          message: 'APPROVED 상태에서만 환불 처리할 수 있습니다',
          details: { status: order.return.status },
        },
        400,
      );
    }

    if (body.amount !== order.grandTotal) {
      throw new HttpException(
        {
          code: 'VALIDATION_ERROR',
          message: '환불 금액이 주문 당시 총액과 일치해야 합니다',
          details: {},
        },
        400,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const refunded = await tx.return.updateMany({
        where: { id: order.return!.id, status: ReturnStatus.APPROVED },
        data: { status: ReturnStatus.REFUNDED },
      });

      if (refunded.count !== 1) {
        throw new HttpException(
          {
            code: 'REFUND_ALREADY_PROCESSED',
            message: '이미 환불 처리된 주문입니다',
            details: { id },
          },
          409,
        );
      }

      await tx.refundLog.create({
        data: {
          orderId: id,
          amount: order.grandTotal,
          memo: body.memo.trim(),
        },
      });

      for (const it of order.items) {
        if (it.variantId) {
          await tx.productVariant.update({
            where: { id: it.variantId },
            data: {
              stock: { increment: it.qty },
            },
          });
        }
      }
    });

    return true;
  }
}
