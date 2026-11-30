/**
 * 密诀 MantraKey - 本地持久化与安全会话存储模块
 */

import { computeCanary, type RulePreset, clearMasterSeedCache } from './crypto.ts';
import { getRootDomain, toUnicodeDomain } from './domain.ts';

export interface AccountRecord {
  username: string;
  version: number;
  rulePreset: RulePreset;
  displayName?: string; // 站点自定义别名/备注名称 (如 "三毛机场", "坚果云")
  serviceKey?: string; // 通用服务归属标识 (如 "三毛机场")，用于跨域名派生对齐
  aliases?: string[];  // 别名域名列表或通配模式 (如 ["cleanip.io", "gw-*.三毛机场.com"])
  tag?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SessionState {
  isUnlocked: boolean;
  mantra: string | null;
  canary: string | null;
  ttlRemaining: number; // 剩余秒数
}

export interface DomainMeta {
  displayName?: string;
  updatedAt?: number;
}

const SESSION_STORAGE_KEY = 'mantra_active_session';
const ACCOUNTS_PREFIX = 'mantra_accs_';
const DOMAIN_META_PREFIX = 'mantra_meta_';
export const DEFAULT_SESSION_TTL_SECONDS = 15;

/**
 * 判断账号的 serviceKey 是否由历史版本 setDomainDisplayName 错误写入的站点备注名
 * （仅当 serviceKey === displayName 且不同于域名本身，且并非用户通过高级服务标识显式创建时成立）
 */
function isPoisonedDisplayNameServiceKey(
  acc: AccountRecord,
  sourceDomain: string,
  metaDisplayName?: string
): boolean {
  const sk = (acc.serviceKey || '').trim();
  const disp = (metaDisplayName || acc.displayName || '').trim();
  if (!sk || !disp || sk !== disp) return false;

  const cleanSource = sourceDomain.trim().toLowerCase();
  const sourceUnicode = toUnicodeDomain(cleanSource).toLowerCase();
  if (sk.toLowerCase() === cleanSource || sk.toLowerCase() === sourceUnicode) {
    return false;
  }

  return !(acc.tag && acc.tag.startsWith('服务:'));
}

/**
 * 清理单个存储分片中由历史备注逻辑误注入的 serviceKey
 */
function sanitizeDomainAccounts(
  accounts: AccountRecord[],
  sourceDomain: string,
  metaDisplayName?: string
): { accounts: AccountRecord[]; changed: boolean } {
  let changed = false;
  const sanitized = accounts.map((acc) => {
    if (isPoisonedDisplayNameServiceKey(acc, sourceDomain, metaDisplayName)) {
      changed = true;
      const next = { ...acc };
      delete next.serviceKey;
      return next;
    }
    return acc;
  });
  return { accounts: sanitized, changed };
}

/**
 * 自动修复历史遗留的异常数据：
 * 1. 清除因修改站点备注名称而被误写入的 serviceKey
 * 2. 将早期 linkDomainToExisting 克隆生成的“已关联:*”重复分片合并回源站点 aliases 并清理冗余分片
 */
async function repairLegacyMultiDomainStorage(allStorage: Record<string, any>): Promise<Record<string, any>> {
  const updates: Record<string, any> = {};
  const removals: string[] = [];

  // 1. 先修复各分片内部被 displayName 污染的 serviceKey
  for (const [key, val] of Object.entries(allStorage)) {
    if (!key.startsWith(ACCOUNTS_PREFIX) || !Array.isArray(val) || val.length === 0) continue;
    const domain = key.substring(ACCOUNTS_PREFIX.length).toLowerCase();
    const meta = allStorage[`${DOMAIN_META_PREFIX}${domain}`] as DomainMeta | undefined;
    const { accounts: sanitized, changed } = sanitizeDomainAccounts(val as AccountRecord[], domain, meta?.displayName);
    if (changed) {
      allStorage[key] = sanitized;
      updates[key] = sanitized;
    }
  }

  // 2. 识别并折叠早期自动关联产生的冗余克隆分片 (所有记录均带 "已关联: <源域名>" 标记)
  for (const [targetKey, val] of Object.entries(allStorage)) {
    if (!targetKey.startsWith(ACCOUNTS_PREFIX) || !Array.isArray(val) || val.length === 0) continue;
    const targetAccs = val as AccountRecord[];
    if (!targetAccs.every((acc) => Boolean(acc.tag && acc.tag.startsWith('已关联:')))) continue;

    const targetDomain = targetKey.substring(ACCOUNTS_PREFIX.length).toLowerCase();
    const linkedRaw = targetAccs[0].tag!.replace(/^已关联:\s*/, '').trim().toLowerCase();
    const linkedUnicode = toUnicodeDomain(linkedRaw).toLowerCase();

    let matchedSourceKey: string | null = null;
    for (const [candKey, candVal] of Object.entries(allStorage)) {
      if (candKey === targetKey || !candKey.startsWith(ACCOUNTS_PREFIX) || !Array.isArray(candVal) || candVal.length === 0) {
        continue;
      }
      const candDomain = candKey.substring(ACCOUNTS_PREFIX.length).toLowerCase();
      const candUnicode = toUnicodeDomain(candDomain).toLowerCase();
      const candAccs = candVal as AccountRecord[];
      if (candAccs.every((acc) => Boolean(acc.tag && acc.tag.startsWith('已关联:')))) continue;

      if (candDomain === linkedRaw || candUnicode === linkedRaw || candDomain === linkedUnicode || candUnicode === linkedUnicode) {
        matchedSourceKey = candKey;
        break;
      }
    }

    if (!matchedSourceKey) continue;

    const sourceAccs = allStorage[matchedSourceKey] as AccountRecord[];
    const targetUnicode = toUnicodeDomain(targetDomain).toLowerCase();
    const nextSourceAccs = sourceAccs.map((acc) => {
      const existingAliases = Array.isArray(acc.aliases) ? [...acc.aliases] : [];
      const hasAlias = existingAliases.some((item) => {
        const norm = toUnicodeDomain(item.trim().toLowerCase());
        return norm === targetUnicode || norm === targetDomain;
      });
      if (!hasAlias && targetUnicode) {
        existingAliases.push(targetUnicode);
      }
      return {
        ...acc,
        aliases: existingAliases.length > 0 ? existingAliases : undefined,
        updatedAt: Date.now(),
      };
    });

    allStorage[matchedSourceKey] = nextSourceAccs;
    updates[matchedSourceKey] = nextSourceAccs;
    delete allStorage[targetKey];
    removals.push(targetKey);

    const targetMetaKey = `${DOMAIN_META_PREFIX}${targetDomain}`;
    if (allStorage[targetMetaKey]) {
      delete allStorage[targetMetaKey];
      removals.push(targetMetaKey);
    }
  }

  if (Object.keys(updates).length > 0) {
    await chrome.storage.local.set(updates);
  }
  if (removals.length > 0) {
    await chrome.storage.local.remove(removals);
  }
  return allStorage;
}

/**
 * 获取指定域名的自定义别名
 */
export async function getDomainDisplayName(domain: string): Promise<string> {
  if (!domain) return '';
  const dKey = domain.trim().toLowerCase();
  try {
    const metaKey = `${DOMAIN_META_PREFIX}${dKey}`;
    const res = await chrome.storage.local.get([metaKey]);
    if (res[metaKey]?.displayName) {
      return res[metaKey].displayName;
    }
    const accKey = `${ACCOUNTS_PREFIX}${dKey}`;
    const accRes = await chrome.storage.local.get([accKey]);
    const accList = (accRes[accKey] as AccountRecord[]) || [];
    const withName = accList.find((a) => a.displayName || a.serviceKey);
    return withName?.displayName || withName?.serviceKey || '';
  } catch {
    return '';
  }
}

/**
 * 设置/修改指定域名的别名
 */
export async function setDomainDisplayName(domain: string, displayName: string): Promise<void> {
  if (!domain) return;
  const dKey = domain.trim().toLowerCase();
  const trimmedName = displayName.trim();
  const metaKey = `${DOMAIN_META_PREFIX}${dKey}`;
  const now = Date.now();

  // 1. 保存到 meta
  await chrome.storage.local.set({
    [metaKey]: {
      displayName: trimmedName,
      updatedAt: now
    }
  });

  // 2. 同步更新该域名下所有账号记录的展示备注（严禁修改或覆写密码派生基准 serviceKey）
  const accKey = `${ACCOUNTS_PREFIX}${dKey}`;
  const allStorage = await chrome.storage.local.get([accKey, metaKey]);
  const prevDisplayName = (allStorage[metaKey] as DomainMeta | undefined)?.displayName;
  const accs = (allStorage[accKey] as AccountRecord[]) || [];
  if (Array.isArray(accs) && accs.length > 0) {
    const updated = accs.map((a) => {
      const poisoned = isPoisonedDisplayNameServiceKey(a, dKey, prevDisplayName || a.displayName);
      const next: AccountRecord = {
        ...a,
        displayName: trimmedName || undefined,
        updatedAt: now
      };
      if (poisoned) {
        delete next.serviceKey;
      }
      return next;
    });
    await chrome.storage.local.set({ [accKey]: updated });
  }
}

/**
 * 判断目标域名是否匹配别名模式 (支持精确匹配、Unicode/Punycode 归一化与 *.xxx.com 通配符)
 */
export function matchDomainAlias(pattern: string, targetDomain: string): boolean {
  if (!pattern || !targetDomain) return false;
  const p = pattern.trim().toLowerCase();
  const pUnicode = toUnicodeDomain(p).toLowerCase();
  const t = targetDomain.trim().toLowerCase();
  const tUnicode = toUnicodeDomain(t).toLowerCase();
  const tRoot = getRootDomain(t);
  const tRootUnicode = toUnicodeDomain(tRoot).toLowerCase();

  const targets = Array.from(new Set([t, tUnicode, tRoot, tRootUnicode])).filter(Boolean);
  const patterns = Array.from(new Set([p, pUnicode])).filter(Boolean);

  for (const pat of patterns) {
    for (const tgt of targets) {
      if (pat === tgt) return true;
      if (pat.startsWith('*.') && pat.slice(2) === tgt) return true;
      if (pat.includes('*')) {
        const regexStr = '^' + pat.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$';
        try {
          if (new RegExp(regexStr).test(tgt)) return true;
        } catch {}
      }
    }
  }
  return false;
}

/**
 * 获取指定域名的账号列表 (支持本域直查 + 根域名继承 + 跨域名别名 + 服务归属/标题智能识别)
 */
export async function getAccountsForDomain(domain: string, pageTitle = ''): Promise<AccountRecord[]> {
  if (!domain) return [];
  const rawDomain = domain.trim().toLowerCase();
  const unicodeDomain = toUnicodeDomain(rawDomain).toLowerCase();
  const rootRaw = getRootDomain(rawDomain);
  const rootUnicode = toUnicodeDomain(rootRaw).toLowerCase();

  const candidateDomains = Array.from(
    new Set([rawDomain, unicodeDomain, rootRaw, rootUnicode])
  ).filter(Boolean);

  try {
    const rawStorage = await chrome.storage.local.get(null);
    const allStorage = await repairLegacyMultiDomainStorage(rawStorage);
    const resultMap = new Map<string, AccountRecord>();

    // 1. 先加入本域名及其根域名、Unicode 形式直接绑定的账号
    for (const cand of candidateDomains) {
      const key = `${ACCOUNTS_PREFIX}${cand}`;
      const list = Array.isArray(allStorage[key]) ? (allStorage[key] as AccountRecord[]) : [];
      for (const item of list) {
        if (item?.username && !resultMap.has(item.username.toLowerCase())) {
          const resolvedServiceKey =
            item.serviceKey?.trim() || (cand !== rawDomain ? cand : undefined);
          resultMap.set(item.username.toLowerCase(), {
            ...item,
            serviceKey: resolvedServiceKey,
            tag: item.tag || (cand !== rawDomain ? `根域匹配: ${cand}` : undefined)
          });
        }
      }
    }

    // 2. 扫描其它站点的别名定义与通用服务标识 (如三毛机场镜像站、cleanip.io 等)
    for (const [key, val] of Object.entries(allStorage)) {
      if (!key.startsWith(ACCOUNTS_PREFIX) || !Array.isArray(val)) {
        continue;
      }
      const sourceDomain = key.substring(ACCOUNTS_PREFIX.length).toLowerCase();
      for (const item of val as AccountRecord[]) {
        if (!item?.username || resultMap.has(item.username.toLowerCase())) continue;

        // 2.1 检查别名列表中是否有匹配当前候选域名的模式
        const aliases = Array.isArray(item.aliases) ? item.aliases : [];
        const isAliasMatched = aliases.some((pattern) =>
          candidateDomains.some((cand) => matchDomainAlias(pattern, cand))
        );

        // 2.2 检查服务标识 (如 serviceKey: '三毛机场') 是否匹配域名文本 (如 gw-1.三毛机场.com)
        const serviceKey = (item.serviceKey || '').trim().toLowerCase();
        const isServiceMatched =
          Boolean(serviceKey) &&
          candidateDomains.some(
            (cand) => cand.includes(serviceKey) || serviceKey.includes(cand)
          );

        // 2.3 检查网页标题是否匹配服务标识 (如网页标题为 "三毛机场 - 登录")
        const isTitleMatched =
          Boolean(serviceKey) &&
          Boolean(pageTitle) &&
          pageTitle.toLowerCase().includes(serviceKey);

        if (isAliasMatched || isServiceMatched || isTitleMatched) {
          const resolvedServiceKey =
            item.serviceKey?.trim() || (sourceDomain !== rawDomain ? sourceDomain : undefined);
          resultMap.set(item.username.toLowerCase(), {
            ...item,
            serviceKey: resolvedServiceKey,
            tag: item.tag || (item.serviceKey ? `服务: ${item.serviceKey}` : (isTitleMatched ? `标题识别: ${serviceKey}` : `镜像关联: ${toUnicodeDomain(sourceDomain)}`))
          });
        }
      }
    }

    return Array.from(resultMap.values());
  } catch (e) {
    console.warn('[MantraKey Storage] 读取账号列表失败:', e);
    return [];
  }
}

export interface DomainAccountsGroup {
  domain: string;
  unicodeDomain: string;
  displayName?: string;
  serviceKey?: string;
  associatedDomains: string[]; // 关联的全部域名清单 (包括 aliases 与通过 serviceKey/tag 关联的镜像域名)
  accounts: AccountRecord[];
}

/**
 * 获取全量已保存站点与账号清单（支持用户纵览所有记录、别名与关联详情）
 */
export async function getAllAccountsManifest(): Promise<DomainAccountsGroup[]> {
  try {
    const rawStorage = await chrome.storage.local.get(null);
    const allStorage = await repairLegacyMultiDomainStorage(rawStorage);
    const groups: DomainAccountsGroup[] = [];

    // 1. 扫描建立多端关联别名与通用服务索引
    const domainAliasMap = new Map<string, Set<string>>();
    const serviceKeyDomainMap = new Map<string, Set<string>>();

    for (const [key, val] of Object.entries(allStorage)) {
      if (key.startsWith(ACCOUNTS_PREFIX) && Array.isArray(val) && val.length > 0) {
        const domain = key.substring(ACCOUNTS_PREFIX.length).toLowerCase();
        const accounts = val as AccountRecord[];

        if (!domainAliasMap.has(domain)) {
          domainAliasMap.set(domain, new Set());
        }

        for (const acc of accounts) {
          if (Array.isArray(acc.aliases)) {
            for (const alias of acc.aliases) {
              const cleanAlias = toUnicodeDomain(alias.trim().toLowerCase());
              if (cleanAlias && cleanAlias !== domain && cleanAlias !== toUnicodeDomain(domain)) {
                domainAliasMap.get(domain)!.add(cleanAlias);
              }
            }
          }
          if (acc.serviceKey) {
            const sk = acc.serviceKey.trim().toLowerCase();
            if (!serviceKeyDomainMap.has(sk)) {
              serviceKeyDomainMap.set(sk, new Set());
            }
            serviceKeyDomainMap.get(sk)!.add(toUnicodeDomain(domain));
          }
        }
      }
    }

    // 2. 组装 groups 并填充自定义别名与多域名关联详情
    for (const [key, val] of Object.entries(allStorage)) {
      if (key.startsWith(ACCOUNTS_PREFIX) && Array.isArray(val) && val.length > 0) {
        const domain = key.substring(ACCOUNTS_PREFIX.length);
        const accounts = val as AccountRecord[];
        const metaKey = `${DOMAIN_META_PREFIX}${domain.toLowerCase()}`;
        const meta = allStorage[metaKey] as DomainMeta | undefined;

        const displayName = meta?.displayName ||
          accounts.find((a) => a.displayName)?.displayName ||
          accounts.find((a) => a.serviceKey)?.serviceKey ||
          '';

        const serviceKey = accounts.find((a) => a.serviceKey)?.serviceKey;

        // 收集该域名的全部关联域名
        const assocSet = new Set<string>(domainAliasMap.get(domain.toLowerCase()) || []);

        // 若有 serviceKey，将共享相同 serviceKey 的其他域名也加入关联详情
        if (serviceKey) {
          const skKey = serviceKey.trim().toLowerCase();
          const sharedDomains = serviceKeyDomainMap.get(skKey);
          if (sharedDomains) {
            for (const sd of sharedDomains) {
              if (sd !== domain && sd !== toUnicodeDomain(domain)) {
                assocSet.add(sd);
              }
            }
          }
        }

        // 检查 accounts 的 tag 中包含的 "已关联: xxx"
        for (const a of accounts) {
          if (a.tag && a.tag.startsWith('已关联:')) {
            const linked = a.tag.replace(/^已关联:\s*/, '').trim();
            if (linked && linked !== domain && linked !== toUnicodeDomain(domain)) {
              assocSet.add(toUnicodeDomain(linked));
            }
          }
        }

        groups.push({
          domain,
          unicodeDomain: toUnicodeDomain(domain),
          displayName: displayName || undefined,
          serviceKey,
          associatedDomains: Array.from(assocSet),
          accounts,
        });
      }
    }

    return groups;
  } catch {
    return [];
  }
}

/**
 * 将某个已有域名的账号或服务关联到当前域名 (将当前域名归入源站点别名并统一派生基准，不克隆重复站点记录)
 */
export async function linkDomainToExisting(targetDomain: string, sourceDomain: string): Promise<boolean> {
  if (!targetDomain || !sourceDomain) return false;
  const cleanSource = sourceDomain.trim().toLowerCase();
  const sourceUnicode = toUnicodeDomain(cleanSource).toLowerCase();
  const targetRaw = targetDomain.trim().toLowerCase();
  const targetUnicode = toUnicodeDomain(targetRaw).toLowerCase();
  const targetAlias = normalizeDomainAliasInput(targetRaw) || targetUnicode || targetRaw;

  const rawStorage = await chrome.storage.local.get(null);
  const allStorage = await repairLegacyMultiDomainStorage(rawStorage);

  const primarySourceKey = `${ACCOUNTS_PREFIX}${cleanSource}`;
  const fallbackSourceKey = `${ACCOUNTS_PREFIX}${sourceUnicode}`;
  const sourceKey = Array.isArray(allStorage[primarySourceKey]) && allStorage[primarySourceKey].length > 0
    ? primarySourceKey
    : fallbackSourceKey;
  const sourceAccs = allStorage[sourceKey] as AccountRecord[] | undefined;
  if (!Array.isArray(sourceAccs) || sourceAccs.length === 0) return false;

  if (targetRaw === cleanSource || targetUnicode === sourceUnicode) {
    return true;
  }

  // 1. 确定统一的 serviceKey 派生基准：
  // 优先沿用源站点显式设置的 serviceKey；若未设置，则以源站点规范域名作为统一派生基底
  const canonicalSourceDomain = sourceKey.substring(ACCOUNTS_PREFIX.length);
  const canonicalServiceKey = sourceAccs.find((a) => a.serviceKey)?.serviceKey || canonicalSourceDomain;
  const now = Date.now();

  // 2. 更新源站点的记录：固化 serviceKey 并追加规范化的 target 域名别名（避免插入 punycode+unicode 重复别名）
  const updatedSource = sourceAccs.map((acc) => {
    const existingAliases = Array.isArray(acc.aliases) ? [...acc.aliases] : [];
    const hasMatch = existingAliases.some((item) => {
      const norm = toUnicodeDomain(item.trim().toLowerCase());
      return norm === targetAlias || norm === targetRaw;
    });
    if (!hasMatch && targetAlias) {
      existingAliases.push(targetAlias);
    }
    return {
      ...acc,
      serviceKey: acc.serviceKey || canonicalServiceKey,
      aliases: existingAliases,
      updatedAt: now
    };
  });

  await chrome.storage.local.set({ [sourceKey]: updatedSource });

  // 3. 清理目标镜像域名下的冗余/误建分片，避免清单出现重复站点卡片
  const keysToRemove: string[] = [];
  for (const candidateTarget of Array.from(new Set([targetRaw, targetUnicode]))) {
    const tAccKey = `${ACCOUNTS_PREFIX}${candidateTarget}`;
    const tMetaKey = `${DOMAIN_META_PREFIX}${candidateTarget}`;
    if (tAccKey !== sourceKey && tAccKey in allStorage) {
      keysToRemove.push(tAccKey);
    }
    if (tMetaKey !== `${DOMAIN_META_PREFIX}${canonicalSourceDomain}` && tMetaKey in allStorage) {
      keysToRemove.push(tMetaKey);
    }
  }
  if (keysToRemove.length > 0) {
    await chrome.storage.local.remove(keysToRemove);
  }

  return true;
}

/**
 * 规范化关联域名/通配符输入（支持粘贴完整 URL、大小写及 Punycode，保留 *. 通配符）
 */
export function normalizeDomainAliasInput(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  let value = raw.trim();
  if (!value) return '';

  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).hostname;
    } catch {
      value = value.replace(/^https?:\/\//i, '');
    }
  } else {
    value = value.split('/')[0];
  }

  // 去除端口号并转为小写 Unicode（保留 *. 通配符前缀）
  value = value.replace(/:\d+$/, '').trim().toLowerCase();
  if (!value || value.includes(' ')) return '';
  return toUnicodeDomain(value);
}

