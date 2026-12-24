const test = require('node:test');
const assert = require('node:assert/strict');
const { summarize } = require('../server/summary.cjs');

function fixture() {
  return {
    games: [{ id: 'speed', name: 'Speed Up' }, { id: 'sum', name: 'SumSum' }],
    locations: [{ id: 'depot' }, { id: 'home' }],
    accounts: [{ id: 'leon', type: 'person' }, { id: 'florens', type: 'person' }, { id: 'business', type: 'business' }, { id: 'mother', type: 'third_party' }],
    categories: [{ id: 'production', capitalized: true }, { id: 'software', capitalized: false }],
    batches: [{ id: 'batch', game_id: 'speed', quantity: 1000, location_id: 'depot', produced_on: '2026-01-01', costs_complete: true }],
    sales: [], movements: [], expenses: [], payments: [], expense_payments: [], transfers: []
  };
}
function sale(overrides = {}) {
  return { id: 'sale', game_id: 'speed', batch_id: 'batch', location_id: 'depot', quantity: 100, unit_price_cents: 1000, total_cents: 100000, sold_on: '2026-02-01', delivered: true, delivered_on: '2026-02-01', ...overrides };
}
function expense(overrides = {}) {
  return { id: 'expense', game_id: 'speed', batch_id: 'batch', category_id: 'production', amount_cents: 400000, incurred_on: '2026-01-01', ...overrides };
}
function balance(result, id) { return result.account_balances.find(row => row.account_id === id); }

test('opening production is stock, not revenue or profit', () => {
  const { totals } = summarize(fixture());
  assert.equal(totals.produced, 1000);
  assert.equal(totals.stock, 1000);
  assert.equal(totals.revenue_cents, 0);
  assert.equal(totals.estimated_result_cents, 0);
  assert.equal(totals.provisional_costs, false);
});

test('cash, invoice revenue, allocated cost and remaining inventory are distinct', () => {
  const state = fixture();
  state.sales.push(sale());
  state.expenses.push(expense(), expense({ id: 'software-expense', batch_id: null, category_id: 'software', amount_cents: 5000 }));
  state.movements.push({ id: 'gift', game_id: 'speed', batch_id: 'batch', from_location_id: 'depot', quantity: 10, kind: 'gift', moved_on: '2026-02-02' });
  state.expense_payments.push({ expense_id: 'expense', account_id: 'leon', amount_cents: 400000, paid_on: '2026-01-02' }, { expense_id: 'software-expense', account_id: 'business', amount_cents: 5000, paid_on: '2026-01-03' });
  state.payments.push({ sale_id: 'sale', account_id: 'business', amount_cents: 50000, paid_on: '2026-02-03' });
  const { totals } = summarize(state);
  assert.equal(totals.revenue_cents, 100000);
  assert.equal(totals.received_cents, 50000);
  assert.equal(totals.expenses_cents, 405000);
  assert.equal(totals.paid_expenses_cents, 405000);
  assert.equal(totals.cash_surplus_cents, -355000);
  assert.equal(totals.estimated_result_cents, 51000);
  assert.equal(totals.inventory_cost_cents, 356000);
  assert.equal(totals.open_receivables_cents, 50000);
  assert.equal(totals.stock, 890);
});

test('two partial payments clear one invoice without delivering stock twice', () => {
  const state = fixture(); state.sales.push(sale());
  assert.equal(summarize(state).totals.open_receivables_cents, 100000);
  state.payments.push({ sale_id: 'sale', account_id: 'business', amount_cents: 50000, paid_on: '2026-02-02' });
  assert.equal(summarize(state).totals.open_receivables_cents, 50000);
  state.payments.push({ sale_id: 'sale', account_id: 'business', amount_cents: 50000, paid_on: '2026-03-01' });
  const result = summarize(state);
  assert.deepEqual(result.sale_balances, [{ sale_id: 'sale', paid_cents: 100000, open_cents: 0 }]);
  assert.equal(result.totals.stock, 900);
  assert.equal(result.totals.sold, 100);
  assert.equal(result.totals.revenue_cents, 100000);
});

test('private advances and reimbursement count the expense once', () => {
  const state = fixture(); state.expenses.push(expense());
  state.expense_payments.push({ expense_id: 'expense', account_id: 'leon', amount_cents: 400000, paid_on: '2026-01-02' });
  assert.equal(balance(summarize(state), 'leon').balance_cents, 400000);
  state.transfers.push({ from_account_id: 'business', to_account_id: 'leon', kind: 'settlement', amount_cents: 400000, transferred_on: '2026-02-01' });
  const result = summarize(state);
  assert.equal(balance(result, 'leon').balance_cents, 0);
  assert.equal(result.totals.expenses_cents, 400000);
  assert.equal(result.totals.paid_expenses_cents, 400000);
  assert.equal(result.totals.cash_surplus_cents, -400000);
});

