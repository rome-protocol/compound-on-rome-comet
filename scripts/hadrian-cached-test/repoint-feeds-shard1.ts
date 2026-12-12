// Repoint the Hadrian comet (proxy 0x642fF1b5...) from the Pyth shard-0 PriceBook adapters to the shard-1 adapters
// (shard 0 went stale on 2026-11-17). Five feeds change: base USDC, wETH, wSOL, wBTC, wJitoSOL. The mSOL, JUP and BONK
// slots keep their current (soon paused) adapters: no shard-1 source exists and nobody holds them. Nothing else changes.
// Same pattern as repoint-feeds-3600s.ts (2026-10-18): the comet has no Configurator, so a feed change = a new Comet impl
// whose config is the live config with only those feed fields swapped, then ProxyAdmin.upgrade (owner only).
//
// The shard-1 JitoSOL adapter does not exist until registerFeed(JitoSOL shard-1 account) has run on the PriceBook, so its
// address is read at run time with book.adapterOf(JITOSOL_SOURCE); the script stops if it is not registered yet.
//
// Rollback = ProxyAdmin.upgrade(proxy, ROLLBACK_IMPL) with ROLLBACK_IMPL = the impl live before this move (read from the
// proxy at run time and asserted equal to the recorded address below): MODE=restore.
//
// Modes (all read-only except deploy, upgrade, restore):
//   MODE=dry      NO signer, NO transaction. Live read-only report: owner/impl/feeds before, the new-adapter checks, the config
//                 diff (only the 5 feeds), positions, and the simulations that exist on Rome: ProxyAdmin.upgrade as an eth_call +
//                 estimateGas from the owner address (a no-op upgrade to the live impl: proves the owner path and the ABI), and
//                 an estimateGas of the Comet deploy when the contract is compiled (informational: Rome may not simulate
//                 creations). If the comet is already on the target feeds it prints ALREADY APPLIED and runs the read-only
//                 verify instead. Any failed check exits non-zero. Use MODE=fork for a full deploy + upgrade + rollback rehearsal.
//   MODE=fork     FORK_RPC=http://127.0.0.1:8545 (anvil --fork-url <hadrian rpc>): impersonates the ProxyAdmin owner, deploys the
//                 impl, checks its bytecode against the live impl, upgrades, runs the full verify, then rolls back and checks.
//   MODE=deploy   LIVE: deploys the new impl only (owner key), checks its bytecode, records it in the state file.
//   MODE=upgrade  LIVE: ProxyAdmin.upgrade to the impl in the state file (or NEW_IMPL), then the full verify, state file written.
//   MODE=verify   LIVE read-only: the post-upgrade verify (prices == book answers, positions intact).
//   MODE=restore-check  read-only, NO signer: runs exactly the pre-send checks of MODE=restore and stops (exit 0 = restore would send).
//   MODE=restore  LIVE: ProxyAdmin.upgrade back to ROLLBACK_IMPL. Before sending (stops, non-zero, no tx on any failure): the live impl must equal the shard-1 impl
//                 0x49534D7b... (state file newImpl) and equal ROLLBACK_IMPL with only the feed addresses swapped (bytecode check); upgrade eth_call as owner, latestRoundData() of each changed slot's old feed (headroom printed). After: AFTER feeds
//                 table, live feeds == old map, getPrice == book for held slots, config and positions intact; non-zero exit on any failure.
// State on 2026-12-11: this move was executed on 2026-11-18 15:55 UTC (upgrade tx 0x270de715e568fd87cc91d4ceb20c467604fa79330728f5b685fbf10037c5762e,
// signed by the owner; impl 0x49534D7ba3D392A8C0BD75e91A35666E833B8Ec8 = the rollback impl with the 5 feed addresses swapped) and rolled back on
// 2026-12-11 12:07 UTC by MODE=restore (tx 0xfaa84ebc2757cfcaed5ce7836a0a60e8c0484e7716146935e28f9512fd8e3d3c, block 531897777) after the shard-1 Pyth source
// stopped updating. The live impl is ROLLBACK_IMPL again, so the impl check no longer blocks deploy/upgrade/fork: do not run them. MODE=restore and
// MODE=restore-check report nothing to do.
// Checks before any send: chain id, owner, impl == ROLLBACK_IMPL, every new adapter registered (adapterOf == accountOfAdapter), 8 decimals, description, source,
// book, not paused, maxStaleness 3600, latestRoundData() readable, book entry fresh with MIN_HEADROOM seconds left, the live feed map equals the recorded old map,
// the config diff is exactly the 5 feeds, the deployed bytecode equals the live impl with only the feed addresses swapped, and an eth_call of the upgrade does not
// revert. After the upgrade: getPrice of every changed feed equals the book answer, nothing else on the comet changed, positions intact. Any failure exits non-zero.
// Signer (live modes only): the ProxyAdmin owner 0x1f4946Be340F06c46A50E65084790968aBcc48F6 = the Hadrian infra deployer; its key lives in a local key file kept outside the repo
// ({address, privateKey}); pass it as ETH_PK from that file, never on a command line or in a log.
// Run: ETH_PK=... (live modes only; the owner key, never printed) ETHERSCAN_KEY=stub SNOWTRACE_KEY=stub MAINNET_QUICKNODE_LINK=stub \
//   UNICHAIN_QUICKNODE_LINK=stub LINEA_QUICKNODE_LINK=stub MODE=dry npx hardhat run scripts/hadrian-cached-test/repoint-feeds-shard1.ts --network hadrian

import { ethers } from 'hardhat';
import * as fs from 'fs';
import * as path from 'path';

