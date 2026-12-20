import {canonicalPath} from './dialogs.mjs';
/** Small, reviewed operations on the open native editor. No file operations. */
const PAGE = 3000;
const MAX_START = 10000000;
const choice = (...values) => ({type:'string', enum:values});
const literal = maxLength => ({type:'string', minLength:1, maxLength});
function command(id, description, properties, required=Object.keys(properties)) {
  return {id, description, parameters:{type:'object', properties, required, additionalProperties:false}};
}

function immutable(value) {
  if (value && typeof value === 'object') {
    for (const field of Object.values(value)) immutable(field);
    Object.freeze(value);
  }
  return value;
}

export const commands = immutable([
  command('read-document',
    'Ask to read up to 3000 characters from the WordCraft body or current selection. Optional start counts Unicode characters from zero.',
    {scope:choice('body','selection'), start:{type:'integer',minimum:0,maximum:MAX_START}}, ['scope']),
  command('insert-text',
    'Insert literal text at an empty WordCraft cursor or explicitly replace selected text. Use a newline for a new paragraph. Leaves a draft.',
    {mode:choice('at-cursor','replace-selection'), text:literal(1200)}),
  command('format-selection',
    'Apply or remove one style on the current WordCraft selection. Leaves a draft.',
    {style:choice('bold','italic','underline'), enabled:{type:'boolean'}}),
  command('select-text',
    'Select one unique, exact phrase in a WordCraft body paragraph. Does not edit or share document text.',
    {text:literal(160)}),
  command('word-history',
    'Undo or redo one step in the open WordCraft document. This includes changes made by you or this chat.',
    {direction:choice('undo','redo')}),
  command('move-cursor',
    'Move the cursor to the start or end of the WordCraft body. Clears any current selection.',
    {position:choice('start','end')}),
]);

class EditorError extends Error {}
const unavailable = () => new EditorError('WordCraft changed or is busy. Review the open document and try again.');
const badInput = () => new EditorError('Check the requested WordCraft action and its details.');
const unconfirmed = () => new EditorError('Check WordCraft before trying again. The result could not be verified.');
const controls = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

// Capture primitives before awaiting permission. In particular a missing text
// value must never reach Keep Text Only, whose no-argument form uses paste.
function argumentsFor(id, input) {
  const spec = commands.find(entry => entry.id === id)?.parameters;
  if (!spec || !input || typeof input !== 'object' || Array.isArray(input)) throw badInput();
  const fields = Object.getOwnPropertyDescriptors(input);
  if (spec.required.some(name => !Object.hasOwn(fields,name))) throw badInput();
  const args = {};
  for (const name of Reflect.ownKeys(fields)) {
    const field = fields[name];
    if (!Object.hasOwn(spec.properties, name) || !Object.hasOwn(field,'value') || !field.enumerable) throw badInput();
    const value = field.value, rule = spec.properties[name];
    if (rule.enum) {
      if (!rule.enum.includes(value)) throw badInput();
    } else if (rule.type === 'boolean') {
      if (typeof value !== 'boolean') throw badInput();
    } else if (rule.type === 'integer') {
      if (!Number.isSafeInteger(value) || value < 0 || value > MAX_START) throw badInput();
    } else if (typeof value !== 'string' || !value.trim() || value.length > rule.maxLength*2 ||
        [...value].length > rule.maxLength || controls.test(value.replace(/[\n\t]/g,'')) ||
        (id === 'select-text' && value.includes('\n'))) throw badInput();
    args[name] = value;
  }
  return args;
}

const nonnegative = n => Number.isSafeInteger(n) && n >= 0;
// Only inspect the native history in memory. Never put labels in the
// review, result, stamp or an error.
function historyTop(history) {
  if (!nonnegative(history?.depth) || !Array.isArray(history.undo) ||
      (history.depth ? typeof history.undo[0] !== 'string' : history.undo.length) ||
      (history.redo !== null && typeof history.redo !== 'string')) throw unavailable();
  return {depth:history.depth,label:history.undo[0] ?? null,redo:history.redo};
}

function position(pos) {
  if (pos?.story !== 'body' || !Array.isArray(pos.path) || !pos.path.length ||
      !pos.path.every(nonnegative) || !nonnegative(pos.off)) throw unavailable();
  return [pos.path,pos.off];
}

