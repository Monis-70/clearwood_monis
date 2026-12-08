-- Phases 4-5 (AUDIT A-183): a cash-on-delivery order gets a confirmation of its own, naming the
-- amount due on delivery; the payment template says the money arrived. The deploy runs no seed, so
-- the template ships here (docs/DB_MIGRATION_PLAN.md, the COD confirmation section). Data only,
-- create-only: one row, written only when no ORDER_CONFIRMED_COD e-mail template exists, so an
-- admin's later wording is never touched. Online; roll back by deleting the row (the previous
-- release never sends the event).

INSERT INTO `NotificationTemplate` (`id`, `event`, `channel`, `subject`, `body`, `isActive`, `version`, `createdAt`, `updatedAt`)
SELECT
    'cwtpl-order-confirmed-cod-email',
    'ORDER_CONFIRMED_COD',
    'EMAIL',
    'Order {{orderNumber}} is confirmed',
    CONCAT(
        'Hello {{customerName}},', CHAR(10 USING utf8mb4),
        CHAR(10 USING utf8mb4),
        'Order {{orderNumber}} is confirmed. You pay {{amountDue}} when it is delivered.', CHAR(10 USING utf8mb4),
        CHAR(10 USING utf8mb4),
        'We are preparing your {{itemCount}} item(s) for dispatch to {{shippingCity}} {{shippingPincode}}. You will hear from us again when they leave our workshop.', CHAR(10 USING utf8mb4),
        CHAR(10 USING utf8mb4),
        'ClearWood Furnitures', CHAR(10 USING utf8mb4),
        'Questions? Reply to {{supportEmail}}.'
    ),
    true,
    0,
    CURRENT_TIMESTAMP(3),
    CURRENT_TIMESTAMP(3)
FROM DUAL
WHERE NOT EXISTS (
    SELECT 1 FROM `NotificationTemplate` WHERE `event` = 'ORDER_CONFIRMED_COD' AND `channel` = 'EMAIL'
);
