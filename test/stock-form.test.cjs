const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Nur die reine Formularberechnung laden; kein Browser, SDK oder Netzwerk.
const appSource = fs.readFileSync(path.join(__dirname, '../intern/app.js'), 'utf8');
const start = appSource.indexOf('function freeStock(');
const end = appSource.indexOf('function balanceTag(', start);
assert.ok(start >= 0 && end > start, 'Die reine freeStock-Funktion muss vorhanden sein.');
const script = new vm.Script(`
  const active = rows => (rows || []).filter(row => !row.voided_at);
  ${appSource.slice(start, end)}
  freeStock;
`, { filename: 'intern/app.js:freeStock' });
function freeStockFor(state, filters = {}) { return script.runInNewContext({ state, filters }); }
function fixture() {
  return {
    batches: [{ id: 'batch', game_id: 'speed', location_id: 'depot', quantity: 1000, produced_on: '2026-01-01' }],
    sales: [], movements: [], summary: { stock: [] }
  };
}

test('free stock subtracts delivered sales and undelivered reservations once each', () => {
  const state = fixture();
  state.sales.push(
    { batch_id: 'batch', location_id: 'depot', quantity: 100, delivered: true },
    { batch_id: 'batch', location_id: 'depot', quantity: 75, delivered: false },
    { batch_id: 'another-batch', location_id: 'depot', quantity: 500, delivered: true },
    { batch_id: 'batch', location_id: 'another-location', quantity: 50, delivered: false }
  );
  assert.equal(freeStockFor(state)('batch', 'depot'), 825);
  // Die Übergabe einer bereits reservierten Menge schafft keine zweite Abgabe.
  state.sales[1].delivered = true;
  assert.equal(freeStockFor(state)('batch', 'depot'), 825);
});

test('warehouse transfers, gifts, own use and damage respect locations and ignore voided records', () => {
  const state = fixture();
  state.movements.push(
    { batch_id: 'batch', from_location_id: 'depot', to_location_id: 'home', kind: 'transfer', quantity: 1000 },
    { batch_id: 'batch', from_location_id: 'home', kind: 'gift', quantity: 10 },
    { batch_id: 'batch', from_location_id: 'home', kind: 'own_use', quantity: 3 },
    { batch_id: 'batch', from_location_id: 'home', kind: 'damage', quantity: 2 },
    { batch_id: 'batch', from_location_id: 'home', to_location_id: 'depot', kind: 'transfer', quantity: 100, voided_at: '2026-02-01' },
    { batch_id: 'batch', from_location_id: 'home', kind: 'gift', quantity: 20, voided_at: '2026-02-01' },
    { batch_id: 'other-batch', from_location_id: 'home', kind: 'gift', quantity: 200 }
  );
  state.sales.push({ batch_id: 'batch', location_id: 'home', quantity: 60, delivered: false, voided_at: '2026-02-01' });
  state.batches.push({ id: 'voided-batch', location_id: 'home', quantity: 500, voided_at: '2026-02-01' });
  const before = structuredClone(state);
  const freeStock = freeStockFor(state);
  assert.equal(freeStock('batch', 'depot'), 0);
  assert.equal(freeStock('batch', 'home'), 985);
  assert.equal(freeStock('voided-batch', 'home'), 0);
  assert.equal(freeStock('missing-batch', 'home'), 0);
  assert.deepEqual(state, before);
});

test('form availability uses current raw records even with another game and an old date range selected', () => {
  const state = fixture();
  state.summary.stock = [{ batch_id: 'batch', location_id: 'depot', quantity: 9999 }];
  state.sales.push({ batch_id: 'batch', location_id: 'depot', quantity: 150, sold_on: '2026-12-01', delivered: false });
  state.movements.push({ batch_id: 'batch', from_location_id: 'depot', kind: 'gift', quantity: 20, moved_on: '2026-12-02' });
  const filters = { game_id: 'sum', from: '2020-01-01', to: '2020-12-31', search: 'nothing matches' };
  assert.equal(freeStockFor(state, filters)('batch', 'depot'), 830);
  // Eine neu geladene, anders gefilterte Übersicht darf die Formularzahl nicht ändern.
  state.summary.stock = [];
  assert.equal(freeStockFor(state, filters)('batch', 'depot'), 830);
});
