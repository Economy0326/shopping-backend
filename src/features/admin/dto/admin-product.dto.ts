import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  Min,
  Max,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { DB_INT_MAX } from '../../../shared/db-int';

class OptionGroupOptionDto {
  @IsString() value!: string;
  @IsOptional() @IsInt() @Min(0) stock?: number; // 프론트가 stock을 함께 보냄(0 가능)
}

class OptionGroupDto {
  @IsString() key!: string; // size|color (지금은 2그룹 고정 기준)
  @IsOptional() @IsString() label?: string; // SIZE|COLOR
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OptionGroupOptionDto)
  options!: OptionGroupOptionDto[];
}

export class VariantEditDto {
  @IsOptional() @IsInt() @Min(1) id?: number;
  @IsOptional() @IsString() size?: string;
  @IsOptional() @IsString() color?: string;
  @IsOptional() @IsInt() @Min(0) expectedStock?: number;
  @IsOptional() @IsInt() @Min(0) stock?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class AdminUpsertProductDto {
  @IsOptional() @IsISO8601() expectedUpdatedAt?: string;
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VariantEditDto)
  variantEdits?: VariantEditDto[];
  @IsString() categorySlug!: string;
  @IsString() name!: string;

  @ValidateIf((_, value) => value !== undefined) @IsInt() @Min(0) @Max(DB_INT_MAX) price?: number;
  @IsOptional() @IsString() description?: string;

  @IsOptional() @IsString() sizeGuideText?: string;
  @IsOptional() @IsString() productInfoText?: string;
  @IsOptional() @IsString() sizeGuideMdUrl?: string;
  @IsOptional() @IsString() productInfoMdUrl?: string;
  @IsOptional() @IsString() lookMdUrl?: string;

  @IsOptional() @IsBoolean() isActive?: boolean;

  // 프론트가 url string[]로 보내는 형태
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  images?: string[];

  // optionGroups 그대로
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OptionGroupDto)
  optionGroups?: OptionGroupDto[];
}
