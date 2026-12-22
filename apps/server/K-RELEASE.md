# MetaCubeXD K 服务端发布说明

范围：`metacubexd-k` 服务端镜像（仅 `linux/amd64`），目标仓库固定为
`ghcr.io/kyndexx/metacubexd-k`。`k-ghcr-release.mjs` 工具默认 dry-run，本身不执行
登录。镜像发布有两个受控入口：`k-server.yml`（push/dispatch CI，只构建与隔离验收，
权限只读，不登录、不推送）和 `k-publish.yml`（仅 `workflow_dispatch` 手动发布，使用
内置 `github.token` 在独立临时 `DOCKER_CONFIG` 中临时登录并推送固定版本 + `edge`，
不自动触发、不动 `stable`/`latest`、不创建 git tag 或 GitHub Release）。

## 统一版本与 K 修订

- 三个仓库统一使用 `v<上游版本>-k.<正整数修订号>`，例如内核 `v0.1.0-k.1`，
  服务端首版 `v1.280.2-k.1`。
- `K.<N>` 按仓库独立单调递增，**绝不因上游升级重置**：服务端首版
  `v1.280.2-k.1`，随后可以是 `v1.280.2-k.2` → `v1.281.0-k.3`，而不是
  `v1.281.0-k.1`。
- 正式版本发行前必须按本仓已有固定版标签历史检查数字，不复用、不回退 K 修订。
  `k-ghcr-release.mjs` 在 `--release` 下先读取本地固定版标签
  （`git tag --list 'v*-k.*'`），要求候选 `K.<N>` 严格大于本地历史最大 `K`；
  真正写入前（`--approve-push`）还会从固定远端
  `https://github.com/kyndexx/metacubexd-k.git` 执行
  `git ls-remote --tags --refs`（禁用 credential helper、禁止交互提示），要求
  候选 `K.<N>` 大于远端本仓固定版标签最大 `K`，远端查询失败则拒绝写入。
  **操作前置条件**：本地需为有效 git 工作区并已同步固定版标签；执行推送前需能
  匿名读取该公开仓库的远端标签（本工具不读取/不发送任何凭据）。现有标签不是
  合法 `v<上游>-k.<正整数>` 时会被忽略。
- `edge` 与 `stable` 单独处理，不作为版本号来源；`stable` 只按已确认 digest
  晋级或回滚，**同一 digest 的 stable 晋级/回滚不消耗新的 K 修订号**。
- 已发布的固定版本标签不得覆盖或复用；任何修正都使用新的 `K.<N>`。

## 内核长期来源与离线复验

长期来源锁定为公开 GitHub Release 资产（不使用 `latest`，不接收自定义 URL）：

- 仓库：`kyndexx/concord-k`
- Release 标签：`v0.1.0-k.1`（首个内核预留标签，**维持未发布预留标签、尚未发布**；
  当前无远端 K Release。标签名不因锁定 CI 产物更新而改动）
- 资产 URL：`https://github.com/kyndexx/concord-k/releases/download/v0.1.0-k.1/concord-k-linux-amd64.tar.gz`
- 文件：`concord-k-linux-amd64.tar.gz`（大小 23113537 字节）
- SHA256：`73a3d76b7015ca2aef0e9284d7479ce84ed3b391bb5769df3f87cfd66c16a3d2`
- 源提交（`source.txt`）：`b704f9ba917578bf429601801a28fc9954a07858`
- 目标：`x86_64-unknown-linux-gnu`，`dist.json` 版本 `0.1.0`
- `dist.json` 内核/库摘要：`concord` = `6bfdefd08b10d4e141bd64900a1b2aa24f7f38195dbdf9814f726bfe49d4194b`，
  `libconcord_tsnet.so` = `12db1ff9ded1e984d30d0d8041505ca325bb316397aaefa62d43eaddd9c5c898`（pinned，
  两者均已与归档内二进制实际 SHA256 逐一核对）

Actions 临时产物锁 `apps/server/concord-k.lock` 已同步更新（`artifact_id`
`17517048767`、同提交 `b704f9ba`、同 SHA256 `73a3d76b...`；对应已验证 GitHub Actions
运行 `k-linux` / CI `50986159438`），`k-stage-concord.mjs` 和 `Dockerfile` 按该锁校验；
`k-release-source.mjs` 交叉核对 Release 固定值与 `concord-k.lock` 一致。Docker 构建
自身仍重新校验 tar.gz SHA256、`source.txt`、`dist.json`、扁平归档布局和 x86_64 ELF，
只提取 `concord` 与 `libconcord_tsnet.so`，运行时不下载内核。

