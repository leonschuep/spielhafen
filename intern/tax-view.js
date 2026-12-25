import {zipSync} from 'fflate';
import {taxFiles,taxHtml} from './tax-export.js';
const currentYear=()=>Number(new Intl.DateTimeFormat('en',{year:'numeric',timeZone:'Europe/Zurich'}).format(new Date()));
let selectedYear=currentYear(),generation=0;
export async function renderTaxSection(container,ctx) {
  const {el,button,panel,table,money,count,dateText,api,downloadBlob,previewDocument,fetchDocument,showExpense,showSale,state}=ctx;
  const own=++generation,visible=()=>container.isConnected&&own===generation;
  const year=el('select',{'aria-label':'Steuerjahr'});
  const dates=[...state.sales.map(x=>x.sold_on),...state.expenses.map(x=>x.incurred_on),...state.batches.map(x=>x.produced_on),...state.payments.map(x=>x.paid_on),...state.expense_payments.map(x=>x.paid_on),...state.transfers.map(x=>x.transferred_on),...state.movements.map(x=>x.moved_on)].filter(Boolean);
  const current=currentYear(),first=Math.max(2000,Math.min(current,...dates.map(d=>Number(d.slice(0,4)))));
  if(selectedYear<first||selectedYear>current)selectedYear=current;
  for(let y=current;y>=first;y--)year.append(el('option',{value:y},String(y)));year.value=selectedYear;
  year.addEventListener('change',()=>{selectedYear=Number(year.value);void renderTaxSection(container,ctx);});
  const loading=el('p',{class:'app-status',role:'status'},'Jahresunterlagen werden geladen …');
  container.replaceChildren(el('div',{class:'view-actions no-print'},el('label',{},['Steuerjahr',year])),loading);
  try{
    const r=await api(null,{action:'tax',year:selectedYear});if(!visible())return;
    loading.remove();
    const notice=el('p',{class:'notice'},'Vorbereitung für eure persönlichen Steuerunterlagen. Lagerbewertung, Abgrenzungen und die persönliche Deklaration vor dem Einreichen prüfen.');
    const heading=el('h2',{},`Jahresübersicht ${r.year}`);
    const period=el('p',{class:'panel-intro'},`${dateText(r.from)} bis ${dateText(r.to)}${r.year_complete?'':' · laufendes Jahr'}`);
    const output=el('div',{class:'tax-report'},[heading,period,notice]);
    const error=el('p',{class:'form-error',role:'status'});
    const csv=button('Jahresdaten als ZIP',()=>{const files=taxFiles(r);downloadBlob(new Blob([zipSync(files,{level:0})],{type:'application/zip'}),`Spielhafen-${r.year}-Jahresdaten.zip`);},'button secondary');
    const html=button('Jahresübersicht / Drucken',()=>downloadBlob(new Blob([taxHtml(r)],{type:'text/html;charset=utf-8'}),`Spielhafen-${r.year}-Jahresuebersicht.html`),'button secondary');
    const full=button('Jahrespaket mit Belegen',async()=>{
      if(full.disabled)return;full.disabled=true;error.textContent='';
      try{
        if(r.documents.reduce((n,d)=>n+d.size,0)>100*1024*1024)throw new Error('Mehr als 100 MB Belege. Bitte Jahresdaten exportieren und die Belege separat sichern.');
        const files=taxFiles(r);let index=0;
        for(const doc of r.documents){full.textContent=`Belege laden ${++index}/${r.documents.length} …`;const blob=await fetchDocument(doc);if(!visible())return;const clean=doc.name.replace(/[\\/\u0000-\u001f<>:"|?*]/g,'_').replace(/^\.+/,'');const ext={'application/pdf':'.pdf','image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp'}[doc.mime]||'';const safe=clean.toLowerCase().endsWith(ext)?clean:clean+ext;files[`Belege/${doc.id.slice(0,8)}_${safe}`]=new Uint8Array(await blob.arrayBuffer());}
        if(!visible())return;downloadBlob(new Blob([zipSync(files,{level:0})],{type:'application/zip'}),`Spielhafen-${r.year}-Jahrespaket.zip`);
      }catch(e){if(visible())error.textContent=e.message;}finally{if(visible()){full.disabled=false;full.textContent='Jahrespaket mit Belegen';}}
    });
    output.append(el('div',{class:'view-actions no-print'},[csv,html,full]),error);
    const card=(label,value)=>el('article',{class:'metric'},[el('p',{class:'metric-label'},label),el('p',{class:'metric-value'},money(value))]);
    output.append(el('div',{class:'metric-grid'},[card('Verkaufsumsatz',r.totals.revenue_cents),card('Erfasste Ausgaben',r.totals.expenses_cents),card('Kalkulierter Gewinn / Verlust',r.estimated_annual_result_cents),card('Kundenzahlungen erhalten',r.totals.received_cents),card('Ausgaben bezahlt',r.totals.paid_expenses_cents),card('Zahlungsüberschuss',r.totals.cash_surplus_cents)]));
    output.append(panel('Vereinbarte Aufteilung 50 / 50','Rechnerische Vorbereitung, keine Berechnung der persönlichen Steuer.',[table([{label:'Person',key:'name'},{label:'Anteil',cell:x=>x.percent+' %'},{label:'Rechnerisches Ergebnis',numeric:true,cell:x=>money(x.estimated_result_cents)}],r.profit_shares)]));
    output.append(panel('Verkäufe / Einnahmen','Rechnungsbeträge nach Verkaufsdatum.',[table([{label:'Datum',cell:x=>dateText(x.sold_on)},{label:'Kontakt',key:'contact'},{label:'Spiel',key:'game'},{label:'Umsatz',numeric:true,cell:x=>money(x.total_cents)},{label:'Offen',numeric:true,cell:x=>money(x.open_cents)},{label:'',cell:x=>button('Öffnen',()=>showSale(x.id),'text-button')}],r.income)]));
    output.append(panel('Ausgaben','Jede Ausgabe wird einmal gezählt, auch bei mehreren Kategorien.',[table([{label:'Datum',cell:x=>dateText(x.incurred_on)},{label:'Beschreibung',key:'description'},{label:'Kategorien',key:'categories'},{label:'Betrag',numeric:true,cell:x=>money(x.amount_cents)},{label:'',cell:x=>button('Öffnen',()=>showExpense(x.id),'text-button')}],r.costs)]));
    output.append(panel('Tatsächliche Zahlungen','Enthält auch Zahlungen für Rechnungen aus einem anderen Jahr.',[table([{label:'Datum',cell:x=>dateText(x.date)},{label:'Art',key:'type'},{label:'Beschreibung',key:'description'},{label:'Konto / Person',key:'account'},{label:'Betrag',numeric:true,cell:x=>money(x.amount_cents)}],r.cash)]));
    output.append(panel('Lagerbestand und offene Posten',`Kalkulierter Lagerwert Anfang: ${money(r.opening_inventory_cents)} · am Stichtag: ${money(r.totals.inventory_cost_cents)}.`,[table([{label:'Spiel',key:'game'},{label:'Ort',key:'location'},{label:'Stück',numeric:true,cell:x=>count(x.quantity)},{label:'Kalkulierter Wert',numeric:true,cell:x=>money(x.estimated_value_cents)}],r.stock),el('p',{class:'panel-intro'},`Offene Kundenbeträge: ${money(r.totals.open_receivables_cents)} · offene Rechnungen: ${money(r.totals.open_payables_cents)}`)]));
    output.append(panel('Private Vorleistungen und Verrechnung','Saldo zum Stichtag: positiv = der Verlag schuldet der Person Geld.',[table([{label:'Person',key:'name'},{label:'Ausgaben bezahlt',numeric:true,cell:x=>money(x.paid_expenses_cents)},{label:'Verkaufsgeld erhalten',numeric:true,cell:x=>money(x.received_sales_cents)},{label:'Saldo',numeric:true,cell:x=>money(x.balance_cents)}],r.person_balances),table([{label:'Datum',cell:x=>dateText(x.transferred_on)},{label:'Art',cell:x=>({settlement:'Rückzahlung / Verrechnung',deposit:'Einlage',withdrawal:'Entnahme'}[x.kind]||x.kind)},{label:'Von',key:'from'},{label:'An',key:'to'},{label:'Betrag',numeric:true,cell:x=>money(x.amount_cents)}],r.money_movements)]));
    output.append(panel('Belege und Vollständigkeit',`${r.documents.length} zugehörige Belege · ${r.expenses_without_documents.length} Ausgaben ohne hinterlegten Beleg · ${r.retailer_sales_without_documents.length} Händlerverkäufe ohne Rechnungsbeleg.`,[table([{label:'Rechnung / Datei',key:'name'},{label:'',cell:x=>button('Vorschau',()=>previewDocument(x),'text-button')}],r.documents),...(r.expenses_without_documents.length?[el('h3',{class:'detail-heading'},'Ausgaben ohne Beleg'),table([{label:'Beschreibung',key:'description'},{label:'Betrag',numeric:true,cell:x=>money(x.amount_cents)},{label:'',cell:x=>button('Beleg ergänzen',()=>showExpense(x.id),'text-button')}],r.expenses_without_documents)]:[])]));
    if(r.retailer_sales_without_documents.length)output.append(panel('Händlerrechnungen ergänzen','',[table([{label:'Händler',key:'contact'},{label:'Betrag',numeric:true,cell:x=>money(x.amount_cents)},{label:'',cell:x=>button('Rechnung ergänzen',()=>showSale(x.id),'text-button')}],r.retailer_sales_without_documents)]));
    const checklist=['Bank- und Kassenbestände zum Stichtag mit Kontoauszügen ergänzen.','Lagerbestand zählen und die Bewertung prüfen; Eigenbedarf und Geschenke kontrollieren.','Originalrechnungen, CHF-Zahlungsnachweise und Import-/Zollunterlagen sichern.','AHV/Selbständigkeit, weitere Vermögenswerte und Schulden sowie persönliche Abgrenzungen klären.','Jahresunterlagen und vereinbarte Gewinnaufteilung vor der persönlichen Steuererklärung prüfen.'];
    if(r.totals.provisional_costs)checklist.unshift('Bei mindestens einer Charge sind die Kosten noch als vorläufig markiert.');
    output.append(panel('Noch prüfen / ergänzen','',[el('ul',{class:'tax-checklist'},checklist.map(text=>el('li',{},text))),el('a',{href:'https://www.bs.ch/ls/node/13683',target:'_blank',rel:'noopener noreferrer'},'Offizielle Informationen Basel-Stadt ↗')]));
    container.append(output);
  }catch(e){if(visible())loading.textContent=e.message||'Die Jahresunterlagen konnten nicht geladen werden.';}
}
