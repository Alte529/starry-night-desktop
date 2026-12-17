/* Starry Night · 纯离线桌面播放器
   背景：场景动态壁纸 —— 夜＝林间溪边篝火（篝火火星/萤火/星空）
                        昼＝书架壁炉书房客厅（落地窗秋林/室内阳光光斑）
   昼夜按现实时间自动切换 */
const $ = (sel) => document.querySelector(sel);

const audio = $('#audio');
const vinyl = $('#vinyl');
const space = $('#space');

// ---------- 曲库（等待导入真实歌曲；导入后在此登记条目） ----------
// 条目格式：{ id, ch, genre, title, artist, album, duration, cover, src }
// 透明中心图约定：covers/<id>-cut.png 存在时优先使用
const TRACK_DEFS = [];

let tracks = [];
let state = { currentId: null, position: 0, favorites: [], history: [], imported: [], hideVinyl: false, repeatMode: 'order', libraries: null, activeLib: null, lastValidate: 0 };
let seeking = false;

// ---------- 本地持久化 ----------
const STORE_KEY = 'melody-offline-state-v4';
function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) state = { ...state, ...JSON.parse(raw) };
  } catch {}
}
function persist() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch {}
}

function currentTrack() { return tracks.find(t => t.id === state.currentId); }

function activeLibrary() {
  if (!state.libraries || !state.libraries.length) state.libraries = [{ id: 'lib0', name: '默认曲库', trackIds: [] }];
  return state.libraries.find(l => l.id === state.activeLib) || state.libraries[0];
}
function libTracks() {
  const lib = activeLibrary();
  return lib.trackIds.map(id => tracks.find(t => t.id === id)).filter(Boolean);
}
function listTracks() {
  return libTracks();
}

// ================= 昼夜（现实时间） =================
let isDayMode = false;
// 昼夜模式：'auto'=按本机时间 6:00–19:00 判昼；'day'=强制昼场；'night'=强制夜场
const BG_FORCE = 'auto';
function isDaytime(d = new Date()) {
  const h = d.getHours();
  return h >= 6 && h < 19;
}
function applyTimeTheme() {
  let day = isDaytime();
  if (BG_FORCE === 'day') day = true;
  else if (BG_FORCE === 'night') day = false;
  isDayMode = day;
  space.classList.toggle('day', day);
  space.classList.toggle('night', !day);
  document.body.classList.toggle('day', day);
  document.body.classList.toggle('night', !day);
  syncBgVideo();
}

// ================= 音频引擎：频谱 + 全景 3D 环绕（HRTF，纯离线） =================
let audioCtx = null, analyser = null, freqData = null, audioReady = false;
let spatialOn = false;
let sp = null;          // 空间音效节点组
let orbitRaf = null;

// 音频冻结看门狗状态：冷启动首个媒体元素被挂起时，重载自救
let audioWatchPrev = null, audioWatchStall = 0, audioReloadAttempts = 0;
const AUDIO_RELOAD_MAX = 3;

// 程序生成厅堂脉冲响应（不联网、不依赖外部素材）
function makeHallIR(ctx) {
  const sec = 1.7, rate = ctx.sampleRate;
  const len = Math.floor(sec * rate);
  const buf = ctx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      const t = i / rate;
      const decay = Math.exp(-3.4 * t);
      // 早期反射 + 扩散尾音
      const early = (i % Math.floor(rate * 0.037) < 40) ? 1.6 : 1;
      d[i] = (Math.random() * 2 - 1) * decay * early * 0.5;
    }
  }
  return buf;
}

function initAnalyser() {
  if (audioReady) {
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return;
  }
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new Ctx();
    // 首次创建时上下文处于 suspended（自动播放策略），必须在用户手势里恢复，
    // 否则媒体源被挂到挂起上下文，音频停滞在 0:00。
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    audioCtx.addEventListener('statechange', () => {
      bgLog(`audio ctx state=${audioCtx.state}`);
    });
    const src = audioCtx.createMediaElementSource(audio);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = .80;
    freqData = new Uint8Array(analyser.frequencyBinCount);

    // 干声 / 定位声 / 混响 三路混音
    const busIn = audioCtx.createGain();
    const dry = audioCtx.createGain();
    const pos = audioCtx.createGain();
    const wet = audioCtx.createGain();
    const master = audioCtx.createGain();
    const panner = audioCtx.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'linear';  // 线性模型 + rolloff 0：不做距离衰减，避免环绕时音量被拉低
    panner.refDistance = 1;
    panner.maxDistance = 24;
    panner.rolloffFactor = 0;
    const convolver = audioCtx.createConvolver();
    convolver.buffer = makeHallIR(audioCtx);

    src.connect(busIn);
    busIn.connect(dry); dry.connect(master);
    busIn.connect(panner);
    panner.connect(pos); pos.connect(master);
    panner.connect(convolver); convolver.connect(wet); wet.connect(master);
    master.connect(analyser);
    analyser.connect(audioCtx.destination);

    sp = { busIn, dry, pos, wet, master, panner, convolver };
    audioReady = true;
    applySpatialGains();
    if (spatialOn) startOrbit();
  } catch (e) { audioReady = false; }
}

// 每次进入播放前确保上下文真正 running；冷启动挂起时重新 resume 并记录状态
async function ensureAudioRunning() {
  if (!audioCtx) return;
  if (audioCtx.state === 'suspended') {
    try { await audioCtx.resume(); } catch {}
    bgLog(`ensureAudioRunning resume -> ${audioCtx.state}`);
  }
}

// 开关对应的混音比例（平滑过渡，避免爆音）
function applySpatialGains() {
  if (!sp || !audioCtx) return;
  const ct = audioCtx.currentTime, tc = .06;
  // 开 3D 时保留一半干声垫底，保证中心响度不塌；定位声负责环绕移动，混响补空间感
  sp.dry.gain.setTargetAtTime(spatialOn ? .5 : 1, ct, tc);
  sp.pos.gain.setTargetAtTime(spatialOn ? .95 : 0, ct, tc);
  sp.wet.gain.setTargetAtTime(spatialOn ? .3 : 0, ct, tc);
}

// 声源绕听者缓慢环行（全景环绕）+ 轻微高度起伏
function orbitLoop(ts) {
  if (!spatialOn || !sp || !audioCtx) { orbitRaf = null; return; }
  const t = ts / 1000;
  const a = t * .22;                 // 约 28 秒一圈
  const r = 2.3;
  const x = Math.sin(a) * r;
  const z = -Math.cos(a) * r;
  const y = .55 * Math.sin(t * .31);
  const ct = audioCtx.currentTime;
  sp.panner.positionX.setTargetAtTime(x, ct, .05);
  sp.panner.positionY.setTargetAtTime(y, ct, .05);
  sp.panner.positionZ.setTargetAtTime(z, ct, .05);
  orbitRaf = requestAnimationFrame(orbitLoop);
}
function startOrbit() {
  if (orbitRaf !== null || !audioReady) return;
  orbitRaf = requestAnimationFrame(orbitLoop);
}
function stopOrbit() {
  if (orbitRaf !== null) { cancelAnimationFrame(orbitRaf); orbitRaf = null; }
}

function setSpatial(on) {
  spatialOn = !!on;
  state.spatial = spatialOn;
  persist();
  updateSpatialUI();
  if (audioReady) {
    applySpatialGains();
    if (spatialOn) startOrbit(); else stopOrbit();
  }
}

function updateSpatialUI() {
  const b = $('#btnSpatial');
  if (!b) return;
  b.classList.toggle('on', spatialOn);
  b.textContent = spatialOn ? '3D 环绕 · 开' : '3D 环绕';
}

function getSpectrum() {
  if (!audioReady || !analyser) return null;
  analyser.getByteFrequencyData(freqData);
  return freqData;
}

// ================= 场景动态壁纸 =================
const canvas = $('#stars');
const ctx = canvas.getContext('2d');
const TAU = Math.PI * 2;

let W = 0, H = 0, dpr = 1;

const BG_SRC = { night: 'bg/night.jpg', day: 'bg/day.jpg' };
const bgImg = { night: null, day: null };
// 动态视频背景（单片原生循环；未就绪时回退静态图+Canvas）
const vA = $('#bgVideoA'), vB = $('#bgVideoB');
if (vB) vB.style.display = 'none';
const videoReady = { night: false, day: false };
let videoKey = 'night';
let activeVideo = vA;
// 视频源格式优先级：优先 MP4（解码兼容更好），失败回退 WebM
const BG_EXTS = ['mp4', 'webm'];
const vidExtIdx = new Map();
function bgVideoSrc(k, idx) { return `bg/${k}.${BG_EXTS[idx]}`; }
function bgLog(line) { try { window.libAPI && window.libAPI.bgLog && window.libAPI.bgLog(line); } catch {} }

function syncBgVideo() {
  const k = isDayMode ? 'day' : 'night';
  if (k === videoKey && activeVideo.src) return;
  videoKey = k;
  vidExtIdx.set(vA, 0);
  vA.src = bgVideoSrc(k, 0);
  vA.load();
  vA.classList.add('on');
}
vA.addEventListener('canplay', () => {
  vA.play().catch(() => {});
  vA.classList.add('on');
  videoReady[videoKey] = true;
});
vA.addEventListener('error', () => {
  const idx = vidExtIdx.get(vA) ?? 0;
  if (idx < BG_EXTS.length - 1) {
    bgLog(`error fallback key=${videoKey} ${BG_EXTS[idx]}->${BG_EXTS[idx + 1]}`);
    vidExtIdx.set(vA, idx + 1);
    vA.src = bgVideoSrc(videoKey, idx + 1);
    vA.load();
  } else {
    bgLog(`error exhausted key=${videoKey} -> static fallback`);
    videoReady[videoKey] = false;
  }
});
vA.addEventListener('waiting', () => { vA._waiting = true; bgLog(`waiting active key=${videoKey} t=${vA.currentTime.toFixed(2)} ready=${vA.readyState}`); });
vA.addEventListener('stalled', () => { vA._waiting = true; bgLog(`stalled active key=${videoKey} t=${vA.currentTime.toFixed(2)} ready=${vA.readyState}`); });
vA.addEventListener('playing', () => { vA._waiting = false; });

