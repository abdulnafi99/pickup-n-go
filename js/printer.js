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
// NOTE: Standard services like 1800 (Generic Access) / 1801 / 180a / 180f are
// intentionally excluded — writing ESC/POS bytes to them disconnects printers.
const SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '0000fee7-0000-1000-8000-00805f9b34fb',
  '0000ae30-0000-1000-8000-00805f9b34fb',
];

const IGNORED_SERVICES = new Set([
  '00001800-0000-1000-8000-00805f9b34fb', // Generic Access
  '00001801-0000-1000-8000-00805f9b34fb', // Generic Attribute
  '0000180a-0000-1000-8000-00805f9b34fb', // Device Information
  '0000180f-0000-1000-8000-00805f9b34fb', // Battery Service
  '00001802-0000-1000-8000-00805f9b34fb', // Immediate Alert
  '00001803-0000-1000-8000-00805f9b34fb', // Link Loss
  '00001804-0000-1000-8000-00805f9b34fb', // Tx Power
  '00001805-0000-1000-8000-00805f9b34fb', // Current Time
  '00001812-0000-1000-8000-00805f9b34fb', // HID
]);

// Known ESC/POS write characteristic UUIDs per printer service (highest priority).
const PREFERRED_CHARS = {
  '000018f0-0000-1000-8000-00805f9b34fb': ['00002af1-0000-1000-8000-00805f9b34fb'],
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2': ['bef8d6c9-9c21-4c9e-b632-bd58c1009f9f'],
  '49535343-fe7d-4ae5-8fa9-9fafd205e455': ['49535343-8841-43f4-a8d4-ecbe34729bb3', '49535343-1e4d-4bd9-ba61-23c647249616'],
  '0000ff00-0000-1000-8000-00805f9b34fb': ['0000ff02-0000-1000-8000-00805f9b34fb'],
  '0000ffe0-0000-1000-8000-00805f9b34fb': ['0000ffe1-0000-1000-8000-00805f9b34fb'],
  '0000fee7-0000-1000-8000-00805f9b34fb': ['0000fec7-0000-1000-8000-00805f9b34fb'],
  '0000ae30-0000-1000-8000-00805f9b34fb': ['0000ae01-0000-1000-8000-00805f9b34fb'],
};

const readJSON = (k, f) => { try { return JSON.parse(localStorage.getItem(k)) ?? f; } catch { return f; } };
const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const normUuid = (u) => String(u || '').toLowerCase();

let device = null;
let characteristic = null;
let connecting = false;
let connectPromise = null;
let forgetting = false;
let retryTimer = null;
let retries = 0;
let flushTimer = null;
let pending = []; // order ids waiting for the printer to come back
const pendingAttempts = new Map();
const MAX_PENDING_ATTEMPTS = 2;
let lastEmitSig = '';

const localSettings = () => readJSON(SETTINGS_KEY, {});
const isLinkLive = () => !!characteristic && (!device?.gatt || device.gatt.connected === true);
const emit = (force = false) => {
  const s = localSettings();
  const sig = `${isLinkLive()}|${connecting}|${!!s.id}|${s.name || ''}|${pending.length}|${s.iosMethod || ''}|${s.auto !== false}|${s.autoPOS}|${s.fallbackBrowser}`;
  if (!force && sig === lastEmitSig) return;
  lastEmitSig = sig;
  window.dispatchEvent(new CustomEvent('printer:change'));
};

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
    connected: isLinkLive(),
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
function pickCharInService(svcUuid, chars) {
  const writable = chars.filter((ch) => ch.properties?.write || ch.properties?.writeWithoutResponse);
  if (!writable.length) return null;
  const saved = localSettings();
  if (saved.charUuid) {
    const exactSaved = writable.find((ch) => normUuid(ch.uuid) === normUuid(saved.charUuid));
    if (exactSaved) return exactSaved;
  }
  const preferred = PREFERRED_CHARS[normUuid(svcUuid)] || [];
  for (const uuid of preferred) {
    const hit = writable.find((ch) => normUuid(ch.uuid) === uuid);
    if (hit) return hit;
  }
  // Prefer characteristics that support ACK (write) for flow-control stability
  return writable.find((ch) => ch.properties?.write) || writable[0];
}

async function tryService(svc) {
  const su = normUuid(svc.uuid);
  if (IGNORED_SERVICES.has(su)) return null;
  let chars = [];
  try { chars = await svc.getCharacteristics(); } catch { return null; }
  const ch = pickCharInService(su, chars);
  return ch ? { ch, serviceUuid: su, charUuid: normUuid(ch.uuid) } : null;
}

async function findWritable(server) {
  const saved = localSettings();
  // 1) Fast path: try the previously working printer service first.
  const orderedServices = [
    ...(saved.serviceUuid ? [normUuid(saved.serviceUuid)] : []),
    ...SERVICES.filter((u) => u !== normUuid(saved.serviceUuid)),
  ];
  for (const uuid of orderedServices) {
    try {
      const svc = await server.getPrimaryService(uuid);
      const hit = await tryService(svc);
      if (hit) return hit;
    } catch { /* service not present on this printer */ }
  }
  // 2) Fallback: scan remaining non-ignored services (unknown vendor UUIDs).
  try {
    const services = await server.getPrimaryServices();
    for (const svc of services) {
      const hit = await tryService(svc);
      if (hit) return hit;
    }
  } catch { /* some iOS Bluefy stacks reject unfiltered discovery */ }
  return null;
}

