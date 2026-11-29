// viewer.js — просмотр чертежа в браузере.
//
// Вся логика разбора и геометрии — в wasm-ядре (kbsCoreWeb). Здесь только:
//   * загрузка манифеста и шрифтов поставки;
//   * разбор буфера сцены (формат — см. комментарий к scene_buffer в ядре);
//   * рисование на Canvas2D;
//   * зум, панорама.

window.__kbsVersion = 10;

// Адреса файлов и id элементов. По умолчанию — рядом с viewer.js и обычные id;
// на чужой странице (Тильда) они могут совпасть с чужими — тогда их задают
// через `window.KBS.ids`: { canvas, status, name, drop, file, fit }.
const CFG = window.KBS || {};
const IDS = CFG.ids || {};
const byId = (key, fallback) => document.getElementById(IDS[key] || fallback);
const canvas = byId('canvas', 'cv');
const ctx = canvas.getContext('2d');
const statusEl = byId('status', 'status');
const nameEl = byId('name', 'name');
const dropEl = byId('drop', 'drop');

// Откуда брать файлы, если адреса не заданы явно:
//   window.KBS = { pkg, wasm, manifest, fonts, fontsMap, ids }.
const SELF = new URL('.', import.meta.url);
// Адреса из конфигурации могут быть относительными — считаем их от страницы
// (document.baseURI), как ожидает человек, а не от папки скрипта.
const abs = (u) => new URL(u, document.baseURI).href;
const PKG_URL = CFG.pkg ? abs(CFG.pkg) : new URL('pkg/kbsCoreWeb.js', SELF).href;
const WASM_URL = CFG.wasm ? abs(CFG.wasm) : new URL('pkg/kbsCoreWeb_bg.wasm', SELF).href;
const MANIFEST_URL = CFG.manifest ? abs(CFG.manifest) : new URL('manifest.json', SELF).href;
const FONTS_URL = CFG.fonts ? abs(CFG.fonts) : new URL('Fonts/', SELF).href;
const FONTS_MAP = Object.fromEntries(
  Object.entries(CFG.fontsMap || {}).map(([k, v]) => [k, abs(v)]),
);

// Версия берётся из адреса самого скрипта (index.html: viewer.js?v=7) и тот же
// `?v` уходит и модулю wasm, и файлу .wasm. Иначе после выкладки браузер легко
// склеивает свежий viewer.js со старым `pkg` или свежий glue со старым `.wasm`
// из кэша — и страница молча остаётся пустой.
const V = new URL(import.meta.url).searchParams.get('v') || '1';
const withV = (u) => u + (u.includes('?') ? '&' : '?') + 'v=' + V;

// Ошибки запуска — в строку состояния, а не в тишину: пустая тёмная страница
// не говорит человеку ничего.
let wasm;
try {
  wasm = await import(withV(PKG_URL));
} catch (e) {
  statusEl.textContent = 'ядро не загрузилось: ' + ((e && e.message) || e);
  throw e;
}
const init = (mod) => wasm.default(mod ?? withV(WASM_URL));
const { scene_buffer, demo_scene, fonts_manifest, add_font, core_abi_version } = wasm;

const BG = '#1b1d21';
const FG = '#e8e8e8';           // «цвет темы» для ACI 7
const KINDS = { LINE: 1, ARC: 2, CIRCLE: 3, ELLIPSE: 4, POINT: 5, POLYGON: 6, CLIP: 7, CLIPEND: 8, TEXT: 9, TEXT_PATH: 10 };

let scene = null;               // { prims, runs, bbox }
let view = { scale: 1, ox: 0, oy: 0 };
window.__view = view;           // для проверок инструментами
let ttfFamily = null;           // FontFace для TTF-текста

// ── загрузка данных ──────────────────────────────────────────────────

async function loadFonts() {
  try {
    const man = await (await fetch(MANIFEST_URL, { cache: 'no-store' })).text();
    fonts_manifest(man);
    // fontsMap — когда файлы лежат в разных папках (хранилище Тильды):
    // каждый шрифт по своему адресу.
    const urlOf = (f) => FONTS_MAP[f] || FONTS_URL + f;
    for (const f of ['Arias.ttf', 'Gost2304A.shx']) {
      const res = await fetch(urlOf(f), { cache: 'no-store' });
      if (!res.ok) continue;
      const bytes = new Uint8Array(await res.arrayBuffer());
      add_font(f, bytes);
    }
    // Шрифт для рисования TTF-текста средствами браузера (запасной путь).
    try {
      const face = new FontFace('KbArias', `url(${urlOf('Arias.ttf')})`);
      await face.load();
      document.fonts.add(face);
      ttfFamily = 'KbArias';
    } catch {
      ttfFamily = 'Arial';
    }
  } catch (e) {
    statusEl.textContent = 'шрифты: ' + e.message;
  }
}

