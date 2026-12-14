import { app, BrowserWindow, Menu } from 'electron';
// 静态 import 使 Vite 将其打包进 bundle（forge Vite 插件的 ignore 会排除 node_modules，运行时无法 require）
import started from 'electron-squirrel-startup';
import {
  ensureLoopbackNoProxy,
  installCrashHandlers,
  setupSystemCertificates,
} from './lifecycle';
import { startHost, type HostHandle } from './host';
import { setupMarketRuntime } from './runtime';
import { createMainWindow } from './windows';
import { createTray, destroyTray } from './tray';
import { setupNotifications } from './notifications';

// 处理 Squirrel.Windows 安装/卸载时的快捷方式创建/删除（必须在 main 入口最前）
if (started) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let host: HostHandle | null = null;
let isQuitting = false;

// ── 1. 单实例锁（最前，失败即退）─────────────────────────────
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // ── 2. 启动前安全设置（whenReady 前）───────────────────────
  setupSystemCertificates();
  ensureLoopbackNoProxy();
  installCrashHandlers();

  // ── 3. 主流程 ─────────────────────────────────────────────
  void app.whenReady().then(async () => {
    // Windows 原生通知需要 AppUserModelID
    app.setAppUserModelId('com.fellow99.dsh.desktop');

    // 去掉 Electron 默认菜单栏（frame:true 下 Windows 会显示默认菜单；同时解除其对 F11 的占用）
    Menu.setApplicationMenu(null);

    // 包操作运行时引导：dsh shim + PATH 注入（供 dsh-market 安装/删除插件；开发/打包均生效）
    setupMarketRuntime();

    // 启动 dsh Host（脚手架阶段未接入，返回 null；主进程显示兜底页）
    host = await startHost();

    // 就绪后建窗：loadURL(localhost) 或兜底页
    mainWindow = await createMainWindow(host?.url ?? null, host?.cookie);

    // 托盘：MVP 独立能力（不依赖 host），始终创建，保证后台驻留与退出通道
    createTray(mainWindow);

    // 通知：依赖 host.ctx
    if (host) {
      if (host) {
        setupNotifications({ on: (name: string, listener: (...args: unknown[]) => void) => host!.events.on(name, (...args) => listener(...args)) } as unknown as Parameters<typeof setupNotifications>[0]);
      }
    }

    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = await createMainWindow(host?.url ?? null, host?.cookie);
      }
    });
  });

  // ── 4. 生命周期 ───────────────────────────────────────────
  // 关窗即退出：所有窗口关闭后退出（触发 before-quit 优雅关闭后端）
  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', (event) => {
    if (isQuitting) return; // 二次 quit 放行（优雅关闭完成后的真正退出）
    event.preventDefault();
    isQuitting = true;
    // 优雅关闭：dispose dsh 插件树（ProcessShutdown.shutdown），完成后退出
    void Promise.resolve(host?.shutdown()).finally(() => {
      destroyTray();
      app.quit();
    });
  });
}
