// Orders view: quick tabs and filters kept in the hash query (client requirements §8), the paginated table, the order drawer with
// every operator action (price confirmation §3/§15, payments §4, driver workflow §13, failures §14, cancellation and changes §9,
// priority §11) and "New order": a customer's order on the customer request form in office mode (request/?office=1), a business
// account's order in the drawer here. Every write goes through MDM.store's domain methods with the signed-in user as `by`;
// nothing here pushes into events, stops, adjustments or notes directly. The drawer re-renders on store changes while open.
(function (MDM) { 'use strict';
  const { el, html, toast, dialog, confirm, drawer, setError, phone, fmtDate, timeAgo, dayKey } = MDM.ui;
  const F = MDM.admin.fmt;
  const money = F.money;
  const by = () => MDM.admin.by();
  const PAGE = 25;
  const DONE = F.DONE;
  const IN_PROGRESS = ['confirmed', 'assigned', 'dispatched', 'on_the_way', 'arrived', 'collected', 'out_for_delivery'];
  const open = o => DONE.indexOf(o.status) < 0;
  // Client 28/10/2026: a delivered order's price and package categories can still be corrected (a driver chose the wrong category)
  // until it is paid or goes on a weekly business invoice. The invoice shows the new total.
  const correctable = o => o.status === 'delivered' && !!o.payment && ['pending', 'requested', 'received'].indexOf(o.payment.status) >= 0;
  const TABS = [
    { value: 'all', label: 'All', test: () => true },
    // Needs price: requests to price, and orders collected without a photo whose price is set from the proof of collection (17/10/2026).
    { value: 'price', label: 'Needs price', test: o => o.status === 'requested' || MDM.priceToFinalise(o) },
    { value: 'payments', label: 'Payments to verify', test: o => o.payment && o.payment.status === 'received' },
    { value: 'unassigned', label: 'Unassigned', test: o => F.toAssign(o) },
    // Collected and back at the office without a driver (store.handToOffice, client 05/11/2026), bulk packages sorted at the hub too.
    { value: 'office', label: 'At the office', test: o => MDM.waitingAtOffice(o) },
    { value: 'active', label: 'Active', test: o => IN_PROGRESS.indexOf(o.status) >= 0 },
    { value: 'failed', label: 'Failed', test: o => o.status === 'failed' },
    { value: 'cancels', label: 'Cancel requests', test: o => o.cancellation && o.cancellation.status === 'requested' && open(o) },
    { value: 'priority', label: 'Priority requests', test: o => o.priority && o.priority.status === 'requested' && open(o) },
    { value: 'returns', label: 'Returns', test: o => F.returnPending(o) },
    { value: 'cash', label: 'Cash differences', test: o => F.cashDifference(o) },
    { value: 'done', label: 'Done', test: o => DONE.indexOf(o.status) >= 0 },
    // Orders deleted with "Delete order" (client, 24/11/2026): the store's deleted ones, which no other tab or page lists, with who
    // deleted each, when and why, and Restore (deletedTable).
    { value: 'deleted', label: 'Deleted', test: () => true },
  ];
  const TYPES = MDM.REQUEST_TYPES.map(t => ({ value: t.value, label: t.legacy ? t.label + ' (older orders)' : t.label }))
    .concat([{ value: 'business', label: 'Business delivery' }, { value: 'bulk', label: 'Business bulk' }, { value: 'store', label: 'E-store order' }]);
  const METHODS = MDM.DELIVERY_METHODS.map(m => ({ value: m.value, label: m.label }));
  const methodOf = o => (o.delivery && o.delivery.method) || 'home';
  const SOURCES = [{ value: 'phone', label: 'Phone' }, { value: 'whatsapp', label: 'WhatsApp' }, { value: 'viber', label: 'Viber' }, { value: 'walkin', label: 'Walk-in' }];
  const SIZE_OPTIONS = ['bag', 'box', 'xl'].map(s => ({ value: s, label: MDM.pricing.sizeLabel(s) }));
  // Package categories only (web app updates §2.2): nobody measures, so the meta line says who chose the category.
  const CATEGORY_SOURCE = { customer: 'Category chosen by the customer', driver: 'Category set by the driver', operator: 'Category set by the office', estimate: 'Category chosen when booking' };
  const STAGE = { collection: 'Paid at collection', delivery: 'Paid at delivery', office: 'Recorded by the office' };
  const STAGE_OPTIONS = [{ value: 'collection', label: 'At collection' }, { value: 'delivery', label: 'At delivery' }, { value: 'office', label: 'Office' }];
  const PAID_BY = [{ value: 'driver', label: 'Driver' }, { value: 'office', label: 'Office' }];
  const AUDIENCE = { driver: 'To the driver', operations: 'To operations', business: 'To the business' };
  const FILE_KIND = { item_photo: 'Sample photo', package: 'Package photo', proof_collection: 'Proof of collection', proof: 'Proof of delivery', failed: 'Failed attempt', slip: 'Transfer slip', receipt: 'Shop receipt', document: 'Document', cargo_bill: 'Maldivian Cargo bill' };
  // What a customer upload is for (request form documents): shown before the file name.
  const DOC_KIND = { invoice: 'Invoice', quotation: 'Quotation', payment_slip: 'Payment slip', collection_doc: 'Collection document', document: 'Document' };
  const state = {
    host: null, alive: false, unsubs: [], timer: null, filters: {}, page: 0, controls: null, slots: {}, settings: null,
    drawer: { kind: null, id: null, silent: false, noteDraft: {}, assignChoice: {}, order: null },
    neworder: null,
  };
  const trim = v => String(v == null ? '' : v).trim();
  const plural = F.plural;
  const label = (list, v) => ((list || []).find(x => x.value === v) || {}).label || v || '';

  // ---- Filters ------------------------------------------------------------------------------------------------------------
  const FILTER_KEYS = ['view', 'tab', 'status', 'type', 'method', 'payment', 'driver', 'zone', 'from', 'to', 'q', 'customer', 'account', 'batch'];
  // Board or list (client, 12/11/2026: the board). A link into a queue, a status, a payment state, a customer, a business or a bulk
  // order opens the list; otherwise each person's last choice, the board at first.
  const VIEW_KEY = 'mdm:orders-view';
  const storedView = () => { try { return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'board'; } catch (e) { return 'board'; } };
  function readFilters(q) {
    const f = {}; FILTER_KEYS.forEach(k => { f[k] = q.get(k) || ''; });
    if (f.view !== 'board' && f.view !== 'list') f.view = ['tab', 'status', 'payment', 'customer', 'account', 'batch'].some(k => q.get(k)) ? 'list' : storedView();
    if (!TABS.some(t => t.value === f.tab)) f.tab = 'all';
    if (f.status && !MDM.STATUS[f.status]) f.status = '';
    if (f.payment && !MDM.PAYMENT[f.payment]) f.payment = '';
    if (f.method && !METHODS.some(m => m.value === f.method)) f.method = '';
    return f;
  }
  function setFilters(patch) {
    Object.assign(state.filters, patch);
    state.page = 0;
    const q = {};
    FILTER_KEYS.forEach(k => { q[k] = k === 'tab' && state.filters.tab === 'all' ? null : state.filters[k]; });
    MDM.admin.setQuery(q);
    render().catch(() => {});
  }
  function clearFilters() { const p = {}; FILTER_KEYS.forEach(k => { p[k] = k === 'tab' || k === 'view' ? state.filters[k] : ''; }); setFilters(p); }
  function activeCount() { return FILTER_KEYS.filter(k => k !== 'tab' && k !== 'view' && state.filters[k]).length; }
  function setView(v) {
    try { localStorage.setItem(VIEW_KEY, v); } catch (e) { /* storage blocked: the hash still says it */ }
    if (state.filters.view === v) return;
    state.lastTab = null;
    setFilters({ view: v });
  }
  function zonesOf(o) {
    const z = [o.collection && o.collection.zone, o.delivery && o.delivery.zone];
    (o.packages || []).forEach(p => { if (o.service === 'shop' && p.shop) z.push(p.shop.zone); else if (p.pickup) z.push(p.pickup.zone); if (p.dropoff) z.push(p.dropoff.zone); });
    return z.filter(Boolean);
  }
  function matchesQ(o, q, ctx) {
    const s = q.toLowerCase().replace(/\s+/g, '');
    const digits = s.replace(/\D/g, '');
    const d = o.delivery || {}, b = d.boat || {};
    // Boat orders are found by the vessel (including one it was moved off) and the destination island too (§3.2, §5.3).
    const boatNames = [b.name].concat((b.history || []).map(h => h.from && h.from.name));
    const hay = [o.code, o.customer && o.customer.name, d.recipientName, o.collection && o.collection.contactName,
      ctx.accountName[o.accountId], ctx.batchCode[o.batchId], o.details && (o.details.reference || o.details.trackingNo || o.details.collectionCode || o.details.orderNo),
      b.island, d.cargo && d.cargo.island, d.airport && d.airport.resort, d.airport && d.airport.speedboat].concat(boatNames)
      .filter(Boolean).map(x => String(x).toLowerCase().replace(/\s+/g, '')).join('|');
    const phones = [o.customer && o.customer.phone, o.delivery && o.delivery.recipientPhone, o.collection && o.collection.contactPhone].filter(Boolean).map(x => String(x).replace(/\D/g, '')).join('|');
    return hay.indexOf(s) >= 0 || hay.replace(/-/g, '').indexOf(s.replace(/-/g, '')) >= 0 || (digits.length >= 3 && phones.indexOf(digits) >= 0);
  }
  function applyFilters(orders, ctx, skipTab) {
    const f = state.filters;
    const tab = TABS.find(t => t.value === f.tab) || TABS[0];
    return orders.filter(o => {
      if (!skipTab && !tab.test(o)) return false;
      if (f.status && o.status !== f.status) return false;
      if (f.type && o.requestType !== f.type) return false;
      if (f.method && methodOf(o) !== f.method) return false;
      if (f.payment && (o.payment || {}).status !== f.payment) return false;
      if (f.driver && (f.driver === 'none' ? !!o.driverId : o.driverId !== f.driver)) return false;
      if (f.zone && zonesOf(o).indexOf(f.zone) < 0) return false;
      if (f.from && dayKey(o.createdAt) < f.from) return false;
      if (f.to && dayKey(o.createdAt) > f.to) return false;
      if (f.customer && o.customerId !== f.customer) return false;
      if (f.account && o.accountId !== f.account) return false;
      if (f.batch && o.batchId !== f.batch) return false;
      if (f.q && !matchesQ(o, f.q, ctx)) return false;
      return true;
    });
  }
  // One set of filter controls; built once for the desktop row and again for the mobile drawer (test ids match).
  function buildControls(drivers) {
    const opt = (value, text) => el('option', { value }, text);
    const status = el('select', { class: 'select', 'aria-label': 'Status', 'data-testid': 'orders-filter-status' }, opt('', 'All statuses'), Object.keys(MDM.STATUS).map(k => opt(k, MDM.STATUS[k].label)));
    const type = el('select', { class: 'select', 'aria-label': 'Request type', 'data-testid': 'orders-filter-type' }, opt('', 'All types'), TYPES.map(s => opt(s.value, s.label)));
    const method = el('select', { class: 'select', 'aria-label': 'Delivery method', 'data-testid': 'orders-filter-method' }, opt('', 'All delivery methods'), METHODS.map(m => opt(m.value, m.label)));
    const payment = el('select', { class: 'select', 'aria-label': 'Payment', 'data-testid': 'orders-filter-payment' }, opt('', 'All payments'), Object.keys(MDM.PAYMENT).map(k => opt(k, MDM.PAYMENT[k].label)));
    const driver = el('select', { class: 'select', 'aria-label': 'Driver', 'data-testid': 'orders-filter-driver' }, opt('', 'All drivers'), opt('none', 'No driver'), drivers.map(d => opt(d.id, d.name)));
    const zone = el('select', { class: 'select', 'aria-label': 'Zone', 'data-testid': 'orders-filter-zone' }, opt('', 'All zones'), MDM.geo.zoneOptions().map(z => opt(z.value, z.label)));
    const from = el('input', { class: 'input', type: 'date', 'aria-label': 'Created from', 'data-testid': 'orders-filter-from' });
    const to = el('input', { class: 'input', type: 'date', 'aria-label': 'Created to', 'data-testid': 'orders-filter-to' });
    const search = el('input', { class: 'input', type: 'search', placeholder: 'Order, name, phone or boat', 'aria-label': 'Search orders', autocomplete: 'off', 'data-testid': 'orders-search' });
    [[status, 'status'], [type, 'type'], [method, 'method'], [payment, 'payment'], [driver, 'driver'], [zone, 'zone'], [from, 'from'], [to, 'to']].forEach(([c, k]) => c.addEventListener('change', () => { const p = {}; p[k] = c.value; setFilters(p); }));
    const deb = MDM.ui.debounce(() => setFilters({ q: trim(search.value) }), 250);
    search.addEventListener('input', deb);
    search.addEventListener('search', () => { deb.cancel(); setFilters({ q: trim(search.value) }); });
    const node = el('div', { class: 'filters filters--orders' }, search, status, type, method, payment, driver, zone, el('div', { class: 'filters__dates' }, from, el('span', { class: 'filters__dash', 'aria-hidden': 'true' }, 'to'), to));
    function sync() {
      const f = state.filters;
      status.value = f.status; type.value = f.type; method.value = f.method; payment.value = f.payment; driver.value = f.driver; zone.value = f.zone; from.value = f.from; to.value = f.to;
      if (document.activeElement !== search) search.value = f.q;
    }
    sync();
    return { el: node, sync };
  }
  function openFiltersDrawer() {
    const controls = buildControls(state.drivers || []);
    const body = el('div', { class: 'drawer__section' }, el('h3', null, 'Show orders that match'), controls.el);
    state.drawer.kind = 'filters';
    drawer.open({ title: 'Filters', body, size: 'md', onClose: () => { if (state.drawer.kind === 'filters') state.drawer.kind = null; },
      footer: [el('button', { type: 'button', class: 'btn btn--ghost', 'data-testid': 'orders-clear', on: { click: () => { clearFilters(); controls.sync(); } } }, 'Clear filters'),
        el('button', { type: 'button', class: 'btn btn--primary', 'data-testid': 'orders-filters-done', on: { click: () => drawer.close() } }, 'Show orders')] });
  }
  function chips(ctx) {
    const f = state.filters, out = [];
    const chip = (key, text) => el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'orders-chip', 'data-filter': key, on: { click: () => { const p = {}; p[key] = ''; setFilters(p); } } },
      text, html(MDM.icon('x', 16)), el('span', { class: 'sr-only' }, ', remove this filter'));
    if (f.status) out.push(chip('status', 'Status: ' + MDM.STATUS[f.status].label));
    if (f.type) out.push(chip('type', 'Type: ' + label(TYPES, f.type)));
    if (f.method) out.push(chip('method', 'Delivery: ' + label(METHODS, f.method)));
    if (f.payment) out.push(chip('payment', 'Payment: ' + MDM.PAYMENT[f.payment].label));
    if (f.driver) out.push(chip('driver', 'Driver: ' + (f.driver === 'none' ? 'none' : F.driverName(f.driver, ctx.drivers) || f.driver)));
    if (f.zone) out.push(chip('zone', 'Zone: ' + MDM.geo.zoneLabel(f.zone)));
    if (f.from) out.push(chip('from', 'From ' + F.fmtDay(f.from)));
    if (f.to) out.push(chip('to', 'To ' + F.fmtDay(f.to)));
    if (f.q) out.push(chip('q', 'Search: ' + f.q));
    if (f.customer) out.push(chip('customer', 'Customer: ' + (ctx.customer ? ctx.customer.name : f.customer)));
    if (f.account) out.push(chip('account', 'Business: ' + (ctx.accountName[f.account] || f.account)));
    if (f.batch) out.push(chip('batch', 'Bulk: ' + (ctx.batchCode[f.batch] || f.batch)));
    if (out.length) out.push(el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'orders-clear', on: { click: clearFilters } }, 'Clear filters'));
    return out;
  }

  // ---- List -----------------------------------------------------------------------------------------------------------------
  async function render() {
    if (!state.alive) return;
    const f = state.filters;
    const [orders, drivers, customer, accounts, batches, settings] = await Promise.all([
      MDM.store.list('orders'), MDM.store.list('drivers'), f.customer ? MDM.store.get('customers', f.customer) : null,
      MDM.store.list('business_accounts'), MDM.store.list('batches'), MDM.store.settings()]);
    if (!state.alive) return;
    state.settings = settings; state.drivers = drivers;
    const ctx = { drivers, customer, accountName: {}, batchCode: {}, batchById: {} };
    accounts.forEach(a => { ctx.accountName[a.id] = a.name; });
    batches.forEach(b => { ctx.batchCode[b.id] = b.code; ctx.batchById[b.id] = b; });
    const base = applyFilters(orders, ctx, true);
    const gone = applyFilters(await MDM.store.list('orders', { deleted: true }), ctx, true);
    if (!state.alive) return;
    state.slots.tabs.querySelectorAll('[data-tab]').forEach(t => {
      const def = TABS.find(x => x.value === t.dataset.tab);
      const n = def.value === 'deleted' ? gone.length : base.filter(def.test).length;
      t.setAttribute('aria-selected', f.tab === def.value ? 'true' : 'false');
      t.querySelector('.tab__count').textContent = def.value === 'all' || def.value === 'done' || def.value === 'active' ? String(n) : (n ? String(n) : '');
      t.classList.toggle('is-hot', def.value !== 'all' && def.value !== 'done' && def.value !== 'active' && def.value !== 'deleted' && n > 0);
    });
    // Eleven queues do not fit a phone: bring the chosen tab into view inside the scrolling tab bar when the tab changes.
    // The view eases in when it is first mounted and the list when the tab changes; data re-renders do not replay it.
    const entering = state.lastTab === null ? 'view' : state.lastTab !== f.tab ? 'tab' : null;
    if (state.lastTab !== f.tab) {
      state.lastTab = f.tab;
      const bar = state.slots.tabs, cur = bar.querySelector('[aria-selected="true"]');
      if (cur) { const br = bar.getBoundingClientRect(), cr = cur.getBoundingClientRect(); if (cr.left < br.left || cr.right > br.right) bar.scrollLeft += (cr.left - br.left) - (br.width - cr.width) / 2; }
    }
    const rows = f.tab === 'deleted' ? gone : applyFilters(orders, ctx, false);
    const pages = Math.max(1, Math.ceil(rows.length / PAGE));
    if (state.page >= pages) state.page = pages - 1;
    const from = state.page * PAGE, slice = rows.slice(from, from + PAGE);
    state.controls.sync();
    state.slots.chips.replaceChildren(...chips(ctx));
    const n = activeCount();
    state.slots.filtersBtn.replaceChildren(html(MDM.icon('filter', 16)), n ? 'Filters · ' + n : 'Filters');
    const board = f.view === 'board';
    state.slots.tabs.hidden = board; state.slots.table.hidden = board; state.slots.board.hidden = !board;
    state.slots.viewSwitch.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', b.dataset.view === f.view ? 'true' : 'false'));
    const narrow = window.innerWidth < 1400;
    const cols = F.columnsFor({ narrow });
    if (board) {
      const [zones, attendance] = await Promise.all([MDM.store.list('zones'), MDM.store.list('attendance')]);
      if (!state.alive) return;
      const onDuty = {}; attendance.filter(a => !a.outAt).forEach(a => { onDuty[a.staffId] = true; });
      renderBoard(base, Object.assign({}, ctx, { zones, onDuty }));
    } else if (!slice.length) {
      state.slots.table.replaceChildren(F.emptyBlock('No orders match.', f.tab !== 'all' ? 'Nothing in "' + label(TABS, f.tab) + '" right now.' : 'Try a wider date range or clear a filter.',
        activeCount() ? el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'orders-empty-clear', on: { click: clearFilters } }, 'Clear filters') : null));
    } else {
      const prev = el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'orders-prev', disabled: state.page === 0, on: { click: () => { state.page -= 1; render(); } } }, 'Previous');
      const next = el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'orders-next', disabled: state.page >= pages - 1, on: { click: () => { state.page += 1; render(); } } }, 'Next');
      state.slots.table.replaceChildren(
        el('div', { class: 'table-wrap' }, f.tab === 'deleted' ? deletedTable(slice, { drivers, narrow })
          : el('table', { class: 'table table--stack', 'data-testid': 'orders-table' }, F.orderTableHead(cols), el('tbody', null, slice.map(o => F.orderRow(o, cols, { drivers, narrow }))))),
        el('div', { class: 'pagination', 'data-testid': 'orders-pagination' },
          el('span', null, 'Showing ' + (from + 1) + ' to ' + (from + slice.length) + ' of ' + rows.length),
          el('div', { class: 'pagination__actions' }, el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'orders-export', on: { click: () => exportRows(rows, ctx) } }, html(MDM.icon('download', 16)), 'Export CSV'), prev, next)));
    }
    if (entering && MDM.motion) MDM.motion.enter(entering === 'view' ? state.host : board ? state.slots.board : state.slots.table);
    if (state.drawer.kind === 'order' && state.drawer.id) await renderOrderDrawer();
  }
  function exportRows(rows, ctx) {
    // The Deleted tab's file says so: when, by whom and why.
    const gone = rows.some(o => o.deleted);
    const head = ['Order', 'Created', 'Type', 'Service level', 'Customer', 'Phone', 'Business', 'Collection', 'Extra collections', 'Delivery method', 'Delivery', 'Packages', 'Total MVR', 'Price', 'Payment', 'Cash to collect MVR', 'Cash status', 'Status', 'Driver']
      .concat(gone ? ['Deleted', 'Deleted by', 'Reason'] : []);
    F.downloadCsv([head].concat(rows.map(o => [o.code, o.createdAt.slice(0, 16).replace('T', ' '), F.typeLabel(o), F.LEVEL[o.serviceLevel] || 'Normal', o.customer.name, o.customer.phone, ctx.accountName[o.accountId] || '',
      (o.collection || {}).address || '', (o.extraCollections || []).length, F.methodText(o), (o.delivery || {}).address || '', (o.packages || []).length, o.totals.total, (o.pricing || {}).status === 'confirmed' ? 'Confirmed' : 'Estimated',
      (MDM.PAYMENT[(o.payment || {}).status] || {}).label || '', o.cod ? o.cod.amount : '', o.cod ? ((MDM.COD_STATUS[o.cod.status] || {}).label || o.cod.status) : '',
      MDM.STATUS[o.status].label, F.driverName(o.driverId, ctx.drivers)].concat(gone ? (o.deleted ? [String(o.deleted.at || '').slice(0, 16).replace('T', ' '), F.byLabel(o.deleted.by), MDM.deletedReason(o)] : ['', '', '']) : []))),
      (gone ? 'mdm-deleted-orders-' : 'mdm-orders-') + dayKey(new Date()) + '.csv');
    toast('Exported ' + plural(rows.length, 'order'), 'ok');
  }
  // Orders, Deleted: the order as the list shows it, then who deleted it, when and why, and Restore. A row opens the order, read only.
  function deletedTable(rows, ctx) {
    const cols = ['code', 'customer', 'route', 'status'];
    const head = F.orderTableHead(cols);
    head.firstChild.append(el('th', { scope: 'col' }, 'Deleted'), el('th', { scope: 'col' }, 'Reason'), el('th', { scope: 'col' }, el('span', { class: 'sr-only' }, 'Restore')));
    return el('table', { class: 'table table--stack', 'data-testid': 'orders-table', 'data-deleted': 'true' }, head, el('tbody', null, rows.map(o => {
      const tr = F.orderRow(o, cols, ctx), d = o.deleted || {};
      tr.append(el('td', { 'data-label': 'Deleted', 'data-testid': 'orders-deleted-when' }, fmtDate(d.at), el('span', { class: 'table__sub', 'data-testid': 'orders-deleted-by' }, 'by ' + F.byLabel(d.by))),
        el('td', { 'data-label': 'Reason', 'data-testid': 'orders-deleted-reason' }, MDM.deletedReason(o)),
        el('td', { class: 'table__actions' }, smallBtn('Restore', 'orders-restore', () => restoreOrder(o))));
      return tr;
    })));
  }

  // ---- Drawer building blocks ---------------------------------------------------------------------------------------------
  const sec = (title, testid, ...children) => el('div', { class: 'drawer__section', 'data-testid': testid }, el('h3', null, title), children);
  const row = (k, value, opts) => (value == null || value === '') ? null : el('div', { class: 'rate-table__row' }, el('div', { class: 'rate-table__label' }, k), el('div', { class: 'rate-table__value' + (opts && opts.mono ? ' mono' : '') }, value));
  const rowNode = (k, node) => el('div', { class: 'rate-table__row' }, el('div', { class: 'rate-table__label' }, k), el('div', { class: 'rate-table__value' }, node));
  const badgeNode = (kind, text, attrs) => html(MDM.ui.badge(kind, text, attrs));
  const smallBtn = (text, testid, fn, cls) => el('button', { type: 'button', class: 'btn btn--sm ' + (cls || 'btn--secondary'), 'data-testid': testid, on: { click: () => act(fn) } }, text);
  function person(name, ph) { return [trim(name), ph ? phone.format(ph) : ''].filter(Boolean).join(' · '); }
  function contactLinks(ph) {
    const l = phone.links(ph);
    return l ? el('small', { class: 'contact-links' }, el('a', { href: l.tel }, 'Call'), ' · ', el('a', { href: l.wa, target: '_blank', rel: 'noopener' }, 'WhatsApp'), ' · ', el('a', { href: l.viber, 'data-testid': 'contact-viber' }, 'Viber'), ' · ', el('a', { href: l.sms }, 'SMS')) : null;
  }
  function bankName(id) { const b = ((state.settings || {}).banks || []).find(x => x.id === id); return b ? b.name : (id === 'other' ? 'Other bank' : (id || '')); }
  function thumbButton(file, text) {
    if (!file || !/^image\//.test(file.type || '')) return null;
    return el('button', { type: 'button', class: 'thumb-btn', 'data-testid': 'drawer-photo', 'data-kind': file.kind, 'aria-label': 'Open ' + text, title: text, on: { click: () => showImage(file.dataUrl, text) } }, el('img', { class: 'thumb', src: file.dataUrl, alt: '' }));
  }
  function showImage(src, title) {
    const dlg = el('dialog', { class: 'dialog dialog--wide', 'data-testid': 'image-dialog', 'aria-label': title });
    dlg.append(el('div', { class: 'dialog__body' }, el('p', { class: 'image-dialog__title' }, title), el('img', { src, alt: title })),
      el('div', { class: 'dialog__footer' }, el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'image-dialog-close', on: { click: () => dlg.close() } }, 'Close')));
    dlg.addEventListener('close', () => dlg.remove());
    dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });
    document.body.appendChild(dlg);
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }
  // A button that runs an action and carries extra attributes (data-package-id, data-charge-id) for the row it belongs to.
  const rowBtn = (text, testid, fn, cls, attrs) => el('button', Object.assign({ type: 'button', class: 'btn btn--sm ' + (cls || 'btn--secondary'), 'data-testid': testid, on: { click: () => act(fn) } }, attrs || {}), text);
  const sum = (list, f) => (list || []).reduce((t, x) => t + (Number(f ? f(x) : x) || 0), 0);
  const jettyLabel = v => (v === 'unsure' ? 'Jetty to be confirmed' : label(MDM.geo.terminals(), v));
  const vesselLabel = v => label(MDM.VESSEL_TYPES, v);
  function departureText(b) { return [b.departureDate ? F.fmtDay(b.departureDate) : '', b.departureTime || ''].filter(Boolean).join(', '); }
  // The vehicle charge the office usually adds (settings.rates.vehicle); empty when the rate card has none.
  const vehicleRate = () => { const v = Number((((state.settings || {}).rates) || {}).vehicle); return v > 0 ? Math.round(v) : null; };
  // Extra vehicle (§2.3): order.extraVehicle is the customer's request at booking; the charge is order.vehicleCharged (set by
  // store.addVehicleCharge, read with F.vehicleCharged) and its 'vehicle' price adjustments.
  const vehicleCharges = o => ((o.fees || {}).adjustments || []).filter(a => a.preset === 'vehicle');
  // '2 XL-size packages', '2 boxes and 1 XL-size package': what makes an order need a vehicle (§2.3).
  function bigPackagesText(o) {
    const count = sz => (o.packages || []).filter(p => p.size === sz).length;
    return [count('box') ? plural(count('box'), 'box', 'boxes') : '', count('xl') ? plural(count('xl'), 'XL-size package') : ''].filter(Boolean).join(' and ');
  }
  const chargeTitle = c => c.type === 'other' ? (c.description || 'Other charge') : label(MDM.CHARGE_TYPES, c.type);
  // A shop's receipts (client, 14/11/2026: more than one at a shop): 'receipt MVR 465', or 'receipts MVR 465 + MVR 190' once the
  // office added another in the price table. stopShop finds the shop a shopping stop belongs to.
  const moreReceipts = sh => ((sh && sh.extraReceipts) || []).filter(r => r && r.amount > 0);
  const receiptsText = (first, sh) => (moreReceipts(sh).length ? 'receipts ' : 'receipt ') + [first].concat(moreReceipts(sh).map(r => r.amount)).map(v => money(v)).join(' + ');
  function stopShop(o, s) {
    if (!s.shop) return null;
    const pkg = (o.packages || []).find(k => k.id === s.packageId), extra = s.collectionId ? (o.extraCollections || []).find(c => c.id === s.collectionId) : null;
    return pkg && pkg.shop ? pkg.shop : extra && extra.shop ? extra.shop : null;
  }
  // Runs `fn(dialogEl)` on the dialog MDM.ui.dialog just opened (it mounts synchronously), to link one field to another.
  function withDialog(promise, fn) {
    const dlg = Array.from(document.querySelectorAll('dialog[open]')).pop();
    if (dlg) { try { fn(dlg); } catch (e) { /* the dialog still works without the link */ } }
    return promise;
  }
  function nextStop(o, types) { return ((o.route && o.route.stops) || []).find(s => types.indexOf(s.type) >= 0 && ['done', 'failed', 'skipped'].indexOf(s.status) < 0) || null; }
  function openStops(o) { return ((o.route && o.route.stops) || []).filter(s => ['done', 'failed', 'skipped'].indexOf(s.status) < 0); }
  const isPaid = o => o.payment && o.payment.status === 'paid';

  // ---- Drawer sections -------------------------------------------------------------------------------------------------------
  // Banners for whatever needs a decision on this order, with the action right there.
  function alertsSection(o, ctx) {
    const out = [];
    const banner = (kind, title, body, actions, testid) => out.push(el('div', { class: 'alert alert--' + kind + ' drawer-alert', 'data-testid': testid }, html(MDM.icon(kind === 'danger' ? 'alert-circle' : 'alert-triangle', 16)),
      el('div', { class: 'alert__body' }, el('div', { class: 'alert__title' }, title), body ? el('div', null, body) : null, actions && actions.length ? el('div', { class: 'drawer-alert__actions' }, actions) : null)));
    // A deleted order (client, 24/11/2026) says who deleted it, when and why, and nothing else needs a decision on it.
    if (o.deleted) {
      banner('danger', 'Deleted ' + fmtDate(o.deleted.at) + ' by ' + F.byLabel(o.deleted.by), [el('div', { 'data-testid': 'drawer-deleted-reason' }, MDM.deletedReason(o) || 'No reason given'),
        el('div', { class: 'muted small' }, 'It is on no list, report or tracking link. Restore it to work on it again.')], [smallBtn('Restore order', 'alert-restore', () => restoreOrder(o), 'btn--primary')], 'drawer-alert-deleted');
      return el('div', { class: 'drawer__section drawer-alerts', 'data-testid': 'drawer-alerts' }, out);
    }
    const est = o.estimate ? money(o.estimate.min) + (o.estimate.max !== o.estimate.min ? ' to ' + money(o.estimate.max) : '') : money(o.totals.total);
    // §2.3: the customer's Extra vehicle request is the first thing the operator sees on a request, whichever way it is priced.
    const charged = F.vehicleCharged(o);
    const big = bigPackagesText(o);
    const vehicle = o.status === 'requested' && (o.extraVehicle || charged) ? el('div', { class: 'vehicle-request', 'data-testid': 'drawer-extra-vehicle', 'data-requested': o.extraVehicle ? 'true' : 'false', 'data-charged': charged ? 'true' : 'false' },
      badgeNode(charged ? 'info' : 'warn', o.extraVehicle ? 'Extra vehicle requested' : 'Extra vehicle'),
      el('span', null, charged ? ' Vehicle charge added: ' + money(sum(vehicleCharges(o), a => a.amount)) + (big ? ' for ' + big : '') + '.'
        : ' For ' + (big || 'this order') + '. Add its charge before you confirm the price.')) : null;
    const vehicleBtn = !charged && (o.extraVehicle || (o.packages || []).some(p => p.needsVehicle)) ? smallBtn('Add extra vehicle charge', 'alert-vehicle-charge', () => addVehicleCharge(o)) : null;
    // Updates 17/10/2026: no package photo, so a driver is assigned straight away and the price is set from the proof of collection.
    if (o.status === 'requested' && MDM.priceAfterCollection(o)) {
      const sel = assignSelect(o, ctx, 'alert-assign-driver');
      banner('info', 'No package photo: assign a driver', [vehicle, el('span', null, 'Estimate ' + est + '. Price it from the driver\'s collection photo.')],
        [sel, smallBtn('Assign driver', 'alert-assign', () => assign(o, sel.value), 'btn--primary'), vehicleBtn, smallBtn('Confirm price now', 'alert-confirm-price', () => confirmPrice(o))].filter(Boolean), 'drawer-alert-price');
      out[out.length - 1].setAttribute('data-mode', 'assign');
    } else if (o.status === 'requested') {
      // Client 28/10/2026: the office may also assign a driver first (a shopping stop, a photo to check later); the price is then set
      // after collection, like an order without a package photo.
      const photos = (o.packages || []).map(p => thumbButton(ctx.fileById[p.photoId], 'package photo')).filter(Boolean);
      const sel = assignSelect(o, ctx, 'alert-assign-driver');
      banner('warn', 'Confirm the price', [vehicle, el('span', null, 'Estimate ' + est + '. ' + (photos.length ? 'Check the photo and confirm the price' : 'Confirm the price now') + ', or assign a driver and set it after collection.'),
        photos.length ? el('div', { class: 'thumbs' }, photos) : null],
      [vehicleBtn, smallBtn('Confirm price', 'alert-confirm-price', () => confirmPrice(o), 'btn--primary'), sel, smallBtn('Assign driver', 'alert-assign', () => assign(o, sel.value))].filter(Boolean), 'drawer-alert-price');
    }
    // Handed over to the office by the driver (client, 05/11/2026): it waits there, collected, for a driver to deliver it.
    if (MDM.waitingAtOffice(o) && o.atOffice) {
      const a = o.atOffice, sel = assignSelect(o, ctx, 'alert-office-driver');
      banner('info', 'At the office since ' + fmtDate(a.at), [el('div', null, 'Handed over by ' + (F.driverName(a.driverId, ctx.drivers) || 'the driver') + (a.remarks ? ': ' + a.remarks : '') + '.'),
        el('div', null, 'Give it to a driver for the delivery.')], [sel, smallBtn('Assign driver', 'alert-office-assign', () => assign(o, sel.value), 'btn--primary')], 'drawer-alert-office');
    }
    if (MDM.priceToFinalise(o)) {
      const proofIds = [].concat(...((o.route && o.route.stops) || []).filter(s => s.type === 'pickup' && s.proofPhotoId).map(s => s.proofPhotoIds || [s.proofPhotoId]));
      const ids = proofIds.concat((o.packages || []).map(p => p.photoId).filter(id => id && proofIds.indexOf(id) < 0));
      const photos = ids.filter((id, i) => ids.indexOf(id) === i).map(id => thumbButton(ctx.fileById[id], 'proof of collection')).filter(Boolean);
      const changed = (o.packages || []).some(p => p.sizeSource === 'driver');
      banner('warn', 'Finalise the price', [el('span', null, 'Estimate ' + est + ', now ' + money(o.totals.total) + (changed ? ' with the driver\'s category' : '') + '. ' +
          (o.status === 'delivered' ? 'The invoice goes out once you confirm.' : 'Confirm it from the collection photo.')),
        photos.length ? el('div', { class: 'thumbs' }, photos) : el('div', { class: 'muted small' }, 'No collection photo.')],
        [smallBtn('Finalise price', 'alert-finalise-price', () => confirmPrice(o), 'btn--primary')], 'drawer-alert-finalise');
    }
    if (F.returnPending(o)) {
      const c = o.cancellation || {}, prev = MDM.STATUS[c.previousStatus];
      banner('danger', 'Cancelled by ' + (ctx.account ? ctx.account.name : 'the business') + ': return pending',
        (prev ? 'It was ' + prev.label.toLowerCase() + '. ' : '') + (F.driverName(o.driverId, ctx.drivers) || 'The driver') + ' brings the package back to ' + ((o.collection || {}).address || 'the business') + '.',
        [smallBtn('Mark returned', 'alert-mark-returned', () => markReturned(o), 'btn--primary')], 'drawer-alert-return');
    }
    if (F.cashDifference(o)) {
      const v = o.cod.variance;
      banner('warn', 'Cash difference: ' + (v < 0 ? 'short by ' : 'over by ') + money(Math.abs(v)),
        'Collected ' + money(o.cod.collectedAmount) + ' of ' + money(o.cod.amount) + '. Settle it before paying the business.',
        MDM.admin.can('cash') ? [el('a', { class: 'btn btn--secondary btn--sm', href: '#/cash', 'data-testid': 'alert-open-cash' }, 'Open Cash & COD')] : null, 'drawer-alert-cash');
    }
    if (o.payment && o.payment.status === 'received') banner('info', 'Payment slip to verify', 'Declared ' + money(o.payment.paidAmount != null ? o.payment.paidAmount : o.totals.total) + ' from ' + (bankName(o.payment.bank) || 'a bank') + '. Check the statement first.',
      [smallBtn('Reject', 'alert-reject', () => rejectPayment(o)), smallBtn('Verify payment', 'alert-verify', () => verify(o), 'btn--primary')], 'drawer-alert-payment');
    if (o.status === 'failed') {
      const s = ((o.route && o.route.stops) || []).find(x => x.status === 'failed');
      const why = MDM.failReasonLabel(s);
      const photo = s && thumbButton(ctx.fileById[s.failPhotoId], 'photo from the attempt');
      banner('danger', (s && s.type === 'pickup' ? 'Collection' : 'Delivery') + ' failed' + (why ? ': ' + why.toLowerCase() : ''), [s && s.remarks ? el('div', null, 'Driver: ' + s.remarks) : null, photo ? el('div', { class: 'thumbs' }, photo) : null],
        [smallBtn('Decide what happens next', 'alert-resolve', () => resolveFailure(o, ctx), 'btn--primary')], 'drawer-alert-failed');
    }
    if (o.cancellation && o.cancellation.status === 'requested' && open(o)) banner('danger', 'Customer asked to cancel', (o.cancellation.reason || 'No reason given') + ' · ' + timeAgo(o.cancellation.requestedAt),
      [smallBtn('Decline', 'alert-cancel-reject', () => decideCancel(o, false)), smallBtn('Approve cancellation', 'alert-cancel-approve', () => decideCancel(o, true), 'btn--primary')], 'drawer-alert-cancel');
    if (o.priority && o.priority.status === 'requested' && open(o)) {
      const r = (o.priority.requests || []).slice().reverse().find(x => x.decision === 'pending') || {};
      banner('warn', 'Priority requested', [r.reason ? el('div', null, r.reason) : null, r.deadline ? el('div', null, 'Deadline: ' + r.deadline) : null, r.instructions ? el('div', null, 'Instructions: ' + r.instructions) : null],
        [smallBtn('Reject', 'alert-priority-reject', () => decidePriority(o, 'rejected')), smallBtn('Approve', 'alert-priority-approve', () => decidePriority(o, 'approved'), 'btn--primary')], 'drawer-alert-priority');
    }
    return out.length ? el('div', { class: 'drawer__section drawer-alerts', 'data-testid': 'drawer-alerts' }, out) : null;
  }
  function summarySection(o, ctx) {
    const c = o.customer || {};
    const drv = ctx.drivers.find(d => d.id === o.driverId);
    const f = F.flags(o);
    return sec('Order', 'drawer-customer', el('div', { class: 'rate-table' },
      rowNode('Status', el('span', { class: 'row-flags' }, html(MDM.badgeFor(o.status)), f.map(x => badgeNode(x.kind, x.label, { 'data-flag': x.key })))),
      row('Request type', F.typeLabel(o)),
      rowNode('Delivery method', el('span', { 'data-testid': 'drawer-method', 'data-method': methodOf(o) }, MDM.deliveryMethodLabel(methodOf(o)))),
      row('Service level', F.LEVEL[o.serviceLevel] || 'Normal'),
      row('Schedule', F.scheduleText(o)),
      row('Received via', F.SOURCE[o.source] || o.source),
      rowNode('Customer', el('span', null, c.name || '', el('small', { class: 'mono' }, phone.format(c.phone)), contactLinks(c.phone))),
      row('Email', c.email),
      row('Notify by', F.NOTIFY[c.notify] || c.notify),
      // Roles without the Bulk orders or Business pages (office staff) get the matching orders list instead of a page they cannot open.
      o.accountId ? rowNode('Business account', el('a', { href: MDM.admin.can('business') ? '#/business/' + encodeURIComponent(o.accountId) : '#/orders?account=' + encodeURIComponent(o.accountId), 'data-testid': 'drawer-account-link' }, ctx.account ? ctx.account.name : 'View account')) : null,
      ctx.batch ? rowNode('Bulk order', el('a', { href: MDM.admin.can('bulk') ? '#/bulk/' + encodeURIComponent(ctx.batch.id) : '#/orders?batch=' + encodeURIComponent(ctx.batch.id), 'data-testid': 'drawer-batch-link' }, ctx.batch.code + ' · package ' + o.batchIndex + ' of ' + (ctx.batch.orderIds || []).length)) : null,
      drv ? rowNode('Driver', el('span', null, drv.name, el('small', { class: 'mono' }, phone.format(drv.phone)), contactLinks(drv.phone))) : null));
  }
  const DETAIL_LABELS = {
    carrier: 'Carrier', location: 'Pikpost location', postOffice: 'Post office', collectionCode: 'Collection code', collectBefore: 'Collect before', smsNote: 'SMS note',
    courierName: 'Courier', courierAddress: 'Courier office', trackingNo: 'Tracking number', ownerName: 'Owner name', ownerContact: 'Owner contact', shippingAddress: 'Shipping address', idNote: 'ID details',
    mode: 'Airport service', area: 'Airport area', flight: 'Flight', flightTime: 'Flight time', passengerName: 'Passenger', passengerPhone: 'Passenger phone', bags: 'Bags',
    task: 'Task', organisation: 'Office or organisation', reference: 'Reference', details: 'Details', returnDocs: 'Bring documents back',
    shopName: 'Shop or godown', shopAddress: 'Shop or godown address', shopZone: 'Shop or godown area', proof: 'Proof of purchase', orderNo: 'Order or invoice number',
    paidByCustomer: 'Already paid', notes: 'Notes',
    tier: 'Size category', vesselType: 'Arriving on', boatName: 'Boat name', jetty: 'Arriving at', arrivalDate: 'Arrival date', arrivalTime: 'Arrival time', senderName: 'Hands it over', senderPhone: 'Their number', fromIsland: 'Coming from',
  };
  function detailValue(k, v) {
    if (v === true) return 'Yes'; if (v === false) return 'No';
    if (k === 'carrier') return label(MDM.CARRIERS, v);
    if (k === 'location') return label(MDM.PIKPOST_LOCATIONS, v);
    if (k === 'postOffice') return label(MDM.POST_OFFICES, v);
    if (k === 'mode') return label(MDM.AIRPORT_MODES, v);
    if (k === 'area') return label(MDM.geo.airportPoints(), v);
    if (k === 'task') return label(MDM.OFFICE_TASKS, v);
    if (k === 'shopZone') return MDM.geo.zoneLabel(v);
    if (k === 'tier') return (MDM.pricing.businessTiers(state.settings).find(t => t.value === v) || {}).label || v;
    if (k === 'vesselType') return label(MDM.VESSEL_TYPES, v);
    if (k === 'jetty') return jettyLabel(v);
    if (k === 'senderPhone') return phone.format(v);
    if (k === 'proof') return { invoice: 'Invoice', quotation: 'Quotation and payment slip', order_no: 'Order number' }[v] || v;
    if (k === 'ownerContact' || k === 'passengerPhone') return phone.format(v);
    return String(v);
  }
  function detailsSection(o, ctx) {
    const d = o.details || {};
    // Shop & deliver keeps the shop, the item list and the budget as structured details (web app updates §1); everything else is a plain value.
    const SPECIAL = ['shop', 'items', 'budget'];
    const keys = Object.keys(d).filter(k => SPECIAL.indexOf(k) < 0 && d[k] != null && d[k] !== '' && typeof d[k] !== 'object');
    const shop = d.shop && typeof d.shop === 'object' ? d.shop : null;
    const rows = [];
    if (shop) {
      rows.push(row('Shop', shop.name || 'Any shop, chosen on the call'), row('Shop address', [shop.address, shop.zone ? MDM.geo.zoneLabel(shop.zone) : ''].filter(Boolean).join(' · ')));
      if (shop.phone) rows.push(rowNode('Shop phone', el('span', null, el('span', { class: 'mono' }, phone.format(shop.phone)), contactLinks(shop.phone))));
    }
    if (d.budget != null && d.budget !== '') rows.push(row('Budget', money(d.budget), { mono: true }));
    keys.forEach(k => rows.push(row(DETAIL_LABELS[k] || k.replace(/([A-Z])/g, ' $1').toLowerCase().replace(/^./, c => c.toUpperCase()), detailValue(k, d[k]))));
    // A boat collection booked before its time was known (20/11/2026).
    if (o.requestType === 'boat_collect' && !d.arrivalTime) rows.push(row('Arrival time', 'To be confirmed'));
    const shopItems = Array.isArray(d.items) && d.items.length ? el('div', { class: 'stack-2 item-list' }, el('h4', null, 'Items to buy (' + d.items.length + ')'),
      el('div', { class: 'list', 'data-testid': 'drawer-items' }, d.items.map((i, n) => el('div', { class: 'list__item', 'data-testid': 'drawer-item' },
        el('div', { class: 'list__main' }, el('div', { class: 'list__title' }, (n + 1) + '. ' + (i.name || 'Item')),
          i.details ? el('div', { class: 'list__meta' }, i.details) : null,
          i.instructions ? el('div', { class: 'list__meta' }, 'Note: ' + i.instructions) : null),
        // The sample photo the customer added (client, 06/11/2026).
        i.photoId ? thumbButton(((ctx && ctx.files) || []).find(f => f.id === i.photoId), 'Sample photo: ' + (i.name || 'item')) : null,
        el('div', { class: 'list__aside mono' }, '× ' + (i.qty || 1)))))) : null;
    const storeItems = o.items && o.items.length ? el('div', { class: 'list' }, o.items.map(i => el('div', { class: 'list__item' }, el('div', { class: 'list__main' }, el('div', { class: 'list__title' }, i.qty + ' × ' + i.name)), el('div', { class: 'list__aside mono' }, money(i.total))))) : null;
    if (!rows.filter(Boolean).length && !shopItems && !storeItems) return null;
    const edit = o.requestType === 'postal' && open(o) ? el('div', { class: 'row row--wrap' }, smallBtn('Edit collection details', 'drawer-edit-postal', () => editPostal(o), 'btn--secondary'))
      : o.requestType === 'boat_collect' && open(o) ? el('div', { class: 'row row--wrap' }, smallBtn('Edit boat details', 'drawer-edit-boat', () => editBoat(o), 'btn--secondary'))
      : o.service === 'shop' && open(o) ? el('div', { class: 'row row--wrap' }, smallBtn(shopItems ? 'Edit items' : 'Add items', 'drawer-edit-items', () => editItems(o), 'btn--secondary')) : null;
    return sec(F.typeLabel(o) + ' details', 'drawer-details', rows.filter(Boolean).length ? el('div', { class: 'rate-table' }, rows) : null, shopItems, storeItems, edit);
  }
  // What to buy on a Shop & Deliver order, after it was placed (client, 30/11/2026: "how to edit the quantity of the shopping item,
  // or add items after the order is created"): each item's name, quantity, details and note, items added or taken off.
  // store.editShopItems keeps the driver's shopping list in step and records the change. An item's sample photo stays with it.
  async function editItems(o) {
    o = await fresh(o);
    const formDialog = (MDM.admin.kit || {}).formDialog;
    if (!formDialog) return;
    const blank = () => ({ name: '', details: '', qty: 1, instructions: '' });
    // An order whose items were only typed as one line (older orders, a list from a call) starts from that line, an item per comma,
    // so saving keeps them (30/11/2026: it started empty and saving replaced the driver's list). "Name ×2 (note)" is read back.
    const shopPkg = (o.packages || []).find(k => k.shop);
    const typed = String((shopPkg && shopPkg.shop.list) || (o.details || {}).list || '');
    const fromText = s => { const m = /^(.*?)\s*×\s*(\d+)\s*(?:\((.*)\))?$/.exec(s); return m ? { name: m[1].trim(), details: '', qty: Number(m[2]) || 1, instructions: (m[3] || '').trim() } : { name: s, details: '', qty: 1, instructions: '' }; };
    const rows = ((o.details || {}).items || []).length ? o.details.items.map(it => Object.assign({}, it)) : typed.split(/,|\n/).map(x => x.trim()).filter(Boolean).map(fromText);
    if (!rows.length) rows.push(blank());
    const list = el('div', { class: 'items-edit', 'data-testid': 'items-edit-list' });
    const box = (value, attrs, key, it) => el('input', Object.assign({ class: 'input', type: 'text', value: value == null ? '' : String(value), on: { input: e => { it[key] = e.target.value; } } }, attrs));
    function draw() {
      list.replaceChildren(...rows.map((it, i) => el('div', { class: 'items-edit__row', 'data-testid': 'items-edit-row' },
        el('span', { class: 'items-edit__num' }, (i + 1) + '.'),
        box(it.name, { class: 'input items-edit__name', placeholder: 'Item', 'aria-label': 'Item ' + (i + 1), 'data-testid': 'items-edit-name' }, 'name', it),
        box(it.qty || 1, { class: 'input items-edit__qty', type: 'number', min: '1', max: '999', step: '1', inputmode: 'numeric', 'aria-label': 'Quantity of item ' + (i + 1), 'data-testid': 'items-edit-qty' }, 'qty', it),
        el('button', { type: 'button', class: 'btn btn--ghost btn--sm items-edit__remove', 'data-testid': 'items-edit-remove', disabled: rows.length < 2, 'aria-label': 'Remove item ' + (i + 1),
          on: { click: () => { rows.splice(i, 1); draw(); } } }, 'Remove'),
        box(it.details, { class: 'input items-edit__details', placeholder: 'Details: colour, size, brand', 'aria-label': 'Details of item ' + (i + 1), 'data-testid': 'items-edit-details' }, 'details', it),
        box(it.instructions, { class: 'input items-edit__note', placeholder: 'Note for the driver', 'aria-label': 'Note for item ' + (i + 1), 'data-testid': 'items-edit-note' }, 'instructions', it))));
    }
    draw();
    const add = el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'items-edit-add', on: { click: () => {
      rows.push(blank()); draw();
      const names = list.querySelectorAll('[data-testid="items-edit-name"]'); if (names.length) names[names.length - 1].focus();
    } } }, 'Add an item');
    const error = el('p', { class: 'field__error', role: 'alert', 'data-testid': 'items-edit-error', hidden: true });
    let saved = null;
    const ok = await formDialog({ title: 'Items to buy · ' + o.code, message: 'Changes are recorded with your name. The driver sees the new list.', wide: true, okLabel: 'Save items', testid: 'items-edit',
      content: [list, el('div', null, add), error],
      onOk: async () => {
        const items = rows.filter(it => String(it.name || '').trim());
        if (!items.length) { error.textContent = 'Keep at least one item to buy'; error.hidden = false; return false; }
        saved = await MDM.store.editShopItems(o.id, items, { by: by() });
        return true;
      } });
    if (ok && saved) toast('Items to buy saved', 'ok');
  }
  // Postal and courier details the office corrects (client, 01/11/2026): the carrier's own fields, as the request form asks them. A new
  // Pikpost location or post office moves the collection there too (store.modifyOrder keeps the packages and the route in step).
  const POSTAL_EDIT = {
    redbox_maafannu: ['collectionCode', 'collectBefore', 'trackingNo'],
    redbox_main: ['trackingNo', 'ownerName', 'ownerContact', 'shippingAddress'],
    pikpost: ['location', 'collectionCode', 'collectBefore', 'trackingNo'],
    post_office: ['postOffice', 'trackingNo', 'collectionCode', 'ownerName', 'ownerContact', 'shippingAddress'],
    courier: ['courierName', 'trackingNo', 'ownerName', 'ownerContact'],
    dhl: ['trackingNo', 'ownerName', 'ownerContact'],
  };
  async function editPostal(o) {
    o = await fresh(o);
    const d = o.details || {};
    const keys = (POSTAL_EDIT[d.carrier] || ['trackingNo', 'collectionCode', 'ownerName', 'ownerContact']).concat(['idNote']);
    const FIELD = {
      location: { label: 'Pikpost location', type: 'select', options: MDM.PIKPOST_LOCATIONS.map(x => ({ value: x.value, label: x.label })), required: true },
      postOffice: { label: 'Post office', type: 'select', options: MDM.POST_OFFICES.map(x => ({ value: x.value, label: x.label })), required: true },
      courierName: { label: 'Courier', type: 'text' },
      collectionCode: { label: 'Collection code', type: 'text' },
      collectBefore: { label: 'Collect before', type: 'datetime-local' },
      trackingNo: { label: 'Tracking number', type: 'text' },
      ownerName: { label: 'Owner name', type: 'text' },
      ownerContact: { label: 'Owner contact', type: 'tel', intl: true },
      shippingAddress: { label: 'Shipping address', type: 'text' },
      idNote: { label: 'Note for the driver', type: 'textarea', rows: 2 },
    };
    const valueOf = k => k === 'collectBefore' ? String(d.collectBefore || '').replace(' ', 'T') : k === 'idNote' ? (d.idNote || d.smsNote || '') : (d[k] == null ? '' : d[k]);
    const v = await dialog({ title: 'Collection details · ' + o.code, message: (label(MDM.CARRIERS, d.carrier) || 'Carrier') + '. Changes are recorded with your name.', okLabel: 'Save details',
      fields: keys.map(k => Object.assign({ name: k, value: valueOf(k) }, FIELD[k])) });
    if (!v) return;
    const details = {};
    keys.forEach(k => {
      const next = k === 'collectBefore' ? String(v[k] || '').replace('T', ' ') : k === 'ownerContact' ? (phone.normalize(v[k]) || trim(v[k])) : v[k];
      if (String(next == null ? '' : next) !== String(k === 'idNote' ? valueOf(k) : d[k] == null ? '' : d[k])) details[k] = next;
    });
    const patch = { details };
    const loc = d.carrier === 'pikpost' && MDM.PIKPOST_LOCATIONS.find(x => x.value === v.location);
    const po = d.carrier === 'post_office' && MDM.POST_OFFICES.find(x => x.value === v.postOffice);
    if (loc && v.location !== d.location) patch.collection = { address: 'Pikpost locker, ' + loc.label, zone: loc.zone };
    if (po && v.postOffice !== d.postOffice) patch.collection = { address: po.label, zone: po.zone };
    const upd = await MDM.store.modifyOrder(o.id, patch, by());
    toast((upd.changes || []).length > (o.changes || []).length ? 'Collection details saved' : 'Nothing changed', 'ok');
  }
  // Boat collection details the office corrects (client, 25/11/2026: "this boat was supposed to arrive to North Harbour in Malé but it
  // went to Hulhumalé"; the zone could be changed, not the jetty). A new jetty or boat name moves the collection there, as the request
  // form sets it (the jetty and the boat's name, in the jetty's area); store.modifyOrder keeps the packages and the stops still to do in
  // step and records each change with who made it.
  const BOAT_EDIT = ['vesselType', 'boatName', 'jetty', 'arrivalDate', 'arrivalTime', 'senderName', 'senderPhone', 'fromIsland'];
  async function editBoat(o) {
    o = await fresh(o);
    const d = o.details || {}, c = o.collection || {};
    const jetties = MDM.geo.jetties();
    const v = await dialog({ title: 'Boat details · ' + o.code, message: 'Changes are recorded with your name. A new jetty moves the collection there.', okLabel: 'Save details', testid: 'boat-edit',
      fields: [
        { name: 'vesselType', label: 'Arriving on', type: 'select', options: MDM.VESSEL_TYPES.map(x => ({ value: x.value, label: x.label })), value: d.vesselType || '' },
        { name: 'boatName', label: 'Boat, ferry or speedboat name', required: true, value: d.boatName || '' },
        { name: 'jetty', label: 'Arriving at', type: 'select', required: true, placeholder: 'Choose the harbour or jetty', options: jetties.map(j => ({ value: j.value, label: j.label })), value: d.jetty || '' },
        { name: 'arrivalDate', label: 'Arrival date', type: 'date', value: d.arrivalDate || '' },
        { name: 'arrivalTime', label: 'Arrival time', type: 'time', value: d.arrivalTime || '', hint: 'Leave empty if not known yet' },
        { name: 'senderName', label: 'Who hands it over', value: d.senderName || '' },
        { name: 'senderPhone', label: 'Their number', type: 'tel', intl: true, value: d.senderPhone || '' },
        { name: 'fromIsland', label: 'Coming from', value: d.fromIsland || '' },
      ] });
    if (!v) return;
    const details = {};
    BOAT_EDIT.forEach(k => {
      const next = k === 'senderPhone' ? (phone.normalize(v[k]) || trim(v[k])) : trim(v[k]);
      if (next !== trim(d[k])) details[k] = next;
    });
    const patch = { details };
    const boat = trim(v.boatName), j = jetties.find(x => x.value === v.jetty);
    // The collection place follows the jetty and the boat's name; its contact follows the person handing it over when it was theirs.
    const placeOf = (jt, name) => (jt.unsure ? 'Jetty to be confirmed' : jt.label) + (name ? ', ' + name : '');
    const oldJetty = jetties.find(x => x.value === d.jetty);
    if (j && (v.jetty !== d.jetty || boat !== trim(d.boatName))) {
      patch.collection = { address: placeOf(j, boat), zone: j.zone };
      // An address someone typed over the jetty (neither the jetty's place nor empty) is kept apart from the jetty's own.
      if (c.address && oldJetty && c.address !== placeOf(oldJetty, trim(d.boatName)) && v.jetty === d.jetty) delete patch.collection.address;
    }
    const contactWas = trim(d.senderName) || trim(d.boatName) || 'Boat crew', contactNow = trim(v.senderName) || boat || 'Boat crew';
    if (contactNow !== contactWas && (!c.contactName || c.contactName === contactWas)) patch.collection = Object.assign({}, patch.collection, { contactName: contactNow });
    if ('senderPhone' in details && details.senderPhone && (!c.contactPhone || c.contactPhone === trim(d.senderPhone))) patch.collection = Object.assign({}, patch.collection, { contactPhone: details.senderPhone });
    const upd = await MDM.store.modifyOrder(o.id, patch, by());
    const islandMoved = patch.collection && patch.collection.zone && MDM.geo.island(patch.collection.zone) !== MDM.geo.island(c.zone);
    toast((upd.changes || []).length > (o.changes || []).length ? 'Boat details saved' + (islandMoved ? '. The collection is now in ' + MDM.geo.zoneLabel(patch.collection.zone) + ': check the price' : '') : 'Nothing changed', 'ok');
  }
  // Where the package is handed over: a home address, or the jetty / cargo counter / airport point of the delivery method (§3).
  function deliverToBlock(o) {
    const d = o.delivery || {}, m = methodOf(o);
    const recipient = el('div', { class: 'addr__meta' }, person(d.recipientName, d.recipientPhone));
    const note = d.instructions ? el('div', { class: 'addr__note' }, d.instructions) : null;
    if (m === 'home') {
      const meet = d.meetAt && d.zone !== 'airport' ? label(MDM.geo.meetAtOptions(), d.meetAt) : (d.zone === 'airport' ? label(MDM.geo.airportPoints(), d.meetAt) : '');
      return el('div', { class: 'addr' }, el('div', { class: 'addr__label' }, 'Deliver to'), el('div', { class: 'addr__line' }, d.address || ''), el('div', { class: 'addr__meta' }, [MDM.geo.zoneLabel(d.zone), d.landmark, meet ? 'Meet at: ' + meet : ''].filter(Boolean).join(' · ')),
        recipient, note);
    }
    const end = MDM.deliveryEndpoint(d);
    // The endpoint address already names the jetty and vessel, the cargo counter, or the airport point and resort counter.
    const a = d.airport || {};
    const dest = m === 'boat' ? [d.boat && d.boat.island ? 'For ' + d.boat.island : '', d.boat && d.boat.address].filter(Boolean).join(' · ') : m === 'cargo' ? (d.cargo && d.cargo.island ? 'For ' + d.cargo.island : '')
      : [a.resort ? 'For ' + a.resort : '', a.speedboat ? 'speedboat ' + a.speedboat + (a.departureTime ? ' at ' + a.departureTime : '') : ''].filter(Boolean).join(' · ');
    return el('div', { class: 'addr' }, el('div', { class: 'addr__label' }, 'Hand over at · ' + MDM.deliveryMethodLabel(m)), el('div', { class: 'addr__line' }, end.address || d.address || ''),
      dest ? el('div', { class: 'addr__meta' }, dest) : null, recipient, note);
  }
  // Packages counted at a collection (round 4): the extra stop's by package.collectionId, the first collection's are the rest.
  function stopSizes(o, collectionId) {
    const ids = (o.extraCollections || []).map(c => c.id), n = {};
    (o.packages || []).forEach(p => { const at = ids.indexOf(p.collectionId) >= 0 ? p.collectionId : null; if (at === (collectionId || null)) n[p.size] = (n[p.size] || 0) + 1; });
    return ['bag', 'box', 'xl'].filter(k => n[k]).map(k => n[k] + ' × ' + MDM.pricing.sizeLabel(k)).join(', ');
  }
  // Multi collection (updates 17/10/2026): each extra point is collected from or bought at, then everything goes to the one delivery.
  function extraCollectionBlock(o, c, n) {
    const sh = c.shop || {}, shop = c.kind === 'shop', sizes = stopSizes(o, c.id);
    return el('div', { class: 'addr', 'data-testid': 'drawer-extra-collection', 'data-kind': c.kind },
      el('div', { class: 'addr__label' }, 'Collection ' + n + (shop ? ' · buy at a shop' : c.type && c.type !== 'home' ? ' · ' + ({ boat_collect: 'boat', shop_collect: 'shop or godown', postal: 'courier' }[c.type] || '') : '')),
      el('div', { class: 'addr__line' }, shop ? [MDM.shopName(sh), c.address].filter(Boolean).join(', ') : c.address || ''),
      sizes ? el('div', { class: 'addr__meta', 'data-testid': 'drawer-stop-sizes' }, 'Packages: ' + sizes) : null,
      el('div', { class: 'addr__meta' }, [MDM.geo.zoneLabel(c.zone), c.landmark].filter(Boolean).join(' · ')),
      shop ? (sh.phone ? el('div', { class: 'addr__meta' }, 'Shop phone ' + phone.format(sh.phone)) : null) : el('div', { class: 'addr__meta' }, person(c.contactName, c.contactPhone)),
      shop && sh.list ? el('div', { class: 'addr__note wrap-anywhere' }, 'To buy: ' + sh.list) : null,
      shop ? el('div', { class: 'addr__meta mono' }, (sh.budget ? 'Items agreed ' + money(sh.budget) : 'Items not agreed yet') + (sh.receiptTotal > 0 ? ' · ' + receiptsText(sh.receiptTotal, sh) : '')) : null,
      shop && sh.unavailable ? el('div', { class: 'addr__meta' }, 'If not available: ' + ({ call: 'call the customer', skip: 'skip it', closest: 'buy the closest match' }[sh.unavailable] || sh.unavailable)) : null,
      c.instructions ? el('div', { class: 'addr__note' }, c.instructions) : null);
  }
  function addressesSection(o) {
    const c = o.collection || {};
    const extra = o.extraCollections || [];
    return sec('Collection and delivery', 'drawer-addresses', el('div', { class: 'grid-2 addr-grid' },
      el('div', { class: 'addr', 'data-testid': 'drawer-collection' }, el('div', { class: 'addr__label' }, (extra.length ? 'Collection 1' : 'Collect from') + (c.label ? ' · ' + c.label : '')), el('div', { class: 'addr__line' }, c.address || ''),
        el('div', { class: 'addr__meta' }, [MDM.geo.zoneLabel(c.zone), c.landmark, c.preferredTime ? 'around ' + c.preferredTime : ''].filter(Boolean).join(' · ')),
        el('div', { class: 'addr__meta' }, person(c.contactName, c.contactPhone)), extra.length && stopSizes(o, null) ? el('div', { class: 'addr__meta', 'data-testid': 'drawer-stop-sizes' }, 'Packages: ' + stopSizes(o, null)) : null,
        c.instructions ? el('div', { class: 'addr__note' }, c.instructions) : null),
      extra.map((x, i) => extraCollectionBlock(o, x, i + 2)),
      deliverToBlock(o)),
      extra.length ? el('p', { class: 'muted small', style: { marginTop: '8px' }, 'data-testid': 'drawer-multi-note' }, plural(extra.length + 1, 'collection') + ', delivered together to one address.') : null,
      open(o) ? el('div', { class: 'row row--wrap', style: { marginTop: '12px' } }, smallBtn('Modify order', 'drawer-modify', () => modifyOrder(o)), methodOf(o) === 'home' ? methodBtn(o) : null) : null);
  }
  // Another delivery method for an order on its way (client, 05/11/2026): under the address for a home delivery, in the method's own
  // section for a boat, cargo or airport delivery.
  const methodBtn = o => open(o) && o.service !== 'store' ? smallBtn('Change delivery method', 'drawer-change-method', () => changeMethod(o)) : null;
  // ---- Delivery method details (§3.2 boat, §3.3 Maldivian Cargo, §3.4 airport), with the boat change log (§5.3) ----------------
  const BOAT_FIELD = { vesselType: 'Vessel', name: 'Name', departureDate: 'Departure date', departureTime: 'Departure time', jetty: 'Harbour or jetty', island: 'Island', address: 'Destination address', contact: 'Contact of the boat' };
  function boatValue(k, v) {
    if (v == null || v === '') return 'empty';
    if (k === 'vesselType') return vesselLabel(v) || v;
    if (k === 'jetty') return jettyLabel(v) || v;
    if (k === 'departureDate') return F.fmtDay(v);
    if (k === 'contact') return phone.format(v);
    return String(v);
  }
  function methodSection(o) {
    const d = o.delivery || {}, m = methodOf(o);
    if (m === 'home') return null;
    const receiver = rowNode('Receiver', el('span', null, d.recipientName || '', d.recipientPhone ? el('small', { class: 'mono' }, phone.format(d.recipientPhone)) : null, contactLinks(d.recipientPhone)));
    const labelsLink = el('a', { class: 'btn btn--ghost btn--sm', href: MDM.href('labels/?order=' + encodeURIComponent(o.id)), target: '_blank', rel: 'noopener', 'data-testid': 'drawer-method-labels' }, html(MDM.icon('printer', 16)), 'Print package labels');
    // A cancelled order keeps its method details for the record; the driver must not hand the package over (§5.5).
    const cancelled = o.status === 'cancelled' ? el('div', { class: 'alert alert--warn', 'data-testid': 'drawer-method-cancelled' }, html(MDM.icon('alert-triangle', 16)),
      el('div', { class: 'alert__body' }, 'Order cancelled: do not hand this package over' + (F.returnPending(o) ? '. It goes back to the business.' : '.'))) : null;
    if (m === 'boat') {
      const b = d.boat || {};
      const history = (b.history || []).slice().reverse();
      const pkgLabel = el('div', { class: 'pkg-label', 'data-testid': 'drawer-boat-label', 'aria-label': 'Package label details' },
        el('div', { class: 'pkg-label__title' }, 'Package label'),
        el('div', null, 'To: ' + [d.recipientName, d.recipientPhone ? phone.format(d.recipientPhone) : ''].filter(Boolean).join(', ')),
        el('div', null, 'Island: ' + (b.island || 'not given')),
        b.address ? el('div', null, 'Address: ' + b.address) : null,
        el('div', null, 'Vessel: ' + [vesselLabel(b.vesselType), b.name].filter(Boolean).join(' ') + (departureText(b) ? ', departs ' + departureText(b) : '')),
        el('div', null, 'Hand over at: ' + (jettyLabel(b.jetty) || 'not given')),
        el('div', null, 'Order: ', el('span', { class: 'mono' }, o.code)));
      const log = history.length ? el('div', { class: 'stack-2' }, el('h4', null, 'Boat changes (' + history.length + ')'),
        el('div', { class: 'list', 'data-testid': 'drawer-boat-history' }, history.map(h => el('div', { class: 'list__item', 'data-testid': 'drawer-boat-change' },
          el('div', { class: 'list__main' },
            el('div', { class: 'list__title' }, label(MDM.BOAT_CHANGE_REASONS, h.reason) || 'Boat details changed'),
            Object.keys(h.to || {}).map(k => el('div', { class: 'list__meta wrap-anywhere' }, (BOAT_FIELD[k] || k) + ': ' + boatValue(k, (h.from || {})[k]) + ' → ' + boatValue(k, h.to[k]))),
            h.note ? el('div', { class: 'list__meta' }, 'Note: ' + h.note) : null,
            el('div', { class: 'list__meta' }, F.byLabel(h.by))),
          el('div', { class: 'list__aside' }, fmtDate(h.at)))))) : null;
      return sec('Boat, ferry or speedboat delivery', 'drawer-delivery-method', el('div', { class: 'stack-4' }, cancelled,
        el('div', { class: 'rate-table', 'data-testid': 'drawer-boat' },
          row('Vessel', [vesselLabel(b.vesselType), b.name].filter(Boolean).join(' · ')),
          row('Departure', departureText(b)),
          b.jetty === 'unsure' ? rowNode('Harbour or jetty', el('span', { 'data-testid': 'drawer-boat-jetty-unsure' }, badgeNode('warn', 'Not sure'), el('small', null, 'Check the jetty with the customer, then update the boat details')))
            : row('Harbour or jetty', jettyLabel(b.jetty)),
          row('Destination island', b.island),
          row('Destination address', b.address),
          receiver,
          b.contact && phone.normalize(b.contact) !== phone.normalize(d.recipientPhone) ? rowNode('Contact of the boat', el('span', null, el('span', { class: 'mono' }, phone.format(b.contact)), contactLinks(b.contact))) : null,
          row('Instructions', d.instructions)),
        pkgLabel, log,
        el('div', { class: 'row row--wrap' }, open(o) ? smallBtn('Update boat details', 'drawer-update-boat', () => updateBoat(o), 'btn--secondary') : null, methodBtn(o), labelsLink)));
    }
    if (m === 'cargo') {
      const c = d.cargo || {};
      const fee = (o.fees || {}).cargo || 0;
      return sec('Maldivian Cargo delivery', 'drawer-delivery-method', el('div', { class: 'stack-4' }, cancelled,
        el('div', { class: 'rate-table', 'data-testid': 'drawer-cargo' },
          row('Drop at', c.counter || (MDM.geo.cargoCounter() || {}).label),
          row('Destination island', c.island),
          row('Name on the cargo', c.consignee),
          receiver,
          row('Instructions', d.instructions),
          // The amount is itemised once, in Pricing; here only whether it is charged, so the drawer never shows the fee twice.
          rowNode('Maldivian Cargo fee', el('span', { 'data-testid': 'drawer-cargo-fee', 'data-amount': String(fee) }, fee ? 'Charged once, see Pricing' : 'Not charged on this order'))),
        el('div', { class: 'row row--wrap' }, methodBtn(o), labelsLink)));
    }
    const a = d.airport || {};
    const fee = (o.fees || {}).airport || 0;
    return sec('Airport delivery', 'drawer-delivery-method', el('div', { class: 'stack-4' }, cancelled,
      el('div', { class: 'rate-table', 'data-testid': 'drawer-airport' },
        row('Collection point', label(MDM.geo.airportPoints(), a.point)),
        row('Resort counter or point', a.counter),
        row('Resort or destination', a.resort),
        row('Resort speedboat', a.speedboat),
        row('Departure', a.departureTime),
        receiver,
        row('Handover instructions', a.instructions),
        row('Delivery instructions', d.instructions),
        rowNode('Airport fee', el('span', { 'data-testid': 'drawer-airport-fee', 'data-amount': String(fee) }, fee ? 'Charged, see Pricing' : 'Not charged on this order'))),
      el('div', { class: 'row row--wrap' }, methodBtn(o), labelsLink)));
  }
  function packagesSection(o, ctx) {
    const shown = MDM.pricing.packageAmounts(o).amounts;
    const items = (o.packages || []).map((pkg, i) => {
      const lines = [];
      if (o.service === 'shop' && pkg.shop) {
        if (pkg.shop.list) lines.push('List: ' + pkg.shop.list);
        lines.push((pkg.shop.budget ? 'Items agreed ' + money(pkg.shop.budget) : 'Items not agreed yet') + ' · if unavailable: ' + ({ call: 'call the customer', skip: 'skip it', closest: 'buy the closest match' }[pkg.shop.unavailable] || pkg.shop.unavailable) + (pkg.shop.receiptTotal ? ' · ' + receiptsText(pkg.shop.receiptTotal, pkg.shop) : ''));
      } else if (pkg.dropoff && (o.packages || []).length > 1) lines.push('To ' + person(pkg.dropoff.recipient && pkg.dropoff.recipient.name, pkg.dropoff.recipient && pkg.dropoff.recipient.phone) + ' · ' + (pkg.dropoff.address || ''));
      if (pkg.tier) {
        // The store moves a re-categorised business package to the matching size category at the account's rate (§5.2), so the tier on
        // the package is current. A category the account never agreed falls back to the default rate card; say so.
        const t = MDM.pricing.businessTiers(state.settings).find(x => x.value === pkg.tier);
        const agreed = !!(ctx.account && ctx.account.rates && ctx.account.rates[pkg.tier] != null);
        lines.push('Business size category: ' + (t ? t.label : pkg.tier) + (pkg.tierRate != null ? ' · ' + (!ctx.account ? 'rate ' : agreed ? 'agreed rate ' : 'default rate, not agreed with the business ') + money(pkg.tierRate) : ''));
      }
      const tags = [];
      if (pkg.fragile) tags.push('Fragile'); if (pkg.needsVehicle) tags.push('Needs a vehicle'); if (o.service === 'business' && pkg.underOneFt === false) tags.push('Over 1 ft');
      const photo = [thumbButton(ctx.fileById[pkg.photoId], pkg.photoSource === 'driver' ? 'proof of collection' : 'package photo'),
        pkg.collectionPhotoId && pkg.collectionPhotoId !== pkg.photoId ? thumbButton(ctx.fileById[pkg.collectionPhotoId], 'proof of collection') : null].filter(Boolean);
      const canChange = (open(o) || correctable(o)) && o.service !== 'store';
      // Package information corrected after booking (client, 24/11/2026): what it is and fragile, a business order's size, reference
      // and cash, until the order is delivered. A package still to collect can come off the order (the store's rule,
      // MDM.packageRemovable). E-store orders keep their packages.
      const canEdit = open(o) && o.service !== 'store', canRemove = MDM.packageRemovable(o, pkg);
      const which = { 'data-package-id': pkg.id };
      return el('div', { class: 'list__item', 'data-testid': 'drawer-package', 'data-package-id': pkg.id, 'data-size': pkg.size },
        el('div', { class: 'list__main' },
          el('div', { class: 'list__title' }, (i + 1) + '. ' + MDM.pricing.sizeLabel(pkg.size) + (pkg.description ? ' · ' + pkg.description : '')),
          el('div', { class: 'list__meta' }, pkg.addedAt ? 'Added ' + fmtDate(pkg.addedAt) + ' by ' + F.byLabel(pkg.addedBy) : CATEGORY_SOURCE[pkg.sizeSource] || CATEGORY_SOURCE.estimate),
          lines.map(l => el('div', { class: 'list__meta' }, l)),
          tags.length ? el('div', { class: 'tags' }, tags.map(f => el('span', { class: 'tag' }, f))) : null,
          photo.length ? el('div', { class: 'thumbs' }, photo) : null),
        el('div', { class: 'list__aside' }, el('span', { class: 'mono' }, money(pkg.price ? shown[i] : 0)),
          canChange ? el('div', { class: 'row' }, rowBtn('Change category', 'drawer-change-category', () => changeCategory(o, pkg.id), 'btn--secondary', { 'data-package-id': pkg.id })) : null,
          canEdit || canRemove ? el('div', { class: 'row' },
            canEdit ? rowBtn('Edit', 'drawer-edit-package', () => editPackage(o, pkg.id, ctx), 'btn--secondary', Object.assign({ 'aria-label': 'Edit package ' + (i + 1) }, which)) : null,
            canRemove ? rowBtn('Remove', 'drawer-remove-package', () => removePackage(o, pkg.id), 'btn--ghost', Object.assign({ 'aria-label': 'Remove package ' + (i + 1) }, which)) : null) : null));
    });
    // A package on top of the booked ones (client, 20/11/2026): the customer hands one more over at the collection, or says so on
    // the phone. Until the order is delivered.
    const canAdd = open(o) && o.service !== 'store' && (o.packages || []).length > 0;
    return sec('Packages', 'drawer-packages', el('div', { class: 'list' }, items),
      canAdd ? el('div', { class: 'row row--wrap', style: { marginTop: '12px' } }, smallBtn('Add package', 'drawer-add-package', () => addPackage(o, ctx))) : null, categoryHistory(o));
  }
  // Category changes (§2.3) with the order total before and after: the store writes a price-history entry for each change ('Package
  // category changed: XL to Box', business packages included since it re-prices them itself); older orders fall back to o.changes.
  function categoryHistory(o) {
    const index = {}; (o.packages || []).forEach((p, i) => { index[p.id] = i + 1; });
    const priced = ((o.pricing || {}).history || []).filter(h => /^Package (category changed|size updated)/.test(h.note || ''));
    const rows = priced.length ? priced.map(h => ({ at: h.at, by: h.by, text: h.note.replace(/^Package category changed: /, 'Category changed: '),
      price: h.from === h.to ? 'Order total unchanged at ' + money(h.to) : 'Order total ' + money(h.from) + ' → ' + money(h.to) }))
      : (o.changes || []).filter(c => /^package .+ size$/.test(c.field)).map(c => {
        const id = c.field.replace(/^package /, '').replace(/ size$/, '');
        return { at: c.at, by: c.by, text: 'Package ' + (index[id] || '') + ': ' + MDM.pricing.sizeLabel(c.from) + ' to ' + MDM.pricing.sizeLabel(c.to), price: '' };
      });
    if (!rows.length) return null;
    return el('details', { class: 'history', open: true, 'data-testid': 'drawer-category-history' }, el('summary', null, 'Category changes (' + rows.length + ')'),
      el('div', { class: 'list' }, rows.slice().reverse().map(r => el('div', { class: 'list__item', 'data-testid': 'drawer-category-change' },
        el('div', { class: 'list__main' }, el('div', { class: 'list__title wrap-anywhere' }, r.text),
          r.price ? el('div', { class: 'list__meta', 'data-testid': 'drawer-category-price' }, r.price) : null, el('div', { class: 'list__meta' }, F.byLabel(r.by))),
        el('div', { class: 'list__aside' }, fmtDate(r.at))))));
  }
  // Photos show as thumbnails; other uploads (a PDF invoice, quotation or payment slip for a shop collection, §1.1) are listed with a
  // download link so the office can still open them.
  // A photo of the wrong package (client, 21/11/2026): every photo of a collection, a delivery or a failed attempt has "Remove", and
  // a receipt or bill that nothing rests on any more (MDM.photoRemovable). A proof the order no longer points to (its step was taken
  // back) says so, so it is not read as the current one; the only proof of a done step also has "Replace".
  const PROOF_KINDS = ['proof_collection', 'proof', 'failed', 'receipt', 'cargo_bill'];
  const proofStop = (o, f) => ['proof_collection', 'proof'].indexOf(f.kind) < 0 ? null
    : ((o.route && o.route.stops) || []).find(s => s.status === 'done' && (s.type === 'pickup' ? !s.shop && s.proofPhotoId === f.id && (s.proofPhotoIds || [f.id]).length === 1 : s.photoId === f.id)) || null;
  function filesSection(o, ctx) {
    const doc = id => (o.documents || []).find(d => d.fileId === id) || {};
    const item = id => (((o.details || {}).items) || []).find(i => i && i.photoId === id);
    const textOf = f => { const d = doc(f.id); if (f.kind === 'item_photo' && item(f.id)) return 'Sample photo: ' + item(f.id).name; return f.kind === 'document' ? [DOC_KIND[d.kind], d.name || f.name].filter(Boolean).join(': ') : (FILE_KIND[f.kind] || f.name); };
    const images = ctx.files.filter(f => /^image\//.test(f.type || ''));
    const others = ctx.files.filter(f => !/^image\//.test(f.type || '') && f.dataUrl);
    if (!images.length && !others.length) return null;
    const takenBack = ((o.route && o.route.stops) || []).some(s => (s.undone || []).length);
    return sec('Photos and documents', 'drawer-files',
      images.length ? el('div', { class: 'file-grid' }, images.map(f => {
        const text = textOf(f), old = PROOF_KINDS.indexOf(f.kind) >= 0 && !MDM.photoOnOrder(o, f.id), s = proofStop(o, f);
        return el('figure', { class: ['file-grid__item', old && 'is-old'], 'data-testid': 'drawer-file', 'data-file-id': f.id, 'data-kind': f.kind, 'data-on-order': old ? 'false' : 'true' }, thumbButton(f, text),
          el('figcaption', null, text, old ? el('small', { class: 'file-grid__old', 'data-testid': 'drawer-file-old' }, takenBack && ['proof_collection', 'proof', 'receipt'].indexOf(f.kind) >= 0 ? 'From a step that was taken back' : 'Not used on this order') : null, el('small', null, fmtDate(f.at || f.createdAt))),
          MDM.photoRemovable(o, f) ? el('div', { class: 'file-grid__actions' },
            s ? rowBtn('Replace', 'drawer-photo-replace', () => replacePhoto(o, f, s), 'btn--secondary', { 'data-file-id': f.id }) : null,
            rowBtn('Remove', 'drawer-photo-remove', () => removePhoto(o, f, old), 'btn--ghost', { 'data-file-id': f.id })) : null);
      })) : null,
      others.length ? el('div', { class: 'list file-list', 'data-testid': 'drawer-documents' }, others.map(f => el('div', { class: 'list__item', 'data-testid': 'drawer-document', 'data-kind': f.kind },
        el('div', { class: 'list__main' }, el('div', { class: 'list__title wrap-anywhere' }, textOf(f)), el('div', { class: 'list__meta' }, fmtDate(f.at || f.createdAt))),
        el('div', { class: 'list__aside' }, el('a', { class: 'btn btn--secondary btn--sm', href: f.dataUrl, download: f.name || 'document', 'data-testid': 'drawer-document-download' }, html(MDM.icon('download', 16)), 'Download'))))) : null);
  }
  function routeSection(o, ctx) {
    const stops = (o.route && o.route.stops) || [];
    if (!stops.length) return sec('Route', 'drawer-route', el('p', { class: 'muted small' }, o.status === 'requested' || o.status === 'confirmed' ? 'Stops are built when a driver is assigned.' : 'No route for this order.'));
    const currentId = (stops.find(s => s.status === 'pending' || s.status === 'arrived') || {}).id;
    const items = stops.map((s, i) => {
      const cls = ['stop', s.type === 'pickup' ? 'stop--pickup' : s.type === 'return' ? 'stop--return' : null, s.status === 'done' ? 'is-done' : s.status === 'failed' ? 'is-failed' : (s.id === currentId && open(o) ? 'is-current' : null)];
      const meta = [MDM.geo.zoneLabel(s.zone)];
      if (s.contact && (s.contact.name || s.contact.phone)) meta.push(person(s.contact.name, s.contact.phone));
      if (s.landmark) meta.push(s.landmark);
      if (s.type === 'pickup' && (s.packageIds || []).length) { const n = {}; (o.packages || []).forEach(p => { if (s.packageIds.indexOf(p.id) >= 0) n[p.size] = (n[p.size] || 0) + 1; }); meta.push(['bag', 'box', 'xl'].filter(k => n[k]).map(k => n[k] + ' × ' + MDM.pricing.sizeLabel(k)).join(', ')); }
      else if ((s.packageIds || []).length > 1) meta.push(plural(s.packageIds.length, 'package'));
      if (s.status === 'done' && s.type !== 'pickup') { const h = MDM.HANDED_TO.find(x => x.value === s.handedTo); const note = h && h.value !== 'recipient' ? h.label.toLowerCase() : ''; if (s.recipientName || note) meta.push((s.recipientName ? 'Received by ' + s.recipientName : '') + (note ? (s.recipientName ? ' (' + note + ')' : note.charAt(0).toUpperCase() + note.slice(1)) : '')); }
      const more = s.status === 'done' && s.receiptTotal != null ? moreReceipts(stopShop(o, s)) : [];
      if (s.status === 'done' && s.receiptTotal != null) meta.push((more.length ? 'Receipts ' : 'Receipt ') + [s.receiptTotal].concat(more.map(r => r.amount)).map(v => money(v)).join(' + '));
      if (s.status === 'failed') { const why = MDM.failReasonLabel(s); meta.push(why && s.remarks ? why + ': ' + s.remarks : why || s.remarks || 'Could not complete'); }
      else if (s.remarks) meta.push('Remark: ' + s.remarks);
      if (s.attempts > 0) meta.push('Attempt ' + (s.attempts + 1));
      const aside = s.status === 'done' ? fmtDate(s.at) : s.status === 'failed' ? 'Failed ' + fmtDate(s.failedAt) : s.status === 'arrived' ? 'Arrived ' + fmtDate(s.arrivedAt) : s.status === 'skipped' ? 'Skipped' : 'Pending';
      const photos = [...(s.proofPhotoIds || [s.proofPhotoId]).map(id => thumbButton(ctx.fileById[id], 'proof of collection')), thumbButton(ctx.fileById[s.photoId], 'proof of delivery'), thumbButton(ctx.fileById[s.receiptPhotoId], 'shop receipt'),
        ...more.map((r, k) => thumbButton(ctx.fileById[r.photoId], 'shop receipt ' + (k + 2) + (r.note ? ', ' + r.note : ''))), thumbButton(ctx.fileById[s.failPhotoId], 'photo from the failed attempt')].filter(Boolean);
      return el('div', { class: cls.filter(Boolean).join(' '), 'data-testid': 'drawer-stop', 'data-stop-id': s.id, 'data-status': s.status },
        el('div', { class: 'stop__marker' }, s.status === 'done' ? html(MDM.icon('check', 14)) : String(i + 1)),
        el('div', null, el('div', { class: 'stop__title' }, s.label + ' · ' + s.address), el('div', { class: 'stop__meta' }, meta.join(' · ')), photos.length ? el('div', { class: 'thumbs' }, photos) : null,
          photoMissing(s) ? el('div', { class: 'stop__add' }, rowBtn('Add photo', 'drawer-stop-add-photo', () => addStopPhoto(o, s), 'btn--secondary', { 'data-stop-id': s.id })) : null),
        el('div', { class: 'stop__aside' }, aside));
    });
    return sec('Route', 'drawer-route', el('div', { class: 'stops' }, items));
  }
  // A collection or delivery done without its photo takes one afterwards (client, 02/11/2026: no undo needed for that).
  const photoMissing = s => s.status === 'done' && (s.type === 'pickup' ? !s.proofPhotoId && !s.shop : !s.photoId);
  async function addStopPhoto(o, s) {
    const v = await dialog({ title: (s.type === 'pickup' ? 'Proof of collection · ' : 'Proof of delivery · ') + o.code, message: s.label + ' · ' + s.address + '. The photo the driver sent you, for example on WhatsApp.',
      okLabel: 'Add photo', fields: [{ name: 'photo', label: 'Photo', type: 'file', accept: 'image/*', required: true, requiredMessage: 'Choose the photo' }] });
    if (!v) return;
    const photoId = await storePhoto(v.photo, o.id, s.type === 'pickup' ? 'proof_collection' : 'proof');
    await MDM.store.addStopPhoto(o.id, s.id, { photoId, by: by() });
    toast((s.type === 'pickup' ? 'Proof of collection' : 'Proof of delivery') + ' added to ' + o.code, 'ok');
  }
  // store.removePhoto takes the photo off the stop, the packages and the tracking page and deletes the file; the reason goes in the
  // order's activity and the customer is told nothing. A done step left without a photo then shows "Add photo" in Route.
  const WHY_PHOTO = { name: 'reason', label: 'Why', type: 'textarea', rows: 2, required: true, placeholder: 'Photo of another order\'s package', requiredMessage: 'Say why' };
  async function removePhoto(o, f, old) {
    const what = FILE_KIND[f.kind] || 'Photo';
    const v = await dialog({ title: 'Remove this photo from ' + o.code, okLabel: 'Remove photo', danger: true,
      message: what + ' of ' + fmtDate(f.at || f.createdAt) + '. It is deleted for good. ' + (old ? 'The order does not use it any more.' : 'The customer no longer sees it on the tracking page, and you can add the right one under Route.'),
      fields: [WHY_PHOTO] });
    if (!v) return;
    await MDM.store.removePhoto(o.id, { photoId: f.id, reason: v.reason, by: by() });
    toast(what + ' removed from ' + o.code, 'ok');
  }
  // Replace: the same removal, then the new photo on the step (store.addStopPhoto), in one dialog. If the old one cannot go, the new
  // file is not kept.
  async function replacePhoto(o, f, s) {
    const what = FILE_KIND[f.kind] || 'Photo';
    const v = await dialog({ title: 'Replace the ' + what.toLowerCase() + ' of ' + o.code, okLabel: 'Replace photo',
      message: s.label + ' · ' + s.address + '. The photo there now is deleted for good and the new one takes its place, on the tracking page too.',
      fields: [{ name: 'photo', label: 'New photo', type: 'file', accept: 'image/*', required: true, requiredMessage: 'Choose the photo' }, WHY_PHOTO] });
    if (!v) return;
    const photoId = await storePhoto(v.photo, o.id, f.kind);
    try {
      await MDM.store.removePhoto(o.id, { photoId: f.id, reason: v.reason, by: by() });
      await MDM.store.addStopPhoto(o.id, s.id, { photoId, by: by() });
    } catch (e) { await MDM.store.remove('files', photoId).catch(() => {}); throw e; }
    toast(what + ' replaced on ' + o.code, 'ok');
  }
  function pricingSection(o) {
    const t = o.totals || {}, p = o.pricing || {};
    const confirmed = p.status === 'confirmed';
    // The price as an item table (client, 12/11/2026 evening): item, quantity, rate and amount, packages of one kind at one price on
    // one row ('Bag · Malé to Malé', 3 × MVR 40). The confirmed price shows in the package's own row; "Price changes" below keeps
    // the estimate it replaced. "Confirm price" opens the same table to edit (priceEditor).
    const adjById = {}; ((o.fees || {}).adjustments || []).forEach(a => { adjById[a.id] = a; });
    const lines = MDM.pricing.priceRows(o, state.settings).map(r => {
      const a = r.id ? adjById[r.id] : null, main = ['package', 'goods', 'items'].indexOf(r.kind) >= 0;
      return el('div', { class: ['ptable__row', main ? null : 'ptable__row--fee'], 'data-testid': r.kind === 'package' ? 'drawer-package-line' : r.kind === 'row' ? 'drawer-adjustment' : 'drawer-price-line', 'data-kind': r.kind, 'data-qty': r.qty != null ? String(r.qty) : null, 'data-rate': r.rate != null ? String(r.rate) : null, 'data-amount': String(r.amount) },
        el('div', { class: 'ptable__item' }, r.label, r.sub ? el('span', { class: 'summary__sub' }, r.sub) : null,
          a && a.remarks ? el('span', { class: 'summary__sub' }, a.remarks) : null),
        el('div', { class: 'ptable__qty mono' }, r.qty != null ? [el('span', { class: 'ptable__k' }, 'Qty '), String(r.qty)] : null),
        el('div', { class: 'ptable__rate mono' }, r.rate != null ? [el('span', { class: 'ptable__k' }, 'at '), money(r.rate)] : null),
        el('div', { class: 'ptable__amount mono' }, money(r.amount)));
    });
    const head = el('div', { class: 'ptable__head', 'aria-hidden': 'true' }, ['Item', 'Qty', 'Rate', 'Amount'].map(h => el('span', null, h)));
    const summary = el('div', { class: 'summary ptable', 'data-testid': 'drawer-summary' }, head, lines, el('div', { class: 'summary__rule' }),
      el('div', { class: 'summary__total' }, el('span', null, confirmed ? 'Confirmed total' : 'Estimated total'), el('span', { class: 'mono', 'data-testid': 'drawer-total' }, money(t.total))));
    const est = o.estimate && !confirmed ? el('p', { class: 'muted small' }, 'Customer estimate: ' + money(o.estimate.min) + (o.estimate.max !== o.estimate.min ? ' to ' + money(o.estimate.max) : '') + '. The final price includes any vehicle fee.') : null;
    const reasons = !confirmed && t.quoteRequired && (t.quoteReasons || []).length ? el('div', { class: 'alert alert--warn' }, html(MDM.icon('alert-triangle', 16)),
      el('div', { class: 'alert__body' }, el('div', { class: 'alert__title' }, MDM.priceAfterCollection(o) ? 'Price to set from the proof of collection' : 'Price to confirm before collection'), (t.quoteReasons || []).map(r => el('div', null, MDM.pricing.reasonText(r))))) : null;
    const status = el('div', { class: 'rate-table' }, rowNode('Price', el('span', null, badgeNode(confirmed ? 'ok' : 'warn', confirmed ? 'Confirmed' : 'Estimated', { 'data-testid': 'drawer-price-status', 'data-status': confirmed ? 'confirmed' : 'estimated' }),
      confirmed && p.confirmedAt ? el('small', null, F.byLabel(p.confirmedBy) + ', ' + fmtDate(p.confirmedAt) + (p.remarks ? ' · ' + p.remarks : '')) : null)));
    const hist = (p.history || []).length ? el('details', { class: 'history', 'data-testid': 'drawer-price-history' }, el('summary', null, 'Price changes (' + p.history.length + ')'),
      el('div', { class: 'list' }, p.history.slice().reverse().map(h => el('div', { class: 'list__item' }, el('div', { class: 'list__main' }, el('div', { class: 'list__title' }, money(h.from) + ' → ' + money(h.to)), el('div', { class: 'list__meta' }, [h.note, F.byLabel(h.by), fmtDate(h.at)].filter(Boolean).join(' · ')))))) ) : null;
    // §2.3: the extra vehicle charge can go on any order the office still handles, whatever the customer chose.
    const vehicleBtn = o.status !== 'cancelled' ? smallBtn('Add extra vehicle charge', 'drawer-add-vehicle', () => addVehicleCharge(o)) : null;
    const charged = F.vehicleCharged(o);
    const vehicleNote = o.extraVehicle || charged ? el('p', { class: 'small', 'data-testid': 'drawer-vehicle-note' }, badgeNode(charged ? 'info' : 'warn', o.extraVehicle ? 'Extra vehicle requested' : 'Extra vehicle'), ' ',
      el('span', { class: 'muted' }, charged ? 'Vehicle charge included below.' : 'No vehicle charge added yet.')) : null;
    // A price set after delivery (price after collection) is still finalised here; it releases the invoice. A delivered order that is not
    // paid yet can still be corrected (correctable).
    const actions = open(o) || MDM.priceToFinalise(o) || correctable(o) ? el('div', { class: 'row row--wrap' },
      smallBtn(confirmed ? 'Change confirmed price' : MDM.priceToFinalise(o) ? 'Finalise price' : 'Confirm price', 'drawer-confirm-price', () => confirmPrice(o), confirmed ? 'btn--secondary' : 'btn--primary'),
      vehicleBtn, smallBtn('Add adjustment', 'drawer-add-adjustment', () => addAdjustment(o))) : (vehicleBtn ? el('div', { class: 'row row--wrap' }, vehicleBtn) : null);
    return sec('Pricing', 'drawer-pricing', el('div', { class: 'stack-3' }, status, vehicleNote, summary, est, reasons, hist, actions));
  }
  // ---- Charges on proof of collection / delivery (§6): naalu, packing and other charges, billed to the customer unless stopped ---
  function chargesSection(o, ctx) {
    const list = o.charges || [];
    const live = list.filter(c => !c.void);
    const billed = sum(live.filter(c => c.billable), c => c.amount);
    const naalu = stage => sum(live.filter(c => c.type === 'naalu' && c.stage === stage), c => c.amount);
    const cargo = sum(live.filter(c => c.type === 'cargo'), c => c.amount);
    // §6.1 reconciliation: what the driver paid out of pocket and the office has not paid back yet (store.reimburseCharges).
    const owed = sum(live.filter(c => c.paidBy === 'driver' && !c.reimbursedAt), c => c.amount);
    const repaid = sum(live.filter(c => c.paidBy === 'driver' && c.reimbursedAt), c => c.amount);
    const totals = list.length ? el('div', { class: 'rate-table', 'data-testid': 'drawer-charges-totals' },
      row('Paid out for this order', money(sum(live, c => c.amount)), { mono: true }),
      naalu('collection') ? row('Naalu at collection', money(naalu('collection')), { mono: true }) : null,
      naalu('delivery') ? row('Naalu at delivery', money(naalu('delivery')), { mono: true }) : null,
      cargo ? row('Maldivian Cargo charges', money(cargo), { mono: true }) : null,
      row('Billed to the customer', money(billed), { mono: true }),
      owed ? rowNode('To pay back to the driver', el('span', { class: 'mono', 'data-testid': 'drawer-charges-owed' }, money(owed))) : null,
      owed && MDM.admin.kit.payBack && MDM.admin.can('petty') ? el('div', { class: 'row row--wrap' }, payBackButtons(o, live)) : null,
      repaid ? row('Paid back to the driver', money(repaid), { mono: true }) : null) : null;
    // Every charge is billed unless the office stops it (client, 14/11/2026). What was paid for an extra vehicle is the one that is
    // not billed by itself: the customer pays the vehicle row of the price, so billing it too would charge the vehicle twice.
    const vehicleRow = vehicleCharges(o).some(a => !a.chargeId);
    const items = list.slice().reverse().map(c => {
      const covered = !c.void && !c.billable && c.type === 'vehicle' && vehicleRow;
      const kind = c.void ? badgeNode('neutral', 'Voided', { 'data-testid': 'drawer-charge-state' }) : c.billable ? badgeNode('ok', 'Billed to the customer', { 'data-testid': 'drawer-charge-state' })
        : covered ? badgeNode('info', 'In the extra vehicle charge', { 'data-testid': 'drawer-charge-state' }) : badgeNode('neutral', 'Not billed', { 'data-testid': 'drawer-charge-state' });
      const where = c.stage === 'collection' || c.stage === 'delivery' ? STAGE[c.stage] : STAGE.office;
      return el('div', { class: 'list__item charge' + (c.void ? ' is-void' : ''), 'data-testid': 'drawer-charge', 'data-charge-id': c.id, 'data-type': c.type, 'data-stage': c.stage, 'data-billable': c.billable ? 'true' : 'false', 'data-void': c.void ? 'true' : 'false' },
        el('div', { class: 'list__main' },
          el('div', { class: 'list__title' }, chargeTitle(c) + ' · ' + where.toLowerCase()),
          c.description && c.type !== 'other' ? el('div', { class: 'list__meta wrap-anywhere' }, c.description) : null,
          el('div', { class: 'list__meta' }, 'Paid by ' + (c.paidBy === 'driver' ? 'the driver' : 'the office') + ' · ' + F.byLabel(c.by) + ', ' + fmtDate(c.at)),
          c.paidBy === 'driver' && c.reimbursedAt ? el('div', { class: 'list__meta', 'data-testid': 'drawer-charge-reimbursed' }, 'Paid back to the driver ' + fmtDate(c.reimbursedAt) + ' · ' + F.byLabel(c.reimbursedBy) + (c.reimbursementRef ? ' · ref ' + c.reimbursementRef : '')) : null,
          c.void ? el('div', { class: 'list__meta' }, 'Voided by ' + F.byLabel(c.voidedBy) + ', ' + fmtDate(c.voidedAt) + (c.voidReason ? ': ' + c.voidReason : '')) : null,
          c.photoId && ctx.fileById[c.photoId] ? el('div', { class: 'thumbs' }, thumbButton(ctx.fileById[c.photoId], c.type === 'cargo' ? 'Maldivian Cargo bill' : 'bill or receipt')) : null),
        el('div', { class: 'list__aside' }, el('span', { class: 'mono charge__amount' }, money(c.amount)), el('div', null, kind)),
        c.void ? null : el('div', { class: 'row row--wrap charge__actions' },
          covered ? null : rowBtn(c.billable ? 'Stop billing the customer' : 'Bill to the customer', 'drawer-charge-bill', () => toggleChargeBilling(o, c), 'btn--secondary', { 'data-charge-id': c.id }),
          rowBtn('Void', 'drawer-charge-void', () => voidCharge(o, c), 'btn--ghost', { 'data-charge-id': c.id })));
    });
    return sec('Charges', 'drawer-charges',
      items.length ? el('div', { class: 'stack-3' }, totals, el('div', { class: 'list' }, items)) : el('p', { class: 'muted small' }, 'No naalu, packing, Maldivian Cargo or other charges recorded.'),
      el('div', { class: 'row', style: { marginTop: '12px' } }, smallBtn('Add charge', 'drawer-add-charge', () => addCharge(o))));
  }
  // Paying a driver back from the order (client, 02/11/2026: "where do we record it?"): the same dialog as Petty cash, for the
  // charges each driver paid on this order and is still owed.
  function payBackButtons(o, live) {
    const owedBy = {};
    live.filter(c => c.paidBy === 'driver' && !c.reimbursedAt).forEach(c => { const d = MDM.admin.kit.driverOfBy(c.by, o); if (d) (owedBy[d] = owedBy[d] || []).push({ o, c }); });
    const ids = Object.keys(owedBy);
    return ids.map(d => { const name = F.driverName(d, state.drivers) || 'the driver';
      return smallBtn(ids.length > 1 ? 'Pay back ' + name : 'Pay back', 'drawer-charges-payback', () => MDM.admin.kit.payBack(d, name, owedBy[d]), 'btn--primary'); });
  }
  // ---- Cash on delivery (§5.6): the amount the business asked for, what the driver collected, and where the cash is now -----------
  function codSection(o, ctx) {
    const c = o.cod;
    if (!c || !(Number(c.amount) > 0)) return null;
    // collectedBy is the driver who holds the cash ('driver:<id>'), also when the office recorded the proof of delivery for them
    // (then recordedBy is that office user).
    const collector = c.collectedBy ? F.byLabel(c.collectedBy) : '';
    const v = c.variance;
    const diff = typeof v === 'number' ? (v === 0 ? badgeNode('ok', 'Matches', { 'data-testid': 'drawer-cod-variance', 'data-variance': '0' })
      : badgeNode(v < 0 ? 'danger' : 'warn', (v < 0 ? 'Short by ' : 'Over by ') + money(Math.abs(v)), { 'data-testid': 'drawer-cod-variance', 'data-variance': String(v) })) : null;
    return sec('Cash on delivery', 'drawer-cod', el('div', { class: 'rate-table' },
      row('Cash to collect', money(c.amount), { mono: true }),
      rowNode('Cash status', el('span', { 'data-testid': 'drawer-cod-status', 'data-status': c.status }, html(MDM.codBadge(c.status)))),
      c.collectedAmount != null ? rowNode('Collected by the driver', el('span', null, el('span', { class: 'mono' }, money(c.collectedAmount)), c.collectedAt ? el('small', { 'data-testid': 'drawer-cod-collector' }, [collector, fmtDate(c.collectedAt)].filter(Boolean).join(', ')) : null)) : null,
      c.recordedBy ? rowNode('Recorded by', el('span', { 'data-testid': 'drawer-cod-recorded' }, F.byLabel(c.recordedBy), el('small', null, 'Proof of delivery entered by the office'))) : null,
      diff ? rowNode('Difference', diff) : null,
      c.handedAt ? rowNode('Handed to the office', el('span', null, fmtDate(c.handedAt), el('small', null, [F.byLabel(c.handedTo), c.handoverRef].filter(Boolean).join(' · ')))) : null,
      c.remittedAt ? rowNode('Paid to the business', el('span', null, fmtDate(c.remittedAt), el('small', null, [F.byLabel(c.remittedBy), c.remittanceRef ? 'ref ' + c.remittanceRef : ''].filter(Boolean).join(' · ')))) : null,
      c.note ? row('Note', c.note) : null),
    MDM.admin.can('cash') ? el('p', { class: 'small', style: { marginTop: '12px' } }, el('a', { href: '#/cash', 'data-testid': 'drawer-cod-link' }, 'Open Cash & COD to record handovers and payments to businesses')) : null);
  }
  function paymentSection(o, ctx) {
    const p = o.payment || {};
    const st = p.status || 'pending';
    const rows = [rowNode('Status', el('span', null, html(MDM.payBadge(st).replace('<span ', '<span data-testid="drawer-payment-status" ')), p.upfront ? el('small', null, 'Requested before delivery') : null))];
    if (p.method === 'invoice') {
      // A business order (client, 20/11/2026): on account until it is delivered or returned and the office finalises its charges
      // here; then the amount is due on the next 14th or 28th, and the business may pay it at once with a slip, or with the invoice
      // that lists it.
      const done = !!MDM.completedAt(o);
      rows.push(row('Method', 'Business account, bank transfer'), row(st === 'paid' ? 'Amount paid' : st === 'invoiced' ? 'Amount' : 'Amount due', money(o.totals.total), { mono: true }));
      if (st === 'invoiced') rows.push(row('When', MDM.toFinalise(o) ? 'Once the charges are finalised: the business then sees the amount and can pay' : done ? 'Billed on its invoice' : 'After delivery, once the charges are finalised'));
      if (p.requestedAt) rows.push(row('Finalised', fmtDate(p.requestedAt) + ' by ' + F.byLabel(p.requestedBy)));
      if (p.dueAt && st !== 'paid') rows.push(row('Due', fmtDate(p.dueAt, { dateOnly: true })));
      if (p.submittedAt) rows.push(row('Slip received', fmtDate(p.submittedAt)));
      const slipB = p.slip && ctx.fileById[p.slip.fileId];
      if (p.slip) rows.push(rowNode('Transfer slip', slipB ? el('span', { class: 'slip' }, thumbButton(slipB, 'transfer slip ' + o.code), el('small', null, p.slip.name)) : el('span', null, p.slip.name, el('small', null, 'File missing from this browser'))));
      if (st === 'paid') rows.push(row('Paid', fmtDate(p.paidAt || p.verifiedAt) + (p.invoiceNumber ? ' with invoice ' + p.invoiceNumber : '') + (p.verifiedBy ? ' · ' + F.byLabel(p.verifiedBy) : '')));
      if (p.note) rows.push(row('Note', p.note));
      if (p.rejectReason) rows.push(row('Last rejection', p.rejectReason));
      const acts = [];
      if (MDM.toFinalise(o)) acts.push(smallBtn('Finalise charges', 'drawer-finalise-charges', () => finaliseCharges(o), 'btn--primary'));
      if (st === 'received') acts.push(smallBtn('Reject slip', 'drawer-reject', () => rejectPayment(o)), smallBtn('Verify payment', 'drawer-verify', () => verify(o), 'btn--primary'));
      if (st === 'requested' || st === 'received') acts.push(smallBtn('Mark as paid', 'drawer-mark-paid', () => markPaid(o)));
      if (o.accountId && MDM.admin.can('business')) acts.push(el('a', { class: 'btn btn--ghost btn--sm', href: '#/business/' + encodeURIComponent(o.accountId), 'data-testid': 'drawer-account-invoices' }, 'Account and invoices'));
      return sec('Payment', 'drawer-payment', el('div', { class: 'rate-table' }, rows), acts.length ? el('div', { class: 'row row--wrap', style: { marginTop: '12px' } }, acts) : null);
    }
    rows.push(row('Method', p.method === 'cash' ? 'Cash' : 'Bank transfer'));
    rows.push(row('When', p.upfrontRequired ? 'Before collection (shopping and upfront orders)' : ((state.settings || {}).rules || {}).paymentTiming === 'upfront' ? 'Upfront once the price is confirmed' : 'After delivery, upfront optional'));
    rows.push(row('Invoice', p.invoiceNo, { mono: true }));
    if (p.paidAmount != null) {
      const ok = Math.round(Number(p.paidAmount)) === Math.round(Number(o.totals.total));
      rows.push(rowNode('Amount paid', el('span', null, el('span', { class: 'mono' }, money(p.paidAmount)), ' ', badgeNode(ok ? 'ok' : 'warn', ok ? 'Matches' : 'Differs', { 'data-testid': 'drawer-payment-match' }), el('small', null, 'Order total ' + money(o.totals.total)))));
    } else rows.push(row('Amount due', money(o.totals.total), { mono: true }));
    rows.push(row('Reference', p.reference, { mono: true }), row('Paid from', bankName(p.bank)), row('Account holder', p.payerName));
    if (p.requestedAt) rows.push(row('Requested', fmtDate(p.requestedAt)));
    if (p.submittedAt) rows.push(row('Slip received', fmtDate(p.submittedAt)));
    const slip = p.slip && ctx.fileById[p.slip.fileId];
    if (p.slip) rows.push(rowNode('Transfer slip', slip ? el('span', { class: 'slip' }, thumbButton(slip, 'transfer slip ' + o.code), el('small', null, p.slip.name)) : el('span', null, p.slip.name, el('small', null, 'File missing from this browser'))));
    if (p.verifiedAt && st === 'paid') rows.push(row('Verified', fmtDate(p.verifiedAt) + ' by ' + F.byLabel(p.verifiedBy)));
    if (p.note) rows.push(row('Note', p.note));
    if (p.rejectReason) rows.push(row('Last rejection', p.rejectReason));
    if (p.refund) rows.push(rowNode('Refund', el('span', null, el('span', { class: 'mono' }, money(p.refund.amount)), el('small', null, [bankName(p.refund.toBank), p.refund.toAccount, p.refund.reference, F.byLabel(p.refund.by), fmtDate(p.refund.at)].filter(Boolean).join(' · ')))));
    const s = o.settlement;
    if (o.service === 'shop' && s) rows.push(rowNode('Shopping balance', el('span', null, s.status === 'settled' ? 'Settled' : (s.balance > 0 ? money(s.balance) + ' to refund' : money(-s.balance) + ' to collect'), s.reference ? el('small', null, s.reference) : null)));
    const actions = [];
    if (st === 'pending' && o.status !== 'cancelled') actions.push(smallBtn('Request payment', 'drawer-request-payment', () => requestPayment(o)));
    if (st === 'received') actions.push(smallBtn('Reject slip', 'drawer-reject', () => rejectPayment(o)), smallBtn('Verify payment', 'drawer-verify', () => verify(o), 'btn--primary'));
    if (['pending', 'requested', 'received'].indexOf(st) >= 0 && o.status !== 'cancelled') actions.push(smallBtn('Mark as paid', 'drawer-mark-paid', () => markPaid(o)));
    if (st === 'paid' && !p.refund) actions.push(smallBtn('Record refund', 'drawer-refund', () => recordRefund(o)));
    if (o.service === 'shop' && s && s.status !== 'settled' && s.balance) actions.push(smallBtn('Mark balance settled', 'drawer-settle', () => markSettled(o)));
    actions.push(el('a', { class: 'btn btn--ghost btn--sm', href: MDM.href('invoice/?order=' + encodeURIComponent(o.id)), target: '_blank', rel: 'noopener', 'data-testid': 'drawer-invoice' }, html(MDM.icon('receipt', 16)), 'Customer invoice'));
    return sec('Payment', 'drawer-payment', el('div', { class: 'rate-table' }, rows), el('div', { class: 'row row--wrap', style: { marginTop: '12px' } }, actions));
  }
  function prioritySection(o) {
    const p = o.priority || { level: 'normal', status: 'none', requests: [] };
    const lvl = label(MDM.PRIORITY_LEVELS, p.level) || 'Normal';
    const statusText = { none: 'Normal priority', requested: 'Requested, waiting for a decision', approved: 'Approved: ' + lvl, rejected: 'Request declined' }[p.status] || p.status;
    const reqs = (p.requests || []).slice().reverse().map(r => el('div', { class: 'list__item', 'data-testid': 'drawer-priority-request' },
      el('div', { class: 'list__main' }, el('div', { class: 'list__title' }, r.reason || 'Priority request'),
        el('div', { class: 'list__meta' }, [r.deadline ? 'Deadline ' + r.deadline : '', r.instructions, F.byLabel(r.by) + ', ' + fmtDate(r.at)].filter(Boolean).join(' · ')),
        r.decision !== 'pending' ? el('div', { class: 'list__meta' }, ({ approved: 'Approved', rejected: 'Declined', updated: 'Updated' }[r.decision] || r.decision) + ' by ' + F.byLabel(r.decidedBy) + (r.remarks ? ': ' + r.remarks : '')) : null),
      el('div', { class: 'list__aside' }, badgeNode(r.decision === 'pending' ? 'warn' : r.decision === 'rejected' ? 'danger' : 'ok', r.decision === 'pending' ? 'Pending' : r.decision === 'rejected' ? 'Declined' : 'Approved'))));
    const actions = open(o) ? el('div', { class: 'row row--wrap', style: { marginTop: '12px' } },
      p.status === 'requested' ? [smallBtn('Reject', 'drawer-priority-reject', () => decidePriority(o, 'rejected')), smallBtn('Approve', 'drawer-priority-approve', () => decidePriority(o, 'approved'), 'btn--primary')] : smallBtn(p.status === 'approved' ? 'Change priority' : 'Mark as priority', 'drawer-priority-update', () => decidePriority(o, 'updated'))) : null;
    if (p.status === 'none' && !(p.requests || []).length && !open(o)) return null;
    return sec('Priority', 'drawer-priority', el('div', { class: 'rate-table' }, row('Priority', statusText)), reqs.length ? el('div', { class: 'list' }, reqs) : null, actions);
  }
  function cancellationSection(o, ctx) {
    const c = o.cancellation;
    if ((!c || c.status === 'none') && !o.cancelReason) return null;
    // §5.5: a business cancelled one order of a bulk shipment; the other orders carry on.
    if (c && c.byBusiness) {
      const prev = MDM.STATUS[c.previousStatus];
      const ret = c.returnStatus === 'pending' ? el('span', null, badgeNode('warn', 'Return pending', { 'data-testid': 'drawer-return-status', 'data-status': 'pending' }), ' ', rowBtn('Mark returned', 'drawer-mark-returned-inline', () => markReturned(o), 'btn--secondary'))
        : c.returnStatus === 'done' ? el('span', null, badgeNode('ok', 'Returned', { 'data-testid': 'drawer-return-status', 'data-status': 'done' }), el('small', null, F.byLabel(c.returnedBy) + ', ' + fmtDate(c.returnedAt) + (c.returnNote ? ' · ' + c.returnNote : ''))) : null;
      return sec('Cancellation', 'drawer-cancellation', el('div', { class: 'rate-table' },
        rowNode('Cancelled by', el('span', { 'data-testid': 'drawer-cancelled-by' }, (ctx.account ? ctx.account.name : 'The business'), el('small', null, 'Business owner, from the business portal'))),
        c.reason ? row('Reason given', c.reason) : null,
        prev ? row('Status when cancelled', prev.label) : null,
        row('When', fmtDate(c.decidedAt || c.requestedAt)),
        row('Action needed', c.actionRequired === 'return_to_sender' ? 'Bring the package back to the business' : 'None: it was not collected yet'),
        ret ? rowNode('Return', ret) : null),
      ctx.batch ? el('p', { class: 'muted small', style: { marginTop: '8px' } }, 'The other orders in ' + ctx.batch.code + ' are not affected.') : null);
    }
    return sec('Cancellation', 'drawer-cancellation', el('div', { class: 'rate-table' },
      c && c.status !== 'none' ? row('Request', ({ requested: 'Waiting for a decision', approved: 'Approved', rejected: 'Declined' }[c.status] || c.status)) : null,
      c && c.reason ? row('Reason given', c.reason) : null,
      c && c.requestedAt ? row('Asked', F.byLabel(c.requestedBy) + ', ' + fmtDate(c.requestedAt)) : null,
      c && c.decidedAt ? row('Decided', F.byLabel(c.decidedBy) + ', ' + fmtDate(c.decidedAt) + (c.remarks ? ' · ' + c.remarks : '')) : null,
      o.status === 'cancelled' ? row('Cancelled', (o.cancelReason || '') + (o.cancelledBy ? ' · ' + F.byLabel(o.cancelledBy) : '')) : null));
  }
  function historySection(o) {
    const h = (o.statusHistory || []).slice().reverse();
    if (!h.length) return null;
    return sec('Status history', 'drawer-status-history', el('div', { class: 'list' }, h.map(x => el('div', { class: 'list__item', 'data-testid': 'drawer-status-row' },
      el('div', { class: 'list__main' }, el('div', { class: 'list__title' }, (x.from ? MDM.STATUS[x.from].label + ' → ' : '') + MDM.STATUS[x.to].label), el('div', { class: 'list__meta' }, F.byLabel(x.by))),
      el('div', { class: 'list__aside' }, fmtDate(x.at))))));
  }
  function changesSection(o) {
    const ch = (o.changes || []).slice().reverse();
    if (!ch.length) return null;
    const index = {}; (o.packages || []).forEach((p, i) => { index[p.id] = i + 1; });
    // Readable names for the machine paths: 'package pkg_x size' → 'Package 1 category', 'package pkg_x size category' → 'Package 1
    // business size category' (tier keys become their labels), 'delivery boat name' → 'Boat: name'. What store.editPackage and
    // removePackage record reads the same way: 'Package 1 contents', 'Package 1 fragile', 'Package removed', 'Reference', 'Cash to
    // collect'. A package that has since come off the order is 'Removed package'.
    const tiers = MDM.pricing.businessTiers(state.settings);
    const pkgName = id => (index[id] ? 'Package ' + index[id] : 'Removed package');
    const name = f => {
      let m = /^package (.+) size$/.exec(f); if (m) return pkgName(m[1]) + ' category';
      m = /^package (.+) size category$/.exec(f); if (m) return pkgName(m[1]) + ' business size category';
      m = /^package (.+) description$/.exec(f); if (m) return pkgName(m[1]) + ' contents';
      m = /^package (.+) fragile$/.exec(f); if (m) return pkgName(m[1]) + ' fragile';
      if (/^package .+ removed$/.test(f)) return 'Package removed';
      if (f === 'details.reference') return 'Reference';
      if (f === 'cod.amount') return 'Cash to collect';
      m = /^delivery boat (.+)$/.exec(f); if (m) return 'Boat: ' + (BOAT_FIELD[m[1]] || m[1]).toLowerCase();
      return f.replace(/\./g, ' ').replace(/^./, c => c.toUpperCase());
    };
    const v = (f, x) => {
      if (/^package .+ removed$/.test(f) && (x === '' || x == null)) return 'removed';
      if (f === 'cod.amount') return Number(x) > 0 ? money(x) : 'none';
      if (/^package .+ fragile$/.test(f)) return x ? 'Yes' : 'No';
      if (x === '' || x == null) return 'empty';
      if (/^package .+ size$/.test(f)) return MDM.pricing.sizeLabel(x);
      if (/^package .+ size category$/.test(f)) return (tiers.find(t => t.value === x) || {}).label || String(x);
      if (/^(collection|delivery)\.zone$/.test(f)) return MDM.geo.zoneLabel(x);
      if (f === 'serviceLevel') return F.LEVEL[x] || String(x);
      const m = /^delivery boat (.+)$/.exec(f); if (m) return boatValue(m[1], x);
      return typeof x === 'object' ? JSON.stringify(x) : String(x);
    };
    return sec('Changes', 'drawer-changes', el('div', { class: 'list' }, ch.map(x => el('div', { class: 'list__item', 'data-testid': 'drawer-change', 'data-field': x.field },
      el('div', { class: 'list__main' }, el('div', { class: 'list__title' }, name(x.field)), el('div', { class: 'list__meta wrap-anywhere' }, v(x.field, x.from) + ' → ' + v(x.field, x.to)), el('div', { class: 'list__meta' }, F.byLabel(x.by))),
      el('div', { class: 'list__aside' }, fmtDate(x.at))))));
  }
  function notificationsSection(ctx) {
    if (!ctx.notifications.length) return null;
    return sec('Notifications sent', 'drawer-notifications', el('div', { class: 'list' }, ctx.notifications.slice().reverse().map(n => el('div', { class: 'list__item', 'data-testid': 'drawer-notification', 'data-audience': n.audience || 'customer' },
      el('div', { class: 'list__main' }, el('div', { class: 'list__title' }, n.title), el('div', { class: 'list__meta wrap-anywhere' }, n.message)),
      el('div', { class: 'list__aside' }, el('span', null, n.audience ? [AUDIENCE[n.audience] || n.audience, F.NOTIFY[n.channel]].filter(Boolean).join(' · ') : (F.NOTIFY[n.channel] || n.channel || '')), el('small', null, fmtDate(n.at)))))));
  }
  function notesSection(o) {
    const items = (o.notes || []).slice().reverse().map(n => el('div', { class: 'list__item', 'data-testid': 'drawer-note-item' },
      el('div', { class: 'list__main' }, el('div', { class: 'list__title wrap-anywhere' }, n.text), el('div', { class: 'list__meta' }, F.byLabel(n.by) + ' · ' + fmtDate(n.at)))));
    const ta = el('textarea', { class: 'textarea', id: 'drawer-note', rows: 2, placeholder: 'Only the team sees remarks', 'data-testid': 'drawer-note', value: state.drawer.noteDraft[o.id] || '', on: { input: e => { state.drawer.noteDraft[o.id] = e.target.value; } } });
    const btn = el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'drawer-add-note', on: { click: () => act(async () => {
      const text = trim(ta.value); if (!text) { setError(ta.closest('.field'), 'Type the remark first'); ta.focus(); return; }
      delete state.drawer.noteDraft[o.id]; ta.value = '';
      await MDM.store.addNote(o.id, { text, by: by() }); toast('Remark added', 'ok');
    }) } }, 'Add remark');
    return sec('Operator remarks', 'drawer-notes',
      items.length ? el('div', { class: 'list' }, items) : el('p', { class: 'muted small' }, 'No remarks yet.'),
      el('div', { class: 'field', style: { marginTop: '12px' } }, el('label', { for: 'drawer-note' }, 'Add a remark'), ta),
      el('div', { class: 'row', style: { marginTop: '8px' } }, btn));
  }
  function activitySection(o) {
    const events = (o.events || []).slice().sort((a, b) => (a.at || '') < (b.at || '') ? -1 : 1);
    if (!events.length) return sec('Activity', 'drawer-activity', el('p', { class: 'muted small' }, 'No activity yet.'));
    const items = events.map((e, i) => el('div', { class: 'timeline__item ' + (i === events.length - 1 ? 'is-current' : 'is-done'), 'data-testid': 'drawer-event', 'data-type': e.type, 'data-visibility': e.visibility },
      el('div', { class: 'timeline__label' }, e.label, e.visibility === 'internal' ? el('span', { class: 'timeline__flag' }, 'Internal') : null),
      el('div', { class: 'timeline__time' }, fmtDate(e.at) + ' · ' + F.byLabel(e.by))));
    return sec('Activity', 'drawer-activity', el('div', { class: 'timeline' }, items));
  }

  // "Scan": the QR code of a label (or its number typed) opens the order; a bulk order's number opens the bulk order.
  async function scanLabel() {
    const code = await MDM.ui.scanCode({ title: 'Scan a label', hint: 'Point the camera at the QR code on the package label.' });
    if (!code) return;
    if (/^BLK-/.test(code)) {
      const b = (await MDM.store.list('batches')).find(x => x.code === code);
      if (!b) { toast('No bulk order ' + code, 'warn'); return; }
      if (MDM.admin.can('bulk')) MDM.admin.navigate('#/bulk/' + encodeURIComponent(b.id)); else setFilters({ view: 'list', batch: b.id });
      return;
    }
    const o = await MDM.store.orderByCode(code);
    if (!o) { toast('No order ' + code, 'warn'); return; }
    MDM.admin.openOrder(o.id);
    if (!o.driverId && ['requested', 'confirmed'].indexOf(o.status) >= 0) toast(o.code + ': choose its driver at the bottom', 'ok');
  }

  // "Add package": its category (a business order's size, at the account's rate), what it is, where it is collected when the order
  // has several collections, and a photo if there is one. Saved by store.addPackage, as from the driver's phone.
  async function addPackage(o, ctx) {
    const business = o.service === 'business';
    const options = business ? MDM.pricing.businessTiers(state.settings).map(t => ({ value: t.value, label: t.label + ' · ' + money(MDM.pricing.businessRate(ctx.account, t.value, state.settings)) }))
      : Object.keys(MDM.pricing.SIZES).map(k => ({ value: k, label: MDM.pricing.SIZES[k] }));
    const first = (o.packages || [])[0] || {};
    const pickups = ((o.route && o.route.stops) || []).filter(x => x.type === 'pickup' && !x.shop);
    const fields = [{ name: 'size', label: business ? 'Package size' : 'Category', type: business ? 'select' : 'segmented', required: true, options, value: business ? first.tier || (options[0] || {}).value : first.size || 'bag' },
      { name: 'description', label: 'What is it', type: 'text', required: false, placeholder: 'A second bag of clothes' },
      { name: 'fragile', label: 'Fragile', type: 'checkbox', required: false, value: false }];
    if (pickups.length > 1) fields.push({ name: 'stopId', label: 'Collected at', type: 'select', required: true, options: pickups.map((x, i) => ({ value: x.id, label: 'Collection ' + (i + 1) + ' · ' + (x.address || '') })), value: (pickups.find(x => x.status !== 'done') || pickups[0]).id });
    fields.push({ name: 'photo', label: 'Photo', type: 'file', accept: 'image/*', required: false });
    const v = await dialog({ title: 'Add a package to ' + o.code, message: 'One more package than booked. It is collected and delivered with the others, at the price of its ' + (business ? 'size.' : 'category.') + (MDM.priceAfterCollection(o) ? ' The price is still set after collection.' : ''), okLabel: 'Add package', fields });
    if (!v) return;
    const photoId = v.photo ? await storePhoto(v.photo, o.id, 'package') : null;
    const saved = await MDM.store.addPackage(o.id, Object.assign({ description: v.description || '', fragile: !!v.fragile, photoId, stopId: v.stopId || (pickups[0] || {}).id || null, by: by() }, business ? { tier: v.size } : { size: v.size }));
    toast('Package added: ' + o.code + ' is now ' + money(saved.totals.total), 'ok');
  }
  // A label already printed is out of date once its package changes: say so when the order has labels in use (a business sticks
  // them on before we collect; any order with a driver may carry them).
  const printAgain = (o, several) => (o.service === 'business' || o.driverId ? '. Print ' + (several ? 'the labels' : 'its label') + ' again' : '');
  // "Edit" on a package (client, 24/11/2026: "After placing the orders, sometime we have to update some package information"): what
  // it is and fragile; on a business or bulk order also its size at the account's rates and, for the whole order, the reference and
  // the cash to collect. A customer order's category stays with "Change category". Saved in one go by store.editPackage.
  async function editPackage(o, pkgId, ctx) {
    o = await fresh(o);
    const idx = (o.packages || []).findIndex(p => p.id === pkgId), pkg = (o.packages || [])[idx];
    if (!pkg) { toast('This package is no longer on the order', 'warn'); return; }
    if (!open(o)) { toast(o.code + ' is ' + MDM.STATUS[o.status].label.toLowerCase() + ': its packages can no longer change', 'warn'); return; }
    const business = o.service === 'business';
    // The size no longer changes once the order is paid, nor the cash once the driver has recorded it (the store refuses both).
    const paid = ['paid', 'refunded'].indexOf((o.payment || {}).status) >= 0, cashOpen = !o.cod || !o.cod.status || o.cod.status === 'pending';
    const fields = [];
    if (business && !paid) {
      // Each size at the account's rate today; the package's own size at the rate it was booked at, which it keeps.
      const sizes = MDM.pricing.businessTiers(state.settings).map(t => ({ value: t.value, label: t.label + ' · ' + money(t.value === pkg.tier && pkg.tierRate != null ? pkg.tierRate : MDM.pricing.businessRate(ctx.account, t.value, state.settings)) }));
      // A size the rate card no longer lists stays the package's until the office picks another.
      if (pkg.tier && !sizes.some(x => x.value === pkg.tier)) sizes.unshift({ value: pkg.tier, label: pkg.tier + (pkg.tierRate != null ? ' · ' + money(pkg.tierRate) : '') });
      fields.push(Object.assign({ name: 'tier', label: 'Package size', type: 'select', options: sizes, value: pkg.tier || '' }, pkg.tier ? { required: true } : { placeholder: 'Not set' }));
    }
    fields.push({ name: 'description', label: business ? 'Contents' : 'What is it', type: 'text', maxlength: 200, value: pkg.description || '', placeholder: business ? 'Phone case' : 'A bag of clothes' },
      { name: 'fragile', label: 'Fragile', type: 'checkbox', value: !!pkg.fragile });
    if (business) fields.push({ name: 'reference', label: 'Reference', type: 'text', maxlength: 80, value: (o.details || {}).reference || '' });
    if (business && cashOpen) fields.push({ name: 'cod', label: 'Cash to collect (MVR)', type: 'number', min: 0, step: 1, value: o.cod && o.cod.amount > 0 ? o.cod.amount : '', hint: 'What the driver collects from the receiver. Empty or 0 for none' });
    const several = (o.packages || []).length > 1;
    const v = await withDialog(dialog({ title: 'Edit package ' + (idx + 1) + ' · ' + o.code, okLabel: 'Save changes', fields,
      message: 'The label and the driver show what you save here.' + (!business ? ' The category changes with "Change category".' : paid ? ' The order is paid, so the size stays.' : ' Another size changes the price of this package' + (several ? ' only.' : '.'))
        + (business && !cashOpen ? ' The cash for this order is already recorded.' : '') }),
    dlg => { const ref = dlg.querySelector('[data-field="reference"]'); if (ref) ref.parentNode.insertBefore(el('h3', { class: 'field__label', 'data-testid': 'dialog-whole-order', style: { marginTop: '24px', paddingTop: '16px', borderTop: '1px solid var(--border)', fontWeight: '600' } }, 'For the whole order'), ref); });
    if (!v) return;
    const patch = { description: v.description || '', fragile: !!v.fragile };
    if (business) { if (v.tier) patch.tier = v.tier; patch.reference = v.reference || ''; if (cashOpen) patch.cod = v.cod || 0; }
    const upd = await MDM.store.editPackage(o.id, pkgId, patch, { by: by() });
    const made = (upd.changes || []).slice((o.changes || []).length);
    if (!made.length) { toast('Nothing changed', 'ok'); return; }
    // The reference and the cash are on every label of the order.
    toast('Package ' + (idx + 1) + ' updated' + (upd.totals.total !== o.totals.total ? ': ' + o.code + ' is now ' + money(upd.totals.total) : '') + printAgain(o, several && made.some(c => /^(details|cod)\./.test(c.field))), 'ok', { timeout: 7000 });
  }
  // "Remove" on a package still to collect (booked twice, or the customer keeps one back): store.removePackage takes it off the
  // price and off the driver's stops, with the reason on the order.
  async function removePackage(o, pkgId) {
    o = await fresh(o);
    const idx = (o.packages || []).findIndex(p => p.id === pkgId), pkg = (o.packages || [])[idx];
    if (!pkg) { toast('This package is no longer on the order', 'warn'); return; }
    if (!MDM.packageRemovable(o, pkg)) { toast('Package ' + (idx + 1) + ' can no longer be removed from ' + o.code, 'warn'); return; }
    const left = o.packages.length - 1;
    const v = await dialog({ title: 'Remove package ' + (idx + 1) + ' from ' + o.code, okLabel: 'Remove package', danger: true,
      message: MDM.pricing.sizeLabel(pkg.size) + (pkg.description ? ', ' + pkg.description : '') + ', ' + money(MDM.pricing.packageAmounts(o).amounts[idx]) + '. It comes off the order and off its price; the other ' + (left > 1 ? left + ' packages keep theirs.' : 'package keeps its own.') + (o.driverId ? ' The driver is told.' : ''),
      fields: [{ name: 'reason', label: 'Why it is removed', type: 'text', required: true, maxlength: 200, placeholder: 'Booked twice' }] });
    if (!v) return;
    const upd = await MDM.store.removePackage(o.id, pkgId, { reason: v.reason, by: by() });
    toast('Package removed: ' + o.code + ' is now ' + money(upd.totals.total) + printAgain(o, true), 'ok', { timeout: 7000 });
  }

  // ---- Drawer footer: the next step for this status ---------------------------------------------------------------------------
  function btn(text, testid, cls, fn, attrs) { return el('button', Object.assign({ type: 'button', class: 'btn ' + cls, 'data-testid': testid, on: { click: () => act(fn) } }, attrs || {}), text); }
  // The payment step of a delivered order (client, 31/10/2026: "Request payment" beside Labels; 16/11/2026: a button for every payment
  // stage): the price still to finalise, then Request payment, then Mark as paid, or Verify payment once a slip is in. The same steps as
  // the board's cards (boardStep). An order on the weekly invoice is paid with its invoice, a paid one has nothing left to do.
  function paymentStep(o) {
    const p = o.payment || {};
    // A business order (20/11/2026): its charges are finalised once it is delivered or returned, then it is paid like any other.
    if (p.method === 'invoice') {
      if (o.status === 'delivered' && MDM.priceToFinalise(o)) return { key: 'price', label: 'Finalise price', testid: 'drawer-footer-finalise', run: () => confirmPrice(o) };
      if (MDM.toFinalise(o)) return { key: 'finalise', label: 'Finalise charges', testid: 'drawer-footer-finalise-charges', run: () => finaliseCharges(o) };
      if (!MDM.completedAt(o)) return null;
      if (p.status === 'requested') return { key: 'paid', label: 'Mark as paid', testid: 'drawer-footer-mark-paid', run: () => markPaid(o) };
      if (p.status === 'received') return { key: 'verify', label: 'Verify payment', testid: 'drawer-footer-verify', run: () => verify(o) };
      return null;
    }
    if (o.status !== 'delivered') return null;
    if (MDM.priceToFinalise(o)) return { key: 'price', label: 'Finalise price', testid: 'drawer-footer-finalise', run: () => confirmPrice(o) };
    if (p.status === 'invoiced') return null;
    if (p.status === 'pending') return { key: 'request', label: 'Request payment', testid: 'drawer-footer-request-payment', run: () => requestPayment(o) };
    if (p.status === 'requested') return { key: 'paid', label: 'Mark as paid', testid: 'drawer-footer-mark-paid', run: () => markPaid(o) };
    if (p.status === 'received') return { key: 'verify', label: 'Verify payment', testid: 'drawer-footer-verify', run: () => verify(o) };
    return null;
  }
  function footerFor(o, ctx) {
    const st = o.status, items = [];
    if (o.deleted) return [btn('Restore order', 'drawer-restore', 'btn--primary', () => restoreOrder(o))];
    const cancelBtn = () => btn('Cancel order', 'drawer-cancel', 'btn--ghost', () => cancelOrder(o));
    const labels = el('a', { class: 'btn btn--ghost', href: MDM.href('labels/?order=' + encodeURIComponent(o.id)), target: '_blank', rel: 'noopener', 'data-testid': 'drawer-labels' }, html(MDM.icon('printer', 16)), 'Labels');
    items.push(labels);
    if (open(o) || st === 'delivered') items.push(btn('Send update', 'drawer-send-update', 'btn--ghost', () => sendUpdate(o, statusMessage(o))));
    // Delete order (client, 24/11/2026): on every order that is not finished. One that was collected, paid for, charged or invoiced
    // stays on record: the button is greyed, its hint is the sentence the store would refuse with (MDM.deleteRefusal), and pressing it
    // says the same. A delivered or returned order can never be deleted, so it has no button beside its payment step.
    const refusal = MDM.deleteRefusal(o);
    if (st !== 'delivered' && st !== 'returned') items.push(btn('Delete order', 'drawer-delete', 'btn--ghost', () => deleteOrder(o), refusal ? { 'aria-disabled': 'true', title: refusal } : null));
    // A step marked done by mistake (client, 01/11/2026): the last delivery, or the collection while nothing is delivered yet.
    const doneStops = ((o.route && o.route.stops) || []).filter(x => x.status === 'done' && x.type !== 'return');
    if (st === 'delivered' || (doneStops.some(x => x.type !== 'pickup') && st === 'out_for_delivery')) items.push(btn('Undo delivered', 'drawer-undo-delivered', 'btn--ghost', () => undoLast(o, 'Delivered', ctx)));
    else if (['collected', 'out_for_delivery'].indexOf(st) >= 0 && doneStops.length) items.push(btn('Undo collected', 'drawer-undo-collected', 'btn--ghost', () => undoLast(o, 'Collected', ctx)));
    const payStep = paymentStep(o);
    if (payStep) items.push(btn(payStep.label, payStep.testid, 'btn--primary', payStep.run, { 'data-pay-step': payStep.key }));
    // Cancel order (client, 12/11/2026 evening: customers cancel before anyone is assigned, and after): on every order that is not
    // collected yet, with or without a driver. Once collected it goes through "Report failed", which brings the package back.
    if (MDM.CANCELLABLE.indexOf(st) >= 0) items.push(cancelBtn());
    if (st === 'requested' && MDM.priceAfterCollection(o)) {
      const sel = assignSelect(o, ctx, 'drawer-assign-driver');
      items.push(btn('Confirm price', 'drawer-confirm', 'btn--secondary', () => confirmPrice(o)), sel, btn('Assign driver', 'drawer-assign', 'btn--primary', () => assign(o, sel.value)));
    } else if (st === 'requested') {
      const sel = assignSelect(o, ctx, 'drawer-assign-driver');
      items.push(sel, btn('Assign driver', 'drawer-assign', 'btn--secondary', () => assign(o, sel.value)), btn('Confirm price', 'drawer-confirm', 'btn--primary', () => confirmPrice(o)));
    }
    else if (st === 'confirmed' || MDM.waitingAtOffice(o)) {
      const sel = assignSelect(o, ctx, 'drawer-assign-driver');
      items.push(sel, btn('Assign driver', 'drawer-assign', 'btn--primary', () => assign(o, sel.value)));
    } else if (st === 'assigned') items.push(btn('Reassign', 'drawer-reassign', 'btn--secondary', () => reassign(o, ctx)), btn('Dispatch', 'drawer-dispatch', 'btn--brand', () => dispatchOrder(o)));
    else if (st === 'dispatched') items.push(btn('Reassign', 'drawer-reassign', 'btn--secondary', () => reassign(o, ctx)), btn('On the way', 'drawer-start', 'btn--primary', () => startRoute(o)));
    // Reassign at every stage (client, 05/11/2026): before the collection too, the new driver goes to collect it.
    else if (st === 'on_the_way') items.push(btn('Report failed', 'drawer-fail', 'btn--ghost', () => reportFailed(o)), btn('Reassign', 'drawer-reassign', 'btn--ghost', () => reassign(o, ctx)), btn('Arrived', 'drawer-arrived', 'btn--secondary', () => arrived(o)), btn('Mark collected', 'drawer-collected', 'btn--primary', () => collected(o)));
    else if (st === 'arrived') items.push(btn('Report failed', 'drawer-fail', 'btn--ghost', () => reportFailed(o)), btn('Reassign', 'drawer-reassign', 'btn--secondary', () => reassign(o, ctx)), btn('Mark collected', 'drawer-collected', 'btn--primary', () => collected(o)));
    else if (st === 'collected') items.push(o.driverId ? btn('Reassign', 'drawer-reassign', 'btn--secondary', () => reassign(o, ctx)) : null, btn(o.batchId ? 'Dispatch for delivery' : 'Out for delivery', 'drawer-out', 'btn--primary', () => outForDelivery(o)));
    else if (st === 'out_for_delivery') items.push(btn('Report failed', 'drawer-fail', 'btn--ghost', () => reportFailed(o)), o.driverId ? btn('Reassign', 'drawer-reassign', 'btn--secondary', () => reassign(o, ctx)) : null, btn(nextStop(o, ['return']) ? 'Mark returned' : 'Mark delivered', 'drawer-deliver', 'btn--primary', () => delivered(o)));
    else if (st === 'failed') items.push(btn('Decide what happens next', 'drawer-resolve', 'btn--primary', () => resolveFailure(o, ctx)));
    else if (st === 'cancelled' && F.returnPending(o)) items.push(btn('Mark returned', 'drawer-mark-returned', 'btn--primary', () => markReturned(o)));
    return items.filter(Boolean);
  }
  // driverSelect: drivers covering the order's zone first (zone assignments, requirements §16), then the rest; off-duty marked.
  function driverChoices(o, ctx, current) {
    const zoneKey = ['collected', 'out_for_delivery'].indexOf(o.status) >= 0 || o.batchId ? (o.delivery || {}).zone : (o.collection || {}).zone;
    const z = ctx.zones.find(x => x.key === zoneKey);
    const inZone = d => (z && (z.driverIds || []).indexOf(d.id) >= 0) || (d.zones || []).indexOf(zoneKey) >= 0;
    const sorted = ctx.drivers.slice().sort((a, b) => (inZone(b) - inZone(a)) || ((a.status === 'offline') - (b.status === 'offline')) || a.name.localeCompare(b.name));
    return sorted.map(d => ({ value: d.id, disabled: d.id === current,
      label: d.name + (inZone(d) ? ' · ' + MDM.geo.zoneShort(zoneKey) : '') + (d.status === 'offline' ? ' (offline)' : d.status === 'on_route' ? ' (on route)' : '') + (ctx.onDuty[d.staffId] ? '' : ' · not punched in') }));
  }
  // assignSelect: the driver picker for a first assignment. The banner and the footer can both show one; they keep the same choice.
  function assignSelect(o, ctx, testid) {
    const sel = driverSelect(o, ctx, testid, null, state.drawer.assignChoice[o.id]);
    const peers = ctx.assignSelects = ctx.assignSelects || [];
    peers.push(sel);
    sel.addEventListener('change', () => { state.drawer.assignChoice[o.id] = sel.value; peers.forEach(x => { if (x !== sel) x.value = sel.value; }); });
    return sel;
  }
  function driverSelect(o, ctx, testid, current, chosen) {
    const opts = driverChoices(o, ctx, current);
    const sel = el('select', { class: 'select', 'aria-label': 'Driver', 'data-testid': testid }, opts.map(x => el('option', { value: x.value, disabled: x.disabled }, x.label)));
    const first = opts.find(x => !x.disabled); if (first) sel.value = first.value;
    if (chosen && chosen !== current && opts.some(x => x.value === chosen)) sel.value = chosen;
    return sel;
  }

  // ---- Actions ------------------------------------------------------------------------------------------------------------
  async function act(fn) {
    try { await fn(); }
    catch (e) { toast(e && e.message ? e.message : 'Something went wrong', 'danger'); }
  }
  // The order as it is now, before an action's dialog opens. One deleted meanwhile (another tab, another person) stops the action
  // here with the store's own words; deleted: true is for Delete order itself, which then says it is already deleted.
  async function fresh(o, deleted) {
    const cur = (await MDM.store.get('orders', o.id, { deleted: true })) || o;
    if (cur.deleted && !deleted) throw new MDM.StoreError('not_found', cur.code + ' was deleted');
    return cur;
  }
  // The live service's link carries the order's secret (MDM.remote.trackLink), so the customer opens it on any phone without signing in.
  function trackUrl(o) { return MDM.remote && MDM.remote.trackLink ? MDM.remote.trackLink(o) : o.trackToken ? MDM.href('track/?code=' + encodeURIComponent(o.code) + '&t=' + o.trackToken) : MDM.href('track/?order=' + encodeURIComponent(o.id)); }
  // A payment that is due links straight to the payment page, with the same secret, where the slip is uploaded (client, 25/11/2026:
  // "Pay and upload the slip" instead of "Pay and track"). The page links back to the tracking page.
  function payUrl(o) { return trackUrl(o).replace('/track/?', '/checkout/?'); }
  // A delivered order still to be paid says what is due, so Send update also works as a payment reminder.
  // The first message about an order carries its tracking link and what the link is for; the ones after it are the order number and
  // the update only (client, 20/11/2026). A payment that is due always has the link: that is where it is paid.
  const FIRST_UPDATE_LINES = ['Track your delivery and view the POD photo through the link.',
    'Once delivered, your delivery fee will be updated there, allowing you to make the payment easily.', 'Thank you for choosing Mr. Delivery Man!'];
  const updateSent = o => (o.events || []).some(e => e.type === 'update_sent');
  function statusWords(o) {
    if (o.status !== 'failed') return MDM.STATUS[o.status].customer;
    // What the driver reported, as the tracking page says it.
    const x = ((o.route && o.route.stops) || []).find(s => s.status === 'failed'), why = x ? String(x.remarks || '').trim() || MDM.failReasonLabel(x) : '';
    return (x && x.type === 'pickup' ? 'Collection' : 'Delivery') + ' could not be completed' + (why ? ' (' + why.replace(/[.\s]+$/, '') + ')' : '') + '. We will contact you';
  }
  function statusMessage(o) {
    const due = o.status === 'delivered' && o.payment && o.payment.method !== 'invoice' && o.payment.status === 'requested';
    const head = 'Mr. Delivery Man, order ' + o.code + ': ' + statusWords(o) + '.';
    if (due) return head + ' Amount due ' + money(o.totals.total) + '. Pay and upload the slip here: ' + payUrl(o);
    if (updateSent(o)) return head;
    return head + ' Track it here: ' + trackUrl(o) + '\n\n' + FIRST_UPDATE_LINES.join('\n\n');
  }
  // The payment request (client, 01/11/2026: "Request payment" sent nothing): the amount and the tracking link, where the customer pays
  // without signing in.
  function paymentMessage(o) {
    return 'Mr. Delivery Man, order ' + o.code + ': payment of ' + money(o.totals.total) + ' is due. Pay by bank transfer and upload the slip here: ' + payUrl(o);
  }
  // Send a message (client, 01/11/2026: Viber did not open): the text, then WhatsApp, Viber and SMS as buttons the operator taps, the
  // customer's own channel first. A real tap is what lets the browser open the app. Viber does not always take the text from its link,
  // so tapping Viber also copies the message to paste.
  function sendUpdate(o, text, opts) {
    opts = opts || {};
    const c = o.customer || {};
    const links = phone.links(c.phone, text);
    if (!links) { toast('This order has no phone number to message', 'warn'); return Promise.resolve(null); }
    const pref = c.notify === 'viber' ? 'viber' : c.notify === 'sms' ? 'sms' : 'whatsapp';
    const viber = links.viber + '&draft=' + encodeURIComponent(text);
    const channels = [['whatsapp', 'WhatsApp', links.wa, '_blank'], ['viber', 'Viber', viber, null], ['sms', 'SMS', links.sms, null]]
      .sort((a, b) => (b[0] === pref) - (a[0] === pref));
    return new Promise(resolve => {
      let sent = null;
      const close = el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'send-close' }, sent ? 'Done' : 'Close');
      const dlg = el('dialog', { class: 'dialog', 'aria-labelledby': 'send-title', 'data-testid': 'send-dialog' },
        el('div', { class: 'dialog__body stack-4' },
          el('h2', { class: 'dialog__title', id: 'send-title' }, opts.title || 'Send an update to ' + (c.name || 'the customer')),
          el('p', { class: 'muted small' }, phone.format(c.phone) + ' · prefers ' + (F.NOTIFY[pref] || 'WhatsApp')),
          el('textarea', { class: 'textarea', rows: text.indexOf('\n') >= 0 ? 9 : 4, readonly: true, 'data-testid': 'send-text', 'aria-label': 'Message' }, text),
          el('div', { class: 'row row--wrap' }, channels.map(([ch, label, href, target]) => el('a', { class: 'btn ' + (ch === pref ? 'btn--primary' : 'btn--secondary'), href, target, rel: target ? 'noopener' : null, 'data-testid': 'send-' + ch,
            on: { click: () => {
              if (ch === 'viber') MDM.ui.copy(text).then(() => toast('Message copied: paste it into the Viber chat if it is empty.', 'ok')).catch(() => {});
              sent = ch; close.textContent = 'Done';
              MDM.store.addEvent(o.id, { type: 'update_sent', label: (opts.what || 'Update') + ' sent via ' + F.NOTIFY[ch], by: by(), visibility: 'internal' }).catch(() => {});
            } } }, label))),
          el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'send-copy', on: { click: () => MDM.ui.copy(text).then(() => toast('Message copied', 'ok')).catch(() => {}) } }, html(MDM.icon('copy', 16)), 'Copy the message')),
        el('div', { class: 'dialog__footer' }, close));
      close.addEventListener('click', () => dlg.close());
      dlg.addEventListener('close', () => { dlg.remove(); resolve(sent); });
      document.body.appendChild(dlg);
      if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
      const first = dlg.querySelector('[data-testid="send-' + pref + '"]'); if (first) first.focus();
    });
  }
  async function storePhoto(file, orderId, kind) {
    if (!file) return null;
    const img = await MDM.ui.imageToJpeg(file, { maxEdge: 1000, quality: 0.8 });
    const r = await MDM.store.insert('files', { kind, orderId, name: file.name || (kind + '.jpg'), type: img.type, size: img.size, dataUrl: img.dataUrl, at: new Date().toISOString() });
    return r.id;
  }
  const upfrontDefault = o => !!(o.payment && o.payment.upfrontRequired) || ((state.settings || {}).rules || {}).paymentTiming === 'upfront';
  // What a correction after delivery does to the bill (correctable): the invoice already sent shows the new total.
  const correctionNote = o => !correctable(o) || o.payment.status === 'pending' ? ''
    : ' Already delivered: the invoice changes to the new total' + (o.payment.status === 'received' ? '; the customer\'s transfer slip of ' + money(o.payment.paidAmount != null ? o.payment.paidAmount : o.totals.total) + ' still waits to be checked.' : '.');
  // The price as an item table the office edits (client, 12/11/2026 evening: "editable and add row style", as in their invoicing
  // tool). Each package row has its rate (packages of one kind at one price share a row; "Price each one" opens them up), a shopping
  // order has what the items cost at each shop, and "Add row" adds a line with what it is, a quantity and a rate: a vehicle, naalu,
  // waiting time, a discount, anything else. Lines that follow the order by themselves (the airport, Maldivian Cargo and shopping
  // fees, a charge billed from Charges) are listed and are not typed over. Resolves with what store.confirmPrice takes, or null.
  const ROW_TYPES = MDM.ADJUSTMENT_PRESETS.filter(p => p.value !== 'quote');
  function priceEditor(o) {
    const settings = state.settings || {}, pct = Number((settings.rates || {}).shoppingPct) || 10;
    const base = MDM.pricing.priceRows(o, settings);
    const pkgById = {}; (o.packages || []).forEach((p, i) => { pkgById[p.id] = { p, n: i + 1 }; });
    const confirmed = !!o.pricing && o.pricing.status === 'confirmed';
    const finalise = MDM.priceToFinalise(o), delivered = o.status === 'delivered';
    const canAsk = o.payment && o.payment.method !== 'invoice' && o.payment.status === 'pending' && !delivered;
    const m = {
      pkgs: base.filter(r => r.kind === 'package').map(r => ({ ids: r.ids.slice(), label: r.label, sub: r.sub, rate: r.rate })),
      shops: MDM.orderShops(o).map(x => ({ key: x.key, name: MDM.shopName(x.shop), list: x.shop.list || '', receipt: x.shop.receiptTotal > 0 ? Math.round(x.shop.receiptTotal) : null, cost: x.shop.budget || '' })),
      // More receipts at a shop (client, 14/11/2026): each its own row under the shop's first receipt; the shopping fee follows them.
      receipts: [].concat(...MDM.orderShops(o).map(x => (x.shop.extraReceipts || []).map(r => ({ id: r.id, shop: x.key, amount: r.amount, note: r.note || '', photoId: r.photoId || null, file: null })))),
      fixed: base.filter(r => r.kind === 'goods' || (r.kind === 'fee' && r.key !== 'shopping') || (r.kind === 'row' && r.chargeId)),
      rows: base.filter(r => r.kind === 'row' && !r.chargeId).map(r => ({ id: r.id, preset: r.preset, description: r.description, qty: r.qty, rate: r.rate })),
    };
    // The rows this table shows: saving takes off only the ones removed here, never a row a colleague added meanwhile.
    const known = m.rows.map(r => r.id), knownReceipts = m.receipts.map(r => r.id);
    const withReceipt = () => m.shops.filter(x => x.receipt != null);
    const receiptsAt = x => m.receipts.filter(r => r.shop === x.key);
    const shopCost = x => (x.receipt != null ? x.receipt : Math.max(0, Math.round(Number(x.cost) || 0))) + receiptsAt(x).reduce((n, r) => n + Math.max(0, Math.round(Number(r.amount) || 0)), 0);
    const num = c => { const t = trim(c.value); return t === '' || (c.validity && c.validity.badInput) ? NaN : Number(t); };
    const whole = c => { const v = num(c); return isNaN(v) ? 0 : Math.round(v); };
    const cell = (cls, ...kids) => el('div', { class: 'pedit__' + cls }, kids);
    const numberInput = (value, name, testid, min) => el('input', { class: 'input input--sm pedit__num', type: 'number', inputmode: 'numeric', step: 1, min, value: value == null ? '' : String(value), 'aria-label': name, 'data-testid': testid });
    const amountCell = () => el('div', { class: 'pedit__amount mono', 'data-testid': 'price-amount' });
    const list = el('div', { class: 'pedit__rows', 'data-testid': 'price-rows' });
    const totalEl = el('span', { class: 'mono', 'data-testid': 'price-total' });
    const formError = el('div', { class: 'field__error dialog__error', role: 'alert', hidden: true, 'data-testid': 'price-error' });
    let live = [];
    function tally() {
      let sum = 0;
      live.forEach(r => { const a = r.amount(); r.out.textContent = money(a); sum += a; });
      totalEl.textContent = money(sum);
      formError.hidden = true;
      return sum;
    }
    function pkgRow(g) {
      const rate = numberInput(g.rate, 'Rate for ' + g.label + (g.sub ? ', ' + g.sub : ''), 'price-rate', 0), out = amountCell();
      rate.addEventListener('input', () => { g.rate = rate.value; tally(); });
      const each = g.ids.length > 1 ? el('button', { type: 'button', class: 'pedit__link', 'data-testid': 'price-each', on: { click: () => {
        m.pkgs.splice(m.pkgs.indexOf(g), 1, ...g.ids.map(id => ({ ids: [id], label: g.label, sub: pkgById[id].p.description || 'Package ' + pkgById[id].n, rate: g.rate })));
        paint();
      } } }, 'Price each one') : null;
      return { out, amount: () => g.ids.length * whole(rate), check: () => (isNaN(num(rate)) || num(rate) < 0 ? [rate, 'Enter the rate of every row, 0 or more'] : null),
        node: el('div', { class: 'pedit__row', 'data-testid': 'price-row', 'data-kind': 'package', 'data-qty': String(g.ids.length) },
          cell('item', el('span', { class: 'pedit__name' }, g.label), g.sub ? el('span', { class: 'summary__sub' }, g.sub) : null, each),
          cell('qty mono', el('span', { class: 'ptable__k' }, 'Qty '), String(g.ids.length)), cell('rate', rate), out, cell('x')) };
    }
    function shopRow(x) {
      const out = amountCell();
      if (x.receipt != null) return { out, amount: () => x.receipt, check: () => null, node: el('div', { class: 'pedit__row pedit__row--auto', 'data-testid': 'price-row', 'data-kind': 'receipt' },
        cell('item', el('span', { class: 'pedit__name' }, 'Receipt at ' + x.name), el('span', { class: 'summary__sub' }, 'From the shop receipt')), cell('qty mono'), cell('rate'), out, cell('x')) };
      const cost = numberInput(x.cost, 'Items at ' + x.name + ', MVR', 'price-items', 0);
      cost.addEventListener('input', () => { x.cost = cost.value; tally(); });
      return { out, amount: () => whole(cost), check: () => (isNaN(num(cost)) || num(cost) < 0 ? [cost, 'Enter what the items cost, as agreed on the call'] : null),
        node: el('div', { class: 'pedit__row', 'data-testid': 'price-row', 'data-kind': 'items', 'data-shop': x.key },
          cell('item', el('span', { class: 'pedit__name' }, 'Items at ' + x.name), el('span', { class: 'summary__sub' }, x.list ? 'To buy: ' + x.list : 'As agreed with the customer on the call')),
          cell('qty mono', el('span', { class: 'ptable__k' }, 'Qty '), '1'), cell('rate', cost), out, cell('x')) };
    }
    // Another receipt at a shop: what it is for, its total and, when the office has it, its photo.
    function receiptRow(r) {
      const shops = withReceipt(), shop = m.shops.find(x => x.key === r.shop) || shops[0];
      const where = shops.length > 1 ? el('select', { class: 'select select--sm', 'aria-label': 'Shop', 'data-testid': 'price-receipt-shop' }, shops.map(x => el('option', { value: x.key }, 'Receipt at ' + x.name)))
        : el('span', { class: 'pedit__name' }, 'Receipt ' + (receiptsAt(shop).indexOf(r) + 2) + ' at ' + shop.name);
      if (shops.length > 1) { where.value = shop.key; where.addEventListener('change', () => { r.shop = where.value; paint(); const made = live.find(x => x.r === r); if (made) made.first.focus(); }); }
      const note = el('input', { class: 'input input--sm', type: 'text', placeholder: 'What it is for', 'aria-label': 'What this receipt is for', maxlength: 120, value: r.note || '', 'data-testid': 'price-receipt-note' });
      const amount = numberInput(r.amount, 'Receipt total, MVR', 'price-receipt-amount', 1), out = amountCell();
      note.addEventListener('input', () => { r.note = note.value; });
      amount.addEventListener('input', () => { r.amount = amount.value; tally(); });
      const file = el('input', { type: 'file', accept: 'image/*', hidden: true, 'aria-label': 'Photo of the receipt', 'data-testid': 'price-receipt-file' });
      const pick = el('button', { type: 'button', class: 'pedit__link', 'data-testid': 'price-receipt-photo', on: { click: () => file.click() } });
      const said = () => { pick.textContent = r.file ? 'Photo: ' + r.file.name + ' (change)' : r.photoId ? 'Photo attached (replace)' : 'Add a photo of the receipt'; };
      file.addEventListener('change', () => { if (file.files && file.files[0]) { r.file = file.files[0]; said(); } });
      said();
      const remove = el('button', { type: 'button', class: 'btn btn--ghost btn--icon btn--sm', 'aria-label': 'Remove this receipt', title: 'Remove this receipt', 'data-testid': 'price-row-remove',
        on: { click: () => { m.receipts.splice(m.receipts.indexOf(r), 1); paint(); (receiptBtn || addBtn).focus(); } } }, html(MDM.icon('x', 16)));
      return { out, r, first: shops.length > 1 ? where : note, amount: () => Math.max(0, whole(amount)),
        check: () => (isNaN(num(amount)) || !(num(amount) > 0) ? [amount, 'Enter the total of each receipt, or remove the row'] : null),
        node: el('div', { class: 'pedit__row pedit__row--receipt', 'data-testid': 'price-row', 'data-kind': 'receipt-extra', 'data-shop': shop.key, 'data-receipt-id': r.id || null },
          cell('item', el('div', { class: 'pedit__pair' }, where, note), pick, file), cell('qty mono'), cell('rate', amount), out, cell('x', remove)) };
    }
    function fixedRow(r, amount) {
      const out = amountCell();
      return { out, amount: amount || (() => r.amount), check: () => null, node: el('div', { class: 'pedit__row pedit__row--auto', 'data-testid': 'price-row', 'data-kind': r.chargeId ? 'charge' : r.kind },
        cell('item', el('span', { class: 'pedit__name' }, r.label), el('span', { class: 'summary__sub' }, [r.sub, r.chargeId ? 'Billed from Charges' : r.kind === 'fee' ? 'Added by itself' : ''].filter(Boolean).join(' · '))),
        cell('qty mono', r.qty != null ? [el('span', { class: 'ptable__k' }, 'Qty '), String(r.qty)] : null), cell('rate mono', r.rate != null ? money(r.rate) : null), out, cell('x')) };
    }
    function extraRow(r) {
      const type = el('select', { class: 'select select--sm', 'aria-label': 'Item', 'data-testid': 'price-row-type' }, el('option', { value: '' }, 'Choose item'), ROW_TYPES.map(t => el('option', { value: t.value }, t.label)));
      type.value = r.preset || '';
      const text = el('input', { class: 'input input--sm', type: 'text', placeholder: 'Description', 'aria-label': 'Description', maxlength: 120, value: r.description || '', 'data-testid': 'price-row-text' });
      const qty = numberInput(r.qty || 1, 'Quantity', 'price-row-qty', 1), rate = numberInput(r.rate, 'Rate, MVR', 'price-rate'), out = amountCell();
      const sync = () => { r.preset = type.value; r.description = text.value; r.qty = qty.value; r.rate = rate.value; tally(); };
      [type, text, qty, rate].forEach(c => { c.addEventListener('input', sync); c.addEventListener('change', sync); });
      const remove = el('button', { type: 'button', class: 'btn btn--ghost btn--icon btn--sm', 'aria-label': 'Remove this row', title: 'Remove this row', 'data-testid': 'price-row-remove',
        on: { click: () => { m.rows.splice(m.rows.indexOf(r), 1); paint(); addBtn.focus(); } } }, html(MDM.icon('x', 16)));
      return { out, first: type,
        // A discount takes money off whichever way it is typed.
        amount: () => { const v = whole(rate); return Math.max(1, whole(qty) || 1) * (type.value === 'discount' && v > 0 ? -v : v); },
        check: () => (!type.value ? [type, 'Choose what each added row is, or remove the row'] : type.value === 'other' && !trim(text.value) ? [text, 'Describe the row'] : isNaN(num(qty)) || num(qty) < 1 || num(qty) % 1 ? [qty, 'A quantity is a whole number, 1 or more']
          : isNaN(num(rate)) || !num(rate) ? [rate, 'Enter the rate of every row, or remove the row'] : null),
        node: el('div', { class: 'pedit__row pedit__row--edit', 'data-testid': 'price-row', 'data-kind': 'row', 'data-row-id': r.id || null }, cell('item', type, text), cell('qty', qty), cell('rate', rate), out, cell('x', remove)) };
    }
    function paint() {
      live = m.pkgs.map(pkgRow);
      m.shops.forEach(x => { live.push(shopRow(x)); receiptsAt(x).forEach(r => live.push(receiptRow(r))); });
      if (m.shops.length) live.push(fixedRow({ kind: 'fee', key: 'shopping', label: 'Shopping fee ' + pct + '%', sub: m.receipts.length ? 'of the receipts' : 'of the items' }, () => m.shops.reduce((n, x) => n + Math.round(shopCost(x) * pct / 100), 0)));
      live = live.concat(m.fixed.map(r => fixedRow(r)), m.rows.map(extraRow));
      list.replaceChildren(...live.map(r => r.node));
      vehicleBtn.hidden = !wantsVehicle || m.rows.some(r => r.preset === 'vehicle');
      tally();
    }
    const addRow = r => { m.rows.push(r); paint(); const made = live[live.length - 1]; (r.preset ? made.node.querySelector('[data-testid="price-rate"]') : made.first).focus(); };
    const addBtn = el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'price-add-row', on: { click: () => addRow({ id: null, preset: '', description: '', qty: 1, rate: '' }) } }, html(MDM.icon('plus', 16)), 'Add row');
    // A second receipt from the shop (client, 14/11/2026): its own row, counted as items bought, so the shopping fee follows it and
    // nobody works the percentage out by hand. Offered once the shop's first receipt is in.
    const receiptBtn = withReceipt().length ? el('button', { type: 'button', class: 'btn btn--secondary btn--sm', 'data-testid': 'price-add-receipt', on: { click: () => {
      const r = { id: null, shop: withReceipt()[0].key, amount: '', note: '', photoId: null, file: null };
      m.receipts.push(r); paint(); live.find(x => x.r === r).first.focus();
    } } }, html(MDM.icon('plus', 16)), 'Add receipt') : null;
    // An extra vehicle the customer asked for, or a package that needs one: one press adds the row at the rate card's vehicle rate.
    const wantsVehicle = !!o.extraVehicle || (o.packages || []).some(p => p.needsVehicle);
    const vehicleBtn = el('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'data-testid': 'price-add-vehicle', hidden: true, on: { click: () => addRow({ id: null, preset: 'vehicle', description: '', qty: 1, rate: vehicleRate() || '' }) } },
      html(MDM.icon('plus', 16)), o.extraVehicle ? 'Add the vehicle the customer asked for' : 'Add a vehicle charge');
    const remarks = el('textarea', { class: 'textarea', id: 'price-remarks', rows: 2, placeholder: 'Checked the photo: 2 boxes, needs the pickup truck', 'data-testid': 'price-remarks' });
    const ask = canAsk ? el('input', { type: 'checkbox', id: 'price-ask', checked: upfrontDefault(o), 'data-testid': 'price-request-payment' }) : null;
    const est = o.estimate ? money(o.estimate.min) + (o.estimate.max !== o.estimate.min ? ' to ' + money(o.estimate.max) : '') : money(o.totals.total);
    const okBtn = el('button', { type: 'submit', class: 'btn btn--primary', 'data-testid': 'price-ok' }, finalise ? 'Finalise price' : confirmed ? 'Save price' : 'Confirm price');
    const cancelBtn = el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'price-cancel' }, 'Cancel');
    const form = el('form', { method: 'dialog', class: 'dialog__form', novalidate: true },
      el('h2', { class: 'dialog__title', id: 'price-title' }, (finalise ? 'Finalise the price for ' : confirmed ? 'Change the price of ' : 'Confirm the price for ') + o.code),
      el('p', { class: 'dialog__message' }, 'Now ' + money(o.totals.total) + (confirmed ? '' : ', estimate ' + est) + '. ' + (finalise ? 'Set it from the collection photo. ' : '') + 'Type the rate of each row. "Add row" adds a vehicle, naalu or any other line.' +
        (receiptBtn ? ' "Add receipt" adds another receipt from the shop; the ' + pct + '% shopping fee follows it.' : '') +
        (m.shops.some(x => x.receipt == null) ? ' Enter the items as agreed with the customer on the call; the ' + pct + '% shopping fee follows them.' : '') +
        (finalise && delivered && o.payment && o.payment.status === 'pending' ? ' The invoice goes out once you confirm.' : '') + correctionNote(o)),
      el('div', { class: 'dialog__fields' },
        el('div', { class: 'pedit' },
          el('div', { class: 'pedit__head', 'aria-hidden': 'true' }, ['Item', 'Qty', 'Rate (MVR)', 'Amount', ''].map(h => el('span', null, h))),
          list,
          el('div', { class: 'pedit__foot' }, el('div', { class: 'row row--wrap' }, addBtn, receiptBtn, vehicleBtn), el('div', { class: 'pedit__total' }, el('span', null, 'Total'), totalEl))),
        el('div', { class: 'field' }, el('label', { for: 'price-remarks' }, 'Remarks', el('span', { class: 'optional' }, ' (optional)')), remarks),
        ask ? el('div', { class: 'field' }, el('label', { class: 'checkbox', for: 'price-ask' }, ask, el('span', null, 'Ask the customer to pay now', el('span', { class: 'hint' }, 'Otherwise the invoice goes out after delivery')))) : null,
        formError),
      el('div', { class: 'dialog__actions' }, cancelBtn, okBtn));
    const dlg = el('dialog', { class: 'dialog dialog--wide dialog--price', 'aria-labelledby': 'price-title', 'data-testid': 'price-dialog' }, form);
    return new Promise(resolve => {
      let result = null;
      form.addEventListener('submit', e => {
        e.preventDefault();
        const bad = live.map(r => r.check()).find(Boolean);
        if (bad) { formError.textContent = bad[1]; formError.hidden = false; try { bad[0].focus({ preventScroll: false }); } catch (x) { bad[0].focus(); } return; }
        const packages = {}; m.pkgs.forEach(g => g.ids.forEach(id => { packages[id] = Math.round(Number(g.rate) || 0); }));
        const open = m.shops.filter(x => x.receipt == null);
        result = { items: Object.assign({ packages, known, rows: m.rows.map(r => ({ id: r.id || null, preset: r.preset, description: trim(r.description), qty: Math.max(1, Math.round(Number(r.qty) || 1)), rate: Math.round(Number(r.rate) || 0) })) },
            m.shops.length ? { knownReceipts, receipts: m.receipts.map(r => ({ id: r.id || null, shop: r.shop, amount: Math.round(Number(r.amount) || 0), note: trim(r.note), photoId: r.photoId || null, file: r.file || null })) } : null),
          itemCosts: open.length ? open.reduce((x, s) => { x[s.key] = Math.max(0, Math.round(Number(s.cost) || 0)); return x; }, {}) : null,
          remarks: trim(remarks.value), requestPayment: !!(ask && ask.checked), total: tally() };
        dlg.close();
      });
      cancelBtn.addEventListener('click', () => dlg.close());
      dlg.addEventListener('click', e => {
        if (e.target !== dlg) return;
        const r = dlg.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dlg.close();
      });
      dlg.addEventListener('close', () => { dlg.remove(); resolve(result); });
      document.body.appendChild(dlg);
      paint();
      if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
      const first = list.querySelector('input'); (first || okBtn).focus();
      if (first && first.select) first.select();
    });
  }
  async function confirmPrice(o) {
    o = await fresh(o);
    if (document.querySelector('dialog[data-testid="price-dialog"]')) return;
    const delivered = o.status === 'delivered';
    const v = await priceEditor(o);
    if (!v) return;
    // A photo chosen for an added receipt is stored first; the price then carries its id.
    if (v.items.receipts) {
      const receipts = [];
      for (const r of v.items.receipts) receipts.push({ id: r.id, shop: r.shop, amount: r.amount, note: r.note, photoId: r.file ? await storePhoto(r.file, o.id, 'receipt') : r.photoId });
      v.items.receipts = receipts;
    }
    const upd = await MDM.store.confirmPrice(o.id, { items: v.items, itemCosts: v.itemCosts, remarks: v.remarks, requestPayment: v.requestPayment, by: by() });
    toast('Price confirmed: ' + money(upd.totals.total) + (upd.payment.status === 'requested' ? (delivered ? ', invoice sent' : ', payment requested') : ''), 'ok');
  }
  async function addAdjustment(o) {
    const presets = MDM.ADJUSTMENT_PRESETS.filter(p => p.value !== 'quote');
    const v = await dialog({ title: 'Adjust the price of ' + o.code, message: (o.pricing && o.pricing.status === 'confirmed' ? 'The customer sees the new total on the tracking page.' : 'Added to the estimate before the price is confirmed.') + correctionNote(o), okLabel: 'Add adjustment',
      fields: [
        { name: 'preset', label: 'Type', type: 'select', options: presets, value: presets[0].value },
        { name: 'amount', label: 'Amount (MVR)', type: 'number', required: true, step: 1, hint: 'Discounts are negative, for example −20', validate: (val, all) => all.preset === 'discount' ? (val < 0 ? null : 'A discount is a negative amount') : (val > 0 ? null : 'Enter an amount above 0') },
        { name: 'label', label: 'Shown as', type: 'text', placeholder: 'Waiting time at the harbour' },
        { name: 'remarks', label: 'Remarks', type: 'textarea', rows: 2, required: true, placeholder: 'Why the price changed' }] });
    if (!v) return;
    await MDM.store.addAdjustment(o.id, { preset: v.preset, label: trim(v.label) || undefined, amount: v.amount, remarks: v.remarks, by: by() });
    toast('Adjustment added', 'ok');
  }
  // §2.3: an extra vehicle charge on any order, prefilled from the rate card when it has a vehicle rate.
  async function addVehicleCharge(o) {
    o = await fresh(o);
    if (o.status === 'cancelled') { toast(o.code + ' is cancelled: no vehicle charge', 'warn'); return; }
    const rate = vehicleRate();
    const big = bigPackagesText(o);
    const confirmed = o.pricing && o.pricing.status === 'confirmed';
    const already = vehicleCharges(o);
    const v = await dialog({ title: 'Extra vehicle charge · ' + o.code, okLabel: 'Add vehicle charge',
      message: (o.extraVehicle ? 'The customer asked for an extra vehicle. ' : '') + (already.length ? 'Vehicle charges already on this order: ' + money(sum(already, a => a.amount)) + '. ' : '') +
        'Current total ' + money(o.totals.total) + (big ? ' for ' + big : '') + '. ' +
        (confirmed ? 'The customer sees the new total on the tracking page.' : 'It is part of the price you confirm.') +
        (isPaid(o) ? ' The customer already paid ' + money(o.payment.paidAmount != null ? o.payment.paidAmount : o.totals.total) + ': the charge is due on top.' : ''),
      fields: [
        { name: 'amount', label: 'Vehicle charge (MVR)', type: 'number', required: true, min: 1, step: 1, value: rate, hint: rate ? 'Rate card: ' + money(rate) : 'No vehicle rate on the rate card: enter the agreed amount' },
        { name: 'remarks', label: 'Remarks', type: 'textarea', rows: 2, placeholder: 'Pickup truck for the 2 wardrobe boxes' },
        { name: 'paidOut', label: 'Paid for the vehicle (MVR)', type: 'number', min: 0, step: 1, hint: 'What the driver or the office paid the vehicle, for petty cash', fold: 'Paid for the vehicle' },
        { name: 'paidBy', label: 'Paid by', type: 'segmented', options: PAID_BY, value: 'driver', fold: 'Paid for the vehicle' }] });
    if (!v) return;
    const upd = await MDM.store.addVehicleCharge(o.id, { amount: v.amount, remarks: v.remarks, paidOut: v.paidOut || null, paidBy: v.paidBy, by: by() });
    toast('Vehicle charge ' + money(v.amount) + ' added · total ' + money(upd.totals.total), 'ok');
  }
  // §2.3: change one package's category (Bag, Box, XL-size package). The store re-prices it and logs the change with the price.
  async function changeCategory(o, pkgId) {
    o = await fresh(o);
    const settings = state.settings || await MDM.store.settings();
    const idx = (o.packages || []).findIndex(p => p.id === pkgId);
    const pkg = o.packages[idx];
    if (!pkg) { toast('This package is no longer on the order', 'warn'); return; }
    if (!open(o) && !correctable(o)) { toast(o.code + (o.status === 'delivered' ? ' is paid or invoiced' : ' is ' + MDM.STATUS[o.status].label.toLowerCase()) + ': the category can no longer change', 'warn'); return; }
    const business = o.service === 'business';   // the store re-tiers every business package whose size changes
    const acc = business && o.accountId ? await MDM.store.get('business_accounts', o.accountId) : null;
    const tiers = business ? MDM.pricing.accountTiers(acc, settings) : [];
    // The line price for each category: business packages move to the account's agreed rate for the matching size category (the store
    // does the same), or the default rate card when the business has no agreed rate for that size.
    const lineFor = size => {
      if (business) {
        const t = tiers.find(x => x.size === size) || MDM.pricing.businessTiers(settings).find(x => x.size === size);
        return t ? { amount: MDM.pricing.businessRate(acc, t.value, settings), note: acc && acc.rates && acc.rates[t.value] == null ? 'default rate' : '' } : null;
      }
      const q = MDM.pricing.quote({ service: o.service === 'store' ? 'pick' : o.service, packages: o.packages.map(p => p.id === pkgId ? Object.assign({}, p, { size }) : p) }, settings);
      return { amount: q.packages[idx].price.lineTotal, note: '' };
    };
    const options = SIZE_OPTIONS.map(s => { const line = lineFor(s.value); return { value: s.value, label: s.label, hint: line ? money(line.amount) + (line.note ? ', ' + line.note : '') : 'No rate' }; });
    const current = pkg.price ? pkg.price.lineTotal : 0;
    const v = await dialog({ title: 'Change category · package ' + (idx + 1), okLabel: 'Change category',
      message: (pkg.description ? pkg.description + '. ' : '') + 'Now ' + MDM.pricing.sizeLabel(pkg.size) + ' at ' + money(current) + '. Choose the category the package really is; ' +
        (business ? 'it moves to the business\'s rate for that size, ' : '') + 'the price and the order total follow and the change is logged with your name.' + correctionNote(o),
      fields: [
        { name: 'size', label: 'Package category', type: 'segmented', required: true, options, value: pkg.size, validate: val => val === pkg.size ? 'Choose a different category' : null },
        { name: 'remarks', label: 'Why it changed', type: 'textarea', rows: 2, placeholder: 'Driver found two boxes taped together, not a bag' }] });
    if (!v) return;
    const before = o.totals.total;
    // For business packages the store also moves the package to the matching size category at the account's agreed rate (§5.2).
    const upd = await MDM.store.updatePackages(o.id, { [pkgId]: { size: v.size } }, by());
    if (v.remarks) await MDM.store.addNote(o.id, { text: 'Package ' + (idx + 1) + ' category ' + MDM.pricing.sizeLabel(pkg.size) + ' to ' + MDM.pricing.sizeLabel(v.size) + ': ' + v.remarks, by: by() });
    toast('Package ' + (idx + 1) + ' is now ' + MDM.pricing.sizeLabel(v.size) + ' · total ' + money(before) + ' to ' + money(upd.totals.total), 'ok');
  }
  // §5.3 note: the boat can change after booking (speedboat changed, missed, delayed); the store keeps the history and tells the driver.
  async function updateBoat(o) {
    o = await fresh(o);
    const b = (o.delivery && o.delivery.boat) || {};
    const jetties = MDM.geo.jetties().map(t => ({ value: t.value, label: t.label }));
    const v = await dialog({ title: 'Update boat details · ' + o.code, okLabel: 'Save boat details',
      message: 'Now ' + ([vesselLabel(b.vesselType), b.name].filter(Boolean).join(' ') || 'no vessel') + (departureText(b) ? ', departs ' + departureText(b) : '') + '. The driver' + (o.accountId ? ', the business' : '') + ' and the tracking page get the new details.',
      fields: [
        { name: 'reason', label: 'What happened', type: 'select', required: true, options: MDM.BOAT_CHANGE_REASONS, value: 'changed' },
        { name: 'vesselType', label: 'Vessel', type: 'segmented', required: true, options: MDM.VESSEL_TYPES, value: b.vesselType || 'speedboat' },
        { name: 'name', label: 'Boat, ferry or speedboat name', type: 'text', required: true, value: b.name || '' },
        { name: 'departureDate', label: 'Departure date', type: 'date', required: true, value: b.departureDate || dayKey(new Date()) },
        { name: 'departureTime', label: 'Departure time', type: 'time', required: true, value: b.departureTime || '' },
        { name: 'jetty', label: 'Harbour or jetty', type: 'select', required: true, options: jetties, value: b.jetty && jetties.some(j => j.value === b.jetty) ? b.jetty : jetties[0].value },
        { name: 'island', label: 'Destination island', type: 'text', required: true, value: b.island || '' },
        { name: 'address', label: 'Destination address', type: 'text', value: b.address || '' },
        { name: 'contact', label: 'Contact of the boat', type: 'tel', intl: true, value: b.contact || '' },
        { name: 'note', label: 'Note', type: 'textarea', rows: 2, placeholder: 'Huraa Speed 1 was full, sent on Huraa Speed 2', validate: (val, all) => all.reason === 'other' && !val ? 'Say what happened' : null }] });
    if (!v) return;
    const count = (b.history || []).length;
    const upd = await MDM.store.updateBoat(o.id, { vesselType: v.vesselType, name: v.name, departureDate: v.departureDate, departureTime: v.departureTime, jetty: v.jetty, island: v.island, address: v.address, contact: v.contact ? (phone.normalize(v.contact) || v.contact) : '' },
      { reason: v.reason, note: v.note, by: by() });
    const changed = ((upd.delivery && upd.delivery.boat && upd.delivery.boat.history) || []).length > count;
    toast(changed ? 'Boat details updated' + (upd.driverId ? ', the driver is notified' : '') : 'Nothing changed', 'ok');
  }
  // Change the delivery method (client, 05/11/2026: a Maldivian Cargo order the customer then wanted delivered home). Step one picks
  // the method, step two its details and the receiver; store.changeDeliveryMethod moves every package there and the fee follows it.
  async function changeMethod(o) {
    o = await fresh(o);
    const d = o.delivery || {}, cur = methodOf(o);
    // 'home delivery', 'Maldivian Cargo' (a name keeps its capitals)
    const said = v => v === 'cargo' ? MDM.deliveryMethodLabel(v) : MDM.deliveryMethodLabel(v).toLowerCase();
    const choices = MDM.DELIVERY_METHODS.filter(x => x.value !== cur).map(x => ({ value: x.value, label: x.label }));
    const pick = await dialog({ title: 'Change delivery method · ' + o.code, okLabel: 'Next',
      message: 'Now ' + said(cur) + '. Every package goes to the new delivery, and the Maldivian Cargo or airport fee follows the method.',
      fields: [{ name: 'method', label: 'New delivery method', type: 'segmented', required: true, options: choices, value: choices[0].value }] });
    if (!pick) return;
    const m = pick.method, name = MDM.deliveryMethodLabel(m);
    const b = d.boat || {}, c = d.cargo || {}, a = d.airport || {};
    const zones = MDM.geo.zoneOptions().filter(z => z.value !== 'airport');
    const jetties = MDM.geo.jetties().map(t => ({ value: t.value, label: t.label }));
    const points = MDM.geo.airportPoints().map(x => ({ value: x.value, label: x.label }));
    const atCounter = (v, all) => all.point === 'resort_counters' && !v ? 'Needed for a resort counter' : null;
    const own = {
      home: [
        { name: 'address', label: 'Delivery address', type: 'text', required: true, placeholder: 'House or building, street' },
        { name: 'zone', label: 'Delivery zone', type: 'select', required: true, options: zones, value: zones.some(z => z.value === d.zone) ? d.zone : 'male' },
        { name: 'landmark', label: 'Landmark', type: 'text' }],
      boat: [
        { name: 'island', label: 'Destination island', type: 'text', required: true, value: b.island || c.island || '', placeholder: 'For example Thoddoo, Alifu Alifu' },
        { name: 'boatAddress', label: 'Destination address', type: 'text', value: b.address || '', placeholder: 'House name on the island' },
        { name: 'vesselType', label: 'Vessel', type: 'segmented', required: true, options: MDM.VESSEL_TYPES, value: b.vesselType || 'speedboat' },
        { name: 'name', label: 'Boat, ferry or speedboat name', type: 'text', value: b.name || '', hint: 'Can follow later with Update boat details' },
        { name: 'jetty', label: 'Harbour or jetty', type: 'select', required: true, options: jetties, value: b.jetty && jetties.some(j => j.value === b.jetty) ? b.jetty : jetties[0].value },
        { name: 'departureDate', label: 'Departure date', type: 'date', value: b.departureDate || '' },
        { name: 'departureTime', label: 'Departure time', type: 'time', value: b.departureTime || '' },
        { name: 'contact', label: 'Contact of the boat', type: 'tel', intl: true, value: b.contact || '' }],
      cargo: [
        { name: 'island', label: 'Destination island', type: 'text', required: true, value: c.island || b.island || '', placeholder: 'For example Kulhudhuffushi, Haa Dhaalu' },
        { name: 'consignee', label: 'Name on the cargo', type: 'text', value: c.consignee || '', hint: 'The receiver when left empty' }],
      airport: [
        { name: 'point', label: 'Collection point at the airport', type: 'select', required: true, options: points, value: a.point || 'resort_counters' },
        { name: 'counter', label: 'Resort counter or collection point', type: 'text', value: a.counter || '', validate: atCounter },
        { name: 'resort', label: 'Resort or destination', type: 'text', value: a.resort || '', validate: atCounter }],
    }[m];
    const v = await dialog({ title: name + ' · ' + o.code, okLabel: 'Change to ' + said(m),
      message: m === 'cargo' ? 'Handed in at the Maldivian Cargo counter, main bus terminal. The cargo fee is added.' : m === 'airport' ? 'Handed over at Velana International Airport. The airport fee is added.'
        : cur === 'cargo' || cur === 'airport' ? 'The ' + (cur === 'cargo' ? 'Maldivian Cargo' : 'airport') + ' fee comes off.' : null,
      fields: own.concat([
        { name: 'recipientName', label: 'Receiver', type: 'text', required: true, value: d.recipientName || '' },
        { name: 'recipientPhone', label: 'Receiver number', type: 'tel', intl: true, value: d.recipientPhone || '' },
        { name: 'remarks', label: 'Reason', type: 'text', placeholder: 'Customer asked for home delivery instead' }]) });
    if (!v) return;
    const ph = x => (x ? phone.normalize(x) || trim(x) : '');
    const delivery = { method: m, recipientName: v.recipientName, recipientPhone: ph(v.recipientPhone) };
    if (m === 'home') Object.assign(delivery, { address: v.address, zone: v.zone, landmark: v.landmark || '' });
    if (m === 'boat') delivery.boat = { vesselType: v.vesselType, name: v.name || '', departureDate: v.departureDate || '', departureTime: v.departureTime || '', jetty: v.jetty, island: v.island, address: v.boatAddress || '', contact: ph(v.contact) };
    if (m === 'cargo') delivery.cargo = { island: v.island, consignee: v.consignee || v.recipientName };
    if (m === 'airport') delivery.airport = Object.assign({}, a, { point: v.point, counter: v.counter || '', resort: v.resort || '' });
    const before = o.totals.total;
    const upd = await MDM.store.changeDeliveryMethod(o.id, delivery, { by: by(), remarks: v.remarks });
    toast('Delivery changed to ' + said(m) + (upd.totals.total !== before ? ', total now ' + money(upd.totals.total) : '') + (upd.driverId ? ', the driver is told' : ''), 'ok');
  }
  // §6: charges recorded by the office. Every charge is billed to the customer unless the box is cleared (client, 14/11/2026: "keep
  // all charges billing to customer as default and option to stop billing"). Money paid to a vehicle is the exception while the price
  // already has an extra vehicle charge, which is what the customer pays: the box follows the type until it is touched.
  async function addCharge(o) {
    const vehicleRow = sum(vehicleCharges(o).filter(a => !a.chargeId), a => a.amount);
    const billedFor = type => !(type === 'vehicle' && vehicleRow > 0);
    const p = dialog({ title: 'Add a charge · ' + o.code, okLabel: 'Add charge',
      message: 'Money paid out for this order. It is added to the customer\'s price unless you untick "Bill to the customer".' +
        (vehicleRow > 0 ? ' The price already has an extra vehicle charge of ' + money(vehicleRow) + ': what was paid for the vehicle is not billed again.' : ''),
      fields: [
        { name: 'type', label: 'Charge', type: 'segmented', required: true, options: MDM.CHARGE_TYPES, value: 'naalu' },
        { name: 'stage', label: 'When it was paid', type: 'segmented', required: true, options: STAGE_OPTIONS, value: 'delivery', hint: 'Cargo charges are paid on delivery',
          validate: (val, all) => all.type === 'naalu' && val === 'office' ? 'Naalu is paid at collection or at delivery' : null },
        { name: 'amount', label: 'Amount (MVR)', type: 'number', required: true, min: 1, step: 1 },
        { name: 'description', label: 'Description', type: 'text', placeholder: 'Porter at North Harbour', hint: 'Required for an other charge', validate: (val, all) => all.type === 'other' && !val ? 'Describe the charge' : null },
        { name: 'paidBy', label: 'Paid by', type: 'segmented', required: true, options: PAID_BY, value: 'driver' },
        { name: 'billable', label: 'Bill to the customer', type: 'checkbox', value: true, hint: 'Adds the amount to the order price' },
        { name: 'photo', label: 'Bill or receipt photo', type: 'file', accept: 'image/*' }] });
    const v = await withDialog(p, dlg => {
      const box = dlg.querySelector('[data-testid="dialog-billable"]');
      let touched = false;
      box.addEventListener('change', () => { touched = true; });
      const optional = dlg.querySelector('[data-field="description"] .optional');
      dlg.querySelector('[data-testid="dialog-type"]').addEventListener('change', e => {
        if (optional) optional.hidden = e.target.value === 'other';
        if (touched) return;
        box.checked = billedFor(e.target.value);
      });
    });
    if (!v) return;
    const photoId = await storePhoto(v.photo, o.id, v.type === 'cargo' ? 'cargo_bill' : 'receipt');
    const upd = await MDM.store.addCharge(o.id, { type: v.type, stage: v.stage, amount: v.amount, description: v.description, paidBy: v.paidBy, billable: !!v.billable, photoId, by: by() });
    toast(label(MDM.CHARGE_TYPES, v.type) + ' ' + money(v.amount) + ' recorded' + (v.billable ? ' · total ' + money(upd.totals.total) : ''), 'ok');
  }
  // Both re-read the charge first: a double click or a drawer that is behind another tab acts on what is stored now.
  async function currentCharge(o, c) {
    const cur = ((await fresh(o)).charges || []).find(x => x.id === c.id);
    if (!cur) { toast('This charge is no longer on the order', 'warn'); return null; }
    if (cur.void) { toast(chargeTitle(cur) + ' is already voided', 'warn'); return null; }
    return cur;
  }
  async function toggleChargeBilling(o, c) {
    c = await currentCharge(o, c); if (!c) return;
    const upd = await MDM.store.setChargeBillable(o.id, c.id, !c.billable, by());
    toast(chargeTitle(c) + (c.billable ? ' no longer billed' : ' billed to the customer') + ' · total ' + money(upd.totals.total), 'ok');
  }
  async function voidCharge(o, c) {
    c = await currentCharge(o, c); if (!c) return;
    const v = await dialog({ title: 'Void ' + chargeTitle(c).toLowerCase() + ' ' + money(c.amount), okLabel: 'Void charge', danger: true,
      message: (c.billable ? 'It is also removed from the customer\'s price.' : 'It stays in the list, marked as voided.') +
        (c.paidBy === 'driver' && c.reimbursedAt ? ' The driver was already paid back ' + money(c.amount) + (c.reimbursementRef ? ' (ref ' + c.reimbursementRef + ')' : '') + ': recover it from the driver.' : ''),
      fields: [{ name: 'reason', label: 'Reason', type: 'textarea', rows: 2, required: true, placeholder: 'Entered twice' }] });
    if (!v) return;
    const upd = await MDM.store.voidCharge(o.id, c.id, { reason: v.reason, by: by() });
    toast('Charge voided · total ' + money(upd.totals.total), 'warn');
  }
  // §5.5: the package of a cancelled business order is back with the business.
  async function markReturned(o) {
    o = await fresh(o);
    if (!F.returnPending(o)) { toast(o.code + ' is already marked returned', 'warn'); return; }
    const c = o.collection || {};
    const v = await dialog({ title: 'Mark ' + o.code + ' returned', okLabel: 'Mark returned',
      message: 'Confirm the package is back with ' + (c.contactName || 'the business') + (c.address ? ' at ' + c.address : '') + '. Operations and the driver are told.',
      fields: [{ name: 'note', label: 'Note', type: 'text', placeholder: 'Handed to Ahmed at the shop counter' }] });
    if (!v) return;
    await MDM.store.markReturned(o.id, { note: v.note, by: by() });
    toast('Return recorded', 'ok');
  }
  async function requestPayment(o) {
    const delivered = o.status === 'delivered';
    // After delivery this is the office's word that the charges are complete (client, 20/11/2026: a customer paid before the naalu
    // was entered): the amount and the way to pay show on the customer's link only once it is requested.
    const v = await dialog({ title: 'Request payment for ' + o.code, message: (delivered ? 'Check the charges first (naalu, a pickup fee, anything else): the customer sees the amount and can pay once you request it. ' : '') + 'Then send the customer the amount, ' + money(o.totals.total) + ', and the link to pay by ' + (F.NOTIFY[o.customer.notify] || 'SMS') + ': they pay without signing in.', okLabel: 'Request payment',
      fields: delivered ? [] : [{ name: 'upfront', label: 'This is an upfront payment, before delivery', type: 'checkbox', value: true }] });
    if (!v) return;
    const upd = await MDM.store.requestPayment(o.id, { by: by(), upfront: delivered ? false : !!v.upfront });
    toast('Payment requested', 'ok');
    await sendUpdate(upd || o, paymentMessage(upd || o), { title: 'Send the payment request', what: 'Payment request' });
  }
  // "Finalise charges" on a business delivery that is done (delivered, or returned to the sender, which is charged once): the office
  // has checked naalu and every other charge, and the amount is now the business's to pay, at once or by the next 14th or 28th.
  async function finaliseCharges(o) {
    const due = fmtDate(MDM.dueDate(new Date().toISOString()), { dateOnly: true });
    const ok = await MDM.ui.confirm({ title: 'Finalise the charges of ' + o.code, okLabel: 'Finalise charges',
      message: money(o.totals.total) + (o.status === 'delivered' ? '' : ' (returned to the sender, charged once)') + ' goes on the amount ' + ((o.customer || {}).name || 'the business') + ' has to pay: payable from now, due by ' + due + '. Check naalu and any other charge first.' });
    if (!ok) return;
    await MDM.store.requestPayment(o.id, { by: by() });
    toast('Charges finalised: ' + money(o.totals.total) + ' due by ' + due, 'ok');
  }
  async function verify(o) {
    const v = await dialog({ title: 'Verify payment for ' + o.code, message: 'Declared ' + money(o.payment.paidAmount != null ? o.payment.paidAmount : o.totals.total) + ', reference ' + (o.payment.reference || o.code) + '.', okLabel: 'Verify payment',
      fields: [{ name: 'received', label: 'The amount is in our account', type: 'checkbox', value: false, hint: 'Check the bank statement first', validate: val => val ? null : 'Tick this once you have checked the statement' }] });
    if (!v) return;
    await MDM.store.verifyPayment(o.id, { by: by() });
    toast('Payment verified', 'ok');
  }
  async function rejectPayment(o) {
    const v = await dialog({ title: 'Reject this slip', message: 'The customer is told the reason and can upload the slip again.', okLabel: 'Reject slip', danger: true,
      fields: [{ name: 'reason', label: 'Reason', type: 'textarea', required: true, placeholder: 'Amount on the slip does not match the order' }] });
    if (!v) return;
    await MDM.store.rejectPayment(o.id, { reason: v.reason, by: by() });
    toast('Slip rejected, payment requested again', 'warn');
  }
  // "Paid from" is chosen from the same banks a customer chooses with a slip on the payment page (Settings, Payments), or cash
  // (client, 30/11/2026: slips sent on Viber or WhatsApp recorded the same way as the ones sent from the payment page).
  async function markPaid(o) {
    const p = o.payment || {};
    const from = ((state.settings || {}).banks || []).map(b => ({ value: b.id, label: b.name })).concat([{ value: 'other', label: 'Other bank' }, { value: 'cash', label: 'Cash' }]);
    const v = await dialog({ title: 'Mark ' + o.code + ' as paid', message: 'For a slip sent on Viber or WhatsApp, a transfer that arrived without a slip, or cash at the office or on delivery.', okLabel: 'Mark as paid',
      fields: [{ name: 'paidFrom', label: 'Paid from', type: 'segmented', required: true, requiredMessage: 'Choose where it was paid from', options: from,
          value: p.bank && from.some(x => x.value === p.bank) ? p.bank : null },
        { name: 'note', label: 'Note', type: 'textarea', required: true, rows: 2, placeholder: 'Slip on WhatsApp, or cash collected by the driver, MVR 45' }] });
    if (!v) return;
    const cash = v.paidFrom === 'cash';
    await MDM.store.markPaid(o.id, { method: cash ? 'cash' : 'transfer', bank: cash ? '' : v.paidFrom, note: v.note, by: by() });
    toast('Marked as paid', 'ok');
  }
  function refundDialog(o) {
    const p = o.payment || {};
    const banks = ((state.settings || {}).banks || []).map(b => ({ value: b.id, label: b.name })).concat([{ value: 'other', label: 'Other bank' }]);
    return dialog({ title: 'Record refund for ' + o.code, message: 'The customer paid ' + money(p.paidAmount != null ? p.paidAmount : o.totals.total) + '. Record the transfer you sent back.', okLabel: 'Record refund',
      fields: [
        { name: 'amount', label: 'Amount refunded (MVR)', type: 'number', required: true, value: p.paidAmount != null ? p.paidAmount : o.totals.total, min: 1, step: 1 },
        { name: 'toBank', label: 'Sent to bank', type: 'select', options: banks, value: p.bank && banks.some(b => b.value === p.bank) ? p.bank : banks[0].value },
        { name: 'toAccount', label: 'Account number or name', type: 'text', required: true, value: p.payerName || '' },
        { name: 'reference', label: 'Transfer reference', type: 'text' }] });
  }
  async function recordRefund(o) {
    const v = await refundDialog(o);
    if (!v) return;
    await MDM.store.recordRefund(o.id, Object.assign({ by: by() }, v));
    toast('Refund recorded', 'ok');
  }
  async function markSettled(o) {
    const s = o.settlement || {};
    const v = await dialog({ title: 'Mark the shopping balance settled', message: (s.balance > 0 ? 'We refunded ' : 'The customer paid ') + money(Math.abs(s.balance)) + '.', okLabel: 'Mark settled',
      fields: [{ name: 'reference', label: 'Transfer reference', type: 'text' }] });
    if (!v) return;
    await MDM.store.markSettled(o.id, { reference: v.reference, by: by() });
    toast('Settled', 'ok');
  }
  async function cancelOrder(o) {
    o = await fresh(o);
    if ((MDM.ALLOWED[o.status] || []).indexOf('cancelled') < 0) { toast(o.code + ' is ' + MDM.STATUS[o.status].label.toLowerCase() + ': it can no longer be cancelled', 'warn'); return; }
    const driver = F.driverName(o.driverId, state.drivers);
    const held = ((o.route && o.route.stops) || []).some(x => x.type === 'pickup' && x.status === 'done');
    const v = await dialog({ title: 'Cancel ' + o.code, okLabel: 'Cancel order', cancelLabel: 'Keep order', danger: true,
      message: 'The customer sees the reason on the tracking page and gets a notification.' + (held ? ' The package is already collected: ' + (driver || 'the driver') + ' is told to bring it back to the sender.' : driver ? ' ' + driver + ' is told not to collect it.' : ' No driver is assigned yet.'),
      fields: [{ name: 'reason', label: 'Reason', type: 'textarea', required: true, placeholder: 'Customer asked to cancel by phone' }] });
    if (!v) return;
    let refund = null;
    if (isPaid(o) && !o.payment.refund) { refund = await refundDialog(o); if (!refund) return; }
    await MDM.store.cancel(o.id, { reason: v.reason, by: by() });
    if (refund) await MDM.store.recordRefund(o.id, Object.assign({ by: by() }, refund));
    toast('Order cancelled' + (refund ? ', refund recorded' : ''), 'warn');
  }
  // Delete order (client, 24/11/2026): for an order recorded by mistake, as a test or twice, while nothing has happened to it
  // (MDM.deleteRefusal). It leaves every list and is kept under the Deleted tab of the list, where anyone with Orders restores it.
  async function deleteOrder(o) {
    o = await fresh(o, true);
    const refusal = MDM.deleteRefusal(o);
    if (refusal) { toast(refusal, 'warn'); return; }
    const driver = F.driverName(o.driverId || (o.status === 'confirmed' && o.collectorId) || null, state.drivers);
    const v = await dialog({ title: 'Delete ' + o.code, okLabel: 'Delete order', cancelLabel: 'Keep order', danger: true,
      message: 'For an order recorded by mistake, as a test or twice. It leaves the board, the lists, the reports and its tracking link. The customer is not told.' + (driver ? ' ' + driver + ' is told not to collect it.' : '') + ' You can restore it from Orders, List, Deleted.',
      fields: [{ name: 'reason', label: 'Reason', type: 'textarea', required: true, placeholder: 'Recorded twice, same as MDM-1041' }] });
    if (!v) return;
    await MDM.store.deleteOrder(o.id, { reason: v.reason, by: by() });
    toast(o.code + ' deleted', 'warn');
  }
  async function restoreOrder(o) {
    await MDM.store.restoreOrder(o.id, { by: by() });
    toast(o.code + ' restored', 'ok');
  }
  async function decideCancel(o, approve) {
    const v = await dialog({ title: (approve ? 'Approve' : 'Decline') + ' the cancellation of ' + o.code, message: approve ? 'The order is cancelled and the customer is told.' : 'The order carries on. Tell the customer why.', okLabel: approve ? 'Approve cancellation' : 'Decline', danger: approve,
      fields: [{ name: 'remarks', label: approve ? 'Remarks' : 'Reason', type: 'textarea', rows: 2, required: !approve, placeholder: approve ? 'No charge' : 'The driver has already collected it' }] });
    if (!v) return;
    let refund = null;
    if (approve && isPaid(o) && !o.payment.refund) { refund = await refundDialog(o); if (!refund) return; }
    await MDM.store.decideCancel(o.id, { approve, remarks: v.remarks, by: by() });
    if (refund) await MDM.store.recordRefund(o.id, Object.assign({ by: by() }, refund));
    toast(approve ? 'Cancellation approved' : 'Cancellation declined', approve ? 'warn' : 'ok');
  }
  async function decidePriority(o, decision) {
    const fields = [];
    if (decision !== 'rejected') fields.push({ name: 'level', label: 'Mark as', type: 'segmented', options: MDM.PRIORITY_LEVELS, value: (o.priority && o.priority.level !== 'normal' && o.priority.level) || 'priority' });
    fields.push({ name: 'remarks', label: decision === 'rejected' ? 'Reason' : 'Remarks', type: 'textarea', rows: 2, required: decision === 'rejected', placeholder: decision === 'rejected' ? 'No driver free before the deadline' : 'Nazim takes it first' });
    const title = { approved: 'Approve the priority request', rejected: 'Decline the priority request', updated: 'Set the priority' }[decision];
    const v = await dialog({ title: title + ' · ' + o.code, message: 'Priority orders go to the top of the driver\'s list and show a flag to the whole team.', okLabel: decision === 'rejected' ? 'Decline' : 'Save priority', danger: decision === 'rejected', fields });
    if (!v) return;
    await MDM.store.decidePriority(o.id, { decision, level: v.level, remarks: v.remarks, by: by() });
    toast(decision === 'rejected' ? 'Priority declined' : 'Priority saved', 'ok');
  }
  async function assign(o, driverId) {
    if (!driverId) { toast('Choose a driver first', 'warn'); return; }
    const upd = await MDM.store.assignDriver(o.id, driverId, { by: by() });
    delete state.drawer.assignChoice[o.id];
    toast('Driver assigned: ' + F.driverName(driverId, state.drivers) + ' · ' + plural(upd.route.stops.length, 'stop'), 'ok');
  }
  async function reassign(o, ctx) {
    const options = driverChoices(o, ctx, o.driverId);
    const first = options.find(x => !x.disabled);
    const next = o.status === 'out_for_delivery' ? '; the new driver takes it out again.' : ['on_the_way', 'arrived'].indexOf(o.status) >= 0 ? '; the new driver goes to collect it.' : '.';
    const v = await dialog({ title: 'Reassign ' + o.code, message: 'Currently with ' + (F.driverName(o.driverId, ctx.drivers) || 'nobody') + '. The route stays the same' + next, okLabel: 'Reassign',
      fields: [{ name: 'driverId', label: 'New driver', type: 'select', options, value: first ? first.value : '' }, { name: 'remarks', label: 'Remarks', type: 'text' }] });
    if (!v || !v.driverId) return;
    await MDM.store.assignDriver(o.id, v.driverId, { by: by() });
    if (v.remarks) await MDM.store.addNote(o.id, { text: 'Reassigned: ' + v.remarks, by: by() });
    toast('Driver changed to ' + F.driverName(v.driverId, ctx.drivers), 'ok');
  }
  // Take back the last collection or delivery a driver marked done by mistake (store.undoStep): then reschedule or reassign it.
  // The photos of that step come off the order either way and the driver takes a new one. They stay under "Photos and documents"
  // unless the tick removes them with the step (client, 21/11/2026); the tick is there when the step has a photo of this order's own
  // (not the one photo of a whole bulk order).
  async function undoLast(o, what, ctx) {
    const delivered = what === 'Delivered';
    const photoIds = MDM.stepPhotoIds(o).filter(id => ctx.fileById[id]), n = photoIds.length;
    const told = o.driverId ? ' ' + (F.driverName(o.driverId, ctx.drivers) || 'The driver') + ' is told to do it again with a new photo.' : '';
    const v = await dialog({ title: 'Undo "' + what + '" on ' + o.code, okLabel: 'Undo ' + what.toLowerCase(), danger: true,
      message: (delivered ? 'The order is out for delivery again. Cash and charges recorded at the delivery are taken back, and an invoice it sent goes back to pending.'
        : 'The collection is to do again. Charges recorded at it are taken back.') + told,
      fields: [{ name: 'reason', label: 'Why', type: 'textarea', rows: 2, required: true, placeholder: delivered ? 'Customer asked to deliver after 19:30' : 'Collected from the wrong place', requiredMessage: 'Say why' }]
        .concat(n ? [{ name: 'removePhotos', label: n > 1 ? 'Also remove the ' + n + ' photos of this step' : 'Also remove the photo of this step', type: 'checkbox', value: false,
          hint: 'For a photo of the wrong package: it is deleted for good. Without the tick it stays under "Photos and documents", marked as from a step that was taken back.' }] : []) });
    if (!v) return;
    await MDM.store.undoStep(o.id, v.removePhotos ? { reason: v.reason, by: by(), removePhotos: true, photoIds } : { reason: v.reason, by: by() });
    toast(delivered ? o.code + ' is out for delivery again' : o.code + ': collection to do again', 'ok');
  }
  async function dispatchOrder(o) { await MDM.store.dispatch(o.id, { by: by() }); toast('Dispatched to ' + F.driverName(o.driverId, state.drivers), 'ok'); }
  async function startRoute(o) { await MDM.store.startRoute(o.id, { by: by() }); toast('Marked on the way', 'ok'); }
  async function outForDelivery(o) {
    if (o.batchId && o.status === 'collected') { await MDM.store.dispatch(o.id, { by: by() }); toast('Out for delivery', 'ok'); return; }
    await MDM.store.outForDelivery(o.id, { by: by() }); toast('Out for delivery', 'ok');
  }
  async function arrived(o) {
    const s = nextStop(o, ['pickup']);
    if (!s) { toast('No collection stop left', 'warn'); return; }
    await MDM.store.setStop(o.id, s.id, { status: 'arrived', by: by() });
    toast('Arrived for collection', 'ok');
  }
  // Naalu paid by the driver at a boat (§6.1), optional on both proofs; the store records it against the stage and bills it to the
  // customer like every charge (14/11/2026), until someone stops that under Charges.
  const naaluFields = (stage, o) => [
    { name: 'naalu', label: 'Naalu paid at ' + stage + ' (MVR)', type: 'number', min: 0, step: 1, hint: (methodOf(o) === 'boat' || stage === 'collection' ? 'Paid by the driver when ' + (stage === 'collection' ? 'collecting from' : 'handing it to') + ' a boat. ' : '') + 'Billed to the customer' },
    { name: 'naaluNote', label: 'Naalu note', type: 'text', placeholder: stage === 'collection' ? 'Porter at the cargo boat' : 'Porter at North Harbour' }];
  // Collected: proof of collection photo, the category of each package (no measurements, §2.2), naalu and remarks (§3 step 4, §13).
  async function collected(o) {
    o = await fresh(o);
    const s = nextStop(o, ['pickup']);
    if (!s) { toast('No collection stop left', 'warn'); return; }
    const pkgs = (o.packages || []).filter(p => (s.packageIds || [s.packageId]).indexOf(p.id) >= 0);
    const fields = [];
    if (s.shop) fields.push({ name: 'receiptTotal', label: 'Receipt total (MVR)', type: 'number', required: true, min: 0, step: 1 }, { name: 'receipt', label: 'Receipt photo', type: 'file', accept: 'image/*' });
    fields.push({ name: 'photo', label: 'Proof of collection photo', type: 'file', accept: 'image/*', hint: MDM.priceAfterCollection(o) ? 'No package photo from the customer: the price is set from this photo' : o.pricing && o.pricing.status !== 'confirmed' ? 'No customer photo yet: this is what the price is confirmed from' : null });
    pkgs.forEach((p, i) => fields.push(
      { name: 'size_' + i, label: 'Package ' + (i + 1) + (p.description ? ', ' + p.description : '') + ': category', type: 'segmented', options: SIZE_OPTIONS, value: p.size }));
    fields.push(...naaluFields('collection', o), { name: 'remarks', label: 'Remarks', type: 'textarea', rows: 2 });
    const v = await dialog({ title: (s.shop ? 'Shopping done at ' : 'Collected from ') + s.address, message: 'Recorded on behalf of ' + (F.driverName(o.driverId, state.drivers) || 'the driver') + '.', okLabel: 'Mark collected', fields });
    if (!v) return;
    const photoId = await storePhoto(v.photo, o.id, 'proof_collection');
    const receiptPhotoId = s.shop ? await storePhoto(v.receipt, o.id, 'receipt') : null;
    const sizes = {};
    pkgs.forEach((p, i) => { if (v['size_' + i] && v['size_' + i] !== p.size) sizes[p.id] = { size: v['size_' + i] }; });
    await MDM.store.setStop(o.id, s.id, { status: 'done', photoId, sizes: Object.keys(sizes).length ? sizes : null, remarks: v.remarks, receiptTotal: v.receiptTotal, receiptPhotoId,
      naalu: v.naalu || null, naaluNote: v.naaluNote, by: by() });
    toast('Collected' + (v.naalu ? ', naalu ' + money(v.naalu) + ' recorded' : ''), 'ok');
  }
  // Delivered: proof of delivery plus the cash collected for cash-on-delivery orders (§5.6), naalu and a packing charge (§6).
  async function delivered(o) {
    o = await fresh(o);
    const s = nextStop(o, ['dropoff', 'return']);
    if (!s) { toast('No delivery stop left', 'warn'); return; }
    const isReturn = s.type === 'return';
    const cod = !isReturn && o.cod && Number(o.cod.amount) > 0 && o.cod.status === 'pending' ? o.cod : null;
    // As on the driver's phone (client, 02/11/2026): who received it and the photo, no "handed to" list or "confirmed" tick. The
    // photo stays optional here: the office may record it before the driver's photo comes in ("Add photo" adds it later).
    const fields = [
      { name: 'recipientName', label: 'Received by', type: 'text', value: s.contact && s.contact.name || '' },
      { name: 'photo', label: 'Proof of delivery photo', type: 'file', accept: 'image/*' }];
    if (cod) fields.push({ name: 'cashCollected', label: 'Cash collected (MVR)', type: 'number', required: true, min: 0, step: 1, requiredMessage: 'Enter the cash the driver collected, 0 if none',
      hint: 'The business asked for ' + money(cod.amount) + '. Enter what the driver actually collected.' });
    fields.push(...naaluFields('delivery', o));
    if (!isReturn) fields.push({ name: 'packing', label: 'Packing charge (MVR)', type: 'number', min: 0, step: 1, hint: 'Billed to the customer' }, { name: 'packingNote', label: 'Packing note', type: 'text', placeholder: 'Boxed the loose items' });
    // Maldivian Cargo deliveries (17/10/2026): the counter's own bill, paid by the driver, goes on the customer's delivery charges.
    const cargo = !isReturn && s.type === 'dropoff' && methodOf(o) === 'cargo';
    if (cargo) fields.push({ name: 'cargoCharge', label: 'Maldivian Cargo charges (MVR)', type: 'number', min: 0, step: 1, hint: 'From the Maldivian Cargo bill. Added to the customer\'s delivery charges.' },
      { name: 'cargoBill', label: 'Maldivian Cargo bill', type: 'file', accept: 'image/*' },
      { name: 'cargoNote', label: 'Bill note', type: 'text', placeholder: 'Bill MC-204517' });
    fields.push({ name: 'remarks', label: 'Remarks', type: 'textarea', rows: 2 });
    const p = dialog({ title: (isReturn ? 'Returned to ' : 'Delivered at ') + s.address, message: s.label + (s.contact && s.contact.name ? ' · ' + s.contact.name : '') + '. Recorded on behalf of ' + (F.driverName(o.driverId, state.drivers) || 'the driver') + '.', okLabel: isReturn ? 'Mark returned' : 'Mark delivered', fields });
    const v = await p;
    if (!v) return;
    const photoId = await storePhoto(v.photo, o.id, 'proof');
    const cargoCharge = cargo && Number(v.cargoCharge) > 0 ? Math.round(v.cargoCharge) : null;
    const cargoBillPhotoId = cargoCharge ? await storePhoto(v.cargoBill, o.id, 'cargo_bill') : null;
    const upd = await MDM.store.setStop(o.id, s.id, { status: 'done', recipientName: trim(v.recipientName), photoId, remarks: v.remarks,
      cashCollected: cod ? v.cashCollected : undefined, naalu: v.naalu || null, naaluNote: v.naaluNote, packing: isReturn ? null : (v.packing || null), packingNote: v.packingNote,
      cargoCharge, cargoNote: cargoCharge ? trim(v.cargoNote) : '', cargoBillPhotoId, by: by() });
    const diff = cod && upd.cod && typeof upd.cod.variance === 'number' && upd.cod.variance !== 0;
    toast((isReturn ? 'Returned to sender' : 'Delivered') + (cod ? ', cash ' + money(v.cashCollected) + (diff ? ' (expected ' + money(cod.amount) + ')' : '') + ' with the driver' : '') + (cargoCharge ? ', Maldivian Cargo charges ' + money(cargoCharge) + ' added' : ''), diff ? 'warn' : 'ok');
  }
  async function reportFailed(o) {
    const stops = openStops(o);
    if (!stops.length) { toast('No open stop on this order', 'warn'); return; }
    const fields = [];
    if (stops.length > 1) fields.push({ name: 'stopId', label: 'Which stop', type: 'select', options: stops.map(s => ({ value: s.id, label: s.label + ' · ' + s.address })), value: stops[0].id });
    fields.push({ name: 'failReason', label: 'Reason', type: 'select', options: MDM.FAIL_REASONS, value: 'customer_unavailable' },
      { name: 'remarks', label: 'Remarks', type: 'textarea', rows: 2, required: true, placeholder: 'Called twice, no answer' },
      { name: 'photo', label: 'Photo', type: 'file', accept: 'image/*' });
    const v = await dialog({ title: 'Report a failed stop · ' + o.code, message: 'The order goes to Failed and waits for a decision.', okLabel: 'Report failed', danger: true, fields });
    if (!v) return;
    const photoId = await storePhoto(v.photo, o.id, 'failed');
    await MDM.store.setStop(o.id, v.stopId || stops[0].id, { status: 'failed', failReason: v.failReason, remarks: v.remarks, photoId, by: by() });
    toast('Marked as failed', 'warn');
  }
  async function resolveFailure(o, ctx) {
    o = await fresh(o);
    const drivers = driverChoices(o, ctx, null);
    const v = await dialog({ title: 'What happens next with ' + o.code + '?', message: 'Your decision and remarks are recorded and the customer is updated.', okLabel: 'Save decision',
      fields: [
        { name: 'action', label: 'Decision', type: 'segmented', options: MDM.FAIL_ACTIONS, value: 'reschedule' },
        { name: 'when', label: 'New date and time (for reschedule)', type: 'datetime-local', validate: (val, all) => all.action === 'reschedule' && !val ? 'Choose when to try again' : null },
        { name: 'driverId', label: 'Driver (for reassign)', type: 'select', options: drivers, value: (drivers.find(x => x.value !== o.driverId) || drivers[0] || {}).value },
        { name: 'remarks', label: 'Remarks', type: 'textarea', rows: 2, required: true, placeholder: 'Customer asked for tomorrow after 4 pm' }] });
    if (!v) return;
    await MDM.store.resolveFailure(o.id, { action: v.action, when: v.when ? v.when.replace('T', ' ') : '', driverId: v.driverId, remarks: v.remarks, by: by() });
    toast({ reschedule: 'Rescheduled', reassign: 'Reassigned', return: 'Return to sender added', contact: 'Logged: contacting the customer', cancel: 'Order cancelled' }[v.action] || 'Saved', 'ok');
  }
  // Modify order (requirements §9): addresses, contacts, instructions, service level and schedule, with a field-by-field history.
  // Boat, cargo and airport orders keep their hand-over point (store.modifyOrder keeps the drop-off on the jetty, counter or airport
  // point); their method details change through "Update boat details" or a new order. Airport hand-overs are a delivery method now, so
  // a home delivery cannot be moved to the airport zone here (older orders already there keep it).
  async function modifyOrder(o) {
    o = await fresh(o);
    const c = o.collection || {}, d = o.delivery || {}, s = o.schedule || {};
    const home = methodOf(o) === 'home';
    const zones = MDM.geo.zoneOptions();
    const v = await dialog({ title: 'Modify ' + o.code, message: 'Changes are recorded with your name.' + (home ? '' : ' The hand-over point comes from the delivery method.'), okLabel: 'Save changes',
      fields: [
        { name: 'cAddress', label: 'Collection address', type: 'text', required: true, value: c.address },
        { name: 'cZone', label: 'Collection zone', type: 'select', required: true, options: zones, value: c.zone },
        { name: 'cLandmark', label: 'Collection landmark', type: 'text', value: c.landmark },
        { name: 'cName', label: 'Collection contact', type: 'text', value: c.contactName },
        { name: 'cPhone', label: 'Collection contact number', type: 'tel', value: c.contactPhone, intl: true },
        { name: 'cNote', label: 'Collection instructions', type: 'textarea', rows: 2, value: c.instructions },
        home ? { name: 'dAddress', label: 'Delivery address', type: 'text', required: true, value: d.address } : null,
        home ? { name: 'dZone', label: 'Delivery zone', type: 'select', required: true, options: zones.filter(z => z.value !== 'airport' || d.zone === 'airport'), value: d.zone } : null,
        home ? { name: 'dLandmark', label: 'Delivery landmark', type: 'text', value: d.landmark } : null,
        { name: 'dName', label: home ? 'Recipient' : 'Receiver', type: 'text', value: d.recipientName },
        { name: 'dPhone', label: home ? 'Recipient number' : 'Receiver number', type: 'tel', value: d.recipientPhone, intl: true },
        { name: 'dNote', label: 'Delivery instructions', type: 'textarea', rows: 2, value: d.instructions },
        { name: 'level', label: 'Service level', type: 'segmented', required: true, options: MDM.SERVICE_LEVELS, value: o.serviceLevel || 'normal' },
        { name: 'collectAt', label: 'Collect at (advance orders)', type: 'datetime-local', value: s.collectDate ? s.collectDate + 'T' + (s.collectTime || '09:00') : '' },
        { name: 'deliverAt', label: 'Deliver by (advance orders)', type: 'datetime-local', value: s.deliverDate ? s.deliverDate + 'T' + (s.deliverTime || '12:00') : '' }].filter(Boolean) });
    if (!v) return;
    const ph = x => phone.normalize(x) || trim(x);
    const delivery = { recipientName: v.dName, recipientPhone: ph(v.dPhone), instructions: v.dNote };
    if (home) Object.assign(delivery, { address: v.dAddress, zone: v.dZone, landmark: v.dLandmark });
    const patch = {
      collection: { address: v.cAddress, zone: v.cZone, landmark: v.cLandmark, contactName: v.cName, contactPhone: ph(v.cPhone), instructions: v.cNote },
      delivery,
      serviceLevel: v.level,
    };
    if (v.level === 'advance' && v.collectAt) {
      const [cd, ct] = v.collectAt.split('T'), [dd, dt] = (v.deliverAt || v.collectAt).split('T');
      patch.schedule = { type: 'advance', collectDate: cd, collectTime: ct, deliverDate: dd, deliverTime: dt };
    } else if (v.level !== 'advance' && s.type === 'advance') patch.schedule = { type: 'asap' };
    const upd = await MDM.store.modifyOrder(o.id, patch, by());
    toast((upd.changes || []).length > (o.changes || []).length ? 'Changes saved' : 'Nothing changed', 'ok');
  }

  // ---- Order drawer ---------------------------------------------------------------------------------------------------------
  async function openOrderDrawer(id) {
    if (state.drawer.kind && state.drawer.kind !== 'order') { state.drawer.silent = true; drawer.close(); state.drawer.silent = false; }
    state.drawer.kind = 'order'; state.drawer.id = id;
    await renderOrderDrawer();
  }
  async function renderOrderDrawer() {
    const id = state.drawer.id;
    const o = await MDM.store.get('orders', id, { deleted: true });
    if (!state.alive || state.drawer.kind !== 'order' || state.drawer.id !== id) return;
    if (!o) { toast('No order with this id', 'warn'); closeOrderDrawer(); return; }
    const [drivers, files, account, batch, notifications, zones, attendance, settings] = await Promise.all([MDM.store.list('drivers'), MDM.store.list('files', { where: { orderId: id }, order: 'createdAt' }),
      o.accountId ? MDM.store.get('business_accounts', o.accountId) : null, o.batchId ? MDM.store.get('batches', o.batchId) : null,
      MDM.store.list('notifications', { where: { orderId: id }, order: 'at' }), MDM.store.list('zones'), MDM.store.list('attendance'), MDM.store.settings()]);
    if (!state.alive || state.drawer.id !== id) return;
    state.settings = settings; state.drivers = drivers;
    const onDuty = {}; attendance.filter(a => !a.outAt).forEach(a => { onDuty[a.staffId] = true; });
    const ctx = { drivers, account, batch, notifications, zones, onDuty, files, fileById: {} };
    files.forEach(f => { ctx.fileById[f.id] = f; });
    const footer = footerFor(o, ctx);
    const body = [alertsSection(o, ctx), summarySection(o, ctx), detailsSection(o, ctx), addressesSection(o), methodSection(o), packagesSection(o, ctx), filesSection(o, ctx), routeSection(o, ctx),
      pricingSection(o), chargesSection(o, ctx), codSection(o, ctx), paymentSection(o, ctx), prioritySection(o), cancellationSection(o, ctx), historySection(o), changesSection(o), notificationsSection(ctx), notesSection(o), activitySection(o)].filter(Boolean);
    const panel = drawer.el(), bodyEl = drawer.bodyEl();
    const active = document.activeElement;
    const keepId = active && panel.contains(active) ? active.getAttribute('data-testid') : null;
    const keepSel = keepId && active.tagName === 'TEXTAREA' ? [active.selectionStart, active.selectionEnd] : null;
    const top = drawer.isOpen() ? bodyEl.scrollTop : 0;
    drawer.open({ title: o.code, badge: o.deleted ? MDM.ui.badge('danger', 'Deleted', { 'data-testid': 'drawer-deleted-badge' }) : MDM.badgeFor(o.status), body, footer, size: 'lg', onClose: () => onDrawerClosed('order') });
    // A deleted order is there to read: every action in its sections is off (the store refuses them too), photos still open.
    if (o.deleted) bodyEl.querySelectorAll('button:not([data-testid="alert-restore"]):not([data-testid="drawer-photo"]), textarea, select').forEach(n => { n.disabled = true; });
    bodyEl.scrollTop = top;
    if (keepId) { const n = panel.querySelector('[data-testid="' + keepId + '"]'); if (n && !n.disabled) { try { n.focus({ preventScroll: true }); } catch (e) { /* not focusable any more */ } if (keepSel && n.setSelectionRange) n.setSelectionRange(keepSel[0], keepSel[1]); } }
    state.drawer.order = o;
  }
  function onDrawerClosed(kind) {
    if (state.drawer.kind !== kind) return;
    const closedId = state.drawer.id;
    state.drawer.kind = null; state.drawer.id = null; state.drawer.order = null;
    state.drawer.assignChoice = {};
    if (kind === 'new') { destroyNewOrder(); return; }
    if (!state.alive || state.drawer.silent) return;
    const p = MDM.admin.params();
    if (p.view === 'orders' && p.id) history.replaceState(null, '', '#/orders' + (p.query.toString() ? '?' + p.query.toString() : ''));
    const a = document.activeElement;
    if (state.host && !document.querySelector('dialog[open]') && (!a || a === document.body || !state.host.contains(a))) {
      const link = (closedId && state.host.querySelector('a[href="#/orders/' + encodeURIComponent(closedId) + '"]')) || state.host.querySelector('h1[tabindex="-1"]');
      if (link) { try { link.focus({ preventScroll: true }); } catch (e) { /* not focusable */ } }
    }
  }
  function closeOrderDrawer() { if (state.drawer.kind === 'order') drawer.close(); }

  // ---- New order (phone, WhatsApp, Viber and walk-in orders) ------------------------------------------------------------------
  // "New order" first asks who the order is for (updates 20/10/2026). A customer's order is entered on the customer request form in
  // office mode (request/?office=1): the same six steps, fields and rules as a customer order, so the office records exactly what a
  // customer records. A business account's order is booked in the drawer below, which records what the business portal's own
  // booking records: the collection (a saved collection point or a one-off address, contact, preferred time, instructions), the
  // delivery method with its handover details, the packages at the account's size categories, and cash on delivery.
  function chooseNewOrder() {
    if (document.querySelector('dialog[data-testid="neworder-choose"]')) return;
    const choice = (tag, attrs, icon, title, sub) => el(tag, Object.assign({ class: 'list__item list__item--link' }, attrs),
      html(MDM.icon(icon, 20, 'icon--muted')),
      el('span', { class: 'list__main', style: { display: 'grid' } }, el('span', { class: 'list__title' }, title), el('span', { class: 'list__meta' }, sub)),
      html(MDM.icon('chevron-right', 16, 'icon--muted')));
    const forCustomer = choice('a', { href: MDM.href('request/?office=1&new=1'), 'data-testid': 'neworder-for-customer' }, 'user', 'For a customer', 'The same form customers use');
    const forBusiness = choice('button', { type: 'button', 'data-testid': 'neworder-for-business', on: { click: () => { dlg.close(); act(openNewOrder); } } }, 'building', 'For a business account', 'Agreed rates, from a collection point');
    const dlg = el('dialog', { class: 'dialog', 'aria-labelledby': 'neworder-choose-title', 'data-testid': 'neworder-choose' },
      el('div', { class: 'dialog__body' },
        el('h2', { class: 'dialog__title', id: 'neworder-choose-title' }, 'New order'),
        el('div', { class: 'card', style: { overflow: 'hidden', marginTop: '16px' } }, el('div', { class: 'list' }, forCustomer, forBusiness)),
        el('div', { class: 'dialog__actions' }, el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'neworder-choose-cancel', on: { click: () => dlg.close() } }, 'Cancel'))));
    // A click on the backdrop (outside the box) cancels, as in every other dialog.
    dlg.addEventListener('click', e => {
      if (e.target !== dlg) return;
      const r = dlg.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dlg.close();
    });
    dlg.addEventListener('close', () => dlg.remove());
    document.body.appendChild(dlg);
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
    forCustomer.focus();
  }

  function segmented(name, options, current, testid, onChange) {
    const fs = el('fieldset', { class: 'segmented', 'data-testid': testid },
      options.map(o => el('label', { class: 'segmented__option', 'data-testid': testid + '-' + o.value, 'data-value': o.value }, el('input', { class: 'sr-only', type: 'radio', name, value: o.value, checked: o.value === current }), el('span', null, o.label))));
    fs.addEventListener('change', () => { const c = fs.querySelector('input:checked'); if (c) onChange(c.value); });
    return fs;
  }
  function field(id, text, control, opts) {
    opts = opts || {};
    return el('div', { class: 'field' }, el('label', { for: id }, text, opts.optional ? el('span', { class: 'optional' }, ' (optional)') : null), control, opts.hint ? el('div', { class: 'field__hint' }, opts.hint) : null);
  }
  // A labelled group (segmented choices): the label names the fieldset for screen readers.
  let groupSeq = 0;
  function groupField(text, control) {
    const id = 'no-group-' + (++groupSeq);
    const fs = control.tagName === 'FIELDSET' ? control : control.querySelector('fieldset');
    if (fs) fs.setAttribute('aria-labelledby', id);
    return el('div', { class: 'field' }, el('span', { class: 'field__label', id }, text), control);
  }
  function endpointCoords(end, keyText) {
    if (!end) return end;
    if (end.cargo && end.cargo.terminal && MDM.geo.terminalPoint(end.cargo.terminal)) { const p = MDM.geo.terminalPoint(end.cargo.terminal); return Object.assign({}, end, { lat: p[0], lng: p[1] }); }
    if (end.zone === 'airport' && end.meetAt && MDM.geo.airportPoint(end.meetAt)) { const p = MDM.geo.airportPoint(end.meetAt); return Object.assign({}, end, { lat: p[0], lng: p[1] }); }
    const p = MDM.geo.geocodeZone(end.zone === 'other' ? 'male' : end.zone || 'male', keyText || end.address || '');
    return Object.assign({}, end, { lat: p.lat, lng: p.lng });
  }
  function destroyNewOrder() {
    const n = state.neworder;
    if (n && n.editor) { try { n.editor.destroy(); } catch (e) { /* already gone */ } }
    state.neworder = null;
  }
  // The business order drawer.
  async function openNewOrder() {
    if (!MDM.bizKit) { toast('The package form is not loaded on this page', 'danger'); return; }
    if (state.drawer.kind) { state.drawer.silent = true; drawer.close(); state.drawer.silent = false; }
    const [accounts, settings] = await Promise.all([MDM.store.list('business_accounts', { where: { status: 'approved' } }), MDM.store.settings()]);
    state.settings = settings;
    const n = state.neworder = { source: 'phone', level: 'normal', service: 'business', accountId: accounts.length ? accounts[0].id : '', packages: [], editor: null, editing: null,
      schedule: { date: dayKey(new Date(Date.now() + 86400000)), time: '10:00' }, method: 'home', extraVehicle: false, tiers: {} };
    state.drawer.kind = 'new'; state.drawer.id = null;
    const uid = 'no';
    const account = () => accounts.find(x => x.id === n.accountId) || null;
    const input = (key, attrs) => el('input', Object.assign({ class: 'input', id: uid + '-' + key, type: 'text', autocomplete: 'off', 'data-testid': 'neworder-' + key }, attrs || {}));
    const clearOnInput = (ctrl, wrap) => { ctrl.addEventListener('input', () => setError(wrap, null)); ctrl.addEventListener('change', () => setError(wrap, null)); return wrap; };
    const zoneOptions = () => MDM.geo.zoneOptions().filter(z => z.value !== 'airport');

    // Account: the agreed size categories (§1.3, §5.2) and how the order came in.
    const accountSel = el('select', { class: 'select', id: uid + '-account', 'data-testid': 'neworder-account' }, accounts.map(a => el('option', { value: a.id }, a.name)));
    const tiersHint = el('div', { class: 'field__hint', 'data-testid': 'neworder-account-tiers' });
    const accountTiers = () => MDM.pricing.accountTiers(account(), settings);
    function syncTiers() {
      const t = accountTiers();
      tiersHint.textContent = t.length ? t.map(x => x.label + ' ' + money(x.rate)).join(' · ') : 'No agreed rates yet';
    }
    const accountField = field(accountSel.id, 'Business account', accountSel);
    accountField.appendChild(tiersHint);
    const sourceSeg = segmented(uid + '-source', SOURCES, n.source, 'neworder-source', v => { n.source = v; });
    sourceSeg.classList.add('segmented--source');
    const accountBlock = el('div', { class: 'stack-4', 'data-testid': 'neworder-business' },
      accounts.length ? accountField : el('div', { class: 'alert alert--info' }, html(MDM.icon('info', 16)), el('div', { class: 'alert__body' }, 'No approved business accounts yet.')),
      groupField('Order received by', sourceSeg));

    // Collection (as the business portal books it): a saved collection point, preselected when it is the default, or a one-off
    // address with its contact; the preferred time and instructions for the driver.
    const pointSel = el('select', { class: 'select', id: uid + '-collection-point', 'data-testid': 'neworder-collection-point' });
    const pointSummary = el('div', { class: 'field__hint', 'data-testid': 'neworder-collection-summary' });
    const cAddress = input('collection-address', { placeholder: 'House or building, floor, road', autocomplete: 'off' });
    const cZone = el('select', { class: 'select', id: uid + '-collection-zone', 'data-testid': 'neworder-collection-zone' }, zoneOptions().map(z => el('option', { value: z.value }, z.label)));
    const cLandmark = input('collection-landmark', { placeholder: 'Near the stadium' });
    const cName = input('collection-contact-name');
    const cPhone = input('collection-contact-phone', { type: 'tel', inputmode: 'numeric', placeholder: '3XX XXXX or 7XX XXXX' });
    const cTime = input('collection-time', { type: 'time' });
    const kept = { collect: '', deliver: '' };   // the day each typed time was typed for ('' for the collection point's usual time)
    const cNote = input('collection-instructions', { placeholder: 'Ask for the dispatch shelf' });
    const cFields = {
      address: clearOnInput(cAddress, field(cAddress.id, 'Collection address', cAddress)),
      phone: clearOnInput(cPhone, field(cPhone.id, 'Contact number', cPhone)),
    };
    const onceBlock = el('div', { class: 'stack-4', 'data-testid': 'neworder-collection-once' },
      el('div', { class: 'grid-2' }, cFields.address, field(cZone.id, 'Area', cZone)),
      field(cLandmark.id, 'Landmark', cLandmark, { optional: true }),
      el('div', { class: 'grid-2' }, field(cName.id, 'Contact person', cName), cFields.phone));
    const pointField = field(pointSel.id, 'Collect from', pointSel);
    pointField.appendChild(pointSummary);
    const point = () => ((account() || {}).collectionPoints || []).find(p => p.id === pointSel.value) || null;
    // Fill the one-off fields and the point list from the chosen account (a business without points types the address).
    function syncPoints() {
      const a = account(), pts = (a && a.collectionPoints) || [];
      const def = pts.find(p => p.isDefault) || pts[0] || null;
      pointSel.replaceChildren(...pts.map(p => el('option', { value: p.id }, p.label + ' · ' + p.address)), el('option', { value: 'once' }, 'Another address (this order only)'));
      pointSel.value = def ? def.id : 'once';
      cAddress.value = !pts.length && a && a.pickupAddress ? a.pickupAddress : '';
      cZone.value = a && a.zone && zoneOptions().some(z => z.value === a.zone) ? a.zone : 'male';
      cLandmark.value = '';
      cName.value = (a && a.contactName) || ''; cPhone.value = (a && a.phone) || '';
      syncPoint(true);
    }
    function syncPoint(setTime) {
      const p = point(), a = account() || {};
      onceBlock.hidden = !!p; pointSummary.hidden = !p;
      if (p) pointSummary.textContent = [p.address, MDM.geo.zoneLabel(p.zone), p.landmark, [p.contactName || a.contactName, phone.format(p.contactPhone || a.phone)].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
      if (setTime) { cTime.value = p ? (p.preferredTime || '') : ''; kept.collect = ''; showDays(); }
      setError(cFields.address, null); setError(cFields.phone, null);
    }
    pointSel.addEventListener('change', () => syncPoint(true));
    // collectionFor() → order.collection, recorded as the business portal records it.
    function collectionFor() {
      const p = point(), a = account() || {}, extra = { instructions: trim(cNote.value), preferredTime: cTime.value || '' };
      if (p) return Object.assign({ pointId: p.id, label: p.label, address: p.address, zone: p.zone || 'male', landmark: p.landmark || '', contactName: p.contactName || a.contactName || '', contactPhone: p.contactPhone || a.phone || '' }, extra);
      return Object.assign({ pointId: null, label: '', address: trim(cAddress.value), zone: cZone.value || 'male', landmark: trim(cLandmark.value), contactName: trim(cName.value), contactPhone: phone.normalize(cPhone.value) || trim(cPhone.value) }, extra);
    }
    // The pickup end every package carries: the collection above.
    function pickupEnd() {
      const c = collectionFor();
      return { address: c.address, zone: c.zone, landmark: c.landmark, contact: { name: c.contactName, phone: c.contactPhone }, instructions: c.instructions };
    }
    function checkCollection() {
      if (point()) return true;
      let ok = true;
      if (!trim(cAddress.value)) { setError(cFields.address, 'Enter the collection address'); ok = false; }
      if (!phone.valid(cPhone.value, { landline: true, intl: true })) { setError(cFields.phone, 'Enter a valid contact number'); ok = false; }
      return ok;
    }
    // Timing: normal, express or an advance order: a collection date and time and, since 21/11/2026, a delivery date and time too
    // ("collect tonight, deliver tomorrow at 10:00"). Left empty, the delivery is on the collection day at no set time, as before.
    const dateIn = el('input', { class: 'input', id: uid + '-date', type: 'date', value: n.schedule.date, min: dayKey(new Date()), 'data-testid': 'neworder-date' });
    const timeIn = el('input', { class: 'input', id: uid + '-time', type: 'time', value: n.schedule.time, 'data-testid': 'neworder-time' });
    const dateField = clearOnInput(dateIn, field(dateIn.id, 'Collection date', dateIn));
    const byDateIn = el('input', { class: 'input', id: uid + '-deliver-date', type: 'date', min: dayKey(new Date()), 'data-testid': 'neworder-deliver-date' });
    const byTimeIn = el('input', { class: 'input', id: uid + '-deliver-by', type: 'time', 'data-testid': 'neworder-deliver-by' });
    const byDateField = clearOnInput(byDateIn, field(byDateIn.id, 'Delivery date', byDateIn, { optional: true, hint: 'Empty: the collection day' }));
    const byTimeField = clearOnInput(byTimeIn, field(byTimeIn.id, 'Deliver by', byTimeIn, { optional: true }));
    [dateIn, timeIn, byDateIn, byTimeIn].forEach(x => x.addEventListener('input', () => { setError(byDateField, null); setError(byTimeField, null); }));
    const advBlock = el('div', { class: 'stack-4', hidden: true }, el('div', { class: 'grid-2' }, dateField, field(timeIn.id, 'Collection time', timeIn)), el('div', { class: 'grid-2' }, byDateField, byTimeField));
    // An advance delivery before its collection is a mistake: the message names both, on the field to change.
    function checkAdvance() {
      const day = byDateIn.value || dateIn.value, said = (d, t) => [d.split('-').reverse().join('/'), t].filter(Boolean).join(' ');
      if (!day || !dateIn.value || !(byDateIn.value || byTimeIn.value)) return true;
      if ((day + 'T' + (byTimeIn.value || '23:59')) >= (dateIn.value + 'T' + (timeIn.value || '00:00'))) return true;
      setError(day < dateIn.value ? byDateField : byTimeField, 'Delivery must be after collection: collection is ' + said(dateIn.value, timeIn.value) + ', delivery ' + said(day, byTimeIn.value));
      return false;
    }
    // Normal or express (client, 12/11/2026): the preferred collection time above and an optional delivery time; an express order needs
    // one of the two, so it can be worked in time order. Each time is read against the clock (MDM.todayTimes, our team may record
    // a time that has passed): a delivery after midnight is tomorrow's, and the line under each field says which day it is read as.
    // A typed time keeps the day it was typed for; the collection point's usual time has none of its own.
    const deliverIn = input('deliver-time', { type: 'time' });
    const dayNote = (ctrl, key) => { const h = el('div', { class: 'field__hint', id: ctrl.id + '-note', 'data-testid': 'neworder-' + key + '-note' }); ctrl.setAttribute('aria-describedby', h.id); return h; };
    const cTimeNote = dayNote(cTime, 'collection-time'), deliverNote = dayNote(deliverIn, 'deliver-time');
    const cTimeField = field(cTime.id, 'Preferred collection time', cTime, { optional: true });
    cTimeField.appendChild(cTimeNote);
    const deliverField = clearOnInput(deliverIn, field(deliverIn.id, 'Delivery time', deliverIn, { optional: true }));
    deliverField.appendChild(deliverNote);
    function timesNow() { return MDM.todayTimes({ collectTime: cTime.value, deliverTime: deliverIn.value, collectDay: kept.collect, deliverDay: kept.deliver }, { lenient: true }); }
    function showDays() {
      const t = timesNow();
      cTimeNote.textContent = cTime.value ? t.notes.collectTime || 'Today' : ''; cTimeNote.hidden = n.level === 'advance' || !cTimeNote.textContent;
      deliverNote.textContent = deliverIn.value ? t.notes.deliverTime || 'Today' : 'Express: this or the collection time';
    }
    const dayTyped = (ctrl, which, one) => ctrl.addEventListener('input', () => { const t = MDM.todayTimes(one(ctrl.value), { lenient: true })[which]; kept[which] = t ? t.day : ''; setError(deliverField, null); showDays(); });
    dayTyped(cTime, 'collect', v => ({ collectTime: v })); dayTyped(deliverIn, 'deliver', v => ({ deliverTime: v }));
    const todayBlock = el('div', { class: 'grid-2' }, deliverField);
    const levelSeg = segmented(uid + '-level', MDM.SERVICE_LEVELS, 'normal', 'neworder-level', v => { n.level = v; advBlock.hidden = v !== 'advance'; todayBlock.hidden = v === 'advance'; setError(deliverField, null); showDays(); });
    const collectionBlock = el('div', { class: 'stack-4', 'data-testid': 'neworder-collection' },
      pointField, onceBlock,
      el('div', { class: 'grid-2' }, cTimeField, field(cNote.id, 'Collection instructions', cNote, { optional: true })),
      groupField('When', levelSeg), advBlock, todayBlock);

    // The orders (client, 01/11/2026): a card like the business portal's bulk order (MDM.bizKit.rowFields): the receiver, the delivery
    // method and its details, the size category with its rate, cash to collect, instructions, reference and contents, then how many
    // packages (same size, same receiver), fragile, a boat's own contact and the extra vehicle. "Add another order" (client, 09/11/2026:
    // "each person receives one package", like "Add a stop" on a customer order) adds the next receiver as an order of its own, with
    // the same account, collection and timing.
    const K = MDM.bizKit;
    // Business packages carry the account's size category and its agreed rate; a size the business never agreed keeps its own category
    // at the default rate (as the store does on a category change), instead of silently becoming the cheapest agreed category.
    function tierChoices() {
      const agreed = accountTiers();
      return MDM.pricing.businessTiers(settings).map(t => agreed.find(a => a.value === t.value) || Object.assign({}, t, { rate: MDM.pricing.businessRate(account(), t.value, settings), notAgreed: true }))
        .map(t => Object.assign({}, t, { label: t.label + (t.notAgreed ? ' (default rate)' : '') }));
    }
    const MAX_ORDERS = 20;
    const cards = n.cards = [];
    const cardHost = el('div', { class: 'bulk-items', 'data-testid': 'neworder-card-host' });
    const addOrderBtn = el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'neworder-add-order', on: { click: () => {
      if (cards.length >= MAX_ORDERS) return;
      const c = addCard(cards[cards.length - 1]);
      const first = c.node.querySelector('[data-key="name"]') || c.node.querySelector('input, select');
      if (first) { MDM.ui.scrollIntoViewIfNeeded(first); first.focus(); }
    } } }, html(MDM.icon('plus', 16)), 'Add another order');
    // Two or more orders booked together are one bulk order (client, 16/11/2026: "submitted as bulk from backend", yet assigned one
    // by one): one driver is named to collect them all and ticks each off, then they go out by zone, as with a bulk order from the
    // business portal. A role without the Bulk orders page keeps booking separate orders, which it can assign itself.
    const canBulk = MDM.admin.can('bulk');
    const asBulk = () => canBulk && cards.length > 1;
    const addOrderNote = el('span', { class: 'small muted', 'data-testid': 'neworder-add-note' });
    const addOrderRow = el('div', { class: 'row row--wrap' }, addOrderBtn, addOrderNote);
    const estimate = el('div', { 'data-testid': 'neworder-estimate' });
    const createLabel = el('span', null, 'Create order');
    let tried = false, cardSeq = 0;
    const ctx = () => ({ tiers: tierChoices() });
    const tierNow = c => tierChoices().find(t => t.value === c.row.tier) || null;
    const qtyNow = c => Math.max(1, Math.min(20, Math.round(Number(c.qtyIn.value) || 1)));
    // A new card starts with the size and delivery method of the one before it; the receiver and the details are its own.
    function addCard(prev) {
      const row = K.blankRow(tierChoices().filter(t => !t.notAgreed).concat(tierChoices()));
      if (prev) { row.tier = prev.row.tier; row.method = prev.row.method; }
      const cid = uid + '-o' + (++cardSeq);
      const ci = (key, attrs) => el('input', Object.assign({ class: 'input', id: cid + '-' + key, type: 'text', autocomplete: 'off', 'data-testid': 'neworder-' + key }, attrs || {}));
      const c = { row, cid, grid: el('div', { class: 'bulk-item__grid' }) };
      c.qtyIn = ci('qty', { type: 'number', inputmode: 'numeric', min: 1, max: 20, step: 1, value: '1' });
      c.qtyField = clearOnInput(c.qtyIn, field(c.qtyIn.id, 'Packages', c.qtyIn, { hint: 'Same size, same receiver' }));
      c.fragileIn = el('input', { type: 'checkbox', id: cid + '-fragile', 'data-testid': 'neworder-fragile' });
      c.boatContact = ci('boat-contact', { type: 'tel', inputmode: 'numeric', placeholder: '7XX XXXX' });
      c.boatContactField = clearOnInput(c.boatContact, field(c.boatContact.id, 'Contact of the boat', c.boatContact, { optional: true, hint: 'Captain or crew, if not the receiver' }));
      c.evInput = el('input', { type: 'checkbox', id: cid + '-extra-vehicle', 'data-testid': 'neworder-extra-vehicle' });
      c.evBlock = el('label', { class: 'checkbox', for: c.evInput.id, hidden: true, 'data-testid': 'neworder-extra-vehicle-field' }, c.evInput,
        el('span', null, 'Extra vehicle', el('span', { class: 'hint' }, 'Charge added when the price is confirmed')));
      c.title = el('h3', { class: 'bulk-item__title' });
      c.rate = el('span', { class: 'bulk-item__rate small muted', 'data-testid': 'neworder-card-rate' });
      c.remove = el('button', { type: 'button', class: 'btn btn--ghost btn--sm bulk-item__remove', 'data-testid': 'neworder-remove-order', on: { click: () => removeCard(c, true) } }, html(MDM.icon('trash', 16)), 'Remove');
      c.node = el('div', { class: 'bulk-item', 'data-testid': 'neworder-card' },
        el('div', { class: 'bulk-item__head' }, c.title, c.rate, c.remove),
        c.grid,
        el('div', { class: 'stack-4 neworder-card__more' }, c.boatContactField,
          el('div', { class: 'grid-2' }, c.qtyField, el('label', { class: 'checkbox', for: c.fragileIn.id }, c.fragileIn, el('span', null, 'Fragile'))), c.evBlock));
      [c.qtyIn, c.evInput, c.fragileIn].forEach(x => x.addEventListener('input', renderPrice));
      c.evInput.addEventListener('change', renderPrice);
      cards.push(c);
      cardHost.appendChild(c.node);
      numberCards();
      drawCard(c);
      return c;
    }
    function removeCard(c, focus) {
      const i = cards.indexOf(c);
      if (i < 0 || cards.length < 2) return;
      cards.splice(i, 1); c.node.remove();
      numberCards(); renderPrice();
      const next = focus && cards[Math.min(i, cards.length - 1)];
      const f = next && next.node.querySelector('input, select');
      if (f) f.focus();
    }
    // One card is "Package", as before; with more each is "Order 1, 2…" and can be removed.
    function numberCards() {
      cards.forEach((c, i) => { c.title.textContent = cards.length > 1 ? 'Order ' + (i + 1) : 'Package'; c.remove.hidden = cards.length < 2; c.remove.setAttribute('aria-label', 'Remove order ' + (i + 1)); });
      addOrderBtn.hidden = cards.length >= MAX_ORDERS;
      addOrderNote.textContent = asBulk() ? cards.length + ' orders, booked as one bulk order: one driver collects them together' : canBulk ? 'Another receiver. Two or more are one bulk order, collected together' : 'Another receiver, as an order of its own';
      createLabel.textContent = asBulk() ? 'Create bulk order' : 'Create order';
    }
    function showErrors(c, only) {
      const errs = K.validateRow(c.row, ctx());
      c.grid.querySelectorAll('[data-key]').forEach(x => { const k = x.dataset.key; if (only && only !== k) return; setError(x.closest('.field'), errs[k] || null); });
      return !Object.keys(errs).length;
    }
    function drawCard(c) {
      const rctx = Object.assign(ctx(), {
        onInput: (r, key) => { if (tried) showErrors(c, key); renderPrice(); },
        onChange: (r, key) => { if (key === 'method') { drawCard(c); const sel = c.grid.querySelector('[data-key="method"]'); if (sel) sel.focus(); } else if (tried) showErrors(c, key); renderPrice(); },
      });
      const fields = K.rowFields(c.row, rctx, c.cid + '-card');
      fields.forEach(f => { const x = f.querySelector('[data-key]'); if (x) x.setAttribute('data-testid', 'neworder-' + x.dataset.key); });
      c.grid.replaceChildren(...fields);
      c.boatContactField.hidden = c.row.method !== 'boat';
      if (tried) showErrors(c);
      renderPrice();
    }
    // What createOrder records: the collection above as every package's pickup, the card's receiver and drop-off, the size category.
    function packagesFor(c) {
      const t = tierNow(c), pick = pickupEnd(), row = c.row;
      if (!t) return [];
      const recipient = { name: trim(row.name), phone: phone.normalize(row.phone) || trim(row.phone) };
      const dropoff = row.method === 'home' ? { address: trim(row.address), zone: row.zone || 'male', landmark: trim(row.landmark), recipient, instructions: trim(row.instructions), meetAt: 'door' } : { recipient };
      return Array.from({ length: qtyNow(c) }, () => ({ id: MDM.id('pkg'), size: t.size, tier: t.value, tierRate: t.rate, description: trim(row.description), fragile: c.fragileIn.checked, underOneFt: t.size === 'bag',
        needsVehicle: false, notes: trim(row.reference), sizeSource: 'operator', shop: null, pickup: Object.assign({}, pick, { cargo: null, meetAt: '' }), dropoff }));
    }
    function deliveryFor(c) {
      const d = K.delivery(c.row);
      if (d.boat) d.boat = Object.assign({}, d.boat, { contact: phone.normalize(c.boatContact.value) || trim(c.boatContact.value), history: [] });
      if (d.method === 'boat') d.address = d.address || (d.boat && d.boat.island) || '';
      return d;
    }
    // quoteFor(c) → { t, pk, q } at the agreed rate, with the delivery method's fees, or null until a size is chosen.
    function quoteFor(c) {
      const t = tierNow(c), pk = packagesFor(c);
      if (!t || !pk.length) return null;
      const end = c.row.method !== 'home' ? MDM.deliveryEndpoint(deliveryFor(c)) : null;
      const eff = pk.map(x => Object.assign({}, x, end ? { dropoff: Object.assign({}, end, { recipient: x.dropoff.recipient }) } : {}, c.evInput.checked && (x.size === 'box' || x.size === 'xl') ? { needsVehicle: true } : {}));
      return { t, pk, q: MDM.pricing.quote({ service: 'business', packages: eff }, settings) };
    }
    function renderPrice() {
      const quotes = cards.map(c => {
        const t = tierNow(c), eligible = MDM.extraVehicleEligible(packagesFor(c));
        c.rate.textContent = t ? money(t.rate) + (t.notAgreed ? ', default rate' : '') : 'Choose a size';
        c.evBlock.hidden = !eligible;
        if (!eligible) c.evInput.checked = false;
        return quoteFor(c);
      });
      const codAmount = cards.reduce((s, c) => s + (K.parseMoney(c.row.cod) || 0), 0);
      const codNote = codAmount > 0 ? el('p', { class: 'muted small', 'data-testid': 'neworder-cod-note' }, 'Plus ' + money(codAmount) + ' cash collected for the business.') : null;
      if (cards.length === 1) {
        const x = quotes[0];
        if (!x) { estimate.replaceChildren(el('p', { class: 'muted small' }, 'Choose the package size to see the price.')); return; }
        const fees = (x.q.feeLines || []).map(f => el('div', { class: 'summary__line summary__line--fee', 'data-testid': 'neworder-fee', 'data-key': f.key },
          el('div', { class: 'summary__desc' }, f.label, f.reason ? el('span', { class: 'summary__sub' }, f.reason) : null), el('div', { class: 'summary__amount mono' }, money(f.amount))));
        estimate.replaceChildren(el('div', { class: 'summary' },
          el('div', { class: 'summary__line' }, el('div', { class: 'summary__desc' }, plural(x.pk.length, 'package') + ' · ' + x.t.label), el('div', { class: 'summary__amount mono' }, money(x.q.totals.packages))),
          fees,
          el('div', { class: 'summary__rule' }),
          el('div', { class: 'summary__total' }, el('span', null, 'Business rate'), el('span', { class: 'mono', 'data-testid': 'neworder-total' }, money(x.q.totals.total))),
          codNote));
        return;
      }
      // Several orders: a line each (its packages, size and fees), then the total of them all.
      const lines = cards.map((c, i) => {
        const x = quotes[i], who = trim(c.row.name);
        const sub = x ? plural(x.pk.length, 'package') + ' · ' + x.t.label + (x.q.feeLines || []).map(f => ' + ' + f.label).join('') : 'Choose the package size';
        return el('div', { class: 'summary__line', 'data-testid': 'neworder-order-line' },
          el('div', { class: 'summary__desc' }, 'Order ' + (i + 1) + (who ? ' · ' + who : ''), el('span', { class: 'summary__sub' }, sub)),
          el('div', { class: 'summary__amount mono' }, x ? money(x.q.totals.total) : ''));
      });
      const sum = quotes.reduce((s, x) => s + (x ? x.q.totals.total : 0), 0);
      estimate.replaceChildren(el('div', { class: 'summary' }, lines,
        el('div', { class: 'summary__rule' }),
        el('div', { class: 'summary__total' }, el('span', null, 'Business rate, ' + cards.length + ' orders'), el('span', { class: 'mono', 'data-testid': 'neworder-total' }, money(sum))),
        codNote));
    }
    pointSel.addEventListener('change', () => renderPrice());
    accountSel.addEventListener('change', () => {
      n.accountId = accountSel.value; syncTiers(); syncPoints();
      const tiers = tierChoices();
      cards.forEach(c => {
        if (!tiers.some(t => t.value === c.row.tier && !t.notAgreed)) c.row.tier = ((tiers.find(t => !t.notAgreed) || tiers[0]) || {}).value || '';
        drawCard(c);
      });
    });

    const body = [
      sec('Account', 'neworder-account-section', accountBlock),
      sec('Collection', 'neworder-collection-section', collectionBlock),
      sec('Package', 'neworder-packages-section', el('div', { class: 'stack-4' }, cardHost, addOrderRow)),
      sec('Price', 'neworder-estimate-section', estimate),
    ];
    const createBtn = el('button', { type: 'button', class: 'btn btn--primary', 'data-testid': 'neworder-create', on: { click: () => act(createOrder) } }, createLabel);
    const footer = [el('button', { type: 'button', class: 'btn btn--ghost', 'data-testid': 'neworder-cancel', on: { click: () => drawer.close() } }, 'Cancel'), createBtn];
    syncTiers(); syncPoints(); addCard(null);
    drawer.open({ title: 'New business order', body, footer, size: 'lg', onClose: () => onDrawerClosed('new') });
    if (accounts.length) accountSel.focus();

    // The createOrder payload of one card.
    function orderFor(c, acc, collection, schedule) {
      const delivery = deliveryFor(c);
      const packages = packagesFor(c).map(x => Object.assign({}, x, { pickup: endpointCoords(x.pickup), dropoff: c.row.method === 'home' ? endpointCoords(x.dropoff) : x.dropoff }));
      const details = { tier: c.row.tier };
      if (trim(c.row.reference)) details.reference = trim(c.row.reference);
      return {
        source: n.source, requestType: 'business', service: 'business', serviceLevel: n.level, accountId: acc.id, customerId: null,
        customer: { name: acc.name, phone: acc.phone, email: acc.email || '', notify: 'whatsapp' },
        collection, delivery, details, packages, schedule, by: by(),
        extraVehicle: !!(c.evInput.checked && MDM.extraVehicleEligible(packages)),
        cod: K.parseMoney(c.row.cod) || 0,
        payment: { method: 'invoice', status: 'invoiced' }, status: 'confirmed' };
    }
    // The same card as a row of a bulk order (store.createBatch): its packages are the first one and row.more.
    function batchRowFor(c) {
      const d = deliveryFor(c), row = c.row, fragile = c.fragileIn.checked, description = trim(row.description);
      return { name: d.recipientName, phone: d.recipientPhone, method: row.method, address: d.address, zone: d.zone || 'male', landmark: d.landmark, instructions: d.instructions, boat: d.boat, cargo: d.cargo, airport: d.airport,
        tier: row.tier, description, fragile, reference: trim(row.reference), cod: K.parseMoney(row.cod) || 0, extraVehicle: !!(c.evInput.checked && MDM.extraVehicleEligible(packagesFor(c))),
        more: Array.from({ length: qtyNow(c) - 1 }, () => ({ tier: row.tier, description, fragile })) };
    }
    async function createOrder() {
      if (!state.neworder) return;
      const acc = account();
      if (!acc) { toast('Choose a business account', 'warn'); return; }
      tried = true;
      let ok = checkCollection();
      cards.forEach(c => {
        if (!showErrors(c)) ok = false;
        const q = Number(c.qtyIn.value);
        if (!(Number.isInteger(q) && q >= 1 && q <= 20)) { setError(c.qtyField, 'Enter 1 to 20 packages'); ok = false; }
        if (c.row.method === 'boat' && trim(c.boatContact.value) && !phone.valid(c.boatContact.value, { intl: true })) { setError(c.boatContactField, 'Enter a valid mobile number'); ok = false; }
      });
      if (n.level === 'advance' && !(dateIn.value && dateIn.value >= dayKey(new Date()))) { setError(dateField, 'Choose today or a later date'); ok = false; }
      if (n.level === 'express' && !cTime.value && !deliverIn.value) { setError(deliverField, 'Give a collection or a delivery time'); ok = false; }
      if (n.level === 'advance' && !checkAdvance()) ok = false;
      const times = timesNow();
      if (n.level !== 'advance' && times.errors.deliverTime) { setError(deliverField, times.errors.deliverTime); ok = false; }
      if (!ok) { MDM.ui.focusFirstInvalid(drawer.el()); return; }
      MDM.ui.setLoading(createBtn, true);
      const made = [];
      try {
        const collection = collectionFor();
        // The collection time of a business order stays in collection.preferredTime; the schedule carries its day (collectDay).
        const asap = Object.assign({}, times.schedule); delete asap.collectTime;
        const schedule = n.level === 'advance' ? { type: 'advance', collectDate: dateIn.value, collectTime: timeIn.value, deliverDate: byDateIn.value || dateIn.value, deliverTime: byTimeIn.value || '' } : asap;
        if (asBulk()) {
          const b = await MDM.store.createBatch({ accountId: acc.id, collection, serviceLevel: n.level, schedule, notes: '', source: n.source, by: by(), separate: true, rows: cards.map(batchRowFor) });
          const count = (b.orderIds || []).length;
          toast('Bulk order ' + b.code + ' created with ' + plural(count, 'order') + '. Assign the driver who collects them', 'ok');
          state.drawer.silent = true; drawer.close(); state.drawer.silent = false;
          MDM.admin.navigate('#/bulk/' + encodeURIComponent(b.id));
          return;
        }
        for (const c of cards.slice()) {
          made.push(await MDM.store.createOrder(orderFor(c, acc, collection, schedule)));
          // A booked order leaves the form, so trying again after a failure does not book it twice.
          if (cards.length > 1) removeCard(c, false);
        }
      } catch (e) {
        if (made.length) toast('Created ' + made.map(o => o.code).join(', ') + '. The other orders are still in the form.', 'ok');
        throw e;
      } finally { if (createBtn.isConnected) MDM.ui.setLoading(createBtn, false); }
      toast(made.length > 1 ? made.length + ' orders created: ' + made.map(o => o.code).join(', ') : 'Order ' + made[0].code + ' created', 'ok');
      state.drawer.silent = true; drawer.close(); state.drawer.silent = false;
      if (made.length === 1) MDM.admin.openOrder(made[0].id);
    }
  }

  // ---- Board (client, 12/11/2026: "kanban board style", five columns) -----------------------------------------------------------
  // New order · Dispatch · a slim column for advance orders and orders at the office · Delivery · Payment. A card shows the order
  // number and the time that matters now, the customer and the chat they use (WhatsApp green, Viber purple), where it is collected and
  // delivered with any time asked for, the packages, the driver, and one step button: the step the order is at, in its colour, and the
  // next step, which moves the card on (New order red, Assigned yellow, then Dispatch; Dispatched blue, On the way yellow, Collected
  // green, then Out for delivery; Out for delivery yellow, Delivered green, then Request payment; Payment requested yellow, Due red,
  // Paid green). Each column is in MDM.byUrgency order (urgent orders first, by their time). The filters and the search above apply;
  // the queue tabs belong to the list.
  const BOARD_COLS = [
    { key: 'new', title: 'New order', steps: ['new', 'confirmed', 'assigned'] },
    { key: 'dispatch', title: 'Dispatch', steps: ['failed', 'dispatched', 'on_the_way', 'arrived', 'collected'] },
    { key: 'later', title: 'Advance / Office', long: 'Advance orders and orders at the office', slim: true, steps: ['advance', 'office'] },
    { key: 'delivery', title: 'Delivery', steps: ['failed', 'return', 'out', 'delivered', 'returned'] },
    { key: 'payment', title: 'Payment', steps: ['due', 'received', 'requested', 'paid'] }];
  // A payment asked for more than a day ago and still not paid is due.
  const DUE_AFTER_MS = 24 * 3600 * 1000;
  const payDue = o => (o.payment || {}).status === 'requested' && !!o.payment.requestedAt && Date.now() - Date.parse(o.payment.requestedAt) > DUE_AFTER_MS;
  const isToday = iso => !!iso && dayKey(iso) === dayKey(new Date());
  // An advance order for a later day that has not started waits in the slim column until its collection day.
  function laterAdvance(o) {
    if (o.serviceLevel !== 'advance' && (o.schedule || {}).type !== 'advance') return false;
    if (['requested', 'confirmed', 'assigned'].indexOf(o.status) < 0) return false;
    const t = MDM.orderTimes(o).collect;
    return !!(t && t.day > dayKey(new Date()));
  }
  // boardStep(order, ctx) → { col, key, label, tone, next: { key, label, run } | null, note } or null when the order is off the board:
  // cancelled or returned, paid on an earlier day, or on a weekly invoice and delivered on an earlier day.
  function boardStep(o, ctx) {
    const st = o.status, p = o.payment || {};
    const step = (col, key, label, tone, next, note) => ({ col, key, label, tone, next: next || null, note: note || '' });
    const go = (key, text, run) => ({ key, label: text, run });
    // A business package that came back (returned to the sender, or cancelled after collection): its one delivery charge is
    // finalised like a delivery's (20/11/2026), so it stays on the board until then.
    const finalise = go('finalise', 'Finalise', () => finaliseCharges(o));
    if (st === 'cancelled') return F.returnPending(o) ? step('delivery', 'return', 'Return', 'red', go('returned', 'Returned', () => markReturned(o))) : MDM.toFinalise(o) ? step('delivery', 'returned', 'Returned', 'grey', finalise) : null;
    if (st === 'returned') return MDM.toFinalise(o) ? step('delivery', 'returned', 'Returned', 'grey', finalise) : null;
    if (['requested', 'confirmed', 'assigned'].indexOf(st) >= 0) {
      if (laterAdvance(o)) return step('later', 'advance', 'Advance', st === 'requested' ? 'red' : 'grey', null, { requested: 'New order', confirmed: 'Confirmed', assigned: 'Assigned' }[st]);
      if (st === 'assigned') return step('new', 'assigned', 'Assigned', 'yellow', go('dispatch', 'Dispatch', () => dispatchOrder(o)));
      if (st === 'requested' && !MDM.priceAfterCollection(o)) return step('new', 'new', 'New order', 'red', go('price', 'Confirm price', () => confirmPrice(o)));
      if (o.batchId) return step('new', 'confirmed', 'Confirmed', 'red', null, 'Bulk collection');
      return step('new', st === 'requested' ? 'new' : 'confirmed', st === 'requested' ? 'New order' : 'Confirmed', 'red', go('assign', 'Assign', () => pickDriver(o, ctx)));
    }
    if (st === 'dispatched') return step('dispatch', 'dispatched', 'Dispatched', 'blue', go('start', 'On the way', () => startRoute(o)));
    if (st === 'on_the_way' || st === 'arrived') return step('dispatch', st, st === 'arrived' ? 'Arrived' : 'On the way', 'yellow', go('collected', 'Collected', () => collected(o)));
    if (st === 'collected') return o.driverId ? step('dispatch', 'collected', 'Collected', 'green', go('out', 'Out for delivery', () => outForDelivery(o)))
      : step('later', 'office', 'At the office', 'yellow', go('out', 'Out for delivery', () => outFromOffice(o, ctx)));
    if (st === 'failed') {
      const collectedYet = ((o.route && o.route.stops) || []).some(s => s.type === 'pickup' && s.status === 'done');
      return step(collectedYet ? 'delivery' : 'dispatch', 'failed', 'Failed', 'red', go('resolve', 'Decide', () => resolveFailure(o, ctx)));
    }
    if (st === 'out_for_delivery') return step('delivery', 'out', 'Out for delivery', 'yellow', go('delivered', nextStop(o, ['return']) ? 'Returned' : 'Delivered', () => delivered(o)));
    if (st !== 'delivered') return null;
    if (MDM.priceToFinalise(o)) return step('delivery', 'delivered', 'Delivered', 'green', go('price', 'Finalise price', () => confirmPrice(o)));
    // A business delivery waits for its charges to be finalised (20/11/2026); after that it is on the business's amount due (its
    // account page), and comes back here only when a slip is in to verify.
    if (p.method === 'invoice' || p.status === 'invoiced') {
      if (MDM.toFinalise(o)) return step('delivery', 'delivered', 'Delivered', 'green', finalise);
      if (p.status === 'received') return step('payment', 'received', 'Slip received', 'blue', go('verify', 'Verify', () => verify(o)));
      return isToday(F.deliveredAt(o)) ? step('delivery', 'delivered', 'Delivered', 'green', null, p.status === 'paid' ? 'Paid' : p.status === 'requested' ? 'Due ' + MDM.dayMonth(p.dueAt) : 'On account') : null;
    }
    if (p.status === 'pending') return step('delivery', 'delivered', 'Delivered', 'green', go('request', 'Request payment', () => requestPayment(o)));
    if (p.status === 'requested') return payDue(o) ? step('payment', 'due', 'Due', 'red', go('paid', 'Paid', () => markPaid(o))) : step('payment', 'requested', 'Payment requested', 'yellow', go('paid', 'Paid', () => markPaid(o)));
    if (p.status === 'received') return step('payment', 'received', 'Slip received', 'blue', go('verify', 'Verify', () => verify(o)));
    if (p.status === 'paid') return isToday(p.paidAt || p.verifiedAt) || isToday(F.deliveredAt(o)) ? step('payment', 'paid', 'Paid', 'green', null) : null;
    return null;
  }
  async function pickDriver(o, ctx) {
    const options = driverChoices(o, ctx, null), first = options.find(x => !x.disabled);
    const v = await dialog({ title: 'Assign a driver to ' + o.code, okLabel: 'Assign driver', fields: [{ name: 'driverId', label: 'Driver', type: 'select', options, value: first ? first.value : '' }] });
    if (v && v.driverId) await assign(o, v.driverId);
  }
  // At the office: the driver who takes it out, then out for delivery in one go (the card moves to Delivery).
  async function outFromOffice(o, ctx) {
    const options = driverChoices(o, ctx, null), first = options.find(x => !x.disabled);
    const v = await dialog({ title: o.code + ' out for delivery', message: 'At the office. Choose the driver who takes it out.', okLabel: 'Out for delivery',
      fields: [{ name: 'driverId', label: 'Driver', type: 'select', options, value: first ? first.value : '' }] });
    if (!v || !v.driverId) return;
    await MDM.store.assignDriver(o.id, v.driverId, { by: by() });
    await outForDelivery(await fresh(o));
  }
  // How the customer talks to us: their "Notify by", else how the order came in; WhatsApp and Viber open the chat, the rest calls.
  function chatOf(o) {
    const c = o.customer || {}, links = c.phone ? phone.links(c.phone) : null;
    if (!links) return null;
    const via = c.notify === 'whatsapp' || c.notify === 'viber' ? c.notify : o.source === 'whatsapp' || o.source === 'viber' ? o.source : 'phone';
    return { via, href: via === 'whatsapp' ? links.wa : via === 'viber' ? links.viber : links.tel, label: via === 'whatsapp' ? 'WhatsApp' : via === 'viber' ? 'Viber' : 'Call' };
  }
  function sizesLine(o) {
    const n = {}; (o.packages || []).forEach(p => { n[p.size] = (n[p.size] || 0) + 1; });
    return ['bag', 'box', 'xl'].filter(k => n[k]).map(k => n[k] + ' × ' + MDM.pricing.sizeLabel(k)).join(' · ');
  }
  function pickupText(o) {
    const shop = o.service === 'shop' ? ((o.packages || []).find(p => p.shop) || {}).shop : null, c = o.collection || {};
    const where = shop ? [MDM.shopName(shop), shop.address].filter(Boolean).join(', ') : c.address;
    const more = (o.extraCollections || []).length;
    return [where, MDM.geo.zoneShort((shop && shop.zone) || c.zone || 'male')].filter(Boolean).join(' · ') + (more ? ' · +' + plural(more, 'stop') : '');
  }
  function dropText(o) {
    const d = o.delivery || {};
    return (d.method || 'home') !== 'home' ? F.methodText(o) : [d.address, MDM.geo.zoneShort(d.zone || 'male')].filter(Boolean).join(' · ');
  }
  // The time that matters now, top right: red once it has passed, amber within the hour or on an urgent order.
  function dueBox(o) {
    const t = MDM.nextTime(o);
    if (!t) return null;
    const at = MDM.timeAt(t), late = at < Date.now(), hot = late || MDM.urgentOrder(o) || at - Date.now() < 3600000;
    const text = MDM.ui.timeText(t);
    return el('span', { class: ['kb-due', late ? 'is-late' : hot ? 'is-soon' : null], 'data-testid': 'board-due', 'data-kind': t.kind, title: (t.kind === 'deliver' ? 'Deliver by ' : 'Collect at ') + text + (late ? ', passed' : '') },
      html(MDM.icon(hot ? 'alert-triangle' : 'clock', 14)), text);
  }
  function stepButton(o, s) {
    if (!s.next) return el('span', { class: 'kb-step kb-step--' + s.tone + ' is-static', 'data-testid': 'board-step', 'data-step': s.key }, el('span', { class: 'kb-step__state' }, s.label), s.note ? el('span', { class: 'kb-step__next' }, s.note) : null);
    return el('button', { type: 'button', class: 'kb-step kb-step--' + s.tone, 'data-testid': 'board-step', 'data-step': s.key, 'data-next': s.next.key, 'aria-label': o.code + ': ' + s.label + '. Next: ' + s.next.label,
      on: { click: e => { const b = e.currentTarget; if (b.dataset.busy) return; b.dataset.busy = '1'; act(s.next.run).finally(() => { delete b.dataset.busy; }); } } },
      el('span', { class: 'kb-step__state' }, s.label), el('span', { class: 'kb-step__next' }, s.next.label, html(MDM.icon('chevron-right', 14))));
  }
  // The driver: a picker on a new order without one (choosing assigns), else the name, which changes the driver while the order runs.
  function boardDriver(o, s, ctx) {
    if (s.col === 'new' && !o.driverId && !o.batchId && ['requested', 'confirmed'].indexOf(o.status) >= 0) {
      const sel = el('select', { class: 'select select--sm kb-driver-select', 'aria-label': 'Assign a driver to ' + o.code, 'data-testid': 'board-driver' },
        el('option', { value: '' }, 'Assign driver'), driverChoices(o, ctx, null).map(x => el('option', { value: x.value, disabled: x.disabled }, x.label)));
      sel.addEventListener('change', () => { if (!sel.value) return; const id = sel.value; sel.blur(); act(() => assign(o, id)); });
      return sel;
    }
    const name = F.driverName(o.driverId, ctx.drivers);
    if (!name) return null;
    const body = [html(MDM.icon('bike', 14)), el('span', null, name)];
    return ['assigned', 'dispatched', 'on_the_way', 'arrived', 'collected', 'out_for_delivery'].indexOf(o.status) >= 0
      ? el('button', { type: 'button', class: 'kb-driver', 'data-testid': 'board-driver-name', 'aria-label': 'Driver ' + name + ', change the driver of ' + o.code, on: { click: () => act(() => reassign(o, ctx)) } }, body)
      : el('span', { class: 'kb-driver', 'data-testid': 'board-driver-name' }, body);
  }
  const openFromCard = id => e => { if (!e.target.closest('a, button, select, input, label')) MDM.admin.openOrder(id); };
  function boardCard(o, s, ctx) {
    const c = o.customer || {}, times = MDM.orderTimes(o), chat = chatOf(o), sizes = sizesLine(o);
    const tags = [];
    const level = F.flags(o).find(f => f.key === 'priority' || f.key === 'express');
    if (level) tags.push(html(MDM.ui.badge('danger', level.label, { 'data-flag': level.key })));
    if (o.accountId) tags.push(html(MDM.ui.badge('neutral', o.batchId ? 'Business bulk' : 'Business', { 'data-flag': 'business' })));
    F.flags(o).filter(f => ['priority', 'express', 'advance'].indexOf(f.key) < 0).forEach(f => tags.push(html(MDM.ui.badge(f.kind, f.label, { 'data-flag': f.key }))));
    if (o.cod && Number(o.cod.amount) > 0 && o.cod.status === 'pending') tags.push(html(MDM.ui.badge('warn', 'Cash ' + money(o.cod.amount), { 'data-flag': 'cod' })));
    if (s.col !== 'payment' && (o.payment || {}).status === 'requested' && o.status !== 'delivered') tags.push(html(MDM.ui.badge('warn', 'Payment requested', { 'data-flag': 'pay-upfront' })));
    const stop = (iconName, text, t, testid) => el('div', { class: 'kb-stop' }, html(MDM.icon(iconName, 14)), el('span', { class: 'kb-stop__text' }, text || '·'),
      t ? el('span', { class: 'kb-stop__time', 'data-testid': testid }, MDM.ui.timeText(t)) : null);
    return el('article', { class: ['kb-card', 'kb-card--' + s.tone], 'data-testid': 'board-card', 'data-order-id': o.id, 'data-code': o.code, 'data-step': s.key, on: { click: openFromCard(o.id) } },
      el('div', { class: 'kb-card__head' },
        el('a', { class: 'kb-card__code mono', href: '#/orders/' + encodeURIComponent(o.id), 'data-testid': 'board-card-link' }, o.code),
        s.col !== 'payment' && o.status !== 'delivered' ? dueBox(o) : null),
      el('div', { class: 'kb-card__who' },
        el('span', { class: 'kb-card__name' }, c.name || ''),
        chat ? el('a', { class: 'kb-chat kb-chat--' + chat.via, href: chat.href, target: chat.via === 'phone' ? null : '_blank', rel: chat.via === 'phone' ? null : 'noopener', 'data-testid': 'board-chat', 'data-via': chat.via,
          'aria-label': chat.label + ' ' + (c.name || '') + ', ' + phone.format(c.phone), title: chat.label }, html(MDM.icon(chat.via === 'phone' ? 'phone' : chat.via, 14)), el('span', { class: 'mono' }, phone.format(c.phone))) : null),
      tags.length ? el('div', { class: 'kb-card__tags' }, tags) : null,
      el('div', { class: 'kb-card__route' },
        stop('circle-dot', pickupText(o), times.collect, 'board-collect-time'),
        sizes ? el('div', { class: 'kb-sizes', 'data-testid': 'board-sizes' }, sizes) : null,
        stop('map-pin', dropText(o), times.deliver, 'board-deliver-time')),
      el('div', { class: 'kb-card__foot' }, boardDriver(o, s, ctx), stepButton(o, s),
        // A new order can be cancelled from its card, before anyone is assigned (client, 12/11/2026 evening) or before it is dispatched.
        s.col === 'new' ? el('button', { type: 'button', class: 'kb-cancel', 'data-testid': 'board-cancel', 'aria-label': 'Cancel ' + o.code, on: { click: () => act(() => cancelOrder(o)) } }, 'Cancel order') : null));
  }
  // The slim column: the order, who, when and where it stands; at the office it can go out for delivery from here.
  function miniCard(o, s) {
    const t = MDM.nextTime(o);
    return el('article', { class: ['kb-card', 'kb-card--mini', 'kb-card--' + s.tone], 'data-testid': 'board-card', 'data-order-id': o.id, 'data-code': o.code, 'data-step': s.key, on: { click: openFromCard(o.id) } },
      el('a', { class: 'kb-card__code mono', href: '#/orders/' + encodeURIComponent(o.id), 'data-testid': 'board-card-link' }, o.code),
      el('div', { class: 'kb-card__name' }, (o.customer || {}).name || ''),
      t ? el('div', { class: 'kb-mini__when', 'data-testid': 'board-mini-when' }, html(MDM.icon('calendar', 12)), MDM.ui.timeText(t)) : null,
      el('div', { class: 'kb-mini__state' }, s.label + (s.note ? ' · ' + s.note : '')),
      s.next ? el('button', { type: 'button', class: 'btn btn--secondary btn--sm kb-mini__go', 'data-testid': 'board-step', 'data-step': s.key, 'data-next': s.next.key, 'aria-label': o.code + ': ' + s.next.label,
        on: { click: e => { const b = e.currentTarget; if (b.dataset.busy) return; b.dataset.busy = '1'; act(s.next.run).finally(() => { delete b.dataset.busy; }); } } }, s.next.label, html(MDM.icon('chevron-right', 14))) : null);
  }
  // A bulk order's packages waiting for the bulk collection, or sorted at the office, are one card per bulk order (each package is an
  // order of its own; a bulk of thirty would fill the column). The card opens the bulk order.
  function bulkCard(g, ctx) {
    const b = ctx.batchById[g.batchId] || {}, c = b.collection || {}, first = g.items[0].o, slim = g.s.col === 'later';
    const open = () => { if (MDM.admin.can('bulk')) MDM.admin.navigate('#/bulk/' + encodeURIComponent(g.batchId)); else setFilters({ view: 'list', batch: g.batchId }); };
    const t = MDM.nextTime(first), later = g.s.key === 'advance';
    // Express and an extra vehicle show on the bulk order's card as on a single order's (a bulk order of the office's form may carry both).
    const express = (b.serviceLevel || first.serviceLevel) === 'express', vehicle = g.items.some(x => x.o.extraVehicle);
    const tags = [express ? html(MDM.ui.badge('danger', 'Express', { 'data-flag': 'express' })) : null, vehicle ? html(MDM.ui.badge('info', 'Extra vehicle', { 'data-flag': 'extra-vehicle' })) : null].filter(Boolean);
    const what = plural(g.items.reduce((n, x) => n + Math.max(1, (x.o.packages || []).length), 0), 'package') + (slim && !later ? ' at the office' : ' to collect');
    const go = el('button', { type: 'button', class: slim ? 'btn btn--secondary btn--sm kb-mini__go' : 'kb-step kb-step--' + g.s.tone, 'data-testid': 'board-step', 'data-step': g.s.key, 'data-next': 'bulk', 'aria-label': (b.code || 'Bulk order') + ': open the bulk order', on: { click: open } },
      slim ? ['Open bulk order', html(MDM.icon('chevron-right', 14))] : [el('span', { class: 'kb-step__state' }, g.s.label), el('span', { class: 'kb-step__next' }, 'Open bulk order', html(MDM.icon('chevron-right', 14)))]);
    return el('article', { class: ['kb-card', 'kb-card--bulk', slim ? 'kb-card--mini' : null, 'kb-card--' + g.s.tone], 'data-testid': 'board-bulk', 'data-batch-id': g.batchId, 'data-count': String(g.items.length),
      on: { click: e => { if (!e.target.closest('a, button')) open(); } } },
      el('div', { class: 'kb-card__head' }, el('span', { class: 'kb-card__code mono' }, b.code || 'Bulk order'), !slim && t ? dueBox(first) : null),
      el('div', { class: 'kb-card__name' }, b.name || ctx.accountName[first.accountId] || ''),
      tags.length ? el('div', { class: 'kb-card__tags', 'data-testid': 'board-bulk-tags' }, tags) : null,
      later && t ? el('div', { class: 'kb-mini__when', 'data-testid': 'board-mini-when' }, html(MDM.icon('calendar', 12)), MDM.ui.timeText(t)) : null,
      el('div', { class: slim ? 'kb-mini__state' : 'kb-sizes kb-sizes--flush', 'data-testid': 'board-bulk-count' }, (slim ? '' : 'Business bulk · ') + what),
      slim ? null : el('div', { class: 'kb-card__route' }, el('div', { class: 'kb-stop' }, html(MDM.icon('circle-dot', 14)), el('span', { class: 'kb-stop__text' }, [c.address, MDM.geo.zoneShort(c.zone || 'male')].filter(Boolean).join(' · ') || pickupText(first)))),
      slim ? go : el('div', { class: 'kb-card__foot' }, go));
  }
  const STEP_LABEL = { new: 'New order', confirmed: 'Confirmed', assigned: 'Assigned', failed: 'Failed', dispatched: 'Dispatched', on_the_way: 'On the way', arrived: 'Arrived', collected: 'Collected',
    advance: 'Advance', office: 'At the office', return: 'Return', out: 'Out for delivery', delivered: 'Delivered', returned: 'Returned', due: 'Due', received: 'Slip received', requested: 'Payment requested', paid: 'Paid' };
  const STEP_TONE = { new: 'red', confirmed: 'red', assigned: 'yellow', failed: 'red', dispatched: 'blue', on_the_way: 'yellow', arrived: 'yellow', collected: 'green',
    advance: 'grey', office: 'yellow', return: 'red', out: 'yellow', delivered: 'green', returned: 'grey', due: 'red', received: 'blue', requested: 'yellow', paid: 'green' };
  // Each column's own status filter (client, 12/11/2026 evening: "filter it from this part", one status or several, in each column
  // separately): the counts under a column's title are buttons. One press shows that status only, more presses add statuses, "All"
  // or pressing them off shows the whole column again. The choice is kept for the browser session, per column.
  const PICK_KEY = 'mdm:orders-board-steps';
  function boardPicks() {
    if (!state.boardPicks) { try { const v = JSON.parse(sessionStorage.getItem(PICK_KEY) || '{}'); state.boardPicks = v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch (e) { state.boardPicks = {}; } }
    return state.boardPicks;
  }
  function pickStep(col, key) {
    const picks = boardPicks(), cur = Array.isArray(picks[col]) ? picks[col] : [];
    const next = key == null ? [] : cur.indexOf(key) >= 0 ? cur.filter(k => k !== key) : cur.concat([key]);
    if (next.length) picks[col] = next; else delete picks[col];
    try { sessionStorage.setItem(PICK_KEY, JSON.stringify(picks)); } catch (e) { /* storage blocked: the choice lasts until the page is left */ }
    state.boardFocus = { col, key: key == null ? 'all' : key };
    render().catch(() => {});
  }
  function boardColumn(c, items, ctx) {
    const n = {}, size = list => list.reduce((t, x) => t + (x.group ? x.items.length : 1), 0);
    items.forEach(x => { n[x.s.key] = (n[x.s.key] || 0) + (x.group ? x.items.length : 1); });
    const chosen = boardPicks()[c.key];
    const picked = (Array.isArray(chosen) ? chosen : []).filter(k => c.steps.indexOf(k) >= 0);
    const shown = picked.length ? items.filter(x => picked.indexOf(x.s.key) >= 0) : items;
    const keys = c.steps.filter(k => n[k] || picked.indexOf(k) >= 0);
    const chip = (key, text, count, on) => el('button', { type: 'button', class: ['kb-chip', key ? 'kb-legend--' + STEP_TONE[key] : 'kb-chip--all', on ? 'is-on' : null], 'aria-pressed': on ? 'true' : 'false', 'data-testid': 'board-filter', 'data-step': key || 'all',
      'aria-label': key ? text + ', ' + plural(count, 'order') + (on ? ', shown' : '') : 'All statuses in ' + c.title, on: { click: () => pickStep(c.key, key) } }, text, count != null ? el('span', { class: 'kb-chip__n' }, String(count)) : null);
    // One status in the column is nothing to choose between: it stays a plain count.
    const legend = keys.length > 1 || picked.length ? [chip(null, 'All', null, !picked.length)].concat(keys.map(k => chip(k, STEP_LABEL[k], n[k] || 0, picked.indexOf(k) >= 0)))
      : keys.map(k => el('span', { class: 'kb-legend kb-legend--' + STEP_TONE[k] }, STEP_LABEL[k] + ' ' + n[k]));
    return el('section', { class: ['kb-col', c.slim ? 'kb-col--slim' : null, picked.length ? 'is-filtered' : null], 'data-testid': 'board-col-' + c.key, 'aria-labelledby': 'kb-h-' + c.key },
      el('div', { class: 'kb-col__head' },
        el('h2', { class: 'kb-col__title', id: 'kb-h-' + c.key, title: c.long || null }, c.title, c.long ? el('span', { class: 'sr-only' }, ': ' + c.long) : null),
        el('span', { class: 'kb-col__count', 'data-testid': 'board-count-' + c.key }, picked.length ? size(shown) + ' of ' + size(items) : String(size(items))),
        legend.length ? el('div', { class: 'kb-col__legend', role: keys.length > 1 || picked.length ? 'group' : null, 'aria-label': keys.length > 1 || picked.length ? 'Show in ' + c.title : null, 'data-testid': 'board-filters-' + c.key }, legend) : null),
      el('div', { class: 'kb-col__body' }, shown.length ? shown.map(x => (x.group ? bulkCard(x, ctx) : c.slim ? miniCard(x.o, x.s) : boardCard(x.o, x.s, ctx)))
        : el('p', { class: 'kb-col__empty' }, picked.length && items.length ? 'Nothing with ' + (picked.length > 1 ? 'these statuses' : 'this status') : 'Nothing here')));
  }
  function renderBoard(orders, ctx) {
    const host = state.slots.board;
    // A driver picker in use keeps the board as it is until it is left (a change elsewhere would close it).
    const active = document.activeElement;
    if (active && active.tagName === 'SELECT' && host.contains(active)) { state.boardStale = true; return; }
    state.boardStale = false;
    const cols = {}, bulks = {}; BOARD_COLS.forEach(c => { cols[c.key] = []; });
    orders.forEach(o => {
      const s = boardStep(o, ctx);
      if (!s) return;
      if (o.batchId && (s.key === 'confirmed' || s.key === 'office' || (s.key === 'advance' && o.status === 'confirmed'))) {
        const k = o.batchId + ':' + s.key;
        if (!bulks[k]) cols[s.col].push(bulks[k] = { group: true, batchId: o.batchId, s, o, items: [] });
        bulks[k].items.push({ o, s });
      } else cols[s.col].push({ o, s });
    });
    const problem = x => (x.s.key === 'failed' || x.s.key === 'return' ? 0 : 1);
    ['new', 'dispatch', 'later', 'delivery'].forEach(k => cols[k].sort((a, b) => problem(a) - problem(b) || MDM.byUrgency(a.o, b.o)));
    const PAY = { due: 0, received: 1, requested: 2, paid: 3 };
    const payAt = x => (x.s.key === 'paid' ? -Date.parse(x.o.payment.paidAt || x.o.updatedAt || 0) : Date.parse(x.o.payment.requestedAt || x.o.payment.submittedAt || x.o.updatedAt || 0)) || 0;
    cols.payment.sort((a, b) => PAY[a.s.key] - PAY[b.s.key] || payAt(a) - payAt(b));
    // Keyboard focus stays on the card it was on (its step button), wherever the card moved.
    const was = active && host.contains(active) ? active.closest('[data-order-id]') : null;
    host.replaceChildren(el('div', { class: 'kb', 'data-testid': 'board' }, BOARD_COLS.map(c => boardColumn(c, cols[c.key], ctx))));
    if (was) { const back = host.querySelector('[data-order-id="' + was.dataset.orderId + '"] [data-testid="board-step"]') || host.querySelector('[data-order-id="' + was.dataset.orderId + '"] a'); if (back) { try { back.focus({ preventScroll: true }); } catch (e) { /* gone */ } } }
    // A status filter just pressed keeps the keyboard on it.
    const f = state.boardFocus; state.boardFocus = null;
    if (f) { const chip = host.querySelector('[data-testid="board-col-' + f.col + '"] [data-testid="board-filter"][data-step="' + f.key + '"]') || host.querySelector('[data-testid="board-col-' + f.col + '"] [data-testid="board-filter"]'); if (chip) { try { chip.focus({ preventScroll: true }); } catch (e) { /* gone */ } } }
  }

  // ---- View registration ---------------------------------------------------------------------------------------------------
  function tabsBar() {
    return el('div', { class: 'tabs orders-tabs', role: 'tablist', 'aria-label': 'Order queues', 'data-testid': 'orders-tabs' }, TABS.map(t =>
      el('button', { type: 'button', class: 'tab', role: 'tab', 'data-tab': t.value, 'data-testid': 'orders-tab-' + t.value, 'aria-selected': 'false', on: { click: () => setFilters({ tab: t.value }) } }, t.label, el('span', { class: 'tab__count' }))));
  }
  // #/orders?new=business (from the office request form's Business Delivery card) opens the business order drawer once.
  async function openFromQuery(p) {
    if (p.query.get('new') !== 'business') return;
    MDM.admin.setQuery({ new: null });
    await act(openNewOrder);
  }
  MDM.admin.views.orders = {
    title: 'Orders',
    async mount(host, p) {
      state.host = host; state.alive = true; state.page = 0; state.lastTab = null;
      state.filters = readFilters(p.query);
      state.drivers = await MDM.store.list('drivers');
      state.controls = buildControls(state.drivers);
      state.slots.tabs = tabsBar();
      state.slots.chips = el('div', { class: 'filters__chips', 'data-testid': 'orders-chips' });
      state.slots.table = el('div', { class: 'card', 'data-testid': 'orders-list' });
      state.slots.board = el('div', { class: 'orders-board', 'data-testid': 'orders-board' });
      state.slots.board.addEventListener('focusout', () => setTimeout(() => { if (state.alive && state.boardStale) render().catch(() => {}); }, 0));
      state.slots.viewSwitch = el('div', { class: 'orders-view', role: 'group', 'aria-label': 'Show orders as', 'data-testid': 'orders-view' },
        [['board', 'Board', 'dashboard'], ['list', 'List', 'list']].map(([v, text, ic]) => el('button', { type: 'button', class: 'orders-view__option', 'data-view': v, 'data-testid': 'orders-view-' + v, 'aria-pressed': 'false',
          on: { click: () => setView(v) } }, html(MDM.icon(ic, 16)), text)));
      state.slots.filtersBtn = el('button', { type: 'button', class: 'btn btn--secondary orders-filters-btn', 'data-testid': 'orders-filters-button', on: { click: openFiltersDrawer } }, 'Filters');
      host.append(
        el('div', { class: 'page-head' },
          el('h1', { tabindex: '-1' }, 'Orders'),
          el('div', { class: 'page-head__actions' }, state.slots.viewSwitch,
            // Scan a label (client, 20/11/2026): opens that order, to assign it or work on it.
            el('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'orders-scan', 'aria-haspopup': 'dialog', on: { click: () => act(scanLabel) } }, html(MDM.icon('camera', 16)), 'Scan'),
            el('button', { type: 'button', class: 'btn btn--primary', 'data-testid': 'orders-new', 'aria-haspopup': 'dialog', on: { click: chooseNewOrder } }, html(MDM.icon('plus', 16)), 'New order'))),
        state.slots.tabs,
        el('div', { class: 'orders-toolbar' }, el('div', { class: 'orders-filters' }, state.controls.el), state.slots.filtersBtn),
        state.slots.chips,
        state.slots.table,
        state.slots.board);
      await render();
      const schedule = () => { clearTimeout(state.timer); state.timer = setTimeout(() => render().catch(() => {}), 40); };
      ['orders', 'drivers', 'files', 'notifications'].forEach(c => state.unsubs.push(MDM.store.subscribe(c, schedule)));
      state.unsubs.push(MDM.store.subscribe('*', msg => { if (msg && msg.op === 'reset') { if (state.drawer.kind) { state.drawer.silent = true; drawer.close(); state.drawer.silent = false; } schedule(); } }));
      if (p.id) await openOrderDrawer(p.id);
      else await openFromQuery(p);
    },
    async update(p) {
      state.filters = readFilters(p.query);
      state.page = 0;
      if (p.id) { if (state.drawer.kind !== 'order' || state.drawer.id !== p.id) await openOrderDrawer(p.id); }
      else if (state.drawer.kind === 'order') { state.drawer.silent = true; drawer.close(); state.drawer.silent = false; }
      await render();
      if (!p.id) await openFromQuery(p);
    },
    async unmount() {
      state.alive = false;
      clearTimeout(state.timer);
      state.unsubs.forEach(u => u()); state.unsubs = [];
      if (state.drawer.kind) { state.drawer.silent = true; drawer.close(); state.drawer.silent = false; }
      state.drawer.kind = null; state.drawer.id = null; state.drawer.order = null;
      state.host = null; state.controls = null; state.slots = {};
    },
  };
  // Every "New order" goes through the orders view's [data-testid="orders-new"] button (as the top bar and the go-to palette do).
  MDM.admin.openNewOrder = () => {
    if (!/^#\/orders(\?|$)/.test(location.hash)) location.hash = '#/orders';
    const t0 = Date.now();
    (function press() { const b = document.querySelector('[data-testid="orders-new"]'); if (b) b.click(); else if (Date.now() - t0 < 4000) setTimeout(press, 100); })();
  };
})(window.MDM);
