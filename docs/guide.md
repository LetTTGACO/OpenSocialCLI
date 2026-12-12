# OpenSocialCLI 使用指南

[安装和快速上手](../README.md) · [账号与查询](#登录和选择账号) · [跨设备交接](#跨设备使用同一账号) · [订阅配置](#同时监听-b-站和抖音) · [监听状态](#查看状态暂停和恢复) · [通知与重试](#webhook-接收和重试)

## 登录和选择账号

在交互终端运行 `opensocial auth login`，选择抖音或 B 站，直接扫码。知道平台时可用 `opensocial auth login --platform douyin` 跳过平台选择。扫新号会添加账号。扫回同一个号会更新凭证，包括过期账号。取消扫码时保留已有账号。登录和导入都不会更改默认账号。

```bash
opensocial auth login
opensocial auth list
opensocial user favorites folders
```

查询选账号的顺序为命令里的 `--account` → 这台设备的默认账号 → 本机唯一保存的账号 → 在终端选一个。临时选择只对本次命令生效。本机还没有账号时，CLI 会提示先登录。脚本遇到多个候选且没有默认值时会报错，可以给命令传入带平台的公开 ID。

```bash
opensocial config set account douyin:studio_cat
opensocial config show
opensocial user favorites folders --account bilibili:12345
opensocial config unset account
```

终端列表、选择菜单和退出确认使用「平台 · 昵称（ID）」，例如 `抖音 · 个人号（studio_cat）` 和 `B 站 · 个人号（12345）`。抖音展示抖音号（`unique_id`），B 站展示 UID。重名时看括号里的 ID。脚本可用 `--account douyin:studio_cat` 或 `--account bilibili:12345` 唯一指定。抖音未返回公开抖音号时会标明未取得。如果已有信息不足以区分两个账号，会提示重新扫码。更改抖音号后重新扫码，账号、默认设置和订阅仍归属于原身份。

## 查询和退出

```bash
opensocial auth status --account '个人号'
opensocial user favorites folders
opensocial user favorites list --folder-id 123456
opensocial auth logout --account bilibili:12345
```

有多个账号时，`opensocial auth logout` 会先让你选择要退出的账号，即使已经设置了默认账号。显式传入 `--account` 可以跳过选择，仍需要在终端确认。确认后只删除这台设备上目标账号的凭证。如果退出的是默认账号，也会清除默认值。要恢复，运行 `opensocial auth login` 并用原账号扫码。

也可以按名称直接查询，`--folder-name` 和 `--folder-id` 二选一。

```bash
opensocial --account '个人号' user favorites list --folder-name '游戏'
```

CLI 在所选账号中精确匹配收藏夹名称。只有一个匹配项时，返回的 `folder_id` 和 `items` 与按 ID 查询的格式一致。有多个同名收藏夹时，错误会列出候选 ID，用 `--folder-id` 就能指定其中一个。

- **B 站登录**在终端显示二维码，用 B 站 App 扫码。添加第二个账号时再运行一次 `opensocial auth login`，用另一个账号扫码。
- **抖音登录**时用抖音 App 直接扫终端里的二维码。保持命令运行，二维码过期或进入二次验证时，终端会自动换码。窗口较小时，按提示放大窗口或缩小字号。重定向标准错误时，CLI 会打印二维码图片路径。在 Mac 上执行抖音 `opensocial auth login` 会启动本机 Chrome。可用 `OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE` 指定 Chrome 或 Chromium。已登录后的状态和收藏查询使用 HTTP。
- **添加另一个抖音号**时，再运行一次 `opensocial auth login --platform douyin`。Chrome 使用干净的临时浏览器数据，扫码完成或取消后会清理。

### 脚本调用

在交互终端，登录、账号列表和账号状态直接展示平台、昵称和公开 ID。这三个命令的标准输出重定向或接入管道时会输出 JSON。成功结果写入标准输出。加 `--json-errors` 后，失败时会以非零状态退出，并把含 `code` 和 `message` 的 JSON 写入标准错误。互动扫码保留二维码和进度提示，失败时最后一行是错误 JSON。

```bash
opensocial --account '个人号' --json-errors user favorites folders
```

### 账号 ID 对照

以抖音号 `studio_cat`、稳定账号 ID `345678` 为例。可以在终端运行 `opensocial auth status --account douyin:studio_cat`，直接抄下标为「订阅配置 account_id」的值。

| 要做的事 | 抖音 | B 站 |
| --- | --- | --- |
| 用 `--account` 指定账号 | `opensocial auth list` JSON 的 `accounts[].id` 是抖音号，如 `studio_cat` | 同一字段是 UID |
| 填写订阅的 `account_id` | `opensocial auth status` JSON 的 `account.id` 是稳定数字字符串，如 `"345678"` | 同一字段是 UID 的数字字符串 |
| 在 `opensocial watch status` 里核对账号 | `account_public_id` 显示抖音号，`account_id` 对应订阅绑定 | 两个字段都是 UID |

如果平台没有返回抖音号，终端显示「未取得抖音号」，账号列表 JSON 的公开 ID 为 `null`。仍可按唯一昵称选中该账号。

### 错误码

| 错误码 | 含义 |
| --- | --- |
| `INVALID_ARGUMENT` | 命令或参数无效 |
| `CONFIG_ERROR` | 配置或环境变量无效 |
| `AUTH_REQUIRED` | 需要登录账号、恢复授权或导入抖音游客会话 |
| `SESSION_EXPIRED` | 平台会话已过期 |
| `FOLDER_NOT_FOUND` | 当前账号中没有这个名称的收藏夹 |
| `FOLDER_NAME_AMBIGUOUS` | 当前账号中有多个同名收藏夹，错误 JSON 的 `folder_ids` 提供候选 ID |
| `PLATFORM_READ_FAILED` | 平台读取失败 |
| `UNEXPECTED_ERROR` | 发生了其他执行错误 |

`opensocial auth status` 在 JSON 输出中用 `authenticated` 或 `expired` 表示所选账号的状态。没有可选账号时提示先登录。

## 跨设备使用同一账号

在桌面电脑上扫码，用当前凭证导出 JSON。下面以 Mac 为例，`studio_cat` 请换成自己的抖音号。文件包含可直接登录的凭证，CLI 将导出文件权限设为仅当前用户可读写。

```bash
# Mac
opensocial --platform douyin auth login
opensocial auth export --account douyin:studio_cat --output douyin-session.json

# 通过安全渠道传输文件后，在监听设备上执行
opensocial auth import --input douyin-session.json
opensocial auth status --account douyin:studio_cat
```

也可以通过标准输入和输出交接，省去中间文件。把下面的 `watch-host` 换成自己的 SSH 主机名。两台设备都要安装 OpenSocialCLI。请完整执行管道命令，单独运行导出端会将凭证输出到终端。

```bash
opensocial auth export --account douyin:studio_cat --output - |
  ssh watch-host 'opensocial auth import --input -'
```

目标设备先用候选凭证核对平台账号并试读收藏夹，成功后添加该账号或更新同一账号的凭证。失败时仍可使用原账号，修正后可重发。凭证过期时在 Mac 续登，再导出、导入一次。运行中的监听会采用同一账号的新凭证，沿用订阅进度。同平台可以同时保留并监听多个账号。

抖音凭证在 Mac 上生成后，监听设备上的导入、读取和监听都可以在无浏览器的环境运行。B 站同样支持导入导出，也可以直接在监听设备的 SSH 终端运行 `opensocial --platform bilibili auth login`，用手机扫终端里的二维码。

## 同时监听 B 站和抖音

下面以绑定本机账号的订阅为例。只监听公开收藏夹时，可以直接使用后面的游客订阅示例。

1. 在监听设备上，分别对要监听的账号运行 `opensocial auth status --account <昵称或公开 ID>`，记录输出中标明的订阅配置 `account_id`。它是绑定订阅的稳定数字，抖音的展示 ID（可变的抖音号）用于账号选择。
2. 在监听设备上分别运行 `opensocial user favorites folders --account <昵称或公开 ID>`，记录要监听的收藏夹 ID。
3. 在监听设备上创建 `subscriptions.json`。每个收藏夹写一条订阅，把示例 ID、地址和接收端令牌换成自己的值。

```json
{
  "subscriptions": [
    {
      "id": "bili-favorites",
      "platform": "bilibili",
      "type": "account-folder",
      "account_id": "123456",
      "folder_id": "234567",
      "interval_seconds": 60,
      "webhook": {
        "url": "https://receiver.example/webhook/bilibili"
      }
    },
    {
      "id": "douyin-favorites",
      "platform": "douyin",
      "type": "account-folder",
      "account_id": "345678",
      "folder_id": "456789",
      "folder_name": "摄影教程",
      "metadata": {
        "category": "摄影"
      },
      "interval_seconds": 60,
      "enabled": true,
      "webhook": {
        "url": "https://receiver.example/webhook/douyin",
        "headers": {
          "Authorization": "Bearer REPLACE_WITH_RECEIVER_TOKEN"
        }
      }
    }
  ]
}
```

| 字段 | 含义 |
| --- | --- |
| `id` | 自己取的订阅名，在整个配置文件里唯一 |
| `platform` | `bilibili` 或 `douyin` |
| `type` | 必填。`"account-folder"` 表示本机账号收藏夹，`"guest-folder"` 表示以游客身份读取 B 站或抖音公开收藏夹，`"douyin-open-cli"` 表示抖音官方 CLI 全部收藏 |
| `open_id` | 官方 CLI 订阅的账号标识，从 `douyin-open-cli auth status` 的 `data.open_id` 获取 |
| `account_id` | 绑定账号的稳定 ID，从该账号的 `opensocial auth status` 取得，用引号包住数字。游客和官方 CLI 订阅省略此项 |
| `folder_id` | 收藏夹 ID，用引号包住数字。绑定账号时可通过 `opensocial user favorites folders` 获取。官方 CLI 订阅省略此项 |
| `folder_name` | 可选。平台未返回夹名时，使用这里填写的名称 |
| `metadata` | 可选的 JSON 对象。每条订阅可以定义自己的字段，支持嵌套对象、数组、字符串、布尔值、数值和 `null`。长数字 ID 建议使用字符串 |
| `interval_seconds` | 扫描的基准间隔（秒，支持小数）。每轮扫描后在基准值上下 20 秒的有效范围内随机选择下一轮间隔，例如填 `60.5` 时约为 40.5 至 80.5 秒。间隔最短为 0.001 秒 |
| `enabled` | `true` 运行，`false` 暂停，省略时默认运行 |
| `webhook.url` | 接收端的完整 HTTP 或 HTTPS 地址，可包含查询参数 |
| `webhook.headers` | 接收端要求的自定义请求头，按需填写 |

在配置文件所在目录启动常驻进程（Server）。后续的凭证导入、状态查询和手动扫描都要使用同一系统账号和相同的 `OPENSOCIAL_HOME`。可以在同一台设备的另一个终端运行查询。

```bash
opensocial server --config "$PWD/subscriptions.json"
```

首轮完整扫描只登记已有作品。`baseline_ready: true` 表示登记完成，后续扫描发现新增作品时会发送通知。同一作品移出再放回同一订阅的收藏夹，只记一次。把该作品第一次放入另一个已订阅的收藏夹，会由那条订阅独立发现。只要监听进程仍在运行，就可以关闭查询终端。

### 按 ID 订阅 B 站公开收藏夹

从公开收藏夹链接复制 `favlist?fid=` 或 `list/ml` 后的数字。在 `subscriptions` 数组里加一条订阅，然后重启 Server。游客订阅可以在没有本机账号的设备上运行。

```json
{
  "id": "bili-public-folder",
  "platform": "bilibili",
  "type": "guest-folder",
  "folder_id": "234567",
  "interval_seconds": 60,
  "webhook": {
    "url": "https://receiver.example/webhook/bilibili"
  }
}
```

运行 `opensocial watch status --all-platforms` 核对状态。游客订阅显示 `access: "guest"` 和 `account_id: null`。收藏夹无法读取时，`last_scan.reason` 显示平台读取失败原因，订阅保留已有扫描记录。`opensocial watch run-now --subscription-id bili-public-folder` 可以立即重扫。

### 按 ID 订阅抖音公开收藏夹

在装有 Chrome 的电脑上运行下面的命令，把 `watch-host` 换成监听设备的 SSH 主机名。CLI 会用空白的临时浏览器会话访问抖音，取得游客凭证后关闭浏览器，无需账号或扫码。导出只写到指定位置。请完整执行下方两行，管道会把凭证直接交给监听设备。单独运行左侧的导出命令会把凭证输出到终端。

```bash
opensocial auth export --guest --platform douyin --output - |
  ssh watch-host 'opensocial auth import --input -'
```

同一台电脑上监听时，把管道右侧换成 `opensocial auth import --input -`。也可以用 `--output douyin-guest.json` 导出文件，安全传到监听设备后运行 `opensocial auth import --input douyin-guest.json`。

导入时使用运行 Server 的系统用户和数据目录。CLI 自动识别游客会话，检查文件格式、游客标识和有效期。目标收藏夹能否读取，要等 Server 实际扫描后才能确认。

把下面的订阅加入 `subscriptions.json` 的 `subscriptions` 数组，替换公开收藏夹 ID 和接收地址，然后启动或重启 Server。要在通知中显示夹名，可以填上 `folder_name`。

```json
{
  "id": "douyin-public-folder",
  "platform": "douyin",
  "type": "guest-folder",
  "folder_id": "456789",
  "interval_seconds": 60,
  "webhook": {
    "url": "https://receiver.example/webhook/douyin"
  }
}
```

用 `opensocial watch status --all-platforms` 查看状态。所有抖音游客订阅共用一份本机游客会话，Server 通过 HTTP 读取，无需浏览器。

- 显示 `waiting_for_guest` 时，重新执行上面的导出和导入命令，运行中的 Server 会自动按原进度恢复扫描。
- 读取或翻页失败时，Server 保留原进度。查看 `last_scan.reason`，核对收藏夹 ID 和公开状态后，可用 `opensocial watch run-now --subscription-id douyin-public-folder` 重扫。

### 用抖音官方 CLI 订阅账号的全部收藏

在运行 Server 的设备上安装 `douyin-open-cli`。以运行 Server 的同一个系统用户执行 `douyin-open-cli auth login`，再从 `douyin-open-cli auth status` 获取 `data.open_id`。官方 CLI 负责保存和续期自己的授权。Server 从 `PATH` 找 `douyin-open-cli`，也可通过 `OPENSOCIAL_DOUYIN_OPEN_CLI_EXECUTABLE` 填写可执行文件的绝对路径。

在 `subscriptions` 数组里添加下列配置，然后重启 Server。以官方账号标识绑定整份收藏列表。

```json
{
  "id": "douyin-all-favorites",
  "platform": "douyin",
  "type": "douyin-open-cli",
  "open_id": "REPLACE_WITH_OPEN_ID",
  "interval_seconds": 60,
  "webhook": {
    "url": "https://receiver.example/webhook/douyin"
  }
}
```

Server 调用 `douyin-open-cli user favorites`。首次完整读完收藏列表只登记已有作品，之后按时间范围补扫，并按作品 ID 去重。用 `opensocial watch status --all-platforms` 查询状态，用 `opensocial watch run-now --subscription-id douyin-all-favorites` 手动扫描。

如果状态显示 `waiting_for_account`，以运行监听的系统用户执行 `douyin-open-cli auth status`。核对 `data.open_id` 与配置是否一致，如果 `data.missing_scopes` 列出了 `user.video.engagement.records`，说明缺少收藏读取权限。需要恢复授权时运行 `douyin-open-cli auth login`，使用原账号重新授权。

通知优先使用官方返回的分享链接。只有作品 ID 时，使用 `https://www.douyin.com/video/<作品ID>`。通知用 `folder_id: "all-favorites"` 表示账号级目标，`folder_name` 默认是「全部收藏」，并带 `source: "douyin-open-cli"` 和 `scope: "all_favorites"`。

## 查看监听日志

前台运行 `opensocial server --config ./subscriptions.json` 时，终端会显示每次扫描和 webhook 投递。首次扫描报告登记数，之后每轮报告读取数和新增数，包括新增 0 条。投递行包含作品 ID、事件 ID 和结果。遇到临时故障时记录下次重试时间，授权或地址错误时提示需要修正的配置。日志时间统一显示为北京时间（UTC+08:00）。

日志写入标准错误。分享日志前，请移除账号、订阅 ID、收藏夹名称和 ID、作品 ID 及事件 ID。

## 查看状态、暂停和恢复

`opensocial watch status` 与收藏查询使用相同的账号选择规则。加 `--all-platforms` 可一次查看全部订阅，包括正在等待账号恢复的订阅。

```bash
opensocial watch status --account '个人号'
opensocial watch status --account '工作号'
opensocial watch status --all-platforms
```

双平台结果的 `platforms` 数组按 B 站、抖音排序。每个元素都有 `platform` 和 `subscriptions`，没有可显示的订阅时返回空数组。顶层的 `process_status` 表示监听进程的状态。

| 看到什么 | 怎么处理 |
| --- | --- |
| `process_status: running` | 本机监听进程正在运行。 |
| `process_status: stopped` | 本机进程已停止，扫描和投递信息来自上一次运行。 |
| `process_status: never_started` | 本机还没有监听记录。 |
| `subscriptions: []` | 核对监听进程加载的配置文件，以及所查账号的 `opensocial auth status` 是否与订阅的 `account_id` 匹配 |
| `baselining` 或 `baseline_ready: false` | 等首轮扫描完成，查看 `last_scan` 的时间和结果 |
| `waiting_for_account` | 账号收藏夹请用绑定账号重新扫码或导入凭证。全部收藏订阅请[核对官方 CLI 授权](#用抖音官方-cli-订阅账号的全部收藏) |
| `waiting_for_guest` | 抖音游客会话缺失或失效。请[导出并导入新的游客会话](#按-id-订阅抖音公开收藏夹) |
| `running` | 订阅在运行。最近一次扫描或投递是否成功，可以查看 `last_scan` 和 `last_delivery` |
| `paused` | 配置里是 `"enabled": false`，改成 `true` 后重启可恢复 |
| `pending_count` 大于 `0` | 有待发事件。查 `last_delivery` 看最近一次投递的结果、失败原因或下一次重试时间 |
| `last_delivery.http_status` 为 `401`、`403` 或 `404` | 检查接收端的授权请求头或完整 URL。修正配置并重启后，原订阅会继续投递 |

修改配置后重启 Server。暂停订阅用 `enabled: false`，移除订阅时从数组删掉它。以相同的订阅 ID、平台、访问方式和收藏夹加回，可以接续原来的进度和待发事件，也会补扫期间加入且仍留在夹里的作品。绑定账号的订阅需要使用原账号。某个账号退出或过期时，其余订阅独立运行。原账号恢复后沿用原来的进度和运行设置。

## 手动扫描一次

在运行监听的设备上，用同一个系统账号和数据目录执行命令。订阅 ID 可从 `opensocial watch status --all-platforms` 中的 `id` 取得。

```bash
opensocial watch run-now
opensocial watch run-now --subscription-id "订阅 ID"
```

命令将请求交给正在运行的监听进程。省略 ID 时触发全部已启用订阅并逐条返回结果。指定 ID 时扫描该订阅。返回 `scheduled` 表示请求已接收，`coalesced` 表示这次请求已并入正在等待或进行的扫描。全部刷新时，`paused` 表示跳过暂停订阅，`waiting_for_account` 表示需要恢复绑定账号，`waiting_for_guest` 表示需要导入抖音游客会话，`unavailable` 表示该请求未收到监听进程的响应。

通过 `opensocial watch status --all-platforms` 查看最近扫描和投递结果，监听日志会标记手动扫描。提前完成的手动扫描保留原定时点，跨过定时点时由这一轮一并处理。发现新增作品时沿用订阅的去重记录和 webhook。

监听未运行时需先启动 Server。订阅不存在时请核对 ID，订阅暂停时需启用后重启。指定单条订阅时，若收到 `AUTH_REQUIRED`，按提示恢复绑定账号、官方 CLI 授权或导入新的抖音游客会话。

## 在本机试收通知

如果你还没有 Webhook 服务，可以在运行监听的电脑上另开一个终端，启动临时接收端。下面的命令适用于 macOS 和 Linux，只监听本机。

```bash
node -e '
const http = require("node:http")
http.createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/webhook") {
    res.writeHead(404).end()
    return
  }
  let body = ""
  req.setEncoding("utf8")
  for await (const part of req) body += part
  try {
    const { subscription_id, title, url } = JSON.parse(body)
    console.log(JSON.stringify({ subscription_id, title, url }))
    res.writeHead(204).end()
  } catch {
    res.writeHead(400).end()
  }
}).listen(8787, "127.0.0.1", () => console.log("http://127.0.0.1:8787/webhook"))
'
```

保持这个终端打开。将[订阅示例](../README.md#订阅公开收藏夹)里的 `webhook.url` 改成 `http://127.0.0.1:8787/webhook`，启动监听。首轮登记完成后，向自己的目标收藏夹新增一条作品，等待扫描或手动触发。接收端的终端会显示订阅 ID、作品链接和可用的标题。

这条命令只在终端展示结果。测试完毕后，先停止监听或换成正式接收地址并重启监听，再在接收端终端按 `Ctrl+C` 退出。

## Webhook 接收和重试

两个平台都用 `POST` 发送 JSON。事件包括 `event_id`、`subscription_id`、`platform`、`folder_id`、`folder_name`、`discovered_at`、`item_id` 和 `url`。平台提供标题或作者时，还会附上 `title` 或 `author`。`discovered_at` 是 Server 发现作品的时间。接收端可用 `subscription_id` 对照订阅配置，区分本机账号、游客和官方 CLI 来源。

下面是一条 B 站游客订阅的通知示例。接收端应将 ID 保留为字符串。

```json
{
  "event_id": "bf74d30fb05086aca4a6c4375e1a1046db981d9a843889a38fab36de7594b62b",
  "subscription_id": "bili-public",
  "platform": "bilibili",
  "folder_id": "123456",
  "folder_name": "稍后看",
  "discovered_at": "2026-12-01T01:00:00.000Z",
  "item_id": "BV1Example01",
  "url": "https://www.bilibili.com/video/BV1Example01",
  "title": "摄影基础",
  "author": "示例作者"
}
```

通知中的 `folder_name` 和 `folder_id` 同层。名称取自发现作品时的平台扫描结果，平台未提供时使用配置中的 `folder_name`，两处都缺失时为 `null`。`metadata` 没有预设字段。省略它时，通知也省略该字段。显式配置 `"metadata": {}` 时，通知携带空对象。

例如，配置中的 `metadata.category` 会随每条通知原样发送。接收端可以用它给作品分类。请勿在 `metadata` 中放入密钥。

事件进入待发队列时就保存名称和自定义字段。改夹名、改配置或重启后重试，已经入队的事件仍发送原内容。

接收端返回任意 HTTP `2xx` 就确认成功。连接失败、超时、限流或返回 `5xx` 时，Server 保存待发事件并延迟重试。重试继续使用原 `event_id`，接收端可以按它去重。修复接收地址或请求头时，沿用同一订阅的 ID、平台、账号和收藏夹，重启后会用新配置继续处理待发事件。

## 数据目录

数据默认保存在运行命令的机器上的 `~/.opensocialcli`。可以用 `OPENSOCIAL_HOME` 指定另一个目录。每个账号的凭证按稳定 ID 保存在 `accounts/<平台>/profiles/<稳定账号ID>.json`。导入的抖音游客会话单独保存在 `accounts/douyin/guest.json`。默认账号偏好保存在 `client/account.json`，订阅进度和待发事件保存在 `watch/`。重启监听时沿用同一数据目录，即可继续扫描和投递。
