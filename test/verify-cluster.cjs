const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function verifyDatabase(database) {
  let url;
  try {
    url = new URL(process.env.DATABASE_URL);
  } catch {
    throw Error('Expected an isolated shopping database URL');
  }
  const dir = process.env.SHOP_TEST_CLUSTER;
  if (process.env.NODE_ENV !== 'test' || !dir ||
      url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' ||
      !url.port || url.pathname !== '/' + database || url.search || url.hash ||
      !/^shop_[0-9a-f]{16}$/.test(url.username) || !/^[0-9a-f]{48}$/.test(url.password)) {
    throw Error('Expected an isolated shopping cluster');
  }
  const canonical = fs.realpathSync(dir);
  const parent = path.dirname(canonical);
  if (path.basename(canonical) !== 'data' || !/^shopping-pg16-[a-zA-Z0-9]{6}$/.test(path.basename(parent)) ||
      path.dirname(parent) !== fs.realpathSync(os.tmpdir())) {
    throw Error('Unexpected test cluster location');
  }
  const pid = fs.readFileSync(path.join(canonical, 'postmaster.pid'), 'utf8').split(/\r?\n/);
  if (fs.realpathSync(pid[1]) !== canonical || pid[3] !== url.port)
    throw Error('Test cluster listener mismatch');

  const { PrismaClient } = require('@prisma/client');
  const db = new PrismaClient({ datasourceUrl: url.href });
  try {
    const [row] = await db.$queryRaw`SELECT current_setting('data_directory') AS dir, current_database() AS db, current_user AS role`;
    if (fs.realpathSync(row.dir) !== canonical || row.db !== database || row.role !== url.username)
      throw Error('Test cluster identity mismatch');
  } finally {
    await db.$disconnect();
  }
}

module.exports = () => verifyDatabase('shopping_test');
if (require.main === module) {
  verifyDatabase(process.argv[2] === '--bootstrap' ? 'postgres' : 'shopping_test').catch(() => {
    console.error('Could not verify the isolated test cluster');
    process.exitCode = 1;
  });
}
