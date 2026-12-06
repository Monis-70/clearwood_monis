-- Phase 3 A5 (A-014): one Payment row per Razorpay payment id. Every attempt on a Razorpay order
-- is found by that order's id, so the lookup gets an index. Additive, online (InnoDB builds a
-- secondary index in place, without blocking writes); roll back with DROP INDEX.
CREATE INDEX `Payment_providerOrderId_idx` ON `Payment`(`providerOrderId`);
