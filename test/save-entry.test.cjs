const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../intern/save-entry.js'),'utf8').replace('export async function','async function');
const save=vm.runInNewContext(source+'; saveEntryWithReceipt');
test('Beleg kann nach Uploadfehler erneut gespeichert werden, Ausgabe wird nur einmal gebucht',async()=>{
 const progress={saved:false};let entries=0,uploads=0;
 const create=async()=>entries++;
 const upload=async()=>{uploads++;if(uploads===1)throw new Error('Verbindung unterbrochen');};
 await assert.rejects(save(progress,create,upload));
 assert.equal(progress.saved,true);
 await save(progress,create,upload);
 assert.equal(entries,1);assert.equal(uploads,2);
});
test('Fehler beim Buchen lädt keinen Beleg hoch und erlaubt einen erneuten Buchungsversuch',async()=>{
 const progress={saved:false};let entries=0,uploads=0;
 const create=async()=>{if(++entries===1)throw new Error('Nicht gespeichert');};
 await assert.rejects(save(progress,create,async()=>uploads++));
 assert.equal(progress.saved,false);assert.equal(uploads,0);
 await save(progress,create,async()=>uploads++);
 assert.equal(entries,2);assert.equal(uploads,1);
});
test('Nach Teilfehler bei mehreren Belegen werden nur die fehlenden Uploads erneut versucht',async()=>{
 const progress={saved:false};let entries=0;const attempts=[0,0,0];
 const create=async()=>entries++;
 const uploads=attempts.map((_,index)=>async()=>{attempts[index]++;if(index===1&&attempts[index]===1)throw new Error('Zweiter Upload fehlgeschlagen');});
 await assert.rejects(save(progress,create,uploads),/Zweiter Upload fehlgeschlagen/);
 assert.equal(entries,1);assert.deepEqual(attempts,[1,1,0]);
 assert.deepEqual(Array.from(progress.completedUploads),[0]);
 await save(progress,create,uploads);
 assert.equal(entries,1);assert.deepEqual(attempts,[1,2,1]);
 assert.deepEqual(Array.from(progress.completedUploads),[0,1,2]);
 await save(progress,create,uploads);
 assert.equal(entries,1);assert.deepEqual(attempts,[1,2,1]);
});
test('Einzelner bestätigter Upload wird bei Wiederholung nicht doppelt ausgeführt',async()=>{
 const progress={saved:false};let entries=0,uploads=0;
 const create=async()=>entries++,upload=async()=>uploads++;
 await save(progress,create,upload);
 await save(progress,create,upload);
 assert.equal(entries,1);assert.equal(uploads,1);
});
test('Ohne Belege bleibt das bisherige einmalige Speichern der Ausgabe möglich',async()=>{
 const progress={saved:false};let entries=0;
 const create=async()=>entries++;
 await save(progress,create);
 await save(progress,create,[]);
 assert.equal(entries,1);
});
