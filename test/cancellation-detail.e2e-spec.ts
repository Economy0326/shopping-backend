import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { checkoutApp, checkoutBody } from './checkout-http.fixture';
import { testAccount } from './admin-http.fixture';
import { product, phone } from './order-workflow.fixture';

const db = new PrismaService();
let app: Awaited<ReturnType<typeof checkoutApp>>;
beforeAll(async () => { app = await checkoutApp(); });
afterAll(async () => { await app?.close(); await db.$disconnect(); });

it.each(['member','guest'])('records the first %s reason and exposes snapshots only on authorized detail', async owner => {
  const http = request(app.getHttpServer());
  const p = await product(db, 1, 125);
  const token = owner === 'member' ? await testAccount(app, db, 'user') : null;
  const admin = await testAccount(app, db, 'admin');
  const path = '/api/v1/orders';
  const create = http.post(path).set('Idempotency-Key', randomUUID());
  if (token) create.set('Authorization',token);
  const {body} = await create.send(checkoutBody(p.productId)).expect(200);
  const id: string = body.data.id;
  const cancel = (reason: string) => {
    const req = http.post(path + '/' + id + '/cancel-request');
    if (token) req.set('Authorization',token);
    return req.send({reason,memo:'  first memo  ', ...(!token ? {phone} : {})});
  };
  await cancel('x'.repeat(201)).expect(400);
  expect((await db.order.findUniqueOrThrow({where:{id}})).status).toBe('AWAITING_DEPOSIT');
  await cancel('  first reason  ').expect(200);
  await cancel('later reason').expect(200);
  const detail = token ? await http.get(path+'/'+id).set('Authorization',token).expect(200)
    : await http.post(path+'/guest/lookup').send({orderId:id,phone}).expect(200);
  const expected = {id, status:'CANCELED', cancelSource:'CUSTOMER', cancelReason:'first reason',
    cancelMemo:'first memo', canceledAt:expect.any(String), amounts:{grandTotal:125},
    items:[{name:'test',unitPrice:125,qty:1,lineTotal:125}], refundLogs:[]};
  expect(detail.body.data).toMatchObject(expected);
  const adminDetail = await http.get('/api/v1/admin/orders/'+id).set('Authorization',admin).expect(200);
  expect(adminDetail.body.data).toMatchObject({cancelSource:'CUSTOMER',cancelReason:'first reason',cancelMemo:'first memo'});
  expect((await db.productVariant.findUniqueOrThrow({where:{id:p.variantId}})).stock).toBe(1);
});
