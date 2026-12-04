import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';

export async function testAccount(app: INestApplication, db: PrismaService, role: 'user' | 'admin') {
  const credentials = { email: randomUUID() + '@example.invalid', password: randomUUID() };
  const http = request(app.getHttpServer());
  const registered = await http.post('/api/v1/auth/register').send(credentials).expect(200);
  if (role === 'user') return 'Bearer ' + registered.body.data.accessToken;
  await db.user.update({ where: { id: registered.body.data.user.id }, data: { role } });
  const login = await http.post('/api/v1/auth/login').send(credentials).expect(200);
  return 'Bearer ' + login.body.data.accessToken;
}
