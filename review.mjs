/**
 * 锐评：根据本地对局数据生成每人统计画像，调用智谱 GLM 增量生成锐评。
 *
 * - 仅分析场次 >= MIN_GAMES 的玩家
 * - 仅当玩家出现新对局（gameId 集合变化）时才调用 API
 * - 锐评结果与已分析对局 ID 持久化到 data/review.json
 * - 每次 API 调用追加写入 data/api-logs/YYYY-MM-DD.jsonl
 * - API Key 仅从环境变量 GLM_API_KEY 读取
 */

import fs from 'node:fs';
import path from 'node:path';

export const MIN_GAMES = 7;

const STATE_VERSION = 1;
const DEFAULT_MODEL = 'glm-4-flash';
const API_URL = process.env.GLM_API_URL || 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
const CONCURRENCY = 1;
const MAX_ITEM_LEN = 120;
const MAX_ITEMS = 5;

const SYSTEM_PROMPT = `你是一名英雄联盟（国服）灵活组排战队的专业复盘教练。请根据给定的统计画像，指出每位玩家最需要改进的地方。

要求：
1. 语气专业、客观、直接，不吹捧，不进行人身攻击。
2. 只使用画像中提供的数字，禁止编造或推断未提供的维度（例如对线击杀、分均承伤、眼位数量、出装、技能加点、10 分钟后的站位）。
3. 必须结合位置分析，不要用不同位置的数据直接横向比较。自算评分存在位置偏差，只能参考。
4. 只有在画像提供了对比数据（对位差、队内排名）时，才能判断“高 / 低 / 多 / 少”；否则只陈述数字，不要下判断。
5. 画像中的“领先 / 落后”是已计算好的结论，必须原样沿用，不得反转；领先项不要写成待改进。
6. 胜率在 0.45 到 0.55 之间只能描述为“接近五五开”，不得写成“不佳 / 波动大”；低于 0.45 或高于 0.55 才可评价。
7. 每条 weaknesses 和 evidence 都必须包含画像中的具体数字；evidence 只列关键数字，不要重复 weaknesses 的原句。
8. 待改进点优先级最高，必须具体、可执行；禁止“提高意识”“多练”“多沟通”这类空话。
9. strengths 不得重复同一结论，最多 3 条。
10. 优先针对“主玩位置”分析；如果跨位置场次较多，要说明不同位置的样本差异。
11. 如果最近 10 场胜率与总胜率差异明显，要指出这是样本差异；否则不要使用“波动大”这类无依据描述。
12. 如果提供了 previousReview，请在保留仍然成立结论的基础上，结合新增对局修订，不要推倒重写。
13. 只输出一个 JSON 对象，不要 Markdown 代码块，不要任何额外解释。JSON 结构：
{"summary":"一句话总结","strengths":["优点"],"weaknesses":["待改进"],"advice":["建议"],"evidence":["数据依据"]}
summary 不超过 60 字；strengths、weaknesses、advice、evidence 各 2-4 条，每条不超过 50 字。evidence 只列关键数字，不要重复 weaknesses 的原句。`;

/* ---------------- 基础工具 ---------------- */

function avg(nums) {
  const list = (nums || []).filter((v) => Number.isFinite(v));
  return list.length ? list.reduce((s, v) => s + v, 0) / list.length : 0;
}

function sum(nums) {
  return (nums || []).reduce((s, v) => s + (Number(v) || 0), 0);
}

function round(v, digits = 1) {
  const f = 10 ** digits;
  return Math.round((Number(v) || 0) * f) / f;
}

function fmtGameTime(ts) {
  const d = new Date(Number(ts) || 0);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function frameAt(frames, min) {
  if (!frames || !frames.length) return null;
  const target = min * 60;
  let best = frames[0];
  for (const f of frames) {
    if (Number(f.t) <= target + 30) best = f;
    else break;
  }
  return best;
}

/** 读取本地 glm.json（不写入仓库），格式：{ "apiKey": "...", "model": "glm-4-flash" } */
function loadGlmConfig(rootDir) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(rootDir, 'glm.json'), 'utf8'));
    return {
      apiKey: String(cfg.apiKey || '').trim(),
      model: String(cfg.model || '').trim(),
    };
  } catch {
    return { apiKey: '', model: '' };
  }
}

/* ---------------- 单场画像 ---------------- */

