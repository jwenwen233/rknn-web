const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const context = vm.createContext({
  window: { addEventListener() {}, matchMedia: () => ({ addEventListener() {} }) },
  document: {}, console, TextDecoder,
});
vm.runInContext(readFileSync(process.env.RKLLM_TEST_APP || require('node:path').join(__dirname, '../static/app.js'), 'utf8').replace(/^import .*;$/m, '') +
  '\nthis.api = {splitThinking, buildOpenAIPayload, consumeOpenAIStream, state, loadStoredConfig, chatOptions, freeSlot, parseSlotIds, toApiMessage, activeModel, attachmentList};', context);
const {splitThinking: split, buildOpenAIPayload: payload, consumeOpenAIStream: consume, state} = context.api;
let count = 0;
function check(label, fn) { fn(); count++; console.log('PASS', label); }
check('plain model has no reasoning entry', () => {
  const p = split({text:'正常回答'}); assert.equal(p.hasThinking, false); assert.equal(p.answer, '正常回答');
});
check('completed tagged reasoning', () => {
  const p = split({text:'<think>思考</think>\n答案'}); assert.equal(p.thinking, '思考'); assert.equal(p.answer, '答案');
});
check('unfinished reasoning stays out of answer', () => {
  const p = split({text:'<think>思考'}); assert.equal(p.answer, ''); assert.equal(p.thinkingDone, false);
});
check('separate reasoning field', () => {
  const p = split({text:'答案', reasoning:'思考'}); assert.equal(p.answer, '答案'); assert.equal(p.thinking, '思考');
});
check('reasoning only response', () => assert.equal(split({reasoning:'思考'}).hasThinking, true));
check('legacy missing opening tag', () => assert.equal(split({text:'思考</think>答案'}).answer, '答案'));
check('literal markup in prose remains answer', () => {
  const text = '标签 `<think>内容</think>` 示例'; assert.equal(split({text}).answer, text);
});
check('code fence markup remains answer', () => {
  const text = '```xml\n<think>内容</think>\n```'; assert.equal(split({text}).answer, text);
});
check('every partial opening tag is held back', () => {
  for(let i=1;i<7;i++) assert.equal(split({text:'<think>'.slice(0,i),streaming:true}).answer, '');
});
check('every partial closing tag is held back', () => {
  for(let i=1;i<8;i++) assert.equal(split({text:'<think>思考'+'</think>'.slice(0,i),streaming:true}).thinking, '思考');
});
check('payload uses server defaults even with stale settings', () => {
  Object.assign(state.config, {temperature:2, topK:100, idSlot:5, maxTokens:2048});
  const p = payload('hello', null, []);
  assert.deepEqual(Object.keys(p).sort(), ['cache_prompt','id_slot','messages','model','stream']);
  assert.equal(p.id_slot,0); assert.equal(p.cache_prompt,false);
  for (const k of ['temperature','top_p','top_k','repeat_penalty','stop','extra_body','n_predict','max_tokens']) assert.equal(k in p, false);
});
check('history carries answer only and excludes stopped/error/inflight/think-only pairs', () => {
  const history = [
    {role:'user',text:'q1'}, {role:'assistant',text:'<think>secret</think>answer'},
    {role:'user',text:'q2'}, {role:'assistant',text:'partial',stopped:true},
    {role:'user',text:'q3'}, {role:'assistant',text:'error',error:true},
    {role:'user',text:'q4'}, {role:'assistant',text:'pending',streaming:true},
    {role:'user',text:'q5'}, {role:'assistant',text:'<think>only'},
  ];
  const p = payload('new',null,history); assert.equal(p.messages.length,4); assert.equal(p.messages[2].content,'answer');
});
check('old config drops removed fields', () => {
  delete state.config.temperature; delete state.config.topK; delete state.config.idSlot; delete state.config.maxTokens;
  context.localStorage = {getItem:()=>JSON.stringify({temperature:2,topK:100,idSlot:5,maxTokens:256})};
  context.api.loadStoredConfig(); assert.equal(state.config.maxTokens,undefined); assert.equal(state.config.temperature,undefined);
});

