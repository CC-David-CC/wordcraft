/** Original synthetic WordCraft paragraphs and control responses. No account or engine needed. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {createChatEditor} from '../chat-editor.mjs';

const point = off => ({story:'body',path:[0],off});
const caret = off => ({anchor:point(off),focus:point(off),text:''});
const selected = text => ({anchor:point(0),focus:point(Buffer.byteLength(text)),text});
const insertion = {mode:'at-cursor',text:'A short paragraph.'};

function fixture() {
  const frame = {inert:false}, grants = [], calls = [], control = {
    selection:caret(0), body:'A private paragraph.', ui:{}, ready:true, permission:true,
    generation:1, lifecycle:1, revision:'1', documentId:'2', resourceId:'draft:2',
    history:[], redo:null
  };
  const engine = {
    async uiInspect() {
      return {hostDocumentVersion:1,hostOwnsDocuments:true,pendingSaves:0,
        hostDocumentState:{active:control.documentId,documents:[{id:control.documentId,revision:control.revision,pendingSaves:0}]},
        ...control.ui};
    },
    async request(method,args) {
      if (args.command==='document.selection') return structuredClone(control.selection);
      if (args.command==='edit.undoHistory') {
        await control.duringHistory?.();
        return {depth:control.history.length,undo:control.history.map(entry=>entry.label),redo:control.redo};
      }
      if (args.command==='document.text') {
        assert.equal(args.params.story,'body');
        await control.duringRead?.();
        return {text:control.body,recent:['never disclose']};
      }
      if (method==='document.inspect') return {blocks:[{index:0,type:'paragraph',text:control.body,len:Buffer.byteLength(control.body)}]};
      throw Error('Unexpected native read.');
    }
  };
  const editor = createChatEditor({
    frame, state:()=>control.ready?{...control,engine,instanceId:'window',sessionId:'current'}:null,
    async authorize(candidate,target) {
      grants.push({candidate,target});
      await control.duringGrant?.();
      return control.permission;
    },
    async nativeCommand(command,params,doc,dispatch) {
      assert.equal(frame.inert,true);
      dispatch();
      calls.push({command,params,doc});
      if (control.failure) throw Error('private document error');
      control.lifecycle++;
      const checkpoint = label=>{
        if (!control.join) control.history.unshift({label,selection:structuredClone(control.selection)});
        control.redo=null;
        control.revision=String(Number(control.revision)+1);
      };
      if (command==='edit.pasteText') {
        checkpoint('Paste: Keep Text Only');
        control.selection=caret(Buffer.byteLength(params.text));
      } else if (command.startsWith('format.')) {
        const style=command.slice(7);
        if (control.selection.format?.[style] !== params.value) {
          checkpoint(style[0].toUpperCase()+style.slice(1));
          control.selection.format={[style]:params.value};
        }
      } else if (command==='edit.undo') {
        if (control.skipUndo) return;
        const step=control.history.shift();
        control.redo=step.label;
        control.restored=control.selection;
        control.selection=step.selection;
        control.revision=String(Number(control.revision)+1);
      } else if (command==='edit.redo') {
        control.history.unshift({label:control.redo,selection:control.selection});
        control.selection=control.restored;
        control.redo=null;
        control.revision=String(Number(control.revision)+1);
      } else if (command==='select.range') {
        const bytes = Buffer.from(control.body);
        control.selection={...params,text:bytes.subarray(params.anchor.off,params.focus.off).toString()};
      } else if (command.startsWith('caret.')) control.selection=caret(0);
      else assert.fail('Unexpected native mutation.');
    },
    release(){frame.inert=false;}
  });
  const stamp=async()=>(await editor.capture()).stamp;
  return {editor,control,frame,grants,calls,stamp};
}

test('only the requested Unicode page crosses the boundary, even when the selection contains private text',async()=>{
  const {control,editor,stamp,grants}=fixture();
  control.selection=selected('Private selection');
  control.body='ab'+'🌷'.repeat(3000)+'end';
  const pin=await stamp(), args={scope:'body',start:2};
  const review=await editor.review('read-document',args,pin);
  assert.doesNotMatch(JSON.stringify([pin,review]),/Private selection|🌷/u);
  assert.equal(grants.length,0);
  const first=await editor.execute('read-document',args,pin,{},()=>{});
  assert.deepEqual(first.result,{scope:'body',text:'🌷'.repeat(3000),truncated:true});
  const last=await editor.execute('read-document',{scope:'body',start:3002},pin,{},()=>{});
  assert.deepEqual(last.result,{scope:'body',text:'end',truncated:false});
  const selection=await editor.execute('read-document',{scope:'selection'},pin,{},()=>{});
  assert.deepEqual(selection.result,{scope:'selection',text:'Private selection',truncated:false});
});

test('invalid commands and unreviewable arguments cannot reach authorization or paste',async()=>{
  const {editor,stamp,grants,calls}=fixture(), pin=await stamp();
  for (const text of ['',null,'  ','\t','a\u202eZ','a\u200bZ','A\rB','x\0y','x\u0085y','\ud800','🚲'.repeat(1201)]) {
    await assert.rejects(editor.execute('insert-text',{...insertion,text},pin,{},()=>{}));
  }
  for (const [id,args] of [['file.save',{}],['__proto__',{}],['read-document',{scope:'other'}],
    ['read-document',{scope:'body',start:10000001}],['read-document',{scope:'body',start:-1}],
    ['read-document',{scope:'body',start:1.5}],['insert-text',{...insertion,html:'x'}],
    ['insert-text',{text:'x'}],['format-selection',{style:'bold',enabled:1}],
    ['select-text',{text:'a\nb'}],['move-cursor',{position:'other'}]]) {
    await assert.rejects(editor.review(id,args,pin));
    await assert.rejects(editor.execute(id,args,pin,{},()=>{}));
  }
  assert.equal(grants.length+calls.length,0);
});

test('insertion is explicit, bounded and independent of later edits to the request',async()=>{
  const {editor,stamp,control,calls,grants,frame}=fixture();
  const pin=await stamp(), text='\n\tA'+ '📘'.repeat(1197), args={...insertion,text};
  const review=await editor.review('insert-text',args,pin);
  assert.equal(review.rows[0][1],text);
  const candidate={};
  control.duringGrant=()=>{args.text='changed after review';};
  const answer=await editor.execute('insert-text',args,pin,candidate,()=>assert.equal(calls.length,0));
  assert.deepEqual(grants,[{candidate,target:{instanceId:'window',sessionId:'current',documentId:'2',resourceId:'draft:2',operation:'insert-text'}}]);
  assert.deepEqual(calls,[{command:'edit.pasteText',params:{text},doc:'2'}]);
  assert.equal(frame.inert,false);
  assert.deepEqual(answer.result,{status:'inserted',saved:false});
  assert.equal(answer.stamp,await stamp());
  await assert.rejects(editor.execute('insert-text',insertion,pin,{},()=>{}));
  assert.equal(calls.length,1);
});

test('a changed input generation, document, selection or revision cancels a pending grant',async()=>{
  for (const change of [c=>c.generation++,c=>c.documentId='3',c=>c.revision='2',c=>c.selection=caret(5),
    c=>c.resourceId='Other.docx',c=>c.ready=false,c=>c.ui.hostPaused=true,c=>c.ui.dialogs=['open'],
    c=>c.ui.ui={backstage:true},c=>c.ui.view={readMode:true},c=>c.ui.pendingSaves=1,c=>c.permission=false]) {
    const {editor,stamp,control,calls,grants}=fixture();
    control.duringGrant=()=>change(control);
    await assert.rejects(editor.execute('insert-text',insertion,await stamp(),{},()=>{}));
    assert.equal(grants.length,1);
    assert.equal(calls.length,0);
  }
});

test('late file changes and revocation do not return previously authorized text',async()=>{
  const {editor,stamp,control}=fixture();
  control.duringRead=()=>control.generation++;
  await assert.rejects(editor.execute('read-document',{scope:'body'},await stamp(),{},()=>{}));
  let allowed=true;
  control.duringRead=()=>{allowed=false;};
  await assert.rejects(editor.execute('read-document',{scope:'body'},await stamp(),{},()=>assert.ok(allowed)));
});

test('failed checks and engine errors release input and never retry an uncertain write',async()=>{
  const {editor,control,stamp,frame,calls}=fixture();
  await assert.rejects(editor.execute('insert-text',insertion,await stamp(),{},()=>{throw Error('private grant error');}),/WordCraft changed/);
  assert.equal(frame.inert,false);
  assert.equal(calls.length,0);
  control.failure=true;
  await assert.rejects(editor.execute('insert-text',insertion,await stamp(),{},()=>{}),/could not be verified/);
  assert.equal(calls.length,1);
  assert.equal(frame.inert,false);
});

test('literal search requires one exact match, uses UTF-8 positions and never returns its contents',async()=>{
  const {editor,control,stamp,calls}=fixture();
  control.body='Café 🐝 picnic picnic';
  await assert.rejects(editor.execute('select-text',{text:'picnic'},await stamp(),{},()=>{}));
  assert.equal(calls.length,0);
  control.body='Café 🐝 picnic';
  const answer=await editor.execute('select-text',{text:'picnic'},await stamp(),{},()=>{});
  assert.deepEqual(answer.result,{status:'selected'});
  assert.equal(calls[0].params.anchor.off,Buffer.byteLength('Café 🐝 '));
  assert.equal(calls[0].params.focus.off,Buffer.byteLength(control.body));
});

test('a selection cannot be silently overwritten or styled at a collapsed cursor',async()=>{
  const {editor,control,stamp,calls}=fixture();
  const style={style:'italic',enabled:false};
  await assert.rejects(editor.review('format-selection',style,await stamp()));
  await assert.rejects(editor.review('insert-text',{...insertion,mode:'replace-selection'},await stamp()));
  control.selection=selected('One word');
  await assert.rejects(editor.execute('insert-text',insertion,await stamp(),{},()=>{}));
  const formatted=await editor.execute('format-selection',style,await stamp(),{},()=>{});
  assert.deepEqual(calls[0],{command:'format.italic',params:{value:false},doc:'2'});
  assert.deepEqual(formatted.result,{...style,saved:false,status:'formatted'});
  const replaced=await editor.execute('insert-text',{mode:'replace-selection',text:'Two'},await stamp(),{},()=>{});
  assert.equal(replaced.result.status,'replaced');
  const moved=await editor.execute('move-cursor',{position:'start'},await stamp(),{},()=>{});
  assert.equal(moved.result.status,'moved');
  assert.equal(calls.at(-1).command,'caret.docStart');
});

test('shared one-step history accepts only the exact schema and never shares native labels',async()=>{
  const {editor,control,stamp,grants,calls}=fixture();
  const spec=editor.commands.find(c=>c.id==='word-history');
  assert.deepEqual(spec.parameters,{type:'object',properties:{direction:{type:'string',enum:['undo','redo']}},
    required:['direction'],additionalProperties:false});
  const pin=await stamp();
  for (const args of [null,[],{}, {direction:'undo',times:2},{direction:'Undo'},{direction:'redo '},{direction:1}]) {
    await assert.rejects(editor.execute(spec.id,args,pin,{},()=>{}));
    await assert.rejects(editor.review(spec.id,args,pin));
  }
  await assert.rejects(editor.history('edit.undo',pin,()=>{}));
  await assert.rejects(editor.execute(spec.id,{direction:'undo'},pin,null,()=>{}));
  assert.equal(grants.length,0);
  for (const direction of ['undo','redo'])
    await assert.rejects(editor.history(direction,pin,()=>{}),{name:'HistoryEmptyError'});
  assert.equal(calls.length,0);
  control.history.push({label:'Private native label',selection:caret(0)});
  control.selection=caret(1);
  const undo={direction:'undo'};
  const info=await editor.review(spec.id,undo,await stamp());
  assert.equal(info.mutation,true);
  assert.equal(info.confirmLabel,'Undo');
  const answer=await editor.execute(spec.id,undo,await stamp(),{},()=>{});
  assert.deepEqual(answer.result,{status:'undone'});
  assert.doesNotMatch(JSON.stringify([answer,info]),/Private native label/);
  assert.equal(grants[0].target.operation,spec.id);
  const read=await editor.execute('read-document',{scope:'body'},answer.stamp,{},()=>{});
  assert.equal(await editor.history('redo',read.stamp,()=>{}),true);
  assert.deepEqual(control.selection,caret(1));
  assert.equal(await editor.history('undo',await stamp(),()=>{}),true);
  const redone=await editor.execute(spec.id,{direction:'redo'},await stamp(),{},()=>{});
  assert.deepEqual(redone.result,{status:'redone'});
  assert.deepEqual(calls.map(c=>c.command),['edit.undo','edit.redo','edit.undo','edit.redo']);
});

test('a read or selection and repeated formatting do not consume a native undo step',async()=>{
  const {editor,control,stamp,calls}=fixture();
  control.selection=selected('A phrase');
  for(let i=0;i<2;i++)await editor.execute('format-selection',{style:'bold',enabled:true},await stamp(),{},()=>{});
  await editor.execute('move-cursor',{position:'end'},await stamp(),{},()=>{});
  await editor.execute('read-document',{scope:'body'},await stamp(),{},()=>{});
  const pin=await stamp();
  const work=editor.history('undo',pin,()=>{});
  await assert.rejects(editor.history('undo',pin,()=>{}));
  assert.equal(await work,true);
  assert.deepEqual(control.selection,selected('A phrase'));
  await assert.rejects(editor.history('undo',pin,()=>{}));
  assert.equal(calls.filter(c=>c.command==='edit.undo').length,1);
});

test('the final permission refresh blocks all operations before input is held',async()=>{
  for (const [id,args] of [['read-document',{scope:'body'}],['insert-text',insertion],
    ['select-text',{text:'private'}],['format-selection',{style:'bold',enabled:true}],
    ['move-cursor',{position:'end'}],['word-history',{direction:'undo'}]]) {
    const {editor,control,stamp,frame,calls}=fixture();
    if (id==='format-selection') control.selection=selected('A phrase');
    control.history.push({label:'Typing',selection:caret(0)});
    let count=0;
    const check=()=>{};
    check.refresh=async()=>{
      assert.equal(frame.inert,false);
      if (++count===(id==='select-text'||id==='read-document'?2:1)) throw Error('revoked');
    };
    await assert.rejects(editor.execute(id,args,await stamp(),{},check),/WordCraft changed/);
    assert.equal(count,id==='select-text'||id==='read-document'?2:1);
    assert.equal(calls.length,0);
    assert.equal(frame.inert,false);
  }
});

test('manual history rechecks the original target and Stop across the permission refresh',async()=>{
  for (const change of [c=>c.generation++,c=>c.documentId='3',c=>c.revision='9',
    c=>c.resourceId='Other.docx',c=>c.ready=false,c=>c.lifecycle++,c=>c.stopped=true]) {
    const {editor,control,stamp,calls,frame}=fixture();
    const reply=await editor.execute('insert-text',insertion,await stamp(),{},()=>{});
    const check=()=>{if(control.stopped)throw Error('Stopped');};
    check.refresh=async()=>{assert.equal(frame.inert,false);change(control);};
    await assert.rejects(editor.history('undo',reply.stamp,check),/WordCraft changed/);
    assert.equal(calls.length,1);
    assert.equal(frame.inert,false);
  }
});

test('an equal-revision replacement and a changed selection reject an earlier approval',async()=>{
  for(const change of [c=>c.documentId='4',c=>c.resourceId='Another.docx',c=>c.selection=caret(1)]) {
    const {editor,control,stamp,calls}=fixture();
    const prior=await stamp();
    control.history.push({label:'Typing',selection:caret(0)});
    change(control);
    await assert.rejects(editor.history('undo',prior,()=>{}));
    assert.equal(calls.length,0);
  }
});

test('unconfirmed native history is neither reported as successful nor retried',async()=>{
  for(const change of [c=>c.skipUndo=true,c=>c.failure=true]) {
    const {editor,control,stamp,calls,frame}=fixture();
    const reply=await editor.execute('insert-text',insertion,await stamp(),{},()=>{});
    change(control);
    await assert.rejects(editor.history('undo',reply.stamp,()=>{}),/could not be verified/);
    assert.equal(calls.length,2);
    assert.equal(frame.inert,false);
  }
});
