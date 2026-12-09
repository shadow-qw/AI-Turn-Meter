# AI Turn Meter 项目约定

## 本地构建与生效方式

- 用户偏好：修改菜单栏应用的 UI 或行为后，默认重新构建并重启本机安装的应用，让改动立即生效；无需每次再询问。
- 本机正式运行路径是 `/Applications/AI Turn Meter.app`。
- 常规完整构建命令：`npm run release:dmg`。
- Swift 检查命令：`npm run test:swift`。
- 本地生效流程：从生成的 DMG 中校验并复制 `AI Turn Meter.app` 到 `/Applications`；替换前把现有 `.app` 移为带时间戳的备份，替换后重启 `com.local.ai-turn-meter.daemon` 并执行 `open -n "/Applications/AI Turn Meter.app"`。
