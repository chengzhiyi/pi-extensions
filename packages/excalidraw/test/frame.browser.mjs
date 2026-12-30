import assert from 'node:assert/strict';
import {chromium} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
async function launchBrowser() {
  try {
    return await chromium.launch({headless:true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? {executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH} : {})});
  } catch (err) {
    if (!process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && /Executable doesn't exist/i.test(String(err))) {
      return await chromium.launch({headless:true, channel:'chrome'});
    }
    throw err;
  }
}
const browser=await launchBrowser();
try {
 const page=await browser.newPage(); const unexpected=[], errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async route=>{
   const url=new URL(route.request().url());
   if(url.hostname==='host.test') return route.fulfill({contentType:'text/html',body:'<iframe style="width:1000px;height:750px" src="http://plugin.test/frame.html?parentOrigin=http%3A%2F%2Fhost.test&pluginId=excalidraw&generation=7&mountId=editor-1"></iframe>'});
   if(url.hostname!=='plugin.test') {unexpected.push(url.href);return route.abort();}
   const path=resolve('dist',url.pathname.slice(1));
   if(!path.startsWith(resolve('dist')+'/')) return route.abort();
   try {await route.fulfill({body:await readFile(path),contentType:({'.js':'text/javascript','.css':'text/css','.html':'text/html','.woff2':'font/woff2'})[extname(path)]??'application/octet-stream'});} catch {await route.abort();}
 });
 await page.goto('http://host.test'); await page.waitForTimeout(500);
 await page.evaluate(async()=>{
   const frame=document.querySelector('iframe'); const channel=new MessageChannel();
   const messages=[]; window.received=messages;
   channel.port1.onmessage=e=>{messages.push(e.data); if(e.data.type==='request') {
     let value=null;
     if(e.data.method==='action') {
       const {action,input}=e.data.input;
       if(action==='get') value={id:'drawing',title:'中文图稿',revision:0,path:null,diskHash:null,savedRevision:null,candidate:null,scene:{type:'excalidraw',version:2,source:'pi-webapp',elements:[],appState:{viewBackgroundColor:'#ffffff'},files:{}}};
       if(action==='sync') value={id:'drawing',title:'中文图稿',revision:input.revision+1,path:null,diskHash:null,savedRevision:null,candidate:null,scene:input.scene};
     }
     channel.port1.postMessage({type:'response',id:e.data.id,ok:true,value});
   }};
   channel.port1.start(); window.rpcPort=channel.port1;
   // Wrong generation must not consume the one-shot handshake.
   frame.contentWindow.postMessage({type:'pi:hosted:connect',protocol:1,pluginId:'excalidraw',generation:6,mountId:'editor-1'},'http://plugin.test',[channel.port2]);
 });
 // Use a fresh channel for the accepted connection; stale handshake was ignored.
 await page.evaluate(()=>{
   const channel=new MessageChannel(); window.rpcPort.close();
   window.draft={id:'drawing',title:'中文图稿',revision:0,path:null,diskHash:null,savedRevision:null,candidate:null,scene:{type:'excalidraw',version:2,source:'pi-webapp',elements:[],appState:{viewBackgroundColor:'#ffffff'},files:{}}};
   channel.port1.onmessage=e=>{window.received.push(e.data); if(e.data.type==='request') {
     let value=null;
     if(e.data.method==='action') {
       const {action,input}=e.data.input;
       if(action==='sync') {
         const contentChanged = JSON.stringify(window.draft.scene.elements.map(el=>el.id)) !== JSON.stringify(input.scene.elements.map(el=>el.id));
         window.draft.scene=input.scene; window.draft.revision++;
         if(!contentChanged && window.draft.history?.length && window.draft.history.at(-1).afterRevision===window.draft.revision-1) {
           window.draft.history.at(-1).afterRevision=window.draft.revision;
         }
       }
       if(action==='accept') {
         window.draft.history=[...(window.draft.history??[]),{id:input.candidateId,candidateId:input.candidateId,beforeRevision:window.draft.revision,afterRevision:window.draft.revision+1,scene:structuredClone(window.draft.scene)}];
         window.draft.scene=input.scene; window.draft.revision++; window.draft.candidate=null;
       }
       if(action==='undo') {
         const idx=(window.draft.history??[]).findIndex(h=>h.candidateId===input.candidateId);
         const entry=idx>=0?window.draft.history[idx]:window.draft.history?.at(-1);
         window.draft.scene=structuredClone(entry.scene); window.draft.revision++;
         const rest=(window.draft.history??[]).slice(0,idx>=0?idx:(window.draft.history?.length??1)-1);
         if(rest.length) window.draft.history=rest; else delete window.draft.history;
       }
       if(['get','sync','accept','undo','reject','initialize'].includes(action)) value=structuredClone(window.draft);
     }
     channel.port1.postMessage({type:'response',id:e.data.id,ok:true,value});
   }};
   channel.port1.start();window.rpcPort=channel.port1;
   document.querySelector('iframe').contentWindow.postMessage({type:'pi:hosted:connect',protocol:1,pluginId:'excalidraw',generation:7,mountId:'editor-1'},'http://plugin.test',[channel.port2]);
 });
 let seq=0;
 async function rpc(method,input) {
   const id=`host-${++seq}`;
   await page.evaluate(({method,input,id})=>window.rpcPort.postMessage({type:'request',id,method,input}),{method,input,id});
   await page.waitForFunction(id=>window.received.some(m=>m.type==='response'&&m.id===id),id);
   return page.evaluate(id=>window.received.find(m=>m.type==='response'&&m.id===id),id);
 }
 assert.equal((await rpc('describe')).value.entry.label,'Excalidraw');
 assert.equal((await rpc('initialize',{kind:'editor',sessionId:'session',contentId:'drawing',locale:'zh',theme:'dark',visible:true})).ok,true);
 const frame=page.frames().find(f=>f.url().includes('plugin.test'));
 await frame.locator('.excalidraw').waitFor();
 assert.equal(await frame.locator('body').getAttribute('data-ds-dark-theme'),'');
 assert.equal((await rpc('flush')).ok,true);
 // A real native drag must become a synchronized valid scene on flush.
 await frame.locator('label').filter({has: frame.locator('[data-testid="toolbar-rectangle"]')}).click();
 const box=await frame.locator('.excalidraw').boundingBox();
 await page.mouse.move(box.x+300,box.y+300); await page.mouse.down(); await page.mouse.move(box.x+500,box.y+420); await page.mouse.up();
 assert.equal((await rpc('flush')).ok,true);
 assert.ok(await page.evaluate(()=>window.draft.scene.elements.some(e=>e.type==='rectangle')));
 assert.ok(await page.evaluate(()=>window.received.some(m=>m.type==='request'&&m.method==='action'&&m.input.action==='sync')));
 // AI patch candidate must auto-apply onto the open canvas and expose a working Undo button.
 await page.evaluate(()=>{
   window.draft.candidate={id:'ai-cand-1',baseRevision:window.draft.revision,patch:{addNodes:[{id:'ai-node',label:'AI 新增节点'}]}};
 });
 await page.waitForFunction(()=>window.draft.candidate===null && window.draft.scene.elements.some(e=>e.id==='ai-node'),{timeout:10000});
 const undoButton=frame.getByRole('button',{name:'撤回修改',exact:true});
 await undoButton.waitFor({state:'visible',timeout:10000});
 await undoButton.click();
 await page.waitForFunction(()=>!window.draft.scene.elements.some(e=>e.id==='ai-node') && !window.draft.history,{timeout:10000});
 await undoButton.waitFor({state:'hidden',timeout:10000});
 await frame.evaluate(()=>window.dispatchEvent(new CompositionEvent('compositionstart')));
 assert.equal((await rpc('flush')).ok,false);
 await frame.evaluate(()=>window.dispatchEvent(new CompositionEvent('compositionend')));
 await frame.evaluate(()=>window.dispatchEvent(new PointerEvent('pointerdown',{pointerId:99})));
 assert.equal((await rpc('freeze')).ok,false);
 await frame.evaluate(()=>window.dispatchEvent(new PointerEvent('pointerup',{pointerId:99})));
 const frozen=await rpc('freeze'); assert.equal(frozen.ok,true);
 assert.equal((await rpc('restore',frozen.value)).ok,true);
 assert.equal((await rpc('update',{sessionId:'other'})).ok,false);
 assert.equal((await rpc('update',{theme:'light'})).ok,true);
 // Verify portaled Excalidraw dialogs adopt host-aligned modal radius, backdrop blur, and non-lime export CTA.
 await frame.getByTestId('main-menu-trigger').click();
 await frame.getByTestId('clear-canvas-button').click();
 await frame.locator('.confirm-dialog .Modal__content').waitFor();
 const clearModal = await frame.evaluate(() => {
   const content = document.querySelector('.confirm-dialog .Modal__content');
   const bg = document.querySelector('.confirm-dialog .Modal__background');
   return {
     radius: getComputedStyle(content).borderRadius,
     opacity: getComputedStyle(content).opacity,
     backdrop: getComputedStyle(bg).backdropFilter,
   };
 });
 assert.equal(clearModal.radius, '24px');
 assert.equal(clearModal.opacity, '1');
 assert.match(clearModal.backdrop, /blur\(2px\)/);
 await frame.getByRole('button',{name:'取消',exact:true}).click();
 await frame.locator('.confirm-dialog .Modal__content').waitFor({state:'detached'});
 await frame.getByTestId('main-menu-trigger').click();
 await frame.getByTestId('json-export-button').click();
 await frame.locator('.ExportDialog--json .Card-button').waitFor();
 const exportModal = await frame.evaluate(() => {
   const content = document.querySelector('.Modal__content');
   const button = document.querySelector('.ExportDialog--json .Card-button');
   return {
     width: content.getBoundingClientRect().width,
     buttonBg: getComputedStyle(button).backgroundColor,
   };
 });
 assert.ok(exportModal.width <= 420, `Expected compact export modal, got ${exportModal.width}px`);
 assert.equal(exportModal.buttonBg, 'rgb(15, 17, 21)');
 await frame.locator('.excalidraw-modal-container .Modal__background').click({position:{x:5,y:5}});
 await frame.locator('.ExportDialog--json .Card-button').waitFor({state:'detached'});
 assert.equal((await rpc('dispose')).ok,true);
 assert.deepEqual(unexpected,[]); assert.deepEqual(errors,[]);
 console.log('Browser iframe handshake/native canvas/theme/busy/flush/freeze/restore/dispose passed');
} finally {await browser.close();}
