import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../shared/config/env.js", () => ({
  env: { CLOUDINARY_CLOUD_NAME: "demo", AI_VALIDATION_CONFIDENCE: 0.8, IMAGE_ANALIZER: "k", AI_VALIDATION_MODEL: "m" },
}));
vi.mock("../../../shared/infra/background.js", () => ({ runInBackground: vi.fn() }));
vi.mock("../../../shared/audit/audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../../../shared/push/push-notification.js", () => ({ sendPushToUsers: vi.fn() }));
vi.mock("../../../shared/storage/cloudinary.js", () => ({
  CLOUDINARY_PHOTO_FOLDER: "home/checkobra",
  generateUploadParams: vi.fn(),
  deleteCloudinaryPhoto: vi.fn(),
  isCloudinaryUrl: () => true,
  assertCloudinaryUrl: vi.fn(),
}));

import { RevisitValidationService } from "../../../modules/revisit-validation/revisit-validation.service.js";
import { logAudit } from "../../../shared/audit/audit-log.js";
import type { RevisitValidationRepository } from "../../../modules/revisit-validation/revisit-validation.repository.js";
import type { ImageAnalyzer } from "../../../shared/ai/image-analyzer.js";

const analyzer: ImageAnalyzer = { analyzeRevisit: vi.fn() };

const review = (status: string) => ({
  id: 7, status, nonConformityId: 50,
  visitItem: { visit: { inspectorId: 3 }, checklistItem: { id: 11, checklistId: 12 } },
});

function makeRepo(o: Partial<Record<keyof RevisitValidationRepository, unknown>> = {}) {
  return {
    findByIdForReview: vi.fn().mockResolvedValue(review("AI_APPROVED")),
    reopenApproval: vi.fn().mockResolvedValue(true),
    ...o,
  } as unknown as RevisitValidationRepository;
}

const svc = (repo: RevisitValidationRepository) => new RevisitValidationService(repo, analyzer, 0.8);

describe("reopen approved validation", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(["AI_APPROVED", "HUMAN_APPROVED"])("reopens a %s validation and audits it", async (status) => {
    const repo = makeRepo({ findByIdForReview: vi.fn().mockResolvedValue(review(status)) });
    await svc(repo).reopen(7, 1, 99, "foto não mostra a correção");
    expect(repo.reopenApproval).toHaveBeenCalledWith({
      validationId: 7, nonConformityId: 50, checklistItemId: 11, checklistId: 12, reviewerId: 99,
      note: "Aprovação revertida: foto não mostra a correção",
    });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: "NC_REOPENED", entityId: 50, after: expect.objectContaining({ previousStatus: status }),
    }));
  });

  it("uses a default note when none is given", async () => {
    const repo = makeRepo();
    await svc(repo).reopen(7, 1, 99);
    expect(repo.reopenApproval).toHaveBeenCalledWith(expect.objectContaining({ note: "Aprovação revertida pelo gestor." }));
  });

  it("throws 404 when the validation is not found (wrong company)", async () => {
    const repo = makeRepo({ findByIdForReview: vi.fn().mockResolvedValue(null) });
    await expect(svc(repo).reopen(7, 2, 99)).rejects.toMatchObject({ statusCode: 404 });
    expect(repo.reopenApproval).not.toHaveBeenCalled();
  });

  it.each(["PENDING_AI", "NEEDS_HUMAN", "HUMAN_REJECTED"])("throws 409 when the validation is %s", async (status) => {
    const repo = makeRepo({ findByIdForReview: vi.fn().mockResolvedValue(review(status)) });
    await expect(svc(repo).reopen(7, 1, 99)).rejects.toMatchObject({ statusCode: 409 });
    expect(repo.reopenApproval).not.toHaveBeenCalled();
  });

  it("throws 409 and skips the audit when the write is stale", async () => {
    const repo = makeRepo({ reopenApproval: vi.fn().mockResolvedValue(false) });
    await expect(svc(repo).reopen(7, 1, 99)).rejects.toMatchObject({ statusCode: 409 });
    expect(logAudit).not.toHaveBeenCalled();
  });
});