check('empty thinking block has no disclosure',()=>assert.equal(split({text:'<think>\n\n</think>2'}).hasThinking,false));
check('session slot is used instead of legacy config',()=>assert.equal(payload('q',null,[],{slotId:3}).id_slot,3));
check('thinking mode becomes a real request field',()=>{
  state.config.thinkingMode='off';assert.equal(payload('q',null,[]).chat_template_kwargs.enable_thinking,false);
  state.config.thinkingMode='on';assert.equal(payload('q',null,[]).chat_template_kwargs.enable_thinking,true);
  state.config.thinkingMode='auto';assert.equal(payload('q',null,[]).chat_template_kwargs,undefined);
});
check('enabled generation controls are sent only when selected',()=>{
  Object.assign(state.config,{generationLimit:'128',samplingEnabled:true,checkpointEnabled:true,tieEmbedding:'1'});
  const p=payload('q',null,[]);assert.equal(p.n_predict,128);assert.equal(p.top_k,40);assert.equal(p.checkpoint_interval,128);assert.equal(p.tie_word_embedding,1);
  Object.assign(state.config,{generationLimit:'',samplingEnabled:false,checkpointEnabled:false,tieEmbedding:'auto'});
});
check('cache restore replays only post-snapshot turns without system prompt',()=>{
  const h=[{role:'user',text:'old'},{role:'assistant',text:'old answer'},{role:'user',text:'new'},{role:'assistant',text:'new answer'}];
  const p=payload('next',null,h,{slotId:2,cacheFile:'/a.kv',cacheBoundary:2});
  assert.equal(p.cache_prompt,true);assert.equal(p.load_kvcache_path,'/a.kv');assert.equal(p.messages.length,3);assert.equal(p.messages[0].content,'new');
});
check('audio and frame history use correct content types',()=>{
  const audio=context.api.toApiMessage('user','audio',{kind:'audio',base64:'data:audio/wav;base64,YQ=='});
  assert.equal(audio.content[0].input_audio.data,'YQ==');assert.equal(audio.content[0].input_audio.format,'wav');
  const video=context.api.toApiMessage('user','video',{kind:'video',frames:['a','b']});assert.equal(video.content[0].video_frames.frames.length,2);
  assert.equal(context.api.toApiMessage('user','image','data:image/jpeg;base64,a').content[0].type,'image_url');
});
check('one registered slot binds only one active session',()=>{
  state.config.registeredSlots='0';state.sessions=[{id:'s',slotId:0,messages:[]}];assert.equal(context.api.freeSlot(),null);
  state.config.registeredSlots='0,1';assert.equal(context.api.freeSlot(),1);
  state.sessions[0].slotId=null;assert.equal(context.api.freeSlot(),0);
  assert.throws(()=>context.api.parseSlotIds('0,abc'));
  state.sessions=[];state.config.registeredSlots='0';
});
check('slot holding the session sends only the new message with cache_prompt true (official test.py)',()=>{
  const session={id:'s-inc',slotId:0,messages:[{role:'user',text:'q1'},{role:'assistant',text:'a1'}]};
  state.slotOwners.set(0,'s-inc');
  const p=payload('q2',null,session.messages,session);
  assert.equal(p.messages.length,1); assert.equal(p.messages[0].content,'q2'); assert.equal(p.cache_prompt,true); assert.equal('load_kvcache_path' in p,false);
  state.slotOwners.set(0,'other');
  const r=payload('q2',null,session.messages,session);
  assert.equal(r.cache_prompt,false); assert.equal(r.messages.at(-1).content,'q2'); assert.ok(r.messages.length>=3);
  state.slotOwners.clear();
});
check('image and audio go in one message in official Omni order',()=>{
  const m=context.api.toApiMessage('user','q',[{kind:'audio',base64:'data:audio/wav;base64,QQ=='},{kind:'image',base64:'data:image/jpeg;base64,SQ=='}]);
  assert.deepEqual(m.content.map(c=>c.type),['image_url','input_audio','text']);
  assert.equal(m.content[1].input_audio.data,'QQ==');assert.equal(m.content[2].text,'q');
});
check('legacy attachment shapes still replay',()=>{
  assert.equal(context.api.attachmentList('data:image/jpeg;base64,a')[0].kind,'image');
  assert.equal(context.api.attachmentList({kind:'audio',base64:'x'}).length,1);
  assert.equal(context.api.attachmentList(null).length,0);
  const p=payload('n',null,[{role:'user',text:'old',imageBase64:'data:image/jpeg;base64,a'},{role:'assistant',text:'ok'}],{id:'leg',slotId:0});
  assert.equal(p.messages.find(m=>Array.isArray(m.content)).content[0].type,'image_url');
});
check('selected model is used when several are loaded',()=>{
  state.models=['a','b']; state.config.model='b';
  assert.equal(context.api.activeModel(),'b'); assert.equal(payload('q',null,[]).model,'b');
  state.config.model='gone'; assert.equal(context.api.activeModel(),'a');
  state.models=[]; state.config.model='';
});
check('activated archive sends only the new message on top of its saved KV Cache',()=>{
  const h=[{role:'user',text:'q1'},{role:'assistant',text:'a1'},{role:'user',text:'q2'},{role:'assistant',text:'a2'}];
  const p=payload('q3',null,h,{id:'arc',slotId:1,cacheFile:'/data/kvcache/rkllm-studio-arc-archive.kv',cacheBoundary:4,cacheSource:'archive'});
  assert.equal(p.load_kvcache_path,'/data/kvcache/rkllm-studio-arc-archive.kv'); assert.equal(p.cache_prompt,true); assert.equal(p.id_slot,1);
  assert.equal(JSON.stringify(p.messages.map(m=>m.content)),'["q3"]');
});
check('embedding results do not leak into chat history',()=>{
  const p=payload('next',null,[{role:'user',text:'vector input'},{role:'assistant',text:'vector',embedding:[1,2]}]);assert.equal(p.messages.length,2);
});

