const test=require('node:test'),assert=require('node:assert/strict');
const {taxReport}=require('../server/tax-report.cjs');
function data(){return {games:[{id:'g',name:'Speed Up'}],accounts:[{id:'leon',name:'Leon',type:'person'},{id:'bank',name:'Geschäftskonto',type:'business'}],locations:[{id:'home',name:'Zuhause Leon'}],contacts:[{id:'c',name:'Kunde'}],categories:[{id:'prod',name:'Produktion',capitalized:true},{id:'ship',name:'Shipping',capitalized:true},{id:'other',name:'Software',capitalized:false}],batches:[{id:'b',game_id:'g',quantity:100,location_id:'home',produced_on:'2025-01-01',costs_complete:true,name:'Auflage'}],sales:[],expenses:[],payments:[],expense_payments:[],movements:[],transfers:[],documents:[]};}
test('Jahresbericht trennt alte Rechnungen von Zahlungseingängen und bezahlten Ausgaben im neuen Jahr',()=>{
 const s=data();s.sales.push({id:'sale',game_id:'g',batch_id:'b',location_id:'home',contact_id:'c',quantity:10,total_cents:10000,sold_on:'2025-12-20',delivered:true});
 s.payments.push({id:'p',sale_id:'sale',account_id:'bank',paid_on:'2026-01-05',amount_cents:6000});
 s.expenses.push({id:'e',game_id:'g',batch_id:'b',category_id:'prod',category_ids:['prod','ship'],amount_cents:20000,incurred_on:'2025-01-01',description:'Produktion und Shipping'});
 s.expense_payments.push({id:'ep',expense_id:'e',account_id:'leon',amount_cents:20000,paid_on:'2026-01-02'});
 s.documents.push({id:'d',name:'alte Rechnung.pdf',mime:'application/pdf',size:100,entity_kind:'expense',entity_id:'e',path:'private/secret'});
 const r=taxReport(s,2026,'2026-12-31');
 assert.equal(r.income.length,0);assert.equal(r.costs.length,0);assert.equal(r.receipts.length,1);assert.equal(r.paid.length,1);
 assert.equal(r.totals.received_cents,6000);assert.equal(r.totals.paid_expenses_cents,20000);assert.equal(r.totals.cash_surplus_cents,-14000);
 assert.equal(r.open_customers[0].open_cents,4000);assert.equal(r.documents.length,1);assert.equal('path' in r.documents[0],false);
 assert.equal(r.opening_inventory_cents,18000);assert.equal(r.estimated_annual_result_cents,0);
});
test('Mehrfachkategorien werden einmal gezählt, Ergebnis berücksichtigt Lagerveränderung und 50/50 bleibt centgenau',()=>{
 const s=data();s.batches[0].produced_on='2026-01-01';
 s.expenses.push({id:'e',game_id:'g',batch_id:'b',category_id:'prod',category_ids:['prod','ship'],amount_cents:10001,incurred_on:'2026-01-01',description:'Kombi'});
 s.sales.push({id:'sale',game_id:'g',batch_id:'b',location_id:'home',contact_id:'c',quantity:1,total_cents:1990,sold_on:'2026-02-01',delivered:true});
 const r=taxReport(s,2026,'2026-12-31');assert.equal(r.totals.expenses_cents,10001);assert.equal(r.costs.length,1);
 assert.equal(r.estimated_annual_result_cents,1890);assert.equal(r.profit_shares.reduce((n,p)=>n+p.estimated_result_cents,0),1890);
 assert.equal(r.expenses_without_documents.length,1);assert.equal(r.stock.reduce((n,r)=>n+r.estimated_value_cents,0),r.totals.inventory_cost_cents);
});
test('Vorläufiger Bericht ignoriert spätere und stornierte Einträge; Einlagen und Rückzahlungen sind keine Einnahmen',()=>{
 const s=data();s.expenses.push({id:'a',category_id:'other',amount_cents:101,incurred_on:'2026-01-01',description:'Software'},{id:'z',category_id:'other',amount_cents:999,incurred_on:'2026-12-31',description:'Später'},{id:'v',category_id:'other',amount_cents:999,incurred_on:'2026-01-01',description:'Storno',voided_at:'x'});
 s.transfers.push({id:'t',from_account_id:'leon',to_account_id:'bank',amount_cents:50000,transferred_on:'2026-01-01',kind:'deposit'});
 const r=taxReport(s,2026,'2026-06-30');assert.equal(r.costs.length,1);assert.equal(r.year_complete,false);assert.equal(r.estimated_annual_result_cents,-101);assert.equal(r.profit_shares.reduce((n,p)=>n+p.estimated_result_cents,0),-101);assert.equal(r.totals.revenue_cents,0);assert.equal(r.money_movements.length,1);
 assert.throws(()=>taxReport(s,2027,'2026-01-01'));
});