function isDisconnectError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  const name = String(err?.name || '').toLowerCase();
  return name === 'networkerror'
    || msg.includes('disconnected')
    || msg.includes('gatt server')
    || msg.includes('no longer available')
    || msg.includes('not connected');
}

function onDisconnected() {
  if (forgetting) return;
  characteristic = null;
  clearTimeout(flushTimer);
  flushTimer = null;
  emit();
  if (!connecting) scheduleReconnect();
}

function bindDevice(dev) {
  if (device === dev) return;
  device?.removeEventListener('gattserverdisconnected', onDisconnected);
  device = dev;
  device.addEventListener('gattserverdisconnected', onDisconnected);
}

async function attach(dev) {
  if (connectPromise) return connectPromise;
  bindDevice(dev);
  connecting = true;
  emit();
  connectPromise = (async () => {
    try {
      const server = dev.gatt.connected ? dev.gatt : await dev.gatt.connect();
      // Give cheap thermal printers a moment after GATT connect before discovery
      await sleep(isIOS() ? 220 : 120);
      const found = await findWritable(server);
      if (!found) {
        try { dev.gatt.disconnect(); } catch { /* ignore */ }
        throw new Error('Printer ini tiada saluran cetak BLE yang serasi. Pastikan ia menyokong Bluetooth LE.');
      }
      characteristic = found.ch;
      retries = 0;
      clearTimeout(retryTimer);
      retryTimer = null;
      // Save working service/char hint so reconnect is fast and picks the exact print pipe
      const prev = localSettings();
      if (prev.id) {
        writeJSON(SETTINGS_KEY, { ...prev, serviceUuid: found.serviceUuid, charUuid: found.charUuid });
      }
      // Wait briefly before flushing pending jobs so the printer buffer settles
      clearTimeout(flushTimer);
      if (pending.length) {
        flushTimer = setTimeout(() => { flushTimer = null; if (isLinkLive()) flushPending(); }, 450);
      }
      return found.ch;
    } finally {
      connecting = false;
      connectPromise = null;
      emit();
    }
  })();
  return connectPromise;
}

function scheduleReconnect() {
  if (forgetting || !device || retryTimer || connecting || isLinkLive()) return;
  const delay = Math.min(30000, 1200 * 2 ** Math.min(retries, 4)); // 1.2s, 2.4s, 4.8s, 9.6s, 19.2s, 30s
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    if (forgetting || !device || isLinkLive()) return;
    retries++;
    try {
      await attach(device);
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
  if (isLinkLive()) return printerState();
  // Already paired on this session: try a quiet reconnect first.
  if (device) {
    try { await attach(device); return printerState(); } catch { /* fall back to the picker */ }
  }
  // Try saved permission handle before popping the picker.
  if (await reconnectSaved()) return printerState();

  let dev;
  try {
    dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: SERVICES });
  } catch (e) {
    if (e.name === 'NotFoundError') throw new Error('Tiada printer dipilih.');
    throw e;
  }
  // Clear stale cached UUIDs if user switched to a different printer
  const prev = localSettings();
  const nextId = dev.id || dev.name || 'ble-printer';
  if (prev.id && prev.id !== nextId) {
    writeJSON(SETTINGS_KEY, { ...prev, serviceUuid: '', charUuid: '' });
  }
  await attach(dev);
  patchLocal({
    id: nextId,
    name: dev.name || 'Printer',
    iosMethod: 'bluetooth',
  });
  return printerState();
}

/** After a reload or drop, reconnect to the saved printer without a tap (where supported). */
export async function reconnectSaved() {
  const s = localSettings();
  if (!s.id || !printerSupported()) return false;
  if (isLinkLive()) return true;
  if (connecting && connectPromise) {
    try { await connectPromise; return isLinkLive(); } catch { return false; }
  }
  if (device) {
    try { await attach(device); return true; } catch { scheduleReconnect(); return false; }
  }
  if (typeof navigator.bluetooth.getDevices !== 'function') return false;
  try {
    const devices = await navigator.bluetooth.getDevices();
    const dev = devices.find((d) => d.id && d.id === s.id)
      || (s.name ? devices.find((d) => d.name && d.name === s.name) : null);
    if (!dev) return false;
    await attach(dev);
    return true;
  } catch {
    return false;
  }
}

