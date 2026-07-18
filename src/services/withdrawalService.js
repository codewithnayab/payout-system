const { v4: uuid } = require('uuid');

const WITHDRAWAL_COOLDOWN_MS = 24 * 60 * 60 * 1000;

class WithdrawalService {
  constructor(db, walletService) {
    this.db = db;
    this.wallet = walletService;
  }

  requestWithdrawal(userId, amount) {
    const run = this.db.transaction(() => {
      const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!user) {
        const err = new Error('user not found');
        err.statusCode = 404;
        throw err;
      }

      if (user.last_withdrawal_at) {
        const elapsed = Date.now() - new Date(user.last_withdrawal_at).getTime();
        if (elapsed < WITHDRAWAL_COOLDOWN_MS) {
          const remainingMs = WITHDRAWAL_COOLDOWN_MS - elapsed;
          const err = new Error(`withdrawal not allowed yet, try again in ${Math.ceil(remainingMs / 1000 / 60)} minutes`);
          err.statusCode = 429;
          throw err;
        }
      }

      const balance = this.wallet.getWithdrawableBalance(userId);
      if (amount <= 0 || amount > balance) {
        const err = new Error(`insufficient withdrawable balance, available: ${balance}`);
        err.statusCode = 400;
        throw err;
      }

      const withdrawalId = uuid();
      this.db.prepare(`
        INSERT INTO withdrawals (id, user_id, amount, status)
        VALUES (?, ?, ?, 'pending')
      `).run(withdrawalId, userId, amount);

      this.wallet.record(userId, 'WITHDRAWAL_DEBIT', -amount, { withdrawalId });

      this.db.prepare(`
        UPDATE users SET last_withdrawal_at = CURRENT_TIMESTAMP WHERE id = ?
      `).run(userId);

      return this.db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(withdrawalId);
    });

    return run();
  }

  handleGatewayCallback(withdrawalId, newStatus) {
    if (!['success', 'failed', 'cancelled', 'rejected'].includes(newStatus)) {
      const err = new Error('invalid withdrawal status');
      err.statusCode = 400;
      throw err;
    }

    const run = this.db.transaction(() => {
      const withdrawal = this.db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(withdrawalId);
      if (!withdrawal) {
        const err = new Error('withdrawal not found');
        err.statusCode = 404;
        throw err;
      }
      if (withdrawal.status !== 'pending') {
        const err = new Error(`withdrawal already finalized as ${withdrawal.status}`);
        err.statusCode = 409;
        throw err;
      }

      const update = this.db.prepare(`
        UPDATE withdrawals SET status = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'pending'
      `).run(newStatus, withdrawalId);

      if (update.changes === 0) {
        const err = new Error('withdrawal already finalized');
        err.statusCode = 409;
        throw err;
      }

      if (['failed', 'cancelled', 'rejected'].includes(newStatus)) {
        this.wallet.record(withdrawal.user_id, 'WITHDRAWAL_REVERSAL_CREDIT', withdrawal.amount, { withdrawalId });
        this.db.prepare('UPDATE users SET last_withdrawal_at = NULL WHERE id = ?').run(withdrawal.user_id);
      }

      return this.db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(withdrawalId);
    });

    return run();
  }

  listByUser(userId) {
    return this.db.prepare('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC').all(userId);
  }
}

module.exports = WithdrawalService;
