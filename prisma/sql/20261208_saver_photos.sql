-- A photo of each Owodeexpress saver, taken by their agent (OLCB). New table only.
CREATE TABLE IF NOT EXISTS "SaverPhoto" (
  "saverId"   TEXT NOT NULL,
  "mime"      TEXT NOT NULL,
  "data"      BYTEA NOT NULL,
  "takenBy"   TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SaverPhoto_pkey" PRIMARY KEY ("saverId"),
  CONSTRAINT "SaverPhoto_saverId_fkey" FOREIGN KEY ("saverId") REFERENCES "CashSaver"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "SaverPhoto" ENABLE ROW LEVEL SECURITY;
