const { Pool, types } = require('pg');
const fs = require('node:fs');
const path = require('node:path');
types.setTypeParser(20, value => Number(value));
types.setTypeParser(1082, value => value);
let pool;
function options() {
  if (!process.env.POSTGRES_URL) throw new Error('Datenbank nicht eingerichtet.');
  const url = new URL(process.env.POSTGRES_URL);
  // Explizite CA-Prüfung statt der schwächeren SSL-Optionen in Anbieter-URLs.
  ['sslmode', 'sslcert', 'sslkey', 'sslrootcert'].forEach(key => url.searchParams.delete(key));
  return { connectionString: url.toString(), ssl: { ca: fs.readFileSync(path.join(__dirname, 'supabase-ca.crt'), 'utf8'), rejectUnauthorized: true }, connectionTimeoutMillis: 10000, idleTimeoutMillis: 15000, max: 3 };
}
function getPool() { return pool ||= new Pool(options()); }
module.exports = { getPool, options };
