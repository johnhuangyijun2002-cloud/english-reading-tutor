let authToken = localStorage.getItem("authToken") || "";
let currentUser = null; // {id, name, is_owner}

// iOS App 壳(Capacitor)里本地打包的静态资源和真实后端不同源，/api/xxx 请求需要
// 加上绝对地址前缀；网页版 native-config.js 里这个值是空字符串，行为不变。
const API_BASE = window.CONTEXTIA_API_BASE || "";

function isNativeApp() {
  return !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
}

// Google/Apple 登录跳转：网页版整页跳转到后端 OAuth 入口，跳回来的时候还是同一个
// 标签页(location.href)。原生壳里不能这么干——那样是把 App 自己的 WebView 导航去了
// 后端域名，会离开打包进 App 的本地页面；改成用系统浏览器(@capacitor/browser，iOS 上是
// ASWebAuthenticationSession/SFSafariViewController)打开登录页，成功后端会跳一个自定义
// URL scheme 回 App，由下面注册的 appUrlOpen 监听器接住，见 finishOAuthCallback。
function startOAuthFlow(loginPath) {
  const native = isNativeApp();
  const separator = loginPath.includes("?") ? "&" : "?";
  const url = API_BASE + loginPath + (native ? `${separator}platform=ios` : "");
  const browser = native && window.Capacitor.Plugins && window.Capacitor.Plugins.Browser;
  if (browser) {
    browser.open({ url });
  } else {
    location.href = url;
  }
}

// 登录页和订阅面板里的服务条款/隐私政策链接写的是站内相对路径(/terms.html)——网页版没问题，
// 原生壳里页面本身是打包进 App 的本地文件，相对路径解析出来是个 capacitor://localhost/... 这样
// 的本地地址，系统根本没有能处理这个 scheme 的方式，点了跟没点一样，没有任何反应。
// 原生壳里改写成指向真实生产域名的绝对地址。
function fixLegalLinksForNative() {
  if (!isNativeApp()) return;
  document.querySelectorAll('a[href="/terms.html"]').forEach((a) => (a.href = API_BASE + "/terms.html"));
  document.querySelectorAll('a[href="/privacy.html"]').forEach((a) => (a.href = API_BASE + "/privacy.html"));
}

// ---------- 离线缓存(原生壳专用) ----------
// 网页版本身就要联网才能打开，不需要这套；原生壳里网络断了也该能看已经存过的文章/生词/
// 句子笔记，所以每次读接口成功都顺手写一份到设备本地文件(@capacitor/filesystem)，
// 下次同样的读请求失败(网络断了、后端暂时挂了)时退回读这份本地缓存。
const OFFLINE_CACHE_DIR = "offline-cache";
const offlineBanner = document.getElementById("offlineBanner");

function setOfflineBanner(active) {
  if (offlineBanner) offlineBanner.classList.toggle("hidden", !active);
}

async function offlineCacheWrite(key, data) {
  if (!isNativeApp()) return;
  try {
    await window.Capacitor.Plugins.Filesystem.writeFile({
      path: `${OFFLINE_CACHE_DIR}/${key}.json`,
      data: JSON.stringify(data),
      directory: "DATA",
      encoding: "utf8",
      recursive: true,
    });
  } catch (err) {
    // 写缓存失败(比如设备存储满了)不影响正常使用，安静忽略
  }
}

// 网页版用 <a download> 下载；iOS 的 WKWebView 不支持这种下载(点了没反应)，原生壳里改成
// 写进 App 的 Documents 目录——Info.plist 开了 UIFileSharingEnabled，用户能在「文件」App 里找到。
// 返回 true 表示走的是原生保存，调用方据此提示文件保存在哪里。
async function saveTextFileForUser(filename, text, mime) {
  if (isNativeApp() && window.Capacitor.Plugins && window.Capacitor.Plugins.Filesystem) {
    await window.Capacitor.Plugins.Filesystem.writeFile({
      path: filename,
      data: text,
      directory: "DOCUMENTS",
      encoding: "utf8",
    });
    return true;
  }
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  return false;
}

function savedToFilesMessage(filename) {
  const isAndroid = window.Capacitor.getPlatform() === "android";
  return t(isAndroid ? "common.savedToFilesAndroid" : "common.savedToFiles", { name: filename });
}

async function offlineCacheRead(key) {
  if (!isNativeApp()) return null;
  try {
    const result = await window.Capacitor.Plugins.Filesystem.readFile({
      path: `${OFFLINE_CACHE_DIR}/${key}.json`,
      directory: "DATA",
      encoding: "utf8",
    });
    return JSON.parse(result.data);
  } catch (err) {
    return null; // 还没缓存过，或者缓存文件读不出来——当没有缓存处理
  }
}

// 统一的"读数据，拿不到就退回上次缓存"包装：网络请求失败、或者后端返回错误状态，
// 只要本地有上次成功缓存过的内容，都退回显示那份缓存(并标记离线横幅)，而不是直接报错。
async function fetchJsonWithOfflineCache(path, cacheKey) {
  try {
    const res = await apiFetch(path);
    if (!res.ok) throw new Error(await apiErrorText(res));
    const data = await res.json();
    offlineCacheWrite(cacheKey, data);
    setOfflineBanner(false);
    return data;
  } catch (err) {
    const cached = await offlineCacheRead(cacheKey);
    if (cached !== null) {
      setOfflineBanner(true);
      return cached;
    }
    throw err;
  }
}

async function getVocabAndNotes() {
  try {
    const [vocabRes, notesRes] = await Promise.all([apiFetch("/api/vocab"), apiFetch("/api/sentence_notes")]);
    if (!vocabRes.ok || !notesRes.ok) throw new Error("couldn't load vocab/sentence notes");
    const vocab = await vocabRes.json();
    const notes = await notesRes.json();
    offlineCacheWrite("vocab", vocab);
    offlineCacheWrite("sentence_notes", notes);
    setOfflineBanner(false);
    return { vocab, notes };
  } catch (err) {
    const [cachedVocab, cachedNotes] = await Promise.all([
      offlineCacheRead("vocab"),
      offlineCacheRead("sentence_notes"),
    ]);
    if (cachedVocab !== null && cachedNotes !== null) {
      setOfflineBanner(true);
      return { vocab: cachedVocab, notes: cachedNotes };
    }
    throw err;
  }
}

// ---------- 推送通知(本地通知，原生壳专用) ----------
// 用 @capacitor/local-notifications 在设备本地预约通知，提醒"有 N 个单词待复习"——
// 跟间隔重复复习功能直接挂钩，不需要 APNs 推送证书，也不需要后端另外搭一套推送队列。
// 每次 App 打开时，用当前的待复习总数重新预约未来几天每天一条提醒(先撤销旧的预约，
// 避免数字过期)。已知局限：这是"预约"出来的通知，不是服务端主动推送——如果用户连续
// 超过 REVIEW_REMINDER_DAYS 天不打开 App，预约会用完，得下次打开才重新续上；预约的
// 这几天里数字也是打开 App 那一刻的快照，中途复习掉一些也不会实时更新通知里的数字。
// 真正做到"无论多久不开都能收到实时提醒"需要服务端 APNs 推送，工作量大很多，等后面
// 有需要再做。
const REVIEW_REMINDER_DAYS = 7;
const REVIEW_REMINDER_HOUR = 10; // 每天提醒的本地时间(24 小时制)
const REVIEW_REMINDER_ID_BASE = 9000;

async function scheduleReviewReminders() {
  if (!isNativeApp()) return;
  const LocalNotifications = window.Capacitor.Plugins.LocalNotifications;
  if (!LocalNotifications) return;
  try {
    let perm = await LocalNotifications.checkPermissions();
    if (perm.display !== "granted") {
      perm = await LocalNotifications.requestPermissions();
    }
    if (perm.display !== "granted") return;

    await LocalNotifications.cancel({
      notifications: Array.from({ length: REVIEW_REMINDER_DAYS }, (_, i) => ({ id: REVIEW_REMINDER_ID_BASE + i })),
    });

    const res = await apiFetch("/api/review/due-counts");
    const counts = res.ok ? await res.json() : {};
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    if (total <= 0) return;

    const notifications = Array.from({ length: REVIEW_REMINDER_DAYS }, (_, i) => {
      const at = new Date();
      at.setDate(at.getDate() + i + 1);
      at.setHours(REVIEW_REMINDER_HOUR, 0, 0, 0);
      return {
        id: REVIEW_REMINDER_ID_BASE + i,
        title: "Contextia",
        body: t("notifications.reviewDue", { count: total }),
        schedule: { at },
      };
    });
    await LocalNotifications.schedule({ notifications });
  } catch (err) {
    // 通知预约失败(比如用户拒绝了权限)不影响正常使用，安静忽略
  }
}

// ---------- Apple 内购(StoreKit，原生壳专用) ----------
// 用 capacitor-plugin-cdv-purchase(StoreKit 2 封装)，不接第三方内购 SaaS——收据校验走
// 自己后端的 /api/iap/sync(见 backend/main.py 的 "Apple 内购" 一节)，不是这个插件自带的
// validator 机制。这个插件的 JS 运行时(store.js)不是通过 npm/构建工具引入的——项目本身
// 没有构建工具，是 mobile/scripts/build-www.mjs 在打包时把它从 node_modules 拷贝进
// www/vendor/cdv-purchase/，只有原生壳会用到，动态加载，网页版永远不会加载/请求这两个文件。
const IAP_PRODUCT_ID = "com.contextia.app.pro.monthly";
let iapStoreReady = false;
let iapInitError = null;
let currentEntitlement = null;

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`failed to load ${src}`));
    document.head.appendChild(script);
  });
}

async function initIAP() {
  if (!isNativeApp()) return;
  try {
    await loadScriptOnce("vendor/cdv-purchase/capacitor-plugin.js");
    // capacitor-plugin.js 只设置了一个标记(window.CdvPurchaseCapacitor)，真正把这个插件的
    // 原生方法注册进 Capacitor 桥(window.Capacitor.Plugins.PurchasePlugin)这一步，官方是靠
    // npm 包的 dist/index.js 里 `import { registerPlugin } from '@capacitor/core'` 做的——
    // 这个项目没有构建工具，走不了那条 import 路径，所以要用 Capacitor 运行时已经全局暴露的
    // 同一个函数(window.Capacitor.registerPlugin)手动补上这一步，不然原生桥永远连不上，
    // store.register() 会在拿到一个没初始化好的 store 单例上调用，直接报错。
    if (window.Capacitor && window.Capacitor.registerPlugin) {
      window.Capacitor.registerPlugin("PurchasePlugin");
    }
    await loadScriptOnce("vendor/cdv-purchase/store.js");
    // store.js 自己会在脚本顶层探测 window.cordova 存不存在——Capacitor 的原生桥接脚本
    // (native-bridge.js)一律会执行 `win.cordova = win.cordova || {}`，所以这个探测在
    // 原生壳里永远为真，store.js 因此会把自己的初始化(把 CdvPurchase.store 这个单例挂到
    // window 上)包在 setTimeout(fn, 0) 里推迟到下一个事件循环 tick 才做，而不是脚本一执行完
    // 就同步做好。我们这边 await loadScriptOnce() 一 resolve 就立刻同步去读 window.CdvPurchase
    // .store，正好抢在它初始化完成前，读到的是 undefined——用同样的"让出一个 tick"的办法排在
    // 它后面执行，等它先跑完。
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!window.CdvPurchase || !window.CdvPurchase.store) {
      throw new Error(
        `CdvPurchase not ready after init (CdvPurchase=${typeof window.CdvPurchase}, store=${
          window.CdvPurchase ? typeof window.CdvPurchase.store : "n/a"
        })`
      );
    }
    const { store, ProductType, Platform } = window.CdvPurchase;
    // Android 壳走 Google Play Billing，iOS 壳走 StoreKit——同一份 JS 靠
    // Capacitor.getPlatform() 分流，不用维护两份内购代码。后端 /api/iap/sync 两边都真正
    // 实现了收据校验(见 backend/main.py 的 _iap_sync_apple / _iap_sync_google_play)。
    const isAndroid = window.Capacitor.getPlatform() === "android";
    const storePlatform = isAndroid ? Platform.GOOGLE_PLAY : Platform.APPLE_APPSTORE;
    store.register([{ id: IAP_PRODUCT_ID, type: ProductType.PAID_SUBSCRIPTION, platform: storePlatform }]);
    store.when().approved(async (transaction) => {
      try {
        const res = await apiFetch("/api/iap/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            transaction_id: transaction.transactionId,
            // Google Play Developer API 校验要用的是 purchaseToken，不是 transactionId
            // (cdv-purchase 在没有 orderId 时会拿 purchaseToken 顶替 transactionId，两者
            // 可能相同，但后端明确按 purchaseToken 优先取用，见 IAPSyncRequest 的注释)。
            purchase_token: isAndroid ? transaction.purchaseToken || null : undefined,
            platform: isAndroid ? "google_play" : "apple_appstore",
          }),
        });
        if (res.ok) currentEntitlement = await res.json();
      } catch (err) {
        // 同步失败也要 finish()，不然商店会一直重复投递这笔交易；下次打开 App 走
        // loadEntitlement() 或者用户手动点"恢复购买"还能再同步一次
      } finally {
        await transaction.finish();
        updateIapPanel();
      }
    });
    await store.initialize([storePlatform]);
    iapStoreReady = true;
  } catch (err) {
    // StoreKit 初始化失败(比如插件没装好、模拟器不支持内购)不影响正常使用，安静忽略——
    // 但把错误记下来显示在订阅面板里，不然远程排查的时候完全看不到手机上到底报了什么错。
    iapInitError = err;
  }
  updateIapPanel();
}

async function loadEntitlement() {
  if (!isNativeApp()) return;
  try {
    const res = await apiFetch("/api/entitlement");
    if (res.ok) currentEntitlement = await res.json();
  } catch (err) {
    // 拿不到订阅状态就当没订阅处理，不阻塞正常使用
  }
}

function updateIapPanel() {
  if (!iapProStatus) return;
  if (currentEntitlement && currentEntitlement.is_pro) {
    iapProStatus.textContent = t("pro.iapActiveStatus");
    btnIapSubscribe.classList.add("hidden");
    if (iapProDisclosure) iapProDisclosure.textContent = "";
  } else {
    if (iapStoreReady) {
      iapProStatus.textContent = "";
    } else if (iapInitError) {
      iapProStatus.textContent = t("pro.iapInitFailed", { message: iapInitError.message || String(iapInitError) });
    } else {
      iapProStatus.textContent = t("pro.iapLoading");
    }
    btnIapSubscribe.classList.remove("hidden");
    btnIapSubscribe.disabled = !iapStoreReady;
    if (iapProDisclosure) {
      const price = iapStoreReady ? getIapPriceString() : null;
      iapProDisclosure.textContent = price ? t("pro.iapDisclosure", { price }) : t("pro.iapDisclosureNoPrice");
    }
  }
}

// Apple 3.1.2 要求订阅价格/周期/自动续费信息要在购买按钮旁边展示，不能只写在 ToS 页面里
function getIapPriceString() {
  try {
    const { store } = window.CdvPurchase;
    const product = store.get(IAP_PRODUCT_ID);
    return (product && product.pricing && product.pricing.price) || null;
  } catch (err) {
    return null;
  }
}

// ---------- 图标(全站禁用 emoji，统一用 lucide 线条图标) ----------
// 见 DESIGN_GUIDELINES.md：UI 里任何地方需要图标/图形提示，一律从这里取，不能直接写 emoji 字符。
const ICON_PATHS = {
  bookmark: '<path d="M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z" />',
  lightbulb: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5" /><path d="M9 18h6" /><path d="M10 22h4" />',
  "alert-triangle": '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" /><path d="M12 9v4" /><path d="M12 17h.01" />',
  "check-circle": '<circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" />',
  "refresh-cw": '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" /><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" /><path d="M8 16H3v5" />',
  "party-popper": '<path d="M5.8 11.3 2 22l10.7-3.79" /><path d="M4 3h.01" /><path d="M22 8h.01" /><path d="M15 2h.01" /><path d="M22 20h.01" /><path d="m22 2-2.24.75a2.9 2.9 0 0 0-1.96 3.12c.1.86-.57 1.63-1.45 1.63h-.38c-.86 0-1.6.6-1.76 1.44L14 10" /><path d="m22 13-.82-.33c-.86-.34-1.82.2-1.98 1.11c-.11.7-.72 1.22-1.43 1.22H17" /><path d="m11 2 .33.82c.34.86-.2 1.82-1.11 1.98C9.52 4.9 9 5.52 9 6.23V7" /><path d="M11 13c1.93 1.93 2.83 4.17 2 5-.83.83-3.07-.07-5-2-1.93-1.93-2.83-4.17-2-5 .83-.83 3.07.07 5 2Z" />',
  "file-text": '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" /><path d="M14 2v5a1 1 0 0 0 1 1h5" /><path d="M10 9H8" /><path d="M16 13H8" /><path d="M16 17H8" />',
  globe: '<circle cx="12" cy="12" r="10" /><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" /><path d="M2 12h20" />',
  "volume-2": '<path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z" /><path d="M16 9a5 5 0 0 1 0 6" /><path d="M19.364 18.364a9 9 0 0 0 0-12.728" />',
  printer: '<path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" /><path d="M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6" /><rect x="6" y="14" width="12" height="8" rx="1" />',
  highlighter: '<path d="m9 11-6 6v3h9l3-3" /><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4" />',
  play: '<polygon points="6 3 20 12 6 21 6 3" />',
  pause: '<rect x="14" y="4" width="4" height="16" rx="1" /><rect x="6" y="4" width="4" height="16" rx="1" />',
  square: '<rect x="3" y="3" width="18" height="18" rx="2" />',
  flame: '<path d="M12 3q1 4 4 6.5t3 5.5a1 1 0 0 1-14 0 5 5 0 0 1 1-3 1 1 0 0 0 5 0c0-2-1.5-3-1.5-5q0-2 2.5-4" />',
  pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" /><path d="m15 5 4 4" />',
  save: '<path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" /><path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" /><path d="M7 3v4a1 1 0 0 0 1 1h7" />',
  languages: '<path d="m5 8 6 6" /><path d="m4 14 6-6 2-3" /><path d="M2 5h12" /><path d="M7 2h1" /><path d="m22 22-5-10-5 10" /><path d="M14 18h6" />',
  bot: '<path d="M12 8V4H8" /><rect width="16" height="12" x="4" y="8" rx="2" /><path d="M2 14h2" /><path d="M20 14h2" /><path d="M15 13v2" /><path d="M9 13v2" />',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />',
  "user-round": '<circle cx="12" cy="8" r="5" /><path d="M20 21a8 8 0 0 0-16 0" />',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />',
  "panel-left": '<rect width="18" height="18" x="3" y="3" rx="2" /><path d="M9 3v18" />',
  minus: '<path d="M5 12h14" />',
  plus: '<path d="M5 12h14" /><path d="M12 5v14" />',
  "chevron-right": '<path d="m9 18 6-6-6-6" />',
  "chevron-left": '<path d="m15 18-6-6 6-6" />',
  "external-link": '<path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />',
  "book-open": '<path d="M12 7v14" /><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" />',
};

function iconHTML(name, extraClass) {
  const inner = ICON_PATHS[name];
  if (!inner) return "";
  const cls = "inline-icon" + (extraClass ? ` ${extraClass}` : "");
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}

// ---------- 界面语言(i18n) ----------
// ui_language 决定界面文案；真正生效的值以登录后账号里存的为准，这里的 localStorage
// 缓存只是给"页面刚加载、还没拿到账号信息"这段时间一个合理的默认显示语言用。
let currentUiLanguage = localStorage.getItem("uiLanguage") || "en";
let i18nStrings = {};

function t(key, vars) {
  const parts = key.split(".");
  let node = i18nStrings;
  for (const p of parts) {
    if (node && typeof node === "object" && p in node) node = node[p];
    else return key;
  }
  if (typeof node !== "string") return key;
  if (!vars) return node;
  return node.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : `{${k}}`));
}

function applyI18n() {
  document.documentElement.lang = currentUiLanguage;
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
  document.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.title = t(el.dataset.i18nTitle);
  });
  populateLearningLanguageOptions();
  populateLearningLanguageOptionsFor("settingsLearningLanguageSelect");
  populateRecommendLevelOptions();
  refreshPaperChrome(); // 页面标题也在这里面设
}

async function loadI18n(lang) {
  const res = await fetch(`/i18n/${lang}.json`, { cache: "no-store" });
  i18nStrings = await res.json();
  currentUiLanguage = lang;
  localStorage.setItem("uiLanguage", lang);
  applyI18n();
}

// 界面语言第一次被设成中文时，提示一下"设置"里有个中转站地址可以配置(只提示一次)。
const RELAY_HINT_SHOWN_KEY = "relayHintShown";

function maybeShowRelayHint(lang) {
  // 原生壳里中转站设置整块隐藏了(Apple 3.1.1)，提示了也找不到，而且等于在 iOS 上提"自己配 AI"
  if (isNativeApp() || lang !== "zh" || localStorage.getItem(RELAY_HINT_SHOWN_KEY)) return;
  localStorage.setItem(RELAY_HINT_SHOWN_KEY, "1");
  alert("提示：如果访问 AI 接口不稳定，可以在「设置」中填写「AI 中转站地址」以替代官方地址。");
}

// ---------- 首次打开弹出的语言选择弹窗 ----------

function showLanguagePicker(onDone) {
  let selectedInterfaceLang = "en";
  languagePickerOverlay.classList.remove("hidden");
  populateLearningLanguageOptionsFor("onboardingLearningLanguageSelect");

  const pillButtons = languagePickerOverlay.querySelectorAll(".langPickerOption");
  pillButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedInterfaceLang = btn.dataset.lang;
      pillButtons.forEach((b) => b.classList.toggle("is-selected", b === btn));
    });
  });

  document.getElementById("btnLanguagePickerConfirm").addEventListener(
    "click",
    async () => {
      const learningLang = document.getElementById("onboardingLearningLanguageSelect").value;
      localStorage.setItem(LAST_LEARNING_LANGUAGE_KEY, learningLang);
      localStorage.setItem(LANGUAGE_PICKED_KEY, "1");
      await loadI18n(selectedInterfaceLang);
      languagePickerOverlay.classList.add("hidden");
      maybeShowRelayHint(selectedInterfaceLang);
      onDone();
    },
    { once: true },
  );
}

// ---------- 学习语言(每篇文章一个值，跟界面语言是两回事) ----------

// 只保留 AI 推荐功能已经配好新闻源的语言，避免选到一个抓不到推荐文章的语言。
const LEARNING_LANGUAGE_CODES = ["en", "ja", "ko", "fr", "es", "de"];
const LAST_LEARNING_LANGUAGE_KEY = "lastLearningLanguage";

function getLastLearningLanguage() {
  const stored = localStorage.getItem(LAST_LEARNING_LANGUAGE_KEY);
  // 之前的版本允许选到现在已经去掉的语言(比如中文)，这里做兜底，
  // 避免读到一个 AI 推荐功能已经不支持的旧值。
  return LEARNING_LANGUAGE_CODES.includes(stored) ? stored : "en";
}

function populateLearningLanguageOptionsFor(selectId) {
  const select = document.getElementById(selectId);
  if (!select) return;
  const prevValue = select.value || getLastLearningLanguage();
  select.innerHTML = "";
  LEARNING_LANGUAGE_CODES.forEach((code) => {
    const opt = document.createElement("option");
    opt.value = code;
    opt.textContent = t(`languages.${code}`);
    select.appendChild(opt);
  });
  select.value = LEARNING_LANGUAGE_CODES.includes(prevValue) ? prevValue : "en";
}

function populateImmersionTargetLanguageOptions() {
  const select = document.getElementById("immersionTargetLanguageSelect");
  if (!select) return;
  const prevValue = select.value || "follow";
  select.innerHTML = "";
  const followOpt = document.createElement("option");
  followOpt.value = "follow";
  followOpt.textContent = t("settings.immersionFollowLearning");
  select.appendChild(followOpt);
  LEARNING_LANGUAGE_CODES.forEach((code) => {
    const opt = document.createElement("option");
    opt.value = code;
    opt.textContent = t(`languages.${code}`);
    select.appendChild(opt);
  });
  select.value = ["follow", ...LEARNING_LANGUAGE_CODES].includes(prevValue) ? prevValue : "follow";
}

function populateLearningLanguageOptions() {
  populateLearningLanguageOptionsFor("learningLanguageSelect");
}

// ---------- 第三方 AI 数据共享同意(App Review 5.1.2(i)) ----------
// 2025-11 起苹果要求：把用户数据发给第三方 AI 之前，必须写明发给谁、发什么，并取得明确同意。
// 所以原生壳里第一次调用会把内容发给 AI 的接口之前，先弹同意框；同意记在本地，拒绝不记
// (下次用 AI 功能时再问)。拒绝时直接在前端伪造一个 403 响应，复用各调用处现成的报错展示，
// 不影响 App 其他功能。网页版不受 App Review 约束，行为不变。
const AI_CONSENT_KEY = "aiConsent.v1";
const AI_CONSENT_PATHS = ["/api/analyze", "/api/immersion/plan", "/api/recommendations", "/api/comprehension/quiz"];
const aiConsentOverlay = document.getElementById("aiConsentOverlay");
let aiConsentPending = null;

function hasAiConsent() {
  try {
    return localStorage.getItem(AI_CONSENT_KEY) === "granted";
  } catch (err) {
    return false;
  }
}

function ensureAiConsent() {
  if (!isNativeApp() || hasAiConsent()) return Promise.resolve(true);
  // 同时触发的多个 AI 请求共用同一个弹窗
  if (aiConsentPending) return aiConsentPending;
  aiConsentPending = new Promise((resolve) => {
    const allowBtn = document.getElementById("btnAiConsentAllow");
    const declineBtn = document.getElementById("btnAiConsentDecline");
    const finish = (granted) => {
      allowBtn.removeEventListener("click", onAllow);
      declineBtn.removeEventListener("click", onDecline);
      aiConsentOverlay.classList.add("hidden");
      aiConsentPending = null;
      resolve(granted);
    };
    const onAllow = () => {
      try {
        localStorage.setItem(AI_CONSENT_KEY, "granted");
      } catch (err) {
        // 存不下就只对这次生效
      }
      finish(true);
    };
    const onDecline = () => finish(false);
    allowBtn.addEventListener("click", onAllow);
    declineBtn.addEventListener("click", onDecline);
    aiConsentOverlay.classList.remove("hidden");
  });
  return aiConsentPending;
}

