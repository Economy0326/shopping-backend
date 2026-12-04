import { IsOptional, IsString } from 'class-validator';

import { OrderContactDto } from './order-contact.dto';

export class ReturnRequestDto extends OrderContactDto {
  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsString()
  memo?: string;
}
