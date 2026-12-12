// Tests for the pure checks behind repoint-base-feed-atlas.ts (lib/base-feed-swap.ts).
//
// Run: npx hardhat test scripts/hadrian-cached-test/tests/base-feed-swap.test.ts
//   (mocha + chai, same as tests/cutover-gate.test.ts). No chain, no network: literal fixtures.

import { expect } from 'chai';
import {
  LiveSnapshot,
  buildConfig,
  codeEqualsWithSwap,
  configDiffRows,
  countAddress,
  diffProblems,
  driftAfter,
  headroomProblems,
  restoreGuard,
  swapAddressInCode,
} from '../lib/base-feed-swap';

const OLD_FEED = '0x889c1d9f2dD8f5FcE75E260E884A2919e16dbBd5';
const NEW_FEED = '0x518a20A1A2Fa5a3BE14FdAe990CC3ea61Cc1e5Bf';
const ASSET_FEED = '0xe765b1aa15046ff217Bd2e8824986F46037bB36f';
const LIVE_IMPL = '0x42D889e2035340EE99f617a55294C6563850c875';
const NEW_IMPL = '0x1111111111111111111111111111111111111111';

// a fake runtime code: padded immutables (32-byte words) around the feed addresses
const pad = (a: string) => '000000000000000000000000' + a.slice(2).toLowerCase();
const liveCode = '0x6080604052' + '7f' + pad(OLD_FEED) + '5b5b' + '7f' + pad(ASSET_FEED) + 'f3fe' + '7f' + pad(OLD_FEED) + '00';

function snapshot(): LiveSnapshot {
  return {
    governor: '0x00000000000000000000000000000000000000a1', pauseGuardian: '0x00000000000000000000000000000000000000a2',
    baseToken: '0x00000000000000000000000000000000000000b1', baseTokenPriceFeed: OLD_FEED,
    extensionDelegate: '0x00000000000000000000000000000000000000c1',
    supplyKink: '800000000000000000', borrowKink: '800000000000000000', storeFrontPriceFactor: '500000000000000000',
    trackingIndexScale: '1000000000000000', baseTrackingSupplySpeed: '0', baseTrackingBorrowSpeed: '0',
    baseMinForRewards: '1000000', baseBorrowMin: '1000000', targetReserves: '0',
    supplyPerSecondInterestRateSlopeLow: '1', supplyPerSecondInterestRateSlopeHigh: '2', supplyPerSecondInterestRateBase: '3',
    borrowPerSecondInterestRateSlopeLow: '4', borrowPerSecondInterestRateSlopeHigh: '5', borrowPerSecondInterestRateBase: '6',
    totalSupply: '100', totalBorrow: '10', totalSupplyBase: '100', totalBorrowBase: '10', numAssets: 1,
    totalsCollateral: { '0x00000000000000000000000000000000000000d1': '7' },
    assets: [{ offset: 0, asset: '0x00000000000000000000000000000000000000d1', priceFeed: ASSET_FEED, scale: '1000000000000000000', bcf: '1', lcf: '2', lf: '3', cap: '4' }],
  };
}

