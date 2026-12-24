// ---------------------------------------------------------------------------
// Admin → Resit: receipt layout settings, Bluetooth thermal printer (Android
// Chrome, Desktop & iOS via Bluefy BLE), iOS Print Bridge / AirPrint setup,
// live receipt preview, and recent receipts reprint list.
// ---------------------------------------------------------------------------
import { Store } from '../store.js';
import { esc, money, fmtDateTime, isValidPhone } from '../utils.js';
import { icon, toast, busy, badge, confirmDialog, modal } from '../ui.js';
import { PAY_LABEL, receiptWaLink } from '../whatsapp.js';
import { printReceipt, downloadReceipt } from './shared.js';
import {
  printerState,
  connectPrinter,
  forgetPrinter,
  setAutoPrint,
  setAutoPOSPrint,
  setFallbackBrowserPrint,
  setIOSPrintMethod,
  testPrint,
  testBridgePrint,
  printOrder,
  receiptBytesForOrder,
} from '../printer.js';

let listFilter = 'all';

export const cloneReceipt = () => {
  const s = Store.settings;
  const r = s.receipt || {};
  return {
    paperWidth: Number(r.paperWidth) === 80 ? 80 : 58,
    headerNote: String(r.headerNote || ''),
    phone: String(r.phone ?? s.phone ?? ''),
    footer: String(r.footer || 'Terima kasih! Sila datang lagi.'),
    showQR: r.showQR !== false,
    autoPrintPOS: r.autoPrintPOS !== false,
    fallbackBrowserPrint: r.fallbackBrowserPrint !== false,
  };
};

function savedReceipt() {
  return cloneReceipt();
}

function isDirty(w) {
  return JSON.stringify(w) !== JSON.stringify(savedReceipt());
}

function printerStatusHTML(p) {
  if (p.connecting) {
    return `<span class="rc-pill is-warn">● Menyambung ke ${esc(p.name)}…</span>`;
  }
  if (p.connected) {
    return `<span class="rc-pill is-ok">● Bersambung: ${esc(p.name)}${p.bluefy ? ' (Bluefy iOS)' : ''}</span>`;
  }
  if (p.iosMethod === 'bridge' && p.bridgeUrl) {
    return `<span class="rc-pill is-ok">● HTTP Print Bridge aktif</span>`;
  }
  if (p.paired && p.supported) {
    return `<span class="rc-pill is-warn">● Dipadankan (${esc(p.name)}) — Luar talian</span>`;
  }
  if (p.ios && !p.supported) {
    return `<span class="rc-pill is-info">● iOS Safari/Chrome — Guna Bluefy (BLE) atau AirPrint</span>`;
  }
  if (!p.supported) {
    return `<span class="rc-pill is-info">● Web Bluetooth tiada — Mod AirPrint / Pelayar</span>`;
  }
  return `<span class="rc-pill is-off">● Belum disambung</span>`;
}

function previewHTML(w) {
  const shop = Store.settings.shopName || 'PICK UP N GO';
  const is80 = Number(w.paperWidth) === 80;
  return `<div class="rc-paper ${is80 ? 'w-80' : 'w-58'}" aria-label="Pratonton resit">
    <div class="rc-p-head">
      <strong>${esc(shop)}</strong>
      ${w.headerNote ? `<span>${esc(w.headerNote)}</span>` : ''}
      ${w.phone ? `<span>Tel: ${esc(w.phone)}</span>` : ''}
      <b>RESIT JUALAN POS</b>
      <em>WALK-IN POS</em>
    </div>
    <hr>
    <div class="rc-p-row"><span>Order</span><span>PNG-261223-A1</span></div>
    <div class="rc-p-row"><span>Nama</span><span>Walk-in</span></div>
    <div class="rc-p-row"><span>Staff</span><span>Kaunter</span></div>
    <hr>
    <div class="rc-p-row"><b>1× Iced Latte</b><b>RM10.00</b></div>
    <div class="rc-p-sub">Regular, Less Sweet</div>
    <div class="rc-p-row"><b>2× Croissant</b><b>RM14.00</b></div>
    <hr>
    <div class="rc-p-row rc-p-total"><b>JUMLAH</b><b>RM24.00</b></div>
    <div class="rc-p-row"><span>Bayaran</span><span>Tunai</span></div>
    <div class="rc-p-row"><span>Tunai diterima</span><span>RM50.00</span></div>
    <div class="rc-p-row"><span>Baki</span><span>RM26.00</span></div>
    ${w.showQR ? `<hr><div class="rc-p-qr"><b>SELAGI REWARDS</b><div class="rc-qr-box">QR</div><small>Imbas untuk kumpul mata</small></div>` : ''}
    <hr>
    <p class="rc-p-foot">${esc(w.footer || 'Terima kasih! Sila datang lagi.')}</p>
  </div>`;
}

