const { contextBridge, ipcRenderer, webFrame } = require('electron');

// ── 1. 从 --params 读取浏览器身份数据（解析失败时降级为空对象，避免 preload 崩溃）──
let context = {};
const paramEntry = process.argv.find(item => item.startsWith('--params='));
if (paramEntry) {
  try {
    context = JSON.parse(paramEntry.substring(paramEntry.indexOf('=') + 1));
  } catch {
    context = {};
  }
}
const navData = context.fingerprint?.navigator || context;

// ── 2. 在 Node.js 侧预计算所有需要的数据 ──
const ua = navData.userAgent || '';
const platform = navData.platform || '';
const vendor = navData.vendor || 'Google Inc.';
const language = navData.language || 'zh-CN';
const languages = navData.languages || ['zh-CN', 'zh'];
const hwConcurrency = navData.hardwareConcurrency ?? 8;
const deviceMemory = navData.deviceMemory ?? 8;
const pluginsData = navData.plugins || [];

// 从 UA 中提取 Chrome 版本号
const chromeVerMatch = ua.match(/Chrome\/([\d.]+)/);
const chromeVersion = chromeVerMatch ? chromeVerMatch[1] : '138.0.7204.185';
const chromeMajor = chromeVersion.split('.')[0];

// userAgentData 由 browserEnv 生成并整体传递（含 brands/fullVersionList/高熵字段），缺失时兜底
const userAgentData = navData.userAgentData || {};
const uadBrands = userAgentData.brands || [
  { brand: 'Not/A?Brand', version: '8' },
  { brand: 'Chromium', version: chromeMajor },
  { brand: 'Google Chrome', version: chromeMajor },
];
const uadFullVersionList = userAgentData.fullVersionList || uadBrands.map(b => ({
  brand: b.brand,
  version: b.brand === 'Chromium' || b.brand === 'Google Chrome' ? chromeVersion : '99',
}));
const uadPlatform = userAgentData.platform || 'Windows';
const uadMobile = userAgentData.mobile ?? false;
// 空串（Linux 的高熵值）需保留，故用 ?? 仅对 null/undefined 兜底
const uadPlatformVersion = userAgentData.platformVersion ?? '10.0.0';
const uadArchitecture = userAgentData.architecture || 'x86';
const uadBitness = userAgentData.bitness || '64';
const uadWow64 = userAgentData.wow64 ?? false;

