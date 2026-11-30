import { z } from "zod";
import { env } from "../config/env.js";

export const MAX_IMAGES_PER_SIDE = 4;
const GEMINI_TIMEOUT_MS = 45_000;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export interface RevisitAnalysisInput {
  ncDescription: string;
  roomName: string;
  serviceName: string;
  beforeUrls: string[];
  afterUrls: string[];
}

export const revisitAnalysisSchema = z.object({
  sameLocation: z.boolean(),
  resolved: z.boolean(),
  confidence: z.number().min(0).max(1),
  reasoning: z.string().min(1),
});
export type RevisitAnalysis = z.infer<typeof revisitAnalysisSchema>;

export interface ImageAnalyzer {
  analyzeRevisit(input: RevisitAnalysisInput): Promise<RevisitAnalysis>;
}

export function buildRevisitPrompt(input: RevisitAnalysisInput): string {
  return [
    "Você é um assistente de vistoria de obras. Uma não conformidade foi registrada em uma vistoria e o reparo foi solicitado.",
    "",
    `Cômodo: ${input.roomName}`,
    `Serviço: ${input.serviceName}`,
    `Problema apontado pelo vistoriador: "${input.ncDescription}"`,
    "",
    "Você receberá primeiro as imagens ANTES (que mostram o problema) e depois as imagens DEPOIS (tiradas na revisita, após o reparo).",
    "Compare-as e responda SOMENTE em JSON com os campos:",
    "- sameLocation: true se as imagens DEPOIS parecem ser do mesmo local/objeto das imagens ANTES.",
    "- resolved: true se o problema descrito foi corrigido.",
    "- confidence: número de 0 a 1 indicando sua confiança na avaliação.",
    "- reasoning: justificativa curta, em português, para ajudar o analista humano na confirmação final.",
    "",
    "Regras: nunca presuma. Se as fotos estiverem desfocadas, escuras, de ângulo diferente ou ambíguas, reduza a confidence.",
    "Se não for possível afirmar que o problema foi resolvido, use resolved=false.",
  ].join("\n");
}

export function parseRevisitAnalysis(text: string): RevisitAnalysis {
  return revisitAnalysisSchema.parse(JSON.parse(text));
}

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    sameLocation: { type: "BOOLEAN" },
    resolved: { type: "BOOLEAN" },
    confidence: { type: "NUMBER" },
    reasoning: { type: "STRING" },
  },
  required: ["sameLocation", "resolved", "confidence", "reasoning"],
};

export class GeminiImageAnalyzer implements ImageAnalyzer {
  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  private async toInlinePart(url: string) {
    const res = await this.fetchFn(url, {
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) throw new Error(`Image download failed: ${res.status}`);
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
      throw new Error("Image too large.");
    }
    const mimeType = res.headers.get("content-type")?.split(";")[0] ?? "image/jpeg";
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_IMAGE_BYTES) throw new Error("Image too large.");
    const data = Buffer.from(buf).toString("base64");
    return { inline_data: { mime_type: mimeType, data } };
  }

  async analyzeRevisit(input: RevisitAnalysisInput): Promise<RevisitAnalysis> {
    if (!env.IMAGE_ANALIZER) throw new Error("IMAGE_ANALIZER is not configured.");
    const before = input.beforeUrls.slice(0, MAX_IMAGES_PER_SIDE);
    const after = input.afterUrls.slice(0, MAX_IMAGES_PER_SIDE);
    if (before.length === 0 || after.length === 0) {
      throw new Error("Both before and after images are required.");
    }

    const [beforeParts, afterParts] = await Promise.all([
      Promise.all(before.map((u) => this.toInlinePart(u))),
      Promise.all(after.map((u) => this.toInlinePart(u))),
    ]);

    const parts = [
      { text: buildRevisitPrompt(input) },
      { text: "Imagens ANTES:" },
      ...beforeParts,
      { text: "Imagens DEPOIS:" },
      ...afterParts,
    ];

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${env.AI_VALIDATION_MODEL}:generateContent`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.IMAGE_ANALIZER },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
          temperature: 0,
        },
      }),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Gemini request failed: ${res.status}`);

    const body = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };
    const text = body.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error("Gemini returned no content.");
    return parseRevisitAnalysis(text);
  }
}
