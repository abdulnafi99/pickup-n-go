// ---------------------------------------------------------------------------
// Thermal receipt printer (58mm / 80mm, ESC/POS)
//
// Supported printing paths:
// • Bluetooth LE (Web Bluetooth): Chrome on Android, Chrome/Edge on Desktop,
//   AND iOS via the free **Bluefy – Web BLE Browser** app (App Store).
// • iOS / LAN HTTP Print Bridge (optional): POST raw ESC/POS bytes (base64)
//   to a local bridge server on the shop Wi-Fi.
// • AirPrint / Browser print (fallback): formatted 58mm/80mm thermal HTML via
//   window.print() so Safari / Chrome on iOS always works cleanly.
//
// Auto-print:
// • Incoming Order App / Table QR orders print once per device while the
//   counter tablet holds a paired BLE printer.
// • POS walk-in sales auto-print immediately upon payment using the paired
//   Bluetooth printer (and also catch POS sales completed on another device).
// ---------------------------------------------------------------------------
import { Store } from './store.js';
import { toast } from './ui.js';
import { variantText } from './cart.js';
import { money, fmtDate, fmtTime } from './utils.js';
import { PAY_LABEL } from './whatsapp.js';
import { loyaltyUrl } from './loyalty.js';

const SETTINGS_KEY = 'png_printer'; // { id, name, auto, autoPOS, iosMethod, bridgeUrl, fallbackBrowser }
const PRINTED_KEY = 'png_printed';  // order ids already printed on this device

// GATT services used by common 58mm / 80mm BLE receipt printers.
const SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '0000fee7-0000-1000-8000-00805f9b34fb',
  '0000ae30-0000-1000-8000-00805f9b34fb',
  '00001800-0000-1000-8000-00805f9b34fb',
];

const readJSON = (k, f) => { try { return JSON.parse(localStorage.getItem(k)) ?? f; } catch { return f; } };
const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let device = null;
let characteristic = null;
let connecting = false;
let retryTimer = null;
let pending = []; // orders waiting for the printer to come back

const localSettings = () => readJSON(SETTINGS_KEY, {});
const emit = () => window.dispatchEvent(new CustomEvent('printer:change'));

// ---------------------------------------------------------------------------
// Platform & config helpers
// ---------------------------------------------------------------------------
export const isIOS = () => {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
};

export const isBluefy = () => typeof navigator !== 'undefined' && /Bluefy/i.test(navigator.userAgent || '');

export const printerSupported = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;

/** Merged shop receipt configuration (shared via Store.settings.receipt). */
export function receiptConfig() {
  const r = Store.settings?.receipt || {};
  const paperWidth = Number(r.paperWidth) === 80 ? 80 : 58;
  return {
    paperWidth,
    chars: paperWidth === 80 ? 48 : 32,
    headerNote: String(r.headerNote || '').trim(),
    phone: String(r.phone ?? Store.settings?.phone ?? '').trim(),
    footer: String(r.footer || 'Terima kasih! Sila datang lagi.').trim(),
    showQR: r.showQR !== false,
    autoPrintPOS: r.autoPrintPOS !== false,
    fallbackBrowserPrint: r.fallbackBrowserPrint !== false,
  };
}

export function printerEnv() {
  const s = localSettings();
  const ios = isIOS();
  const bluefy = isBluefy();
  const supported = printerSupported();
  const method = s.iosMethod || (supported ? 'bluetooth' : 'browser');
  return {
    ios,
    bluefy,
    supported,
    method,
    bridgeUrl: String(s.bridgeUrl || '').trim(),
  };
}