// Экстремум квадратичной кривой p0→c→p1 по одной оси: параметр t или null.
function qparam(p0, c, p1) {
  const d = p0 - 2 * c + p1;
  if (Math.abs(d) < 1e-12) return null;
  const t = (p0 - c) / d;
  return t > 0 && t < 1 ? t : null;
}
function quadX(p0, c, p1, t) {
  const u = 1 - t;
  return u * u * p0 + 2 * u * t * c + t * t * p1;
}
const quadY = quadX;

// Точка экстремума по X — координата X (для проверки на минимум/максимум в bump).
function qext(p0, c, p1) {
  const t = qparam(p0, c, p1);
  return t === null ? null : quadX(p0, c, p1, t);
}

// ── разбор буфера сцены ──────────────────────────────────────────────

function parseScene(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = String.fromCharCode(buf[0], buf[1], buf[2], buf[3]);
  if (magic !== 'KBSW') throw new Error('ядро вернуло ошибку разбора');

  let p = 6;
  const count = dv.getUint32(p, true); p += 4;
  const runCount = dv.getUint32(p, true); p += 4;

  const prims = [];
  const bbox = [Infinity, Infinity, -Infinity, -Infinity];
  const grow = (x, y) => {
    if (x < bbox[0]) bbox[0] = x;
    if (y < bbox[1]) bbox[1] = y;
    if (x > bbox[2]) bbox[2] = x;
    if (y > bbox[3]) bbox[3] = y;
  };
  const f32 = () => { const v = dv.getFloat32(p, true); p += 4; return v; };

  for (let i = 0; i < count; i++) {
    const kind = dv.getUint8(p); p += 1;
    const flags = dv.getUint8(p); p += 1;
    const rgb = dv.getUint32(p, true); p += 4;
    const width = f32();
    const dashLen = dv.getUint16(p, true); p += 2;
    const dash = new Array(dashLen);
    for (let d = 0; d < dashLen; d++) dash[d] = f32();

    const prim = { kind, flags, rgb, width, dash };
    switch (kind) {
      case KINDS.LINE:
        prim.a = [f32(), f32()]; prim.b = [f32(), f32()];
        grow(prim.a[0], prim.a[1]); grow(prim.b[0], prim.b[1]);
        break;
      case KINDS.ARC:
        prim.c = [f32(), f32()]; prim.r = f32(); prim.a0 = f32(); prim.a1 = f32();
        prim.ccw = dv.getUint8(p) === 1; p += 1;
        grow(prim.c[0] - prim.r, prim.c[1] - prim.r);
        grow(prim.c[0] + prim.r, prim.c[1] + prim.r);
        break;
      case KINDS.CIRCLE:
        prim.c = [f32(), f32()]; prim.r = f32();
        grow(prim.c[0] - prim.r, prim.c[1] - prim.r);
        grow(prim.c[0] + prim.r, prim.c[1] + prim.r);
        break;
      case KINDS.ELLIPSE:
        prim.c = [f32(), f32()]; prim.major = [f32(), f32()];
        prim.ratio = f32(); prim.t0 = f32(); prim.t1 = f32();
        {
          const rx = Math.hypot(prim.major[0], prim.major[1]);
          const ry = rx * prim.ratio;
          grow(prim.c[0] - rx, prim.c[1] - ry);
          grow(prim.c[0] + rx, prim.c[1] + ry);
        }
        break;
      case KINDS.POINT:
        prim.p = [f32(), f32()];
        grow(prim.p[0], prim.p[1]);
        break;
      case KINDS.POLYGON: {
        const n = dv.getUint32(p, true); p += 4;
        prim.pts = new Array(n);
        for (let k = 0; k < n; k++) {
          const x = f32(), y = f32();
          prim.pts[k] = [x, y];
          grow(x, y);
        }
        break;
      }
      case KINDS.CLIP:
        prim.a = [f32(), f32()]; prim.b = [f32(), f32()];
        break;
      case KINDS.CLIPEND:
        break;
      case KINDS.TEXT: {
        prim.run = dv.getUint32(p, true); p += 4;
        break;
      }
      case KINDS.TEXT_PATH: {
        // Контуры глифов уже в мировых координатах: строим путь один раз,
        // при зум/панораме перерисовываем его без разбора.
        prim.run = dv.getUint32(p, true); p += 4;
        const n = dv.getUint32(p, true); p += 4;
        const path = new Path2D();
        let opened = false;
        let cur = [0, 0];
        // Габарит для сверки с десктопом и для «вписать».
        let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
        const bump = (x, y) => {
          if (x < bx0) bx0 = x;
          if (y < by0) by0 = y;
          if (x > bx1) bx1 = x;
          if (y > by1) by1 = y;
        };
        for (let k = 0; k < n; k++) {
          const t = dv.getUint8(p); p += 1;
          if (t === 2) {
            const cx = f32(), cy = f32(), x = f32(), y = f32();
            path.quadraticCurveTo(cx, cy, x, y);
            // Габарит: точный экстремум квадратичной кривой по каждой оси -
            // иначе габарит «плывёт» и сверка с Skia даёт мнимую разницу.
            const ax = qext(cur[0], cx, x);
            if (ax !== null) bump(ax, quadY(cur[1], cy, y, qparam(cur[0], cx, x)));
            const ay = qext(cur[1], cy, y);
            if (ay !== null) bump(quadX(cur[0], cx, x, qparam(cur[1], cy, y)), ay);
            bump(x, y);
            cur = [x, y];
          } else {
            const x = f32(), y = f32();
            if (t === 0) {
              if (opened) path.closePath();
              path.moveTo(x, y);
              opened = true;
            } else {
              path.lineTo(x, y);
            }
            bump(x, y);
            cur = [x, y];
          }
        }
        if (opened) path.closePath();
        prim.path = path;
        prim.bb = [bx0, by0, bx1, by1];
        break;
      }
      default:
        throw new Error('неизвестный вид примитива ' + kind);
    }
    prims.push(prim);
  }

  // Таблица TTF-прогонов.
  const runs = new Array(runCount);
  const str = () => {
    const len = dv.getUint32(p, true); p += 4;
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset + p, len);
    p += len;
    return new TextDecoder().decode(bytes);
  };
  for (let i = 0; i < runCount; i++) {
    const r = {};
    r.x = f32(); r.y = f32(); r.em = f32(); r.rot = f32();
    r.wf = f32(); r.obl = f32(); r.advance = f32(); r.cap = f32();
    r.flags = dv.getUint32(p, true); p += 4;
    r.rgb = dv.getUint32(p, true); p += 4;
    r.text = str();
    r.file = str();
    runs[i] = r;
  }

  return { prims, runs, bbox };
}