// 看门狗：背景视频长时间不推进（解码挂起 / 被意外暂停）时自动自救恢复，避免背景停成静态
let bgWatchPrev = null, bgWatchStall = 0;
setInterval(() => {
  const k = isDayMode ? 'day' : 'night';
  if (!videoReady[k]) return;
  const v = activeVideo;
  if (!v) return;
  // 冷启动可能长时间停在低 readyState：不再直接跳过，纳入下面的停滞判定一并自救
  if (v.paused || v.ended) { bgLog(`watchdog resume paused key=${videoKey} ready=${v.readyState}`); v.play().catch(() => {}); return; }
  const t = v.currentTime;
  if (bgWatchPrev === t) {
    bgWatchStall++;
    if (bgWatchStall >= 3) {                          // 约 3 秒未推进：判定挂起，重载自救
      bgWatchStall = 0;
      bgLog(`watchdog reload key=${videoKey} t=${t.toFixed(2)} ready=${v.readyState} waiting=${!!v._waiting}`);
      v.load();
      v.play().catch(() => {});
    }
  } else {
    bgWatchStall = 0;
  }
  bgWatchPrev = t;
}, 1000);

// 场景锚点（图片归一化坐标）
const FIRE = { u: .515, v: .775 };   // 篝火
const SHORE = { u0: .04, u1: .96, v0: .435, v1: .605 };
const SUN = { u: .55, v: .10 };

let embers = [], glints = [], flies = [], twinkles = [], clouds = [], groundGlow = [];
let swayTrees = [], grassBlades = [];
const swayCv = document.createElement('canvas');
const swayCtx = swayCv.getContext('2d');
let energy = 0, lastEnergy = 0;

function loadBg() {
  ['night', 'day'].forEach(k => {
    const img = new Image();
    img.src = BG_SRC[k];
    bgImg[k] = img;
  });
  syncBgVideo();
}

function coverMap(img, zoom, panX, panY) {
  const iw = img.naturalWidth || 1920;
  const ih = img.naturalHeight || 1080;
  const scale = Math.max(W / iw, H / ih) * zoom;
  const dw = iw * scale, dh = ih * scale;
  return { ox: (W - dw) / 2 + panX, oy: (H - dh) / 2 + panY, dw, dh };
}

function newEmber(init) {
  return {
    ox: (Math.random() - .5) * 8,
    y: init ? Math.random() : 0,
    vy: .10 + Math.random() * .14,
    sway: Math.random() * TAU,
    swaySp: .2 + Math.random() * .3,
    swayAmp: 1 + Math.random() * 2,
    size: .6 + Math.random() * 1.8,
    hue: 18 + Math.random() * 28
  };
}

let seedTimer = null, seededOnce = false;
function resizeCanvas() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  W = innerWidth; H = innerHeight;
  canvas.width = Math.floor(W * dpr);
  canvas.height = Math.floor(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // 首次立即布点；拖动/缩放过程中防抖，停顿后再重建粒子，避免拖动时反复重算
  if (!seededOnce) { seedScene(); seededOnce = true; return; }
  clearTimeout(seedTimer);
  seedTimer = setTimeout(seedScene, 150);
}

function seedScene() {
  embers = Array.from({ length: 44 }, () => newEmber(true));

  glints = Array.from({ length: 90 }, () => ({
    u: SHORE.u0 + Math.random() * (SHORE.u1 - SHORE.u0),
    v: SHORE.v0 + Math.random() * (SHORE.v1 - SHORE.v0),
    ph: Math.random() * TAU,
    sp: .7 + Math.random() * 2.4,
    w: 2 + Math.random() * 9,
    a: .16 + Math.random() * .40
  }));

  flies = Array.from({ length: 18 }, () => ({
    u: .04 + Math.random() * .58,
    v: .52 + Math.random() * .38,
    ph: Math.random() * TAU,
    sp: .28 + Math.random() * .5,
    r: .9 + Math.random() * 1.7,
    ax: .015 + Math.random() * .03,
    ay: .012 + Math.random() * .022
  }));

  twinkles = Array.from({ length: 110 }, () => ({
    u: Math.random(),
    v: Math.random() * .38,
    ph: Math.random() * TAU,
    sp: .12 + Math.random() * .33,
    r: .4 + Math.random() * 1.2
  }));

  // 夜：近处清晰松树 + 近景草的小幅飘抖区域（归一化坐标；越近摆幅越大=透视）
  swayTrees = [
    { u0: .085, u1: .215, v0: .15, v1: .66, amp: 2.8, sp: .50, ph: 0 },
    { u0: .210, u1: .280, v0: .30, v1: .66, amp: 2.0, sp: .62, ph: 2.1 },
    { u0: .660, u1: .750, v0: .17, v1: .62, amp: 2.5, sp: .45, ph: 4.2 },
    // 近景大草（贴图原样分层，摆幅更大；只取岩石以下的纯草带，避免带动石头）
    { u0: .000, u1: .160, v0: .82, v1: 1.0, amp: 4.2, sp: .80, ph: 2.5 },
    { u0: .620, u1: .740, v0: .86, v1: 1.0, amp: 3.6, sp: .75, ph: 4.0 },
  ];
  // 夜：前景草叶（正常摆动）；火堆旁只留最底部极短草，避免不合常理的高草
  grassBlades = Array.from({ length: 36 }, () => {
    const u = Math.random() * .74;
    const nearFire = Math.abs(u - FIRE.u) < .20;
    return {
      u,
      v: nearFire ? .95 + Math.random() * .05 : .84 + Math.random() * .16,
      h: nearFire ? .015 + Math.random() * .02 : .02 + Math.random() * .03,
      lean: (Math.random() - .5) * .5,
      ph: Math.random() * TAU,
      sp: .5 + Math.random() * .7,
      w: .8 + Math.random() * 1.2,
      lit: Math.random()
    };
  });

  clouds = Array.from({ length: 3 }, (_, i) => ({
    u: Math.random(),
    v: .05 + i * .07,
    w: .20 + Math.random() * .16,
    h: .030 + Math.random() * .022,
    sp: .004 + Math.random() * .007,
    a: .016 + Math.random() * .018
  }));

  // 昼：室内地面/沙发区流动的阳光光斑
  groundGlow = Array.from({ length: 4 }, () => ({
    u: Math.random() * .9,
    v: .80 + Math.random() * .14,
    w: .10 + Math.random() * .12,
    h: .028 + Math.random() * .03,
    sp: .004 + Math.random() * .006,
    a: .05 + Math.random() * .05,
    ph: Math.random() * TAU
  }));
}

// 近处树木小幅飘抖：把区域按水平切片做微位移，边缘羽化避免接缝
function drawTreeSway(img, map, t, px) {
  const iw = img.naturalWidth, ih = img.naturalHeight;
  for (const r of swayTrees) {
    const [x0, y0] = px(r.u0, r.v0);
    const [x1, y1] = px(r.u1, r.v1);
    const w = Math.ceil(x1 - x0), h = Math.ceil(y1 - y0);
    if (w <= 4 || h <= 4) continue;
    swayCv.width = w; swayCv.height = h;
    const sc = swayCtx;
    const N = 12;
    const sx = (x0 - map.ox) / map.dw * iw, sw = w / map.dw * iw;
    for (let i = 0; i < N; i++) {
      const f = i / N;
      const sy = y0 + f * h, sh = h / N + 1;
      const weight = Math.pow(1 - f, 1.3);
      const off = r.amp * weight * Math.sin(t * r.sp + r.ph + f * 1.2);
      const syS = (sy - map.oy) / map.dh * ih, shS = sh / map.dh * ih;
      sc.drawImage(img, sx, syS, sw, shS, off, f * h, w, h / N + 1);
    }
    sc.globalCompositeOperation = 'destination-in';
    let g = sc.createLinearGradient(0, 0, w, 0);
    g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(.14, 'rgba(0,0,0,1)'); g.addColorStop(.86, 'rgba(0,0,0,1)'); g.addColorStop(1, 'rgba(0,0,0,0)');
    sc.fillStyle = g; sc.fillRect(0, 0, w, h);
    g = sc.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(.10, 'rgba(0,0,0,1)'); g.addColorStop(.92, 'rgba(0,0,0,1)'); g.addColorStop(1, 'rgba(0,0,0,0)');
    sc.fillStyle = g; sc.fillRect(0, 0, w, h);
    sc.globalCompositeOperation = 'source-over';
    ctx.drawImage(swayCv, x0, y0);
  }
}

