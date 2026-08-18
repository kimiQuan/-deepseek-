#!/usr/bin/env node
/*
 * oc_cost.js —— 橘瓣 OrangeChat 实时对话成本监控
 *
 * 原理:轮询手机正式版 Room 库 message_node(消息 JSON 里带 usage token)。每条消息一个 node:
 *   - user node(无 usage)记录"你刚发了什么"
 *   - assistant node(带 usage)= 一次 API 调用,紧邻一条近期 user node → 对话回复;
 *     否则 → 主动/自动消息(定时轮询触发,你并没有发新消息):生成后存活 >SETTLE_MS = 已保留(发出),
 *     几秒内被删 = 自决 [PASS]。
 * 每次新回复出现,按 DeepSeek 价格表实时算这一句要付多少钱,重点看输入里【缓存命中/未命中】的分布
 * (缓存命中只收 ¥0.02/M,未命中收 ¥1/M,差距 50 倍)。
 *
 * 用法:
 *   node oc_cost.js                  # 实时监控(默认 deepseek-v4-flash 价)
 *   node oc_cost.js --pro            # 用 deepseek-v4-pro 价
 *   node oc_cost.js --backfill 10    # 算最近 10 条已有消息的价钱(回顾/验证)
 *   Ctrl+C 退出
 *
 * 依赖:Node.js(>=22)、adb wifi 已连、正式版已迁移为 debug 可 run-as。
 */

const { spawnSync } = require('node:child_process');

// ---------- 配置 ----------
const ADB = 'C:/Users/user01/AppData/Local/Microsoft/WinGet/Packages/Google.PlatformTools_Microsoft.Winget.Source_8wekyb3d8bbwe/platform-tools/adb.exe';
const PKG = 'me.rerere.orangechat';                       // 正式版(用户在手机上聊天的那版)
const DB = `/data/data/${PKG}/databases/rikka_hub`;
const POLL_MS = 1500;        // 轮询间隔(<=2s 才抓得住被删的 [PASS] 瞬逝消息)
const SETTLE_MS = 6000;      // 新消息存活超过此时长 = 命中/已保留
const FRESH_MS = 5 * 60 * 1000; // user 消息超过这个时长才算"旧语境",assistant 节点归为偷看
const SEARCH = { flash: { miss: 1.0, hit: 0.02, out: 2.0 }, pro: { miss: 3.0, hit: 0.025, out: 6.0 } };

const argv = process.argv.slice(2);
const TIER = argv.includes('--pro') ? 'pro' : 'flash';
const P = SEARCH[TIER];
const BACKFILL = argv.includes('--backfill');
const NODE_FIELDS = `rowid || '~' || conversation_id || '~' || node_index || '~' || messages`;

// ---------- adb / sqlite ----------
function adb(...args) {
  const r = spawnSync(ADB, args, { encoding: 'utf8', timeout: 15000 });
  if (r.status !== 0) throw new Error('adb 失败: ' + (r.stderr || r.stdout || 'offline?'));
  return r.stdout;
}
// SQL 里的 `>` 对设备 shell 是重定向,双引号包住即可(adb 拼命令行原样保留)
function sql(query) {
  return adb('shell', 'run-as', PKG, '/system/bin/sqlite3', '-noheader', '-separator', '~', DB, `"${query}"`)
    .split('\n').map(s => s.trim()).filter(Boolean);
}

// ---------- 解析 / 计价 ----------
function cny(n) { return '¥' + n.toFixed(n < 0.01 ? 5 : 3); }

function costOf(u) {
  if (!u) return null;
  const pt = u.promptTokens || 0, ct = u.completionTokens || 0;
  const hit = Math.min(u.cachedTokens || 0, pt);
  const miss = pt - hit;
  return { miss, hit, out: ct, total: (miss * P.miss + hit * P.hit + ct * P.out) / 1e6 };
}

function textOf(m) {
  if (!m || typeof m !== 'object') return '';
  if (Array.isArray(m.parts)) {
    return m.parts.filter(p => p && p.type === 'text' && p.text).map(p => p.text).join(' ').trim();
  }
  if (typeof m.content === 'string') return m.content.trim();
  return '';
}

function tsOf(m) {
  const s = (m && (m.createdAt || (m.parts && m.parts[0] && m.parts[0].createdAt))) || '';
  if (typeof s === 'string' && s) {
    const t = Date.parse(s);
    if (!isNaN(t)) return t;
  }
  return null;
}

function clip(s, n) {
  s = (s || '').replace(/\s+/g, ' ');
  return s.length > n ? s.slice(0, n) + '…' : s;
}

// rowid~conv~node_index~messages(messages 可能含 '~',只拆前三个分隔符)
function parseNode(raw) {
  const i1 = raw.indexOf('~'), i2 = raw.indexOf('~', i1 + 1), i3 = raw.indexOf('~', i2 + 1);
  if (i1 < 0 || i2 < 0 || i3 < 0) return null;
  let msgs = [];
  try { msgs = JSON.parse(raw.slice(i3 + 1)); } catch (e) { return null; }
  return { rowid: +raw.slice(0, i1), conv: raw.slice(i1 + 1, i2), nodeIndex: +raw.slice(i2 + 1, i3), msgs };
}

function summarize(node) {
  const m = node.msgs[0] || {};
  const role = (m.role || '').toUpperCase();
  return { role, text: textOf(m), usage: m.usage || null, c: costOf(m.usage), ts: tsOf(m) };
}

// ---------- 状态 ----------
let baseMax = 0;
let titles = {};                    // conv -> title
let lastUser = {};                  // conv -> {rowid, text, ts, used}
const processed = new Set();        // 已上报过的 rowid
let pending = new Map();            // 偷看 node: rowid -> {info, firstSeen}
let nChat = 0, nPeek = 0, sumChat = 0, sumPeek = 0;

