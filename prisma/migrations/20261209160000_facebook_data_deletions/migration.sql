-- P3: keep a public status record after Facebook connection data is removed.
ALTER TABLE "social_connections" ADD COLUMN "reconnectEmailSentAt" TIMESTAMP(3);

CREATE TABLE "facebook_data_deletions" (
  "id" TEXT NOT NULL,
  "confirmationCode" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "facebook_data_deletions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "facebook_data_deletions_confirmationCode_key"
  ON "facebook_data_deletions"("confirmationCode");
