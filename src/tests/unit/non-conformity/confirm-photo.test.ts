import { describe, it, expect, vi } from "vitest";

vi.mock("../../../shared/config/env.js", () => ({
  env: { CLOUDINARY_CLOUD_NAME: "demo", CLOUDINARY_API_KEY: "k", CLOUDINARY_API_SECRET: "s" },
}));
vi.mock("../../../shared/audit/audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../../../shared/push/push-notification.js", () => ({ sendPushToUsers: vi.fn() }));
vi.mock("cloudinary", () => ({ v2: { config: vi.fn(), utils: {}, uploader: {} } }));

import { NonConformityService } from "../../../modules/non-conformity/non-conformity.service.js";
import { isCloudinaryUrl } from "../../../shared/storage/cloudinary.js";
import type { NonConformityRepository } from "../../../modules/non-conformity/non-conformity.repository.js";

const PUBLIC_ID = "home/checkobra/abc";
const GOOD = "https://res.cloudinary.com/demo/image/upload/v1/home/checkobra/abc.jpg";

function setup() {
  const repo = {
    findById: vi.fn().mockResolvedValue({ visitItem: { visit: { status: "ONGOING" } } }),
    countPhotos: vi.fn().mockResolvedValue(0),
    addPhoto: vi.fn().mockResolvedValue({ id: 1 }),
  } as unknown as NonConformityRepository;
  return { repo, svc: new NonConformityService(repo) };
}

describe("NonConformityService.confirmPhoto URL guard", () => {
  it.each([
    ["http", "http://res.cloudinary.com/demo/image/upload/v1/home/checkobra/abc.jpg"],
    ["internal host", "https://169.254.169.254/demo/home/checkobra/abc.jpg"],
    ["wrong cloud", "https://res.cloudinary.com/other/image/upload/v1/home/checkobra/abc.jpg"],
    ["publicId mismatch", "https://res.cloudinary.com/demo/image/upload/v1/home/checkobra/zzz.jpg"],
    ["not a url", "nope"],
  ])("rejects %s with 400 and does not save", async (_n, url) => {
    const { repo, svc } = setup();
    await expect(svc.confirmPhoto(1, url, PUBLIC_ID, 1)).rejects.toMatchObject({
      statusCode: 400,
      message: "Invalid photo URL.",
    });
    expect(repo.addPhoto).not.toHaveBeenCalled();
  });

  it("saves a valid Cloudinary URL", async () => {
    const { repo, svc } = setup();
    await svc.confirmPhoto(1, GOOD, PUBLIC_ID, 1);
    expect(repo.addPhoto).toHaveBeenCalledWith(1, GOOD, PUBLIC_ID, 1);
  });
});

describe("isCloudinaryUrl", () => {
  it("accepts our cloud and rejects others", () => {
    expect(isCloudinaryUrl(GOOD)).toBe(true);
    expect(isCloudinaryUrl("https://res.cloudinary.com/other/x.jpg")).toBe(false);
    expect(isCloudinaryUrl("https://evil.com/demo/x.jpg")).toBe(false);
    expect(isCloudinaryUrl("x")).toBe(false);
  });
});
