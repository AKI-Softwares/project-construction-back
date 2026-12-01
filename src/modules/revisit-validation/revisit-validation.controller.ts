import type { FastifyReply, FastifyRequest } from "fastify";
import type { RevisitValidationService } from "./revisit-validation.service.js";
import type { ConfirmPhotoInput, ListQuery, RejectBody } from "./revisit-validation.schema.js";
import { getTenantId } from "../../shared/tenant/tenant-context.js";

export class RevisitValidationController {
  constructor(private readonly service: RevisitValidationService) {}

  async list(request: FastifyRequest<{ Querystring: ListQuery }>, reply: FastifyReply) {
    const companyId = getTenantId(request);
    return reply.send(await this.service.list(companyId, request.query.status));
  }

  async approve(request: FastifyRequest<{ Params: { id: number } }>, reply: FastifyReply) {
    await this.service.approve(request.params.id, getTenantId(request), Number(request.user.sub));
    return reply.status(204).send();
  }

  async reject(request: FastifyRequest<{ Params: { id: number }; Body: RejectBody | null | undefined }>, reply: FastifyReply) {
    await this.service.reject(request.params.id, getTenantId(request), Number(request.user.sub), request.body?.note);
    return reply.status(204).send();
  }

  async reopen(request: FastifyRequest<{ Params: { id: number }; Body: RejectBody | null | undefined }>, reply: FastifyReply) {
    await this.service.reopen(request.params.id, getTenantId(request), Number(request.user.sub), request.body?.note);
    return reply.status(204).send();
  }

  async uploadParams(request: FastifyRequest<{ Params: { itemId: number } }>, reply: FastifyReply) {
    return reply.send(await this.service.getUploadParams(request.params.itemId, getTenantId(request)));
  }

  async confirmPhoto(request: FastifyRequest<{ Params: { itemId: number }; Body: ConfirmPhotoInput }>, reply: FastifyReply) {
    const { url, publicId } = request.body;
    const photo = await this.service.confirmPhoto(request.params.itemId, url, publicId, getTenantId(request));
    return reply.status(201).send(photo);
  }

  async deletePhoto(request: FastifyRequest<{ Params: { itemId: number; photoId: number } }>, reply: FastifyReply) {
    await this.service.deletePhoto(request.params.itemId, request.params.photoId, getTenantId(request));
    return reply.status(204).send();
  }
}