describe('base-feed-swap: bytecode check', () => {
  it('counts and swaps every occurrence, case-insensitively', () => {
    expect(countAddress(liveCode, OLD_FEED)).to.equal(2);
    expect(countAddress(liveCode, OLD_FEED.toUpperCase().replace('0X', '0x'))).to.equal(2);
    const swapped = swapAddressInCode(liveCode, OLD_FEED, NEW_FEED);
    expect(countAddress(swapped, OLD_FEED)).to.equal(0);
    expect(countAddress(swapped, NEW_FEED)).to.equal(2);
    expect(countAddress(swapped, ASSET_FEED)).to.equal(1);
  });

  it('accepts the live code with only the base feed swapped', () => {
    const r = codeEqualsWithSwap(liveCode, swapAddressInCode(liveCode, OLD_FEED, NEW_FEED), OLD_FEED, NEW_FEED);
    expect(r.ok).to.equal(true);
    expect(r.occurrences).to.equal(2);
  });

  it('rejects a different code beyond the feed', () => {
    const tampered = swapAddressInCode(liveCode, OLD_FEED, NEW_FEED).replace('5b5b', '5b5c');
    expect(codeEqualsWithSwap(liveCode, tampered, OLD_FEED, NEW_FEED).ok).to.equal(false);
  });

  it('rejects a code where an asset feed was swapped too', () => {
    const both = swapAddressInCode(swapAddressInCode(liveCode, OLD_FEED, NEW_FEED), ASSET_FEED, NEW_FEED);
    expect(codeEqualsWithSwap(liveCode, both, OLD_FEED, NEW_FEED).ok).to.equal(false);
  });

  it('rejects an unswapped code (the new impl still has the old feed)', () => {
    expect(codeEqualsWithSwap(liveCode, liveCode, OLD_FEED, NEW_FEED).ok).to.equal(false);
  });

  it('is not vacuous: the old feed must occur in the live code', () => {
    const r = codeEqualsWithSwap(liveCode, liveCode, '0x00000000000000000000000000000000000000f9', NEW_FEED);
    expect(r.ok).to.equal(false);
    expect(r.reason).to.contain('does not occur');
  });

  it('rejects when the new feed is already in the live code', () => {
    const r = codeEqualsWithSwap(liveCode + pad(NEW_FEED), liveCode + pad(NEW_FEED), OLD_FEED, NEW_FEED);
    expect(r.ok).to.equal(false);
  });

  it('rejects a malformed address', () => {
    expect(() => countAddress(liveCode, '0x1234')).to.throw('not an address');
  });
});

describe('base-feed-swap: config diff', () => {
  it('the built config differs from the live config in exactly the base feed', () => {
    const before = snapshot();
    const rows = configDiffRows(before, buildConfig(before, NEW_FEED));
    expect(rows.filter((r) => r.changed).map((r) => r.name)).to.deep.equal(['baseTokenPriceFeed']);
    expect(diffProblems(rows)).to.deep.equal([]);
  });

  it('per-second rates become per-year rates without changing value', () => {
    const c = buildConfig(snapshot(), NEW_FEED);
    expect(c.supplyPerYearInterestRateSlopeLow).to.equal('31536000');
    expect(c.borrowPerYearInterestRateBase).to.equal((6n * 31_536_000n).toString());
    expect(c.assetConfigs[0].decimals).to.equal(18);
    expect(c.assetConfigs[0].priceFeed).to.equal(ASSET_FEED);
  });

  it('flags a changed asset feed', () => {
    const before = snapshot();
    const cfg = buildConfig(before, NEW_FEED);
    cfg.assetConfigs[0].priceFeed = NEW_FEED;
    const p = diffProblems(configDiffRows(before, cfg));
    expect(p.join(' ')).to.contain('priceFeed');
  });

  it('flags any other changed field', () => {
    const before = snapshot();
    const cfg = buildConfig(before, NEW_FEED);
    cfg.supplyKink = '1';
    cfg.assetConfigs[0].supplyCap = '5';
    const p = diffProblems(configDiffRows(before, cfg)).join(' ');
    expect(p).to.contain('supplyKink');
    expect(p).to.contain('supplyCap');
  });

  it('flags a config that leaves the base feed unchanged', () => {
    const before = snapshot();
    expect(diffProblems(configDiffRows(before, buildConfig(before, OLD_FEED)))).to.deep.equal(['baseTokenPriceFeed does not change']);
  });

  it('flags a dropped asset', () => {
    const before = snapshot();
    const cfg = buildConfig(before, NEW_FEED);
    cfg.assetConfigs = [];
    expect(diffProblems(configDiffRows(before, cfg)).join(' ')).to.contain('assetConfigs.length');
  });
});

