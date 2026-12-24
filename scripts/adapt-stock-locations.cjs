// Einmalige, vom Verlag bestätigte Verteilung des Anfangsbestands.
const {getPool}=require('../server/database.cjs');
const service=require('../server/internal.cjs');
const {randomUUID}=require('node:crypto');
(async()=>{
 const pool=getPool(),db=await pool.connect();
 try{
  await db.query('begin');await db.query('select pg_advisory_xact_lock(837214)');
  const key='939a53a0-e82b-4aab-95ae-e5cbe26b59b5';
  if((await db.query('select 1 from spielhafen_internal.requests where id=$1',[key])).rowCount){await db.query('commit');console.log('Bestandsaufteilung ist bereits erfasst.');return;}
  const user=(await db.query('select user_id from spielhafen_internal.members limit 1')).rows[0]?.user_id;
  if(!user)throw new Error('Kontofreigabe fehlt.');
  const locations={};
  for(const name of ['Zuhause Florens','Zuhause Leon','Orell Füssli'])locations[name]=(await db.query('insert into spielhafen_internal.locations(name) values($1) on conflict(name) do update set name=excluded.name returning id',[name])).rows[0].id;
  const s=await service.state(db);const depot=s.locations.find(l=>l.name==='Depot Lörrach');
  const stock=s.summary.stock.filter(r=>r.location_id===depot?.id&&r.quantity>0);
  if(stock.length!==1||stock[0].quantity!==1000)throw new Error('Depotbestand hat sich geändert. Aufteilung bitte prüfen.');
  const row=stock[0];
  if(await service.available(db,row.batch_id,depot.id)!==1000)throw new Error('Es bestehen Reservierungen.');
  const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Zurich'}).format(new Date());
  for(const [name,quantity] of [['Zuhause Florens',960],['Zuhause Leon',40]]) {
   const entry=await service.create(db,'movement',{game_id:row.game_id,batch_id:row.batch_id,kind:'transfer',from_location_id:depot.id,to_location_id:locations[name],quantity,moved_on:day,note:'Bestätigte Aufteilung des Anfangsbestands: 960 Florens, 40 Leon.'});
   await db.query('insert into spielhafen_internal.audit(user_id,action,kind,entity_id,after_data,reason) values($1,$2,$3,$4,$5,$6)',[user,'create','movement',entry.id,JSON.stringify(entry),'Vom Verlag bestätigte Bestandsaufteilung']);
  }
  await service.validateAllStock(db);
  await db.query('insert into spielhafen_internal.requests(id,digest) values($1,$2)',[key,'initial-stock-allocation-960-40']);
  await db.query('commit');console.log('Bestand erfasst: 960 Zuhause Florens, 40 Zuhause Leon; Gesamtbestand 1000.');
 }catch(e){await db.query('rollback');console.error('Bestandsaufteilung abgebrochen:',e.message);process.exitCode=1;}finally{db.release();await pool.end();}
})().catch(e=>{console.error(e.code||e.name);process.exitCode=1});
