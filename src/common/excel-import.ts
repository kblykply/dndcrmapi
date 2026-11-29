import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

type ImportKind = 'lead' | 'customer';
type Contact = {
  row: number;
  fullName: string;
  phone?: string;
  email?: string;
  source?: string;
  notes?: string;
  companyName?: string;
  city?: string;
  country?: string;
  type?: 'POTENTIAL' | 'EXISTING';
};
type ImportIssue = {
  row: number;
  code: 'REQUIRED' | 'INVALID' | 'TOO_LONG' | 'DUPLICATE_FILE' | 'DUPLICATE_CRM';
  field?: keyof Contact;
};

const MAX_ROWS = 200;
const commonFields = { fullName: 180, phone: 45, email: 254, source: 150, notes: 1000 };
const customerFields = { ...commonFields, companyName: 180, city: 120, country: 120, type: 25 };
const importTypes = new Map<string, Contact['type']>([
  ['potential', 'POTENTIAL'], ['potansiyel', 'POTENTIAL'],
  ['existing', 'EXISTING'], ['mevcut', 'EXISTING'],
]);

export function importOptions(body: { mode?: unknown; rows?: unknown } | undefined) {
  if (body?.mode !== 'preview' && body?.mode !== 'import') {
    throw new BadRequestException('Select an Excel import mode');
  }
  if (!Array.isArray(body.rows) || body.rows.length < 1 || body.rows.length > MAX_ROWS) {
    throw new BadRequestException(`Provide between 1 and ${MAX_ROWS} spreadsheet rows`);
  }
  return { preview: body.mode === 'preview', input: body.rows };
}

export function importSelection(value: unknown) {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    throw new BadRequestException('Invalid import selection');
  }
  return value;
}

function phoneKey(phone: string | undefined) {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (phone?.startsWith('+')) return digits;
  if (digits.startsWith('00')) return digits.slice(2);
  if (/^0[0-9]{10}$/.test(digits)) return '90' + digits.slice(1);
  if (/^5[0-9]{9}$/.test(digits)) return '90' + digits;
  return digits;
}

function nameKey(name: string) {
  return name.replaceAll('İ', 'I').replaceAll('ı', 'i').toLowerCase().replace(/\s+/g, ' ');
}

function parseRows(input: unknown[], kind: ImportKind) {
  const fields = kind === 'customer' ? customerFields : commonFields;
  const issues: ImportIssue[] = [];
  const contacts: Contact[] = [];
  const seenRows = new Set<number>();
  for (const entry of input) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new BadRequestException('Invalid spreadsheet row');
    }
    const record = entry as Record<string, unknown>;
    const row = record.row;
    if (typeof row !== 'number' || !Number.isInteger(row) || row < 2 || row > 1048576 || seenRows.has(row)) {
      throw new BadRequestException('Invalid spreadsheet row number');
    }
    seenRows.add(row);
    const before = issues.length;
    const values: Partial<Record<keyof Contact, string>> = {};
    for (const [key, limit] of Object.entries(fields)) {
      const field = key as keyof Contact;
      const value = record[key];
      if (value == null || value === '') continue;
      if (typeof value !== 'string' || value.includes('\0')) {
        issues.push({ row, field, code: 'INVALID' });
        continue;
      }
      if (value.trim().length > limit) {
        issues.push({ row, field, code: 'TOO_LONG' });
        continue;
      }
      values[field] = value.trim() || undefined;
    }
    if (issues.length > before) continue;
    if (!values.fullName) issues.push({ row, field: 'fullName', code: 'REQUIRED' });
    if (kind === 'lead' && !values.phone) issues.push({ row, field: 'phone', code: 'REQUIRED' });
    if (values.phone && (!/^\+?[0-9().\s-]+$/.test(values.phone) || !/^\d{7,15}$/.test(phoneKey(values.phone)))) {
      issues.push({ row, field: 'phone', code: 'INVALID' });
    }
    if (values.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) {
      issues.push({ row, field: 'email', code: 'INVALID' });
    }
    const type = importTypes.get(nameKey(values.type ?? ''));
    if (values.type && !type) issues.push({ row, field: 'type', code: 'INVALID' });
    if (issues.length === before && values.fullName) contacts.push({ ...values, row, fullName: values.fullName, type });
  }
  return { contacts, issues };
}

export async function prepareExcelRows(tx: Prisma.TransactionClient, kind: ImportKind, input: unknown[]) {
  const { contacts, issues } = parseRows(input, kind);
  if (!contacts.length) return { contacts, issues };

  const prepared = contacts.map((contact) => ({
    row: contact.row,
    phone: phoneKey(contact.phone),
    email: contact.email?.toLowerCase() ?? '',
    name: nameKey(contact.fullName),
  }));
  const table = kind === 'customer' ? Prisma.sql`"Customer"` : Prisma.sql`"Lead"`;
  const existing = await tx.$queryRaw<{ row: number }[]>`
    WITH input AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(prepared)}::jsonb)
        AS item(row int, phone text, email text, name text)
    ), records AS (
      SELECT regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') AS digits,
        left(trim(coalesce(phone, '')), 1) = '+' AS international,
        lower(trim(coalesce(email, ''))) AS email,
        trim(regexp_replace(lower(translate("fullName", 'İı', 'Ii')), '[[:space:]]+', ' ', 'g')) AS name
      FROM ${table}
    )
    SELECT DISTINCT input.row FROM input JOIN records ON
      (input.phone <> '' AND input.phone = CASE
        WHEN records.international THEN records.digits
        WHEN records.digits LIKE '00%' THEN substring(records.digits from 3)
        WHEN records.digits ~ '^0[0-9]{10}$' THEN '90' || substring(records.digits from 2)
        WHEN records.digits ~ '^5[0-9]{9}$' THEN '90' || records.digits
        ELSE records.digits END)
      OR (input.email <> '' AND input.email = records.email)
      OR (input.name = records.name AND
          ((input.phone = '' AND input.email = '') OR (records.digits = '' AND records.email = '')))
  `;
  const present = new Set(existing.map((row) => row.row));
  const accepted: typeof prepared = [];
  const eligible = contacts.filter((contact, index) => {
    if (present.has(contact.row)) {
      issues.push({ row: contact.row, code: 'DUPLICATE_CRM' });
      return false;
    }
    const key = prepared[index];
    const duplicate = accepted.some((other) =>
      (key.phone && key.phone === other.phone) ||
      (key.email && key.email === other.email) ||
      (key.name === other.name && ((!key.phone && !key.email) || (!other.phone && !other.email))),
    );
    if (duplicate) {
      issues.push({ row: contact.row, code: 'DUPLICATE_FILE' });
      return false;
    }
    accepted.push(key);
    return true;
  });
  return { contacts: eligible, issues: issues.sort((a, b) => a.row - b.row) };
}

export async function lockExcelImport(tx: Prisma.TransactionClient, kind: ImportKind) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'excel-import:' + kind}))`;
}
