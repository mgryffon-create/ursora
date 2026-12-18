import { createClient } from 'npm:@supabase/supabase-js@2';
import { createMassiveClient, MassiveError, quoteTimeframe } from '../_shared/massive.ts';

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
  return { user, db };
}

function massiveKey() {
  const key = Deno.env.get('MASSIVE_API_KEY')?.trim();
  if (!key) throw new Error('MASSIVE_API_KEY is not configured as a Supabase Edge Function secret.');
  return key;
}

type AnyRow = Record<string, any>;

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try { return JSON.stringify(error); } catch { return String(error); }
}

function n(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function dateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'POST required' }, 405);

  let stage = 'startup';
  try {
    const { user, db } = await requireUser(req);
    const body = await req.json().catch(() => ({}));

    let symbols: string[] = Array.isArray(body.symbols)
      ? body.symbols.map((value: unknown) => String(value).trim().toUpperCase()).filter(Boolean)
      : [];

    if (!symbols.length) {
      const [{ data: favoriteRows, error: favoriteError }, { data: tickerRows, error: tickerError }] = await Promise.all([
        db.from('user_favorites').select('symbol').eq('user_id', user.id).order('added_at', { ascending: true }),
        db.from('tickers').select('symbol').eq('is_default', true).order('priority').limit(20),
      ]);
      if (favoriteError) throw favoriteError;
      if (tickerError) throw tickerError;

      symbols = [
        ...(favoriteRows ?? []).map((row: any) => String(row.symbol).toUpperCase()).filter(Boolean),
        ...(tickerRows ?? []).map((row: any) => String(row.symbol).toUpperCase()).filter(Boolean),
      ];
    }

    const universe = [...new Set(symbols)].slice(0, 20);
    if (!universe.length) return json({ error: 'No symbols configured.' }, 400);

    // Use the connected key's actual response, not an assumed subscription tier.
    const massive = createMassiveClient(massiveKey());
    const providerKey = 'massive_options';
    const capability = 'option_chain';
    symbols = [...universe];

    const now = new Date().toISOString();
    const expirationMin = dateOnly(new Date(Date.now() + 7 * 86400000));
    const expirationMax = dateOnly(new Date(Date.now() + 60 * 86400000));
    const results: AnyRow[] = [];
    let totalRows = 0;
    let entitlementErrors = 0;

    for (let index = 0; index < symbols.length; index++) {
      const underlying = symbols[index];

      const { data: quote, error: quoteError } = await db
        .from('quotes')
        .select('id,price')
        .eq('symbol', underlying)
        .order('retrieved_at', { ascending: false })
        .order('as_of', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (quoteError) throw quoteError;

      const underlyingPrice = n(quote?.price);
      if (underlyingPrice === null || underlyingPrice <= 0) {
        results.push({ symbol: underlying, ok: false, status: 'no_underlying_price' });
        continue;
      }

      stage = `request Massive option chain for ${underlying}`;

      let chain: any[] = [];
      try {
        const page = await massive.pages(
          `/v3/snapshot/options/${encodeURIComponent(underlying)}`,
          {
            'expiration_date.gte': expirationMin,
            'expiration_date.lte': expirationMax,
            'strike_price.gte': Math.max(0.5, underlyingPrice * 0.88).toFixed(2),
            'strike_price.lte': (underlyingPrice * 1.12).toFixed(2),
            order: 'asc',
            sort: 'expiration_date',
            limit: 250,
          },
          4,
          'option chain',
        );
        if (!page.complete) throw new MassiveError('Option chain exceeds the 1,000-contract analysis bound; existing data was preserved.', 422, 'option chain');
        chain = page.results;
      } catch (error) {
        const message = errorMessage(error);
        const entitlement = error instanceof MassiveError && error.notEntitled;
        if (entitlement) entitlementErrors += 1;
        results.push({
          symbol: underlying,
          ok: false,
          status: entitlement ? 'not_entitled' : 'provider_error',
          error: message,
        });
        await db.from('provider_symbol_syncs').upsert({
          provider_key: providerKey,
          capability,
          symbol: underlying,
          last_attempt: now,
          last_error: message,
          updated_at: now,
        }, { onConflict: 'provider_key,capability,symbol' });
        continue;
      }

      chain = [...new Map(
        chain.map((item: any) => [String(item?.details?.ticker ?? ''), item])
      ).values()].filter((item: any) => item?.details?.ticker);
      const rows = chain.map((item: any) => {
        const details = item?.details ?? {};
        const quoteData = item?.last_quote ?? {};
        const trade = item?.last_trade ?? {};
        const day = item?.day ?? {};
        const greeks = item?.greeks ?? {};
        const bid = n(quoteData.bid);
        const ask = n(quoteData.ask);
        const midpoint = n(quoteData.midpoint) ?? (bid !== null && ask !== null ? (bid + ask) / 2 : null);
        const spreadPct = midpoint && midpoint > 0 && bid !== null && ask !== null
          ? ((ask - bid) / midpoint) * 100
          : null;
        const optionType = String(details.contract_type ?? '').toLowerCase() === 'put' ? 'PUT'
          : String(details.contract_type ?? '').toLowerCase() === 'call' ? 'CALL'
          : null;

        return {
          underlying_symbol: underlying,
          option_symbol: String(details.ticker ?? ''),
          instrument_id: String(details.ticker ?? '') || null,
          option_type: optionType,
          strike: n(details.strike_price),
          expiration: String(details.expiration_date ?? ''),
          price: n(trade.price) ?? midpoint ?? n(day.close),
          bid,
          ask,
          volume: n(day.volume),
          open_interest: n(item?.open_interest),
          implied_volatility: n(item?.implied_volatility),
          delta: n(greeks.delta),
          gamma: n(greeks.gamma),
          theta: n(greeks.theta),
          vega: n(greeks.vega),
          spread_pct: spreadPct,
          retrieved_at: now,
          source_name: 'Massive Options · ' + quoteTimeframe(item),
          is_demo: false,
        };
      }).filter((row: AnyRow) =>
        row.option_symbol &&
        ['CALL', 'PUT'].includes(String(row.option_type)) &&
        row.strike !== null &&
        row.expiration
      );

      if (rows.length) {
        stage = `store Massive option chain for ${underlying}`;
        const { error: insertError } = await db.from('option_market_snapshots').insert(rows);
        if (insertError) throw insertError;
        totalRows += rows.length;
      }

      const callRows = rows.filter((row: AnyRow) => row.option_type === 'CALL');
      const putRows = rows.filter((row: AnyRow) => row.option_type === 'PUT');
      // These totals cover the requested strike/expiry window, not the entire listed market.
      const sumObserved = (items: AnyRow[], field: string) => items.length && items.every(row => row[field] !== null)
        ? items.reduce((sum, row) => sum + Number(row[field]), 0) : null;
      const callVolume = sumObserved(callRows, 'volume');
      const putVolume = sumObserved(putRows, 'volume');
      const totalOI = sumObserved(rows, 'open_interest');
      const putCallRatio = callVolume !== null && callVolume > 0 && putVolume !== null ? putVolume / callVolume : null;
      const atmRows = [...rows]
        .sort((a: AnyRow, b: AnyRow) =>
          Math.abs(Number(a.strike) - underlyingPrice) - Math.abs(Number(b.strike) - underlyingPrice)
        )
        .slice(0, 8);
      const atmIvs = atmRows
        .map((row: AnyRow) => n(row.implied_volatility))
        .filter((value: number | null): value is number => value !== null);
      const atmIv = atmIvs.length ? atmIvs.reduce((a: number, b: number) => a + b, 0) / atmIvs.length : null;
      const hasUnusual = rows.some((row: AnyRow) =>
        row.volume !== null && row.open_interest !== null &&
        Number(row.volume) >= 100 && Number(row.volume) > Number(row.open_interest)
      );

      const unusual = hasUnusual ? true : rows.length && rows.every(row => row.volume !== null && row.open_interest !== null) ? false : null;
      const greekCoverage = Object.fromEntries(['delta','gamma','theta','vega','implied_volatility','bid','ask'].map(field => [field, rows.filter((row: AnyRow) => row[field] !== null).length]));
      if (quote?.id && rows.length) {
        const { error: updateError } = await db.from('quotes').update({
          call_volume: callVolume,
          put_volume: putVolume,
          put_call_ratio: putCallRatio,
          total_oi: totalOI,
          iv: atmIv,
          unusual_options_volume: unusual,
        }).eq('id', quote.id);
        if (updateError) throw updateError;
      }

      results.push({
        symbol: underlying,
        ok: rows.length > 0,
        status: rows.length ? 'available' : 'no_data',
        contracts: rows.length,
        observed_field_counts: greekCoverage,
        call_volume: callVolume,
        put_volume: putVolume,
        put_call_ratio: putCallRatio,
        total_open_interest: totalOI,
        atm_iv: atmIv,
        unusual_options_volume: unusual,
      });

      await db.from('provider_symbol_syncs').upsert({
        provider_key: providerKey,
        capability,
        symbol: underlying,
        last_attempt: now,
        ...(rows.length ? { last_success: now } : {}),
        last_error: rows.length ? null : 'Massive returned no usable contracts.',
        item_count: rows.length,
        updated_at: now,
      }, { onConflict: 'provider_key,capability,symbol' });
    }

    const allEntitlementBlocked = entitlementErrors === symbols.length;
    stage = 'update provider status';
    await db.from('provider_configs').upsert({
      provider_key: 'options',
      interface_name: 'OptionsDataProvider',
      display_name: 'Massive Options',
      adapter: 'MassiveOptionChainSnapshotAdapter',
      mode: totalRows === 0 ? 'error' : 'connected',
      supplies: ['option chain snapshots', 'bid/ask', 'volume', 'open interest', 'implied volatility', 'Greeks'],
      candidate_providers: ['Massive'],
      secret_env_name: 'MASSIVE_API_KEY',
      docs_url: 'https://massive.com/docs/rest/options/snapshots/option-chain-snapshot',
      notes: allEntitlementBlocked
        ? 'The current Massive API entitlement did not allow option-chain snapshots on the latest refresh.'
        : 'Massive option-chain snapshots retain provider-reported quote/trade latency and observed Greeks, IV, OI and volume. Missing fields are not inferred. Field coverage is reported per symbol.',
      last_sync: now,
      last_error: totalRows === 0 ? (allEntitlementBlocked ? 'Massive option-chain snapshot entitlement is unavailable for this API key/plan.' : 'No usable complete option chains were returned.') : null,
    }, { onConflict: 'provider_key' });

    if (allEntitlementBlocked) {
      return json({
        error: 'Massive option-chain snapshots are not included in the current API entitlement.',
        provider: 'Massive',
        entitlement_status: 'not_entitled',
        contracts_written: totalRows,
        results,
      }, 403);
    }

    if (totalRows === 0) {
      return json({
        error: 'Massive option sync completed but returned zero usable contracts for this batch.',
        provider: 'Massive',
        entitlement_status: 'available_or_partial',
        contracts_written: 0,
        results,
      }, 502);
    }

    return json({
      success: true,
      provider: 'Massive',
      mode: 'connected_snapshot',
      entitlement_status: 'available_or_partial',
      contracts_written: totalRows,
      symbols_requested: universe,
      symbols_with_contracts: results.filter((row) => row.ok && row.contracts > 0).map((row) => row.symbol),
      results,
      is_demo: false,
    });
  } catch (error) {
    if (error instanceof AuthError) return json({ error: error.message }, error.status);
    return json({
      error: errorMessage(error),
      stage,
    }, 500);
  }
});
