/**
 * build-launcher-metadata.mjs — 生成 Ellen Launcher 可直接反序列化的元数据快照。
 *
 * 输出（默认 build/launcher/，再由 build-api.mjs 镜像到 dist/api/launcher/ 交给 Worker）：
 *   Avatar/<id>.json            每角色一个完整对象（对应 Launcher 的 MetadataFileStrategies.Avatar）
 *   Weapon.json                 武器数组（对应 MetadataFileStrategies.Weapon）
 *   launcher-metadata.zip       上面两者的打包（Launcher 一次下载，不用发 120+ 个请求）
 *   manifest.json               版本 / 数量 / 逐文件 sha256 / zip 的 sha256（供 Launcher 增量同步）
 *
 * 排序口径（与 Launcher 现有观感一致）：
 *   角色：版本倒序 → 同版本 id 倒序（B 方案由 Sort 稳定表达，不按名次编号）
 *   武器：星级倒序 → 版本倒序 → id 倒序   （B 方案：5★ 全部置顶）
 *
 * 用法：node scripts/build-launcher-metadata.mjs [--out=<dir>] [--only=avatar|weapon] [--no-zip]
 *       [--launcher-metadata=<launcher 内置表目录>] [--no-assets] [--no-support]
 *
 * 随 zip 额外下发（A1/A2/A5，缺表则 Launcher 回退内置快照）：
 *   MonsterCurve.json / AvatarCurve.json / WeaponCurve.json / DisplayItem.json / Monster.json
 *
 * 随 zip 额外下发（P1-A，见 scripts/lib/launcher-support.mjs）：
 *   Reliquary/ReliquarySet/ReliquaryMainAffix/ReliquaryMainAffixLevel/ReliquarySubAffix、
 *   CookRecipe、Combine（沿用随包表）+ TowerSchedule / RoleCombatSchedule / HardChallengeSchedule
 *   （随包表 + 从 wiki 周期数据推导的新期）。Launcher 的 MetadataFileStrategies 都已登记这些文件名，
 *   进 ZIP 后就会覆盖随包旧表；新增文件对旧客户端只是被忽略，不改变解析逻辑。
 */
import { mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { ensureTables } from './lib/aog.mjs';
import { createZip } from './lib/zip.mjs';
import { syncLauncherAssets, ASSET_STORE } from './lib/assets.mjs';
import { buildSupportTables } from './lib/launcher-support.mjs';
import {
  buildLauncherAvatar, buildLauncherWeapon, buildLauncherSupportTables,
  reportUnknownEnums, DEFAULT_BEGIN_TIME,
} from './lib/launcher-build.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${k}=`));
  return hit ? hit.slice(k.length + 3) : d;
};
/* 默认写到 build/ 而不是 dist/api/：`vite build` 会清空 dist，
   build-api.mjs 负责把这里的产物镜像进 dist/api/launcher/ */
const OUT = resolve(ROOT, arg('out', 'build/launcher'));
const ONLY = arg('only', '');
const NO_ZIP = process.argv.includes('--no-zip');
const NO_ASSETS = process.argv.includes('--no-assets');
/* 支持表（圣遗物 / CookRecipe / Combine / 三类周期排期）默认随包下发，--no-support 可跳过 */
const NO_SUPPORT = process.argv.includes('--no-support');

/* A1/A2/A5：曲线与展示表随 zip 下发。
 * 数据源用 launcher 仓库内置表（同一份游戏数据），不在 ellen.wiki 侧重算——重算只会漂移。
 * 路径可用 --launcher-metadata=<dir> 覆盖；缺表时记 problem，不静默当作成功。 */
const LAUNCHER_META = resolve(
  ROOT,
  arg('launcher-metadata', '../ellen-launcher/src/Ellen.Launcher/Ellen.Launcher/Resource/Metadata/Genshin/CHS'),
);

/* 下游 launcher 会优先读 zip 内同名表；缺一张就回退内置快照（诊断页会标「内置兜底」）。
 * MonsterCurve 必须保留 Type 12 = GROW_CURVE_DEFENSE，verify-contracts 会直接解 zip 校验。
 * Monster.json 也属图鉴：Resistance / 抗性档位读它的 BaseValue.*SubHurt（474/562）。 */
