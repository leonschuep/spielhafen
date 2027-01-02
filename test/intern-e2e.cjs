/* Echte Integration mit Supabase Auth, TOTP, PostgreSQL und privatem Belegspeicher.
   Bewusst kein *.test.cjs: npm test bleibt vollständig ohne Netzwerk.

   Nur ausdrücklich starten:
   RUN_INTERN_E2E=1 node --env-file=.env.local test/intern-e2e.cjs

   Verwendet ausschliesslich spielhafen_internal_test und einen temporären
   Auth-Benutzer. Das produktive Buchhaltungsschema wird niemals verändert. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');

const TEST_SCHEMA = 'spielhafen_internal_test';
const BUCKET = 'spielhafen-belege';
const HOST = '127.0.0.1:43991';

async function main() {
  if (process.env.RUN_INTERN_E2E !== '1') {
    throw new Error('Nicht gestartet: RUN_INTERN_E2E=1 muss für diesen echten Integrationstest ausdrücklich gesetzt sein.');
  }
  if (process.env.INTERN_TEST_SCHEMA && process.env.INTERN_TEST_SCHEMA !== TEST_SCHEMA) {
    throw new Error('Abbruch: Es ist ausschliesslich das feste Testschema erlaubt.');
  }
  for (const name of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'POSTGRES_URL']) {
    assert.ok(process.env[name], `Die Testumgebung benötigt ${name}.`);
  }
  const secretKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  assert.ok(secretKey, 'Die Testumgebung benötigt einen serverseitigen Supabase-Schlüssel.');

  // Muss vor dem Laden irgendeiner Backend-Datei gesetzt sein.
  process.env.INTERN_TEST_SCHEMA = TEST_SCHEMA;
  process.env.VERCEL_ENV = 'development';
  const { createClient } = require('@supabase/supabase-js');
  const OTPAuth = require('otpauth');
  const service = require('../server/internal.cjs');
  assert.equal(service.SCHEMA, TEST_SCHEMA, 'Backend unterstützt das Testschema noch nicht; keinerlei Datenbankänderung durchgeführt.');
  const { getPool } = require('../server/database.cjs');
  const handler = require('../api/intern.js');
  const sdkOptions = {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (url, options = {}) => fetch(url, { ...options, signal: options.signal || AbortSignal.timeout(25000) }) }
  };
  const admin = createClient(process.env.SUPABASE_URL, secretKey, sdkOptions);
  const userClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, sdkOptions);
  const pool = getPool();
  let setupConnection;
  let ownsSchema = false;
  let userId;
  let token;
  let checks = 0;
  const storagePaths = new Set();
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

  function progress(message) { console.log(`[${new Date().toISOString()}] ${message}`); }
  function checked(condition, message) { assert.ok(condition, message); checks += 1; }
  function sdkData(result, label) {
    if (result.error || !result.data) throw new Error(`${label} fehlgeschlagen (${result.error?.code || result.error?.status || 'keine Antwort'}).`);
    return result.data;
  }
  async function call(method, { body, query = { action: 'state' }, bearer = token, origin = `http://${HOST}` } = {}) {
    const encoded = body ? JSON.stringify(body) : '';
    const req = {
      method, query, body,
      headers: {
        host: HOST, origin,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(encoded)),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {})
      }
    };
    const result = { status: 200, headers: {} };
    const res = {
      setHeader(name, value) { result.headers[name.toLowerCase()] = value; return this; },
      status(value) { result.status = value; return this; },
      json(value) { result.json = value; return this; },
      send(value) { result.bytes = value; return this; }
    };
    await handler(req, res);
    assert.equal(result.headers['cache-control'], 'private, no-store');
    return result;
  }
  async function create(kind, payload, requestId = randomUUID()) {
    const response = await call('POST', { body: { request_id: requestId, action: 'create', kind, payload } });
    assert.equal(response.status, 200, `Anlegen von ${kind}: ${response.json?.error || 'unerwartete Antwort'}`);
    return response.json;
  }
  async function state() {
    const response = await call('GET');
    assert.equal(response.status, 200, `Statusabfrage: ${response.json?.error || 'unerwartete Antwort'}`);
    return response.json;
  }
  function findNamed(rows, name) {
    const found = rows.find(row => row.name === name);
    assert.ok(found, `Testeintrag ${name} fehlt.`);
    return found.id;
  }

  try {
    progress('Testschema und isolierte Ausgangsdaten werden vorbereitet.');
    setupConnection = await pool.connect();
    // CREATE SCHEMA beansprucht den festen Testnamen atomisch. Das funktioniert
    // auch hinter einem Transaction-Pooler, ohne verbindungsgebundene Locks.
    // Ein vorhandenes Schema gehört einem anderen Lauf oder braucht nach einem
    // früheren Abbruch manuelle Prüfung: niemals fremde Testdaten löschen.
    try {
      await setupConnection.query(`create schema ${TEST_SCHEMA}`);
    } catch (error) {
      if (error.code === '42P06') {
        throw new Error('Das Testschema existiert bereits. Ein anderer Integrationstest läuft oder ein früherer Lauf muss zunächst geprüft und aufgeräumt werden.');
      }
      throw error;
    }
    ownsSchema = true;
    const sql = fs.readFileSync(path.join(__dirname, '../db/intern.sql'), 'utf8').replaceAll('spielhafen_internal', TEST_SCHEMA);
    assert.ok(!/\bspielhafen_internal\b/.test(sql), 'Produktives Schema im Test-SQL erkannt.');
    await setupConnection.query(sql);

    const email = `spielhafen-e2e-${randomUUID()}@example.invalid`;
    const password = `${randomBytes(32).toString('base64url')}aA7!`;
    const created = sdkData(await admin.auth.admin.createUser({ email, password, email_confirm: true }), 'Temporäres Konto');
    userId = created.user.id;
    await setupConnection.query(`insert into ${TEST_SCHEMA}.members(user_id) values($1)`, [userId]);

    // Ausschliesslich fiktive Ausgangsdaten: 1000 Exemplare im Depot.
    const ids = Object.fromEntries(['game', 'depot', 'basel', 'business', 'leon', 'florens', 'retailer', 'friend', 'production'].map(name => [name, randomUUID()]));
    await setupConnection.query(`insert into ${TEST_SCHEMA}.games(id,name,retail_price_cents) values($1,'Speed Up E2E',2500)`, [ids.game]);
    for (const [id, name] of [[ids.depot, 'Depot E2E'], [ids.basel, 'Basel E2E']]) {
      await setupConnection.query(`insert into ${TEST_SCHEMA}.locations(id,name) values($1,$2)`, [id, name]);
    }
    for (const [id, name, type] of [[ids.business, 'Geschäftskonto E2E', 'business'], [ids.leon, 'Leon E2E', 'person'], [ids.florens, 'Florens E2E', 'person']]) {
      await setupConnection.query(`insert into ${TEST_SCHEMA}.accounts(id,name,type) values($1,$2,$3)`, [id, name, type]);
    }
    await setupConnection.query(`insert into ${TEST_SCHEMA}.contacts(id,name,type,share_bps) values($1,'Orell Füssli E2E','retailer',5800),($2,'Freund E2E','person',null)`, [ids.retailer, ids.friend]);
    await setupConnection.query(`insert into ${TEST_SCHEMA}.categories(id,name,capitalized) values($1,'Produktion E2E',true)`, [ids.production]);
    ids.batch = randomUUID();
    await setupConnection.query(`insert into ${TEST_SCHEMA}.batches(id,game_id,name,quantity,produced_on,location_id) values($1,$2,'1000 E2E',1000,$3,$4)`, [ids.batch, ids.game, day, ids.depot]);

    progress('Passwortanmeldung und erzwungener zweiter Faktor werden geprüft.');
    checked((await call('GET', { bearer: null })).status === 401, 'Zugriff ohne Anmeldung muss gesperrt sein.');
    const login = sdkData(await userClient.auth.signInWithPassword({ email, password }), 'Testanmeldung');
    token = login.session.access_token;
    const aal1 = sdkData(await userClient.auth.mfa.getAuthenticatorAssuranceLevel(), 'MFA-Stufe');
    checked(aal1.currentLevel === 'aal1', 'Neue Passwortanmeldung muss AAL1 sein.');
    checked((await call('GET')).status === 403, 'AAL1 darf keine privaten Daten lesen.');
    checked((await call('POST', { body: { action: 'create', kind: 'location', request_id: randomUUID(), payload: { name: 'Muss gesperrt bleiben' } } })).status === 403, 'AAL1 darf keine Daten schreiben.');

    const factor = sdkData(await userClient.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'E2E temporary authenticator' }), 'TOTP-Einrichtung');
    const totp = new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(factor.totp.secret) });
    sdkData(await userClient.auth.mfa.challengeAndVerify({ factorId: factor.id, code: totp.generate() }), 'TOTP-Bestätigung');
    const verifiedSession = sdkData(await userClient.auth.getSession(), 'Verifizierte Sitzung');
    token = verifiedSession.session.access_token;
    checked((await call('GET')).status === 200, 'AAL2-Mitglied muss Zugriff erhalten.');
    await setupConnection.query(`delete from ${TEST_SCHEMA}.members where user_id=$1`, [userId]);
    checked((await call('GET')).status === 403, 'AAL2 ohne Kontofreigabe muss gesperrt bleiben.');
    await setupConnection.query(`insert into ${TEST_SCHEMA}.members(user_id) values($1)`, [userId]);
    checked((await call('POST', { origin: 'https://fremde-seite.example', body: { action: 'create', kind: 'location', request_id: randomUUID(), payload: { name: 'Fremde Herkunft' } } })).status === 403, 'Fremde Herkunft muss für Änderungen gesperrt sein.');

    progress('Authentifizierung bestätigt. Verkauf und Teilzahlungen werden geprüft.');
    let s = await state();
    checked(s.summary.totals.produced === 1000 && s.summary.totals.stock === 1000, 'Ausgangsbestand muss exakt 1000 betragen.');
    const salePayload = { game_id: ids.game, batch_id: ids.batch, location_id: ids.depot, contact_id: ids.retailer, quantity: 100, unit_price_cents: 1450, sold_on: day, delivered: true, invoice_number: 'E2E-100' };
    const requestId = randomUUID();
    s = await create('sale', salePayload, requestId);
    const saleId = s.sales.find(sale => sale.invoice_number === 'E2E-100').id;
    checked(s.summary.totals.stock === 900 && s.summary.totals.open_receivables_cents === 145000, '100 Verkäufe müssen Bestand und offene Forderung korrekt ändern.');
    s = await create('sale', salePayload, requestId);
    checked(s.sales.filter(sale => sale.invoice_number === 'E2E-100').length === 1 && s.summary.totals.stock === 900, 'Identische Vorgangsnummer darf nicht doppelt buchen.');
    const reused = await call('POST', { body: { action: 'create', kind: 'sale', request_id: requestId, payload: { ...salePayload, quantity: 99 } } });
    checked(reused.status === 400, 'Anderer Inhalt mit gleicher Vorgangsnummer muss abgewiesen werden.');

    s = await create('payment', { sale_id: saleId, account_id: ids.business, amount_cents: 72500, paid_on: day });
    checked(s.summary.sale_balances.find(balance => balance.sale_id === saleId).open_cents === 72500, 'Erste Hälfte muss die Rechnung nur teilweise bezahlen.');
    s = await create('payment', { sale_id: saleId, account_id: ids.business, amount_cents: 72500, paid_on: day });
    checked(s.summary.sale_balances.find(balance => balance.sale_id === saleId).open_cents === 0, 'Zweite Hälfte muss die Rechnung ausgleichen.');
    checked((await call('POST', { body: { action: 'create', kind: 'payment', request_id: randomUUID(), payload: { sale_id: saleId, account_id: ids.business, amount_cents: 1, paid_on: day } } })).status === 400, 'Überzahlung muss verhindert werden.');

    progress('Teilzahlungen bestätigt. Bestand, Lagerwechsel und Personenverrechnung werden geprüft.');
    s = await create('movement', { game_id: ids.game, batch_id: ids.batch, from_location_id: ids.depot, contact_id: ids.friend, kind: 'gift', quantity: 10, moved_on: day });
    checked(s.summary.totals.gift === 10 && s.summary.totals.stock === 890, 'Geschenke dürfen keinen Umsatz erzeugen und müssen den Bestand reduzieren.');
    s = await create('movement', { game_id: ids.game, batch_id: ids.batch, from_location_id: ids.depot, to_location_id: ids.basel, kind: 'transfer', quantity: 300, moved_on: day });
    checked(s.summary.totals.stock === 890, 'Lagerwechsel darf den Gesamtbestand nicht ändern.');
    checked(s.summary.stock.find(stock => stock.batch_id === ids.batch && stock.location_id === ids.basel).quantity === 300, 'Zielort muss 300 Exemplare erhalten.');
    checked(s.summary.stock.find(stock => stock.batch_id === ids.batch && stock.location_id === ids.depot).quantity === 590, 'Depotbestand muss 590 betragen.');

    const expenseRequestId=randomUUID();const knownExpenseId=randomUUID();
    const expensePayload={ id:knownExpenseId, game_id: ids.game, batch_id: ids.batch, category_id: ids.production, amount_cents: 400000, incurred_on: day, description: 'Fiktive Produktion E2E', account_id: ids.leon };
    s=await create('expense',expensePayload,expenseRequestId);
    s=await create('expense',expensePayload,expenseRequestId);
    checked(s.expenses.filter(e=>e.id===knownExpenseId).length===1,'Wiederholung bei Rechnungs-Upload darf keine doppelte Ausgabe erzeugen.');
    const expenseId = s.expenses.find(expense => expense.description === 'Fiktive Produktion E2E').id;
    checked(expenseId===knownExpenseId,'Beleg und Ausgabe müssen dieselbe festgelegte Zuordnung verwenden.');
    checked(s.summary.expense_balances.find(balance => balance.expense_id === expenseId).open_cents === 0, 'Von Leon bezahlte Ausgabe darf nicht als offen erscheinen.');
    s = await create('sale', { game_id: ids.game, batch_id: ids.batch, location_id: ids.basel, contact_id: ids.friend, quantity: 4, unit_price_cents: 2500, sold_on: day, delivered: true, first_payment_cents: 10000, account_id: ids.leon, invoice_number: 'E2E-PRIVAT' });
    s = await create('transfer', { from_account_id: ids.business, to_account_id: ids.leon, amount_cents: 100000, transferred_on: day, kind: 'settlement' });
    checked(s.summary.account_balances.find(balance => balance.account_id === ids.leon).balance_cents === 290000, 'Leon muss nach Auslage, Einnahme und Rückzahlung noch CHF 2900 erhalten.');
    checked(s.summary.totals.revenue_cents === 155000 && s.summary.totals.received_cents === 155000, 'Umsatz und eingegangene Zahlungen müssen CHF 1550 betragen.');

    progress('Personenverrechnung bestätigt. Ungültige Eingaben und konkurrierende Abgaben werden geprüft.');
    const giftBefore=s.summary.totals.gift;
    s=await create('sale',{...salePayload,quantity:2,unit_price_cents:0,contact_id:null,contact_name:'Neuer Kollege E2E'});
    checked(s.summary.totals.gift===giftBefore+2 && s.summary.totals.revenue_cents===155000,'0-CHF-Übergabe muss ein Geschenk ohne Verkaufsumsatz sein.');
    checked(s.contacts.filter(c=>c.name==='Neuer Kollege E2E').length===1,'Neuer Kontakt muss direkt mit der Übergabe angelegt werden.');
    const extraFactor=sdkData(await userClient.auth.mfa.enroll({factorType:'totp',friendlyName:'E2E zweites Handy'}),'Zweites Handy');
    const extraTotp=new OTPAuth.TOTP({algorithm:'SHA1',digits:6,period:30,secret:OTPAuth.Secret.fromBase32(extraFactor.totp.secret)});
    sdkData(await userClient.auth.mfa.challengeAndVerify({factorId:extraFactor.id,code:extraTotp.generate()}),'Zweites Handy bestätigen');
    const allFactors=sdkData(await userClient.auth.mfa.listFactors(),'Geräte prüfen');
    checked(allFactors.totp.filter(f=>f.status==='verified').length===2,'Beide Authenticator müssen bestätigt bleiben.');
    token=sdkData(await userClient.auth.getSession(),'Sitzung nach zweitem Handy').session.access_token;

    s=await create('category',{name:'Shipping E2E',capitalized:true});
    const shippingId=findNamed(s.categories,'Shipping E2E');
    s=await create('category',{name:'Zoll E2E',capitalized:true});
    const customsId=findNamed(s.categories,'Zoll E2E');
    const costsBefore=s.summary.totals.expenses_cents;
    s=await create('expense',{game_id:ids.game,batch_id:ids.batch,category_ids:[ids.production,shippingId,customsId,shippingId],amount_cents:12300,incurred_on:day,description:'Kombinierte Rechnung E2E'});
    const multi=s.expenses.find(e=>e.description==='Kombinierte Rechnung E2E');
    checked(multi.category_ids.length===3,'Drei Kategorien müssen gespeichert und doppelte Auswahl entfernt werden.');
    checked(s.summary.totals.expenses_cents===costsBefore+12300,'Mehrere Kategorien dürfen den Betrag nur einmal zählen.');
    const emptyCategories=await call('POST',{body:{action:'create',kind:'expense',request_id:randomUUID(),payload:{game_id:ids.game,batch_id:ids.batch,category_ids:[],amount_cents:100,incurred_on:day,description:'Ungültig'}}});
    checked(emptyCategories.status===400,'Eine Ausgabe ohne Kategorie muss abgewiesen werden.');
    const usedCategory=await call('POST',{body:{action:'update',kind:'category',id:shippingId,request_id:randomUUID(),payload:{capitalized:false}}});
    checked(usedCategory.status===400,'Die Kostenart einer als weitere Kategorie verwendeten Zuordnung darf nicht geändert werden.');

    const invalidDate = await call('POST', { body: { action: 'create', kind: 'sale', request_id: randomUUID(), payload: { ...salePayload, quantity: 1, sold_on: '2026-02-30' } } });
    checked(invalidDate.status === 400, 'Ein unmögliches Datum muss als Eingabefehler abgewiesen werden.');
    const overdrawn = await call('POST', { body: { action: 'create', kind: 'movement', request_id: randomUUID(), payload: { game_id: ids.game, batch_id: ids.batch, from_location_id: ids.basel, kind: 'gift', quantity: 9999, moved_on: day } } });
    checked(overdrawn.status === 400, 'Abgabe über den freien Bestand muss verhindert werden.');

    s = await create('batch', { game_id: ids.game, name: 'Parallelbestand E2E', location_id: ids.basel, quantity: 10, produced_on: day });
    const parallelBatch = findNamed(s.batches, 'Parallelbestand E2E');
    const parallelBody = () => ({ action: 'create', kind: 'movement', request_id: randomUUID(), payload: { game_id: ids.game, batch_id: parallelBatch, from_location_id: ids.basel, kind: 'gift', quantity: 7, moved_on: day } });
    const competing = await Promise.all([call('POST', { body: parallelBody() }), call('POST', { body: parallelBody() })]);
    checked(competing.filter(response => response.status === 200).length === 1 && competing.filter(response => response.status === 400).length === 1, 'Bei 10 Exemplaren darf von zwei gleichzeitigen Abgaben über je 7 nur eine erfolgreich sein.');
    s = await state();
    checked(s.summary.stock.find(stock => stock.batch_id === parallelBatch && stock.location_id === ids.basel).quantity === 3, 'Parallele Buchungen müssen exakt 3 Exemplare übrig lassen.');

    progress('Parallelbuchungen bestätigt. Privater Belegspeicher wird geprüft.');
    // Dokumente nur testen, wenn der reale private Bucket bereits eingerichtet ist.
    const bucket = await admin.storage.getBucket(BUCKET);
    if (bucket.error) console.log('Belegtest ausgelassen: privater Belegspeicher ist noch nicht eingerichtet.');
    else {
      checked(bucket.data.public === false, 'Belegspeicher muss privat sein.');
      const pdf = require('./ui-isolated.cjs').samplePdf();
      const uploaded = await call('POST', { body: { action: 'upload', entity_kind: 'expense', entity_id: expenseId, name: 'e2e-beleg.pdf', mime: 'application/pdf', base64: pdf.toString('base64') } });
      assert.equal(uploaded.status, 200, `Beleg-Upload: ${uploaded.json?.error || 'unerwartete Antwort'}`);
      const doc = uploaded.json.documents.find(document => document.entity_id === expenseId && document.name === 'e2e-beleg.pdf');
      assert.ok(doc, 'Testbeleg fehlt in Testmetadaten.');
      storagePaths.add(doc.path);
      checked(doc.path.startsWith('belege/test/'), 'Testbelege benötigen ein getrenntes belege/test/-Präfix.');
      const downloaded = await call('GET', { query: { action: 'document', id: doc.id } });
      checked(downloaded.status === 200 && Buffer.isBuffer(downloaded.bytes) && downloaded.bytes.equals(pdf), 'Angemeldeter Belegdownload muss dieselben Bytes liefern.');
      checked((await call('GET', { bearer: null, query: { action: 'document', id: doc.id } })).status === 401, 'Belegdownload ohne Anmeldung muss gesperrt sein.');
      const publicAttempt = await fetch(`${process.env.SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${doc.path}`, { signal: AbortSignal.timeout(15000) });
      checked(!publicAttempt.ok, 'Der Beleg darf nicht über eine öffentliche URL abrufbar sein.');

      // Mehrere Dateien gehören zur selben Ausgabe. Ein bestätigter oder
      // gleichzeitig wiederholter Upload darf dabei keinen zweiten Beleg anlegen.
      const uploadBody=name=>({action:'upload',request_id:randomUUID(),entity_kind:'expense',entity_id:expenseId,name,mime:'application/pdf',base64:pdf.toString('base64')});
      const second=uploadBody('e2e-beleg-2.pdf');
      assert.equal((await call('POST',{body:second})).status,200);
      assert.equal((await call('POST',{body:second})).status,200);
      let multiple=await state();
      checked(multiple.documents.filter(d=>d.entity_id===expenseId&&d.name===second.name).length===1,'Bestätigten Datei-Upload mit derselben Vorgangsnummer nicht doppelt speichern.');
      const third=uploadBody('e2e-beleg-3.pdf');
      const parallelUploads=await Promise.all([call('POST',{body:third}),call('POST',{body:third})]);
      checked(parallelUploads.every(r=>r.status===200),'Gleichzeitige identische Uploads müssen beide erfolgreich bestätigt werden.');
      assert.equal((await call('POST',{body:uploadBody('e2e-beleg-4.pdf')})).status,200);
      multiple=await state();
      const attached=multiple.documents.filter(d=>d.entity_kind==='expense'&&d.entity_id===expenseId);
      attached.forEach(d=>storagePaths.add(d.path));
      checked(attached.length===4&&attached.filter(d=>d.name===third.name).length===1,'Vier Dokumente derselben Ausgabe zuordnen, ohne ein paralleles Duplikat anzulegen.');
      checked(attached.every(d=>d.path.startsWith('belege/test/')),'Auch mehrere Dateien müssen im privaten Testbereich bleiben.');
      checked((await call('POST',{body:{...second,name:'Anderer Dateiname.pdf'}})).status===400,'Dieselbe Uploadnummer darf keinen anderen Dateinamen erhalten.');
      checked((await call('POST',{body:{...second,entity_kind:'batch',entity_id:parallelBatch}})).status===400,'Dieselbe Uploadnummer darf keiner anderen Buchung zugeordnet werden.');
      checked((await call('POST',{body:{...third,base64:Buffer.concat([pdf,Buffer.from('\n% anderer Inhalt')]).toString('base64')}})).status===400,'Dieselbe Uploadnummer darf keine anderen Dateibytes erhalten.');
      checked((await call('POST',{bearer:null,body:uploadBody('Nicht erlaubter Beleg.pdf')})).status===401,'Auch Mehrfach-Uploads ohne Anmeldung bleiben gesperrt.');
    }
    // Ausgaben direkt korrigieren und Rückzahlungen ohne doppelte Kosten erfassen.
    s=await create('account',{name:'Nadja E2E',type:'third_party'});const nadja=findNamed(s.accounts,'Nadja E2E');
    s=await create('category',{name:'Betrieb E2E',capitalized:false});const operating=findNamed(s.categories,'Betrieb E2E');
    s=await create('expense',{category_ids:[operating],amount_cents:20000,incurred_on:day,description:'Direkt bearbeiten E2E',account_id:nadja});
    const editable=s.expenses.find(e=>e.description==='Direkt bearbeiten E2E');
    const editablePayment=s.expense_payments.find(p=>p.expense_id===editable.id);
    async function change(kind,id,payload) {
      const result=await call('POST',{body:{action:'update',kind,id,payload,request_id:randomUUID()}});
      assert.equal(result.status,200,result.json?.error);return result.json;
    }
    const expenseCount=s.expenses.length;
    s=await change('expense',editable.id,{description:'Korrigierte Ausgabe E2E',amount_cents:21000});
    s=await change('expense_payment',editablePayment.id,{amount_cents:21000});
    checked(s.expenses.length===expenseCount&&s.expenses.find(e=>e.id===editable.id).amount_cents===21000,'Bearbeiten muss dieselbe Ausgabe korrigieren, nicht duplizieren.');
    s=await change('expense',editable.id,{payment_id:editablePayment.id,payer_account_id:ids.florens,payer_paid_on:day});
    checked(s.summary.account_balances.find(a=>a.account_id===nadja).balance_cents===0,'Bezahler kann direkt im Ausgabenformular geändert werden.');
    s=await change('expense',editable.id,{payment_id:editablePayment.id,payer_account_id:nadja,payer_paid_on:day});
    const tooSmall=await call('POST',{body:{action:'update',kind:'expense',id:editable.id,payload:{amount_cents:1},request_id:randomUUID()}});
    checked(tooSmall.status===400,'Ausgabe darf nicht unter bereits bezahlten Betrag reduziert werden.');
    const tooMuch=await call('POST',{body:{action:'update',kind:'expense_payment',id:editablePayment.id,payload:{amount_cents:22000},request_id:randomUUID()}});
    checked(tooMuch.status===400,'Auch bearbeitete Zahlungen dürfen eine Rechnung nicht überzahlen.');
    const historic=await call('GET',{query:{action:'state',to:'2000-01-01'}});
    checked(historic.json.summary.current_account_balances.find(a=>a.account_id===nadja).balance_cents===21000,'Rückzahlungsstatus muss trotz historischem Listenfilter aktuell bleiben.');
    const beforeRefund=s.summary.totals.cash_surplus_cents;
    const reimbursement={action:'settle',id:nadja,request_id:randomUUID(),payload:{from_account_id:ids.leon,expected_balance_cents:21000,amount_cents:10000,transferred_on:day}};
    let result=await call('POST',{body:reimbursement});assert.equal(result.status,200,result.json?.error);
    result=await call('POST',{body:reimbursement});assert.equal(result.status,200,result.json?.error);s=result.json;
    checked(s.summary.account_balances.find(a=>a.account_id===nadja).balance_cents===11000,'Teilrückzahlung mit identischer Vorgangsnummer darf nur einmal zählen.');
    const rest=()=>({action:'settle',id:nadja,request_id:randomUUID(),payload:{from_account_id:ids.florens,expected_balance_cents:11000,amount_cents:11000,transferred_on:day}});
    const simultaneous=await Promise.all([call('POST',{body:rest()}),call('POST',{body:rest()})]);
    checked(simultaneous.filter(r=>r.status===200).length===1&&simultaneous.filter(r=>r.status===409).length===1,'Gleichzeitige Rückzahlungen dürfen den Personensaldo nicht überzahlen.');
    s=await state();
    checked(s.summary.account_balances.find(a=>a.account_id===nadja).balance_cents===0,'Vollständige Rückzahlung muss den grünen Status ermöglichen.');
    checked(s.summary.totals.cash_surplus_cents===beforeRefund,'Auslagenrückzahlungen sind keine zweiten Betriebsausgaben.');
    checked(s.transfers.some(t=>t.to_account_id===nadja&&t.from_account_id===ids.leon)&&s.transfers.some(t=>t.to_account_id===nadja&&t.from_account_id===ids.florens),'Beide Bezahler müssen nachvollziehbar gespeichert bleiben.');

    const annual=await call('GET',{query:{action:'tax',year:Number(day.slice(0,4))}});
    checked(annual.status===200&&annual.json.year===Number(day.slice(0,4)),'Jahresbericht muss mit bestätigter Anmeldung erreichbar sein.');
    checked((await call('GET',{bearer:null,query:{action:'tax',year:Number(day.slice(0,4))}})).status===401,'Jahresbericht ohne Anmeldung bleibt gesperrt.');
    checked((await call('GET',{query:{action:'tax',year:'ungueltig'}})).status===400,'Ungültiges Berichtsjahr muss abgewiesen werden.');
    checked(annual.json.profit_shares.reduce((n,p)=>n+p.estimated_result_cents,0)===annual.json.estimated_annual_result_cents,'Persönliche Vorbereitungsanteile müssen zum Jahresergebnis passen.');

    console.log(`Echte Integration erfolgreich: ${checks} Prüfungen, ausschliesslich isolierte Testdaten.`);
    if(process.env.RUN_INTERN_UI_E2E==='1')await require('./ui-isolated.cjs').serveTestUI({handler,email,password,secret:factor.totp.secret});
  } finally {
    progress('Temporäre Testdaten werden entfernt.');
    const cleanupErrors = [];
    if (ownsSchema && setupConnection) {
      try {
        // Auch ein nach dem Upload fehlgeschlagener Test darf keinen Beleg liegenlassen.
        const exists = await setupConnection.query('select to_regclass($1) as name', [`${TEST_SCHEMA}.documents`]);
        if (exists.rows[0].name) {
          const docs = await setupConnection.query(`select path from ${TEST_SCHEMA}.documents`);
          docs.rows.forEach(doc => storagePaths.add(doc.path));
        }
      } catch { cleanupErrors.push('Testbeleg-Metadaten'); }
    }
    if (storagePaths.size) {
      try {
        const removed = await admin.storage.from(BUCKET).remove([...storagePaths]);
        if (removed.error) cleanupErrors.push('Testbelege');
      } catch { cleanupErrors.push('Testbelege'); }
    }
    try { await userClient.auth.signOut({ scope: 'local' }); } catch { /* Temporärer Benutzer wird unten entfernt. */ }
    if (userId) {
      try {
        const deleted = await admin.auth.admin.deleteUser(userId);
        if (deleted.error) cleanupErrors.push('temporärer Auth-Benutzer');
      } catch { cleanupErrors.push('temporärer Auth-Benutzer'); }
    }
    if (ownsSchema && setupConnection) {
      try { await setupConnection.query(`drop schema if exists ${TEST_SCHEMA} cascade`); }
      catch { cleanupErrors.push('Testschema'); }
    }
    setupConnection?.release();
    await pool.end();
    if (cleanupErrors.length) throw new Error(`Test-Aufräumen benötigt Prüfung: ${cleanupErrors.join(', ')}.`);
    console.log(ownsSchema
      ? 'Aufgeräumt: temporärer Benutzer, eigenes Testschema und erzeugte Testbelege entfernt.'
      : 'Kein eigenes Testschema angelegt; vorhandene Testdaten bleiben unverändert.');
  }
}

main().catch(error => {
  // Ausschliesslich eigene Kurzfehler; niemals SDK-Antworten/Sitzungen ausgeben.
  console.error(`Integrationstest: ${error.message}`);
  process.exitCode = 1;
});