function recentOrdersHTML() {
  const list = Store.orders
    .filter((o) => o.status !== 'Cancelled')
    .filter((o) => listFilter === 'pos' ? o.source === 'pos' : listFilter === 'app' ? o.source !== 'pos' : true)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 20);
  if (!list.length) {
    return `<p class="muted small" style="padding:10px 0">Tiada resit untuk penapis ini.</p>`;
  }
  return `<div class="table-wrap">
    <table class="table rc-table">
      <thead><tr><th>Order</th><th>Sumber</th><th>Pelanggan</th><th>Bayaran</th><th>Jumlah</th><th>Status</th><th>Resit</th></tr></thead>
      <tbody>${list.map((o) => {
        const isPos = o.source === 'pos';
        const isTbl = !isPos && !!o.table;
        const srcCls = isPos ? 'is-pos' : isTbl ? 'is-table' : 'is-app';
        const srcLbl = isPos ? 'POS Walk-in' : isTbl ? `Meja ${o.table}` : 'Order App';
        return `<tr>
          <td data-l="Order"><strong>${esc(o.id)}</strong><small>${fmtDateTime(o.createdAt)}</small></td>
          <td data-l="Sumber"><span class="rep-src-badge ${srcCls}">${esc(srcLbl)}</span></td>
          <td data-l="Pelanggan">${esc(o.customer?.name || (isPos ? 'Walk-in' : '-'))}</td>
          <td data-l="Bayaran">${PAY_LABEL[o.payment?.method] || o.payment?.method || '-'}</td>
          <td data-l="Jumlah"><strong>${money(o.total)}</strong></td>
          <td data-l="Status">${badge(o.payment?.status || 'Pending')}</td>
          <td data-l="Resit">
            <div class="rc-row-acts">
              <button type="button" class="btn btn-primary btn-xs" data-rc-bt="${esc(o.id)}" title="Cetak melalui printer resit Bluetooth / Bridge">${icon.print} Resit</button>
              <button type="button" class="btn btn-wa btn-xs" data-rc-wa="${esc(o.id)}" title="Hantar resit melalui WhatsApp" aria-label="Hantar resit WhatsApp ${esc(o.id)}">${icon.whatsapp}</button>
              <button type="button" class="btn btn-ghost btn-xs" data-rc-airprint="${esc(o.id)}" title="Cetak pelayar / AirPrint">${icon.print}</button>
              <button type="button" class="btn btn-ghost btn-xs" data-rc-png="${esc(o.id)}" title="Muat turun PNG">${icon.download}</button>
              <button type="button" class="btn btn-ghost btn-xs" data-rc-bin="${esc(o.id)}" title="Muat turun fail ESC/POS (.bin)">ESC</button>
            </div>
          </td>
        </tr>`;
      }).join('')}</tbody>
    </table>
  </div>`;
}

