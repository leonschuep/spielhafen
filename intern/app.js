/* Spielhafen Intern – Oberfläche ohne Framework.
   Alle Buchungen werden vom geschützten Server geprüft und gemeinsam gespeichert. */
import { requireSession, signOut, renderAuth, renderAdditionalAuthenticator } from './auth.js';

import { saveEntryWithReceipt } from './save-entry.js';
import { renderTaxSection } from './tax-view.js';

const $ = selector => document.querySelector(selector);
const lists = ['games','batches','locations','contacts','accounts','categories','sales','movements','payments','expenses','expense_payments','transfers','documents','audit'];
let state = null;
let currentView = 'overview';
let requestNumber = 0;
let busy = false;
let toastTimer;
let previewUrl=null,previewGeneration=0,previewCleanup=null;
const filters = { game_id: '', from: '', to: '', search: '' };
const money = cents => new Intl.NumberFormat('de-CH', { style: 'currency', currency: 'CHF' }).format(Number(cents || 0) / 100);
const count = value => new Intl.NumberFormat('de-CH').format(Number(value || 0));
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
const dateText = value => value ? new Intl.DateTimeFormat('de-CH').format(new Date(String(value).slice(0,10) + 'T12:00:00')) : '—';
const amountInput = cents => cents === null || cents === undefined ? '' : (Number(cents) / 100).toFixed(2);
const nameOf = (collection, id) => state?.[collection]?.find(item => item.id === id)?.name || (id ? 'Nicht mehr verfügbar' : '—');
const categoryNames = expense => (expense.category_ids?.length?expense.category_ids:[expense.category_id]).map(id=>nameOf('categories',id)).join(', ');
const active = rows => (rows || []).filter(row => !row.voided_at);
const saleBalance = id => state?.summary?.sale_balances?.find(row => row.sale_id === id);
const expenseBalance = id => state?.summary?.expense_balances?.find(row => row.expense_id === id);
const movementNames = { gift:'Geschenk', own_use:'Eigenbedarf', damage:'Beschädigt / verloren', transfer:'Lagerwechsel', sale:'Verkauf', return:'Rücknahme' };
const accountTypes = { business:'Geschäftskonto', person:'Privatperson', third_party:'Weitere Person' };
const contactTypes = { retailer:'Laden / Händler', person:'Privatperson', other:'Sonstiger Kontakt' };
const transferNames = { settlement:'Verrechnung / Rückerstattung', deposit:'Einlage', withdrawal:'Entnahme' };

// Dynamische Texte werden ausschliesslich als Textknoten eingefügt.
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key,value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'checked' || key === 'disabled' || key === 'hidden' || key === 'required') node[key] = Boolean(value);
    else if (key === 'value') node.value = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child !== undefined && child !== null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}
function button(text, fn, style = 'button') { return el('button', { type:'button', class:style, onclick:fn }, text); }
function tag(text, tone = '') { return el('span', { class:`badge ${tone}` }, text); }
function notice(text, tone = '') { return el('p', { class:`notice ${tone}` }, text); }
function toast(text) { clearTimeout(toastTimer); $('#toast').textContent=text; $('#toast').hidden=false; toastTimer=setTimeout(()=>$('#toast').hidden=true,4500); }
function status(message = '', error = false) { $('#app-status').textContent=message; $('#app-status').classList.toggle('error',error); }
function panel(title, intro, children = []) { return el('section',{class:'panel'},[el('h2',{},title),intro ? el('p',{class:'panel-intro'},intro) : null,...children]); }
function empty(title, text, action) { return el('div',{class:'empty-state'},[el('h3',{},title),el('p',{},text),action]); }
function actions(children) { return el('div',{class:'view-actions'},children); }
function rowActions(children) { return el('div',{class:'row-actions'},children); }
function metric(label, value, featured = false, negative = false) { return el('article',{class:`metric${featured?' featured':''}`},[el('p',{class:'metric-label'},label),el('p',{class:`metric-value${negative?' negative':''}`},value)]); }

function table(columns, rows, none = 'Noch keine Einträge vorhanden.') {
  if (!rows.length) return empty('Hier ist noch Platz.',none);
  const head=el('thead',{},el('tr',{},columns.map(c=>el('th',{scope:'col',class:c.numeric?'numeric':''},c.label))));
  const body=el('tbody',{},rows.map(row=>el('tr',{},columns.map(c=>el('td',{class:c.numeric?'numeric':''},c.cell ? c.cell(row) : row[c.key] ?? '—')))));
  return el('div',{class:'table-wrap'},el('table',{},[head,body]));
}
function searchable(row, extras = []) { return !filters.search || [JSON.stringify(row),...extras].join(' ').toLocaleLowerCase('de-CH').includes(filters.search.toLocaleLowerCase('de-CH')); }
function inPeriod(value) { const d=String(value||'').slice(0,10); return (!filters.from||d>=filters.from)&&(!filters.to||d<=filters.to); }
function forGame(row) { return !filters.game_id || row.game_id === filters.game_id; }
function saleRows() { return active(state.sales).filter(row=>forGame(row)&&inPeriod(row.sold_on)&&searchable(row,[nameOf('contacts',row.contact_id),nameOf('games',row.game_id)])); }
function expenseRows() { return active(state.expenses).filter(row=>forGame(row)&&inPeriod(row.incurred_on)&&searchable(row,[categoryNames(row),nameOf('contacts',row.contact_id),nameOf('games',row.game_id)])); }
function movementRows() { return active(state.movements).filter(row=>forGame(row)&&inPeriod(row.moved_on)&&searchable(row,[nameOf('contacts',row.contact_id),nameOf('games',row.game_id),movementNames[row.kind]])); }
// Formularvorschläge verwenden den heutigen Gesamtbestand, unabhängig vom Listenfilter.
function freeStock(batchId,locationId) {
  const batch=active(state.batches).find(b=>b.id===batchId);
  if(!batch)return 0;
  let quantity=batch.location_id===locationId?Number(batch.quantity):0;
  for(const sale of active(state.sales).filter(s=>s.batch_id===batchId&&s.location_id===locationId))quantity-=Number(sale.quantity);
  for(const movement of active(state.movements).filter(m=>m.batch_id===batchId)) {
    if(movement.from_location_id===locationId)quantity-=Number(movement.quantity);
    if(movement.kind==='transfer'&&movement.to_location_id===locationId)quantity+=Number(movement.quantity);
  }
  return quantity;
}
function balanceTag(open, paid = 0) { return Number(open)<0 ? tag('Guthaben','amber') : Number(open)===0 ? tag('Bezahlt','green') : Number(paid)>0 ? tag('Teilbezahlt','amber') : tag('Offen','red'); }
function paymentRows(collection, parentId, key) { return active(state[collection]).filter(row=>row[key]===parentId); }
function displayEntity(kind,id) {
  if (kind === 'expense') return state.expenses.find(r=>r.id===id)?.description || 'Ausgabe';
  if (kind === 'sale') { const s=state.sales.find(r=>r.id===id); return s ? `${nameOf('contacts',s.contact_id)} · ${s.invoice_number||dateText(s.sold_on)}` : 'Verkauf'; }
  if (kind === 'batch') return nameOf('batches',id);
  return kind || 'Allgemein';
}

async function api(body, query = {}) {
  const session = await requireSession();
  const params = new URLSearchParams(query);
  const response = await fetch(`/api/intern${params.size?'?'+params:''}`, {
    method:body?'POST':'GET', cache:'no-store',
    headers:{Authorization:`Bearer ${session.access_token}`,...(body?{'Content-Type':'application/json'}:{})},
    ...(body?{body:JSON.stringify(body)}:{})
  });
  if (!response.ok) {
    let message='Das hat leider nicht geklappt. Bitte versuche es erneut.';
    try { const data=await response.json(); message=data.message||data.error||message; } catch {}
    if (response.status===401) window.dispatchEvent(new CustomEvent('intern:auth-required'));
    const error=new Error(message);error.status=response.status;throw error;
  }
  return response.json();
}
function normalized(data) {
  const result=data.state||data;
  for (const list of lists) if (!Array.isArray(result[list])) result[list]=[];
  result.summary ||= {};
  return result;
}
async function loadState() {
  const number=++requestNumber;
  status('Daten werden geladen …');

  try {
    const data=await api(null,{action:'state',...(filters.game_id?{game_id:filters.game_id}:{}),...(filters.from?{from:filters.from}:{}),...(filters.to?{to:filters.to}:{})});
    if (number!==requestNumber) return;
    state=normalized(data);syncGameFilter();renderView();status();
  } catch(error) { if(number===requestNumber)status(error.message,true); }

}
async function mutate(body) {
  if(busy)throw new Error('Ein Eintrag wird gerade gespeichert. Bitte kurz warten.');
  busy=true;
  try {
    await api({...body,request_id:body.request_id||crypto.randomUUID()});
    await loadState();
  } finally { busy=false; }
}
function syncGameFilter() {
  const select=$('#game-filter');select.replaceChildren(el('option',{value:''},'Alle Spiele'),...state.games.filter(g=>g.active!==false).map(g=>el('option',{value:g.id},g.name)));
  select.value=filters.game_id;
}

