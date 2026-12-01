import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../shared/config/env.js", () => ({ env: {} }));
vi.mock("../../../shared/storage/cloudinary.js", () => ({
  deleteCloudinaryPhoto: vi.fn(),
  uploadSignature: vi.fn(),
}));
vi.mock("../../../shared/audit/audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../../../shared/push/push-notification.js", () => ({ sendPushToUsers: vi.fn() }));

import { VisitService } from "../../../modules/visit/visit.service.js";
import { registerRevisitValidationHook } from "../../../shared/ai/revisit-validation-hook.js";
import type { VisitRepository } from "../../../modules/visit/visit.repository.js";

const hook = {
  beforeMarkOk: vi.fn(),
  afterMarkOk: vi.fn(),
  beforeRevert: vi.fn(),
  afterRevert: vi.fn(),
};

function visitOf(type: "INITIAL" | "REINSPECTION") {
  return {
    id: 1, status: "ONGOING", type, parentVisitId: type === "REINSPECTION" ? 4 : null, checklistId: 12,
    checklist: { apartment: { id: 1 } },
    items: [
      {
        id: 9, status: null, checklistItemId: 11, nonConformity: null,
        checklistItem: { apartmentRoomService: { apartmentRoom: { id: 1, name: "Room" }, service: { id: 1, name: "Service" } } },
      },
    ],
  };
}

function makeRepo(visit: unknown) {
  return {
    findById: vi.fn().mockResolvedValue(visit),
    updateVisitItemWithNcCleanup: vi.fn().mockResolvedValue({ id: 9, status: "OK" }),
    revertVisitItem: vi.fn().mockResolvedValue({ id: 9, status: null }),
    applyFinalization: vi.fn().mockResolvedValue({ id: 1 }),
  } as unknown as VisitRepository;
}

beforeEach(() => {
  vi.clearAllMocks();
  registerRevisitValidationHook(hook);
});

describe("updateVisitItem in a REINSPECTION", () => {
  it("runs beforeMarkOk before the update and afterMarkOk after", async () => {
    const repo = makeRepo(visitOf("REINSPECTION"));
    const order: string[] = [];
    hook.beforeMarkOk.mockImplementation(async () => void order.push("before"));
    (repo.updateVisitItemWithNcCleanup as ReturnType<typeof vi.fn>).mockImplementation(async () => { order.push("update"); return { id: 9, status: "OK" }; });
    hook.afterMarkOk.mockImplementation(async () => void order.push("after"));

    await new VisitService(repo).updateVisitItem(1, 9, { status: "OK" }, 1, 5);

    expect(order).toEqual(["before", "update", "after"]);
    expect(hook.afterMarkOk).toHaveBeenCalledWith({ visitItemId: 9, checklistItemId: 11, parentVisitId: 4, companyId: 1 });
  });

  it("does not update the item when beforeMarkOk rejects (no revisit photo)", async () => {
    const repo = makeRepo(visitOf("REINSPECTION"));
    hook.beforeMarkOk.mockRejectedValue(new Error("no photo"));
    await expect(new VisitService(repo).updateVisitItem(1, 9, { status: "OK" }, 1, 5)).rejects.toThrow("no photo");
    expect(repo.updateVisitItemWithNcCleanup).not.toHaveBeenCalled();
    expect(hook.afterMarkOk).not.toHaveBeenCalled();
  });

  it("calls beforeRevert/afterRevert when the item is reverted to null", async () => {
    const repo = makeRepo(visitOf("REINSPECTION"));
    await new VisitService(repo).updateVisitItem(1, 9, { status: null }, 1, 5);
    expect(hook.beforeRevert).toHaveBeenCalledWith(9);
    expect(hook.afterRevert).toHaveBeenCalledWith(9);
    expect(repo.revertVisitItem).toHaveBeenCalled();
  });

  it("calls beforeRevert/afterRevert when the item is changed to NOK", async () => {
    const repo = makeRepo(visitOf("REINSPECTION"));
    await new VisitService(repo).updateVisitItem(1, 9, { status: "NOK" }, 1, 5);
    expect(hook.beforeRevert).toHaveBeenCalledWith(9);
    expect(hook.afterRevert).toHaveBeenCalledWith(9);
  });
});