/** 与前端明星球一致的争夺判定 */
function classifyMonster(participants, e) {
  const assists = e.a || [];
  const killer = participants.find((p) => p.pid === e.k);
  const killerTeam = killer ? killer.team : null;
  let same = 0;
  let enemy = 0;
  for (const id of assists) {
    const p = participants.find((x) => x.pid === id);
    if (!p) continue;
    if (killerTeam !== null && p.team === killerTeam) same++;
    else enemy++;
  }
  const total = same + enemy;
  const ratio = total ? enemy / total : 0;
  if (enemy === 0) return 'normal';
  if (enemy > same && enemy >= 3) return 'steal';
  if (ratio >= 0.5) return 'teamfight';
  return 'contest';
}

function buildGameRow(m, p) {
  const participants = m.participants || [];
  const mates = participants.filter((x) => x.team === p.team);
  const enemies = participants.filter((x) => x.team !== p.team);
  const teamKills = sum(mates.map((x) => x.kills));
  const teamDmg = sum(mates.map((x) => x.dmg));
  const teamGold = sum(mates.map((x) => x.gold));
  const minutes = Math.max(1, Number(m.duration) / 60);
  const frames = m.timeline?.frames || [];
  const events = m.timeline?.events || [];
  const idx = p.pid - 1;
  const last = frames.length ? frames[frames.length - 1] : null;
  const cs = last && last.c ? Number(last.c[idx]) || 0 : 0;

  const opponent = enemies.find((x) => x.pos && x.pos === p.pos) || null;
  const f10 = frameAt(frames, 10);
  const f15 = frameAt(frames, 15);
  const gold10 = f10 && f10.g ? Number(f10.g[idx]) || 0 : null;
  const cs10 = f10 && f10.c ? Number(f10.c[idx]) || 0 : null;
  const oppGold10 = f10 && opponent && f10.g ? Number(f10.g[opponent.pid - 1]) || 0 : null;
  const oppCs10 = f10 && opponent && f10.c ? Number(f10.c[opponent.pid - 1]) || 0 : null;
  const gold15 = f15 && f15.g ? Number(f15.g[idx]) || 0 : null;
  const cs15 = f15 && f15.c ? Number(f15.c[idx]) || 0 : null;
  const oppGold15 = f15 && opponent && f15.g ? Number(f15.g[opponent.pid - 1]) || 0 : null;
  const oppCs15 = f15 && opponent && f15.c ? Number(f15.c[opponent.pid - 1]) || 0 : null;

  let dEarly = 0;
  let dMid = 0;
  let dLate = 0;
  let contested = 0;
  let steals = 0;
  let monsterKills = 0;
  let towerKills = 0;
  for (const e of events) {
    if (e.type === 'CHAMPION_KILL' && e.v === p.pid) {
      const t = Number(e.t) || 0;
      if (t < 600) dEarly++;
      else if (t < 1200) dMid++;
      else dLate++;
    }
    if (e.type === 'ELITE_MONSTER_KILL') {
      const involved = e.k === p.pid || (e.a || []).includes(p.pid);
      if (!involved) continue;
      if (e.k === p.pid) monsterKills++;
      const cls = classifyMonster(participants, e);
      if (cls !== 'normal') contested++;
      if (cls === 'steal' && e.k === p.pid) steals++;
    }
    if (e.type === 'BUILDING_KILL' && e.k === p.pid) towerKills++;
  }

  const kpOf = (x) => (teamKills ? (x.kills + x.assists) / teamKills : 0);
  const rankOf = (fn) => {
    const own = fn(p);
    const sorted = mates.map(fn).sort((a, b) => b - a);
    return sorted.indexOf(own) + 1;
  };

  return {
    gameId: Number(m.gameId),
    creation: Number(m.creation),
    win: Boolean(m.win),
    pos: p.pos || '',
    champ: p.champName || '',
    k: Number(p.kills) || 0,
    d: Number(p.deaths) || 0,
    a: Number(p.assists) || 0,
    minutes,
    kda: (Number(p.kills) + Number(p.assists)) / Math.max(1, Number(p.deaths)),
    dmgShare: teamDmg ? Number(p.dmg) / teamDmg : 0,
    goldShare: teamGold ? Number(p.gold) / teamGold : 0,
    kp: kpOf(p),
    visionPerMin: (Number(p.vision) || 0) / minutes,
    goldPerMin: (Number(p.gold) || 0) / minutes,
    csPerMin: cs / minutes,
    gold10,
    cs10,
    goldDiff10: gold10 != null && oppGold10 != null ? gold10 - oppGold10 : null,
    csDiff10: cs10 != null && oppCs10 != null ? cs10 - oppCs10 : null,
    gold15,
    cs15,
    goldDiff15: gold15 != null && oppGold15 != null ? gold15 - oppGold15 : null,
    csDiff15: cs15 != null && oppCs15 != null ? cs15 - oppCs15 : null,
    dEarly,
    dMid,
    dLate,
    contested,
    steals,
    monsterKills,
    towerKills,
    rankDmg: rankOf((x) => x.dmg),
    rankGold: rankOf((x) => x.gold),
    rankVision: rankOf((x) => x.vision),
    rankKp: rankOf(kpOf),
  };
}

