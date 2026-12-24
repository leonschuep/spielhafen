/* Geschützter Zugang mit Supabase Auth und verpflichtendem Authenticator.
   Hier stehen ausschliesslich öffentliche Konfiguration und Bedienlogik.
   Die API prüft Anmeldung, Kontofreigabe und zweiten Faktor nochmals selbst. */
import { createClient } from '@supabase/supabase-js';

export let client;
let clientPromise;
let authSubscription;
let activeView;
let generation = 0;
let signingOut = false;
let inactivityTimer;
let activityListening = false;
let lastActivity = 0;

const SESSION_KEY = 'spielhafen-intern-auth-v1';
const ACTIVITY_KEY = 'spielhafen-intern-last-activity';
const PENDING_FACTOR_KEY = 'spielhafen-intern-pending-factor';
const INACTIVITY_MS = 30 * 60 * 1000;
const activityEvents = ['pointerdown', 'mousemove', 'keydown', 'touchstart', 'scroll'];
const memoryStorage = new Map();

// Nur in diesem Browser-Tab speichern; weder Passwörter noch Finanzdaten ablegen.
const tabStorage = {
  getItem(key) {
    try { return sessionStorage.getItem(key); } catch { return memoryStorage.get(key) ?? null; }
  },
  setItem(key, value) {
    try { sessionStorage.setItem(key, value); } catch { memoryStorage.set(key, value); }
  },
  removeItem(key) {
    try { sessionStorage.removeItem(key); } catch { /* Speicher kann gesperrt sein. */ }
    memoryStorage.delete(key);
  }
};

function notify(name, message = '') {
  window.dispatchEvent(new CustomEvent(name, { detail: { message } }));
}

function clearActivityTimer() {
  clearTimeout(inactivityTimer);
  inactivityTimer = undefined;
  if (activityListening) {
    activityEvents.forEach(name => document.removeEventListener(name, recordActivity, true));
    activityListening = false;
  }
}

function scheduleInactivityCheck() {
  clearTimeout(inactivityTimer);
  inactivityTimer = setTimeout(() => {
    if (Date.now() - lastActivity >= INACTIVITY_MS) {
      void signOut('Nach 30 Minuten ohne Bedienung wurdest du abgemeldet.');
    } else scheduleInactivityCheck();
  }, Math.max(1000, INACTIVITY_MS - (Date.now() - lastActivity)));
}

function recordActivity() {
  const now = Date.now();
  // Mausbewegungen erzeugen keine dauernden Speicherzugriffe.
  if (now - lastActivity < 15000) return;
  lastActivity = now;
  tabStorage.setItem(ACTIVITY_KEY, String(now));
  scheduleInactivityCheck();
}

function startActivityTimer(reset = false) {
  const saved = Number(tabStorage.getItem(ACTIVITY_KEY));
  lastActivity = reset || !Number.isFinite(saved) || saved <= 0 ? Date.now() : saved;
  tabStorage.setItem(ACTIVITY_KEY, String(lastActivity));
  if (!activityListening) {
    activityEvents.forEach(name => document.addEventListener(name, recordActivity, { passive: true, capture: true }));
    activityListening = true;
  }
  scheduleInactivityCheck();
}