**运营注意**：

1. 未来正式发布内核 Release `v0.1.0-k.1` 时，上传的 `concord-k-linux-amd64.tar.gz`
   必须与上述锁定归档**逐字节一致**（SHA256 `73a3d76b...`）。若上传了重新编译导致
   SHA256 不同的资产，固定 URL 将返回 HTTP 200 但 SHA256 不匹配——按设计这是**硬失败
   （绝不回退）**，必须先经评审同步更新 `concord-k.lock` 与 `k-release-source.mjs`
   固定值。若决定改发新内核标签（如 `v0.1.0-k.2`），需同步改标签并解除预留状态说明。
2. Actions 临时产物保留期 14 天，且 `github.token` 跨仓库读产物可能受权限限制。
   在 Release 未发布（404）且产物 `17517048767` 已过期或跨仓读取被拒时，CI/工作流的
   两条自动获取路径都会硬失败关闭。离线恢复方式：用本地保存的同 SHA256 归档执行
   `node apps/server/scripts/k-release-source.mjs --archive <归档> --out .cache/concord-k`
   离线验证并写入构建上下文，再运行后续验收/发布工具；不得为此添加 PAT 或放宽校验。

命令（默认无参数为只读 dry-run；不读取令牌，不写文件）：

```bash
# 只读计划：打印固定 URL、提交、SHA256，并核对 concord-k.lock
node apps/server/scripts/k-release-source.mjs

# 离线演练（显式传入已验证的归档；仓库内标准暂存路径为 .cache/concord-k/）
node apps/server/scripts/k-release-source.mjs \
  --archive .cache/concord-k/concord-k-linux-amd64.tar.gz

# 离线验证并写入 Docker 构建上下文
node apps/server/scripts/k-release-source.mjs \
  --archive .cache/concord-k/concord-k-linux-amd64.tar.gz --out .cache/concord-k

# 显式联网下载公开 Release 资产（不带凭据/Authorization），校验后落盘
node apps/server/scripts/k-release-source.mjs --fetch --out .cache/concord-k
```

校验内容：归档非空且不超过 512 MiB、SHA256 与固定值一致、gzip/tar 仅含
`concord`/`libconcord_tsnet.so`/`dist.json`/`source.txt` 四个扁平常规文件、
两个 ELF 为 x86_64、`source.txt` 等于固定提交、`dist.json` schema/target/
version/两文件哈希/`tsnet.pinned` 正确。Actions 归档 14 天过期后可直接使用
Release 来源，或用同 SHA256 本地归档离线重建。

`.github/workflows/k-server.yml` 的权限保持只读（`actions: read`、
`contents: read`），无 `packages: write`，不使用 `continue-on-error` 掩盖失败。
工作流先尝试公开 Release 来源；**仅当固定 URL 确实未发布返回 HTTP 404
（脚本专用退出码 44）** 时，才回退到原锁定 Actions 产物。HTTP 200 但
SHA256/内容损坏或其它 HTTP/校验错误均以非 0/非 44 退出并硬失败，不回退。
随后做离线复验、离线自测（含缺失 404 与篡改/500 模拟）和 GHCR dry-run；
不登录、不推送、不发布镜像。`k-release-source.mjs` 的 `--fetch` 退出码 44
仅表示固定 Release 资产未发布；调用方不得把其它错误当作缺失处理。

## GHCR 人工发布工具

目标仓库硬编码为 `ghcr.io/kyndexx/metacubexd-k`，不接受镜像/仓库覆盖参数。
默认 dry-run：只打印计划，不调用 Docker、不登录、不写任何东西。写操作必须
显式审批：

