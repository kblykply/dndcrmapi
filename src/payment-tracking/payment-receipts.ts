import { ServiceUnavailableException } from '@nestjs/common';

export const PAYMENT_RECEIPTS_QUERY = `WITH AccountUnits AS (
 SELECT DISTINCT F.CLIENTREF,CASE WHEN CL.TRCURR=160 THEN 0 ELSE CL.TRCURR END currencyCode,
 I.CODE unitCode,COALESCE(F.SPECODE,'') invoiceOk,COALESCE(F.CYPHCODE,'') authorizationCode
 FROM [LOGO_DND].dbo.LG_223_01_CLFLINE CL
 JOIN [LOGO_DND].dbo.LG_223_01_INVOICE F ON CL.MODULENR=4 AND F.LOGICALREF=CL.SOURCEFREF
 JOIN [LOGO_DND].dbo.LG_223_01_STLINE S ON S.INVOICEREF=F.LOGICALREF AND S.LINETYPE=0
 JOIN [LOGO_DND].dbo.LG_223_ITEMS I ON I.LOGICALREF=S.STOCKREF
 WHERE CL.CANCELLED=0 AND F.CANCELLED=0 AND S.CANCELLED=0
 AND F.CLIENTREF IN (SELECT LOGICALREF FROM [LOGO_DND].dbo.LG_223_CLCARD WHERE CODE=@customerCode)
), AccountScopes AS (
 SELECT DISTINCT A.CLIENTREF,A.currencyCode,
 (SELECT U.unitCode,U.invoiceOk,U.authorizationCode FROM AccountUnits U WHERE U.CLIENTREF=A.CLIENTREF AND U.currencyCode=A.currencyCode ORDER BY U.unitCode,U.invoiceOk,U.authorizationCode FOR JSON PATH) accountScope
 FROM AccountUnits A
)
SELECT TOP (25001)
 CONVERT(varchar(20),L.LOGICALREF) id,C.CODE customerCode,C.DEFINITION_ customerName,
 CONVERT(varchar(10),L.DATE_,23) date,L.TRANNO ficheNo,L.DOCODE documentNo,L.LINEEXP description,
 CASE L.TRCURR WHEN 0 THEN 'TL' WHEN 160 THEN 'TL' WHEN 1 THEN 'USD' WHEN 17 THEN 'GBP' WHEN 20 THEN 'EUR' ELSE CONCAT('CUR_',L.TRCURR) END currency,
 CASE WHEN L.TRCODE=5 THEN 'transfer' WHEN L.MODULENR=7 THEN 'bank' WHEN L.TRCODE=70 THEN 'card' ELSE 'cash' END kind,
 CONVERT(decimal(19,2),ROUND(CASE WHEN L.TRCURR IN (0,160) THEN L.AMOUNT ELSE L.TRNET END,2)) amount,A.accountScope
 FROM [LOGO_DND].dbo.LG_223_01_CLFLINE L
 JOIN [LOGO_DND].dbo.LG_223_CLCARD C ON C.LOGICALREF=L.CLIENTREF
 LEFT JOIN AccountScopes A ON A.CLIENTREF=L.CLIENTREF AND A.currencyCode=CASE WHEN L.TRCURR=160 THEN 0 ELSE L.TRCURR END
 WHERE L.CANCELLED=0 AND L.SIGN=1 AND C.CODE=@customerCode
 AND (CASE L.TRCURR WHEN 0 THEN 'TL' WHEN 160 THEN 'TL' WHEN 1 THEN 'USD' WHEN 17 THEN 'GBP' WHEN 20 THEN 'EUR' ELSE CONCAT('CUR_',L.TRCURR) END)=@currency AND
 ((L.MODULENR IN (5,10) AND L.TRCODE=1) OR (L.MODULENR=5 AND L.TRCODE IN (5,70)) OR (L.MODULENR=7 AND L.TRCODE=20))
 ORDER BY L.DATE_,L.LOGICALREF`;

export type ReceiptKind = 'cash' | 'bank' | 'card' | 'transfer';
export interface PaymentReceipt {
  id: string;
  customerCode: string;
  customerName: string;
  date: string;
  ficheNo: string;
  documentNo: string;
  description: string;
  currency: string;
  kind: ReceiptKind;
  amount: number;
  accountScope: Array<{
    unitCode: string;
    invoiceOk: string;
    authorizationCode: string;
  }>;
}
export function normalizeReceipts(
  rows: Record<string, unknown>[],
): PaymentReceipt[] {
  const seen = new Set<string>();
  const invalid = () => {
    throw new ServiceUnavailableException(
      'Tahsilat ve virman kaynağı doğrulanamadı.',
    );
  };
  if (rows.length > 25000) invalid();
  return rows.map((row) => {
    const value = (key: string) =>
      typeof row[key] === 'string' ? row[key].trim() : '';
    const id = value('id'),
      date = value('date'),
      customerCode = value('customerCode'),
      currency = value('currency');
    const amount = typeof row.amount === 'number' ? row.amount : NaN;
    if (
      !/^\d+$/.test(id) ||
      seen.has(id) ||
      !customerCode ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      !/^(TL|GBP|EUR|USD|CUR_\d+)$/.test(currency) ||
      !['cash', 'bank', 'card', 'transfer'].includes(value('kind')) ||
      !Number.isFinite(amount) ||
      amount < 0 ||
      !Number.isSafeInteger(Math.round(amount * 100))
    )
      invalid();
    let accountScope: PaymentReceipt['accountScope'];
    try {
      const scope = JSON.parse(
        value('accountScope') || '[]',
      ) as PaymentReceipt['accountScope'];
      if (
        !Array.isArray(scope) ||
        scope.some(
          (entry) =>
            !entry ||
            typeof entry.unitCode !== 'string' ||
            typeof entry.invoiceOk !== 'string' ||
            typeof entry.authorizationCode !== 'string',
        )
      )
        return invalid();
      accountScope = scope.map((entry) => ({
        unitCode: entry.unitCode.trim(),
        invoiceOk: entry.invoiceOk.trim(),
        authorizationCode: entry.authorizationCode.trim(),
      }));
    } catch {
      return invalid();
    }
    seen.add(id);
    return {
      id,
      customerCode,
      customerName: value('customerName'),
      date,
      ficheNo: value('ficheNo'),
      documentNo: value('documentNo'),
      description: value('description'),
      currency,
      kind: value('kind') as ReceiptKind,
      amount: Math.round(amount * 100) / 100,
      accountScope,
    };
  });
}
export function receiptTotals(rows: PaymentReceipt[]) {
  const minor = (kind: ReceiptKind) =>
    rows
      .filter((row) => row.kind === kind)
      .reduce((sum, row) => sum + Math.round(row.amount * 100), 0);
  const cash = minor('cash'),
    bank = minor('bank'),
    card = minor('card'),
    transfer = minor('transfer');
  const combined = cash + bank + card + transfer;
  if (!Number.isSafeInteger(combined))
    throw new ServiceUnavailableException('Rapor tutarı doğrulanamadı.');
  return {
    cash: cash / 100,
    bank: bank / 100,
    card: card / 100,
    transfer: transfer / 100,
    total: combined / 100,
  };
}
