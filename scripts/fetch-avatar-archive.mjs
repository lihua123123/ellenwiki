/**
 * fetch-avatar-archive.mjs — 生成角色档案（立绘 / 装扮 / 名片 / 料理 / 资料 / 故事）。
 *
 * 数据源（与 EllenLauncher 完全同源）：
 *   https://raw.githubusercontent.com/SnapHutaoRemasteringProject/Snap.Metadata/main/Genshin/CHS
 *     Avatar/<avatarId>.json  → FetterInfo（称号/所属/生日/神之眼/命之座/CV/语音/故事）、Costumes、NameCard、Icon
 *     Material.json           → 特色料理与原始料理的名称/描述/效果/图标/星级
 *
 * 输出：content/characters/archive/<本地角色名>.json
 *   { id, icon, splash, info{...}, costumes[], nameCard{}, dish{special,origin}, voices[], stories[] }
 * 图片只存图标名，前端统一拼 https://enka.network/ui/<name>.png。
 *
 * 用法：node scripts/fetch-avatar-archive.mjs [--force]
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import https from 'https';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHAR_DIR = join(ROOT, 'content', 'characters');
const OUT_DIR = join(CHAR_DIR, 'archive');
const CACHE_DIR = join(ROOT, 'scripts', '.cache');
const MATERIAL_CACHE = join(CACHE_DIR, 'snap-material.json');
const CACHE_TTL = 24 * 3600 * 1000;

const SNAP_PATH = 'SnapHutaoRemasteringProject/Snap.Metadata/main/Genshin/CHS';
/* GitHub raw 在国内网络下常超时，按顺序多源兜底（jsDelivr / ghfast 均可直连） */
const BASES = [
  `https://cdn.jsdelivr.net/gh/${SNAP_PATH.replace('/main/', '@main/')}`,
  `https://ghfast.top/https://raw.githubusercontent.com/${SNAP_PATH}`,
  `https://raw.githubusercontent.com/${SNAP_PATH}`,
];
let activeBase = 0;
const FORCE = process.argv.includes('--force');

/* 本地角色名 → Snap avatarId 的补充映射（game-ids.json 未收录的） */
const EXTRA_IDS = {
  沃雅妮莎: 10000140,
};

/* ---------- 工具 ---------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 直连 GitHub raw 时 Node 的 fetch（undici）常因 IPv6 双栈超时，
 * 这里改用 https.get 并强制 family=4，稳定得多。 */