// ── рисование ────────────────────────────────────────────────────────

function resize() {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}

function fit() {
  if (!scene) return;
  const [x0, y0, x1, y1] = scene.bbox;
  if (![x0, y0, x1, y1].every(Number.isFinite)) return;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const mw = Math.max(x1 - x0, 1e-6), mh = Math.max(y1 - y0, 1e-6);
  const s = Math.min((w - 40) / mw, (h - 40) / mh);
  view.scale = s;
  // X(x) = ox + x*s; Y(y) = oy - y*s (мир — вверх, канва — вниз).
  // Центрируем: левый низ — на отступе от края.
  view.ox = (w - mw * s) / 2 - x0 * s;
  view.oy = (h - mh * s) / 2 + y1 * s;
  draw();
}

function colorOf(prim) {
  if (prim.flags & 2) return FG;             // цвет темы
  const r = (prim.rgb >> 16) & 255, g = (prim.rgb >> 8) & 255, b = prim.rgb & 255;
  return `rgb(${r},${g},${b})`;
}

function draw() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  ctx.save();
  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, w, h);
  if (!scene) { ctx.restore(); return; }

  const s = view.scale;
  const dpr = window.devicePixelRatio || 1;
  const X = (x) => x * s + view.ox;
  const Y = (y) => view.oy - y * s;

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (const p of scene.prims) {
    if (p.flags & 4) continue;
    if (p.flags & 4) continue;               // не рисовать
    try {
    const color = colorOf(p);
    const lw = Math.max(1, p.width * s);
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.setLineDash(p.dash.length ? p.dash.map((d) => d * s) : []);

    switch (p.kind) {
      case KINDS.LINE:
        ctx.beginPath();
        ctx.moveTo(X(p.a[0]), Y(p.a[1]));
        ctx.lineTo(X(p.b[0]), Y(p.b[1]));
        ctx.stroke();
        break;
      case KINDS.ARC: {
        const ccw = p.ccw;
        // В мировых координатах Y вверх, на канве — вниз: меняем знак угла.
        // Радиус — по модулю: знак в данных бывает отрицательным у зеркальных дуг.
        ctx.beginPath();
        ctx.arc(X(p.c[0]), Y(p.c[1]), Math.abs(p.r * s), -p.a1, -p.a0, !ccw);
        ctx.stroke();
        break;
      }
      case KINDS.CIRCLE:
        ctx.beginPath();
        ctx.arc(X(p.c[0]), Y(p.c[1]), Math.abs(p.r * s), 0, Math.PI * 2);
        ctx.stroke();
        break;
      case KINDS.ELLIPSE: {
        const rx = Math.hypot(p.major[0], p.major[1]);
        const ry = Math.abs(rx * p.ratio);
        const ang = Math.atan2(-p.major[1], p.major[0]);
        if (!(rx * Math.abs(s) > 1e-9) || !(ry * Math.abs(s) > 1e-9)) break;
        ctx.beginPath();
        ctx.ellipse(X(p.c[0]), Y(p.c[1]), Math.abs(rx * s), Math.abs(ry * s), ang, -p.t1, -p.t0, true);
        ctx.stroke();
        break;
      }
      case KINDS.POINT:
        ctx.fillStyle = color;
        ctx.fillRect(X(p.p[0]) - 1, Y(p.p[1]) - 1, 2, 2);
        break;
      case KINDS.POLYGON: {
        if (p.pts.length < 3) break;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(X(p.pts[0][0]), Y(p.pts[0][1]));
        for (let i = 1; i < p.pts.length; i++) ctx.lineTo(X(p.pts[i][0]), Y(p.pts[i][1]));
        ctx.closePath();
        ctx.fillStyle = color;
        ctx.fill();
        break;
      }
      case KINDS.CLIP:
        ctx.save();
        ctx.beginPath();
        ctx.rect(X(p.a[0]), Y(p.b[1]), (p.b[0] - p.a[0]) * s, (p.b[1] - p.a[1]) * s);
        ctx.clip();
        break;
      case KINDS.CLIPEND:
        ctx.restore();
        break;
      case KINDS.TEXT: {
        const r = scene.runs[p.run];
        if (!r || !r.text) break;
        ctx.save();
        ctx.setLineDash([]);
        ctx.fillStyle = color;
        ctx.translate(X(r.x), Y(r.y));
        ctx.rotate(-r.rot);
        ctx.scale(1, -1);                       // вернуть нормальную ориентацию текста
        if (r.wf && r.wf !== 1) ctx.scale(r.wf, 1);
        ctx.font = `${r.em * s}px "${ttfFamily || 'Arial'}"`;
        ctx.fillText(r.text, 0, 0);
        ctx.restore();
        break;
      }
      case KINDS.TEXT_PATH: {
        if (!p.path) break;
        const r = scene.runs[p.run];
        // LOD как на десктопе: мельче 2 px кегль не рисуем — иначе буквы
        // сливаются в грязь и тормозят.
        if (r && Math.abs(r.em * s) < 2) break;
        ctx.save();
        ctx.setLineDash([]);
        ctx.setTransform(dpr * s, 0, 0, -dpr * s, dpr * view.ox, dpr * view.oy);
        ctx.fillStyle = color;
        ctx.fill(p.path);                       // правило nonzero — как у TrueType
        ctx.restore();
        break;
      }
    }
    } catch (e) { statusEl.textContent = 'примитив ' + p.kind + ', r=' + p.r + ', s=' + s + ': ' + e.message; break; }
  }

  ctx.setLineDash([]);
  ctx.restore();
}

