const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
let bin = process.env.PG16_BIN || path.resolve('.tmp/pg16/node_modules/@embedded-postgres/windows-x64/native/bin');
const executable = (name) => path.join(bin, name + (process.platform === 'win32' ? '.exe' : ''));
const run = (cmd, args, env = process.env) => execFileSync(cmd, args, { env, stdio: 'inherit', windowsHide: true });
if (!/PostgreSQL\) 16\./.test(execFileSync(executable('postgres'), ['--version'], { encoding: 'utf8' })))
  throw Error('Set PG16_BIN to PostgreSQL 16 or run npm run test:pg16:windows');
const port = Number(process.env.SHOP_TEST_PORT || 15432);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid test port');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shopping-pg16-'));
const dir = path.join(root, 'data');
const password = randomBytes(24).toString('hex');
const role = 'shop_' + randomBytes(8).toString('hex');
const passfile = path.join(root, 'pw');
const env = { ...process.env, NODE_ENV: 'test', SHOP_TEST_CLUSTER: dir,
  DATABASE_URL: `postgresql://${role}:${password}@127.0.0.1:${port}/shopping_test`,
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'), JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
  JWT_PASSWORD_RESET_SECRET: randomBytes(32).toString('hex'), R2_ENDPOINT: 'http://127.0.0.1:1',
  R2_ACCESS_KEY_ID: 'test', R2_SECRET_ACCESS_KEY: 'test', R2_BUCKET: 'test', R2_PUBLIC_URL: 'http://127.0.0.1:1',
  COOKIE_DOMAIN: '', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', REFRESH_COOKIE_NAME: 'shopping_refresh_token' };
let started = false;
try {
  if (process.platform === 'win32' && /[^\x00-\x7f]/.test(bin)) {
    const alias = path.join(root, 'pg');
    fs.symlinkSync(path.dirname(bin), alias, 'junction');
    bin = path.join(alias, 'bin');
  }
  fs.writeFileSync(passfile, password + '\n', { mode: 0o600 });
  run(executable('initdb'), ['-D',dir,'-U',role,'--pwfile',passfile,'--auth=scram-sha-256','--locale=C','--encoding=UTF8']);
  fs.unlinkSync(passfile);
  run(executable('pg_ctl'), ['-D',dir,'-l',path.join(root,'postgres.log'),'-o',`-h 127.0.0.1 -p ${port}`,'-w','start']);
  started = true;
  run('createdb', ['-h','127.0.0.1','-p',String(port),'-U',role,'shopping_test'], { ...env, PGPASSWORD: password });
  run(process.execPath, [require.resolve('prisma/build/index.js'),'migrate','deploy'], env);
  run(process.execPath, [require.resolve('jest/bin/jest'),'--config','test/jest-e2e.json','--runInBand',...process.argv.slice(2)],env);
} finally {
  if (started) run(executable('pg_ctl'), ['-D',dir,'-m','fast','-w','stop']);
  if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('shopping-pg16-'))
    fs.rmSync(root,{ recursive: true, force: true });
}