const COMET_PROXY = '0x642fF1b5983FcDB9eA565B9FF56ac41c0c36d218';
const PROXY_ADMIN = '0xaC1ED2Ac07D764f9Bd52FcF8D52610E7970F5eE7';
const ROLLBACK_IMPL = '0x42D889e2035340EE99f617a55294C6563850c875'; // live since the 2026-10-18 3600 s repoint (#61); rollback target
const SHARD1_IMPL = '0x49534D7ba3D392A8C0BD75e91A35666E833B8Ec8'; // live 2026-11-18 to 2026-12-11 (the shard-1 feeds); the only impl MODE=restore may replace
const EXPECTED_OWNER = '0x1f4946Be340F06c46A50E65084790968aBcc48F6';
const BOOK = '0xaC3d80043ead56fcf94Db4574a69eE0975F7A63F';
const STATE_FILE = path.join('scripts', 'hadrian-cached-test', 'state-comet-feeds-shard1.json');
const SECONDS_PER_YEAR = 31_536_000;
const MAX_STALENESS = 3600;
const MIN_HEADROOM = 600; // a new adapter must still have this many seconds before it reverts, else stop (the comet would flap within minutes)

// Live feed order of the comet: base, then asset offsets 0..6. `old` is asserted against the live read, `next` against the book.
// `src` = the shard-1 Pyth push account (bytes32) whose PriceBook adapter `next` is (asserted against adapterOf(src) by the forward modes).
// The restore path uses this table as a pure old->next map and never reads a shard-1 adapter.
const FEEDS: { label: string, pair: string, old: string, next: string | null, src: string | null }[] = [
  { label: 'base', pair: 'USDC/USD', old: '0x889c1d9f2dD8f5FcE75E260E884A2919e16dbBd5', next: '0x31Dd9ac299F61338A3df20D8e280a82d7315FDde', src: '0x76f3408cca63f4229070c2ed89157f14574b82e2d2bca8ce0474fcd02cffb235' },
  { label: 'wETH', pair: 'ETH/USD', old: '0xe765b1aa15046ff217Bd2e8824986F46037bB36f', next: '0x154042874D9f91fb337a3eDa816ae0DB05F47027', src: '0x32f4a70d35806b1cffeae9df942477c7c298ba1a79087b4ce322e40ce3564492' },
  { label: 'wSOL', pair: 'SOL/USD', old: '0x173fe9b24c667827Da8Dd8B8e5aD23fd0e76f8bd', next: '0x4f0F022cC3813D1FCB24Acc4E8A2E17bB71f6329', src: '0x016eeafecd8385b4b39e8425c537a4e0fb52ba958f2739e93b4d551a78e67f95' },
  { label: 'wBTC', pair: 'BTC/USD', old: '0xD656B135327a5c4A835818340e8b0B51880DDC77', next: '0x7f05e2e2Bb4C4cA046368a0B929176682D14a06A', src: '0xa97b1dde101d6b497e3f3ca77b314169d8cbcb258ae3e75c602252a7a4e103fa' },
  { label: 'wJitoSOL', pair: 'JITOSOL/USD', old: '0xDde3A7d1EB7828F7183f8fA1D3B1FcF89757606F', next: '0xcD6F7885d82E5Bb73d35132A8a2Db9c04b92d19a', src: '0x789cebbee9d8e7b42d44f6ac33be9bb3e86180900a45dc6550e502422c26d2b7' },
  // unchanged slots (asserted live, never swapped): mSOL, JUP, BONK
  { label: 'wmSOL', pair: 'MSOL/USD', old: '0x1016dDc9A4DeC29A4C1F639B4F9e7F2E09Af7143', next: '0x1016dDc9A4DeC29A4C1F639B4F9e7F2E09Af7143', src: null },
  { label: 'wJUP', pair: 'JUP/USD', old: '0xe0113dc3Da2452d99Ffe1187018F62644a538D37', next: '0xe0113dc3Da2452d99Ffe1187018F62644a538D37', src: null },
  { label: 'wBONK', pair: 'BONK/USD', old: '0x1ec7e20d8fde7f2a085c57DDC09Df4A82eB5e4BF', next: '0x1ec7e20d8fde7f2a085c57DDC09Df4A82eB5e4BF', src: null },
];
const CHANGED = 5; // FEEDS[0..4]

// Live positions to prove intact (found from the comet's events 2026-11-18): 10 wBTC + base supply; 1 SOL + base supply; 1 SOL + 40 USDC borrow.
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
const FEED_ABI = [
  'function decimals() view returns (uint8)', 'function description() view returns (string)', 'function sourceAccount() view returns (bytes32)', 'function book() view returns (address)',
  'function maxStaleness() view returns (uint256)',
  'function latestRoundData() view returns (uint80 roundId,int256 answer,uint256 startedAt,uint256 updatedAt,uint80 answeredInRound)',
];
const BOOK_ABI = [
  'function adapterOf(bytes32) view returns (address)',
  'function accountOfAdapter(address) view returns (bytes32)',
  'function isPaused(address) view returns (bool)',
  'function entryOf(bytes32) view returns (int256 answer, uint64 publishTime, uint64 cachedAt, uint8 status)',
];

// totalSupply() and totalBorrow() accrue interest with the block time: not part of a drift comparison (the stored totalSupplyBase/totalBorrowBase are)
const ACCRUING = ['totalSupply', 'totalBorrow'];
const stable = (s: any) => JSON.stringify({ ...s, totalSupply: undefined, totalBorrow: undefined });
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const dec = (scale: any) => String(scale.toString()).length - 1; // scale = 10**decimals
const usd = (v: any) => `$${(Number(v.toString()) / 1e8).toFixed(4)}`;
const errText = (e: any) => String(e?.reason ?? e?.error?.message ?? e?.message ?? e).replace(/\s+/g, ' ').slice(0, 200);

async function snapshot(comet: any) {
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
  return s;
}

