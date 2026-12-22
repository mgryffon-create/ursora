export type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };
export type Frame = 15 | 30 | 60;
type Phase = 'premarket' | 'regular';
type Direction = 'bullish' | 'bearish' | 'mixed' | 'unavailable';
type Candle = Bar & { end: number; day: string; phase: Phase; slot: number };
const FIVE = 300_000;
const formatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
export function eastern(t: number) {
  const p = formatter.formatToParts(new Date(t));
  const get = (key: string) => p.find(part => part.type === key)?.value ?? '';
  return { day: get('year') + '-' + get('month') + '-' + get('day'), minute: +get('hour') * 60 + +get('minute') };
}
const mean = (v: number[]) => v.reduce((a,b) => a+b,0) / v.length;
const round = (v: number) => Math.round(v * 10000) / 10000;
const valid = (b: Bar) => [b.t,b.o,b.h,b.l,b.c,b.v].every(Number.isFinite) &&
  b.t > 0 && b.t % FIVE === 0 && b.l > 0 && b.h >= Math.max(b.o,b.c,b.l) && b.l <= Math.min(b.o,b.c) && b.v >= 0;
const iso = (t: number) => new Date(t).toISOString();
function clean(raw: Bar[]) {
  return [...new Map(raw.filter(valid).map(b => [b.t,b])).values()].sort((a,b) => a.t-b.t);
}

