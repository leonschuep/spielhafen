const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

const origin='https://www.spielhafen.ch';
function events(){
  const listeners=new Map();
  return {
    addEventListener(type,fn,capture=false){const list=listeners.get(type)||[];list.push({fn,capture:!!capture});listeners.set(type,list);},
    dispatch(type,event={}){
      event.preventDefault ||= function(){this.defaultPrevented=true;};
      event.stopImmediatePropagation ||= function(){this.stopped=true;};
      const list=[...(listeners.get(type)||[])].sort((a,b)=>Number(b.capture)-Number(a.capture));
      for(const listener of list){listener.fn(event);if(event.stopped)break;}
      return event;
    }
  };
}
function element(name,...children){
  const classes=new Set(),node={name,children,inert:false,parentElement:null,...events()};
  node.classList={toggle(value,enabled){enabled?classes.add(value):classes.delete(value);},contains:value=>classes.has(value)};
  children.forEach(child=>child.parentElement=node);return node;
}
function harness({native='success',videoReady=false}={}){
  const calls={request:0,exit:0,parentMessages:[],childMessages:[],transitions:0,steps:[],hints:[]};
  const child={...events()},parent={...events()};
  const frame=element('frame'),heading=element('heading'),style=element('style'),richi=element('richi');
  const preserved=element('already-inert');preserved.inert=true;
  const section=element('section',heading,frame,style),main=element('main',section,richi);
  const header=element('header'),footer=element('footer');
  const body=element('body',header,main,footer,preserved),html=element('html',element('head'),body);
  const parentDocument={documentElement:html,querySelector(selector){assert.equal(selector,'.speedup-tutorial');return frame;},...events()};
  const button={attributes:{},setAttribute(name,value){this.attributes[name]=value;},querySelector(){return {setAttribute(){}};}};
  const childDocument={documentElement:{},fullscreenElement:null,webkitFullscreenElement:null,...events()};
  frame.contentWindow=child;
  parent.postMessage=(data,target)=>{calls.parentMessages.push({data,target});queueMicrotask(()=>parent.dispatch('message',{data,source:child,origin}));};
  child.postMessage=(data,target)=>{calls.childMessages.push({data,target});queueMicrotask(()=>child.dispatch('message',{data,source:parent,origin}));};
  const request=async function(){assert.equal(this,childDocument.documentElement);calls.request++;if(native==='reject')throw new Error('Fullscreen rejected');childDocument[native==='webkit'?'webkitFullscreenElement':'fullscreenElement']=childDocument.documentElement;childDocument.dispatch(native==='webkit'?'webkitfullscreenchange':'fullscreenchange');};
  const exit=async function(){assert.equal(this,childDocument);calls.exit++;childDocument.fullscreenElement=childDocument.webkitFullscreenElement=null;childDocument.dispatch(native==='webkit'?'webkitfullscreenchange':'fullscreenchange');};
  if(native==='webkit'){childDocument.documentElement.webkitRequestFullscreen=request;childDocument.webkitExitFullscreen=exit;}
  else if(native!=='missing'){childDocument.documentElement.requestFullscreen=request;childDocument.exitFullscreen=exit;}
  const page=fs.readFileSync(path.join(__dirname,'../erklaervideos.html'),'utf8');
  const parentScript=[...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(x=>x[1]).find(x=>x.includes('vollbild-status'));
  assert.ok(parentScript,'Elternseite enthält den Vollbild-Fallback.');
  vm.runInNewContext(parentScript,{window:parent,document:parentDocument,location:{origin}});
  const tutorial=fs.readFileSync(path.join(__dirname,'../speed-up-tutorial.html'),'utf8');
  const helper=tutorial.slice(tutorial.indexOf('// Native Vollbildansicht;'),tutorial.indexOf("$('#raus').onclick="));
  const start=tutorial.slice(tutorial.indexOf('const starte='),tutorial.indexOf('function anfang('));
  assert.ok(helper.startsWith('// Native Vollbildansicht;'));assert.ok(start.startsWith('const starte='));
  const globals={window:child,parent,document:childDocument,location:{origin},
    addEventListener:child.addEventListener,
    requestAnimationFrame:fn=>queueMicrotask(()=>fn(0)),
    setTimeout(fn,ms){const timer=setTimeout(fn,ms);timer.unref();return timer;},
    $:selector=>selector==='#voll'?button:selector==='#szene'?null:selector==='#hinweis'?{}:selector==='[data-video]'?{name:'video'}:null,
    wirdGestartet:false,modus:'start',VIDEO_BEREIT:videoReady,mitTon:false,video:false,ruhig:true,
    hinweis:text=>calls.hints.push(text),
    uebergang(fn){calls.transitions++;fn();},geh:n=>calls.steps.push(n)
  };
  const api=vm.runInNewContext(helper+'\n'+start+'\n;({voll,istVoll,starte});',globals);
  return {api,calls,child,parent,frame,button,childDocument,parentDocument,header,footer,heading,richi,preserved,html};
}
async function flush(){for(let i=0;i<12;i++)await Promise.resolve();}

test('Nativer Vollbildmodus lässt sich über denselben Knopf öffnen und schliessen',async()=>{
  const h=harness();await h.button.onclick();assert.equal(h.calls.request,1);assert.equal(h.api.istVoll(),true);assert.equal(h.button.attributes['aria-label'],'Vollbild beenden');assert.equal(h.frame.classList.contains('is-fullscreen'),false);
  await h.button.onclick();await flush();assert.equal(h.calls.exit,1);assert.equal(h.api.istVoll(),false);assert.equal(h.button.attributes['aria-pressed'],'false');
});

test('Auch die vorhandenen WebKit-Methoden werden mit ihrem Dokumentkontext verwendet',async()=>{
  const h=harness({native:'webkit'});await h.api.voll(true);assert.equal(h.calls.request,1);assert.equal(h.api.istVoll(),true);await h.api.voll(false);assert.equal(h.calls.exit,1);assert.equal(h.api.istVoll(),false);
});

for(const native of ['missing','reject'])test(`Bei ${native==='missing'?'fehlender':'abgelehnter'} Vollbild-API übernimmt der Elternrahmen und lässt sich wieder schliessen`,async()=>{
  const h=harness({native});await h.button.onclick();assert.equal(h.frame.classList.contains('is-fullscreen'),true);assert.equal(h.html.classList.contains('speedup-fullscreen'),true);assert.equal(h.button.attributes['aria-pressed'],'true');
  for(const e of [h.header,h.footer,h.heading,h.richi])assert.equal(e.inert,true);
  await h.button.onclick();await flush();assert.equal(h.frame.classList.contains('is-fullscreen'),false);assert.equal(h.api.istVoll(),false);for(const e of [h.header,h.footer,h.heading,h.richi])assert.equal(e.inert,false);assert.equal(h.preserved.inert,true,'Vorher gesperrte Inhalte bleiben gesperrt.');
});

test('Elternseite akzeptiert Vollbildnachrichten ausschliesslich vom richtigen Tutorial und Ursprung',async()=>{
  const h=harness();for(const event of [{source:{},origin},{source:h.child,origin:'https://fremd.example'}])h.parent.dispatch('message',{...event,data:{speedup:'vollbild'}});
  await flush();assert.equal(h.frame.classList.contains('is-fullscreen'),false);assert.equal(h.calls.childMessages.length,0);
});

test('Tutorial ignoriert vorgetäuschte Statusnachrichten aus anderen Fenstern oder Ursprüngen',async()=>{
  const h=harness();for(const event of [{source:{},origin},{source:h.parent,origin:'https://fremd.example'}])h.child.dispatch('message',{...event,data:{speedup:'vollbild-status',aktiv:true}});
  assert.equal(h.api.istVoll(),false);assert.equal(h.button.attributes['aria-pressed'],'false');
});

test('Escape beendet CSS-Vollbild und erreicht dabei nicht den Abbrechen-Handler des Tutorials',async()=>{
  const h=harness({native:'missing'});let cancelled=0;h.child.addEventListener('keydown',()=>cancelled++);await h.api.voll(true);
  const event=h.child.dispatch('keydown',{key:'Escape'});await flush();assert.equal(event.defaultPrevented,true);assert.equal(event.stopped,true);assert.equal(cancelled,0);assert.equal(h.api.istVoll(),false);assert.equal(h.frame.classList.contains('is-fullscreen'),false);
});

test('Start fordert Vollbild sofort im Klick an und aktiviert die Tour erst nach dessen Abschluss',async()=>{
  const h=harness();const starting=h.api.starte(false);assert.equal(h.calls.request,1);assert.equal(h.calls.transitions,0);await starting;assert.equal(h.calls.transitions,1);assert.deepEqual(h.calls.steps,[0]);
});

test('Auch der noch nicht verfügbare Video-Modus öffnet Vollbild, startet aber keine erfundene Wiedergabe',async()=>{
  const h=harness({videoReady:false});await h.api.starte(true);assert.equal(h.api.istVoll(),true);assert.equal(h.calls.request,1);assert.equal(h.calls.transitions,0);assert.equal(h.calls.hints.length,1);assert.match(h.calls.hints[0],/Video kommt bald/);
});
