import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../shared/config/env.js", () => ({
  env: { CLOUDINARY_CLOUD_NAME: "demo", AI_VALIDATION_CONFIDENCE: 0.8, IMAGE_ANALIZER: "k", AI_VALIDATION_MODEL: "m" },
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
  isCloudinaryUrl: (url: string) => url.startsWith("https://res.cloudinary.com/demo/"),
  assertCloudinaryUrl: (url: string) => {
    if (!url.startsWith("https://res.cloudinary.com/demo/") || !url.includes("home/checkobra/abc")) {
      throw new HttpError(400, "Invalid photo URL.");
    }
  },
}));

import { RevisitValidationService, MAX_ATTEMPTS } from "../../../modules/revisit-validation/revisit-validation.service.js";
import { runInBackground } from "../../../shared/infra/background.js";
import { ImageAnalyzerError } from "../../../shared/ai/image-analyzer.js";
import { logAudit } from "../../../shared/audit/audit-log.js";
import { sendPushToUsers } from "../../../shared/push/push-notification.js";
import { deleteCloudinaryPhoto } from "../../../shared/storage/cloudinary.js";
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
  nonConformity: { description: "Rejunte", photos: [{ url: "https://res.cloudinary.com/demo/b.jpg" }] },
  visitItem: {
    id: 9,
    visit: { inspectorId: 3 },
    revisitPhotos: [{ url: "https://res.cloudinary.com/demo/a.jpg" }],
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
    applyApproval: vi.fn().mockResolvedValue(true),
    setNeedsHuman: vi.fn().mockResolvedValue(true),
    incrementAttempts: vi.fn().mockResolvedValue(1),
    countPhotos: vi.fn().mockResolvedValue(1),
    list: vi.fn().mockResolvedValue([]),
    getStatus: vi.fn().mockResolvedValue(null),
    findParentNc: vi.fn().mockResolvedValue({ id: 50, resolvedAt: null }),
    upsertPending: vi.fn().mockResolvedValue({ id: 7 }),
    deleteByItem: vi.fn(),
    findStalePending: vi.fn().mockResolvedValue([]),
    findByIdForReview: vi.fn(),
    markRejected: vi.fn().mockResolvedValue(true),
    findItem: vi.fn(),
    findPhoto: vi.fn(),
    addPhoto: vi.fn(),
    deletePhoto: vi.fn(),
    ...o,
  } as unknown as RevisitValidationRepository;
}
const analyzerOf = (fn: ImageAnalyzer["analyzeRevisit"]): ImageAnalyzer => ({ analyzeRevisit: fn });

