import { Transform, Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsDefined,
  IsEnum,
  IsObject,
  Matches,
  Max,
  ValidateIf,
  IsInt,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { DB_INT_MAX } from '../../../shared/db-int';
import { PaymentMethod } from '@prisma/client';

/**
 * - 주문 items는 optionValues 기반만 허용
 * - variantId / optionIds는 프론트/유저 영역에서 아예 사용하지 않음
 */
class OptionValuesDto {
  @ValidateIf((_, value) => value !== undefined)
  @Matches(/\S/)
  @IsString()
  size?: string;

  @ValidateIf((_, value) => value !== undefined)
  @Matches(/\S/)
  @IsString()
  color?: string;
}

class OrderItemDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(DB_INT_MAX)
  confirmedUnitPrice?: number;

  @IsInt()
  @Min(1)
  @Max(DB_INT_MAX)
  productId!: number;

  @IsInt()
  @Min(1)
  @Max(DB_INT_MAX)
  qty!: number;

  @ValidateIf((_, value) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => OptionValuesDto)
  optionValues?: OptionValuesDto;
}

class AddressDto {
  @IsOptional()
  @IsString()
  zip?: string;

  @IsOptional()
  @IsString()
  zipcode?: string;

  @IsString()
  @Matches(/\S/)
  address1!: string;

  @IsString()
  address2!: string;
}

class ReceiverDto {
  @IsString()
  @Matches(/\S/)
  name!: string;

  @IsString()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.replace(/[ -]/g, '') : value,
  )
  @Matches(/^01(?:0\d{8}|[16789]\d{7,8})$/, {
    message: '국내 휴대폰 번호를 입력하세요.',
  })
  phone!: string;

  @IsOptional()
  @IsString()
  email?: string;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => AddressDto)
  address!: AddressDto;

  @IsOptional()
  @IsString()
  memo?: string;
}

class PaymentDto {
  // ✅ Prisma enum 그대로 받기
  @IsEnum(PaymentMethod)
  method!: PaymentMethod;

  @IsOptional()
  @IsString()
  depositor?: string;
}

export class CreateOrderDto {
  @IsArray()
  @ArrayNotEmpty()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items!: OrderItemDto[];

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => ReceiverDto)
  receiver!: ReceiverDto;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => PaymentDto)
  payment!: PaymentDto;
}
