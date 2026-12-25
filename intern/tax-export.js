import {strToU8} from 'fflate';
const francs=value=>Number(value||0)/100;
export function taxTables(r) {
  return {
    'Verkaeufe':[['Datum','Kontakt','Spiel','Stück','Rechnungsnummer','Umsatz CHF','Offen am Stichtag CHF'],...r.income.map(x=>[x.sold_on,x.contact,x.game,x.quantity,x.invoice_number,francs(x.total_cents),francs(x.open_cents)])],
    'Ausgaben':[['Datum','Beschreibung','Kategorien','Spiel','Betrag CHF','Bezahlt am Stichtag CHF'],...r.costs.map(x=>[x.incurred_on,x.description,x.categories,x.game,francs(x.amount_cents),francs(x.paid_cents)])],
    'Zahlungen':[['Datum','Art','Beschreibung','Konto / Person','Betrag CHF'],...r.cash.map(x=>[x.date,x.type,x.description,x.account,francs(x.amount_cents)])],
    'Lagerbestand':[['Spiel','Charge','Ort','Stück','Kalkulierter Lagerwert CHF'],...r.stock.map(x=>[x.game,x.batch,x.location,x.quantity,francs(x.estimated_value_cents)])],
    'Offene_Kundenbetraege':[['Kontakt','Verkaufs-ID','Offen CHF'],...r.open_customers.map(x=>[x.contact,x.sale_id,francs(x.open_cents)])],
    'Offene_Rechnungen':[['Beschreibung','Ausgaben-ID','Offen CHF'],...r.open_bills.map(x=>[x.description,x.expense_id,francs(x.open_cents)])],
    'Personenverrechnung':[['Person','Auslagen CHF','Verkaufsgeld CHF','Saldo CHF'],...r.person_balances.map(x=>[x.name,francs(x.paid_expenses_cents),francs(x.received_sales_cents),francs(x.balance_cents)])],
    'Einlagen_Entnahmen_Rueckzahlungen':[['Datum','Art','Von','An','Betrag CHF','Notiz'],...r.money_movements.map(x=>[x.transferred_on,x.kind,x.from,x.to,francs(x.amount_cents),x.note])],
    'Geschenke_Eigenbedarf_Schaden':[['Datum','Art','Spiel','Stück','Kontakt','Notiz'],...r.distributions.map(x=>[x.moved_on,x.kind,x.game,x.quantity,x.contact,x.note])],
    'Belegverzeichnis':[['Dateiname','Art','Zuordnung','Dateityp','Dateigrösse'],...r.documents.map(x=>[x.name,x.entity_kind,x.entity_id,x.mime,x.size])]
  };
}
function csvCell(value){let text=String(value??'');if(typeof value==='string'&&/^[\s]*[=+@\-]/.test(text))text="'"+text;return '"'+text.replaceAll('"','""')+'"';}
function escape(value){return String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
export function taxHtml(r) {
  const money=n=>new Intl.NumberFormat('de-CH',{style:'currency',currency:'CHF'}).format(francs(n));
  const sections=Object.entries(taxTables(r)).map(([name,rows])=>`<h2>${escape(name.replaceAll('_',' '))}</h2><table><thead><tr>${rows[0].map(x=>`<th>${escape(x)}</th>`).join('')}</tr></thead><tbody>${rows.slice(1).map(row=>`<tr>${row.map(x=>`<td>${escape(x)}</td>`).join('')}</tr>`).join('')||'<tr><td>Keine Einträge</td></tr>'}</tbody></table>`).join('');
  return `<!doctype html><html lang="de-CH"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Spielhafen – Jahresunterlagen ${r.year}</title><style>body{font:14px/1.5 system-ui,sans-serif;margin:35px;color:#25334c}h1,h2{color:#243c79}h2{margin-top:28px;font-size:18px}table{border-collapse:collapse;width:100%;font-size:11px;overflow-wrap:anywhere}td,th{border:1px solid #dce1e8;text-align:left;padding:7px}th{background:#e6edf4}li{margin-bottom:5px}@media print{body{margin:0;font-size:11px}tr{break-inside:avoid}h2{break-after:avoid}table{font-size:9px}}</style><h1>Spielhafen – Jahresunterlagen ${r.year}</h1><p>Zeitraum: ${escape(r.from)} bis ${escape(r.to)}. ${r.year_complete?'Jahresübersicht':'Laufendes Jahr – noch kein Jahresabschluss'}.</p><p>Umsatz: ${money(r.totals.revenue_cents)} · Erfasste Ausgaben: ${money(r.totals.expenses_cents)} · Kalkulierter Gewinn / Verlust: ${money(r.estimated_annual_result_cents)}</p><p>Zahlungseingänge: ${money(r.totals.received_cents)} · Bezahlte Ausgaben: ${money(r.totals.paid_expenses_cents)} · Zahlungsüberschuss: ${money(r.totals.cash_surplus_cents)}</p><p>Lagerwert Anfang: ${money(r.opening_inventory_cents)} · Lagerwert Stichtag: ${money(r.totals.inventory_cost_cents)}</p><p>Vereinbarte interne Ergebnisaufteilung: ${r.profit_shares.map(x=>`${escape(x.name)} ${x.percent}%: ${money(x.estimated_result_cents)}`).join(' · ')}</p><ul>${r.notes.map(x=>`<li>${escape(x)}</li>`).join('')}</ul>${sections}<h2>Noch vorzubereiten</h2><p>Konten- und Kassenbestände, weitere Vermögenswerte und Schulden sowie persönliche Abgrenzungen ergänzen. ${r.expenses_without_documents.length} Ausgaben ohne hinterlegten Beleg prüfen. Originalbelege und Zahlungsnachweise separat sichern.</p><p>Informationen: Steuerverwaltung Basel-Stadt, <a href="https://www.bs.ch/ls/node/13683">Steuererklärung natürliche Personen</a>.</p></html>`;
}
export function taxFiles(r) {
  const files={'Jahresuebersicht.html':strToU8(taxHtml(r)),'Jahresdaten.json':strToU8(JSON.stringify(r,null,2))};
  for(const [name,rows] of Object.entries(taxTables(r)))files[name+'.csv']=strToU8('\uFEFF'+rows.map(row=>row.map(csvCell).join(';')).join('\r\n'));
  return files;
}
