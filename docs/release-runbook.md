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

1. 从 1Password `AI` 取微信登录中间凭据：`op://AI/e6lbpk5xcmdfar4rfs5k4r7mim` 的
   `login_buffer` 与 `app_id`（**只经 stdin 传给进程，不进命令行参数、不回显、不入日志/仓库**）。
2. 在 linux02 容器里调既有模块签发新 Code：
   `require('/app/core/dist/services/wx-login/native-protocol.js').getNativeWxLoginCode(loginBuffer, appId)`
   ⇒ 返回 32 位 Code。**签发可能很慢**（每次目标连接超时 30 s、最多试 6 个目标），
   给足超时；失败就换台机器用同一份 `core/dist` 编译产物再试，**不要连续重登**。
3. 用管理 API 更新账号 1 的 `code`，再 `POST /api/accounts/1/start`。
4. 回读：`/api/status` 的 `connected=true`、`/api/lands` 的地块状态、日志里的
   `登录成功: Breaker (Lv…)`。
5. 新 Code 用完即删（临时文件 0600），不进任何日志、记录或仓库。

## 回退

```sh
# ops 侧：compose 的 image 改回旧标签 → ops apply → 激活旧镜像
python3 deploy/deploy.py apply --image <旧TAG>
python3 deploy/deploy.py check --image <旧TAG>
```

**旧镜像要留在 linux02 上**（发布时不要清理）。注意：**回退同样要再补一次账号启动**
（规则 1），回退不会把账号救回来。
