const assert = require('node:assert/strict');

module.exports = async function fulfillmentBrowser({
  page, adminPage, db, api, front, order, member, reservedStock,
}) {
  const id = order.id;
  const button = (target, name) => target.getByRole('button', { name, exact: true });
  const adminPath = '/admin/orders/' + id;
  const snapshot = order.items.map(({ variantId, name, price, qty, optionSummary }) =>
    ({ variantId, name, price, qty, optionSummary }));

  async function verify(status, returnStatus, stock, refunds = []) {
    const record = await db.order.findUniqueOrThrow({
      where: { id },
      include: { return: true, refundLogs: true, items: true },
    });
    assert.equal(record.status, status);
    assert.equal(record.return?.status ?? null, returnStatus);
    assert.equal(record.grandTotal, order.grandTotal);
    assert.deepEqual(record.items.map(({ variantId, name, price, qty, optionSummary }) =>
      ({ variantId, name, price, qty, optionSummary })), snapshot);
    const variant = await db.productVariant.findUniqueOrThrow({ where: { id: snapshot[0].variantId } });
    assert.equal(variant.stock, stock);
    assert.deepEqual(record.refundLogs.map(log => log.amount), refunds);
    return record;
  }

  async function submit(target, path, click) {
    const pending = target.waitForResponse(r => r.url() === api + path && r.request().method() === 'POST');
    await click();
    assert.equal((await pending).status(), 200, path);
  }

  async function adminAction(label, confirm, path) {
    await button(adminPage, label).click();
    await submit(adminPage, path, () => button(adminPage, confirm).click());
  }

  await page.getByRole('heading', { name: '입금 안내' }).waitFor();
  await verify('AWAITING_DEPOSIT', null, reservedStock);
  await adminPage.goto(front + adminPath);
  await adminAction('입금확인', '확인', adminPath + '/deposit-confirm');
  await verify('DEPOSIT_CONFIRMED', null, reservedStock);
  await adminPage.getByPlaceholder('송장번호').fill('fixture-tracking');
  await adminAction('발송등록', '등록', adminPath + '/ship');
  const shipped = await verify('SHIPPED', null, reservedStock);
  assert.equal(shipped.trackingNo, 'fixture-tracking');
  assert.equal(shipped.carrier, 'KOREA_POST');
  if (member) {
    await page.goto(front + '/mypage?tab=orders');
    const card = page.getByRole('article').filter({ hasText: id });
    await submit(page, '/orders/' + id + '/confirm', () => button(card, '구매확정').click());
    await card.getByRole('link', { name: '주문 상세 보기' }).click();
  } else {
    await page.goto(front + '/guest-orders');
    await page.getByPlaceholder('주문번호').fill(id);
    await page.getByPlaceholder('휴대폰 번호').fill('010 0000 0000');
    await button(page, '조회하기').click();
    await page.getByText('fixture-tracking', { exact: true }).waitFor();
    page.once('dialog', dialog => dialog.accept());
    await submit(page, '/orders/' + id + '/confirm', () => button(page, '구매확정').click());
  }
  await verify('DELIVERED', null, reservedStock);
  await button(page, '반품 신청').click();
  await page.getByPlaceholder('사유', { exact: true }).fill('fixture');
  await submit(page, '/orders/' + id + '/return-request', () => button(page, '신청').click());
  await page.getByText('REQUESTED', { exact: true }).waitFor();
  const requested = await verify('DELIVERED', 'REQUESTED', reservedStock);
  assert.equal(await db.return.count({ where: { orderId: id, status: 'REQUESTED' } }), 1);
  if (!member) return;

  await adminPage.reload();
  await adminPage.getByPlaceholder('승인 메모(선택)').fill('fixture approval');
  await adminAction('반품 승인', '승인', '/admin/returns/' + requested.return.id + '/approve');
  const approved = await verify('DELIVERED', 'APPROVED', reservedStock);
  assert.equal(approved.return.memo, 'fixture approval');
  await adminPage.getByPlaceholder('환불 메모', { exact: false }).fill('fixture refund');
  await adminAction('환불기록', '기록', adminPath + '/refund-log');
  const refunded = await verify('DELIVERED', 'REFUNDED', reservedStock + snapshot[0].qty, [order.grandTotal]);
  assert.equal(refunded.refundLogs[0].memo, 'fixture refund');
  await page.reload();
  await page.getByText('REFUNDED', { exact: true }).waitFor();
  await page.getByText(order.grandTotal + '원 / fixture refund', { exact: true }).waitFor();
  console.info('Chrome member deposit, shipping, purchase confirmation, return approval and full refund verified',
    { stockAfterOrder: reservedStock, stockAfterRefund: reservedStock + snapshot[0].qty, amount: order.grandTotal });
};
