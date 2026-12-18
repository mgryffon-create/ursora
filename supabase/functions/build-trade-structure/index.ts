import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

class AuthError extends Error {
  status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
  }
}

function adminClient() {
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) throw new Error('Supabase runtime credentials are missing.');
  return createClient(url, key, { auth: { persistSession: false } });
}

async function requireUser(req: Request) {
  const header = req.headers.get('Authorization');
  if (!header?.startsWith('Bearer ')) throw new AuthError('Authentication required.', 401);
  const token = header.slice(7).trim();
  const db = adminClient();
  const { data: { user }, error } = await db.auth.getUser(token);
  if (error || !user) throw new AuthError('Invalid or expired session.', 401);
  await requireSecureAccount(req);
  return { user, db };
}

type AnyRow = Record<string, any>;

function n(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function fmtPrice(value: unknown, fallback: string): string {
  const parsed = n(value);
  return parsed === null ? fallback : parsed.toFixed(2);
}

function clamp(value: number, lo = 0, hi = 100) {
  return Math.max(lo, Math.min(hi, value));
}

function daysTo(expiration: string): number {
  const end = new Date(expiration + 'T20:00:00Z').getTime();
  return (end - Date.now()) / 86400000;
}

function liquidityScore(row: AnyRow): number {
  const spread = n(row.spread_pct);
  const oi = n(row.open_interest) ?? 0;
  const volume = n(row.volume) ?? 0;
  const spreadPart = spread === null ? 20 : spread <= 5 ? 100 : spread <= 10 ? 75 : spread <= 20 ? 40 : 5;
  const oiPart = oi >= 1000 ? 100 : oi >= 500 ? 85 : oi >= 100 ? 65 : oi >= 20 ? 35 : 10;
  const volumePart = volume >= 500 ? 100 : volume >= 100 ? 80 : volume >= 20 ? 55 : volume >= 5 ? 30 : 10;
  return Math.round(spreadPart * 0.45 + oiPart * 0.35 + volumePart * 0.20);
}

const profiles = [
  { name: 'Conservative', targetDelta: 0.62, targetDte: 35 },
  { name: 'Balanced', targetDelta: 0.50, targetDte: 28 },
  { name: 'Aggressive', targetDelta: 0.35, targetDte: 21 },
] as const;

function scoreContract(row: AnyRow, targetDelta: number, targetDte: number): number {
  const delta = Math.abs(n(row.delta) ?? 0);
  const dte = daysTo(String(row.expiration));
  const liq = liquidityScore(row);
  const deltaScore = clamp(100 - Math.abs(delta - targetDelta) * 260);
  const dteScore = clamp(100 - Math.abs(dte - targetDte) * 3.2);
  return Math.round(deltaScore * 0.45 + liq * 0.40 + dteScore * 0.15);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'POST required' }, 405);

  try {
    const { db } = await requireUser(req);
    const body = await req.json().catch(() => ({}));

    let runId = typeof body.run_id === 'string' ? body.run_id : null;
    if (!runId) {
      const { data: run, error } = await db
        .from('analysis_runs')
        .select('run_id')
        .order('started_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      runId = run?.run_id ?? null;
    }
    if (!runId) return json({ success: true, candidates: 0, risks: 0, note: 'No analysis run is available.' });

    const { data: signals, error: signalError } = await db
      .from('signals')
      .select('*')
      .eq('run_id', runId);
    if (signalError) throw signalError;

    const signalRows = signals ?? [];
    if (!signalRows.length) return json({ success: true, run_id: runId, candidates: 0, risks: 0 });

    const symbols = [...new Set(signalRows.map((s: AnyRow) => String(s.symbol).toUpperCase()))];
    const optionRows: AnyRow[] = [];
    for (const underlying of symbols) {
      const { data: latestBatch, error: latestBatchError } = await db
        .from('option_market_snapshots')
        .select('retrieved_at')
        .eq('underlying_symbol', underlying)
        .eq('is_demo', false)
        .like('source_name', 'Massive Options%')
        .gte('retrieved_at', new Date(Date.now() - 36 * 3600000).toISOString())
        .order('retrieved_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestBatchError) throw latestBatchError;
      if (!latestBatch?.retrieved_at) continue;

      const { data: batchRows, error: batchError } = await db
        .from('option_market_snapshots')
        .select('*')
        .eq('underlying_symbol', underlying)
        .eq('retrieved_at', latestBatch.retrieved_at)
        .eq('is_demo', false)
        .like('source_name', 'Massive Options%')
        .order('expiration', { ascending: true })
        .order('strike', { ascending: true })
        .limit(1000);
      if (batchError) throw batchError;
      optionRows.push(...(batchRows ?? []));
    }
    const candidates: AnyRow[] = [];
    const risks: AnyRow[] = [];

    for (const signal of signalRows as AnyRow[]) {
      const thesisState = String(signal.score_breakdown?.thesis_state ?? '');
      const supported = thesisState === 'Supported' || thesisState === 'Strongly Supported';
      const suggestionEligible = signal.score_breakdown?.suggestion_eligible === true;
      const optionType = String(signal.direction).toLowerCase() === 'bearish' ? 'PUT' : 'CALL';
      const stockPrice = n(signal.stock_price_at_generation);

      const pool = optionRows.filter((row: AnyRow) => {
        if (String(row.underlying_symbol).toUpperCase() !== String(signal.symbol).toUpperCase()) return false;
        if (String(row.option_type).toUpperCase() !== optionType) return false;
        const dte = daysTo(String(row.expiration));
        const bid = n(row.bid);
        const ask = n(row.ask);
        return dte >= 7 && dte <= 60 && bid !== null && ask !== null && ask >= bid && ask > 0;
      });

      if (supported && suggestionEligible && pool.length) {
        for (let rank = 0; rank < profiles.length; rank++) {
          const profile = profiles[rank];
          const chosen = [...pool]
            .map((row: AnyRow) => ({ row, score: scoreContract(row, profile.targetDelta, profile.targetDte) }))
            .sort((a, b) => b.score - a.score)[0];

          if (!chosen) continue;
          const row = chosen.row;
          const bid = n(row.bid);
          const ask = n(row.ask);
          const mid = bid !== null && ask !== null ? (bid + ask) / 2 : n(row.price);
          const strike = n(row.strike);
          if (strike === null) continue;

          const breakEven = mid === null
            ? null
            : optionType === 'CALL'
              ? strike + mid
              : strike - mid;

          const maxLoss = mid === null ? null : mid * 100;
          const targetStock = n(signal.target_price);
          const targetValue = targetStock === null || mid === null
            ? null
            : optionType === 'CALL'
              ? Math.max(0, targetStock - strike)
              : Math.max(0, strike - targetStock);

          const liq = liquidityScore(row);
          const flags: string[] = [];
          const spread = n(row.spread_pct);
          const oi = n(row.open_interest) ?? 0;
          if (spread !== null && spread > 10) flags.push('wide spread');
          if (oi < 100) flags.push('limited open interest');
          if ((n(row.volume) ?? 0) < 20) flags.push('limited daily volume');

          candidates.push({
            signal_id: signal.id,
            profile: profile.name,
            rank: rank + 1,
            symbol: String(row.option_symbol),
            option_type: optionType.toLowerCase(),
            strike,
            expiration: row.expiration,
            bid,
            ask,
            mid,
            volume: Math.round(n(row.volume) ?? 0),
            open_interest: Math.round(n(row.open_interest) ?? 0),
            implied_volatility: n(row.implied_volatility),
            delta: n(row.delta),
            gamma: n(row.gamma),
            theta: n(row.theta),
            vega: n(row.vega),
            spread_pct: spread,
            liquidity_score: liq,
            selection_score: chosen.score,
            break_even: breakEven,
            est_premium: maxLoss,
            max_loss: maxLoss,
            target_value: targetValue,
            prob_thesis_pct: n(signal.confidence_score),
            tradeoff: profile.name === 'Conservative'
              ? 'Higher-delta contract with more intrinsic exposure and typically greater premium at risk.'
              : profile.name === 'Aggressive'
                ? 'Lower-delta contract with lower premium but greater sensitivity to timing and directional accuracy.'
                : 'Balances directional sensitivity, time to expiration, liquidity, and premium exposure.',
            flags,
          });
        }
      }

      const chosenForRisk = candidates.find((c) => c.signal_id === signal.id && c.profile === 'Balanced') ?? null;
      const premiumAtRisk = n(chosenForRisk?.max_loss);
      const theta = n(chosenForRisk?.theta);
      const iv = n(chosenForRisk?.implied_volatility);
      const selectedLiqScore = n(chosenForRisk?.liquidity_score);
      const aggregateLiqScores = pool.map((row: AnyRow) => liquidityScore(row));
      const aggregateLiqScore = aggregateLiqScores.length
        ? Math.round(aggregateLiqScores.reduce((a, b) => a + b, 0) / aggregateLiqScores.length)
        : null;

      const thesisBlockers: string[] = Array.isArray(signal.score_breakdown?.thesis_blockers)
        ? signal.score_breakdown.thesis_blockers.map(String)
        : [];
      const tradeBlockers: string[] = Array.isArray(signal.score_breakdown?.trade_blockers)
        ? signal.score_breakdown.trade_blockers.map(String)
        : [];

      // Future monitoring conditions only. Current blockers are stored separately
      // on the signal and should not be presented as things that "could" happen.
      const whyItCouldFail = [
        signal.direction === 'bullish'
          ? `Price could fall through the tactical invalidation level at ${fmtPrice(signal.invalidation_level, 'the defined support area')} or directional evidence could materially reverse.`
          : signal.direction === 'bearish'
            ? `Price could rise through the tactical invalidation level at ${fmtPrice(signal.invalidation_level, 'the defined resistance area')} or directional evidence could materially reverse.`
            : 'Directional evidence could remain too mixed to establish a durable thesis.',
        chosenForRisk
          ? 'The selected option can lose value through time decay or volatility contraction even if the underlying moves only modestly in the expected direction.'
          : 'If the setup later becomes suggestion-eligible, contract-specific execution quality must still be checked before entry.',
      ];

      risks.push({
        signal_id: signal.id,
        bull_case: signal.direction === 'bullish'
          ? `Bullish continuation: price remains above ${fmtPrice(signal.invalidation_level, 'the tactical invalidation level')} and advances toward the near-term target around ${fmtPrice(signal.target_price, 'the next resistance area')} while directional evidence remains aligned.`
          : `Bullish reversal risk: price reclaims ${fmtPrice(signal.invalidation_level, 'the tactical invalidation level')} and the bearish evidence weakens.`,
        base_case: supported
          ? `Thesis remains ${thesisState.toLowerCase()}: price stays on the valid side of ${fmtPrice(signal.invalidation_level, 'the tactical invalidation level')} and meaningful directional evidence does not materially diverge.`
          : 'Directional evidence is not sufficiently established for a supported thesis; continue monitoring rather than assuming a trade premise.',
        bear_case: signal.direction === 'bearish'
          ? `Bearish continuation: price remains below ${fmtPrice(signal.invalidation_level, 'the tactical invalidation level')} and declines toward the near-term target around ${fmtPrice(signal.target_price, 'the next support area')} while directional evidence remains aligned.`
          : `Bearish failure case: price breaks below ${fmtPrice(signal.invalidation_level, 'the tactical invalidation level')} or the bullish directional evidence materially deteriorates.`,
        premium_at_risk: premiumAtRisk,
        break_even: n(chosenForRisk?.break_even),
        theta_per_day: theta === null ? null : theta * 100,
        iv_risk: iv === null
          ? 'Implied-volatility risk is not available.'
          : iv >= 0.60
            ? 'Elevated implied volatility increases premium and volatility-contraction risk.'
            : 'Implied volatility is not currently flagged as elevated by the TradeCycle threshold.',
        liquidity_risk: selectedLiqScore !== null
          ? (selectedLiqScore >= 70
              ? 'Selected contract liquidity is acceptable under current rules.'
              : 'Selected contract liquidity is below the preferred threshold; fills and exits may be less efficient.')
          : aggregateLiqScore !== null
            ? `No contract is currently selected. The available ${optionType.toLowerCase()} chain has an aggregate liquidity score of ${aggregateLiqScore}/100; contract-specific liquidity must be rechecked if the setup becomes suggestion-eligible.`
            : 'No eligible contract set is available, so contract-specific liquidity cannot be evaluated.',
        catalyst_risk: [...thesisBlockers, ...tradeBlockers].some((x) => x.toLowerCase().includes('earnings'))
          ? 'A scheduled earnings event falls inside the expected holding period.'
          : signal.catalyst_summary
            ? `Monitor the identified market event: ${signal.catalyst_summary}`
            : 'No specific near-term event risk is currently stored.',
        expected_move_pct: n(signal.expected_move_pct),
        time_remaining: chosenForRisk?.expiration
          ? `${Math.max(0, Math.round(daysTo(String(chosenForRisk.expiration))))} days to expiration`
          : signal.holding_period ?? null,
        invalidation_level: n(signal.invalidation_level),
        why_it_could_fail: whyItCouldFail,
      });
    }

    const signalIds = signalRows.map((s: AnyRow) => s.id);
    if (signalIds.length) {
      const { error: deleteCandidatesError } = await db.from('contract_candidates').delete().in('signal_id', signalIds);
      if (deleteCandidatesError) throw deleteCandidatesError;
      const { error: deleteRiskError } = await db.from('risk_assessments').delete().in('signal_id', signalIds);
      if (deleteRiskError) throw deleteRiskError;
    }

    if (candidates.length) {
      const { error } = await db.from('contract_candidates').insert(candidates);
      if (error) throw error;
    }

    if (risks.length) {
      const { error } = await db.from('risk_assessments').insert(risks);
      if (error) throw error;
    }

    return json({
      success: true,
      run_id: runId,
      candidates: candidates.length,
      risks: risks.length,
      supported_signals: signalRows.filter((s: AnyRow) => ['Supported', 'Strongly Supported'].includes(String(s.score_breakdown?.thesis_state ?? ''))).length,
    });
  } catch (error) {
    if (error instanceof AuthError) return json({ error: error.message }, error.status);
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
// Verify the caller's MFA and agreement state with their own JWT, not service-role privileges.
async function requireSecureAccount(req: Request) {
 const response = await fetch(Deno.env.get('SUPABASE_URL') + '/rest/v1/rpc/account_api_allowed', {
  method: 'POST', headers: {'Content-Type':'application/json', apikey:Deno.env.get('SUPABASE_ANON_KEY')!, Authorization:req.headers.get('Authorization') || ''}, body:'{}'
 });
 if (!response.ok || await response.json() !== true) throw new Error('Complete account authentication and the current agreement notice before continuing.');
}