function drawBackground(ts) {
  const t = ts / 1000;
  const spec = getSpectrum();

  let raw = 0;
  if (spec) {
    let sum = 0;
    for (let i = 0; i < 20; i++) sum += spec[i];
    raw = sum / 20 / 255;
  }
  lastEnergy = energy;
  energy += (raw - energy) * .12;
  const eng = audio.paused ? 0 : energy;

  const key = isDayMode ? 'day' : 'night';
  const img = bgImg[key];

  ctx.clearRect(0, 0, W, H);
  const useVideo = videoReady[key];

  let map = null;
  if (useVideo) { /* 背景由 <video> 提供，画布仅绘叠加粒子 */ }
  else if (img && img.complete && img.naturalWidth) {
    // 极缓慢的推拉 + 位移（Ken Burns），让静态图有"活着"的感觉
    const zoom = 1.055 + .018 * Math.sin(t * .045);
    const panX = Math.sin(t * .031) * W * .007;
    const panY = Math.cos(t * .024) * H * .006;
    map = coverMap(img, zoom, panX, panY);
    ctx.drawImage(img, map.ox, map.oy, map.dw, map.dh);
  } else {
    const g = ctx.createLinearGradient(0, 0, 0, H);
    if (isDayMode) { g.addColorStop(0, '#7fc4e8'); g.addColorStop(.6, '#3c7fa8'); g.addColorStop(1, '#0e2437'); }
    else { g.addColorStop(0, '#0a1428'); g.addColorStop(.7, '#06101e'); g.addColorStop(1, '#02060c'); }
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }

  const px = (u, v) => map ? [map.ox + u * map.dw, map.oy + v * map.dh] : [u * W, v * H];

  if (!isDayMode && map) drawTreeSway(img, map, t, px);

  if (!isDayMode && !useVideo) {
    // ---------- 夜：星空闪烁 ----------
    if (map) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const s of twinkles) {
        const [x, y] = px(s.u, s.v);
        const tw = .5 + .5 * Math.sin(t * s.sp + s.ph);
        ctx.globalAlpha = tw * .55;
        ctx.fillStyle = 'rgba(220,236,255,1)';
        ctx.beginPath(); ctx.arc(x, y, s.r, 0, TAU); ctx.fill();
      }
      ctx.restore();
    }

    // ---------- 夜：篝火光晕（火焰跳动） ----------
    if (map) {
      const [fx, fy] = px(FIRE.u, FIRE.v);

      // ---------- 夜：火星上升 ----------
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      const upRange = H * .40;
      for (const e of embers) {
        e.y += e.vy * .0035 * (audio.paused ? 4 : 10);
        if (e.y >= 1) Object.assign(e, newEmber(false));
        const sw = Math.sin(t * e.swaySp + e.sway);
        const x = fx + e.ox + sw * e.swayAmp * (0.3 + e.y);
        const y = fy - e.y * upRange;
        const a = Math.min(1, e.y * 7) * (1 - e.y) * .95;
        if (a <= 0) continue;
        ctx.globalAlpha = a * .35;
        ctx.fillStyle = `hsla(${e.hue}, 100%, 60%, 1)`;
        ctx.beginPath(); ctx.arc(x, y, e.size * 2.6, 0, TAU); ctx.fill();
        ctx.globalAlpha = a;
        ctx.fillStyle = `hsla(${e.hue + 10}, 100%, ${74 + 12 * (1 - e.y)}%, 1)`;
        ctx.beginPath(); ctx.arc(x, y, e.size * .9, 0, TAU); ctx.fill();
      }
      ctx.restore();

      // ---------- 夜：萤火虫 ----------
      if (map) {
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        for (const f of flies) {
          f.ph += f.sp * .012;
          const u = f.u + Math.sin(f.ph * .7) * f.ax;
          const v = f.v + Math.cos(f.ph * .55) * f.ay;
          const [x, y] = px(u, v);
          const glow = .45 + .55 * Math.pow(Math.abs(Math.sin(f.ph * .9)), 2);
          ctx.globalAlpha = glow * .55;
          const g = ctx.createRadialGradient(x, y, 0, x, y, f.r * 9);
          g.addColorStop(0, 'rgba(190, 255, 150, .9)');
          g.addColorStop(.4, 'rgba(150, 255, 110, .25)');
          g.addColorStop(1, 'rgba(120, 240, 90, 0)');
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(x, y, f.r * 9, 0, TAU); ctx.fill();
          ctx.globalAlpha = glow;
          ctx.fillStyle = '#eaffd0';
          ctx.beginPath(); ctx.arc(x, y, f.r, 0, TAU); ctx.fill();
        }
        ctx.restore();
      }
      // 动态绘制草已移除（观感突兀），近景草动作改由真实贴图分层承担
    }
  } else if (isDayMode) {
    // ---------- 昼：阳光光晕 ----------
    if (map) {
      const [sx, sy] = px(SUN.u, SUN.v);
      const breath = .9 + .1 * Math.sin(t * .55);
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, H * .40 * breath);
      g.addColorStop(0, `rgba(255, 250, 226, ${.14 * breath})`);
      g.addColorStop(.35, `rgba(255, 238, 190, ${.05 * breath})`);
      g.addColorStop(1, 'rgba(255, 230, 170, 0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(sx, sy, H * .40 * breath, 0, TAU); ctx.fill();
      ctx.restore();
    }

    // ---------- 昼：海面波光 ----------
    if (map) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const s of glints) {
        const [x, y] = px(s.u, s.v);
        const tw = Math.sin(t * s.sp + s.ph);
        const a = Math.pow(Math.max(0, tw), 3) * s.a * (1 + eng * .8);
        if (a < .02) continue;
        ctx.globalAlpha = a;
        ctx.fillStyle = 'rgba(255, 252, 235, 1)';
        ctx.fillRect(x - s.w / 2, y, s.w * (.6 + .6 * tw), 1.6);
      }
      ctx.restore();
    }

    // ---------- 昼：室内缓慢流动的阳光光斑 ----------
    if (map) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const s of groundGlow) {
        s.u += s.sp * .0018;
        if (s.u > 1.25) s.u = -.25;
        s.ph += .004;
        const [x, y] = px(s.u, s.v);
        const w = s.w * W * (1 + .12 * Math.sin(s.ph));
        const h = s.h * H * (1 + .12 * Math.cos(s.ph));
        const g = ctx.createRadialGradient(x, y, 0, x, y, Math.max(w, h));
        g.addColorStop(0, `rgba(255, 243, 208, ${s.a * (1 + eng * .5)})`);
        g.addColorStop(.6, `rgba(255, 232, 186, ${s.a * .35})`);
        g.addColorStop(1, 'rgba(255, 226, 175, 0)');
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.ellipse(x, y, w, h, 0, 0, TAU); ctx.fill();
      }
      ctx.restore();
    }
  }

  requestAnimationFrame(drawBackground);
}

window.addEventListener('resize', resizeCanvas);

// ---------- 唱片旋转（逐帧驱动） ----------
let angle = 0, rafId = null, lastTs = 0;
const DEG_PER_MS = 360 / 14000;

function spinLoop(ts) {
  if (!lastTs) lastTs = ts;
  const dt = ts - lastTs;
  lastTs = ts;
  angle = (angle + dt * DEG_PER_MS) % 360;
  vinyl.style.transform = `rotate(${angle}deg)`;
  rafId = requestAnimationFrame(spinLoop);
}
function startSpin() {
  if (rafId !== null) return;
  lastTs = 0;
  rafId = requestAnimationFrame(spinLoop);
}
function stopSpin() {
  if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
}
function setSpinning() {
  const playing = !audio.paused;
  vinyl.classList.toggle('playing', playing);
  space.classList.toggle('playing', playing);
  if (playing) startSpin(); else stopSpin();
  $('#btnPlay').classList.toggle('playing', playing);
}

// ---------- 播放控制 ----------
async function playTrack(id) {
  const t = tracks.find(x => x.id === id);
  if (!t) return;
  state.currentId = id;
  state.history = [id, ...state.history.filter(x => x !== id)].slice(0, 50);
  audio.src = t.src;
  audio.currentTime = 0;
  initAnalyser();
  await ensureAudioRunning();
  audio.play().catch(() => {});
  persist();
  render();
  loadLyrics(id);
}

// 若本次会话尚未给音频元素装载曲目源，则装入当前曲目（不自动播放）
function ensureSource() {
  const cur = currentTrack();
  if (!cur) return;
  if (!audio.src) {
    audio.src = cur.src;
    audio.currentTime = 0;
    loadLyrics(cur.id);
  }
}

async function togglePlay() {
  if (!tracks.length) return;
  if (!currentTrack()) return playTrack(listTracks()[0]?.id || tracks[0].id);
  ensureSource();
  initAnalyser();
  await ensureAudioRunning();
  if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}

function step(dir) {
  const list = playOrder();
  if (!list.length) return;
  const i = list.findIndex(t => t.id === state.currentId);
  const nid = list[(i + dir + list.length) % list.length]?.id;
  if (nid) playTrack(nid);
}

// 播放顺序：以当前曲库列表为准，列表为空时退回全部曲目
function playOrder() {
  const lib = libTracks();
  return lib.length ? lib : tracks;
}