/**
 * 为指定站点追加一个关联镜像域名/通配符，并确保派生基准 serviceKey 一致
 */
export async function addDomainAlias(
  sourceDomain: string,
  rawAlias: string
): Promise<{ ok: boolean; alias?: string; message?: string }> {
  const cleanSource = sourceDomain.trim().toLowerCase();
  const sourceUnicode = toUnicodeDomain(cleanSource);
  const alias = normalizeDomainAliasInput(rawAlias);

  if (!cleanSource || !alias) {
    return { ok: false, message: '请输入有效的关联域名或通配符' };
  }
  if (alias === cleanSource || alias === sourceUnicode) {
    return { ok: false, message: '无需将当前站点域名关联给自己' };
  }

  const sourceKey = `${ACCOUNTS_PREFIX}${cleanSource}`;
  const metaKey = `${DOMAIN_META_PREFIX}${cleanSource}`;
  const res = await chrome.storage.local.get([sourceKey, metaKey]);
  const rawSourceAccs = Array.isArray(res[sourceKey]) ? (res[sourceKey] as AccountRecord[]) : [];
  if (rawSourceAccs.length === 0) {
    return { ok: false, message: '当前站点尚无账号记录，无法添加关联域名' };
  }

  const metaDisplayName = (res[metaKey] as DomainMeta | undefined)?.displayName;
  const { accounts: sourceAccs } = sanitizeDomainAccounts(rawSourceAccs, cleanSource, metaDisplayName);
  const canonicalServiceKey = sourceAccs.find((a) => a.serviceKey)?.serviceKey || cleanSource;
  const now = Date.now();
  let alreadyExists = false;

  const updated = sourceAccs.map((acc) => {
    const existingAliases = Array.isArray(acc.aliases) ? [...acc.aliases] : [];
    const hasMatch = existingAliases.some(
      (item) => toUnicodeDomain(item.trim().toLowerCase()) === alias
    );
    if (hasMatch) {
      alreadyExists = true;
    } else {
      existingAliases.push(alias);
    }
    return {
      ...acc,
      serviceKey: acc.serviceKey || canonicalServiceKey,
      aliases: existingAliases,
      updatedAt: now,
    };
  });

  await chrome.storage.local.set({ [sourceKey]: updated });
  return {
    ok: true,
    alias,
    message: alreadyExists ? `关联域名 [${alias}] 已存在` : `已添加关联域名 [${alias}]`,
  };
}

