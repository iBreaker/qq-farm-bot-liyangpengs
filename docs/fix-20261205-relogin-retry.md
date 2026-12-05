# 2026-12-05 掉线重登失败后不再自愈（修单次 setTimeout 不重排）

## 生产实况

2026-12-05 08:48:46 CST，服务端把农场账号踢下线：

```
[system] 被踢下线! gatepb.KickoutNotify
[runtime] 账号 breaker 被踢下线，已自动停止账号  reasonCode=1
[system] 原因: 已在其他终端登录 (1)
[runtime] 账号 breaker 掉线（kickout:已在其他终端登录），60 秒后自动换 Code 重登（本次窗口第 2 次）
[runtime] 账号 breaker 进程退出 (code=0, signal=none)
```

08:49:53 那次自动重登失败：

```
[error] 账号 breaker 续期失败：fetch failed  reason=offline
```

**此后 52 分钟零尝试**：08:49→09:41 的容器日志只有两行 —— 上面那条失败，和 09:41:47
人工触发的 `账号 breaker 微信授权已续期 reason=manual`。期间：

- 账号运行时进程已退出，容器健康但账号没再起来；
- 微信凭据其实还有效（08:37:45 刷新，有效期到 10:37:45，`wxCredentialNeedsRescan=false`）；
- 人工 `POST /api/accounts/1/renew` 立刻返回 `renewed:true`，`POST /api/accounts/1/start`
  约 12 秒后登录成功（`online:true`，level 106 / ranch 44）；
- 恢复后 `/api/lands` 回读 `growing 24 / dead 0 / harvestable 0` ⇒ **零作物损失**（离线窗口内
  没有一块地到期，首批到期在 10:34）。

## 根因

`core/src/services/wx-keepalive.ts` 的 `notifyAccountOffline()` 把「排一次重登」写成单次
`setTimeout`：

```ts
void refreshAndMaybeRestart(key, 'offline')
    .then((ok: boolean) => {
        if (!ok) setAccountRuntimeState(key, 'offline');   // ← 只改状态，不再排下一次
    })
```

失败分支只把状态写成「已掉线」：定时器条目已在回调开头 `offlineTimers.delete(key)` 删掉，
没有任何地方再排下一次重登。keepalive 的 tick 只给**在线**账号提前滚授权令牌，不接管已停账号。
⇒ **一次瞬时网络失败（`fetch failed`）就让账号永久停住等人工**，而凭据明明还有效。

一次「Code 永久失效」的场景（用户换密码、NapCat 掉线、token 被别人用掉）不该被自动重试
打满，所以原来的一小时 5 次次数闸门是对的；缺的是**失败后的退避重排**，以及**区分瞬时失败
与授权被吊销**。

## 改动

1. 抽出 `scheduleReconnectAttempt(key, reason, baseDelayMs, attempt)`：统一排一次重登，
   并在失败时递归排下一次。
2. `reconnectRetryDelay(base, attempt)`：间隔按 `base → 2×base → 4×base` 递增，封顶 10 分钟；
   总次数仍受 `reserveReconnectSlot` 的一小时 5 次闸门约束，不会变成死循环。
3. 记录最近一次失败原因（`reconnectFailures`）：`needsRescan=true`（授权被服务端吊销）时
   **不再自动重试**，写清楚「需要重新扫码」；其余失败按退避继续自愈。
4. 等待期状态保持 `relogin_waiting`（面板显示「掉线重登，剩余 N 秒」），只有真正停手时才写
   `offline`。

## 判据（core/tests/wx-keepalive-reconnect-retry.test.js）

1. 瞬时失败 ⇒ 退避后**再排下一次**，状态仍是「掉线重登中」；
2. 重试间隔翻倍并封顶 10 分钟；
3. 授权被服务端吊销 ⇒ 停止自动重试并提示重新扫码；
4. 重登成功 ⇒ 不再排下一次；
5. 一小时 5 次的次数闸门仍然生效；
6. 没有可免扫码恢复的凭证 ⇒ 一次都不试。

变异检验：把 `wx-keepalive.ts` 退回旧版重跑本测试，判据 1、2、5、7 会红（判据 3、4、6 是
「不能被改坏」的护栏，两版都绿）。全量 `node --test tests/*.test.js`：521 个用例，
516 通过；5 个失败（charity-red-flower、friend-steal-is-all、player-scene-login ×3）
在本次改动前的基线上同样失败，与本修复无关。
