const { v4: uuid } = require('uuid');

class WalletService {
  constructor(db) {
    this.db = db;
  }

  record(userId, type, amount, { saleId = null, withdrawalId = null } = {}) {
    const id = uuid();
    this.db.prepare(`
      INSERT INTO wallet_transactions (id, user_id, sale_id, withdrawal_id, type, amount)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, userId, saleId, withdrawalId, type, amount);
    return id;
  }

  getLedgerBalance(userId) {
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS balance
      FROM wallet_transactions
      WHERE user_id = ?
    `).get(userId);
    return row.balance;
  }

  getWithdrawableBalance(userId) {
    const balance = this.getLedgerBalance(userId);
    return balance > 0 ? balance : 0;
  }

  listTransactions(userId) {
    return this.db.prepare(`
      SELECT * FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC
    `).all(userId);
  }
}

module.exports = WalletService;
