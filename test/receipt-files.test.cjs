const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {File,Blob}=require('node:buffer');

const LIMIT=3*1024*1024;
const MAGIC={pdf:[37,80,68,70,45],jpeg:[255,216,255],png:[137,80,78,71,13,10,26,10],webp:[82,73,70,70,12,0,0,0,87,69,66,80]};
function fileOf(name,type,size,magic){
  const bytes=Buffer.alloc(size);Buffer.from(magic).copy(bytes);
  return new File([bytes],name,{type,lastModified:123456});
}
function jpegBlob(size){
  const bytes=Buffer.alloc(size);Buffer.from(MAGIC.jpeg).copy(bytes);
  return new Blob([bytes],{type:'image/jpeg'});
}
function harness({encoder=()=>jpegBlob(500000),decodeError=null,width=4800,height=3600,missingBitmap=false,imageFallback=false,imageLoadError=false}={}){
  const calls={decode:[],encode:[],draw:[],fill:[],canvases:[],closed:0,images:[],createdUrls:[],revokedUrls:[]};
  const bitmap={width,height,close(){calls.closed++;}};
  const document={createElement(tag){
    assert.equal(tag,'canvas');
    let fillStyle='';
    const context={
      set fillStyle(value){fillStyle=value;},get fillStyle(){return fillStyle;},
      fillRect(...args){calls.fill.push({fillStyle,args});},
      drawImage(...args){calls.draw.push(args);},
      imageSmoothingEnabled:true,imageSmoothingQuality:'high'
    };
    const canvas={width:0,height:0,getContext(){return context;},toBlob(callback,type,quality){
      const attempt={type,quality,width:canvas.width,height:canvas.height};calls.encode.push(attempt);
      callback(encoder(attempt,calls.encode.length));
    }};
    calls.canvases.push(canvas);return canvas;
  }};
  const source=fs.readFileSync(path.join(__dirname,'../intern/receipt-files.js'),'utf8')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g,'');
  const globals={File,Blob,Uint8Array,ArrayBuffer,Math,console,document};
  if(!missingBitmap)globals.createImageBitmap=async(file,options)=>{
    calls.decode.push({file,options});if(decodeError)throw decodeError;return bitmap;
  };
  if(imageFallback){
    globals.URL={
      createObjectURL(file){const url='blob:test-receipt-'+calls.createdUrls.length;calls.createdUrls.push({file,url});return url;},
      revokeObjectURL(url){calls.revokedUrls.push(url);}
    };
    globals.Image=class {
      constructor(){this.naturalWidth=width;this.naturalHeight=height;this._src='';calls.images.push(this);}
      set src(value){this._src=value;if(value)Promise.resolve().then(()=>imageLoadError?this.onerror():this.onload());}
      get src(){return this._src;}
    };
  }
  const api=vm.runInNewContext(source+'\n;({RECEIPT_LIMIT,validateReceipt,prepareReceiptFile});',globals);
  return {api,calls};
}
function assertCleaned(calls){
  assert.equal(calls.closed,1,'Das decodierte Bild muss wieder freigegeben werden.');
  assert.ok(calls.canvases.length>0);
  for(const canvas of calls.canvases){assert.equal(canvas.width,0);assert.equal(canvas.height,0);}
}

test('Kleine Belege und Bilder bis exakt 3 MB bleiben dieselbe unveränderte Datei',async()=>{
  const {api,calls}=harness();assert.equal(api.RECEIPT_LIMIT,LIMIT);
  for(const [name,type,magic,size] of [
    ['Rechnung.pdf','application/pdf',MAGIC.pdf,100],
    ['Foto.jpg','image/jpeg',MAGIC.jpeg,100],
    ['Foto.png','image/png',MAGIC.png,100],
    ['Foto.webp','image/webp',MAGIC.webp,100],
    ['Grenze.jpg','image/jpeg',MAGIC.jpeg,LIMIT]
  ]){
    const file=fileOf(name,type,size,magic);const result=await api.prepareReceiptFile(file);
    assert.equal(result,file);assert.deepEqual(Buffer.from(await result.arrayBuffer()),Buffer.from(await file.arrayBuffer()));
  }
  assert.equal(calls.decode.length,0);assert.equal(calls.encode.length,0);
});

