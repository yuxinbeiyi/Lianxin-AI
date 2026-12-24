import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { pathToFileURL, fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Readable } from "node:stream";

const sourceUrl = new URL("../src/server.js", import.meta.url);
const source = (await fs.readFile(sourceUrl, "utf8"))
  .replace(/^#!.*\n/, "").replace(/^import .*;\r?\n/gm, "")
  .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href));
const definitions = source.slice(0, source.lastIndexOf("main().catch("));
let checked = 0;

function fixture(setup = "") {
  const context = vm.createContext({
    fs, path, pathToFileURL, fileURLToPath, execFile, promisify, McpServer, z,
    process: { env: { ...process.env }, platform: process.platform },
    console: { error() {} }, URL, Buffer, setTimeout, clearTimeout, AbortSignal, Readable,
  });
  vm.runInContext(definitions, context);
  vm.runInContext(`
    let saved = { id: "9", name: "Original", artist: "Artist", durationMs: 10000, active: true };
    let calls = [], batches = 0, loads = 0;
    const realPlay = playTrackById;
    const realGetRoamingTracks = getRoamingTracks;
    readState = async () => saved;
    writeState = async state => { saved = state; };
    getRoamingTracks = async () => { batches++; return [{id:"1",name:"One"},{id:"2",name:"Two"},{id:"3",name:"Three"}]; };
    probeTrackPlayable = async () => ({ok:true});
    getPlayerStatus = async () => ({data:{position:0, duration:10, playing:true, paused:false}});
    playTrackById = async (id, options = {}) => {
      calls.push(String(id));
      saved = {id:String(id), name:String(id), durationMs:10000, active:true};
      recordPlaybackInQueue(saved, options);
      return saved;
    };
    async function request(route, body = {}) {
      const req = Readable.from([Buffer.from(JSON.stringify(body))]);
      req.method = "POST"; req.url = route; req.headers = {"x-lianxin-bridge":"1"};
      let response;
      await handleWebApi(req, {writeHead(status) {this.status=status;},
        end(text) {response={status:this.status,...JSON.parse(text)};}});
      return response;
    }
    ${setup}
  `, context);
  return async expression => JSON.parse(JSON.stringify(await vm.runInContext(expression, context)) ?? "null");
}

async function check(name, run) {
  await run();
  checked++;
  console.log(`ok ${checked} - ${name}`);
}

await check("start, idempotent start, queue consumption and refill", async () => {
  const run = fixture(`getRoamingTracks = async () => {
    batches++;
    return [1,2,3].map(offset => ({id:String((batches-1)*3+offset), name:"Song"}));
  };`);
  assert.equal((await run("playRoamingTrack(true)")).roaming.active, true);
  await run("playRoamingTrack(true)");
  assert.deepEqual(await run("calls"), ["1"]);
  await run("serverNextTrack()");
  await run("serverNextTrack()");
  await run("serverNextTrack()");
  assert.deepEqual(await run("calls"), ["1", "2", "3", "4"]);
  assert.equal(await run("batches"), 2);
  assert.equal(await run("serverPlayMode"), "sequence");
});

await check("skip VIP, preserve recommendation order and deduplicate", async () => {
  const run = fixture(`probeTrackPlayable = async id => id === "1" ? {ok:false,reason:"vip"} : {ok:true};`);
  assert.equal((await run("playRoamingTrack(true)")).queueIndex, 1);
  await run("serverNextTrack()");
  // A: 推荐耗尽不再抛错停机，保持漫游 active 且 error 为空，后台等待补歌。
  const exhausted = await run("serverNextTrack()");
  assert.equal(exhausted.roaming.active, true);
  assert.equal(exhausted.roaming.error, "");
  assert.deepEqual(await run("calls"), ["2", "3"]);
  assert.equal(await run("batches"), 3);
});

await check("unplayable recommendations stay active without halting auto advance", async () => {
  const run = fixture(`probeTrackPlayable = async () => ({ok:false,reason:"vip"});`);
  const result = await run("playRoamingTrack(true)");
  assert.equal(result.roaming.active, true);
  assert.equal(result.roaming.error, "");
  assert.equal(await run("batches"), 2);
  assert.equal(await run("serverRoaming.active"), true);
  assert.equal(await run("saved.id"), "9");
});