async function getClient() {
  if (client) return client;
  if (!clientPromise) {
    clientPromise = (async () => {
      const response = await fetch('/api/intern-config', { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error('Der interne Zugang ist gerade nicht erreichbar. Bitte versuche es erneut.');
      const config = await response.json();
      const url = new URL(config.url);
      if (url.protocol !== 'https:' || typeof config.anonKey !== 'string' || !config.anonKey || config.anonKey.startsWith('sb_secret_')) {
        throw new Error('Der interne Zugang ist noch nicht vollständig eingerichtet.');
      }
      client = createClient(url.href, config.anonKey, {
        auth: {
          storage: tabStorage,
          storageKey: SESSION_KEY,
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
          flowType: 'pkce'
        }
      });
      authSubscription = client.auth.onAuthStateChange(event => {
        // Keine weiteren Supabase-Aufrufe im Callback: das vermeidet Auth-Locks.
        if (event === 'SIGNED_OUT' && !signingOut) {
          clearActivityTimer();
          activeView = undefined;
          generation += 1;
          tabStorage.removeItem(ACTIVITY_KEY);
          notify('intern:signed-out', 'Bitte melde dich erneut an.');
        }
      }).data.subscription;
      return client;
    })().catch(() => {
      clientPromise = undefined;
      throw new Error('Der interne Zugang konnte nicht geladen werden. Bitte lade die Seite erneut.');
    });
  }
  return clientPromise;
}

async function currentMfaSession() {
  const sdk = await getClient();
  const { data, error } = await sdk.auth.getSession();
  if (error || !data.session) throw new Error('Bitte melde dich an.');
  const saved = Number(tabStorage.getItem(ACTIVITY_KEY));
  if (saved && Date.now() - saved >= INACTIVITY_MS) throw new Error('Deine Sitzung ist wegen Inaktivität abgelaufen.');
  // Mit JWT-Parameter validiert Supabase die Sitzung auch beim Server.
  const assurance = await sdk.auth.mfa.getAuthenticatorAssuranceLevel(data.session.access_token);
  if (assurance.error || assurance.data?.currentLevel !== 'aal2') {
    throw new Error('Bitte bestätige die Anmeldung mit deinem Authenticator.');
  }
  return data.session;
}

export async function requireSession() {
  try { return await currentMfaSession(); }
  catch (error) {
    const message = error.message || 'Bitte melde dich erneut an.';
    await signOut(message);
    notify('intern:auth-required', message);
    throw new Error(message);
  }
}

export async function signOut(message = '') {
  if (signingOut) return;
  signingOut = true;
  generation += 1;
  activeView = undefined;
  clearActivityTimer();
  // Private Ansichten sofort schliessen, auch wenn die Abmeldung im Netz dauert.
  notify('intern:locked', message);
  try {
    if (client) await client.auth.signOut({ scope: 'local' });
  } catch { /* Die lokale Abmeldung geschieht auch bei Verbindungsproblemen. */ }
  finally {
    tabStorage.removeItem(SESSION_KEY);
    tabStorage.removeItem(`${SESSION_KEY}-code-verifier`);
    tabStorage.removeItem(ACTIVITY_KEY);
    if (client) client.auth.stopAutoRefresh();
    authSubscription?.unsubscribe();
    authSubscription = undefined;
    client = undefined;
    clientPromise = undefined;
    signingOut = false;
    notify('intern:signed-out', message);
  }
}

function node(tag, className = '', text = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function current(view) { return activeView === view && view.generation === generation; }

function screen(view, title, description = '') {
  view.container.replaceChildren();
  const card = node('section', 'auth-card');
  card.append(node('p', 'eyebrow', 'Spielhafen · Intern'), node('h1', '', title));
  if (description) card.append(node('p', 'auth-description', description));
  const status = node('p', 'auth-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  view.container.append(card);
  return { card, status };
}

function field(form, label, options = {}) {
  const wrapper = node('label', 'field', label);
  const input = node('input');
  Object.assign(input, { required: true, ...options });
  wrapper.append(input);
  form.append(wrapper);
  return input;
}

function button(text, callback, secondary = false) {
  const element = node('button', `button${secondary ? ' secondary' : ''}`, text);
  element.type = 'button';
  if (callback) element.addEventListener('click', callback);
  return element;
}

function addCancel(card) {
  const actions = node('div', 'auth-actions');
  actions.append(button('Abmelden', () => { void signOut(); }, true));
  card.append(actions);
}

function errorText(error, fallback) {
  if (error?.status === 429 || error?.code === 'over_request_rate_limit' || error?.code === 'over_email_send_rate_limit') {
    return 'Zu viele Versuche. Bitte warte einen Moment und versuche es erneut.';
  }
  return fallback;
}

async function completeLogin(view) {
  const session = await currentMfaSession();
  if (!current(view)) return;
  startActivityTimer();
  // Die Oberfläche lädt erst jetzt ihre privaten Daten über die geschützte API.
  try {
    await view.onAuthenticated(session);
  } catch {
    if (!current(view)) return;
    const { card, status } = screen(view, 'Anmeldung bestätigt', 'Der interne Bereich konnte gerade nicht geladen werden.');
    status.textContent = 'Bitte prüfe die Verbindung und versuche es erneut.';
    card.append(status, button('Erneut laden', () => { void completeLogin(view); }));
    addCancel(card);
  }
}

function showLogin(view, message = '') {
  const { card, status } = screen(view, 'Willkommen zurück', 'Melde dich mit eurem gemeinsamen Konto und anschliessend mit dem Authenticator an.');
  const form = node('form', 'auth-form');
  const email = field(form, 'E-Mail', { type: 'email', name: 'email', autocomplete: 'username', maxLength: 254 });
  const password = field(form, 'Passwort', { type: 'password', name: 'password', autocomplete: 'current-password', maxLength: 256 });
  const submit = button('Anmelden');
  submit.type = 'submit';
  form.append(submit);
  card.append(form, status);
  status.textContent = message;
  card.append(button('Zugang wiederherstellen', () => {
    status.textContent = 'Wendet euch an den Kontoinhaber. Er kann einen neuen persönlichen Einrichtungslink für euer gemeinsames Konto erstellen lassen.';
  }, true));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!form.reportValidity() || submit.disabled) return;
    submit.disabled = true;
    status.textContent = 'Anmeldung wird geprüft …';
    try {
      const result = await client.auth.signInWithPassword({ email: email.value.trim(), password: password.value });
      password.value = '';
      if (!current(view)) return;
      if (result.error) throw result.error;
      startActivityTimer(true);
      await routeSignedIn(view);
    } catch (error) {
      if (current(view)) {
        status.textContent = errorText(error, 'Die Anmeldung hat nicht geklappt. Bitte prüfe E-Mail und Passwort.');
        submit.disabled = false;
      }
    }
  });
}

function verifiedFactors(data) {
  return (data?.all || data?.totp || []).filter(item => item.factor_type === 'totp' && item.status === 'verified');
}

async function routeSignedIn(view) {
  if (!current(view)) return;
  const assurance = await client.auth.mfa.getAuthenticatorAssuranceLevel();
  if (assurance.error) throw assurance.error;
  if (!current(view)) return;
  if (assurance.data?.currentLevel === 'aal2') return completeLogin(view);
  const factors = await client.auth.mfa.listFactors();
  if (factors.error) throw factors.error;
  if (!current(view)) return;
  const verified = verifiedFactors(factors.data);
  if (verified.length) showChallenge(view, verified);
  else showEnrollmentStart(view);
}

function codeForm(card, status, submitText, verify) {
  const form = node('form', 'auth-form');
  const code = field(form, 'Sechsstelliger Authenticator-Code', {
    type: 'text', name: 'code', inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 6, pattern: '[0-9]{6}'
  });
  code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, '').slice(0, 6); });
  const submit = button(submitText);
  submit.type = 'submit';
  form.append(submit);
  card.append(form, status);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!form.reportValidity() || submit.disabled) return;
    submit.disabled = true;
    status.textContent = 'Code wird geprüft …';
    try { await verify(code.value); }
    catch (error) {
      status.textContent = errorText(error, 'Der Code konnte nicht bestätigt werden. Bitte verwende den aktuellen Code aus deinem Authenticator.');
      code.value = '';
      submit.disabled = false;
      code.focus();
    }
  });
}

