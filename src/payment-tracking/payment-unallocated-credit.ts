import { ConflictException } from '@nestjs/common';
import type { LogoDatabaseService } from '../logo-database/logo-database.service';
import type { PaymentSourceCase } from './payment-tracking.types';

export const UNALLOCATED_CREDIT_QUERY = `SELECT TOP (25001)
  [CODE] AS [customerCode], [DEFINITION_] AS [customerName],
  [Expr1] AS [transactionDate], [Expr2] AS [amount], [Expr3] AS [currencyCode],
  [LINEEXP] AS [description], [FICHENO] AS [documentNo], [Expr4] AS [projectCode],
  [GRP_KODU] AS [groupCode], [GRP_ADI] AS [groupName]
FROM [LOGO_DND].[dbo].[L_223_KAPATMA_YAPILMAYAN]`;

export interface UnallocatedCreditStatus {
  status: 'clear' | 'blocked' | 'unavailable';
  recordCount: number | null;
}

export async function readUnallocatedCredits(database: Pick<LogoDatabaseService, 'query'>) {
  try {
    const rows = await database.query(UNALLOCATED_CREDIT_QUERY);
    if (rows.length > 25000) throw new Error('Unallocated credit source exceeds limit');
    const byCustomer = new Map<string, number>();
    for (const row of rows) {
      if (typeof row.customerCode !== 'string' || !row.customerCode.trim())
        throw new Error('Unallocated credit has no customer identity');
      const key = row.customerCode.trim();
      byCustomer.set(key, (byCustomer.get(key) ?? 0) + 1);
    }
    return { status: 'available' as const, recordCount: rows.length, byCustomer };
  } catch {
    // An old/missing dataset must never be interpreted as zero open movements.
    return { status: 'unavailable' as const, recordCount: null, byCustomer: new Map<string, number>() };
  }
}

export function assertCustomerCommunicationAllowed(item: Pick<PaymentSourceCase, 'unallocatedCredit'>) {
  if (item.unallocatedCredit?.status === 'clear') return;
  throw new ConflictException({
    code: item.unallocatedCredit?.status === 'blocked'
      ? 'PAYMENT_UNALLOCATED_CREDIT' : 'PAYMENT_CLOSURE_CHECK_UNAVAILABLE',
    message: item.unallocatedCredit?.status === 'blocked'
      ? 'Caride kapatılmamış hareket var. Tanem Hanım ile görüşün. Kontrol tamamlanıp Logo verileri güncellenene kadar borç bildirimi, ekstre ve cari takip işlemleri kapalıdır.'
      : 'Kapatma kontrolü doğrulanamadı. Logo verileri güncellenene kadar borç bildirimi, ekstre ve cari takip işlemleri kapalıdır.',
  });
}