/**
 * 从指定站点移除一个关联域名/通配符（若存在双向自动关联记录则同步解绑）
 */
export async function removeDomainAlias(sourceDomain: string, rawAlias: string): Promise<boolean> {
  const cleanSource = sourceDomain.trim().toLowerCase();
  const sourceUnicode = toUnicodeDomain(cleanSource);
  const targetAlias = normalizeDomainAliasInput(rawAlias);
  if (!cleanSource || !targetAlias) return false;

  const allStorage = await chrome.storage.local.get(null);
  const sourceKey = `${ACCOUNTS_PREFIX}${cleanSource}`;
  const sourceAccs = Array.isArray(allStorage[sourceKey]) ? (allStorage[sourceKey] as AccountRecord[]) : [];
  if (sourceAccs.length === 0) return false;

  const now = Date.now();
  const isTargetMatch = (candidate: string) => {
    const norm = toUnicodeDomain(candidate.trim().toLowerCase());
    return norm === targetAlias || candidate.trim().toLowerCase() === rawAlias.trim().toLowerCase();
  };

  const updatedSource = sourceAccs.map((acc) => ({
    ...acc,
    aliases: Array.isArray(acc.aliases) ? acc.aliases.filter((item) => !isTargetMatch(item)) : undefined,
    tag: acc.tag?.startsWith('已关联:') && isTargetMatch(acc.tag.replace(/^已关联:\s*/, ''))
      ? 'Personal'
      : acc.tag,
    updatedAt: now,
  }));

  const updates: Record<string, AccountRecord[]> = { [sourceKey]: updatedSource };

  // 若目标镜像域名也存在独立存储记录，清理反向别名与自动关联标记，避免 serviceKey 再次聚合回显
  for (const [storageKey, val] of Object.entries(allStorage)) {
    if (!storageKey.startsWith(ACCOUNTS_PREFIX) || storageKey === sourceKey || !Array.isArray(val)) {
      continue;
    }
    const candidateDomain = storageKey.substring(ACCOUNTS_PREFIX.length);
    if (!isTargetMatch(candidateDomain)) continue;

    const sourceServiceKey = sourceAccs.find((a) => a.serviceKey)?.serviceKey?.trim().toLowerCase();
    const cleanedTarget = (val as AccountRecord[]).map((acc) => {
      const nextAliases = Array.isArray(acc.aliases)
        ? acc.aliases.filter((item) => {
            const norm = toUnicodeDomain(item.trim().toLowerCase());
            return norm !== cleanSource && norm !== sourceUnicode;
          })
        : undefined;
      const wasAutoLinked = Boolean(acc.tag?.startsWith('已关联:'));
      const sharesSourceKey = Boolean(sourceServiceKey && acc.serviceKey?.trim().toLowerCase() === sourceServiceKey);

      return {
        ...acc,
        aliases: nextAliases,
        tag: wasAutoLinked ? 'Personal' : acc.tag,
        serviceKey: wasAutoLinked && sharesSourceKey ? candidateDomain : acc.serviceKey,
        updatedAt: now,
      };
    });
    updates[storageKey] = cleanedTarget;
  }

  await chrome.storage.local.set(updates);
  return true;
}

