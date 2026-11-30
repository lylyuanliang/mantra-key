import test from 'node:test';
import assert from 'node:assert';
import {
  checkExtensionUpdate,
  compareVersions,
  getCachedExtensionUpdate,
  getExtensionUpdateTaskState,
  hasNewUpdateBadge,
  isUpdateCacheStale,
  performExtensionAutoUpdate,
  pingNativeUpdateHost,
  runExtensionUpdateTaskInBackground,
  saveCachedExtensionUpdate,
  UPDATE_CACHE_STORAGE_KEY,
  UPDATE_TASK_STORAGE_KEY,
  type ExtensionUpdateInfo,
} from '../src/utils/update.ts';

const storageState: Record<string, any> = {};
let currentBadgeText = '';

// 模拟 chrome API
(globalThis as any).chrome = {
  runtime: {
    id: 'test-ext-id',
    getManifest: () => ({ version: '0.1.3', version_name: '0.1.3.202611261647' }),
    reload: () => {},
    sendMessage: (msg: any, cb: (res: any) => void) => {
      if (msg.action === 'PING_NATIVE_HOST') {
        cb({ ok: true });
        return;
      }
      if (msg.action === 'EXECUTE_EXTENSION_AUTO_UPDATE') {
        if (msg.payload?.downloadUrl?.includes('fail')) {
          cb({ status: 'error', message: 'Native host not reachable' });
        } else {
          cb({ status: 'ok', message: '原生静默更新完成', isNative: true });
        }
      }
    }
  },
  tabs: {
    create: (opts: any) => {
      (globalThis as any).__lastTabCreated = opts.url;
    }
  },
  storage: {
    local: {
      get: async (key: string) => ({ [key]: storageState[key] }),
      set: async (items: Record<string, any>) => {
        Object.assign(storageState, items);
      },
      remove: async (key: string | string[]) => {
        const arr = Array.isArray(key) ? key : [key];
        arr.forEach((k) => delete storageState[k]);
      },
    },
  },
  action: {
    getBadgeText: async () => currentBadgeText,
    setBadgeText: async ({ text }: { text: string }) => {
      currentBadgeText = text;
    },
    setBadgeBackgroundColor: async () => {},
  },
};

test('compareVersions 应该准确对比语义化版本号', () => {
  assert.strictEqual(compareVersions('0.1.0', '0.1.1'), 1);
  assert.strictEqual(compareVersions('v0.1.0', 'v0.2.0'), 1);
  assert.strictEqual(compareVersions('0.1.0', '0.1.0'), 0);
  assert.strictEqual(compareVersions('0.2.0', '0.1.0'), -1);
  assert.strictEqual(compareVersions('1.0.0', '0.9.9'), -1);
  // 4位时间戳版本测试
  assert.strictEqual(compareVersions('0.1.1.202611231846', '0.1.1.202611231900'), 1);
  assert.strictEqual(compareVersions('0.1.1.202611231900', '0.1.1.202611231846'), -1);
  assert.strictEqual(compareVersions('0.1.1.202611231846', '0.1.1.202611231846'), 0);
});

test('performExtensionAutoUpdate 成功时应调用原生更新并触发热重载', async () => {
  const info: ExtensionUpdateInfo = {
    hasUpdate: true,
    currentVersion: '0.1.0',
    latestVersion: '0.1.1',
    versionTag: 'v0.1.1',
    changelog: '更新日志',
    downloadUrl: 'https://example.com/test.zip',
    acceleratedDownloadUrl: 'https://ghproxy.net/https://example.com/test.zip'
  };

  const logs: Array<{ text: string; percent?: number }> = [];
  const result = await performExtensionAutoUpdate(info, (t, percent) => {
    logs.push({ text: t, percent });
  });

  assert.strictEqual(result.success, true);
  assert.strictEqual(result.isNative, true);
  assert.ok(logs.some((l) => l.text.includes('本地文件覆写完成') && l.percent === 100));
});

