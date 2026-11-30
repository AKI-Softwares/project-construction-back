import { describe, it, expect, vi } from "vitest";

vi.mock("../../../shared/config/env.js", () => ({
  env: { IMAGE_ANALIZER: "test-key", AI_VALIDATION_MODEL: "gemini-test" },
}));

import {
  buildRevisitPrompt,
  parseRevisitAnalysis,
  GeminiImageAnalyzer,
  MAX_IMAGES_PER_SIDE,
  MAX_IMAGE_BYTES,
} from "../../../shared/ai/image-analyzer.js";

const input = {
  ncDescription: "Rejunte faltando",
  roomName: "Banheiro",
  serviceName: "Revestimento",
  beforeUrls: ["https://img/b1.jpg"],
  afterUrls: ["https://img/a1.jpg"],
};

describe("buildRevisitPrompt", () => {
  it("includes the NC description, room and service", () => {
    const p = buildRevisitPrompt(input);
    expect(p).toContain("Rejunte faltando");
    expect(p).toContain("Banheiro");
    expect(p).toContain("Revestimento");
  });
});

describe("parseRevisitAnalysis", () => {
  it("parses a valid payload", () => {
    const r = parseRevisitAnalysis(
      JSON.stringify({ sameLocation: true, resolved: true, confidence: 0.9, reasoning: "ok" }),
    );
    expect(r.confidence).toBe(0.9);
  });
  it("throws on invalid JSON", () => {
    expect(() => parseRevisitAnalysis("not json")).toThrow();
  });
  it("throws on confidence out of range", () => {
    expect(() =>
      parseRevisitAnalysis(
        JSON.stringify({ sameLocation: true, resolved: true, confidence: 1.5, reasoning: "x" }),
      ),
    ).toThrow();
  });
  it("throws on missing fields", () => {
    expect(() => parseRevisitAnalysis(JSON.stringify({ resolved: true }))).toThrow();
  });
});

function fakeFetch(geminiBody: unknown, geminiStatus = 200) {
  return vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("generativelanguage")) {
      return new Response(JSON.stringify(geminiBody), { status: geminiStatus });
    }
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  }) as unknown as typeof fetch;
}

const goodBody = {
  candidates: [
    {
      content: {
        parts: [
          { text: JSON.stringify({ sameLocation: true, resolved: true, confidence: 0.95, reasoning: "reparado" }) },
        ],
      },
    },
  ],
};

describe("GeminiImageAnalyzer", () => {
  it("returns the parsed analysis", async () => {
    const analyzer = new GeminiImageAnalyzer(fakeFetch(goodBody));
    const r = await analyzer.analyzeRevisit(input);
    expect(r).toEqual({ sameLocation: true, resolved: true, confidence: 0.95, reasoning: "reparado" });
  });

  it("sends the API key header and at most MAX_IMAGES_PER_SIDE images per side", async () => {
    const f = fakeFetch(goodBody);
    const many = Array.from({ length: 9 }, (_, i) => `https://img/${i}.jpg`);
    await new GeminiImageAnalyzer(f).analyzeRevisit({ ...input, beforeUrls: many, afterUrls: many });
    const calls = (f as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const imageCalls = calls.filter((c) => !String(c[0]).includes("generativelanguage"));
    expect(imageCalls).toHaveLength(MAX_IMAGES_PER_SIDE * 2);
    const geminiCall = calls.find((c) => String(c[0]).includes("generativelanguage"))!;
    expect((geminiCall[1] as RequestInit).headers).toMatchObject({ "x-goog-api-key": "test-key" });
  });

  it("throws when Gemini returns a non-2xx status", async () => {
    const analyzer = new GeminiImageAnalyzer(fakeFetch({}, 500));
    await expect(analyzer.analyzeRevisit(input)).rejects.toThrow(/500/);
  });

  it("throws when Gemini returns no content", async () => {
    const analyzer = new GeminiImageAnalyzer(fakeFetch({ candidates: [] }));
    await expect(analyzer.analyzeRevisit(input)).rejects.toThrow();
  });

  it("throws when before or after images are missing", async () => {
    const analyzer = new GeminiImageAnalyzer(fakeFetch(goodBody));
    await expect(analyzer.analyzeRevisit({ ...input, afterUrls: [] })).rejects.toThrow();
    await expect(analyzer.analyzeRevisit({ ...input, beforeUrls: [] })).rejects.toThrow();
  });

  it("fetches images with redirect: error", async () => {
    const f = fakeFetch(goodBody);
    await new GeminiImageAnalyzer(f).analyzeRevisit(input);
    const imageCalls = (f as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => !String(c[0]).includes("generativelanguage"),
    );
    expect(imageCalls.length).toBeGreaterThan(0);
    for (const c of imageCalls) expect((c[1] as RequestInit).redirect).toBe("error");
  });

  it("rejects an image whose content-length exceeds the cap", async () => {
    const f = vi.fn(async () =>
      new Response(new Uint8Array([1]), {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": String(MAX_IMAGE_BYTES + 1) },
      }),
    ) as unknown as typeof fetch;
    await expect(new GeminiImageAnalyzer(f).analyzeRevisit(input)).rejects.toThrow(/too large/);
  });

  it("rejects an image whose downloaded body exceeds the cap (no content-length)", async () => {
    const f = vi.fn(async () =>
      new Response(new Uint8Array(MAX_IMAGE_BYTES + 1), { status: 200, headers: { "content-type": "image/jpeg" } }),
    ) as unknown as typeof fetch;
    await expect(new GeminiImageAnalyzer(f).analyzeRevisit(input)).rejects.toThrow(/too large/);
  });
});
