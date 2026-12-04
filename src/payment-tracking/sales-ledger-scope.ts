import { ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  matchesInvoiceOk,
  requireInvoiceOkSource,
} from './payment-tracking-invoice-ok';
import type { PaymentSourceSnapshot } from './payment-tracking.types';
export function salesLedgerAccountKey(identity: {
  customerCode: string | null;
  unitCode: string | null;
}): string | null {
  if (!identity.customerCode?.trim() || !identity.unitCode?.trim()) return null;
  return createHash('sha256')
    .update(
      JSON.stringify([
        'sales-ledger-account-v1',
        'LOGO_DND',
        identity.customerCode,
        identity.unitCode,
      ]),
    )
    .digest('hex');
}
export const normalizeSalesCode = (code: string) => code.trim().toUpperCase();
export function salesLedgerSnapshot(
  snapshot: PaymentSourceSnapshot,
  actorId: string | null,
  mappings: { code: string; userId: string }[],
  assignments: { key: string; userId: string | null }[] = [],
  includeGulForViewing = false,
): PaymentSourceSnapshot {
  requireInvoiceOkSource(snapshot, 'value:DND');
  if (snapshot.authorizationSource.status !== 'available')
    throw new ServiceUnavailableException('Satışçı kaynağı doğrulanamıyor.');
  const owners = new Map<string, string | null>();
  const assigned = new Set(
    assignments
      .filter((row) => row.userId === actorId && actorId !== null)
      .map((row) => row.key),
  );
  for (const mapping of mappings) {
    const code = normalizeSalesCode(mapping.code);
    const existing = owners.get(code);
    owners.set(
      code,
      existing === undefined || existing === mapping.userId
        ? mapping.userId
        : null,
    );
  }
  const cases = snapshot.cases.filter((item) => {
    const codes = [
      ...new Set(item.representatives.map(normalizeSalesCode).filter(Boolean)),
    ];
    const owned =
      actorId === null ||
      assigned.has(salesLedgerAccountKey(item.identity) ?? '') ||
      (codes.length > 0 && codes.every((code) => owners.get(code) === actorId));
    const authorization = item.authorization;
    if (!owned || authorization.status !== 'matched') return false;
    const blank = authorization.hasBlank && authorization.codes.length === 0;
    if (matchesInvoiceOk(item, 'value:DND')) return blank;
    return (
      includeGulForViewing &&
      matchesInvoiceOk(item, 'value:GÜL') &&
      (blank ||
        (authorization.codes.length === 1 && authorization.codes[0] === 'ARAZİ'))
    );
  });
  return {
    ...snapshot,
    cases,
    recordCount: cases.reduce((sum, item) => sum + item.installments.length, 0),
    audit: snapshot.audit
      ? {
          ...snapshot.audit,
          reviewCaseCount: cases.filter(
            (item) => item.sourceReview?.status === 'review_required',
          ).length,
        }
      : undefined,
    authorizationSource: {
      ...snapshot.authorizationSource,
      matchedCases: cases.length,
      unmatchedCases: 0,
      multipleCodeCases: 0,
    },
  };
}
