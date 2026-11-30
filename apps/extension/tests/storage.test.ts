import test from 'node:test';
import assert from 'node:assert';

// Mock chrome.storage.local for Node.js test environment
const mockStorage: Record<string, any> = {};

(globalThis as any).chrome = {
  storage: {
    local: {
      get: async (keys: any) => {
        if (!keys) return { ...mockStorage };
        if (typeof keys === 'string') return { [keys]: mockStorage[keys] };
        if (Array.isArray(keys)) {
          const res: Record<string, any> = {};
          keys.forEach((k) => { res[k] = mockStorage[k]; });
          return res;
        }
        return { ...mockStorage };
      },
      set: async (items: Record<string, any>) => {
        Object.assign(mockStorage, items);
      },
      remove: async (keys: string | string[]) => {
        const arr = Array.isArray(keys) ? keys : [keys];
        arr.forEach((k) => delete mockStorage[k]);
      },
    },
  },
};

import {
  saveAccountForDomain,
  getAccountsForDomain,
  getAllAccountsManifest,
  linkDomainToExisting,
  addDomainAlias,
  removeDomainAlias,
  normalizeDomainAliasInput,
  matchDomainAlias,
  setDomainDisplayName,
  getDomainDisplayName,
  unlockSession,
  getSessionState,
  DEFAULT_SESSION_TTL_SECONDS,
} from '../src/utils/storage.ts';
import { deriveSitePassword } from '../src/utils/crypto.ts';

test('matchDomainAlias 通配与跨域模式匹配', () => {
  assert.strictEqual(matchDomainAlias('*.三毛机场.com', 'gw-1.三毛机场.com'), true);
  assert.strictEqual(matchDomainAlias('*.三毛机场.com', '三毛机场.com'), true);
  assert.strictEqual(matchDomainAlias('cleanip.io', 'cleanip.io'), true);
  assert.strictEqual(matchDomainAlias('cleanip.io', 'other.com'), false);
});

test('getAccountsForDomain 动态常变域名识别 (三毛机场根域、Punycode与ServiceKey继承)', async () => {
  // 模拟用户在 三毛机场.com 存过账号，serviceKey 为 '三毛机场'
  await saveAccountForDomain('三毛机场.com', {
    username: 'sanmao_user@gmail.com',
    version: 1,
    rulePreset: 'standard-16',
    serviceKey: '三毛机场',
    aliases: ['*.三毛机场.com', 'cleanip.io'],
    tag: '服务: 三毛机场',
  });

  // 1. 访问动态子域 gw-1.三毛机场.com -> 应该智能继承
  const res1 = await getAccountsForDomain('gw-1.三毛机场.com');
  assert.strictEqual(res1.length, 1);
  assert.strictEqual(res1[0].username, 'sanmao_user@gmail.com');

  // 2. 访问 Punycode 形式的子域 gw-1.xn--ehqx7tcnnope.com -> 应该智能匹配
  const res2 = await getAccountsForDomain('gw-1.xn--ehqx7tcnnope.com');
  assert.strictEqual(res2.length, 1);
  assert.strictEqual(res2[0].username, 'sanmao_user@gmail.com');

  // 3. 访问别名站 cleanip.io -> 应该智能匹配
  const res3 = await getAccountsForDomain('cleanip.io');
  assert.strictEqual(res3.length, 1);
  assert.strictEqual(res3[0].username, 'sanmao_user@gmail.com');

  // 4. 访问一个完全陌生的域名，但网页标题含有 '三毛机场 - 登录中心' -> 应该智能匹配
  const res4 = await getAccountsForDomain('random-mirror-site.net', '三毛机场 - 登录中心');
  assert.strictEqual(res4.length, 1);
  assert.strictEqual(res4[0].username, 'sanmao_user@gmail.com');
});

test('getAllAccountsManifest 与 linkDomainToExisting 关联测试', async () => {
  const manifest = await getAllAccountsManifest();
  assert.ok(manifest.length >= 1);
  const found = manifest.find((g) => g.unicodeDomain.includes('三毛机场'));
  assert.ok(found);
  assert.strictEqual(found.accounts[0].username, 'sanmao_user@gmail.com');

  // 先模拟在镜像域名上存在一个未关联的错误旧记录 (serviceKey 为空，version 为 99)
  await saveAccountForDomain('new-flight-gw.org', {
    username: 'sanmao_user@gmail.com',
    version: 99,
    rulePreset: 'alphanumeric-16',
  });

  // 测试手动将新域名关联到已有服务
  const linked = await linkDomainToExisting('new-flight-gw.org', '三毛机场.com');
  assert.strictEqual(linked, true);

  // 再次查询新域名：验证旧错误记录被覆写，serviceKey 成功对齐为 '三毛机场'，且版本同步对齐
  const resLinked = await getAccountsForDomain('new-flight-gw.org');
  assert.strictEqual(resLinked.length, 1);
  assert.strictEqual(resLinked[0].username, 'sanmao_user@gmail.com');
  assert.strictEqual(resLinked[0].serviceKey, '三毛机场');
  assert.strictEqual(resLinked[0].version, 1);
  assert.strictEqual(resLinked[0].rulePreset, 'standard-16');
});