async function apiFetch(url, opts = {}) {
  if (AI_CONSENT_PATHS.some((p) => url.startsWith(p)) && !(await ensureAiConsent())) {
    return new Response(JSON.stringify({ detail: t("aiConsent.declined") }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }
  const headers = { ...(opts.headers || {}), Authorization: `Bearer ${authToken}` };
  // 原生壳打上这个标记，后端免费额度用完时才知道要不要提"去填自己的 AI key"——iOS 上
  // 这么提会被苹果判定成"引导用户绕开 IAP 付费"(Apple 审核实测踩过)，网页版不受这条
  // 审核规则约束，继续可以提。
  if (isNativeApp()) headers["X-Platform"] = "ios";
  // GET 请求默认可能被浏览器按 URL 缓存，Authorization header 不同也可能命中旧缓存，
  // 导致登出/换账号后读到别人或者已登出状态下的数据 —— 强制不缓存。
  return fetch(API_BASE + url, { ...opts, headers, cache: "no-store" }).then((res) => {
    // session token 现在有过期时间了(30天)，正常使用中途过期的话，服务端会返回 401，
    // 这里统一兜底：清掉本地 token 并刷新页面，回到登录页重新登录，而不是让后续操作
    // 一直报奇怪的错。
    if (res.status === 401 && authToken) {
      localStorage.removeItem("authToken");
      location.reload();
    }
    // 任何一次 AI 调用之后都刷新顶栏的剩余次数(划词、测验、沉浸、推荐、摘要都会扣额度)
    if (res.ok && AI_CONSENT_PATHS.some((p) => url.startsWith(p))) setTimeout(loadUsage, 0);
    return res;
  });
}

// 后端报错是 FastAPI 的 HTTPException，响应体是 {"detail": "..."} 这样的 JSON——
// 不能直接把 res.text() 整段塞给用户看，那样弹窗里会出现原始的 {"detail":...} 文本。
// 这里统一解析出 detail 字段；不是 JSON（比如网关层的纯文本报错）就原样返回。
async function apiErrorText(res) {
  // Response 的 body 只能读一次——先统一读成文本，再尝试当 JSON 解析，不能先调
  // res.json() 失败了再调 res.text()，那样第二次读的时候流已经被消费过，会直接
  // 报"body stream already read"，把真正的错误信息完全盖住。
  const text = await res.text();
  try {
    const data = JSON.parse(text);
    if (data && typeof data.detail === "string") return data.detail;
    return JSON.stringify(data);
  } catch (err) {
    return text;
  }
}

let allDocs = [];
let currentDocId = null;
let currentDocName = "";
let currentDocContent = "";
let currentDocSourceUrl = "";
let currentDocUploadedAt = "";
let currentDocLearningLanguage = "en";
let knownWords = new Set();
let knownWordsMap = new Map(); // 小写单词 -> 生词记录（用于点击高亮词弹出释义）
let pendingSelectionText = "";
let pendingSelectionMode = "word"; // "word" | "passage"
let pendingSelectionContext = "";

// ---------- 渐进沉浸阅读模式：会话级状态，每次 loadDocument() 都会重置 ----------
let immersionEnabled = false;
let immersionRatio = 20;
let immersionPlan = null; // 后端 /api/immersion/plan 的返回值，缓存到切换文章为止
let immersionResolvedLanguage = "en"; // 沉浸模式实际用的目标语言（可能是全局覆盖值，不一定等于 currentDocLearningLanguage）
let immersionWordsMap = new Map(); // 小写目标词 -> {word, chinese_meaning, ipa, pos, sentence, ...}，形状故意跟 knownWordsMap 一致
let immersionClickedWords = new Set(); // 本次阅读点开看过的沉浸替换词，结束时弹窗默认勾选这些

const fileInput = document.getElementById("fileInput");
const docSelect = document.getElementById("docSelect");
const docSelectOpen = document.getElementById("docSelectOpen");
const viewer = document.getElementById("viewer");
const viewerContent = document.getElementById("viewerContent");
const readingProgressFill = document.getElementById("readingProgressFill");
const quickReadSourceBanner = document.getElementById("quickReadSourceBanner");
const annotationList = document.getElementById("annotationList");
const sidebar = document.getElementById("sidebar");
const btnToggleSidebar = document.getElementById("btnToggleSidebar");
const btnCloseSidebar = document.getElementById("btnCloseSidebar");
const selectionToolbar = document.getElementById("selectionToolbar");
const btnAnalyze = document.getElementById("btnAnalyze");
const btnPronounce = document.getElementById("btnPronounce");
const btnSaveAll = document.getElementById("btnSaveAll");
const btnPrint = document.getElementById("btnPrint");
const printArea = document.getElementById("printArea");

const btnReaderSettings = document.getElementById("btnReaderSettings");
const readerSettingsPanel = document.getElementById("readerSettingsPanel");

const immersionRatioRow1 = document.getElementById("immersionRatioRow1");
const immersionRatioSlider = document.getElementById("immersionRatioSlider");
const immersionRatioValue = document.getElementById("immersionRatioValue");
const immersionLoadingBar = document.getElementById("immersionLoadingBar");
const immersionSaveOverlay = document.getElementById("immersionSaveOverlay");
const immersionSaveList = document.getElementById("immersionSaveList");
const btnImmersionSaveSkip = document.getElementById("btnImmersionSaveSkip");
const btnImmersionSaveConfirm = document.getElementById("btnImmersionSaveConfirm");

const btnAddArticle = document.getElementById("btnAddArticle");
const pastePanelOverlay = document.getElementById("pastePanelOverlay");
const pasteTitle = document.getElementById("pasteTitle");
const pasteContent = document.getElementById("pasteContent");
const pasteFromRecommendHint = document.getElementById("pasteFromRecommendHint");
const urlInput = document.getElementById("urlInput");
const btnPasteSubmit = document.getElementById("btnPasteSubmit");
const btnPasteCancel = document.getElementById("btnPasteCancel");
const pasteTabs = document.querySelectorAll(".pasteTab");
let activePasteTab = "paste";
const learningLanguageSelect = document.getElementById("learningLanguageSelect");

const btnRecommend = document.getElementById("btnRecommend");
const recommendPanelOverlay = document.getElementById("recommendPanelOverlay");
const recommendList = document.getElementById("recommendList");
const btnRecommendRefresh = document.getElementById("btnRecommendRefresh");
const btnRecommendClose = document.getElementById("btnRecommendClose");
const recommendLevelSelect = document.getElementById("recommendLevelSelect");
const CEFR_LEVELS = ["A1", "A2", "B1", "B2", "C1", "C2"];
const DEFAULT_LEVEL = "B1";

const btnNativeNews = document.getElementById("btnNativeNews");
const nativeNewsPanelOverlay = document.getElementById("nativeNewsPanelOverlay");
const nativeNewsList = document.getElementById("nativeNewsList");
const btnNativeNewsRefresh = document.getElementById("btnNativeNewsRefresh");
const btnNativeNewsClose = document.getElementById("btnNativeNewsClose");

const usageBadge = document.getElementById("usageBadge");
const streakBadge = document.getElementById("streakBadge");

const btnStats = document.getElementById("btnStats");
const statsPanelOverlay = document.getElementById("statsPanelOverlay");
const statsStreakNumber = document.getElementById("statsStreakNumber");
const statsWeekStrip = document.getElementById("statsWeekStrip");
const statsVocabCount = document.getElementById("statsVocabCount");
const statsDocCount = document.getElementById("statsDocCount");
const statsAccuracyChart = document.getElementById("statsAccuracyChart");
const btnStatsClose = document.getElementById("btnStatsClose");
let latestStats = null;

const quizPanelOverlay = document.getElementById("quizPanelOverlay");
const quizBody = document.getElementById("quizBody");
const quizStyleTabs = document.getElementById("quizStyleTabs");
const btnQuizClose = document.getElementById("btnQuizClose");
const btnQuizRegenerate = document.getElementById("btnQuizRegenerate");
let quizDocId = null;
let quizData = null; // 当前面板正在展示的题目({questions: [...]})，交卷时用来对答案

const btnAdminStats = document.getElementById("btnAdminStats");
const adminStatsPanelOverlay = document.getElementById("adminStatsPanelOverlay");
const adminStatsTotalUsers = document.getElementById("adminStatsTotalUsers");
const adminStatsTotalDocuments = document.getElementById("adminStatsTotalDocuments");
const adminStatsTotalVocab = document.getElementById("adminStatsTotalVocab");
const adminStatsTotalWaitlist = document.getElementById("adminStatsTotalWaitlist");
const adminStatsSignupsChart = document.getElementById("adminStatsSignupsChart");
const adminStatsActiveChart = document.getElementById("adminStatsActiveChart");
const btnAdminStatsClose = document.getElementById("btnAdminStatsClose");

const btnUpgradePro = document.getElementById("btnUpgradePro");
const proPanelOverlay = document.getElementById("proPanelOverlay");
const proEmailInput = document.getElementById("proEmailInput");
const btnProJoinWaitlist = document.getElementById("btnProJoinWaitlist");
const proWaitlistStatus = document.getElementById("proWaitlistStatus");
const proWaitlistBlock = document.getElementById("proWaitlistBlock");
const proSupportBlock = document.getElementById("proSupportBlock");
const btnProSupport = document.getElementById("btnProSupport");
const iapProBlock = document.getElementById("iapProBlock");
const iapProStatus = document.getElementById("iapProStatus");
const iapProDisclosure = document.getElementById("iapProDisclosure");
const btnIapSubscribe = document.getElementById("btnIapSubscribe");
const btnIapRestore = document.getElementById("btnIapRestore");
const btnProClose = document.getElementById("btnProClose");

btnIapSubscribe.addEventListener("click", async () => {
  if (!iapStoreReady) return;
  const { store } = window.CdvPurchase;
  const product = store.get(IAP_PRODUCT_ID);
  const offer = product && product.getOffer ? product.getOffer() : null;
  if (!offer) {
    iapProStatus.textContent = t("pro.iapProductUnavailable");
    return;
  }
  btnIapSubscribe.disabled = true;
  try {
    const err = await store.order(offer);
    if (err) iapProStatus.textContent = t("pro.iapPurchaseFailed", { message: err.message || String(err) });
  } finally {
    btnIapSubscribe.disabled = !iapStoreReady;
  }
});

btnIapRestore.addEventListener("click", async () => {
  if (!iapStoreReady) return;
  btnIapRestore.disabled = true;
  iapProStatus.textContent = t("pro.iapRestoring");
  try {
    await window.CdvPurchase.store.restorePurchases();
    await loadEntitlement();
  } finally {
    btnIapRestore.disabled = false;
    updateIapPanel();
  }
});

const btnSearchHistory = document.getElementById("btnSearchHistory");
const searchPanelOverlay = document.getElementById("searchPanelOverlay");
const searchInput = document.getElementById("searchInput");
const searchResults = document.getElementById("searchResults");
const btnSearchClose = document.getElementById("btnSearchClose");
const btnSearchExport = document.getElementById("btnSearchExport");
const btnSearchSelectToggle = document.getElementById("btnSearchSelectToggle");
const searchBulkBar = document.getElementById("searchBulkBar");
const btnSearchSelectAll = document.getElementById("btnSearchSelectAll");
const searchSelectedCount = document.getElementById("searchSelectedCount");
const btnSearchDeleteSelected = document.getElementById("btnSearchDeleteSelected");
let searchDataCache = null;
let currentSearchMatches = [];
let selectModeActive = false;
let selectedSearchIds = new Set();

const btnDocManager = document.getElementById("btnDocManager");
const docManagerPanelOverlay = document.getElementById("docManagerPanelOverlay");
const docManagerList = document.getElementById("docManagerList");
const btnDocManagerClose = document.getElementById("btnDocManagerClose");

const navReview = document.getElementById("navReview");
const reviewPanelOverlay = document.getElementById("reviewPanelOverlay");
const reviewLanguageSelect = document.getElementById("reviewLanguageSelect");
const reviewDueCount = document.getElementById("reviewDueCount");
const btnReviewClose = document.getElementById("btnReviewClose");
const btnStartReview = document.getElementById("btnStartReview");
const reviewSessionOverlay = document.getElementById("reviewSessionOverlay");
const reviewProgress = document.getElementById("reviewProgress");
const reviewCardWord = document.querySelector("#reviewCard .reviewCard-word");
const btnReviewPronounce = document.getElementById("btnReviewPronounce");
const reviewCardBack = document.querySelector("#reviewCard .reviewCard-back");
const reviewCardMeta = document.querySelector("#reviewCard .reviewCard-meta");
const reviewCardMeaning = document.querySelector("#reviewCard .reviewCard-meaning");
const reviewCardSentence = document.querySelector("#reviewCard .reviewCard-sentence");
const reviewCardForms = document.querySelector("#reviewCard .reviewCard-forms");
const btnReviewExit = document.getElementById("btnReviewExit");
const btnReviewReveal = document.getElementById("btnReviewReveal");
const btnReviewDontKnow = document.getElementById("btnReviewDontKnow");
const btnReviewKnow = document.getElementById("btnReviewKnow");
let reviewDueCounts = {};
let reviewQueue = [];
let reviewIndex = 0;

const btnAccountSettings = document.getElementById("btnAccountSettings");
const accountSettingsPanelOverlay = document.getElementById("accountSettingsPanelOverlay");
const settingsUserLine = document.getElementById("settingsUserLine");
const uiLanguageSelect = document.getElementById("uiLanguageSelect");
const settingsLearningLanguageSelect = document.getElementById("settingsLearningLanguageSelect");
const immersionTargetLanguageSelect = document.getElementById("immersionTargetLanguageSelect");
const immersionExcludeProperNounsToggle = document.getElementById("immersionExcludeProperNounsToggle");
const explainLanguageSelect = document.getElementById("explainLanguageSelect");
const aiProviderSelect = document.getElementById("aiProviderSelect");
const aiApiKeyInput = document.getElementById("aiApiKeyInput");
const aiKeyHint = document.getElementById("aiKeyHint");
const houseTrialHint = document.getElementById("houseTrialHint");
const aiRelayBlock = document.getElementById("aiRelayBlock");
const aiRelayUrlInput = document.getElementById("aiRelayUrlInput");
const aiRelayModelInput = document.getElementById("aiRelayModelInput");
const sheetsSyncBlock = document.getElementById("sheetsSyncBlock");
const sheetsSyncToggle = document.getElementById("sheetsSyncToggle");
const notionSyncStatus = document.getElementById("notionSyncStatus");
const notionTargetRow = document.getElementById("notionTargetRow");
const notionTargetSelect = document.getElementById("notionTargetSelect");
const btnNotionConnect = document.getElementById("btnNotionConnect");
const btnNotionDisconnect = document.getElementById("btnNotionDisconnect");
const settingsHome = document.getElementById("settingsHome");
const btnAccountSettingsClose = document.getElementById("btnAccountSettingsClose");
const btnLogout = document.getElementById("btnLogout");

const newUsernameInput = document.getElementById("newUsernameInput");
const btnChangeUsername = document.getElementById("btnChangeUsername");
const changeUsernameStatus = document.getElementById("changeUsernameStatus");
const newEmailInput = document.getElementById("newEmailInput");
const btnChangeEmail = document.getElementById("btnChangeEmail");
const changeEmailStatus = document.getElementById("changeEmailStatus");

const changePasswordLabel = document.getElementById("changePasswordLabel");
const newPasswordInput = document.getElementById("newPasswordInput");
const btnChangePassword = document.getElementById("btnChangePassword");
const changePasswordStatus = document.getElementById("changePasswordStatus");

const googleLinkStatus = document.getElementById("googleLinkStatus");
const btnLinkGoogle = document.getElementById("btnLinkGoogle");
const appleLinkStatus = document.getElementById("appleLinkStatus");
const btnLinkApple = document.getElementById("btnLinkApple");

const btnExportData = document.getElementById("btnExportData");
const btnDeleteAccount = document.getElementById("btnDeleteAccount");
const accountDataStatus = document.getElementById("accountDataStatus");

const loginOverlay = document.getElementById("loginOverlay");
const loginUsernameInput = document.getElementById("loginUsernameInput");
const loginPasswordInput = document.getElementById("loginPasswordInput");
const regEmailInput = document.getElementById("regEmailInput");
const loginError = document.getElementById("loginError");
const btnLoginSubmit = document.getElementById("btnLoginSubmit");
const btnRegisterSubmit = document.getElementById("btnRegisterSubmit");
const btnGoogleLogin = document.getElementById("btnGoogleLogin");
const appleSigninButton = document.getElementById("appleid-signin");

const loginFormView = document.getElementById("loginFormView");
const forgotPasswordView = document.getElementById("forgotPasswordView");
const resetPasswordView = document.getElementById("resetPasswordView");
const btnForgotPasswordLink = document.getElementById("btnForgotPasswordLink");
const forgotPasswordEmailInput = document.getElementById("forgotPasswordEmailInput");
const forgotPasswordStatus = document.getElementById("forgotPasswordStatus");
const btnForgotPasswordBack = document.getElementById("btnForgotPasswordBack");
const btnForgotPasswordSubmit = document.getElementById("btnForgotPasswordSubmit");
const resetPasswordInput = document.getElementById("resetPasswordInput");
const resetPasswordStatus = document.getElementById("resetPasswordStatus");
const btnResetPasswordSubmit = document.getElementById("btnResetPasswordSubmit");
let pendingResetToken = "";

function showLoginView(view) {
  loginFormView.classList.toggle("hidden", view !== "form");
  forgotPasswordView.classList.toggle("hidden", view !== "forgot");
  resetPasswordView.classList.toggle("hidden", view !== "reset");
}

btnForgotPasswordLink.addEventListener("click", () => {
  forgotPasswordEmailInput.value = "";
  forgotPasswordStatus.textContent = "";
  showLoginView("forgot");
  forgotPasswordEmailInput.focus();
});

btnForgotPasswordBack.addEventListener("click", () => showLoginView("form"));

btnForgotPasswordSubmit.addEventListener("click", async () => {
  const email = forgotPasswordEmailInput.value.trim();
  if (!email) return;
  btnForgotPasswordSubmit.disabled = true;
  forgotPasswordStatus.textContent = t("common.saving");
  try {
    const res = await fetch(API_BASE + "/api/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    forgotPasswordStatus.textContent = t("login.forgotPasswordSent");
  } catch (err) {
    forgotPasswordStatus.textContent = t("common.saveFailed", { message: err.message });
  } finally {
    btnForgotPasswordSubmit.disabled = false;
  }
});

btnResetPasswordSubmit.addEventListener("click", async () => {
  const newPassword = resetPasswordInput.value;
  if (!newPassword) return;
  btnResetPasswordSubmit.disabled = true;
  resetPasswordStatus.textContent = t("common.saving");
  try {
    const res = await fetch(API_BASE + "/api/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: pendingResetToken, new_password: newPassword }),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    resetPasswordInput.value = "";
    resetPasswordStatus.textContent = t("login.resetPasswordDone");
    setTimeout(() => showLoginView("form"), 1500);
  } catch (err) {
    resetPasswordStatus.textContent = t("common.saveFailed", { message: err.message });
  } finally {
    btnResetPasswordSubmit.disabled = false;
  }
});

const welcomeModalOverlay = document.getElementById("welcomeModalOverlay");
const welcomeBody = document.getElementById("welcomeBody");
const welcomeHouseTrialLine = document.getElementById("welcomeHouseTrialLine");
const btnWelcomeClose = document.getElementById("btnWelcomeClose");

const languagePickerOverlay = document.getElementById("languagePickerOverlay");
const LANGUAGE_PICKED_KEY = "uiLanguagePicked";

let turnstileWidgetId = null;
let turnstileToken = "";

function initTurnstile(retries = 25) {
  if (window.turnstile) {
    fetch(API_BASE + "/api/config", { cache: "no-store" })
      .then((r) => r.json())
      .then((cfg) => {
        if (!cfg.turnstile_site_key || turnstileWidgetId !== null) return;
        turnstileWidgetId = window.turnstile.render("#turnstileWidget", {
          sitekey: cfg.turnstile_site_key,
          callback: (token) => { turnstileToken = token; },
          "expired-callback": () => { turnstileToken = ""; },
        });
      })
      .catch(() => {});
  } else if (retries > 0) {
    setTimeout(() => initTurnstile(retries - 1), 200);
  }
}

// ---------- 官方 Sign in with Apple 按钮(视觉用苹果自己的 JS 渲染，点击行为还是走我们原来
// 这套——系统浏览器打开 /api/auth/apple/login，原生壳/网页版都不用改) ----------
// 苹果审核(Guideline 4)要求这个按钮必须是从"Apple Design Resources"下载的官方样式，不能
// 自己画一个长得像的——用 Sign in with Apple JS 让苹果自己的脚本去画这个按钮，就不存在
// "素材来源不对"的问题；但它渲染出来是一段内嵌 SVG/点击事件，不是真的 <a> 链接，点击后
// 会自己拿 init() 时填的 clientId/redirectURI 直接跳转苹果的登录页——这跟原生壳需要先打开
// 系统浏览器(而不是直接导航App自己的WebView)的现有逻辑冲突，所以提前在"捕获阶段"把点击
// 拦下来(写在苹果脚本加载/init 之前，确保我们的监听器比它自己挂的监听器先触发)，改成调用
// 我们自己原来那套 startOAuthFlow，苹果的脚本就只负责画出这个官方样式的按钮本身。
let appleSigninListenerAttached = false;
let appleSigninInitTried = false;

function setupAppleSignInButton(retries = 25) {
  if (!appleSigninButton) return;

  // 点击劫持监听器只挂一次就够了，不用等苹果脚本加载完——挂上之后不管脚本什么时候
  // init()，我们的监听器(捕获阶段)永远比它自己挂的监听器先触发。
  if (!appleSigninListenerAttached) {
    appleSigninListenerAttached = true;
    appleSigninButton.addEventListener(
      "click",
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        startOAuthFlow("/api/auth/apple/login");
      },
      { capture: true },
    );
  }

  if (appleSigninInitTried) return;

  ensureAppleScript();
  if (!window.AppleID) {
    if (retries > 0) setTimeout(() => setupAppleSignInButton(retries - 1), 200);
    return;
  }
  appleSigninInitTried = true;

  fetch(API_BASE + "/api/config", { cache: "no-store" })
    .then((r) => r.json())
    .then((cfg) => {
      if (!cfg.apple_client_id) return; // 这套部署没配置 Apple 登录，保留纯文字按钮兜底
      appleClientId = cfg.apple_client_id;
      renderAppleButton();
      appleSigninButton.classList.remove("hidden");
      btnAppleLogin.classList.add("hidden");
      // 系统在深浅色之间切换时，按钮要跟着换颜色(Apple HIG：深色背景用白色按钮)
      if (window.matchMedia) {
        window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderAppleButton);
      }
    })
    .catch(() => {}); // 拿配置失败就什么都不做，继续用纯文字按钮兜底，登录功能不受影响
}

// 苹果官方按钮文字的语言由脚本地址里的语言段决定(.../appleid/1/ko_KR/appleid.auth.js)，
// data-locale 属性传不进去(实测会让按钮整个画不出来)。按 App 当前界面语言取，不然界面是
// 中文/韩文、按钮却是英文。语言在登录页出现之前就已经选定了，所以只加载一次。
const APPLE_BUTTON_LOCALES = { zh: "zh_CN", ko: "ko_KR", ja: "ja_JP", fr: "fr_FR", de: "de_DE", es: "es_ES", en: "en_US" };
let appleClientId = "";
let appleScriptRequested = false;

function ensureAppleScript() {
  if (appleScriptRequested || window.AppleID) return;
  appleScriptRequested = true;
  const load = (locale, fallback) => {
    const script = document.createElement("script");
    script.src = `https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/${locale}/appleid.auth.js`;
    if (fallback) script.onerror = () => load("en_US", false);
    document.head.appendChild(script);
  };
  const locale = APPLE_BUTTON_LOCALES[currentUiLanguage] || "en_US";
  load(locale, locale !== "en_US");
}

// 官方脚本只在 init() 时按 data-* 属性画一次按钮，所以改颜色/语言要清空容器后重新 init
function renderAppleButton() {
  if (!appleClientId || !window.AppleID) return;
  const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const width = Math.max(130, Math.min(375, Math.round(appleSigninButton.parentElement.clientWidth) || 280));
  appleSigninButton.innerHTML = "";
  appleSigninButton.dataset.width = String(width);
  appleSigninButton.dataset.color = dark ? "white" : "black";
  AppleID.auth.init({
    clientId: appleClientId,
    scope: "name email",
    redirectURI: API_BASE + "/api/auth/apple/callback",
    state: "decorative", // 点击行为被捕获监听器拦截了，这个值实际不会被苹果用到
    usePopup: false,
  });
}

function resetTurnstile() {
  turnstileToken = "";
  if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
}

// ---------- 文档列表 / 加载 ----------

async function refreshDocuments(selectId) {
  allDocs = await fetchJsonWithOfflineCache("/api/documents", "documents");
  docSelect.innerHTML = "";
  allDocs.forEach((d) => {
    const opt = document.createElement("option");
    opt.value = d.id;
    // <option> 是浏览器原生渲染的控件，不支持内嵌图标/HTML，只能是纯文本
    opt.textContent = `${d.filename} · ${(d.learning_language || "en").toUpperCase()}`;
    docSelect.appendChild(opt);
  });
  if (allDocs.length === 0) {
    currentDocId = null;
    currentDocName = "";
    showNoDocumentState();
    return;
  }
  const targetId = selectId || allDocs[allDocs.length - 1].id;
  docSelect.value = targetId;
  const target = allDocs.find((d) => d.id === targetId) || allDocs[allDocs.length - 1];
  loadDocument(target);
}

fileInput.addEventListener("change", async () => {
  const file = fileInput.files[0];
  if (!file) return;
  const formData = new FormData();
  formData.append("file", file);
  formData.append("learning_language", learningLanguageSelect.value);
  const res = await apiFetch("/api/upload", { method: "POST", body: formData });
  if (!res.ok) {
    alert(t("upload.failed", { message: await apiErrorText(res) }));
    return;
  }
  const doc = await res.json();
  await refreshDocuments(doc.id);
  fileInput.value = "";
});

docSelect.addEventListener("change", () => {
  const doc = allDocs.find((d) => d.id === docSelect.value);
  if (doc) loadDocument(doc);
});

function loadDocument(doc) {
  // 打卡/统计用的"今天读过东西"信号，不等待、不影响阅读——网络失败或超时都无所谓。
  apiFetch("/api/activity/read-ping", { method: "POST" }).catch(() => {});

  // 切换到另一篇文章之前，如果上一篇开着沉浸模式还有没保存的替换词，先留个快照，
  // 等新文章加载完再弹出确认框——不阻塞切换文章本身，用户看到的是"已经在看新文章了，
  // 同时弹出一个要不要保存上一篇生词的提示"，而不是被卡住必须先处理完才能继续。
  const pendingWords = immersionEnabled && immersionWordsMap.size > 0 ? new Map(immersionWordsMap) : null;
  const pendingClicked = pendingWords ? new Set(immersionClickedWords) : null;

  currentDocId = doc.id;
  currentDocName = doc.filename;
  currentDocContent = doc.content;
  currentDocSourceUrl = doc.source_url || "";
  currentDocUploadedAt = doc.uploaded_at || "";
  currentDocLearningLanguage = doc.learning_language || "en";
  resetImmersionSessionState();
  btnReaderSettings.classList.remove("hidden");
  // iOS 的 WKWebView 不支持 window.print()，点了没有任何反应，原生壳里直接不显示这个按钮
  btnPrint.classList.toggle("hidden", isNativeApp());
  renderHistoryForDoc(doc.filename);
  renderTextDocument(doc.content, doc.filename, doc.source_url);

  if (pendingWords) {
    showImmersionSaveDialog(pendingWords, pendingClicked);
  }
}

// "论文版式"首页的大标题：真实论文的题目(取自 PubMed，后面是 DOI)，文章自己的标题缩小放在下面。
// 只借用题目，不显示作者/期刊，来源仍然标的是文章真正的出处。每篇文章按 id 固定对应其中一个。
const PAPER_COVER_TITLES = [
  "Polydeoxyribonucleotide Exerts Opposing Effects on ERK Activity in Human Skin Keratinocytes and Fibroblasts", // 10.3892/mmr.2023.13035
  "Multifunctional Alginate/Polydeoxyribonucleotide Hydrogels for Promoting Diabetic Wound Healing", // 10.1016/j.ijbiomac.2023.128367
  "Novel Anti-Melanogenesis Properties of Polydeoxyribonucleotide, a Popular Wound Healing Booster", // 10.3390/ijms17091448
  "Galangin Reverses H₂O₂-Induced Dermal Fibroblast Senescence via SIRT1-PGC-1α/Nrf2 Signaling", // 10.3390/ijms23031387
  "Induction of Pluripotent Stem Cells from Mouse Embryonic and Adult Fibroblast Cultures by Defined Factors", // 10.1016/j.cell.2006.07.024
  "Induction of Pluripotent Stem Cells from Adult Human Fibroblasts by Defined Factors", // 10.1016/j.cell.2007.11.019
  "Mouse Totipotent Stem Cells Captured and Maintained through Spliceosomal Repression", // 10.1016/j.cell.2021.04.020
  "Fusobacterium nucleatum Promotes Chemoresistance to Colorectal Cancer by Modulating Autophagy", // 10.1016/j.cell.2017.07.008
  "Autophagy: Renovation of Cells and Tissues", // 10.1016/j.cell.2011.10.026
  "Mitochondria: In Sickness and in Health", // 10.1016/j.cell.2012.02.035
];

function paperCoverTitle(docId) {
  const sum = [...String(docId || "")].reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  return PAPER_COVER_TITLES[sum % PAPER_COVER_TITLES.length];
}

// "论文版式"把正文切成一张张纸。双栏如果整篇只分一次，读完左栏得一路滚回顶部，所以按字数分页，
// 每页大约一屏高。没开论文版式时 .paperPage 是 display:contents，对普通排版没有影响。
const PAPER_PAGE_CHARS = 2200;
const PAPER_PAGE_CHARS_CJK = 1100;
const PAPER_ABSTRACT_MAX_CHARS = 900;

function renderTextDocument(content, title, sourceUrl, preserveScroll = false) {
  stopReadAloud(); // 重渲染会整个换掉 DOM，旧的句子元素引用会失效，先把播放状态清掉
  const savedScrollTop = preserveScroll ? viewer.scrollTop : 0;
  updateQuickReadSourceBanner(sourceUrl);
  viewerContent.innerHTML = "";
  const container = document.createElement("div");
  container.className = "text-doc";
  container.lang = currentDocLearningLanguage; // 论文版式两端对齐时，浏览器按这个语言断词
  const paragraphs = content.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const pageChars = ["zh", "ja", "ko"].includes(currentDocLearningLanguage) ? PAPER_PAGE_CHARS_CJK : PAPER_PAGE_CHARS;
  const hasAbstract = paragraphs.length >= 3 && paragraphs[0].length <= PAPER_ABSTRACT_MAX_CHARS;
  let page = null;
  let pageLength = 0;
  const startPage = () => {
    page = document.createElement("div");
    page.className = "paperPage";
    pageLength = 0;
    container.appendChild(page);
  };
  startPage();
  page.appendChild(buildArticleHeader(content, title, sourceUrl));
  let sentenceIdx = 0;
  paragraphs.forEach((trimmed, index) => {
    const el = document.createElement("p");
    el.className = "text-para";
    el.innerHTML = splitIntoSentences(trimmed)
      .map((sentence) => {
        let html = highlightKnownWords(sentence);
        if (immersionEnabled && immersionPlan) {
          html = applyImmersionSubstitutions(html, index, sentence);
        }
        const span = `<span class="tts-sentence" data-sentence-idx="${sentenceIdx}" data-sentence-text="${escapeHtml(sentence)}">${html}</span>`;
        sentenceIdx++;
        return span;
      })
      .join(" ");
    if (hasAbstract && index === 0) el.classList.add("paperAbstract");
    if (hasAbstract && index === 1) el.classList.add("paperIntro");
    if (pageLength > 0 && pageLength + trimmed.length > pageChars) startPage();
    page.appendChild(el);
    pageLength += trimmed.length;
  });
  viewerContent.appendChild(container);
  if (preserveScroll) {
    // 只是为了刷新已存生词的高亮/沉浸模式替换而重渲染，文章还是同一篇，不该把读者
    // 拉回顶部——真正切换到一篇新文章时(loadDocument)才需要重置滚动位置和进度条。
    viewer.scrollTop = savedScrollTop;
    updateReadingProgress();
  } else {
    resetReadingProgress();
  }
  refreshPaperChrome();
}

// 阅读界面顶部贴着滚动条的来源提示条——跟文章头部里那行来源链接是两回事：那行会随内容
// 一起滚走，这条一直贴在最上面，确保用户全程都能看到"这是引用来的内容，不是我们写的"。
function updateQuickReadSourceBanner(sourceUrl) {
  if (!sourceUrl) {
    quickReadSourceBanner.classList.add("hidden");
    quickReadSourceBanner.innerHTML = "";
    return;
  }
  let host = "";
  try {
    host = new URL(sourceUrl).hostname.replace(/^www\./, "");
  } catch (err) {
    quickReadSourceBanner.classList.add("hidden");
    quickReadSourceBanner.innerHTML = "";
    return;
  }
  quickReadSourceBanner.innerHTML =
    iconHTML("globe") + `<span>${t("recommend.sourceBannerPrefix", { source: displaySourceName(host) })}</span>`;
  const link = document.createElement("a");
  link.href = sourceUrl;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = t("recommend.sourceBannerLink");
  quickReadSourceBanner.appendChild(link);
  quickReadSourceBanner.classList.remove("hidden");
}

// ---------- 文章头部(标题 / 来源 / 字数 / 预计阅读时长) ----------

// 改文章标题的接口调用，阅读页标题和"文章管理"列表共用；失败时弹提示并返回 false。
async function renameDocument(docId, newTitle) {
  try {
    const res = await apiFetch(`/api/documents/${docId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: newTitle }),
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    return true;
  } catch (err) {
    alert(t("article.renameFailed", { message: err.message }));
    return false;
  }
}

// 标题就地编辑：h1 换成输入框，回车/保存提交，Esc/取消放弃。改完后重新拉文章列表，
// 下拉框、历史记录、已存生词的"来源"都会跟着新标题刷新(后端会把这篇文章名下的生词和句子笔记一起改名)。
function startTitleEdit(titleRow, titleEl, editBtn) {
  const docId = currentDocId;
  const form = document.createElement("form");
  form.className = "articleTitleForm";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "articleTitleInput";
  input.maxLength = 200;
  input.value = currentDocName;
  const saveBtn = document.createElement("button");
  saveBtn.type = "submit";
  saveBtn.className = "btn btn-primary btn-small";
  saveBtn.textContent = t("common.save");
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn-ghost btn-small";
  cancelBtn.textContent = t("common.cancel");
  form.append(input, saveBtn, cancelBtn);

  const restore = () => {
    form.remove();
    titleEl.classList.remove("hidden");
    editBtn.classList.remove("hidden");
  };
  titleEl.classList.add("hidden");
  editBtn.classList.add("hidden");
  titleRow.appendChild(form);
  // 不要 input.select()：全选输入框里的文字会触发阅读区的"选中文字→AI 分析"浮层
  input.focus();

  cancelBtn.addEventListener("click", restore);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") restore();
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const next = input.value.trim();
    if (!next) {
      alert(t("article.titleEmpty"));
      return;
    }
    if (next === currentDocName) {
      restore();
      return;
    }
    saveBtn.disabled = true;
    if (!(await renameDocument(docId, next))) {
      saveBtn.disabled = false;
      return;
    }
    await refreshDocuments(docId);
  });
}

function buildArticleHeader(content, title, sourceUrl) {
  const header = document.createElement("div");
  header.className = "articleHeader";

  const coverTitle = document.createElement("div");
  coverTitle.className = "paperCoverTitle"; // 只在论文版式里显示
  coverTitle.textContent = paperCoverTitle(currentDocId);
  header.appendChild(coverTitle);

  const titleRow = document.createElement("div");
  titleRow.className = "articleTitleRow";
  const titleEl = document.createElement("h1");
  titleEl.className = "articleTitle";
  titleEl.textContent = title || "";
  titleRow.appendChild(titleEl);
  // 推荐文章"现在阅读"之类还没有存成文档的临时视图没有 currentDocId，这时不给改名
  if (currentDocId) {
    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "articleTitleEdit";
    editBtn.title = t("article.editTitle");
    editBtn.setAttribute("aria-label", t("article.editTitle"));
    editBtn.innerHTML = iconHTML("pencil");
    editBtn.addEventListener("click", () => startTitleEdit(titleRow, titleEl, editBtn));
    titleRow.appendChild(editBtn);
  }
  header.appendChild(titleRow);

  const meta = document.createElement("div");
  meta.className = "articleMeta";

  if (sourceUrl) {
    try {
      const host = new URL(sourceUrl).hostname.replace(/^www\./, "");
      const link = document.createElement("a");
      link.className = "articleSource";
      link.href = sourceUrl;
      link.target = "_blank";
      link.rel = "noopener";
      link.innerHTML = iconHTML("globe") + displaySourceName(host);
      meta.appendChild(link);
    } catch (err) {
      // 网址格式有问题就不显示来源，不影响其他信息
    }
  }

  // 无空格语言(中/日/韩)按字符数估算，其他按拉丁字母单词数估算，两种计数方式差太多，
  // 用同一个正则会导致中/日/韩文章的"约 N 词"数值明显偏低甚至接近 0。
  const isCharCounted = ["zh", "ja", "ko"].includes(currentDocLearningLanguage);
  const count = isCharCounted
    ? (content.match(/[^\s]/g) || []).length
    : (content.match(/\p{Script=Latin}+(?:['’]\p{Script=Latin}+)?/gu) || []).length;
  const minutes = Math.max(1, Math.round(count / (isCharCounted ? 400 : 150)));

  // 只在论文版式里显示，相当于论文首页的日期
  const importedAt = formatDocDate(currentDocUploadedAt);
  if (importedAt) {
    const statDate = document.createElement("span");
    statDate.className = "articleStat articlePaperDate";
    statDate.textContent = `${t("print.importedOn")} ${importedAt}`;
    meta.appendChild(statDate);
  }

  const statLang = document.createElement("span");
  statLang.className = "articleStat";
  statLang.textContent = t(`languages.${currentDocLearningLanguage}`) || currentDocLearningLanguage;
  meta.appendChild(statLang);

  const statWords = document.createElement("span");
  statWords.className = "articleStat";
  statWords.textContent = isCharCounted ? t("article.charCount", { count }) : t("article.wordCount", { count });
  meta.appendChild(statWords);

  const statTime = document.createElement("span");
  statTime.className = "articleStat";
  statTime.textContent = t("article.readTime", { minutes });
  meta.appendChild(statTime);

  if (canSpeak()) {
    const readAloudBtn = document.createElement("button");
    readAloudBtn.type = "button";
    readAloudBtn.className = "articleStat articleReadAloudBtn";
    readAloudBtn.innerHTML = iconHTML("volume-2") + t("article.readAloud");
    readAloudBtn.addEventListener("click", startReadAloud);
    meta.appendChild(readAloudBtn);
  }

  const quizBtn = document.createElement("button");
  quizBtn.type = "button";
  quizBtn.className = "articleStat articleQuizBtn";
  quizBtn.innerHTML = iconHTML("check-circle") + t("article.quiz");
  const docIdForQuiz = currentDocId;
  quizBtn.addEventListener("click", () => openQuizPanel(docIdForQuiz));
  meta.appendChild(quizBtn);

  header.appendChild(meta);

  if (isCharCounted) {
    const docId = currentDocId;
    apiFetch(`/api/coverage/${docId}`).then(async (res) => {
      if (!res.ok || docId !== currentDocId) return;
      const data = await res.json();
      if (data.total_tokens > 0) appendCoverageStat(meta, data.coverage_pct);
    }).catch(() => {});
  } else {
    const coverage = computeLatinCoverage(content, currentDocLearningLanguage);
    if (coverage) appendCoverageStat(meta, coverage.pct);
  }

  return header;
}

function appendCoverageStat(meta, pct) {
  const statCoverage = document.createElement("span");
  statCoverage.className = "articleStat";
  statCoverage.textContent = t("article.coverage", { pct });
  meta.appendChild(statCoverage);
}

// 拉丁字母语言的覆盖率：跟 buildArticleHeader 里"约 N 词"用的是同一个单词正则，
// 口径保持一致；已知词表本身不分语言(knownWordsMap 是全局的)，这里手动按学习语言过滤一遍。
// 之前这里用的是 [A-Za-z]，法语/德语/西班牙语里带重音符号的词(très/über/está 这类)会被
// 从中间切断，覆盖率和生词高亮都被这些词拖低。改成 \p{Script=Latin}，只多认拉丁字母表
// 里的变体字符，不会影响中/日/韩(它们各自不属于 Latin 这个 Unicode script)。
// 局限：这里仍然只做精确匹配，没有像英语那样做词形还原(lemmatizeCandidates)——法语/
// 西班牙语/德语的动词变位、名词性数变化比英语复杂得多，值得做但工作量不小，先不做。
function computeLatinCoverage(content, learningLanguage) {
  const scopedKnown = new Set(
    [...knownWordsMap.values()]
      .filter((v) => v.learning_language === learningLanguage)
      .map((v) => (v.word || "").trim().toLowerCase())
  );
  const matches = content.match(/\p{Script=Latin}+(?:['’]\p{Script=Latin}+)?/gu) || [];
  if (matches.length === 0) return null;
  const isEnglish = learningLanguage === "en";
  let known = 0;
  matches.forEach((word) => {
    const lower = word.toLowerCase();
    if (scopedKnown.has(lower)) {
      known++;
    } else if (isEnglish && lemmatizeCandidates(lower).some((c) => scopedKnown.has(c))) {
      known++;
    }
  });
  return { total: matches.length, known, pct: Math.round((known / matches.length) * 100) };
}

function displaySourceName(host) {
  if (host.includes("bbc.")) return "BBC";
  if (host.includes("theguardian.com")) return "The Guardian";
  if (host.includes("theconversation.com")) return "The Conversation";
  return host;
}

// ---------- 阅读进度条 ----------

function resetReadingProgress() {
  readingProgressFill.style.width = "0%";
  viewer.scrollTop = 0;
}

function updateReadingProgress() {
  const scrollable = viewer.scrollHeight - viewer.clientHeight;
  const pct = scrollable > 0 ? Math.min(100, Math.max(0, (viewer.scrollTop / scrollable) * 100)) : 0;
  readingProgressFill.style.width = pct + "%";
}

viewer.addEventListener("scroll", updateReadingProgress);

// ---------- 论文版式的"文献阅读器"外观(桌面端) ----------
// 标签页、工具栏、页面缩略图都是真能用的：翻页、缩放(改字号)、朗读、小测、打印、打开文章管理。
// 只在论文版式 + 宽屏下显示(见 style.css 的 .paperChrome)，手机上只有正文换样子。

const PAPER_FAVICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#fff" stroke="#6b6b6b" stroke-width="1.6"><path d="M6 2h8l5 5v15H6z"/><path d="M14 2v5h5M9 12h7M9 15h7M9 18h5" fill="none"/></svg>'
  );
const faviconLinks = [...document.querySelectorAll('link[rel="icon"]')].map((link) => ({ link, href: link.href }));

function paperPages() {
  return [...viewerContent.querySelectorAll(".paperPage")];
}

function currentPaperPageIndex() {
  const line = viewer.getBoundingClientRect().top + viewer.clientHeight / 3;
  const pages = paperPages();
  let index = 0;
  pages.forEach((page, i) => {
    if (page.getBoundingClientRect().top <= line) index = i;
  });
  return index;
}

function goToPaperPage(index) {
  const page = paperPages()[index];
  if (page) page.scrollIntoView({ block: "start", behavior: "smooth" });
}

function updatePaperPosition() {
  if (!document.body.classList.contains("paperStyle")) return;
  const index = currentPaperPageIndex();
  const label = document.getElementById("paperPageLabel");
  if (label) label.textContent = `${index + 1} / ${paperPages().length}`;
  document.querySelectorAll("#paperThumbs button").forEach((btn, i) => btn.classList.toggle("active", i === index));
}

function stepReaderFontSize(delta) {
  const buttons = [...readerSettingsPanel.querySelectorAll('[data-setting="fontSize"] button')];
  const next = buttons[buttons.findIndex((b) => b.dataset.value === String(readerSettings.fontSize)) + delta];
  if (next) next.click();
}

// 换文章、开关论文版式、换界面语言、改字号之后都要重画一遍
function refreshPaperChrome() {
  const on = document.body.classList.contains("paperStyle");
  const pages = currentDocId ? paperPages() : [];
  const title = pages.length ? paperCoverTitle(currentDocId) : "";
  document.title = on && title ? title : t("app.title");
  faviconLinks.forEach(({ link, href }) => (link.href = on ? PAPER_FAVICON : href));
  if (!on) return;

  document.getElementById("paperTabLibrary").innerHTML = iconHTML("book-open") + escapeHtml(t("paper.library"));
  const tabDoc = document.getElementById("paperTabDoc");
  tabDoc.classList.toggle("hidden", !title);
  tabDoc.innerHTML = iconHTML("file-text") + `<span>${escapeHtml(title)}</span>`;
  document.querySelectorAll("#sideNav .navItem").forEach((item) => {
    item.title = item.querySelector(".navLabel")?.textContent || ""; // 这个外观下导航只剩图标
  });

  const tools = document.getElementById("paperTools");
  tools.innerHTML = "";
  const addTool = (icon, label, onClick) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.innerHTML = iconHTML(icon);
    btn.addEventListener("click", onClick);
    tools.appendChild(btn);
  };
  const addText = (id, text) => {
    const span = document.createElement("span");
    span.id = id;
    span.textContent = text;
    tools.appendChild(span);
  };
  const addDivider = () => tools.appendChild(document.createElement("i"));

  const thumbs = document.getElementById("paperThumbs");
  thumbs.innerHTML = "";
  if (!pages.length) return;

  addTool("panel-left", t("paper.thumbnails"), () => document.body.classList.toggle("paperThumbsHidden"));
  addDivider();
  addTool("chevron-left", t("paper.prevPage"), () => goToPaperPage(currentPaperPageIndex() - 1));
  addText("paperPageLabel", "");
  addTool("chevron-right", t("paper.nextPage"), () => goToPaperPage(currentPaperPageIndex() + 1));
  addDivider();
  addTool("minus", t("paper.zoomOut"), () => stepReaderFontSize(-1));
  addText("paperZoomLabel", `${Math.round((readerSettings.fontSize / READER_SETTINGS_DEFAULTS.fontSize) * 100)}%`);
  addTool("plus", t("paper.zoomIn"), () => stepReaderFontSize(1));
  addDivider();
  const readAloudBtn = viewerContent.querySelector(".articleReadAloudBtn");
  if (readAloudBtn) addTool("volume-2", t("article.readAloud"), () => readAloudBtn.click());
  addTool("check-circle", t("article.quiz"), () => viewerContent.querySelector(".articleQuizBtn").click());
  if (!isNativeApp()) addTool("printer", t("sidebar.print"), () => btnPrint.click());

  pages.forEach((_, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.innerHTML = `<span class="paperThumb${i === 0 ? " paperThumb-first" : ""}"></span>${i + 1}`;
    btn.addEventListener("click", () => goToPaperPage(i));
    thumbs.appendChild(btn);
  });
  updatePaperPosition();
}

document.getElementById("paperTabLibrary").addEventListener("click", () => btnDocManager.click());
viewer.addEventListener("scroll", updatePaperPosition);

// ---------- 字号 / 版式 / 字体设置 ----------

const READER_SETTINGS_KEY = "readerSettings";
const READER_SETTINGS_DEFAULTS = { fontSize: "17", maxWidth: "700", fontFamily: "sans", wordGloss: "on", paperStyle: "off", lookupPopup: "on" };
const FONT_FAMILY_VALUES = {
  sans: `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", "PingFang SC", "Microsoft YaHei", sans-serif`,
  serif: `"New York", Georgia, "Songti SC", serif`,
};

function loadReaderSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(READER_SETTINGS_KEY) || "{}");
    return { ...READER_SETTINGS_DEFAULTS, ...saved };
  } catch (err) {
    return { ...READER_SETTINGS_DEFAULTS };
  }
}

function applyReaderSettings(settings) {
  document.documentElement.style.setProperty("--reader-font-size", settings.fontSize + "px");
  document.documentElement.style.setProperty("--reader-max-width", settings.maxWidth + "px");
  document.documentElement.style.setProperty("--reader-font-family", FONT_FAMILY_VALUES[settings.fontFamily]);
  document.body.classList.toggle("showGloss", settings.wordGloss !== "off");
  document.body.classList.toggle("paperStyle", settings.paperStyle === "on");

  readerSettingsPanel.querySelectorAll(".settingsOptions:not(.immersionToggle)").forEach((group) => {
    const key = group.dataset.setting;
    group.querySelectorAll("button").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.value === String(settings[key]));
    });
  });
}