describe("analyze", () => {
  beforeEach(() => vi.clearAllMocks());

  it("auto-approves and applies the approval transaction", async () => {
    const repo = makeRepo();
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockResolvedValue(analysis)), 0.8);
    await svc.analyze(7);
    expect(repo.applyApproval).toHaveBeenCalledWith(
      expect.objectContaining({ validationId: 7, nonConformityId: 50, checklistItemId: 11, checklistId: 12, status: "AI_APPROVED", expectedStatus: "PENDING_AI", reviewerId: null }),
    );
    expect(repo.setNeedsHuman).not.toHaveBeenCalled();
  });

  it("sends to a human when the AI says not resolved", async () => {
    const repo = makeRepo();
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockResolvedValue({ ...analysis, resolved: false })), 0.8);
    await svc.analyze(7);
    expect(repo.setNeedsHuman).toHaveBeenCalledWith(7, "PENDING_AI", expect.objectContaining({ resolved: false }));
    expect(repo.applyApproval).not.toHaveBeenCalled();
  });

  it("sends to a human when confidence is below the threshold", async () => {
    const repo = makeRepo();
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockResolvedValue({ ...analysis, confidence: 0.5 })), 0.8);
    await svc.analyze(7);
    expect(repo.setNeedsHuman).toHaveBeenCalled();
    expect(repo.applyApproval).not.toHaveBeenCalled();
  });

  it("retries in-process and approves on the 2nd attempt", async () => {
    const repo = makeRepo({ incrementAttempts: vi.fn().mockResolvedValue(1) });
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fn = vi.fn().mockRejectedValueOnce(new ImageAnalyzerError("503", true, 503)).mockResolvedValueOnce(analysis);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await new RevisitValidationService(repo, analyzerOf(fn), 0.8, { sleep }).analyze(7);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(repo.incrementAttempts).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(repo.applyApproval).toHaveBeenCalledTimes(1);
    expect(repo.setNeedsHuman).not.toHaveBeenCalled();
  });

  it("falls back to NEEDS_HUMAN after all attempts fail, waiting 2000 then 5000", async () => {
    const incrementAttempts = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(MAX_ATTEMPTS);
    const repo = makeRepo({ incrementAttempts });
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fn = vi.fn().mockRejectedValue(new Error("boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await new RevisitValidationService(repo, analyzerOf(fn), 0.8, { sleep }).analyze(7);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2000, 5000]);
    expect(repo.setNeedsHuman).toHaveBeenCalledWith(7, "PENDING_AI");
    expect(repo.applyApproval).not.toHaveBeenCalled();
  });

  it("goes immediately to NEEDS_HUMAN on a non-retryable error", async () => {
    const repo = makeRepo({ incrementAttempts: vi.fn().mockResolvedValue(1) });
    const sleep = vi.fn();
    const fn = vi.fn().mockRejectedValue(new ImageAnalyzerError("401", false, 401));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await new RevisitValidationService(repo, analyzerOf(fn), 0.8, { sleep }).analyze(7);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(repo.setNeedsHuman).toHaveBeenCalledWith(7, "PENDING_AI");
  });

  it("only tries once more when attempts is already at 2", async () => {
    const repo = makeRepo({
      findForAnalysis: vi.fn().mockResolvedValue({ ...pending, attempts: 2 }),
      incrementAttempts: vi.fn().mockResolvedValue(3),
    });
    const sleep = vi.fn();
    const fn = vi.fn().mockRejectedValue(new Error("boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await new RevisitValidationService(repo, analyzerOf(fn), 0.8, { sleep }).analyze(7);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(repo.setNeedsHuman).toHaveBeenCalledWith(7, "PENDING_AI");
  });

  it("tolerates a stale NEEDS_HUMAN write after failures (no audit, no throw)", async () => {
    const repo = makeRepo({ incrementAttempts: vi.fn().mockResolvedValue(3), setNeedsHuman: vi.fn().mockResolvedValue(false) });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockRejectedValue(new Error("x"))), 0.8, { sleep: vi.fn() });
    await expect(svc.analyze(7)).resolves.toBeUndefined();
    expect(logAudit).not.toHaveBeenCalled();
  });

  it("filters non-Cloudinary URLs out before calling the analyzer", async () => {
    const repo = makeRepo({
      findForAnalysis: vi.fn().mockResolvedValue({
        ...pending,
        nonConformity: {
          description: "x",
          photos: [{ url: "http://169.254.169.254/x" }, { url: "https://res.cloudinary.com/demo/b.jpg" }],
        },
      }),
    });
    const fn = vi.fn().mockResolvedValue(analysis);
    await new RevisitValidationService(repo, analyzerOf(fn), 0.8).analyze(7);
    expect(fn).toHaveBeenCalledWith(expect.objectContaining({ beforeUrls: ["https://res.cloudinary.com/demo/b.jpg"] }));
  });

  it("goes straight to NEEDS_HUMAN (no attempts burned) when no valid URL remains", async () => {
    const repo = makeRepo({
      findForAnalysis: vi.fn().mockResolvedValue({
        ...pending,
        nonConformity: { description: "x", photos: [{ url: "http://internal/x" }] },
      }),
    });
    const fn = vi.fn();
    await new RevisitValidationService(repo, analyzerOf(fn), 0.8).analyze(7);
    expect(fn).not.toHaveBeenCalled();
    expect(repo.incrementAttempts).not.toHaveBeenCalled();
    expect(repo.setNeedsHuman).toHaveBeenCalledWith(7, "PENDING_AI");
  });

  it("goes straight to NEEDS_HUMAN when the NC has no photos", async () => {
    const repo = makeRepo({
      findForAnalysis: vi.fn().mockResolvedValue({ ...pending, nonConformity: { description: "x", photos: [] } }),
    });
    await new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).analyze(7);
    expect(repo.setNeedsHuman).toHaveBeenCalledWith(7, "PENDING_AI");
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
      expect.objectContaining({ status: "HUMAN_APPROVED", expectedStatus: "NEEDS_HUMAN", reviewerId: 99, nonConformityId: 50 }),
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

  it("keeps going when one analysis throws", async () => {
    const findForAnalysis = vi.fn()
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValueOnce(pending);
    const repo = makeRepo({ findForAnalysis, findStalePending: vi.fn().mockResolvedValue([{ id: 7 }, { id: 8 }]) });
    const analyzer = analyzerOf(vi.fn().mockResolvedValue(analysis));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await new RevisitValidationService(repo, analyzer, 0.8).retryPending();
    expect(r.processed).toBe(2);
    expect(findForAnalysis).toHaveBeenCalledTimes(2);
    expect(repo.applyApproval).toHaveBeenCalledTimes(1);
  });
});

describe("list", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the list and schedules background analysis for stale pending rows of the company", async () => {
    const rows = [{ id: 1 }];
    const repo = makeRepo({
      list: vi.fn().mockResolvedValue(rows),
      findStalePending: vi.fn().mockResolvedValue([{ id: 7 }, { id: 8 }]),
      findForAnalysis: vi.fn().mockReturnValue(new Promise(() => {})), // never resolves: list must not await it
    });
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8);
    await expect(svc.list(1, "PENDING_AI")).resolves.toBe(rows);
    expect(repo.findStalePending).toHaveBeenCalledWith(expect.any(Date), 5, 1);
    expect(runInBackground).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runInBackground).mock.calls.every((c) => c[0] instanceof Promise)).toBe(true);
  });

  it("schedules nothing when no stale rows exist", async () => {
    const repo = makeRepo({ list: vi.fn().mockResolvedValue([]) });
    await new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).list(1);
    expect(runInBackground).not.toHaveBeenCalled();
  });

  it("still returns the list when the stale lookup fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const repo = makeRepo({ list: vi.fn().mockResolvedValue([{ id: 1 }]), findStalePending: vi.fn().mockRejectedValue(new Error("db")) });
    await expect(new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).list(1)).resolves.toEqual([{ id: 1 }]);
  });
});