const views = [
  ['overview','overview','Übersicht'],
  ['games','cards','Spiele & Produktion'],
  ['sales','box','Verkäufe & Abgaben'],
  ['expenses','money','Ausgaben'],
  ['contacts','people','Kontakte'],
  ['accounts','exchange','Konten & Verrechnung'],
  ['documents','document','Belege'],
  ['tax','tax','Steuererklärung'],
  ['settings','settings','Verwaltung']
];
// Eigene SVG-Linienicons: auf Handy und Computer immer gleich dargestellt.
function navIcon(name) {
  const paths={
    check:['m5 12 4 4L19 6'],
    close:['m6 6 12 12M6 18 18 6'],
    alert:['M12 4v10M12 19h.01'],
    overview:['M4 3h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z','M15 3h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z','M4 14h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Z','M15 14h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Z'],
    cards:['M8 5 5 4a2 2 0 0 0-2 2L1.8 17a2 2 0 0 0 1.7 2.2l3 .4','M10 3h10a2 2 0 0 1 2 2v15a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z','m15 9 3 3-3 3-3-3Z'],
    box:['M3 8h18v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z','m3 8 3-5h12l3 5M12 3v18M3 13h18'],
    money:['M12 5c0 1.7-2.2 3-5 3S2 6.7 2 5s2.2-3 5-3 5 1.3 5 3Z','M2 5v5c0 1.7 2.2 3 5 3 1.1 0 2.1-.2 3-.5M2 10v5c0 1.7 2.2 3 5 3h2','M22 16a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z','M16 13v6M14 14h4'],
    tax:['M5 2h14a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z','M7 6h10v4H7Z','M7 14h.01M12 14h.01M17 14h.01M7 18h.01M12 18h.01M17 18h.01'],
    receive:['M12 2v12m-4-4 4 4 4-4','M3 13v7a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-7','M3 16h5l2 3h4l2-3h5'],
    people:['M14 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z','M2 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2','M18 4a3.5 3.5 0 0 1 0 7M21 21v-2a6 6 0 0 0-3-5'],
    exchange:['M3 7h18l-4-4','M21 17H3l4 4','M21 7l-4 4M3 17l4-4'],
    document:['M14 2H5a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9Z','M14 2v7h7M7 13h10M7 17h7'],
    settings:['M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1Z','M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z']
  };
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg');
  for(const [key,value] of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'2','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',focusable:'false'}))svg.setAttribute(key,value);
  for(const d of paths[name]||paths.document){const path=document.createElementNS(ns,'path');path.setAttribute('d',d);svg.append(path);}
  return svg;
}

