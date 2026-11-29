// Pure helpers for entering many leads at once (for example people an agency presented to).

export const BULK_LEAD_MAX_ROWS = 500;

export type BulkLeadInputRow = {
  fullName?: unknown;
  phone?: unknown;
  email?: unknown;
  notes?: unknown;
};

export type BulkLeadRowStatus =
  | 'READY'
  | 'CREATED'
  | 'INVALID'
  | 'DUPLICATE_IN_BATCH'
  | 'EXISTING';

export type BulkLeadInvalidReason =
  | 'FULL_NAME_REQUIRED'
  | 'PHONE_REQUIRED'
  | 'PHONE_INVALID'
  | 'EMAIL_INVALID'
  | 'TOO_LONG';

export type BulkLeadRow = {
  index: number;
  fullName: string;
  phone: string;
  email: string | null;
  notes: string | null;
  phoneKey: string;
  status: BulkLeadRowStatus;
  reason?: BulkLeadInvalidReason;
  duplicateOf?: number;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Spreadsheet cells arrive as strings or numbers (a phone column is often numeric).
function scalar(value: unknown) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function text(value: unknown) {
  return scalar(value).replace(/\s+/g, ' ').trim();
}

function multiline(value: unknown) {
  return scalar(value).trim();
}

/**
 * Comparable phone key. The last 10 digits ignore country / trunk prefixes
 * (+90 533…, 0533…, 533… and +44 7…, 07… match), which is how the same person
 * is usually written by different sources.
 */
export function leadPhoneKey(phone: unknown) {
  const digits = scalar(phone).replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function normalizeBulkLeadRows(input: unknown): BulkLeadRow[] {
  const list = Array.isArray(input) ? input : [];
  const seen = new Map<string, number>();

  return list.map((raw: BulkLeadInputRow, index) => {
    const source = raw && typeof raw === 'object' ? raw : {};
    const fullName = text(source.fullName);
    const phone = text(source.phone);
    const email = text(source.email).toLowerCase() || null;
    const notes = multiline(source.notes) || null;
    const digits = phone.replace(/\D/g, '');
    const phoneKey = leadPhoneKey(phone);

    const row: BulkLeadRow = {
      index,
      fullName,
      phone,
      email,
      notes,
      phoneKey,
      status: 'READY',
    };

    let reason: BulkLeadInvalidReason | undefined;
    if (!fullName) reason = 'FULL_NAME_REQUIRED';
    else if (!phone) reason = 'PHONE_REQUIRED';
    else if (digits.length < 7 || digits.length > 15) reason = 'PHONE_INVALID';
    else if (email && !EMAIL_RE.test(email)) reason = 'EMAIL_INVALID';
    else if (
      fullName.length > 160 ||
      phone.length > 50 ||
      (email?.length ?? 0) > 254 ||
      (notes?.length ?? 0) > 2000
    )
      reason = 'TOO_LONG';

    if (reason) return { ...row, status: 'INVALID', reason };

    const first = seen.get(phoneKey);
    if (first !== undefined) {
      return { ...row, status: 'DUPLICATE_IN_BATCH', duplicateOf: first };
    }
    seen.set(phoneKey, index);
    return row;
  });
}
