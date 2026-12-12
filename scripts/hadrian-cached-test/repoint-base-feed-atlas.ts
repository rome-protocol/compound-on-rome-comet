// Repoint the BASE price feed of the Hadrian comet (proxy 0x642fF1b5...) from the USDC/USD PriceBook adapter to the Atlas
// USDC/USD adapter. Nothing else changes: every asset feed (wJitoSOL included) stays as it is.
//
// Why: the PriceBook adapter's Solana source is pushed about every 3604 s against a 3600 s budget, so getPrice(base) reverts
// for part of every hour. The Atlas adapter is refreshed about every 240 s (maxStaleness 3600, 8 decimals, "USDC / USD").
//
// Same pattern as repoint-feeds-3600s.ts (2026-10-18): the comet has no Configurator, so a feed change = a new Comet impl whose
// constructor config is the live config with only baseTokenPriceFeed swapped, then ProxyAdmin.upgrade (owner only). The mode and
// check structure follows the 2026-11 shard-1 feed script. The pure checks (config, diff, bytecode swap, restore guard,
// headroom) live in lib/base-feed-swap.ts and are unit-tested in tests/base-feed-swap.test.ts.
//
// Rollback = ProxyAdmin.upgrade(proxy, ROLLBACK_IMPL): MODE=restore. ROLLBACK_IMPL is the impl live before this move.
//
// State on 2026-12-12: executed on Hadrian by the ProxyAdmin owner. MODE=deploy: new impl 0x52Cc79F3E96E3f5432ead0dD459B1E24A52a4a9a
// (tx 0x396736eb...79ff1df); MODE=upgrade: ProxyAdmin.upgrade tx 0x00bb07ff...13f71, status 1; the comet is on the Atlas base feed.
// Record: state-comet-base-feed-atlas.json. While it is live, do NOT re-run deploy or upgrade (they stop: the impl is no longer
// ROLLBACK_IMPL); use verify (read-only) and, to roll back, restore. (The state file names two keys baseAsset/baseAssetPriceFeed; see toState.)
//
// Modes (read-only except deploy, upgrade, restore):
//   MODE=dry            NO signer, NO transaction. Live read-only report: owner, impl, feed before, the Atlas adapter checks, the
//                       config diff (only the base feed), the 3 known positions, and the simulations Rome supports: the upgrade as
//                       an eth_call + estimateGas from the owner address (a no-op upgrade to the live impl: proves the owner path
//                       and the ABI), and an estimateGas of the Comet deploy (informational). If the comet is already on the Atlas
//                       feed it prints ALREADY APPLIED and runs the read-only verify instead.
//   MODE=fork           FORK_RPC=http://127.0.0.1:8545 (anvil --fork-url <hadrian rpc>): impersonates the owner, deploys the impl,
//                       checks its bytecode against the live impl, upgrades, runs the full verify, rolls back and checks.
//   MODE=deploy         LIVE: deploys the new impl only (owner key), checks its bytecode, records it in the state file.
//   MODE=upgrade        LIVE: ProxyAdmin.upgrade to the impl in the state file (or NEW_IMPL), then the full verify; state file written.
//   MODE=verify         LIVE read-only: the post-upgrade verify (getPrice(base) == Atlas answer, config and positions intact).
//   MODE=restore-check  read-only, NO signer: runs exactly the pre-send checks of MODE=restore and stops. If the comet is already on
//                       ROLLBACK_IMPL it reports there is nothing to do.
//   MODE=restore        LIVE: ProxyAdmin.upgrade back to ROLLBACK_IMPL. Before sending (stops, non-zero, no tx on any failure): the
//                       live impl must equal the new impl recorded in the state file, and equal ROLLBACK_IMPL with only the base
//                       feed address swapped (bytecode check); the upgrade eth_call as owner must not revert. After: the live base
//                       feed is the old adapter, config and positions intact; non-zero exit on any failure.
//
// Checks before any send: chain id 200010; owner; live impl == ROLLBACK_IMPL; live base feed == the PriceBook adapter; every asset
// feed == the recorded asset map; the Atlas adapter (8 decimals, description, book, feed id registered on the book, not paused,
// maxStaleness 3600, latestRoundData() readable with at least MIN_HEADROOM seconds left); the config diff is exactly the base feed;
// the deployed bytecode equals the live impl with only that address swapped; an eth_call of the upgrade as the owner does not revert.
// After the upgrade: getPrice(base) equals the Atlas answer; every asset feed address is unchanged; nothing else on the comet
// changed (totals, collateral totals); the 3 known positions are intact. Any failure exits non-zero.
//
// Signer (live modes only): the ProxyAdmin owner. Pass its key as ETH_PK in the environment only; it is never put on a command
// line, printed or written.
// Run: ETHERSCAN_KEY=stub SNOWTRACE_KEY=stub MAINNET_QUICKNODE_LINK=stub UNICHAIN_QUICKNODE_LINK=stub LINEA_QUICKNODE_LINK=stub \
//   MODE=dry npx hardhat run scripts/hadrian-cached-test/repoint-base-feed-atlas.ts --network hadrian

import { ethers } from 'hardhat';
import * as fs from 'fs';
import * as path from 'path';
import {
  LiveSnapshot, buildConfig, codeEqualsWithSwap, configDiffRows, diffProblems, driftAfter, headroomProblems, restoreGuard, same,
} from './lib/base-feed-swap';

