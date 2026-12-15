/**
 * 局域网同步/遥控服务 —— 预留骨架（默认不启动）
 *
 * 当前为纯离线单机版：本模块不被主进程调用，不监听任何端口、不访问外网。
 * 将来需要「同一 Wi-Fi 下手机访问/遥控/同步」时：
 *   1. 在 config.json 把 lan.enabled 改为 true；
 *   2. 在 start() 内用 Node 内置 http / ws 起本地服务；
 *   3. 通过 IPC 把播放状态推给渲染层，或接收远端播放指令。
 *
 * 注意：host=127.0.0.1 仅本机可访问；host=0.0.0.0 局域网可达，但不访问互联网。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, 'config.json');

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')).lan; }
  catch { return { enabled: false, host: '0.0.0.0', port: 3000 }; }
}

let server = null;

/** 启动局域网服务（预留：仅当 config.lan.enabled 为 true 时调用） */
export function start(getState, dispatch) {
  const cfg = loadConfig();
  if (!cfg.enabled) {
    console.log('[lan] 局域网端口预留未启用，保持纯离线。');
    return null;
  }

  // 预留：在此实现 http/ws 服务。getState() 返回当前播放状态；dispatch(action) 下发指令。
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, state: getState ? getState() : null }));
  });

  server.listen(cfg.port, cfg.host, () => {
    console.log(`[lan] 局域网服务已监听 http://${cfg.host}:${cfg.port}`);
  });
  return server;
}

/** 停止局域网服务 */
export function stop() {
  if (server) { server.close(); server = null; }
}

export function isRunning() { return server !== null; }
