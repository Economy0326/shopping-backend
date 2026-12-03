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
import { parsePageSize } from '../../shared/pagination';
import { Prisma, ReturnStatus } from '@prisma/client';
import type { QueryParams } from '../../shared/current-user';

@UseGuards(JwtAccessGuard, AdminGuard)
@Controller('admin/returns')
export class AdminReturnsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list(@Query() query: QueryParams) {
    const { page, size, skip, take } = parsePageSize(query, 20, 100);
    const { status, q } = query;
    const invalid = () => new HttpException({
      code: 'VALIDATION_ERROR', message: '반품 검색 조건이 올바르지 않습니다', details: {},
    }, 400);
    const where: Prisma.ReturnWhereInput = {};
    if (status !== undefined && status !== '') {
      const valid = Object.values(ReturnStatus).find(value => value === status);
      if (!valid) throw invalid();
      where.status = valid;
    }
    if (q !== undefined) {
      if (typeof q !== 'string' || q.trim().length > 100) throw invalid();
      const term = q.trim();
      if (term && !/^[a-z0-9-]+$/i.test(term)) throw invalid();
      if (term) where.orderId = { contains: term, mode: 'insensitive' };
    }
    for (const value of [query.page, query.size]) {
      if (value !== undefined && (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) ||
          !Number.isSafeInteger(Number(value)))) throw invalid();
    }
    if (!Number.isSafeInteger(skip)) throw invalid();
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.return.count({ where }),
      this.prisma.return.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take,
        select: {
          id: true,
          orderId: true,
          status: true,
          reason: true,
          memo: true,
          createdAt: true,
        },
      }),
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

    return { data: rows, meta: { page, size, total } };
  }

  @Post(':id/approve')
  @HttpCode(200)
  async approve(@Param('id') id: string, @Body() body: { memo?: string }) {
    return this.decide(Number(id), {
      status: ReturnStatus.APPROVED,
      memo: body?.memo ?? null,
    });
  }

  @Post(':id/reject')
  @HttpCode(200)
  async reject(
    @Param('id') id: string,
    @Body() body: { reason?: string; memo?: string },
  ) {
    return this.decide(Number(id), {
      status: ReturnStatus.REJECTED,
      reason: body?.reason?.trim() || '반품 불가',
      memo: body?.memo?.trim() || null,
    });
  }

  private async decide(
    id: number,
    data: {
      status: 'APPROVED' | 'REJECTED';
      memo: string | null;
      reason?: string;
    },
  ) {
    const changed = await this.prisma.return.updateMany({
      where: { id, status: ReturnStatus.REQUESTED },
      data,
    });
    if (changed.count === 1) return true;

    const ret = await this.prisma.return.findUnique({
      where: { id },
      select: { status: true },
    });
    if (!ret) {
      throw new HttpException(
        {
          code: 'RETURN_NOT_FOUND',
          message: '반품 정보를 찾을 수 없습니다',
          details: { id },
        },
        404,
      );
    }
    throw new HttpException(
      {
        code: 'INVALID_RETURN_STATUS',
        message: '요청 상태인 반품만 처리할 수 있습니다',
        details: { status: ret.status },
      },
      400,
    );
  }
}
