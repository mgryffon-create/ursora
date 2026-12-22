const {test}=require('node:test');
const assert=require('node:assert/strict');
let engine;
try { engine=require('../supabase/functions/analyze-intraday/engine.ts'); } catch (err) {
 if (!['ERR_UNKNOWN_FILE_EXTENSION','ERR_REQUIRE_ESM','ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'].includes(err.code) && !(err instanceof SyntaxError)) throw err;
 const ts=require('typescript'),fs=require('node:fs'),out={};
 const compiled=ts.transpileModule(fs.readFileSync('supabase/functions/analyze-intraday/engine.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 new Function('exports',compiled)(out);engine=out;
}
const {aggregate,analyzeIntraday,eastern}=engine;
const t=(h,m,day='2026-12-22')=>Date.parse(day+'T'+String(h+5).padStart(2,'0')+':'+String(m).padStart(2,'0')+':00Z');
const bar=(at,o,h,l,c,v=100)=>({t:at,o,h,l,c,v});
function pre(){
 const result=[];
 for(let i=0;i<66;i++){
  const p=i<20?100+i/20:i<40?101-(i-20)/40:100.5-(i-40)/50;
  result.push(bar(t(4,0)+i*300000,p,p+.08,p-.08,p-.02));
 }
 // Fixed, observed extrema.
 result[20].h=102;result[0].l=99;
 return result;
}
const now=(h,m)=>t(h,m)+1000;
test('hourly groups are session anchored and do not cross the open',()=>{
 const raw=Array.from({length:30},(_,i)=>bar(t(8,0)+i*300000,100,101,99,100));
 const hours=aggregate(raw,60,t(10,30));
 assert.deepEqual(hours.map(b=>[b.slot,b.phase,b.v]),[[480,'premarket',1200],[570,'regular',1200]]);
});
test('incomplete and sparse groups are not fabricated',()=>{
 const raw=[0,5,15,20,25].map(m=>bar(t(9,30)+m*60000,100,101,99,100));
 const result=aggregate(raw,15,t(10,0));
 assert.equal(result.length,1);assert.equal(result[0].slot,585);
});
test('premarket two-stage thesis is anticipated versus confirmed only on separate follow-through',()=>{
 const p=pre();
 const preReport=analyzeIntraday('AAPL',p,now(9,25));
 assert.equal(preReport.scenarios[0].status,'anticipated');
 const a=bar(t(9,30),99.4,99.5,98.7,99.2);
 const b=bar(t(9,35),99.2,100.2,99.1,100);
 const c=bar(t(9,40),100,100.1,99.8,100);
 const r=analyzeIntraday('AAPL',[...p,a,b,c],now(9,40));
 assert.equal(r.scenarios[0].status,'confirmed');
 assert.equal(r.scenarios[0].target,102);
 assert.equal(r.scenarios[0].invalidation,98.7);
});
test('same-bar reclaim is developing; provider tail is never considered closed',()=>{
 const p=pre(); const a=bar(t(9,30),99.4,99.5,98.7,99.2);
 const b=bar(t(9,35),99.2,100.2,99.1,100);
 const r=analyzeIntraday('AAPL',[...p,a,b],now(9,35));
 assert.equal(r.scenarios[0].status,'developing');
});
test('two closes outside premarket range invalidate',()=>{
 const p=pre();const a=bar(t(9,30),99.4,99.5,98.7,98.9);
 const b=bar(t(9,35),98.9,99,98.3,98.5);
 const c=bar(t(9,40),98.5,98.7,98.2,98.4);
 assert.equal(analyzeIntraday('AAPL',[...p,a,b,c],now(9,40)).scenarios[0].status,'invalidated');
});
test('target touched before confirmation is not a forward target',()=>{
 const p=pre();const a=bar(t(9,30),99.4,102.2,98.7,99.2);
 const b=bar(t(9,35),99.2,100.2,99.1,100);
 const c=bar(t(9,40),100,100.1,99.8,100);
 assert.equal(analyzeIntraday('AAPL',[...p,a,b,c],now(9,40)).scenarios[0].status,'expired');
});
test('stale or prior-day snapshots never generate current scenarios',()=>{
 const r=analyzeIntraday('AAPL',pre(),now(11,0));
 assert.equal(r.scenarios.length,0);assert.ok(r.scenario_unavailable_reason);
 const empty=analyzeIntraday('AAPL',[],now(9,0));
 assert.equal(empty.frames.length,3);assert.equal(empty.frames[0].direction,'unavailable');
});
test('DST and session alignment use ET',()=>{
 assert.deepEqual(eastern(Date.parse('2026-07-06T13:30:00Z')),{day:'2026-07-06',minute:570});
});
test('bearish mirror confirms opening rally then reversal',()=>{
 const p=pre(),a=bar(t(9,30),99.4,99.5,98.7,99.2),b=bar(t(9,35),99.2,100.2,99.1,100),c=bar(t(9,40),100,100.1,99.8,100);
 const mirrored=[...p,a,b,c].map(x=>({...x,o:200-x.o,c:200-x.c,h:200-x.l,l:200-x.h}));
 const s=analyzeIntraday('AAPL',mirrored,now(9,40)).scenarios[1];
 assert.equal(s.status,'confirmed');assert.equal(s.target,98);
});
test('post-confirmation target and invalidation are distinct',()=>{
 const p=pre(),a=bar(t(9,30),99.4,99.5,98.7,99.2),b=bar(t(9,35),99.2,100.2,99.1,100);
 const next=bar(t(9,40),100,102.1,99.8,101.5),tail=bar(t(9,45),101.5,101.8,101,101.3);
 assert.equal(analyzeIntraday('AAPL',[...p,a,b,next,tail],now(9,45)).scenarios[0].status,'target reached');
 const fail=bar(t(9,40),100,100.1,98.3,98.5);
 assert.equal(analyzeIntraday('AAPL',[...p,a,b,fail,tail],now(9,45)).scenarios[0].status,'invalidated');
});
test('15/30/60 frames are calculated separately and never use future bars',()=>{
 const p=pre();const future=bar(t(10,30),900,1000,800,900);
 const base=analyzeIntraday('AAPL',p,now(9,25));
 const result=analyzeIntraday('AAPL',[...p,future],now(9,25));
 assert.deepEqual(result,base); assert.deepEqual(result.frames.map(f=>f.frame),[15,30,60]);
 assert.ok(result.frames[0].completed_candles>result.frames[1].completed_candles);
 assert.ok(result.frames[1].completed_candles>result.frames[2].completed_candles);
});

async function endpoint({authorization='Bearer fixture-jwt',allowed=true,status=200,provider={status:'OK',results:[]},symbol='AAPL'}={}){
 const ts=require('typescript'),fs=require('node:fs'),vm=require('node:vm');
 let handler;const requests=[];
 const db={auth:{getUser:async()=>({data:{user:{id:'fixture'}},error:null})}};
 const context={exports:{},require:name=>name.startsWith('npm:')?{createClient:()=>db}:engine,
  Deno:{env:{get:key=>key==='SUPABASE_URL'?'https://fixture.supabase.test':'fixture-secret'},serve:fn=>{handler=fn}},
  Request,Response,URL,URLSearchParams,AbortSignal,console,
  fetch:async(url,options)=>{requests.push({url:String(url),options});return String(url).includes('account_api_allowed')?new Response(JSON.stringify(allowed)):new Response(JSON.stringify(provider),{status});}};
 const compiled=ts.transpileModule(fs.readFileSync('supabase/functions/analyze-intraday/index.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 vm.runInNewContext(compiled,context);
 const headers={'Content-Type':'application/json'};if(authorization)headers.Authorization=authorization;
 const response=await handler(new Request('https://fixture.test',{method:'POST',headers,body:JSON.stringify({symbol})}));
 return {status:response.status,body:await response.json(),requests};
}
test('endpoint denies unauthenticated requests and blocks unapproved accounts before provider access',async()=>{
 const missing=await endpoint({authorization:null});
 assert.equal(missing.status,401);assert.equal(missing.requests.length,0);
 const denied=await endpoint({allowed:false});
 assert.equal(denied.status,403);assert.equal(denied.requests.length,1);
 assert.equal(denied.requests[0].options.headers.Authorization,'Bearer fixture-jwt');
});
test('endpoint returns a bounded extended-hours aggregate analysis or a clear provider denial',async()=>{
 const ok=await endpoint();assert.equal(ok.status,200);assert.equal(ok.body.frames.length,3);
 assert.match(ok.requests[1].url,/api.massive.com\/v2\/aggs\/ticker\/AAPL\/range\/5\/minute/);
 assert.equal(new URL(ok.requests[1].url).searchParams.get('adjusted'),'false');
 const denied=await endpoint({status:403,provider:{message:'secret detail'}});
 assert.equal(denied.status,502);assert.doesNotMatch(denied.body.error,/secret detail/);
 const invalid=await endpoint({symbol:'../secret'});
 assert.equal(invalid.status,400);assert.equal(invalid.requests.length,1);
});