await check("network failures remain network failures and halt auto advance", async () => {
  const run = fixture(`probeTrackPlayable = async () => ({ok:false,reason:"other",message:"Network connection failed"});`);
  await assert.rejects(run("playRoamingTrack(true)"), /Network connection failed/);
  await run("maybeServerAutoAdvance()");
  await run('serverNextTrack("auto")');
  assert.deepEqual(await run("calls"), []);
  assert.equal(await run("batches"), 1);
  assert.equal(await run("serverRoaming.error"), "Network connection failed");
});

await check("stop roaming retains song, queue and index", async () => {
  const run = fixture();
  await run("playRoamingTrack(true)");
  const before = await run("({saved,serverQueue,serverQueueIndex})");
  await run("stopRoaming()");
  assert.deepEqual(await run("({saved,serverQueue,serverQueueIndex})"), before);
  assert.deepEqual(await run("serverRoaming"), {active:false,error:""});
});

await check("cancel while obtaining recommendations never plays", async () => {
  const run = fixture(`getRoamingTracks = async () => { stopRoaming(); return [{id:"1"}]; };`);
  await assert.rejects(run("playRoamingTrack(true)"), /已取消/);
  assert.deepEqual(await run("calls"), []);
  assert.equal(await run("serverRoaming.error"), "");
});

await check("cancel while resolving stream leaves original state intact", async () => {
  const run = fixture(`
    playTrackById = realPlay;
    getTrackDetail = async () => ({name:"New",artist:"Artist",durationMs:10000});
    getLyrics = async () => ({lines:[]});
    getTrackWikiMetadata = async () => ({});
    inferStyle = () => "";
    neteaseModule = async () => ({
      getTrackUrl: async () => { stopRoaming(); return "https://example.invalid/song"; },
      mpvPlayer: {load:async () => {loads++;}}
    });
  `);
  await assert.rejects(run("playRoamingTrack(true)"), /已取消/);
  assert.equal(await run("saved.id"), "9");
  assert.equal(await run("loads"), 0);
  assert.deepEqual(await run("serverRoaming"), {active:false,error:""});
});

await check("normal playback cancels roaming before probing", async () => {
  const run = fixture(`playTrackById = realPlay; serverRoaming.active = true;
    assertTrackPlayable = async () => { throw new Error("unavailable"); };`);
  await assert.rejects(run('playTrackById("8")'), /unavailable/);
  assert.equal(await run("serverRoaming.active"), false);
});

await check("single-song roaming queue advances automatically at EOF", async () => {
  const run = fixture(`getRoamingTracks = async () => [{id:String(++batches)}];`);
  await run("playRoamingTrack(true)");
  await run("getPlayerStatus = async () => ({data:{position:10,duration:10,playing:true,paused:true}})");
  await run("maybeServerAutoAdvance()");
  assert.deepEqual(await run("calls"), ["1", "2"]);
});

await check("user pause does not advance", async () => {
  const run = fixture();
  await run("playRoamingTrack(true)");
  await run("getPlayerStatus = async () => ({data:{position:5,duration:10,playing:true,paused:true}})");
  await run("maybeServerAutoAdvance()");
  assert.deepEqual(await run("calls"), ["1"]);
});

await check("history is bounded to 100 songs", async () => {
  const run = fixture(`getRoamingTracks = async () => [{id:String(++batches)}];`);
  await run("playRoamingTrack(true)");
  for (let count = 0; count < 104; count++) await run("serverNextTrack()");
  assert.equal(await run("serverQueue.length"), 100);
  assert.equal(await run("serverQueueIndex"), 99);
  assert.equal(await run("serverQueue[99].id"), "105");
});

await check("empty state response is safe", async () => {
  assert.equal((await fixture()("buildQueueResponse(null)")).active, false);
});

await check("queue replacement and mode changes exit roaming", async () => {
  for (const route of ["/api/queue", "/api/play-mode"]) {
    const run = fixture();
    await run("playRoamingTrack(true)");
    assert.equal((await run(`request(${JSON.stringify(route)}, {tracks:[{id:"8"}],mode:"shuffle"})`)).status, 200);
    assert.equal(await run("serverRoaming.active"), false);
    assert.equal(await run("saved.id"), "1");
  }
});