function showChallenge(view, factors) {
  const { card, status } = screen(view, 'Authenticator bestätigen', 'Öffne eure Authenticator-App und gib den aktuellen Code für Spielhafen ein.');
  let factorId = factors[0].id;
  if (factors.length > 1) {
    const wrapper = node('label', 'field', 'Authenticator auswählen');
    const select = node('select');
    factors.forEach(factor => {
      const option = node('option', '', factor.friendly_name || 'Spielhafen Authenticator');
      option.value = factor.id;
      select.append(option);
    });
    select.addEventListener('change', () => { factorId = select.value; });
    wrapper.append(select);
    card.append(wrapper);
  }
  codeForm(card, status, 'Code bestätigen', async code => {
    const result = await client.auth.mfa.challengeAndVerify({ factorId, code });
    if (result.error) throw result.error;
    if (current(view)) await completeLogin(view);
  });
  addCancel(card);
}

function showEnrollmentStart(view) {
  const { card, status } = screen(view, 'Authenticator einrichten', 'Euer Zugang bekommt zusätzlich zum Passwort einen sechsstelligen Code. Dafür könnt ihr beispielsweise Google Authenticator, Microsoft Authenticator oder eine andere TOTP-App verwenden.');
  card.append(node('p', 'auth-description', 'Wenn ihr denselben Authenticator gemeinsam nutzen möchtet, scannt den nächsten QR-Code auf beiden Geräten, bevor ihr die Einrichtung bestätigt.'));
  const start = button('QR-Code anzeigen', async () => {
    if (start.disabled) return;
    start.disabled = true;
    status.textContent = 'Authenticator wird vorbereitet …';
    try {
      const listed = await client.auth.mfa.listFactors();
      if (listed.error) throw listed.error;
      if (!current(view)) return;
      const verified = verifiedFactors(listed.data);
      if (verified.length) return showChallenge(view, verified);
      // Nur den im eigenen Tab begonnenen unbestätigten Versuch entfernen.
      // Fremde oder bereits bestätigte Faktoren bleiben unverändert.
      const pending = tabStorage.getItem(PENDING_FACTOR_KEY);
      const ownPending = listed.data?.all?.find(factor => factor.id === pending && factor.status === 'unverified');
      if (ownPending) {
        const removed = await client.auth.mfa.unenroll({ factorId: ownPending.id });
        if (removed.error) throw removed.error;
        if (!current(view)) return;
      }
      tabStorage.removeItem(PENDING_FACTOR_KEY);
      const result = await client.auth.mfa.enroll({ factorType: 'totp', friendlyName: `Spielhafen ${crypto.randomUUID().slice(0, 6)}` });
      if (result.error) throw result.error;
      tabStorage.setItem(PENDING_FACTOR_KEY, result.data.id);
      if (current(view)) showEnrollmentQr(view, result.data);
    } catch (error) {
      if (current(view)) {
        status.textContent = errorText(error, 'Der Authenticator konnte nicht vorbereitet werden. Bitte versuche es erneut oder wende dich an den Kontoinhaber.');
        start.disabled = false;
      }
    }
  });
  card.append(start, status);
  addCancel(card);
}

