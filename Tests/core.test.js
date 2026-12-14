import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {PublicSuffixList, parseWhitelist, normalizeHost, validateSnapshot, metadata, rankCookies, removalDetails, aggregateHistory, validateVisitLimit, parseVisitLimit, trustedDomainsStamp, assertDeletionAllowed, selectionActions} from "../Extension/Resources/core.js";
import {executePlan} from "../Extension/Resources/cleanup.js";
import {requireCookieAccess} from "../Extension/Resources/safari.js";

const psl = new PublicSuffixList(readFileSync(new URL("../Extension/Resources/public_suffix_list.dat", import.meta.url), "utf8"));
const cookie = (patch = {}) => ({domain: ".example.com", path: "/", name: "session", storeId: "store-A", secure: true, hostOnly: false, httpOnly: true, session: true, ...patch});
const snapshot = (hosts = {}) => ({schemaVersion: 1, id: "scan-1", profileID: "profile-A", generatedAt: Date.now(), hosts: {"used.test": {visits: 1, uniquePages: 1}, ...hosts}});

test("PSL preserves co.uk sites, private tenants, wildcard rules and exceptions", () => {
  assert.equal(psl.site("a.shop.example.co.uk"), "example.co.uk");
  assert.notEqual(psl.site("alice.github.io"), psl.site("bob.github.io"));
  assert.equal(psl.site("a.b.ck"), "a.b.ck");
  assert.equal(psl.site("x.www.ck"), "www.ck");
  assert.equal(psl.site("x.city.kawasaki.jp"), "city.kawasaki.jp");
  assert.equal(psl.site("co.uk"), null);
  assert.equal(psl.site("192.168.1.1"), "192.168.1.1");
  assert.equal(normalizeHost("BÜCHER.de"), "xn--bcher-kva.de");
});
test("whitelist rejects broad suffixes, URLs and wildcards", () => {
  for (const bad of ["co.uk", "com", "github.io", "https://example.com", "*.example.com", "example.com:443"])
    assert.throws(() => parseWhitelist(bad, psl));
  assert.deepEqual(parseWhitelist(".Example.com\nexample.com\n# comment", psl), ["example.com"]);
});
test("protection uses domain boundaries and blocks all >=5-visit sites", () => {
  const rows = rankCookies([cookie({domain: "paypal.com"}),cookie({domain: "evilpaypal.com"}),cookie({domain: "busy.test"})],
    snapshot({"www.busy.test": {visits: 5, uniquePages: 1}}), ["paypal.com"], psl);
  assert.equal(rows.find(r => r.site === "paypal.com").locked, true);
  assert.equal(rows.find(r => r.site === "evilpaypal.com").locked, false);
  assert.equal(rows.find(r => r.site === "busy.test").locked, true);
});
test("subdomain trust protects parent cookies and the whole site", () => {
  const rows = rankCookies([cookie({domain: ".microsoft.com"}),cookie({domain: "login.microsoft.com"})],snapshot(),["teams.microsoft.com"],psl);
  assert.equal(rows[0].locked, true);
  assert.equal(rows[0].cookies.length, 2);
});
test("site frequency is aggregated across hosts exactly once", () => {
  const data = snapshot({"example.com": {visits: 2, uniquePages: 1}, "www.example.com": {visits: 3, uniquePages: 2}});
  assert.equal(aggregateHistory(data, psl).get("example.com").visits, 5);
  assert.equal(rankCookies([cookie()], data, [], psl)[0].locked, true);
});
test("sites below the default visit limit remain eligible for manual review", () => {
  const rows = rankCookies([cookie(),cookie({domain: "once.test"}),cookie({domain: "few.test"})],
    snapshot({"once.test": {visits: 1, uniquePages: 1}, "few.test": {visits: 4, uniquePages: 1}}),[],psl);
  assert.deepEqual(rows.map(r => [r.visits,r.locked]).sort((a,b) => a[0]-b[0]), [[0,false],[1,false],[4,false]]);
});
test("missing, stale, future, mismatched and malformed history all fail closed", () => {
  const now = Date.now();
  for (const bad of [null,{...snapshot(), hosts: {}},{...snapshot(),generatedAt: now-86_400_001},
    {...snapshot(),generatedAt: now+120_000},{...snapshot(),profileID:"B"},snapshot({"bad.test":{visits:-1,uniquePages:1}})])
    assert.throws(() => validateSnapshot(bad, "profile-A", now));
  assert.ok(validateSnapshot(snapshot(), "profile-A", now));
});
test("metadata excludes values and cookie URL preserves exact host, path and store", () => {
  assert.equal("value" in metadata(cookie({value: "synthetic-secret"})), false);
  assert.deepEqual(removalDetails(cookie({path:"/account"})),{url:"https://example.com/account",name:"session",storeId:"store-A"});
  assert.equal(removalDetails(cookie({secure:false})).url,"http://example.com/");
});
test("partitioned cookies and URL-normalizing paths cannot be removed", () => {
  for (const c of [cookie({partitionKey:{topLevelSite:"https://site.test"}}),cookie({firstPartyDomain:"site.test"}),
    cookie({path:"/a/../b"}),cookie({path:"/a?b"}),cookie({path:"/a#b"}),cookie({storeId:undefined})])
    assert.throws(() => removalDetails(c));
});
test("cleanup verifies disappearance and keeps storeId", async () => {
  const expected = cookie(); let removed = false;
  const results = await executePlan({plan:[expected],authorize:async()=>{},api:{
    getAll:async()=>removed?[]:[expected],
    remove:async details=>{assert.equal(details.storeId,"store-A");removed=true;return {name:"session"};}
  }});
  assert.equal(results[0].status,"removed");
});
test("same-name parent/path collisions are skipped without mutation", async () => {
  let calls = 0; const c = cookie({domain:"login.example.com",path:"/account"});
  const result = await executePlan({plan:[c],authorize:async()=>{},api:{getAll:async()=>[c,cookie()],remove:async()=>{calls++;}}});
  assert.equal(calls,0); assert.equal(result[0].status,"skipped");
});
test("changed cookie metadata is skipped", async () => {
  const result = await executePlan({plan:[cookie()],authorize:async()=>{},api:{getAll:async()=>[cookie({httpOnly:false})],remove:async()=>assert.fail()}});
  assert.equal(result[0].status,"skipped");
});
test("revoked authorization stops a batch, including previously approved cookies", async () => {
  const result = await executePlan({plan:[cookie(),cookie({name:"second"})],authorize:async()=>{throw new Error("Trusted list changed");},api:{getAll:async()=>assert.fail(),remove:async()=>assert.fail()}});
  assert.equal(result.length,1); assert.equal(result[0].status,"stopped");
});
test("a recreated cookie stops cleanup without retries", async () => {
  let calls=0;
  const result = await executePlan({plan:[cookie(),cookie({name:"next"})],authorize:async()=>{},api:{getAll:async()=>[cookie()],remove:async()=>{calls++;}}});
  assert.equal(calls,1); assert.equal(result[0].status,"not verified"); assert.equal(result.length,1);
});
test("verification failure after removal does not claim success or continue", async () => {
  let reads=0;
  const result = await executePlan({plan:[cookie(),cookie({name:"next"})],authorize:async()=>{},api:{getAll:async()=>{if(reads++)throw new Error("API unavailable");return[cookie()];},remove:async()=>null}});
  assert.equal(result[0].status,"not verified"); assert.equal(result.length,1);
});
test("no plan means no API calls", async () => {
  const result = await executePlan({plan:[],authorize:async()=>assert.fail(),api:{getAll:async()=>assert.fail(),remove:async()=>assert.fail()}});
  assert.deepEqual(result,[]);
});

