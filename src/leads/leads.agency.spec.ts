import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { LeadsService } from './leads.service';
import { leadPhoneKey, normalizeBulkLeadRows } from './lead-bulk';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import type { Role } from '../common/types';

const user = (role: Role = 'CALLCENTER') => ({
  id: 'fixture-callcenter',
  role,
  email: 'fixture@example.test',
});

const agency = { id: 'agency-1', name: 'Fixture Emlak' };

function setup() {
  const tx = {
    lead: {
      createManyAndReturn: jest.fn(async ({ data }: any) =>
        data.map((row: any, i: number) => ({
          id: `new-${i}`,
          phone: row.phone,
        })),
      ),
    },
    auditLog: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
  };
  const db = {
    agency: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === agency.id ? agency : null,
      ),
      findMany: jest.fn().mockResolvedValue([agency]),
    },
    lead: {
      create: jest.fn(async ({ data }: any) => ({ id: 'single', ...data })),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      update: jest.fn(async ({ data }: any) => ({ id: 'lead-1', ...data })),
      count: jest.fn().mockResolvedValue(0),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const service = new LeadsService(
    db as unknown as PrismaService,
    audit as unknown as AuditService,
    {} as NotificationsService,
  );
  return { db, tx, audit, service };
}

describe('phone keys and bulk row checks', () => {
  it('matches the same number written with or without country and trunk prefixes', () => {
    expect(leadPhoneKey('+90 533 123 45 67')).toBe('5331234567');
    expect(leadPhoneKey('0533 123 4567')).toBe('5331234567');
    expect(leadPhoneKey('533-123-45-67')).toBe('5331234567');
    expect(leadPhoneKey('+44 7700 900123')).toBe(leadPhoneKey('07700 900123'));
  });

  it('flags invalid rows and repeats inside the same list', () => {
    const rows = normalizeBulkLeadRows([
      {
        fullName: '  Ayşe   Yılmaz ',
        phone: '+90 533 111 22 33',
        email: 'AYSE@EXAMPLE.TEST',
      },
      { fullName: '', phone: '05331112233' },
      { fullName: 'No Phone' },
      { fullName: 'Short', phone: '12345' },
      { fullName: 'Bad Mail', phone: '05330000000', email: 'not-an-email' },
      { fullName: 'Ayşe Again', phone: '0533 111 2233' },
    ]);
    expect(rows.map((r) => [r.status, r.reason])).toEqual([
      ['READY', undefined],
      ['INVALID', 'FULL_NAME_REQUIRED'],
      ['INVALID', 'PHONE_REQUIRED'],
      ['INVALID', 'PHONE_INVALID'],
      ['INVALID', 'EMAIL_INVALID'],
      ['DUPLICATE_IN_BATCH', undefined],
    ]);
    expect(rows[0]).toMatchObject({
      fullName: 'Ayşe Yılmaz',
      email: 'ayse@example.test',
    });
    expect(rows[5].duplicateOf).toBe(0);
  });
});