/** Print the comet's live feeds (base + 7 assets) with what getPrice returns for each; returns the live feed list. */
async function printLiveFeeds(title: string, comet: any, feeds: { label: string, pair: string }[]) {
  const n = Number(await comet.numAssets());
  const live: string[] = [await comet.baseTokenPriceFeed()];
  for (let i = 0; i < n; i++) live.push((await comet.getAssetInfo(i)).priceFeed);
  console.log(`${title}:`);
  for (let i = 0; i < live.length; i++) {
    let t = ''; try { t = usd(await comet.getPrice(live[i])); } catch (e) { t = `reverts (${errText(e)})`; }
    console.log(`  ${(feeds[i]?.label ?? `slot${i}`).padEnd(8)} ${(feeds[i]?.pair ?? '').padEnd(12)} ${live[i]}  getPrice ${t}`);
  }
  return live;
}

async function positionsSnapshot(comet: any, assets: string[]) {
  const out: Record<string, any> = {};
  for (const p of POSITIONS) {
    const ub = await comet.userBasic(p.who);
    const coll: Record<string, string> = {};
    for (const a of assets) coll[a] = (await comet.collateralBalanceOf(p.who, a)).toString();
    const flag = async (fn: string) => { try { return String(await comet[fn](p.who)); } catch { return 'reverts'; } }; // 'true' | 'false' | 'reverts' (a stale feed makes both revert)
    out[p.who] = { principal: ub.principal.toString(), assetsIn: Number(ub.assetsIn), coll, borrowBalanceOf: (await comet.borrowBalanceOf(p.who)).toString(), balanceOf: (await comet.balanceOf(p.who)).toString(), collateralized: await flag('isBorrowCollateralized'), liquidatable: await flag('isLiquidatable') };
  }
  return out;
}

/** Resolve the new feed list: the four known adapters are asserted against adapterOf(src), JitoSOL is read; every changed adapter is checked live. */
async function resolveFeeds(provider: any, book: any, now: number, stubs: Record<string, string> = {}, strict = true) {
  const feeds = FEEDS.map((f) => ({ ...f }));
  for (let i = 0; i < CHANGED; i++) {
    const f = feeds[i];
    const got: string = await book.adapterOf(f.src);
    if (got === ethers.constants.AddressZero && stubs[f.label]) { // MODE=fork only: registerFeed needs the Solana precompiles an anvil fork lacks
      f.next = stubs[f.label]; (f as any).stub = true;
      console.log(`  ${f.label.padEnd(8)} ${f.pair.padEnd(12)} ${f.old} -> ${f.next}  (FORK STAND-IN: the shard-1 feed is not registered yet)`);
      continue;
    }
    if (got === ethers.constants.AddressZero) throw new Error(`${f.label}: no adapter registered for source ${f.src} (register the shard-1 feed first)`);
    if (f.next && !same(got, f.next)) throw new Error(`${f.label}: adapterOf(src) ${got} != expected ${f.next}`);
    f.next = got;
    if (!same(await book.accountOfAdapter(got), f.src!)) throw new Error(`${f.label}: accountOfAdapter(${got}) != source`);
    const c = new ethers.Contract(got, FEED_ABI, provider);
    const [d, desc, src, bk] = [Number(await c.decimals()), await c.description(), await c.sourceAccount(), await c.book()];
    if (d !== 8 || desc !== f.pair || src !== f.src || !same(bk, BOOK)) throw new Error(`${f.label}: adapter ${got} is ${desc}/${d} dec src ${src} book ${bk}, expected ${f.pair}/8 src ${f.src} book ${BOOK}`);
    if (await book.isPaused(got)) throw new Error(`${f.label}: adapter ${got} is paused`);
    const e = await book.entryOf(f.src);
    const age = now - Number(e.publishTime);
    // strict (before any send): needs MIN_HEADROOM seconds left. Not strict (the comet is already on these feeds): only needs to be readable now, a short headroom is a WARNING.
    const maxAge = strict ? MAX_STALENESS - MIN_HEADROOM : MAX_STALENESS;
    if (!strict && age > MAX_STALENESS - MIN_HEADROOM && age <= MAX_STALENESS) console.log(`  WARN ${f.label}: book entry is ${age}s old, only ${MAX_STALENESS - age}s before the adapter reverts (maxStaleness ${MAX_STALENESS}s): the source pusher is late`);
    if (Number(e.status) !== 1 || e.answer.lte(0) || age < 0 || age > maxAge) throw new Error(`${f.label}: book entry status ${e.status} answer ${e.answer} age ${age}s (needs status 1, answer > 0, age <= ${maxAge}${strict ? ` = maxStaleness ${MAX_STALENESS} minus ${MIN_HEADROOM}s headroom` : ''})`);
    // the adapter itself must serve the price now (it reverts StalePriceFeed / AdapterPaused otherwise) and carry the expected budget
    const ms = Number(await c.maxStaleness());
    if (ms !== MAX_STALENESS) throw new Error(`${f.label}: adapter ${got} maxStaleness ${ms}s, expected ${MAX_STALENESS}s`);
    let rd: any;
    try { rd = await c.latestRoundData(); } catch (err) { throw new Error(`${f.label}: adapter ${got} latestRoundData() reverts (${errText(err)})`); }
    if (rd.answer.lte(0)) throw new Error(`${f.label}: adapter ${got} answer ${rd.answer}`);
    console.log(`  ${f.label.padEnd(8)} ${f.pair.padEnd(12)} ${f.old} -> ${got}  (adapter answer ${usd(rd.answer)}, book age ${age}s of ${MAX_STALENESS}s, ${MAX_STALENESS - age}s headroom)`);
  }
  for (let i = CHANGED; i < feeds.length; i++) console.log(`  ${feeds[i].label.padEnd(8)} ${feeds[i].pair.padEnd(12)} ${feeds[i].old} (unchanged)`);
  return feeds as { label: string, pair: string, old: string, next: string, src: string | null }[];
}