test('Grosse PDFs bleiben gesperrt und werden niemals an den Bilddecoder übergeben',async()=>{
  const {api,calls}=harness();const file=fileOf('Grosse-Rechnung.pdf','application/pdf',LIMIT+1,MAGIC.pdf);
  await assert.rejects(api.validateReceipt(file));
  await assert.rejects(api.validateReceipt(file,{allowLargeImages:true}));
  await assert.rejects(api.prepareReceiptFile(file));
  assert.equal(calls.decode.length,0);assert.equal(calls.encode.length,0);
});

test('Dateityp, Inhalt, leere Dateien und Dateinamen werden vor dem Decodieren geprüft',async()=>{
  const {api,calls}=harness();
  for(const file of [
    fileOf('Leer.jpg','image/jpeg',0,[]),
    fileOf('Falsch.jpg','image/jpeg',100,MAGIC.pdf),
    fileOf('Falsch.png','image/png',100,MAGIC.jpeg),
    fileOf('Falsch.webp','image/webp',100,[82,73,70,70,0,0,0,0,78,79,80,69]),
    fileOf('Nicht-erlaubt.svg','image/svg+xml',100,[60,115,118,103]),
    fileOf('x'.repeat(201)+'.jpg','image/jpeg',100,MAGIC.jpeg)
  ])await assert.rejects(api.prepareReceiptFile(file));
  const image=fileOf('Gross.png','image/png',LIMIT+1,MAGIC.png);
  await assert.rejects(api.validateReceipt(image));
  await assert.doesNotReject(()=>api.validateReceipt(image,{allowLargeImages:true}));
  assert.equal(calls.decode.length,0);
});

test('Ein grosses PNG wird proportional als JPEG unter 3 MB vorbereitet und danach nicht erneut komprimiert',async()=>{
  const {api,calls}=harness();const original=fileOf('Rechnung.FOTO.PNG','image/png',LIMIT+1000,MAGIC.png);
  const result=await api.prepareReceiptFile(original);
  assert.ok(result instanceof File);assert.notEqual(result,original);
  assert.equal(result.name,'Rechnung.FOTO.jpg');assert.equal(result.type,'image/jpeg');assert.ok(result.size>0&&result.size<=LIMIT);
  await assert.doesNotReject(()=>api.validateReceipt(result));
  assert.equal(calls.decode.length,1);assert.equal(calls.decode[0].options.imageOrientation,'from-image');
  for(const attempt of calls.encode){
    assert.equal(attempt.type,'image/jpeg');assert.ok(attempt.width<=4800&&attempt.height<=3600);
    assert.ok(Math.abs(attempt.width/attempt.height-4800/3600)<.005);
  }
  assert.ok(calls.draw.length>0);assert.ok(calls.fill.length>0,'Transparente Belege benötigen einen hellen Hintergrund vor dem JPEG-Export.');
  assertCleaned(calls);
  assert.equal(await api.prepareReceiptFile(result),result);
  assert.equal(calls.decode.length,1,'Ein vorbereiteter Datei-Blob muss bei einem erneuten Upload stabil bleiben.');
});

test('Zu grosse JPEG-Ergebnisse führen zu einer niedrigeren Qualitätsstufe',async()=>{
  const {api,calls}=harness({encoder:attempt=>jpegBlob(attempt.quality>.8?LIMIT+1000:LIMIT-1000)});
  const result=await api.prepareReceiptFile(fileOf('Scan.jpg','image/jpeg',LIMIT+1000,MAGIC.jpeg));
  assert.ok(result.size<=LIMIT);assert.ok(calls.encode.length>1);
  assert.ok(calls.encode.some(attempt=>attempt.quality<calls.encode[0].quality));
  assertCleaned(calls);
});

