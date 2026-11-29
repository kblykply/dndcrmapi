import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { NotificationsService } from "../notifications/notifications.service";
import { Prisma } from "@prisma/client";
import type { ActivityType, LeadStatus, Role } from "../common/types";
import { canEditCoreFields, canTransition } from "./lead.rules";
import {
  BULK_LEAD_MAX_ROWS,
  type BulkLeadRow,
  leadPhoneKey,
  normalizeBulkLeadRows,
} from "./lead-bulk";

type ReqUser = { id: string; role: Role; email: string };
type LeadInterestFilter = "active" | "notInterested" | "all";

type LeadRow = Prisma.LeadGetPayload<{}>;

type LeadDetailRow = Prisma.LeadGetPayload<{
  include: {
    activities: true;
    stageHistory: true;
    ownerCallCenter: {
      select: { id: true; name: true; email: true };
    };
    assignedManager: {
      select: { id: true; name: true; email: true };
    };
    assignedSales: {
      select: { id: true; name: true; email: true };
    };
  };
}>;

type ManagerLite = {
  id: string;
  role: Role;
  isActive: boolean;
};

type SalesLite = {
  id: string;
  role: Role;
  isActive: boolean;
};

type BulkLeadLite = {
  id: string;
  fullName: string;
};

type AgencyLite = { id: string; name: string };

type ExistingPhoneMatch = {
  id: string;
  fullName: string;
  phone: string;
  status: string;
  agencyName: string | null;
  phoneKey: string;
};

type BulkLeadInput = {
  agencyId?: string | null;
  source?: string | null;
  dryRun?: boolean;
  rows?: unknown;
};

const LEAD_AGENCY_SELECT = { select: { id: true, name: true } } as const;

