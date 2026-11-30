// Data layer. Everything the pages read or write goes through MDM.store; nothing else touches localStorage.
//
// Swapping this for a real backend (Supabase) later:
//   collection            → Postgres table of the same name (orders, batches, customers, drivers, staff, zones, attendance, leaves,
//                           products, notifications, business_requests, business_accounts, invoices, positions, events, files);
//                           `files.dataUrl` → a Storage bucket object, keep the metadata row
//   get / list({where})   → .select().eq()/.in() ; order → .order(); limit → .limit()
//   insert / update       → .insert() / .update().eq('id', id)   (update is a shallow merge at the top level, same as here)
//   subscribe(col, cb)    → supabase.channel('mdm:' + col).on('postgres_changes', …) ; positions → one row per driver, upserted at 1 Hz
//   domain functions      → server-side functions (RPC) so the order, payment and HR state machines have one implementation;
//                           every one of them writes an audit event with who did it and when
//   notifications         → a queue table read by an SMS / WhatsApp / email sender; here they are only logged
//   settings              → a single-row table; codes (MDM-1042, BLK-1001, INV-2026-09-001) → sequences
// Every method already returns a Promise, so pages will not change.
(function (MDM) { 'use strict';

  const PREFIX = 'mdm:v' + MDM.SCHEMA + ':';
  const COLLECTIONS = ['orders', 'batches', 'customers', 'drivers', 'staff', 'zones', 'attendance', 'leaves', 'products', 'notifications',
    'business_requests', 'business_accounts', 'invoices', 'positions', 'events', 'files'];
  const ID_PREFIX = { orders: 'ord', batches: 'blk', customers: 'cus', drivers: 'drv', staff: 'stf', zones: 'zon', attendance: 'att', leaves: 'lv', products: 'prd', notifications: 'ntf', business_requests: 'breq', business_accounts: 'bacc', invoices: 'inv', positions: 'pos', events: 'evt', files: 'file' };
  const EVENT_CAP = 1500, NOTIFY_CAP = 600;
  const RESEED_AFTER_MS = 12 * 60 * 60 * 1000;

  class StoreError extends Error { constructor(code, message) { super(message || code); this.code = code; this.name = 'StoreError'; } }
  MDM.StoreError = StoreError;

  // ---- Order lifecycle (client requirements §7, §13; How it works §5) ---------------------------------------------------
  MDM.STATUS = {
    requested:        { label: 'Requested',              customer: 'Request received',                 kind: 'warn' },
    confirmed:        { label: 'Confirmed',              customer: 'Order confirmed',                  kind: 'info' },
    assigned:         { label: 'Driver assigned',        customer: 'Driver assigned',                  kind: 'info' },
    dispatched:       { label: 'Dispatched',             customer: 'Dispatched',                       kind: 'info' },
    on_the_way:       { label: 'On the way',             customer: 'Driver on the way to collect',     kind: 'info' },
    arrived:          { label: 'Arrived for collection', customer: 'Driver at the collection point',   kind: 'info' },
    collected:        { label: 'Collected',              customer: 'Collected',                        kind: 'info' },
    out_for_delivery: { label: 'Out for delivery',       customer: 'Out for delivery',                 kind: 'info' },
    delivered:        { label: 'Delivered',              customer: 'Delivered',                        kind: 'ok' },
    failed:           { label: 'Failed',                 customer: 'There was a problem, we will contact you', kind: 'danger' },
    returned:         { label: 'Returned',               customer: 'Returned to sender',               kind: 'neutral' },
    cancelled:        { label: 'Cancelled',              customer: 'Cancelled',                        kind: 'danger' },
  };
  // The forward path every order follows; bulk business packages skip assigned/dispatched/on_the_way/arrived (collected at the hub).
  MDM.FLOW = ['requested', 'confirmed', 'assigned', 'dispatched', 'on_the_way', 'arrived', 'collected', 'out_for_delivery', 'delivered'];
  MDM.BULK_FLOW = ['confirmed', 'collected', 'out_for_delivery', 'delivered'];
  MDM.ACTIVE_STATUSES = ['assigned', 'dispatched', 'on_the_way', 'arrived', 'collected', 'out_for_delivery', 'failed'];
  MDM.CANCELLABLE = ['requested', 'confirmed', 'assigned', 'dispatched', 'on_the_way', 'arrived'];   // customers may ask until collection
  MDM.ALLOWED = {
    requested: ['confirmed', 'assigned', 'cancelled'],   // assigned: no package photo, so the price is set from the proof of collection
    confirmed: ['assigned', 'collected', 'cancelled'],
    assigned: ['dispatched', 'confirmed', 'cancelled'],
    dispatched: ['on_the_way', 'assigned', 'failed', 'cancelled'],
    on_the_way: ['arrived', 'collected', 'failed', 'cancelled'],
    arrived: ['collected', 'on_the_way', 'failed', 'cancelled'],   // on_the_way: on to the next collection of a multi-collection order
    collected: ['out_for_delivery', 'failed', 'cancelled'],
    out_for_delivery: ['delivered', 'failed', 'returned', 'cancelled', 'collected'],   // cancelled: a business cancels after dispatch, the package comes back; collected: given to another driver
    failed: ['dispatched', 'assigned', 'confirmed', 'on_the_way', 'collected', 'out_for_delivery', 'returned', 'cancelled'],
    delivered: [], returned: [], cancelled: [],
  };
  // Payment runs alongside the order (client requirements §4): invoiced after delivery by default, or paid upfront once confirmed.
  MDM.PAYMENT = {
    pending:   { label: 'Payment pending',   kind: 'neutral' },
    requested: { label: 'Payment requested', kind: 'warn' },
    received:  { label: 'Payment received',  kind: 'info' },
    paid:      { label: 'Paid',              kind: 'ok' },
    refunded:  { label: 'Refunded',          kind: 'neutral' },
    invoiced:  { label: 'On account',        kind: 'neutral' },
  };
  // Business dues (client, 20/11/2026: "keep all amounts due after each delivery is completed or the item is returned ... payment due
  // every 14 days, but they can pay after each delivery"; "due dates: 14th and 28th of each month"; "payments to be shown after it is
  // finalised by the operator"). A business order stays 'invoiced' (on account) until it is delivered or returned and the office
  // finalises its charges (store.requestPayment): then it is 'requested' with payment.dueAt, the business sees the amount and may pay
  // it at once with a slip ('received', then 'paid'), or with the invoice that lists it (store.markInvoicePaid pays its orders).
  // completedAt(o) → when a business delivery became billable: delivered, or returned to the sender (a return is charged the delivery
  // once): status 'returned', or cancelled after collection and brought back.
  MDM.completedAt = function (o) {
    if (!o) return null;
    const last = t => { const e = ((o.events || []).filter(x => x.type === t).pop()); return e ? e.at : null; };
    if (o.status === 'delivered') return last('delivered') || o.updatedAt || null;
    if (o.status === 'returned') return last('returned') || o.updatedAt || null;
    if (o.status === 'cancelled' && o.cancellation && o.cancellation.returnStatus === 'done') return o.cancellation.returnedAt || o.updatedAt || null;
    return null;
  };
  // Deliveries completed before this day were billed the old way (the weekly invoice alone): they need no finalising.
  MDM.DUES_FROM = '2026-11-20';
  // toFinalise(o) → a business delivery that is done and whose charges the office has not finalised yet.
  MDM.toFinalise = function (o) {
    const p = (o && o.payment) || {}, at = p.method === 'invoice' && p.status === 'invoiced' ? MDM.completedAt(o) : null;
    return !!at && MDM.localDayKey(at) >= MDM.DUES_FROM;
  };
  // invoiceState(inv) → 'draft' | 'sent' | 'received' | 'paid'. "received": a transfer slip is in and waits to be checked. It is read
  // from the invoice's payment record, not kept as a status of its own (the invoice's status stays draft, sent or paid).
  MDM.invoiceState = function (inv) {
    if (!inv) return '';
    const p = inv.payment || {};
    return inv.status !== 'paid' && p.slip && p.slip.fileId && p.submittedAt && !p.rejectReason ? 'received' : inv.status;
  };
  // dayMonth(iso) → '28 Nov' (this module has no page helpers on the server).
  MDM.dayMonth = iso => { const d = new Date(iso); return d.getDate() + ' ' + BILL_MONTHS[d.getMonth()]; };
  // dueDate(at) → the end of the next 14th or 28th after the day of `at`: when a business's amounts fall due.
  MDM.dueDate = function (at) {
    const d = at ? new Date(at) : new Date(), day = d.getDate();
    const due = day < 14 ? new Date(d.getFullYear(), d.getMonth(), 14) : day < 28 ? new Date(d.getFullYear(), d.getMonth(), 28) : new Date(d.getFullYear(), d.getMonth() + 1, 14);
    due.setHours(23, 59, 0, 0);
    return due.toISOString();
  };
  // Business billing is weekly (client, 25 Oct 2026): one invoice per billing week, Sunday to Saturday (the Maldives working week
  // starts on Sunday), on LOCAL dates. An invoice keeps `month` (the month its week starts in: the live column is YYYY-MM) and adds
  // `period: { from, to }`; invoices from the monthly days have only `month` and still read as that whole month.
  const BILL_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const BILL_MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const keyOf = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  // A 'YYYY-MM-DD' key is a local calendar day (new Date('2026-10-25') would be UTC midnight); anything else is a moment in time.
  const localDate = v => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || '')); return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(v == null ? Date.now() : v); };
  MDM.localDayKey = v => { const d = localDate(v); return isNaN(d) ? '' : keyOf(d); };
  // billingWeek(dateOrKey) → { from, to }: the Sunday and the Saturday of the week that day falls in.
  MDM.billingWeek = function (v) {
    const d = localDate(v); if (isNaN(d)) return null;
    const from = new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay());
    return { from: keyOf(from), to: keyOf(new Date(from.getFullYear(), from.getMonth(), from.getDate() + 6)) };
  };
  // invoicePeriod(invoice | { from, to } | 'YYYY-MM') → { from, to }, inclusive day keys (a month runs from its 1st to its last day).
  MDM.invoicePeriod = function (x) {
    if (x && x.period && x.period.from) return { from: x.period.from, to: x.period.to || x.period.from };
    if (x && x.from) return { from: x.from, to: x.to || x.from };
    const m = /^(\d{4})-(\d{2})$/.exec(typeof x === 'string' ? x : (x && x.month) || '');
    if (!m) return null;
    return { from: m[1] + '-' + m[2] + '-01', to: keyOf(new Date(Number(m[1]), Number(m[2]), 0)) };
  };
  // inPeriod(periodLike, at) → true when the moment `at` falls on a local day inside the period.
  MDM.inPeriod = (x, at) => { const p = MDM.invoicePeriod(x), k = at ? MDM.localDayKey(at) : ''; return !!(p && k && k >= p.from && k <= p.to); };
  // periodLabel(invoice | { from, to } | 'YYYY-MM', { year }) → '19–25 Oct 2026', '26 Oct – 1 Nov 2026', '28 Dec 2026 – 3 Jan 2027';
  // an invoice with only a month reads 'October 2026'. year: false drops the year when both ends share it.
  MDM.periodLabel = function (x, o) {
    const withYear = !(o && o.year === false);
    if (!(x && (x.from || (x.period && x.period.from)))) {
      const m = /^(\d{4})-(\d{2})$/.exec(typeof x === 'string' ? x : (x && x.month) || '');
      return m ? BILL_MONTHS_LONG[Number(m[2]) - 1] + ' ' + m[1] : String((x && x.month) || x || '');
    }
    const p = MDM.invoicePeriod(x), a = localDate(p.from), b = localDate(p.to);
    const y = d => (withYear ? ' ' + d.getFullYear() : '');
    if (a.getFullYear() !== b.getFullYear()) return a.getDate() + ' ' + BILL_MONTHS[a.getMonth()] + ' ' + a.getFullYear() + ' – ' + b.getDate() + ' ' + BILL_MONTHS[b.getMonth()] + ' ' + b.getFullYear();
    if (a.getMonth() !== b.getMonth()) return a.getDate() + ' ' + BILL_MONTHS[a.getMonth()] + ' – ' + b.getDate() + ' ' + BILL_MONTHS[b.getMonth()] + y(b);
    return (a.getDate() === b.getDate() ? '' : a.getDate() + '–') + b.getDate() + ' ' + BILL_MONTHS[b.getMonth()] + y(b);
  };
  // Service categories on the home page and the request form (web app updates 11/10/2026 §1).
  MDM.SERVICE_CATEGORIES = [
    { value: 'pick', label: 'Pick & Deliver', hint: 'We collect from a home, a shop or godown, a post or courier office, or a government office, and deliver it', types: ['home', 'shop_collect', 'postal', 'office'] },
    { value: 'shop', label: 'Shop & Deliver', hint: 'Tell us the shop and the items; we buy them and bring them to you', types: ['shop_buy'] },
    { value: 'business', label: 'Business Delivery', hint: 'Fixed rates for your package sizes, bulk orders, cash on delivery and one weekly invoice', types: [] },
  ];
  MDM.REQUEST_TYPES = [
    // Order of the choices (client, 01/11/2026): home, boat, shop or godown, courier. Administrative services left the list for boat
    // collection; their older orders keep the label.
    { value: 'home',         category: 'pick', label: 'Home collection',              hint: 'Collect from a home address' },
    { value: 'boat_collect', category: 'pick', label: 'Boat collection',              hint: 'Collect a package arriving on a boat, ferry or speedboat at a Malé jetty' },
    { value: 'shop_collect', category: 'pick', label: 'Shop or godown collection',    hint: 'Collect what you bought from a shop or warehouse; add the invoice, or the quotation and the payment slip' },
    { value: 'postal',       category: 'pick', label: 'Postal & courier collection',  hint: 'Redbox, Pikpost, Post Office, DHL, FedEx and other couriers' },
    { value: 'office',       category: 'pick', label: 'Administrative services',      hint: 'Older orders only: documents at government offices', legacy: true },
    { value: 'shop_buy',     category: 'shop', label: 'Shop & deliver',               hint: 'We buy the items on your list and deliver them' },
    { value: 'airport',      category: 'pick', label: 'Airport & baggage',            hint: 'Older orders only: airport runs are now a delivery method', legacy: true },
  ];
  MDM.requestTypes = category => MDM.REQUEST_TYPES.filter(t => !t.legacy && (!category || t.category === category));
  MDM.categoryOf = type => ((MDM.REQUEST_TYPES.find(t => t.value === type) || {}).category) || (type === 'bulk' || type === 'business' ? 'business' : 'pick');
  // Delivery methods (§3): where the package is handed over.
  MDM.DELIVERY_METHODS = [
    { value: 'home',    label: 'Home delivery',            hint: 'To an address in Malé, Hulhumalé or Villimalé' },
    { value: 'boat',    label: 'Boat, ferry or speedboat', hint: 'Handed to the vessel at the jetty, for another island' },
    { value: 'cargo',   label: 'Maldivian Cargo',          hint: 'To the Maldivian Cargo counter at the main bus terminal' },
    { value: 'airport', label: 'Airport delivery',         hint: 'To a resort counter or meeting point at Velana Airport' },
  ];
  MDM.deliveryMethodLabel = v => ((MDM.DELIVERY_METHODS.find(m => m.value === v) || {}).label) || 'Home delivery';
  MDM.VESSEL_TYPES = [{ value: 'boat', label: 'Boat (dhoni)' }, { value: 'ferry', label: 'Ferry' }, { value: 'speedboat', label: 'Speedboat' }];
  MDM.BOAT_CHANGE_REASONS = [
    { value: 'changed', label: 'Boat or speedboat changed' }, { value: 'missed', label: 'Missed the boat, sending on the next one' },
    { value: 'delayed', label: 'Departure time changed' }, { value: 'other', label: 'Other' },
  ];
  // Business package size categories (§1.3, §5.2). Each business account has agreed rates for some of these. `rate` is the "from"
  // figure and the default agreed rate; `rateTo` (optional) is the top of the range the business page shows (client 24/10/2026:
  // Small from MVR 25, Medium from MVR 40–45, Large from MVR 55–60).
  MDM.DEFAULT_BUSINESS_TIERS = [
    { value: 'small',  label: 'Small',  size: 'bag', hint: 'Fits in a carrier bag, under about 1 ft (30 cm)', rate: 25, rateTo: null },
    { value: 'medium', label: 'Medium', size: 'box', hint: 'A carton up to about 2 ft (60 cm) a side', rate: 40, rateTo: 45 },
    { value: 'large',  label: 'Large',  size: 'xl',  hint: 'Bigger or heavy, may need a vehicle', rate: 55, rateTo: 60 },
  ];
  // Pickup windows a business chooses when it asks for an account (24/10/2026). 'evening' keeps its key for existing accounts.
  MDM.PICKUP_WINDOWS = [
    { value: 'morning', label: 'Morning 09:00–12:00' }, { value: 'afternoon', label: 'Afternoon 12:00–16:00' }, { value: 'evening', label: 'Late afternoon 16:00–20:00' },
  ];
  // Where a business is based (24/10/2026): an address in Malé, Hulhumalé or Villimalé, or a local island in an atoll, whose packages
  // we collect from the Villimalé ferry or from a boat or speedboat at the jetty once the business calls to say it is loaded.
  // business_requests.pickupFrom / business_accounts.pickupFrom: 'address' (default) | 'boat'; an atoll island has zone 'other'.
  // Our bank accounts for transfers (24/10/2026). The MVR accounts keep the ids bml and mib that older payment records point at.
  MDM.DEFAULT_BANKS = [
    { id: 'bml',     name: 'BML MVR', accountName: 'AAMU INVESTMENT', accountNo: '7770000205406' },
    { id: 'bml_usd', name: 'BML USD', accountName: 'AAMU INVESTMENT', accountNo: '7770000205408' },
    { id: 'mib',     name: 'MIB MVR', accountName: 'AAMU INVESTMENT', accountNo: '90101400044621000' },
    { id: 'mib_usd', name: 'MIB USD', accountName: 'AAMU INVESTMENT', accountNo: '90101400044622000' },
  ];
  // Charges recorded on proof of collection / delivery or by the office (§6).
  // cargo: the Maldivian Cargo bill the driver pays at the counter (updates 17/10/2026), always added to the customer's delivery charges.
  // Money paid out for an order (§6). Vehicle (client, 02/11/2026): what was paid for an extra vehicle, so petty cash can be balanced
  // by naalu, vehicle and Maldivian Cargo.
  MDM.CHARGE_TYPES = [{ value: 'naalu', label: 'Naalu' }, { value: 'vehicle', label: 'Vehicle' }, { value: 'packing', label: 'Packing charge' }, { value: 'cargo', label: 'Maldivian Cargo charges' }, { value: 'other', label: 'Other charge' }];
  // Pick & deliver orders without a package photo are collected first; the operator sets the price from the proof of collection
  // (updates 17/10/2026). pricing.afterCollection is set when the order is created, or when the office assigns a driver before
  // confirming the price (client, 28/10/2026: a shopping stop or a package photo no longer holds the driver back).
  // Collected and with no driver: handed over to the office (store.handToOffice) or a bulk package sorted at the hub, waiting to be
  // given to a driver for the delivery.
  MDM.waitingAtOffice = o => !!o && o.status === 'collected' && !o.driverId;
  // Deleted orders (client, 24/11/2026: "add a 'Delete order' option"). An order recorded by mistake, as a test or twice leaves every
  // list, board, count, report, driver's jobs, portal and tracking link, and is kept: order.deleted = { at, by } (on the live service
  // inside orders.extra, no new column), with its status, files, messages and timeline, so Restore puts it back as it was. The reason
  // is in the office's own timeline (MDM.deletedReason), not in the part of the order a customer may read.
  // Only an order nothing has happened to: nothing collected, nothing paid or sent as a slip, no charge or cash on record, on no
  // invoice. Any other order is cancelled instead (store.cancel), which keeps the record of the package and the money.
  // deleteRefusal(o) → the sentence that says why this order cannot be deleted, or null when it can. The store method, the drawer's
  // button and its dialog all ask this one function, so the office reads the sentence the store would refuse with.
  MDM.deleteRefusal = function (o) {
    if (!o) return 'Order not found';
    if (o.deleted) return o.code + ' is already deleted';
    const st = o.status, pay = (o.payment || {}).status, cod = (o.cod || {}).status;
    const inv = readCol('invoices').find(i => (i.lines || []).some(l => l && l.orderCode === o.code));
    // What can never be undone comes first, so the office is not sent to reject a slip or void a charge on an order that stays anyway.
    const why = inv ? 'it is on invoice ' + inv.number
      : ['collected', 'with_office', 'remitted'].indexOf(cod) >= 0 ? 'its cash on delivery was collected'
      : pay === 'paid' ? 'it is paid' : pay === 'refunded' ? 'its payment was refunded'
      : st === 'delivered' ? 'it is delivered' : st === 'returned' ? 'it was returned to the sender'
      : ['collected', 'out_for_delivery'].indexOf(st) >= 0 || ((o.route && o.route.stops) || []).some(s => s.type === 'pickup' && s.status === 'done') ? 'it is already collected'
      : pay === 'received' ? 'a payment slip is waiting to be checked'
      : (o.charges || []).some(c => !c.void) ? 'a charge is recorded on it' : '';
    return why ? o.code + ' cannot be deleted: ' + why + '. ' + (MDM.CANCELLABLE.indexOf(st) >= 0 ? 'Cancel it instead' : 'It stays on record') : null;
  };
  MDM.deletedReason = o => { const e = ((o && o.events) || []).filter(x => x.type === 'order_deleted').pop(); return (e && e.meta && e.meta.reason) || ''; };
  MDM.priceAfterCollection = o => !!(o && o.pricing && o.pricing.afterCollection && o.pricing.status !== 'confirmed');
  // priceToFinalise(o) → true once the proof of collection is in and the price still waits for the operator.
  MDM.priceToFinalise = o => MDM.priceAfterCollection(o) && ['cancelled', 'returned'].indexOf(o.status) < 0 && ((o.route && o.route.stops) || []).some(s => s.type === 'pickup' && s.status === 'done');
  // When an order is wanted (client, 12/11/2026: urgent orders in time order, by the collection or the delivery time; a normal order's
  // times are optional). orderTimes(o) → { collect, deliver }, each { day: 'YYYY-MM-DD', time: 'HH:MM' or '' } or null: an advance
  // order's dates and times; the times a normal or express order was given for its day (schedule.day, else the day it was made); a
  // business collection point's preferred time; and, once a failed stop is rescheduled, its new time.
  const hhmm = t => (/^\d{1,2}:\d{2}/.test(String(t || '')) ? String(t).slice(0, 5).replace(/^(\d):/, '0$1:').slice(0, 5) : '');
  const collectedYet = o => ['collected', 'out_for_delivery', 'delivered', 'returned'].indexOf(o.status) >= 0 ||
    (o.status === 'failed' && ((o.route && o.route.stops) || []).some(s => s.type === 'pickup' && s.status === 'done'));
  MDM.orderTimes = function (o) {
    const s = (o && o.schedule) || {}, made = MDM.localDayKey((o && o.createdAt) || Date.now());
    const at = (day, time) => (day || hhmm(time) ? { day: day || made, time: hhmm(time) } : null);
    let collect = null, deliver = null;
    if (s.type === 'advance') { collect = at(s.collectDate, s.collectTime); deliver = at(s.deliverDate, s.deliverTime); }
    // Each time has its own day since 21/11/2026 (collectDay, deliverDay: a delivery after midnight is tomorrow's); older orders have `day` only.
    else { if (hhmm(s.collectTime)) collect = at(s.collectDay || s.day, s.collectTime); if (hhmm(s.deliverTime)) deliver = at(s.deliverDay || s.day, s.deliverTime); }
    if (!collect && o && o.collection && hhmm(o.collection.preferredTime)) collect = at(s.collectDay || s.day, o.collection.preferredTime);
    const r = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2})/.exec(String(s.rescheduledFor || ''));
    if (r) { if (collectedYet(o)) deliver = { day: r[1], time: hhmm(r[2]) }; else collect = { day: r[1], time: hhmm(r[2]) }; }
    return { collect, deliver };
  };
  // The times typed on a normal or express order, read against the clock (client, 21/11/2026: "after 11pm, couldn't record any new
  // order": a delivery after midnight was refused as earlier today, or as earlier than its collection). One helper for the order form,
  // the office's business order and the business portal, so they cannot disagree.
  // todayTimes({ collectTime, deliverTime, collectDay, deliverDay }, { now, lenient }) → { collect, deliver, errors, notes, schedule }:
  // collect and deliver are { day, time } or null; errors and notes are { collectTime, deliverTime } ('' for none); schedule is what the
  // order stores, { type: 'asap', day, collectTime?, deliverTime?, collectDay?, deliverDay? }, where `day` stays the day its times start
  // on for the readers that know one day only. It changes nothing and reads no clock but `now` (default: this moment). The rules:
  //   1. A time is for today when it is not earlier than now minus 15 minutes.
  //   2. Earlier than that and before 06:00, while it is 18:00 or later now: tomorrow (after midnight).
  //   3. Otherwise it has passed: an error for a customer; our staff and a business (lenient) may record it, noted "Already passed".
  //   4. A delivery earlier than its collection: with the collection at 18:00 or later and the delivery before 06:00 it is the day
  //      after the collection; otherwise an error that names both times.
  //   5. A day given with a time (the form keeps the day a time was typed for) is kept, so 23:55 typed at 23:50 and sent at 00:03 is
  //      still the day before. A day more than 12 hours behind the clock is a form left open since: the time is read again.
  //   6. Lenient, before 06:00 (the night's work belongs to the day before): a collection time without a day of its own, such as a
  //      collection point's usual time, that would fall after the delivery is yesterday's and already passed, as it was read at 23:50.
  const TIME_GRACE = 15 * 60000, NIGHT_FROM = '18:00', NIGHT_TO = '06:00', DAY_KEPT_FOR = 12 * 3600000;
  const TIME_PASSED = 'Choose a time later today, or an advance order for another day';
  const dayAfter = (key, n) => { const d = localDate(key); return keyOf(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)); };
  const momentOf = t => new Date(t.day + 'T' + t.time).getTime();
  MDM.todayTimes = function (v, o) {
    v = v || {}; o = o || {};
    const nowMs = o.now == null ? Date.now() : new Date(o.now).getTime(), nowDate = new Date(nowMs), floor = nowMs - TIME_GRACE;
    const today = keyOf(nowDate), nowTime = String(nowDate.getHours()).padStart(2, '0') + ':' + String(nowDate.getMinutes()).padStart(2, '0');
    // One time by itself: rules 5, 1, 2 and 3.
    const read = (time, day) => {
      const t = hhmm(time); if (!t) return null;
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) && momentOf({ day, time: t }) >= nowMs - DAY_KEPT_FOR) return { day, time: t, kept: true };
      if (momentOf({ day: today, time: t }) >= floor) return { day: today, time: t };
      return { day: t < NIGHT_TO && nowTime >= NIGHT_FROM ? dayAfter(today, 1) : today, time: t };
    };
    let c = read(v.collectTime, v.collectDay), d = read(v.deliverTime, v.deliverDay);
    const errors = { collectTime: '', deliverTime: '' }, passed = t => !!t && momentOf(t) < floor;
    // The two together: rule 6, then rule 4.
    if (c && d && momentOf(d) < momentOf(c)) {
      if (o.lenient && nowTime < NIGHT_TO && !c.kept && !passed(c)) c = { day: dayAfter(today, -1), time: c.time };
      else if (c.time >= NIGHT_FROM && d.time < NIGHT_TO) d = { day: dayAfter(c.day, 1), time: d.time };
      if (momentOf(d) < momentOf(c)) errors.deliverTime = 'Delivery must be after collection: collection is ' + c.time + ', delivery ' + d.time;
    }
    if (!o.lenient) { if (passed(c)) errors.collectTime = TIME_PASSED; if (passed(d)) errors.deliverTime = TIME_PASSED; }
    const short = key => key.slice(8, 10) + '/' + key.slice(5, 7);
    const note = t => (!t ? '' : passed(t) ? (t.day === today ? 'Already passed today' : 'Already passed, ' + short(t.day)) : t.day === today ? '' : t.day === dayAfter(today, 1) ? 'Tomorrow, ' + short(t.day) : short(t.day));
    const schedule = Object.assign({ type: 'asap' }, c || d ? { day: (c || d).day } : {}, c ? { collectTime: c.time } : {}, d ? { deliverTime: d.time } : {}, c ? { collectDay: c.day } : {}, d ? { deliverDay: d.day } : {});
    return { collect: c ? { day: c.day, time: c.time } : null, deliver: d ? { day: d.day, time: d.time } : null, errors, notes: { collectTime: note(c), deliverTime: note(d) }, schedule };
  };
  // nextTime(o) → the time that matters now, with kind 'collect' or 'deliver': the collection's until it is collected (or the
  // delivery's when only that was given), then the delivery's. timeAt(t) → that moment in ms on this device's clock (a day without a
  // time counts as its end).
  MDM.nextTime = function (o) {
    const t = MDM.orderTimes(o), kind = collectedYet(o) || !t.collect ? 'deliver' : 'collect';
    return t[kind] ? Object.assign({ kind }, t[kind]) : null;
  };
  MDM.timeAt = t => (t && t.day ? new Date(t.day + 'T' + (t.time || '23:59')).getTime() : null);
  // urgencyRank(o): an approved urgent request 0, another approved priority 1, express 2, the rest 9 (the driver's order since round 1).
  MDM.urgencyRank = function (o) {
    const p = (o && o.priority) || {};
    if (p.status === 'approved' && p.level && p.level !== 'normal') return p.level === 'urgent' ? 0 : 1;
    return o && o.serviceLevel === 'express' ? 2 : 9;
  };
  MDM.urgentOrder = o => MDM.urgencyRank(o) < 9;
  // byUrgency(a, b): urgent orders first; within each rank by the time that matters now, soonest first; then the orders without a time,
  // oldest first. The office board and the driver's jobs sort with it.
  MDM.byUrgency = function (a, b) {
    const ra = MDM.urgencyRank(a), rb = MDM.urgencyRank(b);
    if (ra !== rb) return ra - rb;
    const ta = MDM.timeAt(MDM.nextTime(a)), tb = MDM.timeAt(MDM.nextTime(b));
    if (ta !== tb) { if (ta == null) return 1; if (tb == null) return -1; return ta - tb; }
    return (a.createdAt || '') < (b.createdAt || '') ? -1 : (a.createdAt || '') > (b.createdAt || '') ? 1 : 0;
  };
  // Extra collection points on one order (updates 17/10/2026): collect from an address or buy at a shop, all packed together and
  // delivered to the one delivery address. order.extraCollections = [{ id, kind: 'collect'|'shop', address, zone, landmark,
  // contactName, contactPhone, instructions, shop: { name, phone, list, budget, unavailable, receiptTotal, receiptPhotoId, extraReceipts } }]. Since round 4
  // (26/10/2026) shop.budget is the items' cost our team agrees with the customer on a call (confirmPrice), not a customer budget.
  MDM.EXTRA_COLLECTION_KINDS = [{ value: 'collect', label: 'Collect an item' }, { value: 'shop', label: 'Buy from a shop' }];
  MDM.MAX_EXTRA_COLLECTIONS = 4;
  // Cash on delivery for business orders (§5.6): collected by the driver, handed to the office, paid to the business.
  MDM.COD_STATUS = {
    pending:       { label: 'To collect',           kind: 'warn' },
    collected:     { label: 'With the driver',      kind: 'info' },
    with_office:   { label: 'With the office',      kind: 'info' },
    remitted:      { label: 'Paid to the business', kind: 'ok' },
    not_collected: { label: 'Not collected',        kind: 'danger' },
  };
  MDM.codBadge = function (status) {
    const s = MDM.COD_STATUS[status] || { label: status || 'No cash', kind: 'neutral' };
    return '<span class="badge badge--' + s.kind + '" data-cod="' + esc(status) + '">' + esc(s.label) + '</span>';
  };
  MDM.ADDRESS_LABELS = ['Home', "Wife's home", 'Office', 'Other'];
  MDM.SERVICE_LEVELS = [
    { value: 'normal',  label: 'Normal',        hint: 'On our regular delivery schedule' },
    { value: 'express', label: 'Express',       hint: 'Faster, subject to availability and confirmation' },
    { value: 'advance', label: 'Advance order', hint: 'Choose a future collection and delivery time' },
  ];
  // group: where the request form lists it ('post': post and lockers, 'courier': couriers). The 'courier' carrier is every courier in
  // MDM.couriers(settings), each listed on its own and saved as details.courierName (round 4, 26/10/2026).
  MDM.CARRIERS = [
    { value: 'redbox_maafannu', label: 'Redbox (Maafannu)', group: 'post', zone: 'male', address: 'Redbox collection point, Maafannu' },
    { value: 'redbox_main',     label: 'Redbox (Main office)', group: 'post', zone: 'male', address: 'Redbox main office, Malé' },
    { value: 'pikpost',         label: 'Pikpost', group: 'post', zone: 'male', address: 'Pikpost locker' },
    { value: 'post_office',     label: 'Post Office', group: 'post', zone: 'male', address: 'Maldives Post' },
    { value: 'dhl',             label: 'DHL', group: 'courier', zone: 'male', address: 'DHL office, Malé' },
    { value: 'courier',         label: 'Courier', group: 'courier', zone: 'male', address: 'Courier office' },
  ];
  // Couriers the office lists (Rates → Couriers, kept in settings.ops.couriers): a name, and the office the driver collects from
  // (empty address: "<name> office, Malé"). A courier outside the list is typed by the customer under OTHER_COURIER.
  MDM.DEFAULT_COURIERS = ['FedEx', 'CPEX', 'PDU', 'UPS', 'Aramex'].map(name => ({ name, address: '', zone: 'male' }));
  MDM.OTHER_COURIER = 'Other courier';
  MDM.MAX_COURIERS = 16;
  MDM.couriers = function (settings) {
    const list = settings && settings.ops && Array.isArray(settings.ops.couriers) ? settings.ops.couriers : MDM.DEFAULT_COURIERS;
    return list.filter(c => c && String(c.name || '').trim()).map(c => ({ name: String(c.name).trim(), address: String(c.address || '').trim(), zone: c.zone || 'male' }));
  };
  // A shopping stop the customer left without a shop name: our team chooses the shop on the confirmation call.
  MDM.shopName = sh => (sh && String(sh.name || '').trim()) || 'Any shop';
  MDM.PIKPOST_LOCATIONS = [
    { value: 'velaanaage', label: 'Velaanaage', zone: 'male' }, { value: 'bus_terminal', label: 'Bus Terminal', zone: 'male' },
    { value: 'museum', label: 'National Museum', zone: 'male' }, { value: 'post_building', label: 'Post Building, ground floor', zone: 'male' },
    { value: 'hm_nirolhu', label: 'Hulhumalé, Nirolhu Magu', zone: 'hulhumale_p1' },
    { value: 'hm_amin', label: 'Hulhumalé, Amin Avenue', zone: 'hulhumale_p1' },
  ];
  MDM.POST_OFFICES = [{ value: 'male_7th', label: 'Post Office, 7th floor (Malé)', zone: 'male' }, { value: 'hulhumale', label: 'Hulhumalé Post Office', zone: 'hulhumale_p1' }];
  // The office keeps these lists up to date (client, 05/11/2026: postal collection addresses and jetty details): settings.ops.pikpost,
  // .postOffices and .jetties ([{ value, label, zone }]) and .carrierAddresses ({ carrier: address }). applyPlaces(settings) puts them
  // into MDM.PIKPOST_LOCATIONS, MDM.POST_OFFICES, MDM.CARRIERS and the jetties of MDM.geo, in place, so every page reads the office's
  // lists; an empty or missing list keeps the built-in one. Orders keep the address text they were placed with.
  MDM.DEFAULT_PIKPOST = MDM.PIKPOST_LOCATIONS.map(x => Object.assign({}, x));
  MDM.DEFAULT_POST_OFFICES = MDM.POST_OFFICES.map(x => Object.assign({}, x));
  MDM.DEFAULT_CARRIER_ADDRESSES = {};
  MDM.CARRIERS.forEach(c => { MDM.DEFAULT_CARRIER_ADDRESSES[c.value] = c.address; });
  MDM.MAX_PLACES = 30;
  const cleanPlaces = (list, prefix) => (Array.isArray(list) ? list : []).filter(x => x && String(x.label || '').trim()).slice(0, MDM.MAX_PLACES)
    .map((x, i) => ({ value: String(x.value || '').trim() || prefix + '_' + (i + 1), label: String(x.label).trim(), zone: x.zone || 'male' }));
  MDM.cleanPlaces = cleanPlaces;
  function applyPlaces(st) {
    const ops = (st && st.ops) || {};
    const put = (arr, list) => { arr.splice(0, arr.length, ...list.map(x => Object.assign({}, x))); };
    const pik = cleanPlaces(ops.pikpost, 'pik'), post = cleanPlaces(ops.postOffices, 'post');
    put(MDM.PIKPOST_LOCATIONS, pik.length ? pik : MDM.DEFAULT_PIKPOST);
    put(MDM.POST_OFFICES, post.length ? post : MDM.DEFAULT_POST_OFFICES);
    const addr = ops.carrierAddresses || {};
    MDM.CARRIERS.forEach(c => { c.address = String(addr[c.value] || '').trim() || MDM.DEFAULT_CARRIER_ADDRESSES[c.value]; });
    if (MDM.geo && MDM.geo.setJetties) { const j = cleanPlaces(ops.jetties, 'jetty'); MDM.geo.setJetties(j.length ? j : null); }
  }
  MDM.applyPlaces = applyPlaces;
  // When a boat we collect from arrives (client, 20/11/2026: the time is often "to be announced" when the order is placed):
  // '2026-11-20 at 18:00', '2026-11-20, time to be confirmed' or 'To be confirmed'. day(d) words the date for the page.
  MDM.arrivalText = function (d, day) {
    d = d || {};
    const when = d.arrivalDate ? (day ? day(d.arrivalDate) : d.arrivalDate) : '';
    return when && d.arrivalTime ? when + ' at ' + d.arrivalTime : when ? when + ', time to be confirmed' : d.arrivalTime ? 'At ' + d.arrivalTime : 'To be confirmed';
  };
  // The numbers a parcel's owner sends both sides of the ID card to when the post office has no collection code (client, 20/11/2026:
  // two numbers for now, more later): settings.ops.postContacts, kept in Rates; our own contact number until some are set.
  MDM.postContacts = function (s) {
    const list = ((s && s.ops && s.ops.postContacts) || []).map(x => String(x || '').trim()).filter(Boolean);
    return list.length ? list : [((s && s.contact) || {}).phone].filter(Boolean);
  };
  MDM.OFFICE_TASKS = [
    { value: 'submit', label: 'Document submission' }, { value: 'collect', label: 'Document collection' },
    { value: 'procedure', label: 'Procedure or application assistance' }, { value: 'other', label: 'Other administrative request' },
  ];
  MDM.AIRPORT_MODES = [
    { value: 'collect', label: 'Collect from the airport' }, { value: 'deliver', label: 'Deliver to the airport' }, { value: 'baggage', label: 'Baggage service' },
  ];
  MDM.ADJUSTMENT_PRESETS = [
    { value: 'vehicle', label: 'Extra vehicle charge' }, { value: 'size', label: 'Size correction' }, { value: 'waiting', label: 'Waiting time' },
    { value: 'freight', label: 'Boat freight advanced' }, { value: 'express', label: 'Express handling' }, { value: 'redelivery', label: 'Re-delivery' },
    { value: 'discount', label: 'Discount' }, { value: 'quote', label: 'Price confirmation' }, { value: 'packing', label: 'Packing charge' }, { value: 'naalu', label: 'Naalu' },
    { value: 'cargo', label: 'Maldivian Cargo charges' }, { value: 'stop', label: 'Extra collection' }, { value: 'other', label: 'Other' },
  ];
  MDM.FAIL_REASONS = [
    { value: 'customer_unavailable', label: 'Customer unavailable' }, { value: 'recipient_unavailable', label: 'Recipient unavailable' },
    { value: 'no_contact', label: 'Unable to contact customer' }, { value: 'wrong_address', label: 'Wrong address' },
    { value: 'wrong_phone', label: 'Wrong contact number' }, { value: 'not_ready', label: 'Package not ready' },
    { value: 'refused', label: 'Recipient refused package' }, { value: 'other', label: 'Other reason' },
  ];
  // The reason a stop failed, for people: a reason from the list, or nothing when the driver only wrote what happened (client,
  // 02/11/2026: the driver's dialog asks for remarks only, saved as 'other').
  MDM.failReasonLabel = s => { const r = s && s.failReason && s.failReason !== 'other' ? MDM.FAIL_REASONS.find(x => x.value === s.failReason) : null; return r ? r.label : ''; };
  MDM.FAIL_ACTIONS = [
    { value: 'reschedule', label: 'Reschedule' }, { value: 'reassign', label: 'Reassign' }, { value: 'return', label: 'Return the package' },
    { value: 'contact', label: 'Contact the customer' }, { value: 'cancel', label: 'Cancel the order' },
  ];
  MDM.HANDED_TO = [
    { value: 'recipient', label: 'Recipient' }, { value: 'family', label: 'Family or colleague' }, { value: 'security', label: 'Security or reception' }, { value: 'left', label: 'Left as instructed' },
  ];
  MDM.PRIORITY_LEVELS = [{ value: 'priority', label: 'Priority' }, { value: 'urgent', label: 'Urgent' }, { value: 'express', label: 'Express' }];
  MDM.LEAVE_TYPES = [{ value: 'annual', label: 'Annual leave' }, { value: 'sick', label: 'Sick leave' }, { value: 'emergency', label: 'Emergency leave' }, { value: 'off_day', label: 'Accumulated off day' }, { value: 'unpaid', label: 'Unpaid leave' }];
  MDM.ROLES = [{ value: 'admin', label: 'Admin' }, { value: 'operator', label: 'Operator' }, { value: 'office', label: 'Office staff' }, { value: 'cs', label: 'Customer service' }, { value: 'driver', label: 'Driver' }];
  // The roles that sign in to the office portal (customer service: its own sign-in, client 05/11/2026, with the order pages only).
  MDM.OFFICE_ROLES = ['admin', 'operator', 'office', 'cs'];
  // Events that reach the customer as a notification (client requirements §17).
  const NOTIFY = {
    created: 'Order submitted', confirmed: 'Order confirmed', price_confirmed: 'Price confirmed', assigned: 'Driver assigned',
    collected: 'Package collected', out_for_delivery: 'Out for delivery', delivered: 'Delivered', failed: 'Delivery problem',
    payment_requested: 'Payment requested', invoice_updated: 'Invoice updated', payment_submitted: 'Payment submitted', payment_verified: 'Payment verified',
    priority_approved: 'Priority request approved', priority_rejected: 'Priority request rejected', cancelled: 'Order cancelled',
    cancel_rejected: 'Cancellation request declined', boat_updated: 'Boat details updated', cod_remitted: 'Cash on delivery paid to you',
  };

  MDM.NOTIFY = NOTIFY;

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  MDM.badgeFor = function (status, opts) {
    const s = MDM.STATUS[status] || { label: status, customer: status, kind: 'neutral' };
    const label = opts && opts.customer ? s.customer : s.label;
    return '<span class="badge badge--' + s.kind + '" data-status="' + esc(status) + '">' + esc(label) + '</span>';
  };
  MDM.payBadge = function (status) {
    const s = MDM.PAYMENT[status] || { label: status || 'Payment pending', kind: 'neutral' };
    return '<span class="badge badge--' + s.kind + '" data-payment="' + esc(status) + '">' + esc(s.label) + '</span>';
  };
  MDM.requestTypeLabel = v => ((MDM.REQUEST_TYPES.find(t => t.value === v) || {}).label) || (v === 'store' ? 'E-store order' : v === 'bulk' ? 'Business bulk' : v === 'business' ? 'Business delivery' : v || 'Delivery');

  // ---- Low-level storage ----------------------------------------------------------------------------------------------
  const clone = typeof structuredClone === 'function' ? (v => structuredClone(v)) : (v => JSON.parse(JSON.stringify(v)));
  const cache = {};
  let settingsCache = null, metaCache = null;
  let tabId = null;
  function getTabId() { return tabId || (tabId = MDM.id('tab')); }
  let readyResolve; const ready = new Promise(r => { readyResolve = r; });
  let readyState = 'booting';
  let seedBuilder = null;

  function readRaw(key, fallback) { try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch (e) { return fallback; } }
  function writeRaw(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch (e) { throw new StoreError('quota', 'This browser is out of storage space for the demo.'); }
  }
  function readCol(col) {
    if (COLLECTIONS.indexOf(col) < 0) throw new StoreError('validation', 'Unknown collection: ' + col);
    if (!cache[col]) cache[col] = readRaw(PREFIX + col, []);
    return cache[col];
  }
  function writeCol(col, arr) {
    writeRaw(PREFIX + col, arr); cache[col] = arr;
    if (col !== 'positions') { const m = meta(); if (!m.dirty) { m.dirty = true; writeMeta(m); } }
  }
  function meta() { if (!metaCache) metaCache = readRaw(PREFIX + 'meta', { seededAt: 0, dirty: false, orderSeq: 1000, batchSeq: 1000, invoiceSeq: 1 }); return metaCache; }
  function writeMeta(m) { metaCache = m; writeRaw(PREFIX + 'meta', m); }
  function now() { return new Date().toISOString(); }

  // ---- Cross-tab propagation: exactly one transport ---------------------------------------------------------------------
  const subs = { '*': new Set() }; COLLECTIONS.forEach(c => { subs[c] = new Set(); }); subs.settings = new Set();
  const pending = new Map();
  let flushTimer = null;
  function schedule(collection, id, op, origin) {
    const p = pending.get(collection) || { ids: new Set(), ops: new Set(), origin };
    if (id) p.ids.add(id); p.ops.add(op); if (origin === 'remote') p.origin = 'remote';
    pending.set(collection, p);
    if (!flushTimer) flushTimer = setTimeout(flush, 0);
  }
  function flush() {
    flushTimer = null;
    const batch = [...pending.entries()]; pending.clear();
    batch.forEach(([collection, p]) => {
      const payload = { collection, id: p.ids.size === 1 ? [...p.ids][0] : null, ids: [...p.ids], op: p.ops.size === 1 ? [...p.ops][0] : 'update', origin: p.origin };
      (subs[collection] || new Set()).forEach(cb => { try { cb(payload); } catch (e) { /* subscriber errors never break the store */ } });
      subs['*'].forEach(cb => { try { cb(payload); } catch (e) { /* same */ } });
    });
  }
  let channel = null;
  function broadcast(msg) { if (channel) { try { channel.postMessage(Object.assign({ v: 1, tabId: getTabId() }, msg)); } catch (e) { /* channel closed */ } } }
  function onRemote(msg) {
    if (!msg || msg.tabId === getTabId()) return;
    if (msg.op === 'reset') { invalidateAll(); schedule('*', null, 'reset', 'remote'); COLLECTIONS.forEach(c => schedule(c, null, 'reset', 'remote')); schedule('settings', null, 'reset', 'remote'); return; }
    if (msg.collection === 'settings') { settingsCache = null; schedule('settings', null, 'update', 'remote'); return; }
    if (msg.collection) { cache[msg.collection] = undefined; schedule(msg.collection, msg.id, msg.op, 'remote'); }
  }
  function invalidateAll() { COLLECTIONS.forEach(c => { cache[c] = undefined; }); settingsCache = null; metaCache = null; }
  if ('BroadcastChannel' in window) {
    channel = new BroadcastChannel('mdm');
    channel.onmessage = e => onRemote(e.data);
  } else {
    window.addEventListener('storage', e => {
      if (e.key === null) { onRemote({ op: 'reset', tabId: null }); return; }
      if (!e.key || e.key.indexOf(PREFIX) !== 0) return;
      const col = e.key.slice(PREFIX.length);
      if (col === 'settings') onRemote({ collection: 'settings', op: 'update', tabId: null });
      else if (COLLECTIONS.indexOf(col) >= 0) onRemote({ collection: col, id: null, op: 'update', tabId: null });
    });
  }
  function wake() { if (readyState !== 'ready') return; invalidateAll(); schedule('*', null, 'refresh', 'remote'); COLLECTIONS.forEach(c => schedule(c, null, 'refresh', 'remote')); }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
  window.addEventListener('focus', wake);
  function notifyLocal(collection, id, op) { schedule(collection, id, op, 'local'); broadcast({ collection, id, op }); }

  // ---- Generic API -----------------------------------------------------------------------------------------------------
  function getPath(obj, path) { return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj); }
  function matches(doc, where) {
    if (!where) return true;
    return Object.keys(where).every(k => { const want = where[k], have = getPath(doc, k); return Array.isArray(want) ? want.indexOf(have) >= 0 : have === want; });
  }
  function sortBy(arr, order) {
    const desc = order[0] === '-', field = desc ? order.slice(1) : order;
    return arr.slice().sort((a, b) => { const x = a[field] || '', y = b[field] || ''; return x < y ? (desc ? 1 : -1) : x > y ? (desc ? -1 : 1) : 0; });
  }
  // The one filter for deleted orders (MDM.deleteRefusal above): a deleted order, and a bulk order whose packages are all deleted, is
  // left out of every read unless it is asked for. get(col, id, { deleted: true }) returns it too; list(col, { deleted: true }) lists
  // only the deleted ones, { deleted: 'all' } both. The methods below read orders through liveOrders() or orderOrThrow().
  const hiddenDoc = (col, d) => (col === 'orders' || col === 'batches') && !!d.deleted;
  const liveOrders = () => readCol('orders').filter(o => !o.deleted);
  function get(col, id, opts) { const doc = readCol(col).find(d => d.id === id); return doc && (!hiddenDoc(col, doc) || (opts && opts.deleted)) ? clone(doc) : null; }
  function list(col, q) {
    q = q || {};
    let arr = readCol(col).filter(d => (q.deleted === 'all' || hiddenDoc(col, d) === !!q.deleted) && matches(d, q.where));
    arr = sortBy(arr, q.order || '-createdAt');
    if (q.limit) arr = arr.slice(0, q.limit);
    return clone(arr);
  }
  function insert(col, doc) {
    const arr = readCol(col).slice();
    const d = clone(doc || {});
    const t = now();
    if (!d.id) d.id = MDM.id(ID_PREFIX[col] || 'doc');
    if (!d.createdAt) d.createdAt = t;
    d.updatedAt = t;
    if (col === 'orders' && !d.code) { const m = meta(); d.code = 'MDM-' + m.orderSeq; m.orderSeq += 1; writeMeta(m); }
    if (col === 'batches' && !d.code) { const m = meta(); d.code = 'BLK-' + (m.batchSeq || 1000); m.batchSeq = (m.batchSeq || 1000) + 1; writeMeta(m); }
    if (col === 'events' || col === 'notifications') { arr.push(d); const cap = col === 'events' ? EVENT_CAP : NOTIFY_CAP; while (arr.length > cap) arr.shift(); }
    else { const i = arr.findIndex(x => x.id === d.id); if (i >= 0) arr[i] = d; else arr.push(d); }
    writeCol(col, arr); notifyLocal(col, d.id, 'insert');
    return clone(d);
  }
  function update(col, id, patchOrFn) {
    cache[col] = undefined;
    const arr = readCol(col).slice();
    const i = arr.findIndex(x => x.id === id);
    if (i < 0) throw new StoreError('not_found', col + ' ' + id + ' not found');
    const current = arr[i];
    const patch = typeof patchOrFn === 'function' ? patchOrFn(clone(current)) : patchOrFn;
    const next = Object.assign({}, current, clone(patch || {}), { id: current.id, createdAt: current.createdAt, updatedAt: now() });
    arr[i] = next; writeCol(col, arr); notifyLocal(col, id, 'update');
    return clone(next);
  }
  function remove(col, id) { const arr = readCol(col).filter(x => x.id !== id); writeCol(col, arr); notifyLocal(col, id, 'remove'); }
  const SETTINGS_KEYS = ['rates', 'rules', 'sizeGuide', 'ops', 'banks', 'contact', 'terms', 'notice', 'invoiceDueDays', 'gstPercent', 'demo', 'notifications', 'hr', 'store'];
  function settings() { if (!settingsCache) { settingsCache = readRaw(PREFIX + 'settings', {}); applyPlaces(settingsCache); } return clone(settingsCache); }
  function deepMerge(a, b) {
    if (Array.isArray(b) || b === null || typeof b !== 'object') return clone(b);
    const out = Object.assign({}, a || {});
    Object.keys(b).forEach(k => { out[k] = (a && typeof a[k] === 'object' && !Array.isArray(a[k]) && b[k] && typeof b[k] === 'object' && !Array.isArray(b[k])) ? deepMerge(a[k], b[k]) : clone(b[k]); });
    return out;
  }
  function saveSettings(patch) {
    const cur = settings(); const next = Object.assign({}, cur);
    const keys = Object.keys(patch || {}).filter(k => SETTINGS_KEYS.indexOf(k) >= 0);
    keys.forEach(k => { next[k] = deepMerge(cur[k], patch[k]); });
    writeRaw(PREFIX + 'settings', next); settingsCache = next; applyPlaces(next);
    schedule('settings', null, 'update', 'local'); broadcast({ collection: 'settings', op: 'update' });
    audit('settings_changed', 'Settings updated: ' + keys.join(', '), (patch && patch.__by) || 'admin');
    return clone(next);
  }
  function subscribe(col, cb) { const set = subs[col]; if (!set) throw new StoreError('validation', 'Unknown collection: ' + col); set.add(cb); return () => set.delete(cb); }

  // ---- Seed / boot / reset / export ------------------------------------------------------------------------------------
  function writeSeed(seed) {
    const t = now();
    COLLECTIONS.forEach(c => { cache[c] = seed[c] || []; writeRaw(PREFIX + c, cache[c]); });
    settingsCache = seed.settings || {}; writeRaw(PREFIX + 'settings', settingsCache); applyPlaces(settingsCache);
    const codes = (seed.orders || []).map(o => Number(String(o.code || '').replace(/\D/g, ''))).filter(n => n > 0);
    const bcodes = (seed.batches || []).map(o => Number(String(o.code || '').replace(/\D/g, ''))).filter(n => n > 0);
    writeMeta({ seededAt: Date.now(), dirty: false, orderSeq: (codes.length ? Math.max.apply(null, codes) : 1000) + 1, batchSeq: (bcodes.length ? Math.max.apply(null, bcodes) : 1000) + 1, invoiceSeq: (seed.invoices || []).length + 1, seededISO: t, settingsRev: SETTINGS_REV });
    writeRaw('mdm:schema', MDM.SCHEMA);
  }
  // Settings that changed after a visitor's demo was seeded reach them on boot, without wiping their orders (meta.settingsRev).
  // Only figures still at the old demo value are replaced, so anything the office edited stays. Rev 1 (24/10/2026): the four real
  // bank accounts, business size ranges (rateTo; Medium 35 → 40, Large 60 → 55) and the business reply time. Rev 2 (26/10/2026): no
  // food in the bag size guide (the client does not shop groceries).
  const SETTINGS_REV = 2;
  const OLD_BAG_GUIDE = 'Fits in a carrier bag, under about 1 ft (30 cm): documents, food, small parcels';
  const OLD_DEMO_ACCOUNTS = ['7730 0000 12345', '9010 0000 67890'];
  const OLD_TIER_RATES = { small: 25, medium: 35, large: 60 };
  function upgradeSettings() {
    const m = meta();
    if ((m.settingsRev || 0) >= SETTINGS_REV) return;
    const s = readRaw(PREFIX + 'settings', null);
    if (s && typeof s === 'object') {
      const banks = Array.isArray(s.banks) ? s.banks : [];
      if (!banks.length || banks.every(b => b && OLD_DEMO_ACCOUNTS.indexOf(b.accountNo) >= 0)) s.banks = clone(MDM.DEFAULT_BANKS);
      if (s.rates && Array.isArray(s.rates.businessTiers)) {
        s.rates.businessTiers = s.rates.businessTiers.map(t => {
          const d = MDM.DEFAULT_BUSINESS_TIERS.find(x => x.value === t.value);
          if (!d) return t;
          const next = Object.assign({}, t);
          if (Number(next.rate) === OLD_TIER_RATES[t.value]) next.rate = d.rate;
          if (next.rateTo == null && Number(next.rate) === d.rate) next.rateTo = d.rateTo;
          return next;
        });
      }
      if (s.ops && s.ops.businessReplyText === 'within 1 working day') s.ops.businessReplyText = 'within 3 working hours';
      if (s.sizeGuide && s.sizeGuide.bag === OLD_BAG_GUIDE) s.sizeGuide.bag = 'Fits in a carrier bag, under about 1 ft (30 cm): documents, small parcels';
      writeRaw(PREFIX + 'settings', s); settingsCache = null;
    }
    writeMeta(Object.assign({}, m, { settingsRev: SETTINGS_REV }));
  }
  function clearAll() {
    // Sign-ins survive a reset; the portals check that the account, customer or employee still exists.
    const keep = ['mdm:session', 'mdm:business', 'mdm:me', 'mdm:staff', 'mdm:timeScale', 'mdm:theme'];
    const keys = []; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.indexOf('mdm:') === 0 && keep.indexOf(k) < 0) keys.push(k); }
    keys.forEach(k => localStorage.removeItem(k));
    invalidateAll();
  }
  function boot(buildSeed) {
    seedBuilder = buildSeed;
    const schema = readRaw('mdm:schema', null);
    const m = meta();
    if (schema !== MDM.SCHEMA || !m.seededAt) { clearAll(); writeSeed(buildSeed(new Date())); }
    else if (!m.dirty && Date.now() - m.seededAt > RESEED_AFTER_MS) { clearAll(); writeSeed(buildSeed(new Date())); }
    else upgradeSettings();
    try { settings(); } catch (e) { /* the office's place lists wait for the first read */ }
    readyState = 'ready'; readyResolve();
  }
  function reset() {
    if (!seedBuilder) throw new StoreError('validation', 'No seed available');
    clearAll(); writeSeed(seedBuilder(new Date()));
    schedule('*', null, 'reset', 'local'); COLLECTIONS.forEach(c => schedule(c, null, 'reset', 'local')); schedule('settings', null, 'reset', 'local');
    broadcast({ op: 'reset' });
  }
  function exportJSON(opts) {
    const cols = {}; COLLECTIONS.forEach(c => { if (c === 'files' && !(opts && opts.includeFiles)) return; cols[c] = readCol(c); });
    return JSON.stringify({ schema: MDM.SCHEMA, exportedAt: now(), settings: settings(), meta: meta(), collections: cols }, null, 2);
  }
  function importJSON(text) {
    let data; try { data = JSON.parse(text); } catch (e) { throw new StoreError('schema', 'Not valid JSON'); }
    if (!data || data.schema !== MDM.SCHEMA || !data.collections) throw new StoreError('schema', 'This file is not a Mr. Delivery Man export');
    COLLECTIONS.forEach(c => { if (data.collections[c]) { cache[c] = data.collections[c]; writeRaw(PREFIX + c, cache[c]); } });
    if (data.settings) { settingsCache = data.settings; writeRaw(PREFIX + 'settings', settingsCache); applyPlaces(settingsCache); }
    if (data.meta) writeMeta(Object.assign({}, meta(), data.meta, { dirty: true }));
    schedule('*', null, 'reset', 'local'); COLLECTIONS.forEach(c => schedule(c, null, 'reset', 'local')); schedule('settings', null, 'reset', 'local');
    broadcast({ op: 'reset' });
  }

  // ---- Audit, events and notifications ----------------------------------------------------------------------------------
  function normPhone(raw) {
    if (MDM.ui && MDM.ui.phone) return MDM.ui.phone.normalize(raw);
    const d = String(raw || '').replace(/\D/g, ''); const s = d.length > 7 && d.indexOf('960') === 0 ? d.slice(3) : d;
    return /^[3679]\d{6}$/.test(s) ? s : (d.length >= 8 && d.length <= 15 ? '+' + d : null);
  }
  const fmt = n => (MDM.pricing ? MDM.pricing.format(n) : 'MVR ' + n);
  function byName(by) {
    if (!by || by === 'system') return 'System';
    if (by === 'customer') return 'Customer';
    if (by === 'admin') return 'Admin';
    const m = /^(driver|staff|business|operator):(.+)$/.exec(by);
    if (m) {
      if (m[1] === 'driver') { const d = readCol('drivers').find(x => x.id === m[2]); return d ? d.name + ' (driver)' : 'Driver'; }
      if (m[1] === 'staff' || m[1] === 'operator') { const s = readCol('staff').find(x => x.id === m[2] || x.username === m[2]); return s ? s.name : 'Staff'; }
      if (m[1] === 'business') { const a = readCol('business_accounts').find(x => x.id === m[2]); return a ? a.name : 'Business'; }
    }
    return by;
  }
  MDM.byName = byName;
  // Audit entries that are not tied to one order (settings, HR, products, zones) go straight into the events log.
  function audit(type, label, by, extra) { insert('events', Object.assign({ orderId: null, code: null, at: now() }, extra || {}, { type, label, by: by || 'system', visibility: 'internal' })); }
  // deleted: true for the two methods that work on a deleted order (deleteOrder, restoreOrder). Every other method refuses one, so
  // a drawer left open, a driver's phone or a customer's tracking page cannot change an order that was deleted meanwhile.
  function orderOrThrow(id, deleted) { const o = readCol('orders').find(x => x.id === id); if (!o || (o.deleted && !deleted)) throw new StoreError('not_found', o ? o.code + ' was deleted' : 'Order not found'); return clone(o); }
  // The stored bulk order, to read from only. One whose packages were all deleted is refused the same way.
  function batchOrThrow(id) { const b = readCol('batches').find(x => x.id === id); if (!b || b.deleted) throw new StoreError('not_found', b ? b.code + ' was deleted' : 'Batch not found'); return b; }
  function makeEvent(type, label, by, visibility, meta_) { return { id: MDM.id('evt'), at: now(), type, label, by: by || 'system', visibility: visibility || 'internal', meta: meta_ || null }; }
  function pushEvent(order, ev) {
    order.events = (order.events || []).concat([ev]);
    insert('events', { id: ev.id, orderId: order.id, code: order.code, at: ev.at, type: ev.type, label: ev.label, by: ev.by, visibility: ev.visibility });
    if (NOTIFY[ev.type] && ev.visibility !== 'internal') notify(order, ev);
  }
  function notify(order, ev) {
    const s = settings(); const cfg = s.notifications || {};
    if (cfg.enabled === false) return;
    const c = order.customer || {};
    const channel = cfg.channel === 'customer' || !cfg.channel ? (c.notify || 'sms') : cfg.channel;
    const message = 'Mr. Delivery Man: ' + order.code + ' ' + NOTIFY[ev.type].toLowerCase() + '. ' + ev.label;
    insert('notifications', { orderId: order.id, code: order.code, to: c.phone || '', name: c.name || '', channel, event: ev.type, title: NOTIFY[ev.type], message, status: 'sent', at: ev.at });
    notifyEmail(order, ev, cfg);
  }
  // Emails to the customer (client, 05/11/2026, in place of automatic WhatsApp messages): order confirmed, collected, delivered and
  // payment due, each one on or off in Settings (notifications.emails; all on when not set). Bulk packages send none (the business
  // follows them in its portal), except orders our own team booked together on the office's order form (16/11/2026): they are a bulk
  // order for the collection only, the business typed none of it, and it got these emails for the same orders before they were one.
  // On the live service the row is 'queued' and the API sends it (api/store.js), then marks it sent.
  MDM.OFFICE_SOURCES = ['phone', 'whatsapp', 'viber', 'walkin'];
  const bulkSilent = order => !!order.batchId && MDM.OFFICE_SOURCES.indexOf(order.source) < 0;
  MDM.EMAIL_UPDATES = [
    { value: 'confirmed', label: 'Order confirmed', subject: 'is confirmed' }, { value: 'collected', label: 'Collected', subject: 'is collected' },
    { value: 'delivered', label: 'Delivered', subject: 'is delivered' }, { value: 'payment_due', label: 'Payment due', subject: ': payment due' },
    { value: 'failed', label: 'Delivery problem', subject: ': delivery problem' },
  ];
  // Updates that may go out more than once for an order: each payment request, each failed attempt.
  const EMAIL_REPEATS = ['payment_due', 'failed'];
  MDM.emailUpdateOf = function (order, ev) {
    if (ev.type === 'price_confirmed' || ev.type === 'confirmed' || (ev.type === 'created' && order.status === 'confirmed')) return 'confirmed';
    if (ev.type === 'collected' || ev.type === 'delivered') return ev.type;
    if (ev.type === 'payment_requested' || ev.type === 'invoice_updated') return 'payment_due';
    if (ev.type === 'failed') return 'failed';
    return null;
  };
  function notifyEmail(order, ev, cfg) {
    const kind = MDM.emailUpdateOf(order, ev);
    const email = String(((order.customer || {}).email) || '').trim().toLowerCase();
    if (!kind || bulkSilent(order) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
    // A business's amounts come due one delivery after another: it is not emailed for each (it sees them in its portal and on the invoice).
    if (kind === 'payment_due' && (order.payment || {}).method === 'invoice') return;
    if ((cfg.channels || {}).email === false || (cfg.emails || {})[kind] === false) return;
    // One email per update: a price confirmed on an order that also turns confirmed is one "confirmed" email.
    if (readCol('notifications').some(n => n.orderId === order.id && n.channel === 'email' && n.update === kind && (EMAIL_REPEATS.indexOf(kind) < 0 || n.at === ev.at))) return;
    const u = MDM.EMAIL_UPDATES.find(x => x.value === kind);
    insert('notifications', { orderId: order.id, code: order.code, to: email, name: (order.customer || {}).name || '', channel: 'email', event: ev.type, update: kind,
      title: 'Your order ' + order.code + ' ' + u.subject, message: ev.label, status: window.MDM_SERVER ? 'queued' : 'sent', at: ev.at });
  }
  // notifyStaff: operational messages for the driver, the operations desk or the business (not the end customer). In production these
  // become push notifications in the driver and office apps; here they are rows in the same notifications log with an audience.
  function notifyStaff(order, audience, title, message) {
    let to = '', name = '';
    if (audience === 'driver') { const d = readCol('drivers').find(x => x.id === order.driverId); if (!d) return; to = d.phone; name = d.name; }
    else if (audience === 'business') { const a = readCol('business_accounts').find(x => x.id === order.accountId); if (!a) return; to = a.phone; name = a.name; }
    else { to = 'operations'; name = 'Operations'; }
    insert('notifications', { orderId: order.id, code: order.code, to, name, audience, channel: 'app', event: 'staff_' + audience, title, message: order.code + ': ' + message, status: 'sent', at: now() });
  }
  function save(order) { return update('orders', order.id, order); }
  function setStatus(o, next, type, label, by, visibility, meta_) {
    if (!MDM.STATUS[next]) throw new StoreError('validation', 'Unknown status ' + next);
    if (o.status !== next && (MDM.ALLOWED[o.status] || []).indexOf(next) < 0) throw new StoreError('transition', 'Cannot go from ' + MDM.STATUS[o.status].label + ' to ' + MDM.STATUS[next].label);
    const from = o.status;
    o.status = next;
    o.statusHistory = (o.statusHistory || []).concat([{ at: now(), from, to: next, by: by || 'system' }]);
    pushEvent(o, makeEvent(type || next, label || MDM.STATUS[next].customer, by, visibility || 'public', meta_));
  }

  function addEvent(orderId, ev) { const o = orderOrThrow(orderId); pushEvent(o, makeEvent(ev.type, ev.label, ev.by, ev.visibility, ev.meta)); return save(o); }
  function transition(orderId, next, opts) { opts = opts || {}; const o = orderOrThrow(orderId); setStatus(o, next, opts.type, opts.label, opts.by, opts.visibility, opts.meta); return save(o); }
  function addNote(orderId, n) {
    const o = orderOrThrow(orderId);
    o.notes = (o.notes || []).concat([{ id: MDM.id('note'), at: now(), text: n.text, by: n.by || 'admin' }]);
    pushEvent(o, makeEvent('note', 'Operator remark: ' + n.text, n.by, 'internal'));
    return save(o);
  }
  function recalc(o) { const s = settings(); return MDM.pricing && MDM.pricing.recalc ? MDM.pricing.recalc(o, s) : o; }
  // A price corrected after delivery (client, 28/10/2026: a driver chose the wrong category): the invoice already sent shows the new
  // total, so the customer's timeline says so. Weekly business invoices (payment method 'invoice') are not touched here.
  function invoiceFollows(o, before, by) {
    if (o.status === 'delivered' && o.totals.total !== before && o.payment && o.payment.method !== 'invoice' && ['requested', 'received'].indexOf(o.payment.status) >= 0)
      pushEvent(o, makeEvent('invoice_updated', 'Invoice updated: ' + fmt(o.totals.total), by, 'public'));
  }
  function priceHistory(o, from, to, note, by) { o.pricing = o.pricing || { status: 'estimated', history: [] }; o.pricing.history = (o.pricing.history || []).concat([{ at: now(), by: by || 'admin', from, to, note: note || '' }]); }

  // ---- Pricing: estimates, confirmation and manual adjustments (requirements §3 step 4, §15) -----------------------------
  function addAdjustment(orderId, a) {
    const o = orderOrThrow(orderId);
    const preset = MDM.ADJUSTMENT_PRESETS.find(p => p.value === a.preset) || { value: 'other', label: a.label || 'Adjustment' };
    const label = a.label || preset.label;
    const adj = { id: MDM.id('adj'), preset: preset.value, label, amount: Math.round(Number(a.amount) || 0), at: now(), by: a.by || 'admin', remarks: a.remarks || '' };
    o.fees = o.fees || { cargo: 0, airport: 0, shopping: 0, adjustments: [] };
    const before = o.totals ? o.totals.total : 0;
    o.fees.adjustments = (o.fees.adjustments || []).concat([adj]);
    recalc(o);
    priceHistory(o, before, o.totals.total, label + (a.remarks ? ': ' + a.remarks : ''), a.by);
    const visible = o.pricing && o.pricing.status === 'confirmed';
    pushEvent(o, makeEvent('adjustment', (visible ? 'Price updated: ' : 'Adjustment: ') + label + ' ' + fmt(adj.amount), a.by, visible ? 'public' : 'internal', { adjustmentId: adj.id }));
    invoiceFollows(o, before, a.by);
    return save(o);
  }
  // shopsOf(o) → [{ key, shop }]: the shops on an order, 'main' for the Shop & Deliver shop, then each shop stop by its collection id.
  function shopsOf(o) {
    const main = o.service === 'shop' ? (o.packages || []).find(p => p.shop) : null;
    return (main ? [{ key: 'main', shop: main.shop }] : []).concat((o.extraCollections || []).filter(c => c.kind === 'shop' && c.shop).map(c => ({ key: c.id, shop: c.shop })));
  }
  MDM.orderShops = shopsOf;
  // confirmPrice: the operator finalises the price after reviewing the package photo (or the driver's proof of collection).
  // Shopping (round 4, 26/10/2026): the customer sends a list without a budget and our team calls to agree the items and their cost
  // before buying. q.itemCosts { main | <collection id>: MVR } records that cost on each shop (shop.budget: what we spend; the receipt
  // replaces it later), the shopping fee follows it, and q.delivery (or q.total, the whole price) sets the rest.
  //
  // The price as an item table (client, 12/11/2026 evening: "editable and add row style"): q.items { packages: { packageId: MVR },
  // rows: [{ id, preset, description, qty, rate }] } is the whole table as the office left it. Each package's difference from its
  // listed price goes into one confirmation (its split, which MDM.pricing.packageAmounts reads back into the package rows). rows are
  // the other lines: one with an id is a row already on the order (changed when its figures differ, taken off when it is missing
  // from the list), one without is new. Rows that come from Charges (a billed naalu or packing charge) are left as they are, and so
  // is a row the table never showed (items.known lists the ones it did: a colleague may add a row while the table is open).
  function setPriceItems(o, items, q) {
    const P = MDM.pricing, by = q.by || 'admin', whole = v => Math.round(Number(v) || 0), notes = [];
    const shown = P.packageAmounts(o);
    let adjs = (o.fees.adjustments || []).slice();
    if (Array.isArray(items.rows)) {
      const rowIn = r => {
        const preset = MDM.ADJUSTMENT_PRESETS.some(p => p.value === r.preset && p.value !== 'quote') ? r.preset : 'other';
        const qty = Math.max(1, whole(r.qty) || 1), rate = whole(r.rate);
        return { preset, description: String(r.description || '').trim(), qty, rate: preset === 'discount' && rate > 0 ? -rate : rate };
      };
      const fields = f => {
        const listed = MDM.ADJUSTMENT_PRESETS.find(p => p.value === f.preset).label;
        return { preset: f.preset, label: f.preset === 'other' ? (f.description || 'Other') : listed, description: f.preset === 'other' ? '' : f.description, qty: f.qty, rate: f.rate, amount: f.qty * f.rate };
      };
      const byId = {}; items.rows.forEach(r => { if (r && r.id) byId[r.id] = r; });
      adjs = adjs.map(a => {
        if (a.chargeId || shown.folded[a.id]) return a;
        if (!byId[a.id]) { if (Array.isArray(items.known) && items.known.indexOf(a.id) < 0) return a; notes.push('removed ' + a.label + ' ' + fmt(a.amount)); return null; }
        const was = P.rowForm(a), f = rowIn(byId[a.id]);
        const same = was.preset === f.preset && was.description === f.description && was.qty === f.qty && was.rate === f.rate;
        // An older confirmation the packages could not take was a row in the table: it stays that row, whatever the packages now cost.
        const loose = a.preset === 'quote' || (a.confirm && a.preset !== 'vehicle');
        if (same && !loose) return a;
        const next = Object.assign({}, a, same ? { preset: was.preset } : fields(f), same ? null : { editedAt: now(), editedBy: by });
        delete next.confirm; delete next.split;
        if (!same) notes.push(next.amount === a.amount ? 'changed ' + next.label : next.label + ' ' + fmt(a.amount) + ' to ' + fmt(next.amount));
        return next;
      }).filter(Boolean);
      items.rows.filter(r => r && !r.id).forEach(r => {
        const f = rowIn(r); if (!f.rate) return;
        const adj = Object.assign({ id: MDM.id('adj') }, fields(f), { at: now(), by, remarks: '' });
        adjs.push(adj); notes.push('added ' + adj.label + ' ' + fmt(adj.amount));
      });
      const vehicle = adjs.some(a => a.preset === 'vehicle');
      if (vehicle || o.vehicleCharged) o.vehicleCharged = vehicle;
    }
    const want = (o.packages || []).map((p, i) => { const v = (items.packages || {})[p.id]; return v == null || v === '' ? shown.amounts[i] : Math.max(0, whole(v)); });
    if (want.some((v, i) => v !== shown.amounts[i])) {
      const split = {}, moved = {}; let diff = 0;
      o.packages.forEach((p, i) => {
        const d = want[i] - whole(p.price && p.price.lineTotal);
        if (d) { split[p.id] = d; diff += d; }
        if (want[i] !== shown.amounts[i]) { const k = fmt(shown.amounts[i]) + ' to ' + fmt(want[i]); moved[k] = (moved[k] || 0) + 1; }
      });
      adjs = adjs.filter(a => !shown.folded[a.id]);
      if (Object.keys(split).length) adjs.push({ id: MDM.id('adj'), preset: 'quote', label: 'Price confirmation', amount: diff, at: now(), by, remarks: q.remarks || '', confirm: true, split });
      Object.keys(moved).forEach(k => notes.unshift((moved[k] > 1 ? moved[k] + ' packages ' : 'package ') + k + (moved[k] > 1 ? ' each' : '')));
    }
    o.fees.adjustments = adjs;
    recalc(o);
    return notes.join('; ');
  }
  // More receipts at a shop (client, 14/11/2026: "additional shopping item receipt can add to the total?"). items.receipts
  // [{ id, shop: 'main' | <collection id>, amount, note, photoId }] is every additional receipt as the price table left it: one with
  // an id is already on the order (changed when it differs, taken off when it is missing and the table had shown it, which
  // items.knownReceipts says), one without is new. Only a shop whose first receipt is in takes more. They are kept on the shop
  // (shop.extraReceipts) and count as items bought, so the shopping fee follows them (MDM.pricing.recalc).
  function setExtraReceipts(o, items, by) {
    const whole = v => Math.round(Number(v) || 0), notes = [];
    const known = Array.isArray(items.knownReceipts) ? items.knownReceipts : null;
    shopsOf(o).forEach(x => {
      const at = ' at ' + MDM.shopName(x.shop), mine = items.receipts.filter(r => r && (r.shop || 'main') === x.key);
      const byId = {}; mine.forEach(r => { if (r.id) byId[r.id] = r; });
      const next = (x.shop.extraReceipts || []).map(r => {
        const w = byId[r.id];
        if (!w) { if (known && known.indexOf(r.id) < 0) return r; notes.push('removed receipt ' + fmt(r.amount) + at); return null; }
        const amount = whole(w.amount), note = String(w.note || '').trim(), photoId = w.photoId || r.photoId || null;
        if (!(amount > 0)) { notes.push('removed receipt ' + fmt(r.amount) + at); return null; }
        if (amount === r.amount && note === (r.note || '') && photoId === (r.photoId || null)) return r;
        if (amount !== r.amount) notes.push('receipt' + at + ' ' + fmt(r.amount) + ' to ' + fmt(amount));
        return Object.assign({}, r, { amount, note, photoId, editedAt: now(), editedBy: by });
      }).filter(Boolean);
      if (x.shop.receiptTotal > 0) mine.filter(r => !r.id).forEach(r => {
        const amount = whole(r.amount); if (!(amount > 0)) return;
        next.push({ id: MDM.id('rcp'), amount, note: String(r.note || '').trim(), photoId: r.photoId || null, at: now(), by });
        notes.push('added receipt ' + fmt(amount) + at);
      });
      if (next.length || (x.shop.extraReceipts || []).length) x.shop.extraReceipts = next;
    });
    recalc(o);
    return notes;
  }
  function confirmPrice(orderId, q) {
    const o = orderOrThrow(orderId);
    const before = o.totals.total;
    if (q.itemCosts) {
      shopsOf(o).forEach(x => { const v = q.itemCosts[x.key]; if (v != null && v !== '') x.shop.budget = Math.max(0, Math.round(Number(v) || 0)); });
      recalc(o);
    }
    o.fees = o.fees || { cargo: 0, airport: 0, shopping: 0, adjustments: [] };
    let rowNotes = '';
    const receiptNotes = q.items && Array.isArray(q.items.receipts) ? setExtraReceipts(o, q.items, q.by || 'admin') : [];
    if (q.items) rowNotes = receiptNotes.concat(setPriceItems(o, q.items, q) || []).filter(Boolean).join('; ');
    else {
      const now0 = o.totals.total, shopping = (o.totals.budget || 0) + ((o.fees && o.fees.shopping) || 0);
      const total = q.delivery != null && q.delivery !== '' ? Math.round(Number(q.delivery)) + shopping : q.total == null || q.total === '' ? now0 : Math.round(Number(q.total));
      if (total !== now0) {
        o.fees.adjustments = (o.fees.adjustments || []).concat([{ id: MDM.id('adj'), preset: q.preset || 'quote', label: q.label || 'Price confirmation', amount: total - now0, at: now(), by: q.by || 'admin', remarks: q.remarks || '', confirm: true }]);
        recalc(o);
      }
    }
    const fromProof = MDM.priceToFinalise(o);
    priceHistory(o, before, o.totals.total, 'Final price confirmed' + (fromProof ? ' from the proof of collection' : '') + (q.remarks ? ': ' + q.remarks : '') + (rowNotes ? ' (' + rowNotes + ')' : ''), q.by);
    o.pricing = Object.assign({}, o.pricing, { status: 'confirmed', confirmedAt: now(), confirmedBy: q.by || 'admin', remarks: q.remarks || '' });
    o.totals.quoteRequired = false;
    pushEvent(o, makeEvent('price_confirmed', 'Price confirmed: ' + fmt(o.totals.total) + (q.remarks ? ' (' + q.remarks + ')' : ''), q.by, 'public'));
    if (o.status === 'requested') setStatus(o, 'confirmed', 'confirmed', 'Order confirmed', q.by);
    // Delivered before the price was set (price after collection): the invoice that waited for it goes out now.
    if (o.status === 'delivered' && o.payment.status === 'pending') requestPaymentOn(o, q.by, false);
    // A slip the customer already sent stays to verify: a corrected price does not ask them to pay again.
    else if ((q.requestPayment || o.payment.upfrontRequired) && ['received', 'paid', 'refunded'].indexOf(o.payment.status) < 0) requestPaymentOn(o, q.by, o.status !== 'delivered');
    else invoiceFollows(o, before, q.by);
    // A shopping order paid upfront and already delivered (a receipt added afterwards): what is left to refund or to collect follows
    // the new total, unless the office already settled a balance by hand.
    if (o.status === 'delivered' && o.totals.total !== before && o.settlement && (o.settlement.status !== 'settled' || !o.settlement.balance)) settleShop(o);
    return save(o);
  }

  // ---- Payments (requirements §4) ---------------------------------------------------------------------------------------
  function invoiceNo(o) { return 'INV-' + o.code.replace('MDM-', ''); }
  function requestPaymentOn(o, by, upfront) {
    if (o.payment.method === 'invoice') {
      // A business delivery, done: its charges are final and the amount is due on the next 14th or 28th (the business may pay sooner).
      if (o.payment.status !== 'invoiced' || !MDM.completedAt(o)) return;
      const dueAt = MDM.dueDate(now());
      o.payment = Object.assign({}, o.payment, { status: 'requested', requestedAt: now(), requestedBy: by || 'admin', dueAt, rejectReason: null });
      pushEvent(o, makeEvent('payment_requested', 'Charges finalised: ' + fmt(o.totals.total) + ', due ' + MDM.dayMonth(dueAt), by, 'public'));
      return;
    }
    o.payment = Object.assign({}, o.payment, { status: 'requested', requestedAt: now(), requestedBy: by || 'admin', invoiceNo: o.payment.invoiceNo || invoiceNo(o), upfront: !!upfront, rejectReason: null });
    pushEvent(o, makeEvent('payment_requested', (upfront ? 'Payment requested before delivery: ' : 'Invoice issued: ') + fmt(o.totals.total), by, 'public'));
  }
  function requestPayment(orderId, p) { const o = orderOrThrow(orderId); requestPaymentOn(o, p && p.by, p && p.upfront); return save(o); }
  // submitPayment: the customer uploads a transfer slip; allowed once the order is confirmed (upfront) or after delivery (invoice).
  function submitPayment(orderId, p) {
    const o = orderOrThrow(orderId);
    if (['paid', 'refunded', 'invoiced'].indexOf(o.payment.status) >= 0) throw new StoreError('validation', 'This order is already settled');
    o.payment = Object.assign({}, o.payment, { status: 'received', bank: p.bank || '', payerName: p.payerName || '', paidAmount: p.paidAmount != null ? Math.round(Number(p.paidAmount)) : o.totals.total, reference: p.reference || '', slip: p.slip || o.payment.slip || null, submittedAt: now(), invoiceNo: o.payment.invoiceNo || invoiceNo(o), rejectReason: null });
    pushEvent(o, makeEvent('payment_submitted', 'Transfer slip received, we are checking it', p.by || 'customer', 'public'));
    return save(o);
  }
  function verifyPayment(orderId, p) {
    const o = orderOrThrow(orderId);
    o.payment = Object.assign({}, o.payment, { status: 'paid', verifiedAt: now(), verifiedBy: p && p.by || 'admin', paidAt: now(), rejectReason: null });
    if (o.payment.paidAmount == null) o.payment.paidAmount = o.totals.total;
    pushEvent(o, makeEvent('payment_verified', 'Payment verified, thank you', p && p.by, 'public'));
    return save(o);
  }
  function markPaid(orderId, p) {
    const o = orderOrThrow(orderId);
    // A business order stays a business order when it is paid (method 'invoice'); how the money came is kept beside it.
    const account = o.payment.method === 'invoice';
    o.payment = Object.assign({}, o.payment, { status: 'paid', method: account ? 'invoice' : p.method || o.payment.method, verifiedAt: now(), verifiedBy: p.by || 'admin', paidAt: now(), note: p.note || '', paidAmount: o.payment.paidAmount != null ? o.payment.paidAmount : o.totals.total, invoiceNo: o.payment.invoiceNo || invoiceNo(o) }, account && p.method ? { paidVia: p.method } : {},
      // "Paid from" as a customer chooses it with the slip (client, 30/11/2026: one format for both): a bank id of settings.banks, or
      // 'other'. Cash has none (a bank left from a slip that was rejected goes).
      p.method === 'cash' ? { bank: '' } : p.bank ? { bank: String(p.bank) } : {});
    pushEvent(o, makeEvent('payment_verified', 'Payment received' + (p.note ? ' (' + p.note + ')' : ''), p.by, 'public'));
    return save(o);
  }
  function rejectPayment(orderId, p) {
    const o = orderOrThrow(orderId);
    o.payment = Object.assign({}, o.payment, { status: 'requested', rejectReason: p.reason || '', rejectedAt: now() });
    pushEvent(o, makeEvent('payment_rejected', "We couldn't match your transfer: " + (p.reason || ''), p.by, 'public'));
    return save(o);
  }
  function recordRefund(orderId, r) {
    const o = orderOrThrow(orderId);
    o.payment = Object.assign({}, o.payment, { status: 'refunded', refund: { amount: Math.round(Number(r.amount) || 0), toBank: r.toBank || '', toAccount: r.toAccount || '', reference: r.reference || '', at: now(), by: r.by || 'admin' } });
    pushEvent(o, makeEvent('refund', 'Refund sent ' + fmt(o.payment.refund.amount), r.by, 'public'));
    return save(o);
  }
  function markSettled(orderId, s) {
    const o = orderOrThrow(orderId);
    o.settlement = Object.assign({}, o.settlement || {}, { status: 'settled', settledAt: now(), reference: s.reference || '' });
    pushEvent(o, makeEvent('settled', 'Shopping balance settled' + (s.reference ? ' (' + s.reference + ')' : ''), s.by, 'public'));
    return save(o);
  }

  // ---- Cancellation and changes (requirements §9) -----------------------------------------------------------------------
  // cancelOn: the office cancels (directly, on a customer's request or after a failure). Once something is collected the driver holds
  // the package, so it becomes a return to the sender the same way a business cancellation does (§5.5).
  function cancelOn(o, reason, by) {
    if ((MDM.ALLOWED[o.status] || []).indexOf('cancelled') < 0) throw new StoreError('transition', 'This order can no longer be cancelled');
    const prev = o.status;
    const withUs = ((o.route && o.route.stops) || []).some(x => x.type === 'pickup' && x.status === 'done');
    o.cancelReason = reason || ''; o.cancelledBy = by || 'admin'; o.cancelledAt = now();
    o.cancellation = Object.assign({}, o.cancellation, { previousStatus: prev, actionRequired: withUs ? 'return_to_sender' : 'none', returnStatus: withUs ? 'pending' : null });
    if (o.cod && o.cod.status === 'pending') o.cod = Object.assign({}, o.cod, { status: 'not_collected', note: 'Order cancelled' });
    setStatus(o, 'cancelled', 'cancelled', (by === 'customer' ? 'Cancelled at your request' : 'Order cancelled') + (reason ? ': ' + reason : ''), by, 'public', { previousStatus: prev });
    if (o.driverId) notifyStaff(o, 'driver', 'Order cancelled', withUs ? (prev === 'out_for_delivery' ? 'out for delivery: do not deliver, bring it back to the sender' : 'already collected: return it to the sender') : 'not collected yet: skip this collection');
    if (o.driverId && !withUs) releaseDriverIfIdle(o.driverId, o.id);
  }
  function cancel(orderId, p) { const o = orderOrThrow(orderId); cancelOn(o, p.reason, p.by); return save(o); }
  function requestCancel(orderId, p) {
    const o = orderOrThrow(orderId);
    if (MDM.CANCELLABLE.indexOf(o.status) < 0) throw new StoreError('transition', 'The package is already collected, please contact us');
    o.cancellation = { status: 'requested', reason: p.reason || '', requestedAt: now(), requestedBy: p.by || 'customer', decidedAt: null, decidedBy: null, remarks: '' };
    pushEvent(o, makeEvent('cancel_requested', 'Cancellation requested' + (p.reason ? ': ' + p.reason : ''), p.by || 'customer', 'public'));
    return save(o);
  }
  function decideCancel(orderId, p) {
    const o = orderOrThrow(orderId);
    if (!o.cancellation || o.cancellation.status !== 'requested') throw new StoreError('validation', 'No cancellation request to decide');
    o.cancellation = Object.assign({}, o.cancellation, { status: p.approve ? 'approved' : 'rejected', decidedAt: now(), decidedBy: p.by || 'admin', remarks: p.remarks || '' });
    if (p.approve) cancelOn(o, o.cancellation.reason || p.remarks, p.by);
    else pushEvent(o, makeEvent('cancel_rejected', 'Cancellation declined' + (p.remarks ? ': ' + p.remarks : ''), p.by, 'public'));
    return save(o);
  }
  // deleteOrder(orderId, { reason, by }): for an order recorded by mistake, as a test or twice (MDM.deleteRefusal says which may go).
  // The customer is not told; the driver it was given to is, and so is the driver sent to collect a bulk package. The last package of a
  // bulk order takes the bulk order with it. Deleting a deleted order changes nothing.
  const toldDriver = o => o.driverId || (o.status === 'confirmed' && o.collectorId) || null;
  function deleteOrder(orderId, p) {
    p = p || {};
    const o = orderOrThrow(orderId, true);
    if (o.deleted) return o;
    const why = MDM.deleteRefusal(o);
    if (why) throw new StoreError('transition', why);
    const by = p.by || 'admin', reason = String(p.reason || '').trim(), driverId = toldDriver(o);
    if (!reason) throw new StoreError('validation', 'Say why the order is deleted');
    o.deleted = { at: now(), by };
    pushEvent(o, makeEvent('order_deleted', 'Order deleted: ' + reason, by, 'internal', { reason }));
    if (driverId) notifyStaff(Object.assign({}, o, { driverId }), 'driver', 'Order deleted', 'deleted by the office: do not collect it');
    const saved = save(o);
    if (o.driverId) releaseDriverIfIdle(o.driverId, o.id);
    const batch = o.batchId ? readCol('batches').find(x => x.id === o.batchId) : null;
    if (batch && !batch.deleted && !liveOrders().some(k => k.batchId === batch.id)) update('batches', batch.id, { deleted: { at: saved.deleted.at, by } });
    return saved;
  }
  // restoreOrder(orderId, { by }): back on every list as it was, with its history. Restoring an order that is not deleted changes nothing.
  function restoreOrder(orderId, p) {
    p = p || {};
    const o = orderOrThrow(orderId, true), by = p.by || 'admin';
    if (!o.deleted) return o;
    const batch = o.batchId ? readCol('batches').find(x => x.id === o.batchId) : null;
    o.deleted = null;   // not `delete o.deleted`: update() merges, so a key that is missing would keep the stored mark
    // A bulk package still to collect goes to whoever collects its bulk order now (the collector may have changed meanwhile).
    if (batch && o.status === 'confirmed') o.collectorId = batch.collectorId || null;
    pushEvent(o, makeEvent('order_restored', 'Order restored', by, 'internal'));
    const driverId = toldDriver(o);
    if (driverId) notifyStaff(Object.assign({}, o, { driverId }), 'driver', 'Order restored', 'restored by the office: it is back on your list');
    if (batch && batch.deleted) update('batches', batch.id, { deleted: null });
    // A driver released when it was deleted on the way is on the road again.
    const d = o.driverId && ['on_the_way', 'arrived'].indexOf(o.status) >= 0 ? readCol('drivers').find(x => x.id === o.driverId) : null;
    if (d && d.status === 'online') update('drivers', d.id, { status: 'on_route' });
    return save(o);
  }
  // modifyOrder: operator edits with a field-by-field change history. A corrected collection contact, receiver or home address also
  // reaches the packages (label, pricing), the boat contact or cargo consignee, and the driver's stops that are still to do. A package or
  // stop that had its own person or address (a multi-drop order) keeps it.
  function modifyOrder(orderId, patch, by) {
    const o = orderOrThrow(orderId);
    const d0 = Object.assign({}, o.delivery), c0 = Object.assign({}, o.collection);
    const changes = [];
    const walk = (target, src, path) => Object.keys(src).forEach(k => {
      const v = src[k], p = path ? path + '.' + k : k;
      if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object') walk(target[k], v, p);
      else if (JSON.stringify(target[k]) !== JSON.stringify(v)) { changes.push({ at: now(), by: by || 'admin', field: p, from: target[k] == null ? '' : target[k], to: v }); target[k] = v; }
    });
    walk(o, patch, '');
    if (!changes.length) return clone(o);
    const d = o.delivery || {}, c = o.collection || {};
    const person = (name, phone) => ({ name: name || '', phone: phone || '' });
    const samePhone = (a, b) => (normPhone(a) || String(a || '')) === (normPhone(b) || String(b || ''));
    const differs = (a, b) => a.name !== b.name || !samePhone(a.phone, b.phone);
    // A package or stop person "was" the old one when every part it has matches (a Pikpost locker has a name and no phone).
    const was = (x, prev) => !x || ((!x.name || String(x.name) === prev.name) && (!x.phone || samePhone(x.phone, prev.phone)));
    const recvFrom = person(d0.recipientName, d0.recipientPhone), recv = person(d.recipientName, d.recipientPhone);
    const colFrom = person(c0.contactName, c0.contactPhone), col = person(c.contactName, c.contactPhone);
    const recvChanged = differs(recv, recvFrom), colChanged = differs(col, colFrom);
    const moved = (a, b) => ['address', 'zone', 'landmark'].some(k => String(a[k] || '') !== String(b[k] || ''));
    const home = !d.method || d.method === 'home';
    const homeMoved = home && moved(d, d0), colMoved = moved(c, c0);
    const derived = (field, from, to) => changes.push({ at: now(), by: by || 'admin', field, from: from == null ? '' : from, to });
    // The boat's contact and the cargo consignee are the receiver unless the booking named someone else.
    if (recvChanged && d.method === 'boat' && d.boat && (!d.boat.contact || samePhone(d.boat.contact, recvFrom.phone)) && !samePhone(d.boat.contact, recv.phone)) {
      derived('delivery.boat.contact', d.boat.contact, recv.phone); d.boat = Object.assign({}, d.boat, { contact: recv.phone });
    }
    if (recvChanged && d.method === 'cargo' && d.cargo && d.cargo.consignee && d.cargo.consignee === recvFrom.name && recv.name !== recvFrom.name) {
      derived('delivery.cargo.consignee', d.cargo.consignee, recv.name); d.cargo = Object.assign({}, d.cargo, { consignee: recv.name });
    }
    // Keep each package's pickup/drop-off in step with the order-level addresses and people, which pricing, labels and routing read.
    // Bulk child orders too: each one is a single package to one receiver.
    const touched = { pickup: new Set(), dropoff: new Set(), movedPickup: new Set(), movedDrop: new Set(), notedPickup: new Set(), notedDrop: new Set() };
    // New collection or delivery instructions (client, 24/11/2026: the label and the driver kept the note typed at booking): a
    // package that carried the order's note, or none, takes the new one; one counted at an extra stop keeps that stop's.
    const note = x => String((x && x.instructions) || ''), colNoted = note(c) !== note(c0), dropNoted = note(d) !== note(d0);
    const extraIds = (o.extraCollections || []).map(x => x.id);
    (o.packages || []).forEach(pkg => {
      if (pkg.pickup && o.collection) {
        if (colMoved && (!pkg.pickup.address || pkg.pickup.address === c0.address)) { Object.assign(pkg.pickup, { address: c.address, zone: c.zone, landmark: c.landmark }); delete pkg.pickup.lat; delete pkg.pickup.lng; touched.movedPickup.add(pkg.id); }
        if (colChanged && was(pkg.pickup.contact, colFrom)) { pkg.pickup.contact = clone(col); touched.pickup.add(pkg.id); }
        if (colNoted && extraIds.indexOf(pkg.collectionId) < 0 && (!pkg.pickup.instructions || pkg.pickup.instructions === note(c0))) { pkg.pickup.instructions = note(c); touched.notedPickup.add(pkg.id); }
      }
      if (!pkg.dropoff || !o.delivery) return;
      if (dropNoted && (!home || !pkg.dropoff.instructions || pkg.dropoff.instructions === note(d0))) { pkg.dropoff.instructions = note(d); touched.notedDrop.add(pkg.id); }
      if (!home) { const end = deliveryEndpoint(d); Object.assign(pkg.dropoff, end, { recipient: pkg.dropoff.recipient || end.recipient }); }
      else if (homeMoved && (!pkg.dropoff.address || pkg.dropoff.address === d0.address)) {
        // The old pin belongs to the old address; the stop is placed again from the new address and zone.
        Object.assign(pkg.dropoff, { address: d.address, zone: d.zone, landmark: d.landmark }); delete pkg.dropoff.lat; delete pkg.dropoff.lng; touched.movedDrop.add(pkg.id);
      }
      if (recvChanged && was(pkg.dropoff.recipient, recvFrom)) { pkg.dropoff.recipient = clone(recv); touched.dropoff.add(pkg.id); }
    });
    o.changes = (o.changes || []).concat(changes);
    if (o.route && o.route.stops && o.route.stops.length && ['delivered', 'cancelled', 'returned'].indexOf(o.status) < 0) {
      const done = o.route.stops.filter(s => s.status === 'done');
      if (!done.length) { o.route = { stops: buildStops(o), polyline: [] }; o.route.polyline = MDM.geo.routeThrough(o.route.stops); }
      else {
        // Something is already collected or delivered, so the route stays; the stops still to do take the new person and, for a home
        // delivery, the new address (as updateBoat does for a new jetty). A failed stop is still to do: it is retried after a reschedule.
        let relocated = false;
        o.route.stops.forEach(s => {
          if (['pending', 'arrived', 'failed'].indexOf(s.status) < 0 || s.shop) return;
          const ids = s.packageIds || [s.packageId];
          const pkg = (o.packages || []).find(k => ids.indexOf(k.id) >= 0);
          if (!pkg) return;
          const end = s.type === 'pickup' ? pkg.pickup : s.type === 'dropoff' ? pkg.dropoff : null;
          if (!end) return;
          if (s.type === 'pickup' ? touched.pickup.has(pkg.id) : touched.dropoff.has(pkg.id)) s.contact = clone(s.type === 'pickup' ? end.contact : end.recipient);
          if (s.type === 'pickup' ? touched.notedPickup.has(pkg.id) : touched.notedDrop.has(pkg.id)) s.instructions = end.instructions || '';
          if (s.type === 'pickup' ? touched.movedPickup.has(pkg.id) : touched.movedDrop.has(pkg.id)) {
            const pt = pointFor(end, end.zone || 'male', end.address || s.label);
            Object.assign(s, { address: end.address || '', zone: end.zone || 'male', landmark: end.landmark || '', lat: pt.lat, lng: pt.lng });
            relocated = true;
          }
        });
        if (relocated) {
          const open = o.route.stops.filter(s => s.status !== 'done' && s.status !== 'skipped');
          o.route.polyline = MDM.geo.routeThrough(open.length >= 2 ? open : o.route.stops.filter(s => s.status !== 'skipped'));
        }
      }
    }
    pushEvent(o, makeEvent('modified', 'Order details updated: ' + changes.map(x => x.field.replace(/\./g, ' ')).join(', '), by, 'internal'));
    return save(o);
  }

  // editShopItems(orderId, items, { by }): the office changes what to buy on a Shop & Deliver order after it was placed (client,
  // 30/11/2026: "how to edit the quantity of the shopping item, or add items after the order is created"). items: [{ name, details,
  // qty, instructions, photoId }] in the order to buy them. The shop's one-line list, which the driver reads as "Shopping list", is
  // written again from them as the order form writes it. Kept in the change history; the driver on the job is told.
  MDM.shopItemsText = items => (items || []).filter(it => it && String(it.name || '').trim())
    .map(it => String(it.name).trim() + (String(it.details || '').trim() ? ' ' + String(it.details).trim() : '') + ' ×' + Math.max(1, Math.round(Number(it.qty) || 1))
      + (String(it.instructions || '').trim() ? ' (' + String(it.instructions).trim() + ')' : '')).join(', ');
  function editShopItems(orderId, items, p) {
    p = p || {};
    const o = orderOrThrow(orderId);
    if (o.service !== 'shop') throw new StoreError('validation', o.code + ' is not a Shop & Deliver order');
    if (['delivered', 'cancelled', 'returned'].indexOf(o.status) >= 0) throw new StoreError('transition', o.code + ' is ' + MDM.STATUS[o.status].label.toLowerCase() + ': its items cannot change');
    const text = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    const list = (Array.isArray(items) ? items : []).filter(it => it && text(it.name)).slice(0, 40).map(it => Object.assign({ name: text(it.name), details: text(it.details),
      qty: Math.max(1, Math.min(999, Math.round(Number(it.qty) || 1))), instructions: text(it.instructions, 300) }, it.photoId ? { photoId: String(it.photoId) } : {}));
    if (!list.length) throw new StoreError('validation', 'Keep at least one item to buy');
    const before = MDM.shopItemsText((o.details || {}).items), after = MDM.shopItemsText(list);
    if (before === after && JSON.stringify(((o.details || {}).items || []).map(it => it.photoId || null)) === JSON.stringify(list.map(it => it.photoId || null))) return o;
    const by = p.by || 'admin';
    o.details = Object.assign({}, o.details, { items: list });
    o.packages = (o.packages || []).map(k => (k.shop ? Object.assign({}, k, { shop: Object.assign({}, k.shop, { list: after }) }) : k));
    o.changes = (o.changes || []).concat([{ at: now(), by, field: 'details.items', from: before, to: after }]);
    pushEvent(o, makeEvent('modified', 'Items to buy changed: ' + after, by, 'internal'));
    if (o.driverId) notifyStaff(o, 'driver', 'Shopping list changed', after);
    return save(o);
  }

  // changeDeliveryMethod(orderId, delivery, { by }): another delivery method for an order on its way (client, 05/11/2026: a Maldivian
  // Cargo order the customer then wanted delivered home; before, only the details of the same method could change). delivery is what
  // the request form records: { method, address, zone, landmark (home), boat, cargo, airport, recipientName, recipientPhone,
  // instructions }; a receiver left out stays. Every package goes to the new end, the cargo and airport fees follow the method (the
  // package prices too while the price is still an estimate), and the stops still to do move there.
  function changeDeliveryMethod(orderId, d, p) {
    p = p || {}; d = d || {};
    const o = orderOrThrow(orderId);
    if (['delivered', 'cancelled', 'returned'].indexOf(o.status) >= 0) throw new StoreError('transition', 'This order is already ' + MDM.STATUS[o.status].label.toLowerCase());
    if (o.service === 'store') throw new StoreError('validation', 'E-store orders keep their delivery');
    const method = d.method;
    if (!MDM.DELIVERY_METHODS.some(m => m.value === method)) throw new StoreError('validation', 'Choose a delivery method');
    const d0 = o.delivery || {}, from = d0.method || 'home';
    const txt = v => String(v == null ? '' : v).trim();
    if (method === 'home' && (!txt(d.address) || !d.zone)) throw new StoreError('validation', 'Enter the delivery address and zone');
    if (method === 'home' && d.zone === 'airport') throw new StoreError('validation', 'For the airport choose Airport delivery');
    if (method === 'boat' && !txt((d.boat || {}).island)) throw new StoreError('validation', 'Enter the destination island');
    if (method === 'cargo' && !txt((d.cargo || {}).island)) throw new StoreError('validation', 'Enter the destination island');
    const by = p.by || 'admin';
    const next = { method, recipientName: d.recipientName != null ? txt(d.recipientName) : d0.recipientName || '', recipientPhone: d.recipientPhone != null ? (normPhone(d.recipientPhone) || txt(d.recipientPhone)) : d0.recipientPhone || '',
      instructions: d.instructions != null ? txt(d.instructions) : d0.instructions || '', meetAt: d.meetAt || d0.meetAt || 'door',
      address: method === 'home' ? txt(d.address) : '', zone: method === 'home' ? d.zone : '', landmark: method === 'home' ? txt(d.landmark) : '',
      boat: method === 'boat' ? Object.assign({}, d.boat, { history: (d0.boat || {}).history }) : null, cargo: method === 'cargo' ? Object.assign({}, d.cargo) : null, airport: method === 'airport' ? Object.assign({}, d.airport) : null };
    if (method === 'cargo' && !next.cargo.consignee) next.cargo.consignee = next.recipientName;
    const end = deliveryEndpoint(next);
    o.delivery = Object.assign({}, d0, next, { address: method === 'home' ? next.address : end.address, zone: end.zone, landmark: method === 'home' ? next.landmark : end.landmark });
    (o.packages || []).forEach(k => {
      k.dropoff = Object.assign({}, end, { recipient: { name: next.recipientName, phone: next.recipientPhone } });
      if (method === 'home') { delete k.dropoff.lat; delete k.dropoff.lng; }
    });
    const before = o.totals.total;
    const q = MDM.pricing.quote({ service: o.service, packages: o.packages, extraCollections: o.extraCollections }, settings());
    o.fees = Object.assign({}, o.fees, { cargo: q.fees.cargo, airport: q.fees.airport });
    if (!(o.pricing && o.pricing.status === 'confirmed')) o.packages = q.packages.map((k, i) => Object.assign({}, o.packages[i], { price: k.price }));
    recalc(o);
    // In a sentence: "home delivery", "boat, ferry or speedboat", but Maldivian Cargo keeps its name.
    const methodLabel = v => { const l = MDM.deliveryMethodLabel(v); return v === 'cargo' ? l : l.toLowerCase(); };
    o.changes = (o.changes || []).concat([{ at: now(), by, field: 'delivery.method', from, to: method }]);
    if (o.totals.total !== before) priceHistory(o, before, o.totals.total, 'Delivery method changed to ' + methodLabel(method), by);
    // The stops still to do move to the new end; with nothing done yet the route is planned again.
    if (o.route && o.route.stops && o.route.stops.length) {
      const done = o.route.stops.filter(x => x.status === 'done');
      if (!done.length) { o.route = { stops: buildStops(o), polyline: [] }; o.route.polyline = MDM.geo.routeThrough(o.route.stops); }
      else {
        o.route.stops.forEach(x => {
          if (x.type !== 'dropoff' || ['pending', 'arrived', 'failed'].indexOf(x.status) < 0) return;
          const pt = pointFor(end, end.zone || 'male', end.address || x.label);
          Object.assign(x, { address: end.address || '', zone: end.zone || 'male', landmark: end.landmark || '', lat: pt.lat, lng: pt.lng, contact: { name: next.recipientName, phone: next.recipientPhone } });
          if (x.status === 'arrived') { x.status = 'pending'; x.arrivedAt = null; }
        });
        const open = o.route.stops.filter(x => x.status !== 'done' && x.status !== 'skipped');
        o.route.polyline = MDM.geo.routeThrough(open.length >= 2 ? open : o.route.stops.filter(x => x.status !== 'skipped'));
      }
    }
    const priced = o.totals.total !== before && o.pricing && o.pricing.status === 'confirmed';
    pushEvent(o, makeEvent('method_changed', 'Delivery changed to ' + methodLabel(method) + (priced ? ', price ' + fmt(before) + ' to ' + fmt(o.totals.total) : '') + (p.remarks ? ' (' + txt(p.remarks) + ')' : ''), by, 'public'));
    if (o.driverId && ['assigned', 'dispatched', 'on_the_way', 'arrived', 'collected', 'out_for_delivery'].indexOf(o.status) >= 0) notifyStaff(o, 'driver', 'Delivery changed', 'now ' + methodLabel(method) + ': ' + end.address);
    invoiceFollows(o, before, by);
    return save(o);
  }

  // ---- Priority requests (requirements §11, §12) ------------------------------------------------------------------------
  function requestPriority(orderId, p) {
    const o = orderOrThrow(orderId);
    const req = { id: MDM.id('pri'), at: now(), by: p.by || 'customer', reason: p.reason || '', deadline: p.deadline || '', instructions: p.instructions || '', decision: 'pending', decidedAt: null, decidedBy: null, remarks: '' };
    o.priority = Object.assign({ level: 'normal', status: 'none', requests: [] }, o.priority);
    o.priority.status = 'requested';
    o.priority.requests = (o.priority.requests || []).concat([req]);
    pushEvent(o, makeEvent('priority_requested', 'Priority delivery requested' + (p.reason ? ': ' + p.reason : ''), p.by, 'public'));
    return save(o);
  }
  function decidePriority(orderId, p) {
    const o = orderOrThrow(orderId);
    o.priority = Object.assign({ level: 'normal', status: 'none', requests: [] }, o.priority);
    const req = (o.priority.requests || []).slice().reverse().find(r => r.decision === 'pending');
    const decision = p.decision;   // approved | rejected | updated
    if (req) Object.assign(req, { decision, decidedAt: now(), decidedBy: p.by || 'admin', remarks: p.remarks || '' });
    if (decision === 'approved' || decision === 'updated') { o.priority.status = 'approved'; o.priority.level = p.level || o.priority.level || 'priority'; }
    else if (decision === 'rejected') o.priority.status = 'rejected';
    const lvl = (MDM.PRIORITY_LEVELS.find(x => x.value === o.priority.level) || {}).label || 'Priority';
    const label = decision === 'rejected' ? 'Priority request declined' : decision === 'updated' ? 'Priority updated to ' + lvl : 'Priority approved: ' + lvl;
    pushEvent(o, makeEvent(decision === 'rejected' ? 'priority_rejected' : 'priority_approved', label + (p.remarks ? ' (' + p.remarks + ')' : ''), p.by, 'public'));
    return save(o);
  }

  // ---- Delivery methods (web app updates §3) ------------------------------------------------------------------------------
  // deliveryEndpoint(delivery) → the package drop-off for a delivery method: boats go to the jetty, Maldivian Cargo to its counter at the
  // main bus terminal, airport deliveries to a resort counter or meeting point. Pricing and routing read this end, the label prints it.
  function deliveryEndpoint(d) {
    d = d || {};
    const method = d.method || 'home';
    const recipient = { name: d.recipientName || '', phone: d.recipientPhone || '' };
    const base = { method, recipient, instructions: d.instructions || '' };
    if (method === 'boat') {
      const b = d.boat || {};
      const t = MDM.geo.terminals().find(x => x.value === b.jetty) || MDM.geo.jetties()[0];
      const vessel = ((MDM.VESSEL_TYPES.find(v => v.value === b.vesselType) || {}).label || 'Boat').replace(' (dhoni)', '');
      return Object.assign(base, { address: (t.unsure ? 'Jetty to be confirmed' : t.label) + (b.name ? ', ' + vessel.toLowerCase() + ' ' + b.name : ''), zone: t.zone, landmark: [b.island, b.departureTime ? 'departs ' + b.departureTime : ''].filter(Boolean).join(', '), lat: t.point[0], lng: t.point[1], meetAt: '', boat: Object.assign({}, b, { history: undefined }) });
    }
    if (method === 'cargo') {
      const c = MDM.geo.cargoCounter();
      return Object.assign(base, { address: c.label, zone: c.zone, landmark: (d.cargo && d.cargo.island) ? 'For ' + d.cargo.island : '', lat: c.point[0], lng: c.point[1], meetAt: '', cargo: Object.assign({ counter: c.label }, d.cargo || {}) });
    }
    if (method === 'airport') {
      const a = d.airport || {};
      const pt = MDM.geo.airportPoints().find(x => x.value === a.point) || MDM.geo.airportPoints().find(x => x.value === 'resort_counters');
      return Object.assign(base, { address: 'Velana International Airport, ' + pt.label + (a.counter ? ', ' + a.counter : ''), zone: 'airport', landmark: a.resort || '', lat: pt.point[0], lng: pt.point[1], meetAt: pt.value, airport: Object.assign({}, a, { point: pt.value }) });
    }
    return Object.assign(base, { address: d.address || '', zone: d.zone || 'male', landmark: d.landmark || '', meetAt: d.meetAt || 'door' });
  }
  MDM.deliveryEndpoint = deliveryEndpoint;
  // §2.3: the Extra vehicle option appears when an order has more than one box or more than one XL package.
  MDM.extraVehicleEligible = packages => { const n = sz => (packages || []).filter(p => p.size === sz).length; return n('box') > 1 || n('xl') > 1; };
  // §2.1 Order again, for the request and account pages. Orders with the same request type, collection address and delivery end (home
  // address, boat island and address, cargo island, airport point and counter) are one route; the route placed most often, at least
  // twice, is "Your most frequent order" and a tie goes to the most recent. Older airport-type orders count as home collections, as the
  // request form rebuilds them.
  MDM.reorderType = o => (MDM.requestTypes().some(t => t.value === o.requestType) ? o.requestType : 'home');
  // reorderRoute(order) → { from, to } in plain words.
  MDM.reorderRoute = function (o) {
    const from = o.service === 'shop' ? ((o.details && o.details.shop && o.details.shop.name) || (o.packages && o.packages[0] && o.packages[0].shop && o.packages[0].shop.name) || 'Shop') : ((o.collection && o.collection.address) || '');
    const d = o.delivery || {}, m = d.method || 'home';
    const to = m === 'boat' ? ((d.boat && d.boat.island) || d.address || 'Boat') + ' by ' + ((MDM.VESSEL_TYPES.find(v => v.value === (d.boat || {}).vesselType) || {}).label || 'boat').replace(' (dhoni)', '').toLowerCase()
      : m === 'cargo' ? 'Maldivian Cargo for ' + ((d.cargo && d.cargo.island) || d.address || 'an island')
      : m === 'airport' ? 'Airport, ' + ((d.airport && (d.airport.counter || d.airport.resort || (MDM.geo.airportPoints().find(p => p.value === d.airport.point) || {}).label)) || 'meeting point')
      : d.address || '';
    return { from, to };
  };
  MDM.reorderRouteText = o => { const r = MDM.reorderRoute(o); return MDM.requestTypeLabel(MDM.reorderType(o)) + ': ' + r.from + ' to ' + r.to; };
  MDM.reorderKey = function (o) {
    const low = v => String(v == null ? '' : v).trim().toLowerCase();
    const d = o.delivery || {}, m = d.method || 'home', b = d.boat || {}, a = d.airport || {};
    const end = m === 'boat' ? [b.island, b.address] : m === 'cargo' ? [(d.cargo || {}).island || d.address] : m === 'airport' ? [a.point, a.counter || a.resort] : [d.address];
    return [MDM.reorderType(o), low((o.collection || {}).address), m].concat(end.map(low)).join('|');
  };
  // frequentRoute(orders) → { key, count, latest } | null
  MDM.frequentRoute = function (orders) {
    const groups = new Map();
    (orders || []).forEach(o => { const k = MDM.reorderKey(o); const g = groups.get(k) || { key: k, count: 0, latest: o }; g.count += 1; if (String(o.createdAt) > String(g.latest.createdAt)) g.latest = o; groups.set(k, g); });
    let best = null;
    groups.forEach(g => { if (g.count >= 2 && (!best || g.count > best.count || (g.count === best.count && String(g.latest.createdAt) > String(best.latest.createdAt)))) best = g; });
    return best;
  };

  // ---- Routing and driver workflow (requirements §13, §14, §16) ---------------------------------------------------------
  function pointFor(end, zone, key) {
    if (end && end.lat != null && end.lng != null) return { lat: end.lat, lng: end.lng };
    if (end && end.cargo && end.cargo.terminal && MDM.geo.terminalPoint(end.cargo.terminal)) { const p = MDM.geo.terminalPoint(end.cargo.terminal); return { lat: p[0], lng: p[1] }; }
    if (zone === 'airport' && end && end.meetAt && MDM.geo.airportPoint(end.meetAt)) { const p = MDM.geo.airportPoint(end.meetAt); return { lat: p[0], lng: p[1] }; }
    return MDM.geo.geocodeZone(zone === 'other' ? 'male' : zone, key);
  }
  // Packages that share a pickup (or a drop-off) become one stop: a 5-bag order is one collection and one delivery.
  function buildStops(o) {
    const stops = [], byKey = {};
    const add = (type, label, end, zone, contact, pkg, extra) => {
      const key = type + '|' + (end.address || '') + '|' + zone + (type === 'dropoff' ? '|' + (contact && contact.name || '') : '');
      if (byKey[key]) { byKey[key].packageIds.push(pkg.id); return; }
      const p = pointFor(end, zone, end.address || label);
      const s = Object.assign({ id: MDM.id('stp'), packageId: pkg.id, packageIds: [pkg.id], type, label, address: end.address || '', landmark: end.landmark || '', instructions: end.instructions || '', zone, lat: p.lat, lng: p.lng, contact: contact || { name: o.customer.name, phone: o.customer.phone }, cargo: end.cargo || null, meetAt: end.meetAt || '', status: 'pending', at: null, attempts: 0 }, extra || {});
      byKey[key] = s; stops.push(s);
    };
    // Packages counted at an extra stop (package.collectionId, round 4) are collected there, not at the first collection.
    const extraIds = (o.extraCollections || []).map(c => c.id);
    const atExtra = pkg => !!pkg.collectionId && extraIds.indexOf(pkg.collectionId) >= 0;
    (o.packages || []).forEach(pkg => {
      if (atExtra(pkg)) return;
      if (o.service === 'shop' && pkg.shop) add('pickup', 'Shop: ' + MDM.shopName(pkg.shop), { address: pkg.shop.address || MDM.shopName(pkg.shop), lat: pkg.shop.lat, lng: pkg.shop.lng }, pkg.shop.zone || 'male', { name: MDM.shopName(pkg.shop), phone: pkg.shop.phone || '' }, pkg, { shop: true });
      else if (pkg.pickup) add('pickup', 'Collection', pkg.pickup, pkg.pickup.zone || 'male', pkg.pickup.contact, pkg);
    });
    // Extra collection points (multi collection): each is its own stop with the packages counted there, so the driver confirms each
    // stop's packages as they collect them. Orders from before per-stop counts packed everything with the first collection.
    (o.extraCollections || []).forEach(c => {
      const shop = c.kind === 'shop', mine = (o.packages || []).filter(p => p.collectionId === c.id).map(p => p.id);
      const end = { address: shop ? [MDM.shopName(c.shop), c.address].filter(Boolean).join(', ') : c.address, landmark: c.landmark || '', instructions: c.instructions || '', lat: c.lat, lng: c.lng };
      const p = pointFor(end, c.zone || 'male', end.address);
      stops.push({ id: MDM.id('stp'), packageId: mine[0] || null, packageIds: mine, collectionId: c.id, type: 'pickup', label: shop ? 'Shop: ' + MDM.shopName(c.shop) : 'Collection', address: end.address || '', landmark: end.landmark, instructions: end.instructions,
        zone: c.zone || 'male', lat: p.lat, lng: p.lng, contact: shop ? { name: MDM.shopName(c.shop), phone: (c.shop && c.shop.phone) || '' } : { name: c.contactName || o.customer.name, phone: c.contactPhone || o.customer.phone },
        cargo: null, meetAt: '', status: 'pending', at: null, attempts: 0, shop: shop || undefined });
    });
    (o.packages || []).forEach(pkg => { const d = pkg.dropoff || {}; add('dropoff', 'Delivery', d, d.zone || 'male', d.recipient, pkg); });
    // Number the collections only when there is more than one (shop stops keep their 'Shop: …' label and are not counted).
    const nP = stops.filter(s => s.type === 'pickup' && !s.shop).length, nD = stops.filter(s => s.type === 'dropoff').length;
    let i = 0, j = 0;
    stops.forEach(s => { if (s.type === 'pickup' && nP > 1 && !s.shop) s.label = 'Collection ' + (++i); if (s.type === 'dropoff' && nD > 1) s.label = 'Delivery ' + (++j); });
    return stops;
  }
  function driverName(driverId) { const d = readCol('drivers').find(x => x.id === driverId); return d ? d.name : 'driver'; }
  function ensureRoute(o) { if (!o.route || !o.route.stops || !o.route.stops.length) { o.route = { stops: buildStops(o), polyline: [] }; o.route.polyline = MDM.geo.routeThrough(o.route.stops); } }
  function assignDriver(orderId, driverId, opts) {
    opts = opts || {};
    const o = orderOrThrow(orderId);
    const d = readCol('drivers').find(x => x.id === driverId); if (!d) throw new StoreError('not_found', 'Driver not found');
    const reassign = !!o.driverId && o.driverId !== driverId;
    const prev = o.driverId;
    o.driverId = driverId;
    ensureRoute(o);
    // A driver before the price (client, 28/10/2026): the order is then priced after collection, like one without a package photo.
    if (o.status === 'requested' && !MDM.priceAfterCollection(o)) o.pricing = Object.assign({}, o.pricing, { afterCollection: true });
    const label = (reassign ? 'Driver changed to ' : 'Driver assigned: ') + d.name;
    if (o.status === 'requested') setStatus(o, 'assigned', 'assigned', label + '. We confirm your price after collection', opts.by);
    else if (o.status === 'confirmed' && !o.batchId) setStatus(o, 'assigned', 'assigned', label, opts.by);
    else if (o.status === 'failed' && !o.batchId) setStatus(o, 'assigned', 'assigned', label, opts.by);
    // Out for delivery with someone else (client, 01/11/2026): the new driver takes it out again from "collected".
    else if (o.status === 'out_for_delivery' && reassign) setStatus(o, 'collected', 'assigned', label + '. It goes out again with them', opts.by, 'public', { driverId });
    // On the way to collect or already there (client, 05/11/2026: reassign at every stage): the new driver goes to the collection; the
    // old driver's "arrived" no longer holds.
    else if (['on_the_way', 'arrived'].indexOf(o.status) >= 0 && reassign) {
      o.route.stops.forEach(x => { if (x.status === 'arrived') { x.status = 'pending'; x.arrivedAt = null; } });
      if (o.status === 'arrived') setStatus(o, 'on_the_way', 'assigned', label, opts.by, 'public', { driverId });
      else pushEvent(o, makeEvent('assigned', label, opts.by, 'public', { driverId }));
    }
    else pushEvent(o, makeEvent('assigned', label, opts.by, 'public', { driverId }));
    if (prev !== driverId && ['on_the_way', 'collected'].indexOf(o.status) >= 0) notifyStaff(o, 'driver', 'New job', 'the office gave it to you, ' + (o.status === 'on_the_way' ? 'collect it' : 'deliver it'));
    const saved = save(o);
    if (prev && prev !== driverId) releaseDriverIfIdle(prev, o.id);
    return saved;
  }
  function dispatch(orderId, opts) {
    opts = opts || {};
    const o = orderOrThrow(orderId);
    if (!o.driverId) throw new StoreError('validation', 'Assign a driver first');
    if (o.batchId && o.status === 'collected') { setStatus(o, 'out_for_delivery', 'out_for_delivery', 'Out for delivery with ' + driverName(o.driverId), opts.by); return save(o); }
    setStatus(o, 'dispatched', 'dispatched', 'Dispatched to ' + driverName(o.driverId), opts.by);
    return save(o);
  }
  function releaseDriverIfIdle(driverId, exceptOrderId) {
    const active = liveOrders().some(x => x.driverId === driverId && x.id !== exceptOrderId && ['on_the_way', 'arrived', 'collected', 'out_for_delivery'].indexOf(x.status) >= 0);
    if (!active) { const d = readCol('drivers').find(x => x.id === driverId); if (d && d.status === 'on_route') update('drivers', driverId, { status: 'online' }); }
  }
  function startRoute(orderId, opts) {
    opts = opts || {};
    const o = orderOrThrow(orderId);
    if (o.status === 'collected') { setStatus(o, 'out_for_delivery', 'out_for_delivery', 'Out for delivery with ' + driverName(o.driverId), opts.by); }
    else setStatus(o, 'on_the_way', 'route_started', driverName(o.driverId) + ' is on the way to collect', opts.by);
    if (o.driverId) update('drivers', o.driverId, { status: 'on_route' });
    return save(o);
  }
  function outForDelivery(orderId, opts) {
    opts = opts || {};
    const o = orderOrThrow(orderId);
    setStatus(o, 'out_for_delivery', 'out_for_delivery', 'Out for delivery with ' + driverName(o.driverId), opts.by);
    if (o.driverId) update('drivers', o.driverId, { status: 'on_route' });
    return save(o);
  }
  // Handed over to the office (client, 05/11/2026: a driver who collected a package and brought it to the office had to report it as a
  // failed delivery). The package waits at the office, still collected, without a driver (o.atOffice says since when and from whom);
  // the office gives it to a driver for the delivery.
  function handToOffice(orderId, p) {
    p = p || {};
    const o = orderOrThrow(orderId);
    if (['collected', 'out_for_delivery'].indexOf(o.status) < 0) throw new StoreError('transition', ['delivered', 'cancelled', 'returned'].indexOf(o.status) >= 0 ? 'This order is already ' + MDM.STATUS[o.status].label.toLowerCase() : 'Only a collected package can be handed over to the office');
    if (!o.driverId) throw new StoreError('transition', 'This package is already at the office');
    const by = p.by || ('driver:' + o.driverId);
    const prev = o.driverId, who = driverName(prev), note = String(p.remarks || '').trim();
    ((o.route && o.route.stops) || []).forEach(x => { if (x.type !== 'pickup' && x.status === 'arrived') { x.status = 'pending'; x.arrivedAt = null; } });
    o.driverId = null;
    o.atOffice = { at: now(), by, driverId: prev, remarks: note };
    const label = 'At our office, the delivery follows';
    if (o.status === 'out_for_delivery') setStatus(o, 'collected', 'at_office', label, by, 'public', { driverId: prev });
    else pushEvent(o, makeEvent('at_office', label, by, 'public', { driverId: prev }));
    if (note) pushEvent(o, makeEvent('note', 'Driver remark: ' + note, by, 'internal'));
    notifyStaff(o, 'operations', 'At the office', who + ' handed it over to the office' + (note ? ' (' + note + ')' : '') + ': give it to a driver for the delivery');
    const saved = save(o);
    releaseDriverIfIdle(prev, o.id);
    return saved;
  }
  function settleShop(o) {
    if (o.service !== 'shop' && !(o.extraCollections || []).some(c => c.kind === 'shop')) return;
    const paid = o.payment && o.payment.status === 'paid' && o.payment.paidAmount != null ? o.payment.paidAmount : null;
    if (paid == null) return;
    const due = o.totals.total, balance = paid - due;
    o.settlement = { status: balance > 0 ? 'refund_due' : balance < 0 ? 'topup_due' : 'settled', paid, due, balance, settledAt: balance === 0 ? now() : null, reference: '' };
  }
  // setStop drives the driver's stop actions: arrived → done (collected / delivered) or failed.
  function setStop(orderId, stopId, p) {
    const o = orderOrThrow(orderId);
    if (!o.route || !o.route.stops) throw new StoreError('validation', 'Order has no route');
    const s = o.route.stops.find(x => x.id === stopId); if (!s) throw new StoreError('not_found', 'Stop not found');
    // A finished order takes no more stop actions; the one exception is bringing a cancelled order's package back (a return stop).
    if (['cancelled', 'delivered', 'returned'].indexOf(o.status) >= 0 && !(o.status === 'cancelled' && s.type === 'return')) throw new StoreError('transition', 'This order is already ' + MDM.STATUS[o.status].label.toLowerCase());
    if (s.status === 'done' || s.status === 'skipped') throw new StoreError('transition', 'This stop is already ' + (s.status === 'done' ? 'done' : 'closed'));
    const by = p.by || ('driver:' + (o.driverId || ''));
    const who = driverName(o.driverId);
    if (p.status === 'arrived') {
      s.status = 'arrived'; s.arrivedAt = now();
      if (s.type === 'pickup') {
        if (['dispatched', 'assigned'].indexOf(o.status) >= 0) setStatus(o, 'on_the_way', 'route_started', who + ' is on the way to collect', by);
        setStatus(o, 'arrived', 'arrived', who + ' arrived for collection', by, 'public', { stopId });
      } else pushEvent(o, makeEvent('arrived_delivery', who + ' arrived at ' + s.label.toLowerCase(), by, 'public', { stopId }));
    } else if (p.status === 'done') {
      s.status = 'done'; s.at = now(); s.remarks = p.remarks || s.remarks || '';
      if (s.type === 'pickup') {
        // One photo per package (31/10/2026): p.packagePhotos { packageId: fileId }; p.photoId is the stop's first (or only) photo.
        const perPkg = p.packagePhotos && typeof p.packagePhotos === 'object' ? p.packagePhotos : {};
        const here = o.packages.filter(k => (s.packageIds || [s.packageId]).indexOf(k.id) >= 0);
        s.proofPhotoId = p.photoId || here.map(k => perPkg[k.id]).find(Boolean) || null;
        s.proofPhotoIds = [s.proofPhotoId].concat(here.map(k => perPkg[k.id])).filter((id, i, a) => id && a.indexOf(id) === i);
        // Several packages from one point (client, 20/11/2026): one photo of them together is enough; a package photographed on its
        // own keeps its photo.
        here.forEach(k => {
          const f = perPkg[k.id] || p.photoId; if (!f) return;
          k.collectionPhotoId = f;
          if (!k.photoId) { k.photoId = f; k.photoSource = 'driver'; }
        });
        if (p.sizes) applySizes(o, p.sizes, by);
        if (s.shop) {
          // The receipt replaces the budget for the shopping fee: on the package (Shop & Deliver) or on the extra shop stop.
          const pkg = o.packages.find(k => k.id === s.packageId);
          const extra = s.collectionId ? (o.extraCollections || []).find(c => c.id === s.collectionId) : null;
          const sh = pkg && pkg.shop ? pkg.shop : extra && extra.shop ? extra.shop : null;
          if (sh) {
            sh.receiptTotal = Math.round(Number(p.receiptTotal) || 0); sh.receiptPhotoId = p.receiptPhotoId || null;
            // Bought at more than one shop (20/11/2026): the other receipts, each with its photo.
            const more = (Array.isArray(p.moreReceipts) ? p.moreReceipts : []).map(r => ({ id: MDM.id('rcp'), amount: Math.round(Number(r && r.amount) || 0), note: String((r && r.note) || '').trim().slice(0, 120), photoId: (r && r.photoId) || null, at: now(), by })).filter(r => r.amount > 0).slice(0, 6);
            if (more.length && sh.receiptTotal > 0) sh.extraReceipts = (sh.extraReceipts || []).concat(more);
            recalc(o);
          }
          s.receiptTotal = p.receiptTotal; s.receiptPhotoId = p.receiptPhotoId || null;
        }
        const pickups = o.route.stops.filter(x => x.type === 'pickup');
        const label = s.shop ? 'Shopping done, receipt ' + fmt(s.receiptTotal || 0) : 'Collected from ' + (s.address || 'the collection point');
        if (pickups.every(x => x.status === 'done')) {
          if (o.status === 'dispatched') setStatus(o, 'on_the_way', 'route_started', who + ' is on the way to collect', by);
          if (o.status === 'on_the_way' || o.status === 'arrived') setStatus(o, 'collected', 'collected', label + (s.proofPhotoIds.length > 1 ? ', ' + s.proofPhotoIds.length + ' proof photos added' : s.proofPhotoId ? ', proof photo added' : ''), by, 'public', { stopId });
          else pushEvent(o, makeEvent('collected', label, by, 'public', { stopId }));
        } else {
          pushEvent(o, makeEvent('collected_partial', label, by, 'public', { stopId }));
          if (o.status === 'arrived') setStatus(o, 'on_the_way', 'next_collection', who + ' is on the way to the next collection', by);
        }
        if (p.remarks) pushEvent(o, makeEvent('note', 'Driver remark: ' + p.remarks, by, 'internal', { stopId }));
        if (Number(p.naalu) > 0) addChargeOn(o, { type: 'naalu', stage: 'collection', amount: p.naalu, description: p.naaluNote || 'Paid at collection', paidBy: 'driver', by });
        if (MDM.priceToFinalise(o) && pickups.every(x => x.status === 'done')) notifyStaff(o, 'operations', 'Finalise the price', 'collected' + (s.proofPhotoIds.length > 1 ? ' with ' + s.proofPhotoIds.length + ' proof of collection photos' : s.proofPhotoId ? ' with a proof of collection photo' : '') + ': confirm the price while it is being delivered');
      } else {
        // Cash on delivery: handing the package over says how much cash came back (0 when none), as the driver's and the office's forms ask.
        if (s.type !== 'return' && o.cod && o.cod.amount > 0 && o.cod.status === 'pending' && (p.cashCollected == null || p.cashCollected === '' || !(Number(p.cashCollected) >= 0)))
          throw new StoreError('validation', 'Enter the cash collected, 0 if the receiver did not pay');
        s.handedTo = p.handedTo || 'recipient'; s.recipientName = p.recipientName || ''; s.photoId = p.photoId || null; s.confirmed = !!p.confirmed;
        if (Number(p.naalu) > 0) addChargeOn(o, { type: 'naalu', stage: 'delivery', amount: p.naalu, description: p.naaluNote || 'Paid at delivery', paidBy: 'driver', by });
        if (Number(p.packing) > 0) addChargeOn(o, { type: 'packing', stage: 'delivery', amount: p.packing, description: p.packingNote || 'Packing at delivery', paidBy: 'driver', billable: true, by });
        // Maldivian Cargo deliveries: the counter's own bill, paid by the driver, goes on the customer's delivery charges with its photo.
        if (Number(p.cargoCharge) > 0) addChargeOn(o, { type: 'cargo', stage: 'delivery', amount: p.cargoCharge, description: p.cargoNote || 'Maldivian Cargo bill', paidBy: 'driver', billable: true, photoId: p.cargoBillPhotoId || null, by });
        if (o.cod && o.cod.amount > 0 && p.cashCollected != null && p.cashCollected !== '') {
          const got = Math.round(Number(p.cashCollected) || 0);
          // The cash is with the order's driver even when the office records the proof of delivery for them.
          const holder = by.indexOf('driver:') === 0 || !o.driverId ? by : 'driver:' + o.driverId;
          o.cod = Object.assign({}, o.cod, { status: got > 0 ? 'collected' : 'not_collected', collectedAmount: got, collectedAt: now(), collectedBy: holder, variance: got - o.cod.amount }, holder !== by ? { recordedBy: by } : {});
          pushEvent(o, makeEvent('cod_collected', 'Cash collected ' + fmt(got) + (got !== o.cod.amount ? ' (expected ' + fmt(o.cod.amount) + ')' : ''), by, 'internal', { stopId }));
          if (got !== o.cod.amount) notifyStaff(o, 'operations', 'Cash difference', 'driver collected ' + fmt(got) + ', expected ' + fmt(o.cod.amount));
        }
        const handed = { recipient: '', family: ' (family or colleague)', security: ' (security or reception)', left: ' (left as instructed)' }[s.handedTo] || '';
        const label = s.type === 'return' ? 'Returned to sender' : 'Delivered' + (s.recipientName ? ' to ' + s.recipientName : '') + handed;
        if (o.status === 'collected') setStatus(o, 'out_for_delivery', 'out_for_delivery', 'Out for delivery with ' + who, by);
        const drops = o.route.stops.filter(x => x.type === 'dropoff'), returns = o.route.stops.filter(x => x.type === 'return');
        if (returns.length && returns.every(x => x.status === 'done')) {
          if (o.cod && o.cod.status === 'pending') o.cod = Object.assign({}, o.cod, { status: 'not_collected', note: 'Returned to sender' });
          if (o.status === 'cancelled') closeReturn(o, by, p.remarks);
          else setStatus(o, 'returned', 'returned', 'Returned to sender', by, 'public', { stopId });
        } else if (o.status !== 'cancelled' && drops.every(x => x.status === 'done')) {
          setStatus(o, 'delivered', 'delivered', label, by, 'public', { stopId });
          settleShop(o);
          // A price still to be set from the proof of collection holds the invoice back; confirmPrice sends it.
          // Payment is asked for by the office, not by the delivery itself (client, 20/11/2026: a customer paid before the naalu was
          // entered): the office checks the charges, then "Request payment" shows the amount on the customer's link.
          if (MDM.priceAfterCollection(o)) notifyStaff(o, 'operations', 'Finalise the price', 'delivered before the price was confirmed: confirm it to send the invoice');
        } else pushEvent(o, makeEvent('delivered_partial', label, by, 'public', { stopId }));
        if (p.remarks) pushEvent(o, makeEvent('note', 'Driver remark: ' + p.remarks, by, 'internal', { stopId }));
        if (['delivered', 'returned'].indexOf(o.status) >= 0 && o.driverId) releaseDriverIfIdle(o.driverId, o.id);
      }
    } else if (p.status === 'failed') {
      s.status = 'failed'; s.failReason = p.failReason || 'other'; s.remarks = p.remarks || ''; s.failedAt = now(); s.failPhotoId = p.photoId || null;
      // What the driver wrote is what the customer reads (client, 20/11/2026: "receiver no response or any other reason mentioned by
      // the driver to be seen on the tracking link"): it is in the public timeline, in the customer's message and email, and a
      // business is told in its portal.
      const why = MDM.failReasonLabel(s), said = String(p.remarks || '').trim().slice(0, 300);
      const what = s.type === 'pickup' ? 'Collection failed' : 'Delivery failed';
      setStatus(o, 'failed', 'failed', what + (said ? ': ' + said : why ? ': ' + why.toLowerCase() : ''), by, 'public', { stopId });
      if (said && why) pushEvent(o, makeEvent('note', 'Reason: ' + why, by, 'internal', { stopId }));
      if (o.accountId) notifyStaff(o, 'business', s.type === 'pickup' ? 'Collection problem' : 'Delivery problem', (s.type === 'pickup' ? 'could not be collected' : 'could not be delivered') + (said || why ? ': ' + (said || why.toLowerCase()) : '') + '. We will contact you about what happens next');
    }
    return save(o);
  }
  function applySizes(o, sizes, by) {
    // sizes: { packageId: { size, dims } } from the driver or operator; the price of each package whose category changed is
    // re-derived from the rate card.
    const s = settings(); const before = o.totals.total;
    const acc = o.service === 'business' && o.accountId ? readCol('business_accounts').find(a => a.id === o.accountId) : null;
    const again = {};
    o.packages.forEach(pkg => {
      const u = sizes[pkg.id]; if (!u) return;
      // Business packages are priced by size category (§5.2): a new size moves the package to that category at the account's agreed rate.
      if (o.service === 'business' && (u.tier || (u.size && u.size !== pkg.size))) {
        const tiers = MDM.pricing.businessTiers(s);
        const t = u.tier ? tiers.find(x => x.value === u.tier) : (tiers.find(x => x.size === u.size && acc && acc.rates && acc.rates[x.value] != null) || tiers.find(x => x.size === u.size));
        if (t) { if (pkg.tier !== t.value) o.changes = (o.changes || []).concat([{ at: now(), by, field: 'package ' + pkg.id + ' size category', from: pkg.tier || '', to: t.value }]); pkg.tier = t.value; pkg.tierRate = MDM.pricing.businessRate(acc, t.value, s); if (!u.size) u.size = t.size; again[pkg.id] = true; }
      }
      if (u.size && u.size !== pkg.size) { u.from = pkg.size; again[pkg.id] = true; }
      if (u.size && u.size !== pkg.size) o.changes = (o.changes || []).concat([{ at: now(), by, field: 'package ' + pkg.id + ' size', from: pkg.size, to: u.size }]);
      if (u.size) pkg.size = u.size;
      if (u.dims) pkg.dims = u.dims;
      pkg.sizeSource = by && by.indexOf('driver') === 0 ? 'driver' : 'operator';
    });
    // Only those packages are priced again (24/11/2026: one category change used to price every package of the order at today's
    // rate card): the others keep the price they were booked at, as when a package is added.
    const priced = {};
    MDM.pricing.quote({ service: o.service, packages: o.packages.filter(k => again[k.id] || !k.price) }, s).packages.forEach(k => { priced[k.id] = k.price; });
    o.packages = o.packages.map(k => (priced[k.id] ? Object.assign({}, k, { price: priced[k.id] }) : k));
    if (Object.keys(again).length) tierInStep(o);
    recalc(o);
    const changed = Object.keys(sizes).filter(id => sizes[id] && sizes[id].from && sizes[id].size && sizes[id].from !== sizes[id].size).map(id => MDM.pricing.sizeLabel(sizes[id].from) + ' to ' + MDM.pricing.sizeLabel(sizes[id].size));
    if (o.totals.total !== before || changed.length) {
      priceHistory(o, before, o.totals.total, 'Package category changed' + (changed.length ? ': ' + changed.join(', ') : ''), by);
      pushEvent(o, makeEvent('size_updated', 'Package category changed' + (changed.length ? ' (' + changed.join(', ') + ')' : '') + (o.totals.total !== before ? ', price ' + fmt(before) + ' to ' + fmt(o.totals.total) : ''), by, o.pricing && o.pricing.status === 'confirmed' ? 'public' : 'internal'));
    }
  }
  // addPackage(orderId, { size | tier, description, fragile, photoId, stopId, by }): a package on top of the booked ones (client,
  // 20/11/2026: "if customer hands over additional package when driver arrives for collection"), added by the driver or the office.
  // It is collected and delivered with the package it joins (the one of stopId, else the first), at the price of its own size; a
  // business order's at the account's rate for its size category.
  function addPackage(orderId, p) {
    p = p || {};
    const o = orderOrThrow(orderId);
    if (['delivered', 'cancelled', 'returned'].indexOf(o.status) >= 0) throw new StoreError('transition', 'This order is already ' + MDM.STATUS[o.status].label.toLowerCase());
    if ((o.packages || []).length >= 60) throw new StoreError('validation', 'This order has too many packages already');
    const s = settings(), by = p.by || 'admin', byDriver = String(by).indexOf('driver:') === 0;
    const stops = (o.route && o.route.stops) || [];
    const at = p.stopId ? stops.find(x => x.id === p.stopId && x.type === 'pickup') : null;
    const idsOf = x => (x.packageIds || [x.packageId]).filter(Boolean);
    const base = (at && (o.packages || []).find(k => idsOf(at).indexOf(k.id) >= 0)) || (o.packages || [])[0];
    if (!base) throw new StoreError('validation', 'This order has no package to add to');
    let size = MDM.pricing.SIZES[p.size] ? p.size : null, tier = null, tierRate = null;
    if (o.service === 'business') {
      const acc = readCol('business_accounts').find(a => a.id === o.accountId), t = MDM.pricing.businessTiers(s).find(x => x.value === (p.tier || base.tier));
      if (!t) throw new StoreError('validation', 'Choose the package size');
      tier = t.value; size = t.size; tierRate = MDM.pricing.businessRate(acc, tier, s);
    }
    if (!size) throw new StoreError('validation', 'Choose the package category');
    const pkg = Object.assign({}, base, { id: MDM.id('pkg'), size, description: String(p.description || '').trim().slice(0, 200), fragile: !!p.fragile, needsVehicle: false,
      underOneFt: o.service === 'business' ? size === 'bag' : size !== 'xl', photoId: p.photoId || null, collectionPhotoId: null, sizeSource: byDriver ? 'driver' : 'operator', shop: null, notes: '', addedAt: now(), addedBy: by });
    delete pkg.price; delete pkg.tier; delete pkg.tierRate; delete pkg.photoSource;
    if (p.photoId && byDriver) pkg.photoSource = 'driver';
    if (tier) { pkg.tier = tier; pkg.tierRate = tierRate; }
    const priced = MDM.pricing.quote({ service: o.service, packages: [pkg] }, s).packages[0];
    const before = o.totals.total;
    o.packages = (o.packages || []).concat([priced]);
    // With a route already made, it joins its collection and its delivery, so the driver counts and hands it over with the rest.
    const pick = at || stops.find(x => x.type === 'pickup' && idsOf(x).indexOf(base.id) >= 0);
    const drop = stops.find(x => x.type === 'dropoff' && idsOf(x).indexOf(base.id) >= 0);
    [pick, drop].forEach(x => { if (x) x.packageIds = idsOf(x).concat([priced.id]); });
    recalc(o);
    if (!(o.pricing && o.pricing.status === 'confirmed')) o.estimate = MDM.pricing.estimateRange(o.packages, s, o.service, o.extraCollections);
    const name = tier ? ((MDM.pricing.businessTiers(s).find(x => x.value === tier) || {}).label || tier) : MDM.pricing.sizeLabel(size);
    priceHistory(o, before, o.totals.total, 'added a package: ' + name, by);
    pushEvent(o, makeEvent('package_added', 'Package added' + (byDriver ? ' at collection' : '') + ': ' + name + (pkg.description ? ', ' + pkg.description : '') + ' (' + fmt(priced.price.lineTotal) + ')', by, 'public'));
    invoiceFollows(o, before, by);
    return save(o);
  }
  // ---- Package information corrected after booking (client, 24/11/2026: "After placing the orders, sometime we have to update some
  // package information") ------------------------------------------------------------------------------------------------------------
  // A single business order names its size category in its details (details.tier, printed with the order's details): it follows the
  // packages while they are all one category and is left empty when they are not (each package row then says its own).
  function tierInStep(o) {
    const all = (o.packages || []).map(k => k.tier);
    if (!o.details || o.details.tier == null || !all.length || all.some(v => !v)) return;
    const tier = all.every(v => v === all[0]) ? all[0] : '';
    if (tier !== o.details.tier) o.details = Object.assign({}, o.details, { tier });
  }
  // An order already paid keeps its price: another size category, or one package fewer, would leave what was paid wrong.
  function priceStillOpen(o) { const st = (o.payment || {}).status; if (st === 'paid' || st === 'refunded') throw new StoreError('validation', 'This order is already ' + st + ': its price cannot change here'); }
  // editPackage(orderId, packageId, patch, { by, remarks }): patch carries only what changes.
  //   description, fragile   what the package is, as the label, the driver's job and a business invoice line print it
  //   tier                   a business or bulk order's size category: this package alone is priced again, at the account's rate (as
  //                          addPackage prices the one it adds); the others keep the price they were booked at. A customer order's
  //                          category (Bag, Box, XL) changes through updatePackages, the office's "Change category", not here.
  //   reference, cod         a business or bulk order's reference and cash to collect (0 for none). They belong to the whole order
  //                          and travel in the same call, so the office's dialog is saved as one change.
  // Until the order is delivered, returned or cancelled; the cash only while none of it is recorded, a size category only while the
  // order is not paid. Words, reference and cash never touch the price. The same edit again writes nothing.
  function editPackage(orderId, packageId, patch, p) {
    p = p || {}; patch = patch || {};
    const o = orderOrThrow(orderId);
    if (['delivered', 'cancelled', 'returned'].indexOf(o.status) >= 0) throw new StoreError('transition', 'This order is already ' + MDM.STATUS[o.status].label.toLowerCase());
    if (o.service === 'store') throw new StoreError('validation', 'E-store orders keep their packages');
    const idx = (o.packages || []).findIndex(k => k.id === packageId);
    if (idx < 0) throw new StoreError('not_found', 'This package is no longer on the order');
    const s = settings(), by = p.by || 'admin', business = o.service === 'business', before = o.totals.total;
    const txt = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    // mine: what changed on this package; whole: what changed for the whole order.
    const pkg = Object.assign({}, o.packages[idx]), changes = [], mine = [], whole = [];
    const log = (field, from, to) => changes.push({ at: now(), by, field, from: from == null ? '' : from, to });
    if (patch.description != null && txt(patch.description, 200) !== (pkg.description || '')) {
      const v = txt(patch.description, 200);
      log('package ' + pkg.id + ' description', pkg.description || '', v); mine.push(v ? 'contents "' + v + '"' : 'contents removed'); pkg.description = v;
    }
    if (patch.fragile != null && !!patch.fragile !== !!pkg.fragile) { log('package ' + pkg.id + ' fragile', !!pkg.fragile, !!patch.fragile); mine.push(patch.fragile ? 'fragile' : 'not fragile'); pkg.fragile = !!patch.fragile; }
    if (patch.size != null && patch.size !== '' && patch.size !== pkg.size && !(business && patch.tier)) throw new StoreError('validation', 'Change the category of this package with "Change category"');
    let sized = '';
    if (patch.tier != null && patch.tier !== '' && patch.tier !== pkg.tier) {
      if (!business) throw new StoreError('validation', 'Only a business order has size categories');
      priceStillOpen(o);
      const tiers = MDM.pricing.businessTiers(s), t = tiers.find(x => x.value === patch.tier), from = tiers.find(x => x.value === pkg.tier);
      if (!t) throw new StoreError('validation', 'Choose the package size');
      log('package ' + pkg.id + ' size category', pkg.tier || '', t.value);
      if (t.size !== pkg.size) log('package ' + pkg.id + ' size', pkg.size, t.size);
      sized = (from ? from.label : MDM.pricing.sizeLabel(pkg.size)) + ' to ' + t.label;
      const acc = readCol('business_accounts').find(a => a.id === o.accountId);
      Object.assign(pkg, { tier: t.value, tierRate: MDM.pricing.businessRate(acc, t.value, s), size: t.size, underOneFt: t.size === 'bag', sizeSource: String(by).indexOf('driver') === 0 ? 'driver' : 'operator' });
      pkg.price = MDM.pricing.quote({ service: o.service, packages: [pkg] }, s).packages[0].price;   // this package only
    }
    o.packages = o.packages.map((k, i) => (i === idx ? pkg : k));
    if (patch.reference != null) {
      const ref = txt(patch.reference, 80), cur = String((o.details || {}).reference || '');
      if (ref !== cur) {
        if (!o.accountId) throw new StoreError('validation', 'Only a business order has a reference to change here');
        log('details.reference', cur, ref); whole.push(ref ? 'reference ' + ref : 'reference removed');
        o.details = Object.assign({}, o.details, { reference: ref });
        // A single business order's packages carry a copy (package.notes, which the label prints when the order has none).
        o.packages = o.packages.map(k => (k.notes != null ? Object.assign({}, k, { notes: ref }) : k));
      }
    }
    let cash = '';
    if (patch.cod != null && patch.cod !== '') {
      const amount = Math.round(Number(patch.cod)), cur = o.cod && o.cod.amount > 0 ? Math.round(o.cod.amount) : 0;
      if (!(amount >= 0)) throw new StoreError('validation', 'Enter the cash to collect, 0 for none');
      if (amount !== cur) {
        if (!o.accountId) throw new StoreError('validation', 'Cash on delivery is for business orders');
        if (o.cod && o.cod.status && o.cod.status !== 'pending') throw new StoreError('transition', 'The cash for this order is already recorded');
        log('cod.amount', cur, amount);
        o.cod = amount > 0 ? Object.assign({ status: 'pending', collectedAmount: null }, o.cod, { amount }) : null;
        cash = amount > 0 ? 'cash to collect ' + (cur ? fmt(cur) + ' to ' : '') + fmt(amount) : 'no cash to collect (was ' + fmt(cur) + ')';
        whole.push(cash);
      }
    }
    if (!changes.length) return clone(o);
    o.changes = (o.changes || []).concat(changes);
    const confirmed = !!(o.pricing && o.pricing.status === 'confirmed'), n = idx + 1;
    if (sized) {
      tierInStep(o);
      recalc(o);
      if (!confirmed) o.estimate = MDM.pricing.estimateRange(o.packages, s, o.service, o.extraCollections);
      // The wording "Change category" writes (applySizes): the office's list of category changes and the customer's price read it.
      priceHistory(o, before, o.totals.total, 'Package category changed: ' + sized, by);
      pushEvent(o, makeEvent('size_updated', 'Package category changed (' + sized + ')' + (o.totals.total !== before ? ', price ' + fmt(before) + ' to ' + fmt(o.totals.total) : ''), by, confirmed ? 'public' : 'internal'));
    }
    const remarks = txt(p.remarks, 200);
    if (mine.length || whole.length) pushEvent(o, makeEvent('package_updated', (mine.length ? 'Package ' + n + ' updated: ' + mine.join(', ') + (whole.length ? '. For the whole order: ' : '') : 'Order updated: ') + whole.join(', ') + (remarks ? ' (' + remarks + ')' : ''), by, 'internal'));
    // Whoever carries it reads the new details on the job; the business hears when our office changes the cash its receiver pays.
    const told = [mine.concat(sized ? ['size ' + sized] : []).join(', '), whole.join(', ')];
    if (o.driverId && MDM.ACTIVE_STATUSES.indexOf(o.status) >= 0 && String(by).indexOf('driver:') !== 0) notifyStaff(o, 'driver', 'Package details changed', (told[0] ? 'package ' + n + ': ' + told[0] : '') + (told[0] && told[1] ? '; ' : '') + told[1]);
    if (cash && String(by).indexOf('business:') !== 0) notifyStaff(o, 'business', 'Cash to collect changed', cash + ', changed by our office');
    if (sized) invoiceFollows(o, before, by);
    return save(o);
  }
  // Why a package cannot come off its order, or null when it can: the rule store.removePackage keeps, and the one the office's
  // order page reads (MDM.packageRemovable) to offer "Remove" on a package.
  function removalBlock(o, pkg) {
    const no = (code, message) => ({ code, message });
    if (!pkg) return no('not_found', 'This package is no longer on the order');
    if (['delivered', 'cancelled', 'returned'].indexOf(o.status) >= 0) return no('transition', 'This order is already ' + MDM.STATUS[o.status].label.toLowerCase());
    if (MDM.CANCELLABLE.indexOf(o.status) < 0) return no('transition', o.status === 'failed' ? 'Decide the failed attempt first' : 'The packages are already collected');
    if (o.service === 'store') return no('validation', 'E-store orders keep their packages');
    if ((o.packages || []).length < 2) return no('validation', 'This is the only package: cancel the order instead');
    if (pkg.shop) return no('validation', 'This package carries the shopping: it cannot be removed');
    const st = (o.payment || {}).status;
    if (st === 'paid' || st === 'refunded') return no('validation', 'This order is already ' + st + ': its price cannot change here');
    const idsOf = x => (x.packageIds || [x.packageId]).filter(Boolean);
    const pick = ((o.route && o.route.stops) || []).find(x => x.type === 'pickup' && idsOf(x).indexOf(pkg.id) >= 0);
    if (pick && pick.status === 'done') return no('transition', 'This package is already collected');
    // Without a route yet, the collection point it is counted at, as buildStops will group them: an extra stop, the shop, else the
    // address it is collected from.
    const extraIds = (o.extraCollections || []).map(c => c.id);
    const point = k => (k.collectionId && extraIds.indexOf(k.collectionId) >= 0 ? 'extra|' + k.collectionId
      : o.service === 'shop' && k.shop ? 'pickup|' + (k.shop.address || MDM.shopName(k.shop)) + '|' + (k.shop.zone || 'male')
      : 'pickup|' + ((k.pickup || {}).address || '') + '|' + ((k.pickup || {}).zone || 'male'));
    if (pick ? idsOf(pick).length < 2 : !o.packages.some(k => k.id !== pkg.id && point(k) === point(pkg))) return no('validation', 'It is the only package at that collection: the driver would go there for nothing');
    return null;
  }
  MDM.packageRemovable = (o, pkg) => !!o && !removalBlock(o, pkg);
  // removePackage(orderId, packageId, { by, reason }): a package booked by mistake comes off the order while it is still to collect.
  // The total goes down by exactly what that package's row showed and the other rows keep their amounts; the driver's stops stay
  // the same stops (same ids), without this package.
  function removePackage(orderId, packageId, p) {
    p = p || {};
    const o = orderOrThrow(orderId);
    const idx = (o.packages || []).findIndex(k => k.id === packageId), pkg = (o.packages || [])[idx];
    const no = removalBlock(o, pkg); if (no) throw new StoreError(no.code, no.message);
    const reason = String(p.reason || '').trim().slice(0, 200);
    if (!reason) throw new StoreError('validation', 'Say why the package is removed');
    const s = settings(), by = p.by || 'admin', before = o.totals.total, whole = v => Math.round(Number(v) || 0);
    // A price our team confirmed is read in the package rows (pricing.packageAmounts), a confirmation of the total shared out between
    // them. It is written again as each remaining package's own difference, so those rows keep the amounts they show.
    const shown = MDM.pricing.packageAmounts(o), gone = shown.amounts[idx];
    if (Object.keys(shown.folded).length) {
      const split = {}; let diff = 0;
      o.packages.forEach((k, i) => { if (i === idx) return; const d = shown.amounts[i] - whole(k.price && k.price.lineTotal); if (d) { split[k.id] = d; diff += d; } });
      const old = (o.fees.adjustments || []).find(a => shown.folded[a.id]);
      const adjs = (o.fees.adjustments || []).filter(a => !shown.folded[a.id]);
      if (Object.keys(split).length) adjs.push({ id: MDM.id('adj'), preset: 'quote', label: 'Price confirmation', amount: diff, at: now(), by, remarks: (old && old.remarks) || '', confirm: true, split });
      o.fees = Object.assign({}, o.fees, { adjustments: adjs });
    }
    o.packages = o.packages.filter(k => k.id !== pkg.id);
    const stops = (o.route && o.route.stops) || [], idsOf = x => (x.packageIds || [x.packageId]).filter(Boolean);
    if (stops.length) {
      // It comes off its collection and its delivery; a delivery left with nothing to hand over goes.
      const kept = stops.map(x => { if (idsOf(x).indexOf(pkg.id) < 0) return x; const ids = idsOf(x).filter(id => id !== pkg.id); return Object.assign({}, x, { packageIds: ids, packageId: x.packageId === pkg.id ? ids[0] || null : x.packageId }); })
        .filter(x => x.type !== 'dropoff' || idsOf(x).length);
      o.route = Object.assign({}, o.route, { stops: kept });
      if (kept.length < stops.length) {
        const drops = kept.filter(x => x.type === 'dropoff'), open = kept.filter(x => x.status !== 'done' && x.status !== 'skipped');
        drops.forEach((x, i) => { x.label = drops.length > 1 ? 'Delivery ' + (i + 1) : 'Delivery'; });
        o.route.polyline = MDM.geo.routeThrough(open.length >= 2 ? open : kept.filter(x => x.status !== 'skipped'));
      }
    }
    tierInStep(o);
    recalc(o);
    if (o.totals.total < 0) throw new StoreError('validation', 'The price would go below zero: change the price rows first');
    if (!(o.pricing && o.pricing.status === 'confirmed')) o.estimate = MDM.pricing.estimateRange(o.packages, s, o.service, o.extraCollections);
    const name = (pkg.tier ? (MDM.pricing.businessTiers(s).find(x => x.value === pkg.tier) || {}).label || pkg.tier : MDM.pricing.sizeLabel(pkg.size)) + (pkg.description ? ', ' + pkg.description : '');
    const left = o.packages.length + ' package' + (o.packages.length > 1 ? 's' : '');
    o.changes = (o.changes || []).concat([{ at: now(), by, field: 'package ' + pkg.id + ' removed', from: name, to: '' }]);
    priceHistory(o, before, o.totals.total, 'removed a package: ' + name + ' (' + reason + ')', by);
    pushEvent(o, makeEvent('package_removed', 'Package removed: ' + name + ' (' + fmt(gone) + ')', by, 'public'));
    pushEvent(o, makeEvent('note', 'Package removed: ' + reason, by, 'internal'));
    if (o.driverId && MDM.ACTIVE_STATUSES.indexOf(o.status) >= 0) notifyStaff(o, 'driver', 'Package removed', name + ' is off the order: now ' + left + ' to collect');
    return save(o);
  }
  // addReceipt(orderId, { shop: 'main' | <collection id>, amount, note, photoId, by }): another receipt from a shop of the order,
  // added from the driver's phone (client, 20/11/2026: the driver goes to a second shop when the first does not have it all) or by the
  // office. The first receipt comes with the shopping itself (setStop); the shopping fee follows the receipts (pricing.shopBase).
  function addReceipt(orderId, r) {
    r = r || {};
    const o = orderOrThrow(orderId);
    if (['cancelled', 'returned'].indexOf(o.status) >= 0) throw new StoreError('transition', 'This order is ' + MDM.STATUS[o.status].label.toLowerCase());
    const amount = Math.round(Number(r.amount) || 0), by = r.by || 'admin';
    if (!(amount > 0)) throw new StoreError('validation', 'Enter the total of the receipt');
    const list = shopsOf(o), x = list.find(k => k.key === (r.shop || 'main')) || (list.length === 1 && !r.shop ? list[0] : null);
    if (!x) throw new StoreError('validation', 'This order has no shop to add a receipt to');
    if (!(x.shop.receiptTotal > 0)) throw new StoreError('validation', 'Record the shopping first, with its receipt');
    if ((x.shop.extraReceipts || []).length >= 12) throw new StoreError('validation', 'Too many receipts on this shop');
    const before = o.totals.total;
    x.shop.extraReceipts = (x.shop.extraReceipts || []).concat([{ id: MDM.id('rcp'), amount, note: String(r.note || '').trim().slice(0, 120), photoId: r.photoId || null, at: now(), by }]);
    recalc(o);
    priceHistory(o, before, o.totals.total, 'added receipt ' + fmt(amount) + ' at ' + MDM.shopName(x.shop), by);
    pushEvent(o, makeEvent('receipt_added', 'Another receipt at ' + MDM.shopName(x.shop) + ': ' + fmt(amount), by, 'public'));
    if (o.status === 'delivered' && o.totals.total !== before && o.settlement && (o.settlement.status !== 'settled' || !o.settlement.balance)) settleShop(o);
    invoiceFollows(o, before, by);
    return save(o);
  }
  function updatePackages(orderId, sizes, by) { const o = orderOrThrow(orderId); const before = o.totals.total; applySizes(o, sizes, by); invoiceFollows(o, before, by); return save(o); }
  // resolveFailure: the operator's decision on a failed collection or delivery.
  function resolveFailure(orderId, p) {
    const o = orderOrThrow(orderId);
    const failed = (o.route && o.route.stops || []).filter(x => x.status === 'failed');
    const by = p.by || 'admin';
    const resetFailed = () => failed.forEach(s => { s.status = 'pending'; s.attempts = (s.attempts || 0) + 1; s.failReason = null; s.failedAt = null; });
    const backTo = () => { const pickups = o.route.stops.filter(s => s.type === 'pickup'), done = pickups.filter(s => s.status === 'done').length; return pickups.length && done === pickups.length ? 'collected' : done ? 'on_the_way' : 'dispatched'; };
    if (p.action === 'reschedule') {
      resetFailed();
      o.schedule = Object.assign({}, o.schedule, { rescheduledFor: p.when || '' });
      setStatus(o, backTo(), 'rescheduled', 'Rescheduled' + (p.when ? ' for ' + p.when : '') + (p.remarks ? ' (' + p.remarks + ')' : ''), by);
    } else if (p.action === 'reassign') {
      resetFailed();
      const d = readCol('drivers').find(x => x.id === p.driverId); if (!d) throw new StoreError('validation', 'Choose a driver');
      const prev = o.driverId; o.driverId = d.id;
      setStatus(o, backTo() === 'collected' ? 'collected' : 'assigned', 'reassigned', 'Reassigned to ' + d.name + (p.remarks ? ' (' + p.remarks + ')' : ''), by);
      if (prev && prev !== d.id) releaseDriverIfIdle(prev, o.id);
    } else if (p.action === 'return') {
      if (!failed.length) throw new StoreError('validation', 'No failed stop to return');
      const pickup = o.route.stops.find(x => x.type === 'pickup') || o.route.stops[0];
      failed.forEach(s => { s.status = 'skipped'; });
      o.route.stops.push({ id: MDM.id('stp'), packageId: failed[0].packageId, packageIds: failed[0].packageIds || [failed[0].packageId], type: 'return', label: 'Return to sender', address: pickup.address, landmark: pickup.landmark || '', zone: pickup.zone, lat: pickup.lat, lng: pickup.lng, contact: pickup.contact, status: 'pending', at: null, attempts: 0 });
      o.route.polyline = MDM.geo.routeThrough(o.route.stops.filter(x => x.status !== 'done' && x.status !== 'skipped'));
      setStatus(o, 'out_for_delivery', 'return_added', 'Returning the package to the sender' + (p.remarks ? ' (' + p.remarks + ')' : ''), by);
    } else if (p.action === 'contact') {
      pushEvent(o, makeEvent('contacted', 'We are contacting you about this order' + (p.remarks ? ': ' + p.remarks : ''), by, 'public'));
    } else if (p.action === 'cancel') {
      cancelOn(o, p.remarks || 'Could not be completed', by);
    }
    return save(o);
  }
  // ---- The photos of a step (client, 21/11/2026: a driver photographed the wrong package for an order) --------------------------
  // One file can be in several places of an order at once: a photo of two packages together is on the stop and on both packages, a
  // shop's receipt is also the proof of the shopping. photoOnOrder(o, id) → the order still points to it: from a stop, a package, a
  // shop's receipts or a charge that is not voided.
  const stopsOf = o => (o && o.route && o.route.stops) || [];
  function shopAt(o, s) {
    const pkg = (o.packages || []).find(k => k.id === s.packageId), extra = s.collectionId ? (o.extraCollections || []).find(c => c.id === s.collectionId) : null;
    return pkg && pkg.shop ? pkg.shop : extra && extra.shop ? extra.shop : null;
  }
  function photoOnOrder(o, id) {
    if (!o || !id) return false;
    return stopsOf(o).some(s => s.proofPhotoId === id || (s.proofPhotoIds || []).indexOf(id) >= 0 || s.photoId === id || s.receiptPhotoId === id || s.failPhotoId === id)
      || (o.packages || []).some(k => k.collectionPhotoId === id || k.photoId === id)
      || shopsOf(o).some(x => x.shop.receiptPhotoId === id || (x.shop.extraReceipts || []).some(r => r && r.photoId === id))
      || (o.charges || []).some(c => c.photoId === id && !c.void);
  }
  MDM.photoOnOrder = photoOnOrder;
  // What the office may take off an order (removePhoto): a proof of collection or delivery and the photo of a failed attempt, always;
  // a receipt or a Maldivian Cargo bill only once nothing on the order rests on it (an undo left it behind). Never a transfer slip,
  // a document or a photo the customer sent. photoKept(o, file) → why it stays, or '' when it may go.
  const PHOTO_WORD = { proof_collection: 'Proof of collection', proof: 'Proof of delivery', failed: 'Failed attempt', receipt: 'Shop receipt', cargo_bill: 'Maldivian Cargo bill' };
  function photoKept(o, f) {
    if (f.orderId && f.orderId !== o.id) return 'This photo belongs to another order';
    if (['proof_collection', 'proof', 'failed'].indexOf(f.kind) >= 0) return '';
    if (['receipt', 'cargo_bill'].indexOf(f.kind) < 0) return 'Only the photo of a collection, a delivery or a failed attempt can be removed';
    return photoOnOrder(o, f.id) ? 'An amount on this order rests on this ' + (f.kind === 'receipt' ? 'receipt' : 'bill') + ': it stays' : '';
  }
  MDM.photoRemovable = (o, f) => !!o && !!f && f.orderId === o.id && !photoKept(o, f);
  // The step undoStep takes back: the latest collection or delivery marked done, never a return. stepPhotoIds(o) → the photos that
  // step lets go of: the proofs of the collection with each package's own, a shop's receipts, or the proof of delivery. The office's
  // page and the store both read them here.
  function lastDoneStop(o) { return stopsOf(o).filter(x => x.status === 'done' && x.type !== 'return').sort((a, b) => (String(a.at || '') < String(b.at || '') ? -1 : 1)).pop() || null; }
  function stepPhotoIds(o) {
    const s = lastDoneStop(o); if (!s) return [];
    if (s.type !== 'pickup') return s.photoId ? [s.photoId] : [];
    const here = (o.packages || []).filter(k => (s.packageIds || [s.packageId]).indexOf(k.id) >= 0), sh = s.shop ? shopAt(o, s) : null;
    return [s.proofPhotoId].concat(s.proofPhotoIds || [], here.map(k => k.collectionPhotoId), [s.receiptPhotoId, sh && sh.receiptPhotoId], ((sh && sh.extraReceipts) || []).map(r => r && r.photoId))
      .filter((id, i, a) => id && a.indexOf(id) === i);
  }
  MDM.stepPhotoIds = stepPhotoIds;
  // Takes every pointer to a photo off the order (a copy from orderOrThrow) → { n, stop }: how many there were and the stop it was a
  // proof of. The next photo of a collection becomes its first, the one the office prices from; a package keeps a photo the customer
  // sent (only a photo the driver's collection put there goes).
  function unlinkPhoto(o, id) {
    let n = 0, stop = null;
    stopsOf(o).forEach(s => {
      const ids = s.proofPhotoIds || (s.proofPhotoId ? [s.proofPhotoId] : []);
      if (ids.indexOf(id) >= 0 || s.proofPhotoId === id) { s.proofPhotoIds = ids.filter(x => x !== id); s.proofPhotoId = s.proofPhotoIds[0] || null; n++; stop = stop || s; }
      ['photoId', 'receiptPhotoId', 'failPhotoId'].forEach(k => { if (s[k] === id) { s[k] = null; n++; stop = stop || s; } });
    });
    (o.packages || []).forEach(k => {
      if (k.collectionPhotoId === id) { k.collectionPhotoId = null; n++; }
      if (k.photoId === id && k.photoSource === 'driver') { k.photoId = null; k.photoSource = null; n++; }
    });
    (o.charges || []).forEach(c => { if (c.photoId === id) { c.photoId = null; n++; } });
    return { n, stop };
  }
  // takePhotos(o, ids, why, by, { strict, stop }) → true when something changed. The part removePhoto and an undo with its photos
  // share: each file comes off the order everywhere, one internal event says which and why (the customer is told nothing), then the
  // rows are deleted with the store's own remove (the live service deletes the stored picture with the row). A row that is already
  // gone only has its pointers cleared; a photo that belongs to no order (one photo for a whole bulk order) stays for the others.
  // strict: a photo that may not go is refused; without it (the undo) it is left where it is.
  function takePhotos(o, ids, why, by, opts) {
    opts = opts || {};
    const taken = [];
    ids.filter((id, i, a) => id && a.indexOf(id) === i).forEach(id => {
      const f = readCol('files').find(x => x.id === id) || null;
      const no = f ? photoKept(o, f) : '';
      if (no) { if (opts.strict) throw new StoreError('validation', no); return; }
      const was = unlinkPhoto(o, id), mine = !!f && f.orderId === o.id;
      if (!was.n && !mine) return;
      const stop = was.stop || opts.stop || null;
      taken.push({ id, mine, stop, name: f ? f.name || '' : '', what: f ? PHOTO_WORD[f.kind] : stop ? (stop.type === 'pickup' ? PHOTO_WORD.proof_collection : PHOTO_WORD.proof) : 'Proof' });
    });
    if (!taken.length) return false;
    const names = taken.map(t => t.name).filter(Boolean).join(', '), gone = taken.some(t => t.mine);
    const label = (taken.length > 1 ? taken.length + ' photos' : taken[0].what + ' photo') + (gone ? ' removed' : ' taken off this order') + (names ? ' (' + names + ')' : '') + ': ' + why;
    pushEvent(o, makeEvent('photo_removed', label, by, 'internal', { stopId: (taken.find(t => t.stop) || { stop: {} }).stop.id || null, fileIds: taken.map(t => t.id) }));
    taken.filter(t => t.mine).forEach(t => remove('files', t.id));
    return true;
  }
  // undoStep: the office takes back the last collection or delivery a driver marked done by mistake (client, 01/11/2026: a postponed
  // delivery was marked delivered). The stop is open again and the order goes back to the step before it; what that step recorded goes
  // with it: the charges entered there are voided, cash on delivery is pending again (unless it has reached the office), an invoice it
  // sent goes back to pending, and the photos come off the stop and the packages. Then the office reschedules or reassigns as usual.
  // The photos stay on file unless the office says to remove them with the step (p.removePhotos, client 21/11/2026: the photo of
  // the wrong package); the page names their ids too (p.photoIds) so the live service loads those rows, and the store works them
  // out again by itself (stepPhotoIds). The driver is told that the step is to do again, with a new photo.
  function undoStep(orderId, p) {
    p = p || {};
    const o = orderOrThrow(orderId);
    const by = p.by || 'admin', reason = String(p.reason || '').trim();
    if (!reason) throw new StoreError('validation', 'Say why the step is taken back');
    if (['cancelled', 'returned'].indexOf(o.status) >= 0) throw new StoreError('transition', 'This order is already ' + MDM.STATUS[o.status].label.toLowerCase());
    const s = lastDoneStop(o);
    if (!s) throw new StoreError('transition', 'There is no collection or delivery to take back');
    const drop = s.type !== 'pickup';
    if (drop && o.cod && ['with_office', 'remitted'].indexOf(o.cod.status) >= 0) throw new StoreError('transition', 'The cash for this delivery is already with the office');
    const photoIds = p.removePhotos ? stepPhotoIds(o) : [];
    const at = String(s.at || '');
    const stage = drop ? 'delivery' : 'collection';
    (o.charges || []).forEach(c => {
      if (c.void || c.reimbursedAt || c.stage !== stage || String(c.at || '') < at) return;
      if (c.billable) unbillCharge(o, c, by);
      c.void = true; c.voidedAt = now(); c.voidedBy = by; c.voidReason = 'Step taken back: ' + reason;
    });
    s.undone = (s.undone || []).concat([{ at: now(), by, reason, doneAt: s.at, photoId: s.photoId || s.proofPhotoId || null }]);
    s.status = 'pending'; s.at = null; s.arrivedAt = null;
    let next = o.status, label;
    if (drop) {
      Object.assign(s, { handedTo: null, recipientName: '', confirmed: false, photoId: null });
      if (o.cod && ['collected', 'not_collected'].indexOf(o.cod.status) >= 0) o.cod = Object.assign({}, o.cod, { status: 'pending', collectedAmount: null, collectedAt: null, collectedBy: null, variance: null });
      if (o.payment && o.payment.status === 'requested' && !o.payment.upfront && String(o.payment.requestedAt || '') >= at) o.payment = Object.assign({}, o.payment, { status: 'pending', requestedAt: null });
      if (o.settlement && o.settlement.status !== 'settled') o.settlement = null;
      if (o.status === 'delivered') next = 'out_for_delivery';
      label = 'Not delivered yet: the delivery record was taken back';
    } else {
      const here = (o.packages || []).filter(k => (s.packageIds || [s.packageId]).indexOf(k.id) >= 0);
      here.forEach(k => { k.collectionPhotoId = null; if (k.photoSource === 'driver') { k.photoId = null; k.photoSource = null; } });
      Object.assign(s, { proofPhotoId: null, proofPhotoIds: [] });
      if (s.shop) {
        const sh = shopAt(o, s);
        // The receipts added in the price table go with the one they were added to: the shopping is to be recorded again.
        if (sh) { sh.receiptTotal = null; sh.receiptPhotoId = null; if (sh.extraReceipts) sh.extraReceipts = []; recalc(o); }
        s.receiptTotal = null; s.receiptPhotoId = null;
      }
      if (['collected', 'out_for_delivery', 'arrived'].indexOf(o.status) >= 0) next = 'on_the_way';
      label = 'Not collected yet: the collection record was taken back';
    }
    if (next !== o.status) { o.statusHistory = (o.statusHistory || []).concat([{ at: now(), from: o.status, to: next, by, undo: true }]); o.status = next; }
    pushEvent(o, makeEvent('step_undone', label, by, 'public', { stopId: s.id }));
    pushEvent(o, makeEvent('note', 'Taken back: ' + reason, by, 'internal', { stopId: s.id }));
    if (photoIds.length) takePhotos(o, photoIds, reason, by, { stop: s });
    // The driver holding the job is told (client, 21/11/2026): until now the job only came back on the phone, without a word.
    notifyStaff(o, 'driver', drop ? 'Delivery to do again' : s.shop ? 'Shopping to record again' : 'Collection to do again',
      'the office took back the ' + (drop ? 'delivery' : s.shop ? 'shopping' : 'collection') + ' (' + reason + '). ' + (drop ? 'Deliver it again and take a new photo' : s.shop ? 'Record it again with new photos' : 'Collect it again and take a new photo'));
    return save(o);
  }
  // A proof photo added after the step (client, 02/11/2026: a driver forgot it and the office had to undo the delivery to add
  // one): the office adds the photo the driver sent to a collection or delivery that is done, without taking the step back.
  function addStopPhoto(orderId, stopId, p) {
    p = p || {};
    const o = orderOrThrow(orderId);
    const s = ((o.route && o.route.stops) || []).find(x => x.id === stopId); if (!s) throw new StoreError('not_found', 'Stop not found');
    if (s.status !== 'done') throw new StoreError('transition', 'This step is not done yet: the photo goes with it');
    if (!p.photoId) throw new StoreError('validation', 'Choose the photo');
    const by = p.by || 'admin';
    if (s.type === 'pickup') {
      if (s.proofPhotoId) throw new StoreError('validation', 'This collection already has a photo');
      s.proofPhotoId = p.photoId; s.proofPhotoIds = [p.photoId];
      (o.packages || []).filter(k => (s.packageIds || [s.packageId]).indexOf(k.id) >= 0).forEach(k => {
        if (!k.collectionPhotoId) k.collectionPhotoId = p.photoId;
        if (!k.photoId) { k.photoId = p.photoId; k.photoSource = 'driver'; }
      });
    } else {
      if (s.photoId) throw new StoreError('validation', 'This delivery already has a photo');
      s.photoId = p.photoId;
    }
    pushEvent(o, makeEvent('proof_added', (s.type === 'pickup' ? 'Proof of collection' : s.type === 'return' ? 'Proof of return' : 'Proof of delivery') + ' photo added', by, 'internal', { stopId }));
    return save(o);
  }
  // removePhoto: the office removes a photo that should not be on an order (client, 21/11/2026: the wrong package's picture stayed
  // under "Photos and documents" after the collection was undone). It comes off the stop, the packages and the tracking page and the
  // file is deleted, with the reason in the order's activity. The step is not taken back: a done collection or delivery left without
  // a photo takes the right one through addStopPhoto. Removing a photo that is gone already changes nothing.
  function removePhoto(orderId, p) {
    p = p || {};
    const o = orderOrThrow(orderId);
    const by = p.by || 'admin', reason = String(p.reason || '').trim();
    if (!p.photoId) throw new StoreError('validation', 'Choose the photo to remove');
    if (!reason) throw new StoreError('validation', 'Say why the photo is removed');
    return takePhotos(o, [p.photoId], reason, by, { strict: true }) ? save(o) : o;
  }
  function driverRoute(driverId) {
    const mine = liveOrders().filter(o => o.driverId === driverId && ['dispatched', 'on_the_way', 'arrived', 'collected', 'out_for_delivery', 'failed'].indexOf(o.status) >= 0);
    // Priority and express jobs first, then oldest first.
    const rank = o => (o.priority && o.priority.status === 'approved' ? 0 : 1);
    const orders = sortBy(mine, 'createdAt').sort((a, b) => rank(a) - rank(b));
    const stops = [];
    orders.forEach(o => (o.route && o.route.stops || []).forEach(s => stops.push(Object.assign({}, s, { orderId: o.id, code: o.code, orderStatus: o.status }))));
    const open = stops.filter(s => ['done', 'failed', 'skipped'].indexOf(s.status) < 0);
    const done = stops.filter(s => s.status === 'done').sort((a, b) => (a.at || '') < (b.at || '') ? -1 : 1);
    const chain = (done.length ? [done[done.length - 1]] : []).concat(open);
    const polyline = chain.length >= 2 ? MDM.geo.routeThrough(chain) : (chain.length === 1 ? [[chain[0].lat, chain[0].lng]] : []);
    // Business cancellations after collection: the driver still holds the package and has to bring it back (§5.5).
    const returns = liveOrders().filter(o => o.driverId === driverId && o.status === 'cancelled' && o.cancellation && o.cancellation.returnStatus === 'pending');
    return clone({ orders, stops, polyline, returns });
  }

  // ---- Bulk business orders (requirements §10) --------------------------------------------------------------------------
  // A batch is one collection from the business and one child order per receiver, so every delivery stays trackable on its own. A
  // receiver's packages are one order (client, 09/11/2026: a receiver with more bags had to be entered again as a new receiver): the
  // row's other packages (row.more), and the lines of a spreadsheet for the same receiver (sameReceiver).
  // The office's own order form makes one too when it books two or more orders at once (client, 16/11/2026: "submitted as bulk from
  // backend", to be assigned and collected like a bulk order of the business portal). Its rows carry what its cards carry: fragile on
  // every package (row.fragile, more[].fragile), the extra vehicle (row.extraVehicle), and the timing of the form (b.schedule). Each
  // of its cards stays an order of its own (b.separate), as the form lists and prices them: rows for the same receiver are not merged.
  const pkgCount = list => list.reduce((n, o) => n + Math.max(1, (o.packages || []).length), 0);
  function sameReceiver(rows) {
    const out = [], seen = {};
    const key = r => [r.name, normPhone(r.phone) || String(r.phone || '').replace(/\D/g, ''), r.method || 'home', r.address, r.zone, r.boat && r.boat.name, r.boat && r.boat.departureDate, r.cargo && r.cargo.island, r.airport && r.airport.point]
      .map(v => String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, ' ')).join('|');
    rows.filter(Boolean).forEach(r => {
      const k = key(r), g = seen[k];
      if (!g) { out.push(seen[k] = Object.assign({}, r, { more: Array.isArray(r.more) ? r.more.slice() : [] })); return; }
      g.more.push({ tier: r.tier, description: r.description || '', fragile: !!r.fragile }, ...(Array.isArray(r.more) ? r.more : []));
      if (r.extraVehicle) g.extraVehicle = true;
      g.cod = Math.round(Number(g.cod) || 0) + Math.round(Number(r.cod) || 0);
      ['reference', 'instructions'].forEach(f => { const v = String(r[f] || '').trim(); if (v && String(g[f] || '').split(', ').indexOf(v) < 0) g[f] = g[f] ? g[f] + ', ' + v : v; });
    });
    return out;
  }
  // batchSchedule(s) → the timing a bulk order was booked with, or null for "as soon as possible": an advance collection date and time
  // ({ type: 'advance', collectDate, collectTime, deliverDate, deliverTime }) or times with their days ({ type: 'asap', day, deliverTime,
  // collectDay, deliverDay }), as createOrder takes them. Every order of the bulk gets it, so MDM.orderTimes sorts and shows them like single orders.
  function batchSchedule(s) {
    if (!s || typeof s !== 'object') return null;
    const out = { type: s.type === 'advance' ? 'advance' : 'asap' };
    ['collectDate', 'deliverDate', 'day', 'collectDay', 'deliverDay'].forEach(k => { if (/^\d{4}-\d{2}-\d{2}$/.test(String(s[k] || ''))) out[k] = s[k]; });
    ['collectTime', 'deliverTime'].forEach(k => { if (/^\d{1,2}:\d{2}$/.test(String(s[k] || ''))) out[k] = s[k]; });
    return out.type === 'advance' || Object.keys(out).length > 1 ? out : null;
  }
  function createBatch(b) {
    const acc = readCol('business_accounts').find(a => a.id === b.accountId); if (!acc) throw new StoreError('not_found', 'Business account not found');
    const s = settings();
    const col = Object.assign({}, b.collection || {});
    const schedule = batchSchedule(b.schedule);
    const batch = insert('batches', Object.assign({ accountId: acc.id, name: acc.name, serviceLevel: b.serviceLevel || 'normal', collection: col, collectionPointId: col.pointId || null, preferredTime: col.preferredTime || '', notes: b.notes || '', status: 'confirmed', orderIds: [], source: b.source || 'portal', by: b.by || ('business:' + acc.id) },
      schedule ? { schedule } : {}));
    const rows = b.separate ? (b.rows || []).filter(Boolean) : sameReceiver(b.rows || []);
    const ids = rows.map((r, i) => batchOrder(acc, batch, r, i + 1, b.source || 'business', b.by || ('business:' + acc.id), s).id);
    const saved = update('batches', batch.id, { orderIds: ids });
    let pkgs = 0;
    readCol('orders').filter(o => ids.indexOf(o.id) >= 0).forEach(o => {
      const x = clone(o), n = (x.packages || []).length; pkgs += n;
      pushEvent(x, makeEvent('created', 'Order submitted (bulk ' + saved.code + ', ' + (n > 1 ? n + ' packages for receiver ' : 'package ') + x.batchIndex + ' of ' + ids.length + ')', b.by || 'business', 'public')); save(x);
    });
    audit('batch_created', 'Bulk order ' + saved.code + ' with ' + pkgs + ' packages' + (pkgs > ids.length ? ' for ' + ids.length + ' receivers' : ''), b.by || ('business:' + acc.id), { batchId: saved.id });
    return clone(saved);
  }
  // One receiver of a bulk order: its own order with a package each, waiting for the collection from the business, priced at the
  // account's agreed rates.
  function batchOrder(acc, batch, r, index, source, by, s) {
    const col = batch.collection || {};
    const tiers = MDM.pricing.businessTiers(s);
    const tier = r.tier || (acc.tiers && acc.tiers[0]) || 'small';
    const delivery = { method: r.method || 'home', address: r.address || '', zone: r.zone || 'male', landmark: r.landmark || '', recipientName: r.name || '', recipientPhone: r.phone || '', instructions: r.instructions || '', meetAt: 'door', boat: r.boat || null, cargo: r.cargo || null, airport: r.airport || null };
    const end = deliveryEndpoint(delivery);
    const list = [{ tier, size: r.size, description: r.description, fragile: r.fragile }].concat((Array.isArray(r.more) ? r.more : []).slice(0, 49).map(m => ({ tier: (m && m.tier) || tier, description: m && m.description, fragile: m && m.fragile })));
    // The extra vehicle asked for when booking (as createOrder marks it): the boxes and XL packages need one; its charge is added
    // when the office confirms it.
    const pkgs = list.map(p => {
      const size = p.size || (tiers.find(t => t.value === p.tier) || {}).size || 'bag';
      return { id: MDM.id('pkg'), size, tier: p.tier, tierRate: MDM.pricing.businessRate(acc, p.tier, s), description: String(p.description || '').trim(), underOneFt: size === 'bag', fragile: !!p.fragile, needsVehicle: !!r.extraVehicle && (size === 'box' || size === 'xl'),
        pickup: { address: col.address, zone: col.zone, landmark: col.landmark || '', contact: { name: col.contactName, phone: col.contactPhone } }, dropoff: end };
    });
    const q = MDM.pricing.quote({ service: 'business', packages: pkgs }, s);
    const rateNames = pkgs.map(p => (tiers.find(t => t.value === p.tier) || {}).label || p.tier).filter((v, i, a) => a.indexOf(v) === i);
    const cod = Math.round(Number(r.cod) || 0);
    return insert('orders', {
      source, requestType: 'bulk', service: 'business', serviceLevel: batch.serviceLevel || 'normal', accountId: acc.id, batchId: batch.id, batchIndex: index,
      customerId: null, customer: { name: acc.name, phone: acc.phone, email: acc.email || '', notify: 'whatsapp' },
      collection: col, delivery: Object.assign({}, delivery, { address: delivery.method === 'home' ? delivery.address : (r.address || end.address), zone: end.zone }),
      details: { reference: r.reference || '' }, documents: [], packages: q.packages, fees: q.fees, totals: q.totals,
      estimate: { min: q.totals.total, max: q.totals.total }, pricing: { status: 'confirmed', confirmedAt: now(), confirmedBy: 'system', remarks: 'Business rate' + (rateNames.length > 1 ? 's' : '') + ': ' + rateNames.join(', '), history: [] },
      schedule: batch.schedule ? Object.assign({}, batch.schedule) : { type: 'asap' }, payment: { method: 'invoice', status: 'invoiced' }, cod: cod > 0 ? { amount: cod, status: 'pending', collectedAmount: null } : null, charges: [],
      extraVehicle: pkgs.some(p => p.needsVehicle),
      priority: { level: 'normal', status: 'none', requests: [] }, cancellation: { status: 'none' }, changes: [], statusHistory: [{ at: now(), from: null, to: 'confirmed', by }],
      status: 'confirmed', driverId: null, collectorId: batch.collectorId || null, route: { stops: [], polyline: [] }, events: [], notes: [], trackToken: trackSecret() });
  }
  // A driver collects a bulk order (client, 02/11/2026): the office names the collector; the bulk order and its packages still to
  // collect show on that driver's phone, where they tick each package off with a photo. The packages stay without a delivery driver
  // until the office assigns them by zone at the hub.
  function assignCollector(batchId, driverId, p) {
    p = p || {};
    const batch = batchOrThrow(batchId);
    const d = driverId ? readCol('drivers').find(x => x.id === driverId) : null;
    if (driverId && !d) throw new StoreError('not_found', 'Driver not found');
    const waiting = liveOrders().filter(o => o.batchId === batchId && o.status === 'confirmed');
    if (!waiting.length) throw new StoreError('transition', 'Every package of ' + batch.code + ' is already collected');
    const by = p.by || 'admin';
    waiting.forEach(o => { const x = clone(o); x.collectorId = driverId || null; save(x); });
    const saved = update('batches', batchId, { collectorId: driverId || null, collectorAssignedAt: driverId ? now() : null });
    if (d) insert('notifications', { orderId: waiting[0].id, code: batch.code, to: d.phone, name: d.name, audience: 'driver', channel: 'app', event: 'staff_driver', title: 'Bulk collection',
      message: batch.code + ': collect ' + pkgCount(waiting) + ' package' + (pkgCount(waiting) > 1 ? 's' : '') + ' from ' + batch.name + ((batch.collection || {}).address ? ', ' + batch.collection.address : ''), status: 'sent', at: now() });
    audit('batch_collector', batch.code + ': ' + (d ? 'collected by ' + d.name : 'no collector'), by, { batchId });
    return saved;
  }
  // batchCollected(batchId, { orderIds?, note?, photoId?, by }): orderIds are the packages received (client, 31/10/2026); the others stay
  // awaiting collection, their timeline says so and the business is told. Without orderIds every package awaiting collection is
  // collected. The collector driver ticks the packages off and the photo is their proof of collection (required from a driver).
  function batchCollected(batchId, p) {
    p = p || {};
    const batch = batchOrThrow(batchId);
    const byDriver = String(p.by || '').indexOf('driver:') === 0 ? String(p.by).slice(7) : null;
    if (byDriver && batch.collectorId !== byDriver) throw new StoreError('validation', 'This bulk collection is not assigned to you');
    if (byDriver && !p.photoId) throw new StoreError('validation', 'Take a photo of the packages you collected');
    const waiting = liveOrders().filter(o => o.batchId === batchId && o.status === 'confirmed');
    const got = Array.isArray(p.orderIds) ? waiting.filter(o => p.orderIds.indexOf(o.id) >= 0) : waiting;
    if (waiting.length && !got.length) throw new StoreError('validation', 'Tick at least one package we received');
    got.forEach(o => {
      const x = clone(o); ensureRoute(x);
      x.route.stops.filter(s => s.type === 'pickup').forEach(s => { s.status = 'done'; s.at = now(); if (p.photoId) { s.proofPhotoId = p.photoId; s.proofPhotoIds = [p.photoId]; } });
      if (p.photoId) (x.packages || []).forEach(k => { k.collectionPhotoId = p.photoId; });
      setStatus(x, 'collected', 'collected', 'Collected' + (byDriver ? ' by ' + driverName(byDriver) : '') + ', sorting at our hub', p.by); save(x);
    });
    const missed = waiting.filter(o => got.indexOf(o) < 0), note = String(p.note || '').trim();
    if (missed.length) {
      missed.forEach(o => { const x = clone(o); pushEvent(x, makeEvent('not_received', 'Not received at collection' + (note ? ': ' + note : ''), p.by, 'public')); save(x); });
      const acc = readCol('business_accounts').find(a => a.id === batch.accountId);
      if (acc) insert('notifications', { orderId: missed[0].id, code: batch.code, to: acc.phone, name: acc.name, audience: 'business', channel: 'app', event: 'staff_business', title: 'Not received at collection',
        message: batch.code + ': ' + pkgCount(missed) + ' of ' + pkgCount(waiting) + ' packages not received (' + missed.map(o => o.code).join(', ') + ')' + (note ? '. ' + note : ''), status: 'sent', at: now() });
      audit('batch_partly_collected', batch.code + ': ' + pkgCount(got) + ' collected, ' + pkgCount(missed) + ' not received', p.by, { batchId });
    }
    const stamp = { collectedAt: now(), collectedBy: p.by || 'admin', collectionPhotoId: p.photoId || batch.collectionPhotoId || null };
    return update('batches', batchId, missed.length ? stamp : Object.assign(stamp, { status: 'collected' }));
  }
  // assignByZone: every package goes to the first active driver of its delivery zone (requirements §10, §16).
  function assignByZone(batchId, p) {
    const zones = readCol('zones');
    const out = { assigned: 0, unmatched: 0 };
    liveOrders().filter(o => o.batchId === batchId && ['confirmed', 'collected'].indexOf(o.status) >= 0).forEach(o => {
      const z = zones.find(x => x.key === (o.delivery && o.delivery.zone));
      const drv = z && (z.driverIds || [])[0];
      if (!drv) { out.unmatched++; return; }
      const x = clone(o); ensureRoute(x); x.driverId = drv;
      pushEvent(x, makeEvent('assigned', 'Assigned to ' + driverName(drv) + ' for ' + (z.name || z.key), p && p.by, 'public', { driverId: drv }));
      save(x); out.assigned++;
    });
    return out;
  }
  // batchStatus → the bulk order's own status: confirmed, collected, out_for_delivery (a package is out), partly_delivered (some delivered,
  // none out, some still to go), delivered (every package finished) or paid. amount leaves out cancelled packages.
  function batchStatus(batch) {
    const kids = liveOrders().filter(o => o.batchId === batch.id);
    const by = st => kids.filter(o => o.status === st).length;
    const n = kids.length;
    let status = 'confirmed';
    if (n && kids.every(o => ['delivered', 'cancelled', 'returned'].indexOf(o.status) >= 0)) status = 'delivered';
    else if (kids.some(o => o.status === 'out_for_delivery')) status = 'out_for_delivery';
    else if (kids.some(o => o.status === 'delivered')) status = 'partly_delivered';
    else if (kids.some(o => o.status === 'collected')) status = 'collected';
    const paid = kids.length && kids.every(o => o.payment && o.payment.status === 'paid');
    // total counts the receivers (one order each), packages every package (a receiver may have several, 09/11/2026).
    return { status: paid && status === 'delivered' ? 'paid' : status, total: n, packages: kids.reduce((t, o) => t + Math.max(1, (o.packages || []).length), 0), delivered: by('delivered'), out: by('out_for_delivery'), collected: by('collected'), failed: by('failed'), cancelled: by('cancelled'), amount: kids.filter(o => o.status !== 'cancelled').reduce((t, o) => t + (o.totals ? o.totals.total : 0), 0) };
  }

  // ---- E-store (How it works §7) ----------------------------------------------------------------------------------------
  function createStoreOrder(o) {
    const s = settings();
    const products = readCol('products');
    // Whole quantities only, and a product listed twice counts once with both quantities, so the stock check sees the real number.
    const wanted = new Map();
    (o.items || []).forEach(it => {
      const qty = Number(it && it.qty);
      if (!Number.isInteger(qty) || qty < 1) throw new StoreError('validation', 'Choose how many you want');
      wanted.set(it.productId, (wanted.get(it.productId) || 0) + qty);
    });
    const items = Array.from(wanted, ([productId, qty]) => {
      const p = products.find(x => x.id === productId);
      if (!p || p.active === false) throw new StoreError('validation', 'A product is no longer available');
      if (qty > (p.stock != null ? p.stock : 99)) throw new StoreError('validation', p.stock != null ? p.name + ': only ' + p.stock + ' left' : p.name + ': at most 99 at a time');
      return { productId: p.id, name: p.name, unit: p.unit || '', qty, price: p.price, total: p.price * qty };
    });
    if (!items.length) throw new StoreError('validation', 'Your cart is empty');
    const store = s.store || {};
    const pkg = { id: MDM.id('pkg'), size: items.reduce((n, i) => n + i.qty, 0) > 6 ? 'box' : 'bag', description: items.map(i => i.qty + ' × ' + i.name).join(', '), pickup: { address: store.address || 'Mr. Delivery Man store, Malé', zone: store.zone || 'male', landmark: '', contact: { name: 'Mr. Delivery Man store', phone: (s.contact || {}).phone || '' } }, dropoff: { address: o.delivery.address, zone: o.delivery.zone, landmark: o.delivery.landmark || '', recipient: { name: o.customer.name, phone: o.customer.phone }, instructions: o.delivery.instructions || '' } };
    const q = MDM.pricing.quote({ service: 'pick', packages: [pkg] }, s);
    const itemsTotal = items.reduce((n, i) => n + i.total, 0);
    const totals = Object.assign({}, q.totals, { items: itemsTotal, total: q.totals.total + itemsTotal });
    items.forEach(it => { const p = products.find(x => x.id === it.productId); if (p.stock != null) update('products', p.id, { stock: p.stock - it.qty }); });
    const order = insert('orders', {
      source: 'store', requestType: 'store', service: 'store', serviceLevel: 'normal', customerId: o.customerId || null, customer: o.customer, items,
      collection: { address: pkg.pickup.address, zone: pkg.pickup.zone, contactName: 'Mr. Delivery Man store', contactPhone: pkg.pickup.contact.phone },
      delivery: Object.assign({ recipientName: o.customer.name, recipientPhone: o.customer.phone }, o.delivery), details: {}, documents: [],
      packages: q.packages, fees: q.fees, totals, estimate: { min: totals.total, max: totals.total }, pricing: { status: 'confirmed', confirmedAt: now(), confirmedBy: 'system', remarks: 'Store prices', history: [] },
      schedule: o.schedule || { type: 'asap' }, payment: { method: 'transfer', status: 'pending' }, priority: { level: 'normal', status: 'none', requests: [] }, cancellation: { status: 'none' }, changes: [], statusHistory: [{ at: now(), from: null, to: 'confirmed', by: 'customer' }],
      status: 'confirmed', driverId: null, route: { stops: [], polyline: [] }, events: [], notes: [] });
    const x = clone(order); pushEvent(x, makeEvent('created', 'E-store order placed: ' + items.length + ' item' + (items.length > 1 ? 's' : ''), 'customer', 'public'));
    if (o.payNow) requestPaymentOn(x, 'system', true);
    return save(x);
  }

  // ---- HR: attendance and leave (How it works §10, §11; requirements §22) -----------------------------------------------
  const dayKey = d => { const x = new Date(d); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };
  function openShift(staffId) { return readCol('attendance').find(a => a.staffId === staffId && !a.outAt) || null; }
  function punchIn(staffId, p) {
    p = p || {};
    if (openShift(staffId)) throw new StoreError('validation', 'Already punched in');
    const st = readCol('staff').find(x => x.id === staffId); if (!st) throw new StoreError('not_found', 'Employee not found');
    const rec = insert('attendance', { staffId, date: dayKey(new Date()), inAt: now(), outAt: null, source: p.source || 'portal', note: p.note || '' });
    audit('punch_in', st.name + ' punched in', 'staff:' + staffId, { staffId });
    return rec;
  }
  function punchOut(staffId, p) {
    p = p || {};
    const open = openShift(staffId); if (!open) throw new StoreError('validation', 'Not punched in');
    const st = readCol('staff').find(x => x.id === staffId);
    const rec = update('attendance', open.id, { outAt: now(), note: p.note || open.note || '' });
    audit('punch_out', (st ? st.name : 'Employee') + ' punched out', 'staff:' + staffId, { staffId });
    return rec;
  }
  function requestLeave(l) {
    const st = readCol('staff').find(x => x.id === l.staffId); if (!st) throw new StoreError('not_found', 'Employee not found');
    const from = new Date(l.from), to = new Date(l.to);
    if (!(from <= to)) throw new StoreError('validation', 'The end date must be on or after the start date');
    const days = Math.round((to - from) / 86400000) + 1;
    if (l.type === 'off_day') {
      // Off days already asked for (pending) are spoken for, so they do not count twice.
      const asked = readCol('leaves').filter(x => x.staffId === l.staffId && x.type === 'off_day' && x.status === 'pending').reduce((n, x) => n + (Number(x.days) || 0), 0);
      const left = Math.max(0, offDayBalance(l.staffId).balance - asked);
      if (days > left) throw new StoreError('validation', 'Only ' + left + ' accumulated off day' + (left === 1 ? '' : 's') + ' left to request');
    }
    const rec = insert('leaves', { staffId: l.staffId, type: l.type || 'annual', from: l.from, to: l.to, days, reason: l.reason || '', status: 'pending', decidedBy: null, decidedAt: null, remarks: '' });
    audit('leave_requested', st.name + ' requested ' + days + ' day' + (days > 1 ? 's' : '') + ' of leave', 'staff:' + l.staffId, { leaveId: rec.id });
    return rec;
  }
  function decideLeave(leaveId, p) {
    const lv = readCol('leaves').find(x => x.id === leaveId); if (!lv) throw new StoreError('not_found', 'Leave request not found');
    if (p.approve && lv.type === 'off_day' && lv.status !== 'approved') {
      const b = offDayBalance(lv.staffId).balance;
      if ((Number(lv.days) || 0) > b) throw new StoreError('validation', 'Only ' + b + ' accumulated off day' + (b === 1 ? '' : 's') + ' available');
    }
    const rec = update('leaves', leaveId, { status: p.approve ? 'approved' : 'rejected', decidedBy: p.by || 'admin', decidedAt: now(), remarks: p.remarks || '' });
    const st = readCol('staff').find(x => x.id === lv.staffId);
    audit(p.approve ? 'leave_approved' : 'leave_rejected', (p.approve ? 'Approved' : 'Rejected') + ' leave for ' + (st ? st.name : 'employee'), p.by || 'admin', { leaveId });
    return rec;
  }

  // ---- Customers, invoices, lookups ------------------------------------------------------------------------------------
  function upsertCustomer(c) {
    const phone = normPhone(c.phone);
    if (!phone) throw new StoreError('validation', 'A valid phone number is required');
    const existing = readCol('customers').find(x => x.phone === phone);
    const t = now();
    if (existing) {
      const patch = { name: c.name || existing.name, email: c.email || existing.email || '', notify: c.notify || existing.notify || 'whatsapp', lastOrderAt: c.touch === false ? existing.lastOrderAt : t, orderCount: (existing.orderCount || 0) + (c.touch === false ? 0 : 1) };
      if (c.termsAcceptedAt && !existing.termsAcceptedAt) patch.termsAcceptedAt = c.termsAcceptedAt;
      if (c.address && !(existing.addresses || []).some(a => a.address === c.address.address)) patch.addresses = (existing.addresses || []).concat([Object.assign({ id: MDM.id('adr'), label: 'Other' }, c.address)]);
      return update('customers', existing.id, patch);
    }
    return insert('customers', { name: c.name || '', phone, email: c.email || '', notify: c.notify || 'whatsapp', addresses: c.address ? [Object.assign({ id: MDM.id('adr'), label: 'Home' }, c.address)] : [], lastOrderAt: c.touch === false ? null : t, orderCount: c.touch === false ? 0 : 1, termsAcceptedAt: c.termsAcceptedAt || null });
  }
  // The office edits a customer's name, email and how we send them updates (Customers → Edit, client 09/11/2026). On the live service
  // the email is how the customer signs in: signing in with it links them to this number's orders (server/handler.js).
  function editCustomer(id, patch, by) {
    const c = readCol('customers').find(x => x.id === id);
    if (!c) throw new StoreError('not_found', 'Customer not found');
    const p = patch || {};
    const email = String(p.email == null ? c.email || '' : p.email).trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new StoreError('validation', 'Enter a valid email address');
    const notify = ['whatsapp', 'sms', 'viber', 'email'].indexOf(p.notify) >= 0 ? p.notify : c.notify || 'whatsapp';
    if (notify === 'email' && !email) throw new StoreError('validation', 'Add the email to send updates by email');
    const name = String(p.name == null ? '' : p.name).trim() || c.name || '';
    const rec = update('customers', id, { name, email, notify });
    if (email.toLowerCase() !== String(c.email || '').toLowerCase()) audit('customer_email', (email ? 'Set the email of ' : 'Removed the email of ') + (name || c.phone) + (email ? ' to ' + email : ''), by, { customerId: id });
    return rec;
  }
  // createOrder: the one place customer and admin requests become orders (keeps the shape identical everywhere).
  // The secret of an order's tracking link (orders.track_token on the live service, where the database makes it): with it the link
  // opens the whole order without signing in (client, 05/11/2026). The demo makes its own.
  function trackSecret() {
    if (window.MDM_SERVER) return undefined;
    const b = new Uint8Array(16); (window.crypto || {}).getRandomValues ? window.crypto.getRandomValues(b) : b.forEach((x, i) => { b[i] = Math.floor(Math.random() * 256); });
    return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  }
  function createOrder(d) {
    const s = settings();
    d = Object.assign({}, d, { delivery: Object.assign({ method: 'home' }, d.delivery || {}) });
    const method = d.delivery.method;
    // Boat, cargo and airport deliveries drop at the jetty, the cargo counter or the airport point; keep each package's end in step.
    if (method !== 'home') {
      const end = deliveryEndpoint(d.delivery);
      d.packages = (d.packages || []).map(p => Object.assign({}, p, { dropoff: Object.assign({}, p.dropoff || {}, end, { recipient: (p.dropoff && p.dropoff.recipient) || end.recipient }) }));
      if (!d.delivery.address) d.delivery.address = end.address;
      d.delivery.zone = end.zone;
    }
    if (d.extraVehicle) d.packages = (d.packages || []).map(p => (p.size === 'box' || p.size === 'xl') ? Object.assign({}, p, { needsVehicle: true }) : p);
    if (d.service === 'business' && d.accountId) {
      const acc = readCol('business_accounts').find(a => a.id === d.accountId);
      if (acc) d.packages = (d.packages || []).map(p => p.tier && p.tierRate == null ? Object.assign({}, p, { tierRate: MDM.pricing.businessRate(acc, p.tier, s) }) : p);
    }
    // Extra collection points (multi collection): cleaned here so every page stores the same shape. A shop stop needs no address
    // (round 4): the customer names the shop, or leaves it to us, and lists what to buy; our team confirms both on a call.
    const usable = c => c && (String(c.address || '').trim() || (c.kind === 'shop' && c.shop && (String(c.shop.list || '').trim() || String(c.shop.name || '').trim())));
    // A "Collect an item" stop carries its collection type and details (client, 02/11/2026): boat, shop or godown, courier, or home.
    const EXTRA_DETAIL_KEYS = ['boatName', 'jetty', 'arrivalDate', 'arrivalTime', 'carrier', 'location', 'code', 'collectBefore', 'orderNo', 'note'];
    const text = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    const shopItems = list => (Array.isArray(list) ? list : []).filter(it => it && text(it.name)).slice(0, 40).map(it => ({ name: text(it.name), details: text(it.details), qty: Math.max(1, Math.min(999, Math.round(Number(it.qty) || 1))), instructions: text(it.instructions, 300) }));
    const extraDetails = x => { const out = {}; EXTRA_DETAIL_KEYS.forEach(k => { const v = x && typeof x[k] === 'string' ? x[k].trim().slice(0, 300) : ''; if (v) out[k] = v; }); return out; };
    const extraCollections = (Array.isArray(d.extraCollections) ? d.extraCollections : []).filter(usable).slice(0, MDM.MAX_EXTRA_COLLECTIONS).map(c => {
      const shop = c.kind === 'shop';
      return { id: c.id || MDM.id('col'), kind: shop ? 'shop' : 'collect', type: shop ? null : ['boat_collect', 'shop_collect', 'postal'].indexOf(c.type) >= 0 ? c.type : 'home', details: shop ? null : extraDetails(c.details), address: String(c.address || '').trim(), zone: c.zone && c.zone !== 'airport' ? c.zone : 'male', landmark: String(c.landmark || '').trim(),
        contactName: shop ? '' : String(c.contactName || '').trim(), contactPhone: shop ? '' : normPhone(c.contactPhone) || String(c.contactPhone || '').trim(), instructions: String(c.instructions || '').trim(),
        shop: shop ? Object.assign({ name: String((c.shop || {}).name || '').trim(), phone: normPhone((c.shop || {}).phone) || '', list: String((c.shop || {}).list || '').trim(), budget: Math.round(Number((c.shop || {}).budget) || 0), unavailable: (c.shop || {}).unavailable || 'call', receiptTotal: null, receiptPhotoId: null },
          // The items of a shop at an extra stop, one by one (20/11/2026), beside the one-line list every page already prints.
          shopItems((c.shop || {}).items).length ? { items: shopItems((c.shop || {}).items) } : {}) : null };
    });
    const shopStop = extraCollections.some(c => c.kind === 'shop');
    const q = MDM.pricing.quote({ service: d.service || 'pick', packages: d.packages, extraCollections }, s);
    const est = MDM.pricing.estimateRange(d.packages, s, d.service || 'pick', extraCollections);
    const level = d.serviceLevel || 'normal';
    const needsReview = q.totals.quoteRequired || (d.packages || []).some(p => p.photoId) || level === 'express' || d.requestType === 'office';
    // No package photo on a pick & deliver request: a driver can be assigned straight away and the price is set from the proof of
    // collection. Shopping (paid upfront, before we buy) and orders created already confirmed keep the price-first flow, unless the
    // office assigns a driver first (assignDriver, 28/10/2026).
    const afterCollection = (d.service || 'pick') === 'pick' && !shopStop && (!d.status || d.status === 'requested') && !(d.packages || []).some(p => p.photoId);
    const order = insert('orders', {
      source: d.source || 'web', requestType: d.requestType || 'home', service: d.service || 'pick', serviceLevel: level, accountId: d.accountId || null,
      customerId: d.customerId || null, customer: d.customer, collection: d.collection, delivery: d.delivery, details: d.details || {}, documents: d.documents || [],
      packages: q.packages, fees: q.fees, totals: q.totals, estimate: est, pricing: { status: 'estimated', history: [], needsReview, afterCollection },
      schedule: d.schedule || { type: 'asap' }, payment: Object.assign({ method: 'transfer', status: 'pending', upfrontRequired: d.service === 'shop' }, d.payment || {}, shopStop ? { upfrontRequired: true } : {}),
      extraCollections, termsAcceptedAt: d.termsAcceptedAt || null,
      priority: { level: level === 'express' ? 'express' : 'normal', status: 'none', requests: [] }, cancellation: { status: 'none' }, changes: [],
      statusHistory: [{ at: now(), from: null, to: d.status || 'requested', by: d.by || 'customer' }],
      status: d.status || 'requested', driverId: null, route: { stops: [], polyline: [] }, events: [], notes: d.notes || [],
      extraVehicle: !!d.extraVehicle, items: d.items || null, charges: [], trackToken: trackSecret(),
      cod: Number(d.cod) > 0 ? { amount: Math.round(Number(d.cod)), status: 'pending', collectedAmount: null } : null });
    const x = clone(order);
    const acc = d.accountId ? readCol('business_accounts').find(a => a.id === d.accountId) : null;
    const createdLabel = d.source === 'web' || !d.source ? 'Order submitted, we will confirm the price shortly'
      : d.source === 'business' ? 'Order submitted by ' + (acc ? acc.name : 'the business')
      : d.source === 'store' ? 'E-store order placed' : 'Order created by our team (' + d.source + ')';
    pushEvent(x, makeEvent('created', createdLabel, d.by || 'customer', 'public'));
    if (level === 'express') { x.priority.status = 'requested'; x.priority.requests = [{ id: MDM.id('pri'), at: now(), by: d.by || 'customer', reason: 'Express delivery chosen when booking', deadline: '', instructions: '', decision: 'pending', decidedAt: null, decidedBy: null, remarks: '' }]; }
    if (d.status === 'confirmed') { x.pricing.status = 'confirmed'; x.pricing.confirmedAt = now(); x.pricing.confirmedBy = d.by || 'admin'; }
    return save(x);
  }
  // createInvoice(accountId, period, { by, except }): period is a billing week { from, to } (inclusive local day keys,
  // MDM.billingWeek) or a 'YYYY-MM' month, the way invoices were made before weekly billing. Lines are the account's orders delivered
  // (or returned) on a local day inside it and not paid yet. except: order numbers to leave out, the ones another invoice already
  // lists, when the office invoices "everything not paid so far" and must not bill a delivery twice.
  function createInvoice(accountId, period, opts) {
    const acc = readCol('business_accounts').find(a => a.id === accountId); if (!acc) throw new StoreError('not_found', 'Account not found');
    const span = MDM.invoicePeriod(period); if (!span) throw new StoreError('validation', 'Choose the week to invoice');
    const weekly = !(typeof period === 'string');
    const month = span.from.slice(0, 7);
    const s = settings();
    // Deliveries done in the period and not paid yet: delivered, or returned to the sender, which is charged the delivery once
    // (client, 20/11/2026). One the business already paid by itself is left out.
    const except = {}; ((opts && Array.isArray(opts.except) && opts.except) || []).forEach(c => { except[String(c)] = true; });
    const orders = liveOrders().filter(o => o.accountId === accountId && MDM.completedAt(o) && (o.payment || {}).status !== 'paid' && (o.payment || {}).status !== 'refunded' && !except[o.code]);
    const lines = [], billed = [];
    orders.forEach(o => {
      const at = MDM.completedAt(o), back = o.status !== 'delivered';
      if (!MDM.inPeriod(span, at)) return;
      billed.push(o);
      // A price still waiting for its quote (extra vehicle, XL) would be billed at the estimate: the office confirms it first.
      if (o.totals && o.totals.quoteRequired && !(o.pricing && o.pricing.status === 'confirmed')) throw new StoreError('validation', 'Confirm the price of ' + o.code + ' first: it was delivered before its price was set');
      // The price our team confirmed shows in the package lines, not as a line of its own (client, 12/11/2026).
      const shown = MDM.pricing.packageAmounts(o);
      (o.packages || []).forEach((pkg, i) => {
        const rate = pkg.price ? shown.amounts[i] : (acc.ratePerPackage || s.rates.business);
        lines.push(Object.assign({ kind: 'package', tier: pkg.tier || null, size: pkg.size, date: at, orderCode: o.code, recipient: pkg.dropoff && pkg.dropoff.recipient ? pkg.dropoff.recipient.name : '', description: pkg.description || '', packages: 1, rate, amount: rate }, back ? { returned: true } : {}));
      });
      if (o.fees && o.fees.cargo) lines.push({ kind: 'cargo', date: at, orderCode: o.code, recipient: '', description: 'Maldivian Cargo fee', packages: 0, rate: o.fees.cargo, amount: o.fees.cargo });
      if (o.fees && o.fees.airport) lines.push({ kind: 'airport', date: at, orderCode: o.code, recipient: '', description: 'Airport fee', packages: 0, rate: o.fees.airport, amount: o.fees.airport });
      (o.fees && o.fees.adjustments || []).filter(a => !shown.folded[a.id]).forEach(a => lines.push({ kind: 'adjustment', preset: a.preset || null, date: at, orderCode: o.code, recipient: '', description: [a.label, a.description].filter(Boolean).join(': '), packages: 0, rate: a.amount, amount: a.amount }));
    });
    const subtotal = lines.reduce((n, l) => n + l.amount, 0);
    const gstPercent = Number(s.gstPercent) || 0;
    const gst = Math.round(subtotal * gstPercent) / 100;
    const m = meta(); const number = 'INV-' + month + '-' + String(m.invoiceSeq).padStart(3, '0'); m.invoiceSeq += 1; writeMeta(m);
    // Due on the next 14th or 28th (client, 20/11/2026), no longer a number of days after it is issued.
    const issued = new Date(), dueAt = MDM.dueDate(issued.toISOString()), by = (opts && opts.by) || 'admin';
    const inv = insert('invoices', Object.assign({ accountId, month }, weekly ? { period: span } : {}, { number, lines, subtotal, gstPercent, gst, total: Math.round((subtotal + gst) * 100) / 100, status: 'draft', issuedAt: issued.toISOString(), dueAt, paidAt: null, reference: '' }));
    // An invoice is the office's word on the charges: a delivery on it that was not finalised yet is finalised with it.
    billed.filter(MDM.toFinalise).forEach(o => { const x = clone(o); requestPaymentOn(x, by, false); x.payment = Object.assign({}, x.payment, { dueAt }); save(x); });
    audit('invoice_created', 'Invoice ' + number + ' for ' + acc.name + ', ' + MDM.periodLabel(inv), by, { invoiceId: inv.id });
    return inv;
  }
  // The orders an invoice lists (by their numbers).
  function invoiceOrders(inv) {
    const codes = {}; (inv.lines || []).forEach(l => { if (l.orderCode) codes[l.orderCode] = true; });
    return liveOrders().filter(o => o.accountId === inv.accountId && codes[o.code]);
  }
  // markInvoicePaid(invoiceId, { paidAt, reference, slip, by }): the invoice is paid, and so is every order on it that was not paid
  // yet (client, 20/11/2026: "business payment link doesn't update after marking the generated invoice as paid"). slip: a transfer
  // slip the office attaches ({ fileId, name, type, size }), kept on the invoice.
  function markInvoicePaid(invoiceId, p) {
    p = p || {};
    const inv = readCol('invoices').find(x => x.id === invoiceId); if (!inv) throw new StoreError('not_found', 'Invoice not found');
    const by = p.by || 'admin', at = p.paidAt || now();
    const payment = Object.assign({}, inv.payment || {}, p.slip ? { slip: p.slip } : {}, { verifiedAt: now(), verifiedBy: by, rejectReason: null });
    const saved = update('invoices', invoiceId, { status: 'paid', paidAt: at, reference: p.reference != null ? String(p.reference) : inv.reference || (inv.payment || {}).reference || '', payment });
    invoiceOrders(inv).filter(o => ['invoiced', 'requested', 'received'].indexOf((o.payment || {}).status) >= 0).forEach(o => {
      const x = clone(o);
      x.payment = Object.assign({}, x.payment, { status: 'paid', paidAt: at, verifiedAt: now(), verifiedBy: by, paidAmount: x.totals.total, invoiceNumber: inv.number, rejectReason: null });
      pushEvent(x, makeEvent('payment_verified', 'Paid with invoice ' + inv.number, by, 'public'));
      save(x);
    });
    audit('invoice_paid', 'Invoice ' + inv.number + ' marked as paid', by, { invoiceId });
    return saved;
  }
  // submitInvoicePayment(invoiceId, { slip, bank, payerName, reference, paidAmount, by }): the transfer slip for an invoice, uploaded
  // by the business in its portal or on the invoice, or by the office for it (client, 20/11/2026). The invoice reads "Slip received"
  // until the office verifies it (markInvoicePaid) or rejects it.
  function submitInvoicePayment(invoiceId, p) {
    p = p || {};
    const inv = readCol('invoices').find(x => x.id === invoiceId); if (!inv) throw new StoreError('not_found', 'Invoice not found');
    if (inv.status === 'paid') throw new StoreError('validation', 'This invoice is already paid');
    if (!p.slip || !p.slip.fileId) throw new StoreError('validation', 'Attach the transfer slip');
    const by = p.by || 'business:' + inv.accountId;
    const saved = update('invoices', invoiceId, { status: inv.status === 'draft' ? 'sent' : inv.status, payment: { slip: p.slip, bank: p.bank || '', payerName: String(p.payerName || '').trim(), reference: String(p.reference || '').trim(), paidAmount: p.paidAmount != null && p.paidAmount !== '' ? Number(p.paidAmount) : inv.total, submittedAt: now(), by, rejectReason: null } });
    const acc = readCol('business_accounts').find(a => a.id === inv.accountId);
    insert('notifications', { orderId: null, code: inv.number, to: 'operations', name: 'Operations', audience: 'operations', channel: 'app', event: 'staff_operations', title: 'Invoice slip to verify', message: inv.number + ': ' + (acc ? acc.name : 'the business') + ' sent a transfer slip', status: 'sent', at: now() });
    audit('invoice_slip', 'Transfer slip for invoice ' + inv.number, by, { invoiceId });
    return saved;
  }
  // rejectInvoicePayment(invoiceId, { reason, by }): the slip does not match; the business uploads another.
  function rejectInvoicePayment(invoiceId, p) {
    p = p || {};
    const inv = readCol('invoices').find(x => x.id === invoiceId); if (!inv) throw new StoreError('not_found', 'Invoice not found');
    if (MDM.invoiceState(inv) !== 'received') throw new StoreError('validation', 'This invoice has no slip to reject');
    audit('invoice_slip_rejected', 'Slip for invoice ' + inv.number + ' rejected' + (p.reason ? ': ' + p.reason : ''), p.by || 'admin', { invoiceId });
    return update('invoices', invoiceId, { payment: Object.assign({}, inv.payment || {}, { rejectReason: String(p.reason || '').trim() || 'We could not match the transfer', rejectedAt: now() }) });
  }
  function orderByCode(code) {
    let c = String(code || '').trim().toUpperCase().replace(/\s+/g, '');
    if (/^\d+$/.test(c)) c = 'MDM-' + c;
    if (/^MDM\d+$/.test(c)) c = 'MDM-' + c.slice(3);
    const o = liveOrders().find(x => x.code === c);
    return o ? clone(o) : null;
  }


  // ---- Sales and expenses (client, 05/11/2026: "for gross sales calculations, possible to filter out?") ---------------------------
  // salesOf(order) → { sales, expenses }, in MVR by kind. Sales are what the customer pays for our service (delivery charge with the
  // price adjustments, shopping fee, airport fee, Maldivian Cargo fee, e-store goods) and the charges billed on to them; expenses are
  // what was paid out for the order (naalu, vehicle, packing, Maldivian Cargo charges, other charges) and the cost of the items bought.
  MDM.SALES_KINDS = [{ value: 'delivery', label: 'Delivery charge' }, { value: 'shopping', label: 'Shopping fee' }, { value: 'airport', label: 'Airport fee' },
    { value: 'cargo_fee', label: 'Maldivian Cargo fee' }, { value: 'billed', label: 'Charges billed to customers' }, { value: 'store', label: 'E-store goods' }];
  MDM.EXPENSE_KINDS = [{ value: 'naalu', label: 'Naalu' }, { value: 'vehicle', label: 'Vehicle charges' }, { value: 'packing', label: 'Packing charges' },
    { value: 'cargo', label: 'Maldivian Cargo charges' }, { value: 'items', label: 'Shopping item cost' }, { value: 'other', label: 'Other charges' }];
  MDM.salesOf = function (o) {
    const f = o.fees || {}, t = o.totals || {}, n = v => Math.round(Number(v) || 0);
    const charges = (o.charges || []).filter(c => !c.void);
    const billedIds = new Set(charges.filter(c => c.billable && c.adjustmentId).map(c => c.adjustmentId));
    const adj = (f.adjustments || []).filter(a => !billedIds.has(a.id)).reduce((x, a) => x + n(a.amount), 0);
    const billed = (f.adjustments || []).filter(a => billedIds.has(a.id)).reduce((x, a) => x + n(a.amount), 0);
    const sales = { delivery: n(t.packages) + adj, shopping: n(f.shopping), airport: n(f.airport), cargo_fee: n(f.cargo), billed, store: n(t.items) };
    const expenses = { naalu: 0, vehicle: 0, packing: 0, cargo: 0, items: n(t.budget), other: 0 };
    charges.forEach(c => { const k = ['naalu', 'vehicle', 'packing', 'cargo'].indexOf(c.type) >= 0 ? c.type : 'other'; expenses[k] += n(c.amount); });
    return { sales, expenses };
  };

  // ---- Charges on proof of collection / delivery (web app updates §6) ---------------------------------------------------
  // A charge records money paid out for an order (naalu to boat porters, packing, anything else). Billable charges are also added to the
  // customer's price as an adjustment, linked both ways so un-billing or voiding removes exactly that line. Every charge is billed
  // to the customer unless the one recording it says otherwise (client, 14/11/2026: "keep all charges billing to customer as default
  // and option to stop billing to customer"; before, packing and Maldivian Cargo charges were and naalu followed a setting). What
  // was paid for an extra vehicle is recorded unbilled by addVehicleCharge: the customer pays the vehicle row of the price.
  function chargeLabel(ch) { const t = (MDM.CHARGE_TYPES.find(x => x.value === ch.type) || {}).label || 'Charge'; return ch.type === 'other' && ch.description ? ch.description : t; }
  function billCharge(o, ch, by) {
    const before = o.totals.total;
    const adj = { id: MDM.id('adj'), preset: ch.type === 'other' ? 'other' : ch.type, label: chargeLabel(ch), amount: ch.amount, at: now(), by: by || 'admin', remarks: ch.description || '', chargeId: ch.id };
    o.fees = o.fees || { cargo: 0, airport: 0, shopping: 0, adjustments: [] };
    o.fees.adjustments = (o.fees.adjustments || []).concat([adj]);
    recalc(o); priceHistory(o, before, o.totals.total, chargeLabel(ch) + ' added to the price', by);
    ch.billable = true; ch.adjustmentId = adj.id;
    if (o.pricing && o.pricing.status === 'confirmed') pushEvent(o, makeEvent('adjustment', 'Price updated: ' + chargeLabel(ch) + ' ' + fmt(ch.amount), by, 'public', { chargeId: ch.id }));
  }
  function unbillCharge(o, ch, by) {
    if (!ch.adjustmentId) { ch.billable = false; return; }
    const before = o.totals.total;
    o.fees.adjustments = (o.fees.adjustments || []).filter(a => a.id !== ch.adjustmentId);
    recalc(o); priceHistory(o, before, o.totals.total, chargeLabel(ch) + ' removed from the price', by);
    ch.billable = false; ch.adjustmentId = null;
  }
  function addChargeOn(o, c) {
    const type = MDM.CHARGE_TYPES.some(t => t.value === c.type) ? c.type : 'other';
    const amount = Math.round(Number(c.amount) || 0);
    if (!(amount > 0)) throw new StoreError('validation', 'Enter an amount');
    if (type === 'other' && !String(c.description || '').trim()) throw new StoreError('validation', 'Describe the charge');
    const by = c.by || 'admin';
    const billable = c.billable != null ? !!c.billable : true;
    const ch = { id: MDM.id('chg'), type, stage: c.stage || 'office', amount, description: String(c.description || '').trim(), paidBy: c.paidBy || (by.indexOf('driver:') === 0 ? 'driver' : 'office'), billable: false, adjustmentId: null, photoId: c.photoId || null, by, at: now(), void: false };
    o.charges = (o.charges || []).concat([ch]);
    if (billable) billCharge(o, ch, by);
    const where = { collection: ' at collection', delivery: ' at delivery' }[ch.stage] || '';
    pushEvent(o, makeEvent('charge_added', chargeLabel(ch) + ' ' + fmt(amount) + where + (ch.paidBy === 'driver' ? ', paid by the driver' : '') + (ch.billable ? ', added to the price' : ''), by, 'internal', { chargeId: ch.id }));
    return ch;
  }
  function addCharge(orderId, c) { const o = orderOrThrow(orderId); addChargeOn(o, c); return save(o); }
  function setChargeBillable(orderId, chargeId, billable, by) {
    const o = orderOrThrow(orderId);
    const ch = (o.charges || []).find(x => x.id === chargeId); if (!ch || ch.void) throw new StoreError('not_found', 'Charge not found');
    if (!!billable === !!ch.billable) return clone(o);
    if (billable) billCharge(o, ch, by); else unbillCharge(o, ch, by);
    pushEvent(o, makeEvent('charge_updated', chargeLabel(ch) + ' ' + fmt(ch.amount) + (billable ? ' added to the price' : ' no longer charged to the customer'), by, 'internal', { chargeId }));
    return save(o);
  }
  function voidCharge(orderId, chargeId, p) {
    const o = orderOrThrow(orderId);
    const ch = (o.charges || []).find(x => x.id === chargeId); if (!ch || ch.void) throw new StoreError('not_found', 'Charge not found');
    if (ch.billable) unbillCharge(o, ch, p && p.by);
    ch.void = true; ch.voidedAt = now(); ch.voidedBy = (p && p.by) || 'admin'; ch.voidReason = (p && p.reason) || '';
    pushEvent(o, makeEvent('charge_voided', chargeLabel(ch) + ' ' + fmt(ch.amount) + ' voided' + (ch.voidReason ? ': ' + ch.voidReason : ''), p && p.by, 'internal', { chargeId }));
    return save(o);
  }
  // §6.1 reconciliation: charges a driver paid out of pocket (naalu, fees) are reimbursed by the office; stamp them so the balance owed is clear.
  // The driver who paid is the one who recorded the charge; an office entry for a driver counts against the order's driver. Orders can
  // change driver after a charge, so this (not order.driverId) decides who is owed.
  function reimburseCharges(driverId, p) {
    p = p || {};
    let total = 0, count = 0;
    const payer = (c, o) => c.by && String(c.by).indexOf('driver:') === 0 ? String(c.by).slice(7) : o.driverId;
    const owed = (c, o) => c.paidBy === 'driver' && !c.void && !c.reimbursedAt && payer(c, o) === driverId && (!p.chargeIds || p.chargeIds.indexOf(c.id) >= 0);
    liveOrders().filter(o => (o.charges || []).some(c => owed(c, o))).forEach(row => {
      const o = clone(row);
      o.charges.forEach(c => {
        if (!owed(c, o)) return;
        c.reimbursedAt = now(); c.reimbursedBy = p.by || 'admin'; c.reimbursementRef = p.reference || '';
        total += c.amount; count++;
        pushEvent(o, makeEvent('charge_reimbursed', chargeLabel(c) + ' ' + fmt(c.amount) + ' reimbursed to ' + driverName(driverId) + (p.reference ? ' (ref ' + p.reference + ')' : ''), p.by, 'internal', { chargeId: c.id }));
      });
      save(o);
    });
    if (count) audit('charges_reimbursed', 'Reimbursed ' + fmt(total) + ' to ' + driverName(driverId) + ' for ' + count + ' charge' + (count > 1 ? 's' : '') + (p.reference ? ' (ref ' + p.reference + ')' : ''), p.by || 'admin', { driverId, total });
    return { count, total };
  }
  // §2.3: operators can add an extra vehicle charge to any order. order.extraVehicle stays what the customer asked for at booking;
  // order.vehicleCharged says the office has charged for a vehicle.
  function addVehicleCharge(orderId, p) {
    const o = orderOrThrow(orderId);
    const amount = Math.round(Number(p.amount) || 0); if (!(amount > 0)) throw new StoreError('validation', 'Enter the vehicle charge');
    const before = o.totals.total;
    o.fees.adjustments = (o.fees.adjustments || []).concat([{ id: MDM.id('adj'), preset: 'vehicle', label: 'Extra vehicle charge', amount, at: now(), by: p.by || 'admin', remarks: p.remarks || '' }]);
    o.vehicleCharged = true;
    recalc(o); priceHistory(o, before, o.totals.total, 'Extra vehicle charge' + (p.remarks ? ': ' + p.remarks : ''), p.by);
    const visible = o.pricing && o.pricing.status === 'confirmed';
    pushEvent(o, makeEvent('adjustment', (visible ? 'Price updated: ' : 'Adjustment: ') + 'extra vehicle ' + fmt(amount), p.by, visible ? 'public' : 'internal'));
    // What was paid for the vehicle (client, 02/11/2026): a charge for petty cash, owed back to the driver who paid it. The customer is
    // already billed through the vehicle charge above, so this one is not billed again.
    if (Number(p.paidOut) > 0) addChargeOn(o, { type: 'vehicle', stage: 'office', amount: p.paidOut, description: p.remarks || 'Extra vehicle', paidBy: p.paidBy === 'office' ? 'office' : 'driver', billable: false, by: p.by });
    invoiceFollows(o, before, p.by);
    return save(o);
  }

  // ---- Boat details can change after booking (§5.3 note: speedboat changed, missed by the driver) ---------------------------
  const BOAT_FIELDS = ['vesselType', 'name', 'departureDate', 'departureTime', 'jetty', 'island', 'address', 'contact'];
  function updateBoat(orderId, boat, p) {
    p = p || {};
    const o = orderOrThrow(orderId);
    if (!o.delivery || o.delivery.method !== 'boat') throw new StoreError('validation', 'This order is not a boat delivery');
    if (['delivered', 'cancelled', 'returned'].indexOf(o.status) >= 0) throw new StoreError('transition', 'This order is already ' + MDM.STATUS[o.status].label.toLowerCase());
    const cur = o.delivery.boat || {};
    const changed = BOAT_FIELDS.filter(k => boat[k] != null && String(boat[k]) !== String(cur[k] == null ? '' : cur[k]));
    if (!changed.length) return clone(o);
    const by = p.by || 'admin';
    const from = {}, to = {};
    changed.forEach(k => { from[k] = cur[k] == null ? '' : cur[k]; to[k] = boat[k]; });
    const next = Object.assign({}, cur, to, { history: (cur.history || []).concat([{ at: now(), by, reason: p.reason || 'other', note: p.note || '', from, to }]) });
    o.delivery = Object.assign({}, o.delivery, { boat: next });
    o.changes = (o.changes || []).concat(changed.map(k => ({ at: now(), by, field: 'delivery boat ' + k, from: from[k], to: to[k] })));
    // The jetty decides where the driver goes; re-point the drop-off and redraw the route if it is not done yet.
    const oldEnd = deliveryEndpoint(Object.assign({}, o.delivery, { boat: cur }));
    const end = deliveryEndpoint(o.delivery);
    // The order-level copy follows: the landmark ('Huraa, departs 23:30') and zone always; the address only where it was the hand-over
    // point itself (not the receiver's address on the island, unless that is what changed).
    const dAddr = o.delivery.address || '';
    o.delivery.landmark = end.landmark; o.delivery.zone = end.zone;
    if (!dAddr || dAddr === oldEnd.address) o.delivery.address = end.address;
    else if (to.address != null && dAddr === String(from.address)) o.delivery.address = to.address;
    (o.packages || []).forEach(pkg => { pkg.dropoff = Object.assign({}, pkg.dropoff, end, { recipient: (pkg.dropoff && pkg.dropoff.recipient) || end.recipient }); });
    if (o.route && o.route.stops) o.route.stops.forEach(st => { if (st.type === 'dropoff' && st.status !== 'done') Object.assign(st, { address: end.address, zone: end.zone, landmark: end.landmark, lat: end.lat, lng: end.lng }); });
    if (o.route && o.route.stops && o.route.stops.length) o.route.polyline = MDM.geo.routeThrough(o.route.stops.filter(x => x.status !== 'skipped'));
    const reason = (MDM.BOAT_CHANGE_REASONS.find(r => r.value === p.reason) || {}).label;
    // 'now on speedboat Huraa Speed 2' or 'now a ferry' when only the vessel type changed.
    const vessel = to.vesselType ? ((MDM.VESSEL_TYPES.find(v => v.value === to.vesselType) || {}).label || String(to.vesselType)).toLowerCase() : '';
    const what = [to.name ? 'now on ' + (vessel ? vessel.replace(' (dhoni)', '') + ' ' : '') + to.name : vessel ? 'now a ' + vessel : '', to.departureTime ? 'departs ' + to.departureTime : '', to.jetty ? 'from ' + ((MDM.geo.terminals().find(t => t.value === to.jetty) || {}).label || to.jetty) : '', to.island ? 'to ' + to.island : ''].filter(Boolean).join(', ');
    pushEvent(o, makeEvent('boat_updated', 'Boat details updated' + (what ? ': ' + what : '') + (reason ? ' (' + reason.toLowerCase() + ')' : ''), by, 'public'));
    if (o.driverId && by.indexOf('driver:') !== 0) notifyStaff(o, 'driver', 'Boat details changed', what || 'check the new boat details');
    if (by.indexOf('driver:') === 0 || by.indexOf('business:') === 0) notifyStaff(o, 'operations', 'Boat details changed', what + (reason ? ' (' + reason.toLowerCase() + ')' : ''));
    if (o.accountId && by.indexOf('business:') !== 0) notifyStaff(o, 'business', 'Boat details changed', what);
    return save(o);
  }

  // ---- Business cancels one order inside a bulk order (§5.5) ------------------------------------------------------------
  function businessCancel(orderId, p) {
    p = p || {};
    const o = orderOrThrow(orderId);
    if (!o.accountId) throw new StoreError('validation', 'Only business orders can be cancelled here');
    if (['delivered', 'returned', 'cancelled'].indexOf(o.status) >= 0) throw new StoreError('transition', 'This order is already ' + MDM.STATUS[o.status].label.toLowerCase());
    const acc = readCol('business_accounts').find(a => a.id === o.accountId);
    const by = p.by || ('business:' + o.accountId);
    const prev = o.status;
    const withUs = ['collected', 'out_for_delivery'].indexOf(prev) >= 0 || (prev === 'failed' && (o.route && o.route.stops || []).some(x => x.type === 'pickup' && x.status === 'done'));
    o.cancellation = { status: 'approved', reason: p.reason || '', requestedAt: now(), requestedBy: by, decidedAt: now(), decidedBy: by, remarks: 'Cancelled by the business', byBusiness: true,
      previousStatus: prev, actionRequired: withUs ? 'return_to_sender' : 'none', returnStatus: withUs ? 'pending' : null };
    o.cancelReason = p.reason || ''; o.cancelledBy = by; o.cancelledAt = now();
    if (o.cod && o.cod.status === 'pending') o.cod = Object.assign({}, o.cod, { status: 'not_collected', note: 'Order cancelled' });
    const label = 'Cancelled by ' + (acc ? acc.name : 'the business') + (p.reason ? ': ' + p.reason : '') + (withUs ? '. The package is with us and goes back to the business' : '');
    setStatus(o, 'cancelled', 'cancelled', label, by, 'public', { previousStatus: prev });
    const action = withUs ? (prev === 'out_for_delivery' ? 'out for delivery: do not deliver, bring it back' : 'already collected: return it to the business') : 'not collected yet: skip this collection';
    notifyStaff(o, 'operations', 'Order cancelled by the business', action);
    if (o.driverId) notifyStaff(o, 'driver', 'Order cancelled by the business', action);
    if (!withUs && o.driverId) releaseDriverIfIdle(o.driverId, o.id);
    return save(o);
  }
  // closeReturn: a cancelled order's package is back with the sender. Closes the return task and any return stop still open on the route.
  function closeReturn(o, by, note) {
    o.cancellation = Object.assign({}, o.cancellation, { returnStatus: 'done', returnedAt: now(), returnedBy: by, returnNote: note || '' });
    ((o.route && o.route.stops) || []).forEach(s => { if (s.type === 'return' && s.status !== 'done' && s.status !== 'skipped') { s.status = 'done'; s.at = now(); } });
    pushEvent(o, makeEvent('returned', 'Package returned to ' + (o.collection && o.collection.contactName ? o.collection.contactName : o.accountId ? 'the business' : 'the sender') + (note ? ' (' + note + ')' : ''), by, 'public'));
    notifyStaff(o, 'operations', 'Cancelled package returned', 'returned by ' + byName(by));
    if (o.driverId) releaseDriverIfIdle(o.driverId, o.id);
  }
  function markReturned(orderId, p) {
    p = p || {};
    const o = orderOrThrow(orderId);
    if (!o.cancellation || o.cancellation.returnStatus !== 'pending') throw new StoreError('validation', 'Nothing to return for this order');
    closeReturn(o, p.by || (o.driverId ? 'driver:' + o.driverId : 'admin'), p.note);
    return save(o);
  }

  // ---- Cash on delivery (§5.6): driver collects → hands to the office → office pays the business --------------------------
  function cashHandover(driverId, p) {
    p = p || {};
    const ids = p.orderIds || liveOrders().filter(o => o.driverId === driverId && o.cod && o.cod.status === 'collected').map(o => o.id);
    let total = 0, count = 0;
    ids.forEach(id => {
      const o = orderOrThrow(id);
      if (!o.cod || o.cod.status !== 'collected') return;
      o.cod = Object.assign({}, o.cod, { status: 'with_office', handedAt: now(), handedTo: p.by || 'admin', handoverRef: p.reference || '' });
      total += o.cod.collectedAmount || 0; count++;
      pushEvent(o, makeEvent('cod_handover', 'Cash ' + fmt(o.cod.collectedAmount || 0) + ' handed to the office by ' + driverName(o.driverId), p.by, 'internal'));
      save(o);
    });
    if (count) audit('cash_handover', driverName(driverId) + ' handed over ' + fmt(total) + ' in cash for ' + count + ' order' + (count > 1 ? 's' : ''), p.by || 'admin', { driverId, total });
    return { count, total };
  }
  function remitCash(accountId, p) {
    p = p || {};
    const acc = readCol('business_accounts').find(a => a.id === accountId); if (!acc) throw new StoreError('not_found', 'Business account not found');
    const ids = p.orderIds || liveOrders().filter(o => o.accountId === accountId && o.cod && o.cod.status === 'with_office').map(o => o.id);
    let total = 0, count = 0;
    ids.forEach(id => {
      const o = orderOrThrow(id);
      if (!o.cod || o.cod.status !== 'with_office') return;
      o.cod = Object.assign({}, o.cod, { status: 'remitted', remittedAt: now(), remittedBy: p.by || 'admin', remittanceRef: p.reference || '' });
      total += o.cod.collectedAmount || 0; count++;
      // Internal: the business name and the transfer reference are not for the receiver's tracking page. The business is still told
      // (orders with cash on delivery are business orders, so order.customer is the business).
      const ev = makeEvent('cod_remitted', 'Cash on delivery ' + fmt(o.cod.collectedAmount || 0) + ' paid to ' + acc.name + (p.reference ? ' (ref ' + p.reference + ')' : ''), p.by, 'internal');
      pushEvent(o, ev); notify(o, ev);
      save(o);
    });
    if (count) audit('cash_remitted', 'Paid ' + fmt(total) + ' cash on delivery to ' + acc.name + ' for ' + count + ' order' + (count > 1 ? 's' : '') + (p.reference ? ' (ref ' + p.reference + ')' : ''), p.by || 'admin', { accountId, total });
    return { count, total };
  }

  // ---- Accumulated off days (§7): earned by working the weekly off day, used through 'off_day' leave ---------------------------
  function offDayBalance(staffId) {
    const st = readCol('staff').find(x => x.id === staffId); if (!st) throw new StoreError('not_found', 'Employee not found');
    const hr = settings().hr || {};
    const offDay = hr.weeklyOffDay != null ? Number(hr.weeklyOffDay) : 5;
    const od = st.offDays || {};
    const earned = new Set(readCol('attendance').filter(a => a.staffId === staffId && a.date && new Date(a.date + 'T12:00:00').getDay() === offDay).map(a => a.date)).size;
    const taken = readCol('leaves').filter(l => l.staffId === staffId && l.type === 'off_day' && l.status === 'approved').reduce((n, l) => n + (Number(l.days) || 0), 0);
    const opening = Number(od.opening) || 0, adjust = Number(od.adjust) || 0;
    const net = opening + earned + adjust - taken;
    // balance never shows below 0; overdrawn is how many days were taken beyond it (approved before the balance was checked).
    return { opening, earned, adjust, taken, balance: Math.max(0, net), overdrawn: Math.max(0, -net), weeklyOffDay: offDay };
  }

  // ---- Address books: customers (§2.1) and business collection points (§5.1) -----------------------------------------------
  function saveAddress(phone, a) {
    const ph = normPhone(phone); if (!ph) throw new StoreError('validation', 'A valid phone number is required');
    if (!a || !String(a.address || '').trim()) throw new StoreError('validation', 'Enter the address');
    let c = readCol('customers').find(x => x.phone === ph);
    if (!c) c = insert('customers', { name: a.customerName || '', phone: ph, email: '', notify: 'whatsapp', addresses: [], lastOrderAt: null, orderCount: 0 });
    const list = (c.addresses || []).map(x => x.id ? x : Object.assign({ id: MDM.id('adr') }, x));
    const rec = { id: a.id || MDM.id('adr'), label: String(a.label || 'Other').trim() || 'Other', address: String(a.address).trim(), zone: a.zone || 'male', landmark: a.landmark || '', meetAt: a.meetAt || 'door', contactName: a.contactName || '', contactPhone: a.contactPhone || '', notes: a.notes || '' };
    const i = list.findIndex(x => x.id === rec.id);
    if (i >= 0) list[i] = Object.assign({}, list[i], rec); else list.push(rec);
    return update('customers', c.id, { addresses: list });
  }
  function removeAddress(phone, id) {
    const c = readCol('customers').find(x => x.phone === normPhone(phone)); if (!c) throw new StoreError('not_found', 'Customer not found');
    return update('customers', c.id, { addresses: (c.addresses || []).filter(x => x.id !== id) });
  }
  function saveCollectionPoint(accountId, pt) {
    const acc = readCol('business_accounts').find(a => a.id === accountId); if (!acc) throw new StoreError('not_found', 'Business account not found');
    if (!pt || !String(pt.address || '').trim()) throw new StoreError('validation', 'Enter the collection address');
    const list = (acc.collectionPoints || []).map(x => Object.assign({}, x));   // copies: the saved points are never changed in place
    const rec = { id: pt.id || MDM.id('cpt'), label: String(pt.label || 'Collection point').trim(), address: String(pt.address).trim(), zone: pt.zone || acc.zone || 'male', landmark: pt.landmark || '', contactName: pt.contactName || acc.contactName || '', contactPhone: pt.contactPhone || acc.phone || '', preferredTime: pt.preferredTime || '', isDefault: !!pt.isDefault };
    if (rec.isDefault) list.forEach(x => { x.isDefault = false; });
    const i = list.findIndex(x => x.id === rec.id);
    if (i >= 0) list[i] = Object.assign({}, list[i], rec); else list.push(rec);
    if (!list.some(x => x.isDefault) && list.length) list[0].isDefault = true;
    return update('business_accounts', accountId, { collectionPoints: list });
  }
  function removeCollectionPoint(accountId, id) {
    const acc = readCol('business_accounts').find(a => a.id === accountId); if (!acc) throw new StoreError('not_found', 'Business account not found');
    const list = (acc.collectionPoints || []).filter(x => x.id !== id).map(x => Object.assign({}, x));
    if (list.length && !list.some(x => x.isDefault)) list[0].isDefault = true;
    return update('business_accounts', accountId, { collectionPoints: list });
  }
  // business_requests.photos = [{ fileId, note }]: the business sends a photo of each of its usual package sizes (24/10/2026); the
  // account keeps them as packagePhotos. packagePhotoId stays the first one so older readers and older records (one photo) keep working.
  // requestPhotos(requestOrAccount) → [{ fileId, note }].
  MDM.requestPhotos = r => {
    const list = r ? (Array.isArray(r.photos) && r.photos.length ? r.photos : r.packagePhotos) : null;
    if (Array.isArray(list) && list.length) return list.filter(x => x && x.fileId);
    return r && r.packagePhotoId ? [{ fileId: r.packagePhotoId, note: '' }] : [];
  };
  // §1.3: the office looks at the package photos, picks the size categories and agrees a fixed rate for each (the business no longer
  // picks a size itself).
  function approveBusinessRequest(requestId, p) {
    p = p || {};
    const req = readCol('business_requests').find(r => r.id === requestId); if (!req) throw new StoreError('not_found', 'Request not found');
    if (req.status === 'approved') throw new StoreError('validation', 'This request is already approved');
    const rates = {}; Object.keys(p.rates || {}).forEach(k => { const v = Math.round(Number(p.rates[k])); if (v > 0) rates[k] = v; });
    if (!Object.keys(rates).length) throw new StoreError('validation', 'Agree a rate for at least one package size');
    const tiers = MDM.pricing.businessTiers(settings()).map(t => t.value).filter(k => rates[k] != null);
    // A business that already has an account is linked to it (linkBusinessRequest), never given a second one: until 25/11/2026 an
    // existing business that sent a request could get a new, empty account, and signing in then showed that one ("records reset").
    const taken = MDM.sameBusiness(req, readCol('business_accounts'), true)[0];
    if (taken) throw new StoreError('validation', taken.name + ' already has this ' + (taken.phone === req.phone || taken.landline === req.phone ? 'number' : 'email') + '. Link the request to it instead.');
    const photos = MDM.requestPhotos(req);
    const acc = insert('business_accounts', { name: req.name, contactName: req.contactName, phone: req.phone, landline: req.landline || '', email: req.email || '', tin: req.tin || '', zone: req.zone, pickupAddress: req.pickupAddress, pickupWindow: req.pickupWindow || '',
      pickupFrom: req.pickupFrom || 'address', packagePhotos: photos,
      rates, tiers, ratePerPackage: rates[tiers[0]], packagePhotoId: req.packagePhotoId || (photos[0] ? photos[0].fileId : null), assessment: p.notes || '', priorityAllowed: true, status: 'approved', approvedAt: now(), approvedBy: p.by || 'admin',
      collectionPoints: [{ id: MDM.id('cpt'), label: 'Main', address: req.pickupAddress, zone: req.zone, landmark: '', contactName: req.contactName, contactPhone: req.phone, preferredTime: '', isDefault: true }] });
    update('business_requests', requestId, { status: 'approved', accountId: acc.id, decidedAt: now(), decidedBy: p.by || 'admin', rates });
    audit('business_approved', 'Business account approved: ' + req.name + ' (' + tiers.map(k => k + ' ' + fmt(rates[k])).join(', ') + ')', p.by || 'admin', { accountId: acc.id });
    return acc;
  }
  // MDM.sameBusiness(request, accounts, strict) → the accounts that are this request's business: the same mobile number or email, and
  // unless strict, also the same landline or name. The office's Approve suggests them; approving refuses the strict ones.
  MDM.sameBusiness = function (req, accounts, strict) {
    const low = s => String(s || '').trim().toLowerCase();
    const ph = req && req.phone, land = req && req.landline, em = low(req && req.email), name = low(req && req.name);
    return (accounts || []).filter(a => (ph && (a.phone === ph || a.landline === ph)) || (em && low(a.email) === em)
      || (!strict && ((land && (a.phone === land || a.landline === land)) || (name && low(a.name) === name))));
  };
  // linkBusinessRequest(requestId, accountId, { useEmail, by }): a request from a business that already has an account (client,
  // 25/11/2026: linking left the request's sample photos and collection address behind). The request is approved onto that account,
  // which keeps its orders, rates, invoices and sign-in, and takes the request's package photos and, when it is new to the account,
  // its collection address. The request's email becomes the account's only with useEmail: it is then the account's sign-in, and a
  // request can be sent by anyone with any number and email, so the office ticks it once the business has confirmed the email is
  // theirs (30/11/2026; it was taken by itself when the account had none).
  function linkBusinessRequest(requestId, accountId, p) {
    p = p || {};
    const req = readCol('business_requests').find(r => r.id === requestId); if (!req) throw new StoreError('not_found', 'Request not found');
    if (req.status === 'approved') throw new StoreError('validation', 'This request is already approved');
    const acc = readCol('business_accounts').find(a => a.id === accountId); if (!acc) throw new StoreError('not_found', 'Business account not found');
    const by = p.by || 'admin', at = now(), low = s => String(s || '').trim().toLowerCase();
    const had = MDM.requestPhotos(acc);
    const added = MDM.requestPhotos(req).filter(x => !had.some(h => h.fileId === x.fileId)).map(x => ({ fileId: x.fileId, note: x.note || '', tier: x.tier || '', at, by }));
    const photos = had.concat(added).slice(0, 30);
    const points = (acc.collectionPoints || []).map(x => Object.assign({}, x));
    const addr = String(req.pickupAddress || '').trim();
    const newPoint = !!addr && !points.some(x => low(x.address) === low(addr));
    if (newPoint) points.push({ id: MDM.id('cpt'), label: points.length ? 'From the request' : 'Main', address: addr, zone: req.zone || acc.zone || 'male', landmark: '',
      contactName: req.contactName || acc.contactName || '', contactPhone: req.phone || acc.phone || '', preferredTime: '', isDefault: !points.length });
    const patch = { packagePhotos: photos, packagePhotoId: acc.packagePhotoId || (photos[0] ? photos[0].fileId : null), collectionPoints: points };
    const email = low(req.email);
    if (email && p.useEmail && email !== low(acc.email)) patch.email = email;
    if (!acc.landline && req.landline && req.landline !== acc.phone) patch.landline = req.landline;
    if (!acc.pickupAddress && addr) patch.pickupAddress = addr;
    const saved = update('business_accounts', accountId, patch);
    update('business_requests', requestId, { status: 'approved', accountId, decidedAt: at, decidedBy: by });
    const what = [added.length ? added.length + ' package photo' + (added.length > 1 ? 's' : '') : '', newPoint ? 'its collection address' : '', patch.email ? 'sign-in email ' + patch.email : ''].filter(Boolean);
    audit('business_approved', 'Business request from ' + req.name + ' linked to ' + acc.name + (what.length ? ', with ' + what.join(', ') : ''), by, { accountId });
    return saved;
  }
  // createBusinessAccount: the office opens an account directly, without a sign-up request (client, 01/11/2026). Signing in comes
  // later: whoever signs in with the account's email, or its mobile number, gets the account (app.link_user on the live service).
  function createBusinessAccount(d) {
    d = d || {};
    const name = String(d.name || '').trim(), phone = normPhone(d.phone), email = String(d.email || '').trim().toLowerCase();
    if (!name) throw new StoreError('validation', 'Enter the business name');
    if (!phone) throw new StoreError('validation', 'Enter a valid mobile number');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new StoreError('validation', 'Enter a valid email address');
    const taken = readCol('business_accounts').find(a => a.phone === phone || (email && String(a.email || '').toLowerCase() === email));
    if (taken) throw new StoreError('validation', taken.name + ' already has this ' + (taken.phone === phone ? 'number' : 'email'));
    const rates = {}; Object.keys(d.rates || {}).forEach(k => { const v = Math.round(Number(d.rates[k])); if (v > 0) rates[k] = v; });
    if (!Object.keys(rates).length) throw new StoreError('validation', 'Agree a rate for at least one package size');
    const tiers = MDM.pricing.businessTiers(settings()).map(t => t.value).filter(k => rates[k] != null);
    const zone = d.zone || 'male', address = String(d.pickupAddress || '').trim(), contactName = String(d.contactName || '').trim();
    const acc = insert('business_accounts', { name, contactName, phone, landline: normPhone(d.landline) || '', email, tin: String(d.tin || '').trim(), zone, pickupAddress: address, pickupWindow: '',
      pickupFrom: 'address', packagePhotos: [], rates, tiers, ratePerPackage: rates[tiers[0]], packagePhotoId: null, assessment: String(d.notes || '').trim(), priorityAllowed: true,
      status: 'approved', approvedAt: now(), approvedBy: d.by || 'admin',
      collectionPoints: address ? [{ id: MDM.id('cpt'), label: 'Main', address, zone, landmark: '', contactName, contactPhone: phone, preferredTime: '', isDefault: true }] : [] });
    audit('business_created', 'Business account opened by our team: ' + name + ' (' + tiers.map(k => k + ' ' + fmt(rates[k])).join(', ') + ')', d.by || 'admin', { accountId: acc.id });
    return acc;
  }
  function setBusinessRates(accountId, rates, by, notes) {
    const acc = readCol('business_accounts').find(a => a.id === accountId); if (!acc) throw new StoreError('not_found', 'Business account not found');
    const clean = {}; Object.keys(rates || {}).forEach(k => { const v = Math.round(Number(rates[k])); if (v > 0) clean[k] = v; });
    if (!Object.keys(clean).length) throw new StoreError('validation', 'Keep at least one package size with a rate');
    const tiers = MDM.pricing.businessTiers(settings()).map(t => t.value).filter(k => clean[k] != null);
    // What each size means for this business (client, 20/11/2026: "write any description for these"): rateNotes { small: '…' }.
    const patch = { rates: clean, tiers, ratePerPackage: clean[tiers[0]] };
    if (notes && typeof notes === 'object') { patch.rateNotes = {}; tiers.forEach(k => { const v = String(notes[k] || '').trim().slice(0, 160); if (v) patch.rateNotes[k] = v; }); }
    const saved = update('business_accounts', accountId, patch);
    audit('business_rates', 'Rates for ' + acc.name + ': ' + tiers.map(k => k + ' ' + fmt(clean[k])).join(', '), by || 'admin', { accountId });
    return saved;
  }
  // The packages a business sends, with a photo each (client, 20/11/2026: "submit one or several package sizes and pictures for each
  // when requesting a business account ... and have the option to enter more with pictures, for the expansion of their packaging").
  // A request's photos carry the size the business thinks it is ({ fileId, note, tier }); the account keeps them (packagePhotos) and
  // the business or the office adds more: addBusinessPackage(accountId, { fileId, tier, note, by }).
  function addBusinessPackage(accountId, p) {
    p = p || {};
    const acc = readCol('business_accounts').find(a => a.id === accountId); if (!acc) throw new StoreError('not_found', 'Business account not found');
    if (!p.fileId) throw new StoreError('validation', 'Add a photo of the package');
    const list = MDM.requestPhotos(acc);
    if (list.some(x => x.fileId === p.fileId)) return clone(acc);
    if (list.length >= 30) throw new StoreError('validation', 'Up to 30 package photos. Remove one first.');
    const by = p.by || 'admin', tier = MDM.pricing.businessTiers(settings()).some(t => t.value === p.tier) ? p.tier : '';
    const item = { fileId: p.fileId, note: String(p.note || '').trim().slice(0, 120), tier, at: now(), by };
    const saved = update('business_accounts', accountId, { packagePhotos: list.concat([item]), packagePhotoId: acc.packagePhotoId || p.fileId });
    audit('business_package', acc.name + ': package photo added' + (item.note ? ' (' + item.note + ')' : ''), by, { accountId });
    // A package type the business adds itself is for the office to look at: it may need a size and a rate.
    if (String(by).indexOf('business:') === 0) insert('notifications', { orderId: null, code: null, to: 'operations', name: 'Operations', audience: 'operations', channel: 'app', event: 'staff_operations', title: 'New package type',
      message: acc.name + ' added a package photo' + (item.note ? ': ' + item.note : '') + '. Check its size and rate.', status: 'sent', at: now() });
    return saved;
  }
  function removeBusinessPackage(accountId, fileId, p) {
    const acc = readCol('business_accounts').find(a => a.id === accountId); if (!acc) throw new StoreError('not_found', 'Business account not found');
    const list = MDM.requestPhotos(acc), next = list.filter(x => x.fileId !== fileId);
    if (next.length === list.length) return clone(acc);
    audit('business_package', acc.name + ': package photo removed', (p && p.by) || 'admin', { accountId });
    return update('business_accounts', accountId, { packagePhotos: next, packagePhotoId: acc.packagePhotoId === fileId ? (next[0] ? next[0].fileId : null) : acc.packagePhotoId });
  }

  // ---- Who may see an order's details (privacy, client 24/10/2026) --------------------------------------------------------
  // Anyone with an order code can open the tracking page; only the order's owner sees names, phones, addresses, the price, payment,
  // the invoice and files. Owners: our office (mdm:session), the business that sent it (mdm:business), the customer signed in with the
  // order's phone (mdm:me), and the browser that placed it (mdm:placed, written when the request page lands on track/?new=1).
  // The live service applies its own rule to api/track; there a shared link's order arrives without customer details anyway.
  const PLACED_KEY = 'mdm:placed', PLACED_CAP = 50;
  function placedIds() { const v = readRaw(PLACED_KEY, []); return Array.isArray(v) ? v : []; }
  MDM.rememberPlaced = function (orderId) {
    if (!orderId) return;
    try { localStorage.setItem(PLACED_KEY, JSON.stringify([orderId].concat(placedIds().filter(x => x !== orderId)).slice(0, PLACED_CAP))); } catch (e) { /* storage blocked: owner for this page only */ }
  };
  MDM.ownsOrder = function (o) {
    if (!o) return false;
    const office = readRaw('mdm:session', null), biz = readRaw('mdm:business', null), me = readRaw('mdm:me', null);
    if (office && office.role) return true;
    if (biz && biz.accountId && o.accountId && biz.accountId === o.accountId) return true;
    const mine = me && me.phone ? normPhone(me.phone) : null, theirs = o.customer && o.customer.phone ? normPhone(o.customer.phone) : null;
    if (mine && theirs && mine === theirs) return true;
    return placedIds().indexOf(o.id) >= 0;
  };

  // ---- Public surface: every method returns a Promise -----------------------------------------------------------------
  const P = fn => function () { const args = arguments; return new Promise((resolve, reject) => { try { resolve(fn.apply(null, args)); } catch (e) { reject(e); } }); };
  // The generic writes a page may still make on an order (a slip on the checkout page) stop at a deleted one, so they cannot clear
  // the mark, cannot set it either, and never take an order or a bulk order out: that is deleteOrder, which keeps it.
  const kept = col => col === 'orders' || col === 'batches';
  function unmarked(col, id, patch) {
    if (!kept(col)) return patch;
    const cur = id ? readCol(col).find(x => x.id === id) : null;
    if (cur && cur.deleted) throw new StoreError('not_found', cur.code + ' was deleted');
    if (patch && typeof patch === 'object' && patch.deleted) throw new StoreError('validation', 'An order is deleted with Delete order, and restored with Restore order');
    return patch;
  }
  const insertDoc = (col, doc) => insert(col, unmarked(col, doc && doc.id, doc));
  function updateDoc(col, id, patch) { unmarked(col, id, patch); return update(col, id, typeof patch === 'function' ? cur => unmarked(col, null, patch(cur)) : patch); }
  const removeDoc = (col, id) => { if (kept(col)) throw new StoreError('validation', 'An order is never removed: delete it with Delete order, which keeps it'); return remove(col, id); };
  MDM.store = {
    ready, get readyState() { return readyState; }, COLLECTIONS,
    get: P(get), list: P(list), insert: P(insertDoc), update: P(updateDoc), remove: P(removeDoc),
    settings: P(settings), saveSettings: P(saveSettings), subscribe,
    reset: P(reset), exportJSON: P(exportJSON), importJSON: P(importJSON),
    _boot: boot, get _tabId() { return getTabId(); },
    audit: P(audit), transition: P(transition), addEvent: P(addEvent), addNote: P(addNote),
    createOrder: P(createOrder), modifyOrder: P(modifyOrder), editShopItems: P(editShopItems), addAdjustment: P(addAdjustment), confirmPrice: P(confirmPrice), updatePackages: P(updatePackages),
    addPackage: P(addPackage), addReceipt: P(addReceipt), markInvoicePaid: P(markInvoicePaid), submitInvoicePayment: P(submitInvoicePayment), rejectInvoicePayment: P(rejectInvoicePayment),
    editPackage: P(editPackage), removePackage: P(removePackage),
    addBusinessPackage: P(addBusinessPackage), removeBusinessPackage: P(removeBusinessPackage),
    requestPayment: P(requestPayment), submitPayment: P(submitPayment), verifyPayment: P(verifyPayment), markPaid: P(markPaid), rejectPayment: P(rejectPayment), recordRefund: P(recordRefund), markSettled: P(markSettled),
    cancel: P(cancel), requestCancel: P(requestCancel), decideCancel: P(decideCancel), deleteOrder: P(deleteOrder), restoreOrder: P(restoreOrder), requestPriority: P(requestPriority), decidePriority: P(decidePriority),
    assignDriver: P(assignDriver), dispatch: P(dispatch), startRoute: P(startRoute), outForDelivery: P(outForDelivery), setStop: P(setStop), resolveFailure: P(resolveFailure), undoStep: P(undoStep), addStopPhoto: P(addStopPhoto), removePhoto: P(removePhoto),
    handToOffice: P(handToOffice), changeDeliveryMethod: P(changeDeliveryMethod),
    driverRoute: P(driverRoute), createBatch: P(createBatch), batchCollected: P(batchCollected), assignCollector: P(assignCollector), assignByZone: P(assignByZone), batchStatus: P(b => batchStatus(b)),
    createStoreOrder: P(createStoreOrder), punchIn: P(punchIn), punchOut: P(punchOut), openShift: P(openShift), requestLeave: P(requestLeave), decideLeave: P(decideLeave),
    upsertCustomer: P(upsertCustomer), editCustomer: P(editCustomer), createInvoice: P(createInvoice), orderByCode: P(orderByCode),
    addCharge: P(addCharge), setChargeBillable: P(setChargeBillable), voidCharge: P(voidCharge), reimburseCharges: P(reimburseCharges), addVehicleCharge: P(addVehicleCharge),
    updateBoat: P(updateBoat), businessCancel: P(businessCancel), markReturned: P(markReturned), cashHandover: P(cashHandover), remitCash: P(remitCash),
    offDayBalance: P(offDayBalance), saveAddress: P(saveAddress), removeAddress: P(removeAddress), saveCollectionPoint: P(saveCollectionPoint), removeCollectionPoint: P(removeCollectionPoint),
    approveBusinessRequest: P(approveBusinessRequest), linkBusinessRequest: P(linkBusinessRequest), createBusinessAccount: P(createBusinessAccount), setBusinessRates: P(setBusinessRates), deliveryEndpoint: P(d => deliveryEndpoint(d)),
    buildStops: P(o => buildStops(clone(o))),
    // _list also returns deleted orders: the live service's js/remote.js matches and catches up the page's copy through it.
    _buildStops: buildStops, _batchStatus: batchStatus, _list: (col, q) => list(col, Object.assign({}, q, { deleted: 'all' })), _settings: settings, _offDayBalance: offDayBalance,   // synchronous, for seed.js, geo zones and reports
  };
})(window.MDM);
