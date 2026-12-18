/** Read-only analytics for one complete, timestamped options snapshot. */
export const COVERAGE_FIELDS = ['delta','gamma','theta','vega','implied_volatility','open_interest','volume','price'] as const;
export type OptionCoverageField = typeof COVERAGE_FIELDS[number];
type Row = Record<string, unknown>;
function numeric(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
export type OptionSnapshotExample = {
  symbol: string; strike: number; expiration: string; price: number | null;
  delta: number | null; gamma: number | null; theta: number | null; vega: number | null;
  implied_volatility: number | null;
};
export interface OptionMarketSummary {
  retrieved_at: string | null;
  source_name: string | null;
  call_volume: number | null;
  put_volume: number | null;
  put_call_ratio: number | null;
  total_oi: number | null;
  iv: number | null;
  unusual_options_volume: boolean | null;
  contract_count: number;
  field_coverage: Record<OptionCoverageField, number>;
  bid_ask_count: number;
  nearest_call: OptionSnapshotExample | null;
  nearest_put: OptionSnapshotExample | null;
}

export function summarizeOptionBatch(batch: Row[], underlyingPrice?: number | null): OptionMarketSummary | null {
  if (!batch.length) return null;
  const calls = batch.filter(row => String(row.option_type).toUpperCase() === 'CALL');
  const puts = batch.filter(row => String(row.option_type).toUpperCase() === 'PUT');
  // A missing count cannot be assumed to be zero. Don't report a complete total
  // when one or more contracts in the requested window have missing values.
  const sum = (items: Row[], field: string): number | null => {
    const observed = items.map(row => numeric(row[field]));
    if (!observed.length || observed.some(value => value === null)) return null;
    return observed.reduce<number>((total, value) => total + (value ?? 0), 0);
  };
  const callVolume = sum(calls, 'volume'), putVolume = sum(puts, 'volume');
  const price = numeric(underlyingPrice);
  const byAtm = (a: Row, b: Row) => {
    const distance = Math.abs((numeric(a.strike) ?? Infinity) - price!) - Math.abs((numeric(b.strike) ?? Infinity) - price!);
    return distance || String(a.expiration ?? '').localeCompare(String(b.expiration ?? '')) || String(a.option_symbol ?? '').localeCompare(String(b.option_symbol ?? ''));
  };
  const atm = price === null ? [] : [...batch].filter(row => numeric(row.strike) !== null).sort(byAtm).slice(0, 8);
  const ivs = atm.map(row => numeric(row.implied_volatility)).filter((value): value is number => value !== null);
  const hasUnusual = batch.some(row => {
    const volume = numeric(row.volume), oi = numeric(row.open_interest);
    return volume !== null && oi !== null && volume >= 100 && volume > oi;
  });
  const unusual = hasUnusual ? true : batch.every(row => numeric(row.volume) !== null && numeric(row.open_interest) !== null) ? false : null;
  const coverage = Object.fromEntries(COVERAGE_FIELDS.map(field => [field, batch.filter(row => numeric(row[field]) !== null).length])) as Record<OptionCoverageField, number>;
  const quoteCount = batch.filter(row => {
    const bid = numeric(row.bid), ask = numeric(row.ask);
    return bid !== null && ask !== null && bid >= 0 && ask > 0 && ask >= bid;
  }).length;
  const nearest = (rows: Row[]): OptionSnapshotExample | null => {
    if (price === null) return null;
    const row = [...rows].filter(row => numeric(row.strike) !== null && row.option_symbol && row.expiration).sort(byAtm)[0];
    if (!row) return null;
    return {
      symbol: String(row.option_symbol), strike: numeric(row.strike)!, expiration: String(row.expiration),
      price: numeric(row.price), delta: numeric(row.delta), gamma: numeric(row.gamma),
      theta: numeric(row.theta), vega: numeric(row.vega), implied_volatility: numeric(row.implied_volatility),
    };
  };
  const sources = [...new Set(batch.map(row => String(row.source_name ?? '')).filter(Boolean))];
  return {
    retrieved_at: String(batch[0].retrieved_at ?? '') || null,
    source_name: sources.length > 1 ? 'Massive Options · mixed snapshot observations' : sources[0] ?? null,
    call_volume: callVolume, put_volume: putVolume, put_call_ratio: callVolume !== null && callVolume > 0 && putVolume !== null ? putVolume / callVolume : null,
    total_oi: sum(batch, 'open_interest'), iv: ivs.length ? ivs.reduce((a,b) => a+b,0)/ivs.length : null,
    unusual_options_volume: unusual, contract_count: batch.length, field_coverage: coverage, bid_ask_count: quoteCount,
    nearest_call: nearest(calls), nearest_put: nearest(puts),
  };
}
