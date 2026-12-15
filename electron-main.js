/**
 * Electron 主进程 —— 纯离线桌面音乐播放器
 * 加载本地 public/ 页面，不访问外网；局域网同步为预留模块，默认不启动。
 */
import { app, BrowserWindow, ipcMain, Menu, globalShortcut, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as lan from './lan-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 便携模式：数据（曲库/封面/歌词/界面状态）放在程序主文件夹内，不写系统 AppData。
// 打包态取 exe 同级目录；源码态取工程目录同级；从 GitHub 克隆 `electron .` 运行也跟随程序目录。
const DATA_DIR = 'Starry Night';
const portableRoot = app.isPackaged
  ? path.join(path.dirname(process.execPath), DATA_DIR)
  : path.join(__dirname, DATA_DIR);
// 旧版数据目录（历史遗留，仅用于一次性迁移，迁完即弃）
const LEGACY_ROOT = path.join(app.getPath('appData'), '旋律本地版');
app.setPath('userData', portableRoot);

// 首次在便携目录启动：把旧 AppData 目录整体迁过来（含 Local Storage 状态与 library）
function migrateLegacyData() {
  try {
    if (!fs.existsSync(LEGACY_ROOT)) return;
    if (fs.existsSync(portableRoot)) return;
    fs.mkdirSync(portableRoot, { recursive: true });
    fs.cpSync(LEGACY_ROOT, portableRoot, { recursive: true, force: true });
  } catch { /* 异常目录在受控迁移步骤里单独处理 */ }
}

// 混合显卡（RTX 4060 独显 + AMD 610M 核显）：强制走独显做合成/视频解码，避免落在弱核显上软解卡顿
app.commandLine.appendSwitch('force_high_performance_gpu');

let mainWindow = null;

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 1000,
    minHeight: 600,
    backgroundColor: '#0b0d12',
    title: 'Starry Night',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.cjs')
    }
  });

  // 去掉默认菜单栏，界面更干净
  Menu.setApplicationMenu(null);

  // 软件内部独立储存栏：把导入的歌曲复制进 userData/library，稳定不怕原文件挪动
  const libDir = () => path.join(app.getPath('userData'), 'library');

  // 暴露数据根目录，供渲染层做旧路径→便携路径的一次性重写
  ipcMain.handle('lib:root', () => libDir());
  ipcMain.handle('lib:legacyRoot', () => LEGACY_ROOT);
  // 列出某曲目文件夹内的文件（仅限库目录内，隔离外部路径）
  ipcMain.handle('lib:listFolder', (_e, folder) => {
    try {
      if (!folder || !String(folder).startsWith(libDir())) return [];
      return fs.readdirSync(folder).map(f => path.join(folder, f));
    } catch { return []; }
  });
  // 判断库内文件是否存在（封面/歌词失效兜底）
  ipcMain.handle('lib:exists', (_e, p) => {
    try { return !!p && fs.existsSync(p); } catch { return false; }
  });
  // 枚举库内所有曲目文件夹及其文件（仅库目录内），供启动时对账磁盘路径
  ipcMain.handle('lib:listLib', () => {
    const out = [];
    try {
      const root = libDir();
      if (!fs.existsSync(root)) return out;
      for (const lib of fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory())) {
        const libPath = path.join(root, lib.name);
        for (const f of fs.readdirSync(libPath, { withFileTypes: true }).filter(d => d.isDirectory())) {
          const folder = path.join(libPath, f.name);
          const files = fs.readdirSync(folder).map(n => path.join(folder, n));
          out.push({ folder, name: f.name, files });
        }
      }
    } catch {}
    return out;
  });

  // 预留：读取渲染层状态并交给局域网模块（当前模块默认关闭，不会监听端口）
  ipcMain.handle('lan:status', () => ({ running: lan.isRunning() }));
  // 安全化文件夹名；内部曲目 id 本身安全，磁盘文件夹用标题去非法字符
  const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').trim() || 'track';
  const norm = (s) => s.replace(/\.[^.]+$/, '').split(' - ').map(x => x.trim().toLowerCase()).sort().join(' - ');
  // 在源目录里按同名匹配指定后缀的文件（封面 / 歌词）
  const matchFile = (src, reExt) => {
    try {
      const d = path.dirname(src);
      const key = norm(path.basename(src));
      for (const f of fs.readdirSync(d)) {
        if (reExt.test(f) && norm(f) === key) return path.join(d, f);
      }
    } catch {}
    return null;
  };
  // 每首歌独立文件夹：库/<曲库>/<歌曲文件夹>/ 内放 音频 + 封面 + lyrics.lrc
  ipcMain.handle('lib:copy', (_e, paths, libId) => {
    const safeLib = safeName(libId || 'lib0');
    const libRoot = path.join(libDir(), safeLib);
    fs.mkdirSync(libRoot, { recursive: true });
    const out = [];
    for (const src of (paths || [])) {
      try {
        if (!fs.existsSync(src)) continue;
        const size = fs.statSync(src).size;
        const base = path.basename(src);
        const stem = base.replace(/\.[^.]+$/, '');
        let folderName = safeName(stem);
        let n = 1;
        while (fs.existsSync(path.join(libRoot, folderName))) folderName = `${safeName(stem)} (${n++})`;
        const folder = path.join(libRoot, folderName);
        fs.mkdirSync(folder, { recursive: true });
        const audioDest = path.join(folder, base);
        fs.copyFileSync(src, audioDest);
        // 封面原图（若有）
        let coverDest = null;
        const coverSrc = matchFile(src, /\.(jpe?g|png|webp)$/i);
        if (coverSrc) {
          coverDest = path.join(folder, 'cover' + path.extname(coverSrc));
          fs.copyFileSync(coverSrc, coverDest);
        }
        // 歌词文件（若有）
        let lrcDest = null;
        const lrcSrc = matchFile(src, /\.lrc$/i);
        if (lrcSrc) {
          lrcDest = path.join(folder, 'lyrics.lrc');
          fs.copyFileSync(lrcSrc, lrcDest);
        }
        out.push({ folder, audio: audioDest, cover: coverDest, lrc: lrcDest, name: base, size });
      } catch {}
    }
    return out;
  });
  // 封面裁剪结果落盘到该曲文件夹，回传内部文件路径（不再在状态里存大段 dataURL）
  ipcMain.handle('lib:saveCover', (_e, folder, dataUrl) => {
    try {
      if (!folder || !String(folder).startsWith(libDir())) return null;
      const m = /^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/.exec(String(dataUrl || ''));
      if (!m) return null;
      const buf = Buffer.from(m[2], 'base64');
      const ext = m[1] === 'png' ? 'png' : 'jpg';
      const dest = path.join(folder, 'cover-cut.' + ext);
      fs.writeFileSync(dest, buf);
      return dest;
    } catch { return null; }
  });
  // 把歌词文本写入该曲文件夹的 lyrics.lrc，回传内部文件路径
  ipcMain.handle('lib:writeLrc', (_e, folder, text) => {
    try {
      if (!folder || !String(folder).startsWith(libDir())) return null;
      const dest = path.join(folder, 'lyrics.lrc');
      fs.writeFileSync(dest, String(text || ''), 'utf8');
      return dest;
    } catch { return null; }
  });
  // 读取歌词文件文本（播放时按需读取，状态不长期存歌词）
  ipcMain.handle('lib:readLrc', (_e, p) => {
    try {
      if (!p || !String(p).startsWith(libDir())) return '';
      return fs.readFileSync(p, 'utf8');
    } catch { return ''; }
  });
  // 读取库内音频文件大小（用于去重比对 / 回填）
  ipcMain.handle('lib:statSize', (_e, p) => {
    try {
      if (!p || !String(p).startsWith(libDir())) return 0;
      return fs.statSync(p).size;
    } catch { return 0; }
  });
  // 删除整首歌：移除其独立文件夹（音频 + 封面 + 歌词一并清掉）
  ipcMain.handle('lib:removeTrack', (_e, folder) => {
    try {
      if (!folder || !String(folder).startsWith(libDir())) return false;
      if (fs.existsSync(folder)) fs.rmSync(folder, { recursive: true, force: true });
      return true;
    } catch { return false; }
  });
  // 整库销毁：删除该曲库对应的整个文件夹（含其内歌曲/封面），不动其他曲库
  ipcMain.handle('lib:removeFolder', (_e, libId) => {
    try {
      const safeLib = String(libId || '').replace(/[\\/:*?"<>|]/g, '_');
      if (!safeLib) return false;
      const dir = path.join(libDir(), safeLib);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch { return false; }
  });
  // 旧平铺布局迁入“每首歌独立文件夹”：音频/封面归位，回传 旧路径→新路径 供渲染层重写
  ipcMain.handle('lib:migrateToFolders', () => {
    const moved = [];
    try {
      const libRoot = libDir();
      if (!fs.existsSync(libRoot)) return [];
      for (const lib of fs.readdirSync(libRoot, { withFileTypes: true })) {
        if (!lib.isDirectory()) continue;
        const libPath = path.join(libRoot, lib.name);
        const oldCoverDir = path.join(libPath, 'covers');
        const coverMap = new Map();
        if (fs.existsSync(oldCoverDir)) {
          for (const cf of fs.readdirSync(oldCoverDir)) {
            coverMap.set(cf.replace(/\.[^.]+$/, '').toLowerCase(), cf);
          }
        }
        const files = fs.readdirSync(libPath).filter(f => fs.statSync(path.join(libPath, f)).isFile());
        for (const f of files) {
          const stem = f.replace(/\.[^.]+$/, '');
          let folderName = safeName(stem);
          let n = 1;
          while (fs.existsSync(path.join(libPath, folderName))) folderName = `${safeName(stem)} (${n++})`;
          const folder = path.join(libPath, folderName);
          fs.mkdirSync(folder, { recursive: true });
          const audioTo = path.join(folder, f);
          fs.renameSync(path.join(libPath, f), audioTo);
          let coverFrom = null, coverTo = null;
          const cf = coverMap.get(stem.toLowerCase());
          if (cf) {
            coverFrom = path.join(oldCoverDir, cf);
            coverTo = path.join(folder, 'cover' + path.extname(cf));
            fs.copyFileSync(coverFrom, coverTo);
            fs.unlinkSync(coverFrom);
          }
          moved.push({ from: path.join(libPath, f), to: audioTo, folder, coverFrom, coverTo, name: f, size: fs.statSync(audioTo).size });
        }
        if (fs.existsSync(oldCoverDir) && !fs.readdirSync(oldCoverDir).length) fs.rmdirSync(oldCoverDir);
      }
    } catch {}
    return moved;
  });

  // 曲库完整性校验：检查内部音频/封面文件是否存在，并标出仍指向外部原路径的条目
  const isInsideLib = (p) => {
    if (!p) return false;
    const lib = libDir();
    const abs = path.resolve(p);
    return abs === lib || abs.startsWith(lib + path.sep);
  };
  ipcMain.handle('lib:validate', (_e, list) => {
    const audioMissing = [], coverMissing = [], externalRef = [];
    for (const t of (list || [])) {
      try {
        const p = t && t.path;
        const cover = t && t.cover;
        const audioOk = !!p && fs.existsSync(p);
        const inside = isInsideLib(p);
        if (!audioOk) audioMissing.push({ id: t.id, title: t.title, path: p || '' });
        else if (!inside) externalRef.push({ id: t.id, title: t.title, path: p });
        if (cover && cover.startsWith('file://')) {
          const cp = decodeURIComponent(cover.replace(/^file:\/\//, ''));
          if (!fs.existsSync(cp)) coverMissing.push({ id: t.id, title: t.title, cover: cp });
        }
      } catch {}
    }
    return { total: (list || []).length, audioMissing, coverMissing, externalRef };
  });
  // 在资源管理器中打开曲库文件夹（可指定曲库 id）
  ipcMain.handle('lib:openFolder', (_e, libId) => {
    try {
      const dir = libId
        ? path.join(libDir(), String(libId).replace(/[\\/:*?"<>|]/g, '_'))
        : libDir();
      fs.mkdirSync(dir, { recursive: true });
      shell.openPath(dir);
      return true;
    } catch { return false; }
  });

  // 自定义窗口按钮：最小化 / 最大化还原 / 关闭
  ipcMain.handle('win:minimize', () => mainWindow.minimize());
  ipcMain.handle('win:toggleMax', () => {
    if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize();
  });
  ipcMain.handle('win:close', () => mainWindow.close());
  ipcMain.handle('win:state', () => mainWindow.isMaximized());
  const broadcastMax = () => mainWindow.webContents.send('win:max-state', mainWindow.isMaximized());
  mainWindow.on('maximize', broadcastMax);
  mainWindow.on('unmaximize', broadcastMax);

  // 全局快捷键：窗口在后台 / 未聚焦时也能控制播放
  const forwardHotkey = (act) => mainWindow?.webContents.send('hotkey', act);
  const globalMap = {
    'MediaPlayPause': 'playpause',
    'MediaPreviousTrack': 'prev',
    'MediaNextTrack': 'next',
  };
  for (const [accel, act] of Object.entries(globalMap)) {
    try { globalShortcut.register(accel, () => forwardHotkey(act)); } catch {}
  }

  // 所有 IPC 接口注册完成后再加载页面，避免渲染层启动时调用到未注册的 handler
  await mainWindow.loadFile(path.join(__dirname, 'public', 'index.html'));

  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(async () => {
  migrateLegacyData();
  createWindow();

  // 局域网预留：仅当 config.json 中 lan.enabled 为 true 时才监听端口
  lan.start(
    () => mainWindow?.webContents.send('lan:state', null),
    (action) => mainWindow?.webContents.send('lan:action', action)
  );

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => { globalShortcut.unregisterAll(); });

app.on('window-all-closed', () => {
  lan.stop();
  if (process.platform !== 'darwin') app.quit();
});
