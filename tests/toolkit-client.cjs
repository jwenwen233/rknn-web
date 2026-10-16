const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const path = require('node:path');
const file = process.env.RKLLM_TOOLKIT_CLIENT || path.join(__dirname, '../static/toolkit-client.js');
const context = vm.createContext({ URL, TextEncoder, TextDecoder });
vm.runInContext(fs.readFileSync(file,'utf8').replace(/export /g,''),context);
const { buildToolkitRequest: build, readToolkitResponse: read, toolkitImpact: impact } = context;
let checks = 0;
function test(name, fn) { fn(); checks++; console.log('PASS',name); }
const page = 'http://127.0.0.1:8000/';
const post = (p) => ({method:'POST',path:p});
test('model query uses GET without body',()=>{
  const r=build({method:'GET',path:'/v1/models'},undefined,0,'/v1',page);
  assert.equal(r.url,page+'v1/models'); assert.equal(r.options.method,'GET'); assert.equal(r.options.body,undefined);
});
test('slot route and model body are preserved',()=>{
  const r=build(post('/slots/{slot_id}/pause'),{model:'model'},2,'/v1',page,'key');
  assert.equal(r.url,page+'slots/2/pause'); assert.equal(JSON.parse(r.options.body).model,'model'); assert.equal(r.options.headers.Authorization,'Bearer key');
});
test('custom API prefix maps management routes',()=>assert.equal(build(post('/slots/{slot_id}/resume'),{model:'m'},0,'https://example.test/api/v1',page).url,'https://example.test/api/slots/0/resume'));
test('LoRA GET-body uses fixed local adapter',()=>{
  const r=build({method:'GET',path:'/lora-adapters'},{model:'m',id_slot:3},3,'/v1',page);
  assert.equal(r.options.method,'POST'); assert.equal(r.upstreamMethod,'GET'); assert.equal(r.url,page+'api/toolkit/lora-query'); assert.equal(JSON.parse(r.options.body).id_slot,3);
});
test('remote LoRA GET-body cannot silently target local board',()=>assert.throws(()=>build({method:'GET',path:'/lora-adapters'},{model:'m'},0,'http://other.test/v1',page),/适配/));
test('LoRA mutation stays POST to actual endpoint',()=>assert.equal(build(post('/lora-adapters'),{model:'m',lora:[]},0,'/v1',page).url,page+'lora-adapters'));
test('invalid and fractional slot rejected',()=>{for(const slot of [-1,0.5,NaN]) assert.throws(()=>build(post('/slots/{slot_id}/pause'),{model:'m'},slot,'/v1',page),/Slot/);});
test('no arbitrary routes or unsupported methods',()=>{assert.throws(()=>build(post('/admin/delete'),{},0,'/v1',page),/HTTP/);assert.throws(()=>build({method:'SDK',path:'/health'},undefined,0,'/v1',page),/HTTP/);});
test('empty model allowed (single-model server) but cache path required',()=>{build(post('/v1/chat/completions'),{model:'',messages:[{role:'user',content:'hi'}]},0,'/v1',page);build(post('/slots/{slot_id}/pause'),{},0,'/v1',page);assert.throws(()=>build(post('/v1/chat/completions'),{model:1},0,'/v1',page),/model/);assert.throws(()=>build(post('/slots/{slot_id}/kvcache/load'),{model:'m'},0,'/v1',page),/路径/);});
test('cache load impact identifies exact model slot and file',()=>{const s=impact(post('/slots/{slot_id}/kvcache/load'),{model:'test',path:'/tmp/a.kv'},4);assert.match(s,/test/);assert.match(s,/Slot 4/);assert.match(s,/\/tmp\/a.kv/);});
test('reset and LoRA mutation require acknowledgement; read does not',()=>{assert.ok(impact(post('/v1/chat/completions'),{model:'m',cache_prompt:false,id_slot:2},0));assert.ok(impact(post('/lora-adapters'),{model:'m'},0));assert.equal(impact({method:'GET',path:'/lora-adapters'},{model:'m'},0),'');});
test('interrupt can carry save_kvcache_path',()=>{const r=build(post('/slots/{slot_id}/interrupt'),{model:'',save_kvcache_path:'/data/kvcache/a.kv'},1,'/v1',page);assert.equal(r.url,page+'slots/1/interrupt');assert.equal(JSON.parse(r.options.body).save_kvcache_path,'/data/kvcache/a.kv');});
test('normal angle brackets in user input remain valid',()=>{build(post('/v1/chat/completions'),{model:'m',messages:[{role:'user',content:'解释 <div> 和 <think>'}]},0,'/v1',page);});
function response(text,{status=200,sse=false}={}) {
  const bytes = new TextEncoder().encode(text); let n=0;
  return {ok:status<400,status,statusText:'test',headers:{get:()=>sse?'text/event-stream':'application/json'},text:async()=>text,
    body:{getReader:()=>({read:async()=>n<bytes.length?{value:bytes.slice(n,++n),done:false}:{done:true},cancel:async()=>{},releaseLock(){}})}};
}
(async()=>{
  let events=[];
  await read(response('{"data":[{"id":"model"}]}'),e=>events.push(e));
  test('JSON result rendered',()=>assert.equal(events[0].data.data[0].id,'model'));
  await assert.rejects(read(response('{"error":{"message":"invalid slot"}}',{status:400}),()=>{}),/invalid slot/);checks++;
  await assert.rejects(read(response('{"error":{"message":"failed"}}'),()=>{}),/failed/);checks++;
  const event=d=>'data: '+JSON.stringify(d)+'\r\n\r\n'; events=[];
  await read(response(event({choices:[{delta:{reasoning_content:'思考🙂'}}]})+event({choices:[{delta:{content:'答案'}}]})+'data: [DONE]',{sse:true}),e=>events.push(e));
  test('UTF-8 SSE split at every byte and EOF DONE',()=>{assert.equal(events[0].data.choices[0].delta.reasoning_content,'思考🙂');assert.equal(events[1].data.choices[0].delta.content,'答案');});
  await assert.rejects(read(response(event({choices:[{delta:{content:'partial'}}]}),{sse:true}),()=>{}),/中断/);checks++;
  await assert.rejects(read(response('data: invalid\n\n',{sse:true}),()=>{}),/无效/);checks++;
  await read(response(event({choices:[{finish_reason:'stop',delta:{}}]}),{sse:true}),()=>{});checks++;
  console.log(`${checks} Toolkit client checks passed`);
})().catch(error=>{console.error(error);process.exitCode=1;});