/**
 * 解析并定位实际持有指定账号的存储 Key（优先本域名直存分片，其次回溯根域或别名归属分片）
 */
async function resolveOwnerStorageKey(
  domain: string,
  username: string
): Promise<{ storageKey: string; accounts: AccountRecord[] } | null> {
  const cleanDomain = domain.trim().toLowerCase();
  const unicodeDomain = toUnicodeDomain(cleanDomain).toLowerCase();
  const rootRaw = getRootDomain(cleanDomain);
  const rootUnicode = toUnicodeDomain(rootRaw).toLowerCase();
  const candidateDomains = Array.from(
    new Set([cleanDomain, unicodeDomain, rootRaw, rootUnicode])
  ).filter(Boolean);

  const rawStorage = await chrome.storage.local.get(null);
  const allStorage = await repairLegacyMultiDomainStorage(rawStorage);
  const targetUser = username.trim().toLowerCase();

  for (const cand of candidateDomains) {
    const key = `${ACCOUNTS_PREFIX}${cand}`;
    const list = Array.isArray(allStorage[key]) ? (allStorage[key] as AccountRecord[]) : [];
    if (list.some((item) => item?.username?.toLowerCase() === targetUser)) {
      return { storageKey: key, accounts: [...list] };
    }
  }

  for (const [key, val] of Object.entries(allStorage)) {
    if (!key.startsWith(ACCOUNTS_PREFIX) || !Array.isArray(val)) continue;
    const list = val as AccountRecord[];
    for (const item of list) {
      if (!item?.username || item.username.toLowerCase() !== targetUser) continue;
      const aliases = Array.isArray(item.aliases) ? item.aliases : [];
      const isAliasMatched = aliases.some((pattern) =>
        candidateDomains.some((cand) => matchDomainAlias(pattern, cand))
      );
      const sk = (item.serviceKey || '').trim().toLowerCase();
      const isServiceMatched = Boolean(sk) && candidateDomains.some((cand) => cand.includes(sk) || sk.includes(cand));
      if (isAliasMatched || isServiceMatched) {
        return { storageKey: key, accounts: [...list] };
      }
    }
  }

  return null;
}

