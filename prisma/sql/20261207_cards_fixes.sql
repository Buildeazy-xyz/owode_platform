-- Paper cards brought into Owodeexpress, and name/phone fixes made by agents. New tables only.
CREATE TABLE IF NOT EXISTS "CardTransfer" (
  "id"          TEXT NOT NULL,
  "reference"   TEXT NOT NULL,
  "saverId"     TEXT NOT NULL,
  "agentId"     TEXT NOT NULL,
  "payments"    INTEGER NOT NULL,
  "perPayment"  DOUBLE PRECISION NOT NULL,
  "total"       DOUBLE PRECISION NOT NULL,
  "firstDate"   TEXT NOT NULL,
  "lastDate"    TEXT NOT NULL,
  "photoMime"   TEXT,
  "photoData"   BYTEA,
  "note"        TEXT,
  "status"      TEXT NOT NULL DEFAULT 'SUBMITTED',
  "reviewedBy"  TEXT,
  "reviewedAt"  TIMESTAMP(3),
  "reviewNote"  TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CardTransfer_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CardTransfer_saverId_fkey" FOREIGN KEY ("saverId") REFERENCES "CashSaver"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "CardTransfer_reference_key" ON "CardTransfer"("reference");
CREATE INDEX IF NOT EXISTS "CardTransfer_saverId_idx" ON "CardTransfer"("saverId");
CREATE INDEX IF NOT EXISTS "CardTransfer_status_idx" ON "CardTransfer"("status");

CREATE TABLE IF NOT EXISTS "SaverFix" (
  "id"        TEXT NOT NULL,
  "saverId"   TEXT NOT NULL,
  "agentId"   TEXT NOT NULL,
  "field"     TEXT NOT NULL,
  "oldValue"  TEXT,
  "newValue"  TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SaverFix_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SaverFix_saverId_fkey" FOREIGN KEY ("saverId") REFERENCES "CashSaver"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "SaverFix_agentId_createdAt_idx" ON "SaverFix"("agentId", "createdAt");
CREATE INDEX IF NOT EXISTS "SaverFix_saverId_idx" ON "SaverFix"("saverId");

ALTER TABLE "CardTransfer" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SaverFix"     ENABLE ROW LEVEL SECURITY;
