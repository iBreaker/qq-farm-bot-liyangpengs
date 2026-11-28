# 发布手册（linux02 `qq-farm-bot`）

## 适用范围

linux02 上 `qq-farm-bot` 容器的发布：从源码到镜像、制品、ops 配置、激活、验收、回退。
单次发布只改一件事；一次发布只含一个主题。

## 硬规则

1. **容器一重建，账号就会停；而且旧 Code 不能复用。**
   `core/client.ts` 以 `autoStartAccounts: false` 启动 ⇒ 容器起来后账号处于停止状态。
   微信平台的 Code 是一次性的：上一次会话结束时它就已被消费，重启后拿它去连会被服务端拒
   （日志：`连接被拒绝，可能需要更新 Code` + `不再使用旧 Code 重连 (ws_error, code=400, phase=connecting)`）。
   ⇒ **每次发布都必须补一次「新 Code + 启动账号 1」**，不能只看容器健康就收工。
   补 Code 的路径与「谁做」见下面「账号恢复」一节：**当前唯一可用路径是用户扫码**
   （扫码任务 TTL 110 秒）⇒ 要发布就**先约好用户在旁边**，别发布完了才想起来要扫码。

2. **发布检查单的最后一条是「账号 1 在线」。**
   容器 `healthy` 只说明管理 API 在，**不代表农场会话在线**。验收要读
   `/api/status` 的 `connection.connected=true` 与 `level`，再看 bot 日志里的
   `登录成功: Breaker (Lv…)`。**账号不在线，这次发布就不算完成。**

3. **账号 2 不动。** 账号 2 是用户主动停掉的；任何自动启动逻辑都不能把它拉起来。

4. **管理 API 的会话 token 是内存态。** 应用重启即失效（`ctx.tokens` 是进程内 Set）。
   发布后所有用 `x-admin-token` 的工具都会 401 ⇒ 必须重新 `POST /api/login` 拿新 token，
   再按 1Password 条目里写明的 Rotation 更新条目（`op://AI/uy6lwd7pgnzj67kuneesupytee/password`）。
   **会话 token 与账号 Code 是两回事，别混。**

5. **移 ops `release` 标记之前**先看这个区间带了谁：
   `git log --oneline <上一个标记>..<目标提交>` 逐条看；**别的线/别人的提交一律先问**，
   不要顺带带出去；移完立刻复核**远端标记值**与**线上载荷字节**。

6. **发布前先确认「这次发布会不会重建 `qq-farm-bot` 容器」。**
   **容器重建 ＝ 账号掉线 ＝ 要重新签发 Code**（规则 1）。凡是会重建容器的发布，
   **要么提前把补 Code 的步骤排进本次发布，要么明确写清「这次发布后账号会掉线、由谁补」**。
   只改 compose 的 `image:` 一行、由 `deploy/deploy.py apply` 激活 ⇒ 容器会重建；
   只改容器内的配置 ⇒ 也要确认是否触发重建。

7. **凡是会重建容器的发布，必须在同一次发布里把账号补完。**
   顺序固定：**补新 Code（或刷新 `login_buffer`）→ 更新账号 1 → 启动 → 回读在线**。
   **不许拆成两次**（一次发布掉线、再单独发一次只为补 Code ⇒ 又掉一次线）。
   ⇒ 想让「刷新 `login_buffer`」（在 `/code` 响应里加 `loginBuffer`）落地，
   就把它排进**下一次会重建容器的发布**里，和补 Code 同一次做完；
   **不要为了刷新它单独发一次**（那会再掉一次线）。

## 下一次 farm 发布的范围（2026-11-29 Sextant 定，合并做，不许拆）

这一次发布里**一起**做完下面四件事（分两次做就会掉两次线）：

1. **在 `/code` 响应里加 `loginBuffer`** —— 让 login_buffer 能被刷新、能存回 1Password
   （现在 `/code` 只回 `{openid, app_id, code, nickname}`，库里那份永远是旧的）。
2. **失败分支关 socket** —— `getNativeWxLoginCode` 抛错时没 `close()`，单独跑它进程不退出。
3. **补新 Code（或用刷新出来的 login_buffer 签发）→ 更新账号 1 → 启动 → 回读在线**
   （= 硬规则 7 的顺序）。
4. **把离线期漏掉的例行项补做**（每日任务 / 分享 / 免费礼包 / 会员 / 月卡 / 邮箱奖励 / 化肥购买检查）——
   能补的补，**补不了的写「已过期不可补」**。

**不为刷新 login_buffer 单独发一次**：那会再掉一次线，而这一波作物已经错过边界。

## 步骤

### 0. 边界与准备

- 确认改动范围只有镜像引用（ops 侧通常只改 `items/system/linux02-qq-farm-bot/compose.yaml` 的 `image:` 一行）。
- `python3 -m ops_config status`（无 freeze）、`check --host linux02 -v` 记既有漂移
  （**与本次无关的漂移只报告，不顺手改**）。

### 1. 构建

在 linux01 用专用 BuildKit（2 CPU / 4 GiB）构建 amd64 镜像：

