// Pure, injectable core of repoint-base-feed-atlas.ts: no ethers/hardhat import, no network, so the checks that
// guard a live upgrade can be unit-tested with literal fixtures (tests/base-feed-swap.test.ts).
//
//   - the config of the new Comet impl and its diff against the live config (only baseTokenPriceFeed may differ)
//   - the bytecode check: the new impl's runtime code == the live impl's code with only the old base feed address
//     replaced by the new one (the feed is an immutable of Comet, so it sits inside the code)
//   - the restore guard: MODE=restore may only replace the impl this script recorded, and only when that impl is the
//     rollback impl with just the feed address swapped
//   - the feed headroom check

export const SECONDS_PER_YEAR = 31_536_000;

export const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const hex40 = (addr: string): string => {
  const h = addr.toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{40}$/.test(h)) throw new Error(`not an address: ${addr}`);
  return h;
};

// ---- bytecode swap ---------------------------------------------------------------------------------------------

/** Number of times a 20-byte address occurs in runtime code (hex string, with or without 0x). */
export function countAddress(codeHex: string, addr: string): number {
  return codeHex.toLowerCase().split(hex40(addr)).length - 1;
}

/** The code with every occurrence of `from` replaced by `to` (case-insensitive, result lower-case). */
export function swapAddressInCode(codeHex: string, from: string, to: string): string {
  return codeHex.toLowerCase().split(hex40(from)).join(hex40(to));
}

export interface CodeCheck { ok: boolean, occurrences: number, reason: string }

/**
 * newCode must equal liveCode with the old feed replaced by the new feed. A check that swaps nothing proves nothing, so the
 * old address must occur in the live code (at least once), and the new address must not already be in it.
 */
export function codeEqualsWithSwap(liveCode: string, newCode: string, oldFeed: string, newFeed: string): CodeCheck {
  const occurrences = countAddress(liveCode, oldFeed);
  if (occurrences === 0) return { ok: false, occurrences, reason: `old feed ${oldFeed} does not occur in the live impl code (nothing to swap)` };
  if (countAddress(liveCode, newFeed) !== 0) return { ok: false, occurrences, reason: `new feed ${newFeed} already occurs in the live impl code` };
  const expected = swapAddressInCode(liveCode, oldFeed, newFeed);
  if (expected !== newCode.toLowerCase()) return { ok: false, occurrences, reason: 'new impl code differs from the live impl code beyond the feed address' };
  return { ok: true, occurrences, reason: `identical except ${occurrences} occurrence(s) of the feed address` };
}

// ---- config and diff -------------------------------------------------------------------------------------------

export interface LiveAsset { offset: number, asset: string, priceFeed: string, scale: string, bcf: string, lcf: string, lf: string, cap: string }
export interface LiveSnapshot {
  governor: string; pauseGuardian: string; baseToken: string; baseTokenPriceFeed: string; extensionDelegate: string;
  supplyKink: string; borrowKink: string; storeFrontPriceFactor: string; trackingIndexScale: string;
  baseTrackingSupplySpeed: string; baseTrackingBorrowSpeed: string; baseMinForRewards: string; baseBorrowMin: string; targetReserves: string;
  supplyPerSecondInterestRateSlopeLow: string; supplyPerSecondInterestRateSlopeHigh: string; supplyPerSecondInterestRateBase: string;
  borrowPerSecondInterestRateSlopeLow: string; borrowPerSecondInterestRateSlopeHigh: string; borrowPerSecondInterestRateBase: string;
  assets: LiveAsset[];
  [k: string]: any;
}

const scaleDecimals = (scale: string): number => scale.length - 1; // scale = 10**decimals
const perYear = (perSecond: string): string => (BigInt(perSecond) * BigInt(SECONDS_PER_YEAR)).toString();