function buildConfig(before: any, feeds: { old: string, next: string }[]) {
  const nextOf = (old: string) => feeds.find((f) => same(f.old, old))!.next;
  const perYear = (k: string) => ethers.BigNumber.from(before[k]).mul(SECONDS_PER_YEAR);
  return {
    governor: before.governor, pauseGuardian: before.pauseGuardian, baseToken: before.baseToken,
    baseTokenPriceFeed: nextOf(before.baseTokenPriceFeed), extensionDelegate: before.extensionDelegate,
    supplyKink: before.supplyKink,
    supplyPerYearInterestRateSlopeLow: perYear('supplyPerSecondInterestRateSlopeLow'),
    supplyPerYearInterestRateSlopeHigh: perYear('supplyPerSecondInterestRateSlopeHigh'),
    supplyPerYearInterestRateBase: perYear('supplyPerSecondInterestRateBase'),
    borrowKink: before.borrowKink,
    borrowPerYearInterestRateSlopeLow: perYear('borrowPerSecondInterestRateSlopeLow'),
    borrowPerYearInterestRateSlopeHigh: perYear('borrowPerSecondInterestRateSlopeHigh'),
    borrowPerYearInterestRateBase: perYear('borrowPerSecondInterestRateBase'),
    storeFrontPriceFactor: before.storeFrontPriceFactor, trackingIndexScale: before.trackingIndexScale,
    baseTrackingSupplySpeed: before.baseTrackingSupplySpeed, baseTrackingBorrowSpeed: before.baseTrackingBorrowSpeed,
    baseMinForRewards: before.baseMinForRewards, baseBorrowMin: before.baseBorrowMin, targetReserves: before.targetReserves,
    assetConfigs: before.assets.map((a: any) => ({
      asset: a.asset, priceFeed: nextOf(a.priceFeed), decimals: dec(a.scale),
      borrowCollateralFactor: a.bcf, liquidateCollateralFactor: a.lcf, liquidationFactor: a.lf, supplyCap: a.cap,
    })),
  };
}

/** The config diff the new impl will have against the live comet, field by field. Returns the changed field names; only the 5 feeds may differ. */
function configDiff(before: any, config: any, feeds: { old: string, next: string }[]) {
  const changed: string[] = [];
  const row = (name: string, a: string, b: string) => { const d = a.toLowerCase() !== b.toLowerCase(); if (d) changed.push(name); console.log(`  ${d ? 'CHANGED' : 'same   '} ${name.padEnd(42)} ${d ? `${a} -> ${b}` : a}`); };
  for (const f of ADDR_FIELDS) row(f, before[f], config[f]);
  for (const f of ['supplyKink', 'borrowKink', 'storeFrontPriceFactor', 'trackingIndexScale', 'baseTrackingSupplySpeed', 'baseTrackingBorrowSpeed', 'baseMinForRewards', 'baseBorrowMin', 'targetReserves']) row(f, String(before[f]), String(config[f]));
  for (const f of ['supplyPerSecondInterestRateSlopeLow', 'supplyPerSecondInterestRateSlopeHigh', 'supplyPerSecondInterestRateBase', 'borrowPerSecondInterestRateSlopeLow', 'borrowPerSecondInterestRateSlopeHigh', 'borrowPerSecondInterestRateBase']) {
    const yearly = f.replace('PerSecond', 'PerYear');
    row(yearly, ethers.BigNumber.from(before[f]).mul(SECONDS_PER_YEAR).toString(), String(config[yearly]));
  }
  before.assets.forEach((a: any, i: number) => {
    const c = config.assetConfigs[i];
    const nm = `asset[${i}] ${a.asset}`;
    row(`${nm} priceFeed`, a.priceFeed, c.priceFeed);
    row(`${nm} decimals`, String(dec(a.scale)), String(c.decimals));
    row(`${nm} bcf`, a.bcf, String(c.borrowCollateralFactor));
    row(`${nm} lcf`, a.lcf, String(c.liquidateCollateralFactor));
    row(`${nm} lf`, a.lf, String(c.liquidationFactor));
    row(`${nm} supplyCap`, a.cap, String(c.supplyCap));
  });
  const allowed = new Set<string>(['baseTokenPriceFeed', ...before.assets.map((a: any, i: number) => `asset[${i}] ${a.asset} priceFeed`)]);
  const unexpected = changed.filter((c) => !allowed.has(c));
  const expectedChanged = feeds.filter((f) => !same(f.old, f.next)).length;
  console.log(`config diff: ${changed.length} fields changed (expected exactly ${expectedChanged}, all price feeds)`);
  if (unexpected.length || changed.length !== expectedChanged) throw new Error(`config diff is not only the feed swaps: ${unexpected.join('; ') || `${changed.length} changed`}`);
}

/** The runtime code of the new impl must equal the live impl's code with each swapped feed address replaced by its new address (immutables only). */
async function codeCheck(provider: any, oldImpl: string, newImpl: string, feeds: { old: string, next: string }[]) {
  const oldHex = (await provider.getCode(oldImpl)).toLowerCase();
  const newHex = (await provider.getCode(newImpl)).toLowerCase();
  let expect = oldHex;
  const swaps = feeds.filter((f) => !same(f.old, f.next));
  for (const f of swaps) expect = expect.split(f.old.slice(2).toLowerCase()).join('PLACEHOLDER' + f.next.slice(2).toLowerCase());
  expect = expect.split('PLACEHOLDER').join('');
  const ok = expect === newHex;
  console.log(`bytecode: live impl ${(oldHex.length - 2) / 2} bytes, new impl ${(newHex.length - 2) / 2} bytes; new == live with the ${swaps.length} feed addresses swapped: ${ok ? 'YES (byte-identical otherwise)' : 'NO'}`);
  if (!ok) {
    let n = 0; const m = Math.min(oldHex.length, newHex.length);
    for (let i = 2; i < m; i++) if (oldHex[i] !== newHex[i]) n++;
    console.log(`  differing hex chars: ${n} (a different compile of the same source also shows here)`);
  }
  return ok;
}

