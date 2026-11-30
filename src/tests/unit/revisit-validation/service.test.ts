import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../shared/config/env.js", () => ({
  env: { AI_VALIDATION_CONFIDENCE: 0.8, IMAGE_ANALIZER: "k", AI_VALIDATION_MODEL: "m" },
}));
vi.mock("../../../shared/infra/background.js", () => ({
  runInBackground: vi.fn((p: Promise<unknown>) => void p.catch(() => {})),
}));
vi.mock("../../../shared/audit/audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../../../shared/push/push-notification.js", () => ({ sendPushToUsers: vi.fn() }));
vi.mock("../../../shared/storage/cloudinary.js", () => ({
  CLOUDINARY_PHOTO_FOLDER: "home/checkobra",
  generateUploadParams: vi.fn(() => ({ signature: "s" })),
  deleteCloudinaryPhoto: vi.fn(),
}));

import { RevisitValidationService, MAX_ATTEMPTS } from "../../../modules/revisit-validation/revisit-validation.service.js";
import { HttpError } from "../../../shared/errors/http-error.js";
import type { RevisitValidationRepository } from "../../../modules/revisit-validation/revisit-validation.repository.js";
import type { ImageAnalyzer } from "../../../shared/ai/image-analyzer.js";

const analysis = { sameLocation: true, resolved: true, confidence: 0.95, reasoning: "ok" };

const pending = {
  id: 7,
  status: "PENDING_AI",
  attempts: 0,
  companyId: 1,
  nonConformityId: 50,
  nonConformity: { description: "Rejunte", photos: [{ url: "b.jpg" }] },
  visitItem: {
    id: 9,
    visit: { inspectorId: 3 },
    revisitPhotos: [{ url: "a.jpg" }],
    checklistItem: {
      id: 11,
      checklistId: 12,
      apartmentRoomService: { service: { name: "Piso" }, apartmentRoom: { name: "Sala" } },
    },
  },
};

function makeRepo(o: Partial<Record<keyof RevisitValidationRepository, unknown>> = {}) {
  return {
    findForAnalysis: vi.fn().mockResolvedValue(pending),
    applyApproval: vi.fn().mockResolvedValue(undefined),
    setNeedsHuman: vi.fn().mockResolvedValue(undefined),
    incrementAttempts: vi.fn().mockResolvedValue(1),
    countPhotos: vi.fn().mockResolvedValue(1),
    getStatus: vi.fn().mockResolvedValue(null),
    findParentNc: vi.fn().mockResolvedValue({ id: 50, resolvedAt: null }),
    upsertPending: vi.fn().mockResolvedValue({ id: 7 }),
    deleteByItem: vi.fn(),
    findStalePending: vi.fn().mockResolvedValue([]),
    findByIdForReview: vi.fn(),
    markRejected: vi.fn(),
    ...o,
  } as unknown as RevisitValidationRepository;
}
const analyzerOf = (fn: ImageAnalyzer["analyzeRevisit"]): ImageAnalyzer => ({ analyzeRevisit: fn });

