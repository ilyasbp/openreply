-- Additive only: two new tables, nothing existing changes.
CREATE TYPE "ScheduledPostStatus" AS ENUM ('PENDING', 'PUBLISHING', 'DONE', 'FAILED', 'CANCELED');

CREATE TABLE "ScheduledPost" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "label" TEXT NOT NULL,
  "publishAt" TIMESTAMP(3) NOT NULL,
  "status" "ScheduledPostStatus" NOT NULL DEFAULT 'PENDING',
  "manifest" JSONB NOT NULL,
  "result" JSONB,
  "error" TEXT,
  "startedAt" TIMESTAMP(3),
  "finishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "ScheduledPost_status_publishAt_idx" ON "ScheduledPost"("status", "publishAt");

CREATE TABLE "ThreadsAccount" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "username" TEXT NOT NULL,
  "accessToken" TEXT NOT NULL,
  "tokenExpiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "ThreadsAccount_username_key" ON "ThreadsAccount"("username");
