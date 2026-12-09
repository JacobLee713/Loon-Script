/**
 * 华住会自动签到 — Loon (iOS) 脚本
 * ------------------------------------------------------------
 * 移植自 https://github.com/Dimlitter/huazhu-auto-checkin 的 checkin.py
 * 原项目 Copyright (C) 2026 Dimlitter，采用 GNU GPL v3.0。
 *
 * 原理：GET https://appgw.huazhu.com/game/sign_in?date=<unix秒>
 *       Cookie: userToken=<你的 token>
 *       code 200=签到成功，5004=今日已签，9000/有 riskResult=风控，其它=失败。
 *
 * 用法：在 Loon 配置的 [Script] 里添加：
 *   cron "0 5 9 * *" script-path=<本脚本的URL或本地路径>,tag=华住会签到,timeout=300,argument="<你的userToken>",enable=true
 *
 * argument 支持三种写法：
 *   1) 纯 token：  "abc123..."
 *   2) 多账号：    "token1&token2"
 *   3) JSON 配置： {"token":"abc","randomDelay":60,"notifyOn":"all"}
 *   也可在 Loon 新版 [Argument] 里用对象参数（见随附的 .conf 文件）。
 *
 * 注意：脚本本身不含任何 token，token 只放在配置里，避免泄露。
 */

var API = "https://appgw.huazhu.com";
// 沿用原项目实测可用的 UA
var UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/114 Mobile Safari/537.36";
var REFERER = "https://cdn.huazhu.com/hzapp-signinfe/";
var RENEW_KEY = "huazhu_renew_map_v1";

var CFG = {
  tokens: [],
  randomDelay: 45,      // 触发后随机错峰秒数（脚本有 timeout，建议不超过 240）
  retryTimes: 2,        // 429/5xx/网络异常的额外重试次数
  retryDelay: 15,       // 重试基础间隔（秒），逐次线性递增，并遵守 Retry-After
  humanize: true,       // 签到前预热 3 个页面接口 + 随机停顿
  notifyOn: "all",      // all / success / fail
  pushplusToken: "",    // 可选：填了则额外走 PushPlus 微信推送
  pushplusTopic: "",
  node: "DIRECT",       // 用本机真实 IP 签到；改成策略组/节点名可走代理
  useRenewed: true,     // 使用服务器续发的新 token（滑动续期）
  debug: false
};

var finished = false;
var results = [];
var renewMap = {};

/* ---------------- 基础工具 ---------------- */

function log() {
  var parts = [];
  for (var i = 0; i < arguments.length; i++) {
    var v = arguments[i];
    parts.push(typeof v === "string" ? v : JSON.stringify(v));
  }
  console.log("[" + new Date().toLocaleString("zh-CN") + "] " + parts.join(" "));
}

function rand(min, max) {
  return min + Math.random() * (max - min);
}

function clampInt(v, min, max, def) {
  var n = parseInt(v, 10);
  if (isNaN(n)) return def;
  return Math.max(min, Math.min(max, n));
}

function toBool(v, def) {
  if (v === undefined || v === null) return def;
  if (typeof v === "boolean") return v;
  var s = String(v).toLowerCase();
  return s !== "0" && s !== "false" && s !== "no";
}

function splitTokens(s) {
  return String(s || "").split(/[&\n\r,]+/).map(function (x) { return x.trim(); }).filter(function (x) { return x.length > 0; });
}

/* ---------------- 参数解析 ---------------- */

function applyObject(o) {
  var raw = o.token || o.tokens || o.hz_token || o.HZ_TOKEN || "";
  if (Array.isArray(raw)) {
    CFG.tokens = raw.map(function (x) { return String(x).trim(); }).filter(function (x) { return x.length > 0; });
  } else {
    CFG.tokens = splitTokens(raw);
  }
  if (o.randomDelay !== undefined || o.hz_delay !== undefined) {
    CFG.randomDelay = clampInt(o.randomDelay !== undefined ? o.randomDelay : o.hz_delay, 0, 240, CFG.randomDelay);
  }
  if (o.retryTimes !== undefined) CFG.retryTimes = clampInt(o.retryTimes, 0, 5, CFG.retryTimes);
  if (o.retryDelay !== undefined) CFG.retryDelay = clampInt(o.retryDelay, 0, 120, CFG.retryDelay);
  if (o.humanize !== undefined) CFG.humanize = toBool(o.humanize, CFG.humanize);
  if (o.notifyOn !== undefined) CFG.notifyOn = String(o.notifyOn);
  if (o.pushplusToken !== undefined) CFG.pushplusToken = String(o.pushplusToken || "");
  if (o.pushplusTopic !== undefined) CFG.pushplusTopic = String(o.pushplusTopic || "");
  if (o.node !== undefined) CFG.node = String(o.node || "DIRECT");
  if (o.useRenewed !== undefined) CFG.useRenewed = toBool(o.useRenewed, CFG.useRenewed);
  if (o.debug !== undefined) CFG.debug = toBool(o.debug, CFG.debug);
}

