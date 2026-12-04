import { validateSync } from 'class-validator';
import { ChangePasswordDto } from './change-password.dto';
import { LoginDto } from './login.dto';
import { RegisterDto } from './register.dto';

const email = 'fixture@example.invalid';

it.each([6, 7, 8])(
  'preserves login and rotation for an existing %i-character password',
  (length) => {
    const password = 'x'.repeat(length);
    const login = Object.assign(new LoginDto(), { email, password });
    const change = Object.assign(new ChangePasswordDto(), {
      currentPassword: password,
      newPassword: 'abcdefgh',
    });
    expect(validateSync(login)).toHaveLength(0);
    expect(validateSync(change)).toHaveLength(0);
  },
);

it.each([5, 6, 7, 8, 12])(
  'applies the same minimum on registration and change at %i characters',
  (length) => {
    const password = 'x'.repeat(length);
    const registration = Object.assign(new RegisterDto(), { email, password });
    const change = Object.assign(new ChangePasswordDto(), {
      currentPassword: 'fixture',
      newPassword: password,
    });
    expect(validateSync(registration).length === 0).toBe(length >= 8);
    expect(validateSync(change).length === 0).toBe(length >= 8);
  },
);
