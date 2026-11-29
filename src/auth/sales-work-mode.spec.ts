import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { AuthService } from './auth.service';
import { JwtStrategy } from './jwt.strategy';
import { MeController } from './me.controller';
import { UsersController } from '../users/users.controller';

const accessSecret = 'synthetic-work-mode-access';
const refreshSecret = 'synthetic-work-mode-refresh';

describe('Call center accounts with an optional sales work mode', () => {
  let previousAccess: string | undefined;
  let previousRefresh: string | undefined;

  beforeEach(() => {
    previousAccess = process.env.JWT_ACCESS_SECRET;
    previousRefresh = process.env.JWT_REFRESH_SECRET;
    process.env.JWT_ACCESS_SECRET = accessSecret;
    process.env.JWT_REFRESH_SECRET = refreshSecret;
  });

  afterEach(() => {
    if (previousAccess === undefined) delete process.env.JWT_ACCESS_SECRET;
    else process.env.JWT_ACCESS_SECRET = previousAccess;
    if (previousRefresh === undefined) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = previousRefresh;
  });

  it('starts in call center, supports changing mode, and removes sales immediately when disabled', async () => {
    const jwt = new JwtService();
    const refreshToken = await jwt.signAsync(
      {},
      {
        secret: refreshSecret,
        subject: 'dual-user',
        expiresIn: '1h',
      },
    );
    const stored = {
      id: 'dual-user',
      email: 'dual@example.test',
      name: 'Dual Account',
      avatarUrl: null,
      role: 'CALLCENTER',
      isActive: true,
      salesModeEnabled: true,
      refreshToken: await argon2.hash(refreshToken),
    };
    const db = { user: { findUnique: jest.fn(async () => stored) } } as any;
    const auth = new AuthService(db, jwt);
    const guard = new JwtStrategy(
      new ConfigService({ JWT_ACCESS_SECRET: accessSecret }),
      db,
    );
    const me = new MeController(db);

    const defaultMode = await auth.refresh(refreshToken);
    expect(defaultMode.user).toMatchObject({
      role: 'CALLCENTER',
      salesModeEnabled: true,
    });

    const sales = await auth.refresh(refreshToken, 'SALES');
    const salesClaims = await jwt.verifyAsync(sales.accessToken, {
      secret: accessSecret,
    });
    const actor = await guard.validate(salesClaims);
    expect(actor).toMatchObject({ id: stored.id, role: 'SALES' });
    await expect(me.me({ user: actor })).resolves.toMatchObject({
      role: 'SALES',
    });
    await expect(
      auth.refresh(refreshToken, 'CALLCENTER'),
    ).resolves.toMatchObject({
      user: { role: 'CALLCENTER' },
    });
    await expect(auth.refresh(refreshToken, 'ADMIN')).resolves.toMatchObject({
      user: { role: 'CALLCENTER' },
    });

    stored.salesModeEnabled = false;
    await expect(guard.validate(salesClaims)).resolves.toMatchObject({
      role: 'CALLCENTER',
    });
    await expect(auth.refresh(refreshToken, 'SALES')).resolves.toMatchObject({
      user: { role: 'CALLCENTER', salesModeEnabled: false },
    });
    stored.isActive = false;
    await expect(guard.validate(salesClaims)).rejects.toThrow('active account');
  });

  it('keeps the account role when adding sales and includes both kinds of reps in the picker', async () => {
    const account = {
      role: 'CALLCENTER',
      entryAgencyId: null,
      salesModeEnabled: false,
    };
    const db = {
      user: {
        findUnique: jest.fn().mockResolvedValue(account),
        update: jest.fn(async ({ data }) => ({ ...account, ...data })),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const users = new UsersController(db as any);
    await expect(
      users.update('dual-user', { salesModeEnabled: true }),
    ).resolves.toMatchObject({
      role: 'CALLCENTER',
      salesModeEnabled: true,
    });
    await expect(
      users.update('dual-user', {
        role: 'AGENCY_ENTRY',
        salesModeEnabled: true,
      }),
    ).rejects.toThrow('only be enabled');
    await users.list('SALES');
    expect(db.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          isActive: true,
          OR: [
            { role: 'SALES' },
            { role: 'CALLCENTER', salesModeEnabled: true },
          ],
        },
      }),
    );
  });
});
