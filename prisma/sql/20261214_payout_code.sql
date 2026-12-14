-- Payout code on Cash Ajo withdrawals. Safe to run more than once.
ALTER TABLE "CashWithdrawal" ADD COLUMN IF NOT EXISTS "codeHash" TEXT;
ALTER TABLE "CashWithdrawal" ADD COLUMN IF NOT EXISTS "codeTo" TEXT;
ALTER TABLE "CashWithdrawal" ADD COLUMN IF NOT EXISTS "codeSentAt" TIMESTAMP(3);
ALTER TABLE "CashWithdrawal" ADD COLUMN IF NOT EXISTS "codeExpiresAt" TIMESTAMP(3);
ALTER TABLE "CashWithdrawal" ADD COLUMN IF NOT EXISTS "codeSends" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "CashWithdrawal" ADD COLUMN IF NOT EXISTS "codeTries" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "CashWithdrawal" ADD COLUMN IF NOT EXISTS "confirmedAt" TIMESTAMP(3);
ALTER TABLE "CashWithdrawal" ADD COLUMN IF NOT EXISTS "confirmedBy" TEXT;