let readerSettings = loadReaderSettings();
applyReaderSettings(readerSettings);

readerSettingsPanel.querySelectorAll(".settingsOptions:not(.immersionToggle) button").forEach((btn) => {
  btn.addEventListener("click", () => {
    const key = btn.closest(".settingsOptions").dataset.setting;
    readerSettings[key] = btn.dataset.value;
    localStorage.setItem(READER_SETTINGS_KEY, JSON.stringify(readerSettings));
    applyReaderSettings(readerSettings);
    refreshPaperChrome();
  });
});

btnReaderSettings.addEventListener("click", () => {
  readerSettingsPanel.classList.toggle("hidden");
});

document.addEventListener("click", (e) => {
  if (!readerSettingsPanel.contains(e.target) && e.target !== btnReaderSettings) {
    readerSettingsPanel.classList.add("hidden");
  }
});

// ---------- "更多"收纳菜单 ----------

const btnNavMore = document.getElementById("btnNavMore");
const navMoreMenu = document.getElementById("navMoreMenu");

btnNavMore.addEventListener("click", () => {
  navMoreMenu.classList.toggle("hidden");
});

document.addEventListener("click", (e) => {
  if (!navMoreMenu.contains(e.target) && !btnNavMore.contains(e.target)) {
    navMoreMenu.classList.add("hidden");
  }
});

navMoreMenu.addEventListener("click", (e) => {
  if (e.target.closest(".navMoreItem")) navMoreMenu.classList.add("hidden");
});

// ---------- API 用量统计 ----------

async function loadUsage() {
  try {
    const res = await apiFetch("/api/usage");
    const data = await res.json();
    // 用每日免费额度的账号显示"今天还剩 x/15 次"——额度是按天算的，显示本月次数会让人搞不清
    // 今天还能用多少；自己填 key / 不限次数的账号(daily_limit 为 null)才显示本月用量。
    if (data.daily_limit) {
      const left = Math.max(0, data.daily_limit - (data.daily_used || 0));
      usageBadge.textContent = t("usage.todayLeft", { left, total: data.daily_limit });
      usageBadge.title = t("usage.todayLeftHint");
      return;
    }
    const cost = data.cost_usd || 0;
    const costText = cost > 0 && cost < 0.001 ? "<$0.001" : `$${cost.toFixed(3)}`;
    // 原生壳里不显示美元花费——iOS 用户用的是免费额度，看到"本月花费 $0.003"容易误以为在付费，
    // 审核员也可能据此怀疑有 IAP 之外的计费(3.1.1)；只显示调用次数。
    usageBadge.textContent =
      cost > 0 && !isNativeApp() ? t("usage.cost", { cost: costText }) : t("usage.count", { count: data.count });
    usageBadge.title = isNativeApp() ? "" : `${data.count} · ${t("usage.costDetail")}`;
  } catch (err) {
    // 统计接口失败不影响主功能，静默忽略
  }
}

// ---------- 打卡连续天数 / 学习数据面板 ----------

async function loadStats() {
  try {
    const res = await apiFetch("/api/stats");
    const data = await res.json();
    latestStats = data;
    streakBadge.innerHTML = `${iconHTML("flame", "inline-icon")} ${t("stats.streakBadge", { count: data.streak_days })}`;
  } catch (err) {
    // 统计接口失败不影响主功能，静默忽略
  }
}

function renderStats(data) {
  if (!data) return;
  statsStreakNumber.textContent = data.streak_days;
  statsVocabCount.textContent = data.vocab_count;
  statsDocCount.textContent = data.document_count;

  statsWeekStrip.innerHTML = "";
  data.last_7_days.forEach((d) => {
    const cell = document.createElement("div");
    cell.className = "statsWeekCell" + (d.active ? " active" : "");
    cell.title = d.date;
    statsWeekStrip.appendChild(cell);
  });

  statsAccuracyChart.innerHTML = "";
  data.accuracy_trend.forEach((d) => {
    const bar = document.createElement("div");
    bar.className = "accBar";
    const fill = document.createElement("div");
    if (d.pct === null) {
      fill.className = "accBar-fill empty";
      fill.style.height = "6%";
      fill.title = `${d.date}: ${t("stats.noData")}`;
    } else {
      fill.className = "accBar-fill " + (d.pct >= 50 ? "know" : "dontknow-only");
      fill.style.height = `${Math.max(d.pct, 6)}%`;
      fill.title = `${d.date}: ${d.pct}%`;
    }
    bar.appendChild(fill);
    statsAccuracyChart.appendChild(bar);
  });
}

async function openStatsPanel() {
  statsPanelOverlay.classList.remove("hidden");
  renderStats(latestStats);
  try {
    const res = await apiFetch("/api/stats");
    if (res.ok) {
      latestStats = await res.json();
      renderStats(latestStats);
    }
  } catch (err) {
    // 面板已经用缓存数据渲染过了，这里失败不额外提示
  }
}

btnStats.addEventListener("click", openStatsPanel);
btnStatsClose.addEventListener("click", () => statsPanelOverlay.classList.add("hidden"));
statsPanelOverlay.addEventListener("click", (e) => {
  if (e.target === statsPanelOverlay) statsPanelOverlay.classList.add("hidden");
});

// ---------- 阅读理解小测 ----------
// 读完一篇文章之前，除了查单词/存生词，没有别的"我是不是真读懂了"的反馈——AI 根据文章
// 内容出几道选择题，交卷后立刻标对错、给解析。题目缓存在文档记录里(quiz_json)，同一篇
// 文章重新点开小测不用再花一次 AI 调用，只有点"换一批"才会重新生成。

// 英文文章默认出雅思题型(判断/填空/选择，做完一起交卷)，也能切回普通选择题；其他语言
// 只有普通选择题。雅思作答进度按文章存在内存里，关掉面板回去翻原文再打开，答案还在。
const QUIZ_STYLE_KEY = "quizStyle";
const QUIZ_TFNG_OPTIONS = ["TRUE", "FALSE", "NOT GIVEN"];
const ieltsSessions = new Map(); // docId -> {questions, answers, startedAt, elapsed, submitted}
let quizStyle = "basic";
let quizRequestId = 0; // 切换题型/换文章之后，旧请求的结果直接作废
let quizTimer = null;

async function openQuizPanel(docId) {
  if (!docId) return;
  quizDocId = docId;
  quizData = null;
  const isEnglish = currentDocLearningLanguage === "en";
  quizStyleTabs.classList.toggle("hidden", !isEnglish);
  let saved = null;
  try { saved = localStorage.getItem(QUIZ_STYLE_KEY); } catch (err) { /* 读不到就用默认 */ }
  setQuizStyle(isEnglish && saved !== "basic" ? "ielts" : "basic");
  quizPanelOverlay.classList.remove("hidden");
  await loadQuiz(false);
}

function setQuizStyle(style) {
  quizStyle = style;
  quizPanelOverlay.classList.toggle("quizOverlay-ielts", style === "ielts");
  quizStyleTabs.querySelectorAll(".quizStyleTab").forEach((tab) => {
    const active = tab.dataset.quizStyle === style;
    tab.classList.toggle("quizStyleTab-active", active);
    tab.setAttribute("aria-pressed", String(active));
  });
}

quizStyleTabs.addEventListener("click", (e) => {
  const tab = e.target.closest(".quizStyleTab");
  if (!tab || tab.dataset.quizStyle === quizStyle) return;
  setQuizStyle(tab.dataset.quizStyle);
  try { localStorage.setItem(QUIZ_STYLE_KEY, quizStyle); } catch (err) { /* 存不了不影响使用 */ }
  loadQuiz(false);
});

