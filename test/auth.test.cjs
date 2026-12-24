const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Die SDK wird ausschliesslich für diese isolierten Sicherheitsprüfungen ersetzt.
// Produktiv wird immer das echte Supabase-Modul verwendet.
const source = fs.readFileSync(path.join(__dirname, '../intern/auth.js'), 'utf8')
  .replace("import { createClient } from '@supabase/supabase-js';", 'const createClient = __createClient;')
  .replace('export let client;', 'let client;')
  .replace(/export async function /g, 'async function ');

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.events = {}; this._text = ''; this.hidden = false; this.value = ''; this.isConnected = true; }
  append(...children) { this.children.push(...children); }
  prepend(...children) { this.children.unshift(...children); }
  remove() {}
  replaceChildren(...children) { this._text = ''; this.children = children; }
  set textContent(value) { this._text = value; this.children = []; }
  get textContent() { return this._text + this.children.map(child => child.textContent || '').join(''); }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, callback) { this.events[name] = callback; }
  reportValidity() { return true; }
  focus() {}
}

function descendants(element) { return [element, ...element.children.flatMap(descendants)]; }

async function harness(options = {}) {
  const state = {
    level: 'aal2', session: { access_token: 'test-access-token', user: { id: 'test-user' } },
    factors: [], notifications: [], removals: [], verified: [], signedOut: [], assuranceArguments: [],
    config: { url: 'https://test-project.supabase.co', anonKey: 'sb_publishable_test' },
    ...options
  };
  const storage = new Map();
  if (options.lastActivity) storage.set('spielhafen-intern-last-activity', String(options.lastActivity));
  if (options.pendingFactor) storage.set('spielhafen-intern-pending-factor', options.pendingFactor);
  const sdk = {
    auth: {
      getSession: async () => ({ data: { session: state.session }, error: null }),
      signOut: async value => { state.signedOut.push(value); state.session = null; return { error: null }; },
      stopAutoRefresh() { state.stopped = true; },
      onAuthStateChange: callback => { state.authListener = callback; return { data: { subscription: { unsubscribe() {} } } }; },
      signInWithPassword: async () => ({ data: { session: state.session }, error: null }),
      verifyOtp: async value => { state.otp = value; return { data: { session: state.session }, error: null }; },
      updateUser: async () => ({ error: null }),
      mfa: {
        getAuthenticatorAssuranceLevel: async token => {
          state.assuranceArguments.push(token);
          return { data: { currentLevel: state.level }, error: state.assuranceError || null };
        },
        listFactors: async () => ({ data: { all: state.factors, totp: state.factors.filter(factor => factor.factor_type === 'totp') }, error: null }),
        unenroll: async value => { state.removals.push(value.factorId); return { error: null }; },
        enroll: async () => ({ data: { id: 'new-factor', totp: { qr_code: 'data:image/svg+xml;utf-8,<svg fill="#000"></svg>', secret: 'EXAMPLEONLY' } }, error: null }),
        challengeAndVerify: async value => { state.verified.push(value); state.level = 'aal2'; return { error: null }; }
      }
    }
  };
  const context = vm.createContext({
    __createClient: (url, key, config) => { state.clientConfig = { url, key, config }; return sdk; },
    fetch: async () => ({ ok: true, json: async () => state.config }),
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    document: { createElement: tag => new Element(tag), addEventListener() {}, removeEventListener() {} },
    window: { dispatchEvent: event => state.notifications.push(event) },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    location: { hash: options.hash || '', pathname: '/intern/', search: '' },
    history: { replaceState: (...args) => { state.history = args; } },
    crypto: { randomUUID: () => 'example-random-id' },
    setTimeout: () => 1, clearTimeout() {}, URL, URLSearchParams, AbortSignal, Map, Date
  });
  const auth = await vm.runInContext(`(async () => { ${source}\nreturn { requireSession, signOut, renderAuth, renderAdditionalAuthenticator }; })()`, context);
  return { auth, state, storage, container: new Element('main') };
}

test('Geschützte Daten erhalten ausschliesslich eine serverbestätigte AAL2-Sitzung', async () => {
  const { auth, state } = await harness();
  const session = await auth.requireSession();
  assert.equal(session.access_token, 'test-access-token');
  assert.deepEqual(state.assuranceArguments, ['test-access-token']);
  assert.equal(state.clientConfig.config.auth.storageKey, 'spielhafen-intern-auth-v1');
  assert.equal(state.clientConfig.config.auth.detectSessionInUrl, false);
});

test('AAL1 ohne zweiten Faktor wird abgemeldet und liefert keinen Token', async () => {
  const { auth, state } = await harness({ level: 'aal1' });
  await assert.rejects(auth.requireSession(), /Authenticator/);
  assert.equal(state.signedOut.length, 1);
  assert.equal(state.signedOut[0].scope, 'local');
  assert.ok(state.notifications.some(event => event.type === 'intern:auth-required'));
});

