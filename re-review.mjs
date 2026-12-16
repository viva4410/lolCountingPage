/**
 * 离线锐评：跳过 LCU，直接基于本地缓存的 matches 全量重跑锐评。
 * 用法：node re-review.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { analyzePlayers } from './review.mjs';

const ROOT = path.resolve('.');

// 直接读 data.js 里的 matches/players（data.js 是 window.LOL_DATA = {...} 形式）
const file = fs.readFileSync(path.join(ROOT, 'data.js'), 'utf8');
const w = {};
new Function('window', file)(w);
const existing = w.LOL_DATA;
// 保留增量地址那一行，避免锐评重写后页面失去 Gist 增量
const deltaUrlLine = (file.match(/window\.LOL_DATA_DELTA_URL = .*;/g) || []).join('\n');

console.log(`离线锐评：${existing.matches.length} 场对局，${existing.players.length} 名玩家`);

const { reviews, minGames } = await analyzePlayers({
  rootDir: ROOT,
  players: existing.players,
  matches: existing.matches,
});

// 重新生成 data.js，把 reviews 注入
const payload = { ...existing, reviews, reviewMinGames: minGames, generatedAt: new Date().toISOString() };
const localContent = 'window.LOL_DATA = ' + JSON.stringify(payload) + ';\n' + (deltaUrlLine ? deltaUrlLine + '\n' : '');
fs.writeFileSync(path.join(ROOT, 'data.js'), localContent, 'utf8');

console.log(`\ndata.js 已更新（含 ${Object.keys(reviews).length} 人锐评）`);
console.log('线上部署请执行：update-deploy.ps1');
