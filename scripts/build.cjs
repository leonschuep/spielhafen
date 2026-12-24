const fs=require('node:fs');
const path=require('node:path');
const {build}=require('esbuild');
(async()=>{
 const dest='dist';
 fs.rmSync(dest,{recursive:true,force:true});
 fs.mkdirSync(dest,{recursive:true});
 // Nur öffentliche Website-Dateien kopieren; Servercode, Belege und .env bleiben draussen.
 for(const item of fs.readdirSync('.',{withFileTypes:true})){
  if(item.isFile() && /\.(html|css|js|jpg|jpeg|png|webp|ico|svg|txt)$/i.test(item.name) && !['robots-intern.txt'].includes(item.name))fs.copyFileSync(item.name,path.join(dest,item.name));
 }
 for(const dir of ['assets','js'])fs.cpSync(dir,path.join(dest,dir),{recursive:true});
 fs.mkdirSync(path.join(dest,'intern'),{recursive:true});
 for(const file of ['index.html','intern.css'])fs.copyFileSync(path.join('intern',file),path.join(dest,'intern',file));
 await build({entryPoints:['intern/app.js'],outfile:path.join(dest,'intern/app.bundle.js'),bundle:true,minify:true,format:'esm',platform:'browser',target:['es2022'],sourcemap:false,legalComments:'none'});
 console.log('Öffentliche Website und interner Client gebaut.');
})().catch(()=>{console.error('Website-Build fehlgeschlagen.');process.exitCode=1;});
