import { HttpError } from "../../shared/errors/http-error.js";
import { env } from "../../shared/config/env.js";
import { logAudit } from "../../shared/audit/audit-log.js";
import { sendPushToUsers } from "../../shared/push/push-notification.js";
import { runInBackground } from "../../shared/infra/background.js";
import {
  GeminiImageAnalyzer,
  ImageAnalyzerError,
  type ImageAnalyzer,
  type RevisitAnalysis,
} from "../../shared/ai/image-analyzer.js";
import type { RevisitValidationHook } from "../../shared/ai/revisit-validation-hook.js";
import {
  generateUploadParams,
  deleteCloudinaryPhoto,
  CLOUDINARY_PHOTO_FOLDER,
  assertCloudinaryUrl,
  isCloudinaryUrl,
  type UploadParams,
} from "../../shared/storage/cloudinary.js";
import { decideValidation } from "./revisit-validation.rules.js";
import type { RevisitValidationRepository } from "./revisit-validation.repository.js";
import type { RevisitStatus } from "./revisit-validation.schema.js";

export const MAX_ATTEMPTS = 3;
export const MAX_REVISIT_PHOTOS = 5;
export const STALE_PENDING_MINUTES = 5;
const RETRY_BATCH = 20;
const LIST_RETRIGGER_BATCH = 5;
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [2000, 5000];
const STALE_REVIEW_MESSAGE = "Validation is no longer awaiting human review.";

