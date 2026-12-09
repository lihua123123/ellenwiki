/**
 * launcher-support.mjs — 生成 Launcher 在线元数据快照缺的支持表（P1-A）。
 *
 * 为什么需要：Launcher 的 `MetadataFileStrategies` 里登记了 Reliquary* / CookRecipe / Combine /
 * TowerSchedule / RoleCombatSchedule / HardChallengeSchedule，但线上 ZIP 一直没下发它们，
 * 于是已安装客户端只能用随包的旧表 —— 新圣遗物查不到、幽境新一期直接消失（2026-11 的实际故障）。
 *
 * 两条生成口径（不许混用）：
 *   1. **游戏静态表**（圣遗物 5 张、CookRecipe、Combine）：AOG 侧没有对应 DTO，只能沿用 Launcher
 *      随包表，逐字节复制并标 `source=launcher-bundled`，**不伪装成新生成**。
 *   2. **周期排期**（深境 / 剧诗 / 幽境）：优先从 ellen-wiki 的 `src/data/{abyss,theater,stygian}.json`
 *      推导。但两端期次编号并不一致，所以**不按 id 硬拼**，而是：
 *        · 先用「起始时间」把 wiki 期次锚定到随包行，得到唯一偏移量；
 *        · 偏移量必须全局一致（不一致就整体放弃推导，只保留随包表并记 problem）；
 *        · 随包已有期次的时间/楼层/期名**原样保留**（避免把上游错位时间带进快照）；
 *          唯一例外：Descriptions 为空的期次，用 wiki（Alioth）环境文案回填该空字段；
 *        · 只追加「随包没有 + 时间不重叠 + 依赖可解析」的新期；
 *        · 推不出的字段留空并记 problem，绝不编造（例如幽境期次名不在任何上游数据里）。
 *
 * 严重级别：
 *   · `fatal`   —— 缺表 / 解析失败 / 随包排期为空，**必须中止**（继续下去会把客户端表写成空数组）；
 *   · `problems`—— 可降级的缺口（新期被跳过、字段留空），照常产出并写进报告。
 *
 * 每张表都输出 `schema_version` / `generated_at` / `source` / `hash`，供 manifest 与审计使用。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

/* 幽境期次名补表：上游只给 ver + 日期，随包表又必须带 Name（空名老客户端标题是空白）。
   名单来自 TextMap 的「XX之役」全集，按版本固定；改错一行即可回滚。 */
const HERE = dirname(fileURLToPath(import.meta.url));
const HC_NAMES = (() => {
  try {
    const raw = JSON.parse(readFileSync(join(HERE, '..', 'seed', 'hard-challenge-names.json'), 'utf8'));
    return Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_')));
  } catch {
    return {};
  }
})();

export const SUPPORT_SCHEMA_VERSION = 1;

/* 剧诗元素枚举：由 29 个已对齐期次反推并交叉验证
   （Fire1 Water2 Grass3 Elec4 Ice5 Wind7 Rock8；6 在游戏 ElementType 中空缺）。
   不在此表内的 key 一律视为未知，不猜。 */
export const ELEMENT_ID = {
  Fire: 1, Water: 2, Grass: 3, Elec: 4, Ice: 5, Wind: 7, Rock: 8,
};

/* 直接从随包表复制的静态表（Launcher 侧有 DTO，AOG 侧无同构数据） */
export const COPY_TABLES = [
  /* 成就：随包表此前不进 ZIP，7.2 新成就只能重装才生效。
     Launcher 的 MetadataFileStrategies 已登记 Achievement / AchievementGoal，
     进 ZIP 后优先读同步快照，以后补成就只改数据、不用发版。 */
  'Achievement.json',
  'AchievementGoal.json',
  'Reliquary.json',
  'ReliquarySet.json',
  'ReliquaryMainAffix.json',
  'ReliquaryMainAffixLevel.json',
  'ReliquarySubAffix.json',
  'CookRecipe.json',
  'Combine.json',
];

const readJson = (p) => JSON.parse(readFileSync(p, 'utf-8').replace(/^\uFEFF/, ''));
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const pad = (n) => String(n).padStart(2, '0');
const sameSet = (a, b) => a.length === (b || []).length
  && [...a].sort((x, y) => x - y).join(',') === [...(b || [])].sort((x, y) => x - y).join(',');

