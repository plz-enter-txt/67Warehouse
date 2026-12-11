# webterm — 浏览器里的 Linux 终端

两套实现，都提供"在网页里执行真实命令"：

| 方案 | 终端在哪 | 需要后端 | 部署 |
|---|---|---|---|
| **Pages 静态版**（`pages/`） | 访客浏览器里的真 Linux 虚拟机（v86/WASM） | ❌ 不需要 | GitHub Pages，纯静态 |
| **Python 版**（仓库根目录） | 服务器上的真 shell（`pty`） | ✅ 需要 | 自行部署 |

---

## 一、Pages 静态版（推荐，无需服务器）

整个 Linux 系统以 WebAssembly 形式跑在**访客的浏览器里**——没有后端、不需要联网、访客之间天然隔离。

- 在线地址：<https://plz-enter-txt.github.io/67Warehouse/>
- 源码：`pages/index.html` + `pages/_vendor/`

### 架构

```
浏览器
 ├── xterm.js          渲染终端文本
 └── v86 (WASM)        真实 x86 虚拟机
      └── linux4.iso   完整 Linux 内核 + rootfs
```

内核的 VGA 文本输出经 `screen_adapter.get_text_screen()` 读出，逐行 diff 后写进 xterm.js；
键盘输入经 `keyboard_adapter.simulate_char/press` 注入客户机。

### 本地预览

```bash
cd pages && python3 -m http.server 8080
# 浏览器打开 http://127.0.0.1:8080/
```

注意：**必须用 http 服务打开**，直接 `file://` 打开会因为 WASM/镜像的同源限制而加载失败。

### 验证

```bash
node --experimental-vm-modules test_regression.js
```

真实启动 v86 + Linux，等 shell 提示符出现，注入命令并核对屏幕输出。

### 已知限制

- 启动需下载约 10 MB 资源（wasm + 镜像），首次稍慢。
- VGA 文本模式为 80×25，不随窗口自适应。
- 客户机为只读 CDROM 启动的 Linux 4.16（i686），没有持久化存储。
- 键盘注入走 v86 的 keycode 映射，组合键（如 Ctrl+C）需逐个确认。

---

## 二、Python 版（服务器真 shell）

用户打开网页 → 在服务器上 `fork` 一个真实 shell（`pty`）→ WebSocket 实时收发 → xterm.js 渲染。

零第三方依赖：服务端只用 Python 标准库，WebSocket 协议手写。

### 运行

```bash
python3 server.py                     # 默认 127.0.0.1:8776，随机 token
python3 server.py --port 9000         # 换端口
python3 server.py --host 0.0.0.0      # ⚠ 见下方安全说明
```

启动后终端会打印带 token 的地址：

```
webterm 已启动 -> http://127.0.0.1:8776/?t=xxxxxxxx
```

浏览器打开该地址 → 点「打开终端」→ 进入 shell。

### 验证

```bash
python3 server.py --port 8776 --token testtoken &
python3 test_client.py 8776 testtoken
python3 test_sessions.py 8776 testtoken 0
```

### ⚠️ 安全说明（必读）

**这个程序的本质是：给能访问网页的人一个服务器 shell。** 请务必：

- 保持默认监听 `127.0.0.1`。要远程用，走 SSH 端口转发，不要直接 `--host 0.0.0.0`：
  ```bash
  ssh -L 8776:127.0.0.1:8776 user@server
  ```
- 每次启动 token 随机生成（也可用 `--token` 固定）。**拿到 URL 就等于拿到 shell**，别贴到群里。
- 需要多人/公网使用时，应自行加一层：反向代理 + HTTPS + 登录鉴权，并把 shell 跑在容器或低权限用户里。

---

## 文件

| 文件 | 说明 |
|---|---|
| `pages/index.html` | Pages 版前端（v86 + xterm.js） |
| `pages/_vendor/` | v86 运行时、Linux 镜像、xterm.js（本地化，离线可用） |
| `server.py` | Python 版服务端：HTTP + WebSocket + PTY 会话 |
| `index.html` / `vendor/` | Python 版前端 |
| `test_regression.js` | Pages 版端到端测试（真启动 Linux 并执行命令） |
| `test_page.js` | Pages 版前端逻辑测试（DOM 桩） |
| `test_client.py` / `test_sessions.py` | Python 版测试 |
| `.github/workflows/pages.yml` | Pages 自动部署 |

## 第三方资源

- [v86](https://github.com/copy/v86)（BSD）—— x86 模拟器
- [xterm.js](https://xtermjs.org/)（MIT）—— 终端渲染
- Linux 镜像 `linux4.iso` —— v86 项目提供
