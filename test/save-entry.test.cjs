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
