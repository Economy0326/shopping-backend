import { IsNotEmpty, IsString } from 'class-validator';
import { OrderContactDto } from './order-contact.dto';

export class GuestOrderLookupDto extends OrderContactDto {
  @IsString()
  @IsNotEmpty()
  orderId!: string;
}