test('private customer receipts reduce the amount owed to the person', () => {
  const state = fixture(); state.expenses.push(expense()); state.sales.push(sale());
  state.expense_payments.push({ expense_id: 'expense', account_id: 'leon', amount_cents: 400000, paid_on: '2026-01-02' });
  state.payments.push({ sale_id: 'sale', account_id: 'leon', amount_cents: 10000, paid_on: '2026-02-02' });
  state.transfers.push({ from_account_id: 'business', to_account_id: 'leon', kind: 'settlement', amount_cents: 100000, transferred_on: '2026-02-03' });
  assert.equal(balance(summarize(state), 'leon').balance_cents, 290000);
  state.transfers.push({ from_account_id: 'leon', to_account_id: 'business', kind: 'settlement', amount_cents: 10000, transferred_on: '2026-02-04' });
  const result = summarize(state);
  assert.equal(balance(result, 'leon').balance_cents, 300000);
  assert.equal(result.totals.received_cents, 10000);
  assert.equal(result.totals.revenue_cents, 100000);
});

test('third-party advances work like founder advances; deposits are not settlement or revenue', () => {
  const state = fixture(); state.expenses.push(expense({ id: 'depot-fee', category_id: 'software', amount_cents: 5000 }));
  state.expense_payments.push({ expense_id: 'depot-fee', account_id: 'mother', amount_cents: 5000, paid_on: '2026-01-02' });
  state.transfers.push({ from_account_id: 'leon', to_account_id: 'business', kind: 'deposit', amount_cents: 100000, transferred_on: '2026-01-02' });
  assert.equal(balance(summarize(state), 'mother').balance_cents, 5000);
  assert.equal(balance(summarize(state), 'leon').balance_cents, 0);
  assert.equal(summarize(state).totals.received_cents, 0);
});

test('warehouse transfers preserve total stock and gifts/own use/damage create no sales', () => {
  const state = fixture();
  state.movements.push(
    { game_id: 'speed', batch_id: 'batch', from_location_id: 'depot', to_location_id: 'home', kind: 'transfer', quantity: 1000, moved_on: '2026-01-02' },
    ...[['gift', 10], ['own_use', 2], ['damage', 3]].map(([kind, quantity]) => ({ game_id: 'speed', batch_id: 'batch', from_location_id: 'home', kind, quantity, moved_on: '2026-01-03' }))
  );
  const result = summarize(state);
  assert.equal(result.totals.produced, 1000);
  assert.equal(result.totals.stock, 985);
  assert.equal(result.stock.find(row => row.location_id === 'depot').quantity, 0);
  assert.equal(result.stock.find(row => row.location_id === 'home').quantity, 985);
  assert.equal(result.totals.gift, 10); assert.equal(result.totals.own_use, 2); assert.equal(result.totals.damaged, 3);
  assert.equal(result.totals.sold, 0); assert.equal(result.totals.revenue_cents, 0);
});

test('undelivered invoice changes revenue/open amount; stock changes on delivery date', () => {
  const state = fixture(); state.sales.push(sale({ delivered: false, delivered_on: null }));
  assert.equal(summarize(state).totals.stock, 1000);
  assert.equal(summarize(state).totals.sold, 0);
  assert.equal(summarize(state).totals.revenue_cents, 100000);
  state.sales[0].delivered = true; state.sales[0].delivered_on = '2026-03-01';
  assert.equal(summarize(state, { to: '2026-02-28' }).totals.stock, 1000);
  const march = summarize(state, { from: '2026-03-01', to: '2026-03-31' });
  assert.equal(march.totals.stock, 900); assert.equal(march.totals.sold, 100); assert.equal(march.totals.revenue_cents, 0);
});

test('period flows exclude old invoices while balances and stock remain as-of the end date', () => {
  const state = fixture(); state.sales.push(sale()); state.expenses.push(expense());
  state.payments.push({ sale_id: 'sale', account_id: 'business', amount_cents: 40000, paid_on: '2026-03-10' }, { sale_id: 'sale', account_id: 'business', amount_cents: 60000, paid_on: '2026-04-10' });
  state.expense_payments.push({ expense_id: 'expense', account_id: 'leon', amount_cents: 200000, paid_on: '2026-03-11' });
  const march = summarize(state, { from: '2026-03-01', to: '2026-03-31' });
  assert.equal(march.totals.produced, 1000); assert.equal(march.totals.stock, 900);
  assert.equal(march.totals.revenue_cents, 0); assert.equal(march.totals.expenses_cents, 0);
  assert.equal(march.totals.received_cents, 40000); assert.equal(march.totals.paid_expenses_cents, 200000);
  assert.equal(march.totals.open_receivables_cents, 60000); assert.equal(march.totals.open_payables_cents, 200000);
  assert.equal(march.totals.estimated_result_cents, 0);
});