function selectView(view) {currentView=view;closeMenu();renderView();}
function renderView() {
  if(!state)return;
  const view=views.find(v=>v[0]===currentView)||views[0];
  $('#view-title').textContent=view[2];
  $('#filters').hidden=currentView==='tax';
  document.title=`${view[2]} | Spielhafen Intern`;
  document.querySelectorAll('.nav-item').forEach(b=>b.setAttribute('aria-current',b.dataset.view===currentView?'page':'false'));
  const output={overview:renderOverview,games:renderGames,sales:renderSales,expenses:renderExpenses,contacts:renderContacts,accounts:renderAccounts,documents:renderDocuments,tax:()=>el('div',{id:'tax-section'}),settings:renderSettings}[currentView]();
  $('#view-content').replaceChildren(...(Array.isArray(output)?output:[output]));
  if(currentView==='tax')void renderTaxSection($('#tax-section'),{el,button,panel,table,money,count,dateText,api,downloadBlob,previewDocument,fetchDocument,showExpense,showSale,state});
  if(currentView==='settings')void renderAdditionalAuthenticator($('#authenticator-settings'));
}
function actionButton(label,iconName,onClick) {
  const control=button('',onClick,'button action-tile');
  control.append(navIcon(iconName),el('span',{},label));
  return control;
}
function renderOverview() {
  const t=state.summary.totals||{};
  const rows=state.summary.sale_balances||[];
  const openSales=rows.filter(r=>r.open_cents>0).map(b=>({sale:state.sales.find(s=>s.id===b.sale_id),...b})).filter(r=>r.sale&&!r.sale.voided_at).filter(r=>searchable(r,[nameOf('contacts',r.sale.contact_id)]));
  return [
    el('div',{class:'action-tiles'},[
      actionButton('Kosten erfassen','money',()=>showEntry('expense')),
      actionButton('Verkauf / Geschenk','box',()=>showEntry('sale')),
      actionButton('Zahlung erhalten','receive',()=>showEntry('payment'))
    ]),
    el('div',{class:'metric-grid'},[
      metric('Verkaufsumsatz',money(t.revenue_cents),true),
      metric('Kalkuliertes Ergebnis',money(t.estimated_result_cents),false,t.estimated_result_cents<0),
      metric('Zahlungsüberschuss',money(t.cash_surplus_cents),false,t.cash_surplus_cents<0),
      metric('Von Kunden erhalten',money(t.received_cents)),
      metric('Bei Kunden noch offen',money(t.open_receivables_cents)),
      metric('Erfasste Kosten',money(t.expenses_cents))
    ]),
    el('div',{class:'stat-strip'},[
      metric('Produziert',count(t.produced)),metric('Eigener Bestand',count(t.stock)),metric('Verkauft & übergeben',count(t.sold)),metric('Verschenkt',count(t.gift)),metric('Eigenbedarf',count(t.own_use))
    ].map(node=>{node.className='';return node;})),
    el('div',{class:'dashboard-columns'},[
      panel('Offene Kundenbeträge','Mehrere Zahlungen können zu derselben Rechnung gehören.',[
        table([{label:'Kontakt',cell:r=>nameOf('contacts',r.sale.contact_id)},{label:'Offen',numeric:true,cell:r=>money(r.open_cents)},{label:'',cell:r=>button('Ansehen',()=>showSale(r.sale.id),'text-button')}],openSales.slice(0,6),'Aktuell sind keine Kundenbeträge offen.')
      ]),
      panel('Bestand nach Lagerort','',[
        stockTable((state.summary.stock||[]).filter(r=>r.quantity!==0&&searchable(r,[nameOf('games',r.game_id),nameOf('locations',r.location_id)])))
      ])
    ])
  ].filter(Boolean);
}
function stockTable(rows) {
  return table([{label:'Spiel',cell:r=>nameOf('games',r.game_id)},{label:'Ort',cell:r=>nameOf('locations',r.location_id)},{label:'Charge',cell:r=>nameOf('batches',r.batch_id)},{label:'Stück',numeric:true,cell:r=>count(r.quantity)}],rows,'Noch kein Bestand erfasst. Eine Produktionscharge legt den ersten Bestand an.');
}
function renderGames() {
  const games=state.games.filter(g=>searchable(g)&&(!filters.game_id||g.id===filters.game_id));
  const batches=active(state.batches).filter(b=>forGame(b)&&searchable(b,[nameOf('games',b.game_id),nameOf('locations',b.location_id)]));
  return [actions([button('+ Spiel anlegen',()=>showEntry('game')),button('+ Produktionscharge',()=>showEntry('batch'),'button secondary')]),
    panel('Unsere Spiele','',[
      table([{label:'Spiel',key:'name'},{label:'Richtverkaufspreis',numeric:true,cell:g=>money(g.retail_price_cents)},{label:'Status',cell:g=>tag(g.active===false?'Inaktiv':'Aktiv',g.active===false?'':'green')},{label:'',cell:g=>button('Bearbeiten',()=>showEntry('game',g,g.id),'text-button')}],games)
    ]),
    panel('Produktionschargen','',[
      table([{label:'Charge',cell:b=>el('span',{},[b.name,el('small',{class:'cell-note'},nameOf('games',b.game_id))])},{label:'Produziert',numeric:true,cell:b=>count(b.quantity)},{label:'Datum',cell:b=>dateText(b.produced_on)},{label:'Kosten',cell:b=>tag(b.costs_complete?'Vollständig':'Vorläufig',b.costs_complete?'green':'amber')},{label:'',cell:b=>rowActions([button('Details',()=>showBatch(b.id),'text-button'),button('Bearbeiten',()=>showEntry('batch',b,b.id),'text-button')])}],batches)
    ]),
    panel('Lagerbestand','',[actions([button('Lagerort wechseln',()=>showEntry('movement',{kind:'transfer'}),'button secondary small')]),stockTable((state.summary.stock||[]).filter(r=>r.quantity!==0))])
  ];
}
function renderSales() {
  const rows=saleRows().sort((a,b)=>String(b.sold_on).localeCompare(a.sold_on));
  const payments=active(state.payments).filter(p=>{const s=state.sales.find(s=>s.id===p.sale_id);return s&&forGame(s)&&inPeriod(p.paid_on)&&searchable(p,[nameOf('contacts',s.contact_id),nameOf('accounts',p.account_id)]);});
  return [actions([button('+ Verkauf / Geschenk',()=>showEntry('sale')),button('+ Zahlung erhalten',()=>showEntry('payment'),'button secondary'),button('+ Eigenbedarf / Schaden',()=>showEntry('movement'),'button secondary')]),
    panel('Verkäufe','Ein Verkauf kann mehrere Teilzahlungen haben. Der Bestand wird bei Übergabe einmalig reduziert.',[
      table([{label:'Datum',cell:s=>dateText(s.sold_on)},{label:'Kontakt',cell:s=>el('span',{},[nameOf('contacts',s.contact_id),el('small',{class:'cell-note'},s.invoice_number||'')])},{label:'Spiel',cell:s=>nameOf('games',s.game_id)},{label:'Stück',numeric:true,cell:s=>count(s.quantity)},{label:'Umsatz',numeric:true,cell:s=>money(s.total_cents)},{label:'Offen',numeric:true,cell:s=>money(saleBalance(s.id)?.open_cents??s.total_cents)},{label:'Status',cell:s=>el('span',{},[balanceTag(saleBalance(s.id)?.open_cents??s.total_cents,saleBalance(s.id)?.paid_cents),el('small',{class:'cell-note'},s.delivered?'Übergeben':'Noch zu liefern')])},{label:'',cell:s=>button('Öffnen',()=>showSale(s.id),'text-button')}],rows,'Erfasst euren ersten Verkauf mit Menge, Kontakt und vereinbartem Stückpreis.')
    ]),
    panel('Geschenke & Eigenbedarf','',[
      table([{label:'Datum',cell:r=>dateText(r.moved_on)},{label:'Art',cell:r=>movementNames[r.kind]||r.kind},{label:'Spiel / Charge',cell:r=>el('span',{},[nameOf('games',r.game_id),el('small',{class:'cell-note'},nameOf('batches',r.batch_id))])},{label:'Stück',numeric:true,cell:r=>count(r.quantity)},{label:'Von → nach',cell:r=>`${nameOf('locations',r.from_location_id)} → ${r.to_location_id?nameOf('locations',r.to_location_id):nameOf('contacts',r.contact_id)}`},{label:'Notiz',cell:r=>el('span',{class:'cell-note'},r.note||'—')},{label:'',cell:r=>button('Stornieren',()=>showVoid('movement',r.id),'text-button danger')}],movementRows().filter(r=>r.kind!=='transfer').sort((a,b)=>String(b.moved_on).localeCompare(a.moved_on)))
    ]),
    panel('Erhaltene Zahlungen','Auch privat erhaltenes Verkaufsgeld wird hier dem richtigen Konto zugeordnet.',[
      table([{label:'Datum',cell:p=>dateText(p.paid_on)},{label:'Verkauf',cell:p=>displayEntity('sale',p.sale_id)},{label:'Erhalten auf',cell:p=>nameOf('accounts',p.account_id)},{label:'Betrag',numeric:true,cell:p=>money(p.amount_cents)},{label:'',cell:p=>button('Stornieren',()=>showVoid('payment',p.id),'text-button danger')}],payments.sort((a,b)=>String(b.paid_on).localeCompare(a.paid_on)))
    ])
  ];
}
function renderExpenses() {
  const rows=expenseRows().sort((a,b)=>String(b.incurred_on).localeCompare(a.incurred_on));
  return [actions([button('+ Kosten erfassen',()=>showEntry('expense')),button('+ Ausgabe bezahlen',()=>showEntry('expense_payment'),'button secondary')]),
    panel('Ausgaben','Produktion, Transport, Zoll und Depotkosten können einer Charge zugeordnet werden. Allgemeine Kosten bleiben beim Verlag.',[
      table([{label:'Datum',cell:e=>dateText(e.incurred_on)},{label:'Beschreibung',cell:e=>el('span',{},[e.description,el('small',{class:'cell-note'},categoryNames(e))])},{label:'Spiel',cell:e=>e.game_id?nameOf('games',e.game_id):'Allgemeiner Verlag'},{label:'Betrag',numeric:true,cell:e=>money(e.amount_cents)},{label:'Offen',numeric:true,cell:e=>money(expenseBalance(e.id)?.open_cents??e.amount_cents)},{label:'Status',cell:e=>balanceTag(expenseBalance(e.id)?.open_cents??e.amount_cents,expenseBalance(e.id)?.paid_cents)},{label:'',cell:e=>rowActions([button('Öffnen',()=>showExpense(e.id),'text-button'),button('Bearbeiten',()=>showEntry('expense',e,e.id),'text-button'),(expenseBalance(e.id)?.open_cents??e.amount_cents)>0?button('Bezahlen',()=>payExpense(e.id),'button small'):null])}],rows,'Die ungefähren bisherigen Produktionskosten wurden nicht vorgebucht. Erfasst hier die tatsächlichen CHF-Beträge.')
    ])
  ];
}
function orderedContacts(rows) {
  const rank=c=>/orell/i.test(c.name)?0:/bider/i.test(c.name)?1:c.type==='retailer'?2:3;
  return [...rows].sort((a,b)=>rank(a)-rank(b)||a.name.localeCompare(b.name,'de-CH'));
}
function renderContacts() {
  return [actions([button('+ Kontakt anlegen',()=>showEntry('contact'))]),panel('Kontakte','',[
    table([{label:'Name',key:'name'},{label:'Art',cell:c=>contactTypes[c.type]||c.type},{label:'Händler-Einkaufspreis',cell:c=>c.share_bps!==null&&c.share_bps!==undefined?`${Number(c.share_bps)/100} % des Verkaufspreises`:'—'},{label:'Offen',numeric:true,cell:c=>money(active(state.sales).filter(s=>s.contact_id===c.id).reduce((sum,s)=>sum+Number(saleBalance(s.id)?.open_cents??s.total_cents),0))},{label:'',cell:c=>rowActions([button('Verlauf',()=>showContact(c.id),'text-button'),button('Bearbeiten',()=>showEntry('contact',c,c.id),'text-button')])}],orderedContacts(state.contacts.filter(c=>searchable(c))))
  ])];
}
const isFounder = a => a.type==='person' && /^(leon|florens)(\s|$)/i.test(a.name);
function settlementControl(account,balance) {
  if(account.type==='business'||isFounder(account))return null;
  const control=el('div',{class:'settlement-control'});
  const done=balance===0;const owed=balance>0;
  const toggle=button('',null,`settlement-status ${done?'settled':owed?'unsettled':'credit'}`);
  toggle.append(navIcon(done?'check':owed?'close':'alert'));
  toggle.setAttribute('aria-label',done?`${account.name}: beglichen`:owed?`Auslagen an ${account.name} zurückzahlen`:`${account.name} hält Geld für den Verlag`);
  if(!owed){toggle.disabled=true;control.append(toggle);return control;}
  const choices=el('div',{class:'settlement-choices',hidden:true},state.accounts.filter(isFounder).map(payer=>button(payer.name,()=>showSettlement(account,payer,balance),'button small')));
  function open(){choices.hidden=!choices.hidden;toggle.setAttribute('aria-expanded',String(!choices.hidden));}
  let startX=0,swiped=false;
  toggle.addEventListener('pointerdown',event=>{startX=event.clientX;swiped=false;toggle.setPointerCapture(event.pointerId);});
  toggle.addEventListener('pointerup',event=>{if(Math.abs(event.clientX-startX)>25){swiped=true;open();}});
  toggle.addEventListener('click',()=>{if(swiped){swiped=false;return;}open();});
  toggle.setAttribute('aria-expanded','false');control.append(toggle,choices);return control;
}
function showSettlement(account,payer,balance) {
  const form=el('form',{class:'entry-form'});const error=el('p',{class:'form-error',role:'alert'});
  const amount=el('input',{id:'settlement-amount',type:'text',inputmode:'decimal',value:amountInput(balance),required:true});
  const date=el('input',{id:'settlement-date',type:'date',value:today(),required:true});
  const save=button('Rückzahlung erfassen');save.type='submit';
  form.append(el('p',{},`${payer.name} hat ${account.name} die Auslagen zurückgezahlt.`),el('div',{class:'form-fields'},[el('label',{},['Betrag in CHF',amount]),el('label',{},['Zurückgezahlt am',date])]),error,el('div',{class:'form-actions'},[button('Abbrechen',closeDialog,'button secondary'),save]));
  const requestId=crypto.randomUUID();
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(save.disabled)return;save.disabled=true;error.textContent='';
    try{await mutate({action:'settle',id:account.id,request_id:requestId,payload:{from_account_id:payer.id,expected_balance_cents:balance,amount_cents:parseMoney(amount.value,'Betrag'),transferred_on:date.value}});$('#entry-dialog').close();toast('Rückzahlung erfasst.');}
    catch(e){error.textContent=e.message;save.disabled=false;}
  });
  openDialog('Auslagen zurückzahlen',form,'RÜCKZAHLUNG ERFASSEN');
}
function lastRepaidBy(accountId) {
  const rows=active(state.transfers).filter(t=>t.kind==='settlement'&&t.to_account_id===accountId).sort((a,b)=>String(b.transferred_on).localeCompare(a.transferred_on)||String(b.created_at).localeCompare(a.created_at));
  return rows.length?'Zuletzt beglichen durch '+nameOf('accounts',rows[0].from_account_id):'';
}
function renderAccounts() {
  const balances=state.summary.current_account_balances||state.summary.account_balances||[];
  const cards=state.accounts.filter(a=>searchable(a)).map(a=>{
    const b=balances.find(b=>b.account_id===a.id)||{};const balance=Number(b.balance_cents||0);
    const label=a.type==='business'?'Geschäftskonto · erfasste Bewegungen':balance>0?'Der Verlag schuldet dieser Person Geld.':balance<0?'Diese Person hält noch Geld für den Verlag.':'Aktuell ausgeglichen.';
    return el('article',{class:'account-card'},[settlementControl(a,balance),el('h3',{},a.name),el('p',{class:'muted'},accountTypes[a.type]||a.type),el('p',{class:'balance'},a.type==='business'?'—':money(Math.abs(balance))),el('p',{class:'explanation'},label),a.type!=='business'&&!isFounder(a)&&balance===0?el('p',{class:'settlement-by'},lastRepaidBy(a.id)):null,el('div',{class:'balance-list'},[
      el('div',{},[el('span',{},'Betriebsausgaben bezahlt'),el('strong',{},money(b.paid_expenses_cents))]),el('div',{},[el('span',{},'Verkaufsgeld erhalten'),el('strong',{},money(b.received_sales_cents))]),el('div',{},[el('span',{},'Verrechnung ausgehend'),el('strong',{},money(b.settlement_out_cents))]),el('div',{},[el('span',{},'Verrechnung eingehend'),el('strong',{},money(b.settlement_in_cents))])
    ]),button('Bearbeiten',()=>showEntry('account',a,a.id),'text-button')]);
  });
  return [actions([button('+ Verrechnung / Geldbewegung',()=>showEntry('transfer')),button('+ Konto / Person',()=>showEntry('account'),'button secondary')]),
    notice('Eine Rückzahlung privater Auslagen ist keine zweite Betriebsausgabe. Einlagen und Entnahmen sind kein Verkaufsumsatz. Ohne bestätigten Anfangssaldo zeigen wir keinen Bankkontostand.'),
    el('div',{class:'account-grid'},cards),
    panel('Verrechnungen, Einlagen & Entnahmen','Geldbewegungen zwischen Geschäftskonto und Personen.',[
      table([{label:'Datum',cell:t=>dateText(t.transferred_on)},{label:'Art',cell:t=>transferNames[t.kind]||t.kind},{label:'Von',cell:t=>nameOf('accounts',t.from_account_id)},{label:'An',cell:t=>nameOf('accounts',t.to_account_id)},{label:'Betrag',numeric:true,cell:t=>money(t.amount_cents)},{label:'Notiz',cell:t=>el('span',{class:'cell-note'},t.note||'—')},{label:'',cell:t=>button('Stornieren',()=>showVoid('transfer',t.id),'text-button danger')}],active(state.transfers).filter(t=>inPeriod(t.transferred_on)&&searchable(t,[nameOf('accounts',t.from_account_id),nameOf('accounts',t.to_account_id)])))
    ])
  ];
}
function renderDocuments() {
  return [actions([button('+ Belege hochladen',()=>showUpload())]),panel('Private Belege','PDF, JPG, PNG oder WebP · maximal 3 MB pro Datei. Mehrere Belege können mit einer Ausgabe, einem Verkauf oder einer Charge verknüpft werden.',[
    table([{label:'Datei',cell:d=>el('span',{},[d.name,el('small',{class:'cell-note'},`${(Number(d.size||0)/1024).toFixed(0)} KB · ${d.mime||''}`)])},{label:'Zugeordnet zu',cell:d=>displayEntity(d.entity_kind,d.entity_id)},{label:'Hochgeladen',cell:d=>dateText(d.created_at)},{label:'',cell:d=>rowActions([button('Vorschau',()=>previewDocument(d),'text-button'),button('Herunterladen',()=>downloadDocument(d),'text-button')])}],state.documents.filter(d=>searchable(d,[displayEntity(d.entity_kind,d.entity_id)])))
  ])];
}
function renderSettings() {
  return [
    panel('Authenticator','',[el('div',{id:'authenticator-settings'})]),
    panel('Kostenkategorien','Aktivierte Stückkosten-Kategorien gehen in die Kalkulation der zugeordneten Produktionscharge ein.',[
      actions([button('+ Kategorie',()=>showEntry('category'),'button secondary small')]),
      table([{label:'Kategorie',key:'name'},{label:'Zu Stückkosten zählen',cell:c=>tag(c.capitalized?'Ja':'Nein',c.capitalized?'green':'')},{label:'',cell:c=>button('Bearbeiten',()=>showEntry('category',c,c.id),'text-button')}],state.categories.filter(c=>c.name!=='Produktion & Shipping'&&searchable(c)))
    ]),
    panel('Lagerorte','Eine Umlagerung verändert den Gesamtbestand nicht.',[
      actions([button('+ Lagerort',()=>showEntry('location'),'button secondary small')]),
      table([{label:'Lagerort',key:'name'},{label:'',cell:l=>button('Bearbeiten',()=>showEntry('location',l,l.id),'text-button')}],state.locations.filter(l=>!['Depot Lörrach','Bei uns'].includes(l.name)&&searchable(l)))
    ]),
    panel('Datenexport','Ladet eure erfassten Daten herunter. Die Datensicherung enthält keine Belegdateien und keine Zugangsdaten.',[
      el('div',{class:'export-list'},[button('Gesamte Daten als JSON',()=>exportJSON(),'button secondary'),button('Verkäufe als CSV',()=>exportCSV('sales'),'button secondary'),button('Ausgaben als CSV',()=>exportCSV('expenses'),'button secondary'),button('Bestand als CSV',()=>exportCSV('stock'),'button secondary')]),notice('Die Exporte unterstützen eure eigene Auswertung und die Zusammenarbeit mit einer Treuhandperson. Das kalkulierte Ergebnis ist eine interne Übersicht.')
    ]),
    panel('Änderungsverlauf','Gebuchte Vorgänge werden bei Korrekturen storniert und bleiben nachvollziehbar.',[
      table([{label:'Zeitpunkt',cell:a=>a.created_at?new Intl.DateTimeFormat('de-CH',{dateStyle:'short',timeStyle:'short'}).format(new Date(a.created_at)):'—'},{label:'Aktion',cell:a=>({create:'Erfasst',update:'Bearbeitet',settle:'Auslagen zurückgezahlt',void:'Storniert',deliver:'Übergeben',upload:'Beleg hochgeladen'}[a.action]||a.action||'Eintrag')},{label:'Bereich',cell:a=>({game:'Spiel',batch:'Charge',sale:'Verkauf',movement:'Abgabe',payment:'Kundenzahlung',expense:'Ausgabe',expense_payment:'Auslagenzahlung',transfer:'Verrechnung',contact:'Kontakt',account:'Konto',category:'Kategorie',location:'Lagerort',document:'Beleg'}[a.kind]||a.kind||'—')},{label:'Notiz',cell:a=>el('span',{class:'cell-note'},a.reason||a.note||'—')}],state.audit.filter(a=>searchable(a)).slice(0,100),'Noch keine Änderungen vorhanden.')
    ])
  ];
}

