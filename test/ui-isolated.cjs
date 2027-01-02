/* Browserprüfung mit dem Testschema des Integrationstests.
   Keine Freigabe im produktiven Mitgliederverzeichnis, keine echten Buchungen.
   Start: RUN_INTERN_E2E=1 RUN_INTERN_UI_E2E=1 node --env-file=.env.local test/intern-e2e.cjs
   Ende: Marker aus der privaten Zugangsdatei in die dort genannte stopFile schreiben.
   Nach spätestens 15 Minuten wird automatisch vollständig aufgeräumt. */
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const {randomUUID}=require('node:crypto');

function samplePdf() {
  const stream='BT /F1 20 Tf 45 150 Td (Spielhafen Testbeleg) Tj ET';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 220] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 220] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'];
  let pdf='%PDF-1.4\n';const offsets=[0];
  objects.forEach((object,i)=>{offsets.push(Buffer.byteLength(pdf));pdf+=`${i+1} 0 obj\n${object}\nendobj\n`;});
  const xref=Buffer.byteLength(pdf);
  pdf+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n${offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

async function serveTestUI({handler,email,password,secret}) {
  if(process.env.INTERN_TEST_SCHEMA!=='spielhafen_internal_test')throw new Error('Browserprüfung benötigt das feste Testschema.');
  const file='/private/tmp/spielhafen-isolated-ui.json',stopFile='/private/tmp/spielhafen-isolated-ui-stop',marker=randomUUID();
  const root=path.resolve(__dirname,'../dist');
  const headers=require('../vercel.json').headers.find(x=>x.source==='/intern/').headers;
  const config=require('../api/intern-config.js');
  const simulatedLostReplies=new Set();
  const server=http.createServer(async(req,res)=>{
    try{
      if(!['127.0.0.1:43991','localhost:43991'].includes(req.headers.host)){res.writeHead(403).end();return;}
      const url=new URL(req.url,'http://127.0.0.1:43991');
      res.status=n=>{res.statusCode=n;return res;};res.json=x=>{
        // Nur diese ausdrücklich benannte Testdatei: Nach erfolgreichem Speichern
        // einmal eine fehlgeschlagene Antwort simulieren. Der Retry muss denselben
        // Beleg bestätigen, ohne eine zweite Datei oder Ausgabe anzulegen.
        if(req.body?.action==='upload'&&/^ui-antwortverlust-test\.(pdf|jpg)$/.test(req.body.name||'')&&req.body.request_id&&res.statusCode===200&&!simulatedLostReplies.has(req.body.request_id)){
          simulatedLostReplies.add(req.body.request_id);res.statusCode=503;x={error:'Simulierter Antwortverlust nach dem Speichern (nur isolierter Test).'};
        }
        res.setHeader('Content-Type','application/json');res.end(JSON.stringify(x));return res;
      };res.send=x=>{res.end(x);return res;};
      req.query=Object.fromEntries(url.searchParams);
      if(url.pathname==='/api/intern-config')return config(req,res);
      if(url.pathname==='/api/intern'){
        if(req.method==='POST'){
          let body='';for await(const part of req){body+=part;if(body.length>4300000){res.writeHead(413).end();return;}}
          req.body=JSON.parse(body);
        }
        return handler(req,res);
      }
      let relative=url.pathname==='/intern/'?'intern/index.html':decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if(!/^(intern\/(index\.html|intern\.css|app\.bundle\.js|pdf-preview\.bundle\.js|pdf\.(worker|renderer)\.mjs|pdf-(fonts|cmaps)\/[\w.-]+)|assets\/(fonts\/ITCKRIST\.TTF|logo\.png))$/.test(relative)){res.writeHead(404).end();return;}
      headers.forEach(h=>res.setHeader(h.key,h.value));
      const mime={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.png':'image/png','.TTF':'font/ttf'}[path.extname(relative)]||'application/octet-stream';
      res.setHeader('Content-Type',mime);res.end(fs.readFileSync(path.join(root,relative)));
    }catch{if(!res.headersSent)res.writeHead(500);res.end('Testanfrage fehlgeschlagen.');}
  });
  let wrote=false,timer;
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(43991,'127.0.0.1',resolve);});
    fs.writeFileSync(file,JSON.stringify({email,password,secret,marker,stopFile,url:'http://127.0.0.1:43991/intern/'}),{flag:'wx',mode:0o600});wrote=true;
    console.log('Isolierte Browserprüfung auf localhost bereit; Zugangsdaten ausschliesslich privat gespeichert.');
    await new Promise(resolve=>{const start=Date.now();timer=setInterval(()=>{if(Date.now()-start>15*60*1000||(fs.existsSync(stopFile)&&fs.readFileSync(stopFile,'utf8')===marker))resolve();},1000);});
  }finally{
    clearInterval(timer);await new Promise(resolve=>server.close(resolve));
    if(wrote){fs.unlinkSync(file);if(fs.existsSync(stopFile)&&fs.readFileSync(stopFile,'utf8')===marker)fs.unlinkSync(stopFile);}
  }
}
module.exports={serveTestUI,samplePdf};