async function loadQuiz(refresh) {
  const docId = quizDocId;
  const style = quizStyle;
  const requestId = ++quizRequestId;
  clearInterval(quizTimer);
  if (style === "ielts" && !refresh && ieltsSessions.has(docId)) {
    renderIeltsQuiz(ieltsSessions.get(docId));
    btnQuizRegenerate.classList.remove("hidden");
    return;
  }
  quizBody.innerHTML = `<p class="urlHint">${t(style === "ielts" ? "quiz.loadingIelts" : "quiz.loading")}</p>`;
  btnQuizRegenerate.classList.add("hidden");
  const showError = (message) => {
    const p = document.createElement("p");
    p.className = "urlHint";
    p.textContent = t("quiz.failedPrefix", { message });
    quizBody.replaceChildren(p);
    btnQuizRegenerate.classList.remove("hidden");
  };
  try {
    const path = `/api/comprehension/quiz/${docId}${style === "ielts" ? "/ielts" : ""}`;
    const res = await apiFetch(path + (refresh ? "?refresh=true" : ""));
    if (requestId !== quizRequestId) return; // 面板已经关掉、换了文章或换了题型
    if (!res.ok) {
      const message = await apiErrorText(res);
      if (requestId === quizRequestId) showError(message);
      return;
    }
    const data = await res.json();
    if (requestId !== quizRequestId) return;
    if (style === "ielts") {
      const session = { questions: data.questions, answers: {}, startedAt: Date.now(), elapsed: 0, submitted: false };
      ieltsSessions.set(docId, session);
      renderIeltsQuiz(session);
    } else {
      quizData = data;
      renderQuiz();
    }
    btnQuizRegenerate.classList.remove("hidden");
  } catch (err) {
    if (requestId === quizRequestId) showError(err.message);
  }
}

function normalizeQuizAnswer(text) {
  return (text || "").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim().replace(/[.,;:]+$/, "").toLowerCase();
}

function isIeltsCorrect(q, answer) {
  return normalizeQuizAnswer(answer) === normalizeQuizAnswer(q.answer);
}

function formatQuizTime(ms) {
  const sec = Math.floor(ms / 1000);
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

function quizEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function renderIeltsQuiz(session) {
  clearInterval(quizTimer);
  quizBody.innerHTML = "";
  const { questions, answers, submitted } = session;

  const status = quizEl("div", "quizStatus");
  if (submitted) {
    const score = questions.filter((q, i) => isIeltsCorrect(q, answers[i])).length;
    status.textContent = t("quiz.score", { score, total: questions.length, time: formatQuizTime(session.elapsed) });
  } else {
    const tick = () => { status.textContent = t("quiz.elapsed", { time: formatQuizTime(Date.now() - session.startedAt) }); };
    tick();
    quizTimer = setInterval(tick, 1000);
  }
  quizBody.appendChild(status);

  // 指令和题干一样保持英文，跟真题卷面一致
  const instructions = {
    tfng: "Do the following statements agree with the information in the passage? Choose TRUE, FALSE or NOT GIVEN.",
    completion: "Complete the sentences below. Choose NO MORE THAN TWO WORDS from the passage for each answer.",
    mcq: "Choose the correct letter, A, B, C or D.",
  };

  questions.forEach((q, i) => {
    if (i === 0 || questions[i - 1].type !== q.type) {
      let last = i;
      while (last + 1 < questions.length && questions[last + 1].type === q.type) last += 1;
      const group = quizEl("div", "quizGroup");
      group.appendChild(quizEl("strong", "", last > i ? `Questions ${i + 1}-${last + 1}` : `Question ${i + 1}`));
      group.appendChild(quizEl("p", "", instructions[q.type]));
      quizBody.appendChild(group);
    }

    const card = quizEl("div", `quizQuestion${submitted ? " quizQuestion-answered" : ""}`);
    card.appendChild(quizEl("div", "quizQuestionStem", `${i + 1}. ${q.question}`));

    if (q.type === "completion") {
      const input = quizEl("input", "quizInput");
      input.type = "text";
      input.autocomplete = "off";
      input.autocapitalize = "off";
      input.spellcheck = false;
      input.setAttribute("aria-label", `Question ${i + 1}`);
      input.value = answers[i] || "";
      input.disabled = submitted;
      if (submitted) input.classList.add(isIeltsCorrect(q, answers[i]) ? "quizOption-correct" : "quizOption-wrong");
      input.addEventListener("input", () => { answers[i] = input.value; });
      card.appendChild(input);
    } else {
      const isTfng = q.type === "tfng";
      const choices = isTfng
        ? QUIZ_TFNG_OPTIONS.map((v) => ({ value: v, label: v }))
        : q.options.map((opt, n) => ({ value: "ABCD"[n], label: `${"ABCD"[n]}. ${opt}` }));
      const options = quizEl("div", `quizOptions${isTfng ? " quizOptions-inline" : ""}`);
      choices.forEach(({ value, label }) => {
        const btn = quizEl("button", "quizOption", label);
        btn.type = "button";
        btn.disabled = submitted;
        btn.setAttribute("aria-pressed", String(answers[i] === value));
        if (submitted) {
          if (value === q.answer) btn.classList.add("quizOption-correct");
          else if (value === answers[i]) btn.classList.add("quizOption-wrong");
        } else if (answers[i] === value) {
          btn.classList.add("quizOption-selected");
        }
        btn.addEventListener("click", () => {
          answers[i] = value;
          [...options.children].forEach((other) => {
            other.classList.toggle("quizOption-selected", other === btn);
            other.setAttribute("aria-pressed", String(other === btn));
          });
        });
        options.appendChild(btn);
      });
      card.appendChild(options);
    }

    if (submitted) {
      const expl = quizEl("div", "quizExplanation");
      if (!isIeltsCorrect(q, answers[i])) expl.appendChild(quizEl("strong", "", t("quiz.answer", { answer: q.answer })));
      if (q.explanation) expl.appendChild(quizEl("p", "", q.explanation));
      if (q.evidence) expl.appendChild(quizEl("blockquote", "", q.evidence));
      if (expl.childNodes.length) card.appendChild(expl);
    }
    quizBody.appendChild(card);
  });

  if (!submitted) {
    const submit = quizEl("button", "btn btn-primary", t("quiz.submit"));
    submit.type = "button";
    submit.id = "btnQuizSubmit";
    submit.addEventListener("click", () => {
      session.submitted = true;
      session.elapsed = Date.now() - session.startedAt;
      renderIeltsQuiz(session);
      document.getElementById("quizPanel").scrollTop = 0;
    });
    quizBody.appendChild(submit);
  }
}

function renderQuiz() {
  quizBody.innerHTML = "";
  quizData.questions.forEach((q, qIdx) => {
    const card = document.createElement("div");
    card.className = "quizQuestion";
    card.dataset.qIdx = qIdx;

    const stem = document.createElement("div");
    stem.className = "quizQuestionStem";
    stem.textContent = `${qIdx + 1}. ${q.question}`;
    card.appendChild(stem);

    const options = document.createElement("div");
    options.className = "quizOptions";
    q.options.forEach((opt, optIdx) => {
      const optBtn = document.createElement("button");
      optBtn.type = "button";
      optBtn.className = "quizOption";
      optBtn.dataset.optIdx = optIdx;
      optBtn.textContent = opt;
      optBtn.addEventListener("click", () => {
        if (card.classList.contains("quizQuestion-answered")) return;
        card.classList.add("quizQuestion-answered");
        const correctIdx = q.correct_index;
        [...options.children].forEach((btn) => {
          const btnIdx = Number(btn.dataset.optIdx);
          if (btnIdx === correctIdx) btn.classList.add("quizOption-correct");
          else if (btnIdx === optIdx) btn.classList.add("quizOption-wrong");
        });
        if (q.explanation) {
          const expl = document.createElement("p");
          expl.className = "quizExplanation";
          expl.textContent = q.explanation;
          card.appendChild(expl);
        }
      });
      options.appendChild(optBtn);
    });
    card.appendChild(options);
    quizBody.appendChild(card);
  });
}

btnQuizClose.addEventListener("click", () => {
  quizPanelOverlay.classList.add("hidden");
  clearInterval(quizTimer);
  quizRequestId += 1;
  quizDocId = null;
  quizData = null;
});
quizPanelOverlay.addEventListener("click", (e) => {
  if (e.target === quizPanelOverlay) btnQuizClose.click();
});
btnQuizRegenerate.addEventListener("click", () => loadQuiz(true));

// ---------- 站长专属统计页面 ----------

function renderAdminBarChart(container, entries) {
  container.innerHTML = "";
  const max = Math.max(1, ...entries.map((d) => d.count));
  entries.forEach((d) => {
    const bar = document.createElement("div");
    bar.className = "accBar";
    const fill = document.createElement("div");
    fill.className = "accBar-fill know";
    fill.style.height = `${Math.max((d.count / max) * 100, d.count > 0 ? 6 : 2)}%`;
    fill.title = `${d.date}: ${d.count}`;
    bar.appendChild(fill);
    container.appendChild(bar);
  });
}

function renderAdminStats(data) {
  if (!data) return;
  adminStatsTotalUsers.textContent = data.total_users;
  adminStatsTotalDocuments.textContent = data.total_documents;
  adminStatsTotalVocab.textContent = data.total_vocab;
  adminStatsTotalWaitlist.textContent = data.total_waitlist_signups;
  renderAdminBarChart(adminStatsSignupsChart, data.signups_by_day);
  renderAdminBarChart(adminStatsActiveChart, data.active_users_by_day);
}

async function openAdminStatsPanel() {
  adminStatsPanelOverlay.classList.remove("hidden");
  try {
    const res = await apiFetch("/api/admin/stats");
    if (res.ok) renderAdminStats(await res.json());
  } catch (err) {
    // 打开面板失败不额外提示，留空白即可
  }
}

btnAdminStats.addEventListener("click", openAdminStatsPanel);
btnAdminStatsClose.addEventListener("click", () => adminStatsPanelOverlay.classList.add("hidden"));
adminStatsPanelOverlay.addEventListener("click", (e) => {
  if (e.target === adminStatsPanelOverlay) adminStatsPanelOverlay.classList.add("hidden");
});

// ---------- 升级到 Pro（邮箱登记 + 自愿支持）----------

// 这次 iOS 提交先不把订阅商品加进审核(韩国税务/事业者登陆证问题还没解决，见 mobile/README.md)，
// 所以原生壳暂时也跟网页版一样显示等待名单，不展示 IAP 订阅按钮——订阅相关代码都还留着，
// 以后能开通付费了，把这个改回 true 就行，不用重新开发。
const IAP_SUBMISSION_ENABLED = false;

// Apple 3.1.1 审核实测踩过的坑：哪怕"升级到 Pro"背后只是个不产生任何交易的等待名单，
// 只要原生壳里出现这类指向"付费"概念的入口、又没有对应的 IAP 可以真的买，就会被判定
// "App 引导访问站外购买的内容"而拒审。IAP_SUBMISSION_ENABLED 为 false 时，原生壳里
// 直接把这个入口整个隐藏掉，"Pro"这个概念对原生用户完全不可见——网页版不受这条规则
// 约束(App Review 只审 App 本身)，继续正常显示等待名单。
function hideProEntryForNativeIfNoIAP() {
  if (isNativeApp() && !IAP_SUBMISSION_ENABLED) {
    btnUpgradePro.classList.add("hidden");
  }
}

async function openProPanel() {
  proPanelOverlay.classList.remove("hidden");

  // 原生壳里有真的 Apple 内购可以买，网页版还没有真付费功能——两边显示不同的面板内容：
  // 原生显示订阅按钮，网页版显示等待名单/自愿支持(iOS App 不能同时展示外部付费入口，
  // 苹果审核会拒，所以原生这边直接不渲染等待名单/支持链接那两块)。
  if (isNativeApp() && IAP_SUBMISSION_ENABLED) {
    proWaitlistBlock.classList.add("hidden");
    proSupportBlock.classList.add("hidden");
    iapProBlock.classList.remove("hidden");
    await loadEntitlement();
    updateIapPanel();
    return;
  }

  iapProBlock.classList.add("hidden");
  proWaitlistBlock.classList.remove("hidden");
  proWaitlistStatus.textContent = "";
  btnProJoinWaitlist.disabled = false;
  proSupportBlock.classList.add("hidden");
  try {
    const res = await apiFetch("/api/waitlist");
    if (res.ok) {
      const data = await res.json();
      if (data.joined) {
        proEmailInput.value = data.email || "";
        btnProJoinWaitlist.disabled = true;
        proWaitlistStatus.textContent = t("pro.alreadyJoined");
      }
      // 自愿支持链接指向站外付费，iOS App 内展示会违反 Apple 审核指南 3.1.1
      // (不能引导到外部支付)，所以原生壳里(不管 IAP_SUBMISSION_ENABLED 是否开着)都不显示这块。
      if (data.support_link && !isNativeApp()) {
        proSupportBlock.classList.remove("hidden");
        btnProSupport.href = data.support_link;
      }
    }
  } catch (err) {
    // 打开面板失败不额外提示，留空白即可
  }
}

btnUpgradePro.addEventListener("click", openProPanel);
btnProClose.addEventListener("click", () => proPanelOverlay.classList.add("hidden"));
proPanelOverlay.addEventListener("click", (e) => {
  if (e.target === proPanelOverlay) proPanelOverlay.classList.add("hidden");
});

btnProJoinWaitlist.addEventListener("click", async () => {
  const email = proEmailInput.value.trim();
  if (!email) {
    proWaitlistStatus.textContent = t("pro.emailRequired");
    return;
  }
  btnProJoinWaitlist.disabled = true;
  try {
    const res = await apiFetch("/api/waitlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    proWaitlistStatus.textContent = t("pro.joinSuccess");
  } catch (err) {
    proWaitlistStatus.textContent = t("common.saveFailed", { message: err.message });
    btnProJoinWaitlist.disabled = false;
  }
});

// ---------- 已学生词高亮 ----------

async function loadKnownWords() {
  const { vocab } = await getVocabAndNotes();
  knownWordsMap = new Map();
  vocab.forEach((v) => {
    const key = (v.word || "").trim().toLowerCase();
    if (key) knownWordsMap.set(key, v);
  });
  knownWords = new Set(knownWordsMap.keys());
}

function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ---------- 英语词形归并(只做英语，中/日/韩不做——形态学复杂度完全不是一个量级，也不在这次
// 要求的范围内) ----------
// 产出一组候选词根，而不是单一"正确"词根：候选里没有一个能在已知词表里命中就直接放弃，
// 所以规则不需要语言学上绝对精确，覆盖 develop/developing/developed 这类常见变化就够用。
// 不规则动词(went/go)、比较级最高级(better/best)明确不做。
function lemmatizeCandidates(lowerWord) {
  const candidates = [];
  if (lowerWord.length > 4 && lowerWord.endsWith("ies")) {
    candidates.push(lowerWord.slice(0, -3) + "y");
  }
  if (lowerWord.length > 3 && /(?:s|x|z|ch|sh)es$/.test(lowerWord)) {
    candidates.push(lowerWord.slice(0, -2));
  }
  if (lowerWord.length > 3 && lowerWord.endsWith("s") && !lowerWord.endsWith("ss")) {
    candidates.push(lowerWord.slice(0, -1));
  }
  ["ing", "ed"].forEach((suffix) => {
    if (lowerWord.length > suffix.length + 2 && lowerWord.endsWith(suffix)) {
      const stem = lowerWord.slice(0, -suffix.length);
      candidates.push(stem, stem + "e");
      const last = stem[stem.length - 1];
      const prev = stem[stem.length - 2];
      if (last && last === prev && !/[aeiou]/.test(last)) {
        candidates.push(stem.slice(0, -1));
      }
    }
  });
  return candidates;
}

// 行间释义：释义很长时只取第一段并截断，免得一个词把整行撑得很散。
const GLOSS_MAX_CHARS = 14;

function shortGloss(record) {
  const raw = ((record && record.chinese_meaning) || "").split(/[;；\n]/)[0].trim();
  if (!raw) return "";
  const chars = [...raw];
  return chars.length > GLOSS_MAX_CHARS ? chars.slice(0, GLOSS_MAX_CHARS - 1).join("") + "…" : raw;
}

// 已存生词的 <mark>。释义放在 <rt> 的 data-gloss 里、由 CSS ::before 画出来，<rt> 本身没有文字节点，
// 所以划词/复制/朗读拿到的文本不会混进释义；关掉"词义标注"时 <rt> 直接 display:none。
function knownWordMarkHtml(key, shownWord) {
  const gloss = shortGloss(knownWordsMap.get(key));
  const word = escapeHtml(shownWord);
  const inner = gloss ? `<ruby>${word}<rt data-gloss="${escapeHtml(gloss)}"></rt></ruby>` : word;
  return `<mark class="known-word" data-word="${escapeHtml(key)}">${inner}</mark>`;
}

function highlightKnownWords(text) {
  if (knownWords.size === 0) return escapeHtml(text);

  const isEnglish = currentDocLearningLanguage === "en";
  const wordRegex = /\p{Script=Latin}+(?:['’]\p{Script=Latin}+)?/gu;
  let result = "";
  let lastIndex = 0;
  let match;
  while ((match = wordRegex.exec(text)) !== null) {
    const word = match[0];
    result += escapeHtml(text.slice(lastIndex, match.index));
    const lower = word.toLowerCase();
    let matchedKey = knownWords.has(lower) ? lower : null;
    if (!matchedKey && isEnglish) {
      matchedKey = lemmatizeCandidates(lower).find((c) => knownWords.has(c)) || null;
    }
    if (matchedKey) {
      result += knownWordMarkHtml(matchedKey, word);
    } else {
      result += escapeHtml(word);
    }
    lastIndex = match.index + word.length;
  }
  result += escapeHtml(text.slice(lastIndex));
  return result;
}

// ---------- 渐进沉浸阅读模式 ----------

function resetImmersionSessionState() {
  immersionEnabled = false;
  immersionPlan = null;
  immersionWordsMap = new Map();
  immersionClickedWords = new Set();
  document.querySelectorAll(".immersionToggle button").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.value === "off");
  });
  immersionRatioRow1.classList.add("hidden");
}

function applyImmersionSubstitutions(html, paragraphIndex, paragraphText) {
  const entry = immersionPlan.paragraphs.find((p) => p.index === paragraphIndex);
  if (!entry || entry.substitutions.length === 0) return html;
  let result = html;
  entry.substitutions.forEach((sub) => {
    const targetLower = sub.target_word.toLowerCase();
    let mark;
    if (knownWordsMap.has(targetLower)) {
      // 这个目标词已经真的存进生词本了，按正常已学生词的样式显示，
      // 不再当"还没学"的沉浸替换词处理，也不用再塞进 immersionWordsMap。
      mark = `<mark class="known-word" data-word="${escapeHtml(targetLower)}">${escapeHtml(sub.target_word)}</mark>`;
    } else {
      immersionWordsMap.set(targetLower, {
        word: sub.target_word,
        chinese_meaning: sub.original_word,
        ipa: sub.ipa || "",
        pos: sub.pos || "",
        sentence: paragraphText,
        learning_language: immersionResolvedLanguage,
        source_doc: currentDocName,
      });
      mark = `<mark class="immersion-word" data-word="${escapeHtml(targetLower)}">${escapeHtml(sub.target_word)}</mark>`;
    }
    // original_word 只会是母语(中文)字符，跟已经插入的 .known-word(只包裹拉丁字符)的 HTML
    // 标签/属性不可能有重叠，直接按原文做字符串替换是安全的。
    result = result.split(sub.original_word).join(mark);
  });
  return result;
}

function setImmersionLoading(loading) {
  immersionLoadingBar.classList.toggle("hidden", !loading);
  document.querySelectorAll(".immersionToggle button").forEach((b) => (b.disabled = loading));
  immersionRatioSlider.disabled = loading;
}

async function fetchImmersionPlan() {
  if (!currentDocId) return;
  const settingsRes = await apiFetch("/api/settings");
  if (!settingsRes.ok) return;
  const settingsData = await settingsRes.json();
  immersionResolvedLanguage =
    settingsData.immersion_target_language === "follow"
      ? currentDocLearningLanguage
      : settingsData.immersion_target_language;

  immersionPlan = null;
  immersionWordsMap = new Map();
  immersionClickedWords = new Set();

  try {
    const res = await apiFetch("/api/immersion/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: currentDocContent,
        // 文章母语不在这里传：learning_language 是"这篇文章在学什么"，不是"文章是什么语言写的"，
        // 后端会直接从 content 检测真实语言来选分词器。
        learning_language: immersionResolvedLanguage,
        ratio: immersionRatio,
        exclude_proper_nouns: settingsData.immersion_exclude_proper_nouns,
        source_priority: settingsData.immersion_source_priority,
      }),
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    immersionPlan = await res.json();
  } catch (err) {
    alert(t("immersion.planFailed", { message: err.message }));
    immersionEnabled = false;
    document.querySelectorAll(".immersionToggle button").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.value === "off");
    });
  }
  renderTextDocument(currentDocContent, currentDocName, currentDocSourceUrl, true);
}

async function saveVocabEntry(record) {
  try {
    const res = await apiFetch("/api/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "word",
        text: record.word,
        context: record.sentence || "",
        chinese_meaning: record.chinese_meaning || "",
        ipa: record.ipa || "",
        pos: record.pos || "",
        source_doc: record.source_doc || currentDocName,
        learning_language: record.learning_language || currentDocLearningLanguage,
      }),
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    return true;
  } catch (err) {
    alert(t("immersion.saveFailed", { message: err.message }));
    return false;
  }
}

document.querySelectorAll(".immersionToggle button").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const turningOn = btn.dataset.value === "on";
    document.querySelectorAll(".immersionToggle button").forEach((b) => b.classList.toggle("active", b === btn));
    immersionRatioRow1.classList.toggle("hidden", !turningOn);
    immersionEnabled = turningOn;
    if (turningOn) {
      if (!currentDocId) return;
      try {
        setImmersionLoading(true);
        await fetchImmersionPlan();
      } finally {
        setImmersionLoading(false);
      }
    } else {
      immersionPlan = null;
      renderTextDocument(currentDocContent, currentDocName, currentDocSourceUrl, true);
    }
  });
});

// 「选词优先策略」在设置弹层里，不属于 readerSettingsPanel 那套持久化到 localStorage 的
// 通用逻辑，这里单独维护按钮的选中态；实际保存/读取走 GET/POST /api/settings。
document.querySelectorAll('.settingsOptions[data-setting="immersionSourcePriority"] button').forEach((btn) => {
  btn.addEventListener("click", () => {
    document
      .querySelectorAll('.settingsOptions[data-setting="immersionSourcePriority"] button')
      .forEach((b) => b.classList.toggle("active", b === btn));
  });
});

function updateImmersionSliderDisplay() {
  immersionRatio = Number(immersionRatioSlider.value);
  immersionRatioValue.textContent = immersionRatio + "%";
}

immersionRatioSlider.addEventListener("input", updateImmersionSliderDisplay);
immersionRatioSlider.addEventListener("change", async () => {
  if (!immersionEnabled) return;
  try {
    setImmersionLoading(true);
    await fetchImmersionPlan();
  } finally {
    setImmersionLoading(false);
  }
});

let immersionSaveSnapshot = null; // {wordsMap, clickedSet}，弹窗当前展示的是哪一批词

function renderImmersionSaveList(wordsMap, clickedSet) {
  immersionSaveList.innerHTML = "";
  wordsMap.forEach((record, key) => {
    const row = document.createElement("div");
    row.className = "immersionSaveRow";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = clickedSet.has(key);
    checkbox.dataset.word = key;
    const text = document.createElement("div");
    text.className = "immersionSaveRow-text";
    const targetSpan = document.createElement("span");
    targetSpan.className = "immersionSaveRow-target";
    targetSpan.textContent = record.word;
    const originalSpan = document.createElement("span");
    originalSpan.className = "immersionSaveRow-original";
    originalSpan.textContent = record.chinese_meaning;
    text.append(targetSpan, document.createTextNode(" · "), originalSpan);
    row.append(checkbox, text);
    immersionSaveList.appendChild(row);
  });
}

function showImmersionSaveDialog(wordsMap, clickedSet) {
  if (!wordsMap || wordsMap.size === 0) return;
  immersionSaveSnapshot = { wordsMap, clickedSet };
  renderImmersionSaveList(wordsMap, clickedSet);
  immersionSaveOverlay.classList.remove("hidden");
}

btnImmersionSaveSkip.addEventListener("click", () => {
  immersionSaveOverlay.classList.add("hidden");
  immersionSaveSnapshot = null;
});

btnImmersionSaveConfirm.addEventListener("click", async () => {
  if (!immersionSaveSnapshot) return;
  const checked = [...immersionSaveList.querySelectorAll("input[type=checkbox]:checked")];
  btnImmersionSaveConfirm.disabled = true;
  btnImmersionSaveConfirm.textContent = t("common.saving");
  for (const checkbox of checked) {
    const record = immersionSaveSnapshot.wordsMap.get(checkbox.dataset.word);
    if (record) await saveVocabEntry(record);
  }
  if (checked.length > 0) {
    await loadKnownWords();
    renderTextDocument(currentDocContent, currentDocName, currentDocSourceUrl, true);
  }
  btnImmersionSaveConfirm.disabled = false;
  btnImmersionSaveConfirm.textContent = t("immersion.saveConfirm");
  immersionSaveOverlay.classList.add("hidden");
  immersionSaveSnapshot = null;
});

// ---------- 弹出层贴边定位：水平方向超出屏幕就往回收，垂直方向放不下就翻到锚点上方 ----------

function clampPopupPosition(el, anchorRect, { gapBelow = 8, gapAbove = 8, margin = 12 } = {}) {
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;

  let left = window.scrollX + anchorRect.left;
  const maxLeft = window.scrollX + vw - w - margin;
  if (left > maxLeft) left = Math.max(window.scrollX + margin, maxLeft);

  let top = window.scrollY + anchorRect.bottom + gapBelow;
  if (anchorRect.bottom + h + gapBelow > vh) {
    const flippedTop = window.scrollY + anchorRect.top - h - gapAbove;
    top = flippedTop > window.scrollY + margin ? flippedTop : window.scrollY + vh - h - margin;
  }

  el.style.left = left + "px";
  el.style.top = top + "px";
}

// ---------- 点击已高亮的生词/沉浸模式替换词，弹出释义 ----------

const readAloudBar = document.getElementById("readAloudBar");
const btnReadAloudPlayPause = document.getElementById("btnReadAloudPlayPause");
const btnReadAloudStop = document.getElementById("btnReadAloudStop");

const wordPopup = document.getElementById("wordPopup");

viewerContent.addEventListener("click", (e) => {
  const mark = e.target.closest(".known-word, .immersion-word");
  if (!mark) return;
  if (mark.classList.contains("immersion-word")) {
    immersionClickedWords.add(mark.dataset.word);
  }
  showWordPopup(mark);
});

