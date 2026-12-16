/** 只重跑指定玩家的锐评 */
import fs from 'node:fs';
import path from 'node:path';
import { analyzePlayers } from './review.mjs';

const ROOT = path.resolve('.');
const target = process.argv[2]; // 可选：指定玩家名

const w = {};
const file = fs.readFileSync(path.join(ROOT, 'data.js'), 'utf8');
new Function('window', file)(w);
const existing = w.LOL_DATA;
// 保留增量地址那一行，避免重写后页面失去 Gist 增量
const deltaUrlLine = (file.match(/window\.LOL_DATA_DELTA_URL = .*;/g) || []).join('\n');

const players = target ? existing.players.filter((p) => p.name.includes(target)) : existing.players;
const { reviews, minGames } = await analyzePlayers({ rootDir: ROOT, players, matches: existing.matches });

// 合并到现有 reviews
const merged = { ...(existing.reviews || {}), ...reviews };
const payload = { ...existing, reviews: merged, reviewMinGames: minGames, generatedAt: new Date().toISOString() };
fs.writeFileSync(
  path.join(ROOT, 'data.js'),
  'window.LOL_DATA = ' + JSON.stringify(payload) + ';\n' + (deltaUrlLine ? deltaUrlLine + '\n' : ''),
  'utf8'
);
console.log(`\ndata.js 已更新（共 ${Object.keys(merged).length} 人锐评）`);