export function printerState() {
  const s = localSettings();
  const rc = receiptConfig();
  const ios = isIOS();
  const bluefy = isBluefy();
  const supported = printerSupported();
  const autoPOS = typeof s.autoPOS === 'boolean' ? s.autoPOS : rc.autoPrintPOS;
  const fallbackBrowser = typeof s.fallbackBrowser === 'boolean' ? s.fallbackBrowser : rc.fallbackBrowserPrint;
  return {
    supported,
    ios,
    bluefy,
    iosMethod: s.iosMethod || (supported ? 'bluetooth' : 'browser'),
    bridgeUrl: String(s.bridgeUrl || '').trim(),
    paired: !!s.id,
    connected: !!characteristic,
    connecting,
    name: s.name || device?.name || 'Printer',
    auto: s.auto !== false,
    autoPOS,
    fallbackBrowser,
    paperWidth: rc.paperWidth,
    waiting: pending.length,
  };
}

function patchLocal(patch) {
  writeJSON(SETTINGS_KEY, { ...localSettings(), ...patch });
  emit();
}

export function setAutoPrint(on) {
  patchLocal({ auto: !!on });
}

export function setAutoPOSPrint(on) {
  patchLocal({ autoPOS: !!on });
}

export function setFallbackBrowserPrint(on) {
  patchLocal({ fallbackBrowser: !!on });
}

export function setIOSPrintMethod(iosMethod, bridgeUrl) {
  const next = { iosMethod: ['bluetooth', 'bridge', 'browser'].includes(iosMethod) ? iosMethod : 'bluetooth' };
  if (typeof bridgeUrl === 'string') next.bridgeUrl = bridgeUrl.trim();
  patchLocal(next);
}

// ---------------------------------------------------------------------------
// Connect / reconnect (Android Chrome, Desktop Chrome/Edge, iOS Bluefy)
// ---------------------------------------------------------------------------
async function pickWritableFromServices(services) {
  for (const svc of services) {
    let chars = [];
    try { chars = await svc.getCharacteristics(); } catch { continue; }
    // Prefer writeWithoutResponse for speed on 58mm/80mm printers, then write
    const c = chars.find((ch) => ch.properties?.writeWithoutResponse)
      || chars.find((ch) => ch.properties?.write);
    if (c) return c;
  }
  return null;
}

async function findWritable(server) {
  // Primary path: enumerate all exposed primary services.
  try {
    const services = await server.getPrimaryServices();
    const ch = await pickWritableFromServices(services);
    if (ch) return ch;
  } catch {
    // Some iOS Bluefy / BLE stacks reject unfiltered getPrimaryServices().
  }
  // Fallback path: probe known ESC/POS thermal printer service UUIDs one by one.
  for (const uuid of SERVICES) {
    try {
      const svc = await server.getPrimaryService(uuid);
      const ch = await pickWritableFromServices([svc]);
      if (ch) return ch;
    } catch { /* try next UUID */ }
  }
  return null;
}

function onDisconnected() {
  characteristic = null;
  emit();
  scheduleReconnect();
}

async function attach(dev) {
  if (device !== dev) {
    device?.removeEventListener('gattserverdisconnected', onDisconnected);
    device = dev;
    device.addEventListener('gattserverdisconnected', onDisconnected);
  }
  connecting = true;
  emit();
  try {
    const server = device.gatt.connected ? device.gatt : await device.gatt.connect();
    const ch = await findWritable(server);
    if (!ch) {
      try { device.gatt.disconnect(); } catch { /* ignore */ }
      throw new Error('Printer ini tiada saluran Bluetooth LE (BLE). Pastikan ia menyokong BLE.');
    }
    characteristic = ch;
    clearTimeout(retryTimer);
    retryTimer = null;
    flushPending();
  } finally {
    connecting = false;
    emit();
  }
}

let retries = 0;
function scheduleReconnect() {
  if (!device || retryTimer) return;
  const delay = Math.min(30000, 2000 * 2 ** Math.min(retries, 4)); // 2s, 4s, 8s, 16s, 30s…
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    retries++;
    try {
      await attach(device);
      retries = 0;
    } catch {
      scheduleReconnect();
    }
  }, delay);
}