// ── 3. 构造注入代码（只用纯值，不内嵌正则） ──
function buildMainWorldScript() {
  // JSON.stringify 处理所有值，避免转义问题
  const data = {
    platform,
    vendor,
    language,
    languages,
    hwConcurrency,
    deviceMemory,
    pluginsData,
    uadBrands,
    uadPlatform,
    uadMobile,
    uadPlatformVersion,
    uadArchitecture,
    uadBitness,
    uadWow64,
    uadFullVersionList,
    chromeVersion,
  };
  const json = JSON.stringify(data);

  return `
(function() {
  'use strict';

  var D = ${json};

  // ═══════════════════════════════════════════
  // 1. navigator 基础属性（逐个尝试定义，跳过 non-configurable 的属性）
  // ═══════════════════════════════════════════
  (function() {
    var props = {
      language:            { get: function() { return D.language; }, configurable: true },
      languages:           { get: function() { return D.languages.slice(); }, configurable: true },
      hardwareConcurrency: { get: function() { return D.hwConcurrency; }, configurable: true },
      deviceMemory:        { get: function() { return D.deviceMemory; }, configurable: true },
      maxTouchPoints:      { get: function() { return 0; }, configurable: true },
      webdriver:           { get: function() { return false; }, configurable: true },
      pdfViewerEnabled:    { get: function() { return true; }, configurable: true },
    };
    // 真实 Chrome 的这些属性位于 Navigator.prototype，定义到实例会被检测为 own property
    var host = Object.getPrototypeOf(navigator);
    Object.keys(props).forEach(function(k) {
      try {
        var desc = Object.getOwnPropertyDescriptor(host, k);
        if (desc && desc.configurable) {
          Object.defineProperty(host, k, props[k]);
        } else {
          Object.defineProperty(navigator, k, props[k]);
        }
      } catch(e) {}
    });
  })();

  // ═══════════════════════════════════════════
  // 2. navigator.userAgentData
  // 与真实 Chrome 一致：属性在原型上、无 getBrands、toStringTag 为 NavigatorUAData
  // 注意：formFactors 是 Chrome 139+ 的能力，134~138 不返回
  // ═══════════════════════════════════════════
  try {
    function NavigatorUAData() {}
    Object.defineProperty(NavigatorUAData.prototype, 'brands', {
      get: function() { return D.uadBrands; }, configurable: true
    });
    Object.defineProperty(NavigatorUAData.prototype, 'mobile', {
      get: function() { return D.uadMobile; }, configurable: true
    });
    Object.defineProperty(NavigatorUAData.prototype, 'platform', {
      get: function() { return D.uadPlatform; }, configurable: true
    });
    NavigatorUAData.prototype.getHighEntropyValues = function(hints) {
      // 规范要求 brands/mobile/platform 无条件返回
      var result = {
        brands: D.uadBrands,
        mobile: D.uadMobile,
        platform: D.uadPlatform
      };
      if (hints.indexOf('fullVersionList') !== -1) result.fullVersionList = D.uadFullVersionList;
      if (hints.indexOf('platformVersion') !== -1) result.platformVersion = D.uadPlatformVersion;
      if (hints.indexOf('architecture') !== -1) result.architecture = D.uadArchitecture;
      if (hints.indexOf('model') !== -1) result.model = '';
      if (hints.indexOf('bitness') !== -1) result.bitness = D.uadBitness;
      if (hints.indexOf('uaFullVersion') !== -1) result.uaFullVersion = D.chromeVersion;
      if (hints.indexOf('wow64') !== -1) result.wow64 = D.uadWow64;
      return Promise.resolve(result);
    };
    NavigatorUAData.prototype.toJSON = function() {
      return { brands: D.uadBrands, mobile: D.uadMobile, platform: D.uadPlatform };
    };
    Object.defineProperty(NavigatorUAData.prototype, Symbol.toStringTag, {
      value: 'NavigatorUAData', configurable: true
    });

    var uad = new NavigatorUAData();
    // 真实属性位于 Navigator.prototype；不可配置时回退到实例
    var uadHost = Object.getPrototypeOf(navigator);
    var uadDesc = Object.getOwnPropertyDescriptor(uadHost, 'userAgentData');
    if (!uadDesc || uadDesc.configurable) {
      Object.defineProperty(uadHost, 'userAgentData', {
        get: function() { return uad; }, configurable: true
      });
    } else {
      Object.defineProperty(navigator, 'userAgentData', {
        get: function() { return uad; }, configurable: true
      });
    }
  } catch(e) {}

  // ═══════════════════════════════════════════
  // 3. navigator.plugins / navigator.mimeTypes
  // Electron 138 原生值已与 Chrome 一致（5 个 PDF 插件、2 个 mimeTypes），无需覆盖
  // ═══════════════════════════════════════════

  // ═══════════════════════════════════════════
  // 4. navigator.connection（保留原生事件系统，仅覆写字段值）
  // ═══════════════════════════════════════════
  try {
    if (navigator.connection) {
      var c = navigator.connection;
      Object.defineProperty(c, 'effectiveType', { get: function() { return '4g'; }, configurable: true });
      Object.defineProperty(c, 'downlink', { get: function() { return 10; }, configurable: true });
      Object.defineProperty(c, 'rtt', { get: function() { return 50; }, configurable: true });
    }
  } catch(e) {}

  // ═══════════════════════════════════════════
  // 5. navigator.mediaCapabilities
  // ═══════════════════════════════════════════
  try {
    if (navigator.mediaCapabilities) {
      navigator.mediaCapabilities.decodingInfo = function(config) {
        return Promise.resolve({
          supported: true,
          smooth: true,
          powerEfficient: true,
          keySystemAccess: null
        });
      };
      navigator.mediaCapabilities.encodingInfo = function(config) {
        return Promise.resolve({
          supported: true,
          smooth: true,
          powerEfficient: true
        });
      };
    }
  } catch(e) {}

  // ═══════════════════════════════════════════
  // 6. navigator.permissions.query（与 geolocation 伪装保持一致）
  // ═══════════════════════════════════════════
  try {
    if (navigator.permissions) {
      navigator.permissions.query = function(desc) {
        var state = desc && desc.name === 'geolocation' ? 'granted' : 'prompt';
        return Promise.resolve({ state: state, onchange: null });
      };
    }
  } catch(e) {}

  // ═══════════════════════════════════════════
  // 7. navigator.geolocation
  // 基于 hostname 的稳定扰动：同一站点坐标一致、不同站点有微小差异
  // ═══════════════════════════════════════════
  try {
    if (navigator.geolocation) {
      var h = 0;
      var hn = location.hostname || '';
      for (var hi = 0; hi < hn.length; hi++) h = (h * 31 + hn.charCodeAt(hi)) | 0;
      var hu = h >>> 0;
      var pos = {
        coords: {
          latitude: 39.9042 + (hu % 1000) / 100000,
          longitude: 116.4074 + ((hu >>> 10) % 1000) / 100000,
          accuracy: 60 + ((hu >>> 20) % 40),
          altitude: null,
          altitudeAccuracy: null,
          heading: null,
          speed: null
        },
        timestamp: 0
      };
      var watchers = {};
      function fire(success) {
        pos.timestamp = Date.now();
        if (success) setTimeout(function() { success(pos); }, 5);
      }
      navigator.geolocation.getCurrentPosition = function(success) { fire(success); };
      navigator.geolocation.watchPosition = function(success) {
        var id = (Math.floor(Math.random() * 1e9) + 1);
        fire(success);
        watchers[id] = setInterval(function() { fire(success); }, 5000);
        return id;
      };
      navigator.geolocation.clearWatch = function(id) {
        if (watchers[id]) { clearInterval(watchers[id]); delete watchers[id]; }
      };
    }
  } catch(e) {}

  // ═══════════════════════════════════════════
  // 8. window.chrome 对象（与真实 Chrome 一致：仅 loadTimes/csi/app）
  // 真实 Chrome 普通页面没有 chrome.runtime/webstore/storage/extension/i18n/sidePanel
  // ═══════════════════════════════════════════
  try {
    if (typeof window.chrome === 'undefined') window.chrome = {};
    var c = window.chrome;

    if (!c.app) c.app = {};
    c.app.isInstalled = false;
    c.app.getDetails = function() { return null; };
    c.app.getIsInstalled = function() { return false; };
    c.app.installState = function(cb) { if (typeof cb === 'function') cb('not_installed'); };
    c.app.runningState = function() { return 'cannot_run'; };
    c.app.InstallState = { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' };
    c.app.RunningState = { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' };

    if (!c.csi) c.csi = function() {
      return { onloadT: Date.now(), startE: Date.now(), pageT: Date.now(), tran: 15 };
    };
    if (!c.loadTimes) c.loadTimes = function() {
      return {
        requestTime: 0, startLoadTime: Date.now(), commitLoadTime: Date.now(),
        finishDocumentLoadTime: Date.now(), finishLoadTime: Date.now(), firstPaintTime: Date.now(),
        wasFetchedViaSpdy: true, wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2',
        wasAlternateProtocolAvailable: false, connectionInfo: 'http/2'
      };
    };
  } catch(e) {}

  // ═══════════════════════════════════════════
  // 9. Intl.DateTimeFormat 时区
  // ═══════════════════════════════════════════
  try {
    var OrigResolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
    Intl.DateTimeFormat.prototype.resolvedOptions = function() {
      var result = OrigResolvedOptions.call(this);
      result.timeZone = 'Asia/Shanghai';
      return result;
    };
  } catch(e) {}

  // ═══════════════════════════════════════════
  // 10. 清理可能的自动化痕迹
  // ═══════════════════════════════════════════
  try {
    if (document.__webdriver_script_fn) delete document.__webdriver_script_fn;
    if (document.__selenium_unwrap) delete document.__selenium_unwrap;
    if (document.__driver_evaluate) delete document.__driver_evaluate;
    if (document.__webdriver_evaluate) delete document.__webdriver_evaluate;
  } catch(e) {}
})();
`;
}

