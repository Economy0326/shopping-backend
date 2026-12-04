CREATE TABLE "CheckoutAttempt" (
    "scopeKey" CHAR(64) PRIMARY KEY,
    "requestHash" CHAR(64) NOT NULL,
    "orderId" TEXT NOT NULL UNIQUE REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
