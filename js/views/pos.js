// ---------------------------------------------------------------------------
// Simple POS for the staff counter: walk-in sales.
//   menu grid (search + category) → ticket → pay (cash with change / DuitNow)
//   → saved as an order (source: 'pos') that does NOT use a pickup slot.
// The sale is written with the existing order rules: created as a pending
// order by the staff account, then immediately marked paid by staff.
// ---------------------------------------------------------------------------
import { Store } from '../store.js';
import { categories } from '../categories.js';
import { itemVisual } from '../food-art.js';
import { defaultVariant, unitPrice, variantText, normalizeVariant, priceRange } from '../cart.js';
import { addonsFor, addonsHTML, toggleAddon } from '../addons.js';
import { $, esc, money, orderId, todayStr, isValidPhone } from '../utils.js';
import { icon, toast, modal, busy, confirmDialog } from '../ui.js';
import { renderQR } from '../qr.js';
import { printReceipt } from './shared.js';
import { normalizeLoyaltyPhone, loyaltyResult } from '../loyalty.js';
import { printerState, connectPrinter, printOrder, autoPrintPOSOrder } from '../printer.js';
import { receiptWaLink } from '../whatsapp.js';

const HELD_KEY = 'png.pos.held.v1';
const TILE_MODE_KEY = 'png.pos.tileMode.v1';

