import React, { useEffect, useState } from 'react';
import { callEdge, EDGE_FUNCTIONS } from '@/lib/api';
import { Button } from '@/components/ui/button';
import type { IntradayReport } from '../../supabase/functions/analyze-intraday/engine';

const price=(v:number|null)=>v===null?'—':'$'+v.toFixed(2);
const time=(v:string|null)=>v?new Date(v).toLocaleString('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'}):'Unavailable';
const tone=(d:string)=>d==='bullish'?'text-emerald-300':d==='bearish'?'text-red-300':'text-amber-300';
const stageTone=(s:string)=>s==='confirmed'||s==='target reached'?'text-emerald-300':s==='invalidated'||s==='expired'?'text-zinc-400':'text-amber-300';

export default function IntradayAnalysis({symbol}:{symbol:string}){
  const [report,setReport]=useState<IntradayReport|null>(null);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState<string|null>(null);
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    let active=true;
    setLoading(true);setError(null);setReport(null);
    callEdge<IntradayReport>(EDGE_FUNCTIONS.intradayAnalysis,{symbol}).then(
      result=>{if(active)setReport(result);},
      err=>{if(active)setError(err instanceof Error?err.message:'Intraday analysis unavailable.');}
    ).finally(()=>{if(active)setLoading(false);});
    return()=>{active=false};
  },[symbol,refresh]);
  return <section className="space-y-3 rounded-md border border-zinc-800 bg-[#14171c] p-3 sm:p-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 className="text-sm font-semibold text-zinc-100">Intraday analysis · {symbol}</h2>
        <p className="mt-1 text-xs text-zinc-400">Current market snapshot, separate from the saved swing thesis. No trade order is generated.</p>
      </div>
      <Button size="sm" variant="outline" disabled={loading} onClick={()=>setRefresh(n=>n+1)}>{loading?'Analyzing…':'Refresh analysis'}</Button>
    </div>
    {loading&&<p role="status" className="text-xs text-zinc-400">Loading extended-hours market data…</p>}
    {error&&<p role="alert" className="rounded border border-red-500/40 bg-red-500/10 p-2 text-xs text-red-200">{error}</p>}
    {report&&report.symbol===symbol&&<>
      <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10px] text-zinc-400">
        <span>Data through {time(report.data_through)}</span>
        <span>Retrieved {time(report.retrieved_at)}</span>
        <span>Age at retrieval {report.age_minutes===null?'unknown':Math.round(report.age_minutes)+' min'}</span>
        <span>May be delayed</span>
      </div>
      <div className="grid gap-2 lg:grid-cols-3">
        {report.frames.map(f=><article key={f.frame} className="rounded border border-zinc-800 bg-black/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-mono text-sm text-zinc-100">{f.frame===60?'1h':f.frame+'m'}</h3>
            <span className={'font-mono text-xs uppercase '+tone(f.direction)}>{f.direction}</span>
          </div>
          <p className="mt-1 text-[10px] text-zinc-500">{time(f.as_of)} · {f.phase??'no session'}</p>
          <p className="mt-2 text-xs text-zinc-300">{f.summary}</p>
          <dl className="mt-3 grid grid-cols-2 gap-y-2 text-xs">
            <dt className="text-zinc-500">Support</dt><dd className="text-right font-mono">{price(f.support)}</dd>
            <dt className="text-zinc-500">Resistance</dt><dd className="text-right font-mono">{price(f.resistance)}</dd>
            <dt className="text-zinc-500">Bollinger upper</dt><dd className="text-right font-mono">{price(f.bollinger?.upper??null)}</dd>
            <dt className="text-zinc-500">Bollinger mid</dt><dd className="text-right font-mono">{price(f.bollinger?.mid??null)}</dd>
            <dt className="text-zinc-500">Bollinger lower</dt><dd className="text-right font-mono">{price(f.bollinger?.lower??null)}</dd>
          </dl>
        </article>)}
      </div>
      <div className="rounded border border-zinc-800 bg-black/20 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-zinc-200">Premarket range · {report.session_date} ET</h3>
          <span className="text-[10px] text-zinc-400">{report.premarket.complete?'Session ended':'Provisional'} · {Math.round(report.premarket.coverage*100)}% observed 5m slots</span>
        </div>
        <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 font-mono text-sm">
          <span className="text-zinc-400">Low <span className="text-zinc-100">{price(report.premarket.low)}</span></span>
          <span className="text-zinc-400">High <span className="text-zinc-100">{price(report.premarket.high)}</span></span>
        </div>
      </div>
      <h3 className="text-sm font-semibold text-zinc-100">Conditional opening scenarios</h3>
      {report.scenario_unavailable_reason&&<p className="rounded border border-amber-500/30 p-3 text-xs text-amber-200">{report.scenario_unavailable_reason}</p>}
      <div className="grid gap-2 lg:grid-cols-2">
        {report.scenarios.map(s=><article key={s.direction} className="rounded border border-zinc-800 bg-black/20 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-xs font-semibold text-zinc-200">{s.name}</h4>
            <span className={'font-mono text-[10px] uppercase '+stageTone(s.status)}>{s.status}</span>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-zinc-300">{s.evidence}</p>
          <ol className="my-3 list-decimal space-y-1 pl-4 text-xs text-zinc-400">{s.steps.map(step=><li key={step}>{step}</li>)}</ol>
          <dl className="grid grid-cols-2 gap-y-1 text-xs">
            <dt className="text-zinc-500">Sweep boundary</dt><dd className="text-right font-mono">{price(s.trigger)}</dd>
            <dt className="text-zinc-500">Hypothetical target</dt><dd className="text-right font-mono">{price(s.target)}</dd>
            <dt className="text-zinc-500">Observed sweep extreme</dt><dd className="text-right font-mono">{price(s.invalidation)}</dd>
          </dl>
        </article>)}
      </div>
      <p className="text-[11px] leading-relaxed text-zinc-500">{report.note}</p>
    </>}
  </section>;
}