- `--release --version v<上游>-k.<N>`：校验本地 K 历史单调性 → 读取并校验 git HEAD
  为 40 位小写 hex 提交 SHA →（`--approve-push` 时先）校验远端本仓固定版标签 K 历史 →
  校对已暂存内核归档与 `concord-k.lock` → `docker buildx build --platform linux/amd64 --load`
  并注入 OCI 标签 `org.opencontainers.image.source=https://github.com/kyndexx/metacubexd-k`
  与 `org.opencontainers.image.revision=<HEAD SHA>`（`source` 标签同时写入
  `Dockerfile` runtime `LABEL` 作为手动构建基线）→ 运行 `k-container-test.sh`
  （`--network none`、`--cap-drop ALL` 隔离验收）→ 再次确认本地镜像 ID 未变 →
  严格确认固定版本标签在 registry 中不存在 → 打本地标签并复核本地镜像 ID →
  **推送前立即重查固定版本标签仍严格不存在**（缩小检查后写入窗口）→ 将**同一本地镜像**
  推送：先固定版本标签，再 `edge` → 推送后重新 `imagetools inspect` 固定版本与 `edge`，
  两者 digest 必须一致且与 push 报告一致，否则失败并报告实际值。
  - **严格不存在判定**：完整读取未截断的 `stdout`+`stderr`（不做尾部 2000 字符截断后匹配），
    `result.error`、信号终止或非数字退出状态一律失败。先做全文否定排除（`unauthorized`/`denied`/`forbidden`、
    带分隔边界的 `401`/`403`/`429`/`5xx`、超时/DNS/TLS/HTTP2 GOAWAY/连接错误/平台不匹配/模糊 `not found`），
    再只接受以下精确形态：
    1. 整行（可选 `ERROR: ` 前缀）`<ref>: not found` 或 `<ref>: manifest unknown`（`<ref>` 与待发布引用完全一致）；
    2. BuildKit 包装行（可选 `ERROR: ` 前缀）`failed to resolve reference "<ref>": <ref>: not found`
       或 `...: manifest unknown`——要求引号内与冒号后**两处 `<ref>` 双匹配**，其它 ref 或单 ref 不匹配一律拒；
    3. 严格解析的 JSON（整段或单行可 `JSON.parse`）：`errors` 为非空数组且**每一项** `code` 都严格等于
       `MANIFEST_UNKNOWN` 或 `NAME_UNKNOWN`（混合 `BLOB_UNKNOWN`/`UNAUTHORIZED` 等任何其它 code 即拒）。
    **绝不按裸 `MANIFEST_UNKNOWN` 子串放行**。因此 `v1.404.0-k.1: 401 Unauthorized` 会判为鉴权失败而中止，
    而真正不存在的 `v1.404.0-k.1` 的普通或 BuildKit 包装 `not found` 能正常通过。
  - `--approve-build`：仅允许构建 + 隔离验收，不推送。
  - `--approve-push` 必须和 `--approve-build` 同次出现，确保推送的就是刚验收的镜像。
  - 固定版本标签已存在时拒绝覆盖；不存在 `latest` 标签；工具不登录。
- `--promote-stable --digest sha256:<64hex>`：stable 只能按显式确认的 digest
  晋级。先 `buildx imagetools inspect <repo>@<digest>` 确认 digest 存在，再
  `buildx imagetools create --prefer-index=false --tag <repo>:stable <repo>@<digest>`
  以避免单平台 manifest 被重包装成 index；创建后重新
  `imagetools inspect <repo>:stable`，其 `Digest` 必须严格等于请求的 digest，
  不等则失败并输出期望值与实际值。不构建、不打本地标签、不推送层、不读取/
  检查 K 标签历史，因此同 digest 的 stable 晋级或回滚不消耗新 K 修订；拒绝
  `--version` 或标签名。`--approve-push` 才执行。
- `--check-absent --version v<上游>-k.<N>`：**只读真实预检模式**（供 `k-publish.yml` 在登录后、构建前
  调用），只执行恰好一次 `docker buildx imagetools inspect <repo>:<version>` 并走上述完全相同的
  严格不存在函数；通过则退出 0，已存在则报拒绝覆盖，401/403/网络错/模糊输出一律非 0。不执行登录、
  构建、`docker tag`、`push`、`imagetools create` 或任何 `git` 调用。拒绝与 `--release`/`--promote-stable`/
  `--approve-build`/`--approve-push`/`--dry-run`/`--digest` 组合使用。

示例（本次不执行写操作）：