/** 'YYYY-MM-DD HH:mm:ss' / 'YYYY-MM-DDTHH:mm:ss+08:00' / 'YYYY/MM/DD' → 本地(+08:00)时间分量 */
export function parseLocal(value) {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2}):(\d{2}))?/.exec(String(value ?? '').trim());
  if (!m) return null;
  const t = {
    y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]),
    h: Number(m[4] ?? 0), mi: Number(m[5] ?? 0), s: Number(m[6] ?? 0),
  };
  const valid = [t.y, t.mo, t.d, t.h, t.mi, t.s].every(Number.isFinite)
    && t.mo >= 1 && t.mo <= 12 && t.d >= 1 && t.d <= 31;
  return valid ? t : null;
}

export const toIso = (t) => `${t.y}-${pad(t.mo)}-${pad(t.d)}T${pad(t.h)}:${pad(t.mi)}:${pad(t.s)}+08:00`;
export const toDateKey = (t) => `${t.y}-${pad(t.mo)}-${pad(t.d)}`;
/** +08:00 墙钟 → 绝对秒（只用来比大小，不参与展示） */
export const toEpoch = (t) => Date.UTC(t.y, t.mo - 1, t.d, t.h - 8, t.mi, t.s) / 1000;

const withTime = (date, hms) => ({ ...date, h: hms.h, mi: hms.mi, s: hms.s });

/* 深渊环境文案富文本：wiki 侧是 Alioth 的 <color style='color:var(--alioth-highlight-color)'>
   或旧 Lunaris 的 <color=#F39000>；Launcher 的 MiHoYo 语法解析器只认 <color=#RRGGBB>，
   且按 `<color=` 后紧跟 '#' 定位（见 MiHoYoSyntaxParser.ParseColor）。这里统一归一到
   <color=#F39000>（与随包 124 期一致的高亮色），未知 CSS 变量一律降级为该色，不丢字。 */
const LAUNCHER_HIGHLIGHT = '#F39000';
function toLauncherRichText(text) {
  return String(text ?? '')
    .replace(/<color\b[^>]*>([\s\S]*?)<\/color>/gi, (_, inner) => `<color=${LAUNCHER_HIGHLIGHT}>${inner}</color>`)
    .replace(/<br\s*\/?>/gi, '<br>')
    .trim();
}

/** 从 wiki 期次取深渊环境文案（Alioth environment 优先，旧 monthlyBuff 兜底），已转 Launcher 格式 */
function towerDescriptions(p) {
  const raw = (Array.isArray(p?.environment) && p.environment.length)
    ? p.environment
    : String(p?.monthlyBuff || '').split('\n');
  const out = raw.map(toLauncherRichText).filter(Boolean);
  return [...new Set(out)];
}

/** 区间重叠判断（闭区间；相邻期次 End=…03:59:59 / Begin=…10:00:00 不算重叠） */
function overlaps(a, b) {
  return a.begin <= b.end && b.begin <= a.end;
}

/* ===================== 静态表：原样复制 ===================== */

function copyBundledTables(bundledDir, problems, fatal) {
  const out = [];
  for (const name of COPY_TABLES) {
    const src = join(bundledDir, name);
    if (!existsSync(src)) {
      fatal.push(`复制项缺失：${name}（${src}）`);
      continue;
    }
    let data;
    try {
      data = readJson(src);
    } catch (e) {
      fatal.push(`复制项解析失败：${name}：${e.message}`);
      continue;
    }
    if (!Array.isArray(data) || !data.length) {
      fatal.push(`复制项为空：${name}`);
      continue;
    }
    out.push({
      name,
      data,
      source: 'launcher-bundled',
      entries: data.length,
      derived: 0,
      carried: data.length,
      notes: ['AOG 侧无同构 DTO，按随包表原样下发；更新节奏跟随 Launcher 发版时的表'],
    });
  }
  return out;
}

/* ===================== 深境 ===================== */

/**
 * TowerSchedule：{Id, FloorIds, Open, Close, BuffName, Descriptions, Icon}
 * 新期必须满足：楼层全部存在于随包 TowerFloor.json（否则打开该期就是 KeyNotFound）、
 * 与已有期次时间不重叠、期次名非空。
 */