test("Safari all-websites HTTP/HTTPS grant works when all_urls reports false", async () => {
  const api = {
    cookies: {getAll() {}, remove() {}},
    permissions: {async contains({origins}) {
      const granted = new Set(["http://*/*", "https://*/*", "*://*/*"]);
      return origins.every(origin => granted.has(origin));
    }}
  };
  assert.equal(await api.permissions.contains({origins: ["<all_urls>"]}), false);
  await requireCookieAccess(api);
});
test("partial website grants and revoked permissions still block cleanup", async () => {
  const granted = new Set(["https://*/*"]);
  const api = {cookies: {getAll() {}, remove() {}},
    permissions: {async contains({origins}) {return origins.every(origin => granted.has(origin));}}};
  await assert.rejects(requireCookieAccess(api), /Allow this extension/);
  granted.add("http://*/*");
  await requireCookieAccess(api);
  granted.clear();
  const result = await executePlan({plan: [cookie()], authorize: () => requireCookieAccess(api),
    api: {getAll: async () => assert.fail("Read after revocation"), remove: async () => assert.fail("Removal after revocation")}});
  assert.equal(result[0].status, "stopped");
});
test("unavailable APIs and uncertain permission results fail closed", async () => {
  await assert.rejects(requireCookieAccess({}), /cookie API is unavailable/);
  const api = {cookies: {getAll() {}, remove() {}}};
  await assert.rejects(requireCookieAccess(api), /cannot be verified/);
  for (const result of [undefined, null, "true", false]) {
    api.permissions = {contains: async () => result};
    await assert.rejects(requireCookieAccess(api), /Allow this extension/);
  }
  api.permissions = {contains: async () => {throw new Error("Permission API failed");}};
  await assert.rejects(requireCookieAccess(api), /Permission API failed/);
});