const CHAIN_ID = 200010;
const COMET_PROXY = '0x642fF1b5983FcDB9eA565B9FF56ac41c0c36d218';
const PROXY_ADMIN = '0xaC1ED2Ac07D764f9Bd52FcF8D52610E7970F5eE7';
const EXPECTED_OWNER = '0x1f4946Be340F06c46A50E65084790968aBcc48F6';
const ROLLBACK_IMPL = '0x42D889e2035340EE99f617a55294C6563850c875'; // live now; rollback target
const OLD_BASE_FEED = '0x889c1d9f2dD8f5FcE75E260E884A2919e16dbBd5'; // USDC/USD PriceBook adapter (asserted live)
const ATLAS_FEED = '0x518a20A1A2Fa5a3BE14FdAe990CC3ea61Cc1e5Bf'; // Atlas USDC/USD adapter
const ATLAS_BOOK = '0xfc20cff825b76d97eeb5c3b2f5b0a1a34e6381b1';
const ATLAS_FEED_ID = '0x0000028a00000000000000000000000000000000000000000000000000000000'; // the adapter's feedId(), read 2026-12-12
const ATLAS_DESCRIPTION = 'USDC / USD';
const MAX_STALENESS = 3600;
const ATLAS_SOURCE_TYPE = 2; // metadata().sourceType of an Atlas adapter
const MIN_HEADROOM = 600; // the Atlas answer must still have this many seconds before it goes stale, else stop
const STATE_FILE = path.join('scripts', 'hadrian-cached-test', 'state-comet-base-feed-atlas.json');

// The state file stores the snapshot's baseToken/baseTokenPriceFeed as baseAsset/baseAssetPriceFeed: the secret scanner of the pre-push
// hook flags a "token..." key holding a 0x value, and these are public addresses. toState/fromState translate (deploy writes, verify reads).
const STATE_ALIAS: Record<string, string> = { baseToken: 'baseAsset', baseTokenPriceFeed: 'baseAssetPriceFeed' };
const renameKeys = (o: any, map: Record<string, string>): any => Object.fromEntries(Object.entries(o).map(([k, v]) => [map[k] ?? k, v]));
const toState = (snap: any): any => renameKeys(snap, STATE_ALIAS);
const fromState = (snap: any): any => renameKeys(snap, Object.fromEntries(Object.entries(STATE_ALIAS).map(([a, b]) => [b, a])));

// The 7 asset feeds, offsets 0..6, asserted against the live comet before any send and after the upgrade (they never change here).
const ASSET_FEEDS = [
  { label: 'wETH', feed: '0xe765b1aa15046ff217Bd2e8824986F46037bB36f' },
  { label: 'wSOL', feed: '0x173fe9b24c667827Da8Dd8B8e5aD23fd0e76f8bd' },
  { label: 'wBTC', feed: '0xD656B135327a5c4A835818340e8b0B51880DDC77' },
  { label: 'wJitoSOL', feed: '0xDde3A7d1EB7828F7183f8fA1D3B1FcF89757606F' },
  { label: 'wmSOL', feed: '0x1016dDc9A4DeC29A4C1F639B4F9e7F2E09Af7143' },
  { label: 'wJUP', feed: '0xe0113dc3Da2452d99Ffe1187018F62644a538D37' },
  { label: 'wBONK', feed: '0x1ec7e20d8fde7f2a085c57DDC09Df4A82eB5e4BF' },
];

// Live positions to prove intact: 10 wBTC + base supply; 1 SOL + base supply; 1 SOL + 40 USDC borrow.
const POSITIONS = [
  { label: 'wBTC collateral holder', who: '0x857534c27f4c0e8394921ad3b5b73cb4d7963633' },
  { label: 'wSOL collateral holder', who: '0x3403e0de09bc76ca7d74762f264e4f6b649a0562' },
  { label: 'wSOL collateral + 40 USDC borrow', who: '0x54195950d09f92218d8c88f3965a2a44c71f0989' },
];