// ── 4. 注入到 MAIN world ──
(async () => {
  const script = buildMainWorldScript();
  await webFrame.executeJavaScript(script);
})();

// ── 5. 应用层 IPC 接口（不参与伪装） ──
contextBridge.exposeInMainWorld('myApi', {
  refreshSelf: () => ipcRenderer.invoke('refresh:self')
});

ipcRenderer.on('open:window', (event, url) => {
  window.location.href = url;
});

window.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const selectionText = window.getSelection().toString().trim();
  const data = { x: e.clientX, y: e.clientY };
  if (selectionText) {
    ipcRenderer.send('copy:text', selectionText)
    ipcRenderer.send("popup:contextMenu", Object.assign(data, { status: 3 }))
    return;
  }

  const isInputElement = ['INPUT', 'TEXTAREA'].includes(e.target.tagName);
  const isContentEditable = e.target.isContentEditable;
  if (isInputElement || isContentEditable) {
    ipcRenderer.send("popup:contextMenu", Object.assign(data, { status: 5 }))
    return;
  }

  ipcRenderer.send("popup:contextMenu", Object.assign(data, { status: 1 }))
});

window.addEventListener('keydown', (event) => {
  const isInputElement = ['INPUT', 'TEXTAREA'].includes(event.target.tagName);
  const isContentEditable = event.target.isContentEditable;

  const hasInputContent = isInputElement && event.target.value.trim() !== '';
  const hasEditableContent = isContentEditable && event.target.innerText.trim() !== '';
  if (hasInputContent || hasEditableContent) {
    return;
  }

  if (event.key === "ArrowLeft") {
    ipcRenderer.send('history:goBack')
  } else if (event.key === "ArrowRight") {
    ipcRenderer.send('history:goForward')
  }
});

document.addEventListener('wheel', async (event) => {
  if (event.ctrlKey || event.metaKey) {
    const isZoomOpen = await ipcRenderer.invoke("handle:zoom");
    if (isZoomOpen) {
      event.preventDefault();
      const delta = event.deltaY;
      ipcRenderer.send('zoom:wheel', delta);
    }
  }
}, { passive: false });

document.addEventListener('fullscreenchange', async () => {
  if (document.fullscreenElement) {
    await ipcRenderer.invoke('handle:menu', true)
  } else {
    await ipcRenderer.invoke('handle:menu', false)
  }
});