function response(text, stride=1) {
  const bytes = new TextEncoder().encode(text); let i = 0;
  return {body:{getReader:()=>({
    read:async()=>i<bytes.length ? {done:false,value:bytes.slice(i,(i+=stride))} : {done:true},
    cancel:async()=>{},releaseLock(){}
  })}};
}
const event = data => 'data: '+JSON.stringify(data)+'\r\n\r\n';
(async()=>{
  let out='';
  await consume(response(event({choices:[{delta:{content:'中文🙂'}}]})+'data: [DONE]'),d=>out+=d.choices[0].delta.content);
  check('UTF-8 split at every byte with EOF terminal marker',()=>assert.equal(out,'中文🙂'));
  await consume(response(event({choices:[{delta:{},finish_reason:'length'}]})),()=>{});
  check('finish_reason without DONE is accepted',()=>{});
  await assert.rejects(consume(response(event({choices:[{delta:{content:'partial'}}]})),()=>{}),/意外中断/); count++;
  await assert.rejects(consume(response('data: invalid\n\n'),()=>{}),/无效/); count++;
  await assert.rejects(consume(response(event({error:{message:'busy'}})),()=>{}),/busy/); count++;
  let reason='';
  await consume(response(event({choices:[{delta:{reasoning_content:'思考'}}]})+event({choices:[{delta:{},finish_reason:'stop'}]})),d=>reason+=d.choices?.[0]?.delta?.reasoning_content||'');
  check('stream accepts reasoning_content',()=>assert.equal(reason,'思考'));
  console.log(`${count} regression checks passed`);
})().catch(e=>{console.error(e);process.exitCode=1;});