@Injectable()
export class LeadsService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private notifications: NotificationsService,
  ) {}

  private sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private isRetryablePrismaError(error: any) {
    const code = error?.code;
    const message = String(error?.message || "");
    const causeMessage = String(error?.cause?.message || "");
    const originalMessage = String(error?.cause?.originalMessage || "");

    const text = `${message} ${causeMessage} ${originalMessage}`;

    return (
      code === "P2028" ||
      text.includes("Unable to start a transaction in the given time") ||
      text.includes("Transaction API error") ||
      text.includes("MaxClientsInSessionMode") ||
      text.includes("max clients reached") ||
      text.includes(
        "Timed out fetching a new connection from the connection pool",
      )
    );
  }

  private async withRetry<T>(
    fn: () => Promise<T>,
    retries = 2,
    waitMs = 150,
  ): Promise<T> {
    let lastError: any;

    for (let i = 0; i <= retries; i++) {
      try {
        return await fn();
      } catch (error: any) {
        lastError = error;

        if (!this.isRetryablePrismaError(error) || i === retries) {
          throw error;
        }

        await this.sleep(waitMs * (i + 1));
      }
    }

    throw lastError;
  }

  private leadLink(leadId: string) {
    return `/leads/${leadId}`;
  }

  private async notifyLeadUser(
    actor: ReqUser,
    userId: string | null | undefined,
    input: {
      type:
        | "LEAD_ASSIGNED"
        | "LEAD_STATUS_CHANGED"
        | "LEAD_SENT_TO_MANAGER";
      title: string;
      message: string;
      leadId: string;
      metaJson?: any;
    },
  ) {
    if (!userId || userId === actor.id) return;

    await this.notifications.createForUser({
      userId,
      type: input.type,
      title: input.title,
      message: input.message,
      entityType: "Lead",
      entityId: input.leadId,
      link: this.leadLink(input.leadId),
      metaJson: {
        actorId: actor.id,
        leadId: input.leadId,
        ...(input.metaJson || {}),
      },
    });
  }

  private async notifyLeadUsers(
    actor: ReqUser,
    userIds: Array<string | null | undefined>,
    input: {
      type: "LEAD_STATUS_CHANGED";
      title: string;
      message: string;
      leadId: string;
      metaJson?: any;
    },
  ) {
    const recipients = Array.from(
      new Set(userIds.filter((id): id is string => Boolean(id && id !== actor.id))),
    );

    if (recipients.length === 0) return;

    await this.notifications.createManyForUsers(recipients, {
      type: input.type,
      title: input.title,
      message: input.message,
      entityType: "Lead",
      entityId: input.leadId,
      link: this.leadLink(input.leadId),
      metaJson: {
        actorId: actor.id,
        leadId: input.leadId,
        ...(input.metaJson || {}),
      },
    });
  }

  private async getAccessibleLeadOrThrow(
    user: ReqUser,
    leadId: string,
  ): Promise<LeadRow> {
    const lead = await this.withRetry<LeadRow | null>(() =>
      this.prisma.lead.findUnique({
        where: { id: leadId },
      }),
    );

    if (!lead) {
      throw new NotFoundException("Lead not found");
    }

    if (user.role === "ADMIN" || user.role === "MANAGER") {
      return lead;
    }

    if (user.role === "CALLCENTER") {
      return lead;
    }

    if (user.role === "SALES" && lead.assignedSalesId === user.id) {
      return lead;
    }

    throw new ForbiddenException("No access");
  }

  async listFollowups(user: ReqUser, range?: string) {
    const now = new Date();
    const where: any = { archivedAt: null };

    if (user.role === "ADMIN" || user.role === "MANAGER") {
      // full access
    } else if (user.role === "CALLCENTER") {
      // Callcenter handles the shared lead queue, regardless of the original owner.
    } else if (user.role === "SALES") {
      where.assignedSalesId = user.id;
    } else {
      throw new ForbiddenException("No access");
    }

    if (range === "today") {
      const start = new Date(now);
      start.setHours(0, 0, 0, 0);

      const end = new Date(now);
      end.setHours(23, 59, 59, 999);

      where.nextFollowUpAt = { gte: start, lte: end };
    } else if (range === "overdue") {
      where.nextFollowUpAt = { lt: now };
    } else if (range === "week") {
      const end = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      where.nextFollowUpAt = { gte: now, lte: end };
    } else if (range === "missing") {
      where.nextFollowUpAt = null;
      where.status = {
        in: ["NEW", "WORKING", "SALES_READY", "MANAGER_REVIEW", "ASSIGNED"],
      };
    } else {
      where.nextFollowUpAt = { lte: now };
    }

    return this.withRetry<
      Array<{
        id: string;
        fullName: string;
        phone: string;
        email: string | null;
        source: string | null;
        status: string;
        nextFollowUpAt: Date | null;
        lastActivityAt: Date | null;
        assignedManagerId: string | null;
        assignedSalesId: string | null;
        ownerCallCenterId: string | null;
        ownerCallCenter: { id: string; name: string; email: string } | null;
        assignedManager: { id: string; name: string; email: string } | null;
        assignedSales: { id: string; name: string; email: string } | null;
      }>
    >(() =>
      this.prisma.lead.findMany({
        where,
        select: {
          id: true,
          fullName: true,
          phone: true,
          email: true,
          source: true,
          status: true,
          nextFollowUpAt: true,
          lastActivityAt: true,
          assignedManagerId: true,
          assignedSalesId: true,
          ownerCallCenterId: true,
          ownerCallCenter: {
            select: { id: true, name: true, email: true },
          },
          assignedManager: {
            select: { id: true, name: true, email: true },
          },
          assignedSales: {
            select: { id: true, name: true, email: true },
          },
        },
        orderBy: [
          { nextFollowUpAt: "asc" },
          { lastActivityAt: "desc" },
          { createdAt: "desc" },
        ],
        take: 200,
      }),
    );
  }

  async createLead(
    user: ReqUser,
    data: {
      fullName: string;
      phone: string;
      email?: string;
      source?: string;
      agencyId?: string | null;
    },
  ) {
    if (user.role !== "CALLCENTER" && user.role !== "ADMIN") {
      throw new ForbiddenException("Only callcenter can create leads");
    }

    const fullName = String(data.fullName || "").trim();
    const phone = String(data.phone || "").trim();
    const email = data.email?.trim() || undefined;
    const source = data.source?.trim() || undefined;
    const agency = await this.resolveAgency(data.agencyId);

    if (!fullName) {
      throw new BadRequestException("fullName is required");
    }

    if (!phone) {
      throw new BadRequestException("phone is required");
    }

    const lead = await this.withRetry<LeadRow>(() =>
      this.prisma.lead.create({
        data: {
          fullName,
          phone,
          email,
          source,
          status: "NEW",
          newPriorityAt: new Date(),
          ownerCallCenterId: user.role === "CALLCENTER" ? user.id : null,
          agencyId: agency?.id ?? null,
        },
      }),
    );

    await this.audit.log(user, "LEAD_CREATE", "Lead", lead.id, {
      fullName: lead.fullName,
      phone: lead.phone,
      ...(agency ? { agencyId: agency.id, agencyName: agency.name } : {}),
    });

    return { ...lead, agency };
  }

  private async resolveAgency(value?: string | null): Promise<AgencyLite | null> {
    const agencyId = typeof value === "string" ? value.trim() : "";
    if (!agencyId) return null;

    const agency = await this.withRetry<AgencyLite | null>(() =>
      this.prisma.agency.findUnique({
        where: { id: agencyId },
        select: { id: true, name: true },
      }),
    );

    if (!agency) {
      throw new BadRequestException("Selected agency not found");
    }

    return agency;
  }

  /**
   * Agency names for the lead forms. Callcenter cannot open the agency module, so this
   * returns only what is needed to pick one: no contacts, notes or sales owners.
   */
  async listAgencyOptions(user: ReqUser, q?: string) {
    if (!["ADMIN", "MANAGER", "CALLCENTER", "SALES"].includes(user.role)) {
      throw new ForbiddenException("No access");
    }

    const search = String(q || "").trim();
    const items = await this.withRetry<
      Array<{ id: string; name: string; city: string | null; status: string }>
    >(() =>
      this.prisma.agency.findMany({
        where: search
          ? { name: { contains: search, mode: "insensitive" } }
          : undefined,
        select: { id: true, name: true, city: true, status: true },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: 500,
      }),
    );

    return { items };
  }

  private async findExistingByPhoneKeys(
    keys: string[],
  ): Promise<ExistingPhoneMatch[]> {
    if (keys.length === 0) return [];

    // Phones are stored as typed ("+90 533…", "0533…"), so compare normalized digits.
    return this.withRetry<ExistingPhoneMatch[]>(
      () => this.prisma.$queryRaw`
        SELECT l."id", l."fullName", l."phone", l."status"::text AS "status",
               a."name" AS "agencyName",
               right(regexp_replace(l."phone", '[^0-9]', '', 'g'), 10) AS "phoneKey"
        FROM "Lead" l
        LEFT JOIN "Agency" a ON a."id" = l."agencyId"
        WHERE l."archivedAt" IS NULL
          AND right(regexp_replace(l."phone", '[^0-9]', '', 'g'), 10) = ANY(${keys}::text[])
        ORDER BY l."createdAt" ASC
      `,
    );
  }

  /**
   * Enter many people at once, optionally on behalf of an agency (emlakçı).
   * dryRun only checks the rows. A real run re-checks and creates READY rows only:
   * invalid rows, repeats inside the list and people already in the CRM are skipped.
   */
  async bulkCreateLeads(user: ReqUser, input: BulkLeadInput) {
    if (user.role !== "CALLCENTER" && user.role !== "ADMIN") {
      throw new ForbiddenException("Only callcenter can create leads");
    }

    if (!Array.isArray(input?.rows) || input.rows.length === 0) {
      throw new BadRequestException("rows must be a non-empty array");
    }

    if (input.rows.length > BULK_LEAD_MAX_ROWS) {
      throw new BadRequestException(
        `At most ${BULK_LEAD_MAX_ROWS} rows can be entered at once`,
      );
    }

    const dryRun = input.dryRun === true;
    const agency = await this.resolveAgency(input.agencyId);
    const source =
      String(input.source ?? "").trim().slice(0, 160) ||
      (agency ? `Acente: ${agency.name}` : null);

    const rows = normalizeBulkLeadRows(input.rows);
    const readyKeys = Array.from(
      new Set(rows.filter((r) => r.status === "READY").map((r) => r.phoneKey)),
    );
    const existing = await this.findExistingByPhoneKeys(readyKeys);
    const existingByKey = new Map<string, ExistingPhoneMatch>();
    for (const match of existing) {
      if (!existingByKey.has(match.phoneKey)) existingByKey.set(match.phoneKey, match);
    }

    const checked = rows.map((row) => {
      const match =
        row.status === "READY" ? existingByKey.get(row.phoneKey) : undefined;
      return match
        ? { ...row, status: "EXISTING" as const, existingLead: match }
        : { ...row, existingLead: undefined as ExistingPhoneMatch | undefined };
    });

    const ready = checked.filter((row) => row.status === "READY");
    const createdIdByKey = new Map<string, string>();

    if (!dryRun && ready.length > 0) {
      const ownerCallCenterId = user.role === "CALLCENTER" ? user.id : null;
      const batchId = `bulk-${Date.now().toString(36)}-${user.id.slice(-6)}`;

      const created = await this.withRetry<Array<{ id: string; phone: string }>>(
        () =>
          this.prisma.$transaction(async (tx: any) => {
            const leads: Array<{ id: string; phone: string }> =
              await tx.lead.createManyAndReturn({
                data: ready.map((row) => ({
                  fullName: row.fullName,
                  phone: row.phone,
                  email: row.email,
                  notes: row.notes,
                  source,
                  status: "NEW",
                  // A presented list should not push fresh inbound leads down the queue.
                  newPriorityAt: null,
                  ownerCallCenterId,
                  agencyId: agency?.id ?? null,
                })),
                select: { id: true, phone: true },
              });

            await tx.auditLog.createMany({
              data: leads.map((lead) => ({
                actorId: user.id,
                action: "LEAD_BULK_CREATE",
                entityType: "Lead",
                entityId: lead.id,
                metaJson: {
                  batchId,
                  agencyId: agency?.id ?? null,
                  agencyName: agency?.name ?? null,
                  source,
                },
              })),
            });

            return leads;
          }),
      );

      // READY rows have unique phone keys, so the key maps each created lead to its row.
      for (const lead of created) {
        createdIdByKey.set(leadPhoneKey(lead.phone), lead.id);
      }
    }

    const resultRows = checked.map((row) => {
      const leadId = createdIdByKey.get(row.phoneKey);
      const status =
        row.status === "READY" && leadId ? ("CREATED" as const) : row.status;
      return {
        index: row.index,
        fullName: row.fullName,
        phone: row.phone,
        email: row.email,
        status,
        ...(row.reason ? { reason: row.reason } : {}),
        ...(row.duplicateOf !== undefined ? { duplicateOf: row.duplicateOf } : {}),
        ...(leadId ? { leadId } : {}),
        ...(row.existingLead
          ? {
              existingLead: {
                id: row.existingLead.id,
                fullName: row.existingLead.fullName,
                status: row.existingLead.status,
                agencyName: row.existingLead.agencyName,
              },
            }
          : {}),
      };
    });

    const count = (status: BulkLeadRow["status"]) =>
      resultRows.filter((row) => row.status === status).length;

    return {
      dryRun,
      agency,
      source,
      summary: {
        total: resultRows.length,
        ready: count("READY"),
        created: count("CREATED"),
        invalid: count("INVALID"),
        duplicateInBatch: count("DUPLICATE_IN_BATCH"),
        existing: count("EXISTING"),
      },
      rows: resultRows,
    };
  }

  async listLeads(
    user: ReqUser,
    opts?: {
      status?: LeadStatus;
      page?: number;
      pageSize?: number;
      q?: string;
      interest?: string;
      includeTotal?: boolean;
      agencyId?: string;
    },
  ) {
    const page = Math.max(1, Number(opts?.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(opts?.pageSize || 25)));
    const skip = (page - 1) * pageSize;
    const q = (opts?.q || "").trim();

    const where: any = {
      archivedAt: null,
    };
    const and: any[] = [];

    if (opts?.status) {
      where.status = opts.status as any;
    }

    const agencyFilter = String(opts?.agencyId || "").trim();
    if (agencyFilter === "any") {
      where.agencyId = { not: null };
    } else if (agencyFilter === "none") {
      where.agencyId = null;
    } else if (agencyFilter) {
      where.agencyId = agencyFilter;
    }

    if (user.role === "ADMIN" || user.role === "MANAGER") {
      // full access
    } else if (user.role === "CALLCENTER") {
      // Callcenter handles the shared lead queue, regardless of the original owner.
    } else if (user.role === "SALES") {
      where.assignedSalesId = user.id;
    } else {
      throw new ForbiddenException("No access");
    }

    if (q) {
      and.push({
        OR: [
          { fullName: { contains: q, mode: "insensitive" } },
          { phone: { contains: q, mode: "insensitive" } },
          { email: { contains: q, mode: "insensitive" } },
          { source: { contains: q, mode: "insensitive" } },
          { agency: { is: { name: { contains: q, mode: "insensitive" } } } },
        ],
      });
    }

    const interest = opts?.interest as LeadInterestFilter | undefined;

    if (interest === "active") {
      and.push({
        activities: {
          none: { callOutcome: "NOT_INTERESTED" },
        },
      });
    } else if (interest === "notInterested") {
      and.push({
        activities: {
          some: { callOutcome: "NOT_INTERESTED" },
        },
      });
    } else if (interest && interest !== "all") {
      throw new BadRequestException("Invalid interest filter");
    }

    if (and.length) {
      where.AND = and;
    }

    // List screens only use scalar fields; owner details belong to getLead.
    const rows = await this.withRetry<LeadRow[]>(() =>
      this.prisma.lead.findMany({
        where,
        orderBy: [
          { newPriorityAt: { sort: "desc", nulls: "last" } },
          { nextFollowUpAt: "asc" },
          { lastActivityAt: "desc" },
          { createdAt: "desc" },
          { id: "asc" },
        ],
        skip,
        take: pageSize,
      }),
    );
    const items = await this.attachAgencyNames(rows);

    // A caller with a recent total can page without another database round trip.
    if (opts?.includeTotal === false) {
      return { items, page, pageSize };
    }

    const total = await this.withRetry<number>(() =>
      this.prisma.lead.count({
        where,
      }),
    );

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  // One small lookup for the agency names on this page, only when a row has an agency.
  // Pages without agency leads are returned unchanged.
  private async attachAgencyNames<T extends { agencyId?: string | null }>(
    rows: T[],
  ): Promise<Array<T & { agency?: AgencyLite | null }>> {
    const ids = Array.from(
      new Set(rows.map((row) => row.agencyId).filter((id): id is string => !!id)),
    );
    if (ids.length === 0) return rows;

    const agencies = await this.withRetry<AgencyLite[]>(() =>
      this.prisma.agency.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true },
      }),
    );
    const byId = new Map(agencies.map((agency) => [agency.id, agency]));
    return rows.map((row) => ({
      ...row,
      agency: (row.agencyId && byId.get(row.agencyId)) || null,
    }));
  }

  async getLead(user: ReqUser, leadId: string) {
    await this.getAccessibleLeadOrThrow(user, leadId);

    return this.withRetry<LeadDetailRow | null>(() =>
      this.prisma.lead.findUnique({
        where: { id: leadId },
        include: {
          activities: {
            orderBy: { createdAt: "desc" },
            take: 200,
          },
          stageHistory: {
            orderBy: { changedAt: "desc" },
            take: 200,
          },
          ownerCallCenter: {
            select: { id: true, name: true, email: true },
          },
          assignedManager: {
            select: { id: true, name: true, email: true },
          },
          assignedSales: {
            select: { id: true, name: true, email: true },
          },
          agency: LEAD_AGENCY_SELECT,
        },
      }),
    );
  }

  async updateLeadCore(user: ReqUser, leadId: string, patch: any) {
    const lead = await this.getAccessibleLeadOrThrow(user, leadId);

    if (!canEditCoreFields(user.role, lead.status as any)) {
      throw new ForbiddenException("Lead core fields locked");
    }

    const data: any = {};

    if (patch.fullName !== undefined) {
      data.fullName = String(patch.fullName || "").trim();
      if (!data.fullName) {
        throw new BadRequestException("fullName is required");
      }
    }

    if (patch.phone !== undefined) {
      data.phone = String(patch.phone || "").trim();
      if (!data.phone) {
        throw new BadRequestException("phone is required");
      }
    }

    if (patch.email !== undefined) {
      data.email = patch.email ? String(patch.email).trim() : null;
    }

    if (patch.source !== undefined) {
      data.source = patch.source ? String(patch.source).trim() : null;
    }

    if (patch.agencyId !== undefined) {
      const agency = await this.resolveAgency(patch.agencyId);
      const nextAgencyId = agency?.id ?? null;
      const currentAgencyId = (lead as any).agencyId ?? null;

      // Linking an unattributed lead is routine; moving or removing an agency's
      // claim affects commissions, so only managers and admins may do it.
      if (
        currentAgencyId &&
        nextAgencyId !== currentAgencyId &&
        user.role !== "ADMIN" &&
        user.role !== "MANAGER"
      ) {
        throw new ForbiddenException(
          "Only a manager or admin can change the agency of a lead",
        );
      }

      if (nextAgencyId !== currentAgencyId) data.agencyId = nextAgencyId;
    }

    if (patch.nextFollowUpAt !== undefined) {
      data.nextFollowUpAt = patch.nextFollowUpAt
        ? new Date(patch.nextFollowUpAt)
        : null;

      if (data.nextFollowUpAt && Number.isNaN(data.nextFollowUpAt.getTime())) {
        throw new BadRequestException("Invalid nextFollowUpAt");
      }
    }

    if (Object.keys(data).length === 0) {
      throw new BadRequestException("No valid fields to update");
    }

    const updated = await this.withRetry<LeadRow>(() =>
      this.prisma.lead.update({
        where: { id: leadId },
        data,
        include: { agency: LEAD_AGENCY_SELECT },
      }),
    );

    await this.audit.log(user, "LEAD_UPDATE_CORE", "Lead", leadId, {
      ...data,
      ...("agencyId" in data
        ? { previousAgencyId: (lead as any).agencyId ?? null }
        : {}),
    });
    return updated;
  }

  async updateLeadFollowUp(
    user: ReqUser,
    leadId: string,
    input: { nextFollowUpAt?: string | null },
  ) {
    await this.getAccessibleLeadOrThrow(user, leadId);

    if (input.nextFollowUpAt === undefined) {
      throw new BadRequestException("nextFollowUpAt is required");
    }

    const nextFollowUpAt = input.nextFollowUpAt
      ? new Date(input.nextFollowUpAt)
      : null;

    if (nextFollowUpAt && Number.isNaN(nextFollowUpAt.getTime())) {
      throw new BadRequestException("Invalid nextFollowUpAt");
    }

    const updated = await this.withRetry<LeadRow>(() =>
      this.prisma.lead.update({
        where: { id: leadId },
        data: { nextFollowUpAt },
      }),
    );

    await this.audit.log(user, "LEAD_FOLLOW_UP_UPDATE", "Lead", leadId, {
      nextFollowUpAt: nextFollowUpAt ? nextFollowUpAt.toISOString() : null,
    });

    return updated;
  }

  async addActivity(
    user: ReqUser,
    leadId: string,
    input: {
      type: ActivityType;
      summary: string;
      details?: string;
      callOutcome?: string;
      lastContactAt?: string;
      nextFollowUpAt?: string;
    },
  ) {
    await this.getAccessibleLeadOrThrow(user, leadId);

    const summary = String(input.summary || "").trim();
    if (!summary) {
      throw new BadRequestException("summary is required");
    }

    const lastContactAt = input.lastContactAt
      ? new Date(input.lastContactAt)
      : undefined;
    const nextFollowUpAt = input.nextFollowUpAt
      ? new Date(input.nextFollowUpAt)
      : undefined;

    if (lastContactAt && Number.isNaN(lastContactAt.getTime())) {
      throw new BadRequestException("Invalid lastContactAt");
    }

    if (nextFollowUpAt && Number.isNaN(nextFollowUpAt.getTime())) {
      throw new BadRequestException("Invalid nextFollowUpAt");
    }

    const allowedOutcomes = new Set([
      "OPENED",
      "NO_ANSWER",
      "BUSY",
      "UNREACHABLE",
      "CALL_AGAIN",
      "INTERESTED",
      "NOT_INTERESTED",
      "QUALIFIED",
      "WON",
      "LOST",
      "WRONG_NUMBER",
    ]);

    let callOutcome: string | undefined;

    if (input.type === "CALL" && input.callOutcome) {
      if (!allowedOutcomes.has(input.callOutcome)) {
        throw new BadRequestException("Invalid callOutcome");
      }
      callOutcome = input.callOutcome;
    }

    const act = await this.withRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const activity = await tx.leadActivity.create({
          data: {
            leadId,
            type: input.type as any,
            summary,
            details: input.details,
            callOutcome: callOutcome as any,
            createdById: user.id,
          },
        });

        await tx.lead.update({
          where: { id: leadId },
          data: {
            lastActivityAt: new Date(),
            ...(["CALL", "WHATSAPP", "EMAIL", "MEETING"].includes(input.type)
              ? { newPriorityAt: null }
              : {}),
            ...(lastContactAt ? { lastContactAt } : {}),
            ...(nextFollowUpAt ? { nextFollowUpAt } : {}),
          },
        });
        return activity;
      }),
    );

    await this.audit.log(user, "LEAD_ACTIVITY_ADD", "Lead", leadId, {
      type: input.type,
      summary,
      callOutcome: callOutcome ?? null,
      nextFollowUpAt: nextFollowUpAt ? nextFollowUpAt.toISOString() : null,
    });

    return act;
  }

  async changeStatus(user: ReqUser, leadId: string, to: LeadStatus) {
    const lead = await this.getAccessibleLeadOrThrow(user, leadId);

    if (lead.status === to) {
      return this.withRetry<LeadRow | null>(() =>
        this.prisma.lead.findUnique({
          where: { id: leadId },
        }),
      );
    }

    if (!canTransition(lead.status as any, to)) {
      throw new BadRequestException("Invalid status transition");
    }

    if (
      to === "MANAGER_REVIEW" &&
      user.role !== "CALLCENTER" &&
      user.role !== "ADMIN"
    ) {
      throw new ForbiddenException("Only callcenter can submit to manager");
    }

    if (to === "ASSIGNED" && user.role !== "MANAGER" && user.role !== "ADMIN") {
      throw new ForbiddenException("Only manager can assign");
    }

    if (
      (to === "WON" || to === "LOST") &&
      user.role !== "SALES" &&
      user.role !== "MANAGER" &&
      user.role !== "ADMIN"
    ) {
      throw new ForbiddenException("Only sales/manager can close");
    }

    const updated = await this.withRetry<LeadRow>(() =>
      this.prisma.$transaction(async (tx) => {
        const u = await tx.lead.update({
          where: { id: leadId },
          data: { status: to as any, newPriorityAt: null },
        });

        await tx.leadStageHistory.create({
          data: {
            leadId,
            fromStatus: lead.status as any,
            toStatus: to as any,
            changedById: user.id,
          },
        });

        await tx.leadActivity.create({
          data: {
            leadId,
            type: "STATUS_CHANGE" as any,
            summary: `Status: ${lead.status} → ${to}`,
            createdById: user.id,
          },
        });

        await tx.lead.update({
          where: { id: leadId },
          data: { lastActivityAt: new Date() },
        });

        return u;
      }),
    );

    await this.audit.log(user, "LEAD_STATUS_CHANGE", "Lead", leadId, {
      from: lead.status,
      to,
    });

    await this.notifyLeadUsers(
      user,
      [updated.assignedManagerId, updated.assignedSalesId, updated.ownerCallCenterId],
      {
        type: "LEAD_STATUS_CHANGED",
        title: "Lead status updated",
        message: `${lead.fullName}: ${lead.status} -> ${to}`,
        leadId,
        metaJson: {
          fromStatus: lead.status,
          toStatus: to,
        },
      },
    );

    return updated;
  }

