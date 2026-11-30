import { Controller, Get, Header, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { FinanceReportsGuard } from './payment-tracking.guard';
import { PaymentTrackingSourceService } from './payment-tracking-source.service';
import { PaymentTrackingService } from './payment-tracking.service';
import { buildInstallmentTable } from './payment-installment-table';

@Controller('payment-installment-table')
@UseGuards(JwtAuthGuard, FinanceReportsGuard)
export class PaymentInstallmentTableController {
  constructor(
    private readonly source: PaymentTrackingSourceService,
    private readonly payments: PaymentTrackingService,
  ) {}
  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Query() query: Record<string, unknown> = {}) {
    return buildInstallmentTable(
      await this.source.snapshot(query.refresh === 'true'),
      query,
    );
  }
  @Get('export')
  @Header('Cache-Control', 'private, no-store')
  async export(@Query() query: Record<string, unknown> = {}) {
    return buildInstallmentTable(
      await this.source.snapshot(query.refresh === 'true'),
      query,
      { allRows: true },
    );
  }

  @Get('cases/:key/statement')
  @Header('Cache-Control', 'private, no-store')
  statement(@Param('key') key: string) {
    return this.payments.collectionStatement(key);
  }
}
