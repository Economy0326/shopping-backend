import { IsEmail, IsString, MinLength } from 'class-validator';

export class LoginDto {
  @IsEmail()
  email!: string;

  @IsString()
  // 과거에 변경한 6~7자 비밀번호로도 로그인해 새 비밀번호를 설정할 수 있다.
  @MinLength(6)
  password!: string;
}
