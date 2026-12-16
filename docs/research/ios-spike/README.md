# iOS WebView 技术验证原型（参考用）

2026-12-16 技术验证（spike）的源码，**不是正式工程**，只作后续实现 iOS App 时的参考。结论与实测数据见上一级目录的 `ios-webview-spike-20261216.md`。

- `project.yml`：xcodegen 工程描述（纯 Swift，无第三方依赖）
- `Spike/`：最小 App：全屏 WKWebView、`app://` scheme handler（含 Range / 206）、页面 → 原生的日志回传
- `www/`：能力探测测试页（音频、TTS、语音识别、录音、存储持久化、`/api/*` 拦截等）
- `scripts/net-sampler.sh`：验证运行期间 App 无外网连接的采样脚本

未包含：编译产物、测试用 MP3、整份前端副本（验证时临时拷入，体积大且可再生成）。