function showEnrollmentQr(view, factor) {
  const { card, status } = screen(view, 'QR-Code scannen', 'Füge Spielhafen in eurer Authenticator-App hinzu. Scannt diesen QR-Code bei Bedarf auf beiden Geräten und bestätigt danach mit einem aktuellen Code.');
  appendAuthenticatorQr(card,factor);
  codeForm(card, status, 'Einrichtung bestätigen', async code => {
    const result = await client.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
    if (result.error) throw result.error;
    tabStorage.removeItem(PENDING_FACTOR_KEY);
    if (current(view)) await completeLogin(view);
  });
  addCancel(card);
}

function showPasswordSetup(view) {
  const { card, status } = screen(view, 'Gemeinsames Passwort festlegen', 'Wähle ein langes Passwort für euer Spielhafen-Konto. Anschliessend richtet ihr den Authenticator ein.');
  const form = node('form', 'auth-form');
  const password = field(form, 'Neues Passwort – mindestens 12 Zeichen', { type: 'password', name: 'new-password', autocomplete: 'new-password', minLength: 12, maxLength: 256 });
  const repeated = field(form, 'Passwort wiederholen', { type: 'password', name: 'repeat-password', autocomplete: 'new-password', minLength: 12, maxLength: 256 });
  const submit = button('Passwort speichern');
  submit.type = 'submit';
  form.append(submit);
  card.append(form, status);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!form.reportValidity() || submit.disabled) return;
    if (password.value !== repeated.value) {
      status.textContent = 'Die beiden Passwörter stimmen noch nicht überein.';
      return;
    }
    submit.disabled = true;
    status.textContent = 'Passwort wird gespeichert …';
    try {
      const result = await client.auth.updateUser({ password: password.value });
      password.value = '';
      repeated.value = '';
      if (result.error) throw result.error;
      if (!current(view)) return;
      startActivityTimer(true);
      await routeSignedIn(view);
    } catch (error) {
      if (current(view)) {
        status.textContent = errorText(error, 'Das Passwort konnte nicht gespeichert werden. Bitte verwende ein anderes langes Passwort oder lasse einen neuen Einrichtungslink erstellen.');
        submit.disabled = false;
      }
    }
  });
  addCancel(card);
}