/**
 * 保存或更新指定域名的账号记录（仅读取当前分片或已有归属分片，严禁把兄弟/根域账号克隆成新卡片）
 */
export async function saveAccountForDomain(
  domain: string,
  account: Omit<AccountRecord, 'createdAt' | 'updatedAt'>
): Promise<AccountRecord> {
  if (!domain) throw new Error('域名不能为空');
  if (!account.username) throw new Error('账号名称不能为空');

  const rawKey = `${ACCOUNTS_PREFIX}${domain.toLowerCase()}`;
  const res = await chrome.storage.local.get([rawKey]);
  const existing = Array.isArray(res[rawKey]) ? ([...(res[rawKey] as AccountRecord[])]) : [];
  const now = Date.now();

  // 若当前账号未显式指定 serviceKey，但本分片已有关联的 serviceKey，自动继承
  let finalServiceKey = account.serviceKey;
  if (!finalServiceKey) {
    const existingWithServiceKey = existing.find((a) => a.serviceKey)?.serviceKey;
    if (existingWithServiceKey) {
      finalServiceKey = existingWithServiceKey;
    }
  }

  const accountToSave = {
    ...account,
    serviceKey: finalServiceKey
  };

  const idx = existing.findIndex(
    (item) => item.username.toLowerCase() === accountToSave.username.toLowerCase()
  );

  let finalRecord: AccountRecord;
  if (idx >= 0) {
    finalRecord = {
      ...existing[idx],
      ...accountToSave,
      updatedAt: now,
    };
    existing[idx] = finalRecord;
  } else {
    finalRecord = {
      ...accountToSave,
      createdAt: now,
      updatedAt: now,
    };
    existing.unshift(finalRecord);
  }

  await chrome.storage.local.set({ [rawKey]: existing });
  return finalRecord;
}

