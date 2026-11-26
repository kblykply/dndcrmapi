import { UsersController } from './users.controller';

describe('Administrator agency entry assignment', () => {
  let db: any;
  let controller: UsersController;
  beforeEach(() => {
    db = {
      user: {
        findUnique: jest.fn(),
        create: jest.fn(async ({ data }) => data),
        update: jest.fn(async ({ data }) => data),
      },
      agency: {
        findUnique: jest.fn(async ({ where }) =>
          where.id === 'agency-a' ? { id: 'agency-a' } : null,
        ),
      },
    };
    controller = new UsersController(db);
  });
  it('requires a valid agency before creating a restricted user', async () => {
    const base = {
      name: 'Agency user',
      email: 'entry@example.test',
      password: 'synthetic-password',
      role: 'AGENCY_ENTRY' as const,
    };
    await expect(controller.create(base)).rejects.toThrow('agency is required');
    await expect(
      controller.create({ ...base, entryAgencyId: 'missing' }),
    ).rejects.toThrow('Selected agency not found');
    expect(db.user.create).not.toHaveBeenCalled();
    await expect(
      controller.create({ ...base, entryAgencyId: 'agency-a' }),
    ).resolves.toMatchObject({
      role: 'AGENCY_ENTRY',
      entryAgencyId: 'agency-a',
    });
  });
  it('cannot change a general role into an unassigned entry account', async () => {
    db.user.findUnique.mockResolvedValue({
      role: 'SALES',
      entryAgencyId: null,
    });
    await expect(
      controller.update('user', { role: 'AGENCY_ENTRY' }),
    ).rejects.toThrow('agency is required');
    expect(db.user.update).not.toHaveBeenCalled();
  });
  it('preserves a valid binding on unrelated account updates', async () => {
    db.user.findUnique.mockResolvedValue({
      role: 'AGENCY_ENTRY',
      entryAgencyId: 'agency-a',
    });
    await expect(
      controller.update('user', { name: 'New name' }),
    ).resolves.toMatchObject({ entryAgencyId: 'agency-a', name: 'New name' });
  });
  it('clears the agency binding when leaving the restricted role', async () => {
    db.user.findUnique.mockResolvedValue({
      role: 'AGENCY_ENTRY',
      entryAgencyId: 'agency-a',
    });
    await expect(
      controller.update('user', { role: 'SALES' }),
    ).resolves.toMatchObject({ entryAgencyId: null, role: 'SALES' });
  });
});