/** Pair a printer — must be called from a user tap. */
export async function connectPrinter() {
  if (!printerSupported()) {
    throw new Error(
      isIOS()
        ? 'Di iOS, Safari/Chrome tidak menyokong Web Bluetooth. Buka aplikasi ini dalam Bluefy (App Store) untuk cetak Bluetooth terus, atau guna mod AirPrint / Pelayar.'
        : 'Cetakan Bluetooth memerlukan Chrome di Android / Desktop (atau Bluefy di iOS).'
    );
  }
  // Already paired on this device: try a quiet reconnect first.
  if (device && !characteristic) {
    try { await attach(device); return printerState(); } catch { /* fall back to the picker */ }
  }
  let dev;
  try {
    dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: SERVICES });
  } catch (e) {
    if (e.name === 'NotFoundError') throw new Error('Tiada printer dipilih.');
    throw e;
  }
  await attach(dev);
  patchLocal({
    id: dev.id || dev.name || 'ble-printer',
    name: dev.name || 'Printer',
    iosMethod: 'bluetooth',
  });
  return printerState();
}

/** After a reload, reconnect to the saved printer without a tap (where supported). */
export async function reconnectSaved() {
  const s = localSettings();
  if (!s.id || characteristic || connecting || !printerSupported()) return false;
  if (device) { try { await attach(device); return true; } catch { scheduleReconnect(); return false; } }
  if (typeof navigator.bluetooth.getDevices !== 'function') return false;
  try {
    const devices = await navigator.bluetooth.getDevices();
    const dev = devices.find((d) => d.id === s.id);
    if (!dev) return false;
    await attach(dev);
    return true;
  } catch {
    return false;
  }
}

export function forgetPrinter() {
  clearTimeout(retryTimer);
  retryTimer = null;
  try { device?.gatt?.disconnect(); } catch { /* ignore */ }
  device?.removeEventListener('gattserverdisconnected', onDisconnected);
  device = null;
  characteristic = null;
  pending = [];
  const prev = localSettings();
  writeJSON(SETTINGS_KEY, {
    auto: prev.auto,
    autoPOS: prev.autoPOS,
    fallbackBrowser: prev.fallbackBrowser,
    iosMethod: prev.iosMethod,
    bridgeUrl: prev.bridgeUrl,
  });
  emit();
}

// ---------------------------------------------------------------------------
// ESC/POS receipt builder (dynamic 58mm / 32 chars or 80mm / 48 chars)
// ---------------------------------------------------------------------------
const ESC = 0x1b;
const GS = 0x1d;

/** Printers only know plain ASCII: swap common symbols, drop the rest (emoji etc.). */
function ascii(s) {
  return String(s ?? '')
    .replace(/[×✕]/g, 'x').replace(/[•·]/g, '-').replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, '...')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\t/g, ' ')
    .replace(/[^\x20-\x7e\n]/g, '');
}

function wrap(text, width) {
  const out = [];
  ascii(text).split('\n').forEach((para) => {
    let line = '';
    para.trim().split(' ').filter(Boolean).forEach((word) => {
      while (word.length > width) {
        if (line) { out.push(line); line = ''; }
        out.push(word.slice(0, width));
        word = word.slice(width);
      }
      if (!line) line = word;
      else if (line.length + 1 + word.length <= width) line += ' ' + word;
      else { out.push(line); line = word; }
    });
    if (line) out.push(line);
  });
  return out.length ? out : [''];
}