test('Falls die Qualitätsstufen nicht reichen, werden die Abmessungen weiter proportional reduziert',async()=>{
  const {api,calls}=harness({width:6000,height:4000,encoder:attempt=>jpegBlob(attempt.width>2500?LIMIT+1000:LIMIT-1000)});
  const result=await api.prepareReceiptFile(fileOf('Scan.webp','image/webp',LIMIT+1000,MAGIC.webp));
  assert.ok(result.size<=LIMIT);assert.ok(calls.encode.some(attempt=>attempt.width<calls.encode[0].width));
  for(const attempt of calls.encode){assert.ok(attempt.width<=6000&&attempt.height<=4000);assert.ok(Math.abs(attempt.width/attempt.height-1.5)<.005);}
  assertCleaned(calls);
});

test('Ein Decoderfehler wird als Fehler zurückgegeben und startet keinen Upload oder Encoder',async()=>{
  const {api,calls}=harness({decodeError:new Error('Fiktiver Decoderfehler')});
  await assert.rejects(api.prepareReceiptFile(fileOf('Defektes-Bild.jpg','image/jpeg',LIMIT+1,MAGIC.jpeg)));
  assert.equal(calls.decode.length,1);assert.equal(calls.encode.length,0);
});

test('Der HTML-Bilddecoder übernimmt bei fehlendem oder fehlschlagendem Bitmap-Decoder und gibt die Blob-URL frei',async t=>{
  for(const missingBitmap of [true,false])await t.test(missingBitmap?'Bitmap-Decoder fehlt':'Bitmap-Decoder schlägt fehl',async()=>{
    const {api,calls}=harness({missingBitmap,imageFallback:true,decodeError:new Error('Fiktiver Bitmap-Decoderfehler')});
    const file=fileOf('Fallback-Beleg.png','image/png',LIMIT+1,MAGIC.png);
    const result=await api.prepareReceiptFile(file);
    assert.equal(result.name,'Fallback-Beleg.jpg');assert.equal(result.type,'image/jpeg');assert.ok(result.size<=LIMIT);
    assert.equal(calls.decode.length,missingBitmap?0:1);assert.equal(calls.images.length,1);
    assert.equal(calls.createdUrls.length,1);assert.equal(calls.createdUrls[0].file,file);
    assert.deepEqual(calls.revokedUrls,[calls.createdUrls[0].url]);
    assert.equal(calls.images[0].src,'','Der HTML-Bilddecoder muss seine Bildreferenz nach dem Export freigeben.');
    assert.equal(calls.draw[0][0],calls.images[0]);assert.equal(calls.closed,0);
    for(const canvas of calls.canvases){assert.equal(canvas.width,0);assert.equal(canvas.height,0);}
  });
});

test('Auch ein Fehler des HTML-Bilddecoders gibt die Blob-URL frei und startet keinen Encoder',async()=>{
  const {api,calls}=harness({missingBitmap:true,imageFallback:true,imageLoadError:true});
  await assert.rejects(api.prepareReceiptFile(fileOf('Defekter-Fallback.jpg','image/jpeg',LIMIT+1,MAGIC.jpeg)));
  assert.equal(calls.createdUrls.length,1);assert.deepEqual(calls.revokedUrls,[calls.createdUrls[0].url]);
  assert.equal(calls.encode.length,0);assert.equal(calls.canvases.length,0);
});

test('Auch bei einem fehlschlagenden Encoder werden Bitmap und Canvas freigegeben',async()=>{
  const {api,calls}=harness({encoder:()=>null});
  await assert.rejects(api.prepareReceiptFile(fileOf('Grosses-Bild.png','image/png',LIMIT+1,MAGIC.png)));
  assertCleaned(calls);
});
