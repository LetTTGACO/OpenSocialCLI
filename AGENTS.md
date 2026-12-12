# OpenSocialCLI

- 领域术语见 [CONTEXT.md](CONTEXT.md)。命令说明和订阅格式见[使用指南](docs/guide.md)。
- 命令从 `src/cli.js` 进入。平台读取、凭证交接、订阅配置、扫描与投递分别在 `src/` 的对应模块内。修改用户可见行为时，同步更新帮助、文档和测试。
- 使用临时数据目录、模拟平台和本地接收端测试。仓库内的示例只使用虚构身份和占位地址。不要提交会话、登录二维码、带授权信息的配置或真实平台响应。
- 使用 Node.js 22 或更高版本。提交前执行 `npm run typecheck` 和 `npm test`。浏览器测试需要 Chrome，详见[贡献指南](CONTRIBUTING.md)。
- 更新 `src/vendor/` 时核对来源、版本、署名和许可证，并检查打包结果。
