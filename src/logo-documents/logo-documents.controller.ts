import { LogoDocumentsGuard } from './logo-documents.guard';
import {
  Controller,
  Get,
  Post,
  Param,
  Req,
  UseGuards,
  Header,
} from '@nestjs/common';
import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { RolesGuard } from '../common/roles.guard';
import { Roles } from '../common/roles.decorator';
import type { PaymentActor } from '../payment-tracking/payment-tracking.types';
import { LogoDocumentsService } from './logo-documents.service';
type ActorRequest = { user: PaymentActor };
@Controller('sales-ledger/:key/documents')
@UseGuards(JwtAuthGuard, LogoDocumentsGuard, RolesGuard)
@Roles('ADMIN', 'MANAGER', 'SALES')
export class SalesLogoDocumentsController {
  constructor(private readonly documents: LogoDocumentsService) {}
  @Get() @Header('Cache-Control', 'private, no-store') list(
    @Req() req: ActorRequest,
    @Param('key') key: string,
  ) {
    return this.documents.list(req.user, key, true);
  }
  @Post('refresh') refresh(
    @Req() req: ActorRequest,
    @Param('key') key: string,
  ) {
    return this.documents.refresh(req.user, key, true);
  }
  @Post(':id/open') open(
    @Req() req: ActorRequest,
    @Param('key') key: string,
    @Param('id') id: string,
  ) {
    return this.documents.open(req.user, key, id, true);
  }
  @Get(':id/status') @Header('Cache-Control', 'private, no-store') status(
    @Req() req: ActorRequest,
    @Param('key') key: string,
    @Param('id') id: string,
  ) {
    return this.documents.status(req.user, key, id, true);
  }
}
@Controller('payment-tracking/:key/documents')
@UseGuards(JwtAuthGuard, LogoDocumentsGuard, RolesGuard)
@Roles('ADMIN', 'ACCOUNTING')
export class FinanceLogoDocumentsController {
  constructor(private readonly documents: LogoDocumentsService) {}
  @Get() @Header('Cache-Control', 'private, no-store') list(
    @Req() req: ActorRequest,
    @Param('key') key: string,
  ) {
    return this.documents.list(req.user, key, false);
  }
  @Post('refresh') refresh(
    @Req() req: ActorRequest,
    @Param('key') key: string,
  ) {
    return this.documents.refresh(req.user, key, false);
  }
  @Post(':id/open') open(
    @Req() req: ActorRequest,
    @Param('key') key: string,
    @Param('id') id: string,
  ) {
    return this.documents.open(req.user, key, id, false);
  }
  @Get(':id/status') @Header('Cache-Control', 'private, no-store') status(
    @Req() req: ActorRequest,
    @Param('key') key: string,
    @Param('id') id: string,
  ) {
    return this.documents.status(req.user, key, id, false);
  }
}