async sendToManager(user: ReqUser, leadId: string, managerId: string) {
  const lead = await this.getAccessibleLeadOrThrow(user, leadId);

  if (user.role !== "CALLCENTER" && user.role !== "ADMIN") {
    throw new ForbiddenException("Only callcenter can send");
  }

  // 🚀 Allow direct send from early stages
  const allowedStatuses: LeadStatus[] = ["NEW", "WORKING", "SALES_READY"];

  if (!allowedStatuses.includes(lead.status as LeadStatus)) {
    throw new BadRequestException(
      "Lead must be NEW, WORKING or SALES_READY to send to manager",
    );
  }

  const manager = await this.withRetry<ManagerLite | null>(() =>
    this.prisma.user.findUnique({
      where: { id: managerId },
      select: { id: true, role: true, isActive: true },
    }),
  );

  if (!manager || !manager.isActive) {
    throw new BadRequestException("Manager not found or inactive");
  }

  if (manager.role !== "MANAGER" && manager.role !== "ADMIN") {
    throw new BadRequestException("Selected user is not a MANAGER");
  }

  const updated = await this.withRetry<LeadRow>(() =>
    this.prisma.$transaction(async (tx) => {
      // 🔥 Direct jump → MANAGER_REVIEW
      const u = await tx.lead.update({
        where: { id: leadId },
        data: {
          status: "MANAGER_REVIEW" as any,
          assignedManagerId: managerId,
          newPriorityAt: null,
          lastActivityAt: new Date(),
        },
      });

      // 📌 stage history
      await tx.leadStageHistory.create({
        data: {
          leadId,
          fromStatus: lead.status as any,
          toStatus: "MANAGER_REVIEW" as any,
          changedById: user.id,
        },
      });

      // 📌 activity log (clear + readable)
      await tx.leadActivity.create({
        data: {
          leadId,
          type: "ASSIGNMENT" as any,
          summary: "Sent to Manager",
          details: `Auto flow: ${lead.status} → MANAGER_REVIEW | Manager: ${managerId}`,
          createdById: user.id,
        },
      });

      return u;
    }),
  );

  await this.audit.log(user, "LEAD_SEND_MANAGER", "Lead", leadId, {
    managerId,
    fromStatus: lead.status,
    toStatus: "MANAGER_REVIEW",
    autoFlow: true,
  });

  await this.notifyLeadUser(user, managerId, {
    type: "LEAD_SENT_TO_MANAGER",
    title: "Lead sent to manager review",
    message: `${lead.fullName} was sent to you for review.`,
    leadId,
    metaJson: {
      fromStatus: lead.status,
      toStatus: "MANAGER_REVIEW",
    },
  });

  return updated;
}

  async assignToSales(user: ReqUser, leadId: string, salesId: string) {
    const lead = await this.getAccessibleLeadOrThrow(user, leadId);

    if (user.role !== "MANAGER" && user.role !== "ADMIN") {
      throw new ForbiddenException("Only manager can assign");
    }

    const isFromReview = lead.status === "MANAGER_REVIEW";
    const isReassign = lead.status === "ASSIGNED";

    if (!isFromReview && !isReassign) {
      throw new BadRequestException("Lead must be in MANAGER_REVIEW or ASSIGNED");
    }

    const sales = await this.withRetry<SalesLite | null>(() =>
      this.prisma.user.findUnique({
        where: { id: salesId },
        select: { id: true, role: true, isActive: true },
      }),
    );

    if (!sales || !sales.isActive) {
      throw new BadRequestException("Selected sales user not found or inactive");
    }

    if (sales.role !== "SALES") {
      throw new BadRequestException("Selected user is not a SALES rep");
    }

    const updated = await this.withRetry<LeadRow>(() =>
      this.prisma.$transaction(async (tx) => {
        const nextStatus = isFromReview ? ("ASSIGNED" as any) : lead.status;

        const u = await tx.lead.update({
          where: { id: leadId },
          data: {
            status: nextStatus,
            assignedSalesId: salesId,
            newPriorityAt: null,
          },
        });

        if (isFromReview) {
          await tx.leadStageHistory.create({
            data: {
              leadId,
              fromStatus: lead.status as any,
              toStatus: "ASSIGNED" as any,
              changedById: user.id,
            },
          });
        }

        await tx.leadActivity.create({
          data: {
            leadId,
            type: "ASSIGNMENT" as any,
            summary: isReassign ? "Reassigned to Sales" : "Assigned to Sales",
            details: salesId,
            createdById: user.id,
          },
        });

        await tx.lead.update({
          where: { id: leadId },
          data: { lastActivityAt: new Date() },
        });

        return u;
      }),
    );

    await this.audit.log(
      user,
      isReassign ? "LEAD_REASSIGN_SALES" : "LEAD_ASSIGN_SALES",
      "Lead",
      leadId,
      { salesId },
    );

    await this.notifyLeadUser(user, salesId, {
      type: "LEAD_ASSIGNED",
      title: isReassign ? "Lead reassigned to you" : "Lead assigned to you",
      message: `${lead.fullName} is now assigned to you.`,
      leadId,
      metaJson: {
        fromStatus: lead.status,
        toStatus: updated.status,
        isReassign,
      },
    });

    return updated;
  }

  async bulkDelete(user: ReqUser, body: { ids: string[] }) {
    if (user.role !== "ADMIN" && user.role !== "MANAGER") {
      throw new ForbiddenException("Only admin or manager can bulk delete leads");
    }

    const ids = Array.isArray(body?.ids) ? body.ids.filter(Boolean) : [];

    if (ids.length === 0) {
      throw new BadRequestException("Silinecek lead seçilmedi.");
    }

    const existing = await this.withRetry<BulkLeadLite[]>(() =>
      this.prisma.lead.findMany({
        where: { id: { in: ids } },
        select: { id: true, fullName: true },
      }),
    );

    if (existing.length === 0) {
      throw new BadRequestException("Seçilen leadler bulunamadı.");
    }

    const existingIds = existing.map((x) => x.id);

    await this.withRetry<void>(() =>
      this.prisma.$transaction(async (tx) => {
        await tx.leadActivity.deleteMany({
          where: {
            leadId: { in: existingIds },
          },
        });

        await tx.leadStageHistory.deleteMany({
          where: {
            leadId: { in: existingIds },
          },
        });

        // Work items remain independent; the lead FK detaches them on deletion.

        if ((tx as any).task) {
          await (tx as any).task.deleteMany({
            where: {
              leadId: { in: existingIds },
            },
          });
        }

        await tx.lead.deleteMany({
          where: {
            id: { in: existingIds },
          },
        });
      }),
    );

    await this.audit.log(user, "LEAD_BULK_DELETE", "Lead", "bulk", {
      count: existingIds.length,
      ids: existingIds,
      names: existing.map((x) => x.fullName),
    });

    return {
      deletedCount: existingIds.length,
      ids: existingIds,
    };
  }
}
