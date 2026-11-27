import { PaymentReceiptReportService, PaymentReceiptDatabaseService } from './payment-receipt-report.service';
import {
  FinanceReceiptReportController,
  SalesReceiptReportController,
} from './payment-receipt-report.controller';
import { LogoDocumentStorageService } from '../logo-documents/logo-document-storage.service';
import { LogoDocumentsService } from '../logo-documents/logo-documents.service';
import {
  SalesLogoDocumentsController,
  FinanceLogoDocumentsController,
} from '../logo-documents/logo-documents.controller';
import { FinanceSyncController } from '../finance-sync/finance-sync.controller';
import { PaymentTrackingContactService } from './payment-tracking-contact.service';
import {
  SalesLedgerController,
  SalesLedgerMappingsController,
} from './sales-ledger.controller';
import { SalesLedgerService } from './sales-ledger.service';
import { PaymentInstallmentTableController } from './payment-installment-table.controller';
import { PaymentSnapshotDatabaseService } from './payment-snapshot-database.service';
import { LogoDatabaseService } from '../logo-database/logo-database.service';
import { Module } from '@nestjs/common';
import { LogoDatabaseModule } from '../logo-database/logo-database.module';
import { PaymentTrackingCatalogService } from './payment-tracking-catalog.service';
import { PaymentTrackingController } from './payment-tracking.controller';
import { PaymentTrackingService } from './payment-tracking.service';
import { PaymentTrackingSourceService } from './payment-tracking-source.service';
import { PaymentTrackingStoreService } from './payment-tracking-store.service';
import { PaymentCollectionReportController } from './payment-collection-report.controller';
import { PaymentCollectionReportService } from './payment-collection-report.service';

@Module({
  imports: [LogoDatabaseModule],
  controllers: [
    FinanceReceiptReportController,
    SalesReceiptReportController,
    SalesLogoDocumentsController,
    FinanceLogoDocumentsController,
    FinanceSyncController,
    SalesLedgerController,
    SalesLedgerMappingsController,
    PaymentTrackingController,
    PaymentCollectionReportController,
    PaymentInstallmentTableController,
  ],
  providers: [
    PaymentReceiptReportService,
    PaymentReceiptDatabaseService,
    LogoDocumentsService,
    LogoDocumentStorageService,
    { provide: LogoDatabaseService, useClass: PaymentSnapshotDatabaseService },
    SalesLedgerService,
    PaymentTrackingService,
    PaymentTrackingContactService,
    PaymentTrackingSourceService,
    PaymentTrackingStoreService,
    PaymentTrackingCatalogService,
    PaymentCollectionReportService,
  ],
  exports: [PaymentTrackingSourceService],
})
export class PaymentTrackingModule {}
