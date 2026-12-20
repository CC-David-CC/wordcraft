/** A browser queue can outlive the JS request. Check the exact instruction at commit. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {createChatEditor} from '../chat-editor.mjs';

async function fixture() {
  const frame = {inert:false,contentWindow:{}}, session = new AbortController();
  let rev=1, value='Original';
  const state = {instanceId:'w',sessionId:'s',documentId:'1',resourceId:'draft:1',generation:2,
    get revision(){return String(rev);},engine:{uiInspect:async()=>({}),request}};
  const info = {valid:true,authorized:true,actions:[],before:null,commit:null};
  function check(){if(!info.valid)throw Error('link ended');}
  async function request(method,{instruction}) {
    assert.equal(method,'webos.writer');
    const {action,owner,revision,args}=JSON.parse(instruction);
    info.actions.push(action);
    const gate=frame.contentWindow.__webosWordWriter;
    assert.equal(gate(owner,''),true);
    assert.equal(gate('other',instruction),false);
    assert.equal(gate(owner,instruction+' '),false);
    if (info.before) await info.before(action);
    if (!gate(owner,instruction)) throw Error('writer unavailable');
    assert.equal(gate(owner,instruction),false);
    assert.equal(frame.inert,false);
    const changed=action!=='begin' && revision!==String(rev);
    if (changed&&action!=='read-body') {
      // The native check resets only the agent selection on a revision change.
      info.selected=false;
      return {changed,revision:String(rev)};
    }
    if (action==='insert') { value+=args.text; rev++; }
    if (action==='mcp') {
      info.last=structuredClone(args);
      if(args.name==='select_text') info.selected=true;
      if (args.name==='type_text') {value+=args.arguments.text;rev++;}
    }
    const data=action==='mcp'?{content:[{type:'text',text:value}],isError:false}:{text:value};
    const result={revision:String(rev),data,refreshed:changed,selected:info.selected};
    if (info.commit) await info.commit(action,result);
    return result;
  }
  const native=createChatEditor({frame,state:()=>state,refresh:async()=>{},
    nativeCommand:async(command,{path},doc,guard)=>{
      guard();
      info.saved={command,path,doc};
      if(info.conflict)throw Error('conflict');
      return {committed:true,documentSave:true,path};
    },
    authorize:async(_,target)=>info.authorized&&target.resourceId===state.resourceId});
  const writer=await native.openWriter(session.signal,()=>info.valid,check);
  return Object.assign(info,{frame,state,session,change(text){rev++;value=text;state.generation++;},
    mcp:(name,args={})=>writer.write('wordcraft-mcp',{name,arguments:args},{},check),
    body:()=>value, read:()=>writer.write('read-document',{scope:'body'},{},check),
    add:()=>writer.write('insert-text',{mode:'at-cursor',text:'!'},{},check)});
}

test('clicks do not move the writer or end its link, a human edit requires a fresh plan',async()=>{
  const f=await fixture();
  f.state.generation++;
  assert.equal((await f.add()).status,'inserted');
  f.change('My version');
  assert.deepEqual(await f.add(),{status:'document-changed',applied:false});
  assert.equal(f.body(),'My version');
  assert.equal((await f.read()).text,'My version');
  assert.equal((await f.add()).status,'inserted');
  assert.equal(f.body(),'My version!');
  f.session.abort();
  assert.equal(f.frame.contentWindow.__webosWordWriter,undefined);
});

test('native instruction cannot land after intervening input or after its one-use gate closes',async()=>{
  for (const direction of ['input','stop','resource','account']) {
    const f=await fixture();
    f.before=action=>{
      if(action!=='insert')return;
      if(direction==='input')f.change('Human');
      if(direction==='stop')f.session.abort();
      if(direction==='resource')f.state.resourceId='other';
      if(direction==='account')f.valid=false;
    };
    if(direction==='account')await assert.rejects(f.add);
    else assert.equal((await f.add()).applied,false,direction);
    assert.equal(f.body(),direction==='input'?'Human':'Original');
    assert.equal(f.frame.inert,false);
    f.session.abort();
  }
});

test('denied edits never enter the frame and an edit followed by typing is reported exactly once',async()=>{
  const f=await fixture();
  f.authorized=false;
  assert.equal((await f.add()).applied,false);
  assert.deepEqual(f.actions,['begin']);
  f.authorized=true;
  f.commit=action=>{if(action==='insert')f.change(f.body()+' Human');};
  assert.equal((await f.add()).status,'inserted');
  assert.equal(f.body(),'Original! Human');
  assert.equal((await f.read()).refreshed,true);
  assert.equal(f.actions.filter(x=>x==='insert').length,1);
  f.session.abort();
});

test('MCP enters the same one-use writer, a human edit blocks a queued batch',async()=>{
  const f=await fixture();
  assert.equal((await f.mcp('type_text',{text:'!'})).isError,false);
  assert.equal(f.body(),'Original!');
  assert.deepEqual(f.actions,['begin','check','mcp']);
  assert.equal(f.frame.inert,false);
  f.before=action=>{if(action==='mcp')f.change('Human');};
  const r=await f.mcp('batch',{commands:[{command:'text.insert',params:{text:'Lost'}}]});
  assert.equal(r.applied,false);
  assert.equal(f.body(),'Human');
  f.before=null;
  assert.equal((await f.mcp('type_text',{text:'Stale'})).status,'document-changed');
  assert.equal(f.body(),'Human');
  f.session.abort();
  await assert.rejects(f.mcp('get_text'));
});

test('MCP save stays in account DOCX scope and requires the native completion',async()=>{
  const f=await fixture();
  for (const path of ['/tmp/unsafe.docx','/workspace/../other.docx','/workspace/x.pdf','/workspace/.private/x.docx']) {
    assert.equal((await f.mcp('save_document',{path})).applied,false);
    assert.equal(f.saved,undefined);
  }
  f.conflict=true;
  assert.equal((await f.mcp('save_document',{path:'/workspace/Documents/Existing.docx'})).isError,true);
  f.conflict=false;
  const result=await f.mcp('save_document',{path:'/workspace/Documents/Copy.docx'});
  assert.deepEqual(f.saved,{command:'file.saveAs',doc:'1',path:'Documents/Copy.docx'});
  assert.equal(result.status,'saved');
  assert.equal(result.savedPath,f.saved.path);
  f.session.abort();
});

for (const name of ['get_text','inspect_document']) {
  test(name+' reads a pre-existing human change once with the new revision and no old selection',async()=>{
    const f=await fixture();
    await f.mcp('select_text',{text:'Original'});
    assert.equal(f.selected,true);
    f.change('3 orders\nHuman note');
    const read=await f.mcp(name);
    assert.equal(read.isError,false);
    assert.equal(read.refreshed,true);
    assert.equal(read.content[0].text,'3 orders\nHuman note');
    assert.equal(f.selected,false);
    assert.deepEqual(f.actions,['begin','check','mcp','check','mcp']);
    const fresh=await f.mcp(name);
    assert.equal(fresh.refreshed,undefined);
    assert.equal(fresh.content[0].text,'3 orders\nHuman note');
    assert.equal(f.saved,undefined);
  });

  test(name+' never repeats a command after a second edit, cancellation or target loss',async()=>{
    for (const other of ['input','revision','stop','account','document']) {
      const f=await fixture();
      f.change('First');
      f.before=action=>{
        if(action!=='mcp')return;
        if(other==='input')f.change('Second');
        if(other==='revision'){f.change('Second');f.state.generation--;}
        if(other==='stop')f.session.abort();
        if(other==='account')f.valid=false;
        if(other==='document')f.state.documentId='2';
      };
      const read=await f.mcp(name).catch(()=>null);
      assert.deepEqual(f.actions,['begin','check','mcp']);
      assert.equal(read?.content,undefined);
      assert.equal(read?.refreshed,undefined);
      assert.equal(f.last,undefined);
      assert.equal(f.saved,undefined);
    }
  });
}

test('a prior human edit still blocks selections, writes, history, batches, saves and other tools',async()=>{
  for (const name of ['type_text','select_text','execute','batch','save_document','ui_inspect',
                      'undo_human_edit','click','press_key','render_page']) {
    const f=await fixture();
    f.change('Human');
    const answer=await f.mcp(name,{text:'stale',path:'/workspace/Documents/Other.docx'});
    assert.deepEqual(answer,{status:'document-changed',applied:false},name);
    assert.deepEqual(f.actions,['begin','check']);
    assert.equal(f.saved,undefined);
    assert.equal(f.body(),'Human');
  }
});

const mixed={commands:[{command:'document.text'},{command:'text.insert',params:{text:'Stale'}}]};

test('neither a refused edit nor a mixed batch acknowledges a human revision', async()=>{
  const f=await fixture();
  f.change('Human note');
  for (const [name,args] of [['batch',mixed],['select_text',{text:'Human'}],['execute',{command:'edit.undo'}],
                              ['undo_human_edit',{editId:'1'}],['type_text',{text:'Stale'}],['save_document',{}]]) {
    const answer=await f.mcp(name,args);
    assert.deepEqual(answer,{status:'document-changed',applied:false});
  }
  assert.equal(f.actions.filter(x=>x==='mcp').length,0);
  assert.equal(f.body(),'Human note');
  assert.equal(f.saved,undefined);
  assert.equal((await f.mcp('get_text')).refreshed,true);
  assert.equal((await f.mcp('select_text',{text:'Human'})).isError,false);
  assert.equal(f.selected,true);
  assert.equal((await f.mcp('inspect_document')).isError,false);
  assert.equal(f.selected,true);
});

for (const name of ['get_text','inspect_document']) {
  test(name+' cannot release a stale write after a partial or superseded read',async()=>{
    for (const mode of ['input','revision','error','empty','malformed','oversize','wrong-revision','old-selection']) {
      const f=await fixture();
      f.change('First');
      f.commit=(action,r)=>{
        if(action!=='mcp')return;
        if(mode==='input')f.state.generation++;
        if(mode==='revision'){f.change('Second');f.state.generation--;}
        if(mode==='error')r.data.isError=true;
        if(mode==='empty')r.data.content=[];
        if(mode==='malformed')r.data.content=[{type:'text'}];
        if(mode==='oversize')r.data.content[0].text='x'.repeat(65536);
        if(mode==='wrong-revision')r.revision='99';
        if(mode==='old-selection')r.selected=true;
      };
      const read=await f.mcp(name);
      assert.equal(read.applied,false,mode);
      assert.equal(read.content,undefined,mode);
      assert.equal(read.refreshed,undefined,mode);
      f.commit=null;
      assert.equal((await f.mcp('batch',mixed)).applied,false,mode);
      assert.equal((await f.mcp('type_text',{text:'Stale'})).applied,false,mode);
      assert.equal(f.actions.filter(x=>x==='mcp').length,1,mode);
      assert.equal(f.body(),mode==='revision'?'Second':'First');
      assert.equal((await f.mcp(name)).refreshed,true,mode);
    }
  });

  test(name+' exposes no data after cancellation, owner loss or replacement at commit',async()=>{
    for (const mode of ['stop','owner','resource','document','session','instance']) {
      const f=await fixture();
      f.change('First');
      f.commit=action=>{
        if(action!=='mcp')return;
        if(mode==='stop')f.session.abort();
        if(mode==='owner')f.valid=false;
        if(mode==='resource')f.state.resourceId='Documents/Another.docx';
        if(mode==='document')f.state.documentId='2';
        if(mode==='session')f.state.sessionId='other';
        if(mode==='instance')f.state.instanceId='other';
      };
      const read=await f.mcp(name).catch(()=>null);
      assert.equal(read?.content,undefined,mode);
      assert.equal(read?.refreshed,undefined,mode);
      assert.deepEqual(f.actions,['begin','check','mcp']);
      assert.equal(f.body(),'First');
    }
  });
}
