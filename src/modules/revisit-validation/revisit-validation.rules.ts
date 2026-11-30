import type { RevisitAnalysis } from "../../shared/ai/image-analyzer.js";

// A IA só pode aprovar. Rejeição ou dúvida sempre vai para um humano.
export function decideValidation(
  analysis: RevisitAnalysis,
  threshold: number,
): "AI_APPROVED" | "NEEDS_HUMAN" {
  return analysis.sameLocation && analysis.resolved && analysis.confidence >= threshold
    ? "AI_APPROVED"
    : "NEEDS_HUMAN";
}
