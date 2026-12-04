import { PrismaService } from './prisma.service';

it('rejects a real client in the unit test environment', () => {
  expect(() => new PrismaService()).toThrow('Unit tests must inject a Prisma double');
});

it('stops integration setup before opening a client for an unverified target', async () => {
  const verify: () => Promise<void> = require('../../test/verify-cluster.cjs');
  const previous = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL = 'postgresql://synthetic@127.0.0.1:1/wrong';
    await expect(verify()).rejects.toThrow('Expected an isolated shopping cluster');
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