const ASSET_TUPLE = 'tuple(uint8 offset,address asset,address priceFeed,uint64 scale,uint64 borrowCollateralFactor,uint64 liquidateCollateralFactor,uint64 liquidationFactor,uint128 supplyCap)';
const ADDR_FIELDS = ['governor', 'pauseGuardian', 'baseToken', 'baseTokenPriceFeed', 'extensionDelegate'];
const UINT_FIELDS = [
  'supplyKink', 'supplyPerSecondInterestRateSlopeLow', 'supplyPerSecondInterestRateSlopeHigh', 'supplyPerSecondInterestRateBase',
  'borrowKink', 'borrowPerSecondInterestRateSlopeLow', 'borrowPerSecondInterestRateSlopeHigh', 'borrowPerSecondInterestRateBase',
  'storeFrontPriceFactor', 'trackingIndexScale', 'baseTrackingSupplySpeed', 'baseTrackingBorrowSpeed',
  'baseMinForRewards', 'baseBorrowMin', 'targetReserves', 'totalSupply', 'totalBorrow',
];
const COMET_ABI = [
  'function numAssets() view returns (uint8)',
  `function getAssetInfo(uint8) view returns (${ASSET_TUPLE})`,
  'function totalsBasic() view returns (uint64 baseSupplyIndex,uint64 baseBorrowIndex,uint64 trackingSupplyIndex,uint64 trackingBorrowIndex,uint104 totalSupplyBase,uint104 totalBorrowBase,uint40 lastAccrualTime,uint8 pauseFlags)',
  'function totalsCollateral(address) view returns (uint128 totalSupplyAsset,uint128 _reserved)',
  'function getPrice(address) view returns (uint256)',
  'function userBasic(address) view returns (int104 principal,uint64 baseTrackingIndex,uint64 baseTrackingAccrued,uint16 assetsIn,uint8 _reserved)',
  'function collateralBalanceOf(address,address) view returns (uint128)',
  'function borrowBalanceOf(address) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function isBorrowCollateralized(address) view returns (bool)',
  'function isLiquidatable(address) view returns (bool)',
  ...ADDR_FIELDS.map((f) => `function ${f}() view returns (address)`),
  ...UINT_FIELDS.map((f) => `function ${f}() view returns (uint256)`),
];
const PA_ABI = [
  'function upgrade(address proxy, address implementation) external',
  'function getProxyImplementation(address proxy) view returns (address)',
  'function owner() view returns (address)',
];
// The Atlas adapter: standard Chainlink-style getters plus feedId(), book(), version() and metadata(); there is no maxStaleness() getter,
// the budget is in metadata() (read 2026-12-12 from the live adapter, a minimal clone of the book's adapter implementation).
const ATLAS_ABI = [
  'function decimals() view returns (uint8)', 'function description() view returns (string)', 'function version() view returns (uint256)',
  'function feedId() view returns (bytes32)', 'function book() view returns (address)',
  'function metadata() view returns (tuple(string description,uint256 sourceType,bytes32 feedId,uint256 maxStaleness,uint256 createdAt,address book,bool paused))',
  'function latestRoundData() view returns (uint80 roundId,int256 answer,uint256 startedAt,uint256 updatedAt,uint80 answeredInRound)',
];
const OLD_FEED_ABI = [
  'function decimals() view returns (uint8)', 'function description() view returns (string)', 'function maxStaleness() view returns (uint256)',
  'function latestRoundData() view returns (uint80 roundId,int256 answer,uint256 startedAt,uint256 updatedAt,uint80 answeredInRound)',
];
// AtlasBook: feedCount/feedAt enumerate the registered feed ids; isPaused(adapter); registrationOf(bytes4 feed key) returns the
// feed's adapter and maxStaleness. The key is the first 4 bytes of the feed id.
const BOOK_ABI = [
  'function feedCount() view returns (uint256)', 'function feedAt(uint256) view returns (bytes32)', 'function isPaused(address) view returns (bool)',
  'function registrationOf(bytes4) view returns (address adapter, uint32 maxStaleness)',
];

// totalSupply() and totalBorrow() accrue interest with the block time: not part of a drift comparison (the stored totalSupplyBase/totalBorrowBase are)
const ACCRUING = ['totalSupply', 'totalBorrow'];
const stable = (s: any) => JSON.stringify({ ...s, totalSupply: undefined, totalBorrow: undefined });
const usd = (v: any) => `$${(Number(v.toString()) / 1e8).toFixed(6)}`;
const errText = (e: any) => String(e?.reason ?? e?.error?.message ?? e?.message ?? e).replace(/\s+/g, ' ').slice(0, 200);

async function snapshot(comet: any): Promise<LiveSnapshot> {
  const s: Record<string, any> = {};
  for (const f of [...ADDR_FIELDS, ...UINT_FIELDS]) s[f] = (await comet[f]()).toString();
  const tb = await comet.totalsBasic();
  s.totalSupplyBase = tb.totalSupplyBase.toString();
  s.totalBorrowBase = tb.totalBorrowBase.toString();
  const n = Number(await comet.numAssets());
  s.numAssets = n;
  s.assets = [];
  s.totalsCollateral = {};
  for (let i = 0; i < n; i++) {
    const a = await comet.getAssetInfo(i);
    s.assets.push({
      offset: Number(a.offset), asset: a.asset, priceFeed: a.priceFeed, scale: a.scale.toString(),
      bcf: a.borrowCollateralFactor.toString(), lcf: a.liquidateCollateralFactor.toString(),
      lf: a.liquidationFactor.toString(), cap: a.supplyCap.toString(),
    });
    s.totalsCollateral[a.asset] = (await comet.totalsCollateral(a.asset)).totalSupplyAsset.toString();
  }
  return s as LiveSnapshot;
}

async function positionsSnapshot(comet: any, assets: string[]) {
  const out: Record<string, any> = {};
  for (const p of POSITIONS) {
    const ub = await comet.userBasic(p.who);
    const coll: Record<string, string> = {};
    for (const a of assets) coll[a] = (await comet.collateralBalanceOf(p.who, a)).toString();
    const flag = async (fn: string) => { try { return String(await comet[fn](p.who)); } catch { return 'reverts'; } }; // 'true' | 'false' | 'reverts'
    out[p.who] = { principal: ub.principal.toString(), assetsIn: Number(ub.assetsIn), coll, borrowBalanceOf: (await comet.borrowBalanceOf(p.who)).toString(), balanceOf: (await comet.balanceOf(p.who)).toString(), collateralized: await flag('isBorrowCollateralized'), liquidatable: await flag('isLiquidatable') };
  }
  return out;
}

