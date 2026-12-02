const { PrismaClient } = require('@prisma/client');
const { realpathSync } = require('node:fs');

async function verifyCluster() {
  const dir = process.env.SHOP_TEST_CLUSTER;
  const url = new URL(process.env.DATABASE_URL);
  if (
    !dir ||
    url.hostname !== '127.0.0.1' ||
    url.pathname !== '/shopping_test' ||
    !/^shop_[0-9a-f]{16}$/.test(url.username)
  )
    throw Error('Expected an isolated shopping cluster');
  const db = new PrismaClient();
  try {
    const [row] =
      await db.$queryRaw`SELECT current_setting('data_directory') AS dir, current_database() AS db, current_user AS role`;
    if (
      realpathSync(row.dir) !== realpathSync(dir) ||
      row.db !== 'shopping_test' ||
      row.role !== url.username
    )
      throw Error('Test cluster identity mismatch');
  } finally {
    await db.$disconnect();
  }
}
module.exports = verifyCluster;
if (require.main === module) verifyCluster().catch(() => {
  console.error('Could not verify the isolated test cluster');
  process.exitCode = 1;
});
if (typeof beforeAll === 'function') beforeAll(verifyCluster);
