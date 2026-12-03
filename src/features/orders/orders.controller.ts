import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
  HttpCode,
  Headers,
} from '@nestjs/common';
import { JwtAccessGuard } from '../auth/guards/jwt-access.guard';
import { OrderAccessGuard } from './order-access.guard';
import { OrderContactDto } from './dto/order-contact.dto';
import { GuestOrderLookupDto } from './dto/guest-order-lookup.dto';
import { CancelRequestDto } from './dto/cancel-request.dto';
import { User } from '../../shared/decorators/user.decorator';
import type { CurrentUser, QueryParams } from '../../shared/current-user';
import { OrdersService } from './orders.service';
import { CreateOrderDto } from './dto/create-order.dto';
import { ReturnRequestDto } from './dto/return-request.dto';

@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @UseGuards(OrderAccessGuard)
  @Post()
  @HttpCode(200)
  async create(@User() user: CurrentUser | null, @Body() dto: CreateOrderDto, @Headers('idempotency-key') key?: string) {
    return this.orders.create(user, dto, key);
  }

  @UseGuards(OrderAccessGuard)
  @Post('guest/lookup')
  @HttpCode(200)
  async guestLookup(@Body() dto: GuestOrderLookupDto) {
    return this.orders.detail(null, dto.orderId, dto.phone);
  }

  @UseGuards(JwtAccessGuard)
  @Get()
  async list(@User() user: CurrentUser, @Query() query: QueryParams) {
    return this.orders.list(user, query);
  }

  @UseGuards(OrderAccessGuard)
  @Get(':id')
  async detail(@User() user: CurrentUser | null, @Param('id') id: string) {
    return this.orders.detail(user, id);
  }

  @UseGuards(OrderAccessGuard)
  @Post(':id/confirm')
  @HttpCode(200)
  async confirm(
    @User() user: CurrentUser | null,
    @Param('id') id: string,
    @Body() dto: OrderContactDto,
  ) {
    return this.orders.confirmDelivered(user, id, dto.phone);
  }

  @UseGuards(OrderAccessGuard)
  @Post(':id/cancel-request')
  @HttpCode(200)
  async cancel(
    @User() user: CurrentUser | null,
    @Param('id') id: string,
    @Body() dto: CancelRequestDto,
  ) {
    return this.orders.cancelRequest(user, id, dto.phone, dto);
  }

  @UseGuards(OrderAccessGuard)
  @Post(':id/return-request')
  @HttpCode(200)
  async returnReq(
    @User() user: CurrentUser | null,
    @Param('id') id: string,
    @Body() dto: ReturnRequestDto,
  ) {
    return this.orders.returnRequest(user, id, dto.reason, dto.memo, dto.phone);
  }
}
