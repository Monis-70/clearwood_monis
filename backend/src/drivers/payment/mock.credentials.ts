/**
 * The mock payment driver's credentials. They are committed to this repository and therefore
 * public, so production refuses them as Razorpay's (`config/productionSecrets.ts`, D4). A module of
 * its own with no imports, so the boot-time check can read them without loading a driver.
 */
export const MOCK_KEY_ID = 'rzp_test_mock0000000000';
export const MOCK_KEY_SECRET = 'mock_key_secret_for_tests_only';
export const MOCK_WEBHOOK_SECRET = 'mock_webhook_secret_for_tests_only';
