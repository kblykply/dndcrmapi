import {
  identityKey,
  normalizeDocuments,
  visibleDocuments,
  validatePdf,
  filePath,
} from './core';
import { paymentTrackingCaseKey } from '../payment-tracking/payment-tracking-source.service';
const identity = { customerCode: 'C-1', unitCode: 'A-1', currency: 'GBP' };
const row = {
  docId: 1,
  fileId: 2,
  fileName: 'invoice.pdf',
  fileSize: 15,
  relativePath: '2026\\11\\20261117\\12\\2.pdf',
  kind: 'invoice',
  number: 'INV-1',
  date: '2026-11-17',
  ...identity,
  invoiceOk: 'DND',
  authorizationCode: '',
  complete: 1,
};
describe('Logo document boundaries', () => {
  it('uses the existing exact financial identity', () =>
    expect(identityKey(identity)).toBe(paymentTrackingCaseKey(identity)));
  it('deduplicates a PDF and retains every related case', () => {
    const docs = normalizeDocuments([row, row, { ...row, unitCode: 'B-1' }]);
    expect(docs).toHaveLength(1);
    expect(docs[0].caseKeys).toHaveLength(2);
    expect(
      visibleDocuments(docs, new Set([identityKey(identity)]), true),
    ).toHaveLength(0);
    expect(
      visibleDocuments(docs, new Set(docs[0].caseKeys), true),
    ).toHaveLength(1);
  });
  it('collects exact Logo movement links without granting sales access to an unverified PDF', () => {
    const receipt = {
      ...row,
      kind: 'account_receipt',
      number: 'F1',
      complete: 0,
    };
    const docs = normalizeDocuments([
      { ...receipt, receiptId: '501' },
      { ...receipt, receiptId: '501' },
      { ...receipt, receiptId: '502' },
    ]);
    expect(docs[0].receiptIds).toEqual(['501', '502']);
    expect(
      visibleDocuments(docs, new Set([identityKey(identity)]), false),
    ).toEqual(docs);
    expect(
      visibleDocuments(docs, new Set([identityKey(identity)]), true),
    ).toEqual([]);
  });
  it.each([
    { complete: 0 },
    { invoiceOk: 'OTHER' },
    { authorizationCode: 'PRIVATE' },
  ])('fails closed for a restricted shared document %j', (extra) =>
    expect(
      visibleDocuments(
        normalizeDocuments([{ ...row, ...extra }]),
        new Set([identityKey(identity)]),
        true,
      ),
    ).toEqual([]),
  );
  it('versions changed Kets files rather than reusing the cached PDF', () =>
    expect(normalizeDocuments([row])[0].id).not.toBe(
      normalizeDocuments([{ ...row, fileId: 3 }])[0].id,
    ));
  it.each([
    '../private.pdf',
    '2026/../secret.pdf',
    'C:\\private.pdf',
    '\\\\host\\secret.pdf',
    '2026/11/20261117/12/../../2.pdf',
  ])('rejects paths outside the declared archive: %s', (input) =>
    expect(() => filePath('/archive', input)).toThrow(),
  );
  it('rejects non-PDF, wrong-size and oversized contents', () => {
    expect(() => validatePdf(Buffer.from('<html>bad</html>'), 16)).toThrow();
    expect(() => validatePdf(Buffer.from('%PDF-1.4\n'), 1)).toThrow();
  });
  it('hashes an exact PDF for content verification', () =>
    expect(validatePdf(Buffer.from('%PDF-1.4\n'), 9)).toMatch(
      /^[a-f0-9]{64}$/,
    ));
  it('bounds results before grouping', () =>
    expect(() => normalizeDocuments(Array(10001).fill(row))).toThrow(
      'DOCUMENT_CATALOGUE_TOO_LARGE',
    ));
});
