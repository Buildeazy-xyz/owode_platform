-- Owodeexpress field agents, 2 Dec 2026.
-- Five NEW tables only. Nothing existing is changed or dropped.
-- Cash collected by agents is a record: no link to Wallet or Transaction.
-- Safe to run twice (IF NOT EXISTS everywhere).

CREATE TABLE IF NOT EXISTS "CashSaver" (
  "id"            TEXT NOT NULL,
  "userId"        TEXT NOT NULL,
  "agentId"       TEXT NOT NULL,
  "planAmount"    DOUBLE PRECISION NOT NULL,
  "frequency"     TEXT NOT NULL DEFAULT 'daily',
  "address"       TEXT,
  "occupation"    TEXT,
  "area"          TEXT,
  "bankName"      TEXT,
  "accountNumber" TEXT,
  "accountName"   TEXT,
  "isActive"      BOOLEAN NOT NULL DEFAULT true,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CashSaver_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashSaver_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashSaver_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "CashSaver_userId_key" ON "CashSaver"("userId");
CREATE INDEX IF NOT EXISTS "CashSaver_agentId_idx" ON "CashSaver"("agentId");

CREATE TABLE IF NOT EXISTS "CashHandover" (
  "id"               TEXT NOT NULL,
  "reference"        TEXT NOT NULL,
  "agentId"          TEXT NOT NULL,
  "expectedAmount"   DOUBLE PRECISION NOT NULL,
  "declaredAmount"   DOUBLE PRECISION NOT NULL,
  "collectionCount"  INTEGER NOT NULL,
  "bankName"         TEXT,
  "depositReference" TEXT,
  "slipMime"         TEXT,
  "slipData"         BYTEA,
  "status"           TEXT NOT NULL DEFAULT 'SUBMITTED',
  "reviewedBy"       TEXT,
  "reviewedAt"       TIMESTAMP(3),
  "reviewNote"       TEXT,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CashHandover_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashHandover_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "CashHandover_reference_key" ON "CashHandover"("reference");
CREATE INDEX IF NOT EXISTS "CashHandover_agentId_createdAt_idx" ON "CashHandover"("agentId", "createdAt");
CREATE INDEX IF NOT EXISTS "CashHandover_status_idx" ON "CashHandover"("status");

CREATE TABLE IF NOT EXISTS "CashCollection" (
  "id"             TEXT NOT NULL,
  "reference"      TEXT NOT NULL,
  "clientId"       TEXT,
  "saverId"        TEXT NOT NULL,
  "agentId"        TEXT NOT NULL,
  "amount"         DOUBLE PRECISION NOT NULL,
  "method"         TEXT NOT NULL DEFAULT 'cash',
  "bankReference"  TEXT,
  "note"           TEXT,
  "latitude"       DOUBLE PRECISION,
  "longitude"      DOUBLE PRECISION,
  "accuracy"       DOUBLE PRECISION,
  "deviceTime"     TIMESTAMP(3),
  "status"         TEXT NOT NULL DEFAULT 'RECORDED',
  "disputeReason"  TEXT,
  "disputedAt"     TIMESTAMP(3),
  "resolvedBy"     TEXT,
  "resolvedAt"     TIMESTAMP(3),
  "resolutionNote" TEXT,
  "handoverId"     TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CashCollection_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashCollection_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "CashCollection_saverId_fkey" FOREIGN KEY ("saverId") REFERENCES "CashSaver"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashCollection_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashCollection_handoverId_fkey" FOREIGN KEY ("handoverId") REFERENCES "CashHandover"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "CashCollection_reference_key" ON "CashCollection"("reference");
CREATE UNIQUE INDEX IF NOT EXISTS "CashCollection_clientId_key" ON "CashCollection"("clientId");
CREATE INDEX IF NOT EXISTS "CashCollection_agentId_createdAt_idx" ON "CashCollection"("agentId", "createdAt");
CREATE INDEX IF NOT EXISTS "CashCollection_saverId_createdAt_idx" ON "CashCollection"("saverId", "createdAt");
CREATE INDEX IF NOT EXISTS "CashCollection_handoverId_idx" ON "CashCollection"("handoverId");

CREATE TABLE IF NOT EXISTS "FieldVisit" (
  "id"        TEXT NOT NULL,
  "clientId"  TEXT,
  "saverId"   TEXT NOT NULL,
  "agentId"   TEXT NOT NULL,
  "outcome"   TEXT NOT NULL DEFAULT 'NO_PAYMENT',
  "reason"    TEXT NOT NULL,
  "note"      TEXT,
  "latitude"  DOUBLE PRECISION,
  "longitude" DOUBLE PRECISION,
  "accuracy"  DOUBLE PRECISION,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FieldVisit_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "FieldVisit_saverId_fkey" FOREIGN KEY ("saverId") REFERENCES "CashSaver"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "FieldVisit_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "FieldVisit_clientId_key" ON "FieldVisit"("clientId");
CREATE INDEX IF NOT EXISTS "FieldVisit_agentId_createdAt_idx" ON "FieldVisit"("agentId", "createdAt");
CREATE INDEX IF NOT EXISTS "FieldVisit_saverId_createdAt_idx" ON "FieldVisit"("saverId", "createdAt");

CREATE TABLE IF NOT EXISTS "CashWithdrawal" (
  "id"              TEXT NOT NULL,
  "reference"       TEXT NOT NULL,
  "saverId"         TEXT NOT NULL,
  "agentId"         TEXT NOT NULL,
  "amount"          DOUBLE PRECISION NOT NULL,
  "commission"      DOUBLE PRECISION NOT NULL DEFAULT 0,
  "payout"          DOUBLE PRECISION NOT NULL,
  "cyclesCharged"   INTEGER NOT NULL DEFAULT 0,
  "bankName"        TEXT NOT NULL,
  "accountNumber"   TEXT NOT NULL,
  "accountName"     TEXT NOT NULL,
  "note"            TEXT,
  "status"          TEXT NOT NULL DEFAULT 'PENDING',
  "firstApprovedBy" TEXT,
  "firstApprovedAt" TIMESTAMP(3),
  "paidBy"          TEXT,
  "paidAt"          TIMESTAMP(3),
  "rejectedBy"      TEXT,
  "rejectedAt"      TIMESTAMP(3),
  "rejectReason"    TEXT,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CashWithdrawal_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashWithdrawal_amount_check" CHECK ("amount" > 0 AND "payout" >= 0 AND "commission" >= 0),
  CONSTRAINT "CashWithdrawal_saverId_fkey" FOREIGN KEY ("saverId") REFERENCES "CashSaver"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashWithdrawal_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "CashWithdrawal_reference_key" ON "CashWithdrawal"("reference");
CREATE INDEX IF NOT EXISTS "CashWithdrawal_status_idx" ON "CashWithdrawal"("status");
CREATE INDEX IF NOT EXISTS "CashWithdrawal_saverId_idx" ON "CashWithdrawal"("saverId");

-- Same as PaymentEvent: Supabase's public API can't read these; only the OWODE server can.
ALTER TABLE "CashSaver"      ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CashHandover"   ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CashCollection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FieldVisit"     ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CashWithdrawal" ENABLE ROW LEVEL SECURITY;