function buildTowerSchedule({ bundled, wiki, floorIds, problems, fatal, checks }) {
  const kept = bundled.map((r) => ({ ...r }));
  const byId = new Map(kept.map((r) => [r.Id, r]));
  const ranges = kept.map((r) => ({
    begin: toEpoch(parseLocal(r.Open)) || 0,
    end: toEpoch(parseLocal(r.Close)) || 0,
  }));

  let anchored = 0;
  const mismatches = [];
  const candidates = [];
  const refilled = [];

  for (const p of wiki) {
    const id = Number(p.id);
    if (!Number.isInteger(id) || id <= 0) {
      problems.push(`深境：期次 id「${p.id}」不是正整数，无法写入强类型 TowerScheduleId`);
      continue;
    }
    const existing = byId.get(id);
    const begin = parseLocal(p.begin);
    const end = parseLocal(p.end);
    if (existing) {
      /* 锚定校验：同 id 的起止时间必须与随包一致，否则 id 空间不可信 */
      if (begin && end && toIso(begin) === existing.Open && toIso(end) === existing.Close) {
        anchored += 1;
      } else {
        mismatches.push({ id, wiki: [p.begin, p.end], bundled: [existing.Open, existing.Close] });
      }
      /* 随包行的 Descriptions 为空时，用 wiki（Alioth）环境文案回填：
         只补这一个空字段，不动随包的 Open/Close/FloorIds/BuffName，避免带上游错位。
         wiki 末尾错位期（125/126）时间不可信，但 id 对应的期次名与祝福文案是对的。 */
      if ((!Array.isArray(existing.Descriptions) || existing.Descriptions.length === 0)) {
        const desc = towerDescriptions(p);
        if (desc.length) {
          existing.Descriptions = desc;
          refilled.push({ id, name: existing.BuffName || p.name || '' });
        }
      }
      continue;
    }
    candidates.push({ p, id, begin, end });
  }

  const added = [];
  for (const c of candidates) {
    const reasons = [];
    if (!c.begin || !c.end) reasons.push('起止时间解析失败');
    else if (toEpoch(c.end) <= toEpoch(c.begin)) reasons.push('结束时间不晚于开始时间');

    const floors = [...new Set((c.p.floors || [])
      .map((f) => Number(f.floorId))
      .filter((n) => Number.isInteger(n) && n > 0))];
    if (!floors.length) reasons.push('缺楼层 id');
    const missingFloors = floors.filter((f) => !floorIds.has(f));
    if (missingFloors.length) reasons.push(`随包 TowerFloor 缺楼层 ${missingFloors.join(',')}`);

    const name = String(c.p.name || '').trim();
    if (!name) reasons.push('期次名为空');

    if (c.begin && c.end) {
      const range = { begin: toEpoch(c.begin), end: toEpoch(c.end) };
      const hit = kept.findIndex((_, i) => overlaps(range, ranges[i]));
      if (hit >= 0) reasons.push(`与第 ${kept[hit].Id} 期时间重叠`);
    }

    if (reasons.length) {
      problems.push(`深境：跳过 wiki 期次 ${c.p.id}（${reasons.join('；')}）`);
      continue;
    }

    /* 描述：Alioth environment 优先（已转 Launcher 富文本），旧 monthlyBuff 兜底；
       两者都空时退到「唯一一条非空楼层增益」，多条互不相同则不猜，留空并说明。 */
    const envDesc = towerDescriptions(c.p);
    const floorBuffs = [...new Set((c.p.floors || [])
      .map((f) => String(f.secondBuff || '').trim())
      .filter(Boolean))];
    let descriptions = [];
    let descSource = 'none';
    if (envDesc.length) {
      descriptions = envDesc;
      descSource = c.p.environmentSource === 'alioth' ? 'alioth.environment' : 'monthlyBuff';
    } else if (floorBuffs.length === 1) {
      descriptions = floorBuffs;
      descSource = 'floor.secondBuff';
    } else if (floorBuffs.length > 1) {
      descSource = `ambiguous(${floorBuffs.length})`;
      problems.push(`深境：期次 ${c.p.id} 的祝福文案有 ${floorBuffs.length} 个候选，未写入 Descriptions`);
    }

    kept.push({
      Id: c.id,
      FloorIds: floors,
      Open: toIso(c.begin),
      Close: toIso(c.end),
      BuffName: name,
      Descriptions: descriptions,
      Icon: String(c.p.icon || ''),
    });
    added.push({ id: c.id, descSource });
    ranges.push({ begin: toEpoch(c.begin), end: toEpoch(c.end) });
  }

  kept.sort((a, b) => a.Id - b.Id);
  checks.tower = { anchored, mismatches: mismatches.length, added: added.length, refilled: refilled.length };
  if (mismatches.length) {
    problems.push(
      `深境：${mismatches.length} 期 wiki 与随包起止时间不一致（保留随包值）`
      + `，例：id ${mismatches[0].id} wiki=${mismatches[0].wiki.join(' ~ ')} 随包=${mismatches[0].bundled.join(' ~ ')}`,
    );
  }

  return {
    name: 'TowerSchedule.json',
    data: kept,
    source: added.length ? 'launcher-bundled+wiki-derived' : 'launcher-bundled',
    entries: kept.length,
    derived: added.length,
    carried: kept.length - added.length,
    notes: [
      `锚定：${anchored} 期与随包同 id 且起止时间一致`,
      ...refilled.map((r) => `回填第 ${r.id} 期（${r.name}）空 Descriptions ← wiki/Alioth 环境文案`),
      ...added.map((a) => `新增期次 ${a.id}（Descriptions 来源 ${a.descSource}）`),
      mismatches.length ? `${mismatches.length} 期时间不一致，已保留随包值` : '',
    ].filter(Boolean),
  };
}

