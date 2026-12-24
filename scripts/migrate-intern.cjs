// Aufruf: node --env-file=.env.local scripts/migrate-intern.cjs
const fs = require('node:fs');
const { Client } = require('pg');
const { options } = require('../server/database.cjs');
(async () => {
  const db = new Client(options());
  try {
    await db.connect();
    await db.query('begin');
    await db.query(fs.readFileSync('db/intern.sql', 'utf8'));
    await db.query('commit');
    console.log('Privates Schema eingerichtet. Keine Geschäftsbuchungen angelegt.');
  } catch (error) {
    await db.query('rollback').catch(() => {});
    console.error('Schema konnte nicht eingerichtet werden:', error.code || error.name);
    process.exitCode = 1;
  } finally { await db.end(); }
})();
