window.__ModuleLoader__.load({
  id: "dsh-waybill",
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    var ReactMod = require("react");
    var React = ReactMod && ReactMod.createElement ? ReactMod : (ReactMod && ReactMod.default ? ReactMod.default : ReactMod);
    var h = React.createElement;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useRef = React.useRef;
    var useLayoutEffect = React.useLayoutEffect || React.useEffect;

    var API_总览 = "/api/waybill/v1/overview";
    var API_绑定 = "/api/waybill/v1/bindings/";
    var 轮询毫秒 = 5000;
    var 请求超时毫秒 = 5000;

    var 接入检查指令 = "请只离线检查 Waybill 的 Windows 分次调用条件，不申请绑定。仅用当前调用环境已核准的本机 Python 和 PowerShell。若 DSH_WAYBILL_CLIENT 未指向可信配套脚本绝对路径，停止。\n先运行 python -I -B \"$env:DSH_WAYBILL_CLIENT\" help --json\n仅当帮助成功且 checkAvailable 为 true 时，再运行 python -I -B \"$env:DSH_WAYBILL_CLIENT\" check --json\n如果受信启动器已明确提供本对话的客户端公开编号，可在检查命令末尾追加 --client-id 和该编号。不要搜索编号、读取凭据或对话、联网、登记、派单或修改配置。\n简报脚本入口、端口配置、身份准备、输入通道与下一步。登记文件存在不代表身份有效，管道不代表来源可信。服务和协议以另行握手为准。未知项写未知，不输出路径、端口、编号或凭据。";
    var 握手指令 = "请只检查 Waybill，使用已核准的本机 Python 和 PowerShell。仅当 DSH_WAYBILL_CLIENT 已指向可信的配套脚本绝对路径时，才执行以下检查。\n先运行 python -I -B \"$env:DSH_WAYBILL_CLIENT\" help --json\n仅当帮助成功且 handshakeAvailable 为 true 时，再运行一次 python -I -B \"$env:DSH_WAYBILL_CLIENT\" handshake --json\n入口缺失、版本不支持或检查失败就停止。不要搜索安装、读取项目或对话、使用授权、申请绑定、派单、安装软件或修改配置。\n简短说明客户端是否可用、插件是否可达、协议是否兼容及下一步。未知项请标明未知，不要输出路径、端口或凭据。";

    function 是对象(x) { return !!x && typeof x === "object" && !Array.isArray(x); }

    function 旧版已停用(行) {
      return !!行 && 行.bindingStatus === "legacy-queue" &&
        (行.reasonCode === "entry-disabled" || (行.diagnostic && 行.diagnostic.code === "entry-disabled"));
    }

    function 绑定状态信息(行或状态) {
      var bindingStatus = typeof 行或状态 === "string" ? 行或状态 : 行或状态 && 行或状态.bindingStatus;
      if (bindingStatus === "legacy-queue") {
        if (typeof 行或状态 === "object" && 旧版已停用(行或状态)) return { label: "已停用", tone: "off" };
        return { label: "旧版文件队列", tone: "warn" };
      }
      if (bindingStatus === "bound") return { label: "已绑定", tone: "ok" };
      if (bindingStatus === "pending") return { label: "待绑定", tone: "warn" };
      return { label: String(bindingStatus || "未知状态"), tone: "off" };
    }

    function 错误标题(kind) {
      if (kind === "auth" || kind === "forbidden") return "权限不足";
      if (kind === "host-unavailable") return "宿主不可用";
      if (kind === "invalid-response") return "返回格式异常";
      return "加载失败";
    }

    function 时间文本(时间戳) {
      if (!时间戳) return "—";
      try {
        var d = new Date(时间戳);
        if (isNaN(d.getTime())) return "—";
        return d.toLocaleTimeString("zh-CN", { hour12: false });
      } catch (e) { return "—"; }
    }

    function 接入信息文本(绑定) {
      var 取 = function (值, 缺省) { return typeof 值 === "string" && 值.length > 0 ? 值 : 缺省; };
      return [
        "绑定 ID：" + 取(绑定.id, "（无）"),
        "队列：" + 取(绑定.queueDir, "（未配置）"),
        "工作树：" + 取(绑定.worktree, "（未配置）"),
        "分支：" + 取(绑定.expectedBranch, "（未指定）"),
      ].join("\n");
    }

    function 备用复制(文本, 可继续) {
      if (typeof 可继续 === "function" && !可继续()) return false;
      try {
        var 旧焦点 = document.activeElement;
        var ta = document.createElement("textarea");
        ta.value = 文本;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.top = "-1000px";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        if (typeof 可继续 === "function" && !可继续()) {
          try { ta.remove(); } catch (e0) {}
          return false;
        }
        var 成 = false;
        try { 成 = document.execCommand("copy"); } catch (e) { 成 = false; }
        ta.remove();
        try { if (旧焦点 && typeof 旧焦点.focus === "function") 旧焦点.focus(); } catch (e) {}
        return 成;
      } catch (e) { return false; }
    }

    function 复制文本(文本, 可继续) {
      var 允许 = typeof 可继续 === "function" ? 可继续 : function () { return true; };
      if (!允许()) return Promise.resolve(false);
      return Promise.resolve().then(function () {
        if (!允许()) return false;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          var 写入;
          try { 写入 = navigator.clipboard.writeText(文本); } catch (e) { 写入 = Promise.reject(e); }
          return Promise.resolve(写入).then(function () { return true; }, function () {
            if (!允许()) return false;
            return 备用复制(文本, 允许);
          });
        }
        return 备用复制(文本, 允许);
      });
    }

    function 错误从响应(状态码, 数据, 是否详情) {
      var 代码 = 数据 && 数据.error && 数据.error.code;
      var 消息 = 数据 && 数据.error && 数据.error.message;
      if (状态码 === 401) return { kind: "auth", code: 代码 || "unauthenticated", text: "未认证：请使用已登录 DSH 的浏览器打开设置页。" };
      if (状态码 === 403) return { kind: "forbidden", code: 代码 || "forbidden", text: "权限不足。请在本机以 DSH 所有者身份打开。" };
      if (状态码 === 404 && 是否详情 && 代码 === "binding_not_found") return { kind: "binding-not-found", code: 代码, text: "未找到该绑定（可能已被移除），请刷新列表。" };
      if (状态码 === 404) return { kind: "host-unavailable", code: 代码 || "not_found", text: "管理入口不可用：可能未在 profile bundles 启用 dsh-waybill，或管理条目被停用。" };
      if (状态码 === 409 && 代码 === "binding_ambiguous") return { kind: "binding-ambiguous", code: 代码, text: "存在多个同 ID 的配置条目，无法确定目标。" };
      if (状态码 === 503) return { kind: "host-unavailable", code: 代码 || "host_unavailable", text: "宿主管理服务不可用" + (消息 ? "：" + 消息 : "。") };
      return { kind: "load-failed", code: 代码 || ("http_" + 状态码), text: 消息 || ("请求失败（HTTP " + 状态码 + "）。") };
    }

    function 拉JSON(地址, signal, 是否详情, 正文, 时限 = 请求超时毫秒) {
      var 控 = new AbortController();
      var 外部中止 = false;
      var 已超时 = false;
      var 定时 = null;
      var 取消监听 = null;
      function 清() {
        if (定时) { clearTimeout(定时); 定时 = null; }
        if (signal && 取消监听) {
          try { signal.removeEventListener("abort", 取消监听); } catch (e) {}
          取消监听 = null;
        }
      }
      function 停内部() { try { 控.abort(); } catch (e) {} }
      function 收尾(结果) { 清(); return 结果; }
      function 中止或超时() {
        if (外部中止) return 收尾({ ok: false, aborted: true });
        if (已超时) return 收尾({ ok: false, error: { kind: "load-failed", code: "timeout", text: "请求超时：等待宿主响应超时，请重试。" } });
        return null;
      }
      function 取消正文(res) {
        try {
          if (res && res.body && typeof res.body.cancel === "function") {
            var 取消 = res.body.cancel();
            if (取消 && typeof 取消.catch === "function") 取消.catch(function () {});
          }
        } catch (e) {}
      }
      if (signal) {
        if (signal.aborted) { 外部中止 = true; 停内部(); }
        else {
          取消监听 = function () { 外部中止 = true; 停内部(); };
          try { signal.addEventListener("abort", 取消监听, { once: true }); } catch (e) { 取消监听 = null; }
        }
      }
      if (外部中止) return Promise.resolve(收尾({ ok: false, aborted: true }));
      定时 = setTimeout(function () { 定时 = null; 已超时 = true; 停内部(); }, 时限);
      var 请求;
      try {
        请求 = fetch(地址, {
          method: 正文 ? "POST" : "GET",
          mode: "same-origin",
          redirect: "error",
          credentials: "same-origin",
          cache: "no-store",
          headers: 正文 ? { "Accept": "application/json", "Content-Type": "application/json", "X-Waybill-Panel": "1" } : { "Accept": "application/json" },
          body: 正文 ? JSON.stringify(正文) : undefined,
          signal: 控.signal,
        });
      } catch (e) {
        请求 = Promise.reject(e);
      }
      return Promise.resolve(请求).then(function (res) {
        var 早停 = 中止或超时();
        if (早停) { 取消正文(res); return 早停; }
        if (res.status === 401 || res.status === 403) {
          取消正文(res);
          return 收尾({ ok: false, status: res.status, error: 错误从响应(res.status, null, 是否详情) });
        }
        var 读;
        try { 读 = res.text(); } catch (e) { 读 = Promise.reject(e); }
        return Promise.resolve(读).then(function (文本) {
          var 中途 = 中止或超时();
          if (中途) return 中途;
          var 数据 = null;
          try { 数据 = 文本 ? JSON.parse(文本) : null; } catch (e) { 数据 = null; }
          if (!res.ok) {
            var 原始错误码 = 是对象(数据) && 是对象(数据.error) && typeof 数据.error.code === "string" ? 数据.error.code : null;
            var 有错误载荷 = typeof 原始错误码 === "string" && 原始错误码.length > 0;
            if (!数据) return 收尾({ ok: false, status: res.status, 错误载荷: false, 原始错误码: null, error: 错误从响应(res.status, null, 是否详情) });
            return 收尾({ ok: false, status: res.status, 错误载荷: 有错误载荷, 原始错误码: 原始错误码, reason: 数据.reason, error: 错误从响应(res.status, 数据, 是否详情) });
          }
          if (!是对象(数据)) return 收尾({ ok: false, error: { kind: "invalid-response", code: "bad_response", text: "宿主返回的数据格式异常。" } });
          return 收尾({ ok: true, 数据: 数据 });
        }, function () {
          var 中途 = 中止或超时();
          if (中途) return 中途;
          if (!res.ok) return 收尾({ ok: false, status: res.status, error: 错误从响应(res.status, null, 是否详情) });
          return 收尾({ ok: false, error: { kind: "load-failed", code: "body_read_failed", text: "读取宿主响应失败（连接中断或超时），请重试。" } });
        });
      }, function (err) {
        var 早停 = 中止或超时();
        if (早停) return 早停;
        return 收尾({ ok: false, error: { kind: "host-unavailable", code: "network", text: "无法连接宿主管理服务（网络错误或宿主不可用）。" } });
      }).then(function (结果) {
        return 结果;
      }, function () {
        清();
        return { ok: false, error: { kind: "load-failed", code: "request_failed", text: "请求失败，请重试。" } };
      });
    }

    var 侧栏摘要地址 = "/api/waybill/v1/grants/indicators";
    var 侧栏接入提示 = "已接入外部智能体。该对话可能收到外部任务，请谨慎手动发送指令。";
    var 侧栏简短提示 = "已接入外部智能体，请谨慎手动发送指令";
    var 侧栏摘要通知 = null, 侧栏摘要清除 = null;
    var 侧栏摘要入口已知 = null, 侧栏摘要预期变更 = null;

    function 通知侧栏摘要变更(清空) {
      var 回调 = 侧栏摘要通知;
      if (typeof 回调 === "function") { try { 回调(清空 === true); } catch (e) {} }
    }
    function 通知侧栏摘要清除() {
      var 回调 = 侧栏摘要清除;
      if (typeof 回调 === "function") { try { 回调(); } catch (e) {} }
    }
    function 通知侧栏摘要入口已知(允许补查) {
      var 回调 = 侧栏摘要入口已知;
      if (typeof 回调 === "function") { try { 回调(允许补查 === true); } catch (e) {} }
    }
    function 通知侧栏摘要预期变更() {
      var 回调 = 侧栏摘要预期变更;
      if (typeof 回调 === "function") { try { 回调(); } catch (e) {} }
    }

    function 校验摘要响应(数据) {
      if (!是对象(数据) || 数据.ok !== true || typeof 数据.nonce !== "string" || !数据.nonce ||
          /[\u0000-\u001f\u007f]/.test(数据.nonce) || !Array.isArray(数据.items)) return null;
      var 键们 = new Set(), 结果 = [];
      for (var i = 0; i < 数据.items.length; i++) {
        var 项 = 数据.items[i];
        if (!是对象(项) || typeof 项.key !== "string" || !/^[0-9a-f]{64}$/.test(项.key) ||
            !Number.isSafeInteger(项.expiresAt) || 键们.has(项.key)) return null;
        键们.add(项.key);
        结果.push({ key: 项.key, expiresAt: 项.expiresAt });
      }
      return { nonce: 数据.nonce, items: 结果 };
    }

    var 侧栏SHA初始 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var 侧栏SHA常量 = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    function 侧栏右旋(x, n) { return (x >>> n) | (x << (32 - n)); }
    function 侧栏哈希同步(文本) {
      var 字节 = new TextEncoder().encode(文本);
      var 长度 = 字节.length;
      var 补足 = ((长度 + 9 + 63) >> 6) << 6;
      var 数据 = new Uint8Array(补足);
      数据.set(字节);
      数据[长度] = 0x80;
      var 位长 = 长度 * 8;
      var 高 = Math.floor(位长 / 0x100000000), 低 = 位长 >>> 0;
      数据[补足 - 8] = (高 >>> 24) & 255; 数据[补足 - 7] = (高 >>> 16) & 255;
      数据[补足 - 6] = (高 >>> 8) & 255; 数据[补足 - 5] = 高 & 255;
      数据[补足 - 4] = (低 >>> 24) & 255; 数据[补足 - 3] = (低 >>> 16) & 255;
      数据[补足 - 2] = (低 >>> 8) & 255; 数据[补足 - 1] = 低 & 255;
      var 哈希 = 侧栏SHA初始.slice();
      var w = new Uint32Array(64);
      for (var 偏移 = 0; 偏移 < 补足; 偏移 += 64) {
        for (var i = 0; i < 16; i++) {
          w[i] = ((数据[偏移 + i * 4] << 24) | (数据[偏移 + i * 4 + 1] << 16) |
            (数据[偏移 + i * 4 + 2] << 8) | 数据[偏移 + i * 4 + 3]) >>> 0;
        }
        for (i = 16; i < 64; i++) {
          var s0 = 侧栏右旋(w[i - 15], 7) ^ 侧栏右旋(w[i - 15], 18) ^ (w[i - 15] >>> 3);
          var s1 = 侧栏右旋(w[i - 2], 17) ^ 侧栏右旋(w[i - 2], 19) ^ (w[i - 2] >>> 10);
          w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        var a = 哈希[0], b = 哈希[1], c = 哈希[2], d = 哈希[3];
        var e = 哈希[4], f = 哈希[5], g = 哈希[6], h = 哈希[7];
        for (i = 0; i < 64; i++) {
          var S1 = 侧栏右旋(e, 6) ^ 侧栏右旋(e, 11) ^ 侧栏右旋(e, 25);
          var ch = (e & f) ^ (~e & g);
          var 临时1 = (h + S1 + ch + 侧栏SHA常量[i] + w[i]) >>> 0;
          var S0 = 侧栏右旋(a, 2) ^ 侧栏右旋(a, 13) ^ 侧栏右旋(a, 22);
          var maj = (a & b) ^ (a & c) ^ (b & c);
          var 临时2 = (S0 + maj) >>> 0;
          h = g; g = f; f = e; e = (d + 临时1) >>> 0;
          d = c; c = b; b = a; a = (临时1 + 临时2) >>> 0;
        }
        哈希[0] = (哈希[0] + a) >>> 0; 哈希[1] = (哈希[1] + b) >>> 0;
        哈希[2] = (哈希[2] + c) >>> 0; 哈希[3] = (哈希[3] + d) >>> 0;
        哈希[4] = (哈希[4] + e) >>> 0; 哈希[5] = (哈希[5] + f) >>> 0;
        哈希[6] = (哈希[6] + g) >>> 0; 哈希[7] = (哈希[7] + h) >>> 0;
      }
      var 输出 = "";
      for (i = 0; i < 8; i++) 输出 += ("00000000" + 哈希[i].toString(16)).slice(-8);
      return 输出;
    }

    function 创建侧栏摘要源() {
      var 监听们 = new Set();
      var 快照 = { 状态: "空闲", 支持: null, nonce: "", items: [], 更新时间: 0 };
      var 轮询定时 = null, 到期定时 = null, 启动定时 = null, 恢复定时 = null, 待核实定时 = null;
      var 请求 = null, 代次 = 0, 已销毁 = false;
      var 恢复延迟们 = [500, 1500, 3000], 恢复上限 = 4, 恢复继续延迟 = 400;
      var 恢复次数 = 0, 恢复进行中 = false;
      var 入口已知 = false, 支持已验证 = false, 待核实 = false, 不支持可复核 = false;
      var 挂起 = typeof document !== "undefined" && document.visibilityState === "hidden";
      var 匹配缓存 = new Map();
      function 可见() { return typeof document === "undefined" || document.visibilityState !== "hidden"; }
      function 通知() { 监听们.forEach(function (f) { try { f(); } catch (e) {} }); }
      function 停钟(t) { if (t) clearTimeout(t); return null; }
      function 停轮询() { 轮询定时 = 停钟(轮询定时); }
      function 停到期() { 到期定时 = 停钟(到期定时); }
      function 停启动() { 启动定时 = 停钟(启动定时); }
      function 停恢复() { 恢复定时 = 停钟(恢复定时); }
      function 停待核实() { 待核实定时 = 停钟(待核实定时); }
      function 中止() {
        var 旧 = 请求;
        请求 = null;
        代次 += 1;
        if (旧) { try { 旧.控制.abort(); } catch (e) {} }
      }
      function 停止全部() { 停轮询(); 停到期(); 停启动(); 停恢复(); 停待核实(); 中止(); }
      function 清空快照(状态, 保留支持) {
        匹配缓存.clear();
        停到期();
        快照 = { 状态: 状态, 支持: 保留支持 === undefined ? 快照.支持 : 保留支持, nonce: "", items: [], 更新时间: 0 };
        通知();
      }
      function 修过期() {
        var 现在 = Date.now(), 原 = 快照.items;
        if (!原.length) return;
        var 有效 = 原.filter(function (x) { return x.expiresAt > 现在; });
        if (有效.length !== 原.length) {
          匹配缓存.clear();
          快照 = Object.assign({}, 快照, { items: 有效 });
          通知();
        }
      }
      function 排到期() {
        停到期();
        if (已销毁 || 挂起 || !可见() || !快照.items.length) return;
        var 最早 = 快照.items[0].expiresAt;
        for (var i = 1; i < 快照.items.length; i++) if (快照.items[i].expiresAt < 最早) 最早 = 快照.items[i].expiresAt;
        var 剩余 = 最早 - Date.now();
        if (剩余 <= 0) { 修过期(); 排到期(); return; }
        到期定时 = setTimeout(function () {
          到期定时 = null;
          if (已销毁 || 挂起 || !可见()) return;
          修过期();
          排到期();
        }, Math.min(剩余, 2147483647));
      }
      function 确保轮询() {
        if (轮询定时 || 恢复定时 || 已销毁 || 挂起 || !可见() || 监听们.size === 0 || 快照.支持 === false) return;
        轮询定时 = setTimeout(function () {
          轮询定时 = null;
          if (已销毁 || 挂起 || !可见() || 监听们.size === 0 || 快照.支持 === false) return;
          void 刷新(false);
        }, 轮询毫秒);
      }
      function 是明确不支持(r) {
        if (!r || r.错误载荷 !== true || typeof r.原始错误码 !== "string") return false;
        return (r.status === 404 && r.原始错误码 === "not_found") ||
          (r.status === 405 && r.原始错误码 === "method_not_allowed");
      }
      function 标记不支持(可复核) {
        停轮询(); 停到期(); 停恢复(); 停待核实();
        匹配缓存.clear();
        待核实 = false; 恢复进行中 = false; 恢复次数 = 0;
        不支持可复核 = 可复核 === true;
        if (快照.支持 !== false || 快照.状态 !== "不支持") {
          快照 = { 状态: "不支持", 支持: false, nonce: "", items: [], 更新时间: 0 };
          通知();
        }
      }
      function 安排恢复续() {
        if (已销毁 || 挂起 || !可见() || 监听们.size === 0 || !恢复进行中) return;
        if (恢复次数 >= 恢复上限) { 标记不支持(true); return; }
        停恢复();
        恢复定时 = setTimeout(function () {
          恢复定时 = null;
          if (已销毁 || 挂起 || !可见() || 监听们.size === 0 || !恢复进行中) return;
          if (恢复次数 >= 恢复上限) { 标记不支持(true); return; }
          void 刷新(true);
        }, 恢复继续延迟);
      }
      function 安排恢复() {
        if (已销毁 || 恢复定时 || 挂起 || !可见() || 监听们.size === 0 || !恢复进行中) return;
        if (恢复次数 >= 恢复上限) { 标记不支持(true); return; }
        var 索引 = Math.max(0, Math.min(恢复延迟们.length - 1, 恢复次数 - 1));
        var 延迟 = 恢复延迟们[索引];
        恢复定时 = setTimeout(function () {
          恢复定时 = null;
          if (已销毁 || 挂起 || !可见() || 监听们.size === 0 || !恢复进行中) return;
          void 刷新(true);
        }, 延迟);
      }
      function 普通错误(状态) {
        停恢复(); 恢复进行中 = false; 恢复次数 = 0; 不支持可复核 = false;
        清空快照(状态, 快照.支持 === false ? false : 快照.支持);
      }
      function 刷新(强制) {
        if (已销毁 || !可见() || 挂起) return Promise.resolve();
        if (快照.支持 === false && 强制 !== true) { 停轮询(); return Promise.resolve(); }
        if (请求) {
          if (强制 !== true) return 请求.promise;
          中止();
        }
        if (强制 === true) { 停轮询(); 停恢复(); 停待核实(); }
        var 控制 = new AbortController();
        var 号 = ++代次;
        var 记录 = { 控制: 控制, 号: 号, promise: null };
        请求 = 记录;
        function 完成(处理) {
          if (已销毁 || 挂起 || !可见() || 代次 !== 号 || 请求 !== 记录) return;
          请求 = null;
          处理();
          确保轮询();
        }
        var 任务 = 拉JSON(侧栏摘要地址, 控制.signal, false, {});
        记录.promise = 任务.then(function (r) {
          完成(function () {
            if (!r || r.aborted) return;
            if (r.status === 404 || r.status === 405) {
              if (是明确不支持(r) && !入口已知 && !支持已验证) { 标记不支持(false); return; }
              if (!恢复进行中) { 恢复进行中 = true; 恢复次数 = 0; }
              恢复次数 += 1;
              if (恢复次数 >= 恢复上限) { 标记不支持(true); return; }
              停轮询(); 停到期(); 停恢复(); 匹配缓存.clear();
              快照 = { 状态: "错误", 支持: 快照.支持 === false ? null : 快照.支持, nonce: "", items: [], 更新时间: 0 };
              通知();
              安排恢复();
              return;
            }
            if (r.status === 401 || r.status === 403) {
              停恢复(); 停待核实(); 恢复进行中 = false; 恢复次数 = 0; 不支持可复核 = false; 待核实 = false;
              清空快照("失权", 快照.支持 === false ? false : true);
              return;
            }
            if (!r.ok) {
              普通错误(r.status === 409 ? "不可用" : "错误");
              return;
            }
            var 解析 = 校验摘要响应(r.数据);
            if (!解析) { 普通错误("错误"); return; }
            var 现在 = Date.now();
            var 有效 = 解析.items.filter(function (x) { return x.expiresAt > 现在; });
            支持已验证 = true;
            恢复进行中 = false; 恢复次数 = 0; 不支持可复核 = false;
            停恢复(); 停待核实(); 待核实 = false;
            匹配缓存.clear();
            快照 = { 状态: "就绪", 支持: true, nonce: 解析.nonce, items: 有效, 更新时间: 现在 };
            通知();
            排到期();
          });
        }, function () {
          完成(function () {
            普通错误("错误");
          });
        });
        return 记录.promise;
      }
      function 启动() {
        停启动();
        启动定时 = setTimeout(function () {
          启动定时 = null;
          if (已销毁 || 挂起 || 监听们.size === 0 || !可见() || 快照.支持 === false) return;
          待核实 = false; 停待核实();
          if (恢复进行中) { 安排恢复续(); return; }
          void 刷新(false);
        }, 0);
      }
      function 订阅(f) {
        if (typeof f !== "function" || 已销毁) return function () {};
        监听们.add(f);
        if (监听们.size === 1 && !挂起 && 可见() && 快照.支持 !== false) 启动();
        return function () {
          监听们.delete(f);
          if (监听们.size === 0) {
            停止全部();
            var 保留不支持 = 快照.支持 === false;
            if (快照.状态 !== "空闲" || 快照.items.length || 快照.nonce || 快照.支持 !== (保留不支持 ? false : null)) {
              匹配缓存.clear();
              快照 = { 状态: "空闲", 支持: 保留不支持 ? false : null, nonce: "", items: [], 更新时间: 0 };
              通知();
            }
          }
        };
      }
      function 变更(清空) {
        if (已销毁) return;
        // 明确的能力转变信号（成功准备、公开批准/解绑等）：废弃旧请求并解除旧“不支持”缓存。
        // 不停止有效快照的到期钟；无订阅或隐藏时也保留该状态，重挂/可见后再共享刷新。
        恢复进行中 = false; 恢复次数 = 0; 待核实 = false; 不支持可复核 = false;
        中止();
        停启动(); 停轮询(); 停恢复(); 停待核实();
        if (快照.支持 === false) {
          清空快照("空闲", null);
        } else if (清空 === true) {
          清空快照("刷新", 快照.支持);
        }
        if (挂起 || !可见()) return;
        if (监听们.size === 0) return;
        void 刷新(true);
      }
      function 清除() {
        if (已销毁) return;
        待核实 = false; 恢复进行中 = false; 恢复次数 = 0;
        停止全部();
        匹配缓存.clear();
        if (快照.状态 !== "空闲" || 快照.items.length || 快照.nonce) {
          快照 = { 状态: "清空", 支持: 快照.支持 === false ? false : 快照.支持, nonce: "", items: [], 更新时间: 0 };
          通知();
        }
        确保轮询();
      }
      function 隐藏() {
        if (已销毁) return;
        挂起 = true;
        停止全部();
        匹配缓存.clear();
        if (快照.items.length || 快照.nonce || 快照.状态 !== "隐藏") {
          快照 = { 状态: "隐藏", 支持: 快照.支持 === false ? false : 快照.支持, nonce: "", items: [], 更新时间: 0 };
          通知();
        }
      }
      function 显示() {
        if (已销毁) return;
        挂起 = !可见();
        if (挂起) return;
        if (监听们.size > 0 && 快照.支持 !== false) {
          停启动(); 停待核实(); 待核实 = false;
          if (恢复进行中) { 安排恢复续(); return; }
          停恢复();
          void 刷新(true);
        }
      }
      function 宿主重置() {
        if (已销毁) return;
        入口已知 = false; 支持已验证 = false; 待核实 = false; 恢复进行中 = false; 恢复次数 = 0; 不支持可复核 = false;
        停止全部();
        匹配缓存.clear();
        挂起 = !可见();
        快照 = { 状态: "空闲", 支持: null, nonce: "", items: [], 更新时间: 0 };
        通知();
        if (!挂起 && 监听们.size > 0) { 停启动(); void 刷新(true); }
      }
      function 访问可见性() { if (可见()) 显示(); else 隐藏(); }
      function 页面离开() { 隐藏(); }
      function 页面回来() { 显示(); }
      function 销毁() {
        if (已销毁) return;
        已销毁 = true;
        停止全部();
        匹配缓存.clear();
        快照 = { 状态: "销毁", 支持: null, nonce: "", items: [], 更新时间: 0 };
        var 旧监听 = Array.from(监听们);
        监听们.clear();
        旧监听.forEach(function (f) { try { f(); } catch (e) {} });
        if (typeof document !== "undefined" && document.removeEventListener) document.removeEventListener("visibilitychange", 访问可见性);
        if (typeof window !== "undefined" && window.removeEventListener) {
          window.removeEventListener("pagehide", 页面离开);
          window.removeEventListener("pageshow", 页面回来);
        }
      }
      function 入口已知到达(允许补查) {
        if (已销毁) return;
        var 原来 = 入口已知;
        入口已知 = true;
        if (待核实) {
          待核实 = false; 停待核实();
          if (快照.支持 === false) 清空快照("空闲", null);
          if (监听们.size > 0 && !挂起 && 可见() && 快照.支持 !== false) {
            停轮询(); 停恢复(); 恢复进行中 = false; 恢复次数 = 0; 不支持可复核 = false;
            void 刷新(true);
          }
          return;
        }
        if (!原来 && 快照.支持 === false) {
          不支持可复核 = false; 恢复进行中 = false; 恢复次数 = 0;
          清空快照("空闲", null);
          if (监听们.size > 0 && !挂起 && 可见()) {
            停轮询(); 停恢复(); 停待核实();
            void 刷新(true);
          }
          return;
        }
        if (允许补查 === true && (快照.状态 === "失权" || 快照.状态 === "清空" || (快照.支持 === false && 不支持可复核))) {
          不支持可复核 = false; 恢复进行中 = false; 恢复次数 = 0;
          清空快照("空闲", null);
          if (监听们.size > 0 && !挂起 && 可见()) {
            停轮询(); 停恢复(); 停待核实();
            void 刷新(true);
          }
        }
      }
      function 预期变更() {
        if (已销毁) return;
        待核实 = true;
        恢复进行中 = false; 恢复次数 = 0; 不支持可复核 = false;
        停恢复(); 停启动(); 停轮询(); 停待核实(); 中止();
        if (快照.支持 === false) 清空快照("空闲", null);
        if (!挂起 && 可见() && 监听们.size > 0) {
          待核实定时 = setTimeout(function () {
            待核实定时 = null;
            if (已销毁 || 挂起 || !可见() || 监听们.size === 0 || !待核实) return;
            待核实 = false;
            void 刷新(true);
          }, 1800);
        }
      }
      function 匹配(sessionId, 快照参数) {
        if (已销毁 || typeof sessionId !== "string" || !sessionId || !快照参数 ||
            typeof 快照参数.nonce !== "string" || !快照参数.nonce ||
            !Array.isArray(快照参数.items) || !快照参数.items.length) return 0;
        var 键 = 快照参数.nonce + "\u0000" + sessionId;
        var 摘要 = 匹配缓存.get(键);
        if (摘要 === undefined) {
          摘要 = 侧栏哈希同步(JSON.stringify([快照参数.nonce, sessionId]));
          匹配缓存.set(键, 摘要);
        }
        for (var i = 0; i < 快照参数.items.length; i++) {
          var 项 = 快照参数.items[i];
          if (项.key === 摘要) return 项.expiresAt > Date.now() ? 项.expiresAt : 0;
        }
        return 0;
      }
      if (typeof document !== "undefined" && document.addEventListener) document.addEventListener("visibilitychange", 访问可见性);
      if (typeof window !== "undefined" && window.addEventListener) {
        window.addEventListener("pagehide", 页面离开);
        window.addEventListener("pageshow", 页面回来);
      }
      return { 订阅: 订阅, 取快照: function () { return 快照; }, 刷新: 刷新, 变更: 变更, 清除: 清除,
        宿主重置: 宿主重置, 销毁: 销毁, 匹配: 匹配,
        入口已知: 入口已知到达, 预期变更: 预期变更 };
    }

    function use侧栏快照(源) {
      var [快照, 设快照] = useState(function () { return 源.取快照(); });
      useEffect(function () {
        function 同步() { 设快照(源.取快照()); }
        var 取消 = 源.订阅(同步);
        同步();
        return 取消;
      }, [源]);
      return 快照;
    }

    function use侧栏已接入(源, sessionId) {
      var 快照 = use侧栏快照(源);
      if (!快照 || typeof 快照.nonce !== "string" || !快照.nonce ||
          !Array.isArray(快照.items) || !快照.items.length ||
          typeof sessionId !== "string" || !sessionId) return false;
      return 源.匹配(sessionId, 快照) > Date.now();
    }

    var 侧栏图标样式 = {
      display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "0 0 auto",
      width: "16px", height: "20px", verticalAlign: "middle",
      color: "var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4176e6)",
    };
    var 侧栏隐藏文本样式 = {
      position: "absolute", width: "1px", height: "1px", overflow: "hidden",
      clip: "rect(0 0 0 0)", whiteSpace: "nowrap",
    };
    var 侧栏悬浮样式 = {
      display: "flex", alignItems: "flex-start", gap: "6px", minWidth: "0",
      fontSize: "12px", lineHeight: "16px", overflowWrap: "anywhere",
      color: "var(--dsw-alias-hovercard-label-secondary, #5c667a)",
    };
    var 侧栏悬浮标样式 = {
      flex: "none", fontWeight: 600,
      color: "var(--dsw-alias-hovercard-label-primary, #ffffff)",
    };

    function 渲染侧栏接入图标() {
      return h("svg", { viewBox: "0 0 16 16", width: "14", height: "14", "aria-hidden": "true", focusable: "false", style: { display: "block" } },
        h("path", { d: "M6.2 9.8l3.6-3.6", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round" }),
        h("path", { d: "M4.6 11.2l-.7.7a2 2 0 01-2.8-2.8l2.1-2.1a2 2 0 012.8 0", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round" }),
        h("path", { d: "M11.4 4.8l.7-.7a2 2 0 012.8 2.8l-2.1 2.1a2 2 0 01-2.8 0", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round" })
      );
    }

    function 创建侧栏图标组件(源) {
      return function 侧栏接入图标(props) {
        var sessionId = props && props.sessionId;
        if (!use侧栏已接入(源, sessionId)) return null;
        return h("span", {
          className: "wb-sidebar-access-mark",
          "data-waybill-sidebar-mark": "1",
          role: "img",
          "aria-label": "已接入",
          title: 侧栏接入提示,
          style: 侧栏图标样式,
        }, 渲染侧栏接入图标(), h("span", { style: 侧栏隐藏文本样式 }, "已接入"));
      };
    }

    function 创建侧栏悬浮组件(源) {
      return function 侧栏接入悬浮(props) {
        var sessionId = props && props.sessionId;
        if (!use侧栏已接入(源, sessionId)) return null;
        return h("div", { "data-waybill-sidebar-hover": "1", style: 侧栏悬浮样式 },
          h("span", { style: 侧栏悬浮标样式 }, "已接入"),
          h("span", null, 侧栏接入提示)
        );
      };
    }

    var 侧栏提示根样式 = { position: "relative", flex: "none" };
    var 侧栏提示按钮样式 = {
      display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "none",
      width: "24px", height: "24px", margin: "-4px", padding: "0", border: "none",
      borderRadius: "var(--dsw-radius-xs, 4px)", background: "transparent", cursor: "pointer",
      color: "var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4176e6)",
    };
    var 侧栏提示卡片样式 = {
      position: "fixed", left: "0px", top: "0px", right: "auto", bottom: "auto", margin: "0",
      width: "max-content", maxWidth: "min(244px, calc(100vw - 16px))",
      boxSizing: "border-box", padding: "6px 8px", border: "none",
      borderRadius: "var(--dsw-radius-sm, 6px)",
      background: "var(--dsw-alias-hovercard-bg, #1c2432)",
      color: "var(--dsw-alias-hovercard-label-primary, #ffffff)",
      fontSize: "12px", lineHeight: "16px", textAlign: "left", whiteSpace: "normal",
      overflowWrap: "anywhere", boxShadow: "0 4px 16px rgba(20,30,50,.22)",
    };
    var 侧栏提示序号 = 0;

    function 创建侧栏提示按钮组件(源) {
      var 当前关闭 = null;
      function 定位提示(提示, 按钮) {
        if (!按钮 || !按钮.isConnected) return false;
        var br = 按钮.getBoundingClientRect();
        if (br.width <= 0 || br.height <= 0) return false;
        var 视宽 = Math.max(0, document.documentElement.clientWidth || window.innerWidth || 0);
        var 视高 = Math.max(0, document.documentElement.clientHeight || window.innerHeight || 0);
        var 边距 = 8, 间隙 = 4;
        var 最大宽 = Math.max(0, Math.min(244, 视宽 - 边距 * 2));
        提示.style.maxWidth = 最大宽 + "px";
        var hr = 提示.getBoundingClientRect();
        var 宽 = Math.min(hr.width, 最大宽);
        var 高 = hr.height;
        var left = br.left + br.width / 2 - 宽 / 2;
        left = Math.min(Math.max(left, 边距), Math.max(边距, 视宽 - 边距 - 宽));
        var top = br.bottom + 间隙;
        if (top + 高 > 视高 - 边距) {
          var 上 = br.top - 高 - 间隙;
          top = 上 >= 边距 ? 上 : Math.max(边距, 视高 - 边距 - 高);
        }
        提示.style.left = Math.round(left) + "px";
        提示.style.top = Math.round(top) + "px";
        return true;
      }
      return function 侧栏接入提示按钮(props) {
        var sessionId = props && props.sessionId;
        var 有效 = use侧栏已接入(源, sessionId);
        var 开们 = useState(false), 开 = 开们[0], 设开 = 开们[1];
        var 根 = useRef(null), 按钮引用 = useRef(null), 提示引用 = useRef(null);
        var 自己引用 = useRef(null), 提示编号引用 = useRef(null), 上次会话 = useRef(sessionId);
        if (!自己引用.current) {
          自己引用.current = {
            关闭: function () {
              设开(false);
              if (当前关闭 === 自己引用.current) 当前关闭 = null;
            },
          };
        }
        if (!提示编号引用.current) 提示编号引用.current = "wb-sidebar-hint-" + (++侧栏提示序号);
        var 自己 = 自己引用.current, 提示编号 = 提示编号引用.current;
        useEffect(function () {
          if (!有效 && 开) 自己.关闭();
        }, [有效, 开]);
        useLayoutEffect(function () {
          if (上次会话.current !== sessionId) {
            上次会话.current = sessionId;
            自己.关闭();
          }
        }, [sessionId]);
        useLayoutEffect(function () {
          if (!开 || !有效) return undefined;
          var 提示 = 提示引用.current, 按钮 = 按钮引用.current;
          if (!提示 || !按钮) return undefined;
          function 可见() {
            if (!按钮.isConnected) return false;
            var r = 按钮.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            if (r.bottom <= 0 || r.right <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) return false;
            var cs = window.getComputedStyle(按钮);
            return cs.visibility !== "hidden";
          }
          function 外点(e) {
            var r = 根.current;
            if (r && e && e.target && typeof r.contains === "function" && r.contains(e.target)) return;
            自己.关闭();
          }
          function 按键(e) { if (e && e.key === "Escape") 自己.关闭(); }
          function 滚动() { 自己.关闭(); }
          function 变窗() { 自己.关闭(); }
          function 页面隐藏() { if (document.visibilityState === "hidden") 自己.关闭(); }
          function 检查可见() { if (!可见()) 自己.关闭(); }
          if (typeof 提示.showPopover === "function") {
            try { if (!提示.matches(":popover-open")) 提示.showPopover(); } catch (e) {}
          }
          if (!定位提示(提示, 按钮) || !可见()) { 自己.关闭(); return undefined; }
          var 尺寸观察 = null, 相交观察 = null;
          if (typeof ResizeObserver === "function") {
            尺寸观察 = new ResizeObserver(检查可见);
            尺寸观察.observe(按钮);
            if (根.current && 根.current !== 按钮) 尺寸观察.observe(根.current);
          }
          if (typeof IntersectionObserver === "function") {
            相交观察 = new IntersectionObserver(function (条目们) {
              for (var i = 0; i < 条目们.length; i++) {
                if (!条目们[i].isIntersecting || 条目们[i].intersectionRatio <= 0) { 自己.关闭(); return; }
              }
            }, { threshold: 0 });
            相交观察.observe(按钮);
            相交观察.observe(根.current || 按钮);
          }
          document.addEventListener("pointerdown", 外点, true);
          document.addEventListener("click", 外点);
          document.addEventListener("keydown", 按键);
          document.addEventListener("scroll", 滚动, true);
          window.addEventListener("scroll", 滚动, true);
          window.addEventListener("resize", 变窗);
          document.addEventListener("visibilitychange", 页面隐藏);
          return function () {
            if (尺寸观察) { try { 尺寸观察.disconnect(); } catch (e) {} }
            if (相交观察) { try { 相交观察.disconnect(); } catch (e) {} }
            document.removeEventListener("pointerdown", 外点, true);
            document.removeEventListener("click", 外点);
            document.removeEventListener("keydown", 按键);
            document.removeEventListener("scroll", 滚动, true);
            window.removeEventListener("scroll", 滚动, true);
            window.removeEventListener("resize", 变窗);
            document.removeEventListener("visibilitychange", 页面隐藏);
            if (当前关闭 === 自己) 当前关闭 = null;
            try {
              if (typeof 提示.hidePopover === "function" && 提示.matches(":popover-open")) 提示.hidePopover();
            } catch (e) {}
          };
        }, [开, 有效]);
        if (!有效) return null;
        return h("span", {
          ref: 根,
          className: "wb-sidebar-access-hint-wrap",
          "data-waybill-sidebar-hint-wrap": "1",
          style: 侧栏提示根样式,
        },
          h("button", {
            ref: 按钮引用,
            type: "button",
            className: "wb-sidebar-access-hint-button",
            "data-waybill-sidebar-action": "1",
            "aria-label": "查看接入提示",
            "aria-expanded": 开 ? "true" : "false",
            "aria-describedby": 开 ? 提示编号 : undefined,
            title: 侧栏简短提示,
            draggable: false,
            style: 侧栏提示按钮样式,
            onClick: function (e) {
              if (e) { e.preventDefault(); e.stopPropagation(); }
              if (开) { 自己.关闭(); return; }
              if (当前关闭 && 当前关闭 !== 自己) 当前关闭.关闭();
              当前关闭 = 自己;
              设开(true);
            },
            onDragStart: function (e) { if (e) e.stopPropagation(); },
          }, 渲染侧栏接入图标()),
          开 && h("div", {
            ref: 提示引用,
            popover: "manual",
            id: 提示编号,
            role: "tooltip",
            "data-waybill-sidebar-hint": "1",
            style: 侧栏提示卡片样式,
          }, 侧栏简短提示)
        );
      };
    }

    function 校验诊断(值) {
      if (值 === null || 值 === undefined) return true;
      if (!是对象(值)) return false;
      if (typeof 值.code !== "string" || typeof 值.message !== "string") return false;
      if (typeof 值.needsAttention !== "boolean") return false;
      return true;
    }

    function 校验总览结构(数据) {
      if (!是对象(数据) || 数据.apiVersion !== 1) return false;
      if (typeof 数据.pluginVersion !== "string" || !数据.pluginVersion) return false;
      if (!Array.isArray(数据.bindings)) return false;
      if (!Number.isInteger(数据.bindingCount) || 数据.bindingCount !== 数据.bindings.length) return false;
      if (数据.readOnly !== true) return false;
      for (var i = 0; i < 数据.bindings.length; i++) {
        var 行 = 数据.bindings[i];
        if (!是对象(行)) return false;
        if (typeof 行.id !== "string" || 行.id.length === 0) return false;
        if (typeof 行.addressable !== "boolean") return false;
        if (行.addressable && (行.issue !== null && 行.issue !== undefined)) return false;
        if (!行.addressable && typeof 行.issue !== "string") return false;
        if (typeof 行.revision !== "string" || !行.revision) return false;
        if (typeof 行.bindingStatus !== "string") return false;
        if (typeof 行.legacy !== "boolean") return false;
        if (行.title !== null && typeof 行.title !== "string") return false;
        if (typeof 行.sessionShort !== "string") return false;
        if (typeof 行.worktreeShort !== "string") return false;
        if (typeof 行.branch !== "string") return false;
        if (行.externalAgent !== null && typeof 行.externalAgent !== "string") return false;
        if (行.callCount !== null && (typeof 行.callCount !== "number" || !Number.isFinite(行.callCount))) return false;
        if (typeof 行.state !== "string" || (行.reasonCode !== null && typeof 行.reasonCode !== "string")) return false;
        if (!校验诊断(行.diagnostic)) return false;
      }
      return true;
    }

    var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    var 动作名 = new Map([["dispatch", "派单"], ["status", "查询任务状态"], ["result", "读取交付摘要"], ["evidence", "读取代码补丁（含原有改动）、提交、未跟踪路径和自述失败片段"]]);
    var 计数说明 = "本次绑定的领取记录暂时无法核实";
    var 对话操作说明 = "发送任务、查询状态、读取本次任务答复";
    var 对话最长时限 = 8 * 3600000;
    function 是对话动作(a) {
      return Array.isArray(a) && a.length === 3 && a[0] === "dispatch" && a[1] === "status" && a[2] === "reply";
    }
    function 对话摘要有效(x) {
      return 是对象(x) && 项目文本(x.title) && 项目文本(x.sessionShort) &&
        !["sessionId", "cwd", "branch", "worktree", "worktreeShort", "projectId"].some(k => k in x);
    }
    function 同一对话摘要(x, 行) {
      return 对话摘要有效(x) && x.title === 行.title && x.sessionShort === 行.sessionShort;
    }
    // null 表示明确选择不限时。编辑中的空串、0、小数均不能清除原有上限。
    function 时限值(输入) {
      if (输入 === null) return null;
      if (/^[1-9][0-9]{0,4}$/.test(输入) && Number(输入) <= 35791) return Number(输入);
    }
    function 任务时限栏(输入, 修改, 保存, 忙) {
      var 分钟 = 时限值(输入);
      return h("div", { className: "wb-timeout" },
        h("div", { className: "wb-timeout-line" },
          h("label", null, "单次任务时限",
            h("select", { value: 输入 === null ? "none" : "limit", disabled: 忙,
              onChange: e => 修改(e.target.value === "none" ? null : "") },
              h("option", { value: "none" }, "不限时"), h("option", { value: "limit" }, "自定义"))),
          输入 !== null && h("label", null, h("input", { type: "text", inputMode: "numeric", "aria-label": "时限分钟数",
            value: 输入, disabled: 忙, "aria-invalid": 分钟 === undefined, onChange: e => 修改(e.target.value) }), "分钟"),
          保存 && h("button", { type: "button", disabled: 忙 || 分钟 === undefined,
            onClick: () => 保存(分钟) }, "保存时限")),
        分钟 === undefined ? h("small", { role: "status" }, "请输入 1 至 35791 的整数。") :
          保存 && h("small", null, "保存后从下一项任务起生效，不改变绑定期限。"));
    }
    function 编辑时限(行, 页, 更新, 保存) {
      if (!行.直选 || !行.timeoutId) return null;
      const 原值 = 行.timeoutMinutes === null ? null : String(行.timeoutMinutes);
      const 输入 = 页.时限编号 === 行.timeoutId ? 页.时限输入 : 原值;
      return 任务时限栏(输入, v => 更新({ ...页, 时限编号: 行.timeoutId, 时限输入: v }),
        输入 === 原值 ? null : 分钟 => 保存(行, 分钟), 页.提交中);
    }
    function 对话来源({ 行, 失权 }) {
      const [展开, 设置展开] = useState(false);
      const [编号, 设置编号] = useState(null);
      useEffect(() => {
        if (!展开) return;
        const ac = new AbortController();
        void 拉JSON("/api/waybill/v1/sessions/source", ac.signal, false, { publicView: 行.publicView }).then(r => {
          if (ac.signal.aborted || !期限有效(行.until)) return;
          if (r.status === 401 || r.status === 403) return 失权(r.error);
          const id = r.数据?.threadId, short = 行.threadShort.replace(/（重号）$/, "");
          const raw = typeof id === "string" && id.replaceAll("-", "");
          const 匹配 = raw && (short.includes("…") ? raw.slice(0, 4) + "…" + raw.slice(-24) === short : raw.endsWith(short));
          设置编号(r.ok && r.数据?.ok === true && r.数据.publicView === 行.publicView && 匹配 &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ?
            id : "无法核对，请刷新列表。");
        });
        return () => ac.abort();
      }, [展开, 行.publicView]);
      return h("div", null,
        h("button", { type: "button", "aria-expanded": 展开, onClick: () => { 设置编号(null); 设置展开(!展开); } },
          展开 ? "收起对话号" : "查看完整对话号"),
        展开 && h("p", { role: "status", style: { overflowWrap: "anywhere" } }, 编号 || "正在核对…"));
    }
    function 本地日期(时间) {
      const d = new Date(时间);
      return new Date(时间 - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }
    function 解析截止(日期) {
      if (日期 === null) return null;
      if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(日期)) return NaN;
      const t = Date.parse(日期);
      // 跳过的本地分钟会被 Date 自动顺延。回拨时 Date 优先返回较早的瞬间，
      // 若采用次日的时区偏移也能得到同一个本地分钟，则让用户另选。
      if (!Number.isFinite(t) || 本地日期(t) !== 日期) return NaN;
      const 回拨 = new Date(t + 86400000).getTimezoneOffset() - new Date(t).getTimezoneOffset();
      return 回拨 > 0 && 本地日期(t + 回拨 * 60000) === 日期 ? NaN : t;
    }
    function 指令有效(x) {
      return x?.ok === true && 项目编号(x.publicView) && 期限有效(x.deadline) && x.deadline <= Date.now() + 300000 &&
        typeof x.inviteId === "string" && /^WB-[0-9a-f]{32}$/.test(x.inviteId) &&
        x.instruction === "请只调用 Waybill 的 waybill_apply 申请绑定，inviteId 为 " + x.inviteId +
          "。报告申请状态、客户端编号和核对号，等待我在 DSH 批准。不要派单。";
    }
    function 公开复制({ 行, 失权 }) {
      const [提示, 设置提示] = useState("");
      const 控制 = useRef(null);
      useEffect(() => () => 控制.current?.abort(), []);
      async function 复制() {
        if (控制.current) return;
        const ac = 控制.current = new AbortController();
        设置提示("正在核对邀请…");
        try {
          const r = await 拉JSON("/api/waybill/v1/sessions/instruction", ac.signal, false, { publicView: 行.publicView });
          if (ac.signal.aborted) return;
          if (r.status === 401 || r.status === 403) return 失权(r.error);
          const x = r.数据;
          if (!r.ok || !指令有效(x) || x.publicView !== 行.publicView || x.deadline !== 行.until ||
              document.visibilityState !== "visible") return 设置提示("邀请未核实，请刷新后查看待绑定列表。");
          await navigator.clipboard.writeText(x.instruction);
          if (!ac.signal.aborted) 设置提示("已复制。发给目标 Codex 对话一次，收到回复后回这里核对。");
        } catch {
          if (!ac.signal.aborted) 设置提示("未能复制，请检查剪贴板权限后重试。");
        } finally { 控制.current = null; }
      }
      return h("div", { className: "wb-actions" },
        h("button", { type: "button", className: "wb-primary", onClick: 复制 }, "复制绑定指令"),
        h("small", { role: "status" }, 提示));
    }
    function 公开期限栏({ 行, 保存, 忙, 批准, 生成 }) {
      const 原日期 = 行.bindingUntil === null ? null : 本地日期(行.bindingUntil);
      const [日期, 改日期] = useState(原日期);
      const [分钟, 改分钟] = useState(行.timeoutMinutes === null ? null : String(行.timeoutMinutes));
      // 只修改任务时限时保留原截止时刻的秒、毫秒和时区偏移。
      const end = 日期 === 原日期 ? 行.bindingUntil : 解析截止(日期);
      const 合法 = end === null || (期限有效(end) && end <= 253402300799999);
      const timeout = 时限值(分钟);
      const 变化 = end !== 行.bindingUntil || timeout !== 行.timeoutMinutes;
      return h("div", { className: "wb-terms" },
        h("div", { className: "wb-timeout-line" },
          h("label", null, "绑定时限",
            h("select", { value: 日期 === null ? "none" : "limit", disabled: 忙, "aria-label": "绑定时限",
              onChange: e => 改日期(e.target.value === "none" ? null : 原日期 || "") },
              h("option", { value: "none" }, "永久（直到手动解绑）"), h("option", { value: "limit" }, "限时"))),
          日期 !== null && h("label", null, "截止时间",
            h("input", { type: "datetime-local", "aria-invalid": !合法, value: 日期, disabled: 忙,
              onChange: e => 改日期(e.target.value) }))),
        日期 !== null && h("small", { role: "status" }, 合法 ?
          new Date(end).toLocaleString("zh-CN", { hour12: false, timeZoneName: "short" }) :
          日期 && !Number.isFinite(end) ? "该本地时间不存在或重复，请另选时间。" : "请选择晚于当前时间的本地日期和时间。"),
        任务时限栏(分钟, 改分钟, null, 忙),
        批准 && !变化 && h("button", { type: "button", className: "wb-primary", disabled: 忙,
          onClick: 批准 }, "批准绑定"),
        (生成 || 变化) && h("button", { type: "button", className: 生成 ? "wb-primary" : undefined,
          disabled: 忙 || !合法 || timeout === undefined,
          onClick: () => 保存({ bindingUntil: end, timeoutMinutes: timeout }) }, 生成 ? "生成邀请" : "保存时限"));
    }
    function 绑定行(表, 可发码, 直选) {
      if (!是对象(表) || 表.ok !== true || !Array.isArray(表.bound) || !Array.isArray(表.pending)) return null;
      var 短号 = new Set(), 编号 = new Set(), 行们 = [];
      function 文字(x) { return typeof x === "string" && !!x.trim(); }
      function 唯一(set, x) {
        if (!文字(x) || set.has(x)) return false;
        set.add(x);
        return true;
      }
      for (var x of 表.bound.concat(表.pending)) {
        if (!是对象(x) || !唯一(短号, x.sessionShort) || !文字(x.title)) return null;
        if (直选 ? !对话摘要有效(x) : !文字(x.branch) || !文字(x.worktreeShort)) return null;
        if (!("publicView" in x) && (x.timeoutId !== undefined || x.timeoutMinutes !== undefined)) {
          if (!直选 || !项目编号(x.timeoutId) || !唯一(编号, x.timeoutId) ||
              (x.timeoutMinutes !== null && (!Number.isSafeInteger(x.timeoutMinutes) || 时限值(x.timeoutMinutes) === undefined))) return null;
        }
        var 生效 = 行们.length < 表.bound.length;
        if (生效 && ("publicView" in x || "publicAction" in x)) {
          if (!直选 || !项目编号(x.publicView) || !唯一(编号, x.publicView) ||
              !项目编号(x.publicAction) || !唯一(编号, x.publicAction) || !项目编号(x.clientId) ||
              x.program !== "codex" || typeof x.targetAvailable !== "boolean" || !是对话动作(x.actions) ||
              (x.callCount === null ? x.callCountReason !== "unverified" :
                !Number.isSafeInteger(x.callCount) || x.callCount < 0 || x.callCountReason !== undefined) ||
              (x.bindingUntil !== null && (!期限有效(x.bindingUntil) || x.bindingUntil > 253402300799999)) ||
              (x.timeoutMinutes !== null && (!Number.isSafeInteger(x.timeoutMinutes) || 时限值(x.timeoutMinutes) === undefined)) ||
              Object.keys(x).some(k => !["title", "sessionShort", "publicView", "publicAction", "clientId", "program",
                "callCount", "callCountReason", "bindingUntil", "timeoutMinutes", "actions", "targetAvailable"].includes(k))) return null;
          行们.push({ ...x, 直选, bindingStatus: "bound", addressable: true, legacy: false, key: x.publicView,
            until: x.bindingUntil, clientName: "Codex" });
          continue;
        }
        var 到期 = 生效 ? x.expiresAt : x.deadline;
        if (!Number.isSafeInteger(到期) || 到期 <= Date.now() || !Number.isFinite(new Date(到期).getTime())) return null;
        if ("publicView" in x || "publicAction" in x) {
          if (!直选 || 生效 || typeof x.hasApplication !== "boolean" || typeof x.targetAvailable !== "boolean" ||
              !项目编号(x.publicView) || !唯一(编号, x.publicView) || !项目编号(x.publicAction) || !唯一(编号, x.publicAction)) return null;
          if (!是对话动作(x.actions) || (x.bindingUntil !== null &&
              (!期限有效(x.bindingUntil) || x.bindingUntil < 到期 || x.bindingUntil > 253402300799999)) ||
              (x.timeoutMinutes !== null && (!Number.isSafeInteger(x.timeoutMinutes) || 时限值(x.timeoutMinutes) === undefined))) return null;
          const keys = ["title", "sessionShort", "deadline", "publicView", "publicAction", "hasApplication", "targetAvailable",
            "bindingUntil", "timeoutMinutes", "actions"];
          if (x.hasApplication) {
            if (!项目编号(x.clientId) || !["codex", null].includes(x.program) ||
                typeof x.comparison !== "string" || !/^[0-9]{6}$/.test(x.comparison)) return null;
            if (x.program === null ? x.threadShort !== null :
                typeof x.threadShort !== "string" || !/^(?:[0-9a-f]{8}(?:[0-9a-f]{4}){0,5}|[0-9a-f]{4}…[0-9a-f]{24}(?:（重号）)?)$/.test(x.threadShort)) return null;
            keys.push("program", "clientId", "comparison", "threadShort");
          }
          if (Object.keys(x).some(k => !keys.includes(k))) return null;
          行们.push({ ...x, 直选, bindingStatus: "pending", addressable: true, legacy: false, key: x.publicView, until: 到期 });
          continue;
        }
        if (生效) {
          if (!唯一(编号, x.rowId) || !UUID.test(x.rowId) || !唯一(编号, x.actionId) || !UUID.test(x.actionId) ||
              x.identityScope !== "client" || !文字(x.clientId) || !UUID.test(x.clientId) || !文字(x.clientName) ||
              !["personal", "strict"].includes(x.accessMode) || x.disableDynamicQuestions !== true ||
              (直选 ? !是对话动作(x.actions) : !文字(x.worktree) || !Array.isArray(x.actions) ||
                !x.actions.length || !x.actions.every(a => 动作名.has(a))) ||
              (x.callCount === null ? x.callCountReason !== "unverified" :
                !Number.isSafeInteger(x.callCount) || x.callCount < 0 || x.callCountReason !== undefined)) return null;
        } else {
          if (typeof x.hasApplication !== "boolean" || x.actionId || x.reviewChoiceId) return null;
          if (!直选 && ![x.title, x.branch, x.sessionShort, x.worktreeShort].every(项目文本)) return null;
          if (x.hasApplication) {
            if (!项目编号(x.applicationView) || !唯一(编号, x.applicationView) || x.inviteView !== undefined) return null;
          } else {
            if (x.applicationView !== undefined) return null;
            if (可发码 && (!项目编号(x.inviteView) || !唯一(编号, x.inviteView))) return null;
          }
        }
        行们.push(Object.assign({}, x, { 直选, bindingStatus: 生效 ? "bound" : "pending", addressable: true, legacy: false,
          key: 生效 ? x.rowId : x.hasApplication ? x.applicationView : 可发码 ? x.inviteView : JSON.stringify([x.sessionShort, 到期, false]), until: 到期 }));
      }
      return 行们;
    }

    var 首次说明 = {
      setup_review: "首次设置待核实。请保留现有数据，请维护者核对准备记录和配置。",
      setup_coordination: "仍有旧队列配置或无法核实协调目录。请先核对旧任务与配置，保留原目录和锁。",
      setup_pending: "旧版还有任务未收尾。请先在旧版核实任务，暂时不能重置。请勿删除原库或锁。",
      setup_stale: "确认已过期或设置已变化，请重新检查。",
      setup_host: "首次设置所需的宿主服务不可用。请核对 DSH 版本和局部热更新服务。",
      setup_profile: "无法核实插件配置。请检查管理入口是否有重复或覆盖配置，以及插件清单是否与运行中的配置一致。",
      setup_directory: "Waybill 数据目录位于临时目录或依赖目录中。请维护者核对 DSH 数据目录。",
      setup_git: "Waybill 数据目录位于 Git 工作树内。请维护者核对 DSH 数据目录，不要删除 Git 记录。",
      setup_unavailable: "无法确认首次设置条件。请核对宿主版本、插件配置和本机目录。"
    };
    function 准备请求(op, body, signal) {
      return 拉JSON("/api/waybill/v1/setup/" + op, signal, false, body);
    }
    async function 取总览(signal, 旧) {
      var 总 = await 拉JSON(API_总览, signal, false);
      if (!总.ok) return 总;
      var 错 = { ok: false, error: { kind: "invalid-response", text: "宿主返回的数据格式异常，无法核实绑定列表，请刷新重试。" } };
      var 数据 = 总.数据;
      if (!校验总览结构(数据) || 数据.bindings.some(x => !x.legacy || x.bindingStatus !== "legacy-queue")) return 错;
      var 能力 = 数据.capabilities;
      数据.动态行 = null;
      delete 数据.invitationMode;
      delete 数据.installId;
      delete 数据.首次准备;
      if (!能力 || (能力.dynamicBinding === false && 能力.removeBinding === false)) {
        if (能力?.firstSetup === true) {
          // 后台列表刷新不反复解析宿主配置。手动刷新、预览和确认均重新检查。
          if (旧?.首次准备 && 旧.pluginVersion === 数据.pluginVersion) 数据.首次准备 = 旧.首次准备;
          else {
            var 检查 = await 准备请求("status", {}, signal);
            if (检查.aborted || [401, 403].includes(检查.status)) return 检查;
            数据.首次准备 = 检查.ok && 检查.数据.ok === true && ["available", "reset"].includes(检查.数据.state) ?
              检查.数据.state : Object.hasOwn(首次说明, 检查.reason) ? 检查.reason : "setup_unavailable";
          }
        }
        return 总;
      }
      if (能力.dynamicBinding !== true || 能力.removeBinding !== true ||
          (能力.sessionScope !== undefined && typeof 能力.sessionScope !== "boolean") ||
          (能力.sessionScope === true && 能力.projectScope !== false)) return 错;
      var 表 = await 拉JSON("/api/waybill/v1/grants/overview", signal, false, {});
      if (!表.ok) return { ok: false, aborted: 表.aborted,
        error: 表.status === 401 || 表.status === 403 ? 表.error :
          { kind: "load-failed", text: "暂时无法核实绑定，请刷新重试。" } };
      数据.动态行 = 绑定行(表.数据, 能力.invitationCodes === true || 能力.invitationCancelOnly === true, 能力.sessionScope === true);
      if (!数据.动态行) return 错;
      if ("invitationMode" in 表.数据) {
        if (!能力.sessionScope || !["public", "unpaired"].includes(表.数据.invitationMode)) return 错;
        数据.invitationMode = 表.数据.invitationMode;
        if (typeof 表.数据.installId === "string" && UUID.test(表.数据.installId))
          数据.installId = 表.数据.installId;
      }
      数据.targetView = 表.数据.targetView;
      return 总;
    }

    function 校验详情结果(数据, 期望id, 期望修订) {
      if (!是对象(数据) || 数据.apiVersion !== 1) return { ok: false };
      if (typeof 数据.pluginVersion !== "string" || !数据.pluginVersion) return { ok: false };
      if (!是对象(数据.binding)) return { ok: false };
      var b = 数据.binding;
      if (typeof b.id !== "string" || b.id !== 期望id) return { ok: false };
      if (typeof b.revision !== "string" || !b.revision) return { ok: false };
      if (b.revision !== 期望修订) return { ok: false, changed: true };
      if (typeof b.legacy !== "boolean" || typeof b.bindingStatus !== "string") return { ok: false };
      if (b.title !== null && typeof b.title !== "string") return { ok: false };
      if (typeof b.sessionId !== "string" || typeof b.sessionShort !== "string") return { ok: false };
      if (typeof b.worktree !== "string" || typeof b.expectedBranch !== "string") return { ok: false };
      if (typeof b.queueDir !== "string") return { ok: false };
      if (typeof b.dynamicQuestions !== "string") return { ok: false };
      if (!是对象(b.config)) return { ok: false };
      if (b.runtime !== null && !是对象(b.runtime)) return { ok: false };
      if (!校验诊断(b.diagnostic)) return { ok: false };
      if (typeof b.state !== "string" || (b.reasonCode !== null && typeof b.reasonCode !== "string")) return { ok: false };
      return { ok: true };
    }

    var 样式 = [
      ".wb-root{container:waybill / inline-size;--wb-fg:var(--dsw-alias-label-primary,#1c2432);--wb-fg2:var(--dsw-alias-label-secondary,#4f5c70);--wb-fg3:var(--dsw-alias-label-tertiary,#647085);--wb-bg:var(--dsw-alias-bg-layer-1,#ffffff);--wb-bg2:var(--dsw-alias-bg-layer-2,#f5f6f8);--wb-border:var(--dsw-alias-border-l2,#dfe4ec);--wb-border2:var(--dsw-alias-border-l4,#e9ecf2);--wb-brand:var(--dsw-alias-brand-primary,#2a5bd7);--wb-hover:var(--dsw-alias-interactive-bg-hover,#f2f5fb);--wb-ok-bg:var(--dsw-alias-state-success-tertiary,#e6f6ef);--wb-ok-fg:var(--dsw-alias-state-success-primary,#137352);--wb-warn-bg:var(--dsw-alias-state-warn-tertiary,#fff1d8);--wb-warn-fg:var(--dsw-alias-state-warn-label,#89500b);--wb-danger-fg:var(--dsw-alias-state-error-primary,#b83932);color:var(--wb-fg);font-family:var(--dsw-font-family,system-ui,'Microsoft YaHei',sans-serif);font-size:14px;line-height:1.55;max-width:1040px;padding:8px 4px 24px;box-sizing:border-box}",
      ".wb-root *{box-sizing:border-box}",
      ".wb-header{display:flex;align-items:center;justify-content:space-between;gap:10px 16px;flex-wrap:wrap;margin-bottom:12px}",
      ".wb-titlebar{display:flex;align-items:baseline;gap:6px 10px;flex-wrap:wrap;min-width:0}",
      ".wb-root h1{margin:0;font-size:22px;line-height:1.3;letter-spacing:-.3px}",
      ".wb-meta{font-size:12px;color:var(--wb-fg3);white-space:nowrap;font-variant-numeric:tabular-nums}",
      ".wb-empty .wb-primary,.wb-empty .wb-recheck{margin-top:16px}",
      ".wb-first{justify-content:center;margin-top:16px}.wb-empty .wb-first .wb-primary{margin-top:0}.wb-first p{flex-basis:100%}",
      ".wb-dialog.wb-setup{max-width:min(440px,calc(100vw - 40px))}.wb-setup h2{margin:0 0 12px}.wb-setup p{line-height:1.65}",
      ".wb-root h2{margin:0;font-size:17px}",
      ".wb-root h3{margin:14px 0 5px;font-size:14px}",
      ".wb-hint{margin:4px 0 0;color:var(--wb-fg2);font-size:13px;overflow-wrap:anywhere}",
      ".wb-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}",
      ".wb-cleanup{display:flex;align-items:center;gap:6px 12px;flex-wrap:wrap;font-size:13px;line-height:1.5;color:var(--wb-fg2);margin:8px 0 12px}",
      ".wb-cleanup>span{flex:1 1 13em;overflow-wrap:anywhere}.wb-cleanup>span:before{content:'';display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:7px;vertical-align:2px;background:var(--wb-warn-fg)}",
      ".wb-root .wb-cleanup button{font-size:13px;padding:4px 9px;overflow-wrap:anywhere;max-width:100%}.wb-cleanup .wb-actions{max-width:100%}",
      ".wb-header .wb-actions button{padding:6px 10px;font-size:13px}",
      ".wb-root button{font:inherit;border:1px solid var(--wb-border);border-radius:8px;color:var(--wb-fg);background:var(--wb-bg);padding:7px 12px;cursor:pointer;font-weight:500}",
      ".wb-root button:hover:not(:disabled){background:var(--wb-hover)}",
      ".wb-root button:disabled{cursor:not-allowed;opacity:.75;background:var(--wb-bg2) !important;color:var(--wb-fg2) !important;border-color:var(--wb-border) !important}",
      ".wb-root button:focus-visible,.wb-root summary:focus-visible,.wb-root textarea:focus-visible,.wb-root input:focus-visible{outline:3px solid var(--wb-brand);outline-offset:2px}",
      ".wb-primary{color:var(--dsw-alias-label-primary-foreground,#fff) !important;background:var(--wb-brand) !important;border-color:var(--wb-brand) !important}",
      ".wb-text{border:none !important;background:transparent !important;color:var(--wb-brand) !important;padding:4px 6px !important}",
      ".wb-box{border:1px solid var(--wb-border);border-radius:12px;background:var(--wb-bg);overflow:visible}",
      ".wb-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:4px 14px 0}",
      ".wb-tabs{display:flex;gap:14px;flex-wrap:wrap}",
      ".wb-tabs button{border:none;background:transparent;border-radius:0;padding:9px 0 8px;border-bottom:2px solid transparent;font-size:13px;color:var(--wb-fg2)}",
      ".wb-tabs button[aria-pressed='true']{color:var(--wb-brand);border-color:currentColor}",
      ".wb-count{font-size:11px;background:var(--wb-bg2);padding:0 6px;border-radius:6px;margin-left:4px}",
      ".wb-table{width:100%;border-collapse:collapse;text-align:left;table-layout:fixed}",
      ".wb-table th,.wb-table td{padding:10px 8px;border-top:1px solid var(--wb-border2);vertical-align:middle}",
      ".wb-table th{font-size:12px;line-height:1.4;font-weight:600;padding:7px 8px;background:var(--wb-bg2);color:var(--wb-fg2);white-space:nowrap}",
      ".wb-table thead th:first-child{border-top-left-radius:11px}.wb-table thead th:last-child{border-top-right-radius:11px}",
      ".wb-table th:first-child,.wb-table td:first-child{padding-left:16px;width:38%}",
      ".wb-table th:nth-child(2),.wb-table td:nth-child(2){width:18%;white-space:nowrap}",
      ".wb-table th:nth-child(3),.wb-table td:nth-child(3){width:28%}",
      ".wb-table th:nth-child(4),.wb-table td:nth-child(4){width:16%;padding-right:16px;text-align:right;white-space:nowrap}",
      ".wb-table td:nth-child(4){white-space:normal}",
      ".wb-table tr.wb-row{cursor:pointer}",
      ".wb-table tr.wb-row:hover{background:var(--wb-hover)}",
      ".wb-table tr.wb-row:has(.wb-title-btn:focus-visible){background:var(--wb-hover)}",
      ".wb-root .wb-title-btn,.wb-title-box{box-sizing:border-box;display:flex;gap:9px;align-items:flex-start;width:100%;max-width:100%;min-width:0;padding:0;border:0;background:transparent;text-align:left;color:inherit;font:inherit;cursor:pointer}",
      ".wb-title-box{cursor:default}",
      ".wb-root .wb-title-btn:hover:not(:disabled),.wb-root .wb-title-btn:active:not(:disabled){background:transparent !important;border-color:transparent !important;color:inherit !important;box-shadow:none}",
      ".wb-root .wb-title-btn:focus:not(:focus-visible){background:transparent !important;border-color:transparent !important;color:inherit !important;box-shadow:none}",
      ".wb-root .wb-title-btn:disabled{background:transparent !important;border-color:transparent !important}",
      ".wb-root .wb-title-btn:focus-visible{outline:3px solid var(--wb-brand);outline-offset:2px;border-radius:6px}",
      ".wb-title-btn:disabled{cursor:not-allowed;opacity:.7}",
      ".wb-title-text{display:block;min-width:0;max-width:100%;flex:1 1 auto;font-weight:600}",
      ".wb-title-main{display:block;font-size:14px;line-height:1.4;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;overflow-wrap:normal;word-break:normal}",
      ".wb-sub{display:block;font-size:11.5px;line-height:1.4;color:var(--wb-fg3);margin-top:1px;font-weight:400;overflow-wrap:anywhere}",
      ".wb-badge{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:600;background:var(--wb-bg2);color:var(--wb-fg2);white-space:nowrap}",
      ".wb-badge:before{content:'';width:5px;height:5px;border-radius:50%;background:currentColor}",
      ".wb-ok{background:var(--wb-ok-bg);color:var(--wb-ok-fg)}",
      ".wb-warn{background:var(--wb-warn-bg);color:var(--wb-warn-fg)}",
      ".wb-off{background:var(--wb-bg2);color:var(--wb-fg3)}",
      ".wb-muted{color:var(--wb-fg3)}",
      ".wb-num{font-variant-numeric:tabular-nums;font-weight:600;white-space:normal;overflow-wrap:anywhere}",
      ".wb-num-unit{display:none;margin-left:2px;font-size:11px;font-weight:400;color:var(--wb-fg2)}",
      ".wb-root .wb-danger{color:var(--wb-warn-fg);background:var(--wb-warn-bg);border-color:currentColor}.wb-danger[aria-disabled=true]{opacity:.65;cursor:wait}",
      ".wb-ok{color:color-mix(in srgb,var(--wb-ok-fg) 54%,var(--wb-fg))}.wb-warn,.wb-root .wb-danger,.wb-note.wb-warn-note{color:color-mix(in srgb,var(--wb-warn-fg) 60%,var(--wb-fg))}",
      ".wb-agent{overflow-wrap:anywhere;line-height:1.4}",
      ".wb-num-cell{white-space:normal;min-width:0;overflow-wrap:anywhere}",
      ".wb-num-cell .wb-sub{text-wrap:balance}",
      ".wb-inline-warn{margin-top:3px;color:var(--wb-warn-fg);font-size:11.5px;overflow-wrap:anywhere}",
      ".wb-legacy{margin-top:14px}.wb-legacy>summary{cursor:pointer;padding:10px 14px;font-size:13px;color:var(--wb-fg2);background:var(--wb-bg)}",
      ".wb-legacy[open]>summary{border-bottom:1px solid var(--wb-border2)}",
      ".wb-legacy-note{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:8px 14px;color:var(--wb-fg3);font-size:12px}",
      ".wb-note{margin:10px 0;padding:10px 12px;border-radius:9px;background:var(--wb-bg2);color:var(--wb-fg2);font-size:12.5px;overflow-wrap:anywhere}",
      ".wb-note.wb-warn-note{background:var(--wb-warn-bg);color:var(--wb-warn-fg)}",
      ".wb-empty{padding:44px 18px;text-align:center;color:var(--wb-fg2)}",
      ".wb-empty-title{margin:0;font-size:16px;font-weight:600;color:var(--wb-fg)}",
      ".wb-empty p{margin:4px 0 0;font-size:12.5px;overflow-wrap:anywhere}",
      ".wb-blank{border:1px solid var(--wb-border);border-radius:12px;padding:32px 18px;text-align:center;background:var(--wb-bg)}",
      ".wb-blank p{margin:8px 0;color:var(--wb-fg2);overflow-wrap:anywhere}",
      ".wb-loading{padding:26px 16px;text-align:center;color:var(--wb-fg2)}",
      ".wb-footer{margin-top:12px;color:var(--wb-fg3);font-size:12px;overflow-wrap:anywhere}",
      ".wb-dialog{max-width:min(560px,94vw);width:100%;padding:20px;border-radius:12px;border:1px solid var(--wb-border);background:var(--wb-bg);color:var(--wb-fg);max-height:92vh;overflow:auto}",
      ".wb-dialog::backdrop{background:rgba(0,0,0,.48)}",
      ".wb-dialog.wb-detail{box-sizing:border-box;max-width:min(510px,94vw)}.wb-detail .wb-dialog-head{align-items:center}.wb-detail h2{font-size:18px}.wb-detail h2[tabindex='-1']:focus{outline:none}",
      ".wb-root .wb-close{display:grid;place-items:center;min-width:32px;height:32px;padding:0;background:transparent;border:0;color:var(--wb-fg2)}.wb-root .wb-close:hover{background:var(--wb-hover)}",
      ".wb-detail>div>details{border-top:1px solid var(--wb-border2);padding-top:10px;margin-top:12px}.wb-detail summary{cursor:pointer;font-size:13px}.wb-detail .wb-footer{flex-wrap:wrap}",
      ".wb-detail dl{overflow-wrap:anywhere}.wb-detail .wb-status:empty{display:none}",
      ".wb-dialog h2{margin:0}",
      ".wb-rebind h2:focus{outline:none}.wb-rebind .wb-footer{flex-wrap:wrap}.wb-rebind .wb-note.wb-warn-note{color:var(--wb-fg)}",
      "@media (min-width:480px){.wb-dialog.wb-rebind dl{grid-template-columns:82px minmax(0,1fr);gap:4px 10px;margin:8px 0;padding:10px}}",
      ".wb-ticket{display:block;margin:16px 0;padding:14px 12px;background:var(--wb-bg2);border:1px solid var(--wb-border);border-radius:9px;font:14px/1.6 ui-monospace,Consolas,monospace;word-break:break-all;user-select:all;direction:ltr}.wb-time{font-variant-numeric:tabular-nums;color:var(--wb-fg)}",
      ".wb-dialog-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:8px}",
      ".wb-dialog dl{display:grid;grid-template-columns:104px minmax(0,1fr);gap:8px 12px;margin:12px 0;padding:12px;background:var(--wb-bg2);border-radius:9px;font-size:13px}",
      ".wb-dialog dt{color:var(--wb-fg3);margin:0}",
      ".wb-dialog dd{margin:0;overflow-wrap:anywhere;word-break:break-word}",
      ".wb-dialog .wb-footer{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}",
      ".wb-project{overflow-wrap:anywhere}.wb-project .wb-footer{flex-wrap:wrap;font-size:14px}.wb-project h2:focus{outline:0}",
      ".wb-projects{display:grid;gap:8px;margin:16px 0}.wb-projects button{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 10px;text-align:left;padding:12px;align-items:center}",
      ".wb-projects small{grid-column:1/-1;color:var(--wb-fg2);font-size:13px}.wb-projects span{font-size:12px;color:var(--wb-fg2);background:var(--wb-bg2);padding:3px 7px;border-radius:6px}",
      ".wb-targets button:not(:disabled) span{color:var(--wb-brand)}.wb-root .wb-targets button:disabled{opacity:1}.wb-targets button:disabled span{font-weight:500;color:var(--wb-fg2)}",
      ".wb-targets strong,.wb-targets small{overflow-wrap:anywhere}.wb-targets small{font-variant-numeric:tabular-nums}.wb-project .wb-context{font-size:13px;margin:6px 0}",
      ".wb-project .wb-targets{max-height:48vh;grid-template-columns:minmax(0,1fr);gap:6px}.wb-project .wb-targets button{gap:1px 8px;padding:7px 10px}.wb-targets button span{grid-column:2;grid-row:1/3}.wb-targets button small{grid-column:1;grid-row:2}",
      ".wb-project .wb-preview{grid-template-columns:7em minmax(0,1fr)}.wb-project .wb-preview dt{color:var(--wb-fg2)}",
      "@media(max-width:480px){.wb-projects.wb-targets button{grid-template-columns:minmax(0,1fr)}.wb-targets button span{grid-column:1;grid-row:3;justify-self:start}.wb-project .wb-footer button{padding:6px 9px}.wb-project .wb-preview{grid-template-columns:6em minmax(0,1fr);padding:10px;gap:8px}}",
      ".wb-project .wb-search{width:100%;margin-top:14px;border:1px solid var(--wb-border);border-radius:8px;padding:8px 12px;background:var(--wb-bg);color:var(--wb-fg);font:inherit}.wb-projects{max-height:42vh;overflow:auto;padding:5px;margin:6px -5px}",
      ".wb-direct .wb-search{margin-top:8px;box-sizing:border-box}.wb-direct .wb-targets{max-height:min(45vh,390px)}.wb-direct .wb-targets button{padding:9px 12px;gap:3px 10px}.wb-direct .wb-targets small{color:var(--wb-fg2);font-weight:400}",
      "@media(min-width:320px){.wb-direct .wb-targets button{grid-template-columns:minmax(0,1fr) auto}.wb-direct .wb-targets button span{grid-column:2;grid-row:1/3;max-width:10em;text-align:right}}",
      ".wb-direct .wb-targets button:enabled span{background:none}.wb-direct .wb-targets button:disabled strong{color:var(--wb-fg2)}.wb-direct .wb-search:focus-visible{outline:2px solid var(--wb-brand);outline-offset:2px}",
      ".wb-project fieldset{border:1px solid var(--wb-border);border-radius:9px;margin:16px 0;padding:6px 12px 10px;min-width:0}.wb-project legend{font-weight:600;padding:0 4px}",
      ".wb-timeout,.wb-terms{margin:12px 0}.wb-timeout-line,.wb-timeout-line label{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.wb-timeout-line label{padding:0}.wb-timeout-line input,.wb-timeout-line select{border:1px solid var(--wb-border);border-radius:6px;background:var(--wb-bg);color:inherit;font:inherit;padding:6px 9px}.wb-timeout-line input{width:6em}.wb-terms input[type=datetime-local]{width:auto;max-width:100%}.wb-terms label{max-width:100%}.wb-timeout small,.wb-terms small{display:block;margin-top:6px;color:var(--wb-fg2)}",
      ".wb-project label{display:inline-flex;gap:7px;align-items:center;padding:6px 18px 6px 0;cursor:pointer}.wb-project input{accent-color:var(--wb-brand);margin:0}",
      ".wb-copy-text{width:100%;margin:10px 0 4px;font:12.5px/1.6 ui-monospace,Consolas,monospace;color:var(--wb-fg);background:var(--wb-bg2);border:1px solid var(--wb-border);border-radius:8px;padding:9px 10px;resize:vertical;white-space:pre-wrap;overflow-wrap:anywhere}",
      ".wb-status{margin:6px 0 0;font-size:12.5px;color:var(--wb-fg2);overflow-wrap:anywhere;min-height:18px}",
      ".wb-guide{line-height:1.65}",
      ".wb-guide p{margin:7px 0;overflow-wrap:anywhere;font-size:13.5px}",
      ".wb-guide .wb-guide-top{position:sticky;top:-20px;background:var(--wb-bg);padding:4px 0 8px;z-index:1}",
      ".wb-guide textarea{width:100%;font:inherit;font-size:13px;line-height:1.6;border:1px solid var(--wb-border);background:var(--wb-bg2);border-radius:9px;resize:vertical;padding:9px;color:var(--wb-fg)}",
      ".wb-guide details{margin:8px 0}",
      ".wb-guide summary{cursor:pointer;color:var(--wb-brand);font-size:13px}",
      ".wb-guide .wb-plan{margin:8px 0;padding:8px 10px;border-radius:8px;background:var(--wb-bg2);color:var(--wb-fg2);font-size:12.5px}",
      ".wb-kv{display:grid;grid-template-columns:minmax(120px,1fr) 2fr;gap:4px 12px;margin:8px 0 0;font-size:12.5px}",
      ".wb-kv dt{color:var(--wb-fg3);margin:0;overflow-wrap:anywhere}",
      ".wb-kv dd{margin:0;overflow-wrap:anywhere;word-break:break-word}",
      ".wb-root code{font-family:ui-monospace,Consolas,monospace;font-size:12.5px;overflow-wrap:anywhere;word-break:break-word}",
      "@media (max-width:640px){.wb-root{padding:4px 0 18px}.wb-header{gap:8px}.wb-titlebar{gap:4px 8px}.wb-root h1{font-size:20px}.wb-head{padding:4px 12px 0}}",
      "@container waybill (width < 640px){.wb-table th,.wb-table td{padding:9px 5px}.wb-table th{padding:6px 5px;font-size:11px}.wb-table th:first-child,.wb-table td:first-child{padding-left:11px;width:31%}.wb-table th:nth-child(2),.wb-table td:nth-child(2){width:21%}.wb-table th:nth-child(3),.wb-table td:nth-child(3){width:30%}.wb-table th:nth-child(4),.wb-table td:nth-child(4){width:18%;padding-right:10px}.wb-title-main{font-size:13.5px}.wb-agent{font-size:12.5px}.wb-table .wb-badge{font-size:11px;padding:1px 5px;gap:4px}.wb-num-cell .wb-sub{font-size:11px;line-height:1.3}}",
      "@container waybill (width < 480px){.wb-table thead{display:none}.wb-table,.wb-table tbody{display:block;width:100%}.wb-table tbody tr{display:grid;grid-template-columns:minmax(0,5.6em) minmax(0,1fr) minmax(0,5em);grid-template-rows:auto auto;gap:1px 8px;padding:8px 10px;border-top:1px solid var(--wb-border2);align-items:center}.wb-table tbody td,.wb-table tbody td:nth-child(1),.wb-table tbody td:nth-child(2),.wb-table tbody td:nth-child(3),.wb-table tbody td:nth-child(4){display:block;border:0;padding:0;width:auto;min-width:0;text-align:left;white-space:normal}.wb-table tbody td:nth-child(1){grid-column:1/3;grid-row:1/3;display:grid;grid-template-columns:subgrid;grid-template-rows:subgrid;align-items:center;min-width:0;padding:0}.wb-table tbody td:nth-child(2){grid-column:3;grid-row:1;justify-self:end;align-self:start;width:auto;padding:0}.wb-table tbody td:nth-child(2) .wb-badge{display:flex;max-width:100%;white-space:normal;text-align:right;align-items:center}.wb-table tbody td:nth-child(3){grid-column:2;grid-row:2;min-width:0;font-size:11px;line-height:1.45;overflow-wrap:anywhere}.wb-table tbody td:nth-child(4){grid-column:3;grid-row:2;justify-self:end;align-self:end;width:auto;padding:0;text-align:right;min-width:0;overflow-wrap:anywhere}.wb-table tbody .wb-title-btn,.wb-table tbody .wb-title-box{grid-column:1/3;grid-row:1;width:100%;min-width:0;gap:0}.wb-table tbody .wb-title-text{min-width:0;width:100%}.wb-table tbody .wb-title-main{font-size:13.5px;line-height:1.35}.wb-table tbody td:first-child > .wb-sub{grid-column:1;grid-row:2;min-width:0;margin-top:0;font-size:11px;line-height:1.4;white-space:normal;overflow-wrap:anywhere}.wb-table tbody td:nth-child(4) .wb-sub{white-space:normal;overflow-wrap:anywhere;text-wrap:balance}.wb-table tbody .wb-num-unit{display:inline}.wb-table tbody td:nth-child(4) .wb-num{max-width:100%;white-space:normal;overflow-wrap:anywhere}.wb-table tbody .wb-title-box{display:flex;align-items:flex-start}}",
      "@media (max-width:640px){.wb-dialog{padding:16px}.wb-dialog dl{grid-template-columns:1fr}.wb-guide .wb-guide-top{top:-16px}}",
      ".wb-workspaces{max-height:min(45vh,390px);overflow-y:auto;overflow-x:hidden;margin:8px 0 0;display:grid;align-content:start;grid-auto-rows:max-content;gap:3px;min-width:0;padding:0 2px 0 0;box-sizing:border-box}",
      ".wb-workspace-group{min-width:0}",
      ".wb-root .wb-group-head{display:flex;align-items:center;gap:6px;width:100%;min-width:0;min-height:26px;margin:0;padding:4px 6px;border:0;border-radius:5px;background:transparent;color:var(--wb-fg2);font:inherit;font-size:12px;line-height:16px;font-weight:600;text-align:left;cursor:pointer;box-sizing:border-box}",
      ".wb-root .wb-group-head:hover:not(:disabled){background:var(--wb-hover)}",
      ".wb-root .wb-group-head:focus-visible{outline:2px solid var(--wb-brand);outline-offset:-2px}",
      ".wb-group-chevron{flex:0 0 auto;width:12px;text-align:center;font-size:10px;line-height:16px;color:var(--wb-fg3)}",
      ".wb-group-folder{flex:0 0 auto;width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center;color:var(--wb-fg3)}",
      ".wb-group-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".wb-group-count{flex:0 0 auto;font-size:11px;font-weight:500;line-height:16px;color:var(--wb-fg3);font-variant-numeric:tabular-nums}",
      ".wb-workspaces .wb-targets{display:grid;grid-template-columns:minmax(0,1fr);gap:1px;max-height:none;overflow:visible;margin:1px 0 0;padding:0}",
      ".wb-direct .wb-workspaces .wb-target-row{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,auto);align-items:center;gap:0 8px;width:100%;min-width:0;min-height:28px;margin:0;padding:4px 8px 4px 46px;border:0;border-radius:5px;background:transparent !important;color:var(--wb-fg) !important;font-weight:400;line-height:18px;text-align:left;box-shadow:none;overflow:hidden;cursor:pointer}",
      ".wb-direct .wb-workspaces .wb-target-row:hover:not(:disabled){background:var(--wb-hover) !important}",
      ".wb-direct .wb-workspaces .wb-target-row:disabled{cursor:not-allowed;opacity:1 !important;border-color:transparent !important;background:transparent !important;color:var(--wb-fg2) !important}",
      ".wb-root .wb-direct .wb-workspaces .wb-target-row:focus-visible{outline:2px solid var(--wb-brand);outline-offset:-2px}",
      ".wb-direct .wb-workspaces .wb-target-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:18px;font-weight:500;color:var(--wb-fg)}",
      ".wb-direct .wb-workspaces .wb-target-short{grid-column:auto;grid-row:auto;flex:0 0 auto;max-width:none;overflow:visible;text-overflow:clip;white-space:nowrap;color:var(--wb-fg2);font-size:12px;line-height:18px;font-weight:400;font-variant-numeric:tabular-nums}",
      ".wb-direct .wb-workspaces .wb-target-tail{grid-column:auto;grid-row:auto;justify-self:end;min-width:0;max-width:100%;background:none !important;padding:0 !important;border-radius:0 !important;font-size:12px;line-height:18px;font-weight:400;color:var(--wb-fg2)}",
      ".wb-direct .wb-workspaces .wb-target-arrow{color:var(--wb-brand);white-space:nowrap}",
      ".wb-direct .wb-workspaces .wb-target-reason{white-space:normal;overflow-wrap:anywhere;text-align:right}",
      ".wb-direct .wb-workspaces .wb-target-row:disabled .wb-target-title{color:var(--wb-fg2)}",
      "@media(max-width:360px){.wb-direct .wb-workspaces .wb-target-row{padding-left:44px;column-gap:6px}.wb-direct .wb-workspaces .wb-target-row:disabled{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:'title short' 'reason reason';row-gap:2px;align-items:start}.wb-direct .wb-workspaces .wb-target-row:disabled .wb-target-title{grid-area:title}.wb-direct .wb-workspaces .wb-target-row:disabled .wb-target-short{grid-area:short;align-self:start}.wb-direct .wb-workspaces .wb-target-row:disabled .wb-target-reason{grid-area:reason;justify-self:start;text-align:left}.wb-root .wb-group-head{padding-left:4px}}",
    ].join("");

    // 仅在用户打开时读取候选目标。刷新总览不能延长选择页的五分钟时限。
    var 项目动作 = new Map([...动作名, ["nudge", "催促"],
      ["cancel", "取消任务"], ["interrupt", "中断任务"], ["subscribe", "订阅事件"]]);
    function 项目文本(x) { return typeof x === "string" && !!x.trim() && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(x); }
    function 项目编号(x) { return typeof x === "string" && UUID.test(x); }
    function 期限有效(t) { return Number.isSafeInteger(t) && t > Date.now() && Number.isFinite(new Date(t).getTime()); }
    function 规则有效(r, cwd) {
      return 是对象(r) && r.cwd === cwd && 项目文本(r.worktree) && 项目文本(r.branch) && 期限有效(r.expiresAt) &&
        Array.isArray(r.actions) && r.actions.length > 0 && new Set(r.actions).size === r.actions.length && r.actions.every(a => 项目动作.has(a));
    }
    function 项目列表有效(x) {
      if (!期限有效(x.selectBy) || x.selectBy > Date.now() + 300000 || !Array.isArray(x.items)) return false;
      var ids = new Set(), 标识 = new Set();
      function 唯一(id) {
        if (!项目编号(id) || ids.has(id)) return false;
        ids.add(id);
        return true;
      }
      return x.items.every(p => {
        if (!是对象(p) || !项目文本(p.title) || !项目文本(p.cwd)) return false;
        var key = JSON.stringify([p.title, p.cwd]);
        if (标识.has(key)) return false;
        标识.add(key);
        if (p.blocked === "waybill-data") return p.rule === null && p.targetsId === undefined && p.choiceId === undefined;
        return (p.rule === null ? p.targetsId === undefined : 规则有效(p.rule, p.cwd) && 唯一(p.targetsId)) &&
          (p.blocked === "host-policy" ? !!p.rule && p.choiceId === undefined : p.blocked === undefined && 唯一(p.choiceId));
      });
    }

    var 不可选择 = new Map([["legacy", "旧版队列仍在使用"], ["unfinished", "旧任务尚未收尾"],
      ["pending", "正在等待绑定"], ["bound", "已绑定"]]);
    function 对话列表有效(x, p) {
      if (!Array.isArray(x.items)) return false;
      var 短号 = new Set(), 编号 = new Set([p?.targetsId, x.targetView]);
      var 短名 = p?.rule.worktree.split(/[\\/]/).pop();
      return x.items.every(r => {
        if (!是对象(r) || !项目文本(r.title) || !项目文本(r.sessionShort) || 短号.has(r.sessionShort) ||
            (p ? r.branch !== p.rule.branch || r.worktreeShort !== 短名 : !对话摘要有效(r))) return false;
        短号.add(r.sessionShort);
        if (r.blocked !== null) return 不可选择.has(r.blocked) && r.choiceId === undefined;
        if (!项目编号(r.choiceId) || 编号.has(r.choiceId)) return false;
        编号.add(r.choiceId);
        return true;
      });
    }
    // 只响应最上层弹窗的一次完整外点。等 click 送达再关闭，避免松手穿透到下层。
    function 弹窗交互(关闭) {
      function 最上层(el) {
        var 列 = el.closest(".wb-root")?.querySelectorAll("dialog[open]");
        return !!列?.length && 列[列.length - 1] === el;
      }
      function 在外部(e) {
        if (e.target !== e.currentTarget || e.button !== 0 || !最上层(e.currentTarget)) return false;
        var r = e.currentTarget.getBoundingClientRect();
        return e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom;
      }
      function 放弃(e) { e.currentTarget.wbOutside = null; }
      function 同一次(e) {
        var x = e.currentTarget.wbOutside;
        return x && x.id === e.pointerId && Math.abs(e.clientX - x.x) <= 6 && Math.abs(e.clientY - x.y) <= 6;
      }
      return {
        onPointerDown(e) {
          e.currentTarget.wbOutside = e.isPrimary && 在外部(e)
            ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
        },
        onPointerMove(e) { if (!同一次(e)) 放弃(e); },
        onPointerUp(e) {
          if (同一次(e) && 在外部(e)) e.currentTarget.wbOutside.松开 = true;
          else 放弃(e);
        },
        onPointerCancel: 放弃, onWheel: 放弃, onScrollCapture: 放弃,
        onClick(e) {
          var x = e.currentTarget.wbOutside;
          放弃(e);
          if (!x?.松开 || !在外部(e) || e.detail === 0) return;
          e.preventDefault();
          e.stopPropagation();
          关闭();
        },
        onKeyDown(e) { if (e.key === "Escape") e.stopPropagation(); },
        onCancel(e) {
          e.preventDefault();
          e.stopPropagation();
          if (最上层(e.currentTarget)) 关闭();
        },
        onClose: 关闭
      };
    }

    function 详情标题(id, 标题, 关闭, 禁用 = false) {
      return h("div", { className: "wb-dialog-head" },
        h("h2", { id, tabIndex: -1 }, 标题),
        h("button", { type: "button", className: "wb-close", "aria-label": "关闭", title: "关闭", disabled: 禁用, onClick: 关闭 },
          h("svg", { width: 18, height: 18, viewBox: "0 0 20 20", "aria-hidden": true },
            h("path", { d: "M5 5l10 10M15 5L5 15", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" }))));
    }

    // 用户关窗后保留原请求和身份检查。只记请求对象，不保存答复或原码。
    var 已收起 = new WeakSet();
    function 收起提交(请求, 显示, 归还) {
      已收起.add(请求);
      显示(null);
      归还();
    }

    function 工作区分组降级(候选们, 原因) {
      var 行们 = Array.isArray(候选们) ? 候选们.slice() : [];
      return { 状态: "降级", 原因: 原因, 组们: [], 未分组: 行们, 顺序: 行们 };
    }

    function 整理工作区分组(候选们, targetView, 工作区快照) {
      var 原行 = Array.isArray(候选们) ? 候选们.slice() : [];
      try {
        if (!是对象(工作区快照) || 工作区快照.phase !== "ready" || 工作区快照.state !== "idle" ||
            工作区快照.error !== null || !Array.isArray(工作区快照.items)) return 工作区分组降级(原行, "unavailable");
        if (typeof targetView !== "string" || !targetView) return 工作区分组降级(原行, "invalid");
        var 置顶们 = 工作区快照.pinnedSessionIds === undefined || 工作区快照.pinnedSessionIds === null
          ? [] : 工作区快照.pinnedSessionIds;
        if (!Array.isArray(置顶们)) return 工作区分组降级(原行, "invalid");
        var 置顶键 = new Set();
        for (var p = 0; p < 置顶们.length; p++) {
          if (typeof 置顶们[p] !== "string" || !置顶们[p]) return 工作区分组降级(原行, "invalid");
          置顶键.add(侧栏哈希同步(JSON.stringify([targetView, 置顶们[p]])));
        }
        function 置顶排序(行们) {
          var 前置 = [], 其余 = [];
          for (var q = 0; q < 行们.length; q++) {
            if (置顶键.has(行们[q].displayKey)) 前置.push(行们[q]);
            else 其余.push(行们[q]);
          }
          return 前置.concat(其余);
        }
        var 键到行 = new Map();
        for (var i = 0; i < 原行.length; i++) {
          var 行 = 原行[i];
          if (!是对象(行) || typeof 行.displayKey !== "string" || !/^[0-9a-f]{64}$/.test(行.displayKey))
            return 工作区分组降级(原行, "missing-key");
          if (键到行.has(行.displayKey)) return 工作区分组降级(原行, "duplicate");
          键到行.set(行.displayKey, 行);
        }
        var 已用行 = new Set(), 已用工作区 = new Set(), 已用会话 = new Set(), 组们 = [];
        for (var w = 0; w < 工作区快照.items.length; w++) {
          var 项 = 工作区快照.items[w];
          if (!是对象(项) || typeof 项.workspaceId !== "string" || !项.workspaceId ||
              typeof 项.title !== "string" || !项.title.trim() || !Array.isArray(项.sessionIds) ||
              项.sessionIds.some(function (id) { return typeof id !== "string" || !id; }))
            return 工作区分组降级(原行, "invalid");
          if (已用工作区.has(项.workspaceId)) return 工作区分组降级(原行, "duplicate");
          已用工作区.add(项.workspaceId);
          var 组行 = [];
          for (var s = 0; s < 项.sessionIds.length; s++) {
            var 会话 = 项.sessionIds[s];
            if (已用会话.has(会话)) return 工作区分组降级(原行, "duplicate");
            已用会话.add(会话);
            var 摘要 = 侧栏哈希同步(JSON.stringify([targetView, 会话]));
            var 匹配行 = 键到行.get(摘要);
            if (!匹配行) continue;
            if (已用行.has(匹配行)) return 工作区分组降级(原行, "ambiguous");
            已用行.add(匹配行);
            组行.push(匹配行);
          }
          if (组行.length) 组们.push({ 键: "组-" + 组们.length, 标题: 项.title, 行们: 置顶排序(组行) });
        }
        var 未分组原序 = [];
        for (var k = 0; k < 原行.length; k++) if (!已用行.has(原行[k])) 未分组原序.push(原行[k]);
        var 未分组 = 置顶排序(未分组原序), 顺序 = [];
        for (var g = 0; g < 组们.length; g++) {
          for (var r = 0; r < 组们[g].行们.length; r++) 顺序.push(组们[g].行们[r]);
        }
        for (var u = 0; u < 未分组.length; u++) 顺序.push(未分组[u]);
        return { 状态: "分组", 原因: null, 组们: 组们, 未分组: 未分组, 顺序: 顺序 };
      } catch (e) {
        return 工作区分组降级(原行, "exception");
      }
    }

    function use目标选择(失权, 归还, 提醒, 可选对话, 签发, 公开模式, 生成邀请, 读取工作区) {
      var [页, 显示] = useState(null);
      var 当前 = useRef(null), 对话框 = useRef(null);
      function 更新(x) {
        当前.current?.控制?.abort();
        当前.current = x;
        显示(x);
      }
      function 清除() {
        if (!当前.current) return;
        if (当前.current.批准中) 提醒("项目确认已提交，结果尚未核实。请重新打开「新增绑定」查看现行范围。");
        更新(null);
      }
      function 关闭() { 清除(); 归还(); }
      function 失败(说明) { 更新({ 步骤: "错误", 说明, 直选: 当前.current?.直选 }); }
      function 过期() { 失败(当前.current?.直选 ? "对话选择已过期，请重新读取。" : "项目选择或授权已到期，请重新读取项目。"); }
      function 有效() {
        if (页 !== 当前.current || document.visibilityState !== "visible") return false;
        if (页?.截止 && !期限有效(页.截止)) { 过期(); return false; }
        return true;
      }

      async function 请求(op, body, 消息, 接收, 入口 = "projects") {
        var 直选 = 入口 === "sessions";
        var 中 = { 步骤: "加载", 消息, 控制: new AbortController(), 批准中: body.decision === "approve", 直选,
          对话: 入口 !== "projects" || op === "resume" };
        更新(中);
        var 结果 = await 拉JSON("/api/waybill/v1/" + 入口 + "/" + op, 中.控制.signal, false, body);
        if (当前.current !== 中 || 中.控制.signal.aborted) return;
        if (结果.status === 401 || 结果.status === 403) { 失权(结果.error); return; }
        if (已收起.has(中)) {
          更新(null);
          提醒(结果.ok && 结果.数据.ok === true && 结果.数据.applied === true
            ? "项目范围已确认。需要绑定时请重新打开新增绑定。"
            : "无法确认项目授权结果，请重新读取项目核对现行范围。");
          return;
        }
        if (!结果.ok || 结果.数据.ok !== true) {
          if (直选) return 失败(不可选择.has(结果.reason) ? "无法选择该对话，" + 不可选择.get(结果.reason) + "。" :
            "无法核实对话或选择已失效，请重新读取。");
          if (结果.reason === "waybill-data") return 失败("该项目的 Git 工作树与 Waybill 数据目录重叠。请选择其他项目。");
          if (入口 === "targets") {
            if (不可选择.has(结果.reason)) return 失败("无法选择该对话，" + 不可选择.get(结果.reason) + "。");
            if (["worktree", "branch", "path-alias", "git-unavailable"].includes(结果.reason))
              return 失败("无法核实 Git 工作树或允许分支。请检查项目目录和当前分支。");
            return 失败("无法核实对话或选择已失效，请重新读取项目。");
          }
          if (中.批准中) return 失败("无法确认项目授权结果。请重新读取项目，核对现行范围。");
          if (op === "resume") return 失败("项目范围已确认，但无法继续选择。请重新读取项目并核对当前分支。");
          if (op === "preview" && 结果.status === 409) return 失败("无法核实项目。请检查选择是否过期、目录是否为 Git 工作树内的真实路径，以及当前是否在分支上。");
          return 失败("项目请求未完成，页面或权限可能已变化。请重新读取项目。");
        }
        接收(结果.数据);
      }
      function 读取() {
        if (当前.current?.控制 || document.visibilityState !== "visible") return;
        void 请求("list", {}, "正在读取 DSH 项目…", x => {
          if (!项目列表有效(x)) return 失败("无法核实项目列表或有效期，请重新读取。");
          更新({ 步骤: "列表", items: x.items, 截止: x.selectBy, 搜索: "" });
        });
      }
      function 选择(p) {
        if (!有效() || p.blocked === "waybill-data") return;
        if (p.rule) {
          if (!期限有效(p.rule.expiresAt)) return 过期();
          更新({ 步骤: "已有", p, rule: p.rule, selectBy: 页.截止, 截止: Math.min(页.截止, p.rule.expiresAt) });
        } else 更新({ 步骤: "设置", p, mode: "status", hours: 1, 截止: 页.截止 });
      }
      function 读取直选() {
        if (当前.current?.控制 || document.visibilityState !== "visible") return;
        void 请求("list", {}, "正在读取 DSH 对话…", x => {
          if (!期限有效(x.confirmBy) || x.confirmBy > Date.now() + 300000 || !项目编号(x.targetView) ||
              !对话列表有效(x)) return 失败("无法核实对话列表或有效期，请重新读取。");
          var 分组 = null;
          if (公开模式) {
            try {
              var 工作区快照 = typeof 读取工作区 === "function" ? 读取工作区() : null;
              分组 = 整理工作区分组(x.items, x.targetView, 工作区快照);
            } catch (错误) {
              分组 = 工作区分组降级(x.items, "exception");
            }
          }
          更新({ 步骤: "对话", 直选: true, 公开: 公开模式, items: x.items,
            ...(公开模式 ? { 分组: 分组 } : {}), 搜索: "", 收起组: [], 搜索收起组: [], 截止: x.confirmBy, targetView: x.targetView });
        }, "sessions");
      }
      function 预览直选(r, 组标题) {
        if (r.blocked !== null || !项目编号(r.choiceId)) return;
        var 展示工作区 = typeof 组标题 === "string" ? 组标题 : null;
        void 请求("preview", { choiceId: r.choiceId, ...(页.公开 && { flow: "public" }) }, "正在核对对话…", x => {
          if (!期限有效(页.截止)) return 过期();
          if ((x.timeoutMinutes !== undefined && x.timeoutMinutes !== null) || !同一对话摘要(x, r) || !是对话动作(x.actions) || x.disableDynamicQuestions !== true ||
              !项目编号(x.targetView) || !项目编号(x.selectionId) ||
              new Set([页.targetView, r.choiceId, x.targetView, x.selectionId]).size !== 4 ||
              x.confirmBy !== 页.截止 || (页.公开 ?
                x.flow !== "public" || x.bindingUntil !== null || x.timeoutMinutes !== null || "expiresAt" in x :
                "flow" in x || "bindingUntil" in x || !期限有效(x.expiresAt) || x.expiresAt > Date.now() + 对话最长时限)) {
            return 失败("对话或权限与选择不一致，请重新读取。");
          }
          if (页.公开) return 更新({ 步骤: "预览", 直选: true, 公开: true, 截止: 页.截止,
            title: r.title, sessionShort: r.sessionShort, 工作区: 展示工作区,
            targetView: x.targetView, selectionId: x.selectionId,
            bindingUntil: null, timeoutMinutes: null });
          更新({ 步骤: "预览", 直选: true, 时限输入: x.timeoutMinutes, 截止: Math.min(页.截止, x.expiresAt), title: x.title,
            sessionShort: x.sessionShort, targetView: x.targetView, selectionId: x.selectionId, expiresAt: x.expiresAt });
        }, "sessions");
      }
      function 对话请求(r, 组标题) {
        if (!可选对话 || !有效()) return;
        if (页.直选) return r ? 预览直选(r, 组标题) : 读取直选();
        读取对话(页, r);
      }
      function 切换组(键) {
        if (!有效()) return;
        var 搜索中 = !!页.搜索.trim();
        var 字段 = 搜索中 ? "搜索收起组" : "收起组";
        var 收起 = Array.isArray(页[字段]) ? 页[字段].slice() : [];
        var i = 收起.indexOf(键);
        if (i >= 0) 收起.splice(i, 1); else 收起.push(键);
        更新({ ...页, [字段]: 收起 });
      }
      function 文件夹图标() {
        return h("svg", { viewBox: "0 0 16 16", width: "14", height: "14", "aria-hidden": "true", focusable: "false" },
          h("path", { d: "M1.5 4.5A1.5 1.5 0 013 3h3l1.2 1.2H13a1.5 1.5 0 011.5 1.5v6.3A1.5 1.5 0 0113 13.5H3a1.5 1.5 0 01-1.5-1.5z", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinejoin: "round" }));
      }
      function 读取对话({ p, selectBy, 截止, targetView }, r) {
        var choiceId = r ? r.choiceId : p.targetsId;
        if (!项目编号(choiceId) || (r && r.blocked !== null)) return;
        void 请求(r ? "preview" : "list", { choiceId }, r ? "正在核对对话与 Git 分支…" : "正在读取可选对话…", x => {
          if (!期限有效(截止)) return 过期();
          if (x.confirmBy !== selectBy || !项目编号(x.targetView) || x.targetView === targetView ||
              x.targetView === choiceId) return 失败("对话选择页或期限不一致，请重新读取项目。");
          var 新页 = { p, selectBy, 截止, targetView: x.targetView };
          if (!r) {
            if (!对话列表有效(x, p)) return 失败("无法核实对话列表，请重新读取项目。");
            更新({ ...新页, 步骤: "对话", items: x.items, 搜索: "" });
            return;
          }
          if (!项目编号(x.selectionId) || [choiceId, p.targetsId, x.targetView].includes(x.selectionId) ||
              x.title !== r.title || x.sessionShort !== r.sessionShort || x.cwd !== p.cwd ||
              x.worktree !== p.rule.worktree || x.branch !== p.rule.branch || x.expiresAt !== p.rule.expiresAt ||
              JSON.stringify(x.actions) !== JSON.stringify(p.rule.actions) || x.disableDynamicQuestions !== true) {
            return 失败("对话或权限与选择不一致，请重新核对项目。");
          }
          更新({ ...新页, 步骤: "预览", title: x.title, sessionShort: x.sessionShort,
            selectionId: 签发 ? x.selectionId : undefined });
        }, "targets");
      }
      function 核对选择(原页, 数据) {
        var x = 当前.current;
        if (!x) return;
        if (x.直选 && (数据.invitationMode === "unpaired" ||
            (x.targetView && !!x.公开 !== (数据.invitationMode === "public")))) return 清除();
        if (!!x.直选 !== (数据.capabilities.sessionScope === true) ||
            (x.直选 && 数据.capabilities.invitationCodes !== true)) return 清除();
        if (数据.capabilities.targetSelection !== true && (x.对话 || x.targetView)) return 清除();
        if (数据.capabilities.invitationCodes !== true && x.selectionId) return 清除();
        // 只用本页打开之后发起的轮询核对本页，避免旧响应取消刚完成的选择。
        if (原页 && x.targetView === 原页 && 数据.targetView !== 原页)
          失败(x.直选 ? "对话选择已更新或失效，请重新读取。" : "对话选择已更新或失效，请重新读取项目。");
      }
      function 预览() {
        if (!有效()) return;
        var { p, mode, hours, 截止 } = 页;
        var 开始 = Date.now();
        void 请求("preview", { choiceId: p.choiceId, mode, hours }, "正在核实工作树与分支…", x => {
          var 预期动作 = mode === "status" ? ["status"] : mode === "delivery" ? ["dispatch", "status", "result", "evidence"] : ["dispatch", "status"];
          if (x.title !== p.title || x.cwd !== p.cwd || x.previous !== null || !项目编号(x.reviewId) ||
              x.confirmBy !== 截止 || !期限有效(截止) || !规则有效(x.rule, p.cwd) ||
              x.rule.expiresAt < 开始 + hours * 3600000 || x.rule.expiresAt > Date.now() + hours * 3600000 ||
              JSON.stringify(x.rule.actions) !== JSON.stringify(预期动作)) {
            return 失败("项目、权限或期限与选择不一致，已停止确认。请重新读取项目。");
          }
          更新({ 步骤: "核对", p, rule: x.rule, reviewId: x.reviewId, 续选: 可选对话 && x.canResume === true, 截止 });
        });
      }
      function 确认范围() {
        if (!有效()) return;
        void 请求("decide", { reviewId: 页.reviewId, decision: "approve",
          ...(页.续选 && { continueToTargets: true }) }, "正在确认项目范围…", x => {
            if (x.applied !== true) return 失败("无法核实处理结果，请重新读取项目。");
            if (页.续选) {
              var { p, rule, reviewId } = 页;
              var selectBy = Math.min(页.截止, rule.expiresAt);
              if (!期限有效(selectBy) || !项目编号(x.resumeId) || [reviewId, p.choiceId].includes(x.resumeId))
                return 失败("项目范围已确认，请重新读取项目核对当前范围。");
              return void 请求("resume", { resumeId: x.resumeId }, "正在核对项目与分支…", y => {
                if (y.selectBy !== selectBy || !期限有效(selectBy) || !项目编号(y.targetsId) ||
                    [reviewId, p.choiceId, x.resumeId].includes(y.targetsId) || y.title !== p.title || y.cwd !== p.cwd ||
                    !规则有效(y.rule, p.cwd) || y.rule.worktree !== rule.worktree || y.rule.branch !== rule.branch ||
                    y.rule.expiresAt !== rule.expiresAt || JSON.stringify(y.rule.actions) !== JSON.stringify(rule.actions))
                  return 失败("项目或权限已变化，请重新读取项目。");
                读取对话({ p: { title: p.title, cwd: p.cwd, rule, targetsId: y.targetsId }, selectBy, 截止: selectBy });
              });
            }
            更新({ 步骤: "完成", p: 页.p, rule: 页.rule, 截止: 页.rule.expiresAt });
          });
      }
      function 取消() {
        if (当前.current !== 页) return;
        if (页.批准中) return 收起提交(页, 显示, 归还);
        关闭();
      }
      useEffect(() => () => { 当前.current?.控制?.abort(); 当前.current = null; }, []);
      useEffect(() => {
        if (!页) return;
        var el = 对话框.current;
        if (!el.open) el.showModal();
        el.scrollTop = 0;
        el.querySelector("h2").focus();
      }, [页?.步骤]);
      useEffect(() => {
        if (!页?.截止) return;
        var timer = setTimeout(() => { if (当前.current === 页) 过期(); }, Math.max(0, 页.截止 - Date.now()));
        return () => clearTimeout(timer);
      }, [页]);

      function 按钮(名, 操作, 主要, disabled) {
        return h("button", { type: "button", disabled, className: 主要 ? "wb-primary" : "", onClick: 操作 }, 名);
      }
      function 时间(t) { return new Date(t).toLocaleString("zh-CN", { hour12: false }); }
      function 选项(标题, 名, 值们) {
        return h("fieldset", null, h("legend", null, 标题), 值们.map(([值, 文案]) =>
          h("label", { key: 值 }, h("input", { type: "radio", name: 名, checked: 页[名] === 值,
            onChange: () => { if (有效()) 更新({ ...页, [名]: 值 }); } }), 文案)));
      }
      function 渲染对话行(x, 组标题) {
        if (typeof 组标题 === "string") {
          var 可选 = x.blocked === null;
          return h("button", { key: x.sessionShort, type: "button", className: "wb-target-row wb-tree-row",
            title: x.title, disabled: !可选,
            "aria-label": 可选 ? "查看预览：" + x.title + (x.title !== x.sessionShort ? "，" + x.sessionShort : "") : undefined,
            onClick: () => 对话请求(x, 组标题) },
            h("strong", { className: "wb-target-title", title: x.title }, x.title),
            x.title !== x.sessionShort && h("small", { className: "wb-target-short" }, x.sessionShort),
            h("span", { className: 可选 ? "wb-target-tail wb-target-arrow" : "wb-target-tail wb-target-reason",
              "aria-hidden": 可选 ? "true" : undefined }, 可选 ? "›" : 不可选择.get(x.blocked)));
        }
        return h("button", { key: x.sessionShort, type: "button", disabled: x.blocked !== null, onClick: () => 对话请求(x, null) },
          h("strong", null, x.title),
          h("span", null, 不可选择.get(x.blocked) || "查看预览 ›"),
          (!页.直选 || x.title !== x.sessionShort) && h("small", null, 页.直选 ? x.sessionShort :
            [x.worktreeShort, x.branch, x.title === x.sessionShort ? "" : x.sessionShort].filter(Boolean).join(" · ")));
      }
      function 内容() {
        var { 步骤, p, rule } = 页;
        if (步骤 === "加载") return h("p", { role: "status" }, 页.消息);
        if (步骤 === "错误") return h("p", { className: "wb-note wb-warn-note", role: "alert" }, 页.说明);
        if (步骤 === "对话") {
          var 关键词 = 页.搜索.trim().toLowerCase();
          var 已分组 = 页.直选 && 页.公开 && 页.分组 && 页.分组.状态 === "分组" && Array.isArray(页.分组.组们);
          if (已分组) {
            var 原始组 = 页.分组.组们.slice();
            var 未分组行 = Array.isArray(页.分组.未分组) ? 页.分组.未分组 : [];
            if (未分组行.length) 原始组.push({ 键: "未分组", 标题: "未分组", 行们: 未分组行 });
            var 总行数 = 未分组行.length;
            for (var 计组 = 0; 计组 < 页.分组.组们.length; 计组++) 总行数 += 页.分组.组们[计组].行们.length;
            var 总组数 = 页.分组.组们.length + (未分组行.length ? 1 : 0);
            var 列表高度 = Math.max(0, 总组数 * 27 + 总行数 * 29 + Math.max(0, 总组数 - 1) * 3);
            var 收起组 = Array.isArray(页.收起组) ? 页.收起组 : [];
            var 搜索收起组 = Array.isArray(页.搜索收起组) ? 页.搜索收起组 : [];
            var 可见组 = [];
            for (var gi = 0; gi < 原始组.length; gi++) {
              var 当前组 = 原始组[gi];
              var 标题命中 = !关键词 || 当前组.标题.toLowerCase().includes(关键词);
              var 展示行 = 当前组.行们;
              if (关键词 && !标题命中)
                展示行 = 展示行.filter(x => x.title.toLowerCase().includes(关键词) || x.sessionShort.toLowerCase().includes(关键词));
              if (!展示行.length) continue;
              var 展开 = 关键词 ? !搜索收起组.includes(当前组.键) : !收起组.includes(当前组.键);
              可见组.push({ 组: 当前组, 行们: 展示行, 展开: 展开 });
            }
            return h(React.Fragment, null,
              h("p", { className: "wb-hint" }, "只显示已加载且未归档的对话。同名时请核对短号。"),
              页.items.length > 0 && h("input", { type: "search", className: "wb-search", "aria-label": "筛选对话",
                placeholder: "按工作区、标题或短号筛选", autoComplete: "off", value: 页.搜索,
                onChange: ev => { if (有效()) 更新({ ...页, 搜索: ev.target.value, 搜索收起组: [] }); } }),
              页.items.length > 0 ? h("div", { className: "wb-workspaces", style: { height: 列表高度 + "px" } },
                可见组.length ? 可见组.map(function (项) {
                  var 组 = 项.组, 行们 = 项.行们, 展开 = 项.展开;
                  var 列表标识 = "wb-ws-" + 组.键;
                  return h("section", { className: "wb-workspace-group", key: 组.键, "data-wb-group": 组.键 },
                    h("button", { type: "button", className: "wb-group-head", "aria-expanded": 展开 ? "true" : "false",
                      "aria-controls": 展开 ? 列表标识 : undefined, title: 组.标题,
                      onClick: function () { 切换组(组.键); } },
                      h("span", { className: "wb-group-chevron", "aria-hidden": "true" }, 展开 ? "▾" : "▸"),
                      h("span", { className: "wb-group-folder", "aria-hidden": "true" }, 文件夹图标()),
                      h("span", { className: "wb-group-name", title: 组.标题 }, 组.标题),
                      h("span", { className: "wb-group-count" }, String(行们.length))),
                    展开 && h("div", { className: "wb-projects wb-targets", id: 列表标识, role: "group", "aria-label": 组.标题 },
                      行们.map(function (x) { return 渲染对话行(x, 组.标题); })));
                }) : h("p", { className: "wb-note", role: "status", style: { margin: "4px 6px" } }, "没有匹配的对话，请调整关键词。")) :
                h("p", { className: "wb-note", role: "status" }, "暂无可选对话。"),
              h("p", { className: "wb-hint" }, "找不到？在 DSH 打开对话后重新读取。"));
          }
          var 候选源 = 页.分组 && Array.isArray(页.分组.顺序) ? 页.分组.顺序 : 页.items;
          var 对话们 = 候选源.filter(x => x.title.toLowerCase().includes(关键词) || x.sessionShort.toLowerCase().includes(关键词));
          return h(React.Fragment, null,
            页.直选 && 页.公开 && 页.分组 && 页.分组.状态 === "降级" &&
              h("p", { className: "wb-hint", role: "status" }, "工作区资料暂不可用，已按平铺显示；仍可按标题或短号选择。"),
            页.直选 ? h("p", { className: "wb-hint" }, "只显示已加载且未归档的对话。同名时请核对短号。") :
              h(React.Fragment, null,
                h("p", { className: "wb-context" }, h("strong", null, p.title), " · ", p.rule.branch),
                h("p", { className: "wb-hint" }, p.cwd)),
            页.items.length > 0 && h("input", { type: "search", className: "wb-search", "aria-label": "筛选对话",
              placeholder: "按对话标题或短号筛选", autoComplete: "off", value: 页.搜索,
              onChange: ev => { if (有效()) 更新({ ...页, 搜索: ev.target.value }); } }),
            对话们.length ? h("div", { className: "wb-projects wb-targets" }, 对话们.map(x => 渲染对话行(x, null))) :
              h("p", { className: "wb-note", role: "status" }, 页.items.length ? "没有匹配的对话，请调整关键词。" :
                页.直选 ? "暂无可选对话。" : "此项目下暂无符合范围的对话。请在 DSH 核对项目目录，确认普通对话已加载且未归档。"),
            h("p", { className: "wb-hint" }, 页.直选 ? "找不到？在 DSH 打开对话后重新读取。" :
              "请选择要预览的对话。选择有效至 " + 时间(页.截止) + "，刷新不延长期限。"));
        }
        if (步骤 === "预览") {
          var 范围 = p?.rule;
          var 明细 = [];
          if (页.公开 && typeof 页.工作区 === "string") 明细.push(["工作区", 页.工作区]);
          明细.push(["DSH 对话", 页.title], ["对话短号", 页.sessionShort]);
          if (页.公开) 明细.push(["允许操作", 对话操作说明], ["选择有效至", 时间(页.截止)]);
          else if (页.直选) 明细.push(["允许操作", 对话操作说明], ["授权最晚到期", 时间(页.expiresAt)], ["选择有效至", 时间(页.截止)]);
          else 明细.push(["项目", p.title], ["项目目录", p.cwd],
            ["Git 工作树", 范围.worktree], ["允许分支", 范围.branch], ["允许操作", 范围.actions.map(a => 项目动作.get(a)).join("、")],
            ["项目授权到期", 时间(范围.expiresAt)], ["选择有效至", 时间(页.截止)]);
          return h(React.Fragment, null,
            h("p", { className: "wb-hint" }, 页.公开 ? "公开邀请最多有效 5 分钟。收到申请后，需由你核对并批准。" :
              签发 && 页.selectionId ? "确认无误后生成一次性码。对方提交申请后仍需你批准。" :
              "仅供核对。尚未生成绑定码，也未授予外部客户端对话权限。"),
            h("dl", { className: "wb-preview" }, 明细.map(([名, 值]) => h(React.Fragment, { key: 名 }, h("dt", null, 名), h("dd", null, 值)))),
            页.直选 && 签发 && 页.时限输入 !== undefined && 任务时限栏(页.时限输入, v => 更新({ ...页, 时限输入: v })),
            页.公开 ? h(公开期限栏, { 行: 页, 生成: true, 保存: 设置 => {
              if (!有效()) return;
              void 生成邀请(页, 设置, () => 更新(null));
            } }) : 页.直选 && h("p", { className: "wb-hint" }, "绑定码最多有效 5 分钟。授权从本次预览起最长 8 小时，不能晚于客户端凭据到期。"),
            页.直选 && h("p", { className: "wb-hint" }, "外部任务可使用该对话已有的工具和权限，请只授权可信客户端。"),
            h("p", { className: "wb-note" }, h("strong", null, "绑定期间始终禁止动态提问。"),
              "手动对话也适用。请在最终回复中查看待确认事项，正常的权限审批仍然保留。"));
        }
        if (步骤 === "列表") {
          var 搜索词 = s => s.toLowerCase().replaceAll("\\", "/");
          var 词 = 搜索词(页.搜索.trim());
          var 行 = 页.items.filter(x => 搜索词(x.title).includes(词) || 搜索词(x.cwd).includes(词));
          return h(React.Fragment, null,
            h("p", { className: "wb-hint" }, "先选项目。确认项目范围后，还需要单独绑定对话。"),
            页.items.length > 0 && h("input", { className: "wb-search", type: "search", "aria-label": "筛选项目",
              placeholder: "按项目名或目录筛选", autoComplete: "off", value: 页.搜索,
              onChange: ev => { if (有效()) 更新({ ...页, 搜索: ev.target.value }); } }),
            行.length ? h("div", { className: "wb-projects" }, 行.map(x =>
              h("button", { type: "button", key: x.targetsId || x.choiceId || JSON.stringify([x.title, x.cwd]),
                disabled: x.blocked === "waybill-data", onClick: () => 选择(x) },
                h("strong", null, x.title),
                h("span", null, x.blocked === "waybill-data" ? "与 Waybill 数据目录重叠" :
                  x.blocked ? "宿主指定" : x.rule ? "已有范围" : "设置范围"),
                h("small", null, x.cwd)))) :
              h("p", { className: "wb-note", role: "status" }, 页.items.length ? "没有匹配的项目，请调整关键词。" : "没有可选的本机项目。请先在 DSH 中核对项目目录。"),
            h("p", { className: "wb-hint" }, "请在 " + 时间(页.截止) + " 前完成选择和确认。"));
        }
        if (步骤 === "设置") return h(React.Fragment, null,
          h("h3", null, p.title), h("p", { className: "wb-hint" }, p.cwd),
          选项("允许操作", "mode", [["status", "仅查状态"], ["dispatch", "派单和查状态"], ["delivery", "派单、查状态并读取交付（含代码和原有改动）"]]),
          选项("授权时长", "hours", [[1, "1 小时"], [8, "8 小时"]]),
          页.mode === "status" && h("p", { className: "wb-note" }, "此权限不能派单。有效期内无法在这里改权限，需要派单请现在选择。"),
          页.mode === "delivery" && h("p", { className: "wb-note" }, "交付补丁可能包含工作树中原有的未提交内容。"),
          h("p", { className: "wb-hint" }, "时长从预览时算起。下一步将核实工作树与当前分支。"));
        var 字段 = [["项目", p.title], ["项目目录", p.cwd], ["Git 工作树", rule.worktree],
          ["允许分支", rule.branch], ["允许操作", rule.actions.map(a => 项目动作.get(a)).join("、")],
          ["授权到期", 时间(rule.expiresAt)]];
        if (步骤 === "核对") 字段.push(["原有范围", "未授权"], ["确认期限", 时间(页.截止)]);
        return h(React.Fragment, null,
          h("p", { className: "wb-hint" }, 步骤 === "核对" ? "请核对项目目录和 Git 工作树。工作树根目录可能是项目的上级目录。" :
            步骤 === "完成" ? "已确认项目范围，尚未绑定任何对话。" :
            p.blocked ? "沿用宿主指定的范围，面板仅可查看。" : "沿用已有范围，不更改权限或延长授权。"),
          h("dl", null, 字段.map(([名, 值]) => h(React.Fragment, { key: 名 }, h("dt", null, 名), h("dd", null, 值)))),
          h("p", { className: "wb-note" }, "项目范围仅限定后续可选的对话和权限。此步骤不会授权外部客户端。",
            !可选对话 ? "对话选择与发码暂未开放。" : 步骤 === "完成" ? "请重新读取并选择刚才的项目，再选择对话。" :
              签发 ? "请选择要接入的对话并核对权限。" : "对话可预览，发码暂未开放。"));
      }
      var 步骤 = 页?.步骤;
      var 标题 = { 列表: "新增绑定 · 选择项目", 设置: "设置项目权限", 核对: "核对项目范围", 已有: "现有项目范围", 完成: "项目范围已确认",
        对话: "选择 DSH 对话", 预览: "绑定预览", 加载: "新增绑定", 错误: "无法继续" };
      var 弹窗 = 页 && h("dialog", { className: "wb-dialog wb-project" + (页.直选 ? " wb-direct" : ""),
        ref: 对话框, "aria-labelledby": "wb-project-title", ...弹窗交互(取消) },
        详情标题("wb-project-title", 标题[步骤], 取消),
        内容(),
        h("div", { className: "wb-footer" },
          页.直选 && ["错误", "对话"].includes(步骤) && 按钮("重新读取", 读取直选),
          !页.直选 && !页.批准中 && !["已有", "完成", "错误", "预览"].includes(步骤) && 按钮("取消", 取消),
          !页.直选 && ["已有", "设置", "错误", "列表", "对话"].includes(步骤) && 按钮(步骤 === "错误" || 步骤 === "列表" ? "重新读取项目" : "重选项目", 读取),
          可选对话 && 步骤 === "完成" && 按钮("重新读取项目", 读取, true),
          可选对话 && 步骤 === "已有" && 按钮("选择对话", () => 对话请求(), true),
          !页.直选 && 步骤 === "对话" && 按钮("刷新对话", () => 对话请求()),
          步骤 === "预览" && 按钮("重选对话", () => 对话请求()),
          步骤 === "预览" && !页.公开 && 签发 && 页.selectionId && 按钮("生成绑定码", () => {
            if (!有效() || (页.时限输入 !== undefined && 时限值(页.时限输入) === undefined)) return;
            更新(null);
            签发(页.selectionId, 页.直选 ? 页 : 页.p.rule);
          }, true, 页.时限输入 !== undefined && 时限值(页.时限输入) === undefined),
          步骤 === "核对" && 按钮("确认项目范围", 确认范围, true),
          步骤 === "设置" && 按钮("预览范围", 预览, true)));
      return { 读取项目: 读取, 读取直选, 清除, 弹窗, 核对选择, 已收起: () => 已收起.has(当前.current), 当前页: () => 当前.current?.targetView };
    }

    function 绑定指令(code) {
      return "请只申请 Waybill 对话绑定。仅用已核准、已配置的本机客户端，经受控标准输入提交下面一行 JSON。没有安全输入通道就停止，不搜索或修改配置。\n" +
        JSON.stringify({ op: "apply", code }) +
        "\n不要把原码写入命令行、环境变量、文件或日志，不要回显或转发。只报告申请状态和客户端编号，等待我在面板确认。不要派单。";
    }

    function use绑定码(失权, 提醒, 刷新, 归还) {
      // 原码只在本次窗口内保留，既不合并到列表，也不传给 React 状态或元素属性。
      var 当前 = useRef(null), 原码 = useRef(""), 对话框 = useRef(null), 码框 = useRef(null), 时钟 = useRef(null);
      var [页, 显示] = useState(null), [反馈, 提示] = useState("");
      var 复制中 = useRef(null);
      var 结果未知 = "未能确认绑定码操作结果。请核对刷新后的待绑定列表，页面不会自动重试。";
      var 已变化 = "绑定码已使用、已失效或已更新，请核对待绑定列表。";
      function 擦除() {
        原码.current = "";
        复制中.current = null;
        if (码框.current) 码框.current.textContent = "";
      }
      function 更新(x) {
        当前.current?.控制?.abort();
        当前.current = x;
        显示(已收起.has(x) ? null : x);
        提示("");
      }
      function 清除(说明) {
        var x = 当前.current;
        if (!x) return;
        擦除();
        更新(null);
        if (说明 || x.提交中) 提醒(说明 || 结果未知);
      }
      function 结束(说明) {
        var 退回 = 已收起.has(当前.current);
        清除(说明);
        if (!退回) 归还();
        if (document.visibilityState === "visible") 刷新(退回);
      }
      function 可见(x) { return x === 当前.current && document.visibilityState === "visible"; }
      function 剩余(x) { return Math.min(x.deadline - Date.now(), x.截止 - performance.now()); }
      function 限时(deadline) { return { deadline, 截止: performance.now() + Math.min(300000, deadline - Date.now()) }; }
      function 核对(原页, 数据) {
        var x = 当前.current;
        if (!x) return;
        var 仅取消 = 数据.capabilities?.invitationCancelOnly === true && x.op === "cancel";
        if ((!仅取消 && 数据.capabilities?.invitationCodes !== true) || !数据.动态行) return 清除("绑定码管理已关闭，请重新核对列表。");
        if (x.换绑行 && (数据.capabilities.rebind !== true || 数据.动态行.some(r => r.key === x.换绑行)))
          return 清除("未能核对换绑状态，请刷新列表。");
        if (x !== 原页 || !x.inviteView) return;
        var 行 = 数据.动态行.find(r => r.bindingStatus === "pending" && !r.hasApplication && r.inviteView === x.inviteView);
        if (!行 || 行.until !== x.deadline || 剩余(x) <= 0 || 行.直选 !== !!x.直选 ||
            (行.直选 ? !同一对话摘要(行, x) : 行.branch !== x.branch || 行.worktreeShort !== x.worktreeShort))
          return 清除(已变化);
        if (x.步骤 !== "复查") return;
        if (已收起.has(x)) return 清除("新码已生成。为保护原码，关窗后不再显示。需要时请在待绑定详情中重新生成。");
        更新({ ...x, 步骤: "展示", 行 });
      }
      async function 请求(op, body, x) {
        x.控制 = new AbortController();
        更新(x);
        var r = await 拉JSON("/api/waybill/v1/invitations/" + op, x.控制.signal, false, body);
        if (!可见(x)) return;
        if (r.status === 401 || r.status === 403) { 失权(r.error); return; }
        if (!r.ok || r.数据.ok !== true) {
          结束(op === "list" ? 已变化 : 结果未知);
          return;
        }
        return r.数据;
      }
      async function 提交(op, body, 范围) {
        var 中 = { 步骤: "提交", 提交中: true, op };
        var r = await 请求(op, body, 中);
        if (!r || !可见(中)) return;
        if (op === "cancel") return 结束(Object.keys(r).length === 1 ? "已取消绑定码，原码不能再使用。" : 结果未知);
        接收新码(r, 范围, op === "issue");
      }
      function 接收新码(r, 范围, 限期, 换绑行) {
        if (!是对象(r) || r.ok !== true || Object.keys(r).length !== 4 || typeof r.code !== "string" || !/^[\w-]{22}\.[\w-]{32}$/.test(r.code) ||
            !项目编号(r.inviteView) || r.inviteView === 范围.inviteView || !期限有效(r.deadline) ||
            r.deadline > Date.now() + 300000 || (限期 && r.deadline > 范围.expiresAt)) return 结束(结果未知);
        // 签发响应可能迟到。用响应后发起的总览核对同一版本仍未兑换，才展示原码。
        var 收起 = 已收起.has(当前.current) || 换绑行?.退回;
        原码.current = 收起 ? "" : r.code;
        var 目标 = 范围.行 ?? 范围;
        var 摘要 = 目标.直选 ? { 直选: true, title: 目标.title, sessionShort: 目标.sessionShort } :
          { branch: 范围.branch, worktreeShort: 范围.worktreeShort ?? 范围.worktree.split(/[\\/]/).pop() };
        var 核实 = { 步骤: "复查", 换绑行: 换绑行?.key, inviteView: r.inviteView, ...限时(r.deadline), ...摘要 };
        if (收起) 已收起.add(核实);
        更新(核实);
        刷新();
      }
      async function 管理(行, op) {
        if (当前.current || 行.hasApplication || !项目编号(行.inviteView) || document.visibilityState !== "visible") return;
        var x = { 步骤: "读取", 行, op, ...限时(行.until), inviteView: 行.inviteView, 直选: 行.直选,
          title: 行.title, sessionShort: 行.sessionShort, branch: 行.branch, worktreeShort: 行.worktreeShort };
        var r = await 请求("list", {}, x);
        if (!r || !可见(x)) return;
        var 匹配 = Array.isArray(r.items) && r.items.filter(i => i?.inviteView === 行.inviteView);
        var 项 = 匹配?.[0];
        // 始终以邀请版本寻址。直选额外核对签发时固定的短号，旧项目短号可随列表变化。
        if (!项 || 匹配.length !== 1 || 项.hasApplication !== false || !项目编号(项.actionId) ||
            项.actionId === 行.inviteView || r.items.filter(i => i?.actionId === 项.actionId).length !== 1 ||
            项.deadline !== 行.until || 剩余(x) <= 0 || 项.title !== 行.title ||
            (行.直选 ? !同一对话摘要(项, 行) : 项.branch !== 行.branch || 项.worktreeShort !== 行.worktreeShort)) return 结束(已变化);
        更新({ ...x, 步骤: "确认", 控制: null, actionId: 项.actionId });
      }
      function 确认() {
        if (!可见(页)) return;
        if (剩余(页) <= 0) return 结束(已变化);
        void 提交(页.op, { actionId: 页.actionId }, 页);
      }
      async function 复制() {
        if (!可见(页) || !原码.current || 复制中.current) return;
        if (剩余(页) <= 0) return 结束(已变化);
        复制中.current = 页;
        提示("");
        var 成 = false;
        try {
          await navigator.clipboard.writeText(绑定指令(原码.current));
          成 = true;
        } catch { /* 不将原码放入临时文本框或错误消息。 */ }
        if (复制中.current !== 页) return;
        复制中.current = null;
        if (!可见(页) || 剩余(页) <= 0) return;
        提示(成 ? "绑定指令已复制。发送后请清理剪贴板。" : "未能复制，请检查浏览器剪贴板权限后重试。");
      }
      useEffect(() => {
        function 离开() { 清除(); }
        window.addEventListener("pagehide", 离开);
        return () => {
          window.removeEventListener("pagehide", 离开);
          当前.current?.控制?.abort();
          当前.current = null;
          擦除();
        };
      }, []);
      useEffect(() => {
        if (!页) return;
        var el = 对话框.current;
        if (!el.open) el.showModal();
        el.querySelector("h2").focus();
        if (!页.deadline) return;
        function 计时() {
          if (页 !== 当前.current) return;
          var 秒 = Math.ceil(剩余(页) / 1000);
          if (秒 <= 0) return 结束("绑定码已到期，请核对待绑定列表。");
          if (时钟.current) 时钟.current.textContent = Math.floor(秒 / 60) + ":" + String(秒 % 60).padStart(2, "0");
        }
        计时();
        if (可见(页) && 码框.current) 码框.current.textContent = 原码.current;
        var timer = setInterval(计时, 250);
        return () => clearInterval(timer);
      }, [页]);
      function 关闭() {
        if (页 !== 当前.current) return;
        if (页.提交中 || 页.步骤 === "复查" || 页.步骤 === "换绑") {
          擦除();
          return 收起提交(页, 显示, 归还);
        }
        清除();
        归还();
      }
      var 展示 = 页?.步骤 === "展示", 重发 = 页?.op === "reissue", 核实 = 页?.步骤 === "确认";
      var 标题 = 展示 ? "一次性绑定码" : 核实 ? (重发 ? "重新生成绑定码？" : "取消绑定码？") : "正在核对绑定码…";
      var 弹窗 = 页 && h("dialog", { ref: 对话框, className: "wb-dialog wb-project", "aria-labelledby": "wb-ticket-title",
        ...弹窗交互(关闭) },
        详情标题("wb-ticket-title", 标题, 关闭),
        (展示 || 核实) && h(React.Fragment, null,
          h("p", { className: "wb-context" }, h("strong", null, 页.行.title), " · ", 页.行.sessionShort),
          h("p", { className: "wb-hint" }, 页.直选 ? "绑定码剩余 " : 页.worktreeShort + " · " + 页.branch + "　剩余 ",
            h("strong", { ref: 时钟, className: "wb-time" })),
          展示 && h("code", { className: "wb-ticket", ref: 码框, translate: "no" }),
          h("p", { className: "wb-note" }, 展示 ? "仅供测试。只把指令发给准备授权的智能体。关闭或隐藏页面后无法再查看原码。收到申请后仍需你批准。" :
            重发 ? "新码生成后，之前发出的绑定指令立即失效。请只转发新指令。" : "取消后，已发出的绑定指令立即失效。对话和历史记录会保留。"),
          反馈 && h("p", { role: "status" }, 反馈)),
        !页.提交中 && 页.步骤 !== "换绑" && h("div", { className: "wb-footer" },
          核实 && h("button", { type: "button", onClick: 关闭 }, "返回"),
          展示 && h("button", { type: "button", className: "wb-primary", onClick: 复制 }, "复制绑定指令"),
          核实 && h("button", { type: "button", className: 重发 ? "wb-primary" : "wb-danger", onClick: 确认 }, 重发 ? "确认重新生成" : "确认取消绑定码")));
      return { 弹窗, 管理, 清除, 核对, 当前页: () => 当前.current,
        开始换绑: () => 更新({ 步骤: "换绑" }),
        完成换绑() { if (当前.current?.步骤 === "换绑") 更新(null); },
        换绑: (r, 行, 退回) => 接收新码(r, 行, true, { key: 行.key, 退回 }),
        签发: (selectionId, rule) => { if (!当前.current) void 提交("issue", { selectionId, ...(rule.直选 && rule.时限输入 !== undefined && { timeoutMinutes: 时限值(rule.时限输入) }) }, rule); } };
    }

    function use申请审批(失权, 提醒, 刷新, 归还, 协调冲突, 保存时限) {
      var 当前 = useRef(null), 对话框 = useRef(null), 提交中 = useRef(false);
      var [页, 显示] = useState(null);
      function 停(x) { try { x?.控制?.abort(); } catch (e) {} }
      function 设当前(x) { 当前.current = x; 显示(x); }
      function 清除(说明) {
        var x = 当前.current;
        if (!x) return;
        提交中.current = false;
        停(x);
        当前.current = null;
        显示(null);
        if (说明) 提醒(说明);
      }
      function 结束(说明, 已批准) {
        var 退回 = 已收起.has(当前.current);
        清除(说明);
        if (!退回) 归还();
        if (document.visibilityState === "visible") 刷新(已批准, 退回);
      }
      function 可见(x) { return x === 当前.current && document.visibilityState === "visible"; }
      function 全时间(t) {
        try { return new Date(t).toLocaleString("zh-CN", { hour12: false }); } catch (e) { return "—"; }
      }
      function 匹配应用(数据, 行) {
        if (!是对象(数据) || 数据.ok !== true || !Array.isArray(数据.items)) return null;
        var 匹配 = 数据.items.filter(function (i) { return 是对象(i) && i.applicationView === 行.applicationView; });
        if (匹配.length !== 1) return null;
        var 项 = 匹配[0];
        if (项.hasApplication !== true || !项目编号(项.reviewChoiceId) || 项.reviewChoiceId === 行.applicationView ||
            项.actionId !== undefined || 项.inviteView !== undefined ||
            !项目文本(项.title) || !项目文本(项.sessionShort) || 项.title !== 行.title ||
            (行.直选 ? !同一对话摘要(项, 行) : !项目文本(项.branch) || !项目文本(项.worktreeShort) ||
              项.branch !== 行.branch || 项.worktreeShort !== 行.worktreeShort) ||
            项.deadline !== 行.until || !期限有效(项.deadline)) return null;
        if (数据.items.filter(function (i) { return 是对象(i) && i.reviewChoiceId === 项.reviewChoiceId; }).length !== 1) return null;
        return 项;
      }
      function 校验复核(审, 项, 行) {
        if (!是对象(审) || 审.ok !== true) return null;
        if (!项目编号(审.reviewId) || 审.reviewId === 项.reviewChoiceId || 审.reviewId === 行.applicationView) return null;
        if (!项目文本(审.clientName) || !项目编号(审.clientId) || 审.identityScope !== "client") return null;
        if (!["personal", "strict"].includes(审.accessMode)) return null;
        if (行.直选) {
          if (审.timeoutMinutes !== 行.timeoutMinutes || !同一对话摘要(审, 项) || !是对话动作(审.actions) || 审.expiresAt > Date.now() + 对话最长时限) return null;
        } else {
          if (!项目文本(审.worktree) || !项目文本(审.branch) || !项目文本(审.title) ||
              !项目文本(审.sessionShort) || !项目文本(审.worktreeShort)) return null;
          if (!Array.isArray(审.actions) || !审.actions.length || new Set(审.actions).size !== 审.actions.length ||
              !审.actions.every(function (a) { return 动作名.has(a); })) return null;
          if (审.branch !== 项.branch || 审.worktreeShort !== 项.worktreeShort) return null;
        }
        if (审.disableDynamicQuestions !== true) return null;
        if (!期限有效(审.confirmBy) || !期限有效(审.expiresAt) || 审.confirmBy > 审.expiresAt) return null;
        if (审.confirmBy !== 项.deadline || 审.title !== 项.title) return null;
        return 审;
      }
      async function 打开(行, 元素) {
        if (当前.current || 提交中.current || document.visibilityState !== "visible") return;
        if (!行 || 行.bindingStatus !== "pending" || 行.hasApplication !== true ||
            !项目编号(行.applicationView) || !期限有效(行.until)) return;
        var ac = new AbortController();
        var 窗 = {};
        var 中 = { 窗口: 窗, 步骤: "列表", 消息: "正在读取最新待核对列表…", 行, applicationView: 行.applicationView, 控制: ac };
        设当前(中);
        var r = await 拉JSON("/api/waybill/v1/invitations/list", ac.signal, false, {});
        if (!可见(中)) return;
        if (r.status === 401 || r.status === 403) { 清除(); 失权(r.error); return; }
        if (!r.ok || r.数据.ok !== true) { 结束("申请列表已变化或无法读取，请刷新后重新核对。"); return; }
        var 项 = 匹配应用(r.数据, 行);
        if (!项) { 结束("申请已变化、缺失或存在重复，请刷新后重新核对。"); return; }
        if (!期限有效(项.deadline) || Date.now() >= 项.deadline) {
          结束("申请确认期限已过或已变化，请刷新后重新核对。");
          return;
        }
        var 详 = { 窗口: 窗, 步骤: "详情", 消息: "正在读取申请详情…", 行, applicationView: 行.applicationView, 项, 控制: ac };
        设当前(详);
        var rg = await 拉JSON("/api/waybill/v1/invitations/review", ac.signal, false, { reviewChoiceId: 项.reviewChoiceId });
        if (!可见(详)) return;
        if (rg.status === 401 || rg.status === 403) { 清除(); 失权(rg.error); return; }
        if (!rg.ok || rg.数据.ok !== true) { 结束("申请已失效或已变化，请刷新后重新核对。"); return; }
        var 复核 = 校验复核(rg.数据, 项, 行);
        if (!复核) { 结束("申请详情与当前列表不一致或已过期，请刷新后重新核对。"); return; }
        if (Date.now() >= 复核.confirmBy) { 结束("申请确认期限已过，请刷新后重新核对。"); return; }
        var 完成 = { 窗口: 窗, 步骤: "复核", 行, applicationView: 行.applicationView, 项, 复核, 控制: null };
        设当前(完成);
      }
      async function 决定(选择) {
        var x = 当前.current;
        if (!x || x.步骤 !== "复核" || !x.复核 || 提交中.current || document.visibilityState !== "visible") return;
        if (!期限有效(x.复核.confirmBy) || Date.now() >= x.复核.confirmBy) {
          结束("申请确认期限已过，请刷新后重新核对。");
          return;
        }
        if (选择 === "approve") 通知侧栏摘要预期变更();
        var ac = new AbortController();
        var 中 = Object.assign({}, x, { 提交中: true, 控制: ac });
        提交中.current = true;
        当前.current = 中;
        显示(中);
        var r = await 拉JSON("/api/waybill/v1/invitations/decide", ac.signal, false, { reviewId: x.复核.reviewId, decision: 选择 });
        if (!可见(中)) return;
        提交中.current = false;
        if (r.status === 401 || r.status === 403) { 清除(); 失权(r.error); return; }
        var 有效结果 = r.ok && 是对象(r.数据) && Object.keys(r.数据).length === 2 && r.数据.ok === true &&
          typeof r.数据.approved === "boolean" && r.数据.approved === (选择 === "approve");
        if (!有效结果) {
          通知侧栏摘要变更(true);
          if (r.status === 409) 结束("申请已变化、已过期或权限已变化，请刷新后重新核对。");
          else 结束("未能确认审批结果。请刷新列表核对，页面不会自动重提。");
          return;
        }
        通知侧栏摘要变更(false);
        var 批准提示 = 已收起.has(中) ? "已确认绑定。当前授权请以刷新后的列表为准。" : "已确认绑定，授权已生效。";
        结束(选择 === "approve" ? 批准提示 : "已拒绝该申请。原绑定码不会恢复，如需继续请重新生成绑定码。",
          x.行.直选 && 选择 === "approve");
      }
      function 核对(原窗口, 数据) {
        var x = 当前.current;
        if (!x || !原窗口 || x.窗口 !== 原窗口) return;
        var 能力 = 数据?.capabilities;
        if (!数据?.动态行 || !(能力?.applicationReview === true || 能力?.applicationApproval === true)) {
          清除("申请审批已关闭或权限已变化，请刷新后重新核对。");
          return;
        }
        if (x.提交中 === true) return;
        var 匹配 = 数据.动态行.filter(function (r) {
          return r && r.bindingStatus === "pending" && r.hasApplication === true && r.applicationView === x.applicationView;
        });
        if (匹配.length !== 1 || !期限有效(匹配[0].until) || 匹配[0].until !== x.行.until ||
            匹配[0].timeoutId !== x.行.timeoutId || 匹配[0].直选 !== x.行.直选 || (x.行.直选 && !同一对话摘要(匹配[0], x.行))) {
          清除("申请已变化或已失效，请关闭后刷新列表重新核对。");
        }
      }
      function 关闭() {
        if (!当前.current) return;
        if (提交中.current) return 收起提交(当前.current, 显示, 归还);
        清除();
        归还();
      }
      useEffect(function () {
        function 离开() {
          var x = 当前.current;
          if (!x) return;
          提交中.current = false;
          停(x);
          当前.current = null;
          显示(null);
        }
        window.addEventListener("pagehide", 离开);
        return function () {
          window.removeEventListener("pagehide", 离开);
          var x = 当前.current;
          if (x) 停(x);
          当前.current = null;
          提交中.current = false;
        };
      }, []);
      useEffect(function () {
        if (!页) return;
        var el = 对话框.current;
        if (!el) return;
        try { if (!el.open) el.showModal(); } catch (e) { try { el.setAttribute("open", ""); } catch (e2) {} }
        try {
          var h2 = el.querySelector("h2");
          if (h2) h2.focus();
        } catch (e3) {}
      }, [页?.步骤]);
      useEffect(function () {
        if (!页 || 页.步骤 !== "复核" || !页.复核 || 页.提交中 === true || 页 !== 当前.current) return;
        var x = 页, 剩余 = x.复核.confirmBy - Date.now();
        if (剩余 <= 0) {
          结束("申请确认期限已过，请刷新后重新核对。");
          return;
        }
        var timer = setTimeout(function () {
          if (当前.current === x && x.提交中 !== true) 结束("申请确认期限已过，请刷新后重新核对。");
        }, Math.min(剩余, 2147483647));
        return function () { clearTimeout(timer); };
      }, [页]);

      var 字段 = 页?.步骤 === "复核" && 页.复核 ? [
        ["申请方", 页.复核.clientName],
        ["客户端公开编号", 页.复核.clientId],
        ["身份范围", "客户端级（同一凭据的对话无法区分）"],
        ...(页.行.直选 ? [["允许操作", 对话操作说明], ["工具权限", "沿用该 DSH 对话已有的权限。"]] : [
          ["DSH 对话", 页.复核.title + " · " + 页.复核.sessionShort],
          ["工作树", 页.复核.worktree], ["允许分支", 页.复核.branch],
          ["允许操作", 页.复核.actions.map(a => 动作名.get(a)).join("、")],
        ]),
        ["动态提问", "绑定期间始终禁止，包括手动对话。权限审批保留。请在最终回复中查看待确认事项。"],
        ["接入模式", 页.复核.accessMode === "personal" ? "普通模式" : "严格隔离"],
        ["确认期限", 全时间(页.复核.confirmBy)],
        ["授权期限", 全时间(页.复核.expiresAt)],
      ] : [];
      var 弹窗 = 页 && h("dialog", { ref: 对话框, className: "wb-dialog wb-project wb-detail", "aria-labelledby": "wb-review-title",
        ...弹窗交互(关闭) },
        详情标题("wb-review-title", "核对绑定申请", 关闭),
        页.步骤 !== "复核" ? h("p", { className: "wb-status", role: "status" }, 页.消息) : h(React.Fragment, null,
          h("p", { className: "wb-context" }, h("strong", null, 页.复核.title), " · ", 页.复核.sessionShort),
          h("dl", null, 字段.map(function (项) {
            return h(React.Fragment, { key: 项[0] }, h("dt", null, 项[0]), h("dd", null, 项[1]));
          })),
          编辑时限(页.行, 页, 设当前, 保存时限),
          页.复核.accessMode === "personal" && h("p", { className: "wb-hint" }, "普通模式主要防误操作。同一系统账号下能读取客户端凭据的程序也可能使用这份授权。"),
          h("p", { className: "wb-note" }, 协调冲突 ? "协调目录未核对通过，暂时无法确认绑定。仍可拒绝申请。" :
            "请与申请方核对客户端公开编号。只有点击「确认绑定」才会批准。关闭不会拒绝申请，拒绝后原绑定码不会恢复。"),
          页.提交中 ? h("p", { className: "wb-hint", role: "status" }, "正在提交审批结果…") : null),
        h("div", { className: "wb-footer" },
          页.步骤 === "复核" && h("button", { type: "button", className: "wb-danger", disabled: 页.提交中,
            onClick: function () { void 决定("reject"); } }, "拒绝"),
          页.步骤 === "复核" && h("button", { type: "button", className: "wb-primary", disabled: 页.提交中 || 协调冲突 ||
            (页.时限编号 && 时限值(页.时限输入) !== 页.行.timeoutMinutes),
            onClick: function () { void 决定("approve"); } }, "确认绑定")));
      return { 弹窗, 打开, 清除, 核对, 已收起: () => 已收起.has(当前.current), 当前窗口: () => 当前.current?.窗口 ?? null };
    }

    // 核查由本机管理者逐项发起，页面轮询不读旧事件、不提交操作。
    var 核查说明 = new Map([
      ["review_record", "投递或领取记录不一致，请保留记录并联系维护者。"],
      ["review_service", "对话或作业服务未就绪，请打开原对话后重试。"],
      ["review_busy", "对话仍在处理消息，请等对话空闲后重试。"],
      ["review_jobs", "后台作业尚未确认结束，请稍后再核查。"],
      ["review_timeout", "核查超时，请稍后重试。"],
      ["review_turn", "原任务末轮不是正常完成或用户中断，请联系维护者。"],
      ["review_prune", "无法核对压缩前的工具记录，请保留原对话并联系维护者。"],
      ["review_history", "对话记录不足或不一致，请保留原对话并联系维护者。"],
      ["review_changed", "对话或占位状态已变化，请刷新后重新核查。"],
      ["review_stale", "本次核查已失效，请重新选择对话。"],
      ["review_flush", "未能确认记录已保存，请稍后再核查。"]
    ]);
    const 对话握手指令 = "请只用本对话的 waybill_check，空参数调用一次。工具缺失就报告“本对话未加载，未发起握手”。仅 status=ok、protocol=2 且 sourceAvailable=true 时报告“本对话握手成功”，否则说明失败或来源未确认。不要另开进程代测、读对话、改配置、申请绑定或派单。";
    function 首次握手() {
      const [提示, 设提示] = useState("");
      const 轮次 = useRef(0);
      useEffect(() => () => { 轮次.current++; }, []);
      async function 复制(ev) {
        const 按钮 = ev.currentTarget, 次 = ++轮次.current;
        const 当前 = () => 次 === 轮次.current && 按钮.isConnected && document.visibilityState === "visible";
        设提示("");
        const 成 = await 复制文本(对话握手指令, 当前);
        if (当前()) 设提示(成 ? "已复制，请发给打算绑定的 Codex 对话。" : "复制失败，请从「使用说明」手动复制握手指令。");
      }
      return h(React.Fragment, null,
        h("button", { type: "button", onClick: 复制 }, "复制握手指令"),
        提示 && h("p", { role: "status" }, 提示));
    }

    function 旧单核查({ 失权, 完成 }) {
      var [页, 显示] = useState(null);
      var 在途 = useRef(null);
      useEffect(function () { return function () {
        在途.current?.abort();
        在途.current = null;
      }; }, []);

      async function 核查(op, 原) {
        if (在途.current) return;
        var ac = new AbortController();
        在途.current = ac;
        var 已提交 = op === "confirm";
        显示({ 提示: 已提交 ? "正在复核并释放…" : "正在核查…", 忙: true });
        var body = 已提交 ? { reviewId: 原.reviewId, confirmed: true } :
          op === "preview" ? { choiceId: 原.choiceId } : {};
        var r = await 拉JSON("/api/waybill/v1/cleanup/" + op, ac.signal, false, body);
        if (在途.current !== ac) return;
        在途.current = null;
        if (r.status === 401 || r.status === 403) return 失权(r.error);
        var x = r.数据;
        if (r.ok && 是对象(x) && x.ok === true) {
          if (op === "list" && Object.keys(x).length === 2 && Array.isArray(x.items)) {
            var ids = new Set(), 短号 = new Set();
            if (x.items.every(function (行) {
              if (!是对象(行) || Object.keys(行).length !== 3 || !项目编号(行.choiceId) ||
                  !对话摘要有效(行) || ids.has(行.choiceId) || 短号.has(行.sessionShort)) return false;
              ids.add(行.choiceId);
              短号.add(行.sessionShort);
              return true;
            })) return 显示(x.items.length ? { 行: x.items } :
              { 提示: "暂无可核查的旧任务。请先确认对话已加载，且原任务和后台作业均已结束。" });
          }
          var 预览键 = Object.keys(x);
          var 预览形态 = 预览键.length === 5 || (预览键.length === 6 && x.userAborted === true);
          if (op === "preview" && 预览形态 && 同一对话摘要(x, 原) &&
              项目编号(x.reviewId) && Number.isSafeInteger(x.turn) && x.turn >= 0) return 显示({ 确认: x });
          if (已提交 && Object.keys(x).length === 2 && x.released === true) {
            显示(null);
            return 完成("旧占位已释放。绑定状态和原任务结果未改动。如需停止访问，请解除仍有效的绑定。");
          }
        }
        var 原因 = r.status === 409 && 核查说明.get(r.reason);
        // 过期确认可能是浏览器重送。状态变化也可能发生在已提交、响应未到达期间。
        if (原因 && !(已提交 && (r.reason === "review_stale" || r.reason === "review_changed"))) {
          return 显示({ 提示: 原因 });
        }
        if (已提交) {
          显示(null);
          return 完成("未能确认释放结果，请刷新核对。不要重派或手动清锁。");
        }
        显示({ 提示: r.error?.code === "network" ? "无法连接宿主，请检查连接后重试。" :
          "暂时无法核实旧任务，请刷新后重试。" });
      }
      var p = 页?.确认;
      return h("div", { className: "wb-cleanup" },
        h("span", { role: "status" }, p ?
          (p.userAborted === true ?
            p.title + " · " + p.sessionShort + " 的第 " + p.turn + " 轮已由用户中断。结果未确认；只释放旧占位，仍有效的绑定可继续使用。不会恢复已撤销的授权，也不会重发任务。" :
            p.title + " · " + p.sessionShort + " 的第 " + p.turn + " 轮已结束。只释放旧占位，仍有效的绑定可继续使用。不会恢复已失效的授权、派单或认定验收通过。") :
          页?.提示 || (页?.行 ? "请选择要核查的对话" : "仍有对话待核查，暂不能重新绑定该对话。")),
        !页?.忙 && h("div", { className: "wb-actions" },
          页?.行?.map(行 =>
            h("button", { type: "button", key: 行.choiceId, onClick: () => 核查("preview", 行) }, 行.title + " · " + 行.sessionShort)),
          p ? h("button", { type: "button", onClick: () => 核查("confirm", p) }, "确认释放占位") :
            !页?.行 && h("button", { type: "button", onClick: () => 核查("list") }, "核查旧任务"),
          页 && h("button", { type: "button", onClick: () => 显示(null) }, "取消核查"))
      );
    }

    function WaybillSection(props) {
      var 读取工作区快照 = props && props.读取工作区快照;
      var 总览钩 = useState({ phase: "loading", data: null, error: null, lastOkAt: null, staleError: null, refreshing: false });
      var 总览 = 总览钩[0], 设总览 = 总览钩[1];
      var 筛选钩 = useState("all");
      var 筛选 = 筛选钩[0], 设筛选 = 筛选钩[1];
      var 详情钩 = useState(null);
      var 详情 = 详情钩[0], 设详情 = 详情钩[1];
      var 复制钩 = useState(null);
      var 复制框 = 复制钩[0], 设复制框 = 复制钩[1];
      var 反馈钩 = useState(null);
      var 复制反馈 = 反馈钩[0], 设复制反馈 = 反馈钩[1];
      var 通知钩 = useState(null);
      var 页内通知 = 通知钩[0], 设页内通知 = 通知钩[1];
      var 说明钩 = useState(false);
      var 说明开 = 说明钩[0], 设说明开 = 说明钩[1];
      var 检查反馈钩 = useState("");
      var 检查反馈 = 检查反馈钩[0], 设检查反馈 = 检查反馈钩[1];
      var 检查文本域引用 = useRef(null);
      var 说明反馈钩 = useState("");
      var 说明反馈 = 说明反馈钩[0], 设说明反馈 = 说明反馈钩[1];
      var [准备页, 设准备页] = useState(null);
      var 准备中 = useRef(null);
      var 旧版钩 = useState(false);
      var 旧版开 = 旧版钩[0], 设旧版开 = 旧版钩[1];
      var [弹层, 设弹层] = useState(null);
      var [结果提示, 设结果提示] = useState("");
      var 弹层引用 = useRef(null);
      var 解绑控制 = useRef(null);
      var 刷新按钮 = useRef(null);

      var 已挂载 = useRef(true);
      var 授权代次 = useRef(0);
      var 总览代次 = useRef(0);
      var 总览控制 = useRef(null);
      var 总览在途 = useRef(false);
      var 详情代次 = useRef(0);
      var 复制操作代次 = useRef(0);
      var 公开复制代次 = useRef(0);
      var 详情控制 = useRef(null);
      var 总览引用 = useRef(null);
      var 详情引用 = useRef(null);
      var 复制引用 = useRef(null);
      var 反馈引用 = useRef(null);
      总览引用.current = 总览;
      详情引用.current = 详情;
      复制引用.current = 复制框;
      反馈引用.current = 复制反馈;

      var 说明引用 = useRef(null);
      var 说明入口引用 = useRef(null);
      var 握手文本域引用 = useRef(null);
      var 详情对话框引用 = useRef(null);
      var 复制对话框引用 = useRef(null);
      var 复制文本域引用 = useRef(null);
      var 新增引用 = useRef(null);
      var 旧版引用 = useRef(null);
      var 焦点们 = useRef({});
      var 仅可取消码 = !!总览.data?.动态行 && 总览.data.capabilities.invitationCancelOnly === true;
      var 直选 = !!总览.data?.动态行 && 总览.data.capabilities.sessionScope === true;
      var 可选对话 = !仅可取消码 && !!总览.data?.动态行 && 总览.data.capabilities.targetSelection === true;
      var 可发码 = 可选对话 && 总览.data.capabilities.invitationCodes === true;
      var 可审批 = !!总览.data?.动态行 && (总览.data.capabilities?.applicationReview === true ||
        总览.data.capabilities?.applicationApproval === true);
      var 可换绑 = 可发码 && 可审批 && 总览.data.capabilities.rebind === true;
      function 核实操作后列表(退回) {
        // 关窗后旧行已可见。先收起旧动作，避免在回执与新列表之间重复提交。
        if (退回) 设总览值({ phase: "loading", data: null });
        void 拉总览(true);
      }
      var 绑定码 = use绑定码(处理权限失效, 设结果提示, 退回 => { 设筛选("pending"); 核实操作后列表(退回); },
        () => 归还焦点("ticket"));
      var 公开模式 = 总览.data?.invitationMode === "public";
      var 未配对 = 总览.data?.invitationMode === "unpaired";
      var 可邀请 = 公开模式 && 可发码 && !总览.data.capabilities.coordinationConflict;
      var 目标选择 = use目标选择(处理权限失效, () => 归还焦点("add"), 设结果提示, 可选对话,
        可发码 && !总览.data.invitationMode && 绑定码.签发, 公开模式, 生成邀请, 读取工作区快照);
      var 审批 = use申请审批(处理权限失效, 设结果提示, (已批准, 退回) => {
        if (已批准) 设筛选(x => x === "pending" ? "bound" : x);
        核实操作后列表(退回);
      },
        () => 归还焦点("grant"), 总览.data?.capabilities?.coordinationConflict === true, 保存时限);

      function 等待提交() {
        return 已收起.has(准备中.current) || 详情引用.current?.已收起 === true ||
          已收起.has(绑定码.当前页()) || 审批.已收起() || 目标选择.已收起();
      }

      function 设总览值(v) {
        var 旧 = 总览引用.current;
        var 新 = typeof v === "function" ? v(旧) : v;
        总览引用.current = 新;
        设总览(新);
        return 新;
      }
      function 设详情值(v) { 详情引用.current = v; 设详情(v); return v; }
      function 设复制值(v) { 复制引用.current = v; 设复制框(v); return v; }
      function 设反馈值(v) { 反馈引用.current = v; 设复制反馈(v); return v; }
      function 作废复制操作() { 复制操作代次.current += 1; }
      function 作废公开复制() { 公开复制代次.current += 1; }

      function 记焦点(键, el) { 焦点们.current[键] = el || document.activeElement || null; }
      function 归还焦点(键) {
        var el = 焦点们.current[键];
        焦点们.current[键] = null;
        setTimeout(function () {
          if (!已挂载.current) return;
          var 列 = 刷新按钮.current?.closest(".wb-root")?.querySelectorAll("dialog[open]");
          var 顶层 = 列?.[列.length - 1];
          if (顶层 && !顶层.contains(el)) return;
          var 目标 = el?.isConnected && !el.disabled ? el : 刷新按钮.current;
          目标?.focus({ preventScroll: true });
        }, 0);
      }

      function 收起受保护弹窗() {
        设弹层(null);
        作废复制操作();
        详情代次.current += 1;
        try { if (详情控制.current) 详情控制.current.abort(); } catch (e) {}
        详情控制.current = null;
        设详情值(null);
        设复制值(null);
        设反馈值(null);
      }

      function 清空受保护状态() {
        收起受保护弹窗();
        设页内通知(null);
      }

      function 处理权限失效(错) {
        清准备();
        通知侧栏摘要清除();
        目标选择.清除();
        绑定码.清除();
        审批.清除();
        设弹层(null);
        设结果提示("");
        if (解绑控制.current) 解绑控制.current.abort();
        解绑控制.current = null;
        作废复制操作();
        授权代次.current += 1;
        总览代次.current += 1;
        详情代次.current += 1;
        总览在途.current = false;
        try { if (总览控制.current) 总览控制.current.abort(); } catch (e) {}
        try { if (详情控制.current) 详情控制.current.abort(); } catch (e) {}
        总览控制.current = null;
        详情控制.current = null;
        设详情值(null);
        设复制值(null);
        设反馈值(null);
        设页内通知(null);
        设总览值({ phase: "error", data: null, error: 错, lastOkAt: null, staleError: null, refreshing: false });
      }

      function 处理非授权失败(错) {
        清准备();
        目标选择.清除();
        绑定码.清除("未能核对绑定码，请刷新待绑定列表。");
        审批.清除("未能核对申请，请刷新列表后重新核对。");
         var 旧 = 总览引用.current;
        if (旧.phase === "ready" && 旧.data && !旧.data.动态行) {
          设总览值(Object.assign({}, 旧, { staleError: 错, refreshing: false }));
        } else {
          设总览值({ phase: "error", data: null, error: 错, lastOkAt: 旧.lastOkAt || null, staleError: null, refreshing: false });
        }
        收起受保护弹窗();
      }

      function 当前新鲜行(id) {
        var 总 = 总览引用.current;
        if (总.phase !== "ready" || !总.data || 总.staleError) return null;
        var 匹配 = [];
        for (var i = 0; i < 总.data.bindings.length; i++) {
          if (总.data.bindings[i].id === id) 匹配.push(总.data.bindings[i]);
        }
        if (匹配.length !== 1) return null;
        var 行 = 匹配[0];
        if (!行.addressable) return null;
        return 行;
      }

      function 复制目标有效(项) {
        if (!项) return false;
        var 行 = 当前新鲜行(项.id);
        if (!行 || 行.revision !== 项.revision) return false;
        if (项.kind === "access") {
          var 详 = 详情引用.current;
          if (!详 || 详.phase !== "ready" || !详.data || 详.data.id !== 项.id || 详.data.revision !== 项.revision) return false;
        }
        return true;
      }

      function 协调新总览(数据, 允许补查) {
        var 行们 = 数据.bindings;
        var 按id = new Map();
        for (var i = 0; i < 行们.length; i++) {
          var 行 = 行们[i];
          if (!按id.has(行.id)) 按id.set(行.id, []);
          按id.get(行.id).push(行);
        }
        var 失效了 = false;
        var 详 = 详情引用.current;
        if (详) {
          var 候选 = 按id.get(详.id) || [];
          var 行2 = 候选.length === 1 ? 候选[0] : null;
          if (!行2 || !行2.addressable || 行2.revision !== 详.revision ||
              (详.data && 旧版已停用(详.data) !== 旧版已停用(行2)) ||
              (详.移除 && (!数据.动态行 || !数据.capabilities?.legacyRemoval || 详.data.title !== 行2.title))) {
            收起受保护弹窗();
            设页内通知("绑定配置已变化或已不存在，已关闭旧详情，请重新打开。");
            失效了 = true;
          } else if (详.phase === "ready" && 详.data && 详.data.title !== 行2.title) {
            设详情值(Object.assign({}, 详, { data: Object.assign({}, 详.data, { title: 行2.title }) }));
          }
        }
        var 复 = 复制引用.current;
        if (复 && !失效了) {
          var 候选3 = 按id.get(复.id) || [];
          var 行3 = 候选3.length === 1 ? 候选3[0] : null;
          if (!行3 || !行3.addressable || 行3.revision !== 复.revision || !复制目标有效(复)) {
            作废复制操作();
            设复制值(null);
            设页内通知("绑定配置已变化或数据已失效，已关闭复制内容，请重新打开。");
            失效了 = true;
          }
        }
        var 反 = 反馈引用.current;
        if (反) {
          var 行4 = 当前新鲜行(反.id);
          if (!行4 || 行4.revision !== 反.revision) 设反馈值(null);
        }
        if (失效了) 详情控制.current = null;
        if (数据.动态行) 通知侧栏摘要入口已知(允许补查 === true);
      }

      function 拉详情(id, revision) {
        var 代次 = ++详情代次.current;
        var 授权 = 授权代次.current;
        try { if (详情控制.current) 详情控制.current.abort(); } catch (e) {}
        var ac = new AbortController();
        详情控制.current = ac;
        设详情值({ id: id, revision: revision, phase: "loading", data: null, error: null });
        return 拉JSON(API_绑定 + encodeURIComponent(id), ac.signal, true).then(function (结果) {
          if (!已挂载.current || 授权 !== 授权代次.current || 代次 !== 详情代次.current) return;
          var 现 = 详情引用.current;
          if (!现 || 现.id !== id || 现.revision !== revision) return;
          if (结果.aborted) return;
          if (结果.ok) {
            var 检 = 校验详情结果(结果.数据, id, revision);
            if (!检.ok) {
              if (检.changed) {
                收起受保护弹窗();
                设页内通知("绑定配置已变化，请刷新后重新打开详情。");
                void 拉总览(true);
                return;
              }
              设详情值(Object.assign({}, 现, { phase: "error", error: { kind: "invalid-response", code: "bad_response", text: "宿主返回的数据格式异常。" } }));
              return;
            }
            设详情值({ id: id, revision: revision, phase: "ready", data: 结果.数据.binding, error: null });
            return;
          }
          var 错 = 结果.error;
          if (错.kind === "auth" || 错.kind === "forbidden") { 处理权限失效(错); return; }
          设详情值(Object.assign({}, 现, { phase: "error", error: 错 }));
          if (错.kind === "binding-not-found" || 错.kind === "binding-ambiguous") {
            if (复制引用.current && 复制引用.current.id === id) 设复制值(null);
            设反馈值(null);
          }
        });
      }

      function 拉总览(强制, 手动补查) {
        if (准备中.current?.提交 || 解绑控制.current || 详情引用.current?.移除?.提交中) return Promise.resolve();
        if (!强制 && 总览在途.current) return Promise.resolve();
        var 代次 = ++总览代次.current;
        var 授权 = 授权代次.current;
        try { if (总览控制.current) 总览控制.current.abort(); } catch (e) {}
        var ac = new AbortController();
        总览控制.current = ac;
        总览在途.current = true;
        设总览值(function (旧) { return 旧.phase === "loading" ? 旧 : Object.assign({}, 旧, { refreshing: true }); });
        var 原页 = 目标选择.当前页();
        var 原码页 = 绑定码.当前页();
        var 原审批 = 审批.当前窗口();
        return 取总览(ac.signal, 强制 ? null : 总览引用.current.data).then(function (结果) {
          if (!已挂载.current || 授权 !== 授权代次.current || 代次 !== 总览代次.current) return;
          总览在途.current = false;
          if (结果.aborted) return;
          if (结果.ok) {
            if (准备中.current && (结果.数据.首次准备 !== 准备中.current.类型 ||
                结果.数据.pluginVersion !== 准备中.current.版本)) 清准备();
            绑定码.核对(原码页, 结果.数据);
            if (!结果.数据.动态行 || 结果.数据.capabilities.invitationCancelOnly === true ||
                !(结果.数据.capabilities.projectScope === true || 结果.数据.capabilities.sessionScope === true)) 目标选择.清除();
            else 目标选择.核对选择(原页, 结果.数据);
            审批.核对(原审批, 结果.数据);
            设总览值({ phase: "ready", data: 结果.数据, error: null, lastOkAt: Date.now(), staleError: null, refreshing: false });
            协调新总览(结果.数据, 手动补查 === true);
            return;
          }
          var 错 = 结果.error;
          if (错.kind === "auth" || 错.kind === "forbidden") { 处理权限失效(错); return; }
          处理非授权失败(错);
        });
      }

      function 关闭动态() {
        设弹层(null);
        归还焦点("grant");
      }

      function 打开动态(行, 元素) {
        if (等待提交() || !总览引用.current.data?.动态行?.includes(行) || 解绑控制.current) return;
        if (!行.publicView && 行.bindingStatus === "pending" && 行.hasApplication === true && 可审批) {
          记焦点("grant", 元素);
          设结果提示("");
          void 审批.打开(行, 元素);
          return;
        }
        记焦点("grant", 元素);
        设弹层({ key: 行.key });
      }

      async function 生成邀请(页, 设置, 关闭预览) {
        if (!可邀请 || 解绑控制.current || 总览引用.current.data?.invitationMode !== "public" ||
            document.visibilityState !== "visible" || !期限有效(页.截止)) return;
        const ac = 解绑控制.current = new AbortController();
        关闭预览();
        总览控制.current?.abort();
        总览代次.current++;
        总览在途.current = false;
        设总览值({ phase: "loading", data: null });
        设结果提示("正在生成邀请…");
        const r = await 拉JSON("/api/waybill/v1/sessions/invite", ac.signal, false, { selectionId: 页.selectionId, ...设置 });
        if (!已挂载.current || 解绑控制.current !== ac) return;
        解绑控制.current = null;
        if (r.status === 401 || r.status === 403) return 处理权限失效(r.error);
        const x = r.数据;
        设筛选("pending");
        设结果提示("请刷新并核对待绑定列表，未自动重试。");
        await 拉总览(true);
        const data = 总览引用.current.data;
        if (!已挂载.current || data?.invitationMode !== "public" || !r.ok || !指令有效(x) ||
            !是对话动作(x.actions) || document.visibilityState !== "visible") return;
        const 行 = data.动态行.find(item => item.publicView === x.publicView);
        // 服务只为本次生成、目标未变的邀请沿用回执编号。两张列表的展示短号可能不同。
        if (!行?.targetAvailable || 行.hasApplication !== false || 行.until !== x.deadline ||
            (行.title !== 页.title && !(行.title === 行.sessionShort && 页.title === 页.sessionShort)) ||
            行.bindingUntil !== 设置.bindingUntil ||
            x.bindingUntil !== 设置.bindingUntil || 行.timeoutMinutes !== 设置.timeoutMinutes ||
            x.timeoutMinutes !== 设置.timeoutMinutes) return;
        设结果提示("");
        设弹层({ key: 行.publicView });
      }

      async function 安装接入() {
        const installId = 总览.data?.installId;
        if ((!未配对 && !公开模式) || !installId || 总览引用.current.data !== 总览.data || !数据可用 || 解绑控制.current ||
            总览在途.current || document.visibilityState !== "visible") return;
        const ac = new AbortController();
        解绑控制.current = ac;
        if (公开模式) 关说明();
        设结果提示(公开模式 ? "请在本机核对检查或更新提示。" : "请在本机确认安装。取消不会绑定对话。");
        const r = await 拉JSON("/api/waybill/v1/sessions/install", ac.signal, false, { installId }, 185000);
        if (!已挂载.current || 解绑控制.current !== ac) return;
        解绑控制.current = null;
        if (r.status === 401 || r.status === 403) return 处理权限失效(r.error);
        const 状态 = r.ok && r.数据?.ok === true && r.数据.status;
        const 首次提示 = "本机入口握手通过。安装前打开的对话可能未加载工具，建议先在目标对话试握手。";
        设结果提示(状态 === "configured" ? "接入配置已写入。" + 首次提示 :
          状态 === "updated" ? "已更新 Codex 接入组件，本机入口握手通过。原绑定和任务已保留。" :
          状态 === "updated_repaired" ? "已更新组件并补回工具配置。" + 首次提示 :
          状态 === "repaired" ? "已补回 Waybill 工具配置。" + 首次提示 :
          状态 === "verified" ? "工具配置完整，本机入口握手通过。当前 Codex 对话是否已加载工具仍需在 Codex 中确认。" :
          状态 === "cancelled" ? "已取消安装。" :
          r.reason === "package" ? "当前插件缺少配套安装包，请使用带 Codex 接入组件的版本。" :
          r.reason === "platform" ? "当前仅支持 Windows 本机安装。" :
          r.reason === "python" ? "未找到受支持的本机 Python 3.14（64 位），请联系维护者核对安装环境。" :
          r.reason === "codex_home_missing" ? "未提交安装。未找到本机 Codex 用户目录，请先启动一次 Codex。若使用自定义目录，请核对该设置。" :
          公开模式 ? "未能核实原安装，请保留原配置和身份记录。不会自动重新配对。" :
          "安装结果待核实。请核对本机配置和配对状态，页面不会自动重试。");
        void 拉总览(true);
      }

      async function 提交公开操作(行, 设置) {
        const 绑定 = 行.bindingStatus === "bound", 批准 = !!弹层?.确认批准;
        const decision = 批准 ? "approve" : 绑定 ? "revoke" : 行.hasApplication ? "reject" : "cancel";
        if (解绑控制.current || 总览在途.current || (!!设置 === (批准 || !!弹层?.确认结束)) || 弹层?.key !== 行.publicView ||
            !总览引用.current.data?.动态行?.includes(行) || document.visibilityState !== "visible") return;
        if (行.until !== null && !期限有效(行.until)) { 关闭动态(); void 拉总览(true); return; }
        if (设置 && 设置.bindingUntil !== null && !期限有效(设置.bindingUntil)) {
          关闭动态(); 设结果提示("截止时间已过，请重新选择。"); return;
        }
        const ac = new AbortController();
        解绑控制.current = ac;
        设弹层(null);
        设结果提示(设置 ? "正在保存时限…" : 批准 ? "正在批准绑定…" : 绑定 ? "正在解绑…" : 行.hasApplication ? "正在拒绝申请…" : "正在取消邀请…");
        设总览值({ phase: "loading", data: null });
        刷新按钮.current?.focus();
        if (绑定 && !设置) 通知侧栏摘要清除();
        if (!设置 && (批准 || 绑定)) 通知侧栏摘要预期变更();
        const r = await 拉JSON("/api/waybill/v1/sessions/" + (设置 ? "terms" : 批准 || 绑定 ? "decide" : "dismiss"), ac.signal, false, {
          actionId: 行.publicAction, ...(设置 || { decision })
        });
        if (!已挂载.current || 解绑控制.current !== ac) return;
        解绑控制.current = null;
        if (r.status === 401 || r.status === 403) return 处理权限失效(r.error);
        if (批准 || 绑定) 通知侧栏摘要变更(false);
        const 成功 = r.ok && r.数据?.ok === true && (设置 ?
          r.数据.status === "updated" && r.数据.bindingUntil === 设置.bindingUntil &&
          r.数据.timeoutMinutes === 设置.timeoutMinutes && (绑定 || r.数据.deadline === Math.min(行.until, 设置.bindingUntil ?? Infinity)) :
          r.数据.status === (批准 ? "approved" : 绑定 ? "revoked" : 行.hasApplication ? "rejected" : "cancelled"));
        if (成功 && 批准) 设筛选("bound");
        设结果提示(成功
          ? 设置 ? 绑定 ? "绑定时限设置已保存。" : "时限已保存，尚未授权。请重新核对申请。" :
            批准 ? "已批准绑定，未发送任务。" : 绑定 ? "已解除绑定。" : 行.hasApplication ? "已拒绝申请，未授予权限。" : "已取消邀请。"
          : r.status === 409 ? "记录已变化，请重新核对列表。" : "操作结果待核实，请刷新列表。不会自动重试。");
        void 拉总览(true);
      }

      async function 保存时限(行, 分钟) {
        if (解绑控制.current || !行.timeoutId || document.visibilityState !== "visible") return;
        const 最新 = 总览引用.current.data?.动态行?.find(r => r.key === 行.key);
        if (最新?.timeoutId !== 行.timeoutId || !期限有效(行.until)) {
          审批.清除();
          关闭动态();
          设结果提示("绑定已变化，请刷新后重新核对。");
          void 拉总览(true);
          return;
        }
        const ac = new AbortController();
        解绑控制.current = ac;
        总览控制.current?.abort();
        总览代次.current++;
        总览在途.current = false;
        审批.清除();
        设弹层(null);
        设结果提示("正在保存时限…");
        设总览值({ phase: "loading", data: null });
        刷新按钮.current?.focus();
        const r = await 拉JSON("/api/waybill/v1/grants/timeout", ac.signal, false, { timeoutId: 行.timeoutId, timeoutMinutes: 分钟 });
        if (!已挂载.current || 解绑控制.current !== ac) return;
        解绑控制.current = null;
        if (r.status === 401 || r.status === 403) return 处理权限失效(r.error);
        设结果提示(r.ok && r.数据?.ok === true && r.数据.timeoutMinutes === 分钟
          ? "时限已保存，从下一项任务起生效。" + (行.hasApplication ? "请重新打开申请核对绑定。" : "")
          : "未能确认时限是否保存，请刷新后核对。不会自动重试。");
        void 拉总览(true);
      }

      async function 确认解绑(行) {
        var 总 = 总览引用.current;
        if (解绑控制.current || 总览在途.current || !弹层?.解绑 || 弹层.key !== 行.key ||
            !总.data?.动态行?.includes(行) || 行.bindingStatus !== "bound" || document.visibilityState !== "visible") return;
        if (行.until <= Date.now()) { 关闭动态(); void 拉总览(true); return; }
        const 换绑 = 弹层.换绑;
        if (换绑 && (!可换绑 || !总.data.capabilities.rebind || 绑定码.当前页())) return;
        var ac = new AbortController();
        解绑控制.current = ac;
        设弹层(null);
        if (换绑) 绑定码.开始换绑();
        设结果提示(换绑 ? "正在撤销原授权并核对收尾状态…" : "正在解绑…");
        设总览值({ phase: "loading", data: null });
        通知侧栏摘要清除();
        通知侧栏摘要预期变更();
        刷新按钮.current?.focus();
        var 结果 = await 拉JSON("/api/waybill/v1/grants/" + (换绑 ? "rebind" : "revoke"), ac.signal, false,
          { actionId: 行.actionId, ...(换绑 && { rowId: 行.rowId }) });
        if (!已挂载.current || 解绑控制.current !== ac) return;
        解绑控制.current = null;
        const 退回 = !绑定码.当前页() || 已收起.has(绑定码.当前页());
        if (换绑) 绑定码.完成换绑();
        if (结果.status === 401 || 结果.status === 403) { 处理权限失效(结果.error); return; }
        通知侧栏摘要变更(true);
        const r = 结果.数据;
        if (!结果.ok || r?.ok !== true || typeof r.pendingCleanup !== "boolean" ||
            (换绑 && (r.rowId !== 行.rowId || Object.keys(r).length !== 4 ||
              (r.invitation !== null && (r.pendingCleanup || !是对象(r.invitation)))))) {
          设结果提示(换绑 ? "未能确认换绑结果。原授权可能已撤销，请核对已绑定和待绑定列表。页面不会自动重试。" :
            "未能确认解绑结果。请核对刷新后的列表，页面不会自动发起新的解绑操作。");
        } else if (换绑 && !r.pendingCleanup) {
          if (r.invitation && document.visibilityState === "visible") {
            设结果提示(退回 ? "" : "原授权已撤销。请核对对话，再把新指令发给新的客户端。");
            return 绑定码.换绑(r.invitation, 行, 退回);
          }
          设结果提示("原授权已撤销，未能确认新码。请刷新待绑定列表，核实对话和权限后再操作。");
        } else {
          设结果提示(结果.数据.pendingCleanup ? "已解绑。旧任务仍需收尾，期间保持提问限制，请等对话恢复可选后再绑定。" : "已解绑，原对话和历史记录已保留。");
        }
        if (document.visibilityState === "visible") void 拉总览(true);
      }

      useEffect(function () {
        已挂载.current = true;
        var 定时 = null;
        function 停() { if (定时) { clearInterval(定时); 定时 = null; } }
        function 可见() { return document.visibilityState === "visible"; }
        function 启() {
          if (定时 || !可见()) return;
          定时 = setInterval(function () { if (可见()) void 拉总览(false); }, 轮询毫秒);
        }
        function 处理可见性() {
          if (可见()) { 停(); void 拉总览(false); 启(); }
          else {
            停();
            if (准备中.current) {
              清准备();
              设总览值({ phase: "loading", data: null });
            }
            if (详情引用.current?.移除?.提交中) 设结果提示("移除结果待核实，请核对旧版配置。页面不会自动重试。");
            if (解绑控制.current) {
              解绑控制.current.abort();
              解绑控制.current = null;
              设结果提示("操作结果待核实，请核对已绑定和待绑定列表。页面不会自动重试。");
            }
            目标选择.清除();
            绑定码.清除();
            审批.清除();
            if (总览引用.current.data?.动态行 || 总览在途.current) {
              总览控制.current?.abort();
              总览代次.current++;
              总览在途.current = false;
              if (总览引用.current.data?.动态行) {
                清空受保护状态();
                设总览值({ phase: "loading", data: null });
              }
            }
          }
        }
        document.addEventListener("visibilitychange", 处理可见性);
        if (可见()) void 拉总览(true);
        启();
        return function () {
          已挂载.current = false;
          准备中.current?.控制.abort();
          准备中.current = null;
          解绑控制.current?.abort();
          解绑控制.current = null;
          document.removeEventListener("visibilitychange", 处理可见性);
          停();
          授权代次.current += 1;
          总览代次.current += 1;
          详情代次.current += 1;
          作废复制操作();
          作废公开复制();
          try { if (总览控制.current) 总览控制.current.abort(); } catch (e) {}
          try { if (详情控制.current) 详情控制.current.abort(); } catch (e) {}
          总览控制.current = null;
          详情控制.current = null;
        };
      }, []);

      // ── 对话框打开/关闭 ────────────────────────────────────────
      function 打开说明(触发元素) { 作废复制操作(); 作废公开复制(); 记焦点("guide", 触发元素 || 说明入口引用.current); 设说明反馈(""); 设检查反馈(""); 设说明开(true); }
      function 关说明() { 作废复制操作(); 作废公开复制(); 设说明开(false); 归还焦点("guide"); }
      function 打开新增(触发元素) {
        if (等待提交() || 解绑控制.current || !数据可用 || 总览引用.current.data !== 总览.data || 准备中.current || document.visibilityState !== "visible") return;
        记焦点("add", 触发元素);
        记焦点("ticket", 触发元素);
        设结果提示("");
        if (直选 && 可发码 && (!总览.data.invitationMode || 可邀请)) 目标选择.读取直选();
        else if (可选项目) 目标选择.读取项目();
        else if (可准备) void 预览准备();
      }
      function 清准备() {
        if (!准备中.current) return;
        准备中.current.控制.abort();
        准备中.current = null;
        设准备页(null);
      }
      function 关新增() {
        if (准备中.current?.提交) return 收起提交(准备中.current, 设准备页, () => 归还焦点("add"));
        清准备();
        归还焦点("add");
      }
      function 仍在准备(项, r) {
        if (准备中.current !== 项 || !已挂载.current || document.visibilityState !== "visible") return false;
        if (r?.status === 401 || r?.status === 403 || ["auth", "forbidden"].includes(r?.error?.kind)) {
          处理权限失效(r.error);
          return false;
        }
        return true;
      }
      function 准备停止(reason) {
        清准备();
        总览代次.current++;
        总览控制.current?.abort();
        总览在途.current = false;
        设总览值(旧 => ({ ...旧, refreshing: false, data: { ...旧.data,
          首次准备: Object.hasOwn(首次说明, reason) ? reason : "setup_review" } }));
        刷新按钮.current?.focus();
      }
      async function 预览准备() {
        var 项 = { 控制: new AbortController(), 版本, 类型: 总览.data.首次准备 };
        准备中.current = 项;
        设准备页("检查");
        var r = await 准备请求("preview", {}, 项.控制.signal);
        if (!仍在准备(项, r)) return;
        var x = r.数据;
        if (!r.ok || x.ok !== true || x.state !== (项.类型 === "reset" ? "confirm-reset" : "confirm") || !项目编号(x.reviewId) ||
            !期限有效(x.confirmBy) || x.confirmBy > Date.now() + 60000)
          return 准备停止(r.reason || "setup_unavailable");
        项.reviewId = x.reviewId;
        项.截止 = x.confirmBy;
        设准备页("确认");
      }
      async function 确认准备() {
        var 项 = 准备中.current;
        if (!项?.reviewId || 项.提交 || !仍在准备(项)) return;
        if (!期限有效(项.截止)) return 准备停止("setup_stale");
        项.提交 = true;
        设准备页("提交");
        总览代次.current++;
        总览控制.current?.abort();
        总览在途.current = false;
        var signal = 项.控制.signal, reviewId = 项.reviewId;
        var 回执 = await 准备请求("confirm", { reviewId, confirmed: true, ...(项.类型 === "reset" && { resetLegacy: true }) }, signal);
        if (!仍在准备(项, 回执)) return;
        // 浏览器可能在未收到响应头时重送同一 POST。重复编号也要核实首次送达的结果。
        if (回执.status === 400 || (回执.status === 409 && 回执.reason !== "setup_stale"))
          return 准备停止(回执.reason);
        // 原管理路由可能已卸载。即使确认响应丢失，也只查询这次准备的结果。
        if (!已收起.has(项)) 设准备页("核实");
        for (var ms of [0, 250, 750, 1500]) {
          if (ms) await new Promise(resolve => setTimeout(resolve, ms));
          if (!仍在准备(项)) return;
          var r = await 准备请求("status", { reviewId }, signal);
          if (!仍在准备(项, r)) return;
          if (!r.ok || r.数据.ok !== true || !["ready", "limited"].includes(r.数据.state)) continue;
          var 新 = await 取总览(signal);
          if (!仍在准备(项, 新)) return;
          if (!新.ok || !新.数据.动态行 || 新.数据.pluginVersion !== 项.版本) continue;
          var 能力 = 新.数据.capabilities;
          清准备();
          设总览值({ phase: "ready", data: 新.数据, lastOkAt: Date.now(), refreshing: false });
          协调新总览(新.数据, true);
          通知侧栏摘要变更(false);
          if (!已收起.has(项) && r.数据.state === "ready" && (能力.sessionScope === true || 能力.projectScope === true) && 能力.targetSelection === true &&
              能力.invitationCodes === true && 能力.applicationApproval === true && 能力.applicationReview === true &&
              !能力.coordinationConflict && !能力.invitationCancelOnly &&
              !能力.pendingCleanup && !新.数据.invitationMode && !新.数据.动态行.length) {
            if (能力.sessionScope === true) 目标选择.读取直选();
            else 目标选择.读取项目();
          } else 设结果提示(新.数据.invitationMode === "unpaired" ? "" : "本机准备已完成。请核对当前绑定列表和接入条件。");
          return;
        }
        准备停止(回执.reason === "setup_stale" && r.reason === "setup_stale" ? "setup_stale" : "setup_review");
      }
      function 打开旧版说明(触发元素) { 记焦点("legacy", 触发元素); 设旧版开(true); }
      function 关旧版() { 设旧版开(false); 归还焦点("legacy"); }

      function 打开详情(行, 触发元素) {
        if (等待提交() || !行 || !行.addressable) return;
        var 总 = 总览引用.current;
        if (总.phase !== "ready" || 总.staleError) return;
        作废复制操作();
        作废公开复制();
        详情代次.current += 1;
        记焦点("detail", 触发元素);
        设页内通知(null);
        设反馈值(null);
        设复制值(null);
        void 拉详情(行.id, 行.revision);
      }
      function 关详情() {
        if (详情引用.current?.移除?.提交中) {
          设详情值({ ...详情引用.current, 已收起: true });
          归还焦点("detail");
          return;
        }
        作废复制操作();
        详情代次.current += 1;
        try { if (详情控制.current) 详情控制.current.abort(); } catch (e) {}
        详情控制.current = null;
        设详情值(null);
        设复制值(null);
        设反馈值(null);
        归还焦点("detail");
      }

      function 打开复制弹窗(项, 触发元素) {
        记焦点("copy", 触发元素);
        设复制值(Object.assign({ 提示: "", 成功: null, 自动选中: false }, 项));
      }
      function 关复制弹窗() {
        作废复制操作();
        设复制值(null);
        归还焦点("copy");
      }

      function 复制失败提示() {
        if (复制文本域引用.current) {
          try { 复制文本域引用.current.focus(); 复制文本域引用.current.select(); } catch (e) {}
        }
      }

      function 直接复制队列(触发元素) {
        var 详 = 详情引用.current;
        if (!详 || 详.phase !== "ready" || !详.data) return Promise.resolve();
        var 详情代 = 详情代次.current;
        var 操作号 = ++复制操作代次.current;
        作废公开复制();
        var 目标 = { kind: "access", id: 详.data.id, revision: 详.data.revision };
        if (!复制目标有效(目标)) {
          设反馈值({ id: 详.data.id, revision: 详.data.revision, ok: false, text: "数据已过期或已变化，请刷新后重试。" });
          return Promise.resolve();
        }
        var 授权 = 授权代次.current;
        var 文本 = 详.data.queueDir;
        var 守卫 = function () {
          return 已挂载.current && 授权 === 授权代次.current && 操作号 === 复制操作代次.current
            && 详情代 === 详情代次.current && 复制目标有效(目标);
        };
        return 复制文本(文本, 守卫).then(function (成) {
          if (!守卫()) return;
          if (成) {
            设反馈值({ id: 目标.id, revision: 目标.revision, ok: true, text: "已复制队列路径。" });
          } else {
            设反馈值(null);
            打开复制弹窗({ kind: "queue", id: 目标.id, revision: 目标.revision, text: 文本, title: "复制队列路径", 提示: "复制失败，请手动复制选中文字。", 成功: null, 自动选中: true }, 触发元素);
          }
        });
      }

      function 打开接入信息(触发元素) {
        var 详 = 详情引用.current;
        if (!详 || 详.phase !== "ready" || !详.data) return;
        ++复制操作代次.current;
        作废公开复制();
        if (!复制目标有效({ kind: "access", id: 详.data.id, revision: 详.data.revision })) {
          设反馈值({ id: 详.data.id, revision: 详.data.revision, ok: false, text: "数据已过期或已变化，请刷新后重试。" });
          return;
        }
        var 文本 = 接入信息文本(详.data);
        打开复制弹窗({ kind: "access", id: 详.data.id, revision: 详.data.revision, text: 文本, title: "复制接入信息", 提示: "", 成功: null, 自动选中: false }, 触发元素);
      }

      function 复制弹窗内复制() {
        var 项 = 复制引用.current;
        if (!项) return Promise.resolve();
        var 详情代 = 详情代次.current;
        var 操作号 = ++复制操作代次.current;
        作废公开复制();
        if (!复制目标有效(项)) {
          设复制值(null);
          设页内通知("数据已过期或已变化，已取消复制，请刷新后重试。");
          return Promise.resolve();
        }
        var 授权 = 授权代次.current;
        var 令牌 = 项;
        var 文本 = 项.text;
        var 守卫 = function () {
          return 已挂载.current && 授权 === 授权代次.current && 操作号 === 复制操作代次.current
            && 详情代 === 详情代次.current && 复制引用.current === 令牌 && 复制目标有效(项);
        };
        return 复制文本(文本, 守卫).then(function (成) {
          if (!守卫()) return;
          var 成功文案 = 项.kind === "access" ? "已复制接入信息。" : "已复制队列路径。";
          var 失败文案 = 项.kind === "access" ? "复制失败，请在上方文本框内全选后手动复制。" : "复制失败，请手动复制选中文字。";
          设复制值(Object.assign({}, 项, { 提示: 成 ? 成功文案 : 失败文案, 成功: 成 }));
          if (!成) 复制失败提示();
        });
      }

      function 复制公开说明(检查, 指令) {
        var 引用 = 检查 ? 检查文本域引用 : 握手文本域引用;
        var 反馈 = 检查 ? 设检查反馈 : 设说明反馈;
        设说明反馈(""); 设检查反馈("");
        var 操作号 = ++公开复制代次.current;
        var 守卫 = function () { return 已挂载.current && 操作号 === 公开复制代次.current; };
        return 复制文本(检查 ? 接入检查指令 : 指令, 守卫).then(function (成) {
          if (!守卫()) return;
          if (成) 反馈(检查 ? "已复制接入检查指令。请转发给外部智能体。" : "已复制握手指令。请转发给外部智能体。");
          else {
            反馈("请手动复制选中文字。");
            try { if (引用.current) { 引用.current.focus(); 引用.current.select(); } } catch (e) {}
          }
        });
      }

      // ── 弹窗显示/关闭副作用 ────────────────────────────────────
      useEffect(function () { var el = 说明引用.current; if (!el) return; try { if (!el.open) el.showModal(); } catch (e) { try { el.setAttribute("open", ""); } catch (e2) {} } }, [说明开]);
      useEffect(function () {
        var el = 新增引用.current, 项 = 准备中.current;
        if (!el || !项) return;
        if (!el.open) el.showModal();
        el.querySelector("h2").focus();
        if (准备页 !== "确认") return;
        var timer = setTimeout(() => {
          if (准备中.current === 项 && !项.提交) 准备停止("setup_stale");
        }, Math.max(0, 项.截止 - Date.now()));
        return () => clearTimeout(timer);
      }, [准备页]);
      useEffect(function () { var el = 旧版引用.current; if (!el) return; try { if (!el.open) el.showModal(); } catch (e) { try { el.setAttribute("open", ""); } catch (e2) {} } }, [旧版开]);
      useEffect(function () { var el = 详情对话框引用.current; if (!el) return; try { if (!el.open) el.showModal(); } catch (e) { try { el.setAttribute("open", ""); } catch (e2) {} } }, [详情 !== null]);
      useEffect(function () {
        var el = 复制对话框引用.current;
        if (!el) return;
        try { if (!el.open) el.showModal(); } catch (e) { try { el.setAttribute("open", ""); } catch (e2) {} }
        var 现 = 复制引用.current;
        if (现 && 现.自动选中) {
          try { if (复制文本域引用.current) { 复制文本域引用.current.focus(); 复制文本域引用.current.select(); } } catch (e3) {}
        }
      }, [复制框 !== null]);

      // ── 渲染辅助 ───────────────────────────────────────────────
      var 有数据 = 总览.phase === "ready" && !!总览.data;
      var 数据可用 = 有数据 && !总览.staleError;
      var 静态行 = 有数据 ? 总览.data.bindings : [];
      var 动态 = 有数据 && !!总览.data.动态行;
      var 可选项目 = 动态 && !仅可取消码 && 总览.data.capabilities.projectScope === true;
      var 行们 = 动态 ? 总览.data.动态行 : [];
      var 当前行 = 动态 && 弹层 && (!弹层.换绑 || 可换绑) && 行们.find(x => x.key === 弹层.key);
      useEffect(function () {
        if (!弹层) return;
        if (!当前行) {
          设弹层(null);
          if (动态) 设页内通知("绑定已变化，请重新核对列表。");
          刷新按钮.current?.focus();
          return;
        }
        var el = 弹层引用.current;
        if (!el) return;
        if (!el.open) el.showModal();
        if (弹层.解绑) {
          (弹层.换绑 ? el.querySelector("h2") : el.querySelector(".wb-cancel")).focus({ preventScroll: true });
          el.scrollTop = 0;
        }
      }, [弹层, 当前行?.key]);
      useEffect(function () {
        if (!动态 || !行们.length) return;
        var 到期 = 行们.reduce((t, x) => Math.min(t, x.until ?? Infinity), Infinity);
        if (到期 > Date.now() + 60000) return; // 常规刷新更早
        var 定时 = setTimeout(function () {
          if (总览引用.current.data !== 总览.data || 解绑控制.current) return;
          清空受保护状态();
          设总览值({ phase: "loading", data: null });
          void 拉总览(true);
        }, Math.max(0, 到期 - Date.now()));
        return function () { clearTimeout(定时); };
      }, [总览.data]);
      var 版本 = 有数据 && 总览.data.pluginVersion ? 总览.data.pluginVersion : "—";
      var 旧版数 = 静态行.length;
      var 全部数 = 行们.length;
      var 已绑定数 = 0, 待绑定数 = 0;
      for (var 行j = 0; 行j < 行们.length; 行j++) {
        if (行们[行j].bindingStatus === "bound") 已绑定数 += 1;
        if (行们[行j].bindingStatus === "pending") 待绑定数 += 1;
      }
      var 显示行们 = [];
      for (var 行k = 0; 行k < 行们.length; 行k++) {
        var 候选 = 行们[行k];
        if (筛选 === "all") 显示行们.push(候选);
        else if (筛选 === "bound" && 候选.bindingStatus === "bound") 显示行们.push(候选);
        else if (筛选 === "pending" && 候选.bindingStatus === "pending") 显示行们.push(候选);
      }
      var 标题计数 = Object.create(null);
      var 计数行们 = 动态 ? 行们 : 静态行;
      for (var 行m = 0; 行m < 计数行们.length; 行m++) {
        if (计数行们[行m].title) 标题计数[计数行们[行m].title] = (标题计数[计数行们[行m].title] || 0) + 1;
      }

      var 元信息 = 有数据 ? "v" + 版本 + " · 刷新于 " + 时间文本(总览.lastOkAt) : "";

      var 通知节点 = null;
      if (页内通知) {
        通知节点 = h("div", { className: "wb-note wb-warn-note", role: "status" }, 页内通知);
      } else if (总览.staleError) {
        通知节点 = h("div", { className: "wb-note wb-warn-note", role: "alert" },
          "刷新失败，显示的是上次成功数据（" + 时间文本(总览.lastOkAt) + "）：" + 总览.staleError.text + " 数据已过期，已暂停查看详情和复制，请点击「刷新」重试。");
      }

      function 渲染标题单元格(行, 索引, 诊断) {
        var 标题 = 行.title || 行.sessionShort || "未命名对话";
        var 副 = 行.直选 ? 行.sessionShort : (行.worktreeShort || "未配置") + " / " + (行.branch || "未指定");
        if (!行.直选 && 行.title && (标题计数[行.title] || 0) > 1) 副 += " · " + 行.sessionShort;
        var 可点 = 行.addressable && 数据可用;
        var 短号 = typeof 行.sessionShort === "string" && 行.sessionShort ? 行.sessionShort : "";
        var 详情名 = "查看详情：" + 标题 + (短号 && 短号 !== 标题 ? "，" + 短号 : "");
        var 内容 = h("span", { className: "wb-title-text", key: "text" },
          h("span", { className: "wb-title-main", title: 标题 }, 标题),
          !行.addressable ? h("span", { className: "wb-inline-warn" }, 行.issue === "duplicate-id" ? "ID 重复，无法唯一寻址，禁止操作。" : "ID 不支持无损寻址，禁止操作。") : null,
          诊断 ? h("span", { className: "wb-inline-warn" }, "需要处理：" + 诊断) : null
        );
        var 主件 = 可点 ? h("button", { type: "button", disabled: 等待提交(), className: "wb-title-btn", "aria-haspopup": "dialog", "aria-label": 详情名, title: "查看详情", onClick: function (ev) {
          if (行.legacy) 打开详情(行, ev.currentTarget);
          else 打开动态(行, ev.currentTarget);
        } }, 内容) : h("div", { className: "wb-title-box", role: "group" }, 内容);
        return h(React.Fragment, null,
          主件,
          副 !== 标题 && h("span", { className: "wb-sub" }, 副));
      }

      function 整行入口(行) {
        if (等待提交() || !行.addressable || !数据可用) return {};
        return {
          className: "wb-row",
          onClick(ev) {
            if (ev.target.closest("button, a, input, summary") || window.getSelection()?.isCollapsed === false) return;
            // 标题按钮也是唯一的键盘入口，沿用其寻址、权限检查及焦点归还。
            ev.currentTarget.querySelector(".wb-title-btn")?.click();
          }
        };
      }

      function 渲染动态行(行) {
        var 态 = 绑定状态信息(行);
        var 生效 = 行.bindingStatus === "bound";
        var 未核实 = 生效 && 行.callCount === null;
        return h("tr", { key: 行.key, "data-binding-status": 行.bindingStatus, ...整行入口(行) },
          h("td", null, 渲染标题单元格(行)),
          h("td", null, h("span", { className: "wb-badge wb-" + 态.tone }, 态.label)),
          h("td", { className: "wb-agent" }, 生效 ? 行.clientName + " · " + 行.clientId.slice(0, 8).toUpperCase() :
            h("span", { className: "wb-muted" }, 行.publicView ?
              行.hasApplication ? 行.program === "codex" ? "Codex · " + 行.threadShort : "申请方待核实" : "等待申请" :
              行.hasApplication ? "待核对申请" : "等待使用绑定码")),
          h("td", { className: "wb-num-cell" }, h("span", { className: "wb-num" }, 生效 && !未核实 ? String(行.callCount) : "—"),
            生效 && !未核实 ? h("span", { className: "wb-num-unit" }, "次") : null,
            未核实 ? h("span", { className: "wb-sub", title: 计数说明 }, "领取记录待核实") : null)
        );
      }

      function 公开邀请弹窗(行) {
        const 绑定 = 行.bindingStatus === "bound", 待审 = 行.hasApplication, 批准 = 弹层.确认批准;
        const 确认 = 批准 || 弹层.确认结束, 操作 = 绑定 ? "解除绑定" : 待审 ? "拒绝申请" : "取消邀请";
        const 字段 = [["DSH 对话", 行.title], ["对话短号", 行.sessionShort]];
        if (绑定) 字段.push(["接入方", "Codex"], ["客户端编号", 行.clientId],
          ["调用次数", 行.callCount === null ? "—（领取记录待核实）" : String(行.callCount)]);
        if (待审) 字段.push(["申请方", 行.program === "codex" ? "Codex · " + 行.threadShort : "暂不可核实"],
          ["客户端编号", 行.clientId], ["核对号", 行.comparison]);
        if (待审 && 行.program === "codex" && !确认)
          字段.push(["外部对话", h(对话来源, { key: 行.publicView, 行, 失权: 处理权限失效 })]);
        字段.push([绑定 ? "允许操作" : "拟授予操作", 对话操作说明]);
        const 时间 = t => new Date(t).toLocaleString("zh-CN", { hour12: false, timeZoneName: "short" });
        if (!绑定) 字段.push([待审 ? "确认期限" : "邀请到期", 时间(行.until)]);
        if (确认 || !行.targetAvailable || (待审 && !行.program)) 字段.push(
          ["绑定时限", 行.bindingUntil === null ? "永久（直到手动解绑）" : 时间(行.bindingUntil)],
          ["单次任务时限", 行.timeoutMinutes === null ? "不限时" : 行.timeoutMinutes + " 分钟"]);
        return h("dialog", { className: "wb-dialog wb-detail", ref: 弹层引用, "aria-labelledby": "wb-grant-title",
          ...弹窗交互(关闭动态) },
          详情标题("wb-grant-title", 批准 ? "确认批准绑定？" : 确认 ? "确认" + 操作 + "？" : 绑定 ? "绑定详情" : "待绑定详情", 关闭动态),
          h("p", { className: "wb-hint" }, 批准 ? "请核对申请方、核对号与期限。外部任务可使用该对话已有工具和权限。绑定期间禁止动态提问，手动对话也受限。批准不会发送任务。" :
            绑定 ? 确认 ? "解绑后原授权失效，对话和历史记录保留。" : 行.targetAvailable ?
              "请在已绑定的 Codex 对话中明确交代任务。绑定期间禁止动态提问，手动聊天也适用。" : "暂无法核实原对话或申请方，可解除绑定。" :
            确认 ? "原邀请将失效。如需绑定，请重新发起邀请。" :
            !行.targetAvailable ? "无法核实原对话。仅可结束这次邀请。" :
            待审 ? "请与外部对话回复的客户端编号和核对号逐一比对。" :
              "等待外部对话提交申请。邀请到期前可取消。"),
          h("dl", null, 字段.map(([名, 值]) => h(React.Fragment, { key: 名 }, h("dt", null, 名), h("dd", null, 值)))),
          !确认 && !绑定 && !待审 && 行.targetAvailable && 可邀请 &&
            h(公开复制, { key: "copy-" + 行.publicView, 行, 失权: 处理权限失效 }),
          !确认 && 行.targetAvailable && (!待审 || 行.program === "codex") &&
            h(公开期限栏, { key: 行.publicView, 行, 忙: !!总览.refreshing, 保存: 设置 => void 提交公开操作(行, 设置),
              批准: 待审 && (() => 设弹层({ key: 行.key, 确认批准: true })) }),
          h("div", { className: "wb-footer" },
            确认 && h("button", { type: "button", onClick: () => 设弹层({ key: 行.key }) }, "返回"),
            h("button", { type: "button", className: 批准 ? "wb-primary" : "wb-danger", disabled: !!总览.refreshing,
              onClick: () => 确认 ? void 提交公开操作(行) : 设弹层({ key: 行.key, 确认结束: true }) },
              批准 ? "确认批准" : 确认 ? 绑定 ? "确认解绑" : 待审 ? "确认拒绝" : "确认取消" : 操作)));
      }

      function 动态弹窗(行) {
        if (行.publicView) return 公开邀请弹窗(行);
        var 生效 = 行.bindingStatus === "bound";
        var 可取消码 = (可发码 || 仅可取消码) && !生效 && !行.hasApplication;
        function 管理码(op) {
          if (!总览引用.current.data?.动态行?.includes(行)) return;
          设结果提示("");
          设弹层(null);
          记焦点("ticket", 焦点们.current.grant);
          void 绑定码.管理(行, op);
        }
        var 解绑 = 弹层.解绑 && 生效, 换绑 = 解绑 && 弹层.换绑;
        var 字段 = [["DSH 对话", 行.title === 行.sessionShort ? 行.title : 行.title + " · " + 行.sessionShort]];
        if (!行.直选) 字段.push([生效 ? "工作树" : "工作树短名", 生效 ? 行.worktree : 行.worktreeShort], ["允许分支", 行.branch]);
        if (生效) {
          字段.push(["授权客户端", 行.clientName + " · " + 行.clientId],
            ["接入模式", 行.accessMode === "personal" ? "普通模式" : "严格隔离"],
            ["允许操作", 行.直选 ? 对话操作说明 : 行.actions.map(a => 动作名.get(a)).join("、")],
            ["动态提问", 换绑 ? "绑定期间始终禁止，权限审批保留。" : "绑定期间始终禁止，包括手动对话。权限审批保留。请在最终回复中查看待确认事项。"]);
          if (!解绑) 字段.push(["调用次数", 行.callCount === null ? "—　" + 计数说明 : String(行.callCount)]);
        } else 字段.push(["进度", 行.hasApplication ? "已收到申请，等待核对" : "等待使用绑定码"]);
        字段.push([生效 ? "授权到期" : 行.hasApplication ? "确认期限" : "绑定码到期", new Date(行.until).toLocaleString("zh-CN", { hour12: false })]);
        return h("dialog", { className: 换绑 ? "wb-dialog wb-rebind" : "wb-dialog wb-detail", ref: 弹层引用, "aria-labelledby": "wb-grant-title",
          ...弹窗交互(关闭动态) },
          解绑 ? 详情标题("wb-grant-title", 换绑 ? "确认换绑？" : "确认解绑？", 关闭动态) :
            详情标题("wb-grant-title", 生效 ? "绑定权限" : "待绑定详情", 关闭动态),
          h("p", { className: "wb-hint" }, 生效 ? "按客户端授权。使用同一凭据的外部对话无法区分。" :
            可取消码 && 仅可取消码 ? "客户端通道暂不可用。可以取消旧码，暂时不能重新生成。" :
            可取消码 ? "尚未授权。原码无法再次查看，如有需要可重新生成。" :
            行.hasApplication ? "原码已使用，尚未授权。此页暂不支持核对申请。" : "尚未授权。此页暂不支持发码或核对申请。"),
          h("dl", null, 字段.map(([名, 值]) => h(React.Fragment, { key: 名 }, h("dt", null, 名), h("dd", null, 值)))),
          !解绑 && 编辑时限(行, 弹层, 设弹层, 保存时限),
          换绑 ? h("p", { className: "wb-note wb-warn-note" },
            "请先核对对话历史，DSH 可能向新客户端提及旧信息。确认后立即撤权，旧任务不会自动停止。收尾后才能发码，仍需单独批准新申请。取消或拒绝都不会恢复原授权。") :
          解绑 ? h("p", { className: "wb-note wb-warn-note" },
            "解绑立即撤销该客户端对本对话的权限，保留对话和历史记录。已投递的任务不会自动停止。收尾期间仍限制动态提问，请等对话恢复可选后再绑定。") : null,
          h("div", { className: "wb-footer" },
            解绑 ? h("button", { type: "button", className: "wb-cancel", onClick: 关闭动态 }, "取消") : null,
            生效 && !解绑 && 可换绑 && h("button", { type: "button", onClick: () => 设弹层({ key: 行.key, 解绑: true, 换绑: true }) }, "换绑"),
            生效 && !解绑 && h("button", { type: "button", className: "wb-danger", onClick: () => 设弹层({ key: 行.key, 解绑: true }) }, "解绑"),
            可取消码 && h("button", { type: "button", className: "wb-danger", onClick: () => 管理码("cancel") }, "取消绑定码"),
            可取消码 && 可发码 && h("button", { type: "button", onClick: () => 管理码("reissue") }, "重新生成"),
            解绑 ? h("button", { type: "button", className: "wb-danger", "aria-disabled": 总览.refreshing,
              onClick: () => void 确认解绑(行) }, 总览.refreshing ? "核对中…" : 换绑 ? "撤销并尝试生成新码" : "确认解绑") : null)
        );
      }

      function 渲染行(行, 索引) {
        var 已停用 = 旧版已停用(行);
        var 态 = 绑定状态信息(行);
        var 诊断 = !已停用 && 行.diagnostic && 行.diagnostic.needsAttention ? 行.diagnostic.message : null;
        var 键 = 行.addressable ? 行.id : ("unaddressable:" + 索引 + ":" + 行.id);
        return h("tr", { key: 键, ...整行入口(行), "data-waybill-id": 行.id, "data-binding-status": 行.bindingStatus, "data-addressable": 行.addressable ? "true" : "false", "data-legacy-disabled": 已停用 ? "true" : "false" },
          h("td", null, 渲染标题单元格(行, 索引, 诊断)),
          h("td", null, h("span", { className: "wb-badge wb-" + 态.tone }, 态.label)),
          h("td", { className: "wb-agent" }, h("span", { className: "wb-muted", title: "旧版文件队列无法确认外部智能体身份" }, "未验证（旧版）")),
          h("td", { className: "wb-num-cell" }, h("span", { className: "wb-num", title: "旧版文件队列不统计调用次数" }, "—"))
        );
      }

      var 可准备 = 数据可用 && !动态 && ["available", "reset"].includes(总览.data.首次准备);
      var 需重置 = 可准备 && 总览.data.首次准备 === "reset";
      // 失权或总览不可用时只提供 0.8 教程。不同版本的指令不能共用未完成的复制和反馈。
      var 新教程 = !!(!数据可用 || 公开模式 || 未配对 || 可准备 || (!动态 && 总览.data?.首次准备));
      useEffect(function () {
        作废公开复制();
        设说明反馈("");
        设检查反馈("");
      }, [新教程]);
      function 新增按钮() {
        return (动态 || 可准备) && h("button", { type: "button", className: "wb-primary",
          disabled: 等待提交() || !!解绑控制.current || !数据可用 || 未配对 || (公开模式 && !可邀请) || !(可选项目 || (直选 && 可发码) || 可准备),
          onClick: ev => 打开新增(ev.currentTarget) }, 需重置 ? "查看更新说明" : "＋ 新增绑定");
      }
      function 渲染空态() {
        if (全部数) return h("div", { className: "wb-empty" },
          h("h2", { className: "wb-empty-title" }, 筛选 === "bound" ? "暂无已绑定对话" : "暂无待绑定对话"));
        if (!数据可用 || (!动态 && !可准备)) {
          var 状态 = 总览.data.首次准备;
          return h("div", { className: "wb-empty", role: "status" },
            h("h2", { className: "wb-empty-title" }, !数据可用 ? "无法核实绑定状态" :
              状态 ? "暂时无法新增绑定" : "尚未启用动态绑定"),
            h("p", null, !数据可用 ? "请重新检查当前入口。" :
              首次说明[状态] || "当前入口不支持首次设置。请核对插件版本和本机权限。"),
            h("button", { type: "button", className: "wb-recheck", onClick: () => void 拉总览(true, true) }, "重新检查"));
        }
        if (需重置) return h("div", { className: "wb-empty" },
          h("h2", { className: "wb-empty-title" }, "发现旧版 Waybill 设置"),
          h("p", null, "0.8 需要重新设置并绑定对话。确认前不会重置旧数据。"), 新增按钮());
        return h("div", { className: "wb-empty" },
          h("h2", { className: "wb-empty-title" }, "还没有绑定对话"),
          h("p", null, 公开模式 ? "Codex 已配对。可先在目标对话试握手，握手不会绑定对话。" : "选择一个 DSH 对话，授权给外部 AI 使用。"),
          旧版数 > 0 && h("p", null, "旧版队列可能占用对话，请在下方核对。"),
          公开模式 ? h("div", { className: "wb-actions wb-first" }, 新增按钮(),
            !说明开 && !等待提交() && !解绑控制.current && !目标选择.弹窗 && h(首次握手)) : 新增按钮());
      }

      function 表格(列表, 渲染) {
        return h("table", { className: "wb-table" },
          h("thead", null, h("tr", null, ["DSH 对话", "绑定状态", "接入方", "调用次数"].map(
            名 => h("th", { key: 名, scope: "col" }, 名)))),
          h("tbody", null, 列表.map(渲染)));
      }

      function 渲染列表区域() {
        if (总览.phase === "loading") {
          return h("div", { className: "wb-box wb-loading", role: "status" }, "正在加载绑定…");
        }
        if (!有数据 && 总览.phase === "error") {
          var 错 = 总览.error || { kind: "load-failed", text: "加载失败。" };
          return h("div", { className: "wb-blank", role: "alert" },
            h("h2", null, 错误标题(错.kind)),
            h("p", null, 错.text),
            h("p", { className: "wb-hint" }, 错.kind === "invalid-response" ? "宿主返回的数据缺少必要字段；详情不完整时不显示零绑定。请确认插件与宿主版本后重试。" : "确认已通过 DSH 页面打开设置项后重试；若为宿主不可用，请确认 dsh-waybill 已作为 profile bundle 启用且宿主服务可用。"),
            h("div", { className: "wb-actions", style: { justifyContent: "center" } },
              h("button", { type: "button", className: "wb-primary", onClick: function () { void 拉总览(true, true); } }, "重试"),
              h("button", { type: "button", onClick: function (ev) { 打开说明(ev.currentTarget); } }, "打开使用说明")
            )
          );
        }
        var 表 = null;
        if (显示行们.length === 0) {
          表 = 渲染空态();
        } else {
          表 = 表格(显示行们, 动态 ? 渲染动态行 : 渲染行);
        }
        return h("section", { className: "wb-box", "aria-label": "绑定列表" },
          全部数 > 0 && h("div", { className: "wb-head" },
            h("div", { className: "wb-tabs", role: "tablist", "aria-label": "绑定筛选" },
              h("button", { type: "button", role: "tab", "aria-pressed": 筛选 === "all" ? "true" : "false", onClick: function () { 设筛选("all"); } }, "全部", h("span", { className: "wb-count" }, String(全部数))),
              h("button", { type: "button", role: "tab", "aria-pressed": 筛选 === "bound" ? "true" : "false", onClick: function () { 设筛选("bound"); } }, "已绑定", h("span", { className: "wb-count" }, String(已绑定数))),
              h("button", { type: "button", role: "tab", "aria-pressed": 筛选 === "pending" ? "true" : "false", onClick: function () { 设筛选("pending"); } }, "待绑定", h("span", { className: "wb-count" }, String(待绑定数)))
            )
          ),
          表
        );
      }

      useEffect(function () {
        if (详情?.移除?.reviewId) {
          const el = 详情对话框引用.current;
          el?.querySelector("h2")?.focus({ preventScroll: true });
          if (el) el.scrollTop = 0;
        }
      }, [详情?.移除?.reviewId]);

      async function 移除旧配置(确认) {
        const 详 = 详情引用.current, 总 = 总览引用.current;
        if (!详?.data || 详 !== 详情 || 详.移除?.提交中 || 详.移除?.核对中 ||
            !总.data?.动态行 || 总.data.capabilities.legacyRemoval !== true ||
            !旧版已停用(详.data) || !旧版已停用(当前新鲜行(详.id)) || 当前新鲜行(详.id).revision !== 详.revision ||
            总览在途.current || document.visibilityState !== "visible") return;
        const reviewId = 详.移除?.reviewId, target = encodeURIComponent(详.id);
        if (确认 && (!reviewId || !详.移除.已核对)) return;
        作废复制操作();
        设结果提示("");
        const ac = new AbortController();
        详情控制.current = ac;
        const 窗 = 设详情值({ ...详, 移除: 确认 ? { 提交中: true } : { 核对中: true } });
        const r = await 拉JSON("/api/waybill/v1/legacy/" + (确认 ? "remove" : "preview"), ac.signal, false,
          确认 ? { reviewId, confirmed: true } : { target, revision: 详.revision });
        if (!已挂载.current || 详情控制.current !== ac || ac.signal.aborted ||
            (详情引用.current !== 窗 && !(确认 && 详情引用.current?.已收起 && 详情引用.current.移除 === 窗.移除))) return;
        if (r.status === 401 || r.status === 403) return 处理权限失效(r.error);
        const 结果 = r.数据;
        if (!确认 && r.ok && 结果.ok === true && 结果.target === target && 结果.revision === 详.revision &&
            typeof 结果.reviewId === "string" && UUID.test(结果.reviewId)) {
          设详情值({ ...详, 移除: { reviewId: 结果.reviewId } });
          return;
        }
        const 原因 = new Map([
          ["legacy_source", "配置来源不唯一或宿主不支持安全移除，请由维护者核对配置。"],
          ["legacy_path", "无法核对队列、工作树或协调目录，请由维护者检查。"],
          ["legacy_files", "队列或管理目录仍有内容，请先人工核查任务与历史记录。请勿清空目录。"],
          ["legacy_busy", "目标仍有占用或关联锁，请等待收尾并核查旧实例。请勿手动删锁。"],
          ["legacy_changed", "配置已变化或确认已过期，请刷新后重新核对。"]
        ]).get(r.reason);
        if (!确认) {
          设详情值({ ...详, 移除: { 失败: 原因 || "无法完成安全检查，请核对旧配置及宿主状态。" } });
          return;
        }
        收起受保护弹窗();
        设总览值({ phase: "loading", data: null });
        设结果提示(r.ok && 结果.ok === true && 结果.removed === true && 结果.reviewId === reviewId ?
          "已移除旧配置。对话、历史和队列文件均已保留。请重新选择对话核对可用状态。" :
          原因 || "未能确认移除结果，请核对旧版配置和宿主状态。页面不会自动重试。");
        刷新按钮.current?.focus();
        void 拉总览(true);
      }

      function 渲染详情内容() {
        if (!详情) return null;
        if (详情.phase === "loading") return h("p", { className: "wb-status", role: "status" }, "正在加载详情…");
        if (详情.phase === "error" || !详情.data) {
          var 错 = 详情.error || { text: "加载失败。" };
          return h("div", null,
            h("p", { className: "wb-note wb-warn-note", role: "alert" }, "详情加载失败：" + 错.text),
            h("div", { className: "wb-footer" },
              h("button", { type: "button", className: "wb-primary", onClick: function () { if (详情) void 拉详情(详情.id, 详情.revision); } }, "重试")
            )
          );
        }
        var b = 详情.data;
        var 标题 = b.title || b.sessionShort || b.id;
        var 提示 = 复制反馈 && 复制反馈.id === b.id && 复制反馈.revision === b.revision ? 复制反馈.text : "";
        var 旧停用 = 旧版已停用(b);
        var 可移除 = 旧停用 && 动态 && 总览.data.capabilities.legacyRemoval === true;
        var 移除 = 详情.移除;
        if (移除?.核对中 || 移除?.提交中) return h("p", { role: "status" }, 移除.提交中 ? "正在移除旧配置…" : "正在核对来源、队列与锁…");
        if (移除?.reviewId) return h("div", null,
          h("p", { className: "wb-note wb-warn-note" }, "仅移除这条已停用的旧版文件队列配置。保留 DSH 对话、历史、队列和锁，不会自动绑定。请在 60 秒内确认。"),
          h("dl", null, [["DSH 对话", 标题], ["会话标识", b.sessionId], ["配置 ID", b.id], ["工作树", b.worktree],
            ["期望分支", b.expectedBranch], ["队列目录", b.queueDir]].map(([名, 值]) =>
              h(React.Fragment, { key: 名 }, h("dt", null, 名), h("dd", null, 值)))),
          h("label", null, h("input", { type: "checkbox", checked: !!移除.已核对, onChange: ev => {
            if (详情引用.current === 详情) 设详情值({ ...详情, 移除: { ...移除, 已核对: ev.target.checked } });
          } }), " 已停止向旧队列派单，确认任务已收尾并已备份配置"),
          h("div", { className: "wb-footer" },
            h("button", { type: "button", onClick: () => 设详情值({ ...详情, 移除: null }) }, "取消"),
            h("button", { type: "button", className: "wb-danger", disabled: !移除.已核对 || 总览.refreshing,
              onClick: () => void 移除旧配置(true) }, "确认移除")));
        var 诊断 = !旧停用 && b.diagnostic && b.diagnostic.needsAttention ? b.diagnostic.message : null;
        var 有效 = 复制目标有效({ kind: "access", id: b.id, revision: b.revision });
        var 字段 = [
          ["DSH 对话", 标题],
          ["绑定状态", 旧停用 ? h("span", { className: "wb-badge wb-off" }, "已停用") : "旧版文件队列"],
          ["期望分支", h("code", null, b.expectedBranch || "（未指定）")]
        ];
        if (!旧停用) 字段.push(["动态提问", b.dynamicQuestions === "restricted" ? "已限制（包括手动对话）" : "未限制（旧版兼容配置）"]);
        var 高级 = [
          ["绑定 ID", b.id], ["会话标识", b.sessionId], ["工作树", b.worktree || "（未配置）"],
          ["队列目录", b.queueDir || "（未配置）"],
          ["配置来源", b.configSource === "legacy-loader-entry" ? "旧版静态配置（宿主 Loader 条目）" : String(b.configSource || "—")]
        ];
        var 配置项 = b.config || {};
        return h("div", null,
          h("p", { className: "wb-hint" }, 旧停用 ? "这是保留的旧版队列配置，不计入绑定。" : "旧版文件队列未验证接入方，不统计调用次数。"),
          诊断 ? h("div", { className: "wb-note wb-warn-note", role: "alert" }, "运行诊断：" + 诊断) : null,
          h("dl", null, 字段.map(function (对, i) { return h("div", { key: i, style: { display: "contents" } }, h("dt", null, 对[0]), h("dd", null, 对[1])); })),
          可移除 ? h(React.Fragment, null,
            移除?.失败 && h("p", { role: "alert", className: "wb-note" }, 移除.失败),
            h("button", { type: "button", className: "wb-danger", disabled: !有效 || 总览.refreshing,
              onClick: () => void 移除旧配置(false) }, "移除旧配置")
          ) : 旧停用 ? h("details", null,
            h("summary", null, "如何移除这条配置？"),
            h("p", { className: "wb-hint" }, "旧配置在此处只读。请由维护者核对下方绑定 ID，确认旧任务已收尾并备份后，从宿主配置中移除对应的旧队列条目。无需删除 DSH 对话、队列文件或锁。")
          ) : null,
          h("details", { className: "wb-advanced" },
            h("summary", null, "高级信息"),
            h("dl", null, 高级.map(([名, 值]) => h(React.Fragment, { key: 名 }, h("dt", null, 名), h("dd", null, h("code", null, 值))))),
            h("div", { className: "wb-actions" },
              h("button", { type: "button", disabled: !有效, onClick: function (ev) { void 直接复制队列(ev.currentTarget); } }, "复制队列路径"),
              h("button", { type: "button", disabled: !有效, onClick: function (ev) { 打开接入信息(ev.currentTarget); } }, "复制接入信息")
            ),
            h("p", { className: "wb-status", role: "status", "aria-live": "polite" }, 提示),
            h("p", { className: "wb-hint" }, "复制不会派单。复制前会重新核对配置。" + (旧停用 ? "" : "请按原流程处理停用，动态解绑不会停用旧队列。")),
            h("details", null,
              h("summary", null, "查看配置（只读）"),
              h("dl", { className: "wb-kv" },
                h("dt", null, "轮询间隔（pollMs）"), h("dd", null, String(配置项.pollMs) + " ms"),
                h("dt", null, "自动抓取回复（autoCaptureReply）"), h("dd", null, 配置项.autoCaptureReply ? "是" : "否"),
                h("dt", null, "单任务超时（taskTimeoutMs）"), h("dd", null, String(配置项.taskTimeoutMs) + " ms"),
                h("dt", null, "队列告警深度（queueWarnDepth）"), h("dd", null, String(配置项.queueWarnDepth)),
                h("dt", null, "脏基线即失败（failOnDirtyBaseline）"), h("dd", null, 配置项.failOnDirtyBaseline ? "是" : "否"),
                h("dt", null, "补丁上限（maxPatchBytes）"), h("dd", null, String(配置项.maxPatchBytes) + " 字节"),
                h("dt", null, "Git 证据模式（gitMode）"), h("dd", null, 配置项.gitMode === "off" ? "off（关闭）" : "required（必需）"),
                h("dt", null, "收敛等待（convergeWaitMs）"), h("dd", null, String(配置项.convergeWaitMs) + " ms"),
                h("dt", null, "禁止动态提问（disableDynamicQuestions）"), h("dd", null, 配置项.disableDynamicQuestions ? "是" : "否"),
                h("dt", null, "协调目录（coordDir）"), h("dd", null, h("code", null, 配置项.coordDir || "")),
                h("dt", null, "管理目录（adminDir）"), h("dd", null, h("code", null, 配置项.adminDir || ""))
              )
            )
          )
        );
      }

      function 握手操作(指令, 行数) {
        return h(React.Fragment, null,
          h("textarea", { ref: 握手文本域引用, rows: 行数, readOnly: true, "aria-label": "握手指令", value: 指令 }),
          h("div", { className: "wb-actions" },
            h("button", { type: "button", className: "wb-primary", onClick: function () { void 复制公开说明(false, 指令); } }, "复制握手指令"),
            h("small", { role: "status", "aria-live": "polite" }, 说明反馈)));
      }

      function 派单技巧() {
        return h(React.Fragment, null,
          h("p", null, "派单技巧（可选）　你可以一次说清总目标，让外部智能体分步派单。建议每次只派一个可以独立验收的目标。紧密相关的修改和测试可以同单交付。比如先修复解绑后仍显示旧信息的问题，连同回归测试一起验收，再调整列表布局。需要一起改才能验证的内容也可以合在一单。这只是可选技巧，不增加强制限制。"),
          h("p", null, "想逐步确认时，可以对外部智能体说「请先拆分任务，这次只派第一项。验收后告诉我结果，等我确认再继续。」"));
      }

      function 渲染说明内容() {
        if (新教程) return h("div", { className: "wb-guide" },
          详情标题("wb-guide-title", "使用说明", 关说明),
          h("h3", null, "1　选择 DSH 对话"),
          需重置 && h("p", null, "先确认旧任务已结束，再点「查看更新说明」。旧版绑定不会保留。"),
          可准备 && !需重置 && h("p", null, "点「新增绑定」，阅读首次设置说明后点「准备并继续」。"),
          h("p", null, !数据可用 ? "当前无法确认接入状态。恢复连接和管理权限后刷新页面，再按提示检查或安装 Codex 接入。" :
            !动态 || 未配对 ? "完成首次设置后点「安装 Codex 接入」，在本机核对后确认。只需安装一次，已打开的 Codex 可能需要刷新工具或重开。" :
            "本机已配对 Codex。点「新增绑定」，按工作区、标题或短号筛选。工作区资料暂不可用时仍可按标题或短号选择，需要核实归属时等连接恢复后点「重新读取」；找不到时先在 DSH 打开目标对话。"),
          h("p", null, "同一工作区可选多个对话，每个对话只能绑定一个外部对话。绑定默认永久，单次任务默认不限时，两项均可在详情中修改。"),
          公开模式 && 总览.data.installId && h("div", null,
            h("p", null, "此处检查本机配置和服务连接。只有在目标 Codex 对话里试握手，才能确认它已加载工具。"),
            h("button", { type: "button", disabled: !数据可用 || 总览.refreshing || !!解绑控制.current, onClick: 安装接入 }, "检查 Codex 接入")),
          h("details", null,
            h("summary", null, "可选 · 复制握手指令，检查当前 Codex 对话能否接入"),
            h("p", null, "安装后把以下指令发给 Codex。握手不会读取或绑定 DSH 对话。"),
            握手操作(对话握手指令, 5),
            h("p", null, "若提示「本对话未加载」，不用重装。可用安装后新建的对话测试，但它不能代替原对话。要继续用原对话，请在其他工作空闲时刷新 Codex 工具或重开 Codex，再回原对话握手。")),
          h("h3", null, "2　转发一次"),
          h("p", null, "核对权限和期限，点「生成邀请」和「复制绑定指令」，发给目标 Codex 对话。公开邀请最多有效 5 分钟，本身不授予权限。未收到申请前可在待绑定详情中再次复制或取消。"),
          h("h3", null, "3　回到这里批准"),
          h("p", null, "打开待绑定详情，逐一比对申请方、外部对话、客户端编号和核对号。确认无误再批准。不认识的申请请拒绝。换绑时先解绑，再为新对话生成邀请。"),
          h("p", null, "批准后不会自动派单。请在原外部对话明确交代任务，完成后可按需读取答复。"),
          派单技巧(),
          h("p", null, "普通模式用于防误操作，请只在可信电脑上使用。绑定期间禁止动态提问，手动聊天也适用。"),
          h("div", { className: "wb-footer" }, h("button", { type: "button", onClick: 关说明 }, "返回列表")));
        var 旧项目 = 动态 && 总览.data.capabilities.projectScope === true;
        return h("div", { className: "wb-guide" },
          h("div", { className: "wb-guide-top" },
            详情标题("wb-guide-title", "使用说明", 关说明),
            h("p", { className: "wb-hint" }, 可准备 ? "首次使用从「新增绑定」开始。也可以先让外部 AI 测试握手。" :
              动态 ? "在绑定详情中核对权限、调用次数和解绑。" : "当前入口只读，新增绑定暂不可用。仍可查看帮助。")
          ),
          h("h3", null, "1　先握手，检查能否接入（可选）"),
          h("p", null, "点击「复制握手指令」，把整段文字发给外部智能体。握手不需要选择 DSH 对话，也不会授予任何对话权限。"),
          握手操作(握手指令, 9),
          h("details", null,
            h("summary", null, "找不到客户端或握手失败？"),
            h("p", null, "请确认外部智能体与 DSH 在同一台电脑上，已配置可信脚本 DSH_WAYBILL_CLIENT 和本机端口 DSH_WAYBILL_PORT。不要发送队列路径、登录凭据或绑定码。")
          ),
          h("details", null,
            h("summary", null, "握手成功后，能申请绑定了吗？"),
            h("p", null, "握手只检查服务和协议。使用 Windows 分次调用时，可以先让外部智能体检查本机准备情况。身份或输入通道不明时，先核对再发码。"),
            h("textarea", { ref: 检查文本域引用, rows: 8, readOnly: true, "aria-label": "接入检查指令", value: 接入检查指令 }),
            h("button", { type: "button", onClick: function () { void 复制公开说明(true); } }, "复制接入检查指令"),
            h("small", { role: "status", "aria-live": "polite" }, 检查反馈)
          ),
          h("h3", null, 旧项目 ? "2　选择项目并核对权限" : "2　选择 DSH 对话并核对权限"),
          h("p", null, "点击「新增绑定」。首次使用请先阅读说明，再点「准备并继续」。Waybill 会保存本机管理数据并更新设置，不会授权任何对话。若提示待核实，请先重新检查，不要反复提交。"),
          h("p", null, "普通模式主要防误操作。只在信任本机其他程序时使用。同一系统账号下，能读取客户端凭据的程序也可能使用你的授权。"),
          旧项目 ? h(React.Fragment, null,
            h("p", null, "选择项目，核对目录、工作树和分支。已有范围直接沿用。默认仅查状态、1 小时，不能派单。需要执行任务时选择「派单和查状态」。读取交付还可能看到原有未提交改动。"),
            h("p", null, "确认项目范围后选择对话。同名时看目录或对话短号。选择不再有效时请重新读取项目。核对预览后生成一次性绑定码，只把绑定指令发给指定智能体。握手指令只用于测试接入，绑定指令用于申请授权。收到申请后核对客户端公开编号，再点「确认绑定」。绑定码过期、取消或重发后旧码不能再用。")
          ) : h(React.Fragment, null,
            h("p", null, "按对话标题或短号筛选。只显示已加载且未归档的对话。找不到时，先在 DSH 打开目标对话，再点「重新读取」。同一工作区可分别绑定多个对话，每个对话只能授权给一个客户端。"),
            h("p", null, "核对对话后生成绑定码，只把绑定指令发给指定智能体。绑定码最多有效 5 分钟，收到申请后最多再有 5 分钟确认。"),
            h("p", null, "单次任务默认不限时。可在绑定预览中选择「自定义」并填写分钟数，之后也能点开绑定修改。保存时限从下一单生效，不延长授权。等待到期可按原任务继续等，请勿重复派单。"),
            h("p", null, "对话授权从预览起最长 8 小时，客户端凭据从登记起最长 8 小时。以先到期的为准。重发、换绑都不会延长原预览期限。"),
            h("p", null, "授权允许" + 对话操作说明 + "。任务可以使用对话现有的工具和权限，重叠工作由双方自行协调。")
          ),
          可发码 && h("p", null, "点「生成绑定码」，再点「复制绑定指令」。原码只能在当前窗口查看。关闭或未收到结果时先刷新待绑定列表，点击对话标题，在收到申请前可取消或重新生成。"),
          可审批 && h("p", null, "收到申请后，点开待绑定行，把客户端公开编号与对方提供的编号逐字比对。核对对话、" +
            (旧项目 ? "工作树、分支、" : "") + "允许操作、动态提问限制、接入模式及确认和授权期限。点击「确认绑定」才会批准。关闭不会拒绝申请，拒绝后原绑定码不会恢复。"),
          动态 && h("p", null, "项目侧栏提醒：有效动态绑定对应的 DSH 对话行，会在时间后显示蓝色「已接入」图标；悬停在对话行时可看到「已接入外部智能体。该对话可能收到外部任务，请谨慎手动发送指令。」。未打开本设置页也会显示；授权撤销、到期或失权后移除。图标只表示当前有效授权，不代表任务正在执行，未显示标记不能证明没有外部任务。"),
          可换绑 && h("div", { className: "wb-plan" }, "换绑会立即撤销原授权。只有你批准新申请后，新客户端才能接入。"),
          h("h3", null, "3　回到外部智能体派单"),
          旧项目 ? h("p", null, "确认绑定并获得派单权限后，在外部智能体对话里说明任务目标和范围。首次可请它只读检查项目说明、总结结果，不改文件。需要看执行过程时直接打开原 DSH 对话。") :
            h("p", null, "例如请外部 AI 让 DSH 把三条会议记录整理成待办清单。程序等待结束，只返回任务号和状态。需要清单时再用 reply 读取本次答复。交付物已在本地时可以跳过读取，直接验收。"),
          派单技巧(),
          !旧项目 && h("p", null, "交付内容由双方约定。小任务可以直接回结果，涉及文件时可约定用已有工具审查。更多示例可让外部 AI 查看离线帮助 help tips。"),
          h("p", null, "「已绑定」只表示授权有效，不表示实时在线；调用次数统计本次绑定期间 DSH 实际领取的外部任务，握手、查询、续等、催促和手动消息不计入。"),
          h("p", null, "绑定期间始终禁止动态提问，无论你手动聊天还是外部智能体派单。AI 需要补充信息时，会在最终回复里列出「待确认事项」，你可以下一条消息再回答；正常的权限审批仍然保留。"),
          h("h3", null, 可换绑 ? "4　解绑和换绑" : 动态 ? "4　解绑和换绑（换绑暂不可用）" : "4　解绑和换绑（当前入口暂不可用）"),
          h("p", null, "解绑会撤销原智能体的授权，保留 DSH 对话和历史记录；已经投递的任务可能仍在执行，撤销授权不会自动终止它们。"),
          h("p", null, "换绑用于把同一个对话从 A 交给 B：先确认撤销 A 的权限，等原任务安全结束，再向 B 发送新的绑定指令并核对申请；B 的调用次数从零开始。即使 B 最终没有绑定成功，A 也不会自动恢复权限。换绑会保留原对话上下文。"),
          可换绑 && h("p", null, "点击已绑定行，在详情中选择「换绑」，核对历史和原客户端后确认。若提示旧任务仍需收尾，等对话恢复可选后再用「新增绑定」。不要重复撤销。已绑定的「解绑」也在详情中。"),
          h("h3", null, "5　已经使用旧版文件队列"),
          动态 && 总览.data.capabilities.legacyRemoval === true && h("p", null, "移除前先备份配置，停止旧派单并核实任务收尾。打开已停用条目的详情，点击「移除旧配置」进行检查。核对目标后再确认。若提示有文件或锁，请保留现场交由维护者核查。"),
          h("p", null, "旧版文件队列配置默认收在页面底部的折叠区，不计入全部、已绑定和待绑定数量；正常停用的配置显示为「已停用」，真实异常仍会提示需要处理。旧版队列能指定接收任务的对话，但无法验证具体由哪个外部智能体使用，不显示为已验证的外部授权，也不统计调用次数。看到「旧版队列」说明还需要单独迁移：先停用原派单入口，确认任务收尾和访问权限，再按迁移指引操作，不要让新旧入口同时向同一目标派单。"),
          h("div", { className: "wb-footer" }, h("span", { className: "wb-muted" }, "握手不会授予对话权限。"), h("button", { type: "button", onClick: 关说明 }, "返回列表"))
        );
      }

      var 列表区 = 渲染列表区域();

      var 说明弹窗 = 说明开 ? h("dialog", { className: "wb-dialog", ref: 说明引用, "aria-labelledby": "wb-guide-title", ...弹窗交互(关说明) }, 渲染说明内容()) : null;
      var 新增弹窗 = 准备页 && h("dialog", { className: "wb-dialog wb-project wb-setup", ref: 新增引用,
        "aria-labelledby": "wb-add-title", ...弹窗交互(关新增) },
        详情标题("wb-add-title", 需重置 ? "Waybill 0.8 重大更新" : "首次使用 Waybill", 关新增),
        准备页 === "确认" ? h(React.Fragment, null,
          需重置 ? h(React.Fragment, null,
            h("p", null, "旧版设置、客户端身份和绑定不再有效。请确认旧任务已结束，再重置并重新接入。"),
            h("p", null, "旧版数据将归档，不支持直接降级。DSH 对话、聊天记录和项目文件都会保留。")) :
            h("p", null, "将在本机保存绑定数据并更新 Waybill 设置。"),
          h("p", { className: "wb-note" }, "普通模式主要防误操作。同一系统账号下，能读取客户端凭据的程序也可能使用你的授权。请只在信任本机其他程序时继续。"),
          h("p", { className: "wb-hint" }, "本次准备不会授权对话。接入组件就绪后选择 DSH 对话，最后由你确认外部 AI 的申请。"),
          h("div", { className: "wb-footer" },
            h("button", { type: "button", onClick: 关新增 }, 需重置 ? "暂不使用" : "取消"),
            h("button", { type: "button", className: "wb-primary", onClick: 确认准备 }, 需重置 ? "确认重置并开始使用" : "准备并继续"))) :
          h("p", { role: "status" }, 准备页 === "检查" ? "正在检查本机设置…" :
            准备页 === "提交" ? "正在准备本机数据并更新设置…" : "正在重新连接并核实设置…"));
      var 旧版弹窗 = 旧版开 ? h("dialog", { className: "wb-dialog", ref: 旧版引用, "aria-labelledby": "wb-old-title", ...弹窗交互(关旧版) },
        详情标题("wb-old-title", "旧版文件队列", 关旧版),
        h("p", null, "文件队列仅指定目标对话，无法核实谁有写入权限，也不能验证外部智能体身份。切换前应停用原入口、确认在途任务结束并核实访问权限，不要让新旧入口同时向同一目标派单。"),
        h("p", { className: "wb-hint" }, 动态 ? "旧配置不会自动迁移。旧版队列不计入绑定列表。" : "动态绑定、调用次数统计、解绑与换绑将在后续版本提供；当前版本不会自动迁移旧配置。"),
        h("div", { className: "wb-footer" }, h("button", { type: "button", className: "wb-primary", onClick: 关旧版 }, "知道了"))
      ) : null;

      var 详情弹窗 = 详情 && !详情.已收起 ? h("dialog", { className: "wb-dialog wb-detail", ref: 详情对话框引用, "aria-labelledby": "wb-detail-title", ...弹窗交互(关详情) },
        详情标题("wb-detail-title", 详情.移除?.reviewId ? "确认移除旧配置？" : "绑定详情", 关详情),
        渲染详情内容()
      ) : null;

      var 复制弹窗 = 复制框 ? h("dialog", { className: "wb-dialog", ref: 复制对话框引用, "aria-labelledby": "wb-copy-title", ...弹窗交互(关复制弹窗) },
        详情标题("wb-copy-title", 复制框.title || "复制", 关复制弹窗),
        h("p", { className: "wb-hint" }, 复制框.kind === "access" ? "只包含绑定 ID、队列、工作树和分支；复制不会派单。" : "复制不会派单。请核对下面内容。"),
        h("textarea", { className: "wb-copy-text", ref: 复制文本域引用, readOnly: true, rows: 5, "aria-label": 复制框.title || "复制内容", value: 复制框.text }),
        h("p", { className: "wb-status", role: "status", "aria-live": "polite" }, 复制框.提示 || ""),
        h("div", { className: "wb-footer" },
          h("button", { type: "button", className: "wb-primary", onClick: function () { void 复制弹窗内复制(); } }, "复制")
        )
      ) : null;

      return h("section", { className: "wb-root", "aria-label": "Waybill 运单", "data-waybill-root": "1" },
        h("style", null, 样式),
        h("header", { className: "wb-header" },
          h("div", { className: "wb-titlebar" },
            h("h1", null, "对话绑定"),
            有数据 && h("span", { className: "wb-meta", role: "status", "aria-live": "polite",
              title: "插件版本 v" + 版本 + " · 最后刷新 " + 时间文本(总览.lastOkAt) }, 元信息),
          ),
          h("div", { className: "wb-actions" },
            h("button", { type: "button", ref: 刷新按钮, onClick: function () {
              if (!解绑控制.current) { 设结果提示(""); 设页内通知(null); void 拉总览(true, true); }
            } }, "刷新"),
            h("button", { type: "button", ref: 说明入口引用, onClick: function (ev) { 打开说明(ev.currentTarget); } }, "使用说明"),
            全部数 > 0 && 新增按钮()
          )
        ),
        通知节点,
        未配对 && !仅可取消码 && h("div", { className: "wb-note", role: "status" },
          "尚未配对 Codex。只需安装一次，绑定时再选择对话。 ",
          总览.data.installId && h("button", { type: "button", disabled: !数据可用 || 总览.refreshing || !!解绑控制.current, onClick: 安装接入 }, "安装 Codex 接入")),
        总览.data?.capabilities?.pendingCleanup && (直选 && !等待提交() && !总览.staleError && !总览.data.capabilities.coordinationConflict ?
          h(旧单核查, { 失权: 处理权限失效, 完成: 文本 => { 设结果提示(文本); void 拉总览(true); } }) :
          h("div", { className: "wb-cleanup" }, h("span", { role: "status" }, "仍有对话待核查，请保留插件及原占位库。"))),
        仅可取消码 && h("div", { className: "wb-note wb-warn-note", role: "status" }, 总览.data.capabilities.coordinationConflict ?
          "旧队列与普通模式的协调目录未核对通过。暂停发码、批准和换绑，仍可取消旧码或解绑。" :
          "客户端通道暂不可用。暂停发码和换绑，仍可取消旧码或解绑。"),
        等待提交() ? h("div", { className: "wb-note", role: "status" }, "正在核实上次操作，请稍候…") :
          结果提示 ? h("div", { className: "wb-note", role: "status" }, 结果提示) : null,
        列表区,
        有数据 && 旧版数 ? h("details", { className: "wb-box wb-legacy" },
          h("summary", null, "旧版文件队列配置（" + 旧版数 + "）"),
          h("div", { className: "wb-legacy-note" },
            h("span", null, "单独查看；不计入绑定统计，无法验证外部智能体身份。"),
            h("button", { type: "button", className: "wb-text", onClick: function (ev) { 打开旧版说明(ev.currentTarget); } }, "旧版说明")
          ),
          表格(静态行, 渲染行)
        ) : null,
        当前行 ? 动态弹窗(当前行) : null,
        目标选择.弹窗,
        审批.弹窗,
        绑定码.弹窗,
        说明弹窗, 新增弹窗, 旧版弹窗, 详情弹窗, 复制弹窗
      );
    }

    var inject = ["slots"];
    function apply(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== "function") {
        try { console.error("dsh-waybill: 客户端 slots 服务不可用，设置分区未注册。"); } catch (e) {}
        return;
      }
      function 读取工作区快照() {
        var 服务 = typeof ctx.get === "function" ? ctx.get("workspaces") : undefined;
        var 列表 = 服务 && 服务.list;
        return 列表 && typeof 列表.getSnapshot === "function" ? 列表.getSnapshot() : null;
      }
      function 面板组件() { return h(WaybillSection, { 读取工作区快照: 读取工作区快照 }); }
      ctx.slots.inject("settings.section", function () {
        return ctx.slots.register({
          name: "settings.section",
          id: "waybill",
          order: 35,
          label: function () { return "Waybill 运单"; },
        }, 面板组件);
      });
      var 摘要源 = 创建侧栏摘要源();
      function 通知函数(清空) { 摘要源.变更(清空 === true); }
      function 清除函数() { 摘要源.清除(); }
      function 入口已知函数(允许补查) { 摘要源.入口已知(允许补查 === true); }
      function 预期函数() { 摘要源.预期变更(); }
      侧栏摘要通知 = 通知函数;
      侧栏摘要清除 = 清除函数;
      侧栏摘要入口已知 = 入口已知函数;
      侧栏摘要预期变更 = 预期函数;
      function 清理摘要() {
        if (侧栏摘要通知 === 通知函数) 侧栏摘要通知 = null;
        if (侧栏摘要清除 === 清除函数) 侧栏摘要清除 = null;
        if (侧栏摘要入口已知 === 入口已知函数) 侧栏摘要入口已知 = null;
        if (侧栏摘要预期变更 === 预期函数) 侧栏摘要预期变更 = null;
        摘要源.销毁();
      }
      try {
        if (typeof ctx.effect === "function") ctx.effect(function () { return 清理摘要; }, "dsh-waybill: 侧栏摘要");
        if (typeof ctx.on === "function") ctx.on("connection/reset", function () { 摘要源.宿主重置(); });
      } catch (e) {}
      var 图标组件 = 创建侧栏图标组件(摘要源), 悬浮组件 = 创建侧栏悬浮组件(摘要源);
      var 提示组件 = 创建侧栏提示按钮组件(摘要源);
      try {
        ctx.slots.inject("sidebar.session.row.trailing", function () {
          return ctx.slots.register({
            name: "sidebar.session.row.trailing",
            id: "waybill.access-mark",
            order: 30,
            label: "已接入",
          }, 图标组件);
        });
      } catch (e) {}
      try {
        ctx.slots.inject("sidebar.session.row.hover", function () {
          return ctx.slots.register({
            name: "sidebar.session.row.hover",
            id: "waybill.access-hover",
            order: 30,
            label: "已接入提醒",
          }, 悬浮组件);
        });
      } catch (e) {}
      try {
        ctx.slots.inject("sidebar.workspaces.session.row.action", function () {
          return ctx.slots.register({
            name: "sidebar.workspaces.session.row.action",
            id: "waybill.access-hint",
            order: 300,
            label: "查看接入提示",
          }, 提示组件);
        });
      } catch (e) {}
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
