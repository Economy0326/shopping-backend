const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

module.exports = async function checkoutBrowser({
  browser,
  db,
  front,
  api,
  productId,
  excludedId,
  adminPage,
}) {
  let guestReturnId;
  let memberOrderId;
  await db.productVariant.updateMany({ where: { productId, isActive: true }, data: { priceDelta: -5 } });
  await db.productVariant.updateMany({ where: { productId: excludedId }, data: { priceDelta: 5 } });
  for (const scenario of ['member', 'guest-return', 'guest-cancel']) {
    const member = scenario === 'member';
    const context = await browser.newContext();
    try {
      const contactsInUrls = [];
      await context.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.has('phone')) contactsInUrls.push(url.pathname);
        return [front, new URL(api).origin].includes(url.origin)
          ? route.continue()
          : route.abort();
      });
      // 주소 제공자만 합성 응답으로 대체해 외부 서비스를 호출하지 않는다.
      await context.addInitScript(() => {
        window.daum = {
          Postcode: function ({ oncomplete }) {
            this.open = () =>
              oncomplete({
                userSelectedType: 'R',
                roadAddress: 'test',
                zonecode: '00000',
              });
          },
        };
      });
      const page = await context.newPage();
      let owner = null;
      if (member) {
        const credentials = { email: randomUUID() + '@example.invalid', password: randomUUID() };
        const response = await context.request.post(api + '/auth/register', {
          data: credentials,
        });
        assert.equal(response.status(), 200);
        owner = (await response.json()).data.user.id;
        await context.clearCookies();
        await page.goto(front);
        await page.getByRole('button', { name: 'LOGIN', exact: true }).click();
        await page.getByPlaceholder('EMAIL', { exact: true }).fill(credentials.email);
        await page.getByPlaceholder('PW', { exact: true }).fill(credentials.password);
        await page.getByPlaceholder('PW', { exact: true }).press('Enter');
        await page.getByRole('button', { name: 'LOGOUT', exact: true }).waitFor();
        await addToBag(excludedId, 705);
        await page.getByText('705WON', { exact: true }).waitFor();
        await page.getByTitle('증가', { exact: true }).click();
        await page.getByText('1,410WON', { exact: true }).waitFor();
        assert.ok(await page.getByTitle('재고 부족', { exact: true }).isDisabled());
        await page.getByTitle('감소', { exact: true }).click();
      }
      async function addToBag(id, selectedPrice) {
        await page.goto(front + '/category/outer');
        const card = page.locator('article a[href="/product/' + id + '"]');
        const imageWidth = await card.getByRole('img').evaluate(async image => {
          await image.decode();
          return image.naturalWidth;
        });
        assert.ok(imageWidth > 0, 'image-free product has a visible catalog thumbnail');
        await card.click();
        await page.waitForURL(front + '/product/' + id);
        await page.getByRole('radio', { name: '사이즈 M' }).click();
        await page.getByRole('radio', { name: '색상 blue' }).click();
        await page.getByText('PRICE ' + selectedPrice + ' WON', { exact: true }).waitFor();
        await page.getByRole('button', { name: 'BUY!', exact: true }).last().click();
        await page.waitForURL(front + '/cart');
      }
      const selectedPrice = member ? 95 : scenario === 'guest-return' ? 100 : 125;
      await addToBag(productId, selectedPrice);
      if (member) {
        const excluded = page.locator('section').filter({ has: page.getByText('unselected fixture', { exact: true }) });
        await excluded.locator('button[title="선택"][aria-pressed="true"]').click();
      }
      await page.getByText(selectedPrice + 'WON', { exact: true }).waitFor();
      await page.getByText(/\(-5원\)/).waitFor();
      await page.getByRole('button', { name: '선택 상품 결제하기' }).click();
      await page.getByText('합계: ' + selectedPrice + '원', { exact: true }).waitFor();
      await page.getByPlaceholder('이름', { exact: true }).fill('fixture');
      await page.getByPlaceholder('휴대폰 번호').fill('010-0000-0000');
      await page.getByRole('button', { name: '주소검색' }).click();
      await page.getByPlaceholder('상세주소').fill('test');
      await page.getByPlaceholder('입금자명').fill('fixture');
      await page.locator('#agree').check();
      if (member) await page.locator('#saveDefault').uncheck();
      let committed;
      let attemptKey;
      const readState = async () => ({
        orders: await db.order.count({ where: { items: { some: { productId } } } }),
        receipts: await db.checkoutAttempt.count(),
        stock: (await db.productVariant.aggregate({ where: { productId }, _sum: { stock: true } }))._sum.stock,
      });
      const before = await readState();
      const variants = () => db.productVariant.findMany({
        where: { productId: { in: [productId, excludedId] } }, orderBy: { id: 'asc' },
        select: { id: true, stock: true },
      });
      const baselineStocks = await variants();
      if (scenario !== 'guest-cancel') {
        const newPrice = member ? 100 : 125;
        await db.product.update({ where: { id: productId }, data: { price: newPrice + 5 } });
        await page.getByRole('button', { name: '주문 생성', exact: true }).click();
        await page.getByText('변경된 주문 금액을 확인해주세요', { exact: true }).waitFor();
        assert.deepEqual(await readState(), before);
        await page.getByRole('button', { name: '변경된 가격 확인' }).click();
        await page.getByText('합계: ' + newPrice + '원', { exact: true }).waitFor();
        assert.deepEqual(await readState(), before);
      }
      if (member) {
        await page.route(api + '/orders', async route => {
          const upstream = await route.fetch();
          assert.equal(upstream.status(), 200);
          committed = (await upstream.json()).data.id;
          assert.ok(await db.order.findUnique({ where: { id: committed } }));
          attemptKey = route.request().headers()['idempotency-key'];
          await route.abort('failed');
        }, { times: 1 });
        await page.getByRole('button', { name: '주문 생성', exact: true }).click();
        await page.getByText('주문 결과를 확인하지 못했습니다', { exact: true }).waitFor();
        assert.deepEqual(await readState(), { orders: before.orders + 1, receipts: before.receipts + 1, stock: before.stock - 1 });
      }
      const submitted = page.waitForResponse(
        (res) =>
          res.url() === api + '/orders' && res.request().method() === 'POST',
      );
      await page
        .getByRole('button', { name: '주문 생성', exact: true })
        .click();
      const response = await submitted;
      assert.equal(response.status(), 200);
      const id = (await response.json()).data.id;
      if (member) {
        memberOrderId = id;
        assert.equal(id, committed);
        assert.ok(attemptKey);
        assert.equal(response.request().headers()['idempotency-key'], attemptKey);
        const after = await readState();
        assert.deepEqual(after, { orders: before.orders + 1, receipts: before.receipts + 1, stock: before.stock - 1 });
        console.info('Chrome post-commit response loss and replay', { before, after });
      }
      await page.waitForURL(
        front + (member ? '/order/' : '/guest-orders/') + id,
      );
      const order = await db.order.findUniqueOrThrow({
        where: { id },
        include: { items: true },
      });
      assert.equal(order.userId, owner);
      assert.equal(order.items.length, 1);
      assert.equal(order.items[0].productId, productId);
      assert.equal(order.items[0].name, 'sample');
      assert.equal(order.items[0].optionSummary, 'blue / M');
      assert.equal(order.paymentMethod, 'BANK_TRANSFER');
      assert.equal(order.depositor, 'fixture');
      assert.equal(order.grandTotal, member ? 100 : 125);
      assert.equal(order.items[0].price, order.grandTotal);
      assert.equal(order.items[0].qty, 1);
      const variantId = order.items[0].variantId;
      const reserved = baselineStocks.map(row => ({ ...row, stock: row.stock - (row.id === variantId ? 1 : 0) }));
      assert.deepEqual(await variants(), reserved);
      if (scenario === 'guest-cancel') {
        await page.goto(front + '/guest-orders');
        for (const [orderId, contact] of [[id, '010 1111 1111'], [memberOrderId, '010 0000 0000']]) {
          await page.getByPlaceholder('주문번호').fill(orderId);
          await page.getByPlaceholder('휴대폰 번호').fill(contact);
          const denied = page.waitForResponse(r => r.request().method() === 'POST' && r.url() === api + '/orders/guest/lookup');
          await page.getByRole('button', { name: '조회하기' }).click();
          assert.equal((await denied).status(), 403);
          assert.equal(page.url(), front + '/guest-orders');
        }
        await page.getByPlaceholder('주문번호').fill(id);
        await page.getByPlaceholder('휴대폰 번호').fill('010 0000 0000');
        await page.getByRole('button', { name: '조회하기' }).click();
        await page.getByRole('button', { name: '취소 요청', exact: true }).click();
        await page.getByPlaceholder('취소 사유(선택)').fill('guest fixture cancellation');
        await page.getByRole('button', { name: '요청', exact: true }).click();
        await page.getByText('취소 사유 guest fixture cancellation', { exact: true }).waitFor();
        const canceled = await db.order.findUniqueOrThrow({ where: { id }, include: { return: true, refundLogs: true } });
        assert.equal(canceled.status, 'CANCELED');
        assert.equal(canceled.cancelSource, 'CUSTOMER');
        assert.equal(canceled.cancelReason, 'guest fixture cancellation');
        assert.equal(canceled.return, null);
        assert.deepEqual(canceled.refundLogs, []);
        assert.deepEqual(await variants(), baselineStocks);
      } else {
        await require('./fulfillment-browser.cjs')({
          page, adminPage, db, api, front, order, member,
          reservedStock: reserved.find(row => row.id === variantId).stock,
        });
        if (member) {
          await page.goto(front + '/cart');
          await page.getByText('unselected fixture', { exact: true }).waitFor();
          assert.equal(await page.getByText('sample', { exact: true }).count(), 0);
          assert.deepEqual(await variants(), baselineStocks);
        } else {
          guestReturnId = id;
          assert.deepEqual(await variants(), reserved);
        }
      }
      assert.deepEqual(contactsInUrls, []);
      console.info('Chrome checkout verified', scenario, { baselineStocks, after: await variants() });
    } finally {
      await context.close();
    }
  }
  return guestReturnId;
};