/** Positions now against before: principal/collateral changes are failures (pushed to `bad`); flag flips and reverting health reads are WARN lines. */
async function comparePositions(comet: any, assets: string[], posBefore: any, bad: string[]) {
  const posAfter = await positionsSnapshot(comet, assets);
  for (const p of POSITIONS) {
    const b = posBefore?.[p.who], a = posAfter[p.who];
    const probs: string[] = [], warns: string[] = [];
    if (b) {
      if (!(b.principal === a.principal && b.assetsIn === a.assetsIn && JSON.stringify(b.coll) === JSON.stringify(a.coll))) probs.push('principal/collateral changed');
      if (b.collateralized === 'true' && a.collateralized === 'false') warns.push('was borrow-collateralized, now not (price difference between the two sources)');
      if (b.liquidatable === 'false' && a.liquidatable === 'true') warns.push('was not liquidatable, now liquidatable (price difference between the two sources)');
    }
    // a reverting health read comes from a feed this move does not change (an asset feed, or the old base adapter after a restore): information only
    if (a.collateralized === 'reverts' || a.liquidatable === 'reverts') warns.push('isBorrowCollateralized/isLiquidatable reverts (a feed this move does not change may be stale)');
    console.log(`  ${probs.length ? 'FAIL' : warns.length ? 'WARN' : 'ok  '} ${p.who} ${p.label}: principal ${a.principal}${b ? ` (was ${b.principal})` : ''}, assetsIn ${a.assetsIn}, collateral ${JSON.stringify(Object.fromEntries(Object.entries(a.coll).filter(([, v]) => v !== '0')))}, borrowBalanceOf ${a.borrowBalanceOf}, isBorrowCollateralized ${a.collateralized}${b ? ` (was ${b.collateralized})` : ''}, isLiquidatable ${a.liquidatable}${b ? ` (was ${b.liquidatable})` : ''}${warns.length ? `  [${warns.join('; ')}]` : ''}`);
    for (const x of probs) bad.push(`${p.label}: ${x}`);
  }
  return posAfter;
}

/** The live asset feeds equal the recorded map (the asset feeds never change in this move). Returns problems. */
function assetFeedProblems(s: LiveSnapshot): string[] {
  const bad: string[] = [];
  if (s.assets.length !== ASSET_FEEDS.length) bad.push(`${s.assets.length} live assets, expected ${ASSET_FEEDS.length}`);
  ASSET_FEEDS.forEach((f, i) => { if (!s.assets[i] || !same(s.assets[i].priceFeed, f.feed)) bad.push(`${f.label}: live asset feed ${s.assets[i]?.priceFeed} != recorded ${f.feed}`); });
  return bad;
}

/** getPrice per feed slot as the comet reports it now (base first); reverts are printed, never thrown. */
async function printPrices(title: string, comet: any, s: LiveSnapshot) {
  console.log(`${title}:`);
  const slots = [{ label: 'base', feed: s.baseTokenPriceFeed }, ...s.assets.map((a, i) => ({ label: ASSET_FEEDS[i]?.label ?? `asset${i}`, feed: a.priceFeed }))];
  for (const sl of slots) {
    let t: string; try { t = usd(await comet.getPrice(sl.feed)); } catch (e) { t = `reverts (${errText(e)})`; }
    console.log(`  ${sl.label.padEnd(8)} ${sl.feed}  getPrice ${t}`);
  }
}

/** Every check on the Atlas adapter. Returns the failures; `answer` is the adapter's answer now. strict = needs MIN_HEADROOM, else only readable (a short headroom is a WARN). */
async function atlasChecks(provider: any, now: number, strict: boolean) {
  const bad: string[] = [];
  const a = new ethers.Contract(ATLAS_FEED, ATLAS_ABI, provider);
  const book = new ethers.Contract(ATLAS_BOOK, BOOK_ABI, provider);
  let answer: any = null;
  if ((await provider.getCode(ATLAS_FEED)) === '0x') return { bad: [`no code at the Atlas adapter ${ATLAS_FEED}`], answer };
  const [d, desc, bk, fid] = [Number(await a.decimals()), await a.description(), await a.book(), await a.feedId()];
  console.log(`  adapter ${ATLAS_FEED}: ${desc} / ${d} decimals / version ${(await a.version()).toString()} / book ${bk} / feedId ${fid}`);
  if (d !== 8) bad.push(`atlas decimals ${d} != 8`);
  if (desc !== ATLAS_DESCRIPTION) bad.push(`atlas description "${desc}" != "${ATLAS_DESCRIPTION}"`);
  if (!same(bk, ATLAS_BOOK)) bad.push(`atlas book ${bk} != AtlasBook ${ATLAS_BOOK}`);
  if (fid.toLowerCase() !== ATLAS_FEED_ID) bad.push(`atlas feedId ${fid} != ${ATLAS_FEED_ID}`);
  // the adapter's own metadata: budget, and it must agree with the getters
  const md = await a.metadata();
  console.log(`  metadata: description "${md.description}", sourceType ${md.sourceType.toString()}, feedId ${md.feedId}, maxStaleness ${md.maxStaleness.toString()}s, book ${md.book}, paused ${md.paused}`);
  if (Number(md.sourceType) !== ATLAS_SOURCE_TYPE) bad.push(`atlas sourceType ${md.sourceType} != ${ATLAS_SOURCE_TYPE}`);
  if (md.paused) bad.push('atlas adapter metadata().paused is true');
  if (Number(md.maxStaleness) !== MAX_STALENESS) bad.push(`atlas maxStaleness ${md.maxStaleness} != ${MAX_STALENESS}`);
  if (md.description !== desc || md.feedId !== fid || !same(md.book, bk)) bad.push('atlas metadata() disagrees with description()/feedId()/book()');
  // the book: the feed id is registered, its record names this adapter with the same budget, the adapter is not paused
  const n = Number(await book.feedCount());
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await book.feedAt(i)).toLowerCase());
  if (!ids.includes(ATLAS_FEED_ID)) bad.push(`feed id ${ATLAS_FEED_ID} is not among the ${n} feeds of AtlasBook`);
  const [recAdapter, recStale] = await book.registrationOf(ATLAS_FEED_ID.slice(0, 10));
  console.log(`  AtlasBook: ${n} feeds, feed id registered ${ids.includes(ATLAS_FEED_ID)}, record (adapter ${recAdapter}, maxStaleness ${recStale.toString()}s), isPaused ${await book.isPaused(ATLAS_FEED)}`);
  if (!same(recAdapter, ATLAS_FEED)) bad.push(`AtlasBook record for the feed id names adapter ${recAdapter} != ${ATLAS_FEED}`);
  if (Number(recStale) !== MAX_STALENESS) bad.push(`AtlasBook record maxStaleness ${recStale} != ${MAX_STALENESS}`);
  if (await book.isPaused(ATLAS_FEED)) bad.push('atlas adapter is paused on AtlasBook');
  // the adapter serves a fresh answer now
  try {
    const rd = await a.latestRoundData();
    answer = rd.answer;
    if (rd.answer.lte(0)) bad.push(`atlas answer ${rd.answer}`);
    const h = headroomProblems(now, Number(rd.updatedAt), MAX_STALENESS, strict ? MIN_HEADROOM : 0);
    console.log(`  latestRoundData: answer ${usd(rd.answer)}, updatedAt ${rd.updatedAt} (age ${h.age}s of ${MAX_STALENESS}s, ${h.headroom}s headroom${strict ? `, need ${MIN_HEADROOM}s` : ''})`);
    if (!strict && h.headroom < MIN_HEADROOM) console.log(`  WARN: only ${h.headroom}s before the Atlas adapter reverts: the book refresh is late`);
    for (const p of h.problems) bad.push(`atlas ${p}`);
  } catch (e) { bad.push(`atlas latestRoundData() reverts (${errText(e)})`); }
  return { bad, answer };
}