// ---------- 事件 ----------
audio.addEventListener('play', setSpinning);
audio.addEventListener('pause', setSpinning);
audio.addEventListener('timeupdate', () => {
  if (!seeking) state.position = audio.currentTime;
  updateProgress();
  renderLyrics();
});
audio.addEventListener('loadedmetadata', () => {
  audioReloadAttempts = 0; audioWatchStall = 0; audioWatchPrev = null;
  const cur = currentTrack();
  if (cur && isFinite(audio.duration) && audio.duration > 0 && Math.abs(cur.duration - audio.duration) > .5) {
    cur.duration = audio.duration;
    const im = (state.imported || []).find(x => x.id === cur.id);
    if (im) im.duration = audio.duration;
    persist();
    render();
  }
  updateProgress();
});
audio.addEventListener('ended', () => {
  if (state.repeatMode === 'one' && currentTrack()) {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  advanceByOrder();
});

// 顺序循环：播完最后一首回到第一首；只有一首时原地重播
function advanceByOrder() {
  const list = playOrder();
  if (!list.length) return;
  if (list.length === 1) { audio.currentTime = 0; audio.play().catch(() => {}); return; }
  step(1);
}

// 解码挂起 / 缓冲 / 可播放 / 出错：写入调试日志，便于冷启动卡住时定位
audio.addEventListener('waiting', () => bgLog(`waiting audio t=${audio.currentTime.toFixed(2)} ready=${audio.readyState}`));
audio.addEventListener('stalled', () => bgLog(`stalled audio t=${audio.currentTime.toFixed(2)} ready=${audio.readyState}`));
audio.addEventListener('canplay', () => bgLog(`canplay audio ready=${audio.readyState}`));
audio.addEventListener('error', () => bgLog(`audio error code=${audio.error ? audio.error.code : 'null'}`));

// 音频冻结看门狗：播放中进度长时间不动（冷启动挂起）时，重载自救，限次避免死循环
setInterval(() => {
  if (!audio.src || audio.paused || audio.ended) { audioWatchPrev = null; audioWatchStall = 0; return; }
  if (audio.readyState < 3) return;
  const t = audio.currentTime;
  if (audioWatchPrev === t) {
    audioWatchStall++;
    if (audioWatchStall >= 3 && audioReloadAttempts < AUDIO_RELOAD_MAX) {
      audioReloadAttempts++;
      bgLog(`audio watchdog reload attempt=${audioReloadAttempts} t=${t.toFixed(2)} ready=${audio.readyState}`);
      audio.load();
      audio.play().catch(() => {});
    }
  } else {
    audioWatchStall = 0;
  }
  audioWatchPrev = t;
}, 1000);

$('#btnPlay').addEventListener('click', togglePlay);
$('#btnNext').addEventListener('click', () => step(1));
$('#btnPrev').addEventListener('click', () => step(-1));
$('#btnSpatial').addEventListener('click', () => setSpatial(!spatialOn));
// 左上角小钮：隐藏/显示旋转唱片（状态记忆）
function applyVinylVisible() {
  document.body.classList.toggle('hide-vinyl', !!state.hideVinyl);
  $('#btnVinyl').title = state.hideVinyl ? '显示唱片' : '隐藏唱片';
}
function toggleVinyl() {
  state.hideVinyl = !state.hideVinyl;
  applyVinylVisible();
  persist();
}
// 只绑单一 click，避免 pointerdown/click 双触发把状态连翻两次
$('#btnVinyl').addEventListener('click', toggleVinyl);

// 自定义窗口控制：最小化 / 最大化还原 / 关闭
function applyMaxState(m) { document.body.classList.toggle('maximized', !!m); }
if (window.libAPI?.win) {
  libAPI.win.onMaxState(applyMaxState);
  libAPI.win.state().then(applyMaxState);
  $('#btnMin').addEventListener('click', () => libAPI.win.minimize());
  $('#btnMax').addEventListener('click', () => libAPI.win.toggleMax());
  $('#btnClose').addEventListener('click', () => libAPI.win.close());
}

const seek = $('#seek');
seek.addEventListener('input', () => {
  if (!currentTrack()) { seek.value = 0; seek.style.setProperty('--p', '0%'); return; }
  seeking = true;
  const dur = audio.duration || currentTrack()?.duration || 1;
  audio.currentTime = (seek.value / 100) * dur;
  seek.style.setProperty('--p', seek.value + '%');
});
seek.addEventListener('change', () => { seeking = false; state.position = audio.currentTime; persist(); });

// ---------- 键盘快捷键（仅播放器窗口内生效；改绑只改这里） ----------
// 每个动作绑定两个可选键，按任一即触发；不用 Ctrl，音量不绑键
const HOTKEYS = [
  { a: 'PageUp',   b: 'ArrowLeft',  act: 'prev' },
  { a: 'PageDown', b: 'ArrowRight', act: 'next' },
  { a: 'End',      b: 'ArrowDown',  act: 'playpause' },
];
const heldKeys = new Set();

let osdTimer = null;
function osd(text) {
  const el = $('#osd');
  if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => el.classList.remove('show'), 1200);
}

function runHotkey(act) {
  if (!tracks.length) { osd('曲库为空 · 等待导入'); return; }
  if (act === 'prev') { step(-1); osd('上一首 · ' + (currentTrack()?.title || '')); }
  else if (act === 'next') { step(1); osd('下一首 · ' + (currentTrack()?.title || '')); }
  else {
    const willPlay = audio.paused || !currentTrack();
    togglePlay();
    osd(willPlay ? '播放' : '暂停');
  }
}

// 全局快捷键（窗口后台/未聚焦时也能控制），动作复用 runHotkey
if (window.libAPI && typeof window.libAPI.onHotkey === 'function') {
  window.libAPI.onHotkey((act) => runHotkey(act));
}

window.addEventListener('keydown', (e) => {
  const t = e.target;
  const inField = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
  if (!inField) heldKeys.add(e.key);
  if (e.repeat || inField) return;            // 长按不连发；搜索框保留原行为
  const hit = HOTKEYS.find(h => e.key === h.a || e.key === h.b);
  if (!hit) return;
  e.preventDefault();
  runHotkey(hit.act);
});
window.addEventListener('keyup', (e) => heldKeys.delete(e.key));
window.addEventListener('blur', () => heldKeys.clear());

// ---------- 歌词（本地 LRC，逐行同步） ----------
let lyrLines = [], lyrIdx = -1;

function parseLRC(text) {
  // 双语约定：同一时间戳出现两行时，第一行=原文、第二行=中文释义
  const map = new Map();
  const re = /\[(\d+):(\d+(?:\.\d+)?)\]/g;
  for (const line of String(text).split(/\r?\n/)) {
    const tags = [...line.matchAll(re)];
    const txt = line.replace(re, '').trim();
    if (!tags.length || !txt) continue;
    for (const m of tags) {
      const t = (+m[1]) * 60 + (+m[2]);
      const key = t.toFixed(2);
      if (!map.has(key)) map.set(key, { t, text: txt, sub: '' });
      else { const e = map.get(key); if (!e.sub) e.sub = txt; }
    }
  }
  return [...map.values()].sort((a, b) => a.t - b.t);
}

// 双语 LRC 规范化：相邻"原文+中文译文"配到同一时间戳（兼容译文时间戳错开的文件）
function normalizeLrc(raw) {
  const pl = (l) => { const m = l.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/); return m ? { t: `[${m[1]}:${m[2]}]`, text: m[3] } : null; };
  const zh = (s) => /[一-鿿]/.test(s);
  const lines = raw.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const a = pl(lines[i]);
    if (!a) continue;
    const b = pl(lines[i + 1]);
    if (!zh(a.text) && b && zh(b.text)) { out.push(a.t + ' ' + a.text); out.push(a.t + ' ' + b.text); i++; }
    else out.push(a.t + ' ' + a.text);
  }
  return out.join('\n');
}

async function loadLyrics(id) {
  const t = tracks.find(x => x.id === id);
  let raw = '';
  if (t && t.lrcFile && window.libAPI && window.libAPI.readLrc) {
    try { raw = await window.libAPI.readLrc(t.lrcFile); } catch { raw = ''; }
  }
  lyrLines = raw ? parseLRC(normalizeLrc(raw)) : [];
  lyrIdx = -1;
  renderLyrics(true);
}

function renderLyrics(force) {
  const prev = $('#lyrPrev'), cur = $('#lyrCur'), next = $('#lyrNext'), sub = $('#lyrSub');
  if (!lyrLines.length) {
    prev.textContent = ''; next.textContent = ''; sub.textContent = '';
    cur.textContent = currentTrack() ? '暂无歌词 · 未提供 LRC' : '暂无歌词';
    cur.classList.add('empty');
    return;
  }
  cur.classList.remove('empty');
  let i = lyrLines.length - 1;
  while (i > 0 && lyrLines[i].t > audio.currentTime) i--;
  if (i === lyrIdx && !force) return;
  lyrIdx = i;
  prev.textContent = lyrLines[i - 1]?.text || '';
  cur.textContent = lyrLines[i].text;
  sub.textContent = lyrLines[i].sub || '';
  next.textContent = lyrLines[i + 1]?.text || '';
}

// ---------- 唱片封面编辑器：手动选图 + 圆形圈选裁切 ----------
const cmModal = $('#coverModal');
const cmStage = $('#cmStage');
const cmImg = $('#cmImg');
const cmFile = $('#cmFile');
let cmTrackId = null;
let cmView = { zoom: 1, panX: 0, panY: 0 };
let cmImage = new Image();

function cmStageSize() { return cmStage.clientWidth || 320; }

function cmResetView() { cmView = { zoom: 1, panX: 0, panY: 0 }; }

function cmDraw() {
  const S = cmStageSize();
  const iw = cmImage.naturalWidth || 1, ih = cmImage.naturalHeight || 1;
  const s0 = Math.min(S / iw, S / ih);
  const dw = iw * s0 * cmView.zoom, dh = ih * s0 * cmView.zoom;
  cmImg.style.width = dw + 'px';
  cmImg.style.height = dh + 'px';
  cmImg.style.left = ((S - dw) / 2 + cmView.panX) + 'px';
  cmImg.style.top = ((S - dh) / 2 + cmView.panY) + 'px';
}

function openCoverEditor(id) {
  const t = tracks.find(x => x.id === id);
  if (!t) return;
  cmTrackId = id;
  cmResetView();
  const src = t.cover && !t.cover.startsWith('data:image/svg') ? t.cover : '';
  if (src) { cmImage.onload = cmDraw; cmImg.src = src; cmImage.src = src; }
  else { cmImg.removeAttribute('src'); }
  cmModal.hidden = false;
}

function closeCoverEditor() { cmModal.hidden = true; cmTrackId = null; }

$('#cmPick').addEventListener('click', () => cmFile.click());
cmFile.addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!f) return;
  const rd = new FileReader();
  rd.onload = () => { cmImage.onload = cmDraw; cmImg.src = rd.result; cmImage.src = rd.result; cmResetView(); };
  rd.readAsDataURL(f);
});

