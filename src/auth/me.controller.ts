import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { PrismaService } from '../prisma/prisma.service';
import { sessionUser } from './auth.service';
import { AllowAgencyEntry } from '../common/agency-entry-access';

@UseGuards(JwtAuthGuard)
@Controller('auth')
export class MeController {
  constructor(private prisma: PrismaService) {}

  @Get('me')
  @AllowAgencyEntry()
  async me(@Req() req: any) {
    const userId = req.user?.id; // subject = user.id from JWT

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        salesModeEnabled: true,
        financeReportsEnabled: true,
        avatarUrl: true, // ✅ include avatar
      },
    });

    return user ? sessionUser(user, req.user?.role) : null;
  }
}
