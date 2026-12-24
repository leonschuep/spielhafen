// Einmalige echte Startdaten. Kein Betrag wird geschätzt oder erfunden.
const {createClient}=require('@supabase/supabase-js');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs');
const {getPool}=require('../server/database.cjs');
(async()=>{
 const admin=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
 const email='ahoi@spielhafen.ch';
 let user;
 const listed=await admin.auth.admin.listUsers({page:1,perPage:100});
 if(listed.error)throw listed.error;
 user=listed.data.users.find(u=>u.email===email);
 if(!user){const made=await admin.auth.admin.createUser({email,password:randomBytes(48).toString('base64url'),email_confirm:true,user_metadata:{name:'Spielhafen'}});if(made.error)throw made.error;user=made.data.user;}
 const db=await getPool().connect();
 try {
  await db.query('begin');
  await db.query('select pg_advisory_xact_lock(837214)');
  await db.query('insert into spielhafen_internal.members(user_id) values($1) on conflict do nothing',[user.id]);
  for(const [name,type] of [['Leon','person'],['Florens','person'],['Geschäftskonto','business']])await db.query('insert into spielhafen_internal.accounts(name,type) values($1,$2) on conflict(name) do nothing',[name,type]);
  for(const name of ['Depot Lörrach','Bei uns'])await db.query('insert into spielhafen_internal.locations(name) values($1) on conflict(name) do nothing',[name]);
  for(const [name,capitalized] of [['Produktion',true],['Shipping China',true],['Produktion & Shipping',true],['Depot Lörrach',true],['Zoll / Einfuhr',true],['Lieferung an Händler',false],['Werbung',false],['Gestaltung / Software',false],['Verpackung / Versand',false],['Allgemeine Verlagskosten',false]])await db.query('insert into spielhafen_internal.categories(name,capitalized) values($1,$2) on conflict(name) do nothing',[name,capitalized]);
  for(const [name,share] of [['Orell Füssli',5800],['Bider&Tanner',null]])await db.query("insert into spielhafen_internal.contacts(name,type,share_bps) values($1,'retailer',$2) on conflict(name) do nothing",[name,share]);
  const game=(await db.query("insert into spielhafen_internal.games(name,retail_price_cents) values('Speed Up',1990) on conflict(lower(name)) do update set name=excluded.name returning id")).rows[0];
  const count=await db.query('select 1 from spielhafen_internal.batches where game_id=$1 limit 1',[game.id]);
  if(!count.rowCount)await db.query("insert into spielhafen_internal.batches(game_id,name,quantity,produced_on,location_id) values($1,'Anfangsbestand (Erfassung 24.12.2026)',1000,'2026-12-24',(select id from spielhafen_internal.locations where name='Depot Lörrach'))",[game.id]);
  await db.query('commit');
 } catch(error){await db.query('rollback');throw error;}finally{db.release();}
 const buckets=await admin.storage.listBuckets();if(buckets.error)throw buckets.error;
 const bucket=buckets.data.find(b=>b.id==='spielhafen-belege');
 if(bucket&&bucket.public)throw new Error('Der Belegspeicher darf nicht öffentlich sein.');
 if(!bucket){const r=await admin.storage.createBucket('spielhafen-belege',{public:false,fileSizeLimit:3145728,allowedMimeTypes:['application/pdf','image/jpeg','image/png','image/webp']});if(r.error)throw r.error;}
 // Das einmalige Geheimnis niemals in Logs oder Git ablegen.
 const link=await admin.auth.admin.generateLink({type:'recovery',email});if(link.error)throw link.error;
 const url='https://www.spielhafen.ch/intern/#token_hash='+encodeURIComponent(link.data.properties.hashed_token)+'&type=recovery';
 fs.writeFileSync('/private/tmp/spielhafen-intern-setup.json',JSON.stringify({email,url}),{mode:0o600});
 console.log('Startdaten, freigegebenes Konto und privater Belegspeicher eingerichtet. Einmaliger Zugangslink sicher lokal gespeichert.');
 await getPool().end();
})().catch(error=>{console.error('Einrichtung fehlgeschlagen:',error.code||error.name);process.exitCode=1;});