// Gemeinsamer Formulargenerator: neue Felder können hier einfach ergänzt werden.
const field = (name,label,type='text',extra={})=>({name,label,type,...extra});
const collectionOptions = (name, label = r=>r.name) => (name==='contacts'?orderedContacts(state[name]):state[name]).filter(r=>!r.voided_at&&r.active!==false&&(name!=='locations'||!['Depot Lörrach','Bei uns'].includes(r.name))).map(r=>({value:r.id,label:label(r)}));
const gameFields = [field('game_id','Spiel','select',{collection:'games',required:true}),field('batch_id','Charge','select',{collection:'batches',required:true})];
function specs(kind, edit) {
  const accountField=field('account_id','Erhalten auf Konto / bei Person','select',{collection:'accounts',required:true});
  const paidDate=field('paid_on','Zahlungsdatum','date',{required:true,default:today()});
  const defs={
    game:{title:edit?'Spiel bearbeiten':'Spiel anlegen',fields:[field('name','Name des Spiels','text',{required:true,max:150}),field('retail_price_cents','Richtverkaufspreis in CHF','money',{required:true,default:'0.00'}),...(edit?[field('active','Spiel ist aktiv','checkbox',{default:true})]:[])]},
    batch:{title:edit?'Charge bearbeiten':'Produktionscharge erfassen',fields:[field('game_id','Spiel','select',{collection:'games',required:true,locked:edit}),field('name','Name der Charge','text',{required:true,max:150,placeholder:'z. B. Erste Auflage'}),field('quantity','Produzierte Stückzahl','number',{required:true,locked:edit}),field('location_id','Erster Lagerort','select',{collection:'locations',required:true,locked:edit}),field('produced_on','Produktionsdatum','date',{required:true,default:today(),locked:edit}),field('costs_complete','Alle Kosten dieser Charge sind vollständig erfasst','checkbox',{help:'Erst aktivieren, wenn auch Transport, Zoll und weitere zugeordnete Kosten feststehen.'})]},
    contact:{title:edit?'Kontakt bearbeiten':'Kontakt anlegen',fields:[field('name','Name / Laden / Händler','text',{required:true,max:150}),field('type','Art','select',{options:Object.entries(contactTypes).map(([value,label])=>({value,label})),default:'person'}),field('share_bps','Händler-Einkaufspreis in % des Verkaufspreises','percent',{help:'58 bedeutet: Der Händler bezahlt euch 58 % des Richtverkaufspreises. Der konkrete Stückpreis bleibt beim Verkauf änderbar.'})]},
    account:{title:edit?'Konto / Person bearbeiten':'Konto / Person anlegen',fields:[field('name','Name','text',{required:true,max:150}),field('type','Art','select',{options:Object.entries(accountTypes).map(([value,label])=>({value,label})),default:'person',locked:edit})]},
    category:{title:edit?'Kategorie bearbeiten':'Kostenkategorie anlegen',fields:[field('name','Name der Kategorie','text',{required:true,max:100}),field('capitalized','Zu den Stückkosten der Charge zählen','checkbox',{help:'Beispielsweise Produktion, China-Transport oder Einfuhr. Allgemeine Werbung und Software bleiben gewöhnliche Verlagskosten.'})]},
    location:{title:edit?'Lagerort bearbeiten':'Lagerort anlegen',fields:[field('name','Name des Lagerorts','text',{required:true,max:100})]},
    movement:{title:'Abgabe / Lagerwechsel',fields:[field('kind','Art der Bewegung','select',{options:Object.entries(movementNames).filter(([k])=>['gift','own_use','damage','transfer'].includes(k)).map(([value,label])=>({value,label})),default:'gift'}),field('moved_on','Datum','date',{required:true,default:today()}),...gameFields,field('from_location_id','Aus diesem Lagerort','select',{collection:'locations',required:true}),field('to_location_id','In diesen Lagerort','select',{collection:'locations',when:v=>v.kind==='transfer',required:true}),field('contact_id','Empfänger / Kontakt','select',{collection:'contacts',when:v=>v.kind==='gift'}),field('contact_name','Name des neuen Kontakts','text',{max:160,when:v=>v.kind==='gift'&&!v.contact_id}),field('quantity','Stückzahl','number',{required:true}),field('note','Notiz','textarea',{full:true,max:2000})]},
    sale:{title:'Verkauf / Geschenk erfassen',fields:[field('contact_id','Kontakt / Händler','select',{collection:'contacts',empty:'Neuen Kontakt eintragen …'}),field('contact_name','Name des neuen Kontakts','text',{max:160,required:true,when:v=>!v.contact_id}),field('sold_on','Verkaufsdatum','date',{required:true,default:today()}),...gameFields,field('location_id','Lagerort für Übergabe','select',{collection:'locations',required:true}),field('quantity','Stückzahl','number',{required:true}),field('unit_price_cents','Vereinbarter Stückpreis in CHF','money',{required:true,help:'Für ein Geschenk 0 CHF eintragen.'}),field('invoice_number','Rechnungsnummer','text',{max:100}),field('due_on','Fällig am','date'),field('delivered','Spiele wurden bereits übergeben','checkbox',{default:true,help:'Bei Übergabe wird der Bestand einmalig reduziert. Sonst bleibt der Verkauf als noch zu liefern erfasst.'}),field('note','Notiz','textarea',{full:true,max:2000}),field('first_payment_cents','Bereits erhaltene erste Zahlung in CHF','money',{help:'Optional. Spätere Teilzahlungen können jederzeit ergänzt werden.'}),field('account_id','Erste Zahlung erhalten auf','select',{collection:'accounts',when:v=>Boolean(v.first_payment_cents)}),field('paid_on','Datum der ersten Zahlung','date',{default:today(),when:v=>Boolean(v.first_payment_cents)})]},
    payment:{title:'Zahlung erhalten',fields:[field('sale_id','Zugehöriger Verkauf','select',{required:true,options:active(state.sales).map(s=>({value:s.id,label:`${nameOf('contacts',s.contact_id)} · ${dateText(s.sold_on)} · offen ${money(saleBalance(s.id)?.open_cents??s.total_cents)}`}))}),field('amount_cents','Erhaltener Betrag in CHF','money',{required:true}),accountField,paidDate,field('note','Notiz','textarea',{full:true,max:2000})]},
    expense:{title:edit?'Ausgabe bearbeiten':'Kosten erfassen',fields:[field('description','Wofür sind die Kosten?','text',{required:true,full:true,max:500}),field('amount_cents','Betrag in CHF','money',{required:true,help:'Bei einer Fremdwährungsrechnung den tatsächlich bezahlten / umgerechneten CHF-Betrag eintragen.'}),field('incurred_on','Belegdatum','date',{required:true,default:today()}),field('game_id','Zugehöriges Spiel','select',{collection:'games',empty:'Allgemeine Verlagskosten'}),field('batch_id','Zugehörige Charge','select',{collection:'batches',help:'Produktion, Transport und Einfuhr einer Charge zuordnen.'}),field('category_ids','Kostenkategorien','categories',{required:true,full:true}),field('contact_id','Lieferant / Kontakt','select',{collection:'contacts'}),field('account_id','Bereits bezahlt durch','select',{collection:'accounts',empty:'Noch nicht bezahlt',help:'Wählt Leon, Florens, das Geschäftskonto oder eine andere Person.'}),field('paid_on','Bezahlt am','date',{default:today(),when:v=>Boolean(v.account_id)})]},
    expense_payment:{title:edit?'Zahlung bearbeiten':'Ausgabe bezahlen',fields:[field('expense_id','Zugehörige Ausgabe','select',{required:true,locked:edit,options:active(state.expenses).map(e=>({value:e.id,label:`${e.description} · offen ${money(expenseBalance(e.id)?.open_cents??e.amount_cents)}`}))}),field('amount_cents','Bezahlter Betrag in CHF','money',{required:true}),field('account_id','Bezahlt durch','select',{collection:'accounts',required:true}),paidDate,field('note','Notiz','textarea',{full:true,max:2000})]},
    transfer:{title:'Verrechnung / Geldbewegung',fields:[field('kind','Art','select',{options:Object.entries(transferNames).map(([value,label])=>({value,label})),default:'settlement'}),field('transferred_on','Datum','date',{required:true,default:today()}),field('from_account_id','Von Konto / Person','select',{collection:'accounts',required:true}),field('to_account_id','An Konto / Person','select',{collection:'accounts',required:true}),field('amount_cents','Betrag in CHF','money',{required:true}),field('note','Notiz','textarea',{full:true,max:2000})]}
  };
  if(edit&&kind==='expense')defs.expense.fields=defs.expense.fields.filter(f=>!['account_id','paid_on'].includes(f.name));
  return defs[kind];
}
function openDialog(title,content,eyebrow='NEUER EINTRAG') {
  clearPreview();
  $('#dialog-title').textContent=title;document.querySelector('.dialog-head .eyebrow').textContent=eyebrow;
  $('#dialog-content').replaceChildren(content);
  if(!$('#entry-dialog').open)$('#entry-dialog').showModal();
}
function closeDialog() {if(!busy){clearPreview();$('#entry-dialog').close();}}
function parseMoney(value, label, optional=false) {
  const input=String(value??'').trim().replace(',','.');
  if(!input&&optional)return null;
  if(!/^\d+(?:\.\d{1,2})?$/.test(input))throw new Error(`${label}: Bitte einen Betrag mit höchstens zwei Nachkommastellen eingeben.`);
  const [whole,fraction='']=input.split('.');const cents=Number(whole)*100+Number(fraction.padEnd(2,'0'));
  if(!Number.isSafeInteger(cents)||cents>1e11)throw new Error(`${label}: Dieser Betrag ist zu gross.`);
  return cents;
}
function showEntry(kind,initial={},editId=null) {
  const spec=specs(kind,Boolean(editId));if(!spec)return;
  if(kind==='expense'&&editId) {
    const payments=paymentRows('expense_payments',editId,'expense_id');
    if(payments.length===1) {
      initial={...initial,payment_id:payments[0].id,payer_account_id:payments[0].account_id,payer_paid_on:payments[0].paid_on};
      spec.fields.push(field('payer_account_id','Bezahlt durch','select',{collection:'accounts',required:true}),field('payer_paid_on','Zahlungsdatum','date',{required:true}));
    }
  }
  const form=el('form',{class:'entry-form'});const fields=el('div',{class:'form-fields'});const inputs={};const wrappers={};
  const error=el('p',{class:'form-error',role:'alert'});
  // Dieselbe Buchung bei einem erneuten Versuch nicht doppelt erfassen.
  const requestId=crypto.randomUUID();
  const expenseId=kind==='expense'?(editId||crypto.randomUUID()):null;
  const progress={saved:false};
  let attachmentQueue=null,disabledBeforeSave=null,entryLocked=false,entryRequestStarted=false;
  const receipt=expenseId?el('input',{id:'expense-receipt',type:'file',accept:'.pdf,.jpg,.jpeg,.png,.webp',multiple:true}):null;
  const data=()=>Object.fromEntries(Object.entries(inputs).map(([name,input])=>[name,input.tagName==='FIELDSET'?[...input.querySelectorAll('input:checked')].map(c=>c.value):input.type==='checkbox'?input.checked:input.value]));
  for(const f of spec.fields) {
    const id=`entry-${f.name}`;
    let input;
    if(f.type==='categories') {
      input=el('fieldset',{id,class:'category-choices'},[el('legend',{},f.label+' *')]);
      for(const category of state.categories.filter(c=>c.name!=='Produktion & Shipping')) {
        const checkbox=el('input',{type:'checkbox',value:category.id,checked:(initial.category_ids?.length?initial.category_ids:[initial.category_id]).includes(category.id)});
        input.append(el('label',{class:'category-choice'},[checkbox,category.name]));
      }
    } else if(f.type==='select') {
      input=el('select',{id,name:f.name});
      input.append(el('option',{value:''},f.empty||(f.required?'Bitte auswählen …':'Keine Angabe')));
      for(const option of f.options||collectionOptions(f.collection))input.append(el('option',{value:option.value},option.label));
    } else if(f.type==='textarea')input=el('textarea',{id,name:f.name,rows:3,maxlength:f.max||2000});
    else input=el('input',{id,name:f.name,type:['money','percent'].includes(f.type)?'text':f.type,inputmode:['money','percent'].includes(f.type)?'decimal':f.type==='number'?'numeric':null,min:f.type==='number'?1:null,step:f.type==='number'?1:null,maxlength:f.max,placeholder:f.placeholder,autocomplete:'off'});
    input.required=Boolean(f.required);input.disabled=Boolean(f.locked);
    const original=initial[f.name];
    if(f.type==='categories'){}
    else if(f.type==='checkbox')input.checked=original??f.default??false;
    else if(f.type==='money'||f.type==='percent')input.value=original!==undefined&&original!==null?amountInput(original):f.default??'';
    else input.value=original??f.default??'';
    inputs[f.name]=input;
    const label=f.type==='categories'?input:el('label',{for:id,class:f.type==='checkbox'?'check-field':''},f.type==='checkbox'?[input,f.label]:[f.label+(f.required?' *':''),input]);
    const wrapper=el('div',{class:`form-field${f.full?' full':''}`},[label,f.help?el('p',{class:'field-help'},f.help):null]);
    fields.append(wrapper);wrappers[f.name]=wrapper;
  }
  if(receipt)fields.append(el('div',{class:'form-field full'},[el('label',{for:'expense-receipt'},['Rechnungen / Belege (optional)',receipt]),el('p',{class:'field-help'},'Mehrere Dateien gleichzeitig auswählen. PDF, JPG, PNG oder WebP · maximal 3 MB pro Datei. Alle Belege werden privat mit dieser Ausgabe gespeichert.') ]));
  const available=el('p',{class:'notice',hidden:!['sale','movement'].includes(kind)});
  const total=el('p',{class:'notice',hidden:kind!=='sale'});
  function dependentFields(event) {
    const values=data();
    if(inputs.batch_id) {
      const previous=inputs.batch_id.value;const gameId=inputs.game_id?.value;
      const rows=active(state.batches).filter(b=>gameId ? b.game_id===gameId : kind!=='expense');
      inputs.batch_id.replaceChildren(el('option',{value:''},kind==='expense'?'Keine Charge':'Bitte auswählen …'),...rows.map(b=>el('option',{value:b.id},b.name)));
      if(rows.some(b=>b.id===previous))inputs.batch_id.value=previous;
      else if(rows.length===1&&gameId)inputs.batch_id.value=rows[0].id;
    }
    const current=data();
    for(const f of spec.fields)if(f.when){const shown=f.when(current);wrappers[f.name].hidden=!shown;inputs[f.name].required=shown&&Boolean(f.required);}
    if(kind==='sale'&&['game_id','contact_id'].includes(event?.target?.name)&&!editId) {
      const game=state.games.find(g=>g.id===inputs.game_id.value);const contact=state.contacts.find(c=>c.id===inputs.contact_id.value);
      if(game)inputs.unit_price_cents.value=amountInput(contact?.share_bps!==null&&contact?.share_bps!==undefined?Math.round(Number(game.retail_price_cents)*Number(contact.share_bps)/10000):game.retail_price_cents);
    }
    if(['sale','movement'].includes(kind)) {
      const location=inputs.location_id?.value||inputs.from_location_id?.value;const batch=inputs.batch_id?.value;
      const qty=freeStock(batch,location);
      available.textContent=batch&&location?`An diesem Lagerort verfügbar: ${count(qty)} Stück. Reservierungen sind berücksichtigt; beim Speichern wird nochmals geprüft.`:'Spiel, Charge und Lagerort auswählen, um den verfügbaren Bestand zu sehen.';
    }
    if(kind==='sale') {
      try{const price=parseMoney(inputs.unit_price_cents.value,'Stückpreis',true)||0;const qty=Number(inputs.quantity.value||0);total.textContent=`Verkaufsbetrag: ${money(price*qty)}`;}catch{total.textContent='Verkaufsbetrag wird nach Eingabe von Menge und Stückpreis angezeigt.';}
    }
  }
  for(const input of Object.values(inputs)){input.addEventListener('change',dependentFields);if(['quantity','unit_price_cents','first_payment_cents'].includes(input.name))input.addEventListener('input',dependentFields);}
  if(!editId&&inputs.game_id) {
    if(filters.game_id) inputs.game_id.value=filters.game_id;
    else if(['sale','movement','batch'].includes(kind)) {
      const games=state.games.filter(game=>game.active!==false);
      if(games.length===1) inputs.game_id.value=games[0].id;
    }
  }
  dependentFields();
  if(kind==='sale'&&!initial.unit_price_cents&&inputs.game_id.value) dependentFields({target:{name:'game_id'}});
  const save=el('button',{class:'button',type:'submit'},editId?'Änderungen speichern':'Eintrag speichern');
  form.append(fields,available,total,el('p',{class:'form-note'},'* Pflichtfelder. Alle Beträge in CHF. Gebuchte Vorgänge lassen sich nachvollziehbar stornieren.'),error,el('div',{class:'form-actions'},[button('Abbrechen',closeDialog,'button secondary'),save]));
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(save.disabled)return;save.disabled=true;error.textContent='';
    try{
      if(receipt&&!entryLocked){
        disabledBeforeSave ||= Object.values(inputs).map(input=>[input,input.disabled]);
        Object.values(inputs).forEach(input=>input.disabled=true);receipt.disabled=true;entryLocked=true;
      }
      if(receipt&&!attachmentQueue){
        attachmentQueue=Array.from(receipt.files).map(file=>({file,request_id:crypto.randomUUID()}));
        for(const item of attachmentQueue)await validateReceipt(item.file);
      }
      if(!form.isConnected||!$('#entry-dialog').open||!state)return;
      const payload={};const values=data();
      for(const f of spec.fields) {
        if(f.locked&&editId)continue;
        if(f.when&&!f.when(values))continue;
        let value=values[f.name];
        if(f.type==='categories'){if(!value.length)throw new Error('Bitte mindestens eine Kostenkategorie auswählen.');}
        else if(f.type==='money')value=parseMoney(value,f.label,!f.required);
        else if(f.type==='percent'){value=parseMoney(value,f.label,true);if(value!==null&&value>10000)throw new Error('Der Prozentsatz muss zwischen 0 und 100 % liegen.');}
        else if(f.type==='number'){value=Number(value);if(!Number.isSafeInteger(value)||value<1)throw new Error(`${f.label}: Bitte eine positive ganze Zahl eingeben.`);}
        else if(f.type!=='checkbox')value=String(value||'').trim()||null;
        if(value!==null||!['account_id','paid_on','first_payment_cents'].includes(f.name))payload[f.name]=value;
      }
      if(payload.first_payment_cents>0&&!payload.account_id)throw new Error('Bitte auswählen, auf welchem Konto die erste Zahlung angekommen ist.');
      if(kind==='transfer'&&payload.from_account_id===payload.to_account_id)throw new Error('Ausgangs- und Zielkonto müssen verschieden sein.');
      if(kind==='movement'&&payload.kind==='transfer'&&payload.from_location_id===payload.to_location_id)throw new Error('Ausgangs- und Ziellager müssen verschieden sein.');
      save.disabled=true;save.textContent='Wird gespeichert …';
      if(expenseId&&!editId)payload.id=expenseId;
      if(kind==='expense'&&editId&&initial.payment_id)payload.payment_id=initial.payment_id;
      const entry={action:editId?'update':'create',kind,...(editId?{id:editId}:{}),payload,request_id:requestId};
      if(receipt){
        if(busy)throw new Error('Ein Eintrag wird gerade gespeichert. Bitte kurz warten.');
        busy=true;
        try{
          await saveEntryWithReceipt(progress,async()=>{
            entryRequestStarted=true;
            await api(entry);
          },attachmentQueue.map((item,index)=>async()=>{
            save.textContent=`Beleg ${index+1} von ${attachmentQueue.length} wird hochgeladen …`;
            const attachment=await prepareReceipt(item.file);
            await api({action:'upload',entity_kind:'expense',entity_id:expenseId,request_id:item.request_id,...attachment});
          }));
        }finally{try{await loadState();}finally{busy=false;}}
      }else await saveEntryWithReceipt(progress,()=>mutate(entry));
      if(!form.isConnected||!$('#entry-dialog').open)return;
      $('#entry-dialog').close();toast(attachmentQueue?.length?`${editId?'Änderungen':'Ausgabe'} und ${attachmentQueue.length} ${attachmentQueue.length===1?'Beleg':'Belege'} gespeichert.`:editId?'Änderungen gespeichert.':'Eintrag gespeichert.');
    }catch(e){
      const completed=progress.completedUploads?.length||0;
      const uncertain=receipt&&entryRequestStarted&&!progress.saved&&(!e.status||e.status>=500);
      error.textContent=(progress.saved&&receipt?`Die Ausgabe ist gespeichert. Das Speichern ist für ${completed} von ${attachmentQueue.length} Belegen bestätigt. Du kannst den Upload erneut versuchen oder später weitere Belege hinzufügen. `:uncertain?'Der Speicherstatus konnte nicht bestätigt werden. Bitte versuche das Speichern erneut; die Angaben bleiben dafür unverändert. ':'')+e.message;
      if(!progress.saved&&!uncertain){
        attachmentQueue=null;entryLocked=false;entryRequestStarted=false;
        disabledBeforeSave?.forEach(([input,disabled])=>input.disabled=disabled);if(receipt)receipt.disabled=false;
      }
      save.disabled=false;save.textContent=progress.saved&&receipt?'Fehlende Belege speichern':editId?'Änderungen speichern':'Eintrag speichern';
    }
  });
  openDialog(spec.title,form,editId?'EINTRAG BEARBEITEN':'NEUER EINTRAG');
}