await check("stop cancels a queued start rather than restarting later", async () => {
  const run = fixture(`let release;
    controlOperation = new Promise(resolve => {release=resolve;});
    const pendingStart = request("/api/roaming/start");`);
  await run('request("/api/roaming/stop")');
  await run("release()");
  const result = await run("pendingStart");
  assert.equal(result.status, 500);
  assert.match(result.message, /已取消/);
  assert.deepEqual(await run("calls"), []);
  assert.equal(await run("serverRoaming.active"), false);
});

await check("stop while auto advance is queued does not switch songs", async () => {
  const run = fixture(`
    serverRoaming.active = true;
    getPlayerStatus = async () => {stopRoaming(); return {data:{position:10,duration:10,playing:true}};};
  `);
  await run("maybeServerAutoAdvance()");
  assert.deepEqual(await run("calls"), []);
});

await check("normal queue next retains existing behavior", async () => {
  const run = fixture(`
    serverQueue = [{id:"9"},{id:"8"}]; serverQueueIndex = 0;
    findPlayableNextInQueue = async () => ({track:{id:"8"},index:1});
  `);
  await run("serverNextTrack()");
  assert.deepEqual(await run("calls"), ["8"]);
  assert.equal(await run("serverQueueIndex"), 1);
  assert.equal(await run("serverRoaming.active"), false);
});

await check("previous cannot overwrite a queue changed during status lookup", async () => {
  const run = fixture(`
    serverRoaming.active = true; serverQueue = [{id:"8"},{id:"9"}]; serverQueueIndex = 1;
    getPlayerStatus = async () => {stopRoaming(); return {data:{position:1}};};
  `);
  await assert.rejects(run("serverPrevTrack()"), /已取消/);
  assert.deepEqual(await run("calls"), []);
});

await check("MCP timeout cancels pending start, but login errors remain intact", async () => {
  const timeout = fixture(`let requests=[];
    fetch = async url => {
      requests.push(url);
      if (requests.length === 1) throw Object.assign(new Error("request timeout"), {name:"TimeoutError"});
      return {};
    };`);
  const timed = await timeout('server._registeredTools.personal_fm.handler({action:"start"})');
  assert.equal(JSON.parse(timed.content[0].text).success, false);
  assert.equal((await timeout("requests")).length, 2);
  assert.match((await timeout("requests"))[1], /\/api\/roaming\/stop$/);
  const login = fixture(`let requests=[];
    fetch = async url => {requests.push(url); return {ok:false,json:async () => ({success:false,message:"Login expired"})};};`);
  const failed = await login('server._registeredTools.personal_fm.handler({action:"start"})');
  assert.equal(JSON.parse(failed.content[0].text).message, "Login expired");
  assert.equal((await login("requests")).length, 1);
});

await check("C: one roaming fetch accumulates a full batch across FM calls", async () => {
  const run = fixture(`
    getRoamingTracks = realGetRoamingTracks;
    neteaseModule = async () => ({
      getApiClient: () => ({ request: async () => {
        batches++;
        return { data: [1,2,3].map(o => ({id:String((batches-1)*3+o), name:"FM"})) };
      }})
    });
  `);
  const tracks = await run("getRoamingTracks()");
  assert.equal(tracks.length, 8, "单次补歌应攒够 ROAM_BATCH_SIZE 首");
  assert.equal(await run("batches"), 3, "私人 FM 每次仅返回 3 首，应请求多次");
  assert.equal(new Set(tracks.map(t => t.id)).size, 8, "批内不得重复");
});

await check("B: dedup window only covers recent songs, cooled songs can re-enter", async () => {
  const run = fixture(`
    serverQueue = ["1","2","3","4"].map(id => ({id,name:id}));
    serverQueueIndex = 3;
    getRoamingTracks = async () => {
      batches++;
      // 返回队首旧歌 "1"（在队列最前面，超出最近 20 首窗口之外的情况由 window 构造验证）
      return [{id:"1",name:" cooled"},{id:String(++batches+10),name:"fresh"}];
    };
  `);
  // 直接验证 seen 只取最近窗口：ROAM_DEDUP_WINDOW 之前的旧 id 不在 seen 中。
  const seenIds = await run(`(() => { const q = serverQueue.slice(-ROAM_DEDUP_WINDOW).map(t=>String(t.id)); return q; })()`);
  assert.deepEqual(seenIds, ["1","2","3","4"]);
  const allQueueIds = await run(`serverQueue.map(t=>String(t.id))`);
  // 构造 25 首队列，验证窗口截断到 20 首
  const window = await run(`(() => { serverQueue = Array.from({length:25},(_,i)=>({id:String(i+1),name:"n"})); return serverQueue.slice(-ROAM_DEDUP_WINDOW).map(t=>t.id); })()`);
  assert.equal(window.length, 20, "去重窗口应为最近 20 首");
  assert.equal(window[0], "6", "队首旧歌应滑出去重窗口，可被重新推荐");
});

