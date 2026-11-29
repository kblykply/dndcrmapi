import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import type { Role } from '../common/types';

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

type AgencyStatus = 'ACTIVE' | 'PASSIVE' | 'PROSPECT' | 'DEALING' | 'CLOSED';

type CreateAgencyDto = {
  name: string;
  contactName?: string | null;
  phone?: string | null;
  email?: string | null;
  city?: string | null;
  country?: string | null;
  address?: string | null;
  website?: string | null;
  source?: string | null;
  notesSummary?: string | null;
  assignedSalesId?: string | null;
  status?: AgencyStatus;
};

type UpdateAgencyDto = Partial<CreateAgencyDto>;

type AssignSalesDto = {
  salesId?: string | null;
};

type CreateAgencyNoteDto = {
  note: string;
};

type CreateAgencyMeetingDto = {
  title: string;
  notes?: string;
  meetingAt: string;
};

type UpdateAgencyMeetingDto = {
  title?: string;
  notes?: string;
  meetingAt?: string;
};

type CreateAgencyTaskDto = {
  title: string;
  description?: string;
  dueAt?: string;
  assignedToId?: string | null;
  priority?: 'LOW' | 'MEDIUM' | 'HIGH';
};

type UpdateAgencyTaskDto = {
  title?: string;
  description?: string;
  dueAt?: string | null;
  assignedToId?: string | null;
  priority?: 'LOW' | 'MEDIUM' | 'HIGH';
  status?: 'TODO' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED';
};

@Injectable()
export class AgenciesService {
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

  private cleanStr(v?: string | null) {
    const x = (v ?? '').trim();
    return x || undefined;
  }

  private agencyLink(agencyId: string) {
    return `/agencies/${agencyId}`;
  }