describe("analyze", () => {
  it("auto-approves and applies the approval transaction", async () => {
    const repo = makeRepo();
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockResolvedValue(analysis)), 0.8);
    await svc.analyze(7);
    expect(repo.applyApproval).toHaveBeenCalledWith(
      expect.objectContaining({ validationId: 7, nonConformityId: 50, checklistItemId: 11, checklistId: 12, status: "AI_APPROVED", reviewerId: null }),
    );
    expect(repo.setNeedsHuman).not.toHaveBeenCalled();
  });

  it("sends to a human when the AI says not resolved", async () => {
    const repo = makeRepo();
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockResolvedValue({ ...analysis, resolved: false })), 0.8);
    await svc.analyze(7);
    expect(repo.setNeedsHuman).toHaveBeenCalledWith(7, expect.objectContaining({ resolved: false }));
    expect(repo.applyApproval).not.toHaveBeenCalled();
  });

  it("sends to a human when confidence is below the threshold", async () => {
    const repo = makeRepo();
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockResolvedValue({ ...analysis, confidence: 0.5 })), 0.8);
    await svc.analyze(7);
    expect(repo.setNeedsHuman).toHaveBeenCalled();
    expect(repo.applyApproval).not.toHaveBeenCalled();
  });

  it("counts a failed attempt and keeps PENDING_AI while under the limit", async () => {
    const repo = makeRepo({ incrementAttempts: vi.fn().mockResolvedValue(1) });
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockRejectedValue(new Error("boom"))), 0.8);
    await svc.analyze(7);
    expect(repo.incrementAttempts).toHaveBeenCalledWith(7);
    expect(repo.setNeedsHuman).not.toHaveBeenCalled();
    expect(repo.applyApproval).not.toHaveBeenCalled();
  });

  it("falls back to NEEDS_HUMAN when attempts reach the limit", async () => {
    const repo = makeRepo({ incrementAttempts: vi.fn().mockResolvedValue(MAX_ATTEMPTS) });
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockRejectedValue(new Error("boom"))), 0.8);
    await svc.analyze(7);
    expect(repo.setNeedsHuman).toHaveBeenCalledWith(7);
  });

  it("does nothing when the validation is not PENDING_AI", async () => {
    const repo = makeRepo({ findForAnalysis: vi.fn().mockResolvedValue({ ...pending, status: "AI_APPROVED" }) });
    const fn = vi.fn();
    await new RevisitValidationService(repo, analyzerOf(fn), 0.8).analyze(7);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("hook methods", () => {
  let repo: RevisitValidationRepository;
  beforeEach(() => { repo = makeRepo(); });

  it("beforeMarkOk throws 400 when there are no revisit photos", async () => {
    repo = makeRepo({ countPhotos: vi.fn().mockResolvedValue(0) });
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8);
    await expect(svc.beforeMarkOk(9)).rejects.toMatchObject({ statusCode: 400 });
  });

  it("beforeRevert throws 409 when the validation is already approved", async () => {
    for (const s of ["AI_APPROVED", "HUMAN_APPROVED"]) {
      repo = makeRepo({ getStatus: vi.fn().mockResolvedValue(s) });
      const svc = new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8);
      await expect(svc.beforeRevert(9)).rejects.toMatchObject({ statusCode: 409 });
    }
  });

  it("beforeRevert allows pending / rejected / none", async () => {
    for (const s of [null, "PENDING_AI", "NEEDS_HUMAN", "HUMAN_REJECTED"]) {
      repo = makeRepo({ getStatus: vi.fn().mockResolvedValue(s) });
      await expect(new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).beforeRevert(9)).resolves.toBeUndefined();
    }
  });

  it("afterMarkOk upserts a PENDING_AI validation for the parent NC", async () => {
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockResolvedValue(analysis)), 0.8);
    await svc.afterMarkOk({ visitItemId: 9, checklistItemId: 11, parentVisitId: 4, companyId: 1 });
    expect(repo.findParentNc).toHaveBeenCalledWith(4, 11);
    expect(repo.upsertPending).toHaveBeenCalledWith(9, 50, 1);
  });

  it("afterMarkOk does nothing when the parent NC is missing or already resolved", async () => {
    repo = makeRepo({ findParentNc: vi.fn().mockResolvedValue({ id: 50, resolvedAt: new Date() }) });
    await new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).afterMarkOk({ visitItemId: 9, checklistItemId: 11, parentVisitId: 4, companyId: 1 });
    expect(repo.upsertPending).not.toHaveBeenCalled();
  });

  it("afterRevert deletes the validation", async () => {
    await new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).afterRevert(9);
    expect(repo.deleteByItem).toHaveBeenCalledWith(9);
  });
});

describe("admin review", () => {
  const review = (status: string) => ({
    id: 7, status, nonConformityId: 50,
    visitItem: { visit: { inspectorId: 3 }, checklistItem: { id: 11, checklistId: 12 } },
  });

  it("approve resolves via applyApproval with the reviewer", async () => {
    const repo = makeRepo({ findByIdForReview: vi.fn().mockResolvedValue(review("NEEDS_HUMAN")) });
    await new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).approve(7, 1, 99);
    expect(repo.applyApproval).toHaveBeenCalledWith(
      expect.objectContaining({ status: "HUMAN_APPROVED", reviewerId: 99, nonConformityId: 50 }),
    );
  });

  it("approve throws 404 when not found (wrong company)", async () => {
    const repo = makeRepo({ findByIdForReview: vi.fn().mockResolvedValue(null) });
    await expect(new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).approve(7, 2, 99)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("approve and reject throw 409 unless NEEDS_HUMAN", async () => {
    const repo = makeRepo({ findByIdForReview: vi.fn().mockResolvedValue(review("PENDING_AI")) });
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8);
    await expect(svc.approve(7, 1, 99)).rejects.toThrow(HttpError);
    await expect(svc.reject(7, 1, 99)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("reject keeps the NC open and stores the note", async () => {
    const repo = makeRepo({ findByIdForReview: vi.fn().mockResolvedValue(review("NEEDS_HUMAN")) });
    await new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).reject(7, 1, 99, "ainda aberto");
    expect(repo.markRejected).toHaveBeenCalledWith(7, 99, "ainda aberto");
    expect(repo.applyApproval).not.toHaveBeenCalled();
  });
});

describe("retryPending", () => {
  it("re-analyzes each stale pending validation", async () => {
    const repo = makeRepo({ findStalePending: vi.fn().mockResolvedValue([{ id: 7 }, { id: 8 }]) });
    const analyzer = analyzerOf(vi.fn().mockResolvedValue(analysis));
    const svc = new RevisitValidationService(repo, analyzer, 0.8);
    const r = await svc.retryPending();
    expect(r.processed).toBe(2);
    expect(repo.findForAnalysis).toHaveBeenCalledTimes(2);
  });
});
