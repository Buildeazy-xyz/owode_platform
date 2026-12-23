-- Money check: contributors' money owed against the bank balance, saved each time an admin checks.
-- New table only; nothing existing is touched. Safe to run more than once.
CREATE TABLE IF NOT EXISTS "MoneyCheck" (
  "id"             TEXT NOT NULL,
  "bankBalance"    DOUBLE PRECISION NOT NULL,
  "owed"           DOUBLE PRECISION NOT NULL,
  "withAgents"     DOUBLE PRECISION NOT NULL,
  "handInsWaiting" DOUBLE PRECISION NOT NULL,
  "shortHandIns"   DOUBLE PRECISION NOT NULL,
  "overpaid"       DOUBLE PRECISION NOT NULL,
  "shouldBeInBank" DOUBLE PRECISION NOT NULL,
  "gap"            DOUBLE PRECISION NOT NULL,
  "contributors"   INTEGER NOT NULL,
  "noCard"         INTEGER NOT NULL,
  "note"           TEXT,
  "createdBy"      TEXT NOT NULL,
  "createdByName"  TEXT NOT NULL,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MoneyCheck_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "MoneyCheck_createdAt_idx" ON "MoneyCheck"("createdAt");
ALTER TABLE "MoneyCheck" ENABLE ROW LEVEL SECURITY;
