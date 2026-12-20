/** Same-origin view of the real WordCraft engine and shared account storage. */
import './style.css';
import {createChatEditor} from './chat-editor.mjs';
import {canonicalPath, createDialogs} from './dialogs.mjs';
const MAX_FILE = 128 * 1024 * 1024;
const decimal = value => typeof value === 'string' && /^[0-9]+$/.test(value);
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
// Storage clients that support revision pins distinguish identical bytes at a reused path.
function identity(path, version) {
  const {sha256, acceptedRevision} = version ?? {};
  if (!digest(sha256) || (acceptedRevision !== undefined && (typeof acceptedRevision !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.[1-9][0-9]{0,18}$/.test(acceptedRevision)))) throw Error('Invalid file revision.');
  return {path, sha256, ...(acceptedRevision ? {acceptedRevision} : {})};
}
const validName = name => typeof name === 'string' && name.length > 0 && name.length <= 255 && !name.startsWith('.') && !/[\x00-\x1f/\\]/.test(name);
const base64 = bytes => { const parts = []; for (let i = 0; i < bytes.length; i += 24576) { let text = ''; for (const value of bytes.subarray(i, i + 24576)) text += String.fromCharCode(value); parts.push(btoa(text)); } return parts.join(''); };

import {DEFAULTS_PATH, encodeDefaults, readDefaults, writeDefaults} from './defaults.mjs';