test('站点自定义别名 (DisplayName) 与多域名关联详情 (associatedDomains) 测试', async () => {
  // 1. 设置自定义别名
  await setDomainDisplayName('三毛机场.com', '三毛专线');
  const alias = await getDomainDisplayName('三毛机场.com');
  assert.strictEqual(alias, '三毛专线');

  // 2. 检查全量清单：聚合了别名与多域名关联详情
  const manifest = await getAllAccountsManifest();
  const group = manifest.find((g) => g.unicodeDomain.includes('三毛机场'));
  assert.ok(group);
  assert.strictEqual(group.displayName, '三毛专线');

  // 验证 associatedDomains 包含了前面 link 的 new-flight-gw.org 以及 aliases 中的 cleanip.io
  assert.ok(group.associatedDomains.length >= 1);
  assert.ok(group.associatedDomains.some((d) => d.includes('cleanip.io') || d.includes('new-flight-gw.org')));
});

test('addDomainAlias 与 removeDomainAlias 应支持增删关联镜像网站并同步清单显示', async () => {
  assert.strictEqual(normalizeDomainAliasInput('https://Mirror.Example.com:8443/login'), 'mirror.example.com');
  assert.strictEqual(normalizeDomainAliasInput('*.Example.com'), '*.example.com');

  const added = await addDomainAlias('三毛机场.com', 'https://node2.三毛机场.com/auth');
  assert.strictEqual(added.ok, true);
  assert.strictEqual(added.alias, 'node2.三毛机场.com');

  let manifest = await getAllAccountsManifest();
  let group = manifest.find((g) => g.unicodeDomain.includes('三毛机场'));
  assert.ok(group?.associatedDomains.includes('node2.三毛机场.com'));

  // 移除手动添加的域名别名
  const removedManual = await removeDomainAlias('三毛机场.com', 'node2.三毛机场.com');
  assert.strictEqual(removedManual, true);

  // 移除通过 linkDomainToExisting 自动关联的镜像站点，应同步解绑避免 serviceKey 再次聚合回显
  const removedLinked = await removeDomainAlias('三毛机场.com', 'new-flight-gw.org');
  assert.strictEqual(removedLinked, true);

  manifest = await getAllAccountsManifest();
  group = manifest.find((g) => g.unicodeDomain.includes('三毛机场'));
  assert.strictEqual(group?.associatedDomains.includes('node2.三毛机场.com'), false);
  assert.strictEqual(group?.associatedDomains.includes('new-flight-gw.org'), false);
});

test('Punycode 多域名关联不产生重复站点卡片、不污染 serviceKey 且密码派生完全一致', async () => {
  // 清空测试存储确保独立验证
  for (const k of Object.keys(mockStorage)) {
    delete mockStorage[k];
  }

  // 1. 模拟用户在主域 xn--ehqx7tcnnope.com 保存原始账号（无自定义 serviceKey）
  await saveAccountForDomain('xn--ehqx7tcnnope.com', {
    username: 'lylyuanliang@gmail.com',
    version: 1,
    rulePreset: 'standard-16',
    tag: 'Personal',
  });

  // 2. 设置站点中文备注名为 "三毛机场"，不应污染 serviceKey
  await setDomainDisplayName('xn--ehqx7tcnnope.com', '三毛机场');
  const directAccs = await getAccountsForDomain('xn--ehqx7tcnnope.com');
  assert.strictEqual(directAccs.length, 1);
  assert.strictEqual(directAccs[0].serviceKey, undefined);

  // 3. 在子域/镜像站 gw-1.xn--ehqx7tcnnope.com 访问并手动点击关联
  const linked1 = await linkDomainToExisting('gw-1.xn--ehqx7tcnnope.com', 'xn--ehqx7tcnnope.com');
  const linked2 = await linkDomainToExisting('gw-2.xn--ehqx7tcnnope.com', 'xn--ehqx7tcnnope.com');
  assert.strictEqual(linked1, true);
  assert.strictEqual(linked2, true);

  // 4. 校验全量清单：只能有 1 张三毛机场主卡片，不能产生 gw-1 / gw-2 重复卡片
  const manifest = await getAllAccountsManifest();
  assert.strictEqual(manifest.length, 1);
  assert.strictEqual(manifest[0].domain, 'xn--ehqx7tcnnope.com');
  assert.strictEqual(manifest[0].displayName, '三毛机场');
  assert.ok(manifest[0].associatedDomains.includes('gw-1.三毛机场.com'));
  assert.ok(manifest[0].associatedDomains.includes('gw-2.三毛机场.com'));

  // 5. 校验在 gw-1 上获取账号时 serviceKey 为规范主域 xn--ehqx7tcnnope.com，且派生密码与主域完全一致
  const mirrorAccs = await getAccountsForDomain('gw-1.xn--ehqx7tcnnope.com');
  assert.strictEqual(mirrorAccs.length, 1);
  assert.strictEqual(mirrorAccs[0].serviceKey, 'xn--ehqx7tcnnope.com');

  const pwdCanonical = await deriveSitePassword('TestMantra#2026', 'xn--ehqx7tcnnope.com', 'lylyuanliang@gmail.com', 1, 'standard-16');
  const pwdOnMirror = await deriveSitePassword('TestMantra#2026', mirrorAccs[0].serviceKey || 'gw-1.xn--ehqx7tcnnope.com', mirrorAccs[0].username, mirrorAccs[0].version, mirrorAccs[0].rulePreset);
  assert.strictEqual(pwdOnMirror, pwdCanonical);
});

