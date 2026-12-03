// 단위 테스트에서 AppModule을 불러와도 실제 연결을 열 수 없게 한다.
process.env.DATABASE_URL = 'postgresql://unit:unit@127.0.0.1:1/disabled';
jest.mock('@prisma/client', () => ({
  ...jest.requireActual('@prisma/client'),
  PrismaClient: class {
    constructor() {
      throw new Error('Unit tests must inject a Prisma double');
    }
  },
}));