/* ===================== 剧诗 ===================== */

/**
 * RoleCombatSchedule：{Id, Begin, End, Elements, SpecialAvatars, InitialAvatars}
 * 两处易错，写死在这里免得后人「修正」错：
 *   · 随包 Id 比 wiki 期次编号大 2（最早两期是 2023 年的早期待次），必须按起始时间锚定后整体加偏移；
 *   · `SpecialAvatars`(4) ← wiki `invitation`，`InitialAvatars`(6) ← wiki `opening`。
 *     （AOG 的 opening/trial 语义与游戏内相反，历史页面写反过；这里以 29 期实测对齐为准。）
 */
function buildRoleCombatSchedule({ bundled, wiki, problems, checks }) {
  const kept = bundled.map((r) => ({ ...r }));
  const byBegin = new Map();
  for (const r of kept) {
    const t = parseLocal(r.Begin);
    if (t) byBegin.set(toEpoch(t), r);
  }

  const offsets = new Map();
  const fieldDiff = [];
  const candidates = [];

  for (const p of wiki) {
    const begin = parseLocal(p.begin);
    const end = parseLocal(p.end);
    const row = begin ? byBegin.get(toEpoch(begin)) : null;
    if (row) {
      const off = row.Id - Number(p.id);
      offsets.set(off, (offsets.get(off) || 0) + 1);

      const opening = (p.opening || []).map((a) => Number(a.id) + 10000000);
      const invitation = (p.invitation || []).map((a) => Number(a.id) + 10000000);
      if (!sameSet(opening, row.InitialAvatars) || !sameSet(invitation, row.SpecialAvatars)) {
        fieldDiff.push(`期次 ${p.id} 角色集合与随包不一致`);
      }
      const elems = (p.elements || []).map((e) => ELEMENT_ID[e?.key]);
      if (elems.some((v) => v === undefined) || !sameSet(elems, row.Elements)) {
        fieldDiff.push(`期次 ${p.id} 元素集合与随包不一致`);
      }
      continue;
    }
    candidates.push({ p, begin, end });
  }

  const anchored = [...offsets.values()].reduce((n, c) => n + c, 0);
  const ranked = [...offsets.entries()].sort((a, b) => b[1] - a[1]);
  checks.theater = { anchored, offsets: ranked, added: 0 };

  if (!ranked.length || ranked[0][1] < 5) {
    problems.push(`剧诗：起始时间锚定样本不足（${anchored} 期），放弃推导，只保留随包表`);
    candidates.length = 0;
  } else if (ranked.length > 1) {
    problems.push(`剧诗：期次偏移量不唯一（${ranked.map(([o, c]) => `${o}×${c}`).join(', ')}），放弃推导，只保留随包表`);
    candidates.length = 0;
  } else if (fieldDiff.length) {
    problems.push(`剧诗：字段映射校验失败 ${fieldDiff.length} 处（${fieldDiff[0]}），放弃推导，只保留随包表`);
    candidates.length = 0;
  }

  const offset = candidates.length ? ranked[0][0] : 0;
  if (candidates.length && offset !== SANITY_OFFSETS.theater) {
    problems.push(`剧诗：推导偏移 ${offset} 与基线 ${SANITY_OFFSETS.theater} 不同，上游编号口径可能变了，请人工复核（本次仍按推导值追加）`);
  }
  checks.theater.offset = offset;
  const ranges = kept.map((r) => ({
    begin: toEpoch(parseLocal(r.Begin)) || 0,
    end: toEpoch(parseLocal(r.End)) || 0,
  }));
  const added = [];

  for (const c of candidates) {
    const reasons = [];
    const id = Number(c.p.id) + offset;
    if (!Number.isInteger(id) || id <= 0) reasons.push('推导出的 id 非法');
    if (!c.begin || !c.end) reasons.push('起止时间解析失败');
    else if (toEpoch(c.end) <= toEpoch(c.begin)) reasons.push('结束时间不晚于开始时间');

    const elements = (c.p.elements || []).map((e) => ELEMENT_ID[e?.key]);
    if (!elements.length) reasons.push('缺元素');
    else if (elements.some((v) => v === undefined)) {
      reasons.push(`未知元素 ${(c.p.elements || []).map((e) => e?.key).filter((k) => !(k in ELEMENT_ID)).join(',')}`);
    }

    const opening = (c.p.opening || []).map((a) => Number(a.id) + 10000000);
    const invitation = (c.p.invitation || []).map((a) => Number(a.id) + 10000000);
    if (!opening.length || !invitation.length) reasons.push('开幕/特邀角色为空');

    if (c.begin && c.end) {
      const range = { begin: toEpoch(c.begin), end: toEpoch(c.end) };
      const hit = kept.findIndex((_, i) => overlaps(range, ranges[i]));
      if (hit >= 0) reasons.push(`与 id ${kept[hit].Id} 时间重叠`);
    }
    const clash = kept.find((r) => r.Id === id);
    if (clash) reasons.push(`推导 id ${id} 已存在（随包 ${clash.Begin} ~ ${clash.End}）`);

    if (reasons.length) {
      problems.push(`剧诗：跳过 wiki 期次 ${c.p.id}（${reasons.join('；')}）`);
      continue;
    }

    kept.push({
      Id: id,
      Begin: toIso(c.begin),
      End: toIso(c.end),
      Elements: elements,
      SpecialAvatars: invitation,
      InitialAvatars: opening,
    });
    added.push(id);
    ranges.push({ begin: toEpoch(c.begin), end: toEpoch(c.end) });
  }

  kept.sort((a, b) => a.Id - b.Id);
  checks.theater.added = added.length;

  return {
    name: 'RoleCombatSchedule.json',
    data: kept,
    source: added.length ? 'launcher-bundled+wiki-derived' : 'launcher-bundled',
    entries: kept.length,
    derived: added.length,
    carried: kept.length - added.length,
    notes: [
      `锚定偏移 +${offset}（${anchored} 期起始时间对齐）`,
      ...added.map((id) => `新增期次 ${id}`),
    ],
  };
}