describe('lead agency attribution', () => {
  it('lets callcenter create a single lead on behalf of an agency', async () => {
    const { db, audit, service } = setup();
    const lead = await service.createLead(user(), {
      fullName: 'Fixture Person',
      phone: '+905330000000',
      agencyId: agency.id,
    });
    expect(db.lead.create.mock.calls[0][0].data).toMatchObject({
      agencyId: agency.id,
      ownerCallCenterId: 'fixture-callcenter',
    });
    expect(lead.agency).toEqual(agency);
    expect(audit.log.mock.calls[0][4]).toMatchObject({ agencyId: agency.id });
  });

  it('rejects an unknown agency instead of silently dropping the attribution', async () => {
    const { db, service } = setup();
    await expect(
      service.createLead(user(), {
        fullName: 'Fixture Person',
        phone: '+905330000000',
        agencyId: 'missing',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.lead.create).not.toHaveBeenCalled();
  });

  it('returns agency names only for the picker', async () => {
    const { db, service } = setup();
    await expect(service.listAgencyOptions(user(), ' fix ')).resolves.toEqual({
      items: [agency],
    });
    const query = db.agency.findMany.mock.calls[0][0];
    expect(query.select).toEqual({
      id: true,
      name: true,
      city: true,
      status: true,
    });
    expect(query.where).toEqual({
      name: { contains: 'fix', mode: 'insensitive' },
    });
    await expect(
      service.listAgencyOptions(user('ACCOUNTING')),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('filters and labels the lead list by agency', async () => {
    const { db, service } = setup();
    db.lead.findMany.mockResolvedValue([
      { id: 'a', fullName: 'A', agencyId: agency.id },
      { id: 'b', fullName: 'B', agencyId: null },
    ]);
    const result: any = await service.listLeads(user(), {
      agencyId: agency.id,
    });
    expect(db.lead.findMany.mock.calls[0][0].where.agencyId).toBe(agency.id);
    expect(result.items.map((r: any) => r.agency)).toEqual([agency, null]);

    await service.listLeads(user(), { agencyId: 'any' });
    expect(db.lead.findMany.mock.calls[1][0].where.agencyId).toEqual({
      not: null,
    });
  });

  it('does not query agencies when no listed lead has one', async () => {
    const { db, service } = setup();
    db.lead.findMany.mockResolvedValue([
      { id: 'b', fullName: 'B', agencyId: null },
    ]);
    await service.listLeads(user());
    expect(db.agency.findMany).not.toHaveBeenCalled();
  });

  it('allows linking an unattributed lead but keeps agency changes for managers', async () => {
    const { db, service } = setup();
    db.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      status: 'NEW',
      agencyId: null,
    });
    await service.updateLeadCore(user(), 'lead-1', { agencyId: agency.id });
    expect(db.lead.update.mock.calls[0][0].data).toEqual({
      agencyId: agency.id,
    });

    db.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      status: 'NEW',
      agencyId: 'other',
    });
    await expect(
      service.updateLeadCore(user(), 'lead-1', { agencyId: agency.id }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.updateLeadCore(user(), 'lead-1', { agencyId: null }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    await service.updateLeadCore(user('MANAGER'), 'lead-1', {
      agencyId: agency.id,
    });
    expect(db.lead.update.mock.calls[1][0].data).toEqual({
      agencyId: agency.id,
    });
  });
});

describe('bulk lead entry', () => {
  const rows = [
    {
      fullName: 'New One',
      phone: '+90 533 100 00 01',
      notes: 'Sunumda 2+1 sordu',
    },
    { fullName: 'Already Here', phone: '0533 100 00 02' },
    { fullName: 'New One Again', phone: '05331000001' },
    { fullName: '', phone: '05331000003' },
    {
      fullName: 'New Two',
      phone: '+44 7700 900123',
      email: 'two@example.test',
    },
  ];

  it('previews without writing and reports people already in the CRM', async () => {
    const { db, service } = setup();
    db.$queryRaw.mockResolvedValue([
      {
        id: 'existing-1',
        fullName: 'Already Here',
        phone: '+905331000002',
        status: 'WORKING',
        agencyName: null,
        phoneKey: '5331000002',
      },
    ]);
    const result = await service.bulkCreateLeads(user(), {
      agencyId: agency.id,
      rows,
      dryRun: true,
    });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(result.summary).toEqual({
      total: 5,
      ready: 2,
      created: 0,
      invalid: 1,
      duplicateInBatch: 1,
      existing: 1,
    });
    expect(result.source).toBe('Acente: Fixture Emlak');
    expect(result.rows[1]).toMatchObject({
      status: 'EXISTING',
      existingLead: { id: 'existing-1', status: 'WORKING' },
    });
  });

  it('creates only new people, under the agency and the callcenter user, with an audit row each', async () => {
    const { db, tx, service } = setup();
    db.$queryRaw.mockResolvedValue([
      {
        id: 'existing-1',
        fullName: 'Already Here',
        phone: '+905331000002',
        status: 'WORKING',
        agencyName: null,
        phoneKey: '5331000002',
      },
    ]);
    const result = await service.bulkCreateLeads(user(), {
      agencyId: agency.id,
      source: 'Fixture sunum günü',
      rows,
    });

    const data = tx.lead.createManyAndReturn.mock.calls[0][0].data;
    expect(data).toHaveLength(2);
    expect(data[0]).toEqual({
      fullName: 'New One',
      phone: '+90 533 100 00 01',
      email: null,
      notes: 'Sunumda 2+1 sordu',
      source: 'Fixture sunum günü',
      status: 'NEW',
      newPriorityAt: null,
      ownerCallCenterId: 'fixture-callcenter',
      agencyId: agency.id,
    });
    expect(tx.auditLog.createMany.mock.calls[0][0].data).toHaveLength(2);
    expect(tx.auditLog.createMany.mock.calls[0][0].data[0]).toMatchObject({
      actorId: 'fixture-callcenter',
      action: 'LEAD_BULK_CREATE',
      entityId: 'new-0',
      metaJson: { agencyId: agency.id },
    });
    expect(result.summary.created).toBe(2);
    expect(result.rows.map((r) => r.status)).toEqual([
      'CREATED',
      'EXISTING',
      'DUPLICATE_IN_BATCH',
      'INVALID',
      'CREATED',
    ]);
    expect(result.rows[4]).toMatchObject({ leadId: 'new-1' });
  });

  it('checks existing phones with normalized keys of valid, unique rows only', async () => {
    const { db, service } = setup();
    await service.bulkCreateLeads(user(), { rows, dryRun: true });
    const keys = db.$queryRaw.mock.calls[0].slice(1)[0];
    // The in-list repeat and the row without a name are not looked up.
    expect(keys).toEqual(['5331000001', '5331000002', '7700900123']);
  });

  it('is limited to callcenter and admin, and to 500 rows', async () => {
    const { service } = setup();
    for (const role of ['SALES', 'MANAGER', 'AGENCY_ENTRY'] as Role[]) {
      await expect(
        service.bulkCreateLeads(user(role), { rows }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
    await expect(
      service.bulkCreateLeads(user(), {
        rows: Array.from({ length: 501 }, (_, i) => ({
          fullName: `P${i}`,
          phone: `0533${String(i).padStart(7, '0')}`,
        })),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.bulkCreateLeads(user(), { rows: [] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses an unknown agency before writing anything', async () => {
    const { db, service } = setup();
    await expect(
      service.bulkCreateLeads(user(), { agencyId: 'missing', rows }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});