function detailsList(entries) {
  const dl=el('dl',{class:'detail-list'});
  for(const [label,value] of entries){dl.append(el('dt',{},label),el('dd',{},value||'—'));}
  return dl;
}
function facts(entries) {return el('dl',{class:'detail-facts'},entries.map(([label,value])=>el('div',{},[el('dt',{},label),el('dd',{},value)])));}
function linkedDocuments(kind,id) {
  const docs=state.documents.filter(d=>d.entity_kind===kind&&d.entity_id===id);
  return el('section',{},[
    el('h3',{class:'detail-heading'},'Belege'),
    ...(docs.length?docs.map(d=>el('div',{class:'document-item'},[el('span',{},d.name),rowActions([button('Vorschau',()=>previewDocument(d),'text-button'),button('Herunterladen',()=>downloadDocument(d),'text-button')])])):[el('p',{class:'muted'},'Noch kein Beleg zugeordnet.')]),
    button('+ Belege hinzufügen',()=>showUpload(kind,id),'text-button')
  ]);
}
function showSale(id) {
  const sale=state.sales.find(s=>s.id===id);if(!sale)return;
  const payments=paymentRows('payments',id,'sale_id');
  const paid=payments.reduce((sum,p)=>sum+Number(p.amount_cents),0);const open=Number(sale.total_cents)-paid;
  const content=el('div',{class:'dialog-detail'},[
    balanceTag(open,paid),
    facts([['Verkaufsbetrag',money(sale.total_cents)],['Erhalten',money(paid)],['Noch offen',money(open)]]),
    detailsList([['Kontakt',nameOf('contacts',sale.contact_id)],['Spiel / Charge',`${nameOf('games',sale.game_id)} · ${nameOf('batches',sale.batch_id)}`],['Menge / Stückpreis',`${count(sale.quantity)} Stück · ${money(sale.unit_price_cents)}`],['Datum / Fälligkeit',`${dateText(sale.sold_on)} / ${dateText(sale.due_on)}`],['Rechnungsnummer',sale.invoice_number],['Übergabe',sale.delivered?'Bereits übergeben':'Noch nicht übergeben'],['Notiz',sale.note]]),
    el('div',{class:'detail-actions'},[
      button('+ Zahlung erhalten',()=>showEntry('payment',{sale_id:id,amount_cents:Math.max(0,open)})),
      !sale.delivered?button('Spiele jetzt übergeben',()=>showDeliver(id),'button secondary'):null,
      button('Verkauf stornieren',()=>showVoid('sale',id),'text-button danger')
    ]),
    el('h3',{class:'detail-heading'},'Zahlungseingänge'),
    table([{label:'Datum',cell:p=>dateText(p.paid_on)},{label:'Erhalten auf',cell:p=>nameOf('accounts',p.account_id)},{label:'Betrag',numeric:true,cell:p=>money(p.amount_cents)},{label:'',cell:p=>button('Stornieren',()=>showVoid('payment',p.id),'text-button danger')}],payments,'Noch keine Zahlung eingegangen.'),
    linkedDocuments('sale',id)
  ]);
  openDialog(`${nameOf('contacts',sale.contact_id)} · Verkauf`,content,'VERKAUFSDETAILS');
}
function payExpense(id) {
  const expense=state.expenses.find(e=>e.id===id);if(!expense)return;
  const paid=paymentRows('expense_payments',id,'expense_id').reduce((n,p)=>n+Number(p.amount_cents),0);
  showEntry('expense_payment',{expense_id:id,amount_cents:Math.max(0,Number(expense.amount_cents)-paid),paid_on:today()});
}
function showExpense(id) {
  const expense=state.expenses.find(e=>e.id===id);if(!expense)return;
  const payments=paymentRows('expense_payments',id,'expense_id');
  const paid=payments.reduce((sum,p)=>sum+Number(p.amount_cents),0);const open=Number(expense.amount_cents)-paid;
  const content=el('div',{class:'dialog-detail'},[
    balanceTag(open,paid),facts([['Kosten',money(expense.amount_cents)],['Bezahlt',money(paid)],['Noch offen',money(open)]]),
    detailsList([['Beschreibung',expense.description],['Datum',dateText(expense.incurred_on)],['Kategorien',categoryNames(expense)],['Zuordnung',expense.game_id?`${nameOf('games',expense.game_id)}${expense.batch_id?' · '+nameOf('batches',expense.batch_id):''}`:'Allgemeine Verlagskosten'],['Lieferant / Kontakt',nameOf('contacts',expense.contact_id)]]),
    el('div',{class:'detail-actions'},[button('Ausgabe bearbeiten',()=>showEntry('expense',expense,id),'button secondary'),...(open>0?[button('Ausgabe bezahlen',()=>payExpense(id))]:[]),button('Ausgabe stornieren',()=>showVoid('expense',id),'text-button danger')]),
    el('h3',{class:'detail-heading'},'Wer hat bezahlt?'),
    table([{label:'Datum',cell:p=>dateText(p.paid_on)},{label:'Bezahlt durch',cell:p=>nameOf('accounts',p.account_id)},{label:'Betrag',numeric:true,cell:p=>money(p.amount_cents)},{label:'',cell:p=>rowActions([button('Bearbeiten',()=>showEntry('expense_payment',p,p.id),'text-button'),button('Stornieren',()=>showVoid('expense_payment',p.id),'text-button danger')])}],payments,'Noch keine Zahlung erfasst.'),
    linkedDocuments('expense',id)
  ]);
  openDialog('Ausgabe im Detail',content,'KOSTEN & ZAHLUNGEN');
}
function showBatch(id) {
  const batch=state.batches.find(b=>b.id===id);if(!batch)return;
  const related=active(state.expenses).filter(e=>e.batch_id===id);
  const costs=related.filter(e=>state.categories.find(c=>c.id===e.category_id)?.capitalized).reduce((sum,e)=>sum+Number(e.amount_cents),0);
  const qty=Number(batch.quantity||0);
  const ownStock=(state.summary.stock||[]).filter(s=>s.batch_id===id);
  const content=el('div',{class:'dialog-detail'},[
    tag(batch.costs_complete?'Kosten vollständig':'Kosten vorläufig',batch.costs_complete?'green':'amber'),
    facts([['Produziert',count(qty)],['Zugeordnete Stückkosten',money(costs)],['Kalkulation pro Exemplar',money(qty?Math.round(costs/qty):0)]]),
    detailsList([['Spiel',nameOf('games',batch.game_id)],['Produktionsdatum',dateText(batch.produced_on)],['Anfangsort',nameOf('locations',batch.location_id)]]),
    notice('Die Stückkosten sind eine interne Kalkulation. Zugeordnete Kosten werden berücksichtigt, auch wenn die Rechnung noch offen ist. Spätere Import- oder Depotkosten ergänzen die Kalkulation.'),
    el('div',{class:'detail-actions'},[button('Charge bearbeiten',()=>showEntry('batch',batch,id),'button secondary'),button('Charge stornieren',()=>showVoid('batch',id),'text-button danger')]),
    el('h3',{class:'detail-heading'},'Aktueller Bestand'),stockTable(ownStock),
    el('h3',{class:'detail-heading'},'Kosten dieser Charge'),table([{label:'Beschreibung',key:'description'},{label:'Betrag',numeric:true,cell:e=>money(e.amount_cents)},{label:'',cell:e=>button('Öffnen',()=>showExpense(e.id),'text-button')}],related),
    linkedDocuments('batch',id)
  ]);
  openDialog(batch.name,content,'PRODUKTIONSCHARGE');
}
function showContact(id) {
  const contact=state.contacts.find(c=>c.id===id);if(!contact)return;
  const sales=active(state.sales).filter(s=>s.contact_id===id);
  const saleIds=new Set(sales.map(s=>s.id));
  const payments=active(state.payments).filter(p=>saleIds.has(p.sale_id));
  const gifts=active(state.movements).filter(m=>m.contact_id===id&&m.kind==='gift');
  const revenue=sales.reduce((sum,s)=>sum+Number(s.total_cents),0);
  const paid=payments.reduce((sum,p)=>sum+Number(p.amount_cents),0);
  const received=sales.filter(s=>s.delivered).reduce((sum,s)=>sum+Number(s.quantity),0)+gifts.reduce((sum,g)=>sum+Number(g.quantity),0);
  const timeline=[...sales.map(s=>({date:s.sold_on,kind:'Verkauf',game:s.game_id,quantity:s.quantity,amount:s.total_cents,note:s.invoice_number,open:()=>showSale(s.id)})),...gifts.map(g=>({date:g.moved_on,kind:'Geschenk',game:g.game_id,quantity:g.quantity,amount:null,note:g.note})),...payments.map(p=>({date:p.paid_on,kind:'Zahlung erhalten',quantity:null,amount:p.amount_cents,note:nameOf('accounts',p.account_id)}))].sort((a,b)=>String(b.date).localeCompare(a.date));
  const content=el('div',{class:'dialog-detail'},[
    tag(contactTypes[contact.type]||contact.type),
    facts([['Spiele erhalten',count(received)],['Verkaufsgeld erhalten',money(paid)],['Noch offen',money(revenue-paid)]]),
    el('div',{class:'detail-actions'},[button('+ Verkauf',()=>showEntry('sale',{contact_id:id})),button('+ Geschenk',()=>showEntry('movement',{contact_id:id,kind:'gift'}),'button secondary'),button('Kontakt bearbeiten',()=>showEntry('contact',contact,id),'text-button')]),
    el('h3',{class:'detail-heading'},'Gemeinsamer Verlauf'),
    table([{label:'Datum',cell:r=>dateText(r.date)},{label:'Art',key:'kind'},{label:'Spiel / Notiz',cell:r=>el('span',{},[r.game?nameOf('games',r.game):'—',el('small',{class:'cell-note'},r.note||'')])},{label:'Stück',numeric:true,cell:r=>r.quantity===null?'—':count(r.quantity)},{label:'Betrag',numeric:true,cell:r=>r.amount===null?'—':money(r.amount)},{label:'',cell:r=>r.open?button('Öffnen',r.open,'text-button'):null}],timeline,'Noch keine Abgaben oder Zahlungen für diesen Kontakt.')
  ]);
  openDialog(contact.name,content,'KONTAKTVERLAUF');
}
function showVoid(kind,id) {
  const form=el('form',{class:'entry-form'});
  const reason=el('textarea',{required:true,maxlength:1000,rows:3,id:'void-reason',placeholder:'Was wird korrigiert?'});
  const error=el('p',{class:'form-error',role:'alert'});
  const save=el('button',{class:'button danger',type:'submit'},'Jetzt stornieren');
  form.append(notice('Der Eintrag bleibt im Änderungsverlauf erhalten. Zugehörige Vorgänge können eine Stornierung verhindern; der Server prüft das vor dem Speichern.','warning'),el('label',{for:'void-reason'},['Grund der Stornierung *',reason]),error,el('div',{class:'form-actions'},[button('Abbrechen',closeDialog,'button secondary'),save]));
  form.addEventListener('submit',async event=>{
    event.preventDefault();save.disabled=true;error.textContent='';
    try{await mutate({action:'void',kind,id,reason:reason.value.trim()});$('#entry-dialog').close();toast('Eintrag storniert.');}catch(e){error.textContent=e.message;save.disabled=false;}
  });
  openDialog('Eintrag stornieren',form,'NACHVOLLZIEHBARE KORREKTUR');
}
function showDeliver(id) {
  const sale=state.sales.find(s=>s.id===id);if(!sale)return;
  const form=el('form',{class:'entry-form'});const error=el('p',{class:'form-error',role:'alert'});const save=el('button',{class:'button',type:'submit'},'Übergabe bestätigen');
  form.append(el('p',{},`${count(sale.quantity)} Exemplare ${nameOf('games',sale.game_id)} an ${nameOf('contacts',sale.contact_id)} übergeben?`),notice(`Die Menge wird vom Lagerort «${nameOf('locations',sale.location_id)}» abgezogen. Der Server prüft den verfügbaren Bestand.`),error,el('div',{class:'form-actions'},[button('Abbrechen',closeDialog,'button secondary'),save]));
  form.addEventListener('submit',async event=>{event.preventDefault();save.disabled=true;try{await mutate({action:'deliver',id});$('#entry-dialog').close();toast('Übergabe erfasst.');}catch(e){error.textContent=e.message;save.disabled=false;}});
  openDialog('Spiele übergeben',form,'LIEFERUNG BESTÄTIGEN');
}