// 拖动平移
let cmDrag = null;
cmStage.addEventListener('pointerdown', (e) => {
  cmDrag = { x: e.clientX, y: e.clientY };
  cmStage.setPointerCapture(e.pointerId);
});
cmStage.addEventListener('pointermove', (e) => {
  if (!cmDrag) return;
  cmView.panX += e.clientX - cmDrag.x;
  cmView.panY += e.clientY - cmDrag.y;
  cmDrag = { x: e.clientX, y: e.clientY };
  cmDraw();
});
const cmEnd = () => { cmDrag = null; };
cmStage.addEventListener('pointerup', cmEnd);
cmStage.addEventListener('pointerleave', cmEnd);
// 滚轮缩放（以画面中心为基准）
cmStage.addEventListener('wheel', (e) => {
  e.preventDefault();
  const nz = Math.min(3, Math.max(1, cmView.zoom * (e.deltaY < 0 ? 1.08 : 0.92)));
  cmView.zoom = nz;
  cmDraw();
}, { passive: false });

$('#cmCancel').addEventListener('click', closeCoverEditor);
cmModal.addEventListener('click', (e) => { if (e.target === cmModal) closeCoverEditor(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !cmModal.hidden) closeCoverEditor(); });

$('#cmOk').addEventListener('click', async () => {
  const t = tracks.find(x => x.id === cmTrackId);
  if (!t) { closeCoverEditor(); return; }
  if (!cmImage.naturalWidth) { osd('请先选择封面图片'); return; }
  const S = cmStageSize();
  const iw = cmImage.naturalWidth, ih = cmImage.naturalHeight;
  const s0 = Math.min(S / iw, S / ih);
  const side = Math.min(iw, ih) / cmView.zoom;
  let sx = iw / 2 - side / 2 - cmView.panX / (s0 * cmView.zoom);
  let sy = ih / 2 - side / 2 - cmView.panY / (s0 * cmView.zoom);
  sx = Math.max(0, Math.min(iw - side, sx));
  sy = Math.max(0, Math.min(ih - side, sy));
  const cv = document.createElement('canvas');
  cv.width = 480; cv.height = 480;
  cv.getContext('2d').drawImage(cmImage, sx, sy, side, side, 0, 0, 480, 480);
  const dataUrl = cv.toDataURL('image/jpeg', 0.82);
  let coverUrl = dataUrl;
  if (window.libAPI && window.libAPI.saveCover && t.folder) {
    const cp = await window.libAPI.saveCover(t.folder, dataUrl);
    if (cp) coverUrl = fileURL(cp);
  }
  t.cover = coverUrl;
  const imp = (state.imported || []).find(x => x.id === t.id);
  if (imp) imp.cover = coverUrl;
  persist(); render();
  if (!$('#importPanel').hidden) renderPanelLists();
  if (state.currentId === t.id) applyCenterArt(t);
  closeCoverEditor();
  osd('封面已更新 · ' + t.title);
});

// 顶部「唱片封面」按钮：给当前播放歌曲换封面
$('#btnCover').addEventListener('click', () => {
  const cur = currentTrack();
  if (!cur) { osd('先选择一首歌'); return; }
  openCoverEditor(cur.id);
});

// ---------- 渲染 ----------
function fmt(s) {
  if (!isFinite(s)) s = 0;
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

function rowHTML(t) {
  const active = t.id === state.currentId;
  return `<div class="row-wrap" data-wrap="${t.id}">
    <div class="track-row ${active ? 'active' : ''}" data-id="${t.id}">
      <img class="row-cover" src="${t.cover}" alt="" draggable="false" />
      <div class="row-meta">
        <div class="row-title">${t.title}</div>
        <div class="row-artist">${t.artist}</div>
      </div>
      <span class="row-dur">${fmt(t.duration)}</span>
    </div>
  </div>`;
}

// 歌曲行：左键播放，右键菜单删除，按住上下拖动排序
let suppressClick = false;
function rowUnder(y) {
  let hit = null;
  document.querySelectorAll('.row-wrap').forEach(w => {
    const z = w.getBoundingClientRect();
    if (y >= z.top && y <= z.bottom) hit = { id: w.dataset.wrap, before: y < z.top + z.height / 2 };
  });
  return hit;
}
function commitReorder(listEl) {
  const order = [...listEl.querySelectorAll('.row-wrap')].map(w => w.dataset.wrap);
  const lib = activeLibrary();
  const kept = lib.trackIds.filter(x => !order.includes(x));
  lib.trackIds = [...order, ...kept];
  persist(); render();
}
function bindRowEvents(listEl) {
  listEl.querySelectorAll('.track-row').forEach(row => {
    const id = row.dataset.id;
    const wrap = row.closest('.row-wrap');
    row.addEventListener('click', (e) => {
      if (suppressClick) { suppressClick = false; e.stopPropagation(); return; }
      playTrack(id);
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openTrackMenu(e, id);
    });
    row.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const startY = e.clientY;
      let moved = false;
      const move = (ev) => {
        if (!moved && Math.abs(ev.clientY - startY) > 8) { moved = true; row.classList.add('dragging'); }
        if (!moved) return;
        const over = rowUnder(ev.clientY);
        if (!over || over.id === id) return;
        const overWrap = [...listEl.querySelectorAll('.row-wrap')].find(w => w.dataset.wrap === over.id);
        if (!overWrap) return;
        if (over.before) listEl.insertBefore(wrap, overWrap);
        else listEl.insertBefore(wrap, overWrap.nextSibling);
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        row.classList.remove('dragging');
        if (moved) { suppressClick = true; commitReorder(listEl); }
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
  });
}

function deleteTrack(id) {
  const t = tracks.find(x => x.id === id);
  if (!t) return;
  (state.libraries || []).forEach(l => { l.trackIds = l.trackIds.filter(x => x !== id); });
  tracks = tracks.filter(x => x.id !== id);
  state.imported = (state.imported || []).filter(x => x.id !== id);
  // 移除该曲独立文件夹（音频 + 封面 + 歌词一并清掉）
  if (window.libAPI && t.folder) window.libAPI.removeTrack(t.folder);
  if (state.currentId === id) { audio.pause(); state.currentId = null; }
  persist();
  render();
  osd('已删除歌曲');
}

// ---------- 歌曲右键菜单：仅"删除歌曲" ----------
let ctxTrackId = null;
function openTrackMenu(e, id) {
  ctxTrackId = id;
  const m = $('#trackMenu');
  m.hidden = false;
  m.style.left = Math.min(e.clientX, window.innerWidth - 140) + 'px';
  m.style.top = Math.min(e.clientY, window.innerHeight - 50) + 'px';
}
function closeTrackMenu() { $('#trackMenu').hidden = true; ctxTrackId = null; }
$('#trackDel').addEventListener('click', () => {
  const id = ctxTrackId;
  closeTrackMenu();
  if (id) deleteTrack(id);
});
document.addEventListener('click', (e) => { if (!e.target.closest('#trackMenu')) closeTrackMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeTrackMenu(); });
window.addEventListener('blur', closeTrackMenu);

function renderLibTabs() {
  const el = $('#libTabs');
  el.innerHTML = (state.libraries || []).map(l =>
    `<button class="lib-chip ${l.id === activeLibrary().id ? 'on' : ''}" data-lib="${l.id}">${l.name}</button>`).join('');
  el.querySelectorAll('.lib-chip').forEach(c => {
    c.addEventListener('click', () => { state.activeLib = c.dataset.lib; persist(); render(); });
    c.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openCtxMenu(e, c.dataset.lib);
    });
  });
}

// ---------- 曲库右键菜单：弹出"删除曲库"按钮 ----------
let ctxLibId = null;
function openCtxMenu(e, id) {
  ctxLibId = id;
  const m = $('#ctxMenu');
  m.hidden = false;
  m.style.left = Math.min(e.clientX, window.innerWidth - 140) + 'px';
  m.style.top = Math.min(e.clientY, window.innerHeight - 50) + 'px';
}
function closeCtxMenu() { $('#ctxMenu').hidden = true; ctxLibId = null; }
$('#ctxDelLib').addEventListener('click', () => {
  const id = ctxLibId;
  closeCtxMenu();
  const lib = state.libraries.find(l => l.id === id);
  if (!lib) return;
  if (state.libraries.length <= 1) return osd('至少保留一个曲库');
  const ids = new Set(lib.trackIds);
  const others = state.libraries.filter(l => l.id !== id);
  // 仅移除没有其他曲库再引用的曲目；被别的曲库引用的保留
  tracks = tracks.filter(t => !ids.has(t.id) || others.some(l => l.trackIds.includes(t.id)));
  state.imported = state.imported.filter(x => !ids.has(x.id) || others.some(l => l.trackIds.includes(x.id)));
  state.libraries = state.libraries.filter(l => l.id !== id);
  // 整目录销毁该曲库自己的歌曲/封面，不动其他曲库
  if (window.libAPI && window.libAPI.removeFolder) window.libAPI.removeFolder(id);
  if (state.activeLib === id) state.activeLib = others[0]?.id || null;
  if (state.currentId && ids.has(state.currentId)) { audio.pause(); state.currentId = null; }
  persist(); render();
  osd(`已删除曲库「${lib.name}」及其歌曲`);
});
document.addEventListener('click', (e) => { if (!e.target.closest('#ctxMenu')) closeCtxMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCtxMenu(); });
window.addEventListener('blur', closeCtxMenu);

