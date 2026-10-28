import { Controller, Get, Post, Req, UseGuards, Header } from '@nestjs/common';
import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { PaymentTrackingGuard } from '../payment-tracking/payment-tracking.guard';
import { PrismaService } from '../prisma/prisma.service';
import { FinanceSyncQueue } from './finance-sync.queue';

@Controller('finance-sync')
@UseGuards(JwtAuthGuard, PaymentTrackingGuard)
export class FinanceSyncController {
  private readonly queue: FinanceSyncQueue;
  constructor(prisma: PrismaService) {
    this.queue = new FinanceSyncQueue({
      query: async (sql, values = []) => ({
        rows: await prisma.$queryRawUnsafe(sql, ...values),
      }),
    });
  }
  @Get()
  @Header('Cache-Control', 'private, no-store')
  status() {
    return this.queue.status();
  }
  @Post()
  @Header('Cache-Control', 'private, no-store')
  start(@Req() req: { user: { id: string } }) {
    return this.queue.enqueue(req.user.id);
  }
}
