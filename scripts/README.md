# 脚本维护说明

所有命令从仓库根目录运行。`package.json` 登记开发、构建和验收入口。脚本间的共享模块由调用方导入。开发与发布工具链按项目 README 和 `packageManager` 准备，发行目标为 Windows x64。

## 构建与发布

| 入口或脚本                                                   | 职责                                                                  |
| ------------------------------------------------------------ | --------------------------------------------------------------------- |
| `pnpm build`                                                 | 类型检查及 Electron Main、Preload、Renderer 构建                      |
| `pnpm package:win`                                           | 编译、安装锁定的 Electron 二进制并生成 `dist/win-unpacked/`           |
| `pnpm release:win`                                           | 依次运行安装包验收，生成并校验安装器、Feed、Full/Delta 和公司目录资产 |
| `pack-velopack.mjs`                                          | 编排 Windows 发布资产生成                                             |
| `resolve-velopack-baseline.mjs`、`release-proxy.mjs`         | 解析正式发布基线及访问发布网络                                        |
| `finalize-velopack-assets.mjs`、`company-catalog-assets.mjs` | 整理更新资产，生成并校验公司目录 manifest                             |
| `cleanup-release-output.mjs`                                 | 发布成功后按固定清单清理中间产物                                      |

`package:win` 显式调用 Electron 官方 `install-electron`，再将 `node_modules/electron/dist` 交给 electron-builder。下载器使用构建进程的 Node 网络栈。代理通过终端中的 `ELECTRON_GET_USE_PROXY`、`HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY` 配置，凭据由本机环境提供。

生产依赖的裁剪规则集中在 `package.json` 的 `build.files`，原生加载位置由 `asarUnpack` 安排。安装包内容检查验证 SQLite、Velopack Windows x64、Canvas 原生模块及 ICU、PDF worker 和许可文件，逐字节比较 PDF.js 字体、CMap、WASM、ICC，并使用包内依赖执行 PDF 文本提取与 PNG 截图。调试映射移除后，第三方堆栈使用编译后行号。

最终发布资产位于 `dist/velopack/`。发布成功后的中间目录由清理脚本统一收尾，失败产物供排查使用。单独重跑安装包验收前，执行 `pnpm package:win` 重新准备程序目录。

## 持续回归

| 入口                              | 覆盖范围                                                                           |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| `pnpm test`                       | 自动发现 `scripts/*.test.mjs`，随后通过 Electron 对应 SQLite ABI 运行 Vitest       |
| `pnpm test:watch`                 | Electron 环境中的 Vitest 监听                                                      |
| `pnpm test:mcp:package`           | 双 MCP 协议、工具与权限边界、系统 Edge、动态网页、缺少 Edge 的错误语义及包内容检查 |
| `pnpm test:mcp:launcher`          | 构建启动器，验证更新、根启动器 MCP 通道和生命周期                                  |
| `pnpm test:agent:package`         | 隔离 Responses 端点、工具续接、重启与压缩、并发队列、MCP、PDF、备份暂停与退出      |
| `pnpm test:exams:package`         | 出题、作答、评分、默认答案隔离和 PDF 导出                                          |
| `pnpm test:compatibility:package` | 正式历史版本的启动升级、加密备份导入、往返及数据保留                               |
| `pnpm test:onboarding:package`    | 两套引导、重启续接、语言主题、窗口尺寸、焦点及原生岗位网页协同                     |
| `pnpm test:desktop:package`       | 引导、基础桌面、启动错误、后台窗口、托盘和重复启动                                 |
| `pnpm test:diagnostics:package`   | MCP、Agent 和文件诊断的上下文、脱敏与输出隔离                                      |
| `pnpm test:discovery:local`       | 隔离 Session 网络、账号和历史弹窗、合成会话重启、MCP 冷启动及桌面复用              |
| `pnpm test:discovery:package`     | 九平台匿名采集门禁、零批次、零结果与历史界面                                       |

`run-vitest-electron.mjs` 与 `vitest-electron-entry.mjs` 负责 Electron 测试进程。构建和发布模块的 `*.test.mjs` 由测试通配符持续发现。`electron-download-proxy.test.mjs` 使用本地合成下载验证官方 Electron 下载器的 HTTPS CONNECT 代理支持。`build-dependencies.test.mjs` 使用实际安装的依赖验证 ASAR 目录打包、临时文件同步及异步清理和 Cheerio 选择器。

MCP 网页与文档截图场景需要系统 Edge Stable，启动器相关场景还需要 Rust 工具链及以下原生程序。

```powershell
cargo build --locked --manifest-path native/bootstrap/Cargo.toml --bin launcher
cargo build --locked --release --manifest-path native/bootstrap/Cargo.toml --bin uninstaller
```

兼容验收需要保留脚本引用的正式 Git 历史及 `tests/fixtures/` 冻结样本。正式迁移样本、原始导出代码和双 MCP 协议用例属于持续兼容契约，当前元数据从 `package.json`、持久化版本常量及内置目录读取。