function parseArgument() {
  var a = $argument;
  if (a === undefined || a === null) return;
  if (typeof a === "object") { applyObject(a); return; }
  var s = String(a).trim();
  if (!s) return;
  if (s.charAt(0) === "{") {
    try { applyObject(JSON.parse(s)); return; }
    catch (e) { log("argument JSON 解析失败，按纯 token 处理"); }
  }
  CFG.tokens = splitTokens(s);
}

/* ---------------- 持久化：滑动续期 ---------------- */

function loadRenewMap() {
  try {
    var raw = $persistentStore.read(RENEW_KEY);
    renewMap = raw ? JSON.parse(raw) || {} : {};
  } catch (e) { renewMap = {}; }
}

function effectiveToken(orig) {
  return (CFG.useRenewed && renewMap[orig]) ? renewMap[orig] : orig;
}

function saveRenewed(orig, fresh) {
  if (!CFG.useRenewed || !fresh || fresh === orig || renewMap[orig] === fresh) return;
  renewMap[orig] = fresh;
  try { $persistentStore.write(JSON.stringify(renewMap), RENEW_KEY); }
  catch (e) { log("保存续发 token 失败"); return; }
  log("检测到服务器续发新 token，已保存（滑动续期）");
}

function parseNewToken(headers, used) {
  if (!headers) return null;
  var sc = headers["set-cookie"] || headers["Set-Cookie"] || headers["Set-cookie"];
  if (!sc) return null;
  var arr = Array.isArray(sc) ? sc : [sc];
  for (var i = 0; i < arr.length; i++) {
    var m = /userToken=([^;,\s]+)/.exec(String(arr[i]));
    if (m && m[1] && m[1] !== used) return m[1];
  }
  return null;
}

/* ---------------- HTTP ---------------- */

function httpGet(path, token, attempt, cb) {
  var opts = {
    url: API + path,
    headers: {
      "Cookie": "userToken=" + token,
      "User-Agent": UA,
      "Referer": REFERER,
      "Origin": "https://cdn.huazhu.com",
      "Accept": "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9"
    },
    timeout: 20000,
    node: CFG.node,
    "auto-cookie": false,
    "auto-redirect": true
  };

  $httpClient.get(opts, function (error, resp, data) {
    var status = resp && resp.status ? resp.status : 0;
    var headers = resp && resp.headers ? resp.headers : {};
    if (!error && status === 200) { cb(null, status, headers, data); return; }

    var retryable = !!error || status === 429 || (status >= 500 && status < 600);
    if (retryable && attempt < CFG.retryTimes) {
      var wait = CFG.retryDelay * (attempt + 1);
      var ra = headers["retry-after"] || headers["Retry-After"];
      if (!error && status === 429 && ra && /^\d+$/.test(String(ra).trim())) {
        wait = parseInt(String(ra).trim(), 10);
      }
      log("请求 " + path + " 失败(status=" + status + ", err=" + (error || "-") + ")，" + wait + " 秒后重试 " + (attempt + 1) + "/" + CFG.retryTimes);
      setTimeout(function () { httpGet(path, token, attempt + 1, cb); }, wait * 1000);
      return;
    }
    cb(error || ("HTTP " + status), status, headers, data);
  });
}

function parseJSON(data) {
  try { return typeof data === "string" ? JSON.parse(data) : null; }
  catch (e) { return null; }
}

/* ---------------- 业务流程 ---------------- */

// 模拟真人打开签到页：先拉页面本就会加载的接口，忽略结果
function warmup(used, cb) {
  if (!CFG.humanize) { cb(); return; }
  var paths = ["/game/sign_header", "/task/api/getTaskBanner", "/game/game/info"];
  var i = 0;
  function next() {
    if (i >= paths.length) { cb(); return; }
    var p = paths[i++];
    httpGet(p, used, 0, function (err, st) {
      if (CFG.debug) log("预热 " + p + " => " + (err ? String(err) : st));
      setTimeout(next, Math.floor(rand(400, 1300)));
    });
  }
  next();
}

function getStatus(used, cb) {
  httpGet("/game/sign_header", used, 0, function (err, st, headers, data) {
    if (err || CFG.debug) log("状态查询 => " + (err ? String(err) : st));
    if (err) { cb(""); return; }
    var j = parseJSON(data);
    var c = j && j.content && typeof j.content === "object" ? j.content : {};
    cb("积分" + (c.memberPoint !== undefined ? c.memberPoint : "-") + " 今年累计签到" + (c.yearSignInCount !== undefined ? c.yearSignInCount : "-") + "天");
  });
}