function httpGet(url, { timeout = 60000, family = 4 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      family,
      timeout,
      headers: { 'user-agent': 'ellen-wiki-build' },
    }, (res) => {
      if (res.statusCode === 404) {
        res.resume();
        resolve(null);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve(body));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** 依次尝试各镜像源；404 视为「上游确实没有」直接返回 null */
async function fetchText(path, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const idx = (activeBase + i) % BASES.length;
    try {
      const text = await httpGet(BASES[idx] + path, { timeout: 25000 });
      if (text === null) return null;
      if (!text) throw new Error('empty body');
      activeBase = idx;
      return text;
    } catch (err) {
      lastErr = err;
      await sleep(500 * (i + 1));
    }
  }
  throw lastErr;
}

const fetchJson = async (url, tries) => {
  const text = await fetchText(url, tries);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** 去富文本标记（{LINK#..}、<color=>、<i>），保留纯文本与换行 */
const stripTags = (s) => String(s ?? '')
  .replace(/\{LINK#[^}]*\}/g, '')
  .replace(/\{\/LINK\}/g, '')
  .replace(/<color=[^>]*>/gi, '')
  .replace(/<\/color>/gi, '')
  .replace(/<i>/gi, '')
  .replace(/<\/i>/gi, '')
  .replace(/<[^>]+>/g, '')
  .replace(/\r/g, '')
  .trim();

const nz = (s) => {
  const v = stripTags(s);
  return v || '';
};

/* ---------- 角色 id 映射 ---------- */

function buildIdMap() {
  const raw = JSON.parse(readFileSync(join(ROOT, 'src', 'data', 'game-ids.json'), 'utf8'));
  const map = new Map();
  for (const [id, v] of Object.entries(raw.avatars || {})) {
    for (const key of [v.name, v.slug]) {
      if (key && !map.has(key)) map.set(key, Number(id));
    }
  }
  for (const [name, id] of Object.entries(EXTRA_IDS)) map.set(name, id);

  /* 兜底：content/characters/<名>.json 自带 id。game-ids.json 由 genshin-db 生成，
     上游没跟进新角色时会缺项（瓦列里/米提亚就因此被整条跳过，档案里的语音一直是 0）。
     旅行者各元素共用同一个 avatarId，交给 EXTRA_IDS/游戏数据，这里不掺和。 */
  for (const file of readdirSync(CHAR_DIR).filter((f) => f.endsWith('.json'))) {
    const name = file.replace(/\.json$/, '');
    if (map.has(name) || name.includes('旅行者')) continue;
    try {
      const id = JSON.parse(readFileSync(join(CHAR_DIR, file), 'utf8')).id;
      if (id) map.set(name, Number(id));
    } catch { /* 坏文件交给主流程报错 */ }
  }

  return map;
}

/* ---------- 料理表（3MB，本地缓存 24h） ---------- */

async function loadMaterials() {
  mkdirSync(CACHE_DIR, { recursive: true });
  const fresh = existsSync(MATERIAL_CACHE)
    && Date.now() - statSync(MATERIAL_CACHE).mtimeMs < CACHE_TTL;

  let raw;
  if (fresh && !FORCE) {
    raw = JSON.parse(readFileSync(MATERIAL_CACHE, 'utf8'));
  } else {
    const text = await fetchText('/Material.json', 4);
    if (!text) throw new Error('Material.json 下载失败');
    raw = JSON.parse(text);
    writeFileSync(MATERIAL_CACHE, text);
  }

  const map = new Map();
  for (const m of Array.isArray(raw) ? raw : Object.values(raw)) {
    if (m?.Id != null) map.set(m.Id, m);
  }
  return map;
}

/* ---------- 单个角色档案 ---------- */

function buildInfo(fi) {
  if (!fi) return null;
  const month = fi.BirthMonth;
  const day = fi.BirthDay;
  return {
    title: nz(fi.Title),
    detail: nz(fi.Detail),
    native: nz(fi.Native),
    birthday: month && day ? `${month}月${day}日` : '',
    vision: nz(fi.VisionAfter || fi.VisionBefore),
    visionType: nz(fi.VisionOverrideUnlocked || fi.VisionOverrideLocked),
    constellation: nz(fi.ConstellationAfter || fi.ConstellationBefore),
    cv: {
      cn: nz(fi.CvChinese),
      jp: nz(fi.CvJapanese),
      en: nz(fi.CvEnglish),
      kr: nz(fi.CvKorean),
    },
  };
}

function buildDish(cookBonus, materials) {
  if (!cookBonus) return null;
  const pick = (id) => {
    const m = materials.get(id);
    if (!m) return null;
    return {
      name: nz(m.Name),
      desc: nz(m.Description),
      effect: nz(m.EffectDescription),
      icon: m.Icon || '',
      rarity: m.RankLevel || 0,
    };
  };
  const special = pick(cookBonus.ItemId);
  if (!special) return null;
  return { special, origin: pick(cookBonus.OriginItemId) };
}

function buildArchive(id, snap, materials) {
  const fi = snap.FetterInfo || {};
  const icon = snap.Icon || '';
  const archive = {
    id,
    icon,
    /* 立绘：UI_AvatarIcon_X → UI_Gacha_AvatarImg_X */
    splash: icon.replace(/^UI_AvatarIcon_/, 'UI_Gacha_AvatarImg_'),
    info: buildInfo(fi),
    costumes: (snap.Costumes || []).map((c) => ({
      name: nz(c.Name),
      desc: nz(c.Description),
      icon: c.FrontIcon || '',
      isDefault: !!c.IsDefault,
    })),
    nameCard: snap.NameCard
      ? {
        name: nz(snap.NameCard.Name),
        desc: nz(snap.NameCard.Description),
        icon: snap.NameCard.Icon || '',
        pic: snap.NameCard.PicturePrefix || '',
      }
      : null,
    dish: buildDish(fi.CookBonus, materials),
    voices: (fi.Fetters || []).map((f) => ({ title: nz(f.Title), text: nz(f.Context) })),
    stories: (fi.FetterStories || []).map((f) => ({ title: nz(f.Title), text: nz(f.Context) })),
  };

  /* 全空的档案不落盘 */
  const hasAny = archive.info || archive.costumes.length || archive.nameCard
    || archive.dish || archive.voices.length || archive.stories.length;
  return hasAny ? archive : null;
}

/* ---------- 主流程 ---------- */

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const idMap = buildIdMap();
  const names = readdirSync(CHAR_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.replace(/\.json$/, ''))
    .sort();

  console.log(`▶ 角色 ${names.length} 个，开始拉取 Snap.Metadata…`);
  const materials = await loadMaterials();
  console.log(`  料理表 ${materials.size} 条`);

  const CONCURRENCY = 6;
  const stats = { ok: 0, skip: 0, fail: 0, noId: [] };
  const failures = [];

  async function handle(name) {
    const id = idMap.get(name);
    if (!id) {
      stats.noId.push(name);
      return;
    }
    const outPath = join(OUT_DIR, `${name}.json`);
    if (!FORCE && existsSync(outPath)) {
      stats.skip++;
      return;
    }
    let snap;
    try {
      snap = await fetchJson(`/Avatar/${id}.json`, 3);
    } catch (err) {
      stats.fail++;
      failures.push(`${name}(${id}): ${err.message}`);
      return;
    }
    if (!snap) {
      stats.fail++;
      failures.push(`${name}(${id}): 404`);
      return;
    }
    const archive = buildArchive(id, snap, materials);
    if (!archive) {
      stats.skip++;
      return;
    }
    writeFileSync(outPath, `${JSON.stringify(archive, null, 1)}\n`);
    stats.ok++;
  }

  for (let i = 0; i < names.length; i += CONCURRENCY) {
    await Promise.all(names.slice(i, i + CONCURRENCY).map(handle));
    process.stdout.write(`\r  ${Math.min(i + CONCURRENCY, names.length)}/${names.length}`);
  }
  process.stdout.write('\n');

  console.log(`✅ 写入 ${stats.ok} · 跳过 ${stats.skip} · 失败 ${stats.fail}`);
  if (stats.noId.length) console.log(`⚠️ 无 avatarId：${stats.noId.join('、')}`);
  if (failures.length) console.log(`⚠️ 失败：\n  ${failures.join('\n  ')}`);
}

main().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