// ── открытие файла ───────────────────────────────────────────────────

function openBuffer(buf, label) {
  const t0 = performance.now();
  try {
    const bytes = new Uint8Array(buf);
    const sceneBuf = scene_buffer(bytes, '');
    const t1 = performance.now();
    scene = parseScene(sceneBuf);
    const t2 = performance.now();
    // Для проверок инструментами: что именно пришло из ядра и сколько это заняло.
    window.__scene = scene;
    window.__timing = {
      core: Math.round(t1 - t0),
      parse: Math.round(t2 - t1),
      buffer: sceneBuf.length,
      kinds: scene.prims.reduce((m, p) => (m[p.kind] = (m[p.kind] || 0) + 1, m), {}),
    };
    const ms = Math.round(performance.now() - t0);
    nameEl.textContent = label;
    statusEl.textContent = `примитивов ${scene.prims.length}, прогонов ${scene.runs.length}, ${ms} мс`;
    fit();
  } catch (e) {
    statusEl.textContent = 'ошибка: ' + e.message;
    scene = null;
    draw();
  }
}

// Сцена-заставка: рамка и две строки текста, построенные ядром.
// Так страница без файла не выглядит пустой (и видно, что рендерер жив).
function showDemo() {
  try {
    scene = parseScene(demo_scene());
    window.__scene = scene;
    window.__timing = {
      demo: true,
      buffer: 0,
      kinds: scene.prims.reduce((m, p) => (m[p.kind] = (m[p.kind] || 0) + 1, m), {}),
    };
    nameEl.textContent = 'демонстрация';
    statusEl.textContent = `демо: рамка и текст контурами, ${scene.prims.length} примитивов`;
    fit();
  } catch (e) {
    statusEl.textContent = 'демо: ' + e.message;
    scene = null;
    draw();
  }
}

