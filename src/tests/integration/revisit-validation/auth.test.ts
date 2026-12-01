import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createTestApp } from "../../helpers/build-app.js";

let app: Awaited<ReturnType<typeof createTestApp>>;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
});

describe("revisit-validation unauthenticated surface", () => {
  it("GET /revisit-validations returns 401 without a token", async () => {
    const res = await app.inject({ method: "GET", url: "/revisit-validations" });
    expect(res.statusCode).toBe(401);
  });

  it("PATCH /revisit-validations/:id/reopen returns 401 without a token", async () => {
    const res = await app.inject({ method: "PATCH", url: "/revisit-validations/1/reopen" });
    expect(res.statusCode).toBe(401);
  });

  it("GET /cron/revisit-validation-retry returns 401 without the secret", async () => {
    const res = await app.inject({ method: "GET", url: "/cron/revisit-validation-retry" });
    expect(res.statusCode).toBe(401);
  });
});

describe("revisit-validation non-admin guard and optional reject body", () => {
  // No companyId / not platform admin: authenticate skips the DB lookup; requireCompanyAdmin yields 403.
  const nonAdminToken = () =>
    app.jwt.sign({ sub: "1", role: "user", isCompanyAdmin: false, isPlatformAdmin: false } as never);
  const auth = () => ({ authorization: `Bearer ${nonAdminToken()}` });

  it("GET /revisit-validations returns 403 for a non-admin", async () => {
    const res = await app.inject({ method: "GET", url: "/revisit-validations", headers: auth() });
    expect(res.statusCode).toBe(403);
  });

  it("PATCH reject with no body is not rejected by validation (403 guard, not 400)", async () => {
    const res = await app.inject({ method: "PATCH", url: "/revisit-validations/1/reject", headers: auth() });
    expect(res.statusCode).toBe(403);
  });

  it("PATCH reopen returns 403 for a non-admin, with or without a body", async () => {
    const noBody = await app.inject({ method: "PATCH", url: "/revisit-validations/1/reopen", headers: auth() });
    expect(noBody.statusCode).toBe(403);
    for (const payload of [{}, { note: "x" }]) {
      const res = await app.inject({
        method: "PATCH", url: "/revisit-validations/1/reopen", headers: auth(), payload,
      });
      expect(res.statusCode).toBe(403);
    }
  });

  it("PATCH reject with {} and with a note passes validation", async () => {
    for (const payload of [{}, { note: "x" }]) {
      const res = await app.inject({
        method: "PATCH", url: "/revisit-validations/1/reject", headers: auth(), payload,
      });
      expect(res.statusCode).toBe(403);
    }
  });
});
