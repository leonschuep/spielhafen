const { createClient } = require('@supabase/supabase-js');
const { randomUUID, createHash } = require('node:crypto');
const { getPool } = require('./database.cjs');
const { summarize } = require('./summary.cjs');
// Ausschliesslich der Integrationstest darf einen fest benannten, getrennten Bereich nutzen.
const SCHEMA = process.env.INTERN_TEST_SCHEMA === 'spielhafen_internal_test' ? 'spielhafen_internal_test' : 'spielhafen_internal';
const TABLES = ['games','batches','locations','contacts','accounts','categories','sales','movements','payments','expenses','expense_payments','transfers','documents'];
const KINDS = { game:'games', batch:'batches', location:'locations', contact:'contacts', account:'accounts', category:'categories', sale:'sales', movement:'movements', payment:'payments', expense:'expenses', expense_payment:'expense_payments', transfer:'transfers' };
class InputError extends Error { constructor(message, status=400) { super(message); this.status=status; } }
function ensure(condition, message, status) { if (!condition) throw new InputError(message, status); }
function uuid(value, optional=false) { if (optional && !value) return null; ensure(typeof value==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value), 'Ungültiger Datensatz.'); return value; }
function text(value, label, max=2000, optional=false) { if (optional && (value===undefined || value===null)) return ''; ensure(typeof value==='string' && value.trim().length<=max && (optional || value.trim().length>0), `${label} fehlt oder ist zu lang.`); return value.trim(); }
function number(value, label, min=0, max=10000000000) { ensure(Number.isSafeInteger(value) && value>=min && value<=max, `${label} ist ungültig.`); return value; }
function date(value, optional=false) {
  if (optional && !value) return null;
  const parsed = typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value+'T12:00:00Z') : null;
  ensure(parsed && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0,10)===value, 'Bitte ein gültiges Datum angeben.');
  return value;
}
function choice(value, allowed) { ensure(allowed.includes(value), 'Ungültige Auswahl.'); return value; }
let authClient, storageClient;
function auth() { return authClient ||= createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {auth:{persistSession:false,autoRefreshToken:false}}); }
function storage() { return storageClient ||= createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY, {auth:{persistSession:false,autoRefreshToken:false}}); }
async function authenticate(req) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i,'');
  ensure(token && token.length<12000, 'Bitte anmelden.', 401);
  const { data, error } = await auth().auth.getClaims(token);
  ensure(!error && data?.claims?.sub, 'Die Sitzung ist abgelaufen. Bitte erneut anmelden.', 401);
  ensure(data.claims.aal==='aal2', 'Bitte den Authenticator-Code bestätigen.', 403);
  const member = await getPool().query(`select 1 from ${SCHEMA}.members where user_id=$1`, [uuid(data.claims.sub)]);
  ensure(member.rowCount===1, 'Dieses Konto ist für Spielhafen Intern nicht freigegeben.', 403);
  return data.claims.sub;
}
async function state(db, filter={}) {
  // Ein Datenbank-Aufruf statt einer langen Folge einzelner Netzwerkanfragen.
  // Tabellen und Schema stammen ausschliesslich aus den festen Listen oben.
  const fields=TABLES.map(table=>`(select coalesce(jsonb_agg(t order by t.created_at desc),'[]'::jsonb) from ${SCHEMA}.${table} t) as ${table}`);
  fields.push(`(select coalesce(jsonb_agg(a order by a.created_at desc),'[]'::jsonb) from (select id,user_id,action,kind,entity_id,reason,created_at from ${SCHEMA}.audit order by created_at desc limit 100) a) as audit`);
  const result=(await db.query(`select ${fields.join(',')}`)).rows[0];
  result.summary = summarize(result, filter);
  result.summary.current_account_balances = summarize(result).account_balances;
  return result;
}
async function row(db, table, id) {
  const r=await db.query(`select * from ${SCHEMA}.${table} where id=$1`, [uuid(id)]);
  ensure(r.rowCount && !r.rows[0].voided_at, 'Der gewählte Eintrag ist nicht mehr verfügbar.');
  return r.rows[0];
}
async function insert(db, table, data) {
  const keys=Object.keys(data); const values=Object.values(data);
  return (await db.query(`insert into ${SCHEMA}.${table} (${keys.join(',')}) values (${keys.map((_,i)=>'$'+(i+1)).join(',')}) returning *`, values)).rows[0];
}
async function audit(db,user,action,kind,id,before,after,reason=null) {
  await db.query(`insert into ${SCHEMA}.audit(user_id,action,kind,entity_id,before_data,after_data,reason) values($1,$2,$3,$4,$5,$6,$7)`,[user,action,kind,id,before?JSON.stringify(before):null,after?JSON.stringify(after):null,reason]);
}
function today() { return new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Zurich'}).format(new Date()); }
async function available(db,batchId,locationId,exceptSale=null) {
  const s=await state(db);
  return availableIn(s,batchId,locationId,exceptSale);
}
function availableIn(s,batchId,locationId,exceptSale=null) {
  const physical=s.summary.stock.find(x=>x.batch_id===batchId && x.location_id===locationId)?.quantity || 0;
  const reserved=s.sales.filter(x=>!x.voided_at && !x.delivered && x.batch_id===batchId && x.location_id===locationId && x.id!==exceptSale).reduce((n,x)=>n+x.quantity,0);
  return physical-reserved;
}
async function checkBatch(db,p) {
  const batch=await row(db,'batches',p.batch_id);
  ensure(batch.game_id===uuid(p.game_id), 'Charge und Spiel passen nicht zusammen.');
  return batch;
}
async function checkStock(db,batch,locationId,quantity,when,exceptSale) {
  await row(db,'locations',locationId);
  ensure(when>=batch.produced_on, 'Das Datum liegt vor dem Zugang der Charge.');
  ensure(await available(db,batch.id,locationId,exceptSale)>=quantity, 'Dafür sind an diesem Ort nicht genügend freie Exemplare vorhanden. Reservierungen werden berücksichtigt.');
}
async function validatedData(db,kind,p,excludePayment=null) {
  let data;
  const note = () => text(p.note,'Notiz',2000,true);
  switch(kind) {
    case 'game': data={name:text(p.name,'Spielname',160), retail_price_cents:number(p.retail_price_cents ?? 0,'Richtpreis'), active:p.active!==false}; break;
    case 'account': data={name:text(p.name,'Name',160),type:choice(p.type,['business','person','third_party'])}; break;
    case 'location': data={name:text(p.name,'Lagerort',160)}; break;
    case 'contact': data={name:text(p.name,'Name',160),type:choice(p.type,['retailer','person','other']),share_bps:p.share_bps===null||p.share_bps===undefined||p.share_bps===''?null:number(p.share_bps,'Händler-Einkaufspreis',0,10000)}; break;
    case 'category': data={name:text(p.name,'Kategorie',160),capitalized:p.capitalized===true}; break;
    case 'batch':
      await row(db,'games',p.game_id); await row(db,'locations',p.location_id);
      data={game_id:uuid(p.game_id),location_id:uuid(p.location_id),name:text(p.name,'Chargenname',160),quantity:number(p.quantity,'Anzahl',1,10000000),produced_on:date(p.produced_on),costs_complete:p.costs_complete===true};
      ensure(data.produced_on<=today(),'Ein Bestandszugang kann nicht in der Zukunft liegen.'); break;
    case 'movement': {
      const batch=await checkBatch(db,p); const kind=choice(p.kind,['gift','own_use','damage','transfer']);
      data={game_id:batch.game_id,batch_id:batch.id,from_location_id:uuid(p.from_location_id),to_location_id:kind==='transfer'?uuid(p.to_location_id):null,contact_id:uuid(p.contact_id,true),kind,quantity:number(p.quantity,'Anzahl',1,10000000),moved_on:date(p.moved_on),note:note()};
      ensure(data.moved_on<=today(),'Eine Übergabe kann nicht in der Zukunft liegen.');
      await checkStock(db,batch,data.from_location_id,data.quantity,data.moved_on);
      if(data.to_location_id) { await row(db,'locations',data.to_location_id); ensure(data.to_location_id!==data.from_location_id,'Ausgangs- und Zielort müssen verschieden sein.'); }
      break;
    }
    case 'sale': {
      const batch=await checkBatch(db,p); await row(db,'contacts',p.contact_id);
      data={game_id:batch.game_id,batch_id:batch.id,location_id:uuid(p.location_id),contact_id:uuid(p.contact_id),quantity:number(p.quantity,'Anzahl',1,10000000),unit_price_cents:number(p.unit_price_cents,'Stückpreis'),sold_on:date(p.sold_on),due_on:date(p.due_on,true),invoice_number:text(p.invoice_number,'Rechnungsnummer',160,true),note:note(),delivered:p.delivered!==false};
      data.total_cents=number(data.quantity*data.unit_price_cents,'Gesamtbetrag');
      ensure(data.sold_on<=today(),'Ein Verkauf kann nicht in der Zukunft liegen.');
      data.delivered_on=data.delivered?data.sold_on:null;
      await checkStock(db,batch,data.location_id,data.quantity,data.sold_on);
      break;
    }
    case 'payment': {
      const sale=await row(db,'sales',p.sale_id); await row(db,'accounts',p.account_id);
      const paid=(await db.query(`select coalesce(sum(amount_cents),0)::bigint as amount from ${SCHEMA}.payments where sale_id=$1 and voided_at is null`,[sale.id])).rows[0].amount;
      data={sale_id:sale.id,account_id:uuid(p.account_id),amount_cents:number(p.amount_cents,'Zahlung',1),paid_on:date(p.paid_on),note:note()};
      ensure(data.amount_cents<=sale.total_cents-paid,'Der Betrag ist grösser als der noch offene Rechnungsbetrag.');
      ensure(data.paid_on>=sale.sold_on && data.paid_on<=today(),'Das Zahlungsdatum muss zwischen Verkauf und heute liegen.'); break;
    }
    case 'expense': {
      const rawIds=p.category_ids===undefined?[p.category_id]:p.category_ids;
      ensure(Array.isArray(rawIds)&&rawIds.length>0&&rawIds.length<=30,'Bitte mindestens eine Kostenkategorie auswählen.');
      const categoryIds=[...new Set(rawIds.map(id=>uuid(id)))];
      const categories=[];for(const id of categoryIds)categories.push(await row(db,'categories',id));
      const category=categories[0];
      ensure(categories.every(c=>c.capitalized===category.capitalized),'Stückkosten (Produktion, Transport, Zoll) und laufende Kosten bitte als getrennte Teilbeträge erfassen.');
      data={game_id:uuid(p.game_id,true),batch_id:uuid(p.batch_id,true),category_id:category.id,category_ids:categoryIds,contact_id:uuid(p.contact_id,true),amount_cents:number(p.amount_cents,'Betrag',1),incurred_on:date(p.incurred_on),description:text(p.description,'Beschreibung')};
      if(p.id)data.id=uuid(p.id);
      ensure(data.incurred_on<=today(),'Eine erfasste Ausgabe kann nicht in der Zukunft liegen.');
      if(data.game_id) await row(db,'games',data.game_id);
      if(data.batch_id) await checkBatch(db,data);
      ensure(!category.capitalized || data.batch_id,'Bitte für Produktions-/Importkosten eine Charge auswählen.'); break;
    }
    case 'expense_payment': {
      const expense=await row(db,'expenses',p.expense_id); await row(db,'accounts',p.account_id);
      const paid=(await db.query(`select coalesce(sum(amount_cents),0)::bigint as amount from ${SCHEMA}.expense_payments where expense_id=$1 and voided_at is null and ($2::uuid is null or id<>$2)`,[expense.id,excludePayment])).rows[0].amount;
      data={expense_id:expense.id,account_id:uuid(p.account_id),amount_cents:number(p.amount_cents,'Zahlung',1),paid_on:date(p.paid_on),note:note()};
      ensure(data.amount_cents<=expense.amount_cents-paid,'Der Betrag ist grösser als die noch offene Ausgabe.');
      ensure(data.paid_on>=expense.incurred_on && data.paid_on<=today(),'Das Zahlungsdatum muss zwischen Ausgabe und heute liegen.'); break;
    }
    case 'transfer': {
      await row(db,'accounts',p.from_account_id); await row(db,'accounts',p.to_account_id);
      data={from_account_id:uuid(p.from_account_id),to_account_id:uuid(p.to_account_id),amount_cents:number(p.amount_cents,'Betrag',1),transferred_on:date(p.transferred_on),kind:choice(p.kind,['settlement','deposit','withdrawal']),note:note()};
      ensure(data.from_account_id!==data.to_account_id,'Die Konten müssen verschieden sein.');
      ensure(data.transferred_on<=today(),'Das Datum kann nicht in der Zukunft liegen.'); break;
    }
    default: throw new InputError('Unbekannter Vorgang.');
  }
  return data;
}
async function create(db,kind,p) { return insert(db,KINDS[kind],await validatedData(db,kind,p)); }
async function update(db,kind,id,p) {
  const table=KINDS[kind];ensure(['game','contact','batch','account','category','location','expense','expense_payment'].includes(kind),'Dieser Eintrag kann nur storniert und neu erfasst werden.');
  const before=await row(db,table,id);const changes={};
  if(kind==='expense'||kind==='expense_payment') {
    const values=await validatedData(db,kind,{...before,...p,id:undefined},kind==='expense_payment'?id:null);
    delete values.id;
    if(kind==='expense') {
      const payments=(await db.query(`select amount_cents,paid_on from ${SCHEMA}.expense_payments where expense_id=$1 and voided_at is null`,[id])).rows;
      ensure(payments.reduce((n,x)=>n+x.amount_cents,0)<=values.amount_cents,'Der Betrag liegt unter den bereits erfassten Zahlungen. Bitte zuerst die Zahlung bearbeiten.');
      if(p.payment_id) {
        const matching=await row(db,'expense_payments',p.payment_id);
        ensure(matching.expense_id===id&&payments.length===1,'Die Zahlungen haben sich geändert. Bitte die Ausgabe neu öffnen.',409);
      }
      ensure(payments.every(x=>(p.payment_id?date(p.payer_paid_on):x.paid_on)>=values.incurred_on),'Das Belegdatum liegt nach einer Zahlung. Bitte zuerst das Zahlungsdatum korrigieren.');
    }
    if(kind==='expense_payment')ensure(values.expense_id===before.expense_id,'Die zugehörige Ausgabe kann nicht geändert werden.');
    const keys=Object.keys(values);
    return {before,after:(await db.query(`update ${SCHEMA}.${table} set ${keys.map((k,i)=>k+'=$'+(i+2)).join(',')} where id=$1 returning *`,[id,...Object.values(values)])).rows[0]};
  }
  if(p.name!==undefined) changes.name=text(p.name,'Name',160);
  if(kind==='game') { if(p.retail_price_cents!==undefined)changes.retail_price_cents=number(p.retail_price_cents,'Preis');if(p.active!==undefined){ensure(typeof p.active==='boolean','Ungültiger Status.');changes.active=p.active;} }
  if(kind==='contact') { if(p.type!==undefined)changes.type=choice(p.type,['retailer','person','other']);if(p.share_bps!==undefined)changes.share_bps=p.share_bps===null||p.share_bps===''?null:number(p.share_bps,'Händler-Einkaufspreis',0,10000); }
  if(kind==='batch' && p.costs_complete!==undefined){ensure(typeof p.costs_complete==='boolean','Ungültiger Status.');changes.costs_complete=p.costs_complete;}
  if(kind==='account' && p.type!==undefined){ensure(p.type===before.type,'Ein bestehender Kontotyp kann nicht geändert werden. Bitte ein neues Konto anlegen.');}
  if(kind==='category' && p.capitalized!==undefined) {
    ensure(typeof p.capitalized==='boolean','Ungültige Kategorie.');
    const used=await db.query(`select 1 from ${SCHEMA}.expenses where category_id=$1 or $1=any(category_ids) limit 1`,[id]);
    ensure(!used.rowCount || p.capitalized===before.capitalized,'Die Kostenart einer verwendeten Kategorie kann nicht geändert werden.');changes.capitalized=p.capitalized;
  }
  const keys=Object.keys(changes);ensure(keys.length,'Keine Änderung angegeben.');
  return {before,after:(await db.query(`update ${SCHEMA}.${table} set ${keys.map((k,i)=>k+'=$'+(i+2)).join(',')} where id=$1 returning *`,[id,...Object.values(changes)])).rows[0]};
}
async function validateAllStock(db) {
  const s=await state(db);
  // Jeder historische Stand muss ebenfalls gültig bleiben, auch nach Rückdatierung/Storno.
  const dates=[...new Set([...s.batches.map(x=>x.produced_on),...s.movements.filter(x=>!x.voided_at).map(x=>x.moved_on),...s.sales.filter(x=>!x.voided_at&&x.delivered).map(x=>x.delivered_on||x.sold_on)])].sort();
  for(const to of dates) ensure(summarize(s,{to}).stock.every(x=>x.quantity>=0),'Die Änderung würde an einem Datum einen negativen Lagerbestand erzeugen.');
  for(const st of s.summary.stock) ensure(availableIn(s,st.batch_id,st.location_id)>=0,'Die Änderung würde bereits reservierte Exemplare beanspruchen.');
}
async function mutate(user,body) {
  const requestId=uuid(body.request_id); const digest=createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const db=await getPool().connect();
  try {
    await db.query('begin');await db.query("set local statement_timeout='15000'");
    // Ein Verlag, ein Buchungsschloss: parallele Abgaben können nicht überbuchen.
    await db.query('select pg_advisory_xact_lock(837214)');
    const seen=await db.query(`select digest from ${SCHEMA}.requests where id=$1`,[requestId]);
    if(seen.rowCount){ensure(seen.rows[0].digest===digest,'Diese Vorgangsnummer wurde bereits anders verwendet.');await db.query('commit');return state(getPool());}
    let before=null,after=null;let id=body.id?uuid(body.id):null;let kind=body.kind;
    if(body.action==='create') {
      let p={...(body.payload || {})};
      if(['sale','movement'].includes(kind)&&!p.contact_id&&p.contact_name) {
        const name=text(p.contact_name,'Kontaktname',160);
        const found=await db.query(`select id from ${SCHEMA}.contacts where lower(name)=lower($1) limit 1`,[name]);
        if(found.rowCount)p.contact_id=found.rows[0].id;
        else {
          const contact=await create(db,'contact',{name,type:'person'});p.contact_id=contact.id;
          await audit(db,user,'create','contact',contact.id,null,contact);
        }
      }
      // Kostenlose Übergaben bleiben in der Statistik Geschenke statt Verkäufe.
      if(kind==='sale'&&p.unit_price_cents===0) {
        ensure(p.delivered!==false,'Ein Geschenk bitte erst bei der Übergabe erfassen.');
        ensure(!p.first_payment_cents,'Ein Geschenk hat keine Zahlung.');
        p={...p,kind:'gift',from_location_id:p.location_id,moved_on:p.sold_on};kind='movement';
      }
      after=await create(db,kind,p);id=after.id;
      if(kind==='sale' && p.first_payment_cents) {
        const payment=await create(db,'payment',{sale_id:id,amount_cents:p.first_payment_cents,account_id:p.account_id,paid_on:p.paid_on||after.sold_on});
        await audit(db,user,'create','payment',payment.id,null,payment);
      }
      if(kind==='expense' && p.account_id) {
        const payment=await create(db,'expense_payment',{expense_id:id,amount_cents:after.amount_cents,account_id:p.account_id,paid_on:p.paid_on||after.incurred_on});
        await audit(db,user,'create','expense_payment',payment.id,null,payment);
      }
    } else if(body.action==='update') {
      ({before,after}=await update(db,kind,id,body.payload || {}));
      const p=body.payload||{};
      if(kind==='expense'&&p.payment_id) {
        const paymentId=uuid(p.payment_id);
        const changed=await update(db,'expense_payment',paymentId,{account_id:p.payer_account_id,paid_on:p.payer_paid_on});
        await audit(db,user,'update','expense_payment',paymentId,changed.before,changed.after);
      }
    }
    else if(body.action==='settle') {
      const p=body.payload||{};const recipient=await row(db,'accounts',id);const payer=await row(db,'accounts',p.from_account_id);
      const founder=a=>a.type==='person'&&/^(leon|florens)(\s|$)/i.test(a.name);
      ensure(recipient.type!=='business'&&!founder(recipient),'Diese Rückzahlung ist für weitere Personen vorgesehen.');
      ensure(founder(payer),'Bitte Leon oder Florens als Bezahler auswählen.');
      const s=await state(db);const balance=s.summary.account_balances.find(x=>x.account_id===recipient.id)?.balance_cents||0;
      ensure(balance>0,'Dieser Person ist aktuell kein Betrag mehr geschuldet.',409);
      ensure(number(p.expected_balance_cents,'Angezeigter Saldo',1)===balance,'Der Saldo hat sich geändert. Bitte neu laden und erneut prüfen.',409);
      const amount=number(p.amount_cents??balance,'Rückzahlung',1);const when=date(p.transferred_on||today());
      ensure(when<=today(),'Die Rückzahlung kann nicht in der Zukunft liegen.');
      const past=summarize(s,{to:when}).account_balances.find(x=>x.account_id===recipient.id)?.balance_cents||0;
      ensure(amount<=balance&&amount<=past,'Der Betrag ist höher als die offene Vorleistung am gewählten Datum.');
      kind='transfer';after=await create(db,kind,{from_account_id:payer.id,to_account_id:recipient.id,amount_cents:amount,transferred_on:when,kind:'settlement',note:`Auslagenrückzahlung durch ${payer.name} an ${recipient.name}`});id=after.id;
    }
    else if(body.action==='deliver') {
      kind='sale';before=await row(db,'sales',id);ensure(!before.delivered,'Dieser Verkauf wurde bereits übergeben.');
      const batch=await row(db,'batches',before.batch_id);const when=date(body.payload?.delivered_on||today());
      ensure(when>=before.sold_on && when<=today(),'Das Lieferdatum ist ungültig.');
      await checkStock(db,batch,before.location_id,before.quantity,when,id);
      after=(await db.query(`update ${SCHEMA}.sales set delivered=true,delivered_on=$2 where id=$1 returning *`,[id,when])).rows[0];
    } else if(body.action==='void') {
      ensure(['batch','sale','movement','expense','payment','expense_payment','transfer'].includes(kind),'Dieser Eintrag kann nicht storniert werden.');
      before=await row(db,KINDS[kind],id);text(body.reason,'Stornogrund',500);
      if(kind==='sale')ensure(!(await db.query(`select 1 from ${SCHEMA}.payments where sale_id=$1 and voided_at is null limit 1`,[id])).rowCount,'Bitte zuerst die zugehörigen Zahlungen stornieren.');
      if(kind==='expense')ensure(!(await db.query(`select 1 from ${SCHEMA}.expense_payments where expense_id=$1 and voided_at is null limit 1`,[id])).rowCount,'Bitte zuerst die zugehörigen Auslagenzahlungen stornieren.');
      if(kind==='batch') for(const table of ['sales','movements','expenses'])ensure(!(await db.query(`select 1 from ${SCHEMA}.${table} where batch_id=$1 and voided_at is null limit 1`,[id])).rowCount,'Die Charge wird bereits verwendet und kann nicht storniert werden.');
      after=(await db.query(`update ${SCHEMA}.${KINDS[kind]} set voided_at=now() where id=$1 returning *`,[id])).rows[0];
    } else throw new InputError('Unbekannte Aktion.');
    await validateAllStock(db);
    await audit(db,user,body.action,kind,id,before,after,body.reason||null);
    await db.query(`insert into ${SCHEMA}.requests(id,digest) values($1,$2)`,[requestId,digest]);
    await db.query('commit');return state(getPool());
  } catch(error){await db.query('rollback');throw error;}finally{db.release();}
}
const BUCKET='spielhafen-belege';
async function upload(user,body) {
  const kind=choice(body.entity_kind,['sale','expense','batch']);const id=uuid(body.entity_id);
  const name=text(body.name,'Dateiname',200).replace(/[\r\n/\\]/g,'_');
  const mime=choice(body.mime,['application/pdf','image/jpeg','image/png','image/webp']);
  ensure(typeof body.base64==='string' && /^[A-Za-z0-9+/]*={0,2}$/.test(body.base64) && body.base64.length<4200000,'Die Datei ist ungültig oder zu gross.');
  const bytes=Buffer.from(body.base64,'base64');ensure(bytes.length>0&&bytes.length<=3145728,'Maximal 3 MB pro Beleg.');
  const valid=(mime==='application/pdf'&&bytes.subarray(0,5).toString()==='%PDF-')||(mime==='image/jpeg'&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)||(mime==='image/png'&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))||(mime==='image/webp'&&bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP');
  ensure(valid,'Dateiinhalt und Dateityp passen nicht zusammen.');
  // Eine Datei behält beim Wiederholen dieselbe Vorgangsnummer. Ältere Clients
  // ohne Nummer können weiterhin einzelne Belege hochladen.
  const requestId=body.request_id===undefined?randomUUID():uuid(body.request_id);
  const digest=createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const db=await getPool().connect();let path=null,failure=null;
  try {
    await db.query('begin');await db.query("set local statement_timeout='15000'");
    await db.query('select pg_advisory_xact_lock(837214)');
    const seen=await db.query(`select digest from ${SCHEMA}.requests where id=$1`,[requestId]);
    if(seen.rowCount)ensure(seen.rows[0].digest===digest,'Diese Vorgangsnummer wurde bereits anders verwendet.');
    else {
      await row(db,KINDS[kind],id);
      const documentId=randomUUID();path=`belege/${SCHEMA==='spielhafen_internal_test'?'test/':''}${documentId}`;
      const result=await storage().storage.from(BUCKET).upload(path,bytes,{contentType:mime,upsert:false});
      ensure(!result.error,'Der Beleg konnte nicht hochgeladen werden.',502);
      const doc=await insert(db,'documents',{id:documentId,name,mime,size:bytes.length,path,entity_kind:kind,entity_id:id});
      await audit(db,user,'upload','document',documentId,null,{...doc,path:undefined});
      await db.query(`insert into ${SCHEMA}.requests(id,digest) values($1,$2)`,[requestId,digest]);
    }
    await db.query('commit');
  }catch(error){failure=error;try{await db.query('rollback');}catch{/* Verbindung kann nach COMMIT bereits beendet sein. */}}
  finally{db.release();}
  if(failure) {
    if(path) {
      // Eine verlorene COMMIT-Antwort bedeutet nicht, dass COMMIT gescheitert
      // ist. Erst nach einer frischen, gesperrten Abfrage verwaiste Dateien
      // entfernen. Bei unklarem Datenbankzustand bleibt die Datei erhalten.
      let cleanup,unreferenced=false;
      try {
        cleanup=await getPool().connect();await cleanup.query('begin');
        await cleanup.query("set local statement_timeout='5000'");
        await cleanup.query('select pg_advisory_xact_lock(837214)');
        const reference=await cleanup.query(`select 1 from ${SCHEMA}.documents where path=$1`,[path]);
        await cleanup.query('commit');unreferenced=reference.rowCount===0;
      }catch{if(cleanup)try{await cleanup.query('rollback');}catch{}}
      finally{cleanup?.release();}
      if(unreferenced)try{await storage().storage.from(BUCKET).remove([path]);}catch{}
    }
    throw failure;
  }
  return state(getPool());
}
async function document(id){
  const doc=await row(getPool(),'documents',id);
  const {data,error}=await storage().storage.from(BUCKET).download(doc.path);
  ensure(!error&&data,'Beleg nicht gefunden.',404);
  return {doc,bytes:Buffer.from(await data.arrayBuffer())};
}
module.exports={authenticate,state,mutate,upload,document,InputError,ensure,uuid,date,SCHEMA,create,validateAllStock,available};
