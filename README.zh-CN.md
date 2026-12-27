# <img src="client/public/favicon.svg" width="28" height="28" alt="Microverse" align="top"> Microverse

> 轻松部署和管理你的微型应用

**语言：** [English](README.md) | [中文](README.zh-CN.md)

一个基于 Web 的平台，用于部署和管理微型应用。通过单一的 Web 界面，你可以创建、上传并部署多个具有不同运行时环境（npm、http-server、nginx）的小型 Web 应用 —— 让那些零散的静态站点和微型 Node 服务有一个统一的归宿，而不是散落在十几个被遗忘的端口上。

## 功能特性

- 📁 **应用管理**：在专用目录中创建和组织应用
- 📤 **拖拽上传**：上传单个文件或 ZIP 压缩包（上传时自动解压）
- 🚀 **多种部署方式**：
  - `http-server` —— 适用于静态网站（需要 `index.html`）
  - `npm` —— 适用于 Node.js 应用（需要带 `start` 脚本的 `package.json`；启动时自动执行 `npm install` + 可选的 `npm run build`；平台会分配端口并注入 `PORT` 与你设置的环境变量）
  - `nginx` —— 适用于由 nginx 提供服务的静态网站（需已安装 nginx；若不在 `PATH` 中请设置 `NGINX_BIN`）
- 🔗 **集中式仪表板**：在一处查看并访问每个已部署的应用
- ⚙️ **端口管理**：在可配置的范围内自动分配端口（默认 3000–9000）
- 📊 **状态同步**：`Live`（运行中）/ `Idle`（已停止）状态，与 PM2 实际进程状态保持一致
- 🔒 **管理员登录**：仪表板和 API 由单一管理员会话保护（在 `.env` 中设置 `ADMIN_USERNAME`/`ADMIN_PASSWORD`；密码在首次启动时会被 bcrypt 哈希处理）
- 💾 **备份与恢复**：可将任意应用导出为 zip（文件 + 清单 + 环境变量），并在同一实例或另一实例上恢复。备份中包含环境变量（可能含有敏感信息），请妥善存储与分享
- 📜 **实时日志**：在专属日志页面流式查看每个应用的 PM2 stdout/stderr —— 打开时显示最近的日志历史，随后实时追加新行
- 📈 **资源监控**：每个应用的 CPU / 内存 / 运行时长 —— 在仪表板行内显示，并在专属监控页面提供 sparkline 历史曲线（每 10 秒采样一次）
- 🌐 **双语界面**：中英文一键切换，按浏览器持久化保存
- 🎨 **编辑式界面**：暖纸色背景、衬线/等宽字体、单一强调色 —— 刻意设计的非模板化外观（参见 [设计规范](docs/superpowers/specs/2026-06-28-editorial-ui-redesign-design.md)）

仪表板支持按应用名搜索和仅看异常。列表首次加载失败时可重试，刷新失败时会保留上一次成功的数据及时间。仪表板、监控页和部署日志抽屉在标签页隐藏时暂停轮询。应用行保留最近部署日志入口，备份、环境变量、Git 和删除操作收进「更多操作」。

### 部署与恢复

- 「健康检查」可为 Git 应用单独开启失败自动回退，默认关闭。运行中的应用更新后若重启或就绪检查失败，平台会尝试恢复上次确认的本地版本一次，重新检查并暂停自动更新。发布仍标为失败，错误详情同时显示恢复结果。仅用于代码可回退的应用，不能撤销数据库迁移，恢复期间可能短暂不可用。
- 已配置 HTTP 路径的在线应用会在采样时接受持续检查，单次超时 2 秒。检查异常只影响显示和异常筛选。聊天室 kuoluosaigai 请填 `/readyz`，状态码只填 `204`，避免首页回退造成误判。列表可以按 CPU 或内存降序排列，「更多操作 → 部署记录」显示最近 30 次启动或 Git 同步的结果。
- 可将 `APP_RUNTIME_ROOT` 设为应用代码目录外的独立绝对路径。下次启动 npm 应用时平台创建 `<根目录>/<应用 ID>-<应用名>` 并将路径注入 `MICROVERSE_DATA_DIR`。应用需主动使用这个变量或配置绝对文件路径。旧数据需停写后自行迁移，删除应用时保留外部数据。
- 设置独立的绝对路径 `BACKUP_DIR` 可启用定时备份。平台启动时和每 15 分钟检查一次，默认每个应用 24 小时备份一次，保留最近 7 份，分别由 `BACKUP_INTERVAL_HOURS` 和 `BACKUP_KEEP` 控制。新备份写入完成且容量合规后才轮换。自动备份排除托管变量值、环境文件和生成的 PM2 配置，其他文件仍可能有敏感内容。限制目录权限，另行备份外部运行数据和密钥。写入中的应用文件没有事务一致性保证。

- 仪表板使用共享的 PM2 采样结果。运行中的应用连续两次未出现在在线进程列表时，显示“进程未找到”。采样失败或超过三个采样周期未更新时，显示“状态未知”。过期指标保留在历史中，列表只显示最后采样时间。主动停止与部署中的应用单独处理。
- 「更多操作 → 健康检查」可设置本机 HTTP 路径（如 `/health`）和允许的响应码（如 `200,204`）。使用无需认证的只读路径。不跟随重定向。启动、重启或更新运行中的静态站点时生效。仅在超时内收到指定状态码时通过。清空路径恢复默认检查。
- 「更多操作 → Git → 回退到…」可恢复上一次成功的本地 Git 版本。新版本未通过重启检查时，优先恢复最后确认的版本。回退会覆盖工作目录，重新构建 npm 应用并重启原本运行的进程。成功后自动更新会暂停，确认修复后再手动开启。仅回退代码，不恢复数据库、外部数据或密钥。回退依赖本地 Git 对象，首次成功部署前没有回退目标。
- 导出和恢复按文件流式处理。ZIP 保留应用文件、环境变量选项和健康检查配置。Git 地址、分支、需重填的变量名及域名映射会在恢复后列出，需核对并重新配置。Webhook 密钥、符号链接、外部数据库和应用目录外的文件需单独处理。恢复前确保应用名未被占用且目标目录为空。普通文件仍使用 `MAX_FILE_SIZE`。恢复 ZIP 必须小于 `MAX_RESTORE_SIZE`，默认取 512 MiB 和单文件限额中的较大值。解压后含清单不得超过 `MAX_RESTORE_EXTRACTED_SIZE`，默认取 2 GiB 和单文件限额 20 倍中的较大值。清单上限 4 MiB。下载前可点「检查恢复容量」查看当前文件所需的最低字节数。反向代理也需允许相应大小的请求。


