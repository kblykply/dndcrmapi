import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { JwtStrategy } from '../auth/jwt.strategy';
import { PrismaService } from '../prisma/prisma.service';
import {
  SalesLogoDocumentsController,
  FinanceLogoDocumentsController,
} from './logo-documents.controller';
import { LogoDocumentsService } from './logo-documents.service';
describe('Logo document HTTP roles use the current database role', () => {
  let app: INestApplication, token: string, role: string;
  const service = {
    list: jest.fn(async () => ({ documents: [] })),
    refresh: jest.fn(async () => ({ documents: [] })),
    open: jest.fn(async () => ({ status: 'QUEUED' })),
    status: jest.fn(async () => ({ status: 'QUEUED' })),
  };
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        PassportModule,
        JwtModule.register({ secret: 'synthetic-document-secret' }),
      ],
      controllers: [
        SalesLogoDocumentsController,
        FinanceLogoDocumentsController,
      ],
      providers: [
        JwtStrategy,
        { provide: LogoDocumentsService, useValue: service },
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
              findUnique: async () => ({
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
    request(app.getHttpServer()).get(path).auth(token, { type: 'bearer' });
  it('allows salesperson list only through its scoped controller', async () => {
    await get('/sales-ledger/case/documents').expect(200);
    expect(service.list).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'test-user', role: 'SALES' }),
      'case',
      true,
    );
    await get('/payment-tracking/case/documents').expect(403);
  });
  it.each(['AGENCY_ENTRY', 'PREVIEW', 'AFTERSALES', 'CALLCENTER'])(
    'blocks %s on all document routes',
    async (denied) => {
      role = denied;
      for (const prefix of ['sales-ledger', 'payment-tracking']) {
        await get(`/${prefix}/case/documents`).expect(403);
        await request(app.getHttpServer())
          .post(`/${prefix}/case/documents/id/open`)
          .auth(token, { type: 'bearer' })
          .expect(403);
      }
      expect(service.open).not.toHaveBeenCalled();
      expect(service.list).not.toHaveBeenCalled();
    },
  );
  it('allows accounting only through the finance document controller', async () => {
    role = 'ACCOUNTING';
    await get('/payment-tracking/case/documents').expect(200);
    await get('/sales-ledger/case/documents').expect(403);
    expect(service.list).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'ACCOUNTING' }),
      'case',
      false,
    );
  });
  it('requires a login', async () => {
    await request(app.getHttpServer())
      .get('/payment-tracking/case/documents')
      .expect(401);
    expect(service.list).not.toHaveBeenCalled();
  });
});
