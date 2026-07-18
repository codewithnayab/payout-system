const express = require('express');
const { v4: uuid } = require('uuid');
const db = require('./db');
const WalletService = require('./services/walletService');
const SaleService = require('./services/saleService');
const PayoutEngine = require('./services/payoutEngine');
const WithdrawalService = require('./services/withdrawalService');

const wallet = new WalletService(db);
const sales = new SaleService(db);
const payoutEngine = new PayoutEngine(db, wallet);
const withdrawals = new WithdrawalService(db, wallet);

const app = express();
app.use(express.json());

function handle(fn) {
  return (req, res) => {
    try {
      const result = fn(req, res);
      res.json(result);
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  };
}

app.post('/users', handle((req) => {
  const id = req.body.id || uuid();
  db.prepare('INSERT INTO users (id, name) VALUES (?, ?)').run(id, req.body.name);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}));

app.post('/brands', handle((req) => {
  const id = req.body.id || uuid();
  db.prepare('INSERT INTO brands (id, name) VALUES (?, ?)').run(id, req.body.name);
  return db.prepare('SELECT * FROM brands WHERE id = ?').get(id);
}));

app.post('/sales', handle((req) => {
  const { userId, brandId, earning } = req.body;
  return sales.createSale({ userId, brandId, earning });
}));

app.get('/users/:id/sales', handle((req) => sales.listByUser(req.params.id)));

app.post('/admin/advance-payout/run', handle(() => payoutEngine.runAdvancePayoutJob()));

app.post('/admin/sales/:id/reconcile', handle((req) => {
  return payoutEngine.reconcileSale(req.params.id, req.body.status);
}));

app.get('/users/:id/balance', handle((req) => ({
  ledgerBalance: wallet.getLedgerBalance(req.params.id),
  withdrawableBalance: wallet.getWithdrawableBalance(req.params.id)
})));

app.get('/users/:id/transactions', handle((req) => wallet.listTransactions(req.params.id)));

app.post('/users/:id/withdrawals', handle((req) => {
  return withdrawals.requestWithdrawal(req.params.id, req.body.amount);
}));

app.get('/users/:id/withdrawals', handle((req) => withdrawals.listByUser(req.params.id)));

app.post('/webhooks/payout-status', handle((req) => {
  return withdrawals.handleGatewayCallback(req.body.withdrawalId, req.body.status);
}));

module.exports = app;