class Receipt {
  constructor(width = 32) {
    this.width = width;
    this.bytes = [ESC, 0x40]; // initialise
  }
  raw(...b) { this.bytes.push(...b); return this; }
  text(s) { for (const ch of ascii(s)) this.bytes.push(ch.charCodeAt(0)); return this; }
  line(s = '') { return this.text(s).raw(0x0a); }
  align(n) { return this.raw(ESC, 0x61, n); }           // 0 left, 1 centre, 2 right
  bold(on) { return this.raw(ESC, 0x45, on ? 1 : 0); }
  size(n) { return this.raw(GS, 0x21, n); }             // 0 normal, 0x01 tall, 0x11 big
  hr(ch = '-') { return this.line(ch.repeat(this.width)); }
  feed(n = 1) { return this.raw(ESC, 0x64, n); }
  cols(left, right = '', width = this.width) {
    const r = ascii(right).trim();
    if (r.length > width - 9) {
      wrap(left, width).forEach((l) => this.line(l));
      wrap(r, width).forEach((l) => this.line(l.padStart(width)));
      return this;
    }
    const lines = wrap(left, Math.max(8, width - r.length - 1));
    const last = lines.pop();
    lines.forEach((l) => this.line(l));
    return this.line(last + ' '.repeat(Math.max(1, width - last.length - r.length)) + r);
  }
  qr(text, size = 5) {
    const data = Array.from(ascii(text)).map((c) => c.charCodeAt(0));
    const len = data.length + 3;
    this.raw(GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00);
    this.raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, size);
    this.raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31);
    this.raw(GS, 0x28, 0x6b, len & 0xff, len >> 8, 0x31, 0x50, 0x30, ...data);
    return this.raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30);
  }
  para(s, width = this.width, indent = '') {
    wrap(s, width - indent.length).forEach((l) => this.line(indent + l));
    return this;
  }
}

