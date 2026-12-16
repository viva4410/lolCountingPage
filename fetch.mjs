#!/usr/bin/env node
/**
 * 国服灵活组排（5 人同队）胜率统计
 *
 * 取数路径：
 *   1. 从客户端 lockfile 或 LeagueClientUx.log 拿到 LCU 端口与口令
 *   2. 用玩家 ID 解析 puuid，逐页拉取对局列表（列表里只有本人数据）
 *   3. 对 queueId=440 的对局再请求详情，拿到 10 人 puuid 与队伍胜负
 *   4. 统计「名单内恰好 5 人同队」的对局，输出每人胜率
 *
 * 用法：登录游戏客户端后执行  node fetch.mjs
 */

import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(ROOT, 'players.json');
const OUT_FILE = path.join(ROOT, 'data.js');
const GIST_CONFIG = path.join(ROOT, 'gist.json');
const GIST_FILE = 'data.js';

const QUEUE_FLEX = 440;
const PAGE_SIZE = 20;
const MAX_PAGES = 40; // 每人最多扫描 800 场
const DETAIL_CONCURRENCY = 4;
const TIMELINE_CONCURRENCY = 3;
const RANK_CONCURRENCY = 4;
const SCHEMA = 2;
const POS_ORDER = ['上单', '打野', '中单', 'ADC', '辅助'];

const GAME_DIRS = [
  process.env.LOL_GAME_DIR || '',
  'D:\\WeGameApps\\英雄联盟',
  'C:\\WeGameApps\\英雄联盟',
  'D:\\Riot Games\\League of Legends',
  'C:\\Riot Games\\League of Legends',
].filter(Boolean);

/* ---------------- HTTP ---------------- */

function request(urlStr, { method = 'GET', headers = {}, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method,
        headers,
        rejectUnauthorized: false,
        timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = text;
          }
          if (res.statusCode >= 400) {
            const err = new Error(`HTTP ${res.statusCode} ${u.pathname}`);
            err.status = res.statusCode;
            err.body = data;
            return reject(err);
          }
          resolve(data);
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`请求超时: ${u.pathname}`)));
    req.on('error', reject);
    req.end();
  });
}

/* ---------------- 客户端凭证 ---------------- */