test('performExtensionAutoUpdate 原生不可用时应平滑降级至浏览器下载', async () => {
  const info: ExtensionUpdateInfo = {
    hasUpdate: true,
    currentVersion: '0.1.0',
    latestVersion: '0.1.1',
    versionTag: 'v0.1.1',
    changelog: '更新日志',
    downloadUrl: 'https://example.com/fail.zip',
    acceleratedDownloadUrl: 'https://ghproxy.net/https://example.com/fail.zip'
  };

  const logs: string[] = [];
  const result = await performExtensionAutoUpdate(info, (t) => logs.push(t));

  assert.strictEqual(result.success, false);
  assert.strictEqual(result.isNative, false);
  assert.ok(result.message.includes('浏览器下载更新包'));
  assert.strictEqual((globalThis as any).__lastTabCreated, info.acceleratedDownloadUrl);
});

test('getCachedExtensionUpdate 应命中同版本有效缓存并在版本变更后失效', async () => {
  delete storageState[UPDATE_CACHE_STORAGE_KEY];

  const cachedInfo: ExtensionUpdateInfo = {
    hasUpdate: true,
    currentVersion: '0.1.3.202611261647',
    latestVersion: '0.1.4.202611261800',
    versionTag: 'v0.1.4.202611261800',
    changelog: '性能优化',
    downloadUrl: 'https://example.com/v0.1.4.zip',
    acceleratedDownloadUrl: 'https://ghproxy.net/https://example.com/v0.1.4.zip',
  };
  await saveCachedExtensionUpdate(cachedInfo);

  const hit = await getCachedExtensionUpdate();
  assert.ok(hit);
  assert.strictEqual(hit?.info.hasUpdate, true);
  assert.strictEqual(hit?.info.latestVersion, '0.1.4.202611261800');
  assert.strictEqual(isUpdateCacheStale(hit), false);

  // 模拟缓存记录属于旧版本（扩展升级后应自动失效）
  storageState[UPDATE_CACHE_STORAGE_KEY].info.currentVersion = '0.1.2.202611251600';
  const expired = await getCachedExtensionUpdate();
  assert.strictEqual(expired, null);
  assert.strictEqual(isUpdateCacheStale(expired), true);
});

test('checkExtensionUpdate 应并发竞速采纳最快节点、写入缓存并同步角标', async () => {
  const originalFetch = globalThis.fetch;
  delete storageState[UPDATE_CACHE_STORAGE_KEY];
  currentBadgeText = '';

  let abortedCount = 0;
  (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
    // 模拟前两个镜像挂起或失败，仅 cdn.jsdelivr.net 快速返回更新版本
    if (url.includes('ghproxy.net')) {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          abortedCount++;
          reject(new Error('Aborted'));
        });
      });
    }
    if (url.includes('gh-proxy.com')) {
      return { ok: false, status: 502, json: async () => ({}) };
    }
    if (url.includes('raw.githubusercontent.com')) {
      throw new Error('Network error');
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        version: '0.1.5.202611261900',
        versionTag: 'v0.1.5.202611261900',
        changelog: '并发竞速更新',
      }),
    };
  };

  try {
    const startedAt = Date.now();
    const info = await checkExtensionUpdate();
    const elapsedMs = Date.now() - startedAt;

    assert.ok(info);
    assert.strictEqual(info?.hasUpdate, true);
    assert.strictEqual(info?.latestVersion, '0.1.5.202611261900');
    assert.strictEqual(elapsedMs < 1000, true);
    assert.strictEqual(abortedCount, 1);
    assert.strictEqual(await hasNewUpdateBadge(), true);

    const cached = await getCachedExtensionUpdate();
    assert.strictEqual(cached?.info.latestVersion, '0.1.5.202611261900');

    // 当远端与本地同版本时，应自动清理 NEW 角标
    (globalThis as any).fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        version: '0.1.3.202611261647',
        versionTag: 'v0.1.3.202611261647',
      }),
    });
    const latestInfo = await checkExtensionUpdate();
    assert.strictEqual(latestInfo?.hasUpdate, false);
    assert.strictEqual(await hasNewUpdateBadge(), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runExtensionUpdateTaskInBackground 在弹窗关闭后仍能完成热重载且防重复并发', async () => {
  delete storageState[UPDATE_TASK_STORAGE_KEY];
  const origReload = chrome.runtime.reload;
  let reloadCalls = 0;
  let nativeCalls = 0;
  chrome.runtime.reload = () => {
    reloadCalls++;
  };

  try {
    const p1 = runExtensionUpdateTaskInBackground(
      { latestVersion: '0.1.8.202611301500', downloadUrl: 'https://example.com/ok.zip' },
      async () => {
        nativeCalls++;
        await new Promise((r) => setTimeout(r, 40));
        return { status: 'ok', message: '后台更新成功' };
      },
      { reloadDelayMs: 20, progressIntervalMs: 15 }
    );
    const p2 = runExtensionUpdateTaskInBackground(
      { latestVersion: '0.1.8.202611301500', downloadUrl: 'https://example.com/ok.zip' },
      async () => {
        nativeCalls++;
        return { status: 'ok' };
      },
      { reloadDelayMs: 20, progressIntervalMs: 15 }
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.strictEqual(nativeCalls, 1);
    assert.strictEqual(r1.success, true);
    assert.strictEqual(r2.success, true);
    assert.strictEqual(storageState[UPDATE_TASK_STORAGE_KEY]?.status, 'reloading');
    assert.strictEqual(storageState[UPDATE_TASK_STORAGE_KEY]?.percent, 100);

    await new Promise((r) => setTimeout(r, 35));
    assert.strictEqual(reloadCalls, 1);
  } finally {
    chrome.runtime.reload = origReload;
  }
});

