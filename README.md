# 砚台 · LaTeX 写作台

在 macOS 上编辑论文、编译和预览 PDF。论文保存在你选择的文件夹里。

## 打开砚台

双击 [砚台.app](./dist-app/砚台.app)，也可以把它拖到「应用程序」。保存后按 ⌘Q 退出。编译论文需要本机安装 [Tectonic](https://tectonic-typesetting.github.io/book/latest/index.html)，首次使用可能需要联网下载 TeX 资源。砚台会依次查找 `TECTONIC_BIN`、`PATH`、Homebrew（`/opt/homebrew/bin`、`/usr/local/bin`）、MacPorts（`/opt/local/bin`）、`~/.cargo/bin` 和 Codex 运行时自带的 `~/.cache/codex-runtimes/*/dependencies/native/tectonic/`。

导出的 PDF、投稿 ZIP 和合并后的 `.tex` 保存在「下载」文件夹，完成后在 Finder 中选中。

[新手教程](./docs/新手教程.md) · [功能说明](./docs/使用指南.md) · [开发路线图](./docs/开发路线图.md)

## 目录导航

| 路径 | 用途 |
| --- | --- |
| `dist-app/砚台.app` | 本地打包生成的桌面应用，不随 Git 分发 |
| `src-tauri/src/` | 桌面窗口、Rust 本地服务、文件和编译管理 |
| `src/` | 编辑器、预览、搜索与界面样式 |
| `server/` | 用于兼容性测试和调试的 Node 服务 |
| `scripts/` | 打包、资源复制和端到端检查 |
| `test/` | 自动化测试 |
| `docs/` | 使用说明、需求、设计约定和开发计划 |

## 从源码构建

准备 Node.js 22.12+、Rust 和 Xcode 命令行工具。在仓库根目录运行 `npm ci`，再运行 `npm run app:build`。构建会更新本地应用，请先保存文档并退出砚台。

- `npm start` 构建并启动 Rust 浏览器开发服务，按 Control+C 停止。
- `npm run start:node` 启动兼容版 Node 服务。
- `npm test` 用 Node 服务运行接口测试，`npm run test:rust` 用同一套用例测试桌面版的 Rust 服务（默认使用 `dist-app` 里的二进制，`YANTAI_RUST_BIN=src-tauri/target/release/yantai-latex` 可指定其他构建）。两个服务实现同一份接口约定，改动任何一边都要两套都通过。
- 用 `npm run test:e2e` 和 `npm run test:ui` 检查实际编译和浏览器操作。

`dist/`、`src-tauri/target/` 和 `node_modules/` 由工具生成。不要把论文放在构建目录中。

## 桌面开发

- `src/ui/` 存放工作区、对话框和布局样式，`src/core/state.js` 保存编辑状态。
- `src/editor/` 负责 LaTeX 检查、公式、命令、粘贴与字数统计。`src/search/` 和 `src/compiler/` 分别提供替换预览和诊断工具。
- 桌面窗口固定从本机端口 38217 打开页面（被占用时改用随机端口），这样最近项目、主题和光标位置等偏好在重启后仍然保留。可用 `YANTAI_DESKTOP_PORT` 修改。
- `server/templates/` 存放起步模板，Node 服务启动时读取，Rust 服务构建时嵌入，两边始终一致。
- 编译超时按「多久没有输出」计算（全文 180 秒、选段 120 秒），首次编译下载字体时不会被中途终止；单次编译最长 15 分钟。
- `src-tauri/src/build_cache.rs` 在进程内保留最近一次成功编译的记录。保存触发的自动编译会合并连续请求。项目输入、PDF 或 SyncTeX 变化后重新编译。手动编译始终执行 Tectonic。
- 复用范围限于项目内文件，排除 `.latex-tools/`。大文件按大小和修改时间判断，扫描超过 4000 项、包含符号链接或无法完整读取时放弃复用。外部字体、工具链或项目外依赖变化后，请手动编译。
- 先运行 `npm run app:build`，再执行 `npm test`、`npm run test:rust` 和 `npm run test:desktop`。桌面测试使用应用内的二进制和静态资源，在临时 Chrome 环境里运行。另行检查原生窗口和系统菜单。

## 公开发布

本地使用只需 `npm run app:build`。正式发布前需安装带私钥的 Developer ID Application 证书，并在钥匙串中配置 notarytool。将 `YANTAI_SIGN_IDENTITY` 设为证书完整名称，`YANTAI_NOTARY_PROFILE` 设为钥匙串配置名。请勿将密码或私钥写入仓库。

仅在准备向 Apple 提交程序公证时运行 `npm run app:release`。脚本会重新构建、签名、提交公证并验证票据。成功后交付 `dist-app/砚台.zip`，本地 `.app` 保持临时签名。