describe("updateVisitItem in an INITIAL visit", () => {
  it("never touches the revisit hook", async () => {
    const repo = makeRepo(visitOf("INITIAL"));
    await new VisitService(repo).updateVisitItem(1, 9, { status: "OK" }, 1, 5);
    expect(hook.beforeMarkOk).not.toHaveBeenCalled();
    expect(hook.afterMarkOk).not.toHaveBeenCalled();
  });
});

describe("finalize", () => {
  function finalizable(type: "INITIAL" | "REINSPECTION") {
    const v = visitOf(type);
    v.items = [
      { ...v.items[0]!, id: 9, status: "OK" as never, checklistItemId: 11 },
      { ...v.items[0]!, id: 10, status: "NOK" as never, checklistItemId: 13, nonConformity: { id: 1, photos: [] } as never },
    ];
    return v;
  }

  function withValidation(status: string | null) {
    const v = finalizable("REINSPECTION");
    (v.items[0] as Record<string, unknown>).revisitValidation = status === null ? null : { status };
    return v;
  }
  const applied = async (v: unknown) => {
    const repo = makeRepo(v);
    await new VisitService(repo).finalizeVisit(1, { status: "FINALIZED" }, 5, 1);
    return (repo.applyFinalization as ReturnType<typeof vi.fn>).mock.calls[0]![2];
  };

  it("applies an OK item of a REINSPECTION that has no validation (NC resolved by hand)", async () => {
    expect(await applied(withValidation(null))).toEqual([
      { checklistItemId: 11, status: "OK" },
      { checklistItemId: 13, status: "NOK" },
    ]);
  });

  it.each(["PENDING_AI", "NEEDS_HUMAN", "HUMAN_REJECTED"])(
    "skips an OK item of a REINSPECTION whose validation is %s (NOK still applied)",
    async (status) => {
      expect(await applied(withValidation(status))).toEqual([{ checklistItemId: 13, status: "NOK" }]);
    },
  );

  it.each(["AI_APPROVED", "HUMAN_APPROVED"])(
    "applies an OK item of a REINSPECTION whose validation is %s",
    async (status) => {
      expect(await applied(withValidation(status))).toEqual([
        { checklistItemId: 11, status: "OK" },
        { checklistItemId: 13, status: "NOK" },
      ]);
    },
  );

  it("keeps OK items for an INITIAL visit", async () => {
    const repo = makeRepo(finalizable("INITIAL"));
    await new VisitService(repo).finalizeVisit(1, { status: "FINALIZED" }, 5, 1);
    const items = (repo.applyFinalization as ReturnType<typeof vi.fn>).mock.calls[0]![2];
    expect(items).toEqual([
      { checklistItemId: 11, status: "OK" },
      { checklistItemId: 13, status: "NOK" },
    ]);
  });
});

describe("getVisitGrouped revisit fields", () => {
  function detail(extra: Record<string, unknown>) {
    const v = visitOf("REINSPECTION");
    return {
      ...v,
      items: [
        {
          ...v.items[0],
          checklistItem: {
            apartmentRoomService: {
              apartmentRoom: { id: 1, name: "Room" },
              service: { id: 1, name: "Service" },
            },
          },
          ...extra,
        },
      ],
    };
  }

  it("maps revisitPhotos and revisitValidation onto each item", async () => {
    const repo = makeRepo(detail({
      revisitPhotos: [{ id: 3, url: "https://x/a.jpg" }, { id: 4, url: "https://x/b.jpg" }],
      revisitValidation: { status: "NEEDS_HUMAN" },
    }));
    const res = await new VisitService(repo).getVisitGrouped(1, 1);
    const item = res.rooms[0]?.items[0];
    expect(item?.revisitPhotos).toEqual([{ id: 3, url: "https://x/a.jpg" }, { id: 4, url: "https://x/b.jpg" }]);
    expect(item?.revisitValidation).toEqual({ status: "NEEDS_HUMAN" });
  });

  it("returns [] and null when the item has none", async () => {
    const repo = makeRepo(detail({}));
    const res = await new VisitService(repo).getVisitGrouped(1, 1);
    const item = res.rooms[0]?.items[0];
    expect(item?.revisitPhotos).toEqual([]);
    expect(item?.revisitValidation).toBeNull();
  });
});
