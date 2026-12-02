import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DB_INT_MAX } from '../../shared/db-int';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminUpsertProductDto, VariantEditDto } from './dto/admin-product.dto';
import { parsePageSize } from '../../shared/pagination';
import type { QueryParams } from '../../shared/current-user';

@Injectable()
export class AdminProductsService {
  constructor(private readonly prisma: PrismaService) {}

  /** 관리자 상품 목록 */
  async list(query: QueryParams) {
    const { page, size, skip, take } = parsePageSize(query, 20, 100);

    const where: Prisma.ProductWhereInput = {};

    const categorySlug = String(
      query.categorySlug ?? query.category ?? '',
    ).trim();

    if (categorySlug) {
      where.categorySlug = categorySlug;
    }

    const q = String(query.q ?? '').trim();

    if (q.length > 0) {
      where.name = { contains: q, mode: 'insensitive' };
    }

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.product.count({ where }),
      this.prisma.product.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          categorySlug: true,
          name: true,
          price: true,
          isActive: true,
          createdAt: true,
          images: {
            take: 1,
            orderBy: { sortOrder: 'asc' },
            select: { url: true },
          },
        },
      }),
    ]);

    return {
      data: rows.map((p) => ({
        ...p,
        thumbnailUrl: p.images[0]?.url ?? null,
      })),
      meta: { page, size, total },
    };
  }

  async detail(id: number) {
    const product = await this.prisma.product.findUnique({
      where: { id },
      include: {
        images: { orderBy: { sortOrder: 'asc' } },
        options: { orderBy: { id: 'asc' } },
        variants: {
          orderBy: { id: 'asc' },
          include: {
            sizeOption: { select: { value: true } },
            colorOption: { select: { value: true } },
          },
        },
      },
    });

    if (!product) {
      return { data: null };
    }

    const stockByOptionId = new Map<number, number>();

    for (const v of product.variants) {
      if (!v.isActive) continue;
      const stock = Number(v.stock) || 0;

      if (v.sizeOptionId !== null) {
        stockByOptionId.set(
          v.sizeOptionId,
          (stockByOptionId.get(v.sizeOptionId) ?? 0) + stock,
        );
      }

      if (v.colorOptionId !== null) {
        stockByOptionId.set(
          v.colorOptionId,
          (stockByOptionId.get(v.colorOptionId) ?? 0) + stock,
        );
      }
    }

    const optionGroups = (['size', 'color'] as const).flatMap((key) => {
      const opts = product.options.filter((o) => o.groupKey === key);

      if (!opts.length) {
        return [];
      }

      return [
        {
          key,
          label: opts[0]?.label ?? key.toUpperCase(),
          options: opts.map((o) => ({
            value: o.value,
            stock: stockByOptionId.get(o.id) ?? 0,
          })),
        },
      ];
    });

    return {
      data: {
        id: product.id,
        categorySlug: product.categorySlug,
        name: product.name,
        price: product.price,
        description: product.description,
        sizeGuideText: product.sizeGuideText,
        productInfoText: product.productInfoText,
        sizeGuideMdUrl: product.sizeGuideMdUrl,
        productInfoMdUrl: product.productInfoMdUrl,
        lookMdUrl: product.lookMdUrl,
        isActive: product.isActive,
        images: product.images.map((i) => i.url),
        optionGroups,
        updatedAt: product.updatedAt.toISOString(),
        variants: product.variants.map((v) => ({
          id: v.id,
          size: v.sizeOption?.value ?? '',
          color: v.colorOption?.value ?? '',
          stock: v.stock,
          isActive: v.isActive,
        })),
      },
    };
  }

  async upsert(productId: number | null, dto: AdminUpsertProductDto) {
    const isLook = dto.categorySlug === 'look';
    if (productId !== null && dto.optionGroups !== undefined)
      throw new ConflictException(
        '옵션별 합계로 재고를 수정할 수 없습니다. 상품을 다시 조회하세요.',
      );
    if (dto.variantEdits && (dto.optionGroups || isLook))
      throw new BadRequestException('조합 재고 요청을 확인하세요.');

    return this.prisma.$transaction(async (tx) => {
      if (productId !== null && dto.expectedUpdatedAt) {
        const claimed = await tx.product.updateMany({
          where: { id: productId, updatedAt: new Date(dto.expectedUpdatedAt) },
          data: { updatedAt: new Date() },
        });
        if (!claimed.count)
          throw new ConflictException(
            '상품이 변경되었습니다. 다시 조회하세요.',
          );
      }
      const baseData = {
        categorySlug: dto.categorySlug,
        name: dto.name,
        price: isLook ? 0 : (dto.price ?? 0),
        description: dto.description ?? null,
        sizeGuideText: dto.sizeGuideText ?? null,
        productInfoText: dto.productInfoText ?? null,
        sizeGuideMdUrl: dto.sizeGuideMdUrl ?? null,
        productInfoMdUrl: dto.productInfoMdUrl ?? null,
        lookMdUrl: dto.lookMdUrl ?? null,
        isActive: dto.isActive ?? true,
      } satisfies Prisma.ProductUncheckedCreateInput;

      const product =
        productId === null
          ? await tx.product.create({
              data: baseData,
              select: { id: true, price: true, isActive: true },
            })
          : await tx.product.update({
              where: { id: productId },
              data: {
                categorySlug: baseData.categorySlug,
                name: baseData.name,
                price: isLook ? 0 : dto.price,
                description: dto.description,
                sizeGuideText: dto.sizeGuideText,
                productInfoText: dto.productInfoText,
                sizeGuideMdUrl: dto.sizeGuideMdUrl,
                productInfoMdUrl: dto.productInfoMdUrl,
                lookMdUrl: dto.lookMdUrl,
                isActive: dto.isActive,
              },
              select: { id: true, price: true, isActive: true },
            });

      if (dto.images) {
        await tx.productImage.deleteMany({ where: { productId: product.id } });

        if (dto.images.length > 0) {
          await tx.productImage.createMany({
            data: dto.images.map((url, idx) => ({
              productId: product.id,
              url,
              sortOrder: idx,
            })),
          });
        }
      }

      if (dto.variantEdits) {
        await this.editVariants(tx, product.id, dto.variantEdits);
      }
      if (productId !== null && product.isActive && !isLook &&
          (dto.price !== undefined || dto.variantEdits || dto.isActive === true)) {
        const price = product.price ?? 0;
        const invalid = await tx.productVariant.findFirst({
          where: { productId, isActive: true, OR: [
            { priceDelta: { lt: -price } }, { priceDelta: { gt: DB_INT_MAX - price } },
          ] },
          select: { id: true },
        });
        if (invalid) throw new BadRequestException('옵션을 포함한 판매 단가의 범위를 확인하세요.');
      }
      if (productId === null && dto.optionGroups) {
        const groups = dto.optionGroups
          .filter((g) => g && (g.key === 'size' || g.key === 'color'))
          .map((g) => ({
            key: g.key,
            label: g.label ?? g.key.toUpperCase(),
            options: (g.options ?? [])
              .map((o) => ({
                value: String(o.value ?? '').trim(),
                stock: Number.isFinite(Number(o.stock))
                  ? Math.max(0, Number(o.stock))
                  : 0,
              }))
              .filter((o) => o.value.length > 0),
          }))
          .filter((g) => g.options.length > 0);

        if (!groups.length) {
          if (!isLook) {
            await tx.productVariant.create({
              data: {
                productId: product.id,
                stock: 0,
                sku: `${product.id}-DEFAULT`,
                priceDelta: 0,
              },
            });
          }

          return { data: { id: product.id } };
        }

        const createdOptions: Array<{
          id: number;
          groupKey: 'size' | 'color';
          value: string;
          stock: number;
        }> = [];

        for (const g of groups) {
          for (const o of g.options) {
            const row = await tx.productOption.create({
              data: {
                productId: product.id,
                groupKey: g.key,
                label: g.label,
                value: o.value,
              },
              select: { id: true, groupKey: true, value: true },
            });

            if (row.groupKey !== 'size' && row.groupKey !== 'color') {
              continue;
            }

            createdOptions.push({
              id: row.id,
              groupKey: row.groupKey,
              value: row.value,
              stock: o.stock,
            });
          }
        }

        const sizes = createdOptions.filter((o) => o.groupKey === 'size');
        const colors = createdOptions.filter((o) => o.groupKey === 'color');

        if (sizes.length > 0 && colors.length > 0) {
          for (const s of sizes) {
            for (const c of colors) {
              await tx.productVariant.create({
                data: {
                  productId: product.id,
                  sizeOptionId: s.id,
                  colorOptionId: c.id,
                  stock: Math.min(s.stock, c.stock),
                  sku: `${product.id}-${s.value}-${c.value}`,
                  priceDelta: 0,
                },
              });
            }
          }
        } else if (sizes.length > 0) {
          for (const s of sizes) {
            await tx.productVariant.create({
              data: {
                productId: product.id,
                sizeOptionId: s.id,
                colorOptionId: null,
                stock: s.stock,
                sku: `${product.id}-${s.value}`,
                priceDelta: 0,
              },
            });
          }
        } else if (colors.length > 0) {
          for (const c of colors) {
            await tx.productVariant.create({
              data: {
                productId: product.id,
                sizeOptionId: null,
                colorOptionId: c.id,
                stock: c.stock,
                sku: `${product.id}-${c.value}`,
                priceDelta: 0,
              },
            });
          }
        }
      }

      return { data: { id: product.id } };
    });
  }

  private async editVariants(
    tx: Prisma.TransactionClient,
    productId: number,
    edits: VariantEditDto[],
  ) {
    const seen = new Set<number>();
    // 새 조합은 아직 잠금을 경쟁할 행이 없다.
    const ordered = [...edits].sort((a, b) => (a.id ?? Infinity) - (b.id ?? Infinity));
    for (const edit of ordered) {
      if (
        edit.stock !== undefined &&
        (!Number.isSafeInteger(edit.stock) || edit.stock < 0)
      )
        throw new BadRequestException('재고는 0 이상의 정수여야 합니다.');
      if (edit.id !== undefined) {
        if (
          seen.has(edit.id) ||
          edit.size !== undefined ||
          edit.color !== undefined ||
          (edit.stock !== undefined &&
            (edit.expectedStock == null || edit.stock == null)) ||
          (edit.stock === undefined && typeof edit.isActive !== 'boolean')
        )
          throw new BadRequestException('기존 조합의 변경 항목을 확인하세요.');
        seen.add(edit.id);
        const updated = await tx.productVariant.updateMany({
          where: { id: edit.id, productId, stock: edit.expectedStock },
          data: { stock: edit.stock, isActive: edit.isActive },
        });
        if (!updated.count)
          throw new ConflictException(
            '재고가 변경되었습니다. 다시 조회하세요.',
          );
        continue;
      }
      const optionId = async (groupKey: string, raw?: string) => {
        if (!raw?.trim()) return null;
        const value = raw.trim();
        const { id } = await tx.productOption.upsert({
          where: { productId_groupKey_value: { productId, groupKey, value } },
          update: {},
          create: { productId, groupKey, value, label: groupKey.toUpperCase() },
        });
        return id;
      };
      const sizeOptionId = await optionId('size', edit.size);
      const colorOptionId = await optionId('color', edit.color);
      const combination = { productId, sizeOptionId, colorOptionId };
      if (await tx.productVariant.findFirst({ where: combination }))
        throw new ConflictException(
          '이미 등록된 조합입니다. 기존 조합을 사용하세요.',
        );
      if (
        edit.stock == null ||
        edit.expectedStock !== undefined ||
        edit.isActive === false
      )
        throw new BadRequestException('새 조합에는 초기 재고가 필요합니다.');
      await tx.productVariant.create({
        data: { ...combination, stock: edit.stock },
      });
    }
    const active = await tx.productVariant.findMany({
      where: { productId, isActive: true },
      select: { sizeOptionId: true, colorOptionId: true },
    });
    if (
      new Set(
        active.map((v) =>
          JSON.stringify([v.sizeOptionId !== null, v.colorOptionId !== null]),
        ),
      ).size > 1
    )
      throw new BadRequestException('판매 중인 조합의 옵션 종류를 통일하세요.');
  }

  /** soft delete */
  async remove(id: number) {
    await this.prisma.product.update({
      where: { id },
      data: { isActive: false },
    });

    return { data: true };
  }
}