async function validateReceipt(file) {
  if(!file.size||file.size>3*1024*1024)throw new Error(`«${file.name}»: Bitte eine nicht leere Datei mit maximal 3 MB auswählen.`);
  if(file.name.length>200)throw new Error('Bitte den Dateinamen auf höchstens 200 Zeichen kürzen.');
  const types={pdf:'application/pdf',jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp'};
  const extension=file.name.split('.').pop().toLowerCase();const mime=file.type||types[extension];
  if(!types[extension]||!Object.values(types).includes(mime))throw new Error(`«${file.name}»: Erlaubt sind PDF, JPG, PNG und WebP.`);
  const header=new Uint8Array(await file.slice(0,12).arrayBuffer());
  const starts=bytes=>bytes.every((value,index)=>header[index]===value);
  const valid=mime==='application/pdf'?starts([37,80,68,70,45]):mime==='image/jpeg'?starts([255,216,255]):mime==='image/png'?starts([137,80,78,71,13,10,26,10]):starts([82,73,70,70])&&[87,69,66,80].every((value,index)=>header[index+8]===value);
  if(!valid)throw new Error(`«${file.name}»: Dateiinhalt und Dateityp passen nicht zusammen.`);
  return mime;
}
async function prepareReceipt(file) {
  const mime=await validateReceipt(file);
  const base64=await new Promise((resolve,reject)=>{
    const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);
    reader.onerror=()=>reject(new Error('Die Datei konnte nicht gelesen werden.'));reader.readAsDataURL(file);
  });
  return {name:file.name,mime,base64};
}
function showUpload(defaultKind='expense',defaultId='') {
  const choices={expense:active(state.expenses),sale:active(state.sales),batch:active(state.batches)};
  if(!Object.values(choices).some(rows=>rows.length)) {toast('Bitte zuerst eine Ausgabe, einen Verkauf oder eine Produktionscharge erfassen.');return;}
  const form=el('form',{class:'entry-form'});const error=el('p',{class:'form-error',role:'alert'});
  const kind=el('select',{id:'upload-kind'},[['expense','Ausgabe'],['sale','Verkauf'],['batch','Produktionscharge']].map(([value,label])=>el('option',{value},label)));
  const entity=el('select',{id:'upload-entity',required:true});
  const file=el('input',{id:'upload-file',type:'file',accept:'.pdf,.jpg,.jpeg,.png,.webp',required:true,multiple:true});
  const save=el('button',{class:'button',type:'submit'},'Belege sicher hochladen');
  const progress={saved:true};let queue=null;
  function refreshEntities(){entity.replaceChildren(el('option',{value:''},'Bitte auswählen …'),...choices[kind.value].map(row=>el('option',{value:row.id},displayEntity(kind.value,row.id))));}
  kind.value=choices[defaultKind]?.length?defaultKind:Object.keys(choices).find(key=>choices[key].length);refreshEntities();if(defaultId)entity.value=defaultId;
  kind.addEventListener('change',refreshEntities);
  form.append(el('div',{class:'form-fields'},[el('label',{},['Zuordnen zu',kind]),el('label',{},['Eintrag *',entity]),el('div',{class:'form-field full'},el('label',{},['Dateien *',file]))]),notice('Mehrere Dateien gleichzeitig auswählen. Private Speicherung · PDF, JPG, PNG oder WebP · maximal 3 MB pro Datei.'),error,el('div',{class:'form-actions'},[button('Abbrechen',closeDialog,'button secondary'),save]));
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(save.disabled)return;save.disabled=true;error.textContent='';
    try{
      if(!queue){
        const selected=Array.from(file.files);if(!selected.length)throw new Error('Bitte mindestens eine Datei auswählen.');
        file.disabled=kind.disabled=entity.disabled=true;
        for(const item of selected)await validateReceipt(item);
        queue=selected.map(item=>({file:item,request_id:crypto.randomUUID(),entity_kind:kind.value,entity_id:entity.value}));
      }
      if(!form.isConnected||!$('#entry-dialog').open||!state)return;
      if(busy)throw new Error('Ein Eintrag wird gerade gespeichert. Bitte kurz warten.');
      file.disabled=kind.disabled=entity.disabled=true;busy=true;
      try{
        await saveEntryWithReceipt(progress,async()=>{},queue.map((item,index)=>async()=>{
          save.textContent=`Beleg ${index+1} von ${queue.length} wird hochgeladen …`;
          const attachment=await prepareReceipt(item.file);
          await api({action:'upload',entity_kind:item.entity_kind,entity_id:item.entity_id,request_id:item.request_id,...attachment});
        }));
      }finally{try{await loadState();}finally{busy=false;}}
      if(!form.isConnected||!$('#entry-dialog').open)return;
      $('#entry-dialog').close();toast(`${queue.length} ${queue.length===1?'Beleg':'Belege'} hochgeladen.`);
    }catch(e){
      error.textContent=(queue?`Das Speichern ist für ${progress.completedUploads?.length||0} von ${queue.length} Belegen bestätigt. Beim erneuten Versuch werden bereits gespeicherte Belege nicht doppelt angelegt. `:'')+e.message;
      if(!queue)file.disabled=kind.disabled=entity.disabled=false;
      save.disabled=false;save.textContent=queue?'Fehlende Belege hochladen':'Belege sicher hochladen';
    }
  });
  openDialog('Belege hochladen',form,'PRIVATE DOKUMENTE');
}
async function fetchDocument(doc) {
  const session=await requireSession();
  const response=await fetch(`/api/intern?action=document&id=${encodeURIComponent(doc.id)}`,{headers:{Authorization:`Bearer ${session.access_token}`},cache:'no-store'});
  if(!response.ok)throw new Error('Der Beleg konnte nicht geladen werden. Bitte erneut anmelden und nochmals versuchen.');
  return response.blob();
}
function clearPreview() {
  previewGeneration++;
  previewCleanup?.();previewCleanup=null;
  if(previewUrl){URL.revokeObjectURL(previewUrl);previewUrl=null;}
  $('#entry-dialog').classList.remove('preview-dialog');
}
async function previewDocument(doc) {
  const pane=el('div',{class:'document-preview',role:'status'},'Vorschau wird geladen …');
  const content=el('div',{class:'dialog-detail'},[pane,button('Herunterladen',()=>downloadDocument(doc),'button secondary small')]);
  openDialog(doc.name,content,'BELEGVORSCHAU');$('#entry-dialog').classList.add('preview-dialog');
  const own=previewGeneration;
  try{
    const blob=await fetchDocument(doc);
    if(own!==previewGeneration||!$('#entry-dialog').open||!state)return;
    if(!['application/pdf','image/jpeg','image/png','image/webp'].includes(doc.mime))throw new Error('Für diesen Dateityp gibt es keine Vorschau.');
    pane.removeAttribute('role');
    if(doc.mime==='application/pdf'){
      const {renderPdfPreview}=await import('/intern/pdf-preview.bundle.js');
      const data=new Uint8Array(await blob.arrayBuffer());
      if(own!==previewGeneration||!$('#entry-dialog').open||!state)return;
      previewCleanup=renderPdfPreview(pane,data,()=>own===previewGeneration&&!!state);
    }else{
      previewUrl=URL.createObjectURL(new Blob([blob],{type:doc.mime}));
      pane.replaceChildren(el('img',{src:previewUrl,alt:doc.name,class:'preview-image'}));
    }
  }catch(e){if(own===previewGeneration)pane.textContent=e.message;}
}
async function downloadDocument(doc) {
  try{status('Beleg wird geladen …');downloadBlob(await fetchDocument(doc),doc.name);status();}
  catch(error){status(error.message,true);}
}

