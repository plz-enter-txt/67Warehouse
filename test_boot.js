#!/usr/bin/env node
/**
 * 真实启动 v86 + linux4.iso，验证：
 *  1) WASM 能加载
 *  2) Linux 真的能引导
 *  3) screen_adapter.get_text_screen() 能拿到文本（这是方案成立的前提）
 * 用 Node 跑真实 libv86.js（它同时支持浏览器和 Node）。
 */
const path = require("path");
const fs = require("fs");
const vm = require("vm");

const V = path.join(__dirname, "pages", "_vendor");

// v86 在 Node 下走 node:fs/promises 读资源，直接 require 即可（UMD -> CommonJS）
const sandbox = {
  console, process, Buffer, setTimeout, clearTimeout, setInterval, clearInterval,
  TextDecoder, TextEncoder, require,
  fetch: global.fetch,
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
sandbox.window = sandbox;
sandbox.location = { protocol: "http:", href: "http://localhost/" };
sandbox.navigator = { platform: "Linux x86_64", userAgent: "node" };
sandbox.document = {
  createElement: () => ({ style: {}, classList: { add(){}, remove(){} }, getContext: () => null,
                          appendChild(){}, setAttribute(){}, addEventListener(){}, childNodes: [] }),
  createTextNode: () => ({}),
  body: { appendChild(){}, style: {} },
  documentElement: { style: {} },
  addEventListener(){},
};
sandbox.addEventListener = () => {};
sandbox.global = sandbox;
sandbox.setImmediate = setImmediate;
sandbox.clearImmediate = clearImmediate;
sandbox.performance = global.performance;
sandbox.AbortController = global.AbortController;
sandbox.AbortSignal = global.AbortSignal;
sandbox.fetch = global.fetch;
sandbox.Response = global.Response;
sandbox.Request = global.Request;
sandbox.Headers = global.Headers;
sandbox.URL = global.URL;
sandbox.Blob = global.Blob;
sandbox.removeEventListener = () => {};
sandbox.window.addEventListener = () => {};
sandbox.window.removeEventListener = () => {};
sandbox.document.removeEventListener = () => {};
vm.createContext(sandbox);
const libSrc = fs.readFileSync(path.join(V, "libv86.js"), "utf8");
vm.runInContext(libSrc, sandbox, {
  filename: "libv86.js",
  importModuleDynamically: async (specifier) => {
    const m = await import(specifier);
    return m;
  },
});
console.log("[1] libv86.js 加载 OK, V86 =", typeof sandbox.V86);

// v86 在 Node 下需要文件系统后端；它会用 fetch/XHR 读资源。
// 用本地 http 服务提供资源最稳妥。
const http = require("http");
const MIME = { ".js":"application/javascript", ".wasm":"application/wasm", ".bin":"application/octet-stream", ".iso":"application/octet-stream" };

const server = http.createServer((req, res) => {
  const name = req.url.split("?")[0].replace(/^\/+/, "");
  const file = path.join(V, name);
  if (!fs.existsSync(file)) { res.writeHead(404); res.end("nf"); return; }
  res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
                       "Content-Length": fs.statSync(file).size });
  fs.createReadStream(file).pipe(res);
});

server.listen(0, "127.0.0.1", async () => {
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/`;
  const F = (n) => path.join(V, n);
  console.log("[2] 资源服务:", base);

  let emu;
  try {
    emu = new sandbox.V86({
      wasm_path: F("v86.wasm"),
      memory_size: 32 * 1024 * 1024,
      vga_memory_size: 2 * 1024 * 1024,
      bios: { url: F("seabios.bin") },
      vga_bios: { url: F("vgabios.bin") },
      cdrom: { url: F("linux4.iso") },
      screen_container: null,
      autostart: true,
    });
  } catch (e) {
    console.error("FAIL: 创建 V86 失败 ->", e.message);
    server.close(); process.exit(1);
  }
  console.log("[3] V86 实例创建 OK (autostart)");

  let started = false, stopped = false;
  emu.add_listener("emulator-started", () => { started = true; });
  emu.add_listener("emulator-stopped", () => { stopped = true; });

  emu.add_listener("emulator-loaded", () => console.log("[3.5] emulator-loaded 事件"));

  const t0 = Date.now();
  const TIMEOUT = 100000;
  const iv = setInterval(() => {
    const secs = ((Date.now() - t0) / 1000).toFixed(0);
    let screen = null, err = null;
    try { screen = emu.screen_adapter && emu.screen_adapter.get_text_screen(); }
    catch (e) { err = e.message; }

    if (screen && screen.length) {
      const text = screen.join("\n");
      const nonEmpty = text.replace(/[\s\u0000]/g, "");
      if (nonEmpty.length > 20) {
        clearInterval(iv);
        console.log(`[4] ${secs}s 后拿到文本屏幕 (${screen.length} 行)`);
        console.log("---- 屏幕内容前 30 行 ----");
        screen.slice(0, 30).forEach((l, i) => {
          const t = l.replace(/\s+$/, "");
          if (t) console.log(String(i).padStart(2) + "| " + t);
        });
        console.log("---- 末尾 10 行 ----");
        screen.slice(-10).forEach((l, i) => {
          const t = l.replace(/\s+$/, "");
          if (t) console.log("  | " + t);
        });
        const hasLinux = /linux|busybox|sh\b|root|#|\$/i.test(text);
        console.log("[5] 文本含 shell/内核特征 ->", hasLinux);
        console.log("[6] emulator-started =", started, " stopped =", stopped);
        server.close();
        process.exit(hasLinux ? 0 : 1);
      }
    }
    if (Date.now() - t0 > TIMEOUT) {
      clearInterval(iv);
      console.error("FAIL: 超时，未拿到文本屏幕");
      console.error("screen:", screen ? screen.slice(0, 20) : err);
      server.close();
      process.exit(1);
    }
    if (secs % 10 === 0) console.log(`    ...${secs}s`);
  }, 1000);
});