```bash
# dry-run（默认）
node apps/server/scripts/k-ghcr-release.mjs --release --version v1.280.2-k.1

# 经人工批准后：构建并隔离验收（不推送）
node apps/server/scripts/k-ghcr-release.mjs --release --version v1.280.2-k.1 --approve-build

# 经人工批准后：同一镜像晋级固定版本 + edge
node apps/server/scripts/k-ghcr-release.mjs --release --version v1.280.2-k.1 \
  --approve-build --approve-push

# 取得并确认 digest 后，stable 晋级（或回滚到旧 digest）
node apps/server/scripts/k-ghcr-release.mjs --promote-stable --digest sha256:<confirmed>
node apps/server/scripts/k-ghcr-release.mjs --promote-stable --digest sha256:<confirmed> --approve-push
```

凭据边界：工具本身仍不执行 `docker login`，不读取 `GH_TOKEN`/`GITHUB_TOKEN`/
`GITHUB_PAT`/`CR_PAT`/`GHCR_TOKEN`/`REGISTRY_TOKEN`/`DOCKER_PASSWORD`/
`DOCKER_TOKEN`/`DOCKER_AUTH_CONFIG` 等环境令牌或认证配置（调用子进程前剔除
这些变量），也不使用隐式凭据；远端 K 标签查询禁用 git credential helper。
`DOCKER_CONFIG` 不在剔除列表中，供外部已登录的隔离配置目录传递给 `docker` 子进程。
操作者本机手动执行审批命令前，必须自行在目标 `DOCKER_CONFIG`（或默认 docker
配置）中完成 `docker login ghcr.io`，确保本地与远端固定版标签历史可读。CI
`k-server.yml` 只跑 dry-run、合成自测和隔离构建验收，不登录、不推送；人工镜像
发布由下方 `k-publish.yml`（仅手动触发）执行，本机离线测试不登录也不推送。

## GitHub Actions 手动发布工作流（`k-publish.yml`）

`.github/workflows/k-publish.yml` 是本次交付唯一写 GHCR 的入口，当前发布目标仅为
固定版 `v1.280.2-k.1` + `edge`（仅 `linux/amd64`）：

- **触发与分支限制**：只有 `workflow_dispatch`，无 `push`/`schedule`，不会自动发布。
  前置条件由 Leader 完成：将 GitHub 上 `kyndexx/metacubexd-k` 的默认分支切换为
  `k/stable`（`workflow_dispatch` 在 Actions 页面列出并要求 workflow 文件位于默认
  分支），然后在 Actions → `k-publish` → `Run workflow` 中选择 `k/stable` 手动触发。
  所有 job 的 `if` 与 shell 双重校验 `github.repository == 'kyndexx/metacubexd-k'`、
  `github.ref == 'refs/heads/k/stable'`、`GITHUB_EVENT_NAME == 'workflow_dispatch'`，
  从其它分支或其它 Fork 触发会直接失败且不会进入发布 job。
- **显式确认与 CI 门禁**：输入 `version`（默认 `v1.280.2-k.1`，须符合
  `v<上游>-k.<正整数>` 且与 `compose.k.yaml` 的 `image` 标签一致）和 `sha`（必填无默认，
  40 位小写 hex）。`sha` 必须同时等于 checkout 的 `HEAD` 与 `github.sha`。
  `verify` 与 `publish` 各自通过 `gh api` 校验 `k-server.yml` 在该精确 SHA、`push`
  事件、`k/stable` 分支上存在 `status=completed` 且 `conclusion=success` 的运行
  （核对 `workflow_id`、`path`、仓库名）。
- **权限、并发与 Action 固定**：顶层 `permissions: {}`。`verify` 仅
  `actions: read` + `contents: read`；只有 `publish` 有 `packages: write`（另带
  `actions: read`、`contents: read`）。固定并发组 `k-publish-ghcr` 且
  `cancel-in-progress: false`（串行互斥，绝不取消正在推送的发布）。不使用
  `secrets.*` 或 PAT。唯一使用的 Action 是固定完整 SHA 的
  `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1`（v7.0.1，与
  `k-server.yml` 的 `@v7` 同主版本），配置 `persist-credentials: false`、
  `fetch-depth: 0`（保留本地 K 标签历史）。复用 `ubuntu-latest` 自带 Node（校验 >= 20）、
  `docker`/`buildx`/`compose` 与 `gh`，不引入额外第三方 action。