// ---------- 播放模式：单曲循环 / 顺序循环（单击切换，右键也可选） ----------
function repeatLabel(mode) { return mode === 'one' ? '单曲循环' : '顺序循环'; }
function renderRepeat() {
  const one = state.repeatMode === 'one';
  const btn = $('#btnRepeat');
  btn.textContent = repeatLabel(state.repeatMode);
  btn.classList.toggle('on', one);
  btn.title = one ? '单曲循环（单击切回顺序循环）' : '顺序循环：播完最后一首回到第一首（单击切换）';
}
function setRepeatMode(mode) {
  state.repeatMode = mode === 'one' ? 'one' : 'order';
  audio.loop = state.repeatMode === 'one';
  persist();
  renderRepeat();
  osd(state.repeatMode === 'one' ? '单曲循环' : '顺序循环');
}
function closeRepeatMenu() { $('#repeatMenu').hidden = true; }
// 左键单击直接切换，避免依赖右键菜单才发现模式没生效
$('#btnRepeat').addEventListener('click', (e) => {
  e.preventDefault();
  closeRepeatMenu();
  setRepeatMode(state.repeatMode === 'one' ? 'order' : 'one');
});
$('#btnRepeat').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const m = $('#repeatMenu');
  m.hidden = false;
  m.style.left = Math.min(e.clientX, window.innerWidth - 220) + 'px';
  m.style.top = Math.min(e.clientY, window.innerHeight - 70) + 'px';
});
$('#repeatMenu').querySelectorAll('.ctx-item').forEach(it => {
  it.addEventListener('click', () => {
    setRepeatMode(it.dataset.mode);
    closeRepeatMenu();
  });
});
document.addEventListener('click', (e) => { if (!e.target.closest('#repeatMenu') && !e.target.closest('#btnRepeat')) closeRepeatMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeRepeatMenu(); });
window.addEventListener('blur', closeRepeatMenu);
// 兼容旧版本存下的非法/缺失值，默认走顺序循环
if (state.repeatMode !== 'one' && state.repeatMode !== 'order') state.repeatMode = 'order';
audio.loop = state.repeatMode === 'one';
renderRepeat();

function render() {
  const list = listTracks();
  const listEl = $('#trackList');
  const emptyMsg = libTracks().length ? '没有找到歌曲' : '本分类为空 · 用下方加号添加';
  listEl.innerHTML = list.length ? list.map(rowHTML).join('') : `<div class="empty">${emptyMsg}</div>`;
  $('#libCount').textContent = `共 ${libTracks().length} 首`;
  renderLibTabs();
  bindRowEvents(listEl);
  updateNow();
  updateProgress();
  setSpinning();
}

// 黑胶中心图：优先用抠好的透明主体（covers/<id>-cut.png），没有则回退到圆形封面
let chipToken = 0;
function applyCenterArt(cur) {
  const token = ++chipToken;
  const chip = $('#vinylChip');
  const cover = $('#vinylCover');
  cover.src = cur.cover;

  const cutSrc = `covers/${cur.id}-cut.png`;
  const probe = new Image();
  probe.onload = () => {
    if (token !== chipToken) return;
    chip.src = cutSrc;
    chip.style.display = 'block';
    cover.style.opacity = '0';
  };
  probe.onerror = () => {
    if (token !== chipToken) return;
    chip.style.display = 'none';
    chip.removeAttribute('src');
    cover.style.opacity = '1';
  };
  probe.src = cutSrc;
}

function updateNow() {
  const cur = currentTrack();
  const chip = $('#vinylChip');
  const cover = $('#vinylCover');
  if (!cur) {
    $('#npTitle').textContent = '等待导入';
    $('#npArtist').textContent = '导入歌曲后开始播放';
    chip.style.display = 'none';
    chip.removeAttribute('src');
    cover.removeAttribute('src');
    cover.style.opacity = '0';
    return;
  }
  $('#npTitle').textContent = cur.title;
  $('#npArtist').textContent = `${cur.artist} · ${cur.album}`;
  applyCenterArt(cur);
}

function updateProgress() {
  const cur = currentTrack();
  if (!cur) {
    $('#durTime').textContent = '0:00';
    $('#curTime').textContent = '0:00';
    if (!seeking) { seek.value = 0; seek.style.setProperty('--p', '0%'); }
    return;
  }
  const dur = audio.duration || cur.duration;
  $('#durTime').textContent = fmt(dur);
  $('#curTime').textContent = fmt(audio.currentTime);
  const pct = dur ? (audio.currentTime / dur) * 100 : 0;
  if (!seeking) seek.value = pct;
  seek.style.setProperty('--p', pct + '%');
}

// ---------- 搜索：不直接跳转，弹出"歌名+所在曲库"，点曲库=切库并播放 ----------
function closeSearchPop() { const p = $('#searchPop'); p.hidden = true; p.innerHTML = ''; }
function renderSearchPop(q) {
  const pop = $('#searchPop');
  if (!q) { closeSearchPop(); return; }
  const k = q.toLowerCase();
  const matches = tracks.filter(t =>
    t.title.toLowerCase().includes(k) ||
    t.artist.toLowerCase().includes(k) ||
    t.album.toLowerCase().includes(k) ||
    t.genre.toLowerCase().includes(k)).slice(0, 20);
  pop.hidden = false;
  pop.innerHTML = matches.length ? matches.map(t => {
    const libs = (state.libraries || []).filter(l => l.trackIds.includes(t.id));
    return `<div class="sp-row">
      <div class="row-title">${t.title}</div>
      <div class="row-artist">${t.artist}</div>
      <div class="sp-libs">${libs.length ? libs.map(l => `<button class="sp-lib" data-id="${t.id}" data-lib="${l.id}">${l.name}</button>`).join('') : '<span class="sp-none">未归类</span>'}</div>
    </div>`;
  }).join('') : '<div class="sp-empty">无匹配歌曲</div>';
  pop.querySelectorAll('.sp-lib').forEach(b => {
    b.addEventListener('click', () => {
      state.activeLib = b.dataset.lib;
      persist();
      playTrack(b.dataset.id);
      $('#searchInput').value = '';
      closeSearchPop();
      render();
    });
  });
}
$('#searchInput').addEventListener('input', (e) => renderSearchPop(e.target.value.trim()));
$('#searchInput').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ''; closeSearchPop(); } });
document.addEventListener('click', (e) => {
  if (!e.target.closest('#searchPop') && !e.target.closest('#searchInput')) closeSearchPop();
});