describe("analyze stale writes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("silently ignores a stale AI approval (no audit, no throw)", async () => {
    const repo = makeRepo({ applyApproval: vi.fn().mockResolvedValue(false) });
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockResolvedValue(analysis)), 0.8);
    await expect(svc.analyze(7)).resolves.toBeUndefined();
    expect(logAudit).not.toHaveBeenCalled();
    expect(repo.incrementAttempts).not.toHaveBeenCalled();
  });

  it("writes the AI audit entry with actor AI on success", async () => {
    const repo = makeRepo();
    await new RevisitValidationService(repo, analyzerOf(vi.fn().mockResolvedValue(analysis)), 0.8).analyze(7);
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "NC_RESOLVED_BY_AI", after: expect.objectContaining({ actor: "AI" }) }));
  });

  it("tolerates a stale NEEDS_HUMAN write", async () => {
    const repo = makeRepo({ setNeedsHuman: vi.fn().mockResolvedValue(false) });
    const svc = new RevisitValidationService(repo, analyzerOf(vi.fn().mockResolvedValue({ ...analysis, resolved: false })), 0.8);
    await expect(svc.analyze(7)).resolves.toBeUndefined();
  });
});

describe("human review stale writes", () => {
  beforeEach(() => vi.clearAllMocks());
  const review = {
    id: 7, status: "NEEDS_HUMAN", nonConformityId: 50,
    visitItem: { visit: { inspectorId: 3 }, checklistItem: { id: 11, checklistId: 12 } },
  };

  it("approve throws 409 and skips audit/push when the write is stale", async () => {
    const repo = makeRepo({ findByIdForReview: vi.fn().mockResolvedValue(review), applyApproval: vi.fn().mockResolvedValue(false) });
    await expect(new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).approve(7, 1, 99)).rejects.toMatchObject({ statusCode: 409 });
    expect(logAudit).not.toHaveBeenCalled();
    expect(sendPushToUsers).not.toHaveBeenCalled();
  });

  it("reject throws 409 and skips audit/push when the write is stale", async () => {
    const repo = makeRepo({ findByIdForReview: vi.fn().mockResolvedValue(review), markRejected: vi.fn().mockResolvedValue(false) });
    await expect(new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).reject(7, 1, 99)).rejects.toMatchObject({ statusCode: 409 });
    expect(logAudit).not.toHaveBeenCalled();
    expect(sendPushToUsers).not.toHaveBeenCalled();
  });
});

describe("afterMarkOk without parent NC", () => {
  it("does not upsert when the parent NC is missing", async () => {
    const repo = makeRepo({ findParentNc: vi.fn().mockResolvedValue(null) });
    await new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8).afterMarkOk({ visitItemId: 9, checklistItemId: 11, parentVisitId: 4, companyId: 1 });
    expect(repo.upsertPending).not.toHaveBeenCalled();
  });
});

