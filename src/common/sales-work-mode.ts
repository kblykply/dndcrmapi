import type { Prisma } from '@prisma/client';

type AccountRole<T = string> = { role: T; salesModeEnabled?: boolean };

export function hasSalesWorkMode(account: AccountRole) {
  return account.role === 'CALLCENTER' && account.salesModeEnabled === true;
}

export function isSalesRepresentative(account: AccountRole) {
  return account.role === 'SALES' || hasSalesWorkMode(account);
}

export function workRole<T extends string>(
  account: AccountRole<T>,
  mode: unknown,
): T | 'SALES' {
  return mode === 'SALES' && hasSalesWorkMode(account) ? 'SALES' : account.role;
}

export const salesRepresentativeWhere: Prisma.UserWhereInput = {
  OR: [{ role: 'SALES' }, { role: 'CALLCENTER', salesModeEnabled: true }],
};