function downloadBlob(blob,name) {
  const url=URL.createObjectURL(blob);const link=el('a',{href:url,download:name});document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
}
function exportJSON() {
  const data={exportiert_am:new Date().toISOString(),waehrung:'CHF',...Object.fromEntries(lists.map(list=>[list,state[list]]))};
  downloadBlob(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}),`Spielhafen-Datensicherung-${today()}.json`);
}
function csvCell(value) {
  let text=String(value??'');
  // Verhindert, dass Namen oder Notizen beim Öffnen als Tabellenformeln laufen.
  if(/^[\s]*[=+@\-\t\r]/.test(text)&&!/^[-+]?\d+(\.\d+)?$/.test(text))text="'"+text;
  return '"'+text.replaceAll('"','""')+'"';
}
function exportCSV(kind) {
  let rows;
  if(kind==='sales')rows=[['Datum','Kontakt','Spiel','Stückzahl','Stückpreis CHF','Verkaufsbetrag CHF','Erhalten CHF','Offen CHF','Übergeben','Rechnungsnummer'],...saleRows().map(s=>[s.sold_on,nameOf('contacts',s.contact_id),nameOf('games',s.game_id),s.quantity,(s.unit_price_cents/100).toFixed(2),(s.total_cents/100).toFixed(2),((saleBalance(s.id)?.paid_cents||0)/100).toFixed(2),((saleBalance(s.id)?.open_cents??s.total_cents)/100).toFixed(2),s.delivered?'Ja':'Nein',s.invoice_number||''])];
  else if(kind==='expenses')rows=[['Datum','Beschreibung','Kategorien','Spiel','Charge','Betrag CHF','Bezahlt CHF','Offen CHF'],...expenseRows().map(e=>[e.incurred_on,e.description,categoryNames(e),e.game_id?nameOf('games',e.game_id):'Allgemeiner Verlag',e.batch_id?nameOf('batches',e.batch_id):'',(e.amount_cents/100).toFixed(2),((expenseBalance(e.id)?.paid_cents||0)/100).toFixed(2),((expenseBalance(e.id)?.open_cents??e.amount_cents)/100).toFixed(2)])];
  else rows=[['Spiel','Charge','Lagerort','Stückzahl'],...(state.summary.stock||[]).map(s=>[nameOf('games',s.game_id),nameOf('batches',s.batch_id),nameOf('locations',s.location_id),s.quantity])];
  downloadBlob(new Blob(['\uFEFF'+rows.map(row=>row.map(csvCell).join(';')).join('\r\n')],{type:'text/csv;charset=utf-8'}),`Spielhafen-${kind}-${today()}.csv`);
}

