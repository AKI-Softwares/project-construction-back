import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  DATABASE_URL: z.url(),
  JWT_SECRET: z.string().min(8),
  PORT: z.coerce.number().default(3333),
  CORS_ORIGINS: z.string().default(""),
  CLOUDINARY_CLOUD_NAME: z.string().min(1),
  CLOUDINARY_API_KEY: z.string().min(1),
  CLOUDINARY_API_SECRET: z.string().min(1),
  RESEND_API_KEY: z.string().default(''),
  EMAIL_FROM: z.string().default(''),
  CRON_SECRET: z.string().min(16),
  IMAGE_ANALIZER: z.string().default(""),
  AI_VALIDATION_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.8),
  AI_VALIDATION_MODEL: z.string().min(1).default("gemini-2.5-flash"),
});

export const env = envSchema.parse(process.env);
