import type { Server } from 'node:http';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { JwtStrategy } from '../auth/jwt.strategy';
import { PrismaService } from '../prisma/prisma.service';
import {
  SalesReceiptReportController,
  FinanceReceiptReportController,
} from './payment-receipt-report.controller';
import { PaymentReceiptReportService } from './payment-receipt-report.service';
describe('Receipt report HTTP roles use the current database role', () => {
  let app: INestApplication, token: string, role: string;
  const service = {
    report: jest.fn(() => Promise.resolve({ rows: [] })),
    request: jest.fn(() => Promise.resolve({ status: 'QUEUED' })),
  };
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        PassportModule,
        JwtModule.register({ secret: 'synthetic-document-secret' }),
      ],
      controllers: [
        SalesReceiptReportController,
        FinanceReceiptReportController,
      ],
      providers: [
        JwtStrategy,
        { provide: PaymentReceiptReportService, useValue: service },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'JWT_ACCESS_SECRET'
                ? 'synthetic-document-secret'
                : undefined,
          },
        },
        {
          provide: PrismaService,
          useValue: {
            user: {
              findUnique: () =>
                Promise.resolve({
                  id: 'test-user',
                  email: 'test@example.invalid',
                  role,
                  isActive: true,
                }),
            },
          },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    token = module.get(JwtService).sign({ sub: 'test-user', role: 'ADMIN' });
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    role = 'SALES';
    jest.clearAllMocks();
  });
  const get = (path: string) =>
    request(app.getHttpServer() as Server)
      .get(path)
      .auth(token, { type: 'bearer' });
  it('allows salesperson list only through its scoped controller', async () => {
    await get('/sales-ledger/case/receipt-report').expect(200);
    expect(service.report).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'test-user', role: 'SALES' }),
      'case',
      true,
    );
    await get('/payment-tracking/case/receipt-report').expect(403);
  });
  it.each(['AGENCY_ENTRY', 'PREVIEW', 'AFTERSALES', 'CALLCENTER'])(
    'blocks %s on all receipt report routes',
    async (denied) => {
      role = denied;
      for (const prefix of ['sales-ledger', 'payment-tracking']) {
        await get(`/${prefix}/case/receipt-report`).expect(403);
        await request(app.getHttpServer() as Server)
          .post(`/${prefix}/case/receipt-report`)
          .auth(token, { type: 'bearer' })
          .expect(403);
      }
      expect(service.report).not.toHaveBeenCalled();
      expect(service.request).not.toHaveBeenCalled();
    },
  );
  it('allows accounting only through the finance report controller', async () => {
    role = 'ACCOUNTING';
    await get('/payment-tracking/case/receipt-report').expect(200);
    await get('/sales-ledger/case/receipt-report').expect(403);
    expect(service.report).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'ACCOUNTING' }),
      'case',
      false,
    );
  });
  it('requires a login', async () => {
    await request(app.getHttpServer() as Server)
      .get('/payment-tracking/case/receipt-report')
      .expect(401);
    expect(service.report).not.toHaveBeenCalled();
  });
});