export function receiptTabHTML(w) {
  const p = printerState();
  const dirty = isDirty(w);
  const iosGuideOpen = p.ios && !p.bluefy;
  const appUrl = typeof location !== 'undefined' ? location.href.split('#')[0] + '#/staff' : '';

  return `
    <div class="settings-grid rc-grid">
      <div class="card">
        <div class="card-head">
          <h3>🖨️ Printer Resit Bluetooth &amp; iOS</h3>
          ${printerStatusHTML(p)}
        </div>
        <p class="small muted">Sambung printer resit termal BLE (58mm/80mm) sekali pada peranti ini. Apabila jualan <b>POS</b> dibayar, resit akan dijana dan dicetak secara automatik.</p>

        <div class="btn-row wrap rc-actions">
          <button type="button" class="btn btn-primary btn-sm" data-pr-connect ${p.connecting ? 'disabled' : ''}>
            ${icon.print} ${p.connected ? 'Tukar Printer' : p.paired ? 'Sambung Semula' : 'Sambung Printer'}
          </button>
          <button type="button" class="btn btn-ghost btn-sm" data-pr-test>${icon.print} Uji Cetak</button>
          ${p.paired ? '<button type="button" class="btn btn-ghost btn-sm" data-pr-forget>Lupa Printer</button>' : ''}
        </div>

        <p class="side-label">Mod Cetakan (peranti ini)</p>
        <div class="seg sm rc-method" role="tablist" aria-label="Mod cetakan">
          <button type="button" role="tab" class="${p.iosMethod === 'bluetooth' ? 'on' : ''}" data-pr-method="bluetooth">Bluetooth (BLE)</button>
          <button type="button" role="tab" class="${p.iosMethod === 'browser' ? 'on' : ''}" data-pr-method="browser">AirPrint / Pelayar</button>
          <button type="button" role="tab" class="${p.iosMethod === 'bridge' ? 'on' : ''}" data-pr-method="bridge">HTTP Bridge</button>
        </div>

        ${p.iosMethod === 'bridge' ? `<div class="rc-bridge">
          <label class="label">URL HTTP Print Bridge <small>(cth. dalam Wi-Fi kedai)</small></label>
          <div class="rc-bridge-row">
            <input class="input sm" data-pr-bridge-url value="${esc(p.bridgeUrl)}" placeholder="http://192.168.1.50:9100/print" inputmode="url">
            <button type="button" class="btn btn-dark btn-sm" data-pr-bridge-save>Simpan</button>
          </div>
          <small class="muted">Menghantar data ESC/POS (base64 JSON) ke pelayan cetak tempatan — berguna untuk iOS Safari apabila tiada Bluefy.</small>
        </div>` : ''}

        <p class="side-label">Automasi (peranti ini)</p>
        <div class="rc-switches">
          <label class="switch"><input type="checkbox" data-pr-autopos ${p.autoPOS ? 'checked' : ''}><span></span><em>Auto-cetak resit apabila bayaran POS selesai</em></label>
          <label class="switch"><input type="checkbox" data-pr-auto ${p.auto ? 'checked' : ''}><span></span><em>Auto-cetak pesanan baharu (Order App / Meja QR)</em></label>
          <label class="switch"><input type="checkbox" data-pr-fallback ${p.fallbackBrowser ? 'checked' : ''}><span></span><em>Fallback ke dialog cetak pelayar / AirPrint jika tiada Bluetooth</em></label>
        </div>

        <details class="rc-ios-guide" ${iosGuideOpen ? 'open' : ''}>
          <summary>Panduan Cetakan Bluetooth di iOS (iPhone / iPad)</summary>
          <ol class="small">
            <li>Safari &amp; Chrome di iOS tidak menyokong Web Bluetooth secara terus.</li>
            <li>Untuk cetak <b>terus ke printer resit Bluetooth</b> pada iOS, pasang aplikasi percuma <b>Bluefy – Web BLE Browser</b> dari App Store.</li>
            <li>Buka pautan Kaunter Staff di dalam Bluefy, tekan <b>Sambung Printer</b>, dan pilih printer BLE (58mm/80mm) anda.</li>
            <li>Jika menggunakan Safari / PWA biasa di iOS, pilih mod <b>AirPrint / Pelayar</b> (resit 58mm/80mm sedia dicetak) atau <b>HTTP Bridge</b>.</li>
          </ol>
          <div class="btn-row wrap">
            <button type="button" class="btn btn-ghost btn-xs" data-rc-copy-url="${esc(appUrl)}">Salin Pautan Kaunter Staff</button>
            <a class="btn btn-ghost btn-xs" href="https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055" target="_blank" rel="noopener">Bluefy di App Store ↗</a>
          </div>
        </details>
      </div>

      <div class="card">
        <div class="card-head"><h3>⚙️ Tetapan Resit (Kedai)</h3></div>
        <p class="small muted">Tetapan ini disegerakkan ke semua peranti Admin &amp; Staff.</p>

        <p class="side-label">Saiz kertas</p>
        <div class="seg sm rc-width" role="tablist" aria-label="Saiz kertas resit">
          <button type="button" role="tab" class="${Number(w.paperWidth) === 58 ? 'on' : ''}" data-rc-width="58">58mm (32 aksara)</button>
          <button type="button" role="tab" class="${Number(w.paperWidth) === 80 ? 'on' : ''}" data-rc-width="80">80mm (48 aksara)</button>
        </div>

        <label class="label">Nota header / alamat <small>(pilihan)</small></label>
        <input class="input sm" data-rc-f="headerNote" value="${esc(w.headerNote)}" maxlength="90" placeholder="cth: No. 12, Jalan Kopi • SSM 0012345-A">

        <label class="label">No. telefon pada resit</label>
        <input class="input sm" data-rc-f="phone" value="${esc(w.phone)}" maxlength="30" placeholder="cth: 012-345 6789">

        <label class="label">Mesej footer resit</label>
        <input class="input sm" data-rc-f="footer" value="${esc(w.footer)}" maxlength="120" placeholder="Terima kasih! Sila datang lagi.">

        <div class="rc-switches" style="margin-top:12px">
          <label class="switch"><input type="checkbox" data-rc-b="showQR" ${w.showQR ? 'checked' : ''}><span></span><em>Papar QR Selagi Rewards pada resit</em></label>
          <label class="switch"><input type="checkbox" data-rc-b="autoPrintPOS" ${w.autoPrintPOS ? 'checked' : ''}><span></span><em>Lalai: auto-cetak resit apabila POS dibayar</em></label>
          <label class="switch"><input type="checkbox" data-rc-b="fallbackBrowserPrint" ${w.fallbackBrowserPrint ? 'checked' : ''}><span></span><em>Lalai: buka cetak pelayar jika printer Bluetooth tiada</em></label>
        </div>

        <div class="btn-row" style="margin-top:14px">
          <button type="button" class="btn btn-ghost" data-rc-reset ${dirty ? '' : 'disabled'}>Reset</button>
          <button type="button" class="btn btn-primary" data-rc-save ${dirty ? '' : 'disabled'}>Simpan Tetapan Resit</button>
        </div>
      </div>

      <div class="card rc-preview-card">
        <div class="card-head"><h3>Pratonton Resit</h3><small class="muted">${Number(w.paperWidth) === 80 ? '80mm' : '58mm'}</small></div>
        ${previewHTML(w)}
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="card-head">
        <h3>Resit Terkini</h3>
        <div class="seg sm rc-filter" role="tablist" aria-label="Penapis resit">
          <button type="button" class="${listFilter === 'all' ? 'on' : ''}" data-rc-lfilter="all">Semua</button>
          <button type="button" class="${listFilter === 'pos' ? 'on' : ''}" data-rc-lfilter="pos">POS</button>
          <button type="button" class="${listFilter === 'app' ? 'on' : ''}" data-rc-lfilter="app">Order App</button>
        </div>
      </div>
      ${recentOrdersHTML()}
    </div>`;
}

