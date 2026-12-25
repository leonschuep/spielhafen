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
 const options={bundle:true,minify:true,format:'esm',platform:'browser',target:['es2022'],sourcemap:false,legalComments:'none'};
 await build({...options,entryPoints:['intern/app.js'],outfile:path.join(dest,'intern/app.bundle.js'),external:['/intern/pdf-preview.bundle.js']});
 await build({...options,entryPoints:['intern/pdf-preview.js'],outfile:path.join(dest,'intern/pdf-preview.bundle.js')});
 for(const file of ['pdf.worker.min.mjs','pdf.renderer.min.mjs'])fs.copyFileSync(path.join('node_modules/pdfjs-dist/legacy/build',file),path.join(dest,'intern',file.replace('.min','')));
 for(const [source,target] of [['standard_fonts','pdf-fonts'],['cmaps','pdf-cmaps']])fs.cpSync(path.join('node_modules/pdfjs-dist',source),path.join(dest,'intern',target),{recursive:true});
 fs.copyFileSync('node_modules/pdfjs-dist/LICENSE',path.join(dest,'intern/PDFJS-LICENSE.txt'));
 console.log('Öffentliche Website und interner Client gebaut.');
})().catch(()=>{console.error('Website-Build fehlgeschlagen.');process.exitCode=1;});