/** The constructor config of a Comet impl equal to the live comet, with only the base price feed replaced. */
export function buildConfig(before: LiveSnapshot, newBaseFeed: string) {
  return {
    governor: before.governor, pauseGuardian: before.pauseGuardian, baseToken: before.baseToken,
    baseTokenPriceFeed: newBaseFeed, extensionDelegate: before.extensionDelegate,
    supplyKink: before.supplyKink,
    supplyPerYearInterestRateSlopeLow: perYear(before.supplyPerSecondInterestRateSlopeLow),
    supplyPerYearInterestRateSlopeHigh: perYear(before.supplyPerSecondInterestRateSlopeHigh),
    supplyPerYearInterestRateBase: perYear(before.supplyPerSecondInterestRateBase),
    borrowKink: before.borrowKink,
    borrowPerYearInterestRateSlopeLow: perYear(before.borrowPerSecondInterestRateSlopeLow),
    borrowPerYearInterestRateSlopeHigh: perYear(before.borrowPerSecondInterestRateSlopeHigh),
    borrowPerYearInterestRateBase: perYear(before.borrowPerSecondInterestRateBase),
    storeFrontPriceFactor: before.storeFrontPriceFactor, trackingIndexScale: before.trackingIndexScale,
    baseTrackingSupplySpeed: before.baseTrackingSupplySpeed, baseTrackingBorrowSpeed: before.baseTrackingBorrowSpeed,
    baseMinForRewards: before.baseMinForRewards, baseBorrowMin: before.baseBorrowMin, targetReserves: before.targetReserves,
    assetConfigs: before.assets.map((a) => ({
      asset: a.asset, priceFeed: a.priceFeed, decimals: scaleDecimals(a.scale),
      borrowCollateralFactor: a.bcf, liquidateCollateralFactor: a.lcf, liquidationFactor: a.lf, supplyCap: a.cap,
    })),
  };
}

export interface DiffRow { name: string, before: string, after: string, changed: boolean }

/** Every field of the config against the live snapshot, row by row (the asset fields by index and asset address). */
export function configDiffRows(before: LiveSnapshot, config: ReturnType<typeof buildConfig>): DiffRow[] {
  const rows: DiffRow[] = [];
  const row = (name: string, a: string, b: string) => rows.push({ name, before: String(a), after: String(b), changed: String(a).toLowerCase() !== String(b).toLowerCase() });
  for (const f of ['governor', 'pauseGuardian', 'baseToken', 'baseTokenPriceFeed', 'extensionDelegate'] as const) row(f, before[f], config[f]);
  for (const f of ['supplyKink', 'borrowKink', 'storeFrontPriceFactor', 'trackingIndexScale', 'baseTrackingSupplySpeed', 'baseTrackingBorrowSpeed', 'baseMinForRewards', 'baseBorrowMin', 'targetReserves'] as const) row(f, before[f], config[f]);
  for (const f of ['supplyPerSecondInterestRateSlopeLow', 'supplyPerSecondInterestRateSlopeHigh', 'supplyPerSecondInterestRateBase', 'borrowPerSecondInterestRateSlopeLow', 'borrowPerSecondInterestRateSlopeHigh', 'borrowPerSecondInterestRateBase'] as const) {
    const yearly = f.replace('PerSecond', 'PerYear') as keyof typeof config;
    row(String(yearly), perYear(before[f]), String(config[yearly]));
  }
  if (config.assetConfigs.length !== before.assets.length) row('assetConfigs.length', String(before.assets.length), String(config.assetConfigs.length));
  before.assets.forEach((a, i) => {
    const c = config.assetConfigs[i];
    if (!c) return;
    const nm = `asset[${i}] ${a.asset}`;
    row(`${nm} asset`, a.asset, String(c.asset));
    row(`${nm} priceFeed`, a.priceFeed, String(c.priceFeed));
    row(`${nm} decimals`, String(scaleDecimals(a.scale)), String(c.decimals));
    row(`${nm} bcf`, a.bcf, String(c.borrowCollateralFactor));
    row(`${nm} lcf`, a.lcf, String(c.liquidateCollateralFactor));
    row(`${nm} lf`, a.lf, String(c.liquidationFactor));
    row(`${nm} supplyCap`, a.cap, String(c.supplyCap));
  });
  return rows;
}