function showWordPopup(mark) {
  // 已经存进生词本的词优先显示真实状态，即使它同时也是沉浸模式替换出来的词
  const record = knownWordsMap.get(mark.dataset.word) || immersionWordsMap.get(mark.dataset.word);
  if (!record) return;
  const isSaved = knownWordsMap.has(mark.dataset.word);

  const meta = [record.pos, record.ipa].filter(Boolean).join("  ·  ");
  wordPopup.innerHTML = `
    <div class="wordPopup-header">
      <div class="wordPopup-word"></div>
      ${canSpeak() ? `<button type="button" class="pronounce-btn" title="${t("common.pronounce")}">${iconHTML("volume-2")}</button>` : ""}
    </div>
    <div class="wordPopup-meta"></div>
    <div class="wordPopup-meaning"></div>
    <div class="wordPopup-sentence"></div>
    <div class="wordPopup-forms hidden"></div>
    <div class="wordPopup-actions">
      ${isSaved
        ? `<button class="wordPopup-delete">${t("wordPopup.delete")}</button>`
        : `<button class="wordPopup-save-immersion">${t("immersion.saveWord")}</button>`}
    </div>
  `;
  wordPopup.querySelector(".wordPopup-word").textContent = record.word || "";
  wordPopup.querySelector(".wordPopup-meta").textContent = meta;
  wordPopup.querySelector(".wordPopup-meaning").textContent = record.chinese_meaning || "";
  wordPopup.querySelector(".wordPopup-sentence").textContent = record.sentence || "";
  const formsEl = wordPopup.querySelector(".wordPopup-forms");
  if (record.other_forms) {
    formsEl.textContent = `${t("annotation.otherForms")}${record.other_forms}`;
    formsEl.classList.remove("hidden");
  }
  const deleteBtn = wordPopup.querySelector(".wordPopup-delete");
  if (deleteBtn) {
    deleteBtn.addEventListener("click", async () => {
      const ok = await deleteRecord({ ...record, mode: "word" });
      if (ok) hideWordPopup();
    });
  }
  const saveImmersionBtn = wordPopup.querySelector(".wordPopup-save-immersion");
  if (saveImmersionBtn) {
    saveImmersionBtn.addEventListener("click", async () => {
      saveImmersionBtn.disabled = true;
      const ok = await saveVocabEntry(record);
      if (ok) {
        await loadKnownWords();
        renderTextDocument(currentDocContent, currentDocName, currentDocSourceUrl, true);
        hideWordPopup();
      } else {
        saveImmersionBtn.disabled = false;
      }
    });
  }
  const wordPopupPronounceBtn = wordPopup.querySelector(".pronounce-btn");
  if (wordPopupPronounceBtn) {
    wordPopupPronounceBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      speakText(record.word, record.learning_language || currentDocLearningLanguage);
    });
  }

  const rect = mark.getBoundingClientRect();
  wordPopup.classList.remove("hidden");
  clampPopupPosition(wordPopup, rect);
}

function hideWordPopup() {
  wordPopup.classList.add("hidden");
}

document.addEventListener("click", (e) => {
  if (wordPopup.classList.contains("hidden")) return;
  if (!wordPopup.contains(e.target) && !e.target.closest(".known-word, .immersion-word")) {
    hideWordPopup();
  }
});

// ---------- 添加文章面板(粘贴文本 / 网址导入) ----------

btnAddArticle.addEventListener("click", () => {
  pasteFromRecommendHint.classList.add("hidden");
  pastePanelOverlay.classList.remove("hidden");
});

// 出于版权顾虑，「AI 推荐」的"读这篇"不再自动抓正文，改成跳转到源网站
// + 引导用户自己复制正文回来粘贴，这个函数就是那座桥。
// 原生壳里用 App 内嵌浏览器(跟 startOAuthFlow 登录用的是同一个 @capacitor/browser 插件，
// iOS 底层是 SFSafariViewController)打开源文章，点"完成"直接回到这个粘贴面板，不用切 App；
// 网页版还是开系统新标签页。
//
// 浏览器只有在"点击的直接后果"这个时间窗口内调用 window.open() 才会真的开新标签页，
// 中间插一个 alert() 这种会暂停执行等用户交互的调用，等 alert 关掉后再 open 就已经不算
// "直接后果"了——大部分浏览器会静默拦截，手机上的 App 内置浏览器(微信/小红书这类)拦得
// 更狠。以前这里先 alert() 再 open()，用户会遇到"点了没反应，也不知道去哪了"。现在把
// open() 挪到最前面，紧跟点击本身，不再夹别的阻塞调用；原来 alert 里的提示文字本来就会
// 重复显示在下面粘贴框上方，直接去掉 alert 也不算少了什么信息。
// 另外加一道保险：万一还是被某些浏览器拦掉，粘贴框上方留一个可以手动点开的原文链接。
function openPasteFromExternal(pick) {
  const browser = isNativeApp() && window.Capacitor.Plugins && window.Capacitor.Plugins.Browser;
  if (browser) {
    browser.open({ url: pick.url });
  } else {
    window.open(pick.url, "_blank", "noopener");
  }
  activePasteTab = "paste";
  pasteTabs.forEach((t) => t.classList.toggle("active", t.dataset.tab === "paste"));
  document.querySelectorAll(".pasteTabContent").forEach((content) => {
    content.classList.toggle("hidden", content.dataset.tabContent !== "paste");
  });
  pasteTitle.value = pick.source ? `${pick.title} — ${pick.source}` : pick.title;
  pasteContent.value = "";
  // 图标写死可信，pick.url/pick.title 是服务端来的数据(不是用户输入)，但保险起见还是走
  // "先塞图标，再当文本节点追加"这个套路，不直接拼进 innerHTML。
  pasteFromRecommendHint.innerHTML = "";
  pasteFromRecommendHint.append(document.createTextNode(t("paste.fromExternalHint") + " "));
  const manualLink = document.createElement("a");
  manualLink.href = pick.url;
  manualLink.target = "_blank";
  manualLink.rel = "noopener";
  manualLink.textContent = t("paste.fromExternalManualLink");
  pasteFromRecommendHint.appendChild(manualLink);
  pasteFromRecommendHint.classList.remove("hidden");
  pastePanelOverlay.classList.remove("hidden");
  pasteContent.focus();
}

btnPasteCancel.addEventListener("click", () => {
  pastePanelOverlay.classList.add("hidden");
});

pastePanelOverlay.addEventListener("click", (e) => {
  if (e.target === pastePanelOverlay) pastePanelOverlay.classList.add("hidden");
});

learningLanguageSelect.addEventListener("change", () => {
  localStorage.setItem(LAST_LEARNING_LANGUAGE_KEY, learningLanguageSelect.value);
});

settingsLearningLanguageSelect.addEventListener("change", () => {
  localStorage.setItem(LAST_LEARNING_LANGUAGE_KEY, settingsLearningLanguageSelect.value);
});

pasteTabs.forEach((tab) => {
  tab.addEventListener("click", () => {
    activePasteTab = tab.dataset.tab;
    pasteTabs.forEach((t) => t.classList.toggle("active", t === tab));
    document.querySelectorAll(".pasteTabContent").forEach((content) => {
      content.classList.toggle("hidden", content.dataset.tabContent !== activePasteTab);
    });
  });
});

btnPasteSubmit.addEventListener("click", async () => {
  if (activePasteTab === "url") {
    await submitUrlImport();
  } else {
    await submitPasteText();
  }
});

async function submitPasteText() {
  const title = pasteTitle.value.trim();
  const content = pasteContent.value.trim();
  if (!content) {
    alert(t("paste.needContent"));
    return;
  }
  btnPasteSubmit.disabled = true;
  try {
    const res = await apiFetch("/api/paste", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, content, learning_language: learningLanguageSelect.value }),
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    const doc = await res.json();
    await refreshDocuments(doc.id);
    pastePanelOverlay.classList.add("hidden");
    pasteTitle.value = "";
    pasteContent.value = "";
  } catch (err) {
    alert(t("paste.saveFailed", { message: err.message }));
  } finally {
    btnPasteSubmit.disabled = false;
  }
}

async function fetchUrlAsDocument(url, learningLanguage) {
  const res = await apiFetch("/api/fetch-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, learning_language: learningLanguage || learningLanguageSelect.value }),
  });
  if (!res.ok) throw new Error(await apiErrorText(res));
  return res.json();
}

async function submitUrlImport() {
  const url = urlInput.value.trim();
  if (!url) {
    alert(t("paste.needUrl"));
    return;
  }
  btnPasteSubmit.disabled = true;
  const originalLabel = btnPasteSubmit.textContent;
  btnPasteSubmit.textContent = t("recommend.fetching");
  try {
    const doc = await fetchUrlAsDocument(url);
    await refreshDocuments(doc.id);
    pastePanelOverlay.classList.add("hidden");
    urlInput.value = "";
  } catch (err) {
    alert(t("paste.fetchFailed", { message: err.message }));
  } finally {
    btnPasteSubmit.disabled = false;
    btnPasteSubmit.textContent = originalLabel;
  }
}

// ---------- AI 推荐文章 ----------

btnRecommend.addEventListener("click", () => {
  recommendPanelOverlay.classList.remove("hidden");
  loadRecommendations(false);
});

btnRecommendClose.addEventListener("click", () => {
  recommendPanelOverlay.classList.add("hidden");
});

recommendPanelOverlay.addEventListener("click", (e) => {
  if (e.target === recommendPanelOverlay) recommendPanelOverlay.classList.add("hidden");
});

btnRecommendRefresh.addEventListener("click", () => loadRecommendations(true));

function populateRecommendLevelOptions() {
  const prevValue = recommendLevelSelect.value || DEFAULT_LEVEL;
  recommendLevelSelect.innerHTML = "";
  CEFR_LEVELS.forEach((code) => {
    const opt = document.createElement("option");
    opt.value = code;
    opt.textContent = t(`levels.${code}`);
    recommendLevelSelect.appendChild(opt);
  });
  recommendLevelSelect.value = CEFR_LEVELS.includes(prevValue) ? prevValue : DEFAULT_LEVEL;
}

recommendLevelSelect.addEventListener("change", async () => {
  const learningLanguage = getLastLearningLanguage();
  try {
    await apiFetch("/api/proficiency", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ learning_language: learningLanguage, level: recommendLevelSelect.value }),
    });
  } catch (err) {
    // 保存水平失败也不阻塞，下面照样按新选的水平重新拉一次推荐
  }
  loadRecommendations(true);
});

// Chrome/Edge 在鼠标悬停/聚焦一个原生 <select> 时，滚轮会直接把选中项往上/下滚一格，
// 触发一次真实的 change 事件——这个面板的下拉框正好在打开面板后鼠标常停留的位置，
// 用户只是想滚动看列表，就误触发了一次"升级"并且被上面的 change 监听器存进了后端。
// 阻止这个下拉框上的滚轮默认行为，选级别只能靠点开下拉菜单选，不会再被误触发。
recommendLevelSelect.addEventListener("wheel", (e) => e.preventDefault(), { passive: false });

// ---------- 新闻来源勾选(AI 推荐 / 母语新闻共用) ----------

// 折叠的一行"新闻来源：BBC、Guardian"，展开后勾来源和话题，点"应用"才保存并重新加载——
// AI 推荐每次重新加载要用掉一次 AI 次数，不能勾一下就刷新一次。
async function loadNewsSourcePicker(root, language, usesAi, onApplied) {
  let data;
  try {
    const res = await apiFetch(`/api/news-sources?language=${language}`);
    if (!res.ok) throw new Error();
    data = await res.json();
  } catch (err) {
    root.classList.add("hidden"); // 拿不到就不显示，不影响下面的新闻列表
    return;
  }
  root.classList.toggle("hidden", data.sources.length < 2 && data.topics.length < 2);
  root.innerHTML = "";

  const picked = [
    data.sources.filter((s) => s.selected).map((s) => s.name),
    data.topics.filter((topic) => topic.selected).map((topic) => t(`newsSources.topic.${topic.id}`)),
  ];
  const parts = [data.sources, data.topics].map((all, i) => (picked[i].length < all.length ? picked[i].join(", ") : ""));
  const summary = document.createElement("summary");
  summary.textContent = t("newsSources.title", { names: parts.filter(Boolean).join(" · ") || t("newsSources.all") });
  root.appendChild(summary);

  const addGroup = (labelKey, items) => {
    const group = document.createElement("div");
    group.className = "newsSources-group";
    const label = document.createElement("div");
    label.className = "newsSources-label";
    label.textContent = t(labelKey);
    group.appendChild(label);
    items.forEach(({ value, text, selected }) => {
      const chip = document.createElement("label");
      chip.className = "newsSources-chip";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.value = value;
      box.checked = selected;
      chip.append(box, text);
      group.appendChild(chip);
    });
    group.classList.toggle("hidden", items.length < 2);
    root.appendChild(group);
    return () => [...group.querySelectorAll("input:checked")].map((box) => box.value);
  };
  const getSources = addGroup(
    "newsSources.sources",
    data.sources.map((s) => ({ value: s.name, text: s.name, selected: s.selected }))
  );
  const getTopics = addGroup(
    "newsSources.topics",
    data.topics.map((topic) => ({ value: topic.id, text: t(`newsSources.topic.${topic.id}`), selected: topic.selected }))
  );

  const footer = document.createElement("div");
  footer.className = "newsSources-footer";
  const hint = document.createElement("span");
  hint.textContent = usesAi ? t("newsSources.applyHint") : "";
  const applyBtn = document.createElement("button");
  applyBtn.type = "button";
  applyBtn.className = "btn btn-primary btn-small";
  applyBtn.textContent = t("newsSources.apply");
  footer.append(hint, applyBtn);
  root.appendChild(footer);

  // 至少留一个来源、一个话题，一个都没勾就不让应用
  root.onchange = () => {
    applyBtn.disabled = getSources().length === 0 || getTopics().length === 0;
  };
  applyBtn.addEventListener("click", async () => {
    applyBtn.disabled = true;
    try {
      const res = await apiFetch("/api/news-sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language, sources: getSources(), topics: getTopics() }),
      });
      if (!res.ok) throw new Error(await apiErrorText(res));
    } catch (err) {
      applyBtn.disabled = false;
      alert(t("newsSources.saveFailed", { message: err.message }));
      return;
    }
    root.open = false;
    onApplied();
  });
}

async function loadRecommendations(refresh) {
  recommendList.innerHTML = `<p class="recommend-loading">${t("recommend.loading")}</p>`;
  btnRecommendRefresh.disabled = true;
  try {
    const learningLanguage = getLastLearningLanguage();
    document.getElementById("recommendLangHint").textContent = t("recommend.forLanguage", {
      language: t(`languages.${learningLanguage}`),
    });
    loadNewsSourcePicker(document.getElementById("recommendSources"), learningLanguage, true, () => loadRecommendations(true));
    const levelRes = await apiFetch(`/api/proficiency?learning_language=${learningLanguage}`);
    if (levelRes.ok) {
      const levelData = await levelRes.json();
      recommendLevelSelect.value = levelData.level;
    }
    const params = new URLSearchParams({ learning_language: learningLanguage });
    if (refresh) params.set("refresh", "true");
    const res = await apiFetch(`/api/recommendations?${params.toString()}`);
    if (!res.ok) throw new Error(await apiErrorText(res));
    const picks = await res.json();
    renderRecommendations(picks);
    loadUsage();
  } catch (err) {
    recommendList.innerHTML = `<p class="recommend-loading">${t("recommend.failed", { message: err.message })}</p>`;
  } finally {
    btnRecommendRefresh.disabled = false;
  }
}

// AI Picks / 母语新闻两处卡片共用：展示后端顺手抓下来的一小段真实原文摘录(没抓到就不显示这块，
// 不影响其它内容)，以及"现在阅读"按钮——点了之后关掉推荐面板、把这篇文章像"网址导入"一样存成
// 一篇正式文档并直接在阅读器里打开，正文下方再补一段 AI 摘要(异步生成，不阻塞正文的展示)。
// closeOverlay 是调用方传进来的"关掉当前这个面板"的回调，AI Picks 和母语新闻两个面板不一样。
function setupRecCardExtras(card, item, articleLanguage, closeOverlay) {
  const excerptEl = card.querySelector(".recCard-excerpt");
  if (item.excerpt) {
    excerptEl.textContent = item.excerpt;
  } else {
    excerptEl.classList.add("hidden");
  }
  // 卡片本身不再内嵌展示摘要——摘要现在挪到阅读器正文下方一起显示了，这个元素留空隐藏即可。
  card.querySelector(".recCard-summary").classList.add("hidden");

  const readNowBtn = card.querySelector(".recCard-summaryBtn");
  readNowBtn.innerHTML = iconHTML("book-open") + t("recommend.aiSummary");

  readNowBtn.addEventListener("click", async () => {
    if (readNowBtn.disabled) return;
    if (!confirm(t("recommend.readNowConfirm"))) return;
    readNowBtn.disabled = true;
    try {
      const doc = await fetchUrlAsDocument(item.url, articleLanguage);
      closeOverlay();
      showDocumentLoadingState();
      await refreshDocuments(doc.id);
      // BBC 系源的 robots.txt 明确写了不允许拿它的内容做总结，后端标了 aiSummaryBlocked
      // 就不生成摘要——正文照常展示，只是不出现"生成摘要中"那一块。
      if (!item.aiSummaryBlocked) {
        attachQuickSummary(doc.id, item.url, articleLanguage);
      }
    } catch (err) {
      alert(t("paste.fetchFailed", { message: err.message }));
    } finally {
      readNowBtn.disabled = false;
    }
  });
}

function showDocumentLoadingState() {
  updateQuickReadSourceBanner("");
  viewerContent.innerHTML = `<p class="recommend-loading">${t("recommend.fetching")}</p>`;
}

// 正文加载完之后，在文章末尾追加一段"生成摘要中…"，AI 摘要回来了就原地替换成真正的内容——
// 视觉上跟 .recCard-summary 保持一致(强调底色 + "AI 摘要"标签)，避免被误认成原文的一部分。
async function attachQuickSummary(docId, url, language) {
  if (docId !== currentDocId) return; // 摘要还没开始生成，用户已经切到别的文章了
  const container = viewerContent.querySelector(".text-doc");
  if (!container) return;
  const block = document.createElement("div");
  block.className = "readerQuickSummary";
  block.textContent = t("recommend.aiSummaryLoading");
  container.appendChild(block);
  try {
    const res = await apiFetch("/api/recommendations/summary", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, language }),
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    const data = await res.json();
    if (docId !== currentDocId) return; // 生成过程中用户切走了，不要把结果插到别的文章下面
    block.innerHTML = "";
    const label = document.createElement("span");
    label.className = "readerQuickSummaryLabel";
    label.textContent = t("recommend.aiSummaryLabel");
    block.appendChild(label);
    block.append(" " + data.summary);
  } catch (err) {
    if (docId !== currentDocId) return;
    block.textContent = t("recommend.aiSummaryFailed", { message: err.message });
  }
}

function renderRecommendations(picks) {
  if (!picks || picks.length === 0) {
    recommendList.innerHTML = `<p class="recommend-loading">${t("recommend.empty")}</p>`;
    return;
  }
  recommendList.innerHTML = "";
  picks.forEach((pick) => {
    const card = document.createElement("div");
    card.className = "recCard";
    card.innerHTML = `
      <div class="recCard-tags"></div>
      <div class="recCard-title"></div>
      <div class="recCard-reason"></div>
      <div class="recCard-excerpt"></div>
      <div class="recCard-summary hidden"></div>
      <div class="recCard-footer">
        <span class="recCard-source"></span>
        <div class="recCard-actions">
          <button class="btn btn-ghost btn-small recCard-readBtn"></button>
          <button class="btn btn-primary btn-small recCard-summaryBtn"></button>
        </div>
      </div>
    `;
    const tagsEl = card.querySelector(".recCard-tags");
    (pick.tags || []).forEach((tag) => {
      const tagEl = document.createElement("span");
      tagEl.className = "rec-tag";
      tagEl.textContent = tag;
      tagsEl.appendChild(tagEl);
    });
    if (pick.difficulty) {
      const diffEl = document.createElement("span");
      diffEl.className = "rec-tag rec-tag-difficulty";
      diffEl.textContent = t("recommend.difficulty", { level: pick.difficulty });
      tagsEl.appendChild(diffEl);
    }
    card.querySelector(".recCard-title").textContent = pick.title;
    card.querySelector(".recCard-reason").textContent = pick.reason || "";
    card.querySelector(".recCard-source").textContent = pick.source;

    const readBtn = card.querySelector(".recCard-readBtn");
    // 外链图标提前告诉用户"点了会跳走"，别让人以为是站内打开——之前只有点了之后才用
    // alert 解释，被反馈说"莫名其妙跳到别的网页"；现在改成点之前就能从按钮上看出来。
    readBtn.innerHTML = iconHTML("external-link") + t("recommend.readThis");
    // 不整篇抓正文存库——推荐列表现在会展示一小段真实原文摘录(见 setupRecCardExtras)，
    // 但完整全文还是只能跳转到源网站看，不把完整正文抓进自己的数据库，降低版权风险；
    // 点"读这篇"也顺手把"粘贴文本"面板打开好，方便想要完整正文的人自己复制回来。
    readBtn.addEventListener("click", () => {
      recommendPanelOverlay.classList.add("hidden");
      openPasteFromExternal(pick);
    });
    // AI Picks 推荐的文章本来就是用户正在学习的语言写的，摘要也用这个语言写，
    // 让摘要本身也是一段目标语言阅读材料，不是翻译成母语的辅助工具。
    setupRecCardExtras(card, pick, getLastLearningLanguage(), () => recommendPanelOverlay.classList.add("hidden"));

    recommendList.appendChild(card);
  });
}

// ---------- 母语新闻(沉浸模式素材，母语=界面语言，点进去直接开沉浸阅读) ----------

btnNativeNews.addEventListener("click", () => {
  nativeNewsPanelOverlay.classList.remove("hidden");
  loadNativeNews(false);
});

btnNativeNewsClose.addEventListener("click", () => {
  nativeNewsPanelOverlay.classList.add("hidden");
});

nativeNewsPanelOverlay.addEventListener("click", (e) => {
  if (e.target === nativeNewsPanelOverlay) nativeNewsPanelOverlay.classList.add("hidden");
});

btnNativeNewsRefresh.addEventListener("click", () => loadNativeNews(true));

async function loadNativeNews(refresh) {
  nativeNewsList.innerHTML = `<p class="recommend-loading">${t("nativeNews.loading")}</p>`;
  btnNativeNewsRefresh.disabled = true;
  try {
    document.getElementById("nativeNewsLangHint").textContent = t("nativeNews.langHint", {
      language: t(`languages.${currentUiLanguage}`),
    });
    loadNewsSourcePicker(document.getElementById("nativeNewsSources"), currentUiLanguage, false, () => loadNativeNews(true));
    const params = new URLSearchParams();
    if (refresh) params.set("refresh", "true");
    const res = await apiFetch(`/api/immersion/native-news?${params.toString()}`);
    if (!res.ok) throw new Error(await apiErrorText(res));
    const items = await res.json();
    renderNativeNews(items);
  } catch (err) {
    nativeNewsList.innerHTML = `<p class="recommend-loading">${t("nativeNews.failed", { message: err.message })}</p>`;
  } finally {
    btnNativeNewsRefresh.disabled = false;
  }
}

function renderNativeNews(items) {
  if (!items || items.length === 0) {
    nativeNewsList.innerHTML = `<p class="recommend-loading">${t("nativeNews.empty")}</p>`;
    return;
  }
  nativeNewsList.innerHTML = "";
  items.forEach((item) => {
    const card = document.createElement("div");
    card.className = "recCard";
    card.innerHTML = `
      <div class="recCard-title"></div>
      <div class="recCard-reason"></div>
      <div class="recCard-excerpt"></div>
      <div class="recCard-summary hidden"></div>
      <div class="recCard-footer">
        <span class="recCard-source"></span>
        <div class="recCard-actions">
          <button class="btn btn-ghost btn-small recCard-readBtn"></button>
          <button class="btn btn-primary btn-small recCard-summaryBtn"></button>
        </div>
      </div>
    `;
    card.querySelector(".recCard-title").textContent = item.title;
    card.querySelector(".recCard-reason").textContent = item.summary || "";
    card.querySelector(".recCard-source").textContent = item.source;

    const readBtn = card.querySelector(".recCard-readBtn");
    readBtn.innerHTML = iconHTML("external-link") + t("recommend.readThis");
    // 不整篇抓正文存库——理由跟 renderRecommendations() 里的 AI Picks 一样：这是 App 自己
    // 从 RSS 源挑出来推荐给用户的，不是用户自己选的链接，直接整篇存库版权风险更高。
    // 点"读这篇"跳转到源网站 + 引导用户自己复制正文回来粘贴；卡片上的一小段摘录见
    // setupRecCardExtras()。
    readBtn.addEventListener("click", () => {
      nativeNewsPanelOverlay.classList.add("hidden");
      openPasteFromExternal(item);
    });
    // 母语新闻本来就是用界面语言(母语)写的文章，摘要也保持同一种语言，不用改。
    setupRecCardExtras(card, item, currentUiLanguage, () => nativeNewsPanelOverlay.classList.add("hidden"));

    nativeNewsList.appendChild(card);
  });
}

// ---------- 单词发音(浏览器内置 TTS，不用后端也不用额外的 API key) ----------

const SPEECH_LANG_MAP = {
  en: "en-US", zh: "zh-CN", ja: "ja-JP", ko: "ko-KR", fr: "fr-FR",
  es: "es-ES", de: "de-DE", it: "it-IT", pt: "pt-PT", ru: "ru-RU",
  ar: "ar-SA", th: "th-TH",
};

function canSpeak() {
  return "speechSynthesis" in window;
}

function speakText(text, learningLanguage) {
  if (!canSpeak() || !text) return;
  window.speechSynthesis.cancel(); // 打断上一个还没播完的朗读
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = SPEECH_LANG_MAP[learningLanguage] || "en-US";
  window.speechSynthesis.speak(utterance);
}

// ---------- 整篇文章朗读(跟单词朗读 speakText 分开一套状态机——speakText 每次调用都会先
// cancel 掉上一个，没法用来做连续多句播放) ----------

let readAloudState = { playing: false, sentenceEls: [], index: 0 };

function startReadAloud() {
  if (!canSpeak()) return;
  readAloudState.sentenceEls = [...viewerContent.querySelectorAll(".tts-sentence")];
  if (readAloudState.sentenceEls.length === 0) return;
  window.speechSynthesis.cancel();
  readAloudState.playing = true;
  readAloudBar.classList.remove("hidden");
  updateReadAloudPlayPauseIcon();
  playSentenceAt(0);
}

function playSentenceAt(i) {
  const els = readAloudState.sentenceEls;
  clearReadAloudHighlight();
  if (i >= els.length) {
    stopReadAloud();
    return;
  }
  readAloudState.index = i;
  const el = els[i];
  el.classList.add("tts-sentence-active");
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  const utterance = new SpeechSynthesisUtterance(el.dataset.sentenceText);
  utterance.lang = SPEECH_LANG_MAP[currentDocLearningLanguage] || "en-US";
  utterance.onend = () => {
    if (readAloudState.playing) playSentenceAt(i + 1);
  };
  window.speechSynthesis.speak(utterance);
}

function clearReadAloudHighlight() {
  readAloudState.sentenceEls.forEach((el) => el.classList.remove("tts-sentence-active"));
}

function updateReadAloudPlayPauseIcon() {
  btnReadAloudPlayPause.innerHTML = iconHTML(readAloudState.playing ? "pause" : "play");
  btnReadAloudPlayPause.title = t(readAloudState.playing ? "readAloud.pause" : "readAloud.play");
}

function stopReadAloud() {
  if (canSpeak()) window.speechSynthesis.cancel();
  readAloudState.playing = false;
  clearReadAloudHighlight();
  readAloudState.sentenceEls = [];
  readAloudState.index = 0;
  readAloudBar.classList.add("hidden");
}

btnReadAloudPlayPause.addEventListener("click", () => {
  if (!canSpeak()) return;
  if (readAloudState.playing) {
    window.speechSynthesis.pause();
    readAloudState.playing = false;
  } else {
    window.speechSynthesis.resume();
    readAloudState.playing = true;
  }
  updateReadAloudPlayPauseIcon();
});

btnReadAloudStop.addEventListener("click", stopReadAloud);

// ---------- 划词 / 划句 ----------

