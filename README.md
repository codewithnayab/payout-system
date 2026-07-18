# User Payout Management System

Low-level design and working implementation for an affiliate payout system that handles advance payouts, reconciliation-based final payouts, withdrawal cooldowns, and failed-payout recovery.

Runtime: Node.js, Express, SQLite (better-sqlite3).

## 1. Core Entities

**User** — an affiliate who earns commission on sales.

**Brand** — the merchant a sale belongs to.

**Sale** — a single affiliate transaction. Moves through the lifecycle `pending -> approved | rejected`. Tracks whether an advance has already been paid on it, so the advance job is idempotent.

**WalletTransaction** — an immutable ledger entry. Every credit or debit to a user's balance is recorded here instead of mutating a single `balance` column directly. This gives a full audit trail and makes the balance a derived value (`SUM(amount)`), which avoids a whole class of bugs where a cached balance drifts from reality after partial failures.

**Withdrawal** — a request by the user to cash out. Goes through `pending -> success | failed | cancelled | rejected`.

## 2. Database Schema

```
users
  id (PK)
  name
  last_withdrawal_at   -- nullable, used for the 24h cooldown
  created_at

brands
  id (PK)
  name

sales
  id (PK)
  user_id (FK -> users.id)
  brand_id (FK -> brands.id)
  earning
  status            -- pending | approved | rejected
  advance_status    -- none | paid
  advance_amount
  created_at
  reconciled_at

wallet_transactions
  id (PK)
  user_id (FK -> users.id)
  sale_id (FK -> sales.id, nullable)
  withdrawal_id (FK -> withdrawals.id, nullable)
  type       -- ADVANCE_CREDIT | RECONCILE_CREDIT | RECONCILE_DEBIT | WITHDRAWAL_DEBIT | WITHDRAWAL_REVERSAL_CREDIT
  amount     -- signed: positive = credit, negative = debit
  created_at

withdrawals
  id (PK)
  user_id (FK -> users.id)
  amount
  status     -- pending | success | failed | cancelled | rejected
  created_at
  updated_at
```

Relationships: `users 1--N sales`, `users 1--N withdrawals`, `users 1--N wallet_transactions`, `sales 1--N wallet_transactions` (a sale can generate an advance entry and later a reconciliation entry), `withdrawals 1--N wallet_transactions` (a withdrawal generates a debit, and possibly a later reversal credit).

Indexes: `sales(status, advance_status)` for the advance job's scan, `wallet_transactions(user_id)` and `withdrawals(user_id)` for balance/history lookups.

## 3. Class / Service Design

- `SaleService` — create sales, read sales, list sales pending an advance.
- `WalletService` — append-only ledger writer and balance reader (`getLedgerBalance`, `getWithdrawableBalance`).
- `PayoutEngine` — the two business-rule-heavy operations:
  - `runAdvancePayoutJob()` — scans pending sales with no advance yet, pays 10% on each.
  - `reconcileSale(saleId, status)` — applies the approved/rejected math against the ledger.
- `WithdrawalService` — enforces the 24h cooldown, debits on request, and handles the gateway callback for failed/cancelled/rejected payouts (Question 2).

Each service takes the `db` handle and, where relevant, the `WalletService` instance as a constructor argument, rather than importing a singleton. This keeps them testable in isolation and makes the dependency graph explicit.

## 4. Key Design Decisions

**Ledger over mutable balance.** A user's balance is never stored as a single number that gets incremented/decremented. It's always `SUM(wallet_transactions.amount)`. This makes every credit/debit auditable, makes the failed-payout reversal (Question 2) trivial to implement correctly, and makes concurrent-write bugs far less likely since each operation only appends a row.

**Idempotency via conditional UPDATE, not a lock table.** The advance job's core guarantee — "never advance-pay the same sale twice, even if the job runs multiple times" — is enforced by:
```sql
UPDATE sales SET advance_status = 'paid', advance_amount = ?
WHERE id = ? AND advance_status = 'none' AND status = 'pending'
```
If zero rows are affected, another run already claimed this sale, and the wallet credit is skipped. The same pattern (`WHERE status = 'pending'`) guards `reconcileSale` against double reconciliation, and `WHERE status = 'pending'` on withdrawals guards the gateway callback against double reversal. This is cheap, works under SQLite's serialized writes, and generalizes to Postgres/MySQL under `SELECT ... FOR UPDATE` or the same conditional-update trick if the system is scaled out.