- 平台会确认 PM2 已在线，并等待应用在 `127.0.0.1` 的分配端口接受 TCP 连接。`APP_READY_TIMEOUT_MS` 默认 15000，范围 0 到 120000 毫秒。包含不监听端口的后台任务时，可设为 0，仅检查 PM2。TCP 就绪不能保证业务响应或公网域名可达。nginx 更新失败时，最近部署会单独标出代理告警。
- 未开启自动回退时，运行中的 npm 应用在 Git 更新后若重启失败，新提交会标为待启动。对干净的同一提交再次同步，只重试重启与检查。若进程已停止，请使用启动操作。多进程并发分配端口时由 SQLite 仲裁。升级遇到旧端口冲突会告警，先核对监听进程再处理，平台不会自行更改已有端口。
- 备份默认包含环境变量。取消勾选后可排除托管变量、`.env` 系列文件及生成的 PM2 配置。其他文件仍可能含密钥。外部数据目录需要单独备份。平台升级前建议在隔离目录演练数据库快照和应用备份的恢复。
- 应用可在自身的 `package.json` 中声明 `"microverse": { "buildExclude": ["server/data"] }`。路径相对应用根目录，精确匹配文件或整个目录，不支持通配符。仅排除不参与构建的运行数据，此项不影响备份或 Git 的清理规则。

本地验证推荐 Node 24。运行 `npm ci` 后，首次执行 `npx playwright install chromium` 或指定 `CHROMIUM_PATH`，再用 `npm run verify` 运行代码检查、构建、单元及集成测试和浏览器回归。浏览器测试使用模拟 API。

## 截图

**仪表板** —— 应用以带编号的编辑式行列呈现（图中处于 `Idle`（已停止）状态；运行中的应用会显示红色的 `Live`（运行中）状态标识和一个可点击的端口标签，点击即可打开已部署的应用）：

![Dashboard](docs/assets/dashboard.png)

**创建应用** —— 下划线输入框、细线选择控件、墨色提交按钮：

![Create App](docs/assets/create-app.png)

**上传文件** —— 纸张感拖拽区，显示当前的单文件大小上限（`100MB per file`，通过 `GET /api/config` 获取，由 `MAX_FILE_SIZE` 控制）：

![Upload Files](docs/assets/upload-files.png)

## 📚 文档