function showSelectionToolbarForCurrentSelection() {
  const selection = window.getSelection();
  const text = selection.toString().trim();
  if (!text || selection.rangeCount === 0 || !viewerContent.contains(selection.anchorNode)) {
    selectionToolbar.classList.add("hidden");
    return;
  }

  pendingSelectionText = text;
  pendingSelectionMode = /\s/.test(text) ? "passage" : "word";
  pendingSelectionContext = extractSentenceContext(selection, text);

  const range = selection.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  if (pendingSelectionMode === "word" && readerSettings.lookupPopup !== "off") {
    selectionToolbar.classList.add("hidden");
    // 划在已存生词上时，点击事件会弹出那个词的卡片，这里不用再弹
    const markOf = (node) => (node.nodeType === 3 ? node.parentElement : node).closest(".known-word, .immersion-word");
    const mark = markOf(range.startContainer);
    if (!mark || mark !== markOf(range.endContainer)) showLookupPopup(text, pendingSelectionContext, rect);
    return;
  }
  hideLookupPopup();
  btnAnalyze.innerHTML =
    pendingSelectionMode === "word"
      ? iconHTML("bookmark") + t("toolbar.saveWord")
      : iconHTML("lightbulb") + t("toolbar.analyzeSentence");
  btnPronounce.classList.toggle("hidden", !(pendingSelectionMode === "word" && canSpeak()));
  btnPronounce.title = t("common.pronounce");
  selectionToolbar.classList.remove("hidden");
  // 触屏设备选中文字后，系统自己也会在选区正上方弹一个"复制/查询/分享"的气泡菜单——
  // 网页没有办法知道这个系统菜单到底弹没弹、多高，只能按经验预留够用的净空。平时我们的
  // 工具栏优先显示在选区下方，不会跟系统菜单打架；只有下方空间不够、被迫翻到选区上方
  // 显示时，才会跟系统菜单抢同一块地方——这时候在触屏设备上多留一截距离(大致是系统气泡
  // 菜单+箭头的高度)，把工具栏推得更靠上，尽量不重叠。
  clampPopupPosition(selectionToolbar, rect, {
    gapBelow: 6,
    gapAbove: isCoarsePointerDevice ? 52 : 8,
  });
}

document.addEventListener("mouseup", (e) => {
  if (selectionToolbar.contains(e.target) || lookupPopup.contains(e.target)) return;
  showSelectionToolbarForCurrentSelection();
});

// 触屏设备的长按选字不一定能可靠触发 mouseup，这里用 selectionchange 补一条路径，
// 只在触屏设备上生效(靠 pointer:coarse 判断)，不影响桌面端已有的 mouseup 行为，
// 做了防抖避免选区还没定型就频繁触发。
const isCoarsePointerDevice = window.matchMedia("(pointer: coarse)").matches;
let selectionChangeDebounceTimer = null;
document.addEventListener("selectionchange", () => {
  if (!isCoarsePointerDevice) return;
  clearTimeout(selectionChangeDebounceTimer);
  selectionChangeDebounceTimer = setTimeout(showSelectionToolbarForCurrentSelection, 250);
});

btnPronounce.addEventListener("click", (e) => {
  e.stopPropagation();
  speakText(pendingSelectionText, currentDocLearningLanguage);
});

// ---------- 划词弹框：划中一个词，解析直接显示在词下面，鼠标移开就消失 ----------
// 内容就是一张平时放在右侧栏里的解析卡片(buildAnnotationElement)，保存/重试/发音都是同一套逻辑。
// 查过的词有缓存(见 analyzeText)，再划一次不扣次数；已存的生词直接用存过的释义，不调 AI。

const lookupPopup = document.getElementById("lookupPopup");
// 停留一小会儿才真正请求 AI：划完马上移开、双击接着三击选整段、手指还在拖选区时，不白扣一次额度
const LOOKUP_DELAY_MS = isCoarsePointerDevice ? 500 : 350;
const LOOKUP_LEAVE_MS = 220;
const LOOKUP_LEAVE_MARGIN = 20;
let lookupAnchorRect = null;
let lookupRequestTimer = null;
let lookupLeaveTimer = null;

function hideLookupPopup() {
  clearTimeout(lookupRequestTimer);
  clearTimeout(lookupLeaveTimer);
  lookupLeaveTimer = null;
  lookupPopup.classList.add("hidden");
}

function placeLookupPopup() {
  clampPopupPosition(lookupPopup, lookupAnchorRect, { gapBelow: 6, gapAbove: isCoarsePointerDevice ? 52 : 8 });
}

function showLookupPopup(selectedText, context, rect) {
  // 划词经常带上旁边的标点("cash,")，查和存都只要词本身
  const word = selectedText.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  hideLookupPopup();
  if (!word) return;

  hideWordPopup();
  lookupAnchorRect = rect;
  const el = buildAnnotationElement(word, "word", context);
  lookupPopup.replaceChildren(el);
  lookupPopup.classList.remove("hidden");

  const saved = knownWordsMap.get(word.toLowerCase());
  if (saved) {
    updateAnnotationEntry(el, saved);
    const saveBtn = el.querySelector(".ann-save");
    saveBtn.textContent = t("annotation.saved");
    saveBtn.disabled = true;
    el.querySelector(".ann-actions").classList.remove("hidden");
  } else {
    lookupRequestTimer = setTimeout(async () => {
      await runAnalyze(el, word, "word", context);
      if (lookupPopup.contains(el)) placeLookupPopup(); // 内容变高了，重新摆一下
    }, LOOKUP_DELAY_MS);
  }
  placeLookupPopup();
}

// 鼠标离开"词 + 弹框"这块区域一小会儿就收起；中途移回来就不收
document.addEventListener("mousemove", (e) => {
  if (isCoarsePointerDevice || lookupPopup.classList.contains("hidden")) return;
  const near = [lookupAnchorRect, lookupPopup.getBoundingClientRect()].some(
    (r) =>
      e.clientX >= r.left - LOOKUP_LEAVE_MARGIN &&
      e.clientX <= r.right + LOOKUP_LEAVE_MARGIN &&
      e.clientY >= r.top - LOOKUP_LEAVE_MARGIN &&
      e.clientY <= r.bottom + LOOKUP_LEAVE_MARGIN
  );
  // 第一次用 AI 的同意框盖在上面时不算"移开"
  if (near || !aiConsentOverlay.classList.contains("hidden")) {
    clearTimeout(lookupLeaveTimer);
    lookupLeaveTimer = null;
  } else if (!lookupLeaveTimer) {
    lookupLeaveTimer = setTimeout(hideLookupPopup, LOOKUP_LEAVE_MS);
  }
});

// 触屏没有"移开"，点别处收起；滚动、Esc 两边都收起
document.addEventListener("pointerdown", (e) => {
  if (!lookupPopup.contains(e.target) && !aiConsentOverlay.contains(e.target)) hideLookupPopup();
});
viewer.addEventListener("scroll", hideLookupPopup);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hideLookupPopup();
});

const SENTENCE_ABBREVIATIONS = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "eg", "ie",
  "am", "pm", "no", "vol", "fig", "approx", "dept", "gov", "rev", "gen",
  "col", "capt", "lt", "sgt", "co", "inc", "ltd", "corp", "ave", "blvd",
]);

const SENTENCE_END_CHARS = new Set([".", "!", "?", "。", "！", "？"]);

// 判断某个句尾符号是不是真正的句子结尾（排除缩写词、人名首字母、小数点）；
// 中/日/韩的全角标点(。！？)没有缩写/小数点这些歧义，直接算数。
function isRealSentenceEnd(text, idx) {
  const ch = text[idx];
  if (ch === "!" || ch === "?" || ch === "。" || ch === "！" || ch === "？") return true;

  const before = text.slice(0, idx);
  const after = text.slice(idx + 1);

  // 小数点，例如 3.14
  if (/\d$/.test(before) && /^\d/.test(after)) return false;

  const wordMatch = before.match(/([A-Za-z]+)$/);
  if (wordMatch) {
    const word = wordMatch[1];
    if (SENTENCE_ABBREVIATIONS.has(word.toLowerCase())) return false;
    // 单个大写字母，比如人名缩写 "J. Smith" 或 "U.S." 里的 U / S
    if (word.length === 1 && word === word.toUpperCase()) return false;
  }

  // 句号后面紧跟小写字母，大概率不是真正的句尾（比如 "U.S. government"）
  const nextMatch = after.match(/^\s*(\S)/);
  if (nextMatch) {
    const nextChar = nextMatch[1];
    if (nextChar !== nextChar.toUpperCase() && nextChar === nextChar.toLowerCase()) return false;
  }

  return true;
}

function findSentenceStart(text, fromIndex) {
  for (let i = fromIndex - 1; i >= 0; i--) {
    const ch = text[i];
    if (SENTENCE_END_CHARS.has(ch) && isRealSentenceEnd(text, i)) {
      return i + 1;
    }
  }
  return 0;
}

function findSentenceEnd(text, fromIndex) {
  for (let i = fromIndex; i < text.length; i++) {
    const ch = text[i];
    if (SENTENCE_END_CHARS.has(ch) && isRealSentenceEnd(text, i)) {
      return i + 1;
    }
  }
  return text.length;
}

// 把一段文字切成句子数组，供整篇朗读逐句播放用；复用上面的句尾判定逻辑。
function splitIntoSentences(text) {
  const sentences = [];
  let cursor = 0;
  while (cursor < text.length) {
    const end = findSentenceEnd(text, cursor);
    const chunk = text.slice(cursor, end).trim();
    if (chunk) sentences.push(chunk);
    cursor = end;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
  }
  return sentences.length ? sentences : [text];
}

function extractSentenceContext(selection, selectedText) {
  const range = selection.getRangeAt(0);
  const anchorEl =
    range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  const container = anchorEl.closest(".text-para") || anchorEl;
  const containerText = container.textContent;

  const preRange = document.createRange();
  preRange.selectNodeContents(container);
  try {
    preRange.setEnd(range.startContainer, range.startOffset);
  } catch (err) {
    return containerText.slice(0, 300).trim();
  }
  const offset = preRange.toString().length;

  const start = findSentenceStart(containerText, offset);
  const end = findSentenceEnd(containerText, offset + selectedText.length);

  return containerText.slice(start, end).trim();
}

// ---------- AI 解析 + 保存 ----------

btnAnalyze.addEventListener("click", () => {
  selectionToolbar.classList.add("hidden");
  const text = pendingSelectionText;
  const mode = pendingSelectionMode;
  const context = pendingSelectionContext;

  const entryEl = addAnnotationEntry(text, mode, context);
  runAnalyze(entryEl, text, mode, context);
});

// 同一个词/句在同一句语境里只请求一次，本次打开期间都记着——弹框移开再划回来不会重复扣额度
const analyzeCache = new Map();

function analyzeText(text, mode, context) {
  const key = JSON.stringify([currentDocLearningLanguage, mode, text, context]);
  if (!analyzeCache.has(key)) {
    const request = (async () => {
      const res = await apiFetch("/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, context, mode, learning_language: currentDocLearningLanguage }),
      });
      if (!res.ok) throw new Error(await apiErrorText(res));
      return res.json();
    })();
    request.catch(() => analyzeCache.delete(key)); // 失败的不留，重试要真的重新请求
    analyzeCache.set(key, request);
  }
  return analyzeCache.get(key);
}

async function runAnalyze(entryEl, text, mode, context) {
  const explEl = entryEl.querySelector(".ann-explanation");
  const actionsEl = entryEl.querySelector(".ann-actions");
  const retryEl = entryEl.querySelector(".ann-retry");

  explEl.textContent = t("annotation.analyzing");
  explEl.classList.remove("ann-explanation-error");
  actionsEl.classList.add("hidden");
  retryEl.classList.add("hidden");

  try {
    updateAnnotationEntry(entryEl, await analyzeText(text, mode, context));
    actionsEl.classList.remove("hidden");
    loadUsage();
  } catch (err) {
    explEl.textContent = t("annotation.analyzeFailedPrefix", { message: err.message });
    explEl.classList.add("ann-explanation-error");
    retryEl.classList.remove("hidden");
  }
}

// 一张解析卡片，右侧栏和划词弹框共用
function buildAnnotationElement(text, mode, context) {
  const el = document.createElement("div");
  el.className = "annotation";
  el.dataset.mode = mode;
  el.dataset.context = context;
  el.innerHTML = `
    <span class="ann-type ann-type-${mode}">${mode === "word" ? t("annotation.word") : t("annotation.sentence")}</span>
    <div class="ann-text-row">
      <div class="ann-text"></div>
      ${mode === "word" && canSpeak() ? `<button type="button" class="pronounce-btn" title="${t("common.pronounce")}">${iconHTML("volume-2")}</button>` : ""}
    </div>
    <div class="ann-meta"></div>
    <div class="ann-lemma hidden"></div>
    <div class="ann-forms hidden"></div>
    <div class="ann-explanation">${t("annotation.analyzing")}</div>
    <div class="ann-actions hidden">
      <button class="ann-save">${mode === "word" ? t("annotation.saveWordBtn") : t("annotation.saveSentenceBtn")}</button>
      <span class="ann-sync-status"></span>
    </div>
    <div class="ann-retry hidden">
      <button class="ann-retry-btn">${iconHTML("refresh-cw")}${t("annotation.retry")}</button>
    </div>
  `;
  el.querySelector(".ann-text").textContent = text;
  el.querySelector(".ann-save").addEventListener("click", () => saveAnnotation(el, text));
  el.querySelector(".ann-retry-btn").addEventListener("click", () => runAnalyze(el, text, mode, context));
  const pronounceBtn = el.querySelector(".pronounce-btn");
  if (pronounceBtn) {
    pronounceBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      speakText(text, currentDocLearningLanguage);
    });
  }
  return el;
}

function addAnnotationEntry(text, mode, context) {
  clearHistoryEmptyState();
  const el = buildAnnotationElement(text, mode, context);
  annotationList.prepend(el);
  // 论文版式下右侧栏默认收起，有新的解析结果时要展开，不然用户看不到
  document.body.classList.add("paperSidebarOpen");
  return el;
}

function updateAnnotationEntry(el, data) {
  el.dataset.explanation = data.explanation || "";
  el.dataset.chineseMeaning = data.chinese_meaning || "";
  el.dataset.ipa = data.ipa || "";
  el.dataset.pos = data.pos || "";
  el.dataset.lemma = data.lemma || "";
  el.dataset.otherForms = data.other_forms || "";

  const metaEl = el.querySelector(".ann-meta");
  const explEl = el.querySelector(".ann-explanation");
  const lemmaEl = el.querySelector(".ann-lemma");
  const formsEl = el.querySelector(".ann-forms");

  if (el.dataset.mode === "word" && data.chinese_meaning) {
    metaEl.textContent = [data.pos, data.ipa].filter(Boolean).join("  ·  ");
    explEl.textContent = data.chinese_meaning;

    // 划中的原词和 AI 识别出的原形不一样才需要提示(比如划中的是过去式)，一样的话
    // 再显示一遍是啰嗦——由小红书用户燃點IGNITE提议。
    const rawWord = el.querySelector(".ann-text").textContent.trim();
    if (data.lemma && data.lemma.trim().toLowerCase() !== rawWord.toLowerCase()) {
      lemmaEl.textContent = `${t("annotation.lemma")}${data.lemma}`;
      lemmaEl.classList.remove("hidden");
    } else {
      lemmaEl.classList.add("hidden");
    }
    if (data.other_forms) {
      formsEl.textContent = `${t("annotation.otherForms")}${data.other_forms}`;
      formsEl.classList.remove("hidden");
    } else {
      formsEl.classList.add("hidden");
    }
  } else {
    metaEl.textContent = "";
    explEl.textContent = data.explanation || t("annotation.noResult");
    lemmaEl.classList.add("hidden");
    formsEl.classList.add("hidden");
  }
}

// ---------- 历史记录(只显示当前这篇文章相关的生词/句子笔记) ----------

function clearHistoryEmptyState() {
  const empty = annotationList.querySelector(".history-empty");
  if (empty) empty.remove();
}

function showHistoryEmptyState(message) {
  annotationList.innerHTML = "";
  const empty = document.createElement("p");
  empty.className = "history-empty";
  empty.textContent = message;
  annotationList.appendChild(empty);
}

function showNoDocumentState() {
  updateQuickReadSourceBanner("");
  viewerContent.innerHTML = `
    <div id="emptyState">
      <p class="emptyState-hint">${t("empty.getStartedHint")}</p>
      <div class="emptyStateActions">
        <button class="btn btn-primary" id="emptyStateRecommend">${t("empty.tryRecommended")}</button>
        <button class="btn btn-ghost" id="emptyStateNativeNews">${t("empty.tryNativeNews")}</button>
      </div>
      <p class="emptyState-or">${t("empty.noDocument")}</p>
    </div>`;
  document.getElementById("emptyStateRecommend").addEventListener("click", () => btnRecommend.click());
  document.getElementById("emptyStateNativeNews").addEventListener("click", () => btnNativeNews.click());
  refreshPaperChrome();
  showHistoryEmptyState(t("history.emptyNoDoc"));
  btnReaderSettings.classList.add("hidden");
  readerSettingsPanel.classList.add("hidden");
  btnPrint.classList.add("hidden");
}

async function renderHistoryForDoc(docName) {
  annotationList.innerHTML = "";

  const { vocab, notes } = await getVocabAndNotes();

  const combined = [
    ...vocab.map((v) => ({ ...v, mode: "word" })),
    ...notes.map((n) => ({ ...n, mode: "passage" })),
  ]
    .filter((r) => r.source_doc === docName)
    .sort((a, b) => (a.added_at < b.added_at ? 1 : -1));

  if (combined.length === 0) {
    showHistoryEmptyState(t("history.emptyDoc"));
    return;
  }

  combined.forEach((record) => renderHistoryEntry(record));
}

function buildHistoryCard(record) {
  const isWord = record.mode === "word";
  const text = isWord ? record.word : record.sentence;
  const meta = isWord ? [record.pos, record.ipa].filter(Boolean).join("  ·  ") : "";
  const explanation = isWord ? record.chinese_meaning : record.analysis;

  const el = document.createElement("div");
  el.className = "annotation annotation-saved";
  el.innerHTML = `
    <span class="ann-type ann-type-${record.mode}">${isWord ? t("annotation.word") : t("annotation.sentence")}</span>
    <div class="ann-text-row">
      <div class="ann-text"></div>
      ${isWord && canSpeak() ? `<button type="button" class="pronounce-btn" title="${t("common.pronounce")}">${iconHTML("volume-2")}</button>` : ""}
    </div>
    <div class="ann-meta"></div>
    <div class="ann-explanation"></div>
    ${isWord ? '<div class="ann-context"></div>' : ""}
    ${isWord ? '<div class="ann-forms hidden"></div>' : ""}
    <div class="ann-footer">
      <div class="ann-footer-meta">
        <span class="ann-source"></span>
        <span class="ann-date"></span>
      </div>
      <div class="ann-footer-actions">
        <button class="ann-edit-btn" title="${t("history.editBtn")}">${iconHTML("pencil")}</button>
        <button class="ann-delete-btn">${t("history.deleteBtn")}</button>
      </div>
    </div>
  `;
  el.querySelector(".ann-text").textContent = text || "";
  el.querySelector(".ann-meta").textContent = meta;
  el.querySelector(".ann-explanation").textContent = explanation || "";
  el.querySelector(".ann-source").textContent = record.source_doc || "";
  el.querySelector(".ann-date").textContent = record.date || "";
  if (isWord) {
    el.querySelector(".ann-context").textContent = record.sentence || "";
    const formsEl = el.querySelector(".ann-forms");
    if (record.other_forms) {
      formsEl.textContent = `${t("annotation.otherForms")}${record.other_forms}`;
      formsEl.classList.remove("hidden");
    }
  }
  el.querySelector(".ann-delete-btn").addEventListener("click", async (e) => {
    e.stopPropagation();
    const ok = await deleteRecord(record);
    if (ok) el.remove();
  });
  const pronounceBtn = el.querySelector(".pronounce-btn");
  if (pronounceBtn) {
    pronounceBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      speakText(text, record.learning_language || "en");
    });
  }
  const editBtn = el.querySelector(".ann-edit-btn");
  if (editBtn) {
    editBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openHistoryCardEditForm(el, record);
    });
  }
  return el;
}

function openHistoryCardEditForm(el, record) {
  const isWord = record.mode === "word";
  const textEl = el.querySelector(".ann-text");
  const explanationEl = el.querySelector(".ann-explanation");
  const contextEl = el.querySelector(".ann-context");
  const formsEl = el.querySelector(".ann-forms");
  const footerActions = el.querySelector(".ann-footer-actions");
  const savedFooterHTML = footerActions.innerHTML;

  const textInput = document.createElement(isWord ? "input" : "textarea");
  if (isWord) textInput.type = "text";
  textInput.className = isWord ? "ann-edit-input" : "ann-edit-textarea";
  textInput.value = (isWord ? record.word : record.sentence) || "";
  textEl.replaceWith(textInput);

  const explanationInput = document.createElement("textarea");
  explanationInput.className = "ann-edit-textarea";
  explanationInput.value = (isWord ? record.chinese_meaning : record.analysis) || "";
  explanationEl.replaceWith(explanationInput);

  let contextInput = null;
  let formsInput = null;
  if (isWord) {
    contextInput = document.createElement("input");
    contextInput.type = "text";
    contextInput.className = "ann-edit-input";
    contextInput.value = record.sentence || "";
    contextInput.placeholder = t("history.editContextPlaceholder");
    contextEl.replaceWith(contextInput);

    formsInput = document.createElement("input");
    formsInput.type = "text";
    formsInput.className = "ann-edit-input";
    formsInput.value = record.other_forms || "";
    formsInput.placeholder = t("history.editFormsPlaceholder");
    formsEl.replaceWith(formsInput);
  }

  footerActions.innerHTML = `
    <button class="btn btn-ghost btn-small ann-cancel-btn">${t("common.cancel")}</button>
    <button class="btn btn-primary btn-small ann-save-btn">${t("common.save")}</button>
  `;

  function restoreDisplay() {
    const newText = document.createElement("div");
    newText.className = "ann-text";
    newText.textContent = (isWord ? record.word : record.sentence) || "";
    textInput.replaceWith(newText);

    const newExplanation = document.createElement("div");
    newExplanation.className = "ann-explanation";
    newExplanation.textContent = (isWord ? record.chinese_meaning : record.analysis) || "";
    explanationInput.replaceWith(newExplanation);

    if (isWord) {
      const newContext = document.createElement("div");
      newContext.className = "ann-context";
      newContext.textContent = record.sentence || "";
      contextInput.replaceWith(newContext);

      const newForms = document.createElement("div");
      newForms.className = "ann-forms" + (record.other_forms ? "" : " hidden");
      newForms.textContent = record.other_forms ? `${t("annotation.otherForms")}${record.other_forms}` : "";
      formsInput.replaceWith(newForms);
    }

    footerActions.innerHTML = savedFooterHTML;
    footerActions.querySelector(".ann-edit-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      openHistoryCardEditForm(el, record);
    });
    footerActions.querySelector(".ann-delete-btn").addEventListener("click", async (e) => {
      e.stopPropagation();
      const ok = await deleteRecord(record);
      if (ok) el.remove();
    });
  }

  footerActions.querySelector(".ann-cancel-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    restoreDisplay();
  });
  footerActions.querySelector(".ann-save-btn").addEventListener("click", async (e) => {
    e.stopPropagation();
    const textValue = textInput.value.trim();
    if (!textValue) {
      alert(isWord ? t("history.editWordRequired") : t("history.editSentenceRequired"));
      return;
    }
    const endpoint = isWord ? `/api/vocab/${record.id}` : `/api/sentence_notes/${record.id}`;
    const body = isWord
      ? {
          word: textValue,
          chinese_meaning: explanationInput.value.trim(),
          sentence: contextInput.value.trim(),
          other_forms: formsInput.value.trim(),
        }
      : {
          sentence: textValue,
          analysis: explanationInput.value.trim(),
        };
    try {
      const res = await apiFetch(endpoint, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(await apiErrorText(res));
      const data = await res.json();
      Object.assign(record, data.record);
      restoreDisplay();
      if (searchDataCache) {
        const cached = searchDataCache.find((r) => r.id === record.id);
        if (cached) Object.assign(cached, data.record);
      }
    } catch (err) {
      alert(t("history.editFailed", { message: err.message }));
    }
  });
}

function renderHistoryEntry(record) {
  const el = buildHistoryCard(record);
  annotationList.appendChild(el);
  return el;
}

// ---------- 删除已保存的生词 / 句子笔记(本地删除；已同步过的 Google Sheet 行不会自动删除) ----------

async function deleteRecord(record) {
  const label = record.mode === "word" ? t("annotation.word") : t("annotation.saveSentenceBtn");
  const confirmed = confirm(t("history.deleteConfirm", { label }));
  if (!confirmed) return false;

  const endpoint = record.mode === "word" ? `/api/vocab/${record.id}` : `/api/sentence_notes/${record.id}`;
  try {
    const res = await apiFetch(endpoint, { method: "DELETE" });
    if (!res.ok) throw new Error(await apiErrorText(res));
  } catch (err) {
    alert(t("history.deleteFailed", { message: err.message }));
    return false;
  }

  if (record.mode === "word") {
    await loadKnownWords();
    if (currentDocContent) {
      renderTextDocument(currentDocContent, currentDocName, currentDocSourceUrl, true);
    }
  }
  if (searchDataCache) {
    searchDataCache = searchDataCache.filter((r) => r.id !== record.id);
  }
  if (currentDocName) {
    renderHistoryForDoc(currentDocName);
  }
  return true;
}

// ---------- 手机端：历史记录侧栏改成全屏滑出，需要一个开关 ----------
// 桌面端 #sidebar 一直显示，没有这个概念；这两个按钮只在窄屏下可见(见 style.css)。

btnToggleSidebar.addEventListener("click", () => {
  sidebar.classList.add("mobile-open");
});

// 论文版式(桌面端)里右侧栏默认收起，只留一条窄边，点它展开/收起
document.getElementById("btnPaperSidebar").addEventListener("click", () => {
  document.body.classList.toggle("paperSidebarOpen");
});

btnCloseSidebar.addEventListener("click", () => {
  sidebar.classList.remove("mobile-open");
});

// ---------- 全局搜索(跨所有文章的生词/句子笔记) ----------

function resetSearchSelectMode() {
  selectModeActive = false;
  selectedSearchIds.clear();
  btnSearchSelectToggle.textContent = t("search.selectMode");
  searchBulkBar.classList.add("hidden");
}

btnSearchHistory.addEventListener("click", async () => {
  searchPanelOverlay.classList.remove("hidden");
  searchInput.value = "";
  searchResults.innerHTML = `<p class="recommend-loading">${t("search.loading")}</p>`;
  searchInput.focus();
  searchDataCache = null;
  resetSearchSelectMode();
  await loadSearchData();
  renderSearchResults(searchDataCache);
});

btnSearchClose.addEventListener("click", () => {
  searchPanelOverlay.classList.add("hidden");
  resetSearchSelectMode();
});

searchPanelOverlay.addEventListener("click", (e) => {
  if (e.target === searchPanelOverlay) {
    searchPanelOverlay.classList.add("hidden");
    resetSearchSelectMode();
  }
});

// ---------- 文章管理(标题 + 导入时间 + 删除) ----------

