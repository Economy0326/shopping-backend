const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

module.exports = async function sessionCartBrowser({ browser, db, front, api, productId }) {
  const accounts = [];
  const setup = await browser.newContext();
  try {
    for (let i = 0; i < 2; i++) {
      const credentials = { email: randomUUID() + '@example.invalid', password: randomUUID() };
      const res = await setup.request.post(api + '/auth/register', { data: credentials });
      assert.equal(res.status(), 200);
      accounts.push({ ...credentials, id: (await res.json()).data.user.id });
    }
  } finally {
    await setup.close();
  }

  const context = await browser.newContext();
  try {
    await context.route('**/*', route => {
      const origin = new URL(route.request().url()).origin;
      return [front, new URL(api).origin].includes(origin) ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    const button = name => page.getByRole('button', { name, exact: true });
    const login = async account => {
      await button('LOGIN').click();
      await page.getByPlaceholder('EMAIL', { exact: true }).fill(account.email);
      await page.getByPlaceholder('PW', { exact: true }).fill(account.password);
      await page.getByPlaceholder('PW', { exact: true }).press('Enter');
      await button('LOGOUT').waitFor();
    };
    const logout = async account => {
      const complete = page.waitForResponse(r => r.url() === api + '/auth/logout' && r.request().method() === 'POST');
      await button('LOGOUT').click();
      assert.equal((await complete).status(), 200);
      await button('LOGIN').waitFor();
      assert.equal(await db.refreshSession.count({ where: { userId: account.id, revokedAt: null } }), 0);
    };
    const empty = async () => {
      await button('BAG').click();
      await page.getByText('NOTHING', { exact: true }).waitFor();
    };
    await page.goto(front + '/cart');
    await page.getByText('NOTHING', { exact: true }).waitFor();
    await login(accounts[0]);
    await page.goto(front + '/product/' + productId);
    await page.getByRole('radio', { name: '사이즈 M' }).click();
    await page.getByRole('radio', { name: '색상 blue' }).click();
    await button('BUY!').last().click();
    await button('선택 상품 결제하기').click();
    await page.getByRole('heading', { name: '주문서 작성' }).waitFor();

    let refreshes = 0;
    const track = req => { if (req.url() === api + '/auth/refresh' && req.method() === 'POST') refreshes++; };
    page.on('request', track);
    await page.reload();
    await page.getByRole('heading', { name: '주문서 작성' }).waitFor();
    await button('LOGOUT').waitFor();
    assert.equal(new URL(page.url()).pathname, '/checkout');
    assert.equal(refreshes, 1);
    page.off('request', track);
    await logout(accounts[0]);
    await empty();
    await login(accounts[1]);
    await empty();
    await logout(accounts[1]);
    await login(accounts[0]);
    await button('BAG').click();
    await button('선택 상품 결제하기').click();
    await page.getByRole('heading', { name: '주문서 작성' }).waitFor();
    console.info('Isolated Chrome: checkout restored after 1 refresh, guest and B empty, A selection restored, logout revoked session');

    await page.goto(front + '/auth/signup');
    await button('LOGOUT').waitFor();
    const email = randomUUID() + '@example.invalid';
    const password = randomUUID();
    await page.getByPlaceholder('이메일', { exact: true }).fill(email);
    await page.getByPlaceholder('비밀번호', { exact: true }).fill(password);
    await page.getByPlaceholder('비밀번호 확인', { exact: true }).fill(password);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const registrationStarted = page.waitForRequest(req => req.url() === api + '/auth/register' && req.method() === 'POST');
    await page.route(api + '/auth/register', async route => {
      await gate;
      await route.continue();
    }, { times: 1 });
    await button('회원가입').click();
    await registrationStarted;
    const logoutDone = page.waitForResponse(res => res.url() === api + '/auth/logout' && res.request().method() === 'POST');
    try {
      await button('LOGOUT').click();
      await button('LOGIN').waitFor();
    } finally {
      release();
    }
    assert.equal((await logoutDone).status(), 200);
    const registered = await db.user.findUniqueOrThrow({ where: { email } });
    assert.equal(await db.refreshSession.count({ where: { userId: registered.id, revokedAt: null } }), 0);
    await page.reload();
    await button('LOGIN').waitFor();
    assert.ok(!(await context.cookies()).some(cookie => cookie.name === 'shopping_refresh_token'));
    console.info('Isolated Chrome: logout during account switch, new active sessions 0, guest after reload');
  } finally {
    await context.close();
  }
};
