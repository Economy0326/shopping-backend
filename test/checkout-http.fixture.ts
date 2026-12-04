import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { HttpExceptionFilter } from '../src/shared/http-exception.filter';
import { ResponseTransformInterceptor } from '../src/shared/response-transform.interceptor';
import { phone } from './order-workflow.fixture';

export async function checkoutApp(configure?: (app: import('@nestjs/common').INestApplication) => void) {
  const module = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = module.createNestApplication();
  app.use(cookieParser());
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseTransformInterceptor());
  configure?.(app);
  await app.init();
  return app;
}

export function checkoutBody(productId: number) {
  return {
    items: [{ productId, qty: 1 }],
    receiver: {
      name: 'fixture',
      phone,
      address: { zip: '0', address1: 'test', address2: '' },
    },
    payment: { method: 'BANK_TRANSFER' },
  };
}