export function forgetPrinter() {
  forgetting = true;
  clearTimeout(retryTimer);
  clearTimeout(flushTimer);
  retryTimer = null;
  flushTimer = null;
  retries = 0;
  try { device?.gatt?.disconnect(); } catch { /* ignore */ }
  device?.removeEventListener('gattserverdisconnected', onDisconnected);
  device = null;
  characteristic = null;
  connectPromise = null;
  pending = [];
  pendingAttempts.clear();
  const prev = localSettings();
  writeJSON(SETTINGS_KEY, {
    auto: prev.auto,
    autoPOS: prev.autoPOS,
    fallbackBrowser: prev.fallbackBrowser,
    iosMethod: prev.iosMethod,
    bridgeUrl: prev.bridgeUrl,
  });
  forgetting = false;
  emit(true);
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
    r.feed(1).qr(loyaltyUrl(), rc.paperWidth === 80 ? 5 : 4).feed(1);
    r.line(loyaltyUrl().replace(/^https?:\/\//, ''));
    r.hr();
  }
  r.align(1);
  if (rc.footer) wrap(rc.footer, rc.chars).forEach((l) => r.line(l));
  r.feed(4);
  // Most 58mm portable BLE printers are tear-bar (no cutter) and some reboot on GS V.
  if (rc.paperWidth === 80) r.raw(GS, 0x56, 0x42, 0x00);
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

  if (R.staff?.length) {
    r.hr().bold(true).line('Staff / Sumber').bold(false);
    R.staff.forEach((s) => r.cols(`${s.name} (${s.n})`, money(s.v)));
  }

  r.hr().align(1).line('-- Tamat Laporan --').feed(4);
  if (rc.paperWidth === 80) r.raw(GS, 0x56, 0x42, 0x00);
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
    .align(1).line('Printer sedia digunakan :)').feed(4);
  if (rc.paperWidth === 80) r.raw(GS, 0x56, 0x42, 0x00);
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

async function writeChunk(ch, part, preferAck) {
  const canResp = ch.properties?.write && typeof ch.writeValueWithResponse === 'function';
  const canNoResp = ch.properties?.writeWithoutResponse && typeof ch.writeValueWithoutResponse === 'function';

  if (preferAck && canResp) {
    try {
      await ch.writeValueWithResponse(part);
      return 'ack';
    } catch (e) {
      if (isDisconnectError(e)) throw e;
      // Fall through to writeWithoutResponse on firmware that rejects ACK writes
    }
  }
  if (canNoResp) {
    try {
      await ch.writeValueWithoutResponse(part);
      return 'noresp';
    } catch (e) {
      if (isDisconnectError(e)) throw e;
    }
  }
  if (canResp) {
    await ch.writeValueWithResponse(part);
    return 'ack';
  }
  await ch.writeValue(part);
  return 'legacy';
}

async function send(bytes) {
  const env = printerEnv();
  if (env.method === 'bridge' && env.bridgeUrl && !isLinkLive()) {
    return sendViaBridge(bytes, env.bridgeUrl);
  }
  if (!isLinkLive()) {
    characteristic = null;
    await reconnectSaved();
    if (!isLinkLive()) throw Object.assign(new Error('Printer tidak disambungkan'), { offline: true });
  }
  const ch = characteristic;
  const preferAck = !!ch.properties?.write && typeof ch.writeValueWithResponse === 'function';
  const CHUNK = 20; // universally safe MTU payload across Android Chrome & iOS Bluefy
  const noRespDelay = isIOS() ? 30 : 22;
  let sentSincePause = 0;

  try {
    for (let i = 0; i < bytes.length; i += CHUNK) {
      const part = bytes.slice(i, i + CHUNK);
      const mode = await writeChunk(ch, part, preferAck);
      sentSincePause += part.length;
      if (i === 0 && part[0] === ESC && part[1] === 0x40) {
        // Give ESC @ init a short breather before printing text
        await sleep(60);
      } else if (mode === 'noresp') {
        await sleep(noRespDelay);
        if (sentSincePause >= 160) {
          // Let cheap printer UART/head buffers drain so BLE doesn't drop mid-receipt
          await sleep(120);
          sentSincePause = 0;
        }
      } else if (sentSincePause >= 240) {
        await sleep(60);
        sentSincePause = 0;
      }
    }
    // Let trailing feed settle before the next queued job starts
    await sleep(200);
  } catch (e) {
    if (isDisconnectError(e)) {
      characteristic = null;
      emit();
      scheduleReconnect();
      throw Object.assign(new Error('Sambungan printer terputus semasa mencetak — menyambung semula…'), { offline: true });
    }
    throw e;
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
  if (!pending.length || !isLinkLive()) return;
  const jobs = pending;
  pending = [];
  jobs.forEach((id) => {
    const tries = (pendingAttempts.get(id) || 0) + 1;
    if (tries > MAX_PENDING_ATTEMPTS) {
      pendingAttempts.delete(id);
      return;
    }
    pendingAttempts.set(id, tries);
    const o = Store.order(id);
    if (!o) { pendingAttempts.delete(id); return; }
    printOrder(o).then(
      () => pendingAttempts.delete(id),
      (e) => {
        if (e.offline && tries < MAX_PENDING_ATTEMPTS) {
          if (!pending.includes(id)) pending.push(id);
          emit();
        } else {
          pendingAttempts.delete(id);
        }
      }
    );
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

  // Tablet woke up / tab back in front: make sure the printer link is still live.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Store.isStaff() && printerSupported() && localSettings().id && !isLinkLive()) {
      retries = 0;
      reconnectSaved();
    }
  });
}