async function openUrl(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  openBuffer(await res.arrayBuffer(), url.split('/').pop());
}

document.getElementById(IDS.file || 'file').addEventListener('change', async (ev) => {
  const f = ev.target.files?.[0];
  if (!f) return;
  openBuffer(await f.arrayBuffer(), f.name);
});

document.getElementById(IDS.fit || 'fit').addEventListener('click', fit);
canvas.addEventListener('dblclick', fit);

// зум колесом вокруг курсора
canvas.addEventListener('wheel', (e) => {
  if (!scene) return;
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  const k = Math.exp(-e.deltaY * 0.0015);
  const wx = (mx - view.ox) / view.scale;
  const wy = (view.oy - my) / view.scale;
  view.scale *= k;
  view.ox = mx - wx * view.scale;
  view.oy = my + wy * view.scale;
  draw();
}, { passive: false });

// панорама
let dragging = false, lastX = 0, lastY = 0;
canvas.addEventListener('pointerdown', (e) => {
  dragging = true; lastX = e.clientX; lastY = e.clientY;
  canvas.classList.add('drag');
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  view.ox += e.clientX - lastX;
  view.oy += e.clientY - lastY;
  lastX = e.clientX; lastY = e.clientY;
  draw();
});
canvas.addEventListener('pointerup', (e) => {
  dragging = false;
  canvas.classList.remove('drag');
  canvas.releasePointerCapture(e.pointerId);
});

// перетаскивание файла в окно
window.addEventListener('dragover', (e) => { e.preventDefault(); dropEl.classList.add('on'); });
window.addEventListener('dragleave', () => dropEl.classList.remove('on'));
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropEl.classList.remove('on');
  const f = e.dataTransfer?.files?.[0];
  if (f) openBuffer(await f.arrayBuffer(), f.name);
});

window.addEventListener('resize', resize);

// Полный экран: разворачиваем не холст, а всю панель — вместе с кнопками,
// иначе из полного экрана нечем выйти. Цель — элемент из `ids.panel`,
// а если его нет (страница-демо) — весь документ.
const fsBtn = document.getElementById(IDS.full || 'full');
const fsTarget = () => (IDS.panel && document.getElementById(IDS.panel)) || document.documentElement;
function fsSync() {
  if (fsBtn) fsBtn.textContent = document.fullscreenElement ? 'Выйти из полного экрана' : 'Во весь экран';
}
if (fsBtn) {
  fsBtn.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await fsTarget().requestFullscreen();
    } catch (e) {
      statusEl.textContent = 'полный экран: ' + ((e && e.message) || e);
    }
  });
}
document.addEventListener('fullscreenchange', () => {
  fsSync();
  // размеры холста меняются — пересчитываем канву и перерисовываем
  setTimeout(resize, 60);
});
// ── старт ────────────────────────────────────────────────────────────

window.__draw = draw;            // для проверок инструментами
window.__parseScene = parseScene;
window.__kbsAPI = { scene_buffer, demo_scene, fonts_manifest, add_font, core_abi_version };

try {
  await init();
  await loadFonts();
  resize();
  statusEl.textContent = `ядро ABI ${core_abi_version()}, воды нет — ждём файл`;

  const demo = new URLSearchParams(location.search).get('file');
  if (demo) {
    try { await openUrl(demo); } catch (e) { statusEl.textContent = 'файл: ' + e.message; }
  } else {
    showDemo();
  }
} catch (e) {
  // Сюда попадает всё, что раньше делало страницу молча пустой.
  statusEl.textContent = 'запуск: ' + ((e && e.message) || e);
  console.error(e);
}