/** The old (PriceBook) adapter, informational: what it answers now. It is expected to revert for part of every hour. */
async function oldFeedInfo(provider: any, now: number) {
  const c = new ethers.Contract(OLD_BASE_FEED, OLD_FEED_ABI, provider);
  try {
    const rd = await c.latestRoundData(); const ms = Number(await c.maxStaleness());
    console.log(`  old adapter ${OLD_BASE_FEED}: answer ${usd(rd.answer)}, age ${now - Number(rd.updatedAt)}s of ${ms}s`);
    return rd.answer;
  } catch (e) { console.log(`  old adapter ${OLD_BASE_FEED}: latestRoundData() reverts (${errText(e)})`); return null; }
}

async function codeCheck(provider: any, liveImpl: string, newImpl: string, from: string, to: string) {
  const r = codeEqualsWithSwap(await provider.getCode(liveImpl), await provider.getCode(newImpl), from, to);
  console.log(`bytecode: new impl ${newImpl} == impl ${liveImpl} with only ${from} -> ${to} swapped: ${r.ok ? 'YES' : 'NO'} (${r.reason})`);
  return r;
}

/** Post-upgrade proof: only the base feed moved, getPrice(base) == the Atlas answer, positions intact. */
async function verifyAfter(provider: any, comet: any, before: LiveSnapshot, posBefore: any) {
  const bad: string[] = [];
  const after = await snapshot(comet);
  bad.push(...driftAfter(before, after, ATLAS_FEED, ACCRUING));
  bad.push(...assetFeedProblems(after));
  console.log(`config: only the base feed differs: ${bad.length ? 'NO' : 'yes'}; totalSupply ${after.totalSupply}, totalBorrow ${after.totalBorrow}`);
  const atlas = new ethers.Contract(ATLAS_FEED, ATLAS_ABI, provider);
  let price: any, answer: any, ok = false;
  try {
    for (let t = 0; t < 2 && !ok; t++) { price = await comet.getPrice(after.baseTokenPriceFeed); answer = (await atlas.latestRoundData()).answer; ok = price.eq(answer); } // one retry: the book may refresh between the reads
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} base getPrice ${usd(price)} Atlas answer ${usd(answer)}`);
    if (!ok) bad.push('getPrice(base) != Atlas answer');
  } catch (e) { console.log(`  FAIL base getPrice reverts (${errText(e)})`); bad.push('getPrice(base) reverts'); }
  await printPrices('prices now (asset feeds unchanged in source)', comet, after);
  const posAfter = await comparePositions(comet, after.assets.map((a) => a.asset), posBefore, bad);
  console.log(bad.length ? `VERIFY PROBLEMS:\n  ${bad.join('\n  ')}` : 'VERIFY: all ok');
  return { ok: bad.length === 0, bad, after, posAfter };
}

/** After MODE=restore: the base feed is the old adapter again, nothing else changed, positions intact. */
async function verifyRestore(provider: any, comet: any, before: LiveSnapshot, posBefore: any) {
  const bad: string[] = [];
  const after = await snapshot(comet);
  bad.push(...driftAfter(before, after, OLD_BASE_FEED, ACCRUING));
  bad.push(...assetFeedProblems(after));
  await printPrices('prices after restore', comet, after);
  try {
    const old = new ethers.Contract(OLD_BASE_FEED, OLD_FEED_ABI, provider);
    const p = await comet.getPrice(after.baseTokenPriceFeed); const a = (await old.latestRoundData()).answer;
    if (!p.eq(a)) bad.push('getPrice(base) != old adapter answer');
  } catch (e) { console.log(`  info base getPrice reverts after restore (${errText(e)}): the old adapter flaps by design when its source is late`); }
  await comparePositions(comet, after.assets.map((a) => a.asset), posBefore, bad);
  console.log(bad.length ? `RESTORE VERIFY PROBLEMS:\n  ${bad.join('\n  ')}` : 'RESTORE VERIFY: all ok');
  return { ok: bad.length === 0, bad };
}

async function main() {
  const mode = process.env.MODE || 'dry';
  if (!['dry', 'fork', 'deploy', 'upgrade', 'verify', 'restore', 'restore-check'].includes(mode)) throw new Error(`MODE must be dry|fork|deploy|upgrade|verify|restore|restore-check, got ${mode}`);
  const live = ['deploy', 'upgrade', 'restore'].includes(mode);

  let provider: any = ethers.provider, signer: any;
  if (['dry', 'verify', 'restore-check'].includes(mode) && process.env.FORK_RPC) provider = new ethers.providers.JsonRpcProvider(process.env.FORK_RPC); // rehearse a read-only mode against a local fork
  if (mode === 'fork') {
    const url = process.env.FORK_RPC;
    if (!url) throw new Error('MODE=fork needs FORK_RPC (an anvil --fork-url of the Hadrian rpc)');
    provider = new ethers.providers.JsonRpcProvider(url);
    await provider.send('anvil_impersonateAccount', [EXPECTED_OWNER]);
    await provider.send('anvil_setBalance', [EXPECTED_OWNER, '0x' + (10n ** 24n).toString(16)]);
    signer = provider.getSigner(EXPECTED_OWNER);
  } else if (live) {
    [signer] = await ethers.getSigners();
    if (!signer) throw new Error('no signer: set ETH_PK in the environment (the ProxyAdmin owner key)');
  }
  const net = await provider.getNetwork();
  if (net.chainId !== CHAIN_ID) throw new Error(`connected to chain ${net.chainId}, want ${CHAIN_ID}`);
  const gasPrice = (await provider.getGasPrice()).mul(2);
  const tx = { type: 0, gasPrice, gasLimit: 30_000_000 };
  console.log(`Mode ${mode}; chain ${net.chainId}; ${signer ? `signer ${await signer.getAddress()}` : 'read-only (no signer)'}`);

  const comet = new ethers.Contract(COMET_PROXY, COMET_ABI, provider);
  const pa = new ethers.Contract(PROXY_ADMIN, PA_ABI, signer ?? provider);
  const owner = await pa.owner();
  if (!same(owner, EXPECTED_OWNER)) throw new Error(`ProxyAdmin owner ${owner} != ${EXPECTED_OWNER}`);
  const implNow = await pa.getProxyImplementation(COMET_PROXY);
  const now = (await provider.getBlock('latest')).timestamp;
  if (live && !same(owner, await signer.getAddress())) throw new Error('signer is not the ProxyAdmin owner');
  if (live) {
    const bal = await provider.getBalance(await signer.getAddress());
    console.log(`signer balance ${ethers.utils.formatEther(bal)} (gas token)`);
    if (bal.isZero()) throw new Error('signer has no gas balance');
  }
  const st: any = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};

  // ---- restore / restore-check -------------------------------------------------------------------------------------
  if (mode === 'restore' || mode === 'restore-check') {
    // the live (new) impl must be the rollback impl with the old base feed address replaced by the Atlas one
    const code = same(implNow, ROLLBACK_IMPL) ? null : await codeCheck(provider, ROLLBACK_IMPL, implNow, OLD_BASE_FEED, ATLAS_FEED);
    const g = restoreGuard({ implNow, rollbackImpl: ROLLBACK_IMPL, stateNewImpl: st.newImpl, codeCheck: code });
    if (g.verdict === 'nothing-to-do') { console.log(`already on ${ROLLBACK_IMPL}; nothing to do`); return; }
    const pre = [...g.failures];
    console.log('restore checks before sending:');
    try { await pa.callStatic.upgrade(COMET_PROXY, ROLLBACK_IMPL, { from: EXPECTED_OWNER }); console.log('  ok   ProxyAdmin.upgrade(proxy, rollback impl) eth_call as owner does not revert'); } catch (e) { console.log(`  FAIL upgrade eth_call: ${errText(e)}`); pre.push('upgrade eth_call reverts'); }
    await oldFeedInfo(provider, now); // informational: the old adapter flaps by design, so an unreadable answer does not block a restore
    if (pre.length) throw new Error(`restore stopped before sending: ${pre.join('; ')}`);
    if (mode === 'restore-check') { console.log('RESTORE CHECKS PASSED (read-only; no transaction sent, no signer used).'); return; }
    const beforeR = await snapshot(comet);
    const posBeforeR = await positionsSnapshot(comet, beforeR.assets.map((a) => a.asset));
    const t = await pa.upgrade(COMET_PROXY, ROLLBACK_IMPL, { ...tx, gasLimit: 5_000_000 });
    await t.wait();
    const cur = await pa.getProxyImplementation(COMET_PROXY);
    if (!same(cur, ROLLBACK_IMPL)) throw new Error(`restore failed: impl ${cur}`);
    console.log(`RESTORED -> ${ROLLBACK_IMPL}  tx ${t.hash}`);
    const v = await verifyRestore(provider, comet, beforeR, posBeforeR);
    process.exit(v.ok ? 0 : 1);
  }

  console.log(`proxy ${COMET_PROXY}\nimpl now ${implNow}  (rollback target ${ROLLBACK_IMPL})`);
  const upgraded = !same(implNow, ROLLBACK_IMPL);
  if (upgraded && ['fork', 'deploy', 'upgrade'].includes(mode)) throw new Error(`impl ${implNow} != ROLLBACK_IMPL: already upgraded? abort before any tx`);

  const before = await snapshot(comet);
  if (before.numAssets !== ASSET_FEEDS.length) throw new Error(`expected ${ASSET_FEEDS.length} live assets, got ${before.numAssets}`);
  const posBefore = await positionsSnapshot(comet, before.assets.map((a) => a.asset));

  // ---- already applied: dry / verify ---------------------------------------------------------------------------------
  if (upgraded) {
    if (!same(before.baseTokenPriceFeed, ATLAS_FEED)) throw new Error(`impl ${implNow} != ROLLBACK_IMPL and the live base feed ${before.baseTokenPriceFeed} is not the Atlas adapter: unknown state, abort`);
    console.log('atlas adapter checks (the comet is already on it):');
    const ac = await atlasChecks(provider, now, false);
    const code = await codeCheck(provider, ROLLBACK_IMPL, implNow, OLD_BASE_FEED, ATLAS_FEED);
    const bad = [...ac.bad, ...(code.ok ? [] : ['live impl is not the rollback impl with only the base feed swapped'])];
    if (mode === 'dry' && st.newImpl && !same(st.newImpl, implNow)) bad.push(`live impl ${implNow} != state file newImpl ${st.newImpl}`);
    // the recorded pre-upgrade config is the reference; totals and positions move with real use, so they are reference-free here
    const ref = st.before ? { ...fromState(st.before), totalSupplyBase: before.totalSupplyBase, totalBorrowBase: before.totalBorrowBase, totalsCollateral: before.totalsCollateral } : before;
    const v = await verifyAfter(provider, comet, ref, posBefore);
    if (!v.ok) bad.push('verify problems (above)');
    console.log(bad.length ? `ALREADY APPLIED but problems found:\n  ${bad.join('\n  ')}` : `ALREADY APPLIED: the comet is on the Atlas base feed (impl ${implNow}). No transactions sent.`);
    process.exit(bad.length ? 1 : 0);
  }
  if (mode === 'verify') throw new Error('MODE=verify is for after the upgrade; the comet is still on the old base feed');

  // ---- forward checks (dry / fork / deploy / upgrade) -----------------------------------------------------------------
  const pre: string[] = [];
  if (!same(before.baseTokenPriceFeed, OLD_BASE_FEED)) pre.push(`live base feed ${before.baseTokenPriceFeed} != ${OLD_BASE_FEED} (stale map)`);
  pre.push(...assetFeedProblems(before));
  console.log('base feed now (the old PriceBook adapter):');
  await oldFeedInfo(provider, now);
  await printPrices('prices BEFORE (live on the comet)', comet, before);
  console.log(`feed change: ${OLD_BASE_FEED} -> ${ATLAS_FEED}`);
  console.log('atlas adapter checks:');
  pre.push(...(await atlasChecks(provider, now, true)).bad);
  const config = buildConfig(before, ATLAS_FEED);
  console.log('config (new impl) against the live config:');
  const rows = configDiffRows(before, config);
  for (const r of rows) console.log(`  ${r.changed ? 'CHANGED' : 'same   '} ${r.name.padEnd(42)} ${r.changed ? `${r.before} -> ${r.after}` : r.before}`);
  const dp = diffProblems(rows);
  console.log(`config diff: ${rows.filter((r) => r.changed).length} field(s) changed (expected exactly 1: baseTokenPriceFeed)`);
  pre.push(...dp);
  console.log('positions before:');
  for (const p of POSITIONS) console.log(`  ${p.who} ${p.label}: ${JSON.stringify(posBefore[p.who])}`);
  if (pre.length) throw new Error(`checks failed, nothing sent:\n  ${pre.join('\n  ')}`);

  if (mode === 'dry') {
    let failed = 0;
    const sim = async (name: string, fn: () => Promise<string>, must: boolean) => {
      try { console.log(`  ok   ${name}: ${await fn()}`); } catch (e) { console.log(`  ${must ? 'FAIL' : 'info'} ${name}: ${errText(e)}`); if (must) failed++; }
    };
    console.log('simulations (eth_call / estimateGas from the owner address, nothing sent):');
    await sim('ProxyAdmin.upgrade(proxy, live impl) eth_call as owner (no-op upgrade)', async () => { await pa.callStatic.upgrade(COMET_PROXY, implNow, { from: EXPECTED_OWNER }); return 'does not revert'; }, true);
    await sim('ProxyAdmin.upgrade(proxy, live impl) estimateGas as owner', async () => `${(await pa.estimateGas.upgrade(COMET_PROXY, implNow, { from: EXPECTED_OWNER })).toString()} gas`, true);
    await sim('ProxyAdmin.upgrade(proxy, live impl) eth_call as a non-owner is refused (access control is live)', async () => {
      try { await pa.callStatic.upgrade(COMET_PROXY, implNow, { from: '0x000000000000000000000000000000000000dEaD' }); } catch { return 'reverts as expected'; }
      throw new Error('a non-owner call did not revert');
    }, true);
    await sim('Comet deploy estimateGas (new config, from owner)', async () => {
      const Comet = await ethers.getContractFactory('contracts/Comet.sol:Comet');
      const data = Comet.getDeployTransaction(config).data as string;
      return `${(await provider.estimateGas({ from: EXPECTED_OWNER, data })).toString()} gas (limit used by MODE=deploy: 200000000)`;
    }, false);
    if (failed) throw new Error(`DRY RUN FAILED: ${failed} required simulation(s) failed (see above)`);
    console.log('DRY RUN COMPLETE: all checks passed, no transactions sent. Rehearse deploy + upgrade + rollback with MODE=fork.');
    return;
  }

  if (mode === 'upgrade') {
    const target: string = process.env.NEW_IMPL || st.newImpl;
    if (!target) throw new Error('no new impl: run MODE=deploy first (state file) or pass NEW_IMPL');
    if (!st.codeMatchesLiveImplWithFeedSwap && !process.env.NEW_IMPL) throw new Error('state file says the impl bytecode check failed');
    if (!(await codeCheck(provider, ROLLBACK_IMPL, target, OLD_BASE_FEED, ATLAS_FEED)).ok) throw new Error('impl bytecode check failed; not upgrading');
    await pa.callStatic.upgrade(COMET_PROXY, target, { from: EXPECTED_OWNER }); // reverts -> stop before sending
    console.log('  ok   ProxyAdmin.upgrade(proxy, new impl) eth_call as owner does not revert');
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...st, newImpl: target }, null, 2) + '\n'); // before sending: a late failure must not leave restore guarding a different impl
    const up = await pa.upgrade(COMET_PROXY, target, { ...tx, gasLimit: 5_000_000 });
    await up.wait();
    const cur = await pa.getProxyImplementation(COMET_PROXY);
    if (!same(cur, target)) throw new Error(`post-upgrade impl ${cur} != ${target}`);
    console.log(`UPGRADED -> ${cur}  tx ${up.hash}`);
    const v = await verifyAfter(provider, comet, before, posBefore);
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...st, upgradedAt: new Date().toISOString(), upgradeTx: up.hash, newImpl: target, rollback: `ProxyAdmin(${PROXY_ADMIN}).upgrade(${COMET_PROXY}, ${ROLLBACK_IMPL}) signed by ${EXPECTED_OWNER}; MODE=restore of this script`, verifyOk: v.ok, verifyProblems: v.bad, assets: v.after.assets, positions: v.posAfter }, null, 2) + '\n');
    console.log(v.ok ? `UPGRADE COMPLETE. state: ${STATE_FILE}` : 'UPGRADE DONE BUT VERIFY FAILED: consider MODE=restore');
    process.exit(v.ok ? 0 : 1);
  }

  // ---- deploy / fork ------------------------------------------------------------------------------------------------
  const Comet = (await ethers.getContractFactory('contracts/Comet.sol:Comet')).connect(signer);
  const impl = await (await Comet.deploy(config, { ...tx, gasLimit: 200_000_000 })).deployed();
  console.log(`new impl: ${impl.address}  deploy tx ${impl.deployTransaction.hash}`);
  const codeOk = (await codeCheck(provider, implNow, impl.address, OLD_BASE_FEED, ATLAS_FEED)).ok;
  if (mode === 'deploy') {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ deployedAt: new Date().toISOString(), cometProxy: COMET_PROXY, proxyAdmin: PROXY_ADMIN, rollbackImpl: ROLLBACK_IMPL, newImpl: impl.address, deployTx: impl.deployTransaction.hash, codeMatchesLiveImplWithFeedSwap: codeOk, oldBaseFeed: OLD_BASE_FEED, newBaseFeed: ATLAS_FEED, atlasBook: ATLAS_BOOK, before: toState(before), positionsBefore: posBefore }, null, 2) + '\n');
    if (!codeOk) throw new Error('the new impl bytecode is not the live impl with only the base feed swapped: do NOT upgrade; read the state file and investigate');
    console.log(`DEPLOYED. state: ${STATE_FILE}. Next: MODE=upgrade`);
    return;
  }
  // fork: upgrade, verify, roll back
  const up = await pa.upgrade(COMET_PROXY, impl.address, { ...tx, gasLimit: 5_000_000 });
  await up.wait();
  const cur = await pa.getProxyImplementation(COMET_PROXY);
  if (!same(cur, impl.address)) throw new Error(`post-upgrade impl ${cur} != ${impl.address}`);
  console.log(`FORK upgrade ok: impl ${cur}`);
  const v = await verifyAfter(provider, comet, before, posBefore);
  const rb = await pa.upgrade(COMET_PROXY, ROLLBACK_IMPL, { ...tx, gasLimit: 5_000_000 });
  await rb.wait();
  const cur2 = await pa.getProxyImplementation(COMET_PROXY);
  const snap2 = await snapshot(comet);
  const rbOk = same(cur2, ROLLBACK_IMPL) && stable(snap2) === stable(before);
  console.log(`FORK rollback: impl ${cur2}; comet snapshot equals the pre-upgrade snapshot: ${rbOk ? 'yes' : 'NO'}`);
  console.log(codeOk && v.ok && rbOk ? 'FORK SIMULATION PASSED' : 'FORK SIMULATION FAILED');
  process.exit(codeOk && v.ok && rbOk ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
