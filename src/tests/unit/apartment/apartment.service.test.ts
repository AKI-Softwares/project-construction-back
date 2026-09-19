import { describe, it, expect, vi } from "vitest";
import { ApartmentService } from "../../../modules/apartment/apartment.service.js";
import { HttpError } from "../../../shared/errors/http-error.js";
import type { ApartmentRepository } from "../../../modules/apartment/apartment.repository.js";

function makeRepo(overrides: Partial<ApartmentRepository> = {}) {
  return {
    findById: vi.fn(),
    findChecklistByApartmentId: vi.fn(),
    countVisitsByChecklistId: vi.fn(),
    deleteWithChecklist: vi.fn(),
    delete: vi.fn(),
    ...overrides,
  } as unknown as ApartmentRepository;
}

describe("ApartmentService.deleteApartment", () => {
  it("throws 404 when apartment does not exist", async () => {
    const repo = makeRepo({ findById: vi.fn().mockResolvedValue(null) });
    const service = new ApartmentService(repo);
    await expect(service.deleteApartment(1, 1)).rejects.toThrow(HttpError);
  });

  it("deletes the apartment (and its checklist) when the checklist has no visit history", async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({ id: 1, identifier: "101A" }),
      findChecklistByApartmentId: vi.fn().mockResolvedValue({ id: 55 }),
      countVisitsByChecklistId: vi.fn().mockResolvedValue(0),
      deleteWithChecklist: vi.fn().mockResolvedValue(undefined),
    });
    const service = new ApartmentService(repo);

    await service.deleteApartment(1, 1);

    expect(repo.countVisitsByChecklistId).toHaveBeenCalledWith(55);
    expect(repo.deleteWithChecklist).toHaveBeenCalledWith(1, 55);
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it("throws 409 when the checklist already has visit history", async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({ id: 1, identifier: "101A" }),
      findChecklistByApartmentId: vi.fn().mockResolvedValue({ id: 55 }),
      countVisitsByChecklistId: vi.fn().mockResolvedValue(2),
    });
    const service = new ApartmentService(repo);

    await expect(service.deleteApartment(1, 1)).rejects.toThrow(HttpError);
    expect(repo.deleteWithChecklist).not.toHaveBeenCalled();
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it("deletes the apartment directly when it has no checklist", async () => {
    const repo = makeRepo({
      findById: vi.fn().mockResolvedValue({ id: 1, identifier: "101A" }),
      findChecklistByApartmentId: vi.fn().mockResolvedValue(null),
      delete: vi.fn().mockResolvedValue(undefined),
    });
    const service = new ApartmentService(repo);

    await service.deleteApartment(1, 1);

    expect(repo.delete).toHaveBeenCalledWith(1);
    expect(repo.deleteWithChecklist).not.toHaveBeenCalled();
  });
});