- **注入防护**：所有 `run:` 块均不含 `${{ ... }}` 表达式；输入与令牌只经步骤级
  `env`（或 runner 自带 `$GITHUB_SHA`/`$GITHUB_REF` 等环境变量）传入并在 shell 中加
  双引号或严格正则校验后使用。`GH_TOKEN` 只出现在 `k-server` CI 查询步骤、404 回退
  产物下载步骤和 `docker login` 步骤的 `env` 中；构建/发布步骤不携带令牌环境变量。
- **门禁执行顺序**：离线 `k-static-check.sh` → 同 SHA `k-server` push CI 成功核验 →
  内核来源（与 `k-server.yml` 完全相同的 404-only 回退 + 离线 `--archive` 复验）→
  `verify` 额外运行 `k-release-check.mjs` 离线自测（当前 22 组检查，含原 17 项及新增
  严格不存在（含 BuildKit 双 ref 包装）/防截断与禁裸子串/推送前重查/OCI 标签/`--check-absent` 检查）→ 用**合成密钥**执行 `docker compose
  -f apps/server/compose.k.yaml config --format json` 结构断言，并反向验证未设置或
  空 `CONTROL_TOKEN`/`CLASH_SECRET` 时 `config --quiet` 非 0 失败 → 发布 job 另核验
  构建上下文无改动/未跟踪文件、无 `.docker` 目录、`.cache/concord-k` 只有锁定的 tar.gz。
- **临时登录与隔离发布**：`publish` 的 `DOCKER_CONFIG` 为 `$RUNNER_TEMP/k-publish-docker-config`
  （在工作区/构建上下文之外，通过 `$GITHUB_ENV` 传给本 job 后续步骤）。`docker login
  ghcr.io --username "$GHCR_USER" --password-stdin` 仅使用内置 `github.token` 从
  stdin 读入（不出现在命令行参数或日志中）。**登录后、构建前**先执行真实只读 GHCR 预检（复用同一严格
  函数，鉴权来自 `DOCKER_CONFIG`，该步骤不携带 `GH_TOKEN`）：
  `node apps/server/scripts/k-ghcr-release.mjs --check-absent --version "$CHECK_VERSION"`；
  预检失败立即中止且不进入构建/推送。通过后才原样调用：
  `node apps/server/scripts/k-ghcr-release.mjs --release --version "$RELEASE_VERSION" --approve-build --approve-push`。
  该工具内部仍保留构建、隔离验收、本地/远端 K 单调性、严格标签未占用、**推送前再次重查**、镜像 ID
  一致性及固定版/`edge` digest 比对。最后 `if: always()` 步骤执行 `docker logout ghcr.io`
  （失败不阻断清理）、`rm -rf "$DOCKER_CONFIG"` 并断言目录已不存在、git 本地配置无
  残留 `http.*.extraheader`。`stable` 与 `latest` 从不触碰。

## 自部署 Compose（`apps/server/compose.k.yaml`）

面向最终自部署与影子迁移的固定版配置（完整中文操作步骤见根 `README.md` 首屏教程）：

- `name: metacubexd-k` 固定独立 Compose 项目；服务名与 `container_name` 均为
  `metacubexd-k`；`platform: linux/amd64`；`image` 固定为
  `ghcr.io/kyndexx/metacubexd-k:v1.280.2-k.1`（不用 `latest`/`edge`）。
- 独立命名卷 `metacubexd-k-data`（显式 `name: metacubexd-k-data`）挂载 `/data`；
  bridge 网络（无 `network_mode: host`），无 `cap_add`/`devices`，启用
  `no-new-privileges:true`，`restart: unless-stopped`，`stop_grace_period: 30s`。
- 宿主机映射全部限定 `127.0.0.1`：`18080`→`8080`（TCP+UDP）、`19090`→`9090`（TCP+UDP）、
  `17890`→`7890`（TCP+UDP），不占用旧 host 网络环境的 `8080/9090/7890`。
- `environment:` 显式传递实际运行变量 `CONTROL_TOKEN`、`CLASH_SECRET`（均为
  `${VAR:?...}`，未设置或为空直接报错，不内置默认密钥）、`CONTROL_PORT: '8080'`、
  `CLASH_API_PORT: '9090'`、`MIXED_PORT: '7890'`、`DATA_DIR: '/data'`、`TZ: 'Asia/Shanghai'`、
  `DEFAULT_BACKEND_URL`（默认 `http://127.0.0.1:19090`）。不使用 `env_file:`，宿主机
  其它环境变量不会自动进入容器；明确不设 `GITHUB_TOKEN`、`MIHOMO_BIN`、`HOST`/`NITRO_HOST`。