/** The changed field names. Empty list of problems = the diff is exactly baseTokenPriceFeed. */
export function diffProblems(rows: DiffRow[]): string[] {
  const changed = rows.filter((r) => r.changed).map((r) => r.name);
  const problems: string[] = [];
  if (!changed.includes('baseTokenPriceFeed')) problems.push('baseTokenPriceFeed does not change');
  const other = changed.filter((c) => c !== 'baseTokenPriceFeed');
  if (other.length) problems.push(`fields other than the base feed change: ${other.join('; ')}`);
  return problems;
}

/** After the upgrade: every field of the snapshot equals the one before, except the base feed and the accruing totals. */
export function driftAfter(before: LiveSnapshot, after: LiveSnapshot, newBaseFeed: string, accruing: string[]): string[] {
  const bad: string[] = [];
  const skip = new Set(['baseTokenPriceFeed', 'assets', 'totalsCollateral', ...accruing]);
  for (const k of Object.keys(before).filter((k) => !skip.has(k))) {
    if (String(before[k]).toLowerCase() !== String(after[k]).toLowerCase()) bad.push(`config field ${k}: ${before[k]} -> ${after[k]}`);
  }
  if (JSON.stringify(before.totalsCollateral) !== JSON.stringify(after.totalsCollateral)) bad.push('totalsCollateral changed');
  if (!same(after.baseTokenPriceFeed, newBaseFeed)) bad.push(`base feed ${after.baseTokenPriceFeed} != ${newBaseFeed}`);
  if (before.assets.length !== after.assets.length) bad.push(`asset count ${before.assets.length} -> ${after.assets.length}`);
  before.assets.forEach((a, i) => {
    // every asset feed is the same address, and every other asset field is unchanged
    if (JSON.stringify(a).toLowerCase() !== JSON.stringify(after.assets[i]).toLowerCase()) bad.push(`asset ${i} changed: ${JSON.stringify(after.assets[i])}`);
  });
  return bad;
}

// ---- restore guard ---------------------------------------------------------------------------------------------

export interface RestoreInput {
  implNow: string;          // live impl of the proxy
  rollbackImpl: string;     // the impl to go back to
  stateNewImpl?: string;    // newImpl recorded in the state file by this script
  codeCheck: CodeCheck | null; // live impl code == rollback impl code with only the base feed swapped (null = not computed)
}

/** 'nothing-to-do' when the comet is already on the rollback impl; otherwise the failures (empty = restore may send). */
export function restoreGuard(i: RestoreInput): { verdict: 'nothing-to-do' } | { verdict: 'check', failures: string[] } {
  if (same(i.implNow, i.rollbackImpl)) return { verdict: 'nothing-to-do' };
  const failures: string[] = [];
  if (!i.stateNewImpl) failures.push('state file has no newImpl: this script never upgraded this comet');
  else if (!same(i.implNow, i.stateNewImpl)) failures.push(`live impl ${i.implNow} is not the new impl recorded in the state file (${i.stateNewImpl})`);
  if (!i.codeCheck) failures.push('bytecode check not run');
  else if (!i.codeCheck.ok) failures.push(`live impl is not the rollback impl with only the base feed swapped: ${i.codeCheck.reason}`);
  return { verdict: 'check', failures };
}

// ---- feed headroom ---------------------------------------------------------------------------------------------

/** Seconds a feed answer can still age before the adapter reverts; the problem list is empty when it is >= minHeadroom. */
export function headroomProblems(now: number, updatedAt: number, maxStaleness: number, minHeadroom: number): { age: number, headroom: number, problems: string[] } {
  const age = now - updatedAt;
  const headroom = maxStaleness - age;
  const problems: string[] = [];
  if (age < 0) problems.push(`answer is from the future (updatedAt ${updatedAt} > now ${now})`);
  if (headroom < minHeadroom) problems.push(`only ${headroom}s of headroom before the adapter goes stale (maxStaleness ${maxStaleness}s, age ${age}s), need ${minHeadroom}s`);
  return { age, headroom, problems };
}
