import { prisma } from "../../shared/infra/database/prisma.js";
import type { RevisitAnalysis } from "../../shared/ai/image-analyzer.js";
import type { RevisitStatus } from "./revisit-validation.schema.js";
import { Prisma } from "../../../generated/prisma/client.js";

const LIST_SELECT = {
  id: true,
  status: true,
  aiResult: true,
  attempts: true,
  analyzedAt: true,
  reviewedAt: true,
  reviewNote: true,
  createdAt: true,
  visitItemId: true,
  nonConformity: {
    select: { id: true, description: true, photos: { select: { id: true, url: true } } },
  },
  visitItem: {
    select: {
      visitId: true,
      revisitPhotos: { select: { id: true, url: true } },
      checklistItem: {
        select: {
          apartmentRoomService: {
            select: {
              service: { select: { name: true } },
              apartmentRoom: { select: { name: true } },
            },
          },
        },
      },
    },
  },
} as const;

class StaleValidationError extends Error {}

export class RevisitValidationRepository {
  async findItem(visitItemId: number, companyId: number) {
    return prisma.visitItem.findFirst({
      where: { id: visitItemId, visit: { companyId } },
      select: {
        id: true,
        visit: { select: { status: true, type: true } },
        revisitValidation: { select: { status: true } },
      },
    });
  }

  async countPhotos(visitItemId: number): Promise<number> {
    return prisma.revisitPhoto.count({ where: { visitItemId } });
  }

  async addPhoto(visitItemId: number, url: string, publicId: string, companyId: number) {
    return prisma.revisitPhoto.create({
      data: { visitItemId, url, publicId, companyId },
      select: { id: true, url: true, uploadedAt: true },
    });
  }

  async findPhoto(visitItemId: number, photoId: number) {
    return prisma.revisitPhoto.findFirst({
      where: { id: photoId, visitItemId },
      select: { id: true, publicId: true },
    });
  }

  async deletePhoto(photoId: number) {
    await prisma.revisitPhoto.delete({ where: { id: photoId } });
  }

  async findParentNc(parentVisitId: number, checklistItemId: number) {
    const parentItem = await prisma.visitItem.findFirst({
      where: { visitId: parentVisitId, checklistItemId },
      select: { nonConformity: { select: { id: true, resolvedAt: true } } },
    });
    return parentItem?.nonConformity ?? null;
  }

  async getStatus(visitItemId: number): Promise<RevisitStatus | null> {
    const v = await prisma.revisitValidation.findUnique({
      where: { visitItemId },
      select: { status: true },
    });
    return v?.status ?? null;
  }

  async upsertPending(visitItemId: number, nonConformityId: number, companyId: number) {
    const reset = {
      nonConformityId,
      status: "PENDING_AI" as const,
      aiResult: Prisma.JsonNull,
      attempts: 0,
      analyzedAt: null,
      reviewedById: null,
      reviewedAt: null,
      reviewNote: null,
    };
    return prisma.revisitValidation.upsert({
      where: { visitItemId },
      create: { visitItemId, nonConformityId, companyId },
      update: reset,
      select: { id: true },
    });
  }

  async deleteByItem(visitItemId: number) {
    // Never delete an approved row: the NC is already resolved and the ChecklistItem is OK.
    await prisma.revisitValidation.deleteMany({
      where: { visitItemId, status: { in: ["PENDING_AI", "NEEDS_HUMAN", "HUMAN_REJECTED"] } },
    });
  }

