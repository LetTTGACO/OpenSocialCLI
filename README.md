# OpenSocialCLI

在终端查询抖音和 B 站收藏夹，或持续监听新增收藏，通过 Webhook 把作品链接发送到自己的服务。

例如，把视频放进「稍后看」收藏夹，监听进程就能把这条视频的链接、标题和作者发送给你的阅读列表服务。首次扫描只登记已有作品，之后才通知新增。同一条订阅会记住已经发现的作品，重启后继续处理。

## 选择使用方式

| 想做什么 | 使用方式 | 准备工作 |
| --- | --- | --- |
| 查收藏夹或列出夹内作品 | `user favorites` | 登录自己的抖音或 B 站账号 |
| 监听自己账号的某个收藏夹 | `account-folder` | 登录或导入账号凭证，取得稳定账号 ID 和收藏夹 ID |
| 监听 B 站公开收藏夹 | `guest-folder` | 只需要游客可读的收藏夹 ID |
| 监听抖音公开收藏夹 | `guest-folder` | 导入一份游客凭证，填写公开收藏夹 ID |
| 监听抖音账号的全部收藏 | `douyin-open-cli` | 在监听设备上单独安装并授权抖音官方 CLI |

OpenSocialCLI 是独立项目。请仅访问你有权读取的内容，遵守平台规则，合理设置扫描间隔。平台接口或权限变化可能导致读取失败。

## 从源码安装

需要 Node.js 22 或更高版本和 npm。下载源码并解压，或克隆仓库后，在项目根目录执行以下命令。

```bash
archive="$(npm pack --silent)"
npm install --global "./$archive"
opensocial --version
opensocial --help
```

抖音扫码登录和导出游客凭证会启动带图形界面的 Chrome。可用 `OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE` 指定 Chromium 路径。如果监听设备只能通过 SSH 访问，请在桌面电脑上[导出账号凭证](docs/guide.md#跨设备使用同一账号)或[导出游客凭证](docs/guide.md#按-id-订阅抖音公开收藏夹)，再导入监听设备。B 站扫码和使用已导入凭证的监听进程都可以直接在终端运行。

## 查询自己的收藏

```bash
opensocial auth login --platform bilibili
opensocial user favorites folders
opensocial user favorites list --folder-name "稍后看"
```

将「稍后看」换成第一条查询返回的完整夹名。同名收藏夹可用 `--folder-id` 指定。登录抖音时将平台换成 `douyin`。有多个账号时，可以通过 `--account` 选择，也可以[设置默认账号](docs/guide.md#登录和选择账号)。

## 订阅公开收藏夹

以 B 站为例，准备一个可以接收 HTTP POST 请求的 Webhook 地址。复制[示例配置](examples/subscriptions.example.json)为 `subscriptions.json`，换成实际的 `folder_id` 和 `webhook.url`。在 B 站公开收藏夹链接中，ID 是 `favlist?fid=` 或 `list/ml` 后的数字。

```bash
opensocial server --config ./subscriptions.json
```

保持该进程运行，在同一设备的另一个终端查看状态。

```bash
opensocial watch status --all-platforms
opensocial watch run-now --subscription-id bili-public
```

等 `baseline_ready` 变为 `true` 后，向该收藏夹加入一条作品，再执行一次手动扫描。接收端收到 JSON 后返回 HTTP `2xx` 确认。失败重试会沿用同一个 `event_id`，接收端可据此去重。

**订阅抖音公开夹时**，把示例中的 `platform` 改为 `douyin`，替换收藏夹 ID。在装有 Chrome 的电脑上导出游客凭证并导入监听设备。下面的 `watch-host` 代表你自己的 SSH 主机名。两台设备都需安装 OpenSocialCLI。

```bash
opensocial auth export --guest --platform douyin --output - |
  ssh watch-host 'opensocial auth import --input -'
```

在同一台电脑监听时，把管道右侧换成 `opensocial auth import --input -`。同一个数据目录下的抖音游客订阅共用这份会话，进度各自保存。请妥善保管导出内容和订阅配置，避免写入日志或提交到 Git。

## 继续阅读

- [使用指南](docs/guide.md)涵盖账号和游客凭证交接、三种订阅配置、通知格式、重试和故障排查。
- [领域术语](CONTEXT.md)说明公开 ID、稳定账号 ID 和新增作品的含义。
- [贡献指南](CONTRIBUTING.md)介绍如何运行测试和提交改动。[安全说明](SECURITY.md)列出敏感数据的处理和报告方式。

## 许可证与第三方代码

OpenSocialCLI 原创代码采用 [Apache License 2.0](LICENSE)。项目署名见 [NOTICE](NOTICE)。

部分抖音辅助代码来自 [DouyinDataReview](https://github.com/ZhangYukwiver/DouyinDataReview)，保留原作者的 MIT 和 Apache-2.0 许可。详见[来源和署名](src/vendor/douyindatareview/NOTICE.txt)以及[许可证原文](src/vendor/douyindatareview/licenses/)。