**Final payout math matches the spec exactly.**
- Approved: `credit(earning - advance_amount)`.
- Rejected: `debit(advance_amount)` — recorded as `RECONCILE_DEBIT` with a negative amount, so it naturally reduces the ledger sum.

Worked against the assignment's own example (3 sales of ₹40 each, one rejected and two approved): advance job pays ₹4 × 3 = ₹12, reconciliation then nets −₹4 + ₹36 + ₹36 = ₹68, for a running ledger total of ₹80 (which equals the sum of the two approved sales' full earnings — correct, since the rejected sale nets to zero once its advance is clawed back). This is verified by `test/scenario.js`.

**Withdrawable balance can't go negative in the user's favor.** `getWithdrawableBalance` clamps to `max(0, ledgerBalance)`. If enough sales get rejected after their advance was paid, the ledger can legitimately go negative (the user owes the platform); the user simply can't withdraw until future earnings bring the balance back above zero. This is a deliberate simplification — a production system would likely net this debt against the *next* advance/final payout automatically, which the ledger model supports without any schema change.

**24-hour withdrawal cooldown, tied to successful completion.** `last_withdrawal_at` is stamped when a withdrawal is *requested* (to prevent a burst of concurrent requests), but if that withdrawal later fails/cancels/is rejected, `last_withdrawal_at` is cleared. Rationale: the business rule ("one withdrawal every 24h") is about limiting successful payouts the platform has to process, not about punishing the user for a failure that wasn't theirs — and Question 2 explicitly asks for the user to be able to "initiate another withdrawal for that amount," which wouldn't be possible for up to 24h otherwise. This assumption is called out here since the spec doesn't state it explicitly.

**Failed payout recovery (Question 2)** is handled by `WithdrawalService.handleGatewayCallback`. On `failed | cancelled | rejected`, it writes a `WITHDRAWAL_REVERSAL_CREDIT` for the original amount, which restores the withdrawable balance, and resets the cooldown. It's guarded by the same `WHERE status = 'pending'` idempotency pattern so a duplicate webhook delivery can't double-credit the user.

## 5. API Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/users` | Create a user |
| POST | `/brands` | Create a brand |
| POST | `/sales` | Create a sale (`status` defaults to `pending`) |
| GET | `/users/:id/sales` | List a user's sales |
| POST | `/admin/advance-payout/run` | Run the advance payout job (would normally be a cron trigger) |
| POST | `/admin/sales/:id/reconcile` | Reconcile a sale, body `{ "status": "approved" \| "rejected" }` |
| GET | `/users/:id/balance` | Ledger balance and withdrawable balance |
| GET | `/users/:id/transactions` | Full wallet ledger for a user |
| POST | `/users/:id/withdrawals` | Request a withdrawal, body `{ "amount": number }` |
| GET | `/users/:id/withdrawals` | List a user's withdrawals |
| POST | `/webhooks/payout-status` | Payment gateway callback, body `{ "withdrawalId", "status" }` |

## 6. Edge Cases Handled

- Advance job re-run (cron overlap, manual retry) never double-pays — enforced at the DB row level, not in application memory.
- Reconciling a sale that's already `approved`/`rejected` returns `409` instead of silently double-applying the adjustment.
- Reconciling a non-existent sale returns `404`.
- Withdrawal request for more than the withdrawable balance is rejected with the current balance in the error.
- Second withdrawal within 24h is rejected with the remaining wait time.
- Duplicate gateway callback for the same withdrawal is rejected (`409`) instead of double-crediting a reversal.
- A rejected sale that never received an advance produces no adjustment at all (no negative ledger entry for ₹0).

## 7. Running It

```bash
npm install
npm start          # starts the API on :3000
npm test           # runs test/scenario.js, an end-to-end run of the assignment's worked example
```

## 8. What's Deliberately Out of Scope

- Auth/authz on the admin endpoints (would sit in front as middleware in a real deployment).
- A real payment gateway integration — `/webhooks/payout-status` stands in for that callback.
- Horizontal scaling considerations (SQLite is single-writer by design; the same conditional-update idempotency pattern carries over cleanly to Postgres with row-level locking if this needs to scale out).
