#!/usr/bin/env python3
"""
webterm - 浏览器里的真终端（零依赖）

架构:
  浏览器 xterm.js  <--WebSocket(二进制帧)-->  本进程  <--pty(读/写)-->  用户 shell

要点:
  * 每个 WebSocket 连接 fork 一个独立的 shell，绑定一个 pty。
  * 终端输出走 pty master -> 原样塞进 WS 二进制帧；按键原样写回 pty。
  * 窗口大小改变通过 JSON 控制帧 {"type":"resize","cols":N,"rows":M} 传，走 TIOCSWINSZ。
  * 仅监听 127.0.0.1（默认），访问需带一次性 token。
"""

import argparse
import base64
import fcntl
import hashlib
import json
import os
import pty
import select
import signal
import socket
import struct
import sys
import termios
import threading
import time

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

# ---------------------------------------------------------------- WebSocket

OP_CONT, OP_TEXT, OP_BIN, OP_CLOSE, OP_PING, OP_PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA


class WSError(Exception):
    pass


def recv_exact(sock, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise WSError("eof")
        buf.extend(chunk)
    return bytes(buf)


def ws_handshake(sock, request_headers):
    key = request_headers.get("sec-websocket-key")
    if not key:
        raise WSError("no key")
    accept = base64.b64encode(
        hashlib.sha1((key + WS_GUID).encode()).digest()
    ).decode()
    resp = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
    )
    sock.sendall(resp.encode())


