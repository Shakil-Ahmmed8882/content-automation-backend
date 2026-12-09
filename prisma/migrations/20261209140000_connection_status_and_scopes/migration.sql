-- M1: persist connection lifecycle/permission metadata and publish error codes.
CREATE TYPE "ConnectionStatus" AS ENUM ('ACTIVE', 'EXPIRING', 'EXPIRED', 'REVOKED', 'ERROR');
CREATE TYPE "ConnectionAccountType" AS ENUM ('PROFILE', 'PAGE', 'ORGANIZATION');

ALTER TABLE "social_connections"
  ADD COLUMN "accountType" "ConnectionAccountType" NOT NULL DEFAULT 'PROFILE',
  ADD COLUMN "grantedScopes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "status" "ConnectionStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "lastCheckedAt" TIMESTAMP(3),
  ADD COLUMN "lastErrorCode" TEXT,
  ADD COLUMN "isDefault" BOOLEAN NOT NULL DEFAULT TRUE;

UPDATE "social_connections" AS connection
SET "accountType" = CASE WHEN platform."key" = 'facebook' THEN 'PAGE'::"ConnectionAccountType"
                         ELSE 'PROFILE'::"ConnectionAccountType" END
FROM "platforms" AS platform
WHERE connection."platformId" = platform."id";

CREATE INDEX "social_connections_status_expiresAt_idx"
  ON "social_connections"("status", "expiresAt");

ALTER TABLE "publication_attempts" ADD COLUMN "errorCode" TEXT;
