const service=require('../server/internal.cjs');
const {getPool}=require('../server/database.cjs');
const {taxReport}=require('../server/tax-report.cjs');
module.exports = async function handler(req,res) {
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Robots-Tag','noindex, nofollow, noarchive');
  try {
    if(!['GET','POST'].includes(req.method))return res.status(405).json({error:'Methode nicht erlaubt.'});
    const user=await service.authenticate(req);
    if(req.method==='GET') {
      if(req.query.action==='document') {
        const {doc,bytes}=await service.document(req.query.id);
        res.setHeader('Content-Type',doc.mime);
        res.setHeader('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(doc.name)}`);
        return res.status(200).send(bytes);
      }
      if(req.query.action==='tax') {
        const year=Number(req.query.year);const current=Number(new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Zurich'}).format(new Date()).slice(0,4));
        service.ensure(Number.isInteger(year)&&year>=2000&&year<=current,'Bitte ein gültiges Berichtsjahr auswählen.');
        return res.status(200).json(taxReport(await service.state(getPool()),year));
      }
      service.ensure(req.query.action==='state','Unbekannte Abfrage.');
      const filter={game_id:req.query.game_id?service.uuid(req.query.game_id):null,from:service.date(req.query.from,true),to:service.date(req.query.to,true)};
      service.ensure(!filter.from||!filter.to||filter.from<=filter.to,'Der Zeitraum ist ungültig.');
      return res.status(200).json(await service.state(getPool(),filter));
    }
    const origin=req.headers.origin;
    const host=req.headers.host;
    const origins=[`https://${host}`,'https://www.spielhafen.ch','https://spielhafen.ch'];
    if(process.env.VERCEL_ENV!=='production')origins.push(`http://${host}`);
    service.ensure(origins.includes(origin),'Diese Anfrage ist nicht zulässig.',403);
    service.ensure((req.headers['content-type']||'').startsWith('application/json'),'JSON erwartet.',415);
    service.ensure(Number(req.headers['content-length']||0)<=4300000,'Anfrage zu gross.',413);
    const body=req.body;
    service.ensure(body&&typeof body==='object'&&!Array.isArray(body),'Ungültige Anfrage.');
    const result=body.action==='upload'?await service.upload(user,body):await service.mutate(user,body);
    return res.status(200).json(result);
  } catch(error) {
    const messages={23505:'Dieser Eintrag existiert bereits.',23503:'Ein verknüpfter Eintrag fehlt.',23514:'Die Angaben sind nicht gültig.','22P02':'Eine Angabe hat ein ungültiges Format.',57014:'Die Anfrage dauerte zu lange. Bitte erneut versuchen.'};
    const status=error.status || (messages[error.code]?400:500);
    if(status===500)console.error('Intern-Anfrage fehlgeschlagen',error.code||error.name);
    return res.status(status).json({error:error.status?error.message:messages[error.code]||'Die Anfrage konnte nicht verarbeitet werden. Bitte erneut versuchen.'});
  }
};
