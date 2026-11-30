import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { workRole } from '../common/sales-work-mode';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    const secret = config.get<string>('JWT_ACCESS_SECRET');
    if (!secret) {
      throw new Error(
        'JWT_ACCESS_SECRET is missing. Check crm/api/.env and ConfigModule.forRoot().',
      );
    }

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: secret,
    });
  }

  async validate(payload: any) {
    if (typeof payload.sub !== 'string' || !payload.sub)
      throw new UnauthorizedException('Invalid user identity');
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        role: true,
        salesModeEnabled: true,
        financeReportsEnabled: true,
        email: true,
        isActive: true,
      },
    });
    if (!user?.isActive)
      throw new UnauthorizedException('An active account is required');
    return {
      id: user.id,
      role: workRole(user, payload.workMode),
      email: user.email,
      ...(user.role === 'MANAGER' && user.financeReportsEnabled === true
        ? { financeReportsEnabled: true }
        : {}),
    };
  }
}
