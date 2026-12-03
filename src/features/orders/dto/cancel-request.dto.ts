import { IsOptional, IsString, MaxLength } from 'class-validator';

import { OrderContactDto } from './order-contact.dto';

export class CancelRequestDto extends OrderContactDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  memo?: string;
}