  async findForAnalysis(id: number) {
    return prisma.revisitValidation.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        attempts: true,
        companyId: true,
        nonConformityId: true,
        nonConformity: {
          select: { description: true, photos: { select: { url: true }, orderBy: { id: "asc" } } },
        },
        visitItem: {
          select: {
            id: true,
            visit: { select: { inspectorId: true } },
            revisitPhotos: { select: { url: true }, orderBy: { id: "asc" } },
            checklistItem: {
              select: {
                id: true,
                checklistId: true,
                apartmentRoomService: {
                  select: {
                    service: { select: { name: true } },
                    apartmentRoom: { select: { name: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  async incrementAttempts(id: number): Promise<number> {
    const v = await prisma.revisitValidation.update({
      where: { id },
      data: { attempts: { increment: 1 } },
      select: { attempts: true },
    });
    return v.attempts;
  }

  /** Conditional write: only flips a row that is still in expectedStatus. Returns false when stale. */
  async setNeedsHuman(id: number, expectedStatus: "PENDING_AI", aiResult?: RevisitAnalysis): Promise<boolean> {
    const r = await prisma.revisitValidation.updateMany({
      where: { id, status: expectedStatus },
      data: {
        status: "NEEDS_HUMAN",
        analyzedAt: new Date(),
        ...(aiResult !== undefined && { aiResult }),
      },
    });
    return r.count > 0;
  }

  /**
   * Approval transaction shared by AI and human approval: marks the validation,
   * resolves the NC (only if still unresolved), sets the ChecklistItem to OK and finalizes the checklist when everything is OK.
   * The validation write is conditional on expectedStatus; returns false (and rolls back) when stale.
   */
  async applyApproval(params: {
    validationId: number;
    nonConformityId: number;
    checklistItemId: number;
    checklistId: number;
    status: "AI_APPROVED" | "HUMAN_APPROVED";
    expectedStatus: "PENDING_AI" | "NEEDS_HUMAN";
    aiResult?: RevisitAnalysis;
    reviewerId: number | null;
  }): Promise<boolean> {
    const now = new Date();
    try {
      await prisma.$transaction(async (tx) => {
        const updated = await tx.revisitValidation.updateMany({
          where: { id: params.validationId, status: params.expectedStatus },
          data: {
            status: params.status,
            analyzedAt: now,
            ...(params.aiResult !== undefined && { aiResult: params.aiResult }),
            ...(params.reviewerId !== null && { reviewedById: params.reviewerId, reviewedAt: now }),
          },
        });
        if (updated.count === 0) throw new StaleValidationError();
        // Do not overwrite an NC that was already resolved by hand (keeps its resolvedAt/resolvedById).
        await tx.nonConformity.updateMany({
          where: { id: params.nonConformityId, resolvedAt: null },
          data: { resolvedAt: now, resolvedById: params.reviewerId },
        });
        await tx.checklistItem.update({
          where: { id: params.checklistItemId },
          data: { status: "OK" },
        });
        const notOk = await tx.checklistItem.count({
          where: { checklistId: params.checklistId, status: { not: "OK" } },
        });
        if (notOk === 0) {
          await tx.checklist.update({
            where: { id: params.checklistId },
            data: { status: "FINALIZED", finalizedById: params.reviewerId, finalizedAt: now },
          });
        }
      });
      return true;
    } catch (err) {
      if (err instanceof StaleValidationError) return false;
      throw err;
    }
  }

  async markRejected(id: number, reviewerId: number, note?: string): Promise<boolean> {
    const r = await prisma.revisitValidation.updateMany({
      where: { id, status: "NEEDS_HUMAN" },
      data: {
        status: "HUMAN_REJECTED",
        reviewedById: reviewerId,
        reviewedAt: new Date(),
        reviewNote: note ?? null,
      },
    });
    return r.count > 0;
  }

  /**
   * Undoes an approval (AI or human): the NC is open again, the parent checklist item goes back to NOK and the
   * checklist leaves FINALIZED. The validation is kept as HUMAN_REJECTED with the reviewer and a note, so there is
   * no enum/migration change and the history stays auditable. Returns false if the row is no longer approved.
   */
  async reopenApproval(params: {
    validationId: number;
    nonConformityId: number;
    checklistItemId: number;
    checklistId: number;
    reviewerId: number;
    note: string;
  }): Promise<boolean> {
    try {
      await prisma.$transaction(async (tx) => {
        const updated = await tx.revisitValidation.updateMany({
          where: { id: params.validationId, status: { in: ["AI_APPROVED", "HUMAN_APPROVED"] } },
          data: {
            status: "HUMAN_REJECTED",
            reviewedById: params.reviewerId,
            reviewedAt: new Date(),
            reviewNote: params.note,
          },
        });
        if (updated.count === 0) throw new StaleValidationError();
        await tx.nonConformity.update({
          where: { id: params.nonConformityId },
          data: { resolvedAt: null, resolvedById: null },
        });
        await tx.checklistItem.update({
          where: { id: params.checklistItemId },
          data: { status: "NOK" },
        });
        await tx.checklist.updateMany({
          where: { id: params.checklistId, status: "FINALIZED" },
          data: { status: "PENDING", finalizedById: null, finalizedAt: null },
        });
      });
      return true;
    } catch (err) {
      if (err instanceof StaleValidationError) return false;
      throw err;
    }
  }

  async findStalePending(olderThan: Date, limit: number, companyId?: number) {
    return prisma.revisitValidation.findMany({
      where: {
        status: "PENDING_AI",
        updatedAt: { lt: olderThan },
        ...(companyId !== undefined && { companyId }),
      },
      select: { id: true },
      orderBy: { updatedAt: "asc" },
      take: limit,
    });
  }

  async list(companyId: number, status?: RevisitStatus) {
    return prisma.revisitValidation.findMany({
      where: { companyId, ...(status && { status }) },
      select: LIST_SELECT,
      orderBy: { createdAt: "desc" },
    });
  }

  async findByIdForReview(id: number, companyId: number) {
    return prisma.revisitValidation.findFirst({
      where: { id, companyId },
      select: {
        id: true,
        status: true,
        nonConformityId: true,
        visitItem: {
          select: {
            visit: { select: { inspectorId: true } },
            checklistItem: { select: { id: true, checklistId: true } },
          },
        },
      },
    });
  }
}
