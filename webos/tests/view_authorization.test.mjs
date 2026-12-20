/** Host-boundary tests with a synthetic engine. These do not qualify document fidelity. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';

class Element extends EventTarget {
  children = [];
  dataset = {};
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) {this.children = children;}
  attributes = new Map();
  setAttribute(key, value) { this.attributes.set(key, value); }
  remove() {}
  showModal() {}
  close() {}
  focus() {}
  querySelector(selector) {return this.children.find(child => selector.split(',').includes(child.tagName)) || this.children.map(child => child.querySelector?.(selector)).find(Boolean);}
  get lastElementChild() { return this.children.at(-1); }
}

async function fixture({manualStart=false, signal, storage, registerChatEditor, inspectFrame, schedule = setTimeout, applySave = fn => fn(), recover, temporary = false, authorize: policy, dirty = false, write, read, list, hostResult, snapshot, inspectDocument, selection, canvas, profileId = '', allowFailure = false, activateFile, openFile, newDocument, recovery = null, resource = null} = {}) {
  const origin = 'https://example.test', authority = Object.freeze({}), window = new EventTarget();
  const calls = [], writes = [], decisions = [], replies = [], body = new Element();
  let frame, saveId = 0, stateDirty = dirty, pendingSaves = 0, stateRevision = dirty ? 1 : 0;
  const serialized = new Map();
  const state = () => ({focused:true,caret:{x:10,y:10,h:12},...canvas,document: 1, dirty: stateDirty, pendingSaves: 0,
    documents: [{id: 1, dirty: stateDirty}], documentStates: [{id: 1, revision: stateDirty ? 1 : 0}], unsavedDocuments: stateDirty ? [1] : [],
    hostDocumentVersion: 1, hostOwnsDocuments: true,
    hostDocumentState: {active:'1', documents:[{id:'1',revision:String(stateRevision),dirty:stateDirty,pendingSaves}]}});
  const emit = (data, from = frame.contentWindow, site = origin) => {
    const event = new Event('message');
    Object.defineProperties(event, {origin: {value: site}, source: {value: from}, data: {value: data}});
    window.dispatchEvent(event);
  };
  const engine = {
    uiInspect: async () => {await inspectFrame?.();return state();}, execute: async () => {},
    async request(method, args) {
      calls.push({method, args});
      if(method==='ui.focus') {
        if(Object.keys(args).length!==1 || args.label!=='Document') throw Error('Expected the document canvas label.');
        if(canvas?.dialog) throw Error('No canvas while the dialog is open.');
        if(canvas) canvas.focused=true;
        return null;
      }
      if(method==='engine.execute'&&args.command==='document.selection')return selection();
      if(method==='document.inspect'&&inspectDocument)return inspectDocument(args);
      if(method==='engine.execute'&&['text.insert','edit.pasteText'].includes(args.command)){stateDirty=true;stateRevision++;}
      if(method==='engine.execute'&&args.command==='document.recoverySnapshot')return snapshot?snapshot(String(stateRevision)):{version:1,revision:String(stateRevision),data:'opaque native model '+stateRevision};
      if(method==='engine.execute'&&args.command==='file.open')return {id:1};
      if(method==='engine.execute'&&args.command==='document.restoreSnapshot'){stateDirty=true;return {id:1,saved:false};}
      if(method==='engine.execute'&&args.command==='design.defaultSnapshot')return {version:1,styles:{styles:[]},majorFont:'Inter',minorFont:'Source Sans 3',themeColors:[[1,2,3]]};
      if(method==='engine.execute'&&args.command==='design.validateDefaults')return args.params;
      if(method==='engine.execute'&&args.command==='ui.hostDefaultsResult'&&hostResult)return hostResult(args.params);
      if (method === 'engine.execute' && args.command === 'file.save') {
        const id = ++saveId; pendingSaves++;stateRevision++;serialized.set('wordcraft-save-'+id,stateRevision);
        queueMicrotask(() => emit({type: 'wordcraft:save', id: 'wordcraft-save-' + id,
          documentId: '1', revision: String(serialized.get('wordcraft-save-'+id)), name: 'Test.docx', bytes: new ArrayBuffer(1),
          operation: 'file.save', saveAs: false, documentSave: true, path:args.params.path || 'Documents/Test.docx'}));
        return {pendingSave: id};
      }
      if (method === 'engine.execute' && args.command === 'file.saveAs') {
        const id=++saveId;pendingSaves++;stateRevision++;serialized.set('wordcraft-save-'+id,stateRevision);
        queueMicrotask(()=>emit({type:'wordcraft:save',id:'wordcraft-save-'+id,documentId:'1',revision:String(serialized.get('wordcraft-save-'+id)),name:args.params.path.split('/').at(-1),bytes:new ArrayBuffer(1),operation:'file.saveAs',saveAs:true,documentSave:true,path:args.params.path}));
        return {pendingSave:id};
      }
      return {method, ...args};
    }
  };
  const document = Object.assign(new EventTarget(), {body, createElement(tag) {
    const node = new Element();node.tagName=tag;
    if (tag === 'iframe') { frame = node; if(registerChatEditor) node.contentDocument = new Element(); node.contentWindow = Object.assign(new EventTarget(), {wordcraft: engine, focus() {},
      postMessage(data) { replies.push(data);if (['wordcraft:saved','wordcraft:save-result'].includes(data.type)) {applySave(()=>{stateDirty = stateRevision!==(serialized.get(data.id)??stateRevision);pendingSaves=0;});}if(data.type==='wordcraft:save-failed')pendingSaves=0; }}); }
    return node;
  }});
  const context = vm.createContext({document, window, location: {href: origin + '/', origin},
    URL, AbortController, DOMException, setTimeout:schedule, clearTimeout, structuredClone, Blob,
    ArrayBuffer, Uint8Array, TextEncoder, TextDecoder, btoa, queueMicrotask, crypto:webcrypto,
    MutationObserver:class {observe() {} disconnect() {}}});
  const source = await readFile(new URL('../index.mjs', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(source, {context});
  await module.link(async specifier => {
    if(specifier==='./style.css')return new vm.SyntheticModule([], () => {}, {context});
    assert(['./dialogs.mjs','./defaults.mjs','./chat-editor.mjs'].includes(specifier));
    return new vm.SourceTextModule(await readFile(new URL('../'+specifier.slice(2),import.meta.url),'utf8'),{context});
  });
  await module.evaluate();
  const view = module.namespace.mount({instanceId: 'view-1', sessionId: 'session-1', url: '/editor', authority,
    signal,resource,recovery,activateFile,openFile,newDocument,profileId,registerChatEditor,
    files: storage ?? {temporary, check() {},async list(path){return list?list(path):{entries:[]};},async mkdir(){},async read(path){return read?read(path):{sha256:resource?.sha256||'b'.repeat(64),data:new Uint8Array([1])};},async version(){return {sha256:'b'.repeat(64)};},async write(path, bytes, previous) { writes.push({path, bytes, previous}); return write ? write(path,bytes,previous) : {sha256: 'a'.repeat(64)}; }},
    authorize: async (candidate, request) => { decisions.push({candidate, request: structuredClone(request)}); return policy ? policy(candidate, request, authority) : candidate === authority; }});
  if (manualStart) return {view, frame, emit, calls, writes};
  emit({type: 'wordcraft:ready'});
  if (recover) {
    await new Promise(resolve => setImmediate(resolve));
    const dialog = view.element.lastElementChild;
    dialog.children.at(-1).children.find(n => n.textContent === 'Recover draft').dispatchEvent(new Event('click'));
  }
  if(allowFailure)await view.ready.catch(()=>{});else await view.ready; const startupCalls=structuredClone(calls);calls.length = 0; decisions.length = 0;
  return {view, authority, calls, startupCalls, decisions, writes, replies, body, emit,
    nativeEdit(dirty){stateRevision++;stateDirty=dirty;emit({type:'wordcraft:document-state',...state().hostDocumentState});},
    request: {instanceId: 'view-1', sessionId: 'session-1', documentId: '1', resourceId: resource?.path||'draft:1', command: 'text.insert', args: {text: 'authorized text'}}};
}

test('an omitted caller never inherits the human capability', async t => {
  const f = await fixture(); t.after(() => f.view.dispose());
  await assert.rejects(f.view.execute(f.request), /authoriz|denied|caller/i);
  assert.equal(f.calls.length, 0);
});

test('wrong credentials and cross-instance targets do not reach the engine', async t => {
  const f = await fixture(); t.after(() => f.view.dispose());
  await assert.rejects(f.view.execute(f.request, {}), /denied/i);
  await assert.rejects(f.view.execute({...f.request, instanceId: 'other-view'}, f.authority), /target/i);
  await assert.rejects(f.view.execute({...f.request, sessionId: 'other-session'}, f.authority), /target/i);
  await assert.rejects(f.view.execute({...f.request, resourceId: 'Documents/other.docx'}, f.authority), /denied/i);
  assert.equal(f.calls.length, 0);
});

test('authorization and execution use one captured command and argument snapshot', async t => {
  let approve, entered;
  const enteredPolicy = new Promise(resolve => { entered = resolve; });
  const f = await fixture({authorize: async () => { entered(); return new Promise(resolve => { approve = resolve; }); }});
  t.after(() => f.view.dispose());
  const pending = f.view.execute(f.request, f.authority);
  await enteredPolicy;
  f.request.command = 'file.delete'; f.request.documentId = '999'; f.request.args.text = 'changed after authorization';
  approve(true); const result = await pending;
  assert.equal(result.command, 'text.insert'); assert.equal(result.doc, 1); assert.equal(result.params.text, 'authorized text');
  assert.equal(f.decisions[0].request.operation, 'text.insert');
});

test('request capture precedes even the readiness await', async t => {
  const f = await fixture(); t.after(() => f.view.dispose());
  const pending = f.view.execute(f.request, f.authority);
  f.request.args.text = 'changed immediately';
  const result = await pending; assert.equal(result.params.text, 'authorized text');
});

test('policy can grant inspection while denying mutation to the same caller', async t => {
  const delegated = Object.freeze({});
  const f = await fixture({authorize: (candidate, request) => candidate === delegated && request.operation === 'document.inspect'});
  t.after(() => f.view.dispose());
  const result = await f.view.execute({...f.request, command: 'document.inspect'}, delegated);
  assert.equal(result.method, 'document.inspect');
  await assert.rejects(f.view.execute(f.request, delegated), /denied/i);
  assert.equal(f.calls.length, 1); assert.equal(f.writes.length, 0);
});

test('a resource rebound by human Save As invalidates a pending command target', async t => {
  let approve, entered;
  const enteredPolicy = new Promise(resolve => { entered = resolve; });
  const f = await fixture({authorize: async (candidate, request, authority) => {
    if (request.operation === 'file.saveAs') return candidate === authority;
    entered(); return new Promise(resolve => { approve = resolve; });
  }});
  t.after(() => f.view.dispose());
  const pending = f.view.execute(f.request, f.authority); await enteredPolicy;
  f.emit({type: 'wordcraft:save', id: 'wordcraft-save-99', documentId: '1', revision: '1', name: 'Renamed.docx',
    bytes: new ArrayBuffer(1), operation: 'file.saveAs', saveAs: true, documentSave: true, path:'Documents/Renamed.docx'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.writes.length, 1); approve(true);
  await assert.rejects(pending, /resource changed/i); assert.equal(f.calls.length, 0);
});

test('disposal while authorization waits prevents dispatch', async () => {
  let approve, entered;
  const enteredPolicy = new Promise(resolve => { entered = resolve; });
  const f = await fixture({authorize: async () => { entered(); return new Promise(resolve => { approve = resolve; }); }});
  const pending = f.view.execute(f.request, f.authority); await enteredPolicy;
  f.view.dispose(); approve(true); await assert.rejects(pending, error => error.name === 'AbortError');
  assert.equal(f.calls.length, 0);
});

test('close-dialog Save supplies human authority and waits for storage confirmation', async t => {
  const f = await fixture({dirty: true}); t.after(() => f.view.dispose());
  const closing = f.view.requestClose();
  await new Promise(resolve => setImmediate(resolve));
  const dialog = f.view.element.querySelector('dialog'), save = dialog.children.at(-1).children.find(node => node.textContent === 'Save');
  assert(save); save.dispatchEvent(new Event('click'));
  await new Promise(resolve => setImmediate(resolve));
  const pathDialog=f.view.element.children.filter(node=>node.tagName==='dialog').at(-1);
  pathDialog.querySelector('input').value='Documents/Test.docx';
  pathDialog.children.at(-1).children.find(node=>node.textContent==='Save').dispatchEvent(new Event('click'));
  assert.equal(await closing, true); assert.equal(f.writes.length, 1);
  assert(f.decisions.every(row => row.candidate === f.authority));
  assert.equal(f.writes[0].path, 'Documents/Test.docx');
});

test('confirmed Save As publishes its full account identity and ordinary Save reuses its revision', async t => {
  const f=await fixture({dirty:true});t.after(()=>f.view.dispose());const seen=[];
  f.view.fileBinding.subscribe(binding=>seen.push(binding));
  const saved=await f.view.execute({...f.request,command:'file.saveAs',args:{path:'Documents/Subfolder/Copy.docx'}},f.authority);
  assert.equal(saved.path,'Documents/Subfolder/Copy.docx');
  assert.equal(f.view.fileBinding.snapshot().path,saved.path);
  assert.equal(f.view.fileBinding.snapshot().revision,'a'.repeat(64));
  assert.equal(f.replies.at(-1).type,'wordcraft:save-result');
  assert.equal(f.replies.at(-1).path,saved.path);
  assert.equal(seen.at(-1).path,saved.path);
  await f.view.execute({...f.request,resourceId:saved.path,command:'file.save',args:{path:saved.path}},f.authority);
  assert.equal(f.writes[1].path,saved.path);assert.equal(f.writes[1].previous,'a'.repeat(64));
});

test('a failed Save As retains the confirmed source binding and sends failure to the engine', async t=>{
  const resource={path:'Documents/Original.docx',sha256:'b'.repeat(64)};
  const f=await fixture({resource,write:()=>{throw Error('synthetic collision');}});t.after(()=>f.view.dispose());
  await assert.rejects(f.view.execute({...f.request,command:'file.saveAs',args:{path:'Documents/Existing.docx'}},f.authority),/collision/);
  assert.equal(f.view.fileBinding.snapshot().path,resource.path);
  assert.equal(f.view.fileBinding.snapshot().revision,resource.sha256);
  assert.equal(f.replies.at(-1).type,'wordcraft:save-failed');
});

test('programmatic Open activates an existing account file without replacing the current native buffer', async t=>{
  const activated=[];
  const f=await fixture({dirty:true,activateFile:file=>{activated.push(file.path);return true;}});t.after(()=>f.view.dispose());
  const result=await f.view.execute({...f.request,command:'file.open',args:{path:'Documents/Already.docx'}},f.authority);
  assert.equal(result.status,'activated');assert.deepEqual(activated,['Documents/Already.docx']);
  assert.equal(f.calls.length,0);assert.equal(f.view.lifecycle.snapshot().dirty,true);
});

test('programmatic Open uses account versioning and the same host route for an unopened document', async t=>{
  const opened=[];
  const f=await fixture({openFile:file=>{opened.push(file);return {status:'opened'};}});t.after(()=>f.view.dispose());
  await f.view.execute({...f.request,command:'file.open',args:{path:'Documents/Other.docx'}},f.authority);
  assert.equal(opened[0].path,'Documents/Other.docx');assert.equal(opened[0].sha256,'b'.repeat(64));
  assert.equal(f.calls.length,0);
  await assert.rejects(f.view.execute({...f.request,command:'view.newWindow'},f.authority),/Desktop/);
  await assert.rejects(f.view.execute({...f.request,command:'file.open',args:{path:'../outside.docx'}},f.authority),/path/);
});

test('lifecycle pause uses a native revision lease and refuses public mutation until released',async t=>{
  const f=await fixture();t.after(()=>f.view.dispose());const before=f.view.lifecycle.snapshot();
  const lease=await f.view.lifecycle.quiesce();const pause=f.calls.at(-1);
  assert.equal(pause.args.command,'ui.hostPause');assert.equal(pause.args.params.document,'1');
  assert.equal(pause.args.params.revision,'0');assert.equal(pause.args.params.paused,true);
  assert.equal(f.view.lifecycle.snapshot().revision,before.revision);
  await assert.rejects(f.view.execute(f.request,f.authority),/paused/);
  lease.release();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.calls.at(-1).args.params.paused,false);
  await f.view.execute(f.request,f.authority);
});

test('a delayed save rebases recovery while retaining newer native edits',async t=>{
  let finish,entered;const started=new Promise(resolve=>{entered=resolve;});const drafts=[];
  const recovery={async load(){return null;},async write(value){drafts.push(structuredClone(value));},async clear(){drafts.length=0;},close(){}};
  const f=await fixture({dirty:true,recovery,write:()=>{entered();return new Promise(resolve=>{finish=resolve;});}});t.after(()=>f.view.dispose());
  const saving=f.view.execute({...f.request,command:'file.saveAs',args:{path:'Documents/Confirmed.docx'}},f.authority);await started;
  assert.equal(f.view.lifecycle.snapshot().pending,true);
  await f.view.execute(f.request,f.authority);finish({sha256:'a'.repeat(64)});await saving;await f.view.checkpoint();
  assert.equal(f.view.lifecycle.snapshot().dirty,true);
  assert.equal(drafts.at(-1).path,'Documents/Confirmed.docx');assert.equal(drafts.at(-1).revision,'a'.repeat(64));
  assert.match(drafts.at(-1).snapshot.data,/opaque native model/);
});

test('Retry keeps the intended account identity and restores public commands after an initial read failure',async t=>{
  let missing=true;
  const resource={path:'Documents/Temporary.docx',sha256:'b'.repeat(64)};
  const f=await fixture({resource,allowFailure:true,read:()=>{if(missing)throw Error('synthetic missing file');return {sha256:resource.sha256,data:new Uint8Array([1])};}});t.after(()=>f.view.dispose());
  await assert.rejects(f.view.ready,/missing file/);
  assert.equal((await f.view.inspect()).phase,'unavailable');assert.equal(f.view.fileBinding.snapshot().loaded,false);
  assert.equal((await f.view.inspect()).requestedPath,resource.path);assert.match((await f.view.inspect()).loadError,/missing file/);
  missing=false;await f.view.retry();assert.equal(f.view.fileBinding.snapshot().path,resource.path);
  await f.view.execute(f.request,f.authority);
  assert.equal(f.calls.at(-1).args.command,'text.insert');
});

test('programmatic Save with an explicit destination never opens a human path dialog',async t=>{
  const f=await fixture({dirty:true});t.after(()=>f.view.dispose());
  await f.view.execute({...f.request,command:'file.save',args:{path:'Documents/Explicit.docx'}},f.authority);
  assert.equal(f.writes[0].path,'Documents/Explicit.docx');
  assert.equal(f.view.element.children.some(n=>n.tagName==='dialog'),false);
});

test('a native revision arriving after discard confirmation prevents teardown and keeps recovery',async t=>{
  let clears=0;
  const recovery={async load(){return null;},async write(){},async clear(){clears++;},close(){}};
  const f=await fixture({dirty:true,recovery});t.after(()=>f.view.dispose());
  const closing=f.view.requestClose();await new Promise(resolve=>setImmediate(resolve));
  const dialog=f.view.element.querySelector('dialog');
  dialog.children.at(-1).children.find(n=>n.textContent==='Discard changes').dispatchEvent(new Event('click'));
  assert.equal(await closing,true);
  await f.view.execute(f.request,f.authority);
  await assert.rejects(f.view.lifecycle.commitClose(),/changed after close confirmation/);
  assert.equal(clears,0);
});

test('a Save As acknowledgement during snapshot transport cannot attach obsolete content to its new binding',async t=>{
  let release,entered,reads=0;const capturing=new Promise(resolve=>{entered=resolve;}),drafts=[];
  const recovery={async load(){return null;},async write(value){drafts.push(structuredClone(value));},async clear(){},close(){}};
  const resource={path:'Documents/Original.docx',sha256:'b'.repeat(64)};
  const f=await fixture({resource,dirty:true,recovery,snapshot:revision=>{if(++reads===1){entered();return new Promise(resolve=>{release=()=>resolve({version:1,revision,data:'obsolete snapshot before acknowledgement'});});}return {version:1,revision,data:'fresh snapshot after acknowledgement'};}});t.after(()=>f.view.dispose());
  const pending=f.view.checkpoint();await capturing;
  f.emit({type:'wordcraft:save',id:'wordcraft-save-99',documentId:'1',revision:'1',name:'New.docx',path:'Documents/New.docx',bytes:new ArrayBuffer(1),operation:'file.saveAs',saveAs:true,documentSave:true});
  await new Promise(resolve=>setImmediate(resolve));
  await f.view.execute({...f.request,resourceId:'Documents/New.docx'},f.authority);
  release();await pending;
  assert(drafts.length>0);assert(drafts.every(d=>d.path==='Documents/New.docx'&&d.revision==='a'.repeat(64)&&!d.snapshot.data.includes('obsolete')));
});

test('checkpoint requests coalesce while storage is slow and still capture the final newer edit',async t=>{
  let release,entered;const writing=new Promise(resolve=>{entered=resolve;}),drafts=[];
  const recovery={async load(){return null;},async write(value){drafts.push(structuredClone(value));if(drafts.length===1){entered();await new Promise(resolve=>{release=resolve;});}},async clear(){},close(){}};
  const f=await fixture({dirty:true,recovery});t.after(()=>f.view.dispose());
  const first=f.view.checkpoint();await writing;
  await f.view.execute(f.request,f.authority);const second=f.view.checkpoint(),third=f.view.checkpoint();
  assert.equal(first,second);assert.equal(second,third);release();await first;
  assert.equal(drafts.length,2);assert.notEqual(drafts[0].snapshot.revision,drafts[1].snapshot.revision);
});

test('the actual registered-account subject is passed as an opaque native storage profile',async t=>{
  const profileId='user:00000000-0000-0000-0000-000000000001';
  const f=await fixture({profileId});t.after(()=>f.view.dispose());
  const src=new URL(f.view.element.querySelector('iframe').src);
  assert.equal(src.searchParams.get('hostProfile'),profileId);assert.equal(src.searchParams.get('documentHost'),'1');
});

test('a failing metadata observer cannot turn a confirmed account write into a failed save',async t=>{
  const f=await fixture({dirty:true});t.after(()=>f.view.dispose());
  f.view.fileBinding.subscribe(()=>{throw Error('synthetic metadata observer failure');});
  f.view.lifecycle.subscribe(()=>{throw Error('synthetic lifecycle observer failure');});
  const saved=await f.view.execute({...f.request,command:'file.saveAs',args:{path:'Documents/Observed.docx'}},f.authority);
  assert.equal(saved.committed,true);assert.equal(f.view.fileBinding.snapshot().path,'Documents/Observed.docx');
  assert.equal(f.replies.at(-1).type,'wordcraft:save-result');assert.equal(f.replies.some(r=>r.type==='wordcraft:save-failed'),false);
});

test('document content cannot be returned after disposal invalidates an in-flight inspection',async()=>{
  let release,entered;const reading=new Promise(resolve=>{entered=resolve;});
  const f=await fixture({inspectDocument:()=>{entered();return new Promise(resolve=>{release=resolve;});}});
  const request=f.view.execute({...f.request,command:'document.inspect'},f.authority);await reading;
  f.view.dispose();release({text:'synthetic content from a disposed document'});
  await assert.rejects(request,error=>error.name==='AbortError');
});

test('native Open preserves newer typing instead of rejecting the gesture because its revision advanced',async t=>{
  const activated=[];
  const f=await fixture({dirty:true,activateFile:file=>{activated.push(file.path);return true;}});t.after(()=>f.view.dispose());
  f.emit({type:'wordcraft:document-request',document:'1',revision:'0',command:'file.open',params:{path:'Documents/Existing.docx'}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(activated,['Documents/Existing.docx']);assert.equal(f.view.lifecycle.snapshot().dirty,true);assert.equal(f.calls.length,0);
});

test('account defaults load before blank creation but never on existing-file Open',async t=>{
  const defaults={version:1,styles:{styles:[]},majorFont:'Inter',minorFont:'Source Sans 3',themeColors:[[1,2,3]]};
  const listing=async path=>({entries:path===''?[{name:'Digital-Projects',directory:true}]:path==='Digital-Projects'?[{name:'WordCraft',directory:true}]:[{name:'defaults-v1.json',directory:false,bytes:200}]});
  const fresh=await fixture({list:listing,read:async()=>({sha256:'a'.repeat(64),data:new TextEncoder().encode(JSON.stringify(defaults))})});
  t.after(()=>fresh.view.dispose());
  const commands=fresh.startupCalls.filter(c=>c.method==='engine.execute');
  assert.deepEqual(commands.map(c=>c.args.command),['design.loadDefaults','file.new']);
  assert.equal(commands[0].args.params.minorFont,'Source Sans 3');
  const opened=await fixture({resource:{path:'Documents/Existing.docx',sha256:'b'.repeat(64)},list:()=>{throw Error('Existing documents must not load defaults');}});
  t.after(()=>opened.view.dispose());
  assert.equal(opened.startupCalls.some(c=>c.args?.command==='design.loadDefaults'),false);
});

test('Set as Default requires account authorization and acknowledges only confirmed storage',async t=>{
  const denied=await fixture({authorize:(candidate,target,authority)=>candidate===authority&&target.operation!=='design.setDefault'});t.after(()=>denied.view.dispose());
  await assert.rejects(denied.view.execute({...denied.request,command:'design.setDefault'},denied.authority),/denied/);
  assert.equal(denied.writes.length,0);
  const f=await fixture({dirty:true});t.after(()=>f.view.dispose());
  const saved=await f.view.execute({...f.request,command:'design.setDefault',args:{}},f.authority);
  assert.equal(saved.committed,true);assert.equal(saved.path,'Digital-Projects/WordCraft/defaults-v1.json');
  assert.equal(f.writes.length,1);assert.equal(f.writes[0].previous,null);
  assert.equal(f.view.lifecycle.snapshot().dirty,true,'saving defaults must not mark the document saved');
  assert.equal(f.calls.at(-1).args.command,'ui.hostDefaultsResult');assert.equal(f.calls.at(-1).args.params.saved,true);
  assert(f.decisions.some(d=>d.request.resourceId==='Digital-Projects/WordCraft/defaults-v1.json'));
});

test('native ribbon defaults use the same storage path and failed writes never announce success',async t=>{
  const defaults={version:1,styles:{styles:[]},majorFont:'Inter',minorFont:'Source Sans 3',themeColors:[[1,2,3]]};
  const f=await fixture({write:async()=>{throw Object.assign(Error('changed by another window'),{status:409});}});t.after(()=>f.view.dispose());
  f.emit({type:'wordcraft:document-request',document:'1',revision:'0',command:'design.setDefault',params:{defaults}});
  for(let attempt=0;attempt<20&&!f.calls.some(c=>c.args?.command==='ui.hostDefaultsResult');attempt++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.writes.length,1);assert.equal(f.calls.at(-1).args.command,'ui.hostDefaultsResult');
  assert.equal(f.calls.at(-1).args.params.saved,false);
  assert.equal(f.calls.some(c=>c.args?.command==='design.loadDefaults'),false,'failed storage must not install an unconfirmed default');
});

test('a failed native status update cannot relabel confirmed defaults as a failed account save',async t=>{
  const f=await fixture({hostResult:async()=>{throw Error('synthetic status transport failure');}});t.after(()=>f.view.dispose());
  const saved=await f.view.execute({...f.request,command:'design.setDefault',args:{}},f.authority);
  assert.equal(saved.committed,true);assert.equal(f.writes.length,1);
  assert.equal(f.calls.some(c=>c.args?.command==='ui.hostDefaultsResult'&&c.args.params.saved===false),false);
});

test('selected-page PDF uses authorized host storage and never rebinds the document', async t => {
  const resource={path:'Documents/Source.docx',sha256:'b'.repeat(64)};
  const f=await fixture({resource,dirty:true}); t.after(()=>f.view.dispose());
  const before=f.view.fileBinding.snapshot();
  f.emit({type:'wordcraft:save',id:'wordcraft-save-98',documentId:'1',revision:'1',name:'Pages.pdf',
    bytes:new ArrayBuffer(8),operation:'file.printPdf',saveAs:false,documentSave:false,path:'Documents/Pages.pdf'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.writes.length,1);
  assert.equal(f.writes[0].path,'Documents/Pages.pdf');
  assert.equal(f.writes[0].bytes.size,8);
  assert(f.decisions.some(d=>d.request.operation==='file.printPdf'&&d.request.resourceId===resource.path));
  assert.equal(f.replies.at(-1).type,'wordcraft:saved');
  assert.deepEqual(f.view.fileBinding.snapshot(),before);
});

test('public editor focus restores native caret focus without a save or resource change', async t => {
  const resource={path:'Docs/A.docx',sha256:'b'.repeat(64)};
  const canvas={focused:false};
  const f=await fixture({resource,canvas});t.after(()=>f.view.dispose());
  const before=f.view.fileBinding.snapshot();
  const status=f.view.element.children[1].children[0];
  assert.equal(f.view.focus(),true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(status.textContent,'Opened account file: '+resource.path);
  assert.equal(canvas.focused,true);
  assert.equal(f.writes.length,0);
  assert.deepEqual(f.view.fileBinding.snapshot(),before);
});

test('an unavailable document canvas keeps the existing save status and leaves the dialog alone', async t => {
  const canvas={focused:false,dialog:'options'};
  const f=await fixture({canvas});t.after(()=>f.view.dispose());
  const status=f.view.element.children[1].children[0];
  const message=status.textContent;
  f.view.focus();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(status.textContent,message);
  assert.deepEqual(canvas,{focused:false,dialog:'options'});
  assert.equal(f.writes.length,0);
});

test('dictation replaces only the captured document selection', async t => {
  let anchor = 1;
  const f = await fixture({selection:()=>({anchor:{off:anchor},focus:{off:5}})});
  t.after(()=>f.view.dispose());
  const frame=f.view.element.querySelector('iframe');
  const stale=frame.codiVoiceCapture();
  await new Promise(resolve=>setTimeout(resolve,0));
  anchor=2;
  await assert.rejects(stale.insert('wrong selection'),/selection changed/i);
  assert.equal(f.calls.filter(c=>c.args.command==='text.insert').length,0);
  await frame.codiVoiceCapture().insert('spoken words');
  const edits=f.calls.filter(c=>c.args.command==='text.insert');
  assert.equal(edits.length,1);
  assert.equal(edits[0].args.params.text,'spoken words');
  assert.equal(edits[0].args.doc,1);
});


test('a selected page accepts dictation after the launcher takes focus, and a ribbon click clears it', async t => {
  const canvas={focused:false,window:[400,300],canvasRect:[0,75,400,225],pages:[[20,80,360,300]]};
  const f=await fixture({canvas,selection:()=>({anchor:{off:0},focus:{off:1}})});
  t.after(()=>f.view.dispose());
  const frame=f.view.element.querySelector('iframe');
  let pointerDown;
  frame.contentDocument={addEventListener(type,listener){if(type==='pointerdown')pointerDown=listener;}};
  frame.dispatchEvent(new Event('load'));
  const target={localName:'canvas',getBoundingClientRect:()=>({left:0,top:0,width:400,height:300})};
  pointerDown({target,clientX:40,clientY:120});
  await frame.codiVoiceCapture().insert('on the page');
  pointerDown({target,clientX:40,clientY:20});
  await assert.rejects(frame.codiVoiceCapture().insert('on the ribbon'),/selection changed/);
  assert.equal(f.calls.filter(c=>c.args.command==='text.insert').length,1);
});

test('guest warning remains separate from a failed save and the last confirmed path', async t => {
  const resource = {path:'Drafts/Original.docx',sha256:'b'.repeat(64)};
  const f = await fixture({resource, temporary:true, write:async () => {throw Error('No space left.');}});
  t.after(() => f.view.dispose());
  const [status,,details,warning,path] = f.view.element.children[1].children;
  const message = warning.textContent;
  await assert.rejects(f.view.execute({...f.request,command:'file.saveAs',args:{path:'Other.docx'}},f.authority), /No space left/);
  assert.equal(status.textContent, 'No space left.');
  assert.equal(warning.textContent, message);
  details.dispatchEvent(new Event('click'));
  assert.equal(path.textContent, resource.path);
  assert.equal(path.hidden, false);
  details.dispatchEvent(new Event('click'));
  assert.equal(path.hidden, true);
});

for (const temporary of [true, false]) {
  test(`document prompts describe ${temporary ? 'this tab' : 'account storage'}`, async t => {
    const resource = {path:'Documents/Handover.docx',sha256:'b'.repeat(64)};
    const f = await fixture({resource, temporary, list: () => new Promise(() => {})});
    t.after(() => f.view.dispose());
    const bar = f.view.element.children[1];
    const status = bar.children[0].textContent;
    assert.equal(bar.children.length, temporary ? 5 : 2);
    if (temporary) {
      const [, , details, warning, path] = bar.children;
      assert.match(warning.textContent, /Only in this tab.*download from Files before closing/i);
      assert.equal(details.attributes.get('aria-expanded'), 'false');
      details.dispatchEvent(new Event('click'));
      assert.equal(details.attributes.get('aria-expanded'), 'true');
      assert.equal(path.textContent, resource.path);
      assert.equal(path.hidden, true, 'expanded status already includes this path');
    }
    assert.ok(status.includes(resource.path));
    assert.match(status, temporary ? /Opened temporary file/ : /Opened account file/);
    const dialogFor = async command => {
      f.emit({type:'wordcraft:document-request', document:'1', revision:'0', command, params:{}});
      await new Promise(resolve => setImmediate(resolve));
      return f.view.element.lastElementChild;
    };
    const save = await dialogFor('file.saveAs');
    const label = save.querySelector('label');
    assert.equal(label.textContent, temporary ? 'File path in this tab' : 'Account file path');
    assert.equal(label.querySelector('input').attributes.get('aria-label'), label.textContent);
    save.dispatchEvent(new Event('cancel'));
    await new Promise(resolve => setImmediate(resolve));
    const open = await dialogFor('file.open');
    assert.equal(open.querySelector('h2').textContent, temporary ? 'Open a file in this tab' : 'Open account document');
    assert.equal(open.children[1].children[3].textContent, temporary ? 'Loading files in this tab…' : 'Loading account files…');
    open.dispatchEvent(new Event('cancel'));
    await new Promise(resolve => setImmediate(resolve));
    const path = 'Documents/Updated.docx';
    await f.view.execute({...f.request, command:'file.saveAs', args:{path}}, f.authority);
    const saved = f.view.element.children[1].children[0].textContent;
    assert.ok(saved.includes(path));
    if (temporary) {
      assert.equal(bar.children[4].textContent, path);
      assert.match(bar.children[3].textContent, /download from Files before closing/i);
    }
    assert.match(saved, temporary ? /Saved in this tab/ : /Saved to your account/);
  });
}

// Exercise the shared storage implementation when running from a WebOS checkout.
// WEBOS_TEMPORARY_FILES is the absolute path to storage/browser/temporary-files.mjs.
if (process.env.WEBOS_TEMPORARY_FILES) {
  const {createTemporaryFiles} = await import(process.env.WEBOS_TEMPORARY_FILES);
  test('renaming and replacing identical guest bytes cannot redirect WordCraft saves or stale opens', async t => {
    const {files} = createTemporaryFiles(() => true);
    const path = 'Documents/Handover.docx', renamed = 'Documents/Renamed.docx';
    const bytes = new Uint8Array([10, 20]);
    const resource = {path, ...await files.write(path, bytes)};
    const f = await fixture({resource, dirty:true, storage:files});
    t.after(() => f.view.dispose());
    await files.rename(path, renamed, resource.sha256, {previousRevision:resource.acceptedRevision});
    const replacement = await files.write(path, bytes);
    assert.equal(resource.sha256, replacement.sha256);
    assert.notEqual(resource.acceptedRevision, replacement.acceptedRevision);
    const save = () => f.view.execute({...f.request,command:'file.save',args:{path}},f.authority);
    await assert.rejects(save(), {status:409});
    assert.equal(f.replies.at(-1).type, 'wordcraft:save-failed');
    assert.equal(f.view.lifecycle.snapshot().dirty, true);
    assert.equal(f.view.fileBinding.snapshot().acceptedRevision, resource.acceptedRevision);
    assert.deepEqual(await files.version(path), replacement);
    assert.deepEqual((await files.read(renamed)).data, bytes);
    for (const restore of [false,true]) {
      const stale = await fixture({storage:files,resource:{...resource,restore},allowFailure:true});
      t.after(() => stale.view.dispose());
      await assert.rejects(stale.view.ready,/changed before opening/i);
      assert.equal(stale.startupCalls.some(call => call.args?.command==='file.open'),false);
    }
    const copy = 'Documents/Rescued.docx';
    await f.view.execute({...f.request,command:'file.saveAs',args:{path:copy}},f.authority);
    const first = await files.version(copy);
    assert.equal(f.view.fileBinding.snapshot().acceptedRevision,first.acceptedRevision);
    const seen = [];
    f.view.fileBinding.subscribe(binding => seen.push(binding));
    await f.view.execute({...f.request,resourceId:copy,command:'file.save',args:{path:copy}},f.authority);
    const second = await files.version(copy);
    assert.equal(first.sha256,second.sha256);
    assert.notEqual(first.acceptedRevision,second.acceptedRevision);
    assert.equal(seen.at(-1).acceptedRevision,second.acceptedRevision);
    assert.deepEqual(await files.version(path),replacement);
    const layout = await fixture({storage:files,resource:{path,restore:true}});
    t.after(() => layout.view.dispose());
    assert.equal(layout.view.fileBinding.snapshot().acceptedRevision, replacement.acceptedRevision);
  });
}

test('recovery retains its original pin and requires a fresh name for stale or legacy drafts', async t => {
  const path='Documents/Report.docx', sha256='a'.repeat(64);
  const acceptedRevision=webcrypto.randomUUID()+'.1', next=webcrypto.randomUUID()+'.2';
  for (const pin of [undefined,webcrypto.randomUUID()+'.1',acceptedRevision]) {
    const snapshot={version:1,data:'synthetic draft',revision:'12'};
    const loaded={path,revision:sha256,acceptedRevision:pin,snapshot};
    const captures=[],writes=[];
    const recovery={async load(){return loaded;},async write(d){captures.push(d);},async clear(){},close(){}};
    const storage={check(){},async version(){return {sha256,acceptedRevision};},async write(destination,bytes,previous,options){
      writes.push({destination,previous,options});return {sha256,acceptedRevision:next};
    }};
    const f=await fixture({recover:true,recovery,storage,resource:{path,restore:true}});
    t.after(()=>f.view.dispose());
    assert.equal((await f.view.inspect()).needsCopy,pin!==acceptedRevision);
    await f.view.checkpoint();
    assert.equal(captures.at(-1).acceptedRevision,pin);
    const save=()=>f.view.execute({...f.request,command:'file.save',args:{path}},f.authority);
    if (pin!==acceptedRevision) {
      await assert.rejects(save(),/Use Save As/);
      assert.equal(writes.length,0);
      const copy='Documents/Copy.docx';
      await f.view.execute({...f.request,command:'file.saveAs',args:{path:copy}},f.authority);
      assert.equal(writes[0].destination,copy);
      assert.equal(writes[0].previous,null);
      assert.equal(Object.hasOwn(writes[0].options,'previousRevision'),false);
    } else {
      await save();
      assert.equal(writes[0].previous,sha256);
      assert.equal(writes[0].options.previousRevision,pin);
    }
    assert.equal(f.view.fileBinding.snapshot().acceptedRevision,next);
    assert.equal((await f.view.inspect()).needsCopy,false);
  }
});

test('opening passes storage identity and requires matching content and pin together',async t=>{
  const path='Documents/Lab.docx', sha256='b'.repeat(64), acceptedRevision=webcrypto.randomUUID()+'.4';
  const storage={check(){},async version(){return {sha256,acceptedRevision};},async read(){return {data:new Uint8Array(2),sha256,acceptedRevision};}};
  const resource={path,sha256,acceptedRevision};
  const f=await fixture({resource,storage,openFile:file=>file});
  t.after(()=>f.view.dispose());
  const target=await f.view.execute({...f.request,command:'file.open',args:{path:'Documents/Other.docx'}},f.authority);
  assert.deepEqual({...target},{...resource,path:'Documents/Other.docx'});
  for (const changed of [{sha256:'a'.repeat(64)},{acceptedRevision:webcrypto.randomUUID()+'.4'}]) {
    const stale=await fixture({resource:{...resource,...changed},storage,allowFailure:true});
    t.after(()=>stale.view.dispose());
    await assert.rejects(stale.view.ready,/changed before opening/);
  }
});

test('a snapshot from before native acknowledgement cannot repopulate a clean saved document',async t=>{
  const ack=Promise.withResolvers(),capture=Promise.withResolvers(),release=Promise.withResolvers(),writes=[];
  const recovery={async load(){return null;},async write(value){writes.push(value);},async clear(){},close(){}};
  const f=await fixture({dirty:true,recovery,applySave:fn=>ack.resolve(fn),snapshot:async revision=>{
    capture.resolve();await release.promise;return {version:1,revision,data:'Café costs A B C D'};
  }});
  t.after(()=>f.view.dispose());
  const path='Documents/Café.docx';
  const saving=f.view.execute({...f.request,command:'file.saveAs',args:{path}},f.authority);
  const apply=await ack.promise;
  const pending=f.view.checkpoint();await capture.promise;apply();
  const state=await f.view.inspect(),label=f.view.element.children[1].children[0].textContent;
  release.resolve();await pending;await saving;
  assert.equal(state.resourceId,path);assert.equal(state.dirty,false);
  assert.equal(writes.length,0);
  assert.equal(state.pendingSaves,1);assert.equal(state.recovery,'writing');
  assert.doesNotMatch(label,/Saved to your account/);
  assert.equal((await f.view.inspect()).recovery,'ready');
});

test('Save As waits for durable local removal and retains edits made during cleanup',async t=>{
  for(const edit of [false,true]){
    const clearing=Promise.withResolvers(),release=Promise.withResolvers();let draft=null,completed=false;
    const recovery={async load(){return draft;},async write(value){draft=value;},
      async clear(){clearing.resolve();await release.promise;draft=null;},close(){}};
    const f=await fixture({dirty:true,recovery});t.after(()=>f.view.dispose());
    await f.view.checkpoint();assert(draft);
    const path='Documents/Café.docx';
    const saving=f.view.execute({...f.request,command:'file.saveAs',args:{path}},f.authority).then(value=>{completed=true;return value;});
    await clearing.promise;
    const state=await f.view.inspect(),early=completed,label=f.view.element.children[1].children[0].textContent;
    if(edit)await f.view.execute({...f.request,resourceId:path},f.authority);
    release.resolve();assert.equal((await saving).committed,true);
    assert.equal(early,false);assert.equal(state.pendingSaves,1);assert.equal(state.recovery,'writing');
    assert.doesNotMatch(label,/Saved to your account/);
    const final=await f.view.inspect();
    assert.equal(final.dirty,edit);assert.equal(final.recovery,edit?'stored':'ready');assert.equal(final.pendingSaves,0);
    assert.equal(f.view.element.children[1].children[0].textContent,edit?'Unsaved changes: '+path:'Saved to your account: '+path);
    if(edit){assert.equal(draft.path,path);assert.equal(draft.snapshot.revision,'3');}
    else assert.equal(draft,null);
    f.view.dispose();
  }
});

test('cleanup failure after a committed document never sends a second save result',async t=>{
  const recovery={async load(){return null;},async write(){},async clear(){throw Error('Storage unavailable');},close(){}};
  const f=await fixture({dirty:true,recovery});t.after(()=>f.view.dispose());
  const saved=await f.view.execute({...f.request,command:'file.saveAs',args:{path:'Documents/Café.docx'}},f.authority);
  assert.equal(saved.committed,true);
  assert.equal((await f.view.inspect()).recovery,'failed');
  assert.deepEqual(f.replies.map(reply=>reply.type),['wordcraft:save-result']);
});

test('a stalled frame or local transaction never replays or strands the committed account save',async t=>{
  for(const blocked of ['frame','journal']){
    const blockedAt=Promise.withResolvers(),release=Promise.withResolvers(),timers=[];
    const schedule=(callback,delay)=>{
      if(delay===30000){timers.push(callback);return;}
      return setTimeout(callback,delay);
    };
    let draft=null,acknowledge;
    const recovery={async load(){return draft;},async write(value){draft=value;},async clear(){
      if(blocked==='journal'){blockedAt.resolve();await release.promise;}
      draft=null;
    },close(){}};
    const f=await fixture({dirty:true,recovery,schedule,
      applySave:apply=>{if(blocked==='frame')acknowledge=apply;else apply();},
      inspectFrame:async()=>{if(acknowledge){blockedAt.resolve();await release.promise;}}
    });t.after(()=>f.view.dispose());
    await f.view.checkpoint();assert(draft);
    const path='Documents/Confirmed.docx';
    const saving=f.view.execute({...f.request,command:'file.saveAs',args:{path}},f.authority);
    await blockedAt.promise;
    assert.equal(await f.view.requestClose(),false);
    await assert.rejects(f.view.lifecycle.commitClose(),/current operation/);
    await assert.rejects(f.view.execute({...f.request,resourceId:path,command:'file.save',args:{path}},f.authority),/pending document/);
    assert.equal(f.writes.length,1);assert.equal(f.view.lifecycle.snapshot().pending,true);
    timers.shift()();
    const result=await saving;
    assert.equal(result.committed,true);assert.equal(result.recoveryIncomplete,true);
    assert.equal(f.writes.length,1);assert(draft);
    assert.deepEqual(f.replies.map(reply=>reply.type),['wordcraft:save-result']);
    if(acknowledge){acknowledge();acknowledge=null;release.resolve();}
    const state=await f.view.inspect();
    assert.equal(state.recovery,'failed');assert.equal(state.pendingSaves,0);
    if(blocked==='journal'){
      const closing=f.view.lifecycle.commitClose();
      timers.shift()();
      await assert.rejects(closing,/recovery timed out/);
    }
    // A subsequent edit is still recoverable, including one while clear is blocked.
    await f.view.execute({...f.request,resourceId:path},f.authority);
    release.resolve();
    await f.view.checkpoint();
    assert.equal(draft.path,path);assert.equal(draft.snapshot.revision,'3');
    assert.equal(f.writes.length,1);
    f.view.dispose();
  }
});

test('private chat registration is limited to signed-in editors and does not alter delegated execution',async t=>{
  const registrations=[];
  const options={registerChatEditor:editor=>registrations.push(editor),selection:()=>{
    const pos={story:'body',path:[0],off:0};
    return {anchor:pos,focus:pos,text:''};
  }};
  const guest=await fixture({...options,temporary:true});
  t.after(()=>guest.view.dispose());
  assert.equal(registrations.length,0);
  const app=await fixture(options);
  t.after(()=>app.view.dispose());
  assert.equal(registrations.length,1);
  const [editor]=registrations;
  assert.ok(!Object.values(app.view).includes(editor));
  assert.equal((await editor.capture()).resourceId,'draft:1');
  assert.equal(app.decisions.length,0);
  await app.view.execute(app.request,app.authority);
  assert.equal(app.decisions.length,1);
  assert.equal(app.decisions[0].request.operation,'text.insert');
  assert.equal(app.writes.length,0);
});

test('a private chat capture expires for user gestures, composition and reloaded editor frames',async t=>{
  let editor;
  const app=await fixture({registerChatEditor:value=>{editor=value;},selection:()=>{
    const pos={story:'body',path:[0],off:1};
    return {anchor:pos,focus:pos,text:''};
  }});
  t.after(()=>app.view.dispose());
  const frame=app.view.element.querySelector('iframe');
  frame.dispatchEvent(new Event('load'));
  const command=['insert-text',{mode:'at-cursor',text:'Draft text'}];
  const doc=frame.contentDocument;
  for(const event of ['pointerdown','keydown','beforeinput','input','paste','cut','drop']) {
    const {stamp}=await editor.capture();
    const before=editor.generation();
    doc.dispatchEvent(new Event(event));
    assert.ok(editor.generation()>before);
    await assert.rejects(editor.review(...command,stamp));
  }
  const pin=await editor.capture();
  doc.dispatchEvent(new Event('compositionstart'));
  assert.equal(await editor.capture(),null);
  doc.dispatchEvent(new Event('compositionend'));
  await assert.rejects(editor.review(...command,pin.stamp));
  const current=await editor.capture();
  frame.contentDocument=new EventTarget();
  frame.dispatchEvent(new Event('load'));
  assert.equal(await editor.capture(),null);
  await assert.rejects(editor.execute(...command,current.stamp,app.authority,()=>{}));
  assert.equal(app.decisions.length,0);
  assert.equal(app.writes.length,0);
});

test('a chat edit after saving a blank document replaces the saved notice until saved again',async t=>{
  let editor;
  const recovery={async load(){return null;},async write(){},async clear(){},close(){}};
  const f=await fixture({recovery,registerChatEditor:e=>{editor=e;},selection:()=>{
    const pos={story:'body',path:[0],off:0};return {anchor:pos,focus:pos,text:''};
  }});
  t.after(()=>f.view.dispose());
  const path='ticket1.docx', [status,draft]=f.view.element.children[1].children;
  await f.view.execute({...f.request,command:'file.saveAs',args:{path}},f.authority);
  assert.equal(status.textContent,'Saved to your account: '+path);
  const {stamp}=await editor.capture();
  await editor.execute('insert-text',{mode:'at-cursor',text:'Plan'},stamp,f.authority,()=>{});
  await f.view.checkpoint();
  assert.match(draft.textContent,/Not saved to your account/);
  assert.equal(status.textContent,'Unsaved changes: '+path);
  assert.equal(f.writes.length,1);
  await f.view.execute({...f.request,resourceId:path,command:'file.save',args:{path}},f.authority);
  assert.equal(status.textContent,'Saved to your account: '+path);
  assert.doesNotMatch(draft.textContent,/Not saved/);
  assert.equal(f.writes.length,2);
});

test('human edits, undo and redo track native cleanliness for opened account and tab files',async t=>{
  const path='Documents/Human.docx';
  for(const temporary of [false,true]){
    const f=await fixture({temporary,resource:{path,sha256:'b'.repeat(64)}});
    t.after(()=>f.view.dispose());
    const status=f.view.element.children[1].children[0];
    const opened=(temporary?'Opened temporary file: ':'Opened account file: ')+path;
    assert.equal(status.textContent,opened);
    for(const dirty of [true,false,true]){
      f.nativeEdit(dirty);
      assert.equal(status.textContent,dirty?'Unsaved changes: '+path:opened);
    }
    assert.equal(f.writes.length,0);
  }
});

test('a dirty state update does not replace a pending save or its failure',async t=>{
  const path='Human.docx',writing=Promise.withResolvers(),release=Promise.withResolvers();
  const f=await fixture({resource:{path,sha256:'b'.repeat(64)},write:async()=>{
    writing.resolve();await release.promise;throw Error('Save conflict. Use Save As.');
  }});
  t.after(()=>f.view.dispose());
  const status=f.view.element.children[1].children[0];
  f.nativeEdit(true);
  const save=f.view.execute({...f.request,command:'file.save',args:{path}},f.authority);
  await writing.promise;
  f.nativeEdit(true);
  assert.equal(status.textContent,'Saving to your account…');
  release.resolve();
  await assert.rejects(save,/Save conflict/);
  for(const dirty of [false,true]){
    f.nativeEdit(dirty);
    assert.equal(status.textContent,'Save conflict. Use Save As.');
  }
});

async function opening(t, options = {}) {
  const timers = [], editors = [];
  const f = await fixture({
    manualStart: true,
    schedule(callback, delay) { timers.push({callback, delay}); },
    registerChatEditor: editor => editors.push(editor),
    selection() {
      const pos = {story:'body', path:[0], off:0};
      return {anchor:pos, focus:pos, text:''};
    },
    ...options
  });
  t.after(() => f.view.dispose());
  assert.equal(editors.length, 1);
  const state = {settled:false};
  f.view.ready.then(() => { state.settled = true; }, () => { state.settled = true; });
  return {...f, timers, editor:editors[0], state};
}

test('a slow native load waits for the same document and initializes only once', {timeout:2000}, async t => {
  const f = await opening(t);
  const current = f.frame.contentWindow;
  f.emit({type:'wordcraft:ready'}, {});
  f.emit({type:'wordcraft:failed'}, current, 'https://untrusted.invalid');
  // Exhaust every scheduled startup callback, including the old two-minute deadline.
  for (const {callback} of f.timers.splice(0)) callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.settled, false);
  assert.equal((await f.view.inspect()).phase, 'loading');
  assert.equal(await f.editor.capture(), null);
  assert.equal(f.calls.length, 0);
  f.emit({type:'wordcraft:ready'});
  f.emit({type:'wordcraft:ready'});
  await f.view.ready;
  assert.equal(f.frame.contentWindow, current);
  assert.equal((await f.view.inspect()).phase, 'ready');
  assert.equal(f.calls.filter(c => c.args?.command === 'file.new').length, 1);
  assert.equal((await f.editor.capture()).resourceId, 'draft:1');
});

test('native and frame startup errors reject and a late ready cannot start the editor', {timeout:2000}, async t => {
  for (const source of ['native', 'iframe', 'error', 'unhandledrejection']) {
    const f = await opening(t);
    if (source === 'native') f.emit({type:'wordcraft:failed', error:'Native engine failed.'});
    else if (source === 'iframe') f.frame.dispatchEvent(new Event('error'));
    else {
      f.frame.dispatchEvent(new Event('load'));
      f.frame.contentWindow.dispatchEvent(new Event(source));
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.settled, true, source);
    await assert.rejects(f.view.ready, source === 'native' ? /Native engine failed/ : /WordCraft/);
    f.emit({type:'wordcraft:ready'});
    await new Promise(resolve => setImmediate(resolve));
    const state = await f.view.inspect();
    assert.equal(state.phase, 'failed');
    assert.equal(state.loaded, false);
    assert.equal(await f.editor.capture(), null);
    assert.equal(f.calls.length, 0);
    assert.equal(f.writes.length, 0);
  }
});

test('closing or cancelling a pending startup prevents late editor activity', {timeout:2000}, async t => {
  for (const how of ['close', 'cancel', 'during-inspect']) {
    const gate = Promise.withResolvers(), controller = new AbortController();
    const f = await opening(t, {signal:controller.signal, inspectFrame:() => gate.promise});
    if (how === 'during-inspect') f.emit({type:'wordcraft:ready'});
    if (how === 'close') f.view.dispose();
    else controller.abort();
    await assert.rejects(f.view.ready, {name:'AbortError'});
    gate.resolve();
    f.emit({type:'wordcraft:ready'});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.view.inspect()).phase, 'disposed');
    assert.equal(f.calls.length, 0);
    assert.equal(f.writes.length, 0);
  }
});

test('Later leaves no writer for the original request and manual draft recovery still works', {timeout:2000}, async t => {
  const f = await opening(t, {recovery:{
    async load() { return {path:null, snapshot:{version:1, data:'synthetic'}}; },
    async write() {}, close() {}
  }});
  const choose = label => f.view.element.lastElementChild.lastElementChild.children
    .find(button => button.textContent === label).dispatchEvent(new Event('click'));
  const root = f.frame.contentDocument.documentElement = new Element();
  f.frame.dispatchEvent(new Event('load'));
  f.emit({type:'wordcraft:ready'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.settled, false);
  choose('Later');
  await f.view.ready;
  assert.equal((await f.view.inspect()).phase, 'recovery');
  assert.equal(f.view.fileBinding.snapshot().loaded, false);
  assert.equal(root.inert, true);
  assert.equal(f.view.focus(), false);
  assert.equal(await f.editor.capture(), null);
  assert.equal(f.calls.length, 0);
  const retry = f.view.retry();
  await new Promise(resolve => setImmediate(resolve));
  choose('Recover draft');
  await retry;
  assert.equal(root.inert, false);
  assert.equal(f.frame.inert, false);
  assert.equal((await f.view.inspect()).phase, 'ready');
  assert.equal(f.calls.filter(c => c.args?.command === 'document.restoreSnapshot').length, 1);
  assert.equal((await f.editor.capture()).resourceId, 'draft:1');
});

test('startup listeners ignore obsolete frames and cannot invalidate a loaded document', {timeout:2000}, async t => {
  const f = await opening(t);
  f.frame.dispatchEvent(new Event('load'));
  f.frame.contentDocument = new Element();
  f.frame.contentWindow.dispatchEvent(new Event('error'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.settled, false);
  f.frame.dispatchEvent(new Event('load'));
  f.emit({type:'wordcraft:ready'});
  await f.view.ready;
  f.frame.dispatchEvent(new Event('error'));
  f.frame.contentWindow.dispatchEvent(new Event('unhandledrejection'));
  assert.equal((await f.view.inspect()).phase, 'ready');
  assert.equal((await f.editor.capture()).resourceId, 'draft:1');
});

test('an invalidated file context at the native handshake ends the original request', {timeout:2000}, async t => {
  let valid = true;
  const f = await opening(t, {storage:{check() { if (!valid) throw Error('The file context closed.'); }}});
  valid = false;
  f.emit({type:'wordcraft:ready'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.settled, true);
  await assert.rejects(f.view.ready, /file context closed/);
  assert.equal(f.view.fileBinding.snapshot().loaded, false);
  assert.equal(f.calls.length, 0);
  assert.equal(f.writes.length, 0);
});

test('native startup cannot take focus and normal keyboard work resumes after initialization', {timeout:2000}, async t => {
  const gate = Promise.withResolvers();
  const f = await opening(t, {inspectFrame:() => gate.promise});
  const doc = f.frame.contentDocument, root = doc.documentElement = new Element();
  assert.equal(f.frame.inert, true);
  f.frame.dispatchEvent(new Event('load'));
  assert.equal(root.inert, true);
  assert.equal(f.view.focus(), false);
  f.emit({type:'wordcraft:ready'});
  assert.equal(root.inert, true);
  gate.resolve();
  await f.view.ready;
  assert.equal(root.inert, false);
  assert.equal(f.frame.inert, false);
  assert.equal(f.calls.some(c => c.method === 'ui.focus'), false);
  assert.equal(f.view.focus(), true);
  assert.equal(f.calls.filter(c => c.method === 'ui.focus').length, 1);
  const before = f.editor.generation();
  doc.dispatchEvent(new Event('beforeinput'));
  assert.ok(f.editor.generation() > before);
});

test('native handshake before load does not leave a ready document inert', {timeout:2000}, async t => {
  const f = await opening(t);
  const root = f.frame.contentDocument.documentElement = new Element();
  f.emit({type:'wordcraft:ready'});
  assert.equal(root.inert, true);
  await f.view.ready;
  f.frame.dispatchEvent(new Event('load'));
  assert.equal(root.inert, false);
  assert.equal(f.frame.inert, false);
});

test('initialization cannot release a replacement frame', {timeout:2000}, async t => {
  const gate = Promise.withResolvers();
  const f = await opening(t, {inspectFrame:() => gate.promise});
  const original = f.frame.contentDocument.documentElement = new Element();
  f.frame.dispatchEvent(new Event('load'));
  f.emit({type:'wordcraft:ready'});
  const replacement = Object.assign(new Element(), {inert:true});
  f.frame.contentDocument = Object.assign(new Element(), {documentElement:replacement});
  f.frame.dispatchEvent(new Event('load'));
  gate.resolve();
  await assert.rejects(f.view.ready, /frame changed/);
  assert.equal(original.inert, true);
  assert.equal(replacement.inert, true);
  assert.equal(f.frame.inert, true);
  assert.equal(f.calls.length, 0);
});