```sh
docker buildx build --builder qqfarm-20261117 --platform linux/amd64 \
  -t qq-farm-bot:<YYYYMMDD>-<short-sha>-<suffix>-amd64 --load -f core/Dockerfile .
```

镜像标签带上**日期 + 短 sha + 后缀 + 架构**，后缀说明这次改了什么。

### 2. 制品与 NAS

```sh
mkdir -p ~/workspace/artifacts/qq-farm-bot/<YYYYMMDD>
docker save qq-farm-bot:<TAG> | gzip -1 > <dir>/qq-farm-bot-<TAG>.tar.gz
# 写 NAS（写前 ls 确认目录与同名文件、默认不覆盖；写后回读比对 sha256）
cp <tar.gz> /mnt/nas/project-artifacts/qq-farm-bot/<YYYYMMDD>/
cd /mnt/nas/project-artifacts/qq-farm-bot/<YYYYMMDD> && sha256sum *.tar.gz > SHA256SUMS && sha256sum -c SHA256SUMS
```

### 3. ops 发布（只改 compose 的 image 一行）

在 `ops-config-file` 改 `items/system/linux02-qq-farm-bot/compose.yaml` 的 `image:`，
`lint` 0 错误、`docs --check` 一致，提交；然后

```sh
python3 -m ops_config apply --repo ../ops-config-file --host linux02 \
  --item system/linux02-qq-farm-bot --allow-report-host --allow-dirty --max-changes 1 --yes
```

`--item` 限定范围（别把别的 item 一起下发）；`--max-changes` 兜底；
linux02 是 report 主机，需要 `--allow-report-host`。

### 4. 激活

把镜像加载到 linux02（linux02 不挂 NAS，走直传）：

```sh
gzip -dc <tar.gz> | ssh hub linux02 'sudo -n docker load'
```

再由本仓库的 deploy 脚本激活（**它只激活既有 Compose 服务，不改配置/凭据/账号启动状态**）：

```sh
python3 deploy/deploy.py check --image <TAG>
python3 deploy/deploy.py apply --image <TAG>
python3 deploy/deploy.py check --image <TAG>   # rc=0
```

### 5. 验收

- 容器：`docker inspect` 的 image / id / state=running / health=healthy；
- **账号 1 在线**：`/api/status` 的 `connection.connected=true` 与 `level`；
  bot 日志里的 `登录成功: Breaker (Lv…)`；
- **没有**发任何游戏内购买/消费请求；
- 账号 2 仍处于停止状态。

### 6. 移 ops `release` 标记

apply 已完成再移标记（**顺序不许反**），移完复核远端值。

### 7. 记录

太一 `20-领域/家庭基础设施/变更记录.md` 记一条（精确到分钟：ops 提交、发布运行号、
镜像 id、验收原文、回退命令、连带后果）。

## 账号恢复（补新 Code）

前提：容器已健康，但账号 1 没连上（见硬规则 1）。
**本节不会自己联系用户**——叫醒用户的时机由协调方决定。

### 路径 A：扫码重登（当前唯一可用路径）

**时限**：扫码任务 TTL 只有 **110 秒**（`core/src/controllers/admin/wx-login-routes.ts` 的
`TASK_TTL_MS = 110_000`）⇒ 建任务到用户扫完必须在这 110 秒内；超时任务作废，要重建。

| 步 | 做什么 | 谁做 | 接口 |
|---|---|---|---|
| ① | 建扫码任务，拿 `task_id` 与二维码 | 我们（也可由用户自己在管理页点「微信扫码登录」，由页面建任务） | `POST /api/wx-login/tasks`（body 可带 `app_id=wx5306c5978fdb76e4`） |
| ② | 打开二维码给用户扫 | **只有用户** | 二维码在管理页 `https://farm.svc.lan.breaker.host/`（该入口先过 Pocket ID SSO）；也可取 `GET /api/wx-login/tasks/<task_id>/qr`（JPEG） |
| ③ | 检测扫描状态并确认 | 我们 | 轮询 `GET /api/wx-login/tasks/<task_id>/status`（`waiting` → `scanned` → `authorized`）→ `POST /api/wx-login/tasks/<task_id>/confirm` |
| ④ | 取一次性 Code | 我们 | `POST /api/wx-login/tasks/<task_id>/code` → `{openid, app_id, code, nickname}` |
| ⑤ | 写进账号 1 并启动 | 我们 | `POST /api/accounts` body `{"id":"1","name":"breaker","code":"<新Code>"}`（`name` 必填；带 `id` 才不会走「按备注重登」分支）→ `POST /api/accounts/1/start` |
| ⑥ | 回读四项（见下） | 我们 | — |

- 管理 API 要 `x-admin-token`；token 是内存态，应用重启后 401 ⇒ 先 `POST /api/login`
  重新登录，并按 1Password 条目 `uy6lwd7pgnzj67kuneesupytee/password` 的 Rotation 更新条目。
  **token 不进命令行参数**：用 `curl -K -` 从 stdin 读配置头。