function explain(id, args, selected) {
  if (id === 'read-document') {
    const part = args.scope === 'selection' ? 'Selected text' : 'Document body';
    if (args.scope === 'selection' && !selected) throw new EditorError('Select the passage in WordCraft first.');
    return {title:'Share text with this chat?', confirmLabel:'Share text', mutation:false,
      rows:[['From',part],['First character',String((args.start ?? 0)+1)],['Maximum','3,000 characters']],
      message:'The chat will receive this excerpt. It may remain in the conversation history.',
      details:args.scope === 'selection' ? 'The selection can include hidden text and tracked deletions.' :
        'Body text can include hidden writing. Tracked deletions are left out.'};
  }
  if (id === 'insert-text') {
    const replace = args.mode === 'replace-selection';
    if (replace !== selected) throw new EditorError(replace ? 'Select the text to replace in WordCraft first.' :
      'Click where you want to insert text in WordCraft. An existing selection cannot be overwritten by insertion.');
    return {title:replace?'Replace selected text?':'Insert text at the cursor?', confirmLabel:replace?'Replace':'Insert',
      mutation:true, rows:[[replace?'New text':'Text to insert',args.text]],
      message:replace?'This replaces the selection in WordCraft.':'This adds text at the current cursor in WordCraft.',
      details:'This changes the open draft. Use Undo to reverse the edit. You choose when to save.'};
  }
  if (id === 'format-selection') {
    if (!selected) throw new EditorError('Select the text to format in WordCraft first.');
    const action = args.enabled?'Apply':'Remove';
    return {title:'Change the selected text style?', confirmLabel:action, mutation:true,
      rows:[['Style',args.style],['Action',action]],
      message:action+' '+args.style+' on the current WordCraft selection.',
      details:'This changes the open draft. Use Undo to reverse the edit. You choose when to save.'};
  }
  if (id === 'word-history') {
    const undo = args.direction === 'undo';
    const action = undo ? 'Undo' : 'Redo';
    return {title:action+' one change in WordCraft?',confirmLabel:action,mutation:true,
      rows:[['Action',action+' one step']],
      message:undo?'Reverse the last change in the open document.':'Restore the last change that was undone.',
      details:'This history includes your changes and chat edits. Chat receives only the result.'};
  }
  if (id === 'select-text') return {title:'Select text in WordCraft?', confirmLabel:'Select', mutation:true,
    rows:[['Exact phrase',args.text]], message:'This replaces the current selection if the phrase occurs just once.',
    details:'Chat learns whether the phrase was selected. No surrounding text will be shared.'};
  return {title:'Move the WordCraft cursor?', confirmLabel:'Move cursor', mutation:true,
    rows:[['Position',args.position === 'start'?'Start of document':'End of document']],
    message:'This clears the current selection and moves the cursor.',
    details:'The text stays as it is. No document text will be shared.'};
}

// Count Unicode code points without expanding the entire document into an array.
function excerpt(scope, value, start=0) {
  if (typeof value !== 'string') throw unavailable();
  let at=0, text='';
  for (const letter of value) {
    if (at < start) { at++; continue; }
    if (at++ >= start+PAGE) return {scope,text,truncated:true};
    text += letter;
  }
  return {scope,text,truncated:false};
}

// select.text searches stored strings (including deleted runs). Only request a
// native range after verifying an unambiguous literal in ordinary body text.
function uniqueRange(data, text) {
  const ambiguous = () => new EditorError('Choose one unique phrase in a plain WordCraft body paragraph.');
  if (!Array.isArray(data?.blocks) || data.blocks.length >= 2000) throw ambiguous();
  let found;
  const utf8 = new TextEncoder();
  for (const block of data.blocks) {
    if (block.type === 'table' && Array.isArray(block.cells) &&
        block.cells.every(row => Array.isArray(row) && row.every(cell => typeof cell === 'string' && !cell.includes(text)))) continue;
    if (block.type !== 'paragraph' || typeof block.text !== 'string') throw ambiguous();
    const index = block.text.indexOf(text);
    if (index < 0) continue;
    if (found || block.text.indexOf(text,index+1) >= 0 || !nonnegative(block.index) || block.objects?.length ||
        block.runs?.length >= 50 || block.runs?.some(r => r.props?.del || r.props?.hidden) ||
        utf8.encode(block.text).length !== block.len) throw ambiguous();
    const off = utf8.encode(block.text.slice(0,index)).length;
    const point = {story:'body',path:[block.index]};
    found = {anchor:{...point,off},focus:{...point,off:off+utf8.encode(text).length}};
  }
  if (!found) throw ambiguous();
  return found;
}

