import { Roles } from '../common/roles.decorator';
import { RolesGuard } from '../common/roles.guard';
import { Controller, Get, Header, Param, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { LogoDocumentsGuard } from '../logo-documents/logo-documents.guard';
import { PaymentReceiptReportService } from './payment-receipt-report.service';
import type { PaymentActor } from './payment-tracking.types';

@Controller('payment-tracking')
@UseGuards(JwtAuthGuard, LogoDocumentsGuard, RolesGuard)
@Roles('ADMIN', 'ACCOUNTING')
export class FinanceReceiptReportController {
  constructor(private readonly reports: PaymentReceiptReportService) {}
  @Get(':key/receipt-report')
  @Header('Cache-Control', 'private, no-store')
  report(@Req() request: { user: PaymentActor }, @Param('key') key: string) {
    return this.reports.report(request.user, key, false);
  }
}
@Controller('sales-ledger')
@UseGuards(JwtAuthGuard, LogoDocumentsGuard, RolesGuard)
@Roles('ADMIN', 'MANAGER', 'SALES')
export class SalesReceiptReportController {
  constructor(private readonly reports: PaymentReceiptReportService) {}
  @Get(':key/receipt-report')
  @Header('Cache-Control', 'private, no-store')
  report(@Req() request: { user: PaymentActor }, @Param('key') key: string) {
    return this.reports.report(request.user, key, true);
  }
}
