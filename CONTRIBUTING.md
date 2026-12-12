# OpenSocialCLI 开发与贡献指南

## 在本地运行

使用 Node.js 24 或更高版本。Node.js 22 在抖音分页响应中断时可能无法及时取消读取，首发版本从 Node.js 24 开始支持。

在源码根目录运行以下命令。

```bash
npm ci --ignore-scripts
node src/cli.js --help
npm run typecheck
npm test
```

测试使用本机模拟的平台响应、临时目录和 Webhook 接收端。抖音登录与游客导出测试还需要本机 Chrome，使用临时浏览器会话，无需登录或扫码。若使用其他位置的 Chrome 或 Chromium，请将 `OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE` 设为可执行文件的绝对路径。进程回收测试仅在 Linux 运行。

在命令行手动试运行时，可以为当前终端指定独立数据目录。

```bash
export OPENSOCIAL_HOME="$(mktemp -d)"
node src/cli.js auth list
node src/cli.js watch status --all-platforms
```

## 从哪里开始读代码

| 要修改的行为 | 入口 |
| --- | --- |
| 命令行参数与输出 | [cli.js](src/cli.js) |
| 账号选择与凭证交接 | [local-accounts.js](src/local-accounts.js)、[session-transfer.js](src/session-transfer.js) |
| B 站和抖音读取 | [bilibili.js](src/bilibili.js)、[douyin-reader.js](src/douyin-reader.js)、[douyin-open-cli.js](src/douyin-open-cli.js) |
| 订阅配置和监听进程 | [watch-config.js](src/watch-config.js)、[server.js](src/server.js) |
| 新增判定、进度保存与通知重试 | [folder-watch.js](src/folder-watch.js) |

## 验证安装包

在源码根目录打包，安装到临时目录，从命令行入口确认版本和帮助。下面的命令适用于 macOS 和 Linux。

```bash
tmp="$(mktemp -d)"
archive="$(npm pack --silent --pack-destination "$tmp")"
npm install --prefix "$tmp" --ignore-scripts "$tmp/$archive"
"$tmp/node_modules/.bin/opensocial" --version
"$tmp/node_modules/.bin/opensocial" --help
```

GitHub Actions 在 Ubuntu 上分别使用 Node.js 24 和 26 进行类型检查、回归测试和打包安装验证。

## 提交改动

1. 从最新的 `main` 建分支，一次解决一个问题。先阅读[术语表](CONTEXT.md)和[使用指南](docs/guide.md)。
2. 修复问题时补上能重现问题的测试。命令行集成测试放在 `test/`，跨进程辅助代码放在 `test-support/`。涉及通知时，请覆盖重启、重试和去重。
3. 运行上面的类型检查和测试。改动安装或入口文件时，再按上面的步骤打包安装，检查 `opensocial --version` 和 `opensocial --help`。
4. 向 `main` 提交 Pull Request，说明改动前后的行为、验证结果和仍未覆盖的场景。行为变化请附上相应的文档更新。

反馈问题时请提供 CLI 版本、系统、平台、最小复现步骤和脱敏后的错误信息。用虚构值替换账号、订阅 ID、接收地址和授权信息。请勿上传登录二维码、完整会话、真实配置或数据目录。
