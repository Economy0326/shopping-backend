const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

module.exports = async function checkoutBrowser({
  browser,
  db,
  front,
  api,
  productId,
  postAsAdmin,
}) {
  for (const member of [true, false]) {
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
      let owner = null;
      if (member) {
        const response = await context.request.post(api + '/auth/register', {
          data: {
            email: randomUUID() + '@example.invalid',
            password: randomUUID(),
          },
        });
        assert.equal(response.status(), 200);
        owner = (await response.json()).data.user.id;
      }
      const page = await context.newPage();
      await page.goto(front + '/product/' + productId);
      await page.getByRole('radio', { name: '사이즈 M' }).click();
      await page.getByRole('radio', { name: '색상 blue' }).click();
      await page
        .getByRole('button', { name: 'BUY!', exact: true })
        .last()
        .click();
      await page.getByRole('button', { name: '선택 상품 결제하기' }).click();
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
      if (!member) {
        await db.product.update({ where: { id: productId }, data: { price: 125 } });
        await page.getByRole('button', { name: '주문 생성', exact: true }).click();
        await page.getByText('변경된 주문 금액을 확인해주세요', { exact: true }).waitFor();
        assert.deepEqual(await readState(), before);
        await page.getByRole('button', { name: '변경된 가격 확인' }).click();
        await page.getByText('합계: 125원', { exact: true }).waitFor();
        assert.deepEqual(await readState(), before);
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
      assert.equal(order.grandTotal, member ? 100 : 125);
      assert.equal(order.items[0].price, order.grandTotal);
      assert.equal(order.items[0].qty, 1);
      if (!member) {
        await postAsAdmin('/admin/orders/' + id + '/deposit-confirm', {});
        await postAsAdmin('/admin/orders/' + id + '/ship', {
          carrier: 'KOREA_POST',
          trackingNo: 'fixture',
        });
        await postAsAdmin('/admin/orders/' + id + '/deliver', {});
        await page.goto(front + '/guest-orders');
        await page.getByPlaceholder('주문번호').fill(id);
        await page.getByPlaceholder('휴대폰 번호').fill('010 0000 0000');
        await page.getByRole('button', { name: '조회하기' }).click();
        await page
          .getByRole('button', { name: '반품 신청', exact: true })
          .click();
        await page.getByPlaceholder('사유').fill('fixture');
        await page.getByRole('button', { name: '신청', exact: true }).click();
        await page.getByText('REQUESTED', { exact: true }).waitFor();
        assert.equal(
          await db.return.count({
            where: { orderId: id, status: 'REQUESTED' },
          }),
          1,
        );
      }
      assert.deepEqual(contactsInUrls, []);
      console.info(
        member
          ? 'Member checkout verified'
          : 'Guest checkout, lookup and return verified',
      );
    } finally {
      await context.close();
    }
  }
};
