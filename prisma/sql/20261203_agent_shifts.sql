-- Owodeexpress: agents' working day and location trail, 3 Dec 2026.
-- Two NEW tables only. Nothing existing is changed. Safe to run twice.

CREATE TABLE IF NOT EXISTS "AgentShift" (
  "id"         TEXT NOT NULL,
  "agentId"    TEXT NOT NULL,
  "day"        TEXT NOT NULL,
  "startedAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "startLat"   DOUBLE PRECISION,
  "startLng"   DOUBLE PRECISION,
  "startAcc"   DOUBLE PRECISION,
  "selfieMime" TEXT,
  "selfieData" BYTEA,
  "endedAt"    TIMESTAMP(3),
  "endLat"     DOUBLE PRECISION,
  "endLng"     DOUBLE PRECISION,
  "endAcc"     DOUBLE PRECISION,
  "endNote"    TEXT,
  "trackingOn" BOOLEAN NOT NULL DEFAULT false,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AgentShift_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AgentShift_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "AgentShift_agentId_day_key" ON "AgentShift"("agentId", "day");
CREATE INDEX IF NOT EXISTS "AgentShift_day_idx" ON "AgentShift"("day");

CREATE TABLE IF NOT EXISTS "AgentPing" (
  "id"        TEXT NOT NULL,
  "shiftId"   TEXT NOT NULL,
  "agentId"   TEXT NOT NULL,
  "latitude"  DOUBLE PRECISION NOT NULL,
  "longitude" DOUBLE PRECISION NOT NULL,
  "accuracy"  DOUBLE PRECISION,
  "at"        TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AgentPing_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AgentPing_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "AgentShift"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AgentPing_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "AgentPing_shiftId_at_idx" ON "AgentPing"("shiftId", "at");
CREATE INDEX IF NOT EXISTS "AgentPing_agentId_at_idx" ON "AgentPing"("agentId", "at");

ALTER TABLE "AgentShift" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AgentPing"  ENABLE ROW LEVEL SECURITY;
