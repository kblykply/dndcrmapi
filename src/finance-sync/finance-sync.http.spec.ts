import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { JwtStrategy } from '../auth/jwt.strategy';
import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { PaymentTrackingGuard } from '../payment-tracking/payment-tracking.guard';
import { PrismaService } from '../prisma/prisma.service';
import { FinanceSyncController } from './finance-sync.controller';
import { FinanceSyncGuard } from './finance-sync.guard';
import { FinanceSyncQueue } from './finance-sync.queue';

@Controller('payment-tracking')
@UseGuards(JwtAuthGuard, PaymentTrackingGuard)
class FinancePortfolioController {
  @Get() list() {
    return { financePortfolio: true };
  }
}

describe('Logo sync HTTP access', () => {
  let app: INestApplication;
  let token: string;
  let storedRole = 'SALES';
  let active = true;
  const state = { workerOnline: true, source: null, job: null, automatic: null };
  const status = jest.spyOn(FinanceSyncQueue.prototype, 'status').mockResolvedValue(state);
  const enqueue = jest.spyOn(FinanceSyncQueue.prototype, 'enqueue').mockResolvedValue(state);

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [PassportModule, JwtModule.register({ secret: 'synthetic-sync-secret' })],
      controllers: [FinanceSyncController, FinancePortfolioController],
      providers: [
        JwtStrategy,
        { provide: ConfigService, useValue: new ConfigService({ JWT_ACCESS_SECRET: 'synthetic-sync-secret' }) },
        { provide: PrismaService, useValue: { user: { findUnique: jest.fn(async () => ({ id: 'sync-user', email: 'sync@example.test', role: storedRole, isActive: active })) } } },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
    // Current DB role must control access even with a stale admin claim.
    token = await module.get(JwtService).signAsync({ role: 'ADMIN' }, { subject: 'sync-user' });
  });
  beforeEach(() => { storedRole = 'SALES'; active = true; jest.clearAllMocks(); });
  afterAll(async () => { await app.close(); jest.restoreAllMocks(); });

  it.each(['SALES', 'MANAGER', 'ACCOUNTING', 'ADMIN'])('lets %s read status and enqueue with the authenticated actor', async role => {
    storedRole = role;
    await request(app.getHttpServer()).get('/finance-sync').auth(token, { type: 'bearer' }).expect(200, state);
    await request(app.getHttpServer()).post('/finance-sync').auth(token, { type: 'bearer' }).send({ requestedById: 'another-user' }).expect(201, state);
    expect(status).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith('sync-user');
  });
  it.each(['CALLCENTER', 'AFTERSALES', 'PREVIEW', 'AGENCY_ENTRY', 'UNKNOWN'])('denies %s without queue activity', async role => {
    storedRole = role;
    await request(app.getHttpServer()).get('/finance-sync').auth(token, { type: 'bearer' }).expect(403);
    await request(app.getHttpServer()).post('/finance-sync').auth(token, { type: 'bearer' }).expect(403);
    expect(status).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
  it.each(['SALES', 'MANAGER'])('keeps the finance portfolio forbidden to %s', async role => {
    storedRole = role;
    await request(app.getHttpServer()).get('/payment-tracking').auth(token, { type: 'bearer' }).expect(403);
  });
  it.each(['ADMIN', 'ACCOUNTING'])('preserves %s finance access', async role => {
    storedRole = role;
    await request(app.getHttpServer()).get('/payment-tracking').auth(token, { type: 'bearer' }).expect(200, { financePortfolio: true });
  });
  it('rejects inactive and unauthenticated accounts', async () => {
    active = false;
    await request(app.getHttpServer()).post('/finance-sync').auth(token, { type: 'bearer' }).expect(401);
    await request(app.getHttpServer()).post('/finance-sync').expect(401);
    expect(enqueue).not.toHaveBeenCalled();
  });
  it.each([{ role: 'ADMIN', isPreview: true }, { role: 'SALES', originalRole: 'PREVIEW' }])('denies preview identities after role mapping', user => {
    expect(() => new FinanceSyncGuard().canActivate({ switchToHttp: () => ({ getRequest: () => ({ user }) }) } as ExecutionContext)).toThrow();
  });
});