/* ===================== 幽境 ===================== */

/**
 * 幽境期次边界时刻（+08:00 墙钟），有实测依据，不从随包表推：
 *   · Begin 10:00:00 —— 随包 12 期一致，且与 API `start_date_time` 实测一致；
 *   · End   03:59:59 —— 取 API `end_date_time` 实测值（第 12 期 2026-11-03 03:59:59），
 *     也符合游戏每日 04:00 结算。随包表里的 09:59:59 是按 42 天机械推算出来的，
 *     连日期都是错的（第 12 期写成 11-11，实际 11-03），不能当时刻依据。
 */
const HC_BEGIN_HMS = { h: 10, mi: 0, s: 0 };
const HC_END_HMS = { h: 3, mi: 59, s: 59 };

/* 幽境新期是否允许「无名」进默认发布包 —— **默认禁止**。
   `stygian.json` 只有「起 - 止」日期，没有期次名；而现有客户端的卡片标题直接读表里的 Name，
   空串会渲染成空白标题（数据能出来，但属于半新半旧的降级发布，违反总原则）。
   恢复条件：P1-B 完成客户端「表内 Name 为空时优先用 API schedule.name」并做旧客户端 fixture 验证，
   届时把这里改成 true（或由 datasets.json 的 staging 项转入 publish 时显式开）。
   未合并的期次会写进 provenance 的 `deferred`，由 ellendatabase 的 staging 项跟踪。 */
