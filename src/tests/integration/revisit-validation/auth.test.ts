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

  it("GET /cron/revisit-validation-retry returns 401 without the secret", async () => {
    const res = await app.inject({ method: "GET", url: "/cron/revisit-validation-retry" });
    expect(res.statusCode).toBe(401);
  });
});