/** Positions after a change against before: principal/collateral untouched and the health reads not reverting are failures (pushed to `bad`); flag flips are WARN lines. */
async function comparePositions(comet: any, assets: string[], posBefore: any, bad: string[]) {
  const posAfter = await positionsSnapshot(comet, assets);
  for (const p of POSITIONS) {
    const b = posBefore[p.who], a = posAfter[p.who];
    // The health FLAGS are market-driven: the two sources differ by a fraction of a percent, which flips a position that sits on the borrow limit. That is a WARNING to read, not a script failure.
    const same_ = b.principal === a.principal && b.assetsIn === a.assetsIn && JSON.stringify(b.coll) === JSON.stringify(a.coll);
    const probs: string[] = [], warns: string[] = [];
    if (!same_) probs.push('principal/collateral changed');
    if (a.collateralized === 'reverts' || a.liquidatable === 'reverts') probs.push('isBorrowCollateralized/isLiquidatable reverts');
    if (b.collateralized === 'true' && a.collateralized === 'false') warns.push('was borrow-collateralized, now not (price difference between the two sources; position is at the borrow limit)');
    if (b.liquidatable === 'false' && a.liquidatable === 'true') warns.push('was not liquidatable, now liquidatable (price difference between the two sources)');
    console.log(`  ${probs.length ? 'FAIL' : warns.length ? 'WARN' : 'ok  '} ${p.who} ${p.label}: principal ${a.principal} (was ${b.principal}), assetsIn ${a.assetsIn}, collateral ${JSON.stringify(Object.fromEntries(Object.entries(a.coll).filter(([, v]) => v !== '0')))}, borrowBalanceOf ${a.borrowBalanceOf}, isBorrowCollateralized ${a.collateralized} (was ${b.collateralized}), isLiquidatable ${a.liquidatable} (was ${b.liquidatable})${warns.length ? `  [${warns.join('; ')}]` : ''}`);
    for (const x of probs) bad.push(`${p.label}: ${x}`);
  }
  return posAfter;
}

