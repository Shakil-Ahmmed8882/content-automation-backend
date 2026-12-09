-- M2: allow multiple user connections per platform and prevent one provider
-- account from being connected by multiple users (D3 + D11).
UPDATE "social_connections"
SET "platformAccountId" = 'legacy:' || "id"
WHERE "platformAccountId" IS NULL;

DROP INDEX IF EXISTS "social_connections_userId_platformId_key";
CREATE UNIQUE INDEX "social_connections_userId_platformId_platformAccountId_key"
  ON "social_connections"("userId", "platformId", "platformAccountId");
CREATE UNIQUE INDEX "social_connections_platformId_platformAccountId_key"
  ON "social_connections"("platformId", "platformAccountId");
CREATE INDEX "social_connections_userId_platformId_idx"
  ON "social_connections"("userId", "platformId");

-- One publication per selected connection; a user may publish to multiple
-- Pages on the same platform in one execution.
DROP INDEX IF EXISTS "publications_executionId_platformId_key";
CREATE UNIQUE INDEX "publications_executionId_connectionId_key"
  ON "publications"("executionId", "connectionId");