export async function renderAuth(container, onAuthenticated) {
  const view = { container, onAuthenticated, generation: ++generation };
  activeView = view;
  container.hidden = false;
  const { status, card } = screen(view, 'Geschützter Zugang', 'Anmeldung wird vorbereitet …');
  card.append(status);
  // Den einmaligen Link sofort aus der Adresszeile entfernen. Er bleibt nur hier im Speicher.
  const fragment = new URLSearchParams(location.hash.slice(1));
  const tokenHash = fragment.get('token_hash');
  const recovery = tokenHash && fragment.get('type') === 'recovery';
  if (tokenHash) history.replaceState(null, '', `${location.pathname}${location.search}`);
  try {
    await getClient();
    if (!current(view)) return;
    if (recovery) {
      const result = await client.auth.verifyOtp({ token_hash: tokenHash, type: 'recovery' });
      if (!current(view)) return;
      if (result.error || !result.data.session) {
        showLogin(view, 'Dieser Einrichtungslink ist ungültig oder abgelaufen. Bitte lasse einen neuen Link erstellen.');
        return;
      }
      startActivityTimer(true);
      if (current(view)) showPasswordSetup(view);
      return;
    }
    const session = await client.auth.getSession();
    if (!current(view)) return;
    if (session.error || !session.data.session) {
      showLogin(view);
      return;
    }
    const saved = Number(tabStorage.getItem(ACTIVITY_KEY));
    if (saved && Date.now() - saved >= INACTIVITY_MS) {
      await signOut('Nach 30 Minuten ohne Bedienung wurdest du abgemeldet.');
      return;
    }
    startActivityTimer();
    await routeSignedIn(view);
  } catch {
    if (current(view)) {
      status.textContent = 'Der Zugang konnte gerade nicht geprüft werden. Bitte lade die Seite erneut.';
      card.append(button('Erneut versuchen', () => { void renderAuth(container, onAuthenticated); }, true));
    }
  }
}