/** The post-upgrade proof: prices == book answers, no config drift, positions intact. */
async function verifyAfter(provider: any, comet: any, book: any, feeds: any[], before: any, posBefore: any) {
  const bad: string[] = [];
  const after = await snapshot(comet);
  // 1. no drift but the feeds
  for (const k of Object.keys(before).filter((k) => !['baseTokenPriceFeed', 'assets', 'totalsCollateral', ...ACCRUING].includes(k))) {
    if (String(before[k]).toLowerCase() !== String(after[k]).toLowerCase()) bad.push(`config field ${k}: ${before[k]} -> ${after[k]}`);
  }
  if (JSON.stringify(before.totalsCollateral) !== JSON.stringify(after.totalsCollateral)) bad.push('totalsCollateral changed');
  if (!same(after.baseTokenPriceFeed, feeds[0].next)) bad.push(`base feed ${after.baseTokenPriceFeed}`);
  before.assets.forEach((a: any, i: number) => {
    const exp = JSON.stringify({ ...a, priceFeed: feeds[i + 1].next }).toLowerCase();
    if (exp !== JSON.stringify(after.assets[i]).toLowerCase()) bad.push(`asset ${i} changed beyond its feed: ${JSON.stringify(after.assets[i])}`);
  });
  console.log(`config: only the feeds differ: ${bad.length ? 'NO' : 'yes'}; totalSupply ${after.totalSupply}, totalBorrow ${after.totalBorrow}`);

  // 2. getPrice == the book answer: base and every asset with a non-zero total supply (the other slots are informational)
  const slots = [{ label: 'base', feed: after.baseTokenPriceFeed, supply: '1', src: feeds[0].src }, ...after.assets.map((a: any, i: number) => ({ label: feeds[i + 1].label, feed: a.priceFeed, supply: after.totalsCollateral[a.asset], src: feeds[i + 1].src, stub: (feeds[i + 1] as any).stub }))];
  for (const s of slots) {
    const held = s.supply !== '0';
    if (!s.src || s.stub) { // mSOL / JUP / BONK (no shard-1 source) or a fork stand-in: informational
      let t = ''; try { t = usd(await comet.getPrice(s.feed)); } catch (e) { t = `reverts (${errText(e)})`; }
      console.log(`  info ${s.label.padEnd(8)} getPrice ${t}  total supply ${s.supply}${held ? '  HELD, would break borrowers' : ''}`);
      if (held) bad.push(`${s.label} is held but has no shard-1 feed`);
      continue;
    }
    let price: any, answer: any, ok = false;
    try {
      for (let t = 0; t < 2 && !ok; t++) { // one retry: the book entry may refresh between the two reads
        price = await comet.getPrice(s.feed); answer = (await book.entryOf(s.src)).answer; ok = price.eq(answer);
      }
    } catch (e) { console.log(`  FAIL ${s.label.padEnd(8)} getPrice reverts (${errText(e)})`); bad.push(`${s.label} getPrice reverts`); continue; }
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${s.label.padEnd(8)} getPrice ${usd(price)} book ${usd(answer)} total supply ${s.supply}${held ? '' : ' (not held)'}`);
    if (!ok) bad.push(`${s.label} getPrice != book answer`);
  }

  // 3. the live positions
  const posAfter = await comparePositions(comet, after.assets.map((a: any) => a.asset), posBefore, bad);
  console.log(bad.length ? `VERIFY PROBLEMS:\n  ${bad.join('\n  ')}` : 'VERIFY: all ok');
  return { ok: bad.length === 0, bad, after, posAfter };
}

/** After MODE=restore: the live feeds equal the old map, nothing but the feeds changed, getPrice == the book answer for the base and every held slot, positions intact. */
async function verifyRestore(comet: any, book: any, before: any, posBefore: any) {
  const bad: string[] = [];
  const liveFeeds = await printLiveFeeds('feeds AFTER (live on the comet)', comet, FEEDS);
  const after = await snapshot(comet);
  if (liveFeeds.length !== FEEDS.length) bad.push(`${liveFeeds.length} live feeds, expected ${FEEDS.length}`);
  FEEDS.forEach((f, i) => { if (!liveFeeds[i] || !same(liveFeeds[i], f.old)) bad.push(`${f.label}: live feed ${liveFeeds[i]} != old map ${f.old}`); });
  console.log(`live feeds equal the old map: ${bad.length ? 'NO' : 'yes'}`);
  for (const k of Object.keys(before).filter((k) => !['baseTokenPriceFeed', 'assets', 'totalsCollateral', ...ACCRUING].includes(k))) {
    if (String(before[k]).toLowerCase() !== String(after[k]).toLowerCase()) bad.push(`config field ${k}: ${before[k]} -> ${after[k]}`);
  }
  if (JSON.stringify(before.totalsCollateral) !== JSON.stringify(after.totalsCollateral)) bad.push('totalsCollateral changed');
  before.assets.forEach((a: any, i: number) => {
    if (JSON.stringify({ ...a, priceFeed: FEEDS[i + 1].old }).toLowerCase() !== JSON.stringify(after.assets[i]).toLowerCase()) bad.push(`asset ${i} changed beyond its feed: ${JSON.stringify(after.assets[i])}`);
  });
  const slots = [{ label: 'base', feed: after.baseTokenPriceFeed, held: true }, ...after.assets.map((a: any, i: number) => ({ label: FEEDS[i + 1].label, feed: a.priceFeed, held: after.totalsCollateral[a.asset] !== '0' }))];
  for (const s of slots) {
    let price: any, answer: any, ok = false;
    try {
      const src: string = await book.accountOfAdapter(s.feed);
      for (let t = 0; t < 2 && !ok; t++) { price = await comet.getPrice(s.feed); answer = (await book.entryOf(src)).answer; ok = price.eq(answer); }
    } catch (e) {
      console.log(`  ${s.held ? 'FAIL' : 'info'} ${s.label.padEnd(8)} getPrice reverts (${errText(e)})${s.held ? '' : ' (not held)'}`);
      if (s.held) bad.push(`${s.label} getPrice reverts`);
      continue;
    }
    console.log(`  ${ok ? 'ok  ' : s.held ? 'FAIL' : 'info'} ${s.label.padEnd(8)} getPrice ${usd(price)} book ${usd(answer)}${s.held ? '' : ' (not held)'}`);
    if (!ok && s.held) bad.push(`${s.label} getPrice != book answer`);
  }
  await comparePositions(comet, after.assets.map((a: any) => a.asset), posBefore, bad);
  console.log(bad.length ? `RESTORE VERIFY PROBLEMS:\n  ${bad.join('\n  ')}` : 'RESTORE VERIFY: all ok');
  return { ok: bad.length === 0, bad };
}

/** Every check MODE=restore runs before it sends. Returns the failures (empty = safe to send). Reads only the proxy, the two impls' code, the ProxyAdmin and the OLD (shard-0) feeds; never a shard-1 adapter. */
async function restoreChecks(provider: any, pa: any, implNow: string, now: number) {
  const pre: string[] = [];
  console.log('restore checks before sending:');
  // 1. the live impl is exactly the shard-1 impl recorded in the state file, and it is the rollback impl with only the feed addresses swapped
  const st: any = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
  if (!same(implNow, SHARD1_IMPL)) { console.log(`  FAIL live impl ${implNow} != ${SHARD1_IMPL}`); pre.push(`live impl ${implNow} is not the shard-1 impl ${SHARD1_IMPL}`); }
  else console.log(`  ok   live impl == ${SHARD1_IMPL}`);
  if (!st.newImpl || !same(st.newImpl, SHARD1_IMPL)) { console.log(`  FAIL state file newImpl ${st.newImpl} != ${SHARD1_IMPL}`); pre.push('state file newImpl is not the shard-1 impl'); }
  else console.log('  ok   state file newImpl == live impl');
  const feeds = FEEDS as { old: string, next: string }[];
  let codeOk = false;
  try { codeOk = await codeCheck(provider, ROLLBACK_IMPL, implNow, feeds); } catch (e) { console.log(`  FAIL bytecode check: ${errText(e)}`); }
  if (!codeOk) pre.push('live impl is not the rollback impl with only the feed addresses swapped');
  else console.log('  ok   live impl == rollback impl with only the old->next feed addresses swapped');
  // 2. the upgrade does not revert as the owner
  try { await pa.callStatic.upgrade(COMET_PROXY, ROLLBACK_IMPL, { from: EXPECTED_OWNER }); console.log('  ok   ProxyAdmin.upgrade(proxy, rollback impl) eth_call as owner does not revert'); } catch (e) { console.log(`  FAIL upgrade eth_call: ${errText(e)}`); pre.push('upgrade eth_call reverts'); }
  // 3. every changed slot's old (shard-0) feed answers now
  for (const f of FEEDS.slice(0, CHANGED)) {
    try {
      const c = new ethers.Contract(f.old, FEED_ABI, provider);
      const rd = await c.latestRoundData();
      const ms = Number(await c.maxStaleness());
      const age = now - Number(rd.updatedAt), headroom = ms - age;
      if (rd.answer.lte(0)) throw new Error(`answer ${rd.answer}`);
      console.log(`  ok   ${f.label.padEnd(8)} ${f.pair.padEnd(12)} old feed ${f.old} answers ${usd(rd.answer)}, age ${age}s of ${ms}s, ${headroom}s headroom${headroom < MIN_HEADROOM ? '  (WARN: under ' + MIN_HEADROOM + 's, it will flap soon)' : ''}`);
    } catch (e) { console.log(`  FAIL ${f.label.padEnd(8)} ${f.pair.padEnd(12)} old feed ${f.old} latestRoundData(): ${errText(e)}`); pre.push(`${f.label}: old feed latestRoundData() unreadable`); }
  }
  return pre;
}

async function main() {
  const mode = process.env.MODE || 'dry';
  if (!['dry', 'fork', 'deploy', 'upgrade', 'verify', 'restore', 'restore-check'].includes(mode)) throw new Error(`MODE must be dry|fork|deploy|upgrade|verify|restore|restore-check, got ${mode}`);
  const live = ['deploy', 'upgrade', 'restore'].includes(mode);

  let provider: any = ethers.provider, signer: any;
  if (mode === 'dry' && process.env.FORK_RPC) provider = new ethers.providers.JsonRpcProvider(process.env.FORK_RPC); // rehearse the dry run against a local fork (read-only)
  if (mode === 'fork') {
    const url = process.env.FORK_RPC;
    if (!url) throw new Error('MODE=fork needs FORK_RPC (an anvil --fork-url of the Hadrian rpc)');
    provider = new ethers.providers.JsonRpcProvider(url);
    await provider.send('anvil_impersonateAccount', [EXPECTED_OWNER]);
    await provider.send('anvil_setBalance', [EXPECTED_OWNER, '0x' + (10n ** 24n).toString(16)]);
    signer = provider.getSigner(EXPECTED_OWNER);
  } else if (live) {
    [signer] = await ethers.getSigners();
  }
  const net = await provider.getNetwork();
  if (net.chainId !== 200010) throw new Error(`connected to chain ${net.chainId}, want 200010`);
  const gasPrice = (await provider.getGasPrice()).mul(2);
  const tx = { type: 0, gasPrice, gasLimit: 30_000_000 };
  console.log(`Mode ${mode}; chain ${net.chainId}; ${signer ? `signer ${await signer.getAddress()}` : 'read-only (no signer)'}`);

  const comet = new ethers.Contract(COMET_PROXY, COMET_ABI, provider);
  const pa = new ethers.Contract(PROXY_ADMIN, PA_ABI, signer ?? provider);
  const book = new ethers.Contract(BOOK, BOOK_ABI, provider);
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

  if (mode === 'restore' || mode === 'restore-check') {
    if (same(implNow, ROLLBACK_IMPL)) { console.log(`already on ${ROLLBACK_IMPL}; nothing to do`); return; }
    const pre = await restoreChecks(provider, pa, implNow, now);
    if (pre.length) throw new Error(`restore stopped before sending: ${pre.join('; ')}`);
    if (mode === 'restore-check') { console.log('RESTORE CHECKS PASSED (read-only; no transaction sent, no signer used).'); return; }
    const beforeR = await snapshot(comet);
    const posBeforeR = await positionsSnapshot(comet, beforeR.assets.map((a: any) => a.asset));
    const t = await pa.upgrade(COMET_PROXY, ROLLBACK_IMPL, { ...tx, gasLimit: 5_000_000 });
    await t.wait();
    const cur = await pa.getProxyImplementation(COMET_PROXY);
    if (!same(cur, ROLLBACK_IMPL)) throw new Error(`restore failed: impl ${cur}`);
    console.log(`RESTORED -> ${ROLLBACK_IMPL}  tx ${t.hash}`);
    const v = await verifyRestore(comet, book, beforeR, posBeforeR);
    process.exit(v.ok ? 0 : 1);
  }

  console.log(`proxy ${COMET_PROXY}\nimpl now ${implNow}  (rollback target ${ROLLBACK_IMPL})`);
  const st: any = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
  const upgraded = !same(implNow, ROLLBACK_IMPL);
  if (upgraded && ['fork', 'deploy'].includes(mode)) throw new Error(`impl ${implNow} != ROLLBACK_IMPL: already upgraded? abort before any tx`);

  const stubs: Record<string, string> = {};
  if (mode === 'fork' && same(await book.adapterOf(FEEDS[4].src), ethers.constants.AddressZero)) {
    const Stub = (await ethers.getContractFactory('contracts/test/SimplePriceFeed.sol:SimplePriceFeed')).connect(signer);
    stubs[FEEDS[4].label] = (await (await Stub.deploy(9_700_000_000, 8, { ...tx, gasLimit: 5_000_000 })).deployed()).address;
  }
  console.log('new feeds:');
  const feeds = await resolveFeeds(provider, book, now, stubs, !upgraded && mode !== 'verify');

  const before = await snapshot(comet);
  if (before.numAssets !== 7) throw new Error(`expected 7 live assets, got ${before.numAssets}`);
  const posBefore = await positionsSnapshot(comet, before.assets.map((a: any) => a.asset));

  if (upgraded && mode === 'dry') {
    const liveNow = await printLiveFeeds('comet feeds now (live)', comet, feeds);
    const onTarget = feeds.every((f, i) => same(liveNow[i], f.next));
    if (!onTarget) throw new Error(`impl ${implNow} != ROLLBACK_IMPL and the live feeds are not the shard-1 targets: unknown state, abort`);
    const codeOk = await codeCheck(provider, ROLLBACK_IMPL, implNow, feeds);
    if (!codeOk) throw new Error('live impl is not the rollback impl with only the feeds swapped: investigate before any change');
    const v = await verifyAfter(provider, comet, book, feeds, before, posBefore);
    console.log(v.ok ? `ALREADY APPLIED: the comet is on the shard-1 feeds (impl ${implNow}); nothing to deploy or upgrade. No transactions sent.` : 'ALREADY APPLIED but the verify found problems (see above)');
    process.exit(v.ok ? 0 : 1);
  }

  if (!upgraded) {
    const liveFeeds = await printLiveFeeds('feeds BEFORE (live on the comet)', comet, feeds);
    feeds.forEach((f, i) => { if (!same(liveFeeds[i], f.old)) throw new Error(`${f.label}: live feed ${liveFeeds[i]} != ${f.old} (stale map)`); });
    console.log('live feeds on the comet equal the recorded old map: yes');
    const config = buildConfig(before, feeds);
    console.log('config (new impl) against the live config:');
    configDiff(before, config, feeds);
    console.log('positions before:');
    for (const p of POSITIONS) console.log(`  ${p.who} ${p.label}: ${JSON.stringify(posBefore[p.who])}`);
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
      console.log('DRY RUN COMPLETE: all checks passed, no transactions sent. Rehearse the deploy + upgrade + rollback with MODE=fork on the build VM.');
      return;
    }

    // deploy the impl (fork or live)
    if (mode === 'deploy' || mode === 'fork') {
      const Comet = (await ethers.getContractFactory('contracts/Comet.sol:Comet')).connect(signer);
      const impl = await (await Comet.deploy(config, { ...tx, gasLimit: 200_000_000 })).deployed();
      console.log(`new impl: ${impl.address}  deploy tx ${impl.deployTransaction.hash}`);
      const codeOk = await codeCheck(provider, implNow, impl.address, feeds);
      if (mode === 'deploy') {
        fs.writeFileSync(STATE_FILE, JSON.stringify({ deployedAt: new Date().toISOString(), cometProxy: COMET_PROXY, proxyAdmin: PROXY_ADMIN, rollbackImpl: ROLLBACK_IMPL, newImpl: impl.address, deployTx: impl.deployTransaction.hash, codeMatchesLiveImplWithFeedSwaps: codeOk, feeds: feeds.map((f) => ({ label: f.label, pair: f.pair, old: f.old, new: f.next })) }, null, 2) + '\n');
        if (!codeOk) throw new Error('the new impl bytecode is not the live impl with only the feeds swapped: do NOT upgrade; read the state file and investigate');
        console.log(`DEPLOYED. state: ${STATE_FILE}. Next: MODE=upgrade`);
        return;
      }
      // fork: upgrade, verify, roll back
      const up = await pa.upgrade(COMET_PROXY, impl.address, { ...tx, gasLimit: 5_000_000 });
      await up.wait();
      const cur = await pa.getProxyImplementation(COMET_PROXY);
      if (!same(cur, impl.address)) throw new Error(`post-upgrade impl ${cur} != ${impl.address}`);
      console.log(`FORK upgrade ok: impl ${cur}`);
      const v = await verifyAfter(provider, comet, book, feeds, before, posBefore);
      const rb = await pa.upgrade(COMET_PROXY, ROLLBACK_IMPL, { ...tx, gasLimit: 5_000_000 });
      await rb.wait();
      const cur2 = await pa.getProxyImplementation(COMET_PROXY);
      const snap2 = await snapshot(comet);
      const rbOk = same(cur2, ROLLBACK_IMPL) && stable(snap2) === stable(before);
      console.log(`FORK rollback: impl ${cur2}; comet snapshot equals the pre-upgrade snapshot: ${rbOk ? 'yes' : 'NO'}`);
      console.log(codeOk && v.ok && rbOk ? 'FORK SIMULATION PASSED' : 'FORK SIMULATION FAILED');
      process.exit(codeOk && v.ok && rbOk ? 0 : 1);
    }
    if (mode === 'verify') throw new Error('MODE=verify is for after the upgrade; the comet still has the old feeds');
  }

  if (mode === 'verify') {
    const v = await verifyAfter(provider, comet, book, feeds, before, posBefore);
    process.exit(v.ok ? 0 : 1);
  }

  if (mode === 'upgrade') {
    if (upgraded) throw new Error(`impl ${implNow} != ROLLBACK_IMPL: already upgraded? abort before any tx`);
    const target: string = process.env.NEW_IMPL || st.newImpl;
    if (!target) throw new Error('no new impl: run MODE=deploy first (state file) or pass NEW_IMPL');
    if (!st.codeMatchesLiveImplWithFeedSwaps && !process.env.NEW_IMPL) throw new Error('state file says the impl bytecode check failed');
    if (!(await codeCheck(provider, ROLLBACK_IMPL, target, feeds))) throw new Error('impl bytecode check failed; not upgrading');
    await pa.callStatic.upgrade(COMET_PROXY, target, { from: EXPECTED_OWNER }); // reverts -> stop before sending
    const up = await pa.upgrade(COMET_PROXY, target, { ...tx, gasLimit: 5_000_000 });
    await up.wait();
    const cur = await pa.getProxyImplementation(COMET_PROXY);
    if (!same(cur, target)) throw new Error(`post-upgrade impl ${cur} != ${target}`);
    console.log(`UPGRADED -> ${cur}  tx ${up.hash}`);
    await printLiveFeeds('feeds AFTER (live on the comet)', comet, feeds);
    const v = await verifyAfter(provider, comet, book, feeds, before, posBefore);
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...st, upgradedAt: new Date().toISOString(), upgradeTx: up.hash, newImpl: target, rollback: `ProxyAdmin(${PROXY_ADMIN}).upgrade(${COMET_PROXY}, ${ROLLBACK_IMPL}) signed by ${EXPECTED_OWNER}; MODE=restore of this script`, verifyOk: v.ok, verifyProblems: v.bad, assets: v.after.assets, positions: v.posAfter }, null, 2) + '\n');
    console.log(v.ok ? `UPGRADE COMPLETE. state: ${STATE_FILE}` : 'UPGRADE DONE BUT VERIFY FAILED: consider MODE=restore');
    process.exit(v.ok ? 0 : 1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