export interface RevisitValidationServiceOptions {
  /** Wait between in-process retries. Injectable so tests never really wait. */
  sleep?: (ms: number) => Promise<void>;
  /** Delay before the 2nd, 3rd... attempt. The last value repeats if attempts exceed the list. */
  retryDelaysMs?: readonly number[];
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class RevisitValidationService implements RevisitValidationHook {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retryDelaysMs: readonly number[];

  constructor(
    private readonly repo: RevisitValidationRepository,
    private readonly analyzer: ImageAnalyzer = new GeminiImageAnalyzer(),
    private readonly threshold: number = env.AI_VALIDATION_CONFIDENCE,
    options: RevisitValidationServiceOptions = {},
  ) {
    this.sleep = options.sleep ?? realSleep;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }

  // ---- hook used by visit.service ----

  async beforeMarkOk(visitItemId: number): Promise<void> {
    if ((await this.repo.countPhotos(visitItemId)) < 1) {
      throw new HttpError(400, "At least one revisit photo is required to mark this item as OK.");
    }
  }

  async afterMarkOk(input: {
    visitItemId: number;
    checklistItemId: number;
    parentVisitId: number;
    companyId: number;
  }): Promise<void> {
    const nc = await this.repo.findParentNc(input.parentVisitId, input.checklistItemId);
    if (!nc || nc.resolvedAt !== null) return;
    const validation = await this.repo.upsertPending(input.visitItemId, nc.id, input.companyId);
    runInBackground(this.analyze(validation.id));
  }

  async beforeRevert(visitItemId: number): Promise<void> {
    const status = await this.repo.getStatus(visitItemId);
    if (status === "AI_APPROVED" || status === "HUMAN_APPROVED") {
      throw new HttpError(409, "This item was already validated and cannot be changed.");
    }
  }

  async afterRevert(visitItemId: number): Promise<void> {
    await this.repo.deleteByItem(visitItemId);
  }

  // ---- analysis ----

  async analyze(validationId: number): Promise<void> {
    const v = await this.repo.findForAnalysis(validationId);
    if (!v || v.status !== "PENDING_AI") return;

    const rs = v.visitItem.checklistItem.apartmentRoomService;
    // Legacy rows were never validated: only fetch our own Cloudinary assets (SSRF guard).
    const beforeUrls = v.nonConformity.photos.map((p) => p.url).filter((u) => isCloudinaryUrl(u));
    const afterUrls = v.visitItem.revisitPhotos.map((p) => p.url).filter((u) => isCloudinaryUrl(u));
    if (beforeUrls.length === 0 || afterUrls.length === 0) {
      // Deterministic failure: retrying cannot help, hand over to a human right away.
      await this.repo.setNeedsHuman(v.id, "PENDING_AI");
      return;
    }
    const input = {
      ncDescription: v.nonConformity.description,
      roomName: rs.apartmentRoom.name,
      serviceName: rs.service.name,
      beforeUrls,
      afterUrls,
    };

    let attempts = v.attempts;
    let failures = 0;
    while (attempts < MAX_ATTEMPTS) {
      let result: RevisitAnalysis;
      try {
        result = await this.analyzer.analyzeRevisit(input);
      } catch (err) {
        console.error(`[revisit-validation] analysis failed for ${v.id}:`, err);
        const retryable = !(err instanceof ImageAnalyzerError) || err.retryable;
        attempts = await this.repo.incrementAttempts(v.id);
        failures++;
        if (!retryable || attempts >= MAX_ATTEMPTS) break;
        const delays = this.retryDelaysMs;
        await this.sleep(delays[Math.min(failures - 1, delays.length - 1)] ?? 0);
        continue;
      }

      if (decideValidation(result, this.threshold) === "AI_APPROVED") {
        const applied = await this.repo.applyApproval({
          validationId: v.id,
          nonConformityId: v.nonConformityId,
          checklistItemId: v.visitItem.checklistItem.id,
          checklistId: v.visitItem.checklistItem.checklistId,
          status: "AI_APPROVED",
          expectedStatus: "PENDING_AI",
          aiResult: result,
          reviewerId: null,
        });
        if (!applied) return; // stale run: row changed meanwhile
        void logAudit({
          companyId: v.companyId,
          userId: v.visitItem.visit.inspectorId ?? 0,
          entityType: "NonConformity",
          entityId: v.nonConformityId,
          action: "NC_RESOLVED_BY_AI",
          after: { validationId: v.id, confidence: result.confidence, actor: "AI" },
        });
      } else {
        await this.repo.setNeedsHuman(v.id, "PENDING_AI", result);
      }
      return;
    }
    // Out of attempts (or non-retryable): never leave the row in PENDING_AI because of an AI failure.
    await this.repo.setNeedsHuman(v.id, "PENDING_AI");
  }

  async retryPending(): Promise<{ processed: number }> {
    const olderThan = new Date(Date.now() - STALE_PENDING_MINUTES * 60_000);
    const stale = await this.repo.findStalePending(olderThan, RETRY_BATCH);
    for (const { id } of stale) {
      try {
        await this.analyze(id);
      } catch (err) {
        console.error(`[revisit-validation] retry failed for ${id}:`, err);
      }
    }
    return { processed: stale.length };
  }

  // ---- admin review ----

  async list(companyId: number, status?: RevisitStatus) {
    const rows = await this.repo.list(companyId, status);
    await this.retriggerStale(companyId);
    return rows;
  }

  /** Recovers rows left in PENDING_AI (e.g. the function was killed mid-analysis) without needing a cron. */
  private async retriggerStale(companyId: number): Promise<void> {
    try {
      const olderThan = new Date(Date.now() - STALE_PENDING_MINUTES * 60_000);
      const stale = await this.repo.findStalePending(olderThan, LIST_RETRIGGER_BATCH, companyId);
      for (const { id } of stale) runInBackground(this.analyze(id));
    } catch (err) {
      console.error("[revisit-validation] stale re-trigger failed:", err);
    }
  }

  private async loadForReview(id: number, companyId: number) {
    const v = await this.repo.findByIdForReview(id, companyId);
    if (!v) throw new HttpError(404, "Validation not found.");
    if (v.status !== "NEEDS_HUMAN") {
      throw new HttpError(409, "Only validations awaiting human review can be reviewed.");
    }
    return v;
  }

  async approve(id: number, companyId: number, reviewerId: number) {
    const v = await this.loadForReview(id, companyId);
    const applied = await this.repo.applyApproval({
      validationId: v.id,
      nonConformityId: v.nonConformityId,
      checklistItemId: v.visitItem.checklistItem.id,
      checklistId: v.visitItem.checklistItem.checklistId,
      status: "HUMAN_APPROVED",
      expectedStatus: "NEEDS_HUMAN",
      reviewerId,
    });
    if (!applied) throw new HttpError(409, STALE_REVIEW_MESSAGE);
    void logAudit({ companyId, userId: reviewerId, entityType: "NonConformity", entityId: v.nonConformityId, action: "NC_RESOLVED", after: { validationId: v.id, reviewerId } });
    if (v.visitItem.visit.inspectorId) {
      void sendPushToUsers([v.visitItem.visit.inspectorId], { title: "NC resolvida", body: "O gestor aprovou a correção de uma não conformidade.", data: { validationId: v.id } });
    }
  }

  async reject(id: number, companyId: number, reviewerId: number, note?: string) {
    const v = await this.loadForReview(id, companyId);
    const rejected = await this.repo.markRejected(v.id, reviewerId, note);
    if (!rejected) throw new HttpError(409, STALE_REVIEW_MESSAGE);
    void logAudit({ companyId, userId: reviewerId, entityType: "RevisitValidation", entityId: v.id, action: "REJECTED", after: { note: note ?? null } });
    if (v.visitItem.visit.inspectorId) {
      void sendPushToUsers([v.visitItem.visit.inspectorId], { title: "Correção reprovada", body: "O gestor reprovou a correção de uma não conformidade.", data: { validationId: v.id } });
    }
  }

  /** Reopens an approved validation (by the AI or a human): the NC becomes open again. */
  async reopen(id: number, companyId: number, reviewerId: number, note?: string) {
    const v = await this.repo.findByIdForReview(id, companyId);
    if (!v) throw new HttpError(404, "Validation not found.");
    if (v.status !== "AI_APPROVED" && v.status !== "HUMAN_APPROVED") {
      throw new HttpError(409, "Only approved validations can be reopened.");
    }
    const reopened = await this.repo.reopenApproval({
      validationId: v.id,
      nonConformityId: v.nonConformityId,
      checklistItemId: v.visitItem.checklistItem.id,
      checklistId: v.visitItem.checklistItem.checklistId,
      reviewerId,
      note: note ? `Aprovação revertida: ${note}` : "Aprovação revertida pelo gestor.",
    });
    if (!reopened) throw new HttpError(409, "Validation is no longer approved.");
    void logAudit({ companyId, userId: reviewerId, entityType: "NonConformity", entityId: v.nonConformityId, action: "NC_REOPENED", after: { validationId: v.id, previousStatus: v.status, reviewerId, note: note ?? null } });
  }

  // ---- revisit photos (inspector) ----

  private async loadEditableItem(visitItemId: number, companyId: number) {
    const item = await this.repo.findItem(visitItemId, companyId);
    if (!item) throw new HttpError(404, "Visit item not found.");
    if (item.visit.type !== "REINSPECTION") {
      throw new HttpError(400, "Revisit photos are only allowed in reinspections.");
    }
    if (item.visit.status === "FINALIZED") {
      throw new HttpError(403, "Cannot change photos of a finalized visit.");
    }
    if (item.revisitValidation?.status === "AI_APPROVED" || item.revisitValidation?.status === "HUMAN_APPROVED") {
      throw new HttpError(409, "This item was already validated.");
    }
    return item;
  }

  async getUploadParams(visitItemId: number, companyId: number): Promise<UploadParams> {
    await this.loadEditableItem(visitItemId, companyId);
    if ((await this.repo.countPhotos(visitItemId)) >= MAX_REVISIT_PHOTOS) {
      throw new HttpError(422, `Maximum of ${MAX_REVISIT_PHOTOS} photos per item.`);
    }
    return generateUploadParams();
  }

  async confirmPhoto(visitItemId: number, url: string, publicId: string, companyId: number) {
    if (!publicId.startsWith(CLOUDINARY_PHOTO_FOLDER + "/")) {
      throw new HttpError(400, "Invalid publicId.");
    }
    assertCloudinaryUrl(url, publicId);
    await this.loadEditableItem(visitItemId, companyId);
    if ((await this.repo.countPhotos(visitItemId)) >= MAX_REVISIT_PHOTOS) {
      throw new HttpError(422, `Maximum of ${MAX_REVISIT_PHOTOS} photos per item.`);
    }
    return this.repo.addPhoto(visitItemId, url, publicId, companyId);
  }

  async deletePhoto(visitItemId: number, photoId: number, companyId: number) {
    await this.loadEditableItem(visitItemId, companyId);
    const photo = await this.repo.findPhoto(visitItemId, photoId);
    if (!photo) throw new HttpError(404, "Photo not found.");
    try {
      await deleteCloudinaryPhoto(photo.publicId);
    } catch (err) {
      console.error("[revisit deletePhoto] Cloudinary delete failed:", err);
      throw new HttpError(502, "Failed to remove photo from storage. Try again.");
    }
    await this.repo.deletePhoto(photoId);
  }
}
