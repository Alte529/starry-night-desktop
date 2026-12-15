// preload：向渲染层暴露内部储存桥（复制入库 / 删除库内文件 / 取本地文件路径）
const { contextBridge, ipcRenderer, webUtils } = require('electron');
contextBridge.exposeInMainWorld('libAPI', {
  copy: (paths, libId) => ipcRenderer.invoke('lib:copy', paths, libId),
  removeTrack: (folder) => ipcRenderer.invoke('lib:removeTrack', folder),
  removeFolder: (libId) => ipcRenderer.invoke('lib:removeFolder', libId),
  migrateToFolders: () => ipcRenderer.invoke('lib:migrateToFolders'),
  saveCover: (folder, dataUrl) => ipcRenderer.invoke('lib:saveCover', folder, dataUrl),
  writeLrc: (folder, text) => ipcRenderer.invoke('lib:writeLrc', folder, text),
  readLrc: (p) => ipcRenderer.invoke('lib:readLrc', p),
  statSize: (p) => ipcRenderer.invoke('lib:statSize', p),
  validate: (list) => ipcRenderer.invoke('lib:validate', list),
  openFolder: (libId) => ipcRenderer.invoke('lib:openFolder', libId),
  root: () => ipcRenderer.invoke('lib:root'),
  legacyRoot: () => ipcRenderer.invoke('lib:legacyRoot'),
  listFolder: (folder) => ipcRenderer.invoke('lib:listFolder', folder),
  exists: (p) => ipcRenderer.invoke('lib:exists', p),
  listLib: () => ipcRenderer.invoke('lib:listLib'),
  // Electron 33：File.path 已不再可靠，改用 webUtils 取本地绝对路径
  pathFor: (file) => webUtils.getPathForFile(file),
  // 自定义窗口控制
  win: {
    minimize: () => ipcRenderer.invoke('win:minimize'),
    toggleMax: () => ipcRenderer.invoke('win:toggleMax'),
    close: () => ipcRenderer.invoke('win:close'),
    state: () => ipcRenderer.invoke('win:state'),
    onMaxState: (cb) => ipcRenderer.on('win:max-state', (_e, v) => cb(v)),
  },
  // 背景视频状态被动落盘日志（排查卡顿/冻结，不连调试端口）
  bgLog: (line) => ipcRenderer.send('bg:log', line),
  // 全局快捷键（后台可用）：主进程转发动作到渲染层
  onHotkey: (cb) => ipcRenderer.on('hotkey', (_e, act) => cb(act)),
});