// ---------- 导入歌曲（底部长加号：选路径 / 拖拽；复制进软件内部储存栏） ----------
const PLACEHOLDER_COVER = 'data:image/svg+xml;utf8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><defs><radialGradient id="g" cx="50%" cy="40%" r="70%"><stop offset="0%" stop-color="#2a3140"/><stop offset="100%" stop-color="#12151c"/></radialGradient></defs><rect width="200" height="200" fill="url(#g)"/><circle cx="100" cy="100" r="62" fill="none" stroke="#39415a" stroke-width="2"/><circle cx="100" cy="100" r="20" fill="#22d3ee" opacity="0.5"/><circle cx="100" cy="100" r="5" fill="#0b0d12"/></svg>');
const fileURL = (p) => 'file:///' + p.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
const absFromFileURL = (u) => {
  if (!u || !u.startsWith('file://')) return '';
  let p = decodeURIComponent(u.replace(/^file:\/\//, ''));
  if (p.startsWith('/')) p = p.slice(1);
  return p;
};
const joinRoot = (root, rel) => root.replace(/[\\/]+$/, '') + '/' + rel.replace(/^[\\/]+/, '');

// 便携化一次性迁移：把旧 AppData 目录下的绝对路径改写到新的便携数据根目录；
// 外部旧工程路径失效时，回退到内置封面（按文件名 slug 匹配）。
async function remapLegacyPaths() {
  if (!window.libAPI || !window.libAPI.root) return;
  let oldRoot = '', newRoot = '';
  try { oldRoot = await window.libAPI.legacyRoot(); newRoot = await window.libAPI.root(); } catch { return; }
  if (!oldRoot || !newRoot) return;
  const remapAbs = (p) => {
    if (!p) return p;
    if (p.startsWith(oldRoot)) return joinRoot(newRoot, p.slice(oldRoot.length));
    return p;
  };
  const fixCover = async (t) => {
    if (!t.cover || t.cover.startsWith('data:')) return;
    let abs = absFromFileURL(t.cover);
    if (!abs) return;
    abs = remapAbs(abs);
    if (abs.startsWith(newRoot)) { t.cover = fileURL(abs); return; }
    const ok = await window.libAPI.exists(abs).catch(() => false);
    if (ok) { t.cover = fileURL(abs); return; }
    const base = abs.split(/[\\/]/).pop() || '';
    const m = /^cover-(.+?)\.(png|jpe?g|webp)$/i.exec(base);
    if (m) t.cover = `covers/cover-${m[1]}.${m[2].toLowerCase()}`;
  };
  const fixTrack = (t) => {
    t.path = remapAbs(t.path);
    t.folder = remapAbs(t.folder);
    t.lrcFile = remapAbs(t.lrcFile);
    if (t.path) t.src = fileURL(t.path);
  };
  for (const t of tracks) { fixTrack(t); await fixCover(t); }
  for (const t of state.imported) { fixTrack(t); await fixCover(t); }
}

// 启动对账：旧记录里路径失效或文件夹改名的曲目，按名称匹配磁盘实际文件并重写 path/folder/lrcFile/cover
async function repairPaths() {
  if (!window.libAPI || !window.libAPI.listLib) return;
  let entries = [];
  try { entries = await window.libAPI.listLib(); } catch { return; }
  if (!entries.length) return;
  const norm = (s) => String(s || '').replace(/[\\/:*?"<>|.\s]+/g, '').toLowerCase();
  const audioExt = /\.(mp3|wav|flac|m4a|ogg|aac)$/i;
  const coverExt = /\.(jpe?g|png|webp)$/i;
  const lrcExt = /\.lrc$/i;
  const byName = new Map(entries.map(e => [norm(e.name), e]));
  const fix = async (t) => {
    const ok = t.path ? await window.libAPI.exists(t.path).catch(() => false) : false;
    if (ok) return;
    let e = byName.get(norm(`${t.artist} - ${t.title}`)) || byName.get(norm(t.srcName));
    if (!e) e = entries.find(x => norm(x.name) === norm(t.srcName));
    if (!e) return;
    const audio = e.files.find(f => audioExt.test(f));
    const cover = e.files.find(f => coverExt.test(f));
    const lrc = e.files.find(f => lrcExt.test(f));
    if (audio) { t.path = audio; t.src = fileURL(audio); t.folder = e.folder; }
    if (lrc) t.lrcFile = lrc;
    if (cover) t.cover = fileURL(cover);
  };
  for (const t of tracks) await fix(t);
  for (const t of state.imported) await fix(t);
}

// 内置兜底封面回绑本地：记录仍引用程序内置 covers/cover-*.png 时，
// 若曲目文件夹内已存在封面图（cover-cut.* 优先），改绑本地文件，使封面随曲库留存。
async function rebindBuiltInCovers() {
  if (!window.libAPI || !window.libAPI.listLib) return;
  let entries = [];
  try { entries = await window.libAPI.listLib(); } catch { return; }
  if (!entries.length) return;
  const coverExt = /\.(jpe?g|png|webp)$/i;
  const cutExt = /cover-cut\.(jpe?g|png|webp)$/i;
  const norm = (s) => String(s || '').replace(/[\\/:*?"<>|.\s]+/g, '').toLowerCase();
  const byName = new Map(entries.map(e => [norm(e.name), e]));
  const pickFolder = (t) => {
    if (t.folder) return t.folder;
    const e = byName.get(norm(`${t.artist} - ${t.title}`)) || byName.get(norm(t.srcName));
    return e ? e.folder : null;
  };
  const bind = async (t) => {
    if (!t.cover || !/^covers\/cover-.+\.(png|jpe?g|webp)$/i.test(t.cover)) return;
    const folder = pickFolder(t);
    if (!folder) return;
    let files = [];
    try { files = await window.libAPI.listFolder(folder); } catch { return; }
    if (!files || !files.length) return;
    const cover = files.find(f => cutExt.test(f)) || files.find(f => coverExt.test(f));
    if (cover) t.cover = fileURL(cover);
  };
  for (const t of tracks) await bind(t);
  for (const t of state.imported) await bind(t);
}

// 启动扫描：全新安装 / 换目录后，把便携库里已经存在、但登记表里还没有的曲目自动补进来。
// 与手动导入走同一套字段解析；按路径 + 文件名/大小去重，避免重复入库。
async function scanLibrary() {
  if (!window.libAPI || !window.libAPI.listLib) return;
  let entries = [];
  try { entries = await window.libAPI.listLib(); } catch { return; }
  if (!entries.length) return;
  const audioExt = /\.(mp3|wav|flac|m4a|ogg|aac)$/i;
  const coverExt = /\.(jpe?g|png|webp)$/i;
  const lrcExt = /\.lrc$/i;
  const existingPath = new Set(tracks.map(t => t.path));
  const existingKey = new Set(tracks.map(t => `${t.srcName}|${t.size}`));
  const added = [];
  for (const e of entries) {
    const files = e.files || [];
    const audio = files.find(f => audioExt.test(f));
    if (!audio || existingPath.has(audio)) continue;
    const cover = files.find(f => coverExt.test(f));
    const lrc = files.find(f => lrcExt.test(f));
    const baseName = (audio.split(/[\\/]/).pop() || '').replace(/\.[^.]+$/, '');
    let size = 0;
    try { size = window.libAPI.statSize ? await window.libAPI.statSize(audio) : 0; } catch { size = 0; }
    if (existingKey.has(`${baseName}|${size}`)) continue;
    const parts = baseName.split(' - ');
    const id = 'imp' + Date.now() + '_' + added.length;
    added.push({
      id, ch: String(tracks.length + added.length + 1).padStart(2, '0'),
      genre: '本地',
      title: parts.length === 2 ? parts[1].trim() : baseName,
      artist: parts.length === 2 ? parts[0].trim() : '未知歌手',
      album: '本地导入', duration: 0,
      cover: cover ? fileURL(cover) : PLACEHOLDER_COVER,
      src: fileURL(audio), path: audio,
      folder: e.folder || null, lrcFile: lrc || null,
      srcName: audio.split(/[\\/]/).pop() || '', size,
    });
  }
  if (!added.length) return;
  tracks = tracks.concat(added);
  state.imported = (state.imported || []).concat(added);
  const lib = state.libraries[0];
  if (lib) added.forEach(t => lib.trackIds.push(t.id));
  persist();
}

async function importFiles(files) {
  const fileArr = [...files];
  const srcOf = (f) => (window.libAPI && typeof window.libAPI.pathFor === 'function') ? window.libAPI.pathFor(f) : f.path;
  const paths = fileArr.map(srcOf).filter(Boolean);
  if (!paths.length) { osd('未读取到有效文件'); return; }
  // 复制前按“文件名 + 大小”识别重复，避免把同一首歌再复制一份进内部目录
  const existing = new Set(tracks.map(t => `${t.srcName}|${t.size}`));
  const dupFiles = fileArr.filter(f => existing.has(`${f.name}|${f.size}`));
  const freshFiles = fileArr.filter(f => !existing.has(`${f.name}|${f.size}`));
  let stillAdd = false;
  if (dupFiles.length) stillAdd = await askDuplicates(dupFiles.map(f => f.name));
  const toImport = stillAdd ? fileArr : freshFiles;
  if (!toImport.length) { osd('歌曲已在库中'); return; }
  const importPaths = toImport.map(srcOf).filter(Boolean);
  const lib = activeLibrary();
  let entries;
  if (window.libAPI) {
    try { entries = await window.libAPI.copy(importPaths, lib.id); }   // 复制进该曲库的内部独立文件夹
    catch { entries = importPaths.map(p => ({ audio: p, name: p.split(/[\\/]/).pop() })); }
  } else {
    entries = importPaths.map(p => ({ audio: p, name: p.split(/[\\/]/).pop() }));  // 无桥时回退引用
  }
  try {
    const added = [];
    for (const en of entries) {
      const audio = en.audio || en.dest;
      if (tracks.some(t => t.path === audio)) continue;   // 兜底去重
      const id = 'imp' + Date.now() + '_' + added.length;
      const baseName = (en.name || '').replace(/\.[^.]+$/, '');
      const parts = baseName.split(' - ');
      const t = {
        id, ch: String(tracks.length + added.length + 1).padStart(2, '0'),
        genre: '本地',
        title: parts.length === 2 ? parts[1].trim() : baseName,
        artist: parts.length === 2 ? parts[0].trim() : '未知歌手',
        album: '本地导入', duration: 0,
        cover: en.cover ? fileURL(en.cover) : PLACEHOLDER_COVER,
        src: fileURL(audio), path: audio,
        folder: en.folder || null, lrcFile: en.lrc || null,
        srcName: en.name || '', size: en.size || 0,
      };
      added.push(t);
      lib.trackIds.push(id);
    }
    if (!added.length) { osd('歌曲已在库中'); return; }
    tracks = tracks.concat(added);
    state.imported = (state.imported || []).concat(added);
    persist();
    render();
    if (!$('#importPanel').hidden) renderPanelLists();
    osd(`已导入 ${added.length} 首到「${lib.name}」`);
    if (!state.currentId) playTrack(added[0].id);
  } catch (e) {
    console.error('import failed', e);
    osd('导入失败：' + String(e && e.message || e));
  }
}

$('#fileInput').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) importFiles(files);
});
// 拖拽导入：拖到加号/窗口任意处松手
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('#btnImport').classList.add('drop'); });
window.addEventListener('dragleave', (e) => { e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; $('#btnImport').classList.remove('drop'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; $('#btnImport').classList.remove('drop');
  if (e.dataTransfer && e.dataTransfer.files.length) importFiles(e.dataTransfer.files);
});

// ---------- 统一导入面板：歌曲 / 歌词 / 封面 ----------
let pendingLrcId = null;

function openImportPanel() { $('#importPanel').hidden = false; renderPanelLists(); }
function closeImportPanel() { $('#importPanel').hidden = true; }

function renderPanelLists() {
  const list = listTracks();
  const songBox = $('#ipList'), lrcBox = $('#ipLrcList'), covBox = $('#ipCoverList');
  const meta = (t) => `<div class="row-meta"><div class="row-title">${t.title}</div><div class="row-artist">${t.artist}</div></div>`;
  songBox.innerHTML = list.length ? list.map(t => `
    <div class="ip-row"><img class="row-cover" src="${t.cover}" alt="" draggable="false"/>${meta(t)}</div>`).join('')
    : '<div class="empty">曲库为空，先在上方选择音频</div>';
  lrcBox.innerHTML = list.length ? list.map(t => `
    <div class="ip-row">${meta(t)}<span class="ip-status ${t.lrcFile ? 'on' : ''}">${t.lrcFile ? '已挂歌词' : '默认空'}</span><button class="cm-btn ghost ip-lrc-btn" data-lrc="${t.id}">选歌词</button></div>`).join('')
    : '<div class="empty">暂无歌曲可挂歌词</div>';
  covBox.innerHTML = list.length ? list.map(t => `
    <div class="ip-row"><img class="row-cover" src="${t.cover}" alt="" draggable="false"/>${meta(t)}<button class="cm-btn ghost ip-cov-btn" data-cov="${t.id}">选封面</button></div>`).join('')
    : '<div class="empty">暂无歌曲可换封面</div>';
  lrcBox.querySelectorAll('[data-lrc]').forEach(b => b.addEventListener('click', () => {
    pendingLrcId = b.dataset.lrc; $('#lrcInput').click();
  }));
  covBox.querySelectorAll('[data-cov]').forEach(b => b.addEventListener('click', () => {
    openCoverEditor(b.dataset.cov);
  }));
}

// 重复导入确认：返回 true=仍加入重复，false=跳过
let dupResolver = null;
function askDuplicates(names) {
  return new Promise(resolve => {
    dupResolver = resolve;
    $('#dupBody').innerHTML = names.map(n => `<div class="vm-row"><span class="vm-row-title">${escapeHtml(n)}</span></div>`).join('');
    $('#dupModal').hidden = false;
  });
}
function resolveDup(decision) {
  $('#dupModal').hidden = true;
  if (dupResolver) { dupResolver(decision); dupResolver = null; }
}
$('#dupSkip').addEventListener('click', () => resolveDup(false));
$('#dupAdd').addEventListener('click', () => resolveDup(true));
$('#dupClose').addEventListener('click', () => resolveDup(false));

$('#btnImport').addEventListener('click', openImportPanel);
$('#ipClose').addEventListener('click', closeImportPanel);
$('#importPanel').addEventListener('click', (e) => { if (e.target === $('#importPanel')) closeImportPanel(); });
$('#ipPickAudio').addEventListener('click', () => $('#fileInput').click());

// 面板内拖拽导入
const ipDrop = $('#ipDrop');
ipDrop.addEventListener('dragover', (e) => e.preventDefault());
ipDrop.addEventListener('drop', (e) => {
  e.preventDefault(); e.stopPropagation();
  if (e.dataTransfer && e.dataTransfer.files.length) importFiles(e.dataTransfer.files);
});

// 逐首挂歌词：写入该曲文件夹的 lyrics.lrc，状态只记文件路径
$('#lrcInput').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!f) return;
  const rd = new FileReader();
  rd.onload = async () => {
    const t = tracks.find(x => x.id === pendingLrcId);
    if (!t) return;
    const text = String(rd.result || '');
    let lrcPath = null;
    if (window.libAPI && window.libAPI.writeLrc && t.folder) lrcPath = await window.libAPI.writeLrc(t.folder, text);
    t.lrcFile = lrcPath;
    const imp = (state.imported || []).find(x => x.id === t.id);
    if (imp) imp.lrcFile = lrcPath;
    delete t.lrcText;
    if (imp) delete imp.lrcText;
    persist();
    if (state.currentId === t.id) loadLyrics(t.id);
    render();
    renderPanelLists();
    osd('歌词已更新 · ' + t.title);
  };
  rd.readAsText(f);
});