/**
 * 删除指定域名的某个账号（若为根域/别名继承账号，则在真实归属分片中移除）
 */
export async function deleteAccountFromDomain(domain: string, username: string): Promise<void> {
  if (!domain || !username) return;
  const owner = await resolveOwnerStorageKey(domain, username);
  if (!owner) return;
  const filtered = owner.accounts.filter(
    (item) => item.username.toLowerCase() !== username.toLowerCase()
  );
  await chrome.storage.local.set({ [owner.storageKey]: filtered });
}

/**
 * 调整指定账号的版本号 (v1 -> v2)（若为根域/别名继承账号，则在真实归属分片中更新）
 */
export async function updateAccountVersion(
  domain: string,
  username: string,
  newVersion: number
): Promise<AccountRecord | null> {
  if (!domain || !username || newVersion < 1) return null;
  const owner = await resolveOwnerStorageKey(domain, username);
  if (!owner) return null;
  const target = owner.accounts.find(
    (item) => item.username.toLowerCase() === username.toLowerCase()
  );
  if (!target) return null;

  target.version = newVersion;
  target.updatedAt = Date.now();
  await chrome.storage.local.set({ [owner.storageKey]: owner.accounts });
  return target;
}

/**
 * 读取当前主口令安全会话状态 (带 15 秒 TTL 物理超时判断)
 */
