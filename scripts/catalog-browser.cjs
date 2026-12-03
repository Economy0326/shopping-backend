// npm run test:e2e -- --browser 로 생성한 일회용 클러스터만 사용한다.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { chromium } = require('../.tmp/browser/node_modules/playwright-core');
const verifyCluster = require('../test/verify-cluster.cjs');
const front = 'http://localhost:3001';
const api = 'http://localhost:8081/api/v1';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function smoke() {
  await verifyCluster();
  const db = new PrismaClient();
  const children = [];
  let browser;
  try {
    for (const port of [3001, 8081]) {
      const probe = net.createServer();
      probe.listen(port);
      await once(probe, 'listening');
      await new Promise((resolve) => probe.close(resolve));
    }
    const launch = (cwd, file, env) => {
      const child = spawn(process.execPath, [file], {
        cwd,
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env, ...env },
      });
      children.push(child);
    };
    launch(process.cwd(), 'dist/src/main.js', {
      PORT: '8081',
      CORS_ORIGIN: front,
    });
    launch(
      path.resolve('../shopping-frontend'),
      'node_modules/react-scripts/scripts/start.js',
      {
        NODE_ENV: 'development',
        BROWSER: 'none',
        HOST: 'localhost',
        REACT_APP_API_BASE: new URL(api).origin,
        REACT_APP_API_PREFIX: new URL(api).pathname,
        PORT: '3001',
      },
    );
    for (const url of [api + '/health', front]) {
      const end = Date.now() + 120000;
      while (
        !(await fetch(url).then(
          (r) => r.ok,
          () => false,
        ))
      ) {
        if (children.some((p) => p.exitCode !== null) || Date.now() > end)
          throw Error('Server failed to start: ' + url);
        await sleep(500);
      }
    }
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const context = await browser.newContext();
    const foreign = [];
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (![front, new URL(api).origin].includes(url.origin)) {
        foreign.push(url.origin);
        return route.abort();
      }
      return route.continue();
    });
    const page = await context.newPage();
    await page.goto(front);
    const credentials = {
      email: 'fixture@example.invalid',
      password: randomUUID(),
    };
    const post = async (endpoint, data, headers = {}) => {
      const response = await context.request.post(api + endpoint, {
        data,
        headers,
      });
      assert.equal(response.status(), 200, endpoint);
      return (await response.json()).data;
    };
    await post('/auth/register', credentials);
    await db.user.update({
      where: { email: credentials.email },
      data: { role: 'admin' },
    });
    await db.category.create({ data: { slug: 'outer', name: 'outer' } });
    const login = await post('/auth/login', credentials);
    const auth = { Authorization: 'Bearer ' + login.accessToken };
    await page.goto(front + '/admin/products/new');
    await page.getByLabel('상품명').fill('sample');
    await page.getByLabel('카테고리').selectOption('outer');
    await page.getByLabel('가격').fill('100');
    await page.getByLabel('사이즈', { exact: true }).first().fill('M');
    await page.getByLabel('색상', { exact: true }).first().fill('blue');
    await page.getByLabel('조합 재고').first().fill('3');
    await page.getByRole('button', { name: '조합 추가' }).click();
    await page.getByLabel('사이즈', { exact: true }).last().fill('M');
    await page.getByLabel('색상', { exact: true }).last().fill('red');
    await page.getByLabel('조합 재고').last().fill('2');
    const created = page.waitForResponse(r => r.url() === api + '/admin/products' && r.request().method() === 'POST');
    await page.getByRole('button', { name: '상품 등록', exact: true }).click();
    const response = await created;
    assert.equal(response.status(), 200);
    const { id } = (await response.json()).data;
    await page.waitForURL(front + '/product/' + id);
    await page.goto(front + '/admin/products/' + id + '/edit');
    await page.getByLabel('조합 재고').first().fill('4');
    await page.getByRole('button', { name: '상품 수정', exact: true }).click();
    await page.waitForURL('**/admin/products');
    const stocks = await db.productVariant.findMany({ where: { productId: id }, orderBy: { id: 'asc' } });
    assert.deepEqual(stocks.map(row => row.stock), [4, 2]);
    const excluded = await post('/admin/products', {
      name: 'unselected fixture', categorySlug: 'outer', price: 700,
      variantEdits: [
        { size: 'M', color: 'blue', stock: 2 },
        { size: 'M', color: 'red', stock: 6 },
        { size: 'L', color: 'blue', stock: 6 },
      ],
    }, auth);
    const order = await post(
      '/orders',
      {
        items: [
          { productId: id, qty: 1, optionValues: { size: 'M', color: 'blue' } },
        ],
        receiver: {
          name: 'fixture',
          phone: '01000000000',
          address: { zip: '0', address1: 'test', address2: 'test' },
        },
        payment: { method: 'BANK_TRANSFER' },
      },
      auth,
    );
    const state = () =>
      db.productVariant.findMany({
        where: { productId: id },
        orderBy: { id: 'asc' },
        select: { id: true, stock: true },
      });
    const before = await state();
    await page.goto(front + '/admin/products/' + id + '/edit');
    await page.getByLabel('한 줄 설명').fill('browser edit');
    await page.getByRole('checkbox').nth(1).uncheck();
    await page.getByRole('button', { name: '상품 수정', exact: true }).click();
    await page.waitForURL('**/admin/products');
    assert.deepEqual(await state(), before);
    const item = await db.orderItem.findFirstOrThrow({
      where: { orderId: order.id },
    });
    assert.equal(item.variantId, before[0].id);
    assert.equal(item.price, 100);
    await page.goto(front + '/product/' + id);
    await page.getByRole('radio', { name: '사이즈 M' }).click();
    await page.getByRole('radio', { name: '색상 blue' }).click();
    assert.equal(
      await page.getByRole('radio', { name: '색상 red' }).count(),
      0,
    );
    assert.ok(
      await page
        .getByRole('button', { name: 'BUY!', exact: true })
        .last()
        .isEnabled(),
    );
    const cookies = await context.cookies();
    assert.ok(
      cookies.some(
        (c) =>
          c.name === 'shopping_refresh_token' && c.httpOnly && c.path === '/',
      ),
    );
    assert.ok(!cookies.some((c) => c.name === 'refresh_token'));
    assert.ok(
      !foreign.some((origin) =>
        ['http://localhost:3000', 'http://localhost:8080'].includes(origin),
      ),
    );
    console.log(
      'Isolated Chrome: authenticated edit, stock, reference, active selection and cookie checks passed',
      before,
    );
    const guestReturnId = await require('./checkout-browser.cjs')({
      browser, db, front, api, productId: id, excludedId: excluded.id, adminPage: page,
    });
    await require('./session-cart-browser.cjs')({ browser, db, front, api, productId: id });
    await require('./operations-browser.cjs')({ page, db, front, api, orderId: order.id, guestReturnId });
    const stockBeforeStop = await state();
    await page.goto(front + '/admin/products/' + id + '/edit');
    await page.getByRole('button', { name: '판매 중지', exact: true }).click();
    const stopped = page.waitForResponse(r => r.request().method() === 'DELETE' && r.url() === api + '/admin/products/' + id);
    await page.getByRole('button', { name: '중지 확인' }).click();
    assert.equal((await stopped).status(), 200);
    await page.waitForURL('**/admin/products');
    const row = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'sample', exact: true }) });
    await row.getByText('판매 중지됨').waitFor();
    assert.equal(await row.getByRole('link', { name: '상품 상세 보기' }).count(), 0);
    assert.equal((await context.request.get(api + '/products/' + id)).status(), 404);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id } })).isActive, false);
    assert.deepEqual(await state(), stockBeforeStop);
    assert.deepEqual(await db.orderItem.findUniqueOrThrow({ where: { id: item.id } }), item);
    console.log('Chrome: stopped product is hidden, existing order snapshot and variant stocks preserved');

  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      await Promise.all(
        children.map(async (p) => {
          if (p.exitCode === null && p.signalCode === null) {
            const done = once(p, 'exit');
            p.kill();
            await done;
          }
        }),
      );
      await db.$disconnect();
    }
  }
}
smoke().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
