const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
let bin =
  process.env.PG16_BIN ||
  path.resolve(
    '.tmp/pg16/node_modules/@embedded-postgres/windows-x64/native/bin',
  );
const executable = (name) =>
  path.join(bin, name + (process.platform === 'win32' ? '.exe' : ''));
const run = (cmd, args, env = process.env) =>
  execFileSync(cmd, args, { env, stdio: 'inherit', windowsHide: true });
if (
  !/PostgreSQL\) 16\./.test(
    execFileSync(executable('postgres'), ['--version'], { encoding: 'utf8' }),
  )
)
  throw Error('Set PG16_BIN to PostgreSQL 16 or run npm run test:pg16:windows');
const port = Number(process.env.SHOP_TEST_PORT || 15432);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw Error('Invalid test port');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shopping-pg16-'));
const dir = path.join(root, 'data');
const password = randomBytes(24).toString('hex');
const role = 'shop_' + randomBytes(8).toString('hex');
const passfile = path.join(root, 'pw');
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key))),
  NODE_ENV: 'test',
  SHOP_TEST_CLUSTER: dir,
  DATABASE_URL: `postgresql://${role}:${password}@127.0.0.1:${port}/shopping_test`,
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
  JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
  JWT_PASSWORD_RESET_SECRET: randomBytes(32).toString('hex'),
  R2_ENDPOINT: 'http://127.0.0.1:1',
  R2_ACCESS_KEY_ID: 'test',
  R2_SECRET_ACCESS_KEY: 'test',
  R2_BUCKET: 'test',
  R2_PUBLIC_URL: 'http://127.0.0.1:1',
  COOKIE_DOMAIN: '',
  COOKIE_SECURE: 'false',
  COOKIE_SAMESITE: 'lax',
  REFRESH_COOKIE_NAME: 'shopping_refresh_token',
};
let started = false;
try {
  if (process.platform === 'win32' && /[^\x00-\x7f]/.test(bin)) {
    const alias = path.join(root, 'pg');
    fs.symlinkSync(path.dirname(bin), alias, 'junction');
    bin = path.join(alias, 'bin');
  }
  fs.writeFileSync(passfile, password + '\n', { mode: 0o600 });
  run(executable('initdb'), [
    '-D',
    dir,
    '-U',
    role,
    '--pwfile',
    passfile,
    '--auth=scram-sha-256',
    '--locale=C',
    '--encoding=UTF8',
  ]);
  fs.unlinkSync(passfile);
  run(executable('pg_ctl'), [
    '-D',
    dir,
    '-l',
    path.join(root, 'postgres.log'),
    '-o',
    `-h 127.0.0.1 -p ${port}`,
    '-w',
    'start',
  ]);
  started = true;
  run(process.execPath, ['test/verify-cluster.cjs', '--bootstrap'], {
    ...env,
    DATABASE_URL: env.DATABASE_URL.replace(/shopping_test$/, 'postgres'),
  });
  run(
    'createdb',
    ['-h', '127.0.0.1', '-p', String(port), '-U', role, 'shopping_test'],
    { ...env, PGPASSWORD: password },
  );
  run(process.execPath, ['test/verify-cluster.cjs'], env);
  const deploy = (args = []) =>
    run(
      process.execPath,
      [require.resolve('prisma/build/index.js'), 'migrate', 'deploy', ...args],
      env,
    );
  const sql = (query) =>
    run(
      'psql',
      [
        '-X',
        '-v',
        'ON_ERROR_STOP=1',
        '-h',
        '127.0.0.1',
        '-p',
        String(port),
        '-U',
        role,
        '-d',
        'shopping_test',
        '-c',
        query,
      ],
      { ...env, PGPASSWORD: password },
    );
  function verifyUpgrade() {
    // 직전 스키마에 이미 주문이 있는 상태에서 새 migration을 검증한다.
    const old = path.join(root, 'schema');
    fs.mkdirSync(path.join(old, 'migrations'), { recursive: true });
    fs.copyFileSync('prisma/schema.prisma', path.join(old, 'schema.prisma'));
    for (const entry of fs.readdirSync('prisma/migrations')) {
      if (
        entry <= '20260610095254_allow_guest_orders' ||
        entry === 'migration_lock.toml'
      )
        fs.cpSync(
          path.join('prisma/migrations', entry),
          path.join(old, 'migrations', entry),
          { recursive: true },
        );
    }
    deploy(['--schema', path.join(old, 'schema.prisma')]);
    const passwordHash = require('bcryptjs').hashSync('synthetic-upgrade-fixture', 4);
    sql(`INSERT INTO "User"(id,email,password,"updatedAt") VALUES (-1,'upgrade@example.invalid','${passwordHash}',now());
      INSERT INTO "Category"(slug,name,"updatedAt") VALUES ('upgrade','fixture',now());
      INSERT INTO "Product"(id,"categorySlug",name,"updatedAt") VALUES (-1,'upgrade','old',now());
      INSERT INTO "ProductOption"(id,"productId","groupKey",label,value) VALUES (-1,-1,'size','Size','M'),(-2,-1,'size','Size','L');
      INSERT INTO "ProductVariant"(id,"productId","sizeOptionId",stock,"updatedAt") VALUES (-1,-1,-1,3,now()),(-2,-1,-2,7,now());
      INSERT INTO "Order"(id,"expiresAt","receiverName","receiverPhone",zip,address1,address2,"grandTotal") VALUES ('upgrade',now(),'fixture','0','0','','',9);
      INSERT INTO "OrderItem"(id,"orderId","productId","variantId",qty,price,name) VALUES ('old','upgrade',-1,-1,1,9,'old');
      INSERT INTO "Return"(id,"orderId",status,"updatedAt") VALUES (-1,'upgrade','REFUNDED',now());
      INSERT INTO "RefundLog"(id,"orderId",amount) VALUES ('old-refund','upgrade',9);`);
    for (const entry of ['20261202000000_variant_sale_status', '20261202010000_checkout_attempt']) {
      fs.cpSync(path.join('prisma/migrations', entry), path.join(old, 'migrations', entry), { recursive: true });
    }
    deploy(['--schema', path.join(old, 'schema.prisma')]);
    sql(`DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM "OrderItem" i JOIN "ProductVariant" v ON v.id=i."variantId"
      WHERE i.id='old' AND v.id=-1 AND v.stock=3 AND v."isActive" AND i.price=9 AND i."orderId"='upgrade')
      THEN RAISE EXCEPTION 'upgrade lost inventory or reference'; END IF; END $$;`);
    sql(`DO $$ BEGIN IF EXISTS(SELECT 1 FROM "CheckoutAttempt")
      OR NOT EXISTS(SELECT 1 FROM "Order" WHERE id='upgrade' AND "grandTotal"=9)
      OR NOT EXISTS(SELECT 1 FROM "RefundLog" WHERE id='old-refund' AND "orderId"='upgrade' AND amount=9)
      THEN RAISE EXCEPTION 'unexpected legacy checkout migration'; END IF; END $$;`);
    sql(`INSERT INTO "Order"(id,"userId",status,"expiresAt","receiverName","receiverPhone",zip,address1,address2,"grandTotal")
      VALUES ('previous-cancel',-1,'CANCELED',now(),'fixture','0','','','',9);
      INSERT INTO "CheckoutAttempt"("scopeKey","requestHash","orderId") VALUES (repeat('a',64),repeat('b',64),'previous-cancel');`);
    deploy();
    sql(`DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM "Order" o JOIN "User" u ON u.id=o."userId"
      JOIN "CheckoutAttempt" a ON a."orderId"=o.id WHERE o.id='previous-cancel' AND o.status='CANCELED'
      AND o."cancelSource" IS NULL AND o."cancelReason" IS NULL AND o."cancelMemo" IS NULL
      AND u.password='${passwordHash}' AND a."scopeKey"=repeat('a',64) AND a."requestHash"=repeat('b',64))
      OR NOT EXISTS(SELECT 1 FROM "OrderItem" i JOIN "ProductVariant" v ON v.id=i."variantId"
      JOIN "Order" o ON o.id=i."orderId" JOIN "RefundLog" r ON r."orderId"=o.id
      WHERE i.id='old' AND i.price=9 AND v.id=-1 AND v.stock=3 AND o."grandTotal"=9 AND r.amount=9)
      OR NOT EXISTS(SELECT 1 FROM "Return" WHERE id=-1 AND "orderId"='upgrade' AND status='REFUNDED')
      OR NOT EXISTS(SELECT 1 FROM "ProductVariant" WHERE id=-2 AND "sizeOptionId"=-2 AND stock=7 AND "isActive")
      THEN RAISE EXCEPTION 'cancellation migration changed existing data'; END IF; END $$;`);
  }
  if (process.argv[2] === '--empty-migration') {
    deploy();
    const count = fs.readdirSync('prisma/migrations', { withFileTypes: true }).filter(entry => entry.isDirectory()).length;
    sql(`DO $$ BEGIN IF (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL) <> ${count} OR EXISTS(SELECT 1 FROM "Order") THEN RAISE EXCEPTION 'empty migration mismatch'; END IF; END $$;`);
    console.log('Empty database verified, migrations applied:', count);
  } else {
    verifyUpgrade();
    if (process.argv[2] === '--browser')
      run(process.execPath, ['scripts/catalog-browser.cjs'], env);
    else
      run(
        process.execPath,
        [
          require.resolve('jest/bin/jest'),
          '--config',
          'test/jest-e2e.json',
          '--runInBand',
          ...process.argv.slice(2),
        ],
        env,
      );
  }
} finally {
  if (started)
    run(executable('pg_ctl'), ['-D', dir, '-m', 'fast', '-w', 'stop']);
  if (
    path.dirname(root) === os.tmpdir() &&
    path.basename(root).startsWith('shopping-pg16-')
  )
    fs.rmSync(root, { recursive: true, force: true });
}
