import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '@prisma/client';
import { isSalesRepresentative } from '../common/sales-work-mode';
import { importOptions, importSelection, lockExcelImport, prepareExcelRows } from '../common/excel-import';
import { NotificationsService } from '../notifications/notifications.service';
import {
  PROJECT_TYPES,
  projectLabel as getProjectLabel,
  type ProjectType,
} from '../common/projects';
import type { Role } from '../common/types';
import {
  extractOldNationalityCode,
  resolveCustomerNationality,
} from './nationality-data';

type ReqUser = {
  id: string;
  role: Role;
  email: string;
};

type UserSnapshot = {
  name: string;
  email: string;
  role: string;
};

type Gender = 'MALE' | 'FEMALE' | 'OTHER';

type CustomerDocumentType = 'ID' | 'PASSPORT' | 'OTHER';

type ListCustomersQuery = {
  q?: string;
  ownerId?: string;
  agencyId?: string;
};

@Injectable()
export class CustomersService {
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
  ) {}

  private isAdmin(user: ReqUser) {
    return user.role === 'ADMIN';
  }

  private isManager(user: ReqUser) {
    return user.role === 'MANAGER';
  }

  private isSales(user: ReqUser) {
    return user.role === 'SALES';
  }

  private isAftersales(user: ReqUser) {
    return user.role === 'AFTERSALES';
  }

  private isCrmUser(user: ReqUser) {
    return ['ADMIN', 'MANAGER', 'SALES', 'AFTERSALES'].includes(user.role);
  }

  private canSeeAllCustomers(user: ReqUser) {
    return this.isAdmin(user) || this.isAftersales(user) || this.isManager(user);
  }

  private cleanStr(v?: string | null) {
    const x = (v ?? '').trim();
    return x || null;
  }

  private customerLink(customerId: string) {
    return `/customers/${customerId}`;
  }

  private async notifyCustomerUsers(
    actor: ReqUser,
    userIds: Array<string | null | undefined>,
    input: {
      type:
        | 'CUSTOMER_UPDATED'
        | 'PRESENTATION_CREATED'
        | 'PRESENTATION_NOTE_ADDED';
      title: string;
      message: string;
      customerId: string;
      entityType?: string;
      entityId?: string;
      metaJson?: any;
    },
  ) {
    const recipients = Array.from(
      new Set(
        userIds.filter((id): id is string => Boolean(id && id !== actor.id)),
      ),
    );

    if (recipients.length === 0) return;

    await this.notifications.createManyForUsers(recipients, {
      type: input.type,
      title: input.title,
      message: input.message,
      entityType: input.entityType || 'Customer',
      entityId: input.entityId || input.customerId,
      link: this.customerLink(input.customerId),
      metaJson: {
        actorId: actor.id,
        customerId: input.customerId,
        ...(input.metaJson || {}),
      },
    });
  }

  private parseDateOrNull(v?: string | null) {
    if (!v) return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime()))
      throw new BadRequestException('Invalid date');
    return d;
  }

  private normalizeGender(v?: string | null): Gender | null {
    if (!v) return null;
    const value = String(v).trim().toUpperCase();

    if (value !== 'MALE' && value !== 'FEMALE' && value !== 'OTHER') {
      throw new BadRequestException('Invalid gender');
    }

    return value as Gender;
  }

  private normalizeProject(v?: string | null): ProjectType | null {
    if (!v) return null;
    const value = String(v).trim().toUpperCase();

    if (!PROJECT_TYPES.includes(value as ProjectType)) {
      throw new BadRequestException('Invalid project');
    }

    return value as ProjectType;
  }

  private normalizeDocumentType(v?: string | null): CustomerDocumentType {
    if (!v) return 'OTHER';
    const value = String(v).trim().toUpperCase();

    if (value !== 'ID' && value !== 'PASSPORT' && value !== 'OTHER') {
      throw new BadRequestException('Invalid document type');
    }

    return value as CustomerDocumentType;
  }

  private normalizeCustomerLocationFields(row: {
    country?: string | null;
    nationality?: string | null;
    oldCustomerCode?: string | null;
    oldCariCodes?: string | null;
  }) {
    const info = resolveCustomerNationality(row);

    return {
      country: info?.country || this.cleanStr(row.country),
      nationality: info?.nationality || this.cleanStr(row.nationality),
    };
  }

  private reportPercent(count: number, total: number) {
    return total > 0 ? Number(((count / total) * 100).toFixed(1)) : 0;
  }

  private normalizeReportValue(value?: string | null) {
    return String(value || '')
      .trim()
      .replace(/\s+/g, ' ');
  }

  private incrementBucket(map: Map<string, number>, value?: string | null) {
    const key = this.normalizeReportValue(value);
    if (!key) return;
    map.set(key, (map.get(key) || 0) + 1);
  }

  private bucketRows(map: Map<string, number>, total: number, limit?: number) {
    const rows = [...map.entries()]
      .map(([label, count]) => ({
        label,
        count,
        percent: this.reportPercent(count, total),
      }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

    return limit ? rows.slice(0, limit) : rows;
  }

  private calculateAge(birthday?: Date | string | null) {
    if (!birthday) return null;
    const date = new Date(birthday);
    if (Number.isNaN(date.getTime())) return null;

    const now = new Date();
    let age = now.getFullYear() - date.getFullYear();
    const monthDelta = now.getMonth() - date.getMonth();

    if (
      monthDelta < 0 ||
      (monthDelta === 0 && now.getDate() < date.getDate())
    ) {
      age -= 1;
    }

    return age >= 0 && age <= 120 ? age : null;
  }

  private ageGroup(age: number | null) {
    if (age === null) return '';
    if (age < 25) return 'Under 25';
    if (age < 35) return '25-34';
    if (age < 45) return '35-44';
    if (age < 55) return '45-54';
    if (age < 65) return '55-64';
    return '65+';
  }

  private projectLabel(project?: string | null) {
    return getProjectLabel(project);
  }

  private normalizeUnitSelections(input: any): Array<{
    project: ProjectType;
    unitNumber: string;
  }> {
    if (!Array.isArray(input)) return [];

    const normalized = input
      .map((row) => ({
        project: this.normalizeProject(row?.project),
        unitNumber: this.cleanStr(row?.unitNumber),
      }))
      .filter((row) => row.project && row.unitNumber) as Array<{
      project: ProjectType;
      unitNumber: string;
    }>;

    const seen = new Set<string>();
    const deduped: Array<{ project: ProjectType; unitNumber: string }> = [];

    for (const row of normalized) {
      const key = `${row.project}__${row.unitNumber.toUpperCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(row);
    }

    return deduped;
  }

  private async validateAssignableOwner(id?: string | null, users: Prisma.TransactionClient['user'] = this.prisma.user) {
    if (!id) return null;

    const owner = await users.findUnique({
      where: { id },
      select: { id: true, role: true, salesModeEnabled: true, isActive: true },
    });

    if (
      !owner ||
      !owner.isActive ||
      (!isSalesRepresentative(owner) && !['MANAGER', 'ADMIN'].includes(owner.role))
    ) {
      throw new BadRequestException(
        'Selected owner must be an active SALES, MANAGER or ADMIN user',
      );
    }

    return owner;
  }

  private async getUserSnapshots(
    ids: Array<string | null | undefined>,
  ): Promise<Map<string, UserSnapshot>> {
    const uniqueIds = Array.from(
      new Set(ids.filter((id): id is string => Boolean(id))),
    );
    if (uniqueIds.length === 0) return new Map<string, UserSnapshot>();

    const users = await this.prisma.user.findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true, name: true, email: true, role: true },
    });

    return new Map(
      users.map((user) => [
        user.id,
        { name: user.name, email: user.email, role: user.role },
      ]),
    );
  }

  private resolveOwnerId(user: ReqUser, value?: string | null) {
    if (this.isSales(user)) return user.id;
    if (this.isManager(user) && !value) return user.id;
    return this.cleanStr(value);
  }

  private ownsCustomer(
    user: ReqUser,
    customer: {
      ownerId?: string | null;
      presentations?: Array<{ assignedSalesId?: string | null }>;
    },
  ) {
    return (
      customer.ownerId === user.id ||
      (customer.presentations || []).some((p) => p.assignedSalesId === user.id)
    );
  }

  private isCustomerOwner(
    user: ReqUser,
    customer: { ownerId?: string | null },
  ) {
    return customer.ownerId === user.id;
  }

  private canSeeCustomer(
    user: ReqUser,
    customer: {
      ownerId?: string | null;
      presentations?: Array<{ assignedSalesId?: string | null }>;
    },
  ) {
    if (this.canSeeAllCustomers(user)) return true;
    if (this.isSales(user)) return this.isCustomerOwner(user, customer);
    return false;
  }

  private canEditCustomer(
    user: ReqUser,
    customer: {
      ownerId?: string | null;
      presentations?: Array<{ assignedSalesId?: string | null }>;
    },
  ) {
    // Sales managers manage all customers, regardless of assignment.
    if (this.isManager(user)) return true;
    return this.canSeeCustomer(user, customer);
  }

  private maskCustomerForLimitedUser(
    customer: any,
    canSeeContact: boolean,
    user: ReqUser,
  ) {
    const agency =
      this.isSales(user) &&
      customer.agency &&
      customer.agency.assignedSalesId !== user.id
        ? {
            ...customer.agency,
            contactName: null,
            phone: null,
            email: null,
            address: null,
            website: null,
            source: null,
            notesSummary: null,
          }
        : customer.agency;

    if (canSeeContact) {
      return {
        ...customer,
        agency,
        canSeeContactDetails: true,
        canEdit: true,
      };
    }

    return {
      ...customer,
      agency,
      phone: null,
      email: null,
      city: null,
      country: null,
      address: null,
      notesSummary: null,
      birthday: null,
      nationality: null,
      identityNumber: null,
      oldCustomerCode: null,
      oldCariCodes: null,
      language: null,
      job: null,
      idDocumentUrl: null,
      idDocumentName: null,
      documents: [],
      canSeeContactDetails: false,
      canEdit: false,
    };
  }

  private withAccessFlags(customer: any, canEdit = true) {
    return {
      ...customer,
      canSeeContactDetails: true,
      canEdit,
    };
  }

  private async getCustomerOrThrow(id: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id },
      include: {
        agency: true,
        owner: {
          select: { id: true, name: true, email: true, role: true },
        },
        presentations: {
          select: { assignedSalesId: true },
        },
        unitSelections: {
          orderBy: [{ project: 'asc' }, { unitNumber: 'asc' }],
        },
        documents: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!customer) throw new NotFoundException('Customer not found');
    return customer;
  }

  async listCustomers(user: ReqUser, query: ListCustomersQuery = {}) {
    if (!this.isCrmUser(user)) {
      throw new ForbiddenException('No access');
    }

    const where: any = {};
    const q = this.cleanStr(query.q);
    const ownerId = this.cleanStr(query.ownerId);
    const agencyId = this.cleanStr(query.agencyId);

    if (agencyId) {
      where.agencyId = agencyId;
    }

    if (this.canSeeAllCustomers(user) || this.isSales(user)) {
      if (ownerId) where.ownerId = ownerId;
    } else {
      where.OR = [
        { ownerId: user.id },
        { presentations: { some: { assignedSalesId: user.id } } },
      ];
    }

    if (q) {
      where.AND = where.AND || [];
      const publicSearch = [
        { fullName: { contains: q, mode: 'insensitive' } },
        { companyName: { contains: q, mode: 'insensitive' } },
      ];
      const privateSearch = [
        { phone: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
        { identityNumber: { contains: q, mode: 'insensitive' } },
        { oldCustomerCode: { contains: q, mode: 'insensitive' } },
        { oldCariCodes: { contains: q, mode: 'insensitive' } },
        { city: { contains: q, mode: 'insensitive' } },
        { country: { contains: q, mode: 'insensitive' } },
        { nationality: { contains: q, mode: 'insensitive' } },
      ];

      where.AND.push({
        OR: this.isSales(user)
          ? [
              ...publicSearch,
              {
                AND: [{ ownerId: user.id }, { OR: privateSearch }],
              },
            ]
          : [...publicSearch, ...privateSearch],
      });
    }

    const customers = await this.prisma.customer.findMany({
      where,
      include: {
        agency: true,
        owner: {
          select: { id: true, name: true, email: true, role: true },
        },
        presentations: {
          select: { assignedSalesId: true },
        },
        unitSelections: {
          orderBy: [{ project: 'asc' }, { unitNumber: 'asc' }],
        },
        documents: {
          orderBy: { createdAt: 'desc' },
        },
        _count: {
          select: {
            presentations: true,
            documents: true,
            unitSelections: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (this.isAdmin(user)) {
      return customers.map((customer) => this.withAccessFlags(customer, true));
    }

    if (this.isAftersales(user)) {
      return customers.map((customer) => this.withAccessFlags(customer, true));
    }

    if (this.isManager(user)) {
      return customers.map((customer) =>
        this.withAccessFlags(customer, this.canEditCustomer(user, customer)),
      );
    }

    return customers.map((customer) =>
      this.maskCustomerForLimitedUser(
        customer,
        this.isSales(user)
          ? this.isCustomerOwner(user, customer)
          : this.ownsCustomer(user, customer),
        user,
      ),
    );
  }

  async getMyWorkspace(user: ReqUser, query: { scope?: string } = {}) {
    if (
      !this.isAdmin(user) &&
      !this.isManager(user) &&
      !this.isSales(user) &&
      !this.isAftersales(user)
    ) {
      throw new ForbiddenException('No access');
    }

    const useAllScope =
      query.scope === 'all' &&
      (this.isAdmin(user) || this.isManager(user) || this.isAftersales(user));

    const customerWhere = useAllScope
      ? {}
      : {
          OR: [
            { ownerId: user.id },
            { presentations: { some: { assignedSalesId: user.id } } },
          ],
        };

    const presentationWhere = useAllScope
      ? {}
      : {
          OR: [
            { assignedSalesId: user.id },
            { createdById: user.id },
            { customer: { ownerId: user.id } },
          ],
        };

    const [customers, presentations] = await Promise.all([
      this.prisma.customer.findMany({
        where: customerWhere,
        include: {
          agency: true,
          owner: {
            select: { id: true, name: true, email: true, role: true },
          },
          presentations: {
            select: { assignedSalesId: true },
          },
          unitSelections: {
            orderBy: [{ project: 'asc' }, { unitNumber: 'asc' }],
          },
          documents: {
            orderBy: { createdAt: 'desc' },
          },
          _count: {
            select: {
              presentations: true,
              documents: true,
              unitSelections: true,
            },
          },
        },
        orderBy: { updatedAt: 'desc' },
        take: 500,
      }),
      this.prisma.presentation.findMany({
        where: presentationWhere,
        include: {
          customer: {
            select: {
              id: true,
              fullName: true,
              companyName: true,
              ownerId: true,
              owner: {
                select: { id: true, name: true, email: true, role: true },
              },
            },
          },
          assignedSales: {
            select: { id: true, name: true, email: true, role: true },
          },
          createdBy: {
            select: { id: true, name: true, email: true, role: true },
          },
        },
        orderBy: { presentationAt: 'desc' },
        take: 200,
      }),
    ]);

    const now = new Date();
    const visibleCustomers = customers.map((customer) =>
      this.isSales(user)
        ? this.maskCustomerForLimitedUser(
            customer,
            this.isCustomerOwner(user, customer),
            user,
          )
        : this.withAccessFlags(customer, this.canEditCustomer(user, customer)),
    );

    return {
      stats: {
        scope: useAllScope ? 'ALL' : 'MINE',
        customers: visibleCustomers.length,
        potentialCustomers: visibleCustomers.filter(
          (c) => c.type === 'POTENTIAL',
        ).length,
        existingCustomers: visibleCustomers.filter((c) => c.type === 'EXISTING')
          .length,
        presentations: presentations.length,
        upcomingPresentations: presentations.filter(
          (p) => p.presentationAt >= now && p.status !== 'CANCELLED',
        ).length,
        completedPresentations: presentations.filter(
          (p) => p.status === 'COMPLETED',
        ).length,
      },
      customers: visibleCustomers,
      presentations,
    };
  }

  async importExcel(
    user: ReqUser,
    body: { mode?: unknown; rows?: unknown; agencyId?: unknown; ownerId?: unknown },
  ) {
    if (!this.isCrmUser(user)) throw new ForbiddenException('No access to create customer');
    const { preview, input } = importOptions(body);
    const agencyId = importSelection(body.agencyId);
    const ownerId = this.resolveOwnerId(user, importSelection(body.ownerId));

    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (!preview) await lockExcelImport(tx, 'customer');
      if (agencyId) {
        const agency = await tx.agency.findUnique({
          where: { id: agencyId },
          select: { assignedSalesId: true },
        });
        if (!agency) throw new BadRequestException('Selected agency not found');
        if (this.isSales(user) && agency.assignedSalesId !== user.id) {
          throw new ForbiddenException('Select one of your assigned agencies');
        }
      }
      await this.validateAssignableOwner(ownerId, tx.user);
      const { contacts, issues } = await prepareExcelRows(tx, 'customer', input);
      const result = { total: input.length, ready: contacts.length, created: 0, issues };
      if (preview || !contacts.length) return result;

      const created = await tx.customer.createMany({
        data: contacts.map((contact) => ({
          ...this.normalizeCustomerLocationFields({ country: contact.country }),
          fullName: contact.fullName,
          companyName: contact.companyName,
          phone: contact.phone,
          email: contact.email,
          city: contact.city,
          source: contact.source,
          notesSummary: contact.notes,
          type: contact.type ?? 'POTENTIAL',
          agencyId,
          ownerId,
          createdById: user.id,
        })),
      });
      if (ownerId && ownerId !== user.id) {
        await tx.notification.create({
          data: {
            userId: ownerId,
            type: 'CUSTOMER_UPDATED',
            title: 'Customers assigned to you',
            message: `${created.count} customers were assigned to you from an Excel import.`,
            entityType: 'Customer',
            link: '/profile',
            metaJson: { actorId: user.id, action: 'excel_import', count: created.count },
          },
        });
      }
      return { ...result, created: created.count };
    });
  }

  async createCustomer(user: ReqUser, dto: any) {
    if (!this.isCrmUser(user)) {
      throw new ForbiddenException('No access to create customer');
    }

    const fullName = this.cleanStr(dto.fullName);
    if (!fullName) throw new BadRequestException('Customer name required');

    const agencyId = this.cleanStr(dto.agencyId);

    if (agencyId) {
      const agency = await this.prisma.agency.findUnique({
        where: { id: agencyId },
        select: { id: true },
      });

      if (!agency) throw new BadRequestException('Selected agency not found');
    }

    const ownerId = this.resolveOwnerId(user, dto.ownerId);
    await this.validateAssignableOwner(ownerId);

    const birthday = this.parseDateOrNull(dto.birthday);
    const gender = this.normalizeGender(dto.gender);
    const project = this.normalizeProject(dto.project);
    const unitSelections = this.normalizeUnitSelections(dto.unitSelections);
    const location = this.normalizeCustomerLocationFields({
      country: dto.country,
      nationality: dto.nationality,
      oldCustomerCode: dto.oldCustomerCode,
      oldCariCodes: dto.oldCariCodes,
    });

    const customer = await this.prisma.customer.create({
      data: {
        fullName,
        companyName: this.cleanStr(dto.companyName),
        phone: this.cleanStr(dto.phone),
        email: this.cleanStr(dto.email),
        city: this.cleanStr(dto.city),
        country: location.country,
        address: this.cleanStr(dto.address),
        source: this.cleanStr(dto.source),
        notesSummary: this.cleanStr(dto.notesSummary),
        type: dto.type || 'POTENTIAL',
        agencyId,
        ownerId,
        createdById: user.id,

        language: this.cleanStr(dto.language),
        nationality: location.nationality,
        identityNumber: this.cleanStr(dto.identityNumber),
        oldCustomerCode: this.cleanStr(dto.oldCustomerCode),
        oldCariCodes: this.cleanStr(dto.oldCariCodes),
        gender,
        birthday,
        job: this.cleanStr(dto.job),
        project,
        idDocumentUrl: this.cleanStr(dto.idDocumentUrl),
        idDocumentName: this.cleanStr(dto.idDocumentName),

        unitSelections:
          unitSelections.length > 0
            ? {
                create: unitSelections.map((row) => ({
                  project: row.project,
                  unitNumber: row.unitNumber,
                })),
              }
            : undefined,
      },
      include: {
        agency: true,
        owner: {
          select: { id: true, name: true, email: true, role: true },
        },
        ownerHistory: {
          orderBy: { createdAt: 'desc' },
          take: 25,
          include: {
            previousOwner: {
              select: { id: true, name: true, email: true, role: true },
            },
            newOwner: {
              select: { id: true, name: true, email: true, role: true },
            },
            changedBy: {
              select: { id: true, name: true, email: true, role: true },
            },
          },
        },
        unitSelections: {
          orderBy: [{ project: 'asc' }, { unitNumber: 'asc' }],
        },
        documents: {
          orderBy: { createdAt: 'desc' },
        },
        _count: {
          select: {
            presentations: true,
            documents: true,
            unitSelections: true,
          },
        },
      },
    });

    await this.notifyCustomerUsers(user, [customer.ownerId], {
      type: 'CUSTOMER_UPDATED',
      title: 'Customer assigned to you',
      message: `${customer.fullName} is now assigned to you.`,
      customerId: customer.id,
      metaJson: {
        action: 'created',
      },
    });

    return customer;
  }

  async updateCustomer(user: ReqUser, customerId: string, dto: any) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        presentations: {
          select: { assignedSalesId: true },
        },
      },
    });

    if (!customer) throw new NotFoundException('Customer not found');

    if (!this.canEditCustomer(user, customer)) {
      throw new ForbiddenException('No access to update customer');
    }

    const data: any = {};

    if (dto.fullName !== undefined) {
      const fullName = this.cleanStr(dto.fullName);
      if (!fullName) throw new BadRequestException('Customer name required');
      data.fullName = fullName;
    }

    if (dto.companyName !== undefined)
      data.companyName = this.cleanStr(dto.companyName);
    if (dto.phone !== undefined) data.phone = this.cleanStr(dto.phone);
    if (dto.email !== undefined) data.email = this.cleanStr(dto.email);
    if (dto.city !== undefined) data.city = this.cleanStr(dto.city);
    if (dto.country !== undefined) data.country = this.cleanStr(dto.country);
    if (dto.address !== undefined) data.address = this.cleanStr(dto.address);
    if (dto.source !== undefined) data.source = this.cleanStr(dto.source);
    if (dto.notesSummary !== undefined)
      data.notesSummary = this.cleanStr(dto.notesSummary);
    if (dto.type !== undefined) data.type = dto.type;

    if (dto.language !== undefined) data.language = this.cleanStr(dto.language);
    if (dto.nationality !== undefined)
      data.nationality = this.cleanStr(dto.nationality);
    if (dto.identityNumber !== undefined)
      data.identityNumber = this.cleanStr(dto.identityNumber);
    if (dto.oldCustomerCode !== undefined)
      data.oldCustomerCode = this.cleanStr(dto.oldCustomerCode);
    if (dto.oldCariCodes !== undefined)
      data.oldCariCodes = this.cleanStr(dto.oldCariCodes);
    if (dto.gender !== undefined)
      data.gender = this.normalizeGender(dto.gender);
    if (dto.birthday !== undefined)
      data.birthday = this.parseDateOrNull(dto.birthday);
    if (dto.job !== undefined) data.job = this.cleanStr(dto.job);
    if (dto.project !== undefined)
      data.project = this.normalizeProject(dto.project);
    if (dto.idDocumentUrl !== undefined)
      data.idDocumentUrl = this.cleanStr(dto.idDocumentUrl);
    if (dto.idDocumentName !== undefined)
      data.idDocumentName = this.cleanStr(dto.idDocumentName);

    if (
      dto.country !== undefined ||
      dto.nationality !== undefined ||
      dto.oldCustomerCode !== undefined ||
      dto.oldCariCodes !== undefined
    ) {
      const location = this.normalizeCustomerLocationFields({
        country: dto.country !== undefined ? dto.country : customer.country,
        nationality:
          dto.nationality !== undefined
            ? dto.nationality
            : customer.nationality,
        oldCustomerCode:
          dto.oldCustomerCode !== undefined
            ? dto.oldCustomerCode
            : customer.oldCustomerCode,
        oldCariCodes:
          dto.oldCariCodes !== undefined
            ? dto.oldCariCodes
            : customer.oldCariCodes,
      });

      data.country = location.country;
      data.nationality = location.nationality;
    }

    if (dto.agencyId !== undefined) {
      const agencyId = this.cleanStr(dto.agencyId);

      if (agencyId) {
        const agency = await this.prisma.agency.findUnique({
          where: { id: agencyId },
          select: { id: true },
        });

        if (!agency) throw new BadRequestException('Selected agency not found');
      }

      data.agencyId = agencyId;
    }

    if (dto.ownerId !== undefined) {
      if (
        !this.isAdmin(user) &&
        !this.isManager(user) &&
        !this.isAftersales(user) &&
        !this.isCustomerOwner(user, customer)
      ) {
        throw new ForbiddenException(
          'Only owner, manager, aftersales or admin can change owner',
        );
      }

      const ownerId = this.cleanStr(dto.ownerId);
      await this.validateAssignableOwner(ownerId);
      data.ownerId = ownerId;
    }

    const nextUnitSelections =
      dto.unitSelections !== undefined
        ? this.normalizeUnitSelections(dto.unitSelections)
        : null;
    const shouldCreateOwnerHistory =
      Object.prototype.hasOwnProperty.call(data, 'ownerId') &&
      customer.ownerId !== data.ownerId;
    const ownerSnapshots = shouldCreateOwnerHistory
      ? await this.getUserSnapshots([customer.ownerId, data.ownerId, user.id])
      : new Map<string, UserSnapshot>();
    const previousOwnerSnapshot = customer.ownerId
      ? ownerSnapshots.get(customer.ownerId)
      : null;
    const newOwnerSnapshot = data.ownerId
      ? ownerSnapshots.get(data.ownerId)
      : null;
    const changedBySnapshot = ownerSnapshots.get(user.id);

    await this.prisma.$transaction(async (tx) => {
      await tx.customer.update({
        where: { id: customerId },
        data,
      });

      if (shouldCreateOwnerHistory) {
        await tx.customerOwnerHistory.create({
          data: {
            customerId,
            previousOwnerId: customer.ownerId,
            newOwnerId: data.ownerId,
            changedById: user.id,
            previousOwnerName: previousOwnerSnapshot?.name ?? null,
            previousOwnerEmail: previousOwnerSnapshot?.email ?? null,
            previousOwnerRole: previousOwnerSnapshot?.role ?? null,
            newOwnerName: newOwnerSnapshot?.name ?? null,
            newOwnerEmail: newOwnerSnapshot?.email ?? null,
            newOwnerRole: newOwnerSnapshot?.role ?? null,
            changedByName: changedBySnapshot?.name ?? null,
            changedByEmail: changedBySnapshot?.email ?? null,
            changedByRole: changedBySnapshot?.role ?? null,
          },
        });
      }

      if (nextUnitSelections !== null) {
        const existingUnits = await tx.customerUnitSelection.findMany({
          where: { customerId },
          select: { id: true, project: true, unitNumber: true },
        });

        const unitKey = (row: { project: string; unitNumber: string }) =>
          `${row.project}__${row.unitNumber.trim().toUpperCase()}`;
        const nextKeys = new Set(nextUnitSelections.map(unitKey));
        const existingByKey = new Map<
          string,
          { id: string; project: ProjectType; unitNumber: string }
        >(existingUnits.map((row) => [unitKey(row), row]));
        const staleIds = existingUnits
          .filter((row) => !nextKeys.has(unitKey(row)))
          .map((row) => row.id);

        if (staleIds.length > 0) {
          await tx.customerUnitSelection.deleteMany({
            where: { id: { in: staleIds } },
          });
        }

        for (const row of nextUnitSelections) {
          const existing = existingByKey.get(unitKey(row));

          if (existing && existing.unitNumber !== row.unitNumber) {
            await tx.customerUnitSelection.update({
              where: { id: existing.id },
              data: { unitNumber: row.unitNumber },
            });
          }
        }

        const unitsToCreate = nextUnitSelections.filter(
          (row) => !existingByKey.has(unitKey(row)),
        );

        if (unitsToCreate.length > 0) {
          await tx.customerUnitSelection.createMany({
            data: unitsToCreate.map((row) => ({
              customerId,
              project: row.project,
              unitNumber: row.unitNumber,
            })),
          });
        }
      }
    });

    const updated = await this.getCustomerOrThrow(customerId);

    await this.notifyCustomerUsers(user, [updated.ownerId], {
      type: 'CUSTOMER_UPDATED',
      title: shouldCreateOwnerHistory
        ? 'Customer assigned to you'
        : 'Customer updated',
      message: shouldCreateOwnerHistory
        ? `${updated.fullName} is now assigned to you.`
        : `${updated.fullName} was updated.`,
      customerId: updated.id,
      metaJson: {
        action: shouldCreateOwnerHistory ? 'owner_changed' : 'updated',
        previousOwnerId: customer.ownerId,
        ownerId: updated.ownerId,
      },
    });

    if (this.canSeeAllCustomers(user)) {
      return this.withAccessFlags(updated, this.canEditCustomer(user, updated));
    }

    return this.maskCustomerForLimitedUser(
      updated,
      this.isSales(user)
        ? this.isCustomerOwner(user, updated)
        : this.ownsCustomer(user, updated),
      user,
    );
  }

  async deleteCustomer(user: ReqUser, customerId: string) {
    if (!this.isAdmin(user) && !this.isManager(user)) {
      throw new ForbiddenException('No access to delete customer');
    }

    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        presentations: {
          select: { assignedSalesId: true },
        },
      },
    });

    if (!customer) throw new NotFoundException('Customer not found');

    await this.prisma.$transaction(async (tx) => {
      const presentations = await tx.presentation.findMany({
        where: { customerId },
        select: { id: true },
      });

      const presentationIds = presentations.map((p) => p.id);

      if (presentationIds.length > 0) {
        await tx.presentationNote.deleteMany({
          where: { presentationId: { in: presentationIds } },
        });
      }

      await tx.presentation.deleteMany({ where: { customerId } });
      await tx.customerDocument.deleteMany({ where: { customerId } });
      await tx.customerUnitSelection.deleteMany({ where: { customerId } });
      await tx.customer.delete({ where: { id: customerId } });
    });

    return { success: true };
  }

  async uploadCustomerDocument(
    user: ReqUser,
    customerId: string,
    file: Express.Multer.File,
    body: { type?: 'ID' | 'PASSPORT' | 'OTHER' },
  ) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        presentations: {
          select: { assignedSalesId: true },
        },
      },
    });

    if (!customer) throw new NotFoundException('Customer not found');

    if (!this.canEditCustomer(user, customer)) {
      throw new ForbiddenException('No access to upload customer document');
    }

    if (!file?.buffer) {
      throw new BadRequestException('Uploaded file buffer is missing');
    }

    const bucket = process.env.SUPABASE_STORAGE_BUCKET;
    if (!bucket) {
      throw new BadRequestException(
        'SUPABASE_STORAGE_BUCKET is not configured',
      );
    }

    const ext = file.originalname.includes('.')
      ? file.originalname.substring(file.originalname.lastIndexOf('.'))
      : '';

    const safeBaseName = file.originalname
      .replace(ext, '')
      .replace(/[^a-zA-Z0-9-_]/g, '_');

    const storagePath = `customers/${customerId}/${Date.now()}-${safeBaseName}${ext}`;

    const { supabaseAdmin } = await import('../lib/supabase-admin.js');

    const { error } = await supabaseAdmin.storage
      .from(bucket)
      .upload(storagePath, file.buffer, {
        contentType: file.mimetype,
        upsert: false,
      });

    if (error) throw new BadRequestException(error.message);

    return this.prisma.customerDocument.create({
      data: {
        customerId,
        type: this.normalizeDocumentType(body?.type),
        fileName: file.originalname,
        storagePath,
        mimeType: file.mimetype || null,
      },
    });
  }

  async addCustomerDocument(
    user: ReqUser,
    customerId: string,
    body: {
      type?: CustomerDocumentType;
      fileName: string;
      storagePath: string;
      mimeType?: string | null;
    },
  ) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        presentations: {
          select: { assignedSalesId: true },
        },
      },
    });

    if (!customer) throw new NotFoundException('Customer not found');

    if (!this.canEditCustomer(user, customer)) {
      throw new ForbiddenException('No access');
    }

    const fileName = this.cleanStr(body.fileName);
    const storagePath = this.cleanStr(body.storagePath);

    if (!fileName) throw new BadRequestException('fileName is required');
    if (!storagePath) throw new BadRequestException('storagePath is required');

    return this.prisma.customerDocument.create({
      data: {
        customerId,
        type: this.normalizeDocumentType(body.type),
        fileName,
        storagePath,
        mimeType: this.cleanStr(body.mimeType),
      },
    });
  }

  async deleteCustomerDocument(
    user: ReqUser,
    customerId: string,
    documentId: string,
  ) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        presentations: {
          select: { assignedSalesId: true },
        },
      },
    });

    if (!customer) throw new NotFoundException('Customer not found');

    if (!this.canEditCustomer(user, customer)) {
      throw new ForbiddenException('No access');
    }

    const doc = await this.prisma.customerDocument.findFirst({
      where: { id: documentId, customerId },
    });

    if (!doc) throw new NotFoundException('Document not found');

    const bucket = process.env.SUPABASE_STORAGE_BUCKET;
    if (!bucket) {
      throw new BadRequestException(
        'SUPABASE_STORAGE_BUCKET is not configured',
      );
    }

    if (doc.storagePath) {
      const { supabaseAdmin } = await import('../lib/supabase-admin.js');

      const { error } = await supabaseAdmin.storage
        .from(bucket)
        .remove([doc.storagePath]);

      if (error) throw new BadRequestException(error.message);
    }

    await this.prisma.customerDocument.delete({
      where: { id: documentId },
    });

    if (doc.type === 'ID') {
      await this.prisma.customer.update({
        where: { id: customerId },
        data: {
          idDocumentUrl: null,
          idDocumentName: null,
        },
      });
    }

    return { success: true };
  }

  async getCustomerDocumentUrl(
    user: ReqUser,
    customerId: string,
    documentId: string,
  ) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        presentations: {
          select: { assignedSalesId: true },
        },
      },
    });

    if (!customer) throw new NotFoundException('Customer not found');

    if (!this.canSeeCustomer(user, customer)) {
      throw new ForbiddenException('No access');
    }

    const doc = await this.prisma.customerDocument.findFirst({
      where: { id: documentId, customerId },
    });

    if (!doc) throw new NotFoundException('Document not found');
    if (!doc.storagePath)
      throw new BadRequestException('Document storagePath is missing');

    const bucket = process.env.SUPABASE_STORAGE_BUCKET;
    if (!bucket) {
      throw new BadRequestException(
        'SUPABASE_STORAGE_BUCKET is not configured',
      );
    }

    const { supabaseAdmin } = await import('../lib/supabase-admin.js');

    const { data, error } = await supabaseAdmin.storage
      .from(bucket)
      .createSignedUrl(doc.storagePath, 60 * 10);

    if (error || !data?.signedUrl) {
      throw new BadRequestException(
        error?.message || 'Could not create signed URL',
      );
    }

    return { url: data.signedUrl };
  }

  async createPresentation(user: ReqUser, customerId: string, dto: any) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        presentations: {
          select: { assignedSalesId: true },
        },
      },
    });

    if (!customer) throw new NotFoundException('Customer not found');

    if (!this.canEditCustomer(user, customer)) {
      throw new ForbiddenException('No access');
    }

    const title = dto.title?.trim();
    if (!title) throw new BadRequestException('Title required');
    if (!dto.presentationAt) throw new BadRequestException('Date required');

    const presentationAt = new Date(dto.presentationAt);
    if (Number.isNaN(presentationAt.getTime())) {
      throw new BadRequestException('Invalid presentationAt');
    }

    let assignedSalesId = this.cleanStr(dto.assignedSalesId);

    if (this.isSales(user)) assignedSalesId = user.id;
    if (this.isManager(user) && !assignedSalesId) assignedSalesId = user.id;

    if (!assignedSalesId) {
      throw new BadRequestException('Assigned user is required');
    }

    await this.validateAssignableOwner(assignedSalesId);

    const presentation = await this.prisma.presentation.create({
      data: {
        customerId,
        title,
        projectName: this.cleanStr(dto.projectName),
        presentationAt,
        location: this.cleanStr(dto.location),
        notesSummary: this.cleanStr(dto.notesSummary),
        createdById: user.id,
        assignedSalesId,
      },
      include: {
        assignedSales: true,
        createdBy: true,
      },
    });

    await this.notifyCustomerUsers(
      user,
      [presentation.assignedSalesId, customer.ownerId],
      {
        type: 'PRESENTATION_CREATED',
        title: 'Presentation scheduled',
        message: `${presentation.title} was scheduled for ${customer.fullName}.`,
        customerId,
        entityType: 'Presentation',
        entityId: presentation.id,
        metaJson: {
          presentationId: presentation.id,
          assignedSalesId: presentation.assignedSalesId,
          presentationAt: presentation.presentationAt,
        },
      },
    );

    return presentation;
  }

  async getCustomerDetail(user: ReqUser, customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        agency: true,
        owner: {
          select: { id: true, name: true, email: true, role: true },
        },
        ownerHistory: {
          orderBy: { createdAt: 'desc' },
          take: 25,
          include: {
            previousOwner: {
              select: { id: true, name: true, email: true, role: true },
            },
            newOwner: {
              select: { id: true, name: true, email: true, role: true },
            },
            changedBy: {
              select: { id: true, name: true, email: true, role: true },
            },
          },
        },
        unitSelections: {
          orderBy: [{ project: 'asc' }, { unitNumber: 'asc' }],
        },
        documents: {
          orderBy: { createdAt: 'desc' },
        },
        presentations: {
          orderBy: { presentationAt: 'desc' },
          include: {
            assignedSales: {
              select: { id: true, name: true, email: true, role: true },
            },
            createdBy: {
              select: { id: true, name: true, email: true, role: true },
            },
            notes: {
              include: {
                createdBy: {
                  select: { id: true, name: true, email: true, role: true },
                },
              },
              orderBy: { createdAt: 'desc' },
            },
          },
        },
      },
    });

    if (!customer) throw new NotFoundException('Customer not found');

    if (this.isAdmin(user)) {
      return this.withAccessFlags(customer, true);
    }

    if (this.isAftersales(user)) {
      return this.withAccessFlags(customer, true);
    }

    if (this.isManager(user)) {
      return this.withAccessFlags(customer, this.canEditCustomer(user, customer));
    }

    if (this.isSales(user)) {
      return this.maskCustomerForLimitedUser(
        customer,
        this.isCustomerOwner(user, customer),
        user,
      );
    }

    throw new ForbiddenException('No access');
  }

  async getNationalityReport(user: ReqUser) {
    if (!this.isCrmUser(user)) {
      throw new ForbiddenException('No access');
    }

    const where: any = {};

    if (!this.canSeeAllCustomers(user)) {
      where.OR = [
        { ownerId: user.id },
        { presentations: { some: { assignedSalesId: user.id } } },
      ];
    }

    const customers = await this.prisma.customer.findMany({
      where,
      select: {
        id: true,
        country: true,
        nationality: true,
        oldCustomerCode: true,
        oldCariCodes: true,
        type: true,
      },
    });

    const countries = new Map<
      string,
      {
        country: string;
        nationality: string;
        iso2: string;
        lat: number;
        lon: number;
        count: number;
        existing: number;
        potential: number;
        rawCodes: Set<string>;
      }
    >();
    const unmapped = new Map<string, number>();

    for (const customer of customers) {
      const info = resolveCustomerNationality(customer);
      const rawCode =
        extractOldNationalityCode(customer.oldCustomerCode) ||
        extractOldNationalityCode(customer.oldCariCodes) ||
        customer.nationality ||
        customer.country ||
        '(blank)';

      if (!info) {
        unmapped.set(rawCode, (unmapped.get(rawCode) || 0) + 1);
        continue;
      }

      const existing = countries.get(info.country) || {
        ...info,
        count: 0,
        existing: 0,
        potential: 0,
        rawCodes: new Set<string>(),
      };

      existing.count += 1;
      if (customer.type === 'EXISTING') existing.existing += 1;
      if (customer.type === 'POTENTIAL') existing.potential += 1;
      if (rawCode && rawCode !== '(blank)') existing.rawCodes.add(rawCode);
      countries.set(info.country, existing);
    }

    const totalCustomers = customers.length;
    const rows = [...countries.values()]
      .map((row) => ({
        country: row.country,
        nationality: row.nationality,
        iso2: row.iso2,
        lat: row.lat,
        lon: row.lon,
        count: row.count,
        existing: row.existing,
        potential: row.potential,
        percent:
          totalCustomers > 0
            ? Number(((row.count / totalCustomers) * 100).toFixed(1))
            : 0,
        rawCodes: [...row.rawCodes].sort(),
      }))
      .sort((a, b) => b.count - a.count || a.country.localeCompare(b.country));

    const unmappedRows = [...unmapped.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));

    const mappedCustomers = rows.reduce((sum, row) => sum + row.count, 0);

    return {
      totalCustomers,
      mappedCustomers,
      unmappedCustomers: totalCustomers - mappedCustomers,
      countries: rows,
      topCountries: rows.slice(0, 10),
      unmapped: unmappedRows,
    };
  }

  async getDemographicsReport(user: ReqUser) {
    if (!this.isCrmUser(user)) {
      throw new ForbiddenException('No access');
    }

    const where: any = {};

    if (!this.canSeeAllCustomers(user)) {
      where.OR = [
        { ownerId: user.id },
        { presentations: { some: { assignedSalesId: user.id } } },
      ];
    }

    const customers = await this.prisma.customer.findMany({
      where,
      select: {
        id: true,
        type: true,
        gender: true,
        birthday: true,
        job: true,
        language: true,
        nationality: true,
        country: true,
        source: true,
        project: true,
        ownerId: true,
        agencyId: true,
        phone: true,
        email: true,
        unitSelections: {
          select: { project: true },
        },
      },
    });

    const totalCustomers = customers.length;
    const gender = new Map<string, number>();
    const ageGroups = new Map<string, number>();
    const jobs = new Map<string, number>();
    const languages = new Map<string, number>();
    const types = new Map<string, number>();
    const projects = new Map<string, number>();
    const sources = new Map<string, number>();
    const countries = new Map<string, number>();
    const nationalities = new Map<string, number>();

    let ageSum = 0;
    let ageCount = 0;
    let existing = 0;
    let potential = 0;

    const coverage = {
      birthday: 0,
      gender: 0,
      job: 0,
      language: 0,
      country: 0,
      nationality: 0,
      project: 0,
      owner: 0,
      agency: 0,
      phone: 0,
      email: 0,
    };

    for (const customer of customers) {
      if (customer.type === 'EXISTING') existing += 1;
      if (customer.type === 'POTENTIAL') potential += 1;

      this.incrementBucket(types, customer.type);
      this.incrementBucket(gender, customer.gender);
      this.incrementBucket(jobs, customer.job);
      this.incrementBucket(languages, customer.language);
      this.incrementBucket(sources, customer.source);
      this.incrementBucket(countries, customer.country);
      this.incrementBucket(nationalities, customer.nationality);

      const age = this.calculateAge(customer.birthday);
      const group = this.ageGroup(age);
      this.incrementBucket(ageGroups, group);

      if (age !== null) {
        ageSum += age;
        ageCount += 1;
      }

      const customerProjects = new Set<string>();
      if (customer.project) customerProjects.add(customer.project);
      for (const unit of customer.unitSelections || []) {
        if (unit.project) customerProjects.add(unit.project);
      }
      for (const project of customerProjects) {
        this.incrementBucket(projects, this.projectLabel(project));
      }

      if (customer.birthday) coverage.birthday += 1;
      if (customer.gender) coverage.gender += 1;
      if (this.cleanStr(customer.job)) coverage.job += 1;
      if (this.cleanStr(customer.language)) coverage.language += 1;
      if (this.cleanStr(customer.country)) coverage.country += 1;
      if (this.cleanStr(customer.nationality)) coverage.nationality += 1;
      if (customerProjects.size > 0) coverage.project += 1;
      if (customer.ownerId) coverage.owner += 1;
      if (customer.agencyId) coverage.agency += 1;
      if (this.cleanStr(customer.phone)) coverage.phone += 1;
      if (this.cleanStr(customer.email)) coverage.email += 1;
    }

    const coverageRows = Object.entries(coverage)
      .map(([field, filled]) => ({
        field,
        label: field
          .replace(/([A-Z])/g, ' $1')
          .replace(/^./, (letter) => letter.toUpperCase()),
        filled,
        missing: totalCustomers - filled,
        percent: this.reportPercent(filled, totalCustomers),
      }))
      .sort((a, b) => a.percent - b.percent || a.label.localeCompare(b.label));

    return {
      totalCustomers,
      overview: {
        existing,
        potential,
        averageAge: ageCount ? Number((ageSum / ageCount).toFixed(1)) : null,
        withAge: ageCount,
        completion:
          coverageRows.length > 0
            ? Number(
                (
                  coverageRows.reduce((sum, row) => sum + row.percent, 0) /
                  coverageRows.length
                ).toFixed(1),
              )
            : 0,
      },
      coverage: coverageRows,
      gender: this.bucketRows(gender, totalCustomers),
      ageGroups: this.bucketRows(ageGroups, totalCustomers),
      jobs: this.bucketRows(jobs, totalCustomers, 30),
      languages: this.bucketRows(languages, totalCustomers, 30),
      types: this.bucketRows(types, totalCustomers),
      projects: this.bucketRows(projects, totalCustomers),
      sources: this.bucketRows(sources, totalCustomers, 30),
      countries: this.bucketRows(countries, totalCustomers, 30),
      nationalities: this.bucketRows(nationalities, totalCustomers, 30),
    };
  }

  async addPresentationNote(user: ReqUser, presentationId: string, dto: any) {
    const note = dto.note?.trim();
    if (!note) throw new BadRequestException('Note required');

    const presentation = await this.prisma.presentation.findUnique({
      where: { id: presentationId },
      select: {
        id: true,
        title: true,
        customerId: true,
        assignedSalesId: true,
      },
    });

    if (!presentation) throw new NotFoundException('Presentation not found');

    const canEdit =
      this.isAdmin(user) || this.isManager(user) || presentation.assignedSalesId === user.id;

    if (!canEdit) throw new ForbiddenException('No access');

    const created = await this.prisma.presentationNote.create({
      data: {
        presentationId,
        createdById: user.id,
        note,
      },
      include: {
        createdBy: true,
      },
    });

    await this.notifyCustomerUsers(user, [presentation.assignedSalesId], {
      type: 'PRESENTATION_NOTE_ADDED',
      title: 'Presentation note added',
      message: `A note was added to ${presentation.title}.`,
      customerId: presentation.customerId,
      entityType: 'Presentation',
      entityId: presentation.id,
      metaJson: {
        presentationId: presentation.id,
        noteId: created.id,
      },
    });

    return created;
  }

  async updatePresentation(user: ReqUser, id: string, dto: any) {
    const presentation = await this.prisma.presentation.findUnique({
      where: { id },
    });

    if (!presentation) throw new NotFoundException('Presentation not found');

    const canEdit =
      this.isAdmin(user) || this.isManager(user) || presentation.assignedSalesId === user.id;

    if (!canEdit) throw new ForbiddenException('No access');

    const data: any = {};

    if (dto.title !== undefined) {
      const title = dto.title?.trim();
      if (!title) throw new BadRequestException('Title required');
      data.title = title;
    }

    if (dto.projectName !== undefined)
      data.projectName = this.cleanStr(dto.projectName);

    if (dto.presentationAt !== undefined) {
      const presentationAt = new Date(dto.presentationAt);
      if (Number.isNaN(presentationAt.getTime())) {
        throw new BadRequestException('Invalid presentationAt');
      }
      data.presentationAt = presentationAt;
    }

    if (dto.location !== undefined) data.location = this.cleanStr(dto.location);
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.outcome !== undefined) data.outcome = dto.outcome || null;
    if (dto.notesSummary !== undefined)
      data.notesSummary = this.cleanStr(dto.notesSummary);

    if (dto.assignedSalesId !== undefined) {
      const assignedSalesId = this.cleanStr(dto.assignedSalesId);
      await this.validateAssignableOwner(assignedSalesId);
      data.assignedSalesId = assignedSalesId;
    }

    const updated = await this.prisma.presentation.update({
      where: { id },
      data,
      include: {
        assignedSales: true,
        createdBy: true,
      },
    });

    if (
      updated.assignedSalesId &&
      updated.assignedSalesId !== presentation.assignedSalesId
    ) {
      await this.notifyCustomerUsers(user, [updated.assignedSalesId], {
        type: 'PRESENTATION_CREATED',
        title: 'Presentation assigned to you',
        message: `${updated.title} is now assigned to you.`,
        customerId: updated.customerId,
        entityType: 'Presentation',
        entityId: updated.id,
        metaJson: {
          presentationId: updated.id,
          previousAssignedSalesId: presentation.assignedSalesId,
          assignedSalesId: updated.assignedSalesId,
        },
      });
    }

    return updated;
  }
}