function formatDocDate(isoString) {
  if (!isoString) return "";
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return "";
  // 跟随界面语言格式化，不然中文/韩文界面里会显示成美式 "10/7/2026, 1:55:23 PM"
  const locale = { zh: "zh-CN", ko: "ko-KR", en: "en-US" }[currentUiLanguage] || undefined;
  return d.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

// "文章管理"列表里的就地改名：标题换成输入框，保存后刷新文章列表和当前阅读的文章。
function startDocCardRename(card, doc) {
  const info = card.querySelector(".docCard-info");
  const titleEl = card.querySelector(".docCard-title");
  const metaEl = card.querySelector(".docCard-meta");
  const actions = card.querySelector(".docCard-actions");
  const form = document.createElement("form");
  form.className = "docCard-renameForm";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "docCard-renameInput";
  input.maxLength = 200;
  input.value = doc.filename || "";
  const saveBtn = document.createElement("button");
  saveBtn.type = "submit";
  saveBtn.className = "btn btn-primary btn-small";
  saveBtn.textContent = t("common.save");
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn-ghost btn-small";
  cancelBtn.textContent = t("common.cancel");
  form.append(input, saveBtn, cancelBtn);

  const restore = () => {
    form.remove();
    titleEl.classList.remove("hidden");
    metaEl.classList.remove("hidden");
    actions.classList.remove("hidden");
    card.classList.remove("docCard-editing");
  };
  titleEl.classList.add("hidden");
  metaEl.classList.add("hidden");
  actions.classList.add("hidden");
  card.classList.add("docCard-editing");
  info.appendChild(form);
  input.focus();

  cancelBtn.addEventListener("click", restore);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      restore();
    }
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const next = input.value.trim();
    if (!next) {
      alert(t("article.titleEmpty"));
      return;
    }
    if (next === doc.filename) {
      restore();
      return;
    }
    saveBtn.disabled = true;
    if (!(await renameDocument(doc.id, next))) {
      saveBtn.disabled = false;
      return;
    }
    await refreshDocuments(currentDocId || doc.id);
    renderDocManagerList();
  });
}

function renderDocManagerList() {
  docManagerList.innerHTML = "";
  if (!allDocs || allDocs.length === 0) {
    docManagerList.innerHTML = `<p class="recommend-loading">${t("docManager.empty")}</p>`;
    return;
  }
  // allDocs 是后台按 uploaded_at 升序返回的(最新的排最后，跟下拉框逻辑一致)，
  // 这里管理面板想让最新的排在最上面，所以反过来显示。
  [...allDocs].reverse().forEach((doc) => {
    const card = document.createElement("div");
    card.className = "docCard";
    card.innerHTML = `
      <div class="docCard-info">
        <div class="docCard-title"></div>
        <div class="docCard-meta"></div>
      </div>
      <div class="docCard-actions">
        <button type="button" class="docCard-rename" title="${t("article.editTitle")}" aria-label="${t("article.editTitle")}">${iconHTML("pencil")}</button>
        <button type="button" class="docCard-open">${t("docManager.open")}</button>
        <button type="button" class="docCard-delete">${t("docManager.delete")}</button>
      </div>
    `;
    card.classList.toggle("docCard-current", doc.id === currentDocId);
    card.querySelector(".docCard-title").textContent = doc.filename || "";
    card.querySelector(".docCard-rename").addEventListener("click", () => startDocCardRename(card, doc));
    const langLabel = t(`languages.${doc.learning_language}`) || (doc.learning_language || "en").toUpperCase();
    card.querySelector(".docCard-meta").textContent = `${langLabel} · ${formatDocDate(doc.uploaded_at)}`;
    card.querySelector(".docCard-open").addEventListener("click", () => {
      docSelect.value = doc.id;
      loadDocument(doc);
      docManagerPanelOverlay.classList.add("hidden");
    });
    card.querySelector(".docCard-delete").addEventListener("click", async () => {
      const confirmed = confirm(t("docManager.deleteConfirm", { title: doc.filename || "" }));
      if (!confirmed) return;
      try {
        const res = await apiFetch(`/api/documents/${doc.id}`, { method: "DELETE" });
        if (!res.ok) throw new Error(await apiErrorText(res));
      } catch (err) {
        alert(t("docManager.deleteFailed", { message: err.message }));
        return;
      }
      const wasCurrent = doc.id === currentDocId;
      await refreshDocuments(wasCurrent ? undefined : currentDocId);
      renderDocManagerList();
    });
    docManagerList.appendChild(card);
  });
}

// 顶栏的文章选择框：点击直接打开"文章管理"弹窗，不再弹系统下拉
docSelectOpen.addEventListener("click", () => btnDocManager.click());

btnDocManager.addEventListener("click", () => {
  renderDocManagerList();
  docManagerPanelOverlay.classList.remove("hidden");
});

btnDocManagerClose.addEventListener("click", () => {
  docManagerPanelOverlay.classList.add("hidden");
});

docManagerPanelOverlay.addEventListener("click", (e) => {
  if (e.target === docManagerPanelOverlay) docManagerPanelOverlay.classList.add("hidden");
});

// ---------- 生词复习(简化版莱特纳盒子：等级 0-5，命中固定区间表算下次复习时间) ----------

async function openReviewPanel() {
  const res = await apiFetch("/api/review/due-counts");
  reviewDueCounts = res.ok ? await res.json() : {};
  reviewLanguageSelect.innerHTML = "";
  LEARNING_LANGUAGE_CODES.forEach((code) => {
    const opt = document.createElement("option");
    opt.value = code;
    opt.textContent = t(`languages.${code}`);
    reviewLanguageSelect.appendChild(opt);
  });
  const lastLang = getLastLearningLanguage();
  const dueLangs = Object.keys(reviewDueCounts);
  reviewLanguageSelect.value = dueLangs.includes(lastLang) ? lastLang : dueLangs[0] || lastLang;
  updateReviewDueCountText();
  reviewPanelOverlay.classList.remove("hidden");
}

function updateReviewDueCountText() {
  const count = reviewDueCounts[reviewLanguageSelect.value] || 0;
  reviewDueCount.textContent = count > 0 ? t("review.dueCount", { count }) : t("review.empty");
  btnStartReview.disabled = count === 0;
}

navReview.addEventListener("click", openReviewPanel);
reviewLanguageSelect.addEventListener("change", updateReviewDueCountText);

btnReviewClose.addEventListener("click", () => {
  reviewPanelOverlay.classList.add("hidden");
});

reviewPanelOverlay.addEventListener("click", (e) => {
  if (e.target === reviewPanelOverlay) reviewPanelOverlay.classList.add("hidden");
});

btnStartReview.addEventListener("click", async () => {
  const lang = encodeURIComponent(reviewLanguageSelect.value);
  const res = await apiFetch(`/api/review/queue?learning_language=${lang}&limit=20`);
  if (!res.ok) return;
  reviewQueue = await res.json();
  if (reviewQueue.length === 0) return;
  reviewIndex = 0;
  reviewPanelOverlay.classList.add("hidden");
  reviewSessionOverlay.classList.remove("hidden");
  renderReviewCard();
});

function renderReviewCard() {
  const record = reviewQueue[reviewIndex];
  reviewProgress.textContent = t("review.progress", { current: reviewIndex + 1, total: reviewQueue.length });
  reviewCardWord.textContent = record.word || "";
  btnReviewPronounce.classList.toggle("hidden", !canSpeak());
  reviewCardBack.classList.add("hidden");
  reviewCardMeta.textContent = [record.pos, record.ipa].filter(Boolean).join(" · ");
  reviewCardMeaning.textContent = record.chinese_meaning || "";
  reviewCardSentence.textContent = record.sentence || "";
  if (record.other_forms) {
    reviewCardForms.textContent = `${t("annotation.otherForms")}${record.other_forms}`;
    reviewCardForms.classList.remove("hidden");
  } else {
    reviewCardForms.classList.add("hidden");
  }
  btnReviewReveal.classList.remove("hidden");
  btnReviewDontKnow.classList.add("hidden");
  btnReviewKnow.classList.add("hidden");
}

btnReviewPronounce.addEventListener("click", () => {
  const record = reviewQueue[reviewIndex];
  if (record) speakText(record.word, record.learning_language);
});

btnReviewReveal.addEventListener("click", () => {
  reviewCardBack.classList.remove("hidden");
  btnReviewReveal.classList.add("hidden");
  btnReviewDontKnow.classList.remove("hidden");
  btnReviewKnow.classList.remove("hidden");
});

async function markReviewCard(result) {
  const record = reviewQueue[reviewIndex];
  if (!record) return;
  await apiFetch("/api/review/mark", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item_id: record.id, result }),
  });
  reviewIndex++;
  if (reviewIndex < reviewQueue.length) {
    renderReviewCard();
  } else {
    endReviewSession(true);
  }
}

btnReviewKnow.addEventListener("click", () => markReviewCard("know"));
btnReviewDontKnow.addEventListener("click", () => markReviewCard("dont_know"));

function endReviewSession(completed) {
  if (canSpeak()) window.speechSynthesis.cancel();
  reviewSessionOverlay.classList.add("hidden");
  reviewQueue = [];
  reviewIndex = 0;
  if (completed) alert(t("review.sessionComplete"));
}

btnReviewExit.addEventListener("click", () => endReviewSession(false));

async function loadSearchData() {
  const { vocab, notes } = await getVocabAndNotes();
  searchDataCache = [
    ...vocab.map((v) => ({ ...v, mode: "word" })),
    ...notes.map((n) => ({ ...n, mode: "passage" })),
  ].sort((a, b) => (a.added_at < b.added_at ? 1 : -1));
}

searchInput.addEventListener("input", () => {
  const q = searchInput.value.trim().toLowerCase();
  if (!searchDataCache) return;
  if (!q) {
    renderSearchResults(searchDataCache);
    return;
  }
  const matches = searchDataCache.filter((r) => {
    const isWord = r.mode === "word";
    const fields = isWord
      ? [r.word, r.chinese_meaning, r.sentence, r.source_doc]
      : [r.sentence, r.analysis, r.source_doc];
    return fields.some((f) => (f || "").toLowerCase().includes(q));
  });
  renderSearchResults(matches);
});

function renderSearchResults(matches) {
  currentSearchMatches = matches || [];
  if (currentSearchMatches.length === 0) {
    const hasQuery = searchInput.value.trim().length > 0;
    const hasAnyData = searchDataCache && searchDataCache.length > 0;
    searchResults.innerHTML = hasQuery || hasAnyData
      ? `<p class="recommend-loading">${t("search.noMatch")}</p>`
      : `<p class="recommend-loading">${t("search.empty")}</p>`;
    return;
  }
  searchResults.innerHTML = "";
  currentSearchMatches.slice(0, 50).forEach((record) => {
    const card = buildHistoryCard(record);
    card.classList.add("searchResultCard");

    if (selectModeActive) {
      const row = document.createElement("div");
      row.className = "searchResultCard-row";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "searchCard-checkbox";
      checkbox.checked = selectedSearchIds.has(record.id);
      checkbox.addEventListener("click", (e) => e.stopPropagation());
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) selectedSearchIds.add(record.id);
        else selectedSearchIds.delete(record.id);
        updateSearchBulkBarState();
      });
      card.title = "";
      card.addEventListener("click", () => {
        checkbox.checked = !checkbox.checked;
        checkbox.dispatchEvent(new Event("change"));
      });
      row.append(checkbox, card);
      searchResults.appendChild(row);
    } else {
      card.title = t("docManager.jumpHint");
      card.addEventListener("click", () => jumpToArticle(record.source_doc));
      searchResults.appendChild(card);
    }
  });
  if (selectModeActive) updateSearchBulkBarState();
}

function updateSearchBulkBarState() {
  searchSelectedCount.textContent = t("search.selectedCount", { count: selectedSearchIds.size });
  btnSearchDeleteSelected.disabled = selectedSearchIds.size === 0;
}

