# Contract changes

The storefront (`frontend_clearwood`) and the admin panel (`admin_clearwood`) vendor `shared/src` as
pinned contracts and consume the API's response shapes. Every change to either is recorded here,
newest first, in the commit that makes it.

- **Additive only.** New optional fields and new endpoints. A breaking change needs a new versioned
  field or endpoint plus a written migration note for both clients.
- **Bytes count.** Both clients hash `shared/src` with CRLF normalised to LF, so any byte change to a
  contract file moves their pins even when the contract itself did not change. Those changes are
  recorded too, as `formatting`.
- **How the clients check.** Each runs `npm run contracts:check` against its own pinned snapshot (so
  a backend commit never breaks a client build) and `npm run contracts:check -- --against-backend` to
  compare with this repository; `npm run contracts:sync` re-pins.

| Date       | Commit                                         | Contract                                                                                                                  | Change                                                                                                                                                                                              | Kind       | Client action                                                                                                        |
| ---------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------- |
| 2026-12-04 | the `chore(format)` commit that adds this file | `shared/src/cms/blockRegistry.ts`, `shared/src/enums.ts`, `shared/src/schemas/cms.ts`, `shared/src/schemas/fulfilment.ts` | Prettier line wrapping only (AUDIT A-145); no type, schema, enum value or message changed                                                                                                           | formatting | None to keep working. Both clients re-pin with `npm run contracts:sync` at their next sync.                          |
| 2026-12-04 | `bf82c0b`                                      | `shared/src/types/cart.ts`; cart write endpoints                                                                          | `CartValidationDto.droppedCoupon: string \| null` (BC-25). Cart writes except add and validate accept an optional `If-Match` with the cart version; a stale one answers 409 `CART_CONFLICT` (BC-24) | additive   | Storefront: pinned at `bf82c0b`, nothing to do. Admin: pinned at `e37609f`; re-pin (it does not read the new field). |
