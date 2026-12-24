/* Manuelles Hilfsmittel für eine reine Browser-Leseprüfung der echten Oberfläche.
   Dieses Skript erstellt niemals Buchungen oder produktive Stammdaten.

   Erstellen:
   RUN_INTERN_UI_ACCESS=1 node --env-file=.env.local test/ui-access.cjs create
   Aufräumen:
   RUN_INTERN_UI_ACCESS=1 node --env-file=.env.local test/ui-access.cjs cleanup

   Zugangsdaten werden ausschliesslich in einer lokalen Datei mit Modus 0600
   abgelegt. Bestehende Konten werden nicht verändert. */
const fs = require('node:fs');
const { randomBytes, randomUUID } = require('node:crypto');

const FILE = '/private/tmp/spielhafen-ui-test.json';
const MARKER_KEY = 'spielhafen_temporary_ui_test';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^spielhafen-ui-[0-9a-f-]{36}@example\.invalid$/;

function ensure(condition, message) { if (!condition) throw new Error(message); }
function sdkData(result, label) {
  if (result.error || !result.data) throw new Error(`${label} fehlgeschlagen (${result.error?.code || result.error?.status || 'keine Antwort'}).`);
  return result.data;
}
function privateFile() {
  const stat = fs.lstatSync(FILE);
  ensure(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Die lokale Testdatei muss eine normale Datei mit privaten Zugriffsrechten sein.');
  const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  ensure(data.version === 1 && UUID.test(data.userId) && UUID.test(data.marker) && EMAIL.test(data.email), 'Die lokale Datei enthält keinen eindeutig markierten Testzugang.');
  ensure(data.projectUrl === process.env.SUPABASE_URL, 'Die lokale Testdatei gehört zu einem anderen Supabase-Projekt.');
  return data;
}

async function main() {
  ensure(process.env.RUN_INTERN_UI_ACCESS === '1', 'Nicht gestartet: RUN_INTERN_UI_ACCESS=1 muss ausdrücklich gesetzt sein.');
  const mode = process.argv[2];
  ensure(mode === 'create' || mode === 'cleanup', 'Bitte create oder cleanup als Aktion angeben.');
  for (const key of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'POSTGRES_URL']) ensure(process.env[key], `Die Umgebung benötigt ${key}.`);
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  ensure(serviceKey, 'Die Umgebung benötigt einen serverseitigen Supabase-Schlüssel.');

  // Vor jeder Provideraktion prüfen und die Zieldatei exklusiv reservieren.
  let fileHandle;
  let saved;
  if (mode === 'create') {
    fileHandle = fs.openSync(FILE, 'wx', 0o600);
    fs.fchmodSync(fileHandle, 0o600);
  } else saved = privateFile();

  const { createClient } = require('@supabase/supabase-js');
  const { getPool } = require('../server/database.cjs');
  const OTPAuth = require('otpauth');
  const options = {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (url, config = {}) => fetch(url, { ...config, signal: config.signal || AbortSignal.timeout(25000) }) }
  };
  const admin = createClient(process.env.SUPABASE_URL, serviceKey, options);
  const userClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, options);
  let pool;

  function writeSaved() {
    // Der bereits exklusiv geöffnete Deskriptor verhindert einen Dateiaustausch.
    fs.ftruncateSync(fileHandle, 0);
    fs.writeSync(fileHandle, JSON.stringify(saved, null, 2), 0, 'utf8');
    fs.fsyncSync(fileHandle);
  }
  async function removeExactTestUser(data) {
    const found = await admin.auth.admin.getUserById(data.userId);
    if (found.error && found.error.status !== 404 && found.error.code !== 'user_not_found') {
      throw new Error('Das temporäre Konto konnte für die Bereinigung nicht geprüft werden.');
    }
    const user = found.data?.user;
    if (user) {
      ensure(user.id === data.userId && user.email === data.email && user.app_metadata?.[MARKER_KEY] === data.marker,
        'Sicherheitsabbruch: Dieses Konto ist nicht der von diesem Hilfsmittel erzeugte Testzugang.');
    }
    pool ||= getPool();
    // Ausschliesslich die zufällige UUID des oben zweifach geprüften Kontos.
    await pool.query('delete from spielhafen_internal.members where user_id=$1', [data.userId]);
    if (user) sdkData(await admin.auth.admin.deleteUser(data.userId), 'Entfernen des temporären Kontos');
  }

  try {
    if (mode === 'cleanup') {
      await removeExactTestUser(saved);
      fs.unlinkSync(FILE);
      console.log('Temporärer Browser-Testzugang und lokale Zugangsdaten vollständig entfernt.');
      return;
    }

    const marker = randomUUID();
    saved = {
      version: 1, marker, projectUrl: process.env.SUPABASE_URL,
      email: `spielhafen-ui-${randomUUID()}@example.invalid`,
      password: `${randomBytes(32).toString('base64url')}aA7!`,
      createdAt: new Date().toISOString(), status: 'creating'
    };
    const created = sdkData(await admin.auth.admin.createUser({
      email: saved.email, password: saved.password, email_confirm: true,
      app_metadata: { [MARKER_KEY]: marker }
    }), 'Erstellen des temporären Kontos');
    saved.userId = created.user.id;
    // Schon vor weiteren Netzschritten für einen möglichen Cleanup sichern.
    writeSaved();

    sdkData(await userClient.auth.signInWithPassword({ email: saved.email, password: saved.password }), 'Testanmeldung');
    const factor = sdkData(await userClient.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Temporary UI read test' }), 'TOTP-Einrichtung');
    saved.secret = factor.totp.secret;
    saved.factorId = factor.id;
    writeSaved();
    const totp = new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(saved.secret) });
    sdkData(await userClient.auth.mfa.challengeAndVerify({ factorId: factor.id, code: totp.generate() }), 'TOTP-Bestätigung');
    const assurance = sdkData(await userClient.auth.mfa.getAuthenticatorAssuranceLevel(), 'Prüfung des zweiten Faktors');
    ensure(assurance.currentLevel === 'aal2', 'Der temporäre Testzugang hat keinen bestätigten zweiten Faktor.');

    pool = getPool();
    // Einzige Änderung im produktiven Datenbankschema: temporäre Freigabe.
    // Kein on conflict/update: eine bereits bestehende UUID würde abbrechen.
    await pool.query('insert into spielhafen_internal.members(user_id) values($1)', [saved.userId]);
    saved.status = 'ready';
    saved.purpose = 'Browser-Leseprüfung; keine Buchungen oder Stammdaten ändern';
    writeSaved();
    console.log('Temporärer Browser-Testzugang mit bestätigtem Authenticator erstellt; Zugangsdaten sicher lokal gespeichert.');
  } catch (error) {
    if (mode === 'create') {
      let removed = !saved?.userId;
      if (saved?.userId) {
        try { await removeExactTestUser(saved); removed = true; }
        catch { /* Lokale Datei für einen ausdrücklich gestarteten Cleanup erhalten. */ }
      }
      if (removed) {
        if (fileHandle !== undefined) { fs.closeSync(fileHandle); fileHandle = undefined; }
        fs.unlinkSync(FILE);
      } else throw new Error('Einrichtung abgebrochen; der markierte Testzugang muss mit cleanup entfernt werden. Zugangsdaten bleiben privat lokal erhalten.');
    }
    throw error;
  } finally {
    if (fileHandle !== undefined) fs.closeSync(fileHandle);
    try { await userClient.auth.signOut({ scope: 'local' }); } catch { /* Keine Sitzungen werden gespeichert. */ }
    if (pool) await pool.end();
  }
}

main().catch(error => {
  // Keine SDK-Antworten, Geheimnisse oder Benutzerobjekte ausgeben.
  console.error(`Browser-Testzugang: ${error.message}`);
  process.exitCode = 1;
});