test('自动修复旧版遗留的 displayName 污染 serviceKey 与克隆重复分片', async () => {
  for (const k of Object.keys(mockStorage)) {
    delete mockStorage[k];
  }

  // 构造旧版本遗留的脏数据：主域被备注误写入 serviceKey: '三毛机场'，且存在克隆分片 gw-1/gw-2
  mockStorage['mantra_meta_xn--ehqx7tcnnope.com'] = { displayName: '三毛机场', updatedAt: 1000 };
  mockStorage['mantra_accs_xn--ehqx7tcnnope.com'] = [{
    username: 'lylyuanliang@gmail.com',
    version: 1,
    rulePreset: 'standard-16',
    displayName: '三毛机场',
    serviceKey: '三毛机场',
    aliases: ['gw-1.三毛机场.com'],
    tag: 'Personal',
    createdAt: 1000,
    updatedAt: 1000,
  }];
  mockStorage['mantra_accs_gw-1.xn--ehqx7tcnnope.com'] = [{
    username: 'lylyuanliang@gmail.com',
    version: 1,
    rulePreset: 'standard-16',
    displayName: '三毛机场',
    serviceKey: '三毛机场',
    tag: '已关联: 三毛机场.com',
    createdAt: 1000,
    updatedAt: 1000,
  }];
  mockStorage['mantra_accs_gw-2.xn--ehqx7tcnnope.com'] = [{
    username: 'lylyuanliang@gmail.com',
    version: 1,
    rulePreset: 'standard-16',
    displayName: '三毛机场',
    serviceKey: '三毛机场',
    tag: '已关联: 三毛机场.com',
    createdAt: 1000,
    updatedAt: 1000,
  }];

  const manifest = await getAllAccountsManifest();
  assert.strictEqual(manifest.length, 1);
  assert.strictEqual(manifest[0].domain, 'xn--ehqx7tcnnope.com');
  assert.ok(manifest[0].associatedDomains.includes('gw-1.三毛机场.com'));
  assert.ok(manifest[0].associatedDomains.includes('gw-2.三毛机场.com'));

  const healedOnMirror = await getAccountsForDomain('gw-1.xn--ehqx7tcnnope.com');
  assert.strictEqual(healedOnMirror.length, 1);
  assert.strictEqual(healedOnMirror[0].serviceKey, 'xn--ehqx7tcnnope.com');
});

test('会话缓存默认 TTL 为 15 秒且到期自动锁定', async () => {
  assert.strictEqual(DEFAULT_SESSION_TTL_SECONDS, 15);
  const unlocked = await unlockSession('MantraSecret!123');
  assert.strictEqual(unlocked.isUnlocked, true);
  assert.strictEqual(unlocked.ttlRemaining, 15);

  const active = await getSessionState();
  assert.strictEqual(active.isUnlocked, true);
  assert.ok(active.ttlRemaining > 0 && active.ttlRemaining <= 15);

  // 模拟超时后读取应自动清空并锁定
  mockStorage['mantra_active_session'].expiresAt = Date.now() - 1000;
  const expired = await getSessionState();
  assert.strictEqual(expired.isUnlocked, false);
  assert.strictEqual(expired.mantra, null);
  assert.strictEqual(expired.ttlRemaining, 0);
});
