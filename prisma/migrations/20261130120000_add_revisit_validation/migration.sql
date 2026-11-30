-- CreateEnum
CREATE TYPE "RevisitValidationStatus" AS ENUM ('PENDING_AI', 'AI_APPROVED', 'NEEDS_HUMAN', 'HUMAN_APPROVED', 'HUMAN_REJECTED');

-- CreateTable
CREATE TABLE "RevisitPhoto" (
    "id" SERIAL NOT NULL,
    "visit_item_id" INTEGER NOT NULL,
    "url" VARCHAR(500) NOT NULL,
    "public_id" VARCHAR(255) NOT NULL,
    "uploaded_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "company_id" INTEGER NOT NULL,

    CONSTRAINT "RevisitPhoto_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RevisitValidation" (
    "id" SERIAL NOT NULL,
    "visit_item_id" INTEGER NOT NULL,
    "non_conformity_id" INTEGER NOT NULL,
    "status" "RevisitValidationStatus" NOT NULL DEFAULT 'PENDING_AI',
    "ai_result" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "analyzed_at" TIMESTAMPTZ,
    "reviewed_by_id" INTEGER,
    "reviewed_at" TIMESTAMPTZ,
    "review_note" TEXT,
    "company_id" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RevisitValidation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RevisitPhoto_visit_item_id_idx" ON "RevisitPhoto"("visit_item_id");

-- CreateIndex
CREATE INDEX "RevisitPhoto_company_id_idx" ON "RevisitPhoto"("company_id");

-- CreateIndex
CREATE UNIQUE INDEX "RevisitValidation_visit_item_id_key" ON "RevisitValidation"("visit_item_id");

-- CreateIndex
CREATE INDEX "RevisitValidation_status_updated_at_idx" ON "RevisitValidation"("status", "updated_at");

-- CreateIndex
CREATE INDEX "RevisitValidation_company_id_idx" ON "RevisitValidation"("company_id");

-- CreateIndex
CREATE INDEX "RevisitValidation_non_conformity_id_idx" ON "RevisitValidation"("non_conformity_id");

-- AddForeignKey
ALTER TABLE "RevisitPhoto" ADD CONSTRAINT "RevisitPhoto_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RevisitPhoto" ADD CONSTRAINT "RevisitPhoto_visit_item_id_fkey" FOREIGN KEY ("visit_item_id") REFERENCES "VisitItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RevisitValidation" ADD CONSTRAINT "RevisitValidation_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RevisitValidation" ADD CONSTRAINT "RevisitValidation_visit_item_id_fkey" FOREIGN KEY ("visit_item_id") REFERENCES "VisitItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RevisitValidation" ADD CONSTRAINT "RevisitValidation_non_conformity_id_fkey" FOREIGN KEY ("non_conformity_id") REFERENCES "NonConformity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RevisitValidation" ADD CONSTRAINT "RevisitValidation_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

