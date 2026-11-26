import {
  Controller,
  Get,
  INestApplication,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { JwtStrategy } from '../auth/jwt.strategy';
import { MeController } from '../auth/me.controller';
import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { PrismaService } from '../prisma/prisma.service';
import { UsersController } from '../users/users.controller';
import { AgencyEntryController } from './agency-entry.controller';
import { AgencyEntryService } from './agency-entry.service';

@Controller()
@UseGuards(JwtAuthGuard)
class EmployeeController {
  @Get('customers') customers() {
    return { secret: 'Other customers' };
  }
  @Get('tasks') tasks() {
    return { secret: 'Company tasks' };
  }
  @Get('finance') finance() {
    return { secret: 'Financial records' };
  }
  @Get('agencies') agencies() {
    return { secret: 'Other agencies' };
  }
}

describe('Agency entry HTTP isolation', () => {
  let app: INestApplication;
  let token: string;
  let account: any;
  let rows: any[];
  const select = (row: any, fields: any) =>
    row
      ? Object.fromEntries(Object.keys(fields).map((key) => [key, row[key]]))
      : null;
  const database: any = {
    user: {},
    customer: {},
    $queryRaw: jest.fn(async () => []),
  };
  database.$transaction = jest.fn(async (operation: any) =>
    operation(database),
  );

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        PassportModule,
        JwtModule.register({ secret: 'synthetic-agency-test-secret' }),
      ],
      controllers: [
        AgencyEntryController,
        MeController,
        UsersController,
        EmployeeController,
      ],
      providers: [
        AgencyEntryService,
        JwtStrategy,
        { provide: PrismaService, useValue: database },
        {
          provide: ConfigService,
          useValue: new ConfigService({
            JWT_ACCESS_SECRET: 'synthetic-agency-test-secret',
          }),
        },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    // The old token claims ADMIN. Authorization must use the current role from the DB.
    token = await module
      .get(JwtService)
      .signAsync({ sub: 'entry-1', role: 'ADMIN' });
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    jest.clearAllMocks();
    account = {
      id: 'entry-1',
      name: 'Agency employee',
      email: 'entry@example.test',
      role: 'AGENCY_ENTRY',
      isActive: true,
      entryAgencyId: 'agency-a',
      entryAgency: {
        id: 'agency-a',
        name: 'Agency A',
        phone: 'PRIVATE_AGENCY_CONTACT',
        assignedSales: { id: 'sales-a', role: 'SALES', isActive: true },
        manager: null,
      },
    };
    rows = [
      {
        id: 'own',
        fullName: 'My customer',
        phone: '5550001',
        createdById: 'entry-1',
        agencyId: 'agency-a',
        notesSummary: 'PRIVATE_NOTE',
        ownerId: 'sales-a',
        createdAt: new Date(),
      },
      {
        id: 'coworker',
        fullName: 'Same agency colleague customer',
        createdById: 'entry-2',
        agencyId: 'agency-a',
      },
      {
        id: 'foreign',
        fullName: 'My previous agency customer',
        createdById: 'entry-1',
        agencyId: 'agency-b',
      },
      {
        id: 'legacy',
        fullName: 'Ownership does not grant creator access',
        createdById: null,
        ownerId: 'entry-1',
        agencyId: 'agency-a',
      },
    ];
    const matches = (row: any, where: any) =>
      (!where.id || row.id === where.id) &&
      row.createdById === where.createdById &&
      row.agencyId === where.agencyId;
    database.user.findUnique = jest.fn(
      async ({ where, select: fields }: any) =>
        where.id === account.id ? select(account, fields) : null,
    );
    database.user.findMany = jest.fn(async () => [{ id: 'private-employee' }]);
    database.customer.count = jest.fn(
      async ({ where }: any) =>
        rows.filter((row) => matches(row, where)).length,
    );
    database.customer.findMany = jest.fn(
      async ({ where, select: fields, skip, take }: any) =>
        rows
          .filter((row) => matches(row, where))
          .slice(skip, skip + take)
          .map((row) => select(row, fields)),
    );
    database.customer.findFirst = jest.fn(
      async ({ where, select: fields }: any) =>
        select(
          rows.find((row) => matches(row, where)),
          fields,
        ),
    );
    database.customer.create = jest.fn(
      async ({ data, select: fields }: any) => {
        const row = { ...data, id: 'new-customer', createdAt: new Date() };
        rows.push(row);
        return select(row, fields);
      },
    );
  });

  const get = (path: string) =>
    request(app.getHttpServer()).get(path).auth(token, { type: 'bearer' });

  it('only returns customers created by the current user under the current agency', async () => {
    const response = await get('/agency-customers').expect(200);
    expect(response.body.total).toBe(1);
    expect(response.body.rows.map((row: any) => row.id)).toEqual(['own']);
    expect(response.body.rows[0]).not.toHaveProperty('notesSummary');
    expect(response.body.rows[0]).not.toHaveProperty('ownerId');
    expect(response.body.rows[0]).not.toHaveProperty('agency');
    expect(database.customer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { createdById: 'entry-1', agencyId: 'agency-a' },
      }),
    );
  });
  it.each(['coworker', 'foreign', 'legacy', 'missing'])(
    'cannot retrieve customer %s by ID',
    async (id) => {
      await get(`/agency-customers/${id}`).expect(404);
    },
  );
  it('returns only the assigned agency identity', async () => {
    const response = await get('/agency-customers/context').expect(200);
    expect(response.body).toEqual({
      agency: { id: 'agency-a', name: 'Agency A' },
    });
  });
  it('cannot broaden the list with forged query scope', async () => {
    const response = await get(
      '/agency-customers?agencyId=agency-b&createdById=entry-2&ownerId=entry-1',
    ).expect(200);
    expect(response.body.rows.map((row: any) => row.id)).toEqual(['own']);
  });
  it('ignores forged ownership, creator, status and agency fields when creating', async () => {
    const response = await request(app.getHttpServer())
      .post('/agency-customers')
      .auth(token, { type: 'bearer' })
      .send({
        fullName: ' New customer ',
        phone: '5551234',
        agencyId: 'agency-b',
        createdById: 'entry-2',
        ownerId: 'attacker-owner',
        type: 'EXISTING',
        oldCariCodes: 'PRIVATE_ACCOUNT',
        idDocumentUrl: 'https://example.test/private',
      })
      .expect(201);
    expect(database.customer.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          agencyId: 'agency-a',
          createdById: 'entry-1',
          ownerId: 'sales-a',
          type: 'POTENTIAL',
          fullName: 'New customer',
        }),
      }),
    );
    const data = database.customer.create.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('oldCariCodes');
    expect(data).not.toHaveProperty('idDocumentUrl');
    expect(response.body).not.toHaveProperty('ownerId');
  });
  it.each([
    '/users',
    '/users/entry-agencies',
    '/users/other',
    '/customers',
    '/tasks',
    '/finance',
    '/agencies',
  ])('denies all other protected resources: %s', async (path) => {
    await get(path).expect(403);
    expect(database.user.findMany).not.toHaveBeenCalled();
  });
  it('allows only the current session identity endpoint', async () => {
    const response = await get('/auth/me').expect(200);
    expect(response.body.role).toBe('AGENCY_ENTRY');
    expect(response.body).not.toHaveProperty('entryAgency');
  });
  it.each([null, ''])(
    'fails closed without an assigned agency (%s)',
    async (agencyId) => {
      account.entryAgencyId = agencyId;
      await get('/agency-customers').expect(403);
      expect(database.customer.findMany).not.toHaveBeenCalled();
    },
  );
  it('immediately respects an administrator agency reassignment', async () => {
    account.entryAgencyId = 'agency-b';
    account.entryAgency.id = 'agency-b';
    const response = await get('/agency-customers').expect(200);
    expect(response.body.rows.map((row: any) => row.id)).toEqual(['foreign']);
    await get('/agency-customers/own').expect(404);
  });
  it('rejects inactive accounts', async () => {
    account.isActive = false;
    await get('/agency-customers').expect(401);
  });
  it('does not admit another current role through a stale token', async () => {
    account.role = 'SALES';
    await get('/agency-customers').expect(403);
  });
  it('does not allow customer changes or deletion', async () => {
    await request(app.getHttpServer())
      .patch('/agency-customers/own')
      .auth(token, { type: 'bearer' })
      .send({ fullName: 'Changed' })
      .expect(404);
    await request(app.getHttpServer())
      .delete('/agency-customers/own')
      .auth(token, { type: 'bearer' })
      .expect(404);
  });
  it.each([
    { fullName: '' },
    { fullName: ['Bad'], phone: '555' },
    { fullName: 'Name', email: 'invalid' },
  ])('validates customer input %j', async (body) => {
    await request(app.getHttpServer())
      .post('/agency-customers')
      .auth(token, { type: 'bearer' })
      .send(body)
      .expect(400);
    expect(database.customer.create).not.toHaveBeenCalled();
  });
  it('bounds the customer list page size', async () => {
    await get('/agency-customers?pageSize=10000').expect(400);
  });
  it('rejects anonymous requests', async () => {
    await request(app.getHttpServer()).get('/agency-customers').expect(401);
  });
});
