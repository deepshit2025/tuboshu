import path from 'path'
import { app } from 'electron'
import {initDatabase} from './store/database.js'
import tbsDbManager from './store/tbsDbManager.js'
import windowManager from './windowManager.js'
import trayManager from'./trayManager.js'
import shortcutManager from './shortcut/shortcutManager.js'
import contextManager from "./context/contextManager.js"
import AutoLaunch from "./utility/autoLaunch.js"
import browserEnv from './disguise/browserEnv.js'
import dataSync from './utility/dataSync.js'

// 便携版必须在 browserEnv 初始化前设置 userData，否则 identity.json 会落到默认 %APPDATA%
if(process.env.PORTABLE_EXECUTABLE_DIR){
  app.setPath('userData', path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'tuboshu-user-data'))
}

// 引擎级 User-Agent：必须在 app ready 前设置，确保页面 navigator.userAgent 与伪装身份一致
const globalUA = browserEnv.getHeaders()['user-agent'];
if (globalUA) app.userAgentFallback = globalUA;

// app.disableHardwareAcceleration();
//app.commandLine.appendSwitch('disable-gpu');
//app.commandLine.appendSwitch('disable-webrtc');
app.commandLine.appendSwitch('disable-software-rasterizer');
app.commandLine.appendSwitch('ignore-certificate-errors');

app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled')
app.commandLine.appendSwitch('disable-features', 'IsolateOrigins,site-per-process')

app.isQuitting = false;
app.isMac = (process.platform === 'darwin');
app.singleLock = app.requestSingleInstanceLock();

app.whenReady().then(async () => {
  if (!app.singleLock) return app.quit();

  // 先初始化数据库
  await initDatabase(path.join(app.getPath('userData'), 'tuboshu.db'))
  await tbsDbManager.init()

  // 先执行上次未完成的磁盘清理：此时尚未创建任何站点视图，缓存文件不会被占用
  await dataSync.processPendingCleanup().catch(error => {
    console.error('[clearCache] 启动缓存清理失败:', error);
  });

  windowManager.createWindow();
  trayManager.createTray();
  shortcutManager.initShortcuts();
  contextManager.createContextMenu();
  AutoLaunch.initAutoLaunch();

  // 异步清理已删除站点遗留的分区目录，不阻塞启动
  dataSync.purgeOrphanPartitions().catch(error => {
    console.error('[clearCache] 启动遗留分区清理失败:', error);
  });
})


app.on('before-quit', () => {
  app.isQuitting = true;
  const win = windowManager.getWindow();
  if (win && !win.isDestroyed()) {
    win.close();
  }
});
app.on('will-quit', () => {
  shortcutManager.unregisterAll();
  trayManager.destroyTray();
})

app.on('window-all-closed', () => {
  if (app.isMac) app.dock.hide();
  else app.quit();
})

app.on('activate', () => {
  if (!windowManager.getWindow()) {
    windowManager.createWindow();
  }else{
    windowManager.getWindow().show();
  }
})


app.on('second-instance', () => {
  windowManager.getWindow()?.show();
})

app.on('render-process-gone', (event, webContents, details) => {
  if (details.reason === 'crashed') {
    windowManager.getMenuView().webContents.reload();
  }
});

// 添加进程异常处理
process.on('unhandledRejection', (error) => {
  console.error('未处理的Promise拒绝:', error)
})

process.on('uncaughtException', (err) => {
  console.error('主进程崩溃:', err);
});