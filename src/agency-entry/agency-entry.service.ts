import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma, PrismaClient } from '@prisma/client';
import type {
  AgencyCustomersQuery,
  CreateAgencyCustomerDto,
} from './agency-entry.dto';

export type AgencyEntryActor = { id: string; role: string };
const accountFields = {
  role: true,
  isActive: true,
  entryAgencyId: true,
  entryAgency: {
    select: {
      id: true,
      name: true,
      assignedSales: { select: { id: true, role: true, isActive: true } },
      manager: { select: { id: true, role: true, isActive: true } },
    },
  },
} as const satisfies Prisma.UserSelect;
type Account = Prisma.UserGetPayload<{ select: typeof accountFields }>;
type BoundAccount = Account & {
  entryAgencyId: string;
  entryAgency: NonNullable<Account['entryAgency']>;
};
// Only customer input fields. Never include agency contacts, employees, internal notes,
// documents, unit ownership, presentations, financial records or activity history.
const customerFields = {
  id: true,
  fullName: true,
  companyName: true,
  phone: true,
  email: true,
  city: true,
  country: true,
  language: true,
  createdAt: true,
} as const;

@Injectable()
export class AgencyEntryService {
  private readonly db: PrismaClient;
  constructor(prisma: PrismaService) {
    this.db = prisma as unknown as PrismaClient;
  }

  private scoped<T>(
    actor: AgencyEntryActor,
    operation: (
      tx: Prisma.TransactionClient,
      account: BoundAccount,
    ) => Promise<T> | T,
  ): Promise<T> {
    if (actor.role !== 'AGENCY_ENTRY')
      throw new ForbiddenException('Agency entry account required.');
    return this.db.$transaction(async (tx) => {
      // Keep an administrator's role/agency reassignment from racing a customer creation.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${actor.id} FOR SHARE`;
      const account = await tx.user.findUnique({
        where: { id: actor.id },
        select: accountFields,
      });
      if (
        !account?.isActive ||
        account.role !== 'AGENCY_ENTRY' ||
        !account.entryAgencyId ||
        !account.entryAgency
      )
        throw new ForbiddenException(
          'An administrator must assign an agency to this account.',
        );
      return operation(tx, {
        ...account,
        entryAgencyId: account.entryAgencyId,
        entryAgency: account.entryAgency,
      });
    });
  }

  context(actor: AgencyEntryActor) {
    return this.scoped(actor, (_tx, account) => ({
      agency: { id: account.entryAgency.id, name: account.entryAgency.name },
    }));
  }

  list(actor: AgencyEntryActor, query: AgencyCustomersQuery) {
    return this.scoped(actor, async (tx, account) => {
      const where: Prisma.CustomerWhereInput = {
        createdById: actor.id,
        agencyId: account.entryAgencyId,
        ...(query.q
          ? {
              OR: [
                { fullName: { contains: query.q, mode: 'insensitive' } },
                { phone: { contains: query.q, mode: 'insensitive' } },
                { email: { contains: query.q, mode: 'insensitive' } },
              ],
            }
          : {}),
      };
      const total = await tx.customer.count({ where });
      const rows = await tx.customer.findMany({
        where,
        select: customerFields,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      });
      return { rows, total, page: query.page, pageSize: query.pageSize };
    });
  }

  detail(actor: AgencyEntryActor, id: string) {
    return this.scoped(actor, async (tx, account) => {
      const row = await tx.customer.findFirst({
        where: { id, createdById: actor.id, agencyId: account.entryAgencyId },
        select: customerFields,
      });
      if (!row) throw new NotFoundException('Customer not found.');
      return row;
    });
  }

  create(actor: AgencyEntryActor, dto: CreateAgencyCustomerDto) {
    return this.scoped(actor, (tx, account) => {
      if (!dto.fullName?.trim())
        throw new BadRequestException('Customer name required.');
      if (!dto.phone && !dto.email)
        throw new BadRequestException(
          'A phone number or email address is required.',
        );
      const owner = [
        account.entryAgency.assignedSales,
        account.entryAgency.manager,
      ].find(
        (user) =>
          user?.isActive && ['ADMIN', 'MANAGER', 'SALES'].includes(user.role),
      );
      return tx.customer.create({
        data: {
          fullName: dto.fullName.trim(),
          companyName: dto.companyName || null,
          phone: dto.phone || null,
          email: dto.email?.toLowerCase() || null,
          city: dto.city || null,
          country: dto.country || null,
          language: dto.language || null,
          type: 'POTENTIAL',
          source: 'Agency entry',
          agencyId: account.entryAgencyId,
          createdById: actor.id,
          ownerId: owner?.id ?? null,
        },
        select: customerFields,
      });
    });
  }
}
