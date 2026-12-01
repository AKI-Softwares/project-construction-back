import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { checkPermission } from "../../shared/rbac/check-permission.js";
import { requireCompanyAdmin } from "../../shared/rbac/require-company-admin.js";
import { registerRevisitValidationHook } from "../../shared/ai/revisit-validation-hook.js";
import { RevisitValidationRepository } from "./revisit-validation.repository.js";
import { RevisitValidationService } from "./revisit-validation.service.js";
import { RevisitValidationController } from "./revisit-validation.controller.js";
import {
  validationParamsSchema,
  itemParamsSchema,
  itemPhotoParamsSchema,
  listQuerySchema,
  rejectBodySchema,
  confirmPhotoSchema,
} from "./revisit-validation.schema.js";

export const revisitValidationRoutes: FastifyPluginAsyncZod = async (app) => {
  const repo = new RevisitValidationRepository();
  const service = new RevisitValidationService(repo);
  const controller = new RevisitValidationController(service);

  // visit.service reaches this module only through the shared hook
  registerRevisitValidationHook(service);

  app.get("/", { schema: { querystring: listQuerySchema }, preHandler: [app.authenticate, requireCompanyAdmin] }, controller.list.bind(controller));
  app.patch("/:id/approve", { schema: { params: validationParamsSchema }, preHandler: [app.authenticate, requireCompanyAdmin] }, controller.approve.bind(controller));
  app.patch("/:id/reject", { schema: { params: validationParamsSchema, body: rejectBodySchema.nullish() }, preHandler: [app.authenticate, requireCompanyAdmin] }, controller.reject.bind(controller));
  app.patch("/:id/reopen", { schema: { params: validationParamsSchema, body: rejectBodySchema.nullish() }, preHandler: [app.authenticate, requireCompanyAdmin] }, controller.reopen.bind(controller));

  app.get("/items/:itemId/photos/upload-params", { schema: { params: itemParamsSchema }, preHandler: [app.authenticate, checkPermission("photos:create")] }, controller.uploadParams.bind(controller));
  app.post("/items/:itemId/photos/confirm", { schema: { params: itemParamsSchema, body: confirmPhotoSchema }, preHandler: [app.authenticate, checkPermission("photos:create")] }, controller.confirmPhoto.bind(controller));
  app.delete("/items/:itemId/photos/:photoId", { schema: { params: itemPhotoParamsSchema }, preHandler: [app.authenticate, checkPermission("photos:delete")] }, controller.deletePhoto.bind(controller));
};
