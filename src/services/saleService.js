const { v4: uuid } = require('uuid');

class SaleService {
  constructor(db) {
    this.db = db;
  }

  createSale({ userId, brandId, earning }) {
    const id = uuid();
    this.db.prepare(`
      INSERT INTO sales (id, user_id, brand_id, earning, status, advance_status, advance_amount)
      VALUES (?, ?, ?, ?, 'pending', 'none', 0)
    `).run(id, userId, brandId, earning);
    return this.getSale(id);
  }

  getSale(id) {
    return this.db.prepare('SELECT * FROM sales WHERE id = ?').get(id);
  }

  listByUser(userId) {
    return this.db.prepare('SELECT * FROM sales WHERE user_id = ? ORDER BY created_at DESC').all(userId);
  }

  listPendingWithoutAdvance() {
    return this.db.prepare(`
      SELECT * FROM sales WHERE status = 'pending' AND advance_status = 'none'
    `).all();
  }
}

module.exports = SaleService;
