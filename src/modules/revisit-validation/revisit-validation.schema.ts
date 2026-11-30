import { z } from "zod";

export const REVISIT_STATUSES = [
  "PENDING_AI",
  "AI_APPROVED",
  "NEEDS_HUMAN",
  "HUMAN_APPROVED",
  "HUMAN_REJECTED",
] as const;
export type RevisitStatus = (typeof REVISIT_STATUSES)[number];

export const validationParamsSchema = z.object({ id: z.coerce.number().int().positive() });
export const itemParamsSchema = z.object({ itemId: z.coerce.number().int().positive() });
export const itemPhotoParamsSchema = z.object({
  itemId: z.coerce.number().int().positive(),
  photoId: z.coerce.number().int().positive(),
});
export const listQuerySchema = z.object({ status: z.enum(REVISIT_STATUSES).optional() });
export const rejectBodySchema = z.object({ note: z.string().max(1000).optional() });
export const confirmPhotoSchema = z.object({
  url: z.string().url(),
  publicId: z.string().min(1),
});

export type ListQuery = z.infer<typeof listQuerySchema>;
export type RejectBody = z.infer<typeof rejectBodySchema>;
export type ConfirmPhotoInput = z.infer<typeof confirmPhotoSchema>;
