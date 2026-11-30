// Admin secondary views (SPEC §3.7): #/live, #/drivers, #/customers, #/business (+ #/business/:accountId), #/rates and #/settings.
// Each view registers on MDM.admin.views as { title, mount(el, params), unmount() }; the router in admin.js awaits unmount()
// (which unsubscribes, clears timers and destroys the map) before the next mount(). Every view reads and writes through MDM.store
// only and re-renders from one render() on store changes; nothing here patches the DOM from a change payload.
(function (MDM) { 'use strict';
  const { el, html } = MDM.ui;
  if (!MDM.admin) MDM.admin = { views: {} };
  if (!MDM.admin.views) MDM.admin.views = {};

  // views.css sits next to this file; admin/index.html links admin.css only, so the stylesheet is attached here once.
  (function attachCss() {
    if (!document.currentScript) return;
    const href = new URL('./views.css', document.currentScript.src).href;
    const linked = Array.prototype.some.call(document.querySelectorAll('link[rel="stylesheet"]'), l => l.href === href);
    if (!linked) document.head.appendChild(el('link', { rel: 'stylesheet', href }));
  })();

  // ---- Shared helpers -------------------------------------------------------------------------------------------------------
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const VEHICLES = { bike: 'Bike', car: 'Car', pickup: 'Pickup' };
  const DRIVER_STATUS = { online: { label: 'Online', kind: 'ok' }, on_route: { label: 'On route', kind: 'info' }, offline: { label: 'Offline', kind: 'neutral' } };
  const REQUEST_STATUS = { pending: { label: 'Pending', kind: 'warn' }, approved: { label: 'Approved', kind: 'ok' }, declined: { label: 'Declined', kind: 'danger' } };
  const INVOICE_STATUS = { draft: { label: 'Draft', kind: 'neutral' }, sent: { label: 'Sent', kind: 'info' }, received: { label: 'Slip received', kind: 'warn' }, paid: { label: 'Paid', kind: 'ok' } };
  const VOLUMES = { '1-10': '1 to 10 a week', '11-30': '11 to 30 a week', '31-100': '31 to 100 a week', '100+': 'More than 100 a week' };
  const WINDOWS = {}; (MDM.PICKUP_WINDOWS || []).forEach(w => { WINDOWS[w.value] = w.label; });
  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const money = (n, o) => MDM.pricing.format(n, o);
  const fmtDate = (iso, o) => MDM.ui.fmtDate(iso, o);
  const phone = MDM.ui.phone;
  const toast = (msg, kind) => MDM.ui.toast(msg, kind || 'ok');
  const icon = (name, size) => html(MDM.icon(name, size || 16));
  const nowIso = () => new Date().toISOString();
  const plural = (n, word, many) => n + ' ' + (Number(n) === 1 ? word : many || word + 's');
  const deliveredAt = o => (((o.events || []).filter(e => e.type === 'delivered').pop() || {}).at) || o.updatedAt || o.createdAt;
  // Business billing is weekly, Sunday to Saturday (MDM.billingWeek in store.js).
  const thisWeek = () => MDM.billingWeek(new Date());

  // Router bridge: admin.js provides these; the fallbacks keep the views usable when it has not loaded (test host).
  function navigate(hash) { if (typeof MDM.admin.navigate === 'function') MDM.admin.navigate(hash); else location.hash = hash; }
  function openOrder(orderId) { if (typeof MDM.admin.openOrder === 'function') MDM.admin.openOrder(orderId); else navigate('#/orders/' + orderId); }
  function setQuery(obj) {
    if (typeof MDM.admin.setQuery === 'function') { MDM.admin.setQuery(obj); return; }
    const m = /^#([^?]*)(?:\?(.*))?$/.exec(location.hash || '#/overview');
    const q = new URLSearchParams(m && m[2] ? m[2] : '');
    Object.keys(obj || {}).forEach(k => { if (obj[k] == null || obj[k] === '') q.delete(k); else q.set(k, obj[k]); });
    const s = q.toString();
    history.replaceState(null, '', '#' + (m ? m[1] : '/overview') + (s ? '?' + s : ''));
  }
  function queryOf(params) {
    if (params && params.query instanceof URLSearchParams) return params.query;
    const m = /\?(.*)$/.exec(location.hash || '');
    return new URLSearchParams(m ? m[1] : '');
  }

  // Per-mount bookkeeping: subscriptions and intervals are released together in unmount().
  function context() {
    const c = { alive: true, subs: [], timers: [], pending: null };
    c.sub = (col, fn) => { c.subs.push(MDM.store.subscribe(col, fn)); };
    c.every = (ms, fn) => { c.timers.push(setInterval(fn, ms)); };
    c.listen = (target, type, fn, opts) => { target.addEventListener(type, fn, opts); c.subs.push(() => target.removeEventListener(type, fn, opts)); };
    c.dispose = () => { c.alive = false; c.subs.forEach(u => { try { u(); } catch (e) { /* already released */ } }); c.timers.forEach(clearInterval); c.subs = []; c.timers = []; };
    // Bursts of store notifications collapse into one render on the next tick.
    c.schedule = fn => { if (c.pending) return; c.pending = setTimeout(() => { c.pending = null; if (c.alive) fn().catch(rethrow); }, 0); };
    return c;
  }

  // pageHead(title, desc, actions, back): back = { href, label } puts a "‹ label" link above the title of a detail page.
  function pageHead(title, desc, actions, back) {
    return el('div', { class: 'page-head' },
      back ? el('a', { class: 'back-link', href: back.href, 'data-testid': 'back-link' }, icon('chevron-left', 18), back.label) : null,
      el('h1', { tabindex: '-1' }, title),
      desc ? el('p', { class: 'page-head__desc' }, desc) : null,
      actions && actions.length ? el('div', { class: 'page-head__actions' }, actions) : null);
  }
  function sectionHead(id, title, desc, action) {
    return el('div', { class: 'section-head' }, el('h2', { id }, title), desc ? el('p', { class: 'section-head__desc' }, desc) : null, action ? el('div', { class: 'section-head__action' }, action) : null);
  }
  // A small tag beside a section title for figures still to be confirmed with the client ("To confirm", "Demo defaults").
  function noteTag(text) { return el('span', { class: 'section-tag' }, text); }
  // In-page index of a long settings page: one button per section that scrolls to it, the section in view marked aria-current.
  // Buttons rather than #anchors, because the hash belongs to the router. items: [{ id: heading id, label }].
  function sectionIndex(ctx, items) {
    const buttons = items.map(it => el('button', { type: 'button', class: 'section-index__item', 'data-target': it.id, 'data-testid': 'section-index-' + it.id,
      on: { click: () => { const h = document.getElementById(it.id); if (!h) return; h.scrollIntoView({ behavior: MDM.motion && MDM.motion.reduced ? 'auto' : 'smooth', block: 'start' }); mark(it.id); hold = Date.now() + 900; } } }, it.label));
    const nav = el('nav', { class: 'section-index', 'aria-label': 'Sections' }, buttons);
    let hold = 0, ticking = false;
    function mark(id) { buttons.forEach(b => { if (b.dataset.target === id) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current'); }); }
    // The last section whose title has passed under the top bar is the one in view; at the very bottom, the last section.
    function spy() {
      ticking = false;
      if (Date.now() < hold || !nav.isConnected) return;
      let cur = items[0].id;
      items.forEach(it => { const h = document.getElementById(it.id); if (h && h.getBoundingClientRect().top < 140) cur = it.id; });
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) cur = items[items.length - 1].id;
      mark(cur);
    }
    ctx.listen(window, 'scroll', () => { if (!ticking) { ticking = true; requestAnimationFrame(spy); } }, { passive: true });
    mark(items[0].id);
    return nav;
  }
  function badge(map, status) { const s = map[status] || { label: status || '', kind: 'neutral' }; return html(MDM.ui.badge(s.kind, s.label, { 'data-status': status })); }
  function telLink(raw) {
    const l = phone.links(raw);
    return l ? el('a', { class: 'mono', href: l.tel }, phone.format(raw)) : el('span', { class: 'mono' }, raw || '');
  }
  function empty(title, hint, action) {
    return el('div', { class: 'empty' }, el('p', { class: 'empty__title' }, title), hint ? el('p', { class: 'empty__hint' }, hint) : null, action || null);
  }
  // Long free-text values (addresses, emails) wrap instead of squeezing the label column.
  function wrapValue(v) { return el('span', { class: 'wrap-value' }, v); }
  function rateRow(label, value, opts) {
    opts = opts || {};
    return el('div', { class: 'rate-table__row' },
      el('div', { class: 'rate-table__label' }, label, opts.sub ? el('small', null, opts.sub) : null),
      el('div', { class: 'rate-table__value' + (opts.mono ? ' mono' : '') }, value));
  }
  // table(cols, rows): cols [{ label, key, num, primary, actions, render(row) → Node|string }]; rows carry { attrs, cells } built by render().
  function table(cols, rows, opts) {
    opts = opts || {};
    const head = el('tr', null, cols.map(c => el('th', { scope: 'col', class: [c.num ? 'num' : null, c.actions ? 'table__actions' : null].filter(Boolean).join(' ') || null }, c.label)));
    const body = el('tbody', null, rows.map(r => el('tr', r.attrs || null, cols.map(c => {
      const cls = [c.num ? 'num mono' : null, c.primary ? 'table__primary' : null, c.actions ? 'table__actions' : null, c.nowrap ? 'nowrap' : null].filter(Boolean).join(' ');
      return el('td', { class: cls || null, 'data-label': c.primary || c.actions ? null : c.label }, c.render(r.data));
    }))));
    const t = el('table', { class: 'table table--stack' + (opts.compact ? ' table--compact' : ''), 'data-testid': opts.testid }, el('thead', null, head), body);
    return el('div', { class: 'table-wrap' }, t);
  }
  function card(header, body, attrs) {
    return el('div', Object.assign({ class: 'card' }, attrs || {}), header ? el('div', { class: 'card__header' }, header) : null, body);
  }
  function actionsRow() { return el('div', { class: 'table__actions-row' }, Array.prototype.slice.call(arguments)); }
  // .field builders for the settings forms (label above, hint below; errors via MDM.ui.setError).
  let fieldSeq = 0;
  function field(label, control, opts) {
    opts = opts || {};
    const id = control.id || ('vf-' + (++fieldSeq));
    control.id = id;
    if (opts.hint) control.setAttribute('aria-describedby', id + '-hint');
    return el('div', { class: 'field' }, el('label', { for: id }, label, opts.optional ? el('span', { class: 'optional' }, ' (optional)') : null), control,
      opts.hint ? el('div', { class: 'field__hint', id: id + '-hint' }, opts.hint) : null);
  }
  function input(name, value, attrs) { return el('input', Object.assign({ class: 'input', type: 'text', name, value: value == null ? '' : String(value), 'data-testid': name }, attrs || {})); }
  function numInput(name, value, attrs) { return input(name, value, Object.assign({ type: 'number', inputmode: 'numeric', min: '0', step: '1' }, attrs || {})); }
  function textarea(name, value, attrs) { return el('textarea', Object.assign({ class: 'textarea', name, rows: 3, 'data-testid': name, value: value == null ? '' : String(value) }, attrs || {})); }
  function select(name, value, options, attrs) {
    return el('select', Object.assign({ class: 'select', name, 'data-testid': name, value }, attrs || {}), options.map(o => el('option', { value: o.value }, o.label)));
  }
  function checkbox(name, checked, label, hint) {
    const id = 'vf-' + (++fieldSeq);
    return el('label', { class: 'checkbox', for: id }, el('input', { type: 'checkbox', id, name, 'data-testid': name, checked: !!checked }),
      el('span', null, label, hint ? el('span', { class: 'hint' }, hint) : null));
  }
  const val = (form, name) => { const c = form.elements[name]; return c ? (c.type === 'checkbox' ? c.checked : String(c.value == null ? '' : c.value).trim()) : ''; };
  function download(text, filename) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = el('a', { href: url, download: filename, hidden: true });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function storeMessage(e) { return e && e.message ? e.message : 'Something went wrong'; }
  // fill(node, ...children): replaces a node's children with el()'s child semantics (arrays flatten, null/false skip, strings are text).
  function flat(c, out) { if (Array.isArray(c)) c.forEach(x => flat(x, out)); else if (c != null && c !== false && c !== true) out.push(c instanceof Node ? c : document.createTextNode(String(c))); return out; }
  function fill(node) { node.replaceChildren.apply(node, flat(Array.prototype.slice.call(arguments, 1), [])); }
  function rethrow(e) { setTimeout(() => { throw e; }, 0); }   // a failed render surfaces as a page error instead of vanishing

  const actor = () => (MDM.admin.by ? MDM.admin.by() : 'admin');
  const canView = v => (typeof MDM.admin.can === 'function' ? MDM.admin.can(v) : true);

  // ---- Shared with ops.js and cash.js (MDM.admin.kit) -----------------------------------------------------------------------
  // formDialog({ title, message, content, okLabel, cancelLabel (null hides it), wide, danger, onOk() → false keeps it open }) → Promise<boolean>.
  // The same native <dialog> markup as MDM.ui.dialog, for forms that need more than a list of fields (a photo, a grid of rates).
  function formDialog(o) {
    return new Promise(resolve => {
      const titleId = 'fd-title-' + (++fieldSeq);
      const ok = el('button', { type: 'submit', class: 'btn ' + (o.danger ? 'btn--danger' : 'btn--primary'), 'data-testid': 'dialog-ok' }, o.okLabel || 'Save');
      const cancel = o.cancelLabel === null ? null : el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'dialog-cancel', on: { click: () => dlg.close('') } }, o.cancelLabel || 'Cancel');
      const form = el('form', { method: 'dialog', class: 'dialog__form', novalidate: true },
        el('h2', { class: 'dialog__title', id: titleId }, o.title || ''),
        o.message ? el('p', { class: 'dialog__message' }, o.message) : null,
        o.content ? el('div', { class: 'dialog__fields' }, o.content) : null,
        el('div', { class: 'dialog__actions' }, cancel, ok));
      const dlg = el('dialog', { class: 'dialog' + (o.wide ? ' dialog--wide' : ''), 'aria-labelledby': titleId, 'data-testid': o.testid || 'dialog' }, form);
      let busy = false;
      form.addEventListener('submit', async e => {
        e.preventDefault();
        if (busy) return;
        busy = true; MDM.ui.setLoading(ok, true);
        let close = true;
        try { close = o.onOk ? (await o.onOk()) !== false : true; }
        catch (err) { close = false; toast(storeMessage(err), 'danger'); }
        finally { busy = false; if (dlg.isConnected) MDM.ui.setLoading(ok, false); }
        if (close) dlg.close('ok');
      });
      dlg.addEventListener('click', e => {
        if (e.target !== dlg) return;
        const r = dlg.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dlg.close('');
      });
      dlg.addEventListener('close', () => { const v = dlg.returnValue === 'ok'; dlg.remove(); resolve(v); });
      document.body.appendChild(dlg);
      if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
      const first = dlg.querySelector('.dialog__fields input:not([type="hidden"]):not([disabled]), .dialog__fields select, .dialog__fields textarea') || ok;
      try { first.focus({ preventScroll: true }); } catch (e) { first.focus(); }
    });
  }
  // Uploaded photos (files collection) by id → { id: file } for the ids that exist.
  async function loadFiles(ids) {
    const want = (ids || []).filter((v, i, a) => v && a.indexOf(v) === i);
    const files = await Promise.all(want.map(id => MDM.store.get('files', id)));
    const out = {}; files.forEach(f => { if (f) out[f.id] = f; });
    return out;
  }
  function showPhoto(file, caption) {
    return formDialog({ title: caption || 'Photo', wide: true, okLabel: 'Close', cancelLabel: null, testid: 'photo-dialog',
      content: el('figure', { class: 'photo-view' }, el('img', { src: file.dataUrl, alt: caption || 'Photo' })) });
  }
  // A thumbnail that opens the full photo; a quiet "No photo" note when the file is missing.
  function photoThumb(file, caption, opts) {
    opts = opts || {};
    if (!file || !file.dataUrl) return el('span', { class: 'subtle' }, 'No photo');
    return el('button', { type: 'button', class: 'photo-btn' + (opts.large ? ' photo-btn--large' : ''), 'aria-label': 'Open the photo: ' + (caption || file.name || 'photo'), 'data-testid': opts.testid || 'photo-open', on: { click: e => { e.stopPropagation(); showPhoto(file, caption); } } },
      el('img', { class: 'thumb', src: file.dataUrl, alt: caption || file.name || 'Photo' }));
  }
  const tierInfo = (value, settings) => MDM.pricing.businessTiers(settings).find(t => t.value === value) || null;
  function tierName(value, settings) { const t = tierInfo(value, settings); return t ? t.label : (value || ''); }
  // "Small MVR 25 · Medium MVR 35" for an account's agreed rates.
  function ratesText(account, settings) { return MDM.pricing.accountTiers(account, settings).map(t => t.label + ' ' + money(t.rate)).join(' · '); }
  // tierEditor(tiers, { picked(tier) → bool, rate(tier) → number }) → { el, read() → { tier: rate } | null }: one row per size category with
  // "uses this size" and its agreed rate; read() checks at least one is picked and every picked rate is a whole number above 0.
  function tierEditor(tiers, opts) {
    const rows = tiers.map(t => {
      const id = 'tier-' + (++fieldSeq);
      const cb = el('input', { type: 'checkbox', id: id + '-on', checked: !!opts.picked(t), 'data-testid': 'tier-check-' + t.value });
      const rate = el('input', { class: 'input', type: 'number', inputmode: 'numeric', min: '1', step: '1', id: id + '-rate', value: opts.rate(t) == null ? '' : String(opts.rate(t)), 'data-testid': 'tier-rate-' + t.value, disabled: !cb.checked });
      cb.addEventListener('change', () => { rate.disabled = !cb.checked; MDM.ui.setError(rate.closest('.field'), null); if (cb.checked) rate.focus(); });
      // What the size means for this business, in the office's words (client, 20/11/2026): only where the caller keeps one (opts.note).
      const note = opts.note ? el('input', { class: 'input', type: 'text', maxlength: '160', id: id + '-note', value: opts.note(t) || '', placeholder: 'For example: mailer bags up to A4', 'data-testid': 'tier-note-' + t.value }) : null;
      const wrap = el('div', { class: 'tier-row', 'data-tier': t.value },
        // Just the name: package sizes differ per business, so no Bag/Box or size description here (24/10/2026).
        el('label', { class: 'checkbox', for: cb.id }, cb, el('span', null, t.label)),
        el('div', { class: 'field tier-row__rate' }, el('label', { for: rate.id }, 'Rate per package, MVR'), rate),
        note ? el('div', { class: 'field tier-row__note' }, el('label', { for: note.id }, 'Description', el('span', { class: 'optional' }, ' (optional)')), note) : null);
      return { t, cb, rate, note, wrap };
    });
    const error = el('div', { class: 'field__error', role: 'alert', hidden: true, 'data-testid': 'tier-error' });
    function read() {
      error.hidden = true;
      const out = {};
      let bad = null;
      rows.forEach(r => {
        MDM.ui.setError(r.rate.closest('.field'), null);
        if (!r.cb.checked) return;
        const v = String(r.rate.value || '').trim();
        if (!/^\d+$/.test(v) || Number(v) < 1) { MDM.ui.setError(r.rate.closest('.field'), 'Enter a whole number above 0'); bad = bad || r.rate; return; }
        out[r.t.value] = Number(v);
      });
      if (bad) { bad.focus(); return null; }
      if (!Object.keys(out).length) { error.textContent = 'Pick at least one package size and agree its rate'; error.hidden = false; (rows[0] && rows[0].cb).focus(); return null; }
      return out;
    }
    // readNotes() → { tier: description } of the sizes kept.
    const readNotes = () => { const out = {}; rows.forEach(r => { if (r.cb.checked && r.note && r.note.value.trim()) out[r.t.value] = r.note.value.trim(); }); return out; };
    return { el: el('div', { class: 'tier-editor', 'data-testid': 'tier-editor' }, rows.map(r => r.wrap), error), read, readNotes };
  }
  MDM.admin.kit = Object.assign(MDM.admin.kit || {}, { formDialog, loadFiles, photoThumb, showPhoto, tierEditor, tierName, ratesText });

  // Delivered business orders of one account in a billing week (the same rule createInvoice uses: the delivered event's local day).
  function periodOrders(orders, accountId, period) {
    return orders.filter(o => o.accountId === accountId && o.service === 'business' && o.status === 'delivered' && MDM.inPeriod(period, deliveredAt(o)));
  }
  // What an invoice for the period would list (store.createInvoice): deliveries done in it, also returned ones, not paid yet.
  function billable(orders, accountId, period) {
    return orders.filter(o => o.accountId === accountId && MDM.completedAt(o) && ['paid', 'refunded'].indexOf((o.payment || {}).status) < 0 && MDM.inPeriod(period, MDM.completedAt(o)));
  }
  const packageCount = orders => orders.reduce((n, o) => n + (o.packages || []).length, 0);
  const orderTotal = orders => orders.reduce((n, o) => n + ((o.totals && o.totals.total) || 0), 0);
  // Cash on delivery of one account by status (§5.6): { pending: { n, amount }, collected, with_office, remitted, not_collected }.
  function codSummary(orders, accountId) {
    const out = {}; Object.keys(MDM.COD_STATUS).forEach(k => { out[k] = { n: 0, amount: 0 }; });
    orders.forEach(o => {
      if (o.accountId !== accountId || !o.cod || !(o.cod.amount > 0)) return;
      const s = out[o.cod.status] || (out[o.cod.status] = { n: 0, amount: 0 });
      s.n += 1; s.amount += o.cod.status === 'pending' || o.cod.status === 'not_collected' ? o.cod.amount : (o.cod.collectedAmount || 0);
    });
    return out;
  }

  // ==== #/live =================================================================================================================
  MDM.admin.views.live = (function () {
    const RECENT_MS = 10 * 60000, STALE_MS = 60000;
    let ctx = null, root = null, ui = null, map = null, selected = null, state = null;
    const listed = id => !!(state && state.drivers.some(d => d.id === id));
    const ageMs = p => p && p.at ? Date.now() - new Date(p.at).getTime() : Infinity;
    const recent = p => ageMs(p) <= RECENT_MS;

    async function mount(host, params) {
      ctx = context(); root = host; map = null;
      selected = queryOf(params).get('driver') || null;
      state = { drivers: [], routes: {}, positions: {}, orders: [], markers: {}, lines: {}, stops: null, fitted: false, mapFailed: false };
      build();
      ctx.sub('drivers', () => ctx.schedule(render));
      ctx.sub('orders', () => ctx.schedule(render));
      ctx.sub('*', m => { if (m && m.op === 'reset') ctx.schedule(render); });
      ctx.subs.push(MDM.live.onPosition('*', onPosition));
      ctx.every(5000, tick);
      await render();
      createMap();
    }
    function unmount() {
      if (ctx) ctx.dispose();
      Object.keys(state ? state.markers : {}).forEach(id => state.markers[id].remove());
      if (map) MDM.map.destroy(map);
      map = null; ctx = null; root = null; ui = null; state = null;
    }
    function build() {
      ui = {};
      ui.overlay = el('div', { class: 'map__overlay' },
        el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'live-recenter', on: { click: () => fitAll(true) } }, icon('locate'), 'Recenter'));
      ui.mapEl = el('div', { class: 'map map--fill', role: 'region', 'aria-label': 'Riders map', 'data-testid': 'live-map' }, ui.overlay);
      ui.riders = el('ul', { class: 'list', 'data-testid': 'live-riders' });
      ui.orders = el('ul', { class: 'list', 'data-testid': 'live-orders' });
      ui.riderCount = el('span', { class: 'count' });
      ui.orderCount = el('span', { class: 'count' });
      fill(root,
        pageHead('Live map'),
        el('div', { class: 'live-layout' }, ui.mapEl,
          el('div', { class: 'live-side' },
            card([el('h2', null, 'Riders'), ui.riderCount], ui.riders),
            card([el('h2', null, 'Active orders'), ui.orderCount], ui.orders))));
    }
    async function render() {
      const [drivers, orders, positions] = await Promise.all([
        MDM.store.list('drivers'), MDM.store.list('orders', { where: { status: MDM.ACTIVE_STATUSES } }), MDM.store.list('positions')]);
      if (!ctx || !ctx.alive) return;
      const online = drivers.filter(d => d.status === 'online' || d.status === 'on_route').sort((a, b) => (a.status === b.status ? a.name.localeCompare(b.name) : a.status === 'on_route' ? -1 : 1));
      const routes = {};
      for (const d of online) routes[d.id] = await MDM.store.driverRoute(d.id);
      if (!ctx || !ctx.alive) return;
      state.drivers = online; state.routes = routes; state.orders = orders;
      positions.forEach(p => { const live = MDM.live.last(p.id); state.positions[p.id] = live && String(live.at) >= String(p.at) ? live : p; });
      if (selected && !listed(selected)) { selected = null; setQuery({ driver: null }); }
      renderRiders(); renderOrders(); drawMap(); tick();
    }
    // The stop the rider is heading to; on hold, the stop that could not be completed.
    function currentStop(route) {
      const stops = route.stops || [];
      return stops.find(s => s.status === 'pending' || s.status === 'arrived') || stops.find(s => s.status === 'failed') || null;
    }
    function stopText(stop) {
      if (stop.status === 'failed') return 'on hold at ' + stop.label.toLowerCase() + ', ' + stop.address;
      return (stop.status === 'arrived' ? 'at ' : 'next ') + stop.label.toLowerCase() + ', ' + stop.address;
    }
    function renderRiders() {
      ui.riderCount.textContent = state.drivers.length ? String(state.drivers.length) : '';
      if (!state.drivers.length) { ui.riders.replaceChildren(el('li', null, empty('No riders online.', 'They show here once online.'))); return; }
      fill(ui.riders, state.drivers.map(d => {
        const route = state.routes[d.id] || { orders: [], stops: [] };
        const stop = currentStop(route);
        const order = stop ? route.orders.find(o => o.id === stop.orderId) : (route.orders[0] || null);
        const meta = el('div', { class: 'list__meta live-rider__meta' });
        if (order) {
          meta.append(el('a', { href: '#/orders/' + order.id, class: 'mono', on: { click: e => { e.preventDefault(); e.stopPropagation(); openOrder(order.id); } } }, order.code));
          meta.append(' · ' + (stop ? stopText(stop) : 'all stops done'));
        } else meta.append('No active order');
        const updated = el('div', { class: 'list__meta', 'data-updated': d.id }, updatedText(d.id));
        return el('li', { class: 'list__item live-rider' + (selected === d.id ? ' is-selected' : ''), 'data-testid': 'live-rider', 'data-driver-id': d.id, 'data-status': d.status,
          on: { click: () => choose(d.id) } },
          el('div', { class: 'list__main' },
            el('div', { class: 'list__title' },
              el('button', { type: 'button', class: 'live-rider__name', 'aria-pressed': selected === d.id ? 'true' : 'false', on: { click: e => { e.stopPropagation(); choose(d.id); } } }, d.name)),
            meta, updated),
          el('div', { class: 'list__aside' }, badge(DRIVER_STATUS, d.status)));
      }));
    }
    function renderOrders() {
      ui.orderCount.textContent = state.orders.length ? String(state.orders.length) : '';
      if (!state.orders.length) { ui.orders.replaceChildren(el('li', null, empty('No active orders.'))); return; }
      const byId = {}; state.drivers.forEach(d => { byId[d.id] = d; });
      fill(ui.orders, state.orders.map(o => {
        const rider = o.driverId ? byId[o.driverId] : null;
        return el('li', { class: 'list__item', 'data-testid': 'live-order', 'data-order-id': o.id, 'data-status': o.status },
          el('div', { class: 'list__main' },
            el('div', { class: 'list__title live-order__title' },
              el('button', { type: 'button', class: 'live-order__code mono', on: { click: () => openOrder(o.id) } }, o.code),
              html(MDM.badgeFor(o.status))),
            el('div', { class: 'list__meta' }, o.customer.name + (rider ? ' · ' + rider.name : o.driverId ? '' : ' · No rider'))),
          el('div', { class: 'list__aside' }, plural((o.packages || []).length, 'package')));
      }));
    }
    function updatedText(driverId) {
      const p = state.positions[driverId];
      if (!p || !recent(p)) return 'No location in the last 10 min';
      return ageMs(p) < 5000 ? 'Updated just now' : 'Updated ' + MDM.ui.timeAgo(p.at, { seconds: true });
    }
    function choose(driverId) {
      selected = selected === driverId ? null : driverId;
      setQuery({ driver: selected });
      ui.riders.querySelectorAll('.live-rider').forEach(li => {
        const on = li.dataset.driverId === selected;
        li.classList.toggle('is-selected', on);
        const b = li.querySelector('.live-rider__name'); if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      drawMap();
      if (selected) fitAll(true);
    }
    // ---- Map ----
    function createMap() {
      const p = MDM.map.available() ? MDM.map.create(ui.mapEl, { center: MDM.geo.CENTER, zoom: 12.4 }) : Promise.reject(new Error('map_unavailable'));
      p.then(m => {
        if (!ctx || !ctx.alive) { MDM.map.destroy(m); return; }
        map = m; MDM.map.refresh(map); drawMap();
      }).catch(() => {
        if (!ctx || !ctx.alive || !ui) return;
        state.mapFailed = true; ui.overlay.hidden = true;
        ui.mapEl.appendChild(el('div', { class: 'map__fallback', 'data-testid': 'live-map-fallback' },
          el('div', { class: 'alert alert--warn', role: 'status' }, icon('alert-triangle'), el('div', { class: 'alert__body' }, 'Map unavailable. The lists still update.'))));
      });
    }
    function drawMap() {
      if (!map || !state) return;
      const ids = state.drivers.map(d => d.id);
      Object.keys(state.markers).forEach(id => { if (ids.indexOf(id) < 0 || !recent(state.positions[id])) { state.markers[id].remove(); delete state.markers[id]; } });
      Object.keys(state.lines).forEach(id => { if (ids.indexOf(id) < 0) { state.lines[id].remove(); delete state.lines[id]; } });
      state.drivers.forEach(d => {
        const pos = state.positions[d.id];
        if (pos && recent(pos)) {
          if (state.markers[d.id]) state.markers[d.id].moveTo(pos, 0); else state.markers[d.id] = MDM.map.driverMarker(map, pos, d);
          state.markers[d.id].setStale(ageMs(pos) > STALE_MS);
        }
        const line = (state.routes[d.id] || {}).polyline || [];
        const active = !selected || selected === d.id;
        if (line.length >= 2) {
          if (state.lines[d.id]) { state.lines[d.id].update(line); state.lines[d.id].setActive(active); }
          else state.lines[d.id] = MDM.map.route(map, 'live-' + d.id, line, { active });
        } else if (state.lines[d.id]) { state.lines[d.id].remove(); delete state.lines[d.id]; }
      });
      const stops = selected && state.routes[selected] ? state.routes[selected].stops.filter(s => s.status !== 'done') : [];
      if (state.stops) state.stops.update(stops); else if (stops.length) state.stops = MDM.map.stopMarkers(map, stops);
      if (!state.fitted) { state.fitted = true; fitAll(false); }
    }
    function fitAll(animate) {
      if (!map || !state) return;
      const pts = [];
      const ids = selected ? [selected] : state.drivers.map(d => d.id);
      ids.forEach(id => {
        const p = state.positions[id]; if (p && recent(p)) pts.push([p.lat, p.lng]);
        ((state.routes[id] || {}).stops || []).forEach(s => { if (s.status !== 'done' && s.lat != null) pts.push([s.lat, s.lng]); });
      });
      if (!pts.length) pts.push(MDM.geo.CENTER);
      MDM.map.fit(map, pts, { padding: 64, maxZoom: 15, animate: !!animate });
    }
    function onPosition(pos) {
      if (!state || !pos || !pos.driverId) return;
      state.positions[pos.driverId] = pos;
      if (!listed(pos.driverId)) return;
      if (map) {
        const d = state.drivers.find(x => x.id === pos.driverId);
        if (state.markers[pos.driverId]) state.markers[pos.driverId].moveTo(pos, 1000); else state.markers[pos.driverId] = MDM.map.driverMarker(map, pos, d);
        state.markers[pos.driverId].setStale(false);
      }
      const node = ui && ui.riders.querySelector('[data-updated="' + pos.driverId + '"]');
      if (node) node.textContent = updatedText(pos.driverId);
    }
    // Every 5 s: refresh "Updated n s ago", fade markers older than 60 s, drop markers older than 10 min.
    function tick() {
      if (!state || !ui) return;
      ui.riders.querySelectorAll('[data-updated]').forEach(n => { n.textContent = updatedText(n.dataset.updated); });
      Object.keys(state.markers).forEach(id => {
        const p = state.positions[id];
        if (!recent(p)) { state.markers[id].remove(); delete state.markers[id]; return; }
        state.markers[id].setStale(ageMs(p) > STALE_MS);
      });
    }
    return { title: 'Live map', mount, unmount };
  })();

  // ==== #/drivers ==============================================================================================================
  MDM.admin.views.drivers = (function () {
    let ctx = null, root = null, body = null;
    const VEHICLE_OPTIONS = [{ value: 'bike', label: 'Bike' }, { value: 'car', label: 'Car' }, { value: 'pickup', label: 'Pickup' }];
    const by = () => (MDM.admin.by ? MDM.admin.by() : 'admin');
    async function mount(host) {
      ctx = context(); root = host;
      body = el('div', null, el('div', { class: 'skeleton', style: 'height: 96px' }));
      root.replaceChildren(
        pageHead('Drivers', null,
          [el('button', { type: 'button', class: 'btn btn--primary', 'data-testid': 'drivers-add', on: { click: addRider } }, icon('plus'), 'Add driver')]),
        card(null, body, { 'data-testid': 'drivers-card' }));
      ['drivers', 'orders', 'zones', 'attendance', 'staff', 'positions'].forEach(c => ctx.sub(c, () => ctx.schedule(render)));
      ctx.sub('*', m => { if (m && m.op === 'reset') ctx.schedule(render); });
      ctx.every(30000, () => ctx.schedule(render));
      await render();
    }
    function unmount() { if (ctx) ctx.dispose(); ctx = null; root = null; body = null; }
    async function render() {
      const [drivers, zones, attendance, orders, positions] = await Promise.all([MDM.store.list('drivers', { order: 'name' }), MDM.store.list('zones', { order: 'createdAt' }), MDM.store.list('attendance'), MDM.store.list('orders'), MDM.store.list('positions')]);
      if (!ctx || !ctx.alive) return;
      if (!drivers.length) { body.replaceChildren(empty('No drivers yet.', 'Add one to start assigning orders.')); return; }
      const today = MDM.ui.dayKey(new Date());
      const zonesOf = d => zones.filter(z => (z.driverIds || []).indexOf(d.id) >= 0 || (d.zones || []).indexOf(z.key) >= 0);
      const shift = d => attendance.find(a => a.staffId === d.staffId && !a.outAt);
      const deliveredToday = d => orders.filter(o => o.driverId === d.id && o.status === 'delivered' && MDM.ui.dayKey(deliveredAt(o)) === today).length;
      const activeJobs = d => orders.filter(o => o.driverId === d.id && ['assigned', 'dispatched', 'on_the_way', 'arrived', 'collected', 'out_for_delivery', 'failed'].indexOf(o.status) >= 0).length;
      const pos = d => positions.find(p => p.driverId === d.id);
      const cols = [
        { label: 'Name', primary: true, render: d => el('span', null, d.name, el('span', { class: 'table__sub' }, (VEHICLES[d.vehicle] || d.vehicle) + (d.vehicleNote ? ' · ' + d.vehicleNote : ''))) },
        { label: 'Phone', nowrap: true, render: d => telLink(d.phone) },
        { label: 'Zones', render: d => { const zs = zonesOf(d); return zs.length ? el('span', { class: 'chip-list' }, zs.map(z => el('span', { class: 'tag' }, z.short || z.name))) : el('span', { class: 'subtle' }, 'No zone'); } },
        { label: 'Duty', nowrap: true, render: d => { const s = shift(d); return s ? el('span', null, html(MDM.ui.badge('ok', 'On duty', { 'data-duty': 'on' })), el('span', { class: 'table__sub' }, 'since ' + MDM.ui.fmtTime(s.inAt))) : html(MDM.ui.badge('neutral', 'Off duty', { 'data-duty': 'off' })); } },
        { label: 'Status', primary: true, render: d => badge(DRIVER_STATUS, d.status) },
        { label: 'Today', num: true, render: d => el('span', null, String(deliveredToday(d)) + ' delivered', el('span', { class: 'table__sub' }, plural(activeJobs(d), 'active job'))) },
        { label: 'Last seen', nowrap: true, render: d => { const p = pos(d); return p ? el('a', { href: '#/live?driver=' + encodeURIComponent(d.id), on: { click: e => { e.preventDefault(); navigate('#/live?driver=' + encodeURIComponent(d.id)); } } }, MDM.ui.timeAgo(p.at)) : el('span', { class: 'subtle' }, 'No location'); } },
        { label: 'Actions', actions: true, render: d => actionsRow(
          el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'drivers-edit', on: { click: () => editRider(d, zones) } }, 'Edit'),
          el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'drivers-toggle', on: { click: () => toggle(d) } }, d.status === 'offline' ? 'Set online' : 'Set offline')) },
      ];
      body.replaceChildren(table(cols, drivers.map(d => ({ data: d, attrs: { 'data-testid': 'drivers-row', 'data-driver-id': d.id, 'data-status': d.status } })), { testid: 'drivers-table' }));
    }
    // email: the staff record's, which the live service signs drivers in with (a code by email until SMS is connected).
    function riderFields(d, zones, email) {
      d = d || {};
      const mine = z => (z.driverIds || []).indexOf(d.id) >= 0 || (d.zones || []).indexOf(z.key) >= 0;
      return [
        { name: 'name', label: 'Name', type: 'text', required: true, value: d.name || '', autocomplete: 'off' },
        { name: 'phone', label: 'Mobile number', type: 'tel', required: true, value: d.phone ? phone.format(d.phone) : '', placeholder: '7XX XXXX' },
        { name: 'email', label: 'Email', type: 'email', value: email || '', placeholder: 'For signing in', autocomplete: 'off' },
        { name: 'vehicle', label: 'Vehicle', type: 'select', required: true, value: d.vehicle || 'bike', options: VEHICLE_OPTIONS },
        { name: 'vehicleNote', label: 'Vehicle note', type: 'text', value: d.vehicleNote || '', placeholder: 'Honda Wave' },
      ].concat(zones.map(z => ({ name: 'zone_' + z.key, label: 'Covers ' + z.name, type: 'checkbox', value: d.id ? mine(z) : false })));
    }
    async function saveZones(driverId, v, zones) {
      const keys = zones.filter(z => v['zone_' + z.key]).map(z => z.key);
      await MDM.store.update('drivers', driverId, { zones: keys });
      for (const z of zones) {
        const has = (z.driverIds || []).indexOf(driverId) >= 0, want = keys.indexOf(z.key) >= 0;
        if (has !== want) await MDM.store.update('zones', z.id, { driverIds: want ? (z.driverIds || []).concat([driverId]) : (z.driverIds || []).filter(x => x !== driverId) });
      }
    }
    async function addRider() {
      const zones = await MDM.store.list('zones', { order: 'createdAt' });
      const v = await MDM.ui.dialog({ title: 'Add driver', message: MDM.auth ? 'They sign in with this email.' : 'They sign in with this mobile number.', fields: riderFields(null, zones), okLabel: 'Add driver' });
      if (!v) return;
      try {
        const ph = phone.normalize(v.phone);
        const staff = await MDM.store.insert('staff', { name: v.name, role: 'driver', title: v.vehicle === 'pickup' ? 'Driver (pickup truck)' : 'Rider', phone: ph, email: String(v.email || '').trim().toLowerCase(), username: ph, status: 'active', joinedAt: MDM.ui.dayKey(new Date()), leaveBalance: { annual: 30, sick: 30 } });
        const d = await MDM.store.insert('drivers', { name: v.name, phone: ph, vehicle: v.vehicle, vehicleNote: v.vehicleNote || '', status: 'offline', staffId: staff.id, zones: [] });
        await MDM.store.update('staff', staff.id, { driverId: d.id });
        await saveZones(d.id, v, zones);
        await MDM.store.audit('driver_added', v.name + ' added as a driver', by());
        toast(v.name + ' added as a driver');
      } catch (e) { toast(storeMessage(e), 'danger'); }
    }
    async function editRider(d, zones) {
      const st = d.staffId ? await MDM.store.get('staff', d.staffId) : null;
      const v = await MDM.ui.dialog({ title: 'Edit driver', fields: riderFields(d, zones, st && st.email), okLabel: 'Save driver' });
      if (!v) return;
      try {
        await MDM.store.update('drivers', d.id, { name: v.name, phone: phone.normalize(v.phone), vehicle: v.vehicle, vehicleNote: v.vehicleNote || '' });
        if (d.staffId) await MDM.store.update('staff', d.staffId, { name: v.name, phone: phone.normalize(v.phone), email: String(v.email || '').trim().toLowerCase() });
        await saveZones(d.id, v, zones);
        toast('Driver updated');
      } catch (e) { toast(storeMessage(e), 'danger'); }
    }
    async function toggle(d) {
      const next = d.status === 'offline' ? 'online' : 'offline';
      try { await MDM.store.update('drivers', d.id, { status: next }); toast(d.name + ' is now ' + DRIVER_STATUS[next].label.toLowerCase()); }
      catch (e) { toast(storeMessage(e), 'danger'); }
    }
    return { title: 'Drivers', mount, unmount };
  })();

  // ==== #/customers ============================================================================================================
  // The customer database (client, 05/11/2026): general customers and business customers on two tabs, a search over name, phone and
  // email, and an export of the tab as CSV. ?tab=business&q=… keeps both in the address (setQuery fires no hashchange: render here).
  MDM.admin.views.customers = (function () {
    let ctx = null, root = null, body = null, tabs = null, search = null, tab = 'general', q = '', enterNext = false, rows = { general: [], business: [] };
    const ACCOUNT_STATUS = { approved: { label: 'Approved', kind: 'ok' }, paused: { label: 'Paused', kind: 'neutral' } };
    const NOTIFY_BY = { whatsapp: 'WhatsApp', sms: 'SMS', viber: 'Viber', email: 'Email' };
    function readQuery(params) { const x = queryOf(params); tab = x.get('tab') === 'business' ? 'business' : 'general'; q = x.get('q') || ''; }
    async function mount(host, params) {
      ctx = context(); root = host; readQuery(params);
      body = el('div', null, el('div', { class: 'skeleton', style: 'height: 96px' }));
      tabs = el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Customers' }, tabButton('general', 'General customers'), tabButton('business', 'Business customers'));
      search = el('input', { class: 'input', type: 'search', placeholder: 'Name, phone or email', 'aria-label': 'Search customers', autocomplete: 'off', value: q, 'data-testid': 'customers-search' });
      let timer = null;
      search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { q = search.value.trim(); setQuery({ q: q || null }); ctx.schedule(render); }, 150); });
      const exp = el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'customers-export', on: { click: exportTab } }, icon('download'), 'Export');
      root.replaceChildren(pageHead('Customers', null, [exp]), tabs, el('div', { class: 'filters customers-filters' }, search), card(null, body));
      ['customers', 'orders', 'business_accounts'].forEach(c => ctx.sub(c, () => ctx.schedule(render)));
      ctx.sub('*', m => { if (m && m.op === 'reset') ctx.schedule(render); });
      await render();
    }
    async function update(params) { readQuery(params); if (search && search.value !== q) search.value = q; markTabs(); await render(); }
    function unmount() { if (ctx) ctx.dispose(); ctx = null; root = null; body = null; tabs = null; search = null; }
    function tabButton(key, label) {
      return el('button', { type: 'button', class: 'tab', role: 'tab', id: 'customers-tab-' + key, 'aria-selected': tab === key ? 'true' : 'false', 'aria-controls': 'customers-panel', 'data-testid': 'customers-tab-' + key,
        on: { click: () => { if (tab === key) return; tab = key; enterNext = true; setQuery({ tab: key === 'general' ? null : key }); markTabs(); ctx.schedule(render); } } },
        label, el('span', { class: 'business-tab__count', 'data-tab-count': key }));
    }
    function markTabs() { if (tabs) tabs.querySelectorAll('.tab').forEach(t => t.setAttribute('aria-selected', t.id === 'customers-tab-' + tab ? 'true' : 'false')); }
    const lastFirst = (a, b) => (b.last || '') < (a.last || '') ? -1 : (b.last || '') > (a.last || '') ? 1 : a.name.localeCompare(b.name);
    const matches = (r, needle) => {
      if (!needle) return true;
      const n = needle.toLowerCase(), digits = needle.replace(/\D/g, '');
      return [r.name, r.contact, r.email].some(v => String(v || '').toLowerCase().indexOf(n) >= 0) || (digits.length >= 3 && String(r.phone || '').replace(/\D/g, '').indexOf(digits) >= 0);
    };
    async function render() {
      const [customers, orders, accounts] = await Promise.all([MDM.store.list('customers'), MDM.store.list('orders'), MDM.store.list('business_accounts')]);
      if (!ctx || !ctx.alive) return;
      const stats = {}, biz = {};
      orders.forEach(o => {
        if (o.status === 'draft') return;
        const s = stats[o.customerId] || (stats[o.customerId] = { count: 0, last: null, unpaid: 0 }); s.count += 1; if (!s.last || o.createdAt > s.last) s.last = o.createdAt; if (o.payment && (o.payment.status === 'requested' || o.payment.status === 'received')) s.unpaid += o.totals.total;
        if (!o.accountId) return;
        const b = biz[o.accountId] || (biz[o.accountId] = { count: 0, packages: 0, last: null }); b.count += 1; b.packages += (o.packages || []).length; if (!b.last || o.createdAt > b.last) b.last = o.createdAt;
      });
      rows.general = customers.map(c => { const s = stats[c.id] || { count: c.orderCount || 0, last: c.lastOrderAt || null, unpaid: 0 }; return { c, name: c.name || '', phone: c.phone || '', email: c.email || '', count: s.count, last: s.last || c.lastOrderAt || null, unpaid: s.unpaid || 0 }; }).sort(lastFirst);
      rows.business = accounts.map(a => { const b = biz[a.id] || { count: 0, packages: 0, last: null }; return { a, name: a.name || '', contact: a.contactName || '', phone: a.phone || '', email: a.email || '', zone: a.zone || '', count: b.count, packages: b.packages, last: b.last, status: a.status || '' }; }).sort(lastFirst);
      ['general', 'business'].forEach(k => { const c = tabs.querySelector('[data-tab-count="' + k + '"]'); if (c) c.textContent = rows[k].length ? String(rows[k].length) : ''; });
      body.id = 'customers-panel'; body.setAttribute('role', 'tabpanel'); body.setAttribute('aria-labelledby', 'customers-tab-' + tab);
      const shown = rows[tab].filter(r => matches(r, q));
      if (!rows[tab].length) fill(body, tab === 'general' ? empty('No customers yet.', 'They show here after a first order.') : empty('No business customers yet.', 'Approve a request or open an account under Business.'));
      else if (!shown.length) fill(body, empty('No ' + (tab === 'general' ? 'customer' : 'business') + ' matches "' + q + '".', 'Search by name, phone or email.'));
      else fill(body, tab === 'general' ? generalTable(shown) : businessTable(shown));
      if (enterNext) { enterNext = false; if (MDM.motion) MDM.motion.enter(body); }
    }
    const emailCell = v => v ? el('a', { class: 'wrap-anywhere', href: 'mailto:' + v }, v) : el('span', { class: 'muted' }, 'None');
    function generalTable(list) {
      const target = c => '#/orders?customer=' + encodeURIComponent(c.id);
      const cols = [
        { label: 'Name', primary: true, render: r => el('a', { href: target(r.c), on: { click: e => { e.preventDefault(); navigate(target(r.c)); } } }, r.c.name || phone.format(r.c.phone)) },
        { label: 'Phone', nowrap: true, render: r => telLink(r.c.phone) },
        { label: 'Email', render: r => emailCell(r.email) },
        { label: 'Orders', num: true, render: r => String(r.count) },
        { label: 'Last order', nowrap: true, render: r => r.last ? fmtDate(r.last) : 'No orders yet' },
        { label: 'Unpaid', num: true, render: r => r.unpaid ? money(r.unpaid) : '' },
        { label: 'Actions', actions: true, render: r => el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'customers-edit', 'aria-label': 'Edit ' + (r.c.name || phone.format(r.c.phone)),
          on: { click: () => editCustomer(r.c) } }, 'Edit') },
      ];
      return table(cols, list.map(r => ({ data: r, attrs: { class: 'is-clickable', 'data-testid': 'customers-row', 'data-customer-id': r.c.id, on: { click: e => { if (e.target.closest('a, button')) return; navigate(target(r.c)); } } } })), { testid: 'customers-table' });
    }
    // Name, email and how we send updates (client, 09/11/2026: "a customer wants his email linked to his number"). On the live service
    // customers sign in with their email: with it on their record they see this number's orders.
    async function editCustomer(c) {
      const live = !!MDM.auth;
      const v = await MDM.ui.dialog({ title: 'Edit ' + (c.name || phone.format(c.phone)), message: 'Mobile ' + phone.format(c.phone) + ' · ' + plural(c.orderCount || 0, 'order') + '.', okLabel: 'Save customer',
        fields: [
          { name: 'name', label: 'Name', type: 'text', required: true, value: c.name || '', maxlength: 80 },
          { name: 'email', label: 'Email', type: 'email', value: c.email || '', autocomplete: 'off',
            hint: live ? (c.userId ? 'They sign in with this email. A new one moves their sign-in to it.' : 'They sign in with this email and see the orders of this number.') : 'For order emails, and to sign in on the live service.' },
          { name: 'notify', label: 'Send updates by', type: 'segmented', required: true, value: c.notify || 'whatsapp', options: Object.keys(NOTIFY_BY).map(k => ({ value: k, label: NOTIFY_BY[k] })) },
        ],
        validate: x => (x.notify === 'email' && !String(x.email || '').trim() ? 'Add the email to send updates by email' : null) });
      if (!v) return;
      try { await MDM.store.editCustomer(c.id, { name: v.name, email: v.email, notify: v.notify }, actor()); toast('Saved ' + (String(v.name || '').trim() || phone.format(c.phone))); }
      catch (e) { toast(storeMessage(e), 'danger'); }
    }
    function businessTable(list) {
      const target = a => '#/business/' + encodeURIComponent(a.id);
      const cols = [
        { label: 'Business', primary: true, render: r => el('a', { href: target(r.a), on: { click: e => { e.preventDefault(); navigate(target(r.a)); } } }, r.name) },
        { label: 'Contact', nowrap: true, render: r => el('span', null, r.contact, el('span', { class: 'table__sub' }, telLink(r.phone))) },
        { label: 'Email', render: r => emailCell(r.email) },
        { label: 'Area', render: r => r.zone ? MDM.geo.zoneLabel(r.zone) : '' },
        { label: 'Orders', num: true, render: r => el('span', null, String(r.count), el('span', { class: 'table__sub' }, plural(r.packages, 'package'))) },
        { label: 'Last order', nowrap: true, render: r => r.last ? fmtDate(r.last) : 'No orders yet' },
        { label: 'Status', primary: true, render: r => badge(ACCOUNT_STATUS, r.status) },
      ];
      return table(cols, list.map(r => ({ data: r, attrs: { class: 'is-clickable', 'data-testid': 'customers-biz-row', 'data-account-id': r.a.id, on: { click: e => { if (e.target.closest('a')) return; navigate(target(r.a)); } } } })), { testid: 'customers-biz-table' });
    }
    // The tab as it is filtered, every column, for a spreadsheet.
    function exportTab() {
      const day = MDM.localDayKey(new Date()), list = rows[tab].filter(r => matches(r, q));
      const when = v => v ? MDM.localDayKey(v) : '';
      if (tab === 'general') MDM.admin.fmt.downloadCsv([['Name', 'Phone', 'Email', 'Orders', 'Last order', 'Unpaid MVR']].concat(list.map(r => [r.name, phone.format(r.phone), r.email, r.count, when(r.last), r.unpaid])), 'mdm-customers-' + day + '.csv');
      else MDM.admin.fmt.downloadCsv([['Business', 'Contact', 'Phone', 'Email', 'Area', 'Orders', 'Packages', 'Last order', 'Status']].concat(list.map(r => [r.name, r.contact, phone.format(r.phone), r.email, r.zone ? MDM.geo.zoneLabel(r.zone) : '', r.count, r.packages, when(r.last), (ACCOUNT_STATUS[r.status] || {}).label || r.status])), 'mdm-business-customers-' + day + '.csv');
      toast(plural(list.length, tab === 'general' ? 'customer' : 'business customer') + ' exported');
    }
    return { title: 'Customers', mount, update, unmount };
  })();

  // ==== #/business (tabs Requests | Accounts) and #/business/:accountId ============================================================
  MDM.admin.views.business = (function () {
    let ctx = null, root = null, ui = null, accountId = null, tab = 'requests', enterNext = false;
    async function mount(host, params) {
      ctx = context(); root = host;
      accountId = params && params.id ? params.id : null;
      tab = queryOf(params).get('tab') === 'accounts' ? 'accounts' : 'requests';
      ui = { body: el('div', null, el('div', { class: 'skeleton', style: 'height: 96px' })) };
      if (accountId) buildAccount(); else buildList();
      ['business_requests', 'business_accounts', 'orders', 'invoices', 'files'].forEach(c => ctx.sub(c, () => ctx.schedule(render)));
      ctx.sub('settings', () => ctx.schedule(render));
      ctx.sub('*', m => { if (m && m.op === 'reset') ctx.schedule(render); });
      await render();
    }
    function unmount() { if (ctx) ctx.dispose(); ctx = null; root = null; ui = null; accountId = null; }
    function render() { return accountId ? renderAccount() : renderList(); }

    // ---- List: tabs ----
    function buildList() {
      ui.tabs = el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Business' },
        tabButton('requests', 'Requests'), tabButton('accounts', 'Accounts'));
      const add = el('button', { type: 'button', class: 'btn btn--primary', 'data-testid': 'business-new-account', on: { click: () => newAccount() } }, icon('plus'), 'New business account');
      root.replaceChildren(pageHead('Business', null, [add]), ui.tabs, ui.body);
    }
    // The office opens an account without a sign-up request (client, 01/11/2026); its email or mobile number signs in to it later.
    async function newAccount() {
      try {
        const settings = await MDM.store.settings();
        const editor = tierEditor(MDM.pricing.businessTiers(settings), { picked: () => true, rate: t => t.rate });
        const f = { name: input('name', '', { autocomplete: 'off', 'data-testid': 'new-account-name' }), contactName: input('contactName', '', { autocomplete: 'off', 'data-testid': 'new-account-contact' }),
          phone: input('phone', '', { type: 'tel', inputmode: 'numeric', class: 'input mono', 'data-testid': 'new-account-phone' }), email: input('email', '', { type: 'email', autocomplete: 'off', 'data-testid': 'new-account-email' }),
          zone: select('zone', 'male', MDM.geo.zoneOptions(), { 'data-testid': 'new-account-zone' }), pickupAddress: input('pickupAddress', '', { 'data-testid': 'new-account-address', placeholder: 'House or building, floor, road' }) };
        const content = [
          el('div', { class: 'grid-2' }, field('Business name', f.name), field('Contact person', f.contactName)),
          el('div', { class: 'grid-2' }, field('Mobile', f.phone), field('Email for signing in', f.email, { optional: true, hint: 'Whoever signs in to the business portal with this email gets the account. You can add it later.' })),
          el('div', { class: 'grid-2' }, field('Pickup address', f.pickupAddress, { optional: true }), field('Island or area', f.zone)),
          el('fieldset', { class: 'tier-fieldset' }, el('legend', { class: 'field__label' }, 'Package sizes and agreed rates'), editor.el)];
        let account = null;
        const ok = await formDialog({ title: 'New business account', content, wide: true, okLabel: 'Open account',
          onOk: async () => {
            const err = (c, m) => { MDM.ui.setError(c.closest('.field'), m); return !!m; };
            const bad = [err(f.name, f.name.value.trim() ? null : 'Enter the business name'), err(f.contactName, f.contactName.value.trim() ? null : 'Enter the contact person'),
              err(f.phone, phone.valid(f.phone.value, { landline: true }) ? null : 'Enter a valid Maldivian number'),
              err(f.email, !f.email.value.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.value.trim()) ? null : 'Enter a valid email address')].some(Boolean);
            const rates = editor.read();
            if (bad || !rates) return false;
            try {
              account = await MDM.store.createBusinessAccount({ name: f.name.value, contactName: f.contactName.value, phone: f.phone.value, email: f.email.value, zone: f.zone.value, pickupAddress: f.pickupAddress.value, rates, by: actor() });
            } catch (e) { toast(storeMessage(e), 'danger'); return false; }
            return true;
          } });
        if (ok && account) { toast('Account opened for ' + account.name); navigate('#/business/' + account.id); }
      } catch (e) { toast(storeMessage(e), 'danger'); }
    }
    function tabButton(key, label) {
      const count = el('span', { class: 'business-tab__count', 'data-tab-count': key });
      return el('button', { type: 'button', class: 'tab', role: 'tab', id: 'business-tab-' + key, 'aria-selected': tab === key ? 'true' : 'false', 'aria-controls': 'business-panel', 'data-testid': 'business-tab-' + key,
        on: { click: () => { if (tab === key) return; tab = key; enterNext = true; setQuery({ tab: key === 'requests' ? null : key }); ui.tabs.querySelectorAll('.tab').forEach(t => t.setAttribute('aria-selected', t.id === 'business-tab-' + key ? 'true' : 'false')); ctx.schedule(render); } } }, label, count);
    }
    async function renderList() {
      const [requests, accounts, orders, settings] = await Promise.all([MDM.store.list('business_requests'), MDM.store.list('business_accounts'), MDM.store.list('orders'), MDM.store.settings()]);
      const files = await loadFiles([].concat.apply([], requests.map(r => MDM.requestPhotos(r).map(p => p.fileId))));
      if (!ctx || !ctx.alive) return;
      const pending = requests.filter(r => r.status === 'pending').length;
      const rc = ui.tabs.querySelector('[data-tab-count="requests"]'), ac = ui.tabs.querySelector('[data-tab-count="accounts"]');
      rc.textContent = pending ? String(pending) : ''; ac.textContent = accounts.length ? String(accounts.length) : '';
      ui.body.id = 'business-panel'; ui.body.setAttribute('role', 'tabpanel'); ui.body.setAttribute('aria-labelledby', 'business-tab-' + tab);
      ui.body.replaceChildren(tab === 'requests' ? requestsCard(requests, settings, files) : accountsCard(accounts, orders, settings));
      // A tab switch eases the new panel in once; live re-renders do not.
      if (enterNext) { enterNext = false; if (MDM.motion) MDM.motion.enter(ui.body); }
    }
    // Where the business is: its zone, or an atoll island collected from the ferry or a speedboat (pickupFrom 'boat', 24/10/2026).
    const islandText = r => r.pickupFrom === 'boat' ? 'Atoll island' : MDM.geo.zoneLabel(r.zone);
    // The request's package photos (several since 24/10/2026, one before) as thumbnails with their notes.
    function photoStrip(r, files, opts) {
      opts = opts || {};
      const photos = MDM.requestPhotos(r);
      if (!photos.length) return opts.empty ? el('div', { class: 'approve-photo__none' }, 'No photo sent') : null;
      return el('div', { class: 'row-3 row--wrap row--start', 'data-testid': opts.testid || null }, photos.map((ph, i) => el('figure', { class: 'stack-1', style: { maxWidth: opts.large ? '120px' : '80px', margin: 0 } },
        photoThumb(files[ph.fileId], 'Package photo ' + (i + 1) + ' from ' + r.name + (ph.note ? ': ' + ph.note : ''), { large: opts.large, testid: opts.photoTestid || 'business-request-photo' }),
        ph.note ? el('figcaption', { class: 'table__sub wrap-anywhere' }, ph.note) : null)));
    }
    function requestsCard(requests, settings, files) {
      if (!requests.length) return card(null, empty('No requests yet.'));
      const sorted = requests.slice().sort((a, b) => (a.status === 'pending') === (b.status === 'pending') ? 0 : a.status === 'pending' ? -1 : 1);
      const cols = [
        { label: 'Business', primary: true, render: r => el('span', null, r.name, el('span', { class: 'table__sub nowrap' }, 'Requested ' + fmtDate(r.createdAt)), r.volume ? el('span', { class: 'table__sub nowrap' }, VOLUMES[r.volume] || r.volume) : null) },
        { label: 'Contact', nowrap: true, render: r => el('span', null, r.contactName || '', el('span', { class: 'table__sub' }, telLink(r.phone))) },
        { label: 'Zone', render: r => el('span', null, islandText(r), r.pickupAddress ? el('span', { class: 'table__sub table__address request-address', title: r.pickupAddress }, r.pickupAddress) : null,
          r.pickupFrom === 'boat' ? el('span', { class: 'table__sub' }, 'From the ferry or speedboat') : null) },
        { label: 'Packages', render: r => el('span', { class: 'stack-2', 'data-testid': 'business-request-package' },
          photoStrip(r, files) || el('span', { class: 'table__sub nowrap' }, 'No photo sent'),
          r.status === 'approved' && r.rates ? el('span', { class: 'table__sub' }, 'Agreed ' + Object.keys(r.rates).map(k => tierName(k, settings) + ' ' + money(r.rates[k])).join(' · ')) : null) },
        { label: 'Status', primary: true, render: r => badge(REQUEST_STATUS, r.status) },
        { label: 'Actions', actions: true, render: r => r.status !== 'pending' ? el('span', { class: 'table__sub' }, r.status === 'declined' && r.declineReason ? r.declineReason : '') : el('div', { class: 'table__actions-row actions-stack' },
          el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'business-approve', on: { click: () => approve(r, files) } }, 'Approve'),
          el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'business-link', on: { click: () => link(r, files) } }, 'Link'),
          el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'business-decline', on: { click: () => decline(r) } }, 'Decline')) },
      ];
      return card(null, table(cols, sorted.map(r => ({ data: r, attrs: { 'data-testid': 'business-request-row', 'data-request-id': r.id, 'data-status': r.status } })), { testid: 'business-requests' }));
    }
    function accountsCard(accounts, orders, settings) {
      if (!accounts.length) return card(null, empty('No accounts yet.', 'Approve a request to open one.'));
      const week = thisWeek();
      const cols = [
        { label: 'Business', primary: true, render: a => el('a', { href: '#/business/' + a.id, on: { click: e => { e.preventDefault(); navigate('#/business/' + a.id); } } }, a.name) },
        { label: 'Contact', nowrap: true, render: a => el('span', null, a.contactName || '', el('span', { class: 'table__sub mono' }, phone.format(a.phone))) },
        { label: 'Agreed rates', render: a => el('span', { class: 'business-rates', 'data-testid': 'business-account-rates' }, MDM.pricing.accountTiers(a, settings).map(t => el('span', { class: 'business-rates__line' }, t.label + ' ' + money(t.rate)))) },
        { label: 'This week', num: true, render: a => { const m = periodOrders(orders, a.id, week); return el('span', null, money(orderTotal(m)), el('span', { class: 'table__sub' }, plural(packageCount(m), 'package') + ' delivered')); } },
        { label: 'Cash to pay', num: true, render: a => { const c = codSummary(orders, a.id).with_office; return c.n ? money(c.amount) : ''; } },
        { label: 'Status', primary: true, render: a => badge({ approved: { label: 'Approved', kind: 'ok' }, paused: { label: 'Paused', kind: 'neutral' } }, a.status) },
        { label: 'Actions', actions: true, render: a => el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'business-view', on: { click: () => navigate('#/business/' + a.id) } }, 'View') },
      ];
      return card(null, table(cols, accounts.map(a => ({ data: a, attrs: { class: 'is-clickable', 'data-testid': 'business-account-row', 'data-account-id': a.id, 'data-status': a.status, on: { click: e => { if (e.target.closest('a, button')) return; navigate('#/business/' + a.id); } } } })), { testid: 'business-accounts' }));
    }
    // A request from a business that already has an account (client, 25/11/2026: linking kept the account but left the request's photos
    // and collection address behind, and a business that applied with another number got a second, empty account). Link: choose the
    // account (the ones with the same number, landline, email or name first); its orders, rates and invoices stay, and it takes the
    // request's package photos and collection address (store.linkBusinessRequest). opts.offerNew: Approve's own "Open a new account".
    // → 'linked' | 'new' | null.
    async function link(r, files, opts) {
      opts = opts || {};
      try {
        const accounts = (await MDM.store.list('business_accounts')).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
        if (!accounts.length) { toast('There is no business account to link to yet', 'warn'); return null; }
        const likely = MDM.sameBusiness(r, accounts), strict = MDM.sameBusiness(r, accounts, true);
        const label = a => [a.name, phone.format(a.phone), a.email || ''].filter(Boolean).join(' · ');
        // Nothing alike: the office picks the account on purpose, nothing is chosen for it.
        const options = (likely.length ? [] : [{ value: '', label: 'Choose the business account' }])
          .concat(likely.map(a => ({ value: a.id, label: label(a) + ' (same ' + sameWhat(r, a) + ')' })))
          .concat(accounts.filter(a => likely.indexOf(a) < 0).map(a => ({ value: a.id, label: label(a) })));
        const pick = select('accountId', options[0].value, options, { 'data-testid': 'link-account' });
        const email = String(r.email || '').trim().toLowerCase();
        // The request's email becomes the account's sign-in only when ticked, also for an account with none (30/11/2026): anyone can send a
        // request with a business's number, so the office confirms with the business first.
        const useEmail = checkbox('useEmail', false, 'Let ' + email + ' sign in to this account', 'Only once the business has confirmed this email is theirs');
        const emailNote = el('p', { class: 'muted small', 'data-testid': 'link-email-note' });
        const showEmail = () => {
          const a = accounts.find(x => x.id === pick.value) || {}, cur = String(a.email || '').trim().toLowerCase();
          useEmail.hidden = !a.id || !email || cur === email;
          emailNote.textContent = !a.id || !email ? '' : !cur ? 'The account has no email, so nobody can sign in to it yet.' : cur === email ? 'The account already signs in with ' + email + '.' : 'The account signs in with ' + cur + '.';
        };
        pick.addEventListener('change', showEmail); showEmail();
        let wantsNew = false;
        const content = [
          el('p', { class: 'muted small' }, [r.name, phone.format(r.phone), email].filter(Boolean).join(' · ')),
          photoStrip(r, files, { testid: 'link-photos', photoTestid: 'link-photo' }),
          field('Business account', pick),
          el('p', { class: 'muted small' }, 'Its orders, rates and invoices stay as they are. The request\'s package photos' + (r.pickupAddress ? ' and collection address (' + r.pickupAddress + ')' : '') + ' are added to it.'),
          emailNote, useEmail,
          opts.offerNew && !strict.length ? el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'link-new-instead',
            on: { click: e => { wantsNew = true; e.currentTarget.closest('dialog').close(''); } } }, 'Open a new account instead') : null,
        ];
        let saved = null;
        const ok = await formDialog({ title: 'Link ' + r.name + ' to an account', content, wide: true, okLabel: 'Approve and link', testid: 'link-dialog',
          onOk: async () => { if (!pick.value) { toast('Choose the business account', 'warn'); return false; } saved = await MDM.store.linkBusinessRequest(r.id, pick.value, { useEmail: !useEmail.hidden && useEmail.querySelector('input').checked, by: actor() }); return true; } });
        if (wantsNew) return 'new';
        if (ok && saved) { toast('Request approved and linked to ' + saved.name); return 'linked'; }
        return null;
      } catch (e) { toast(storeMessage(e), 'danger'); return null; }
    }
    function sameWhat(r, a) {
      const low = s => String(s || '').trim().toLowerCase();
      return r.phone && (a.phone === r.phone || a.landline === r.phone) ? 'number' : r.email && low(a.email) === low(r.email) ? 'email'
        : r.landline && (a.phone === r.landline || a.landline === r.landline) ? 'landline' : 'name';
    }
    // §1.3: look at the package photos, pick the size categories the business sends and agree a fixed rate for each. The business no
    // longer picks a size (24/10/2026), so every size starts ticked at its default rate; untick the ones they do not send.
    async function approve(r, files) {
      try {
        const [settings, accounts] = await Promise.all([MDM.store.settings(), MDM.store.list('business_accounts')]);
        // The business may already have an account: link to it first (a new account would leave its orders on the old one).
        if (MDM.sameBusiness(r, accounts).length && (await link(r, files, { offerNew: true })) !== 'new') return;
        const tiers = MDM.pricing.businessTiers(settings);
        const editor = tierEditor(tiers, { picked: () => true, rate: t => t.rate });
        const notes = textarea('assessment', '', { rows: 2, placeholder: 'Cake boxes about 1 ft, fragile', 'data-testid': 'approve-assessment' });
        const facts = [r.volume ? VOLUMES[r.volume] || r.volume : '', r.pickupFrom === 'boat' ? 'Atoll island, from the ferry or speedboat' : ''].filter(Boolean);
        const content = [
          el('div', { class: 'stack-3' },
            photoStrip(r, files, { large: true, empty: true, testid: 'approve-photos', photoTestid: 'approve-photo' }),
            facts.length || r.notes ? el('div', { class: 'approve-photo__text' },
              facts.length ? el('p', { class: 'muted small' }, facts.join(' · ')) : null,
              r.notes ? el('p', { class: 'muted small' }, r.notes) : null) : null),
          el('fieldset', { class: 'tier-fieldset' }, el('legend', { class: 'field__label' }, 'Package sizes and agreed rates'), editor.el),
          field('Assessment', notes, { optional: true, hint: 'Kept on the account' }),
        ];
        let account = null;
        const ok = await formDialog({ title: 'Approve ' + r.name, message: 'Untick the sizes they do not send. Agree a rate for each.', content, wide: true, okLabel: 'Approve and open account',
          onOk: async () => { const rates = editor.read(); if (!rates) return false; account = await MDM.store.approveBusinessRequest(r.id, { rates, notes: notes.value.trim(), by: actor() }); return true; } });
        if (ok && account) toast('Account opened for ' + r.name + ': ' + ratesText(account, settings));
      } catch (e) { toast(storeMessage(e), 'danger'); }
    }
    async function decline(r) {
      const v = await MDM.ui.dialog({ title: 'Decline ' + r.name, danger: true, okLabel: 'Decline request',
        fields: [{ name: 'reason', label: 'Reason', type: 'textarea', required: true, placeholder: 'Outside our delivery area' }] });
      if (!v) return;
      try { await MDM.store.update('business_requests', r.id, { status: 'declined', declineReason: v.reason, declinedAt: nowIso() }); toast('Request from ' + r.name + ' declined'); }
      catch (e) { toast(storeMessage(e), 'danger'); }
    }

    // ---- Account page ----
    const BACK = { href: '#/business?tab=accounts', label: 'Business accounts' };
    function buildAccount() {
      ui.head = pageHead('Business account', null, null, BACK);
      ui.details = el('div', { class: 'rate-table' });
      ui.detailsAction = el('div');
      ui.rates = el('div', { class: 'card' });
      ui.ratesAction = el('div');
      ui.points = el('div', { class: 'card' });
      ui.pointsAction = el('div');
      ui.cod = el('div', { class: 'card' });
      ui.codAction = el('div');
      ui.orders = el('div', { class: 'card' });
      ui.invoices = el('div', { class: 'card' });
      root.replaceChildren(ui.head,
        el('div', { class: 'stack-6' },
          el('section', { 'aria-labelledby': 'acc-details' }, sectionHead('acc-details', 'Account', null, ui.detailsAction), card(null, ui.details)),
          el('section', { 'aria-labelledby': 'acc-rates' }, sectionHead('acc-rates', 'Sizes and agreed rates', null, ui.ratesAction), ui.rates),
          el('div', { class: 'admin-grid' },
            el('section', { 'aria-labelledby': 'acc-points' }, sectionHead('acc-points', 'Collection points', null, ui.pointsAction), ui.points),
            el('section', { 'aria-labelledby': 'acc-cod' }, sectionHead('acc-cod', 'Cash on delivery', 'Any date', ui.codAction), ui.cod)),
          el('section', { 'aria-labelledby': 'acc-orders' }, sectionHead('acc-orders', 'Delivered this week'), ui.orders),
          el('section', { 'aria-labelledby': 'acc-invoices' }, sectionHead('acc-invoices', 'Invoices'), ui.invoices)));
    }
    async function renderAccount() {
      const [account, orders, invoices, settings] = await Promise.all([MDM.store.get('business_accounts', accountId), MDM.store.list('orders'), MDM.store.list('invoices', { where: { accountId } }), MDM.store.settings()]);
      const files = account ? await loadFiles(MDM.requestPhotos(account).map(p => p.fileId).concat(invoices.map(i => i.payment && i.payment.slip && i.payment.slip.fileId))) : {};
      if (!ctx || !ctx.alive) return;
      if (!account) {
        root.replaceChildren(pageHead('Business account', null, null, BACK), card(null, empty('No account with this link.', 'It may have gone with a demo reset.')));
        return;
      }
      const week = thisWeek(), mine = periodOrders(orders, account.id, week), weekText = MDM.periodLabel(week);
      const generate = el('button', { type: 'button', class: 'btn btn--primary', 'data-testid': 'business-generate-invoice', on: { click: () => generateInvoice(account, orders, invoices) } }, icon('receipt'), 'Generate invoice');
      const allOrders = el('a', { class: 'btn btn--secondary', href: '#/orders?account=' + encodeURIComponent(account.id), 'data-testid': 'business-all-orders' }, 'Order history');
      const bulk = canView('bulk') ? el('a', { class: 'btn btn--secondary', href: '#/bulk?account=' + encodeURIComponent(account.id), 'data-testid': 'business-bulk' }, 'Bulk orders') : null;
      const head = pageHead(account.name, 'Since ' + fmtDate(account.approvedAt || account.createdAt, { dateOnly: true }) + ' · pays after delivery or by the 14th and 28th' + (account.priorityAllowed ? ' · may request priority' : ''), [allOrders, bulk, generate].filter(Boolean), BACK);
      ui.head.replaceWith(head); ui.head = head;
      renderRates(account, settings, files);
      renderPoints(account);
      renderCod(account, orders);
      const l = phone.links(account.phone);
      ui.detailsAction.replaceChildren(el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'business-edit-account', on: { click: () => editAccount(account) } }, icon('edit'), 'Edit details'));
      fill(ui.details,
        rateRow('Contact person', wrapValue(account.contactName || '')),
        rateRow('Mobile', el('a', { href: l ? l.tel : null }, phone.format(account.phone)), { mono: true }),
        account.landline ? rateRow('Landline', phone.format(account.landline), { mono: true }) : null,
        rateRow('Email', account.email ? wrapValue(el('a', { href: 'mailto:' + account.email }, account.email)) : ''),
        account.tin ? rateRow('TIN', account.tin, { mono: true }) : null,
        rateRow('Island', account.pickupFrom === 'boat' ? 'Atoll island, from the ferry or speedboat' : MDM.geo.zoneLabel(account.zone)),
        rateRow('Pickup address', wrapValue(account.pickupAddress || '')),
        rateRow('Pickup window', WINDOWS[account.pickupWindow] || account.pickupWindow || ''),
        rateRow('Status', badge({ approved: { label: 'Approved', kind: 'ok' }, paused: { label: 'Paused', kind: 'neutral' } }, account.status)),
        rateRow('Invoice terms', 'Due on the 14th and 28th' + (Number(settings.gstPercent) > 0 ? ' · GST ' + settings.gstPercent + '%' : '')),
        // What the business has to pay now (20/11/2026): deliveries whose charges are finalised and not paid; and what waits to be finalised.
        (() => {
          const own = orders.filter(o => o.accountId === account.id && (o.payment || {}).method === 'invoice');
          const due = own.filter(o => ['requested', 'received'].indexOf(o.payment.status) >= 0 && MDM.completedAt(o)), open = own.filter(MDM.toFinalise);
          const next = due.map(o => o.payment.dueAt).filter(Boolean).sort()[0];
          return [rateRow('Amount due', el('span', { 'data-testid': 'business-due' }, el('span', { class: 'mono' }, money(orderTotal(due))),
            el('small', null, [plural(due.length, 'delivery', 'deliveries'), next ? 'due ' + fmtDate(next, { dateOnly: true }) : '', open.length ? plural(open.length, 'delivery', 'deliveries') + ' to finalise' : ''].filter(Boolean).join(' · ')))),
            // A business with many deliveries a day: all that are done are finalised in one go, instead of one card at a time.
            open.length ? rateRow('To finalise', el('span', null, el('span', { class: 'mono' }, money(orderTotal(open))), ' ',
              el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'business-finalise-all', on: { click: () => finaliseAll(account, open) } }, 'Finalise ' + plural(open.length, 'delivery', 'deliveries')))) : null];
        })());
      // This billing week's delivered orders (Sunday to Saturday)
      if (!mine.length) ui.orders.replaceChildren(empty('Nothing delivered this week yet.', weekText));
      else {
        const sorted = mine.slice().sort((a, b) => deliveredAt(b) < deliveredAt(a) ? -1 : 1);
        const cols = [
          { label: 'Order', primary: true, render: o => el('button', { type: 'button', class: 'mono', on: { click: () => openOrder(o.id) } }, o.code) },
          { label: 'Delivered', nowrap: true, render: o => fmtDate(deliveredAt(o)) },
          { label: 'Recipients', render: o => el('span', { class: 'table__address', title: recipients(o) }, recipients(o)) },
          { label: 'Packages', num: true, render: o => String((o.packages || []).length) },
          { label: 'Amount', num: true, render: o => money(o.totals.total) },
        ];
        ui.orders.replaceChildren(table(cols, sorted.map(o => ({ data: o, attrs: { class: 'is-clickable', 'data-testid': 'business-order-row', 'data-order-id': o.id, 'data-status': o.status, on: { click: e => { if (e.target.closest('button, a')) return; openOrder(o.id); } } } })), { testid: 'business-orders' }),
          el('div', { class: 'pagination' }, el('span', null, plural(packageCount(mine), 'package') + ' delivered, ' + weekText), el('span', { class: 'mono' }, money(orderTotal(mine)))));
      }
      // Invoices
      if (!invoices.length) ui.invoices.replaceChildren(empty('No invoices yet.', 'Generate one for a week, or for everything not paid so far. Due on the 14th and 28th.'));
      else {
        const cols = [
          { label: 'Number', primary: true, render: i => el('span', { class: 'mono nowrap' }, i.number) },
          { label: 'Period', nowrap: true, render: i => MDM.periodLabel(i) },
          { label: 'Total', num: true, render: i => money(i.total) },
          { label: 'Status', primary: true, render: i => badge(INVOICE_STATUS, MDM.invoiceState(i)) },
          { label: 'Issued', nowrap: true, render: i => fmtDate(i.issuedAt, { dateOnly: true }) },
          { label: 'Due', nowrap: true, render: i => i.status === 'paid' ? 'Paid ' + fmtDate(i.paidAt, { dateOnly: true }) : fmtDate(i.dueAt, { dateOnly: true }) },
          { label: 'Actions', actions: true, render: i => invoiceActions(i, account, files) },
        ];
        ui.invoices.replaceChildren(table(cols, invoices.map(i => ({ data: i, attrs: { 'data-testid': 'business-invoice-row', 'data-invoice-id': i.id, 'data-status': MDM.invoiceState(i) } })), { testid: 'business-invoices' }));
      }
    }
    // Package photos + assessment and the agreed rate per size category, with "Edit rates" (MDM.store.setBusinessRates).
    function renderRates(account, settings, files) {
      const photos = MDM.requestPhotos(account);
      const tiers = MDM.pricing.accountTiers(account, settings);
      const agreed = account.rates && Object.keys(account.rates).length;
      ui.ratesAction.replaceChildren(el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'business-edit-rates', on: { click: () => editRates(account, settings) } }, 'Edit rates'));
      const notes = account.rateNotes || {}, sizeName = v => (MDM.pricing.businessTiers(settings).find(t => t.value === v) || {}).label || '';
      const rows = el('div', { class: 'rate-table', 'data-testid': 'business-rates' },
        tiers.map(t => el('div', { class: 'rate-table__row', 'data-tier': t.value },
          el('div', { class: 'rate-table__label' }, t.label, notes[t.value] ? el('small', { 'data-testid': 'business-rate-note-' + t.value }, notes[t.value]) : null),
          el('div', { class: 'rate-table__value mono', 'data-testid': 'business-rate-' + t.value }, money(t.rate)))),
        agreed ? null : el('p', { class: 'muted small' }, 'No agreed sizes yet: default rates apply.'));
      // The business's packages (20/11/2026): each photo with the size it is and its note; the business adds more in its portal, and
      // so can the office here.
      const caption = ph => [sizeName(ph.tier), ph.note].filter(Boolean).join(' · ');
      const gallery = el('div', { class: 'account-packages', 'data-testid': 'business-packages' }, photos.map((ph, i) => el('figure', { class: 'account-packages__item', 'data-testid': 'business-package', 'data-tier': ph.tier || '' },
        photoThumb(files[ph.fileId], 'Package photo ' + (i + 1) + ' from ' + account.name + (caption(ph) ? ': ' + caption(ph) : ''), { testid: 'business-package-photo' }),
        el('figcaption', null, caption(ph) || 'No size or note', photos.length > 1 ? el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'business-package-remove', 'aria-label': 'Remove package photo ' + (i + 1),
          on: { click: () => removePackage(account, ph) } }, 'Remove') : null))));
      ui.rates.replaceChildren(el('div', { class: 'card__body account-rates' },
        el('div', { class: 'stack-4' },
          photos.length ? gallery : photoThumb(null, 'Typical package from ' + account.name, { large: true, testid: 'business-package-photo' }),
          el('div', null, el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'business-package-add', on: { click: () => addPackagePhoto(account, settings) } }, icon('plus'), 'Add package photo')),
          el('div', { class: 'account-rates__assess' }, el('div', { class: 'field__label' }, 'Assessment'), el('p', { 'data-testid': 'business-assessment' }, account.assessment || 'No assessment yet.'))),
        rows));
    }
    async function addPackagePhoto(account, settings) {
      const v = await MDM.ui.dialog({ title: 'Package photo for ' + account.name, message: 'A package type this business sends: its photo, the size it counts as, and a note.', okLabel: 'Add photo',
        fields: [{ name: 'photo', label: 'Photo', type: 'file', accept: 'image/*', required: true, requiredMessage: 'Choose a photo of the package' },
          { name: 'tier', label: 'Size', type: 'select', required: false, options: [{ value: '', label: 'Not decided' }].concat(MDM.pricing.businessTiers(settings).map(t => ({ value: t.value, label: t.label }))), value: '' },
          { name: 'note', label: 'Note', type: 'text', required: false, placeholder: 'Gift boxes, 30 cm' }] });
      if (!v) return;
      try {
        const img = await MDM.ui.imageToJpeg(v.photo, { maxEdge: 1200, quality: 0.8 });
        const f = await MDM.store.insert('files', { kind: 'business_package', orderId: null, name: v.photo.name || 'package.jpg', type: img.type, size: img.size, width: img.width, height: img.height, dataUrl: img.dataUrl, note: v.note || '', at: nowIso() });
        await MDM.store.addBusinessPackage(account.id, { fileId: f.id, tier: v.tier || '', note: v.note || '', by: actor() });
        toast('Package photo added');
      } catch (e) { toast(storeMessage(e), 'danger'); }
    }
    async function removePackage(account, ph) {
      const ok = await MDM.ui.confirm({ title: 'Remove this package photo', message: 'It goes from ' + account.name + '\'s packages. Orders are not affected.', okLabel: 'Remove', danger: true });
      if (!ok) return;
      try { await MDM.store.removeBusinessPackage(account.id, ph.fileId, { by: actor() }); toast('Package photo removed'); } catch (e) { toast(storeMessage(e), 'danger'); }
    }
    // Name, contacts and the sign-in email (client, 01/11/2026: "later we give login access to their desired email").
    async function editAccount(account) {
      const v = await MDM.ui.dialog({ title: 'Edit ' + account.name, okLabel: 'Save details', fields: [
        { name: 'name', label: 'Business name', type: 'text', required: true, value: account.name },
        { name: 'contactName', label: 'Contact person', type: 'text', required: true, value: account.contactName },
        { name: 'phone', label: 'Mobile', type: 'tel', required: true, landline: true, value: phone.format(account.phone), hint: 'Whoever signs in with this number gets the account.' },
        { name: 'email', label: 'Email for signing in', type: 'email', value: account.email || '', hint: 'Whoever signs in to the business portal with this email gets the account.' },
        { name: 'landline', label: 'Landline', type: 'tel', landline: true, value: account.landline ? phone.format(account.landline) : '' },
        { name: 'tin', label: 'TIN', type: 'text', value: account.tin || '' },
        { name: 'pickupAddress', label: 'Pickup address', type: 'text', value: account.pickupAddress || '' },
        { name: 'zone', label: 'Island or area', type: 'select', options: MDM.geo.zoneOptions(), value: account.zone || 'male' }] });
      if (!v) return;
      try {
        await MDM.store.update('business_accounts', account.id, { name: v.name, contactName: v.contactName, phone: phone.normalize(v.phone) || v.phone, email: String(v.email || '').trim().toLowerCase(),
          landline: phone.normalize(v.landline) || '', tin: v.tin, pickupAddress: v.pickupAddress, zone: v.zone });
        if (String(v.email || '').trim().toLowerCase() !== String(account.email || '').toLowerCase()) await MDM.store.audit('business_email', 'Sign-in email of ' + v.name + ' set to ' + (v.email || 'none'), actor(), { accountId: account.id }).catch(() => {});
        toast('Details saved for ' + v.name);
      } catch (e) { toast(storeMessage(e), 'danger'); }
    }
    async function editRates(account, settings) {
      const tiers = MDM.pricing.businessTiers(settings);
      const has = t => account.rates && account.rates[t.value] != null;
      const editor = tierEditor(tiers, { picked: t => account.rates && Object.keys(account.rates).length ? has(t) : true, rate: t => has(t) ? account.rates[t.value] : t.rate, note: t => (account.rateNotes || {})[t.value] || '' });
      const ok = await formDialog({ title: 'Rates for ' + account.name, message: 'New orders use these rates. Existing orders keep their prices. The description says what each size is for this business; they see it in their portal.', content: editor.el, wide: true, okLabel: 'Save rates',
        onOk: async () => { const rates = editor.read(); if (!rates) return false; await MDM.store.setBusinessRates(account.id, rates, actor(), editor.readNotes()); return true; } });
      if (ok) toast('Rates saved for ' + account.name);
    }
    function renderPoints(account) {
      const points = account.collectionPoints || [];
      ui.pointsAction.replaceChildren(el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'business-point-add', on: { click: () => editPoint(account, null) } }, icon('plus'), 'Add point'));
      if (!points.length) { ui.points.replaceChildren(empty('No collection points yet.', 'Bulk orders use the pickup address.')); return; }
      ui.points.replaceChildren(el('ul', { class: 'list business-points', 'data-testid': 'business-points' }, points.map(p => el('li', { class: 'list__item', 'data-testid': 'business-point', 'data-point-id': p.id },
        el('div', { class: 'list__main' },
          el('div', { class: 'list__title' }, p.label, p.isDefault ? html(MDM.ui.badge('neutral', 'Default')) : null),
          el('div', { class: 'list__meta wrap-anywhere' }, [p.address, MDM.geo.zoneLabel(p.zone), p.landmark].filter(Boolean).join(' · ')),
          el('div', { class: 'list__meta' }, [p.contactName, p.contactPhone ? phone.format(p.contactPhone) : '', p.preferredTime ? 'preferred ' + p.preferredTime : 'any time'].filter(Boolean).join(' · '))),
        el('div', { class: 'list__aside point-actions' },
          el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'business-point-edit', on: { click: () => editPoint(account, p) } }, 'Edit'),
          el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'business-point-remove', on: { click: () => removePoint(account, p) } }, 'Remove'))))));
    }
    async function editPoint(account, p) {
      p = p || {};
      const v = await MDM.ui.dialog({ title: p.id ? 'Edit ' + p.label : 'Add collection point', okLabel: p.id ? 'Save collection point' : 'Add collection point',
        fields: [
          { name: 'label', label: 'Name', type: 'text', required: true, value: p.label || '', placeholder: 'Godown' },
          { name: 'address', label: 'Address', type: 'text', required: true, value: p.address || '' },
          { name: 'zone', label: 'Zone', type: 'select', options: MDM.geo.zoneOptions(), value: p.zone || account.zone || 'male' },
          { name: 'landmark', label: 'Landmark', type: 'text', value: p.landmark || '' },
          { name: 'contactName', label: 'Contact person', type: 'text', value: p.contactName || account.contactName || '' },
          { name: 'contactPhone', label: 'Contact number', type: 'tel', value: p.contactPhone ? phone.format(p.contactPhone) : phone.format(account.phone) },
          { name: 'preferredTime', label: 'Preferred collection time', type: 'time', value: p.preferredTime || '', hint: 'Suggested on new bulk orders' },
          { name: 'isDefault', label: 'Default collection point', type: 'checkbox', value: p.id ? !!p.isDefault : !(account.collectionPoints || []).length }] });
      if (!v) return;
      try {
        await MDM.store.saveCollectionPoint(account.id, { id: p.id, label: v.label, address: v.address, zone: v.zone, landmark: v.landmark, contactName: v.contactName, contactPhone: v.contactPhone ? phone.normalize(v.contactPhone) : '', preferredTime: v.preferredTime, isDefault: v.isDefault });
        await MDM.store.audit('business_updated', (p.id ? 'Updated' : 'Added') + ' collection point ' + v.label + ' for ' + account.name, actor());
        toast(p.id ? 'Collection point saved' : v.label + ' added');
      } catch (e) { toast(storeMessage(e), 'danger'); }
    }
    async function removePoint(account, p) {
      const ok = await MDM.ui.confirm({ title: 'Remove ' + p.label, message: 'Bulk orders already placed keep their address.', okLabel: 'Remove', danger: true });
      if (!ok) return;
      try {
        await MDM.store.removeCollectionPoint(account.id, p.id);
        await MDM.store.audit('business_updated', 'Removed collection point ' + p.label + ' for ' + account.name, actor());
        toast(p.label + ' removed');
      } catch (e) { toast(storeMessage(e), 'danger'); }
    }
    function renderCod(account, orders) {
      const s = codSummary(orders, account.id);
      ui.codAction.replaceChildren(canView('cash') ? el('a', { class: 'btn btn--secondary btn--sm', href: '#/cash?account=' + encodeURIComponent(account.id), 'data-testid': 'business-cash-link' }, 'Cash & COD') : null);
      const line = (key, label, sub) => rateRow(label, el('span', { 'data-testid': 'business-cod-' + key }, money(s[key].amount)), { mono: true, sub: plural(s[key].n, 'order') + (sub ? ' · ' + sub : '') });
      const any = Object.keys(s).some(k => s[k].n);
      ui.cod.replaceChildren(el('div', { class: 'card__body' }, any ? el('div', { class: 'rate-table', 'data-testid': 'business-cod' },
        line('pending', 'To collect', 'with the customer'), line('collected', 'With the driver', 'collected, not handed in'), line('with_office', 'With the office', 'to pay the business'),
        line('remitted', 'Paid to the business'), line('not_collected', 'Not collected', 'cancelled or refused'))
        : empty('No cash on delivery yet.')));
    }
    function recipients(o) {
      const names = (o.packages || []).map(p => p.dropoff && p.dropoff.recipient ? p.dropoff.recipient.name : '').filter(Boolean);
      return names.length ? names.join(', ') : (o.packages || []).map(p => p.description).filter(Boolean).join(', ');
    }
    function invoiceUrl(inv) { return MDM.href('admin/invoice.html?id=' + encodeURIComponent(inv.id)); }
    // An invoice's actions (20/11/2026: slips for invoices, from the business or attached by the office): Open and Send as before;
    // "Verify payment" and "Reject" once a slip is in; "Mark paid" with the transfer's date, its reference and, if we have it, the slip.
    function invoiceActions(inv, account, files) {
      const url = invoiceUrl(inv);
      const text = 'Mr. Delivery Man: invoice ' + inv.number + ' for ' + MDM.periodLabel(inv) + ', ' + money(inv.total) + ', due ' + fmtDate(inv.dueAt, { dateOnly: true }) + '. See it and upload your transfer slip here: ' + url;
      const links = phone.links(account.phone, text);
      const markSent = async () => { if (inv.status === 'draft') { try { await MDM.store.update('invoices', inv.id, { status: 'sent', sentAt: nowIso() }); } catch (e) { /* the link still opens */ } } };
      const slip = inv.payment && inv.payment.slip ? (files || {})[inv.payment.slip.fileId] : null, state = MDM.invoiceState(inv);
      return actionsRow(
        slip ? photoThumb(slip, 'Transfer slip for ' + inv.number, { testid: 'invoice-slip' }) : null,
        el('a', { class: 'btn btn--secondary btn--sm', href: url, target: '_blank', rel: 'noopener', 'data-testid': 'invoice-open' }, 'Open'),
        state === 'received' ? el('button', { type: 'button', class: 'btn btn--primary btn--sm', 'data-testid': 'invoice-verify', on: { click: () => verifyInvoice(inv) } }, 'Verify payment') : null,
        state === 'received' ? el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'invoice-reject', on: { click: () => rejectInvoice(inv) } }, 'Reject') : null,
        state !== 'paid' && state !== 'received' ? el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'invoice-mark-paid', on: { click: () => markPaid(inv) } }, 'Mark paid') : null,
        links && inv.status !== 'paid' ? el('a', { class: 'btn btn--ghost btn--sm', href: links.wa, target: '_blank', rel: 'noopener', title: 'Send on WhatsApp to ' + phone.format(account.phone), 'data-testid': 'invoice-send', on: { click: markSent } }, 'Send') : null);
    }
    async function verifyInvoice(inv) {
      const pay = inv.payment || {};
      const v = await MDM.ui.dialog({ title: 'Verify the payment of ' + inv.number, message: 'Declared ' + money(pay.paidAmount != null ? pay.paidAmount : inv.total) + (pay.reference ? ', reference ' + pay.reference : '') + '. Every delivery on the invoice is marked paid with it.', okLabel: 'Verify payment',
        fields: [{ name: 'received', label: 'The amount is in our account', type: 'checkbox', value: false, hint: 'Check the bank statement first', validate: val => val ? null : 'Tick this once you have checked the statement' }] });
      if (!v) return;
      try { await MDM.store.markInvoicePaid(inv.id, { reference: pay.reference || '', by: MDM.admin.by() }); toast(inv.number + ' paid, its deliveries too'); }
      catch (e) { toast(storeMessage(e), 'danger'); }
    }
    // "Finalise N deliveries": the charges of every delivery of the business that is done (delivered, or returned to it) become
    // final and due on the next 14th or 28th, as "Finalise charges" does on one order.
    async function finaliseAll(account, open) {
      const ok = await MDM.ui.confirm({ title: 'Finalise ' + plural(open.length, 'delivery', 'deliveries') + ' of ' + account.name,
        message: 'Check naalu and other charges first: ' + money(orderTotal(open)) + ' becomes due on ' + fmtDate(MDM.dueDate(new Date().toISOString()), { dateOnly: true }) + ', and the business can pay each delivery from its portal.', okLabel: 'Finalise charges' });
      if (!ok) return;
      let done = 0;
      try { for (const o of open) { await MDM.store.requestPayment(o.id, { by: MDM.admin.by() }); done++; } toast(plural(done, 'delivery', 'deliveries') + ' finalised'); }
      catch (e) { toast((done ? plural(done, 'delivery', 'deliveries') + ' finalised, then: ' : '') + storeMessage(e), 'danger'); }
    }
    async function rejectInvoice(inv) {
      const v = await MDM.ui.dialog({ title: 'Reject the slip for ' + inv.number, message: 'The business sees the reason on the invoice and uploads another slip.', okLabel: 'Reject slip', danger: true,
        fields: [{ name: 'reason', label: 'Reason', type: 'text', required: true, placeholder: 'The amount does not match' }] });
      if (!v) return;
      try { await MDM.store.rejectInvoicePayment(inv.id, { reason: v.reason, by: MDM.admin.by() }); toast('Slip rejected', 'warn'); }
      catch (e) { toast(storeMessage(e), 'danger'); }
    }
    // Weekly billing: pick one of the last 8 billing weeks (Sunday to Saturday) with deliveries for this account. The newest finished
    // week with no invoice yet is chosen for you; the current week (still running) only when every finished one is invoiced.
    // Since 20/11/2026 an invoice lists what is not paid yet (deliveries, and returned packages at one delivery charge), is due on
    // the next 14th or 28th, and "Everything not paid so far" makes one for all of it, whatever the week.
    async function generateInvoice(account, orders, invoices) {
      const start = MDM.billingWeek(new Date()).from.split('-').map(Number);
      const covering = w => invoices.find(i => { const p = MDM.invoicePeriod(i); return p && p.from <= w.from && p.to >= w.to; }) || null;
      const weeks = [];
      for (let i = 0; i < 8; i++) {
        const w = MDM.billingWeek(new Date(start[0], start[1] - 1, start[2] - 7 * i));
        const list = billable(orders, account.id, w);
        if (list.length) weeks.push({ w, list, existing: covering(w) });
      }
      // Everything done and not paid, on no invoice yet.
      const onInvoice = {}; invoices.forEach(i => (i.lines || []).forEach(l => { if (l.orderCode) onInvoice[l.orderCode] = true; }));
      const rest = orders.filter(o => o.accountId === account.id && MDM.completedAt(o) && ['paid', 'refunded'].indexOf((o.payment || {}).status) < 0 && !onInvoice[o.code]);
      if (!weeks.length && !rest.length) { toast('Nothing delivered and unpaid in the last 8 weeks to invoice', 'warn'); return; }
      const today = MDM.localDayKey(new Date());
      const pick = weeks.find(x => !x.existing && x.w.to < today) || weeks.find(x => !x.existing) || weeks[0] || null;
      const days = rest.map(o => MDM.localDayKey(MDM.completedAt(o))).sort();
      const all = rest.length ? { w: { from: days[0], to: today }, list: rest, existing: null } : null;
      const v = await MDM.ui.dialog({ title: 'Invoice ' + account.name, message: 'What was delivered (or returned to them) and is not paid yet. Due on the next 14th or 28th. Weeks run Sunday to Saturday.', okLabel: 'Generate invoice',
        fields: [{ name: 'week', label: 'Invoice for', type: 'select', required: true, value: pick ? pick.w.from : 'all',
          options: (all ? [{ value: 'all', label: 'Everything not paid so far · ' + plural(packageCount(all.list), 'package') + ' · ' + money(orderTotal(all.list)) }] : []).concat(
            weeks.map(x => ({ value: x.w.from, label: MDM.periodLabel(x.w, { year: false }) + (x.w.to >= today ? ' (so far)' : '') + ' · ' + plural(packageCount(x.list), 'package') + ' · ' + money(orderTotal(x.list)) + (x.existing ? ' · invoiced' : '') }))) }] });
      if (!v) return;
      const chosen = v.week === 'all' && all ? all : weeks.find(x => x.w.from === v.week) || pick;
      if (chosen.existing) {
        const ok = await MDM.ui.confirm({ title: 'Invoice already exists', message: chosen.existing.number + ' already covers ' + MDM.periodLabel(chosen.w) + '. Create another one for the same week?', okLabel: 'Create invoice' });
        if (!ok) return;
      }
      try {
        // "Everything not paid so far" leaves out what another invoice already lists, so no delivery is billed twice.
        const inv = await MDM.store.createInvoice(account.id, chosen.w, Object.assign({ by: MDM.admin.by() }, chosen === all ? { except: Object.keys(onInvoice) } : {}));
        toast('Invoice ' + inv.number + ' for ' + MDM.periodLabel(inv, { year: false }) + ' created, ' + money(inv.total) + ' due ' + fmtDate(inv.dueAt, { dateOnly: true }));
      } catch (e) { toast(storeMessage(e), 'danger'); }
    }
    async function markPaid(inv) {
      const v = await MDM.ui.dialog({ title: 'Mark ' + inv.number + ' as paid', message: money(inv.total) + ' received by bank transfer. Every delivery on the invoice is marked paid with it.', okLabel: 'Mark paid',
        fields: [{ name: 'paidAt', label: 'Date received', type: 'date', required: true, value: MDM.ui.dayKey(new Date()) }, { name: 'reference', label: 'Transfer reference', type: 'text', placeholder: 'FAVARA 2291' },
          { name: 'slip', label: 'Transfer slip', type: 'file', accept: 'image/*,application/pdf', required: false, hint: 'If the business sent it to you' }] });
      if (!v) return;
      const d = new Date(v.paidAt + 'T12:00:00');
      try {
        const slip = v.slip ? await MDM.storeSlip(v.slip) : null;
        await MDM.store.markInvoicePaid(inv.id, Object.assign({ paidAt: isNaN(d) ? nowIso() : d.toISOString(), reference: v.reference || '', by: MDM.admin.by() }, slip ? { slip } : {}));
        toast(inv.number + ' marked as paid, its deliveries too');
      } catch (e) { toast(storeMessage(e), 'danger'); }
    }
    return { title: 'Business', mount, unmount };
  })();

  // ==== #/rates ================================================================================================================
  MDM.admin.views.rates = (function () {
    let ctx = null, root = null, form = null, dirty = false, tierList = null, tierRows = [], accounts = [], slot = null, bankCount = 4, courierList = null, courierRows = [], places = null;
    const BANK_ROWS = 4;
    const SECTIONS = [{ id: 'rates-sizes', label: 'Package rates' }, { id: 'rates-fees', label: 'Fees' }, { id: 'rates-tiers', label: 'Business sizes' }, { id: 'rates-rules', label: 'Rules' },
      { id: 'rates-size-guide', label: 'Size guide' }, { id: 'rates-ops', label: 'Operations' }, { id: 'rates-couriers', label: 'Couriers' }, { id: 'rates-places', label: 'Jetties and post' }, { id: 'rates-banks', label: 'Bank accounts' }, { id: 'rates-terms', label: 'Terms and invoicing' }];
    async function mount(host) {
      ctx = context(); root = host; dirty = false;
      slot = el('div', { class: 'settings-main' }, el('div', { class: 'skeleton', style: 'height: 96px' }));
      root.replaceChildren(pageHead('Rates'), el('div', { class: 'settings-layout' }, sectionIndex(ctx, SECTIONS), slot));
      ctx.sub('settings', () => { if (!dirty) ctx.schedule(render); });
      ctx.sub('business_accounts', () => { if (!dirty) ctx.schedule(render); });
      ctx.sub('*', m => { if (m && m.op === 'reset') { dirty = false; ctx.schedule(render); } });
      await render();
    }
    function unmount() { if (ctx) ctx.dispose(); ctx = null; root = null; form = null; tierList = null; tierRows = []; courierList = null; courierRows = []; places = null; slot = null; }
    const grid = (s) => {
      const sizes = s.rates.sizes;
      const cell = (size, side) => numInput('sizes.' + size + '.' + side, sizes[size][side], { 'aria-label': MDM.pricing.sizeLabel(size) + ', ' + (side === 'same' ? 'within one island' : 'crossing the bridge'), 'data-testid': 'rates-size-' + size + '-' + side });
      return el('div', { class: 'rates-grid', role: 'group', 'aria-label': 'Package rates in MVR' },
        el('div', { class: 'rates-grid__head' }, 'Size'), el('div', { class: 'rates-grid__head' }, 'Same island'), el('div', { class: 'rates-grid__head' }, 'Across the bridge'),
        ['bag', 'box', 'xl'].map(size => [el('div', { class: 'rates-grid__label' }, MDM.pricing.sizeLabel(size)), cell(size, 'same'), cell(size, 'cross')]));
    };
    // §4: the website shows each size as a range (MVR 35–45, MVR 45–60, MVR 60++), worked out from the two figures above as you type.
    function rangesPreview() {
      const box = el('div', { class: 'rate-table rates-ranges', 'data-testid': 'rates-ranges' });
      function update() {
        if (!form) return;
        const sizes = {};
        ['bag', 'box', 'xl'].forEach(size => { sizes[size] = { same: Number(form.elements['sizes.' + size + '.same'].value) || 0, cross: Number(form.elements['sizes.' + size + '.cross'].value) || 0 }; });
        const st = { rates: { sizes } };
        fill(box, el('div', { class: 'rate-table__row rate-table__row--head' }, el('div', null, 'Shown on the website'), el('div', null)),
          ['bag', 'box', 'xl'].map(size => el('div', { class: 'rate-table__row' }, el('div', { class: 'rate-table__label' }, size === 'xl' ? 'XL-size package' : MDM.pricing.sizeLabel(size)),
            el('div', { class: 'rate-table__value mono', 'data-testid': 'rates-range-' + size }, MDM.pricing.rangeLabel(size, st)))));
      }
      return { el: box, update };
    }
    // Business size categories (§1.3, §5.2): label, hint, matching size, default rate and the top of the range the business page shows
    // ("from MVR 40–45", rateTo, 24/10/2026). Edited in place; saved with the rest of the form.
    function tierBlock(t, i) {
      const id = 'tier-' + (++fieldSeq);
      const sizeSel = select('tierSize', t.size || 'bag', [{ value: 'bag', label: 'Bag' }, { value: 'box', label: 'Box' }, { value: 'xl', label: 'XL' }], { id: id + '-size', 'data-testid': 'tier-size' });
      const row = { value: t.value || null, label: input('tierLabel', t.label, { id: id + '-label', 'data-testid': 'tier-label', placeholder: 'Medium' }), size: sizeSel,
        rate: numInput('tierRate', t.rate, { id: id + '-rate', 'data-testid': 'tier-default-rate', min: '1' }), rateTo: numInput('tierRateTo', t.rateTo == null ? '' : t.rateTo, { id: id + '-rate-to', 'data-testid': 'tier-rate-to', min: '1', placeholder: 'No range' }),
        hint: input('tierHint', t.hint, { id: id + '-hint', 'data-testid': 'tier-hint', placeholder: 'A box up to about 2 ft' }) };
      const users = row.value ? accounts.filter(a => a.rates && a.rates[row.value] != null) : [];
      row.el = el('div', { class: 'tier-block', 'data-testid': 'rates-tier', 'data-tier': row.value || 'new' },
        el('div', { class: 'tier-block__head' }, el('span', { class: 'tier-block__title' }, 'Size category ' + (i + 1)),
          users.length ? el('span', { class: 'muted small' }, 'Agreed with ' + users.map(a => a.name).join(', ')) : null,
          el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'tier-remove', 'aria-label': 'Remove size category ' + (i + 1), on: { click: () => removeTier(row) } }, 'Remove')),
        el('div', { class: 'grid-2' }, field('Name', row.label), field('Matching size', row.size)),
        el('div', { class: 'grid-2' }, field('From, MVR', row.rate), field('Up to, MVR', row.rateTo, { optional: true })),
        field('Description', row.hint, { optional: true }));
      row.users = users;
      return row;
    }
    function drawTiers() { tierList.replaceChildren(...tierRows.map(r => r.el)); }
    function renumber() { tierRows = tierRows.map((r, i) => { const keep = { value: r.value, label: r.label.value, size: r.size.value, rate: r.rate.value, rateTo: r.rateTo.value, hint: r.hint.value }; return tierBlock(keep, i); }); drawTiers(); }
    async function removeTier(row) {
      if (row.users.length) { toast('Agreed with ' + row.users.map(a => a.name).join(', ') + '. Change their rates on the business account first.', 'warn'); return; }
      if (tierRows.length <= 1) { toast('Keep at least one size category', 'warn'); return; }
      tierRows = tierRows.filter(r => r !== row); dirty = true; renumber();
    }
    function addTier() { tierRows.push(tierBlock({ label: '', size: 'box', rate: '', rateTo: '', hint: '' }, tierRows.length)); dirty = true; drawTiers(); tierRows[tierRows.length - 1].label.focus(); }
    function readTiers() {
      let bad = null; const used = new Set();
      const out = tierRows.map(r => {
        const lbl = r.label.value.trim(), rate = String(r.rate.value || '').trim(), to = String(r.rateTo.value || '').trim();
        MDM.ui.setError(r.label.closest('.field'), null); MDM.ui.setError(r.rate.closest('.field'), null); MDM.ui.setError(r.rateTo.closest('.field'), null);
        if (!lbl) { MDM.ui.setError(r.label.closest('.field'), 'Enter a name'); bad = bad || r.label; }
        else if (used.has(lbl.toLowerCase())) { MDM.ui.setError(r.label.closest('.field'), 'Two categories have this name'); bad = bad || r.label; }
        used.add(lbl.toLowerCase());
        if (!/^\d+$/.test(rate) || Number(rate) < 1) { MDM.ui.setError(r.rate.closest('.field'), 'Enter a whole number above 0'); bad = bad || r.rate; }
        else if (to && (!/^\d+$/.test(to) || Number(to) <= Number(rate))) { MDM.ui.setError(r.rateTo.closest('.field'), 'Enter a whole number above the from rate, or leave it empty'); bad = bad || r.rateTo; }
        return { value: r.value, label: lbl, hint: r.hint.value.trim(), size: r.size.value, rate: Number(rate), rateTo: to ? Number(to) : null };
      });
      if (bad) return { bad };
      const keys = new Set(out.filter(t => t.value).map(t => t.value));
      out.forEach(t => {
        if (t.value) return;
        const base = (t.label.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'size').slice(0, 16);
        let key = base, n = 2; while (keys.has(key)) key = base + '_' + (n++);
        keys.add(key); t.value = key;
      });
      return { tiers: out };
    }
    // Couriers (round 4, 26/10/2026): each is listed on its own under Postal & courier collection on the request form, in this order.
    // The office address is where the driver collects; empty, the order says "<name> office, Malé".
    function courierRow(c) {
      const id = 'courier-' + (++fieldSeq);
      const zones = MDM.geo.zoneOptions().filter(z => z.value !== 'airport');
      const row = { name: input('courierName', c.name, { id: id + '-name', 'data-testid': 'courier-name', placeholder: 'FedEx', maxlength: '40' }),
        address: input('courierAddress', c.address, { id: id + '-address', 'data-testid': 'courier-address', placeholder: 'Building name, street', maxlength: '120' }),
        zone: select('courierZone', c.zone || 'male', zones, { id: id + '-zone', 'data-testid': 'courier-zone' }) };
      row.el = el('div', { class: 'courier-row', 'data-testid': 'rates-courier' },
        el('div', { class: 'grid-3' }, field('Courier', row.name), field('Office address', row.address, { optional: true }), field('Area', row.zone)),
        el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'courier-remove', on: { click: () => { courierRows = courierRows.filter(r => r !== row); dirty = true; drawCouriers(); } } }, 'Remove', el('span', { class: 'sr-only' }, ' courier')));
      return row;
    }
    function drawCouriers() { courierList.replaceChildren(...courierRows.map(r => r.el)); }
    function addCourier() {
      if (courierRows.length >= MDM.MAX_COURIERS) { toast('Up to ' + MDM.MAX_COURIERS + ' couriers', 'warn'); return; }
      courierRows.push(courierRow({ name: '', address: '', zone: 'male' })); dirty = true; drawCouriers(); courierRows[courierRows.length - 1].name.focus();
    }
    function readCouriers() {
      let bad = null; const used = new Set(), out = [];
      courierRows.forEach(r => {
        const name = r.name.value.trim(), address = r.address.value.trim();
        MDM.ui.setError(r.name.closest('.field'), null);
        if (!name && !address) return;   // an empty row is dropped
        if (!name) { MDM.ui.setError(r.name.closest('.field'), 'Enter the courier name'); bad = bad || r.name; return; }
        if (used.has(name.toLowerCase()) || name.toLowerCase() === MDM.OTHER_COURIER.toLowerCase()) { MDM.ui.setError(r.name.closest('.field'), 'This courier is listed already'); bad = bad || r.name; return; }
        used.add(name.toLowerCase());
        out.push({ name, address, zone: r.zone.value || 'male' });
      });
      return bad ? { bad } : { couriers: out };
    }
    // Jetties and post (client, 05/11/2026: the office keeps the postal collection addresses and the jetties up to date). Three lists of
    // { value, label, zone } and an address per postal carrier, saved as settings.ops.jetties, .pikpost, .postOffices and
    // .carrierAddresses; MDM.applyPlaces (store.js) puts them on every page. A list left as built in is saved empty, so it keeps
    // following the built-in one; "Not sure" and the Maldivian Cargo counter are not in the list and always stay.
    const PLACE_LISTS = [
      { key: 'jetties', title: 'Jetties and harbours', item: 'jetty', prefix: 'jetty', placeholder: 'Malé North Harbour' },
      { key: 'pikpost', title: 'Pikpost lockers', item: 'locker', prefix: 'pik', placeholder: 'Velaanaage' },
      { key: 'postOffices', title: 'Post offices', item: 'post office', prefix: 'post', placeholder: 'Post Office, 7th floor (Malé)' }];
    const placeKey = p => ({ jetties: 'jetties', pikpost: 'pikpost', postOffices: 'post' }[p]);
    const slim = list => list.map(x => ({ value: x.value, label: x.label, zone: x.zone || 'male' }));
    // The built-in jetties: geo.js keeps them to itself, so the list is put back for a moment and the saved one applied again.
    function builtInPlaces(s) {
      MDM.geo.setJetties(null);
      const jetties = slim(MDM.geo.jetties().filter(j => !j.unsure && !j.cargo));
      MDM.applyPlaces(s);
      return { jetties, pikpost: slim(MDM.DEFAULT_PIKPOST), postOffices: slim(MDM.DEFAULT_POST_OFFICES) };
    }
    function placeRow(list, x) {
      const id = 'place-' + (++fieldSeq);
      const zones = MDM.geo.zoneOptions().filter(z => z.value !== 'airport' && z.value !== 'other');
      const row = { value: x.value || null, name: input('placeName', x.label, { id: id + '-name', 'data-testid': 'place-name', placeholder: list.placeholder, maxlength: '80' }),
        zone: select('placeZone', zones.some(z => z.value === x.zone) ? x.zone : 'male', zones, { id: id + '-zone', 'data-testid': 'place-zone' }) };
      row.el = el('div', { class: 'courier-row place-row', 'data-testid': 'places-row', 'data-value': row.value || 'new' },
        el('div', { class: 'grid-2' }, field(list.item.charAt(0).toUpperCase() + list.item.slice(1), row.name), field('Area', row.zone)),
        el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'places-remove', on: { click: () => { places.rows[list.key] = places.rows[list.key].filter(r => r !== row); dirty = true; drawPlaces(list.key); } } }, 'Remove', el('span', { class: 'sr-only' }, ' ' + list.item)));
      return row;
    }
    function drawPlaces(key) { places.lists[key].replaceChildren(...places.rows[key].map(r => r.el)); }
    function addPlace(list) {
      if (places.rows[list.key].length >= MDM.MAX_PLACES) { toast('Up to ' + MDM.MAX_PLACES + ' in a list', 'warn'); return; }
      places.rows[list.key].push(placeRow(list, { label: '', zone: 'male' })); dirty = true; drawPlaces(list.key);
      places.rows[list.key][places.rows[list.key].length - 1].name.focus();
    }
    function resetPlaces(list) { places.rows[list.key] = places.builtIn[list.key].map(x => placeRow(list, x)); dirty = true; drawPlaces(list.key); toast(list.title + ': built-in list back, save to keep it'); }
    function placesBlock(s) {
      places = { builtIn: builtInPlaces(s), rows: {}, lists: {}, carriers: {} };
      const current = { jetties: slim(MDM.geo.jetties().filter(j => !j.unsure && !j.cargo)), pikpost: slim(MDM.PIKPOST_LOCATIONS), postOffices: slim(MDM.POST_OFFICES) };
      const addr = ((s.ops || {}).carrierAddresses) || {};
      const lists = PLACE_LISTS.map(list => {
        places.rows[list.key] = current[list.key].map(x => placeRow(list, x));
        places.lists[list.key] = el('div', { class: 'courier-list', 'data-testid': 'places-' + placeKey(list.key) });
        return el('div', { class: 'stack-3 places-group' }, el('h3', { class: 'places-group__title' }, list.title),
          places.lists[list.key],
          el('div', { class: 'row row--wrap' },
            el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'places-add-' + placeKey(list.key), on: { click: () => addPlace(list) } }, icon('plus'), 'Add ' + list.item),
            el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'places-reset-' + placeKey(list.key), on: { click: () => resetPlaces(list) } }, 'Reset to the built-in list')));
      });
      // Where the driver collects from each postal carrier; the couriers above keep their own office addresses.
      const carriers = MDM.CARRIERS.filter(c => c.value !== 'courier').map(c => {
        places.carriers[c.value] = input('carrier.' + c.value, addr[c.value] || '', { 'data-testid': 'places-carrier-' + c.value, placeholder: MDM.DEFAULT_CARRIER_ADDRESSES[c.value] || '', maxlength: '120' });
        return field(c.label, places.carriers[c.value], { optional: true });
      });
      // Where a parcel's owner sends both sides of the ID card when the post office gave no collection code (client, 20/11/2026: two
      // numbers for now). Shown on the request form and on the order's tracking page.
      places.postContacts = input('postContacts', ((s.ops || {}).postContacts || []).map(x => phone.format(x)).join(', '), { 'data-testid': 'places-post-contacts', placeholder: '777 1234, 999 1234', maxlength: '120' });
      return lists.concat([el('div', { class: 'stack-3 places-group', 'data-testid': 'places-carriers' }, el('h3', { class: 'places-group__title' }, 'Postal collection addresses'),
        el('p', { class: 'form-caption' }, 'Empty: the address shown in grey.'), el('div', { class: 'grid-2' }, carriers)),
        el('div', { class: 'stack-3 places-group' }, el('h3', { class: 'places-group__title' }, 'Post collections numbers'),
          field('Numbers for the owner\'s ID card', places.postContacts, { optional: true, hint: 'A post office parcel without a collection code: the owner sends both sides of the ID card to these. Separate them with commas. Empty: our contact number.' }))]);
    }
    // → { ops: { jetties, pikpost, postOffices, carrierAddresses } } or { bad: the first field to fix }.
    function readPlaces() {
      let bad = null; const ops = { carrierAddresses: {} };
      const fixed = new Set(['unsure', 'maldivian_cargo']);
      PLACE_LISTS.forEach(list => {
        const used = new Set(), keys = new Set(places.rows[list.key].map(r => r.value).filter(Boolean)), out = [];
        places.rows[list.key].forEach(r => {
          const label = r.name.value.trim();
          MDM.ui.setError(r.name.closest('.field'), null);
          if (!label) { if (r.value) { MDM.ui.setError(r.name.closest('.field'), 'Enter a name or remove it'); bad = bad || r.name; } return; }
          if (used.has(label.toLowerCase())) { MDM.ui.setError(r.name.closest('.field'), 'Listed already'); bad = bad || r.name; return; }
          used.add(label.toLowerCase());
          let value = r.value;
          if (!value) {
            const base = list.prefix + '_' + ((label.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'place').slice(0, 24));
            value = base; let n = 2; while (keys.has(value) || fixed.has(value)) value = base + '_' + (n++);
            keys.add(value);
          }
          out.push({ value, label, zone: r.zone.value || 'male' });
        });
        // Still the built-in list: saved empty, so it follows the built-in one.
        const same = out.length === places.builtIn[list.key].length && out.every((x, i) => { const b = places.builtIn[list.key][i]; return b.value === x.value && b.label === x.label && b.zone === x.zone; });
        ops[list.key] = same ? [] : out;
      });
      Object.keys(places.carriers).forEach(k => { const v = places.carriers[k].value.trim(); ops.carrierAddresses[k] = v === MDM.DEFAULT_CARRIER_ADDRESSES[k] ? '' : v; });
      ops.postContacts = [];
      MDM.ui.setError(places.postContacts.closest('.field'), null);
      places.postContacts.value.split(/[,;\n]+/).map(x => x.trim()).filter(Boolean).forEach(x => {
        if (!phone.valid(x, { intl: true })) { MDM.ui.setError(places.postContacts.closest('.field'), 'Enter mobile numbers, separated by commas'); bad = bad || places.postContacts; return; }
        const v = phone.normalize(x) || x; if (ops.postContacts.indexOf(v) < 0) ops.postContacts.push(v);
      });
      return bad ? { bad } : { ops };
    }
    async function render() {
      const [s, accs] = await Promise.all([MDM.store.settings(), MDM.store.list('business_accounts')]);
      if (!ctx || !ctx.alive) return;
      accounts = accs;
      const ranges = rangesPreview();
      tierRows = MDM.pricing.businessTiers(s).map(tierBlock);
      tierList = el('div', { class: 'tier-list', 'data-testid': 'rates-tiers' });
      courierRows = MDM.couriers(s).map(courierRow);
      courierList = el('div', { class: 'courier-list', 'data-testid': 'rates-couriers' });
      const ops = s.ops || {}, hours = ops.hours || {}, banks = (s.banks || []).slice();
      bankCount = Math.max(BANK_ROWS, banks.length);
      while (banks.length < bankCount) banks.push({ id: 'bank' + (banks.length + 1), name: '', accountName: '', accountNo: '' });
      // Same section rhythm as #/settings (SPEC §2.5): <section aria-labelledby> → .section-head (H2 + caption as its desc) → full-width card,
      // with the fields inside capped at the 640px form width by .form-card__body.
      // One <section aria-labelledby> per group: an H2 (with a "To confirm" tag where the figure is an assumption), a short note, one
      // card of fields capped at the 640px form width. One Save for the whole form, in a bar that stays in view.
      const formSection = (id, title, caption, children, tag) => el('section', { class: 'settings-section', 'aria-labelledby': id }, sectionHead(id, [title, tag ? noteTag(tag) : null], caption),
        card(null, el('div', { class: 'card__body' }, el('div', { class: 'form-card__body' }, children))));
      form = el('form', { class: 'form form--wide', novalidate: true, 'data-testid': 'rates-form', on: { submit: save, input: e => { dirty = true; if (e.target && /^sizes\./.test(e.target.name || '')) ranges.update(); } } },
        formSection('rates-sizes', 'Package rates', 'MVR per package. The website shows each size as a range.',
          [grid(s), ranges.el, checkbox('xlQuoted', s.rates.sizes.xl.quoted, 'Quote XL before pickup', 'Website shows "' + MDM.pricing.rangeLabel('xl', s) + '"')], 'To confirm'),
        formSection('rates-fees', 'Fees', null, [
          el('div', { class: 'rates-cargo' }, field('Maldivian Cargo fee, MVR', numInput('cargo', s.rates.cargo), { hint: 'Once per Maldivian Cargo order' })),
          el('div', { class: 'grid-2' }, field('Airport fee, MVR', numInput('airport', s.rates.airport), { hint: 'Per order or package, see Rules' }), field('Shopping fee, % of receipt', numInput('shoppingPct', s.rates.shoppingPct, { max: '100' }))),
          el('div', { class: 'grid-2' }, field('Extra vehicle, MVR', numInput('vehicle', s.rates.vehicle == null ? '' : s.rates.vehicle, { placeholder: 'Ask each time' }), { optional: true, hint: 'Empty: enter it each time' }), field('Business rate, no sizes, MVR', numInput('business', s.rates.business), { hint: 'Older accounts only' }))]),
        formSection('rates-tiers', 'Business sizes', 'From is the default offer. Up to shows a range: from MVR 40–45.', [
          tierList,
          el('div', null, el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'rates-tier-add', on: { click: addTier } }, icon('plus'), 'Add size'))]),
        formSection('rates-rules', 'Rules', null, [
          checkbox('airportReplacesCross', s.rules.airportReplacesCross, 'Airport replaces the cross-island figure', 'Same-island rate plus the airport fee once'),
          el('div', { class: 'grid-2' },
            field('Airport fee charged per', select('airportFeePer', s.rules.airportFeePer, [{ value: 'order', label: 'Order' }, { value: 'package', label: 'Package' }])))], 'To confirm'),
        formSection('rates-size-guide', 'Size guide', null, [
          field('Bag', textarea('guide.bag', s.sizeGuide.bag, { rows: 2 })), field('Box', textarea('guide.box', s.sizeGuide.box, { rows: 2 })), field('XL', textarea('guide.xl', s.sizeGuide.xl, { rows: 2 }))], 'To confirm'),
        formSection('rates-ops', 'Operations', null, [
          el('div', { class: 'grid-2' }, field('Opens at', input('hours.open', hours.open, { placeholder: '09:00', inputmode: 'numeric' })), field('Closes at', input('hours.close', hours.close, { placeholder: '23:00', inputmode: 'numeric' }))),
          field('Days', input('days', ops.days)),
          field('ASAP wording', input('asapText', ops.asapText), { hint: 'Under "ASAP" on the request page' }),
          el('div', { class: 'grid-2' }, field('Payment review time', input('reviewText', ops.reviewText), { hint: 'Shown as "usually within …"' }), field('Business reply time', input('businessReplyText', ops.businessReplyText))),
          el('div', { class: 'grid-3' }, field('First slot', input('slotStart', ops.slotStart, { placeholder: '09:00' })), field('Last slot', input('slotEnd', ops.slotEnd, { placeholder: '23:00' })), field('Slot length, minutes', numInput('slotMinutes', ops.slotMinutes))),
          el('div', { class: 'grid-3' }, field('City speed, km/h', numInput('speedCityKmh', ops.speedCityKmh)), field('Bridge speed, km/h', numInput('speedHighwayKmh', ops.speedHighwayKmh)), field('Peak buffer, minutes', numInput('peakBufferMin', ops.peakBufferMin))),
          field('Peak windows', input('peakWindows', (ops.peakWindows || []).join(', ')), { hint: '24 h, comma separated: 08:00-09:30' }),
          field('Closed windows', input('closedWindows', (ops.closedWindows || []).join(', ')), { hint: 'Optional day first: Fri 12:00-13:30' })], MDM.store._live ? null : 'Demo defaults'),
        formSection('rates-couriers', 'Couriers', 'Listed one by one under Postal & courier collection, with Other courier last. DHL and the post are listed already.', [
          courierList,
          el('div', null, el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'rates-courier-add', on: { click: addCourier } }, icon('plus'), 'Add courier'))]),
        formSection('rates-places', 'Jetties and post', 'What customers choose on the request form, and where drivers collect post. Orders keep the address they were placed with.', placesBlock(s)),
        // Four accounts (24/10/2026): BML and MIB, each in MVR and USD. The currency is part of the name ("BML USD") so every page shows it.
        formSection('rates-banks', 'Bank accounts', 'On checkout and invoices, with the currency in the name.', banks.map((b, i) => el('div', { class: 'grid-3', 'data-testid': 'rates-bank' },
          field('Account ' + (i + 1), input('banks.' + i + '.name', b.name, { placeholder: i % 2 ? 'BML USD' : 'BML MVR' })), field('Account name', input('banks.' + i + '.accountName', b.accountName)),
          field('Account number', input('banks.' + i + '.accountNo', b.accountNo, { class: 'input mono', inputmode: 'numeric' }))))),
        formSection('rates-terms', 'Terms and invoicing', null, [
          field('What we carry', textarea('terms', s.terms), { hint: 'Shown at sign-up and guest checkout' }),
          // Business invoices are due on the 14th and 28th since 20/11/2026 (the number of days is kept, unused).
          el('div', { class: 'grid-2' }, el('div', { class: 'field' }, el('span', { class: 'field__label' }, 'Business invoices due'), el('p', { class: 'form-caption', 'data-testid': 'rates-invoice-due' }, 'On the 14th and 28th of each month. A business can pay after each delivery.'), input('invoiceDueDays', s.invoiceDueDays, { type: 'hidden' })),
            field('GST, %', numInput('gstPercent', s.gstPercent, { max: '100' }), { hint: '0 hides GST on invoices' }))]),
        el('div', { class: 'form-actions save-bar' }, el('span', { class: 'form-caption' }, 'Applies to new requests and quotes.'), el('button', { type: 'submit', class: 'btn btn--primary', 'data-testid': 'rates-save' }, 'Save rates')));
      slot.replaceChildren(form);
      drawTiers(); drawCouriers(); PLACE_LISTS.forEach(l => drawPlaces(l.key)); ranges.update();
      dirty = false;
    }
    const intRule = v => /^\d+$/.test(v) ? null : 'Enter a whole number, 0 or more';
    const pctRule = v => intRule(v) || (Number(v) > 100 ? 'Enter at most 100' : null);
    const timeRule = v => MDM.ui.parseHHMM(v) == null ? 'Use the 24 h clock, like 09:00' : null;
    const windowsRule = v => (v ? v.split(',').map(x => x.trim()).filter(Boolean) : []).every(w => /^(?:(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+)?\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(w)) ? null : 'Use 08:00-09:30, comma separated, with an optional day prefix';
    const textRule = v => v ? null : 'This field is required';
    async function save(e) {
      e.preventDefault();
      const rules = { cargo: intRule, airport: intRule, shoppingPct: pctRule, business: intRule, slotMinutes: intRule, speedCityKmh: intRule, speedHighwayKmh: intRule, peakBufferMin: intRule, invoiceDueDays: intRule, gstPercent: pctRule,
        'hours.open': timeRule, 'hours.close': timeRule, slotStart: timeRule, slotEnd: timeRule, peakWindows: windowsRule, closedWindows: windowsRule,
        'guide.bag': textRule, 'guide.box': textRule, 'guide.xl': textRule, terms: textRule, asapText: textRule, reviewText: textRule, businessReplyText: textRule, days: textRule };
      ['bag', 'box', 'xl'].forEach(size => ['same', 'cross'].forEach(side => { rules['sizes.' + size + '.' + side] = intRule; }));
      // The first account is required; any other row is either empty (dropped) or complete.
      const bankRow = i => ['name', 'accountName', 'accountNo'].map(k => val(form, 'banks.' + i + '.' + k));
      for (let i = 0; i < bankCount; i++) {
        const filled = i === 0 || bankRow(i).some(Boolean);
        ['name', 'accountName', 'accountNo'].forEach(k => { rules['banks.' + i + '.' + k] = filled ? textRule : () => null; });
      }
      rules.vehicle = v => v === '' ? null : intRule(v);
      const r = MDM.ui.validate(form, rules);
      const t = readTiers(), k = readCouriers(), pl = readPlaces();
      if (!r.ok || t.bad || k.bad || pl.bad) { if (r.ok && (t.bad || k.bad || pl.bad)) (t.bad || k.bad || pl.bad).focus(); else MDM.ui.focusFirstInvalid(form); toast('Check the highlighted fields', 'warn'); return; }
      const v = r.values, n = k => Number(v[k]), list = k => v[k] ? v[k].split(',').map(x => x.trim()).filter(Boolean) : [];
      const cur = await MDM.store.settings();
      const patch = {
        rates: { sizes: { bag: { same: n('sizes.bag.same'), cross: n('sizes.bag.cross') }, box: { same: n('sizes.box.same'), cross: n('sizes.box.cross') }, xl: { same: n('sizes.xl.same'), cross: n('sizes.xl.cross'), quoted: val(form, 'xlQuoted') } },
          cargo: n('cargo'), airport: n('airport'), shoppingPct: n('shoppingPct'), business: n('business'), vehicle: v.vehicle === '' ? null : n('vehicle'), businessTiers: t.tiers },
        // §3.3: one MVR 20 Maldivian Cargo fee per order that uses Maldivian Cargo (no per-package option).
        rules: { airportReplacesCross: val(form, 'airportReplacesCross'), cargoFeePer: 'order', airportFeePer: v.airportFeePer },
        sizeGuide: { bag: v['guide.bag'], box: v['guide.box'], xl: v['guide.xl'] },
        ops: { hours: { open: v['hours.open'], close: v['hours.close'] }, days: v.days, asapText: v.asapText, reviewText: v.reviewText, businessReplyText: v.businessReplyText,
          slotStart: v.slotStart, slotEnd: v.slotEnd, slotMinutes: n('slotMinutes'), speedCityKmh: n('speedCityKmh'), speedHighwayKmh: n('speedHighwayKmh'), peakBufferMin: n('peakBufferMin'),
          peakWindows: list('peakWindows'), closedWindows: list('closedWindows'), couriers: k.couriers,
          jetties: pl.ops.jetties, pikpost: pl.ops.pikpost, postOffices: pl.ops.postOffices, carrierAddresses: pl.ops.carrierAddresses, postContacts: pl.ops.postContacts },
        banks: Array.from({ length: bankCount }, (x, i) => i).filter(i => v['banks.' + i + '.name']).map(i => ({ id: (cur.banks && cur.banks[i] && cur.banks[i].id) || ('bank' + (i + 1)), name: v['banks.' + i + '.name'], accountName: v['banks.' + i + '.accountName'], accountNo: v['banks.' + i + '.accountNo'] })),
        terms: v.terms, invoiceDueDays: n('invoiceDueDays'), gstPercent: n('gstPercent'),
      };
      const btn = form.querySelector('[data-testid="rates-save"]');
      MDM.ui.setLoading(btn, true);
      try { await MDM.store.saveSettings(patch); dirty = false; toast('Rates saved'); }
      catch (err) { toast(storeMessage(err), 'danger'); }
      finally { MDM.ui.setLoading(btn, false); }
    }
    return { title: 'Rates', mount, unmount };
  })();

  // ==== #/settings =============================================================================================================
  MDM.admin.views.settings = (function () {
    let ctx = null, root = null, ui = null, dirty = false, slot = null;
    const SECTIONS = [{ id: 'set-contact', label: 'Contact details' }, { id: 'set-notice', label: 'Public notice' }, { id: 'set-payment', label: 'Payments and naalu' }, { id: 'set-notify', label: 'Notifications' },
      { id: 'set-hr', label: 'Staff hours' }, { id: 'set-store', label: 'E-store' }, { id: 'set-demo', label: 'Demo' }, { id: 'set-data', label: 'Your data' }];
    async function mount(host) {
      ctx = context(); root = host; dirty = false; ui = {};
      slot = el('div', { class: 'settings-main' }, el('div', { class: 'skeleton', style: 'height: 96px' }));
      root.replaceChildren(pageHead('Settings'), el('div', { class: 'settings-layout' }, sectionIndex(ctx, SECTIONS), slot));
      ctx.sub('settings', () => { if (!dirty) ctx.schedule(render); });
      ctx.sub('*', m => { if (m && m.op === 'reset') { dirty = false; ctx.schedule(render); } });
      await render();
    }
    function unmount() { if (ctx) ctx.dispose(); ctx = null; root = null; ui = null; slot = null; }
    async function render() {
      const s = await MDM.store.settings();
      if (!ctx || !ctx.alive) return;
      const c = s.contact || {}, notice = s.notice || {}, demo = s.demo || {};
      const contactForm = el('form', { class: 'form', novalidate: true, 'data-testid': 'settings-contact-form', on: { submit: saveContact, input: () => { dirty = true; } } },
        el('div', { class: 'grid-2' }, field('Phone', input('phone', phone.format(c.phone), { type: 'tel', inputmode: 'numeric', autocomplete: 'tel', class: 'input mono' }), { hint: 'Footer and "Call us"' }), field('WhatsApp', input('whatsapp', phone.format(c.whatsapp), { type: 'tel', inputmode: 'numeric', class: 'input mono' }))),
        el('div', { class: 'grid-2' }, field('Viber', input('viber', phone.format(c.viber), { type: 'tel', inputmode: 'numeric', class: 'input mono' })), field('Email', input('email', c.email, { type: 'email', autocomplete: 'email' }))),
        el('div', { class: 'form-actions' }, el('button', { type: 'submit', class: 'btn btn--primary', 'data-testid': 'settings-save-contact' }, 'Save contact details')));
      const noticeForm = el('form', { class: 'form', novalidate: true, 'data-testid': 'settings-notice-form', on: { submit: saveNotice, input: () => { dirty = true; } } },
        field('Notice text', textarea('noticeText', notice.text, { rows: 2, 'data-testid': 'settings-notice-text' }), { hint: 'One line under the site header' }),
        checkbox('noticeActive', notice.active, 'Show on the public site'),
        el('div', { class: 'form-actions' }, el('button', { type: 'submit', class: 'btn btn--primary', 'data-testid': 'settings-save-notice' }, 'Save notice')));
      const rules = s.rules || {}, notif = s.notifications || {}, chans = notif.channels || {}, hr = s.hr || {}, st = s.store || {};
      const saveBtn = (testid, text) => el('div', { class: 'form-actions' }, el('button', { type: 'submit', class: 'btn btn--primary', 'data-testid': testid }, text));
      const payForm = el('form', { class: 'form', novalidate: true, 'data-testid': 'settings-payment-form', on: { submit: savePayment, input: () => { dirty = true; } } },
        field('When customers pay', select('paymentTiming', rules.paymentTiming || 'after_delivery', [{ value: 'after_delivery', label: 'After delivery, when the office requests payment' }, { value: 'upfront', label: 'Upfront, once the price is confirmed' }]), { hint: 'Shopping: always upfront. Businesses: weekly invoice.' }),
        checkbox('upfrontOptional', rules.upfrontOptional !== false, 'Customers may pay upfront', 'Shows "Pay now" once the price is confirmed'),
        field('Express handling fee, MVR', numInput('expressFee', (s.rates || {}).express || 0), { hint: 'Suggested on express orders' }),
        // Every charge (naalu, vehicle, packing, Maldivian Cargo, other) is billed to the customer by default since 14/11/2026, and
        // stopped per charge under the order's Charges: the "Charge naalu to the customer by default" box is gone with that.
        saveBtn('settings-save-payment', 'Save payment settings'));
      const notifyForm = el('form', { class: 'form', novalidate: true, 'data-testid': 'settings-notify-form', on: { submit: saveNotify, input: () => { dirty = true; } } },
        checkbox('notifEnabled', notif.enabled !== false, 'Send customer notifications', 'On every status, payment and cancellation'),
        field('Send by', select('notifChannel', notif.channel || 'customer', [{ value: 'customer', label: 'What each customer chose' }, { value: 'sms', label: 'SMS for everyone' }, { value: 'whatsapp', label: 'WhatsApp for everyone' }, { value: 'viber', label: 'Viber for everyone' }, { value: 'email', label: 'Email for everyone' }])),
        el('div', { class: 'stack-2' }, el('span', { class: 'field__label' }, 'Channels connected'), el('div', { class: 'checkbox-row' }, [['sms', 'SMS'], ['whatsapp', 'WhatsApp'], ['viber', 'Viber'], ['email', 'Email']].map(c => checkbox('ch_' + c[0], chans[c[0]] !== false, c[1])))),
        field('Sender name', input('senderName', notif.senderName || 'MrDelivery'), { hint: 'The SMS sender name' }),
        // Emails to customers (client, 05/11/2026), each update on or off; not set is on (store.js notifyEmail).
        el('div', { class: 'stack-2', role: 'group', 'aria-labelledby': 'notif-emails-label', 'data-testid': 'notif-emails' }, el('span', { class: 'field__label', id: 'notif-emails-label' }, 'Emails to customers'),
          el('div', { class: 'checkbox-row' }, (MDM.EMAIL_UPDATES || []).map(u => { const c = checkbox('email_' + u.value, (notif.emails || {})[u.value] !== false, u.label); c.querySelector('input').setAttribute('data-testid', 'notif-email-' + u.value); return c; })),
          el('p', { class: 'field__hint' }, 'Sent to the email on the order, from noreply@mrdeliveryman.com. A bulk order from the business portal or a spreadsheet sends none.')),
        saveBtn('settings-save-notify', 'Save notification settings'));
      const hrForm = el('form', { class: 'form', novalidate: true, 'data-testid': 'settings-hr-form', on: { submit: saveHr, input: () => { dirty = true; } } },
        el('div', { class: 'grid-2' }, field('Shift starts', input('shiftStart', hr.shiftStart || '08:00', { inputmode: 'numeric', placeholder: '08:00' })), field('Shift ends', input('shiftEnd', hr.shiftEnd || '17:00', { inputmode: 'numeric', placeholder: '17:00' }))),
        el('div', { class: 'grid-3' }, field('Late after, minutes', numInput('graceMinutes', hr.graceMinutes != null ? hr.graceMinutes : 10)), field('Annual leave, days', numInput('annualLeaveDays', hr.annualLeaveDays || 30)), field('Sick leave, days', numInput('sickLeaveDays', hr.sickLeaveDays || 30))),
        field('Weekly off day', select('weeklyOffDay', String(hr.weeklyOffDay != null ? hr.weeklyOffDay : 5), WEEKDAYS.map((d, i) => ({ value: String(i), label: d }))), { hint: 'Working it earns one off day' }),
        saveBtn('settings-save-hr', 'Save staff settings'));
      const storeForm = el('form', { class: 'form', novalidate: true, 'data-testid': 'settings-store-form', on: { submit: saveStore, input: () => { dirty = true; } } },
        checkbox('storeOpen', st.open !== false, 'The e-store is open', 'When closed, no checkout'),
        el('div', { class: 'grid-2' }, field('Store address', input('storeAddress', st.address || ''), { hint: 'Drivers collect store orders here' }), field('Zone', select('storeZone', st.zone || 'male', MDM.geo.zoneOptions()))),
        field('Note on the store page', input('storeNote', st.note || '')),
        saveBtn('settings-save-store', 'Save store settings'));
      ui.autopilot = el('input', { type: 'checkbox', id: 'settings-autopilot', 'data-testid': 'settings-autopilot', checked: !!demo.autopilot, on: { change: saveAutopilot } });
      const demoBody = el('div', { class: 'stack-4' },
        el('label', { class: 'checkbox', for: 'settings-autopilot' }, ui.autopilot, el('span', null, 'Demo autopilot', el('span', { class: 'hint' }, 'Keeps the MDM-1038 rider moving'))),
        el('div', { class: 'settings-actions' }, el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'settings-reset', on: { click: resetDemo } }, icon('refresh'), 'Reset demo data')));
      ui.importInput = el('input', { class: 'sr-only', type: 'file', id: 'settings-import', accept: 'application/json,.json', 'data-testid': 'settings-import', on: { change: importFile } });
      ui.importError = el('div', { class: 'alert alert--danger', role: 'alert', hidden: true, 'data-testid': 'settings-import-error' }, icon('alert-circle'), el('div', { class: 'alert__body' }));
      const dataBody = el('div', { class: 'stack-4' },
        el('div', { class: 'settings-actions' },
          el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'settings-export', on: { click: () => exportData(false) } }, icon('download'), 'Export JSON'),
          el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'settings-export-files', on: { click: () => exportData(true) } }, icon('download'), 'Export with files'),
          el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'settings-import-button', on: { click: () => ui.importInput.click() } }, icon('upload'), 'Import JSON'), ui.importInput),
        el('p', { class: 'settings-note' }, 'Import replaces all data in this browser.'),
        ui.importError);
      const group = (id, title, body, tag) => el('section', { class: 'settings-section', 'aria-labelledby': id }, sectionHead(id, [title, tag ? noteTag(tag) : null]), card(null, el('div', { class: 'card__body' }, body)));
      slot.replaceChildren(el('div', { class: 'stack-6' },
        group('set-contact', 'Contact details', contactForm, 'Demo details'),
        group('set-notice', 'Public notice', noticeForm),
        group('set-payment', 'Payments and naalu', payForm),
        group('set-notify', 'Notifications', notifyForm),
        group('set-hr', 'Staff hours, leave and off days', hrForm),
        group('set-store', 'E-store', storeForm),
        group('set-demo', 'Demo', demoBody),
        group('set-data', 'Your data', dataBody)));
      dirty = false;
    }
    async function saveContact(e) {
      e.preventDefault();
      const form = e.currentTarget;
      const mobile = v => !v ? 'Enter a mobile number' : (phone.valid(v) ? null : 'Enter a 7-digit Maldives mobile number');
      const r = MDM.ui.validate(form, { phone: mobile, whatsapp: mobile, viber: mobile, email: v => !v ? 'Enter an email address' : (EMAIL.test(v) ? null : 'Enter a valid email address') });
      if (!r.ok) { MDM.ui.focusFirstInvalid(form); return; }
      try {
        await MDM.store.saveSettings({ contact: { phone: phone.normalize(r.values.phone), whatsapp: phone.normalize(r.values.whatsapp), viber: phone.normalize(r.values.viber), email: r.values.email } });
        dirty = false; toast('Contact details saved');
      } catch (err) { toast(storeMessage(err), 'danger'); }
    }
    async function saveNotice(e) {
      e.preventDefault();
      const form = e.currentTarget, text = val(form, 'noticeText'), active = val(form, 'noticeActive');
      if (active && !text) { MDM.ui.setError(form.elements.noticeText, 'Enter the notice text or switch it off'); form.elements.noticeText.focus(); return; }
      MDM.ui.setError(form.elements.noticeText, null);
      try { await MDM.store.saveSettings({ notice: { text, active } }); dirty = false; toast(active ? 'Notice is showing on the public site' : 'Notice saved and hidden'); }
      catch (err) { toast(storeMessage(err), 'danger'); }
    }
    async function saveSection(patch, msg) {
      try { await MDM.store.saveSettings(patch); dirty = false; toast(msg); }
      catch (err) { toast(storeMessage(err), 'danger'); }
    }
    async function savePayment(e) {
      e.preventDefault();
      const form = e.currentTarget;
      const r = MDM.ui.validate(form, { expressFee: v => /^\d+$/.test(v) ? null : 'Enter a whole number, 0 or more' });
      if (!r.ok) { MDM.ui.focusFirstInvalid(form); return; }
      await saveSection({ rules: { paymentTiming: val(form, 'paymentTiming'), upfrontOptional: val(form, 'upfrontOptional') }, rates: { express: Number(r.values.expressFee) } }, 'Payment settings saved');
    }
    async function saveNotify(e) {
      e.preventDefault();
      const form = e.currentTarget;
      const channels = {}; ['sms', 'whatsapp', 'viber', 'email'].forEach(k => { channels[k] = val(form, 'ch_' + k); });
      const emails = {}; (MDM.EMAIL_UPDATES || []).forEach(u => { emails[u.value] = val(form, 'email_' + u.value); });
      await saveSection({ notifications: { enabled: val(form, 'notifEnabled'), channel: val(form, 'notifChannel'), channels, emails, senderName: val(form, 'senderName') || 'MrDelivery' } }, 'Notification settings saved');
    }
    async function saveHr(e) {
      e.preventDefault();
      const form = e.currentTarget;
      const time = v => MDM.ui.parseHHMM(v) == null ? 'Use the 24 h clock, like 08:00' : null, int = v => /^\d+$/.test(v) ? null : 'Enter a whole number';
      const r = MDM.ui.validate(form, { shiftStart: time, shiftEnd: time, graceMinutes: int, annualLeaveDays: int, sickLeaveDays: int });
      if (!r.ok) { MDM.ui.focusFirstInvalid(form); return; }
      await saveSection({ hr: { shiftStart: r.values.shiftStart, shiftEnd: r.values.shiftEnd, graceMinutes: Number(r.values.graceMinutes), annualLeaveDays: Number(r.values.annualLeaveDays), sickLeaveDays: Number(r.values.sickLeaveDays), weeklyOffDay: Number(val(form, 'weeklyOffDay')) } }, 'Staff settings saved');
    }
    async function saveStore(e) {
      e.preventDefault();
      const form = e.currentTarget;
      const r = MDM.ui.validate(form, { storeAddress: v => v ? null : 'Enter the store address' });
      if (!r.ok) { MDM.ui.focusFirstInvalid(form); return; }
      await saveSection({ store: { open: val(form, 'storeOpen'), address: r.values.storeAddress, zone: val(form, 'storeZone'), note: val(form, 'storeNote') } }, 'Store settings saved');
    }
    async function saveAutopilot() {
      const on = ui.autopilot.checked;
      try { await MDM.store.saveSettings({ demo: { autopilot: on } }); toast(on ? 'Demo autopilot on' : 'Demo autopilot off'); }
      catch (err) { ui.autopilot.checked = !on; toast(storeMessage(err), 'danger'); }
    }
    async function resetDemo() {
      const ok = await MDM.ui.confirm({ title: 'Reset demo data', message: 'Every order, rider, customer and invoice goes back to the sample set. Anything added or changed in this browser is lost.', okLabel: 'Reset demo data', danger: true });
      if (!ok) return;
      try { await MDM.store.reset(); toast('Demo data restored'); }
      catch (err) { toast(storeMessage(err), 'danger'); }
    }
    async function exportData(includeFiles) {
      try {
        const text = await MDM.store.exportJSON({ includeFiles });
        download(text, 'mdm-export-' + MDM.ui.dayKey(new Date()) + (includeFiles ? '-with-files' : '') + '.json');
        toast('Export ready, ' + MDM.ui.formatBytes(text.length));
      } catch (err) { toast(storeMessage(err), 'danger'); }
    }
    async function importFile() {
      const file = ui.importInput.files && ui.importInput.files[0];
      if (!file) return;
      const showError = msg => { ui.importError.querySelector('.alert__body').textContent = msg; ui.importError.hidden = false; };
      ui.importError.hidden = true;
      try {
        const text = await file.text();
        await MDM.store.importJSON(text);
        toast('Data imported from ' + file.name);
      } catch (err) {
        if (err && err.code === 'schema') showError(err.message + '. Choose a file exported from this demo.');
        else if (err && err.code === 'quota') showError('This browser is out of storage space for the demo. Reset demo data or use an export without files.');
        else showError('Could not read ' + file.name + '.');
      } finally { ui.importInput.value = ''; }
    }
    return { title: 'Settings', mount, unmount };
  })();
})(window.MDM);