export const ALLOW_UNNAMED_HARD_CHALLENGE = false;

/* ===================== 期次编号偏移与拒绝条件 =====================
 * 三个玩法的「wiki 期次编号」和「Launcher 随包 Id」不是一个空间，**绝不能按 id 硬拼**。
 * 做法：用起始时间把 wiki 期次锚定到随包行，算出唯一偏移量，再整体套用到新期。
 * 2026-11-14 在本机实测出的偏移（仅作**基线断言**，不参与计算）：
 *   · 深境   TowerSchedule        +0         （wiki id 与随包 Id 同空间，123/124 期逐秒对齐）
 *   · 剧诗   RoleCombatSchedule   +2         （随包 Id 1/2 是 2023 年早期待次，wiki 1 → 随包 3）
 *   · 幽境   HardChallenge        +5269000   （随包 5269001 ↔ wiki 1）
 * 偏移由数据算，算出来若与基线不同 → 记 problem 让人复核，不自动采信。
 *
 * 只追加、不改既有期的三条拒绝条件（任一命中即跳过并记 problem）：
 *   ① 依赖不可解析：深境要求 FloorIds 全部存在于随包 TowerFloor（否则客户端打开该期 KeyNotFound）；
 *      剧诗要求元素可映射 + 开幕/特邀角色非空；幽境要求上游日期可解析 + 期次名可得。
 *   ② 时间区间重叠：与任何已保留期次 [Begin, End] 相交即拒绝（相邻期 End 03:59:59 / Begin 10:00:00 不算重叠）。
 *   ③ id 已存在：推导出的 id 落在随包表里（通常意味着上游日期笔误没锚定上）。
 * 已有期次**永不覆盖**：即便 wiki 与随包时间不一致，也只记 problem 并保留随包值。
 */
const SANITY_OFFSETS = { tower: 0, theater: 2, hardChallenge: 5269000 };

/**
 * HardChallengeSchedule：{Id, Begin, End, Name}
 * 上游 `stygian.json` 只给「YYYY/MM/DD - YYYY/MM/DD」的日期区间，**没有期次名**。
 * 因此：随包已有期次沿用随包名，新期次 `Name` 留空并在报告里标注 ——
 * 运行期 API 的 `schedule.name` 会补上（HardChallengeService 按官方字段登记），构建期不编造。
 */