const SHARED_TABLES = ['MonsterCurve.json', 'AvatarCurve.json', 'WeaponCurve.json', 'DisplayItem.json', 'Monster.json'];

/* ===================== 读取站内清单（拿版本号） ===================== */

const listJson = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : []);
const readJson = (p) => JSON.parse(readFileSync(p, 'utf-8'));

const verOf = (v) => {
  const m = /^(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
};
/** 版本倒序（7.10 > 7.9，必须按数字比） */
const verDesc = (a, b) => {
  const [a1, a2] = verOf(a);
  const [b1, b2] = verOf(b);
  return b1 - a1 || b2 - a2;
};
/** 版本号 → 可比较的分值：7.2 → 702、7.10 → 710（minor 当两位） */
const verScore = (v) => {
  const [a, b] = verOf(v);
  return a * 100 + b;
};
/* ⚠️ Sort 必须是**稳定值**，不能按列表名次赋：否则新增一个角色会让所有文件的
   Sort 变化，manifest 全量失效、增量同步退化成全量。
   角色：版本分值 * 1000 + id 后五位（同版本 id 大的在前）
   武器：星级 * 1e6 + 版本分值 * 1000 + id 后五位（B 方案：5★ 全部置顶） */
const avatarSort = (c) => verScore(c.version) * 1000 + (Number(c.id) % 100000);
const weaponSort = (w) => (Number(w.rarity) || 0) * 1000000
  + verScore(w.version) * 1000 + (Number(w.id) % 100000);

/** 角色：同 id 多文件（旅行者各形态）取版本最高的那条 */
const characterRows = new Map();
for (const f of listJson(join(ROOT, 'content/characters'))) {
  const d = readJson(join(ROOT, 'content/characters', f));
  if (!d?.id) continue;
  const prev = characterRows.get(d.id);
  if (!prev || verDesc(d.version, prev.version) < 0) characterRows.set(d.id, d);
}
const characters = [...characterRows.values()]
  .sort((a, b) => verDesc(a.version, b.version) || b.id - a.id);

/** 旅行者各元素形态共用 avatarId 10000005，靠 skillDepotId 区分（上游没有独立 id） */
const TRAVELER_DEPOT = {
  '旅行者（风）': 504, '旅行者（岩）': 506, '旅行者（雷）': 507, '旅行者（草）': 508,
  '旅行者（水）': 503, '旅行者（火）': 502, '旅行者（冰）': 505,
};

/** 武器：星级倒序 → 版本倒序 → id 倒序 */
const weapons = listJson(join(ROOT, 'content/weapons'))
  .map((f) => readJson(join(ROOT, 'content/weapons', f)))
  .filter((d) => d?.id)
  .sort((a, b) => (b.rarity || 0) - (a.rarity || 0) || verDesc(a.version, b.version) || b.id - a.id);

/* ===================== 生成 ===================== */

await ensureTables([
  'avatar', 'depot', 'skill', 'proud', 'talent', 'avatarPromote', 'avatarCurve',
  'fetterInfo', 'fetterStory', 'fetters', 'costume', 'cookBonus', 'cookRecipe', 'material',
  'traceEffect',
  'weapon', 'weaponPromote', 'weaponCurve', 'equipAffix', 'textChs', 'textMedium',
]);

if (existsSync(OUT)) {
  try { rmSync(OUT, { recursive: true, force: true }); } catch { /* 沙箱下退化为覆盖 */ }
}
mkdirSync(join(OUT, 'Avatar'), { recursive: true });

const files = [];
const writeJson = (rel, obj) => {
  const p = join(OUT, rel);
  mkdirSync(dirname(p), { recursive: true });
  const body = JSON.stringify(obj, null, 2);
  writeFileSync(p, body, 'utf-8');
  files.push({
    /* manifest 里必须用正斜杠：Launcher 会拼 URL 路径，Windows 的 `\` 会断 */
    path: rel.replaceAll('\\', '/'),
    size: Buffer.byteLength(body),
    sha256: createHash('sha256').update(body).digest('hex'),
  });
};

const problems = [];
let avatarOk = 0;
let weaponOk = 0;
let supportOk = 0;
let attachmentCount = 0;

/* ===== 悬浮词条（{LINK#N<id>}名{/LINK}）=====
 * AOG 的 `TextMap_MediumCHS` 保留了游戏原生的 LINK 标记（169 条，`T()` 里 Medium 覆盖 TextMap），
 * 但 **AOG 没有导出释义表**（HyperlinkName），Launcher 点击词条时查不到名字与说明。
 * 释义来源（二者合并写入 HyperLinkName.json）：
 *   · 自建站 `content/characters/*.json` 的 `states`（角色页同套，按同角色+同词条名匹配）；
 *   · 官方静态种子 `scripts/seed/hyperlinks.json`（游戏 HyperLink 表的 CHS 内容，一次性落盘进仓库，
 *     构建时直接读，**不运行时调用任何外部 API**）。
 * 标记始终保留（AOG 原生 LINK 不剥）：能配上释义就弹名字+说明，配不上也保持可点（弹名字、说明留空），
 * 绝不编造释义。6 位及以下的老 id 走 Launcher 内置 HyperLinkName 表（114 条反应类）。 */
const linkCandidates = new Map(); // id → Map(词条名 → { text, count })

const stripTags = (s) => String(s ?? '')
  .replace(/<color=[^>]*>/gi, '')
  .replace(/<\/color>/gi, '')
  .replace(/<\/?i>/gi, '')
  .trim();

const LINK_RE = /\{LINK#N(\d+)\}([^{}]*?)\{\/LINK\}/g;

/** 角色档案里的状态词条：name → 释义 */
function collectStates(profile) {
  const map = new Map();
  for (const key of ['skills', 'passives', 'constellations']) {
    for (const item of profile?.[key] || []) {
      for (const st of item.states || []) {
        const name = stripTags(st.name);
        if (name && st.text && !map.has(name)) map.set(name, st.text);
      }
    }
  }
  return map;
}

function resolveLinks(desc, statesByName) {
  if (!desc || !desc.includes('{LINK#')) return desc;
  return desc.replace(LINK_RE, (whole, id, inner) => {
    if (Number(id) < 1e6) return whole; // 老 id：内置表里已有释义
    const text = stripTags(inner);
    /* 同一个 id 在正文里会带不同后缀（「侦测炉心」/「侦测炉心·稳态」），
       先找全名，再退回「·」前的主词条；都找不到就用标记里的原词 */
    const name = statesByName.has(text)
      ? text
      : (text.includes('·') && statesByName.has(text.split('·')[0]) ? text.split('·')[0] : text);
    const bucket = linkCandidates.get(id) || new Map();
    const hit = bucket.get(name) || { text: statesByName.get(name) || '', count: 0 };
    hit.count++;
    bucket.set(name, hit);
    linkCandidates.set(id, bucket);
    /* 始终保留 AOG 的游戏原生 LINK 标记；释义由 HyperLinkName.json 提供
       （官方种子 scripts/seed/hyperlinks.json + wiki 自带 states，二者合并） */
    return whole;
  });
}

function applyLinks(skill, statesByName) {
  skill.Description = resolveLinks(skill.Description, statesByName);
  if (skill.SpecialDescription) skill.SpecialDescription = resolveLinks(skill.SpecialDescription, statesByName);
}

if (!ONLY || ONLY === 'avatar') {
  characters.forEach((c, i) => {
    try {
      const obj = buildLauncherAvatar(c.id, {
        sort: avatarSort(c),
        beginTime: DEFAULT_BEGIN_TIME,
        depotId: TRAVELER_DEPOT[c.name],
      });
      if (!obj) { problems.push(`avatar ${c.id} ${c.name}: 上游缺数据`); return; }
      /* 描述里的悬浮词条：能配上释义的保留，配不上的剥成普通文字 */
      const statesByName = collectStates(characterRows.get(c.id));
      const depot = obj.SkillDepot;
      for (const skill of [depot.EnergySkill, ...(depot.Skills || []), ...(depot.Inherents || []),
        ...(depot.Talents || []), ...(depot.SpecialSkills || [])]) {
        if (skill) applyLinks(skill, statesByName);
      }
      writeJson(join('Avatar', `${c.id}.json`), obj);
      avatarOk++;
    } catch (e) {
      problems.push(`avatar ${c.id} ${c.name}: ${e.message}`);
    }
  });
}

if (!ONLY || ONLY === 'weapon') {
  const arr = [];
  weapons.forEach((w, i) => {
    try {
      const obj = buildLauncherWeapon(w.id, { sort: weaponSort(w) });
      if (!obj) { problems.push(`weapon ${w.id} ${w.name}: 上游缺数据`); return; }
      arr.push(obj);
      weaponOk++;
    } catch (e) {
      problems.push(`weapon ${w.id} ${w.name}: ${e.message}`);
    }
  });
  writeJson('Weapon.json', arr);
}

/* ===== 支持表：Material / AvatarPromote / WeaponPromote =====
 * 少了它们，快照里的新角色/新武器一打开图鉴页就 KeyNotFound。 */
if (!ONLY || ONLY === 'support') {
  const { materials, avatarPromotes, weaponPromotes } = buildLauncherSupportTables();
  writeJson('Material.json', materials);
  writeJson('AvatarPromote.json', avatarPromotes);
  writeJson('WeaponPromote.json', weaponPromotes);
  supportOk = materials.length;
}

/* ===== 词条释义表：HyperLinkName.json =====
 * Launcher 点击 `{LINK#N<id>}` 时用这张表弹 LinkPresenter（名字 + 释义）。
 *   - 优先用官方种子 scripts/seed/hyperlinks.json：游戏 HyperLinkExcelConfigData 的 CHS 内容，
 *     一次性从官方数据落盘进本仓库，构建时直接读，不再运行时调用任何外部 API；
 *   - wiki 自带的 states 作为补缺（覆盖 AOG 没有、官方种子也未收录的本地词条）。
 * 快照里有这张表就用快照的，没有会回退内置的 114 条旧表（6 位 id）。 */
let linkCount = 0;
{
  const seedPath = join(ROOT, 'scripts/seed/hyperlinks.json');
  const seed = (existsSync(seedPath) ? readJson(seedPath) : []) || [];

  /* wiki states 候选：id → 词条本名 + 释义（按出现次数 / 名字长度选本名）
     ⚠️ 必须先剔掉空名字：同一个 id 偶尔会有一处 {LINK#Nxxx}{/LINK} 空标签，
     它的 count 和非空写法一样多时，按「名字更短」排序会让空字符串胜出
     （瓦列里的 11370002「攻斥指令」就是这么变成空名的）。 */
  const wikiMap = new Map();
  for (const [id, bucket] of linkCandidates) {
    const named = [...bucket].filter(([name]) => name);
    if (!named.length) {
      continue;
    }

    const [name, hit] = named.sort(
      (a, b) => b[1].count - a[1].count || a[0].length - b[0].length,
    )[0];
    wikiMap.set(Number(id), { Id: Number(id), Name: name, Description: hit.text || '' });
  }

  /* 合并：先放 wiki 补缺，再用官方种子覆盖（种子权威） */
  const merged = new Map(wikiMap);
  for (const h of seed) {
    const id = Number(h.Id);
    merged.set(id, { Id: id, Name: h.Name, Description: h.Description || '' });
  }

  /* TextMap 兜底：词条释义的正文本来就在 TextMapCHS 里，只是 HyperlinkName 表没有导出到 AOG，
     所以 id → 文本哈希 的对应关系要自己维护（scripts/seed/hyperlinks-textmap.json，已逐条核对）。
     只有正文里确实出现词条名才采用，避免把技能说明错当成释义。 */
  const textMapPath = join(ROOT, 'scripts', '.cache', 'aog', 'TextMapCHS.json');
  const textMapPickPath = join(ROOT, 'scripts', 'seed', 'hyperlinks-textmap.json');
  let textMapFilled = 0;
  if (existsSync(textMapPath) && existsSync(textMapPickPath)) {
    const textMap = readJson(textMapPath) || {};
    const picks = readJson(textMapPickPath) || {};
    for (const [id, hash] of Object.entries(picks)) {
      if (String(id).startsWith('_')) continue;
      const entry = merged.get(Number(id));
      if (!entry || (entry.Description || '').trim()) continue;

      const raw = textMap[String(hash)];
      if (!raw) {
        problems.push(`hyperlink ${id} ${entry.Name}: TextMap ${hash} 不存在`);
        continue;
      }

      /* {PARAM#...} 是游戏按天赋等级实时替换的数值，静态快照取不到，写成「若干」而不是编一个数 */
      const text = stripTags(raw)
        .replace(/\{PARAM#[^}]*\}/g, '若干')
        .replace(/\{SPRITE#[^}]*\}/g, '')
        .trim();
      /* 词条名可能带「」（如「剑气」），正文里未必带括号，比对时去掉 */
      const plainName = entry.Name.replace(/[「」]/g, '');
      if (!text.includes(plainName)) {
        problems.push(`hyperlink ${id} ${entry.Name}: TextMap ${hash} 正文不含词条名，已跳过`);
        continue;
      }

      entry.Description = text;
      textMapFilled++;
    }
  }

  if (merged.size) {
    const list = [...merged.values()].sort((a, b) => a.Id - b.Id);
    writeJson('HyperLinkName.json', list);
    linkCount = list.length;

    const empty = list.filter((x) => !(x.Description || '').trim());
    if (textMapFilled) {
      console.log(`  词条：TextMap 补描述 ${textMapFilled} 条`);
    }
    if (empty.length) {
      /* 这些是 TextMap 里确实没有独立释义段的系统词条（如「夜魂加持」「剑气」），
         保持留空，界面上只显示名字；新增词条如果出现在这里，说明需要补一条 seed。 */
      console.log(`  词条：无独立释义 ${empty.length} 条 → ${empty.map((x) => x.Name).join('、')}`);
    }
  }
}

/* ===== 深境楼层表：随快照下发 =====
 * TowerFloor/TowerLevel 原先只随包，导致新期次的楼层/怪物必须重装才生效
 * （124 期第 11/12 层就是这么空的）。这里把 launcher 仓库里的当前版本一并写进快照，
 * 客户端优先读同步目录，以后补楼层只改数据、不用再发版。 */
for (const name of ['TowerFloor.json', 'TowerLevel.json']) {
  const src = resolve(
    ROOT, '..', 'ellen-launcher', 'src', 'Ellen.Launcher', 'Ellen.Launcher',
    'Resource', 'Metadata', 'Genshin', 'CHS', name,
  );
  if (!existsSync(src)) {
    problems.push(`深境楼层表缺失：${src}`);
    continue;
  }
  try {
    writeJson(name, JSON.parse(readFileSync(src, 'utf-8')));
  } catch (e) {
    problems.push(`深境楼层表解析失败：${name}：${e.message}`);
  }
}

/* ===== 元素附着及产球（与 /api/attachment 同源，均出自 src/data/characters.js） =====
 * 启动器原本把这份数据随包固化成 Resource/CombatNotes/AvatarCombatNotes.json，
 * 只能靠重新发版更新；放进快照后跟角色/武器一起自动同步。
 * 字段形状与 /api/attachment 完全一致：{ elementLabels, elementIds, weaponTypes, characters } */
try {
  const attachPath = join(ROOT, 'src/data/characters.js');
  if (existsSync(attachPath)) {
    const mod = await import(pathToFileURL(attachPath).href);
    const characters = mod.characters || {};
    writeJson('Attachment.json', {
      elementLabels: mod.elementLabels,
      elementIds: mod.elementIds,
      weaponTypes: mod.weaponTypes,
      characters,
    });
    attachmentCount = Object.values(characters).reduce((n, list) => n + (list?.length || 0), 0);
  } else {
    problems.push('未找到 src/data/characters.js，跳过 Attachment.json');
  }
} catch (e) {
  problems.push(`Attachment.json 生成失败：${e.message}`);
}

reportUnknownEnums();

/* ===== 图标资源缺口（Assets.json + build/launcher-assets/） =====
 * Snap 的 CDN 只覆盖它自己元数据里出现过的资源，新角色的侧头像 / 名片 / 天赋 / 技能
 * 全是 404。这里只镜像**最近 3 个版本**新增的实体（快照里 7.x 一共才 7 个角色），
 * 索引随 zip 下发，Launcher 命中就走自建站。
 *
 * 不做逐条探测：Snap CDN 对并发探测限流（12 并发整段超时），而且镜像内容与它同一张图，
 * 重复覆盖没有副作用。 */
if (!NO_ASSETS) {
  const versions = new Map();
  for (const c of characters) versions.set(Number(c.id), verScore(c.version));
  for (const w of weapons) versions.set(Number(w.id), verScore(w.version));

  const distinct = [...new Set([...versions.values()])].sort((a, b) => b - a);
  const windowSize = Number(arg('asset-window', '3')) || 3;
  const defaultSince = distinct[Math.min(windowSize - 1, distinct.length - 1)] ?? 0;
  const sinceArg = arg('since', '');
  const minVersion = sinceArg ? verScore(sinceArg) : defaultSince;

  const res = await syncLauncherAssets({
    outDir: OUT,
    storeDir: resolve(ROOT, ASSET_STORE),
    versions,
    minVersion,
    concurrency: Number(arg('concurrency', '8')) || 8,
    force: process.argv.includes('--force-assets'),
  });
  files.push({
    path: 'Assets.json',
    size: Buffer.byteLength(res.body),
    sha256: createHash('sha256').update(res.body).digest('hex'),
  });
  if (res.failed.length) {
    problems.push(`图标图源暂缺 ${res.failed.length} 条：${res.failed.slice(0, 5).map((f) => f.path).join(', ')}`);
  }
}

/* ===== 曲线 / 展示表随 zip 下发（A1/A2/A5）=====
 * 放在打包之前：writeJson 会把文件写进 OUT 并登记到 files，zip 与 manifest 自动带上。 */
const sharedIncluded = [];
for (const name of SHARED_TABLES) {
  const src = join(LAUNCHER_META, name);
  if (!existsSync(src)) {
    problems.push(`${name} 缺失（${src}）：Launcher 会回退内置快照`);
    continue;
  }

  try {
    writeJson(name, JSON.parse(readFileSync(src, 'utf-8')));
    sharedIncluded.push(name);
  } catch (e) {
    problems.push(`${name} 读取/解析失败：${e.message}`);
  }
}

/* ===== 支持表（P1-A）：圣遗物 / CookRecipe / Combine + 三类周期排期 =====
 * 生成口径见 scripts/lib/launcher-support.mjs：
 *   · 静态表按随包表原样下发（source=launcher-bundled，不伪装成新生成）；
 *   · 排期先用起始时间锚定两端期次编号，只**追加**新期，已有期原样保留；
 *   · 推不出的字段留空并进 problems，绝不编造。
 * 这些文件名都在 Launcher 的 MetadataFileStrategies 里登记过，进 ZIP 即生效。 */
let supportTables = [];
if (!NO_SUPPORT) {
  const support = buildSupportTables({
    bundledDir: LAUNCHER_META,
    wikiDataDir: join(ROOT, 'src/data'),
  });

  if (support.fatal.length) {
    console.error(`\n❌ 支持表生成失败（${support.fatal.length}）:`);
    for (const f of support.fatal) console.error(`   · ${f}`);
    /* 缺表时直接中止：继续打包含让客户端拿到被清空的排期表 */
    process.exit(1);
  }

  for (const t of support.tables) {
    writeFileSync(join(OUT, t.name), t.body, 'utf-8');
    files.push({ path: t.name, size: Buffer.byteLength(t.body), sha256: t.hash });
  }
  /* manifest 只带元信息（不含 body），供双端与 ellendatabase 审计 provenance */
  supportTables = support.tables.map(({ body, ...meta }) => meta);
  problems.push(...support.problems);
}

/* ===================== 打包 ===================== */

/* zip 里只放数据文件，不放 manifest 自己（否则 sha256 自指） */
let archive = null;
if (!NO_ZIP) {
  const entries = files
    .map((f) => f.path)
    .sort()
    .map((relPath) => ({ path: relPath, data: readFileSync(join(OUT, relPath)) }));
  const zipBuf = createZip(entries);
  writeFileSync(join(OUT, 'launcher-metadata.zip'), zipBuf);
  archive = {
    path: 'launcher-metadata.zip',
    size: zipBuf.length,
    sha256: createHash('sha256').update(zipBuf).digest('hex'),
    entries: entries.length,
  };
}

/* ===================== manifest ===================== */

const manifest = {
  name: 'Ellen Wiki · Launcher Metadata',
  schema: 'snap-metadata-compatible',
  generator: 'ellen-wiki/scripts/build-launcher-metadata.mjs',
  generatedAt: new Date().toISOString(),
  locale: 'CHS',
  counts: { avatar: avatarOk, weapon: weaponOk, material: supportOk, attachment: attachmentCount },
  digest: createHash('sha256')
    .update(files.map((f) => `${f.path}:${f.sha256}`).sort().join('\n'))
    .digest('hex'),
  archive,
  files,
  /* 诊断用：本次随 zip 下发的共享表（缺表会同时进 problems，便于定位回退来源） */
  sharedTables: sharedIncluded,
  /* P1-A：每张支持表的 schema_version / generated_at / source / hash / 派生与沿用条数。
     旧客户端忽略未知字段（JsonOptions.UnmappedMemberHandling = Skip），不改变解析。 */
  supportTables,
};
/* manifest 自身不进 files、也不进 zip */
writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

/* ===================== 自检（required + 枚举范围） ===================== */

const AVATAR_REQUIRED = [
  'Id', 'PromoteId', 'Sort', 'Body', 'Icon', 'SideIcon', 'Name', 'Description', 'BeginTime',
  'Quality', 'Weapon', 'BaseValue', 'GrowCurves', 'SkillDepot', 'FetterInfo', 'Costumes',
  'CultivationItems', 'NameCard',
];
const WEAPON_REQUIRED = [
  'Id', 'PromoteId', 'Sort', 'WeaponType', 'RankLevel', 'Name', 'Description',
  'Icon', 'AwakenIcon', 'GrowCurves', 'CultivationItems',
];
const missing = [];
for (const f of files) {
  if (!f.path.startsWith('Avatar/')) continue;
  const o = readJson(join(OUT, f.path));
  for (const k of AVATAR_REQUIRED) if (o[k] === undefined) missing.push(`${f.path} 缺 ${k}`);
  if (!o.GrowCurves?.length) missing.push(`${f.path} GrowCurves 为空`);
  if (!o.SkillDepot?.EnergySkill) missing.push(`${f.path} 无 EnergySkill`);
  if (!o.FetterInfo?.Fetters?.length) missing.push(`${f.path} 无角色语音`);
}
const wp = readJson(join(OUT, 'Weapon.json'));
wp.forEach((o, i) => {
  for (const k of WEAPON_REQUIRED) if (o[k] === undefined) missing.push(`Weapon.json[${i}] 缺 ${k}`);
  if (!o.GrowCurves?.length) missing.push(`Weapon.json[${i}] GrowCurves 为空`);
});

/* ===== 引用完整性：快照必须自洽，否则 Launcher 打开图鉴页就 KeyNotFound ===== */
const materialIds = new Set((readJson(join(OUT, 'Material.json')) || []).map((m) => m.Id));
const avatarPromoteIds = new Set((readJson(join(OUT, 'AvatarPromote.json')) || []).map((p) => p.Id));
const weaponPromoteIds = new Set((readJson(join(OUT, 'WeaponPromote.json')) || []).map((p) => p.Id));
const unresolved = (label, ids) => {
  const bad = ids.filter((id) => id && !materialIds.has(id));
  if (bad.length) missing.push(`${label} 引用了不存在的材料 ${bad.slice(0, 5).join(',')}`);
};
for (const f of files) {
  if (!f.path.startsWith('Avatar/')) continue;
  const o = readJson(join(OUT, f.path));
  if (!avatarPromoteIds.has(o.PromoteId)) missing.push(`${f.path} PromoteId ${o.PromoteId} 不在 AvatarPromote.json`);
  unresolved(`${f.path} CultivationItems`, o.CultivationItems || []);
  const cook = o.FetterInfo?.CookBonus;
  if (cook) unresolved(`${f.path} CookBonus`, [cook.ItemId, cook.OriginItemId, ...(cook.InputList || [])]);
}
wp.forEach((o, i) => {
  if (!weaponPromoteIds.has(o.PromoteId)) missing.push(`Weapon.json[${i}] PromoteId ${o.PromoteId} 不在 WeaponPromote.json`);
  unresolved(`Weapon.json[${i}] CultivationItems`, o.CultivationItems || []);
});

/* ===== 打包一致性：zip ↔ manifest.files ↔ 磁盘（P1-A 起作为硬校验） ===== */
for (const f of files) {
  const p = join(OUT, f.path);
  if (!existsSync(p)) {
    missing.push(`manifest 登记但磁盘缺文件：${f.path}`);
    continue;
  }
  const buf = readFileSync(p);
  if (buf.length !== f.size) missing.push(`${f.path} 大小不一致：磁盘 ${buf.length} / manifest ${f.size}`);
  else if (createHash('sha256').update(buf).digest('hex') !== f.sha256) missing.push(`${f.path} sha256 不一致`);
}
if (archive) {
  if (archive.entries !== files.length) {
    missing.push(`zip entries ${archive.entries} ≠ manifest.files ${files.length}`);
  }
  const zipBuf = readFileSync(join(OUT, archive.path));
  if (zipBuf.length !== archive.size) missing.push('zip 大小与 manifest 不一致');
  else if (createHash('sha256').update(zipBuf).digest('hex') !== archive.sha256) {
    missing.push('zip sha256 与 manifest 不一致');
  }
}
for (const t of supportTables) {
  if (!t.schema_version || !t.generated_at || !t.source || !t.hash) {
    missing.push(`支持表 provenance 不全：${t.name}`);
  }
  const hit = files.find((f) => f.path === t.name);
  if (!hit) missing.push(`支持表未进 manifest.files：${t.name}`);
  else if (hit.sha256 !== t.hash) missing.push(`支持表 hash 与 manifest 不一致：${t.name}`);
}

/* ===================== 报告 ===================== */

const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;
const total = files.reduce((s, f) => s + f.size, 0);
console.log(`\n✅ 输出 → ${OUT}`);
console.log(`   角色 ${avatarOk} · 武器 ${weaponOk} · 材料 ${supportOk} · 附着 ${attachmentCount} · 词条 ${linkCount} · 文件 ${files.length} · 合计 ${mb(total)}`);
if (supportTables.length) {
  const derived = supportTables.reduce((n, t) => n + (t.derived || 0), 0);
  console.log(`   支持表 ${supportTables.length} 张（其中新推导期次 ${derived} 条）：${supportTables.map((t) => t.name.replace('.json', '')).join(', ')}`);
}
if (archive) {
  console.log(`   zip ${mb(archive.size)}（压缩率 ${(archive.size / total * 100).toFixed(0)}%）sha256 ${archive.sha256.slice(0, 16)}…`);
}
console.log(`   manifest.digest ${manifest.digest.slice(0, 16)}…`);
if (problems.length) console.log(`\n⚠️ 生成告警 ${problems.length}:\n   ${problems.slice(0, 20).join('\n   ')}`);
if (missing.length) {
  console.log(`\n❌ 自检失败 ${missing.length}:\n   ${missing.slice(0, 30).join('\n   ')}`);
  process.exitCode = 1;
} else {
  console.log('   自检通过：required 字段齐全、GrowCurves 非空、EnergySkill 与语音存在；'
    + `zip entries / manifest.files / 磁盘三者一致（${files.length} 个文件）`);
}