function closeMenu() {$('#sidebar').classList.remove('open');$('#sidebar-shade').hidden=true;$('#menu-button').setAttribute('aria-expanded','false');}
function hidePrivateApp() {
  clearPreview();
  ++requestNumber;state=null;busy=false;
  $('#app').hidden=true;$('#login').hidden=false;$('#view-content').replaceChildren();
  if($('#entry-dialog').open)$('#entry-dialog').close();$('#dialog-content').replaceChildren();
  $('#toast').hidden=true;closeMenu();
}
function lockApp() { hidePrivateApp();renderAuth($('#login'),startApp); }
async function startApp() {
  $('#login').hidden=true;$('#app').hidden=false;
  $('#view-content').replaceChildren(el('div',{class:'loading-skeleton'},'Gemeinsame Verlagsdaten werden geladen …'));
  await loadState();
}
$('#section-nav').replaceChildren(...views.map(([id,iconName,label])=>{const b=button('',()=>selectView(id),'nav-item');b.dataset.view=id;b.append(el('span',{class:'nav-symbol','aria-hidden':'true'},navIcon(iconName)),el('span',{},label));return b;}));
$('#menu-button').addEventListener('click',()=>{const open=!$('#sidebar').classList.contains('open');$('#sidebar').classList.toggle('open',open);$('#sidebar-shade').hidden=!open;$('#menu-button').setAttribute('aria-expanded',String(open));});
$('#sidebar-shade').addEventListener('click',closeMenu);
$('#dialog-close').addEventListener('click',closeDialog);
$('#entry-dialog').addEventListener('cancel',event=>{if(busy)event.preventDefault();else clearPreview();});
$('#entry-dialog').addEventListener('close',()=>{if(!$('#entry-dialog').open)clearPreview();});

$('#logout-button').addEventListener('click',async()=>{try{await signOut();}catch(e){status(e.message,true);}});
$('#game-filter').addEventListener('change',event=>{filters.game_id=event.target.value;loadState();});
for(const key of ['from','to'])$(`#${key}-filter`).addEventListener('change',event=>{filters[key]=event.target.value;if(filters.from&&filters.to&&filters.from>filters.to){status('Das Anfangsdatum muss vor dem Enddatum liegen.',true);return;}loadState();});
$('#reset-filters').addEventListener('click',()=>{for(const key of Object.keys(filters))filters[key]='';$('#from-filter').value='';$('#to-filter').value='';$('#game-filter').value='';loadState();});
window.addEventListener('intern:locked',hidePrivateApp);
window.addEventListener('intern:signed-out',lockApp);
window.addEventListener('intern:auth-required',lockApp);
document.addEventListener('keydown',event=>{if(event.key==='Escape')closeMenu();});
renderAuth($('#login'),startApp);
