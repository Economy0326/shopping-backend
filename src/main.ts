import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import cookieParser from 'cookie-parser';
import { ValidationPipe } from '@nestjs/common';
import { HttpExceptionFilter } from './shared/http-exception.filter';
import { ResponseTransformInterceptor } from './shared/response-transform.interceptor';
import * as express from 'express';
import * as path from 'path';
import { browserCors } from './shared/browser-origin';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();

  app.setGlobalPrefix('api/v1');

  app.enableCors(browserCors());

  app.use(cookieParser());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseTransformInterceptor());

  app.use(express.static(path.join(process.cwd(), 'public')));

  const port = Number(process.env.PORT ?? 8081);
  if (process.env.NODE_ENV === 'test') await app.listen(port, 'localhost');
  else await app.listen(port);
  console.log(`🚀 API running on port ${port} (prefix: /api/v1)`);
}
void bootstrap();
