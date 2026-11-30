import { describe, it, expect } from "vitest";
import { decideValidation } from "../../../modules/revisit-validation/revisit-validation.rules.js";

const base = { sameLocation: true, resolved: true, confidence: 0.9, reasoning: "x" };

describe("decideValidation", () => {
  it("approves when same location, resolved and confidence >= threshold", () => {
    expect(decideValidation(base, 0.8)).toBe("AI_APPROVED");
  });
  it("approves at exactly the threshold", () => {
    expect(decideValidation({ ...base, confidence: 0.8 }, 0.8)).toBe("AI_APPROVED");
  });
  it("needs human when confidence is below the threshold", () => {
    expect(decideValidation({ ...base, confidence: 0.79 }, 0.8)).toBe("NEEDS_HUMAN");
  });
  it("needs human when the AI says not resolved (AI never rejects on its own)", () => {
    expect(decideValidation({ ...base, resolved: false, confidence: 0.99 }, 0.8)).toBe("NEEDS_HUMAN");
  });
  it("needs human when the location does not match", () => {
    expect(decideValidation({ ...base, sameLocation: false }, 0.8)).toBe("NEEDS_HUMAN");
  });
});
