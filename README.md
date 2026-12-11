# webterm — 浏览器里的真终端

用户打开网页 → 在服务器上 `fork` 一个真实 shell（`pty`）→ 通过 WebSocket 实时收发 → xterm.js 渲染。

零第三方依赖：服务端只用 Python 标准库，WebSocket 协议手写；xterm.js 已下载到 `vendor/`，离线可用。

## 运行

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

## ⚠️ 安全说明（必读）

**这个程序的本质是：给能访问网页的人一个服务器 shell。** 请务必：

- 保持默认监听 `127.0.0.1`。要远程用，走 SSH 端口转发，不要直接 `--host 0.0.0.0`：
  ```bash
  ssh -L 8776:127.0.0.1:8776 user@server
  ```
- 每次启动 token 随机生成（也可用 `--token` 固定）。**拿到 URL 就等于拿到 shell**，别贴到群里。
- 需要多人/公网使用时，应自行加一层：反向代理 + HTTPS + 登录鉴权，并把 shell 跑在容器或低权限用户里。

## 架构

```
浏览器 (xterm.js)  ──WebSocket 二进制帧──>  server.py  ──pty 读/写──>  zsh/bash
      │                                        │
      └── {"type":"resize","cols","rows"} ─────┘   → ioctl(TIOCSWINSZ)
```

- 每次 WebSocket 连接 `fork` 一个独立 shell + pty，多个标签页互不影响。
- 终端输出原样塞进 WS 二进制帧；按键原样写回 pty（ANSI 颜色、Ctrl+C、方向键、vim 等全部可用）。
- 窗口尺寸改变通过 JSON 控制帧下发，`stty size` 与实际一致。
- 断连即 `SIGHUP` 回收 shell 及其子进程。

## 文件

| 文件 | 说明 |
|---|---|
| `server.py` | 服务端：HTTP 静态托管 + WebSocket 握手 + PTY 会话 |
| `index.html` | 前端：xterm.js 终端、状态灯、重连按钮 |
| `vendor/` | xterm.js 5.5.0 / addon-fit 0.10.0（本地化，离线可用） |
| `test_client.py` | 端到端测试：命令执行、TERM、ANSI、窗口尺寸、退出 |
| `test_sessions.py` | 会话隔离、错误 token 拒绝 |

## 测试

```bash
python3 server.py --port 8776 --token testtoken &
python3 test_client.py 8776 testtoken
python3 test_sessions.py 8776 testtoken 0
```

`test_client.py` 实测输出（本轮验证）：

```
[cmd] echo -> True
[env] True           # 真实 /dev/pts/N
[term] TERM -> True  # TERM=xterm-256color
[ansi] True
[winsize] 40 120 -> True
RESULT: PASS
```

## 已知限制

- 不支持 WebSocket 分片帧（浏览器不会发，第三方客户端需注意）。
- 无会话持久化：刷新页面即新 shell。需要 tmux 级持久化可让 shell 命令自带 `tmux new -A -s webterm`。
- 未内置 TLS，公网必须套反向代理。