function compactRow(g) {
  const diff =
    g.goldDiff10 == null
      ? '—'
      : `${g.goldDiff10 >= 0 ? '+' : '-'}${(Math.abs(g.goldDiff10) / 1000).toFixed(1)}k`;
  return `${fmtGameTime(g.creation)} ${g.win ? '胜' : '负'} ${g.pos || '未知'} ${g.champ || '未知'} ${
    g.k
  }/${g.d}/${g.a} 伤害${Math.round(g.dmgShare * 100)}% 参团${Math.round(g.kp * 100)}% 视野${round(
    g.visionPerMin,
    1
  )}/分 经济${Math.round(g.goldPerMin)}/分 补刀${round(g.csPerMin, 1)}/分 10分对位${diff} 亡${g.dEarly}/${g.dMid}/${
    g.dLate
  }`;
}

/* ---------------- 玩家画像 ---------------- */

export function buildPlayerProfile(name, playerMatches, playerRow) {
  const games = [];
  for (const m of playerMatches || []) {
    const p = (m.participants || []).find((x) => x.tracked && x.name === name);
    if (p) games.push(buildGameRow(m, p));
  }

  const n = games.length;
  const wins = games.filter((g) => g.win).length;
  const recent = games.slice(0, 10);

  const champMap = new Map();
  for (const g of games) {
    const key = g.champ || '未知';
    const c = champMap.get(key) || { champ: key, games: 0, wins: 0 };
    c.games++;
    if (g.win) c.wins++;
    champMap.set(key, c);
  }
  const champions = [...champMap.values()]
    .sort((a, b) => b.games - a.games)
    .slice(0, 6)
    .map((c) => ({ ...c, winRate: round(c.wins / c.games, 3) }));

  const posMap = new Map();
  for (const g of games) {
    const key = g.pos || '未知';
    const c = posMap.get(key) || { pos: key, games: 0, wins: 0 };
    c.games++;
    if (g.win) c.wins++;
    posMap.set(key, c);
  }
  const positions = [...posMap.values()]
    .map((c) => ({ ...c, winRate: round(c.wins / c.games, 3) }))
    .sort((a, b) => b.games - a.games);

  const avgOf = (key, digits = 1) => round(avg(games.map((g) => g[key])), digits);
  const avgDiff = (key, digits = 0) => {
    const vals = games.map((g) => g[key]).filter((v) => v != null && Number.isFinite(v));
    return vals.length ? round(avg(vals), digits) : null;
  };
  const diffText = (value, unit) => {
    if (value == null) return '无对位数据';
    if (Math.abs(value) < 1e-9) return '持平';
    const num = unit === '金币' ? round(Math.abs(value), 0) : round(Math.abs(value), 1);
    return `${value > 0 ? '领先' : '落后'} ${num} ${unit}`;
  };
  const dEarly = round(avg(games.map((g) => g.dEarly)), 2);
  const dMid = round(avg(games.map((g) => g.dMid)), 2);
  const dLate = round(avg(games.map((g) => g.dLate)), 2);
  const mainDeath = dEarly >= dMid && dEarly >= dLate ? '0到10分钟' : dMid >= dLate ? '10到20分钟' : '20分钟后';
  const mainPos = positions.length ? positions[0] : null;

  return {
    '玩家': name,
    '总场次': n,
    '总胜场': wins,
    '总胜率': round(n ? wins / n : 0, 3),
    '主玩位置': mainPos ? `${mainPos.pos}（${mainPos.games} 场，胜率 ${mainPos.winRate}）` : '未知',
    '位置分布': positions.map((c) => ({
      '位置': c.pos,
      '场次': c.games,
      '胜场': c.wins,
      '胜率': c.winRate,
    })),
    '整体表现': {
      '平均击杀': avgOf('k'),
      '平均死亡': avgOf('d'),
      '平均助攻': avgOf('a'),
      '平均KDA': round(avg(games.map((g) => g.kda)), 2),
      '伤害占比': avgOf('dmgShare', 3),
      '经济占比': avgOf('goldShare', 3),
      '参团率': avgOf('kp', 3),
      '分均视野': avgOf('visionPerMin', 2),
      '分均经济': avgOf('goldPerMin', 0),
      '分均补刀': avgOf('csPerMin', 2),
      '自算评分_仅参考_有位置偏差': playerRow && Number.isFinite(playerRow.avgScore) ? playerRow.avgScore : null,
    },
    '对线期与同位置对位玩家对比': {
      '10分钟经济': avgDiff('gold10', 0),
      '10分钟补刀': avgDiff('cs10', 1),
      '10分钟经济差': diffText(avgDiff('goldDiff10', 0), '金币'),
      '10分钟补刀差': diffText(avgDiff('csDiff10', 1), '刀'),
      '15分钟经济差': diffText(avgDiff('goldDiff15', 0), '金币'),
      '15分钟补刀差': diffText(avgDiff('csDiff15', 1), '刀'),
    },
    '死亡分布_平均每场': {
      '0到10分钟': dEarly,
      '10到20分钟': dMid,
      '20分钟后': dLate,
      '主要死亡时段': mainDeath,
    },
    '野怪与推塔_总次数': {
      '参与争夺的史诗野怪': games.reduce((s, g) => s + g.contested, 0),
      '抢龙击杀': games.reduce((s, g) => s + g.steals, 0),
      '击杀史诗野怪': games.reduce((s, g) => s + g.monsterKills, 0),
      '推塔': games.reduce((s, g) => s + g.towerKills, 0),
    },
    '队内排名_平均_1为最高': {
      '伤害': round(avg(games.map((g) => g.rankDmg)), 2),
      '经济': round(avg(games.map((g) => g.rankGold)), 2),
      '视野': round(avg(games.map((g) => g.rankVision)), 2),
      '参团': round(avg(games.map((g) => g.rankKp)), 2),
    },
    '最近10场': {
      '场次': recent.length,
      '胜场': recent.filter((g) => g.win).length,
      '胜率': round(recent.length ? recent.filter((g) => g.win).length / recent.length : 0, 3),
    },
    '英雄池_前6': champions.map((c) => ({
      '英雄': c.champ,
      '场次': c.games,
      '胜场': c.wins,
      '胜率': c.winRate,
    })),
    '最近10场明细': recent.map(compactRow),
  };
}