test("visit limit blocks its boundary and raising it permits a 23-visit site", () => {
  const data = snapshot({"example.com": {visits: 23, uniquePages: 1}});
  assert.equal(rankCookies([cookie()], data, [], psl, 23)[0].locked, true);
  assert.equal(rankCookies([cookie()], data, [], psl, 24)[0].locked, false);
  assert.equal(rankCookies([cookie()], snapshot(), [], psl, 0)[0].locked, true);
  assert.equal(rankCookies([cookie()], snapshot(), [], psl, 1)[0].locked, false);
  const trusted = rankCookies([cookie()], data, ["login.example.com"], psl, Number.MAX_SAFE_INTEGER)[0];
  assert.equal(trusted.locked, true);
  assert.equal(trusted.trustedRule, "login.example.com");
  assert.equal(trusted.reason, "Trusted (login.example.com)");
});
test("invalid visit limits fail closed instead of disabling protection", () => {
  for (const bad of [null, undefined, "24", -1, 0.1, NaN, Infinity, true, Number.MAX_SAFE_INTEGER+1])
    assert.throws(() => validateVisitLimit(bad));
  for (const bad of ["", " ", "-1", "1.5", "1e3", "0x20", "NaN", "9007199254740992"])
    assert.throws(() => parseVisitLimit(bad));
  assert.equal(parseVisitLimit("24"), 24);
  assert.equal(parseVisitLimit("0"), 0);
  assert.throws(() => rankCookies([cookie()], snapshot(), [], psl, NaN));
});
test("trusted, protected and relative rare groups each sort alphabetically", () => {
  const sites = ["z-trusted.test", "a-trusted.test", "z-protected.test", "a-protected.test", "z-rare.test", "a-rare.test"];
  const data = snapshot({
    "z-trusted.test": {visits: 500, uniquePages: 1}, "a-trusted.test": {visits: 0, uniquePages: 1},
    "z-protected.test": {visits: 100, uniquePages: 1}, "a-protected.test": {visits: 24, uniquePages: 1},
    "z-rare.test": {visits: 23, uniquePages: 1}, "a-rare.test": {visits: 0, uniquePages: 1}
  });
  const rows = rankCookies(sites.map(domain => cookie({domain})), data, ["z-trusted.test", "a-trusted.test"], psl, 24);
  assert.deepEqual(rows.map(row => [row.group, row.site]), [
    ["trusted", "a-trusted.test"], ["trusted", "z-trusted.test"],
    ["protected", "a-protected.test"], ["protected", "z-protected.test"],
    ["rare", "a-rare.test"], ["rare", "z-rare.test"]
  ]);
});
test("changing a reviewed limit in either direction stops deletion before API reads", async () => {
  const data = snapshot({"example.com": {visits: 23, uniquePages: 1}});
  const reviewed = {snapshotID: data.id, whitelistStamp: trustedDomainsStamp([]), visitLimit: 24};
  assert.doesNotThrow(() => assertDeletionAllowed(cookie(), data, [], psl, 24, reviewed));
  for (const changedLimit of [5, 100]) {
    const result = await executePlan({plan: [cookie()],
      authorize: c => assertDeletionAllowed(c, data, [], psl, changedLimit, reviewed),
      api: {getAll: async () => assert.fail("Read after settings changed"), remove: async () => assert.fail("Deletion after settings changed")}});
    assert.equal(result[0].status, "stopped");
    assert.match(result[0].reason, /visit limit changed/);
  }
});
test("trusted domains remain undeletable even with a very high reviewed limit", () => {
  const data = snapshot(), trusted = ["example.com"], visitLimit = Number.MAX_SAFE_INTEGER;
  const reviewed = {snapshotID: data.id, whitelistStamp: trustedDomainsStamp(trusted), visitLimit};
  assert.throws(() => assertDeletionAllowed(cookie(), data, trusted, psl, visitLimit, reviewed), /protected/);
});
test("limit changes during a batch stop before the next cookie", async () => {
  const data = snapshot(), reviewed = {snapshotID: data.id, whitelistStamp: trustedDomainsStamp([]), visitLimit: 24};
  let liveLimit = 24, removals = 0;
  const first = cookie(), second = cookie({name: "second"});
  const result = await executePlan({plan: [first, second],
    authorize: c => assertDeletionAllowed(c, data, [], psl, liveLimit, reviewed),
    api: {
      getAll: async () => removals ? [] : [first],
      remove: async () => {removals++; liveLimit = 100;}
    }});
  assert.equal(removals, 1);
  assert.deepEqual(result.map(r => r.status), ["not verified"]);
});

