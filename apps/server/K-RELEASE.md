# MetaCubeXD K 服务端发布说明

范围：`metacubexd-k` 服务端镜像（仅 `linux/amd64`），目标仓库固定为
`ghcr.io/kyndexx/metacubexd-k`。工具默认 dry-run，不包含登录、推送或发布步骤。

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
- Release 标签：`v0.1.0-k.1`（首个内核预留标签，**尚未发布**；当前无远端 K 标签）
- 资产 URL：`https://github.com/kyndexx/concord-k/releases/download/v0.1.0-k.1/concord-k-linux-amd64.tar.gz`
- 文件：`concord-k-linux-amd64.tar.gz`
- SHA256：`8be507018e386219ff0bde986b79c976c98f49c9981e43eec533944b0c596e83`
- 源提交（`source.txt`）：`3d34a914d87b01bd1c5819ba4c53690285be08a7`
- 目标：`x86_64-unknown-linux-gnu`，`dist.json` 版本 `0.1.0`
- `dist.json` 内核/库摘要：`concord` = `14b8d4ad6ef3e00c0d9630eabb221271b89a66ea6f0ef93e9226b522ed600b65`，
  `libconcord_tsnet.so` = `12db1ff9ded1e984d30d0d8041505ca325bb316397aaefa62d43eaddd9c5c898`（pinned）

Actions 临时产物锁 `apps/server/concord-k.lock` 已同步更新（`artifact_id`
`17348775555`、同提交、同 SHA256；对应 GitHub Actions 运行 `50582460231`），
`k-stage-concord.mjs` 和 `Dockerfile` 仍按该锁校验；`k-release-source.mjs`
会交叉核对 Release 固定值与 `concord-k.lock` 一致。Docker 构建自身仍重新校验
tar.gz SHA256、`source.txt`、`dist.json`、扁平归档布局和 x86_64 ELF，只提取
`concord` 与 `libconcord_tsnet.so`，运行时不下载内核。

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

- `--release --version v<上游>-k.<N>`：校验本地 K 历史单调性 →（写入前）校验
  远端本仓固定版标签 K 历史 → 校对已暂存内核归档与 `concord-k.lock` →
  `docker buildx build --platform linux/amd64 --load` →
  运行 `k-container-test.sh`（`--network none`、`--cap-drop ALL` 隔离验收）→
  再次确认本地镜像 ID 未变 → 确认固定版本标签在 registry 中不存在 →
  将**同一本地镜像**打标签并推送：先固定版本标签，再 `edge` → 推送后重新
  `imagetools inspect` 固定版本与 `edge`，两者 digest 必须一致且与 push 报告
  一致，否则失败并报告实际值。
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

凭据边界：工具不执行 `docker login`，不读取 `GH_TOKEN`/`GITHUB_TOKEN`/
`GITHUB_PAT`/`CR_PAT`/`GHCR_TOKEN`/`REGISTRY_TOKEN`/`DOCKER_PASSWORD`/
`DOCKER_TOKEN`/`DOCKER_AUTH_CONFIG` 等环境令牌或认证配置（调用子进程前剔除
这些变量），也不使用隐式凭据；远端 K 标签查询禁用 git credential helper。
操作者必须先在本机显式登录 GHCR（例如自行执行 `docker login ghcr.io`），
确保本地与远端固定版标签历史可读，并在执行审批命令前确认固定版标签历史、
镜像摘要和发布窗口。CI 工作流只跑 dry-run 与合成自测，不发布镜像。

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
- 来源链：内核来自上述锁定 Release（固定 URL、提交、SHA256、双文件摘要），
  `concord-k.lock` 与同提交、同 SHA256 的 Actions artifact 锁一致，Dockerfile 内
  重新校验并只内置 `concord` + `libconcord_tsnet.so`；镜像从仓库源码构建，构建后隔离验收，
  晋级时校验本地镜像 ID 一致、远端固定版标签 K 历史、固定版标签未占用，
  推送后核对固定版本/`edge`/push 报告 digest 一致，stable 仅按已确认 digest
  并使用 `--prefer-index=false` 移动且创建后严格复核 digest。
- 已知限制：基础镜像 `node:22-bookworm-slim` 使用标签而非 digest 锁定；仅支持
  `linux/amd64`；`k-release-check.mjs` 需显式传入已验证的本地归档（默认读取
  仓库内 `.cache/concord-k/concord-k-linux-amd64.tar.gz`），并以合成
  git/docker/fetch 离线自测（含 Release 404 缺失、200 篡改、HTTP 500、digest
  重写等模拟），**未实际联网拉取 Release 资产、未登录或推送 GHCR、未发布或
  部署，也未验证真实订阅/代理流量**。
