CREATE TYPE "CancellationSource" AS ENUM ('CUSTOMER', 'DEPOSIT_EXPIRED');

ALTER TABLE "Order"
  ADD COLUMN "cancelSource" "CancellationSource",
  ADD COLUMN "cancelReason" TEXT,
  ADD COLUMN "cancelMemo" TEXT;