  private async notifyAgencyUsers(
    actor: ReqUser,
    userIds: Array<string | null | undefined>,
    input: {
      type: 'AGENCY_UPDATED' | 'SYSTEM';
      title: string;
      message: string;
      agencyId: string;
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
      entityType: input.entityType || 'Agency',
      entityId: input.entityId || input.agencyId,
      link: this.agencyLink(input.agencyId),
      metaJson: {
        actorId: actor.id,
        agencyId: input.agencyId,
        ...(input.metaJson || {}),
      },
    });
  }

  private async validateAssignableUser(id?: string | null) {
    if (!id) return null;

    const found = await this.prisma.user.findUnique({
      where: { id },
      select: { id: true, role: true, isActive: true },
    });

    if (
      !found ||
      !found.isActive ||
      (found.role !== 'SALES' && found.role !== 'MANAGER')
    ) {
      throw new BadRequestException(
        'Selected user must be an active SALES or MANAGER',
      );
    }

    return found;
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

  private async validateSalesUser(id?: string | null) {
    if (!id) return null;

    const found = await this.prisma.user.findUnique({
      where: { id },
      select: { id: true, role: true, isActive: true },
    });

    if (!found || !found.isActive || found.role !== 'SALES') {
      throw new BadRequestException('Selected user is not an active SALES rep');
    }

    return found;
  }

  private resolveAssignedSalesId(user: ReqUser, value?: string | null) {
    if (this.isSales(user)) return user.id;
    if (this.isManager(user) && !value) return user.id;
    return this.cleanStr(value) ?? null;
  }

  private ownsAgency(
    user: ReqUser,
    agency: { assignedSalesId?: string | null },
  ) {
    return agency.assignedSalesId === user.id;
  }

  private canSeeAgency(
    user: ReqUser,
    agency: { assignedSalesId?: string | null },
  ) {
    return (
      this.isAdmin(user) ||
      this.isManager(user) ||
      this.isSales(user) ||
      this.ownsAgency(user, agency)
    );
  }

  private canEditAgency(
    user: ReqUser,
    agency: { assignedSalesId?: string | null },
  ) {
    return (
      this.isAdmin(user) ||
      this.isManager(user) ||
      this.ownsAgency(user, agency)
    );
  }

  private maskAgencyForSales(
    agency: any,
    canSeeContact: boolean,
    canEdit: boolean,
  ) {
    if (canSeeContact) {
      return {
        ...agency,
        canSeeContactDetails: true,
        canEdit,
      };
    }

    return {
      ...agency,
      contactName: null,
      phone: null,
      email: null,
      address: null,
      website: null,
      source: null,
      notesSummary: null,
      // Sales users who do not own the agency see only how many leads it brought.
      leads: [],
      canSeeContactDetails: false,
      canEdit,
    };
  }

  private withAccessFlags(agency: any, canEdit = true) {
    return {
      ...agency,
      canSeeContactDetails: true,
      canEdit,
    };
  }

  private agencyIncludeForDetail() {
    return {
      assignedSales: {
        select: { id: true, name: true, email: true, role: true },
      },
      salesHistory: {
        orderBy: { createdAt: 'desc' as const },
        take: 25,
        include: {
          previousSales: {
            select: { id: true, name: true, email: true, role: true },
          },
          newSales: {
            select: { id: true, name: true, email: true, role: true },
          },
          changedBy: {
            select: { id: true, name: true, email: true, role: true },
          },
        },
      },
      notes: {
        orderBy: { createdAt: 'desc' as const },
        include: {
          createdBy: { select: { id: true, name: true, email: true } },
        },
      },
      meetings: {
        orderBy: { meetingAt: 'asc' as const },
        include: {
          createdBy: { select: { id: true, name: true, email: true } },
          assignedSales: {
            select: { id: true, name: true, email: true, role: true },
          },
          customer: { select: { id: true, fullName: true, companyName: true } },
        },
      },
      tasks: {
        orderBy: [{ status: 'asc' as const }, { dueAt: 'asc' as const }],
        include: {
          createdBy: { select: { id: true, name: true, email: true } },
          assignedTo: { select: { id: true, name: true, email: true } },
        },
      },
      // People this agency referred or presented to, entered as leads. No contact fields.
      leads: {
        where: { archivedAt: null },
        orderBy: [{ createdAt: 'desc' as const }, { id: 'asc' as const }],
        take: 200,
        select: {
          id: true,
          fullName: true,
          status: true,
          createdAt: true,
          assignedSalesId: true,
        },
      },
      _count: {
        select: { leads: { where: { archivedAt: null } } },
      },
    };
  }

  private async getAccessibleAgencyOrThrow(user: ReqUser, agencyId: string) {
    const agency = await this.prisma.agency.findUnique({
      where: { id: agencyId },
      include: {
        assignedSales: {
          select: { id: true, name: true, email: true, role: true },
        },
      },
    });

    if (!agency) throw new NotFoundException('Agency not found');

    if (this.canSeeAgency(user, agency)) return agency;

    throw new ForbiddenException('No access to this agency');
  }

  private async assertCanManageAgency(user: ReqUser, agencyId: string) {
    const agency = await this.getAccessibleAgencyOrThrow(user, agencyId);

    if (
      !this.isAdmin(user) &&
      !this.isManager(user) &&
      !this.ownsAgency(user, agency)
    ) {
      throw new ForbiddenException(
        'Only assigned user, manager or admin can manage this agency',
      );
    }

    return agency;
  }

  async listAgencies(
    user: ReqUser,
    query?: {
      q?: string;
      status?: string;
      assignedSalesId?: string;
      scope?: string;
      page?: string | number;
      pageSize?: string | number;
    },
  ) {
    const where: any = {};

    const q = this.cleanStr(query?.q);
    const status = this.cleanStr(query?.status);
    const assignedSalesId = this.cleanStr(query?.assignedSalesId);

    const page = Math.max(1, Number(query?.page || 1));
    const pageSize = Math.min(500, Math.max(1, Number(query?.pageSize || 20)));
    const skip = (page - 1) * pageSize;

    if (!this.isAdmin(user) && !this.isManager(user) && !this.isSales(user)) {
      throw new ForbiddenException('No access');
    }

    const useAllScope =
      this.isAdmin(user) ||
      this.isSales(user) ||
      (this.isManager(user) && query?.scope !== 'mine');

    if (!useAllScope) {
      where.assignedSalesId = user.id;
    }

    if (useAllScope && assignedSalesId) {
      where.assignedSalesId = assignedSalesId;
    }

    if (status && status !== 'ALL') {
      where.status = status;
    }

    if (q) {
      where.AND = where.AND || [];
      const publicSearch = [
        { name: { contains: q, mode: 'insensitive' } },
        { city: { contains: q, mode: 'insensitive' } },
        { country: { contains: q, mode: 'insensitive' } },
      ];
      const privateSearch = [
        { contactName: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
      ];

      where.AND.push({
        OR: this.isSales(user)
          ? [
              ...publicSearch,
              {
                AND: [{ assignedSalesId: user.id }, { OR: privateSearch }],
              },
            ]
          : [...publicSearch, ...privateSearch],
      });
    }

    const [items, total] = await Promise.all([
      this.prisma.agency.findMany({
        where,
        include: {
          assignedSales: {
            select: { id: true, name: true, email: true, role: true },
          },
          _count: {
            select: {
              notes: true,
              meetings: true,
              tasks: true,
            },
          },
        },
        orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: pageSize,
      }),
      this.prisma.agency.count({ where }),
    ]);

    const normalizedItems = items.map((agency) => {
      const canEdit = this.canEditAgency(user, agency);

      if (this.isSales(user)) {
        return this.maskAgencyForSales(
          agency,
          this.ownsAgency(user, agency),
          canEdit,
        );
      }

      return this.withAccessFlags(agency, canEdit);
    });

    return {
      items: normalizedItems,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  async getAgency(user: ReqUser, agencyId: string) {
    const agency = await this.prisma.agency.findUnique({
      where: { id: agencyId },
      include: this.agencyIncludeForDetail(),
    });

    if (!agency) throw new NotFoundException('Agency not found');

    if (!this.canSeeAgency(user, agency)) {
      throw new ForbiddenException('No access to this agency');
    }

    const canEdit = this.canEditAgency(user, agency);

    if (this.isSales(user)) {
      return this.maskAgencyForSales(
        agency,
        this.ownsAgency(user, agency),
        canEdit,
      );
    }

    return this.withAccessFlags(agency, canEdit);
  }

  async createAgency(user: ReqUser, dto: CreateAgencyDto) {
    if (!this.isAdmin(user) && !this.isManager(user) && !this.isSales(user)) {
      throw new ForbiddenException('No access to create agencies');
    }

    const name = this.cleanStr(dto.name);
    if (!name) throw new BadRequestException('Agency name is required');

    const assignedSalesId = this.resolveAssignedSalesId(
      user,
      dto.assignedSalesId,
    );

    await this.validateAssignableUser(assignedSalesId);

    const allowedStatuses = [
      'ACTIVE',
      'PASSIVE',
      'PROSPECT',
      'DEALING',
      'CLOSED',
    ] as const;

    const status =
      dto.status && allowedStatuses.includes(dto.status)
        ? dto.status
        : 'ACTIVE';

    const agency = await this.prisma.agency.create({
      data: {
        name,
        contactName: this.cleanStr(dto.contactName) ?? null,
        phone: this.cleanStr(dto.phone) ?? null,
        email: this.cleanStr(dto.email) ?? null,
        city: this.cleanStr(dto.city) ?? null,
        country: this.cleanStr(dto.country) ?? null,
        address: this.cleanStr(dto.address) ?? null,
        website: this.cleanStr(dto.website) ?? null,
        source: this.cleanStr(dto.source) ?? null,
        notesSummary: this.cleanStr(dto.notesSummary) ?? null,
        assignedSalesId,
        status,
      },
      include: {
        assignedSales: {
          select: { id: true, name: true, email: true, role: true },
        },
      },
    });

    await this.notifyAgencyUsers(user, [agency.assignedSalesId], {
      type: 'AGENCY_UPDATED',
      title: 'Agency assigned to you',
      message: `${agency.name} is now assigned to you.`,
      agencyId: agency.id,
      metaJson: {
        action: 'created',
      },
    });

    return agency;
  }

  async updateAgency(user: ReqUser, agencyId: string, dto: UpdateAgencyDto) {
    const agency = await this.getAccessibleAgencyOrThrow(user, agencyId);

    if (!this.canEditAgency(user, agency)) {
      throw new ForbiddenException('No access to update this agency');
    }

    const data: any = {};

    if (dto.name !== undefined) {
      const name = this.cleanStr(dto.name);
      if (!name) throw new BadRequestException('Agency name is required');
      data.name = name;
    }

    if (dto.contactName !== undefined)
      data.contactName = this.cleanStr(dto.contactName) ?? null;
    if (dto.phone !== undefined) data.phone = this.cleanStr(dto.phone) ?? null;
    if (dto.email !== undefined) data.email = this.cleanStr(dto.email) ?? null;
    if (dto.city !== undefined) data.city = this.cleanStr(dto.city) ?? null;
    if (dto.country !== undefined)
      data.country = this.cleanStr(dto.country) ?? null;
    if (dto.address !== undefined)
      data.address = this.cleanStr(dto.address) ?? null;
    if (dto.website !== undefined)
      data.website = this.cleanStr(dto.website) ?? null;
    if (dto.source !== undefined)
      data.source = this.cleanStr(dto.source) ?? null;
    if (dto.notesSummary !== undefined)
      data.notesSummary = this.cleanStr(dto.notesSummary) ?? null;

    if (dto.status !== undefined) {
      data.status = dto.status;
    }

    if (dto.assignedSalesId !== undefined) {
      if (
        !this.isAdmin(user) &&
        !this.isManager(user) &&
        !this.ownsAgency(user, agency)
      ) {
        throw new ForbiddenException(
          'Only assigned user, manager or admin can reassign agency',
        );
      }

      const assignedSalesId = this.cleanStr(dto.assignedSalesId) ?? null;
      await this.validateAssignableUser(assignedSalesId);
      data.assignedSalesId = assignedSalesId;
    }

    const shouldCreateSalesHistory =
      Object.prototype.hasOwnProperty.call(data, 'assignedSalesId') &&
      agency.assignedSalesId !== data.assignedSalesId;
    const salesSnapshots = shouldCreateSalesHistory
      ? await this.getUserSnapshots([
          agency.assignedSalesId,
          data.assignedSalesId,
          user.id,
        ])
      : new Map<string, UserSnapshot>();
    const previousSalesSnapshot = agency.assignedSalesId
      ? salesSnapshots.get(agency.assignedSalesId)
      : null;
    const newSalesSnapshot = data.assignedSalesId
      ? salesSnapshots.get(data.assignedSalesId)
      : null;
    const changedBySnapshot = salesSnapshots.get(user.id);

    const updated = await this.prisma.$transaction(async (tx) => {
      const updatedAgency = await tx.agency.update({
        where: { id: agencyId },
        data,
        include: {
          assignedSales: {
            select: { id: true, name: true, email: true, role: true },
          },
        },
      });

      if (shouldCreateSalesHistory) {
        await tx.agencySalesHistory.create({
          data: {
            agencyId,
            previousSalesId: agency.assignedSalesId,
            newSalesId: data.assignedSalesId,
            changedById: user.id,
            previousSalesName: previousSalesSnapshot?.name ?? null,
            previousSalesEmail: previousSalesSnapshot?.email ?? null,
            previousSalesRole: previousSalesSnapshot?.role ?? null,
            newSalesName: newSalesSnapshot?.name ?? null,
            newSalesEmail: newSalesSnapshot?.email ?? null,
            newSalesRole: newSalesSnapshot?.role ?? null,
            changedByName: changedBySnapshot?.name ?? null,
            changedByEmail: changedBySnapshot?.email ?? null,
            changedByRole: changedBySnapshot?.role ?? null,
          },
        });
      }

      return updatedAgency;
    });

    await this.notifyAgencyUsers(user, [updated.assignedSalesId], {
      type: 'AGENCY_UPDATED',
      title: shouldCreateSalesHistory
        ? 'Agency assigned to you'
        : 'Agency updated',
      message: shouldCreateSalesHistory
        ? `${updated.name} is now assigned to you.`
        : `${updated.name} was updated.`,
      agencyId: updated.id,
      metaJson: {
        action: shouldCreateSalesHistory ? 'assigned' : 'updated',
        previousAssignedSalesId: agency.assignedSalesId,
        assignedSalesId: updated.assignedSalesId,
      },
    });

    return updated;
  }

  async deleteAgency(user: ReqUser, agencyId: string) {
    if (!this.isAdmin(user) && !this.isManager(user)) {
      throw new ForbiddenException('No access to delete agency');
    }

    await this.getAccessibleAgencyOrThrow(user, agencyId);

    await this.prisma.$transaction(async (tx) => {
      await tx.agencyTask.deleteMany({ where: { agencyId } });
      await tx.agencyMeeting.deleteMany({ where: { agencyId } });
      await tx.agencyNote.deleteMany({ where: { agencyId } });

      await tx.customer.updateMany({
        where: { agencyId },
        data: { agencyId: null },
      });

      await tx.agency.delete({
        where: { id: agencyId },
      });
    });

    return { success: true };
  }

  async assignSales(user: ReqUser, agencyId: string, dto: AssignSalesDto) {
    const agency = await this.assertCanManageAgency(user, agencyId);

    const salesId = this.cleanStr(dto.salesId) ?? null;
    await this.validateAssignableUser(salesId);

    const shouldCreateSalesHistory = agency.assignedSalesId !== salesId;
    const salesSnapshots = shouldCreateSalesHistory
      ? await this.getUserSnapshots([agency.assignedSalesId, salesId, user.id])
      : new Map<string, UserSnapshot>();
    const previousSalesSnapshot = agency.assignedSalesId
      ? salesSnapshots.get(agency.assignedSalesId)
      : null;
    const newSalesSnapshot = salesId ? salesSnapshots.get(salesId) : null;
    const changedBySnapshot = salesSnapshots.get(user.id);

    const updated = await this.prisma.$transaction(async (tx) => {
      const updatedAgency = await tx.agency.update({
        where: { id: agency.id },
        data: {
          assignedSalesId: salesId,
        },
        include: {
          assignedSales: {
            select: { id: true, name: true, email: true, role: true },
          },
        },
      });

      if (shouldCreateSalesHistory) {
        await tx.agencySalesHistory.create({
          data: {
            agencyId: agency.id,
            previousSalesId: agency.assignedSalesId,
            newSalesId: salesId,
            changedById: user.id,
            previousSalesName: previousSalesSnapshot?.name ?? null,
            previousSalesEmail: previousSalesSnapshot?.email ?? null,
            previousSalesRole: previousSalesSnapshot?.role ?? null,
            newSalesName: newSalesSnapshot?.name ?? null,
            newSalesEmail: newSalesSnapshot?.email ?? null,
            newSalesRole: newSalesSnapshot?.role ?? null,
            changedByName: changedBySnapshot?.name ?? null,
            changedByEmail: changedBySnapshot?.email ?? null,
            changedByRole: changedBySnapshot?.role ?? null,
          },
        });
      }

      return updatedAgency;
    });

    await this.notifyAgencyUsers(user, [updated.assignedSalesId], {
      type: 'AGENCY_UPDATED',
      title: 'Agency assigned to you',
      message: `${updated.name} is now assigned to you.`,
      agencyId: updated.id,
      metaJson: {
        action: 'assigned',
        previousAssignedSalesId: agency.assignedSalesId,
        assignedSalesId: updated.assignedSalesId,
      },
    });

    return updated;
  }

  async addNote(user: ReqUser, agencyId: string, dto: CreateAgencyNoteDto) {
    const agency = await this.getAccessibleAgencyOrThrow(user, agencyId);

    if (!this.canEditAgency(user, agency)) {
      throw new ForbiddenException('No access');
    }

    const note = this.cleanStr(dto.note);
    if (!note) throw new BadRequestException('Note is required');

    const created = await this.prisma.agencyNote.create({
      data: {
        agencyId,
        createdById: user.id,
        note,
      },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
      },
    });

    await this.notifyAgencyUsers(user, [agency.assignedSalesId], {
      type: 'AGENCY_UPDATED',
      title: 'Agency note added',
      message: `A note was added to ${agency.name}.`,
      agencyId,
      metaJson: {
        action: 'note_added',
        noteId: created.id,
      },
    });

    return created;
  }

  async createMeeting(
    user: ReqUser,
    agencyId: string,
    dto: CreateAgencyMeetingDto,
  ) {
    const agency = await this.getAccessibleAgencyOrThrow(user, agencyId);

    if (!this.canEditAgency(user, agency)) {
      throw new ForbiddenException('No access');
    }

    const title = this.cleanStr(dto.title);
    if (!title) throw new BadRequestException('Meeting title is required');
    if (!dto.meetingAt)
      throw new BadRequestException('Meeting time is required');

    const meetingAt = new Date(dto.meetingAt);
    if (Number.isNaN(meetingAt.getTime())) {
      throw new BadRequestException('Invalid meetingAt');
    }

    const created = await this.prisma.agencyMeeting.create({
      data: {
        agencyId,
        createdById: user.id,
        title,
        notes: this.cleanStr(dto.notes),
        meetingAt,
        assignedSalesId: agency.assignedSalesId ?? null,
      },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        assignedSales: {
          select: { id: true, name: true, email: true, role: true },
        },
      },
    });

    await this.notifyAgencyUsers(user, [created.assignedSalesId], {
      type: 'SYSTEM',
      title: 'Agency meeting scheduled',
      message: `${created.title} was scheduled for ${agency.name}.`,
      agencyId,
      entityType: 'AgencyMeeting',
      entityId: created.id,
      metaJson: {
        action: 'meeting_created',
        meetingId: created.id,
        meetingAt: created.meetingAt,
      },
    });

    return created;
  }

  async updateMeeting(
    user: ReqUser,
    meetingId: string,
    dto: UpdateAgencyMeetingDto,
  ) {
    const meeting = await this.prisma.agencyMeeting.findUnique({
      where: { id: meetingId },
      include: {
        agency: true,
      },
    });

    if (!meeting) throw new NotFoundException('Meeting not found');
    if (!meeting.agency) throw new NotFoundException('Agency not found');

    if (!this.canEditAgency(user, meeting.agency)) {
      throw new ForbiddenException('No access');
    }

    const data: any = {};

    if (dto.title !== undefined) {
      const title = this.cleanStr(dto.title);
      if (!title) throw new BadRequestException('Meeting title is required');
      data.title = title;
    }

    if (dto.notes !== undefined) {
      data.notes = this.cleanStr(dto.notes) ?? null;
    }

    if (dto.meetingAt !== undefined) {
      const meetingAt = new Date(dto.meetingAt);
      if (Number.isNaN(meetingAt.getTime())) {
        throw new BadRequestException('Invalid meetingAt');
      }
      data.meetingAt = meetingAt;
    }

    return this.prisma.agencyMeeting.update({
      where: { id: meetingId },
      data,
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        assignedSales: {
          select: { id: true, name: true, email: true, role: true },
        },
      },
    });
  }

  async createTask(user: ReqUser, agencyId: string, dto: CreateAgencyTaskDto) {
    const agency = await this.getAccessibleAgencyOrThrow(user, agencyId);

    if (!this.canEditAgency(user, agency)) {
      throw new ForbiddenException('No access to create this task');
    }

    const title = this.cleanStr(dto.title);
    if (!title) throw new BadRequestException('Task title is required');

    let assignedToId: string | null = dto.assignedToId || null;

    if (this.isSales(user)) {
      assignedToId = user.id;
    }

    if (assignedToId) {
      await this.validateSalesUser(assignedToId);
    }

    let dueAt: Date | undefined;
    if (dto.dueAt) {
      dueAt = new Date(dto.dueAt);
      if (Number.isNaN(dueAt.getTime())) {
        throw new BadRequestException('Invalid dueAt');
      }
    }

    const created = await this.prisma.agencyTask.create({
      data: {
        agencyId: agency.id,
        createdById: user.id,
        assignedToId,
        title,
        description: this.cleanStr(dto.description),
        dueAt,
        priority: dto.priority || 'MEDIUM',
      },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        assignedTo: { select: { id: true, name: true, email: true } },
      },
    });

    await this.notifyAgencyUsers(user, [created.assignedToId], {
      type: 'SYSTEM',
      title: 'Agency task assigned',
      message: `${created.title} was assigned to you.`,
      agencyId: agency.id,
      entityType: 'AgencyTask',
      entityId: created.id,
      metaJson: {
        action: 'task_created',
        taskId: created.id,
        assignedToId: created.assignedToId,
      },
    });

    return created;
  }

  async updateTask(user: ReqUser, taskId: string, dto: UpdateAgencyTaskDto) {
    const task = await this.prisma.agencyTask.findUnique({
      where: { id: taskId },
      include: {
        agency: true,
      },
    });

    if (!task) throw new NotFoundException('Task not found');

    const ownerCanEdit = this.isAdmin(user) || this.isManager(user);

    const salesCanEditOwn = this.isSales(user) && task.assignedToId === user.id;

    if (!ownerCanEdit && !salesCanEditOwn) {
      throw new ForbiddenException('No access to update this task');
    }

    const data: any = {};

    if (dto.status !== undefined) {
      data.status = dto.status;
      data.completedAt = dto.status === 'DONE' ? new Date() : null;
    }

    if (ownerCanEdit) {
      if (dto.title !== undefined) {
        const title = this.cleanStr(dto.title);
        if (!title) throw new BadRequestException('Task title is required');
        data.title = title;
      }

      if (dto.description !== undefined) {
        data.description = this.cleanStr(dto.description) ?? null;
      }

      if (dto.priority !== undefined) {
        data.priority = dto.priority;
      }

      if (dto.assignedToId !== undefined) {
        if (!dto.assignedToId) {
          data.assignedToId = null;
        } else {
          await this.validateSalesUser(dto.assignedToId);
          data.assignedToId = dto.assignedToId;
        }
      }

      if (dto.dueAt !== undefined) {
        if (!dto.dueAt) {
          data.dueAt = null;
        } else {
          const dueAt = new Date(dto.dueAt);
          if (Number.isNaN(dueAt.getTime())) {
            throw new BadRequestException('Invalid dueAt');
          }
          data.dueAt = dueAt;
        }
      }
    }

    const updated = await this.prisma.agencyTask.update({
      where: { id: taskId },
      data,
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        assignedTo: { select: { id: true, name: true, email: true } },
      },
    });

    await this.notifyAgencyUsers(
      user,
      [updated.assignedToId, task.createdById],
      {
        type: 'SYSTEM',
        title: 'Agency task updated',
        message: `${updated.title} was updated.`,
        agencyId: task.agencyId,
        entityType: 'AgencyTask',
        entityId: updated.id,
        metaJson: {
          action: 'task_updated',
          taskId: updated.id,
          status: updated.status,
          previousStatus: task.status,
          assignedToId: updated.assignedToId,
        },
      },
    );

    return updated;
  }
}
