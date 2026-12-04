import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { ReturnStatus } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { checkoutApp } from './checkout-http.fixture';
import { testAccount } from './admin-http.fixture';

const db = new PrismaService();
let app: Awaited<ReturnType<typeof checkoutApp>>;
let auth: string;
let user: string;
const http = () => request(app.getHttpServer());
beforeAll(async () => {
  app = await checkoutApp();
  auth = await testAccount(app, db, 'admin');
  user = await testAccount(app, db, 'user');
});
afterAll(async () => { await app?.close(); await db.$disconnect(); });

it('edits a notice via PATCH and retains public read and admin-only writes', async () => {
  const url = '/api/v1/admin/notices';
  const body = { title: 'notice-' + randomUUID(), body: 'draft' };
  await http().post(url).send(body).expect(401);
  await http().post(url).set('Authorization', user).send(body).expect(403);
  const created = await http().post(url).set('Authorization', auth).send(body).expect(200);
  const id = created.body.data.id;
  await http().put(url + '/' + id).set('Authorization', auth).send({body:'update'}).expect(404);
  await http().patch(url + '/' + id).set('Authorization', auth).send({body:'published'}).expect(200);
  const list = await http().get(url).set('Authorization', auth).query({q:body.title}).expect(200);
  expect(list.body.data).toEqual([expect.objectContaining({id, body:'published'})]);
  const detail = await http().get('/api/v1/notices/' + id).expect(200);
  expect(detail.body.data.body).toBe('published');
  await http().delete(url + '/' + id).set('Authorization', auth).expect(200);
});

it('filters the entire return list and total before pagination', async () => {
  const prefix = 'O-' + randomUUID();
  const statuses: ReturnStatus[] = ['APPROVED','REQUESTED','APPROVED'];
  for (const [i,status] of statuses.entries()) {
    await db.order.create({ data: {
      id: prefix + '-' + i, expiresAt: new Date(), receiverName:'test', receiverPhone:'0',
      zip:'',address1:'',address2:'',grandTotal:0, return:{create:{reason:'test',status}},
    } });
  }
  const url = '/api/v1/admin/returns';
  await http().get(url).expect(401);
  await http().get(url).set('Authorization',user).expect(403);
  const list = (query: object) => http().get(url).set('Authorization',auth).query(query);
  const filter = { status:'APPROVED', q:'  '+prefix.toLowerCase()+'  ', size:1 };
  const ids: string[] = [];
  for (const page of [1,2]) {
    const r = await list({...filter,page}).expect(200);
    expect(r.body.meta).toMatchObject({page,total:2});
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0].status).toBe('APPROVED');
    ids.push(r.body.data[0].orderId);
  }
  expect(ids.sort()).toEqual([prefix+'-0',prefix+'-2']);
  const blank = await list({q:prefix,status:'REJECTED'}).expect(200);
  expect(blank.body.data).toEqual([]);
  expect(blank.body.meta.total).toBe(0);
  await list({status:'wrong'}).expect(400);
  await list({q:'x'.repeat(101)}).expect(400);
  await list({page:'1.5'}).expect(400);
  await list({size:'invalid'}).expect(400);
  const invalid = await list({q:'example@invalid'}).expect(400);
  expect(JSON.stringify(invalid.body)).not.toContain('example@invalid');
});
