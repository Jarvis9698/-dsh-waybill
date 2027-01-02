// 面板客户端真实浏览器回归（无头 Chromium/Edge + CDP；真实 DSH React 19 / 主题 CSS / 真实只读接口处理器）。
// 覆盖 A 批整改（P0-1 权限失效与旧数据残留、P0-2 身份寻址、P1-3 异常响应）与 B 批 V4 页面。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { fork, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 创建浏览器生命周期 } from "./浏览器生命周期.mjs";
import { 创建作业防护启动器 } from "./浏览器作业防护.mjs";
import { 创建测试轮次 } from "./测试轮次目录.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 仓库根 = join(此处, "..");
const 包版本 = JSON.parse(readFileSync(join(仓库根, "package.json"), "utf8")).version;
const 运行时 = (() => {
  for (const p of [process.env.DSH_RUNTIME_NODE_MODULES, process.env.DSH_NODE_MODULES,
    join(dirname(process.execPath), "..", "dsh", "node_modules")].filter(Boolean)) {
    if (existsSync(join(p, "@deepseek-ai", "cordis"))) return p;
  }
  throw new Error("找不到 DSH 运行时 node_modules（可用 DSH_RUNTIME_NODE_MODULES 指定）");
})();
const uiReact目录 = join(运行时, "@deepseek-ai", "dsh-client-ui-react", "lib");
const 主题目录 = join(运行时, "@deepseek-ai", "dsh-client-ui-theme", "src", "styles");
const 面板 = await import("../lib/panel.js");
const 宿主 = await import("../lib/panel-host.js");

const 所有者 = { principal: { kind: "owner" } };
const 非所有者 = { principal: { kind: "member" } };
const 显式截图目录 = process.env.DSH_WAYBILL_SCREENSHOT_DIR || process.env.WB_SCREENSHOT_DIR || null;
const 夹具配置名 = ["jia", "yi", "jia-new", ...Array.from({ length: 9 }, (_, 编号) => "id-" + 编号)];
const 轮次 = 创建测试轮次({
  夹具子目录: 夹具配置名.flatMap(名 => ["queue-" + 名, "wt-" + 名]),
  显式截图目录,
});
const 根目录 = 轮次.夹具目录;
function 配置(名, 额外 = {}) {
  const q = join(根目录, "queue-" + 名);
  const wt = join(根目录, "wt-" + 名);
  return Object.assign({ queueDir: q, sessionId: "session-" + 名 + "-0000", worktree: wt, expectedBranch: "main", pollMs: 3000, enable: true }, 额外);
}
function 条目(id, cfg, 额外 = {}) { return { options: { id, name: "dsh-waybill", config: cfg }, disabled: 额外.disabled === true, fiber: { state: 额外.fiberState === undefined ? 2 : 额外.fiberState } }; }

const 甲配置 = 配置("jia");
const 乙配置 = 配置("yi");
const 状态 = {
  总览模式: "normal",
  详情模式: "normal",
  条目们: [条目("waybill-a", 甲配置), 条目("waybill-b", 乙配置)],
  标题: { [甲配置.sessionId]: "运单插件开发", [乙配置.sessionId]: "文档校对" },
  计数: { overview: 0, detail: 0 },
  延迟下一次总览: 0,
  详情延迟: Object.create(null),
  详情中止: 0,
  标题查询: [],
  列表调用: 0,
};
const 额外详情延迟毫秒 = Number(process.env.WB_DETAIL_DELAY_MS || 0);
const 假ctx = {
  logger: { warn() {}, info() {}, error() {} },
  get(name) {
    if (name === "configEditor") return { entries() { return 状态.条目们; } };
    if (name === "sessionQuery") return {
      async readTitleSnapshots(ids) {
        状态.标题查询.push([...ids]);
        return ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { session: { id }, ...(状态.标题[id] ? { title: { title: 状态.标题[id] } } : {}) } }));
      },
      listSessions() { 状态.列表调用 += 1; throw new Error("不应调用 listSessions"); },
    };
    return null;
  },
};
const 处理器 = 面板.建面板处理器({ ctx: 假ctx, 包名: "dsh-waybill", 版本: 包版本,
  管理能力: () => ({ firstSetup: !!状态.准备, dynamicBinding: !!状态.动态, projectScope: !!状态.动态?.projects,
    sessionScope: !!状态.动态?.sessions, targetSelection: !!(状态.动态?.targets || 状态.动态?.sessions),
    legacyRemoval: !!状态.动态?.legacy,
    invitationCodes: !!状态.动态?.invitations && !状态.动态?.仅取消, invitationCancelOnly: !!状态.动态?.仅取消,
    applicationReview: !!状态.动态?.reviews, pendingCleanup: !!状态.动态?.待核查, coordinationConflict: !!状态.动态?.协调冲突,
    applicationApproval: !!状态.动态?.reviews && !状态.动态?.协调冲突, rebind: !!状态.动态?.rebind }) });

function 捕获调用(req) {
  return new Promise((resolve) => {
    const 头 = {};
    let 正文 = "";
    const 假res = { statusCode: 0, headersSent: false, setHeader(k, v) { 头[String(k).toLowerCase()] = v; }, end(t) { 正文 = t === undefined ? "" : String(t); this.headersSent = true; } };
    Promise.resolve(处理器({ method: req.method, url: req.url, headers: req.headers || {} }, 假res, 所有者)).then(() => resolve({ status: 假res.statusCode || 200, headers: 头, body: 正文 }));
  });
}
function 写捕获(res, 捕获) {
  if (res.writableEnded || res.destroyed) return;
  res.statusCode = 捕获.status;
  for (const k of Object.keys(捕获.headers)) res.setHeader(k, 捕获.headers[k]);
  res.end(捕获.body);
}
function 发截断响应(res, 状态码) {
  try {
    res.writeHead(状态码, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": "400" });
    res.write('{"error":{"code":"partial","message":"cut');
    setTimeout(function () { try { res.destroy(); } catch (e) {} }, 40);
  } catch (e) { try { res.destroy(); } catch (e2) {} }
}
const 挂起响应们 = new Set();

const 页面 = [
"<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>",
"<title>Waybill 面板浏览器验证</title>",
"<link rel='stylesheet' href='/theme/design-platform.css'><link rel='stylesheet' href='/theme/base.css'><link rel='stylesheet' href='/theme/focus.css'>",
"<style>html,body{margin:0;padding:0} body{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)} #app{padding:12px} #app:has(.wb-root){min-height:100vh}",
"#sidebar-host{display:none} body[data-demo-sidebar] #sidebar-host{display:block;padding:10px;width:300px;max-width:100%;box-sizing:border-box;vertical-align:top} body[data-demo-sidebar='1'] #app{display:none}",
"body[data-demo-sidebar='with-app']{display:flex;flex-wrap:wrap;align-items:flex-start}",
".demo-sidebar{width:280px;max-width:100%;background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-layer-1,#fff));border:1px solid var(--dsw-alias-border-l4,#e9ecf2);border-radius:10px;padding:6px;box-sizing:border-box;font-family:var(--dsw-font-family,system-ui,'Microsoft YaHei',sans-serif)}",
".demo-session-row{display:flex;align-items:center;height:32px;padding:0 8px;border-radius:6px;cursor:pointer;color:var(--dsw-alias-label-primary);box-sizing:border-box;min-width:0}",
".demo-session-row:hover{background:var(--dsw-alias-interactive-bg-hover)}",
".demo-session-row .demo-status{flex:none;width:16px;height:20px;display:inline-flex;align-items:center;justify-content:center}",
".demo-status-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-tertiary);display:inline-block}",
".demo-session-row .demo-title{flex:1 1 auto;min-width:0;margin:0 8px 0 6px;font-size:14px;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
".demo-row-resting{flex:none;display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-tertiary)}",
".demo-time{flex:none;font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary)}",
".demo-other-mark{display:inline-flex;width:14px;height:14px;align-items:center;justify-content:center;font-size:9px;color:var(--dsw-alias-label-tertiary)}",
".demo-pin{display:inline-flex;width:16px;height:20px;align-items:center;justify-content:center;color:var(--dsw-alias-label-caption);font-size:10px}",
".demo-row-actions{flex:none;display:none;align-items:center;gap:12px}",
".demo-row-quick-actions{display:contents}",
".demo-session-row:hover .demo-row-actions,.demo-session-row.demo-menu-open .demo-row-actions,html[data-demo-keyboard='1'] .demo-session-row:focus-within .demo-row-actions{display:inline-flex}",
".demo-session-row:hover .demo-row-resting,.demo-session-row.demo-menu-open .demo-row-resting,html[data-demo-keyboard='1'] .demo-session-row:focus-within .demo-row-resting{display:none}",
"body[data-demo-touch] .demo-row-actions{display:inline-flex}",
"body[data-demo-touch] .demo-time{display:none}",
"body[data-demo-touch] .demo-row-quick-actions > [data-demo-slot] > *,body[data-demo-touch] .demo-row-quick-actions > [data-demo-slot] > [data-demo-slot-item] > *{display:var(--demo-touch-action-display,none)}",
".demo-hover-card{margin:8px 2px 0;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-hovercard-bg,#1c2432);border:1px solid color-mix(in srgb,var(--dsw-alias-hovercard-label-primary,#fff) 12%,transparent);box-shadow:0 4px 16px rgba(20,30,50,.22);display:flex;flex-direction:column;gap:8px;max-width:280px;box-sizing:border-box}",
".demo-hover-title{font-size:14px;line-height:20px;color:var(--dsw-alias-hovercard-label-primary,#1c2432);overflow-wrap:break-word}",
".demo-hover-path{font-size:12px;line-height:16px;color:var(--dsw-alias-hovercard-label-secondary,#5c667a);word-break:break-all}",
".demo-hover-time{font-size:12px;line-height:16px;color:var(--dsw-alias-hovercard-label-secondary,#5c667a)}",
".demo-hover-status{display:flex;align-items:center;gap:8px;font-size:12px;line-height:20px;color:var(--dsw-alias-hovercard-label-tertiary,#647085)}",
"</style>",
"</head><body><div id='app'></div><div id='sidebar-host'></div>",
"<script>",
"(function(){",
  "  window.__unhandled=[]; window.addEventListener('unhandledrejection', function(e){ window.__unhandled.push(String((e.reason && (e.reason.stack || e.reason.message)) || e.reason)); });",
  "  var 定义=new Map(), 提供者=new Map(), 实例=new Map();",
"  function 取require(pkgId){ return function(spec){",
"    if(spec.indexOf('./')===0){",
"      var chunk=spec.slice(2); var key=pkgId+'::'+chunk;",
"      if(实例.has(key)) return 实例.get(key);",
"      var reg=定义.get(key); if(!reg) throw new Error('missing chunk '+key);",
"      var val=reg.factory(取require(pkgId)); 实例.set(key,val); return val;",
"    }",
"    var p=提供者.get(spec);",
"    if(p){ if(实例.has(spec)) return 实例.get(spec); var val=p.fn(取require(p.pkgId)); 实例.set(spec,val); return val; }",
"    throw new Error('module not found: '+spec);",
"  }; }",
"  window.__ModuleLoader__={ load:function(reg){",
"    if(!reg||!reg.id) throw new Error('bad registration');",
"    var chunk=reg.chunk||'client.js'; 定义.set(reg.id+'::'+chunk,reg);",
"    if(reg.provides) Object.keys(reg.provides).forEach(function(name){ if(!提供者.has(name)) 提供者.set(name,{pkgId:reg.id,fn:reg.provides[name]}); });",
"  }};",
"  window.__harness={",
"    materialize:function(id){ var key=id+'::client.js'; if(实例.has(key)) return 实例.get(key); var reg=定义.get(key); if(!reg) throw new Error('no main '+id); var val=reg.factory(取require(id)); 实例.set(key,val); return val; },",
"    取模块:function(name){ var p=提供者.get(name); if(!p) return undefined; if(!实例.has(name)) 实例.set(name,p.fn(取require(p.pkgId))); return 实例.get(name); },",
"    boot:function(){",
"      var mod=this.materialize('dsh-waybill');",
"      var React=this.取模块('react'); if(!React.createElement) React=React.default;",
"      var ReactDOM=this.取模块('react-dom/client'); if(!ReactDOM.createRoot) ReactDOM=ReactDOM.default;",
"      this.React=React; this.ReactDOM=ReactDOM; this.mod=mod;",
"      var 槽注册=[]; var 注入=[]; var 效果清理=[]; var 事件=Object.create(null); var self=this;",
"      var ctx={",
"        slots:{ inject:function(name,cb){ 注入.push(name); return cb(); },",
"          register:function(options,Component){ var item={options:options,Component:Component}; 槽注册.push(item); return function(){ var i=槽注册.indexOf(item); if(i>=0) 槽注册.splice(i,1); }; } },",
"        effect:function(fn,label){ var 清理=fn(); if(typeof 清理==='function') 效果清理.push(清理); return 清理; },",
"        on:function(name,fn){ (事件[name]=事件[name]||[]).push(fn); return function(){ var a=事件[name]||[]; var i=a.indexOf(fn); if(i>=0) a.splice(i,1); }; },",
"        get:function(name){ if(name==='workspaces') return self.工作区; return undefined; }",
"      };",
"      this.注入=注入; this.注册=槽注册; this.事件=事件;",
"      this.清理插件=function(){ for(var i=效果清理.length-1;i>=0;i--){ try{ 效果清理[i](); }catch(e){} } 效果清理.length=0; for(var k in 事件) delete 事件[k]; return true; };",
"      this.触发=function(name){ var a=(事件[name]||[]).slice(); for(var i=0;i<a.length;i++){ try{ a[i](); }catch(e){} } return a.length; };",
"      mod.apply(ctx);",
"      this.项=槽注册[0]; this.标签=typeof this.项.options.label==='function'?this.项.options.label():this.项.options.label;",
"      this.挂载=function(){ var r=ReactDOM.createRoot(document.getElementById('app')); self.根=r; r.render(React.createElement(self.项.Component)); };",
"      this.卸载=function(){ try{ self.根.unmount(); }catch(e){} };",
"      this.槽=function(name){ return 槽注册.filter(function(x){return x.options && x.options.name===name;}); };",
"      this.挂载侧栏=function(行们, options){",
"        options=options||{};",
"        var h=React.createElement;",
"        var 图标槽=self.槽('sidebar.session.row.trailing'), 悬浮槽=self.槽('sidebar.session.row.hover'), 动作槽=self.槽('sidebar.workspaces.session.row.action');",
"        function 槽项(槽们, sessionId, title){ return 槽们.map(function(x,i){ var props={key:(x.options.id||'slot')+'-'+i,sessionId:sessionId}; if(title!==undefined) props.displayTitle=title; return h(x.Component,props); }); }",
"        function Demo(){",
"          window.__demoRowOpens=0; window.__demoRowDrags=0;",
"          var rowEls=行们.map(function(row){",
"            var id=row.id, title=row.title||id, time=row.time||'18:00';",
"            var trailing=h('span',{className:'demo-trailing-slot','data-slot':'sidebar.session.row.trailing','data-session-id':id,style:{display:'inline-flex',alignItems:'center',gap:'6px'}},",
"              h('span',{className:'demo-other-mark','data-demo-other-mark':'1',title:'其他插件标记','aria-hidden':'true'},'◆'),",
"              槽项(图标槽,id)",
"            );",
"            var 动作=h('span',{className:'demo-row-actions',key:'actions',onClick:function(e){ if(e&&e.stopPropagation)e.stopPropagation(); }},",
"              h('span',{className:'demo-row-quick-actions',style:{display:'contents'}},",
"                h('span',{'data-demo-slot':'sidebar.workspaces.session.row.action',style:{display:'contents'}},",
"                  动作槽.map(function(x,i){ return h('span',{'data-demo-slot-item':'',key:(x.options.id||'action')+'-'+i,style:{display:'contents'}},h(x.Component,{key:'c-'+(x.options.id||i),sessionId:id,displayTitle:title})); })",
"                )",
"              )",
"            );",
"            return h('div',{className:'demo-session-row',key:id,'data-demo-row':id,role:'button',tabIndex:0,title:title,draggable:true,",
"              onClick:function(){ window.__demoRowOpens+=1; },",
"              onDragStart:function(){ window.__demoRowDrags+=1; }},",
"              h('span',{className:'demo-status','aria-hidden':'true',key:'status'},h('span',{className:'demo-status-dot'})),",
"              h('span',{className:'demo-title',key:'title'},title),",
"              h('span',{className:'demo-row-resting',key:'resting'},",
"                h('span',{className:'demo-time',key:'time'},time),",
"                trailing,",
"                row.pinned?h('span',{className:'demo-pin',key:'pin','aria-label':'置顶'},'★'):null",
"              ),",
"              动作",
"            );",
"          });",
"          var hover=null, hoverId=options.hoverId || (行们[0]&&行们[0].id);",
"          if(hoverId){",
"            var row=行们.find(function(x){return x.id===hoverId;}) || 行们[0];",
"            if(row) hover=h('div',{className:'demo-hover-card',key:'hover','data-demo-hover':hoverId},",
"              h('div',{className:'demo-hover-title'},row.title||row.id),",
"              h('div',{className:'demo-hover-path'},options.path||'D:\\\\Demo\\\\workspace'),",
"              h('div',{className:'demo-hover-time'},row.time||'18:00'),",
"              h('div',{'data-slot':'sidebar.session.row.hover','data-session-id':hoverId,style:{display:'contents'}},槽项(悬浮槽,hoverId)),",
"              h('div',{className:'demo-hover-status'},h('span',{className:'demo-status-dot'}),h('span',null,'空闲'))",
"            );",
"          }",
"          return h('aside',{className:'demo-sidebar'},rowEls.concat(hover?[hover]:[]));",
"        }",
"        var host=document.getElementById('sidebar-host');",
"        document.body.setAttribute('data-demo-sidebar', options.withApp?'with-app':'1');",
"        if(self.侧栏根){ try{ self.侧栏根.unmount(); }catch(e){} }",
"        self.侧栏根=ReactDOM.createRoot(host);",
"        self.侧栏根.render(h(Demo));",
"        return true;",
"      };",
"      this.卸载侧栏=function(){ if(self.侧栏根){ try{ self.侧栏根.unmount(); }catch(e){} self.侧栏根=null; } document.body.removeAttribute('data-demo-sidebar'); return true; };",
"      if(new URLSearchParams(location.search).get('bare')!=='1') this.挂载();",
"      return true;",
"      return true;",
"    }",
"  };",
"  window.__h={",
"    找弹窗:function(片段){ var ds=Array.from(document.querySelectorAll('dialog.wb-dialog')).filter(function(d){ if(!d.open) return false; var h=d.querySelector('h2'); return !!h && h.textContent.indexOf(片段)>=0; }); return ds[ds.length-1]||null; },",
"    行:function(id){ return Array.from(document.querySelectorAll('tr[data-waybill-id]')).find(function(t){ return t.getAttribute('data-waybill-id')===id; })||null; },",
"    活动文本:function(){ return document.activeElement ? (document.activeElement.textContent||'').trim() : ''; }",
"  };",
"})();",
"</script>",
"<script src='/dsh-ui-react/client.rolldown-runtime.js'></script>",
"<script src='/dsh-ui-react/client.react.js'></script>",
"<script src='/dsh-ui-react/client.react-jsx-runtime.js'></script>",
"<script src='/dsh-ui-react/client.react-dom.js'></script>",
"<script src='/dsh-ui-react/client.react-dom-client.js'></script>",
"<script src='/dsh-ui-react/client.js'></script>",
"<script src='/plugin/client.js'></script>",
"<script>try{ window.__harness.boot(); }catch(e){ window.__bootErr=String(e&&e.stack||e); }</script>",
"</body></html>",
].join("\n");

const 服务器 = createServer(async (req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const 是总览 = u.pathname === "/api/waybill/v1/overview";
  const 是详情 = u.pathname.indexOf("/api/waybill/v1/bindings/") === 0;
  try {
    if (u.pathname === "/waybill-test-port") { res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>"); return; }
    if (u.pathname === "/") { res.setHeader("content-type", "text/html; charset=utf-8"); res.end(页面); return; }
    if (u.pathname === "/plugin/client.js") { res.setHeader("content-type", "text/javascript; charset=utf-8"); res.end(readFileSync(join(仓库根, "lib", "client.js"), "utf8")); return; }
    if (u.pathname.indexOf("/dsh-ui-react/") === 0) { res.setHeader("content-type", "text/javascript; charset=utf-8"); res.end(readFileSync(join(uiReact目录, u.pathname.slice("/dsh-ui-react/".length)), "utf8")); return; }
    if (u.pathname.indexOf("/theme/") === 0) { res.setHeader("content-type", "text/css; charset=utf-8"); res.end(readFileSync(join(主题目录, u.pathname.slice("/theme/".length)), "utf8")); return; }
    const setup = 状态.准备 && u.pathname.startsWith("/api/waybill/v1/setup/");
    if (setup || (状态.动态 && /^\/api\/waybill\/v1\/(grants|projects|targets|sessions|invitations|legacy|cleanup)\//.test(u.pathname))) {
      const d = setup ? 状态.准备 : 状态.动态;
      let body = "";
      for await (const b of req) body += b;
      const op = u.pathname.split("/").at(-1);
      const 区 = u.pathname.split("/").at(-2);
      d.calls.push([["targets", "sessions", "invitations", "cleanup"].includes(区) ? 区 + "/" + op : op, body]);
      if (req.method !== "POST" || req.headers.origin !== 起源 || req.headers["sec-fetch-site"] !== "same-origin" ||
          req.headers["x-waybill-panel"] !== "1" || req.headers["content-type"] !== "application/json") {
        res.writeHead(403).end();
        return;
      }
      // 项目预览必须在浏览器发起与收到请求之间定时。给模拟服务留出跨进程时钟粒度，
      // 避免同一毫秒内 Node 和 Edge 的取整差异。真实客户端仍按原上下界严格校验。
      const 项目预览 = 区 === "projects" && op === "preview";
      if (项目预览) await 睡(20);
      let 响应;
      if (["projects", "targets", "sessions", "invitations", "legacy", "setup", "cleanup"].includes(区)) 响应 = d[区](op, JSON.parse(body));
      else if (op === "indicators" && typeof d.indicators === "function") 响应 = d.indicators(JSON.parse(body), d);
      else 响应 = d.respond(op);
      const [status, data, delay] = 响应;
      if (!status) { res.destroy(); return; }
      if (status === "cut") { if (delay) await 睡(delay); 发截断响应(res, 200); return; }
      const text = JSON.stringify(data);
      if (项目预览) await 睡(20);
      if (delay) await 睡(delay);
      if (!res.destroyed) res.writeHead(status, { "Content-Type": "application/json" }).end(text);
      return;
    }
    if (!是总览 && !是详情) { res.statusCode = 404; res.end("not found"); return; }
    if (是总览) 状态.计数.overview += 1;
    if (是详情) 状态.计数.detail += 1;
    const 模式 = 是总览 ? 状态.总览模式 : 状态.详情模式;
    const 截断映射 = { trunc401: 401, trunc403: 403, trunc200: 200, trunc503: 503 };
    if (Object.prototype.hasOwnProperty.call(截断映射, 模式)) { 发截断响应(res, 截断映射[模式]); return; }
    if (模式 === "stall") {
      挂起响应们.add(res);
      res.on("close", function () { 挂起响应们.delete(res); });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.write('{"apiVersion":1,"pluginVersion":' + JSON.stringify(包版本));
      return;
    }
    if (模式 === "nonowner") { await 处理器(req, res, 非所有者); return; }
    if (模式 === "notfound") { res.statusCode = 404; res.setHeader("content-type", "text/plain"); res.end("not found"); return; }
    if (模式 === "server500") { res.statusCode = 500; res.setHeader("content-type", "text/plain"); res.end("boom"); return; }
    if (模式 === "badjson") { res.statusCode = 200; res.setHeader("content-type", "text/html"); res.end("<html>not json</html>"); return; }
    if (模式 === "network") { try { req.socket.destroy(); } catch (e) {} return; }
    if (模式 === "malformed-empty") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ apiVersion: 1 })); return; }
    if (模式 === "malformed-bindings") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ apiVersion: 1, pluginVersion: 包版本, readOnly: true, bindingCount: 0, bindings: {} })); return; }
    if (模式 === "malformed-row") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ apiVersion: 1, pluginVersion: 包版本, readOnly: true, bindingCount: 1, bindings: [{ id: 123 }] })); return; }
    if (模式 === "malformed-detail-id") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ apiVersion: 1, pluginVersion: 包版本, binding: { id: "someone-else" } })); return; }
    if (模式 === "malformed-detail-missing") {
      let id = "";
      try { id = decodeURIComponent(u.pathname.slice("/api/waybill/v1/bindings/".length)); } catch (e) {}
      const 命中 = 状态.条目们.find(function(x){ return x.options.id === id; });
      const rev = 命中 ? 宿主.配置修订(命中.options.config) : "rev";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ apiVersion: 1, pluginVersion: 包版本, binding: { id, revision: rev, legacy: true, bindingStatus: "legacy-queue", title: null, sessionId: "s", sessionShort: "s", worktree: "", expectedBranch: "", queueDir: 123, dynamicQuestions: "restricted", config: {}, runtime: null, diagnostic: null, state: "unknown", reasonCode: null } }));
      return;
    }
    if (是总览 && 状态.延迟下一次总览 > 0) {
      const 毫秒 = 状态.延迟下一次总览;
      状态.延迟下一次总览 = 0;
      const 捕获 = await 捕获调用(req);
      setTimeout(function () { 写捕获(res, 捕获); }, 毫秒);
      return;
    }
    const 详情延迟毫秒 = 是详情 ? (状态.详情延迟 && 状态.详情延迟[u.pathname] !== undefined ? 状态.详情延迟[u.pathname] : 额外详情延迟毫秒) : 0;
    if (是详情 && 详情延迟毫秒 > 0) {
      const 毫秒 = 详情延迟毫秒;
      const 捕获 = await 捕获调用(req);
      res.on("close", function () { if (!res.writableFinished) 状态.详情中止 += 1; });
      setTimeout(function () { 写捕获(res, 捕获); }, 毫秒);
      return;
    }
    await 处理器(req, res, 所有者);
  } catch (e) {
    try { if (!res.headersSent) { res.statusCode = 500; res.end("server error"); } } catch (e2) {}
  }
});

// 系统分配的临时端口可能被 Chromium 禁用。只在加载应用之前重选，不能重放页面操作。
async function 启动测试页面(站, 导航) {
  for (let i = 0; ; i++) {
    站.listen(0, "127.0.0.1");
    await once(站, "listening");
    const 地址 = "http://127.0.0.1:" + 站.address().port;
    try {
      const { errorText } = await 导航(地址 + "/waybill-test-port");
      if (!errorText) return 地址;
      if (errorText !== "net::ERR_UNSAFE_PORT" || i >= 2) throw new Error("测试页导航失败 " + errorText);
    } catch (e) {
      await new Promise(r => 站.close(r));
      throw e;
    }
    await new Promise(r => 站.close(r));
  }
}

// ── 浏览器查找与启动（Edge 失败时自动回退到 Chrome，并输出诊断） ──
function 候选浏览器() {
  const 环境 = [];
  if (process.env.DSH_TEST_BROWSER) 环境.push(process.env.DSH_TEST_BROWSER);
  const 程序目录 = [process.env["ProgramFiles"], process.env["ProgramFiles(x86)"], process.env["ProgramFiles(x86)"]].filter(Boolean);
  const 本地 = process.env.LOCALAPPDATA || "";
  const 列 = [
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ...(本地 ? [join(本地, "Google", "Chrome", "Application", "chrome.exe"), join(本地, "Microsoft", "Edge", "Application", "msedge.exe")] : []),
  ];
  for (const p of [...环境, ...列]) if (p && existsSync(p) && !环境.includes(p)) 环境.push(p);
  return [...new Set(环境)];
}
let 异常们 = [];
let 起源;
let sid;
let 截图目录;
const 作业防护 = 创建作业防护启动器({ 轮次 });
const 浏览器生命周期 = 创建浏览器生命周期({
  spawn: 作业防护.spawn,
  进程树: {
    接管: 作业防护.进程树.接管,
    async 释放(句柄) {
      const r = await 作业防护.进程树.释放(句柄);
      console.log("BROWSER_CLEANUP", JSON.stringify({
        total: r.total, peak: r.peak, active: r.active, removed: r.roundRemoved,
        shutdown: !!r.shutdown, forced: !!r.forced, exit: r.code,
      }));
      return r;
    },
  },
  请求收尾: 作业防护.请求收尾,
  兜底终止: 作业防护.兜底终止,
  建目录: () => 轮次.配置目录,
  删目录: () => { 轮次.确认已回收(); },
  收到事件: 消息 => { if (消息.method === "Runtime.exceptionThrown") 异常们.push(消息.params); },
});
test.after(async () => {
  let 清理错误 = null;
  try { await 浏览器生命周期.关闭(); } catch (错误) { 清理错误 = 错误; }
  for (const res of 挂起响应们) { try { res.destroy(); } catch (e) {} }
  挂起响应们.clear();
  try { if (typeof 服务器.closeAllConnections === "function") 服务器.closeAllConnections(); } catch (e) {}
  try { 服务器.close(); } catch (e) {}
  if (清理错误) throw 清理错误;
});
function 发(method, params, sessionId) {
  return 浏览器生命周期.发(method, params, sessionId);
}
try {
  await 浏览器生命周期.启动(候选浏览器(), async 信息 => {
    const 目标 = await 发("Target.createTarget", { url: "about:blank" });
    const 附 = await 发("Target.attachToTarget", { targetId: 目标.targetId, flatten: true });
    sid = 附.sessionId;
    await 发("Page.enable", {}, sid);
    await 发("Runtime.enable", {}, sid);
    // 每个新文档独立保存测试复制内容。不给浏览器系统剪贴板权限，同时截断备用复制。
    await 发("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
      let text = "";
      document.execCommand = () => false;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        readText: async () => text,
        writeText: async value => { text = String(value); }
      } });
      window.__wbTestClipboard = navigator.clipboard;
    })();` }, sid);
    await 作业防护.准备夹具(信息.子);
    截图目录 = 轮次.截图目录;
    console.log("SCREENSHOT_DIR=" + 截图目录);
  });
} catch (错误) {
  let 清理错误 = null;
  try { await 浏览器生命周期.关闭(); } catch (e) { 清理错误 = e; }
  if (清理错误 && !错误?.清理失败) {
    throw new AggregateError([错误, 清理错误], "浏览器启动或初始化失败且清理失败");
  }
  throw 错误;
}
test.before(async () => {
  起源 = await 启动测试页面(服务器, url => 发("Page.navigate", { url }, sid));
  await 等待条件("!!window.__wbTestClipboard && window.__wbTestClipboard === navigator.clipboard", 5000, "内存剪贴板就绪");
});

async function 求值(表达式, 选项 = {}) {
  const r = await 发("Runtime.evaluate", { expression: 表达式, returnByValue: true, awaitPromise: true, userGesture: 选项.userGesture === true }, sid);
  if (r.exceptionDetails) throw new Error("页面求值异常：" + JSON.stringify(r.exceptionDetails).slice(0, 700));
  return r.result ? r.result.value : undefined;
}
async function 等待条件(表达式, 超时 = 5000, 说明 = "") {
  const 起 = Date.now();
  while (Date.now() - 起 < 超时) {
    if (await 求值("Boolean(" + 表达式 + ")")) return true;
    await 睡(40);
  }
  const 正文 = await 求值("document.querySelector('.wb-root') ? document.querySelector('.wb-root').innerText.slice(0,800) : (document.body.innerText||'').slice(0,800)");
  const 错 = await 求值("window.__bootErr || null");
  throw new Error("等待超时 " + 说明 + "：" + 表达式 + " | bootErr=" + 错 + " | 页面=" + 正文);
}
const 睡 = (ms) => new Promise((r) => setTimeout(r, ms));
async function 页面文本() { return String(await 求值("document.querySelector('.wb-root') ? document.querySelector('.wb-root').innerText : ''")); }
async function 点按钮(文本, 范围表达式 = "document") {
  const ok = await 求值("(function(){var root=" + 范围表达式 + "; if(!root) return false; var bs=Array.from(root.querySelectorAll('button')); var b=bs.find(function(x){return (x.getAttribute('aria-label') || x.textContent.trim())===" + JSON.stringify(文本) + "}); if(!b) return false; var d=b.closest('details'); if(d) d.open=true; b.click(); return true;})()", { userGesture: true });
  assert.equal(ok, true, "找不到按钮：" + 文本 + "（范围 " + 范围表达式 + "）");
}
async function 等待详情按钮(文本, 超时 = 6000) {
  await 等待条件("(function(){var d=window.__h.找弹窗('绑定详情'); if(!d) return false; var bs=Array.from(d.querySelectorAll('button')); var b=bs.find(function(x){return x.textContent.trim()===" + JSON.stringify(文本) + "}); return !!b && !b.disabled;})()", 超时, "详情按钮出现且可用：" + 文本);
}
async function 等待说明按钮(文本, 超时 = 4000) {
  await 等待条件("(function(){var d=window.__h.找弹窗('使用说明'); if(!d) return false; var bs=Array.from(d.querySelectorAll('button')); var b=bs.find(function(x){return x.textContent.trim()===" + JSON.stringify(文本) + "}); return !!b && !b.disabled;})()", 超时, "说明按钮出现且可用：" + 文本);
}
async function 打开使用说明() {
  await 点按钮("使用说明", "document.querySelector('.wb-root')");
  await 等待条件("!!window.__h.找弹窗('使用说明')", 3000, "使用说明弹窗");
  await 等待说明按钮("复制握手指令");
}
async function 求值JSON(表达式) { return JSON.parse(String(await 求值(表达式))); }
async function 点行标题(id) {
  const ok = await 求值("(function(){var tr=window.__h.行(" + JSON.stringify(id) + "); if(!tr) return false; var d=tr.closest('details.wb-legacy'); if(d) d.open=true; var b=tr.querySelector('button.wb-title-btn') || tr.querySelector('button'); if(!b || b.disabled) return false; b.click(); return true;})()", { userGesture: true });
  assert.equal(ok, true, "找不到可点的绑定行：" + id);
}
async function 点首个待绑定标题() {
  const ok = await 求值("(function(){var b=document.querySelector('tr[data-binding-status=pending] button.wb-title-btn'); if(!b || b.disabled) return false; b.click(); return true;})()", { userGesture: true });
  assert.equal(ok, true, "找不到可点的待绑定对话标题");
}
async function 打开旧版区() {
  const ok = await 求值("(function(){var d=document.querySelector('details.wb-legacy'); if(!d) return false; d.open=true; return true;})()");
  assert.equal(ok, true, "找不到旧版文件队列折叠区");
}
async function 进入绑定操作(操作) {
  await 求值("document.querySelector('tr[data-binding-status=bound] td:nth-child(3)').click()");
  await 等待条件("!!window.__h.找弹窗('绑定权限')");
  await 点按钮(操作, "window.__h.找弹窗('绑定权限')");
}

async function 鼠标点击(x, y) {
  for (const type of ["mousePressed", "mouseReleased"]) {
    await 发("Input.dispatchMouseEvent", { type, button: "left", clickCount: 1, x, y }, sid);
  }
}
async function 读剪贴板() { return String(await 求值("window.__wbTestClipboard.readText()", { userGesture: true })).replace(/\r\n/g, "\n"); }
async function 安装模拟剪贴板() {
  const 成 = await 求值("(function(){ window.__clip={ writes:[], resolves:[], rejects:[], execs:[] }; Object.defineProperty(navigator, 'clipboard', { configurable:true, value:{ writeText:function(t){ window.__clip.writes.push(String(t)); return new Promise(function(resolve,reject){ window.__clip.resolves.push(resolve); window.__clip.rejects.push(reject); }); } } }); document.execCommand=function(cmd){ window.__clip.execs.push(String(cmd)); return false; }; return true; })()");
  assert.equal(成, true);
}
async function 截图(名) {
  const r = await 发("Page.captureScreenshot", { format: "png" }, sid);
  const buf = Buffer.from(r.data, "base64");
  assert.ok(buf.length > 3000, "截图字节过小：" + 名);
  assert.equal(buf.slice(1, 4).toString("ascii"), "PNG");
  const 文件 = join(截图目录, 名);
  writeFileSync(文件, buf, { flag: "wx" });
  return 文件;
}
function 重置状态(选项 = {}) {
  状态.动态 = 选项.动态;
  状态.准备 = 选项.准备;
  状态.总览模式 = 选项.总览模式 || "normal";
  状态.详情模式 = 选项.详情模式 || "normal";
  状态.条目们 = 选项.条目们 === undefined ? [条目("waybill-a", 甲配置), 条目("waybill-b", 乙配置)] : 选项.条目们;
  状态.标题 = 选项.标题 === undefined ? { [甲配置.sessionId]: "运单插件开发", [乙配置.sessionId]: "文档校对" } : 选项.标题;
  状态.计数.overview = 0; 状态.计数.detail = 0;
  状态.延迟下一次总览 = 0;
  状态.详情延迟 = Object.create(null);
  状态.详情中止 = 0;
  状态.标题查询 = [];
  状态.列表调用 = 0;
}
let 导航号 = 0;
async function 打开页(选项 = {}) {
  重置状态(选项);
  异常们 = [];
  await 发("Page.navigate", { url: 起源 + "/?n=" + (++导航号) }, sid);
  await 等待条件("!!window.__harness && !!document.querySelector('.wb-root')", 8000, "页面挂载");
  const 错 = await 求值("window.__bootErr || null");
  assert.equal(错, null, "页面启动不应抛错");
  await 等待条件("document.querySelector('.wb-root') !== null", 3000);
}
async function 等待列表() { await 等待条件("document.querySelectorAll('tr[data-waybill-id]').length === " + (状态.条目们.length || 0), 5000, "列表行数"); }

function 项目样本() {
  const d = 动态样本();
  const p = { title: "运单开发", cwd: "D:/Demo/waybill/plugin", choiceId: crypto.randomUUID(), rule: null };
  const 规则 = { cwd: "D:/Demo/read", worktree: "D:/Demo/read", branch: "develop", actions: ["status"], expiresAt: Date.now() + 3600000 };
  const 老 = { title: "使用说明", cwd: 规则.cwd, targetsId: crypto.randomUUID(), choiceId: crypto.randomUUID(), rule: 规则 };
  const 固定 = { title: p.title, cwd: "D:/Demo/archive", blocked: "host-policy", targetsId: crypto.randomUUID(),
    rule: { ...规则, cwd: "D:/Demo/archive", worktree: "D:/Demo/archive" } };
  d.list = { ok: true, selectBy: Date.now() + 300000, items: [p, 老, 固定] };
  d.projects = (op, b) => {
    if (op === "list") return [200, d.list];
    if (op === "preview") {
      d.preview = { ok: true, reviewId: crypto.randomUUID(), title: p.title, cwd: p.cwd, previous: null, confirmBy: d.list.selectBy,
        rule: { ...规则, cwd: p.cwd, worktree: "D:/Demo/waybill", actions: b.mode === "status" ? ["status"] : b.mode === "delivery" ? ["dispatch", "status", "result", "evidence"] : ["dispatch", "status"],
          expiresAt: Date.now() + b.hours * 3600000 } };
      return [200, d.preview];
    }
    if (op === "decide") return [200, { ok: true, applied: b.decision === "approve" }, 80];
    return [400, {}];
  };
  d.请求 = () => d.calls.filter(([op]) => op !== "overview").map(([op, text]) => [op, JSON.parse(text)]);
  return d;
}

function 首次样本(情况 = "正常") {
  const d = 项目样本(), resumeId = crypto.randomUUID(), targetsId = crypto.randomUUID();
  d.表.bound = []; d.表.pending = [];
  d.invitations = d.reviews = true;
  const projects = d.projects;
  d.projects = (op, x) => {
    if (op === "decide") return [200, { ok: true, applied: true, resumeId }];
    if (op === "resume") return [200, { ok: true, title: d.preview.title, cwd: d.preview.cwd, targetsId,
      rule: { ...d.preview.rule, ...(情况 === "换分支" && { branch: "other" }) }, selectBy: d.list.selectBy }];
    const r = projects(op, x);
    if (op === "preview") d.preview.canResume = true;
    return r;
  };
  d.targets = (op, x) => {
    if (op !== "list" || x.choiceId !== targetsId) return [409, {}];
    d.表.targetView = crypto.randomUUID();
    return [200, { ok: true, targetView: d.表.targetView, confirmBy: d.list.selectBy, items: [
      { title: "试用对话", branch: "develop", sessionShort: "abcd1234", worktreeShort: "waybill",
        choiceId: crypto.randomUUID(), blocked: null }] }];
  };
  const 准备 = { calls: [], setup(op, x) {
    if (op === "preview") {
      准备.id = crypto.randomUUID();
      return [200, { ok: true, state: "confirm", reviewId: 准备.id, confirmBy: Date.now() + 60000 }];
    }
    if (op === "confirm" && x.reviewId === 准备.id && x.confirmed === true) {
      if (情况 === "失权") return [403, {}];
      // 浏览器可能重送未收到响应头的 POST。按产品端一次性消费语义模拟。
      if (准备.已消费) return [409, { ok: false, reason: "setup_stale" }];
      准备.已消费 = true;
      if (情况 !== "待核实") 状态.动态 = d;
      d.仅取消 = 情况 === "受限";
      if (情况 === "重复送达") return [409, { ok: false, reason: "setup_stale" }];
      return ["断线", "待核实"].includes(情况) ? [0] : [202, { ok: true, state: "verify" }, 情况 === "离开" ? 500 : 100];
    }
    if (op === "status") {
      if (情况 === "残留") return [409, { ok: false, reason: "setup_review" }];
      if (情况.startsWith("setup_")) return [503, { ok: false, reason: 情况 }];
      if (!x.reviewId) return [200, { ok: true, state: "available" }];
      if (情况 === "待核实") return [503, {}];
      if (x.reviewId === 准备.id) return [200, { ok: true, state: d.仅取消 ? "limited" : "ready" }];
    }
    return [400, {}];
  } };
  return { 准备, d, resumeId, targetsId };
}

async function 首次入口(样本) {
  await 打开页({ 准备: 样本.准备, 条目们: [] });
  await 等待条件("document.querySelector('.wb-empty .wb-primary')");
  assert.match(await 页面文本(), /还没有绑定对话/);
  assert.doesNotMatch(await 页面文本(), /只读模式|旧版文件队列/);
  assert.equal(await 求值("document.querySelectorAll('.wb-tabs,table,.wb-header .wb-primary').length"), 0);
  assert.deepEqual(样本.准备.calls, [["status", "{}"]]);
}

async function 读准备说明() {
  await 点按钮("＋ 新增绑定");
  await 等待条件("document.querySelector('dialog[open].wb-setup button.wb-primary')");
  const text = await 页面文本();
  assert.match(text, /首次使用 Waybill/);
  assert.match(text, /普通模式.*同一系统账号/);
  assert.doesNotMatch(text, /reviewId|storeId|个人可信/);
}

async function 刷新并等待新总览() {
  // 页首没有「刷新中」文案。等到下一秒再刷新，以实际渲染的新时间确认新总览已生效。
  const 元信息 = "document.querySelector('.wb-header .wb-meta')?.textContent";
  const 旧 = await 求值(元信息);
  assert.match(旧, /刷新于/);
  await 等待条件("!" + JSON.stringify(旧) + ".endsWith(new Date().toLocaleTimeString('zh-CN', { hour12: false }))");
  await 点按钮("刷新");
  await 等待条件(元信息 + " && " + 元信息 + " !== " + JSON.stringify(旧));
}

test("RC6-C 浏览器只在预检明确拒绝临时端口时重新监听，最多三次", async t => {
  const 站 = createServer();
  t.after(() => 站.close());
  const 禁用 = { errorText: "net::ERR_UNSAFE_PORT" };
  let 次数 = 0;
  const 地址 = await 启动测试页面(站, async url => {
    assert.equal(url, "http://127.0.0.1:" + 站.address().port + "/waybill-test-port");
    return ++次数 === 1 ? 禁用 : {};
  });
  assert.equal(次数, 2);
  assert.equal(地址, "http://127.0.0.1:" + 站.address().port);
  await new Promise(r => 站.close(r));
  for (const [错误, 上限] of [[禁用, 3], [{ errorText: "net::ERR_CONNECTION_REFUSED" }, 1]]) {
    次数 = 0;
    await assert.rejects(启动测试页面(站, async () => { 次数++; return 错误; }),
      { message: "测试页导航失败 " + 错误.errorText });
    assert.equal(次数, 上限);
    assert.equal(站.listening, false);
  }
});

test("安装01 旧版重置需另行明确确认，取消和外点不提交，待核查禁止操作", async () => {
  const { 准备 } = 首次样本("setup_pending");
  await 打开页({ 准备, 条目们: [] });
  await 等待条件("document.body.innerText.includes('旧版还有任务未收尾')");
  assert.equal(await 求值("[...document.querySelectorAll('button')].some(b=>/确认重置|新增绑定|查看更新说明/.test(b.innerText))"), false);
  const s = 首次样本();
  const 原 = s.准备.setup;
  s.准备.setup = (op, x) => {
    const r = 原(op, x);
    if (op === "status" && !x.reviewId) r[1].state = "reset";
    if (op === "preview") r[1].state = "confirm-reset";
    return r;
  };
  await 打开页({ 准备: s.准备, 条目们: [] });
  await 等待条件("document.body.innerText.includes('发现旧版 Waybill 设置')");
  assert.doesNotMatch(await 页面文本(), /还没有绑定对话|新增绑定/);
  for (const action of ["暂不使用", "外点", "确认重置并开始使用"]) {
    await 点按钮("查看更新说明");
    await 等待条件("!!document.querySelector('dialog[open].wb-setup button.wb-primary')");
    assert.match(await 页面文本(), /不支持直接降级/);
    assert.equal(s.准备.calls.filter(([k]) => k === "confirm").length, 0);
    if (action === "外点") await 外点关闭();
    else await 点按钮(action);
    await 等待条件("!document.querySelector('.wb-setup')");
  }
  const calls = s.准备.calls.filter(([k]) => k === "confirm");
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0][1]), { reviewId: s.准备.id, confirmed: true, resetLegacy: true });
});

test("RC4-C 空态、刷新、键盘与遮罩取消均不提交，窄屏及深浅主题", async () => {
  const s = 首次样本();
  try {
    const 宽 = width => 发("Emulation.setDeviceMetricsOverride", { width, height: 620, deviceScaleFactor: 1, mobile: false }, sid);
    await 宽(714);
    await 首次入口(s);
    await 截图("RC4-C-empty.png");
    await 点按钮("使用说明");
    await 等待条件("document.querySelector('.wb-guide')");
    assert.match(await 页面文本(), /准备并继续/);
    await 点按钮("返回列表");
    await 刷新并等待新总览();
    assert.equal(s.准备.calls.filter(([k]) => k === "status").length, 2);
    await 读准备说明();
    await 点按钮("取消");
    await 等待条件("document.activeElement === document.querySelector('.wb-empty .wb-primary')");
    await 求值("document.body.setAttribute('data-ds-dark-theme','1')");
    await 睡(120);
    await 截图("RC4-C-empty-dark.png");
    await 读准备说明();
    await 截图("RC4-C-setup-dark.png");
    await 鼠标点击(5, 10);
    await 等待条件("!document.querySelector('dialog')");
    await 宽(360);
    await 读准备说明();
    assert.ok(await 求值("document.documentElement.scrollWidth <= innerWidth && document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth + 1"));
    await 截图("RC4-C-setup-narrow.png");
    for (const type of ["keyDown", "keyUp"]) await 发("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sid);
    await 等待条件("!document.querySelector('dialog')");
    assert.ok(s.准备.calls.every(([k]) => k === "status" || k === "preview"));
    assert.equal(s.准备.calls.filter(([k]) => k === "preview").length, 3);
    assert.deepEqual(s.d.calls, []);
  } finally { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); }
});

for (const 情况 of ["正常", "断线", "重复送达", "受限", "失权", "待核实", "换分支"]) {
  test("RC4-C 首次准备与项目续选 · " + 情况, async () => {
    const s = 首次样本(情况), { 准备, d } = s;
    await 首次入口(s);
    await 读准备说明();
    await 求值("window.提交次数=0;const 发出=window.fetch;window.fetch=(url,...args)=>{if(url.endsWith('/setup/confirm'))window.提交次数++;return 发出(url,...args)};true");
    await 求值("(()=>{const b=document.querySelector('.wb-setup .wb-primary');b.click();b.click()})()");
    if (["受限", "失权", "待核实"].includes(情况)) {
      const 提示 = { 受限: "客户端通道暂不可用", 失权: "权限不足", 待核实: "首次设置待核实" }[情况];
      await 等待条件("document.body.innerText.includes(" + JSON.stringify(提示) + ")", 7000);
      assert.deepEqual(d.请求(), []);
      if (情况 === "待核实") assert.equal(准备.calls.filter(([k]) => k === "status").length, 5);
      if (情况 === "失权") assert.doesNotMatch(await 页面文本(), /还没有绑定对话|首次使用|准备并继续/);
    } else {
      await 等待条件("document.querySelector('.wb-projects button')");
      assert.deepEqual(准备.calls.at(-1), ["status", JSON.stringify({ reviewId: 准备.id })]);
      assert.deepEqual(d.请求(), [["list", {}]]);
      await 点按钮("取消");
      await 等待条件("!document.querySelector('dialog')");
      await 选项目();
      assert.match(await 页面文本(), /此权限不能派单/);
      await 点按钮("预览范围");
      await 等待条件("!!window.__h.找弹窗('核对项目范围')");
      await 点按钮("确认项目范围");
      await 等待条件(情况 === "换分支" ? "document.body.innerText.includes('项目或权限已变化')" :
        "document.querySelector('.wb-targets button')");
      assert.deepEqual(d.请求(), [["list", {}], ["list", {}],
        ["preview", { choiceId: d.list.items[0].choiceId, mode: "status", hours: 1 }],
        ["decide", { reviewId: d.preview.reviewId, decision: "approve", continueToTargets: true }],
        ["resume", { resumeId: s.resumeId }],
        ...情况 === "换分支" ? [] : [["targets/list", { choiceId: s.targetsId }]]]);
      if (情况 === "正常") {
        assert.match(await 页面文本(), /试用对话/);
        await 点按钮("重选项目");
        await 等待条件("!!window.__h.找弹窗('新增绑定 · 选择项目')");
      }
    }
    assert.equal(准备.calls.filter(([k]) => k === "preview").length, 1);
    assert.equal(await 求值("window.提交次数"), 1);
    const 送达 = 准备.calls.filter(([k]) => k === "confirm");
    assert.ok(送达.length >= 1);
    if (!["断线", "待核实"].includes(情况)) assert.equal(送达.length, 1);
    assert.deepEqual([...new Set(送达.map(([, body]) => body))], [JSON.stringify({ reviewId: 准备.id, confirmed: true })]);
    assert.deepEqual(异常们, []);
  });
}

test("RC5 首次准备分别提示宿主、配置、目录和 Git 检查结果", async () => {
  for (const [原因, 文案] of [["setup_host", "宿主服务不可用"], ["setup_profile", "无法核实插件配置"],
    ["setup_directory", "临时目录或依赖目录"], ["setup_git", "位于 Git 工作树内"]]) {
    const { 准备 } = 首次样本(原因);
    await 打开页({ 准备, 条目们: [] });
    await 等待条件("document.body.innerText.includes(" + JSON.stringify(文案) + ")");
    assert.doesNotMatch(await 页面文本(), /还没有绑定对话|＋ 新增绑定/);
    assert.deepEqual(准备.calls, [["status", "{}"]]);
  }
});

test("RC4-C 既有准备记录冲突不显示空列表，重新检查仅查状态", async () => {
  const { 准备 } = 首次样本("残留");
  await 打开页({ 准备, 条目们: [] });
  await 等待条件("document.body.innerText.includes('首次设置待核实')");
  assert.doesNotMatch(await 页面文本(), /还没有绑定对话|＋ 新增绑定/);
  await 点按钮("重新检查");
  await 睡(150);
  assert.deepEqual(准备.calls, [["status", "{}"], ["status", "{}"]]);
});

test("RC4-C 准备时离开页面，重新进入只核对现状，不续接旧向导或重建", async () => {
  const s = 首次样本("离开");
  await 首次入口(s);
  await 读准备说明();
  await 点按钮("准备并继续");
  await 等待条件("document.body.innerText.includes('正在准备本机数据')");
  for (let i = 0; i < 30 && !s.准备.已消费; i++) await 睡(10);
  assert.ok(s.准备.已消费);
  await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'))");
  await 睡(550);
  assert.equal(状态.动态, s.d);
  await 求值("delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'))");
  await 等待条件("document.querySelector('.wb-empty .wb-primary') && !document.querySelector('dialog')");
  assert.deepEqual(s.d.请求(), []);
  assert.equal(s.d.calls.some(([k]) => k === "overview"), true);
  await 刷新并等待新总览();
  await 选项目();
  assert.deepEqual(s.d.请求(), [["list", {}]]);
  assert.deepEqual(s.准备.calls.map(([k]) => k), ["status", "preview", "confirm"]);
});

async function 页面申请(宿主, env, 同代) {
  const 子 = spawn("python", ["-X", "utf8", "-I", "-B", join(此处, "验证普通接入.py"), env.WAYBILL_TEST_CODEX, "--browser", ...(同代 ? [同代] : [])],
    { env, windowsHide: true, timeout: 同代 ? 125000 : 60000, stdio: ["pipe", "pipe", "inherit"] });
  const 已退出 = once(子, "exit");
  const lines = createInterface({ input: 子.stdout });
  const input = lines[Symbol.asyncIterator]();
  const 发送 = msg => 子.stdin.write(JSON.stringify(msg) + "\n");
  async function 对话(msg) {
    发送(msg);
    const r = await input.next();
    assert.ok(!r.done, "未收到隔离 Codex 结果");
    return JSON.parse(r.value);
  }
  async function 安装(msg) {
    const reply = once(宿主, "message");
    宿主.send(msg);
    return (await Promise.race([reply, once(宿主, "exit")]))[0];
  }
  try {
    const request = JSON.parse((await input.next()).value);
    assert.ok(request.installer);
    assert.deepEqual(await 安装(request), { staged: true });
    // 取消会触发新的入口操作号。暂停响应验证此时按钮不会接收无效点击。
    await 求值(`(() => {
      const original = window.fetch;
      window.fetch = async (...args) => {
        const result = await original(...args);
        if (String(args[0]).endsWith("/grants/overview") && !window.__held && window.请求记录.includes("sessions/install")) {
          window.__held = true;
          await new Promise(done => { window.__release = done; });
        }
        return result;
      };
      return true;
    })()`);
    await 点按钮("安装 Codex 接入");
    await 等待条件("window.__held && document.body.innerText.includes('已取消安装')", 12000, "取消后更新操作号");
    assert.ok(await 求值("!!document.querySelector('.wb-empty .wb-primary:disabled')"));
    if (!同代) {
      assert.ok(await 求值("[...document.querySelectorAll('button:disabled')].some(b=>b.textContent==='安装 Codex 接入')"));
      await 点按钮("安装 Codex 接入");
      assert.equal(await 求值("window.请求记录.filter(x=>x==='sessions/install').length"), 1);
    }
    await 求值("window.__release();true");
    // 历史包没有禁用正在刷新的按钮，等待浏览器处理此次响应后再操作。
    if (同代) await 求值("new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))");
    await 等待条件("[...document.querySelectorAll('button:enabled')].some(b=>b.textContent==='安装 Codex 接入')", 12000, "可重新安装");
    await 点按钮("安装 Codex 接入");
    await 等待条件("document.body.innerText.includes('接入配置已写入') && document.querySelector('.wb-empty .wb-primary:enabled')", 18000, "确认后完成配置");
    assert.equal(await 求值("window.请求记录.filter(x=>x==='sessions/install').length"), 2);
    assert.match(await 页面文本(), /本机入口握手通过/);
    if (!同代) {
      assert.match(await 页面文本(), /安装前打开的对话可能未加载工具/);
      await 点按钮("复制握手指令", "document.querySelector('.wb-empty')");
      await 等待条件("document.body.innerText.includes('已复制，请发给打算绑定的 Codex 对话')");
      assert.equal(await 读剪贴板(), 工具握手文案);
    }
    await 点按钮("使用说明");
    await 等待条件("!!window.__h.找弹窗('使用说明')");
    const 核对入口 = 同代 ? "检查并修复 Codex 接入" : "检查 Codex 接入";
    await 等待说明按钮(核对入口);
    await 点按钮(核对入口);
    await 等待条件("document.body.innerText.includes('工具配置完整') && !document.querySelector('dialog')", 18000, "已配对后复核原程序");
    assert.equal(await 求值("window.请求记录.filter(x=>x==='sessions/install').length"), 3);
    assert.deepEqual(await 对话({ configured: true }), { ready: true });
    await 点按钮("＋ 新增绑定");
    await 等待条件("document.querySelector('.wb-targets button:enabled')");
    assert.equal(await 求值("document.querySelectorAll('.wb-targets button:enabled').length"), 1);
    await 求值("document.querySelector('.wb-targets button').click()");
    await 等待条件("!!window.__h.找弹窗('绑定预览')");
    await 核对直选弹窗("临时示例对话", "绑定时限", "单次任务时限", "生成邀请");
    assert.doesNotMatch(await 页面文本(), /8 小时|生成绑定码/);
    assert.deepEqual(await 求值("[...document.querySelectorAll('dialog select')].map(x=>x.selectedOptions[0].textContent)"),
      ["永久（直到手动解绑）", "不限时"]);
    await 点按钮("生成邀请");
    await 等待条件("!!window.__h.找弹窗('待绑定详情')");
    await 求值("Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>{window.__copied=t}}});true");
    await 点按钮("复制绑定指令");
    await 等待条件("!!window.__copied");
    const text = await 求值("window.__copied");
    assert.match(text, /waybill_apply.+WB-[0-9a-f]{32}/);
    assert.doesNotMatch(text, /DSH_WAYBILL|apply".*code|threadId|https?:/);
    await 外点关闭();
    const pending = await 对话(text);
    assert.equal(pending.status, "pending");
    await 点按钮("刷新");
    await 等待条件("document.querySelector('tr[data-binding-status=pending]')?.textContent.includes('Codex')");
    await 点首个待绑定标题();
    await 核对直选弹窗("Codex", pending.clientId, pending.comparison, "批准绑定");
    assert.doesNotMatch(await 页面文本(), /复制绑定指令/);
    // 总览刷新期间按钮仍可见但不可点。只点击一次，等确认页实际渲染后再核对全部内容。
    async function 点可用按钮(text) {
      await 等待条件("[...document.querySelectorAll('dialog[open] button:enabled')].some(b=>b.textContent.trim()===" +
        JSON.stringify(text) + ")", 5000, "按钮可用：" + text);
      await 点按钮(text, "document.querySelector('dialog[open]')");
    }
    await 点可用按钮("批准绑定");
    await 等待条件("document.querySelector('dialog[open]')?.innerText.includes('确认批准绑定')");
    await 核对直选弹窗("确认批准绑定", "永久", "不限时", pending.comparison);
    await 点可用按钮("确认批准");
    await 等待条件("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn')");
    assert.deepEqual(await 对话("approved"), { verified: true });
    const 次数 = "document.querySelector('tr[data-binding-status=bound] .wb-num')?.textContent";
    assert.equal(await 求值(次数), "0");
    assert.deepEqual(await 对话("dispatch-two"), { tasks: 2 });
    await 点按钮("刷新");
    const 在途 = 同代 === "busy" || 同代 === "review";
    await 等待条件(次数 + " === " + (在途 ? "'3'" : "'2'"));
    async function 解绑() {
      await 求值("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn').click()");
      await 点可用按钮("解除绑定");
      await 点可用按钮("确认解绑");
      await 等待条件("document.body.innerText.includes('已解除绑定')");
    }
    const 已撤权 = 同代 === "revoked";
    if (已撤权) await 解绑();
    if (同代) {
      assert.match(await 页面文本(), /0\.8\.0-rc\.1/);
      assert.deepEqual(await 求值("window.请求记录.filter(x=>x.startsWith('invitations/') || x==='sessions/invite' || x==='sessions/instruction')"),
        ["sessions/invite", "sessions/instruction"]);
      await 求值("window.__旧页=true");
      assert.deepEqual(await 安装({ upgrade: true }), { loaded: true });
      await 发("Page.reload", {}, sid);
      const 界面 = 已撤权 ? ".wb-empty .wb-primary:enabled" : "tr[data-binding-status=bound]";
      await 等待条件("!window.__旧页 && document.body.innerText.includes('0.8.0-rc.2') && document.querySelector('" + 界面 + "')", 12000, "实际新版应恢复绑定");
      await 记录页面请求();
      assert.equal(await 求值(次数 + " ?? null"), 已撤权 ? null : 在途 ? "3" : "2");
      assert.equal((await 页面文本()).includes("核查旧任务"), 在途);
      await 点按钮("使用说明");
      await 等待条件("!!window.__h.找弹窗('使用说明')");
      await 等待说明按钮("检查 Codex 接入");
      await 点按钮("检查 Codex 接入");
      await 等待条件("document.body.innerText.includes('已更新 Codex 接入组件')", 24000, "真实新版组件未生效");
      assert.deepEqual(await 对话("updated"), { checked: true });
      if (同代 === "review") {
        assert.deepEqual(await 安装({ finish: true }), { finished: true });
        await 点按钮("核查旧任务");
        await 等待条件("document.querySelector('.wb-cleanup button')?.textContent.includes('临时示例对话')");
        await 求值("document.querySelector('.wb-cleanup button').click()");
        await 等待条件("document.body.innerText.includes('确认释放占位')");
        await 点按钮("确认释放占位");
        await 等待条件("document.body.innerText.includes('旧占位已释放') && !document.querySelector('.wb-cleanup')");
        assert.deepEqual(await 对话("released"), { checked: true });
      }
      await 点按钮("刷新");
      await 等待条件(已撤权 ? "!!document.querySelector('.wb-empty .wb-primary:enabled')" : 次数 + " === '3'");
    }
    assert.doesNotMatch(await 页面文本(), /下一轮公开答复|汉🧵|demo-1/);
    if (!已撤权) await 解绑();
    发送("revoked");
    assert.deepEqual(await 求值("window.请求记录.filter(x=>x.startsWith('invitations/') || x==='sessions/invite' || x==='sessions/instruction')"),
      同代 ? [] : ["sessions/invite", "sessions/instruction"]);
  } finally {
    子.stdin.end();
    await 已退出;
    lines.close();
  }
  assert.equal(子.exitCode, 0);
}

async function 记录页面请求() {
  await 求值("window.请求记录=[];const 原请求=window.fetch;window.fetch=(url,...args)=>{window.请求记录.push(String(url).split('/v1/').at(-1));return 原请求(url,...args)};true");
}

async function 首次使用(配对, 同代) {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  env.TEMP = env.TMP = env.TMPDIR = 轮次.夹具目录;
  const 子 = fork(join(此处, "首次准备宿主.mjs"), [同代 ? { idle: "B-同代空闲", busy: "B-同代在途", review: "B-同代核查", revoked: "B-同代撤权" }[同代] : "B-浏览器"], {
    execArgv: ["--expose-internals"], env, windowsHide: true, timeout: 同代 ? 155000 : 80000 });
  const 已退出 = once(子, "exit");
  try {
    const 就绪 = once(子, "message");
    const html = 页面.replaceAll("href='/", "href='" + 起源 + "/").replaceAll("src='/", "src='" + 起源 + "/");
    子.send(同代 ? html.replace(起源 + "/plugin/client.js", "/fixture/client.js") : html);
    const [origin] = await Promise.race([就绪, 已退出]);
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const url = origin + "/fixture/index.html";
    await 发("Page.navigate", { url }, sid);
    await 等待条件("location.href===" + JSON.stringify(url) + " && document.querySelector('.wb-empty .wb-primary')");
    await 记录页面请求();
    await 读准备说明();
    assert.match(await 页面文本(), /接入组件就绪后选择 DSH 对话/);
    await 点按钮("取消");
    await 等待条件("!document.querySelector('dialog')");
    await 读准备说明();
    assert.deepEqual(await 求值("window.请求记录.filter(x=>/^(setup|projects|targets|sessions)\\//.test(x))"), ["setup/preview", "setup/preview"]);
    await 点按钮("准备并继续");
    await 等待条件("document.body.innerText.includes('尚未配对 Codex')", 12000, "未安装时不回退旧版发码");
    assert.ok(await 求值("!!document.querySelector('.wb-empty .wb-primary:disabled')"));
    const 请求 = await 求值("window.请求记录");
    assert.equal(请求.filter(x => x === "setup/confirm").length, 1);
    assert.ok(请求.indexOf("setup/confirm") < 请求.indexOf("setup/status"));
    assert.ok(!请求.some(x => /^(projects|targets|sessions|invitations)\//.test(x)));
    if (配对) await 页面申请(子, env, 同代);
    await 求值("window.__旧页=true");
    await 发("Page.reload", {}, sid);
    await 等待条件("!window.__旧页 && document.querySelector('.wb-empty .wb-primary') && !document.querySelector('dialog')");
    assert.equal(await 求值("document.querySelector('.wb-empty .wb-primary').disabled"), !配对);
    assert.equal(await 求值("location.href"), url);
    assert.deepEqual(await 求值("window.__unhandled"), []);
  } finally {
    await 发("Page.navigate", { url: "about:blank" }, sid);
    if (子.connected) 子.disconnect();
    await 已退出;
  }
  assert.equal(子.exitCode, 0);
}

test("RC6-B 真实浏览器首次准备后缺少配对时停在新入口，不签发旧码", { timeout: 60000 }, () => 首次使用(false));
test("接入02 同一张邀请从页面复制到 Codex 申请、页面批准、原对话认回、两单按需读取和解绑",
  { timeout: 90000, skip: !process.env.WAYBILL_TEST_CODEX && "需指定隔离测试的 Codex 入口" }, () => 首次使用(true));

if (process.env.WAYBILL_TEST_08_OLD || process.env.WAYBILL_TEST_08_NEW) {
  for (const mode of ["idle", "busy", "review", "revoked"]) test("验收01 同代实包 " + mode, { timeout: 170000 }, async () => {
    assert.ok(process.env.WAYBILL_TEST_CODEX && process.env.WAYBILL_TEST_08_OLD && process.env.WAYBILL_TEST_08_NEW);
    await 首次使用(true, mode);
  });
}

async function 选项目(i = 0) {
  await 点按钮("＋ 新增绑定");
  await 等待条件("!!document.querySelector('.wb-projects button')");
  await 求值("document.querySelectorAll('.wb-projects button')[" + i + "].click()");
  await 等待条件(i ? "!!window.__h.找弹窗('现有项目范围')" : "!!window.__h.找弹窗('设置项目权限')");
}
async function 核对项目(d) {
  await 打开动态页(d);
  await 选项目();
  await 点按钮("预览范围");
  await 等待条件("!!window.__h.找弹窗('核对项目范围')");
}

test("RC5 重叠项目不提供选择，其他项目可预览并提示工作树冲突", async () => {
  const d = 项目样本(), 原 = d.projects;
  d.list.items.push({ title: "DSH", cwd: "D:/Demo/host", blocked: "waybill-data", rule: null });
  d.projects = (op, b) => op === "preview" ? [409, { ok: false, reason: "waybill-data" }] : 原(op, b);
  await 打开动态页(d);
  await 点按钮("＋ 新增绑定");
  await 等待条件("document.querySelectorAll('.wb-projects button').length === 4");
  assert.match(await 求值("document.querySelector('.wb-projects button:disabled').innerText"), /与 Waybill 数据目录重叠/);
  await 求值("document.querySelector('.wb-projects button:disabled').click()");
  assert.deepEqual(d.请求(), [["list", {}]]);
  await 求值("document.querySelector('.wb-projects button').click()");
  await 等待条件("!!window.__h.找弹窗('设置项目权限')");
  await 点按钮("预览范围");
  await 等待条件("document.querySelector('dialog').innerText.includes('Git 工作树与 Waybill 数据目录重叠')");
  assert.deepEqual(d.请求().map(([k]) => k), ["list", "preview"]);
});

test("D8 只有主动选取交付档才提示读取源码、原有改动和失败片段", async () => {
  const d = 项目样本();
  await 打开动态页(d);
  await 选项目();
  await 求值("document.querySelectorAll('.wb-project input[name=mode]')[2].click()");
  await 点按钮("预览范围");
  await 等待条件("!!window.__h.找弹窗('核对项目范围')");
  const 文本 = await 求值("document.querySelector('dialog').innerText");
  for (const s of ["读取交付摘要", "读取代码补丁", "原有改动", "自述失败片段"]) assert.ok(文本.includes(s), s);
  assert.deepEqual(d.请求().at(-1), ["preview", { choiceId: d.list.items[0].choiceId, mode: "delivery", hours: 1 }]);
});

test("D2 仅主动读取项目，核对目录和工作树、预设与期限，刷新总览不消耗决定，防重复批准", async () => {
  const d = 项目样本();
  await 发("Emulation.setDeviceMetricsOverride", { width: 1000, height: 760, deviceScaleFactor: 1, mobile: false }, sid);
  try {
    await 打开动态页(d);
    assert.deepEqual(d.请求(), []);
    await 点按钮("＋ 新增绑定");
    await 等待条件("document.querySelectorAll('.wb-projects button').length===3");
    await 截图("D2-list.png");
    await 求值("document.querySelector('.wb-projects button').click()");
    await 等待条件("!!window.__h.找弹窗('设置项目权限')");
    assert.equal(await 求值("[...document.querySelectorAll('.wb-project :checked')].map(x=>x.parentElement.textContent).join()"), "仅查状态,1 小时");
    await 求值("document.querySelectorAll('.wb-project input')[1].click()");
    await 求值("document.querySelectorAll('.wb-project input[name=hours]')[1].click()");
    await 截图("D2-options.png");
    await 点按钮("预览范围");
    await 等待条件("!!window.__h.找弹窗('核对项目范围')");
    const 核对 = await 求值("document.querySelector('dialog').innerText");
    for (const s of ["运单开发", "D:/Demo/waybill/plugin", "Git 工作树", "develop", "派单、查询任务状态", "授权到期", "确认期限", "未授权"]) assert.ok(核对.includes(s), s);
    assert.ok(!核对.includes(d.preview.reviewId));
    await 截图("D2-confirm.png");
    await 求值("document.body.setAttribute('data-ds-dark-theme','1')");
    await 发("Emulation.setDeviceMetricsOverride", { width: 360, height: 800, deviceScaleFactor: 1, mobile: false }, sid);
    await 截图("D2-narrow.png");
    assert.equal(await 求值("document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth"), true);
    d.绑定.callCount = 4;
    await 点按钮("刷新");
    await 等待条件("document.querySelector('.wb-num').innerText==='4'");
    await 求值("var b=document.querySelector('.wb-project .wb-primary');b.click();b.click()");
    await 等待条件("!!window.__h.找弹窗('项目范围已确认')");
    assert.deepEqual(d.请求(), [["list", {}], ["preview", { choiceId: d.list.items[0].choiceId, mode: "dispatch", hours: 8 }],
      ["decide", { reviewId: d.preview.reviewId, decision: "approve" }]]);
    await 点按钮("关闭");
    await 等待条件("!document.querySelector('dialog') && window.__h.活动文本().includes('新增绑定')");
  } finally { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); }
});

test("D2 已有范围和宿主只读规则不申请覆盖，取消与 Esc 不授权，未声明能力不访问项目", async () => {
  await 打开动态页(动态样本());
  assert.equal(await 求值("document.querySelector('.wb-actions .wb-primary').disabled"), true);
  const d = 项目样本();
  await 打开动态页(d);
  for (const i of [1, 2]) {
    await 选项目(i);
    const 文本 = await 求值("document.querySelector('dialog').innerText");
    assert.match(文本, i === 1 ? /沿用已有范围/ : /沿用宿主指定/);
    assert.doesNotMatch(文本, /派单|确认项目范围|预览范围/);
    await 点按钮("关闭");
    await 等待条件("!document.querySelector('dialog')");
  }
  assert.deepEqual(d.请求(), [["list", {}], ["list", {}]]);
  await 选项目();
  await 点按钮("预览范围");
  await 等待条件("!!window.__h.找弹窗('核对项目范围')");
  for (const type of ["keyDown", "keyUp"]) await 发("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sid);
  await 等待条件("!document.querySelector('dialog')");
  assert.deepEqual(d.请求().slice(-1), [["preview", { choiceId: d.list.items[0].choiceId, mode: "status", hours: 1 }]]);
  assert.ok(!d.请求().some(([op]) => op === "decide"), "Esc 仅关闭，不代用户拒绝");
});

test("D2 项目筛选只在当前页进行，重名按目录区分，空列表和歧义分开提示", async () => {
  const d = 项目样本();
  await 打开动态页(d);
  await 点按钮("＋ 新增绑定");
  await 等待条件("!!document.querySelector('.wb-search')");
  await 求值("document.querySelector('.wb-search').focus()");
  await 发("Input.insertText", { text: "ARCHIVE" }, sid);
  await 等待条件("document.querySelectorAll('.wb-projects button').length===1");
  assert.match(await 求值("document.querySelector('.wb-projects').innerText"), /archive/);
  await 发("Input.insertText", { text: "xyz" }, sid);
  await 等待条件("document.body.innerText.includes('没有匹配的项目')");
  assert.deepEqual(d.请求(), [["list", {}]]);
  d.list.items.push({ ...d.list.items[0], choiceId: crypto.randomUUID() });
  await 点按钮("重新读取项目");
  await 等待条件("document.body.innerText.includes('无法核实项目列表')");
  d.list.items = [];
  await 点按钮("重新读取项目");
  await 等待条件("document.body.innerText.includes('没有可选的本机项目')");
  assert.equal(d.请求().length, 3);
});

test("D2 过期、预览身份不符或意外扩权，禁止确认", async () => {
  const d = 项目样本();
  d.list.selectBy = Date.now() + 1800;
  await 核对项目(d);
  await 等待条件("document.body.innerText.includes('已到期')", 3600);
  assert.equal(d.请求().length, 2);
  for (const 改 of [x => { x.cwd += "2"; }, x => { x.rule.actions.unshift("dispatch"); }, x => { x.previous = x.rule; },
    x => { x.rule.expiresAt += 3600000; }, x => { x.rule.expiresAt -= 120000; }, x => { x.confirmBy += 10; }]) {
    const e = 项目样本();
    const 原 = e.projects;
    e.projects = (op, b) => {
      const r = 原(op, b);
      if (op === "preview") 改(r[1]);
      return r;
    };
    await 打开动态页(e);
    await 选项目();
    await 点按钮("预览范围");
    await 等待条件("document.body.innerText.includes('已停止确认')");
    assert.equal(e.请求().length, 2);
    assert.doesNotMatch(await 页面文本(), /确认项目范围/);
  }
});

test("D2 旧预览迟到与失权清屏，能力消失、隐藏和卸载不恢复项目", async () => {
  for (const 事件 of ["取消", "失权", "能力", "隐藏", "卸载"]) {
    const d = 项目样本(), 原 = d.projects;
    d.projects = (op, b) => [...原(op, b), op === "preview" ? 350 : 0];
    await 打开动态页(d);
    await 选项目();
    await 点按钮("预览范围");
    await 等待条件("document.body.innerText.includes('正在核实工作树')");
    if (事件 === "取消") await 点按钮("取消");
    if (事件 === "失权") { d.respond = () => [403, {}]; await 点按钮("刷新"); }
    if (事件 === "能力") { delete d.projects; await 点按钮("刷新"); }
    if (事件 === "隐藏") await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'))");
    if (事件 === "卸载") await 求值("window.__harness.卸载()");
    await 等待条件("!document.querySelector('dialog')");
    await 睡(390);
    assert.doesNotMatch(await 页面文本(), /核对项目范围|D:\/Demo\/waybill/);
    if (事件 === "失权") assert.doesNotMatch(await 页面文本(), /发布前检查/);
    assert.ok(!d.请求().some(([op]) => op === "decide"));
    assert.deepEqual(异常们, []);
  }
});

test("D2 项目失权清空总览，批准断流和旧决定不重试、不显示成功", async () => {
  for (const 结果 of ["失权", "拒绝", "断流"]) {
    const d = 项目样本();
    await 核对项目(d);
    d.projects = () => [结果 === "失权" ? 403 : 结果 === "拒绝" ? 409 : "cut", {}];
    await 点按钮("确认项目范围");
    await 等待条件(结果 === "失权" ? "document.body.innerText.includes('权限不足')" : "document.body.innerText.includes('无法确认项目授权结果')");
    assert.doesNotMatch(await 页面文本(), /项目范围已确认|D:\/Demo\/waybill/);
    if (结果 === "失权") assert.doesNotMatch(await 页面文本(), /发布前检查/);
    assert.equal(d.请求().filter(([op]) => op === "decide").length, 1);
  }
});

function 对话样本() {
  const d = 项目样本();
  const p = d.list.items[1];
  p.title = "运单插件";
  p.rule.actions = ["dispatch", "status"];
  const 行们 = [null, null, "legacy", "pending", "bound", "unfinished"].map((blocked, i) => ({
    title: ["接口审计", "接口审计", "发布核对", "文档校对", "开发联调", "回归测试"][i],
    sessionShort: ["aaaa0001", "bbbb0002", "cccc0003", "dddd0004", "eeee0005", "ffff0006"][i],
    worktreeShort: "read", branch: "develop", blocked,
  }));
  d.targets = (op, body) => {
    const targetView = crypto.randomUUID();
    d.表.targetView = targetView;
    const 头 = { ok: true, targetView, confirmBy: d.list.selectBy };
    if (op === "list" && body.choiceId === p.targetsId) {
      d.rows = 行们.map(x => x.blocked ? x : { ...x, choiceId: crypto.randomUUID() });
      return [200, { ...头, items: d.rows }];
    }
    const x = d.rows?.find(r => !r.blocked && r.choiceId === body.choiceId);
    if (op !== "preview" || !x) return [409, {}];
    d.selection = { ...头, ...p.rule, title: x.title, sessionShort: x.sessionShort,
      selectionId: crypto.randomUUID(), disableDynamicQuestions: true };
    return [200, d.selection];
  };
  return d;
}
async function 选对话页(d) {
  await 打开动态页(d);
  await 选项目(1);
  assert.deepEqual(d.请求(), [["list", {}]]);
  await 点按钮("选择对话");
  await 等待条件("!!document.querySelector('.wb-targets button')");
}
async function 点对话(i = 0) {
  await 求值("document.querySelectorAll('.wb-targets button')[" + i + "].click()");
}

// 仅提供对话入口。复用申请人复核和撤销逻辑，管理响应中没有项目、目录、工作树和分支。
function 直选样本() {
  const d = 审批样本(), 原邀请 = d.invitations, 原响应 = d.respond;
  d.表.bound = []; d.表.pending = [];
  d.rebind = true;
  d.复核 = { clientName: "示例客户端", clientId: crypto.randomUUID(), identityScope: "client", accessMode: "personal",
    actions: ["dispatch", "status", "reply"], disableDynamicQuestions: true, expiresAt: Date.now() + 3600000 };
  d.请求 = () => d.calls.filter(([op]) => op !== "overview").map(([op, body]) => [op, JSON.parse(body)]);
  d.sessions = (op, body) => {
    d.表.targetView = crypto.randomUUID();
    if (op === "list") {
      d.截止 = Date.now() + 300000;
      d.rows = [null, null, "pending", "bound", "unfinished", "legacy"].map((blocked, i) => ({
        title: ["资料整理", "资料整理", "月度报表", "文档校对", "回归测试", "旧版接入"][i],
        sessionShort: ["#aabb000011", "#bbcc000022", "efaba001", "dddd0004", "eeee0005", "ffff0006"][i],
        blocked, ...(!blocked && { choiceId: crypto.randomUUID() }),
      }));
      return [200, { ok: true, targetView: d.表.targetView, confirmBy: d.截止, items: d.rows }];
    }
    const 行 = d.rows?.find(r => !r.blocked && r.choiceId === body.choiceId);
    if (op !== "preview" || !行) return [409, {}];
    d.selection = { ok: true, targetView: d.表.targetView, confirmBy: d.截止, selectionId: crypto.randomUUID(),
      title: 行.title, sessionShort: 行.sessionShort, actions: d.复核.actions, expiresAt: Date.now() + 8 * 3600000, disableDynamicQuestions: true };
    return [200, d.selection];
  };
  function 模拟新码({ title, sessionShort }, 标记) {
    const inviteView = crypto.randomUUID(), deadline = Date.now() + 300000;
    delete d.表.targetView;
    d.code = "DEMO".padEnd(22, "_") + "." + 标记.padEnd(32, "0");
    d.表.pending = [{ title, sessionShort, inviteView, deadline, hasApplication: false }];
    d.申请 = { title, sessionShort, deadline, hasApplication: true, applicationView: crypto.randomUUID() };
    return { ok: true, code: d.code, inviteView, deadline };
  }
  d.invitations = (op, body) => {
    if (op === "issue" && d.selection && body.selectionId === d.selection.selectionId)
      return [200, 模拟新码(d.selection, "SESSION")];
    if (op === "reissue" && d.actionId && body.actionId === d.actionId)
      return [200, 模拟新码(d.表.pending[0], "REISSUE")];
    if (op === "cancel" && d.actionId && body.actionId === d.actionId) {
      d.表.pending = [];
      return [200, { ok: true }];
    }
    const r = 原邀请(op, body);
    if (op === "list") d.actionId = r[1].items[0]?.actionId;
    return r;
  };
  d.respond = op => {
    if (op !== "rebind") return 原响应(op);
    const [行] = d.表.bound;
    d.表.bound = [];
    return [200, { ok: true, rowId: 行.rowId, pendingCleanup: false, invitation: 模拟新码(行, "REBIND") }];
  };
  return d;
}

async function 打开直选(d) {
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('.wb-empty .wb-primary')");
  assert.deepEqual(d.请求(), [], "浏览总览不读取候选对话");
  await 点按钮("＋ 新增绑定");
  await 等待条件("!!window.__h.找弹窗('选择 DSH 对话')");
  assert.deepEqual(d.请求(), [["sessions/list", {}]]);
}

async function 核对直选弹窗(...词) {
  const 文本 = await 求值("document.querySelector('dialog[open]').innerText");
  for (const 词条 of 词) assert.ok(文本.includes(词条), 词条 + " 未出现于 " + 文本);
  assert.doesNotMatch(文本, /选择项目|项目目录|工作树|允许分支|项目授权|重选项目|undefined/);
  assert.ok(await 求值("[...document.querySelectorAll('dialog[open],.wb-targets,.wb-targets button,.wb-preview dd')].every(e=>e.scrollWidth<=e.clientWidth+1)"));
}

async function 外点关闭() {
  const 之前 = await 求值("document.querySelectorAll('.wb-root dialog[open]').length");
  assert.ok(之前 > 0);
  await 鼠标点击(2, 3);
  await 等待条件("document.querySelectorAll('.wb-root dialog[open]').length===" + (之前 - 1), 2000, "只关闭最上层");
}

test("面板01 外点只关顶层，内侧空白、拖动、滚轮、取消和副指针不误关，返回触发位置", async () => {
  await 打开页();
  await 等待列表();
  await 打开使用说明();
  const { x, y } = await 求值JSON("JSON.stringify((()=>{let r=document.querySelector('dialog').getBoundingClientRect();return {x:r.left+5,y:r.top+5}})())");
  await 鼠标点击(x, y);
  for (const [a, b] of [[[x,y],[3,4]], [[3,4],[x,y]], [[4,4],[18,18]]]) {
    await 发("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, x: a[0], y: a[1] }, sid);
    await 发("Input.dispatchMouseEvent", { type: "mouseMoved", button: "left", buttons: 1, x: b[0], y: b[1] }, sid);
    await 发("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x: b[0], y: b[1] }, sid);
    assert.ok(await 求值("!!document.querySelector('dialog[open]')"));
  }
  for (const mode of ["pointercancel", "wheel", "secondary"]) {
    await 求值("(()=>{const d=document.querySelector('dialog[open]'), mode='" + mode + "';" +
      "const send=k=>d.dispatchEvent(new PointerEvent(k,{bubbles:true,isPrimary:mode!=='secondary',detail:1,pointerId:9,clientX:1,clientY:2}));" +
      "send('pointerdown');send(mode);send('pointerup');send('click');})()");
    assert.ok(await 求值("!!document.querySelector('dialog[open]')"));
  }
  await 外点关闭();
  await 等待条件("window.__h.活动文本()==='使用说明'");
  await 打开旧版区();
  await 点按钮("旧版说明");
  await 等待条件("!!window.__h.找弹窗('旧版文件队列')");
  await 外点关闭();
  await 点行标题("waybill-a");
  await 等待条件("!!document.querySelector('dialog .wb-advanced')");
  await 求值("document.querySelector('dialog .wb-advanced summary').click()");
  await 点按钮("复制接入信息");
  await 等待条件("!!window.__h.找弹窗('复制接入信息')");
  await 外点关闭();
  await 等待条件("window.__h.活动文本()==='复制接入信息'");
  assert.ok(await 求值("!!window.__h.找弹窗('绑定详情')"));
  await 外点关闭();
  assert.deepEqual(异常们, []);
});

test("面板01 外点不批准项目、不发码、不撤码、不拒绝申请、不解绑", async () => {
  const 项目 = 项目样本();
  await 核对项目(项目);
  await 外点关闭();
  assert.equal(项目.请求().filter(([op]) => op === "decide").length, 0);
  const d = 直选样本();
  await 打开直选(d);
  await 点对话(1);
  await 等待条件("!!window.__h.找弹窗('绑定预览')");
  await 外点关闭();
  assert.deepEqual(审批请求(d), []);
  await 点按钮("＋ 新增绑定");
  await 等待条件("document.querySelector('.wb-targets button')");
  await 点对话(1);
  await 等待条件("!!window.__h.找弹窗('绑定预览')");
  await 点按钮("生成绑定码");
  await 等待条件("document.querySelector('.wb-ticket')?.textContent.length===55");
  await 外点关闭();
  assert.ok(!(await 求值("document.body.innerHTML")).includes(d.code));
  await 码详情();
  await 点按钮("取消绑定码");
  await 等待条件("!!window.__h.找弹窗('取消绑定码？')");
  await 外点关闭();
  assert.ok(!d.请求().some(([op]) => op === "invitations/cancel"));
  d.表.pending = [d.申请];
  await 点按钮("刷新");
  await 等待条件("document.body.innerText.includes('待核对申请')");
  await 打开审批(d);
  await 外点关闭();
  assert.ok(!d.请求().some(([op]) => op === "invitations/decide"));
  const g = 换绑样本("收尾");
  await 打开动态页(g);
  for (const op of ["解绑", "换绑"]) {
    await 进入绑定操作(op);
    await 等待条件("!!window.__h.找弹窗('确认" + op + "')");
    await 外点关闭();
  }
  assert.ok(!g.calls.some(([op]) => op === "revoke" || op === "rebind"));
  assert.deepEqual(异常们, []);
});

async function 检查后台(结果, 方式 = "外点") {
  await 等待条件("!!document.querySelector('dialog[open] .wb-close:not(:disabled)')");
  if (方式 === "外点") await 外点关闭();
  else if (方式 === "Esc") {
    for (const type of ["keyDown", "keyUp"]) await 发("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sid);
  } else await 点按钮("关闭");
  await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('正在核实上次操作')", 1800, "提交转到列表");
  assert.ok(await 求值("[...document.querySelectorAll('.wb-title-btn,.wb-empty .wb-primary,.wb-header .wb-primary')].every(b=>b.disabled)"));
  await 等待条件("document.body.innerText.includes(" + JSON.stringify(结果) + ") && !document.body.innerText.includes('正在核实上次操作')", 3000, 结果);
  assert.equal(await 求值("!!document.querySelector('dialog')"), false, "迟到结果不能重开");
  assert.deepEqual(异常们, []);
}

test("面板01.2 首次确认、旧项目授权退回列表后只复核原请求，不自动打开下一页", async () => {
  const s = 首次样本("离开");
  await 首次入口(s);
  await 读准备说明();
  await 点按钮("准备并继续");
  await 检查后台("本机准备已完成");
  assert.equal(s.准备.calls.filter(([op]) => op === "confirm").length, 1);
  assert.ok(!s.d.calls.some(([op]) => op === "list"));
  await 等待条件("document.querySelector('.wb-empty .wb-primary:not(:disabled)')");
  const d = 项目样本(), 原 = d.projects;
  d.projects = (op, b) => {
    const x = 原(op, b);
    if (op === "decide") x[2] = 450;
    return x;
  };
  await 核对项目(d);
  await 点按钮("确认项目范围");
  await 检查后台("项目范围已确认", "Esc");
  assert.equal(d.请求().filter(([op]) => op === "decide").length, 1);
});

test("面板01.2 发码、重发、取消及换绑提交后可收起，新码不回显，仍能按原记录再打开", async () => {
  const d = 直选样本(), 原 = d.invitations;
  d.invitations = (op, b) => {
    const x = 原(op, b);
    if (["issue", "reissue", "cancel"].includes(op)) x[2] = 450;
    return x;
  };
  await 打开直选(d);
  await 点对话(1);
  await 等待条件("!!window.__h.找弹窗('绑定预览')");
  await 点按钮("生成绑定码");
  await 检查后台("新码已生成");
  assert.ok(!(await 求值("document.body.innerHTML")).includes(d.code));
  await 码详情();
  await 点按钮("重新生成");
  await 等待条件("!!window.__h.找弹窗('重新生成绑定码？')");
  await 点按钮("确认重新生成");
  await 检查后台("新码已生成", "关闭");
  assert.ok(!(await 求值("document.body.innerHTML")).includes(d.code));
  await 码详情();
  await 点按钮("取消绑定码");
  await 等待条件("!!window.__h.找弹窗('取消绑定码？')");
  await 点按钮("确认取消绑定码");
  await 检查后台("已取消绑定码", "Esc");
  for (const op of ["issue", "reissue", "cancel"]) assert.equal(d.请求().filter(([x]) => x === "invitations/" + op).length, 1);
  const g = 换绑样本("隐藏");
  await 打开动态页(g);
  await 进入绑定操作("换绑");
  await 点按钮("撤销并尝试生成新码");
  await 检查后台("新码已生成");
  assert.ok(!(await 求值("document.body.innerHTML")).includes(g.code));
  assert.equal(g.calls.filter(([op]) => op === "rebind").length, 1);
});

test("面板01.2 审批关窗不重提，成功、拒绝、丢回执及失权分别处理", async () => {
  for (const [状态码, 提示] of [[200, "已确认绑定"], [409, "请刷新后重新核对"], ["cut", "未能确认审批结果"], [403, "权限不足"]]) {
    const d = 审批样本(), 原 = d.invitations;
    let 次数 = 0;
    d.invitations = (op, b) => {
      if (op !== "decide") return 原(op, b);
      次数++;
      return [状态码, 状态码 === 200 ? 原(op, b)[1] : {}, 450];
    };
    await 打开动态页(d);
    await 打开审批(d);
    await 点按钮("确认绑定");
    await 检查后台(提示);
    assert.equal(次数, 1);
    if (状态码 !== 200) assert.doesNotMatch(await 页面文本(), /已确认绑定/);
  }
});

test("面板01.2 移除旧配置提交后收起不打断原结果核对", async () => {
  const d = 动态样本();
  let 次数 = 0;
  d.legacy = (op, x) => {
    if (op === "preview") return [200, { ok: true, ...x, reviewId: crypto.randomUUID() }];
    次数++;
    return [200, { ok: true, removed: true, reviewId: x.reviewId }, 500];
  };
  await 打开页({ 动态: d, 条目们: [条目("old-id", 甲配置, { disabled: true })] });
  await 等待列表();
  await 点行标题("old-id");
  await 等待详情按钮("移除旧配置");
  await 点按钮("移除旧配置");
  await 等待条件("!!document.querySelector('dialog input[type=checkbox]')");
  await 求值("document.querySelector('dialog input').click()");
  await 等待条件("!document.querySelector('dialog .wb-danger').disabled");
  await 求值("document.querySelector('dialog .wb-danger').click()");
  await 检查后台("已移除旧配置");
  assert.equal(次数, 1);
});

test("派单02.2 待核查默认一行，窄屏可换行，错误只显示已知原因且可取消", async () => {
  const d = 直选样本(), choiceId = crypto.randomUUID();
  d.待核查 = true;
  let reason = "review_prune";
  d.cleanup = op => op === "list" ? [200, { ok: true, items: [{ choiceId, title: "测试对话", sessionShort: "aaaaaaaa" }] }] :
    [409, { ok: false, reason, message: "原始错误不得回显" }];
  await 打开页({ 动态: d, 条目们: [] });
  const 等字 = s => 等待条件("document.querySelector('.wb-cleanup')?.innerText.includes(" + JSON.stringify(s) + ")");
  await 等字("核查旧任务");
  assert.equal(await 求值("document.querySelector('.wb-cleanup').offsetHeight <= 42"), true);
  assert.deepEqual(d.请求(), []);
  try {
    await 发("Emulation.setDeviceMetricsOverride", { width: 360, height: 800, deviceScaleFactor: 1, mobile: false }, sid);
    for (const [码, 提示] of [["review_prune", "压缩前的工具记录"], ["review_busy", "仍在处理消息"],
      ["review_stale", "核查已失效"], ["未知私有错误", "暂时无法核实"]]) {
      reason = 码;
      await 点按钮("核查旧任务");
      await 等字("测试对话 · aaaaaaaa");
      await 点按钮("测试对话 · aaaaaaaa");
      await 等字(提示);
      assert.doesNotMatch(await 页面文本(), /原始错误不得回显|未知私有错误|确认释放占位/);
      assert.equal(await 求值("document.querySelector('.wb-cleanup').scrollWidth <= document.querySelector('.wb-cleanup').clientWidth + 1"), true);
      await 点按钮("取消核查");
      await 等字("仍有对话待核查");
    }
    assert.equal(d.请求().some(([op]) => op === "cleanup/confirm"), false);
    assert.deepEqual(异常们, []);
  } finally { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); }
});

test("派单02 旧任务核查按需展开，取消、响应错位、明确确认与失联互不混淆", async () => {
  const d = 直选样本(), choiceId = crypto.randomUUID(), reviewId = crypto.randomUUID();
  const 摘要 = { title: "旧单会话", sessionShort: "aaaaaaaa" };
  let 错位 = true, 失联 = false, 过期 = false;
  d.待核查 = true;
  d.cleanup = op => {
    if (op === "list") return [200, { ok: true, items: [{ choiceId, ...摘要 }] }];
    if (op === "preview") return [200, { ok: true, reviewId, ...摘要, turn: 12, ...(错位 && { sessionShort: "bbbbbbbb" }) }];
    if (过期) return [409, { ok: false, reason: "review_stale" }];
    if (失联) return ["cut"];
    d.待核查 = false;
    return [200, { ok: true, released: true }];
  };
  await 打开页({ 动态: d, 条目们: [] });
  const 等字 = s => 等待条件("document.querySelector('.wb-root')?.innerText.includes(" + JSON.stringify(s) + ")");
  await 等字("核查旧任务");
  assert.deepEqual(d.请求(), []);
  async function 预览() {
    await 点按钮("核查旧任务");
    await 等字("旧单会话 · aaaaaaaa");
    await 点按钮("旧单会话 · aaaaaaaa");
    await 等字(错位 ? "暂时无法核实" : "第 12 轮已结束");
  }
  await 预览();
  assert.doesNotMatch(await 页面文本(), /确认释放占位|bbbbbbbb/);
  错位 = false;
  await 预览();
  await 点按钮("取消核查");
  await 等字("核查旧任务");
  assert.deepEqual(d.请求(), Array(2).fill([["cleanup/list", {}], ["cleanup/preview", { choiceId }]]).flat());
  失联 = true;
  await 预览();
  await 点按钮("确认释放占位");
  await 等字("未能确认释放结果");
  失联 = false;
  过期 = true;
  await 预览();
  await 点按钮("确认释放占位");
  await 等字("未能确认释放结果");
  await 等字("核查旧任务");
  过期 = false;
  await 预览();
  assert.match(await 页面文本(), /仍有效的绑定可继续使用/);
  await 点按钮("确认释放占位");
  await 等字("旧占位已释放");
  assert.match(await 页面文本(), /绑定状态和原任务结果未改动/);
  assert.doesNotMatch(await 页面文本(), /原授权已失效/);
  await 等待条件("!document.querySelector('.wb-cleanup')");
  assert.deepEqual(d.请求().filter(([op]) => op === "cleanup/confirm"),
    Array(3).fill(["cleanup/confirm", { reviewId, confirmed: true }]));
  assert.deepEqual(异常们, []);
});

test("RC6-B 使用说明区分短码和授权，普通模式无已加载对话时可以重新读取", async () => {
  const d = 直选样本(), 原 = d.sessions;
  d.sessions = (op, body) => {
    const r = 原(op, body);
    if (op === "list") r[1].items = [];
    return r;
  };
  await 打开直选(d);
  await 核对直选弹窗("暂无可选对话", "在 DSH 打开对话后重新读取");
  d.sessions = 原;
  await 点按钮("重新读取");
  await 等待条件("document.querySelector('.wb-targets button')");
  await 点按钮("关闭", "window.__h.找弹窗('选择 DSH 对话')");
  await 等待条件("!document.querySelector('dialog')");
  await 打开使用说明();
  const 说明 = await 求值("window.__h.找弹窗('使用说明').innerText");
  for (const s of ["已加载", "短号", "5 分钟", "预览起最长 8 小时", "客户端凭据从登记起最长 8 小时",
    "任务号和状态", "reply", "跳过读取", "help tips"]) assert.ok(说明.includes(s), s);
  assert.doesNotMatch(说明, /选择项目|确认项目范围|允许分支/);
  assert.deepEqual(d.请求(), [["sessions/list", {}], ["sessions/list", {}]]);
  assert.deepEqual(异常们, []);
});

test("RC6-B 直接选择同名对话，按标题和短号筛选，不可选原因、重新读取及窄屏预览", async () => {
  const d = 直选样本();
  const 宽 = width => 发("Emulation.setDeviceMetricsOverride", { width, height: 820, deviceScaleFactor: 1, mobile: false }, sid);
  const 筛选 = async (text, n) => {
    await 求值("document.querySelector('input[aria-label=筛选对话]').select()");
    await 发("Input.insertText", { text }, sid);
    await 等待条件("document.querySelectorAll('.wb-targets button').length === " + n);
  };
  try {
    await 宽(714);
    await 打开直选(d);
    await 核对直选弹窗("已加载", "#aabb000011", "#bbcc000022", "正在等待绑定", "已绑定", "旧任务尚未收尾", "旧版队列仍在使用");
    assert.equal(await 求值("document.querySelectorAll('.wb-targets button:disabled').length"), 4);
    await 截图("RC6-select-light.png");
    await 点对话(2);
    await 筛选("资料", 2);
    await 筛选("BBCC", 1);
    assert.deepEqual(d.请求(), [["sessions/list", {}]]);
    const 选择号 = d.rows[1].choiceId;
    await 点对话();
    await 等待条件("!!window.__h.找弹窗('绑定预览')");
    assert.deepEqual(d.请求().at(-1), ["sessions/preview", { choiceId: 选择号 }]);
    await 核对直选弹窗("资料整理", "#bbcc000022", "读取本次任务答复", "授权最晚到期", "动态提问", "客户端凭据");
    const 页面内容 = await 求值("document.body.innerHTML");
    for (const id of ["#aabb000011", 选择号, d.selection.selectionId, d.selection.targetView]) assert.ok(!页面内容.includes(id));
    await 求值("document.body.setAttribute('data-ds-dark-theme','1')");
    await 截图("RC6-preview-dark.png");
    await 宽(360);
    await 核对直选弹窗("资料整理", "生成绑定码");
    await 截图("RC6-preview-narrow.png");
    await 点按钮("重选对话");
    await 等待条件("document.querySelector('.wb-targets button')");
    assert.notEqual(d.rows[1].choiceId, 选择号);
    await 核对直选弹窗("资料整理", "重新读取");
    await 截图("RC6-select-narrow.png");
    await 点按钮("重新读取");
    await 等待条件("document.querySelector('.wb-targets button')");
    assert.deepEqual(d.请求().slice(2), [["sessions/list", {}], ["sessions/list", {}]]);
    assert.deepEqual(异常们, []);
  } finally { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); }
});

test("派单03 直选默认不限时，预览设限，详情与审批改期独立，失败不重发", async () => {
  const d = 直选样本(), 原选 = d.sessions, 原码 = d.invitations, 原回 = d.respond;
  d.sessions = (op, body) => {
    const r = 原选(op, body);
    if (op === "preview") r[1].timeoutMinutes = null;
    return r;
  };
  d.invitations = (op, body) => {
    const r = 原码(op, body);
    if (op === "review") r[1].timeoutMinutes = d.申请.timeoutMinutes;
    if (op === "decide" && r[1].approved) Object.assign(d.新绑定,
      { timeoutMinutes: d.申请.timeoutMinutes, timeoutId: crypto.randomUUID() });
    if (op === "issue") Object.assign(d.表.pending[0], { timeoutId: crypto.randomUUID(), timeoutMinutes: body.timeoutMinutes });
    return r;
  };
  let 失败 = false;
  d.respond = op => {
    if (op !== "timeout") return 原回(op);
    const x = JSON.parse(d.calls.at(-1)[1]);
    const 行 = [...d.表.pending, ...d.表.bound].find(i => i.timeoutId === x.timeoutId);
    if (!行 || 失败) return [0];
    Object.assign(行, { timeoutId: crypto.randomUUID(), timeoutMinutes: x.timeoutMinutes });
    return [200, { ok: true, timeoutMinutes: x.timeoutMinutes }];
  };
  async function 切换(v) {
    await 求值("(()=>{const s=document.querySelector('.wb-timeout select'); s.value='" + v + "';s.dispatchEvent(new Event('change',{bubbles:true}))})()");
  }
  async function 填写(v) {
    await 等待条件("document.querySelector('.wb-timeout input')");
    await 求值("(()=>{const x=document.querySelector('.wb-timeout input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(x,'" + v + "');x.dispatchEvent(new Event('input',{bubbles:true}))})()");
  }
  // 响应前断开时，浏览器网络层可能重试同一请求。记录页面发起的 fetch，服务端另测旧请求失效。
  await 打开直选(d);
  await 求值("window.时限提交=0;const 发出=window.fetch;window.fetch=(url,...args)=>{if(url.endsWith('/grants/timeout'))window.时限提交++;return 发出(url,...args)};true");
  await 点对话(1);
  await 等待条件("document.querySelector('.wb-timeout select')?.value==='none'");
  await 切换("limit");
  await 填写("0");
  await 等待条件("document.querySelector('.wb-timeout [aria-invalid=true]') && document.querySelector('dialog .wb-footer .wb-primary').disabled");
  await 填写("45");
  await 点按钮("生成绑定码");
  await 等待条件("document.querySelector('.wb-ticket')?.textContent.length===55");
  assert.equal(d.表.pending[0].timeoutMinutes, 45);
  await 点按钮("关闭");
  await 码详情();
  assert.equal(await 求值("document.querySelector('.wb-timeout input').value"), "45");
  await 切换("none");
  await 点按钮("关闭", "window.__h.找弹窗('待绑定详情')");
  await 等待条件("!document.querySelector('dialog')");
  assert.equal(await 求值("window.时限提交"), 0);
  await 码详情();
  await 切换("none");
  await 点按钮("保存时限");
  await 等待条件("document.body.innerText.includes('时限已保存')");
  assert.equal(d.表.pending[0].timeoutMinutes, null);
  d.表.pending = [Object.assign(d.申请, { timeoutMinutes: null, timeoutId: crypto.randomUUID() })];
  await 点按钮("刷新");
  await 等待条件("document.body.innerText.includes('待核对申请')");
  await 打开审批(d);
  await 切换("limit");
  await 填写("88");
  await 等待条件("document.querySelector('dialog .wb-footer .wb-primary').disabled");
  await 点按钮("保存时限");
  await 等待条件("document.body.innerText.includes('请重新打开申请核对绑定')");
  assert.equal(d.状态.decideCalls, 0);
  assert.equal(d.申请.timeoutMinutes, 88);
  await 等待条件("(() => { const rows = document.querySelectorAll('tr[data-binding-status=pending]'); const b = rows.length === 1 && rows[0].querySelector('button.wb-title-btn'); return !document.querySelector('dialog') && !!b && !b.disabled; })()");
  assert.equal(await 求值("window.时限提交"), 2);
  assert.equal(d.状态.decideCalls, 0);
  await 打开审批(d);
  await 点按钮("确认绑定", "window.__h.找弹窗('核对绑定申请')");
  await 等待条件("document.querySelector('tr[data-binding-status=bound]')");
  assert.equal(d.新绑定.timeoutMinutes, 88);
  await 求值("document.querySelector('tr[data-binding-status=bound] td:nth-child(3)').click()");
  await 等待条件("document.querySelector('.wb-timeout input')?.value==='88'");
  失败 = true;
  await 填写("30");
  await 点按钮("保存时限");
  await 等待条件("document.body.innerText.includes('未能确认时限是否保存')");
  assert.equal(d.表.bound[0].timeoutMinutes, 88);
  assert.equal(await 求值("window.时限提交"), 3);
  assert.equal(new Set(d.请求().filter(([op]) => op === "timeout").map(([,x]) => x.timeoutId)).size, 3);
  assert.deepEqual(异常们, []);
});

const 公开设置 = { bindingUntil: null, timeoutMinutes: null, actions: ["dispatch", "status", "reply"] };
test("接入01 核对接入期间不接受新增，缺少 Codex 目录时明确未提交", async () => {
  const d = 直选样本(), installId = crypto.randomUUID();
  Object.assign(d.表, { invitationMode: "public", installId });
  d.sessions = () => [409, { ok: false, reason: "codex_home_missing" }];
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('.wb-empty .wb-primary:enabled')");
  await 打开使用说明();
  await 核对直选弹窗("检查 Codex 接入", "生成邀请");
  await 求值(`const 原请求 = window.fetch;
    window.fetch = async (...args) => {
      if (String(args[0]).endsWith('/sessions/install')) await new Promise(ok => window.放行检查 = ok);
      return 原请求(...args);
    }; true`);
  await 点按钮("检查 Codex 接入");
  await 等待条件("window.放行检查 && document.querySelector('.wb-empty .wb-primary:disabled')");
  await 点按钮("＋ 新增绑定");
  assert.equal(await 求值("!!document.querySelector('dialog[open]')"), false);
  await 求值("window.放行检查();true");
  await 等待条件("document.body.innerText.includes('未提交安装') && document.querySelector('.wb-empty .wb-primary:enabled')");
  assert.match(await 页面文本(), /先启动一次 Codex/);
  assert.deepEqual(d.请求(), [["sessions/install", { installId }]]);
});

test("派单01 公开绑定计数不确定时保留详情与解绑入口", async () => {
  const d = 直选样本();
  d.表.invitationMode = "public";
  d.表.bound = [{ ...公开设置, title: "临时测试", sessionShort: "babe1234", targetAvailable: true,
    program: "codex", clientId: crypto.randomUUID(), publicView: crypto.randomUUID(), publicAction: crypto.randomUUID(),
    callCount: null, callCountReason: "unverified" }];
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('tr[data-binding-status=bound] .wb-num')?.textContent === '—'");
  assert.match(await 页面文本(), /领取记录待核实/);
  await 求值("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn').click()");
  await 核对直选弹窗("领取记录待核实", "解除绑定");
  assert.deepEqual(d.请求(), []);
});

test("接入02 新预览拒绝旧码响应，丢失生成回执不重试，两项期限分别提交", async () => {
  const d = 直选样本(), 原 = d.sessions;
  d.表.invitationMode = "public";
  await 打开直选(d);
  await 求值("document.querySelector('.wb-targets button').click()");
  await 等待条件("document.body.innerText.includes('对话或权限与选择不一致')");
  assert.equal(d.请求()[1][1].flow, "public");
  assert.doesNotMatch(await 页面文本(), /生成绑定码|生成邀请/);
  await 外点关闭();
  d.sessions = (op, body) => {
    if (op === "invite") return [503, {}];
    const r = 原(op, body);
    if (op === "preview") {
      delete r[1].expiresAt;
      Object.assign(r[1], 公开设置, { flow: "public" });
    }
    return r;
  };
  await 点按钮("＋ 新增绑定");
  await 等待条件("document.querySelector('.wb-targets button:enabled')");
  await 求值("document.querySelector('.wb-targets button').click()");
  await 等待条件("document.querySelector('.wb-terms select')");
  await 求值("[...document.querySelectorAll('.wb-terms select')].forEach(s=>{s.value='limit';s.dispatchEvent(new Event('change',{bubbles:true}))})");
  await 等待条件("document.querySelector('.wb-terms .wb-primary:disabled')");
  await 求值("document.querySelectorAll('.wb-terms input').forEach(x=>{" +
    "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(x,x.type==='text'?'41':'2097-04-23T11:13');" +
    "x.dispatchEvent(new Event('input',{bubbles:true}))})");
  await 点按钮("生成邀请");
  await 等待条件("document.body.innerText.includes('未自动重试') && document.querySelector('.wb-empty')");
  assert.deepEqual(d.请求().slice(4), [["sessions/invite", { selectionId: d.selection.selectionId,
    bindingUntil: new Date("2097-04-23T11:13").getTime(), timeoutMinutes: 41 }]]);
  assert.doesNotMatch(await 页面文本(), /复制绑定指令|生成绑定码/);
});

test("接入02 候选短号重合，生成后只打开回执对应行，复制失败不重新生成", async () => {
  const d = 直选样本(), inviteId = "WB-" + "a".repeat(32);
  const row = { ...公开设置, title: "资料整理", sessionShort: "abcd0001", deadline: Date.now() + 240000,
    hasApplication: false, targetAvailable: true, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
  d.表.invitationMode = "public";
  const { 公开邀请指令 } = await import("../lib/public-invitations.js");
  const 原 = d.sessions;
  const reply = { ok: true, publicView: row.publicView, deadline: row.deadline, inviteId, instruction: 公开邀请指令(inviteId) };
  d.sessions = (op, body) => {
    if (op === "instruction") return [200, reply];
    if (op === "invite") {
      d.表.pending = [{ ...row, sessionShort: "abcd0002", publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() }, row];
      return [200, { ...reply, ...公开设置 }];
    }
    const r = 原(op, body);
    if (op === "preview") {
      delete r[1].expiresAt;
      Object.assign(r[1], 公开设置, { flow: "public" });
    }
    return r;
  };
  await 打开直选(d);
  await 求值("document.querySelector('.wb-targets button').click()");
  await 等待条件("document.querySelector('.wb-terms .wb-primary')");
  await 点按钮("生成邀请");
  await 等待条件("!!window.__h.找弹窗('待绑定详情')");
  await 核对直选弹窗(row.sessionShort, "复制绑定指令");
  reply.instruction += "无关内容";
  await 安装模拟剪贴板();
  await 点按钮("复制绑定指令");
  await 等待条件("document.body.innerText.includes('邀请未核实')");
  assert.equal(await 求值("window.__clip.writes.length"), 0);
  reply.instruction = 公开邀请指令(inviteId);
  await 点按钮("复制绑定指令");
  await 等待条件("window.__clip.writes.length===1");
  await 求值("window.__clip.rejects[0](new Error('denied'));true");
  await 等待条件("document.body.innerText.includes('未能复制')");
  assert.deepEqual(d.请求().slice(3), Array(2).fill(["sessions/instruction", { publicView: row.publicView }]));
  assert.equal(await 求值("window.__clip.execs.length"), 0);
});

test("期限01 拒绝夏令时缺失和重复的分钟，关窗不保存", async () => {
  const d = 直选样本();
  d.表.pending = [{ ...公开设置, title: "时区测试", sessionShort: "abcd0001", deadline: Date.now() + 240000,
    hasApplication: false, targetAvailable: true, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() }];
  await 发("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" }, sid);
  try {
    await 打开页({ 动态: d, 条目们: [] });
    await 等待条件("document.querySelector('tr[data-binding-status=pending]')");
    await 点首个待绑定标题();
    await 等待条件("document.querySelector('.wb-terms select')");
    await 求值("(()=>{const s=document.querySelector('.wb-terms select');s.value='limit';s.dispatchEvent(new Event('change',{bubbles:true}))})()");
    await 等待条件("document.querySelector('input[type=datetime-local]')");
    const sunday = month => 1 + (7 - new Date(Date.UTC(2097, month - 1, 1)).getUTCDay()) % 7;
    for (const [month, day, hour] of [[3, sunday(3) + 7, 2], [11, sunday(11), 1]]) {
      const date = new Date(Date.UTC(2097, month - 1, day, hour, 30)).toISOString().slice(0, 16);
      await 求值("(()=>{const x=document.querySelector('input[type=datetime-local]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(x,'" + date +
        "');x.dispatchEvent(new Event('input',{bubbles:true}))})()");
      await 等待条件("document.querySelector('input[type=datetime-local]').value==='" + date + "' && document.body.innerText.includes('不存在或重复')");
      assert.equal(await 求值("document.querySelector('.wb-terms button').disabled"), true);
    }
    await 外点关闭();
    assert.deepEqual(d.请求(), []);
  } finally { await 发("Emulation.setTimezoneOverride", { timezoneId: "" }, sid); }
});

test("期限01 公开邀请核对原对话，限时与任务分别编辑，关窗不写，改期成功后重新核对", async () => {
  const d = 直选样本(), id = crypto.randomUUID();
  const row = { ...公开设置, title: "开发测试", sessionShort: "aabb0000", deadline: Date.now() + 280000,
    hasApplication: true, targetAvailable: true, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID(),
    program: "codex", threadShort: id.slice(-8), clientId: crypto.randomUUID(), comparison: "004238" };
  d.表.pending = [row];
  d.sessions = (op, body) => {
    if (op === "source") return [200, { ok: true, publicView: body.publicView, threadId: id }];
    if (op !== "terms") return [400, {}];
    const { bindingUntil, timeoutMinutes } = body;
    d.表.pending = [{ ...row, bindingUntil, timeoutMinutes, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() }];
    return [200, { ok: true, status: "updated", bindingUntil, timeoutMinutes, deadline: row.deadline }];
  };
  const 选择 = async (selector, value) => 求值("(()=>{const s=document.querySelector('" + selector +
    "');s.value='" + value + "';s.dispatchEvent(new Event('change',{bubbles:true}))})()");
  const 输入 = async (selector, value) => 求值("(()=>{const x=document.querySelector('" + selector +
    "');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(x,'" + value +
    "');x.dispatchEvent(new Event('input',{bubbles:true}))})()");
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.body.innerText.includes('Codex · " + row.threadShort + "')");
  await 点首个待绑定标题();
  await 等待条件("document.querySelector('.wb-terms select')?.value==='none'");
  assert.deepEqual(d.请求(), []);
  assert.ok(!(await 求值("document.body.innerText")).includes(id));
  await 点按钮("查看完整对话号");
  await 等待条件("document.body.innerText.includes('" + id + "')");
  await 选择(".wb-terms select", "limit");
  await 等待条件("document.querySelector('.wb-terms input[type=datetime-local]')");
  await 输入("input[type=datetime-local]", "2020-01-01T01:02");
  await 等待条件("document.querySelector('input[type=datetime-local]').getAttribute('aria-invalid')==='true'");
  await 外点关闭();
  assert.deepEqual(d.请求(), [["sessions/source", { publicView: row.publicView }]]);
  await 点首个待绑定标题();
  await 等待条件("document.querySelector('.wb-terms select')?.value==='none'");
  await 选择(".wb-terms select", "limit");
  await 等待条件("document.querySelector('input[type=datetime-local]')");
  await 输入("input[type=datetime-local]", "2097-04-23T11:13");
  await 选择(".wb-timeout select", "limit");
  await 等待条件("document.querySelector('.wb-timeout input')");
  await 输入(".wb-timeout input", "27");
  await 点按钮("保存时限");
  await 等待条件("document.body.innerText.includes('时限已保存') && document.querySelector('tr[data-binding-status=pending]')");
  assert.deepEqual(d.请求()[1], ["sessions/terms", { actionId: row.publicAction,
    bindingUntil: new Date("2097-04-23T11:13").getTime(), timeoutMinutes: 27 }]);
  await 点首个待绑定标题();
  await 等待条件("document.querySelector('.wb-timeout input')?.value==='27'");
  assert.equal(await 求值("document.querySelector('input[type=datetime-local]').value"), "2097-04-23T11:13");
  await 核对直选弹窗("绑定时限", "单次任务时限", "拟授予操作", "004238");
  await 外点关闭();
  assert.equal(d.请求().length, 2);
});

test("接入02 批准前复核两项期限，永久绑定可重开和解绑，不发任务", async () => {
  const d = 直选样本();
  const shared = { ...公开设置, title: "临时测试", sessionShort: "babe1234", timeoutMinutes: 17,
    targetAvailable: true, program: "codex", clientId: crypto.randomUUID() };
  const pending = { ...shared, deadline: Date.now() + 240000, hasApplication: true, threadShort: "55555555",
    comparison: "000123", publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
  const bound = { ...shared, callCount: 0, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
  d.表.pending = [pending];
  d.sessions = (op, body) => {
    if (op !== "decide") return [400, {}];
    d.表.pending = [];
    d.表.bound = body.decision === "approve" ? [bound] : [];
    return [200, { ok: true, status: d.表.bound.length ? "approved" : "revoked" }];
  };
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.body.innerText.includes('55555555')");
  await 点首个待绑定标题();
  await 点按钮("批准绑定");
  await 核对直选弹窗("确认批准绑定", "17 分钟", "永久", "000123", "禁止动态提问");
  await 外点关闭();
  assert.deepEqual(d.请求(), []);
  await 点首个待绑定标题();
  await 点按钮("批准绑定");
  await 点按钮("确认批准");
  await 等待条件("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn')");
  await 求值("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn').click()");
  await 核对直选弹窗("绑定详情", "Codex", pending.clientId, "解除绑定");
  await 核对直选弹窗("明确交代任务", "禁止动态提问");
  await 点按钮("解除绑定");
  await 点按钮("确认解绑");
  await 等待条件("document.body.innerText.includes('已解除绑定')");
  assert.deepEqual(d.请求(), [
    ["sessions/decide", { actionId: pending.publicAction, decision: "approve" }],
    ["sessions/decide", { actionId: bound.publicAction, decision: "revoke" }]
  ]);
});

test("接入02 公开邀请可整行核对并取消或拒绝，外点、重开和旧码操作互不干扰", async () => {
  const d = 直选样本();
  const 行 = 待审 => ({ ...公开设置, title: "资料整理", sessionShort: "#aabb000011", deadline: Date.now() + 280000,
    hasApplication: 待审, targetAvailable: true, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID(),
    ...(待审 && { program: "codex", threadShort: "1234abce", clientId: crypto.randomUUID(), comparison: "004237" }) });
  const open = 行(false), pending = 行(true);
  d.表.pending = [open];
  d.sessions = () => {
    const [row] = d.表.pending;
    d.表.pending = [];
    return [200, { ok: true, status: row.hasApplication ? "rejected" : "cancelled" }];
  };
  async function 详情() {
    await 等待条件("document.querySelector('tr[data-binding-status=pending] button.wb-title-btn')");
    await 求值("document.querySelector('tr[data-binding-status=pending] td:nth-child(3)').click()");
    await 等待条件("!!window.__h.找弹窗('待绑定详情')");
    assert.doesNotMatch(await 求值("document.querySelector('dialog[open]').innerText"), /重新生成|确认绑定|取消绑定码/);
  }
  await 打开页({ 动态: d, 条目们: [] });
  await 详情();
  await 点按钮("取消邀请");
  await 外点关闭();
  assert.deepEqual(d.请求(), []);
  await 详情();
  await 点按钮("取消邀请");
  await 点按钮("确认取消");
  await 等待条件("document.body.innerText.includes('已取消邀请')");
  d.表.pending = [pending];
  await 点按钮("刷新");
  await 详情();
  await 核对直选弹窗("Codex", pending.clientId, "004237", "确认期限", "拒绝申请");
  await 点按钮("拒绝申请");
  await 点按钮("返回");
  await 点按钮("拒绝申请");
  await 点按钮("确认拒绝");
  await 等待条件("document.body.innerText.includes('已拒绝申请')");
  assert.deepEqual(d.请求(), [
    ["sessions/dismiss", { actionId: open.publicAction, decision: "cancel" }],
    ["sessions/dismiss", { actionId: pending.publicAction, decision: "reject" }]
  ]);
});

test("接入02 拒绝申请回执丢失后刷新，页面不重提，传输重送不换编号", async () => {
  const d = 直选样本();
  const row = { title: "原对话暂不可核实", sessionShort: "aabb0000", deadline: Date.now() + 150000,
    hasApplication: true, targetAvailable: false, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID(),
    ...公开设置, program: null, threadShort: null, clientId: crypto.randomUUID(), comparison: "012345" };
  d.表.pending = [row];
  d.sessions = () => { d.表.pending = []; return [0]; };
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.body.innerText.includes('申请方待核实')");
  await 点首个待绑定标题();
  await 等待条件("!!window.__h.找弹窗('待绑定详情')");
  await 核对直选弹窗("无法核实原对话", "拒绝申请");
  await 求值("window.提交次数=0;const 原请求=window.fetch;window.fetch=(url,...args)=>{if(url.endsWith('/sessions/dismiss'))window.提交次数++;return 原请求(url,...args)};true");
  await 点按钮("拒绝申请");
  await 点按钮("确认拒绝");
  await 等待条件("document.body.innerText.includes('操作结果待核实') && document.querySelector('.wb-empty')");
  // 响应头前断开时，浏览器可能自行重送同一个 POST。检查页面调用次数和每次到达的原编号。
  assert.equal(await 求值("window.提交次数"), 1);
  assert.ok(d.请求().length >= 1);
  for (const req of d.请求()) assert.deepEqual(req, ["sessions/dismiss", { actionId: row.publicAction, decision: "reject" }]);
});

test("RC6-B 无项目字段也可发码、核对申请、整行打开权限及确认解绑", async () => {
  const d = 直选样本();
  await 发("Emulation.setDeviceMetricsOverride", { width: 714, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
  try {
    await 打开直选(d);
    await 点对话(1);
    await 等待条件("!!window.__h.找弹窗('绑定预览')");
    assert.deepEqual(审批请求(d), []);
    await 点按钮("生成绑定码");
    await 等待条件("document.querySelector('.wb-ticket')?.textContent.length===55");
    assert.equal(await 求值("document.querySelector('.wb-ticket').textContent"), d.code);
    assert.deepEqual(审批请求(d), [["invitations/issue", { selectionId: d.selection.selectionId }]]);
    await 点按钮("关闭");
    await 码详情();
    await 核对直选弹窗("资料整理", "取消绑定码");
    await 点按钮("关闭", "window.__h.找弹窗('待绑定详情')");
    await 等待条件("!document.querySelector('dialog')");
    assert.ok(!(await 求值("document.body.innerHTML")).includes(d.code));
    d.表.pending = [d.申请];
    await 点按钮("刷新");
    await 等待条件("document.body.innerText.includes('待核对申请')");
    assert.equal(d.状态.reviewCalls, 0);
    await 打开审批(d);
    await 核对直选弹窗("#bbcc000022", d.复核.clientId, "读取本次任务答复", "动态提问", "确认绑定");
    await 截图("RC6-approve-light.png");
    const reviewId = d.状态.reviewId;
    await 点按钮("确认绑定", "window.__h.找弹窗('核对绑定申请')");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已确认绑定')");
    assert.deepEqual(d.状态.最近决定, { reviewId, decision: "approve" });
    await 等待条件("document.querySelector('tr[data-binding-status=bound]')");
    assert.match(await 求值("document.querySelector('button[role=tab][aria-pressed=true]').innerText"), /^已绑定/);
    await 求值("document.querySelector('tr[data-binding-status=bound] td:nth-child(3)').click()");
    await 等待条件("!!window.__h.找弹窗('绑定权限')");
    await 核对直选弹窗("#bbcc000022", d.复核.clientId, "读取本次任务答复", "解绑");
    await 截图("RC6-details-light.png");
    await 点按钮("解绑", "window.__h.找弹窗('绑定权限')");
    await 等待条件("!!window.__h.找弹窗('确认解绑')");
    assert.equal(d.请求().some(([op]) => op === "revoke"), false);
    await 点按钮("确认解绑", "window.__h.找弹窗('确认解绑')");
    await 等待条件("!document.querySelector('dialog') && document.querySelector('.wb-empty .wb-primary')");
    assert.deepEqual(d.请求().filter(([op]) => op === "revoke"), [["revoke", { actionId: d.新绑定.actionId }]]);
    assert.ok(!JSON.stringify(d.calls).includes(d.code));
    assert.deepEqual(异常们, []);
  } finally { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); }
});

test("RC6-B 换绑和重新生成只展示最新一次性码，不恢复旧客户端身份", async () => {
  const d = 直选样本();
  const 行 = { ...d.复核, title: "资料整理", sessionShort: "bbcc0002", callCount: 5, rowId: crypto.randomUUID(), actionId: crypto.randomUUID() };
  d.表.bound = [行];
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('tr[data-binding-status=bound]')");
  await 进入绑定操作("换绑");
  await 等待条件("!!window.__h.找弹窗('确认换绑')");
  await 核对直选弹窗(行.clientId, "单独批准");
  assert.deepEqual(d.请求(), []);
  await 点按钮("撤销并尝试生成新码");
  await 等待条件("document.querySelector('.wb-ticket')?.textContent.includes('REBIND')");
  assert.deepEqual(d.请求(), [["rebind", { actionId: 行.actionId, rowId: 行.rowId }]]);
  const 初码 = d.code;
  await 点按钮("关闭");
  await 码详情();
  await 点按钮("重新生成");
  await 等待条件("!!window.__h.找弹窗('重新生成绑定码？')");
  const actionId = d.actionId;
  await 点按钮("确认重新生成");
  await 等待条件("document.querySelector('.wb-ticket')?.textContent.includes('REISSUE')");
  assert.deepEqual(审批请求(d), [["invitations/list", {}], ["invitations/reissue", { actionId }]]);
  assert.ok(!(await 页面文本()).includes(初码));
  assert.ok(!(await 页面文本()).includes(行.clientId));
  await 点按钮("关闭");
  await 等待条件("!document.querySelector('dialog')");
  assert.ok(!(await 求值("document.body.innerHTML")).includes(d.code));
  assert.deepEqual(异常们, []);
});

test("RC6-B 列表混入旧字段或会话标识时不展示、不能继续", async () => {
  for (const key of ["sessionId", "worktreeShort", "branch"]) {
    const d = 直选样本(), 原 = d.sessions;
    d.sessions = (op, body) => {
      const r = 原(op, body);
      r[1].items[0][key] = "PRIVATE_VALUE";
      return r;
    };
    await 打开页({ 动态: d, 条目们: [] });
    await 等待条件("document.querySelector('.wb-empty .wb-primary')");
    await 点按钮("＋ 新增绑定");
    await 等待条件("!!window.__h.找弹窗('无法继续')");
    assert.doesNotMatch(await 页面文本(), /资料整理|PRIVATE_VALUE|重新读取项目/);
    assert.deepEqual(d.请求(), [["sessions/list", {}]]);
  }
});

test("RC6-B 对话选择换页、过期、旧项目动作或预览错配均不得发码", async () => {
  for (const 情况 of ["换页", "过期", "旧项目动作", "同名错配", "混入工作树", "混入分支"]) {
    const d = 直选样本(), 原 = d.sessions;
    d.sessions = (op, body) => {
      const r = 原(op, body);
      if (op === "preview") {
        if (情况 === "过期") r[1].expiresAt = Date.now() - 1;
        if (情况 === "旧项目动作") r[1].actions = ["dispatch", "status", "result", "evidence"];
        if (情况 === "同名错配") r[1].sessionShort = d.rows[1].sessionShort;
        if (情况 === "混入工作树") r[1].worktree = "D:/Demo/archive";
        if (情况 === "混入分支") r[1].branch = "main";
      }
      return r;
    };
    await 打开直选(d);
    await 点对话();
    if (情况 === "换页") {
      await 等待条件("!!window.__h.找弹窗('绑定预览')");
      d.表.targetView = crypto.randomUUID();
      await 点按钮("刷新");
    }
    await 等待条件("!!window.__h.找弹窗('无法继续')", 4000, 情况);
    assert.doesNotMatch(await 页面文本(), /资料整理|生成绑定码|重新读取项目/);
    assert.deepEqual(d.请求(), [["sessions/list", {}], ["sessions/preview", { choiceId: d.rows[0].choiceId }]]);
    assert.deepEqual(异常们, []);
  }
});

test("RC6-B 审批复核须保持所选对话、三项操作和期限，不采信旧项目字段", async () => {
  for (const 修改 of [{ sessionShort: "#aabb000011" }, { actions: ["dispatch", "status", "result"] },
    { actions: ["dispatch", "status", "reply", "evidence"] }, { expiresAt: Date.now() + 9 * 3600000 },
    { worktreeShort: "PRIVATE_VALUE" }, { disableDynamicQuestions: false }]) {
    const d = 直选样本();
    d.表.pending = [{ title: "资料整理", sessionShort: "#bbcc000022", hasApplication: true,
      deadline: Date.now() + 120000, applicationView: crypto.randomUUID() }];
    d.复核修改 = () => 修改;
    await 打开页({ 动态: d, 条目们: [] });
    await 等待条件("document.querySelector('tr[data-binding-status=pending] button.wb-title-btn')");
    await 点首个待绑定标题();
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('申请详情与当前列表不一致')");
    assert.doesNotMatch(await 页面文本(), /PRIVATE_VALUE|确认绑定/);
    assert.equal(d.状态.reviewCalls, 1);
    assert.equal(d.状态.decide请求数, 0);
  }
});

test("RC6-B 读取预览期间切回旧项目入口，迟到结果不能覆盖新页面", async () => {
  const d = 直选样本(), 原 = d.sessions;
  d.sessions = (op, body) => op === "preview" ? [...原(op, body), 600] : 原(op, body);
  await 打开直选(d);
  await 点对话();
  for (let i = 0; !d.selection && i < 150; i++) await 睡(10);
  assert.ok(d.selection, "已收到预览请求");
  delete d.sessions;
  d.projects = 项目样本().projects;
  await 点按钮("刷新");
  await 等待条件("!document.querySelector('dialog')");
  await 点按钮("＋ 新增绑定");
  await 等待条件("!!window.__h.找弹窗('新增绑定 · 选择项目')");
  await 睡(650);
  assert.match(await 页面文本(), /选择项目/);
  assert.doesNotMatch(await 页面文本(), /资料整理|生成绑定码/);
  assert.deepEqual(d.请求(), [["sessions/list", {}], ["sessions/preview", { choiceId: d.rows[0].choiceId }], ["list", {}]]);
  assert.deepEqual(异常们, []);
});

test("D3 仅查选中项目，同名短号、阻止原因、筛选、键盘预览和重选，不发码", async () => {
  const d = 对话样本();
  await 发("Emulation.setDeviceMetricsOverride", { width: 1000, height: 860, deviceScaleFactor: 1, mobile: false }, sid);
  try {
    await 选对话页(d);
    const 文本 = await 求值("document.querySelector('.wb-targets').innerText");
    for (const 词 of ["旧版队列仍在使用", "正在等待绑定", "已绑定", "旧任务尚未收尾", "aaaa0001", "bbbb0002"]) assert.ok(文本.includes(词), 词);
    assert.equal(await 求值("document.querySelectorAll('.wb-targets button:disabled').length"), 4);
    await 点对话(2);
    await 截图("D3-list.png");
    await 求值("document.querySelector('.wb-search').focus()");
    await 发("Input.insertText", { text: "BBBB" }, sid);
    await 等待条件("document.querySelectorAll('.wb-targets button').length===1");
    const 旧 = d.rows[1].choiceId;
    await 求值("document.querySelector('.wb-targets button').focus()");
    for (const type of ["keyDown", "keyUp"]) await 发("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" && { text: "\r" }) }, sid);
    await 等待条件("!!window.__h.找弹窗('绑定预览')");
    const 预览 = await 求值("document.querySelector('dialog').innerText");
    for (const 词 of ["接口审计", "bbbb0002", "D:/Demo/read", "develop", "派单、查询任务状态", "选择有效至", "项目授权到期", "禁止动态提问", "权限审批"]) assert.ok(预览.includes(词), 词);
    for (const id of [旧, d.selection.selectionId, d.selection.targetView, d.list.items[1].targetsId]) {
      assert.equal(await 求值("document.body.innerHTML.includes(" + JSON.stringify(id) + ")"), false);
    }
    assert.doesNotMatch(预览, /aaaa0001/);
    await 截图("D3-preview.png");
    await 求值("document.body.setAttribute('data-ds-dark-theme','1')");
    await 发("Emulation.setDeviceMetricsOverride", { width: 360, height: 800, deviceScaleFactor: 1, mobile: false }, sid);
    await 截图("D3-narrow.png");
    assert.ok(await 求值("document.querySelector('dialog').scrollHeight <= document.querySelector('dialog').clientHeight"));
    const 无溢出 = "document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth";
    assert.ok(await 求值(无溢出));
    await 点按钮("重选对话");
    await 等待条件("!!document.querySelector('.wb-targets button')");
    assert.ok(await 求值(无溢出));
    assert.notEqual(d.rows[1].choiceId, 旧);
    await 点按钮("刷新对话");
    await 等待条件("!!document.querySelector('.wb-targets button')");
    const 取 = ["targets/list", { choiceId: d.list.items[1].targetsId }];
    assert.deepEqual(d.请求(), [["list", {}], 取, ["targets/preview", { choiceId: 旧 }], 取, 取]);
    await 点按钮("取消");
    await 等待条件("!document.querySelector('dialog') && window.__h.活动文本().includes('新增绑定')");
    assert.deepEqual(异常们, []);
  } finally { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); }
});

test("D3 长标题与长工作树路径在窄屏完整换行，早于选择期限的项目到期须停止预览", async () => {
  const d = 对话样本(), 原 = d.targets;
  d.list.items[1].rule.worktree = "D:/" + "project".repeat(18) + "/read";
  d.list.items[1].rule.cwd = d.list.items[1].cwd = d.list.items[1].rule.worktree + "/docs";
  d.list.items[1].rule.expiresAt = Date.now() + 2500;
  const 长标题 = "Project".repeat(45);
  d.targets = (op, b) => {
    const r = 原(op, b);
    if (op === "list") r[1].items[0].title = 长标题;
    return r;
  };
  await 发("Emulation.setDeviceMetricsOverride", { width: 360, height: 800, deviceScaleFactor: 1, mobile: false }, sid);
  try {
    await 选对话页(d);
    const 不溢出 = "[...document.querySelectorAll('dialog,.wb-targets,.wb-targets button,.wb-preview dd')].every(el=>el.scrollWidth<=el.clientWidth+1)";
    assert.ok(await 求值(不溢出));
    await 点对话();
    await 等待条件("!!window.__h.找弹窗('绑定预览')");
    assert.ok(await 求值(不溢出));
    assert.ok((await 页面文本()).includes(长标题));
    await 等待条件("document.body.innerText.includes('已到期')", 4000);
    assert.ok(!(await 页面文本()).includes(长标题));
  } finally { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); }
});

test("D3 首次授权后主动重读并选择，不凭原项目名或目录跳转，宿主锁定不妨碍选对话", async () => {
  const d = 对话样本();
  await 核对项目(d);
  await 点按钮("确认项目范围");
  await 等待条件("!!window.__h.找弹窗('项目范围已确认')");
  const id = crypto.randomUUID();
  d.list.items[0] = { ...d.list.items[0], rule: d.preview.rule, targetsId: id };
  d.targets = () => [200, { ok: true, targetView: crypto.randomUUID(), confirmBy: d.list.selectBy, items: [] }];
  await 点按钮("重新读取项目");
  await 等待条件("!!document.querySelector('.wb-projects button')");
  assert.equal(d.请求().at(-1)[0], "list");
  await 求值("document.querySelector('.wb-projects button').click()");
  await 等待条件("!!window.__h.找弹窗('现有项目范围')");
  await 点按钮("选择对话");
  await 等待条件("document.body.innerText.includes('暂无符合范围的对话')");
  assert.deepEqual(d.请求().at(-1), ["targets/list", { choiceId: id }]);
  await 点按钮("取消");
  await 等待条件("!document.querySelector('dialog')");
  await 选项目(2);
  await 点按钮("选择对话");
  await 等待条件("document.body.innerText.includes('暂无符合范围的对话')");
  assert.deepEqual(d.请求().at(-1), ["targets/list", { choiceId: d.list.items[2].targetsId }]);
});

test("D3 拒绝重复、错配、越权和延期的列表或预览，不把错误当作空列表", async () => {
  for (const [op, 变体] of Object.entries({ list: [
    x => x.items[1].sessionShort = x.items[0].sessionShort,
    x => x.items[1].choiceId = x.items[0].choiceId,
    x => x.items[2].choiceId = crypto.randomUUID(),
    x => x.items[0].blocked = "unknown",
  ], preview: [
    x => x.sessionShort = "bbbb0002", x => x.title = "错配", x => x.cwd += "/new",
    x => x.worktree += "/new", x => x.branch = "other", x => x.actions = ["status","cancel"],
    x => x.expiresAt++, x => x.confirmBy++, x => x.disableDynamicQuestions = false, x => delete x.selectionId,
  ] })) for (const 改 of 变体) {
    const d = 对话样本(), 原 = d.targets;
    const 列表 = op === "list";
    d.targets = (op, body) => {
      const r = 原(op, body);
      if (op === (列表 ? "list" : "preview")) 改(r[1]);
      return r;
    };
    await 打开动态页(d);
    await 选项目(1);
    await 点按钮("选择对话");
    if (!列表) { await 等待条件("!!document.querySelector('.wb-targets button')"); await 点对话(); }
    await 等待条件("!!window.__h.找弹窗('无法继续')");
    assert.doesNotMatch(await 页面文本(), /暂无符合范围|绑定预览|错配/);
  }
});

test("D3 预览失权、迟到与选择页交接，旧总览不会误关刚打开的预览", async () => {
  const d = 对话样本();
  await 选对话页(d);
  let 已发 = false;
  d.respond = () => { 已发 = true; return [200, d.表, 500]; };
  await 点按钮("刷新");
  for (let i = 0; !已发 && i < 150; i++) await 睡(10);
  assert.ok(已发);
  await 点对话();
  await 等待条件("!!window.__h.找弹窗('绑定预览')");
  await 睡(550);
  assert.ok(await 求值("!!window.__h.找弹窗('绑定预览')"));
  d.respond = () => [200, d.表];
  d.表.targetView = crypto.randomUUID();
  await 点按钮("刷新");
  await 等待条件("document.body.innerText.includes('对话选择已更新')");
  assert.doesNotMatch(await 页面文本(), /aaaa0001|D:\/Demo\/read/);
  for (const 事件 of ["撤权", "关闭", "能力消失", "分支", "失权"]) {
    const e = 对话样本(), 原 = e.targets;
    await 选对话页(e);
    e.targets = (op, body) => 事件 === "分支" ? [409, { reason: "branch" }] :
      事件 === "失权" ? [403, {}] : [...原(op, body), 400];
    await 点对话();
    if (事件 === "分支") await 等待条件("document.body.innerText.includes('无法核实 Git')");
    else if (事件 === "失权") await 等待条件("document.body.innerText.includes('权限不足')");
    else {
      await 等待条件("document.body.innerText.includes('正在核对对话')");
      for (let i = 0; !e.selection && i < 100; i++) await 睡(10);
      assert.ok(e.selection);
      if (事件 === "关闭") await 点按钮("取消");
      else {
        if (事件 === "撤权") e.respond = () => [403, {}];
        else delete e.targets;
        await 点按钮("刷新");
      }
      await 等待条件("!document.querySelector('dialog')");
      await 睡(450);
    }
    assert.doesNotMatch(await 页面文本(), /绑定预览|aaaa0001|D:\/Demo\/read/);
    if (["撤权","失权"].includes(事件)) assert.doesNotMatch(await 页面文本(), /发布前检查/);
    assert.deepEqual(异常们, []);
  }
});

test("D3 项目页截止时收回对话预览，选择不能因重选或刷新续期", async () => {
  const d = 对话样本();
  d.list.selectBy = Date.now() + 2200;
  await 选对话页(d);
  await 点对话();
  await 等待条件("!!window.__h.找弹窗('绑定预览')");
  await 等待条件("document.body.innerText.includes('已到期')", 4000);
  assert.doesNotMatch(await 页面文本(), /绑定预览|aaaa0001/);
  assert.equal(d.请求().length, 3);
});

function 邀请样本() {
  const d = 对话样本();
  d.表.pending = [];
  d.期限 = Date.now() + 260000;
  d.操作 = () => d.请求().filter(([op]) => op.startsWith("invitations/"));
  d.invitations = (op, body) => {
    if (op === "list") {
      d.actionId = crypto.randomUUID();
      return [200, { ok: true, items: d.表.pending.map(x => ({ ...x, actionId: d.actionId })) }];
    }
    if (op === "issue" ? body.selectionId !== d.selection.selectionId : body.actionId !== d.actionId) return [409, {}];
    if (op === "cancel") { d.表.pending = []; return [200, { ok: true }]; }
    if (!["issue", "reissue"].includes(op)) return [400, {}];
    const inviteView = crypto.randomUUID();
    // 新旧码同目标、同截止时间。仅用模拟码截图和验证剪贴板。
    d.code = "DEMO".padEnd(22, "_") + "." + (op === "issue" ? "FIRST" : "SECOND").padEnd(32, "0");
    delete d.表.targetView;
    d.表.pending = [{ title: d.selection.title, sessionShort: d.selection.sessionShort,
      branch: "develop", worktreeShort: "read", inviteView, deadline: d.期限, hasApplication: false }];
    return [200, { ok: true, code: d.code, deadline: d.期限, inviteView }];
  };
  return d;
}
async function 到签发(d) {
  await 选对话页(d);
  await 点对话(1);
  await 等待条件("!!window.__h.找弹窗('绑定预览')");
  assert.equal(d.操作().length, 0);
}
async function 显示码(d) {
  await 到签发(d);
  await 点按钮("生成绑定码");
  await 等待条件("document.querySelector('.wb-ticket')?.textContent.length===55");
}
async function 码详情() {
  await 等待条件("!!document.querySelector('tr[data-binding-status=pending] .wb-title-btn')");
  await 求值("document.querySelector('tr[data-binding-status=pending] .wb-title-btn').click()");
  await 等待条件("!!window.__h.找弹窗('待绑定详情')");
}

test("D4 确认后只签发一次，主动复制申请指令，刷新保留原窗口，关闭后无法取回", async () => {
  const d = 邀请样本();
  await 发("Emulation.setDeviceMetricsOverride", { width: 1000, height: 860, deviceScaleFactor: 1, mobile: false }, sid);
  try {
    await 到签发(d);
    await 安装模拟剪贴板();
    await 求值("(()=>{const b=document.querySelector('dialog .wb-primary');b.click();b.click()})()");
    await 等待条件("document.querySelector('.wb-ticket')?.textContent.length===55");
    assert.deepEqual(d.操作(), [["invitations/issue", { selectionId: d.selection.selectionId }]]);
    assert.equal(await 求值("window.__clip.writes.length"), 0);
    assert.equal(await 求值("document.querySelector('.wb-ticket').textContent"), d.code);
    await 截图("D4-code.png");
    await 点按钮("刷新");
    await 等待条件("document.querySelector('.wb-time')?.textContent.includes(':')");
    await 求值("document.body.setAttribute('data-ds-dark-theme','1')");
    await 发("Emulation.setDeviceMetricsOverride", { width: 360, height: 800, deviceScaleFactor: 1, mobile: false }, sid);
    await 截图("D4-narrow.png");
    assert.ok(await 求值("['dialog','.wb-ticket'].every(s=>{const e=document.querySelector(s);return e.scrollWidth<=e.clientWidth+1 && e.scrollHeight<=e.clientHeight+1})"));
    await 点按钮("复制绑定指令");
    const 文本 = await 求值("window.__clip.writes[0]");
    assert.deepEqual(JSON.parse(文本.split("\n")[1]), { op: "apply", code: d.code });
    assert.doesNotMatch(文本, /D:|接口审计|bbbb0002|dispatch|https?:/);
    await 求值("window.__clip.resolves[0]()");
    await 等待条件("document.body.innerText.includes('绑定指令已复制')");
    await 点按钮("关闭");
    await 等待条件("!document.querySelector('dialog')");
    await 码详情();
    assert.ok(!JSON.stringify(d.calls).includes(d.code));
    assert.ok(!(await 求值("document.body.innerHTML+location.href+JSON.stringify(localStorage)+JSON.stringify(sessionStorage)")).includes(d.code));
    assert.equal(d.操作().length, 1);
  } finally { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); }
});

test("D4 客户端通道不可用时清除原码，仅保留取消旧码", async () => {
  const d = 邀请样本();
  await 显示码(d);
  d.仅取消 = true;
  await 点按钮("刷新");
  await 等待条件("!document.querySelector('dialog') && document.body.textContent.includes('客户端通道暂不可用')");
  assert.ok(!(await 页面文本()).includes(d.code));
  assert.equal(await 求值("[...document.querySelectorAll('button')].find(b => b.textContent.includes('新增绑定')).disabled"), true);
  await 码详情();
  assert.equal(await 求值("[...document.querySelectorAll('dialog button')].some(b => b.textContent === '重新生成')"), false);
  await 点按钮("取消绑定码");
  await 等待条件("!!window.__h.找弹窗('取消绑定码？')");
  await 点按钮("确认取消绑定码");
  await 等待条件("!document.querySelector('tr[data-binding-status=pending]')");
  assert.deepEqual(d.操作().map(x => x[0]), ["invitations/issue", "invitations/list", "invitations/cancel"]);
});

test("D4 取消与重发须二次确认，返回不变更，已兑换不再提供操作", async () => {
  const d = 邀请样本();
  await 显示码(d);
  const 旧 = d.code;
  await 点按钮("关闭");
  await 码详情();
  await 点按钮("取消绑定码");
  await 等待条件("!!window.__h.找弹窗('取消绑定码？')");
  await 点按钮("返回");
  assert.equal(d.操作().length, 2);
  await 码详情();
  await 点按钮("重新生成");
  await 等待条件("!!window.__h.找弹窗('重新生成绑定码？')");
  const id = d.actionId;
  await 点按钮("确认重新生成");
  await 等待条件("document.querySelector('.wb-ticket')?.textContent.includes('SECOND')");
  assert.deepEqual(d.操作().at(-1), ["invitations/reissue", { actionId: id }]);
  assert.ok(!(await 页面文本()).includes(旧));
  const [新] = d.表.pending;
  d.表.pending = [{ ...新, hasApplication: true, inviteView: undefined, applicationView: crypto.randomUUID() }];
  await 点按钮("刷新");
  await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('待核对申请')");
  await 码详情();
  assert.doesNotMatch(await 求值("document.querySelector('dialog').innerText"), /重新生成|取消绑定码|复制绑定指令/);
  const e = 邀请样本();
  await 显示码(e);
  await 点按钮("关闭");
  await 码详情();
  await 点按钮("取消绑定码");
  await 等待条件("!!window.__h.找弹窗('取消绑定码？')");
  await 点按钮("确认取消绑定码");
  await 等待条件("document.body.innerText.includes('已取消绑定码') && !document.querySelector('tr[data-binding-status=pending]')");
  assert.deepEqual(e.操作().at(-1), ["invitations/cancel", { actionId: e.actionId }]);
});

test("D4 响应丢失或错配只复查列表，拒绝过期、无效或已被替换的码", async () => {
  for (const 故障 of ["截断", "断流", "换码", "超期", "篡改", "延期", "分支", "禁止"]) {
    const d = 邀请样本(), 正常 = d.invitations;
    d.invitations = (op, body) => {
      // Chrome 在未收到响应头时可能重传同一 POST。按宿主语义，旧选择只能拒绝。
      if (d.code) return [409, {}];
      const [, r] = 正常(op, body);
      if (故障 === "截断") return ["cut"];
      if (故障 === "断流") return [0];
      if (故障 === "换码") d.表.pending[0].inviteView = crypto.randomUUID();
      if (故障 === "超期") r.deadline = Date.now() - 1;
      if (故障 === "篡改") r.code += "!";
      if (故障 === "延期") r.deadline++;
      if (故障 === "分支") d.表.pending[0].branch = "wrong";
      if (故障 === "禁止") return [403, {}];
      return [200, r];
    };
    await 到签发(d);
    await 求值(`(()=>{
      window.__seen=false;
      window.__issue=0;
      const send=window.fetch;
      window.fetch=(url,opts)=>{if(String(url).endsWith('/issue'))window.__issue++;return send(url,opts)};
      new MutationObserver(()=>{if(document.querySelector('.wb-ticket'))window.__seen=true})
        .observe(document.body,{childList:true,subtree:true});
    })()`);
    await 点按钮("生成绑定码");
    await 等待条件("!document.querySelector('dialog') && " + (故障 === "禁止" ? "document.body.innerText.includes('权限不足')" :
      "!!document.querySelector('tr[data-binding-status=pending]')"), 4000, 故障);
    assert.equal(await 求值("window.__seen"), false, 故障);
    assert.equal(await 求值("window.__issue"), 1, 故障);
    assert.ok(d.操作().length >= 1);
    for (const 操作 of d.操作()) assert.deepEqual(操作, ["invitations/issue", { selectionId: d.selection.selectionId }]);
  }
});

test("D4 确认前重发、交换操作或审批，不能按相同标题或相同期限操作新邀请", async () => {
  for (const 故障 of ["新版本", "兑换", "重复操作", "确认中换码", "旧操作被拒"]) {
    const d = 邀请样本(), 原 = d.invitations;
    await 显示码(d);
    await 点按钮("关闭");
    await 码详情();
    d.invitations = (op, body) => {
      if (op === "cancel") return [409, {}];
      const [, r] = 原(op, body);
      if (故障 === "新版本") r.items[0].inviteView = crypto.randomUUID();
      if (故障 === "兑换") r.items[0].hasApplication = true;
      if (故障 === "重复操作") r.items.push({ ...r.items[0], inviteView: crypto.randomUUID() });
      return [200, r];
    };
    await 点按钮("取消绑定码");
    if (故障 === "确认中换码" || 故障 === "旧操作被拒") {
      await 等待条件("!!window.__h.找弹窗('取消绑定码？')");
      if (故障 === "确认中换码") {
        d.表.pending[0].inviteView = crypto.randomUUID();
        await 点按钮("刷新");
      } else await 点按钮("确认取消绑定码");
    }
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('待绑定列表')", 3500, 故障);
    assert.equal(d.操作().length, 故障 === "旧操作被拒" ? 3 : 2);
  }
});

test("D4 原码在到期、隐藏、页面退出、失权、能力撤回和核实失败时清除，迟到复制不恢复", async () => {
  for (const 场景 of ["到期", "隐藏", "退出", "失权", "能力", "失败", "重发"]) {
    const d = 邀请样本();
    if (场景 === "到期") d.期限 = Date.now() + 2000;
    await 显示码(d);
    await 安装模拟剪贴板();
    await 点按钮("复制绑定指令");
    if (场景 === "隐藏") await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'))");
    else if (场景 === "退出") await 求值("window.dispatchEvent(new PageTransitionEvent('pagehide'))");
    else if (场景 !== "到期") {
      if (场景 === "失权") d.respond = () => [403, {}];
      if (场景 === "能力") delete d.invitations;
      if (场景 === "失败") d.respond = () => [503, {}];
      if (场景 === "重发") d.表.pending[0].inviteView = crypto.randomUUID();
      await 点按钮("刷新");
    }
    await 等待条件("!document.querySelector('dialog')", 4000, 场景);
    await 求值("window.__clip.rejects[0](new Error('late'))");
    assert.equal(await 求值("window.__clip.execs.length"), 0);
    assert.ok(!(await 求值("document.body.innerHTML")).includes(d.code));
    assert.doesNotMatch(await 页面文本(), /未能复制|指令已复制/);
  }
});

test("D4 在途发码隐藏后丢弃迟到响应，复制失败仅允许用户重试", async () => {
  const d = 邀请样本(), 原 = d.invitations;
  d.invitations = (...args) => [...原(...args), 450];
  await 到签发(d);
  await 点按钮("生成绑定码");
  for (let i = 0; !d.code && i < 100; i++) await 睡(10);
  assert.ok(d.code);
  await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'))");
  await 等待条件("!document.querySelector('dialog')");
  await 求值("delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'))");
  await 等待条件("!!document.querySelector('tr[data-binding-status=pending]')");
  await 睡(500);
  assert.equal(d.操作().length, 1);
  assert.ok(!(await 求值("document.body.innerHTML")).includes(d.code));
  const e = 邀请样本();
  await 显示码(e);
  await 安装模拟剪贴板();
  await 点按钮("复制绑定指令");
  await 点按钮("复制绑定指令");
  await 求值("window.__clip.rejects[0](new Error('denied'))");
  await 等待条件("document.body.innerText.includes('未能复制')");
  assert.equal(await 求值("window.__clip.writes.length"), 1);
  await 点按钮("复制绑定指令");
  await 求值("window.__clip.resolves[1]()");
  await 等待条件("document.body.innerText.includes('绑定指令已复制')");
  assert.equal(e.操作().length, 1);
  assert.deepEqual(异常们, []);
});

function 换绑样本(场景) {
  const d = 邀请样本();
  d.rebind = d.reviews = true;
  const old = d.绑定;
  d.respond = op => {
    if (op !== "rebind") return [200, d.表];
    if (场景 === "失权") return [403, {}];
    d.表.bound = d.表.bound.filter(x => x !== old);
    const r = { ok: true, rowId: old.rowId, pendingCleanup: 场景 === "收尾", invitation: null };
    if (场景 === "收尾" || 场景 === "停发") return [200, r];
    const deadline = d.期限, inviteView = crypto.randomUUID();
    d.code = "DEMO".padEnd(22, "_") + "." + "REPLACE".padEnd(32, "0");
    d.表.pending = [{ title: old.title, sessionShort: old.sessionShort, worktreeShort: old.worktreeShort,
      branch: old.branch, deadline, inviteView, hasApplication: false }];
    r.invitation = { ok: true, deadline, inviteView, code: d.code };
    if (场景 === "错行") r.rowId = d.表.bound[0].rowId;
    if (场景 === "重发") d.表.pending[0].inviteView = crypto.randomUUID();
    if (场景 === "断流") return ["cut"];
    return [200, r, 场景 === "隐藏" ? 420 : 60];
  };
  return d;
}

test("E1 换绑仅限生效行，核对客户端和历史，双击只发一次，新码核对后展示", async () => {
  const d = 换绑样本();
  await 打开动态页(d);
  await 进入绑定操作("换绑");
  await 等待条件("!!window.__h.找弹窗('确认换绑')");
  const 文本 = await 求值("document.querySelector('dialog').innerText");
  for (const s of [d.绑定.clientId, "对话历史", "不会自动停止", "单独批准", "不会恢复"]) assert.ok(文本.includes(s), s);
  assert.equal(await 求值("document.querySelector('dialog').scrollTop"), 0);
  await 截图("E1-confirm.png");
  await 点按钮("取消", "document.querySelector('dialog')");
  assert.deepEqual(d.请求(), []);
  await 进入绑定操作("换绑");
  await 等待条件("!!window.__h.找弹窗('确认换绑')");
  await 求值("var b=document.querySelector('dialog .wb-danger');b.click();b.click()");
  await 等待条件("!!document.querySelector('.wb-ticket')?.textContent");
  assert.equal(await 求值("document.querySelector('.wb-ticket').textContent"), d.code);
  assert.deepEqual(d.请求(), [["rebind", { actionId: d.绑定.actionId, rowId: d.绑定.rowId }]]);
  assert.equal(await 求值("document.body.innerHTML.includes(" + JSON.stringify(d.绑定.clientId) + ")"), false);
  await 点按钮("关闭", "document.querySelector('dialog')");
  await 等待条件("!document.querySelector('dialog')");
  assert.equal(await 求值("document.body.innerHTML.includes(" + JSON.stringify(d.code) + ")"), false);
  assert.equal(await 求值("document.querySelectorAll('tr[data-binding-status=pending] button:not(.wb-title-btn)').length"), 0);
});

test("E1 不能确认换绑时不展示原码、不自动重试，也不能用迟到响应覆盖失权", async () => {
  for (const 场景 of ["收尾", "停发", "错行", "断流", "重发", "隐藏", "失权"]) {
    const d = 换绑样本(场景);
    await 打开动态页(d);
    await 进入绑定操作("换绑");
    await 等待条件("!!window.__h.找弹窗('确认换绑')");
    await 点按钮("撤销并尝试生成新码");
    if (场景 === "隐藏") {
      for (let i = 0; !d.code && i < 60; i++) await 睡(10);
      assert.ok(d.code);
      await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'))");
      await 求值("delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'))");
      await 睡(500);
    } else if (场景 === "失权") {
      await 等待条件("!document.querySelector('tr[data-binding-status=bound]') && !document.querySelector('dialog')");
      await 睡(150);
    } else {
      const 关键词 = { 收尾: "仍需收尾", 停发: "未能确认新码", 重发: "已失效" }[场景] || "未能确认换绑结果";
      await 等待条件("document.body.innerText.includes('" + 关键词 + "')", 5000, 场景);
    }
    assert.equal(d.calls.filter(([op]) => op === "rebind").length, 1);
    assert.equal(await 求值("!!document.querySelector('.wb-ticket')"), false);
    if (d.code) assert.equal(await 求值("document.body.innerHTML.includes(" + JSON.stringify(d.code) + ")"), false);
    assert.doesNotMatch(await 页面文本(), /撤销并尝试生成新码/);
  }
});

test("UI3 维护入口复核、取消、二次确认、防重和刷新，保留活动配置", async () => {
  const d = 动态样本(), 调用 = [];
  const id = "old-id";
  d.legacy = (op, x) => {
    调用.push([op, x]);
    if (op === "preview") return [200, { ok: true, ...x, reviewId: d.reviewId = crypto.randomUUID() }];
    状态.条目们 = 状态.条目们.filter(e => e.options.id !== id);
    return [200, { ok: true, removed: true, reviewId: x.reviewId }, 150];
  };
  await 打开页({ 动态: d, 条目们: [条目(id, 甲配置, { disabled: true }), 条目("active", 乙配置)] });
  await 等待列表();
  await 点行标题("active");
  await 等待条件("!!document.querySelector('dialog .wb-advanced')");
  assert.doesNotMatch(await 页面文本(), /移除旧配置/);
  await 点按钮("关闭", "document.querySelector('dialog')");
  await 点行标题(id);
  await 等待详情按钮("移除旧配置");
  assert.equal(调用.length, 0);
  await 求值("document.body.setAttribute('data-ds-dark-theme','1')");
  await 截图("UI3-detail-dark.png");
  await 点按钮("移除旧配置");
  await 等待条件("!!document.querySelector('dialog input[type=checkbox]')");
  assert.equal(await 求值("document.querySelector('dialog .wb-danger').disabled"), true);
  const 文字 = await 求值("document.querySelector('dialog').innerText");
  for (const 值 of [id, 甲配置.sessionId, 甲配置.queueDir, "保留 DSH 对话", "不会自动绑定"]) assert.ok(文字.includes(值), 值);
  await 截图("UI3-confirm.png");
  assert.equal(await 求值("document.activeElement === document.querySelector('dialog h2')"), true);
  await 鼠标点击(8, 8);
  await 等待条件("!document.querySelector('dialog')");
  assert.equal(调用.length, 1);
  await 点行标题(id);
  await 等待详情按钮("移除旧配置");
  await 点按钮("移除旧配置");
  await 等待条件("!!document.querySelector('dialog input[type=checkbox]')");
  await 点按钮("取消", "document.querySelector('dialog')");
  await 等待详情按钮("移除旧配置");
  assert.equal(调用.length, 2);
  await 点按钮("移除旧配置");
  await 等待条件("!!document.querySelector('dialog input[type=checkbox]')");
  await 求值("document.querySelector('dialog input').click()");
  await 等待条件("!document.querySelector('dialog .wb-danger').disabled");
  await 求值("var b=document.querySelector('dialog .wb-danger');b.click();b.click()");
  await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已移除旧配置')");
  assert.deepEqual(调用.map(x => x[0]), ["preview", "preview", "preview", "remove"]);
  assert.deepEqual(调用.at(-1)[1], { reviewId: d.reviewId, confirmed: true });
  await 等待条件("!window.__h.行('old-id') && !!window.__h.行('active')");
});

test("UI3 拒绝时不提交，失去能力关闭确认，结果不明不伪报成功也不重试", async () => {
  const d = 动态样本();
  let 提交 = 0, 失败 = true;
  const 处理 = (op, x) => {
    if (op === "preview") return 失败 ? [409, { ok: false, reason: "legacy_files" }] :
      [200, { ok: true, ...x, reviewId: crypto.randomUUID() }];
    提交++;
    return [200, { ok: true, removed: true, reviewId: crypto.randomUUID() }];
  };
  d.legacy = 处理;
  await 打开页({ 动态: d, 条目们: [条目("old-id", 甲配置, { disabled: true })] });
  await 等待列表();
  await 点行标题("old-id");
  await 等待详情按钮("移除旧配置");
  await 点按钮("移除旧配置");
  await 等待条件("document.querySelector('dialog').innerText.includes('请勿清空目录')");
  失败 = false;
  await 点按钮("移除旧配置");
  await 等待条件("!!document.querySelector('dialog input')");
  d.legacy = null;
  await 点按钮("刷新");
  await 等待条件("!document.querySelector('dialog')");
  assert.equal(提交, 0);
  d.legacy = 处理;
  await 点按钮("刷新");
  await 等待条件("!!window.__h.行('old-id')");
  await 点行标题("old-id");
  await 等待详情按钮("移除旧配置");
  await 点按钮("移除旧配置");
  await 等待条件("!!document.querySelector('dialog input')");
  await 求值("document.querySelector('dialog input').click()");
  await 点按钮("确认移除");
  await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('未能确认移除结果')");
  await 等待条件("!!window.__h.行('old-id')");
  assert.doesNotMatch(await 页面文本(), /已移除旧配置/);
  assert.equal(提交, 1);
});

function 动态样本() {
  const 对话 = { title: "发布前检查", worktreeShort: "waybill", branch: "develop" };
  const 绑定 = { ...对话, sessionShort: "aaaa1111", rowId: crypto.randomUUID(), actionId: crypto.randomUUID(),
    worktree: "D:/Demo/waybill", clientId: crypto.randomUUID(), clientName: "外部客户端", identityScope: "client",
    accessMode: "personal", actions: ["dispatch", "status"], disableDynamicQuestions: true, callCount: 0, expiresAt: Date.now() + 3600000 };
  const 表 = { ok: true, bound: [绑定, { ...绑定, sessionShort: "bbbb2222", clientId: crypto.randomUUID(),
    actionId: crypto.randomUUID(), rowId: crypto.randomUUID(), callCount: null, callCountReason: "unverified", actions: ["status"] }],
    pending: [false, true].map((hasApplication, i) => ({ ...对话, hasApplication, deadline: Date.now() + 60000,
      title: ["文档校对", "问题复现"][i], sessionShort: "pending" + i,
      ...(hasApplication ? { applicationView: crypto.randomUUID() } : {}) })) };
  return { 绑定, 表, calls: [], respond: () => [200, 表] };
}

async function 打开动态页(d) {
  await 打开页({ 动态: d });
  await 等待条件("document.querySelectorAll('tr[data-binding-status=bound]').length === 2");
}

test("D1 动态列表分开旧队列，区分零次与未知、两种待绑定、权限与键盘焦点，深浅窄屏", async () => {
  const d = 动态样本();
  await 发("Emulation.setDeviceMetricsOverride", { width: 1080, height: 760, deviceScaleFactor: 1, mobile: false }, sid);
  try {
    await 打开动态页(d);
    const 文本 = await 页面文本();
    for (const s of ["aaaa1111", "bbbb2222", "等待使用绑定码", "待核对申请", "领取记录待核实", "旧版文件队列", "外部客户端"]) assert.ok(文本.includes(s), s);
    assert.equal(await 求值("document.querySelector('tr[data-binding-status=bound] td:nth-child(4)').innerText"), "0");
    assert.equal(await 求值("document.querySelector('.wb-tabs .wb-count').textContent"), "4");
    assert.doesNotMatch(文本, /运单插件开发|D:\/Demo|接单状态/);
    assert.equal(await 求值("document.body.innerHTML.includes(" + JSON.stringify(d.绑定.actionId) + ")"), false);
    await 截图("D1-list.png");
    await 求值("document.querySelectorAll('.wb-tabs button')[2].click()");
    await 等待条件("!document.querySelector('tr[data-binding-status=bound]')");
    await 点首个待绑定标题();
    await 等待条件("!!window.__h.找弹窗('待绑定详情')");
    await 点按钮("关闭", "document.querySelector('dialog')");
    await 求值("document.querySelectorAll('.wb-tabs button')[1].click()");
    await 等待条件("!document.querySelector('tr[data-binding-status=pending]')");
    await 求值("document.body.setAttribute('data-ds-dark-theme','1');document.querySelector('.wb-title-btn').focus()");
    await 等待条件("document.activeElement === document.querySelector('.wb-title-btn')");
    for (const type of ["keyDown", "keyUp"]) await 发("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" && { text: "\r" }) }, sid);
    await 等待条件("!!window.__h.找弹窗('绑定权限')");
    const 详情 = await 求值("document.querySelector('dialog').innerText");
    for (const s of ["D:/Demo/waybill", "develop", "派单、查询任务状态", "动态提问", "权限审批保留", d.绑定.clientId]) assert.ok(详情.includes(s), s);
    for (const type of ["keyDown", "keyUp"]) await 发("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sid);
    await 等待条件("!document.querySelector('dialog') && document.activeElement === document.querySelector('.wb-title-btn')");
    await 求值("document.querySelectorAll('tr[data-binding-status=bound] .wb-title-btn')[1].click()");
    await 等待条件("!!window.__h.找弹窗('绑定权限')");
    const 仅查 = await 求值("document.querySelector('dialog').innerText");
    assert.match(仅查, /本次绑定的领取记录暂时无法核实/);
    assert.doesNotMatch(仅查, /派单/);
    await 点按钮("关闭", "document.querySelector('dialog')");
    await 等待条件("!document.querySelector('dialog')");
    await 发("Emulation.setDeviceMetricsOverride", { width: 360, height: 800, deviceScaleFactor: 1, mobile: false }, sid);
    await 截图("D1-dark.png");
    await 进入绑定操作("解绑");
    await 等待条件("!!window.__h.找弹窗('确认解绑') && window.__h.活动文本() === '取消'");
    assert.equal(await 求值("document.documentElement.scrollWidth <= innerWidth && document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth"), true);
    await 截图("D1-confirm.png");
    await 点按钮("取消");
    await 等待条件("!document.querySelector('dialog')");
    assert.ok(d.calls.every(([op, body]) => op === "overview" && body === "{}"));
  } finally { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); }
});

test("D1 刷新只沿用原授权，确认防重，收尾提示不等于终止任务", async () => {
  const d = 动态样本();
  await 打开动态页(d);
  await 进入绑定操作("解绑");
  await 等待条件("!!window.__h.找弹窗('确认解绑')");
  d.绑定.rowId = crypto.randomUUID();
  await 点按钮("刷新");
  await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('绑定已变化')");
  await 进入绑定操作("解绑");
  await 等待条件("!!window.__h.找弹窗('确认解绑')");
  d.绑定.actionId = crypto.randomUUID();
  d.绑定.callCount = 9;
  await 点按钮("刷新");
  await 等待条件("document.querySelector('.wb-num').innerText === '9'");
  d.respond = op => {
    if (op === "overview") return [200, d.表];
    d.表.bound.shift();
    return [200, { ok: true, pendingCleanup: true }, 150];
  };
  await 求值("var b=document.querySelector('dialog .wb-danger');b.click();b.click()");
  await 等待条件("document.body.innerText.includes('旧任务仍需收尾') && document.querySelectorAll('tr[data-binding-status=bound]').length===1");
  assert.deepEqual(d.calls.filter(([op]) => op === "revoke"), [["revoke", JSON.stringify({ actionId: d.绑定.actionId })]]);
  assert.doesNotMatch(await 页面文本(), /aaaa1111/);
});

test("D1 失权清屏，旧列表迟到不回填，异常计数不报零，解绑失败不重试", async () => {
  const d = 动态样本();
  await 打开动态页(d);
  await 进入绑定操作("解绑");
  await 等待条件("!!window.__h.找弹窗('确认解绑')");
  let 慢 = false;
  d.respond = () => { 慢 = true; return [200, d.表, 450]; };
  await 点按钮("刷新");
  for (let i = 0; !慢 && i < 100; i++) await 睡(10);
  assert.ok(慢);
  d.respond = () => [403, {}];
  await 点按钮("刷新");
  await 等待条件("document.body.innerText.includes('权限不足')");
  await 睡(500);
  assert.doesNotMatch(await 页面文本(), /发布前检查|运单插件开发|确认解绑|共 0 个绑定/);
  d.绑定.callCount = -1;
  d.respond = () => [200, d.表];
  await 点按钮("重试");
  await 等待条件("document.body.innerText.includes('返回格式异常')");
  assert.doesNotMatch(await 页面文本(), /暂无绑定|共 0 个绑定/);
  d.绑定.callCount = 3;
  d.respond = op => op === "overview" ? [200, d.表] : [409, { ok: false }];
  await 点按钮("重试");
  await 等待条件("!!document.querySelector('tr[data-binding-status=bound]')");
  await 进入绑定操作("解绑");
  await 等待条件("!!window.__h.找弹窗('确认解绑')");
  await 点按钮("确认解绑");
  await 等待条件("document.body.innerText.includes('未能确认解绑结果') && !!document.querySelector('tr[data-binding-status=bound]')");
  assert.equal(d.calls.filter(([op]) => op === "revoke").length, 1);
  assert.deepEqual(异常们, []);
});

test("D1 隐藏收起确认，回来重新核实，失去动态入口时只显示旧版", async () => {
  const d = 动态样本();
  await 打开动态页(d);
  await 进入绑定操作("解绑");
  await 等待条件("!!window.__h.找弹窗('确认解绑')");
  await 求值("Object.defineProperty(document,'visibilityState',{ configurable:true, value:'hidden' });document.dispatchEvent(new Event('visibilitychange'))");
  await 等待条件("!document.querySelector('dialog') && !document.body.innerText.includes('发布前检查')");
  d.绑定.title = "更新标题";
  await 求值("delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'))");
  await 等待条件("document.body.innerText.includes('更新标题')");
  await 进入绑定操作("解绑");
  await 等待条件("!!window.__h.找弹窗('确认解绑')");
  状态.动态 = null;
  await 点按钮("刷新");
  await 等待条件("!document.querySelector('dialog') && document.querySelector('.wb-root').innerText.includes('尚未启用动态绑定')");
  assert.ok(!(await 页面文本()).includes("更新标题"));
  assert.doesNotMatch(await 页面文本(), /更新标题|发布前检查/);
  assert.match(await 求值("document.querySelector('details.wb-legacy summary').innerText"), /旧版文件队列配置（2）/);
  await 打开旧版区();
  await 等待条件("document.body.innerText.includes('运单插件开发')");
  assert.ok(d.calls.every(([op]) => op === "overview"));
});

test("D1 授权到期主动收起确认并复读，不把旧操作转给新绑定", async () => {
  const d = 动态样本();
  await 打开动态页(d);
  await 进入绑定操作("解绑");
  await 等待条件("!!window.__h.找弹窗('确认解绑')");
  d.绑定.expiresAt = Date.now() + 1200;
  d.绑定.callCount = 23;
  await 点按钮("刷新");
  await 等待条件("document.querySelector('.wb-num').innerText === '23'");
  d.表.bound.shift();
  await 等待条件("!document.querySelector('dialog') && document.querySelectorAll('tr[data-binding-status=bound]').length===1", 3500);
  assert.ok(d.calls.every(([op]) => op === "overview"));
});

test("D1 解绑断流只核对列表，解绑失权立即清屏，页面只发起一次操作", async () => {
  for (const status of [0, "cut", 403]) {
    const d = 动态样本();
    d.respond = op => op === "overview" ? [200, d.表] : [status, {}];
    await 打开动态页(d);
    await 求值("window.次数=0;const 原请求=window.fetch;window.fetch=(url,opts)=>{if(url.endsWith('/revoke'))window.次数++;return 原请求(url,opts)};true");
    await 进入绑定操作("解绑");
    await 等待条件("!!window.__h.找弹窗('确认解绑')");
    await 点按钮("确认解绑");
    if (status === 403) {
      await 等待条件("document.body.innerText.includes('权限不足')");
      assert.doesNotMatch(await 页面文本(), /发布前检查|确认解绑|共 0 个绑定/);
    } else {
      await 等待条件("document.body.innerText.includes('未能确认解绑结果') && !!document.querySelector('tr[data-binding-status=bound]')");
    }
    // 响应头前断线时 Chromium 可能重送同一 POST。页面不能二次调用 fetch 或改用新编号。
    assert.equal(await 求值("window.次数"), 1);
    const 请求们 = d.calls.filter(([op]) => op === "revoke");
    assert.ok(请求们.length >= 1);
    if (status) assert.equal(请求们.length, 1);
    assert.ok(请求们.every(([, body]) => body === JSON.stringify({ actionId: d.绑定.actionId })));
    assert.doesNotMatch(await 页面文本(), /已解绑/);
  }
});

test("C1 UI-1 精简主页面：页头、只读空态、底部旧版折叠区与不计入统计", async t => {
  await 打开页();
  await 等待列表();
  const 文本 = await 页面文本();
  assert.ok(文本.includes("v" + 包版本), "应弱化显示版本号");
  assert.match(文本, /当前入口不支持首次设置/);
  assert.doesNotMatch(文本, /只读模式|还没有绑定对话/);
  assert.ok(!文本.includes("设置 / Waybill 运单") && !文本.includes("选择 DSH 对话，授权外部智能体调用"), "不得保留重复面包屑和功能介绍");
  assert.equal(await 求值("[...document.querySelectorAll('.wb-root button')].some(function(b){return b.textContent.includes('新增绑定');})"), false, "只读模式隐藏新增绑定按钮");
  assert.equal(await 求值("document.querySelectorAll('.wb-tabs,.wb-count').length"), 0, "无绑定时隐藏计数和筛选");
  assert.equal(await 求值("!!document.querySelector('details.wb-legacy')"), true, "旧版配置应单独放在折叠区");
  assert.equal(await 求值("document.querySelector('details.wb-legacy').open"), false, "旧版配置默认收起");
  assert.match(await 求值("document.querySelector('details.wb-legacy summary').textContent"), /旧版文件队列配置（2）/);
  assert.ok(!文本.includes("旧版文件队列实例"), "不得保留常驻旧版警告横幅");
  assert.ok(!文本.includes("调用次数只统计本次动态绑定"), "页尾大段解释应移除");
  await 打开旧版区();
  const 表头 = await 求值JSON("JSON.stringify(Array.from(document.querySelectorAll('details.wb-legacy table.wb-table thead th')).map(function(x){return x.textContent.trim();}))");
  assert.deepEqual(表头, ["DSH 对话", "绑定状态", "接入方", "调用次数"]);
  const 文本2 = await 求值("document.querySelector('details.wb-legacy table.wb-table').innerText");
  assert.ok(文本2.includes("运单插件开发") && 文本2.includes("文档校对"));
  assert.ok(文本2.includes("未验证（旧版）"));
  assert.ok(!文本2.includes("查看详情"), "标题可点后不再重复显示查看详情按钮");
  for (const 禁 of ["显示名", "备注", "最近运单", "任务明细", "接单状态", "暂停", "运行中", "被动", "统计看板"]) {
    assert.ok(!文本.includes(禁), "精简列表不应出现：" + 禁);
  }
  const 第一行 = await 求值JSON("JSON.stringify((function(){var tr=window.__h.行('waybill-a');return {id:tr.getAttribute('data-waybill-id'), status:tr.getAttribute('data-binding-status'), addressable:tr.getAttribute('data-addressable'), text:tr.innerText};})())");
  assert.equal(第一行.id, "waybill-a");
  assert.equal(第一行.status, "legacy-queue");
  assert.equal(第一行.addressable, "true");
  assert.ok(第一行.text.includes("运单插件开发"));
  assert.ok(第一行.text.includes("qt-jia / main") || 第一行.text.includes("wt-jia / main"));
  assert.equal(await 求值("document.querySelectorAll('input, textarea').length"), 0);
  assert.equal(状态.列表调用, 0, "客户端/接口不得使用 listSessions 全量扫描");
  assert.equal(异常们.length, 0);
});

test("C2 标题：刷新更新、重名追加短标识、无标题回退、仅按绑定会话查询", async () => {
  await 打开页();
  await 等待列表();
  assert.deepEqual(状态.标题查询[0].slice().sort(), [甲配置.sessionId, 乙配置.sessionId].sort());
  assert.equal(状态.列表调用, 0);
  // 标题变化 + 重名 + 无标题
  状态.标题[甲配置.sessionId] = "同名对话";
  状态.标题[乙配置.sessionId] = "同名对话";
  await 点按钮("刷新");
  await 打开旧版区();
  await 等待条件("document.querySelector('table.wb-table').innerText.includes('同名对话')", 5000);
  const 重名文本 = await 求值("document.querySelector('table.wb-table').innerText");
  const 短甲 = 甲配置.sessionId.startsWith("session-") ? 甲配置.sessionId.slice(8, 16) : 甲配置.sessionId.slice(0, 8);
  const 短乙 = 乙配置.sessionId.startsWith("session-") ? 乙配置.sessionId.slice(8, 16) : 乙配置.sessionId.slice(0, 8);
  assert.ok(重名文本.includes(短甲), "重名时应显示会话短标识");
  assert.ok(重名文本.includes(短乙), "重名时应显示会话短标识");
  delete 状态.标题[甲配置.sessionId];
  状态.标题[乙配置.sessionId] = "唯一标题";
  await 点按钮("刷新");
  await 打开旧版区();
  await 等待条件("document.querySelector('table.wb-table').innerText.includes('唯一标题')", 5000);
  const 文本 = await 求值("document.querySelector('table.wb-table').innerText");
  assert.ok(文本.includes(短甲), "无标题时用会话短标识作为标题");
  assert.equal(异常们.length, 0);
});

const 公开握手文案 = "请只检查 Waybill，使用已核准的本机 Python 和 PowerShell。仅当 DSH_WAYBILL_CLIENT 已指向可信的配套脚本绝对路径时，才执行以下检查。\n先运行 python -I -B \"$env:DSH_WAYBILL_CLIENT\" help --json\n仅当帮助成功且 handshakeAvailable 为 true 时，再运行一次 python -I -B \"$env:DSH_WAYBILL_CLIENT\" handshake --json\n入口缺失、版本不支持或检查失败就停止。不要搜索安装、读取项目或对话、使用授权、申请绑定、派单、安装软件或修改配置。\n简短说明客户端是否可用、插件是否可达、协议是否兼容及下一步。未知项请标明未知，不要输出路径、端口或凭据。";

test("接入01 公开离线检查不夹带身份或发码，握手仍独立", async () => {
  await 打开页();
  await 等待列表();
  await 打开使用说明();
  const 说明 = "window.__h.找弹窗('使用说明')";
  await 点按钮("复制接入检查指令", 说明);
  await 等待条件(说明 + ".innerText.includes('已复制接入检查指令')", 3000);
  const 文案 = await 读剪贴板();
  assert.equal(文案, await 求值(说明 + ".querySelector('textarea[aria-label=接入检查指令]').value"));
  assert.match(文案, /help --json[\s\S]+checkAvailable[\s\S]+check --json/);
  for (const 禁词 of ["binding-open", "binding-call", "handshake --json", 甲配置.queueDir, 甲配置.sessionId, 根目录]) {
    assert.ok(!文案.includes(禁词));
  }
  const 路径 = join(仓库根, "docs", "运单使用说明.md");
  if (existsSync(路径)) {
    const 文档 = readFileSync(路径, "utf8").replace(/\r\n/g, "\n");
    assert.equal(文案, [...文档.matchAll(/\x60{3}text\n([\s\S]*?)\n\x60{3}/g)][1][1]);
  }
  await 点按钮("复制握手指令", 说明);
  await 等待条件(说明 + ".innerText.includes('已复制握手指令')", 3000);
  assert.equal(await 读剪贴板(), 公开握手文案);
  assert.equal(await 求值(说明 + ".innerText.includes('已复制接入检查指令')"), false);
});

test("C3 使用说明：教程文案、握手指令与文档一致、复制不发起握手、返回列表保留状态", async () => {
  await 打开页();
  await 等待列表();
  assert.equal(await 求值("document.querySelector('.wb-tabs')"), null);
  await 等待条件("document.querySelector('.wb-empty') && document.querySelector('.wb-empty').innerText.includes('尚未启用动态绑定')", 3000);
  await 点按钮("使用说明", "document.querySelector('.wb-root')");
  await 等待条件("!!window.__h.找弹窗('使用说明')", 3000, "使用说明弹窗");
  const 说明 = await 求值("window.__h.找弹窗('使用说明').innerText");
  for (const 词 of ["握手", "绑定", "派单", "解绑", "换绑", "待确认事项", "始终禁止动态提问", "旧版文件队列", "当前入口只读", "暂不可用", "权限审批"]) {
    assert.ok(说明.includes(词), "教程应包含：" + 词);
  }
  const 文案 = await 求值("window.__h.找弹窗('使用说明').querySelector('textarea').value");
  const 预期 = 公开握手文案;
  assert.equal(文案.replace(/\r\n/g, "\n"), 预期);
  // 若仓库文档存在，校对第一段文本框文案一致（解包环境无 docs 时跳过文档比对）
  const 文档路径 = join(仓库根, "docs", "运单使用说明.md");
  if (existsSync(文档路径)) {
    const 文档 = readFileSync(文档路径, "utf8").replace(/\r\n/g, "\n");
    const m = /\x60{3}text\n([\s\S]*?)\n\x60{3}/.exec(文档);
    assert.ok(m, "使用说明应包含 text 代码块");
    assert.equal(文案.replace(/\r\n/g, "\n"), m[1].replace(/\r\n/g, "\n"), "握手指令必须与使用说明第一段文本框一致");
  }
  assert.ok(!文案.includes(甲配置.queueDir) && !文案.includes(甲配置.sessionId) && !文案.includes(根目录) && !文案.includes("绑定码：") && !文案.includes("密码") && !文案.includes("登录凭据"), "公开握手指令不得夹带目标/队列/凭据/绑定码");
  const 前 = 状态.计数.overview;
  await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__h.找弹窗('使用说明').innerText.includes('已复制握手指令')", 3000, "握手复制反馈");
  assert.equal(await 读剪贴板(), 预期);
  assert.ok(状态.计数.overview <= 前 + 1, "复制只写剪贴板，不发起握手或新接口");
  // Esc 关闭并焦点归还
  await 发("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, sid);
  await 发("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, sid);
  await 等待条件("window.__h.找弹窗('使用说明') === null", 3000, "Esc 关闭说明");
  await 睡(80);
  assert.equal(await 求值("window.__h.活动文本()"), "使用说明");
  assert.ok((await 页面文本()).includes("尚未启用动态绑定"), "返回列表后保留入口诊断");
  assert.equal(异常们.length, 0);
});

test("C4 使用说明可离线：管理数据失败/无权限/零绑定时仍可打开", async () => {
  for (const 场景 of [
    { 总览模式: "server500", 应含: "加载失败" },
    { 总览模式: "nonowner", 应含: "权限不足" },
    { 总览模式: "notfound", 应含: "宿主不可用" },
    { 条目们: [], 应含: "尚未启用动态绑定" },
  ]) {
    await 打开页({ 总览模式: 场景.总览模式, 条目们: 场景.条目们 });
    await 等待条件("document.querySelector('.wb-root').innerText.includes(" + JSON.stringify(场景.应含) + ")", 5000, "页面状态 " + 场景.应含);
    await 点按钮("打开使用说明", "document.querySelector('.wb-root')").catch(async () => { await 点按钮("使用说明", "document.querySelector('.wb-root')"); });
    await 等待条件("!!window.__h.找弹窗('使用说明')", 3000, "离线说明");
    const 说明 = await 求值("window.__h.找弹窗('使用说明').innerText");
    assert.ok(说明.includes("握手"));
    const 文案 = await 求值("window.__h.找弹窗('使用说明').querySelector('textarea').value");
    if (场景.总览模式) {
      assert.match(文案, /waybill_check/);
      assert.doesNotMatch(文案 + 说明, /DSH_WAYBILL_|handshake --json|8 小时|已配对 Codex/);
    } else assert.ok(文案.includes("handshake --json"));
    await 点按钮("返回列表", "window.__h.找弹窗('使用说明')");
    await 等待条件("window.__h.找弹窗('使用说明') === null", 3000);
    assert.ok((await 页面文本()).includes(场景.应含), "关闭教程后保留原页面状态");
  }
  assert.equal(异常们.length, 0);
});

test("C5 旧版详情、配置查看、复制接入信息、旧版说明与只读新增隐藏", async () => {
  await 打开页();
  await 等待列表();
  await 点行标题("waybill-a");
  await 等待条件("!!document.querySelector('dialog .wb-advanced')", 5000, "详情弹窗");
  assert.equal(await 求值("document.querySelector('dialog .wb-advanced').open"), false);
  await 求值("document.querySelector('dialog .wb-advanced summary').click()");
  const 详情文本 = await 求值("window.__h.找弹窗('绑定详情').innerText");
  for (const 词 of ["旧版文件队列", "未验证", "调用次数", "动态提问", "已限制", "配置来源", "旧版静态配置", "查看配置（只读）", "复制队列路径", "复制接入信息", "复制不会派单", "按原流程处理停用", "动态解绑不会停用旧队列"]) {
    assert.ok(详情文本.includes(词), "详情应包含：" + 词);
  }
  assert.ok(详情文本.includes(甲配置.queueDir));
  assert.ok(详情文本.includes(甲配置.worktree));
  assert.ok(详情文本.includes("waybill-a"));
  assert.ok(!详情文本.includes("显示名"));
  // 展开配置查看
  await 求值("document.querySelector('dialog .wb-advanced details summary').click()");
  const 配置文本 = await 求值("window.__h.找弹窗('绑定详情').querySelector('details').innerText");
  assert.ok(配置文本.includes("pollMs") && 配置文本.includes("3000 ms"));
  assert.ok(!配置文本.includes("secretToken") && !配置文本.includes("故障注入"));
  // 复制队列路径
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__h.找弹窗('绑定详情').innerText.includes('已复制队列路径')", 3000, "复制队列反馈");
  assert.equal(await 读剪贴板(), 甲配置.queueDir);
  // 复制接入信息（弹窗）
  await 等待详情按钮("复制接入信息");
  await 点按钮("复制接入信息", "window.__h.找弹窗('绑定详情')");
  await 等待条件("!!window.__h.找弹窗('复制接入信息')", 3000, "复制接入信息弹窗");
  const 预览 = String(await 求值("window.__h.找弹窗('复制接入信息').querySelector('textarea').value")).replace(/\r\n/g, "\n");
  assert.equal(预览, ["绑定 ID：waybill-a", "队列：" + 甲配置.queueDir, "工作树：" + 甲配置.worktree, "分支：main"].join("\n"));
  assert.ok(!预览.includes(甲配置.sessionId));
  await 点按钮("复制", "window.__h.找弹窗('复制接入信息')");
  await 等待条件("window.__h.找弹窗('复制接入信息').innerText.includes('已复制接入信息')", 3000);
  assert.equal(await 读剪贴板(), 预览);
  // Esc 关闭复制弹窗，焦点归还详情中的按钮；再 Esc 关闭详情
  await 发("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, sid);
  await 发("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, sid);
  await 等待条件("window.__h.找弹窗('复制接入信息') === null", 3000);
  await 睡(80);
  assert.equal(await 求值("window.__h.活动文本()"), "复制接入信息");
  await 发("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, sid);
  await 发("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, sid);
  await 等待条件("window.__h.找弹窗('绑定详情') === null", 3000);
  await 睡(80);
  const 归焦文本 = String(await 求值("window.__h.活动文本()"));
  assert.ok(归焦文本.indexOf("运单插件开发") === 0, "关闭详情后焦点应回到标题按钮，实际：" + 归焦文本.slice(0, 40));
  // 旧版说明弹窗
  await 打开旧版区();
  await 点按钮("旧版说明", "document.querySelector('details.wb-legacy')");
  await 等待条件("!!window.__h.找弹窗('旧版文件队列')", 3000);
  const 旧说明 = await 求值("window.__h.找弹窗('旧版文件队列').innerText");
  assert.ok(旧说明.includes("无法核实谁有写入权限") && 旧说明.includes("不会自动迁移"));
  await 点按钮("知道了", "window.__h.找弹窗('旧版文件队列')");
  await 等待条件("window.__h.找弹窗('旧版文件队列') === null", 3000);
  // 只读模式隐藏新增绑定入口并明确提示
  assert.equal(await 求值("[...document.querySelectorAll('.wb-root button')].some(function(b){return b.textContent.includes('新增绑定');})"), false);
  assert.match(await 页面文本(), /当前入口不支持首次设置/);
  assert.equal(异常们.length, 0);
});

test("C6 P0-1 权限失效/绑定消失/同 ID 换目标：立即清除总览、详情、复制弹窗与复制文本", async () => {
  // 场景 1：详情 + 复制弹窗打开时总览返回 403
  await 打开页();
  await 等待列表();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制接入信息");
  await 点按钮("复制接入信息", "window.__h.找弹窗('绑定详情')");
  await 等待条件("!!window.__h.找弹窗('复制接入信息')", 3000);
  状态.总览模式 = "nonowner";
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('权限不足')", 5000, "权限失效状态");
  assert.equal(await 求值("Array.from(document.querySelectorAll('dialog.wb-dialog')).filter(function(d){return d.open}).length"), 0, "权限失效后所有受保护弹窗必须关闭");
  const 文本 = await 页面文本();
  assert.ok(!文本.includes(甲配置.queueDir) && !文本.includes("waybill-a") && !文本.includes("运单插件开发"), "权限失效后不得保留旧数据");
  assert.equal(异常们.length, 0);

  // 场景 2：弹窗打开后服务端移除绑定，刷新成功后旧内容销毁
  await 打开页();
  await 等待列表();
  await 点行标题("waybill-b");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制接入信息");
  await 点按钮("复制接入信息", "window.__h.找弹窗('绑定详情')");
  await 等待条件("!!window.__h.找弹窗('复制接入信息')", 3000);
  状态.条目们 = [条目("waybill-a", 甲配置)];
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("document.querySelectorAll('tr[data-waybill-id]').length === 1", 5000);
  await 等待条件("Array.from(document.querySelectorAll('dialog.wb-dialog')).filter(function(d){return d.open}).length === 0", 3000, "绑定消失后关闭弹窗");
  const 文本2 = await 页面文本();
  assert.ok(!文本2.includes(乙配置.queueDir) && !文本2.includes("文档校对"), "绑定消失后旧详情/复制内容不得保留");
  assert.ok(文本2.includes("已关闭旧详情") || 文本2.includes("配置已变化"), "应提示详情已失效");

  // 场景 3：同 ID 更换目标（queue/worktree 变化）→ 旧详情与复制内容销毁
  await 打开页();
  await 等待列表();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制接入信息");
  await 点按钮("复制接入信息", "window.__h.找弹窗('绑定详情')");
  await 等待条件("!!window.__h.找弹窗('复制接入信息')", 3000);
  const 新配置 = 配置("jia-new");
  状态.条目们 = [条目("waybill-a", 新配置), 条目("waybill-b", 乙配置)];
  状态.标题[新配置.sessionId] = "运单插件开发";
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("document.querySelectorAll('tr[data-waybill-id]').length === 2", 5000);
  await 等待条件("Array.from(document.querySelectorAll('dialog.wb-dialog')).filter(function(d){return d.open}).length === 0", 3000, "同 ID 换目标后关闭弹窗");
  const 文本3 = await 页面文本();
  assert.ok(!文本3.includes(甲配置.queueDir), "旧队列不得残留");
  assert.ok(文本3.includes("配置已变化"), "应提示绑定配置已变化");
  // 再次打开详情看到新队列
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').textContent.includes(" + JSON.stringify(新配置.queueDir) + ")", 5000);
  assert.equal(异常们.length, 0);
});

test("C7 P0-1 慢总览迟到成功不得恢复权限失效数据；连续刷新、切换绑定、详情失权", async () => {
  await 打开页();
  await 等待列表();
  // 场景 4：总览先发出并延迟成功；详情先返回 403 → 清空；迟到总览不得恢复列表
  状态.延迟下一次总览 = 900;
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 睡(80);
  状态.详情模式 = "nonowner";
  await 点行标题("waybill-a");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('权限不足')", 5000, "详情失权");
  assert.equal(await 求值("Array.from(document.querySelectorAll('dialog.wb-dialog')).filter(function(d){return d.open}).length"), 0);
  await 睡(1200);
  const 文本 = await 页面文本();
  assert.ok(文本.includes("权限不足"), "迟到的总览成功响应不得覆盖权限失效状态");
  assert.ok(!文本.includes("运单插件开发") && !文本.includes("waybill-a"), "迟到响应不得恢复绑定列表");
  // 恢复后重试正常
  状态.详情模式 = "normal";
  状态.总览模式 = "normal";
  await 点按钮("重试", "document.querySelector('.wb-root')");
  await 等待列表();
  await 打开旧版区();
  // 连续刷新：慢的旧数据不得覆盖新数据
  状态.延迟下一次总览 = 900;
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 睡(80);
  状态.标题[甲配置.sessionId] = "新数据标题";
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 打开旧版区();
  await 等待条件("document.querySelector('table.wb-table') && document.querySelector('table.wb-table').innerText.includes('新数据标题')", 5000);
  await 睡(1100);
  const 文本2 = await 求值("document.querySelector('table.wb-table').innerText");
  assert.ok(文本2.includes("新数据标题"), "慢的旧总览不得覆盖新状态");
  // 切换绑定：A 详情延迟，关闭后打开 B，A 迟到响应不得覆盖 B
  状态.详情延迟["/api/waybill/v1/bindings/waybill-a"] = 900;
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').innerText.includes('正在加载详情')", 4000);
  await 点按钮("关闭", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__h.找弹窗('绑定详情') === null", 3000);
  await 点行标题("waybill-b");
  await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').textContent.includes(" + JSON.stringify(乙配置.queueDir) + ")", 5000);
  await 睡(1100);
  const 详情现在 = await 求值("window.__h.找弹窗('绑定详情').textContent");
  assert.ok(详情现在.includes(乙配置.queueDir) && 详情现在.includes("文档校对"), "A 的迟到详情不得覆盖 B");
  assert.ok(!详情现在.includes(甲配置.queueDir));
  assert.equal(异常们.length, 0);
});

test("C8 P0-2 浏览器身份寻址：128/129 字符、首尾空格、斜杠、中文、特殊属性名各自独立详情与复制", async () => {
  const ids = ["a".repeat(128), "a".repeat(129), "alpha", " alpha ", "普通ID", "with/slash", "__proto__", "constructor", "toString"];
  const 条目们 = ids.map((id, i) => {
    const cfg = 配置("id-" + i, { expectedBranch: "branch-" + i });
    return 条目(id, cfg);
  });
  const 标题 = {};
  for (let i = 0; i < ids.length; i++) 标题[条目们[i].options.config.sessionId] = "标题" + i;
  await 打开页({ 条目们, 标题 });
  await 等待列表();
  const 得IDs = await 求值JSON("JSON.stringify(Array.from(document.querySelectorAll('tr[data-waybill-id]')).map(function(t){return t.getAttribute('data-waybill-id')}))");
  assert.deepEqual(得IDs.slice().sort(), ids.slice().sort());
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    await 点行标题(id);
    await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').innerText.includes('标题" + i + "')", 5000, "详情 " + i);
    await 求值("document.querySelector('dialog .wb-advanced summary').click()");
    const 详情 = await 求值("window.__h.找弹窗('绑定详情').innerText");
    const cfg = 条目们[i].options.config;
    assert.ok(详情.includes(cfg.queueDir), "详情队列应属于当前条目 " + i);
    assert.ok(详情.includes(cfg.worktree), "详情工作树应属于当前条目 " + i);
    assert.ok(详情.includes("branch-" + i));
    // 复制接入信息预览必须包含该条目原始 ID 与字段
    await 等待详情按钮("复制接入信息");
  await 点按钮("复制接入信息", "window.__h.找弹窗('绑定详情')");
    await 等待条件("!!window.__h.找弹窗('复制接入信息')", 3000);
    const 预览 = String(await 求值("window.__h.找弹窗('复制接入信息').querySelector('textarea').value")).replace(/\r\n/g, "\n");
    assert.ok(预览.includes("绑定 ID：" + id + "\n"), "预览应无损包含原始 ID：" + id.slice(0, 20));
    assert.ok(预览.includes("队列：" + cfg.queueDir));
    assert.ok(预览.includes("工作树：" + cfg.worktree));
    await 点按钮("关闭", "window.__h.找弹窗('复制接入信息')");
    await 等待条件("window.__h.找弹窗('复制接入信息') === null", 3000);
    await 点按钮("关闭", "window.__h.找弹窗('绑定详情')");
    await 等待条件("window.__h.找弹窗('绑定详情') === null", 3000);
  }
  assert.equal(异常们.length, 0);
});

test("C9 P1-3 异常响应不得误报零绑定；详情 ID 不符/缺字段报错；过期数据禁用操作", async () => {
  for (const 模式 of ["malformed-empty", "malformed-bindings", "malformed-row", "badjson"]) {
    await 打开页({ 总览模式: 模式 });
    await 等待条件("document.querySelector('.wb-root').innerText.includes('返回格式异常')", 5000, "格式异常状态 " + 模式);
    const 文本 = await 页面文本();
    assert.ok(!文本.includes("暂无绑定对话"), "异常响应不得渲染为零绑定：" + 模式);
    assert.ok(文本.includes("重试"));
    await 点按钮("打开使用说明", "document.querySelector('.wb-root')");
    await 等待条件("!!window.__h.找弹窗('使用说明')", 3000);
    await 点按钮("返回列表", "window.__h.找弹窗('使用说明')");
    await 等待条件("window.__h.找弹窗('使用说明') === null", 3000);
  }
  // 合法空列表仍为零绑定
  await 打开页({ 条目们: [] });
  await 等待条件("document.querySelector('.wb-root').innerText.includes('尚未启用动态绑定')", 5000);
  // 详情格式异常（id 不符）
  await 打开页({ 详情模式: "malformed-detail-id" });
  await 等待列表();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').innerText.includes('详情加载失败')", 5000, "详情 id 不符");
  assert.ok((await 求值("window.__h.找弹窗('绑定详情').innerText")).includes("数据格式异常"));
  await 点按钮("关闭", "window.__h.找弹窗('绑定详情')");
  // 详情缺必要字段
  await 打开页({ 详情模式: "malformed-detail-missing" });
  await 等待列表();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').innerText.includes('详情加载失败')", 5000, "详情缺字段");
  // 刷新拿到异常响应：保留旧数据但标过期，禁用详情/复制
  await 打开页();
  await 等待列表();
  状态.总览模式 = "malformed-empty";
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('刷新失败') && document.querySelector('.wb-root').innerText.includes('格式异常')", 5000, "过期横幅");
  const 禁用 = await 求值JSON("JSON.stringify({buttons: Array.from(document.querySelectorAll('tr[data-waybill-id] button')).map(function(b){return b.disabled}), staticTitles: document.querySelectorAll('tr[data-waybill-id] .wb-title-box').length})");
  assert.equal(禁用.buttons.length, 0, "数据过期时依赖数据的操作必须禁用");
  assert.ok(禁用.staticTitles >= 2, "数据过期时标题降级为不可点静态块");
  await 点行标题("waybill-a").then(() => { throw new Error("过期数据不应能打开详情"); }).catch(() => {});
  状态.总览模式 = "normal";
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 等待条件("!document.querySelector('.wb-root').innerText.includes('刷新失败')", 5000);
  assert.equal(异常们.length, 0);
});

test("C10 复制失败时手动选择文本遵守相同边界；权限失效清除回退文本", async () => {
  await 打开页();
  await 等待列表();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  // 模拟剪贴板与 execCommand 都失败
  await 求值("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: function(){ return Promise.reject(new Error('denied')); } } }); document.execCommand = function(){ return false; }; true");
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("!!window.__h.找弹窗('复制队列路径')", 3000, "回退复制弹窗");
  await 睡(80);
  const 弹窗文本 = await 求值("window.__h.找弹窗('复制队列路径').innerText");
  assert.ok(弹窗文本.includes("复制失败，请手动复制选中文字"));
  assert.equal(String(await 求值("window.__h.找弹窗('复制队列路径').querySelector('textarea').value")), 甲配置.queueDir);
  const 选中 = await 求值("(function(){var d=window.__h.找弹窗('复制队列路径'); var ta=d.querySelector('textarea'); return document.activeElement===ta && ta.selectionStart===0 && ta.selectionEnd===ta.value.length;})()");
  assert.equal(选中, true, "复制失败后应聚焦并全选手动选择文本");
  // 详情内复制接入信息弹窗同样处理
  await 点按钮("关闭", "window.__h.找弹窗('复制队列路径')");
  await 等待条件("window.__h.找弹窗('复制队列路径') === null", 3000);
  await 等待详情按钮("复制接入信息");
  await 点按钮("复制接入信息", "window.__h.找弹窗('绑定详情')");
  await 等待条件("!!window.__h.找弹窗('复制接入信息')", 3000);
  await 点按钮("复制", "window.__h.找弹窗('复制接入信息')");
  await 等待条件("window.__h.找弹窗('复制接入信息').innerText.includes('复制失败')", 3000);
  const 弹窗2 = await 求值("window.__h.找弹窗('复制接入信息').innerText");
  assert.ok(弹窗2.includes("请在上方文本框内全选后手动复制"));
  // 权限失效 → 手动选择文本同样清除
  状态.总览模式 = "nonowner";
  await 点按钮("刷新", "document.querySelector('.wb-root')").catch(() => {});
  // 详情弹窗是模态，无法点主页面刷新按钮；改用触发轮询/直接通过 visibilitychange 触发刷新
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('权限不足')", 5000, "复制失败回退后权限失效");
  assert.equal(await 求值("Array.from(document.querySelectorAll('dialog.wb-dialog')).filter(function(d){return d.open}).length"), 0);
  assert.equal(await 求值("document.querySelectorAll('textarea').length"), 0, "权限失效后手动选择文本区也必须清除");
  assert.equal(异常们.length, 0);
});

test("C11 错误状态、重试恢复、刷新失败保留上次数据并标过期、指南可用", async () => {
  for (const [模式, 标题] of [["nonowner", "权限不足"], ["notfound", "宿主不可用"], ["network", "宿主不可用"], ["server500", "加载失败"]]) {
    await 打开页({ 总览模式: 模式 });
    await 等待条件("document.querySelector('.wb-root').innerText.includes(" + JSON.stringify(标题) + ")", 6000, "错误状态 " + 模式);
    const 文本 = await 页面文本();
    assert.ok(!文本.includes("暂无绑定对话"), "错误不得渲染为空列表");
    assert.ok(文本.includes("重试"));
    状态.总览模式 = "normal";
    await 点按钮("重试", "document.querySelector('.wb-root')");
    await 等待列表();
  }
  // 刷新失败保留上次数据、标过期并禁止详情
  状态.总览模式 = "server500";
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('刷新失败，显示的是上次成功数据')", 5000);
  const 禁用 = await 求值("Array.from(document.querySelectorAll('tr[data-waybill-id] button')).every(function(b){return b.disabled})");
  assert.equal(禁用, true);
  状态.总览模式 = "normal";
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 等待条件("!document.querySelector('.wb-root').innerText.includes('刷新失败')", 5000);
  assert.equal(异常们.length, 0);
});

test("C12 手动刷新、可见时轮询、隐藏停止、恢复可见立即刷新、慢响应不覆盖新状态", async () => {
  await 打开页();
  await 等待列表();
  // 手动刷新看到服务端变化
  状态.标题[甲配置.sessionId] = "刷新后的标题";
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 打开旧版区();
  await 等待条件("document.querySelector('table.wb-table').innerText.includes('刷新后的标题')", 5000);
  // 隐藏不轮询
  await 求值("Object.defineProperty(document, 'visibilityState', { configurable: true, get: function(){ return 'hidden'; } }); document.dispatchEvent(new Event('visibilitychange')); true");
  const 隐前 = 状态.计数.overview;
  await 睡(5300);
  assert.equal(状态.计数.overview, 隐前, "隐藏期间不应轮询");
  // 恢复可见立即刷新 + 轮询
  await 求值("Object.defineProperty(document, 'visibilityState', { configurable: true, get: function(){ return 'visible'; } }); document.dispatchEvent(new Event('visibilitychange')); true");
  await 睡(300);
  assert.ok(状态.计数.overview >= 隐前 + 1, "恢复可见应立即刷新");
  const 后 = 状态.计数.overview;
  await 睡(5300);
  assert.ok(状态.计数.overview >= 后 + 1, "可见时定时轮询应触发");
  // 慢响应不覆盖新状态
  状态.延迟下一次总览 = 900;
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 睡(80);
  状态.标题[甲配置.sessionId] = "新响应标题";
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 打开旧版区();
  await 等待条件("document.querySelector('table.wb-table').innerText.includes('新响应标题')", 5000);
  状态.标题[甲配置.sessionId] = "慢响应标题";
  await 睡(900);
  const 文本 = await 求值("document.querySelector('table.wb-table') ? document.querySelector('table.wb-table').innerText : ''");
  assert.ok(文本.includes("新响应标题"), "慢的旧响应不得覆盖新状态");
  assert.equal(异常们.length, 0);
});

test("C13 窄屏单列/表格行布局、深浅主题、截图证据", async () => {
  await 打开页();
  await 等待列表();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 点按钮("关闭", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__h.找弹窗('绑定详情') === null", 3000);
  const 浅色 = await 求值JSON("JSON.stringify({ 文本: getComputedStyle(document.querySelector('.wb-root')).color, 卡: getComputedStyle(document.querySelector('.wb-box')).backgroundColor })");
  const 浅色文件 = await 截图("01-light.png");
  await 求值("document.body.setAttribute('data-ds-dark-theme','1'); true");
  await 睡(120);
  const 深色 = await 求值JSON("JSON.stringify({ 文本: getComputedStyle(document.querySelector('.wb-root')).color, 卡: getComputedStyle(document.querySelector('.wb-box')).backgroundColor })");
  const 深色文件 = await 截图("02-dark.png");
  assert.notEqual(浅色.卡, 深色.卡, "深色主题应改变表面颜色");
  await 求值("document.body.removeAttribute('data-ds-dark-theme'); true");
  await 发("Emulation.setDeviceMetricsOverride", { width: 480, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
  await 睡(220);
  const 布局 = await 求值JSON("JSON.stringify((function(){var tr=window.__h.行('waybill-a');var rect=tr.getBoundingClientRect();return { 宽: window.innerWidth, 行宽: rect.width, 横向溢出: document.documentElement.scrollWidth > window.innerWidth + 1 };})())");
  assert.equal(布局.宽, 480);
  assert.equal(布局.横向溢出, false);
  assert.ok(布局.行宽 <= 480);
  const 窄屏文件 = await 截图("03-narrow.png");
  // 窄屏打开使用说明
  await 点按钮("使用说明", "document.querySelector('.wb-root')");
  await 等待条件("!!window.__h.找弹窗('使用说明')", 3000);
  const 说明溢出 = await 求值("document.documentElement.scrollWidth > window.innerWidth + 1");
  assert.equal(说明溢出, false);
  await 点按钮("返回列表", "window.__h.找弹窗('使用说明')");
  await 发("Emulation.clearDeviceMetricsOverride", {}, sid);
  console.log("SCREENSHOTS=" + JSON.stringify({ 浅色文件, 深色文件, 窄屏文件 }));
  assert.equal(异常们.length, 0);
});

test("C14 卸载中止在途请求、停止轮询、重新挂载；切换绑定不串数据；无未捕获异常", async () => {
  await 打开页();
  await 等待列表();
  状态.详情延迟["/api/waybill/v1/bindings/waybill-a"] = 900;
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 睡(120);
  const 总览前 = 状态.计数.overview;
  await 求值("window.__harness.卸载(); true");
  await 等待条件("document.querySelector('.wb-root') === null", 3000, "卸载后 DOM 移除");
  await 睡(300);
  assert.ok(状态.详情中止 >= 1, "卸载应中止在途详情请求");
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 睡(5300);
  assert.equal(状态.计数.overview, 总览前, "卸载后不应继续轮询");
  // 重新挂载
  await 求值("window.__harness.挂载(); true");
  await 等待列表();
  assert.ok(状态.计数.overview >= 总览前 + 1);
  // 模拟 slots 缺失不抛错
  const 不抛 = await 求值("(function(){try{ window.__harness.mod.apply({}); return true; }catch(e){ return false; }})()");
  assert.equal(不抛, true);
  await 求值("window.__harness.卸载(); true");
  await 睡(100);
  assert.equal(异常们.length, 0);
});

test("C15 剪贴板异步写入挂起期间失权：不尝试备用复制、不恢复旧弹窗（模拟剪贴板验证实际调用）", async () => {
  await 打开页();
  await 等待列表();
  await 安装模拟剪贴板();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__clip && window.__clip.writes.length === 1", 3000, "模拟剪贴板收到队列路径写入");
  assert.equal(String(await 求值("window.__clip.writes[0]")), 甲配置.queueDir);
  await 求值("window.__clip.resolves[0](); true");
  await 等待条件("window.__h.找弹窗('绑定详情').innerText.includes('已复制队列路径')", 3000);
  assert.equal(await 求值("window.__clip.execs.length"), 0, "正常写入不应走备用复制");

  await 等待详情按钮("复制接入信息");
  await 点按钮("复制接入信息", "window.__h.找弹窗('绑定详情')");
  await 等待条件("!!window.__h.找弹窗('复制接入信息')", 3000);
  const 预期预览 = ["绑定 ID：waybill-a", "队列：" + 甲配置.queueDir, "工作树：" + 甲配置.worktree, "分支：main"].join("\n");
  await 点按钮("复制", "window.__h.找弹窗('复制接入信息')");
  await 等待条件("window.__clip.writes.length === 2", 3000, "接入信息写入挂起");
  assert.equal(String(await 求值("window.__clip.writes[1]")).replace(/\r\n/g, "\n"), 预期预览);
  状态.总览模式 = "trunc403";
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('权限不足')", 4000, "剪贴板挂起期间 403 头断流失权");
  assert.equal(await 求值("Array.from(document.querySelectorAll('dialog.wb-dialog')).filter(function(d){return d.open}).length"), 0, "失权后关系详情与复制弹窗");
  assert.equal(await 求值("window.__clip.writes.length"), 2, "失权后不得再发起剪贴板写入");
  assert.equal(await 求值("window.__clip.execs.length"), 0, "失权后不得尝试备用复制");
  await 求值("window.__clip.rejects[1](new Error('denied')); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0, "挂起写入在失权后失败时不得回退到 execCommand");
  assert.equal(await 求值("window.__clip.writes.length"), 2, "挂起写入失败后不得再次发起旧内容复制");
  assert.equal(await 求值("document.querySelectorAll('textarea').length"), 0, "失权后不得恢复手动复制文本区或旧弹窗");
  const 失权后文本 = await 页面文本();
  assert.ok(!失权后文本.includes(甲配置.queueDir) && !失权后文本.includes("运单插件开发") && !失权后文本.includes("waybill-a"));
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), [], "不应产生未处理异常");
  assert.equal(异常们.length, 0);

  // 详情内直接复制队列路径：同样是挂起写入 + 失权后失败，不得备用复制或打开旧弹窗
  await 打开页();
  await 等待列表();
  await 安装模拟剪贴板();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__clip.writes.length === 1", 3000);
  assert.equal(String(await 求值("window.__clip.writes[0]")), 甲配置.queueDir);
  状态.总览模式 = "trunc401";
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('权限不足')", 4000, "直接复制挂起期间 401 失权");
  assert.equal(await 求值("window.__clip.execs.length"), 0);
  await 求值("window.__clip.rejects[0](new Error('denied')); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0, "失权后直接复制失败不得备用复制");
  assert.equal(await 求值("window.__clip.writes.length"), 1);
  assert.equal(await 求值("window.__h.找弹窗('复制队列路径') === null"), true, "失权后不得打开旧内容手动复制弹窗");
  assert.equal(await 求值("document.querySelectorAll('textarea').length"), 0);
  assert.ok(!(await 页面文本()).includes(甲配置.queueDir));
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);
});


const 工具握手文案 = "请只用本对话的 waybill_check，空参数调用一次。工具缺失就报告“本对话未加载，未发起握手”。仅 status=ok、protocol=2 且 sourceAvailable=true 时报告“本对话握手成功”，否则说明失败或来源未确认。不要另开进程代测、读对话、改配置、申请绑定或派单。";
test("接入01 首次握手与说明页同文，窄屏可复制，打开选择后不补写剪贴板", async t => {
  const d = 直选样本();
  d.表.invitationMode = "public";
  await 打开页({ 动态: d, 条目们: [] });
  t.after(() => 发("Emulation.clearDeviceMetricsOverride", {}, sid));
  await 发("Emulation.setDeviceMetricsOverride", { width: 360, height: 820, deviceScaleFactor: 1, mobile: false }, sid);
  await 等待条件("document.querySelector('.wb-empty .wb-first button:enabled')");
  await 安装模拟剪贴板();
  await 点按钮("复制握手指令");
  await 等待条件("window.__clip.writes.length===1");
  assert.equal(await 求值("window.__clip.writes[0]"), 工具握手文案);
  await 求值("window.__clip.rejects[0](new Error('denied'));true");
  await 等待条件("document.body.innerText.includes('复制失败，请从')");
  assert.ok(await 求值("document.querySelector('.wb-first').scrollWidth<=document.querySelector('.wb-first').clientWidth+1"));
  await 打开使用说明();
  const guide = "window.__h.找弹窗('使用说明')";
  assert.equal(await 求值(guide + ".querySelector('textarea').value"), 工具握手文案);
  assert.match(await 求值(guide + ".textContent"), /不能代替原对话/);
  await 点按钮("返回列表", guide);
  await 点按钮("复制握手指令");
  await 等待条件("window.__clip.writes.length===2");
  assert.deepEqual(d.请求(), []);
  await 点按钮("＋ 新增绑定");
  await 等待条件("!!window.__h.找弹窗('选择 DSH 对话')");
  await 求值("window.__clip.rejects[1](new Error('late'));true");
  await 睡(100);
  assert.equal(await 求值("window.__clip.execs.length"), 1);
  assert.deepEqual(d.请求(), [["sessions/list", {}]]);
});
test("C24 使用说明同步可选拆单技巧，离线只复制当前工具指令", async () => {
  const 预期握手 = 公开握手文案;
  const 关键词们 = [
    "派单技巧（可选）",
    "让外部智能体分步派单",
    "建议每次只派一个可以独立验收的目标",
    "紧密相关的修改和测试可以同单交付",
    "比如先修复解绑后仍显示旧信息的问题，连同回归测试一起验收，再调整列表布局",
    "需要一起改才能验证的内容也可以合在一单",
    "这只是可选技巧，不增加强制限制",
    "请先拆分任务，这次只派第一项。验收后告诉我结果，等我确认再继续。",
  ];
  const 校验说明文字 = async (新教程 = false) => {
    const 说明 = await 求值("window.__h.找弹窗('使用说明').innerText");
    const 标题 = 新教程 ? "3　回到这里批准" : "3　回到外部智能体派单";
    const 第三节 = 说明.split(标题)[1]?.split("4　解绑和换绑")[0];
    assert.ok(第三节?.includes("派单技巧（可选）"), "拆单技巧应位于第 3 节");
    for (const 词 of 关键词们) assert.ok(说明.includes(词), "教程应包含新增文案：" + 词);
    const 文案 = await 求值("window.__h.找弹窗('使用说明').querySelector('textarea').value");
    assert.equal(文案.replace(/\r\n/g, "\n"), 新教程 ? 工具握手文案 : 预期握手);
  };

  // 正常页面：新增文案 + 原有复制行为与请求边界
  await 打开页();
  await 等待列表();
  await 打开使用说明();
  await 校验说明文字();
  const 前总览 = 状态.计数.overview;
  const 前详情 = 状态.计数.detail;
  const 前标题查询 = 状态.标题查询.length;
  await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__h.找弹窗('使用说明').innerText.includes('已复制握手指令')", 3000, "握手指令复制反馈");
  assert.equal(await 读剪贴板(), 预期握手, "复制内容必须保持原握手指令");
  assert.equal(状态.计数.overview, 前总览, "复制握手指令不得发起总览请求");
  assert.equal(状态.计数.detail, 前详情, "复制握手指令不得发起详情请求");
  assert.equal(状态.标题查询.length, 前标题查询, "复制握手指令不得发起标题或握手请求");
  assert.equal(异常们.length, 0);

  // 无总览时只引导已安装的工具。明确返回旧版只读响应的样本继续核对旧协议。
  for (const 场景 of [
    { 选项: { 总览模式: "server500" }, 等待文本: "加载失败" },
    { 选项: { 总览模式: "nonowner" }, 等待文本: "权限不足" },
    { 选项: { 总览模式: "notfound" }, 等待文本: "宿主不可用" },
    { 选项: { 条目们: [] }, 等待文本: "尚未启用动态绑定" },
  ]) {
    await 打开页(场景.选项);
    await 等待条件("document.querySelector('.wb-root').innerText.includes(" + JSON.stringify(场景.等待文本) + ")", 5000, "离线状态 " + 场景.等待文本);
    await 打开使用说明();
    const 新教程 = !!场景.选项.总览模式;
    await 校验说明文字(新教程);
    const 前总览离线 = 状态.计数.overview;
    const 前详情离线 = 状态.计数.detail;
    await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
    await 等待条件("window.__h.找弹窗('使用说明').innerText.includes('已复制握手指令')", 3000, "离线握手指令复制反馈");
    assert.equal(await 读剪贴板(), 新教程 ? 工具握手文案 : 预期握手);
    assert.equal(状态.计数.overview, 前总览离线, "离线复制不得发起总览请求");
    assert.equal(状态.计数.detail, 前详情离线, "离线复制不得发起详情请求");
    await 点按钮("返回列表", "window.__h.找弹窗('使用说明')");
    await 等待条件("window.__h.找弹窗('使用说明') === null", 3000);
    assert.ok((await 页面文本()).includes(场景.等待文本), "关闭教程后保留原页面状态");
  }
  assert.equal(异常们.length, 0);
});


test("C23 标题按钮边界与焦点框：六种宽度、长标题省略、点击与键盘打开详情", async () => {
  const 原标题 = { 甲: 状态.标题[甲配置.sessionId], 乙: 状态.标题[乙配置.sessionId] };
  status: {
    const 长标题 = {
      [甲配置.sessionId]: "超长中文标题".repeat(18),
      [乙配置.sessionId]: "VeryLongUnbrokenEnglishTitleWord".repeat(8),
    };
    try {
      await 打开页({ 标题: 长标题 });
      await 等待列表();
      await 打开旧版区();
      await 等待条件("document.querySelector('.wb-table').innerText.includes('超长中文标题') && document.querySelector('.wb-table').innerText.includes('VeryLongUnbrokenEnglishTitleWord')", 4000, "长标题渲染");

      // 键盘聚焦到第一个标题按钮，后续多宽度复测同一焦点有效性
      await 求值("document.activeElement && document.activeElement.blur ? document.activeElement.blur() : true; true");
      let 已聚焦 = false;
      for (let 次 = 0; 次 < 30; 次++) {
        await 发("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 }, sid);
        await 发("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 }, sid);
        if (await 求值("!!(document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('wb-title-btn'))")) { 已聚焦 = true; break; }
      }
      assert.equal(已聚焦, true, "Tab 应可聚焦到绑定标题按钮");

      const 宽度们 = [360, 480, 640, 690, 691, 1180];
      for (const 宽 of 宽度们) {
        await 发("Emulation.setDeviceMetricsOverride", { width: 宽, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
        await 等待条件("window.innerWidth === " + 宽, 2000, "视口宽度 " + 宽);
        await 求值("new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(function(){r(true);});});})");
        const 测量 = await 求值JSON("JSON.stringify((function(){var 行A=window.__h.行('waybill-a'),行B=window.__h.行('waybill-b');var root=document.querySelector('.wb-root');var rcs=getComputedStyle(root);var containerWidth=root.clientWidth-(parseFloat(rcs.paddingLeft)||0)-(parseFloat(rcs.paddingRight)||0);function 量(tr){var tds=Array.from(tr.querySelectorAll('td'));var td=tds[0];var btn=td.querySelector('button.wb-title-btn');var text=btn.querySelector('.wb-title-text');var main=btn.querySelector('.wb-title-main');var sub=td.querySelector(':scope > .wb-sub');var br=btn.getBoundingClientRect(),cr=td.getBoundingClientRect(),rr=tr.getBoundingClientRect();var others=tds.slice(1).map(function(x){return x.getBoundingClientRect();});var sr=sub?sub.getBoundingClientRect():null;function 重叠(a){return !!a&&others.some(function(o){return !(a.right<=o.left+0.5||a.left>=o.right-0.5||a.bottom<=o.top+0.5||a.top>=o.bottom-0.5);});}var overlaps=重叠(br),subOverlaps=重叠(sr);var cs=getComputedStyle(btn),mcs=getComputedStyle(main),trRect=text.getBoundingClientRect(),mr=main.getBoundingClientRect();return {btn:{left:br.left,right:br.right,top:br.top,bottom:br.bottom,width:br.width,height:br.height},td:{left:cr.left,right:cr.right,top:cr.top,bottom:cr.bottom,width:cr.width,height:cr.height},row:{left:rr.left,right:rr.right,top:rr.top,bottom:rr.bottom,display:getComputedStyle(tr).display},btnScrollWidth:btn.scrollWidth,btnClientWidth:btn.clientWidth,textScrollWidth:text.scrollWidth,textClientWidth:text.clientWidth,textRect:{left:trRect.left,right:trRect.right,width:trRect.width,height:trRect.height},ellipsis:mcs.whiteSpace==='nowrap'&&mcs.overflow==='hidden'&&mcs.textOverflow==='ellipsis',mainScrollWidth:main.scrollWidth,mainClientWidth:main.clientWidth,mainHeight:mr.height,mainTitle:main.getAttribute('title'),label:btn.getAttribute('aria-label')||'',sub:sub?{left:sr.left,right:sr.right,top:sr.top,bottom:sr.bottom,width:sr.width,height:sr.height,text:sub.textContent}:null,subOverlaps:subOverlaps,boxSizing:cs.boxSizing,paddingLeft:parseFloat(cs.paddingLeft)||0,paddingRight:parseFloat(cs.paddingRight)||0,borderLeftWidth:parseFloat(cs.borderLeftWidth)||0,borderRightWidth:parseFloat(cs.borderRightWidth)||0,outlineStyle:cs.outlineStyle,outlineWidth:parseFloat(cs.outlineWidth)||0,outlineOffset:parseFloat(cs.outlineOffset)||0,focusVisible:btn.matches(':focus-visible'),active:document.activeElement===btn,overlapsOthers:overlaps};}var box=(行A.closest('.wb-box')||document.querySelector('.wb-box')).getBoundingClientRect();var head=行A.closest('.wb-table').querySelector('thead');return {width:window.innerWidth,containerWidth:containerWidth,overflow:document.documentElement.scrollWidth>window.innerWidth+1,box:{left:box.left,right:box.right,top:box.top,bottom:box.bottom},theadDisplay:head?getComputedStyle(head).display:'',a:量(行A),b:量(行B)};})())");
        assert.equal(测量.width, 宽);
        assert.equal(测量.overflow, false, "页面不应出现水平溢出：" + 宽);
        if (测量.containerWidth < 480) {
          assert.equal(测量.theadDisplay, "none", "实际内容盒不足 480 应进入卡片布局：" + 宽);
          assert.equal(测量.a.row.display, "grid", "卡片行应使用两行网格：" + 宽);
        } else {
          assert.notEqual(测量.theadDisplay, "none", "内容盒至少 480 应保留四列表头：" + 宽);
          assert.notEqual(测量.a.row.display, "grid", "四列布局不应进入窄屏卡片：" + 宽);
        }

        for (const [名, 项] of [["waybill-a", 测量.a], ["waybill-b", 测量.b]]) {
          assert.ok(项.btn.left >= 项.td.left - 0.5, 宽 + " " + 名 + " 按钮左边界超出单元格");
          assert.ok(项.btn.right <= 项.td.right + 0.5, 宽 + " " + 名 + " 按钮右边界超出单元格");
          assert.ok(项.btn.top >= 项.td.top - 0.5 && 项.btn.bottom <= 项.td.bottom + 0.5, 宽 + " " + 名 + " 按钮垂直超出单元格");
          assert.ok(项.btn.left >= 测量.box.left && 项.btn.right <= 测量.box.right, 宽 + " " + 名 + " 按钮超出卡片");
          assert.equal(项.boxSizing, "border-box", 宽 + " " + 名 + " 按钮应为 border-box");
          assert.equal(项.paddingLeft, 0, 宽 + " " + 名 + " 标题按钮不应叠加通用左内边距");
          assert.equal(项.paddingRight, 0, 宽 + " " + 名 + " 标题按钮不应叠加通用右内边距");
          assert.equal(项.borderLeftWidth, 0, 宽 + " " + 名 + " 标题按钮不应叠加通用边框");
          assert.equal(项.borderRightWidth, 0, 宽 + " " + 名 + " 标题按钮不应叠加通用边框");
          assert.ok(项.btnScrollWidth <= 项.btnClientWidth + 1, 宽 + " " + 名 + " 标题按钮内部横向溢出");
          assert.ok(项.textScrollWidth <= 项.textClientWidth + 1, 宽 + " " + 名 + " 标题文本横向溢出");
          assert.ok(项.textRect.right <= 项.btn.right + 0.5, 宽 + " " + 名 + " 标题文本超出按钮");
          assert.equal(项.ellipsis, true, 宽 + " " + 名 + " 长标题应单行省略");
          assert.ok(项.mainScrollWidth > 项.mainClientWidth + 1, 宽 + " " + 名 + " 省略标题应保留全文宽度");
          assert.ok(项.mainHeight <= 32, 宽 + " " + 名 + " 省略标题应保持单行：" + 项.mainHeight);
          const 预期短号 = 名 === "waybill-a" ? "jia-0000" : "yi-0000";
          const 预期长标题 = 名 === "waybill-a" ? 长标题[甲配置.sessionId] : 长标题[乙配置.sessionId];
          assert.ok(项.label.includes("查看详情：") && 项.label.includes(预期短号) && 项.label.includes(预期长标题), 宽 + " " + 名 + " 按钮可访问名应含完整标题与短号");
          assert.equal(项.mainTitle, 预期长标题, 宽 + " " + 名 + " 省略标题应保留完整名称");
          assert.ok(项.sub && 项.sub.width > 0 && 项.sub.height > 0 && 项.sub.text.length > 0, 宽 + " " + 名 + " 短号副标题应存在");
          assert.ok(项.sub.right <= 项.td.right + 0.5 && 项.sub.bottom <= 项.td.bottom + 0.5, 宽 + " " + 名 + " 短号副标题应位于标题单元格内");
          assert.equal(项.subOverlaps, false, 宽 + " " + 名 + " 短号副标题不应遮盖其他单元格");
          assert.equal(项.overlapsOthers, false, 宽 + " " + 名 + " 标题内容不应遮挡其他单元格");
        }

        assert.equal(测量.a.focusVisible, true, 宽 + " 片段焦点应匹配 :focus-visible");
        assert.equal(测量.a.active, true, 宽 + " 应保持标题按钮键盘焦点");
        assert.notEqual(测量.a.outlineStyle, "none", 宽 + " 应显示焦点框");
        assert.equal(测量.a.outlineWidth, 3, 宽 + " 焦点框宽度");
        assert.equal(测量.a.outlineOffset, 2, 宽 + " 焦点框偏移");
        const 焦点外扩 = 测量.a.outlineWidth + 测量.a.outlineOffset;
        assert.ok(测量.a.btn.left - 焦点外扩 >= 测量.box.left - 0.5, 宽 + " 焦点框左侧被裁切");
        assert.ok(测量.a.btn.right + 焦点外扩 <= 测量.box.right + 0.5, 宽 + " 焦点框右侧被裁切");
        assert.ok(测量.a.btn.top - 焦点外扩 >= 测量.box.top - 0.5, 宽 + " 焦点框顶部被裁切");
        assert.ok(测量.a.btn.bottom + 焦点外扩 <= 测量.box.bottom + 0.5, 宽 + " 焦点框底部被裁切");
      }

      // 键盘 Enter 打开详情
      await 发("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sid);
      await 发("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sid);
      await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000, "键盘打开详情");
      await 点按钮("关闭", "window.__h.找弹窗('绑定详情')");
      await 等待条件("window.__h.找弹窗('绑定详情') === null", 3000);

      // 鼠标点击打开另一行详情
      await 点行标题("waybill-b");
      await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').textContent.includes('绑定 ID')", 4000, "点击打开详情");
      await 点按钮("关闭", "window.__h.找弹窗('绑定详情')");
      await 等待条件("window.__h.找弹窗('绑定详情') === null", 3000);
      assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
      assert.equal(异常们.length, 0);
    } finally {
      状态.标题[甲配置.sessionId] = 原标题.甲;
      状态.标题[乙配置.sessionId] = 原标题.乙;
      try { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); } catch (e) {}
      求值("Array.from(document.querySelectorAll('dialog.wb-dialog')).forEach(function(d){ if(d.open) d.close(); }); true").catch(function(){});
      await 睡(120);
    }
  }
});


test("面板04 紧凑绑定列表：内容宽度断点、长标题省略、不遮盖与真实悬停整行高亮", async () => {
  const 正常短号 = "abcd1234";
  const 冲突短号 = "#1234567890";
  const 长标题文本 = "超长标题".repeat(20);
  const { d } = 公开绑定样本([
    { sessionId: "session-panel04-normal", title: "常规标题", sessionShort: 正常短号 },
    { sessionId: "session-panel04-long", title: 长标题文本, sessionShort: 冲突短号 },
  ]);
  try {
    await 打开页({ 动态: d, 条目们: [] });
    await 等待条件("document.querySelectorAll('tr[data-binding-status=bound]').length === 2", 4000, "两条公开绑定");
    const 目标们 = [320, 479, 480, 556, 639, 640];
    const 视口们 = 目标们.map(w => w + 24 <= 640 ? w + 24 : w + 32);
    const 测一屏 = () => 求值JSON("JSON.stringify((function () {" +
      "var root=document.querySelector('.wb-root'), rcs=getComputedStyle(root);" +
      "var contentWidth=root.clientWidth-(parseFloat(rcs.paddingLeft)||0)-(parseFloat(rcs.paddingRight)||0);" +
      "var rows=Array.from(document.querySelectorAll('tr[data-binding-status=bound]'));" +
      "var thead=document.querySelector('.wb-table thead');" +
      "var headers=Array.from(document.querySelectorAll('.wb-table thead th')).map(function(th){return {text:th.textContent.trim(),fits:th.scrollWidth<=th.clientWidth+1,display:getComputedStyle(th).display};});" +
      "function rect(el){var r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};}" +
      "function overlap(a,b){return !(a.right<=b.left+0.5||a.left>=b.right-0.5||a.bottom<=b.top+0.5||a.top>=b.bottom-0.5);}" +
      "function lineCount(el){var rg=document.createRange();rg.selectNodeContents(el);return new Set(Array.from(rg.getClientRects(),function(r){return Math.round(r.top);})).size;}" +
      "var data=rows.map(function(tr){" +
        "var tds=Array.from(tr.querySelectorAll('td'));" +
        "var btn=tr.querySelector('.wb-title-btn'), main=tr.querySelector('.wb-title-main');" +
        "var sub=tds[0].querySelector(':scope > .wb-sub'), badge=tds[1].querySelector('.wb-badge');" +
        "var agent=tds[2], numCell=tds[3], num=tr.querySelector('.wb-num'), unit=tr.querySelector('.wb-num-unit');" +
        "var br=rect(btn), mr=rect(main), sr=sub?rect(sub):null, bar=badge?rect(badge):null, ar=rect(agent), nr=rect(numCell), rr=rect(tr), tr1=rect(tds[0]);" +
        "var items=[br,sr,bar,ar,nr].filter(Boolean), conflict=false;" +
        "for(var i=0;i<items.length;i++)for(var j=i+1;j<items.length;j++)if(overlap(items[i],items[j]))conflict=true;" +
        "var cs=getComputedStyle(btn), mcs=getComputedStyle(main), scs=sub?getComputedStyle(sub):null, acs=getComputedStyle(agent);" +
        "return {tdCount:tds.length,height:rr.height,rowDisplay:getComputedStyle(tr).display,btn:br,main:mr,sub:sr,badge:bar,agent:ar,numCell:nr,row:rr,td:tr1,ellipsis:mcs.whiteSpace==='nowrap'&&mcs.overflow==='hidden'&&mcs.textOverflow==='ellipsis',mainScrollWidth:main.scrollWidth,mainClientWidth:main.clientWidth,mainHeight:mr.height,mainTitle:main.getAttribute('title'),mainLines:lineCount(main),subText:sub?sub.textContent:'',subScrollWidth:sub?sub.scrollWidth:0,subClientWidth:sub?sub.clientWidth:0,subWhiteSpace:scs?scs.whiteSpace:'',subOverflow:scs?scs.overflow:'',agentText:agent.textContent,agentLines:lineCount(agent),agentLineHeight:parseFloat(acs.lineHeight)||0,agentHeight:ar.height,numText:num?num.textContent:'',numCellText:numCell.textContent,numUnitDisplay:unit?getComputedStyle(unit).display:'none',contentOverlap:conflict,btnColor:cs.color,mainColor:getComputedStyle(main).color};" +
      "});" +
      "var n=data[0];" +
      "return {contentWidth:contentWidth,theadDisplay:thead?getComputedStyle(thead).display:'',headers:headers,rows:data,normal:{titleX:n.btn.left+n.btn.width/2,titleY:n.btn.top+n.btn.height/2,agentX:n.agent.left+Math.min(10,n.agent.width/2),agentY:n.agent.top+n.agent.height/2,numX:n.numCell.left+n.numCell.width/2,numY:n.numCell.top+n.numCell.height/2}};" +
    "})())");
    const 读悬停 = () => 求值JSON("JSON.stringify((function(){var tr=document.querySelectorAll('tr[data-binding-status=bound]')[0];var b=tr.querySelector('.wb-title-btn');var m=tr.querySelector('.wb-title-main');return {rowBg:getComputedStyle(tr).backgroundColor,btnBg:getComputedStyle(b).backgroundColor,btnColor:getComputedStyle(b).color,mainColor:getComputedStyle(m).color};})())");
    for (let i = 0; i < 目标们.length; i++) {
      const 目标 = 目标们[i], 视口 = 视口们[i];
      await 发("Emulation.setDeviceMetricsOverride", { width: 视口, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
      await 等待条件("window.innerWidth === " + 视口, 2000, "视口 " + 视口);
      await 求值("new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(function(){r(true);});});})");
      const 测 = await 测一屏();
      assert.ok(Math.abs(测.contentWidth - 目标) <= 1, "实际内容宽度应覆盖 " + 目标 + "，得到 " + 测.contentWidth);
      const 两行 = 目标 < 480;
      assert.equal(测.theadDisplay === "none", 两行, 目标 + " 表头显隐");
      assert.equal(测.headers.length, 4);
      if (!两行) assert.ok(测.headers.every(h => h.fits), 目标 + " 四列表头不得截断");
      for (const [行索引, 行] of 测.rows.entries()) {
        assert.equal(行.tdCount, 4, 目标 + " 四个原始单元格");
        assert.equal(行.rowDisplay, 两行 ? "grid" : "table-row", 目标 + " 行布局模式");
        assert.equal(行.ellipsis, true, 目标 + " 标题单行省略样式");
        assert.equal(行.contentOverlap, false, 目标 + " 内容列互不遮盖");
        assert.ok(行.agentLines === 1, 目标 + " Codex · 8位编号应保持单行");
        assert.ok(行.td.width > 0 && 行.btn.left >= 行.td.left - 0.5 && 行.btn.right <= 行.td.right + 0.5, 目标 + " 标题按钮应在首格真实盒子内");
        assert.ok(行.btn.right <= 行.row.right + 0.5 && 行.sub.right >= 行.row.left - 0.5 && 行.sub.right <= 行.row.right + 0.5, 目标 + " 内容不得越过行边界");
        if (两行) {
          assert.ok(行.btn.bottom <= 行.agent.top + 2, 目标 + " 第一行标题与第二行接入方不得重叠");
          assert.ok(行.sub.top >= 行.btn.bottom - 2, 目标 + " 短号应在第二行");
          assert.ok(Math.abs(行.sub.top - 行.agent.top) <= 8, 目标 + " 短号与接入方同处第二行");
          assert.ok(行.sub.right <= 行.agent.left + 1, 目标 + " 短号不得遮盖接入方");
          assert.ok(行.btn.right <= 行.badge.left + 1, 目标 + " 标题不得遮盖状态");
          assert.ok(行.agent.right <= 行.numCell.left + 1, 目标 + " 接入方不得遮盖次数");
          assert.equal(行.numUnitDisplay, "inline", 目标 + " 窄屏次数应显示单位");
          assert.equal(行.numText, "0");
          assert.ok(行.numCellText.includes("次"), 目标 + " 0 次应准确显示");
        }
        if (行索引 === 0) assert.equal(行.mainTitle, "常规标题");
        else {
          assert.equal(行.mainTitle, 长标题文本, 目标 + " 省略标题保留完整名称");
          assert.ok(行.mainScrollWidth > 行.mainClientWidth + 1, 目标 + " 长标题应发生省略");
          assert.equal(行.mainLines, 1, 目标 + " 长标题保持单行");
          assert.equal(行.subText, 冲突短号, 目标 + " 冲突短号应完整保留");
          assert.ok(行.subScrollWidth <= 行.subClientWidth + 1, 目标 + " 冲突短号不得丢尾");
          assert.notEqual(行.subWhiteSpace, "nowrap", 目标 + " 极端短号允许换行");
        }
      }
      const 普通 = 测.rows[0], 长行 = 测.rows[1];
      assert.ok(普通.agentLines === 1 && 长行.agentLines === 1, 目标 + " 常规接入方保持单行");
      if (目标 === 556) assert.ok(普通.height >= 50 && 普通.height <= 60, "556 普通行应保持约 55px：" + 普通.height);
      else if (两行) assert.ok(普通.height <= 66, 目标 + " 普通行不应膨胀：" + 普通.height);
      else assert.ok(普通.height <= 62, 目标 + " 普通行不应膨胀：" + 普通.height);
      assert.ok(长行.height <= 普通.height + 2, 目标 + " 长标题不应撑高普通行");

      await 求值("document.activeElement && document.activeElement.blur && document.activeElement.blur(); true");
      await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 测.normal.titleX, y: 测.normal.titleY }, sid);
      await 睡(30);
      const 悬标题 = await 读悬停();
      await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 测.normal.agentX, y: 测.normal.agentY }, sid);
      await 睡(30);
      const 悬接入方 = await 读悬停();
      await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 测.normal.numX, y: 测.normal.numY }, sid);
      await 睡(30);
      const 悬次数 = await 读悬停();
      await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, sid);
      assert.equal(悬标题.rowBg, 悬接入方.rowBg, 目标 + " 标题与接入方整行高亮一致");
      assert.equal(悬标题.rowBg, 悬次数.rowBg, 目标 + " 标题与次数整行高亮一致");
      assert.notEqual(悬标题.rowBg, "rgba(0, 0, 0, 0)", 目标 + " 整行应有可见高亮");
      assert.equal(悬标题.btnBg, "rgba(0, 0, 0, 0)", 目标 + " 标题按钮悬浮应透明");
      assert.equal(悬接入方.btnBg, "rgba(0, 0, 0, 0)", 目标 + " 离开标题按钮后仍透明");
      assert.equal(悬标题.btnColor, 悬接入方.btnColor, 目标 + " 标题按钮悬浮不应独立变色");
      assert.equal(悬标题.mainColor, 悬接入方.mainColor, 目标 + " 标题文字不应独立变色");
    }
    assert.equal(异常们.length, 0);
  } finally {
    try { await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, sid); } catch (e) {}
    try { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); } catch (e) {}
  }
});

test("C22 教程跨版本切换不复用旧指令的迟到反馈或备用复制", async () => {
  for (const 成功 of [true, false]) {
    await 打开页();
    await 等待列表();
    await 安装模拟剪贴板();
    await 打开使用说明();
    await 点按钮("复制握手指令");
    await 等待条件("window.__clip.writes.length === 1");
    assert.match(await 求值("window.__clip.writes[0]"), /handshake --json/);
    状态.总览模式 = "nonowner";
    await 求值("document.dispatchEvent(new Event('visibilitychange'));true");
    await 等待条件("document.querySelector('.wb-root').innerText.includes('权限不足')");
    await 求值(成功 ? "window.__clip.resolves[0]();true" : "window.__clip.rejects[0](new Error('denied'));true");
    await 睡(120);
    assert.equal(await 求值("window.__clip.execs.length"), 0);
    assert.doesNotMatch(await 求值("window.__h.找弹窗('使用说明').textContent"), /已复制握手指令|请手动复制选中文字/);
    await 点按钮("复制握手指令");
    await 等待条件("window.__clip.writes.length === 2");
    assert.equal(await 求值("window.__clip.writes[1]"), 工具握手文案);
    await 求值("window.__clip.resolves[1]();true");
    await 等待条件("window.__h.找弹窗('使用说明').innerText.includes('已复制握手指令')");
  }
});

test("C22 同一版说明页公开握手指令复制不被后台刷新失败取消", async () => {
  async function 打开公开页() {
    const d = 直选样本();
    d.表.invitationMode = "public";
    await 打开页({ 动态: d, 条目们: [] });
    await 等待条件("document.querySelector('.wb-empty .wb-primary:enabled')");
  }
  // 动态列表失联即清屏，不能沿用旧版静态条目仍保留上次数据的断言。
  const 场景们 = [
    { 模式: "nonowner", 等待说明: "权限不足" },
    { 模式: "server500", 等待说明: "请求失败（HTTP 500）" },
    { 模式: "network", 等待说明: "无法连接宿主管理服务" },
  ];
  for (const 场景 of 场景们) {
    const 刷新条件 = "!document.querySelector('.wb-empty') && document.querySelector('.wb-root').innerText.includes(" +
      JSON.stringify(场景.等待说明) + ")";

    // 当前公开复制写入成功：后台刷新失败不得阻止成功反馈
    await 打开公开页();
    await 安装模拟剪贴板();
    await 打开使用说明();
    await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
    await 等待条件("window.__clip.writes.length === 1", 3000, "握手指令写入挂起");
    const 前计数 = 状态.计数.overview;
    状态.总览模式 = 场景.模式;
    await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
    await 等待条件(刷新条件, 5000, "后台刷新失败已处理：" + 场景.模式);
    assert.ok(状态.计数.overview > 前计数);
    assert.equal(await 求值("!!window.__h.找弹窗('使用说明')"), true, "后台失败不得关闭使用说明");
    await 求值("window.__clip.resolves[0](); true");
    await 等待条件("window.__h.找弹窗('使用说明').innerText.includes('已复制握手指令')", 3000, "后台失败后公开复制仍显示成功");
    await 睡(120);
    assert.equal(await 求值("window.__clip.execs.length"), 0);
    assert.equal(await 求值("window.__clip.writes.length"), 1);
    assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
    assert.equal(异常们.length, 0);

    // 首次公开复制成功，第二次挂起；后台刷新失败后第二次写入失败仍应触发备用复制与失败提示
    await 打开公开页();
    await 安装模拟剪贴板();
    await 打开使用说明();
    await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
    await 等待条件("window.__clip.writes.length === 1", 3000);
    await 求值("window.__clip.resolves[0](); true");
    await 等待条件("window.__h.找弹窗('使用说明').innerText.includes('已复制握手指令')", 3000, "首次公开复制成功");
    await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
    await 等待条件("window.__clip.writes.length === 2", 3000, "第二次公开复制挂起");
    const 前计数2 = 状态.计数.overview;
    状态.总览模式 = 场景.模式;
    await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
    await 等待条件(刷新条件, 5000, "后台刷新失败已处理：" + 场景.模式);
    assert.ok(状态.计数.overview > 前计数2);
    assert.equal(await 求值("!!window.__h.找弹窗('使用说明')"), true);
    await 求值("window.__clip.rejects[1](new Error('second denied')); true");
    await 等待条件("window.__h.找弹窗('使用说明').innerText.includes('请手动复制选中文字')", 3000, "后台失败后当前公开复制失败仍回退手动提示");
    await 睡(120);
    const 说明文本 = await 求值("window.__h.找弹窗('使用说明').innerText");
    assert.ok(!说明文本.includes("已复制握手指令"), "失败回退应替换上次成功提示");
    assert.equal(await 求值("window.__clip.execs.length"), 1, "后台失败不得阻止当前公开复制失败触发一次备用复制");
    assert.equal(await 求值("window.__clip.writes.length"), 2);
    assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
    assert.equal(异常们.length, 0);
  }
});


test("C20 使用说明握手指令复制纳入操作失效：连续/关闭重开/切换详情/卸载", async () => {
  // 1) 连续复制：新复制成功后，旧写入迟到失败不得改回手动提示或触发备用复制
  await 打开页();
  await 安装模拟剪贴板();
  await 打开使用说明();
  const 握手文本 = String(await 求值("window.__h.找弹窗('使用说明').querySelector('textarea').value"));
  await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__clip.writes.length === 1", 3000, "首次握手指令写入挂起");
  assert.equal(String(await 求值("window.__clip.writes[0]")).replace(/\r\n/g, "\n"), 握手文本.replace(/\r\n/g, "\n"));
  await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__clip.writes.length === 2", 3000, "第二次握手指令写入挂起");
  await 求值("window.__clip.resolves[1](); true");
  await 等待条件("window.__h.找弹窗('使用说明').innerText.includes('已复制握手指令')", 3000, "新握手指令复制成功");
  await 求值("window.__clip.rejects[0](new Error('old denied')); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0, "旧握手指令失败不得触发备用复制");
  assert.equal(await 求值("window.__clip.writes.length"), 2);
  const 说明1 = await 求值("window.__h.找弹窗('使用说明').innerText");
  assert.ok(说明1.includes("已复制握手指令") && !说明1.includes("请手动复制选中文字"), "旧失败不得覆盖新成功提示");
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);

  // 2) 连续复制反向顺序：新失败后，旧成功不得把手动提示改成成功
  await 打开页();
  await 安装模拟剪贴板();
  await 打开使用说明();
  await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__clip.writes.length === 1", 3000);
  await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__clip.writes.length === 2", 3000);
  await 求值("window.__clip.rejects[1](new Error('new denied')); true");
  await 等待条件("window.__h.找弹窗('使用说明').innerText.includes('请手动复制选中文字')", 3000, "新握手指令失败回退");
  assert.equal(await 求值("window.__clip.execs.length"), 1, "当前有效握手指令失败应尝试一次备用复制");
  await 求值("window.__clip.resolves[0](); true");
  await 睡(180);
  const 说明2 = await 求值("window.__h.找弹窗('使用说明').innerText");
  assert.ok(说明2.includes("请手动复制选中文字") && !说明2.includes("已复制握手指令"), "旧成功不得覆盖新失败提示");
  assert.equal(await 求值("window.__clip.execs.length"), 1);
  assert.equal(await 求值("window.__clip.writes.length"), 2);
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);

  // 3) 关闭说明后重新打开：旧失败不得触发备用复制或更新提示
  await 打开页();
  await 安装模拟剪贴板();
  await 打开使用说明();
  await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__clip.writes.length === 1", 3000);
  await 点按钮("返回列表", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__h.找弹窗('使用说明') === null", 3000);
  await 打开使用说明();
  await 求值("window.__clip.rejects[0](new Error('old denied')); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0, "关闭重开后旧握手指令失败不得备用复制");
  const 说明3 = await 求值("window.__h.找弹窗('使用说明').innerText");
  assert.ok(!说明3.includes("请手动复制选中文字") && !说明3.includes("已复制握手指令"));
  assert.equal(await 求值("window.__clip.writes.length"), 1);
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);

  // 4) 关闭说明后重新打开：旧成功不得更新提示
  await 打开页();
  await 安装模拟剪贴板();
  await 打开使用说明();
  await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__clip.writes.length === 1", 3000);
  await 点按钮("返回列表", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__h.找弹窗('使用说明') === null", 3000);
  await 打开使用说明();
  await 求值("window.__clip.resolves[0](); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0);
  const 说明4 = await 求值("window.__h.找弹窗('使用说明').innerText");
  assert.ok(!说明4.includes("已复制握手指令") && !说明4.includes("请手动复制选中文字"));
  assert.equal(await 求值("window.__clip.writes.length"), 1);
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);

  // 5) 从说明切换到详情复制：旧握手写入迟到失败不得干扰详情复制结果
  await 打开页();
  await 等待列表();
  await 安装模拟剪贴板();
  await 打开使用说明();
  await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__clip.writes.length === 1", 3000);
  await 点按钮("返回列表", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__h.找弹窗('使用说明') === null", 3000);
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__clip.writes.length === 2", 3000, "详情队列路径写入");
  await 求值("window.__clip.resolves[1](); true");
  await 等待条件("window.__h.找弹窗('绑定详情').innerText.includes('已复制队列路径')", 3000, "详情队列路径复制成功");
  await 求值("window.__clip.rejects[0](new Error('old handshake denied')); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0, "切换详情后旧握手失败不得备用复制");
  assert.equal(await 求值("window.__clip.writes.length"), 2);
  assert.ok((await 求值("window.__h.找弹窗('绑定详情').innerText")).includes("已复制队列路径"));
  assert.equal(await 求值("window.__h.找弹窗('复制队列路径') === null"), true);
  assert.equal(await 求值("window.__h.找弹窗('使用说明') === null"), true);
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);

  // 6) 组件卸载后旧握手指令成功/失败回调均不得触发备用复制或报错
  await 打开页();
  await 安装模拟剪贴板();
  await 打开使用说明();
  await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__clip.writes.length === 1", 3000);
  await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__clip.writes.length === 2", 3000);
  await 求值("window.__harness.卸载(); true");
  await 等待条件("document.querySelector('.wb-root') === null", 3000);
  await 求值("window.__clip.resolves[1](); true");
  await 求值("window.__clip.rejects[0](new Error('old denied')); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0, "卸载后旧握手指令回调不得备用复制");
  assert.equal(await 求值("window.__clip.writes.length"), 2);
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);
});

test("C21 使用说明握手指令复制：无权限、离线、零绑定均可正常使用", async () => {
  const 场景们 = [
    { 选项: { 总览模式: "nonowner" }, 等待文本: "权限不足" },
    { 选项: { 总览模式: "server500" }, 等待文本: "加载失败" },
    { 选项: { 条目们: [] }, 等待文本: "尚未启用动态绑定" },
  ];
  for (const 场景 of 场景们) {
    await 打开页(场景.选项);
    await 等待条件("document.querySelector('.wb-root').innerText.includes(" + JSON.stringify(场景.等待文本) + ")", 5000, "页面状态 " + 场景.等待文本);
    await 安装模拟剪贴板();
    await 打开使用说明();
    const 文案 = String(await 求值("window.__h.找弹窗('使用说明').querySelector('textarea').value"));
    await 点按钮("复制握手指令", "window.__h.找弹窗('使用说明')");
    await 等待条件("window.__clip.writes.length === 1", 3000, "离线教程握手指令写入");
    assert.equal(String(await 求值("window.__clip.writes[0]")).replace(/\r\n/g, "\n"), 文案.replace(/\r\n/g, "\n"));
    await 求值("window.__clip.resolves[0](); true");
    await 等待条件("window.__h.找弹窗('使用说明').innerText.includes('已复制握手指令')", 3000, "握手指令复制反馈");
    assert.equal(await 求值("window.__clip.execs.length"), 0);
    assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
    assert.equal(异常们.length, 0);
  }
});

test("C16 响应头后正文断流：401/403 立即清空，200/503 无未处理异常并恢复自动刷新", async () => {
  // 总览 403 断流：旧列表、详情、复制弹窗必须立即清空
  await 打开页();
  await 等待列表();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制接入信息");
  await 点按钮("复制接入信息", "window.__h.找弹窗('绑定详情')");
  await 等待条件("!!window.__h.找弹窗('复制接入信息')", 3000);
  状态.总览模式 = "trunc403";
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('权限不足')", 4000, "总览 403 头断流立即失权");
  assert.equal(await 求值("Array.from(document.querySelectorAll('dialog.wb-dialog')).filter(function(d){return d.open}).length"), 0);
  const 总览失权文本 = await 页面文本();
  assert.ok(!总览失权文本.includes(甲配置.queueDir) && !总览失权文本.includes("运单插件开发") && !总览失权文本.includes("waybill-a"));
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);

  // 总览 401 断流
  await 打开页();
  await 等待列表();
  状态.总览模式 = "trunc401";
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('权限不足')", 4000, "总览 401 头断流");
  assert.ok(!(await 页面文本()).includes("运单插件开发"));
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);

  // 详情 403 / 401 断流：立即统一失权，不得卡在加载
  for (const 模式 of ["trunc403", "trunc401"]) {
    await 打开页();
    await 等待列表();
    状态.详情模式 = 模式;
    await 点行标题("waybill-a");
    await 等待条件("document.querySelector('.wb-root').innerText.includes('权限不足')", 4000, "详情 " + 模式 + " 失权");
    assert.equal(await 求值("Array.from(document.querySelectorAll('dialog.wb-dialog')).filter(function(d){return d.open}).length"), 0);
    const 文 = await 页面文本();
    assert.ok(!文.includes("正在加载详情") && !文.includes(甲配置.queueDir) && !文.includes("运单插件开发"));
    assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
    状态.总览模式 = "normal";
    状态.详情模式 = "normal";
    await 点按钮("重试", "document.querySelector('.wb-root')");
    await 等待列表();
  }

  // 总览 200 断流：保留旧数据但标过期并禁用操作，恢复可见后自动刷新可恢复
  await 打开页();
  await 等待列表();
  状态.总览模式 = "trunc200";
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('刷新失败') && document.querySelector('.wb-root').innerText.includes('读取宿主响应失败')", 4000, "总览 200 断流");
  assert.equal(await 求值("Array.from(document.querySelectorAll('tr[data-waybill-id] button')).every(function(b){return b.disabled})"), true, "200 断流后必须禁用过期数据操作");
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), [], "200 断流不应产生未处理异常");
  状态.总览模式 = "normal";
  const 断流前计数 = 状态.计数.overview;
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("!document.querySelector('.wb-root').innerText.includes('刷新失败')", 5000, "200 断流后恢复自动刷新");
  assert.ok(状态.计数.overview > 断流前计数);

  // 总览 503 断流：同样禁用过期操作、无未处理异常，随后自动刷新恢复
  状态.总览模式 = "trunc503";
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('刷新失败') && document.querySelector('.wb-root').innerText.includes('宿主管理服务不可用')", 4000, "总览 503 断流");
  assert.equal(await 求值("Array.from(document.querySelectorAll('tr[data-waybill-id] button')).every(function(b){return b.disabled})"), true, "503 断流后必须禁用过期数据操作");
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), [], "503 断流不应产生未处理异常");
  状态.总览模式 = "normal";
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("!document.querySelector('.wb-root').innerText.includes('刷新失败')", 5000, "503 断流后恢复自动刷新");

  // 详情 200 / 503 断流：显示可重试错误，不卡在加载
  for (const [模式, 关键词] of [["trunc200", "读取宿主响应失败"], ["trunc503", "宿主管理服务不可用"]]) {
    await 打开页();
    await 等待列表();
    状态.详情模式 = 模式;
    await 点行标题("waybill-a");
    await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').innerText.includes('详情加载失败')", 4000, "详情 " + 模式);
    const 详情文本 = await 求值("window.__h.找弹窗('绑定详情').innerText");
    assert.ok(详情文本.includes(关键词), "详情 " + 模式 + " 应显示原因，实际：" + 详情文本.slice(0, 160));
    assert.ok(!详情文本.includes("正在加载详情"), "详情 " + 模式 + " 断流不得卡在加载");
    assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
    await 点按钮("关闭", "window.__h.找弹窗('绑定详情')");
    await 等待条件("window.__h.找弹窗('绑定详情') === null", 3000);
    状态.详情模式 = "normal";
    await 点行标题("waybill-a");
    await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').textContent.includes('绑定 ID')", 4000, "详情 " + 模式 + " 后重试恢复");
    状态.详情模式 = "normal";
    状态.总览模式 = "normal";
  }
  assert.equal(异常们.length, 0);
});

test("C17 响应超时：总览/详情超时后进入失败态并可恢复，无未处理异常", async () => {
  await 打开页();
  await 等待列表();
  状态.总览模式 = "stall";
  await 点按钮("刷新", "document.querySelector('.wb-root')");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('刷新失败') && document.querySelector('.wb-root').innerText.includes('请求超时')", 9000, "总览超时");
  assert.equal(await 求值("Array.from(document.querySelectorAll('tr[data-waybill-id] button')).every(function(b){return b.disabled})"), true, "总览超时后必须禁用过期数据操作");
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), [], "总览超时不应产生未处理异常");
  状态.总览模式 = "normal";
  const 超时前计数 = 状态.计数.overview;
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("!document.querySelector('.wb-root').innerText.includes('刷新失败')", 5000, "总览超时后恢复自动刷新");
  assert.ok(状态.计数.overview > 超时前计数);

  await 打开页();
  await 等待列表();
  状态.详情模式 = "stall";
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').innerText.includes('详情加载失败') && window.__h.找弹窗('绑定详情').innerText.includes('请求超时')", 9000, "详情超时");
  assert.ok(!(await 求值("window.__h.找弹窗('绑定详情').innerText")).includes("正在加载详情"), "详情超时不得卡在加载");
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), [], "详情超时不应产生未处理异常");
  状态.详情模式 = "normal";
  await 点按钮("重试", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__h.找弹窗('绑定详情').textContent.includes('绑定 ID')", 4000, "详情超时后重试恢复");
  assert.equal(异常们.length, 0);
});


test("C18 同一详情内连续复制：旧直接写入迟到失败/成功不干扰新复制操作", async () => {
  // 场景 1：挂起直接复制队列路径，随后成功复制接入信息，旧写入迟到失败
  await 打开页();
  await 等待列表();
  await 安装模拟剪贴板();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__clip.writes.length === 1", 3000, "旧队列路径写入挂起");
  assert.equal(String(await 求值("window.__clip.writes[0]")), 甲配置.queueDir);
  await 等待详情按钮("复制接入信息");
  await 点按钮("复制接入信息", "window.__h.找弹窗('绑定详情')");
  await 等待条件("!!window.__h.找弹窗('复制接入信息')", 3000);
  const 预期预览 = ["绑定 ID：waybill-a", "队列：" + 甲配置.queueDir, "工作树：" + 甲配置.worktree, "分支：main"].join("\n");
  await 点按钮("复制", "window.__h.找弹窗('复制接入信息')");
  await 等待条件("window.__clip.writes.length === 2", 3000, "接入信息写入挂起");
  assert.equal(String(await 求值("window.__clip.writes[1]")).replace(/\r\n/g, "\n"), 预期预览);
  await 求值("window.__clip.resolves[1](); true");
  await 等待条件("window.__h.找弹窗('复制接入信息').innerText.includes('已复制接入信息')", 3000, "新接入信息复制成功");
  // 旧写入迟到失败：不得调用备用复制，不得替换新弹窗或提示
  await 求值("window.__clip.rejects[0](new Error('old denied')); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0, "旧写入迟到失败不得调用备用复制");
  assert.equal(await 求值("window.__clip.writes.length"), 2, "旧回调不得发起新剪贴板写入");
  assert.equal(await 求值("window.__h.找弹窗('复制队列路径') === null"), true, "旧操作不得打开队列路径弹窗");
  const 新弹窗 = await 求值("window.__h.找弹窗('复制接入信息').innerText");
  assert.ok(新弹窗.includes("已复制接入信息") && !新弹窗.includes("复制失败"));
  assert.equal(String(await 求值("window.__h.找弹窗('复制接入信息').querySelector('textarea').value")).replace(/\r\n/g, "\n"), 预期预览);
  assert.equal(await 求值("document.querySelectorAll('textarea').length"), 1, "只保留当前复制弹窗文本区");
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);

  // 场景 2：旧写入迟到成功同样不得更新提示/打开弹窗
  await 打开页();
  await 等待列表();
  await 安装模拟剪贴板();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__clip.writes.length === 1", 3000);
  await 等待详情按钮("复制接入信息");
  await 点按钮("复制接入信息", "window.__h.找弹窗('绑定详情')");
  await 等待条件("!!window.__h.找弹窗('复制接入信息')", 3000);
  await 点按钮("复制", "window.__h.找弹窗('复制接入信息')");
  await 等待条件("window.__clip.writes.length === 2", 3000);
  await 求值("window.__clip.resolves[1](); true");
  await 等待条件("window.__h.找弹窗('复制接入信息').innerText.includes('已复制接入信息')", 3000);
  await 求值("window.__clip.resolves[0](); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0);
  assert.equal(await 求值("window.__clip.writes.length"), 2);
  assert.ok(!(await 求值("window.__h.找弹窗('绑定详情').innerText")).includes("已复制队列路径"), "旧写入迟到成功不得更新详情提示");
  assert.ok((await 求值("window.__h.找弹窗('复制接入信息').innerText")).includes("已复制接入信息"), "新弹窗状态不得被旧成功覆盖");
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);

  // 场景 3：同一详情内连续两次直接复制队列路径，旧写入失败不干扰新结果
  await 打开页();
  await 等待列表();
  await 安装模拟剪贴板();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__clip.writes.length === 1", 3000);
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__clip.writes.length === 2", 3000);
  await 求值("window.__clip.resolves[1](); true");
  await 等待条件("window.__h.找弹窗('绑定详情').innerText.includes('已复制队列路径')", 3000);
  await 求值("window.__clip.rejects[0](new Error('old denied')); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0, "旧直接复制失败不得走备用复制");
  assert.equal(await 求值("window.__clip.writes.length"), 2);
  assert.equal(await 求值("window.__h.找弹窗('复制队列路径') === null"), true, "旧直接复制失败不得打开手动复制弹窗");
  assert.ok((await 求值("window.__h.找弹窗('绑定详情').innerText")).includes("已复制队列路径"), "当前新操作提示应保留");
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);
});

test("C19 关闭详情重开与总览断流恢复后重开同一目标：旧复制回调不得生效", async () => {
  // 场景 1：关闭详情后重新打开相同目标，旧写入迟到失败
  await 打开页();
  await 等待列表();
  await 安装模拟剪贴板();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__clip.writes.length === 1", 3000);
  await 点按钮("关闭", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__h.找弹窗('绑定详情') === null", 3000);
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').textContent.includes('绑定 ID')", 4000, "重开同一目标详情");
  await 求值("window.__clip.rejects[0](new Error('old denied')); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0, "重开同目标后旧写入失败不得备用复制");
  assert.equal(await 求值("window.__clip.writes.length"), 1);
  assert.equal(await 求值("window.__h.找弹窗('复制队列路径') === null"), true, "重开同目标后旧写入失败不得打开旧弹窗");
  await 求值("document.querySelector('dialog .wb-advanced summary').click()");
  const 重开详情文本 = await 求值("window.__h.找弹窗('绑定详情').innerText");
  assert.ok(重开详情文本.includes("绑定 ID") && !重开详情文本.includes("复制失败") && !重开详情文本.includes("已复制队列路径"));
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);

  // 场景 2：关闭详情后重新打开相同目标，旧写入迟到成功
  await 打开页();
  await 等待列表();
  await 安装模拟剪贴板();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__clip.writes.length === 1", 3000);
  await 点按钮("关闭", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__h.找弹窗('绑定详情') === null", 3000);
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').textContent.includes('绑定 ID')", 4000);
  await 求值("window.__clip.resolves[0](); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0);
  assert.ok(!(await 求值("window.__h.找弹窗('绑定详情').textContent")).includes("已复制队列路径"), "重开同目标后旧写入成功不得更新提示");
  assert.equal(await 求值("window.__h.找弹窗('复制队列路径') === null"), true);
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);

  // 场景 3：总览 200 断流恢复后重新打开相同目标，旧写入迟到失败
  await 打开页();
  await 等待列表();
  await 安装模拟剪贴板();
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 4000);
  await 等待详情按钮("复制队列路径");
  await 点按钮("复制队列路径", "window.__h.找弹窗('绑定详情')");
  await 等待条件("window.__clip.writes.length === 1", 3000);
  状态.总览模式 = "trunc200";
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("document.querySelector('.wb-root').innerText.includes('刷新失败') && document.querySelector('.wb-root').innerText.includes('读取宿主响应失败')", 5000, "总览 200 断流进入过期状态");
  assert.equal(await 求值("Array.from(document.querySelectorAll('dialog.wb-dialog')).filter(function(d){return d.open}).length"), 0);
  状态.总览模式 = "normal";
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("!document.querySelector('.wb-root').innerText.includes('刷新失败')", 5000, "总览断流恢复");
  await 点行标题("waybill-a");
  await 等待条件("!!window.__h.找弹窗('绑定详情') && window.__h.找弹窗('绑定详情').textContent.includes('绑定 ID')", 4000, "断流恢复后重开详情");
  await 求值("window.__clip.rejects[0](new Error('old denied')); true");
  await 睡(180);
  assert.equal(await 求值("window.__clip.execs.length"), 0, "断流恢复重开后旧写入失败不得备用复制");
  assert.equal(await 求值("window.__clip.writes.length"), 1);
  assert.equal(await 求值("window.__h.找弹窗('复制队列路径') === null"), true, "断流恢复重开后旧写入失败不得打开旧弹窗");
  await 求值("document.querySelector('dialog .wb-advanced summary').click()");
  const 恢复详情文本 = await 求值("window.__h.找弹窗('绑定详情').innerText");
  assert.ok(恢复详情文本.includes("绑定 ID") && !恢复详情文本.includes("复制失败") && !恢复详情文本.includes("已复制队列路径"));
  assert.deepEqual(await 求值JSON("JSON.stringify(window.__unhandled || [])"), []);
  assert.equal(异常们.length, 0);
});

function 审批样本() {
  const d = 动态样本();
  d.reviews = true;
  d.申请 = { title: "问题复现", sessionShort: "pending1", branch: "develop", worktreeShort: "waybill",
    deadline: Date.now() + 120000, hasApplication: true, applicationView: crypto.randomUUID() };
  d.表.pending = [d.申请];
  d.复核 = { clientName: "外部客户端", clientId: crypto.randomUUID(), identityScope: "client",
    accessMode: "personal", worktree: "D:/Demo/waybill", actions: ["dispatch", "status"],
    disableDynamicQuestions: true, expiresAt: Date.now() + 3600000 };
  d.状态 = { choice: null, reviewId: null, 当前行: null, listCalls: 0, reviewCalls: 0, decideCalls: 0, decide请求数: 0, 最近决定: null };
  d.列表修改 = null;
  d.复核修改 = null;
  d.复核处理 = null;
  d.决定处理 = null;
  d.respond = op => {
    if (op === "revoke") {
      const 最近 = d.calls.filter(([o]) => o === "revoke").at(-1);
      let id = null;
      try { if (最近) id = JSON.parse(最近[1]).actionId; } catch (e) {}
      d.表.bound = d.表.bound.filter(x => x.actionId !== id);
      return [200, { ok: true, pendingCleanup: false }];
    }
    return [200, d.表];
  };
  d.invitations = (op, body) => {
    if (op === "list") {
      d.状态.listCalls += 1;
      const choice = crypto.randomUUID();
      d.状态.choice = choice;
      let items = d.表.pending.map(x => x.hasApplication
        ? { ...x, reviewChoiceId: choice }
        : { ...x, actionId: crypto.randomUUID() });
      if (d.列表修改) items = d.列表修改(items, d);
      return [200, { ok: true, items }];
    }
    if (op === "review") {
      d.状态.reviewCalls += 1;
      if (d.复核处理) return d.复核处理(body, d);
      if (!d.状态.choice || body.reviewChoiceId !== d.状态.choice) return [409, {}];
      d.状态.choice = null;
      const 行 = d.表.pending.find(x => x.hasApplication) || d.申请;
      d.状态.当前行 = 行;
      d.状态.reviewId = crypto.randomUUID();
      const 数据 = { ok: true, title: 行.title, sessionShort: 行.sessionShort, worktreeShort: 行.worktreeShort,
        branch: 行.branch, clientName: d.复核.clientName, clientId: d.复核.clientId,
        identityScope: d.复核.identityScope, accessMode: d.复核.accessMode, worktree: d.复核.worktree,
        actions: d.复核.actions.slice(), disableDynamicQuestions: true,
        confirmBy: 行.deadline, expiresAt: d.复核.expiresAt, reviewId: d.状态.reviewId };
      if (d.复核修改) Object.assign(数据, d.复核修改(数据, d) || {});
      return [200, 数据];
    }
    if (op === "decide") {
      d.状态.decide请求数 += 1;
      if (!d.状态.reviewId || body.reviewId !== d.状态.reviewId) return [409, {}];
      d.状态.decideCalls += 1;
      d.状态.最近决定 = body;
      d.状态.reviewId = null;
      if (d.决定处理) return d.决定处理(body, d);
      const approved = body.decision === "approve";
      const 行 = d.状态.当前行 || d.表.pending.find(x => x.hasApplication);
      if (approved) {
        if (行) {
          d.表.pending = d.表.pending.filter(x => x !== 行);
          const 新绑定 = { title: 行.title, worktreeShort: 行.worktreeShort, branch: 行.branch,
            sessionShort: 行.sessionShort, rowId: crypto.randomUUID(), actionId: crypto.randomUUID(),
            worktree: d.复核.worktree, clientId: d.复核.clientId, clientName: d.复核.clientName,
            identityScope: "client", accessMode: d.复核.accessMode, actions: d.复核.actions.slice(),
            disableDynamicQuestions: true, callCount: 0, expiresAt: d.复核.expiresAt };
          d.表.bound.push(新绑定);
          d.新绑定 = 新绑定;
        }
      } else {
        d.拒绝 = true;
        if (行) d.表.pending = d.表.pending.filter(x => x !== 行);
      }
      return [200, { ok: true, approved }];
    }
    return [400, {}];
  };
  return d;
}

async function 打开审批(d) {
  await 点首个待绑定标题();
  await 等待条件("!!window.__h.找弹窗('核对绑定申请')", 4000, "打开申请复核");
  await 等待条件("!!window.__h.找弹窗('核对绑定申请') && window.__h.找弹窗('核对绑定申请').innerText.includes('确认绑定')", 4000, "复核详情加载");
}

function 审批请求(d) {
  return d.calls.filter(([op]) => op.startsWith("invitations/")).map(([op, body]) => [op, JSON.parse(body)]);
}

test("F1 待核查和协调冲突分别提示，禁止新增与批准但保留拒绝", async () => {
  const d = 审批样本();
  d.待核查 = d.协调冲突 = d.仅取消 = true;
  await 打开动态页(d);
  const 文本 = await 页面文本();
  assert.ok(文本.includes("仍有对话待核查") && 文本.includes("协调目录未核对通过"));
  assert.equal(await 求值("[...document.querySelectorAll('button')].find(b => b.textContent.includes('新增绑定')).disabled"), true);
  await 打开审批(d);
  assert.equal(await 求值("[...document.querySelectorAll('dialog button')].find(b => b.textContent === '确认绑定').disabled"), true);
  await 点按钮("拒绝", "window.__h.找弹窗('核对绑定申请')");
  await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已拒绝该申请')");
  assert.equal(审批请求(d).at(-1)[1].decision, "reject");
});

test("D5.2 主动打开申请：轮询不自动打开，展示核对信息，关闭不拒绝，确认绑定后可解绑", async () => {
  const d = 审批样本();
  await 发("Emulation.setDeviceMetricsOverride", { width: 980, height: 820, deviceScaleFactor: 1, mobile: false }, sid);
  try {
    await 打开动态页(d);
    assert.equal(d.状态.listCalls, 0, "普通加载不得读取申请操作列表");
    await 点按钮("刷新");
    await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
    await 睡(120);
    assert.equal(d.状态.listCalls, 0, "普通刷新与可见性恢复不得自动打开申请");
    assert.equal(d.状态.reviewCalls, 0);

    await 打开审批(d);
    assert.equal(d.状态.listCalls, 1);
    assert.equal(d.状态.reviewCalls, 1);
    assert.equal(d.状态.decideCalls, 0);
    const 请求 = 审批请求(d);
    assert.deepEqual(请求.map(([op]) => op), ["invitations/list", "invitations/review"]);
    assert.deepEqual(请求[0][1], {});
    const reviewChoice = 请求[1][1].reviewChoiceId;
    assert.match(reviewChoice, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(reviewChoice, d.申请.applicationView);
    const reviewId = d.状态.reviewId;
    const 文本 = await 求值("document.querySelector('dialog').innerText");
    for (const 词 of [d.复核.clientName, d.复核.clientId, "客户端级", d.申请.title, d.申请.sessionShort,
      d.复核.worktree, d.申请.branch, "派单、查询任务状态", "动态提问", "始终禁止", "普通模式", "同一系统账号",
      "确认期限", "授权期限", "关闭", "拒绝", "确认绑定"]) assert.ok(文本.includes(词), 词);
    const 网页 = await 求值("document.querySelector('dialog').innerHTML");
    assert.ok(!网页.includes(reviewId) && !网页.includes(reviewChoice) && !网页.includes(d.申请.applicationView));

    await 点按钮("关闭", "window.__h.找弹窗('核对绑定申请')");
    await 等待条件("!document.querySelector('dialog')", 3000);
    assert.equal(d.状态.decideCalls, 0, "关闭不得拒绝或批准申请");
    assert.ok(await 求值("!!document.querySelector('tr[data-binding-status=pending]')"));
    assert.ok(await 求值("!document.body.innerText.includes('已拒绝该申请') && !document.body.innerText.includes('已确认绑定')"));

    await 打开审批(d);
    assert.equal(d.状态.listCalls, 2);
    assert.equal(d.状态.reviewCalls, 2);
    const 本次审查 = d.状态.reviewId;
    await 点按钮("确认绑定", "window.__h.找弹窗('核对绑定申请')");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已确认绑定')", 4000);
    assert.equal(d.状态.decideCalls, 1);
    assert.deepEqual(d.状态.最近决定, { reviewId: 本次审查, decision: "approve" });
    await 等待条件("Array.from(document.querySelectorAll('tr[data-binding-status=bound]')).some(function(t){return t.innerText.includes('问题复现');})", 4000, "批准后出现已绑定行");
    assert.ok((await 页面文本()).includes(d.复核.clientId.slice(0, 8).toUpperCase()));
    assert.equal(d.表.pending.length, 0);
    assert.ok(d.新绑定 && d.新绑定.callCount === 0);

    // 页面解绑刚批准的目标
    const 点击解绑 = await 求值("Array.from(document.querySelectorAll('tr[data-binding-status=bound]')).some(t => t.innerText.includes('问题复现') && (t.cells[1].click(),true))", { userGesture: true });
    assert.equal(点击解绑, true);
    await 等待条件("!!window.__h.找弹窗('绑定权限')");
    await 点按钮("解绑", "window.__h.找弹窗('绑定权限')");
    await 等待条件("!!window.__h.找弹窗('确认解绑')", 3000);
    const 解绑文本 = await 求值("document.querySelector('dialog').innerText");
    assert.ok(解绑文本.includes(d.复核.clientId) && 解绑文本.includes("派单、查询任务状态"));
    await 点按钮("确认解绑", "window.__h.找弹窗('确认解绑')");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已解绑')", 4000);
    await 等待条件("!Array.from(document.querySelectorAll('tr[data-binding-status=bound]')).some(t => t.innerText.includes('问题复现'))", 4000);
    const revoke = d.calls.filter(([op]) => op === "revoke").at(-1);
    assert.deepEqual(JSON.parse(revoke[1]), { actionId: d.新绑定.actionId });
    assert.deepEqual(d.表.bound.map(x => x.actionId).includes(d.新绑定.actionId), false);
  } finally { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); }
});

test("D5.2 申请匹配与版本：缺失/重复/换版/错配停止并提示，重开换决定，刷新保留有效复核", async () => {
  // 同目标同期限换申请：旧页仍指向旧 applicationView，不能按标题、短号、期限回退匹配
  {
    const d = 审批样本();
    await 打开动态页(d);
    const 旧 = d.申请;
    d.表.pending = [{ ...旧, applicationView: crypto.randomUUID() }];
    await 点首个待绑定标题();
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('申请已变化、缺失或存在重复，请刷新后重新核对')", 4000);
    assert.equal(d.状态.listCalls, 1);
    assert.equal(d.状态.reviewCalls, 0, "缺失匹配不得按标题/短号/期限回退");
    assert.equal(d.状态.decideCalls, 0);
    const 前总览 = d.calls.filter(([op]) => op === "overview").length;
    await 点按钮("刷新");
    for (let i = 0; i < 100 && d.calls.filter(([op]) => op === "overview").length <= 前总览; i++) await 睡(20);
    await 等待条件("!!document.querySelector('tr[data-binding-status=pending]')", 4000);
    await 睡(60);
    await 打开审批(d);
    assert.equal(d.状态.listCalls, 2);
    assert.equal(d.状态.reviewCalls, 1);
    assert.notEqual(d.表.pending[0].applicationView, 旧.applicationView);
    await 点按钮("关闭", "window.__h.找弹窗('核对绑定申请')");
  }
  // 重复 applicationView
  {
    const d = 审批样本();
    d.列表修改 = items => [...items, { ...items[0], reviewChoiceId: crypto.randomUUID() }];
    await 打开动态页(d);
    await 点首个待绑定标题();
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('请刷新后重新核对')", 4000);
    assert.equal(d.状态.reviewCalls, 0, "重复 applicationView 不得继续打开");
    assert.equal(d.状态.decideCalls, 0);
  }
  // 复核响应错配
  {
    const d = 审批样本();
    d.复核修改 = x => ({ ...x, title: "错配的对话" });
    await 打开动态页(d);
    await 点首个待绑定标题();
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('申请详情与当前列表不一致')", 4000);
    assert.equal(d.状态.reviewCalls, 1);
    assert.equal(d.状态.decideCalls, 0);
  }
  // 普通刷新不破坏有效复核；拒绝不恢复原码
  {
    const d = 审批样本();
    await 打开动态页(d);
    await 打开审批(d);
    const reviewId = d.状态.reviewId;
    const 前总览 = d.calls.filter(([op]) => op === "overview").length;
    await 点按钮("刷新");
    for (let i = 0; i < 80 && d.calls.filter(([op]) => op === "overview").length <= 前总览; i++) await 睡(20);
    assert.ok(d.calls.filter(([op]) => op === "overview").length > 前总览, "刷新应完成");
    assert.equal(d.状态.listCalls, 1, "普通刷新不重新读取操作列表");
    assert.equal(d.状态.reviewCalls, 1);
    assert.equal(d.状态.reviewId, reviewId);
    assert.ok(await 求值("!!window.__h.找弹窗('核对绑定申请') && window.__h.找弹窗('核对绑定申请').innerText.includes('确认绑定')"));
    await 点按钮("拒绝", "window.__h.找弹窗('核对绑定申请')");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已拒绝该申请')", 4000);
    assert.equal(d.状态.decideCalls, 1);
    assert.deepEqual(d.状态.最近决定, { reviewId, decision: "reject" });
    assert.equal(d.拒绝, true);
    await 等待条件("!document.querySelector('tr[data-binding-status=pending]')", 4000);
    assert.ok(!(await 页面文本()).includes("已确认绑定"));
  }
  // 重新打开同一申请使旧 reviewId 失效，提交只带新 reviewId
  {
    const d = 审批样本();
    await 打开动态页(d);
    await 打开审批(d);
    const 旧决定 = d.状态.reviewId;
    await 点按钮("关闭", "window.__h.找弹窗('核对绑定申请')");
    await 等待条件("!document.querySelector('dialog')");
    await 打开审批(d);
    const 新决定 = d.状态.reviewId;
    assert.notEqual(新决定, 旧决定);
    assert.equal(d.状态.reviewCalls, 2);
    await 点按钮("确认绑定", "window.__h.找弹窗('核对绑定申请')");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已确认绑定')", 4000);
    assert.equal(d.状态.decideCalls, 1);
    assert.deepEqual(d.状态.最近决定, { reviewId: 新决定, decision: "approve" });
  }
});

test("D5.2 审批防重、过期、断流与失权：不自动重提且不误批准", async () => {
  // 双击确认只提交一次
  {
    const d = 审批样本();
    const 原 = d.invitations;
    d.invitations = (op, body) => {
      const r = 原(op, body);
      return op === "decide" ? [r[0], r[1], 90] : r;
    };
    await 打开动态页(d);
    await 打开审批(d);
    await 求值("(function(){var b=document.querySelector('dialog .wb-primary');b.click();b.click();return true;})()");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已确认绑定')", 4000);
    assert.equal(d.状态.decide请求数, 1, "双击不得重复提交");
  }
  // 提交结果不明确：断流 / 截断 / 409 不自动重提，刷新核实
  for (const 状态 of [0, "cut", 409]) {
    const d = 审批样本();
    await 打开动态页(d);
    await 打开审批(d);
    const 前总览 = d.calls.filter(([op]) => op === "overview").length;
    d.决定处理 = () => 状态 === 409 ? [409, {}] : [状态, {}];
    await 点按钮(状态 === 409 ? "拒绝" : "确认绑定", "window.__h.找弹窗('核对绑定申请')");
    const 期望 = 状态 === 409 ? "申请已变化、已过期或权限已变化" : 状态 === "cut" ? "未能确认审批结果" : null;
    const 提示条件 = 期望 ? "document.body.innerText.includes(" + JSON.stringify(期望) + ")"
      : "document.body.innerText.includes('未能确认审批结果') || document.body.innerText.includes('申请已变化、已过期或权限已变化')";
    await 等待条件("!document.querySelector('dialog') && (" + 提示条件 + ")", 4000, String(状态));
    for (let i = 0; i < 80 && d.calls.filter(([op]) => op === "overview").length <= 前总览; i++) await 睡(20);
    assert.ok(d.calls.filter(([op]) => op === "overview").length > 前总览, "不明确结果后应刷新核实");
    assert.equal(d.状态.decideCalls, 1);
    await 睡(180);
    assert.equal(d.状态.decideCalls, 1, "断流后不得自动重提");
    assert.ok(await 求值("!!document.querySelector('tr[data-binding-status=pending]')"));
  }
  // 申请确认期限到期主动关闭，不提交决定
  {
    const d = 审批样本();
    d.申请.deadline = Date.now() + 1200;
    await 打开动态页(d);
    await 打开审批(d);
    const 清 = setTimeout(() => { d.表.pending = []; }, 800);
    try {
      await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('申请确认期限已过')", 4500);
      assert.equal(d.状态.decideCalls, 0);
    } finally { clearTimeout(清); }
  }
  // 权限失效：刷新失权清屏；决定失权清屏
  for (const 方式 of ["刷新失权", "决定失权"]) {
    const d = 审批样本();
    await 打开动态页(d);
    await 打开审批(d);
    if (方式 === "刷新失权") {
      d.respond = () => [403, {}];
      await 点按钮("刷新");
    } else {
      d.决定处理 = () => [403, {}];
      await 点按钮("确认绑定", "window.__h.找弹窗('核对绑定申请')");
    }
    await 等待条件("document.body.innerText.includes('权限不足') && !document.querySelector('dialog')", 4000, 方式);
    assert.equal(await 求值("document.body.innerText.includes('问题复现')"), false);
    assert.equal(d.状态.decideCalls, 方式 === "决定失权" ? 1 : 0);
  }
  // 审批能力撤回：关闭窗口并提示
  {
    const d = 审批样本();
    await 打开动态页(d);
    await 打开审批(d);
    delete d.reviews;
    await 点按钮("刷新");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('申请审批已关闭或权限已变化')", 4000);
    assert.equal(d.状态.decideCalls, 0);
  }
  // 隐藏页面后丢弃迟到复核响应
  {
    const d = 审批样本();
    const 原 = d.invitations;
    d.invitations = (op, body) => [...原(op, body), 260];
    await 打开动态页(d);
    await 点首个待绑定标题();
    await 等待条件("!!window.__h.找弹窗('核对绑定申请')", 3000);
    await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange')); true");
    await 等待条件("!document.querySelector('dialog')", 3000);
    await 睡(400);
    assert.equal(d.状态.listCalls, 1);
    assert.equal(d.状态.reviewCalls, 0, "隐藏后迟到列表响应不得继续请求复核");
    assert.equal(d.状态.decideCalls, 0);
    assert.equal(await 求值("!document.querySelector('dialog')"), true);
    await 求值("delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange')); true");
  }
});

test("D5.2 返修：提交等待期间刷新不误报，有效答复生效且不明结果不推断", async () => {
  // 1) 批准回执延迟，期间刷新已看到新总览：仍须等待并处理有效答复
  {
    const d = 审批样本();
    const 原 = d.invitations;
    let 已提交 = false;
    d.invitations = (op, body) => {
      const r = 原(op, body);
      if (op === "decide") { 已提交 = true; return [r[0], r[1], 450]; }
      return r;
    };
    await 打开动态页(d);
    await 打开审批(d);
    await 点按钮("确认绑定", "window.__h.找弹窗('核对绑定申请')");
    for (let i = 0; i < 100 && !已提交; i++) await 睡(10);
    assert.equal(已提交, true);
    await 点按钮("刷新");
    await 等待条件("Array.from(document.querySelectorAll('tr[data-binding-status=bound]')).some(function(t){return t.innerText.includes('问题复现');})", 4000, "刷新先见到已绑定行");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已确认绑定')", 4000, "迟到有效回执应显示成功");
    assert.equal(d.状态.decide请求数, 1, "只提交一次");
    const 文本 = await 页面文本();
    assert.ok(!文本.includes("申请已变化或已失效"), "提交等待期间刷新不得误报申请失效");
    assert.equal(d.表.pending.length, 0);
  }
  // 1b) 拒绝回执延迟，期间刷新已不见待绑定：仍须显示拒绝结果且只提交一次
  {
    const d = 审批样本();
    const 原 = d.invitations;
    let 已提交 = false;
    d.invitations = (op, body) => {
      const r = 原(op, body);
      if (op === "decide") { 已提交 = true; return [r[0], r[1], 400]; }
      return r;
    };
    await 打开动态页(d);
    await 打开审批(d);
    await 点按钮("拒绝", "window.__h.找弹窗('核对绑定申请')");
    for (let i = 0; i < 100 && !已提交; i++) await 睡(10);
    assert.equal(已提交, true);
    await 点按钮("刷新");
    await 等待条件("!document.querySelector('tr[data-binding-status=pending]')", 4000, "刷新先见到待绑定消失");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已拒绝该申请')", 4000, "迟到拒绝回执应显示拒绝");
    assert.equal(d.状态.decide请求数, 1);
    assert.equal(d.状态.最近决定.decision, "reject");
    assert.match(d.状态.最近决定.reviewId, /^[0-9a-f-]{36}$/);
    assert.equal(d.拒绝, true);
    assert.ok(!(await 页面文本()).includes("已确认绑定"));
  }
  // 2) 提交已生效但响应为空/丢失：不得凭行消失推断批准，提示待核实并刷新
  {
    const d = 审批样本();
    d.决定处理 = (body, d) => {
      const 行 = d.状态.当前行;
      if (行) {
        d.表.pending = d.表.pending.filter(x => x !== 行);
        const 新绑定 = { title: 行.title, worktreeShort: 行.worktreeShort, branch: 行.branch,
          sessionShort: 行.sessionShort, rowId: crypto.randomUUID(), actionId: crypto.randomUUID(),
          worktree: d.复核.worktree, clientId: d.复核.clientId, clientName: d.复核.clientName,
          identityScope: "client", accessMode: d.复核.accessMode, actions: d.复核.actions.slice(),
          disableDynamicQuestions: true, callCount: 0, expiresAt: d.复核.expiresAt };
        d.表.bound.push(新绑定);
        d.新绑定 = 新绑定;
      }
      return [200, undefined, 300];
    };
    await 打开动态页(d);
    await 打开审批(d);
    await 点按钮("确认绑定", "window.__h.找弹窗('核对绑定申请')");
    for (let i = 0; i < 100 && d.状态.decideCalls < 1; i++) await 睡(10);
    await 点按钮("刷新");
    await 等待条件("Array.from(document.querySelectorAll('tr[data-binding-status=bound]')).some(function(t){return t.innerText.includes('问题复现');})", 4000, "刷新先见到已绑定行");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('未能确认审批结果')", 5000, "结果不明应提示待核实");
    const 文本 = await 页面文本();
    assert.ok(文本.includes("不会自动重提"));
    assert.ok(!文本.includes("已确认绑定") && !文本.includes("已拒绝该申请"));
    assert.ok(!文本.includes("申请已变化或已失效"));
    assert.equal(d.状态.decide请求数, 1);
    await 睡(200);
    assert.equal(d.状态.decide请求数, 1, "不得自动重提");
  }
});

test("D5.2 返修：详情迟到与旧总览撤回申请/能力，关闭重开后迟到响应不干扰新窗口", async () => {
  // 1) 复核详情先到、总览后到且申请已被另一窗口拒绝：旧窗口不得再提交
  {
    const d = 审批样本();
    const 原 = d.invitations;
    let 首次 = true;
    d.invitations = (op, body) => {
      const r = 原(op, body);
      if (op === "review" && 首次) { 首次 = false; return [r[0], r[1], 160]; }
      return r;
    };
    await 打开动态页(d);
    await 点首个待绑定标题();
    for (let i = 0; i < 100 && d.状态.reviewCalls < 1; i++) await 睡(10);
    assert.equal(d.状态.reviewCalls, 1);
    // 详情尚未返回时，另一窗口已拒绝：总览延迟到详情之后才回来
    d.表.pending = [];
    d.respond = op => op === "overview" ? [200, d.表, 350] : [200, d.表];
    await 点按钮("刷新");
    await 等待条件("!!window.__h.找弹窗('核对绑定申请') && window.__h.找弹窗('核对绑定申请').innerText.includes('确认绑定')", 3000, "详情先返回");
    await 等待条件("!document.querySelector('tr[data-binding-status=pending]')", 4000, "总览随后撤回申请");
    const 点击 = await 求值("(function(){var d=window.__h.找弹窗('核对绑定申请');if(!d)return false;var b=Array.from(d.querySelectorAll('button')).find(function(x){return x.textContent.trim()==='确认绑定';});if(!b)return false;b.click();return true;})()", { userGesture: true });
    await 睡(120);
    assert.equal(d.状态.decide请求数, 0, "已撤回申请的旧窗口不得发出决定请求");
    assert.equal(点击, false, "总览撤回申请后旧弹窗应停止操作");
    assert.equal(await 求值("!!window.__h.找弹窗('核对绑定申请')"), false);
    assert.ok((await 页面文本()).includes("申请已变化或已失效"));
  }
  // 2) 总览模拟显示审批能力已撤回：详情先到也不能继续提交
  {
    const d = 审批样本();
    const 原 = d.invitations;
    let 首次 = true;
    d.invitations = (op, body) => {
      const r = 原(op, body);
      if (op === "review" && 首次) { 首次 = false; return [r[0], r[1], 160]; }
      return r;
    };
    await 打开动态页(d);
    await 点首个待绑定标题();
    for (let i = 0; i < 100 && d.状态.reviewCalls < 1; i++) await 睡(10);
    delete d.reviews;
    d.respond = op => op === "overview" ? [200, d.表, 300] : [200, d.表];
    await 点按钮("刷新");
    await 等待条件("!!window.__h.找弹窗('核对绑定申请') && window.__h.找弹窗('核对绑定申请').innerText.includes('确认绑定')", 3000, "详情先返回");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('申请审批已关闭或权限已变化')", 4000, "能力撤回后应停止操作");
    assert.equal(d.状态.decide请求数, 0);
  }
  // 3) 关闭旧窗口后重开，旧复核响应迟到不得替换新窗口决定
  {
    const d = 审批样本();
    const 原 = d.invitations;
    let 首次审 = null;
    d.invitations = (op, body) => {
      const r = 原(op, body);
      if (op === "review" && !首次审) {
        首次审 = r[1].reviewId;
        return [r[0], r[1], 350];
      }
      return r;
    };
    await 打开动态页(d);
    await 点首个待绑定标题();
    for (let i = 0; i < 100 && d.状态.reviewCalls < 1; i++) await 睡(10);
    await 等待条件("!!window.__h.找弹窗('核对绑定申请')", 2000);
    await 点按钮("关闭", "window.__h.找弹窗('核对绑定申请')");
    await 等待条件("!document.querySelector('dialog')", 2000);
    await 打开审批(d);
    const 新决定 = d.状态.reviewId;
    assert.notEqual(新决定, 首次审);
    await 睡(450);
    assert.ok(await 求值("!!window.__h.找弹窗('核对绑定申请') && window.__h.找弹窗('核对绑定申请').innerText.includes('确认绑定')"), "旧响应不得替换或关闭新窗口");
    await 点按钮("确认绑定", "window.__h.找弹窗('核对绑定申请')");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已确认绑定')", 4000);
    assert.equal(d.状态.decide请求数, 1);
    assert.deepEqual(d.状态.最近决定, { reviewId: 新决定, decision: "approve" });
  }
  // 4) 旧窗口发起的延迟总览不得误关新窗口
  {
    const d = 审批样本();
    await 打开动态页(d);
    await 打开审批(d);
    d.respond = op => op === "overview" ? [200, { ...d.表, pending: [] }, 280] : [200, d.表];
    await 点按钮("刷新");
    await 点按钮("关闭", "window.__h.找弹窗('核对绑定申请')");
    await 等待条件("!document.querySelector('dialog')", 2000);
    await 打开审批(d);
    const 新决定 = d.状态.reviewId;
    await 等待条件("!document.querySelector('tr[data-binding-status=pending]')", 4000);
    await 睡(80);
    assert.ok(await 求值("!!window.__h.找弹窗('核对绑定申请') && window.__h.找弹窗('核对绑定申请').innerText.includes('确认绑定')"), "旧窗口的延迟总览不得清除新窗口");
    await 点按钮("确认绑定", "window.__h.找弹窗('核对绑定申请')");
    await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已确认绑定')", 5000);
    assert.equal(d.状态.decide请求数, 1);
    assert.deepEqual(d.状态.最近决定, { reviewId: 新决定, decision: "approve" });
  }
});

const 侧栏哈希 = (nonce, sessionId) =>
  createHash("sha256").update(JSON.stringify([nonce, sessionId]), "utf8").digest("hex");

function 侧栏响应(d, 项们 = d.摘要项) {
  const nonce = randomBytes(16).toString("hex");
  return [200, { ok: true, nonce, items: 项们.filter(x => x.expiresAt > Date.now()).map(x => ({
    key: 侧栏哈希(nonce, x.sessionId), expiresAt: x.expiresAt,
  })) }];
}

function 侧栏样本(项们 = []) {
  const d = { calls: [], 摘要项: 项们.map(x => ({ ...x })), 摘要调用: 0, 摘要处理: null };
  d.indicators = (body, dd) => {
    dd.摘要调用 += 1;
    if (dd.摘要处理) return dd.摘要处理(dd);
    return 侧栏响应(dd);
  };
  return d;
}

function 安装侧栏摘要(d, 项们 = []) {
  d.摘要项 = 项们.map(x => ({ ...x }));
  d.摘要调用 = 0;
  d.摘要处理 = null;
  d.indicators = (body, dd) => {
    dd.摘要调用 += 1;
    if (dd.摘要处理) return dd.摘要处理(dd);
    return 侧栏响应(dd);
  };
  return d;
}

function 公开绑定样本(项们) {
  const d = 直选样本();
  const 设置 = { bindingUntil: null, timeoutMinutes: null, actions: ["dispatch", "status", "reply"] };
  d.表 = { ok: true, bound: [], pending: [] };
  const 绑定们 = 项们.map(项 => ({
    ...设置, title: 项.title, sessionShort: 项.sessionShort, timeoutMinutes: 17,
    targetAvailable: true, program: "codex", clientId: crypto.randomUUID(), callCount: 0,
    publicView: crypto.randomUUID(), publicAction: crypto.randomUUID(),
  }));
  d.表.bound = 绑定们;
  const 摘要项 = 项们.map(项 => ({ sessionId: 项.sessionId, expiresAt: Date.now() + 600000 }));
  return { d, 绑定们, 摘要项 };
}
async function 打开裸页(d) {
  重置状态({ 动态: d });
  异常们 = [];
  await 发("Page.navigate", { url: 起源 + "/?n=" + (++导航号) + "&bare=1" }, sid);
  await 等待条件("!!window.__harness && !!window.__harness.挂载侧栏 && window.__bootErr === undefined", 8000, "裸页启动");
  assert.equal(await 求值("!!document.querySelector('.wb-root')"), false, "测试前提：未打开设置页");
}

async function 挂载侧栏(行们, options = {}) {
  await 求值("window.__harness.挂载侧栏(" + JSON.stringify(行们) + "," + JSON.stringify(options) + ")", { userGesture: true });
  await 等待条件("!!document.querySelector('.demo-sidebar')", 3000, "侧栏演示行挂载");
}

test("D6.2 未打开设置页时侧栏共享摘要，区分同名/未绑定并输出深浅与窄屏截图", async () => {
  const 现在 = Date.now();
  const a = "session-bound-aaaa-0001", b = "session-中文-😀-0002", c = "session-bound-long-0003", u = "session-unbound-0004";
  const d = 侧栏样本([
    { sessionId: a, expiresAt: 现在 + 600000 },
    { sessionId: b, expiresAt: 现在 + 600000 },
    { sessionId: c, expiresAt: 现在 + 600000 },
  ]);
  const 行们 = [
    { id: a, title: "同名对话", time: "18:02", pinned: true },
    { id: b, title: "同名对话", time: "18:01" },
    { id: c, title: "这是一个很长很长的对话标题用于验证窄屏截断与行高保持一致", time: "17:59" },
    { id: u, title: "未绑定的普通对话", time: "17:58" },
  ];
  await 打开裸页(d);
  await 发("Emulation.setDeviceMetricsOverride", { width: 360, height: 560, deviceScaleFactor: 1, mobile: false }, sid);
  try {
    await 挂载侧栏(行们, { hoverId: a, path: "D:\\Demo\\工作区" });
    await 等待条件("document.querySelectorAll('[data-waybill-sidebar-mark]').length === 3", 4000, "三个已接入标记");
    await 等待条件("document.querySelector('[data-waybill-sidebar-hover]') !== null", 3000, "悬浮说明挂载");
    assert.equal(d.摘要调用, 1, "多行与悬浮槽必须合并为一次摘要请求");
    assert.equal(d.calls.filter(([op]) => op === "indicators").length, 1);
    assert.ok(await 求值("window.__harness.注入.includes('settings.section') && window.__harness.注入.includes('sidebar.session.row.trailing') && window.__harness.注入.includes('sidebar.session.row.hover')"));
    assert.equal(await 求值("window.__harness.槽('sidebar.session.row.trailing').length"), 1);
    assert.equal(await 求值("window.__harness.槽('sidebar.session.row.hover').length"), 1);
    for (const id of [a, b, c]) {
      assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), true, "已绑定行应有标记 " + id);
      assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-demo-other-mark]')"), true);
    }
    assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + u + "\"] [data-waybill-sidebar-mark]') === null"), true, "未绑定对话不得显示标记");
    const 图标 = await 求值JSON("JSON.stringify((function(){var e=document.querySelector('[data-demo-row=\"" + a + "\"] [data-waybill-sidebar-mark]');var c=getComputedStyle(e);var r=e.getBoundingClientRect();return {role:e.getAttribute('role'), 名称:e.getAttribute('aria-label'), 提示:e.getAttribute('title'), 文本:e.innerText.trim(), 颜色:c.color, 宽:r.width, 高:r.height};})())");
    assert.equal(图标.role, "img");
    assert.equal(图标.名称, "已接入");
    assert.ok(图标.提示.includes("已接入外部智能体"));
    assert.ok(图标.文本.includes("已接入"));
    const 颜色 = (图标.颜色.match(/\d+/g) || []).map(Number);
    assert.ok(颜色.length >= 3 && 颜色[2] > 颜色[0] && 颜色[2] > 颜色[1], "图标应为蓝色：" + 图标.颜色);
    assert.ok(图标.宽 <= 16 && 图标.高 <= 20);
    const 悬浮 = await 求值("document.querySelector('[data-waybill-sidebar-hover]').innerText");
    assert.ok(悬浮.includes("已接入外部智能体。该对话可能收到外部任务，请谨慎手动发送指令。"));
    assert.ok(!悬浮.includes("外部客户端") && !悬浮.includes("旧版") && !悬浮.includes("规划中"));
    const 几何 = await 求值JSON("JSON.stringify((function(){var row=document.querySelector('[data-demo-row=\"" + a + "\"]');var time=row.querySelector('.demo-time').getBoundingClientRect();var other=row.querySelector('[data-demo-other-mark]').getBoundingClientRect();var mark=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();var pin=row.querySelector('.demo-pin').getBoundingClientRect();var rr=row.getBoundingClientRect();var longRow=document.querySelector('[data-demo-row=\"" + c + "\"]');var longTitle=longRow.querySelector('.demo-title');return {时间右:time.right,其他左:other.left,其他右:other.right,标记左:mark.left,标记右:mark.right,置顶左:pin.left,行高:rr.height,长行高:longRow.getBoundingClientRect().height,长标题截断:longTitle.scrollWidth>longTitle.clientWidth,无横向溢出:document.documentElement.scrollWidth<=innerWidth+1,左侧:!!row.querySelector('.demo-status-dot'),其他:!!row.querySelector('[data-demo-other-mark]'),置顶:!!row.querySelector('.demo-pin')};})())");
    assert.ok(几何.时间右 <= 几何.其他左 + 0.5, "时间后顺序");
    assert.ok(几何.其他右 <= 几何.标记左 + 0.5, "其他标记保留");
    assert.ok(几何.标记右 <= 几何.置顶左 + 0.5, "置顶标记保留");
    assert.equal(几何.行高, 32);
    assert.equal(几何.长行高, 32);
    assert.equal(几何.长标题截断, true);
    assert.equal(几何.无横向溢出, true);
    assert.ok(几何.左侧 && 几何.其他 && 几何.置顶);

    const 浅色文件 = await 截图("D6-sidebar-light.png");
    await 求值("document.body.setAttribute('data-ds-dark-theme','1'); true");
    await 睡(120);
    const 深色图标 = await 求值("getComputedStyle(document.querySelector('[data-demo-row=\"" + a + "\"] [data-waybill-sidebar-mark]')).color");
    const 深色RGB = (深色图标.match(/\d+/g) || []).map(Number);
    assert.ok(深色RGB.length >= 3 && 深色RGB[2] > 深色RGB[0] && 深色RGB[2] > 深色RGB[1], "深色图标应保持蓝色：" + 深色图标);
    const 深色文件 = await 截图("D6-sidebar-dark.png");
    await 求值("document.body.removeAttribute('data-ds-dark-theme'); true");
    await 发("Emulation.setDeviceMetricsOverride", { width: 320, height: 560, deviceScaleFactor: 1, mobile: false }, sid);
    await 睡(160);
    const 窄屏 = await 求值JSON("JSON.stringify({宽:innerWidth,横向溢出:document.documentElement.scrollWidth>innerWidth+1,行高:document.querySelector('.demo-session-row').getBoundingClientRect().height,标记:document.querySelectorAll('[data-waybill-sidebar-mark]').length})");
    assert.equal(窄屏.宽, 320);
    assert.equal(窄屏.横向溢出, false);
    assert.equal(窄屏.行高, 32);
    assert.equal(窄屏.标记, 3);
    const 窄屏文件 = await 截图("D6-sidebar-narrow.png");
    console.log("SIDEBAR_SCREENSHOTS=" + JSON.stringify({ 浅色文件, 深色文件, 窄屏文件 }));
    assert.equal(异常们.length, 0);
  } finally { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); }
});

test("E1 换绑立即移除旧侧栏标记，未批准不显示，其他同名对话仍保留", async () => {
  const d = 换绑样本();
  const id = "session-side-existing-0001", other = "session-side-existing-0002";
  安装侧栏摘要(d, [id, other].map(sessionId => ({ sessionId, expiresAt: Date.now() + 600000 })));
  const 原响应 = d.respond;
  d.respond = op => {
    const r = 原响应(op);
    if (op === "rebind") d.摘要项 = d.摘要项.filter(x => x.sessionId !== id);
    return r;
  };
  await 打开动态页(d);
  await 挂载侧栏([id, other].map(id => ({ id, title: "发布前检查", time: "18:05" })), { hoverId: id, withApp: true });
  await 等待条件("document.querySelectorAll('[data-waybill-sidebar-mark]').length === 2");
  await 进入绑定操作("换绑");
  await 等待条件("!!window.__h.找弹窗('确认换绑')");
  await 点按钮("撤销并尝试生成新码");
  await 等待条件("!!document.querySelector('.wb-ticket')?.textContent");
  await 等待条件("document.querySelectorAll('[data-waybill-sidebar-mark]').length === 1");
  assert.ok(await 求值("!!document.querySelector('[data-demo-row=\"" + other + "\"] [data-waybill-sidebar-mark]')"));
  assert.equal(d.摘要调用, 2);
});

test("D6.2 审批与解绑触发侧栏摘要刷新，撤权后移除旧标记", async () => {
  const d = 审批样本();
  const 旧 = "session-side-existing-0001", 新 = "session-side-approved-0002";
  安装侧栏摘要(d, [{ sessionId: 旧, expiresAt: Date.now() + 600000 }]);
  const 原邀请 = d.invitations;
  d.invitations = (op, body) => {
    const r = 原邀请(op, body);
    if (op === "decide" && body.decision === "approve") d.摘要项.push({ sessionId: 新, expiresAt: Date.now() + 600000 });
    return r;
  };
  const 原响应 = d.respond;
  d.respond = op => {
    const r = 原响应(op);
    if (op === "revoke") d.摘要项 = d.摘要项.filter(x => x.sessionId !== 旧);
    return r;
  };
  await 打开动态页(d);
  await 点按钮("使用说明", "document.querySelector('.wb-root')");
  await 等待条件("!!window.__h.找弹窗('使用说明')", 3000);
  const 说明 = await 求值("window.__h.找弹窗('使用说明').innerText");
  assert.ok(说明.includes("项目侧栏提醒：") && 说明.includes("蓝色「已接入」图标"));
  assert.ok(说明.includes("已接入外部智能体。该对话可能收到外部任务，请谨慎手动发送指令。"));
  await 点按钮("返回列表", "window.__h.找弹窗('使用说明')");
  await 等待条件("window.__h.找弹窗('使用说明') === null", 3000);
  await 挂载侧栏([
    { id: 旧, title: "原有已绑定对话", time: "18:05" },
    { id: 新, title: "新批准的对话", time: "18:03" },
  ], { hoverId: 新, withApp: true });
  await 等待条件("document.querySelectorAll('[data-waybill-sidebar-mark]').length === 1", 4000);
  assert.equal(d.摘要调用, 1);
  await 打开审批(d);
  await 点按钮("确认绑定", "window.__h.找弹窗('核对绑定申请')");
  await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已确认绑定')", 4000);
  await 等待条件("document.querySelector('[data-demo-row=\"" + 新 + "\"] [data-waybill-sidebar-mark]') !== null", 4000, "审批后出现新标记");
  assert.equal(d.摘要调用, 2, "审批成功后应与面板动作合并刷新一次");
  await 进入绑定操作("解绑");
  await 等待条件("!!window.__h.找弹窗('确认解绑')", 3000);
  await 点按钮("确认解绑", "window.__h.找弹窗('确认解绑')");
  await 等待条件("!document.querySelector('dialog') && document.body.innerText.includes('已解绑')", 4000);
  await 等待条件("document.querySelector('[data-demo-row=\"" + 旧 + "\"] [data-waybill-sidebar-mark]') === null", 4000, "解绑后移除旧标记");
  assert.ok(await 求值("!!document.querySelector('[data-demo-row=\"" + 新 + "\"] [data-waybill-sidebar-mark]')"), "未撤销的标记保留");
  assert.equal(d.摘要调用, 3, "解绑成功后刷新一次摘要");
});

test("面板02.1 公开批准和解绑立即刷新共享摘要，已绑定裸页重载不依赖设置页", async () => {
  const id = "session-public-panel021-0001";
  const d = 直选样本();
  const 设置 = { bindingUntil: null, timeoutMinutes: null, actions: ["dispatch", "status", "reply"] };
  const 共同 = { ...设置, title: "临时测试", sessionShort: "babe1234", timeoutMinutes: 17,
    targetAvailable: true, program: "codex", clientId: crypto.randomUUID() };
  const pending = { ...共同, deadline: Date.now() + 240000, hasApplication: true, threadShort: "55555555",
    comparison: "000123", publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
  const bound = { ...共同, callCount: 0, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
  d.表 = { ok: true, bound: [], pending: [pending] };
  安装侧栏摘要(d, []);
  let 首次摘要 = true;
  d.摘要处理 = dd => {
    if (首次摘要) {
      首次摘要 = false;
      return [405, { error: { code: "method_not_allowed", message: "只支持 POST" } }];
    }
    return 侧栏响应(dd);
  };
  d.sessions = (op, body) => {
    if (op !== "decide") return [409, {}];
    if (body.actionId === pending.publicAction && body.decision === "approve") {
      d.表.pending = [];
      d.表.bound = [bound];
      d.摘要项 = [{ sessionId: id, expiresAt: Date.now() + 600000 }];
      return [200, { ok: true, status: "approved" }];
    }
    if (body.actionId === bound.publicAction && body.decision === "revoke") {
      d.表.bound = [];
      d.摘要项 = [];
      return [200, { ok: true, status: "revoked" }];
    }
    return [409, {}];
  };
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('tr[data-binding-status=pending] button.wb-title-btn')", 4000, "待批准行");
  await 挂载侧栏([{ id, title: "临时测试", time: "18:05" }], { withApp: true, hoverId: id });
  for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
  assert.equal(d.摘要调用, 1, "未批准前先读取共享摘要");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), false);
  const 批准前 = d.摘要调用;
  await 点首个待绑定标题();
  await 点按钮("批准绑定");
  await 等待条件("document.querySelector('dialog[open]')?.innerText.includes('确认批准绑定')", 3000, "批准确认页");
  await 点按钮("确认批准");
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 1500, "公开批准后侧栏立即显示");
  assert.ok(d.摘要调用 > 批准前, "公开批准应主动刷新共享摘要");
  await 等待条件("!!document.querySelector('tr[data-binding-status=bound] button.wb-title-btn')", 4000, "已绑定行");
  await 求值("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn').click()", { userGesture: true });
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 3000, "绑定详情");
  await 点按钮("解除绑定");
  await 等待条件("!!window.__h.找弹窗('确认解除绑定')", 3000, "解绑确认页");
  const 解绑前 = d.摘要调用;
  await 点按钮("确认解绑");
  await 等待条件("!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 1500, "公开解绑后侧栏立即移除");
  for (let i = 0; i < 100 && d.摘要调用 <= 解绑前; i++) await 睡(10);
  assert.ok(d.摘要调用 > 解绑前, "公开解绑应主动刷新共享摘要");

  const id2 = "session-public-panel021-0002", 未绑定 = "session-public-panel021-0003";
  d.摘要项 = [{ sessionId: id2, expiresAt: Date.now() + 600000 }];
  d.摘要调用 = 0;
  d.摘要处理 = null;
  await 打开裸页(d);
  await 挂载侧栏([{ id: id2, title: "已绑定对话", time: "18:05" }, { id: 未绑定, title: "未绑定对话", time: "18:04" }], { hoverId: id2 });
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id2 + "\"] [data-waybill-sidebar-mark]')", 3000, "裸页重载显示已绑定标记");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + 未绑定 + "\"] [data-waybill-sidebar-mark]')"), false);
  assert.equal(d.摘要调用, 1, "重载无需设置页或手动刷新");
  assert.equal(异常们.length, 0);
});

test("面板02.1 摘要首次405后公开批准：无订阅卸载侧栏仍记住能力变化，重挂再修复", async () => {
  const id = "session-public-panel021-nosub";
  const d = 直选样本();
  const 设置 = { bindingUntil: null, timeoutMinutes: null, actions: ["dispatch", "status", "reply"] };
  const 共同 = { ...设置, title: "临时测试", sessionShort: "babe1234", timeoutMinutes: 17,
    targetAvailable: true, program: "codex", clientId: crypto.randomUUID() };
  const pending = { ...共同, deadline: Date.now() + 240000, hasApplication: true, threadShort: "55555555",
    comparison: "000123", publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
  const bound = { ...共同, callCount: 0, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
  d.表 = { ok: true, bound: [], pending: [pending] };
  安装侧栏摘要(d, []);
  d.摘要处理 = () => [405, { error: { code: "method_not_allowed", message: "只支持 POST" } }];
  d.sessions = (op, body) => {
    if (op !== "decide") return [409, {}];
    if (body.actionId !== pending.publicAction || body.decision !== "approve") return [409, {}];
    d.表.pending = [];
    d.表.bound = [bound];
    d.摘要项 = [{ sessionId: id, expiresAt: Date.now() + 600000 }];
    return [200, { ok: true, status: "approved" }];
  };
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('tr[data-binding-status=pending] button.wb-title-btn')", 4000, "待批准行");
  await 挂载侧栏([{ id, title: "临时测试", time: "18:05" }], { withApp: true, hoverId: id });
  for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
  assert.equal(d.摘要调用, 1, "初始摘要按 405 判定不支持");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), false);
  await 求值("window.__harness.卸载侧栏(); true");
  await 等待条件("!document.querySelector('.demo-sidebar')", 2000, "侧栏全部行卸载");
  assert.ok(await 求值("!!document.querySelector('.wb-root')"), "保持设置页");
  d.摘要处理 = null;
  await 点首个待绑定标题();
  await 点按钮("批准绑定");
  await 等待条件("document.querySelector('dialog[open]')?.innerText.includes('确认批准绑定')", 3000, "批准确认页");
  await 点按钮("确认批准");
  await 等待条件("!!document.querySelector('tr[data-binding-status=bound] button.wb-title-btn')", 4000, "已绑定行");
  assert.equal(d.摘要调用, 1, "无订阅时只记住能力变化，不提前请求摘要");
  await 挂载侧栏([{ id, title: "临时测试", time: "18:05" }], { withApp: true, hoverId: id });
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 2500, "重挂侧栏后恢复共享刷新");
  assert.equal(d.摘要调用, 2, "重挂后共享刷新一次");
  assert.equal(异常们.length, 0);
});

test("面板02.1 首摘要405后批准回执丢失：隐藏恢复和设置重开都补读摘要且不重批", async () => {
  for (const 场景 of ["hidden", "unmount"]) {
    const id = "session-panel021-lost-" + 场景;
    const d = 直选样本();
    const 设置 = { bindingUntil: null, timeoutMinutes: 17, actions: ["dispatch", "status", "reply"] };
    const 共同 = { ...设置, title: "临时测试", sessionShort: "babe1234",
      targetAvailable: true, program: "codex", clientId: crypto.randomUUID() };
    const pending = { ...共同, deadline: Date.now() + 240000, hasApplication: true, threadShort: "55555555",
      comparison: "000123", publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
    const bound = { ...共同, callCount: 0, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
    d.表 = { ok: true, bound: [], pending: [pending] };
    安装侧栏摘要(d, []);
    let 首次摘要 = true, 决定次数 = 0;
    d.摘要处理 = dd => {
      if (首次摘要) {
        首次摘要 = false;
        return [405, { error: { code: "method_not_allowed", message: "只支持 POST" } }];
      }
      return 侧栏响应(dd);
    };
    d.sessions = (op, body) => {
      if (op !== "decide") return [409, {}];
      if (body.actionId !== pending.publicAction || body.decision !== "approve") return [409, {}];
      决定次数 += 1;
      d.表.pending = [];
      d.表.bound = [bound];
      d.摘要项 = [{ sessionId: id, expiresAt: Date.now() + 600000 }];
      return [200, { ok: true, status: "approved" }, 1200];
    };
    await 打开页({ 动态: d, 条目们: [] });
    await 等待条件("document.querySelector('tr[data-binding-status=pending] button.wb-title-btn')", 4000, "待批准行");
    await 挂载侧栏([{ id, title: "临时测试", time: "18:05" }], { withApp: true, hoverId: id });
    for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
    assert.equal(d.摘要调用, 1, 场景 + " 首次摘要405");
    await 点首个待绑定标题();
    await 点按钮("批准绑定");
    await 等待条件("document.querySelector('dialog[open]')?.innerText.includes('确认批准绑定')", 3000, "批准确认页");
    await 点按钮("确认批准");
    for (let i = 0; i < 100 && 决定次数 < 1; i++) await 睡(5);
    assert.equal(决定次数, 1, 场景 + " 服务已收到一次批准请求");
    if (场景 === "hidden") {
      await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange')); true");
      await 睡(300);
      assert.equal(决定次数, 1, "隐藏不得重发批准");
      assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), false, "回执未到时不得凭总览显示链条");
      await 求值("delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); true");
    } else {
      await 求值("window.__harness.卸载(); true");
      await 等待条件("document.querySelector('.wb-root') === null", 3000, "设置组件卸载");
      await 睡(150);
      assert.equal(决定次数, 1, "卸载不得重发批准");
      assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), false, "回执未到时不得凭总览显示链条");
      await 求值("window.__harness.挂载(); true");
    }
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 4000, 场景 + " 恢复后显示链条");
    assert.equal(决定次数, 1, 场景 + " 批准只提交一次");
    await 睡(180);
    assert.equal(d.摘要调用, 2, 场景 + " 同一变化只补读一次有效摘要");
    assert.equal(异常们.length, 0);
  }
});

test("面板02.1 已有绑定首摘要404补读，覆盖总览已知先后顺序", async () => {
  {
    const id = "session-panel021-existing404";
    const d = 直选样本();
    const 设置 = { bindingUntil: null, timeoutMinutes: 17, actions: ["dispatch", "status", "reply"] };
    const bound = { ...设置, title: "已绑定对话", sessionShort: "exis0001", callCount: 0,
      targetAvailable: true, program: "codex", clientId: crypto.randomUUID(),
      publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
    d.表 = { ok: true, bound: [bound], pending: [] };
    安装侧栏摘要(d, [{ sessionId: id, expiresAt: Date.now() + 600000 }]);
    let 首次摘要 = true;
    d.摘要处理 = dd => {
      if (首次摘要) {
        首次摘要 = false;
        return [404, { error: { code: "not_found", message: "接口不存在" } }, 120];
      }
      return 侧栏响应(dd);
    };
    await 打开页({ 动态: d, 条目们: [] });
    await 等待条件("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn')", 4000, "总览已知绑定");
    await 挂载侧栏([{ id, title: "已绑定对话", time: "18:05" }], { hoverId: id });
    for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
    assert.equal(d.摘要调用, 1);
    assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), false, "总览已知不等于有效摘要，不能凭短号画标");
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 4000, "总览已知后收到404仍能补读");
    assert.equal(d.摘要调用, 2);
    assert.equal(异常们.length, 0);
  }
  {
    const id = "session-panel021-mailerror";
    const d = 直选样本();
    d.表 = { ok: true, bound: [], pending: [] };
    安装侧栏摘要(d, [{ sessionId: id, expiresAt: Date.now() + 600000 }]);
    let 首次摘要 = true;
    d.摘要处理 = dd => {
      if (首次摘要) {
        首次摘要 = false;
        return [404, { error: { code: "not_found" } }];
      }
      return 侧栏响应(dd);
    };
    await 打开裸页(d);
    await 挂载侧栏([{ id, title: "先错误后总览" }], { hoverId: id });
    for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
    assert.equal(d.摘要调用, 1);
    assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), false);
    await 求值("window.__harness.挂载(); true");
    await 等待条件("!!document.querySelector('.wb-root')", 3000, "设置组件挂载");
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 4000, "总览已知后补读摘要");
    assert.equal(d.摘要调用, 2);
    assert.equal(异常们.length, 0);
  }
});

test("面板02.1 从未开设置时宿主临时路由404有界恢复，旧入口保持静默", async () => {
  for (const 错误体 of [{ error: { code: "route_not_ready" } }, {}]) {
    const id = "session-panel021-temp404-" + Object.keys(错误体).length;
    const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
    let 首次摘要 = true;
    d.摘要处理 = dd => {
      if (首次摘要) {
        首次摘要 = false;
        return [404, 错误体];
      }
      return 侧栏响应(dd);
    };
    await 打开裸页(d);
    await 挂载侧栏([{ id, title: "宿主临时路由" }], { hoverId: id });
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 3000, "临时路由404后补读");
    assert.equal(d.摘要调用, 2, "首次宿主404后只做一次有界恢复");
    assert.equal(await 求值("!!document.querySelector('.wb-root')"), false, "未开设置也能恢复");
    assert.equal(异常们.length, 0);
  }
});

test("面板02.1 未开设置已取得有效摘要后，明确404/405仍可恢复且旧入口对照静默", async () => {
  for (const [状态码, 代码] of [[404, "not_found"], [405, "method_not_allowed"]]) {
    const id = "session-panel021-proven-" + 状态码;
    const d = 侧栏样本([]);
    await 打开裸页(d);
    await 挂载侧栏([{ id, title: "已验证入口" }], { hoverId: id });
    for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
    assert.equal(d.摘要调用, 1, "空列表200也算合规摘要");
    assert.equal(await 求值("!!document.querySelector('[data-waybill-sidebar-mark]')"), false);
    d.摘要项 = [{ sessionId: id, expiresAt: Date.now() + 600000 }];
    let 第二次 = true;
    d.摘要处理 = dd => {
      if (第二次) { 第二次 = false; return [状态码, { error: { code: 代码 } }]; }
      return 侧栏响应(dd);
    };
    await 求值("window.__harness.卸载侧栏(); true");
    await 等待条件("!document.querySelector('.demo-sidebar')", 2000, "侧栏卸载");
    await 挂载侧栏([{ id, title: "已验证入口" }], { hoverId: id });
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 4000, "卸载重挂后明确错误仍可恢复");
    assert.equal(d.摘要调用, 3, "空200后卸载重挂遇明确错误应再核实两次");
    assert.equal(异常们.length, 0);
  }
  const 旧id = "session-panel021-old-first";
  const old = 侧栏样本([{ sessionId: 旧id, expiresAt: Date.now() + 600000 }]);
  old.摘要处理 = () => [405, { error: { code: "method_not_allowed" } }];
  await 打开裸页(old);
  await 挂载侧栏([{ id: 旧id, title: "旧入口" }], { hoverId: 旧id });
  for (let i = 0; i < 100 && old.摘要调用 < 1; i++) await 睡(10);
  await 睡(700);
  assert.equal(old.摘要调用, 1, "真正旧入口首次明确不支持只探测一次");
  assert.equal(await 求值("!!document.querySelector('[data-waybill-sidebar-mark]')"), false);
  assert.equal(异常们.length, 0);
});

test("面板02.1 宿主重置清除已取得有效摘要的能力记录", async () => {
  const id = "session-panel021-proven-reset";
  const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
  await 打开裸页(d);
  await 挂载侧栏([{ id, title: "能力记录" }], { hoverId: id });
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 3000, "初始有效摘要");
  assert.equal(d.摘要调用, 1);
  d.摘要处理 = () => [405, { error: { code: "method_not_allowed" } }];
  await 求值("window.__harness.触发('connection/reset'); true");
  for (let i = 0; i < 100 && d.摘要调用 < 2; i++) await 睡(10);
  assert.equal(d.摘要调用, 2);
  await 睡(700);
  assert.equal(d.摘要调用, 2, "宿主重置后能力记录清除，明确不支持不再补读");
  assert.equal(await 求值("!!document.querySelector('[data-waybill-sidebar-mark]')"), false);
  assert.equal(异常们.length, 0);
});

test("面板02.1 四轮临时404耗尽后总览403，权限恢复手动刷新补查，自动与重挂不重置", async () => {
  const id = "session-panel021-403-recover";
  const { d, 摘要项 } = 公开绑定样本([{ sessionId: id, title: "公开已绑定", sessionShort: "perm0001" }]);
  安装侧栏摘要(d, 摘要项);
  d.摘要处理 = () => [404, { error: { code: "route_not_ready" } }];
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn')", 4000, "总览已知绑定");
  await 挂载侧栏([{ id, title: "公开已绑定", time: "18:05" }], { hoverId: id });
  for (let i = 0; i < 800 && d.摘要调用 < 4; i++) await 睡(10);
  assert.equal(d.摘要调用, 4, "临时404耗尽预算");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), false);
  const 原响应 = d.respond;
  d.respond = () => [403, { error: { code: "forbidden", message: "权限不足" } }];
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("!document.querySelector('tr[data-binding-status=bound]')", 3000, "总览403失权清空");
  assert.equal(await 求值("document.querySelectorAll('[data-waybill-sidebar-mark]').length"), 0, "失权清理旧标记");
  assert.equal(d.摘要调用, 4, "失权不额外探测摘要");
  d.respond = 原响应;
  d.摘要处理 = null;
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 等待条件("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn')", 4000, "权限恢复后的新总览");
  await 睡(120);
  assert.equal(d.摘要调用, 4, "恢复后普通总览不补查");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), false, "不得凭总览画标");
  await 求值("window.__harness.卸载侧栏(); true");
  await 睡(80);
  await 挂载侧栏([{ id, title: "公开已绑定", time: "18:05" }], { hoverId: id });
  await 睡(120);
  assert.equal(d.摘要调用, 4, "重挂不重置耗尽预算");
  await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange')); true");
  await 求值("delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); true");
  await 睡(120);
  assert.equal(d.摘要调用, 4, "切前后台不重置耗尽预算");
  await 点按钮("刷新");
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 3000, "手动刷新后补查显示");
  assert.equal(d.摘要调用, 5, "主动刷新总览且新总览通过后允许一次摘要核实");
  assert.equal(异常们.length, 0);
});

test("面板02.1 原始错误码为空串、缺失或畸形时不判明确不支持", async () => {
  const 边界们 = [
    { error: { code: "" } },
    { error: {} },
    { error: { code: null } },
    { error: { code: 123 } },
    { error: { code: ["not_found"] } },
    { error: { code: " not_found " } },
  ];
  for (let i = 0; i < 边界们.length; i++) {
    const id = "session-panel021-badcode-" + i;
    const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
    let 首次摘要 = true;
    d.摘要处理 = dd => {
      if (首次摘要) { 首次摘要 = false; return [404, 边界们[i]]; }
      return 侧栏响应(dd);
    };
    await 打开裸页(d);
    await 挂载侧栏([{ id, title: "异常错误码" }], { hoverId: id });
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 3000, "异常错误载荷不判旧入口");
    assert.equal(d.摘要调用, 2, "异常错误码按临时错误补查");
    assert.equal(异常们.length, 0);
  }
  const 旧id = "session-panel021-oldcode";
  const old = 侧栏样本([{ sessionId: 旧id, expiresAt: Date.now() + 600000 }]);
  old.摘要处理 = () => [404, { error: { code: "not_found" } }];
  await 打开裸页(old);
  await 挂载侧栏([{ id: 旧id, title: "旧入口错误码" }], { hoverId: 旧id });
  for (let i = 0; i < 100 && old.摘要调用 < 1; i++) await 睡(10);
  await 睡(700);
  assert.equal(old.摘要调用, 1, "原始明确错误码对照仍只读一次");
  assert.equal(await 求值("!!document.querySelector('[data-waybill-sidebar-mark]')"), false);
  assert.equal(异常们.length, 0);
});

test("面板02.1 普通模式使用说明同步工作区筛选和降级说明", async () => {
  const d = 直选样本();
  d.表 = { ok: true, bound: [], pending: [] };
  d.表.invitationMode = "public";
  d.表.installId = crypto.randomUUID();
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("Array.from(document.querySelectorAll('button')).some(function (b) { return b.textContent.trim() === '使用说明'; })", 4000, "使用说明入口");
  await 点按钮("使用说明", "document.querySelector('.wb-root')");
  await 等待条件("!!window.__h.找弹窗('使用说明')", 3000, "使用说明弹窗");
  const 文本 = await 求值("window.__h.找弹窗('使用说明').innerText");
  assert.ok(文本.includes("按工作区、标题或短号筛选"), "普通模式说明同步工作区筛选");
  assert.ok(文本.includes("工作区资料暂不可用时仍可按标题或短号选择"), "保留资料不可用降级说明");
  assert.equal(异常们.length, 0);
});

test("面板02.1 首摘要200后批准回执延迟且设置不再打开：共享源延迟收尾并恢复轮询", async () => {
  const id = "session-panel021-delay200";
  const d = 直选样本();
  const 设置 = { bindingUntil: null, timeoutMinutes: 17, actions: ["dispatch", "status", "reply"] };
  const 共同 = { ...设置, title: "临时测试", sessionShort: "babe1234", targetAvailable: true, program: "codex", clientId: crypto.randomUUID() };
  const pending = { ...共同, deadline: Date.now() + 240000, hasApplication: true, threadShort: "55555555", comparison: "000123",
    publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
  const bound = { ...共同, callCount: 0, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
  d.表 = { ok: true, bound: [], pending: [pending] };
  安装侧栏摘要(d, []);
  let 决定次数 = 0;
  d.sessions = (op, body) => {
    if (op !== "decide" || body.actionId !== pending.publicAction || body.decision !== "approve") return [409, {}];
    决定次数 += 1;
    d.表.pending = [];
    d.表.bound = [bound];
    d.摘要项 = [{ sessionId: id, expiresAt: Date.now() + 600000 }];
    return [200, { ok: true, status: "approved" }, 1200];
  };
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('tr[data-binding-status=pending] button.wb-title-btn')", 4000, "待批准行");
  await 挂载侧栏([{ id, title: "临时测试", time: "18:05" }], { withApp: true, hoverId: id });
  for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
  assert.equal(d.摘要调用, 1, "首次摘要200");
  assert.equal(await 求值("!!document.querySelector('[data-waybill-sidebar-mark]')"), false);
  await 点首个待绑定标题();
  await 点按钮("批准绑定");
  await 等待条件("document.querySelector('dialog[open]')?.innerText.includes('确认批准绑定')", 3000, "批准确认页");
  await 点按钮("确认批准");
  for (let i = 0; i < 100 && 决定次数 < 1; i++) await 睡(5);
  assert.equal(决定次数, 1);
  await 求值("window.__harness.卸载(); true");
  await 等待条件("document.querySelector('.wb-root') === null", 3000, "设置卸载且不再打开");
  assert.equal(决定次数, 1, "卸载不得重发批准");
  assert.equal(await 求值("!!document.querySelector('[data-waybill-sidebar-mark]')"), false, "回执未到不得凭总览画标");
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 5000, "共享源延迟收尾显示链条");
  assert.equal(决定次数, 1);
  await 睡(150);
  assert.equal(d.摘要调用, 2, "设置关闭后共享源主动补读一次");
  for (let i = 0; i < 700 && d.摘要调用 < 3; i++) await 睡(10);
  assert.equal(d.摘要调用, 3, "延迟收尾后恢复普通轮询");
  assert.equal(异常们.length, 0);
});

test("面板02.1 解绑A后直接关闭设置：共享源延迟收尾恢复B且不重复解绑", async () => {
  const idA = "session-panel021-unlink-a", idB = "session-panel021-unlink-b";
  const { d, 绑定们, 摘要项 } = 公开绑定样本([
    { sessionId: idA, title: "公开绑定A", sessionShort: "bind0001" },
    { sessionId: idB, title: "公开绑定B", sessionShort: "bind0002" },
  ]);
  安装侧栏摘要(d, 摘要项);
  let 撤销次数 = 0;
  d.sessions = (op, body) => {
    if (op !== "decide" || body.actionId !== 绑定们[0].publicAction || body.decision !== "revoke") return [409, {}];
    撤销次数 += 1;
    d.表.bound = [绑定们[1]];
    d.摘要项 = [摘要项[1]];
    return [200, { ok: true, status: "revoked" }, 1400];
  };
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelectorAll('tr[data-binding-status=bound] button.wb-title-btn').length === 2", 4000, "两条已绑定");
  await 挂载侧栏([{ id: idA, title: "公开绑定A", time: "18:05" }, { id: idB, title: "公开绑定B", time: "18:04" }], { withApp: true, hoverId: idB });
  await 等待条件("document.querySelectorAll('[data-waybill-sidebar-mark]').length === 2", 4000, "两条初始链条");
  assert.equal(d.摘要调用, 1);
  const 点A = await 求值("(function(){var rows=Array.from(document.querySelectorAll('tr[data-binding-status=bound]'));var tr=rows.find(function(r){return r.innerText.includes('公开绑定A');});var b=tr&&tr.querySelector('button.wb-title-btn');if(!b)return false;b.click();return true;})()", { userGesture: true });
  assert.equal(点A, true);
  await 等待条件("!!window.__h.找弹窗('绑定详情')", 3000, "绑定详情");
  await 点按钮("解除绑定", "window.__h.找弹窗('绑定详情')");
  await 等待条件("!!window.__h.找弹窗('确认解除绑定')", 3000, "确认解除绑定");
  await 点按钮("确认解绑", "window.__h.找弹窗('确认解除绑定')");
  for (let i = 0; i < 100 && 撤销次数 < 1; i++) await 睡(5);
  assert.equal(撤销次数, 1);
  await 求值("window.__harness.卸载(); true");
  await 等待条件("document.querySelector('.wb-root') === null", 3000, "设置卸载且不再打开");
  assert.equal(撤销次数, 1, "卸载不得重化解绑");
  assert.equal(await 求值("document.querySelectorAll('[data-waybill-sidebar-mark]').length"), 0, "保守清除后等待有效摘要");
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + idB + "\"] [data-waybill-sidebar-mark]')", 5000, "共享源延迟收尾恢复B");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + idA + "\"] [data-waybill-sidebar-mark]')"), false, "已解绑A不得恢复");
  assert.equal(撤销次数, 1);
  await 睡(150);
  assert.equal(d.摘要调用, 2, "关闭设置后补读一次有效摘要");
  assert.equal(异常们.length, 0);
});

test("面板02.1 临时404后503按普通错误轮询，不永久标记不支持", async () => {
  const id = "session-panel021-404-503";
  const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
  let 次数 = 0;
  d.摘要处理 = dd => {
    次数 += 1;
    if (次数 === 1) return [404, {}];
    if (次数 === 2) return [503, { error: { code: "unavailable" } }];
    return 侧栏响应(dd);
  };
  await 打开裸页(d);
  await 挂载侧栏([{ id, title: "临时错误" }], { hoverId: id });
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 8000, "普通错误轮询恢复");
  assert.equal(d.摘要调用, 3, "非404/405回落到普通轮询");
  assert.equal(异常们.length, 0);
});

test("面板02.1 公开已绑定临时404耗尽后手动刷新总览可补查，定时总览不探测", async () => {
  const id = "session-panel021-exhaust";
  const { d, 摘要项 } = 公开绑定样本([{ sessionId: id, title: "公开已绑定", sessionShort: "exis0001" }]);
  安装侧栏摘要(d, 摘要项);
  let 已恢复 = false;
  d.摘要处理 = dd => 已恢复 ? 侧栏响应(dd) : [404, { error: { code: "route_not_ready" } }];
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn')", 4000, "总览已知绑定");
  await 挂载侧栏([{ id, title: "公开已绑定", time: "18:05" }], { hoverId: id });
  for (let i = 0; i < 800 && d.摘要调用 < 4; i++) await 睡(10);
  assert.equal(d.摘要调用, 4, "含初次最多四次摘要请求");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), false);
  已恢复 = true;
  await 求值("window.__harness.卸载(); true");
  await 等待条件("document.querySelector('.wb-root') === null", 3000, "设置卸载");
  await 求值("window.__harness.挂载(); true");
  await 等待条件("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn')", 4000, "设置重开总览");
  await 睡(120);
  assert.equal(d.摘要调用, 4, "设置重开挂载总览不得补查摘要");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), false);
  await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
  await 睡(150);
  assert.equal(d.摘要调用, 4, "普通非强制总览刷新不得继续探测");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')"), false);
  await 点按钮("刷新");
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 3000, "手动刷新总览补查显示链条");
  assert.equal(d.摘要调用, 5);
  assert.equal(异常们.length, 0);
});

test("面板02.1 已知公开总览后持续405，隐藏重挂共用最多四次预算", async () => {
  const id = "session-panel021-budget";
  const { d, 摘要项 } = 公开绑定样本([{ sessionId: id, title: "持续405", sessionShort: "busy0001" }]);
  安装侧栏摘要(d, 摘要项);
  d.摘要处理 = () => [405, { error: { code: "method_not_allowed" } }];
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('tr[data-binding-status=bound] button.wb-title-btn')", 4000, "总览已知绑定");
  await 挂载侧栏([{ id, title: "持续405" }], { hoverId: id });
  for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
  assert.equal(d.摘要调用, 1);
  await 求值("window.__harness.卸载侧栏(); true");
  await 等待条件("!document.querySelector('.demo-sidebar')", 2000, "侧栏卸载");
  await 挂载侧栏([{ id, title: "持续405" }], { hoverId: id });
  for (let i = 0; i < 100 && d.摘要调用 < 2; i++) await 睡(10);
  assert.equal(d.摘要调用, 2, "重挂不重置恢复预算");
  for (let i = 0; i < 7; i++) {
    await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange')); true");
    await 睡(125);
    await 求值("delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); true");
    await 睡(125);
  }
  for (let i = 0; i < 800 && d.摘要调用 < 4; i++) await 睡(10);
  assert.equal(d.摘要调用, 4, "含初次最多四次摘要请求");
  await 睡(500);
  assert.equal(d.摘要调用, 4, "耗尽后必须静默");
  assert.equal(await 求值("!!document.querySelector('[data-waybill-sidebar-mark]')"), false);
  assert.equal(异常们.length, 0);
});

test("面板02.1 恢复中被本机中止不消耗预算，快速切换合并后稳定可见续读", async () => {
  for (const 场景 of ["visibility", "sidebar"]) {
    const id = "session-panel021-abort-" + 场景;
    const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
    let 首次摘要 = true;
    d.摘要处理 = dd => {
      if (首次摘要) { 首次摘要 = false; return [404, {}]; }
      return [200, 侧栏响应(dd)[1], 850];
    };
    await 打开裸页(d);
    await 挂载侧栏([{ id, title: "快速切换" }], { hoverId: id });
    for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
    assert.equal(d.摘要调用, 1);
    assert.equal(await 求值("!!document.querySelector('[data-waybill-sidebar-mark]')"), false);
    await 睡(150);
    if (场景 === "visibility") {
      for (let i = 0; i < 4; i++) {
        await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange')); true");
        await 睡(200);
        await 求值("delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); true");
        await 睡(200);
      }
    } else {
      for (let i = 0; i < 4; i++) {
        await 求值("window.__harness.卸载侧栏(); true");
        await 睡(200);
        await 挂载侧栏([{ id, title: "快速切换" }], { hoverId: id });
        await 睡(200);
      }
    }
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 5000, 场景 + " 稳定可见后恢复链条");
    assert.equal(d.摘要调用, 2, 场景 + " 本机中止不计预算且快速切换合并");
    assert.equal(异常们.length, 0);
  }
});

test("面板02.1 摘要慢刷新保留另一行到期钟，A批准期间B到期即消失", async () => {
  const idA = "session-slow-refresh-a", idB = "session-slow-refresh-b";
  const d = 直选样本();
  const 设置 = { bindingUntil: null, timeoutMinutes: null, actions: ["dispatch", "status", "reply"] };
  const 共同 = { ...设置, title: "慢刷新A", sessionShort: "slow0001", timeoutMinutes: 17,
    targetAvailable: true, program: "codex", clientId: crypto.randomUUID() };
  const pending = { ...共同, deadline: Date.now() + 240000, hasApplication: true, threadShort: "55555555",
    comparison: "000123", publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
  const bound = { ...共同, callCount: 0, publicView: crypto.randomUUID(), publicAction: crypto.randomUUID() };
  let B到期 = 0;
  d.表 = { ok: true, bound: [], pending: [pending] };
  安装侧栏摘要(d, []);
  d.sessions = (op, body) => {
    if (op !== "decide") return [409, {}];
    if (body.actionId !== pending.publicAction || body.decision !== "approve") return [409, {}];
    d.表.pending = [];
    d.表.bound = [bound];
    d.摘要项 = [{ sessionId: idA, expiresAt: Date.now() + 600000 }, { sessionId: idB, expiresAt: B到期 }];
    return [200, { ok: true, status: "approved" }];
  };
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('tr[data-binding-status=pending] button.wb-title-btn')", 4000, "待批准行");
  await 点首个待绑定标题();
  await 点按钮("批准绑定");
  await 等待条件("document.querySelector('dialog[open]')?.innerText.includes('确认批准绑定')", 3000, "批准确认页");
  B到期 = Date.now() + 850;
  d.摘要项 = [{ sessionId: idB, expiresAt: B到期 }];
  await 挂载侧栏([{ id: idA, title: "慢刷新A", time: "18:05" }, { id: idB, title: "已绑定B", time: "18:04" }], { withApp: true, hoverId: idB });
  for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
  assert.equal(d.摘要调用, 1, "初始摘要立即返回");
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + idB + "\"] [data-waybill-sidebar-mark]')", 1500, "B初始已接入");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + idA + "\"] [data-waybill-sidebar-mark]')"), false);
  d.摘要处理 = dd => {
    const 响应 = 侧栏响应(dd);
    return [响应[0], 响应[1], 2450];
  };
  await 点按钮("确认批准");
  for (let i = 0; i < 100 && d.摘要调用 < 2; i++) await 睡(10);
  assert.equal(d.摘要调用, 2, "批准应发起共享刷新");
  const 刷新开始 = Date.now();
  const 等待 = 1150 - (Date.now() - 刷新开始);
  if (等待 > 0) await 睡(等待);
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + idB + "\"] [data-waybill-sidebar-mark]')"), false, "慢刷新期间B到期应从侧栏移除");
  assert.equal(d.摘要调用, 2, "慢刷新此时应仍在途");
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + idA + "\"] [data-waybill-sidebar-mark]')", 3500, "慢刷新返回后A显示");
  assert.equal(异常们.length, 0);
});

test("面板02.2 交互切换仅见一个接入图标，提示按钮可外点/Esc关闭且无副作用", async () => {
  const id = "session-panel022-0001", 未绑定 = "session-panel022-0002";
  const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
  await 打开裸页(d);
  await 挂载侧栏([{ id, title: "交互已接入", time: "18:05", pinned: true }, { id: 未绑定, title: "未绑定对话", time: "18:04" }], { hoverId: id });
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 3000, "常态标记");
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]')", 2000, "提示按钮挂载");
  const 槽信息 = await 求值JSON("JSON.stringify(window.__harness.槽('sidebar.workspaces.session.row.action').map(function(x){return {id:x.options.id,order:x.options.order,label:x.options.label};}))");
  assert.equal(槽信息.length, 1);
  assert.equal(槽信息[0].id, "waybill.access-hint");
  assert.ok(槽信息[0].order > 200);
  assert.equal(槽信息[0].label, "查看接入提示");
  assert.ok(await 求值("window.__harness.注入.includes('sidebar.workspaces.session.row.action')"));
  assert.equal(await 求值("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action] svg');var m=row.querySelector('[data-waybill-sidebar-mark] svg');return !!a&&!!m&&a.outerHTML===m.outerHTML;})()"), true, "动作按钮与常态使用同一图形");
  assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').getAttribute('aria-label')"), "查看接入提示");
  assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').getAttribute('title')"), "已接入外部智能体，请谨慎手动发送指令");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + 未绑定 + "\"] [data-waybill-sidebar-action]')"), false);
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + 未绑定 + "\"] [data-waybill-sidebar-mark]')"), false);
  const 可见数 = () => 求值("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');return Array.from(row.querySelectorAll('[data-waybill-sidebar-mark],[data-waybill-sidebar-action]')).filter(function(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0;}).length;})()");
  const 切换态 = () => 求值("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();var m=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();return a.width>0&&m.width===0;})()");
  const 常态态 = () => 求值("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();var m=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();return m.width>0&&a.width===0;})()");
  assert.equal(await 可见数(), 1);
  assert.equal(await 常态态(), true);
  const 行盒 = await 求值JSON("JSON.stringify((function(){var r=document.querySelector('[data-demo-row=\"" + id + "\"]').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})())");
  await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 行盒.x, y: 行盒.y }, sid);
  await 等待条件("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();var m=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();return a.width>0&&m.width===0;})()", 2000, "悬停切换显示按钮");
  assert.equal(await 可见数(), 1);
  const 按钮盒 = await 求值JSON("JSON.stringify((function(){var r=document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})())");
  await 鼠标点击(按钮盒.x, 按钮盒.y);
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "提示卡片打开");
  assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]').innerText"), "已接入外部智能体，请谨慎手动发送指令");
  assert.equal(await 求值("window.__demoRowOpens"), 0, "按钮不选中行");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint] a, [data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint] button')"), false, "提示不含绑定操作");
  const 标题盒 = await 求值JSON("JSON.stringify((function(){var r=document.querySelector('[data-demo-row=\"" + id + "\"] .demo-title').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})())");
  await 鼠标点击(标题盒.x, 标题盒.y);
  await 等待条件("!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "外点关闭提示");
  assert.equal(await 求值("window.__demoRowOpens"), 1, "宿主行点击不受影响");
  assert.equal(await 可见数(), 1);
  await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').click(); true", { userGesture: true });
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "提示卡片再次打开");
  await 发("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sid);
  await 发("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sid);
  await 等待条件("!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "Esc关闭提示");
  await 求值("(function(){var b=document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]');b.dispatchEvent(new Event('dragstart',{bubbles:true}));return true;})()");
  assert.equal(await 求值("window.__demoRowDrags"), 0, "从按钮拖动不触发宿主行拖动");
  assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + id + "\"]').getAttribute('draggable')"), "true");
  await 求值("(function(){var t=document.querySelector('[data-demo-row=\"" + id + "\"] .demo-title');t.dispatchEvent(new Event('dragstart',{bubbles:true}));return true;})()");
  assert.equal(await 求值("window.__demoRowDrags"), 1, "宿主行其他区域拖动保持正常");
  await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, sid);
  await 等待条件("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();var m=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();return m.width>0&&a.width===0;})()", 2000, "移出恢复常态");
  assert.equal(await 可见数(), 1);
  await 求值("document.documentElement.setAttribute('data-demo-keyboard','1'); document.querySelector('[data-demo-row=\"" + id + "\"]').focus(); true");
  await 等待条件("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();var m=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();return a.width>0&&m.width===0;})()", 2000, "键盘聚焦切换");
  assert.equal(await 可见数(), 1);
  await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').focus(); true");
  await 发("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, sid);
  await 发("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sid);
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "键盘打开提示");
  assert.equal(await 求值("document.activeElement === document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]')"), true);
  const 键盘提示 = await 求值JSON("JSON.stringify((function(){var b=document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]');var h=document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]');return {expanded:b.getAttribute('aria-expanded'),described:b.getAttribute('aria-describedby'),id:h.id,role:h.getAttribute('role'),popover:h.getAttribute('popover'),text:h.innerText,open:typeof h.matches==='function'&&h.matches(':popover-open')};})())");
  assert.equal(键盘提示.expanded, "true");
  assert.equal(键盘提示.described, 键盘提示.id, "键盘按钮关联提示说明");
  assert.equal(键盘提示.role, "tooltip");
  assert.equal(键盘提示.popover, "manual");
  assert.equal(键盘提示.text, "已接入外部智能体，请谨慎手动发送指令");
  assert.equal(键盘提示.open, true);
  await 求值("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); true");
  await 等待条件("!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000);
  assert.equal(await 求值("document.activeElement === document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]')"), true, "关闭提示不改变宿主焦点");
  assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').getAttribute('aria-expanded')"), "false");
  await 求值("document.documentElement.removeAttribute('data-demo-keyboard'); document.activeElement && document.activeElement.blur(); true");
  await 等待条件("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();var m=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();return m.width>0&&a.width===0;})()", 2000, "失焦恢复常态");
  await 求值("document.querySelector('[data-demo-row=\"" + id + "\"]').classList.add('demo-menu-open'); true");
  await 等待条件("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();var m=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();return a.width>0&&m.width===0;})()", 2000, "菜单打开切换");
  assert.equal(await 可见数(), 1);
  await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').click(); true", { userGesture: true });
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000);
  assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + id + "\"]').classList.contains('demo-menu-open')"), true, "打开提示不影响菜单状态");
  await 求值("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); true");
  await 等待条件("!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000);
  assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + id + "\"]').classList.contains('demo-menu-open')"), true);
  await 求值("document.querySelector('[data-demo-row=\"" + id + "\"]').classList.remove('demo-menu-open'); true");
  await 等待条件("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();var m=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();return m.width>0&&a.width===0;})()", 2000, "关闭菜单恢复常态");
  assert.equal(await 求值("window.__harness.槽('sidebar.workspaces.session.row.action').length"), 1, "动作槽只注册一个按钮");
  assert.equal(d.摘要调用, 1, "交互不产生新请求");
  assert.equal(d.calls.length, 1);
  await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, sid);
  d.摘要项 = [];
  await 求值("window.__harness.触发('connection/reset'); true");
  await 等待条件("!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]') && !document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]')", 3000, "失效清除标记与按钮");
  assert.equal(异常们.length, 0);
});

test("面板02.2 触屏模拟下宿主隐藏动作按钮，常态图标保留且不重复", async () => {
  const id = "session-panel022-touch";
  const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
  await 打开裸页(d);
  await 挂载侧栏([{ id, title: "触屏对话", time: "18:05" }], { hoverId: id });
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 3000, "常态标记");
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]')", 2000, "动作按钮挂载");
  await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, sid);
  await 求值("document.body.setAttribute('data-demo-touch','1'); true");
  await 等待条件("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var btn=row.querySelector('[data-waybill-sidebar-action]');var mark=row.querySelector('[data-waybill-sidebar-mark]');var root=btn&&btn.parentElement;return !!root&&getComputedStyle(root).display==='none'&&btn.getBoundingClientRect().width===0&&mark.getBoundingClientRect().width>0;})()", 2000, "触屏隐藏动作槽并保留常态");
  const 结果 = await 求值JSON("JSON.stringify((function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var btn=row.querySelector('[data-waybill-sidebar-action]');var mark=row.querySelector('[data-waybill-sidebar-mark]');return {动作可见:btn.getBoundingClientRect().width>0,常态可见:mark.getBoundingClientRect().width>0,根display:getComputedStyle(btn.parentElement).display,可见数:Array.from(row.querySelectorAll('[data-waybill-sidebar-mark],[data-waybill-sidebar-action]')).filter(function(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0;}).length};})())");
  assert.equal(结果.动作可见, false);
  assert.equal(结果.常态可见, true);
  assert.equal(结果.根display, "none");
  assert.equal(结果.可见数, 1);
  assert.equal(d.摘要调用, 1);
  await 求值("document.body.removeAttribute('data-demo-touch'); true");
  assert.equal(异常们.length, 0);
});

test("面板02.2 窄栏底行顶层提示不裁剪，离开再返回不自动复现，滚动与失效及时关闭", async () => {
  const id = "session-panel022-narrow";
  const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
  await 发("Emulation.setDeviceMetricsOverride", { width: 240, height: 320, deviceScaleFactor: 1, mobile: false }, sid);
  try {
    await 打开裸页(d);
    await 挂载侧栏([{ id: "session-panel022-top", title: "上排对话", time: "18:04" }, { id, title: "底行已接入", time: "18:05" }], { hoverId: id });
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]')", 3000, "底行常态标记");
    await 等待条件("window.innerWidth === 240", 2000, "窄视口");
    await 求值("(function(){var s=document.querySelector('.demo-sidebar'),h=document.querySelector('.demo-hover-card'),host=document.getElementById('sidebar-host');s.style.width='211px';s.style.maxWidth='211px';s.style.height='64px';s.style.padding='0';s.style.border='none';s.style.overflowX='hidden';s.style.overflowY='auto';if(h)h.style.display='none';host.style.width='211px';host.style.padding='0';return true;})()");
    const 行盒 = await 求值JSON("JSON.stringify((function(){var r=document.querySelector('[data-demo-row=\"" + id + "\"]').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})())");
    await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 行盒.x, y: 行盒.y }, sid);
    await 等待条件("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();var m=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();return a.width>0&&m.width===0;})()", 2000, "底行悬停显示按钮");
    const 按钮盒 = await 求值JSON("JSON.stringify((function(){var r=document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})())");
    await 鼠标点击(按钮盒.x, 按钮盒.y);
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "底行提示打开");
    const 提示 = await 求值JSON("JSON.stringify((function(){var h=document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]');if(!h)return null;var r=h.getBoundingClientRect(),cs=getComputedStyle(h);var top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height,display:cs.display,visibility:cs.visibility,borderTopWidth:cs.borderTopWidth,popover:h.getAttribute('popover'),open:typeof h.matches==='function'&&h.matches(':popover-open'),hit:!!top&&(top===h||h.contains(top)),text:h.innerText};})())");
    assert.ok(提示, "顶层提示存在");
    assert.equal(提示.text, "已接入外部智能体，请谨慎手动发送指令");
    assert.equal(提示.popover, "manual");
    assert.equal(提示.open, true, "使用原生 popover 顶层");
    assert.equal(提示.borderTopWidth, "0px", "原生 popover 边框已清除");
    assert.ok(提示.display !== "none" && 提示.visibility !== "hidden" && 提示.width > 0 && 提示.height > 0, "提示真实可见");
    assert.ok(提示.left >= 0 && 提示.right <= 240.5, "提示不超出视口左侧/右侧：" + JSON.stringify(提示));
    assert.ok(提示.top >= 0 && 提示.bottom <= 320.5, "提示不超出视口上下：" + JSON.stringify(提示));
    assert.equal(提示.hit, true, "提示在顶层可命中");
    const 侧栏几何 = await 求值JSON("JSON.stringify((function(){var s=document.querySelector('.demo-sidebar');return {scrollWidth:s.scrollWidth,clientWidth:s.clientWidth};})())");
    assert.ok(侧栏几何.scrollWidth <= 侧栏几何.clientWidth + 1, "提示不应挤出横向滚动条");
    await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 200 }, sid);
    await 等待条件("!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "离开后按钮隐藏并关闭提示");
    assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').getAttribute('aria-expanded')"), "false");
    await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 行盒.x, y: 行盒.y }, sid);
    await 等待条件("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();var m=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();return a.width>0&&m.width===0;})()", 2000, "重新悬停显示按钮");
    await 睡(120);
    assert.equal(await 求值("!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')"), true, "重新悬停不自动复现旧提示");
    assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').getAttribute('aria-expanded')"), "false");
    await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').click(); true", { userGesture: true });
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "再次打开提示");
    await 求值("window.dispatchEvent(new Event('resize')); true");
    await 等待条件("!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "窗口变化关闭提示");
    await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').click(); true", { userGesture: true });
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "再次打开等待滚动");
    await 求值("(function(){var s=document.querySelector('.demo-sidebar');s.style.height='32px';s.scrollTop=1;return true;})()");
    await 等待条件("!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "滚动关闭提示");
    await 求值("(function(){var s=document.querySelector('.demo-sidebar');s.style.height='64px';s.scrollTop=0;return true;})()");
    await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 行盒.x, y: 行盒.y }, sid);
    await 等待条件("(function(){var row=document.querySelector('[data-demo-row=\"" + id + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();return a.width>0;})()", 2000, "恢复底行悬停");
    await 求值("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]').click(); true", { userGesture: true });
    await 等待条件("!!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-hint]')", 2000, "打开后等待失效");
    d.摘要项 = [];
    await 求值("window.__harness.触发('connection/reset'); true");
    await 等待条件("!document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]') && !document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-action]') && !document.querySelector('[data-waybill-sidebar-hint]')", 3000, "失效关闭提示并释放按钮");
    assert.equal(异常们.length, 0);
  } finally {
    try { await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, sid); } catch (e) {}
    try { await 发("Emulation.clearDeviceMetricsOverride", {}, sid); } catch (e) {}
  }
});

test("面板02.2 同时仅一份提示：B悬停打开后键盘打开A无异常", async () => {
  const idA = "session-panel022-multi-a", idB = "session-panel022-multi-b";
  const d = 侧栏样本([
    { sessionId: idA, expiresAt: Date.now() + 600000 },
    { sessionId: idB, expiresAt: Date.now() + 600000 },
  ]);
  await 打开裸页(d);
  await 挂载侧栏([
    { id: idA, title: "A对话", time: "18:04" },
    { id: idB, title: "B对话", time: "18:05" },
  ], { hoverId: idB });
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + idA + "\"] [data-waybill-sidebar-action]') && !!document.querySelector('[data-demo-row=\"" + idB + "\"] [data-waybill-sidebar-action]')", 3000, "两行按钮挂载");
  const B盒 = await 求值JSON("JSON.stringify((function(){var r=document.querySelector('[data-demo-row=\"" + idB + "\"]').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})())");
  await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: B盒.x, y: B盒.y }, sid);
  await 等待条件("(function(){var row=document.querySelector('[data-demo-row=\"" + idB + "\"]');var a=row.querySelector('[data-waybill-sidebar-action]').getBoundingClientRect();var m=row.querySelector('[data-waybill-sidebar-mark]').getBoundingClientRect();return a.width>0&&m.width===0;})()", 2000, "B行悬停显示按钮");
  const B按钮盒 = await 求值JSON("JSON.stringify((function(){var r=document.querySelector('[data-demo-row=\"" + idB + "\"] [data-waybill-sidebar-action]').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})())");
  await 鼠标点击(B按钮盒.x, B按钮盒.y);
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + idB + "\"] [data-waybill-sidebar-hint]')", 2000, "B提示打开");
  assert.equal(await 求值("document.querySelectorAll('[data-waybill-sidebar-hint]').length"), 1);
  assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + idB + "\"] [data-waybill-sidebar-action]').getAttribute('aria-expanded')"), "true");
  await 求值("document.documentElement.setAttribute('data-demo-keyboard','1'); document.querySelector('[data-demo-row=\"" + idA + "\"]').focus(); true");
  await 等待条件("document.querySelector('[data-demo-row=\"" + idA + "\"] [data-waybill-sidebar-action]').getBoundingClientRect().width>0", 2000, "A行键盘聚焦显示按钮");
  await 求值("document.querySelector('[data-demo-row=\"" + idA + "\"] [data-waybill-sidebar-action]').focus(); true");
  await 发("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, sid);
  await 发("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sid);
  await 等待条件("!!document.querySelector('[data-demo-row=\"" + idA + "\"] [data-waybill-sidebar-hint]')", 2000, "A提示打开");
  await 睡(80);
  assert.equal(异常们.length, 0, "切换提示不应产生页面异常");
  assert.equal(await 求值("document.querySelectorAll('[data-waybill-sidebar-hint]').length"), 1, "同时只打开一份提示");
  assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + idB + "\"] [data-waybill-sidebar-hint]')"), false, "B旧提示关闭");
  assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + idA + "\"] [data-waybill-sidebar-action]').getAttribute('aria-expanded')"), "true");
  assert.equal(await 求值("document.querySelector('[data-demo-row=\"" + idB + "\"] [data-waybill-sidebar-action]').getAttribute('aria-expanded')"), "false");
  assert.equal(await 求值("document.activeElement === document.querySelector('[data-demo-row=\"" + idA + "\"] [data-waybill-sidebar-action]')"), true, "打开提示不抢焦点");
  await 求值("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); true");
  await 等待条件("document.querySelectorAll('[data-waybill-sidebar-hint]').length===0", 2000, "Esc关闭提示");
  await 求值("document.documentElement.removeAttribute('data-demo-keyboard'); document.activeElement && document.activeElement.blur(); true");
  await 发("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, sid);
  assert.equal(异常们.length, 0);
});

test("面板03.1 新增绑定按工作区分组数据平铺，同名分离、禁用保留、异常降级、重读更新及旧选择失效", async () => {
  const idA1 = "session-work-aaaa-0001", idA2 = "session-work-aaaa-0002";
  const idB1 = "session-work-bbbb-0001", idC = "session-work-cccc-0001";
  const idU1 = "session-work-uuuu-0001", idU2 = "session-work-uuuu-0002";
  const 行定义 = [
    { sessionId: idA1, title: "同名对话", sessionShort: "aaaa0001", blocked: null },
    { sessionId: idA2, title: "同组第二", sessionShort: "aaaa0002", blocked: null },
    { sessionId: idB1, title: "同名对话", sessionShort: "bbbb0001", blocked: null },
    { sessionId: idC, title: "禁用对话", sessionShort: "cccc0001", blocked: "bound" },
    { sessionId: idU1, title: "未分组对话", sessionShort: "uuuu0001", blocked: null },
    { sessionId: idU2, title: "禁用未分组", sessionShort: "uuuu0002", blocked: "legacy" },
  ];
  const 原序 = ["aaaa0001", "aaaa0002", "bbbb0001", "cccc0001", "uuuu0001", "uuuu0002"];
  const 工作区A = { workspaceId: "ws-secret-a", path: "C:\\secret\\path-a", title: "同名工作区", sessionIds: [idA2, idA1] };
  const 工作区B = { workspaceId: "ws-secret-b", path: "C:\\secret\\path-b", title: "另一工作区", sessionIds: [idB1] };
  const 工作区C = { workspaceId: "ws-secret-c", path: "C:\\secret\\path-c", title: "同名工作区", sessionIds: [idC] };
  const 空工作区 = { workspaceId: "ws-secret-empty", path: "C:\\secret\\empty", title: "空工作区", sessionIds: ["session-work-none"] };
  const 有效快照 = { phase: "ready", state: "idle", error: null, items: [工作区A, 工作区B, 工作区C, 空工作区] };
  const 重排快照 = { phase: "ready", state: "idle", error: null, items: [工作区B, 工作区A, 工作区C, 空工作区] };

  let 省略显示键 = false;
  let 重复显示键 = false;
  const d = 直选样本();
  d.表.bound = [];
  d.表.pending = [];
  d.表.invitationMode = "public";
  d.表.installId = crypto.randomUUID();
  d.sessions = (op, body) => {
    if (op === "list") {
      const targetView = crypto.randomUUID();
      d.表.targetView = targetView;
      d.截止 = Date.now() + 300000;
      d.rows = 行定义.map(定义 => {
        const 行 = { title: 定义.title, sessionShort: 定义.sessionShort, blocked: 定义.blocked,
          ...(定义.blocked === null && { choiceId: crypto.randomUUID() }) };
        if (!省略显示键) 行.displayKey = createHash("sha256")
          .update(JSON.stringify([targetView, 定义.sessionId]), "utf8").digest("hex");
        return 行;
      });
      if (重复显示键 && d.rows.length > 1) d.rows[1].displayKey = d.rows[0].displayKey;
      return [200, { ok: true, targetView, confirmBy: d.截止, items: d.rows }];
    }
    const 行 = d.rows?.find(x => !x.blocked && x.choiceId === body.choiceId);
    if (op !== "preview" || !行) return [409, {}];
    const 新视图 = crypto.randomUUID();
    d.表.targetView = 新视图;
    d.selection = { ok: true, targetView: 新视图, confirmBy: d.截止, selectionId: crypto.randomUUID(),
      title: 行.title, sessionShort: 行.sessionShort, actions: d.复核.actions, disableDynamicQuestions: true,
      flow: "public", bindingUntil: null, timeoutMinutes: null };
    return [200, d.selection];
  };
  const 设工作区 = async 快照 => {
    await 求值("window.__工作区快照 = " + JSON.stringify(快照) +
      "; window.__工作区读取次数 = 0; window.__harness.工作区 = { list: { getSnapshot: function(){ window.__工作区读取次数 += 1; return window.__工作区快照; } } }; true");
  };
  const 按钮摘要 = () => 求值JSON("JSON.stringify(Array.from(document.querySelectorAll('.wb-targets button')).map(function (b) { var s = b.querySelector('small'), sp = b.querySelector('span'), st = b.querySelector('strong'); return { short: s ? s.innerText : '', title: st ? st.innerText : '', note: sp ? sp.innerText : '', disabled: b.disabled }; }))");
  const 等列表 = () => 等待条件("!!document.querySelector('.wb-targets') && document.querySelectorAll('.wb-targets button').length === 6", 4000, "六个候选");

  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('.wb-empty .wb-primary')", 4000, "新增绑定入口");
  await 设工作区(有效快照);
  await 点按钮("＋ 新增绑定");
  await 等待条件("!!window.__h.找弹窗('选择 DSH 对话')", 4000, "真实新增绑定入口");
  await 等列表();
  assert.equal(await 求值("window.__工作区读取次数"), 1, "打开新增绑定时读取一次当前侧栏工作区快照");
  assert.deepEqual(d.请求(), [["sessions/list", {}]], "不新增工作区请求");
  const 状态1 = await 按钮摘要();
  assert.deepEqual(状态1.map(x => x.short), ["aaaa0002", "aaaa0001", "bbbb0001", "cccc0001", "uuuu0001", "uuuu0002"],
    "按宿主工作区顺序分组平铺，同名工作区不合并，空组过滤，未分组置末");
  assert.equal(状态1[3].disabled, true);
  assert.ok(状态1[3].note.includes("已绑定"));
  assert.equal(状态1[5].disabled, true);
  assert.ok(状态1[5].note.includes("旧版队列"));
  assert.equal(状态1.filter(x => x.disabled).length, 2);
  const 对话文本 = await 求值("document.querySelector('dialog[open]').innerText");
  const 对话源码 = await 求值("document.querySelector('dialog[open]').innerHTML");
  for (const 秘密 of ["ws-secret-a", "ws-secret-b", "C:\\secret\\path-a", idA1, idA2, idB1, idC, idU1, idU2]) {
    assert.equal(对话源码.includes(秘密), false, "不得保留或渲染原始工作区ID/路径/成员：" + 秘密);
    assert.equal(对话文本.includes(秘密), false, "不得显示原始工作区ID/路径/成员：" + 秘密);
  }
  assert.equal(await 求值("localStorage.length"), 0);
  assert.equal(await 求值("sessionStorage.length"), 0);

  const 旧选择 = d.rows.find(x => x.sessionShort === "bbbb0001").choiceId;
  await 求值("(function(){var b=Array.from(document.querySelectorAll('.wb-targets button')).find(function(x){return x.querySelector('small') && x.querySelector('small').innerText==='bbbb0001';});b.click();return !!b;})()");
  await 等待条件("!!document.querySelector('.wb-preview')", 3000, "进入公开预览");
  await 设工作区(重排快照);
  await 点按钮("重选对话");
  await 等列表();
  assert.equal(await 求值("window.__工作区读取次数"), 1, "重读重新读取工作区快照");
  const 状态2 = await 按钮摘要();
  assert.deepEqual(状态2.map(x => x.short), ["bbbb0001", "aaaa0002", "aaaa0001", "cccc0001", "uuuu0001", "uuuu0002"],
    "重读按新宿主顺序更新分组平铺");
  assert.notEqual(d.rows.find(x => x.sessionShort === "bbbb0001").choiceId, 旧选择, "重读后旧选择编号失效");

  const 降级场景 = [
    { 名: "缺服务", 配: async () => { await 求值("delete window.__harness.工作区; true"); } },
    { 名: "未就绪", 配: async () => { await 设工作区({ phase: "pending", state: "loading", error: null, items: 有效快照.items }); } },
    { 名: "错误态", 配: async () => { await 设工作区({ phase: "ready", state: "idle", error: { code: "x" }, items: 有效快照.items }); } },
    { 名: "缺键", 配: async () => { await 设工作区({ phase: "ready", state: "idle", error: null, items: [{ workspaceId: "w", title: "缺成员" }] }); } },
    { 名: "重复", 配: async () => { await 设工作区({ phase: "ready", state: "idle", error: null, items: [
      { workspaceId: "w1", title: "甲", sessionIds: [idA1] },
      { workspaceId: "w1", title: "乙", sessionIds: [idA2] },
    ] }); } },
    { 名: "重复成员", 配: async () => { await 设工作区({ phase: "ready", state: "idle", error: null, items: [
      { workspaceId: "w1", title: "甲", sessionIds: [idA1, idA1] },
    ] }); } },
    { 名: "异常", 配: async () => { await 求值("window.__工作区读取次数 = 0; window.__harness.工作区 = { list: { getSnapshot: function(){ window.__工作区读取次数 += 1; throw new Error('boom'); } } }; true"); } },
  ];
  for (const 场景 of 降级场景) {
    await 场景.配();
    await 点按钮("重新读取");
    await 等待条件("document.querySelector('dialog[open]') && document.querySelector('dialog[open]').innerText.includes('工作区资料暂不可用')", 3000, 场景.名 + "降级提示");
    const 摘 = await 按钮摘要();
    assert.deepEqual(摘.map(x => x.short), 原序, 场景.名 + " 应降级为原平铺且不丢候选");
    assert.equal(摘.length, 6);
    assert.equal(摘.filter(x => x.disabled).length, 2, 场景.名 + " 保留禁用行与原因");
    assert.equal(await 求值("document.querySelectorAll('.wb-group-head').length"), 0, 场景.名 + " 不得误标未分组或渲染组头");
    assert.equal(异常们.length, 0);
  }

  重复显示键 = true;
  await 设工作区(有效快照);
  await 点按钮("重新读取");
  await 等待条件("document.querySelector('dialog[open]') && document.querySelector('dialog[open]').innerText.includes('工作区资料暂不可用')", 3000, "重复 displayKey 降级");
  const 重复键摘 = await 按钮摘要();
  assert.deepEqual(重复键摘.map(x => x.short), 原序, "重复 displayKey 应降级且不丢行");
  assert.equal(重复键摘.length, 6);
  重复显示键 = false;

  省略显示键 = true;
  await 设工作区(有效快照);
  await 点按钮("重新读取");
  await 等待条件("document.querySelector('dialog[open]') && document.querySelector('dialog[open]').innerText.includes('工作区资料暂不可用')", 3000, "缺 displayKey 降级");
  assert.deepEqual((await 按钮摘要()).map(x => x.short), 原序);
  省略显示键 = false;
  await 设工作区(重排快照);
  await 点按钮("重新读取");
  await 等待条件("document.querySelector('dialog[open]') && !document.querySelector('dialog[open]').innerText.includes('工作区资料暂不可用') && document.querySelectorAll('.wb-targets button').length === 6", 3000, "恢复分组");
  assert.deepEqual((await 按钮摘要()).map(x => x.short), ["bbbb0001", "aaaa0002", "aaaa0001", "cccc0001", "uuuu0001", "uuuu0002"]);
  assert.ok(d.请求().every(([op]) => op === "sessions/list" || op === "sessions/preview"), "不得增加其他请求");
  assert.equal(await 求值("localStorage.length"), 0);
  await 设工作区({ ...有效快照, pinnedSessionIds: [idA1, idU2] });
  await 点按钮("重新读取");
  await 等待条件("document.querySelector('dialog[open]') && document.querySelector('dialog[open]').innerText.includes('工作区资料暂不可用') === false && document.querySelectorAll('.wb-targets button').length === 6", 3000, "置顶分组刷新");
  const 置顶状态 = await 按钮摘要();
  assert.deepEqual(置顶状态.map(x => x.short), ["aaaa0001", "aaaa0002", "bbbb0001", "cccc0001", "uuuu0002", "uuuu0001"],
    "各组及未分组按置顶成员稳定排前，其余保持原序");
  assert.equal(置顶状态.filter(x => x.disabled).length, 2);
  for (const 秘密 of [idA1, idA2, idB1, idC, idU1, idU2]) {
    assert.equal(await 求值("document.querySelector('dialog[open]').innerHTML.includes(" + JSON.stringify(秘密) + ")"), false);
  }
  assert.equal(异常们.length, 0);
});

test("面板03.1 候选延迟响应后读取最新工作区状态降级；旧版不读取工作区也不提示", async () => {
  const id1 = "session-delay-0001", id2 = "session-delay-0002";
  const d = 直选样本();
  d.表.bound = [];
  d.表.pending = [];
  d.表.invitationMode = "public";
  d.表.installId = crypto.randomUUID();
  d.sessions = (op) => {
    if (op !== "list") return [409, {}];
    const targetView = crypto.randomUUID();
    d.表.targetView = targetView;
    d.截止 = Date.now() + 300000;
    d.rows = [
      { title: "延迟一", sessionShort: "dela0001", blocked: null, choiceId: crypto.randomUUID(),
        displayKey: createHash("sha256").update(JSON.stringify([targetView, id1]), "utf8").digest("hex") },
      { title: "延迟二", sessionShort: "dela0002", blocked: null, choiceId: crypto.randomUUID(),
        displayKey: createHash("sha256").update(JSON.stringify([targetView, id2]), "utf8").digest("hex") },
    ];
    return [200, { ok: true, targetView, confirmBy: d.截止, items: d.rows }, 450];
  };
  const 快照就绪 = { phase: "ready", state: "idle", error: null,
    items: [{ workspaceId: "w-delay", title: "延迟组", sessionIds: [id2, id1] }] };
  await 打开页({ 动态: d, 条目们: [] });
  await 等待条件("document.querySelector('.wb-empty .wb-primary')", 4000, "新增入口");
  await 求值("window.__工作区快照 = " + JSON.stringify(快照就绪) +
    "; window.__工作区读取次数 = 0; window.__harness.工作区 = { list: { getSnapshot: function(){ window.__工作区读取次数 += 1; return window.__工作区快照; } } }; true");
  await 点按钮("＋ 新增绑定");
  for (let i = 0; i < 100 && d.calls.filter(([op]) => op === "sessions/list").length < 1; i++) await 睡(5);
  assert.equal(d.calls.filter(([op]) => op === "sessions/list").length, 1, "列表请求已发出");
  assert.equal(await 求值("window.__工作区读取次数"), 0, "响应前不得使用发请求前的旧快照");
  await 求值("window.__工作区快照 = " + JSON.stringify({ ...快照就绪, state: "loading" }) + "; true");
  await 等待条件("document.querySelector('dialog[open]') && document.querySelector('dialog[open]').innerText.includes('工作区资料暂不可用')", 3000, "延迟响应按重连中状态降级");
  assert.equal(await 求值("window.__工作区读取次数"), 1, "仅在已核实响应的回调内读取一次最新状态");
  const 延迟摘 = await 求值JSON("JSON.stringify(Array.from(document.querySelectorAll('.wb-targets button')).map(function (b) { var s = b.querySelector('small'); return s ? s.innerText : ''; }))");
  assert.deepEqual(延迟摘, ["dela0001", "dela0002"], "重连中降级为原平铺，不按旧快照重排");

  const 旧 = 直选样本();
  旧.表.bound = [];
  旧.表.pending = [];
  delete 旧.表.invitationMode;
  delete 旧.表.installId;
  const 旧行们 = [
    { title: "旧版一", sessionShort: "old00001", blocked: null, choiceId: crypto.randomUUID() },
    { title: "旧版二", sessionShort: "old00002", blocked: null, choiceId: crypto.randomUUID() },
  ];
  旧.sessions = (op) => {
    if (op !== "list") return [409, {}];
    const targetView = crypto.randomUUID();
    旧.表.targetView = targetView;
    旧.截止 = Date.now() + 300000;
    旧.rows = 旧行们;
    return [200, { ok: true, targetView, confirmBy: 旧.截止, items: 旧行们 }];
  };
  await 打开页({ 动态: 旧, 条目们: [] });
  await 等待条件("document.querySelector('.wb-empty .wb-primary')", 4000, "旧版新增入口");
  await 求值("window.__旧读取次数 = 0; window.__harness.工作区 = { list: { getSnapshot: function(){ window.__旧读取次数 += 1; return { phase: 'ready', state: 'idle', error: null, items: [{ workspaceId: 'w-old', title: '旧组', sessionIds: ['old-session-2', 'old-session-1'] }] }; } } }; true");
  await 点按钮("＋ 新增绑定");
  await 等待条件("!!document.querySelector('.wb-targets') && document.querySelectorAll('.wb-targets button').length === 2", 3000, "旧版列表");
  assert.equal(await 求值("window.__旧读取次数"), 0, "旧版不得读取工作区服务");
  assert.equal(await 求值("document.querySelector('dialog[open]').innerText.includes('工作区资料暂不可用')"), false, "旧版不得显示工作区不可用提示");
  const 旧摘 = await 求值JSON("JSON.stringify(Array.from(document.querySelectorAll('.wb-targets button')).map(function (b) { var s = b.querySelector('small'); return s ? s.innerText : ''; }))");
  assert.deepEqual(旧摘, ["old00001", "old00002"], "旧版保持原平铺顺序");
  assert.equal(异常们.length, 0);
});

test("面板03.2 工作区两级选择、键盘折叠、搜索恢复、重读清空与预览归属", async () => {
  const idA1 = "session-ui-aaaa-0001", idA2 = "session-ui-aaaa-0002";
  const idB1 = "session-ui-bbbb-0001", idC = "session-ui-cccc-0001";
  const idU1 = "session-ui-uuuu-0001", idU2 = "session-ui-uuuu-0002";
  const 行定义 = [
    { sessionId: idA1, title: "同名对话", sessionShort: "aaaa0001", blocked: null },
    { sessionId: idA2, title: "同组第二", sessionShort: "aaaa0002", blocked: null },
    { sessionId: idB1, title: "同名对话", sessionShort: "bbbb0001", blocked: null },
    { sessionId: idC, title: "禁用对话", sessionShort: "cccc0001", blocked: "bound" },
    { sessionId: idU1, title: "未分组对话这是一个很长很长很长很长很长很长的标题", sessionShort: "uuuu0001", blocked: null },
    { sessionId: idU2, title: "未分组禁用", sessionShort: "uuuu0002", blocked: "legacy" },
  ];
  const 快照 = { phase: "ready", state: "idle", error: null,
    items: [
      { workspaceId: "ws-ui-1", path: "C:\\secret\\ws1", title: "同名工作区", sessionIds: [idA1, idA2] },
      { workspaceId: "ws-ui-2", path: "C:\\secret\\ws2", title: "另一工作区", sessionIds: [idB1] },
      { workspaceId: "ws-ui-3", path: "C:\\secret\\ws3", title: "同名工作区", sessionIds: [idC] },
      { workspaceId: "ws-ui-empty", path: "C:\\secret\\ws4", title: "空工作区", sessionIds: ["session-ui-none"] },
    ] };
  const d = 直选样本();
  d.表.bound = [];
  d.表.pending = [];
  d.表.invitationMode = "public";
  d.表.installId = crypto.randomUUID();
  d.sessions = (op, body) => {
    if (op === "list") {
      const targetView = crypto.randomUUID();
      d.表.targetView = targetView;
      d.截止 = Date.now() + 300000;
      d.rows = 行定义.map(定义 => {
        const 行 = { title: 定义.title, sessionShort: 定义.sessionShort, blocked: 定义.blocked,
          ...(定义.blocked === null && { choiceId: crypto.randomUUID() }) };
        行.displayKey = createHash("sha256")
          .update(JSON.stringify([targetView, 定义.sessionId]), "utf8").digest("hex");
        return 行;
      });
      return [200, { ok: true, targetView, confirmBy: d.截止, items: d.rows }];
    }
    const 行 = d.rows?.find(x => !x.blocked && x.choiceId === body.choiceId);
    if (op !== "preview" || !行) return [409, {}];
    const 新视图 = crypto.randomUUID();
    d.表.targetView = 新视图;
    d.selection = { ok: true, targetView: 新视图, confirmBy: d.截止, selectionId: crypto.randomUUID(),
      title: 行.title, sessionShort: 行.sessionShort, actions: d.复核.actions, disableDynamicQuestions: true,
      flow: "public", bindingUntil: null, timeoutMinutes: null };
    return [200, d.selection];
  };
  const 组头摘要 = () => 求值JSON("JSON.stringify(Array.from(document.querySelectorAll('.wb-group-head')).map(function (b) { var c = b.querySelector('.wb-group-chevron'), f = b.querySelector('.wb-group-folder svg'), n = b.querySelector('.wb-group-name'), k = b.querySelector('.wb-group-count'); return { name: n ? n.innerText : '', count: k ? k.innerText : '', expanded: b.getAttribute('aria-expanded'), controls: b.getAttribute('aria-controls'), chevron: c ? c.innerText : '', folder: !!f }; }))");
  const 行摘要 = () => 求值JSON("JSON.stringify(Array.from(document.querySelectorAll('.wb-targets button')).map(function (b) { var s = b.querySelector('small'), sp = b.querySelector('span'), st = b.querySelector('strong'); return { short: s ? s.innerText : '', title: st ? st.innerText : '', note: sp ? sp.innerText : '', disabled: b.disabled }; }))");
  const 筛选 = async (text, 行数, 组数) => {
    await 求值("(function(){var i=document.querySelector('input[aria-label=筛选对话]');i.focus();i.select();return document.activeElement===i;})()");
    if (text) await 发("Input.insertText", { text }, sid);
    else {
      await 发("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }, sid);
      await 发("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }, sid);
    }
    await 等待条件("document.querySelectorAll('.wb-targets button').length === " + 行数 +
      " && document.querySelectorAll('.wb-group-head').length === " + 组数, 3000, "筛选结果 " + 行数);
  };
  try {
    await 打开页({ 动态: d, 条目们: [] });
    await 等待条件("document.querySelector('.wb-empty .wb-primary')", 4000, "新增入口");
    await 发("Emulation.setDeviceMetricsOverride", { width: 820, height: 810, deviceScaleFactor: 1, mobile: false }, sid);
    await 求值("window.__工作区快照 = " + JSON.stringify(快照) +
      "; window.__工作区读取次数 = 0; window.__harness.工作区 = { list: { getSnapshot: function(){ window.__工作区读取次数 += 1; return window.__工作区快照; } } }; true");
    await 点按钮("＋ 新增绑定");
    await 等待条件("!!window.__h.找弹窗('选择 DSH 对话')", 4000, "公开对话选择");
    await 等待条件("document.querySelectorAll('.wb-group-head').length === 4 && document.querySelectorAll('.wb-targets button').length === 6", 3000, "默认展开全部分组");

    const 初始组头 = await 组头摘要();
    assert.deepEqual(初始组头.map(x => x.name), ["同名工作区", "另一工作区", "同名工作区", "未分组"]);
    assert.deepEqual(初始组头.map(x => x.count), ["2", "1", "1", "2"]);
    assert.ok(初始组头.every(x => x.expanded === "true" && x.folder && x.chevron && x.controls), "组头含箭头、文件夹图标、名称、数量和折叠状态");
    assert.ok(初始组头.every(x => x.chevron !== ""));
    const 初始行 = await 行摘要();
    assert.deepEqual(初始行.map(x => x.short), ["aaaa0001", "aaaa0002", "bbbb0001", "cccc0001", "uuuu0001", "uuuu0002"]);
    assert.equal(初始行.filter(x => x.disabled).length, 2);
    assert.equal(初始行[3].note, "已绑定");
    assert.equal(初始行[5].note, "旧版队列仍在使用");
    assert.equal(await 求值("document.querySelectorAll('.wb-targets button:disabled').length"), 2);
    const 首行 = await 求值JSON("JSON.stringify((function () { var b = document.querySelector('.wb-targets button'); var st = b.querySelector('.wb-target-title'); var sp = b.querySelector('span'); return { label: b.getAttribute('aria-label'), titleAttr: st ? st.getAttribute('title') : null, tail: sp ? sp.innerText : '', tailClass: sp ? sp.className : '' }; })())");
    assert.ok(首行.label && 首行.label.includes("查看预览"), "可选行保留查看预览无障碍语义");
    assert.equal(首行.tail, "›", "可选行最右仅显示 › 箭头");
    assert.equal(首行.titleAttr, "同名对话", "标题完整名可查看");
    assert.equal(await 求值("Array.from(document.querySelectorAll('.wb-target-title')).some(function (e) { return e.getAttribute('title') && e.getAttribute('title').indexOf('未分组对话这是一个很长') === 0; })"), true);
    const 几何 = () => 求值JSON("JSON.stringify((function () { var d = document.querySelector('dialog[open]'), s = document.querySelector('input[aria-label=筛选对话]'), w = document.querySelector('.wb-workspaces'); if (!d || !s || !w) return null; var g = document.querySelector('.wb-group-name'), t = document.querySelector('.wb-target-title'), dr = d.getBoundingClientRect(), sr = s.getBoundingClientRect(); return { dialogTop: dr.top, dialogHeight: dr.height, searchTop: sr.top, searchHeight: sr.height, listHeight: w.getBoundingClientRect().height, titleIndent: g && t ? t.getBoundingClientRect().left - g.getBoundingClientRect().left : null }; })())");
    const 基准几何 = await 几何();
    assert.ok(基准几何 && Math.abs(基准几何.titleIndent) <= 4, "对话标题与组名文字左侧对齐或略右");
    assert.ok(基准几何.listHeight > 0);

    await 求值("document.querySelectorAll('.wb-group-head')[0].focus(); true");
    await 发("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, sid);
    await 发("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sid);
    await 等待条件("document.querySelectorAll('.wb-group-head')[0].getAttribute('aria-expanded') === 'false' && document.querySelectorAll('.wb-targets button').length === 4", 2000, "组头键盘折叠");
    assert.equal(await 求值("document.querySelectorAll('.wb-group-head')[0].hasAttribute('aria-controls')"), false, "折叠组头不留下无目标 aria-controls");
    assert.deepEqual((await 行摘要()).map(x => x.short), ["bbbb0001", "cccc0001", "uuuu0001", "uuuu0002"]);
    const 折叠几何 = await 几何();
    assert.ok(Math.abs(折叠几何.searchTop - 基准几何.searchTop) <= 1, "折叠不改变搜索框纵向位置");
    assert.ok(Math.abs(折叠几何.dialogTop - 基准几何.dialogTop) <= 1 && Math.abs(折叠几何.dialogHeight - 基准几何.dialogHeight) <= 1, "折叠不改变弹窗纵向位置和高度");

    await 筛选("同名工作区", 3, 2);
    assert.deepEqual((await 组头摘要()).map(x => x.name), ["同名工作区", "同名工作区"]);
    assert.deepEqual((await 组头摘要()).map(x => x.count), ["2", "1"]);
    assert.ok((await 组头摘要()).every(x => x.expanded === "true"), "搜索工作区自动展开所有命中组");
    assert.deepEqual((await 行摘要()).map(x => x.short), ["aaaa0001", "aaaa0002", "cccc0001"]);
    const 结果几何 = await 几何();
    assert.ok(Math.abs(结果几何.searchTop - 基准几何.searchTop) <= 1, "搜索有结果不改变搜索框纵向位置");
    assert.ok(Math.abs(结果几何.dialogTop - 基准几何.dialogTop) <= 1 && Math.abs(结果几何.dialogHeight - 基准几何.dialogHeight) <= 1, "搜索有结果不改变弹窗纵向位置和高度");
    assert.ok(Math.abs(结果几何.listHeight - 基准几何.listHeight) <= 1, "搜索有结果时列表可用高度稳定");

    await 求值("document.querySelectorAll('.wb-group-head')[0].focus(); true");
    await 发("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, sid);
    await 发("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sid);
    await 等待条件("document.querySelectorAll('.wb-group-head')[0].getAttribute('aria-expanded') === 'false' && document.querySelectorAll('.wb-targets button').length === 1", 2000, "搜索内组头可独立键盘折叠");
    assert.equal(await 求值("document.querySelectorAll('.wb-group-head')[0].hasAttribute('aria-controls')"), false, "搜索内折叠组头不保留 aria-controls");
    assert.deepEqual((await 行摘要()).map(x => x.short), ["cccc0001"]);
    const 搜索折叠几何 = await 几何();
    assert.ok(Math.abs(搜索折叠几何.searchTop - 基准几何.searchTop) <= 1, "搜索内折叠不改变搜索框纵向位置");

    await 筛选("同名对话", 2, 2);
    assert.deepEqual((await 组头摘要()).map(x => x.name), ["同名工作区", "另一工作区"]);
    assert.ok((await 组头摘要()).every(x => x.expanded === "true"), "换关键词自动展开新结果");
    assert.equal(await 求值("document.querySelectorAll('.wb-group-head')[0].hasAttribute('aria-controls')"), true);
    assert.deepEqual((await 行摘要()).map(x => x.short), ["aaaa0001", "bbbb0001"]);

    await 筛选("cccc", 1, 1);
    const 禁用筛选 = await 行摘要();
    assert.equal(禁用筛选[0].short, "cccc0001");
    assert.equal(禁用筛选[0].disabled, true);
    assert.ok(禁用筛选[0].note.includes("已绑定"));

    await 筛选("绝无匹配xyz", 0, 0);
    await 等待条件("document.querySelector('.wb-workspaces') && document.querySelector('.wb-workspaces').innerText.includes('没有匹配')", 2000, "无结果提示");
    const 无果几何 = await 几何();
    assert.ok(Math.abs(无果几何.searchTop - 基准几何.searchTop) <= 1, "搜索无结果不改变搜索框纵向位置");
    assert.ok(Math.abs(无果几何.dialogTop - 基准几何.dialogTop) <= 1 && Math.abs(无果几何.dialogHeight - 基准几何.dialogHeight) <= 1, "搜索无结果不改变弹窗纵向位置和高度");
    assert.ok(Math.abs(无果几何.listHeight - 基准几何.listHeight) <= 1, "搜索无结果时列表可用高度稳定");

    await 筛选("", 4, 4);
    const 清空后组头 = await 组头摘要();
    assert.equal(清空后组头[0].expanded, "false", "清空搜索恢复搜索前的折叠状态");
    assert.equal(await 求值("document.querySelectorAll('.wb-group-head')[0].hasAttribute('aria-controls')"), false, "清空后折叠组头不留下 aria-controls");
    assert.equal(清空后组头.slice(1).every(x => x.expanded === "true"), true);
    assert.deepEqual((await 行摘要()).map(x => x.short), ["bbbb0001", "cccc0001", "uuuu0001", "uuuu0002"]);
    const 清空几何 = await 几何();
    assert.ok(Math.abs(清空几何.searchTop - 基准几何.searchTop) <= 1, "清空搜索不改变搜索框纵向位置");
    assert.ok(Math.abs(清空几何.dialogTop - 基准几何.dialogTop) <= 1 && Math.abs(清空几何.dialogHeight - 基准几何.dialogHeight) <= 1, "清空搜索不改变弹窗纵向位置和高度");

    const 旧选择 = d.rows.find(x => x.sessionShort === "bbbb0001").choiceId;
    await 筛选("同名", 4, 3);
    await 点按钮("重新读取");
    await 等待条件("document.querySelector('input[aria-label=筛选对话]') && document.querySelector('input[aria-label=筛选对话]').value === '' && document.querySelectorAll('.wb-group-head').length === 4 && document.querySelectorAll('.wb-targets button').length === 6", 3000, "重读清空搜索和折叠");
    const 重读组头 = await 组头摘要();
    assert.equal(重读组头.every(x => x.expanded === "true"), true, "重读后分组重新默认展开");
    assert.notEqual(d.rows.find(x => x.sessionShort === "bbbb0001").choiceId, 旧选择, "重读后旧选择编号失效");

    const 宽 = (width, height) => 发("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sid);
    await 宽(320, 420);
    await 等待条件("document.querySelector('.wb-workspaces').scrollHeight > document.querySelector('.wb-workspaces').clientHeight", 3000, "窄屏列表可滚动");
    const 窄 = await 求值JSON("JSON.stringify((function () { var d = document.querySelector('dialog[open]'); var w = document.querySelector('.wb-workspaces'); var h = document.querySelector('.wb-group-head'); var b = document.querySelector('.wb-targets button'); var g = document.querySelector('.wb-group-name'); var t = document.querySelector('.wb-target-title'); var cs = getComputedStyle(w); return { docScroll: document.documentElement.scrollWidth, inner: window.innerWidth, dialogScroll: d.scrollWidth, dialogClient: d.clientWidth, overflowY: cs.overflowY, wsScroll: w.scrollHeight, wsClient: w.clientHeight, headScroll: h.scrollWidth, headClient: h.clientWidth, rowRight: b.getBoundingClientRect().right, dialogRight: d.getBoundingClientRect().right, narrowIndent: g && t ? t.getBoundingClientRect().left - g.getBoundingClientRect().left : null }; })())");
    assert.ok(窄.docScroll <= 窄.inner + 1, "窄屏页面不横向溢出");
    assert.ok(窄.dialogScroll <= 窄.dialogClient + 1, "窄屏弹窗不横向溢出");
    assert.ok(窄.overflowY === "auto" || 窄.overflowY === "scroll");
    assert.ok(窄.wsScroll > 窄.wsClient);
    assert.ok(窄.headScroll <= 窄.headClient + 1);
    assert.ok(窄.narrowIndent !== null && 窄.narrowIndent >= 0 && 窄.narrowIndent <= 4, "窄屏标题仍与组名文字左侧对齐或略右");
    assert.ok(窄.rowRight <= 窄.dialogRight + 1);
    await 发("Emulation.clearDeviceMetricsOverride", {}, sid);

    const 选择号 = d.rows.find(x => x.sessionShort === "bbbb0001").choiceId;
    await 求值("(function(){var b=Array.from(document.querySelectorAll('.wb-targets button')).find(function(x){var s=x.querySelector('small');return s&&s.innerText==='bbbb0001';});b.click();return !!b;})()");
    await 等待条件("!!document.querySelector('.wb-preview')", 3000, "进入公开预览");
    const 明细 = await 求值JSON("JSON.stringify(Array.from(document.querySelectorAll('dialog[open] dl dt')).map(function (dt) { var dd = dt.nextElementSibling; return [dt.innerText, dd ? dd.innerText : '']; }))");
    assert.deepEqual(明细.slice(0, 3), [["工作区", "另一工作区"], ["DSH 对话", "同名对话"], ["对话短号", "bbbb0001"]], "预览显示所点行的准确工作区、标题和短号");
    const 预览请求 = d.请求().filter(([op]) => op === "sessions/preview");
    assert.equal(预览请求.length, 1);
    assert.deepEqual(预览请求[0][1], { choiceId: 选择号, flow: "public" });
    const 预览正文 = JSON.stringify(预览请求[0][1]);
    assert.equal(预览正文.includes("另一工作区") || 预览正文.includes("同名工作区") || 预览正文.includes("ws-ui"), false, "不上传工作区分组数据");
    assert.ok(d.请求().every(([op]) => op === "sessions/list" || op === "sessions/preview"), "不增加请求");
    assert.equal(await 求值("localStorage.length"), 0);
    assert.equal(异常们.length, 0);
  } finally {
    await 发("Emulation.clearDeviceMetricsOverride", {}, sid);
  }
});

test("D6.2 侧栏摘要过期、隐藏恢复、失权与宿主切换清除并重新核实", async () => {
  {
    const id = "session-expire-0001";
    const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 1000 }]);
    await 打开裸页(d);
    await 挂载侧栏([{ id, title: "短期限绑定对话" }], { hoverId: id });
    await 等待条件("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]') !== null", 3000);
    const 前 = d.摘要调用;
    await 等待条件("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]') === null", 2500, "到期后本地移除标记");
    assert.equal(d.摘要调用, 前, "未到轮询时应由本地到期移除");
  }
  {
    const id = "session-hidden-0001";
    const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
    await 打开裸页(d);
    await 挂载侧栏([{ id, title: "隐藏恢复对话" }], { hoverId: id });
    await 等待条件("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]') !== null", 3000);
    assert.equal(d.摘要调用, 1);
    const 旧响应 = 侧栏响应(d, [{ sessionId: id, expiresAt: Date.now() + 600000 }])[1];
    let 已延迟 = false;
    d.摘要处理 = dd => {
      if (!已延迟) { 已延迟 = true; return [200, 旧响应, 350]; }
      return [200, 侧栏响应(dd, [])[1]];
    };
    await 求值("window.__harness.触发('connection/reset'); true");
    await 等待条件("!document.querySelector('[data-waybill-sidebar-mark]')", 2000, "宿主重置先清除旧标记");
    await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange')); true");
    await 睡(80);
    assert.equal(d.摘要调用, 2);
    await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});document.dispatchEvent(new Event('visibilitychange')); true");
    for (let i = 0; i < 100 && d.摘要调用 < 3; i++) await 睡(10);
    assert.equal(d.摘要调用, 3, "恢复可见后只发当前代次请求");
    await 睡(430);
    assert.equal(await 求值("!document.querySelector('[data-waybill-sidebar-mark]')"), true, "迟到旧响应不得恢复旧标记");
    await 求值("delete document.visibilityState; true");
    assert.equal(d.摘要调用, 3, "可见时摘要为空，不重复请求");
    d.摘要处理 = null;
    d.摘要项 = [{ sessionId: id, expiresAt: Date.now() + 600000 }];
    await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
    await 等待条件("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]') !== null", 4000, "恢复后重新核实显示");
    assert.equal(d.摘要调用, 4);
  }
  {
    const id = "session-403-0001";
    const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
    await 打开裸页(d);
    await 挂载侧栏([{ id, title: "失权对话" }], { hoverId: id });
    await 等待条件("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]') !== null", 3000);
    d.摘要处理 = () => [403, { error: { code: "forbidden", message: "无权" } }];
    await 求值("window.__harness.触发('connection/reset'); true");
    await 等待条件("!document.querySelector('[data-waybill-sidebar-mark]')", 3000, "失权清除旧标记");
    d.摘要处理 = null;
    await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
    await 等待条件("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]') !== null", 4000, "权限恢复后重新核实");
  }
  {
    const id1 = "session-host-aaaa", id2 = "session-host-bbbb";
    const d = 侧栏样本([{ sessionId: id1, expiresAt: Date.now() + 600000 }]);
    await 打开裸页(d);
    await 挂载侧栏([{ id: id1, title: "旧宿主绑定" }, { id: id2, title: "新宿主对话" }], { hoverId: id1 });
    await 等待条件("document.querySelector('[data-demo-row=\"" + id1 + "\"] [data-waybill-sidebar-mark]') !== null", 3000);
    d.摘要项 = [{ sessionId: id2, expiresAt: Date.now() + 600000 }];
    await 求值("window.__harness.触发('connection/reset'); true");
    await 等待条件("document.querySelector('[data-demo-row=\"" + id1 + "\"] [data-waybill-sidebar-mark]') === null && document.querySelector('[data-demo-row=\"" + id2 + "\"] [data-waybill-sidebar-mark]') !== null", 4000, "切换宿主后标记更新");
    assert.equal(d.摘要调用, 2);
  }
});

test("D6.2 默认入口不支持摘要时不轮询，卸载与迟到响应移除标记", async () => {
  {
    const d = 侧栏样本([]);
    d.摘要处理 = () => [405, { error: { code: "method_not_allowed", message: "只支持 POST" } }];
    await 打开裸页(d);
    await 挂载侧栏([{ id: "session-default-1", title: "默认只读对话" }, { id: "session-default-2", title: "另一对话" }]);
    for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
    assert.equal(d.摘要调用, 1);
    await 睡(200);
    assert.equal(await 求值("document.querySelectorAll('[data-waybill-sidebar-mark]').length"), 0);
    assert.equal(await 求值("document.querySelectorAll('.demo-session-row').length"), 2, "原侧栏行保持可用");
    await 睡(5300);
    assert.equal(d.摘要调用, 1, "默认只读入口不支持摘要时不得继续轮询");
    await 求值("Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange')); true");
    await 求值("delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); true");
    await 睡(120);
    assert.equal(d.摘要调用, 1, "不支持时隐藏恢复也不反复重试");
    assert.equal(异常们.length, 0);
  }
  {
    const id = "session-dispose-0001";
    const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
    await 打开裸页(d);
    await 挂载侧栏([{ id, title: "卸载对话" }], { hoverId: id });
    await 等待条件("document.querySelector('[data-demo-row=\"" + id + "\"] [data-waybill-sidebar-mark]') !== null", 3000);
    const 旧 = 侧栏响应(d, [{ sessionId: id, expiresAt: Date.now() + 600000 }])[1];
    d.摘要处理 = () => [200, 旧, 350];
    await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
    for (let i = 0; i < 80 && d.摘要调用 < 2; i++) await 睡(10);
    assert.equal(d.摘要调用, 2);
    await 求值("window.__harness.清理插件(); true");
    await 等待条件("!document.querySelector('[data-waybill-sidebar-mark]')", 2000, "卸载后清除标记");
    await 睡(430);
    assert.equal(await 求值("!document.querySelector('[data-waybill-sidebar-mark]')"), true, "卸载后迟到响应不得恢复标记");
    await 睡(5200);
    assert.equal(d.摘要调用, 2, "卸载后停止轮询");
    assert.equal(await 求值("document.querySelectorAll('.demo-session-row').length"), 1, "宿主行不被卸载");
    await 求值("window.__harness.卸载侧栏(); true");
  }
});

test("D6.2 返修：连续正常刷新与单条到期不使有效标记和悬浮说明闪烁", async () => {
  {
    const a = "session-steady-0001";
    const d = 侧栏样本([{ sessionId: a, expiresAt: Date.now() + 600000 }]);
    await 打开裸页(d);
    await 挂载侧栏([{ id: a, title: "持续连接对话", time: "18:10", pinned: true }], { hoverId: a });
    await 等待条件("!!document.querySelector('[data-waybill-sidebar-mark]') && !!document.querySelector('[data-waybill-sidebar-hover]')", 4000);
    assert.equal(d.摘要调用, 1);
    await 求值("(function(){ window.__闪={标记移除:0,悬浮移除:0,采样:[]}; function 含(n,sel){ return n && n.nodeType===1 && (n.matches(sel) || !!n.querySelector(sel)); } window.__闪观察=new MutationObserver(function(ms){ for (var i=0;i<ms.length;i++) for (var j=0;j<ms[i].removedNodes.length;j++){ var n=ms[i].removedNodes[j]; if (含(n,'[data-waybill-sidebar-mark]')) window.__闪.标记移除++; if (含(n,'[data-waybill-sidebar-hover]')) window.__闪.悬浮移除++; } }); window.__闪观察.observe(document.querySelector('.demo-sidebar'),{childList:true,subtree:true}); window.__闪计时=setInterval(function(){ var m=document.querySelector('[data-waybill-sidebar-mark]'); var h=document.querySelector('[data-waybill-sidebar-hover]'); var t=document.querySelector('.demo-time'); window.__闪.采样.push({标记:!!m,悬浮:!!h,时间左:t?t.getBoundingClientRect().left:null}); },4); })()");
    for (let 轮 = 0; 轮 < 2; 轮++) {
      const 前 = d.摘要调用;
      await 求值("document.dispatchEvent(new Event('visibilitychange')); true");
      for (let i = 0; i < 100 && d.摘要调用 <= 前; i++) await 睡(10);
      assert.equal(d.摘要调用, 前 + 1);
      await 睡(140);
    }
    const 结果 = await 求值JSON("JSON.stringify((function(){ window.__闪观察.disconnect(); clearInterval(window.__闪计时); return window.__闪; })())");
    assert.equal(d.摘要调用, 3);
    assert.equal(结果.标记移除, 0, "正常刷新不得移除有效图标");
    assert.equal(结果.悬浮移除, 0, "正常刷新不得移除有效悬浮说明");
    assert.ok(结果.采样.length > 5);
    const 左 = 结果.采样[0].时间左;
    assert.ok(结果.采样.every(x => x.标记 && x.悬浮 && x.时间左 === 左), "刷新期间图标、悬浮说明和时间位置应连续");
  }
  {
    const 甲 = "session-expire-one", 乙 = "session-remain-two";
    const d = 侧栏样本([{ sessionId: 甲, expiresAt: Date.now() + 1200 }, { sessionId: 乙, expiresAt: Date.now() + 600000 }]);
    await 打开裸页(d);
    await 挂载侧栏([{ id: 甲, title: "即将到期对话", time: "18:11" }, { id: 乙, title: "持续有效对话", time: "18:12", pinned: true }], { hoverId: 乙 });
    await 等待条件("document.querySelectorAll('[data-waybill-sidebar-mark]').length === 2 && !!document.querySelector('[data-waybill-sidebar-hover]')", 4000);
    await 求值("(function(){ window.__剩={标记移除:0,悬浮移除:0,采样:[]}; function 含(n,sel){ return n && n.nodeType===1 && (n.matches(sel) || !!n.querySelector(sel)); } window.__剩标记=new MutationObserver(function(ms){ for (var i=0;i<ms.length;i++) for (var j=0;j<ms[i].removedNodes.length;j++) if (含(ms[i].removedNodes[j],'[data-waybill-sidebar-mark]')) window.__剩.标记移除++; }); window.__剩悬浮=new MutationObserver(function(ms){ for (var i=0;i<ms.length;i++) for (var j=0;j<ms[i].removedNodes.length;j++) if (含(ms[i].removedNodes[j],'[data-waybill-sidebar-hover]')) window.__剩.悬浮移除++; }); window.__剩标记.observe(document.querySelector('[data-demo-row=\"" + 乙 + "\"]'),{childList:true,subtree:true}); window.__剩悬浮.observe(document.querySelector('.demo-hover-card'),{childList:true,subtree:true}); window.__剩计时=setInterval(function(){ var row=document.querySelector('[data-demo-row=\"" + 乙 + "\"]'); var m=row && row.querySelector('[data-waybill-sidebar-mark]'); var h=document.querySelector('[data-waybill-sidebar-hover]'); var t=row && row.querySelector('.demo-time'); window.__剩.采样.push({标记:!!m,悬浮:!!h,时间左:t?t.getBoundingClientRect().left:null}); },4); })()");
    const 前 = d.摘要调用;
    await 等待条件("document.querySelector('[data-demo-row=\"" + 甲 + "\"] [data-waybill-sidebar-mark]') === null", 3000, "单条到期移除");
    await 睡(140);
    assert.equal(await 求值("!!document.querySelector('[data-demo-row=\"" + 乙 + "\"] [data-waybill-sidebar-mark]')"), true, "另一条仍显示");
    assert.equal(await 求值("!!document.querySelector('[data-waybill-sidebar-hover]')"), true);
    const 结果 = await 求值JSON("JSON.stringify((function(){ window.__剩标记.disconnect(); window.__剩悬浮.disconnect(); clearInterval(window.__剩计时); return window.__剩; })())");
    assert.equal(结果.标记移除, 0, "单条到期不得移除另一条的图标");
    assert.equal(结果.悬浮移除, 0, "单条到期不得移除另一条的悬浮说明");
    assert.ok(结果.采样.length > 5);
    assert.ok(结果.采样.every(x => x.标记 && x.悬浮 && x.时间左 === 结果.采样[0].时间左));
    assert.equal(d.摘要调用, 前, "本地到期无需额外请求");
  }
});

test("D6.2 返修：404/405 不支持状态跨卸载重挂保留，宿主重置和插件重载后可重新探测", async () => {
  for (const 状态码 of [404, 405]) {
    const id = "session-unsupported-" + 状态码;
    const d = 侧栏样本([{ sessionId: id, expiresAt: Date.now() + 600000 }]);
    d.摘要处理 = () => [状态码, { error: { code: 状态码 === 404 ? "not_found" : "method_not_allowed" } }];
    await 打开裸页(d);
    for (let 轮 = 0; 轮 < 4; 轮++) {
      await 挂载侧栏([{ id, title: "不支持摘要对话" }]);
      if (轮 === 0) {
        for (let i = 0; i < 100 && d.摘要调用 < 1; i++) await 睡(10);
      } else {
        await 睡(100);
      }
      assert.equal(d.摘要调用, 1, 状态码 + " 第 " + (轮 + 1) + " 次挂载不应重复探测");
      assert.equal(await 求值("document.querySelectorAll('[data-waybill-sidebar-mark]').length"), 0);
      await 求值("window.__harness.卸载侧栏(); true");
      await 睡(50);
    }
    d.摘要处理 = null;
    await 求值("window.__harness.触发('connection/reset'); true");
    await 睡(80);
    assert.equal(d.摘要调用, 1, "无人订阅时宿主重置不应立即请求");
    await 挂载侧栏([{ id, title: "重置后重新核实" }]);
    for (let i = 0; i < 100 && d.摘要调用 < 2; i++) await 睡(10);
    assert.equal(d.摘要调用, 2, "宿主重置后应允许再次探测");
    await 等待条件("document.querySelectorAll('[data-waybill-sidebar-mark]').length === 1", 3000);
    await 求值("window.__harness.卸载侧栏(); true");
    await 睡(50);
    d.摘要处理 = () => [状态码, { error: { code: 状态码 === 404 ? "not_found" : "method_not_allowed" } }];
    await 打开裸页(d);
    await 挂载侧栏([{ id, title: "插件重载后探测" }]);
    for (let i = 0; i < 100 && d.摘要调用 < 3; i++) await 睡(10);
    assert.equal(d.摘要调用, 3, "插件重新加载应允许重新探测一次");
    assert.equal(await 求值("document.querySelectorAll('[data-waybill-sidebar-mark]').length"), 0);
    await 求值("window.__harness.卸载侧栏(); true");
    await 睡(50);
  }
});


test("UI2 精简主页面：停用旧配置、空态、正常动态与混合态在 690px、窄屏及深浅主题下", async () => {
  const 设宽 = async (宽, 高 = 900) => {
    await 发("Emulation.setDeviceMetricsOverride", { width: 宽, height: 高, deviceScaleFactor: 1, mobile: false }, sid);
    await 等待条件("window.innerWidth === " + 宽, 2000, "视口宽度 " + 宽);
    await 求值("new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(function(){r(true);});});})");
  };
  const 图 = {};
  try {
    await 设宽(714);
    const 停用 = 条目("waybill-a", 甲配置, { disabled: true });
    const 异常 = 条目("waybill-b", 乙配置, { fiberState: 3 });
    // 1) 仅有停用旧配置：主列表为空，旧版默认折叠，停用条目中性灰且无“需要处理”
    await 打开页({ 条目们: [停用] });
    await 等待列表();
    const 旧文本 = await 页面文本();
    assert.match(旧文本, /当前入口不支持首次设置/);
    assert.ok(!旧文本.includes("需要处理"));
    assert.equal(await 求值("document.querySelectorAll('.wb-tabs,.wb-count').length"), 0);
    assert.equal(await 求值("document.querySelector('details.wb-legacy').open"), false);
    assert.equal(await 求值("document.querySelectorAll('.wb-header button').length"), 2, "只读页头仅保留刷新与使用说明");
    assert.equal(await 求值("[...document.querySelectorAll('.wb-header button')].some(function(b){return b.textContent.includes('新增绑定');})"), false);
    const 停用布局 = await 求值JSON("JSON.stringify((function(){var r=document.querySelector('.wb-root').getBoundingClientRect();var h=document.querySelector('.wb-header h1').getBoundingClientRect();var a=document.querySelector('.wb-actions').getBoundingClientRect();return {rootWidth:r.width,innerWidth:innerWidth,overflow:document.documentElement.scrollWidth>innerWidth+1,sameRow:a.top<h.bottom&&a.bottom>h.top};})())");
    assert.ok(停用布局.rootWidth >= 680 && 停用布局.rootWidth <= 700, "内容宽度应约 690px：" + 停用布局.rootWidth);
    assert.equal(停用布局.overflow, false);
    assert.equal(停用布局.sameRow, true, "标题与操作应尽量同行");
    图.停用旧配置 = await 截图("UI2-disabled-legacy-690-light.png");
    await 打开旧版区();
    const 停用行 = await 求值JSON("JSON.stringify((function(){var tr=window.__h.行('waybill-a');return {text:tr.innerText,disabled:tr.getAttribute('data-legacy-disabled'),off:!!tr.querySelector('.wb-badge.wb-off'),ops:tr.querySelectorAll('button:not(.wb-title-btn)').length};})())");
    assert.ok(停用行.text.includes("已停用"));
    assert.ok(!停用行.text.includes("需要处理"));
    assert.equal(停用行.disabled, "true");
    assert.equal(停用行.off, true);
    assert.equal(停用行.ops, 0);
    图.停用旧配置展开 = await 截图("UI2-disabled-legacy-open-690-light.png");
    const 位置 = await 求值JSON("JSON.stringify(document.querySelector('tr[data-waybill-id] td:last-child').getBoundingClientRect())");
    await 鼠标点击(位置.left + 5, 位置.top + 5);
    await 等待条件("!!document.querySelector('dialog[open] .wb-advanced')");
    const 详情 = await 求值("document.querySelector('dialog').innerText");
    assert.match(详情, /如何移除/);
    assert.doesNotMatch(详情, /已限制|需要处理|绑定 ID|复制接入信息/);
    assert.equal(await 求值("document.querySelectorAll('dialog button[aria-label=关闭]').length"), 1);
    assert.equal(await 求值("getComputedStyle(document.querySelector('dialog'),'::backdrop').backgroundColor"), "rgba(0, 0, 0, 0.48)");
    图.停用详情 = await 截图("UI2-disabled-detail-690-light.png");
    const 框 = await 求值JSON("JSON.stringify(document.querySelector('dialog').getBoundingClientRect())");
    await 鼠标点击(框.left + 10, 框.top + 12);
    assert.equal(await 求值("!!document.querySelector('dialog[open]')"), true, "内边距点击应保留详情");
    await 鼠标点击(10, 12);
    await 等待条件("!document.querySelector('dialog') && document.activeElement === document.querySelector('tr[data-waybill-id] .wb-title-btn')");
    assert.equal(await 求值("document.querySelector('details.wb-legacy').open"), true);
    // 2) 空列表：简洁空态，不把旧配置计入绑定
    await 打开页({ 条目们: [] });
    await 等待条件("document.querySelector('.wb-empty') && document.querySelector('.wb-empty').innerText.includes('尚未启用动态绑定')", 4000);
    assert.equal(await 求值("!!document.querySelector('details.wb-legacy')"), false);
    assert.match(await 页面文本(), /当前入口不支持首次设置/);
    图.空列表 = await 截图("UI2-empty-690-light.png");
    // 3) 只有四列，点击行进入详情，再单独确认授权变更。
    const 动态 = 换绑样本();
    await 打开页({ 动态, 条目们: [] });
    await 等待条件("document.querySelectorAll('tr[data-binding-status=bound]').length === 2");
    const 表头 = await 求值JSON("JSON.stringify(Array.from(document.querySelectorAll('.wb-table thead th')).map(function(x){return x.textContent.trim();}))");
    assert.deepEqual(表头, ["DSH 对话", "绑定状态", "接入方", "调用次数"]);
    assert.equal(await 求值("!!document.querySelector('tbody button:not(.wb-title-btn),tbody details')"), false);
    const 布局 = await 求值JSON("JSON.stringify((function(){var root=document.querySelector('.wb-root').getBoundingClientRect();var h=document.querySelector('.wb-header h1').getBoundingClientRect();var a=document.querySelector('.wb-actions').getBoundingClientRect();var ths=Array.from(document.querySelectorAll('.wb-table thead th'));return {rootWidth:root.width,overflow:document.documentElement.scrollWidth>innerWidth+1,sameRow:a.top<h.bottom&&a.bottom>h.top,ths:ths.map(function(th){var cs=getComputedStyle(th);return {text:th.textContent.trim(),nowrap:cs.whiteSpace==='nowrap',fits:th.scrollWidth<=th.clientWidth+1,height:th.getBoundingClientRect().height};})};})())");
    assert.ok(布局.rootWidth >= 680 && 布局.rootWidth <= 700);
    assert.equal(布局.overflow, false);
    assert.equal(布局.sameRow, true);
    for (const th of 布局.ths) {
      assert.equal(th.nowrap, true, th.text + " 列头不应折行");
      assert.equal(th.fits, true, th.text + " 列头不得被挤压截断");
      assert.ok(th.height <= 32, th.text + " 列头应为单行");
    }
    图.动态绑定 = await 截图("UI2-dynamic-690-light.png");
    await 求值("document.querySelector('tr[data-binding-status=bound] td:nth-child(2)').click()");
    await 等待条件("!!window.__h.找弹窗('绑定权限')");
    assert.deepEqual(await 求值JSON("JSON.stringify([...document.querySelectorAll('dialog button')].map(b=>b.getAttribute('aria-label')||b.innerText))"), ["关闭", "换绑", "解绑"]);
    图.绑定详情 = await 截图("UI2-grant-690-light.png");
    await 点按钮("换绑", "document.querySelector('dialog')");
    await 等待条件("!!window.__h.找弹窗('确认换绑')", 3000);
    await 鼠标点击(10, 12);
    assert.deepEqual(动态.请求(), []);
    await 等待条件("!document.querySelector('dialog')", 3000);
    // 4) 混合态：动态列表数量不含旧配置；旧配置折叠在底部，含停用与真实异常；深色与窄屏
    await 打开页({ 动态, 条目们: [停用, 异常] });
    await 等待条件("document.querySelectorAll('tr[data-binding-status=bound]').length === 2");
    assert.deepEqual(await 求值JSON("JSON.stringify(Array.from(document.querySelectorAll('.wb-tabs .wb-count')).map(function(x){return x.textContent.trim();}))"), ["2", "2", "0"], "旧配置不得计入动态绑定数量");
    assert.equal(await 求值("document.querySelector('details.wb-legacy').open"), false);
    assert.match(await 求值("document.querySelector('details.wb-legacy summary').innerText"), /旧版文件队列配置（2）/);
    assert.ok(!(await 页面文本()).includes("需要处理"), "旧配置折叠时不得常驻异常提示");
    图.混合浅色 = await 截图("UI2-mixed-690-light.png");
    await 求值("document.body.setAttribute('data-ds-dark-theme','1'); true");
    await 睡(120);
    const 深色卡 = await 求值("getComputedStyle(document.querySelector('.wb-box')).backgroundColor");
    await 求值("document.querySelector('details.wb-legacy').open=true; true");
    const 异常文本 = await 求值("document.querySelector('details.wb-legacy').innerText");
    assert.ok(异常文本.includes("已停用") && !异常文本.includes("需要处理：条目已停用"));
    assert.ok(异常文本.includes("需要处理：条目启动失败或已卸载"));
    图.混合深色 = await 截图("UI2-mixed-690-dark.png");
    await 求值("document.querySelector('tr[data-legacy-disabled=true] .wb-title-btn').focus()");
    for (const type of ["keyDown", "keyUp"]) await 发("Input.dispatchKeyEvent", { type, key: " ", code: "Space", text: type === "keyDown" ? " " : "", windowsVirtualKeyCode: 32 }, sid);
    await 等待条件("!!document.querySelector('dialog[open] .wb-advanced')");
    图.停用详情深色 = await 截图("UI2-disabled-detail-690-dark.png");
    await 点按钮("关闭", "document.querySelector('dialog')");
    await 等待条件("!document.querySelector('dialog')");
    await 求值("document.querySelector('details.wb-legacy').open=false; document.body.removeAttribute('data-ds-dark-theme'); true");
    await 睡(120);
    await 设宽(480);
    const 窄布局 = await 求值JSON("JSON.stringify((function(){var root=document.querySelector('.wb-root').getBoundingClientRect();var thead=document.querySelector('.wb-table thead');return {rootWidth:root.width,overflow:document.documentElement.scrollWidth>innerWidth+1,theadDisplay:getComputedStyle(thead).display};})())");
    assert.ok(窄布局.rootWidth <= 480);
    assert.equal(窄布局.overflow, false);
    assert.equal(窄布局.theadDisplay, "none");
    图.窄屏混合 = await 截图("UI2-mixed-480-light.png");
    console.log("UI2_SCREENSHOTS=" + JSON.stringify(图));
    assert.equal(异常们.length, 0);
  } finally {
    await 求值("document.body.removeAttribute('data-ds-dark-theme'); true").catch(() => {});
    await 发("Emulation.clearDeviceMetricsOverride", {}, sid);
  }
});

test("派单09.2 旧任务预览区分正常与用户中断并严格拒绝畸形", async () => {
  const d = 直选样本(), choiceId = crypto.randomUUID(), reviewId = crypto.randomUUID();
  const 摘要 = { title: "中断旧单", sessionShort: "aaaaaaaa" };
  let 模式 = "正常", 确认次数 = 0;
  d.待核查 = true;
  d.cleanup = op => {
    if (op === "list") return [200, { ok: true, items: [{ choiceId, ...摘要 }] }];
    if (op === "preview") {
      if (模式 === "正常") return [200, { ok: true, reviewId, ...摘要, turn: 12 }];
      if (模式 === "中断") return [200, { ok: true, reviewId, ...摘要, turn: 12, userAborted: true }];
      if (模式 === "false") return [200, { ok: true, reviewId, ...摘要, turn: 12, userAborted: false }];
      if (模式 === "未知字段") return [200, { ok: true, reviewId, ...摘要, turn: 12, extra: 1 }];
      if (模式 === "附加字段") return [200, { ok: true, reviewId, ...摘要, turn: 12, userAborted: true, extra: 1 }];
      if (模式 === "错行") return [200, { ok: true, reviewId, ...摘要, sessionShort: "bbbbbbbb", turn: 12 }];
      if (模式 === "非布尔") return [200, { ok: true, reviewId, ...摘要, turn: 12, userAborted: 1 }];
    }
    if (op === "confirm") {
      确认次数++;
      d.待核查 = false;
      return [200, { ok: true, released: true }];
    }
  };
  await 打开页({ 动态: d, 条目们: [] });
  const 等字 = s => 等待条件("document.querySelector('.wb-root')?.innerText.includes(" + JSON.stringify(s) + ")");
  await 等字("核查旧任务");
  async function 预览() {
    await 点按钮("核查旧任务");
    await 等字("中断旧单 · aaaaaaaa");
    await 点按钮("中断旧单 · aaaaaaaa");
  }
  await 预览();
  await 等字("第 12 轮已结束");
  assert.match(await 页面文本(), /仍有效的绑定可继续使用/);
  assert.doesNotMatch(await 页面文本(), /已由用户中断/);
  await 点按钮("取消核查");
  await 等字("仍有对话待核查");
  for (const 坏 of ["false", "未知字段", "附加字段", "错行", "非布尔"]) {
    模式 = 坏;
    await 预览();
    await 等字("暂时无法核实");
    assert.doesNotMatch(await 页面文本(), /确认释放占位/);
    await 点按钮("取消核查");
    await 等字("仍有对话待核查");
  }
  assert.equal(确认次数, 0);
  模式 = "中断";
  await 预览();
  await 等字("第 12 轮已由用户中断");
  const 文本 = await 页面文本();
  assert.match(文本, /结果未确认/);
  assert.match(文本, /只释放旧占位/);
  assert.match(文本, /不会恢复已撤销的授权/);
  assert.match(文本, /不会重发任务/);
  assert.match(文本, /确认释放占位/);
  await 点按钮("确认释放占位");
  await 等字("旧占位已释放");
  assert.equal(确认次数, 1);
  assert.deepEqual(d.请求().filter(([op]) => op === "cleanup/confirm"),
    [["cleanup/confirm", { reviewId, confirmed: true }]]);
  assert.deepEqual(异常们, []);
});