function appendAuthenticatorQr(card,factor) {
  const qr = node('img', 'auth-qr');
  const suppliedQr = factor.totp?.qr_code || '';
  if (suppliedQr.startsWith('data:image/svg+xml')) {
    const comma = suppliedQr.indexOf(',');
    if (suppliedQr.slice(0, comma).includes(';base64')) qr.src = suppliedQr;
    else {
      const content = suppliedQr.slice(comma + 1);
      let svg = content;
      try { svg = decodeURIComponent(content); } catch { /* Unkodiertes SVG der SDK. */ }
      qr.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    }
  }
  else if (suppliedQr.trim().startsWith('<svg')) qr.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(suppliedQr)}`;
  else throw new Error('Der QR-Code konnte nicht angezeigt werden.');
  qr.alt = 'QR-Code zum Einrichten des Spielhafen-Authenticators';
  qr.width = 240;
  qr.height = 240;
  card.append(qr);
  const manual = node('details');
  manual.append(node('summary', '', 'Manuell in der App einrichten'));
  manual.append(node('p', '', 'Typ: zeitbasiert (TOTP). Schlüssel:'));
  manual.append(node('code', 'auth-secret', factor.totp.secret));
  card.append(manual);
}

// Ein weiteres Handy bekommt seinen eigenen Faktor; bestätigte Geräte bleiben erhalten.
export async function renderAdditionalAuthenticator(container) {
  const ownGeneration=generation;
  const visible=()=>container.isConnected && generation===ownGeneration;
  const pendingKey='spielhafen-additional-pending-factor';
  const status=node('p','auth-status');status.setAttribute('role','status');
  const intro=node('p','panel-intro','Füge ein weiteres Handy für euer gemeinsames Konto hinzu. Beim Anmelden wählt jeder seinen eigenen Authenticator.');
  container.replaceChildren(intro,status);
  try {
    await requireSession();if(!visible())return;
    const listed=await client.auth.mfa.listFactors();if(listed.error)throw listed.error;
    if(!visible())return;
    const names=verifiedFactors(listed.data).map(f=>f.friendly_name||'Spielhafen Authenticator');
    container.append(node('p','panel-intro','Eingerichtet: '+names.join(', ')));
    const form=node('form','auth-form');
    const name=field(form,'Name des weiteren Geräts',{type:'text',maxLength:60,placeholder:'Zum Beispiel Florens – Handy'});
    const start=button('Weiteren Authenticator hinzufügen');start.type='submit';form.append(start);container.append(form);
    async function clearOwnPending() {
      const id=tabStorage.getItem(pendingKey);if(!id)return;
      const factors=await client.auth.mfa.listFactors();if(factors.error)throw factors.error;
      if(factors.data.all?.some(f=>f.id===id&&f.status==='unverified')) {
        const removed=await client.auth.mfa.unenroll({factorId:id});if(removed.error)throw removed.error;
      }
      tabStorage.removeItem(pendingKey);
    }
    form.addEventListener('submit',async event=>{
      event.preventDefault();if(start.disabled||!form.reportValidity())return;
      start.disabled=true;status.textContent='Authenticator wird vorbereitet …';
      try {
        await requireSession();if(!visible())return;
        await clearOwnPending();if(!visible())return;
        const enrolled=await client.auth.mfa.enroll({factorType:'totp',friendlyName:name.value.trim()});
        if(enrolled.error)throw enrolled.error;
        tabStorage.setItem(pendingKey,enrolled.data.id);
        if(!visible())return;
        const box=node('div');appendAuthenticatorQr(box,enrolled.data);
        box.prepend(node('p','panel-intro','Dein Kollege scannt diesen QR-Code in seiner Authenticator-App und gibt danach den angezeigten Code ein.'));
        form.hidden=true;status.textContent='';container.append(box);
        codeForm(box,status,'Weiteres Gerät bestätigen',async code=>{
          await requireSession();if(!visible())return;
          const verified=await client.auth.mfa.challengeAndVerify({factorId:enrolled.data.id,code});
          if(verified.error)throw verified.error;
          tabStorage.removeItem(pendingKey);
          if(visible()){box.replaceChildren();form.remove();container.append(node('p','notice','Das weitere Gerät ist eingerichtet. Beide Authenticator funktionieren für euer gemeinsames Konto.'));}
        });
        box.append(button('Abbrechen',async()=>{
          try{await requireSession();await clearOwnPending();if(visible())await renderAdditionalAuthenticator(container);}
          catch{if(visible())status.textContent='Der Versuch konnte nicht beendet werden. Bitte erneut anmelden.';}
        },true));
      }catch(error){if(visible()){status.textContent=errorText(error,'Die Einrichtung ist fehlgeschlagen. Prüfe den Gerätenamen und versuche es erneut.');start.disabled=false;}}
    });
  } catch {if(visible())status.textContent='Bitte melde dich erneut mit deinem Authenticator an.';}
}