test('runExtensionUpdateTaskInBackground 原生不可用时默认进入 needs_native 引导态，显式降级时拉起下载页', async () => {
  delete storageState[UPDATE_TASK_STORAGE_KEY];
  (globalThis as any).__lastTabCreated = '';

  const guideRes = await runExtensionUpdateTaskInBackground(
    { latestVersion: '0.1.8.202611301500', downloadUrl: 'https://ghproxy.net/https://example.com/pkg.zip' },
    async () => null,
    { reloadDelayMs: 10, progressIntervalMs: 10 }
  );

  assert.strictEqual(guideRes.success, false);
  assert.strictEqual(guideRes.isNative, false);
  assert.strictEqual(guideRes.needsNativeSetup, true);
  assert.strictEqual((globalThis as any).__lastTabCreated, '');
  assert.strictEqual(storageState[UPDATE_TASK_STORAGE_KEY]?.status, 'needs_native');

  const fallbackRes = await runExtensionUpdateTaskInBackground(
    {
      latestVersion: '0.1.8.202611301500',
      downloadUrl: 'https://ghproxy.net/https://example.com/pkg.zip',
      allowFallbackDownload: true,
    },
    async () => null,
    { reloadDelayMs: 10, progressIntervalMs: 10 }
  );
  assert.strictEqual(fallbackRes.success, false);
  assert.strictEqual((globalThis as any).__lastTabCreated, 'https://ghproxy.net/https://example.com/pkg.zip');
  assert.strictEqual(storageState[UPDATE_TASK_STORAGE_KEY]?.status, 'fallback');

  assert.strictEqual(await pingNativeUpdateHost(), true);
});

test('getExtensionUpdateTaskState 应在目标版本已升级或超时时自动清理状态', async () => {
  storageState[UPDATE_TASK_STORAGE_KEY] = {
    status: 'updating',
    targetVersion: '0.1.3.202611261647', // 等于当前 mock 版本
    stageText: '更新中',
    percent: 50,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  assert.strictEqual(await getExtensionUpdateTaskState(), null);
  assert.strictEqual(storageState[UPDATE_TASK_STORAGE_KEY], undefined);

  storageState[UPDATE_TASK_STORAGE_KEY] = {
    status: 'updating',
    targetVersion: '0.1.9.202611301500',
    stageText: '更新中',
    percent: 66,
    startedAt: Date.now() - 120_000,
    updatedAt: Date.now() - 120_000,
  };
  assert.strictEqual(await getExtensionUpdateTaskState(), null);
});