function refreshTitles() {
  try {
    sql(`SELECT id || '~' || title FROM ConversationEntity`).forEach(row => {
      const i = row.indexOf('~');
      if (i > 0) titles[row.slice(0, i)] = row.slice(i + 1);
    });
  } catch (e) {}
}
function init() {
  refreshTitles();
  const m = sql('SELECT MAX(rowid) FROM message_node');
  baseMax = m.length ? parseInt(m[0], 10) : 0;
  console.log(`[oc_cost] 监控 ${PKG} · DeepSeek ${TIER}(输入¥${P.miss}/M 缓存¥${P.hit}/M 输出¥${P.out}/M) · 基线 rowid=${baseMax}`);
}

function who(conv) { return titles[conv] || '?'; }

function reportReply(node, info) {
  console.log(`[${new Date().toTimeString().slice(0, 8)}] [对话·${clip(who(node.conv), 10)}] 你:"${clip(info.text, 26)}" → AI:"${clip(node.asstText, 24)}"`);
  if (info.c) console.log(`         tokens: 输入${info.c.miss + info.c.hit}(缓存命中${info.c.hit} + 未命中${info.c.miss}) 输出${info.c.out} → 本句 ${cny(info.c.total)}`);
  else console.log(`         tokens: (无 usage 记录)`);
}
function reportPeek(node, info, tag) {
  const t = new Date().toTimeString().slice(0, 8);
  console.log(`[${t}] [主动·${clip(who(node.conv), 10)}] 自动消息${tag ? ' ' + tag : ''}`);
  if (info.c) console.log(`         tokens: 输入${info.c.miss + info.c.hit}(缓存命中${info.c.hit} + 未命中${info.c.miss}) 输出${info.c.out} → ${cny(info.c.total)}`);
  else console.log(`         tokens: (无 usage 记录)`);
}

// ---------- 处理一条新 node ----------
function handleNewNode(raw) {
  const node = parseNode(raw);
  if (!node || processed.has(node.rowid)) return;
  const info = summarize(node);

  if (info.role === 'USER') {
    lastUser[node.conv] = { rowid: node.rowid, text: info.text, ts: info.ts, used: false };
    processed.add(node.rowid);
    return;
  }
  if (info.role !== 'ASSISTANT') { processed.add(node.rowid); return; }

  const u = lastUser[node.conv];
  const fresh = u && !u.used && u.rowid < node.rowid &&
    (BACKFILL || !u.ts || !info.ts || info.ts - u.ts < FRESH_MS); // backfill 不看新旧
  if (fresh) {
    u.used = true;
    node.asstText = info.text;
    reportReply(node, { text: u.text, c: info.c });
    if (info.c) { sumChat += info.c.total; nChat++; }
    processed.add(node.rowid);
  } else {
    // 偷看/自动消息:先报,再等 settle 判命中/未命中
    reportPeek(node, info);
    pending.set(node.rowid, { info, firstSeen: Date.now(), conv: node.conv });
    processed.add(node.rowid);
    if (info.c) { sumPeek += info.c.total; nPeek++; }
  }
}

function settlePending() {
  if (!pending.size) return;
  const ids = [...pending.keys()].join(',');
  let alive = new Set();
  try { alive = new Set(sql(`SELECT rowid FROM message_node WHERE rowid IN (${ids})`)); } catch (e) { return; }
  const now = Date.now();
  for (const [rid, p] of pending) {
    const gone = !alive.has(String(rid));
    const settled = now - p.firstSeen > SETTLE_MS;
    if (gone) {
      if (p.info.c) reportPeek({ conv: p.conv }, p.info, '→ 自决 [PASS] 已删除');
      pending.delete(rid);
    } else if (settled) {
      if (p.info.c) reportPeek({ conv: p.conv }, p.info, '→ 已保留(已发出)');
      pending.delete(rid);
    }
  }
}

// ---------- 主流程 ----------
function pollOnce() {
  const m = sql('SELECT MAX(rowid) FROM message_node');
  const curMax = m.length ? parseInt(m[0], 10) : 0;
  if (curMax === 0) return;

  // 新出现/瞬逝的行(rowid > 基线;瞬逝 [PASS] 会插一条又删,基线只在 settle 完才推进)
  sql(`SELECT ${NODE_FIELDS} FROM message_node WHERE rowid > ${baseMax}`).forEach(handleNewNode);

  settlePending();

  if (pending.size === 0 && curMax > baseMax) baseMax = curMax;
  if (Date.now() % 30000 < POLL_MS) refreshTitles();

  console.log(`--- 累计: 对话 ${nChat} 次 ${cny(sumChat)} · 偷看 ${nPeek} 次 ${cny(sumPeek)} · 合计 ${cny(sumChat + sumPeek)} ---`);
}

function main() {
  if (BACKFILL) {
    const n = parseInt(argv[argv.indexOf('--backfill') + 1], 10) || 10;
    init();
    sql(`SELECT ${NODE_FIELDS} FROM message_node ORDER BY rowid DESC LIMIT ${n}`).reverse().forEach(handleNewNode);
    console.log(`--- 回顾最近 ${n} 条 node:对话 ${nChat} 次 ${cny(sumChat)} · 偷看 ${nPeek} 次 ${cny(sumPeek)} ---`);
    return;
  }
  init();
  setInterval(pollOnce, POLL_MS);
  console.log('Ctrl+C 退出。去跟谢烬聊天,每句话的缓存命中/未命中 + 成本实时显示;主动消息几秒内判自决 [PASS] 还是保留。');
}
main();