function loadHeld() {
  try {
    const raw = JSON.parse(localStorage.getItem(HELD_KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}
function saveHeld(list) {
  try { localStorage.setItem(HELD_KEY, JSON.stringify(list)); } catch { /* ignore quota */ }
}
function loadTileMode() {
  try { return localStorage.getItem(TILE_MODE_KEY) === 'photo' ? 'photo' : 'color'; } catch { return 'color'; }
}

const pos = {
  q: '',
  cat: '',
  lines: [], // { key, menuId, qty, variant, note }
  name: '',
  phone: '',
  note: '',
  serviceType: 'walk-in', // 'walk-in' | 'dine-in' | 'takeaway'
  method: 'cash',
  cash: '',
  discType: 'none', // 'none' | 'percent' | 'fixed' | 'code'
  discValue: '',
  discCode: '',
  ticketOpen: false, // phone: ticket sheet expanded
  searchOpen: false,
  catMenuOpen: false,
  moreOpen: false,
  tileMode: loadTileMode(), // 'color' | 'photo'
  held: loadHeld(),
  lastKey: '', // highlight the line just added
  todoCount: 0,
  drawerOpen: false,
};

/** Discount for the current ticket: { amount, label, error }. Never more than the subtotal. */
function discountInfo(subtotal) {
  const none = { amount: 0, label: '', error: '' };
  if (!subtotal || pos.discType === 'none') return none;
  if (pos.discType === 'percent') {
    const v = Math.min(100, Math.max(0, Number(pos.discValue) || 0));
    if (!v) return none;
    return { amount: +(subtotal * v / 100).toFixed(2), label: `${+v.toFixed(2)}%`, error: '' };
  }
  if (pos.discType === 'fixed') {
    const v = Math.max(0, Number(pos.discValue) || 0);
    if (!v) return none;
    return { amount: +Math.min(v, subtotal).toFixed(2), label: money(Math.min(v, subtotal)), error: '' };
  }
  const code = pos.discCode.trim().toUpperCase();
  if (!code) return none;
  const promo = (Store.settings.promos || []).find((p) => p.active && String(p.code).toUpperCase() === code);
  if (!promo) return { ...none, error: 'Kod promo tidak sah.' };
  if (subtotal < (Number(promo.minSpend) || 0)) return { ...none, error: `Min. belanja ${money(promo.minSpend)} untuk ${promo.code}.` };
  const amt = promo.type === 'percent' ? subtotal * Number(promo.value) / 100 : Number(promo.value);
  return { amount: +Math.min(amt, subtotal).toFixed(2), label: promo.code, error: '' };
}
const payable = () => { const sub = ticketTotal(); return +(sub - discountInfo(sub).amount).toFixed(2); };

const lineKey = (menuId, variant, note = '') => `${menuId}|${JSON.stringify(variant)}|${note.trim()}`;
/** Item has at least one variation group with a real choice. */
const hasVariations = (m) => (m?.variants || []).some((g) => (g.options || []).length > 1);
const hasChoices = (m) => !!m && (hasVariations(m) || addonsFor(m).length > 0);

function ticketLines() {
  return pos.lines
    .map((l) => {
      const m = Store.menuItem(l.menuId);
      if (!m) return null;
      const price = unitPrice(m, l.variant);
      return { ...l, item: m, unitPrice: price, lineTotal: +(price * l.qty).toFixed(2) };
    })
    .filter(Boolean);
}
const ticketTotal = () => +ticketLines().reduce((s, l) => s + l.lineTotal, 0).toFixed(2);
const ticketCount = () => pos.lines.reduce((s, l) => s + l.qty, 0);

function addItem(id, variant, qty = 1, note = '') {
  const m = Store.menuItem(id);
  if (!m) return;
  if (!m.available) return toast(`${m.name} sold out`, 'error');
  const v = normalizeVariant(m, variant || defaultVariant(m));
  const key = lineKey(id, v, note);
  const ex = pos.lines.find((l) => l.key === key);
  if (ex) ex.qty = Math.min(99, ex.qty + qty);
  else pos.lines.push({ key, menuId: id, qty: Math.min(99, qty), variant: v, note: note.trim() });
  pos.lastKey = key;
  pos.ticketOpen = true;
  if (navigator.vibrate) navigator.vibrate(15);
}

/**
 * Variation picker for items with choices (portion, spice, hot/iced, add-ons…).
 * `editKey` re-opens it for an existing ticket line so its variation can be changed.
 */
function openVariantPicker(id, onDone, editKey = null) {
  const m = Store.menuItem(id);
  if (!m) return;
  const editing = editKey ? pos.lines.find((l) => l.key === editKey) : null;
  const sel = { ...defaultVariant(m), ...(editing?.variant || {}) };
  let qty = editing?.qty || 1;
  let note = editing?.note || '';
  const md = modal('', { title: editing ? 'Ubah pilihan' : hasVariations(m) ? 'Pilih variasi' : 'Pilih add-on' });
  const draw = () => {
    const price = unitPrice(m, sel);
    md.el.innerHTML = `<div class="pos-variant">
      <div class="pv-head"><span class="pv-art">${itemVisual(m)}</span><div><strong>${esc(m.name)}</strong><small class="muted">Harga asas ${money(m.price)}</small></div></div>
      ${(m.variants || []).map((g, gi) => `<div class="pv-group">
        <p class="pv-label">${esc(g.name)}</p>
        <div class="pv-opts">${g.options.map((o, oi) => `<button type="button" class="pv-opt ${sel[g.name] === o.label ? 'on' : ''}" data-g="${gi}" data-o="${oi}" aria-pressed="${sel[g.name] === o.label}">
          <span>${esc(o.label)}</span>${Number(o.price) ? `<small>${o.price > 0 ? '+' : '−'}${money(Math.abs(o.price))}</small>` : ''}
        </button>`).join('')}</div>
      </div>`).join('')}
      ${addonsHTML(m, sel, { esc, money, btnClass: 'pv-opt', groupClass: 'pv-opts', titleTag: 'p' }).split('<p class="addon-title">').join('<p class="pv-label addon-title">')}
      <input class="input sm pv-note" data-pv-note value="${esc(note)}" maxlength="80" placeholder="Nota item (pilihan), cth: tanpa bawang">
      <div class="pv-foot">
        <div class="stepper big-ish"><button type="button" data-pv-dec aria-label="Kurang">${icon.minus}</button><output>${qty}</output><button type="button" data-pv-inc aria-label="Tambah">${icon.plus}</button></div>
        <button type="button" class="btn btn-primary btn-lg pv-add" data-pv-add>${editing ? 'Simpan' : 'Tambah'} • ${money(price * qty)}</button>
      </div>
    </div>`;
  };
  draw();
  md.el.addEventListener('input', (e) => { if (e.target.matches('[data-pv-note]')) note = e.target.value; });
  md.el.addEventListener('click', (e) => {
    const opt = e.target.closest('[data-g]');
    if (opt) {
      const g = m.variants[Number(opt.dataset.g)];
      sel[g.name] = g.options[Number(opt.dataset.o)].label;
      return draw();
    }
    const ao = e.target.closest('[data-addon]');
    if (ao) {
      const g = addonsFor(m).find((x) => x.id === ao.closest('[data-addon-group]').dataset.addonGroup);
      const err = g && toggleAddon(sel, g, ao.dataset.addon);
      if (err) toast(err, 'error');
      return draw();
    }
    if (e.target.closest('[data-pv-inc]')) { qty = Math.min(99, qty + 1); return draw(); }
    if (e.target.closest('[data-pv-dec]')) { qty = Math.max(1, qty - 1); return draw(); }
    if (e.target.closest('[data-pv-add]')) {
      if (editing) pos.lines = pos.lines.filter((l) => l.key !== editKey);
      addItem(id, { ...sel }, qty, note);
      md.close();
      onDone?.();
    }
  });
}

function setQty(key, qty) {
  const l = pos.lines.find((x) => x.key === key);
  if (!l) return;
  if (qty <= 0) pos.lines = pos.lines.filter((x) => x.key !== key);
  else l.qty = Math.min(99, qty);
}

function resetTicket() {
  Object.assign(pos, {
    lines: [], name: '', phone: '', note: '', serviceType: 'walk-in',
    method: 'cash', cash: '', discType: 'none', discValue: '', discCode: '',
    lastKey: '', ticketOpen: false, moreOpen: false,
  });
}

function parkCurrentTicket() {
  if (!pos.lines.length) return false;
  const sub = ticketTotal();
  const disc = discountInfo(sub);
  const label = pos.name.trim() || (pos.serviceType === 'dine-in' ? 'Dine in' : pos.serviceType === 'takeaway' ? 'Bungkus' : `Tiket #${pos.held.length + 1}`);
  pos.held.unshift({
    id: `T${Date.now().toString(36).toUpperCase()}`,
    at: Date.now(),
    label,
    lines: pos.lines.map((l) => ({ ...l })),
    name: pos.name,
    phone: pos.phone,
    note: pos.note,
    serviceType: pos.serviceType,
    discType: pos.discType,
    discValue: pos.discValue,
    discCode: pos.discCode,
    total: +(sub - disc.amount).toFixed(2),
    count: ticketCount(),
  });
  pos.held = pos.held.slice(0, 20);
  saveHeld(pos.held);
  resetTicket();
  return true;
}

function openHeldTicketsModal(syncAll) {
  const md = modal('', { title: 'Tiket Disimpan' });
  const draw = () => {
    if (!pos.held.length) {
      md.el.innerHTML = `<div class="empty lv-held-empty"><div class="empty-emoji">🧾</div><h3>Tiada tiket disimpan</h3><p>Tekan <b>Simpan Tiket</b> semasa melayan pelanggan lain untuk buka semula kemudian.</p></div>`;
      return;
    }
    md.el.innerHTML = `<div class="lv-held-list">${pos.held.map((h) => {
      const t = new Date(h.at).toLocaleTimeString('ms-MY', { hour: '2-digit', minute: '2-digit' });
      return `<div class="lv-held-row" data-held-id="${esc(h.id)}">
        <button type="button" class="lv-held-main" data-held-resume>
          <strong>${esc(h.label)}</strong>
          <small>${h.count} item · ${t}${h.phone ? ` · ${esc(h.phone)}` : ''}</small>
        </button>
        <strong class="lv-held-amt">${money(h.total)}</strong>
        <button type="button" class="lv-ico-btn danger" data-held-del aria-label="Padam tiket">${icon.trash}</button>
      </div>`;
    }).join('')}</div>`;
  };
  draw();
  md.el.addEventListener('click', (e) => {
    const row = e.target.closest('[data-held-id]');
    if (!row) return;
    const id = row.dataset.heldId;
    if (e.target.closest('[data-held-del]')) {
      pos.held = pos.held.filter((x) => x.id !== id);
      saveHeld(pos.held);
      draw();
      syncAll();
      return;
    }
    if (e.target.closest('[data-held-resume]')) {
      const target = pos.held.find((x) => x.id === id);
      if (!target) return;
      pos.held = pos.held.filter((x) => x.id !== id);
      if (pos.lines.length) parkCurrentTicket();
      saveHeld(pos.held);
      Object.assign(pos, {
        lines: target.lines.map((l) => ({ ...l })),
        name: target.name || '',
        phone: target.phone || '',
        note: target.note || '',
        serviceType: target.serviceType || 'walk-in',
        discType: target.discType || 'none',
        discValue: target.discValue || '',
        discCode: target.discCode || '',
        ticketOpen: true,
        lastKey: '',
      });
      md.close();
      syncAll();
      toast(`Tiket "${target.label}" dibuka semula`, 'success');
    }
  });
}

function openCustomerModal(syncAll) {
  const md = modal('', { title: 'Pelanggan & Nota' });
  const draw = () => {
    const st = loyaltyState();
    md.el.innerHTML = `<div class="lv-cust-form">
      <div class="pos-loyalty ${st.cls}">
        <div class="plo-head"><span class="plo-chip">⭐ WhatsApp &amp; Selagi Rewards</span><small>Hantar resit + kumpul point</small></div>
        <input class="input" data-cf="phone" value="${esc(pos.phone)}" placeholder="No. WhatsApp (cth: 012-345 6789)" inputmode="tel" autocomplete="off" maxlength="15">
        <small class="plo-hint" data-cf-hint>${st.hint}</small>
      </div>
      <label class="label" for="lv-cname">Nama pelanggan <small>(pilihan)</small></label>
      <input id="lv-cname" class="input" data-cf="name" value="${esc(pos.name)}" placeholder="Walk-in" maxlength="40">
      <label class="label" for="lv-cnote">Nota pesanan <small>(pilihan)</small></label>
      <input id="lv-cnote" class="input" data-cf="note" value="${esc(pos.note)}" placeholder="cth: kurang manis, bungkus asing" maxlength="120">
      <div class="btn-row">
        ${pos.phone || pos.name || pos.note ? `<button type="button" class="btn btn-ghost" data-cf-clear>Kosongkan</button>` : ''}
        <button type="button" class="btn btn-primary btn-lg" data-cf-save>Simpan</button>
      </div>
    </div>`;
  };
  draw();
  md.el.addEventListener('input', (e) => {
    const f = e.target.dataset.cf;
    if (!f) return;
    pos[f] = e.target.value;
    if (f === 'phone') {
      const st = loyaltyState();
      const box = md.el.querySelector('.pos-loyalty');
      if (box) box.className = `pos-loyalty ${st.cls}`;
      const hint = md.el.querySelector('[data-cf-hint]');
      if (hint) hint.innerHTML = st.hint;
    }
  });
  md.el.addEventListener('click', (e) => {
    if (e.target.closest('[data-cf-clear]')) {
      pos.phone = ''; pos.name = ''; pos.note = '';
      draw();
      return;
    }
    if (e.target.closest('[data-cf-save]')) {
      md.close();
      syncAll();
    }
  });
}

function openDiscountModal(syncAll) {
  const md = modal('', { title: 'Diskaun / Kod Promo' });
  const draw = () => {
    const sub = ticketTotal();
    md.el.innerHTML = `<div class="lv-disc-modal">
      ${discountHTML(sub)}
      <div class="lv-disc-sum">${sumHTML(sub)}</div>
      <div class="btn-row">
        <button type="button" class="btn btn-ghost" data-dm-clear>Buang Diskaun</button>
        <button type="button" class="btn btn-primary btn-lg" data-dm-done>Selesai</button>
      </div>
    </div>`;
  };
  draw();
  md.el.addEventListener('input', (e) => {
    const df = e.target.dataset.disc;
    if (!df) return;
    pos[df] = df === 'discValue' ? e.target.value.replace(/[^0-9.]/g, '') : e.target.value;
    if (df === 'discValue') {
      const sub = ticketTotal();
      const d = discountInfo(sub);
      const sum = md.el.querySelector('.lv-disc-sum');
      if (sum) sum.innerHTML = sumHTML(sub);
      const msg = md.el.querySelector('[data-disc-msg]');
      if (msg) { msg.className = `pos-disc-msg ${d.error ? 'danger' : 'ok'}`; msg.textContent = d.error || (d.amount ? `✓ Diskaun ${d.label} = −${money(d.amount)}` : ''); }
    }
  });
  md.el.addEventListener('click', (e) => {
    const dt = e.target.closest('[data-disc-type]');
    if (dt) { pos.discType = dt.dataset.discType; pos.discValue = ''; pos.discCode = ''; return draw(); }
    const dq = e.target.closest('[data-disc-quick]');
    if (dq) { pos.discValue = dq.dataset.discQuick; return draw(); }
    if (e.target.closest('[data-disc-apply]')) {
      const d = discountInfo(ticketTotal());
      if (d.error) toast(d.error, 'error');
      else if (d.amount) toast(`Kod ${d.label} digunakan`, 'success');
      return draw();
    }
    if (e.target.closest('[data-dm-clear]')) {
      pos.discType = 'none'; pos.discValue = ''; pos.discCode = '';
      md.close(); syncAll(); return;
    }
    if (e.target.closest('[data-dm-done]')) { md.close(); syncAll(); }
  });
}

// ---------------------------------------------------------------------------
function filteredMenu() {
  const q = pos.q.trim().toLowerCase();
  return Store.menu
    .filter((m) => (!pos.cat || m.category === pos.cat) && (!q || `${m.name} ${m.desc || ''} ${m.category || ''}`.toLowerCase().includes(q)))
    .sort((a, b) => (b.available - a.available) || a.name.localeCompare(b.name));
}

/** Loyverse-style flat color & shape mapping per menu category/item. */
function tileTone(m) {
  const cat = String(m.category || '').toLowerCase();
  const name = String(m.name || '').toLowerCase();
  if (/add[\s-]?on|extra|topping|baju|merch|side|lain/.test(cat) || /^add[\s-]?on\b/.test(name)) return 'grey';
  if (/kudap|snack|goreng|makan|food|meal|rice|nasi|mee|mi\b|pasta|roti|pastry|cake|kek|dessert|waffle/.test(cat)) return 'red';
  if (/refresh|fruit|juice|jus|soda|mojito|sparkl|tea|teh|mango|berry|apple|peach|lemon|lychee/.test(cat)) return 'amber';
  if (/choco|coklat|cocoa|milo|signature|special|combo|set\b|milkshake|frappe/.test(cat)) return 'blue';
  if (/coffee|kopi|drink|minum|latte|espresso|matcha|mocha|americano/.test(cat)) return 'lime';
  const palette = ['lime', 'amber', 'blue', 'red', 'grey'];
  let hash = 0;
  for (let i = 0; i < cat.length; i++) hash = (hash * 31 + cat.charCodeAt(i)) | 0;
  return palette[Math.abs(hash) % palette.length];
}

function activeCatLabel() {
  if (!pos.cat) return 'Semua item';
  return categories().find((c) => c.id === pos.cat)?.name || pos.cat;
}

function menuGridInnerHTML(list = filteredMenu()) {
  const qtyIn = (id) => pos.lines.filter((l) => l.menuId === id).reduce((s, l) => s + l.qty, 0);
  if (!list.length) {
    return `<div class="empty pos-empty"><div class="empty-emoji">🔍</div><h3>Tiada menu dijumpai</h3><p>Cuba kata kunci atau kategori lain.</p>${pos.q || pos.cat ? `<button type="button" class="btn btn-ghost btn-sm" data-pos-reset-filter>Reset penapis</button>` : ''}</div>`;
  }
  const isPhoto = pos.tileMode === 'photo';
  return `<div class="lv-grid ${isPhoto ? 'is-photo' : ''}">${list.map((m) => {
    const n = qtyIn(m.id);
    const r = priceRange(m);
    const tone = tileTone(m);
    const priceLabel = m.available
      ? (r.max > r.min ? `dari ${money(r.min)}` : money(r.min))
      : 'Sold out';
    const hasVar = m.available && hasChoices(m);
    return `<button type="button" class="lv-tile tone-${tone} ${tone === 'red' && !isPhoto ? 'is-octagon' : ''} ${m.available ? '' : 'off'} ${n ? 'in' : ''}" data-pos-add="${esc(m.id)}" ${m.available ? '' : 'disabled'} aria-label="Tambah ${esc(m.name)}">
      ${n ? `<i class="lv-qty" aria-label="${n} dalam tiket">${n}</i>` : ''}
      ${isPhoto ? `<span class="lv-tile-art">${itemVisual(m)}</span>` : ''}
      <span class="lv-tile-name">${esc(m.name)}</span>
      <span class="lv-tile-price">${priceLabel}${hasVar ? ' • +' : ''}</span>
    </button>`;
  }).join('')}</div>`;
}

function catMenuInnerHTML() {
  const cats = categories();
  const total = Store.menu.length;
  const countOf = (id) => Store.menu.filter((m) => m.category === id).length;
  return `<button type="button" class="lv-pop-item ${!pos.cat ? 'on' : ''}" data-pos-cat=""><span>Semua item</span><small>${total}</small></button>
    ${cats.map((c) => `<button type="button" class="lv-pop-item ${pos.cat === c.id ? 'on' : ''}" data-pos-cat="${esc(c.id)}"><span>${esc(c.name)}</span><small>${countOf(c.id)}</small></button>`).join('')}`;
}

function catBarInnerHTML() {
  const cats = categories().slice(0, 4);
  return `${cats.map((c) => `<button type="button" role="tab" aria-selected="${pos.cat === c.id}" class="lv-cattab ${pos.cat === c.id ? 'on' : ''}" data-pos-cat="${esc(c.id)}">${esc(c.name)}</button>`).join('')}
    <button type="button" role="tab" aria-selected="${!pos.cat}" class="lv-cattab lv-cattab-all ${!pos.cat ? 'on' : ''}" data-pos-cat="" aria-label="Semua item" title="Semua item">${icon.grid}</button>`;
}

/** Right-hand Loyverse-style Ticket panel. */
function ticketInnerHTML() {
  const lines = ticketLines();
  const count = ticketCount();
  const sub = ticketTotal();
  const disc = discountInfo(sub);
  const net = +(sub - disc.amount).toFixed(2);
  const heldCount = pos.held.length;
  const hasCust = !!(pos.phone || pos.name || pos.note);
  const ps = printerState();

  return `
    <div class="lv-thead">
      <button type="button" class="lv-thead-title" data-t-toggle aria-expanded="${pos.ticketOpen}">
        <span class="lv-title-txt">Tiket</span>
        ${count ? `<i class="lv-tcount">${count}</i>` : ''}
      </button>
      <div class="lv-thead-actions">
        <button type="button" class="lv-ico-btn ${hasCust ? 'has-dot' : ''}" data-pos-cust title="Pelanggan / WhatsApp / Rewards" aria-label="Pelanggan dan WhatsApp">${icon.user}</button>
        <div class="lv-more-wrap">
          <button type="button" class="lv-ico-btn" data-pos-more title="Lagi pilihan" aria-label="Pilihan tiket" aria-expanded="${pos.moreOpen}">${icon.more}</button>
          ${pos.moreOpen ? `<div class="lv-popover lv-more-pop" role="menu">
            <button type="button" role="menuitem" class="lv-pop-item" data-pos-disc-open><span>Diskaun / Kod promo</span>${disc.amount ? `<small class="ok">−${money(disc.amount)}</small>` : ''}</button>
            <button type="button" role="menuitem" class="lv-pop-item" data-pos-tile-mode><span>Gaya grid: ${pos.tileMode === 'photo' ? 'Foto' : 'Warna'}</span><small>Tukar</small></button>
            <button type="button" role="menuitem" class="lv-pop-item" data-printer-connect><span>${ps.connected ? `Printer: ${esc(ps.name || 'Aktif')}` : 'Sambung printer'}</span></button>
            <button type="button" role="menuitem" class="lv-pop-item" data-mode="orders"><span>Pesanan Pickup</span>${pos.todoCount ? `<small class="warn">${pos.todoCount}</small>` : ''}</button>
            ${count ? `<button type="button" role="menuitem" class="lv-pop-item danger" data-pos-clear><span>Kosongkan tiket</span></button>` : ''}
          </div>` : ''}
        </div>
      </div>
    </div>

    <div class="lv-stype-wrap">
      <select class="lv-stype" data-pos-stype aria-label="Jenis pesanan">
        <option value="walk-in" ${pos.serviceType === 'walk-in' ? 'selected' : ''}>Walk-in</option>
        <option value="dine-in" ${pos.serviceType === 'dine-in' ? 'selected' : ''}>Dine in</option>
        <option value="takeaway" ${pos.serviceType === 'takeaway' ? 'selected' : ''}>Bungkus</option>
      </select>
      <span class="lv-stype-chev" aria-hidden="true">${icon.chevronDown}</span>
    </div>

    ${hasCust ? `<button type="button" class="lv-cust-chip" data-pos-cust>
      <span>${esc(pos.name || 'Walk-in')}${pos.phone ? ` · ${esc(pos.phone)}` : ''}${pos.note ? ` — ${esc(pos.note)}` : ''}</span>
      <small>Ubah</small>
    </button>` : ''}

    ${count ? `<ul class="lv-lines">${lines.map((l) => `<li class="lv-line ${l.key === pos.lastKey ? 'just' : ''}" data-key="${esc(l.key)}">
        <div class="lv-line-top">
          <div class="lv-line-main">
            <strong>${esc(l.item.name)} <span class="lv-line-x">× ${l.qty}</span></strong>
            ${variantText(l.variant) ? `<small class="lv-var">${esc(variantText(l.variant))}</small>` : ''}
            ${l.note ? `<small class="lv-note">Nota: ${esc(l.note)}</small>` : ''}
          </div>
          <strong class="lv-line-total">${money(l.lineTotal)}</strong>
        </div>
        <div class="lv-line-ctrl">
          <small class="muted">${money(l.unitPrice)} / unit${hasChoices(l.item) ? ` · <button type="button" class="link-btn" data-t-edit>Ubah</button>` : ''}</small>
          <div class="pt-qty">
            <button type="button" data-t-dec aria-label="Kurang ${esc(l.item.name)}">${l.qty === 1 ? icon.trash : icon.minus}</button>
            <output aria-label="Kuantiti">${l.qty}</output>
            <button type="button" data-t-inc aria-label="Tambah ${esc(l.item.name)}">${icon.plus}</button>
          </div>
        </div>
      </li>`).join('')}</ul>
      <div class="lv-summary">
        ${disc.amount ? `<div class="lv-sum-row"><span>Subtotal</span><span>${money(sub)}</span></div>
        <button type="button" class="lv-sum-row is-disc" data-pos-disc-open><span>Diskaun (${esc(disc.label)})</span><span>−${money(disc.amount)}</span></button>` : ''}
        <div class="lv-sum-row is-grand"><span>Jumlah</span><strong>${money(net)}</strong></div>
      </div>`
    : `<div class="lv-empty"><p>Tiada item</p><small>Tekan item menu di sebelah kiri untuk mula pesanan.</small></div>`}

    <div class="lv-actions">
      <button type="button" class="lv-btn lv-btn-held" data-pos-held ${!count && !heldCount ? '' : ''}>${count ? 'SIMPAN TIKET' : heldCount ? `TIKET (${heldCount})` : 'TIKET'}</button>
      <button type="button" class="lv-btn lv-btn-charge" data-pos-checkout ${count ? '' : 'disabled'}>${count ? `BAYAR ${money(net)}` : 'BAYAR'}</button>
    </div>
  `;
}

function posBarHTML() {
  const count = ticketCount();
  const net = payable();
  return `<div class="lv-mobile-bar ${count ? 'has' : ''}" data-pos-bar>
    <button type="button" class="lv-mb-ticket" data-t-toggle aria-expanded="${pos.ticketOpen}">
      <span>${pos.ticketOpen ? 'Tutup Tiket' : 'Lihat Tiket'}</span>
      <b>${count} item · ${money(net)}</b>
    </button>
    <button type="button" class="lv-btn lv-btn-charge" data-pos-checkout ${count ? '' : 'disabled'}>BAYAR</button>
  </div>`;
}

export function posHTML({ todoCount = 0, drawerOpen = false } = {}) {
  pos.todoCount = todoCount;
  pos.drawerOpen = drawerOpen;
  const list = filteredMenu();
  const count = ticketCount();
  const ps = printerState();
  return `<div class="lv-pos ${count ? 'has-items' : ''} ${pos.ticketOpen ? 'ticket-open' : ''}" data-pos-layout>
    <section class="lv-left" aria-label="Senarai menu POS">
      <header class="lv-topbar ${pos.searchOpen ? 'is-searching' : ''}">
        <button type="button" class="lv-bar-btn lv-menu-btn" data-drawer-toggle aria-controls="admin-drawer" aria-expanded="${drawerOpen}" aria-label="Buka menu navigasi">
          ${icon.menu}
          ${todoCount ? `<i class="lv-dot-badge" aria-label="${todoCount} pesanan baru">${todoCount > 9 ? '9+' : todoCount}</i>` : ''}
        </button>

        <div class="lv-catdrop-wrap" data-lv-catdrop>
          <button type="button" class="lv-catdrop-btn" data-pos-catdrop aria-expanded="${pos.catMenuOpen}">
            <span data-pos-catlabel>${esc(activeCatLabel())}</span>
            ${icon.chevronDown}
          </button>
          <div class="lv-popover lv-cat-pop ${pos.catMenuOpen ? '' : 'hidden'}" data-pos-catpop role="menu">${catMenuInnerHTML()}</div>
        </div>

        <div class="lv-searchbar" data-pos-searchbar>
          <input type="search" data-pos-q value="${esc(pos.q)}" placeholder="Cari menu…" autocomplete="off" enterkeyhint="search">
          <button type="button" class="lv-bar-btn" data-pos-q-clear aria-label="Tutup carian">${icon.x}</button>
        </div>

        <div class="lv-topbar-right">
          ${ps.connected ? `<span class="lv-bt-dot" title="Printer bersambung: ${esc(ps.name)}"></span>` : ''}
          <button type="button" class="lv-bar-btn" data-pos-search-open aria-label="Cari menu" title="Cari menu (/)">${icon.search}</button>
        </div>
      </header>

      <div class="lv-grid-wrap" data-pos-grid>${menuGridInnerHTML(list)}</div>

      <nav class="lv-catbar" role="tablist" aria-label="Kategori pantas" data-pos-catbar>
        ${catBarInnerHTML()}
      </nav>
    </section>

    <div class="lv-sheet-scrim" data-t-toggle aria-hidden="true"></div>
    <aside class="lv-ticket ${count ? '' : 'is-empty'} ${pos.ticketOpen ? 'open' : ''}" aria-label="Tiket pesanan" data-pos-ticket>${ticketInnerHTML()}</aside>
  </div>
  ${posBarHTML()}`;
}

// ---------------------------------------------------------------------------
function discountHTML(subtotal) {
  const d = discountInfo(subtotal);
  const t = pos.discType;
  return `<div class="pos-disc">
    <div class="pos-disc-head"><span>Diskaun</span>
      <div class="seg sm">${[['none', 'Tiada'], ['percent', '%'], ['fixed', 'RM'], ['code', 'Kod']].map(([k, l]) => `<button type="button" class="${t === k ? 'on' : ''}" data-disc-type="${k}">${l}</button>`).join('')}</div>
    </div>
    ${t === 'percent' ? `<div class="pos-disc-row">
        <input class="input sm" data-disc="discValue" value="${esc(pos.discValue)}" inputmode="decimal" placeholder="cth: 10" aria-label="Peratus diskaun"><span class="pos-disc-unit">%</span>
        <div class="pos-quick">${[5, 10, 15, 20].map((v) => `<button type="button" class="fchip ${Number(pos.discValue) === v ? 'on' : ''}" data-disc-quick="${v}">${v}%</button>`).join('')}</div>
      </div>` : ''}
    ${t === 'fixed' ? `<div class="pos-disc-row"><span class="pos-disc-unit">RM</span><input class="input sm" data-disc="discValue" value="${esc(pos.discValue)}" inputmode="decimal" placeholder="cth: 5.00" aria-label="Jumlah diskaun"></div>` : ''}
    ${t === 'code' ? `<div class="pos-disc-row">
        <input class="input sm" data-disc="discCode" value="${esc(pos.discCode)}" placeholder="Kod promo, cth: PNG10" autocapitalize="characters" aria-label="Kod promo">
        <button type="button" class="btn btn-dark btn-sm" data-disc-apply>Guna</button>
      </div>` : ''}
    <small class="pos-disc-msg ${d.error ? 'danger' : 'ok'}" data-disc-msg>${d.error ? esc(d.error) : d.amount ? `✓ Diskaun ${esc(d.label)} = −${money(d.amount)}` : ''}</small>
  </div>`;
}

function sumHTML(subtotal) {
  const d = discountInfo(subtotal);
  return `<div class="pos-sum">
    ${d.amount ? `<div><span>Subtotal</span><span>${money(subtotal)}</span></div><div class="discount"><span>Diskaun (${esc(d.label)})</span><span>−${money(d.amount)}</span></div>` : ''}
    <div class="pos-total"><span>Jumlah</span><strong>${money(+(subtotal - d.amount).toFixed(2))}</strong></div>
  </div>`;
}

/** Selagi Rewards phone on the payment screen: empty (no points), valid, or not a Malaysian mobile. */
function loyaltyState() {
  const raw = pos.phone.trim();
  if (!raw) return { cls: '', phone: '', hint: 'Masukkan nombor telefon pelanggan untuk kumpul point dalam app Selagi. Biar kosong jika tidak mahu.' };
  const phone = normalizeLoyaltyPhone(raw);
  if (!phone) return { cls: 'bad', phone: '', hint: 'Nombor tidak sah — guna nombor mobile Malaysia (cth: 0123456789).' };
  return { cls: 'ok', phone, hint: `✓ 1 cap + 10 point akan dimasukkan ke <b>${esc(phone)}</b> bila jualan selesai. Belum ahli? Akaun dibuka automatik.` };
}

function checkoutHTML() {
  const lines = ticketLines();
  const subtotal = ticketTotal();
  const total = payable();
  const cashNum = Number(pos.cash) || 0;
  const change = +(cashNum - total).toFixed(2);
  const quick = [...new Set([Math.ceil(total), Math.ceil(total / 5) * 5, Math.ceil(total / 10) * 10, 50, 100].filter((v) => v >= total))].slice(0, 4);
  const s = Store.settings;
  return `<div class="pos-checkout">
    <ul class="pos-lines">${lines.map((l) => `<li data-key="${esc(l.key)}">
      <div class="pl-main">
        <strong>${esc(l.item.name)}</strong>
        ${variantText(l.variant) ? `<small>${esc(variantText(l.variant))}</small>` : ''}
        ${l.note ? `<small class="note">📝 ${esc(l.note)}</small>` : ''}
        <small class="muted">${money(l.unitPrice)}${hasChoices(l.item) ? ` • <button type="button" class="link-btn pl-edit" data-edit-line>Ubah</button>` : ''}</small>
      </div>
      <div class="stepper"><button data-dec aria-label="Kurang">${icon.minus}</button><output>${l.qty}</output><button data-inc aria-label="Tambah">${icon.plus}</button></div>
      <strong class="pl-total">${money(l.lineTotal)}</strong>
    </li>`).join('')}</ul>
    ${discountHTML(subtotal)}
    ${sumHTML(subtotal)}

    <div class="pos-loyalty ${loyaltyState().cls}">
      <div class="plo-head"><span class="plo-chip">⭐ WhatsApp &amp; Selagi Rewards</span><small>Hantar resit + kumpul point</small></div>
      <input class="input" data-pf="phone" value="${esc(pos.phone)}" placeholder="No. WhatsApp pelanggan (cth: 012-345 6789)" inputmode="tel" autocomplete="off" maxlength="15" aria-describedby="pos-loyalty-hint">
      <small id="pos-loyalty-hint" class="plo-hint" data-loyalty-hint>${loyaltyState().hint}</small>
    </div>

    <details class="pos-cust" ${pos.name || pos.note ? 'open' : ''}>
      <summary>Nama & nota <small>(pilihan)</small></summary>
      <input class="input sm" data-pf="name" value="${esc(pos.name)}" placeholder="Nama (Walk-in)" maxlength="40">
      <input class="input sm" data-pf="note" value="${esc(pos.note)}" placeholder="Nota (cth: kurang manis, bungkus)" maxlength="120">
    </details>

    <div class="seg">
      <button class="${pos.method === 'cash' ? 'on' : ''}" data-method="cash">💵 Tunai</button>
      ${s.payments?.duitnow !== false ? `<button class="${pos.method === 'duitnow' ? 'on' : ''}" data-method="duitnow">📱 DuitNow QR</button>` : ''}
    </div>
    ${pos.method === 'cash' ? `<div class="pos-cash">
        <label class="label" for="pos-cash">Tunai diterima (RM)</label>
        <input id="pos-cash" class="input pos-cash-in" data-pf="cash" value="${esc(pos.cash)}" inputmode="decimal" placeholder="${total.toFixed(2)}">
        <div class="pos-quick">${quick.map((v) => `<button class="fchip" data-cash="${v}">RM${v}</button>`).join('')}<button class="fchip" data-cash="${total.toFixed(2)}">Tepat</button></div>
        <div class="pos-change ${pos.cash && change < 0 ? 'short' : ''}">
          <span>${pos.cash && change < 0 ? 'Tidak cukup' : 'Baki'}</span><strong>${pos.cash ? money(Math.abs(change)) : '—'}</strong>
        </div>
      </div>` : `<div class="pos-qr">
        <div class="pos-qr-box">${s.duitnowQR ? `<img src="${esc(s.duitnowQR)}" alt="DuitNow QR">` : '<div data-pos-demo-qr></div>'}</div>
        <p class="muted small center">Minta pelanggan scan &amp; bayar <b class="pos-qr-amt">${money(total)}</b>${s.duitnowQR ? '' : ' (QR demo — muat naik QR sebenar di Shop &amp; Payment)'}. Sahkan bayaran diterima sebelum tekan.</p>
      </div>`}

    <div class="pos-actions">
      <button class="btn btn-ghost" data-pos-pay="prepare">👨‍🍳 Bayar &amp; Sediakan</button>
      <button class="btn btn-primary btn-lg" data-pos-pay="done">${icon.check} Bayar &amp; Selesai</button>
    </div>
  </div>`;
}

async function charge(mode) {
  const lines = ticketLines();
  if (!lines.length) throw new Error('Tiket kosong.');
  const unavailable = lines.find((l) => !l.item.available);
  if (unavailable) throw new Error(`${unavailable.item.name} sudah sold out.`);
  const subtotal = ticketTotal();
  const disc = discountInfo(subtotal);
  if (disc.error) throw new Error(disc.error);
  const total = +(subtotal - disc.amount).toFixed(2);
  const cashNum = Number(pos.cash) || 0;
  if (pos.method === 'cash' && pos.cash && cashNum < total) throw new Error('Tunai diterima kurang daripada jumlah.');
  const loyalty = loyaltyState();
  if (loyalty.cls === 'bad') throw new Error('No. telefon Selagi Rewards tidak sah. Betulkan atau kosongkan.');
  const u = Store.user;
  const now = new Date();
  const id = orderId(now);
  const order = {
    id,
    source: 'pos',
    createdAt: now.getTime(),
    updatedAt: now.getTime(),
    customer: { uid: u.id, name: pos.name.trim() || 'Walk-in', phone: loyalty.phone, email: '' },
    loyaltyOptIn: !!loyalty.phone, // Selagi Rewards: server adds 1 stamp + 10 pts when the sale is Completed
    items: lines.map((l) => ({ menuId: l.menuId, name: l.item.name, art: l.item.art || '', unitPrice: l.unitPrice, qty: l.qty, variant: l.variant, note: l.note || '' })),
    specialRequest: [pos.serviceType === 'dine-in' ? '[Dine in]' : pos.serviceType === 'takeaway' ? '[Bungkus]' : '', pos.note.trim()].filter(Boolean).join(' '),
    subtotal,
    discount: disc.amount,
    promoCode: disc.amount ? disc.label : '',
    discountType: disc.amount ? pos.discType : '',
    total,
    pickupDate: todayStr(),
    pickupTime: now.toTimeString().slice(0, 5),
    location: Store.settings.locations?.[0]?.id || '',
    orderType: 'walk-in',
    payment: { method: pos.method, status: 'Pending', receipt: '' },
    status: 'Pending Confirmation',
    history: [{ status: 'Pending Confirmation', at: now.getTime() }],
    pushSub: null,
    staff: { uid: u.id, name: u.name || u.email || '' },
  };
  await Store.createOrder(order, () => {});
  const paid = {
    ...order.payment,
    status: 'Verified',
    ...(pos.method === 'cash' ? { cashReceived: pos.cash ? cashNum : total, change: pos.cash ? +(cashNum - total).toFixed(2) : 0 } : {}),
  };
  await Store.updateOrder(id, { status: mode === 'done' ? 'Completed' : 'Preparing', payment: paid });
  return { id, total, subtotal, discount: disc.amount, discountLabel: disc.label, change: paid.change || 0, method: pos.method, mode, loyaltyPhone: loyalty.phone };
}

function openCheckout(refresh) {
  const md = modal('', { title: 'Bayaran', wide: false });
  const draw = () => {
    if (!pos.lines.length) { md.close(); refresh(); return; }
    md.el.innerHTML = checkoutHTML();
    const demo = md.el.querySelector('[data-pos-demo-qr]');
    if (demo) renderQR(demo, `DUITNOW-DEMO|PICK UP N GO|${payable().toFixed(2)}`, 180);
  };
  draw();
  const updateSums = () => {
    const sub = ticketTotal();
    const d = discountInfo(sub);
    const sum = md.el.querySelector('.pos-sum');
    if (sum) sum.outerHTML = sumHTML(sub);
    const msg = md.el.querySelector('[data-disc-msg]');
    if (msg) {
      msg.className = `pos-disc-msg ${d.error ? 'danger' : 'ok'}`;
      msg.textContent = d.error || (d.amount ? `✓ Diskaun ${d.label} = −${money(d.amount)}` : '');
    }
    const total = payable();
    const box = md.el.querySelector('.pos-change');
    if (box) {
      const change = +((Number(pos.cash) || 0) - total).toFixed(2);
      box.classList.toggle('short', !!pos.cash && change < 0);
      box.innerHTML = `<span>${pos.cash && change < 0 ? 'Tidak cukup' : 'Baki'}</span><strong>${pos.cash ? money(Math.abs(change)) : '—'}</strong>`;
    }
    const cashIn = md.el.querySelector('.pos-cash-in');
    if (cashIn) cashIn.placeholder = total.toFixed(2);
    const amt = md.el.querySelector('.pos-qr-amt');
    if (amt) amt.textContent = money(total);
  };
  md.el.addEventListener('input', (e) => {
    const df = e.target.dataset.disc;
    if (df) {
      pos[df] = df === 'discValue' ? e.target.value.replace(/[^0-9.]/g, '') : e.target.value;
      if (df === 'discValue') updateSums(); // promo code applies on "Guna"
      return;
    }
    const f = e.target.dataset.pf;
    if (!f) return;
    pos[f] = f === 'cash' ? e.target.value.replace(/[^0-9.]/g, '') : e.target.value;
    if (f === 'phone') {
      const st = loyaltyState();
      const box = md.el.querySelector('.pos-loyalty');
      if (box) box.className = `pos-loyalty ${st.cls}`;
      const hint = md.el.querySelector('[data-loyalty-hint]');
      if (hint) hint.innerHTML = st.hint;
      return;
    }
    if (f === 'cash') {
      // update only the change line to keep the keyboard open
      const total = payable();
      const change = +((Number(pos.cash) || 0) - total).toFixed(2);
      const box = md.el.querySelector('.pos-change');
      if (box) {
        box.classList.toggle('short', !!pos.cash && change < 0);
        box.innerHTML = `<span>${pos.cash && change < 0 ? 'Tidak cukup' : 'Baki'}</span><strong>${pos.cash ? money(Math.abs(change)) : '—'}</strong>`;
      }
    }
  });
  md.el.addEventListener('click', (e) => {
    const li = e.target.closest('[data-key]');
    if (li && e.target.closest('[data-edit-line]')) {
      const l = pos.lines.find((x) => x.key === li.dataset.key);
      if (l) openVariantPicker(l.menuId, () => { draw(); refresh(); }, l.key);
      return;
    }
    if (li && e.target.closest('[data-inc]')) { const l = pos.lines.find((x) => x.key === li.dataset.key); setQty(li.dataset.key, l.qty + 1); draw(); refresh(); return; }
    if (li && e.target.closest('[data-dec]')) { const l = pos.lines.find((x) => x.key === li.dataset.key); setQty(li.dataset.key, l.qty - 1); draw(); refresh(); return; }
    const m = e.target.closest('[data-method]');
    if (m) { pos.method = m.dataset.method; draw(); return; }
    const dt = e.target.closest('[data-disc-type]');
    if (dt) { pos.discType = dt.dataset.discType; pos.discValue = ''; pos.discCode = ''; draw(); return; }
    const dq = e.target.closest('[data-disc-quick]');
    if (dq) { pos.discValue = dq.dataset.discQuick; draw(); return; }
    if (e.target.closest('[data-disc-apply]')) {
      const d = discountInfo(ticketTotal());
      if (d.error) toast(d.error, 'error');
      else if (d.amount) toast(`Kod ${d.label} digunakan`, 'success');
      draw();
      return;
    }
    const c = e.target.closest('[data-cash]');
    if (c) { pos.cash = String(c.dataset.cash); draw(); return; }
    const pay = e.target.closest('[data-pos-pay]');
    if (pay) {
      busy(pay, async () => {
        const r = await charge(pay.dataset.posPay);
        const savedOrder = Store.order(r.id);
        let printResult = { status: 'skipped' };
        if (savedOrder) {
          printResult = await autoPrintPOSOrder(savedOrder);
          if (printResult.status === 'browser') {
            printReceipt(savedOrder);
          } else if (printResult.status === 'bluetooth') {
            toast(`🖨️ Resit ${r.id} dicetak`, 'success', 2800);
          } else if (printResult.status === 'bridge') {
            toast(`🖨️ Resit ${r.id} dihantar ke Print Bridge`, 'success', 2800);
          } else if (printResult.status === 'queued') {
            toast(`Printer offline — resit ${r.id} menunggu sambungan`, 'error', 4500);
          } else if (printResult.status === 'error') {
            toast(`Auto-cetak gagal: ${printResult.error}`, 'error', 4500);
          }
        }
        r.printResult = printResult;
        md.close();
        resetTicket();
        refresh();
        showDone(r);
      });
    }
  });
}

function showDone(r) {
  const ps = printerState();
  const pr = r.printResult || { status: 'skipped' };
  const prNote = {
    bluetooth: `<div class="pos-print-status is-ok">🖨️ Resit dihantar ke printer resit Bluetooth (${esc(ps.name)})</div>`,
    bridge: `<div class="pos-print-status is-ok">🖨️ Resit dihantar ke HTTP Print Bridge</div>`,
    queued: `<div class="pos-print-status is-warn">⏳ Printer offline — resit dalam giliran &amp; akan dicetak bila bersambung</div>`,
    browser: `<div class="pos-print-status is-info">🖨️ Dialog cetak resit (${ps.paperWidth}mm) dibuka</div>`,
    error: `<div class="pos-print-status is-warn">⚠️ Auto-cetak gagal: ${esc(pr.error || 'Sila cetak semula')}</div>`,
  }[pr.status] || '';
  const showBtBtn = (ps.supported && ps.iosMethod !== 'browser') || (ps.iosMethod === 'bridge' && !!ps.bridgeUrl);
  const initPhone = r.loyaltyPhone || '';
  const initOrder = Store.order(r.id);
  const initWaValid = !!initOrder && isValidPhone(initPhone);
  const md = modal(`<div class="pos-done">
      <div class="success-check">${icon.check}</div>
      <h2>Jualan berjaya</h2>
      <p class="oid">${esc(r.id)}</p>
      <div class="kv">
        ${r.discount ? `<div><span>Subtotal</span><strong>${money(r.subtotal)}</strong></div><div class="ok"><span>Diskaun (${esc(r.discountLabel)})</span><strong>−${money(r.discount)}</strong></div>` : ''}
        <div><span>Jumlah</span><strong>${money(r.total)}</strong></div>
        <div><span>Bayaran</span><strong>${r.method === 'cash' ? 'Tunai' : 'DuitNow QR'}</strong></div>
        ${r.method === 'cash' ? `<div class="pos-change-row"><span>Baki kepada pelanggan</span><strong>${money(r.change)}</strong></div>` : ''}
        <div><span>Status</span><strong>${r.mode === 'done' ? 'Selesai' : 'Sedang disediakan (dalam senarai To Do)'}</strong></div>
      </div>
      ${prNote}
      <div class="pos-wa-box">
        <label class="label" for="pos-wa-phone">Hantar Resit WhatsApp <small>(pilihan)</small></label>
        <div class="pos-wa-row">
          <input id="pos-wa-phone" class="input sm" data-wa-phone value="${esc(initPhone)}" placeholder="cth: 012-345 6789" inputmode="tel" autocomplete="off" maxlength="16">
          <a class="btn btn-wa btn-sm ${initWaValid ? '' : 'is-disabled'}" data-wa-send href="${initWaValid ? esc(receiptWaLink(initOrder, initPhone)) : '#'}" target="_blank" rel="noopener" aria-disabled="${initWaValid ? 'false' : 'true'}">${icon.whatsapp} Hantar</a>
        </div>
        <small class="muted" data-wa-hint>${initWaValid ? 'Tekan Hantar untuk buka WhatsApp dengan resit lengkap.' : 'Masukkan no. WhatsApp pelanggan untuk hantar resit terus.'}</small>
      </div>
      ${r.loyaltyPhone ? `<div class="pos-loyalty-done" data-loyalty-done>⭐ <span>${r.mode === 'done'
        ? `Menambah point Selagi Rewards ke <b>${esc(r.loyaltyPhone)}</b>…`
        : `1 cap + 10 point akan dimasukkan ke <b>${esc(r.loyaltyPhone)}</b> bila pesanan ditanda Selesai.`}</span></div>` : ''}
      <div class="btn-row wrap">
        ${showBtBtn ? `<button class="btn btn-dark" data-print-bt>${icon.print} Printer Resit</button>` : ''}
        <button class="btn btn-ghost" data-print>${icon.print} ${showBtBtn ? 'Cetak Pelayar' : 'Cetak Resit'}</button>
        <button class="btn btn-primary" data-close>Jualan Baru</button>
      </div>
    </div>`, { title: 'Selesai' });
  const waInput = $('[data-wa-phone]', md.el);
  const waSend = $('[data-wa-send]', md.el);
  const waHint = $('[data-wa-hint]', md.el);
  const syncWa = () => {
    const o = Store.order(r.id);
    const val = waInput?.value.trim() || '';
    const ok = !!o && isValidPhone(val);
    if (waSend) {
      waSend.href = ok ? receiptWaLink(o, val) : '#';
      waSend.classList.toggle('is-disabled', !ok);
      waSend.setAttribute('aria-disabled', ok ? 'false' : 'true');
    }
    if (waHint) {
      waHint.textContent = !val
        ? 'Masukkan no. WhatsApp pelanggan untuk hantar resit terus.'
        : ok
          ? 'Tekan Hantar untuk buka WhatsApp dengan resit lengkap.'
          : 'Nombor tidak sah — guna format Malaysia (cth: 0123456789).';
      waHint.classList.toggle('danger', !!val && !ok);
    }
  };
  waInput?.addEventListener('input', syncWa);
  waSend?.addEventListener('click', (e) => {
    const val = waInput?.value.trim() || '';
    if (!isValidPhone(val)) {
      e.preventDefault();
      toast('Masukkan no. WhatsApp pelanggan yang sah dulu.', 'error');
      waInput?.focus();
    }
  });
  const btBtn = $('[data-print-bt]', md.el);
  if (btBtn) {
    btBtn.addEventListener('click', () => busy(btBtn, async () => {
      const o = Store.order(r.id);
      if (!o) return;
      const cur = printerState();
      if (cur.iosMethod === 'bridge' && cur.bridgeUrl) {
        await printOrder(o, { reprint: pr.status === 'bridge' });
        return toast(`🖨️ Resit ${r.id} dihantar ke Bridge`, 'success');
      }
      if (!cur.connected) await connectPrinter();
      await printOrder(o, { reprint: pr.status === 'bluetooth' });
      toast(`🖨️ Resit ${r.id} dicetak`, 'success');
    }));
  }
  $('[data-print]', md.el).addEventListener('click', () => {
    const o = Store.order(r.id);
    if (o) printReceipt(o);
  });
  if (r.loyaltyPhone && r.mode === 'done') {
    const show = (d) => {
      const box = md.el.querySelector('[data-loyalty-done]');
      if (!box) return;
      box.classList.add(d.ok ? 'ok' : 'bad');
      box.innerHTML = !d.ok
        ? `⚠️ <span>Point belum dimasukkan: ${esc(d.error || 'cuba lagi dari senarai pesanan')}</span>`
        : d.already
          ? `⭐ <span>Point untuk jualan ini sudah dimasukkan ke <b>${esc(d.phone || r.loyaltyPhone)}</b>.</span>`
          : `⭐ <span><b>+${d.points || 10} point</b> · Cap ${d.stamp || '?'}/10 → <b>${esc(d.phone || r.loyaltyPhone)}</b>${d.newMember ? ' (ahli baru)' : ''}${d.rewards?.length ? ` · 🎁 ${esc(d.rewards.join(', '))}` : ''}</span>`;
    };
    const ready = loyaltyResult(r.id); // the award may already have finished
    if (ready) show(ready);
    else {
      const onAward = (e) => {
        if (e.detail?.orderId !== r.id) return;
        window.removeEventListener('loyalty:result', onAward);
        show(e.detail);
      };
      window.addEventListener('loyalty:result', onAward);
    }
  }
}

// ---------------------------------------------------------------------------
function scrollLastLine(root) {
  const just = $('.lv-line.just', root);
  if (!just) return;
  const list = just.parentElement;
  if (list) list.scrollTop = Math.max(0, just.offsetTop - list.offsetTop - list.clientHeight + just.offsetHeight + 10);
}

function patchGrid(root) {
  const list = filteredMenu();
  const grid = $('[data-pos-grid]', root);
  if (grid) grid.innerHTML = menuGridInnerHTML(list);
  const label = $('[data-pos-catlabel]', root);
  if (label) label.textContent = activeCatLabel();
  const catpop = $('[data-pos-catpop]', root);
  if (catpop) {
    catpop.innerHTML = catMenuInnerHTML();
    catpop.classList.toggle('hidden', !pos.catMenuOpen);
  }
  const catbtn = $('[data-pos-catdrop]', root);
  if (catbtn) catbtn.setAttribute('aria-expanded', pos.catMenuOpen ? 'true' : 'false');
  const catbar = $('[data-pos-catbar]', root);
  if (catbar) catbar.innerHTML = catBarInnerHTML();
  const topbar = $('.lv-topbar', root);
  if (topbar) topbar.classList.toggle('is-searching', !!pos.searchOpen);
}

function patchItemBadges(root) {
  const counts = {};
  pos.lines.forEach((l) => { counts[l.menuId] = (counts[l.menuId] || 0) + l.qty; });
  root.querySelectorAll('[data-pos-add]').forEach((btn) => {
    const n = counts[btn.dataset.posAdd] || 0;
    btn.classList.toggle('in', n > 0);
    let badge = btn.querySelector('.lv-qty');
    if (n > 0) {
      if (!badge) {
        badge = document.createElement('i');
        badge.className = 'lv-qty';
        btn.prepend(badge);
      }
      badge.textContent = String(n);
      badge.setAttribute('aria-label', `${n} dalam tiket`);
    } else if (badge) {
      badge.remove();
    }
  });
}

function patchTicketAndChrome(root) {
  const count = ticketCount();
  const layout = $('[data-pos-layout]', root);
  if (layout) {
    layout.classList.toggle('has-items', count > 0);
    layout.classList.toggle('ticket-open', !!pos.ticketOpen);
  }
  const ticket = $('[data-pos-ticket]', root);
  if (ticket) {
    ticket.classList.toggle('is-empty', !count);
    ticket.classList.toggle('open', !!pos.ticketOpen);
    ticket.innerHTML = ticketInnerHTML();
    scrollLastLine(root);
  }
  const bar = $('[data-pos-bar]', root);
  if (bar) bar.outerHTML = posBarHTML();
  const navBtn = root.querySelector('.admin-nav [data-mode="pos"]');
  if (navBtn) {
    let nc = navBtn.querySelector('.nav-count');
    if (count > 0) {
      if (!nc) { nc = document.createElement('i'); nc.className = 'nav-count'; navBtn.append(nc); }
      nc.textContent = String(count);
    } else if (nc) {
      nc.remove();
    }
  }
  patchItemBadges(root);
}

export function bindPOS(root, ctx) {
  void ctx;
  scrollLastLine(root);
  const input = $('[data-pos-q]', root);
  const syncAll = () => { patchGrid(root); patchTicketAndChrome(root); };
  const closePopovers = () => {
    let changed = false;
    if (pos.catMenuOpen) { pos.catMenuOpen = false; changed = true; const p = $('[data-pos-catpop]', root); p?.classList.add('hidden'); $('[data-pos-catdrop]', root)?.setAttribute('aria-expanded', 'false'); }
    if (pos.moreOpen) { pos.moreOpen = false; changed = true; patchTicketAndChrome(root); }
    return changed;
  };

  input?.addEventListener('input', () => {
    pos.q = input.value;
    const grid = $('[data-pos-grid]', root);
    if (grid) grid.innerHTML = menuGridInnerHTML(filteredMenu());
  });
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (pos.q) {
        pos.q = ''; input.value = '';
        patchGrid(root);
      } else {
        pos.searchOpen = false;
        patchGrid(root);
      }
    }
  });

  // Keyboard shortcuts: "/" opens search, Escape closes open popovers/search
  const onKey = (e) => {
    if (!root.isConnected || !$('[data-pos-layout]', root)) return;
    if (e.key === 'Escape' && !document.querySelector('.modal-backdrop')) {
      if (closePopovers()) return;
      if (pos.searchOpen) { pos.searchOpen = false; pos.q = ''; if (input) input.value = ''; patchGrid(root); }
      return;
    }
    if (e.key !== '/') return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.querySelector('.modal-backdrop')) return;
    e.preventDefault();
    pos.searchOpen = true;
    patchGrid(root);
    requestAnimationFrame(() => { input?.focus(); input?.select?.(); });
  };
  if (window.__pngPosKeyHandler) window.removeEventListener('keydown', window.__pngPosKeyHandler);
  window.__pngPosKeyHandler = onKey;
  window.addEventListener('keydown', onKey);

  // Close popovers on outside click
  const onDocClick = (e) => {
    if (!root.isConnected || !$('[data-pos-layout]', root)) return;
    if (pos.catMenuOpen && !e.target.closest('[data-lv-catdrop]')) {
      pos.catMenuOpen = false;
      $('[data-pos-catpop]', root)?.classList.add('hidden');
      $('[data-pos-catdrop]', root)?.setAttribute('aria-expanded', 'false');
    }
    if (pos.moreOpen && !e.target.closest('.lv-more-wrap')) {
      pos.moreOpen = false;
      patchTicketAndChrome(root);
    }
  };
  if (window.__pngPosDocClick) document.removeEventListener('click', window.__pngPosDocClick);
  window.__pngPosDocClick = onDocClick;
  document.addEventListener('click', onDocClick);

  root.addEventListener('change', (e) => {
    if (e.target.matches('[data-pos-stype]')) {
      pos.serviceType = e.target.value;
    }
  });

  root.addEventListener('click', async (e) => {
    const t = e.target;
    if (t.closest('[data-pos-search-open]')) {
      pos.catMenuOpen = false;
      pos.searchOpen = true;
      patchGrid(root);
      requestAnimationFrame(() => { input?.focus(); });
      return;
    }
    if (t.closest('[data-pos-q-clear]')) {
      if (pos.q) {
        pos.q = '';
        if (input) { input.value = ''; input.focus(); }
      } else {
        pos.searchOpen = false;
      }
      return patchGrid(root);
    }
    if (t.closest('[data-pos-catdrop]')) {
      pos.catMenuOpen = !pos.catMenuOpen;
      if (pos.moreOpen) { pos.moreOpen = false; patchTicketAndChrome(root); }
      const p = $('[data-pos-catpop]', root);
      if (p) p.classList.toggle('hidden', !pos.catMenuOpen);
      $('[data-pos-catdrop]', root)?.setAttribute('aria-expanded', pos.catMenuOpen ? 'true' : 'false');
      return;
    }
    if (t.closest('[data-pos-more]')) {
      pos.moreOpen = !pos.moreOpen;
      return patchTicketAndChrome(root);
    }
    if (t.closest('[data-pos-tile-mode]')) {
      pos.tileMode = pos.tileMode === 'photo' ? 'color' : 'photo';
      try { localStorage.setItem(TILE_MODE_KEY, pos.tileMode); } catch { /* ignore */ }
      pos.moreOpen = false;
      return syncAll();
    }
    if (t.closest('[data-pos-disc-open]')) {
      pos.moreOpen = false;
      patchTicketAndChrome(root);
      return openDiscountModal(syncAll);
    }
    if (t.closest('[data-pos-cust]')) {
      pos.moreOpen = false;
      return openCustomerModal(syncAll);
    }
    if (t.closest('[data-pos-reset-filter]')) {
      pos.q = ''; pos.cat = ''; pos.searchOpen = false;
      if (input) input.value = '';
      return patchGrid(root);
    }
    const add = t.closest('[data-pos-add]');
    if (add) {
      const m = Store.menuItem(add.dataset.posAdd);
      if (m && m.available && hasChoices(m)) return openVariantPicker(m.id, () => patchTicketAndChrome(root));
      addItem(add.dataset.posAdd);
      add.classList.remove('pop');
      void add.offsetWidth;
      add.classList.add('pop');
      return patchTicketAndChrome(root);
    }
    const cat = t.closest('[data-pos-cat]');
    if (cat) {
      pos.cat = cat.dataset.posCat;
      pos.catMenuOpen = false;
      patchGrid(root);
      const wrap = $('[data-pos-grid]', root);
      if (wrap) wrap.scrollTop = 0;
      return;
    }
    if (t.closest('[data-t-toggle]')) {
      if (window.matchMedia('(max-width: 767px)').matches) {
        pos.ticketOpen = !pos.ticketOpen;
        return patchTicketAndChrome(root);
      }
      return;
    }
    const tl = t.closest('.lv-line');
    if (tl) {
      const line = pos.lines.find((x) => x.key === tl.dataset.key);
      if (!line) return;
      if (t.closest('[data-t-inc]')) { setQty(line.key, line.qty + 1); pos.lastKey = line.key; return patchTicketAndChrome(root); }
      if (t.closest('[data-t-dec]')) { setQty(line.key, line.qty - 1); pos.lastKey = ''; return patchTicketAndChrome(root); }
      if (t.closest('[data-t-edit]')) return openVariantPicker(line.menuId, () => patchTicketAndChrome(root), line.key);
      return;
    }
    if (t.closest('[data-pos-held]')) {
      if (pos.lines.length) {
        if (parkCurrentTicket()) {
          toast('Tiket disimpan. Boleh layan pelanggan seterusnya.', 'success');
          syncAll();
        }
        return;
      }
      return openHeldTicketsModal(syncAll);
    }
    if (t.closest('[data-pos-clear]')) {
      pos.moreOpen = false;
      if (await confirmDialog('Kosongkan semua item dalam tiket?', { ok: 'Kosongkan', danger: true })) {
        resetTicket();
        syncAll();
      } else {
        patchTicketAndChrome(root);
      }
      return;
    }
    if (t.closest('[data-pos-checkout]')) return openCheckout(syncAll);
  });
}

export const posTicketCount = ticketCount;
