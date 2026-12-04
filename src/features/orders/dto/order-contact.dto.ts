import { IsString, Matches, ValidateIf } from 'class-validator';

export class OrderContactDto {
  // 과거 주문의 국가번호, 괄호, 하이픈 표기는 소유권 비교에서 정규화한다.
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Matches(/^\+?(?=[\d ()-]*\d)[\d ()-]+$/, {
    message: '연락처 형식을 확인하세요.',
  })
  phone?: string;
}
