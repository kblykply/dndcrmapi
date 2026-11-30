import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import * as argon2 from "argon2";
import { PrismaService } from "../prisma/prisma.service";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { RolesGuard } from "../common/roles.guard";
import { Roles } from "../common/roles.decorator";
import { ROLES, type Role } from "../common/types";
import { salesRepresentativeWhere } from "../common/sales-work-mode";

type CreateUserDto = {
  name: string;
  email: string;
  password: string;
  role: Role;
  managerId?: string | null;
  entryAgencyId?: string | null;
};

type UpdateUserDto = {
  name?: string;
  email?: string;
  password?: string;
  role?: Role;
  managerId?: string | null;
  isActive?: boolean;
  entryAgencyId?: string | null;
  salesModeEnabled?: boolean;
  financeReportsEnabled?: boolean;
};

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("users")
export class UsersController {
  constructor(private prisma: PrismaService) {}

  private normalizeRole(value?: string | null): Role | null {
    if (value == null) return null;
    const role = value.trim().toUpperCase();

    if (!role || !ROLES.includes(role as Role)) {
      throw new BadRequestException("Invalid role");
    }

    return role as Role;
  }

  private async validateEntryAgency(role: Role, agencyId: unknown) {
    if (role !== 'AGENCY_ENTRY') return null;
    if (typeof agencyId !== 'string' || !agencyId.trim())
      throw new BadRequestException('An agency is required for the agency entry role');
    const agency = await this.prisma.agency.findUnique({ where: { id: agencyId.trim() }, select: { id: true } });
    if (!agency) throw new BadRequestException('Selected agency not found');
    return agency.id;
  }

  @Get('entry-agencies')
  @Roles('ADMIN')
  entryAgencies(@Query('q') q?: string) {
    return this.prisma.agency.findMany({
      where: q?.trim() ? { name: { contains: q.trim().slice(0, 100), mode: 'insensitive' } } : {},
      select: { id: true, name: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 100,
    });
  }

  @Get()
  async list(@Query("role") role?: Role, @Query("all") all?: string) {
    const where: any = {};

    if (all !== "true") where.isActive = true;
    if (role === "SALES") Object.assign(where, salesRepresentativeWhere);
    else if (role) where.role = role;

    return this.prisma.user.findMany({
      where,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        salesModeEnabled: true,
        managerId: true,
        entryAgencyId: true,
        entryAgency: { select: { id: true, name: true } },
        isActive: true,
        avatarUrl: true,
        createdAt: true,
      },
      orderBy: { name: "asc" },
      take: 500,
    });
  }