test('game filter restricts business figures and leaves person settlement balances global', () => {
  const state = fixture(); state.sales.push(sale());
  state.batches.push({ id: 'sum-batch', game_id: 'sum', quantity: 500, location_id: 'home', produced_on: '2026-01-01', costs_complete: false });
  state.sales.push(sale({ id: 'sum-sale', game_id: 'sum', batch_id: 'sum-batch', location_id: 'home', quantity: 20, total_cents: 20000 }));
  state.expenses.push(expense(), expense({ id: 'sum-expense', game_id: 'sum', batch_id: 'sum-batch', amount_cents: 100000 }), expense({ id: 'general', game_id: null, batch_id: null, category_id: 'software', amount_cents: 5000 }));
  state.payments.push({ sale_id: 'sale', account_id: 'leon', amount_cents: 10000, paid_on: '2026-02-02' }, { sale_id: 'sum-sale', account_id: 'leon', amount_cents: 20000, paid_on: '2026-02-02' });
  state.expense_payments.push({ expense_id: 'sum-expense', account_id: 'leon', amount_cents: 100000, paid_on: '2026-02-02' });
  const result = summarize(state, { game_id: 'speed' });
  assert.equal(result.totals.produced, 1000); assert.equal(result.totals.stock, 900);
  assert.equal(result.totals.revenue_cents, 100000); assert.equal(result.totals.received_cents, 10000);
  assert.equal(result.totals.expenses_cents, 400000); assert.equal(result.totals.open_payables_cents, 400000);
  assert.equal(result.totals.provisional_costs, false);
  assert.equal(balance(result, 'leon').balance_cents, 70000);
});

test('voided entries and records after the cutoff do not contribute', () => {
  const state = fixture();
  state.sales.push(sale({ voided_at: '2026-02-02T00:00:00Z' }), sale({ id: 'future', sold_on: '2026-04-01', delivered_on: '2026-04-01' }));
  state.expenses.push(expense({ voided_at: '2026-02-02T00:00:00Z' }));
  state.movements.push({ game_id: 'speed', batch_id: 'batch', from_location_id: 'depot', kind: 'gift', quantity: 10, moved_on: '2026-02-01', voided_at: '2026-02-02T00:00:00Z' });
  state.payments.push({ sale_id: 'sale', account_id: 'leon', amount_cents: 10000, paid_on: '2026-02-01', voided_at: '2026-02-02T00:00:00Z' });
  const result = summarize(state, { to: '2026-03-31' });
  assert.equal(result.totals.stock, 1000); assert.equal(result.totals.revenue_cents, 0);
  assert.equal(result.totals.expenses_cents, 0); assert.equal(result.totals.received_cents, 0);
  assert.equal(result.totals.gift, 0); assert.equal(balance(result, 'leon').balance_cents, 0);
});

test('summary is pure and rounds fractional allocated costs only at total level', () => {
  const state = fixture(); state.batches[0].quantity = 3;
  state.expenses.push(expense({ amount_cents: 100 })); state.sales.push(sale({ quantity: 1, total_cents: 1000 }));
  const before = structuredClone(state); const result = summarize(state);
  assert.deepEqual(state, before);
  assert.equal(result.totals.inventory_cost_cents, 67);
  assert.equal(result.totals.estimated_result_cents, 967);
});

test('person balances honor cutoff but ignore period start and exclude voided settlements', () => {
  const state = fixture(); state.expenses.push(expense()); state.sales.push(sale());
  state.expense_payments.push({ expense_id: 'expense', account_id: 'leon', amount_cents: 400000, paid_on: '2026-01-02' });
  state.payments.push({ sale_id: 'sale', account_id: 'leon', amount_cents: 10000, paid_on: '2026-02-02' });
  state.transfers.push(
    { from_account_id: 'business', to_account_id: 'leon', kind: 'settlement', amount_cents: 100000, transferred_on: '2026-03-03' },
    { from_account_id: 'business', to_account_id: 'leon', kind: 'settlement', amount_cents: 200000, transferred_on: '2026-04-03' },
    { from_account_id: 'business', to_account_id: 'leon', kind: 'settlement', amount_cents: 50000, transferred_on: '2026-03-04', voided_at: '2026-03-05T00:00:00Z' }
  );
  const march = summarize(state, { from: '2026-03-01', to: '2026-03-31' });
  assert.equal(balance(march, 'leon').balance_cents, 290000);
  assert.equal(balance(march, 'leon').settlement_in_cents, 100000);
  assert.equal(march.totals.received_cents, 0);
  assert.equal(march.totals.paid_expenses_cents, 0);
});
