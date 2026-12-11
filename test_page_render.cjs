#!/usr/bin/env node
/**
 * 终验：从 pages/index.html 里【提取】真实的 pollScreen / sendKeys 实现，
 * 用真实 xterm.js 渲染真实 trace，逐行比对客户机视口。
 *
 * 关键点：函数体直接来自页面文件，不是复制品 —— 避免测试与实现漂移。
 */
const path = require("path");
const fs = require("fs");
const vm = require("vm");

const ROOT = __dirname;
const PAGES = path.join(ROOT, "pages");

// ---------- 从页面提取函数 ----------
function extractFunc(src, name) {
  const start = src.indexOf("function " + name);
  if (start < 0) throw new Error("找不到函数 " + name);
  let depth = 0, i = src.indexOf("{", start), end = i;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  return src.slice(start, end);
}

const html = fs.readFileSync(path.join(PAGES, "index.html"), "utf8");
const pollSrc = extractFunc(html, "pollScreen");
const sendSrc = extractFunc(html, "sendKeys");
console.log("[1] 已从 pages/index.html 提取 pollScreen / sendKeys");

// ---------- 真实 xterm.js ----------
function loadXterm() {
  const xtermPath = path.join(ROOT, "..", ".xterm-test", "node_modules", "@xterm", "xterm", "lib", "xterm.js");
  const mkEl = (tag) => {
    const el = {
      tagName:(tag||"div").toUpperCase(), style:{}, childNodes:[], children:[],
      classList:{add(){},remove(){},contains(){return false}},
      setAttribute(){}, getAttribute(){return null}, removeAttribute(){},
      appendChild(c){ this.childNodes.push(c); this.children.push(c); return c; },
      insertBefore(c){ this.childNodes.push(c); return c; },
      removeChild(){}, replaceChild(c){ this.childNodes.push(c); },
      addEventListener(){}, removeEventListener(){},
      getBoundingClientRect(){ return {width:800,height:600,top:0,left:0,right:800,bottom:600}; },
      ownerDocument:null, focus(){}, blur(){}, contains(){return false},
      querySelector(){ return null; }, querySelectorAll(){ return []; },
      textContent:"", innerHTML:"",
    };
    el.ownerDocument = doc;
    return el;
  };
  const doc = {
    createElement: mkEl,
    createTextNode: (t)=>({nodeValue:t,textContent:t}),
    addEventListener(){}, removeEventListener(){},
    body:null, documentElement:null,
    activeElement:null, hidden:false, visibilityState:"visible",
  };
  doc.body = mkEl("body"); doc.documentElement = mkEl("html");
  doc.body.ownerDocument = doc; doc.documentElement.ownerDocument = doc;
  doc.defaultView = null;

  const sb = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    TextDecoder, TextEncoder, Uint8Array, ArrayBuffer,
    requestAnimationFrame:(fn)=>setTimeout(fn,0), cancelAnimationFrame:()=>{},
    matchMedia:()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){}}),
  };
  sb.globalThis=sb; sb.self=sb; sb.window=sb; sb.document=doc;
  sb.navigator={platform:"Linux x86_64",userAgent:"node",language:"en"};
  sb.location={href:"http://localhost/"};
  sb.addEventListener=()=>{}; sb.removeEventListener=()=>{};
  sb.performance=global.performance;
  sb.ResizeObserver=class{observe(){}unobserve(){}disconnect(){}};
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(xtermPath,"utf8"), sb, {filename:"xterm.js"});
  return { Terminal: sb.Terminal, doc, sb };
}

function main(){
  const { Terminal, doc, sb } = loadXterm();
  const ROWS = 25, COLS = 80;

  // 终端
  const term = new Terminal({rows:ROWS, cols:COLS, allowProposedApi:true, scrollback:0});
  try { term.open(doc); } catch(e) { console.log("[2] open() 警告:", e.message); }

  // 页面环境：把提取的函数放进与页面同构的沙箱
  const el = {
    boot:{style:{}}, term:{style:{}, classList:{add(){},remove(){},contains(){return false}}},
    state:{textContent:""}, led:{className:""}, reboot:{disabled:false},
  };
  const page = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, JSON, Math,
    GUEST_ROWS: ROWS, GUEST_COLS: COLS,
    emulator: { screen_adapter: null, keyboard_adapter: null },
    term,
    booted: false, dead: false,
    guestRows: [], guestCursor: 0,
    el,
    setState: () => {},
    SCANCODES: {},
    KEYCODES: {},
  };
  vm.createContext(page);
  vm.runInContext(pollSrc, page, {filename:"pollScreen.js"});
  vm.runInContext(sendSrc, page, {filename:"sendKeys.js"});
  console.log("[2] 页面函数已装载到沙箱");

  // 真实 trace
  const traceFile = path.join(ROOT, "screen_trace2.json");
  const frames = JSON.parse(fs.readFileSync(traceFile,"utf8"));
  console.log("[3] trace 帧数:", frames.length);

  // 注入一个假的 screen_adapter，轮流返回每帧
  let frameIdx = 0;
  const frames2 = frames;
  page.emulator = {
    screen_adapter: { get_text_screen: () => frames2[Math.min(frameIdx, frames2.length-1)] },
    keyboard_adapter: null,
  };

  // 逐帧调用 pollScreen，收集 term.write 的内容
  const writes = [];
  const realWrite = term.write.bind(term);
  term.write = (d, cb) => { writes.push(d); return realWrite(d, cb); };

  for (frameIdx = 0; frameIdx < frames2.length; frameIdx++) {
    page.pollScreen();
  }

  setTimeout(() => {
    const b = term.buffer.active;
    const rendered = [];
    for (let i=0;i<b.length;i++){ const l=b.getLine(i); rendered.push(l?l.translateToString(true).replace(/\s+$/,""):""); }
    const guest = frames2[frames2.length-1].map(r=>r.replace(/\s+$/,""));

    console.log("\n=== 客户机最终视口 ===");
    guest.forEach((l,i)=>{ if(l.trim()) console.log(`  ${String(i).padStart(2)}| ${l}`); });
    console.log("\n=== 终端渲染 ===");
    rendered.forEach((l,i)=>{ if(l.trim()) console.log(`  ${String(i).padStart(2)}| ${l}`); });

    let diff=0;
    for(let i=0;i<Math.max(guest.length,rendered.length);i++)
      if((guest[i]||"")!==(rendered[i]||"")){ diff++; if(diff<=5) console.log(`  ✗ row${i}: 客户机=${JSON.stringify(guest[i])} 终端=${JSON.stringify(rendered[i])}`); }

    const rtext = rendered.join("\n");
    const leftovers = ["\ncd\n","\ncd /\n","\ncd /m\n","\ncd /mn\n"].filter(x=>rtext.includes(x));
    const checks=[
      ["逐行与客户机完全一致", diff===0],
      ["命令回显 cd /mnt", rtext.includes("cd /mnt")],
      ["提示符已更新 mnt%", rtext.includes("mnt%")],
      ["无逐字符残留行", leftovers.length===0],
      ["无重复 cd /mnt", (rtext.match(/cd \/mnt/g)||[]).length===1],
      ["无连续空行", !/\n[ \t]*\n[ \t]*\n/.test(rtext)],
      ["终端行数 <= 27", rendered.length<=27],
    ];
    console.log("\n=== 断言 ===");
    let ok=true;
    for(const [n,p] of checks){ console.log(` ${p?"✓":"✗"} ${n}`); if(!p) ok=false; }
    console.log("\nRESULT:", ok?"PASS":"FAIL");
    process.exit(ok?0:1);
  }, 600);
}
main();
