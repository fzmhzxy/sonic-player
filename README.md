# 声波播放器（Sonic Player）

一个跨平台的音乐播放器：网页版可在电脑和手机浏览器使用，也可打包成 Android App。支持 Alist 云端曲库、本地音乐、歌单管理，以及推送到局域网内的达菲（Daphile）/ LMS 播放器播放。

纯前端实现，无需后端服务器；所有配置、令牌、歌单都保存在本机浏览器（localStorage），不会上传。

## 功能

- **Alist 云端曲库**：登录 Alist（Token 或用户名密码），浏览目录、在线播放、加载同名 `.lrc` 歌词。通过 Service Worker 代理注入 `Authorization` 头并转发 `Range` 请求，解决 `<audio>` 标签无法携带令牌和拖动进度的问题。
- **本地音乐**：导入本地文件或文件夹（或拖放），离线播放。
- **歌单**：新建歌单、加入/移除歌曲、重命名、删除；支持导出/导入 JSON 备份。
- **播放控制**：队列、收藏、随机/循环、进度与音量、按文件名解析歌手-标题。
- **达菲 / LMS 推流**：把 Alist 歌曲或整个列表推送到局域网内的达菲播放器，由达菲直接读取 Alist 音频。支持测试播放和连接诊断。

> 说明：浏览器的 `<audio>` 不支持 APE 格式，请使用 FLAC / MP3 等格式作为无损替代。

## 快速开始（网页版）

Service Worker 和 PWA 需要在安全上下文下运行，**不能直接双击 `index.html` 打开**（`file://` 协议下不工作）。请在目录内启动一个本地静态服务器：

```bash
# Python 3
python -m http.server 8765

# 或 Node.js（需要 npx）
npx serve -l 8765
```

然后浏览器访问 <http://localhost:8765/>。手机上访问时，需用电脑的局域网 IP（如 `http://192.168.1.50:8765/`），并确保手机与电脑在同一网络。

首次使用：

1. 打开「设置」，填入你的 Alist 地址、Token（或用户名 + 密码）和起始路径，连接后即可浏览曲库。
2. 若要推送到达菲：在同一设置里填入达菲地址（如 `http://192.168.1.50:9000`）和播放器 ID，可用「自动发现」获取 ID，或到达菲 Web 界面「设置 → 播放器」查看。

## 达菲 / LMS 推流说明

- 达菲内置 LMS，通过 `POST /jsonrpc.js` 的 `slim.request` 方法控制。
- 推送时由**达菲设备直接读取 Alist 音频**，因此 Alist 地址必须是达菲能访问到的（通常是局域网地址），音频无需经过手机/电脑。
- 达菲服务默认不返回 CORS 头，因此：
  - **网页版**：下发命令用 `no-cors` 可以送达并播放，但读回播放状态会被浏览器拦截，界面可能提示"推送失败"——这是反馈显示的局限，**实际已经推送成功**。
  - **Android App**：通过 Capacitor 原生 HTTP 插件读取状态，可得到准确反馈。
- 若推送后没声音，多半是达菲访问不到 Alist 直链（地址不可达或签名过期），请检查 Alist 地址是否为达菲可达的内网地址。
- 设置里的「🔍 诊断连接」会逐项显示环境、地址、插件可用性和达菲状态，便于排查。

## 文件结构

```
.
├── index.html / style.css / app.js / sw.js / manifest.json / icon.svg   # 网页版源码（直接运行）
├── capacitor.config.json / package.json                                # Capacitor 项目配置
├── www/                                                                # 供 cap sync 复制到 App 的网页资源
├── android/                                                            # 完整 Android 原生工程源码
├── 声波播放器.apk                                                       # 现成安装包（Debug 版）
├── README.md / LICENSE / .gitignore
```

网页版源码同时放在根目录和 `www/`；**改动网页代码后需同步到 `www/`**，再执行 cap sync。

## 打包 Android App

仓库已包含完整的 `android/` 原生工程源码，可直接在 Android Studio 打开，或用命令行构建。

- 构建环境：**JDK 17**、**Android SDK 34**、Gradle 8（wrapper 已包含，无需单独安装）。
- 从 `android/local.properties.example` 复制出 `android/local.properties`，把 `sdk.dir` 改成你本机 Android SDK 路径（该文件已被 git 忽略，不会提交）。
- `capacitor.config.json` 关键配置（供参考，通常无需改动）：
  - `server.androidScheme: "http"` —— 页面跑在 `http://localhost`，避免向 http 达菲发请求时被"混合内容"策略拦截。
  - `plugins.CapacitorHttp.enabled: true` —— 启用原生 HTTP 插件，使 App 内 `fetch` 走原生层，绕过 CORS 并可读响应。
  - `server.cleartext: true` 与 `android.allowMixedContent: true` —— 允许明文与混合内容访问局域网设备。

命令行打包步骤：

```bash
npm install
npx cap sync android
cd android && ./gradlew assembleDebug
```

产物在 `android/app/build/outputs/apk/debug/app-debug.apk`。若不想装 Node 环境，直接用现成的 `声波播放器.apk` 即可（Debug 版，可正常安装使用）。

## 隐私

- 不预置任何 Alist 地址、Token 或达菲设备信息，所有连接信息由使用者自行填写。
- Alist 令牌与歌单仅保存在本机浏览器的 localStorage 中，不会上传到任何服务器。

## 许可证

MIT License，详见 [LICENSE](LICENSE)。欢迎提交 Issue 和 Pull Request 一起完善。
