# 参与 OpenSocialCLI

## 在本地运行

安装 Node.js 22 或更高版本，在源码根目录执行以下命令。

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

## 提交改动

1. 从最新的 `main` 建分支，一次解决一个问题。先阅读[术语表](CONTEXT.md)和[使用指南](docs/guide.md)。
2. 修复问题时补上能重现问题的测试。命令行集成测试放在 `test/`，跨进程辅助代码放在 `test-support/`。涉及通知时，请覆盖重启、重试和去重。
3. 运行上面的类型检查和测试。改动安装或入口文件时，再按 [README](README.md) 打包安装，检查 `opensocial --version` 和 `opensocial --help`。
4. 向 `main` 提交 Pull Request，说明改动前后的行为、验证结果和仍未覆盖的场景。行为变化请附上相应的文档更新。

反馈问题时请提供 CLI 版本、系统、平台、最小复现步骤和脱敏后的错误信息。用虚构值替换账号、订阅 ID、接收地址和授权信息。请勿上传登录二维码、完整会话、真实配置或数据目录。
