const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const test = require('node:test');
const vm = require('node:vm');

/**
 * 掉线重登失败后必须自己再排下一次，不能一次失败就永久停住等人工。
 *
 * 背景（2026-12-05 生产实况）：08:48 服务端把账号踢下线
 * （KickoutNotify reasonCode=1「已在其他终端登录」），bot 排了 60 秒后自动重登，
 * 08:49:53 那次取 Code 遇到瞬时网络失败（`fetch failed`）。旧实现在这里只把
 * 状态写成「已掉线」就结束：定时器条目已删、没有任何地方再排下一次 ⇒ 账号从
 * 08:49 到 09:41（52 分钟）零尝试，凭据明明还有效（有效到 10:37），期间地里
 * 17 块地陆续到期。同一分钟手动 renew 立刻成功、start 即登录成功。
 *
 * 判据：
 * 1) 瞬时失败（fetch failed）⇒ 退避后**再排下一次**，状态保持「掉线重登中」；
 * 2) 重试间隔翻倍并封顶 10 分钟；
 * 3) 授权被服务端吊销（needsRescan）⇒ 不再自动重试，写清楚要重新扫码；
 * 4) 重登成功 ⇒ 不再排下一次；
 * 5) 一小时 5 次的次数闸门仍然生效：用满后停手并提示；
 * 6) 没有可免扫码恢复的凭证 ⇒ 一次都不试，直接交给用户扫码。
 */

function harness(options = {}) {
    const logs = [];
    const accountLogs = [];
    const restarts = [];
    const timers = [];
    const states = new Map();
    const accounts = (options.accounts || [
        { id: '1', name: 'breaker', platform: 'wx', loginBuffer: 'buffer-value' },
    ]).map((account) => ({ ...account }));

    let renewResult = options.renewResult || { ok: false, error: 'fetch failed' };
    let renewCalls = 0;

    function fakeSetTimeout(fn, ms) {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return { unref() {}, __entry: entry };
    }
    function fakeClearTimeout(handle) {
        if (handle && handle.__entry) handle.__entry.cleared = true;
    }

    const overrides = {
        '../models/store': {
            getAccounts: () => ({ accounts: accounts.map((account) => ({ ...account })) }),
            getSystemConfig: () => ({ autoCodeRefresh: options.autoCodeRefresh || { offlineEnabled: true, offlineDelaySeconds: 60 } }),
        },
        '../config/config': {
            normalizeAutoCodeRefresh: (input) => {
                const src = (input && typeof input === 'object') ? input : {};
                const delay = Number(src.offlineDelaySeconds);
                return {
                    offlineEnabled: src.offlineEnabled !== undefined && src.offlineEnabled !== null ? src.offlineEnabled === true : true,
                    offlineDelaySeconds: Number.isFinite(delay) ? Math.max(1, Math.min(86400, Math.round(delay))) : 60,
                };
            },
            DEFAULT_AUTO_CODE_REFRESH: { offlineEnabled: true, offlineDelaySeconds: 60 },
        },
        './wx-credential': {
            ensureFreshGameCode: async () => { renewCalls += 1; return renewResult; },
            hasWxCredential: () => options.hasWxCredential !== undefined ? options.hasWxCredential : true,
            refreshAccountCredential: async () => renewResult,
            renewOAuthToken: async () => renewResult,
        },
        './qq-credential': {
            tryRefreshQqGameCode: async () => ({ ok: false, error: 'not configured' }),
            isQqCodeRefreshConfigured: () => false,
        },
        './code-watch': { inspectAccountCodeHealth: () => ({}) },
        './wx-login/recovery-policy': {
            classifyProtocolError: () => ({}),
            computeRefreshBackoff: () => 0,
            REFRESH_BACKOFF_MS: 0,
        },
        './account-runtime-state': {
            setAccountRuntimeState: (id, state, extra) => states.set(String(id), { state, ...(extra || {}) }),
            getAccountRuntimeState: (id) => states.get(String(id)) || null,
        },
    };

    function load() {
        const filename = require.resolve('../dist/services/wx-keepalive');
        const localRequire = createRequire(filename);
        const module = { exports: {} };
        vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
            module,
            exports: module.exports,
            process: { env: {} },
            console,
            Buffer,
            setTimeout: fakeSetTimeout,
            clearTimeout: fakeClearTimeout,
            setInterval: () => ({ unref() {} }),
            clearInterval: () => {},
            require: (name) => (Object.hasOwn(overrides, name) ? overrides[name] : localRequire(name)),
        }, { filename });
        return module.exports;
    }

    const api = load();
    api.startWxKeepAlive({
        log: (tag, msg, extra) => logs.push({ tag, msg, extra: extra || {} }),
        addAccountLog: (action, msg, accountId) => accountLogs.push({ action, msg, accountId }),
        isAccountRunning: () => false,
        restartWorker: (account) => restarts.push(account),
    });

    const pending = () => timers.filter((t) => !t.cleared);
    const scheduledDelays = () => timers.map((t) => t.ms);
    async function runNextTimer() {
        const entry = pending()[pending().length - 1];
        assert.ok(entry, '应当还有一个待执行的重登定时器');
        entry.cleared = true;
        entry.fn();
        // 让模块内部的 promise 链（refreshAndMaybeRestart → .then）跑完。
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
    }

    return {
        api, logs, accountLogs, restarts, states, timers, pending, scheduledDelays,
        renewCalls: () => renewCalls,
        setRenewResult: (value) => { renewResult = value; },
        state: (id = '1') => (states.get(String(id)) || {}).state,
        runNextTimer,
    };
}