def ws_send(sock, payload: bytes, opcode: int = OP_BIN):
    """服务端 -> 客户端，不加掩码。"""
    header = bytearray([0x80 | opcode])
    n = len(payload)
    if n < 126:
        header.append(n)
    elif n < (1 << 16):
        header.append(126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", n))
    sock.sendall(bytes(header) + payload)


def ws_recv(sock):
    """阻塞读一帧，返回 (opcode, payload)。"""
    b1, b2 = recv_exact(sock, 2)
    fin = b1 & 0x80
    opcode = b1 & 0x0F
    masked = b2 & 0x80
    length = b2 & 0x7F
    if length == 126:
        length = struct.unpack("!H", recv_exact(sock, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", recv_exact(sock, 8))[0]
    if length > 8 * 1024 * 1024:
        raise WSError("frame too large")
    mask = recv_exact(sock, 4) if masked else b"\x00\x00\x00\x00"
    data = recv_exact(sock, length) if length else b""
    if masked:
        data = bytes(c ^ mask[i % 4] for i, c in enumerate(data))
    # 分片按未分片处理（浏览器端每条消息都发完整帧）
    return opcode, data


# ---------------------------------------------------------------- PTY session

def set_winsize(fd, rows, cols):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass


def spawn_shell():
    """fork 一个跑到新 pty 上的 shell，返回 (master_fd, pid)。"""
    shell = os.environ.get("SHELL") or "/bin/bash"
    master, slave = pty.openpty()
    set_winsize(master, 30, 100)

    pid = os.fork()
    if pid == 0:
        # --- 子进程 ---
        try:
            os.close(master)
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
            os.dup2(slave, 0)
            os.dup2(slave, 1)
            os.dup2(slave, 2)
            if slave > 2:
                os.close(slave)
            env = dict(os.environ)
            env["TERM"] = "xterm-256color"
            env["COLORTERM"] = "truecolor"
            env.setdefault("LANG", "C.UTF-8")
            os.execvpe(shell, [shell], env)
        except BaseException:
            os._exit(1)
    # --- 父进程 ---
    os.close(slave)
    return master, pid


def close_pty(master, pid):
    try:
        os.kill(pid, signal.SIGHUP)
    except OSError:
        pass
    try:
        os.close(master)
    except OSError:
        pass
    try:
        os.waitpid(pid, os.WNOHANG)
    except OSError:
        pass


# ---------------------------------------------------------------- HTTP layer

def parse_headers(raw: bytes):
    lines = raw.split(b"\r\n")
    request_line = lines[0].decode("latin-1")
    headers = {}
    for line in lines[1:]:
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower().decode()] = v.strip().decode("latin-1")
    return request_line, headers


def send_http(sock, status, body: bytes, ctype="text/plain; charset=utf-8", extra=""):
    head = (
        f"HTTP/1.1 {status}\r\n"
        f"Content-Type: {ctype}\r\n"
        f"Content-Length: {len(body)}\r\n"
        f"Cache-Control: no-store\r\n"
        f"{extra}"
        "Connection: close\r\n\r\n"
    )
    sock.sendall(head.encode() + body)


def read_request(sock):
    """读到 \r\n\r\n。返回 (request_line, headers)。"""
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            return None, None
        buf += chunk
        if len(buf) > 64 * 1024:
            return None, None
    raw, _ = buf.split(b"\r\n\r\n", 1)
    return parse_headers(raw)


class Session(threading.Thread):
    """一个浏览器标签页 <-> 一个 shell。"""

    def __init__(self, sock, token_ok):
        super().__init__(daemon=True)
        self.sock = sock
        self.master, self.pid = spawn_shell()
        self.alive = True
        self.lock = threading.Lock()
        self.n = 0

    def send(self, payload, opcode=OP_BIN):
        with self.lock:
            try:
                ws_send(self.sock, payload, opcode)
            except OSError:
                self.alive = False

    def run(self):
        t_out = threading.Thread(target=self.pump_pty_to_ws, daemon=True)
        t_out.start()
        try:
            while self.alive:
                op, data = ws_recv(self.sock)
                if op == OP_CLOSE:
                    break
                if op == OP_PING:
                    self.send(data, OP_PONG)
                    continue
                if op == OP_PONG:
                    continue
                if op in (OP_TEXT, OP_BIN):
                    self.handle_input(data)
        except (WSError, OSError):
            pass
        finally:
            self.shutdown()

    def handle_input(self, data: bytes):
        # 控制消息：以 {"type": 开头且能解析成 JSON
        if data[:1] == b"{":
            try:
                msg = json.loads(data.decode())
            except (UnicodeDecodeError, json.JSONDecodeError):
                msg = None
            if isinstance(msg, dict) and "type" in msg:
                if msg["type"] == "resize":
                    set_winsize(
                        self.master,
                        int(msg.get("rows", 30)),
                        int(msg.get("cols", 100)),
                    )
                    return
                if msg["type"] == "input":
                    os.write(self.master, str(msg.get("data", "")).encode())
                    return
        # 原始按键字节
        os.write(self.master, data)

    def pump_pty_to_ws(self):
        try:
            while self.alive:
                r, _, _ = select.select([self.master], [], [], 0.2)
                if self.master in r:
                    try:
                        chunk = os.read(self.master, 65536)
                    except OSError:
                        chunk = b""
                    if not chunk:
                        self.send(b"\r\n\x1b[2m[\xe8\xbf\x9b\xe7\xa8\x8b\xe5\xb7\xb2\xe9\x80\x80\xe5\x87\xba]\x1b[0m\r\n", OP_BIN)
                        time.sleep(0.1)
                        break
                    self.send(chunk, OP_BIN)
        except OSError:
            pass
        finally:
            self.alive = False
            try:
                self.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def shutdown(self):
        self.alive = False
        close_pty(self.master, self.pid)
        try:
            self.sock.close()
        except OSError:
            pass


def serve_client(conn, token, here):
    try:
        request_line, headers = read_request(conn)
        if not request_line:
            return
        parts = request_line.split()
        if len(parts) < 2:
            return
        method, path = parts[0], parts[1]
        path_only = path.split("?", 1)[0]

        # token 校验：?t=xxx 或 Cookie
        qs = path.split("?", 1)[1] if "?" in path else ""
        qtoken = ""
        for kv in qs.split("&"):
            if kv.startswith("t="):
                qtoken = kv[2:]
        cookie = headers.get("cookie", "")
        if not qtoken and "t=" in cookie:
            qtoken = cookie.split("t=", 1)[1].split(";")[0]
        if qtoken != token:
            send_http(conn, "403 Forbidden", b"invalid token")
            return
        if qtoken:
            pass  # 已校验

        if path_only == "/" or path_only == "/index.html":
            with open(os.path.join(here, "index.html"), "rb") as f:
                body = f.read()
            send_http(conn, "200 OK", body, "text/html; charset=utf-8")
            return
        if path_only.startswith("/vendor/"):
            name = os.path.basename(path_only)
            full = os.path.join(here, "vendor", name)
            if not os.path.isfile(full):
                send_http(conn, "404 Not Found", b"not found")
                return
            ctype = (
                "text/css; charset=utf-8"
                if name.endswith(".css")
                else "application/javascript; charset=utf-8"
            )
            with open(full, "rb") as f:
                body = f.read()
            send_http(conn, "200 OK", body, ctype)
            return
        if path_only == "/ws":
            if headers.get("upgrade", "").lower() != "websocket":
                send_http(conn, "400 Bad Request", b"websocket only")
                return
            ws_handshake(conn, headers)
            Session(conn, True).run()
            return
        send_http(conn, "404 Not Found", b"not found")
    except (WSError, OSError):
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def main():
    ap = argparse.ArgumentParser(description="浏览器里的真终端")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8776)
    ap.add_argument("--token", default=None, help="固定 token（默认随机生成）")
    args = ap.parse_args()

    token = args.token or base64.urlsafe_b64encode(os.urandom(18)).decode().rstrip("=")
    here = os.path.dirname(os.path.abspath(__file__))

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((args.host, args.port))
    srv.listen(16)

    url = f"http://{args.host}:{args.port}/?t={token}"
    print(f"webterm 已启动 -> {url}", flush=True)
    if args.host not in ("127.0.0.1", "localhost"):
        print("⚠ 警告: 正在监听非本地地址，任何拿到 URL 的人都能得到 shell", flush=True)

    signal.signal(signal.SIGCHLD, signal.SIG_IGN)
    try:
        while True:
            conn, _ = srv.accept()
            threading.Thread(
                target=serve_client, args=(conn, token, here), daemon=True
            ).start()
    except KeyboardInterrupt:
        print("\nbye")
    finally:
        srv.close()


if __name__ == "__main__":
    main()