export function createChatEditor({frame, state, authorize, nativeCommand, release, refresh}) {
  let executing = false, target, epoch = 0;
  const sameTarget = (a,b) => a.engine === b.engine && a.documentId === b.documentId &&
    a.resourceId === b.resourceId && a.instanceId === b.instanceId && a.sessionId === b.sessionId;
  const read = (s,command,params={}) => s.engine.request('engine.execute',{command,params,doc:Number(s.documentId)});
  function current(expected) {
    const s = state();
    if (!s || !Number.isSafeInteger(Number(s.documentId)) || (expected &&
        (!sameTarget(expected,s) || expected.revision !== s.revision ||
         expected.generation !== s.generation || expected.lifecycle !== s.lifecycle))) throw unavailable();
    return s;
  }

  // No document contents, selections, file names or account identifiers in
  // the stamp. A selection change alone does not advance the engine revision.
  async function sample(expected, withHistory=false) {
    const s = current();
    const [ui,selection,history] = await Promise.all([s.engine.uiInspect(),read(s,'document.selection'),
      withHistory ? read(s,'edit.undoHistory') : null]);
    current(s);
    const native = ui?.hostDocumentState;
    const doc = native?.documents?.find(d=>d.id === s.documentId);
    if (ui?.hostDocumentVersion !== 1 || ui.hostOwnsDocuments !== true || native?.active !== s.documentId ||
        !doc || doc.revision !== s.revision || doc.pendingSaves !== 0 || ui.pendingSaves !== 0 ||
        ui.hostPaused || ui.ui?.backstage || ui.view?.readMode || ui.dialogs?.length || ui.dialog ||
        !selection || typeof selection.text !== 'string') throw unavailable();
    const anchor = position(selection.anchor), focus = position(selection.focus);
    const selected = JSON.stringify(anchor) !== JSON.stringify(focus);
    // Disjoint cell/column selections can carry text even with a collapsed
    // caret. Never let an insertion silently act on such a selection.
    if (selected !== Boolean(selection.text)) throw unavailable();
    if (!target || !sameTarget(target,s)) {
      target = s;
      epoch++;
    }
    const stamp = JSON.stringify([epoch,s.generation,s.lifecycle,s.revision,anchor,focus]);
    if (expected !== undefined && stamp !== expected) throw unavailable();
    return {s,stamp,selected,selection,top:withHistory ? historyTop(history) : null};
  }

  async function capture() {
    if (executing || frame.inert) return null;
    try {
      const {s,stamp} = await sample();
      if (executing || frame.inert) return null;
      return {stamp,documentId:s.documentId,resourceId:s.resourceId};
    } catch { return null; }
  }

  async function review(id, input, stamp) {
    try {
      if (executing || frame.inert || typeof stamp !== 'string') throw unavailable();
      const args = argumentsFor(id,input);
      const observed = await sample(stamp);
      if (executing || frame.inert) throw unavailable();
      return explain(id,args,observed.selected);
    } catch (error) { throw error instanceof EditorError ? error : unavailable(); }
  }

  function execute(id,input,stamp,candidate,check) {
    return perform(id,input,stamp,candidate,check,false);
  }
  // The host's trusted controls and an authorized chat command operate on the
  // same native document. Only the host may skip the chat grant exchange.
  async function history(direction,stamp,check) {
    await perform('word-history',{direction},stamp,null,check,true);
    return true;
  }
  async function perform(id,input,stamp,candidate,check,trusted) {
    if (executing || frame.inert || typeof stamp !== 'string' || (!trusted && !candidate) || typeof check !== 'function') throw unavailable();
    executing = true;
    let dispatched = false, held = false;
    try {
      const args = argumentsFor(id,input);
      const first = await sample(stamp);
      explain(id,args,first.selected);
      const {instanceId,sessionId,documentId,resourceId} = first.s;
      const guard = () => {
        current(first.s);
        if (frame.inert) throw unavailable();
        check();
      };
      if (!trusted && await authorize(candidate,{instanceId,sessionId,documentId,resourceId,operation:id}) !== true) throw unavailable();
      current(first.s);
      let range;
      if (id === 'select-text') {
        await check.refresh?.();
        guard();
        const data = await first.s.engine.request('document.inspect',{doc:Number(documentId),text:true});
        current(first.s);
        range = uniqueRange(data,args.text);
      }
      const editingHistory = id === 'word-history';
      const before = await sample(stamp,editingHistory);
      await check.refresh?.();
      guard();
      if (id === 'read-document') {
        const answer = await read(before.s,args.scope === 'body'?'document.text':'document.selection',{story:'body'});
        const after = await sample(stamp);
        if (args.scope === 'selection' && answer.text !== after.selection.text) throw unavailable();
        await check.refresh?.();
        guard();
        return {result:excerpt(args.scope,answer.text,args.start),stamp:after.stamp};
      }

      // A nonempty explicit paste goes through WordCraft's plain-text edit,
      // not the clipboard. It has its own Undo step, even next to user typing.
      let command, params, result;
      if (editingHistory) {
        const undo = args.direction === 'undo';
        if (undo ? !before.top.depth : before.top.redo === null)
          throw Object.assign(new EditorError('There is no change to '+args.direction+' in WordCraft.'), {name:'HistoryEmptyError'});
        command='edit.'+args.direction;
        params={};
        result={status:undo?'undone':'redone'};
      } else if (id === 'insert-text') {
        command='edit.pasteText';
        params={text:args.text};
        result={status:before.selected?'replaced':'inserted',saved:false};
      } else if (id === 'format-selection') {
        command='format.'+args.style;
        params={value:args.enabled};
        result={status:'formatted',style:args.style,enabled:args.enabled,saved:false};
      } else if (id === 'select-text') {
        command='select.range';
        params=range;
        result={status:'selected'};
      } else {
        command=args.position === 'start'?'caret.docStart':'caret.docEnd';
        params={};
        result={status:'moved',position:args.position};
      }
      // Do not freeze the window while the person reviews the request. Block
      // new canvas input only across dispatch and verification of this action.
      held = true;
      frame.inert = true;
      await nativeCommand(command,params,documentId,()=>{
        current(before.s);
        check();
        dispatched=true;
      });
      const after = await sample(undefined,editingHistory);
      if (!sameTarget(first.s,after.s) || after.s.generation !== first.s.generation) throw unconfirmed();
      if (id === 'insert-text' && (after.selected || after.s.revision === first.s.revision)) throw unconfirmed();
      if (id === 'format-selection' && (!after.selected || after.selection.text !== before.selection.text ||
          after.selection.format?.[args.style] !== args.enabled)) throw unconfirmed();
      if (id === 'select-text' && (!after.selected || after.selection.text !== args.text)) throw unconfirmed();
      if (id === 'move-cursor' && after.selected) throw unconfirmed();
      if (editingHistory) {
        const undo = args.direction === 'undo';
        if (after.s.revision === before.s.revision || after.top.depth !== before.top.depth+(undo?-1:1) ||
            (undo ? after.top.redo !== before.top.label : after.top.label !== before.top.redo)) throw unconfirmed();
      }
      return {result, stamp:after.stamp};
    } catch (error) {
      if (dispatched) throw unconfirmed();
      throw error instanceof EditorError ? error : unavailable();
    } finally {
      executing = false;
      if (held) release();
    }
  }
  function generation() {
    const value = current().generation;
    if (!nonnegative(value)) throw unavailable();
    return value;
  }
  // This view belongs to one signed-in qcodex link. The other two chats keep
  // the ordinary review/snapshot interface above. A writer never focuses the
  // iframe or uses the keyboard user's selection to decide what to replace.
  async function openWriter(signal, valid, firstCheck) {
    if (executing || frame.inert || !valid() || signal.aborted) throw unavailable();
    const first = {...current()}, win = frame.contentWindow, owner = crypto.randomUUID();
    if (!win || Object.hasOwn(win,'__webosWordWriter')) throw unavailable();
    let permit, revision, selected = false;
    const live = () => !signal.aborted && valid() && frame.contentWindow === win;
    function ready() {
      if (!live() || frame.inert) throw unavailable();
      const now = current();
      if (!sameTarget(first,now)) throw unavailable();
      return now;
    }
    function gate(key, instruction) {
      try {
        if (key !== owner || !live()) return false;
        if (!instruction) return true;
        const p = permit;
        if (!p || p.instruction !== instruction || performance.now() >= p.until) return false;
        permit = null;
        p.check();
        if (ready().generation !== p.generation) return false;
        p.admitted = true;
        return true;
      } catch { return false; }
    }
    function close() {
      permit = null;
      if (win.__webosWordWriter === gate) {
        delete win.__webosWordWriter;
        // Wake an idle page to retire the flag. No edit is queued by this call.
        try { void first.engine.uiInspect().catch(()=>{}); } catch {}
      }
    }
    Object.defineProperty(win,'__webosWordWriter',{value:gate,configurable:true});
    signal.addEventListener('abort',close,{once:true});

    async function issue(action,args,check,readRevision) {
      check();
      const generation = ready().generation;
      const instruction = JSON.stringify({owner,nonce:crypto.randomUUID(),doc:first.documentId,revision:readRevision??revision,action,args});
      const p = {instruction,check,generation,until:performance.now()+8000,admitted:false};
      permit = p;
      let response;
      try {
        response = await first.engine.request('webos.writer',{instruction});
      } catch (error) {
        check();
        if (!p.admitted) throw unavailable();
        if (error?.message === 'history empty') throw new EditorError('History empty');
        throw unconfirmed();
      } finally { permit = null; }
      check();
      if (!p.admitted || !live() || typeof response?.revision !== 'string' || !/^\d+$/.test(response.revision)) throw unconfirmed();
      // A refusal cannot authorize the next edit. Keep the previously
      // reviewed revision until a fresh read has actually returned its data.
      if (!response.changed && readRevision===undefined) revision = response.revision;
      selected = response.selected === true;
      return response;
    }

    // Only the one-use desktop writer may enter here. Keep the host's
    // file binding and lifecycle outside the synchronous Rust view exchange.
    async function tool(input,check) {
      const {name,arguments:args}=input;
      if (!args || typeof args!=='object' || Array.isArray(args) ||
          typeof name!=='string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw badInput();
      const text=value=>({content:[{type:'text',text:JSON.stringify(value)}],isError:false});
      const refused=message=>({content:[{type:'text',text:message}],isError:true});
      const observed=await issue('check',{},check);
      const changed = {status:'document-changed',applied:false};
      // 'check' resets the agent selection on a human edit. Only these two
      // direct reads may use that observation, never a batch or execute.
      if (observed.changed && name!=='get_text' && name!=='inspect_document') return changed;
      const here={...ready()}, doc=Number(first.documentId);
      if (args.doc!==undefined && args.doc!==doc) throw badInput();
      const unchanged=()=>{
        check();
        const now=ready();
        if (now.generation!==here.generation || now.revision!==here.revision) throw unavailable();
      };
      if (name==='save_document') {
        let path=args.path;
        if (path===undefined && here.resourceId==='draft:'+first.documentId)
          return refused('Choose a new DOCX file under /workspace.');
        if (path!==undefined) {
          if (typeof path!=='string' || !/\.docx$/i.test(path) || /[\x00-\x1f\x7f]/.test(path)) throw badInput();
          try { path=canonicalPath(path.replace(/^\/workspace\//,'')); } catch { throw badInput(); }
        }
        const dest=path??here.resourceId;
        // Save As uses Files' create-only write. Save on the existing path
        // uses the original digest and accepted revision, even for equal bytes.
        const command=dest===here.resourceId?'file.save':'file.saveAs';
        let saved;
        try { saved=await nativeCommand(command,{path:dest},first.documentId,unchanged,check); }
        catch (error) {
          if (error?.outcome==='unknown') throw unconfirmed();
          return refused('Save failed. Check Files for a conflict before choosing a different name.');
        }
        if (saved?.committed!==true || !saved.documentSave || saved.path!==dest) throw unconfirmed();
        return {...text({saved:true,path:'/workspace/'+dest,recoveryIncomplete:!!saved.recoveryIncomplete}),
          status:'saved',savedPath:dest};
      }
      if (name==='ui_inspect'||name==='screenshot') {
        const ui=await first.engine.uiInspect();
        unchanged();
        if (ui.ui?.backstage || ui.dialogs?.length || !ui.canvasRect) throw unavailable();
        if (name==='ui_inspect') {
          // No preferences, recent files, unlinked windows or account metadata.
          const {window,canvasRect,pages,scale,dirty}=ui;
          return text({window,canvasRect,pages,scale,dirty,separateCursor:true,selected});
        }
        const image=await first.engine.request('ui.screenshot',{});
        unchanged();
        const data=image?.base64??image?.png;
        if (typeof data!=='string'||!data.startsWith('iVBOR')) return refused('Editor screenshot unavailable. Use render_page.');
        return {content:[{type:'image',mimeType:'image/png',data}],isError:false};
      }
      const bounded={name,arguments:args};
      if (new TextEncoder().encode(JSON.stringify(bounded)).byteLength>30000) throw badInput();
      if (name==='batch' && (!Array.isArray(args.commands)||!args.commands.length||args.commands.length>32)) throw badInput();
      const response=await issue('mcp',bounded,check,observed.changed?observed.revision:undefined);
      if (response.changed) return changed;
      if (!Array.isArray(response.data?.content)) throw unconfirmed();
      await refresh();
      check();
      if (observed.changed) {
        // Do not adopt the cursor or text if the user edited again while
        // this single read was running. There is no retry.
        const now=ready(), result={...response.data,refreshed:true};
        // A response Desktop would truncate cannot count as a reviewed read.
        if (now.generation!==here.generation || now.revision!==observed.revision ||
            response.revision!==observed.revision || result.isError!==false || selected ||
            !result.content.length || !result.content.every(p=>p?.type==='text'&&typeof p.text==='string') ||
            JSON.stringify(result).length>65536) return changed;
        revision=response.revision;
        return result;
      }
      return response.data;
    }

    async function write(id,input,candidate,check) {
      if (executing || !candidate || !live()) throw unavailable();
      executing = true;
      try {
        const {instanceId,sessionId,documentId,resourceId} = first;
        if (await authorize(candidate,{instanceId,sessionId,documentId,resourceId,operation:id}) !== true) throw unavailable();
        const mcp=id==='wordcraft-mcp';
        const args = mcp ? structuredClone(input) : argumentsFor(id,input);
        // Let pending input reach the application before testing its revision.
        // Both here and at commit, human input always stays enabled.
        check();
        await refresh();
        check();
        ready();
        if (mcp) return await tool(args,check);
        const body = id === 'read-document' && args.scope === 'body';
        if (!body) {
          const observed = await issue('check',{},check);
          if (observed.changed) return {status:'document-changed',applied:false};
        }
        explain(id,args,selected);
        let action, params = {}, result;
        if (id === 'read-document') {
          action = body ? 'read-body' : 'read-selection';
        } else if (id === 'select-text') {
          const data = await first.engine.request('document.inspect',{doc:Number(documentId),text:true});
          check();
          action = 'select';
          params = {range:uniqueRange(data,args.text),text:args.text};
          result = {status:'selected'};
        } else if (id === 'move-cursor') {
          action = args.position;
          result = {status:'moved',position:args.position};
        } else if (id === 'insert-text') {
          action = selected ? 'replace' : 'insert';
          params = {text:args.text};
          result = {status:selected?'replaced':'inserted',saved:false};
        } else if (id === 'format-selection') {
          action = args.style;
          params = {enabled:args.enabled};
          result = {status:'formatted',style:args.style,enabled:args.enabled,saved:false};
        } else {
          action = args.direction;
          result = {status:args.direction === 'undo'?'undone':'redone'};
        }
        const before = revision;
        const answer = await issue(action,params,check);
        if (answer.changed) return {status:'document-changed',applied:false};
        if (id === 'read-document') {
          const page = excerpt(args.scope,answer.data?.text,args.start);
          return answer.refreshed ? {...page,refreshed:true} : page;
        }
        if ((id === 'insert-text' && (selected || before === revision)) ||
            (id === 'select-text' && !selected) || (id === 'move-cursor' && selected) ||
            (id === 'word-history' && before === revision)) throw unconfirmed();
        // Publish native dirty/recovery state. A later keystroke cannot turn a
        // completed paste into permission to repeat it.
        await refresh();
        check();
        return result;
      } catch (error) {
        if (error instanceof EditorError) {
          if (error.message === unconfirmed().message) throw error;
          if (error.message === unavailable().message) return {status:'busy',applied:false};
          return {status:'refused',applied:false};
        }
        throw error;
      } finally { executing=false; }
    }
    executing=true;
    try {
      await issue('begin',{},firstCheck);
      return Object.freeze({write});
    } catch (error) {
      close();
      throw error;
    } finally { executing=false; }
  }
  return Object.freeze({commands,capture,review,execute,generation,history,
    ...(typeof refresh === 'function' ? {openWriter} : {})});
}