test('瞬时失败 ⇒ 退避后继续排下一次重登（不再一次失败就永久停住）', async () => {
    const h = harness();
    h.api.notifyAccountOffline('1', 'kickout');

    assert.equal(h.pending().length, 1, '掉线后应当排第一次重登');
    assert.equal(h.pending()[0].ms, 60_000, '第一次按配置时长（60 秒）');
    assert.equal(h.state(), 'relogin_waiting', '等待期状态是「掉线重登中」，不是「已掉线」');

    await h.runNextTimer();

    assert.equal(h.renewCalls(), 1, '应当真的尝试过一次重登');
    assert.equal(h.pending().length, 1, '失败后必须再排下一次重登');
    assert.equal(h.pending()[0].ms, 120_000, '第二次间隔翻倍（120 秒）');
    assert.equal(h.state(), 'relogin_waiting', '失败后状态仍是「掉线重登中」，不能写成「已掉线」');
});

test('连续失败 ⇒ 间隔继续翻倍并封顶 10 分钟', async () => {
    const h = harness();
    h.api.notifyAccountOffline('1', 'kickout');
    for (let i = 0; i < 4; i += 1) await h.runNextTimer();

    assert.deepEqual(
        h.scheduledDelays(),
        [60_000, 120_000, 240_000, 480_000, 600_000],
        '间隔按 60s→120s→240s→480s→封顶 600s 递增',
    );
});

test('授权被服务端吊销 ⇒ 停止自动重试并提示重新扫码', async () => {
    const h = harness({ renewResult: { ok: false, error: 'code expired', needsRescan: true } });
    h.api.notifyAccountOffline('1', 'kickout');
    await h.runNextTimer();

    assert.equal(h.pending().length, 0, '授权被吊销后不应再自动重试');
    assert.equal(h.state(), 'offline', '状态回落成「已掉线」');
    assert.ok(
        h.logs.some((entry) => /吊销/.test(entry.msg)),
        '日志要写明是授权被吊销、需要重新扫码',
    );
});

test('重登成功 ⇒ 不再排下一次', async () => {
    const h = harness({ renewResult: { ok: true } });
    h.api.notifyAccountOffline('1', 'kickout');
    await h.runNextTimer();

    assert.equal(h.pending().length, 0, '成功后不应再排重登');
    assert.equal(h.restarts.length, 1, '成功后应重启连接');
});

test('一小时次数闸门仍然生效：用满后停手并给出提示', async () => {
    const h = harness();
    h.api.notifyAccountOffline('1', 'kickout');
    for (let i = 0; i < 5; i += 1) await h.runNextTimer();

    assert.equal(h.pending().length, 0, '用满 5 次后不应再排重登');
    assert.equal(h.state(), 'offline', '用满后状态是「已掉线」');
    assert.ok(
        h.logs.some((entry) => /一小时内已自动重登/.test(entry.msg)),
        '要用满次数的日志提示用户',
    );
});

test('没有可免扫码恢复的凭证 ⇒ 一次都不试', async () => {
    const h = harness({
        accounts: [{ id: '1', name: 'breaker', platform: 'wx' }],
        hasWxCredential: false,
    });
    h.api.notifyAccountOffline('1', 'kickout');

    assert.equal(h.pending().length, 0, '没有凭证时不该排重登');
    assert.equal(h.renewCalls(), 0, '没有凭证时不该去打上游');
    assert.equal(h.state(), 'offline', '状态是「已掉线」');
    assert.ok(
        h.logs.some((entry) => /需重新扫码或填写新 Code/.test(entry.msg)),
        '要写明需要重新扫码',
    );
});

test('退避函数：翻倍并封顶 10 分钟', () => {
    const h = harness();
    const delay = h.api.reconnectRetryDelay;
    assert.equal(delay(60_000, 1), 60_000);
    assert.equal(delay(60_000, 2), 120_000);
    assert.equal(delay(60_000, 3), 240_000);
    assert.equal(delay(60_000, 4), 480_000);
    assert.equal(delay(60_000, 5), 600_000, '封顶 10 分钟');
    assert.equal(delay(60_000, 9), 600_000, '封顶 10 分钟');
});
