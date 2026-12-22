# metacubexd-k 自部署教程（Concord K 服务端 · 中文独立版）

**快速安装路径指引（先按场景选路线，不必通读全文）**

- **路线 A｜全新机器自部署（推荐，大多数用户）**：拉取固定版镜像 + 独立 Compose，只需 5 步（详情点击对应小节）：
  1. 装 Docker + Compose v2 插件并确认 `x86_64` → [第 1 节](#k-sec-1)；
  2. 建专用目录 `/opt/metacubexd-k` 放入 `compose.k.yaml`，生成两个不同随机密钥写进 600 权限 `.env` → [第 2 节](#k-sec-2)；
  3. 公开包直接 `docker compose -f compose.k.yaml pull`；私有包先用只读 `read:packages` PAT `docker login ghcr.io` 再 `pull` → [第 3 节](#k-sec-3)；
  4. `up -d` 启动（默认只绑 `127.0.0.1` 的 `18080/19090/17890`），本地用 `ssh -N -L 18080:127.0.0.1:18080 -L 19090:127.0.0.1:19090 user@SERVER_SSH_HOST` 开隧道访问面板 → [第 4 节](#k-sec-4)；
  5. 面板后端填 `http://127.0.0.1:19090` + `CLASH_SECRET`，建合并覆盖 `allow-lan: true`，导入订阅并「激活」，做健康与 provider 核验 → [第 5 节](#k-sec-5) / [第 6 节](#k-sec-6)。
- **路线 B｜已有一套 host 网络旧 mihomo，想不中断并存迁移**：不要动旧目录/旧卷/旧端口，直接用本仓库 `compose.k.yaml` 起影子环境（回环 `18080/19090/17890` 与旧 `8080/9090/7890` 不冲突），完成验收与至少一次 12h 观察后再进维护窗口切换 → [第 9 节迁移](#k-sec-9) → [第 10 节 12h 检查](#k-sec-10)。
- **路线 C｜日常升级/回滚/备份恢复**：固定版标签或 `@sha256:` digest 升级与回滚 → [第 8 节](#k-sec-8)；新卷恢复备份 → [第 7.3 节](#k-sec-7)。
- **路线 D｜仅本 Fork 维护者发布镜像（普通自部署用户跳过）**：只推固定版 + `edge`，由管理员在 `k/stable` 手动触发 `k-publish.yml` → 见 [`apps/server/K-RELEASE.md`](./apps/server/K-RELEASE.md)。普通自部署者**不需要**克隆源码构建，直接 `pull` 已发布镜像即可。

> **本页首屏是 K Fork 的独立中文部署教程，可单独照着完成安装、激活、运维与回滚。**
> 本仓库是 [MetaCubeX/metacubexd](https://github.com/MetaCubeX/metacubexd) 的 Fork
> （`kyndexx/metacubexd-k`，分支 `k/stable`），把服务端内置内核换成 **Concord K**（支持
> `type: leigod` 及常规 Clash/mihomo 配置兼容），运行镜像改为
> **`ghcr.io/kyndexx/metacubexd-k`**。下方分隔线之后保留**上游英文原版 README 原文**，其中
> 面向官方 mihomo 镜像的描述**不适用于本 K 服务端**，区分见文末上方提示。

**目录**
[0. 镜像与关键事实](#k-sec-0) ·
[1. 安装 Docker 与 Compose](#k-sec-1) ·
[2. 独立目录与随机密钥](#k-sec-2) ·
[3. GHCR 拉取与私有包只读登录](#k-sec-3) ·
[4. 启动与安全访问 / SSH 隧道](#k-sec-4) ·
[5. 首次配置激活与 provider 核验](#k-sec-5) ·
[6. 健康检查与鉴权](#k-sec-6) ·
[7. 持久化权限与备份](#k-sec-7) ·
[8. 升级与回滚](#k-sec-8) ·
[9. 老 host 网络迁移注意](#k-sec-9) ·
[10. 12h 检查](#k-sec-10) ·
[11. 已知限制与排障速查](#k-sec-11)

<a id="k-sec-0"></a>
## 0. 镜像与关键事实

| 项目 | 本 K 服务端事实（已核对源码） |
| :--- | :--- |
| 镜像与当前固定版 | `ghcr.io/kyndexx/metacubexd-k:v1.280.2-k.1`（不可变发布标签，部署/回滚优先用它或 `@sha256:<digest>`） |
| 可变标签 | `edge`（每次手动发布随固定版同 digest 更新，仅测试用，不作回滚基准） |
| 不存在 / 不使用 | **`latest`**（工具与仓库均无 `latest`；本教程也不使用 `stable`） |
| 平台 | **仅 `linux/amd64`**（`x86_64`；glibc Debian bookworm-slim 运行层，非 Alpine/musl） |
| 内置内核 | `/usr/local/bin/concord` + `/usr/local/bin/libconcord_tsnet.so`（两者必须在同一目录） |
| 内核锁定 | 构建时按 `apps/server/concord-k.lock` 校验 tar.gz SHA256、`source.txt` 提交与 `dist.json` 内部哈希。当前提交 `b704f9ba917578bf429601801a28fc9954a07858`（内核 CI `50986159438` / artifact `17517048767`，归档 SHA256 `73a3d76b7015ca2aef0e9284d7479ce84ed3b391bb5769df3f87cfd66c16a3d2`） |
| 运行期内核行为 | 启动命令为 `concord run -d /data -c /data/active.yaml`（校验用 `concord -t -c <文件>`，工作目录 `/data`）。运行时**不下载、不热替换内核**；内核升级只能换镜像版本 |
| 明确不支持 | `MIHOMO_BIN`（代码刻意忽略）；在线下载/切换 mihomo 内核（`kernel-version` 关闭，`/api/control/kernel/versions` 与 `/kernel/switch` 返回 **404**）；控制 API 管理 TUN 与系统代理（`tun`/`system-proxy` 相关接口 **404**，不在 `features` 中）；Concord Clash API 的 `/restart`、`/upgrade`（均返回 **501**） |
| 镜像签名 | **未签名**（无 cosign/Sigstore 签名）。部署前请核对固定版标签与 digest |

**镜像由谁发布**：只有手动触发的 `.github/workflows/k-publish.yml`（限 `kyndexx/metacubexd-k`
的 `k/stable`，详见 [apps/server/K-RELEASE.md](./apps/server/K-RELEASE.md)）会把**同一个通过隔离
验收的镜像**先推 `v1.280.2-k.1` 再推 `edge`，并复核两者 registry digest 一致。`k-server.yml`
只是只读 CI，不登录也不推送镜像。普通 push 不会自动发布镜像，也不会创建 git tag 或 GitHub Release。

---

<a id="k-sec-1"></a>
## 1. 首次安装 Docker 与 Docker Compose

本教程以 **Ubuntu / Debian（x86_64）** 为例，使用 Docker 官方 apt 仓库与 **Compose v2 插件**
（命令是 `docker compose`，中间有空格，不是旧的 `docker-compose`）。

先检查是否已装好：

```bash
uname -m                      # 必须输出 x86_64（其它架构本交付不支持）
docker --version
docker compose version        # 需能正常输出版本号（Compose v2）
```

若提示未安装 `docker` 或 `docker compose`，按以下步骤安装（需要 root/sudo）：

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
# Debian 请把下一行中的 ubuntu 换成 debian，并确认 $(. /etc/os-release && echo "$VERSION_CODENAME") 存在
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker
sudo docker compose version
```

> 不想每次加 `sudo`：可执行 `sudo usermod -aG docker "$USER"` 后重新登录。**注意：`docker` 组
> 等价于宿主机 root 权限**，仅把完全可信的管理员账号加入该组。

<a id="k-sec-2"></a>
## 2. 独立部署目录与两个不同的随机密钥

**不要**在旧 mihomo/metacubexd 的 Compose 目录里直接运行，也不要覆盖旧的 `compose.yaml`、
`.env` 或数据卷。新建专用目录 `/opt/metacubexd-k`：

```bash
sudo mkdir -p /opt/metacubexd-k
sudo chown "$(id -u):$(id -g)" /opt/metacubexd-k
cd /opt/metacubexd-k
```

获取 `compose.k.yaml`（**以下任一路径在文件已存在时都会拒绝覆盖**，保护你自己改过的部署文件）：

- 路径 1：若仓库公开，直接下载 `k/stable` 分支原始文件：

```bash
set -euo pipefail
if [ -e compose.k.yaml ]; then
  echo "compose.k.yaml 已存在，拒绝覆盖（如需重新下载请先自行备份改名）" >&2
  exit 1
fi
curl -fsSL https://raw.githubusercontent.com/kyndexx/metacubexd-k/k/stable/apps/server/compose.k.yaml -o compose.k.yaml.part
mv compose.k.yaml.part compose.k.yaml
```

- 路径 2：若 Fork 为私有仓库导致匿名 `raw` 返回 404，二选一（凭据不落文件；克隆只进 `mktemp -d` 新建的系统临时目录，**绝不碰当前目录下的同名 `_src` 或已有目录**）：

```bash
set -euo pipefail
if [ -e compose.k.yaml ]; then
  echo "compose.k.yaml 已存在，拒绝覆盖" >&2
  exit 1
fi
# 方式 A：已配置 git 凭据/SSH 时浅克隆到 mktemp 独立临时目录后只复制目标文件
TMP_SRC="$(mktemp -d "${TMPDIR:-/tmp}/mekd-src.XXXXXX")"
cleanup_src() {
  case "$TMP_SRC" in
    "${TMPDIR:-/tmp}"/mekd-src.*) rm -rf -- "$TMP_SRC" ;;
  esac
}
trap cleanup_src EXIT
git clone --depth 1 --branch k/stable https://github.com/kyndexx/metacubexd-k.git "$TMP_SRC"
test -f "$TMP_SRC/apps/server/compose.k.yaml"
cp "$TMP_SRC/apps/server/compose.k.yaml" ./compose.k.yaml.part
mv ./compose.k.yaml.part ./compose.k.yaml
trap - EXIT
cleanup_src
```

方式 B（已安装并登录 GitHub CLI `gh auth login` 时，**单独执行下面这一块**，不要与上面方式 A 连跑）：

```bash
set -euo pipefail
if [ -e compose.k.yaml ]; then
  echo "compose.k.yaml 已存在，拒绝覆盖" >&2
  exit 1
fi
gh api -H 'Accept: application/vnd.github.raw' \
  'repos/kyndexx/metacubexd-k/contents/apps/server/compose.k.yaml?ref=k/stable' > compose.k.yaml.part
mv compose.k.yaml.part compose.k.yaml
```

**生成两个互不相同的随机密钥**并写入仅本人可读的 `.env`（**`.env` 已存在时直接拒绝覆盖**，不在终端打印密钥；优先 `openssl`，缺失时自动改用 `/dev/urandom`+`od`；有限次去重比较 + 64 位 hex 自检，绝不会死循环）：

```bash
set -euo pipefail
umask 077
if [ -e .env ]; then
  echo ".env 已存在，拒绝覆盖（如需更换密钥请先自行备份移走，并知悉改密会重启生效）" >&2
  exit 1
fi
if command -v openssl >/dev/null 2>&1; then
  gen_secret() { openssl rand -hex 32; }
else
  gen_secret() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
fi
A="$(gen_secret)"
B="$(gen_secret)"
printf '%s' "$A" | grep -Eq '^[0-9a-f]{64}$' || { echo "随机数 A 生成格式异常，已中止" >&2; exit 1; }
n=0
while [ "$B" = "$A" ] && [ "$n" -lt 10 ]; do
  B="$(gen_secret)"
  n=$((n + 1))
done
printf '%s' "$B" | grep -Eq '^[0-9a-f]{64}$' || { echo "随机数 B 生成格式异常，已中止" >&2; exit 1; }
if [ "$A" = "$B" ]; then
  echo "两次随机密钥仍相同（异常随机源），已中止且不写入 .env" >&2
  exit 1
fi
{
  printf 'CONTROL_TOKEN=%s\n' "$A"
  printf 'CLASH_SECRET=%s\n' "$B"
  printf 'DEFAULT_BACKEND_URL=http://127.0.0.1:19090\n'
} > .env.tmp
mv .env.tmp .env
chmod 600 .env
unset A B
ls -l .env   # 确认权限为 -rw------- (600)
```

- `CONTROL_TOKEN`：管理面板的 Agent 控制 API（`/api/control/**`）令牌。
- `CLASH_SECRET`：Concord K 的 Clash API（`19090`）密码（面板连接后端时在 **Secret** 里填它）。
- **两者必须不同、必须随机强密码**，不能用 `change-me-*` 或空值。仓库内 `compose.k.yaml` 使用
  `${CONTROL_TOKEN:?...}` 和 `${CLASH_SECRET:?...}`：**未设置或为空时 `docker compose config`
  直接报错退出**，不会带着空密码启动，镜像内也不内置任何默认密钥。
- `compose.k.yaml` **不使用 `env_file:`**，只通过 `environment:` 传入明确列出的变量。因此即使
  宿主机 shell 里有 `GITHUB_TOKEN`，**也不会**被传进容器（见第 4 节安全说明）。请勿自行在
  `environment:` 中补加 `GITHUB_TOKEN`。

离线预检 Compose 语法与变量（不拉取镜像、不启动容器）：

```bash
set -a; . ./.env; set +a
docker compose -f compose.k.yaml config --quiet && echo "compose OK"
set +a
```

<a id="k-sec-3"></a>
## 3. GHCR 拉取：公开匿名拉取与私有包只读登录

- **包已公开（public）**：**无需登录**即可直接拉取：

  ```bash
  docker compose -f compose.k.yaml pull
  ```

- **包为私有（private）**：需要能读该包的 GitHub 凭据登录 GHCR。请使用**仅具 `read:packages`
  权限**的令牌（推荐专用只读部署账号或 classic PAT，只勾选 `read:packages`，**不要**勾
  `write:packages` / `delete:packages` / `repo`，**不要**使用有发布写权限的 CI PAT）：

  ```bash
  read -r -s -p "GitHub 用户名: " GH_USER; echo
  read -r -s -p "只读 PAT（输入不回显）: " GH_PAT; echo
  printf '%s\n' "$GH_PAT" | docker login ghcr.io -u "$GH_USER" --password-stdin
  unset GH_PAT
  docker compose -f compose.k.yaml pull
  ```

  说明：
  - 用 `--password-stdin` 通过管道传入 PAT，避免 PAT 出现在命令行参数（`ps` 可见）或 shell 历史中。
  - 登录成功后，凭据会以 base64 形式保存在 `~/.docker/config.json`（请保证该文件权限为 `600`）。
  - **拉取后运行容器不需要保持 GHCR 登录**：`docker compose up -d`、`restart`、`stop`/`start`
    使用本地已拉取的镜像，不访问 registry。只有下次 `pull` 新镜像时才需要有效只读登录。如确认
    短期不再拉取镜像，可执行 `docker logout ghcr.io` 清除本地 registry 凭据。

<a id="k-sec-4"></a>
## 4. 启动、安全访问与 SSH 隧道

### 4.1 容器内监听与宿主机回环映射（为什么绝不能去掉 `127.0.0.1`）

源码事实：

- 面板与 Agent 服务（Nitro `node-server`）入口脚本只设置了 `PORT=${CONTROL_PORT:-8080}`，未设置
  `HOST`/`NITRO_HOST`，因此 Node `server.listen({ port, host: undefined })` 在**容器内监听通配地址**
  （`::`/`0.0.0.0`）的 `8080` 端口。Clash API 也被 Agent 强制写入 `external-controller:
  0.0.0.0:9090`（容器内 `9090`）。
- 把这两者限制在宿主机回环的**唯一边界是 `compose.k.yaml` 的 `ports:` 回环绑定**（以及防火墙）。
  一旦改成 `network_mode: host`、去掉 `ports` 前的 `127.0.0.1:`，或加上宽泛的转发规则，服务就会
  暴露到对应网卡上！
- **`CONTROL_TOKEN` 不是面板页面的访问控制**：服务端动态路由 `/config.js` 属于非 `/api/control`
  路径，**无需任何鉴权**即可读取，并会把 `CONTROL_TOKEN` 明文写入
  `window.__METACUBEXD_CONFIG__.controlToken`（仅带 `cache-control: no-store` 防缓存）。
  也就是说，**任何能访问 18080 的人都能直接取走 `CONTROL_TOKEN`**，进而调用全部控制接口、读取
  含 `CLASH_SECRET` 的内核状态、改配置、读订阅。同理，若配置了 `GITHUB_TOKEN`，它也会经
  `/config.js` 发给所有访客——所以本部署**禁止设置 `GITHUB_TOKEN`**。

默认宿主机端口（全部仅绑回环，bridge 网络，不占用旧环境的 `8080/9090/7890`）：

| 宿主机地址（TCP+UDP 均已绑定） | 容器内目标 | 实际用途与协议说明 |
| :--- | :--- | :--- |
| `127.0.0.1:18080` | `8080` | 面板静态页面、`/config.js`、`/api/control/**`（**走 TCP**；8080 无 UDP 服务） |
| `127.0.0.1:19090` | `9090` | Concord Clash REST API + WebSocket（**走 TCP**；9090 无 UDP 服务） |
| `127.0.0.1:17890` | `7890` | mixed 代理：HTTP 代理与 SOCKS5 TCP（走 `17890/tcp`）；UDP 说明见第 11 节限制 |

**`stop_grace_period: 30s`（优雅停机宽限期）**：Compose 默认给容器的停机宽限期只有 10 秒，本文件显式
设为 **30 秒**。收到 SIGTERM 后，tini 把信号转给 Node/Nitro，Nitro 的 `close` 钩子会停止调度器并调用
`supervisor.dispose()` 向 Concord 发送 SIGTERM；Concord 优雅退出时会落盘 `selected.bin` 和 fake-ip 缓存。
给足 30 秒可避免还在清理连接/写文件时被 Docker 过早升级为 SIGKILL（10 秒默认偏紧）。

启动并查看状态：

```bash
cd /opt/metacubexd-k
docker compose -f compose.k.yaml up -d
docker compose -f compose.k.yaml ps
docker inspect --format 'health={{.State.Health.Status}} image={{.Config.Image}}' metacubexd-k
docker volume inspect metacubexd-k-data --format 'volume={{.Name}} mount={{.Mountpoint}}'
```

### 4.2 安全访问：首选 SSH 隧道（本地电脑执行）

在**你自己的电脑**上开终端运行（保持窗口或进程常驻）：

```bash
# 转发面板与控制端口 18080、Clash API 端口 19090（均为远端 127.0.0.1）
ssh -N \
  -L 18080:127.0.0.1:18080 \
  -L 19090:127.0.0.1:19090 \
  user@SERVER_SSH_HOST

# 如需本机浏览器/系统临时把 HTTP/SOCKS-TCP 代理指向 127.0.0.1:17890 走服务器出口，可再加：
#   -L 17890:127.0.0.1:17890
# （注意：SSH -L 只转发 TCP，SOCKS5 UDP 不能靠它工作，见第 11 节。）
```

然后在本机浏览器打开 **`http://127.0.0.1:18080`**。

### 4.3 连接面板后端：主机名一致、外部端口正确（重要）

面板页面本身只是前端，浏览器会直接请求 Clash API（**不经过服务端反代**，支持 WebSocket）。
填写规则：

1. **主机名一致**：浏览器打开面板用什么主机名，Clash API 地址就用同一个主机名。
   - 用 `http://127.0.0.1:18080` 打开面板 → Clash API 填 **`http://127.0.0.1:19090`**（默认已预填）。
   - 若习惯用 `http://localhost:18080` 打开 → Clash API 填 **`http://localhost:19090`**，并把
     `.env` 里 `DEFAULT_BACKEND_URL` 改成 `http://localhost:19090`（改后 `up -d` 生效）。
   - 不要混用 `localhost` 面板 + `127.0.0.1` API（对浏览器是不同 origin，也容易触发私网访问/PNA 策略）。
2. **必须填宿主机外部映射端口 `19090`，不能填容器内部端口 `9090`**：
   - `9090` 是容器内监听端口，没有通过宿主机 `19090` 映射出去时，`127.0.0.1:9090` 在宿主机上指的
     **不是**这个 K 容器。
   - **特别警告（老环境并存期）**：若旧 mihomo 服务正以 host 网络监听宿主机 `127.0.0.1:9090`，你在
     K 面板里误填 `http://127.0.0.1:9090` 并填了旧密码，会把面板**连到旧生产内核**并误操作线上配置！
3. **Secret 填 `CLASH_SECRET`**（不是 `CONTROL_TOKEN`）。查看本机 `.env` 中对应值：`grep CLASH_SECRET .env`。
4. 首次打开若无已保存后端，面板会对 `DEFAULT_BACKEND_URL` 做一次空 Secret 静默探测（因 `19090`
   有 `CLASH_SECRET` 保护会返回 401，显示未探测到后端属正常现象）。在连接表单里填好
   `http://127.0.0.1:19090` 和 `CLASH_SECRET`，点连接/保存即可进入面板。
5. **不要用 HTTPS 页面去连 HTTP 后端**：通过 `https://...` 公网域名打开面板会被浏览器混合内容
   （Mixed Content）策略拦截对 `http://...:19090` 的请求。回环 HTTP 面板 + 回环 HTTP API 没有这个问题。

### 4.4 可选：开放给局域网（不推荐，必须自行加防火墙）

默认不要开放。确需给内网其它设备使用时，直接编辑你在 `/opt/metacubexd-k/compose.k.yaml` 的**部署
副本**（不要用 Compose `override` 叠加 `ports` 列表，以免新旧映射合并规则造成混淆），把 `ports:`
列表**整体替换**为绑定服务器指定内网网卡 IP 的条目。**先把下面所有 `<LAN_IP>` 替换为你自己服务器的
内网网卡 IPv4 地址**（这里只用占位符，不预填任何固定私网地址；按需保留 TCP 即可）：

```yaml
    ports:
      - '<LAN_IP>:18080:8080/tcp'
      - '<LAN_IP>:19090:9090/tcp'
      - '<LAN_IP>:17890:7890/tcp'
      - '<LAN_IP>:17890:7890/udp'
```

同时把该目录 `.env` 里的 `DEFAULT_BACKEND_URL` 改为 `http://<你的内网IP>:19090`，然后执行
`docker compose -f compose.k.yaml up -d`。注意面板与 API 仍保持主机名一致：从其它机器浏览器打开
`http://<你的内网IP>:18080`，Clash API 也填 `http://<你的内网IP>:19090`（都已通过外部端口 `19090`
访问）。开放后务必做到：① 宿主机防火墙只放行可信内网网段访问 `18080`/`19090`，**绝不放行公网**
（记住 `/config.js` 会泄露 `CONTROL_TOKEN`）；② 代理端口 `17890` 对非本机开放时，配置
`authentication`（HTTP/SOCKS 用户密码）和 `lan-allowed-ips`；③ 代理的 `allow-lan: true` 设置见下一节。
更稳妥的公网/远程方案是在前面自建带认证的 HTTPS 反向代理（不属于本 Compose 默认交付），并在
`external-controller-cors` 中放行该 HTTPS origin。

**CORS 默认值**：Concord 未配置 `external-controller-cors` 时默认 `allow-origins: ['*']`、
`allow-private-network: true`，因此默认回环 origin 跨端口访问 `19090` 通常不会被 CORS 拦截。
如果订阅自带 `external-controller-cors` 限制了 `allow-origins` 导致浏览器报跨域错误（按 F12
Console 确认），把实际面板 origin 加入该列表（见 5.2–5.3 节持久化方法）。

---

<a id="k-sec-5"></a>
## 5. 首次配置、激活、`allow-lan` 与 provider 后置核验

### 5.1 首次启动的真实状态

- 全新卷里**没有** `active.yaml` 和任何 profile。`boot-kernel.ts` 在服务端启动时会自动启动内核：
  Agent 生成只含三行管理头部的 `active.yaml`（`external-controller`/`secret`/`mixed-port`），
  启动 `concord run`。此时内核可以处于 `running`，但**没有任何订阅节点/规则**（直连空配置）。
- 若你之后导入了订阅但**尚未点「激活」**，运行中的仍是初始配置，不是订阅配置。
- Concord 激活前校验非常严格：`concord -t -c <候选文件>` 不仅要求退出码 0，还解析 JSON
  `warnings`；任何 `warning` 级别条目，或 `proxy_quarantined`（节点被隔离丢弃）、`group_members_dropped`、
  `provider_emptied`、`listener_skipped` 等危险 code（即便标为 `info`）都会判为校验失败并返回
  **HTTP 400** 拒绝激活。这是防呆设计：宁可不激活，也不静默丢节点或策略。

### 5.2 `allow-lan`、监听与 Agent 强制覆写规则（先读懂再配）

Agent 每次启动/重启前都会重写 `/data/active.yaml`（源码 `injectClashConfig`）：

- 强制写入顶部：`external-controller: 0.0.0.0:<容器内 CLASH_API_PORT>`（本 Compose 固定容器内
  `9090`）、`secret: <CLASH_SECRET>`、`mixed-port: <容器内 MIXED_PORT>`（本 Compose 固定容器内
  `7890`）。订阅里的这三个顶层键会被剥掉。
- 订阅顶层 `port`/`socks-port`/`redir-port`/`tproxy-port` 若数值**恰好等于 `MIXED_PORT`（7890）**
  也会被剥掉；其它数值（如 `port: 7891`）以及 `dns.listen`、`listeners:` 不会被自动剥掉。
- bridge 网络有独立网络命名空间：容器内监听 `0.0.0.0` 的额外端口**不会**直接抢占宿主机端口，只有
  `ports:` 映射的端口才会占用宿主机端口；但未映射的监听你也无法从宿主机访问，反而可能因配置冲突、
  权限或 Geo/provider 问题导致校验/启动失败。**建议保持精简，不要开启无用的 `redir-port`、
  `tproxy-port`、`tun` 或额外 `listeners`。**
- **`allow-lan` 必须设为 `true` 才能让 Docker 映射出来的 `17890` 代理端口正常工作**（已核对
  Concord 源码）：
  - Concord 的 `allow-lan` 默认 `false`，此时 mixed/socks/http 监听只绑定**容器内的 `127.0.0.1`**。
  - Docker bridge 端口映射把宿主机连接转发到**容器网桥 IP**（不是容器回环 `127.0.0.1`），因此
    `allow-lan: false` 时从宿主机 `127.0.0.1:17890` 连接会被拒绝（面板和 `19090` 仍正常，因为它们
    不依赖 `allow-lan`，但代理端口 `17890` 不通）！
  - 设为 `allow-lan: true` 后 `bind-address` 默认 `*` 即监听容器内通配地址，Docker 回环映射即可接通。
    **宿主机 `ports` 仍只绑 `127.0.0.1`**，所以只要你不改宿主机端口绑定，代理依然不会对局域网/公网开放。
  - 也可顺手在 overlay 里限制来源白名单 `lan-allowed-ips`（如只允许容器网桥和回环段）作为纵深防御。
- **持久化位置**：`PATCH /configs`（面板部分开关）在线改 `allow-lan` 只改当前内核内存状态，**不会**
  写回 profile，重启后会被 `active.yaml` 覆盖。请通过 **合并覆盖（merge overlay）**、profile 内容或
  `PUT /api/control/config/section` 持久化。

### 5.3 方式 A：在面板完成首次导入与激活（推荐）

以下中文按钮名来自 `packages/ui` 简体中文语言文件（切英文界面时对应 `Profiles`/`Import`/`Activate`）：

1. 用第 4.2–4.3 节方式打开 `http://127.0.0.1:18080` 并用 `http://127.0.0.1:19090` + `CLASH_SECRET` 连上后端。
2. 先建代理可达覆盖层：进入左侧「**配置文件**」（Profiles）。在「**合并覆盖**」区域点「**新建合并覆盖**」，
   名称填 `k-lan-merge`，创建后点「编辑」填入并保存（默认「已启用」）：
   ```yaml
   allow-lan: true
   # 若订阅限制了 CORS，可同时加上你实际使用的面板 origin：
   # external-controller-cors:
   #   allow-origins: ['http://127.0.0.1:18080']
   #   allow-private-network: true
   ```
   合并规则为深合并：overlay 的 `allow-lan: true` 覆盖订阅同名标量，`tun: {enable: false}` 这类嵌套
   写法只覆盖 `tun.enable` 而保留 `tun` 其它字段。
3. 回到基础配置列表，点「**从 URL 导入**」（支持链接、文件或剪贴板），粘贴订阅 URL，**建议显式填写
   名称**（源码在名称为空时会把完整 URL 当名称显示在列表里，订阅 token 容易在截图时外泄）。导入
   请求由服务端以 `User-Agent: clash.meta` 拉取（超时 30 秒）。
4. （可选，12h 自动更新）在刚导入的远程配置的「**自动更新**」下拉框选择「**12 小时**」。
   **新导入的远程订阅默认未设置 `updateInterval`（等同 0 = 关闭自动更新）**，不会自动定时刷新。
   可选预设为 `0/30/60/360/720/1440` 分钟（720 分钟 = 12 小时）。
5. 点该基础配置的「**激活**」。服务端流程为：组合 base + 已启用合并覆盖 + script → 独立 `concord -t`
   校验（含危险 warning 检查）→ 把旧 `active.yaml` 备份为 `active.yaml.bak`、原子写入新
   `active.yaml` 并把 `state.json` 的 `activeId` 设为该配置 → 重启内核并轮询 `/version`。
   - 若校验失败：返回 400，原运行配置和内核进程**完全不动**。
   - 若校验通过但重启后未能在 10 秒启动超时内进入 `running`：自动恢复原 `active.yaml`/`active.yaml.bak`/
     `state.json` 快照并重启回旧配置（`restoreActiveSnapshot` 会一并恢复 `state.json`）。
   - 注意：首次含 GEO 数据下载的校验超时上限为 **300 秒**（5 分钟），第一次激活请耐心等待，不要连续狂点。
6. 激活后检查策略组与节点非空，按需选组/测速，然后做第 5.5 节的 **provider 后置核验** 和第 5.6 节
   代理冒烟。之后在「配置文件」里对远程订阅手动点「刷新」前请先看 5.4 节的刷新语义说明。

### 5.4 方式 B：纯命令行 API 导入与激活（无需浏览器）

先说明「刷新」与「刷新并应用」的区别（源码已核实）：

- `POST /api/control/profiles/:id/refresh`（面板「刷新」按钮）**只**重新拉取并覆盖存储的订阅底稿
  `profiles/<id>.yaml` 和用量/`updatedAt`，**不重启内核、不改变当前运行的 `active.yaml`**。
- `POST /api/control/profiles/:id/refresh-and-activate`（面板「刷新并应用」按钮）先刷新底稿，再执行
  完整激活流程（组合、校验、重启，失败回滚 `active.yaml`/`state.json`，但底稿已更新，见第 10 节）。
- 12h 定时调度器对激活中的远程配置会自动执行 refresh + 应用；对非激活远程配置只更新存储。

下面是一段可直接复制运行的 Python 3 脚本（Ubuntu/Debian 一般自带 `python3`，最小化系统若没有可
`sudo apt-get install -y python3`；脚本幂等可重复运行；订阅 URL 通过隐藏输入读取，不进入 shell
历史或命令行参数）：

```bash
cd /opt/metacubexd-k
set -a; . ./.env; set +a
python3 - <<'PY'
import getpass, json, os, urllib.request

BASE = 'http://127.0.0.1:18080'
TOKEN = os.environ.get('CONTROL_TOKEN', '')
assert TOKEN, 'CONTROL_TOKEN missing'

def call(method, path, body=None):
    data = None if body is None else json.dumps(body).encode('utf-8')
    headers = {'Authorization': 'Bearer ' + TOKEN}
    if data is not None:
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    # 激活校验超时上限 300s，客户端给 360s 余量避免服务端仍在回滚时客户端先断开
    with urllib.request.urlopen(req, timeout=360) as resp:
        raw = resp.read().decode('utf-8')
        return json.loads(raw) if raw else None

assert call('GET', '/api/control/health').get('ok') is True

profiles = call('GET', '/api/control/profiles')
merge = next((p for p in profiles if p['type'] == 'merge' and p['name'] == 'k-lan-merge'), None)
if merge is None:
    call('POST', '/api/control/profiles', {
        'name': 'k-lan-merge', 'type': 'merge', 'content': 'allow-lan: true\n',
    })

sub_url = getpass.getpass('订阅 URL（输入不回显）: ').strip()
if not sub_url:
    raise SystemExit('empty subscription URL')
profiles = call('GET', '/api/control/profiles')
meta = next((p for p in profiles if p['type'] == 'remote' and p['name'] == 'sub-main'), None)
if meta is None:
    meta = call('POST', '/api/control/profiles/import', {'name': 'sub-main', 'url': sub_url})
else:
    call('POST', f"/api/control/profiles/{meta['id']}/refresh")

# 12h 自动更新（分钟；0 为关闭）。设置后 updatedAt 会刷新为当前时间。
meta = call('PUT', f"/api/control/profiles/{meta['id']}", {'updateInterval': 720})
state = call('POST', f"/api/control/profiles/{meta['id']}/activate")
print('kernel:', state.get('status'), 'version:', state.get('version'), 'pid:', state.get('pid'))
assert state.get('status') == 'running', f"kernel not running: {state.get('lastError')}"
PY
```

也可以在激活后用「配置段落」接口修改当前激活配置的顶层键（先校验、成功才提交并重启、失败自动
回滚；对 `remote` 类型会写入受管 merge 覆盖层，不怕下次订阅刷新冲掉，见 `profiles.ts`）：

```bash
# 例如确保 allow-lan 为 true（需已有激活配置，否则接口返回 409 no active profile）：
curl -fsS -X PUT http://127.0.0.1:18080/api/control/config/section \
  -H "Authorization: Bearer $CONTROL_TOKEN" -H 'Content-Type: application/json' \
  -d '{"key":"allow-lan","value":true}'
set +a
```

### 5.5 provider 后置核验（激活返回 running 还不够）

Agent 的 `running` 只代表内核 `/version` 在 10 秒内用 Bearer 密码应答成功。远程 `proxy-providers`
和 `rule-providers` 可能有缓存、异步加载或后台拉取失败；必须再用 **`CLASH_SECRET`** 在宿主机
**`127.0.0.1:19090`**（不是 `18080` 的 `CONTROL_TOKEN`）核验 provider 实际成员数：

```bash
cd /opt/metacubexd-k
set -a; . ./.env; set +a
python3 - <<'PY'
import json, os, urllib.parse, urllib.request, urllib.error

CLASH = 'http://127.0.0.1:19090'
H = {'Authorization': 'Bearer ' + os.environ['CLASH_SECRET']}

def req(method, path, timeout=120):
    r = urllib.request.Request(CLASH + path, method=method, headers=H)
    with urllib.request.urlopen(r, timeout=timeout) as resp:
        b = resp.read().decode('utf-8')
        return resp.status, (json.loads(b) if b else None)

status, ver = req('GET', '/version')
print('Clash /version:', status, ver)
assert status == 200 and ver.get('version')

_, data = req('GET', '/providers/proxies')
providers = (data or {}).get('providers', {})
for name, info in sorted(providers.items()):
    if name == 'default':
        continue
    n = len(info.get('proxies') or [])
    print(f"provider {name}: vehicle={info.get('vehicleType')} nodes={n} updatedAt={info.get('updatedAt')}")
    if n == 0:
        print(f"  [警告] {name} 当前成员数为 0，请检查订阅/provider 上游！")

# 如需强制重新拉取 HTTP provider（取消下一行注释）：
#   PUT /providers/proxies/<名称> 成功返回 204，上游失败返回 503（urllib 会抛 HTTPError）。
#   切勿用 PUT /providers/proxies/default 验证：Concord 对 default 固定返回 204 空操作。
# for name, info in providers.items():
#     if name == 'default' or info.get('vehicleType') != 'HTTP':
#         continue
#     q = urllib.parse.quote(name, safe='')
#     print('refresh', name, req('PUT', f'/providers/proxies/{q}')[0])

# 规则 provider 同理：GET /providers/rules；PUT /providers/rules/<名称>（204/503）。
# 触发某 provider 延迟健康检查：GET /providers/proxies/<名称>/healthcheck（返回 204 表示已受理，
# 不代表每个节点延迟都达标；随后用 GET /proxies 看策略组 now 与历史延迟，或面板测速确认）。
_, cfg = req('GET', '/proxies')
print('strategy groups:', sum(1 for k, v in (cfg.get('proxies') or {}).items() if v.get('type') in ('Selector', 'URLTest', 'Fallback', 'LoadBalance')))
PY
```

如果 `proxy-providers` 上游返回了不兼容节点（如超出 Concord 支持范围），`concord -t` 可能以
`proxy_quarantined` 危险 warning 拒绝激活（这是预期保护）；若激活后才更新出空 provider，需要
检查上游订阅或规则并手动回滚（见第 8 节）。

### 5.6 重启接口、在线修改与代理冒烟

- **重启内核走控制 API**：`POST http://127.0.0.1:18080/api/control/kernel/restart`
  （带 `Authorization: Bearer $CONTROL_TOKEN`）。它会停掉子进程并按当前 `/data/active.yaml`
  重新注入管理头后启动 `concord run`。
  - 不要用 Clash API `POST :19090/restart`：Concord 返回 **501**。
  - `/api/control/kernel/rollback` 和 `/api/control/kernel/recover` 的注意事项见 8.3 节。
- **`PATCH /configs`（面板常规开关）**：Concord 只支持在线修改白名单字段（`mode`、`log-level`、
  `ipv6`、`allow-lan`、`bind-address`、`lan-allowed-ips`、`lan-disallowed-ips`、`mixed-port`、
  `tcp-concurrent`、`find-process-mode` 等）；提交白名单外字段会整体返回 **400** 且不应用任何一项。
  在线 `PATCH` 只影响运行内存（重启内核后按 `active.yaml` 重新加载）。
- **`PUT /configs`**：Concord 只允许读取 home（`/data`）目录内的 `path` 并会写工作 `config.yaml`
  （它**不是** Agent 的 `active.yaml` 激活流程）；日常改配置请用面板 profile/section 接口，不要依赖
  `PUT /configs` 管理持久配置。
- **配置回滚保护下的恢复入口**（均带 `CONTROL_TOKEN`）：
  - `POST /api/control/kernel/rollback`：把 `active.yaml.bak` 复制回 `active.yaml` 并重启（无备份 404）——
    局限见 8.3 节。
  - `POST /api/control/kernel/recover`：仅当配置损坏到内核起不来时应急使用！它把原 `active.yaml`
    挪到 `.bak` 后写入**空内容**并清空 `state.json`（`activeId` 被清除，但 `profiles/` 下已导入的
    profile 文件和 `index.json` **不会被删**），重启成只含管理头的最小直连配置。恢复后必须重新
    对一个已知良好 profile 调 `/activate` 才会恢复节点。
- **代理冒烟（TCP）**（在服务器本机执行；确认 `allow-lan: true` 已生效）：

  ```bash
  curl -fsS --proxy http://127.0.0.1:17890 -o /dev/null -w 'proxy http_code=%{http_code}\n' https://example.com/
  # 通过控制 API 确认内核状态（不要把返回 JSON 原文外发，里面含 secret 字段）：
  curl -fsS -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:18080/api/control/kernel/status \
    | python3 -c 'import sys,json; d=json.load(sys.stdin); print({k:d.get(k) for k in ("status","pid","version","externalController","lastExitCode","lastError")})'
  ```

### 5.7 TUN 与 DNS 注意

- 本 Compose **没有**挂载 `/dev/net/tun`、没有 `NET_ADMIN`、不用 host 网络；控制 API 的 `tun` 管理也
  返回 404。请确保生效配置里 `tun.enable` 为 `false`（若订阅默认开启 TUN，在合并覆盖里加下面两行覆盖，
  深合并只改 `tun.enable` 而保留 `tun` 其它字段）：

  ```yaml
  tun:
    enable: false
  ```

  否则容器内创建 TUN 设备失败会导致启动失败。
- 若订阅配置了 `dns.listen`（如 `0.0.0.0:53`）或 `redir-port`/`tproxy-port`，它们在 bridge 容器内
  监听但未映射到宿主机；如与容器内其它监听冲突或初始化失败会导致启动报错。不需要的监听器用合并
  覆盖关掉或移除。

---

<a id="k-sec-6"></a>
## 6. 健康检查与鉴权

### 6.1 端点与凭据对照表（源码核实）

| 入口（默认宿主机回环地址） | 是否需要凭据 | 期望行为与含义 |
| :--- | :--- | :--- |
| `GET http://127.0.0.1:18080/api/control/health` | **公开** | 200 `{"ok":true}`。镜像 `HEALTHCHECK` 和 Compose `healthcheck` 都查它；**只证明面板/Agent HTTP 服务存活，不证明内核 running 或已激活订阅** |
| `GET http://127.0.0.1:18080/` 与静态资源 | **公开** | 面板 HTML/JS/CSS（SPA 路由如 `/proxies` 也返回 HTML） |
| `GET http://127.0.0.1:18080/config.js` | **公开** | 返回 `window.__METACUBEXD_CONFIG__`，含 `controlToken`（以及若设置的 `githubToken`），`cache-control: no-store`。**任何能访问 18080 的人都能拿到它** |
| `GET http://127.0.0.1:18080/api/control/info` | **`CONTROL_TOKEN`** | 外层 Nitro 中间件只放行 `/health`（内部 router 虽标 `/info` public，但外部请求先被中间件拦）：无/错 token → **401**；`CONTROL_TOKEN` 未配置 → **503**。带 token 返回 `features` 等 |
| 其它 `/api/control/**`（如 `/profiles`、`/kernel/status`、`/config`、`/kernel/logs`） | **`CONTROL_TOKEN`** | `Authorization: Bearer <CONTROL_TOKEN>`；SSE `/kernel/logs` 另支持 `?token=<CONTROL_TOKEN>`。无/错 token → **401**；未配置 token → **503**（fail closed） |
| `GET http://127.0.0.1:19090/version` 及 `/proxies`、`/configs`、`/providers/*`、WebSocket `/logs` 等 Clash API | **`CLASH_SECRET`** | `Authorization: Bearer <CLASH_SECRET>`。无/错 secret → **401**；正确 → **200**（`/version` 返回 `{"meta":true,"version":"v..."}`） |
| 代理 `http://127.0.0.1:17890`（及 SOCKS5） | 按配置 `authentication` | 默认配置未设 `authentication` 时只受 `allow-lan`/`lan-allowed-ips` 与宿主机回环绑定保护 |

自检命令（无需打印任何密钥）：

```bash
cd /opt/metacubexd-k
set -a; . ./.env; set +a
echo -n 'health (期望 200): '; curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18080/api/control/health
echo -n 'profiles 无 token (期望 401): '; curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18080/api/control/profiles
echo -n 'profiles 带 token (期望 200): '; curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:18080/api/control/profiles
echo -n 'info 带 token (期望 200): '; curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:18080/api/control/info
echo -n 'Clash /version 无 secret (期望 401): '; curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:19090/version
echo -n 'Clash /version 带 secret (期望 200): '; curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $CLASH_SECRET" http://127.0.0.1:19090/version
set +a
```

`features` 预期包含 `profiles`、`kernel-control`、`geo-assets`、`webdav-backup`、`runtime-config`、
`config-sections`、`visual-config-editor`，并在 `CONTROL_TOKEN` 非空时包含 `scheduled-webdav-backup`
（定时 WebDAV 备份是**默认关闭的 opt-in 功能**，未在面板保存计划前不会上传任何东西）。
不包含 `kernel-version`、`tun`、`system-proxy`。不要把订阅链接、节点密码、`controlToken`、
`CLASH_SECRET` 贴到 issue 或发给他人。

<a id="k-sec-7"></a>
## 7. 持久化、文件权限与独立备份

### 7.1 `/data` 里有什么

命名卷 **`metacubexd-k-data`**（Compose 里显式写死 `name: metacubexd-k-data`，不受目录名影响）挂载到
容器 `/data`（`DATA_DIR=/data`），同时 Concord 的 home（`-d`）也是 `/data`。内容包括：

- `active.yaml`：当前运行配置（每次启动被 Agent 覆写顶部 `external-controller`/`secret`/`mixed-port` 三行）。
- `active.yaml.bak`：上一次写入前的 `active.yaml` 快照（每次成功激活/写配置会被刷新覆盖，**只有一份**）。
- `config.yaml`：Concord `PUT /configs` 的工作配置文件（与 Agent 的 `active.yaml` 不是一回事）。
- `profiles/index.json`：profile 元数据列表（id、名称、类型、`url`、`updateInterval`、`updatedAt`、订阅用量等）。
- `profiles/state.json`：当前激活指针（`{"activeId": "..."}`）。
- `profiles/<uuid>.yaml`：各基础配置与合并覆盖的实际 YAML 底稿。
- `selected.bin`：策略组手动选择持久化（`concord run` 下 `profile.store-selected` 默认 `true`，按组名
  恢复成员仍存在的选择；若配置写了 `profile.store-selected: false` 则不读写）。
- `fake-ip.cache` / `fake-ip6.cache`（Concord 使用自己的 fake-ip 文件；**不是** mihomo 的 `cache.db`
  bbolt 格式——优雅停机时会保存，强制 SIGKILL/断电可能丢失最近约 5 分钟未落盘的映射），以及 provider
  下载缓存与 geo 数据文件。若启用了 MITM 还会有 `mitm/store.json` 等私有文件。
- `webdav-backup-schedule.json`：**仅当**你在面板配置并保存了定时 WebDAV 备份后生成（含 WebDAV 凭据，
  权限 `0600`）。WebDAV 备份恢复的是 profile 快照（远程 profile 恢复为本地快照），**不是 `/data` 卷
  或 Docker 环境的完整备份**。

### 7.2 文件权限与运行用户

- 镜像 Dockerfile 未指定 `USER`，容器默认以 root 运行。
- `docker-entrypoint.sh` 设置 `umask 077`，并在启动时把 `active.yaml`、`active.yaml.bak`、
  `config.yaml` 和 `profiles/*.yaml` 改为 `0600`，把 `profiles/` 目录改为 `0700`（不跟随符号链接、
  不改卷根目录 `/data` 权限）。`index.json`/`state.json` 由原子写入以 `0600` 创建。内核重写
  `active.yaml` 后也会显式 `chmod 600`。
- **可写性要求**：`/data` 必须可写，只读挂载会让 profile 写入失败、内核异常退出。宿主机查看卷路径用
  `docker volume inspect metacubexd-k-data --format '{{.Mountpoint}}'`（通常位于
  `/var/lib/docker/volumes/metacubexd-k-data/_data`），不要随意 chmod 卷根目录。

### 7.3 独立卷级备份与恢复（推荐在升级/迁移/手动回滚前做）

**任何两套服务都不得同时挂载同一个数据卷。** 以下用宿主机 root `tar` 直接备份卷目录，无需额外拉镜像：

```bash
set -euo pipefail
cd /opt/metacubexd-k
mkdir -p backups && chmod 700 backups
docker compose -f compose.k.yaml stop
MP="$(docker volume inspect metacubexd-k-data --format '{{.Mountpoint}}')"
BK="backups/data-$(date +%Y%m%d%H%M%S).tar"
sudo tar --numeric-owner -cpf "$BK" -C "$MP" .
sudo chown "$(id -u):$(id -g)" "$BK"
chmod 600 "$BK"
docker compose -f compose.k.yaml start
# 同时记录当前镜像引用与镜像 ID / digest，备份清单里写清楚：
docker inspect --format '{{.Config.Image}} {{.Image}}' metacubexd-k | tee "$BK.meta"
chmod 600 "$BK.meta"
```

从独立备份恢复（**恢复到新建命名卷，绝不移动/清空原卷或触碰 `/var/lib/docker/.../_data`**；先解到主机临时目录
核验内容，任何一步失败都会因 `set -e` 立即非 0 退出且**绝不会启动服务**）：

```bash
set -euo pipefail
umask 077
cd /opt/metacubexd-k

# 1) 先读取并核验备份文件与本地镜像 ID（失败立即退出，尚无任何 Docker 写操作）：
read -r -p '请输入备份 .tar 文件的完整路径: ' BK_FILE
test -n "$BK_FILE" && test -f "$BK_FILE" || { echo "备份文件不存在: $BK_FILE" >&2; exit 1; }
IMG_ID="$(docker inspect --format '{{.Image}}' metacubexd-k)"
test -n "$IMG_ID" || { echo "无法取得本地 K 镜像 ID" >&2; exit 1; }
docker image inspect "$IMG_ID" >/dev/null

# 2) 保持 K 容器停止（只 stop，不 start、不 up、不删卷）：
docker compose -f compose.k.yaml stop

# 3) 先解到新建的临时目录核验结构与必需文件，成功前不碰任何 Docker 卷：
STAGE="$(mktemp -d "$PWD/backups/.restore-stage.XXXXXX")"
cleanup_stage() {
  case "$STAGE" in
    "$PWD"/backups/.restore-stage.*) sudo rm -rf -- "$STAGE" ;;
  esac
}
trap cleanup_stage EXIT
sudo tar --numeric-owner -xpf "$BK_FILE" -C "$STAGE"
sudo test -d "$STAGE/profiles" || { echo "备份缺少 profiles/ 目录，拒绝恢复" >&2; exit 1; }
if ! sudo test -f "$STAGE/active.yaml" && ! sudo test -f "$STAGE/profiles/index.json"; then
  echo "备份既无 active.yaml 也无 profiles/index.json，拒绝恢复" >&2
  exit 1
fi

# 4) 创建全新独立卷（不覆盖任何已有卷），用本地已有 K 镜像（--pull=never 不联网）灌入并核验：
VOL_NEW="metacubexd-k-restore-$(date +%Y%m%d%H%M%S)"
test -z "$(docker volume ls -q --filter "name=^${VOL_NEW}$")" || { echo "卷名冲突: $VOL_NEW" >&2; exit 1; }
docker volume create "$VOL_NEW" >/dev/null
docker run --rm --pull=never --entrypoint sh \
  -v "$STAGE:/from:ro" -v "$VOL_NEW:/to" \
  "$IMG_ID" -c 'cp -a /from/. /to/ && test -d /to/profiles'
echo "已恢复并核验到新卷: $VOL_NEW （原卷 metacubexd-k-data 未做任何改动，服务当前仍为停止状态）"
```

恢复脚本成功退出后，**人工确认**再切换（脚本本身绝不替你启动容器）：

1. 编辑部署副本 `compose.k.yaml` 最底部 `volumes:` 中的 `name:`，把 `metacubexd-k-data` 改为上一步输出的
   新卷名（顶部 `metacubexd-k-data:` 这个 YAML 键名不要改）：
   ```yaml
   volumes:
     metacubexd-k-data:
       name: metacubexd-k-restore-替换为实际时间戳   # 用上一步实际输出的卷名替换整行值
   ```
2. 确认没有任何其它容器挂载 `VOL_NEW` 后执行 `docker compose -f compose.k.yaml up -d`，再按第 6、5.5、5.6
   节核验健康、`kernel/status` 为 `running`、激活配置、provider 成员数和代理请求。
3. 若新卷验证不通过：`docker compose -f compose.k.yaml stop`，把底部 `name:` 改回 `metacubexd-k-data`，
   再 `docker compose -f compose.k.yaml up -d` 即可**秒回原卷**（原卷一直没被改动）。
4. 新卷稳定运行一段时间并确认无需回退后，才可人工核对卷名并清理不再需要的测试新卷。

> **任何升级、回滚、切换操作都禁止执行 `docker compose down -v` 或 `docker volume rm metacubexd-k-data`！**
> 两套服务绝不同时挂载同一个卷。

<a id="k-sec-8"></a>
## 8. 升级与回滚

### 8.1 升级前的准备

1. 做第 7.3 节的**独立卷级备份**（不要只依赖自动生成的 `active.yaml.bak`）。
2. 记录当前镜像的固定版标签、本地镜像 ID 和 registry digest（区分本地镜像 ID `.Id` 与 registry
   manifest digest `.RepoDigests`）：

   ```bash
   docker inspect --format 'image={{.Config.Image}} image_id={{.Image}}' metacubexd-k
   docker image inspect ghcr.io/kyndexx/metacubexd-k:v1.280.2-k.1 --format 'id={{.Id}} repodigests={{json .RepoDigests}}'
   docker buildx imagetools inspect ghcr.io/kyndexx/metacubexd-k:v1.280.2-k.1 | grep -i digest || true
   ```

   把输出的 `sha256:...` 记到本机受保护的运维记录里（不含订阅/密码）。
3. 新版本固定版标签（例如 `v1.280.2-k.2`，`K.<N>` 跨上游版本也单调递增、绝不回退复用）必须来自
   `k-publish.yml` 已成功的发布记录。

### 8.2 升级到新的固定版

编辑 `/opt/metacubexd-k/compose.k.yaml` 中唯一的 `image:` 行，改为新的固定版标签，或最稳妥地写
digest 引用（两者选其一；**不要**写 `latest`，也不要把 `edge` 当生产固定版）：

```yaml
    image: ghcr.io/kyndexx/metacubexd-k:v1.280.2-k.2
    # 或者锁定已确认 digest：
    # image: ghcr.io/kyndexx/metacubexd-k@sha256:<已确认的64位digest>
```

然后执行：

```bash
cd /opt/metacubexd-k
set -a; . ./.env; set +a
docker compose -f compose.k.yaml config --quiet
set +a
docker compose -f compose.k.yaml pull        # 私有包需先按第 3 节 docker login
docker compose -f compose.k.yaml up -d       # 使用同一个 metacubexd-k-data 卷重建容器，不删除卷
docker compose -f compose.k.yaml ps
```

升级后复验（缺一不可）：
1. 容器 `healthy`，`GET /api/control/health` 200，无 token 访问 `/api/control/profiles` 为 401。
2. `kernel/status` 为 `running`、`/version`（带 `CLASH_SECRET`）200；内置 Concord 版本正常。
3. `/data` 持久化保留：`GET /api/control/profiles` 中激活配置 `active: true` 的 `id` 与升级前一致，
   合并覆盖仍在，手动选择的策略组仍指向原节点（或组内有效成员）。
4. Provider 后置核验（5.5 节）成员数符合预期，代理 TCP 冒烟（5.6 节）通过。

### 8.3 镜像回滚与配置回滚（含手动回滚必须独立备份的原因）

**镜像级回滚**（新版镜像有问题）：
- 若只是镜像问题且配置底稿兼容：把 `compose.k.yaml` 的 `image:` 改回升级前记录的**旧固定版标签**
  （如 `ghcr.io/kyndexx/metacubexd-k:v1.280.2-k.1`）或更精确的旧 **`@sha256:<旧digest>`**，然后执行
  `docker compose -f compose.k.yaml up -d`（镜像已在本地时无需 pull；若 tag 可能被重新拉取，先核对
  `docker image inspect` 的 `RepoDigests` 或直接用 digest 引用）。
- 若新版已改写了 profile 底稿/索引且旧版无法正常工作，或升级前状态不明确：在**容器停止**状态下按
  7.3 节把升级前的独立卷备份恢复到**新建命名卷**并核验后，在 `compose.k.yaml` 底部把卷 `name:` 切到该
  新卷（同时把 `image:` 指回旧镜像），再 `up -d`，保证 `active.yaml`、`profiles/index.json`、
  `profiles/state.json`、底稿 YAML 来自同一个一致快照（原卷不动，可立即回退）。

**配置级回滚**（镜像没变，只是订阅刷新或改配置改坏了）——优先顺序与源码陷阱说明：

1. **推荐：重新激活一个已知的良好 profile（或事先另存的本地快照 profile）**：
   `POST http://127.0.0.1:18080/api/control/profiles/<良好profile的id>/activate`（带 `CONTROL_TOKEN`）。
   它会先 `concord -t` 校验再写入，同时一致更新 `active.yaml`、`active.yaml.bak` 和 `state.json`
   的 `activeId`，返回的 `KernelState` 若 `status` 为 `running` 才代表成功。
   - 日常最佳实践：首次验收通过后，在面板对验收好的远程配置用「**复制**」（Duplicate，会生成本地
     `local` 类型快照 profile）保存一份「已验收快照」并**不要**给它开自动更新，出问题时一键激活它即可
     回到干净配置，不受上游订阅中途变更影响。
2. **谨慎使用 `POST /api/control/kernel/rollback`（`.bak` 回滚接口）**——源码核实有三个局限：
   - 它只把 `active.yaml.bak` 复制到 `active.yaml`，**不会更新 `state.json` 的 `activeId`，也不会刷新
     `active.yaml.bak`**。若你从配置 A 激活到了 B 再调它，`active.yaml` 变回 A，但 `state.json` 仍指向
     B（面板列表显示的 active 标志与实际文件不一致）；此后若 B 的 12h 定时刷新触发，`applyActiveRefresh`
     会按 `activeId == B` 重新组合 B 覆盖回去！
   - 它直接调用 `supervisor.restart()` 而不检查 `running`：即使内核重启失败进入 `errored`，接口仍可能
     返回 **HTTP 200**（body 里 `status: "errored"`）。调用后必须检查返回 JSON 的 `status == 'running'`，
     并核对 `GET /api/control/config/runtime` 内容确实是你期望的版本。
   - `.bak` 在每次成功激活时都会被覆盖，只能退回**上一次**激活，不能当多版本历史备份。
3. **`POST /api/control/kernel/recover`**：只在内核因 `active.yaml` 损坏完全起不来时应急清空当前激活
   （原配置先备份到 `.bak`，再写空 `active.yaml` 并清空 `state.json` 的 `activeId`；`profiles/` 底稿和
   `index.json` 保留）。调用后必须确认 `kernel/status` 为 `running`，再重新 `/activate` 一个已知良好
   的 profile 恢复代理配置。
4. **最彻底的配置回滚**：`docker compose -f compose.k.yaml stop` → 按 7.3 节把操作前的独立 `/data` 卷备份
   恢复到**新建卷**并核验 → 在 `compose.k.yaml` 底部把卷 `name:` 指向新卷后 `up -d`（失败可改回原卷
   `metacubexd-k-data` 再 `up -d`）。这也是我们要求**每次手动改配置/刷新/升级前先做独立备份**的原因：
   单靠 `.bak` 或单次 API 回滚无法覆盖底稿已变、`activeId` 不一致或元数据冲突的情况。

<a id="k-sec-9"></a>
## 9. 从老 host 网络 mihomo 环境迁移注意事项

典型旧环境（参考迁移预案特征，具体以你主机实际 Compose 为准）：`network_mode: host`、`container_name:
metacubexd`、旧命名卷（如 `metacubexd-data` 或 `<旧项目>_metacubexd-data`）、宿主机直接监听
`8080`（面板/控制）、`9090`（mihomo API）、`7890`（代理）、`./bin` 挂载或 `MIHOMO_BIN` 覆盖、旧订阅
12h 调度，可能有客户端通过宿主机网桥网关地址连接代理。

> **关于下文出现的网桥地址 `172.18.0.1`**：它**只是 Docker 默认 `bridge` 网关的常见示例，不是固定地址，
> 也不代表你机器的真实网关**。请先用下面命令查你本机实际网关 IP（记为 `<实际网关IP>`），再把下文示例中的
> `172.18.0.1` 替换为你的实际值：
>
> ```bash
> docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'
> ```

### 9.1 影子并行期（默认推荐：先并存验证，不碰旧服务）

`apps/server/compose.k.yaml` 默认就是为**与旧 host 环境并存**设计的：

| 维度 | 旧环境（典型） | K 默认 `compose.k.yaml` | 是否冲突 |
| :--- | :--- | :--- | :--- |
| Compose 项目名 | 旧目录名或自定义名 | 固定 `name: metacubexd-k` | 否 |
| 容器名 | `metacubexd` | `metacubexd-k` | 否 |
| 网络模式 | `network_mode: host` | bridge（独立命名空间） | 否 |
| 宿主机端口 | `8080` / `9090` / `7890`（含网关示例 `172.18.0.1:7890`，以实际网关为准） | `127.0.0.1` 的 `18080` / `19090` / `17890` | 否（预检确认即可） |
| 数据卷 | 旧卷 | 独立新卷 `metacubexd-k-data` | 否，绝不共写 |

操作与检查清单：

1. **端口预检（TCP 和 UDP 都查）**：
   `sudo ss -ltnup | grep -E ':(18080|19090|17890)\b' || echo "18080/19090/17890 空闲"`。
   被其它测试程序占用时先改测试端口映射，不要停陌生进程。
2. **严禁在并存期把 K 改成 `network_mode: host`**：host 模式下容器内 `8080/9090/7890` 会直接抢占/
   碰撞旧 mihomo 的端口（即使环境变量改 `CONTROL_PORT`，你订阅或 overlay 里的监听也可能撞），且
   失去 `127.0.0.1` 回环隔离。
3. **绝不复用旧环境变量覆盖和二进制挂载**：
   - `MIHOMO_BIN` 在 K 服务端代码中被明确忽略，不会切换内核；K 固定走 `CONCORD_BIN`（默认
     `/usr/local/bin/concord`）。
   - **严禁把旧的 `./bin:/usr/local/bin`（或挂载 mihomo 二进制到 `/usr/local/bin`）照抄进 K 的
     `volumes:`**：挂载目录到 `/usr/local/bin` 会**遮掉镜像内置的 `concord` 和 `libconcord_tsnet.so`**，
     导致内核根本无法启动！
   - `compose.k.yaml` 不用 `env_file:` 也不读取旧目录 `.env`；请在独立 `/opt/metacubexd-k` 目录用新的
     `.env`。旧 `GITHUB_TOKEN` 不要带进 K（会进 `/config.js`）。
4. **配置合并审查（迁移核对重点）**：
   - `external-controller`、`secret`、`mixed-port` 会被 Agent 强制改写为容器内 `0.0.0.0:9090`、
     `CLASH_SECRET`、`7890`（宿主机映射 `19090`、`17890`），不要指望订阅里的同名键保持原值。
   - 在面板「运行配置 / Kernel configuration file」或通过 `GET /api/control/config/runtime`（带
     `CONTROL_TOKEN`）检查合并后的 `active.yaml`：确认没有开启 `tun`、没有会导致冲突或不可达行为的
     `dns.listen` / `redir-port` / `tproxy-port` / 多余 `listeners`。bridge 下容器网络隔离了旧监听端口，
     但透明代理（`redir`/`tproxy`）依赖宿主机路由规则，在 bridge 映射模式下本来也不能直接沿用。
   - `type: leigod` 节点：Concord K 支持（TCP/UDP 由内核与配置处理，CI 隔离测试已用合成 `type: leigod`
     配置验证激活链路）。两个订阅/不同用途请分开建立独立 profile 验收，新测试 profile 不要覆盖旧记录。
5. **不要直接迁移旧 `cache.db` 或硬拷 `active.yaml`**：
   - Concord 的策略组选择存在 `/data/selected.bin`、fake-ip 存在 `fake-ip.cache`/`fake-ip6.cache`，
     不读取 mihomo 的 `cache.db` bbolt 状态。推荐在 K 面板/API **重新通过订阅 URL 或 YAML 导入**生成
     K 的 profile，再手动核对策略组选择（选择会持久化在 `selected.bin`，重建容器保留）。
   - 如需参考旧配置内容，在旧服务停机或只读副本上导出到主机受限权限文件（`chmod 600`），不要发给
     外部渠道或贴到 issue；**绝不让新旧两套容器同时挂载或读写同一个卷/目录**。
6. **代理入口地址差异（客户端与 Docker 网关访问重点）**：
   - 旧服务在 `network_mode: host` 下若监听 `0.0.0.0:7890`，内网机器、VPN 网段和 Docker 容器网关地址
     **`172.18.0.1:7890`** 都能连到它。
   - K 默认只发布在宿主机 `127.0.0.1:17890`：**其它机器和通过网桥网关示例 `172.18.0.1` 访问的容器都连不到
     `127.0.0.1:17890`**！影子期这是好事（不干扰现有渠道）。切换前必须明确决定：
     - **方案甲（改客户端配置，回滚最简单）**：客户端代理地址改为 `<服务器内网IP>:17890` 时，需把 K 的
       `17890` 映射改绑到服务器对应内网/实际网关接口 IP（例如 `'<实际网关IP>:17890:7890'` 供容器访问，
       或 `<LAN_IP>` 内网 IP 供局域网访问），保持 `allow-lan: true` 并配 `authentication`/`lan-allowed-ips`
       与防火墙。
     - **方案乙（K 接管旧端口 `7890`/`9090`/`8080`）**：客户端零改动，但**必须先停掉旧 host 服务让出
       端口**并移除 K 的 `127.0.0.1:18080` 等映射改为目标绑定（`9090` 若直接对外请保持强 `CLASH_SECRET`
       与防火墙限制；`8080` 切勿裸奔公网）。此时 K 与旧服务**不能同时运行**，回滚靠先停 K 再启旧。
7. **12h 观察后再切换**：影子期必须完成至少一次完整的 12h 定时刷新观察（第 10 节），并验证重启、
   选组保持、鉴权与代理请求后，再安排正式切换窗口。

### 9.2 正式切换与快速回滚老环境（维护窗口内执行）

**切换前保全（缺一不可）**：在**旧 Compose 所在目录**执行下面脚本。它会从正在运行的旧容器自动取值并赋值、
实际执行 2 参数 `docker tag` 并用 `inspect` 复核镜像 ID 一致（任一失败 `set -e` 立即中止，**不会继续进入切换**）：

```bash
set -euo pipefail
umask 077
# 1. 自动从运行中的旧容器取镜像引用与本地镜像 ID（无需手工猜变量）：
OLD_IMAGE_REF="$(docker inspect --format '{{.Config.Image}}' metacubexd)"
OLD_IMAGE_ID="$(docker inspect --format '{{.Image}}' metacubexd)"
test -n "$OLD_IMAGE_REF" && test -n "$OLD_IMAGE_ID"
docker image inspect "$OLD_IMAGE_ID" --format 'id={{.Id}} repodigests={{json .RepoDigests}}'

# 2. 给当前运行的旧本地镜像打本机回滚标签（两参数：源镜像ID + 目标标签），随后 inspect 核对 ID 完全一致：
docker tag "$OLD_IMAGE_ID" metacubexd-old:rollback-local
TAGGED_ID="$(docker image inspect metacubexd-old:rollback-local --format '{{.Id}}')"
test "$TAGGED_ID" = "$OLD_IMAGE_ID" || { echo "回滚标签镜像 ID 不一致" >&2; exit 1; }

# 3. 记录到 600 权限本地文件（仅含镜像引用与 ID/digest，不含密钥）：
REC_OLD="old-image-rollback-$(date +%Y%m%d%H%M%S).txt"
printf 'OLD_IMAGE_REF=%s\nOLD_IMAGE_ID=%s\nROLLBACK_TAG=metacubexd-old:rollback-local\n' \
  "$OLD_IMAGE_REF" "$OLD_IMAGE_ID" > "$REC_OLD"
chmod 600 "$REC_OLD"
echo "已固定本地回滚镜像 metacubexd-old:rollback-local -> $TAGGED_ID（记录在 $REC_OLD）"

# 4. 另行备份旧 Compose 文件、.env（权限 600 仅留主机受限目录）、旧二进制与旧卷数据，绝不删除原卷。
```

**切换步骤**：
1. 确认 K 的新配置、12h 观察、鉴权与备份均已完成；记录 K 的 `image` 固定版或 digest。
2. 若采用方案甲（只改客户端代理地址到 `17890`）：旧服务甚至可以继续保持停止备用，先确认新端口绑定，
   `docker compose -f compose.k.yaml up -d` 后逐个把业务渠道/客户端切到新地址并测试；全部验证通过前
   不删除旧容器和旧卷。
3. 若采用方案乙（K 接管 `8080/9090/7890`）：
   - 在旧 Compose 目录执行 `docker compose stop`（旧容器保留，`restart: unless-stopped` 对手动
     `stop` 不会自动拉起；若担心宿主机重启时 Docker 再次拉起旧容器抢端口，可在切换期执行不带 `-v` 的
     `docker compose down` 保留旧卷，或临时禁用其自启策略）。
   - 用 `sudo ss -ltnp` 确认宿主机 `8080/9090/7890` 已释放（包括旧网关绑定）。
   - 改好 K 的 `ports:`（去掉旧的 `127.0.0.1:18080/19090` 冲突映射或按需调整，确保不重复发布同一端口），
     执行 `docker compose -f compose.k.yaml up -d`。
4. 逐项验证：面板与 Clash API 鉴权、家庭内网、VPN、Docker 网关（你本机查到的实际网关 IP，示例 `172.18.0.1`）访问、全部业务渠道
   的 TCP 请求、策略组选择和重启保持。**不能保证已有长连接不中断**（切换与内核重启会断开现有连接）。

**回滚老环境**（任一关键项失败立即执行）：
1. 停 K 让出端口：`docker compose -f compose.k.yaml stop`（**不要加 `-v`**；若改过 K 的 `ports` 或
   卷挂载先恢复/确认不占用旧端口）。
2. 先核验本机回滚镜像仍在且 ID 与切换前 `old-image-rollback-*.txt` 中记录的 `OLD_IMAGE_ID` 一致：
   ```bash
   cat old-image-rollback-*.txt
   docker image inspect metacubexd-old:rollback-local --format '{{.Id}}'
   ```
   一致后，把旧 Compose 的 `image:` 改为 `metacubexd-old:rollback-local`（或直接用记录中的旧镜像 ID
   `sha256:...`），用原 `.env`、原卷启动且**禁止联网拉取覆盖本地镜像**：
   `docker compose up -d --no-build --pull never`（`--pull never` 强制只用本地镜像；切勿盲目 `pull` 旧 `latest`）。
3. 复验 `8080/9090/7890` 监听与实际网桥网关的 `:7890`（网关示例 `172.18.0.1`，以本机实测为准）、未授权 401、授权 `/version` 200、真实代理请求和各业务渠道。
4. 复盘期间两套服务各自用自己的卷；确认旧环境稳定前不删任何 K 备份或旧备份。

---

<a id="k-sec-10"></a>
## 10. 12 小时自动刷新机制与 12h 检查

### 10.1 调度器与底稿更新机制（逐行核对 `scheduler.ts` / `profiles.ts` / `refresh-apply.ts`）

- **何时检查**：`boot-kernel.ts` 启动时调用 `scheduler.start()`；每 **60 秒** tick 一次。只对
  `type === 'remote'` 的 profile 生效；`updateInterval`（分钟）为空或 `<= 0` 时跳过（关闭自动更新）。
- **到期条件**：`Date.now() - meta.updatedAt >= updateInterval * 60_000`。满足后立刻在当前 tick 执行，
  不需要等整点（因此到期触发点在预计时刻后的 **0~60 秒** 内开始，外加订阅下载与校验耗时）。
- **`updatedAt` 什么时候变**（毫秒时间戳）：
  - 导入成功时、手动或自动 `refresh` **拉取并写入底稿成功时**；
  - `PUT /profiles/:id` 修改 `name`/`content`/`enabled`/`updateInterval` 任意一项时（会把 `updatedAt`
    刷为当前时间——所以你刚把自动更新改成 12h，下一次自动刷新就在**这次设置之后约 12 小时**）。
  - 仅切换激活（`activate`）不改远程 profile 的 `updatedAt`。
- **执行顺序与「失败刷新后底稿可能已更新」（重点）**：
  - 调度器与 `refresh-and-activate` 都是**先 `profiles.refresh(id)`，再尝试应用到运行配置**。
  - `refresh` 一旦拉到 HTTP 200 响应就会把**新 YAML 写入磁盘底稿 `profiles/<id>.yaml`**，更新
    `index.json` 里的 `updatedAt`（并尝试 compose 以更新 `editorStatus` 为 `clean` 或 `conflicted`），
    **这一步发生在激活前校验之前**。
  - 因此若随后 `applyActiveRefresh` 的组合/`concord -t` 危险 warning 校验失败：
    - **运行中的配置不变**：`active.yaml` 仍是旧内容，内核进程不重启（仍是原 pid，继续跑旧配置）。
    - **但磁盘底稿已经变了**：`profiles/<id>.yaml` 已是新拉取的订阅内容，`updatedAt` 已变成刚才的时间，
      `state.json` 的 `activeId` 不变（仍是该 profile）。
    - **后果 1（手动操作注意）**：此时你在面板看到该订阅卡片时间是「刚刚更新」，但代理跑的还是旧配置；
      如果手动去点「激活」，服务端会拿**已更新的这份底稿**重新组合校验——校验仍不过就再次 400 拒绝，
      底稿也不会因此退回旧版。这就是为什么平时要保留第 8.3 节说的「已验收快照」profile 和独立备份。
    - **后果 2（自动重试间隔注意）**：虽然 `scheduler.ts` 在 `apply` 抛错时也记录了失败退避（`retryAt`），
      但 tick 里先判断 `now - updatedAt < interval*60000` 再判断 `failure.retryAt`：由于底稿刚刷新成功、
      `updatedAt` 已是现在，后续 tick 会在间隔判断处直接 `continue`，**不会在 5 分钟后提前重试**，而是
      等到下一个完整 12h 间隔到期再拉！
  - 如果是 `refresh` **拉取本身失败**（DNS/超时 30 秒/上游返回非 2xx）：底稿 `profiles/<id>.yaml`
    与 `updatedAt` **都不会被改**（`updatedAt` 保持过期状态），这时内存失败计数生效，按
    **`[5, 15, 60]` 分钟**退避重试（第 1 次失败后等 5 分钟、第 2 次 15 分钟、第 3 次起 60 分钟，且每次
    等待不超过 `updateInterval` 本身）。退避计数**只存在内存里**：容器/服务进程重启后计数清零，重启
    后若 `updatedAt` 仍过期会立即重试一次再重新退避。
- **成功应用时对运行状态的影响**：
  - 非当前激活的远程 profile：刷新成功后只更新存储，不重启内核。
  - 当前激活的远程 profile（`activeId == id`）：`applyActiveRefresh` 在服务端事务锁内重读 `activeId`
    （若期间你手动切换到了别的 profile 则放弃本次覆盖）、重新 compose、独立校验；校验通过且未被并发
    修改就写入 `active.yaml` 并调用 `restartChecked` 重启内核。**只要刷新并成功 apply，即便新旧 YAML
    文本恰好没变也会执行一次内核重启**（`pid`/`startedAt` 更新，活动连接短暂中断）——这是预期行为，
    不要在 12h 检查时把这次重启误判为异常崩溃！
  - 若重启后内核没进入 `running`：自动恢复快照（`active.yaml`、`.bak`、`state.json`）并重启回旧配置；
    恢复成功则旧配置继续跑，底稿仍是新拉取的版本。若连续回滚也失败会在内部错误信息中体现（注意看
    `kernel/status` 的 `status`/`lastError`，不要只看面板是否打得开）。

**关于日志（重要事实）**：
- `docker logs` / `docker compose logs` 里能看到的是 Nitro 服务端自身的 console 输出，例如启动时的
  `[kernel] starting bundled Concord K on boot…`、`[kernel] running (pid ...)`、`[profiles] auto-update
  scheduler started`。**Concord 子进程的 stdout/stderr 不会直接打印到容器 stdout/stderr**，而是被
  Agent 捕获通过 SSE `/api/control/kernel/logs`（面板内核日志视图）推送。
- 定时调度器在服务端创建时**没有传 `onResult` 回调**（`index.ts`），因此调度刷新成功/失败本身**不会**
  写一条专用日志到 `docker logs`！验证 12h 刷新是否发生必须查 **`GET /api/control/profiles` 的
  `updatedAt`**、`GET /api/control/kernel/status` 的 `pid`/`startedAt` 和 `active.yaml`/运行配置变化，
  而不能只靠 `grep docker logs`。
- Clash 规则匹配与代理连接日志走 `19090` 的 Clash API `/logs` WebSocket（面板「日志」页）。任何内核
  日志都可能包含目标域名/IP，排查时本地查看，勿随意外发。

### 10.2 12h 检查操作清单（影子验收必做）

**1）开启 12h 并指定要观察的远程配置 ID**（先在面板选「12 小时」，或用下面 API 设置）：

```bash
cd /opt/metacubexd-k
set -a; . ./.env; set +a
# 先列出各 profile 的 id/type/active/updateInterval/name，再 export 要观察的远程 profile id：
curl -fsS -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:18080/api/control/profiles \
  | python3 -c 'import sys,json; [print(p["id"], p["type"], p.get("active"), p.get("updateInterval"), p.get("name")) for p in json.load(sys.stdin)]'
export PROF_ID='替换为上面查到的远程profile-id'
# 设置 12h（分钟）：
curl -fsS -X PUT "http://127.0.0.1:18080/api/control/profiles/$PROF_ID" \
  -H "Authorization: Bearer $CONTROL_TOKEN" -H 'Content-Type: application/json' \
  -d '{"updateInterval":720}' > /dev/null
```

**2）记录基线 `T0` 与下次到期时间**：先把响应写入 600 权限临时文件再交给 Python 文件参数解析（避免
`curl | python - <<EOF` 管道 stdin 被 heredoc 抢占的 shell 陷阱）；结果写入本地 600 权限记录文件：

```bash
mkdir -p checks && chmod 700 checks
umask 077
TMP_JSON="$(mktemp checks/.profiles.XXXXXX)"
REC="$PWD/checks/12h-baseline-$(date +%Y%m%d%H%M%S).log"
curl -fsS -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:18080/api/control/profiles > "$TMP_JSON"
date -u +T0=%Y-%m-%dT%H:%M:%SZ | tee "$REC"
PROF_ID="$PROF_ID" TMP_JSON="$TMP_JSON" python3 - "$TMP_JSON" <<'PY' | tee -a "$REC"
import datetime, json, os, sys
data = json.load(open(sys.argv[1], encoding='utf-8'))
for p in data:
    if p['id'] == os.environ['PROF_ID']:
        ua = p.get('updatedAt', 0)
        iv = p.get('updateInterval') or 0
        due = datetime.datetime.fromtimestamp((ua + iv * 60000) / 1000, datetime.timezone.utc).isoformat()
        print(f"id={p['id']} type={p['type']} active={p.get('active')} interval={iv} editorStatus={p.get('editorStatus')} updatedAt={ua} nextDueUTC={due}")
PY
rm -f "$TMP_JSON"
curl -fsS -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:18080/api/control/kernel/status \
  | python3 -c 'import sys,json; d=json.load(sys.stdin); print("baseline kernel:", {k:d.get(k) for k in ("status","pid","startedAt","version")})' \
  | tee -a "$REC"
```

（上面 `python3 - "$TMP_JSON" <<'PY'` 中 `-` 表示 Python 脚本本身从 heredoc stdin 读取，`sys.argv[1]`
才是 JSON 文件路径，两者互不抢占 stdin。）

**3）可选：每分钟只读巡检**。执行下面命令会在当前目录生成 `monitor-12h.sh` 并做语法检查；它只把内核
状态码/pid 与 `updatedAt`/`updateInterval` 写入本机 600 权限文件（不记录 secret、订阅 URL、节点名或密码）：

```bash
cat > monitor-12h.sh <<'SH'
#!/usr/bin/env bash
# 用法：CONTROL_TOKEN=... PROF_ID=... OUT=/opt/metacubexd-k/checks/12h.log ./monitor-12h.sh
set -u
: "${CONTROL_TOKEN:?}" "${PROF_ID:?}" "${OUT:?}"
umask 077
TMP_K="$(mktemp "${TMPDIR:-/tmp}/k-stat.XXXXXX")" || exit 1
TMP_P="$(mktemp "${TMPDIR:-/tmp}/k-prof.XXXXXX")" || { rm -f "$TMP_K"; exit 1; }
cleanup() { rm -f "$TMP_K" "$TMP_P"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
while true; do
  {
    date -u +%Y-%m-%dT%H:%M:%SZ
    if curl -fsS --max-time 10 -H "Authorization: Bearer $CONTROL_TOKEN" \
      http://127.0.0.1:18080/api/control/kernel/status > "$TMP_K" 2>/dev/null; then
      python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("kernel", d.get("status"), d.get("pid"), d.get("startedAt"))' "$TMP_K" || echo "kernel parse failed"
    else
      echo "kernel query failed"
    fi
    if curl -fsS --max-time 10 -H "Authorization: Bearer $CONTROL_TOKEN" \
      http://127.0.0.1:18080/api/control/profiles > "$TMP_P" 2>/dev/null; then
      PROF_ID="$PROF_ID" python3 -c '
import json, os, sys
ps = json.load(open(sys.argv[1], encoding="utf-8"))
p = next((x for x in ps if x["id"] == os.environ["PROF_ID"]), {})
print("profile updatedAt=", p.get("updatedAt"), "interval=", p.get("updateInterval"), "active=", p.get("active"), "editorStatus=", p.get("editorStatus"))
' "$TMP_P" || echo "profile parse failed"
    else
      echo "profile query failed"
    fi
  } >> "$OUT" 2>&1
  sleep 60
done
SH
chmod 700 monitor-12h.sh
bash -n monitor-12h.sh && echo "monitor script syntax OK"
```

启动与结束（只 `kill` 自己记录到 pid 文件的进程）：

```bash
umask 077
touch checks/12h-monitor.log && chmod 600 checks/12h-monitor.log
CONTROL_TOKEN="$CONTROL_TOKEN" PROF_ID="$PROF_ID" OUT="$PWD/checks/12h-monitor.log" \
  nohup ./monitor-12h.sh >/dev/null 2>&1 &
MON_PID=$!
echo "$MON_PID" > checks/12h-monitor.pid
# 12h 观察完成后执行：kill "$(cat checks/12h-monitor.pid)"
```

**4）到期核对窗口**：在 `nextDueUTC` 之后（建议等 `T0 + 12h + 5 分钟` 再下结论，留足 tick 粒度、30 秒订阅
拉取超时与校验/重启时间）逐项核对：

- [ ] `updatedAt` 已推进到本次观察窗口内的新时间戳（证明发生了一次新的拉取，而不是凭内存印象）。
- [ ] 若它是当前激活配置：正常情况下 `kernel/status` 为 `running` 且 `pid`/`startedAt` 已更新（发生了
      预期内的一次应用重启）；若订阅返回内容触发危险 warning 或无法启动，`active.yaml` 应仍为/回滚为
      旧可用配置、内核仍为 `running`，但 `profiles/<id>.yaml` 底稿可能已更新（见 10.1）。
- [ ] 策略组手动选择保持（`GET http://127.0.0.1:19090/proxies` 带 `CLASH_SECRET` 查组 `now`），
      `selected.bin` 仍在 `/data` 中；容器 `docker compose -f compose.k.yaml restart` 后再验一次仍按
      `/data/active.yaml` 启动且选择保留。
- [ ] `GET /providers/proxies`（带 `CLASH_SECRET`）非 `default` provider 成员数符合预期，未异常清零。
- [ ] `17890` TCP 代理冒烟请求成功；本机三端口仍只绑 `127.0.0.1`
      （`sudo ss -ltnup | grep -E ':(18080|19090|17890)\b'`）。
- [ ] 权限未退化：`sudo ls -la "$(docker volume inspect metacubexd-k-data --format '{{.Mountpoint}}')"`
      与 `profiles/` 中配置为 `0600`/`0700`。
- [ ] 若到期后 `updatedAt` 没变：依次检查 `updateInterval` 是否被改回 0、类型是否 `remote`、上次拉取
      是否失败正处于 5/15/60 分钟退避、容器进程是否最近重启过、容器出网/DNS 与订阅上游状态。可在面板
      手动点一次「刷新」看结果：失败提示会给出 `Subscription provider returned HTTP <status>`（源码
      确保该消息只含 HTTP 状态码不含订阅 URL——仅本地查看，不要截图外泄域名信息）。

> 本节 12h 检查是部署方的影子环境自检流程。本交付在离线环境完成了配置与代码核验，**未代替你在真实
> 主机上跑满 12 小时，也不构成生产环境验收承诺**；未完成上述检查前请勿直接切换生产渠道。

---

<a id="k-sec-11"></a>
## 11. 已知限制与排障速查

### 11.1 SOCKS5 UDP：临时中继端口无法靠单个 `17890/udp` 映射解决（源码确认）

这是 bridge 单端口部署的真实协议限制，提前写明避免误判：

- SOCKS5 UDP ASSOCIATE 的流程是：客户端先通过 TCP 连到 `17890`（容器内 `7890`）发起 UDP ASSOCIATE，
  服务端回复一个 `BND.ADDR:BND.PORT` 让客户端之后把 UDP 数据包发到那个地址和端口。
- 核对 Concord 源码（`crates/inbound/src/socks_udp.rs` `DedicatedRelay` 与 `bind.rs` `ephemeral_addr`）：
  每个 UDP 会话会由内核在**容器内单独 `bind` 一个端口为 `0` 的独立临时 UDP socket**（操作系统分配
  随机高端口，例如 `43821`），这个 `BND.PORT` **不是 `7890`**，而且随会话不断变化。
- Docker 的 `'127.0.0.1:17890:7890/udp'` 只把宿主机 `17890/udp` 转发到容器 `7890/udp`，**不会转发
  这些动态临时 UDP 端口**；同理，经 SSH `-L 17890:...` 只能转发 TCP 控制连接，回复给客户端的动态
  中继地址/端口在隧道另一端也到不了。
- 因此本部署明确如下口径：
  - **`17890/tcp` 可用作 HTTP 代理与 SOCKS5 TCP 代理**（面板代理验证请用 TCP 测试，例如 HTTP/HTTPS 请求）。
  - `17890/udp` 按交付端口约定保留在 `127.0.0.1` 绑定，但**不要假设常规 SOCKS5 UDP 业务（QUIC/游戏/
    UDP 转发）在单端口 bridge 映射或 SSH `-L` 隧道下可用**；`mixed-port` 的 UDP ASSOCIATE 也不监听
    固定的 `7890/udp` 数据入口供外部直接发 UDP 包。
  - 本交付**不承诺跨机或隧道场景的 UDP 代理流量验收**。若确有强 UDP 代理需求，需要另行评审独立方案
    （例如专门固定 UDP 监听端口的显式映射、独立网络命名空间/TUN 方案或专用 UDP 转发层），不在本次默认
    配置中启用，也绝不要为此直接把整个 K 切到与旧服务冲突的 `network_mode: host`。

### 11.2 其它排障速查

| 现象 | 原因与处理（依据源码/Concord 兼容性文档） |
| :--- | :--- |
| 面板提示「内核有新版可升级」 | Concord `/version` 返回 `meta: true` 和自己的版本号，面板若拿去比对 mihomo 版本可能误报。**不要点内核升级**：`/upgrade` 返回 **501**，也不会覆盖内置内核。升级内核 = 升级镜像固定版 |
| 面板 `/restart` 无效 | Concord Clash API `/restart` 返回 **501**。重启用 Agent 接口 `POST /api/control/kernel/restart`（`CONTROL_TOKEN`）或 `docker compose -f compose.k.yaml restart` |
| `PATCH /configs` 返回 400 | Concord 只接受白名单键（`mode`/`log-level`/`ipv6`/`allow-lan`/`bind-address`/`mixed-port` 等），其它键一次全拒且不回滚已写部分——它是**整包不应用**返回 400。请拆包或改 profile |
| 面板连不上 `19090`（CORS / Mixed Content / 401） | 401：Secret 没填对（应填 `CLASH_SECRET`）。CORS：看 F12 Console，若订阅改了 `external-controller-cors`，用合并覆盖或激活后 `PUT /api/control/config/section` 加入当前面板 origin（保持主机名一致）。Mixed Content：别用 HTTPS 页面连 HTTP 后端 |
| 容器 `healthy` 但代理不通 / 没节点 | `/api/control/health` 只看面板/Agent 存活，不看内核。查 `kernel/status` 是否 `running`、`activeId` 是否已激活、是否设了 `allow-lan: true`（没设会绑容器回环导致 `17890` 不通）、`tun.enable` 是否误开 |
| 容器反复重启或 `kernel/status` 为 `errored` | 查看 `lastError`（只含脱敏摘要）；查看面板「内核日志」（SSE `/api/control/kernel/logs`，需带 `?token=$CONTROL_TOKEN` 或面板内查看）里内核子进程输出；确认 `/data` 可写、无 TUN 权限问题、无 Geo/provider 致命错误。配置坏了用 `/api/control/kernel/recover` 应急后重激活良好 profile |
| 改配置/重启后 `active.yaml` 少了 `port` 或 `secret` | `external-controller`/`secret`/`mixed-port` 每次启动强制由 `CONTROL_PORT`/`CLASH_SECRET`/`MIXED_PORT` 管理；与 `MIXED_PORT`（7890）同号的 `port`/`socks-port`/`redir-port`/`tproxy-port` 会被剥离以避免监听冲突。看运行配置用 `GET /api/control/config/runtime` |
| `PUT /configs` 写 `path` 报权限/路径错误 | Concord `PUT /configs` 只接受 home（`/data`）目录内的路径并写 `config.yaml`；日常持久配置请走 Agent profile/section 接口 |
| 文件属主/权限疑惑 | 容器默认 root 运行，`umask 077`；entrypoint 只收紧已知配置文件与 `profiles/*.yaml` 为 `0600`、`profiles/` 为 `0700`，不会 chmod `/data` 卷根目录；不要往 `/data` 放符号链接（权限加固函数跳过符号链接） |

### 11.3 本交付的验证边界

本仓库交付中已对锁定内核归档做 SHA256、`source.txt`、`dist.json` 与双文件哈希核对，并离线运行了
`k-static-check.sh`（含 `actionlint`）、`k-release-check.mjs` 合成自测、`k-release-source.mjs --archive`、
工作流/Compose 结构与安全策略检查。交付环境本身未登录或推送 GHCR、未在真实主机部署，也未完成生产
流量或真实 12 小时线上验收；首次上线请务必按第 4–10 节在影子环境逐项自检后再进入维护窗口切换。

---

# 以下为上游 MetaCubeX/metacubexd 原版说明（英文，保留原文未改动）

> **与本 Fork 的区别（阅读上方原版内容前必看）**：下面内容是上游面向官方 mihomo 项目的说明，
> 其中的 `ghcr.io/metacubex/metacubexd-server:latest` / `ghcr.io/metacubex/metacubexd:latest`、
> 内置 mihomo 内核与版本切换、`MIHOMO_BIN` 自定义 mihomo 路径、面板 TUN / 系统代理开关、默认直接
> 暴露 `8080`/`9090`/`7890`（无 `127.0.0.1` 限制）、`network_mode: host` TUN 示例等**均不适用于
> 本 `metacubexd-k` K 服务端**（K 忽略 `MIHOMO_BIN`、关闭内核版本切换/系统代理/TUN 控制能力，使用
> 固定版 `ghcr.io/kyndexx/metacubexd-k` 与 `127.0.0.1:18080/19090/17890`）。上游关于面板 Profiles、
> DNS 可视化编辑、WebDAV 备份、CORS 原理与 monorepo 开发的说明可作背景参考，冲突时以首屏中文 K
> 教程及 `apps/server/K-RELEASE.md` 为准。

<div align="center">

# metacubexd

**Mihomo Dashboard, The Official One, XD**

A modern, beautiful, and fully-featured web dashboard for [Mihomo](https://github.com/MetaCubeX/mihomo) (Clash Meta).

[![stars](https://img.shields.io/github/stars/metacubex/metacubexd?style=for-the-badge&color=orange)](https://github.com/metacubex/metacubexd/stargazers)
[![downloads](https://img.shields.io/github/downloads/metacubex/metacubexd/total?style=for-the-badge)](https://github.com/metacubex/metacubexd/releases)
[![build](https://img.shields.io/github/actions/workflow/status/metacubex/metacubexd/release.yml?style=for-the-badge)](https://github.com/metacubex/metacubexd/actions)
[![license](https://img.shields.io/github/license/metacubex/metacubexd?style=for-the-badge)](./LICENSE)
[![pr-closed](https://img.shields.io/github/issues-pr-closed/metacubex/metacubexd?style=for-the-badge)](https://github.com/metacubex/metacubexd/pulls)
[![last-commit](https://img.shields.io/github/last-commit/metacubex/metacubexd?style=for-the-badge)](https://github.com/metacubex/metacubexd/commits)

**[Live Demo](https://d.metacubex.one)** · **[Download Desktop App](https://github.com/metacubex/metacubexd/releases/latest)** · **[Docker Quick Start](#3-all-in-one-server-docker)**

</div>

---

## ⚡ Quick Start

**Just want to try it?** Open **https://d.metacubex.one** and enter your mihomo address + secret.

**Self-host with Docker in 30 seconds:**

```shell
docker run -d --name metacubexd -p 8080:80 ghcr.io/metacubex/metacubexd:latest
# Open http://localhost:8080
```

**Full all-in-one (UI + kernel + agent):**

```shell
curl -O https://raw.githubusercontent.com/metacubex/metacubexd/main/docs/docker-compose.yml
# Edit .env with your secrets, then:
docker compose up -d
```

---

## ✨ Features

- 📊 Real-time traffic monitoring and statistics
- 🔄 Proxy group management with latency testing
- 📡 Connection tracking and management
- 📋 Rule viewer with search functionality
- 📝 Live log streaming
- 🎨 32 selectable themes with user color overrides
- 📱 Fully responsive design for mobile devices
- 🌐 Eight languages: English, 简体中文, Русский, 日本語, 한국어, Français, فارسی, العربية
- 🖥️ Cross-platform desktop app with bundled kernel
- 🐳 All-in-one Docker server with built-in agent

## 🖼️ Preview

<details>
<summary><b>Desktop Screenshots</b></summary>

|                           Overview                            |                           Proxies                           |
| :-----------------------------------------------------------: | :---------------------------------------------------------: |
| <img src="docs/pc/overview.png" alt="overview" width="400" /> | <img src="docs/pc/proxies.png" alt="proxies" width="400" /> |

|                             Connections                             |                          Rules                          |
| :-----------------------------------------------------------------: | :-----------------------------------------------------: |
| <img src="docs/pc/connections.png" alt="connections" width="400" /> | <img src="docs/pc/rules.png" alt="rules" width="400" /> |

|                         Logs                          |                          Config                           |
| :---------------------------------------------------: | :-------------------------------------------------------: |
| <img src="docs/pc/logs.png" alt="logs" width="400" /> | <img src="docs/pc/config.png" alt="config" width="400" /> |

</details>

<details>
<summary><b>Mobile Screenshots</b></summary>

|                             Overview                              |                             Proxies                             |                               Connections                               |
| :---------------------------------------------------------------: | :-------------------------------------------------------------: | :---------------------------------------------------------------------: |
| <img src="docs/mobile/overview.png" alt="overview" width="200" /> | <img src="docs/mobile/proxies.png" alt="proxies" width="200" /> | <img src="docs/mobile/connections.png" alt="connections" width="200" /> |

|                            Rules                            |                           Logs                            |                            Config                             |
| :---------------------------------------------------------: | :-------------------------------------------------------: | :-----------------------------------------------------------: |
| <img src="docs/mobile/rules.png" alt="rules" width="200" /> | <img src="docs/mobile/logs.png" alt="logs" width="200" /> | <img src="docs/mobile/config.png" alt="config" width="200" /> |

</details>

## 🔗 Official Sites

Use one of these official hosted-panel deployments:

| Site             | URL                                    |
| :--------------- | :------------------------------------- |
| Primary          | https://d.metacubex.one                |
| GitHub Pages     | https://metacubex.github.io/metacubexd |
| Cloudflare Pages | https://metacubexd.pages.dev           |

## 🚀 Deployment

metacubexd ships in **three forms from one codebase**:

| Form                       | Who hosts the UI                                                | Who runs the kernel                 | Best for                                 |
| :------------------------- | :-------------------------------------------------------------- | :---------------------------------- | :--------------------------------------- |
| **Hosted panel** (classic) | official sites, static files, or the standalone panel container | your own remote mihomo              | pointing a browser at an existing mihomo |
| **Desktop app**            | the app (bundled)                                               | the app supervises a bundled mihomo | a managed runtime on one machine         |
| **All-in-one server**      | the Docker image                                                | the container's bundled mihomo      | a router / NAS / VPS                     |

> The classic **pure-panel mode still works against any remote mihomo** — the
> kernel-control and profile features simply stay hidden when the dashboard
> isn't talking to a bundled agent.

### 1. Hosted Panel (point at your own mihomo)

Enable and protect the external controller in your mihomo `config.yaml`:

```yaml
external-controller: 0.0.0.0:9090
secret: 'replace-with-a-strong-secret'
```

Binding to `0.0.0.0` exposes the controller on every interface. Restrict it
with a firewall, use a strong secret, and configure
[`external-controller-cors`](#unable-to-connect-to-backend-when-self-hosting-cors)
for the exact dashboard origin.

Then open one of the official hosted sites listed above and enter your mihomo
`{url, secret}`, or self-host the static assets via `external-ui`:

```shell
# Clone the prebuilt gh-pages branch
git clone https://github.com/metacubex/metacubexd.git -b gh-pages /etc/mihomo/ui

# Set external-ui in your config:
#   external-ui: /etc/mihomo/ui

# Update to the latest build later:
git -C /etc/mihomo/ui pull -r
```

#### Standalone hosted-panel container

**`ghcr.io/metacubex/metacubexd`** is another distribution of the hosted-panel
architecture: it serves only the dashboard over HTTP on port `80`; it does not
bundle or supervise mihomo. Point it at a mihomo instance you run separately.
One panel can manage several backends, and HTTP hosting avoids the browser's
HTTPS-to-HTTP mixed-content block when the backend is local.

```shell
docker run -d --name metacubexd -p 127.0.0.1:8080:80 \
  ghcr.io/metacubex/metacubexd:latest
```

##### Pre-fill the backend address

Set `DEFAULT_BACKEND_URL` to pre-populate the connect form (and skip the
"no backend detected" prompt on first load). The container's entrypoint maps it
to the Nuxt runtime config, so it ships in every served HTML response without
rebuilding the image:

```shell
docker run -d --name metacubexd -p 127.0.0.1:8080:80 \
  -e DEFAULT_BACKEND_URL=http://192.168.1.10:9090 \
  ghcr.io/metacubex/metacubexd:latest
```

The URL is only a default — users can still edit it on the connect screen, and
saved endpoints take precedence on later visits.

For a safe starting point for the separately managed kernel, see the
[minimal Mihomo configuration example](./docs/config.yaml). Review its network
settings before making the controller available outside the local machine.

### 2. Desktop App

Download the installer for your platform from the
[latest release](https://github.com/metacubex/metacubexd/releases/latest):

| OS                    | Arch  | File                                         |
| :-------------------- | :---- | :------------------------------------------- |
| macOS (Apple Silicon) | arm64 | `MetaCubeXD-<version>-mac-arm64.dmg`         |
| macOS (Intel)         | x64   | `MetaCubeXD-<version>-mac-x64.dmg`           |
| Windows               | x64   | `MetaCubeXD-<version>-win-x64.exe`           |
| Windows               | arm64 | `MetaCubeXD-<version>-win-arm64.exe`         |
| Debian / Ubuntu       | x64   | `MetaCubeXD-<version>-linux-amd64.deb`       |
| Debian / Ubuntu       | arm64 | `MetaCubeXD-<version>-linux-arm64.deb`       |
| Fedora / RHEL / SUSE  | x64   | `MetaCubeXD-<version>-linux-x86_64.rpm`      |
| Fedora / RHEL / SUSE  | arm64 | `MetaCubeXD-<version>-linux-aarch64.rpm`     |
| Arch Linux            | x64   | `MetaCubeXD-<version>-linux-x64.pacman`      |
| Arch Linux            | arm64 | `MetaCubeXD-<version>-linux-aarch64.pacman`  |
| Other Linux           | x64   | `MetaCubeXD-<version>-linux-x86_64.AppImage` |
| Other Linux           | arm64 | `MetaCubeXD-<version>-linux-arm64.AppImage`  |

The desktop app **bundles its own mihomo kernel and auto-configures the local
endpoint** — you don't enter any address. Manage profiles, edit configs, and
start/stop the kernel directly inside the app.

> **These builds are unsigned.** Download them only from this repository's
> [official GitHub releases](https://github.com/metacubex/metacubexd/releases),
> verify that the URL and release tag are correct, and decide whether you trust
> the artifact before bypassing an OS warning. The project does not currently
> provide publisher identity verification through code signing.

**macOS** — Gatekeeper blocks unsigned apps ("MetaCubeXD is damaged and can't
be opened"). After dragging the app to `/Applications`, strip the quarantine
attribute:

```shell
xattr -dr com.apple.quarantine /Applications/MetaCubeXD.app
```

…or right-click the app → **Open** → **Open** in the confirmation dialog.

MetaCubeXD can also be installed through the Homebrew cask in this repository:

```shell
brew tap metacubex/metacubexd https://github.com/MetaCubeX/metacubexd.git
brew install --cask metacubexd
```

**Windows** — SmartScreen shows "Windows protected your PC". Click
**More info** → **Run anyway**.

**Linux** — install the native package for your distribution, or make the
AppImage executable and run it:

```shell
# Debian / Ubuntu
sudo apt install ./MetaCubeXD-*-linux-*.deb

# Fedora / RHEL
sudo dnf install ./MetaCubeXD-*-linux-*.rpm

# openSUSE
sudo zypper install ./MetaCubeXD-*-linux-*.rpm

# Arch Linux and derivatives
sudo pacman -U ./MetaCubeXD-*-linux-*.pacman

# Distribution-independent AppImage
chmod +x MetaCubeXD-*-linux-*.AppImage
./MetaCubeXD-*-linux-*.AppImage
```

> **System proxy and TUN are separate features.** System proxy changes the
> current user's OS proxy settings through platform tools and does not install
> the privileged helper; platform policy may still request authorization. TUN
> routes machine traffic at the network layer and requires the one-time helper
> installation described in [TUN mode (desktop)](#tun-mode-desktop).

#### TUN mode (desktop)

**TUN routes traffic at the network layer**, including applications that do not
honor per-app proxy settings (unlike the mixed proxy port, which only catches
apps you point at it). Because system-level routing needs root/admin, the
desktop app installs a small **privileged helper** the first time you enable
TUN — a background service that performs the privileged network setup on the
app's behalf. Enabling TUN therefore prompts for **administrator authorization**
the first time (the OS elevation dialog). Activate a profile before enabling
TUN. The helper persists across sessions, so later enables normally reuse it.

The app waits briefly for the helper to become ready. If an existing helper
cannot be reached or uses an incompatible protocol, the app attempts one repair;
this can request administrator authorization again. If activation fails, the
app removes the TUN settings and attempts to restart the normal proxy backend.

> The helper is installed by an unsigned app. Confirm that you downloaded the
> app from the official release page before approving its administrator prompt.

**Per-OS notes**

- **macOS** — the helper is registered as a root **LaunchDaemon**; you approve
  it through the standard `osascript` "wants to make changes" administrator
  prompt. The kernel binds the system's `utun` interface.
- **Windows** — the helper runs as the auto-start **`metacubexd-helper` Windows
  service**, installed through a UAC prompt. Stopping the service also stops its
  helper and kernel processes. The build ships **`wintun.dll`** alongside the
  kernel, which mihomo's wintun backend needs — no separate download.
- **Linux** — the helper is registered as a root **systemd** unit; the elevation
  prompt is **`pkexec`** (the GNOME/PolicyKit authorization dialog). On a headless
  box without a Polkit agent you may need to install/enable one.

**If TUN takes down your network**

TUN reroutes default traffic, so a bad config or a stuck tunnel can drop
connectivity. Two recoveries:

- Click **"Recover network"** in the app — it tears down the TUN routing and
  restores normal networking without quitting.
- **Quit the app normally** — a normal exit tears down TUN and restores routing.
  If the app had to be force-quit, reopen it and use **Recover network**.

If you hit a problem, open an issue with the app version, OS and architecture,
the exact prompt or error, and whether **Recover network** restored connectivity.
Do not include secrets or subscription URLs; report security issues through the
[private security channel](./.github/SECURITY.md).

### 3. All-in-One Server (Docker)

The `metacubexd-server` image bundles the dashboard UI, the control agent, and
a per-arch mihomo kernel. One container serves the panel, supervises the
kernel, and exposes the proxy. The
[copyable Compose example](./docs/docker-compose.yml) requires secrets through
a local `.env` file; the inline version below shows the same runtime layout.

```yaml
# compose.yaml — proxy-only by default; TUN is an advanced override
services:
  metacubexd:
    image: ghcr.io/metacubex/metacubexd-server:latest
    restart: unless-stopped
    environment:
      CONTROL_TOKEN: 'change-me-control'
      CLASH_SECRET: 'change-me-clash'
      GITHUB_TOKEN: '' # optional read-only token for Releases API checks
      # optional: pre-fill the connect form's backend address
      # DEFAULT_BACKEND_URL: 'http://<host>:9090'
      CONTROL_PORT: '8080'
      CLASH_API_PORT: '9090'
      MIXED_PORT: '7890'
      TZ: 'Asia/Shanghai'
    ports:
      - '8080:8080' # dashboard UI + /api/control agent API
      - '9090:9090' # mihomo Clash API + WebSocket (UI endpoint target)
      - '7890:7890' # mixed proxy port
    volumes:
      - 'metacubexd-data:/data'

volumes:
  metacubexd-data: {}
```

```shell
docker compose up -d

# Update
docker compose pull && docker compose up -d
```

> **Keep the control surface on a trusted network.** Docker publishes the ports
> above on all host interfaces unless you bind them to a specific address. The
> server deliberately injects `CONTROL_TOKEN` into the browser so the same-origin
> dashboard can call `/api/control`; consequently, that token is **not** access
> control for the dashboard itself. Set `CONTROL_TOKEN`, but also restrict access
> with host/network ACLs or an authenticated reverse proxy before exposing the
> dashboard beyond a trusted LAN. An optional `GITHUB_TOKEN` is also exposed to
> the browser for authenticated Releases checks, so use a narrowly scoped token.
> Protect the Clash API and mixed proxy port too.
> See [Security Policy](./.github/SECURITY.md).

Open `http://<host>:8080` for the dashboard. The control agent unlocks the
kernel/profile UI automatically: the server injects `CONTROL_TOKEN` into the
same-origin page, so the dashboard authenticates its `/api/control` probe
without you entering the token anywhere.

**Point the UI endpoint at the kernel.** The dashboard talks to mihomo's Clash
API directly (never proxied), so set the endpoint to:

| Field  | Value                            |
| :----- | :------------------------------- |
| URL    | `http://<host>:9090`             |
| Secret | the `CLASH_SECRET` you set above |

If the UI and Clash API use different origins, allow the dashboard origin in
the active profile's
[`external-controller-cors`](#unable-to-connect-to-backend-when-self-hosting-cors)
configuration.

#### Environment variables

| Variable              | Default                  | Purpose                                                                                                                              |
| :-------------------- | :----------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| `CONTROL_TOKEN`       | **required for control** | Bearer token for `/api/control/**`; also accepted as `?token=` for SSE. Without it, protected control routes fail closed with `503`. |
| `CLASH_SECRET`        | _(none)_                 | Secret for mihomo's Clash API (`external-controller`). Set one and use it as the UI endpoint's **Secret**.                           |
| `GITHUB_TOKEN`        | _(none)_                 | Optional read-only token for authenticated GitHub Releases checks. Omit it to keep anonymous requests.                               |
| `DEFAULT_BACKEND_URL` | _(none)_                 | Optional URL that pre-fills the connect form's backend address, e.g. `http://<host>:9090`. Saved endpoints still take precedence.    |
| `CONTROL_PORT`        | `8080`                   | Port serving the dashboard UI + control agent API.                                                                                   |
| `CLASH_API_PORT`      | `9090`                   | Port for mihomo's Clash API + WebSocket. The UI endpoint targets this port.                                                          |
| `MIXED_PORT`          | `7890`                   | mihomo mixed (HTTP + SOCKS) proxy port.                                                                                              |
| `DATA_DIR`            | `/data`                  | Writable profiles, active configuration, geo data, and runtime caches.                                                               |
| `MIHOMO_BIN`          | `/usr/local/bin/mihomo`  | Absolute path to the mihomo executable used by the server.                                                                           |
| `TZ`                  | _(container default)_    | Timezone for logs/scheduling, e.g. `Asia/Shanghai`.                                                                                  |

The named volume mounts `/data`, which holds your profiles, the active config,
and the kernel's geo / fake-ip caches. It **must be writable** — a read-only
data dir makes the kernel exit non-zero.

#### TUN mode (advanced)

TUN needs `NET_ADMIN`, the `/dev/net/tun` device, and host networking. Override
the service:

```yaml
services:
  metacubexd:
    image: ghcr.io/metacubex/metacubexd-server:latest
    restart: unless-stopped
    network_mode: host
    cap_add:
      - NET_ADMIN
    devices:
      - '/dev/net/tun:/dev/net/tun'
    environment:
      CONTROL_TOKEN: 'change-me-control'
      CLASH_SECRET: 'change-me-clash'
    volumes:
      - 'metacubexd-data:/data'

volumes:
  metacubexd-data: {}
```

With `network_mode: host` the `ports:` mapping is ignored — the container
binds `8080`/`9090`/`7890` directly on the host. Enable a `tun:` block in your
profile's mihomo config for the tunnel to come up.

### Profiles & Config Editor (desktop / server)

When connected to a bundled agent (desktop app or the server image), the
dashboard gains a **profile manager**:

- Create, duplicate, rename, and delete multiple profiles.
- Import a subscription by URL (fetched with `User-Agent: clash.meta`); the
  `upload / download / total / expire` usage from `Subscription-Userinfo` is
  shown on a usage card.
- Edit any profile in an in-browser **Monaco editor with mihomo YAML schema**
  completion and validation.
- **Activate** a profile to compose it, validate it with `mihomo -t`, and restart
  the kernel only after validation succeeds.

Schema diagnostics are advisory and never block saving. Activation's
`mihomo -t` check is the final validation, and the kernel restarts only after it
passes. A **"disable validation"** toggle is available for bleeding-edge mihomo
keys the bundled schema doesn't know yet.

### DNS settings (desktop / server)

The DNS card on **Config** (under **DNS Query** on narrow screens) edits the Control Agent's active Profile
when it advertises `visual-config-editor`. Common controls cover resolver lists,
DNS mode, listening address and toggles; **Complete DNS section (YAML)** also
edits policies, fallback filters and additional DNS fields without dropping
unexposed fields. Omitted values remain unset rather than being replaced with
guessed defaults.

**Review changes** shows the composed DNS section after enabled merge and script
Profiles. **Validate and apply** uses the existing Profile editor's revision-aware
patch, kernel validation and restart flow. Remote Profile edits are stored in
managed local overrides. A conflict or failed validation leaves the draft visible
and does not report success. Applying restarts the managed Kernel and can
interrupt connections.

The separate **Kernel configuration file · DNS** view reads the managed Kernel's
startup file when `runtime-config` is available. It is not a readout of implicit
defaults or live in-memory DNS state. Refreshing it does not replace unsaved
edits. Resolver URLs may contain credentials; do not share them in screenshots.

A Hosted Panel connected only to the standard Mihomo Clash API cannot read or
patch DNS through `/configs`. It shows an explicit capability message instead of
inventing `fake-ip` or reporting a successful DNS save. Edit and reload Mihomo's
configuration file in that Runtime Form, or use a managed Desktop App or
All-in-One Server for the editor above.

### Kernel versions and custom binaries

Both the desktop app and the server bundle a pinned mihomo release. The current
version is shown in the control UI and tracked in
`packages/agent/src/kernel/assets.ts`. The desktop's kernel-version panel can
download and switch among published mihomo versions; it does not expose an
arbitrary local binary-path picker. The server accepts an absolute custom path
through `MIHOMO_BIN`, which takes precedence over its bundled binary.

## 🩺 Troubleshooting

### "Unable to connect to backend" when self-hosting (CORS)

If the dashboard loads but cannot connect to the Mihomo backend — even though
the External Controller is reachable directly in your browser — the cause is
usually **CORS**.

When you host the dashboard on your own address (e.g. `http://192.168.1.2:8080`),
the browser treats requests to the External Controller (e.g.
`http://192.168.1.2:9090`) as cross-origin. Mihomo only answers cross-origin
requests from origins listed in its `external-controller-cors` allow-list, so
requests from your dashboard are rejected and the connection fails.

Add your dashboard's origin to the allow-list in your Mihomo `config.yaml`:

```yaml
external-controller-cors:
  allow-private-network: true
  allow-origins:
    - 'http://192.168.1.2:8080' # your dashboard's address
    # or, for trusted local networks only:
    # - '*'
```

> Tip: if you still cannot connect, open your browser's DevTools (F12) →
> Console and look for CORS-related errors to confirm the cause.

### Kernel won't start (desktop / server)

When the bundled kernel fails to reach `running`:

- **Server port collision.** The server defaults to control `8080`, Clash API
  `9090`, and mixed proxy `7890`. Stop the conflicting process or change the
  corresponding `CONTROL_PORT`, `CLASH_API_PORT`, or `MIXED_PORT` value and its
  host port mapping.
- **Desktop port diagnosis.** The desktop app chooses separate free loopback
  ports for its control API, Clash API, and mixed proxy on every launch. Do not
  assume `9090`, and do not send `/api/control` requests to the Clash endpoint;
  use the addresses reported by the app and its logs.
- **macOS quarantine kills the bundled binary.** An unsigned `.app` downloaded
  from the internet has its bundled mihomo quarantined. Run
  `xattr -dr com.apple.quarantine /Applications/MetaCubeXD.app`, then reopen it.
- **`SIGILL` / "illegal instruction" on amd64.** Old or virtualized CPUs choke
  on the generic amd64 build. metacubexd ships the **`-compatible`**
  (`GOAMD64=v1`) asset specifically to avoid this; if the server uses a custom
  `MIHOMO_BIN`, point it at the `-compatible` mihomo build.

### Two log streams — which is which

- **Clash logs** (the existing **Logs** page): mihomo's own log feed over the
  Clash API WebSocket — proxy decisions, rule matches, DNS, etc.
- **Kernel logs** (control agent, SSE): the mihomo **subprocess** stdout/stderr
  captured by the supervisor — startup banners, crashes, config-parse errors.
  Use these when the kernel won't start or exits unexpectedly.

### Read-only data directory

The kernel needs a **writable** home for `profiles/`, the active config, and geo
/ fake-ip caches. On the server, ensure `DATA_DIR` (default `/data`) is writable.
The desktop app stores writable state in Electron's per-user `userData`
directory; its packaged `resources` directory is not the runtime data home.

### Health check (server)

The container's health endpoint is `GET /api/control/health` on
`CONTROL_PORT` (default `8080`). A `200` means the dashboard + control agent
are up; it does **not** assert the kernel is running (check the kernel panel
for that).

## 🛠️ Development

This repository is a **pnpm 10 monorepo**:

- `packages/ui` — Nuxt dashboard and static hosted panel
- `packages/agent` — shared profile, kernel, and control-API logic
- `apps/server` — Nitro all-in-one server
- `apps/desktop` — Electron desktop application

Install dependencies, then choose the surface you are changing:

```shell
pnpm install

pnpm dev          # UI only; connect it to an existing mihomo
pnpm dev:server   # build the UI, then run the Nitro server
pnpm dev:desktop  # Nuxt HMR + Electron + bundled mihomo
```

Build boundaries are intentionally explicit:

```shell
pnpm build:ui       # static hosted-panel output: packages/ui/.output/public
pnpm build:server   # Nitro/agent only: apps/server/.output
pnpm build          # build:ui + build:server
pnpm build:desktop  # Electron main/preload/helper bundles only; no installer

pnpm typecheck      # all workspace typechecks
pnpm lint           # workspace lint scripts
```

Official desktop installers require a generated renderer, the correct mihomo
binary for each target architecture, and platform packaging tools; the release
workflow assembles those steps. See [CONTRIBUTING.md](./CONTRIBUTING.md) for
package tests, local packaging guidance, and required desktop smoke tests.

## 📚 Project documentation

- [Contributing guide](./CONTRIBUTING.md)
- [Security policy and private vulnerability reporting](./.github/SECURITY.md)
- [Domain vocabulary](./CONTEXT.md)
- [UI product principles](./packages/ui/PRODUCT.md)
- [UI design system](./packages/ui/DESIGN.md)
- [Agent manual smoke tests](./packages/agent/MANUAL.md)
- [All-in-one server Compose example](./docs/docker-compose.yml)
- [Example mihomo configuration](./docs/config.yaml)

## ⭐ Star History

<a href="https://star-history.dera.page/#metacubex/metacubexd&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://star-history.dera.page/svg?repos=metacubex/metacubexd&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://star-history.dera.page/svg?repos=metacubex/metacubexd&type=Date" />
    <img alt="Star History Chart" src="https://star-history.dera.page/svg?repos=metacubex/metacubexd&type=Date" width="600" />
  </picture>
</a>

## 👥 Contributors

Thanks to all the people who contribute to metacubexd!

<a href="https://github.com/metacubex/metacubexd/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=metacubex/metacubexd" alt="Contributors" />
</a>

## 📄 License

[MIT](./LICENSE)

## 🙏 Credits

- [Nuxt](https://github.com/nuxt/nuxt) - The Intuitive Vue Framework
- [Vue.js](https://github.com/vuejs/core) - The Progressive JavaScript Framework
- [daisyUI](https://github.com/saadeghi/daisyui) - Tailwind CSS components
- [Tailwind CSS](https://tailwindcss.com) - Utility-first CSS framework

### Scheduled WebDAV backups (server)

With `CONTROL_TOKEN` configured, the WebDAV panel also offers an opt-in server-side backup schedule. Enter the WebDAV destination, credentials and directory, choose an interval (1–720 hours) and history retention (0 = unlimited, otherwise 1–365 copies), then save. The server stores credentials and the dashboard settings snapshot in `DATA_DIR/webdav-backup-schedule.json` (mode 0600 on Unix). Protect the data volume and use a trusted HTTPS control connection and WebDAV server. No browser is required once saved. Re-save the schedule to update the browser settings snapshot. Each successful run writes a timestamped JSON snapshot and the usual `metacubexd-backup.json` file. The existing restore semantics still apply (profiles are recreated; remote profiles become local snapshots). The scheduler tracks its own historical filenames locally and only prunes those files. Disabling the schedule removes its local credentials and history index, not remote copies; changing the destination starts a new history index. This is not a full server or Docker volume backup.