describe('base-feed-swap: drift after the upgrade', () => {
  const ACCRUING = ['totalSupply', 'totalBorrow'];

  it('is clean when only the base feed (and the accruing totals) moved', () => {
    const before = snapshot();
    const after = { ...snapshot(), baseTokenPriceFeed: NEW_FEED, totalSupply: '101', totalBorrow: '11' };
    expect(driftAfter(before, after, NEW_FEED, ACCRUING)).to.deep.equal([]);
  });

  it('flags the base feed not being the target', () => {
    expect(driftAfter(snapshot(), snapshot(), NEW_FEED, ACCRUING).join(' ')).to.contain('base feed');
  });

  it('flags an asset feed change, a total change and a config change', () => {
    const before = snapshot();
    const after = snapshot();
    after.baseTokenPriceFeed = NEW_FEED;
    after.assets[0].priceFeed = NEW_FEED;
    after.totalSupplyBase = '99';
    after.totalsCollateral = { '0x00000000000000000000000000000000000000d1': '8' };
    const bad = driftAfter(before, after, NEW_FEED, ACCRUING).join(' ');
    expect(bad).to.contain('asset 0 changed');
    expect(bad).to.contain('totalSupplyBase');
    expect(bad).to.contain('totalsCollateral');
  });
});

describe('base-feed-swap: restore guard', () => {
  const ok = { ok: true, occurrences: 2, reason: '' };
  const no = { ok: false, occurrences: 2, reason: 'differs' };

  it('says nothing to do when the comet is already on the rollback impl', () => {
    expect(restoreGuard({ implNow: LIVE_IMPL, rollbackImpl: LIVE_IMPL.toLowerCase(), stateNewImpl: NEW_IMPL, codeCheck: ok }).verdict).to.equal('nothing-to-do');
    expect(restoreGuard({ implNow: LIVE_IMPL, rollbackImpl: LIVE_IMPL, codeCheck: null }).verdict).to.equal('nothing-to-do');
  });

  it('allows the restore only for the recorded impl with a passing bytecode check', () => {
    const g: any = restoreGuard({ implNow: NEW_IMPL, rollbackImpl: LIVE_IMPL, stateNewImpl: NEW_IMPL.toUpperCase().replace('0X', '0x'), codeCheck: ok });
    expect(g.verdict).to.equal('check');
    expect(g.failures).to.deep.equal([]);
  });

  it('refuses an impl that is not the one recorded in the state file', () => {
    const g: any = restoreGuard({ implNow: '0x2222222222222222222222222222222222222222', rollbackImpl: LIVE_IMPL, stateNewImpl: NEW_IMPL, codeCheck: ok });
    expect(g.failures.join(' ')).to.contain('not the new impl recorded');
  });

  it('refuses when there is no state file record', () => {
    const g: any = restoreGuard({ implNow: NEW_IMPL, rollbackImpl: LIVE_IMPL, codeCheck: ok });
    expect(g.failures.join(' ')).to.contain('never upgraded');
  });

  it('refuses when the bytecode check fails or did not run', () => {
    const a: any = restoreGuard({ implNow: NEW_IMPL, rollbackImpl: LIVE_IMPL, stateNewImpl: NEW_IMPL, codeCheck: no });
    expect(a.failures.join(' ')).to.contain('only the base feed swapped');
    const b: any = restoreGuard({ implNow: NEW_IMPL, rollbackImpl: LIVE_IMPL, stateNewImpl: NEW_IMPL, codeCheck: null });
    expect(b.failures.join(' ')).to.contain('not run');
  });
});

describe('base-feed-swap: headroom', () => {
  it('passes with enough headroom', () => {
    const r = headroomProblems(10_000, 9_760, 3600, 600); // 240 s old
    expect(r.age).to.equal(240);
    expect(r.headroom).to.equal(3360);
    expect(r.problems).to.deep.equal([]);
  });

  it('passes at exactly the minimum headroom', () => {
    expect(headroomProblems(10_000, 7_000, 3600, 600).problems).to.deep.equal([]); // age 3000, headroom 600
  });

  it('fails below the minimum headroom', () => {
    expect(headroomProblems(10_000, 6_999, 3600, 600).problems.join(' ')).to.contain('headroom');
  });

  it('fails for an answer from the future', () => {
    expect(headroomProblems(10_000, 10_001, 3600, 600).problems.join(' ')).to.contain('future');
  });
});
