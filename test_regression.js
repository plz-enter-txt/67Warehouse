#!/usr/bin/env node
/**
 * 完整验证：v86 引导 Linux -> 进入 shell -> 执行命令 -> 看到输出。
 * 这是方案成立的最终验收。
 */
const path = require("path");
const fs = require("fs");
const vm = require("vm");

const V = path.join(__dirname, "pages", "_vendor");
const F = (n) => path.join(V, n);

const sandbox = {
  console, process, Buffer, setTimeout, clearTimeout, setInterval, clearInterval,
  TextDecoder, TextEncoder, require, fetch: global.fetch,
  AbortController, AbortSignal, Response, Request, Headers, URL, Blob,
  performance: global.performance,
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
sandbox.window = sandbox;
sandbox.global = sandbox;
sandbox.setImmediate = setImmediate;
sandbox.clearImmediate = clearImmediate;
sandbox.location = { protocol: "http:", href: "http://localhost/" };
sandbox.navigator = { platform: "Linux x86_64", userAgent: "node" };
sandbox.document = {
  createElement: () => ({ style: {}, classList: { add(){}, remove(){} }, getContext: () => null,
                          appendChild(){}, setAttribute(){}, addEventListener(){}, childNodes: [] }),
  createTextNode: () => ({}),
  body: { appendChild(){}, style: {} },
  documentElement: { style: {} },
  addEventListener(){}, removeEventListener(){},
};
sandbox.addEventListener = () => {};
sandbox.removeEventListener = () => {};

vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(V, "libv86.js"), "utf8"), sandbox, {
  filename: "libv86.js",
  importModuleDynamically: async (spec) => await import(spec),
});

if (typeof sandbox.V86 !== "function") { console.error("FAIL: no V86"); process.exit(1); }

const emu = new sandbox.V86({
  wasm_path: F("v86.wasm"),
  memory_size: 32 * 1024 * 1024,
  vga_memory_size: 2 * 1024 * 1024,
  bios: { url: F("seabios.bin") },
  vga_bios: { url: F("vgabios.bin") },
  cdrom: { url: F("linux4.iso") },
  screen_container: null,
  autostart: true,
});
console.log("[1] V86 已创建");

const screenText = () => {
  try { return emu.screen_adapter.get_text_screen(); } catch (e) { return []; }
};
const dump = (tag) => {
  const s = screenText();
  const t = s.map(l => l.replace(/\s+$/, "")).filter(Boolean);
  console.log(`---- ${tag} (${t.length} 非空行) ----`);
  t.slice(-14).forEach(l => console.log("  " + l));
};

// 键盘注入（模拟 xterm 的按键 -> v86）
function typeText(s) {
  const ka = emu.keyboard_adapter;
  for (const ch of s) {
    if (ch === "\n") { ka.simulate_press(13); }
    else if (ch >= " " && ch <= "~") { ka.simulate_char(ch); }
  }
}
function press(k) { emu.keyboard_adapter.simulate_press(k); }

let last = "";
let phase = "boot";
const t0 = Date.now();

const iv = setInterval(() => {
  const text = screenText().join("\n");
  const secs = ((Date.now() - t0) / 1000).toFixed(0);

  if (phase === "boot") {
    // zsh 提示符 "~%"，bash "$"/"#"；只要屏幕上出现过即算已启动
    const hasPrompt = /~%|\$\s*$|^\s*#\s*$/m.test(text) || text.includes("~%");
    if (hasPrompt) {
      console.log(`[2] ${secs}s: 检测到 shell 提示符`);
      dump("shell 提示符");
      phase = "settle";
      setTimeout(() => {
        phase = "cmd1";
        typeText("echo WEBTERM_$((6*7))_OK\n");
      }, 4000);
    } else if (secs > 100) {
      console.error("FAIL: 100s 未出现提示符");
      dump("超时画面");
      clearInterval(iv); process.exit(1);
    }
    return;
  }

  if (phase === "cmd1") {
    if (/WEBTERM_42_OK/.test(text)) {
      console.log("[3] 命令执行成功: WEBTERM_42_OK 已出现在屏幕上");
      phase = "cmd2";
      setTimeout(() => typeText("uname -a; ls /; id\n"), 900);
      return;
    }
    if (secs > 100) { console.error("FAIL: 命令1 无输出"); clearInterval(iv); process.exit(1); }
    return;
  }

  if (phase === "cmd2") {
    const hasUname = /Linux|HacknetOS|GNU/.test(text);
    const hasLs = /\bbin\b|\betc\b|\broot\b|\busr\b|\bvar\b/.test(text);
    if ((hasUname && hasLs) || text !== last) {
      console.log("[4] 第二条命令输出确认");
      dump("uname/ls/id 输出");
      clearInterval(iv);
      const ok = /WEBTERM_42_OK/.test(text) && hasUname && hasLs;
      console.log("RESULT:", ok ? "PASS" : "FAIL");
      process.exit(ok ? 0 : 1);
    }
    if (secs > 110) { console.error("FAIL: 命令2 超时"); dump("末画面"); clearInterval(iv); process.exit(1); }
    return;
  }
  last = text;
}, 1000);

setTimeout(() => {
  clearInterval(iv);
  console.error("FAIL: 总超时");
  dump("总超时画面");
  process.exit(1);
}, 120000);
