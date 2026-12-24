// Nur öffentliche Supabase-Konfiguration, niemals Service-Schlüssel oder DB-Zugang.
module.exports = function handler(req,res) {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  if(req.method!=='GET')return res.status(405).json({error:'Methode nicht erlaubt.'});
  const url=process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey=process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if(!url||!anonKey)return res.status(503).json({error:'Der interne Bereich ist noch nicht eingerichtet.'});
  return res.status(200).json({url,anonKey});
};