  @Get(":id")
  @Roles("ADMIN")
  async getOne(@Param("id") id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        salesModeEnabled: true,
        financeReportsEnabled: true,
        managerId: true,
        entryAgencyId: true,
        entryAgency: { select: { id: true, name: true } },
        isActive: true,
        avatarUrl: true,
        createdAt: true,
      },
    });

    if (!user) {
      throw new BadRequestException("User not found");
    }

    return user;
  }

  @Post()
  @Roles("ADMIN")
  async create(@Body() body: CreateUserDto) {
    const name = body.name?.trim();
    const email = body.email?.trim().toLowerCase();
    const password = body.password?.trim();
    const role = this.normalizeRole(body.role);
    const managerId = body.managerId || null;

    if (!name) throw new BadRequestException("Name is required");
    if (!email) throw new BadRequestException("Email is required");
    if (!password || password.length < 8) {
      throw new BadRequestException("Password must be at least 8 characters");
    }
    if (!role) throw new BadRequestException("Role is required");
    const entryAgencyId = await this.validateEntryAgency(role, body.entryAgencyId);

    const existing = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });

    if (existing) {
      throw new BadRequestException("A user with this email already exists");
    }

    if (managerId) {
      const manager = await this.prisma.user.findUnique({
        where: { id: managerId },
        select: { id: true, role: true, isActive: true },
      });

      if (!manager || !manager.isActive) {
        throw new BadRequestException("Selected manager not found or inactive");
      }

      if (manager.role !== "MANAGER" && manager.role !== "ADMIN") {
        throw new BadRequestException("managerId must belong to a MANAGER or ADMIN");
      }
    }

    const passwordHash = await argon2.hash(password);

    return this.prisma.user.create({
      data: {
        name,
        email,
        role,
        passwordHash,
        isActive: true,
        managerId,
        entryAgencyId,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        managerId: true,
        entryAgencyId: true,
        isActive: true,
        avatarUrl: true,
        createdAt: true,
      },
    });
  }

  @Patch(":id")
  @Roles("ADMIN")
  async update(@Param("id") id: string, @Body() body: UpdateUserDto) {
    const data: any = {};

    const current = await this.prisma.user.findUnique({
      where: { id },
      select: { role: true, entryAgencyId: true, salesModeEnabled: true, financeReportsEnabled: true },
    });
    if (!current) throw new BadRequestException('User not found');
    const nextRole = this.normalizeRole(body.role) || current.role;
    if (body.salesModeEnabled !== undefined) {
      if (typeof body.salesModeEnabled !== "boolean") {
        throw new BadRequestException("Invalid sales mode setting");
      }
      if (body.salesModeEnabled && nextRole !== "CALLCENTER") {
        throw new BadRequestException("Sales mode can only be enabled for call center accounts");
      }
      data.salesModeEnabled = body.salesModeEnabled;
    } else if (nextRole !== "CALLCENTER" && current.salesModeEnabled) {
      data.salesModeEnabled = false;
    }
    if (body.financeReportsEnabled !== undefined) {
      if (typeof body.financeReportsEnabled !== "boolean") {
        throw new BadRequestException("Invalid finance report access setting");
      }
      if (body.financeReportsEnabled && nextRole !== "MANAGER") {
        throw new BadRequestException("Finance report access can be enabled for sales managers");
      }
      data.financeReportsEnabled = body.financeReportsEnabled;
    } else if (nextRole !== "MANAGER" && current.financeReportsEnabled) {
      data.financeReportsEnabled = false;
    }
    data.entryAgencyId = await this.validateEntryAgency(nextRole, 'entryAgencyId' in body ? body.entryAgencyId : current.entryAgencyId);

    if (typeof body.name === "string") data.name = body.name.trim();
    if (typeof body.email === "string") data.email = body.email.trim().toLowerCase();
    if (typeof body.role === "string") data.role = this.normalizeRole(body.role);
    if (typeof body.isActive === "boolean") data.isActive = body.isActive;
    if ("managerId" in body) data.managerId = body.managerId || null;

    if (typeof body.password === "string" && body.password.trim()) {
      if (body.password.trim().length < 8) {
        throw new BadRequestException("Password must be at least 8 characters");
      }
      data.passwordHash = await argon2.hash(body.password.trim());
    }

    if (data.email) {
      const existing = await this.prisma.user.findUnique({
        where: { email: data.email },
        select: { id: true },
      });

      if (existing && existing.id !== id) {
        throw new BadRequestException("Another user already uses this email");
      }
    }

    if ("managerId" in data && data.managerId) {
      const manager = await this.prisma.user.findUnique({
        where: { id: data.managerId },
        select: { id: true, role: true, isActive: true },
      });

      if (!manager || !manager.isActive) {
        throw new BadRequestException("Selected manager not found or inactive");
      }

      if (manager.role !== "MANAGER" && manager.role !== "ADMIN") {
        throw new BadRequestException("managerId must belong to a MANAGER or ADMIN");
      }
    }

    return this.prisma.user.update({
      where: { id },
      data,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        managerId: true,
        salesModeEnabled: true,
        financeReportsEnabled: true,
        isActive: true,
        avatarUrl: true,
        createdAt: true,
      },
    });
  }

  @Patch(":id/deactivate")
  @Roles("ADMIN")
  async deactivate(@Param("id") id: string) {
    return this.prisma.user.update({
      where: { id },
      data: { isActive: false },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
      },
    });
  }

  @Delete(":id")
  @Roles("ADMIN")
  async deleteUser(@Req() req: any, @Param("id") id: string) {
    const currentUserId = (req.user?.sub || req.user?.id) as string | undefined;

    if (!id) throw new BadRequestException("User id is required");
    if (currentUserId && currentUserId === id) {
      throw new BadRequestException("You cannot delete your own account");
    }

    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,

        callcenterLeads: { select: { id: true } },
        managedLeads: { select: { id: true } },
        salesLeads: { select: { id: true } },

        activities: { select: { id: true } },
        stageChanges: { select: { id: true } },
        audits: { select: { id: true } },
        refreshTokens: { select: { id: true } },
        trustedDevices: { select: { id: true } },
        loginOtps: { select: { id: true } },

        tasksCreated: { select: { id: true } },
        tasksAssigned: { select: { id: true } },

        crmTasksCreated: { select: { id: true } },
        crmTasksAssigned: { select: { id: true } },
        workProjectsOwned: { select: { id: true } },

        agenciesManaged: { select: { id: true } },
        agenciesAssigned: { select: { id: true } },
        agencyNotesAuthored: { select: { id: true } },
        agencyMeetingsAuthored: { select: { id: true } },
        agencyTasksCreated: { select: { id: true } },
        agencyTasksAssigned: { select: { id: true } },

        ownedCustomers: { select: { id: true } },
        presentationsCreated: { select: { id: true } },
        presentationsAssigned: { select: { id: true } },
        presentationNotes: { select: { id: true } },

        notifications: { select: { id: true } },

        reps: { select: { id: true } },
      },
    });

    if (!user) {
      throw new BadRequestException("User not found");
    }

    const blockers = {
      callcenterLeads: user.callcenterLeads.length,
      managedLeads: user.managedLeads.length,
      salesLeads: user.salesLeads.length,

      activities: user.activities.length,
      stageChanges: user.stageChanges.length,
      audits: user.audits.length,

      tasksCreated: user.tasksCreated.length,
      tasksAssigned: user.tasksAssigned.length,

      crmTasksCreated: user.crmTasksCreated.length,
      crmTasksAssigned: user.crmTasksAssigned.length,
      workProjectsOwned: user.workProjectsOwned.length,

      agenciesManaged: user.agenciesManaged.length,
      agenciesAssigned: user.agenciesAssigned.length,
      agencyNotesAuthored: user.agencyNotesAuthored.length,
      agencyMeetingsAuthored: user.agencyMeetingsAuthored.length,
      agencyTasksCreated: user.agencyTasksCreated.length,
      agencyTasksAssigned: user.agencyTasksAssigned.length,

      ownedCustomers: user.ownedCustomers.length,
      presentationsCreated: user.presentationsCreated.length,
      presentationsAssigned: user.presentationsAssigned.length,
      presentationNotes: user.presentationNotes.length,

      reps: user.reps.length,
    };

    const hasBlockers = Object.values(blockers).some((count) => count > 0);

    if (hasBlockers) {
      throw new BadRequestException({
        message: "This user still has related business records. Deactivate instead of deleting.",
        blockers,
      });
    }

    await this.prisma.refreshToken.deleteMany({
      where: { userId: id },
    });

    await this.prisma.trustedDevice.deleteMany({
      where: { userId: id },
    });

    await this.prisma.loginOtp.deleteMany({
      where: { userId: id },
    });

    await this.prisma.notification.deleteMany({
      where: { userId: id },
    });

    await this.prisma.user.delete({
      where: { id },
    });

    return {
      deleted: true,
      id,
      email: user.email,
    };
  }

  @Delete(":id/force")
  @Roles("ADMIN")
  async forceDeleteUser(@Req() req: any, @Param("id") id: string) {
    const currentUserId = (req.user?.sub || req.user?.id) as string | undefined;

    if (!id) throw new BadRequestException("User id is required");
    if (currentUserId && currentUserId === id) {
      throw new BadRequestException("You cannot force delete your own account");
    }

    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        role: true,
      },
    });

    if (!user) {
      throw new BadRequestException("User not found");
    }

    const isLikelyTestUser =
      user.email.endsWith("@crm.local") ||
      user.email.includes("test") ||
      user.email.includes("demo");

    // if (!isLikelyTestUser) {
    //   throw new ForbiddenException("Force delete is only allowed for test users");
    // }

    await this.prisma.$transaction(async (tx) => {
      const hasWork = await tx.user.count({
        where: {
          id,
          OR: [
            { crmTasksCreated: { some: {} } },
            { crmTasksAssigned: { some: {} } },
            { workProjectsOwned: { some: {} } },
          ],
        },
      });
      if (hasWork) {
        throw new ConflictException({
          code: "WORK_USER_HAS_RECORDS",
          message: "This user has work items or owns work projects. Deactivate the account to preserve work history.",
        });
      }

      await tx.user.updateMany({
        where: { managerId: id },
        data: { managerId: null },
      });

      await tx.lead.updateMany({
        where: { ownerCallCenterId: id },
        data: { ownerCallCenterId: null },
      });

      await tx.lead.updateMany({
        where: { assignedManagerId: id },
        data: { assignedManagerId: null },
      });

      await tx.lead.updateMany({
        where: { assignedSalesId: id },
        data: { assignedSalesId: null },
      });

      await tx.agency.updateMany({
        where: { managerId: id },
        data: { managerId: currentUserId || id },
      });

      await tx.agency.updateMany({
        where: { assignedSalesId: id },
        data: { assignedSalesId: null },
      });

      await tx.customer.updateMany({
        where: { ownerId: id },
        data: { ownerId: null },
      });

      if (currentUserId) {
        await tx.presentation.updateMany({
          where: { assignedSalesId: id },
          data: { assignedSalesId: currentUserId },
        });

        await tx.presentation.updateMany({
          where: { createdById: id },
          data: { createdById: currentUserId },
        });
      }

      await tx.task.deleteMany({
        where: {
          OR: [{ createdById: id }, { assignedToId: id }],
        },
      });

      await tx.agencyTask.deleteMany({
        where: {
          OR: [{ createdById: id }, { assignedToId: id }],
        },
      });

      await tx.agencyNote.deleteMany({
        where: { createdById: id },
      });

      await tx.agencyMeeting.deleteMany({
        where: { createdById: id },
      });

      await tx.presentationNote.deleteMany({
        where: { createdById: id },
      });

      await tx.leadActivity.deleteMany({
        where: { createdById: id },
      });

      await tx.leadStageHistory.deleteMany({
        where: { changedById: id },
      });

      await tx.auditLog.deleteMany({
        where: { actorId: id },
      });

      await tx.refreshToken.deleteMany({
        where: { userId: id },
      });

      await tx.trustedDevice.deleteMany({
        where: { userId: id },
      });

      await tx.loginOtp.deleteMany({
        where: { userId: id },
      });

      await tx.notification.deleteMany({
        where: { userId: id },
      });

      await tx.user.delete({
        where: { id },
      });
    });

    return {
      deleted: true,
      forced: true,
      id,
      email: user.email,
      testUserHeuristic: isLikelyTestUser,
    };
  }
}
