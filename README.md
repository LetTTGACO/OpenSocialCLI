# OpenSocialCLI

在终端里查看抖音和 B 站的收藏，或订阅一个收藏夹，有新作品时自动把链接发到你自己的服务。

比如，你在手机上把一条视频收藏到「稍后看」。电脑上的 OpenSocialCLI 下次扫描时发现这条视频，就会把链接、收藏夹名称和平台提供的标题、作者发给你的阅读列表服务。

```mermaid
flowchart LR
    A["抖音或 B 站收藏夹"] -->|定时扫描| B["OpenSocialCLI"]
    B -->|发现新作品| C["你的 Webhook 接收端"]
    B -.->|首次扫描| D["只登记已有作品"]
```

[安装](#安装) · [查看自己的收藏](#查看自己的收藏) · [订阅公开收藏夹](#订阅公开收藏夹) · [完整使用指南](docs/guide.md)

## 安装

需要 [Node.js](https://nodejs.org/) **24 或更高版本**和 npm。先运行 `node --version` 查看版本。如果低于 24，请先升级 Node.js，再从 GitHub 安装当前主线版本。

```bash
npm install --global https://github.com/LetTTGACO/OpenSocialCLI/archive/refs/heads/main.tar.gz
opensocial --version
opensocial --help
```

安装后使用的命令叫 `opensocial`。只想订阅公开收藏夹，可以[跳过登录](#订阅公开收藏夹)。

## 查看自己的收藏

运行下面的命令，选择抖音或 B 站，用对应的手机 App 扫码。B 站可直接在终端扫码。抖音扫码需要有图形界面的 Chrome。

```bash
opensocial auth login
opensocial user favorites folders
```

第二条命令会列出收藏夹的名称和 ID。把下面的「稍后看」换成你的收藏夹全名。

```bash
opensocial user favorites list --folder-name "稍后看"
```

结果里的 `items` 是作品列表，每条都有作品 ID 和链接。碰到同名收藏夹时，改用 `opensocial user favorites list --folder-id 123456`，把数字换成目标 ID。

还可以[添加多个账号](docs/guide.md#登录和选择账号)、[订阅自己的私密收藏夹](docs/guide.md#同时监听-b-站和抖音)，或[通过抖音官方 CLI 订阅账号的全部收藏](docs/guide.md#用抖音官方-cli-订阅账号的全部收藏)。

## 订阅公开收藏夹

以 B 站为例。你需要一个游客可见的公开收藏夹和一个 **Webhook**，也就是能接收 HTTP POST 通知的地址。还没有接收服务，可以先[在本机试收一条通知](docs/guide.md#在本机试收通知)。

### 1. 写一份订阅配置

将下面的内容保存为 `subscriptions.json`。把 `folder_id` 换成收藏夹链接中 `favlist?fid=` 或 `list/ml` 后的数字，保留引号。把 `webhook.url` 换成你的接收地址。

```json
{
  "subscriptions": [
    {
      "id": "bili-public",
      "platform": "bilibili",
      "type": "guest-folder",
      "folder_id": "123456",
      "interval_seconds": 300,
      "webhook": {
        "url": "https://receiver.example/webhook"
      }
    }
  ]
}
```

### 2. 启动监听

在配置文件所在目录运行下面的命令。保持这个终端打开，监听进程会每隔约 5 分钟扫描一次。

```bash
opensocial server --config ./subscriptions.json
```

在同一台设备上另开一个终端，使用同一系统账号查看状态。

```bash
opensocial watch status --all-platforms
```

### 3. 确认收到新作品

**首次扫描只登记已有作品。** 等 `bili-public` 的 `baseline_ready` 变为 `true`。如果是自己的公开收藏夹，可以加一条之前没收藏过的作品。订阅别人的收藏夹时，等对方更新即可。

想立即检查新增内容，可以手动扫描一次。

```bash
opensocial watch run-now --subscription-id bili-public
```

接收端收到 [JSON 通知](docs/guide.md#webhook-接收和重试)并返回 HTTP `2xx` 后，状态里的 `last_delivery.status` 会显示 `delivered`。如果没有收到，先检查 `last_scan` 和 `pending_count`，再看[排查步骤](docs/guide.md#查看状态暂停和恢复)。

按 `Ctrl+C` 停止监听。修改配置后重新启动。用相同的数据目录、订阅 ID 和目标重启时，会沿用之前的进度。

## 订阅抖音公开收藏夹

抖音需要一份游客凭证，无需扫码。把上面示例的 `platform` 改成 `douyin`，将 `id` 改为 `douyin-public`，填入抖音收藏夹 ID 和接收地址。

在装有 Chrome 的电脑上，**完整复制并执行下面的管道命令**。竖线左侧会输出凭证，右侧将它直接导入，避免凭证出现在终端或日志中。

```bash
opensocial auth export --guest --platform douyin --output - | opensocial auth import --input -
```

然后启动或重启监听。多条抖音游客订阅共用一份凭证，各自记录进度。看到 `waiting_for_guest` 时，重新导入即可。

如果用另一台机器长期监听，可以在桌面电脑上[导出游客凭证](docs/guide.md#按-id-订阅抖音公开收藏夹)或[导出账号凭证](docs/guide.md#跨设备使用同一账号)，通过 SSH 直接交给监听设备。监听设备无需启动浏览器，交接完成后桌面电脑可以关机。

## 使用须知

- 账号、游客凭证和订阅进度默认保存在 `~/.opensocialcli`。导入、监听和查看状态要使用相同的[数据目录](docs/guide.md#数据目录)。请妥善保管凭证和含授权信息的配置，详见[安全说明](SECURITY.md)。
- OpenSocialCLI 是独立项目。请只读取你有权访问的内容，遵守平台规则，合理设置扫描间隔。平台接口或可见性变化可能影响读取。

[使用指南](docs/guide.md) · [报告问题](https://github.com/LetTTGACO/OpenSocialCLI/issues) · [开发与贡献](CONTRIBUTING.md)

原创代码采用 [Apache License 2.0](LICENSE)。部分抖音辅助代码来自 [DouyinDataReview](https://github.com/ZhangYukwiver/DouyinDataReview)，保留原有 MIT 和 Apache-2.0 许可。详见[项目署名](NOTICE)与[第三方声明](src/vendor/douyindatareview/NOTICE.txt)。