function buildHardChallengeSchedule({ bundled, wiki, problems, checks }) {
  const kept = bundled.map((r) => ({ ...r }));
  const byBeginDate = new Map();
  const beginTimes = new Set();
  const endTimes = new Set();
  for (const r of kept) {
    const b = parseLocal(r.Begin);
    const e = parseLocal(r.End);
    if (!b || !e) continue;
    byBeginDate.set(toDateKey(b), r);
    beginTimes.add(`${pad(b.h)}:${pad(b.mi)}:${pad(b.s)}`);
    endTimes.add(`${pad(e.h)}:${pad(e.mi)}:${pad(e.s)}`);
  }

  const beginHms = HC_BEGIN_HMS;
  const endHms = HC_END_HMS;
  const hms = (t) => `${pad(t.h)}:${pad(t.mi)}:${pad(t.s)}`;
  if (beginTimes.size !== 1 || !beginTimes.has(hms(HC_BEGIN_HMS))) {
    problems.push(`幽境：随包 Begin 时刻与实测 ${hms(HC_BEGIN_HMS)} 不一致（${[...beginTimes].join('/') || '无'}），新期仍按实测值写入`);
  }
  if (endTimes.size !== 1 || !endTimes.has(hms(HC_END_HMS))) {
    problems.push(`幽境：随包 End 时刻 ${[...endTimes].join('/') || '无'} 与 API 实测 ${hms(HC_END_HMS)} 不一致（随包为 42 天机推）；`
      + '推导新期时按 API 实测值写入（本期没有可并入的新期时不产生实际影响）');
  }

  const offsets = new Map();
  const candidates = [];
  for (const p of wiki) {
    const span = /^(\d{4}\/\d{1,2}\/\d{1,2})\s*[-~]\s*(\d{4}\/\d{1,2}\/\d{1,2})$/.exec(String(p.time || '').trim());
    if (!span) {
      problems.push(`幽境：期次 ${p.id} 的时间「${p.time}」不是「起 - 止」格式，跳过`);
      continue;
    }
    const begin = parseLocal(span[1]);
    const end = parseLocal(span[2]);
    const row = begin ? byBeginDate.get(toDateKey(begin)) : null;
    if (row) {
      const off = row.Id - Number(p.id);
      offsets.set(off, (offsets.get(off) || 0) + 1);
      continue;
    }
    candidates.push({ p, begin, end });
  }

  const anchored = [...offsets.values()].reduce((n, c) => n + c, 0);
  const ranked = [...offsets.entries()].sort((a, b) => b[1] - a[1]);
  checks.hardChallenge = { anchored, offsets: ranked, added: 0, beginHms, endHms };

  let offset = 0;
  if (!ranked.length || ranked[0][1] < 5 || ranked.length > 1) {
    problems.push(`幽境：起始时间锚定不可用（${ranked.map(([o, c]) => `${o}×${c}`).join(', ') || '无'}），放弃推导新期`);
    candidates.length = 0;
  } else {
    offset = ranked[0][0];
  }
  if (candidates.length && offset !== SANITY_OFFSETS.hardChallenge) {
    problems.push(`幽境：推导偏移 ${offset} 与基线 ${SANITY_OFFSETS.hardChallenge} 不同，上游编号口径可能变了，请人工复核`);
  }
  checks.hardChallenge.offset = offset;

  const ranges = kept.map((r) => ({
    begin: toEpoch(parseLocal(r.Begin)) || 0,
    end: toEpoch(parseLocal(r.End)) || 0,
  }));
  const added = [];
  const deferred = [];

  for (const c of candidates) {
    const reasons = [];
    const id = Number(c.p.id) + offset;
    if (!Number.isInteger(id) || id <= 0) reasons.push('推导出的 id 非法');
    if (!c.begin || !c.end) reasons.push('起止日期解析失败');

    /* id 已存在：多半是上游日期笔误（例如 2026 写成 2025）导致没锚定上，这里只如实报告随包值 */
    const clash = kept.find((r) => r.Id === id);
    if (clash) {
      problems.push(`幽境：跳过 wiki 期次 ${c.p.id}（推导 id ${id} 已存在，随包为 ${clash.Begin} ~ ${clash.End}）`);
      continue;
    }

    if (c.begin && c.end) {
      const begin = withTime(c.begin, beginHms);
      const end = withTime(c.end, endHms);
      if (toEpoch(end) <= toEpoch(begin)) {
        reasons.push('结束时间不晚于开始时间');
      } else {
        const range = { begin: toEpoch(begin), end: toEpoch(end) };
        const hit = kept.findIndex((_, i) => overlaps(range, ranges[i]));
        if (hit >= 0) reasons.push(`与 id ${kept[hit].Id} 时间重叠`);
        if (!reasons.length) {
          /* 期次名：上游没有 → 查 seed 补表（按 ver）。补到了就正常并入，
             补不到仍走 deferred，绝不写空 Name。 */
          const named = HC_NAMES[String(c.p.ver ?? '')] || HC_NAMES[String(id)] || '';
          if (named) {
            kept.push({ Id: id, Begin: toIso(begin), End: toIso(end), Name: named });
            added.push(id);
            ranges.push(range);
          } else if (!ALLOW_UNNAMED_HARD_CHALLENGE) {
            /* 字段齐全性闸门：上游没有期次名、seed 也没补 → 不写空 Name，改登记为 deferred */
            deferred.push({
              id,
              begin: toIso(begin),
              end: toIso(end),
              reason: '上游 stygian.json 无期次名，空 Name 会让现有客户端标题空白',
            });
            problems.push(`幽境：期次 ${id}（${toIso(begin)} ~ ${toIso(end)}）缺期次名，未并入默认发布包；`
              + '见 ellendatabase datasets.json staging 项与 provenance.deferred');
          } else {
            kept.push({ Id: id, Begin: toIso(begin), End: toIso(end), Name: '' });
            added.push(id);
            ranges.push(range);
          }
        }
      }
    }

    if (reasons.length) {
      problems.push(`幽境：跳过 wiki 期次 ${c.p.id}（${reasons.join('；')}）`);
    }
  }

  kept.sort((a, b) => a.Id - b.Id);
  checks.hardChallenge.added = added.length;
  checks.hardChallenge.deferred = deferred.length;

  return {
    name: 'HardChallengeSchedule.json',
    data: kept,
    source: added.length ? 'launcher-bundled+wiki-derived' : 'launcher-bundled',
    entries: kept.length,
    derived: added.length,
    carried: kept.length - added.length,
    deferred,
    notes: [
      ...added.map((id) => `新增期次 ${id}`),
      ...deferred.map((d) => `暂存期次 ${d.id}（${d.begin} ~ ${d.end}）：${d.reason}`),
    ],
  };
}