- 步⑤若账号本来就在运行，`POST /api/accounts` 会自动重启它，不必再单独 start。
- 管理页（`web/src/components/AccountModal.vue`）自带 ①③④⑤ 的完整实现，用户也可以全程自己在页面上做完
  （走「添加账号 → 微信扫码登录」；扫码任务由页面创建，**同样受 110 秒 TTL 约束**）；
  那样我们只做 ⑥。**但步⑥不能省。**
- 账号 2 不动：任何一步都不要用账号 2 的 id。

**整条链已做成一条命令**（Linux01 `~/.local/lib/qq-farm-operations/recover_account.py`，
源在 qq-farm 仓 `operations/recover_account.py`）：

```sh
python3 ~/.local/lib/qq-farm-operations/recover_account.py run --mode A
# A = 二维码开到 M4 屏幕；B = 写进 NAS 共享 transfers/；C = LAN 内临时 http（打印链接）
```

它按 ①→⑥ 走完整条链（投递二维码 → 轮询扫码 → confirm → 取 Code → 只更新账号 1 → start → 回读四项）；
Code 只经 0600 临时文件、用完即删；账号 2 不碰；无任何购买路径。
**先让用户把接收通道准备好，再跑这一条**（110 秒窗口）。

### 步⑥ 回读四项，缺一不可

1. `/api/status`：`connection.connected=true` 与 `level`；
2. `/api/lands`：地块状态；
3. bot 日志里的 `登录成功: Breaker (Lv…)`（原文照抄）；
4. **离线期间到期的地块是不是真被服务端清掉了**——恢复后读 `/api/lands`，看那些地块是不是空的。
   **没有证据就写「未取证」，不要写「补回来了」。**

另按既有纪律：恢复后第一件事是**重读 `/api/bag` 与 `/api/lands`**（离线前的背包/地块记忆不能沿用），
并复核离线期间漏掉的例行项（每日任务 / 分享 / 商城免费礼包 / 会员 / 月卡 / 邮箱奖励 / 化肥购买检查）——
**漏了就补做：能补的补，补不了的写「已过期不可补」**（不要默认它已经过去了就跳过）。

### 凭据处置

新 Code 是一次性的：只经 stdin 或 0600 临时文件传给进程，不进命令行参数、不回显、
不入日志/记录/仓库；用完即删。

### 路径 B：用库里旧的 `login_buffer` 离线签发 Code —— **已实证失效，别再试**

1. 从 1Password `AI` 取 `op://AI/e6lbpk5xcmdfar4rfs5k4r7mim` 的 `login_buffer` 与 `app_id`
   （只经 stdin 传给进程）。
2. 在 linux02 容器里调既有模块签发新 Code：
   `require('/app/core/dist/services/wx-login/native-protocol.js').getNativeWxLoginCode(loginBuffer, appId)`。
3. 用管理 API 更新账号 1 的 `code`，再 `POST /api/accounts/1/start`（同路径 A 步⑤⑥）。

**2026-11-29 02:50 CST 实测失败**：linux02 容器内与 linux01 本地（同一份 `core/dist` 编译产物）
两条路都是 `ManualAuth rejected: code=0 message=`（每个 ip:port 目标都如此）⇒
库里的 `login_buffer` 已不能通过鉴权。**不要在这条路上连续重试**，要走路径 A。

### 已知限制（2026-11-29）

1. **管理 API 不返回 `login_buffer`**：`/code` 只回 `{openid, app_id, code, nickname}`；
   `login_buffer` 只存在于服务进程内存（`session.loginBuffer`，`destroy()` 时清空）。
   ⇒ 扫码恢复之后，1Password 条目里的 `login_buffer` **仍是旧的**；要刷新它必须改源码
   （在 `/code` 响应里加 `loginBuffer`），而改源码 = 一次发布 = 一次容器重建 = 又一次掉线
   ⇒ 要刷新它，就得**排进下一次会重建容器的发布、和补 Code 同一次做完**（硬规则 7），
   **不要为了刷新它单独发一次**。
   - **依赖链（别以为能自动补 Code 了）**：
     **P2-b（自动补 Code 的 helper）的前置是「① 已发布」**——在 `/code` 返回 `loginBuffer` 之前，
     库里那份永远是旧的，**自动补 Code 做不出来** ⇒ 这段时间里「发布必须带补 Code」**只能靠人**
     （用户扫码）。顺序只能是：**① 先发布（加 `loginBuffer` + 修 socket + 补 Code 同一次做完）
     → 才谈 P2-b 自动补 Code → 那时「发布带补 Code」才可能变成自动**。
2. 扫码任务 110 秒 TTL ⇒ 恢复窗口很短，别在半夜建好任务再等用户。

## 回退

```sh
# ops 侧：compose 的 image 改回旧标签 → ops apply → 激活旧镜像
python3 deploy/deploy.py apply --image <旧TAG>
python3 deploy/deploy.py check --image <旧TAG>
```

**旧镜像要留在 linux02 上**（发布时不要清理）。注意：**回退同样要再补一次账号启动**
（规则 1），回退不会把账号救回来。