/* ---------------- GLM 调用 ---------------- */

function parseReview(text) {
  if (!text) return null;
  const raw = String(text).trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;

  let obj;
  try {
    obj = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;

  const pick = (...keys) => {
    for (const k of keys) {
      if (obj[k] != null) return obj[k];
    }
    return null;
  };
  const toStr = (v) => {
    if (typeof v === 'string') return v.trim();
    if (v && typeof v === 'object') {
      const s = v.text || v.point || v.content || v.title || '';
      return typeof s === 'string' ? s.trim() : '';
    }
    return '';
  };
  const toList = (v) => {
    if (!Array.isArray(v)) return [];
    return v
      .map(toStr)
      .filter(Boolean)
      .slice(0, MAX_ITEMS)
      .map((s) => s.slice(0, MAX_ITEM_LEN));
  };

  const summary = toStr(pick('summary', '总结', 'overview')).slice(0, MAX_ITEM_LEN);
  const strengths = toList(pick('strengths', '优点'));
  const weaknesses = toList(pick('weaknesses', 'weakness', '待改进', '缺点'));
  const advice = toList(pick('advice', 'suggestions', '建议'));
  const evidence = toList(pick('evidence', '依据', '数据依据'));

  if (!summary && !weaknesses.length) return null;
  return { summary, strengths, weaknesses, advice, evidence };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fetchWithTimeout(url, options, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

async function callGLM({ apiKey, model, playerName, profile, previousReview, newRows }) {
  const userPayload = {
    task: '基于玩家画像给出锐评。若提供 previousReview，请保留仍成立的结论并结合新增对局修订。',
    player: playerName,
    说明: [
      '占比与胜率均为 0-1 小数。',
      '对线期的“差”= 本人数值 - 同位置对位玩家数值，正数表示领先。',
      '死亡分布为平均每场次数。',
      '队内排名 1 为全队最高，5 为最低。',
      '画像没有提供的指标（对线击杀、承伤、眼位数量、出装、技能加点等）一律不得推测。',
    ],
    profile,
    previousReview: previousReview || null,
    newGames: newRows,
  };
  const body = {
    model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(userPayload) },
    ],
    temperature: 0.2,
    max_tokens: 1000,
    stream: false,
    thinking: { type: 'disabled' },
  };
  const promptChars = body.messages.reduce((s, m) => s + m.content.length, 0);
  const started = Date.now();
  let attempts = 0;
  let lastError = null;

  const backoff = (i) => {
    const base = Math.min(60000, 2000 * 2 ** i);
    const jitter = Math.floor(Math.random() * 1500);
    return base + jitter;
  };

  for (let i = 0; i < 5; i++) {
    attempts++;
    try {
      const res = await fetchWithTimeout(
        API_URL,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + apiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        90000
      );
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* 非 JSON 响应 */
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${text.slice(0, 160)}`);
        err.httpStatus = res.status;
        lastError = err;
        if (res.status === 429 || res.status >= 500) {
          const retryAfter = parseInt(res.headers.get('retry-after') || '0', 10);
          const wait = retryAfter > 0 ? Math.min(60000, retryAfter * 1000) : backoff(i);
          console.log(`    限流，${(wait / 1000).toFixed(1)}s 后重试 (${i + 1}/5)`);
          await sleep(wait);
          continue;
        }
        break;
      }
      const content = json?.choices?.[0]?.message?.content || '';
      const review = parseReview(content);
      if (!review) {
        lastError = new Error('模型输出无法解析为 JSON');
        if (i < 4) {
          await sleep(backoff(i));
          continue;
        }
        break;
      }
      return {
        review,
        usage: json?.usage || null,
        requestId: json?.id || '',
        httpStatus: res.status,
        attempts,
        durationMs: Date.now() - started,
        promptChars,
        responseChars: content.length,
      };
    } catch (err) {
      lastError = err;
      await sleep(1500 * (i + 1));
    }
  }

  const err = lastError || new Error('未知错误');
  err.attempts = attempts;
  err.durationMs = Date.now() - started;
  err.promptChars = promptChars;
  throw err;
}

/* ---------------- 状态与日志 ---------------- */

function loadReviewState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (s && typeof s === 'object' && s.players && typeof s.players === 'object') {
      return { version: STATE_VERSION, ...s, players: s.players };
    }
  } catch {
    /* 首次运行或文件损坏 */
  }
  return { version: STATE_VERSION, players: {} };
}

function saveReviewState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.warn('[锐评] 状态写入失败：' + (err?.message || err));
  }
}

function writeLog(logDir, record) {
  try {
    fs.mkdirSync(logDir, { recursive: true });
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const file = path.join(logDir, `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n', 'utf8');
  } catch {
    /* 日志失败不影响主流程 */
  }
}

function toPublicReview(record, pendingGames) {
  const r = record.review || {};
  return {
    summary: r.summary || '',
    strengths: r.strengths || [],
    weaknesses: r.weaknesses || [],
    advice: r.advice || [],
    evidence: r.evidence || [],
    basedGames: record.basedGames || (record.analyzedGameIds || []).length || 0,
    updatedAt: record.updatedAt || '',
    model: record.model || DEFAULT_MODEL,
    ...(pendingGames ? { pendingGames } : {}),
  };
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

/* ---------------- 主入口 ---------------- */

export async function analyzePlayers({ rootDir, players, matches, apiKey }) {
  const statePath = path.join(rootDir, 'data', 'review.json');
  const logDir = path.join(rootDir, 'data', 'api-logs');
  const cfg = loadGlmConfig(rootDir);
  const key = apiKey !== undefined ? apiKey : cfg.apiKey;
  const model = cfg.model || process.env.GLM_MODEL || DEFAULT_MODEL;
  const state = loadReviewState(statePath);

  const matchesByName = new Map();
  for (const m of matches || []) {
    for (const p of m.participants || []) {
      if (!p.tracked || !p.name) continue;
      if (!matchesByName.has(p.name)) matchesByName.set(p.name, []);
      matchesByName.get(p.name).push(m);
    }
  }

  const reviews = {};
  const pending = [];
  const eligible = (players || []).filter((p) => (matchesByName.get(p.name) || []).length >= MIN_GAMES);

  for (const player of eligible) {
    const playerMatches = matchesByName.get(player.name) || [];
    const gameIds = playerMatches.map((m) => Number(m.gameId));
    const prev = state.players[player.name];
    const prevIds = new Set(prev?.analyzedGameIds || []);
    const newIds = gameIds.filter((id) => !prevIds.has(id));

    if (prev && newIds.length === 0) {
      reviews[player.name] = toPublicReview(prev, 0);
      continue;
    }
    pending.push({ player, playerMatches, gameIds, newIds });
  }

  if (pending.length) {
    console.log(`\n锐评：${eligible.length} 人达到 ${MIN_GAMES} 场门槛，其中 ${pending.length} 人有新对局需分析`);
  } else {
    console.log(`\n锐评：没有需要分析的新对局（${eligible.length} 人达到门槛）`);
  }

  if (pending.length && !key) {
    console.warn(
      `[锐评] 未找到本地 glm.json 中的 apiKey，本次跳过 ${pending.length} 人的锐评分析，保留历史结果。`
    );
    for (const item of pending) {
      const prev = state.players[item.player.name];
      if (prev) reviews[item.player.name] = toPublicReview(prev, item.newIds.length);
    }
    return { reviews, minGames: MIN_GAMES };
  }

  await mapLimit(pending, CONCURRENCY, async ({ player, playerMatches, gameIds, newIds }) => {
    const prev = state.players[player.name];
    const profile = buildPlayerProfile(player.name, playerMatches, player);
    const newSet = new Set(newIds);
    const newRows = [];
    for (const m of playerMatches) {
      if (!newSet.has(Number(m.gameId))) continue;
      const p = (m.participants || []).find((x) => x.tracked && x.name === player.name);
      if (p) newRows.push(compactRow(buildGameRow(m, p)));
      if (newRows.length >= 15) break;
    }

    console.log(
      `  [锐评] ${player.name}：${prev ? `新增 ${newIds.length} 场` : `首次分析 ${gameIds.length} 场`} → ${model}`
    );

    try {
      const out = await callGLM({
        apiKey: key,
        model,
        playerName: player.name,
        profile,
        previousReview: prev?.review || null,
        newRows,
      });
      const record = {
        review: out.review,
        analyzedGameIds: gameIds,
        basedGames: gameIds.length,
        lastGameId: gameIds[0] || null,
        newGames: newIds.length,
        model,
        updatedAt: new Date().toISOString(),
      };
      state.players[player.name] = record;
      saveReviewState(statePath, state);
      reviews[player.name] = toPublicReview(record, 0);
      writeLog(logDir, {
        player: player.name,
        model,
        games: gameIds.length,
        newGames: newIds.length,
        status: 'ok',
        httpStatus: out.httpStatus,
        attempts: out.attempts,
        durationMs: out.durationMs,
        promptChars: out.promptChars,
        responseChars: out.responseChars,
        usage: out.usage,
        requestId: out.requestId,
      });
      console.log(`  [锐评] ${player.name} 完成（${(out.durationMs / 1000).toFixed(1)}s）`);
    } catch (err) {
      if (prev) reviews[player.name] = toPublicReview(prev, newIds.length);
      writeLog(logDir, {
        player: player.name,
        model,
        games: gameIds.length,
        newGames: newIds.length,
        status: 'error',
        httpStatus: err?.httpStatus || 0,
        attempts: err?.attempts || 0,
        durationMs: err?.durationMs || 0,
        promptChars: err?.promptChars || 0,
        responseChars: 0,
        usage: null,
        error: String(err?.message || err).slice(0, 300),
      });
      console.warn(`  [锐评] ${player.name} 失败：${err?.message || err}（保留历史结果）`);
    }
  });

  saveReviewState(statePath, state);
  return { reviews, minGames: MIN_GAMES };
}
