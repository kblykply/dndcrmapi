import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { PrismaService } from '../prisma/prisma.service';
import { hasSalesWorkMode, workRole } from '../common/sales-work-mode';

const sessionUserSelect = {
  id: true,
  email: true,
  name: true,
  role: true,
  salesModeEnabled: true,
  financeReportsEnabled: true,
  avatarUrl: true,
  isActive: true,
} as const;

type SessionAccount = {
  id: string;
  email: string;
  name: string;
  role: string;
  salesModeEnabled: boolean;
  financeReportsEnabled?: boolean;
  avatarUrl: string | null;
};

export function sessionUser(account: SessionAccount, mode?: unknown) {
  return {
    id: account.id,
    email: account.email,
    name: account.name,
    role: workRole(account, mode),
    salesModeEnabled: hasSalesWorkMode(account),
    financeReportsEnabled: account.role === 'MANAGER' && account.financeReportsEnabled === true,
    avatarUrl: account.avatarUrl,
  };
}

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
  ) {}

  async login(email: string, password: string) {
    const user = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
      select: { ...sessionUserSelect, passwordHash: true },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const ok = await argon2.verify(user.passwordHash, password);
    if (!ok) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const payload = {
      role: user.role,
      email: user.email,
    };

    const accessToken = await this.signAccessToken(user);

    const refreshToken = await this.jwt.signAsync(payload, {
      secret: process.env.JWT_REFRESH_SECRET!,
      expiresIn: '7d',
      subject: user.id,
    });

    const hashedRefreshToken = await argon2.hash(refreshToken);

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        refreshToken: hashedRefreshToken,
      },
    });

    return {
      user: sessionUser(user),
      accessToken,
      refreshToken,
    };
  }

  private signAccessToken(account: SessionAccount, mode?: unknown) {
    const effectiveRole = workRole(account, mode);
    return this.jwt.signAsync(
      {
        role: effectiveRole,
        email: account.email,
        ...(effectiveRole !== account.role ? { workMode: effectiveRole } : {}),
      },
      {
        secret: process.env.JWT_ACCESS_SECRET!,
        expiresIn: '15m',
        subject: account.id,
      },
    );
  }

  async refresh(refreshToken: string, mode?: unknown) {
    if (!refreshToken) {
      throw new UnauthorizedException('No refresh token');
    }

    let payload: any;

    try {
      payload = await this.jwt.verifyAsync(refreshToken, {
        secret: process.env.JWT_REFRESH_SECRET!,
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { ...sessionUserSelect, refreshToken: true },
    });

    if (!user || !user.isActive || !user.refreshToken) {
      throw new UnauthorizedException('No session');
    }

    const isValid = await argon2.verify(user.refreshToken, refreshToken);

    if (!isValid) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    return {
      accessToken: await this.signAccessToken(user, mode),
      user: sessionUser(user, mode),
    };
  }
}
