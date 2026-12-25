// Jahresunterlagen aus vorhandenen Buchungen; keine Berechnung der persönlichen Steuer.
const {summarize}=require('./summary.cjs');
function taxReport(s,year,now=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Zurich'}).format(new Date())) {
  if(!Number.isInteger(year)||year<2000||year>Number(now.slice(0,4)))throw new Error('Ungültiges Berichtsjahr.');
  const from=`${year}-01-01`,yearEnd=`${year}-12-31`,to=now<yearEnd?now:yearEnd;
  const alive=rows=>rows.filter(r=>!r.voided_at),period=d=>d>=from&&d<=to;
  const name=(table,id)=>s[table].find(r=>r.id===id)?.name||'';
  const categoryNames=e=>(e.category_ids?.length?e.category_ids:[e.category_id]).map(id=>name('categories',id)).join(', ');
  const summary=summarize(s,{from,to}),opening=summarize(s,{to:`${year-1}-12-31`});
  const sales=alive(s.sales),expenses=alive(s.expenses);
  const receipts=alive(s.payments).filter(p=>period(p.paid_on)&&sales.some(x=>x.id===p.sale_id)).map(p=>({...p,contact:name('contacts',sales.find(x=>x.id===p.sale_id).contact_id),account:name('accounts',p.account_id)}));
  const paid=alive(s.expense_payments).filter(p=>period(p.paid_on)&&expenses.some(x=>x.id===p.expense_id)).map(p=>({...p,description:expenses.find(x=>x.id===p.expense_id).description,account:name('accounts',p.account_id)}));
  const income=sales.filter(x=>period(x.sold_on)).map(x=>({...x,game:name('games',x.game_id),contact:name('contacts',x.contact_id),open_cents:summary.sale_balances.find(b=>b.sale_id===x.id)?.open_cents||0}));
  const costs=expenses.filter(x=>period(x.incurred_on)).map(x=>({...x,game:name('games',x.game_id),categories:categoryNames(x),paid_cents:summary.expense_balances.find(b=>b.expense_id===x.id)?.paid_cents||0}));
  const relevantSales=new Set([...income.map(x=>x.id),...receipts.map(x=>x.sale_id)]);
  const relevantExpenses=new Set([...costs.map(x=>x.id),...paid.map(x=>x.expense_id)]);
  const batches=alive(s.batches).filter(b=>b.produced_on<=to);
  const capital=new Set(s.categories.filter(c=>c.capitalized).map(c=>c.id));
  const unitCost=id=>{const b=batches.find(b=>b.id===id);return b?expenses.filter(e=>e.batch_id===id&&capital.has(e.category_id)&&e.incurred_on<=to).reduce((n,e)=>n+e.amount_cents,0)/b.quantity:0;};
  const stock=summary.stock.filter(x=>x.quantity!==0).map(x=>({...x,game:name('games',x.game_id),batch:name('batches',x.batch_id),location:name('locations',x.location_id),estimated_value_cents:Math.round(x.quantity*unitCost(x.batch_id))}));
  if(stock.length)stock[stock.length-1].estimated_value_cents+=summary.totals.inventory_cost_cents-stock.reduce((n,r)=>n+r.estimated_value_cents,0);
  const documents=s.documents.filter(d=>d.entity_kind==='sale'?relevantSales.has(d.entity_id):d.entity_kind==='expense'?relevantExpenses.has(d.entity_id):d.entity_kind==='batch'&&batches.some(b=>b.id===d.entity_id)).map(({id,name,mime,size,entity_kind,entity_id})=>({id,name,mime,size,entity_kind,entity_id}));
  const missing=expenses.filter(e=>relevantExpenses.has(e.id)&&!s.documents.some(d=>d.entity_kind==='expense'&&d.entity_id===e.id));
  const missingRetailerInvoices=sales.filter(x=>relevantSales.has(x.id)&&s.contacts.find(c=>c.id===x.contact_id)?.type==='retailer'&&!s.documents.some(d=>d.entity_kind==='sale'&&d.entity_id===x.id)).map(x=>({id:x.id,contact:name('contacts',x.contact_id),amount_cents:x.total_cents}));
  const moneyMovements=alive(s.transfers).filter(t=>period(t.transferred_on)).map(t=>({...t,from:name('accounts',t.from_account_id),to:name('accounts',t.to_account_id)}));
  const cash=[...receipts.map(p=>({date:p.paid_on,type:'Kundenzahlung',description:p.contact,account:p.account,amount_cents:p.amount_cents})),...paid.map(p=>({date:p.paid_on,type:'Ausgabe bezahlt',description:p.description,account:p.account,amount_cents:-p.amount_cents}))].sort((a,b)=>a.date.localeCompare(b.date));
  const openCustomers=summary.sale_balances.filter(b=>b.open_cents>0).map(b=>({...b,contact:name('contacts',sales.find(s=>s.id===b.sale_id).contact_id)}));
  const openBills=summary.expense_balances.filter(b=>b.open_cents>0).map(b=>({...b,description:expenses.find(e=>e.id===b.expense_id).description}));
  const distributions=alive(s.movements).filter(m=>period(m.moved_on)&&m.kind!=='transfer').map(m=>({...m,game:name('games',m.game_id),contact:name('contacts',m.contact_id)}));
  const result=summary.totals.revenue_cents-summary.totals.expenses_cents+summary.totals.inventory_cost_cents-opening.totals.inventory_cost_cents;
  const leon=Math.round(result/2);
  return {year,from,to,year_complete:to===yearEnd,prepared_at:new Date().toISOString(),profile:{description:'Zwei Personen ohne GmbH; persönliche Steuerunterlagen vorbereiten',vat_registered:false,agreed_profit_share_percent:{Leon:50,Florens:50}},totals:summary.totals,estimated_annual_result_cents:result,opening_inventory_cents:opening.totals.inventory_cost_cents,opening_stock:opening.totals.stock,profit_shares:[{name:'Leon',percent:50,estimated_result_cents:leon},{name:'Florens',percent:50,estimated_result_cents:result-leon}],income,costs,receipts,paid,cash,stock,open_customers:openCustomers,open_bills:openBills,person_balances:summary.account_balances.filter(b=>s.accounts.find(a=>a.id===b.account_id)?.type!=='business').map(b=>({...b,name:name('accounts',b.account_id)})),money_movements:moneyMovements,distributions,documents,retailer_sales_without_documents:missingRetailerInvoices,expenses_without_documents:missing.map(e=>({id:e.id,description:e.description,amount_cents:e.amount_cents})),notes:['Interne Vorbereitung, keine abgeschlossene Steuererklärung und kein definitiver steuerbarer Gewinn.','Rechnerisches Ergebnis mit erfassten Stückkosten; Lagerbewertung, Eigenbedarf und steuerliche Abgrenzungen prüfen.','Zahlungen und Rechnungsbeträge sind getrennte Auswertungen und werden nicht zusammengezählt.','Private Vorleistungen, Einlagen, Entnahmen und Rückzahlungen sind keine zusätzlichen Verkaufserlöse oder Betriebsausgaben.','Bank-/Kassenbestand mit Kontoauszügen und Bargeldbestand abstimmen; das System kennt keinen bestätigten Bankanfangssaldo.','Vereinbarte Gewinnaufteilung 50/50 ist eine rechnerische Vorbereitung; persönliche Deklaration und Rechtsform separat prüfen.']};
}
module.exports={taxReport};
