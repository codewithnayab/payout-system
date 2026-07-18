const path = require('path');
const fs = require('fs');

const dbFile = path.join(__dirname, '..', 'test.db');
for (const ext of ['', '-wal', '-shm']) {
  if (fs.existsSync(dbFile + ext)) fs.unlinkSync(dbFile + ext);
}
process.env.DB_PATH = dbFile;

const app = require('../src/app');

const PORT = 4001;
const BASE = `http://localhost:${PORT}`;

function assert(condition, message) {
  if (!condition) {
    console.error(`FAIL: ${message}`);
    process.exitCode = 1;
  } else {
    console.log(`PASS: ${message}`);
  }
}

async function post(pathname, body) {
  const res = await fetch(`${BASE}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

async function get(pathname) {
  const res = await fetch(`${BASE}${pathname}`);
  return { status: res.status, body: await res.json() };
}

async function main() {
  const server = app.listen(PORT);

  const user = (await post('/users', { id: 'john_doe', name: 'John Doe' })).body;
  await post('/brands', { id: 'brand_1', name: 'brand_1' });

  const saleIds = [];
  for (let i = 0; i < 3; i++) {
    const sale = (await post('/sales', { userId: user.id, brandId: 'brand_1', earning: 40 })).body;
    saleIds.push(sale.id);
  }

  const advanceResults = (await post('/admin/advance-payout/run')).body;
  assert(advanceResults.length === 3, 'advance job processes all 3 pending sales');
  assert(advanceResults.every((r) => r.advanceAmount === 4), 'each advance is 10% of 40 = 4');

  const balanceAfterAdvance = (await get(`/users/${user.id}/balance`)).body;
  assert(balanceAfterAdvance.ledgerBalance === 12, `total advance balance is 12, got ${balanceAfterAdvance.ledgerBalance}`);

  const rerun = (await post('/admin/advance-payout/run')).body;
  assert(rerun.length === 0, 'running advance job again does not double pay');

  const r1 = (await post(`/admin/sales/${saleIds[0]}/reconcile`, { status: 'rejected' })).body;
  const r2 = (await post(`/admin/sales/${saleIds[1]}/reconcile`, { status: 'approved' })).body;
  const r3 = (await post(`/admin/sales/${saleIds[2]}/reconcile`, { status: 'approved' })).body;

  assert(r1.adjustment === -4, `rejected sale adjustment is -4, got ${r1.adjustment}`);
  assert(r2.adjustment === 36 && r3.adjustment === 36, 'approved sale adjustment is earning minus advance = 36');

  const totalReconciliationPayout = r1.adjustment + r2.adjustment + r3.adjustment;
  assert(totalReconciliationPayout === 68, `reconciliation payout total should be 68, got ${totalReconciliationPayout}`);

  const finalBalance = (await get(`/users/${user.id}/balance`)).body;
  assert(finalBalance.ledgerBalance === 80, `total ledger balance (advance 12 + reconciliation 68) should be 80, got ${finalBalance.ledgerBalance}`);

  const doubleReconcile = await post(`/admin/sales/${saleIds[0]}/reconcile`, { status: 'approved' });
  assert(doubleReconcile.status === 409, 'reconciling an already reconciled sale is rejected');

  const withdrawal = (await post(`/users/${user.id}/withdrawals`, { amount: 80 })).body;
  const balanceAfterWithdrawal = (await get(`/users/${user.id}/balance`)).body;
  assert(balanceAfterWithdrawal.withdrawableBalance === 0, 'withdrawable balance is 0 after full withdrawal');

  const secondWithdrawalAttempt = await post(`/users/${user.id}/withdrawals`, { amount: 1 });
  assert(secondWithdrawalAttempt.status === 429, 'second withdrawal within 24h is blocked');

  await post('/webhooks/payout-status', { withdrawalId: withdrawal.id, status: 'failed' });
  const balanceAfterFailure = (await get(`/users/${user.id}/balance`)).body;
  assert(balanceAfterFailure.withdrawableBalance === 80, 'failed payout is credited back to withdrawable balance');

  const retryWithdrawal = await post(`/users/${user.id}/withdrawals`, { amount: 80 });
  assert(retryWithdrawal.status === 200, 'user can immediately retry withdrawal after a failed payout');

  server.close();
}

main();