function discoverCredentials() {
  // 1) lockfile（部分国服客户端会留空文件，需判空）
  for (const dir of GAME_DIRS) {
    for (const name of ['lockfile', path.join('LeagueClient', 'lockfile')]) {
      const p = path.join(dir, name);
      try {
        const raw = fs.readFileSync(p, 'utf8').trim();
        const parts = raw.split(':');
        if (parts.length >= 4 && parts[2] && parts[3]) {
          return { port: parts[2], password: parts[3], from: p };
        }
      } catch {
        /* 继续 */
      }
    }
  }
  // 2) 从 LeagueClientUx.log 的命令行参数里取
  for (const dir of GAME_DIRS) {
    const logDir = path.join(dir, 'LeagueClient');
    if (!fs.existsSync(logDir)) continue;
    const logs = fs
      .readdirSync(logDir)
      .filter((f) => /LeagueClientUx\.log$/.test(f))
      .map((f) => ({ f, t: fs.statSync(path.join(logDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of logs.slice(0, 5)) {
      const p = path.join(logDir, f);
      const head = fs.readFileSync(p, 'utf8').split(/\r?\n/).slice(0, 40).join('\n');
      const port = (head.match(/--app-port=(\d+)/) || [])[1];
      const password = (head.match(/--remoting-auth-token=([^\s"]+)/) || [])[1];
      if (port && password) return { port, password, from: p };
    }
  }
  throw new Error(
    '未找到客户端连接信息，请确认英雄联盟客户端已启动并登录。\n已尝试目录：\n' +
      GAME_DIRS.map((d) => '  ' + d).join('\n')
  );
}

/* ---------------- 数据提取 ---------------- */

function pickGameList(resp) {
  const g = resp?.games;
  if (Array.isArray(g?.games)) return g.games;
  if (Array.isArray(g?.gameList)) return g.gameList;
  if (Array.isArray(g)) return g;
  if (Array.isArray(resp?.gameList)) return resp.gameList;
  return [];
}

function isWin(v) {
  return v === true || v === 'Win' || v === 'win';
}

const TIER_CN = {
  IRON: '黑铁',
  BRONZE: '青铜',
  SILVER: '白银',
  GOLD: '黄金',
  PLATINUM: '铂金',
  EMERALD: '翡翠',
  DIAMOND: '钻石',
  MASTER: '大师',
  GRANDMASTER: '宗师',
  CHALLENGER: '王者',
};
const APEX_TIERS = new Set(['MASTER', 'GRANDMASTER', 'CHALLENGER']);

/** 段位对象 -> 展示文本，如「翡翠 II 45分」；未定级返回空串 */
function rankText(rank) {
  if (!rank || !rank.tier || rank.tier === 'NONE' || rank.tier === 'UNRANKED') return '';
  const tier = TIER_CN[rank.tier] || rank.tier;
  const divRaw = rank.division || rank.div || '';
  const div = APEX_TIERS.has(rank.tier) || !divRaw || divRaw === 'NA' ? '' : ' ' + divRaw;
  const lpRaw = rank.leaguePoints ?? rank.lp ?? 0;
  const lp = lpRaw ? ` ${lpRaw}分` : '';
  return `${tier}${div}${lp}`;
}

/* ---------------- 磁盘缓存：data/games/{gameId}.json，只增不删 ---------------- */

const CACHE_DIR = path.join(ROOT, 'data', 'games');

function cacheFile(gameId) {
  return path.join(CACHE_DIR, `${gameId}.json`);
}

function loadAllCache() {
  const out = new Map();
  if (!fs.existsSync(CACHE_DIR)) return out;
  for (const f of fs.readdirSync(CACHE_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const g = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, f), 'utf8'));
      if (g && g.gameId && Array.isArray(g.participants)) out.set(Number(g.gameId), g);
    } catch {
      /* 忽略损坏文件 */
    }
  }
  return out;
}

/**
 * 自算单场评分（0-10，保留 1 位小数）
 * 以 5 分为基准，按 KDA、伤害占比、参团率、视野、经济分速加减
 */
function computeScore(st, ctx) {
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const kda = (st.kills + 0.6 * st.assists) / Math.max(1, st.deaths);
  const kp = (st.kills + st.assists) / Math.max(1, ctx.teamKills);
  const dmgShare = st.totalDamageDealtToChampions / Math.max(1, ctx.teamDamage);

  let score = 5;
  score += clamp(1.2 * Math.log2(1 + kda), 0, 3);
  score += clamp((dmgShare - 0.2) * 12, -1.5, 3);
  score += clamp((kp - 0.5) * 4, -1.5, 2);
  score += clamp((st.visionScore / ctx.minutes - 1) * 1.5, -1, 2);
  score += clamp((st.goldEarned / ctx.minutes / 400 - 1) * 1.5, -1, 1.5);
  return Math.round(clamp(score, 0, 10) * 10) / 10;
}

/**
 * 精简 timeline：只保留每分钟经济(totalGold)、补刀(小兵+野怪)与三类事件
 * 下标与 participants 的 pid(1-10) 对应，前端按 pid-1 取值
 */
function trimTimeline(t) {
  const frames = [];
  for (const fr of t?.frames || []) {
    const gold = [];
    const cs = [];
    for (let pid = 1; pid <= 10; pid++) {
      const pf = fr?.participantFrames?.[String(pid)] || fr?.participantFrames?.[pid] || null;
      gold.push(pf ? Math.round(Number(pf.totalGold) || 0) : 0);
      cs.push(pf ? (Number(pf.minionsKilled) || 0) + (Number(pf.jungleMinionsKilled) || 0) : 0);
    }
    frames.push({ t: Math.round((Number(fr?.timestamp) || 0) / 1000), g: gold, c: cs });
  }

  const events = [];
  for (const fr of t?.frames || []) {
    for (const e of fr?.events || []) {
      const type = e?.type;
      if (type !== 'CHAMPION_KILL' && type !== 'ELITE_MONSTER_KILL' && type !== 'BUILDING_KILL') continue;
      const ev = { t: Math.round((Number(e.timestamp) || 0) / 1000), type };
      if (e.killerId) ev.k = Number(e.killerId);
      if (e.victimId) ev.v = Number(e.victimId);
      if (Array.isArray(e.assistingParticipantIds) && e.assistingParticipantIds.length) {
        ev.a = e.assistingParticipantIds.map(Number);
      }
      if (e.teamId) ev.team = Number(e.teamId);
      if (e.monsterType) ev.m = e.monsterType;
      if (e.monsterSubType) ev.ms = e.monsterSubType;
      if (e.buildingType) ev.b = e.buildingType;
      if (e.towerType) ev.tw = e.towerType;
      if (e.laneType) ev.lane = e.laneType;
      events.push(ev);
    }
  }
  events.sort((a, b) => a.t - b.t);
  return { frames, events };
}

/**
 * 推断每人分路。
 * 客户端 lane/role 字段在国服常缺失（实测过半队伍有重复或缺失），
 * 因此改用 1-10 分钟的平均站位：d = x - y，越大越靠下路、越小越靠上路。
 */
function assignPositions(g, t) {
  const acc = new Map();
  for (const fr of t?.frames || []) {
    const ts = Number(fr?.timestamp) || 0;
    if (ts < 60000 || ts > 600000) continue; // 只看 1-10 分钟
    for (const [key, pf] of Object.entries(fr?.participantFrames || {})) {
      const pid = Number(pf?.participantId || key);
      const pos = pf?.position;
      if (!pos || (!pos.x && !pos.y)) continue;
      const x = Number(pos.x);
      const y = Number(pos.y);
      // 跳过双方泉水附近
      if (Math.hypot(x - 500, y - 500) < 2500 || Math.hypot(x - 14000, y - 14000) < 2500) continue;
      const a = acc.get(pid) || { x: 0, y: 0, n: 0 };
      a.x += x;
      a.y += y;
      a.n += 1;
      acc.set(pid, a);
    }
  }

  for (const teamId of [100, 200]) {
    const members = g.participants.filter((p) => p.team === teamId);
    if (members.length !== 5) continue;
    const withD = members.map((p) => {
      const a = acc.get(p.pid);
      return { p, d: a && a.n ? (a.x - a.y) / a.n : null };
    });

    // 1) 打野：带惩戒优先，其次野怪补刀最多
    let jungle = (withD.find((o) => o.p.sp1 === 11 || o.p.sp2 === 11) || {}).p || null;
    if (!jungle) jungle = [...members].sort((a, b) => (b.jgCs || 0) - (a.jgCs || 0))[0];

    const rest = withD.filter((o) => o.p.pid !== jungle.pid);
    const haveD = rest.every((o) => o.d != null);

    // 2) 下路两人：d 最大的两位；其中补刀少的是辅助
    let adc = null;
    let support = null;
    if (haveD) {
      const pair = [...rest].sort((a, b) => b.d - a.d).slice(0, 2);
      const sorted = pair.sort((a, b) => (b.p.cs || 0) - (a.p.cs || 0));
      adc = sorted[0].p;
      support = sorted[1].p;
    } else {
      const sorted = [...rest].sort((a, b) => (b.p.cs || 0) - (a.p.cs || 0));
      adc = sorted[0].p;
      support = sorted[sorted.length - 1].p;
    }

    // 3) 剩下两人：d 更小的是上单，另一个中单；缺坐标时回退到 lane 字段
    const left = rest.filter((o) => o.p.pid !== adc.pid && o.p.pid !== support.pid);
    let top = null;
    let mid = null;
    if (left.length === 2) {
      if (left[0].d != null && left[1].d != null) {
        const sorted = [...left].sort((a, b) => a.d - b.d);
        top = sorted[0].p;
        mid = sorted[1].p;
      } else {
        top = (left.find((o) => /TOP/.test(o.p.lane || '')) || left[0]).p;
        mid = (left.find((o) => /MID/.test(o.p.lane || '')) || left[1]).p;
      }
    }

    for (const [p, label] of [
      [top, '上单'],
      [jungle, '打野'],
      [mid, '中单'],
      [adc, 'ADC'],
      [support, '辅助'],
    ]) {
      if (p) p.pos = label;
    }
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/* ---------------- 主流程 ---------------- */

async function main() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const names = (config.names || []).map((n) => String(n).trim()).filter(Boolean);
  if (!names.length) {
    throw new Error('players.json 的 names 为空，请填入玩家 ID（形如 昵称#数字）。');
  }
  const seasonStartTs = config.seasonStart
    ? new Date(`${config.seasonStart}T00:00:00+08:00`).getTime()
    : 0;

  const cred = discoverCredentials();
  console.log(`客户端连接信息来自: ${cred.from}  端口: ${cred.port}`);
  const auth = 'Basic ' + Buffer.from(`riot:${cred.password}`).toString('base64');
  const lcu = (p) => request(`https://127.0.0.1:${cred.port}${p}`, { headers: { Authorization: auth, Accept: 'application/json' } });

  const me = await lcu('/lol-summoner/v1/current-summoner').catch(() => null);
  console.log(`当前登录: ${me?.gameName || '未知'}${me?.tagLine ? '#' + me.tagLine : ''}`);

  // 解析玩家
  const players = [];
  for (const name of names) {
    let s = null;
    try {
      s = await lcu(`/lol-summoner/v1/summoners?name=${encodeURIComponent(name)}`);
    } catch (err) {
      if (err.status === 422) {
        console.warn(`  [跳过] 找不到 ${name}（国服需要带 #数字 的完整 ID）`);
        continue;
      }
      throw err;
    }
    if (Array.isArray(s)) s = s[0];
    if (!s?.puuid) {
      console.warn(`  [跳过] 找不到 ${name}`);
      continue;
    }
    const display = `${s.gameName || ''}${s.tagLine ? '#' + s.tagLine : ''}`;
    players.push({ name: display || name, puuid: s.puuid });
    console.log(`  ${name} -> ${display}`);
  }
  if (players.length < 2) throw new Error('可用玩家不足 2 人，请检查 ID 是否正确。');
  const wanted = new Set(players.map((p) => p.puuid));
  const nameByPuuid = new Map(players.map((p) => [p.puuid, p.name]));

  // 英雄 ID -> 名称（客户端本地化数据，用于展示敌方英雄）
  const champNames = new Map();
  try {
    const summary = await lcu('/lol-game-data/assets/v1/champion-summary.json');
    if (Array.isArray(summary)) {
      for (const c of summary) {
        if (c && Number(c.id) > 0) champNames.set(Number(c.id), c.name || c.alias || '');
      }
    }
    console.log(`  英雄名称表: ${champNames.size} 个`);
  } catch (err) {
    console.warn(`  [警告] 英雄名称表获取失败: ${err.status || err.message}`);
  }

  // 拉取对局列表
  console.log('\n拉取对局列表...');
  const candidates = new Map(); // gameId -> {queueId, creation, duration}
  for (const player of players) {
    let pages = 0;
    let added = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const beg = page * PAGE_SIZE;
      let list;
      try {
        list = pickGameList(
          await lcu(`/lol-match-history/v1/products/lol/${player.puuid}/matches?begIndex=${beg}&endIndex=${beg + PAGE_SIZE}`)
        );
      } catch (err) {
        console.warn(`  ${player.name} 第 ${page + 1} 页失败: ${err.status || err.message}`);
        break;
      }
      if (!list.length) break;
      pages++;
      let oldest = Infinity;
      for (const g of list) {
        const creation = Number(g.gameCreation || 0);
        if (creation && creation < oldest) oldest = creation;
        if (seasonStartTs && creation < seasonStartTs) continue;
        if (Number(g.queueId) !== QUEUE_FLEX) continue;
        if (!candidates.has(g.gameId)) {
          candidates.set(g.gameId, { queueId: Number(g.queueId), creation, duration: Number(g.gameDuration || 0) });
          added++;
        }
      }
      if (list.length < PAGE_SIZE) break;
      if (seasonStartTs && oldest && oldest < seasonStartTs) break;
    }
    console.log(`  ${player.name}: 扫描 ${pages} 页，新增灵活组排候选 ${added} 场`);
  }

  console.log(`\n候选灵活组排对局 ${candidates.size} 场`);
  const gameIds = [...candidates.keys()];

  // 读取磁盘缓存，只增不删
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cache = loadAllCache();
  console.log(`本地缓存 ${cache.size} 场（${CACHE_DIR}）`);

  // 兼容旧缓存：按英雄 ID 回填英雄名称
  for (const g of cache.values()) {
    for (const p of g.participants || []) {
      if (!p.champName && p.champ) p.champName = champNames.get(Number(p.champ)) || '';
    }
  }

  function buildGame(d) {
    const puuidByPid = new Map();
    const nameByPid = new Map();
    for (const idn of d.participantIdentities || []) {
      const player = idn?.player || {};
      if (player.puuid) puuidByPid.set(idn.participantId, player.puuid);
      if (player.gameName) {
        nameByPid.set(idn.participantId, `${player.gameName}${player.tagLine ? '#' + player.tagLine : ''}`);
      }
    }
    const teamWin = {};
    for (const t of d.teams || []) teamWin[t.teamId] = isWin(t.win);
    return {
      schema: SCHEMA,
      gameId: Number(d.gameId),
      creation: Number(d.gameCreation || 0),
      duration: Number(d.gameDuration || 0),
      queueId: Number(d.queueId ?? QUEUE_FLEX),
      teamWin,
      participants: (d.participants || [])
        .map((p) => {
          const puuid = puuidByPid.get(p.participantId) || '';
          const isTracked = Boolean(puuid && wanted.has(puuid));
          const st = p.stats || {};
          return {
            pid: p.participantId,
            team: p.teamId,
            puuid,
            tracked: isTracked,
            champ: p.championId || 0,
            champName: champNames.get(Number(p.championId)) || '',
            sp1: Number(p.spell1Id) || 0,
            sp2: Number(p.spell2Id) || 0,
            lane: p.timeline?.lane || '',
            cs: st.totalMinionsKilled || 0,
            jgCs: st.neutralMinionsKilled || 0,
            pos: '',
            name: isTracked ? nameByPuuid.get(puuid) : nameByPid.get(p.participantId) || null,
            kills: st.kills || 0,
            deaths: st.deaths || 0,
            assists: st.assists || 0,
            dmg: st.totalDamageDealtToChampions || 0,
            vision: st.visionScore || 0,
            gold: st.goldEarned || 0,
          };
        })
        .sort((a, b) => a.pid - b.pid),
      timeline: null,
    };
  }

  const needFetch = gameIds.filter((id) => {
    const g = cache.get(Number(id));
    return (
      !g ||
      g.schema !== SCHEMA ||
      !Array.isArray(g.participants) ||
      !g.participants.length ||
      !g.timeline ||
      !g.posReady
    );
  });
  console.log(`已缓存 ${gameIds.length - needFetch.length} 场，需拉取 ${needFetch.length} 场`);

  let done = 0;
  let detailFailed = 0;
  await mapLimit(needFetch, DETAIL_CONCURRENCY, async (gameId) => {
    const id = Number(gameId);
    try {
      let g = cache.get(id);
      if (!g || g.schema !== SCHEMA) {
        const d = await lcu(`/lol-match-history/v1/games/${id}`);
        g = buildGame(d);
      }
      if (!g.timeline || !g.posReady) {
        try {
          const t = await lcu(`/lol-match-history/v1/game-timelines/${id}`);
          if (!g.timeline) g.timeline = trimTimeline(t);
          assignPositions(g, t);
          g.posReady = true;
        } catch (err) {
          console.warn(`  [时间线失败] ${id}: ${err.status || err.message}`);
        }
      }
      cache.set(id, g);
      fs.writeFileSync(cacheFile(id), JSON.stringify(g), 'utf8');
    } catch (err) {
      detailFailed++;
      console.warn(`  [详情失败] ${id}: ${err.status || err.message}`);
    }
    done++;
    if (done % 20 === 0 || done === needFetch.length) {
      process.stdout.write(`  拉取进度 ${done}/${needFetch.length}\n`);
    }
  });

  // 查询参战玩家的灵活组排段位（当前段位，非对局时快照）
  const allPuuids = new Set();
  for (const g of cache.values()) {
    for (const p of g.participants || []) if (p.puuid) allPuuids.add(p.puuid);
  }
  const rankByPuuid = new Map();
  console.log(`\n查询 ${allPuuids.size} 名参战玩家的段位...`);
  await mapLimit([...allPuuids], RANK_CONCURRENCY, async (puuid) => {
    try {
      const r = await lcu(`/lol-ranked/v1/ranked-stats/${puuid}`);
      const q = r?.queueMap?.RANKED_FLEX_SR || null;
      rankByPuuid.set(puuid, q);
    } catch {
      rankByPuuid.set(puuid, null);
    }
  });
  const rankedCount = [...rankByPuuid.values()].filter((q) => rankText(q)).length;
  console.log(`  已获取段位 ${rankedCount}/${allPuuids.size} 人（其余为灵活组排未定级）`);

  // 合并缓存统计（包含已不在客户端最近列表里的历史对局）
  const perPlayer = new Map(players.map((p) => [p.name, { games: 0, wins: 0, recent: [], scores: [] }]));
  const matches = [];
  let skippedRemake = 0;
  let skippedNotFive = 0;

  for (const g of cache.values()) {
    if (Number(g.queueId) !== QUEUE_FLEX) continue;
    if (seasonStartTs && g.creation < seasonStartTs) continue;
    if (Number(g.duration || 0) < 300) {
      skippedRemake++;
      continue;
    }

    const trackedByTeam = new Map();
    for (const p of g.participants || []) {
      if (!p.tracked) continue;
      if (!trackedByTeam.has(p.team)) trackedByTeam.set(p.team, []);
      trackedByTeam.get(p.team).push(p);
    }

    let teamId = null;
    for (const [tid, list] of trackedByTeam) {
      if (list.length === 5) {
        teamId = tid;
        break;
      }
    }
    if (teamId == null) {
      skippedNotFive++;
      continue;
    }

    const win = Boolean(g.teamWin && g.teamWin[teamId]);
    const teammates = (g.participants || []).filter((p) => p.team === teamId);
    const ctx = {
      teamKills: teammates.reduce((s, p) => s + p.kills, 0),
      teamDamage: teammates.reduce((s, p) => s + p.dmg, 0),
      minutes: Math.max(1, Number(g.duration || 0) / 60),
    };

    matches.push({
      gameId: g.gameId,
      creation: g.creation,
      duration: g.duration,
      win,
      lineup: trackedByTeam.get(teamId).map((p) => p.name),
      teamId,
      participants: (g.participants || []).map((p) => ({
        pid: p.pid,
        team: p.team,
        tracked: Boolean(p.tracked),
        champ: p.champ,
        champName: p.champName || '',
        pos: p.pos || '',
        name: p.name || '',
        rank: rankText(rankByPuuid.get(p.puuid)),
        kills: p.kills,
        deaths: p.deaths,
        assists: p.assists,
        dmg: p.dmg,
        vision: p.vision,
        gold: p.gold,
      })),
      timeline: g.timeline || null,
    });

    for (const p of trackedByTeam.get(teamId)) {
      const row = perPlayer.get(p.name);
      if (!row) continue;
      row.games++;
      if (win) row.wins++;
      row.recent.unshift(win);
      row.scores.push(
        computeScore(
          {
            kills: p.kills,
            assists: p.assists,
            deaths: p.deaths,
            totalDamageDealtToChampions: p.dmg,
            visionScore: p.vision,
            goldEarned: p.gold,
          },
          ctx
        )
      );
    }
  }

  matches.sort((a, b) => b.creation - a.creation);
  const tlOk = matches.filter((m) => m.timeline && m.timeline.frames && m.timeline.frames.length).length;
  const tlFail = matches.length - tlOk;
  console.log(`合并后 ${matches.length} 场有效对局，时间线就绪 ${tlOk} 场，缺失 ${tlFail} 场`);

  const rows = players
    .map((p) => {
      const row = perPlayer.get(p.name);
      const avgScore = row.scores.length
        ? row.scores.reduce((s, v) => s + v, 0) / row.scores.length
        : 0;
      return {
        name: p.name,
        games: row.games,
        wins: row.wins,
        losses: row.games - row.wins,
        winRate: row.games ? row.wins / row.games : 0,
        avgScore: Math.round(avgScore * 10) / 10,
        recent: row.recent.slice(0, 10),
      };
    })
    .sort((a, b) => b.winRate - a.winRate || b.games - a.games);

  const totalGames = matches.length;
  const totalWins = matches.filter((m) => m.win).length;

  const payload = {
    generatedAt: new Date().toISOString(),
    source: 'LCU',
    seasonStart: config.seasonStart || '',
    scanned: candidates.size,
    cachedGames: cache.size,
    detailFailed,
    skippedRemake,
    skippedNotFive,
    timelineOk: tlOk,
    timelineFail: tlFail,
    summary: {
      games: totalGames,
      wins: totalWins,
      losses: totalGames - totalWins,
      winRate: totalGames ? totalWins / totalGames : 0,
      firstGame: matches.length ? matches[matches.length - 1].creation : 0,
      lastGame: matches.length ? matches[0].creation : 0,
    },
    players: rows,
    matches,
  };

  // 锐评已拆分到独立的 AI锐评.cmd（node re-review.mjs），此处沿用上一次生成的锐评结果
  const prev = readExistingReviews();
  if (prev.reviews) payload.reviews = prev.reviews;
  if (prev.reviewMinGames != null) payload.reviewMinGames = prev.reviewMinGames;

  const localContent = 'window.LOL_DATA = ' + JSON.stringify(payload) + ';\n';
  const remoteUrl = (await publishToGist(localContent)) || readGistRawUrl();
  fs.writeFileSync(
    OUT_FILE,
    localContent + (remoteUrl ? 'window.LOL_DATA_REMOTE = ' + JSON.stringify(remoteUrl) + ';\n' : ''),
    'utf8'
  );

  console.log('\n===== 统计结果（灵活组排 · 名单内 5 人同队）=====');
  console.log(
    `对局 ${totalGames} 场  胜 ${totalWins}  负 ${totalGames - totalWins}  胜率 ${
      totalGames ? ((totalWins / totalGames) * 100).toFixed(1) + '%' : '—'
    }`
  );
  console.log(`（候选 ${candidates.size}，重开跳过 ${skippedRemake}，不足 5 人跳过 ${skippedNotFive}，详情失败 ${detailFailed}）`);
  for (const r of rows) {
    console.log(
      `${r.name.padEnd(22, ' ')} 场次 ${String(r.games).padStart(3)}  胜 ${String(r.wins).padStart(3)}  负 ${String(r.losses).padStart(3)}  胜率 ${
        r.games ? ((r.winRate * 100).toFixed(1) + '%').padStart(6) : '     —'
      }  评分 ${r.games ? r.avgScore.toFixed(1) : '  —'}`
    );
  }
  console.log(`\n已写入 ${OUT_FILE}${remoteUrl ? '，并已推送到云端（刷新线上页面即可看到）' : ''}。`);
}

/* ---------------- 沿用上一次的锐评结果 ---------------- */

/** 读取现有 data.js 中的锐评字段，避免只拉取战绩时把已有锐评清空 */
function readExistingReviews() {
  try {
    const w = {};
    new Function('window', fs.readFileSync(OUT_FILE, 'utf8').split('window.LOL_DATA_REMOTE')[0])(w);
    const data = w.LOL_DATA || {};
    return { reviews: data.reviews, reviewMinGames: data.reviewMinGames };
  } catch {
    return {};
  }
}

/* ---------------- 远程发布（GitHub Gist 热更新） ---------------- */

function readGistConfig() {
  try {
    return JSON.parse(fs.readFileSync(GIST_CONFIG, 'utf8'));
  } catch {
    return {};
  }
}

function readGistRawUrl() {
  return readGistConfig().rawUrl || '';
}

/** 优先用环境变量，其次复用 gh CLI 已登录的 token */
function resolveGithubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN.trim();
  try {
    return execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {
    return '';
  }
}

/**
 * 把最新 data.js 内容发布到 GitHub Gist，返回稳定的 raw 地址（不含 revision sha）。
 * 首次运行自动创建 secret gist 并记入 gist.json，之后只做 PATCH。
 * 没有可用凭证时静默跳过，不影响本地 data.js。
 */
async function publishToGist(content) {
  const token = resolveGithubToken();
  if (!token) {
    console.log('\n[远程] 未找到 GitHub 凭证（执行 gh auth login 或设置 GITHUB_TOKEN），本次跳过发布。');
    return '';
  }
  const cfg = readGistConfig();
  const headers = {
    Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'lol-counting-page',
    'Content-Type': 'application/json',
  };
  const files = { [GIST_FILE]: { content } };
  const gistId = process.env.GITHUB_GIST_ID || cfg.id || '';

  let res;
  try {
    res = gistId
      ? await fetch('https://api.github.com/gists/' + gistId, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ files }),
        })
      : await fetch('https://api.github.com/gists', {
          method: 'POST',
          headers,
          body: JSON.stringify({ description: 'LoL 灵活组排胜率统计 · 数据热更新', public: false, files }),
        });
  } catch (err) {
    console.log('\n[远程] 发布失败（网络）：' + (err?.message || err));
    return '';
  }

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    console.log(`\n[远程] 发布失败 HTTP ${res.status}：${detail}`);
    return '';
  }

  const json = await res.json();
  const rawUrl = (json.files?.[GIST_FILE]?.raw_url || '').replace(/\/raw\/[0-9a-f]+/i, '/raw');
  fs.writeFileSync(
    GIST_CONFIG,
    JSON.stringify({ id: json.id, rawUrl, updatedAt: new Date().toISOString() }, null, 2),
    'utf8'
  );
  console.log(`\n[远程] 已发布到 Gist：${rawUrl}`);
  return rawUrl;
}

/* 只把现有 data.js 重新发布到 Gist（不拉取对局数据） */
if (process.argv.includes('--publish-only')) {
  const existing = fs.readFileSync(OUT_FILE, 'utf8');
  const base = existing.split('window.LOL_DATA_REMOTE')[0];
  const url = (await publishToGist(base)) || readGistRawUrl();
  fs.writeFileSync(OUT_FILE, base + (url ? 'window.LOL_DATA_REMOTE = ' + JSON.stringify(url) + ';\n' : ''), 'utf8');
  console.log(url ? `[远程] 已重新发布现有 data.js -> ${url}` : '[远程] 未发布，data.js 保持无远程地址');
  process.exit(0);
}

main().catch((err) => {
  console.error('\n[失败] ' + (err?.message || err));
  process.exit(1);
});
