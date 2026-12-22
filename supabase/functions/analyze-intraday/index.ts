import { createClient } from 'npm:@supabase/supabase-js@2';
import { analyzeIntraday, type Bar } from './engine.ts';

const cors = {'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'authorization, x-client-info, apikey, content-type','Access-Control-Allow-Methods':'POST, OPTIONS'};
const json = (body: unknown,status=200) => new Response(JSON.stringify(body),{status,headers:{...cors,'Content-Type':'application/json','Cache-Control':'no-store'}});
const cache = new Map<string,{at:number;report:ReturnType<typeof analyzeIntraday>}>();
Deno.serve(async(req)=>{
  if(req.method==='OPTIONS')return new Response('ok',{headers:cors});
  if(req.method!=='POST')return json({error:'POST required'},405);
  try{
    const auth=req.headers.get('Authorization');
    if(!auth?.startsWith('Bearer '))return json({error:'Authentication required.'},401);
    const url=Deno.env.get('SUPABASE_URL'),secret=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if(!url||!secret)return json({error:'Analysis service is not configured.'},503);
    const db=createClient(url,secret,{auth:{persistSession:false}});
    const {data:{user},error}=await db.auth.getUser(auth.slice(7).trim());
    if(error||!user)return json({error:'Invalid or expired session.'},401);
    // Match URSORA's existing MFA/agreement gate using the caller's JWT.
    const anon=Deno.env.get('SUPABASE_ANON_KEY');
    if(!anon)return json({error:'Account verification is not configured.'},503);
    const allowed=await fetch(url+'/rest/v1/rpc/account_api_allowed',{
      method:'POST',headers:{'Content-Type':'application/json',apikey:anon,Authorization:auth},body:'{}',signal:AbortSignal.timeout(10000),
    });
    if(!allowed.ok||await allowed.json()!==true)return json({error:'Complete account authentication and the current agreement notice before continuing.'},403);

    const body=await req.json().catch(()=>({}));
    const symbol=String(body.symbol??'').trim().toUpperCase();
    if(!/^[A-Z][A-Z0-9.-]{0,9}$/.test(symbol))return json({error:'A valid ticker symbol is required.'},400);
    const key=Deno.env.get('MASSIVE_API_KEY')?.trim();
    if(!key)return json({error:'Massive market data is not configured.'},503);
    const now=Date.now();
    const cached=cache.get(symbol);
    if(cached&&now-cached.at<60_000)return json(cached.report);
    const day=(ms:number)=>new Date(ms).toISOString().slice(0,10);
    const endpoint=new URL('https://api.massive.com/v2/aggs/ticker/'+encodeURIComponent(symbol)+'/range/5/minute/'+day(now-12*86400000)+'/'+day(now+86400000));
    endpoint.search=new URLSearchParams({adjusted:'false',sort:'asc',limit:'50000'}).toString();
    const resp=await fetch(endpoint,{headers:{Authorization:'Bearer '+key,Accept:'application/json'},signal:AbortSignal.timeout(20000)});
    if(!resp.ok)return json({error:'Massive aggregate data unavailable (HTTP '+resp.status+').'},resp.status===429?429:502);
    const payload=await resp.json();
    if(payload.next_url)return json({error:'Provider returned incomplete paginated history; analysis paused.'},502);
    if(!Array.isArray(payload.results)&&payload.status!=='OK'&&payload.status!=='DELAYED')return json({error:'Massive did not return usable aggregate data.'},502);
    const report=analyzeIntraday(symbol,(payload.results??[]) as Bar[],Date.now());
    if(cache.size>=100)cache.delete(cache.keys().next().value!);
    cache.set(symbol,{at:now,report});
    return json(report);
  }catch(error){
    console.error('Intraday analysis request failed',error instanceof Error?error.name:'unknown error');
    return json({error:'Intraday analysis could not be completed. Please retry later.'},502);
  }
});
