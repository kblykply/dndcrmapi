import { createHash } from 'node:crypto';
import path from 'node:path';

export const DOCUMENT_BUCKET = 'logo-documents';
export const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
export type DocumentIdentity = {
  customerCode: string;
  unitCode: string;
  currency: string;
};
const DOCUMENT_KINDS = [
  'invoice',
  'bank_receipt',
  'cash_receipt',
  'account_receipt',
  'cheque_receipt',
] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];
export interface LogoDocument {
  id: string;
  docId: number;
  fileId: number;
  fileName: string;
  fileSize: number;
  relativePath: string;
  kind: DocumentKind;
  number: string;
  date: string | null;
  caseKeys: string[];
  salesEligible: boolean;
  receiptIds?: string[];
}
export function identityKey(identity: DocumentIdentity) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'payment-tracking-case-logo-v2',
        'LOGO_DND',
        'dbo',
        223,
        1,
        identity.customerCode,
        identity.unitCode,
        identity.currency,
      ]),
    )
    .digest('hex');
}
export function storagePath(document: Pick<LogoDocument, 'id'>) {
  if (!/^[a-f0-9]{64}$/.test(document.id)) throw new Error('INVALID_DOCUMENT');
  return `logo/223/01/${document.id}.pdf`;
}
export function safeRelativePath(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length > 255 ||
    !/^\d{4}[\\/]\d{2}[\\/]\d{8}[\\/]\d+[\\/]\d+\.pdf$/i.test(value)
  )
    throw new Error('INVALID_DOCUMENT_PATH');
  return value.replace(/\\/g, '/');
}
export function filePath(root: string, relative: string) {
  const value = safeRelativePath(relative);
  const base = path.resolve(root),
    candidate = path.resolve(base, ...value.split('/'));
  if (!candidate.startsWith(base + path.sep))
    throw new Error('INVALID_DOCUMENT_PATH');
  return candidate;
}
export function validatePdf(bytes: Buffer, expectedSize: number) {
  if (
    !bytes.length ||
    bytes.length > MAX_DOCUMENT_BYTES ||
    bytes.length !== expectedSize ||
    !bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))
  )
    throw new Error('INVALID_PDF');
  return createHash('sha256').update(bytes).digest('hex');
}
function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') throw new Error('INVALID_DOCUMENT_METADATA');
  return value;
}
export function normalizeDocuments(
  rows: Record<string, unknown>[],
): LogoDocument[] {
  if (rows.length > 10000) throw new Error('DOCUMENT_CATALOGUE_TOO_LARGE');
  const docs = new Map<string, LogoDocument>();
  for (const row of rows) {
    const docId = Number(row.docId),
      fileId = Number(row.fileId),
      size = Number(row.fileSize);
    if (
      ![docId, fileId, size].every(
        (value) => Number.isSafeInteger(value) && value > 0,
      ) ||
      size > MAX_DOCUMENT_BYTES
    )
      continue;
    let relative: string;
    try {
      relative = safeRelativePath(row.relativePath);
    } catch {
      continue;
    }
    const fileName = text(row.fileName)
      .split('')
      .filter(
        (character) =>
          character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
      )
      .join('')
      .slice(0, 255);
    if (!/\.pdf$/i.test(fileName)) continue;
    const kind = text(row.kind) as DocumentKind;
    if (!DOCUMENT_KINDS.includes(kind))
      throw new Error('INVALID_DOCUMENT_KIND');
    const identity = {
      customerCode: text(row.customerCode),
      unitCode: text(row.unitCode),
      currency: text(row.currency),
    };
    if (
      !identity.customerCode ||
      !identity.unitCode ||
      !['GBP', 'USD', 'EUR', 'TL'].includes(identity.currency)
    )
      throw new Error('INVALID_DOCUMENT_IDENTITY');
    const id = createHash('sha256')
      .update(
        JSON.stringify(['kets-pdf-v1', 223, 1, docId, fileId, size, relative]),
      )
      .digest('hex');
    const item = docs.get(id) ?? {
      id,
      docId,
      fileId,
      fileName,
      fileSize: size,
      relativePath: relative,
      kind,
      number: text(row.number),
      date: row.date ? text(row.date).slice(0, 10) : null,
      caseKeys: [],
      receiptIds: [],
      salesEligible: true,
    };
    const key = identityKey(identity);
    if (!item.caseKeys.includes(key)) item.caseKeys.push(key);
    const receiptId = text(row.receiptId);
    if (
      kind !== 'invoice' &&
      /^\d+$/.test(receiptId) &&
      !item.receiptIds?.includes(receiptId)
    )
      item.receiptIds?.push(receiptId);
    item.salesEligible &&=
      text(row.invoiceOk).trim() === 'DND' &&
      text(row.authorizationCode).trim() === '' &&
      Number(row.complete) === 1;
    docs.set(id, item);
  }
  return [...docs.values()].map((item) => ({
    ...item,
    caseKeys: item.caseKeys.sort(),
  }));
}
export function visibleDocuments(
  documents: LogoDocument[],
  allowedKeys: Set<string>,
  sales: boolean,
) {
  return documents.filter(
    (item) =>
      !sales ||
      (item.salesEligible &&
        item.caseKeys.length > 0 &&
        item.caseKeys.every((key) => allowedKeys.has(key))),
  );
}
