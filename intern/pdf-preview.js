// PDFs lokal im Browser zeichnen; kein externer Vorschau-Dienst.
import {getDocument,GlobalWorkerOptions} from 'pdfjs-dist/legacy/build/pdf.mjs';
GlobalWorkerOptions.workerSrc='/intern/pdf.worker.mjs';
GlobalWorkerOptions.rendererSrc='/intern/pdf.renderer.mjs';

export function renderPdfPreview(pane,data,isActive) {
  let stopped=false,pdf,pageNumber=1,rendering=false,renderTask;
  const active=()=>!stopped&&isActive();
  const controls=document.createElement('div');controls.className='pdf-controls';
  const previous=document.createElement('button'),next=document.createElement('button');
  previous.type=next.type='button';previous.className=next.className='button secondary small';
  previous.textContent='← Zurück';next.textContent='Weiter →';
  const label=document.createElement('span');label.setAttribute('role','status');
  const canvas=document.createElement('canvas');canvas.className='preview-pdf-canvas';canvas.setAttribute('role','img');
  controls.append(previous,label,next);
  const task=getDocument({data,enableXfa:false,useWasm:false,maxImageSize:16000000,canvasMaxAreaInBytes:32000000,cMapUrl:'/intern/pdf-cmaps/',cMapPacked:true,standardFontDataUrl:'/intern/pdf-fonts/'});
  const update=()=>{previous.disabled=rendering||pageNumber<=1;next.disabled=rendering||pageNumber>=pdf.numPages;label.textContent=`Seite ${pageNumber} von ${pdf.numPages}`;};
  async function draw() {
    if(!active()||rendering)return;
    rendering=true;update();
    try{
      const page=await pdf.getPage(pageNumber);if(!active())return;
      const normal=page.getViewport({scale:1});
      const width=Math.min(1100,pane.clientWidth||800),pixelRatio=Math.min(window.devicePixelRatio||1,2);
      let scale=width/normal.width*pixelRatio;
      scale=Math.min(scale,Math.sqrt(8000000/(normal.width*normal.height)));
      const viewport=page.getViewport({scale});
      canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
      canvas.setAttribute('aria-label',`PDF-Vorschau, Seite ${pageNumber} von ${pdf.numPages}`);
      renderTask=page.render({canvas,canvasContext:canvas.getContext('2d'),viewport});
      await renderTask.promise;
      if(active())canvas.dataset.rendered='true';
    }catch(error){if(active()&&error.name!=='RenderingCancelledException')label.textContent='Diese Seite konnte nicht angezeigt werden. Bitte Beleg herunterladen.';}
    finally{rendering=false;if(active()){previous.disabled=pageNumber<=1;next.disabled=pageNumber>=pdf.numPages;}}
  }
  previous.addEventListener('click',()=>{if(pageNumber>1&&!rendering){pageNumber--;void draw();}});
  next.addEventListener('click',()=>{if(pageNumber<pdf.numPages&&!rendering){pageNumber++;void draw();}});
  void task.promise.then(async document=>{
    pdf=document;if(!active()){await task.destroy();return;}
    pane.replaceChildren(controls,canvas);await draw();
  }).catch(()=>{if(active())pane.textContent='Für diesen Beleg ist keine PDF-Vorschau möglich. Bitte herunterladen; bei geschützten PDFs wird das Passwort im PDF-Programm benötigt.';});
  return ()=>{stopped=true;renderTask?.cancel();void task.destroy().catch(()=>{});canvas.width=canvas.height=0;};
}