function orderReceipt(o, { reprint = false } = {}) {
  const rc = receiptConfig();
  const r = new Receipt(rc.chars);
  const shop = Store.settings?.shopName || 'PICK UP N GO';
  const created = new Date(o.createdAt || Date.now());
  const pad = (n) => String(n).padStart(2, '0');

  r.align(1).bold(true).size(0x11);
  wrap(shop, Math.floor(rc.chars / 2)).forEach((l) => r.line(l));
  r.size(0).bold(false);
  if (rc.headerNote) wrap(rc.headerNote, rc.chars).forEach((l) => r.line(l));
  if (rc.phone) r.line(`Tel: ${rc.phone}`);
  r.bold(true).line(reprint ? '-- CETAK SEMULA --' : (o.source === 'pos' ? 'RESIT JUALAN POS' : '*** PESANAN BARU ***')).bold(false).feed(1);

  if (o.table) {
    r.bold(true).size(0x11).line(`MEJA ${o.table}`).size(0).bold(false).line('Dine-in');
  } else if (o.source === 'pos') {
    r.bold(true).size(0x01).line('WALK-IN POS').size(0).bold(false)
      .line(fmtDate(o.pickupDate, false));
  } else {
    r.bold(true).size(0x01).line(`PICKUP ${fmtTime(o.pickupTime)}`).size(0).bold(false)
      .line(fmtDate(o.pickupDate, false));
  }
  r.align(0).hr();
  r.cols('Order', o.id);
  r.cols('Tarikh', `${pad(created.getHours())}:${pad(created.getMinutes())} ${pad(created.getDate())}/${pad(created.getMonth() + 1)}/${String(created.getFullYear()).slice(-2)}`);
  r.cols('Nama', o.customer?.name || (o.source === 'pos' ? 'Walk-in' : '-'));
  if (o.customer?.phone) r.cols('Telefon', o.customer.phone);
  if (o.source === 'pos' && o.staff?.name) r.cols('Staff', o.staff.name);
  r.hr();

  (o.items || []).forEach((it) => {
    r.bold(true).cols(`${it.qty}x ${it.name}`, money((it.unitPrice || 0) * (it.qty || 1))).bold(false);
    const v = variantText(it.variant);
    if (v) r.para(v, rc.chars, '   ');
    if (it.note) r.para(`Nota: ${it.note}`, rc.chars, '   ');
  });
  if (o.specialRequest) { r.hr(); r.bold(true).line('Nota:').bold(false).para(o.specialRequest); }

  r.hr();
  if (o.discount > 0) {
    r.cols('Subtotal', money(o.subtotal));
    r.cols(`Diskaun${o.promoCode ? ` (${o.promoCode})` : ''}`, `-${money(o.discount)}`);
  }
  r.bold(true).size(0x01).cols('JUMLAH', money(o.total)).size(0).bold(false);
  const method = o.table && o.payment?.method === 'cash' ? 'Bayar di Kaunter' : (PAY_LABEL?.[o.payment?.method] || o.payment?.method || '-');
  r.cols('Bayaran', method);
  if (o.payment?.method === 'cash' && typeof o.payment?.cashReceived === 'number') {
    r.cols('Tunai Diterima', money(o.payment.cashReceived));
    r.cols('Baki', money(o.payment.change || 0));
  }
  r.cols('Status', o.payment?.status || '-');
  r.hr();

  if (rc.showQR) {
    r.align(1).bold(true).line('SELAGI REWARDS').bold(false);
    r.para(o.source === 'pos'
      ? (o.loyaltyOptIn && o.customer?.phone
        ? `+1 cap & 10 mata dimasukkan ke ${o.customer.phone}. Imbas untuk semak:`
        : 'Kumpul 1 cap & 10 mata setiap lawatan. Imbas untuk sertai:')
      : (o.customer?.phone
        ? `+1 cap & 10 mata untuk ${o.customer.phone} apabila selesai. Imbas:`
        : 'Kumpul 1 cap & 10 mata setiap pesanan. Imbas untuk sertai:'));
    r.feed(1).qr(loyaltyUrl(), 5).feed(1);
    r.line(loyaltyUrl().replace(/^https?:\/\//, ''));
    r.hr();
  }
  r.align(1);
  if (rc.footer) wrap(rc.footer, rc.chars).forEach((l) => r.line(l));
  r.feed(4);
  r.raw(GS, 0x56, 0x42, 0x00); // feed & cut (ignored by printers without a cutter)
  return Uint8Array.from(r.bytes);
}

function posReportReceipt(R, { sourceLabel = 'SEMUA (POS + APP)' } = {}) {
  const rc = receiptConfig();
  const r = new Receipt(rc.chars);
  const shop = Store.settings?.shopName || 'PICK UP N GO';
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const printedAt = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}`;

  r.align(1).bold(true).size(0x11);
  wrap(shop, Math.floor(rc.chars / 2)).forEach((l) => r.line(l));
  r.size(0).line('LAPORAN JUALAN HARIAN').bold(false);
  r.line(sourceLabel);
  r.line(fmtDate(R.date, false));
  r.line(`Cetak: ${printedAt}`);
  r.align(0).hr();

  r.cols('Transaksi', String(R.count));
  r.cols('Item dijual', String(R.itemsSold));
  r.cols('Jualan kasar', money(R.gross));
  if (R.discount > 0) r.cols('Diskaun', `-${money(R.discount)}`);
  r.bold(true).size(0x01).cols('JUALAN BERSIH', money(R.net)).size(0).bold(false);
  r.cols('Purata / tx', money(R.avg));
  if (R.cancelled?.length) r.cols(`Dibatalkan (${R.cancelled.length})`, money(R.cancelledValue));

  if (R.sources?.length) {
    r.hr().bold(true).line('Pecahan Sumber').bold(false);
    R.sources.forEach((s) => {
      if (s.n || R.sources.length <= 2) r.cols(`${s.label} (${s.n})`, money(s.v));
    });
  }

  r.hr().bold(true).line('Kaedah Bayaran').bold(false);
  R.pay.forEach((p) => {
    r.cols(`${p.label} (${p.n})`, money(p.v));
  });

  if (R.discounts?.length) {
    r.hr().bold(true).line('Diskaun').bold(false);
    R.discounts.forEach((d) => r.cols(`${d.label} (${d.n})`, `-${money(d.v)}`));
  }

  if (R.topItems?.length) {
    r.hr().bold(true).line('Item Dijual').bold(false);
    R.topItems.forEach((it) => r.cols(`${it.qty}x ${it.name}`, money(it.v)));
  }

  if (R.staff?.length) {
    r.hr().bold(true).line('Staff / Sumber').bold(false);
    R.staff.forEach((s) => r.cols(`${s.name} (${s.n})`, money(s.v)));
  }

  r.hr().align(1).line('-- Tamat Laporan --').feed(4);
  r.raw(GS, 0x56, 0x42, 0x00);
  return Uint8Array.from(r.bytes);
}

function testReceipt() {
  const rc = receiptConfig();
  const r = new Receipt(rc.chars);
  const env = printerEnv();
  r.align(1).bold(true).size(0x11).line('TEST PRINT').size(0).bold(false)
    .line(Store.settings?.shopName || 'PICK UP N GO').feed(1).align(0)
    .hr()
    .cols('Printer', printerState().name)
    .cols('Platform', env.bluefy ? 'iOS (Bluefy BLE)' : env.ios ? 'iOS' : 'Android / Desktop')
    .cols('Kertas', `${rc.paperWidth}mm / ${rc.chars} aksara`)
    .cols('Masa', new Date().toLocaleTimeString('en-MY'))
    .hr()
    .line('1234567890'.repeat(Math.ceil(rc.chars / 10)).slice(0, rc.chars))
    .align(1).line('Printer sedia digunakan :)').feed(4).raw(GS, 0x56, 0x42, 0x00);
  return Uint8Array.from(r.bytes);
}

export function receiptBytesForOrder(order, opts = {}) {
  return orderReceipt(order, opts);
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function sendViaBridge(bytes, url) {
  const target = String(url || localSettings().bridgeUrl || '').trim();
  if (!/^https?:\/\//i.test(target)) throw new Error('URL HTTP Print Bridge tidak sah (mula dengan http:// atau https://).');
  const rc = receiptConfig();
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 6000) : null;
  try {
    const res = await fetch(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'escpos', paperWidth: rc.paperWidth, base64: bytesToBase64(bytes) }),
      signal: ctrl?.signal,
    });
    if (!res.ok) throw new Error(`Bridge ralat HTTP ${res.status}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Sending (one job at a time)
// ---------------------------------------------------------------------------
let queue = Promise.resolve();

async function send(bytes) {
  const env = printerEnv();
  if (env.method === 'bridge' && env.bridgeUrl && !characteristic) {
    return sendViaBridge(bytes, env.bridgeUrl);
  }
  if (!characteristic) {
    await reconnectSaved();
    if (!characteristic) throw Object.assign(new Error('Printer tidak disambungkan'), { offline: true });
  }
  const ch = characteristic;
  const canNoResp = ch.properties?.writeWithoutResponse && typeof ch.writeValueWithoutResponse === 'function';
  const canResp = typeof ch.writeValueWithResponse === 'function';
  const CHUNK = 20; // safe for Android Chrome and iOS Bluefy BLE printers
  const delay = isIOS() ? 14 : 8;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const part = bytes.slice(i, i + CHUNK);
    if (canNoResp) {
      try {
        await ch.writeValueWithoutResponse(part);
        await sleep(delay);
        continue;
      } catch {
        // Fall through to writeValueWithResponse / writeValue on picky BLE stacks
      }
    }
    if (canResp) await ch.writeValueWithResponse(part);
    else await ch.writeValue(part);
  }
}

function enqueue(job) {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
}

export function printOrder(order, opts = {}) {
  return enqueue(() => send(orderReceipt(order, opts)));
}

export function printPosReportThermal(report, opts = {}) {
  return enqueue(() => send(posReportReceipt(report, opts)));
}

export function testPrint() {
  return enqueue(() => send(testReceipt()));
}

export function testBridgePrint(url) {
  return enqueue(() => sendViaBridge(testReceipt(), url));
}

function flushPending() {
  const jobs = pending;
  pending = [];
  jobs.forEach((id) => {
    const o = Store.order(id);
    if (o) printOrder(o).catch(() => { pending.push(id); emit(); });
  });
  emit();
}

// ---------------------------------------------------------------------------
// Printed ledger + auto-print (Order App & POS)
// ---------------------------------------------------------------------------
const printed = () => readJSON(PRINTED_KEY, []);
export function markOrderPrinted(id) {
  if (!id) return;
  const ids = printed();
  if (!ids.includes(id)) { ids.unshift(id); writeJSON(PRINTED_KEY, ids.slice(0, 400)); }
}

/**
 * Automatically print a POS receipt right after payment completes.
 * Tries: (1) HTTP Print Bridge if selected, (2) paired Bluetooth printer
 * (auto-reconnecting if needed, queuing if offline), or (3) signals
 * 'browser' so the caller can open the formatted 58mm/80mm AirPrint dialog.
 */
export async function autoPrintPOSOrder(order) {
  if (!order?.id) return { status: 'skipped' };
  const ps = printerState();
  if (!ps.autoPOS) return { status: 'skipped' };
  if (printed().includes(order.id)) return { status: 'skipped' };

  // 1) Explicit HTTP Print Bridge (iOS LAN bridge / desktop server)
  if (ps.iosMethod === 'bridge' && ps.bridgeUrl) {
    markOrderPrinted(order.id);
    try {
      await enqueue(() => sendViaBridge(orderReceipt(order), ps.bridgeUrl));
      return { status: 'bridge' };
    } catch (e) {
      return { status: 'error', error: e.message || 'Bridge gagal dihubungi' };
    }
  }

  // 2) Existing paired Bluetooth thermal printer (Android Chrome / Desktop / iOS Bluefy)
  if (ps.supported && ps.paired && ps.iosMethod !== 'browser') {
    markOrderPrinted(order.id);
    try {
      await printOrder(order);
      return { status: 'bluetooth' };
    } catch (e) {
      if (e.offline) {
        if (!pending.includes(order.id)) pending.push(order.id);
        emit();
        scheduleReconnect();
        return { status: 'queued' };
      }
      return { status: 'error', error: e.message || 'Cetakan Bluetooth gagal' };
    }
  }

  // 3) Fallback to AirPrint / browser print (58mm/80mm formatted)
  if (ps.fallbackBrowser) {
    return { status: 'browser' };
  }

  return { status: 'skipped' };
}

let known = null;

export function startAutoPrint() {
  if (!printerSupported() && printerEnv().method !== 'bridge') return;
  known = new Set(Store.orders.map((o) => o.id));
  if (Store.isStaff() && printerSupported()) reconnectSaved();

  Store.on((topic) => {
    if (topic === 'auth') {
      known = null; // staff order list loads next — snapshot it, don't print old orders
      if (Store.isStaff() && printerSupported()) reconnectSaved();
      return;
    }
    if (!['orders', 'sync'].includes(topic)) return;
    const ps = printerState();
    const canSend = (ps.supported && ps.paired) || (ps.iosMethod === 'bridge' && !!ps.bridgeUrl);
    if (known && Store.isStaff() && canSend) {
      Store.orders.forEach((o) => {
        if (known.has(o.id)) return;
        const recent = Date.now() - (o.createdAt || 0) < 10 * 60 * 1000;
        if (!recent) return;
        const isPosPaid = o.source === 'pos' && o.payment?.status === 'Verified';
        const isNewApp = o.source !== 'pos' && o.status === 'Pending Confirmation';
        if (isPosPaid && !ps.autoPOS) return;
        if (isNewApp && !ps.auto) return;
        if (!isPosPaid && !isNewApp) return;
        if (printed().includes(o.id)) return;
        markOrderPrinted(o.id);
        printOrder(o).then(
          () => toast(`🖨️ Resit ${o.id} dicetak`, 'success', 2500),
          (e) => {
            if (ps.supported && ps.paired) {
              if (!pending.includes(o.id)) pending.push(o.id);
              emit();
              if (e.offline) scheduleReconnect();
            }
            toast(e.offline ? `Printer offline — ${o.id} menunggu sambungan semula` : `Cetak gagal: ${e.message}`, 'error', 5000);
          }
        );
      });
    }
    known = new Set(Store.orders.map((o) => o.id));
  });

  // Tablet woke up / tab back in front: make sure the printer is still there.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Store.isStaff() && printerSupported() && localSettings().id && !characteristic) {
      reconnectSaved();
    }
  });
}