// Only aggregate complete 5m buckets, anchored to the actual ET session boundary.
// No synthetic price/volume, partial session bins, or cross-session candles.
export function aggregate(raw: Bar[], frame: Frame, watermark: number): Candle[] {
  const groups = new Map<string, { start: number; day: string; phase: Phase; slot: number; bars: Bar[] }>();
  for (const b of clean(raw)) {
    if (b.t + FIVE > watermark) continue;
    const {day, minute} = eastern(b.t);
    if (minute < 240 || minute >= 960) continue;
    const phase: Phase = minute < 570 ? 'premarket' : 'regular';
    const anchor = phase === 'premarket' ? 240 : 570;
    const boundary = phase === 'premarket' ? 570 : 960;
    const slot = anchor + Math.floor((minute-anchor)/frame)*frame;
    if (slot+frame > boundary) continue;
    const start = b.t - (minute-slot)*60_000;
    const key = day + '/' + phase + '/' + slot;
    if (!groups.has(key)) groups.set(key,{start,day,phase,slot,bars:[]});
    groups.get(key)!.bars.push(b);
  }
  return [...groups.values()].filter(g =>
    g.start + frame*60_000 <= watermark &&
    g.bars.length === frame/5 && g.bars.every((b,i)=>b.t===g.start+i*FIVE)
  ).map(g => ({
    t:g.start,end:g.start+frame*60_000,day:g.day,phase:g.phase,slot:g.slot,
    o:g.bars[0].o,h:Math.max(...g.bars.map(b=>b.h)),l:Math.min(...g.bars.map(b=>b.l)),
    c:g.bars[g.bars.length-1].c,v:g.bars.reduce((s,b)=>s+b.v,0),
  })).sort((a,b)=>a.t-b.t);
}
function readFrame(raw: Bar[], frame: Frame, watermark: number) {
  const candles = aggregate(raw,frame,watermark);
  const last = candles[candles.length-1];
  const recent = candles.slice(-6);
  const base = {frame, as_of:last ? iso(last.end):null, phase:last?.phase??null, completed_candles:candles.length};
  if (!last || recent.length < 6) return {...base,direction:'unavailable' as Direction,
    structure:'Insufficient complete candles',momentum_pct:null,relative_volume:null,bollinger:null,
    support:null,resistance:null,summary:'At least six complete candles are required.'};
  const a=recent.slice(0,3), b=recent.slice(3);
  const h1=Math.max(...a.map(c=>c.h)), h2=Math.max(...b.map(c=>c.h));
  const l1=Math.min(...a.map(c=>c.l)), l2=Math.min(...b.map(c=>c.l));
  const momentum=(last.c/recent[2].c-1)*100;
  const direction:Direction=h2>h1 && l2>l1 && momentum>0?'bullish':h2<h1 && l2<l1 && momentum<0?'bearish':'mixed';
  const sameSlot=candles.filter(c=>c.day<last.day&&c.phase===last.phase&&c.slot===last.slot).slice(-5);
  const baseline=sameSlot.length>=3?mean(sameSlot.map(c=>c.v)):0;
  const closes=candles.slice(-20).map(c=>c.c);
  const mid=closes.length===20?mean(closes):null;
  const deviation=mid===null?null:Math.sqrt(mean(closes.map(c=>(c-mid)**2)));
  const bollinger=mid===null||deviation===null?null:{mid:round(mid),upper:round(mid+2*deviation),lower:round(mid-2*deviation)};
  const structure=h2>h1&&l2>l1?'Higher highs and lows':h2<h1&&l2<l1?'Lower highs and lows':'Mixed / overlapping structure';
  const volume=baseline>0?round(last.v/baseline):null;
  return {...base,direction,structure,momentum_pct:round(momentum),relative_volume:volume,bollinger,
    support:round(Math.min(...recent.map(c=>c.l))),resistance:round(Math.max(...recent.map(c=>c.h))),
    summary:structure+'. Three-candle price change '+(momentum>=0?'+':'')+momentum.toFixed(2)+'%. '+(volume===null?'Same-slot volume baseline unavailable.':volume.toFixed(2)+'× prior same-session-slot volume.')};
}
type Stage = 'unavailable' | 'watching' | 'anticipated' | 'developing' | 'confirmed' | 'invalidated' | 'target reached' | 'expired';
type Scenario = { direction:'bullish'|'bearish'; name:string; status:Stage; evidence:string; trigger:number|null; target:number|null; invalidation:number|null; steps:string[] };
function scenario(pre:Bar[], regular:Bar[], direction:'bullish'|'bearish', minute:number): Scenario {
  const bull=direction==='bullish';
  const name=bull?'Opening sell-off → bullish reversal':'Opening rally → bearish reversal';
  const high=Math.max(...pre.map(b=>b.h)),low=Math.min(...pre.map(b=>b.l));
  const trigger=bull?low:high, target=bull?high:low;
  const steps=[bull?'Opening move below observed premarket low':'Opening move above observed premarket high',
    'Completed 5m close back inside the premarket range','Subsequent higher low / bullish close or lower high / bearish close',
    'Opposite premarket boundary'];
  const out:Scenario={direction,name,status:'watching',evidence:'No qualifying opening sweep has been observed.',trigger,target,invalidation:null,steps};
  // Premarket setup is a hypothesis, not a future price call.
  const pos=(pre[pre.length-1].c-low)/(high-low);
  const early=pre.slice(0,Math.ceil(pre.length/2));
  const later=pre.slice(Math.ceil(pre.length/2));
  const priorMove=bull?Math.max(...early.map(b=>b.h))>early[0].o:Math.min(...early.map(b=>b.l))<early[0].o;
  const pressure=later.length>=3 && (bull?later[later.length-1].c<later[0].c:later[later.length-1].c>later[0].c);
  if (!regular.length && minute<570 && priorMove && pressure && (bull?pos<0.45:pos>0.55)) {
    out.status='anticipated';out.evidence='Premarket rejection and directional pressure support watching for the opening sequence; no reversal is confirmed.';
    return out;
  }
  // Only the opening hour can establish this scenario. Later candles can resolve it.
  const sweep=regular.findIndex(b=>eastern(b.t).minute<630 && (bull?b.l<trigger:b.h>trigger));
  if(sweep<0) {
    if(minute>=630){out.status='expired';out.evidence='Opening hour elapsed without the required sweep.';}
    return out;
  }
  out.status='developing';
  out.evidence='Observed a breach of the premarket boundary; waiting for rejection and follow-through.';
  let extreme=bull?regular[sweep].l:regular[sweep].h;
  let reclaim=-1;
  let confirmed=-1;
  let outside=0;
  for(let i=sweep;i<regular.length;i++){
    const b=regular[i];
    if(confirmed>=0){
      if(bull?b.c<extreme:b.c>extreme){out.status='invalidated';out.evidence='A completed close broke the confirmed sweep extreme.';break;}
      if(bull?b.h>=target:b.l<=target){out.status='target reached';out.evidence='Observed the opposite premarket boundary after confirmation.';break;}
      continue;
    }
    const changed=bull?b.l<extreme:b.h>extreme;
    if(changed){extreme=bull?b.l:b.h;reclaim=-1;}
    const inside=bull?b.c>trigger:b.c<trigger;
    outside=inside?0:outside+1;
    if(outside>=2){out.status='invalidated';out.evidence='Two consecutive completed closes accepted prices beyond the premarket boundary before reclaim.';break;}
    if(reclaim<0 && inside){reclaim=i;out.evidence='Boundary reclaimed; awaiting a separate follow-through candle.';continue;}
    if(reclaim>=0 && i>reclaim && inside &&
      (bull?b.l>extreme&&b.c>regular[reclaim].c&&b.c>b.o:b.h<extreme&&b.c<regular[reclaim].c&&b.c<b.o)){
      if(regular.slice(sweep,i+1).some(x=>bull?x.h>=target:x.l<=target)){out.status='expired';out.evidence='Target was already touched by confirmation; no forward target remains.';break;}
      confirmed=i;out.status='confirmed';out.evidence='Reclaim followed by a separate directional candle holding the sweep extreme. Target remains hypothetical.';
    }
  }
  out.invalidation=round(extreme);
  // The two phase movements are evaluated independently of trade eligibility.
  return out;
}
export function analyzeIntraday(symbol:string, raw:Bar[], now=Date.now()) {
  const ordered=clean(raw).filter(b=>b.t<=now);
  // With unknown provider latency, the next observed bar opening is a conservative
  // watermark; omit the provider tail instead of calling a potentially live bar closed.
  const watermark=Math.min(now,ordered[ordered.length-1]?.t??now);
  const usable=ordered.filter(b=>b.t+FIVE<=watermark);
  const current=eastern(now);
  const dataClock=eastern(watermark);
  const sessionBars=usable.filter(b=>eastern(b.t).day===current.day);
  const pre=sessionBars.filter(b=>{const m=eastern(b.t).minute;return m>=240&&m<570});
  const regular=sessionBars.filter(b=>{const m=eastern(b.t).minute;return m>=570&&m<960});
  const high=pre.length?Math.max(...pre.map(b=>b.h)):null;
  const low=pre.length?Math.min(...pre.map(b=>b.l)):null;
  const age=ordered.length?(now-watermark)/60_000:null;
  const expectedPreSlots=Math.max(0,Math.min(66,Math.floor((dataClock.minute-240)/5)));
  const coverage=expectedPreSlots?Math.min(1,pre.length/expectedPreSlots):0;
  const elapsedRegularSlots=Math.max(0,Math.min(78,Math.floor((dataClock.minute-570)/5)));
  const regularComplete=elapsedRegularSlots===regular.length;
  const eligible=dataClock.day===current.day&&age!==null&&age<=30&&pre.length>=12&&high!==null&&low!==null&&high>low&&coverage>=0.85&&regularComplete;
  const scenarios=eligible?(['bullish','bearish'] as const).map(d=>scenario(pre,regular,d,dataClock.minute)):[];
  return {
    symbol,source:'Massive unadjusted 5m eligible-trade aggregates',retrieved_at:iso(now),
    data_through:ordered.length?iso(watermark):null,age_minutes:age===null?null:round(age),
    session_date:current.day, premarket:{high,low,bars:pre.length,coverage:round(coverage),complete:eligible&&dataClock.minute>=570},
    frames:([15,30,60] as const).map(f=>readFrame(ordered,f,watermark)),
    scenarios, scenario_unavailable_reason:eligible?null:'Current-session evidence is missing, stale or incomplete (premarket coverage ≥85%, contiguous regular bars, and data age ≤30m required).',
    note:'Scenario rules are uncalibrated hypotheses, not odds or trade recommendations. Premarket levels reflect observed eligible trades only. 15/30/60m candles use complete 5m buckets; data may be delayed.',
  };
}
export type IntradayReport = ReturnType<typeof analyzeIntraday>;