**初次接触 Microverse？** 从这里开始：
- 📖 [安装与使用指南](README.zh-CN.md) - 你正在阅读的就是
- 🚀 [快速开始指南](#快速开始) - 5 分钟内启动并运行

**面向开发者：**
- 🏗️ [架构与开发指南](CLAUDE.md) - 了解代码库架构
- 📋 [开发进度](PROGRESS.md) - 当前状态与路线图
- 🔄 [日常工作流指南](WORKFLOW.md) - 如何开始/结束你的工作日
- 📚 [文档索引](DOCS.md) - 完整的文档总览
- 🎨 [UI 设计规范](docs/superpowers/specs/2026-06-28-editorial-ui-redesign-design.md) - 编辑式重设计

## 快速开始

### 前置条件

- Node.js >= 18.0.0
- npm >= 9.0.0
- 已全局安装 [PM2](https://pm2.keymetrics.io/)（`npm install -g pm2`）。静态部署使用项目依赖中的 `http-server`。

### 安装

1. 克隆仓库：
```bash
git clone <repository-url>
cd microverse
```

2. 安装依赖：
```bash
npm run install:all
```

3. 创建环境配置：
```bash
cp .env.example .env
```

4. 启动开发服务器：
```bash
# Start both frontend and backend in development mode
npm run dev

# Or start them separately:
npm run dev:server  # Backend on http://localhost:5000
npm run dev:client  # Frontend on http://localhost:5173
```

5. 打开浏览器访问 `http://localhost:5173`

### 生产部署

在生产环境中，后端会从单一端口同时提供 API 服务和已构建的前端 UI，
因此你只需反向代理这一个端口到你的域名即可。

1. 构建前端：
```bash
npm run build:client
```

2. 在 `.env` 中至少设置以下生产环境变量：
```env
NODE_ENV=production
PORT=5000                            # the port your reverse proxy targets
SESSION_SECRET=<long random string>  # 生产环境必填 —— 为空时启动会直接失败
ADMIN_USERNAME=admin
ADMIN_PASSWORD=<initial password>    # bcrypt-hashed on first boot, then ignored
```

3. 运行后端 —— 当 `NODE_ENV=production` 时，它还会同时提供 `client/dist` 的访问：
```bash
# directly
npm run start:server

# or under PM2 (cluster mode, zero-downtime reloads)
cd server
npm run pm2:start
```

4. 在 `:<PORT>` 前放置反向代理（nginx/caddy/…）以服务你的域名
   （用于 TLS 终结；如果你把已部署的应用暴露在子域名下，请将每个应用子域名映射到其分配的端口）。该代理属于你自己的基础设施；Microverse 并不管理它。

> 若要让已部署应用的 **Open**（打开）链接使用你的域名而非 `localhost`，
> 请设置 `APP_PUBLIC_URL_TEMPLATE`（参见 [配置](#配置)）。

#### 环境说明（真实部署踩坑记录）

整理自一次 openEuler 24.09 / Node 22 / npm 12 的实际部署：

- **npm ≥ 12 的脚本策略**：严格的 `allow-scripts` 配置（你或组织的 `.npmrc`）
  会拦截安装脚本 —— `sqlite3`（原生绑定）和前端的 `esbuild` 都需要执行安装
  脚本。请显式放行，否则安装会以 `EALLOWSCRIPTS` 失败。
- **lockfile 镜像源**：`package-lock.json` 中所有 `resolved` 均指向
  `registry.npmjs.org`。新版 npm 会把指向其他镜像（如混入的 npmmirror）的
  `resolved` 视为不受信任的 "remote" 拉取并可能直接拒绝（`EALLOWREMOTE`）。
  需要使用镜像时请通过 `npm config set registry` 配置，而不是用镜像重新
  生成/修改 lockfile。
- **Node 22 上的 sqlite3**：`sqlite3@5.1.7` 依靠 N-API 预编译二进制可用，但
  `prebuild-install` 需要从 GitHub 下载 —— 网络受限/缓慢时可能超时。可重试、
  为下载配置代理/镜像，或允许源码编译（需要构建工具链）。
- **使用版本管理器时**，请在运行平台的 Node 版本下用 `pm2 -v` 和
  `npm root -g` 核对 PM2 及其安装位置。静态部署使用本地依赖。

### 反向代理（在 80 端口通过子域名访问）

应用默认监听高端口。若要通过 `http://<app>.yourdomain.com/` 在 80 端口访问它们，
请启用平台托管的反向代理：

1. 安装 nginx，并确保它的 `nginx.conf` 包含下方配置目录（Debian/Ubuntu 默认
   include `/etc/nginx/conf.d/*.conf`）。
2. 在 `.env` 中设置 `PROXY_ENABLED=true` 以及 `APP_PUBLIC_URL_TEMPLATE=http://{name}.yourdomain.com`
   （或设置 `PROXY_BASE_DOMAIN=yourdomain.com`）。
3. 为每个应用子域名添加 DNS 记录（或一条 `*.yourdomain.com` 通配记录）指向本服务器。
4. 以足够权限运行平台，使其能够写入 `PROXY_CONF_FILE` 并执行
   `nginx -s reload`（通常：PM2 进程以 root 运行，或处于 `nginx` 组中并对配置目录
   + pid 文件具有写权限）。

启动 / 停止 / 删除应用时，平台会自动重新生成并 reload 配置。你也可以在某个运行中的
应用所在行勾选**根域名默认应用**开关，让 `http://yourdomain.com/` 由它提供服务。SSL
结构已预留——当你提供证书路径（`PROXY_SSL_*`）时即生效；平台自身**不签发**证书，请
自行获取（例如 `certbot`）并在配置中指向它。

#### 自定义域名（任意域名 → 端口 / 应用）

除了自动生成的 `<app>.<base-domain>` 子域名，你还可以把任意外部域名映射到内部端口
（本机任意 web 服务）或某个 Microverse 应用。可在 `/routes` 页面（**域名映射**，仅当
`PROXY_ENABLED=true` 时出现在 Dashboard 导航中）管理，也可通过 API：

- `GET /api/proxy-routes` —— 列出自定义域名映射
- `POST /api/proxy-routes` —— 新建映射（`{ host, target_type: 'port'|'app', target_port?, target_app_id? }`）
- `PUT /api/proxy-routes/:id` —— 更新映射
- `DELETE /api/proxy-routes/:id` —— 删除映射

映射与自动子域名块写入同一个 `PROXY_CONF_FILE`，且渲染在自动块**之前**（显式配置优先）。
v1 仅 HTTP（`listen 80`），**不依赖** `PROXY_BASE_DOMAIN`——请把自定义域名的 DNS 解析到
本机，并确保系统 nginx 监听 80 且 include 该 conf 文件。指向应用的映射只有在该应用运行时
才路由；停用后不再路由（UI 显示「未运行」）。

### 更新现有部署

`data/*.sqlite`（应用、环境变量、管理员账户）和 `apps/`（已部署的应用文件）都被 gitignore 忽略，且数据库 schema 在启动时会自愈（`CREATE TABLE IF NOT EXISTS`），因此更新会保留未跟踪的数据（`data/`、`apps/`），且**增量** schema 变更无需迁移；破坏性 schema 变更（重写或删除列）仍需手动迁移。

```bash
git pull origin main

# only if dependencies changed in this update:
npm run install:all

# only if the frontend changed in this update:
npm run build:client

# reload the backend (PM2 cluster mode = zero downtime):
pm2 reload microverse-server
# (or restart however you run it)
```

正在运行的已部署应用（即由 PM2 托管的 http-server/nginx/npm 进程）
在平台更新期间会继续运行。

> **如果你之前为了提供前端服务而手动修改过 `server/src/app.js`**
> （例如通过某个自动化部署工具），现在仓库已官方支持此功能。
> 请在 pull 之前丢弃你的本地补丁，以免产生冲突：
> `git checkout -- server/src/app.js` 然后 `git pull`。

#### 从界面更新

从 git checkout 部署的平台可以直接在仪表板中自更新。在 `.env` 中设置
`SELF_UPDATE_ENABLED=true` 并重载。要求：

- 平台运行自 git checkout（而非复制/压缩包部署）
- 工作区干净（没有未提交改动）且不是 shallow clone
- 平台由 PM2 托管，且 `PM2_INSTANCE_NAME` 与实际在线进程名一致
- Linux/macOS（Windows 不支持自更新）
- 跟踪的分支/远端可通过 `SELF_UPDATE_REF`（默认 `main`）和
  `SELF_UPDATE_REMOTE`（默认 `origin`）配置

启用后，版本徽标会显示当前运行的 commit，并在远端与当前 commit 不同时提供
**更新**入口。更新 helper 会：

1. 将配置的数据库（默认 `data/microverse.sqlite`）快照到 `data/backups/`（自动升级必需，手动升级尽力备份）
2. 执行仅快进的 pull，然后 `npm install`（包含 dev 依赖）
3. 将前端构建到暂存目录，成功后才换到 `client/dist`
4. 重载 PM2 进程并执行健康检查
5. 若 pull、`npm install`、构建、重载或健康检查失败，则回滚代码并恢复 `client/dist`

已部署的应用全程继续运行。`apps/` 下的已部署应用文件不受影响（helper 只在
`data/` 下写更新状态与备份），但 helper 只支持**增量** schema 变更 —— 重写或删除列的
发布仍需手动迁移。主数据库在回滚时**不会自动恢复**，
因此新版本已应用的 schema 变更会保留；如需恢复，请手动还原
`data/backups/<ts>.sqlite`。

若 helper 在更新中途被杀掉（例如主机重启），下次版本检查会检测到未完成的更新，
并提供修复更新，重新执行 install/build/reload/health。也可以手动修复：
`npm run install:all && npm run build:client && pm2 reload microverse-server`。

本功能的首次部署仍需手动完成：`git pull`、`npm run install:all`、
`npm run build:client`、`pm2 reload microverse-server`，然后设置
`SELF_UPDATE_ENABLED=true` 并再次重载。此后即可从界面发起更新。

#### 无人值守更新

自动升级要求先生成可用的 SQLite 快照。数据库缺失或快照写入失败时，在改动工作区之前停止并暂停，检查存储后手动重试。快照包含敏感设置，保存在本机，需另做异机备份。连续推送导致已验证的目标提交发生变化时，系统跳过本次升级，下一轮重新验证新的分支头。重载和回滚后使用 `/api/ready` 确认响应进程的运行版本及数据库就绪状态。

打开应用的「更多操作 → 备份」可查看定时备份周期、最近一次结果和上次成功的时间及大小。平台在压缩前后检查部署状态和发布记录，遇到部署重叠时丢弃临时文件，保留旧备份并推迟到下轮。执行记录不能证明归档仍在磁盘上。此检查不涵盖应用自身的文件写入，数据库等可变数据仍需单独做一致性备份。

**首次安装这一版请用上面的手动命令。** 旧版网页更新器在 PM2 重载时可能随旧进程一起退出。新版通过短暂的启动进程把更新器移出 PM2 的进程树，仍可使用默认的进程树清理设置。Linux 上已退出但尚未被回收的更新进程不会继续占锁。

默认关闭平台自动升级和应用定时拉取。以下示例适用于 Microverse 和 kuoluosaigai 两个 GitHub 仓库。修改根目录 `.env` 后重载平台，先在测试环境核对时区、工作流名称及数据备份。

```dotenv
SELF_UPDATE_ENABLED=true
SELF_UPDATE_AUTO=true
SELF_UPDATE_REQUIRE_CI=true
GIT_POLL_ENABLED=true
GIT_REQUIRE_CI=true
UPDATE_WORKFLOW=verify.yml
UPDATE_INTERVAL_MINUTES=15
UPDATE_WINDOW=02:00-05:00
```

- 平台自动升级需要前两个开关同时开启。平台从完整、干净的 Git 工作区运行，当前分支须与 `SELF_UPDATE_REF` 相同。PM2 集群由实例 0 调度。默认全天可更新。示例把自动操作限制在服务器当地时间 02:00（含）至 05:00（不含），支持跨午夜。间隔范围 1–1440 分钟。窗口限制任务开始时间，已经开始的操作会继续完成。
- `GIT_POLL_ENABLED` 定时检查开启了「自动更新」的应用，补偿漏发的 Webhook。关闭轮询后，已经排队的推送仍会按间隔复查。应用的开关关闭时，只记录推送。首次绑定前先核对应用目录和数据备份。
- `SELF_UPDATE_REQUIRE_CI` 默认为真。`GIT_REQUIRE_CI` 未设置时跟随轮询开关，已有仅用 Webhook 的应用可显式设置为真。系统核对 GitHub 指定工作流中对应仓库、分支、完整提交号的最新 push 运行。等待中、失败、查不到或限流时均不会放行，稍后复查。手动拉取及管理员手动升级可独立执行。应用启用 CI 时，在启动中自动拉取代码也需通过检查。
- 两类更新共享 `UPDATE_WORKFLOW` 文件名。非 GitHub 仓库或没有相应工作流时，先配置工作流或评估风险后再关闭对应检查。私有仓库或受限额影响时可配 `UPDATE_GITHUB_TOKEN`，仅授予目标仓库 Actions 读取权限。Git 拉取仍依赖主机的 Git 身份凭据。
- 平台更新中断、失败或已回滚时暂停自动升级。在版本面板查看原因，手动更新或修复成功后恢复。应用自动部署失败会关闭该应用的自动更新，排障后在「更多操作 → Git」重新开启。可选 `UPDATE_NOTIFY_URL` 接收 HTTPS JSON POST，字段包括 `event`、`app`、`sha`、`status` 和 `step`。默认只在本机记录。投递失败会退避重试，回退不依赖通知送达。
- 同一 Git 面板显示最近一次 Webhook 请求和通过签名校验的匹配事件。在 GitHub 的 Settings → Webhooks 中填写面板提供的公开 HTTPS 地址和密钥，使用 `application/json` 和 push 事件。重新投递一次 push 后点击「刷新诊断」。无记录时先查 GitHub 的 Recent Deliveries、代理转发和限流。收到 202 表示请求已处理或排队，最终结果看部署记录。

完整的预检、锁/状态模型与失败模式参见
[自更新设计规范](docs/superpowers/specs/2026-11-04-self-update-design.md)。

### Git 应用蓝绿部署

默认关闭。适用于能同时运行两个进程的受信任应用。仅切换托管应用的 Git 发布，平台本身的升级仍使用 PM2 重载。

1. 先备份。在 Git 工作目录外保存可变数据，同时确认数据库迁移、定时任务和写操作支持两个版本重叠。单写者程序请继续用原发布方式。聊天室的内存会话不会跨进程同步。
2. 停止应用，进入「更多操作 → 健康检查」，填写实际就绪路径及成功码，例如 `/readyz` 和 `204`。勾选「蓝绿部署」并保存，再启动应用。只接受 2xx。关闭蓝绿或解绑 Git 前也需停机。为每个应用预留一个对外端口和两个内部端口，以及两份工作目录和构建所需的内存。
3. 手动拉取、自动更新和回退都先在另一个目录启动候选进程。PM2 和就绪检查通过后，固定入口把新连接交给候选版本。此时保留旧进程和已确认的提交号。观察期默认 `BLUE_GREEN_OBSERVE_MS=30000`（1000–300000 毫秒），通过入口的新连接和候选端口持续复查，到期且最近两次检查通过才确认提交。
4. 默认连续失败 `BLUE_GREEN_FAILURES=3` 次（2–10）即中止。旧版连续两次健康则切回，否则保留现有路由等待人工检查。两种情况都会暂停自动更新并记录失败。观察期中断时，平台重启后也会检查旧版再决定是否切回。
5. 确认后再给已有连接 `BLUE_GREEN_DRAIN_MS=15000` 毫秒（0–300000）排空。网关会尽量向能识别且处于完整帧边界的 WebSocket 发送 1012。客户端应处理断线、重连与会话恢复。切流不会回滚数据库。升级前已在运行的蓝绿应用，需在维护时段逐个停止、启动一次，加载新版网关及连接统计。
6. 发布面板显示接流版本、另一个版本、观察和排空倒计时、连接数与网关统计。部署记录显示耗时、PM2 采样峰值和相同提交对应的定时 ZIP 文件名。短任务可能没有样本，采样不含独立构建进程的总开销。

观察期会分别标明已确认版本和正在接流的候选版本。确认后若平台在排空时重启，恢复流程会比对应用目录、提交号与发布阶段，复查工作端口和固定入口。旧进程删除失败会单列为待清理，首次失败触发通知，15 秒后开始重试，间隔逐次翻倍，最长 15 分钟。重试前核对活动目录、发布代次和进程 PID。若 PID 已变，请核对 PM2 和端口，再在维护窗口停止并重新启动应用。日志页可选当前工作进程、网关、蓝色或绿色进程。「当前」取连接时的版本，切流后可重新连接。

**停机期间的更新**　手动或自动拉取会先校验应用入口，npm 项目还会执行必要的安装和构建。面板用「已下载，待启动验证」标记这一版（`staged_commit`）。最近已确认的版本仍用于回退，即使连续下载多次也会保留。启动成功后才确认。未确认时，定时 ZIP 延后，手动 ZIP 和完整迁移会提示先启动验证或回退。升级前已被标为成功的旧记录无法自动推断当时是否真正启动过。

**连续中断与重复推送**　启动时和后台每 15 秒检查尚未完成的蓝绿恢复。恢复进程退出后，其他进程可以继续同一任务。若旧版和新版都不健康，仍需人工检查。即使关闭了应用 CI 检查，自动拉取也会查询实际分支头，固定到该提交并跳过重复投递。网络不可用时等待下一轮检查。手动拉取仍可重试。

每次 Git 发布有独立编号。蓝绿面板和最近 30 条历史记录可以按编号对应，勾选两条记录可以对比耗时、内存和磁盘增幅，展开可看阶段耗时、整机 CPU 和内存采样峰值以及检查时的剩余空间。接流版本和最近定时备份的提交号分别显示。回退完成后平台中断，重启会沿用已写入的结果和通知编号，继续清理残留进程。

自动部署失败后会暂停更新。隔离、历史和告警使用实际尝试的提交号。即便推送事件延迟，后台也不会直接把事件里的旧提交当成失败版本。重新开启后，后台会跳过上次失败的提交，可发布新提交。如要重试原提交，在 Git 面板确认手动拉取。拉取会重新读取分支最新版本。容量不足或旧进程清理受阻时，先处理资源问题，不会因此隔离代码。

发布前按当前目录大小、最近 5 次成功发布的磁盘用量增幅和近期应用内存采样估算开销。默认只提示，最多检查 12,000 个目录项，部分估算以 ≥ 标注并提示。可分别设置 `BLUE_GREEN_RESERVE_DISK_MB` 和 `BLUE_GREEN_RESERVE_MEMORY_MB` 指定希望保留的 MiB 数，0 表示关闭该项拦截。设置磁盘预留后扫描上限提高到 120,000 项，仍无法确认余量则停止发布。检出、安装、构建和启动后再次检查，余量不足时保留当前服务。磁盘变化按同一文件系统的剩余空间计算，会受其他进程影响。采样可能漏掉短时峰值，预留设置不能代替系统资源配额。

网关按启动实例和切换代次缓存路由 2 秒。仅在 SQLite 短暂繁忙且代次未变时，可沿用不足 10 秒的路由。停止和切换会让缓存失效。Git、npm 构建、PM2 运行分别继承有限的宿主变量。请在应用环境设置中明确配置需要的运行变量，构建配置使用项目自身文件。

npm 应用必须遵循 `PORT` 和 `HOST=127.0.0.1`，用防火墙限制内部端口。网关是 TCP 转发器，应用看到的直连地址是本机。需要访问者地址时请在受信任的边缘代理上处理。不要直接改动两份检出目录，当前目录以应用记录为准。

### 待处理事项与快照

仪表盘的「待处理事项」汇总检查失败、更新暂停、进程缺失、备份异常与磁盘问题。点对应操作可进入 Git、部署记录、健康检查、备份或平台更新面板。启用定时备份后，超过一个备份周期再加 30 分钟仍未成功即提示。登录后可用 `GET /api/system/issues` 读取同一结果。

- 定时 ZIP 会在压缩前后核对活动目录、发布代次和提交号。正在部署、版本待确认或压缩期间发生切换时延后备份，保留上份有效归档。Git 项目的 `microverse-manifest.json` 含 `revision`。手动备份遇到正在发布或待确认版本时返回 HTTP 409。
- 平台数据库默认每 24 小时独立生成快照（`SNAPSHOT_INTERVAL_HOURS=24`，1–720），升级前也会生成。每月按 UTC 在临时空目录用最新快照演练元数据恢复，配置镜像时读取镜像。面板显示最近本地成功、镜像成功和恢复验证时间。默认核对管理员记录、应用和代理映射。将 `SNAPSHOT_RECOVERY_BUNDLE` 指向另行导出的可信完整迁移包绝对目录，可追加应用文件和运行数据恢复校验。请定期更新该包，并预留完整副本空间。自动演练不登录或启动应用。
- `SNAPSHOT_KEEP=7` 限制 `data/backups/` 内平台快照数量。可将 `SNAPSHOT_MIRROR_DIR` 设为已挂载的私有绝对路径。设置 `SNAPSHOT_MIRROR_ID=backup01` 时，在挂载目录创建普通文件 `.microverse-volume` 并写入相同标识。可再设 `SNAPSHOT_REQUIRE_SEPARATE_VOLUME=true` 拒绝与本地快照相同的设备。镜像失败时保留旧快照，阻止无人值守升级，并重试复制。异机保留和加密由运维负责。
- 每 15 分钟核对最新镜像的挂载位置、文件类型与大小。每 6 小时以及恢复演练前核对创建时记录的 SHA-256 摘要并执行 SQLite `quick_check`。同大小的旧文件也会被识别。先验证本地快照再修复镜像，若本地也不匹配则保留告警。面板区分演练时间与所用快照的生成时间。升级后首次调度会为缺少摘要的旧状态创建一份新快照。

- 配置通知后，平台在数据库旁的独立 SQLite 队列记录投递状态。失败后按 15 秒、1 分钟、5 分钟、15 分钟退避，最多尝试 5 次。接收端可按 `Idempotency-Key` 去重。面板显示最近 10 次事件，变更目标会使原目标待重试事件失效。
- 每 5 分钟检查相关卷，默认低于 `DISK_WARN_MB=1024` MiB 报警。配置 `UPDATE_NOTIFY_URL` 后，状态变化时发送 `disk_low`、`disk_unavailable` 或 `disk_recovered`，附带卷标签、剩余空间和告警线。重启后和重试投递前都会复查。空间已恢复时撤销未送达的告警，只为已送达的告警发送恢复通知。低空间提醒不会自动删除应用数据。

### 核验备份与演练

- 在「待处理事项」中点击「立即演练恢复」，在临时目录验证平台元数据以及可选的完整迁移包。该操作不会改写运行库或启动应用。请为恢复副本预留磁盘空间。
- 即使未设置镜像，也会每 15 分钟检查最新本地快照，每 6 小时及演练前核对 SHA-256 和 SQLite 完整性。发现异常会尝试从运行库重新生成，面板显示补备时间和次数。若本地和镜像均异常，先检查告警并从独立副本恢复。
- 新快照在 `data/snapshot-references/<快照文件名>.json` 分别保存校验记录，随本地保留策略轮换。请将每份记录和对应快照分别保存在可信位置。可把这份 JSON 用作下方 `restore-db` 的最后一个参数。旧快照缺少独立记录时，无法追溯证明其版本。
- 每份定时 ZIP 在平台数据库中单独保存摘要、大小和版本。后台每 15 分钟检查最新一份，文件变化后及至少每 6 小时核对摘要。异常时优先补备，部署占用、空间不足时保留告警。保留的校验记录可在删除应用后核对原归档。升级前缺少记录的 ZIP 会在下一次可备份时生成新副本。
- 导入界面先上传 ZIP 到临时目录检查，显示版本和来源，再确认上传并核对同一摘要。已知归档不匹配会拒绝恢复。外部备份缺少可信记录时请手工确认。日常 ZIP 和快照仍需单独加密和异机保护。

### 空实例恢复

停止发布和业务写入，在同版本的可信主机上操作。迁移包含密码哈希、环境变量、Webhook 密钥、活动工作目录和托管的运行数据。直接导出的目录未加密，使用私有目录，可用下方命令加密后再传输和保存。校验清单可发现文件变化，仍需从受信任的来源获取。另行保管平台 `.env`、证书、外部数据库、应用归档和其他外置数据。符号链接和特殊文件会阻止导出，应用依赖目录和生成的 PM2 配置会跳过。

```bash
# 源主机
npm run recovery -- export /private/mv-bundle
# 复制到目标主机后
npm run recovery -- verify /private/mv-bundle
npm run recovery -- restore /private/mv-bundle /private/mv-restored
# 仅有平台快照时，另选空位置恢复元数据
npm run recovery -- restore-db /private/snapshot.sqlite /private/mv-metadata
```

完整迁移包会核对每个 Git 应用已确认的提交号和工作目录的 HEAD。若发布尚未完成、存在待确认版本或提交号不符，先完成发布或回退，再重新导出。老版本迁移包也会做此检查。完整恢复会保留失败版本的隔离记录。目标主机需安装 Git。请另外核对本地未提交改动与外部数据。

只恢复元数据时，建议将对应快照生成时的 `data/snapshot-status.json` 单独保存在可信位置。运行 `npm run recovery -- restore-db /private/snapshot.sqlite /private/mv-metadata /private/snapshot-status.json` 可在写入前核对摘要，并在恢复后核对清单。该状态文件只对应最近一次快照。缺少独立记录时仍可使用上方兼容命令，平台会警告无法验证快照是否为预期版本。

导出和恢复均要求目标目录尚不存在。恢复后检查 `paths.env`，将其中的路径合入新实例配置。应用处于停止状态，端口重新分配，应用自动拉取和平台自动升级默认关闭。仅恢复元数据时需单独找回应用文件和运行数据。核对管理员登录、应用目录、外部路径、代理映射和凭据，逐一启动验证，通过后再切换域名及启用自动化。保留旧实例直至验收完成。

#### 加密完整迁移包

先创建私有密钥目录和备份目录，均放在导出目录外。`keygen` 只需运行一次。将密钥与备份分开保管，另存一份离线密钥。密钥丢失后无法恢复。轮换时生成新密钥，重新封装并验证，旧备份到期前保留旧密钥。

```bash
npm run recovery -- keygen /private/keys/recovery.mvkey
npm run recovery -- seal /private/mv-bundle /backups/mv.mvbackup /private/keys/recovery.mvkey
npm run recovery -- verify-sealed /backups/mv.mvbackup /private/keys/recovery.mvkey
npm run recovery -- restore-sealed /backups/mv.mvbackup /private/mv-restored /private/keys/recovery.mvkey
```

`seal` 使用 AES-256-GCM，不覆盖已有文件，目标文件系统需支持硬链接。导出目录会保留明文，验证成功后自行妥善清理。校验和恢复会在私有临时目录中解密，认证通过才解压。请预留临时空间。要纳入每月恢复演练，将 `SNAPSHOT_RECOVERY_BUNDLE` 设为加密文件的绝对路径，`SNAPSHOT_RECOVERY_KEY_FILE` 设为独立的密钥文件路径（Unix 权限 600）。运行平台的账户需要读取权限。此功能仅用于完整迁移包，日常快照及应用 ZIP 需单独保护。

### 跨项目发布演练

`npm run rehearse:releases -- ../kuoluosaigai` 使用临时 Git 副本、独立 SQLite 和真实 PM2。需具备 Git、Chromium（`npx playwright install chromium`）及安装应用依赖的网络条件。仅对可信的本地仓库运行。演练覆盖双浏览器跨版本聊天、1012 关闭和重连、候选 503、入口连续探测、本地回退、排队 ZIP 的内容及提交号、切流后故障回退、静态站恢复计时和暂停通知。GitHub Actions 的 **Release rehearsal** 支持手动运行，计划每周一北京时间 04:17 执行，与主分支快速验证分开。

演练还会模拟观察期中断后恢复进程再次退出、停机期间连续两次拉取及本地回退、排空时中断、回退后中断、推送事件晚到和旧进程删除失败。可用 `npm run bench:gateway -- 60 12` 在本机临时数据库与两个测试服务间反复切流，参数为秒数（5–3600）和并发客户端数（1–64）。统计新连接请求数、失败数与延迟分位数。结果仅反映该机器上的回环流量。

## 用法

### 创建应用

1. 点击顶部导航栏中的 **+ New app**（新建应用）
2. 输入唯一的应用名称（仅允许字母、数字、横线和下划线）
3. 选择部署类型：
   - **静态网站 (http-server)**：适用于 HTML/CSS/JS 静态网站
   - **Node.js 应用 (npm)**：适用于带 `package.json` `start` 脚本的 Node.js 应用（启动时会自动安装依赖并按需运行 build）
   - **Nginx**：适用于静态网站，由 nginx 提供服务（请另行安装 nginx；若不在 `PATH` 中请设置 `NGINX_BIN`）
4. 提交 —— 应用会以 `Idle`（已停止）状态出现在仪表板上

### 上传文件

1. 在应用所在行点击 **Upload**（上传）
2. 将文件拖到拖拽区（或点击选择），可以包含 `.zip` —— 压缩包会在上传时自动解压
3. 允许的类型：HTML、CSS、JS、JSON、TXT、MD、图片（JPG/PNG/GIF/SVG/ICO）、ZIP
4. 点击 **Upload Files**（上传文件）—— 你会回到仪表板

### 部署与访问

1. 在应用所在行点击 **Start**（启动）—— 会自动分配一个端口。对于 **npm** 应用，首次启动还会运行 `npm install`（如果存在 build 脚本，还会运行 `npm run build`），因此按钮会显示 **Starting…**（启动中…）直到进程真正上线。
2. 状态会切换为 **Live**（运行中），端口会变成可点击的标签
3. 点击端口标签，在 `http://localhost:<port>` 打开已部署的应用
4. 使用 **Stop**（停止）将其切回 **Idle**（已停止）

### 管理应用

- **Start（启动） / Stop（停止）**：通过 PM2 切换应用的进程
- **View Directory（查看部署目录）**：在模态框中查看已部署的文件
- **Upload（上传）**：添加或替换文件
- **Logs（日志）**：在专属页面打开应用的实时日志流（stdout/stderr，历史 + 实时）
- **Environment（环境变量，仅 npm）**：在 npm 应用所在行点击 **Environment** 以设置键值对环境变量（例如 `API_KEY`）。它们会在下次启动时注入 —— 修改后请重启。平台还会为每个 npm 应用分配端口，并以 `PORT` 暴露。
- **Delete（删除）**：删除应用（必须先停止；其 PM2 条目会被清理）
- **Refresh（刷新）**：重新获取应用列表；每次请求时通过 sync 端点与 PM2 状态进行对账

## 项目结构

```
microverse/
├── server/                 # Backend server
│   ├── src/
│   │   ├── server.js      # Process entry (listens + bootstraps)
│   │   ├── app.js         # createApp() — Express app factory (used by tests)
│   │   ├── config/        # Configuration management
│   │   ├── db/            # Database (SQLite via sqlite3)
│   │   ├── routes/        # API routes
│   │   ├── services/      # Business logic (AppManager / ProcessManager / DeployManager)
│   │   ├── middleware/    # Express middleware (errors, upload)
│   │   └── utils/         # Utility functions (path-helper)
│   └── package.json
├── client/                # Frontend application
│   ├── public/
│   │   └── favicon.svg    # Editorial grid mark
│   ├── src/
│   │   ├── pages/         # React pages (Dashboard, CreateApp, UploadFiles)
│   │   ├── components/    # EditorialShell, AppRow, LanguageSwitcher
│   │   ├── api/           # API client
│   │   ├── i18n/          # zh / en locales
│   │   └── styles/        # index.css (palette + antd neutralization) + editorial.css
│   └── package.json
├── apps/                  # Deployed applications directory (runtime data)
├── data/                  # Database files (runtime data)
└── package.json           # Root workspace configuration
```

## API 端点

所有端点均返回 `{ success, data }` 或 `{ success: false, error: { message } }`。

> 交互式 API 文档（Swagger UI）：`http://localhost:5000/api-docs` —— 原始规范位于 `GET /openapi.json`。

### 应用
- `GET /api/apps` - 列出所有应用
- `GET /api/apps/:id` - 按 ID 获取应用
- `POST /api/apps` - 创建应用（请求体：`{ name, deploy_type }`）
- `DELETE /api/apps/:id` - 删除应用（必须先停止）
- `POST /api/apps/:id/start` - 启动（分配端口，通过 PM2 启动）
- `POST /api/apps/:id/stop` - 停止
- `POST /api/apps/:id/restart` - 重启
- `POST /api/apps/:id/sync` - 将数据库状态与 PM2 实际进程状态对账
- `GET /api/apps/:id/files` - 列出应用的已部署文件
- `POST /api/apps/:id/upload` - 上传文件（`multipart/form-data`，字段名 `files`；ZIP 自动解压）
- `GET /api/apps/:id/logs/stream` - 实时日志流（SSE；先发送最近历史，再推送新行；`?lines=N`，默认 100）
- `GET /api/apps/:id/env` - 列出应用的环境变量
- `PUT /api/apps/:id/env` - 替换应用的环境变量（`{ env: [{ key, value }] }`；下次启动时生效）

### 反向代理（自定义域名映射）
- `GET /api/proxy-routes` - 列出自定义域名映射
- `POST /api/proxy-routes` - 新建映射（请求体：`{ host, target_type: 'port'|'app', target_port?, target_app_id? }`）
- `PUT /api/proxy-routes/:id` - 更新映射
- `DELETE /api/proxy-routes/:id` - 删除映射

### 系统
- `GET /api/health` - 进程存活检查
- `GET /api/ready` - 启动就绪检查。管理员初始化完成且数据库可读才返回 204，未就绪时返回 503。可用请求头 `X-Microverse-Revision` 指定启动时的完整 Git 提交号。
- `GET /api/config` - 公开的客户端配置（上传限制）
- `GET /` - 服务器信息

## 配置

将 `.env.example` 复制为 `.env` 并按需调整：

```env
# Server
PORT=5000
HOST=0.0.0.0
NODE_ENV=development

# CORS
CORS_ORIGIN=http://localhost:5173

# Database
# DB_PATH=./data/microverse.sqlite

# Deployed-app port range
APP_PORT_MIN=3000
APP_PORT_MAX=9000

# File upload limits
MAX_FILE_SIZE=104857600  # 100MB in bytes
MAX_FILES=100

# Deployed-app "Open" link template ({name} -> app name); unset -> http://localhost:<port>
# APP_PUBLIC_URL_TEMPLATE=https://{name}.yourdomain.com

# npm install / build timeouts (ms, default 300000)
NPM_INSTALL_TIMEOUT_MS=300000
NPM_BUILD_TIMEOUT_MS=300000

# Admin auth（单管理员）—— 注意事项见下方
ADMIN_USERNAME=admin
ADMIN_PASSWORD=            # 明文；仅在首次启动时用于生成 bcrypt 哈希，之后被忽略
SESSION_SECRET=            # 生产 / PM2 cluster 下必须设置（见下方）
# SESSION_COOKIE_SECURE=false   # 强制 cookie Secure；默认在 production 下跟随 PROXY_SSL_ENABLED
# SESSION_DB_PATH=data/sessions.sqlite   # 共享 session 存储（cluster 安全、重启不丢）

# nginx 二进制（默认 'nginx' = PATH）。nginx 部署类型 和 反向代理 reload 都用它。
# 必须指向真实存在的可执行文件——见下方说明。
NGINX_BIN=nginx

# PM2
PM2_INSTANCE_NAME=microverse-server

# Reverse proxy（平台托管的 nginx 边缘反代；opt-in）。见上方"反向代理"章节。
# PROXY_ENABLED=false
# PROXY_CONF_FILE=/etc/nginx/conf.d/microverse_apps.conf
# PROXY_BASE_DOMAIN=                # 留空 -> 从 APP_PUBLIC_URL_TEMPLATE 推导
# PROXY_SSL_ENABLED=false           # 仅 SSL 结构；v1 不签发证书
# PROXY_SSL_CERT=/etc/letsencrypt/live/<domain>/fullchain.pem
# PROXY_SSL_CERT_KEY=/etc/letsencrypt/live/<domain>/privkey.pem
```

> 单文件大小上限通过 `MAX_FILE_SIZE`（默认 100MB）配置，由上传中间件强制执行，并通过 `GET /api/config` 暴露给前端 UI。

**`SESSION_SECRET`——生产 / PM2 cluster 下必须设置。** 每个 worker 都从它派生 cookie 签名密钥；不设的话每个 worker 用不同的随机密钥，互相拒绝对方 cookie（偶发 `401 Authentication required` / 无故被登出）。填一串足够长的随机字符串即可。session 存在 `SESSION_DB_PATH`（sqlite）里，跨 worker 共享、重启不丢。

**`ADMIN_PASSWORD`——仅首次启动生效。** `.env` 里是明文，只在 `users` 表为空时用于生成 bcrypt 哈希写入 DB。管理员一旦存在，再改 `.env` 里的 `ADMIN_PASSWORD` **完全不生效**。要重置密码：在 `.env` 设好新值 → 删除 `users` 行（或整个 DB）→ 重启，`ensureAdmin` 会用当前 `.env` 重新建。

**`NGINX_BIN` 必须指向真实存在的 nginx 可执行文件。** 反向代理的校验与 reload（`nginx -t` / `nginx -s reload`）和 nginx 部署类型都靠它。若它指向一个不存在的路径（例如残留的 `nginx-wrapper.sh`），`nginx -t` 会失败，平台会回滚配置，应用子域名就会落到 nginx 默认的 "Welcome to nginx" 页。日志里的症状：`⚠ [proxy] nginx -t failed: ... not found`。修法：`which nginx` 拿到真实路径，把 `NGINX_BIN` 指过去（若 nginx 在 `PATH` 里，保持默认 `nginx` 即可）。

## 跨平台兼容性

设计为可在 Windows 和 Linux 上同样工作：

- **路径处理**：到处都使用 Node.js 的 `path` 模块（不使用字符串拼接的路径）
- **环境变量**：使用 `cross-env` 提供兼容 Windows 的脚本
- **文件操作**：使用 `fs` API 而非 shell 命令
- **PM2 + Windows**：PM2 的 fork 模式无法启动 `.cmd` 包装器（npm、http-server），因此 `ProcessManager` 会解析 JS 入口点（`http-server/bin/http-server`、`npm/bin/npm-cli.js`）并使用 `interpreter: 'node'` 运行它们
- **nginx 部署类型**：nginx 是系统二进制文件（不是 npm 包）。请设置 `NGINX_BIN`（默认 `nginx`）指向它；PM2 会以 `interpreter: 'none'` 和 `daemon off;` 启动它。每个应用自己的 `pid`/`error_log`/`access_log` 都会重定向到应用目录中，因此 nginx 不需要对其安装前缀有写权限。
- **数据库**：使用 `sqlite3` 包（不使用 `better-sqlite3`，因为它在 Windows 上存在编译问题）

## 开发

### 后端开发
```bash
cd server
npm run dev
```

### 前端开发
```bash
cd client
npm run dev
```

对前端进行 lint 与构建：
```bash
cd client
npm run lint    # ESLint, --max-warnings 0
npm run build   # Vite production build
```

### 测试

用 Node 内置测试工具运行后端单元测试、集成测试和前端轮询测试。

```bash
npm test
```

测试使用隔离数据库和模拟的 PM2。另可执行 `npm run bench:metrics`，在 SQLite 内存库中生成 100 个应用、每个应用 180 条采样。脚本先校验逐个读取与批量读取的结果一致，再输出中位耗时和 p95。计时只覆盖最新指标读取。

> 注意：测试套件使用 glob 形式的 test-runner 调用（`node --test "src/test/**/*.test.js"`），需要 Node ≥ 22；服务器运行时本身支持 Node ≥ 18（`engines.node`）。

### 数据库

SQLite 用于存储应用元数据。数据库文件会在首次启动服务器时自动创建于 `data/microverse.sqlite`。若要重置，删除该文件并重启服务器即可。

## 故障排查

### 端口已被占用
- 停止占用该端口的进程，或者在 `.env` 中修改 `PORT`

### 找不到 PM2 命令
```bash
npm install -g pm2
# or
npx pm2 list
```

### 数据库错误
```bash
rm data/microverse.sqlite   # Linux/Mac
del data\microverse.sqlite  # Windows
npm run dev:server
```

## 技术栈

- **后端**：Node.js + Express + SQLite（`sqlite3`）
- **前端**：React 18 + Vite + Ant Design 5 + react-i18next
- **进程管理**：PM2
- **跨平台**：`path` 模块、`cross-env`、与平台无关的 API

## 许可证

MIT © [kuoluosaigai](https://github.com/kuoluosaigai)

---

**组织**：[kuoluosaigai](https://github.com/kuoluosaigai) - 这个世界

**项目**：microverse - Deploy your micro worlds