test('Abgelaufene Sitzung wird auch bei gültigem AAL2 zurückgewiesen', async () => {
  const { auth, state } = await harness({ lastActivity: Date.now() - 31 * 60 * 1000 });
  await assert.rejects(auth.requireSession(), /Inaktivität/);
  assert.equal(state.assuranceArguments.length, 0);
  assert.equal(state.signedOut.length, 1);
});

test('Eine Anmeldung ohne MFA lädt niemals die private Oberfläche', async () => {
  const { auth, state, container } = await harness({ level: 'aal1', factors: [{ id: 'verified-factor', factor_type: 'totp', status: 'verified' }] });
  let calls = 0;
  await auth.renderAuth(container, () => { calls += 1; });
  assert.equal(calls, 0);
  assert.match(container.textContent, /Authenticator bestätigen/);
  assert.equal(state.verified.length, 0);
});

test('Bestehende AAL2-Sitzung wird vor der privaten Oberfläche erneut serverseitig geprüft', async () => {
  const { auth, state, container } = await harness();
  let calls = 0;
  await auth.renderAuth(container, () => { calls += 1; });
  assert.equal(calls, 1);
  assert.ok(state.assuranceArguments.includes('test-access-token'));
});

test('TOTP-Einrichtung entfernt nur den eigenen unbestätigten Versuch', async () => {
  const { auth, state, container } = await harness({ level: 'aal1', pendingFactor: 'my-unverified', factors: [
    { id: 'my-unverified', factor_type: 'totp', status: 'unverified' },
    { id: 'another-unverified', factor_type: 'totp', status: 'unverified' }
  ] });
  await auth.renderAuth(container, () => assert.fail('MFA wurde noch nicht bestätigt'));
  const start = descendants(container).find(element => element.tagName === 'button' && element.textContent === 'QR-Code anzeigen');
  await start.events.click();
  assert.deepEqual(state.removals, ['my-unverified']);
  const qr = descendants(container).find(element => element.tagName === 'img');
  assert.ok(qr.src.includes('%23000'));
  assert.ok(!qr.src.includes('fill="#000"'));
});

test('Ein bereits bestätigter Faktor wird niemals automatisch entfernt', async () => {
  const { auth, state, container } = await harness({ level: 'aal1', pendingFactor: 'my-factor', factors: [
    { id: 'my-factor', factor_type: 'totp', status: 'verified' }
  ] });
  await auth.renderAuth(container, () => assert.fail('MFA wurde noch nicht bestätigt'));
  assert.deepEqual(state.removals, []);
  assert.match(container.textContent, /Authenticator bestätigen/);
});

test('Einrichtungslink verschwindet aus der Adresse und öffnet nur die Passwort-Einrichtung', async () => {
  const { auth, state, container } = await harness({ level: 'aal1', hash: '#token_hash=test-one-time-hash&type=recovery' });
  let calls = 0;
  await auth.renderAuth(container, () => { calls += 1; });
  assert.equal(state.history[2], '/intern/');
  assert.equal(state.otp.type, 'recovery');
  assert.equal(state.otp.token_hash, 'test-one-time-hash');
  assert.equal(calls, 0);
  assert.match(container.textContent, /Gemeinsames Passwort festlegen/);
});

test('Geheime Konfiguration wird nicht an den Browser-SDK weitergegeben', async () => {
  const { auth, state } = await harness({ config: { url: 'https://test.supabase.co', anonKey: 'sb_secret_not-allowed' } });
  await assert.rejects(auth.requireSession());
  assert.equal(state.clientConfig, undefined);
});

test('Ein weiteres Gerät lässt bestehende bestätigte Faktoren bestehen',async()=>{
 const h=await harness({factors:[{id:'leon',factor_type:'totp',status:'verified',friendly_name:'Leon'}]});
 await h.auth.renderAdditionalAuthenticator(h.container);
 const form=descendants(h.container).find(n=>n.tagName==='form');
 descendants(form).find(n=>n.tagName==='input').value='Florens';
 await form.events.submit({preventDefault(){}});
 assert.equal(h.state.removals.length,0);
 assert.ok(descendants(h.container).some(n=>n.tagName==='img'));
 const codeForm=descendants(h.container).filter(n=>n.tagName==='form')[1];
 descendants(codeForm).find(n=>n.tagName==='input').value='123456';
 await codeForm.events.submit({preventDefault(){}});
 assert.equal(h.state.verified[0].factorId,'new-factor');
 assert.equal(h.state.removals.length,0);
 assert.match(h.container.textContent,/weitere Gerät ist eingerichtet/);
 assert.equal(descendants(h.container).filter(n=>n.tagName==='img').length,0);
});
test('Zusätzliches Gerät ist ohne bestätigten zweiten Faktor gesperrt',async()=>{
 const h=await harness({level:'aal1'});await h.auth.renderAdditionalAuthenticator(h.container);
 assert.equal(descendants(h.container).filter(n=>n.tagName==='form').length,0);
 assert.equal(h.state.removals.length,0);
});