/* ===================== 对外入口 ===================== */

/**
 * 生成支持表集合。
 * @param {object} opts
 * @param {string} opts.bundledDir Launcher 随包元数据目录（…/Resource/Metadata/Genshin/CHS）
 * @param {string} opts.wikiDataDir ellen-wiki 的 src/data
 * @returns {{tables: Array<{name:string, body:string, hash:string, size:number, schema_version:number,
 *            generated_at:string, source:string, entries:number|null, derived:number, carried:number,
 *            notes:string[]}>, problems:string[], fatal:string[], checks:object}}
 */
export function buildSupportTables({ bundledDir, wikiDataDir }) {
  const problems = [];
  const fatal = [];
  const checks = {};
  const generatedAt = new Date().toISOString();

  const readWiki = (name) => {
    const p = join(wikiDataDir, name);
    if (!existsSync(p)) {
      problems.push(`wiki 周期数据缺失：${p}`);
      return [];
    }
    try {
      const d = readJson(p);
      return Array.isArray(d?.periods) ? d.periods : [];
    } catch (e) {
      problems.push(`wiki 周期数据解析失败：${name}：${e.message}`);
      return [];
    }
  };

  /** 随包表：缺失/解析失败/为空一律 fatal —— 用空数组覆盖客户端表比不更新更糟 */
  const readBundled = (name) => {
    const p = join(bundledDir, name);
    if (!existsSync(p)) {
      fatal.push(`随包表缺失：${p}`);
      return [];
    }
    try {
      const rows = readJson(p);
      if (!Array.isArray(rows) || !rows.length) {
        fatal.push(`随包表为空或结构不符：${name}`);
        return [];
      }
      return rows;
    } catch (e) {
      fatal.push(`随包表解析失败：${name}：${e.message}`);
      return [];
    }
  };

  const towerFloor = readBundled('TowerFloor.json');
  const floorIds = new Set(towerFloor.map((f) => Number(f.Id)).filter(Number.isInteger));

  const raw = [
    ...copyBundledTables(bundledDir, problems, fatal),
    buildTowerSchedule({
      bundled: readBundled('TowerSchedule.json'),
      wiki: readWiki('abyss.json'),
      floorIds,
      problems,
      fatal,
      checks,
    }),
    buildRoleCombatSchedule({
      bundled: readBundled('RoleCombatSchedule.json'),
      wiki: readWiki('theater.json'),
      problems,
      checks,
    }),
    buildHardChallengeSchedule({
      bundled: readBundled('HardChallengeSchedule.json'),
      wiki: readWiki('stygian.json'),
      problems,
      checks,
    }),
  ];

  const tables = raw.map((t) => {
    const body = JSON.stringify(t.data, null, 2);
    return {
      name: t.name,
      body,
      hash: sha256(body),
      size: Buffer.byteLength(body),
      schema_version: SUPPORT_SCHEMA_VERSION,
      generated_at: generatedAt,
      source: t.source,
      entries: t.entries,
      derived: t.derived,
      carried: t.carried,
      notes: t.notes,
      /* 只有排期表可能带：因字段不全而暂存、未进默认包的期次（目前只有幽境无名新期） */
      ...(t.deferred?.length ? { deferred: t.deferred } : {}),
    };
  });

  return { tables, problems, fatal, checks };
}