test("rare classification follows only the chosen limit and moves in both directions", () => {
  const data = snapshot({"example.com": {visits: 23, uniquePages: 1}});
  for (const [limit, group] of [[24,"rare"],[23,"protected"],[100,"rare"],[0,"protected"]]) {
    assert.equal(rankCookies([cookie()], data, [], psl, limit)[0].group, group);
    assert.equal(rankCookies([cookie()], data, ["example.com"], psl, limit)[0].group, "trusted");
  }
});
test("protected rows can be selected for trusting while deletion stays blocked", () => {
  const data = snapshot({"example.com": {visits: 57, uniquePages: 1}});
  const rows = rankCookies([cookie()], data, [], psl, 24);
  assert.equal(rows[0].canTrust, true);
  assert.equal(rows[0].canReviewDeletion, false);
  const actions = selectionActions(rows, new Set(["example.com"]));
  assert.deepEqual(actions.trustSites, ["example.com"]);
  assert.deepEqual(actions.deletionRows, []);
  assert.equal(actions.hasProtected, true);
  assert.throws(() => assertDeletionAllowed(cookie(), data, [], psl, 24,
    {snapshotID: data.id, whitelistStamp: trustedDomainsStamp([]), visitLimit: 24}), /protected/);
});
test("mixed protected and rare selections may be trusted but cannot silently partially delete", () => {
  const rows = rankCookies([cookie(), cookie({domain:"rare.test"}), cookie({domain:"trusted.test"})],
    snapshot({"example.com":{visits:57,uniquePages:1}}), ["trusted.test"], psl, 24);
  const mixed = selectionActions(rows, new Set(["example.com","rare.test"]));
  assert.deepEqual(mixed.trustSites, ["example.com","rare.test"]);
  assert.deepEqual(mixed.deletionRows, []);
  assert.equal(selectionActions(rows, new Set(["rare.test"])).deletionRows.length, 1);
  const trusted = selectionActions(rows, new Set(["trusted.test"]));
  assert.deepEqual(trusted.trustSites, []);
  assert.deepEqual(trusted.deletionRows, []);
});
test("gradual review preserves trusted sites when lowering the limit exposes the next group", () => {
  const cookies = [cookie({domain:"high.test"}),cookie({domain:"middle.test"}),cookie({domain:"low.test"})];
  const data = snapshot({"high.test":{visits:200,uniquePages:1},"middle.test":{visits:50,uniquePages:1},"low.test":{visits:4,uniquePages:1}});
  const first = rankCookies(cookies, data, [], psl, 100);
  assert.deepEqual(first.filter(row => row.group === "protected").map(row => row.site), ["high.test"]);
  const trusted = selectionActions(first, new Set(["high.test"])).trustSites;
  const next = rankCookies(cookies, data, trusted, psl, 40);
  assert.deepEqual(next.map(row => [row.group,row.site]), [["trusted","high.test"],["protected","middle.test"],["rare","low.test"]]);
});

test("shared public-suffix cookies follow the visit grouping while remaining unselectable", () => {
  const row = rankCookies([cookie({domain:"github.io"})], snapshot(), [], psl, 24)[0];
  assert.equal(row.group, "rare");
  assert.equal(row.canTrust, false);
  assert.equal(row.canReviewDeletion, false);
  assert.equal(row.locked, true);
});
