/* Reine Berechnungen in CHF-Rappen. Keine Netz- oder Datenbankzugriffe.
   Bestände/offene Beträge sind Stände zum Stichtag; Umsatz/Zahlungen Periodenwerte. */
function summarize(state, filter = {}) {
  const to = filter.to || '9999-12-31';
  const from = filter.from || '0000-01-01';
  const game = row => !filter.game_id || row.game_id === filter.game_id;
  const alive = row => !row.voided_at;
  const until = date => date && date <= to;
  const period = date => date && date >= from && date <= to;
  const sum = (rows, field) => rows.reduce((total, row) => total + Number(row[field] || 0), 0);
  const batches = state.batches.filter(b => alive(b) && game(b) && until(b.produced_on));
  const sales = state.sales.filter(s => alive(s) && game(s) && until(s.sold_on));
  const saleIds = new Set(sales.map(s => s.id));
  const expenses = state.expenses.filter(e => alive(e) && game(e) && until(e.incurred_on));
  const expenseIds = new Set(expenses.map(e => e.id));
  const payments = state.payments.filter(p => alive(p) && saleIds.has(p.sale_id) && until(p.paid_on));
  const paidExpenses = state.expense_payments.filter(p => alive(p) && expenseIds.has(p.expense_id) && until(p.paid_on));
  const movements = state.movements.filter(m => alive(m) && game(m) && until(m.moved_on));
  const capitalized = new Set(state.categories.filter(c => c.capitalized).map(c => c.id));
  const unitCosts = Object.fromEntries(batches.map(b => [b.id, sum(expenses.filter(e => e.batch_id === b.id && capitalized.has(e.category_id)), 'amount_cents') / b.quantity]));
  const stockMap = new Map();
  function move(batchId, locationId, quantity, gameId) {
    const key = batchId + ':' + locationId;
    if (!stockMap.has(key)) stockMap.set(key, { batch_id: batchId, game_id: gameId, location_id: locationId, quantity: 0 });
    stockMap.get(key).quantity += quantity;
  }
  batches.forEach(b => move(b.id, b.location_id, b.quantity, b.game_id));
  sales.filter(s => s.delivered && until(s.delivered_on || s.sold_on)).forEach(s => move(s.batch_id, s.location_id, -s.quantity, s.game_id));
  movements.forEach(m => {
    move(m.batch_id, m.from_location_id, -m.quantity, m.game_id);
    if (m.kind === 'transfer') move(m.batch_id, m.to_location_id, m.quantity, m.game_id);
  });
  const stock = [...stockMap.values()];
  const saleBalances = sales.map(s => ({ sale_id: s.id, paid_cents: sum(payments.filter(p => p.sale_id === s.id), 'amount_cents'), open_cents: s.total_cents - sum(payments.filter(p => p.sale_id === s.id), 'amount_cents') }));
  const expenseBalances = expenses.map(e => ({ expense_id: e.id, paid_cents: sum(paidExpenses.filter(p => p.expense_id === e.id), 'amount_cents'), open_cents: e.amount_cents - sum(paidExpenses.filter(p => p.expense_id === e.id), 'amount_cents') }));
  const periodSales = sales.filter(s => period(s.sold_on));
  const periodMoves = movements.filter(m => period(m.moved_on));
  const revenue = sum(periodSales, 'total_cents');
  const received = sum(payments.filter(p => period(p.paid_on)), 'amount_cents');
  const paid = sum(paidExpenses.filter(p => period(p.paid_on)), 'amount_cents');
  // Umsatzergebnis am Verkaufsdatum; spätere Lieferung beeinflusst nur den Bestand.
  const soldCost = periodSales.reduce((n, s) => n + (unitCosts[s.batch_id] || 0) * s.quantity, 0);
  const givenCost = periodMoves.filter(m => m.kind !== 'transfer').reduce((n, m) => n + (unitCosts[m.batch_id] || 0) * m.quantity, 0);
  const runningCosts = sum(expenses.filter(e => period(e.incurred_on) && !capitalized.has(e.category_id)), 'amount_cents');
  const transfers = state.transfers.filter(t => alive(t) && until(t.transferred_on) && t.kind === 'settlement');
  // Personenverrechnung gehört zum ganzen Verlag, nicht zu einem einzelnen Spiel.
  const allPayments = state.payments.filter(p => alive(p) && until(p.paid_on));
  const allPaidExpenses = state.expense_payments.filter(p => alive(p) && until(p.paid_on));
  const balances = state.accounts.map(a => {
    const outlay = sum(allPaidExpenses.filter(p => p.account_id === a.id), 'amount_cents');
    const receipts = sum(allPayments.filter(p => p.account_id === a.id), 'amount_cents');
    const out = sum(transfers.filter(t => t.from_account_id === a.id), 'amount_cents');
    const incoming = sum(transfers.filter(t => t.to_account_id === a.id), 'amount_cents');
    return { account_id: a.id, paid_expenses_cents: outlay, received_sales_cents: receipts, settlement_out_cents: out, settlement_in_cents: incoming, balance_cents: outlay - receipts + out - incoming };
  });
  return {
    stock, sale_balances: saleBalances, expense_balances: expenseBalances, account_balances: balances,
    totals: {
      produced: sum(batches, 'quantity'), stock: sum(stock, 'quantity'),
      sold: sum(sales.filter(s => s.delivered && period(s.delivered_on || s.sold_on)), 'quantity'),
      gift: sum(periodMoves.filter(m => m.kind === 'gift'), 'quantity'),
      own_use: sum(periodMoves.filter(m => m.kind === 'own_use'), 'quantity'),
      damaged: sum(periodMoves.filter(m => m.kind === 'damage'), 'quantity'),
      revenue_cents: revenue, received_cents: received,
      expenses_cents: sum(expenses.filter(e => period(e.incurred_on)), 'amount_cents'),
      paid_expenses_cents: paid,
      open_receivables_cents: sum(saleBalances, 'open_cents'),
      open_payables_cents: sum(expenseBalances, 'open_cents'),
      cash_surplus_cents: received - paid,
      estimated_result_cents: Math.round(revenue - soldCost - givenCost - runningCosts),
      inventory_cost_cents: Math.round(stock.reduce((n, s) => n + s.quantity * (unitCosts[s.batch_id] || 0), 0)),
      provisional_costs: batches.some(b => !b.costs_complete)
    }
  };
}
module.exports = { summarize };