- `healthcheck` 探测 `http://127.0.0.1:8080/api/control/health`（与镜像内置 HEALTHCHECK
  一致；只证明面板/Agent 存活，不证明内核 running 或配置已激活）。

## 版本、回滚与部署

- 部署优先使用不可变固定版本标签或 registry digest（`<repo>@sha256:...`）；
  `edge` 是可变测试标签，不作为回滚基准；不存在也不得使用 `latest`。
- 固定版本标签永不覆盖；新修复递增 `K.<N>`（即使上游版本未变），并遵守
  跨上游版本仍单调递增。
- 回滚：重新部署上一个已确认的固定版本标签或 digest；如回滚 `stable`，用
  `--promote-stable --digest <旧已确认 digest> --approve-push` 将其指回旧 digest。
  该操作是同一 digest 的指针移动，不消耗新 K 修订号。配合
  `SERVER-MIGRATION.md` 保留旧镜像/Compose/数据卷备份，禁止删除数据卷或两套
  服务共写数据卷；服务端配置与 profile 持久化在 `/data`。
- 推送完成后的 digest 以工具输出或
  `docker buildx imagetools inspect ghcr.io/kyndexx/metacubexd-k:v1.280.2-k.1`
  为准；stable 晋级前必须核对并记录该 digest。

## 签名与来源说明

- **签名现状：未签名。** 当前没有 cosign/Sigstore 签名或 attestation 流程，
  不得声称镜像已签名或已通过签名验证。未来若启用签名，须独立审批，并在
  stable 晋级前同时验证摘要与签名；本工具不会自动签名。
- 来源链：内核来自上述锁定 Release 预留 URL（提交 `b704f9ba`、归档 SHA256
  `73a3d76b...`、双文件摘要，预留标签 `v0.1.0-k.1` 未发布期间走 404-only 锁定产物
  回退），`concord-k.lock`（artifact `17517048767`）与同提交、同 SHA256 一致，
  Dockerfile 内重新校验并只内置 `concord` + `libconcord_tsnet.so`，并在 runtime
  写入 `org.opencontainers.image.source`；`k-ghcr-release.mjs` 构建时另带
  `org.opencontainers.image.revision=<HEAD SHA>`。镜像构建后隔离验收，推送路径
  校验本地镜像 ID 一致、本地与远端固定版标签 K 历史、固定版标签严格未占用且
  推送前立即重查，推送后核对固定版本/`edge`/push 报告 digest 一致。`k-publish.yml`
  另要求同 SHA 的 `k-server` push CI 成功，并在登录后构建前先通过真实只读 `--check-absent` 预检，
  且保留工具内 push 前重查后才允许推送。
- 已知限制与未执行项：基础镜像 `node:22-bookworm-slim` 使用标签而非 digest 锁定；
  仅支持 `linux/amd64`；镜像未做 cosign/Sigstore 签名。`k-release-check.mjs` 需
  显式传入已验证的本地归档（默认读取仓库内 `.cache/concord-k/concord-k-linux-amd64.tar.gz`），
  并以合成 git/docker/fetch 离线自测（22 组检查：Release 404/200 篡改/500、普通与 BuildKit 双 ref 包装
  `not found`、严格 JSON、禁裸 `MANIFEST_UNKNOWN` 子串、拒绝 `401`/`403`/`5xx`/超时与防截断误判、
  推送前重查并发抢注、`--check-absent` 单次只读 inspect、OCI 标签、digest 重写等模拟）。本次交付在本机**只做离线核验**（内部哈希核对、`k-static-check.sh`、
  `k-release-check.mjs`、`k-release-source.mjs --archive`、actionlint、YAML/结构/diff
  与合成 mock 脚本测试）；**未在本机联网拉取 Release、未执行真实 `docker compose`（本机
  无 Docker CLI，由 `k-publish.yml` 在 CI 上用合成密钥实测）、未真实 `docker login`/
  推送 GHCR、未发布镜像、未部署到生产或跑满真实 12h 线上观察**；不构成生产验收承诺。
