import { IsOptional, IsString } from 'class-validator';

import { OrderContactDto } from './order-contact.dto';

export class CancelRequestDto extends OrderContactDto {
  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsString()
  memo?: string;
}