// ---------- 顶部加号 = 新建曲库分类 ----------
$('#btnAdd').addEventListener('click', () => {
  const tabs = $('#libTabs');
  if (tabs.querySelector('.lib-new-input')) return;
  const inp = document.createElement('input');
  inp.className = 'lib-new-input';
  inp.placeholder = '分类名…';
  inp.maxLength = 12;
  tabs.appendChild(inp);
  inp.focus();
  const commit = () => {
    const name = inp.value.trim();
    inp.remove();
    if (!name) return;
    const lib = { id: 'lib' + Date.now(), name, trackIds: [] };
    state.libraries.push(lib);
    state.activeLib = lib.id;
    persist(); render();
    osd(`已新建分类「${name}」`);
  };
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commit();
    if (e.key === 'Escape') inp.remove();
  });
  inp.addEventListener('blur', () => setTimeout(() => inp.remove(), 120));
});

// 旧平铺布局迁入“每首歌独立文件夹”，重写 path/src/folder/cover；旧 lrcText 补落成 lyrics.lrc
async function migratePaths() {
  if (!window.libAPI || !window.libAPI.migrateToFolders) return;
  try {
    const moved = await window.libAPI.migrateToFolders();
    if (!moved || !moved.length) return;
    const map = new Map(moved.map(m => [m.from, m]));
    const rewrite = (t) => {
      const m = map.get(t.path);
      if (m) {
        t.path = m.to; t.src = fileURL(m.to); t.folder = m.folder;
        if (m.coverTo) t.cover = fileURL(m.coverTo);
        if (!t.srcName) t.srcName = m.name || '';
        if (!t.size) t.size = m.size || 0;
      }
    };
    const restLrc = async (t) => {
      if (t.lrcText && t.folder && window.libAPI.writeLrc) {
        try {
          const p = await window.libAPI.writeLrc(t.folder, t.lrcText);
          if (p) t.lrcFile = p;
        } catch {}
      }
      delete t.lrcText;
      // 旧记录里的真实 data URL 封面补落盘为文件，状态改记文件路径
      if (t.folder && t.cover && t.cover.startsWith('data:image/') && t.cover !== PLACEHOLDER_COVER && window.libAPI.saveCover) {
        try {
          const cp = await window.libAPI.saveCover(t.folder, t.cover);
          if (cp) t.cover = fileURL(cp);
        } catch {}
      }
    };
    for (const t of tracks) { rewrite(t); await restLrc(t); }
    for (const t of state.imported) { rewrite(t); await restLrc(t); }
    persist();
  } catch {}
}

// ---------- 曲库完整性校验（启动轻量一次 + 每 3 个月复核） ----------
const VALIDATE_INTERVAL = 90 * 24 * 60 * 60 * 1000; // 3 个月
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function validateList() {
  return tracks.map(t => ({ id: t.id, title: t.title, path: t.path, cover: t.cover, lrcFile: t.lrcFile }));
}
async function runValidation(prompt) {
  if (!window.libAPI || !window.libAPI.validate) return null;
  let report = null;
  try { report = await window.libAPI.validate(validateList()); } catch { return null; }
  state.lastValidate = Date.now();
  persist();
  if (prompt && report) showValidateModal(report);
  return report;
}
function showValidateModal(report) {
  const sum = $('#vmSummary'); const body = $('#vmBody'); const modal = $('#validateModal');
  if (!sum || !body || !modal) return;
  const nA = report.audioMissing.length, nC = report.coverMissing.length, nE = report.externalRef.length;
  sum.textContent = `共 ${report.total} 首 · 音频缺失 ${nA} · 封面缺失 ${nC} · 外部引用 ${nE}`;
  const row = (title, sub) => `<div class="vm-row"><span class="vm-row-title">${escapeHtml(title)}</span><span class="vm-row-sub">${escapeHtml(sub)}</span></div>`;
  const groups = [];
  if (nA) groups.push(`<div class="vm-group"><div class="vm-gt">缺失音频</div>${report.audioMissing.map(x => row(x.title, x.path)).join('')}</div>`);
  if (nC) groups.push(`<div class="vm-group"><div class="vm-gt">缺失封面</div>${report.coverMissing.map(x => row(x.title, x.cover)).join('')}</div>`);
  if (nE) groups.push(`<div class="vm-group"><div class="vm-gt">外部引用（未存内部副本）</div>${report.externalRef.map(x => row(x.title, x.path)).join('')}</div>`);
  body.innerHTML = groups.length ? groups.join('') : '<div class="vm-ok">未发现缺失文件，曲库完好。</div>';
  modal.hidden = false;
}

// ---------- 启动 ----------
async function init() {
  loadState();
  // 状态读入后按真实模式回填按钮文案与 audio.loop，避免重启后按钮显示与实际模式不一致
  if (state.repeatMode !== 'one' && state.repeatMode !== 'order') state.repeatMode = 'order';
  audio.loop = state.repeatMode === 'one';
  renderRepeat();
  spatialOn = !!state.spatial;
  updateSpatialUI();
  tracks = TRACK_DEFS.map(d => ({ ...d })).concat((state.imported || []).map(d => ({ ...d })));
  // 分类初始化 / 旧数据迁移：未归类的歌归入默认曲库
  if (!state.libraries || !state.libraries.length) state.libraries = [{ id: 'lib0', name: '默认曲库', trackIds: [] }];
  const known = new Set(state.libraries.flatMap(l => l.trackIds));
  tracks.forEach(t => { if (!known.has(t.id)) state.libraries[0].trackIds.push(t.id); });
  if (!state.libraries.find(l => l.id === state.activeLib)) state.activeLib = state.libraries[0].id;
  if (!tracks.find(t => t.id === state.currentId)) state.currentId = tracks[0]?.id ?? null;

  await remapLegacyPaths();
  await repairPaths();
  await rebindBuiltInCovers();
  await migratePaths();
  await scanLibrary();

  // 回填旧曲目去重所需的文件名 / 文件大小（缺失则按磁盘文件补）
  const backfill = async (t) => {
    if (!t.srcName && t.path) t.srcName = t.path.split(/[\\/]/).pop();
    if (!t.size && t.path && window.libAPI && window.libAPI.statSize) {
      try { t.size = await window.libAPI.statSize(t.path); } catch { t.size = 0; }
    }
  };
  for (const t of tracks) await backfill(t);
  for (const t of state.imported) await backfill(t);
  persist();

  // 曲库完整性：启动静默校验一次；弹窗只在用户尚未看过时弹出一次，关闭后周期检查不再打扰
  const report = await runValidation(false);
  const hasIssue = report && (report.audioMissing.length || report.coverMissing.length || report.externalRef.length);
  const due = !state.lastValidate || (Date.now() - state.lastValidate) >= VALIDATE_INTERVAL;
  if (!state.validateSeen && (due || hasIssue)) {
    showValidateModal(report || { total: tracks.length, audioMissing: [], coverMissing: [], externalRef: [] });
    state.validateSeen = true;
    persist();
  }
  setInterval(() => runValidation(false), VALIDATE_INTERVAL);

  const dismissValidate = () => {
    state.validateSeen = true;
    persist();
    $('#validateModal').hidden = true;
  };
  $('#vmClose')?.addEventListener('click', dismissValidate);
  $('#vmOk')?.addEventListener('click', dismissValidate);
  $('#vmOpen')?.addEventListener('click', () => { if (window.libAPI && window.libAPI.openFolder) window.libAPI.openFolder(state.activeLib); });

  loadBg();
  applyTimeTheme();
  applyVinylVisible();
  resizeCanvas();
  requestAnimationFrame(drawBackground);
  setInterval(applyTimeTheme, 60000);

  render();
  ensureSource();
  loadLyrics(state.currentId);
}
init();