export function mount({instanceId, sessionId, resource = null, imported = null, template = 'blank', recoveryAsCopy = false, profileId = '', files, authority, authorize, registerChatEditor, manualInput, recovery = null,
  openFile, activateFile, newDocument, importDocument, closeView, displayName = '', url, signal: parentSignal}) {
  if (!instanceId || !sessionId || !files || typeof authorize !== 'function') throw TypeError('WordCraft requires explicit instance/session identity, Storage and authorization.');
  if(resource)resource={...resource};
  const source = new URL(url, location.href); if (source.origin !== location.origin) throw Error('This WordCraft integration requires same-origin trusted code.');
  source.searchParams.set('host', 'parent'); source.searchParams.set('author', displayName); source.searchParams.set('documentHost', '1');
  if (/^[A-Za-z0-9_:-]{1,256}$/.test(profileId)) source.searchParams.set('hostProfile', profileId);
  const element = document.createElement('div'), frame = document.createElement('iframe'), statusBar = document.createElement('footer'), status = document.createElement('div'), recoveryStatus = document.createElement('div'), retryButton = document.createElement('button');
  frame.inert = true;
  element.className = 'webos-wordcraft'; frame.title = 'WordCraft document'; frame.allow = 'clipboard-read; clipboard-write';
  status.className = 'webos-wordcraft-status'; status.setAttribute('role', 'status'); recoveryStatus.className = 'webos-wordcraft-recovery'; recoveryStatus.setAttribute('role', 'status');
  statusBar.className = 'webos-wordcraft-statusbar'; statusBar.append(status, recoveryStatus);
  let guestPath;
  function syncGuestPath() {
    if (!guestPath) return;
    const path = guestPath.textContent;
    const message = status.textContent;
    // Details expands the entire status. Only add the last agreed path when
    // it would otherwise be absent, for example after an unsuccessful Save As.
    guestPath.hidden = statusBar.dataset.details !== 'true' || !path ||
      message === 'Opened temporary file: '+path || message === 'Saved in this tab: '+path ||
      message === 'Unsaved changes: '+path || message.startsWith('Could not open '+path+': ');
  }
  if (files.temporary) {
    const details = document.createElement('button'), warning = document.createElement('div');
    guestPath = document.createElement('bdi');
    guestPath.className = 'webos-wordcraft-path';
    guestPath.hidden = true;
    guestPath.textContent = resource?.path || '';
    warning.className = 'webos-wordcraft-tab-warning';
    warning.textContent = 'Only in this tab. Save, then download from Files before closing.';
    details.type = 'button';
    details.textContent = 'Details';
    details.setAttribute('aria-expanded', 'false');
    statusBar.dataset.details = 'false';
    details.addEventListener('click', () => {
      const expanded = statusBar.dataset.details !== 'true';
      statusBar.dataset.details = String(expanded);
      details.setAttribute('aria-expanded', String(expanded));
      syncGuestPath();
    });
    statusBar.append(details, warning, guestPath);
  }
  retryButton.type = 'button'; retryButton.textContent = 'Retry'; retryButton.hidden = true; element.append(frame, statusBar, retryButton);
  const abort = new AbortController(), bindings = new Map(), completions = new Map(), pendingDocuments = new Set(), listeners = new Set(), bindingListeners = new Set();
  // Truncation is presentation only: hover and assistive technology retain the
  // complete current messages, including asynchronous failures and save results.
  const messageTitles = new MutationObserver(() => {
    status.title = status.textContent;
    recoveryStatus.title = recoveryStatus.textContent;
    syncGuestPath();
  });
  for (const node of [status, recoveryStatus]) messageTitles.observe(node, {childList:true, characterData:true, subtree:true});
  let disposed = false, phase = 'loading', loadError = '', currentDocument = null, nativeState = null, nativeFingerprint = '', lifecycleRevision = 0, loaded = false,
    readyResolve, readyReject, initializing = false, nativeReady = false, paused = false, lease = null, closeIntent = null, timer,
    recoveryState = recovery ? 'ready' : 'unavailable', needsCopy = false, deferredRecovery = false, checkpointTail = Promise.resolve(), checkpointSequence = 0, checkpointRunning = null, checkpointRequested = false, lastCheckpoint = Date.now(), commandPending = 0;
  const ready = new Promise((resolve, reject) => {readyResolve = resolve; readyReject = reject}); ready.catch(() => {});
  // The native text agent focuses its own input before it reports ready.
  // Inert on the iframe alone does not block focus inside its document.
  let startupRoot = null;
  function holdStartupFocus(doc) {
    const root = doc?.documentElement;
    if (root && !root.inert) {
      root.inert = true;
      startupRoot = root;
    }
  }
  const check = () => {
    if (disposed || abort.signal.aborted) throw new DOMException('Editor view closed.', 'AbortError');
    if (nativeReady && !loaded && (frame.contentDocument !== editorDocument ||
        (startupRoot && editorDocument?.documentElement !== startupRoot))) {
      throw Error('The WordCraft frame changed during startup. Close this window and try again.');
    }
    files.check();
  };
  const api = () => { check(); const value = frame.contentWindow?.wordcraft; if (!value || typeof value.request !== 'function') throw Error('WordCraft command interface unavailable.'); return value; };
  const dialogs = createDialogs({element, temporary: files.temporary, signal: abort.signal, check, onChange: () => changed(),
    onClose(kind){if(kind==='path'&&!disposed&&loaded&&!paused){try{focusEditor();}catch(error){notify(error);}}}
  });
  const activeState = () => nativeState?.documents.find(document => document.id === currentDocument);
  const dirty = () => loaded && !!nativeState?.documents.some(document => document.dirty);
  const pending = () => pendingDocuments.size > 0 || !!nativeState?.documents.some(document => document.pendingSaves > 0) || commandPending > 0 || initializing || dialogs.active;
  const bindingSnapshot = () => {const binding = bindings.get(currentDocument); return Object.freeze({documentId: currentDocument, path: binding?.path ?? null, revision: binding?.sha256 ?? null, acceptedRevision: binding?.acceptedRevision, loaded});};
  let lastBinding = '', finishingSave = null;
  function publish(observers,value) {
    for(const listener of [...observers]){
      try{listener(value);}catch(error){console.error('WordCraft observer failed.',error);}
    }
  }
  function changed({invalidateClose = true} = {}) {
    if (disposed) return; lifecycleRevision++; if (invalidateClose) closeIntent = null;
    const binding = bindingSnapshot(), fingerprint = JSON.stringify(binding);
    if (fingerprint !== lastBinding) {
      lastBinding = fingerprint;
      if (guestPath) {
        guestPath.textContent = binding.path || (!loaded && resource?.path) || '';
        syncGuestPath();
      }
      publish(bindingListeners,binding);
    }
    publish(listeners);
  }
  // Follow the native save point through edits and history, but never replace
  // a newer operation, error or recovery warning on a document-state update.
  let fileNotice;
  function showFileNotice(binding, clean) {
    if (bindings.get(currentDocument) !== binding) return;
    fileNotice = {binding, clean, shown: status.textContent};
    refreshFileNotice();
  }
  function refreshFileNotice() {
    if (!fileNotice || fileNotice.binding !== bindings.get(currentDocument) || fileNotice.shown !== status.textContent) return;
    const label = activeState()?.dirty ? 'Unsaved changes: '+fileNotice.binding.path : fileNotice.clean;
    if (label !== fileNotice.shown) status.textContent = fileNotice.shown = label;
  }
  function applyState(value) {
    if (!value || !decimal(value.active) || !Array.isArray(value.documents) || value.documents.length > 64 || !value.documents.some(d => d.id === value.active) ||
      value.documents.some(d => !decimal(d.id) || !decimal(d.revision) || typeof d.dirty !== 'boolean' || !Number.isSafeInteger(d.pendingSaves) || d.pendingSaves < 0)) throw Error('Invalid native WordCraft document state.');
    const next = {active:value.active,documents:value.documents.map(d=>({id:d.id,revision:d.revision,dirty:d.dirty,pendingSaves:d.pendingSaves}))};
    const fingerprint = JSON.stringify(next); currentDocument = next.active; nativeState = next;
    if (fingerprint !== nativeFingerprint) {nativeFingerprint = fingerprint; refreshFileNotice(); changed(); if (loaded && !paused) scheduleCheckpoint();}
  }
  async function refresh() {
    const value = await api().uiInspect(); check();
    if (value.hostDocumentVersion !== 1 || value.hostOwnsDocuments !== true) throw Error('This WordCraft engine lacks the document-host contract.');
    applyState(value.hostDocumentState); return value;
  }
  const target = () => ({instanceId,sessionId,documentId:currentDocument,resourceId:bindings.get(currentDocument)?.path || (currentDocument ? 'draft:'+currentDocument : null)});
  const inspect = () => ({...target(),...bindingSnapshot(),phase,loadError,requestedPath:loaded?null:resource?.path??null,disposed,dirty:dirty(),pendingSaves:pendingDocuments.size,
    documents:structuredClone(nativeState?.documents ?? []),files:[...bindings].map(([documentId,binding])=>({documentId,...binding})),recovery:recoveryState!=='failed' && (checkpointRunning || finishingSave) ? 'writing' : recoveryState,needsCopy});
  function notify(error) {if (!disposed && error.name !== 'AbortError') status.textContent = error.message;}
  function reply(type, fields) {if (!disposed) frame.contentWindow.postMessage({type,...fields},location.origin);}
  function completion(id) {
    if (!completions.has(id)) {let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});promise.catch(()=>{});completions.set(id,{promise,resolve,reject});}
    return completions.get(id);
  }
  function recoveryNotice(state,message) {if (!disposed) {recoveryState=state;recoveryStatus.textContent=message;}}
  // Background tabs may suspend the native animation frame. A blocked local
  // store or frame must not strand a completed account save or a close attempt.
  function waitForRecovery(work) {
    let timeout;
    const deadline=new Promise((_,reject)=>{
      timeout=setTimeout(()=>reject(Error('Local recovery timed out. Keep this window open.')),30000);
    });
    return Promise.race([work,deadline]).finally(()=>clearTimeout(timeout));
  }
  function scheduleCheckpoint() {
    clearTimeout(timer);
    // Continuous typing still produces a checkpoint. A trailing-edge debounce
    // alone can postpone recovery indefinitely while the writer keeps typing.
    const delay=Math.min(250,Math.max(0,5000-(Date.now()-lastCheckpoint)));
    timer=setTimeout(()=>void checkpoint().catch(()=>{}),delay);
  }
  function checkpoint() {
    clearTimeout(timer); if (!recovery || !loaded || disposed) return Promise.resolve();
    checkpointRequested=true;if(checkpointRunning)return checkpointRunning;
    const sequence=++checkpointSequence;
    const capture=async()=>{
      let written;
      do {
        checkpointRequested=false;check();await refresh();check();
        if(!dirty()) {
          // The save command itself remains pending until this journal drains.
          const acknowledged = finishingSave === currentDocument && pendingDocuments.size === 1 &&
            !nativeState.documents.some(document => document.pendingSaves);
          if(!pending() || acknowledged){
            await recovery.clear();written=false;
            await refresh();if(dirty())checkpointRequested=true;
          }
        } else {
          const documentId=currentDocument;
          const binding=bindings.get(documentId);
          const snapshot=await api().request('engine.execute',{command:'document.recoverySnapshot',params:{},doc:Number(documentId)});check();
          // Even an unchanged binding can become clean as the next native
          // frame applies a save acknowledgement during snapshot transport.
          await refresh();
          if(currentDocument!==documentId)throw Error('Recovery target changed.');
          // A Save As acknowledgement can arrive while the native response is
          // in flight. Recapture instead of attaching old content to its new base.
          if(!dirty()||bindings.get(documentId)!==binding){checkpointRequested=true;continue;}
          recoveryNotice('writing','Updating local recovery…');
          await recovery.write({path:binding?.path??null,revision:binding?.sha256??null,acceptedRevision:binding?.acceptedRevision,snapshot});check();written=true;
        }
        lastCheckpoint=Date.now();
      }while(checkpointRequested&&!disposed);
      return written;
    };
    const work=capture().then(written=>{
      if(sequence===checkpointSequence&&typeof written==='boolean')recoveryNotice(written?'stored':'ready',written?'Local recovery draft updated in this browser. Not saved to your account.':'');
    },error=>{
      if(sequence===checkpointSequence)recoveryNotice('failed','Local recovery unavailable: '+error.message+' Keep this window open and save your work.');throw error;
    });
    checkpointRunning=work;checkpointTail=work;
    void work.finally(()=>{if(checkpointRunning===work)checkpointRunning=null;}).catch(()=>{});
    return work;
  }
  let writerSave;
  async function nativeCommand(command,params={},doc=currentDocument,dispatchCheck,writerCheck) {
    check();if(paused)throw Error('WordCraft is paused while the desktop ends this session.');
    if((command==='file.save'||command==='file.saveAs') && pendingDocuments.has(doc))throw Error('Wait for the pending document operation before saving.');
    const engine = dispatchCheck ? api() : null;
    dispatchCheck?.();
    // A save crosses a native frame and asynchronous account authorization.
    // Check the admitted snapshot again at the conditional write boundary.
    const guard = writerCheck && {writerCheck,doc,command,path:params.path,
      revision:activeState()?.revision,generation:inputGeneration};
    if (guard) {
      if (writerSave) throw Error('Another writer save is pending.');
      writerSave=guard;
    }
    commandPending++;
    if (!dispatchCheck) changed();
    try {
      // Reviewed commands start before publishing lifecycle notifications.
      // No observer may change the target between the grant check and dispatch.
      const response=(engine ?? api()).request('engine.execute',{command,params,...(doc?{doc:Number(doc)}:{})});
      if (dispatchCheck) changed();
      const result=await response;check();
      if(result?.pendingSave){
        const saved=await completion('wordcraft-save-'+result.pendingSave).promise;check();
        if(!recovery || !saved.documentSave)await settleSave();
        return saved;
      }
      await refresh();return result;
    } finally {if(guard)writerSave=null;commandPending--;if(!disposed){changed();if(loaded)scheduleCheckpoint();}}
  }
  async function settleSave() {
    // A host acknowledgement is applied by the next native frame. Do not clear
    // recovery using the pre-ack state or claim the native title already changed.
    for(let attempt=0;attempt<100;attempt++){
      await refresh();if(!nativeState.documents.some(d=>d.pendingSaves))return;
      await new Promise(resolve=>setTimeout(resolve,25));check();
    }
    throw Error('The server confirmed this save, but WordCraft has not applied its result yet. Keep this window open.');
  }
  async function save(message) {
    const id=message.id,documentId=message.documentId;
    if(typeof id!=='string'||!/^wordcraft-save-[0-9]+$/.test(id)){status.textContent='Refused a save without its completion identity.';return;}
    const done=completion(id);if(done.started)return;done.started=true;let admitted=false;
    try {
      check();
      if(!loaded||!decimal(documentId)||documentId!==currentDocument||!decimal(message.revision)||!validName(message.name)||!(message.bytes instanceof ArrayBuffer)||message.bytes.byteLength>MAX_FILE||typeof message.saveAs!=='boolean'||typeof message.documentSave!=='boolean'||!['file.save','file.saveAs','file.exportCopy','file.exportPdf','file.exportPng','file.printPdf'].includes(message.operation))throw Error('Invalid identified WordCraft save.');
      const original=bindings.get(documentId),resourceId=original?.path||'draft:'+documentId;
      if(await authorize(authority,{instanceId,sessionId,documentId,operation:message.operation,resourceId})!==true)throw Error('Save is not authorized.');
      check();if(bindings.get(documentId)!==original||currentDocument!==documentId)throw Error('Document resource changed during save authorization.');
      if(paused||pendingDocuments.has(documentId))throw Error('Wait for the pending document operation before saving.');
      pendingDocuments.add(documentId);admitted=true;changed();
      let destination=typeof message.path==='string'?canonicalPath(message.path):null;
      const ordinary=message.operation==='file.save'&&original&&!message.saveAs;
      if(ordinary) {
        if(destination!==original.path&&destination!==original.path.split('/').at(-1))throw Error('Save target differs from the confirmed account file.');
        destination=original.path;
      } else if(!destination) throw Error('Save requires an explicit relative account path.');
      if(message.operation==='file.exportCopy'&&(message.documentSave||destination===original?.path))throw Error('Choose a different account path for the exported copy.');
      if(needsCopy&&destination===original?.path)throw Error('The saved base changed or could not be verified. Use Save As to keep this recovered copy.');
      status.textContent=(files.temporary ? 'Saving in this tab…' : 'Saving to your account…');
      const base=destination===original?.path ? original : null;
      const options={signal:abort.signal,...(base?.acceptedRevision ? {previousRevision:base.acceptedRevision} : {})};
      if(writerSave){
        const g=writerSave;
        g.writerCheck();
        if(!message.documentSave || g.doc!==documentId || g.path!==destination || g.command!==message.operation ||
           g.revision!==message.revision || g.generation!==inputGeneration || composing ||
           g.revision!==activeState()?.revision)throw Error('The document changed before saving. Read the current draft first.');
      }
      const saved=identity(destination,await files.write(destination,new Blob([message.bytes]),base?.sha256??null,options));check();
      if(base?.acceptedRevision&&!saved.acceptedRevision)throw Error('Save did not confirm the new file revision. Refresh Files before continuing.');
      if(message.documentSave){bindings.set(documentId,saved);needsCopy=false;changed();}
      const savedLabel=files.temporary ? 'Saved in this tab: '+destination : 'Saved to your account: '+destination;
      reply(message.documentSave?'wordcraft:save-result':'wordcraft:saved',{id,...(message.documentSave?{path:destination}:{})});
      let recoveryIncomplete=false;
      if(recovery && message.documentSave){
        status.textContent='Finishing local recovery…';
        let active=true;
        const finish=async()=>{
          await settleSave();
          // A pre-ack capture may already have entered its commit callback.
          if(checkpointRunning)await checkpointRunning.catch(()=>{});
          check();if(!active)return;
          finishingSave=documentId;
          await checkpoint();
        };
        try {
          await waitForRecovery(finish());
          if(!disposed)showFileNotice(saved,savedLabel);
        } catch(error) {
          // The account write is committed. Never send a contradictory failure
          // to the native frame or ask the user to retry the account write.
          recoveryIncomplete=true;
          if(!disposed){
            showFileNotice(saved,savedLabel);
            recoveryNotice('failed','Local recovery could not be confirmed. '+error.message);
          }
        } finally {active=false;finishingSave=null;}
      } else {
        if(message.documentSave)showFileNotice(saved,savedLabel);
        else status.textContent=savedLabel;
        void settleSave().then(()=>checkpoint()).catch(notify);
      }
      done.resolve({status:'saved',...saved,committed:true,documentSave:message.documentSave,...(recoveryIncomplete?{recoveryIncomplete:true}:{})});
    }catch(error){if(!disposed){status.textContent=error.message+(error.outcome==='unknown'?' The server outcome is unknown; check the file before retrying.':'');reply('wordcraft:save-failed',{id,error:status.textContent});}done.reject(error);}
    finally {if(admitted)pendingDocuments.delete(documentId);if(!disposed)changed();}
  }
  async function saveDocument(asCopy=false) {
    const binding=bindings.get(currentDocument);
    const destination=asCopy||!binding||needsCopy?await dialogs.path(binding?.path||'Documents/Untitled.docx'):null;check();
    if((asCopy||!binding||needsCopy)&&destination===null)return false;
    const result=await nativeCommand(destination?'file.saveAs':'file.save',destination?{path:destination}:{path:binding.path});
    if(recovery && result?.documentSave)return !result.recoveryIncomplete&&!dirty();
    await refresh();await checkpoint().catch(()=>{});return !dirty();
  }
  async function openAccount(path) {
    canonicalPath(path);check();
    if(activateFile?.({path}))return {status:'activated',path};
    if(typeof openFile!=='function')throw Error('The Desktop account-open service is unavailable.');
    const version=await files.version(path);check();
    return openFile(identity(path,version));
  }
  async function hostAction(command,params={}) {
    check();if(paused||!loaded)throw Error('WordCraft document is unavailable.');
    if(command==='design.setDefault')return saveDefaults(params.defaults);
    if(command==='file.new'){if(typeof newDocument!=='function')throw Error('Desktop document launch is unavailable.');return newDocument(params);}
    if(command==='file.close'){if(typeof closeView!=='function')throw Error('Desktop close is unavailable.');return closeView();}
    if(command==='file.saveAs')return saveDocument(true);
    if(command==='file.exportCopy'){
      if(!validName(params.path))throw Error('Invalid export filename.');
      const dot=params.path.lastIndexOf('.');
      const extension=params.path.slice(dot).toLowerCase();
      if(dot<1||!['.pdf','.docx','.xml','.odt','.ott','.fodt','.rtf','.html','.md','.tex','.txt','.png'].includes(extension))throw Error('Unsupported export format.');
      const documentId=currentDocument;
      const path=await dialogs.path('Documents/'+params.path);check();
      if(path===null)return {status:'cancelled'};
      if(documentId!==currentDocument)throw Error('The document changed while choosing an export destination.');
      if(!path.toLowerCase().endsWith(extension))throw Error('The export path must end with '+extension+'.');
      if(path===bindings.get(currentDocument)?.path)throw Error('Choose a different account path for the exported copy.');
      return nativeCommand(command,{path,format:params.format});
    }
    if(command==='file.open'||command==='ui.openFileDialog'){
      if(typeof params.data==='string') {
        if(params.data.length>Math.ceil(MAX_FILE/3)*4||!validName(params.path?.split('/').at(-1)))throw Error('Invalid imported document.');
        if(typeof importDocument!=='function')throw Error('Desktop document import is unavailable.');
        return importDocument({name:params.path.split('/').at(-1),data:params.data});
      }
      if(typeof params.path==='string')return openAccount(params.path);
      const path=bindings.get(currentDocument)?.path;
      const choice=await dialogs.open(files,path?.includes('/')?path.slice(0,path.lastIndexOf('/')):'');check();if(!choice)return {status:'cancelled'};
      if(choice.kind==='account')return openAccount(choice.path);
      if(typeof importDocument!=='function')throw Error('Desktop document import is unavailable.');
      const bytes=new Uint8Array(await choice.file.arrayBuffer());check();return importDocument({name:choice.file.name,data:base64(bytes)});
    }
    throw Error('Unknown native document request.');
  }
  async function saveDefaults(defaults, candidate=authority) {
    check();
    if(paused||!loaded||commandPending)throw Error('Wait for the current document operation before setting defaults.');
    commandPending++;changed();
    try {
      if(await authorize(candidate,{instanceId,sessionId,documentId:currentDocument,resourceId:DEFAULTS_PATH,operation:'design.setDefault'})!==true)throw Error('Changing account defaults is not authorized.');
      check();
      // Native parsing is authoritative and validates the version, size and styles.
      encodeDefaults(defaults);
      const validated=await api().request('engine.execute',{command:'design.validateDefaults',params:defaults,doc:Number(currentDocument)});check();
      status.textContent=(files.temporary ? 'Saving default formatting in this tab…' : 'Saving default formatting to your account…');
      const result=await writeDefaults(files,check,validated,{signal:abort.signal});check();
      status.textContent=(files.temporary ? 'Default formatting saved for this guest session.' : 'Default formatting saved to your account for new blank documents.');
      // A failed status repaint cannot undo a server-confirmed write or turn
      // its durable result into an unconfirmed save.
      try{await api().request('engine.execute',{command:'ui.hostDefaultsResult',params:{saved:true},doc:Number(currentDocument)});}
      catch(error){check();status.textContent=(files.temporary ? 'Default formatting saved in this tab.' : 'Default formatting saved to your account. The editor could not display its confirmation.');}
      check();
      return result;
    } catch(error) {
      if(!disposed){status.textContent='Default formatting was not confirmed saved: '+error.message;
        await api().request('engine.execute',{command:'ui.hostDefaultsResult',params:{saved:false},doc:Number(currentDocument)}).catch(()=>{});}
      throw error;
    } finally {commandPending--;if(!disposed)changed();}
  }
  function startupFailed(error) {
    if(disposed || phase!=='loading')return;
    phase='failed';loadError=error.message;status.textContent=error.message;
    frame.inert=true;readyReject(error);changed();
  }
  async function initialize() {
    check();if(initializing)throw Error('WordCraft is still opening this document.');if(loaded)throw Error('The document is already open.');
    initializing=true;changed();retryButton.hidden=true;phase='loading';loadError='';frame.inert=true;
    try {
      await refresh();
      let draft=null;
      if(recovery){try{draft=await recovery.load();check();}catch(error){check();recoveryNotice('failed','Local recovery unavailable: '+error.message);}}
      if(draft){
        let changedBase=false;
        if(draft.path){
          try {
            const current=identity(draft.path,await files.version(draft.path));
            changedBase=current.sha256!==draft.revision||current.acceptedRevision!==draft.acceptedRevision;
          }catch{changedBase=true;}
          check();
        }
        const choice=await dialogs.recover(draft.path,changedBase);check();
        if(!choice){deferredRecovery=true;phase='recovery';retryButton.textContent='Recover draft';retryButton.hidden=false;status.textContent='Local draft retained. Choose Recover draft to review it.';readyResolve();return;}
        deferredRecovery=false;
        if(choice==='recover'){
          const initial=activeState();
          const result=await api().request('engine.execute',{command:'document.restoreSnapshot',params:{version:draft.snapshot.version,data:draft.snapshot.data,expectedRevision:initial.revision,sourcePath:recoveryAsCopy?null:draft.path},doc:Number(currentDocument)});check();
          if(!Number.isSafeInteger(result.id)||result.saved!==false)throw Error('Invalid native recovery result.');
          currentDocument=String(result.id);if(draft.path&&!recoveryAsCopy)bindings.set(currentDocument,identity(draft.path,{sha256:draft.revision,acceptedRevision:draft.acceptedRevision}));needsCopy=changedBase&&!recoveryAsCopy;
          status.textContent=needsCopy?'Recovered local draft. The saved file changed or is unavailable; use Save As.':'Recovered local draft. Changes are not saved to your account.';
        } else {await recovery.clear();check();draft=null;}
      }
      if(!draft){
        if(resource){
          canonicalPath(resource.path);if(!resource.restore&&!digest(resource.sha256))throw Error('An exact account file identity and revision are required.');
          const opened=await files.read(resource.path);check();
          const binding=identity(resource.path,opened);
          if((resource.sha256!=null&&binding.sha256!==resource.sha256)||
             (resource.acceptedRevision!=null&&binding.acceptedRevision!==resource.acceptedRevision)) {
            throw Error('This file changed before opening. Refresh Files and open it again.');
          }
          const bytes=opened.data instanceof Blob?new Uint8Array(await opened.data.arrayBuffer()):opened.data;check();
          const result=await api().request('engine.execute',{command:'file.open',params:{path:resource.path,data:base64(bytes)}});check();
          if(!Number.isSafeInteger(result.id))throw Error('WordCraft did not identify the opened document.');
          currentDocument=String(result.id);bindings.set(currentDocument,binding);
          showFileNotice(binding,files.temporary ? 'Opened temporary file: '+resource.path : 'Opened account file: '+resource.path);
        }else if(imported){
          if(!validName(imported.name)||typeof imported.data!=='string'||imported.data.length>Math.ceil(MAX_FILE/3)*4)throw Error('Invalid document import.');
          await api().request('engine.execute',{command:'file.open',params:{path:imported.name,data:imported.data,unsaved:true}});check();
          status.textContent=(files.temporary ? 'Imported document. Use Save As to keep it in this tab.' : 'Imported document; use Save As to save it to your account.');
        }else{
          if(!['sample','letter','resume','report'].includes(template)){
            const defaults=await readDefaults(files,check);check();
            if(defaults){await api().request('engine.execute',{command:'design.loadDefaults',params:defaults.value});check();}
          }
          await api().request('engine.execute',{command:'file.new',params:{template}});check();status.textContent=(files.temporary ? 'New temporary document.' : 'New document; not saved to your account.');
        }
      }
      await api().execute('ui.backstage',{value:false});check();await refresh();check();
      if (startupRoot) { startupRoot.inert = false; startupRoot = null; }
      loaded=true;phase='ready';frame.inert=false;changed();readyResolve();
      if(draft||imported)scheduleCheckpoint();
      imported=null;
    }catch(error){if(!disposed){phase='unavailable';loadError=error.message;status.textContent='Could not open '+(resource?.path||'this document')+': '+error.message+' Retry when it is available.';retryButton.textContent='Retry';retryButton.hidden=false;readyReject(error);}throw error;}
    finally {initializing=false;if(!disposed)changed();}
  }
  async function execute(request,candidate) {
    if(candidate===undefined||candidate===null)throw Error('Explicit caller authorization required.');
    if(!request||typeof request!=='object'||Array.isArray(request))throw Error('Exact editor instance, session and document target required.');
    const raw=JSON.stringify(request);if(typeof raw!=='string'||raw.length>65536)throw Error('Command request exceeds the bounded metadata contract.');const captured=JSON.parse(raw);
    if(!loaded)await ready;check();
    if(!loaded||captured.instanceId!==instanceId||captured.sessionId!==sessionId||captured.documentId!==currentDocument||!decimal(captured.documentId)||typeof captured.command!=='string')throw Error('Exact current editor instance, session and document target required.');
    const binding=bindings.get(currentDocument),resourceId=binding?.path||'draft:'+currentDocument;
    if(captured.resourceId!==resourceId||await authorize(candidate,{instanceId,sessionId,documentId:captured.documentId,resourceId,operation:captured.command})!==true)throw Error('Document operation is unavailable or denied.');check();
    if(bindings.get(currentDocument)!==binding||captured.documentId!==currentDocument)throw Error('Document resource changed while authorization was pending.');
    const args=captured.args||{},command=captured.command;if(!Number.isSafeInteger(Number(currentDocument)))throw Error('Invalid document identity.');
    if(command==='document.inspect'){
      const result=await api().request('document.inspect',{...args,doc:Number(currentDocument)});check();return result;
    }
    if(paused)throw Error('WordCraft is paused while the desktop ends this session.');
    if(command==='file.open'){if(typeof args.path!=='string'||Object.hasOwn(args,'data'))throw Error('Programmatic Open requires an account file path.');return openAccount(args.path);}
    if(command==='file.new')return hostAction(command,args);
    if(command==='design.setDefault'){
      const defaults=await api().request('engine.execute',{command:'design.defaultSnapshot',params:{},doc:Number(currentDocument)});check();
      return saveDefaults(defaults,candidate);
    }
    if(command==='file.close'){if(dirty()||pending())throw Error('Save or close this document through its close workflow first.');return hostAction(command,args);}
    if(['view.newWindow','view.switchWindows','file.closeDocument','document.restoreSnapshot','ui.hostPause','ui.hostDefaultsResult','design.loadDefaults','ui.openFileDialog'].includes(command))throw Error('This operation is coordinated by the Desktop.');
    if(command==='file.saveAs'&&!args.path)throw Error('Programmatic Save As requires an account-relative path.');
    if(args.path&&(command==='file.saveAs'||command==='file.save'))canonicalPath(args.path);
    if(command==='file.save'&&!bindings.has(currentDocument)&&!args.path)throw Error('Save As requires an explicit account-relative path.');
    return nativeCommand(command,args);
  }
  async function requestClose() {
    check();closeIntent=null;if(!loaded)return !pending();
    if(pendingDocuments.size){status.textContent='Wait for the current operation before closing.';return false;}
    await refresh();
    if(pending()){status.textContent='Wait for the current operation before closing.';return false;}
    if(!dirty())return true;await waitForRecovery(checkpoint().catch(()=>{}));await refresh();
    const before=nativeFingerprint,choice=await dialogs.close();check();await refresh();
    if(choice==='discard'){if(nativeFingerprint!==before){status.textContent='Document changed during confirmation. Review the newer edits.';return false;}closeIntent=nativeFingerprint;return true;}
    if(choice==='save'){try{return await saveDocument();}catch(error){notify(error);}}
    return false;
  }
  const lifecycle=Object.freeze({
    snapshot:()=>Object.freeze({revision:lifecycleRevision,dirty:dirty(),pending:pending()}),
    subscribe(listener){if(typeof listener!=='function')throw TypeError('Lifecycle listener required.');listeners.add(listener);return()=>listeners.delete(listener);},
    async quiesce({signal}={}){
      check();if(signal?.aborted||paused||lease||pending())throw Error('Finish the pending WordCraft operation before ending the session.');
      if(!loaded)return Object.freeze({release(){}});
      await refresh();const document=activeState(),token=crypto.randomUUID();frame.inert=true;paused=true;
      try{await api().request('engine.execute',{command:'ui.hostPause',params:{paused:true,lease:token,document:document.id,revision:document.revision},doc:Number(document.id)});check();}
      catch(error){paused=false;frame.inert=false;throw error;}
      let active=true;
      const release=()=>{if(!active)return;active=false;signal?.removeEventListener('abort',release);if(lease===release)lease=null;if(disposed)return;
        void api().request('engine.execute',{command:'ui.hostPause',params:{paused:false,lease:token},doc:Number(document.id)}).then(()=>{if(!disposed){paused=false;frame.inert=false;}},notify);};
      lease=release;signal?.addEventListener('abort',release,{once:true});if(signal?.aborted){release();throw Error('WordCraft pause cancelled.');}return Object.freeze({release});
    },
    async commitClose(){
      if(disposed)return true;if(pending())throw Error('Wait for the current operation before closing.');
      clearTimeout(timer);await waitForRecovery(checkpointTail.catch(()=>{}));
      let ownPause;
      try {
        // Ordinary window close must freeze the real engine too. Session end
        // already holds this lease before authentication is invalidated.
        if(loaded&&!paused)ownPause=await lifecycle.quiesce();
        if(loaded&&dirty()&&closeIntent!==nativeFingerprint)throw Error('WordCraft changed after close confirmation.');
        if(loaded&&recovery)await waitForRecovery(recovery.clear());recovery?.close();return true;
      }catch(error){ownPause?.release();throw error;}
    }
  });
  function message(event){
    if(disposed||event.origin!==location.origin||event.source!==frame.contentWindow||!event.data||typeof event.data!=='object')return;
    const value=event.data;
    if(phase==='failed')return;
    if(value.type==='wordcraft:ready'&&!nativeReady){
      editorDocument=frame.contentDocument;nativeReady=true;
      holdStartupFocus(editorDocument);
      void initialize().catch(error=>{if(phase==='loading')startupFailed(error);else notify(error);});
    }
    if(value.type==='wordcraft:save')void save(value);
    if(value.type==='wordcraft:document-state'){try{applyState(value);}catch(error){notify(error);}}
    if(value.type==='wordcraft:document-request'){
      void (async()=>{check();await refresh();
        // New/Open preserve this buffer; Save As and Close inspect it again at
        // confirmation. Ordinary typing after the gesture must not cancel Open.
        if(value.document!==currentDocument||!decimal(value.revision))throw Error('Native document request is stale.');
        await hostAction(value.command,structuredClone(value.params||{}));})().catch(notify);
    }
    if(value.type==='wordcraft:failed'&&!nativeReady)startupFailed(Error(String(value.error||'WordCraft failed to start.')));
  }
  window.addEventListener('message',message,{signal:abort.signal});
  // A slow download is still a valid launch. Wait for the same frame's
  // native handshake, a reported load failure, or cancellation by the host.
  function frameFailed() {
    if(!nativeReady)startupFailed(Error('WordCraft could not load. Close this window and try again.'));
  }
  frame.addEventListener('error',frameFailed,{signal:abort.signal});
  retryButton.addEventListener('click',()=>void initialize().catch(notify),{signal:abort.signal});
  const persist=()=>{if(!disposed&&loaded)void checkpoint().catch(()=>{});};
  const visibility=()=>{if(document.hidden)persist();};document.addEventListener('visibilitychange',visibility);window.addEventListener('pagehide',persist);
  // The document is a native canvas. Deliver dictation through the same
  // document command as typing so it participates in undo and recovery.
  let inputGeneration=0,lastCanvasPointer=null, editorDocument=null, composing=false;
  frame.dataset.webosVoiceTarget='';
  frame.addEventListener('load',()=>{
    inputGeneration++;lastCanvasPointer=null;composing=false;
    const doc=frame.contentDocument;
    if(!nativeReady && phase==='loading'){
      if(!doc){frameFailed();return;}
      holdStartupFocus(doc);
      const failed=()=>{if(frame.contentDocument===doc)frameFailed();};
      frame.contentWindow.addEventListener('error',failed,{signal:abort.signal});
      frame.contentWindow.addEventListener('unhandledrejection',failed,{signal:abort.signal});
    }
    for(const event of ['pointerdown','pointerup','pointercancel','keydown','beforeinput','input','compositionstart','compositionend','paste','cut','drop']){
      doc?.addEventListener(event,e=>{
        inputGeneration++;
        manualInput?.();
        if(event==='compositionstart')composing=true;
        if(event==='compositionend')composing=false;
        if(event==='pointerdown'){
          const rect=e.target.localName==='canvas'?e.target.getBoundingClientRect():null;
          lastCanvasPointer=rect&&rect.width&&rect.height?{
            doc:currentDocument,x:(e.clientX-rect.left)/rect.width,y:(e.clientY-rect.top)/rect.height
          }:null;
        }else if(event==='keydown'&&(e.key==='Tab'||e.key==='Escape'||e.altKey||((e.ctrlKey||e.metaKey)&&['f','h','o','p'].includes(e.key.toLowerCase())))){
          lastCanvasPointer=null;
        }
      },{capture:true,signal:abort.signal});
    }
  },{signal:abort.signal});
  if (typeof registerChatEditor === 'function' && !files.temporary && !parentSignal?.aborted) {
    registerChatEditor(createChatEditor({
      frame, authorize, nativeCommand, refresh,
      state() {
        check();
        const doc = activeState();
        if (!loaded || phase !== 'ready' || paused || pending() || composing || closeIntent ||
            !editorDocument || frame.contentDocument !== editorDocument || !doc) return null;
        return {...target(),revision:doc.revision,generation:inputGeneration,lifecycle:lifecycleRevision,engine:api()};
      },
      release() {
        // A lifecycle pause can outlive the chat action.
        if (!disposed && loaded && !paused && phase === 'ready') frame.inert = false;
      }
    }));
  }
  frame.codiVoiceCapture=()=>{
    const doc=currentDocument,generation=inputGeneration;
    const valid=()=>loaded&&!disposed&&!paused&&!pending()&&doc===currentDocument&&generation===inputGeneration;
    if(!valid())return null;
    async function bookmark(){
      const ui=await refresh();
      // Opening the desktop launcher blurs egui. Keep a pointer selection
      // made on the document page eligible after that focus transfer.
      let inPage=false;
      if(lastCanvasPointer?.doc===doc&&ui.canvasRect){
        const px=lastCanvasPointer.x*ui.window[0],py=lastCanvasPointer.y*ui.window[1];
        const contains=([x,y,w,h])=>px>=x&&px<x+w&&py>=y&&py<y+h;
        inPage=contains(ui.canvasRect)&&ui.pages.some(contains);
      }
      if(!valid()||ui.dialog||ui.ui?.backstage||(!ui.focused&&!inPage)||!ui.caret)throw Error('Select the WordCraft document text and try dictation again.');
      const revision=activeState().revision;
      const {anchor,focus}=await api().request('engine.execute',{command:'document.selection',params:{},doc:Number(doc)});
      return JSON.stringify([doc,revision,anchor,focus]);
    }
    const initial=bookmark().catch(()=>null);
    return {element:frame,valid,async insert(text){
      const original=await initial;
      if(!original||await bookmark()!==original||!valid())throw Error('The WordCraft selection changed. Voice text was discarded.');
      await nativeCommand('text.insert',{text},doc);
    }};
  };
  function focusEditor(){
    check();if(!loaded||dialogs.active||paused)return false;
    frame.contentWindow.focus();frame.contentDocument?.querySelector('canvas')?.focus();
    // DOM focus alone does not restore egui's canvas focus after a host dialog.
    // ui.focus targets a control in this frame, not a document id. A native
    // dialog can hide the canvas. Leave it open and preserve file status.
    void api().request('ui.focus',{label:'Document'}).catch(()=>{});
    return true;
  }
  function dispose(){
    if(disposed)return;disposed=true;phase='disposed';parentSignal?.removeEventListener('abort',dispose);clearTimeout(timer);abort.abort();recovery?.close();
    messageTitles.disconnect();document.removeEventListener('visibilitychange',visibility);window.removeEventListener('pagehide',persist);listeners.clear();bindingListeners.clear();
    readyReject(new DOMException('Editor view closed.','AbortError'));for(const done of completions.values())done.reject(new DOMException('Editor view closed; verify any pending save before retrying.','AbortError'));
    frame.src='about:blank';frame.remove();startupRoot=null;element.remove();bindings.clear();
  }
  if(parentSignal?.aborted)dispose();else parentSignal?.addEventListener('abort',dispose,{once:true});if(!disposed)frame.src=source.href;
  return Object.freeze({element,dispose,ready,execute,requestClose,lifecycle,
    fileBinding:Object.freeze({snapshot:bindingSnapshot,subscribe(listener){if(typeof listener!=='function')throw TypeError('Binding listener required.');bindingListeners.add(listener);return()=>bindingListeners.delete(listener);}}),
    retry:()=>initialize(),checkpoint,
    focus:focusEditor,
    inspect:async()=>{if(nativeReady&&!disposed)await refresh();return inspect();}
  });
}