function downloadEscPosBin(o) {
  const bytes = receiptBytesForOrder(o, { reprint: true });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  a.download = `resit-${o.id}.bin`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function printOrderViaPreferred(order) {
  const p = printerState();
  if (p.iosMethod === 'bridge' && p.bridgeUrl) {
    await printOrder(order, { reprint: true });
    return toast(`🖨️ Resit ${order.id} dihantar ke Bridge`, 'success');
  }
  if (p.supported && p.iosMethod !== 'browser') {
    if (!p.connected) await connectPrinter();
    await printOrder(order, { reprint: true });
    return toast(`🖨️ Resit ${order.id} dicetak`, 'success');
  }
  toast('Membuka dialog cetak resit (AirPrint / Pelayar)…');
  return printReceipt(order);
}

export async function receiptClick(t, st, rerender) {
  const w = st.receipt;

  const lf = t.closest('[data-rc-lfilter]');
  if (lf) { listFilter = lf.dataset.rcLfilter; rerender(); return true; }

  const rw = t.closest('[data-rc-width]');
  if (rw) { w.paperWidth = Number(rw.dataset.rcWidth) === 80 ? 80 : 58; rerender(); return true; }

  const pm = t.closest('[data-pr-method]');
  if (pm) {
    setIOSPrintMethod(pm.dataset.prMethod);
    toast(pm.dataset.prMethod === 'bluetooth' ? 'Mod Bluetooth (BLE) dipilih' : pm.dataset.prMethod === 'bridge' ? 'Mod HTTP Print Bridge dipilih' : 'Mod AirPrint / Pelayar dipilih');
    rerender();
    return true;
  }

  if (t.closest('[data-pr-bridge-save]')) {
    const inp = t.closest('.rc-bridge')?.querySelector('[data-pr-bridge-url]');
    const url = inp?.value.trim() || '';
    if (url && !/^https?:\/\//i.test(url)) {
      toast('URL mesti bermula dengan http:// atau https://', 'error');
      return true;
    }
    setIOSPrintMethod('bridge', url);
    toast('URL HTTP Print Bridge disimpan', 'success');
    rerender();
    return true;
  }

  const copy = t.closest('[data-rc-copy-url]');
  if (copy) {
    try {
      await navigator.clipboard.writeText(copy.dataset.rcCopyUrl);
      toast('Pautan Kaunter Staff disalin — tampal dalam Bluefy', 'success');
    } catch {
      toast(copy.dataset.rcCopyUrl, 'info', 6000);
    }
    return true;
  }

  const pc = t.closest('[data-pr-connect]');
  if (pc) {
    busy(pc, async () => {
      const p = await connectPrinter();
      toast(`🖨️ ${p.name} bersambung`, 'success');
    });
    return true;
  }

  const pt = t.closest('[data-pr-test]');
  if (pt) {
    busy(pt, async () => {
      const p = printerState();
      if (p.iosMethod === 'bridge' && p.bridgeUrl) {
        await testBridgePrint(p.bridgeUrl);
        return toast('Uji cetak dihantar ke HTTP Bridge', 'success');
      }
      if (p.supported && p.iosMethod !== 'browser') {
        if (!p.connected) await connectPrinter();
        await testPrint();
        return toast('Resit ujian dihantar ke printer Bluetooth', 'success');
      }
      const sample = {
        id: 'TEST-PRINT',
        source: 'pos',
        createdAt: Date.now(),
        pickupDate: new Date().toISOString().slice(0, 10),
        pickupTime: '12:00',
        customer: { name: 'Ujian Cetak', phone: '' },
        staff: { name: Store.user?.name || 'Admin' },
        items: [{ qty: 1, name: 'Ujian Kertas Termal', unitPrice: 0, variant: { Saiz: `${p.paperWidth}mm` } }],
        subtotal: 0,
        discount: 0,
        total: 0,
        payment: { method: 'cash', status: 'Verified', cashReceived: 0, change: 0 },
        status: 'Completed',
      };
      await printReceipt(sample);
      toast('Membuka uji cetak (AirPrint / Pelayar)');
    });
    return true;
  }

  if (t.closest('[data-pr-forget]')) {
    if (await confirmDialog('Putuskan sambungan & lupa printer pada peranti ini?', { title: 'Lupa printer', ok: 'Lupa', danger: true })) {
      forgetPrinter();
      toast('Printer dibuang dari peranti ini');
      rerender();
    }
    return true;
  }

  if (t.closest('[data-rc-reset]')) { st.receipt = cloneReceipt(); rerender(); return true; }

  const save = t.closest('[data-rc-save]');
  if (save) {
    busy(save, async () => {
      await Store.saveSettings({ receipt: { ...w } });
      st.receipt = cloneReceipt();
      toast('Tetapan resit disimpan', 'success');
      rerender();
    });
    return true;
  }

  const bt = t.closest('[data-rc-bt]');
  if (bt) {
    const o = Store.order(bt.dataset.rcBt);
    if (o) busy(bt, () => printOrderViaPreferred(o));
    return true;
  }

  const wa = t.closest('[data-rc-wa]');
  if (wa) {
    const o = Store.order(wa.dataset.rcWa);
    if (o) {
      const initPhone = o.customer?.phone || '';
      const ok = isValidPhone(initPhone);
      const md = modal(`<div class="pos-wa-box">
        <p class="small muted" style="margin:0 0 8px">Order <b>${esc(o.id)}</b> • ${money(o.total)}</p>
        <label class="label" for="rc-wa-phone">No. WhatsApp pelanggan</label>
        <div class="pos-wa-row">
          <input id="rc-wa-phone" class="input sm" data-rc-wa-phone value="${esc(initPhone)}" placeholder="cth: 012-345 6789" inputmode="tel" maxlength="16">
          <a class="btn btn-wa btn-sm ${ok ? '' : 'is-disabled'}" data-rc-wa-send href="${ok ? esc(receiptWaLink(o, initPhone)) : '#'}" target="_blank" rel="noopener">${icon.whatsapp} Hantar</a>
        </div>
        <small class="muted" data-rc-wa-hint>${ok ? 'Tekan Hantar untuk buka WhatsApp dengan resit lengkap.' : 'Masukkan no. WhatsApp pelanggan yang sah.'}</small>
      </div>`, { title: 'Hantar Resit WhatsApp' });
      const inp = md.el.querySelector('[data-rc-wa-phone]');
      const send = md.el.querySelector('[data-rc-wa-send]');
      const hint = md.el.querySelector('[data-rc-wa-hint]');
      inp?.addEventListener('input', () => {
        const val = inp.value.trim();
        const valid = isValidPhone(val);
        send.href = valid ? receiptWaLink(o, val) : '#';
        send.classList.toggle('is-disabled', !valid);
        hint.textContent = valid ? 'Tekan Hantar untuk buka WhatsApp dengan resit lengkap.' : 'Nombor tidak sah — guna format Malaysia (cth: 0123456789).';
      });
      send?.addEventListener('click', (e) => {
        if (!isValidPhone(inp.value.trim())) { e.preventDefault(); toast('Masukkan no. WhatsApp yang sah.', 'error'); inp.focus(); }
        else md.close();
      });
      setTimeout(() => inp?.focus(), 60);
    }
    return true;
  }

  const ap = t.closest('[data-rc-airprint]');
  if (ap) {
    const o = Store.order(ap.dataset.rcAirprint);
    if (o) printReceipt(o);
    return true;
  }

  const png = t.closest('[data-rc-png]');
  if (png) {
    const o = Store.order(png.dataset.rcPng);
    if (o) busy(png, () => downloadReceipt(o));
    return true;
  }

  const bin = t.closest('[data-rc-bin]');
  if (bin) {
    const o = Store.order(bin.dataset.rcBin);
    if (o) {
      downloadEscPosBin(o);
      toast(`Fail ESC/POS resit-${o.id}.bin dimuat turun`, 'success');
    }
    return true;
  }

  return false;
}

export function receiptInput(t, st) {
  if (t.matches('[data-rc-f]')) {
    st.receipt[t.dataset.rcF] = t.value;
    return true;
  }
  return false;
}

export function receiptChange(t, st, rerender) {
  if (t.matches('[data-rc-b]')) {
    st.receipt[t.dataset.rcB] = t.checked;
    rerender();
    return true;
  }
  if (t.matches('[data-pr-auto]')) {
    setAutoPrint(t.checked);
    toast(t.checked ? 'Auto-cetak Order App dihidupkan' : 'Auto-cetak Order App dimatikan');
    return true;
  }
  if (t.matches('[data-pr-autopos]')) {
    setAutoPOSPrint(t.checked);
    toast(t.checked ? 'Auto-cetak resit POS dihidupkan' : 'Auto-cetak resit POS dimatikan');
    return true;
  }
  if (t.matches('[data-pr-fallback]')) {
    setFallbackBrowserPrint(t.checked);
    toast(t.checked ? 'Fallback AirPrint / Pelayar dihidupkan' : 'Fallback AirPrint / Pelayar dimatikan');
    return true;
  }
  return false;
}