describe("revisit photos", () => {
  const okItem = { id: 9, visit: { status: "IN_PROGRESS", type: "REINSPECTION" }, revisitValidation: null };
  const PUBLIC_ID = "home/checkobra/abc";
  const GOOD_URL = "https://res.cloudinary.com/demo/image/upload/v1/home/checkobra/abc.jpg";
  const svcWith = (o: Record<string, unknown> = {}) => {
    const repo = makeRepo({ findItem: vi.fn().mockResolvedValue(okItem), countPhotos: vi.fn().mockResolvedValue(0), addPhoto: vi.fn().mockResolvedValue({ id: 1 }), ...o });
    return { repo, svc: new RevisitValidationService(repo, analyzerOf(vi.fn()), 0.8) };
  };
  beforeEach(() => vi.clearAllMocks());

  const guards: Array<[string, Record<string, unknown>, number]> = [
    ["404 unknown item", { findItem: vi.fn().mockResolvedValue(null) }, 404],
    ["400 non-reinspection", { findItem: vi.fn().mockResolvedValue({ ...okItem, visit: { status: "IN_PROGRESS", type: "INSPECTION" } }) }, 400],
    ["403 finalized visit", { findItem: vi.fn().mockResolvedValue({ ...okItem, visit: { status: "FINALIZED", type: "REINSPECTION" } }) }, 403],
    ["409 approved validation", { findItem: vi.fn().mockResolvedValue({ ...okItem, revisitValidation: { status: "AI_APPROVED" } }) }, 409],
  ];
  for (const [name, o, code] of guards) {
    it(`getUploadParams ${name}`, async () => {
      await expect(svcWith(o).svc.getUploadParams(9, 1)).rejects.toMatchObject({ statusCode: code });
    });
    it(`confirmPhoto ${name}`, async () => {
      await expect(svcWith(o).svc.confirmPhoto(9, GOOD_URL, PUBLIC_ID, 1)).rejects.toMatchObject({ statusCode: code });
    });
    it(`deletePhoto ${name}`, async () => {
      await expect(svcWith(o).svc.deletePhoto(9, 1, 1)).rejects.toMatchObject({ statusCode: code });
    });
  }

  it("getUploadParams returns params on the happy path", async () => {
    await expect(svcWith().svc.getUploadParams(9, 1)).resolves.toEqual({ signature: "s" });
  });

  it("getUploadParams and confirmPhoto throw 422 at 5 photos", async () => {
    const { svc } = svcWith({ countPhotos: vi.fn().mockResolvedValue(5) });
    await expect(svc.getUploadParams(9, 1)).rejects.toMatchObject({ statusCode: 422 });
    await expect(svc.confirmPhoto(9, GOOD_URL, PUBLIC_ID, 1)).rejects.toMatchObject({ statusCode: 422 });
  });

  it("confirmPhoto rejects a bad publicId prefix", async () => {
    await expect(svcWith().svc.confirmPhoto(9, GOOD_URL, "other/abc", 1)).rejects.toMatchObject({ statusCode: 400 });
  });

  it.each([
    ["http", "http://res.cloudinary.com/demo/image/upload/v1/home/checkobra/abc.jpg"],
    ["wrong host", "https://evil.example.com/demo/image/upload/v1/home/checkobra/abc.jpg"],
    ["wrong cloud name", "https://res.cloudinary.com/other/image/upload/v1/home/checkobra/abc.jpg"],
    ["publicId not in path", "https://res.cloudinary.com/demo/image/upload/v1/home/checkobra/zzz.jpg"],
    ["not a url", "nope"],
  ])("confirmPhoto rejects bad URL (%s)", async (_n, url) => {
    const { repo, svc } = svcWith();
    await expect(svc.confirmPhoto(9, url, PUBLIC_ID, 1)).rejects.toMatchObject({ statusCode: 400, message: "Invalid photo URL." });
    expect(repo.addPhoto).not.toHaveBeenCalled();
  });

  it("confirmPhoto saves on the happy path", async () => {
    const { repo, svc } = svcWith();
    await svc.confirmPhoto(9, GOOD_URL, PUBLIC_ID, 1);
    expect(repo.addPhoto).toHaveBeenCalledWith(9, GOOD_URL, PUBLIC_ID, 1);
  });

  it("deletePhoto removes from Cloudinary and DB", async () => {
    const { repo, svc } = svcWith({ findPhoto: vi.fn().mockResolvedValue({ id: 5, publicId: PUBLIC_ID }) });
    await svc.deletePhoto(9, 5, 1);
    expect(deleteCloudinaryPhoto).toHaveBeenCalledWith(PUBLIC_ID);
    expect(repo.deletePhoto).toHaveBeenCalledWith(5);
  });

  it("deletePhoto throws 404 for an unknown photo", async () => {
    const { svc } = svcWith({ findPhoto: vi.fn().mockResolvedValue(null) });
    await expect(svc.deletePhoto(9, 5, 1)).rejects.toMatchObject({ statusCode: 404 });
  });
});
