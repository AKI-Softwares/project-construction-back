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
    await prisma.revisitValidation.deleteMany({ where: { visitItemId } });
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

  async setNeedsHuman(id: number, aiResult?: RevisitAnalysis) {
    await prisma.revisitValidation.update({
      where: { id },
      data: {
        status: "NEEDS_HUMAN",
        analyzedAt: new Date(),
        ...(aiResult !== undefined && { aiResult }),
      },
    });
  }

  /**
   * Approval transaction shared by AI and human approval: marks the validation,
   * resolves the NC, sets the ChecklistItem to OK and finalizes the checklist when everything is OK.
   */
  async applyApproval(params: {
    validationId: number;
    nonConformityId: number;
    checklistItemId: number;
    checklistId: number;
    status: "AI_APPROVED" | "HUMAN_APPROVED";
    aiResult?: RevisitAnalysis;
    reviewerId: number | null;
  }) {
    const now = new Date();
    return prisma.$transaction(async (tx) => {
      await tx.revisitValidation.update({
        where: { id: params.validationId },
        data: {
          status: params.status,
          analyzedAt: now,
          ...(params.aiResult !== undefined && { aiResult: params.aiResult }),
          ...(params.reviewerId !== null && { reviewedById: params.reviewerId, reviewedAt: now }),
        },
      });
      await tx.nonConformity.update({
        where: { id: params.nonConformityId },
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
  }

  async markRejected(id: number, reviewerId: number, note?: string) {
    await prisma.revisitValidation.update({
      where: { id },
      data: {
        status: "HUMAN_REJECTED",
        reviewedById: reviewerId,
        reviewedAt: new Date(),
        reviewNote: note ?? null,
      },
    });
  }

  async findStalePending(olderThan: Date, limit: number) {
    return prisma.revisitValidation.findMany({
      where: { status: "PENDING_AI", updatedAt: { lt: olderThan } },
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
