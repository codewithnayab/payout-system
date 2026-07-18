const ADVANCE_RATE = 0.1;

class PayoutEngine {
  constructor(db, walletService) {
    this.db = db;
    this.wallet = walletService;
  }

  runAdvancePayoutJob() {
    const pendingSales = this.db.prepare(`
      SELECT * FROM sales WHERE status = 'pending' AND advance_status = 'none'
    `).all();

    const results = [];

    const processOne = this.db.transaction((sale) => {
      const advanceAmount = Number((sale.earning * ADVANCE_RATE).toFixed(2));

      const update = this.db.prepare(`
        UPDATE sales
        SET advance_status = 'paid', advance_amount = ?
        WHERE id = ? AND advance_status = 'none' AND status = 'pending'
      `).run(advanceAmount, sale.id);

      if (update.changes === 0) {
        return null;
      }

      this.wallet.record(sale.user_id, 'ADVANCE_CREDIT', advanceAmount, { saleId: sale.id });
      return { saleId: sale.id, userId: sale.user_id, advanceAmount };
    });

    for (const sale of pendingSales) {
      const result = processOne(sale);
      if (result) results.push(result);
    }

    return results;
  }

  reconcileSale(saleId, newStatus) {
    if (!['approved', 'rejected'].includes(newStatus)) {
      const err = new Error('status must be approved or rejected');
      err.statusCode = 400;
      throw err;
    }

    const run = this.db.transaction(() => {
      const sale = this.db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId);
      if (!sale) {
        const err = new Error('sale not found');
        err.statusCode = 404;
        throw err;
      }
      if (sale.status !== 'pending') {
        const err = new Error(`sale already reconciled as ${sale.status}`);
        err.statusCode = 409;
        throw err;
      }

      const update = this.db.prepare(`
        UPDATE sales
        SET status = ?, reconciled_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'pending'
      `).run(newStatus, saleId);

      if (update.changes === 0) {
        const err = new Error('sale already reconciled');
        err.statusCode = 409;
        throw err;
      }

      let adjustment = 0;

      if (newStatus === 'approved') {
        adjustment = Number((sale.earning - sale.advance_amount).toFixed(2));
        if (adjustment !== 0) {
          this.wallet.record(sale.user_id, 'RECONCILE_CREDIT', adjustment, { saleId });
        }
      } else {
        if (sale.advance_amount > 0) {
          adjustment = Number((-sale.advance_amount).toFixed(2));
          this.wallet.record(sale.user_id, 'RECONCILE_DEBIT', adjustment, { saleId });
        }
      }

      return { sale: this.db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId), adjustment };
    });

    return run();
  }
}

module.exports = PayoutEngine;
