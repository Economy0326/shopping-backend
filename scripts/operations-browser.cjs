const assert = require('node:assert/strict');

module.exports = async function operationsBrowser({ page, db, front, api, orderId }) {
  const button = name => page.getByRole('button', { name, exact: true });
  const saved = (suffix, method) => page.waitForResponse(r =>
    r.url() === api + suffix && r.request().method() === method && r.status() === 200);

  await page.goto(front + '/admin/bank-account');
  const instructions = '합성 주문 입금 안내';
  await page.getByRole('textbox').last().fill(instructions);
  await Promise.all([saved('/system/policies/bankAccount', 'PUT'), button('저장').click()]);
  await page.goto(front + '/order/' + orderId);
  await page.getByText(instructions, {exact:true}).waitFor();
  await button('취소 요청').click();
  await page.getByPlaceholder('취소 사유(선택)').fill('합성 취소 사유');
  await Promise.all([saved('/orders/' + orderId + '/cancel-request', 'POST'), button('요청').click()]);
  await page.getByText('취소 사유 합성 취소 사유', {exact:true}).waitFor();
  await page.goto(front + '/mypage?tab=cancellations');
  // 실제 인쇄 장치 대신 브라우저가 인쇄 함수에 전달하는 문서 내용을 읽는다.
  await page.evaluate(() => {
    const open = window.open.bind(window);
    window.open = (...args) => {
      const popup = open(...args);
      if (popup) popup.print = () => { window.printedCancellation = popup.document.body.textContent; };
      return popup;
    };
  });
  const card = page.getByRole('article').filter({ hasText: orderId });
  await card.getByRole('button', { name: '취소 내역 인쇄', exact:true }).click();
  await page.waitForFunction(() => Boolean(window.printedCancellation));
  const printed = await page.evaluate(() => window.printedCancellation);
  assert.ok(printed.includes(orderId), 'printed order number');
  assert.ok(printed.includes('합성 취소 사유'), 'printed first cancellation reason');
  assert.ok(printed.includes('주문 당시 총액 100원'), 'printed order snapshot price');
  assert.ok(printed.includes('등록된 환불 기록이 없습니다.'));
  console.log('Chrome: bank instructions, customer cancellation and printed snapshot passed');

  await page.goto(front + '/admin/notices');
  await button('new').click();
  await page.getByPlaceholder('제목', {exact:true}).fill('합성 공지');
  await page.getByPlaceholder('내용', {exact:true}).fill('등록 본문');
  await Promise.all([saved('/admin/notices', 'POST'), button('저장').click()]);
  await page.getByText('등록 본문', {exact:true}).first().waitFor();
  await button('edit').click();
  await page.getByPlaceholder('내용', {exact:true}).fill('수정 본문');
  await button('저장').click();
  await page.getByText('수정 본문', {exact:true}).first().waitFor();
  const ret = await db.return.findFirstOrThrow({where:{status:'REQUESTED'}});
  await page.goto(front + '/admin/returns');
  await page.getByPlaceholder('orderId 검색').fill(ret.orderId);
  await button('검색').click();
  await page.getByRole('combobox').selectOption('REQUESTED');
  await page.getByRole('link', { name:ret.orderId, exact:true }).waitFor();
  await page.getByRole('combobox').selectOption('REJECTED');
  await page.getByText('반품이 없습니다.', {exact:true}).waitFor();
  console.log('Chrome: notice creation and editing, return filters and empty results passed');
};