function signOne(orig, idx, cb) {
  var used = effectiveToken(orig);
  var tag = "账号" + idx;

  warmup(used, function () {
    // 阅读页面的自然停顿
    setTimeout(function () {
      var path = "/game/sign_in?date=" + Math.floor(Date.now() / 1000);
      httpGet(path, used, 0, function (err, st, headers, data) {
        if (err) {
          var hint = st === 429 ? "（限流/服务器繁忙，通常次日恢复）"
            : (st === 401 || st === 403) ? "（鉴权失败，可能 token 已过期）" : "";
          cb(false, tag + " 请求失败 HTTP " + st + " " + hint);
          return;
        }

        var fresh = parseNewToken(headers, used);
        if (fresh) saveRenewed(orig, fresh);

        var j = parseJSON(data);
        if (!j) { cb(false, tag + " 返回内容解析失败"); return; }
        var code = Number(j.code);
        var msg = j.message || "";
        var content = j.content && typeof j.content === "object" ? j.content : {};
        var risk = content.riskResult;
        if (CFG.debug) log(tag + " code=" + code + " msg=" + msg + " risk=" + JSON.stringify(risk || ""));

        if (code === 200) {
          getStatus(fresh || used, function (s) { cb(true, tag + " 签到成功。" + s); });
          return;
        }
        if (code === 5004) {
          getStatus(fresh || used, function (s) { cb(true, tag + " 今日已签到。" + s); });
          return;
        }
        if (code === 9000 || risk) {
          var rc = risk && risk.resultCode ? risk.resultCode : "-";
          var rs = risk && risk.reasonCode ? risk.reasonCode : "-";
          cb(false, tag + " ⚠️触发风控需人机验证(" + rc + "/" + rs + ")：" + msg
            + "。建议停用脚本，用 App 手动签到养号 1~2 周，风控解除后再启用。");
          return;
        }
        cb(false, tag + " 签到失败(code=" + code + ")：" + (msg || "可能 token 已过期，请更新 userToken"));
      });
    }, CFG.humanize ? Math.floor(rand(2000, 6000)) : 0);
  });
}

function runAccount(i) {
  if (i >= CFG.tokens.length) { finish(); return; }
  signOne(CFG.tokens[i], i + 1, function (ok, summary) {
    results.push({ ok: ok, s: summary });
    log((ok ? "[OK] " : "[FAIL] ") + summary);
    if (i + 1 < CFG.tokens.length) {
      setTimeout(function () { runAccount(i + 1); }, 2000);
    } else {
      finish();
    }
  });
}

/* ---------------- 通知与收尾 ---------------- */

function finish() {
  if (finished) return;
  finished = true;

  var ok = true;
  for (var i = 0; i < results.length; i++) { if (!results[i].ok) ok = false; }
  var title = "华住会签到 " + (ok ? "成功" : "需关注");
  var subtitle = ok ? "全部账号已完成" : "部分账号未完成";
  var body = results.map(function (r) { return r.s; }).join("\n");
  var shouldNotify = CFG.notifyOn === "all" || (CFG.notifyOn === "success" && ok) || (CFG.notifyOn === "fail" && !ok);

  if (shouldNotify && typeof $notification !== "undefined" && $notification.post) {
    try { $notification.post(title, subtitle, body); } catch (e) { log("系统通知失败"); }
  }

  if (CFG.pushplusToken) {
    var payload = {
      token: CFG.pushplusToken,
      title: title,
      content: body.replace(/\n/g, "<br>"),
      template: "html"
    };
    if (CFG.pushplusTopic) payload.topic = CFG.pushplusTopic;
    try {
      $httpClient.post({
        url: "https://www.pushplus.plus/send",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        timeout: 15000,
        node: CFG.node
      }, function () { $done(); });
      return;
    } catch (e) { log("PushPlus 发送失败"); }
  }
  $done();
}

/* ---------------- 入口 ---------------- */

function main() {
  try { loadRenewMap(); } catch (e) { renewMap = {}; }
  try { parseArgument(); } catch (e) { log("参数解析异常: " + e); }

  if (!CFG.tokens.length) {
    results.push({ ok: false, s: "未配置 userToken：请在 [Script] 的 argument 中填写 token（多账号用 & 分隔）" });
    finish();
    return;
  }

  var delay = CFG.randomDelay > 0 ? Math.floor(Math.random() * (CFG.randomDelay + 1)) : 0;
  log("开始签到，账号数=" + CFG.tokens.length + "，错峰延迟=" + delay + " 秒，节点=" + CFG.node);
  setTimeout(function () { runAccount(0); }, delay * 1000);
}

main();