export async function getSessionState(): Promise<SessionState> {
  try {
    const res = await chrome.storage.local.get([SESSION_STORAGE_KEY]);
    const data = res[SESSION_STORAGE_KEY];

    if (!data || !data.mantra || !data.expiresAt) {
      return {
        isUnlocked: false,
        mantra: null,
        canary: null,
        ttlRemaining: 0,
      };
    }

    const now = Date.now();
    const remainingMs = data.expiresAt - now;

    if (remainingMs <= 0) {
      // 已经过期，立即安全清理
      await lockSession();
      return {
        isUnlocked: false,
        mantra: null,
        canary: null,
        ttlRemaining: 0,
      };
    }

    return {
      isUnlocked: true,
      mantra: data.mantra,
      canary: data.canary,
      ttlRemaining: Math.floor(remainingMs / 1000),
    };
  } catch (e) {
    console.warn('[MantraKey Storage] 读取会话状态异常:', e);
    return {
      isUnlocked: false,
      mantra: null,
      canary: null,
      ttlRemaining: 0,
    };
  }
}

/**
 * 激活/解锁主口令会话 (默认 15 秒 TTL)
 */
export async function unlockSession(
  mantra: string,
  ttlSeconds: number = DEFAULT_SESSION_TTL_SECONDS
): Promise<SessionState> {
  const canary = await computeCanary(mantra);
  const expiresAt = Date.now() + ttlSeconds * 1000;

  await chrome.storage.local.set({
    [SESSION_STORAGE_KEY]: {
      mantra,
      canary,
      expiresAt,
    },
  });

  return {
    isUnlocked: true,
    mantra,
    canary,
    ttlRemaining: ttlSeconds,
  };
}

/**
 * 续期当前会话 (Keepalive)
 */
export async function touchSession(ttlSeconds: number = DEFAULT_SESSION_TTL_SECONDS): Promise<void> {
  const current = await getSessionState();
  if (current.isUnlocked && current.mantra) {
    const expiresAt = Date.now() + ttlSeconds * 1000;
    await chrome.storage.local.set({
      [SESSION_STORAGE_KEY]: {
        mantra: current.mantra,
        canary: current.canary,
        expiresAt,
      },
    });
  }
}

/**
 * 立即锁定会话，彻底擦除存储与内存
 */
export async function lockSession(): Promise<void> {
  clearMasterSeedCache();
  try {
    await chrome.storage.local.remove([SESSION_STORAGE_KEY]);
  } catch (e) {
    console.warn('[MantraKey Storage] 锁定会话清理异常:', e);
  }
}