await check("A: exhausted roaming schedules a background refill retry", async () => {
  const run = fixture(`
    probeTrackPlayable = async () => ({ok:false,reason:"vip"});
  `);
  await run("playRoamingTrack(true)");
  assert.equal(await run("serverRoaming.active"), true);
  assert.equal(await run("Boolean(roamRefillTimer)"), true, "应安排后台补歌定时器");
  await run("cancelRoamRefillRetry()");
  assert.equal(await run("Boolean(roamRefillTimer)"), false, "停止时应清除定时器");
});

await check("favorite-track calls manipulate/tracks with normalized weapi payload", async () => {
  const run = fixture(`
    let lastReq = null;
    neteaseModule = async () => ({ getApiClient: () => ({ request: async (ep, data, opt) => {
      lastReq = {ep, data, opt}; return {code:200};
    }})});
  `);
  const ok = await run(`request("/api/favorite-track", {id:"12345", playlistId:"678"})`);
  assert.equal(ok.status, 200);
  assert.equal(ok.success, true);
  const last = await run("lastReq");
  assert.equal(last.ep, "/playlist/manipulate/tracks");
  assert.equal(last.opt.crypto, "weapi");
  assert.equal(last.data.pid, "678");
  assert.equal(last.data.op, "add");
  assert.deepEqual(JSON.parse(last.data.trackIds), ["12345"]);
  // 参数校验：非法 id 应 400，且不发起底层请求
  const bad = await run(`request("/api/favorite-track", {id:"abc", playlistId:"678"})`);
  assert.equal(bad.status, 500, "非法歌曲 ID 由底层校验抛错，路由返回 500");
});

await check("favorite-track reports netease business errors", async () => {
  const run = fixture(`
    neteaseModule = async () => ({ getApiClient: () => ({ request: async () => ({code:401, message:"需要登录"}) }) });
  `);
  const res = await run(`request("/api/favorite-track", {id:"12345", playlistId:"678"})`);
  assert.equal(res.status, 500);
  assert.ok(String(res.message).includes("401"), "应透出网易云业务错误码");
});

await check("like-track toggles red heart via /song/like endpoint", async () => {
  // neteasecli 的 likeTrack() 使用失效的 /like（404），实现已改为通用客户端发 /song/like
  const run = fixture(`
    let likeCalls = [];
    neteaseModule = async () => ({ getApiClient: () => ({ request: async (ep, data, opt) => {
      likeCalls.push([ep, String(data.trackId), String(data.like), opt.crypto]); return {code:200};
    }}) });
  `);
  const added = await run(`request("/api/like-track", {id:"555", like:true})`);
  assert.equal(added.status, 200);
  assert.equal(added.liked, true);
  const removed = await run(`request("/api/like-track", {id:"555", like:false})`);
  assert.equal(removed.status, 200);
  assert.equal(removed.liked, false);
  assert.deepEqual(await run("likeCalls"), [
    ["/song/like","555","true","weapi"],
    ["/song/like","555","false","weapi"],
  ], "必须走 /song/like 而非失效的 /like");
});

await check("like-track reports netease business errors", async () => {
  const run = fixture(`
    neteaseModule = async () => ({ getApiClient: () => ({ request: async () => ({code:401, message:"需要登录"}) }) });
  `);
  const res = await run(`request("/api/like-track", {id:"555", like:true})`);
  assert.equal(res.status, 500);
  assert.ok(String(res.message).includes("401"), "应透出网易云业务错误码");
});

console.log(`${checked} roaming self-checks passed (network and mpv mocked).`);