function csvEscape(value) {
  const str = String(value ?? "");
  if (/["\n,]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

function buildVocabCsv(records) {
  const header = ["Type", "Word/Sentence", "Meaning/Analysis", "Context", "Part of Speech", "IPA", "Other Forms", "Source", "Date"];
  const rows = records.map((r) => {
    const isWord = r.mode === "word";
    return [
      isWord ? "Word" : "Sentence",
      isWord ? r.word : r.sentence,
      isWord ? r.chinese_meaning : r.analysis,
      isWord ? r.sentence : "",
      isWord ? r.pos : "",
      isWord ? r.ipa : "",
      isWord ? r.other_forms : "",
      r.source_doc,
      r.date,
    ];
  });
  return [header, ...rows].map((row) => row.map(csvEscape).join(",")).join("\r\n");
}

btnSearchExport.addEventListener("click", () => {
  if (currentSearchMatches.length === 0) {
    alert(t("search.nothingToExport"));
    return;
  }
  const csv = buildVocabCsv(currentSearchMatches);
  const filename = `contextia-vocab-export-${new Date().toISOString().slice(0, 10)}.csv`;
  saveTextFileForUser(filename, "\ufeff" + csv, "text/csv;charset=utf-8;")
    .then((native) => {
      if (native) alert(savedToFilesMessage(filename));
    })
    .catch((err) => alert(t("account.exportFailed", { message: err.message })));
});

btnSearchSelectToggle.addEventListener("click", () => {
  selectModeActive = !selectModeActive;
  selectedSearchIds.clear();
  btnSearchSelectToggle.textContent = selectModeActive ? t("search.doneSelecting") : t("search.selectMode");
  btnSearchSelectAll.textContent = t("search.selectAll");
  searchBulkBar.classList.toggle("hidden", !selectModeActive);
  renderSearchResults(currentSearchMatches);
});

btnSearchSelectAll.addEventListener("click", () => {
  const checkboxes = [...searchResults.querySelectorAll(".searchCard-checkbox")];
  const allChecked = checkboxes.length > 0 && checkboxes.every((cb) => cb.checked);
  const nextChecked = !allChecked;
  checkboxes.forEach((cb) => {
    cb.checked = nextChecked;
    cb.dispatchEvent(new Event("change"));
  });
  btnSearchSelectAll.textContent = nextChecked ? t("search.deselectAll") : t("search.selectAll");
});

async function deleteRecordsBulk(records) {
  const results = await Promise.allSettled(
    records.map((r) =>
      apiFetch(r.mode === "word" ? `/api/vocab/${r.id}` : `/api/sentence_notes/${r.id}`, { method: "DELETE" })
    )
  );
  const succeededIds = new Set();
  let failCount = 0;
  results.forEach((res, i) => {
    if (res.status === "fulfilled" && res.value.ok) succeededIds.add(records[i].id);
    else failCount++;
  });
  return { succeededIds, failCount };
}

btnSearchDeleteSelected.addEventListener("click", async () => {
  const count = selectedSearchIds.size;
  if (count === 0) return;
  const confirmed = confirm(t("search.deleteSelectedConfirm", { count }));
  if (!confirmed) return;

  const records = currentSearchMatches.filter((r) => selectedSearchIds.has(r.id));
  btnSearchDeleteSelected.disabled = true;
  const { succeededIds, failCount } = await deleteRecordsBulk(records);

  const deletedAnyWord = records.some((r) => succeededIds.has(r.id) && r.mode === "word");
  if (deletedAnyWord) {
    await loadKnownWords();
    if (currentDocContent) {
      renderTextDocument(currentDocContent, currentDocName, currentDocSourceUrl, true);
    }
  }
  if (searchDataCache) {
    searchDataCache = searchDataCache.filter((r) => !succeededIds.has(r.id));
  }
  if (currentDocName) {
    renderHistoryForDoc(currentDocName);
  }
  currentSearchMatches = currentSearchMatches.filter((r) => !succeededIds.has(r.id));
  succeededIds.forEach((id) => selectedSearchIds.delete(id));
  btnSearchSelectAll.textContent = t("search.selectAll");
  renderSearchResults(currentSearchMatches);

  if (failCount > 0) {
    alert(t("search.deleteSelectedFailed", { count: failCount }));
  }
});

function jumpToArticle(docName) {
  const doc = allDocs.find((d) => d.filename === docName);
  if (!doc) {
    alert(t("history.jumpMissing"));
    return;
  }
  docSelect.value = doc.id;
  loadDocument(doc);
  searchPanelOverlay.classList.add("hidden");
}

async function saveAnnotation(el, text) {
  const saveBtn = el.querySelector(".ann-save");
  const statusEl = el.querySelector(".ann-sync-status");
  saveBtn.disabled = true;
  saveBtn.textContent = t("annotation.saving");
  // 收藏时存原形而不是划中的那个变形(比如划 reached 存 reach)——由小红书用户
  // 燃點IGNITE提议。lemma 为空(比如这门语言没有原形概念)就照旧存划中的原词。
  const wordToSave = el.dataset.mode === "word" && el.dataset.lemma ? el.dataset.lemma : text;
  try {
    const res = await apiFetch("/api/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: el.dataset.mode,
        text: wordToSave,
        context: el.dataset.context || "",
        explanation: el.dataset.explanation || "",
        chinese_meaning: el.dataset.chineseMeaning || "",
        ipa: el.dataset.ipa || "",
        pos: el.dataset.pos || "",
        other_forms: el.dataset.otherForms || "",
        source_doc: currentDocName,
        learning_language: currentDocLearningLanguage,
      }),
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    const data = await res.json();

    if (data.duplicate) {
      saveBtn.textContent = t("annotation.duplicate");
      // 用 innerHTML 只放图标(固定、可信的 SVG)，正文用 append() 当纯文本插入——
      // text 是用户从文章里划的原文，可能包含尖括号之类的字符，绝不能直接拼进 innerHTML。
      statusEl.innerHTML = iconHTML("alert-triangle");
      statusEl.append(t("annotation.duplicateStatus", { text: wordToSave }));
      return;
    }

    saveBtn.textContent = t("annotation.saved");
    // 没开 Google 表格同步的人(绝大多数用户)不提这件事，以前会一直看到"同步失败"
    if (data.sheet_sync_on) {
      statusEl.innerHTML = iconHTML(data.sheet_synced ? "check-circle" : "alert-triangle");
      statusEl.append(data.sheet_synced ? t("annotation.syncOk") : t("annotation.syncFail"));
    }

    if (el.dataset.mode === "word") {
      await loadKnownWords();
      renderTextDocument(currentDocContent, currentDocName, currentDocSourceUrl, true);
      // 弹框里存的词右侧栏还没有，补上；栏里有还没存的解析时不刷新，免得把它们冲掉
      const hasUnsaved = [...annotationList.querySelectorAll(".ann-save")].some((btn) => !btn.disabled);
      if (lookupPopup.contains(el) && !hasUnsaved) await renderHistoryForDoc(currentDocName);
    }
  } catch (err) {
    saveBtn.disabled = false;
    saveBtn.textContent = t("annotation.saveFailed");
  }
}

// ---------- 一键保存(把当前还没存的解析结果一次性全部存进去) ----------

btnSaveAll.addEventListener("click", async () => {
  const pending = [...annotationList.querySelectorAll(".annotation")].filter((el) => {
    const actions = el.querySelector(".ann-actions");
    const saveBtn = el.querySelector(".ann-save");
    return actions && !actions.classList.contains("hidden") && saveBtn && !saveBtn.disabled;
  });
  if (pending.length === 0) {
    alert(t("saveAll.empty"));
    return;
  }
  btnSaveAll.disabled = true;
  btnSaveAll.textContent = t("saveAll.saving");
  for (const el of pending) {
    const text = el.querySelector(".ann-text").textContent;
    await saveAnnotation(el, text);
  }
  btnSaveAll.disabled = false;
  btnSaveAll.textContent = t("saveAll.done");
});

// ---------- 打印(文章正文 + 划过的生词表 + 不熟悉的句子) ----------

const PRINT_OPTIONS_KEY = "printOptions";
const printOptionsOverlay = document.getElementById("printOptionsOverlay");
const printOptWords = document.getElementById("printOptWords");
const printOptSentences = document.getElementById("printOptSentences");

function loadPrintOptions() {
  try {
    const saved = JSON.parse(localStorage.getItem(PRINT_OPTIONS_KEY) || "{}");
    return { words: saved.words !== false, sentences: saved.sentences !== false };
  } catch (err) {
    return { words: true, sentences: true };
  }
}

// 点"打印"先让用户选要不要附上单词表/句子解析，选择记在本机，下次默认沿用。
btnPrint.addEventListener("click", () => {
  if (!currentDocName) return;
  const opts = loadPrintOptions();
  printOptWords.checked = opts.words;
  printOptSentences.checked = opts.sentences;
  printOptionsOverlay.classList.remove("hidden");
});

document.getElementById("btnPrintOptionsCancel").addEventListener("click", () => {
  printOptionsOverlay.classList.add("hidden");
});

document.getElementById("btnPrintOptionsGo").addEventListener("click", async () => {
  const opts = { words: printOptWords.checked, sentences: printOptSentences.checked };
  try {
    localStorage.setItem(PRINT_OPTIONS_KEY, JSON.stringify(opts));
  } catch (err) {
    // 存不了就算了，只是下次不记得
  }
  printOptionsOverlay.classList.add("hidden");
  btnPrint.disabled = true;
  const originalLabel = btnPrint.textContent;
  btnPrint.textContent = t("print.preparing");
  try {
    const { vocab: allVocab, notes: allNotes } = await getVocabAndNotes();
    const vocab = opts.words ? allVocab.filter((v) => v.source_doc === currentDocName) : [];
    const notes = opts.sentences ? allNotes.filter((n) => n.source_doc === currentDocName) : [];
    buildPrintArea(vocab, notes);
    window.print();
  } catch (err) {
    alert(t("print.failed", { message: err.message }));
  } finally {
    btnPrint.disabled = false;
    btnPrint.textContent = originalLabel;
  }
});

// 原文例句里把这个单词加粗，一眼能看出是哪个词、在什么语境下划的。
function contextWithWordBold(sentence, word) {
  const text = sentence || "";
  const w = (word || "").trim();
  const idx = w ? text.toLowerCase().indexOf(w.toLowerCase()) : -1;
  if (idx === -1) return escapeHtml(text);
  return `${escapeHtml(text.slice(0, idx))}<b>${escapeHtml(text.slice(idx, idx + w.length))}</b>${escapeHtml(text.slice(idx + w.length))}`;
}

function buildPrintArea(vocab, notes) {
  const vocabMap = new Map(); // 小写单词 -> {..., index}(打印用的编号，对应下面表格的行)
  vocab.forEach((v) => {
    const key = (v.word || "").trim().toLowerCase();
    if (key && !vocabMap.has(key)) vocabMap.set(key, { ...v, index: vocabMap.size + 1 });
  });
  // 句子按长度从长到短匹配，避免短句子先匹配到长句子里面的一部分
  const sentenceList = notes
    .map((n, i) => ({ ...n, index: i + 1 }))
    .sort((a, b) => (b.sentence || "").length - (a.sentence || "").length);

  const paragraphs = currentDocContent
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const container = document.createElement("div");

  const titleEl = document.createElement("h1");
  titleEl.className = "printTitle";
  titleEl.textContent = currentDocName;
  container.appendChild(titleEl);

  // 文章顶部：导入日期、打印日期、导入来源。网址导入的显示站点名 + 完整链接；
  // 粘贴文本和上传文件在库里没有区分(都没有 source_url)，统一写"手动导入"。
  const metaRows = [];
  const importedAt = formatDocDate(currentDocUploadedAt);
  if (importedAt) metaRows.push([t("print.importedOn"), importedAt]);
  metaRows.push([t("print.printedOn"), formatDocDate(new Date().toISOString())]);
  let sourceText = t("print.sourceManual");
  if (currentDocSourceUrl) {
    try {
      const host = new URL(currentDocSourceUrl).hostname.replace(/^www\./, "");
      sourceText = `${displaySourceName(host)} · ${currentDocSourceUrl}`;
    } catch (err) {
      sourceText = currentDocSourceUrl;
    }
  }
  metaRows.push([t("print.importSource"), sourceText]);
  const meta = document.createElement("dl");
  meta.className = "printMeta";
  metaRows.forEach(([label, value]) => {
    const row = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    row.append(dt, dd);
    meta.appendChild(row);
  });
  container.appendChild(meta);

  const articleBody = document.createElement("div");
  articleBody.className = "printArticleBody";
  paragraphs.forEach((p) => {
    const para = document.createElement("p");
    para.innerHTML = markParagraphForPrint(p, vocabMap, sentenceList);
    articleBody.appendChild(para);
  });
  container.appendChild(articleBody);

  if (vocabMap.size > 0) {
    const h2 = document.createElement("h2");
    h2.className = "printSectionTitle";
    h2.textContent = t("print.vocabTitle", { count: vocabMap.size });
    container.appendChild(h2);

    const table = document.createElement("table");
    table.className = "printVocabTable";
    table.innerHTML = `<thead><tr><th>${t("print.colIndex")}</th><th>${t("print.colWord")}</th><th>${t("print.colIpa")}</th><th>${t("print.colPos")}</th><th>${t("print.colMeaning")}</th><th>${t("print.colContext")}</th></tr></thead><tbody></tbody>`;
    const tbody = table.querySelector("tbody");
    [...vocabMap.values()]
      .sort((a, b) => a.index - b.index)
      .forEach((v) => {
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td>${v.index}</td>
          <td>${escapeHtml(v.word || "")}</td>
          <td>${escapeHtml(v.ipa || "")}</td>
          <td>${escapeHtml(v.pos || "")}</td>
          <td>${escapeHtml(v.chinese_meaning || "")}</td>
          <td class="printVocabContext">${contextWithWordBold(v.sentence, v.word)}</td>
        `;
        tbody.appendChild(tr);
      });
    container.appendChild(table);
  }

  if (sentenceList.length > 0) {
    const h2 = document.createElement("h2");
    h2.className = "printSectionTitle";
    h2.textContent = t("print.sentenceTitle", { count: sentenceList.length });
    container.appendChild(h2);

    const list = document.createElement("ol");
    list.className = "printSentenceList";
    [...sentenceList]
      .sort((a, b) => a.index - b.index)
      .forEach((n) => {
        const li = document.createElement("li");
        li.innerHTML = `
          <div class="printSentenceOriginal">${escapeHtml(n.sentence || "")}</div>
          <div class="printSentenceAnalysis">${escapeHtml(n.analysis || "")}</div>
        `;
        list.appendChild(li);
      });
    container.appendChild(list);
  }

  printArea.innerHTML = "";
  printArea.appendChild(container);
}

// 在文章段落里标出生词(数字下标)和句子笔记(“句N”下标)，句子优先匹配，
// 落在句子范围内的单词就不再单独标了，避免嵌套标记搅在一起。
function markParagraphForPrint(text, vocabMap, sentenceList) {
  const ranges = [];

  sentenceList.forEach((s) => {
    if (!s.sentence) return;
    let searchFrom = 0;
    while (true) {
      const idx = text.indexOf(s.sentence, searchFrom);
      if (idx === -1) break;
      ranges.push({ start: idx, end: idx + s.sentence.length, type: "sentence", label: s.index });
      searchFrom = idx + s.sentence.length;
    }
  });

  const wordRegex = /\p{Script=Latin}+(?:['’]\p{Script=Latin}+)?/gu;
  let match;
  while ((match = wordRegex.exec(text)) !== null) {
    const key = match[0].toLowerCase();
    if (!vocabMap.has(key)) continue;
    const start = match.index;
    const end = start + match[0].length;
    const insideSentence = ranges.some((r) => r.type === "sentence" && start >= r.start && end <= r.end);
    if (insideSentence) continue;
    ranges.push({ start, end, type: "word", label: vocabMap.get(key).index });
  }

  ranges.sort((a, b) => a.start - b.start);

  let result = "";
  let cursor = 0;
  ranges.forEach((r) => {
    if (r.start < cursor) return;
    result += escapeHtml(text.slice(cursor, r.start));
    const segment = escapeHtml(text.slice(r.start, r.end));
    if (r.type === "sentence") {
      result += `<span class="printMarkSentence">${segment}<sup class="printMarkLabel printMarkLabelSentence">${t("print.sentenceMarkPrefix")}${r.label}</sup></span>`;
    } else {
      result += `${segment}<sup class="printMarkLabel printMarkLabelWord">${r.label}</sup>`;
    }
    cursor = r.end;
  });
  result += escapeHtml(text.slice(cursor));
  return result;
}

// ---------- 设置面板(AI 服务商 + key、Google Sheets 同步开关) ----------

function showSettingsHome() {
  document.querySelectorAll(".settingsSection").forEach((sec) => sec.classList.add("hidden"));
  settingsHome.classList.remove("hidden");
}

function showSettingsSection(sectionId) {
  settingsHome.classList.add("hidden");
  document.querySelectorAll(".settingsSection").forEach((sec) => sec.classList.toggle("hidden", sec.id !== sectionId));
}

document.querySelectorAll(".settingsCategoryRow").forEach((row) => {
  row.addEventListener("click", () => showSettingsSection(row.dataset.section));
});

document.querySelectorAll(".settingsBackBtn").forEach((btn) => {
  btn.addEventListener("click", showSettingsHome);
});

btnAccountSettingsClose.addEventListener("click", () => accountSettingsPanelOverlay.classList.add("hidden"));

btnAccountSettings.addEventListener("click", async () => {
  showSettingsHome(); // 每次重新打开都从分类列表开始，不记住上次停在哪个子页面
  accountSettingsPanelOverlay.classList.remove("hidden");
  await loadSettingsIntoPanel();
});

accountSettingsPanelOverlay.addEventListener("click", (e) => {
  if (e.target === accountSettingsPanelOverlay) accountSettingsPanelOverlay.classList.add("hidden");
});

let settingsDataCache = null;

async function loadSettingsIntoPanel() {
  document.querySelectorAll(".settingsSaveStatus").forEach((el) => (el.textContent = ""));
  const res = await apiFetch("/api/settings");
  if (!res.ok) return;
  const data = await res.json();
  settingsDataCache = data;

  settingsUserLine.textContent = t("settings.userLine", { name: data.name, ownerTag: data.is_owner ? t("settings.ownerTag") : "" });

  uiLanguageSelect.value = data.ui_language || "zh";
  populateLearningLanguageOptionsFor("settingsLearningLanguageSelect");
  settingsLearningLanguageSelect.value = getLastLearningLanguage();
  populateImmersionTargetLanguageOptions();
  immersionTargetLanguageSelect.value = data.immersion_target_language || "follow";
  document.querySelectorAll('.settingsOptions[data-setting="immersionSourcePriority"] button').forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.value === (data.immersion_source_priority || "vocab"));
  });
  immersionExcludeProperNounsToggle.checked = data.immersion_exclude_proper_nouns !== false;
  explainLanguageSelect.value = data.explain_language || "auto";
  aiRelayUrlInput.value = data.ai_relay_base_url || "";
  aiRelayModelInput.value = data.ai_relay_model || "";
  aiRelayBlock.classList.toggle("hidden", uiLanguageSelect.value !== "zh");

  aiProviderSelect.innerHTML = "";
  data.providers.forEach((p) => {
    const opt = document.createElement("option");
    opt.value = p.value;
    opt.textContent = p.label;
    aiProviderSelect.appendChild(opt);
  });
  aiProviderSelect.value = data.ai_provider;

  aiApiKeyInput.value = "";
  updateKeyHint();

  if (data.house_trial_enabled) {
    const left = Math.max(0, data.house_calls_total - data.house_calls_used);
    // iOS 原生壳上不能出现"去填自己的 key"这种措辞(等于引导用户绕开 IAP 直接付钱给第三方
    // AI 服务商，Apple 审核 3.1.1 实测判定过违规)，用完额度就只提示明天重置，不提兜底方案。
    const usedUpKey = isNativeApp() ? "settings.houseTrialUsedUpIos" : "settings.houseTrialUsedUp";
    houseTrialHint.textContent =
      left > 0
        ? t(isNativeApp() ? "settings.houseTrialLeftIos" : "settings.houseTrialLeft", { left, total: data.house_calls_total })
        : t(usedUpKey, { total: data.house_calls_total });
    houseTrialHint.classList.remove("hidden");
  } else {
    houseTrialHint.classList.add("hidden");
  }

  sheetsSyncBlock.classList.toggle("hidden", !data.is_owner);
  sheetsSyncToggle.checked = !!data.sheets_sync_enabled;
  loadNotionStatus();

  changePasswordLabel.textContent = data.has_password ? t("settings.changePassword") : t("settings.changePasswordUnset");
  newPasswordInput.value = "";
  changePasswordStatus.textContent = "";

  newUsernameInput.value = "";
  changeUsernameStatus.textContent = "";

  newEmailInput.value = data.email || "";
  changeEmailStatus.textContent = "";

  googleLinkStatus.textContent = data.has_google
    ? t("settings.googleLinkedStatus", { email: data.google_email })
    : t("settings.googleUnlinkedStatus");
  btnLinkGoogle.textContent = data.has_google ? t("settings.googleLinkBtnRelink") : t("settings.googleLinkBtn");

  appleLinkStatus.textContent = data.has_apple
    ? t("settings.appleLinkedStatus", { email: data.apple_email })
    : t("settings.appleUnlinkedStatus");
  btnLinkApple.textContent = data.has_apple ? t("settings.appleLinkBtnRelink") : t("settings.appleLinkBtn");
}

// ---------- Notion 同步(每个用户自己连接自己的工作区) ----------

async function loadNotionStatus() {
  try {
    const res = await apiFetch("/api/integrations");
    if (!res.ok) return;
    const list = await res.json();
    const conn = list.find((i) => i.provider === "notion");
    renderNotionStatus(conn || null);
  } catch (err) {
    // 面板已经用上次的状态渲染过了，这里失败不额外提示
  }
}

function renderNotionStatus(conn) {
  if (!conn) {
    notionSyncStatus.classList.add("hidden");
    notionTargetRow.classList.add("hidden");
    btnNotionConnect.classList.remove("hidden");
    btnNotionDisconnect.classList.add("hidden");
    return;
  }
  btnNotionConnect.classList.add("hidden");
  btnNotionDisconnect.classList.remove("hidden");
  notionSyncStatus.classList.remove("hidden");
  if (conn.target_label) {
    notionSyncStatus.textContent = t("settings.notionConnectedWithTarget", {
      workspace: conn.workspace_name || "", target: conn.target_label,
    });
    notionTargetRow.classList.add("hidden");
  } else {
    notionSyncStatus.textContent = t("settings.notionConnectedNoTarget", { workspace: conn.workspace_name || "" });
    loadNotionTargets();
  }
}

async function loadNotionTargets() {
  notionTargetRow.classList.remove("hidden");
  notionTargetSelect.innerHTML = `<option value="">${t("settings.notionTargetPlaceholder")}</option>`;
  try {
    const res = await apiFetch("/api/integrations/notion/targets");
    if (!res.ok) return;
    const pages = await res.json();
    pages.forEach((p) => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.title;
      notionTargetSelect.appendChild(opt);
    });
  } catch (err) {
    // 列表拉不到就留一个空的下拉框，用户可以重新打开设置面板重试
  }
}

notionTargetSelect.addEventListener("change", async () => {
  const targetId = notionTargetSelect.value;
  if (!targetId) return;
  const targetLabel = notionTargetSelect.options[notionTargetSelect.selectedIndex].textContent;
  try {
    const res = await apiFetch("/api/integrations/notion/target", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target_id: targetId, target_label: targetLabel }),
    });
    if (res.ok) loadNotionStatus();
  } catch (err) {
    // 静默失败，用户可以重新选一次
  }
});

btnNotionConnect.addEventListener("click", async () => {
  try {
    const res = await apiFetch("/api/integrations/notion/connect-init", { method: "POST" });
    if (!res.ok) throw new Error(await apiErrorText(res));
    const { nonce } = await res.json();
    startOAuthFlow(`/api/integrations/notion/authorize?nonce=${encodeURIComponent(nonce)}`);
  } catch (err) {
    alert(t("settings.notionConnectFailed", { message: err.message }));
  }
});

btnNotionDisconnect.addEventListener("click", async () => {
  if (!confirm(t("settings.notionDisconnectConfirm"))) return;
  try {
    await apiFetch("/api/integrations/notion", { method: "DELETE" });
  } catch (err) {
    // 忽略网络错误，下面无论如何都刷新一次状态
  }
  loadNotionStatus();
});

btnLinkGoogle.addEventListener("click", async () => {
  btnLinkGoogle.disabled = true;
  googleLinkStatus.textContent = t("settings.googleRedirecting");
  try {
    const res = await apiFetch("/api/auth/google/link-init", { method: "POST" });
    if (!res.ok) throw new Error(await apiErrorText(res));
    const data = await res.json();
    startOAuthFlow("/api/auth/google/login?link_nonce=" + encodeURIComponent(data.nonce));
  } catch (err) {
    googleLinkStatus.textContent = t("settings.googleLinkFailed", { message: err.message });
    btnLinkGoogle.disabled = false;
  }
});

btnChangeUsername.addEventListener("click", async () => {
  const newUsername = newUsernameInput.value.trim();
  if (!newUsername) return;
  btnChangeUsername.disabled = true;
  changeUsernameStatus.textContent = t("common.saving");
  try {
    const res = await apiFetch("/api/change-username", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_username: newUsername }),
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    const data = await res.json();
    newUsernameInput.value = "";
    changeUsernameStatus.textContent = t("common.saved");
    if (currentUser) currentUser.name = data.name;
    settingsUserLine.textContent = t("settings.userLine", {
      name: data.name,
      ownerTag: settingsDataCache && settingsDataCache.is_owner ? t("settings.ownerTag") : "",
    });
  } catch (err) {
    changeUsernameStatus.textContent = t("common.saveFailed", { message: err.message });
  } finally {
    btnChangeUsername.disabled = false;
  }
});

btnChangeEmail.addEventListener("click", async () => {
  const newEmail = newEmailInput.value.trim();
  if (!newEmail) return;
  btnChangeEmail.disabled = true;
  changeEmailStatus.textContent = t("common.saving");
  try {
    const res = await apiFetch("/api/change-email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_email: newEmail }),
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    changeEmailStatus.textContent = t("common.saved");
    if (settingsDataCache) settingsDataCache.email = newEmail;
  } catch (err) {
    changeEmailStatus.textContent = t("common.saveFailed", { message: err.message });
  } finally {
    btnChangeEmail.disabled = false;
  }
});

btnChangePassword.addEventListener("click", async () => {
  const newPassword = newPasswordInput.value;
  if (!newPassword) return;
  btnChangePassword.disabled = true;
  changePasswordStatus.textContent = t("common.saving");
  try {
    const res = await apiFetch("/api/change-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_password: newPassword }),
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    newPasswordInput.value = "";
    changePasswordStatus.textContent = t("common.saved");
    changePasswordLabel.textContent = t("settings.changePassword");
  } catch (err) {
    changePasswordStatus.textContent = t("common.saveFailed", { message: err.message });
  } finally {
    btnChangePassword.disabled = false;
  }
});

btnExportData.addEventListener("click", async () => {
  btnExportData.disabled = true;
  accountDataStatus.textContent = t("account.exporting");
  try {
    const res = await apiFetch("/api/account/export");
    if (!res.ok) throw new Error(await apiErrorText(res));
    const data = await res.json();
    const filename = `${(settingsDataCache && settingsDataCache.name) || "my"}-data-export.json`.replace(/[\\/:*?"<>|]/g, "_");
    const native = await saveTextFileForUser(filename, JSON.stringify(data, null, 2), "application/json");
    accountDataStatus.textContent = native ? savedToFilesMessage(filename) : t("account.exported");
  } catch (err) {
    accountDataStatus.textContent = t("account.exportFailed", { message: err.message });
  } finally {
    btnExportData.disabled = false;
  }
});

btnDeleteAccount.addEventListener("click", async () => {
  const step1 = confirm(t("account.deleteConfirm1"));
  if (!step1) return;
  const confirmWord = t("account.deleteConfirmWord");
  const step2 = prompt(t("account.deleteConfirmPrompt"));
  if ((step2 || "").trim().toLowerCase() !== confirmWord.toLowerCase()) return;

  btnDeleteAccount.disabled = true;
  accountDataStatus.textContent = t("account.deleting");
  try {
    const res = await apiFetch("/api/account", { method: "DELETE" });
    if (!res.ok) throw new Error(await apiErrorText(res));
    localStorage.removeItem("authToken");
    alert(t("account.deleted"));
    location.reload();
  } catch (err) {
    accountDataStatus.textContent = t("account.deleteFailed", { message: err.message });
    btnDeleteAccount.disabled = false;
  }
});

function updateKeyHint() {
  if (!settingsDataCache) return;
  aiApiKeyInput.value = "";
  const status = settingsDataCache.ai_key_status[aiProviderSelect.value] || {};
  aiKeyHint.textContent = status.has_key
    ? t("settings.apiKeyHintSet", { masked: status.masked })
    : t("settings.apiKeyHintUnset");
}

aiProviderSelect.addEventListener("change", updateKeyHint);

uiLanguageSelect.addEventListener("change", () => {
  aiRelayBlock.classList.toggle("hidden", uiLanguageSelect.value !== "zh");
});

// 设置面板拆成了几个分类子页面，但底层还是同一个 POST /api/settings，一次性把所有字段
// 提交上去——所以"语言与阅读"、"AI 服务商"、"同步"这三个子页面各有一个"保存"按钮，
// 点任意一个都会读取全部输入框当前的值（隐藏的 <select>/<input> 的 .value 照样能读到，
// 不受外层容器 display:none 影响），不会漏保存其他分类里已经改过的内容。
async function saveAllSettings(triggerBtn, statusEl) {
  triggerBtn.disabled = true;
  statusEl.textContent = t("common.saving");
  const newUiLanguage = uiLanguageSelect.value;
  try {
    const res = await apiFetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ai_provider: aiProviderSelect.value,
        ai_api_key: aiApiKeyInput.value.trim(),
        sheets_sync_enabled: sheetsSyncToggle.checked,
        ui_language: newUiLanguage,
        explain_language: explainLanguageSelect.value,
        ai_relay_base_url: aiRelayUrlInput.value.trim(),
        ai_relay_model: aiRelayModelInput.value.trim(),
        immersion_target_language: immersionTargetLanguageSelect.value,
        immersion_source_priority:
          document.querySelector('.settingsOptions[data-setting="immersionSourcePriority"] button.active')?.dataset.value || "vocab",
        immersion_exclude_proper_nouns: immersionExcludeProperNounsToggle.checked,
      }),
    });
    if (!res.ok) throw new Error(await apiErrorText(res));
    if (newUiLanguage !== currentUiLanguage) {
      // 界面语言变了：已经渲染到页面上的动态内容(历史记录空状态、文档列表标签等)
      // 不会跟着 applyI18n() 自动重译，最简单可靠的办法是刷新页面，让整个初始化流程
      // 用新语言重新走一遍，而不是挨个去补一堆"语言切换时重渲染"的特殊逻辑。
      localStorage.setItem("uiLanguage", newUiLanguage);
      maybeShowRelayHint(newUiLanguage);
      location.reload();
      return;
    }
    await loadSettingsIntoPanel();
    statusEl.textContent = t("common.saved");
  } catch (err) {
    statusEl.textContent = t("common.saveFailed", { message: err.message });
  } finally {
    triggerBtn.disabled = false;
  }
}

document.querySelectorAll(".settingsSaveBtn").forEach((btn) => {
  const statusEl = btn.closest(".settingsSection").querySelector(".settingsSaveStatus");
  btn.addEventListener("click", () => saveAllSettings(btn, statusEl));
});

btnLogout.addEventListener("click", async () => {
  try {
    await apiFetch("/api/logout", { method: "POST" });
  } catch (err) {
    // 服务端撤销失败也没关系，本地照样清掉登录状态
  }
  localStorage.removeItem("authToken");
  location.reload();
});

// ---------- 首次访问的导航栏新手引导 ----------

const NAV_TOUR_SEEN_KEY = "navTourSeen";
const NAV_TOUR_STEPS = [
  { target: "btnRecommend", textKey: "navTour.recommend" },
  { target: "btnDocManager", textKey: "navTour.docManager" },
  { target: "btnNavMore", textKey: "navTour.more" },
];
let navTourIndex = 0;
const navTourBackdrop = document.getElementById("navTourBackdrop");
const navTourTooltip = document.getElementById("navTourTooltip");
const navTourText = document.getElementById("navTourText");
const navTourStepLabel = document.getElementById("navTourStep");
const navTourNext = document.getElementById("navTourNext");
const navTourSkip = document.getElementById("navTourSkip");

function clearNavTourHighlight() {
  document.querySelectorAll(".navTour-highlight").forEach((el) => el.classList.remove("navTour-highlight"));
}

function positionNavTour(targetEl) {
  const rect = targetEl.getBoundingClientRect();
  const isMobile = window.innerWidth <= 860;
  navTourTooltip.style.top = "";
  navTourTooltip.style.bottom = "";
  navTourTooltip.style.left = "";
  if (isMobile) {
    navTourTooltip.style.bottom = `${window.innerHeight - rect.top + 12}px`;
    const left = Math.max(12, Math.min(rect.left + rect.width / 2 - 130, window.innerWidth - 260 - 12));
    navTourTooltip.style.left = `${left}px`;
  } else {
    const top = Math.max(12, Math.min(rect.top + rect.height / 2 - 40, window.innerHeight - 140));
    navTourTooltip.style.top = `${top}px`;
    // 侧边栏窄的屏幕上 rect.right + 12 可能已经超出视口了，夹一下不让气泡被截断/跑出屏幕外
    const left = Math.min(rect.right + 12, window.innerWidth - 260 - 12);
    navTourTooltip.style.left = `${left}px`;
  }
}

function showNavTourStep(i) {
  clearNavTourHighlight();
  const step = NAV_TOUR_STEPS[i];
  const targetEl = document.getElementById(step.target);
  if (!targetEl || targetEl.classList.contains("hidden")) {
    if (i + 1 < NAV_TOUR_STEPS.length) showNavTourStep(i + 1);
    else finishNavTour();
    return;
  }
  targetEl.classList.add("navTour-highlight");
  navTourText.textContent = t(step.textKey);
  navTourStepLabel.textContent = `${i + 1} / ${NAV_TOUR_STEPS.length}`;
  navTourNext.textContent = i === NAV_TOUR_STEPS.length - 1 ? t("navTour.done") : t("navTour.next");
  positionNavTour(targetEl);
  navTourBackdrop.classList.remove("hidden");
  navTourTooltip.classList.remove("hidden");
}

function finishNavTour() {
  clearNavTourHighlight();
  navTourBackdrop.classList.add("hidden");
  navTourTooltip.classList.add("hidden");
  localStorage.setItem(NAV_TOUR_SEEN_KEY, "1");
}

function startNavTour() {
  if (localStorage.getItem(NAV_TOUR_SEEN_KEY)) return;
  navTourIndex = 0;
  showNavTourStep(navTourIndex);
}

navTourNext.addEventListener("click", () => {
  navTourIndex++;
  if (navTourIndex >= NAV_TOUR_STEPS.length) finishNavTour();
  else showNavTourStep(navTourIndex);
});
navTourSkip.addEventListener("click", finishNavTour);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !navTourTooltip.classList.contains("hidden")) finishNavTour();
});
window.addEventListener("resize", () => {
  if (navTourTooltip.classList.contains("hidden")) return;
  const targetEl = document.getElementById(NAV_TOUR_STEPS[navTourIndex].target);
  if (targetEl) positionNavTour(targetEl);
});

// ---------- 登录 / 注册(用户名密码 或 Google) ----------

async function checkToken(token) {
  try {
    const res = await fetch(API_BASE + "/api/me", {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    return null;
  }
}

async function initApp() {
  await loadKnownWords();
  refreshDocuments();
  loadUsage();
  loadStats();
  scheduleReviewReminders();
  initIAP().then(loadEntitlement);
}

async function enterApp(token, me) {
  authToken = token;
  localStorage.setItem("authToken", token);
  currentUser = me;
  btnAdminStats.classList.toggle("hidden", !me.is_owner);
  if (me.ui_language && me.ui_language !== currentUiLanguage) await loadI18n(me.ui_language);
  loginOverlay.classList.add("hidden");
  initApp();
}

// 处理 Google/Apple OAuth 跳回来带的 "token=...&google_linked=1" 这种 hash 片段。
// 网页版是页面加载时从 location.hash 里读；原生壳里是从 appUrlOpen 的自定义 URL scheme
// 里读，两边内容格式一样，共用这一个函数。返回 true 表示确实处理了一个登录/关联。
async function finishOAuthCallback(hash) {
  const hashMatch = hash.match(/token=([^&]+)/);
  if (!hashMatch) return false;
  const token = decodeURIComponent(hashMatch[1]);
  const me = await checkToken(token);
  if (!me) return false;
  await enterApp(token, me);
  if (/(^|&)google_linked=1/.test(hash)) {
    alert(t("settings.googleLinkSuccess"));
    btnAccountSettings.click();
  } else if (/(^|&)apple_linked=1/.test(hash)) {
    alert(t("settings.appleLinkSuccess"));
    btnAccountSettings.click();
  } else if (/(^|&)notion_connected=1/.test(hash)) {
    // btnAccountSettings 的点击处理里已经会调 loadSettingsIntoPanel() -> loadNotionStatus()，
    // 这里不用再显式调一次，不然两次并发请求会把目标页面下拉框的选项渲染重复。
    btnAccountSettings.click();
  } else {
    startNavTour();
  }
  return true;
}

// 只有原生壳(Capacitor)里才会触发：系统浏览器里的 Google/Apple 登录成功后，后端跳转
// 到 com.contextia.app://oauth-callback#token=...，操作系统把这个 deep link 转给 App，
// appUrlOpen 事件里的 url 就是完整的这个自定义 scheme 地址。
if (isNativeApp() && window.Capacitor.Plugins && window.Capacitor.Plugins.App) {
  window.Capacitor.Plugins.App.addListener("appUrlOpen", async (data) => {
    const hashIndex = (data.url || "").indexOf("#");
    if (hashIndex === -1) return;
    if (window.Capacitor.Plugins.Browser) window.Capacitor.Plugins.Browser.close().catch(() => {});
    await finishOAuthCallback(data.url.slice(hashIndex + 1));
  });
}

function showWelcomeModal(data) {
  welcomeBody.textContent = t("welcome.body");
  if (data.house_trial_enabled) {
    welcomeHouseTrialLine.textContent = t(isNativeApp() ? "welcome.houseTrialLineIos" : "welcome.houseTrialLine", { count: data.house_calls_total });
    welcomeHouseTrialLine.classList.remove("hidden");
  } else {
    welcomeHouseTrialLine.classList.add("hidden");
  }
  welcomeModalOverlay.classList.remove("hidden");
}

btnWelcomeClose.addEventListener("click", () => {
  welcomeModalOverlay.classList.add("hidden");
  startNavTour();
});

btnLoginSubmit.addEventListener("click", async () => {
  const username = loginUsernameInput.value.trim();
  const password = loginPasswordInput.value;
  if (!username || !password) return;
  btnLoginSubmit.disabled = true;
  btnRegisterSubmit.disabled = true;
  loginError.classList.add("hidden");
  try {
    const res = await fetch(API_BASE + "/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, turnstile_token: turnstileToken }),
      cache: "no-store",
    });
    if (!res.ok) {
      throw new Error((await apiErrorText(res)) || t("login.credentialsWrong"));
    }
    const data = await res.json();
    await enterApp(data.token, data);
    startNavTour();
  } catch (err) {
    loginError.textContent = err.message;
    loginError.classList.remove("hidden");
    resetTurnstile();
  } finally {
    btnLoginSubmit.disabled = false;
    btnRegisterSubmit.disabled = false;
  }
});

btnRegisterSubmit.addEventListener("click", async () => {
  const username = loginUsernameInput.value.trim();
  const password = loginPasswordInput.value;
  const email = regEmailInput.value.trim();
  if (!username || !password) {
    loginError.textContent = t("login.fieldsRequired");
    loginError.classList.remove("hidden");
    return;
  }
  btnLoginSubmit.disabled = true;
  btnRegisterSubmit.disabled = true;
  loginError.classList.add("hidden");
  try {
    const res = await fetch(API_BASE + "/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, email, turnstile_token: turnstileToken, ui_language: currentUiLanguage }),
      cache: "no-store",
    });
    if (!res.ok) {
      throw new Error(await apiErrorText(res));
    }
    const data = await res.json();
    await enterApp(data.token, data);
    showWelcomeModal(data);
  } catch (err) {
    loginError.textContent = t("login.registerFailed", { message: err.message });
    loginError.classList.remove("hidden");
    resetTurnstile();
  } finally {
    btnLoginSubmit.disabled = false;
    btnRegisterSubmit.disabled = false;
  }
});

loginPasswordInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") btnLoginSubmit.click();
});

btnGoogleLogin.addEventListener("click", () => {
  startOAuthFlow("/api/auth/google/login");
});

btnAppleLogin.addEventListener("click", () => {
  startOAuthFlow("/api/auth/apple/login");
});

btnLinkApple.addEventListener("click", async () => {
  btnLinkApple.disabled = true;
  appleLinkStatus.textContent = t("settings.appleRedirecting");
  try {
    const res = await apiFetch("/api/auth/apple/link-init", { method: "POST" });
    if (!res.ok) throw new Error(await apiErrorText(res));
    const data = await res.json();
    startOAuthFlow("/api/auth/apple/login?link_nonce=" + encodeURIComponent(data.nonce));
  } catch (err) {
    appleLinkStatus.textContent = t("settings.appleLinkFailed", { message: err.message });
    btnLinkApple.disabled = false;
  }
});

(async () => {
  hideProEntryForNativeIfNoIAP();
  // iOS 原生壳里整块隐藏"填自己的 AI key / 中转站"——这等于给用户一条绕开 IAP 直接付钱给第三方
  // AI 服务商的通道，Apple 3.1.1 审核判定过违规；网页版不受约束，继续保留。
  document.body.classList.toggle("nativeNoBYOK", isNativeApp());
  await loadI18n(currentUiLanguage);
  fixLegalLinksForNative();

  // 密码找回邮件里的链接带着 ?reset_token=...，不管当前设备有没有登录态，
  // 都优先弹这个设新密码的表单，不能直接把人送进正在登录的账号里。
  const resetToken = new URLSearchParams(location.search).get("reset_token");
  if (resetToken) {
    pendingResetToken = resetToken;
    history.replaceState(null, "", location.pathname);
    loginOverlay.classList.remove("hidden");
    showLoginView("reset");
    resetPasswordInput.focus();
    return;
  }

  // Google/Apple 登录或关联跳回来的时候，token 会带在地址栏的 #token=... 里(网页版专属；
  // 原生壳里走的是 appUrlOpen 那条路径，见上面 finishOAuthCallback 旁边的监听器)
  if (location.hash) {
    const hash = location.hash;
    history.replaceState(null, "", location.pathname + location.search);
    if (await finishOAuthCallback(hash)) return;
  }

  if (authToken) {
    const me = await checkToken(authToken);
    if (me) {
      currentUser = me;
      btnAdminStats.classList.toggle("hidden", !me.is_owner);
      if (me.ui_language && me.ui_language !== currentUiLanguage) await loadI18n(me.ui_language);
      initApp();
      startNavTour();
      return;
    }
    localStorage.removeItem("authToken");
    authToken = "";
  }

  function showLoginScreen() {
    showLoginView("form");
    loginOverlay.classList.remove("hidden");
    loginUsernameInput.focus();
    initTurnstile();
    setupAppleSignInButton();
  }

  // 匿名访问、还没登录过的情况下，第一次打开才弹语言选择；选过一次之后
  // (哪怕换了语言) 就不再弹，直接进登录页。
  if (!localStorage.getItem(LANGUAGE_PICKED_KEY)) {
    showLanguagePicker(showLoginScreen);
  } else {
    showLoginScreen();
  }
})();