历史验收覆盖 v1.0.0 至 v2.10.0 共 18 个正式版本。最近两个来源使用 v2.9.0 原始提交 `edf48d7` 和 v2.10.0 原始提交 `b6e0b28`，覆盖数据库 v9 至 v10 的启动升级及备份往返。引导安装包验收还覆盖发现页快捷新增、保存、打开和删除后重新保存，以及编辑弹窗与原生网页的遮挡恢复。

Rust 检查入口见 `AGENTS.md`。原生测试覆盖语言、安装控件布局、卸载确认、目录保护、启动和更新回滚。依赖审查同时核对完整锁文件与 Windows x64 依赖图。

MCP 公网验收使用 `https://example.com/` 强制动态读取、`https://playwright.dev/` 静态读取。异步脚本与 fetch 更新通过受控页面回归。Fake-IP 若返回 `198.18.0.0/15` 等非公网地址，会触发 `WEB_BLOCKED`。网络故障结合隔离诊断日志排查，恢复后重跑对应入口。

## 手动平台、模型及文档工具

真人网站和模型验收按当次明确授权执行，使用各自的隔离数据和会话。真实扫码由用户完成，实际执行范围按输出记录核对。

| 入口                                                              | 用途                                                                 |
| ----------------------------------------------------------------- | -------------------------------------------------------------------- |
| `node scripts/test-packaged-qr.mjs [平台] [app\|wechat]`          | 官方二维码创建、图片解码、等待状态、方式切换、刷新和取消             |
| `node scripts/test-packaged-qr-verification.mjs`                  | 官方验证网页、原生窗口、导航及手动关闭后的状态处理                   |
| `node scripts/test-ncss-live.mjs`                                 | 国家平台人工扫码、查询条件、续查、详情、保存、退出登录和重启复核     |
| `node scripts/test-agent-discovery-live.mjs --live-model`         | 真实模型驱动的岗位工具、扫码与验证恢复、原任务续查和自动续聊         |
| `node scripts/test-agent-discovery-live.mjs --live-model --queue` | 真实模型下的消息排队、容量、编辑删除、验证通知优先、重载、停止与恢复 |
| `node scripts/capture-screenshots.mjs`                            | 以真实 Renderer 和合成展示数据生成 `docs/screenshots/`               |

二维码和国家平台工具需要 `pnpm package:win` 产物及公网连接。真实模型工具先运行 `pnpm build`，读取开发环境已配置的模型端点和密钥，模型 API 调用由当次授权覆盖。其招聘网站交互使用独立 Session 中的本地合成页面。合成页面、二维码解码和未触发验证的执行，分别按其实际覆盖范围记录。

截图工具由 `screenshot-data.mjs` 提供内存 Preload 展示数据，通过 Vite 和系统 Edge 渲染页面。展示样例用于文档图片维护。

## 共享模块与隔离约定

| 模块                               | 调用关系与职责                                                    |
| ---------------------------------- | ----------------------------------------------------------------- |
| `packaged-test-helpers.mjs`        | 安装包脚本共享程序文件链接、引导、异步等待、注册表保护和合成 PDF  |
| `config-test-helpers.mjs`          | 合成测试配置的编码、解码及构建密钥接入                            |
| `workspace-header-check.mjs`       | 桌面验收中的跨页面标题栏按钮与布局检查                            |
| `exam-pdf-acceptance.mjs`          | 试卷包验收中的答案来源、多页 Markdown、两种答案位置及打印窗口释放 |
| `agent-offline-test-bootstrap.cjs` | 智能体包验收的受控 worker 启动与外部请求隔离                      |
| `test-launcher-update.mjs`         | 启动器测试与发布流程共用的更新和回滚检查                          |
| `assert-root-error-dialog.ps1`     | MCP 包验收中的 Windows 原生错误对话框断言                         |

安装包隔离目录只链接不可变程序文件，业务配置、数据库、附件、聊天、会话和日志由各场景独立创建。`APPDATA` 只隔离文件。涉及根启动器登记的场景另行核对真实 HKCU 登记的前后状态。

IPC 异步条件使用 `waitFor` 等待 Promise 完成，DOM 条件使用 `page.waitForFunction`。普通界面验收通过正式配置 IPC 选择语言。历史兼容验收保留来源配置语言，系统首选语言由桌面生命周期用例覆盖。版本与冻结样本按各自契约维护。

## 历史产物清理

`cleanup-project-history.ps1` 兼容 Windows PowerShell 5.1，按脚本内逐项登记的字面路径允许清单清理历史报告和专项 QA 产物，并保护业务数据与聊天记录。`-ListOnly` 可先查看候选，默认调用执行清理。

清单包括三组 `.runtime` 专项实验目录、PDF 验收图片、退役的本地探测脚本、更新实验室生成物及桌面的旧安装包。旧安装包按大小与 SHA-256 精确核对。同名文件身份不符时保留。目录链接仅删除链接本身。

运行前结束使用这些目录的实验进程。更新实验室保留源码、持续测试、设置和界面数据，清理生成物后启动时重新编译，发布文件需重新导入。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-project-history.ps1 -ListOnly
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-project-history.ps1
```
