// Belegbilder direkt im Browser vorbereiten. Originaldateien bleiben unverändert.
export const RECEIPT_LIMIT=3*1024*1024;
const types={pdf:'application/pdf',jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp'};

export async function validateReceipt(file,{allowLargeImages=false}={}) {
  if(!file.size)throw new Error(`«${file.name}»: Bitte eine nicht leere Datei auswählen.`);
  if(file.name.length>200)throw new Error('Bitte den Dateinamen auf höchstens 200 Zeichen kürzen.');
  const extension=file.name.split('.').pop().toLowerCase(),mime=types[extension];
  if(!mime||(file.type&&file.type!==mime))throw new Error(`«${file.name}»: Erlaubt sind PDF, JPG, PNG und WebP mit passender Dateiendung.`);
  const header=new Uint8Array(await file.slice(0,12).arrayBuffer());
  const starts=bytes=>bytes.every((value,index)=>header[index]===value);
  const valid=mime==='application/pdf'?starts([37,80,68,70,45]):mime==='image/jpeg'?starts([255,216,255]):mime==='image/png'?starts([137,80,78,71,13,10,26,10]):starts([82,73,70,70])&&[87,69,66,80].every((value,index)=>header[index+8]===value);
  if(!valid)throw new Error(`«${file.name}»: Dateiinhalt und Dateityp passen nicht zusammen.`);
  if(file.size>RECEIPT_LIMIT&&!(allowLargeImages&&mime.startsWith('image/')))throw new Error(`«${file.name}»: ${mime==='application/pdf'?'PDFs dürfen höchstens 3 MB gross sein.':'Die Datei muss unter 3 MB liegen.'}`);
  return mime;
}

async function decodeImage(file) {
  if(typeof createImageBitmap==='function') {
    try{
      const bitmap=await createImageBitmap(file,{imageOrientation:'from-image'});
      return {image:bitmap,width:bitmap.width,height:bitmap.height,close:()=>bitmap.close()};
    }catch{/* Manche Browser können das Bild mit dem normalen Bilddecoder öffnen. */}
  }
  if(typeof Image!=='function')throw new Error('Der Browser kann dieses Bild nicht öffnen.');
  return new Promise((resolve,reject)=>{
    const image=new Image(),url=URL.createObjectURL(file);
    image.onload=()=>resolve({image,width:image.naturalWidth,height:image.naturalHeight,close:()=>{image.src='';URL.revokeObjectURL(url);}});
    image.onerror=()=>{URL.revokeObjectURL(url);reject(new Error('Das Bild konnte nicht geöffnet werden.'));};
    image.src=url;
  });
}

function jpegBlob(canvas,quality) {
  return new Promise((resolve,reject)=>canvas.toBlob(blob=>{
    if(!blob||blob.type!=='image/jpeg')reject(new Error('Der Browser konnte das Bild nicht als JPG speichern.'));
    else resolve(blob);
  },'image/jpeg',quality));
}

export async function prepareReceiptFile(file) {
  const mime=await validateReceipt(file,{allowLargeImages:true});
  if(file.size<=RECEIPT_LIMIT)return file;
  if(!mime.startsWith('image/'))return file; // Zu grosse PDFs wurden oben bereits abgewiesen.
  let decoded,canvas;
  try{
    decoded=await decodeImage(file);
    const {width,height}=decoded;
    if(!width||!height)throw new Error('Das Bild hat keine gültige Grösse.');
    canvas=document.createElement('canvas');
    const context=canvas.getContext('2d',{alpha:false});
    if(!context)throw new Error('Der Browser kann das Bild nicht verkleinern.');
    // Auch lange Kassenbelege erhalten möglichst viel Auflösung.
    // Gleichzeitig bleiben Canvas-Grösse und Speicherbedarf begrenzt.
    let scale=Math.min(1,Math.sqrt(12000000/(width*height)),10000/Math.max(width,height));
    for(let attempt=0;attempt<10;attempt++){
      canvas.width=Math.max(1,Math.floor(width*scale));canvas.height=Math.max(1,Math.floor(height*scale));
      context.imageSmoothingEnabled=true;context.imageSmoothingQuality='high';
      context.fillStyle='#ffffff';context.fillRect(0,0,canvas.width,canvas.height);
      context.drawImage(decoded.image,0,0,canvas.width,canvas.height);
      for(const quality of [.92,.86,.8]){
        const blob=await jpegBlob(canvas,quality);
        if(blob.size>0&&blob.size<=RECEIPT_LIMIT){
          const name=file.name.replace(/\.[^.]+$/,'.jpg');
          return new File([blob],name,{type:'image/jpeg',lastModified:file.lastModified});
        }
      }
      const next=scale*.85;
      if(Math.min(width,height)*next<Math.min(1000,Math.min(width,height))||Math.max(width,height)*next<Math.min(1600,Math.max(width,height)))break;
      scale=next;
    }
    throw new Error('Das Bild lässt sich nicht ausreichend lesbar unter 3 MB verkleinern. Bitte in mehreren Ausschnitten hochladen.');
  }catch(error){throw new Error(`«${file.name}»: ${error.message||'Das Bild konnte nicht verkleinert werden.'}`);}
  finally{decoded?.close();if(canvas)canvas.width=canvas.height=0;}
}
