import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { checkoutApp } from './checkout-http.fixture';
import { testAccount } from './admin-http.fixture';

it('publishes the exact admin bank instructions and distinguishes a cleared row from a missing row', async () => {
  const db = new PrismaService();
  const app = await checkoutApp();
  try {
    const http = request(app.getHttpServer());
    const url = '/api/v1/system/policies/bankAccount';
    const admin = await testAccount(app, db, 'admin');
    const user = await testAccount(app, db, 'user');
    expect((await http.get(url).expect(200)).body.data).toEqual({key: 'bankAccount', value: '', updatedAt: null});
    await http.put(url).send({ value: 'x' }).expect(401);
    await http.put(url).set('Authorization', user).send({ value: 'x' }).expect(403);
    for (const value of ['합성 은행 안내\n합성 예금주', '']) {
      await http.put(url).set('Authorization', admin).send({ value }).expect(200);
      expect((await http.get(url).expect(200)).body.data).toEqual({
        key: 'bankAccount', value, updatedAt: expect.any(String),
      });
    }
  } finally {
    await app.close();
    await db.$disconnect();
  }
});
