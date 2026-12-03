import { Test } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { OrdersMaintenance } from './orders.maintenance';

async function fixture(findMany: jest.Mock) {
  const module = await Test.createTestingModule({
    providers: [OrdersMaintenance, {
      provide: PrismaService, useValue: { order: { findMany, updateMany: jest.fn() } },
    }],
  }).compile();
  return module.get(OrdersMaintenance);
}

it('waits for the pending pass before shutdown and does not start an overlapping timer', async () => {
  jest.useFakeTimers();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const read = jest.fn().mockImplementationOnce(async () => {
    await blocked;
    return [];
  }).mockResolvedValue([]);
  const maintenance = await fixture(read);
  try {
    maintenance.onModuleInit();
    await jest.advanceTimersByTimeAsync(180_000);
    expect(read).toHaveBeenCalledTimes(1);
    let finished = false;
    const stopped = Promise.resolve(maintenance.onModuleDestroy()).then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    release();
    await stopped;
    const before = read.mock.calls.length;
    await jest.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(before);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    release();
    await maintenance.onModuleDestroy();
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

it('runs delivery after an expiry query fails and retries expiry on the next timer', async () => {
  jest.useFakeTimers();
  const read = jest.fn().mockRejectedValueOnce(new Error('private fixture')).mockResolvedValue([]);
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  const maintenance = await fixture(read);
  try {
    maintenance.onModuleInit();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private fixture');
  } finally {
    await maintenance.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  }
});
