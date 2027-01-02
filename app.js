/* 引落ナビ — 画面・保存・バックアップ（データはこの端末の中だけに保存し、外部へは送信しません） */
(function () {
  'use strict';
  const C = window.KCalc;
  const APP_VERSION = '2027.01.02f';
  /** ファイルの一部だけが新しい（アップロード漏れ・古いキャッシュ）と計算が合わなくなるので知らせる */
  /** 古いままのファイル名（なければ空）。native.js は中身が変わったときだけ気にする */
  function staleFiles() {
    const out = [];
    if (!C || C.VERSION !== APP_VERSION) out.push('calc.js');
    if (!window.NyukinNative || (window.NyukinNative.API || 1) < 1) out.push('native.js');
    return out;
  }
  function versionMismatch() { return staleFiles().length > 0; }
  // Web版で古いファイルが残っていたら、1回だけ静かに読み込み直す（アプリ版はファイルが中に入っているので何もしない）
  try {
    if (versionMismatch() && !(window.NyukinNative && window.NyukinNative.isNative) && !sessionStorage.getItem('navi.vreload')) {
      sessionStorage.setItem('navi.vreload', '1');
      const go = () => location.reload();
      if (navigator.serviceWorker && navigator.serviceWorker.getRegistration) navigator.serviceWorker.getRegistration().then(r => r && r.update()).catch(() => {}).finally(() => setTimeout(go, 300)); else go();
    }
  } catch (e) { /* 読み込み直しはできなくても、そのまま動かす */ }
  const N = window.NyukinNative || { isNative: false, ready: Promise.resolve() };
  let cloud = { available: false, data: null }; // iCloud（アプリ版のみ）
  const KEY = 'kakeibo.data.v1';
  const META = 'kakeibo.meta.v1';
  const HISTORY = 'kakeibo.history.v1';
  const HISTORY_DAYS = 7;
  function backupEvery() { return [0, 7, 14, 30].includes(meta.backupEvery) ? meta.backupEvery : 30; }

  let state = null;
  let meta = {};
  let lastSavedAt = null;
  let todayKey = '';

  const $ = (s, r = document) => r.querySelector(s);
  const main = $('#main');
  const nf = new Intl.NumberFormat('ja-JP');

  /* ---------- 共通 ---------- */
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function yen(n) { return n == null ? '未入力' : nf.format(n) + '<span class="yen">円</span>'; }
  function yenTxt(n) { return n == null ? '' : nf.format(n); }
  function md(dt) { return dt.m + '/' + dt.d; }
  function mdw(dt) { const w = C.weekday(dt); return md(dt) + '(' + C.WD[w] + ')'; }
  function isWeekend(dt) { return !C.isBusinessDay(dt); } // 土日・祝日・年末年始
  const SHIFT_LABEL = { after: '休日なら後ろ（翌営業日）', before: '休日なら前（前営業日）', none: 'ずらさない' };
  function shiftSelect(id, mode, aria) {
    return '<select id="' + id + '" data-f="shift" aria-label="' + (aria || '休日の場合') + '">' + ['after', 'before', 'none'].map(k => '<option value="' + k + '"' + (k === mode ? ' selected' : '') + '>' + SHIFT_LABEL[k] + '</option>').join('') + '</select>';
  }
  function validShift(v, def) { return ['after', 'before', 'none'].includes(v) ? v : def; }
  /** 休日でずれた日付の注記 */
  function shiftNote(dt) { if (!dt || !dt.orig) return ''; const n = C.holidayName(dt.orig); return '<span class="shifted">（' + md(dt.orig) + 'が' + (n || '休日') + '）</span>'; }
  function today() { return C.fromDate(new Date()); }
  function keyOf(dt) { return dt.y + '-' + dt.m + '-' + dt.d; }
  function uid(p) { return p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function dayLabel(d) { return d === 'end' ? '月末' : d === 'close' ? '締め日' : d + '日'; }

  /** 金額入力の読み取り（全角数字・カンマ・円を許容。空欄は「未入力」= null） */
  function parseAmount(s) {
    const t = String(s).replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[,，円¥￥\s]/g, '');
    if (t === '') return null;
    if (!/^\d+$/.test(t)) return NaN;
    return Number(t);
  }

  /** 更新日時の表示（日付だけの値は取り込んだデータの日付） */
  function stampText(v) {
    if (!v) return '更新：—';
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) { const [y, m, d] = v.split('-').map(Number); return '更新：' + m + '/' + d + '（取り込み）'; }
    const t = new Date(v); if (isNaN(t)) return '更新：—';
    const y = t.getFullYear() !== new Date().getFullYear() ? t.getFullYear() + '/' : '';
    return '更新：' + y + (t.getMonth() + 1) + '/' + t.getDate() + ' ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
  }
  /** 「保存済み 今日 8:15」のように、最後に保存した日時を出す */
  let autoSaving = false;
  function showSaved() {
    const el = $('#saved'); if (!el) return;
    if (!state) { el.textContent = ''; return; }
    const t = state.savedAt ? new Date(state.savedAt) : null;
    if (!t || isNaN(t)) { el.textContent = '保存済み'; return; }
    const n = new Date(), y = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1);
    const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    const day = same(t, n) ? '今日' : same(t, y) ? '昨日' : (t.getFullYear() !== n.getFullYear() ? t.getFullYear() + '/' : '') + (t.getMonth() + 1) + '/' + t.getDate();
    el.textContent = '保存済み（' + day + ' ' + timeText(t) + '）';
  }
  function timeText(t) { return String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0'); }

  function toast(msg) {
    const el = $('#toast'); el.textContent = msg; el.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(() => { el.hidden = true; }, 2600);
  }

  /* ---------- 保存 ---------- */
  /* 帳簿：人ごとに別のデータ。最初の帳簿（id: main）は以前からの保存場所をそのまま使う */
  const BOOKS = 'kakeibo.books.v1';
  let books = null; // { current, list: [{ id, name }] }
  function dataKey(id) { return id === 'main' ? KEY : KEY + ':' + id; }
  function readBook(id) { try { const s = localStorage.getItem(dataKey(id)); return s ? normalize(JSON.parse(s)) : null; } catch (e) { return null; } }
  function allBooksData(now) {
    return { app: 'kakeibo', kind: 'books', version: 2, exportedAt: now.toISOString(), current: books.current,
      books: books.list.map(b => ({ id: b.id, name: b.name, data: b.id === books.current ? state : (readBook(b.id) || emptyState()) })) };
  }
  /** 1日1回、全帳簿の内容を端末内の履歴に残す（7日分） */
  function snapshot() {
    try {
      const now = new Date(); const day = now.getFullYear() + '-' + (now.getMonth() + 1) + '-' + now.getDate();
      let h = JSON.parse(localStorage.getItem(HISTORY) || '[]'); if (!Array.isArray(h)) h = [];
      const label = (now.getMonth() + 1) + '/' + now.getDate() + '(' + C.WD[now.getDay()] + ') ' + timeText(now) + ' 時点';
      const entry = { day, label, at: now.toISOString(), books: books.list.map(b => ({ name: b.name })), data: allBooksData(now) };
      if (h[0] && h[0].day === day) h[0] = entry; else h.unshift(entry);
      localStorage.setItem(HISTORY, JSON.stringify(h.slice(0, HISTORY_DAYS)));
    } catch (e) { /* 容量不足などのときは履歴だけあきらめる */ }
    if (N.isNative && cloud.available && books) {
      const now = new Date();
      N.cloudSave(allBooksData(now)).then(ok => { if (ok) { meta.cloudAt = now.toISOString(); saveMeta(); const el = $('#cloudAt'); if (el) el.textContent = stampText(meta.cloudAt).replace('更新：', ''); } });
    }
  }
  function saveBooks() { try { localStorage.setItem(BOOKS, JSON.stringify(books)); } catch (e) { /* 次の保存で再試行 */ } }
  function ensureBooks() { if (!books) { books = { current: 'main', list: [{ id: 'main', name: 'メイン' }] }; saveBooks(); } }
  function curBook() { return books && books.list.find(b => b.id === books.current); }
  function load() {
    try { meta = JSON.parse(localStorage.getItem(META) || '{}') || {}; } catch (e) { meta = {}; }
    try { books = JSON.parse(localStorage.getItem(BOOKS) || 'null'); } catch (e) { books = null; }
    if (books && (!Array.isArray(books.list) || !books.list.length)) books = null;
    if (!books && localStorage.getItem(KEY)) ensureBooks(); // 以前の版のデータ
    if (books && !curBook()) books.current = books.list[0].id;
    state = books ? (readBook(books.current) || emptyState()) : null;
    if (state && !state.sample && !meta.firstOpen) { meta.firstOpen = new Date().toISOString(); saveMeta(); } // 使い始めた日（評価のお願いの目安）
  }
  function switchBook(id, keepPage) {
    if (!books || id === books.current) return;
    books.current = id; saveBooks();
    state = readBook(id) || emptyState();
    if (!keepPage) meta.page = 'prep';
    meta.reorder = null; saveMeta();
    renderAll(); showSaved(); window.scrollTo(0, 0); toast('「' + curBook().name + '」の帳簿を開きました');
  }
  function save() {
    try {
      ensureBooks();
      if (!autoSaving) state.savedAt = new Date().toISOString(); // 日付が変わったときの自動処理では更新しない
      localStorage.setItem(dataKey(books.current), JSON.stringify(state));
      clearTimeout(save._h); save._h = setTimeout(snapshot, 1500);
      queueNotify();
      lastSavedAt = new Date();
      showSaved();
    } catch (e) {
      $('#saved').textContent = '保存できませんでした';
      toast('保存できませんでした。バックアップを保存してください');
    }
  }
  /**
   * App Storeの評価のお願い（アプリ版だけ）
   * うまくいった瞬間（引落完了）に、Apple純正の評価画面を出す。満足度で人を振り分けることはしない。
   * 条件：使い始めて7日以上・引落完了を3回以上・前回から120日以上（Apple側でも年3回まで）
   */
  function maybeAskReview() {
    try {
      if (!N.isNative || typeof N.askReview !== 'function' || !state || state.sample) return;
      const now = Date.now();
      if (!meta.firstOpen) meta.firstOpen = new Date(now).toISOString();
      meta.paidCount = (meta.paidCount || 0) + 1;
      const days = (now - new Date(meta.firstOpen)) / 864e5;
      const since = meta.reviewAskedAt ? (now - new Date(meta.reviewAskedAt)) / 864e5 : Infinity;
      if (meta.paidCount >= 3 && days >= 7 && since >= 120) { meta.reviewAskedAt = new Date(now).toISOString(); setTimeout(() => { N.askReview(); }, 1500); }
      saveMeta();
    } catch (e) { /* 評価のお願いは出なくても困らない */ }
  }
  function saveMeta() { try { localStorage.setItem(META, JSON.stringify(meta)); } catch (e) { /* 表示だけの情報 */ } }

  function validDay(d) { return d === 'end' || d === 'close' || (Number.isInteger(d) && d >= 1 && d <= 31); }
  function validAmt(a) { return a === null || (typeof a === 'number' && isFinite(a) && a >= 0); }

  /** 読み込んだデータの形をそろえる。おかしな値があれば例外 */
  /** 期間の始まりの呼び方（帳簿ごと）：給料日／年金の日／収入日 */
  const PAY_LABELS = ['給料日', '年金の日', '収入日', '月初'];
  function PWg() { const c = C.closeSettings(state).d1; return c && c.start === 1 ? '月' : '開始日'; } // 「○○ごと」の言い方（1日始まりなら「月ごと」）
  function PW() { return '開始日'; } // 期間の始まりの呼び方（給料日・年金の日などの呼び分けはやめて「開始日」にそろえる）
  function normalize(d) {
    if (!d || d.app !== 'kakeibo' || !Array.isArray(d.accounts) || !Array.isArray(d.variable) || !Array.isArray(d.fixed)) throw new Error('入金準備帳のデータではありません');
    const item = (x, fixed) => {
      const o = { id: x.id || uid(fixed ? 'f' : 'v'), name: String(x.name || '').trim() || '（名称なし）', day: x.day, account: x.account || '', amount: x.amount == null ? null : Number(x.amount), memo: x.memo || '', updatedAt: x.updatedAt || null, hidden: !!x.hidden, shift: validShift(x.shift, 'after'), month: /^\d{4}-\d{2}$/.test(String(x.month || '')) ? String(x.month) : null };
      if (fixed === 'once') {
        o.date = /^\d{4}-\d{2}-\d{2}$/.test(String(x.date || '')) ? String(x.date) : null; delete o.day;
        if (!o.date) throw new Error('日付が読み取れない項目があります：' + o.name);
        if (!validAmt(o.amount)) throw new Error('金額が読み取れない項目があります：' + o.name);
        return o;
      }
      if (fixed) o.end = x.end || null;
      if (Number(x.nm) === 1) o.nm = 1; // 翌月の引落日（例：翌10日）
      if (!validDay(o.day)) throw new Error('引落日が読み取れない項目があります：' + o.name);
      if (!validAmt(o.amount)) throw new Error('金額が読み取れない項目があります：' + o.name);
      return o;
    };
    const out = {
      app: 'kakeibo', version: 1, source: d.source || '', sample: !!d.sample,
      accounts: d.accounts.map(String),
      variable: d.variable.map(x => item(x, false)),
      fixed: d.fixed.map(x => item(x, true)),
      once: Array.isArray(d.once) ? d.once.map(x => item(x, 'once')) : [],
      balances: {},
      settings: (() => { const cs = C.closeSettings(d);
        // 給料日がまだなければ、締め日の翌日を給料日にする（休日の扱いもそのまま引き継ぐ）
        const sd = cs.d1.start || (cs.d1.day === 'end' ? 1 : cs.d1.day + 1);
        return { startDay: sd, startShift: cs.d1.shift, closeDay: sd === 1 ? 'end' : sd - 1, closeShift: cs.d1.shift, close2On: !!cs.d2, close2Day: cs.d2saved.day, close2Shift: cs.d2saved.shift, close2Start: cs.d2saved.start || null, payLabel: PAY_LABELS.includes(d.settings && d.settings.payLabel) ? d.settings.payLabel : '給料日', prevStart: d.settings && Number(d.settings.prevStart) >= 1 && Number(d.settings.prevStart) <= 31 ? Number(d.settings.prevStart) : null, prevShift: d.settings && d.settings.prevShift ? validShift(d.settings.prevShift, 'before') : null }; })(),
      excludeSurplus: Array.isArray(d.excludeSurplus) ? d.excludeSurplus.map(String).filter(a => d.accounts.map(String).includes(a)) : [],
      accGroups: Array.isArray(d.accGroups) ? d.accGroups.filter(g => g && g.name).map(g => ({ id: String(g.id || uid('g')), name: String(g.name), accounts: (Array.isArray(g.accounts) ? g.accounts : []).map(String).filter(a => d.accounts.map(String).includes(a)), hub: g.hub && d.accounts.map(String).includes(String(g.hub)) ? String(g.hub) : '' })) : [],
      hiddenAccounts: Array.isArray(d.hiddenAccounts) ? d.hiddenAccounts.map(String).filter(a => d.accounts.map(String).includes(a)) : [],
      income: Array.isArray(d.income) && d.income.length ? d.income.map(i => Object.assign({ id: i.id || uid('i'), name: String(i.name), day: i.day, amount: i.amount == null ? null : Number(i.amount), hidden: !!i.hidden, shift: validShift(i.shift, 'before'),
          account: i.account && d.accounts.map(String).includes(String(i.account)) ? String(i.account) : '', vary: !!i.vary, bi: !!i.bi, forOff: [0, 1, 2].includes(Number(i.forOff)) ? Number(i.forOff) : 0, month: /^\d{4}-\d{2}$/.test(String(i.month || '')) ? i.month : null },
          /^\d{4}-\d{2}-\d{2}$/.test(String(i.date || '')) ? { date: i.date } : {},
          Array.isArray(i.months) && i.months.length ? { months: i.months.map(Number).filter(m => m >= 1 && m <= 12).sort((a, b) => a - b) } : {}))
        : [],
      transfers: Array.isArray(d.transfers) ? d.transfers.filter(t => t && t.from && t.to && Number(t.amount) > 0).map(t => ({ id: t.id || uid('t'), at: t.at || null, fromBook: t.fromBook || null, from: String(t.from), toBook: t.toBook || null, to: String(t.to), amount: Number(t.amount), fee: Number(t.fee) || 0, feeFrom: t.feeFrom === 'amount' ? 'amount' : 'source', undone: !!t.undone })).slice(0, 30) : [],
      history: Array.isArray(d.history) ? d.history.filter(h => h && /^\d{4}-\d{2}-\d{2}$/.test(String(h.date))).map(h => ({ id: h.id || uid('h'), date: String(h.date), name: String(h.name || ''), account: String(h.account || ''), amount: h.amount == null ? null : Number(h.amount), kind: String(h.kind || 'その他'), src: h.src || null, auto: !!h.auto, edited: !!h.edited, deductChecked: !!h.deductChecked, deducted: !!h.deducted, paid: !!h.paid, lackSkip: !!h.lackSkip, memo: h.memo ? String(h.memo).slice(0, 40) : '', card: h.card ? String(h.card).slice(0, 40) : '' })) : [],
      historySince: /^\d{4}-\d{2}-\d{2}$/.test(String(d.historySince || '')) ? d.historySince : null,
      deductSince: /^\d{4}-\d{2}-\d{2}$/.test(String(d.deductSince || '')) ? d.deductSince : null,
      savedAt: typeof d.savedAt === 'string' ? d.savedAt : null,
      incHistory: Array.isArray(d.incHistory) ? d.incHistory.filter(h => h && /^\d{4}-\d{2}-\d{2}$/.test(String(h.date))).map(h => ({ id: h.id || uid('r'), date: String(h.date), name: String(h.name || ''), amount: h.amount == null ? null : Number(h.amount), src: h.src || null, auto: !!h.auto, edited: !!h.edited, account: String(h.account || ''), dep: h.dep == null ? null : Number(h.dep), est: !!h.est, forM: /^\d{4}-\d{2}$/.test(String(h.forM || '')) ? h.forM : null })) : [],
      incDepSince: /^\d{4}-\d{2}-\d{2}$/.test(String(d.incDepSince || '')) ? d.incDepSince : null,
      incSince: /^\d{4}-\d{2}-\d{2}$/.test(String(d.incSince || '')) ? d.incSince : null,
      incUntil: /^\d{4}-\d{2}-\d{2}$/.test(String(d.incUntil || '')) ? d.incUntil : null,
      autoDeduct: d.autoDeduct !== false,
      historyUntil: /^\d{4}-\d{2}-\d{2}$/.test(String(d.historyUntil || '')) ? d.historyUntil : null
    };
    for (const a of out.accounts) {
      const b = (d.balances || {})[a] || {};
      out.balances[a] = { amount: b.amount == null ? null : Number(b.amount), updatedAt: b.updatedAt || null };
    }
    return out;
  }

  /* ---------- 画面 ---------- */
  function renderAll() {
    requestAnimationFrame(syncPill);
    const T = today(); todayKey = keyOf(T);
    $('#nav').hidden = !state;
    const bk = $('#books');
    bk.hidden = !state || !books || books.list.length < 2;
    if (state && books) {
      bk.innerHTML = books.list.map((b, i) => '<button class="book b' + (i % 5) + (b.id === books.current ? ' on' : '') + '" data-book="' + esc(b.id) + '"' + (b.id === books.current ? ' aria-current="true"' : '') + '>' + esc(b.name) + '</button>').join('') +
        '<button class="book add" data-act="book-add" aria-label="帳簿を追加">＋ 帳簿</button>';
    }
    $('#today').textContent = T.m + '月' + T.d + '日（' + C.WD[C.weekday(T)] + '）';
    document.querySelector('.todaycard').hidden = !state;
    if (!state) { main.innerHTML = welcomeHTML(); bindWelcome(); return; }
    // ファイルの版がそろっていなくても、画面は止めない（本番で使えなくなるのを防ぐ）。
    // 計算のファイルがまったく読めていないときだけは動かせないので、案内を出す。
    if (!C || typeof C.compute !== 'function') {
      main.innerHTML = '<div class="notice"><div><b>アプリのファイルを読み込めませんでした。</b><br>通信のよい所で、アプリを閉じて開き直してください。</div></div>';
      return;
    }
    C.setCloseCtx(state);
    autoSaving = true; try { recordPast(); rollVariable(); } finally { autoSaving = false; }
    const r = C.compute(state, T);
    if (meta.page === 'accounts') { meta.page = 'balance'; meta.btab = meta.atab === 'books' ? 'books' : 'acc'; }
    if (meta.page === 'settings' && ['acc', 'books'].includes(meta.stab)) { meta.page = 'balance'; meta.btab = meta.stab; meta.stab = 'backup'; }
    if (meta.page === 'prep' && meta.prepPanel === 'flow') { meta.page = 'flow'; meta.prepPanel = 'sched'; }
    const page = PAGES.includes(meta.page) ? meta.page : 'prep';
    const outSeg = '<div class="seg outseg" role="tablist" aria-label="支出の種類">' + [['variable', '変動費'], ['fixed', '固定費']].map(x => '<button type="button" role="tab" data-outtab="' + x[0] + '" class="' + (page === x[0] ? 'on' : '') + '" aria-selected="' + (page === x[0]) + '">' + x[1] + '</button>').join('') + '</div>';
    main.innerHTML = page === 'balance' ? accountPageHTML(r)
      : page === 'variable' ? outSeg + listHTML('variable', '変動費', '何月分の引落かを選んで、金額を入力します。引落が済むと次の月に進みます。1回のみの引落もここに並びます（日付が過ぎたら「済み」にまとまります）。')
      : page === 'fixed' ? outSeg + listHTML('fixed', '固定費', '金額・引落日・口座が変わった時だけ変更します。') + ((state.fixed || []).length ? '<div class="fixbackw"><button class="small" data-act="fix-back-list">' + proMark() + '固定費を過去の記録にまとめて反映</button></div>' : '')
      : page === 'settings' ? settingsHTML()
      : page === 'flow' ? '<section id="sec-flow" aria-label="収支"><div class="section-head"><h2>収支<small class="sub">（' + PWg() + 'ごと）</small></h2></div><div id="flowBox">' + flowHTML() + '</div></section>'
      : page === 'history' ? historyHTML()
      : page === 'income' ? inHTML()
      : (needsSetup() ? setupGuideHTML() : '') + summaryHTML(r, sampleBannerHTML() + (needsSetup() ? '' : backupNoticeHTML())) +
        '<p class="note">表示される金額と日付は、登録した内容から計算した目安です。実際の引落日・金額は金融機関やカード会社の案内で確認してください。</p>';
    if (typeof syncFab === 'function') setTimeout(syncFab, 0);
    document.body.className = document.body.className.replace(/\bpg-\S+/g, '').trim() + ' pg-' + page;
    $('#nav').querySelectorAll('[data-page]').forEach(b => { const on = b.dataset.page === page || (b.dataset.page === 'variable' && page === 'fixed') || (b.dataset.page === 'flow' && page === 'history'); b.classList.toggle('on', on); b.setAttribute('aria-current', on ? 'page' : 'false'); });
    const sb = $('#setBtn'); if (sb) { sb.classList.toggle('on', page === 'settings'); if (page === 'settings') sb.setAttribute('aria-current', 'page'); else sb.removeAttribute('aria-current'); }
    syncPanelPage();
    bindAll();
    if (typeof syncTyping === 'function') syncTyping();
  }

  /** 入力中は入力欄を作り直さず、数字だけ書き換える */
  function refreshNumbers() {
    const r = C.compute(state, today());
    main.querySelectorAll('[data-sum]').forEach(el => { el.innerHTML = yen(r.totals[el.dataset.sum]); });
    const sb = $('#shortbox'); if (sb) { sb.outerHTML = shortboxHTML(r); const bb = main.querySelector('#shortbox [data-act="bulk"]'); if (bb) bb.addEventListener('click', openBulk); bindSurBrk(); }
    const cyc = $('#cycleSec'); if (cyc) { cyc.outerHTML = cycleHTML(); bindCycle(); }
    const fb = $('#flowBox'); if (fb) { fb.innerHTML = flowHTML(); bindFlow(); }
    const scb = $('#schedBox'); if (scb) { scb.innerHTML = schedHTML(); bindSched(); }
    const tt = main.querySelector('[data-total]'); if (tt) { tt.innerHTML = totalInner(r); bindTotal(); }
    const bl = $('#ballist'); if (bl && !bl.contains(document.activeElement)) { bl.innerHTML = balListHTML(r); bindBalList(); }
    const ptH = prepTopHTML(r);
    const pt = $('#prepTop'); if (pt) pt.innerHTML = ptH.top;
    const sn = $('#schedNotice'); if (sn) sn.innerHTML = prepNoticeHTML(r);
    if (pt || sn) { bindPanels(); bindUpcoming(); bindPrepTop(); }
    const up = main.querySelector('.upcoming'); if (up) { up.outerHTML = upcomingHTML(r); bindUpcoming(); }
    const at = $('#acctable'); if (at) { at.outerHTML = acctableHTML(r); main.querySelectorAll('#acctable [data-goto]').forEach(b => b.addEventListener('click', () => gotoBank(b.dataset.goto))); }
    if (!$('#banksSec')) return;
    const shown = [...main.querySelectorAll('.bank:not(.idlebank)')].map(c => c.dataset.bank).join('|');
    if (shown !== r.banks.filter(b => b.active).map(b => b.name).join('|')) {
      const sec = $('#banksSec'); sec.outerHTML = banksHTML(r); bindBalances(); bindLines(); bindXfer(); return;
    }
    for (const b of r.banks) {
      const card = main.querySelector('.bank[data-bank="' + CSS.escape(b.name) + '"]');
      if (!card) continue;
      card.querySelectorAll('[data-bsum]').forEach(el => { el.innerHTML = yen(b.sums[el.dataset.bsum]); });
      const st = card.querySelector('[data-status]'); if (st) st.outerHTML = statusHTML(b, r);
      const af = card.querySelector('[data-after]'); if (af) af.outerHTML = afterHTML(b, r);
      const xb = card.querySelector('.bank-row2 [data-act^="xfer"]');
      if (xb && !card.classList.contains('idlebank') && xb.dataset.act !== (b.shortfall > 0 ? 'xfer-to' : 'xfer-from')) {
        xb.outerHTML = xferBtn(b); bindXfer();
      }
      card.classList.toggle('is-short', b.shortfall > 0);
      card.classList.toggle('nobal', b.balance == null);
      const ln = card.querySelector('.line-list'); if (ln) ln.innerHTML = linesInner(b, r.windows);
      const nx = card.querySelector('.next'); if (nx) nx.innerHTML = nextHTML(b);
    }
  }

  function welcomeHTML() {
    return '<section class="welcome">' +
      '<h2>はじめに</h2>' +
      '<p>口座ごとに「次の締め日（初期設定は25日始まりで、締め日は毎月24日。変更できます）までに、いくら入れておけばよいか」を計算するアプリです。給料日や引落日が休日に当たる場合のずれも計算します。</p>' +
      '<p class="sub" style="margin:0">入力した内容はこの端末の中だけに保存され、外部には送信しません。ログインも不要です。</p>' +
      '<div class="btnrow col"><button class="primary" data-act="start-empty">空の状態ではじめる</button>' +
      '<button data-act="start-sample">サンプルデータで試してみる</button>' +
      (cloud.data ? '<button data-act="cloud-restore">iCloudのバックアップから復元（' + esc(cloudWhen()) + '）</button>' : '') +
      '<label class="fileBtn">バックアップファイルから復元<input type="file" id="restoreFile" accept=".json,application/json"></label></div>' +
      (N.isNative ? '' : '<p class="note">iPhoneでは、Safariの共有ボタンから「ホーム画面に追加」して、ホーム画面のアイコンから使うのがおすすめです（Safariとホーム画面のアプリは、データの保存場所が別になります）。</p>') +
      '<button class="ghost small" data-act="help">使い方を見る</button></section>';
  }

  function cloudWhen() { return cloud.data && cloud.data.exportedAt ? stampText(cloud.data.exportedAt).replace('更新：', '') : ''; }

  function emptyState() { return { app: 'kakeibo', version: 1, source: '', settings: { startDay: 25, startShift: 'before', closeDay: 24, closeShift: 'before', close2On: false, close2Day: 'end', close2Shift: 'none' }, once: [], accounts: [], variable: [], fixed: [], balances: {}, hiddenAccounts: [], income: [] }; }

  /** 架空のサンプル（人名・実在の口座名は使わない） */
  function sampleState() {
    const now = new Date().toISOString();
    const v = (name, day, account, amount) => ({ id: uid('v'), name, day, account, amount, memo: '', updatedAt: now, hidden: false, shift: 'after' });
    const f = (name, day, account, amount, end) => ({ id: uid('f'), name, day, account, amount, end: end || null, memo: '', updatedAt: now, hidden: false, shift: 'after' });
    const A = '生活費口座', B = 'カード引落口座', L = 'ローン口座', M = '現金';
    const d = { app: 'kakeibo', version: 1, source: 'サンプル', sample: true, accounts: [A, B, L, M], hiddenAccounts: [],
      settings: { startDay: 25, startShift: 'before', closeDay: 24, closeShift: 'before', close2On: false, close2Day: 'end', close2Shift: 'none' }, // 給料日（25日）始まり
      variable: [v('クレジットカードA', 27, B, 48000), v('クレジットカードB', 10, B, 23500), v('電気代', 26, A, 9800), v('ガス代', 26, A, 5200), v('水道代', 'end', A, 0)],
      fixed: [f('家族のこづかい', 25, M, 30000), f('住宅ローン', 27, L, 85000, '2045-03'), f('携帯電話', 26, A, 6800), f('生命保険', 27, A, 12000), f('習い事', 5, A, 8000), f('家電の分割払い', 1, B, 4500, '2027-06')],
      balances: {}, income: [{ id: uid('i'), name: '給料', day: 25, amount: 280000, hidden: false, shift: 'before', account: '生活費口座', vary: true }, { id: uid('i'), name: '児童手当', day: 15, amount: 20000, months: [2, 4, 6, 8, 10, 12], hidden: false, shift: 'before' }, { id: uid('i'), name: '臨時収入（例）', day: 20, date: isoOf(C.addDays(today(), 12)), amount: 30000, hidden: false, shift: 'before' }] };
    // 今の期間の始まりから記録して、引落済みの分も見られるようにする（残高は今日入れた扱いなので引かない）
    try { const st0 = isoOf(C.cycle(d, today(), 0).from); d.historySince = st0; d.incSince = st0; } catch (e) { /* 失敗しても今日から */ }
    d.balances[A] = { amount: 40000, updatedAt: now }; d.balances[B] = { amount: 60000, updatedAt: now }; d.balances[L] = { amount: 90000, updatedAt: now }; d.balances[M] = { amount: null, updatedAt: null };
    return d;
  }
  function sampleBannerHTML() {
    if (!state.sample) return '';
    return '<div class="notice"><div><b>サンプルデータを表示しています。</b><br>口座名や金額はすべて架空です。自由に触って試してみてください。</div>' +
      '<div class="btnrow"><button class="primary" data-act="sample-clear">自分のデータではじめる</button>' +
      '<label class="fileBtn">復元する<input type="file" id="restoreFile" accept=".json,application/json"></label></div></div>';
  }
  function allItems() { return state.variable.concat(state.fixed, state.once || []); }
  function needsSetup() { return !state.sample && (state.accounts.length === 0 || allItems().length === 0); }
  function setupGuideHTML() {
    const hasAcc = state.accounts.length > 0, hasItem = allItems().length > 0;
    const step = (done, n, title, sub, btn, act) => '<li class="' + (done ? 'done' : '') + '"><span class="stepn">' + (done ? '✓' : n) + '</span><span class="stept"><b>' + title + '</b><small>' + sub + '</small></span>' + (btn ? '<button class="small' + (done ? '' : ' primary') + '" data-act="' + act + '">' + btn + '</button>' : '') + '</li>';
    return '<section class="guide"><h2>はじめの設定</h2><ol>' +
      step(hasAcc, 1, '口座を登録', '引落に使う銀行口座など', '登録する', 'go-acc') +
      step(hasItem, 2, '支出を登録', '毎月の引落（カード・ローン・公共料金など）', '登録する', 'go-out') +
      step(state.income.length > 0, 3, '収入を登録（任意）', '給料日などの予定を表示します', '登録する', 'go-in') +
      step(false, 4, '口座の残高を入力', 'このページの各口座に入力すると、不足と余りが出ます', '', '') +
      '</ol>' +
      '<div class="restore-line"><span class="sub">以前のデータがある場合は</span><label class="fileBtn">復元する<input type="file" id="restoreFile" accept=".json,application/json"></label></div>' +
      '</section>';
  }

  /* ---------- ご意見・ご要望 ----------
     送信先は Google フォーム（運営が作成）。action と各項目の entry 番号を入れると送れるようになる。
     送るのは、書いた文章・種類・返信先（任意）・アプリの版だけ。家計データは送らない。 */
  const FEEDBACK = { action: 'https://docs.google.com/forms/d/e/1FAIpQLSe89TaBiPdJn5_zRzRyOpU1dtaqAojETH9fv0vfT6PMcy1oeQ/formResponse', kind: '699326865', body: '368195380', reply: '1830457758', ver: '2008749737' };
  const feedbackReady = () => /^https:\/\/docs\.google\.com\/forms\/d\/e\/[\w-]+\/formResponse$/.test(FEEDBACK.action) && !!FEEDBACK.body;
  function openFeedback() {
    const m = $('#modal'); const ready = feedbackReady();
    m.innerHTML = '<div class="sheet form fbsheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">ご意見・ご要望</h2>' +
      '<p class="sub" style="margin:0">使ってみた感想、ほしい機能、不具合などをお聞かせください。いただいた内容は今後の改善に使います。</p>' +
      '<div class="seg fbkind" role="radiogroup" aria-label="種類">' + ['ご要望', '不具合', 'その他'].map((k, i) => '<button type="button" role="radio" data-fbk="' + k + '" class="' + (i ? '' : 'on') + '" aria-checked="' + !i + '">' + k + '</button>').join('') + '</div>' +
      '<label>内容<textarea id="fb-body" rows="6" maxlength="2000" placeholder="例：こういう画面がほしい／ここで止まってしまう など"></textarea></label>' +
      '<label>返信先のメールアドレス（任意）<input class="text" id="fb-reply" type="email" inputmode="email" autocomplete="email" maxlength="200" placeholder="例：name@example.com"></label>' +
      (ready ? '' : '<p class="flag" style="margin:0">送信の準備中です。もうしばらくお待ちください。</p>') +
      '<p class="note" style="margin:0">個人で作っているアプリのため、お返事できないこともあります。いただいたご意見は、すべて読んでいます。</p>' +
      '<div class="btnrow"><button id="mCancel">やめる</button><button id="mOk" class="primary"' + (ready ? '' : ' disabled') + '>送る</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    let kind = 'ご要望';
    m.querySelectorAll('[data-fbk]').forEach(b => b.addEventListener('click', () => { kind = b.dataset.fbk; m.querySelectorAll('[data-fbk]').forEach(x => { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b); }); }));
    $('#mOk').onclick = () => {
      const body = $('#fb-body').value.trim(), reply = $('#fb-reply').value.trim();
      if (!body) { toast('内容を入力してください'); return; }
      if (reply && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(reply)) { toast('メールアドレスの形を確かめてください'); return; }
      if (!feedbackReady()) return;
      // 見えないフォームで Google フォームへ送る（画面は移動しない）
      const name = 'fbsink' + Date.now(); const ifr = document.createElement('iframe'); ifr.name = name; ifr.hidden = true; document.body.appendChild(ifr);
      const f = document.createElement('form'); f.method = 'POST'; f.action = FEEDBACK.action; f.target = name; f.hidden = true;
      const add = (k, v) => { if (!k) return; const i = document.createElement('input'); i.type = 'hidden'; i.name = 'entry.' + k; i.value = v; f.appendChild(i); };
      add(FEEDBACK.kind, kind); add(FEEDBACK.body, body); add(FEEDBACK.reply, reply); add(FEEDBACK.ver, APP_VERSION + (N.isNative ? '（アプリ版）' : '（Web版）'));
      document.body.appendChild(f); f.submit();
      setTimeout(() => { f.remove(); ifr.remove(); }, 8000);
      close(); toast('送りました。ありがとうございます');
    };
  }
  function helpHTML() {
    return '<div class="help"><button class="fbopen" data-act="feedback">ご意見・ご要望を送る ›</button>' +
      '<h3>できること</h3><p>登録した毎月の引落をもとに、口座ごとに「締め日までに必要な金額」を計算します。残高を入力すると、不足している口座と余っている口座がわかります。</p>' +
      '<h3>締め日と期間</h3><p>初めは25日始まり（締め日は毎月24日）で、確認日から次の締め日までの引落で不足と余りを判定します。1日始まり（月末締め）など、もう一つの区切りも見たいときは「口座 → 帳簿・開始日」で「＋ もう一つの開始日を追加」を押すと、2つの締め日（それぞれの開始日の前日）のうち、近いほうまでの引落で不足と余りを判定します。開始日はどちらも1〜31日と、土日・祝日に当たったときの扱い（前の平日・後ろの平日・ずらさない）を選べます。確認日（今日）から次の締め日までの引落で、不足と余りを判定します。</p>' +
      '<h3>休日のずれ</h3><p>土日・祝日・年末年始（12/31〜1/3）に当たる日は、項目ごとに「後ろにずらす／前にずらす／ずらさない」を選べます。初期値は、支出が後ろ（翌営業日）、収入が前（前営業日）です。</p>' +
      '<h3>表示モード</h3><p>標準はライトモード（明るい表示）です。「設定 → 表示」で、ライトモード・ダークモード・自動（iPhoneの設定に合わせる）を選べます。</p>' +
      '<h3>移動と追加</h3><p>下のタブは「引落・支出・口座・収入・収支」です。口座のページは上の「残高｜口座の登録｜帳簿・開始日」で切り替えます。保存・通知・表示の設定は右上の歯車から開きます。支出のページは上の「変動費｜固定費」で切り替えます。口座タブの「残高」で残高を入れ直したり、口座間で移したりできます。下のタブで今のページをもう一度押すか、右下の「↑」で一番上に戻れます。支出のページでは、右下の「＋」や見出しの「＋ 追加」から、ページを移らずに追加できます。「追加して続ける」で何件も続けて入れられます。</p>' +
      '<h3>帳簿</h3><p>家族のお金なども、人ごとに別の帳簿で管理できます。帳簿が2つ以上あると画面上に名前が並び、タップで切り替わります。帳簿の追加は「口座 → 帳簿・開始日」からできます。バックアップは全部の帳簿をまとめて保存します。</p>' +
      '<h3>口座間の移動</h3><p>不足している口座の「ほかの口座から移す」は、その口座へ入れる移動です。それ以外の口座の「ほかの口座へ移す」は、その口座から出す移動です。ほかの帳簿の口座（自分 → 母など）や、非表示の口座とも移動できます。「ほかの口座から移す」や口座タブの「残高移動」で、実際に移したお金を記録すると、両方の残高が書きかわります。不足している口座から開くと、不足額が最初から入ります。手数料は「移動元から別に引く」か「移す金額から引く」を選べ、口座の組み合わせごとに前回の手数料を覚えます。間違えたときは、両方の口座の残高を入れ直してください。</p>' +
      '<h3>収支</h3><p>下のタブの「収支」で、開始日ごとの収入・支出・差し引きがグラフで見られます。引落日が来た分はそのときの金額で自動で残ります。月ごとの合計・先月との差・口座ごとの合計が見られ、実際の金額と違うときは押して直せます。CSVで書き出すとExcelで開けます。</p>' +
      '<h3>プレミアム（iPhoneアプリ版・買い切り）</h3><p>「設定 → 表示」でアプリの色を選べます（ブルー・ピンク・グリーン・パープル・オレンジ）。アプリの色に合わせて、画面上のロゴとホーム画面のアイコンも同じ色になります（アイコンを変えたくないときは、スイッチでオフにできます）。</p>' +
        '<h3>引落前のお知らせ</h3><p>iPhoneアプリ版では、「設定 → 通知」で、引落日の前日8:00に通知でお知らせできます（無料）。プレミアムでは、当日・2日前などのタイミングや時刻を選べて、金額も表示できます。通知の予約はiPhoneの中だけで行い、外部には送りません。ロック画面に金額を出したくないときは「金額も表示する」をオフにしてください。Webアプリ版では通知は届きません。</p>' +
        '<h3>電卓</h3><p>変動費・1回のみの引落の金額欄の右にある電卓のボタンで、明細の合計などをその場で計算できます。入っている金額から計算が始まり、「この金額にする」でそのまま金額欄に入ります（小数は四捨五入します）。</p>' +
        '<h3>何月分の引落か</h3><p>変動費は金額が毎月変わるので、各行で「○月分」を選んで入力します。金額はその月の引落にだけ使い、ほかの月は「未入力」として扱います。選んだ月の引落が済むと、自動で次の月に進んで金額が空になり、次の請求額を入れられる状態になります（済んだ分は「収支」に残ります。0円の項目はそのまま引き継ぎます）。</p>' +
      '<h3>1回のみの引落</h3><p>年払いの保険や税金など、決まった日に1回だけ引き落とされるものは、「変動費」ページの下にある「1回のみの引落」の「＋追加」から、日付を指定して追加します。変動費ページの下に並び、日付が過ぎると「済み」にまとまります。</p>' +
      '<h3>非表示</h3><p>使わなくなった項目・口座・収入は非表示にできます。非表示にしたものは計算に含みません。</p>' +
      '<h3>データの保存</h3><p>入力した内容は変更するたびに自動で、この端末の中だけに保存され、外部には送信しません（アプリ版でiCloudがオンの場合は、あなたのiCloudにも自動でバックアップします）。入力を間違えたときは「設定 → 保存」の自動の履歴から、前の日の状態に戻せます。機種変更やブラウザのデータ削除に備えて、ときどき「ファイル」アプリ（iCloud Driveなど）にバックアップを保存してください。お知らせの間隔は変えられます。</p>' +
      '<h3>ご注意</h3><p>計算結果は目安です。実際の引落日・金額は、金融機関やカード会社の案内で確認してください。</p>' +
      '<p style="margin-top:14px"><a href="https://k5wvk4n6pt-web.github.io/nyukin/privacy.html" target="_blank" rel="noopener">プライバシーポリシー</a></p></div>';
  }
  /** 開いているページの使い方 */
  const HELP_KEYS_BASE = [['prep', '引落ページ'], ['out', '支出ページ'], ['bal', '口座ページ：残高'], ['acc', '口座ページ：口座の登録'], ['books', '口座ページ：帳簿・給料日'], ['income', '収入ページ'], ['flow', '収支ページ'], ['backup', '設定：保存'], ['notify', '設定：通知'], ['view', '設定：表示'], ['etc', '機能・その他']];
  function HELP_KEYS() { return HELP_KEYS_BASE.map(x => x[0] === 'books' ? ['books', '口座ページ：帳簿・' + PW()] : x); }
  function helpKeyNow() {
    const pg = meta.page;
    if (pg === 'variable' || pg === 'fixed') return 'out';
    if (pg === 'balance') return ['acc', 'books'].includes(meta.btab) ? meta.btab : 'bal';
    if (pg === 'income') return 'income';
    if (pg === 'flow' || pg === 'history') return 'flow';
    if (pg === 'settings') return ['notify', 'view'].includes(meta.stab) ? meta.stab : 'backup';
    return 'prep';
  }
  function pageHelp(key) {
    const PG = { out: 'variable', bal: 'balance', acc: 'balance', books: 'balance', income: 'income', flow: 'flow', backup: 'settings', notify: 'settings', view: 'settings' };
    const pg = PG[key] || 'prep', H = (t, b) => '<h3>' + t + '</h3><p>' + b + '</p>';
    if (pg === 'variable' || pg === 'fixed') return ['支出', H('変動費と固定費', '上の「変動費｜固定費」で切り替えます。変動費はカードの請求のように毎月金額が変わるもの、固定費は家賃や保険のように毎月同じ金額のものです。') +
      H('変動費の入れ方', '各行で「○月分」を選んで、請求額を入れます。わからないときは空欄のままで大丈夫です（「未入力」として扱います）。引落が済むと自動で次の月に進みます。金額欄の右の電卓で、明細の合計を計算してそのまま入れられます。') +
      H('固定費', '金額・引落日・口座が変わったときだけ直します。「固定費を記録に反映」で、過去の分をまとめて記録できます。') +
      H('追加・並び替え', '右下の「＋」や見出しの「＋ 追加」から、ページを移らずに追加できます。年払いの保険など1回だけのものは、変動費ページの下の「1回のみの引落」に追加します。使わなくなった項目は非表示にできます。')];
    if (pg === 'balance') {
      const t = key;
      if (t === 'acc') return ['口座の登録', H('口座の追加・名前の変更', '一覧の下の欄に口座名を入れて「追加」を押します。名前を変えると、その口座の引落もまとめて変わります。「並び替え」で順番を変えられます。') +
        H('合計に含める・非表示', '「合計に含める」を外すと、合計残高や余りの合計に入れません。使わない口座は「非表示」にすると計算に含みません。') +
        H('引落日になったら残高から引く', 'オンにすると、引落日になったとき（アプリを開いたとき）に自動で残高から引きます。残高が足りない口座は引きません。') +
        H('口座のグループ', '同じ銀行の口座などをまとめて登録すると、口座タブの「残高」で、グループの必要額と残高の合計が見られます。振込手数料を減らしたいときに便利です。')];
      if (t === 'books') return ['帳簿・' + PW(), H('' + PW() + '（期間の始まり）', '' + PW() + 'の前日が締め日になり、締め日までの引落で不足と余りを判定します。収支も' + PW() + 'から区切ります。' + PW() + 'が土日・祝日のときに、前の平日・後ろの平日・ずらさないを選べます。') +
        H('もう一つの' + PW() + '', '「＋ もう一つの' + PW() + 'を追加」で、たとえば25日始まりのほかに1日始まり（月末締め）の分も見られます。2つの締め日のうち、近いほうまでで判定します。') +
        H('帳簿', '家族のお金なども、人ごとに別の帳簿で管理できます。口座・支出・収入・残高は帳簿ごとに別々です。2冊目からはプレミアムです。')];
      return ['口座の残高', H('残高を入れる', '口座ごとの金額を押すと、その場で残高を入れ直せます。通帳やネットバンキングの今の残高を入れてください。') +
        H('残高移動', '右上の「残高移動」で、口座から口座へ実際に移したお金を記録できます。両方の残高が書きかわります。手数料も記録できます。') +
        H('上の切り替え', '「口座の登録」で口座の追加・名前の変更・グループを、「帳簿・開始日」で開始日（締め日）や帳簿を設定します。')];
    }
    if (pg === 'income') return ['収入', H('収入の登録', '給料などの収入を登録すると、入金日を表示します。ボーナスのような年に何回かの収入や、1回だけの臨時収入も登録できます。') +
      H('入金する口座', '口座を選んでおくと、入金日に自動でその口座の残高へ足します。') +
      H('金額が変わる収入', '変動の収入は「○月分」を選んで金額を入れ、「登録」を押します。入金日のあとに金額を直すと、口座の残高も差の分だけ直ります。')];
    if (pg === 'flow' || pg === 'history') return ['収支', H('グラフ', '' + PWg() + 'ごとの収入（緑）と支出（赤）が並びます。棒を押すと、その期間の内訳と差し引きが見られます。') +
      H('明細の修正・追加', '済みの行を押すと、実際の金額に直せます。「＋ 記録を追加」で、登録していない支出も記録できます。iPhoneアプリ版のプレミアムでは、「レシートを撮る」で合計金額・日付・店名を読み取って入れられます（読み取りはiPhoneの中だけで行い、写真は保存も送信もしません）。') +
      H('書き出し', 'CSVで書き出すと、Excelで開けます（プレミアム）。')];
    if (pg === 'settings') {
      const t = key;
      if (t === 'notify') return ['通知', H('引落前のお知らせ', 'iPhoneアプリ版では、引落日の前日8:00に通知でお知らせできます（無料）。プレミアムでは、当日・2日前などのタイミングや時刻を選べて、金額も表示できます。ロック画面に金額を出したくないときは「金額も表示する」をオフにしてください。通知の予約はiPhoneの中だけで行い、外部には送りません。')];
      if (t === 'view') return ['表示', H('明るさ', 'ライト・ダーク・自動（iPhoneの設定に合わせる）を選べます。') +
        H('アプリの色（プレミアム）', 'ブルー・ピンク・グリーン・パープル・オレンジから選べます。ロゴとホーム画面のアイコンも同じ色になります。') +
        H('ご意見・ご要望', '感想やほしい機能、不具合を運営に送れます。')];
      return ['保存', H('自動の保存', '入力した内容は変更するたびに自動で、この端末の中だけに保存されます。アプリ版でiCloudがオンなら、あなたのiCloudにも自動でバックアップします。') +
        H('自動の履歴', '入力を間違えたときは、前の日の状態に戻せます。') +
        H('ファイルのバックアップ', '機種変更やデータの削除に備えて、「ファイル」アプリ（iCloud Driveなど）に保存できます。')];
    }
    return ['引落', H('いちばん上の枠', '左に次の引落日まであと何日か、右に引落日までに口座へ入れておく必要な金額が出ます。準備ができていれば「準備OK」と出ます。押すと、口座ごとの今の残高・引落額・引落後の残高が見られます。') +
      H('引落予定', '締め日までの引落が日付順に並びます。‹ › で前後の期間も見られます。✎の付いた金額を押すと、その場で金額を入れたり直したりできます。引落が済んだら「引落完了」で残高から引けます。') +
      H('不足と余り', '口座ごとに、締め日までにいくら足りないか・余っているかがわかります。不足している口座には「ほかの口座から移す」で移せます。')];
  }
  function showHelp(key) {
    const fbBtn = '<button class="fbopen" data-act="feedback">ご意見・ご要望を送る ›</button>';
    if (!state) { confirmSheet('使い方', helpHTML(), null, null); const fb0 = $('#modal [data-act="feedback"]'); if (fb0) fb0.addEventListener('click', openFeedback); return; }
    const k = HELP_KEYS().some(x => x[0] === key) ? key : helpKeyNow();
    const name = HELP_KEYS().find(x => x[0] === k)[1];
    const main0 = k === 'etc' ? helpHTML().replace(fbBtn, '') : '<div class="help">' + pageHelp(k)[1] + '</div>';
    const toc = '<div class="helptoc"><div class="ht-h">ほかのページの使い方</div>' + HELP_KEYS().filter(x => x[0] !== k).map(x => '<button type="button" data-help="' + x[0] + '"><span>' + esc(x[1]) + '</span><span class="ht-ar" aria-hidden="true">›</span></button>').join('') + '</div>';
    confirmSheet('使い方', '<div class="help">' + fbBtn + '</div>' + main0 + toc, null, null);
    const h = $('#mt'); if (h) { h.classList.add('helptitle'); h.insertAdjacentHTML('beforeend', '<span class="phelp-k">' + esc(name) + '</span>'); }
    const fb = $('#modal [data-act="feedback"]'); if (fb) fb.addEventListener('click', openFeedback);
    $('#modal').querySelectorAll('[data-help]').forEach(b => b.addEventListener('click', () => { showHelp(b.dataset.help); const sh = $('#modal .sheet'); if (sh) sh.scrollTop = 0; }));
  }

  function backupNoticeHTML() {
    const every = backupEvery();
    if (!every || (N.isNative && cloud.available) || state.sample) return '';
    // 自分のデータを使い始めてから3日たつまでは出さない
    if (!meta.realSince) { meta.realSince = new Date().toISOString(); saveMeta(); }
    if (!meta.lastBackupAt && Date.now() - new Date(meta.realSince) < 3 * 86400000) return '';
    if (meta.snoozeUntil && Date.now() < new Date(meta.snoozeUntil)) return '';
    const last = meta.lastBackupAt ? new Date(meta.lastBackupAt) : null;
    const days = last ? Math.floor((Date.now() - last) / 86400000) : null;
    if (last && days < every) return '';
    const msg = last ? '最後のバックアップから' + days + '日たちました。' : 'まだバックアップがありません。';
    return '<div class="notice"><div><b>' + msg + '</b><br>機種変更やデータの削除に備えて、「ファイル」アプリにバックアップを保存しておくと安心です。</div>' +
      '<div class="btnrow"><button class="primary" data-act="backup">今すぐバックアップ</button><button data-act="snooze">あとで</button></div></div>';
  }


  function shortboxHTML(r) {
    if (!r.banks.some(b => b.balance != null)) {
      return '<div id="shortbox"><div class="shortbox none"><span>残高を入力すると、不足と余りの合計が出ます<small>' + md(r.closing) + '締め</small></span></div></div>';
    }
    // 開いたときは、不足があれば不足の内訳、なければ余りの内訳を最初から表示（閉じたら 'none'）
    const sel = meta.sbSel === 'short' || meta.sbSel === 'plus' ? meta.sbSel : meta.sbSel === 'none' ? null : (r.shortfallTotal > 0 ? 'short' : 'plus');
    const box = (cls, title, count, amount, sub, key) => '<div class="tot ' + cls + '"><span class="tl">' + title + '</span>' +
      '<span class="big num">' + nf.format(amount) + '<span class="yen">円</span></span><small>' + sub + '</small></div>';
    const cl = md(r.closing);
    const short = box(r.shortfallTotal > 0 ? 'short' : 'zero', cl + 'までに入金が必要', r.shortCount, r.shortfallTotal,
      r.shortCount ? r.shortCount + '口座・入金が必要' : '不足の口座はありません', 'short');
    // 余り＝引落口座の引落後の残り（足りない口座はマイナス）＋引落のない口座の残高。マイナスなら「余りなし」
    const inc = r.banks.filter(b => b.balance != null && !b.excluded);
    const dueLeft = inc.filter(b => b.dueActive).reduce((a, b) => a + (b.balance - b.due), 0);
    const idleBal = inc.filter(b => !b.dueActive).reduce((a, b) => a + b.balance, 0);
    const net = dueLeft + idleBal;
    const plusSub = '引落口座の引落後 ' + (dueLeft < 0 ? '−' : '') + nf.format(Math.abs(dueLeft)) + '円 ＋ 引落のない口座 ' + nf.format(idleBal) + '円';
    // 全体の残高：プラスなら残高合計、マイナスなら全体の不足額
    const plus = net >= 0 ? box('plus', cl + '締日後の残高合計', 0, net, plusSub, 'plus')
      : '<div class="tot short"><span class="tl">' + cl + '締日後の残高合計</span><span class="big num"><span class="yen pre">不足</span>' + nf.format(-net) + '<span class="yen">円</span></span><small>' + plusSub + '</small></div>';
    const showAll = serial2(r.endAll) > serial2(r.closing);
    const allLine = showAll ? '<div class="allline"><span>' + md(r.endAll) + 'まで見ると</span><span class="num">不足 <b>' + nf.format(r.shortTotalAll) + '円</b></span><span class="num">余り <b>' + nf.format(r.surplusTotalAll) + '円</b></span></div>' : '';
    const miss = r.balanceMissing > 0 ? '<div class="flag">残高未入力：' + r.balanceMissing + '口座（どちらの合計にも含みません）</div>' : '';
    const bulk = ''; // 「不足をまとめて解消する」ボタンは使わない
    const row = (b, mid, val, cls) => '<div class="surrow ' + cls + '"><span class="sn">' + esc(b.name) + '</span><span class="sc num">' + mid + '</span><span class="sv num">' + val + '<small>円</small></span></div>';
    let detail = '';
    {
      const list = r.banks.filter(b => b.balance != null && b.shortfall > 0).sort((a, b) => b.shortfall - a.shortfall);
      detail = '<div class="sbdetail short"><div class="sbd-h">' + cl + 'までに入金が必要な口座</div>' +
        (list.length ? '<div class="surlist">' + list.map(b => row(b, '残高 ' + nf.format(b.balance) + ' − 引落 ' + nf.format(b.due), nf.format(b.shortfall), 'neg')).join('') +
          '<div class="surrow total"><span class="sn">合計</span><span class="sc"></span><span class="sv num">' + nf.format(r.shortfallTotal) + '<small>円</small></span></div></div>'
          : '<p class="sub" style="margin:0">不足している口座はありません。</p>') + '</div>';
    }
    {
      const list = r.banks.filter(b => b.balance != null && !b.excluded && b.surplus > 0).sort((a, b) => b.surplus - a.surplus);
      const exc = r.banks.filter(b => b.balance != null && b.excluded && b.surplus > 0);
      detail += '<div class="sbdetail plus"><div class="sbd-h">' + cl + 'の引落後に残高が残る口座</div>' +
        (list.length ? '<div class="surlist">' + list.map(b => row(b, '残高 ' + nf.format(b.balance) + ' − 引落 ' + nf.format(b.due), nf.format(b.surplus), 'pos')).join('') +
          '<div class="surrow total"><span class="sn">合計</span><span class="sc"></span><span class="sv num">' + nf.format(r.surplusTotal) + '<small>円</small></span></div></div>'
          : '<p class="sub" style="margin:0">残高が残る口座はありません。</p>') +
        (exc.length ? '<p class="sub" style="margin:6px 0 0">余りに含めない口座：' + exc.map(b => esc(b.name) + '（' + nf.format(b.surplus) + '円）').join('、') + '</p>' : '') + '</div>';
    }
    // 不足があるときは、全体で足りるかどうかを添える
    let both = '';
    if (false) { // 説明は出さない（全体残高の箱で分かるため）
      both = '<div class="sbnet ' + (net >= 0 ? 'ok' : 'bad') + '"><b>' + (net >= 0 ? '全体ではお金は足りています' : '全体でも ' + nf.format(-net) + '円 足りません') + '</b>' +
        '<span>引き落とされる口座にお金がないと引き落とせません。' +
        (net >= 0 ? '銀行で、余っている口座から不足している口座へ ' + nf.format(r.shortfallTotal) + '円 入金してください。' : (r.shortfallTotal + net > 0 ? '銀行で、ほかの口座から不足している口座へ ' + nf.format(r.shortfallTotal + net) + '円 入金したうえで、あと ' + nf.format(-net) + '円 の入金が必要です。' : 'ほかの口座にも余りがないので、' + nf.format(-net) + '円 の入金が必要です。')) + '</span></div>';
    }
    // 給料日（締め日）が2つあるとき：2つ目の締め日まで見た入金必要額も出す
    let second = '';
    if (showAll) {
      const l2 = r.banks.filter(b => b.balance != null && b.shortAll > 0).sort((a, b) => b.shortAll - a.shortAll);
      second = '<div class="sb2' + (r.shortTotalAll > 0 ? ' short' : '') + '"><div class="sb2-h"><span>' + md(r.endAll) + '締めまで見ると</span><b class="num">' +
        (r.shortTotalAll > 0 ? '入金必要額 ¥' + nf.format(r.shortTotalAll) : '入金は不要') + '</b></div>' +
        (l2.length ? '<div class="surlist">' + l2.map(b => row(b, '残高 ' + nf.format(b.balance) + ' − 引落 ' + nf.format(b.total), nf.format(b.shortAll), 'neg')).join('') + '</div>' : '') + '</div>';
    }
    return '<div id="shortbox"><div class="tots">' + short + plus + '</div>' + second + both + detail + miss + '</div>';
  }

  function bindSurBrk() {
    const box = main.querySelector('#shortbox'); if (!box) return;
    box.querySelectorAll('[data-sb]').forEach(b => b.addEventListener('click', () => {
      const cur = box.querySelector('.tot.sel'); const curKey = cur ? cur.dataset.sb : null;
      meta.sbSel = curKey === b.dataset.sb ? 'none' : b.dataset.sb; saveMeta();
      box.outerHTML = shortboxHTML(C.compute(state, today())); bindSurBrk();
    }));
  }
  /* ---------- やさしいイラストのアイコン ---------- */
  const ICON = {
    cal: c => '<svg class="pico" viewBox="0 0 40 40" aria-hidden="true"><rect x="5" y="8" width="30" height="27" rx="6" fill="var(--surface)" stroke="var(' + c + ')" stroke-width="2.6"/><path d="M5 16h30" stroke="var(' + c + ')" stroke-width="2.6"/><path d="M13 5v6M27 5v6" stroke="var(--brown)" stroke-width="2.8" stroke-linecap="round"/><g fill="var(' + c + ')" opacity=".6"><rect x="10" y="20" width="5" height="4" rx="1"/><rect x="18" y="20" width="5" height="4" rx="1"/><rect x="26" y="20" width="5" height="4" rx="1"/><rect x="10" y="27" width="5" height="4" rx="1"/><rect x="18" y="27" width="5" height="4" rx="1"/></g></svg>',
    bank: c => '<svg viewBox="0 0 40 34" aria-hidden="true"><path d="M20 2 L37 11 H3 Z" fill="var(' + c + ')"/><rect x="4" y="11" width="32" height="3" fill="var(' + c + ')"/><g fill="var(' + c + ')"><rect x="7" y="16" width="4" height="11" rx="1"/><rect x="15" y="16" width="4" height="11" rx="1"/><rect x="21" y="16" width="4" height="11" rx="1"/><rect x="29" y="16" width="4" height="11" rx="1"/></g><rect x="3" y="28" width="34" height="4" rx="1.5" fill="var(' + c + ')"/></svg>',
    note: '<svg viewBox="0 0 40 40" aria-hidden="true"><rect x="7" y="6" width="24" height="30" rx="4" fill="var(--surface)" stroke="var(--c-pink)" stroke-width="2.6"/><path d="M12 14h14M12 20h14M12 26h8" stroke="var(--c-pink)" stroke-width="2.4" stroke-linecap="round" opacity=".6"/><path d="M24 30 L35 17 L38 20 L27 33 L23 34 Z" fill="#F7C948" stroke="var(--brown)" stroke-width="1.8" stroke-linejoin="round"/></svg>',
    list: '<svg viewBox="0 0 40 40" aria-hidden="true"><rect x="6" y="6" width="28" height="28" rx="6" fill="var(--surface)" stroke="var(--c-blue)" stroke-width="2.6"/><path d="M12 14h16M12 20h16M12 26h10" stroke="var(--c-blue)" stroke-width="2.6" stroke-linecap="round"/></svg>',
    coins: '<svg viewBox="0 0 40 40" aria-hidden="true"><g stroke="#B7791F" stroke-width="1.8" fill="#F7C948"><ellipse cx="15" cy="30" rx="11" ry="4.5"/><path d="M4 26v4c0 2.5 5 4.5 11 4.5s11-2 11-4.5v-4"/><ellipse cx="15" cy="25" rx="11" ry="4.5"/><ellipse cx="26" cy="15" rx="11" ry="4.5"/><path d="M15 15v6M37 15v6c0 2.5-5 4.5-11 4.5"/><ellipse cx="26" cy="10" rx="11" ry="4.5"/></g></svg>',
    chart: '<svg viewBox="0 0 40 40" aria-hidden="true"><rect x="6" y="22" width="7" height="12" rx="2" fill="var(--c-lav)" opacity=".55"/><rect x="16.5" y="15" width="7" height="19" rx="2" fill="var(--c-lav)" opacity=".75"/><rect x="27" y="7" width="7" height="27" rx="2" fill="var(--c-lav)"/></svg>'
  };
  const BANK_COLORS = ['--c-teal', '--c-blue', '--c-peach', '--c-pink', '--c-lav', '--c-yellow'];

  /** 口座ごとの必要金額（今後の引き落とし分） */
  function acctableHTML(r) {
    const act = r.banks.filter(b => b.active);
    if (!act.length) return '<div id="acctable"></div>';
    const rows = act.map((b, i) => '<button class="acrow" data-goto="' + esc(b.name) + '">' + ICON.bank(BANK_COLORS[i % BANK_COLORS.length]) +
      '<span class="nm">' + esc(b.name) + '</span>' +
      r.windows.map(w => '<span class="am' + (w.inClose ? '' : ' after') + (w.inClose && b.shortfall > 0 ? ' short' : '') + '">' + (w.label.replace('まで', '')) + 'まで<b class="num">' + (b.sums[w.key] ? '¥' + nf.format(b.sums[w.key]) : '—') + '</b></span>').join('') +
      (r.windows.length === 1 ? '<span></span>' : '') + '<span class="chev">›</span></button>').join('');
    return '<div id="acctable"><div class="acchead">' + ICON.bank('--c-teal') + '口座一覧<span class="sub">口座ごとの今後の引き落とし額</span></div><div class="acctable">' + rows + '</div></div>';
  }
  function quickHTML() {
    return '<div class="quick">' +
      '<button class="q-v" data-quick="variable">' + ICON.note + '<span class="t">変動費の入力</span><span class="chev">›</span></button>' +
      '<button class="q-f" data-quick="fixed">' + ICON.list + '<span class="t">固定費の確認</span><span class="chev">›</span></button>' +
      '<button class="q-i" data-quick="income">' + ICON.coins + '<span class="t">収入の管理</span><span class="chev">›</span></button>' +
      '<button class="q-c" data-quick="cycle">' + ICON.chart + '<span class="t">締め期間の収支</span><span class="chev">›</span></button></div>';
  }
  function bindQuick() {
    main.querySelectorAll('[data-quick]').forEach(b => b.addEventListener('click', () => {
      const q = b.dataset.quick;
      if (q === 'variable' || q === 'fixed') { meta.page = q; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0); }
      else if (q === 'income') { const el = $('#incomecard'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      else { const el = $('#cycleSec'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
    }));
    main.querySelectorAll('[data-goto]:not(.surrow)').forEach(b => b.addEventListener('click', () => gotoBank(b.dataset.goto)));
    bindSurBrk();
    main.querySelectorAll('.period[data-tile]').forEach(b => b.addEventListener('click', e => { if (e.target.closest('button,a')) return; const el = $('#banksSec'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }));
  }
  function bindXfer() {
    main.querySelectorAll('[data-act="xfer-to"], [data-act="xfer-from"]').forEach(b => {
      if (b._bound) return; b._bound = true;
      b.addEventListener('click', () => {
        if (accountCatalog().length < 2) { toast('口座が2つ以上必要です'); return; }
        if (b.dataset.act === 'xfer-from') openTransfer('', b.dataset.acc); else openTransfer(b.dataset.acc);
      });
    });
  }
  const openLines = new Set(); // 内訳を開いている口座（描き直しても開いたまま）
  function bindLines() {
    main.querySelectorAll('[data-act="lines"]').forEach(btn => btn.addEventListener('click', () => {
      const card = btn.closest('.bank'); const name = card.dataset.bank; const list = card.querySelector('.line-list');
      const open = list.hidden; list.hidden = !open;
      if (open) openLines.add(name); else openLines.delete(name);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false'); btn.textContent = '内訳' + (open ? '▴' : '▾');
    }));
  }
  /** 口座の残高ページ：口座ごとの残高だけ */
  function balListHTML(r) {
    const list = r.banks; if (!list.length) return '';
    const hide = !!meta.hideTotal;
    return '<section class="ballist" aria-label="口座ごとの残高">' + list.map((b, i) => '<div class="balrow" data-row="' + esc(b.name) + '">' + ICON.bank(BANK_COLORS[i % BANK_COLORS.length]) +
      '<label class="bn" for="bl-' + esc(b.name) + '">' + esc(b.name) + (b.excluded ? '<small>合計に含めない</small>' : '') + '</label>' +
      (hide ? '<span class="bv num">¥ •••••</span>' : '<input class="amount' + (b.balance == null ? ' empty' : '') + '" id="bl-' + esc(b.name) + '" data-bal="' + esc(b.name) + '" inputmode="numeric" enterkeyhint="done" autocomplete="off" placeholder="未入力" value="' + (b.balance == null ? '' : yenTxt(b.balance)) + '"><button type="button" class="calcbtn" data-balcalc="' + esc(b.name) + '" aria-label="' + esc(b.name) + 'の残高を電卓で計算">' + CALC_ICON + '</button>') + '</div>').join('') +
      '</section><p class="sub" style="margin:0">' + (hide ? '残高を入れ直すときは「残高を表示」を押してください。' : '金額を押すと、その場で残高を入れ直せます。') + '</p>';
  }
  function bindBalList() {

    main.querySelectorAll('#ballist [data-bal]').forEach(el => {
      const name = el.dataset.bal; const b = state.balances[name] || (state.balances[name] = { amount: null, updatedAt: null });
      el.addEventListener('input', () => onAmountInput(el, () => b.amount, v => { b.amount = v; b.updatedAt = new Date().toISOString(); }));
      el.addEventListener('blur', () => { const v = parseAmount(el.value); if (!Number.isNaN(v)) el.value = yenTxt(v); });
      const cb = el.parentNode.querySelector('[data-balcalc]');
      if (cb) cb.addEventListener('click', () => openCalc(el, name + 'の残高'));
    });
  }
  /** 口座タブの「残高」を開いて、その口座の行を見せる（入金が必要な口座を押したとき） */
  function goBalance(name) {
    meta.page = 'balance'; meta.btab = 'bal'; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0);
    requestAnimationFrame(() => {
      const row = main.querySelector('.balrow[data-row="' + CSS.escape(name) + '"]'); if (!row) return;
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 1800);
    });
  }
  function gotoBank(name) {
    const card = main.querySelector('.bank[data-bank="' + CSS.escape(name) + '"]');
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.add('flash'); setTimeout(() => card.classList.remove('flash'), 1600);
  }

  function summaryHTML(r, notices) {
    const per = r.windows.map((w, i) => '<div class="period' + (w.inClose ? '' : ' after') + '" data-tile><span class="lab">' + ICON.cal(w.inClose ? '--c-blue' : '--c-pink') + w.label + 'に必要' + (w.inClose ? '' : '<span class="tag">参考</span>') + (i === 0 ? '<button class="linkish" data-act="go-close" aria-label="期限を変更">変更</button>' : '') + '</span><span class="rng">' + md(w.from) + '〜' + md(w.to) + (w.nominal ? '<br>' + md(w.nominal) + 'が休日のため' + md(w.to) + 'まで' : '') + '</span><span class="val num" data-sum="' + w.key + '">' + yen(r.totals[w.key]) + '</span></div>').join('');
    const inc = r.income.map(i => '<div class="income-row"><span class="who">' + esc(i.name) + '</span><span class="when">' + (i.next ? '<span class="' + (isWeekend(i.next) ? 'wkend' : '') + '">' + mdw(i.next) + '</span> 予定' + shiftNote(i.next) : '') + '</span>' +
      '<input class="amount' + (i.amount == null ? ' empty' : '') + '" inputmode="numeric" enterkeyhint="done" autocomplete="off" id="inc-' + esc(i.id) + '" data-inc="' + esc(i.id) + '" value="' + yenTxt(i.amount) + '" placeholder="金額（任意）" aria-label="' + esc(i.name) + 'の収入予定額"></div>').join('');
    if (!['sched', 'need', 'due'].includes(meta.prepPanel)) meta.prepPanel = 'sched'; // トップは「引落予定」
    const P = (k, html) => '<div class="ppanel" data-panel="' + k + '"' + (meta.prepPanel === k ? '' : ' hidden') + '>' + html + '</div>';
    const pt = prepTopHTML(r);
    return '<div id="prepTop">' + pt.top + '</div>' + (notices || '') +
      P('need', '<section class="summary" id="sec-top" aria-label="不足と余り"><div class="acchead">' + QI.scale.replace('<svg ', '<svg class="pico" ') + '不足と余り<button class="pclose" data-panel-btn="need" aria-label="不足と余りを閉じる">閉じる ✕</button></div>' + shortboxHTML(r) + '</section>') +
      P('sched', '<div id="schedNotice">' + prepNoticeHTML(r) + '</div><div class="pphead"><span>引落予定</span></div><div id="schedBox">' + schedHTML() + '</div>') +
      '';
  }

  /* ---------- 準備ページ上のボタン（押すとその内容だけ開く） ---------- */
  /* ---------- 準備ページの上（次の引落まで・必要な入金額・4つのボタン・直近の引落予定） ---------- */
  const QI = {
    camera: '<svg class="rc-ico" viewBox="0 0 48 48" aria-hidden="true"><path d="M8 16h8l3-5h10l3 5h8a3 3 0 0 1 3 3v19a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V19a3 3 0 0 1 3-3z" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linejoin="round"/><circle cx="24" cy="28" r="7" fill="none" stroke="currentColor" stroke-width="3.4"/></svg>',
    scale: '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M24 7v32M14 41h20" stroke="var(--accent)" stroke-width="3.4" stroke-linecap="round"/><path d="M9 13h30" stroke="var(--accent)" stroke-width="3.4" stroke-linecap="round"/><circle cx="24" cy="9" r="3.2" fill="var(--accent)"/><path d="M9 14 3.5 27h11z" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="2.6" stroke-linejoin="round"/><path d="M3.5 27a5.5 4 0 0 0 11 0" fill="var(--gold)"/><path d="M39 14l-5.5 13h11z" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="2.6" stroke-linejoin="round"/><path d="M33.5 27a5.5 4 0 0 0 11 0" fill="var(--gold)"/></svg>',
    sched: '<svg viewBox="0 0 48 48" aria-hidden="true"><rect x="7" y="10" width="34" height="30" rx="5" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="3.2"/><path d="M7 18h34" stroke="var(--accent)" stroke-width="3.2"/><path d="M16 6v8M32 6v8" stroke="var(--accent)" stroke-width="3.4" stroke-linecap="round"/><g fill="var(--gold)"><circle cx="16" cy="26" r="2.6"/><circle cx="24" cy="26" r="2.6"/><circle cx="16" cy="33" r="2.6"/><circle cx="24" cy="33" r="2.6"/></g><circle cx="32" cy="26" r="2.6" fill="var(--navy)"/></svg>',
    bank: '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M24 5 L43 15 V18 H5 V15 Z" fill="var(--gold)"/><rect x="9" y="21" width="6" height="14" rx="1.5" fill="var(--accent)"/><rect x="21" y="21" width="6" height="14" rx="1.5" fill="var(--accent)"/><rect x="33" y="21" width="6" height="14" rx="1.5" fill="var(--accent)"/><rect x="5" y="37" width="38" height="5" rx="2.5" fill="var(--accent)"/></svg>',
    chart: '<svg viewBox="0 0 48 48" aria-hidden="true"><rect x="8" y="26" width="8" height="15" rx="2" fill="var(--accent)"/><rect x="20" y="17" width="8" height="24" rx="2" fill="var(--accent)"/><rect x="32" y="7" width="8" height="34" rx="2" fill="var(--gold)"/></svg>',
    manage: '<svg viewBox="0 0 48 48" aria-hidden="true"><rect x="7" y="6" width="28" height="34" rx="4" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="3.2"/><path d="M14 16h14M14 23h10" stroke="var(--accent)" stroke-width="3.2" stroke-linecap="round"/><circle cx="35" cy="34" r="9" fill="var(--gold)"/><path d="M31 34l3 3 5-6" stroke="#fff" stroke-width="2.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  };
  const LI = {
    card: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="M3 10h18"/><rect x="14" y="13" width="4" height="2.2" rx=".6" fill="var(--gold)" stroke="none"/></svg>',
    phone: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2"><rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18h2" stroke-linecap="round"/></svg>',
    bulb: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 17h6M10 20.5h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2V17h5v-1.1c0-.8.4-1.5 1-2A6 6 0 0 0 12 3z" fill="color-mix(in srgb, var(--gold) 35%, transparent)"/></svg>',
    home: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3.5 11 12 4l8.5 7"/><path d="M6 9.5V20h12V9.5"/></svg>',
    yen: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M8.5 7.5 12 12l3.5-4.5M12 12v5M9 12.5h6M9 15h6"/></svg>'
  };
  function lineIcon(name) {
    const n = String(name);
    if (/カード|card|ｶｰﾄﾞ|PAY|pay|ペイ/i.test(n)) return LI.card;
    if (/携帯|電話|au|docomo|ドコモ|softbank|ソフトバンク|楽天モバイル|LINEMO|ahamo|povo|UQ|ワイモバ|スマホ/i.test(n)) return LI.phone;
    if (/電気|ガス|水道|光熱|でんき/.test(n)) return LI.bulb;
    if (/家賃|住宅|ローン|管理費|マンション/.test(n)) return LI.home;
    return LI.yen;
  }
  /** 引落タブの一番上：今日の引き落とし。済んだら自分で「完了」を押す（押さなければ翌日に自動で残高から引く） */
  function todayDueHTML() {
    if (!state) return '';
    const iso = isoToday();
    const hid = new Set(state.hiddenAccounts || []);
    const list = (state.history || []).filter(h => h.date === iso && h.src && h.amount && !hid.has(h.account));
    if (!list.length) return '';
    const left = list.filter(h => !h.paid).length;
    const rows = list.map(h => {
      const bb = state.balances[h.account]; const hasB = bb && bb.amount != null;
      const btn = h.paid
        ? '<span class="td-ok">✓ 完了</span><button class="small" data-tunpaid="' + esc(h.src) + '">取り消す</button>'
        : hasB ? '<button class="small primary" data-tpaid="' + esc(h.src) + '">完了</button>'
          : '<button class="small" data-tgobal="' + esc(h.account) + '">残高を入れる</button>';
      return '<div class="td-row' + (h.paid ? ' paid' : '') + '"><span class="td-n">' + esc(h.name) + '<small>' + esc(h.account) + '</small></span><span class="td-a num">¥' + nf.format(h.amount) + '</span><span class="td-b">' + btn + '</span></div>';
    }).join('');
    return '<section class="todaydue"><div class="td-h"><b>今日の引き落とし</b><span class="sub">' + (left ? '引き落としが済んだら「完了」を押してください' : 'すべて完了しました') + '</span></div>' + rows + '</section>';
  }
  /** アプリ版：ホーム画面のウィジェットに「次の引落日・必要な金額」を渡す（端末の中だけ。外へは送らない） */
  let widgetLast = '';
  function widgetPush(o) {
    if (!N.isNative || !state || state.sample) return;
    const bk = curBook ? curBook() : null;
    const json = JSON.stringify(Object.assign({ v: 1, book: bk ? bk.name : '', books: books && books.list ? books.list.length : 1 }, o));
    if (json === widgetLast) return;
    widgetLast = json;
    setTimeout(() => { try { N.widgetSet(Object.assign({ at: new Date().toISOString() }, JSON.parse(json))); } catch (e) { /* ウィジェットがなくても動く */ } }, 0);
  }
  function prepTopHTML(r) {
    const T = today(), t0 = serial2(T);
    const w0 = r.windows.filter(w => w.inClose).pop() || r.windows[0];
    const items = [];
    for (const b of r.banks) for (const w of r.windows) for (const l of b.lines[w.key]) if (l.amount !== 0 && serial2(l.date) >= t0) items.push({ date: l.date, name: l.name.replace(/（\d+月分は未入力）$/, ''), amount: l.amount, bank: b.name, short: b.shortfall > 0 });
    const seen = new Set();
    const list = items.sort((a, b) => serial2(a.date) - serial2(b.date)).filter(x => { const k = x.bank + x.name + serial2(x.date); if (seen.has(k)) return false; seen.add(k); return true; });
    // 締め日までに引き落としが残っていなければ、次の期間の最初の引き落としを出す（足りるかは給料日などで変わるので判定しない）
    let afterClose = false;
    if (!list.length && w0) {
      const r2 = C.compute(state, C.addDays(w0.to, 1));
      for (const b of r2.banks) for (const w of r2.windows.filter(x => x.inClose)) for (const l of b.lines[w.key]) if (l.amount !== 0) list.push({ date: l.date, name: l.name.replace(/（\d+月分は未入力）$/, ''), amount: l.amount, bank: b.name, short: false });
      list.sort((a2, b2) => serial2(a2.date) - serial2(b2.date));
      afterClose = list.length > 0;
    }
    const next = list[0];
    const days = next ? Math.round((new Date(next.date.y, next.date.m - 1, next.date.d) - new Date(T.y, T.m - 1, T.d)) / 864e5) : null;
    // 右側：直近の引落日までに必要な金額（その日までの引き落とし）と、その日までに残高が足りるか
    let nearAmt = 0, nearShort = false, nearMiss = false, nearLater = false;
    if (next) {
      const nd = serial2(next.date);
      nearAmt = list.filter(x => serial2(x.date) <= nd).reduce((a, x) => a + (x.amount || 0), 0);
      if (!afterClose) for (const b of r.banks) {
        const pick = ws => ws.flatMap(w => b.lines[w.key]).filter(l => l.amount && serial2(l.date) >= t0 && serial2(l.date) <= nd).reduce((a, l) => a + l.amount, 0);
        const sum = pick(r.windows);
        if (!sum) continue;
        if (b.balance == null) { nearMiss = true; continue; }
        // 近いほうの締め日までで足りないときは「不足あり」。そのあと（給料日のあと）の分で足りないだけなら「入金要」
        if (pick(r.windows.filter(w => w.inClose)) > b.balance) nearShort = true; else if (sum > b.balance) nearLater = true;
      }
      // 締め日のあとの引き落とし：今の残高で足りない口座があれば「入金要」
      if (afterClose) {
        const by = {}; for (const x of list) if (serial2(x.date) <= nd && x.amount) by[x.bank] = (by[x.bank] || 0) + x.amount;
        for (const k of Object.keys(by)) { const bal = (state.balances[k] || {}).amount; if (bal != null && by[k] > bal) nearShort = true; }
      }
    }
    const st = !next ? '' : afterClose ? (nearShort ? '<span class="pst warn">入金要</span>' : '') : nearShort ? '<span class="pst bad">不足あり</span>' : nearLater ? '<span class="pst warn">入金要</span>' : nearMiss ? '<span class="pst warn">未入力</span>' : '<span class="pst ok">準備OK</span>';
    const nearLab = next && afterClose ? '引落額' : '必要な金額'; // 日付は左に出ているので書かない
    widgetPush({ next: next ? isoOf(next.date) : null, amount: nearAmt, label: nearLab,
      status: !next ? '' : afterClose ? (nearShort ? 'warn' : '') : nearShort ? 'short' : nearLater ? 'warn' : nearMiss ? 'miss' : 'ok',
      need: r.shortfallTotal || 0, close: w0 ? isoOf(w0.to) : null });
    const closeSum = w0 ? (r.totals[w0.key] || 0) : 0;
    const hero = '<button class="herocard' + (meta.prepPanel === 'due' ? ' on' : '') + '" data-panel-btn="due" aria-expanded="' + (meta.prepPanel === 'due') + '">' +
      '<span class="hc-l"><span class="hc-lab">次の引落日' + (next ? '<b class="hc-date num">' + md(next.date) + '</b>' : '') + '</span><span class="hc-days num">' + (days == null ? '—' : days === 0 ? '今日' : '<small class="pre">あと</small>' + days + '<small>日</small>') + '</span></span>' +
      '<span class="hc-r"><span class="hc-lab">' + nearLab + st + '</span>' + (() => { const t = '¥' + nf.format(nearAmt); const L = t.length; return '<span class="hc-amt num' + (L >= 11 ? ' l3' : L >= 9 ? ' l2' : L >= 8 ? ' l1' : '') + '">' + t + '</span>'; })() +
      '</span>' +
      '<span class="hc-chev" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9.5l6 6 6-6"/></svg><small>' + (meta.prepPanel === 'due' ? '閉じる' : '口座ごとの内訳を見る') + '</small></span></button>';
    const q = (k, ico, lab) => '<button class="qbtn' + (meta.prepPanel === k ? ' on' : '') + '" ' + (k === 'manage' ? 'data-act="go-variable"' : 'data-panel-btn="' + k + '" aria-expanded="' + (meta.prepPanel === k) + '"') + '>' + ico + '<span>' + lab + '</span></button>';
    const quick = '<div class="quick4 q2">' + q('sched', QI.sched, '引落予定') + q('need', QI.scale, '不足と余り') + '</div>';
    const rows = list.slice(0, 3).map(x => '<div class="nrow"><span class="ndate' + (x.short ? ' bad' : '') + '">' + md(x.date) + '</span><span class="nico">' + lineIcon(x.name) + '</span><span class="nname">' + esc(x.name) + '<small>' + esc(x.bank) + '</small></span><span class="namt num">' + (x.amount == null ? '<span class="flag">未入力</span>' : '¥' + nf.format(x.amount)) + '</span></div>').join('');
    const near = '<section class="nearlist" aria-label="直近の引落予定"><div class="nhead"><h2>直近の引落予定</h2><button class="more" data-act="go-banks">すべて見る ›</button></div>' +
      '<div class="ncard">' + (rows || '<p class="sub" style="margin:0;padding:14px">これからの引き落としはありません。</p>') + '</div></section>';
    // 青枠を押したときの中身は、青枠のすぐ下につなげて開く（下の「引落予定」などと見分けやすく）
    const drop = '<div class="ppanel duedrop" data-panel="due"' + (meta.prepPanel === 'due' ? '' : ' hidden') + '>' + dueHTML(r) + '</div>';
    return { top: todayDueHTML() + hero + drop + quick, near };
  }
  /** 「○日までに必要な金額」を押したとき：期限までの引き落としを口座ごとに、準備OK／不足ありで表示 */
  /** 直近の引落日の分を、口座ごとに（何がいくら引かれて、残高はいくらになるか） */
  function nearDueHTML(r) {
    const t0 = serial2(today()); let src = r, after = false;
    const pick = rr => { let nd = null; for (const b of rr.banks) for (const w of rr.windows.filter(x => x.inClose)) for (const l of b.lines[w.key]) if (l.amount !== 0 && serial2(l.date) >= t0 && (nd == null || serial2(l.date) < nd)) nd = serial2(l.date); return nd; };
    let nd = pick(r);
    if (nd == null && r.windows[0]) { const w0 = r.windows.filter(w => w.inClose).pop() || r.windows[0]; src = C.compute(state, C.addDays(w0.to, 1)); nd = pick(src); after = nd != null; }
    if (nd == null) return '';
    let ndDate = null, total = 0;
    const cards = src.banks.map(b => {
      const lines = src.windows.filter(w => w.inClose).flatMap(w => b.lines[w.key]).filter(l => l.amount !== 0 && serial2(l.date) === nd);
      if (!lines.length) return null; ndDate = lines[0].date;
      const sum = lines.reduce((a2, l) => a2 + (l.amount || 0), 0); total += sum;
      const bal = (state.balances[b.name] || {}).amount; const has = bal != null; const rest = has ? bal - sum : null;
      const unent = lines.some(l => l.amount == null);
      // 足りないときは下の「入金必要額」で分かるので、右上のバッジは出さない
      const st = !has ? '<span class="pst warn">残高未入力</span>' : rest < 0 ? '' : '<span class="pst ok">' + (after ? '残高で足ります' : '準備OK') + '</span>';
      return { short: has && rest < 0, html: '<div class="duecard' + (has && rest < 0 && !after ? ' bad' : '') + '"><div class="dc-head"><b>' + esc(b.name) + '</b>' + st + '</div>' +
        '<div class="dc-list">' + lines.map(l => '<div class="dc-row nd"><span class="nico">' + lineIcon(l.name) + '</span><span class="nname">' + esc(l.name.replace(/（\d+月分は未入力）$/, '')) + '</span><span class="namt num">' + (l.amount == null ? '<span class="flag">未入力</span>' : '¥' + nf.format(l.amount)) + '</span></div>').join('') + '</div>' +
        // 引落額・残高・入金必要額（足りるときは引落後の残高）を1回ずつ
        // 引き落としが1件だけなら、上の行と同じ金額になるので「引落額」は出さない
        '<div class="dc-flow3' + (lines.length === 1 ? ' two' : '') + '">' + (lines.length === 1 ? '' : '<span><small>引落額</small><b class="num">¥' + nf.format(sum) + (unent ? '＋未入力' : '') + '</b></span>') +
        '<span><small>残高</small><b class="num">' + (has ? yenS(bal) : '未入力') + '</b></span>' +
        (has && rest < 0 ? '<span class="' + (after ? 'soft' : 'bad') + '"><small>入金必要額</small><b class="num">¥' + nf.format(-rest) + '</b></span>'
          : '<span><small>引落後の残高</small><b class="num">' + (has ? yenS(rest) : '—') + '</b></span>') + '</div></div>' };
    }).filter(Boolean).sort((x, y) => (y.short - x.short));
    const lab = after ? mdw(ndDate) + 'の引き落とし' : (nd === t0 ? '今日（' + md(ndDate) + '）' : mdw(ndDate)) + 'の引き落とし';
    return '<div class="dc-sec"><div class="dc-sech"><b>' + lab + '</b>' + (cards.length > 1 ? '<span class="num">合計 ¥' + nf.format(total) + '</span>' : '') + '</div>' + cards.map(c => c.html).join('') +
      (after ? '<p class="note" style="margin:0">締め日までの引き落としは終わっています。この引き落としは次の期間の分なので、「不足と余り」の計算にはまだ入れていません。給料などの入金があれば足りる場合もあります。</p>' : '') + '</div>';
  }
  function yenS(v) { return (v < 0 ? '−' : '') + '¥' + nf.format(Math.abs(v)); }
  function dueHTML(r) {
    const W = r.windows.filter(w => w.inClose); const w0 = W[W.length - 1] || r.windows[0];
    const by = w0 ? md(w0.to) : '';
    const near = nearDueHTML(r);
    const rank = b => b.balance != null && b.shortfall > 0 ? 0 : b.balance == null ? 1 : 2; // 不足あり → 未入力 → 準備OK の順
    const banks = r.banks.filter(b => b.dueActive).sort((x, y) => rank(x) - rank(y));
    const cards = banks.map(b => {
      const lines = W.flatMap(w => b.lines[w.key]).filter(l => l.amount !== 0).sort((x, y) => serial2(x.date) - serial2(y.date));
      const st = b.balance == null ? '<span class="pst warn">残高未入力</span>' : b.shortfall > 0 ? '<span class="pst bad">不足あり</span>' : '<span class="pst ok">準備OK</span>';
      return '<div class="duecard' + (b.balance != null && b.shortfall > 0 ? ' bad' : '') + '"><div class="dc-head"><b>' + esc(b.name) + '</b>' + st + '</div>' +
        '<div class="dc-list">' + lines.map(l => '<div class="dc-row"><span class="ndate">' + mdw(l.date) + '</span><span class="nico">' + lineIcon(l.name) + '</span><span class="nname">' + esc(l.name.replace(/（\d+月分は未入力）$/, '')) + '</span><span class="namt num">' + (l.amount == null ? '<span class="flag">未入力</span>' : '¥' + nf.format(l.amount)) + '</span></div>').join('') + '</div>' +
        '<div class="dc-sum"><span>引落 <b class="num">¥' + nf.format(b.due) + '</b></span><span>残高 <b class="num">' + (b.balance == null ? '未入力' : '¥' + nf.format(b.balance)) + '</b></span>' +
        (b.balance == null ? '' : b.shortfall > 0 ? '<span class="bad">不足 <b class="num">¥' + nf.format(b.shortfall) + '</b></span>' : '<span class="ok">余り <b class="num">¥' + nf.format(b.surplus) + '</b></span>') + '</div></div>';
    }).join('');
    return '<div class="pphead"><span>引き落としと残高</span></div>' + near +
      '<div class="dc-sech dc-sech2"><b>' + by + '締めまでの引き落とし（口座ごと）</b></div>' +
      (cards || '<p class="sub" style="margin:0;padding:8px 2px">' + by + 'までの引き落としはありません。</p>') +
      (cards ? '<p class="note" style="margin:0">口座ごとに、' + by + 'までの引き落としと今の残高をくらべています。今日「引落完了」にした分は入りません。</p>' : '');
  }
  /** 不足が出る最初の引落日（期限までの引き落としを日付順に足して、残高を超えた日） */
  function shortDate(r, b) {
    if (b.balance == null || !(b.shortfall > 0)) return null;
    const lines = r.windows.filter(w => w.inClose).flatMap(w => b.lines[w.key]).filter(l => l.amount).sort((x, y) => serial2(x.date) - serial2(y.date));
    let sum = 0; for (const l of lines) { sum += l.amount; if (sum > b.balance) return l.date; }
    return lines.length ? lines[lines.length - 1].date : null;
  }
  /** 不足を引落日ごとに分ける：[{date, add}]（その日までに追加で必要な額） */
  function shortSteps(r, b) {
    if (b.balance == null || !(b.shortfall > 0)) return [];
    const lines = r.windows.filter(w => w.inClose).flatMap(w => b.lines[w.key]).filter(l => l.amount).sort((x, y) => serial2(x.date) - serial2(y.date));
    const out = []; let sum = 0, need = 0;
    for (const l of lines) { sum += l.amount; const n = Math.max(0, sum - b.balance); if (n > need) { const k = serial2(l.date); const last = out[out.length - 1];
      if (last && serial2(last.date) === k) last.add += n - need; else out.push({ date: l.date, add: n - need }); need = n; } }
    return out;
  }
  const byLabel = d => { const t = today(); return serial2(d) <= serial2(t) ? '今日（' + md(d) + '）' : md(d); };
  function prepNoticeHTML(r) {
    const w0 = r.windows.filter(w => w.inClose).pop() || r.windows[0];
    const missing = r.banks.filter(b => b.dueActive && b.balance == null).length;
    const by = w0 ? md(w0.to) : '';
    if (r.shortfallTotal > 0) {
      // 直近の引落日（今日以降で最初の引落日）
      const t0 = serial2(today()); let nd = null;
      for (const b of r.banks) for (const w of r.windows.filter(w => w.inClose)) for (const l of b.lines[w.key]) if (l.amount && serial2(l.date) >= t0 && (nd == null || serial2(l.date) < nd)) nd = serial2(l.date);
      const sl = r.banks.filter(b => b.balance != null && b.shortfall > 0).map(b => {
        const st = shortSteps(r, b); const near = nd == null ? 0 : st.filter(x => serial2(x.date) <= nd).reduce((a2, x) => a2 + x.add, 0);
        return { b, near }; });
      const nearTot = sl.reduce((a2, x) => a2 + x.near, 0);
      let head, rows;
      if (nearTot > 0) {
        const ndd = sl.length && nd != null ? (() => { for (const b of r.banks) for (const w of r.windows) for (const l of b.lines[w.key]) if (serial2(l.date) === nd) return l.date; })() : null;
        head = byLabel(ndd) + 'までに、口座へ <b class="num">¥' + nf.format(nearTot) + '</b> の入金が必要です';
        rows = sl.slice().sort((x, y) => (y.near > 0) - (x.near > 0) || (y.near || y.b.shortfall) - (x.near || x.b.shortfall))
          .map(x => x.near > 0 ? { b: x.b, amt: x.near, sub: x.near < x.b.shortfall ? '締めまでの不足 ¥' + nf.format(x.b.shortfall) : '' } : { b: x.b, amt: x.b.shortfall, sub: by + '締めまでに' });
      } else {
        head = by + '締めまでに、口座へ <b class="num">¥' + nf.format(r.shortfallTotal) + '</b> の入金が必要です';
        rows = sl.sort((x, y) => y.b.shortfall - x.b.shortfall).map(x => ({ b: x.b, amt: x.b.shortfall }));
      }
      const miss = r.banks.filter(b => b.dueActive && b.balance == null).map(b => '<button class="pn-row" data-gobal="' + esc(b.name) + '"><span>' + esc(b.name) + '</span><b class="num pn-miss">残高未入力</b><span class="pn-chev" aria-hidden="true">›</span></button>').join('');
      return '<div class="pnotice warn"><span class="pn-i" aria-hidden="true">i</span><div class="pn-body"><span>' + head + '</span>' +
        '<div class="pn-list">' + rows.map(({ b, amt, sub }) => '<div class="pn-row2"><button class="pn-row" data-gobal="' + esc(b.name) + '"><span>' + esc(b.name) + (sub ? '<small>' + sub + '</small>' : '') + '</span><b class="num">¥' + nf.format(amt) + ' 不足</b><span class="pn-chev" aria-hidden="true">›</span></button>' +
          (b.balance != null ? '<button class="small pn-dep" data-dep="' + esc(b.name) + '" data-depamt="' + amt + '">入金した</button>' : '') + '</div>').join('') + miss + '</div></div></div>';
    }
    if (missing) return '<button class="pnotice info" data-goto="balance"><span class="pn-i" aria-hidden="true">i</span><span>残高を入れると、入金が必要か分かります（未入力 ' + missing + '口座）</span><span class="pn-chev" aria-hidden="true">›</span></button>';
    if (r.dueCount) return '<div class="pnotice ok"><span class="pn-i" aria-hidden="true">✓</span><span>' + by + '締めまでに必要な金額 <b class="num">¥' + nf.format(w0 ? (r.totals[w0.key] || 0) : 0) + '</b><small class="pn-ok2">残高は足りています</small></span></div>';
    return '';
  }
  /** 「入金した」：不足の口座に入金したら、残高に足す（ほかの口座から移したときは口座間の移動へ） */
  function openDeposit(name, amt) {
    const m = $('#modal'); const b = state.balances[name] || (state.balances[name] = { amount: null, updatedAt: null });
    m.innerHTML = '<div class="sheet form" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">「' + esc(name) + '」に入金した</h2>' +
      '<p class="sub" style="margin:0">入金した金額を、この口座の残高に足します。今の残高：' + (b.amount == null ? '未入力' : nf.format(b.amount) + '円') + '</p>' +
      '<label>入金した金額<input class="amount wide" id="dp-amt" inputmode="numeric" enterkeyhint="done" autocomplete="off" value="' + yenTxt(amt) + '"></label>' +
      '<div class="xprev" id="dp-prev"></div>' +
      '<button class="linkish" id="dp-xfer" style="align-self:flex-start">ほかの口座から移したときは、こちら（両方の残高を直します）</button>' +
      '<div class="btnrow"><button id="mCancel">やめる</button><button id="mOk" class="primary">残高に足す</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    const prev = () => { const v = parseAmount($('#dp-amt').value); $('#dp-prev').innerHTML = b.amount != null && v > 0 ? '残高：' + nf.format(b.amount) + ' → <b class="num">' + nf.format(b.amount + v) + '円</b>' : ''; return v; };
    $('#dp-amt').addEventListener('input', prev); prev();
    $('#dp-xfer').onclick = () => { close(); openTransfer(name, ''); };
    $('#mOk').onclick = () => {
      const v = prev(); if (!(v > 0)) { toast('入金した金額を入れてください'); return; }
      b.amount = (b.amount || 0) + v; b.updatedAt = new Date().toISOString();
      save(); close(); renderKeep(); toast('「' + name + '」の残高に ¥' + nf.format(v) + ' を足しました');
    };
  }
  function bindPrepTop() {
    main.querySelectorAll('[data-dep]').forEach(b => b.addEventListener('click', () => openDeposit(b.dataset.dep, Number(b.dataset.depamt) || 0)));
    main.querySelectorAll('[data-tpaid]').forEach(b => b.addEventListener('click', () => openPaid(b.dataset.tpaid)));
    main.querySelectorAll('[data-tunpaid]').forEach(b => b.addEventListener('click', () => unPaid(b.dataset.tunpaid)));
    main.querySelectorAll('[data-tgobal]').forEach(b => b.addEventListener('click', () => goBalance(b.dataset.tgobal)));
    main.querySelectorAll('[data-act="xfer-any"]').forEach(b => { if (b._x) return; b._x = 1; b.addEventListener('click', () => { if (accountCatalog().length < 2) { toast('口座が2つ以上必要です'); return; } openTransfer('', ''); }); });

    main.querySelectorAll('[data-act="go-variable"]').forEach(b => b.addEventListener('click', () => { meta.page = 'variable'; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0); }));
    main.querySelectorAll('[data-act="go-short"]').forEach(b => b.addEventListener('click', () => { const el = main.querySelector('.bank.is-short') || $('#banksSec'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }));
  }
  function prepBtnsHTML(r) {
    const T = today(), t0 = serial2(T);
    const withBal = r.banks.filter(b => b.balance != null);
    const total = withBal.reduce((a, b) => a + b.balance, 0);
    const w0 = r.windows.filter(w => w.inClose).pop() || r.windows[0];
    const missing = r.banks.filter(b => b.dueActive && b.balance == null).length;
    const st = r.shortfallTotal > 0 ? '<span class="pst bad" title="不足 ' + nf.format(r.shortfallTotal) + '円">不足</span>'
      : missing ? '<span class="pst warn" title="残高未入力 ' + missing + '口座">未入力</span>'
      : r.dueCount ? '<span class="pst ok">✓ 足りる</span>' : '<span class="pst">引落なし</span>';
    const act = r.banks.filter(b => b.active).length;
    let nextUp = null;
    for (const b of r.banks) for (const w of r.windows) for (const l of b.lines[w.key]) if (l.amount !== 0 && serial2(l.date) >= t0 && (!nextUp || serial2(l.date) < serial2(nextUp))) nextUp = l.date;
    const nextInc = r.income.filter(i => i.next && serial2(i.next) >= t0).map(i => i.next).sort((a, b) => serial2(a) - serial2(b))[0];
    const btn = (k, ico, lab, val, cls, extra) => '<button class="pbtn' + (meta.prepPanel === k ? ' on' : '') + (cls ? ' ' + cls : '') + '" data-panel-btn="' + k + '" aria-expanded="' + (meta.prepPanel === k) + '">' + (extra ? '<span class="ptop">' + ico + extra + '</span>' : ico) + '<span class="pl">' + lab + '</span><span class="pv num">' + val + '</span></button>';
    return '<nav class="prepbtns" id="prepbtns" aria-label="準備ページの項目">' +
      btn('total', ICON.coins, '合計残高', meta.hideTotal ? '¥ •••••' : withBal.length ? '¥' + nf.format(total) : '未入力') +
      btn('need', ICON.cal('--c-blue'), w0 ? w0.label + 'に必要' : '必要額', w0 ? '¥' + nf.format(r.totals[w0.key] || 0) : '—', '', st) +
      btn('accts', ICON.bank('--c-blue'), '口座一覧', act + '口座') +
      btn('upcoming', ICON.list, '入出金予定', nextUp ? '次 ' + md(nextUp) : 'なし') +
      btn('income', ICON.note, '収入予定', nextInc ? '次 ' + md(nextInc) : '—') +
      btn('cycle', ICON.chart, '締め期間の収支', '収入・支出') +
      '</nav>';
  }
  /** 過不足を開いている間は、過不足だけのページにする（銀行別の入金準備などは隠す） */
  function syncPanelPage() { const onPrep = meta.page === 'prep'; document.body.classList.toggle('pp-need', onPrep && meta.prepPanel === 'need'); document.body.classList.toggle('pp-money', onPrep && meta.prepPanel === 'money'); document.body.classList.toggle('pp-flow', onPrep && meta.prepPanel === 'flow'); document.body.classList.toggle('pp-due', onPrep && meta.prepPanel === 'due');  }
  function bindPanels() {
    main.querySelectorAll('[data-panel-btn]').forEach(b => { if (b._pb) return; b._pb = 1; b.addEventListener('click', () => {
      const k = b.dataset.panelBtn; const was = meta.prepPanel; meta.prepPanel = meta.prepPanel === k && k !== 'sched' ? 'sched' : k;
      if (meta.prepPanel === 'need' && was !== 'need') { delete meta.sbSel; const sbx = $('#shortbox'); if (sbx) { sbx.outerHTML = shortboxHTML(C.compute(state, today())); bindSurBrk(); } }
      saveMeta();
      if (was === 'money' || meta.prepPanel === 'money') { renderKeep(); window.scrollTo(0, 0); return; }
      main.querySelectorAll('.ppanel').forEach(p => { p.hidden = p.dataset.panel !== meta.prepPanel; });
      main.querySelectorAll('[data-panel-btn]').forEach(x => { const on = x.dataset.panelBtn === meta.prepPanel; x.classList.toggle('on', on); x.setAttribute('aria-expanded', on); });
      const hcl = main.querySelector('.herocard .hc-chev small'); if (hcl) hcl.textContent = meta.prepPanel === 'due' ? '閉じる' : '口座ごとの内訳を見る';
      syncPanelPage();
      // 閉じたとき（もう一度押した・「閉じる」）は画面を動かさない。開いたときだけ、開いた中身が見えるようにする
      if (meta.prepPanel === k) { const op = main.querySelector('.ppanel:not([hidden])'); if (op) op.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
    }); });
  }

  /* ---------- 全口座の合計残高（隠すこともできる） ---------- */
  const EYE = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.6 10.6 0 0 1 12 5c6.4 0 10 7 10 7a17.8 17.8 0 0 1-3.2 4.1M6.6 6.6C3.7 8.4 2 12 2 12s3.6 7 10 7a9.9 9.9 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
  function totalInner(r) {
    const exN = r.banks.filter(b => b.excluded).length; // 「合計に含めない」口座は合計残高に入れない
    const withBal = r.banks.filter(b => b.balance != null && !b.excluded);
    const missing = r.banks.filter(b => b.active && b.balance == null && !b.excluded).length;
    const total = withBal.reduce((a, b) => a + b.balance, 0);
    const hide = !!meta.hideTotal;
    return '<span class="tl-lab">全口座の合計残高<button class="eye" data-act="eye" aria-pressed="' + hide + '">' + (hide ? EYE_OFF + '残高を表示' : EYE + '残高を隠す') + '</button></span>' +
      '<span class="tl-val num' + (hide ? ' masked' : '') + '">' + (hide ? '¥ ••••••' : '¥' + nf.format(total)) + '</span>' +
      '<span class="tl-note">' + (withBal.length ? withBal.length + '口座の残高の合計' + (missing ? '（残高未入力の口座 ' + missing + '件）' : '') + (exN ? '・合計に含めない口座 ' + exN + '件' : '') : '下の「銀行別の入金準備」で残高を入れると合計が出ます') + '</span>';
  }
  /** 口座のグループ（例：楽天の夫婦口座）ごとの合計残高 */
  function groupsHTML(r) {
    const gs = (state.accGroups || []).filter(g => g.accounts.length);
    if (!gs.length) return '';
    const hide = !!meta.hideTotal; const W = r.windows.filter(w => w.inClose); const by = W.length ? md(W[W.length - 1].to) : '';
    const y = v => hide ? '¥ ••••' : yenS(v);
    return '<section class="grpbox" aria-label="グループの合計">' + gs.map(g => {
      const bs = r.banks.filter(b => g.accounts.includes(b.name));
      const withBal = bs.filter(b => b.balance != null); const miss = bs.length - withBal.length;
      const tot = withBal.reduce((a, b) => a + b.balance, 0), due = withBal.reduce((a, b) => a + (b.due || 0), 0);
      const need = Math.max(0, due - tot); // グループ全体で足りない額（グループの中で移せる前提）
      return '<div class="grpcard"><div class="gc-head"><b>' + esc(g.name) + '</b><span class="sub">' + bs.length + '口座' + (miss ? '・残高未入力 ' + miss : '') + '</span></div>' +
        '<div class="gc-row"><span>' + by + 'までの必要額</span><b class="num' + (need > 0 && !hide ? ' bad' : '') + '">' + (hide ? '¥ ••••' : need > 0 ? yenS(need) : '¥0（足りています）') + '</b></div>' +
        '<div class="gc-row"><span>今の残高合計</span><b class="num' + (hide ? ' masked' : '') + '">' + y(tot) + '</b></div>' +
        '<div class="gc-names sub">' + bs.map(b => esc(b.name)).join('・') + '</div></div>';
    }).join('') + '</section>';
  }
  /** グループ内でまとめて入金して振り分ける手順（同じ銀行どうしは手数料がかからない前提） */
  function grpPlanHTML(g, bs, hide) {
    if (hide) return '';
    const shorts = bs.filter(b => b.shortfall > 0).map(b => ({ name: b.name, need: b.shortfall }));
    if (!shorts.length) return '';
    const hub = g.hub && g.accounts.includes(g.hub) ? g.hub : (bs[0] ? bs[0].name : g.accounts[0]);
    const net = bs.reduce((a, b) => a + (b.balance - (b.due || 0)), 0);
    const ext = Math.max(0, -net);
    // 出せるお金：余りのある口座（入金先の口座には外からの入金も入る）
    const src = bs.map(b => ({ name: b.name, have: Math.max(0, b.balance - (b.due || 0)) + (b.name === hub ? ext : 0) })).filter(x => x.have > 0);
    const hubShort = shorts.find(x => x.name === hub);
    if (hubShort) { const h0 = src.find(x => x.name === hub); if (h0) { const use = Math.min(h0.have, hubShort.need); h0.have -= use; hubShort.need -= use; } }
    src.sort((a, b) => (b.name === hub) - (a.name === hub) || b.have - a.have);
    const moves = [];
    for (const t of shorts) { for (const f of src) { if (t.need <= 0) break; if (f.name === t.name || f.have <= 0) continue; const m = Math.min(f.have, t.need); f.have -= m; t.need -= m; moves.push({ from: f.name, to: t.name, amt: m }); } }
    return '<div class="gc-plan' + (ext > 0 ? '' : ' ok') + '"><div class="gp-h">' + (ext > 0 ? 'まとめて入金して振り分ける' : 'グループの中で振り分ける') + '</div>' +
      (ext > 0 ? '<div class="gp-step"><span class="gp-n">1</span><span><b>' + esc(hub) + '</b> に <b class="num">¥' + nf.format(ext) + '</b> 入金する</span></div>' : '<div class="gp-step"><span class="gp-n">✓</span><span>グループの中のお金で足ります（外からの入金は不要）</span></div>') +
      moves.map((m, k) => '<div class="gp-step"><span class="gp-n">' + (ext > 0 ? k + 2 : k + 1) + '</span><span>' + esc(m.from) + ' → <b>' + esc(m.to) + '</b> へ <b class="num">¥' + nf.format(m.amt) + '</b></span></div>').join('') +
      '<div class="gp-note sub">' + g.accounts.length + '口座の中だけで動かすので、同じ銀行なら振込手数料はかかりません。入金先は設定で変えられます</div></div>';
  }
  /** 下のタブ「口座残高」のページ */
  function balancePageHTML(r) {
    return '<section id="sec-balance" aria-label="口座残高"><div class="section-head bal-head"><span class="head-right"><button class="small xmove" data-act="xfer-any">残高移動</button></span></div>' +
      totalHTML(r) + groupsHTML(r) + '<div id="ballist">' + balListHTML(r) + '</div></section>';
  }
  function totalHTML(r) {
    return '<section class="totalcard" id="totalbal" aria-label="全口座の合計残高">' + ICON.coins.replace('<svg ', '<svg class="coins" ') + '<div class="tl-body" data-total>' + totalInner(r) + '</div></section>';
  }
  function bindUpcoming() {
    main.querySelectorAll('[data-act="go-banks"]').forEach(b => { if (b._gb) return; b._gb = 1; b.addEventListener('click', () => { const el = $('#banksSec'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }); });
  }
  function bindTotal() {
    const b = main.querySelector('[data-act="eye"]'); if (!b) return;
    b.addEventListener('click', () => { meta.hideTotal = !meta.hideTotal; saveMeta(); const t = main.querySelector('[data-total]'); const rr = C.compute(state, today()); t.innerHTML = totalInner(rr); bindTotal(); const gb = main.querySelector('.grpbox'); if (gb) gb.outerHTML = groupsHTML(rr); const bl = $('#ballist'); if (bl) { bl.innerHTML = balListHTML(rr); bindBalList(); } });
  }
  /* ---------- これからの入出金（直近の予定） ---------- */
  const ARROW = d => '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">' + (d === 'in' ? '<path d="M8 13V3M3.5 7.5 8 3l4.5 4.5"/>' : '<path d="M8 3v10M3.5 8.5 8 13l4.5-4.5"/>') + '</svg>';
  function upcomingHTML(r) {
    const T = today(), t0 = serial2(T); const items = [];
    for (const b of r.banks) for (const w of r.windows) for (const l of b.lines[w.key]) if (serial2(l.date) >= t0 && l.amount !== 0) items.push({ d: 'out', date: l.date, name: l.name.replace(/（\d+月分は未入力）$/, ''), amount: l.amount });
    for (const i of r.income) if (i.next && serial2(i.next) >= t0) items.push({ d: 'in', date: i.next, name: i.name, amount: i.amount });
    const seen = new Set();
    const list = items.sort((a, b) => serial2(a.date) - serial2(b.date)).filter(x => { const k = x.d + x.name + serial2(x.date); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 4);
    if (!list.length) return '';
    return '<section class="upcoming" aria-label="これからの入出金"><div class="acchead"><span>' + ICON.list + 'これからの入出金</span><button class="more" data-act="go-banks">すべて見る ›</button></div>' +
      list.map(x => '<div class="uprow ' + x.d + '"><span class="ar">' + ARROW(x.d) + '</span><span class="kd">' + (x.d === 'in' ? '入金' : '引落') + '</span><span class="nm">' + esc(x.name) + '</span><span class="dt">' + md(x.date) + '</span><span class="am num">' + (x.amount == null ? '<span class="flag">未入力</span>' : (x.d === 'in' ? '+' : '−') + '¥' + nf.format(x.amount)) + '</span></div>').join('') + '</section>';
  }

  let cycleOffset = 0; // 0=今のサイクル（画面を開き直すと今に戻る）
  /* ---------- 締め期間ごとの収支（グラフ） ---------- */
  let flowRange = null; // 収支から開いたときの期間 {from, to, off}
  const inRangeDate = src => { // 期間の中で、その項目の日付（今日まで）
    if (!flowRange) return null; const tI = isoToday();
    const to = isoOf(flowRange.to) < tI ? flowRange.to : today();
    const os = C.occurrencesIn(src, flowRange.from, to, false); return os.length ? isoOf(os[os.length - 1]) : null; };
  const rangeDefault = () => { if (!flowRange) return null; const tI = isoToday(); const t = isoOf(flowRange.to); return t < tI ? t : tI; };
  /** 収支から追加するとき、支出と収入を切り替えるボタン */
  function recSwitch(cur) {
    return '<div class="seg askind recsw" role="tablist" aria-label="記録の種類">' + [['out', '支出（引き落とし）'], ['in', '収入']].map(k => '<button type="button" role="tab" data-recsw="' + k[0] + '" class="' + (k[0] === cur ? 'on' : '') + '" aria-selected="' + (k[0] === cur) + '">' + k[1] + '</button>').join('') + '</div>';
  }
  function bindRecSwitch() {
    $('#modal').querySelectorAll('[data-recsw]').forEach(b => b.addEventListener('click', () => {
      const k = b.dataset.recsw; if (b.classList.contains('on')) return;
      flowSide = k; if (k === 'in') openIncEdit(null); else openHistEdit(null);
    }));
  }
  let flowSide = 'out'; // 下の明細：'in'=収入、'out'=支出
  let flowSel = 0; // 0=今回の締め期間、-1=前回…
  const FLOW_TO = 1;
  const flowFrom = () => proActive() ? -5 : -2; // 無料は直近3期間まで（それより前はプレミアム）
  /** 収入の記録をどの締め期間に数えるか：「いつの分」を入金日の月とちがう月にしたら、その月の入金日で数える */
  function incEffDate(h) {
    if (!h.forM) return h.date;
    const i = (state.income || []).find(x => x.id === h.src) || (state.income || []).find(x => x.name === h.name);
    const off = i ? (i.forOff || 0) : 0;
    if (forYm(h.date, off) === h.forM) return h.date;
    const [fy, fm] = h.forM.split('-').map(Number); const t = fy * 12 + (fm - 1) + off, y = Math.floor(t / 12), m = t % 12 + 1;
    if (i && i.day != null && !i.date) return isoOf(C.actual(i, y, m, true));
    const dd = Math.min(Number(h.date.slice(8, 10)), new Date(y, m, 0).getDate());
    return y + '-' + String(m).padStart(2, '0') + '-' + String(dd).padStart(2, '0');
  }
  function incIsBi(h) { const i = (state.income || []).find(x => x.id === h.src) || (state.income || []).find(x => x.name === h.name); return !!(i && i.bi); }
  function addMonIso(iso, n) { const [y, m, d] = iso.split('-').map(Number); const t = y * 12 + (m - 1) + n, yy = Math.floor(t / 12), mm = t % 12 + 1; const dd = Math.min(d, new Date(yy, mm, 0).getDate()); return yy + '-' + String(mm).padStart(2, '0') + '-' + String(dd).padStart(2, '0'); }
  /** 今日からあとの入金予定に、もう記録（日付を動かした記録・先に入れた記録）があるか */
  function recCovers(recs, i, d, tIso) {
    return recs.some(h => (h.src === i.id || h.name === i.name) && (h.odate === d || (h.edited && h.date === d && h.date >= tIso) || (i.vary && h.forM && h.edited && h.forM === forYm(d, i.forOff || 0)) || (h.edited && h.date >= tIso && ymOf(h.date) === d.slice(0, 7) && !i.vary)));
  }
  /** 1つの締め期間の収支。過ぎた日は記録した金額、今日以降は登録内容から */
  function flowData(off, rng) {
    const T = today(), tIso = isoOf(T);
    const cy = rng ? { from: rng.from, to: rng.to } : C.cycle(state, T, off); // rng：期間を自分で決めるとき（CSV）
    const fIso = isoOf(cy.from), toIso = isoOf(cy.to);
    const items = []; let expense = 0, unentered = 0, recorded = false;
    for (const h of state.history || []) {
      // 今日からあとの日付は、自分で追加・直した記録だけ数える（自動の記録は下の予定と同じなので数えない）
      if (h.date < fIso || h.date > toIso || (h.date >= tIso && h.auto && !h.edited)) continue;
      if (h.card) { items.push({ name: h.name, account: '', date: h.date, amount: h.amount, past: true, hid: h.id, memo: h.memo || '', card: h.card }); continue; } // カード払い：合計には入れない（カードの引き落としで数える）
      recorded = true;
      if (h.amount == null) { unentered++; items.push({ name: h.name, account: h.account, date: h.date, amount: null, past: true, hid: h.id, memo: h.memo || '' }); continue; }
      expense += h.amount; items.push({ name: h.name, account: h.account, date: h.date, amount: h.amount, past: true, hid: h.id, memo: h.memo || '' });
    }
    if (toIso >= tIso) {
      const from = fIso > tIso ? cy.from : T;
      const hiddenAcc = new Set(state.hiddenAccounts || []);
      for (const k of ['variable', 'fixed', 'once']) for (const it of state[k] || []) {
        if (it.hidden || hiddenAcc.has(it.account) || !state.accounts.includes(it.account)) continue;
        for (const o of C.occurrencesIn(it, from, cy.to, false)) {
          const amt = C.amountFor(it, o); if (amt === 0) continue;
          const oIso = isoOf(o);
          if ((state.history || []).some(h => h.date === oIso && (h.src === it.id || (!h.src && h.name === it.name && h.account === it.account)) && !h.card && !(h.auto && !h.edited))) continue; // 自分で記録した分と二重にしない
          const ed = C.amountFor(Object.assign({}, it, { amount: 0 }), o) === 0; // この回の金額を入れられるか（変動費は「○月分」の回だけ）
          if (amt == null) { unentered++; items.push({ name: it.name, account: it.account, date: isoOf(o), amount: null, past: false, src: it.id, kind: k, ed }); continue; }
          expense += amt; items.push({ name: it.name, account: it.account, date: isoOf(o), amount: amt, past: false, src: it.id, kind: k, ed });
        }
      }
    }
    const pastOnly = toIso < tIso;
    // 収入：過ぎた日は「収入の記録」、今日からあとは登録している収入
    let income = 0, incomeMissing = 0, incRecorded = false; const incItems = [];
    const recs = state.incHistory || [];
    for (const h of recs) {
      if (h.date >= tIso && !h.edited) continue;
      const ed = incEffDate(h), bi = incIsBi(h);
      // 2か月に1回まとめて入る収入（年金など）は、入金月と翌月に半分ずつ数える
      const parts = bi && h.amount != null ? [[ed, Math.round(h.amount / 2)], [addMonIso(ed, 1), h.amount - Math.round(h.amount / 2)]] : [[ed, h.amount]];
      for (const [d, a] of parts) {
        if (d < fIso || d > toIso) continue; incRecorded = true;
        incItems.push({ name: h.name + (bi ? '（2か月分の半分）' : h.forM ? '（' + forLab(h.forM) + '）' : ''), date: bi ? d : h.date, amount: a, past: true, rid: h.id });
        if (a == null) incomeMissing++; else income += a;
      }
    }
    if (toIso >= tIso) {
      const from = fIso > tIso ? cy.from : T;
      for (const i of state.income || []) { if (i.hidden) continue;
        if (i.bi && incKind(i) !== 'once') { // 入金月と翌月に半分ずつ
          for (const o of C.occurrencesIn(i, T, cy.to, true)) { const d0 = isoOf(o); if (recCovers(recs, i, d0, tIso)) continue;
            const full = i.amount == null ? null : Number(i.amount), h1 = full == null ? null : Math.round(full / 2);
            for (const [d, a] of [[d0, h1], [addMonIso(d0, 1), full == null ? null : full - h1]]) { if (d < fIso || d > toIso) continue;
              incItems.push({ name: i.name + '（2か月分の半分）', date: d, amount: a, past: false }); if (a == null) incomeMissing++; else income += a; }
          }
          continue;
        }
        for (const o of C.occurrencesIn(i, from, cy.to, true)) { if (recCovers(recs, i, isoOf(o), tIso)) continue; incItems.push({ name: i.name, date: isoOf(o), amount: i.amount == null ? null : Number(i.amount), past: false }); if (i.amount == null) incomeMissing++; else income += Number(i.amount); } }
    }
    return { off, from: cy.from, to: cy.to, income, incomeMissing, expense, unentered, items, incItems, diff: income - expense, noRecord: pastOnly && !recorded, noIncRecord: pastOnly && !incRecorded };
  }
  /** その日を含む締め期間を表示する */
  function flowGoTo(iso) {
    const T = today();
    for (let o = flowFrom(); o <= FLOW_TO; o++) { const cy = C.cycle(state, T, o); if (isoOf(cy.from) <= iso && iso <= isoOf(cy.to)) { flowSel = o; return; } }
  }
  function flowHTML() {
    const FROM = flowFrom(); if (flowSel < FROM) flowSel = 0;
    const data = []; for (let o = FROM; o <= FLOW_TO; o++) data.push(flowData(o));
    const max = Math.max(10000, ...data.map(d => Math.max(d.income, d.expense))); // 金額がないときも目盛りは1万円まで
    const step = niceStep(max / 3), top = Math.ceil(max / step) * step;
    const W = 340, H = 190, L = 34, Rr = 6, T0 = 14, B = 34, ch = H - T0 - B, gw = (W - L - Rr) / data.length, bw = Math.min(14, gw / 2 - 4);
    const y = v => T0 + ch - (v / top) * ch;
    let g = '';
    for (let v = 0; v <= top + step / 100; v += step) g += '<line x1="' + L + '" x2="' + (W - Rr) + '" y1="' + y(v) + '" y2="' + y(v) + '" class="fg-grid"/><text x="' + (L - 4) + '" y="' + (y(v) + 3.5) + '" class="fg-ax" text-anchor="end">' + (v === 0 ? '0' : (v / 10000) + '万') + '</text>';
    const bar = (x, v, cls) => { if (!v) return ''; const h = Math.max(2, (v / top) * ch), yy = T0 + ch - h, r = Math.min(4, bw / 2, h); return '<path class="' + cls + '" d="M' + x + ',' + (T0 + ch) + 'V' + (yy + r) + 'Q' + x + ',' + yy + ' ' + (x + r) + ',' + yy + 'H' + (x + bw - r) + 'Q' + (x + bw) + ',' + yy + ' ' + (x + bw) + ',' + (yy + r) + 'V' + (T0 + ch) + 'Z"/>'; };
    data.forEach((d, i) => {
      const cx = L + gw * i + gw / 2, sel = d.off === flowSel;
      g += '<g class="fg-col' + (sel ? ' sel' : '') + '" data-flow="' + d.off + '" tabindex="0" role="button" aria-label="' + md(d.from) + 'から 収入' + nf.format(d.income) + '円 支出' + nf.format(d.expense) + '円">' +
        '<rect class="fg-hit" x="' + (L + gw * i + 1) + '" y="' + (T0 - 8) + '" width="' + (gw - 2) + '" height="' + (ch + 8 + B) + '" rx="8"/>' +
        bar(cx - bw - 1, d.income, 'fg-in' + (d.noIncRecord ? ' faint' : '')) + bar(cx + 1, d.expense, 'fg-out' + (d.noRecord ? ' faint' : '')) +
        '<text x="' + cx + '" y="' + (H - B + 15) + '" class="fg-lab" text-anchor="middle">' + md(d.from) + '</text>' +
        '<text x="' + cx + '" y="' + (H - B + 28) + '" class="fg-sub" text-anchor="middle">' + (d.off === 0 ? '今回' : d.off === -1 ? '前回' : d.off === 1 ? '次回' : '') + '</text></g>';
    });
    g += '<text x="' + (L - 2) + '" y="' + (H - B + 15) + '" class="fg-ax fg-axlab" text-anchor="end">' + '開始日' + '</text>';
    const svg = '<svg class="flowchart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + PWg() + 'ごとの収入と支出">' + g + '</svg>';
    const d = data.find(x => x.off === flowSel) || data.find(x => x.off === 0);
    const neg = d.diff < 0;
    const side = flowSide === 'in' ? 'in' : 'out';
    const tIso = isoToday();
    const lst = (side === 'in' ? d.incItems : d.items).slice().sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    const rowsH = lst.map(x => {
      // 済みの行は記録を直す。これからの行も押せる（変動費・1回のみはその場で金額、固定費は固定費のページ、収入は収入のページ）
      const id = x.rid ? ' data-rid="' + esc(x.rid) + '"' : x.hid ? ' data-hid="' + esc(x.hid) + '"'
        : side === 'in' ? (x.past ? '' : ' data-fgo="income"')
        : x.src && x.kind === 'fixed' ? ' data-fgo="fixed"'
        : x.src && x.ed ? ' data-samt="' + esc(x.src) + '" data-sdate="' + esc(x.date) + '"' : '';
      const sub = side === 'in' ? (x.past ? '入金済み' : '予定') : x.card ? (x.memo ? esc(x.memo) + '・' : '') + esc(x.card) + '払い・合計に入れない' : (x.memo ? esc(x.memo) + '・' : '') + esc(x.account || '') + (x.past ? '・引落済み' : '');
      return '<' + (id ? 'button' : 'div') + ' class="fd-row' + (x.past ? ' past' : '') + (x.card ? ' cardpay' : '') + '"' + id + '><span class="fd-d">' + md(isoToObj(x.date)) + '</span><span class="fd-n">' + esc(x.name) + '<small>' + sub + '</small></span><span class="num">' + (x.amount == null ? '<span class="flag">未入力</span>' : nf.format(x.amount) + '円') + '</span></' + (id ? 'button' : 'div') + '>'; }).join('');
    const sideTab = (k, label, v, miss) => '<button class="fd-tab' + (side === k ? ' on' : '') + '" data-fside="' + k + '" aria-pressed="' + (side === k) + '"><span class="k"><i class="sw ' + k + '"></i>' + label + '</span><span class="v num">' + nf.format(v) + '<small>円</small></span>' + (miss ? '<span class="flag">金額未入力 ' + miss + '件</span>' : '') + '</button>';
    const detail = '<div class="flowdet"><div class="fd-h"><b>' + md(d.from) + '〜' + md(d.to) + '</b><span class="sub">（' + md(d.from) + 'から）</span></div>' +
      '<div class="fd-grid">' + sideTab('in', '収入', d.income, d.incomeMissing) + sideTab('out', '支出', d.expense, d.unentered) +
      '<div class="' + (neg ? 'neg' : 'pos') + '"><span class="k">差し引き</span><span class="v num">' + (neg ? '−' : '＋') + nf.format(Math.abs(d.diff)) + '<small>円</small></span></div></div>' +
      (side === 'out' ? (proActive() ? pieHTML(d.items) : '<button class="fd-pronote" data-act="pro-info" data-what="支出の内訳グラフ"><span class="probadge sm">プレミアム</span><span class="fd-pt">支出の内訳を円グラフで見る</span><span class="fd-pc" aria-hidden="true">›</span></button>') : '') +
      (d.noRecord || d.noIncRecord ? '<p class="sub" style="margin:0">この期間は' + (d.noRecord && d.noIncRecord ? '引き落としと収入' : d.noRecord ? '引き落とし' : '収入') + 'の記録がないため、0円になっています。</p>' : '') +
      '<div class="fd-lh"><span><b>' + (side === 'in' ? '収入' : '支出') + 'の明細</b><span class="sub">' + lst.length + '件' + (rowsH.indexOf('<button') >= 0 ? '・押すと入力・訂正' : '') + '</span></span><button class="small primary" data-act="frec-add">＋ 記録を追加</button></div>' +
      (rowsH ? '<div class="fd-list">' + rowsH + '</div>' : '<p class="sub" style="margin:0">この期間の' + (side === 'in' ? '収入' : '支出') + 'はありません。</p>') +
      '<div class="fd-tools">' + (flowSel < 0 ? '<button class="small primary" data-act="past-batch">この期間をまとめて記録</button>' : '') + (side === 'in' ? '<button class="small" data-act="frec-back">' + proMark() + '登録している収入を記録にまとめて反映</button>' : '') + '<button class="small" data-act="frec-csv">' + proMark() + 'CSVで書き出す</button></div></div>';
    return pastHintHTML() + '<section class="flowcard"><div class="fg-legend"><span><i class="sw in"></i>収入</span><span><i class="sw out"></i>支出</span><span class="sub">棒を押すと内訳</span></div>' + svg + detail +
      (proActive() ? '' : '<button class="fd-pronote" data-act="pro-info" data-what="過去の収支"><span class="probadge sm">プレミアム</span><span class="fd-pt">もっと前の期間の収支を見る</span><span class="fd-pc" aria-hidden="true">›</span></button>') +
      '<p class="note" style="margin:0">過ぎた日は記録した金額（引き落とし・収入）、今日からあとは登録している金額で計算しています。</p></section>';
  }
  /** 支出の内訳（項目ごとのドーナツグラフ）。多い順に6つ、残りは「その他」 */
  const PIE_COL = ['#2F6FDE', '#F2A33A', '#2BA88C', '#E2577A', '#8A63D2', '#4FB3E8', '#A7B0BF'];
  function pieHTML(items) {
    const m = new Map(); let tot = 0;
    for (const x of items) { if (!x.amount || x.amount < 0 || x.card) continue; m.set(x.name, (m.get(x.name) || 0) + x.amount); tot += x.amount; }
    if (!tot || m.size < 2) return '';
    let arr = [...m].sort((a, b) => b[1] - a[1]).map(x => [x[0], x[1], [x[0]]]);
    if (arr.length > 7) { const rest = arr.slice(6); arr = arr.slice(0, 6).concat([['その他（' + (m.size - 6) + '項目）', rest.reduce((s, x) => s + x[1], 0), rest.map(x => x[0])]]); }
    const R = 54, r = 34, c = 70; let ang = -Math.PI / 2, paths = '';
    const pt = (rad, a) => (c + rad * Math.cos(a)).toFixed(2) + ',' + (c + rad * Math.sin(a)).toFixed(2);
    arr.forEach((x, i) => {
      const f = x[1] / tot, a2 = ang + f * Math.PI * 2, col = PIE_COL[Math.min(i, PIE_COL.length - 1)];
      if (f >= 0.9999) paths += '<circle data-pie="' + i + '" cx="' + c + '" cy="' + c + '" r="' + ((R + r) / 2) + '" fill="none" stroke="' + col + '" stroke-width="' + (R - r) + '"/>';
      else { const big = f > 0.5 ? 1 : 0; paths += '<path data-pie="' + i + '" fill="' + col + '" d="M' + pt(R, ang) + 'A' + R + ',' + R + ' 0 ' + big + ' 1 ' + pt(R, a2) + 'L' + pt(r, a2) + 'A' + r + ',' + r + ' 0 ' + big + ' 0 ' + pt(r, ang) + 'Z"/>'; }
      ang = a2;
    });
    const man = tot >= 10000 ? (Math.round(tot / 1000) / 10) + '万' : nf.format(tot);
    const svg = '<svg class="pie" viewBox="0 0 140 140" role="img" aria-label="支出の内訳">' + paths + '<text x="70" y="66" text-anchor="middle" class="pie-k">支出</text><text x="70" y="84" text-anchor="middle" class="pie-v">' + man + '円</text></svg>';
    const leg = arr.map((x, i) => '<li><button type="button" data-pie="' + i + '" aria-expanded="false"><i style="background:' + PIE_COL[Math.min(i, PIE_COL.length - 1)] + '"></i><span class="pl-n">' + esc(x[0]) + '</span><span class="pl-p num">' + Math.round(x[1] / tot * 100) + '%</span><span class="pl-v num">' + nf.format(x[1]) + '円</span></button></li>').join('');
    // 押した項目の内訳（日付順）
    const det = arr.map((x, i) => {
      const rows = items.filter(y => y.amount > 0 && !y.card && x[2].includes(y.name)).sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
      return '<div class="pie-det" data-piedet="' + i + '" hidden><div class="pd-h"><i style="background:' + PIE_COL[Math.min(i, PIE_COL.length - 1)] + '"></i><b>' + esc(x[0]) + '</b><span class="num">' + rows.length + '件・' + nf.format(x[1]) + '円</span><button type="button" class="pd-x" data-pie="' + i + '" aria-label="閉じる">✕</button></div>' +
        rows.map(y => '<div class="pd-r"><span class="num">' + md(isoToObj(y.date)) + '</span><span class="pd-n">' + esc(y.name) + (y.account || y.memo ? '<small>' + (y.memo ? esc(y.memo) + (y.account ? '・' : '') : '') + esc(y.account || '') + (y.past ? '' : '・予定') + '</small>' : '') + '</span><span class="num">' + nf.format(y.amount) + '円</span></div>').join('') + '</div>';
    }).join('');
    return '<div class="piebox"><div class="pie-h"><b>支出の内訳</b><span class="sub">項目を押すと明細</span></div><div class="pie-b">' + svg + '<ul class="pie-l">' + leg + '</ul></div>' + det + '</div>';
  }
  /* ---------- 締め期間ごとの引落予定 ---------- */
  let schedOff = 0, schedSel = null; // schedSel：カレンダーで選んだ日
  function schedHTML() {
    const d = flowData(schedOff);
    const label = schedOff === 0 ? '今回' : schedOff === -1 ? '前回' : schedOff === 1 ? '次回' : schedOff > 0 ? schedOff + '回あと' : -schedOff + '回前';
    const tIso = isoOf(today());
    const todayRec = src => (state.history || []).find(h => h.src === src && h.date === tIso);
    // これからの引き落とし（日付の早い順）を上に、済んだもの（新しい順）を下に
    const isDone = x => x.past || x.date < tIso || (x.date === tIso && x.src && (todayRec(x.src) || {}).paid);
    const byDate = (a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
    const upList = d.items.filter(x => !isDone(x)).sort(byDate), doneList = d.items.filter(isDone).sort((a, b) => byDate(b, a));
    const list = upList.concat(doneList);
    const rowOf = x => { const o = isoToObj(x.date); const done = x.date < tIso;
      let act = '';
      if (!x.past && x.date === tIso && x.amount != null && x.src) { const h = todayRec(x.src);
        const bb0 = state.balances[x.account]; const balTxt = bb0 && bb0.amount != null ? '<span class="pr-bal">口座残高 <b class="num">' + (bb0.amount < 0 ? '−' : '') + '¥' + nf.format(Math.abs(bb0.amount)) + '</b></span>' : '';
        if (h && h.paid) act = '<div class="paidrow"><span class="paidok">✓ 引落完了' + (h.deducted ? '（残高から引きました）' : '') + balTxt + '</span><button class="small" data-unpaid="' + esc(x.src) + '">取り消す</button></div>';
        else if (h) { const bb = state.balances[x.account]; const hasB = bb && bb.amount != null;
          act = hasB ? '<div class="paidrow"><span class="sub">' + balTxt + '</span><button class="small primary" data-paid="' + esc(x.src) + '">引落完了</button></div>'
            : '<div class="paidrow"><span class="sub">口座残高を入力すると「引落完了」にできます</span><button class="small" disabled>引落完了</button></div>'; } }
      return '<div class="srow2' + (done ? ' done' : '') + '"><span class="ndate">' + mdw(o) + '</span><span class="nico">' + lineIcon(x.name) + '</span><span class="nname">' + esc(x.name) + '<small>' + esc(x.account) + '</small></span>' + (() => { const t = x.amount == null ? '<span class="flag">未入力</span>' : '¥' + nf.format(x.amount);
        // 金額を押すと、その場で入れられる（これからの分は登録している項目、済んだ分は記録を直す）
        if (x.past && x.hid) return '<button class="namt num samt" data-shid="' + esc(x.hid) + '" aria-label="' + esc(x.name) + 'の金額を直す">' + t + '<span class="samt-ed" aria-hidden="true">✎</span></button>';
        if (!x.past && x.src && x.ed && x.kind !== 'fixed') return '<button class="namt num samt" data-samt="' + esc(x.src) + '" data-sdate="' + esc(x.date) + '" aria-label="' + esc(x.name) + 'の金額を入れる">' + t + '<span class="samt-ed" aria-hidden="true">✎</span></button>';
        return '<span class="namt num">' + t + '</span>'; })() + act + '</div>'; };
    const sumOf = l => l.reduce((a, x) => a + (x.amount || 0), 0);
    const rows = (upList.length ? '<div class="sc-grp up"><div class="sc-gh"><span>これからの引き落とし</span><span class="num">' + upList.length + '件・¥' + nf.format(sumOf(upList)) + '</span></div>' + upList.map(rowOf).join('') + '</div>' : '') +
      (doneList.length ? '<div class="sc-grp donegrp"><div class="sc-gh"><span>✓ 引落済み</span><span class="num">' + doneList.length + '件・¥' + nf.format(sumOf(doneList)) + '</span></div>' + doneList.map(rowOf).join('') + '</div>' : '');
    return '<section class="schedcard"><div class="sc-nav"><button class="small" data-sched="-1" aria-label="前の締め期間">‹</button><div class="sc-t"><b>' + label + '（' + md(d.to) + '締め）</b><span class="sub">' + md(d.from) + '〜' + md(d.to) + '</span></div><button class="small" data-sched="1" aria-label="次の締め期間">›</button></div>' +
      '<div class="seg sc-view" role="tablist" aria-label="表示のしかた"><button role="tab" data-schedview="list" class="' + (meta.schedView === 'cal' ? '' : 'on') + '" aria-selected="' + (meta.schedView !== 'cal') + '">一覧</button><button role="tab" data-schedview="cal" class="' + (meta.schedView === 'cal' ? 'on' : '') + '" aria-selected="' + (meta.schedView === 'cal') + '">カレンダー</button></div>' +
      (meta.schedView === 'cal' ? schedCalHTML(d, list, rowOf, tIso)
        : rows ? '<div class="sc-list">' + rows + '</div>' : '<p class="sub" style="margin:0;padding:8px 2px">この期間の引き落としはありません。</p>') +
      '<div class="sc-total"><span>合計 ' + list.length + '件</span><b class="num">¥' + nf.format(d.expense) + '</b></div>' +
      (d.unentered ? '<p class="flag" style="margin:0">金額未入力が ' + d.unentered + '件あります（合計に入っていません）</p>' : '') +
      (d.noRecord ? '<p class="sub" style="margin:0">この期間は記録がないため、引き落としを表示できません（記録は使い始めた日から残ります）。</p>' : '') +
      '<p class="note" style="margin:0">過ぎた日は記録した金額、今日からあとは登録している内容から表示しています。</p></section>';
  }
  /** 引落予定のカレンダー：日ごとの引き落とし合計。日を押すとその日の明細 */
  function schedCalHTML(d, list, rowOf, tIso) {
    const fIso = isoOf(d.from), eIso = isoOf(d.to);
    const by = {}; for (const x of list) { const o = by[x.date] || (by[x.date] = { sum: 0, n: 0, miss: 0 }); o.n++; if (x.amount == null) o.miss++; else o.sum += x.amount; }
    if (!schedSel || schedSel < fIso || schedSel > eIso) schedSel = tIso >= fIso && tIso <= eIso ? tIso : (Object.keys(by).sort()[0] || fIso);
    const pad = n => String(n).padStart(2, '0');
    const isoD = dt => dt.getFullYear() + '-' + pad(dt.getMonth() + 1) + '-' + pad(dt.getDate());
    const short = v => v >= 10000 ? (Math.round(v / 1000) / 10).toString() + '万' : nf.format(v);
    const st = new Date(d.from.y, d.from.m - 1, d.from.d); st.setDate(st.getDate() - st.getDay());
    const en = new Date(d.to.y, d.to.m - 1, d.to.d); en.setDate(en.getDate() + (6 - en.getDay()));
    let cells = '', lastM = -1;
    for (const dt = new Date(st); dt <= en; dt.setDate(dt.getDate() + 1)) {
      const iso = isoD(dt), inR = iso >= fIso && iso <= eIso, o = by[iso];
      const lab = dt.getMonth() !== lastM && inR ? (dt.getMonth() + 1) + '/' + dt.getDate() : String(dt.getDate()); if (inR) lastM = dt.getMonth();
      const cls = 'cal-d' + (inR ? '' : ' out') + (iso === tIso ? ' today' : '') + (iso < tIso ? ' past' : '') + (o ? ' has' : '') + (iso === schedSel ? ' sel' : '') + (dt.getDay() === 0 ? ' sun' : dt.getDay() === 6 ? ' sat' : '');
      cells += inR ? '<button class="' + cls + '" data-calday="' + iso + '" aria-label="' + (dt.getMonth() + 1) + '月' + dt.getDate() + '日' + (o ? ' 引き落とし' + o.n + '件 ' + nf.format(o.sum) + '円' : '') + '"><span class="cal-n">' + lab + '</span>' + (o ? '<span class="cal-a num">' + (o.sum ? short(o.sum) : '?') + '</span>' : '') + '</button>'
        : '<span class="' + cls + '"></span>';
    }
    const dayItems = list.filter(x => x.date === schedSel);
    const so = isoToObj(schedSel);
    return '<div class="cal"><div class="cal-w">' + ['日', '月', '火', '水', '木', '金', '土'].map((w, i) => '<span class="' + (i === 0 ? 'sun' : i === 6 ? 'sat' : '') + '">' + w + '</span>').join('') + '</div><div class="cal-g">' + cells + '</div></div>' +
      '<div class="cal-day"><div class="sc-gh"><span>' + mdw(so) + 'の引き落とし</span><span class="num">' + (dayItems.length ? dayItems.length + '件・¥' + nf.format(dayItems.reduce((a, x) => a + (x.amount || 0), 0)) : 'なし') + '</span></div>' +
      (dayItems.length ? dayItems.map(rowOf).join('') : '<p class="sub" style="margin:0;padding:6px 2px">この日の引き落としはありません。</p>') + '</div>';
  }
  function bindSched() {
    main.querySelectorAll('[data-schedview]').forEach(b => b.addEventListener('click', () => { meta.schedView = b.dataset.schedview; saveMeta(); const sb = $('#schedBox'); if (sb) { sb.innerHTML = schedHTML(); bindSched(); } }));
    main.querySelectorAll('[data-calday]').forEach(b => b.addEventListener('click', () => { schedSel = b.dataset.calday; const sb = $('#schedBox'); if (sb) { sb.innerHTML = schedHTML(); bindSched(); } }));
    main.querySelectorAll('[data-sched]').forEach(b => b.addEventListener('click', () => { schedOff += Number(b.dataset.sched); const sb = $('#schedBox'); if (sb) { sb.innerHTML = schedHTML(); bindSched(); } }));
    main.querySelectorAll('[data-paid]').forEach(b => b.addEventListener('click', () => openPaid(b.dataset.paid)));
    main.querySelectorAll('[data-samt]').forEach(b => b.addEventListener('click', () => openSchedAmount(b.dataset.samt, b.dataset.sdate)));
    main.querySelectorAll('[data-shid]').forEach(b => b.addEventListener('click', () => openHistEdit(b.dataset.shid)));
    main.querySelectorAll('[data-unpaid]').forEach(b => b.addEventListener('click', () => unPaid(b.dataset.unpaid)));
  }
  /** 引落予定から、これからの引き落としの金額を入れる（変動費・1回のみ） */
  function openSchedAmount(src, dateIso) {
    let it = null, kind = '';
    for (const k of ['variable', 'once']) { const f = (state[k] || []).find(x => x.id === src); if (f) { it = f; kind = k; break; } }
    if (!it) return;
    const m = $('#modal');
    const mlab = kind === 'variable' && it.month ? Number(it.month.slice(5)) + '月分・' : '';
    m.innerHTML = '<div class="sheet form" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">' + esc(it.name) + '</h2>' +
      '<p class="sub" style="margin:0">' + mlab + mdw(isoToObj(dateIso)) + 'に' + esc(it.account) + 'から引き落とし</p>' +
      '<label>引き落とされる金額<input class="amount wide" id="sa-amt" inputmode="numeric" enterkeyhint="done" autocomplete="off" value="' + yenTxt(it.amount) + '" placeholder="未入力"></label>' +
      '<div class="btnrow"><button id="mCancel">やめる</button><button id="mOk" class="primary">保存</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    const inp = $('#sa-amt'); setTimeout(() => { try { inp.focus(); } catch (e) {} }, 50);
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') $('#mOk').click(); });
    $('#mOk').onclick = () => {
      const v = parseAmount(inp.value);
      if (Number.isNaN(v)) { toast('金額は数字で入力してください'); return; }
      it.amount = v; save(); close(); renderKeep(); toast('「' + it.name + '」の金額を' + (v == null ? '未入力にしました' : '¥' + nf.format(v) + 'にしました'));
    };
  }
  /** 当日の引き落としを「完了」にする（残高から引くか、もう直したかを選ぶ） */
  function unPaid(src) {
    const h = (state.history || []).find(x => x.src === src && x.date === isoToday()); if (!h) return;
    if (h.deducted) { const bal = state.balances[h.account]; if (bal && bal.amount != null) bal.amount += h.amount; }
    h.paid = false; h.deducted = false; h.deductChecked = false; save(); renderKeep(); toast('「' + h.name + '」の引落完了を取り消しました');
  }
  function openPaid(src) {
    const h = (state.history || []).find(x => x.src === src && x.date === isoToday()); if (!h) return;
    const bal = state.balances[h.account]; const hasBal = bal && bal.amount != null;
    if (!hasBal) { toast('「' + h.account + '」の残高を入力してから、引落完了にしてください'); return; }
    const lack = bal.amount < h.amount; // 残高が足りないときは「残高から引く」を使えない
    const m = $('#modal');
    m.innerHTML = '<div class="sheet form" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">引落完了にする</h2>' +
      '<p style="margin:0"><b>' + esc(h.name) + '</b>（' + esc(h.account) + '）<br><b class="num">¥' + nf.format(h.amount) + '</b> の引き落としが済みましたか？</p>' +
      (lack ? '<p class="sub" style="margin:0">今の残高：¥' + nf.format(bal.amount) + '<br><b style="color:var(--short)">残高が ¥' + nf.format(h.amount - bal.amount) + ' 足りないため、残高から引けません。</b><br>入金したら、口座残高を直してからもう一度押してください。</p>'
        : '<p class="sub" style="margin:0">今の残高：¥' + nf.format(bal.amount) + ' → 引くと ¥' + nf.format(bal.amount - h.amount) + '</p>') +
      '<div class="btnrow paidbtns">' +
      '<button id="pd-sub" class="primary"' + (lack ? ' disabled' : '') + '>残高から ¥' + nf.format(h.amount) + ' 引く</button>' +
      '<button id="pd-keep">' + (hasBal ? '残高はもう直した（引かない）' : '完了にする') + '</button><button id="mCancel">やめる</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    const done = sub => { if (sub && lack) return; if (sub && hasBal) { bal.amount -= h.amount; h.deducted = true; } else h.deducted = false; h.paid = true; h.deductChecked = true; save(); close(); renderKeep(); toast('「' + h.name + '」を引落完了にしました' + (sub && hasBal ? '（残高から引きました）' : '')); maybeAskReview(); };
    if (hasBal) $('#pd-sub').onclick = () => done(true);
    $('#pd-keep').onclick = () => done(false);
  }
  function niceStep(v) { const p = Math.pow(10, Math.floor(Math.log10(v || 1))); const n = v / p; return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p; }
  function bindBack() {
    main.querySelectorAll('[data-act="back-flow"]').forEach(b => b.addEventListener('click', () => { meta.page = 'flow'; saveMeta(); renderAll(); window.scrollTo(0, 0); }));
  }
  function bindFlow() {
    main.querySelectorAll('[data-act="go-history"]').forEach(b => { if (b._gh) return; b._gh = 1; b.addEventListener('click', () => { meta.page = 'history'; meta.prepPanel = 'sched'; saveMeta(); renderAll(); window.scrollTo(0, 0); }); });
    const redraw = () => { const fb = $('#flowBox'); if (fb) { fb.innerHTML = flowHTML(); bindFlow(); } };
    main.querySelectorAll('[data-fside]').forEach(b => b.addEventListener('click', () => { flowSide = b.dataset.fside; redraw(); }));
    const fd = flowData(flowSel); const tI = isoToday();
    const baseMonth = () => { histMonth = ymOf(isoOf(fd.to) < tI ? isoOf(fd.to) : tI); flowRange = { from: fd.from, to: fd.to, off: flowSel }; };
    main.querySelectorAll('#flowBox [data-act="pro-info"]').forEach(b => b.addEventListener('click', () => openProSheet(b.dataset.what)));
    main.querySelectorAll('#flowBox .piebox').forEach(box => box.addEventListener('click', e => {
      const t = e.target.closest('[data-pie]'); if (!t) return;
      const i = t.dataset.pie, cur = box.querySelector('.pie-det:not([hidden])'), open = !cur || cur.dataset.piedet !== i;
      box.querySelectorAll('.pie-det').forEach(d => { d.hidden = !(open && d.dataset.piedet === i); });
      box.classList.toggle('sel', open);
      box.querySelectorAll('[data-pie]').forEach(el => { const on = open && el.dataset.pie === i; el.classList.toggle('on', on); if (el.hasAttribute('aria-expanded')) el.setAttribute('aria-expanded', on); });
      if (open) { const d = box.querySelector('[data-piedet="' + i + '"]'); if (d && d.getBoundingClientRect().bottom > innerHeight - 80) d.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
    }));
    main.querySelectorAll('[data-act="frec-add"]').forEach(b => b.addEventListener('click', () => { baseMonth(); flowSide === 'in' ? openIncEdit(null) : openHistEdit(null); }));
    main.querySelectorAll('[data-act="frec-back"]').forEach(b => b.addEventListener('click', () => { baseMonth(); flowSide === 'in' ? openIncBack() : openFixBack(); }));
    main.querySelectorAll('[data-act="past-batch"]').forEach(b => b.addEventListener('click', () => openPastBatch(flowSel < 0 ? flowSel : -1)));
    main.querySelectorAll('[data-act="past-hint-off"]').forEach(b => b.addEventListener('click', () => { meta.pastHintOff = true; saveMeta(); renderKeep(); }));
    main.querySelectorAll('[data-act="frec-csv"]').forEach(b => b.addEventListener('click', () => openCsvSheet(flowSide === 'in' ? 'in' : 'out', fd)));
    main.querySelectorAll('#flowBox [data-rid]').forEach(b => b.addEventListener('click', () => openIncEdit(b.dataset.rid)));
    main.querySelectorAll('#flowBox [data-hid]').forEach(b => b.addEventListener('click', () => openHistEdit(b.dataset.hid)));
    main.querySelectorAll('#flowBox [data-samt]').forEach(b => b.addEventListener('click', () => openSchedAmount(b.dataset.samt, b.dataset.sdate)));
    main.querySelectorAll('#flowBox [data-fgo]').forEach(b => b.addEventListener('click', () => {
      const g = b.dataset.fgo; meta.page = g; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0);
      toast(g === 'fixed' ? '固定費は毎月の金額なので、ここで直します' : '収入の金額はここで入れます');
    }));
    main.querySelectorAll('[data-flow]').forEach(g => {
      const go = () => { flowSel = Number(g.dataset.flow); const fb = $('#flowBox'); if (fb) { fb.innerHTML = flowHTML(); bindFlow(); } };
      g.addEventListener('click', go); g.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    });
  }
  function cycleHTML() {
    const cy = C.cycle(state, today(), cycleOffset);
    const label = cycleOffset === 0 ? '今回' : cycleOffset === -1 ? '前回' : cycleOffset === 1 ? '次回' : (cycleOffset > 0 ? cycleOffset + '回あと' : -cycleOffset + '回前');
    const kinds = Object.keys(cy.byKind).filter(k => cy.byKind[k] || k !== '1回のみ').map(k => '<span>' + k + ' <b class="num">' + nf.format(cy.byKind[k]) + '円</b></span>').join('');
    const neg = cy.diff < 0;
    return '<section class="cycle" id="cycleSec" aria-label="締め日から締め日の収支">' +
      '<div class="cyc-head"><button class="small" data-cyc="-1" aria-label="前のサイクル">‹</button>' +
      '<div class="cyc-title"><b>' + label + 'の締め期間の収支</b><span class="sub">' + md(cy.from) + '〜' + md(cy.to) + '（締め日の翌日〜締め日）</span>' +
      (cy.startShift || cy.endShift ? '<span class="shiftinfo">' + [cy.startShift ? '前の締め日 ' + md(cy.startShift.nominal) + '→' + md(cy.startShift.actual) : '', cy.endShift ? '締め日 ' + md(cy.endShift.nominal) + '→' + md(cy.endShift.actual) : ''].filter(Boolean).join('・') + '（休日のため）</span>' : '') + '</div>' +
      '<button class="small" data-cyc="1" aria-label="次のサイクル">›</button></div>' +
      '<div class="cyc-grid">' +
      '<div><span class="k">収入の合計</span><span class="v num">' + nf.format(cy.income) + '<span class="yen">円</span></span>' + (cy.incomeMissing ? '<span class="flag">金額未入力 ' + cy.incomeMissing + '件</span>' : '<span class="sub">' + cy.incomeItems.length + '件</span>') + '</div>' +
      '<div><span class="k">支出の合計</span><span class="v num">' + nf.format(cy.expense) + '<span class="yen">円</span></span>' + (cy.unentered ? '<span class="flag">金額未入力 ' + cy.unentered + '件</span>' : '<span class="sub">引落の合計</span>') + '</div>' +
      '<div class="diff ' + (neg ? 'neg' : 'pos') + '"><span class="k">差し引き</span><span class="v num">' + (neg ? '−' : '＋') + nf.format(Math.abs(cy.diff)) + '<span class="yen">円</span></span><span class="sub">' + (neg ? '支出が多い' : '収入が多い') + '</span></div>' +
      '</div><div class="cyc-kinds">' + kinds + '</div>' +
      '<p class="note" style="margin:0">すでに引き落とされた分も含めた、期間全体の合計です。収入は「収入予定」に入れた金額、支出は休日のずらしを反映した日付で数えています（非表示の項目・口座は除く）。</p></section>';
  }

  function nextHTML(b) { return b.next ? '次の引落 <span class="' + (isWeekend(b.next) ? 'wkend' : '') + '">' + mdw(b.next) + '</span>' : '予定なし'; }

  /** 不足している口座は「入れる」、それ以外は「出す」ボタン */
  function xferBtn(b) {
    // 不足している口座は「入れる」、それ以外は「出す」移動として開く（表示はどちらも「残高移動」）
    return b.shortfall > 0 ? '<button class="small primary xbtn" data-act="xfer-to" data-acc="' + esc(b.name) + '" title="ほかの口座からこの口座へ">残高移動</button>'
      : '<button class="small xbtn" data-act="xfer-from" data-acc="' + esc(b.name) + '" title="この口座からほかの口座へ">残高移動</button>';
  }
  function serial2(d) { return Date.UTC(d.y, d.m - 1, d.d); }
  function statusHTML(b, r) {
    // 省スペースのため短く表示（何日までの分かは title と上の合計に出す）
    const cl = r ? md(r.closing) + 'まで' : '';
    if (b.balance == null) return '<span class="pill none" data-status>未入力</span>';
    if (b.shortfall > 0) return '<span class="pill short num" data-status title="' + cl + 'に不足">不足 ' + nf.format(b.shortfall) + '円</span>';
    return '<span class="pill ' + (b.excluded ? 'none' : 'ok') + ' num" data-status title="' + cl + 'の余り">余り ' + nf.format(b.surplus) + '円' + (b.excluded ? '・合計外' : '') + '</span>';
  }
  /** 参考の期間まで見たときの過不足（締め日だけで見た場合と違うときだけ表示） */
  function afterHTML(b, r) {
    if (!r || b.balance == null || b.total === b.due || serial2(r.endAll) <= serial2(r.closing)) return '<div class="afternote" data-after hidden></div>';
    const t = md(r.endAll) + 'まで見ると';
    return '<div class="afternote ' + (b.shortAll > 0 ? 'neg' : '') + '" data-after>' + t + '：' + (b.shortAll > 0 ? '不足 ' + nf.format(b.shortAll) + '円' : '余り ' + nf.format(b.surplusAll) + '円') + '</div>';
  }

  function linesInner(b, W) {
    return W.map(w => {
      const ls = b.lines[w.key];
      if (!ls.length) return '<div class="wh">' + w.label + '：なし</div>';
      return '<div class="wh">' + w.label + '（' + md(w.from) + '〜' + md(w.to) + '）</div>' + ls.map(l =>
        '<div class="li"><span class="' + (isWeekend(l.date) ? 'wkend' : '') + '">' + mdw(l.date) + '</span><span>' + esc(l.name) + ' <span class="kchip k-' + ({ '変動費': 'v', '固定費': 'f', '1回のみ': 'o' }[l.kind] || 'v') + '">' + l.kind + '</span>' + (l.orig ? '<br>' + shiftNote(l) : '') + '</span><span class="num">' + (l.amount == null ? '<span class="flag">未入力</span>' : nf.format(l.amount) + '円') + '</span></div>').join('');
    }).join('');
  }

  function banksHTML(r) {
    const active = r.banks.filter(b => b.active), idle = r.banks.filter(b => !b.active);
    const cards = active.map(b => '<article class="bank' + (b.shortfall > 0 ? ' is-short' : '') + (b.balance == null ? ' nobal' : '') + '" data-bank="' + esc(b.name) + '">' +
      '<div class="bank-head"><span class="bank-name">' + esc(b.name) + '</span><span class="next">' + nextHTML(b) + '</span></div>' +
      '<div class="bank-row2"><div class="bank-amts">' + r.windows.map(w => '<div class="' + (w.inClose ? '' : 'after') + '"><span class="k">' + w.label + (w.inClose ? '' : '（参考）') + '</span><span class="v num" data-bsum="' + w.key + '">' + yen(b.sums[w.key]) + '</span></div>').join('') + '</div>' +
      '<button class="small linesbtn" data-act="lines" aria-expanded="' + (openLines.has(b.name) ? 'true' : 'false') + '">内訳' + (openLines.has(b.name) ? '▴' : '▾') + '</button>' + xferBtn(b) + '</div>' +
      (b.unentered ? '<div class="flag">金額未入力の引落が' + b.unentered + '件あります（0円として数えていません）</div>' : '') +
      '<div class="bank-foot"><label for="bal-' + esc(b.name) + '">残高</label><input class="amount' + (b.balance == null ? ' empty' : '') + '" inputmode="numeric" enterkeyhint="done" autocomplete="off" id="bal-' + esc(b.name) + '" data-bal="' + esc(b.name) + '" value="' + yenTxt(b.balance) + '" placeholder="未入力">' + statusHTML(b, r) + '</div>' + afterHTML(b, r) +
      '<div class="line-list"' + (openLines.has(b.name) ? '' : ' hidden') + '>' + linesInner(b, r.windows) + '</div>' +
      '</article>').join('');
    const idleTxt = idle.length ? '<div class="idle-head">この期間に引落のない口座<span class="sub">残高を入れると余りに入ります</span></div>' + idle.map(b => '<article class="bank idlebank' + (b.balance == null ? ' nobal' : '') + '" data-bank="' + esc(b.name) + '">' +
      '<div class="bank-head"><span class="bank-name">' + esc(b.name) + '</span><span class="next">' + nextHTML(b) + '</span></div>' +
      '<div class="bank-foot"><label for="bal-' + esc(b.name) + '">残高</label><input class="amount' + (b.balance == null ? ' empty' : '') + '" inputmode="numeric" enterkeyhint="done" autocomplete="off" id="bal-' + esc(b.name) + '" data-bal="' + esc(b.name) + '" value="' + yenTxt(b.balance) + '" placeholder="未入力">' + statusHTML(b, r) + '<button class="small" data-act="xfer-from" data-acc="' + esc(b.name) + '">残高移動</button></div>' + afterHTML(b, r) + '</article>').join('') : '';
    return '<section id="banksSec" aria-label="銀行別の入金準備表"><div class="section-head"><h2>銀行別の入金準備</h2><span class="head-right"><span class="sub">' + md(r.closing) + 'まで</span><button class="small" data-act="xfer-to" data-acc="">残高移動</button></span></div>' +
      '<div class="banks">' + (cards || '<div class="idle">この期間の引落はありません</div>') + '</div>' +
      '<p class="note">集計は確認日以降の引落だけです。土日・祝日・年末年始（12/31〜1/3）に当たる日は、項目ごとの設定（初期値は支出が後ろ、収入が前）でずらしています。締め日が休日の場合は、設定に合わせて締め日もずらします。</p></section>';
  }

  /** 何月分の引落か（変動費）。毎月同じ／先月〜3か月先 */
  function monthSelect(id, it) {
    const T = today(); let h = '<select id="' + id + '" data-f="month" aria-label="何月分の引落か">';
    const ms = [];
    for (let i = -1; i <= 3; i++) { const ym = C.addMonth(T.y, T.m, i); ms.push(ym.y + '-' + String(ym.m).padStart(2, '0')); }
    if (it.month && !ms.includes(it.month)) ms.unshift(it.month);
    for (const v of ms) {
      const [y, m] = v.split('-').map(Number);
      let when = '';
      if (it.day != null) { const dm = C.addMonth(y, m, it.nm || 0); const a = C.actual(it, dm.y, dm.m, false); when = '（' + a.m + '/' + a.d + '）'; }
      h += '<option value="' + v + '"' + (it.month === v ? ' selected' : '') + '>' + (y !== T.y ? y + '年' : '') + m + '月分' + when + '</option>';
    }
    return h + '</select>';
  }
  function daySelect(id, d, nm, allowNext) {
    let h = '<select id="' + id + '" aria-label="引落日">' + (allowNext ? '<optgroup label="その月">' : '');
    for (let i = 1; i <= 31; i++) h += '<option value="' + i + '"' + (!nm && d === i ? ' selected' : '') + '>' + i + '日</option>';
    h += '<option value="end"' + (!nm && d === 'end' ? ' selected' : '') + '>月末</option>';
    if (allowNext) h += '<option value="close"' + (d === 'close' ? ' selected' : '') + '>締め日</option>';
    if (allowNext) {
      h += '</optgroup><optgroup label="翌月（例：11月分を12月に引落）">';
      for (let i = 1; i <= 31; i++) h += '<option value="n' + i + '"' + (nm && d === i ? ' selected' : '') + '>翌' + i + '日</option>';
      h += '<option value="nend"' + (nm && d === 'end' ? ' selected' : '') + '>翌月末</option></optgroup>';
    }
    return h + '</select>';
  }
  /** 引落日の選択値 → { day, nm }（"n10" = 翌10日） */
  function parseDay(v) { if (v === 'close') return { day: 'close', nm: 0 }; const nm = String(v).charAt(0) === 'n' ? 1 : 0; const r = nm ? String(v).slice(1) : String(v); return { day: r === 'end' ? 'end' : Number(r), nm }; }
  function setDay(it, v) { const p = parseDay(v); it.day = p.day; if (p.nm) it.nm = 1; else delete it.nm; }
  function acctSelect(id, a) {
    const opts = state.accounts.slice(); if (a && !opts.includes(a)) opts.push(a);
    return '<select id="' + id + '" aria-label="引落口座">' + (a ? '' : '<option value="" selected>口座を選ぶ</option>') + opts.map(o => '<option' + (o === a ? ' selected' : '') + '>' + esc(o) + '</option>').join('') + '</select>';
  }

  function isoOf(dt) { return dt.y + '-' + String(dt.m).padStart(2, '0') + '-' + String(dt.d).padStart(2, '0'); }
  function dateLabel(iso) { const [y, m, d] = iso.split('-').map(Number); const t = { y, m, d }; return (y !== today().y ? y + '/' : '') + mdw(t); }
  function itemWhen(it) { return it.date ? dateLabel(it.date) : dayLabel(it.day); }
  function listHTML(kind, title, lead) {
    const T = today();
    if (kind === 'once') state.once = (state.once || []).slice().sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    const isPast = it => kind === 'once' && it.date < isoOf(T);
    const visible = state[kind].filter(x => !x.hidden && !isPast(x)), hiddenItems = state[kind].filter(x => x.hidden && !isPast(x));
    const pastItems = state[kind].filter(isPast);
    if (meta.reorder === kind) {
      return '<section id="sec-' + kind + '" aria-label="' + title + '">' + headHTML(title, '登録' + visible.length + '件', kind) +
        '<p class="sub" style="margin:-4px 0 10px">↑↓で順番を変えます。終わったら「完了」を押してください。</p>' +
        '<div class="list">' + orderRows(kind, visible.map(it => ({ key: it.id, label: it.name, sub: itemWhen(it) + '・' + (it.account || '口座なし') + '・' + (it.amount == null ? '未入力' : nf.format(it.amount) + '円') }))) + '</div></section>';
    }
    const rowOf = (it, kind) => {
      const ended = kind === 'fixed' && it.end && !C.activeIn(it, T.y, T.m);
      return '<div class="row' + (ended ? ' ended' : '') + '" data-kind="' + kind + '" data-id="' + esc(it.id) + '">' +
        '<div class="row-main"><span class="row-name">' + esc(it.name) + '</span>' +
        '<input class="amount' + (it.amount == null ? ' empty' : '') + '" inputmode="numeric" enterkeyhint="done" autocomplete="off" id="amt-' + esc(it.id) + '" data-f="amount" value="' + yenTxt(it.amount) + '" placeholder="未入力" aria-label="' + esc(it.name) + 'の金額">' +
        '<button type="button" class="calcbtn" data-act="calc" aria-label="' + esc(it.name) + 'を電卓で計算">' + CALC_ICON + '</button>' + '</div>' +
        '<div class="row-sub">' + (kind === 'once' ? '<span class="ikchip k-once">1回のみ</span><input class="text datein" type="date" id="date-' + esc(it.id) + '" data-f="date" value="' + esc(it.date) + '" aria-label="引落日">' : daySelect('day-' + esc(it.id), it.day, it.nm, true)) + (kind === 'variable' ? monthSelect('mon-' + esc(it.id), it) : '') + acctSelect('acc-' + esc(it.id), it.account) +
        '</div>' +
        ((it.memo || it.end) ? '<div class="memo">' + (it.end ? (ended ? '終了しました（' : '終了予定 ') + it.end.replace('-', '/') + (ended ? '）' : '') + (it.memo ? '　' : '') : '') + esc(it.memo) + '</div>' : '') +
        '<div class="row-acts"><button class="ghost small" data-act="edit">詳細（名前・休日・削除）</button><button class="ghost small" data-act="hide">非表示にする</button></div>' +
        '<div class="edit" hidden data-editor>' +
        '<label>項目名<input class="text" id="nm-' + esc(it.id) + '" data-f="name" value="' + esc(it.name) + '"></label>' +
        (kind === 'fixed' ? '<label>終了月（空欄なら毎月）<input class="text" type="month" id="end-' + esc(it.id) + '" data-f="end" value="' + esc(it.end || '') + '"></label>' : '') +
        '<label>引落日が休日のとき' + shiftSelect('shift-' + esc(it.id), it.shift || 'after') + '</label>' +
        '<label>メモ<input class="text" id="memo-' + esc(it.id) + '" data-f="memo" value="' + esc(it.memo) + '"></label>' +
        '<div class="btns"><button class="danger small" data-act="del">この項目を削除</button><button class="small" data-act="close">閉じる</button></div></div>' +
        '</div>';
    };
    // 変動費のページでは、1回のみの引落も同じ一覧に入れる
    const withOnce = kind === 'variable';
    const T0 = isoOf(T);
    const onceAll = withOnce ? (state.once || []).slice().sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0) : [];
    const onceVis = onceAll.filter(x => !x.hidden && x.date >= T0), onceHid = onceAll.filter(x => x.hidden && x.date >= T0);
    if (withOnce) pastItems.push(...onceAll.filter(x => x.date < T0));
    const rows = visible.map(it => rowOf(it, kind)).join('') + onceVis.map(it => rowOf(it, 'once')).join('');
    const hidAll = hiddenItems.map(it => [it, kind]).concat(onceHid.map(it => [it, 'once']));
    const hid = hidAll.length ? '<details class="hiddenbox"' + (meta['open-' + kind] ? ' open' : '') + ' data-kind="' + kind + '"><summary>非表示の項目 ' + hidAll.length + '件（計算に含みません）</summary>' +
      hidAll.map(([it, kind]) => '<div class="hrow" data-kind="' + kind + '" data-id="' + esc(it.id) + '"><span class="row-name">' + esc(it.name) + '<span class="sub">' + itemWhen(it) + '・' + esc(it.account || '口座なし') + '・' + (it.amount == null ? '未入力' : nf.format(it.amount) + '円') + '</span></span><button class="small" data-act="unhide">表示する</button></div>').join('') +
      '</details>' : '';
    const past = pastItems.length ? '<details class="hiddenbox"' + (meta['open-past'] ? ' open' : '') + ' data-kind="past"><summary>済み ' + pastItems.length + '件（日付が過ぎたもの）</summary>' +
      pastItems.slice().reverse().map(it => '<div class="hrow" data-kind="once" data-id="' + esc(it.id) + '"><span class="row-name">' + esc(it.name) + '<span class="sub">' + dateLabel(it.date) + '・' + esc(it.account || '口座なし') + '・' + (it.amount == null ? '未入力' : nf.format(it.amount) + '円') + '</span></span><button class="small danger" data-act="pastdel">削除</button></div>').join('') + '</details>' : '';
    if (kind === 'once') {
      const rowsOnce = visible.length ? rows : '<div class="emptyrow sub">予定はありません</div>';
      return '<section id="sec-once" aria-label="' + title + '" style="margin-top:28px">' + headHTML(title, '登録' + visible.length + '件', null, 'once') +
        '<p class="sub" style="margin:-4px 0 10px">' + lead + '</p>' +
        '<div class="list">' + rowsOnce + '<div class="add"><button class="ghost" data-act="add" data-kind="once">＋ 1回のみの引落を追加</button></div></div>' + hid + past + '</section>';
    }
    return '<section id="sec-' + kind + '" aria-label="' + title + '">' + headHTML(title, '登録' + (visible.length + onceVis.length) + '件', kind, kind) +
      '<p class="sub" style="margin:-4px 0 10px">' + lead + '</p>' + outSumHTML(kind) +
      '<div class="list">' + rows + '<div class="add"><button class="ghost" data-act="add" data-kind="' + kind + '">＋ ' + title + 'を追加</button></div></div>' + hid + (withOnce ? past : '') + '</section>';
  }

  function hiddenAcc() { return state.hiddenAccounts || (state.hiddenAccounts = []); }
  function exclSurplus() { return state.excludeSurplus || (state.excludeSurplus = []); }
  function hideBtn(isHidden, act) { return '<button class="small' + (isHidden ? ' primary' : '') + '" data-act="' + act + '">' + (isHidden ? '表示する' : '非表示') + '</button>'; }

  /* 見出し＋並び替えボタン */
  /** 支出ページ：固定費・変動費の合計（非表示・終了した項目は入れない。変動費は今入っている金額で） */
  function outSum(kind) {
    const T = today(); let sum = 0, n = 0, miss = 0;
    for (const it of state[kind] || []) {
      if (it.hidden || (kind === 'fixed' && it.end && !C.activeIn(it, T.y, T.m))) continue;
      if (it.amount == null) miss++; else { sum += Number(it.amount); n++; }
    }
    return { sum, n, miss };
  }
  function outSumHTML(kind) {
    const f = outSum('fixed'), v = outSum('variable'), me = kind === 'fixed' ? f : v;
    const missTxt = me.miss ? '<small>金額未入力 ' + me.miss + '件は入っていません</small>' : '';
    return '<div class="outsum"><div class="os-main"><span>' + (kind === 'fixed' ? '固定費' : '変動費') + 'の合計' + missTxt + '</span><b class="num">¥' + nf.format(me.sum) + '</b></div>' +
      '<div class="os-all"><span>固定費 ¥' + nf.format(f.sum) + ' ＋ 変動費 ¥' + nf.format(v.sum) + '</span><b class="num">合わせて ¥' + nf.format(f.sum + v.sum) + '</b></div>' +
      (kind === 'variable' ? '<p class="os-note">変動費は、いま入っている金額（各行の「○月分」）の合計です。1回のみの引落は入っていません</p>' : '<p class="os-note">終了した項目と非表示の項目は入っていません</p>') + '</div>';
  }
  function headHTML(title, note, group, addKind) {
    const on = meta.reorder === group;
    return '<div class="section-head"><h2>' + title + '</h2><span class="head-right"><span class="sub">' + note + '</span>' +
      (addKind && !on ? '<button class="small primary" data-act="add" data-kind="' + addKind + '">＋ 追加</button>' : '') +
      (group ? '<button class="small' + (on ? ' primary' : '') + '" data-reorder="' + group + '">' + (on ? '完了' : '並び替え') + '</button>' : '') + '</span></div>';
  }
  function orderRows(group, list) {
    return list.map((x, i) => '<div class="orow" data-group="' + group + '" data-key="' + esc(x.key) + '">' +
      '<span class="oname">' + esc(x.label) + (x.sub ? '<small>' + esc(x.sub) + '</small>' : '') + '</span>' +
      '<button class="small mv" data-mv="-1" aria-label="' + esc(x.label) + 'を上へ"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
      '<button class="small mv" data-mv="1" aria-label="' + esc(x.label) + 'を下へ"' + (i === list.length - 1 ? ' disabled' : '') + '>↓</button></div>').join('');
  }
  /** 隣の（表示されている）項目と入れ替える */
  function moveItem(group, key, dir) {
    let arr, keyOf, vis;
    if (group === 'accounts') { arr = state.accounts; keyOf = x => x; vis = arr.slice(); }
    else if (group === 'income') { arr = state.income; keyOf = x => x.id; vis = arr.slice(); }
    else { arr = state[group]; keyOf = x => x.id; vis = arr.filter(x => !x.hidden); }
    const i = vis.findIndex(x => keyOf(x) === key), j = i + dir;
    if (i < 0 || j < 0 || j >= vis.length) return;
    const ai = arr.indexOf(vis[i]), bi = arr.indexOf(vis[j]);
    [arr[ai], arr[bi]] = [arr[bi], arr[ai]];
    save();
    renderKeep();
    const row = main.querySelector('.orow[data-group="' + group + '"][data-key="' + CSS.escape(key) + '"]');
    if (row) { row.scrollIntoView({ block: 'nearest' }); const btn = row.querySelector('[data-mv="' + dir + '"]'); if (btn && !btn.disabled) btn.focus({ preventScroll: true }); }
  }

  const STABS = [['backup', '保存'], ['notify', '通知'], ['view', '表示']];
  const BTABS_BASE = [['bal', '残高'], ['acc', '口座の登録'], ['books', '帳簿・給料日']];
  function settingsHTML() {
    const TABS = STABS;
    const st = TABS.some(t => t[0] === meta.stab) ? meta.stab : TABS[0][0];
    return '<section id="sec-settings" aria-label="設定"><div class="section-head"><h2>設定</h2></div>' + segOf(TABS, st, 'stab') + '<div class="stab-body">' + settingsBody(st) + '</div></section>';
  }
  function segOf(TABS, st, key) {
    return '<div class="seg' + (key === 'btab' ? ' btabs' : '') + '" role="tablist">' + TABS.map(t => '<button role="tab" aria-selected="' + (t[0] === st) + '" class="' + (t[0] === st ? 'on' : '') + '" data-' + key + '="' + t[0] + '">' + t[1] + '</button>').join('') + '</div>';
  }
  /** 下のタブ「口座」：上の切り替え（残高｜口座の登録｜帳簿・給料日） */
  function accountPageHTML(r) {
    const BTABS = BTABS_BASE.map(t => t[0] === 'books' ? ['books', '帳簿・' + PW()] : t);
    const st = BTABS.some(t => t[0] === meta.btab) ? meta.btab : 'bal';
    const seg = segOf(BTABS, st, 'btab');
    if (st === 'bal') return seg + balancePageHTML(r);
    return seg + '<section id="sec-settings" aria-label="' + (st === 'acc' ? '口座の登録' : '帳簿・' + PW()) + '"><div class="stab-body">' + settingsBody(st) + '</div></section>';
  }
  /** 同じ作者のほかのアプリ（App Store のページを開くだけ。家計のデータは送らない） */
  const OTHER_APPS = [
    { name: 'フォトポケット', sub: '写真を分類・フォルダで整理', url: 'https://apps.apple.com/jp/app/photo-pocket/id6834633908', icon: 'oa-photopocket.png' }
  ];
  function otherAppsHTML() {
    if (!OTHER_APPS.length) return '';
    const icon = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 8"/></svg>';
    return '<div class="card form"><div class="shead">ほかのアプリ<span class="sub">同じ作者のアプリです（App Store が開きます）</span></div>' +
      OTHER_APPS.map(a => '<a class="otherapp" href="' + a.url + '" target="_blank" rel="noopener"><span class="oa-ic">' + (a.icon ? '<img src="' + a.icon + '" alt="" width="48" height="48">' : icon) + '</span><span class="oa-t"><b>' + esc(a.name) + '</b><small>' + esc(a.sub) + '</small></span><span class="oa-go" aria-hidden="true">›</span></a>').join('') + '</div>';
  }
  function settingsBody(st) {
    let body = '';
    if (st === 'out') body = outHTML();
    else if (st === 'in') body = inHTML();
    else if (st === 'acc') body = accHTML();
    else if (st === 'books') body = booksHTML();
    else if (st === 'view') body = viewHTML() + lockCardHTML() + '<div class="card form"><div class="shead">ご意見・ご要望<span class="sub">感想やほしい機能、不具合を運営に送れます</span></div><button data-act="feedback">ご意見・ご要望を送る</button></div>' + otherAppsHTML();
    else if (st === 'notify') body = notifyHTML();
    else body = backupHTML();
    const cs = C.closeSettings(state);
    const dayOpts = sel => { let o = ''; for (let i = 1; i <= 28; i++) o += '<option value="' + i + '"' + (i === sel ? ' selected' : '') + '>毎月' + i + '日</option>'; return o + '<option value="end"' + (sel === 'end' ? ' selected' : '') + '>毎月 月末</option>'; };
    const sh = (id, v) => shiftSelect(id, v, '休日のとき').replace(SHIFT_LABEL.after, '後ろ（翌営業日）').replace(SHIFT_LABEL.before, '前（前営業日）');
    const sOpts = sel => { let o = ''; for (let i = 1; i <= 31; i++) o += '<option value="' + i + '"' + (i === sel ? ' selected' : '') + '>毎月' + i + '日' + (i === 1 ? '（1日〜月末）' : '') + '</option>'; return o; };
    const T0 = today(), nc = C.nextClosing(T0, cs.d1), ns = C.addDays({ y: nc.y, m: nc.m, d: nc.d }, 1);
    const closeCard = '<div class="card form closecard" id="closecard"><div class="shead">' + (PW() === '月初' ? '期間の区切り（月初）<span class="sub">帳簿「' + esc(curBook() ? curBook().name : '') + '」の設定です。毎月1日〜月末で区切り、月末までの引落で不足と余りを判定します。収支も月ごとに区切ります</span>' : PW() + '（期間の始まり）<span class="sub">帳簿「' + esc(curBook() ? curBook().name : '') + '」の設定です。' + PW() + 'の前日が締め日になり、締め日までの引落で不足と余りを判定します。収支も' + PW() + 'から区切ります</span>') + '</div>' +
      '<div class="dl"><b>' + PW() + '</b><label>日付<select id="close-day">' + sOpts(cs.d1.start || 11) + '</select></label>' +
      '<div class="sshift"><span class="k">' + PW() + 'が土日・祝日のとき</span><input type="hidden" id="close-shift" value="' + cs.d1.shift + '"><div class="seg">' + [['before', '前の平日'], ['after', '後ろの平日'], ['none', 'ずらさない']].map(x => '<button type="button" data-sshift="' + x[0] + '" class="' + (cs.d1.shift === x[0] ? 'on' : '') + '" aria-pressed="' + (cs.d1.shift === x[0]) + '">' + x[1] + '</button>').join('') + '</div></div>' +
      '<span class="sub">次の締め日：' + md(nc) + '（' + C.WD[C.weekday(nc)] + '）／次の' + PW() + '：' + md(ns) + '（' + C.WD[C.weekday(ns)] + '）</span></div>' +
      (cs.d2
        ? (() => { const st2 = cs.d2.start || (cs.d2.day === 'end' ? 1 : Math.min(31, cs.d2.day + 1)); const nc2 = C.nextClosing(T0, cs.d2), ns2 = C.addDays({ y: nc2.y, m: nc2.m, d: nc2.d }, 1);
            return '<div class="dl"><div class="dlhead"><b>もう一つの' + PW() + '</b><button class="small danger" data-act="close2-off">外す</button></div>' +
              '<span class="sub">' + PW() + 'の前日がもう一つの締め日です。2つの締め日のうち、近いほうまでで不足と余りを判定します</span>' +
              '<label>日付<select id="close2-day">' + sOpts(st2) + '</select></label>' +
              '<div class="sshift"><span class="k">' + PW() + 'が土日・祝日のとき</span><input type="hidden" id="close2-shift" value="' + cs.d2.shift + '"><div class="seg">' + [['before', '前の平日'], ['after', '後ろの平日'], ['none', 'ずらさない']].map(x => '<button type="button" data-sshift2="' + x[0] + '" class="' + (cs.d2.shift === x[0] ? 'on' : '') + '" aria-pressed="' + (cs.d2.shift === x[0]) + '">' + x[1] + '</button>').join('') + '</div></div>' +
              '<span class="sub">次の締め日：' + md(nc2) + '（' + C.WD[C.weekday(nc2)] + '）／次の' + PW() + '：' + md(ns2) + '（' + C.WD[C.weekday(ns2)] + '）</span></div>'; })()
        : PW() === '月初' ? '' : '<div class="dl"><button class="small" data-act="close2-on">＋ もう一つの' + PW() + 'を追加</button><span class="sub">例：25日始まりのほかに、1日始まり（月末締め）の分も見ておきたいとき</span></div>') + '</div>';
    if (st === 'books') body = body + closeCard;
    return body;
  }

  function visibleAccounts() { return state.accounts.filter(a => !hiddenAcc().includes(a)); }

  function outHTML() {
    const kind = ['fixed', 'once'].includes(meta.qkind) ? meta.qkind : 'variable';
    const kname = { variable: '変動費', fixed: '固定費', once: '1回のみ' }[kind];
    const accs = visibleAccounts();
    const acc = accs.includes(keep.acc) ? keep.acc : accs.includes(meta.qacc) ? meta.qacc : '';
    const day = meta.qday === 'close' ? 'close' : meta.qday === 'end' || (Number(meta.qday) >= 1 && Number(meta.qday) <= 31) ? (meta.qday === 'end' ? 'end' : Number(meta.qday)) : 27;
    return '<div class="card form">' +
      '<div class="shead">支出を追加<span class="sub">追加した項目は「' + (kind === 'fixed' ? '固定費' : '変動費') + '」ページに表示され、すぐ計算に入ります' + (kind === 'once' ? '（1回のみは変動費ページの下）' : '') + '</span></div>' +
      '<div class="seg small-seg">' + [['variable', '変動費'], ['fixed', '固定費'], ['once', '1回のみ']].map(k => '<button class="' + (k[0] === kind ? 'on' : '') + '" data-qkind="' + k[0] + '">' + k[1] + '</button>').join('') + '</div>' +
      '<label>項目名<input class="text" id="qa-name" autocomplete="off" placeholder="例：クレジットカード"></label>' +
      '<label>金額（わからなければ空欄）<input class="amount wide" id="qa-amt" inputmode="numeric" enterkeyhint="done" autocomplete="off" placeholder="未入力"></label>' +
      '<div class="two"><label>引落日' + (kind === 'once' ? '<input class="text" type="date" id="qa-date" value="' + (meta.qdate || isoOf(today())) + '">' : daySelect('qa-day', day)) + '</label>' +
      '<label>引落口座<select id="qa-acc" aria-label="引落口座">' + (acc ? '' : '<option value="" selected>選ぶ</option>') + accs.map(a => '<option' + (a === acc ? ' selected' : '') + '>' + esc(a) + '</option>').join('') + '</select></label></div>' +
      '<label>引落日が休日のとき' + shiftSelect('qa-shift', validShift(meta.qshift, 'after')) + '</label>' +
      (kind === 'fixed' ? '<label>終了月（ローンなど。なければ空欄）<input class="text" type="month" id="qa-end"></label>' : '') +
      '<button class="primary" data-act="qadd">' + (kind === 'once' ? '1回のみの引落として追加' : kname + 'に追加') + '</button>' +
      (meta.qlast ? '<p class="note" id="qa-last">追加しました：' + esc(meta.qlast) + '</p>' : '') +
      '</div>';
  }

  const INKIND = { monthly: '毎月', months: '年に数回', once: '1回だけ（臨時）' };
  const incKind = i => i.date ? 'once' : (Array.isArray(i.months) && i.months.length ? 'months' : 'monthly');
  function monthsPick(id, sel) {
    return '<div class="mpick" id="' + id + '" role="group" aria-label="入金がある月">' + [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(m => '<button type="button" class="chip' + (sel.includes(m) ? ' on' : '') + '" data-m="' + m + '" aria-pressed="' + sel.includes(m) + '">' + m + '月</button>').join('') + '</div>';
  }
  /** 収入を追加するシート（毎月・年に数回・1回だけを選べる） */
  function openIncAddSheet(kind, keep) {
    kind = ['monthly', 'months', 'once'].includes(kind) ? kind : 'monthly';
    keep = keep || {}; meta.incNewKind = kind; saveMeta();
    const T = today(); const m = $('#modal');
    m.innerHTML = '<div class="sheet form xsheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">収入を追加</h2>' +
      '<div class="seg askind" role="tablist" aria-label="収入の種類">' + ['monthly', 'months', 'once'].map(k => '<button type="button" role="tab" data-iakind="' + k + '" class="' + (k === kind ? 'on' : '') + '" aria-selected="' + (k === kind) + '">' + { monthly: '毎月', months: '年に数回', once: '1回のみ' }[k] + '</button>').join('') + '</div>' +
      '<p class="sub askhint" style="margin:0">' + { monthly: '毎月入るもの（給料・年金など）', months: '決まった月だけ入るもの（ボーナス・児童手当など）', once: '1回だけ入るもの（お祝い・還付金など）' }[kind] + '</p>' +
      '<label>名前<input class="text" id="ia-name" autocomplete="off" placeholder="' + (kind === 'monthly' ? '例：給料' : kind === 'months' ? '例：ボーナス' : '例：お祝い・還付金') + '" value="' + esc(keep.name || '') + '"></label>' +
      '<label>金額（わからなければ空欄）<input class="amount wide" id="ia-amt" inputmode="numeric" enterkeyhint="done" autocomplete="off" placeholder="未入力" value="' + esc(keep.amt || '') + '"></label>' +
      (kind === 'once' ? '<label>入金日<input type="date" class="text" id="ia-date" value="' + isoOf(T) + '"></label>'
        : (kind === 'months' ? '<div class="flabel">入金がある月（複数選べます）</div>' + monthsPick('ia-months', [6, 12]) : '') + '<label>入金日' + daySelect('ia-day', kind === 'months' ? 10 : 25) + '</label>') +
      (kind === 'once' ? '' : '<div class="flabel">金額の種類</div><input type="hidden" id="ia-vary" value="0"><div class="seg" id="ia-varyseg">' + [['0', '固定（毎月同じ）'], ['1', '変動（月で変わる）']].map(x => '<button type="button" data-ivary="' + x[0] + '" class="' + (x[0] === '0' ? 'on' : '') + '">' + x[1] + '</button>').join('') + '</div>' +
        '<label id="ia-for-wrap" hidden>何月分の金額か<select id="ia-for">' + monthOpts(forYm(isoToday(), 0)) + '</select></label>') +
      '<label>入金口座<select id="ia-acc"><option value="">選ばない（残高に足さない）</option>' + visibleAccounts().map(a => '<option' + (a === meta.qincacc ? ' selected' : '') + '>' + esc(a) + '</option>').join('') + '</select></label>' +
      '<label>入金日が休日のとき' + shiftSelect('ia-shift', 'before') + '</label>' +
      '<p class="note" id="ia-last" style="margin:0"></p>' +
      '<div class="btnrow"><button id="mCancel">閉じる</button><button id="ia-more">追加して続ける</button><button id="mOk" class="primary">追加</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    m.querySelectorAll('[data-iakind]').forEach(b => b.addEventListener('click', () => { if (b.dataset.iakind !== kind) openIncAddSheet(b.dataset.iakind, { name: $('#ia-name').value, amt: $('#ia-amt').value }); }));
    m.querySelectorAll('#ia-months [data-m]').forEach(b => b.addEventListener('click', () => { const on = !b.classList.contains('on'); b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); }));
    const amt = $('#ia-amt');
    amt.addEventListener('blur', () => { const v = parseAmount(amt.value); if (!Number.isNaN(v)) amt.value = yenTxt(v); });
    let added = null;
    const add = () => {
      const n = $('#ia-name').value.trim(); const v = parseAmount(amt.value);
      if (!n) { toast('名前を入力してください'); $('#ia-name').focus(); return false; }
      if (Number.isNaN(v)) { toast('金額は数字で入力してください'); amt.focus(); return false; }
      const it = { id: uid('i'), name: n, day: 25, amount: v, hidden: false, shift: validShift($('#ia-shift').value, 'before'), account: $('#ia-acc').value || '', vary: !!($('#ia-vary') && $('#ia-vary').value === '1'), forOff: 0, month: $('#ia-vary') && $('#ia-vary').value === '1' && $('#ia-for') ? $('#ia-for').value : null };
      meta.qincacc = it.account; saveMeta();
      if (kind === 'once') { const dt = $('#ia-date').value; if (!/^\d{4}-\d{2}-\d{2}$/.test(dt)) { toast('入金日を選んでください'); return false; } it.date = dt; it.day = Number(dt.slice(8)); }
      else { const dv = $('#ia-day').value; it.day = dv === 'end' ? 'end' : Number(dv); }
      if (kind === 'months') { const ms = [...m.querySelectorAll('#ia-months .chip.on')].map(b => Number(b.dataset.m)); if (!ms.length) { toast('入金がある月を選んでください'); return false; } it.months = ms; }
      state.income.push(it); save(); added = it.id;
      toast('「' + n + '」を収入（' + { monthly: '毎月', months: '年に数回', once: '1回のみ' }[kind] + '）に追加しました');
      return true;
    };
    $('#mOk').onclick = () => {
      if (!add()) return; close();
      if (meta.page !== 'income') { meta.page = 'income'; saveMeta(); renderAll(); } else renderKeep();
      const row = main.querySelector('[data-inc-id="' + added + '"]');
      if (row) { row.scrollIntoView({ block: 'center' }); row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 1600); }
    };
    m.querySelectorAll('[data-ivary]').forEach(b => b.onclick = () => { $('#ia-vary').value = b.dataset.ivary; m.querySelectorAll('[data-ivary]').forEach(x => x.classList.toggle('on', x === b)); $('#ia-for-wrap').hidden = b.dataset.ivary !== '1'; });
    $('#ia-more').onclick = () => { if (!add()) return; $('#ia-last').textContent = '追加しました：' + $('#ia-name').value.trim(); $('#ia-name').value = ''; amt.value = ''; $('#ia-name').focus(); renderKeep(); };
    $('#ia-name').focus();
  }
  function incWhen(i) {
    const k = incKind(i);
    if (k === 'once') { const o = isoToObj(i.date); return o.y + '/' + o.m + '/' + o.d; }
    if (k === 'months') return i.months.join('・') + '月の' + dayLabel(i.day);
    return '毎月' + dayLabel(i.day);
  }
  /** 変動の収入：入金日の月から何か月前の分か（0=当月分） */
  const FOR_L = ['その月の分（当月分）', '前の月の分（前月分）', '2か月前の分（前々月分）'];
  function forYm(dateIso, off) { const [y, m] = dateIso.split('-').map(Number); const t = (y * 12 + (m - 1)) - (off || 0); return Math.floor(t / 12) + '-' + String(t % 12 + 1).padStart(2, '0'); }
  const forLab = ym => ym ? Number(ym.slice(5, 7)) + '月分' : '';
  /** 変動の収入：次の入金が何月分か（登録した月。なければ入金日の月） */
  function incMonth(i) {
    if (/^\d{4}-\d{2}$/.test(i.month || '')) return i.month;
    const os = C.occurrencesIn(i, today(), C.addDays(today(), 400), true); const d = os.length ? isoOf(os[0]) : isoToday();
    return forYm(d, i.forOff || 0);
  }
  const nextYm = ym => forYm(ym + '-01', -1);
  function monthOpts(sel) { const base = forYm(isoToday(), 0); const list = [3, 2, 1, 0, -1, -2].map(k => forYm(base + '-01', k)); if (!list.includes(sel)) list.push(sel);
    return list.sort().map(ym => '<option value="' + ym + '"' + (ym === sel ? ' selected' : '') + '>' + (ym.slice(0, 4) !== base.slice(0, 4) ? ym.slice(0, 4) + '年' : '') + forLab(ym) + '</option>').join(''); }
  /** 変動の収入で、入金日が来たのにまだ見込みのままの記録 */
  function latestEst(i) {
    if (!i.vary) return null; const tI = isoToday();
    const os = C.occurrencesIn(i, C.addDays(today(), -70), today(), true); if (!os.length) return null;
    const last = isoOf(os[os.length - 1]); // いちばん最近の入金日の分だけ
    return (state.incHistory || []).find(h => h.src === i.id && h.est && h.date === last && h.date <= tI) || null;
  }
  function inHTML() {
    const lead = '毎月の収入のほか、ボーナスのように年に何回かの収入や、1回だけの臨時収入も登録できます。入金口座を選んだ収入は、入金日に口座残高へ足します。金額が月によって変わる収入（変動）は、何月分かを選んで金額を入れ「登録」を押します。';
    const visible = state.income.filter(i => !i.hidden), hiddenItems = state.income.filter(i => i.hidden);
    if (meta.reorder === 'income') return '<section id="sec-income" aria-label="収入">' + headHTML('収入', '登録' + visible.length + '件', 'income') +
      '<p class="sub" style="margin:-4px 0 10px">↑↓で順番を変えます。終わったら「完了」を押してください。</p>' +
      '<div class="list">' + orderRows('income', state.income.map(i => ({ key: i.id, label: i.name, sub: INKIND[incKind(i)] + '・' + incWhen(i) + (i.hidden ? '・非表示' : '') + '・' + (i.amount == null ? '未入力' : nf.format(i.amount) + '円') }))) + '</div></section>';
    const KL = { monthly: '毎月', months: '年に数回', once: '1回のみ' };
    const rows = visible.map(i => { const k = incKind(i), id = esc(i.id);
      return '<div class="row irow2" data-inc-id="' + id + '">' +
        '<div class="row-main"><span class="row-name">' + esc(i.name) + '</span>' +
        '<input class="amount' + (i.amount == null ? ' empty' : '') + '" inputmode="numeric" enterkeyhint="done" autocomplete="off" id="incamt-' + id + '" data-inc="' + id + '" value="' + yenTxt(i.amount) + '" placeholder="未入力" aria-label="' + esc(i.name) + 'の金額">' +
          '<button type="button" class="calcbtn" data-act="inccalc" aria-label="' + esc(i.name) + 'を電卓で計算">' + CALC_ICON + '</button></div>' +
        // 年金（2か月に1回）を1か月分にする
        (!i.bi && k !== 'once' && (PW() === '年金の日' || /年金/.test(i.name)) ? '<div class="inc-half"><button type="button" class="small" data-act="incbi-on">2か月に1回まとめて入る（年金など）にする</button></div>' : '') +
        (i.bi ? '<div class="inc-acc sub">2か月に1回まとめて入る収入です。届いた金額をそのまま入れてください。収支では入金月と翌月に' + (i.amount != null ? ' ¥' + nf.format(Math.round(i.amount / 2)) : '半分') + ' ずつ数えます</div>' : '') +
        '<div class="row-sub"><span class="ikchip k-' + k + '">' + KL[k] + '</span>' + (i.vary ? '<span class="ikchip est">変動</span>' : '') + (i.bi ? '<span class="ikchip est">2か月ごと</span>' : '') +
        (k === 'once' ? '<input class="text datein" type="date" id="incdate-' + id + '" value="' + esc(i.date) + '" aria-label="入金日">'
          : (k === 'months' ? '<span class="imons">' + i.months.join('・') + '月</span>' : '') + daySelect('incday-' + id, i.day)) + '</div>' +
        (i.account ? '<div class="inc-acc sub">入金口座：' + esc(i.account) + '（入金日に残高へ足します）</div>' : '') +
        (i.vary ? '<div class="increg"><select data-incmonth aria-label="何月分か">' + monthOpts(incMonth(i)) + '</select><span class="sub">の金額として</span><button class="primary small" data-act="increg">登録</button></div>' : '') +
        '<div class="row-acts"><button class="ghost small" data-act="incedit">詳細（名前・口座・休日・削除）</button><button class="ghost small" data-act="inchide">非表示にする</button></div>' +
        '<div class="edit" hidden data-ieditor>' +
        '<label>名前<input class="text" id="incname-' + id + '" value="' + esc(i.name) + '"></label>' +
        (k === 'once' ? '' : '<label>金額<select id="incvary-' + id + '"><option value="0"' + (i.vary ? '' : ' selected') + '>固定（毎月同じ）</option><option value="1"' + (i.vary ? ' selected' : '') + '>変動（月によって変わる）</option></select></label>' +
          '') +
        (k === 'once' ? '' : '<label>入金のしかた<select id="incbi-' + id + '"><option value="0"' + (i.bi ? '' : ' selected') + '>ふつう</option><option value="1"' + (i.bi ? ' selected' : '') + '>2か月に1回まとめて入る（年金など）</option></select></label>') +
        '<label>入金口座<select id="incacc-' + id + '"><option value="">選ばない（残高に足さない）</option>' + visibleAccounts().concat(i.account && !visibleAccounts().includes(i.account) ? [i.account] : []).map(a => '<option' + (a === i.account ? ' selected' : '') + '>' + esc(a) + '</option>').join('') + '</select></label>' +
        (k === 'months' ? '<div class="flabel">入金がある月（複数選べます）</div>' + monthsPick('incmon-' + id, i.months) : '') +
        '<label>入金日が休日のとき' + shiftSelect('incshift-' + id, i.shift || 'before') + '</label>' +
        '<div class="btns"><button class="danger small" data-act="incdel">この収入を削除</button><button class="small" data-act="incclose">閉じる</button></div></div></div>'; }).join('');
    const hid = hiddenItems.length ? '<details class="hiddenbox"' + (meta['open-income'] ? ' open' : '') + ' data-kind="income"><summary>非表示の収入 ' + hiddenItems.length + '件（計算に含みません）</summary>' +
      hiddenItems.map(i => '<div class="hrow" data-inc-h="' + esc(i.id) + '"><span class="row-name">' + esc(i.name) + '<span class="sub">' + KL[incKind(i)] + '・' + esc(incWhen(i)) + '・' + (i.amount == null ? '未入力' : nf.format(i.amount) + '円') + '</span></span><button class="small" data-act="incunhide">表示する</button></div>').join('') + '</details>' : '';
    return '<section id="sec-income" aria-label="収入">' + headHTML('収入', '登録' + visible.length + '件', 'income', 'income') +
      '<p class="sub" style="margin:-4px 0 10px">' + lead + '</p>' +
      '<div class="list">' + (rows || '<div class="emptyrow sub">収入はまだありません</div>') + '<div class="add"><button class="ghost" data-act="incadd-open">＋ 収入を追加</button></div></div>' + hid + '</section>';
  }

  function grpForm(g, pre) { return '<label>グループの名前<input class="text" id="' + pre + 'name" value="' + esc(g ? g.name : '') + '" placeholder="例：楽天 夫婦" autocomplete="off"></label>' +
      '<div class="flabel">入れる口座</div><div class="grow-accs">' + state.accounts.map(a => '<label class="check"><input type="checkbox" data-' + pre + 'acc="' + esc(a) + '"' + (g && g.accounts.includes(a) ? ' checked' : '') + '>' + esc(a) + '</label>').join('') + '</div>'; }
  function accHTML() {
    const on = meta.reorder === 'accounts';
    const used = name => allItems().filter(x => x.account === name).length;
    const list = on ? orderRows('accounts', state.accounts.map(a => ({ key: a, label: a, sub: used(a) + '件' + (hiddenAcc().includes(a) ? '・非表示' : '') }))) :
      state.accounts.map((a, i) => '<div class="srow' + (hiddenAcc().includes(a) ? ' is-hidden' : '') + '" data-acc-i="' + i + '">' +
        '<input class="text" id="accname-' + i + '" value="' + esc(a) + '" aria-label="口座名">' +
        '<span class="sub nowrap">' + used(a) + '件</span></div>' +
        '<div class="srow sub-row' + (hiddenAcc().includes(a) ? ' is-hidden' : '') + '" data-acc-j="' + i + '">' +
        '<label class="check"><input type="checkbox" data-act="accsurplus"' + (exclSurplus().includes(a) ? '' : ' checked') + '>合計に含める（合計残高・余りの合計）</label>' +
        hideBtn(hiddenAcc().includes(a), 'acchide') +
        '<button class="danger small" data-act="accdel">削除</button></div>').join('');
    const autoSw = '<div class="card form autodeduct"><label class="switchrow"><span><b>引落日になったら残高から引く</b><small>引落日の当日は、「引落」タブの一番上の「完了」を押すと残高から引きます。押さなかった分は、翌日アプリを開いたときに自動で引きます。残高が足りない口座と、引落日以降に残高を入れ直した口座は引きません</small></span><input type="checkbox" id="autoDeduct" role="switch"' + (state.autoDeduct !== false ? ' checked' : '') + '></label></div>';
    const grpCard = on ? '' : '<div class="card form grpset"><div class="shead">口座のグループ<span class="sub">いくつかの口座の必要額と残高合計をまとめて見られます（例：楽天の夫婦口座）。口座残高の画面に出ます</span></div>' +
      ((state.accGroups || []).length ? '<div class="grplist">' + state.accGroups.map(g => '<div class="grpitem" data-grp="' + esc(g.id) + '"><div class="gi-main"><b>' + esc(g.name) + '</b><span class="sub">' + (g.accounts.length ? g.accounts.map(esc).join('・') : '口座なし') + '</span></div>' +
        '<button class="small" data-act="grpedit">編集</button><button class="small danger" data-act="grpdel">削除</button></div>').join('') + '</div>' : '') +
      '<div class="grpnew"><div class="gn-h">新しいグループ</div>' + grpForm(null, 'gn') + '<button class="primary" data-act="grpadd">登録</button></div></div>';
    return '<div class="card">' + '<div class="pad">' + headHTML('口座', state.accounts.length + '口座', 'accounts') +
      '<p class="sub" style="margin:0">引落ページは引落の近い口座から並びます。同じ日の口座は、ここでの並び順になります。名前を変えると、その口座の引落もまとめて変わります。</p></div>' +
      list + (on ? '' : '<div class="srow add-row"><input class="text" id="accnew" placeholder="新しい口座名" aria-label="新しい口座名"><button class="small" data-act="accadd">追加</button></div>') + '</div>' + (on ? '' : autoSw) + grpCard;
  }

  function booksHTML() {
    const rows = books.list.map(b => '<div class="srow" data-book-id="' + esc(b.id) + '">' +
      '<input class="text" id="bookname-' + esc(b.id) + '" value="' + esc(b.name) + '" aria-label="帳簿の名前">' +
      (b.id === books.current ? '<span class="pill ok">表示中</span>' : '<button class="small" data-act="book-open">開く</button>') +
      (books.list.length > 1 ? '<button class="danger small" data-act="book-del">削除</button>' : '') + '</div>').join('');
    return '<div class="card"><div class="pad"><div class="section-head"><h2>帳簿</h2><span class="sub">' + books.list.length + '冊</span></div>' +
      '<p class="sub" style="margin:0">人ごとに別の帳簿で管理できます。口座・支出・収入・残高・期限は帳簿ごとに別々です。画面上の名前をタップすると切り替わります。</p></div>' +
      rows +
      '<div class="srow add-row"><input class="text" id="booknew" placeholder="新しい帳簿の名前（例：母）" aria-label="新しい帳簿の名前"><button class="small" data-act="book-add-do">' + (books && books.list && books.list.length >= 1 ? proMark() : '') + '追加</button></div></div>';
  }
  function addBook(name) {
    ensureBooks();
    if (books.list.length >= 1 && needPro('帳簿の追加')) return false;
    if (books.list.some(b => b.name === name)) { toast('同じ名前の帳簿があります'); return false; }
    save(); // 今の帳簿を確実に保存
    const id = uid('b');
    books.list.push({ id, name });
    try { localStorage.setItem(dataKey(id), JSON.stringify(emptyState())); } catch (e) { /* 開いた時に空で作る */ }
    saveBooks(); switchBook(id); return true;
  }

  /** 表示モード（ライト・ダーク・自動） */
  const COLORS = [['blue', 'ブルー'], ['pink', 'ピンク'], ['green', 'グリーン'], ['purple', 'パープル'], ['orange', 'オレンジ']];
  const icon = { supported: false, name: 'blue' };
  async function refreshIcon() {
    if (!(N.isNative && N.iconGet)) return;
    const r = await N.iconGet(); icon.supported = !!r.supported; icon.name = r.name || 'blue';
    syncIcon();
    if (meta.page === 'settings' && meta.stab === 'view') renderKeep();
  }
  /** ホーム画面のアイコンをアプリの色にそろえる（アプリ版・プレミアム） */
  async function syncIcon() {
    if (!(N.isNative && N.iconSet && icon.supported) || meta.iconSync === false) return;
    const want = proActive() ? colorOf() : 'blue';
    if (want === icon.name) return;
    if (await N.iconSet(want)) icon.name = want;
  }
  function colorOf() { return COLORS.some(c => c[0] === meta.color) ? meta.color : 'blue'; }
  function colorHTML() {
    const can = proActive(); const cur = can ? colorOf() : 'blue';
    return '<div class="card form colorcard"><div class="shead">アプリの色<span class="sub">全部の帳簿で共通の設定です</span></div>' +
      proHTML('アプリの色の変更') +
      '<div class="colorpick" role="radiogroup" aria-label="アプリの色">' + COLORS.map(c => '<button role="radio" aria-checked="' + (c[0] === cur) + '" class="cpick c-' + c[0] + (c[0] === cur ? ' on' : '') + '" data-color="' + c[0] + '"' + (can || c[0] === 'blue' ? '' : ' disabled') + '><img src="icon-' + c[0] + '-180.png" alt="" width="48" height="48"><b>' + c[1] + '</b></button>').join('') + '</div>' +
      (N.isNative && icon.supported ? '<label class="switchrow"><span><b>ホーム画面のアイコンも同じ色にする</b><small>色を変えると、iPhoneが「アイコンを変更しました」と表示します</small></span><input type="checkbox" id="iconSync" role="switch"' + (meta.iconSync !== false ? ' checked' : '') + (can ? '' : ' disabled') + '></label>'
        : N.isNative ? '' : (can ? '<div class="iconhow"><b>ホーム画面のアイコンも同じ色にするには</b><ol><li>念のため「設定 → 保存」でバックアップを保存する</li><li>この画面を<b>Safari</b>で開いて、同じ色を選ぶ</li><li>共有ボタン →「ホーム画面に追加」</li><li>前のアイコンはホーム画面から削除（「アプリを削除」は選ばない）</li></ol><small>Webアプリ版は、ホーム画面に追加したときのアイコンのまま変わらないため、追加し直す必要があります。</small></div>' : '<p class="sub" style="margin:0">アプリ版では、ホーム画面のアイコンも同じ色に変わります。</p>')) + '</div>';
  }
  function viewHTML() {
    const t = themeOf();
    const desc = { light: '明るい表示（標準）', dark: '暗い表示。夜や暗い場所で見やすい', auto: 'iPhoneの設定（ライト／ダーク）に合わせて切り替え' };
    return '<div class="card form"><div class="shead">表示モード<span class="sub">全部の帳簿で共通の設定です</span></div>' +
      '<div class="modepick" role="radiogroup" aria-label="表示モード">' + THEMES.map(x => '<button role="radio" aria-checked="' + (x[0] === t) + '" class="mode m-' + x[0] + (x[0] === t ? ' on' : '') + '" data-mode="' + x[0] + '"><span class="sw"></span><b>' + { light: 'ライトモード', dark: 'ダークモード', auto: '自動' }[x[0]] + '</b><small>' + desc[x[0]] + '</small></button>').join('') + '</div></div>' + colorHTML();
  }

  /* ---------- 引落前のお知らせ（iPhoneアプリ版の通知。端末の中だけで予約し、外部には送らない） ---------- */
  const NDAYS = [[0, '当日'], [1, '前日'], [2, '2日前'], [3, '3日前'], [7, '1週間前']];
  function notifyCfg() {
    const n = meta.notify || {};
    return { on: !!n.on, days: Array.isArray(n.days) && n.days.length ? n.days : [1], hour: Number.isInteger(n.hour) ? n.hour : 8, amount: !!n.amount };
  }
  /** 実際に使う設定。無料では「前日の8時・金額なし・今の帳簿だけ」。日・時刻・金額の設定はプレミアム */
  function notifyEff(c) { return pro.owned ? c : { on: c.on, days: [1], hour: 8, amount: false, free: true }; }
  /** プレミアム（買い切り）。購入の状態はiPhoneのApp Store（StoreKit）にだけ問い合わせる */
  const pro = { owned: false, checked: false, available: false, price: '', busy: false };
  function proHTML(what) {
    if (!N.isNative && proActive()) return what === '引落前のお知らせ' ? '' : '<p class="proline ok">✓ プレミアムをご利用中です（Webアプリ版）。</p>';
    if (!(N.isNative && N.proStatus)) return '<p class="note"><span class="probadge">プレミアム</span> ' + esc(what) + 'は、<b>iPhoneアプリ版（App Store）のプレミアム</b>で使えます。' + (what === '引落前のお知らせ' ? '' : '<button class="linkbtn" data-act="owner-code">コードをお持ちの方</button>') + '</p>';
    if (pro.owned) return '<p class="proline ok">✓ プレミアムをご利用中です。ありがとうございます。</p>';
    return '<div class="procard"><div class="protitle"><span class="probadge">プレミアム</span>' + esc(what) + 'はプレミアムの機能です</div>' +
      '<p class="sub">一度購入すれば、ずっと使えます（買い切り・月額料金なし）。プレミアムでは「お知らせの細かい設定（当日・2日前・時刻・金額）」「アプリの色・アイコン」「帳簿の追加（家族の分など）」「過去の収支」「支出の内訳グラフ」「レシートの読み取り」「CSVの書き出し」「まとめて反映」が使えます。同じApple IDなら機種変更しても使えます。</p>' +
      '<div class="btnrow"><button class="primary" data-act="pro-buy"' + (pro.busy || (pro.checked && !pro.available) ? ' disabled' : '') + '>' + (pro.busy ? '処理中…' : pro.price ? pro.price + 'で購入する' : pro.checked ? '現在購入できません' : '確認中…') + '</button>' +
      '<button data-act="pro-restore"' + (pro.busy ? ' disabled' : '') + '>購入を復元</button></div></div>';
  }
  const proMark = () => proActive() ? '' : '<span class="probadge sm">プレミアム</span>';
  /** プレミアムでないときは案内を出して true を返す */
  function needPro(what) { if (proActive()) return false; openProSheet(what); return true; }
  /** プレミアムの案内（購入・復元・コード入力）をシートで出す */
  function openProSheet(what) {
    const m = $('#modal');
    const draw = () => {
      m.innerHTML = '<div class="sheet form prosheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt"><span class="probadge">プレミアム</span> ' + esc(what) + '</h2>' +
        proHTML(what) + (N.isNative && N.proStatus ? '' : '<p class="sub" style="margin:0">プレミアムでできること：お知らせの細かい設定（当日・2日前・時刻・金額）、アプリの色・アイコン、帳簿の追加（家族の分など）、過去の収支、支出の内訳グラフ、レシートの読み取り、CSVの書き出し、まとめて反映</p>') +
        '<div class="btnrow"><button id="mCancel">閉じる</button></div></div>';
      m.hidden = false;
      $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
      const buy = m.querySelector('[data-act="pro-buy"]');
      if (buy) buy.addEventListener('click', async () => {
        pro.busy = true; draw();
        const r = await N.proPurchase(); pro.busy = false;
        if (r.owned) { pro.owned = true; toast('プレミアムを購入しました。ありがとうございます'); }
        else if (r.reason === 'pending') toast('購入の承認待ちです（ファミリー共有の承認など）');
        else if (r.reason === 'notfound') toast('現在購入できません。時間をおいてお試しください');
        else if (r.reason && r.reason !== 'cancelled') toast('購入できませんでした');
        cachePro(); applyTheme(); applyNotify();
        if (pro.owned) { close(); renderKeep(); } else draw();
      });
      const rs = m.querySelector('[data-act="pro-restore"]');
      if (rs) rs.addEventListener('click', async () => {
        pro.busy = true; draw();
        const r = await N.proRestore(); pro.busy = false; pro.owned = !!r.owned;
        toast(r.owned ? '購入を復元しました' : 'このApple IDでの購入は見つかりませんでした');
        cachePro(); applyTheme(); applyNotify();
        if (pro.owned) { close(); renderKeep(); } else draw();
      });
      const oc = m.querySelector('[data-act="owner-code"]'); if (oc) oc.addEventListener('click', () => { close(); openOwnerCode(); });
    };
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    draw();
  }
  /** 起動直後に色がちらつかないよう、確認できた購入状態を覚えておく（確認のたびに上書き） */
  function cachePro() { meta.proSeen = !!pro.owned; saveMeta(); }
  function proActive() {
    if (window.__NAVI_PREVIEW__ === true) return true; // 確認版だけはプレミアムの見た目を試せる
    if (!N.isNative && UNLOCK_HASHES.includes(meta.ownerUnlock)) return true; // Webアプリ版：持ち主のコードで使える（アプリ版はApp Storeの購入だけ）
    return pro.checked ? pro.owned : !!(N.isNative && meta.proSeen);
  }
  const FRIEND_HASH = 'fd6d5b742c8b859655ff74d1255bb4da09c1c000a29eee9171390bc571b94428'; // 知り合い用（消すと、このコードで開放した人はブルーに戻る）
  const OWNER_HASH = '129f4958b98e9c1516e4ac62c01dc1e60b036c3a286dd02fb3b9230e919f671a';
  const UNLOCK_HASHES = [OWNER_HASH, FRIEND_HASH];
  async function checkOwnerCode(code) {
    try {
      const norm = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(.{4})(?=.)/g, '$1-');
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('hikiotoshi-navi:' + norm));
      const hx = [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
      return UNLOCK_HASHES.includes(hx) ? hx : false;
    } catch (e) { return false; }
  }
  function openOwnerCode() {
    const m = $('#modal');
    m.innerHTML = '<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">プレミアムのコード</h2><p class="sub">お持ちのコードを入れると、このiPhoneのWebアプリ版でプレミアムの見た目（アプリの色）が使えます。</p>' +
      '<input class="text" id="ocIn" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX" aria-label="コード">' +
      '<div class="btnrow"><button id="mCancel">やめる</button><button id="mOk" class="primary">使う</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    $('#mOk').onclick = async () => {
      const hx = await checkOwnerCode($('#ocIn').value);
      if (hx) { meta.ownerUnlock = hx; saveMeta(); close(); applyTheme(); renderKeep(); toast('プレミアムが使えるようになりました'); }
      else toast('コードが違います');
    };
    setTimeout(() => { const i = $('#ocIn'); if (i) i.focus(); }, 50);
  }
  async function refreshPro() {
    if (!(N.isNative && N.proStatus)) return;
    const r = await N.proStatus();
    pro.owned = !!r.owned; pro.available = !!r.available; pro.price = r.price || ''; pro.checked = true;
    cachePro(); applyTheme(); syncIcon();
    if (meta.page === 'settings' && (meta.stab === 'notify' || meta.stab === 'view')) renderKeep();
    applyNotify();
  }
  function notifyHTML() {
    const raw = notifyCfg(); const can = !!(N.isNative && N.notifySchedule);
    const free = can && !pro.owned; const c = can ? notifyEff(raw) : raw; const lk = free ? ' disabled' : '';
    const hours = []; for (let h = 5; h <= 22; h++) hours.push(h);
    return '<div class="card form notifycard"><div class="shead">引落前のお知らせ<span class="sub">' + (free ? '無料で使えます' : '全部の帳簿の引き落としが対象です') + '</span></div>' +
      (can ? '' : proHTML('引落前のお知らせ')) + (N.isNative ? '' : '<p class="sub" style="margin:0">Webアプリ版では、外部のサーバーを使わずに通知を出すことができないため、通知は届きません。</p>') +
      (free ? '<p class="sub" style="margin:0">無料では、引落日の<b>前日の8:00</b>に、口座と項目の名前をお知らせします（金額は出しません）。当日・2日前などのタイミング、時刻、金額の表示、家族の帳簿の分は、プレミアムで選べます。</p>' : '') +
      '<label class="switchrow"><span><b>お知らせする</b><small>引落日が近づくと、iPhoneの通知でお知らせします</small></span><input type="checkbox" id="nfOn" role="switch"' + (c.on && can ? ' checked' : '') + (can ? '' : ' disabled') + '></label>' +
      '<div class="nfopts"' + (c.on && can ? '' : ' aria-disabled="true"') + '>' +
      '<div class="flabel">いつお知らせするか（複数選べます）' + (free ? proMark() : '') + '</div><div class="chips" role="group" aria-label="お知らせする日">' +
      NDAYS.map(d => '<button class="chip' + (c.days.includes(d[0]) ? ' on' : '') + '" data-nday="' + d[0] + '" aria-pressed="' + c.days.includes(d[0]) + '">' + d[1] + '</button>').join('') + '</div>' +
      '<label class="flabel" for="nfHour"><span>時刻' + (free ? proMark() : '') + '</span></label><select id="nfHour"' + lk + '>' + hours.map(h => '<option value="' + h + '"' + (h === c.hour ? ' selected' : '') + '>' + h + ':00</option>').join('') + '</select>' +
      '<label class="switchrow"><span><b>金額も表示する' + (free ? proMark() : '') + '</b><small>オフにすると、ロック画面に金額を出しません</small></span><input type="checkbox" id="nfAmt" role="switch"' + (c.amount ? ' checked' : '') + lk + '></label>' +
      '<div class="nfprev"><div class="flabel">お知らせの例</div><div class="nfbubble"><b>明日は引き落とし日です</b><span>' + esc(notifySample(c)) + '</span></div></div>' +
      (can ? '<p class="sub" id="nfStatus">' + esc(notifyStatus) + '</p>' : '') +
      '</div>' + (free ? proHTML('お知らせの細かい設定') : '') + '</div>';
  }
  function notifySample(c) {
    const list = notifyList(Object.assign({}, c, { days: [1] }), 1);
    if (list.length) return list[0].body;
    return 'T-NEOメイン：カード代ほか1件' + (c.amount ? '　合計 52,000円' : '');
  }
  let notifyStatus = '';
  /** 予約する通知の一覧を作る（最大 limit 件・今から40日先まで） */
  function notifyList(c, limit) {
    const T = today(), to = C.addDays(T, 40);
    const now = new Date(), multi = books.list.length > 1 && !c.free;
    const groups = new Map();
    for (const bk of books.list) {
      if (c.free && bk.id !== books.current) continue;
      const data = bk.id === books.current ? state : readBook(bk.id); if (!data) continue;
      const hiddenAcc = new Set(data.hiddenAccounts || []); const accs = data.accounts || [];
      for (const kind of ['variable', 'fixed', 'once']) for (const it of data[kind] || []) {
        if (it.hidden || hiddenAcc.has(it.account) || !accs.includes(it.account)) continue;
        for (const o of C.occurrencesIn(it, T, to)) {
          const amt = C.amountFor(it, o); if (amt === 0) continue;
          const key = bk.id + '|' + it.account + '|' + C.serial(o);
          if (!groups.has(key)) groups.set(key, { book: bk.name, account: it.account, date: o, names: [], total: 0, missing: 0 });
          const g = groups.get(key); g.names.push(it.name); if (amt == null) g.missing++; else g.total += amt;
        }
      }
    }
    const out = [];
    for (const g of groups.values()) for (const d of c.days) {
      const day = C.addDays(g.date, -d);
      const at = new Date(day.y, day.m - 1, day.d, c.hour, 0, 0);
      if (at <= now) continue;
      const title = d === 0 ? '今日は引き落とし日です' : d === 1 ? '明日は引き落とし日です' : d + '日後（' + g.date.m + '/' + g.date.d + '）に引き落としがあります';
      const names = g.names.length > 2 ? g.names.slice(0, 2).join('・') + 'ほか' + (g.names.length - 2) + '件' : g.names.join('・');
      const body = (multi ? '【' + g.book + '】' : '') + g.account + '：' + names + (c.amount ? (g.missing && !g.total ? '　金額未入力' : '　合計 ' + nf.format(g.total) + '円' + (g.missing ? '（金額未入力あり）' : '')) : '');
      out.push({ at: at.getTime(), title, body });
    }
    return out.sort((a, b) => a.at - b.at).slice(0, limit);
  }
  function queueNotify() { if (!(N.isNative && N.notifySchedule)) return; clearTimeout(queueNotify._h); queueNotify._h = setTimeout(applyNotify, 1500); }
  async function applyNotify(ask) {
    if (!(N.isNative && N.notifySchedule) || !books) return;
    const c = notifyCfg();
    try {
      if (!pro.checked) return; // 購入の確認が済むまで何もしない
      if (!c.on) { await N.notifySchedule([]); notifyStatus = ''; return; }
      const perm = await N.notifyPermission(!!ask);
      if (perm !== 'granted') {
        notifyStatus = '通知が許可されていません。iPhoneの「設定」→「通知」→「引落ナビ」で許可してください。';
      } else {
        const list = notifyList(notifyEff(c), 60);
        await N.notifySchedule(list);
        notifyStatus = list.length ? '次のお知らせ：' + new Date(list[0].at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit' }) + '（予約 ' + list.length + '件）' : '40日先までにお知らせする引き落としはありません';
      }
    } catch (e) { notifyStatus = 'お知らせを予約できませんでした'; }
    const el = $('#nfStatus'); if (el) el.textContent = notifyStatus;
  }
  function bindNotify() {
    const buy = main.querySelector('[data-act="pro-buy"]');
    if (buy) buy.addEventListener('click', async () => {
      pro.busy = true; renderKeep();
      const r = await N.proPurchase(); pro.busy = false;
      if (r.owned) { pro.owned = true; toast('プレミアムを購入しました。ありがとうございます'); }
      else if (r.reason === 'pending') toast('購入の承認待ちです（ファミリー共有の承認など）');
      else if (r.reason === 'notfound') toast('現在購入できません。時間をおいてお試しください');
      else if (r.reason && r.reason !== 'cancelled') toast('購入できませんでした');
      cachePro(); applyTheme(); renderKeep(); applyNotify(true);
    });
    const rs = main.querySelector('[data-act="pro-restore"]');
    if (rs) rs.addEventListener('click', async () => {
      pro.busy = true; renderKeep();
      const r = await N.proRestore(); pro.busy = false; pro.owned = !!r.owned;
      toast(r.owned ? '購入を復元しました' : 'このApple IDでの購入は見つかりませんでした');
      cachePro(); applyTheme(); renderKeep(); applyNotify();
    });
    const on = $('#nfOn'); if (!on) return;
    const set = (patch, ask) => { meta.notify = Object.assign(notifyCfg(), patch); saveMeta(); renderKeep(); applyNotify(ask); };
    on.addEventListener('change', () => { set({ on: on.checked }, on.checked); toast(on.checked ? '引落前にお知らせします' : 'お知らせを止めました'); });
    main.querySelectorAll('[data-nday]').forEach(b => b.addEventListener('click', () => {
      if (!pro.owned) { openProSheet('お知らせの細かい設定'); return; }
      const d = Number(b.dataset.nday); let days = notifyCfg().days.slice();
      days = days.includes(d) ? days.filter(x => x !== d) : days.concat(d).sort((a, c) => a - c);
      if (!days.length) { toast('少なくとも1つ選んでください'); return; }
      set({ days });
    }));
    $('#nfHour').addEventListener('change', e => set({ hour: Number(e.target.value) }));
    $('#nfAmt').addEventListener('change', e => set({ amount: e.target.checked }));
  }

  function bindSettings() {
    main.querySelectorAll('[data-act="feedback"]').forEach(b => b.addEventListener('click', openFeedback));
    bindNotify();
    const ad = $('#autoDeduct'); if (ad) ad.addEventListener('change', () => { state.autoDeduct = ad.checked; if (ad.checked) { /* 入れ直したときは、その日以降の引落から */ const t = isoOf(today()); for (const h of state.history || []) if (h.date < t) h.deductChecked = true; } save(); toast(ad.checked ? '引落日が過ぎたら残高から引きます' : '残高から自動で引くのをやめました'); });
    const oc = main.querySelector('[data-act="owner-code"]'); if (oc) oc.addEventListener('click', openOwnerCode);
    const isw = $('#iconSync');
    if (isw) isw.addEventListener('change', () => { meta.iconSync = isw.checked; saveMeta(); if (isw.checked) syncIcon(); else if (icon.name !== 'blue') N.iconSet('blue').then(ok => { if (ok) icon.name = 'blue'; }); });
    main.querySelectorAll('[data-color]').forEach(b => b.addEventListener('click', () => {
      if (!proActive()) return;
      meta.color = b.dataset.color; saveMeta(); applyTheme(); renderKeep(); syncIcon();
      toast('アプリの色を「' + COLORS.find(c => c[0] === meta.color)[1] + '」にしました');
    }));
    const lk = $('#lockOn'); if (lk) lk.addEventListener('change', async () => {
      if (lk.checked) {
        const r = await N.authenticate('ロックを使うために、本人確認をします');
        if (!r || !r.ok) { lk.checked = false; toast(r && r.available === false ? 'このiPhoneではパスコードが設定されていないため使えません' : 'ロックはオンにしませんでした'); return; }
        meta.lock = true; saveMeta(); toast('開くときにロックするようにしました');
      } else { meta.lock = false; saveMeta(); toast('ロックをやめました'); }
    });
    main.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => {
      meta.theme = b.dataset.mode; saveMeta(); applyTheme(); renderKeep();
      toast({ light: 'ライトモードにしました', dark: 'ダークモードにしました', auto: 'iPhoneの設定に合わせます' }[meta.theme]);
    }));
    main.querySelectorAll('[data-book-id]').forEach(row => {
      const id = row.dataset.bookId; const bk = books.list.find(b => b.id === id);
      row.querySelector('input').addEventListener('change', e => {
        const n = e.target.value.trim();
        if (!n) { e.target.value = bk.name; toast('帳簿の名前を入力してください'); return; }
        if (books.list.some(b => b.id !== id && b.name === n)) { e.target.value = bk.name; toast('同じ名前の帳簿があります'); return; }
        bk.name = n; saveBooks(); renderKeep(); toast('「' + n + '」に変更しました');
      });
      const op = row.querySelector('[data-act="book-open"]'); if (op) op.addEventListener('click', () => switchBook(id));
      const del = row.querySelector('[data-act="book-del"]');
      if (del) del.addEventListener('click', () => confirmSheet('帳簿「' + bk.name + '」を削除しますか？', '<p class="flag" style="margin:0">この帳簿の口座・支出・収入・残高がすべて消え、元に戻せません。必要なら先にバックアップを保存してください。</p>', '削除する', () => {
        try { localStorage.removeItem(dataKey(id)); } catch (e) { /* 一覧からは外す */ }
        books.list = books.list.filter(b => b.id !== id);
        if (books.current === id) { books.current = books.list[0].id; state = readBook(books.current) || emptyState(); }
        saveBooks(); renderKeep(); toast('削除しました');
      }, true));
    });
    const ba = main.querySelector('[data-act="book-add-do"]');
    if (ba) ba.addEventListener('click', () => { const n = $('#booknew').value.trim(); if (!n) { toast('帳簿の名前を入力してください'); return; } addBook(n); });
    const cd = $('#close-day');
    if (cd) {
      const dv = v => v === 'end' ? 'end' : Number(v);
      const lab = d => d === 'end' ? '月末' : d + '日';
      const cur = () => C.closeSettings(state);
      const setS = (patch) => { const c0 = cur(); state.settings = Object.assign({ payLabel: PW(), prevStart: state.settings.prevStart || null, prevShift: state.settings.prevShift || null, startDay: c0.d1.start, startShift: c0.d1.shift, closeDay: c0.d1.day, closeShift: c0.d1.shift, close2On: !!c0.d2, close2Day: c0.d2saved.day, close2Shift: c0.d2saved.shift, close2Start: c0.d2saved.start || null }, patch); save(); renderKeep(); };
      const upd = () => {
        const sd = Number(cd.value); let sh0 = validShift($('#close-shift').value, 'after');
        if (sd === 1 && cur().d1.start !== 1) sh0 = 'none'; // 1日始まり（カレンダーの月）は、休日でもずらさない
        const p = { startDay: sd, startShift: sh0, closeDay: sd === 1 ? 'end' : sd - 1, closeShift: sh0 };
        if ($('#close2-day')) { const s2 = Number($('#close2-day').value); p.close2Start = s2; p.close2Day = s2 === 1 ? 'end' : s2 - 1; p.close2Shift = validShift($('#close2-shift').value, 'none'); }
        setS(p);
        toast(PW() + '：' + state.settings.startDay + '日・休みなら' + { before: '前の平日', after: '後ろの平日', none: 'ずらさない' }[state.settings.startShift] + '（締め日はその前日）' + (state.settings.close2On ? '／もう一つの開始日：' + state.settings.close2Start + '日' : ''));
      };
      main.querySelectorAll('[data-sshift]').forEach(b => b.addEventListener('click', () => { $('#close-shift').value = b.dataset.sshift; upd(); }));
      main.querySelectorAll('[data-paylabel]').forEach(b => b.addEventListener('click', () => {
        const v = b.dataset.paylabel, was = PW(); if (v === was) return;
        if (v === '月初') { // 毎月1日〜月末で区切る
          const c0 = cur(); state.settings.payLabel = v;
          setS({ payLabel: v, prevStart: c0.d1.start, prevShift: c0.d1.shift, startDay: 1, startShift: 'none', closeDay: 'end', closeShift: 'none' });
          toast('毎月1日から月末までで区切るようにしました'); return;
        }
        if (was === '月初') { // 前の日付に戻す
          const sd = state.settings.prevStart || 25, sh0 = state.settings.prevShift || 'before';
          setS({ payLabel: v, startDay: sd, startShift: sh0, closeDay: sd === 1 ? 'end' : sd - 1, closeShift: sh0 });
          toast('呼び方を「' + v + '」にしました（' + sd + '日から）'); return;
        }
        state.settings.payLabel = v; save(); renderKeep(); toast('呼び方を「' + v + '」にしました');
      }));
      main.querySelectorAll('[data-sshift2]').forEach(b => b.addEventListener('click', () => { $('#close2-shift').value = b.dataset.sshift2; upd(); }));
      ['#close-day', '#close-shift', '#close2-day', '#close2-shift'].forEach(id => { const el = $(id); if (el) el.addEventListener('change', upd); });
      const on = main.querySelector('[data-act="close2-on"]'); if (on) on.addEventListener('click', () => { const s2 = cur().d2saved.start || 1; setS({ close2On: true, close2Start: s2, close2Day: s2 === 1 ? 'end' : s2 - 1 }); toast('もう一つの給料日を追加しました（' + s2 + '日始まり）'); });
      const off = main.querySelector('[data-act="close2-off"]'); if (off) off.addEventListener('click', () => { setS({ close2On: false }); toast('もう一つの' + PW() + 'を外しました'); });
    }
    main.querySelectorAll('[data-stab]').forEach(b => b.addEventListener('click', () => { meta.stab = b.dataset.stab; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0); }));
    main.querySelectorAll('[data-btab]').forEach(b => b.addEventListener('click', () => { meta.btab = b.dataset.btab; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0); }));
    // 支出の追加
    main.querySelectorAll('[data-qkind]').forEach(b => b.addEventListener('click', () => { meta.qkind = b.dataset.qkind; saveMeta(); keepForm(() => renderKeep()); }));
    const qadd = main.querySelector('[data-act="qadd"]');
    if (qadd) {
      const amt = $('#qa-amt');
      amt.addEventListener('blur', () => { const v = parseAmount(amt.value); if (!Number.isNaN(v)) amt.value = yenTxt(v); });
      if ($('#qa-day')) $('#qa-day').addEventListener('change', e => { meta.qday = e.target.value === 'end' ? 'end' : Number(e.target.value); saveMeta(); });
      $('#qa-acc').addEventListener('change', e => { meta.qacc = e.target.value; saveMeta(); });
      qadd.addEventListener('click', () => {
        const kind = ['fixed', 'once'].includes(meta.qkind) ? meta.qkind : 'variable';
        const name = $('#qa-name').value.trim();
        const v = parseAmount(amt.value);
        const acc = $('#qa-acc').value;
        const qd = $('#qa-date');
        if (qd && !/^\d{4}-\d{2}-\d{2}$/.test(qd.value)) { toast('引落日を選んでください'); return; }
        const dv = qd ? null : $('#qa-day').value; const day = qd ? null : (dv === 'end' ? 'end' : Number(dv));
        if (!name) { toast('項目名を入力してください'); $('#qa-name').focus(); return; }
        if (Number.isNaN(v)) { toast('金額は数字で入力してください'); amt.focus(); return; }
        if (!acc) { toast('引落口座を選んでください'); return; }
        const shift = validShift($('#qa-shift').value, 'after'); meta.qshift = shift;
        const it = { id: uid(kind === 'fixed' ? 'f' : 'v'), name, day, account: acc, amount: v, memo: '', updatedAt: new Date().toISOString(), hidden: false, shift };
        if (kind === 'fixed') { const e = $('#qa-end'); it.end = e && e.value ? e.value : null; }
        if (kind === 'once') { delete it.day; it.date = qd.value; meta.qdate = qd.value; }
        state.once = state.once || [];
        state[kind].push(it); save();
        meta.qacc = acc; if (day != null) meta.qday = day;
        meta.qlast = name + '（' + { variable: '変動費', fixed: '固定費', once: '1回のみ' }[kind] + '・' + itemWhen(it) + '・' + acc + '・' + (v == null ? '金額未入力' : nf.format(v) + '円') + '）';
        saveMeta(); renderKeep(); toast('「' + name + '」を追加しました');
      });
    }
    // 収入
    main.querySelectorAll('[data-inc-id]').forEach(row => {
      const inc = state.income.find(x => x.id === row.dataset.incId); if (!inc) return;
      const ed = row.querySelector('[data-ieditor]');
      row.querySelector('[data-act="incedit"]').addEventListener('click', () => { ed.hidden = !ed.hidden; });
      row.querySelector('[data-act="incclose"]').addEventListener('click', () => { ed.hidden = true; });
      row.querySelector('input[id^="incname-"]').addEventListener('change', e => { const n = e.target.value.trim(); if (!n) { e.target.value = inc.name; return; } inc.name = n; save(); renderKeep(); });
      const dsel = row.querySelector('select[id^="incday-"]'); if (dsel) dsel.addEventListener('change', e => { inc.day = e.target.value === 'end' ? 'end' : Number(e.target.value); save(); renderKeep(); });
      const dt = row.querySelector('input[id^="incdate-"]'); if (dt) dt.addEventListener('change', e => { if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) { inc.date = e.target.value; inc.day = Number(e.target.value.slice(8)); save(); renderKeep(); } });
      row.querySelectorAll('.mpick [data-m]').forEach(b => b.addEventListener('click', () => { const m = Number(b.dataset.m); let ms = (inc.months || []).slice(); ms = ms.includes(m) ? ms.filter(x => x !== m) : ms.concat(m).sort((a, c) => a - c); if (!ms.length) { toast('少なくとも1つの月を選んでください'); return; } inc.months = ms; save(); renderKeep(); const r2 = main.querySelector('[data-inc-id="' + inc.id + '"] [data-ieditor]'); if (r2) r2.hidden = false; }));
      const vs = row.querySelector('select[id^="incvary-"]'); if (vs) vs.addEventListener('change', e => { inc.vary = e.target.value === '1'; save(); renderKeep(); toast('「' + inc.name + '」：' + (inc.vary ? '月によって変わる（見込み）' : '毎月同じ')); });
      const setBi = on => {
        let msg = '';
        if (on) {
          msg = '「' + inc.name + '」：2か月に1回まとめて入る形にしました。収支では半分ずつ数えます';
          if (incKind(inc) === 'monthly') { inc.months = [2, 4, 6, 8, 10, 12]; if (inc.amount != null) { const was = inc.amount; inc.amount = was * 2; msg = '「' + inc.name + '」：偶数月にまとめて入る形にしました。金額は2か月分の ¥' + nf.format(inc.amount) + '（届いたら実際の金額に直してください）'; } }
          inc.bi = true; inc.month = null;
        } else { inc.bi = false; }
        save(); renderKeep(); toast(on ? msg : '「' + inc.name + '」：ふつうの入金に戻しました');
      };
      const bis = row.querySelector('select[id^="incbi-"]'); if (bis) bis.addEventListener('change', e => setBi(e.target.value === '1'));
      const bib = row.querySelector('[data-act="incbi-on"]'); if (bib) bib.addEventListener('click', () => setBi(true));
      const fs = row.querySelector('select[id^="incfor-"]'); if (fs) fs.addEventListener('change', e => { inc.forOff = Number(e.target.value) || 0; save(); renderKeep(); toast('「' + inc.name + '」：' + FOR_L[inc.forOff]); });
      row.querySelector('select[id^="incacc-"]').addEventListener('change', e => { inc.account = e.target.value || ''; save(); renderKeep(); toast('「' + inc.name + '」の入金口座：' + (inc.account || 'なし')); });
      row.querySelector('select[id^="incshift-"]').addEventListener('change', e => { inc.shift = validShift(e.target.value, 'before'); save(); renderKeep(); toast('「' + inc.name + '」：' + SHIFT_LABEL[inc.shift]); });
      row.querySelector('[data-act="inchide"]').addEventListener('click', () => { inc.hidden = true; save(); renderKeep(); toast('「' + inc.name + '」を非表示にしました（計算に含みません）'); });
      row.querySelector('[data-act="incdel"]').addEventListener('click', () => confirmSheet('収入「' + inc.name + '」を削除しますか？', '', '削除する', () => {
        state.income = state.income.filter(x => x.id !== inc.id); save(); renderKeep(); toast('削除しました');
      }, true));
    });
    main.querySelectorAll('[data-inc-h] [data-act="incunhide"]').forEach(b => b.addEventListener('click', () => { const inc = state.income.find(x => x.id === b.closest('[data-inc-h]').dataset.incH); if (!inc) return; inc.hidden = false; save(); renderKeep(); toast('「' + inc.name + '」を表示しました'); }));
    main.querySelectorAll('[data-act="incadd-open"]').forEach(b => b.addEventListener('click', () => openIncAddSheet(meta.incNewKind)));
    main.querySelectorAll('[data-inkind]').forEach(b => b.addEventListener('click', () => { meta.incNewKind = b.dataset.inkind; saveMeta(); renderKeep(); }));
    main.querySelectorAll('#inc-new-months [data-m]').forEach(b => b.addEventListener('click', () => { const on = !b.classList.contains('on'); b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); }));
    const incadd = main.querySelector('[data-act="incadd"]');
    if (incadd) {
      const amt = $('#inc-new-amt');
      amt.addEventListener('blur', () => { const v = parseAmount(amt.value); if (!Number.isNaN(v)) amt.value = yenTxt(v); });
      incadd.addEventListener('click', () => {
        const n = $('#inc-new-name').value.trim(); const v = parseAmount(amt.value);
        if (!n) { toast('収入の名前を入力してください'); return; }
        if (Number.isNaN(v)) { toast('金額は数字で入力してください'); return; }
        const nk = ['monthly', 'months', 'once'].includes(meta.incNewKind) ? meta.incNewKind : 'monthly';
        const it = { id: uid('i'), name: n, day: 25, amount: v, hidden: false, shift: validShift($('#inc-new-shift').value, 'before') };
        if (nk === 'once') { const dt = $('#inc-new-date').value; if (!/^\d{4}-\d{2}-\d{2}$/.test(dt)) { toast('入金日を選んでください'); return; } it.date = dt; it.day = Number(dt.slice(8)); }
        else { const dv = $('#inc-new-day').value; it.day = dv === 'end' ? 'end' : Number(dv); }
        if (nk === 'months') { const ms = [...main.querySelectorAll('#inc-new-months .chip.on')].map(b => Number(b.dataset.m)); if (!ms.length) { toast('入金がある月を選んでください'); return; } it.months = ms; }
        state.income.push(it);
        save(); renderKeep(); toast('「' + n + '」を追加しました');
      });
    }
    // 口座
    main.querySelectorAll('[data-acc-i]').forEach(row0 => {
      const i = Number(row0.dataset.accI); const old = state.accounts[i];
      const row = { querySelector: q => row0.querySelector(q) || main.querySelector('[data-acc-j="' + i + '"] ' + q) };
      row.querySelector('[data-act="accsurplus"]').addEventListener('change', e => {
        const ex = exclSurplus();
        state.excludeSurplus = e.target.checked ? ex.filter(a => a !== old) : ex.concat(old);
        save(); toast(e.target.checked ? '「' + old + '」を合計残高と余りの合計に含めます' : '「' + old + '」を合計残高と余りの合計に含めません');
      });
      row.querySelector('input').addEventListener('change', e => {
        const n = e.target.value.trim();
        if (n === old) return;
        if (!n) { e.target.value = old; toast('口座名を入力してください'); return; }
        if (state.accounts.includes(n)) { e.target.value = old; toast('同じ名前の口座があります'); return; }
        state.accounts[i] = n;
        let cnt = 0;
        for (const it of allItems()) if (it.account === old) { it.account = n; cnt++; }
        state.balances[n] = state.balances[old] || { amount: null, updatedAt: null }; delete state.balances[old];
        state.hiddenAccounts = hiddenAcc().map(a => a === old ? n : a);
        state.excludeSurplus = exclSurplus().map(a => a === old ? n : a);
        (state.transfers || []).forEach(t => { if (t.from === old) t.from = n; if (t.to === old) t.to = n; });
        (state.income || []).forEach(x => { if (x.account === old) x.account = n; }); // 収入の入金口座
        (state.accGroups || []).forEach(g => { g.accounts = g.accounts.map(a => a === old ? n : a); if (g.hub === old) g.hub = n; });
        (state.history || []).forEach(h => { if (h.account === old) h.account = n; }); // 過去の記録も新しい名前に
        (state.incHistory || []).forEach(h => { if (h.account === old) h.account = n; });
        if (meta.qacc === old) { meta.qacc = n; saveMeta(); }
        if (meta.qincacc === old) { meta.qincacc = n; saveMeta(); }
        save(); renderKeep(); toast('「' + n + '」に変更しました（引落' + cnt + '件）');
      });
      row.querySelector('[data-act="acchide"]').addEventListener('click', () => {
        const h = hiddenAcc(); const on = h.includes(old);
        state.hiddenAccounts = on ? h.filter(a => a !== old) : h.concat(old);
        save(); renderKeep(); toast(on ? '「' + old + '」を表示しました' : '「' + old + '」を非表示にしました（計算に含みません）');
      });
      row.querySelector('[data-act="accdel"]').addEventListener('click', () => {
        const uses = allItems().filter(x => x.account === old);
        if (uses.length) {
          confirmSheet('「' + old + '」は削除できません', '<p class="sub" style="margin:0">この口座を使っている引落が' + uses.length + '件あります（' + uses.slice(0, 5).map(x => esc(x.name)).join('、') + (uses.length > 5 ? ' ほか' : '') + '）。先に変動費・固定費で別の口座に変えてください。</p>', null, null);
          return;
        }
        confirmSheet('「' + old + '」を削除しますか？', '<p class="sub" style="margin:0">入力した残高も消えます。</p>', '削除する', () => {
          state.accounts = state.accounts.filter(a => a !== old); delete state.balances[old]; (state.accGroups || []).forEach(g => { g.accounts = g.accounts.filter(a => a !== old); }); state.hiddenAccounts = hiddenAcc().filter(a => a !== old); state.excludeSurplus = exclSurplus().filter(a => a !== old); save(); renderKeep(); toast('削除しました');
        }, true);
      });
    });
    const pickAccs = (root, pre) => state.accounts.filter(a => { const cb = root.querySelector('[data-' + pre + 'acc="' + CSS.escape(a) + '"]'); return cb && cb.checked; });
    const grpadd = main.querySelector('[data-act="grpadd"]');
    if (grpadd) grpadd.addEventListener('click', () => {
      const n = $('#gnname').value.trim(); const accs = pickAccs(main, 'gn');
      if (!n) { toast('グループの名前を入力してください'); return; }
      if (!accs.length) { toast('入れる口座を選んでください'); return; }
      state.accGroups = (state.accGroups || []).concat({ id: uid('g'), name: n, accounts: accs }); save(); renderKeep(); toast('「' + n + '」を登録しました（' + accs.join('・') + '）');
    });
    main.querySelectorAll('[data-grp]').forEach(el => {
      const g = (state.accGroups || []).find(x => x.id === el.dataset.grp); if (!g) return;
      el.querySelector('[data-act="grpedit"]').addEventListener('click', () => {
        const m = $('#modal');
        m.innerHTML = '<div class="sheet form xsheet grpsheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">グループを編集</h2>' + grpForm(g, 'ge') +
          '<div class="btnrow"><button id="mCancel">やめる</button><button id="mOk" class="primary">保存</button></div></div>';
        m.hidden = false; const close = () => { m.hidden = true; m.innerHTML = ''; };
        $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
        $('#mOk').onclick = () => { const n = $('#gename').value.trim(); const accs = pickAccs(m, 'ge');
          if (!n) { toast('グループの名前を入力してください'); return; } if (!accs.length) { toast('入れる口座を選んでください'); return; }
          g.name = n; g.accounts = accs; save(); close(); renderKeep(); toast('「' + n + '」を保存しました'); };
      });
      el.querySelector('[data-act="grpdel"]').addEventListener('click', () => confirmSheet('「' + g.name + '」を削除しますか？', '<p class="sub" style="margin:0">グループだけを消します。口座や残高はそのままです。</p>', '削除する', () => { state.accGroups = state.accGroups.filter(x => x.id !== g.id); save(); renderKeep(); toast('グループを削除しました'); }, true));
    });
    const accadd = main.querySelector('[data-act="accadd"]');
    if (accadd) accadd.addEventListener('click', () => {
      const n = $('#accnew').value.trim();
      if (!n) { toast('口座名を入力してください'); return; }
      if (state.accounts.includes(n)) { toast('同じ名前の口座があります'); return; }
      state.accounts.push(n); state.balances[n] = { amount: null, updatedAt: null }; save(); renderKeep(); toast('「' + n + '」を追加しました');
    });
  }

  /** 追加フォームの入力途中の内容を残したまま描き直す */
  function keepForm(fn) {
    const keep = {}; ['qa-name', 'qa-amt', 'qa-date'].forEach(id => { const el = $('#' + id); if (el) keep[id] = el.value; });
    fn();
    Object.keys(keep).forEach(id => { const el = $('#' + id); if (el) el.value = keep[id]; });
  }

  function readHistory() { try { const h = JSON.parse(localStorage.getItem(HISTORY) || '[]'); return Array.isArray(h) ? h : []; } catch (e) { return []; } }
  function backupHTML() {
    const last = meta.lastBackupAt ? stampText(meta.lastBackupAt).replace('更新：', '') : 'まだありません';
    const every = backupEvery();
    const opts = [[30, '1か月ごと'], [14, '2週間ごと'], [7, '1週間ごと'], [0, '知らせない']].map(o => '<option value="' + o[0] + '"' + (o[0] === every ? ' selected' : '') + '>' + o[1] + '</option>').join('');
    const hist = readHistory();
    const histRows = hist.length ? hist.map((h, i) => '<div class="srow" data-hist="' + i + '"><span class="grow">' + esc(h.label) + '<br><span class="sub">' + h.books.map(b => esc(b.name)).join('・') + '</span></span><button class="small" data-act="hist-restore">この時点に戻す</button></div>').join('')
      : '<p class="sub" style="margin:0">まだありません（入力した日の内容が、1日1回ここに残ります）</p>';
    const cloudBox = !N.isNative ? '' : cloud.available
      ? '<div class="cloudbox ok"><b>iCloudに自動でバックアップしています</b><span class="sub">最後のバックアップ：<span id="cloudAt">' + (meta.cloudAt ? stampText(meta.cloudAt).replace('更新：', '') : 'まだありません（次の入力のあとに保存します）') + '</span></span><span class="sub">機種変更しても、同じApple IDでこのアプリを入れれば戻せます。</span>' +
        (cloud.data ? '<button class="small" data-act="cloud-restore">iCloudのバックアップから復元（' + esc(cloudWhen()) + '）</button>' : '') + '</div>'
      : '<div class="cloudbox"><b>iCloudのバックアップは使えません</b><span class="sub">iPhoneの「設定」でApple IDにサインインし、iCloud Driveをオンにすると、自動でバックアップされます。それまでは下のボタンで「ファイル」に保存してください。</span></div>';
    const moveBox = '<div class="movebox"><b>機種変更・アプリを消す前に</b><ul>' +
      (N.isNative && cloud.available
        ? '<li>このiPhoneのデータは、iCloudに自動でバックアップされています。</li><li>新しいiPhone（同じApple ID）でアプリを入れると、最初の画面に「iCloudのバックアップから復元」が出ます。</li>'
        : '<li>データはこの' + (N.isNative ? 'iPhoneのアプリ' : 'ブラウザ') + 'の中だけにあります。' + (N.isNative ? 'アプリを消すと、データも消えます。' : 'Safariの履歴やWebサイトのデータを消すと、データも消えます。') + '</li><li>消す前・機種変更の前に、下の「保存する」でファイルに書き出してください。新しいiPhoneでは「復元する」でそのファイルを選びます。</li>') +
      (N.isNative ? '' : '<li>App Store版のアプリに移すときも、ここで「保存する」で書き出し、アプリ版の「設定」→「保存」でそのファイルを読み込みます。</li>') + '</ul></div>';
    return '<section class="backup" id="sec-backup" aria-label="バックアップ"><h2>バックアップ</h2>' +
      cloudBox + moveBox +
      ((N.isNative && cloud.available)
        // iCloudに自動で保存しているときは、手動のファイル保存は目立たせない
        ? '<details class="manualbk"><summary><span class="mbk-t">手動のバックアップ<small>ファイルに書き出す・読み込む</small></span><span class="mbk-c" aria-hidden="true"></span></summary>' +
          '<p class="sub" style="margin:0">iCloudのバックアップは、いつも最新の1つだけです。<br>今の内容を残しておきたいときや、Web版などにデータを移すときに使います。</p>' +
          '<div class="sub">最後に書き出した日：' + last + '</div>' +
          '<div class="mbk-btns"><button class="small" data-act="backup">書き出す</button><label class="fileBtn small">読み込む<input type="file" id="restoreFile" accept=".json,application/json"></label></div></details>'
        : '<p class="sub" style="margin:0">入力した内容は、変更するたびに自動でこの端末に保存されています。' + (N.isNative ? '' : 'アプリの更新（ファイルの入れ替え）でも消えません。') + 'ファイルへのバックアップは、機種変更や、データの削除に備えるためのものです。</p>' +
          '<div class="sub">最後のバックアップ：' + last + '</div>' +
          '<div class="btnrow"><button class="primary" data-act="backup">保存する</button>' +
          '<label class="fileBtn">復元する<input type="file" id="restoreFile" accept=".json,application/json"></label></div>' +
          '<p class="note">保存先で「“ファイル”に保存」を選んでください。iCloud Driveに保存すると、iPhoneをなくしても残ります。</p>') +
      ((N.isNative && cloud.available) ? '' : '<label class="inline-field">バックアップのお知らせ<select id="backup-every">' + opts + '</select></label>') +
      '<div class="hist"><b>自動の履歴（この端末の中・' + HISTORY_DAYS + '日分）</b><p class="sub" style="margin:0">入力を間違えたときに、前の日の状態に戻せます。端末の中にあるので、機種変更の備えにはなりません。</p>' + histRows + '</div>' +
      '<div class="danger-zone"><b>すべてのデータを消す</b><p class="sub" style="margin:0">すべての帳簿の口座・支出・収入・残高を消して、最初の画面に戻ります。元に戻せないので、先にバックアップを保存してください。</p><button class="danger" data-act="wipe">すべてのデータを消す</button></div></section>';
  }

  /* ---------- 操作 ---------- */
  function findItem(row) { return state[row.dataset.kind].find(x => x.id === row.dataset.id); }
  function touch(it, row) { it.updatedAt = new Date().toISOString(); const s = row.querySelector('[data-stamp]'); if (s) { s.textContent = stampText(it.updatedAt); s.classList.add('fresh'); } }

  function onAmountInput(el, get, set, after) {
    const v = parseAmount(el.value);
    if (Number.isNaN(v)) { el.setCustomValidity('数字で入力してください'); return; }
    el.setCustomValidity('');
    if (v === get()) return;
    set(v); el.classList.toggle('empty', v == null);
    if (after) after();
    save(); refreshNumbers();
  }

  function bindAll() {
    main.querySelectorAll('.row[data-kind]').forEach(row => {
      const it = findItem(row);
      const amt = row.querySelector('[data-f="amount"]');
      amt.addEventListener('input', () => onAmountInput(amt, () => it.amount, v => { it.amount = v; }, () => touch(it, row)));
      amt.addEventListener('blur', () => { const v = parseAmount(amt.value); if (!Number.isNaN(v)) amt.value = yenTxt(v); });
      const cb = row.querySelector('[data-act="calc"]');
      if (cb) cb.addEventListener('click', () => openCalc(amt, it.name));
      const ms = row.querySelector('[data-f="month"]');
      if (ms) ms.addEventListener('change', e => {
        if (!e.target.value) return;
        // 引き落とし日をもう過ぎた月を選んだときは、収支の記録として金額を入れてもらう（選び直すと金額が消えてしまうのを防ぐ）
        const lateO = pastOccOfMonth(it, e.target.value);
        if (lateO) { e.target.value = it.month || ''; openLateAmount(it, lateO, e.target.value); return; }
        it.month = e.target.value; touch(it, row); save(); renderKeep(); toast('「' + it.name + '」：' + Number(it.month.split('-')[1]) + '月分の金額にしました');
      });
      const ds = row.querySelector('select[id^="day-"]');
      if (ds) ds.addEventListener('change', e => { setDay(it, e.target.value); touch(it, row); save(); renderKeep(); });
      const di = row.querySelector('[data-f="date"]');
      if (di) di.addEventListener('change', e => { if (!/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) { e.target.value = it.date; return; } it.date = e.target.value; touch(it, row); save(); renderKeep(); });
      row.querySelector('select[id^="acc-"]').addEventListener('change', e => { it.account = e.target.value; touch(it, row); save(); renderKeep(); });
      const ed = row.querySelector('[data-editor]');
      row.querySelector('[data-act="edit"]').addEventListener('click', () => { ed.hidden = !ed.hidden; });
      row.querySelector('[data-act="close"]').addEventListener('click', () => { ed.hidden = true; });
      row.querySelector('[data-f="name"]').addEventListener('change', e => { const n = e.target.value.trim(); if (!n || n === it.name) return; it.name = n; touch(it, row); save(); renderKeep(); });
      row.querySelector('[data-f="memo"]').addEventListener('change', e => { it.memo = e.target.value; save(); renderKeep(); });
      row.querySelector('[data-f="shift"]').addEventListener('change', e => { it.shift = validShift(e.target.value, 'after'); touch(it, row); save(); renderKeep(); toast('「' + it.name + '」：' + SHIFT_LABEL[it.shift]); });
      const end = row.querySelector('[data-f="end"]');
      if (end) end.addEventListener('change', e => { it.end = e.target.value || null; touch(it, row); save(); renderKeep(); });
      row.querySelector('[data-act="del"]').addEventListener('click', () => confirmSheet('「' + it.name + '」を削除しますか？', '<p class="sub" style="margin:0">' + itemWhen(it) + '・' + esc(it.account) + '・' + (it.amount == null ? '未入力' : nf.format(it.amount) + '円') + '</p>', '削除する', () => {
        state[row.dataset.kind] = state[row.dataset.kind].filter(x => x.id !== it.id); save(); renderKeep(); toast('削除しました');
      }, true));
    });
    main.querySelectorAll('.row [data-act="hide"]').forEach(btn => btn.addEventListener('click', () => {
      const row = btn.closest('.row'); const it = findItem(row);
      it.hidden = true; save(); renderKeep(); toast('「' + it.name + '」を非表示にしました（計算に含みません）');
    }));
    main.querySelectorAll('.hrow [data-act="unhide"]').forEach(btn => btn.addEventListener('click', () => {
      const row = btn.closest('.hrow'); const it = findItem(row);
      it.hidden = false; save(); renderKeep(); toast('「' + it.name + '」を表示しました');
    }));
    main.querySelectorAll('.hrow [data-act="pastdel"]').forEach(btn => btn.addEventListener('click', () => {
      const it = findItem(btn.closest('.hrow'));
      state.once = state.once.filter(x => x.id !== it.id); save(); renderKeep(); toast('「' + it.name + '」を削除しました');
    }));
    main.querySelectorAll('details.hiddenbox').forEach(d => d.addEventListener('toggle', () => { meta['open-' + d.dataset.kind] = d.open; saveMeta(); }));
    bindBalances();
    main.querySelectorAll('[data-inc]').forEach(el => {
      const inc = state.income.find(i => i.id === el.dataset.inc);
      if (!inc.vary || !el.id.startsWith('incamt-')) el.addEventListener('input', () => onAmountInput(el, () => inc.amount, v => { inc.amount = v; }));
      const row = el.closest('.irow2'); const reg = row && row.querySelector('[data-act="increg"]');
      // 電卓（年金を1/2にして入れるときなど）
      const icb = el.id.startsWith('incamt-') && row && row.querySelector('[data-act="inccalc"]');
      if (icb) icb.addEventListener('click', () => openCalc(el, inc.name, reg ? '（「登録」を押すと保存されます）' : ''));
      const ihb = el.id.startsWith('incamt-') && row && row.querySelector('[data-act="inchalf"]');
      if (ihb) ihb.addEventListener('click', () => {
        const v = parseAmount(el.value);
        if (v == null || Number.isNaN(v) || v <= 0) { toast('先に2か月分の金額を入れてください'); try { el.focus(); } catch (e) {} return; }
        const h = Math.round(v / 2);
        const apply = () => { el.value = String(h); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('blur')); };
        if (incKind(inc) === 'months') {
          // 偶数月だけ入る形のままだと、半分にしても次の月に収入が出ない → 毎月入る形に変えて、毎月同じ金額にする
          confirmSheet('毎月に分けて計算しますか？', '<p style="margin:0">「' + esc(inc.name) + '」は ' + inc.months.join('・') + '月 に入る形になっています。<br>毎月 ' + (inc.day === 'end' ? '月末' : inc.day + '日') + ' に <b>¥' + nf.format(h) + '</b> ずつ入る形（金額は変動）に変えると、次の月にも同じ金額で計算します。<br>次の年金が届いたら、その金額を入れてまた「÷2」を押してください。</p>', '毎月に分ける', () => {
            // 年金は支払いごとに金額が変わるので「変動」にして、今月分として登録する
            inc.months = []; inc.amount = h; inc.vary = true;
            inc.month = reg ? row.querySelector('[data-incmonth]').value : (inc.month || forYm(isoToday(), inc.forOff || 0));
            save(); renderKeep(); toast('「' + inc.name + '」を毎月 ¥' + nf.format(h) + '（変動）にしました。次の月も同じ金額で計算します');
          });
          return;
        }
        apply();
        if (reg) { reg.click(); setTimeout(() => toast('1か月 ¥' + nf.format(h) + ' で登録しました。次の月も同じ金額で計算します（次の年金が届いたら、その金額でまた÷2してください）'), 50); return; }
        toast('1か月 ¥' + nf.format(h) + ' にしました。次の月からも同じ金額で計算します');
      });
      if (reg) el.addEventListener('change', () => { const v = parseAmount(el.value); if (!Number.isNaN(v) && v !== inc.amount) toast('「登録」を押すと保存されます'); });
      if (reg) reg.addEventListener('click', () => { // 変動の収入：何月分として金額を登録
        const v = parseAmount(el.value); const ym = row.querySelector('[data-incmonth]').value;
        if (Number.isNaN(v) || v == null) { toast('金額を入れてください'); el.focus(); return; }
        let h = (state.incHistory || []).find(x => x.src === inc.id && x.forM === ym)
          || (state.incHistory || []).find(x => x.src === inc.id && !x.forM && forYm(x.date, inc.forOff || 0) === ym); // 前からある記録（何月分の印なし）
        if (h && !h.forM) h.forM = ym;
        if (!h) { // 入金日がもう過ぎているのに記録がない月は、記録を足す（残高は変えない）
          const os = C.occurrencesIn(inc, C.addDays(today(), -120), today(), true).map(isoOf).filter(d => forYm(d, inc.forOff || 0) === ym);
          if (os.length) { const d = os[os.length - 1];
            (state.incHistory = state.incHistory || []).push({ id: uid('r'), date: d, name: inc.name, amount: v, src: inc.id, auto: false, edited: false, account: inc.account || '', dep: null, est: false, forM: ym });
            inc.amount = v; if (!inc.month || inc.month <= ym) inc.month = inc.bi ? null : nextYm(ym); save(); renderKeep();
            toast(forLab(ym) + '（' + md(isoToObj(d)) + '入金）の記録を追加しました' + (inc.account ? '。口座残高は変えていないので、必要なら口座残高で直してください' : '')); return; }
        }
        if (h) { const d = incAdjust(h, v); h.amount = v; h.est = false; h.edited = true; inc.amount = v; save(); renderKeep();
          toast(forLab(ym) + '（' + md(isoToObj(h.date)) + '入金）を ' + nf.format(v) + '円に直しました' + (d ? '（' + h.account + ' 残高 ' + (d > 0 ? '＋' : '−') + nf.format(Math.abs(d)) + '円）' : '')); return; }
        inc.month = ym; inc.amount = v; save(); renderKeep(); toast('「' + inc.name + '」' + forLab(ym) + ' ' + nf.format(v) + '円を登録しました');
      });
      el.addEventListener('blur', () => { const v = parseAmount(el.value); if (!Number.isNaN(v)) el.value = yenTxt(v); });
    });
    main.querySelectorAll('[data-act="add"]').forEach(btn => btn.addEventListener('click', () => btn.dataset.kind === 'income' ? openIncAddSheet(meta.incNewKind) : openAddSheet(btn.dataset.kind)));
    main.querySelectorAll('[data-act="backup"]').forEach(b => b.addEventListener('click', doBackup));
    bindCloud();
    bindXfer();
    bindCycle();
    bindQuick();
    bindLines();
    bindHistory();
    main.querySelectorAll('[data-act="bulk"]').forEach(b => b.addEventListener('click', openBulk));
    main.querySelectorAll('[data-act="xfer-undo"]').forEach(b => b.addEventListener('click', () => {
      const t = (state.transfers || []).find(x => x.id === b.closest('[data-xid]').dataset.xid); if (!t) return;
      confirmSheet('この移動を取り消しますか？', '<p class="sub" style="margin:0">' + esc(tLabel(t, 'from')) + ' → ' + esc(tLabel(t, 'to')) + '　' + nf.format(t.amount) + '円' + (t.fee ? '（手数料 ' + nf.format(t.fee) + '円）' : '') + '<br>両方の口座の残高を、移動する前に戻します。</p>', '取り消す', () => {
        applyTransfer(t, -1); renderKeep(); toast('取り消しました');
      });
    }));
    main.querySelectorAll('[data-act="snooze"]').forEach(b => b.addEventListener('click', () => { meta.snoozeUntil = new Date(Date.now() + 7 * 86400000).toISOString(); saveMeta(); renderKeep(); toast('1週間後にまたお知らせします'); }));
    const be = $('#backup-every'); if (be) be.addEventListener('change', () => { meta.backupEvery = Number(be.value); meta.snoozeUntil = null; saveMeta(); toast(meta.backupEvery ? 'お知らせ：' + be.options[be.selectedIndex].text : 'バックアップのお知らせを止めました'); });
    main.querySelectorAll('[data-act="hist-restore"]').forEach(b => b.addEventListener('click', () => {
      const h = readHistory()[Number(b.closest('[data-hist]').dataset.hist)]; if (!h) return;
      restoreBooksData(h.data, h.label);
    }));
    main.querySelectorAll('[data-reorder]').forEach(b => b.addEventListener('click', () => {
      meta.reorder = meta.reorder === b.dataset.reorder ? null : b.dataset.reorder; saveMeta(); renderKeep();
    }));
    main.querySelectorAll('.orow [data-mv]').forEach(b => b.addEventListener('click', () => {
      const row = b.closest('.orow'); moveItem(row.dataset.group, row.dataset.key, Number(b.dataset.mv));
    }));
    const go = (stab, kind) => { if (stab === 'acc' || stab === 'books') { meta.page = 'balance'; meta.btab = stab; } else { meta.page = 'settings'; meta.stab = stab; } if (kind) meta.qkind = kind; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0); };
    main.querySelectorAll('[data-act="go-acc"]').forEach(b => b.addEventListener('click', () => go('acc')));
    // 支出・収入は下のタブのページで登録・編集する
    main.querySelectorAll('[data-act="go-out"]').forEach(b => b.addEventListener('click', () => { meta.page = 'variable'; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0); }));
    main.querySelectorAll('[data-act="go-in"]').forEach(b => b.addEventListener('click', () => { meta.page = 'income'; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0); }));
    bindTotal(); bindUpcoming(); bindPanels(); bindPrepTop(); bindFlow(); bindSched(); bindBack();
    if ($('#ballist')) bindBalList();
    main.querySelectorAll('[data-gobal]').forEach(b => b.addEventListener('click', () => goBalance(b.dataset.gobal)));
    main.querySelectorAll('[data-goto]').forEach(b => b.addEventListener('click', () => { meta.page = b.dataset.goto; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0); }));
    main.querySelectorAll('[data-outtab]').forEach(b => b.addEventListener('click', () => { if (meta.page === b.dataset.outtab) return; meta.page = b.dataset.outtab; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0); }));
    main.querySelectorAll('[data-act="go-close"]').forEach(b => b.addEventListener('click', () => { go('books'); const c = $('#closecard'); if (c) c.scrollIntoView({ block: 'start' }); }));
    main.querySelectorAll('[data-act="sample-clear"]').forEach(b => b.addEventListener('click', () => confirmSheet('サンプルを消しますか？', '<p class="sub" style="margin:0">サンプルの口座・支出・収入をすべて消して、空の状態からはじめます。</p>', '消してはじめる', () => {
      state = emptyState(); meta.page = 'prep'; saveMeta(); save(); renderAll(); window.scrollTo(0, 0); toast('空の状態になりました');
    }, true)));
    main.querySelectorAll('[data-act="wipe"]').forEach(b => b.addEventListener('click', () => confirmSheet('すべてのデータを消しますか？', '<p class="flag" style="margin:0">口座・支出・収入・残高がすべて消え、元に戻せません。</p>', 'すべて消す', () => {
      try { (books ? books.list : [{ id: 'main' }]).forEach(b => localStorage.removeItem(dataKey(b.id))); localStorage.removeItem(BOOKS); } catch (e) { /* 消せなくても画面は初期化する */ }
      books = null;
      try { localStorage.removeItem(HISTORY); } catch (e) { /* 履歴も消す */ }
      state = null; meta = { lastBackupAt: meta.lastBackupAt, backupEvery: meta.backupEvery, theme: meta.theme }; saveMeta(); renderAll(); window.scrollTo(0, 0); $('#saved').textContent = ''; toast('すべてのデータを消しました');
    }, true)));
    bindSettings();
    bindRestore();
  }
  function bindBalances() {
    main.querySelectorAll('[data-bal]').forEach(el => {
      const name = el.dataset.bal; const b = state.balances[name] || (state.balances[name] = { amount: null, updatedAt: null });
      el.addEventListener('input', () => onAmountInput(el, () => b.amount, v => { b.amount = v; b.updatedAt = new Date().toISOString(); }));
      el.addEventListener('blur', () => { const v = parseAmount(el.value); if (!Number.isNaN(v)) el.value = yenTxt(v); });
    });
  }
  function bindCloud() {
    main.querySelectorAll('[data-act="cloud-restore"]').forEach(b => b.addEventListener('click', async () => {
      const d = await N.cloudLoad() || cloud.data;
      if (!d) { toast('iCloudのバックアップが見つかりません'); return; }
      restoreBooksData(d, 'iCloudのバックアップ（' + (d.exportedAt ? stampText(d.exportedAt).replace('更新：', '') : '') + '）');
    }));
  }
  function bindWelcome() {
    bindCloud();
    bindRestore();
    const se = main.querySelector('[data-act="start-empty"]'); if (se) se.addEventListener('click', () => { ensureBooks(); state = emptyState(); meta.page = 'prep'; saveMeta(); save(); renderAll(); });
    const ss = main.querySelector('[data-act="start-sample"]'); if (ss) ss.addEventListener('click', () => { ensureBooks(); state = sampleState(); meta.page = 'prep'; saveMeta(); save(); renderAll(); toast('サンプルデータを表示しました'); });
    main.querySelectorAll('[data-act="help"]').forEach(b => b.addEventListener('click', showHelp));
  }
  function bindRestore() { const f = $('#restoreFile'); if (f) f.addEventListener('change', onRestoreFile); }

  /** 開いている編集欄とスクロール位置を保ったまま描き直す */
  function renderKeep() {
    const y = window.scrollY;
    const open = [...main.querySelectorAll('[data-editor]:not([hidden])')].map(e => e.closest('.row').dataset.id);
    renderAll();
    open.forEach(id => { const r = main.querySelector('.row[data-id="' + id + '"] [data-editor]'); if (r) r.hidden = false; });
    window.scrollTo(0, y);
  }

  /* ---------- 電卓（変動費などの金額をその場で計算して入れる） ---------- */
  const CALC_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="5" y="3" width="14" height="18" rx="2.5"/><rect x="8" y="6" width="8" height="3.2" rx=".8"/><path d="M8.5 13h.01M12 13h.01M15.5 13h.01M8.5 16.5h.01M12 16.5h.01M15.5 16.5h.01" stroke-width="2.4"/></svg>';
  const OPS = { '+': '＋', '-': '−', '*': '×', '/': '÷' };
  /** 式（数字と + - * /）を計算する。掛け算・割り算を先に。作れない式は null */
  function calcEval(toks) {
    const t = toks.slice(); if (!t.length) return null;
    if (OPS[t[t.length - 1]]) t.pop();
    if (!t.length) return null;
    const nums = [], ops = [];
    for (let i = 0; i < t.length; i++) {
      if (i % 2 === 0) { const n = Number(t[i]); if (!isFinite(n)) return null; nums.push(n); } else ops.push(t[i]);
    }
    const n2 = [nums[0]], o2 = [];
    for (let i = 0; i < ops.length; i++) {
      const b = nums[i + 1];
      if (ops[i] === '*') n2[n2.length - 1] *= b;
      else if (ops[i] === '/') { if (b === 0) return null; n2[n2.length - 1] /= b; }
      else { o2.push(ops[i]); n2.push(b); }
    }
    let v = n2[0]; for (let i = 0; i < o2.length; i++) v = o2[i] === '+' ? v + n2[i + 1] : v - n2[i + 1];
    return Math.round(v * 1e6) / 1e6;
  }
  /** 電卓を出す場所：記録の追加などの画面の上に重ねるときは、別の入れ物を使う */
  function calcLayer(inp) {
    if (!inp.closest('#modal')) return $('#modal');
    let m2 = $('#modal2'); if (!m2) { m2 = document.createElement('div'); m2.id = 'modal2'; m2.className = 'modal'; m2.hidden = true; m2.style.zIndex = '60'; $('#modal').after(m2); }
    return m2;
  }
  function openCalc(inp, name, hint) {
    const m = calcLayer(inp);
    const cur = parseAmount(inp.value);
    let toks = (cur != null && !Number.isNaN(cur)) ? [String(cur)] : [];
    let fresh = toks.length > 0; // 最初の数字は打つと置きかわる
    const keys = [['C', 'clr'], ['⌫', 'bs'], ['÷', '/'], ['×', '*'], ['7'], ['8'], ['9'], ['−', '-'], ['4'], ['5'], ['6'], ['＋', '+'], ['1'], ['2'], ['3'], ['=', 'eq'], ['0'], ['00'], ['.', 'dot']];
    m.innerHTML = '<div class="sheet calc" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">電卓<span class="sub">　' + esc(name) + '</span></h2>' +
      '<div class="calc-disp"><div class="calc-expr" id="cExpr"></div><div class="calc-res" id="cRes" aria-live="polite"></div></div>' +
      '<div class="calc-keys">' + keys.map(k => '<button type="button" data-k="' + (k[1] || k[0]) + '" class="' + (OPS[k[1]] ? 'op' : k[1] === 'eq' ? 'eq' : k[1] === 'clr' || k[1] === 'bs' ? 'fn' : '') + '">' + k[0] + '</button>').join('') + '</div>' +
      '<div class="btnrow"><button id="mCancel">やめる</button><button id="mOk" class="primary">この金額にする</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    const result = () => calcEval(toks);
    const draw = () => {
      m.querySelector('#cExpr').textContent = toks.length ? toks.map(x => OPS[x] ? ' ' + OPS[x] + ' ' : (x.indexOf('.') >= 0 ? x : nf.format(Number(x)))).join('') : '0';
      const v = result(); const r = m.querySelector('#cRes');
      if (v == null) { r.textContent = toks.length ? '計算できません' : '0円'; r.classList.toggle('bad', !!toks.length); }
      else { const y = Math.round(v); r.textContent = '= ' + nf.format(y) + '円' + (y !== v ? '（四捨五入）' : ''); r.classList.toggle('bad', y < 0); }
      const ok = m.querySelector('#mOk'); const y = v == null ? null : Math.round(v);
      ok.disabled = toks.length > 0 && (y == null || y < 0);
    };
    const press = k => {
      const last = toks[toks.length - 1]; const isOp = x => !!OPS[x];
      if (k === 'clr') { toks = []; fresh = false; }
      else if (k === 'bs') { fresh = false; if (!toks.length) return; if (isOp(last)) toks.pop(); else { const s2 = last.slice(0, -1); if (s2 === '' || s2 === '-') toks.pop(); else toks[toks.length - 1] = s2; } }
      else if (k === 'eq') { const v = result(); if (v != null) { toks = [String(v)]; fresh = true; } }
      else if (OPS[k]) { fresh = false; if (!toks.length) return; if (isOp(last)) toks[toks.length - 1] = k; else toks.push(k); }
      else { // 数字・00・小数点
        if (fresh) { toks = []; fresh = false; }
        const l2 = toks[toks.length - 1];
        if (!toks.length || isOp(l2)) toks.push(k === 'dot' ? '0.' : k === '00' ? '0' : k);
        else if (k === 'dot') { if (l2.indexOf('.') < 0) toks[toks.length - 1] = l2 + '.'; }
        else if (l2 === '0') toks[toks.length - 1] = k === '00' ? '0' : k;
        else if (l2.replace('.', '').length < 12) toks[toks.length - 1] = l2 + k;
      }
      draw();
    };
    m.querySelector('.calc-keys').addEventListener('click', e => { const b = e.target.closest('[data-k]'); if (b) press(b.dataset.k); });
    m.querySelector('#mCancel').onclick = close;
    m.onclick = e => { if (e.target === m) close(); };
    m.querySelector('#mOk').onclick = () => {
      const v = result(); const y = toks.length ? (v == null ? null : Math.round(v)) : null;
      if (toks.length && (y == null || y < 0)) return;
      close();
      inp.value = y == null ? '' : String(y);
      inp.dispatchEvent(new Event('input', { bubbles: true })); // 保存・計算は通常の入力と同じ流れ
      inp.dispatchEvent(new Event('blur'));
      toast('「' + name + '」に ' + (y == null ? '未入力' : nf.format(y) + '円') + ' を入れました' + (hint || ''));
    };
    draw();
  }

  /* ---------- 今開いている帳簿（帳簿の切り替えが画面の外に出たら上に小さく出す） ---------- */
  function syncPill() {
    const p = $('#bookPill'); if (!p) return;
    const bk = $('#books');
    const show = !!(state && books && books.list.length > 1 && !bk.hidden && bk.getBoundingClientRect().bottom < 4);
    if (show) {
      const i = books.list.findIndex(b => b.id === books.current); const b = books.list[i];
      const name = b ? b.name : '';
      if (p._k !== books.current + name) { p._k = books.current + name; p.className = 'bookpill b' + ((i < 0 ? 0 : i) % 5); p.innerHTML = '<span class="dot" aria-hidden="true"></span><span class="lbl">帳簿</span>' + esc(name) + '<span class="chev" aria-hidden="true">▾</span>'; p.setAttribute('aria-label', '開いている帳簿：' + name + '（タップで切り替え）'); }
    }
    p.hidden = !show;
  }
  function openBookSwitch() {
    const m = $('#modal');
    m.innerHTML = '<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">帳簿を切り替える</h2>' +
      '<div class="bookpick">' + books.list.map((b, i) => '<button class="book b' + (i % 5) + (b.id === books.current ? ' on' : '') + '" data-pick="' + esc(b.id) + '">' + esc(b.name) + (b.id === books.current ? '<span class="sub">（開いています）</span>' : '') + '</button>').join('') + '</div>' +
      '<div class="btnrow"><button id="mCancel">閉じる</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    m.querySelectorAll('[data-pick]').forEach(x => x.addEventListener('click', () => {
      const id = x.dataset.pick; close();
      if (id !== books.current) switchBook(id, true); // 今のページのまま帳簿だけ切り替える
    }));
  }

  /* ---------- 確認シート（ブラウザ標準の確認ダイアログは使わない） ---------- */
  function confirmSheet(title, bodyHTML, okLabel, onOk, danger) {
    const m = $('#modal');
    m.innerHTML = '<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">' + esc(title) + '</h2>' + bodyHTML +
      '<div class="btnrow"><button id="mCancel">' + (okLabel ? 'やめる' : '閉じる') + '</button>' + (okLabel ? '<button id="mOk" class="' + (danger ? 'danger' : 'primary') + '">' + esc(okLabel) + '</button>' : '') + '</div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close;
    m.onclick = e => { if (e.target === m) close(); };
    if (okLabel) $('#mOk').onclick = () => { close(); onOk(); };
    $('#mCancel').focus({ preventScroll: true }); // 下のボタンに合わせて画面が下へ動かないように
    const sh = m.querySelector('.sheet'); if (sh) sh.scrollTop = 0; m.scrollTop = 0;
  }

  /* ---------- 口座間の移動（帳簿をまたいでも・非表示の口座も） ---------- */
  const SEP = '\u0001';
  function bookName(id) { const b = books && books.list.find(x => x.id === id); return b ? b.name : ''; }
  function getBookData(id) { return id === books.current ? state : (readBook(id) || emptyState()); }
  function putBookData(id, d) {
    if (id === books.current) { state = d; save(); return; }
    try { localStorage.setItem(dataKey(id), JSON.stringify(d)); } catch (e) { toast('保存できませんでした'); }
  }
  /** 全帳簿の口座の一覧（残高・締めまでの必要額・余り） */
  function accountCatalog() {
    ensureBooks();
    const T = today(); const out = [];
    for (const bk of books.list) {
      const d = getBookData(bk.id); let r = null;
      try { r = C.compute(d, T); } catch (e) { r = null; }
      for (const name of d.accounts) {
        const bank = r && r.banks.find(x => x.name === name);
        const bal = (d.balances[name] || {}).amount; const balance = bal == null ? null : Number(bal);
        const due = bank ? bank.due : 0;
        out.push({ key: bk.id + SEP + name, book: bk.id, bookName: bk.name, name, balance, due,
          surplus: balance == null ? 0 : Math.max(0, balance - due), shortfall: balance == null ? 0 : Math.max(0, due - balance),
          hidden: (d.hiddenAccounts || []).includes(name), excluded: (d.excludeSurplus || []).includes(name),
          firstNeed: bank ? bank.firstNeed : null, closing: r ? r.closing : null });
      }
    }
    return out;
  }
  function accLabel(c, many) { return (many && c.book !== books.current ? c.bookName + '・' : '') + c.name; }
  function tLabel(t, side) {
    const bk = side === 'from' ? (t.fromBook || books.current) : (t.toBook || books.current);
    const nm = side === 'from' ? t.from : t.to;
    return (bk !== books.current ? bookName(bk) + '・' : '') + nm;
  }
  function transfersHTML() {
    const list = (state.transfers || []).filter(t => !t.undone).slice(0, 5);
    if (!list.length) return '';
    return '<div class="xferlog"><b>最近の移動</b>' + list.map(t => '<div class="xrow" data-xid="' + esc(t.id) + '"><span class="grow"><span class="sub">' + (t.at ? stampText(t.at).replace('更新：', '') : '') + '</span><br>' +
      esc(tLabel(t, 'from')) + ' → ' + esc(tLabel(t, 'to')) + '　<b class="num">' + nf.format(t.amount) + '円</b>' + (t.fee ? '<span class="sub">（手数料 ' + nf.format(t.fee) + '円' + (t.feeFrom === 'amount' ? '・移動額から' : '') + '）</span>' : '') + '</span>' +
      '<button class="small" data-act="xfer-undo">取り消す</button></div>').join('') + '</div>';
  }
  /** 移動を反映（sign=1 記録 / -1 取り消し）。関係する帳簿の残高と記録をまとめて更新 */
  function applyTransfer(t, sign) {
    const fb = t.fromBook || books.current, tb = t.toBook || books.current;
    const ids = Array.from(new Set([fb, tb]));
    const data = {}; ids.forEach(id => { data[id] = getBookData(id); });
    const now = new Date().toISOString();
    const bal = (d, a) => d.balances[a] || (d.balances[a] = { amount: null, updatedAt: null });
    const outAmt = t.amount + (t.feeFrom === 'source' ? t.fee : 0), inAmt = t.amount - (t.feeFrom === 'amount' ? t.fee : 0);
    const A = bal(data[fb], t.from), B = bal(data[tb], t.to);
    A.amount = (A.amount || 0) - sign * outAmt; A.updatedAt = now;
    B.amount = (B.amount || 0) + sign * inAmt; B.updatedAt = now;
    ids.forEach(id => {
      const d = data[id]; d.transfers = d.transfers || [];
      if (sign > 0) d.transfers = [Object.assign({}, t)].concat(d.transfers).slice(0, 30);
      else d.transfers.forEach(x => { if (x.id === t.id) x.undone = true; });
    });
    ids.filter(id => id !== books.current).forEach(id => putBookData(id, data[id]));
    if (ids.includes(books.current)) save();
  }
  function feeKey(f, t) { return f + '→' + t; }
  function openTransfer(toName, fromName) {
    const cat = accountCatalog(); const many = books.list.length > 1;
    const by = k => cat.find(c => c.key === k);
    const fromKey0 = fromName ? books.current + SEP + fromName : '';
    let toKey = toName ? books.current + SEP + toName : '';
    if (!toKey && fromKey0) {
      // この口座から移すとき：この帳簿でいちばん引落の近い不足口座を移動先の候補にする
      const cand = cat.filter(c => c.book === books.current && !c.hidden && c.shortfall > 0 && c.key !== fromKey0)
        .sort((a, b) => (a.firstNeed ? C.serial(a.firstNeed) : Infinity) - (b.firstNeed ? C.serial(b.firstNeed) : Infinity))[0];
      if (cand) toKey = cand.key;
    }
    const to = by(toKey);
    const srcs = cat.filter(c => c.key !== toKey).sort((x, y) => (x.book === books.current ? 0 : 1) - (y.book === books.current ? 0 : 1) || y.surplus - x.surplus);
    // 「残高移動」から開いたとき（口座の指定なし）は、移動元も移動先も選ぶところから
    const from = fromKey0 ? by(fromKey0) : toKey ? srcs.find(c => c.book === books.current && c.surplus > 0 && !c.hidden) : null;
    // 金額の初期値：移動先の不足（この口座から移すときは、余りを超えない範囲）
    let need = to ? to.shortfall : 0;
    if (fromKey0 && from && need) need = Math.min(need, Math.max(0, from.surplus));
    const lbl = c => esc(c.name) + (c.hidden ? '（非表示）' : '') + (c.balance != null ? '（残高 ' + nf.format(c.balance) + '円' + (c.surplus > 0 ? '・余り ' + nf.format(c.surplus) + '円' : '') + '）' : '（残高未入力）');
    const opts = (list, sel) => {
      let h = '<option value="">選ぶ</option>';
      for (const bk of books.list) {
        const items = list.filter(c => c.book === bk.id); if (!items.length) continue;
        if (many) h += '<optgroup label="' + esc(bk.name) + '">';
        h += items.map(c => '<option value="' + esc(c.key) + '"' + (c.key === sel ? ' selected' : '') + '>' + lbl(c) + '</option>').join('');
        if (many) h += '</optgroup>';
      }
      return h;
    };
    const fees = meta.fees || {};
    const fee0 = from && toKey ? (fees[feeKey(from.key, toKey)] || 0) : 0;
    const m = $('#modal');
    m.innerHTML = '<div class="sheet form xsheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">口座間で移す</h2>' +
      (fromKey0 ? '<p class="sub" style="margin:0"><b>' + esc(fromName) + '</b> からほかの口座へ移します。' + (to ? 'いちばん引落の近い不足口座を移動先にしています。' : '') + '</p>' : '') +
      '<p class="sub" style="margin:0">実際に振り込んだ・移した後に「移動する」を押すと、両方の口座の残高が書きかわります。' + (many ? 'ほかの帳簿の口座や、非表示の口座も選べます。' : '非表示の口座も選べます。') + '</p>' +
      '<label>移動元<select id="x-from">' + opts(srcs, from ? from.key : '') + '</select></label>' +
      '<label>移動先<select id="x-to">' + opts(cat, toKey) + '</select></label>' +
      '<label>移す金額' + (need ? '<span class="sub">（締めまでの不足 ' + nf.format(need) + '円）</span>' : '') + '<input class="amount wide" id="x-amt" inputmode="numeric" enterkeyhint="done" autocomplete="off" value="' + (need ? yenTxt(need) : '') + '" placeholder="0"></label>' +
      '<div class="two"><label>手数料<input class="amount wide" id="x-fee" inputmode="numeric" enterkeyhint="done" autocomplete="off" value="' + (fee0 ? yenTxt(fee0) : '') + '" placeholder="0"></label>' +
      '<label>手数料の引かれ方<select id="x-feefrom"><option value="source"' + (meta.feeFrom !== 'amount' ? ' selected' : '') + '>移動元から引く</option><option value="amount"' + (meta.feeFrom === 'amount' ? ' selected' : '') + '>移す額から引く</option></select></label></div>' +
      '<div class="xprev" id="x-prev"></div>' +
      '<div class="btnrow"><button id="mCancel">やめる</button><button id="mOk" class="primary">移動する</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close;
    m.onclick = e => { if (e.target === m) close(); };
    const read = () => ({ from: $('#x-from').value, to: $('#x-to').value, amount: parseAmount($('#x-amt').value), fee: (v => v == null ? 0 : v)(parseAmount($('#x-fee').value)), feeFrom: $('#x-feefrom').value === 'amount' ? 'amount' : 'source' });
    const judge = (bal, due) => bal == null ? '' : bal - due >= 0 ? '<span class="okc">締めまで 余り ' + nf.format(bal - due) + '円</span>' : '<span class="ngc">締めまで 不足 ' + nf.format(due - bal) + '円</span>';
    const prev = () => {
      const x = read(); const el = $('#x-prev');
      const f = by(x.from), t = by(x.to);
      if (!f || !t || x.from === x.to || !(x.amount > 0) || Number.isNaN(x.fee)) { el.innerHTML = '<span class="sub">移動元・移動先・金額を入れると、移動後の残高が出ます</span>'; return x; }
      const outAmt = x.amount + (x.feeFrom === 'source' ? x.fee : 0), inAmt = x.amount - (x.feeFrom === 'amount' ? x.fee : 0);
      const after = f.balance == null ? null : f.balance - outAmt, tb = t.balance == null ? 0 : t.balance;
      el.innerHTML = '<div><b>' + esc(accLabel(f, true)) + '</b>：' + (f.balance == null ? '残高未入力' : nf.format(f.balance) + ' → <b class="num">' + nf.format(after) + '円</b>') + '（−' + nf.format(outAmt) + '）<br>' + judge(after, f.due) + '</div>' +
        '<div><b>' + esc(accLabel(t, true)) + '</b>：' + nf.format(tb) + ' → <b class="num">' + nf.format(tb + inAmt) + '円</b>（＋' + nf.format(inAmt) + '）<br>' + judge(tb + inAmt, t.due) + '</div>' +
        (f.book !== t.book ? '<p class="sub" style="margin:0">帳簿「' + esc(f.bookName) + '」から帳簿「' + esc(t.bookName) + '」への移動です。両方の帳簿に記録が残ります。</p>' : '') +
        (f.balance == null ? '<p class="flag" style="margin:0">移動元の残高が未入力です。先に残高を入力してください。</p>' : '') + (after != null && after < 0 ? '<p class="flag" style="margin:0">移動元の残高がマイナスになります。</p>' : '');
      return x;
    };
    ['#x-from', '#x-to', '#x-feefrom'].forEach(id => $(id).addEventListener('change', () => {
      if (id !== '#x-feefrom') { const fv = (meta.fees || {})[feeKey($('#x-from').value, $('#x-to').value)]; if (fv != null) $('#x-fee').value = yenTxt(fv); }
      prev();
    }));
    ['#x-amt', '#x-fee'].forEach(id => $(id).addEventListener('input', prev));
    prev();
    $('#mOk').onclick = () => {
      const x = prev(); const f = by(x.from), t = by(x.to);
      if (!f || !t) { toast('移動元と移動先を選んでください'); return; }
      if (x.from === x.to) { toast('移動元と移動先が同じです'); return; }
      if (Number.isNaN(x.amount) || !(x.amount > 0)) { toast('移す金額を数字で入力してください'); return; }
      if (Number.isNaN(x.fee)) { toast('手数料は数字で入力してください'); return; }
      if (x.feeFrom === 'amount' && x.fee >= x.amount) { toast('手数料が移す金額以上です'); return; }
      if (f.balance == null) { toast('移動元の残高を先に入力してください'); return; }
      const tr = { id: uid('t'), at: new Date().toISOString(), undone: false, fromBook: f.book, from: f.name, toBook: t.book, to: t.name, amount: x.amount, fee: x.fee, feeFrom: x.feeFrom };
      applyTransfer(tr, 1);
      meta.fees = Object.assign({}, meta.fees, { [feeKey(x.from, x.to)]: x.fee }); meta.feeFrom = x.feeFrom; saveMeta();
      close(); renderKeep(); toast(accLabel(f, true) + ' → ' + accLabel(t, true) + '：' + nf.format(x.amount) + '円を移しました');
    };
    (toKey ? $('#x-amt') : $('#x-to')).focus();
    if (fromKey0 && !toKey) toast('「' + fromName + '」から移します。移動先を選んでください');
  }

  /** 不足をまとめて解消：余りのある口座から、不足している口座へ移す案を作る */
  function openBulk() {
    const cat = accountCatalog(); const many = books.list.length > 1;
    const useOthers = !!meta.bulkOthers;
    const short = cat.filter(c => c.book === books.current && !c.hidden && c.shortfall > 0)
      .sort((a, b) => (a.firstNeed ? C.serial(a.firstNeed) : Infinity) - (b.firstNeed ? C.serial(b.firstNeed) : Infinity));
    const srcs = cat.filter(c => c.surplus > 0 && !c.hidden && !c.excluded && (useOthers || c.book === books.current))
      .map(c => Object.assign({ left: c.surplus }, c)).sort((a, b) => b.surplus - a.surplus);
    const fees = meta.fees || {}, feeFrom = meta.feeFrom === 'amount' ? 'amount' : 'source';
    const plan = []; let uncovered = 0;
    for (const d of short) {
      let need = d.shortfall;
      for (const s of srcs) {
        if (need <= 0) break;
        if (s.key === d.key || s.left <= 0) continue;
        const fee = fees[feeKey(s.key, d.key)] || 0;
        // 手数料込みで移せる額
        const send = feeFrom === 'source' ? Math.min(need, s.left - fee) : Math.min(need + fee, s.left);
        if (send <= (feeFrom === 'amount' ? fee : 0)) continue;
        s.left -= send + (feeFrom === 'source' ? fee : 0);
        need -= send - (feeFrom === 'amount' ? fee : 0);
        plan.push({ from: s, to: d, amount: send, fee });
      }
      if (need > 0) uncovered += need;
    }
    const rows = plan.map((p, i) => '<div class="brow" data-i="' + i + '"><label class="check"><input type="checkbox" checked data-use></label>' +
      '<div class="grow"><div><b>' + esc(accLabel(p.from, many)) + '</b> → <b>' + esc(accLabel(p.to, many)) + '</b></div>' +
      '<div class="two"><label>金額<input class="amount wide" inputmode="numeric" data-amt value="' + yenTxt(p.amount) + '"></label><label>手数料<input class="amount wide" inputmode="numeric" data-fee value="' + (p.fee ? yenTxt(p.fee) : '') + '" placeholder="0"></label></div></div></div>').join('');
    const m = $('#modal');
    m.innerHTML = '<div class="sheet form xsheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">不足をまとめて解消</h2>' +
      '<p class="sub" style="margin:0">余りの多い口座から、引落の近い口座の順に移す案です。実際に振り込んだあとで「チェックした移動を実行」を押すと、残高が書きかわります。手数料は口座の組み合わせごとに前回の金額が入ります（' + (feeFrom === 'source' ? '移動元から引く' : '移す額から引く') + '）。</p>' +
      (many ? '<label class="check"><input type="checkbox" id="b-others"' + (useOthers ? ' checked' : '') + '>ほかの帳簿の余りも使う</label>' : '') +
      (plan.length ? '<div class="blist">' + rows + '</div>' : '<p class="sub" style="margin:0">' + (short.length ? '移せる余りがありません。' : '不足している口座はありません。') + '</p>') +
      (uncovered > 0 ? '<p class="flag" style="margin:0">余りでまかなえない不足が ' + nf.format(uncovered) + '円 あります。</p>' : '') +
      '<div class="btnrow"><button id="mCancel">やめる</button>' + (plan.length ? '<button id="mOk" class="primary">チェックした移動を実行</button>' : '') + '</div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close;
    m.onclick = e => { if (e.target === m) close(); };
    const bo = $('#b-others'); if (bo) bo.addEventListener('change', () => { meta.bulkOthers = bo.checked; saveMeta(); openBulk(); });
    if (!plan.length) return;
    $('#mOk').onclick = () => {
      const picks = [];
      for (const row of m.querySelectorAll('.brow')) {
        if (!row.querySelector('[data-use]').checked) continue;
        const p = plan[Number(row.dataset.i)];
        const amt = parseAmount(row.querySelector('[data-amt]').value), fee = (v => v == null ? 0 : v)(parseAmount(row.querySelector('[data-fee]').value));
        if (Number.isNaN(amt) || !(amt > 0) || Number.isNaN(fee)) { toast('金額・手数料は数字で入力してください'); return; }
        if (feeFrom === 'amount' && fee >= amt) { toast('手数料が移す金額以上の行があります'); return; }
        picks.push({ p, amt, fee });
      }
      if (!picks.length) { toast('実行する移動を選んでください'); return; }
      const at = new Date().toISOString();
      for (const k of picks) {
        applyTransfer({ id: uid('t'), at, undone: false, fromBook: k.p.from.book, from: k.p.from.name, toBook: k.p.to.book, to: k.p.to.name, amount: k.amt, fee: k.fee, feeFrom }, 1);
        meta.fees = Object.assign({}, meta.fees, { [feeKey(k.p.from.key, k.p.to.key)]: k.fee });
      }
      saveMeta(); close(); renderKeep(); toast(picks.length + '件の移動を実行しました');
    };
  }

  function bindCycle() {
    main.querySelectorAll('[data-cyc]').forEach(b => b.addEventListener('click', () => {
      cycleOffset = Math.max(-12, Math.min(12, cycleOffset + Number(b.dataset.cyc)));
      const el = $('#cycleSec'); if (el) { el.outerHTML = cycleHTML(); bindCycle(); }
    }));
  }

  /* ---------- 引き落としの記録 ---------- */
  function isoToday() { return isoOf(today()); }
  function isoToObj(iso) { const [y, m, d] = iso.split('-').map(Number); return { y, m, d }; }
  /** 引落日が来た分を自動で記録する（初めて使った日から。消した記録は作り直さない） */
  /** 今日の引き落としは、その日に追加・変更したものも記録にそろえる（「引落完了」を押せるように） */
  function syncToday(iso, hiddenAcc, kinds) {
    const T = isoToObj(iso); let added = 0;
    const live = new Set();
    for (const [k, label] of kinds) {
      for (const it of (state[k] || [])) {
        if (it.hidden || hiddenAcc.has(it.account) || !state.accounts.includes(it.account)) continue;
        for (const o of C.occurrencesIn(it, T, T, false)) {
          const amt = C.amountFor(it, o); if (amt === 0) continue;
          live.add(it.id);
          const h = state.history.find(x => x.src === it.id && x.date === iso);
          if (!h) { state.history.push({ id: uid('h'), date: iso, name: it.name, account: it.account, amount: amt, kind: label, src: it.id, auto: true, edited: false }); added++; }
          else if (h.auto && !h.paid && !h.edited && (h.name !== it.name || h.account !== it.account || h.amount !== amt)) { Object.assign(h, { name: it.name, account: it.account, amount: amt, kind: label }); added++; }
        }
      }
    }
    // 今日の予定から外れたもの（削除・日付の変更など）で、まだ完了にしていない記録は消す
    const before = state.history.length;
    state.history = state.history.filter(h => !(h.date === iso && h.auto && !h.paid && !h.edited && h.src && !live.has(h.src)));
    return added + (before - state.history.length);
  }
  function recordPast() {
    if (!state) return;
    const T = today(), iso = isoOf(T);
    state.history = state.history || [];
    if (!state.historySince) { state.historySince = iso; }
    const startIso = state.historyUntil ? isoOf(C.addDays(isoToObj(state.historyUntil), 1)) : state.historySince;
    const newDay = startIso <= iso;
    const from = isoToObj(startIso);
    const hiddenAcc = new Set(state.hiddenAccounts || []);
    const kinds = [['variable', '変動費'], ['fixed', '固定費'], ['once', '1回のみ']];
    let added = 0;
    if (newDay) for (const [k, label] of kinds) {
      for (const it of (state[k] || [])) {
        if (it.hidden || hiddenAcc.has(it.account) || !state.accounts.includes(it.account)) continue;
        for (const o of C.occurrencesIn(it, from, T, false)) {
          const amt = C.amountFor(it, o);
          if (amt === 0) continue;
          state.history.push({ id: uid('h'), date: isoOf(o), name: it.name, account: it.account, amount: amt, kind: label, src: it.id, auto: true, edited: false });
          added++;
        }
      }
    }
    state.historyUntil = iso;
    added += syncToday(iso, hiddenAcc, kinds);
    if (added) state.history.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
    if (!newDay && !added) return; // 今日の分はもう記録済みで、変わったところもない
    deductPast(iso);
    recordIncome(iso);
    save();
  }
  /** 引落日が過ぎた引き落としを、口座の残高から一度だけ引く（この機能を入れた日以降の引落が対象） */
  function localIso(ts) { const d = new Date(ts); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function deductPast(todayIso) {
    if (!state.deductSince) state.deductSince = todayIso;
    if (state.autoDeduct === false) return;
    const done = {}, skip = {};
    for (const h of state.history || []) {
      if (!h.auto || h.deductChecked || h.paid || h.date < state.deductSince || h.date >= todayIso) continue; // 引落日の翌日になったら引く（当日は「引落完了」を押して引く）
      h.deductChecked = true;
      if (h.amount == null || h.amount === 0) continue;
      const b = state.balances[h.account];
      if (!b || b.amount == null) continue;
      if (b.updatedAt && localIso(b.updatedAt) >= h.date) continue; // 引落日以降に残高を入れ直している
      if (b.amount < h.amount) { h.lackSkip = true; skip[h.account] = (skip[h.account] || 0) + h.amount; continue; } // 残高不足：引き落とされていないはずなので引かない
      b.amount -= h.amount; h.deducted = true; h.paid = true; // 過ぎた日の分は引落完了の扱い
      done[h.account] = (done[h.account] || 0) + h.amount;
    }
    const keys = Object.keys(done), sk = Object.keys(skip);
    const msg = (keys.length ? '引き落としの分を残高から引きました：' + keys.map(k => k + ' −' + nf.format(done[k]) + '円').join('、') : '') +
      (sk.length ? (keys.length ? '\n' : '') + '残高が足りないため引きませんでした：' + sk.map(k => k + ' ' + nf.format(skip[k]) + '円').join('、') + '（口座残高を確認してください）' : '');
    if (msg) setTimeout(() => toast(msg), 600);
  }
  /**
   * 変動費は「○月分」で管理する。
   * ・月が決まっていない項目は、次の引落の月にする（金額はそのまま）
   * ・選んだ月の引落が済んだら、次の月に進めて金額を空にする（済んだ分は記録に残っている）。0円はそのまま引き継ぐ
   */
  /** 変動費の「○月分」の引き落とし日が、もう過ぎているならその回（過ぎていなければ null） */
  function pastOccOfMonth(it, ym) {
    const T = today();
    const os = C.occurrencesIn(it, C.addDays(T, -400), C.addDays(T, -1), false);
    for (const o of os) { const n0 = o.orig || o; const n = it.nm ? C.addMonth(n0.y, n0.m, -it.nm) : n0; if (n.y + '-' + String(n.m).padStart(2, '0') === ym) return o; }
    return null;
  }
  /** 過ぎた月の金額を、収支の記録として入れる（残高は変えない） */
  function openLateAmount(it, o, keepYm) {
    const iso = isoOf(o); state.history = state.history || [];
    const h0 = state.history.find(h => h.src === it.id && h.date === iso);
    const ym = (() => { const n0 = o.orig || o; const n = it.nm ? C.addMonth(n0.y, n0.m, -it.nm) : n0; return n.m; })();
    const m = $('#modal');
    m.innerHTML = '<div class="sheet form" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">' + esc(it.name) + '（' + ym + '月分）</h2>' +
      '<p class="sub" style="margin:0">' + ym + '月分は ' + mdw(isoToObj(iso)) + ' にもう引き落とし日を過ぎています。金額は収支の記録として残します（口座の残高は変わりません）。</p>' +
      '<label>引き落とされた金額<input class="amount wide" id="la-amt" inputmode="numeric" enterkeyhint="done" autocomplete="off" value="' + yenTxt(h0 ? h0.amount : null) + '" placeholder="未入力"></label>' +
      '<div class="btnrow"><button id="mCancel">やめる</button><button id="mOk" class="primary">記録する</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    const inp = $('#la-amt'); setTimeout(() => { try { inp.focus(); } catch (e) {} }, 50);
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') $('#mOk').click(); });
    $('#mOk').onclick = () => {
      const v = parseAmount(inp.value);
      if (Number.isNaN(v)) { toast('金額は数字で入力してください'); return; }
      if (h0) { h0.amount = v; h0.edited = true; }
      else state.history.push({ id: uid('h'), date: iso, name: it.name, account: it.account, amount: v, kind: '変動費', src: it.id, auto: false, edited: true });
      save(); close(); renderKeep();
      toast('「' + it.name + '」の' + ym + '月分を' + (v == null ? '未入力' : '¥' + nf.format(v)) + 'で記録しました（今の「' + (keepYm ? Number(keepYm.slice(5)) + '月分' : '') + '」はそのままです）');
    };
  }
  function rollVariable() {
    if (!state) return;
    const T = today(); let changed = 0;
    for (const it of state.variable || []) {
      const nd = C.nextDate(it, T); if (!nd) continue;
      const n0 = nd.orig || nd; const n = it.nm ? C.addMonth(n0.y, n0.m, -it.nm) : n0; const ym = n.y + '-' + String(n.m).padStart(2, '0');
      if (!it.month) { it.month = ym; changed++; }
      else if (it.month < ym) { it.month = ym; if (it.amount !== 0) { it.amount = null; it.updatedAt = null; } changed++; }
    }
    if (changed) save();
  }
  let histMonth = null; // 表示中の月（YYYY-MM）
  function ymOf(iso) { return iso.slice(0, 7); }
  function ymLabel(ym) { const [y, m] = ym.split('-').map(Number); return y + '年' + m + '月'; }
  function ymShift(ym, n) { const [y, m] = ym.split('-').map(Number); const t = C.addMonth(y, m, n); return t.y + '-' + String(t.m).padStart(2, '0'); }
  function historyHTML() {
    if (meta.histType === 'in') return incHistoryHTML();
    return histTabs() + histOutHTML();
  }
  function histTabs() {
    const t = meta.histType === 'in' ? 'in' : 'out';
    return '<button class="backlink" data-act="back-flow">‹ 収支に戻る</button><div class="seg htabs" role="tablist">' + [['out', '引き落とし'], ['in', '収入']].map(x => '<button role="tab" data-htype="' + x[0] + '" class="' + (x[0] === t ? 'on' : '') + '" aria-selected="' + (x[0] === t) + '">' + x[1] + 'の記録</button>').join('') + '</div>';
  }
  function incHistoryHTML() {
    const cur = isoToday().slice(0, 7); histMonth = histMonth || cur;
    const all = state.incHistory || [];
    const list = all.filter(h => ymOf(h.date) === histMonth).sort((a, b) => a.date < b.date ? -1 : 1);
    const sum = l => l.reduce((s2, h) => s2 + (h.amount || 0), 0);
    const total = sum(list), prevTotal = sum(all.filter(h => ymOf(h.date) === ymShift(histMonth, -1)));
    const missing = list.filter(h => h.amount == null).length, diff = total - prevTotal;
    const rows = list.map(h => '<button class="hrec" data-rid="' + esc(h.id) + '"><span class="hd">' + dateLabel(h.date) + '</span><span class="hn"><b>' + esc(h.name) + '</b><small>' + (h.edited ? '修正済み' : h.auto ? '自動で記録' : '手入力') + (h.forM ? '・' + forLab(h.forM) : '') + (h.account ? '・' + esc(h.account) + (h.dep != null ? 'に入金済み' : '') : '') + '</small></span><span class="ha num">' + (h.amount == null ? '<span class="flag">未入力</span>' : nf.format(h.amount) + '<small>円</small>') + '</span></button>').join('');
    return histTabs() + '<section id="sec-history" aria-label="収入の記録"><div class="section-head"><h2>収入の記録</h2><span class="head-right"><button class="small primary" data-act="inc-add">＋ 追加</button></span></div>' +
      '<div class="cycle hsum"><div class="cyc-head"><button class="small" data-hm="-1" aria-label="前の月">‹</button><div class="cyc-title"><b>' + ymLabel(histMonth) + '</b><span class="sub">' + list.length + '件の収入</span></div><button class="small" data-hm="1" aria-label="次の月"' + (histMonth >= cur ? ' disabled' : '') + '>›</button></div>' +
      '<div class="cyc-grid two-col"><div><span class="k">収入の合計</span><span class="v num">' + nf.format(total) + '<span class="yen">円</span></span>' + (missing ? '<span class="flag">金額未入力 ' + missing + '件</span>' : '') + '</div>' +
      '<div class="diff ' + (diff < 0 ? 'neg' : 'pos') + '"><span class="k">先月との差</span><span class="v num">' + (diff > 0 ? '＋' : diff < 0 ? '−' : '±') + nf.format(Math.abs(diff)) + '<span class="yen">円</span></span><span class="sub">先月 ' + nf.format(prevTotal) + '円</span></div></div></div>' +
      '<div class="list hlist">' + (rows || '<div class="emptyrow sub">この月の収入の記録はありません</div>') + '</div>' +
      '<button class="fixback" data-act="inc-back">登録している収入を記録に反映する</button>' +
      '<p class="note">入金日が来た収入を、そのときの金額で自動で記録します（' + (state.incSince ? dateLabel(state.incSince) : '') + 'から）。実際の金額と違うときは、記録を押して直せます。それより前の分は「＋ 追加」か「登録している収入を記録に反映する」で入れられます。</p></section>';
  }
  function openIncEdit(id) {
    const h = id ? (state.incHistory || []).find(x => x.id === id) : null;
    const cur = isoToday().slice(0, 7);
    const def = h || { date: rangeDefault() || (histMonth && histMonth !== cur ? histMonth + '-01' : isoToday()), name: '', amount: null };
    const reg = state.income.filter(i => !i.hidden || (h && i.name === h.name));
    const known = reg.find(i => i.name === def.name);
    const sel = !def.name ? '' : known ? known.id : '__other';
    const m = $('#modal');
    m.innerHTML = '<div class="sheet form xsheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">' + (h ? '収入の記録を直す' : '収入の記録を追加') + '</h2>' + (!h && flowRange ? recSwitch('in') : '') +
      '<label>項目名<select id="ri-pick"><option value=""' + (sel ? '' : ' selected') + '>選んでください</option>' + reg.map(i => '<option value="' + esc(i.id) + '"' + (i.id === sel ? ' selected' : '') + '>' + esc(i.name) + '</option>').join('') + '<option value="__other"' + (sel === '__other' ? ' selected' : '') + '>臨時・その他（自分で入力）</option></select></label>' +
      '<label id="ri-name-wrap"' + (sel === '__other' ? '' : ' hidden') + '>項目名（臨時など）<input class="text" id="ri-name" autocomplete="off" value="' + esc(sel === '__other' ? def.name : '') + '" placeholder="例：お祝い・還付金"></label>' +
      '<label>入金された金額<input class="amount wide" id="ri-amt" inputmode="numeric" enterkeyhint="done" autocomplete="off" value="' + yenTxt(def.amount) + '" placeholder="未入力"></label>' +
      '<label>日付<input class="text" type="date" id="ri-date" value="' + esc(def.date) + '"></label>' +
      '<label id="ri-for-wrap" hidden>いつの分<select id="ri-for"></select></label>' +
      '<div class="btnrow">' + (h ? '<button class="danger" id="ri-del">削除</button>' : '') + '<button id="mCancel">やめる</button><button id="mOk" class="primary">保存</button></div></div>';
    m.hidden = false; bindRecSwitch();
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    const pick = $('#ri-pick');
    // 変動の収入は「いつの分」を選べる（入金日の月の2か月前〜翌月）
    const forSync = (keepVal) => {
      const i = state.income.find(x => x.id === pick.value); const show = !!((i && i.vary) || (h && h.forM && (!pick.value || pick.value === sel)));
      const w = $('#ri-for-wrap'); w.hidden = !show; if (!show) return;
      const d = $('#ri-date').value || isoToday(); const want = keepVal || $('#ri-for').value || (h && h.forM) || forYm(d, i ? i.forOff : 0);
      const opts = [-1, 0, 1, 2, 3].map(k => forYm(d, k)); if (!opts.includes(want)) opts.push(want);
      $('#ri-for').innerHTML = opts.sort().reverse().map(ym => '<option value="' + ym + '"' + (ym === want ? ' selected' : '') + '>' + ym.slice(0, 4) + '年' + forLab(ym) + '</option>').join('');
    };
    forSync(h && h.forM); $('#ri-date').addEventListener('change', () => forSync());
    pick.addEventListener('change', () => { const i = state.income.find(x => x.id === pick.value); if (i && i.vary) $('#ri-for').value = ''; setTimeout(() => forSync(i && i.vary ? forYm($('#ri-date').value || isoToday(), i.forOff) : null), 0); });
    pick.addEventListener('change', () => {
      const v = pick.value; $('#ri-name-wrap').hidden = v !== '__other'; if (v === '__other') { $('#ri-name').focus(); return; }
      const i = state.income.find(x => x.id === v); if (!i) return;
      const amt = $('#ri-amt'); if (!amt.value && i.amount != null) { amt.value = yenTxt(i.amount); amt.dispatchEvent(new Event('input')); }
      const dIn = $('#ri-date'); const ym = dIn.value.slice(0, 7) || cur;
      const rdi = !i.date && flowRange ? (() => { const tI = isoToday(); const to = isoOf(flowRange.to) < tI ? flowRange.to : today(); const os = C.occurrencesIn(i, flowRange.from, to, true); return os.length ? isoOf(os[os.length - 1]) : null; })() : null;
      if (i.date) dIn.value = i.date; else if (rdi) dIn.value = rdi; else if (i.day != null) { const [yy, mm] = ym.split('-').map(Number); dIn.value = isoOf(C.actual(i, yy, mm, true)); }
    });
    if (h) $('#ri-del').onclick = () => { const d = incAdjust(h, 0); state.incHistory = state.incHistory.filter(x => x.id !== h.id); save(); close(); renderKeep(); toast('記録を削除しました' + (d ? '（' + h.account + ' 残高 −' + nf.format(Math.abs(d)) + '円）' : '')); };
    $('#mOk').onclick = () => {
      const pv = pick.value; const pi = state.income.find(x => x.id === pv);
      const name = (pv === '__other' ? $('#ri-name').value : pi ? pi.name : '').trim(), v = parseAmount($('#ri-amt').value), date = $('#ri-date').value;
      if (!name) { toast(pv === '__other' ? '項目名を入力してください' : '項目を選んでください'); return; }
      if (Number.isNaN(v)) { toast('金額は数字で入力してください'); return; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { toast('日付を選んでください'); return; }
      let adj = 0;
      const forM = $('#ri-for-wrap').hidden ? null : ($('#ri-for').value || null);
      if (h) { if (v !== h.amount) { adj = incAdjust(h, v); h.est = false; } if (date !== h.date && !h.odate) h.odate = h.date; Object.assign(h, { name, amount: v, date, edited: true, forM: forM || (forM === null && $('#ri-for-wrap').hidden ? h.forM : null) }); }
      else (state.incHistory = state.incHistory || []).push({ id: uid('r'), date, name, amount: v, src: pi ? pi.id : null, auto: false, edited: false, forM });
      histMonth = ymOf(date); flowGoTo(incEffDate(h || state.incHistory[state.incHistory.length - 1])); save(); close(); renderKeep(); toast(h ? '記録を直しました' + (adj ? '（' + h.account + ' 残高 ' + (adj > 0 ? '＋' : '−') + nf.format(Math.abs(adj)) + '円）' : '') : '記録を追加しました');
    };
  }
  function incBackPlan(ym, months) {
    const tIso = isoToday();
    const have = new Set((state.incHistory || []).map(h => h.date + '|' + h.name)); const out = [];
    for (const rg of backRanges(ym, months)) {
      for (const i of state.income || []) {
        if (i.hidden || i.amount == null || i.amount === 0) continue;
        for (const o of C.occurrencesIn(i, rg.from, rg.to, true)) {
          const iso = isoOf(o); if (iso >= tIso) continue; const key = iso + '|' + i.name; if (have.has(key)) continue;
          have.add(key); out.push({ date: iso, name: i.name, amount: Number(i.amount), src: i.id });
        }
      }
    }
    return out.sort((a, b) => a.date < b.date ? -1 : 1);
  }
  function openIncBack() {
    if (needPro('まとめて反映')) return;
    const ym = histMonth || isoToday().slice(0, 7); const [yy, mm] = ym.split('-').map(Number);
    const m = $('#modal'); const opts = backOpts(ym); void yy; void mm;
    m.innerHTML = '<div class="sheet form" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">収入を記録に反映</h2>' +
      '<p class="sub" style="margin:0">登録している収入を、今の金額で過去の記録にまとめて入れます。すでに同じ日・同じ項目の記録があるものは入れません。</p>' +
      '<label>どこまで入れるか<select id="fb-n">' + opts.map(o => '<option value="' + o[0] + '">' + o[1] + '</option>').join('') + '</select></label><div id="fb-prev" class="fbprev"></div>' +
      '<div class="btnrow"><button id="mCancel">やめる</button><button id="mOk" class="primary">記録に入れる</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    const show = () => { const plan = incBackPlan(ym, Number($('#fb-n').value)); const sum = plan.reduce((a, x) => a + x.amount, 0);
      $('#fb-prev').innerHTML = plan.length ? '<b>' + plan.length + '件・合計 ' + nf.format(sum) + '円</b><div class="fbl">' + plan.slice(0, 40).map(x => '<div><span>' + md(isoToObj(x.date)) + ' ' + esc(x.name) + '</span><span class="num">' + nf.format(x.amount) + '円</span></div>').join('') + '</div>' : '<span class="sub">入れる記録はありません</span>';
      $('#mOk').disabled = !plan.length; };
    $('#fb-n').addEventListener('change', show); show();
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    $('#mOk').onclick = () => { const plan = incBackPlan(ym, Number($('#fb-n').value)); if (!plan.length) return;
      state.incHistory = state.incHistory || []; for (const x of plan) state.incHistory.push({ id: uid('r'), date: x.date, name: x.name, amount: x.amount, src: x.src, auto: false, edited: false });
      save(); close(); renderKeep(); toast('収入を' + plan.length + '件、記録に入れました'); };
  }
  function histOutHTML() {
    const cur = isoToday().slice(0, 7);
    histMonth = histMonth || cur;
    const all = state.history || [];
    const list = all.filter(h => ymOf(h.date) === histMonth).sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    const sum = l => l.reduce((s, h) => s + (h.card ? 0 : h.amount || 0), 0); // カード払いの記録はカードの引き落としで数える
    const total = sum(list), prevTotal = sum(all.filter(h => ymOf(h.date) === ymShift(histMonth, -1)));
    const missing = list.filter(h => h.amount == null).length;
    const diff = total - prevTotal;
    const byAcc = {}; list.forEach(h => { byAcc[h.account] = (byAcc[h.account] || 0) + (h.amount || 0); });
    const accRows = Object.keys(byAcc).sort((a, b) => byAcc[b] - byAcc[a]).map((a, i) => '<div class="hacc">' + ICON.bank(BANK_COLORS[i % BANK_COLORS.length]) + '<span class="grow">' + esc(a) + '</span><b class="num">' + nf.format(byAcc[a]) + '円</b></div>').join('');
    const rows = list.map(h => '<button class="hrec" data-hid="' + esc(h.id) + '"><span class="hd">' + dateLabel(h.date) + '</span><span class="hn"><b>' + esc(h.name) + '</b><span class="kchip k-' + ({ '変動費': 'v', '固定費': 'f', '1回のみ': 'o' }[h.kind] || 'o') + '">' + esc(h.kind) + '</span><small>' + esc(h.account) + (h.edited ? '・修正済み' : h.auto ? '' : '・手入力') + (h.deducted ? '・残高から引き済み' : '') + '</small></span><span class="ha num">' + (h.amount == null ? '<span class="flag">未入力</span>' : nf.format(h.amount) + '円') + '</span></button>').join('');
    const since = state.historySince ? dateLabel(state.historySince) : '';
    return '<section id="sec-history" aria-label="引き落としの記録"><div class="section-head"><h2>引き落としの記録</h2><span class="head-right"><button class="small primary" data-act="hist-add">＋ 追加</button></span></div>' +
      '<div class="cycle hsum"><div class="cyc-head"><button class="small" data-hm="-1" aria-label="前の月">‹</button><div class="cyc-title"><b>' + ymLabel(histMonth) + '</b><span class="sub">' + list.length + '件の引き落とし</span></div><button class="small" data-hm="1" aria-label="次の月"' + (histMonth >= cur ? ' disabled' : '') + '>›</button></div>' +
      '<div class="cyc-grid two-col"><div><span class="k">引き落としの合計</span><span class="v num">' + nf.format(total) + '<span class="yen">円</span></span>' + (missing ? '<span class="flag">金額未入力 ' + missing + '件</span>' : '') + '</div>' +
      '<div class="diff ' + (diff > 0 ? 'neg' : 'pos') + '"><span class="k">先月との差</span><span class="v num">' + (diff > 0 ? '＋' : diff < 0 ? '−' : '±') + nf.format(Math.abs(diff)) + '<span class="yen">円</span></span><span class="sub">先月 ' + nf.format(prevTotal) + '円</span></div></div>' +
      (accRows ? '<div class="haccs">' + accRows + '</div>' : '') + '</div>' +
      '<div class="list hlist">' + (rows || '<div class="emptyrow sub">この月の記録はありません</div>') + '</div>' +
      '<button class="fixback" data-act="fix-back">固定費を記録に反映する</button>' +
      '<div class="btnrow" style="margin-top:12px"><button data-act="hist-csv" data-scope="month">この月をCSVで書き出す</button><button data-act="hist-csv" data-scope="all">全部をCSVで書き出す</button></div>' +
      '<p class="note">引落日が来た分を、そのときの金額で自動で記録します（' + since + 'から）。実際の金額と違うときは、記録を押して直せます。それより前の分は「＋ 追加」で入れられます。</p></section>';
  }
  /** 入金日が来た収入を、そのときの金額で記録する（使い始めた日から） */
  /** 残高に足した入金を、新しい金額に合わせて直す（差額だけ残高を動かす） */
  function incAdjust(h, amt) {
    if (h.dep == null) return 0;
    const b = state.balances[h.account];
    if (!b || b.amount == null) { h.dep = null; return 0; }
    const d = (amt || 0) - h.dep; if (d) b.amount += d; h.dep = amt || 0; return d;
  }
  function recordIncome(todayIso) {
    if (!state.incSince) state.incSince = todayIso;
    if (!state.incDepSince) state.incDepSince = todayIso; // この日以降の入金を残高に足す
    const dep = {};
    state.incHistory = state.incHistory || [];
    const start = state.incUntil ? isoOf(C.addDays(isoToObj(state.incUntil), 1)) : state.incSince;
    if (start > todayIso) return;
    const have = new Set(state.incHistory.map(h => h.date + '|' + h.name).concat(state.incHistory.filter(h => h.odate).map(h => h.odate + '|' + h.name)));
    for (const i of state.income || []) {
      if (i.hidden) continue;
      for (const o of C.occurrencesIn(i, isoToObj(start), isoToObj(todayIso), true)) {
        const d = isoOf(o), k = d + '|' + i.name; if (have.has(k)) continue; have.add(k);
        const h = { id: uid('r'), date: d, name: i.name, amount: i.amount == null ? null : Number(i.amount), src: i.id, auto: true, edited: false, account: i.account || '', dep: null, est: false, forM: i.vary ? (i.month || forYm(d, i.forOff)) : null };
        if (i.vary && i.month) i.month = i.bi ? null : nextYm(i.month); // 入金が済んだら、次は翌月分
        state.incHistory.push(h);
        // 入金口座があれば、入金日に残高へ足す（入金日以降に残高を入れ直していれば足さない）
        const b = h.account ? state.balances[h.account] : null;
        if (b && b.amount != null && h.amount != null && h.amount !== 0 && d >= state.incDepSince && !(b.updatedAt && localIso(b.updatedAt) >= d)) {
          b.amount += h.amount; h.dep = h.amount; dep[h.account] = (dep[h.account] || 0) + h.amount;
        }
      }
    }
    state.incUntil = todayIso;
    const ks = Object.keys(dep);
    if (ks.length) setTimeout(() => toast('入金日の収入を残高に足しました：' + ks.map(k => k + ' ＋' + nf.format(dep[k]) + '円').join('、')), 900);
  }
  function bindHistory() {
    flowRange = null;
    main.querySelectorAll('[data-htype]').forEach(b => b.addEventListener('click', () => { meta.histType = b.dataset.htype; saveMeta(); renderKeep(); }));
    main.querySelectorAll('[data-rid]').forEach(b => b.addEventListener('click', () => openIncEdit(b.dataset.rid)));
    main.querySelectorAll('[data-act="inc-add"]').forEach(b => b.addEventListener('click', () => openIncEdit(null)));
    main.querySelectorAll('[data-act="inc-back"]').forEach(b => b.addEventListener('click', openIncBack));
    main.querySelectorAll('[data-hm]').forEach(b => b.addEventListener('click', () => { histMonth = ymShift(histMonth, Number(b.dataset.hm)); renderKeep(); }));
    main.querySelectorAll('[data-hid]').forEach(b => b.addEventListener('click', () => openHistEdit(b.dataset.hid)));
    main.querySelectorAll('[data-act="hist-add"]').forEach(b => b.addEventListener('click', () => openHistEdit(null)));
    main.querySelectorAll('[data-act="hist-csv"]').forEach(b => b.addEventListener('click', () => exportCSV(b.dataset.scope)));
    main.querySelectorAll('[data-act="fix-back"]').forEach(b => b.addEventListener('click', openFixBack));
  }
  function openHistEdit(id) {
    const h = id ? (state.history || []).find(x => x.id === id) : null;
    const accs = state.accounts.slice();
    const kinds = ['変動費', '固定費', '1回のみ', 'その他'];
    const def = h || { date: rangeDefault() || (histMonth && histMonth !== isoToday().slice(0, 7) ? histMonth + '-01' : isoToday()), name: '', account: '', amount: null, kind: '変動費' };
    const m = $('#modal');
    m.innerHTML = '<div class="sheet form xsheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">' + (h ? '引き落としの記録を直す' : '引き落としの記録を追加') + '</h2>' + (!h && flowRange ? recSwitch('out') : '') +
      (!h && N.isNative ? '<div class="rcpt"><button class="small" data-rcpt="camera">' + QI.camera + 'レシートを撮る</button><button class="small" data-rcpt="library">写真から読み取る</button>' + (proActive() ? '' : proMark()) + '</div><p class="sub rc-note" id="rc-note" hidden></p>' : '') +
      '<label>項目名<select id="hr-pick" aria-label="項目名を選ぶ">' + histPickOptions(def) + '</select></label>' +
      '<label id="hr-name-wrap"' + (histPickKey(def) === '__other' ? '' : ' hidden') + '>項目名（臨時など）<input class="text" id="hr-name" autocomplete="off" value="' + esc(histPickKey(def) === '__other' ? def.name : '') + '" placeholder="例：車検・修理代"></label>' +
      '<label>金額（引き落とし・支払い）<input class="amount wide" id="hr-amt" inputmode="numeric" enterkeyhint="done" autocomplete="off" value="' + yenTxt(def.amount) + '" placeholder="未入力"></label>' +
      '<div class="two"><label>日付<input class="text" type="date" id="hr-date" value="' + esc(def.date) + '"></label>' +
      '<label>種類<select id="hr-kind">' + kinds.map(k => '<option' + (k === def.kind ? ' selected' : '') + '>' + k + '</option>').join('') + '</select></label></div>' +
      '<label>メモ（店名など・なくてもOK）<input class="text" id="hr-memo" autocomplete="off" value="' + esc(def.memo || '') + '" placeholder="例：スーパー○○"></label>' +
      (h && !h.card ? '' : '<div class="flabel">払い方</div><div class="seg paymode" role="radiogroup" aria-label="払い方"><button type="button" role="radio" data-pay="cash" class="' + (def.card ? '' : 'on') + '" aria-checked="' + !def.card + '">現金・口座</button><button type="button" role="radio" data-pay="card" class="' + (def.card ? 'on' : '') + '" aria-checked="' + !!def.card + '">カード</button></div>') +
      '<div id="hr-cardbox"' + (def.card ? '' : ' hidden') + '><label>どのカードで払ったか<select id="hr-card">' + cardOptions(def.card) + '</select></label><p class="sub" style="margin:0">カードの分は、あとでカードの引き落としでまとめて支出になるので、<b>合計や残高には入れません</b>（二重にならないように）。明細には「カード払い」として残ります。</p></div>' +
      '<div id="hr-cashbox"' + (def.card ? ' hidden' : '') + '>' +
      '<label>口座（払ったところ）<select id="hr-acc">' + (def.account ? '' : '<option value="" selected>選ぶ</option>') + accs.concat(def.account && !accs.includes(def.account) ? [def.account] : []).map(a => '<option' + (a === def.account ? ' selected' : '') + '>' + esc(a) + '</option>').join('') + (accs.some(isCashAcc) ? '' : '<option value="__cash">＋ 現金（財布）を作る</option>') + '</select></label>' +
      '<label class="switchrow" id="hr-ded-row"' + (h && !h.deducted ? ' hidden' : '') + '><span><b>残高から引く</b><small>' + (h ? 'この記録の分は、口座の残高から引いてあります' : '現金やデビットカードなど、その場で減ったときはオン') + '</small></span><input type="checkbox" id="hr-ded" role="switch"' + (h ? ' checked disabled' : (isCashAcc(def.account) ? ' checked' : '')) + '></label></div>' +
      '<div class="btnrow">' + (h ? '<button class="danger" id="hr-del">削除</button>' : '') + '<button id="mCancel">やめる</button><button id="mOk" class="primary">保存</button></div></div>';
    m.hidden = false; bindRecSwitch();
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    const pick = $('#hr-pick'), wrap = $('#hr-name-wrap'); let fromScan = false;
    const accSel = $('#hr-acc'), ded = $('#hr-ded');
    if (!h) accSel.addEventListener('change', () => { ded.checked = accSel.value === '__cash' || isCashAcc(accSel.value); });
    let pay = def.card ? 'card' : 'cash';
    const setPay = v => { pay = v; m.querySelectorAll('[data-pay]').forEach(b => { const on = b.dataset.pay === v; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); }); $('#hr-cardbox').hidden = v !== 'card'; $('#hr-cashbox').hidden = v === 'card'; };
    m.querySelectorAll('[data-pay]').forEach(b => b.addEventListener('click', () => setPay(b.dataset.pay)));
    pick.addEventListener('change', () => {
      const v = pick.value; pick.classList.remove('needpick');
      const rn = $('#rc-note'); if (rn && v) rn.textContent = rn.textContent.replace('「項目名」を選んでください。', '');
      if (v === '__other') { wrap.hidden = false; $('#hr-name').focus(); $('#hr-kind').value = 'その他'; return; }
      wrap.hidden = true;
      const it = histItems().find(x => x.key === v); if (!it) return;
      // 登録している項目を選んだら、口座・種類・金額を自動で入れる（あとで直せる）
      if (it.account) $('#hr-acc').value = it.account;
      // 日付：表示している月の、その項目の引落日（休日はずらした日）
      const dIn = $('#hr-date'); const ym = /^\d{4}-\d{2}/.test(dIn.value) ? dIn.value.slice(0, 7) : isoToday().slice(0, 7);
      const rd = !it.src.date && inRangeDate(it.src);
      if (fromScan) { /* レシートの日付のまま */ }
      else if (it.src.date) dIn.value = it.src.date;
      else if (rd) dIn.value = rd;
      else if (it.src.day != null) { const [yy, mm] = ym.split('-').map(Number); const a = C.actual(it.src, yy, mm, false); dIn.value = isoOf(a); }
      $('#hr-kind').value = it.kind;
      const amt = $('#hr-amt'); if (!amt.value && it.amount != null) { amt.value = yenTxt(it.amount); amt.dispatchEvent(new Event('input')); }
    });
    m.querySelectorAll('[data-rcpt]').forEach(b => b.addEventListener('click', async () => {
      if (!proActive()) { openProSheet('レシートの読み取り'); return; }
      const note = $('#rc-note'); note.hidden = false; note.textContent = '読み取っています…';
      const r = await N.scanReceipt(b.dataset.rcpt);
      if (!r || !r.ok) {
        const msg = { cancel: '', os: 'レシートの読み取りは iOS 16 以降で使えます', old: 'アプリを最新版にすると使えます', camera: 'カメラが使えませんでした。「写真から読み取る」をお試しください', busy: '' }[r && r.reason];
        note.textContent = msg == null ? '読み取れませんでした。もう一度お試しください' : msg; note.hidden = !note.textContent; return;
      }
      const p = C.parseReceipt(r.lines || [], isoToday());
      fromScan = true;
      if (p.store) $('#hr-memo').value = p.store;
      // 項目：前に同じ店で選んだ項目があればそれ。なければ選んでもらう（先に選んでいればそのまま）
      const mapped = p.store && meta.rcptMap && meta.rcptMap[p.store];
      if (mapped && histItems().some(x => x.key === mapped) && (!pick.value || pick.value === '__other' && !$('#hr-name').value.trim())) { pick.value = mapped; pick.dispatchEvent(new Event('change')); }
      const needPick = !pick.value;
      pick.classList.toggle('needpick', needPick);
      if (p.amount != null) { const a = $('#hr-amt'); a.value = yenTxt(p.amount); a.dispatchEvent(new Event('input')); }
      if (p.date) $('#hr-date').value = p.date;
      if (!pick.value || pick.value === '__other') $('#hr-kind').value = '変動費';
      const acc = $('#hr-acc'); if (!acc.value && meta.rcptAcc && accs.includes(meta.rcptAcc)) { acc.value = meta.rcptAcc; ded.checked = isCashAcc(acc.value); }
      if (p.card) { setPay('card'); const cs = $('#hr-card'); if (meta.rcptCard && [...cs.options].some(o => o.value === meta.rcptCard)) cs.value = meta.rcptCard; }
      else if (p.cash) setPay('cash');
      note.textContent = (p.amount != null ? '読み取りました：合計 ' + nf.format(p.amount) + '円' + (p.date ? '・' + md(isoToObj(p.date)) : '') + '。' : '金額が読み取れませんでした。金額を入力してください。') + (p.card ? 'カード払いのレシートのようです。' : '') + (needPick ? '「項目名」を選んでください。' : '') + '違っていたら直してから保存してください';
      if (needPick) setTimeout(() => { pick.scrollIntoView({ block: 'center', behavior: 'smooth' }); pick.focus(); }, 50);
    }));
    if (h) $('#hr-del').onclick = () => {
      let back = '';
      if (h.deducted && !h.auto && h.amount) { const b = state.balances[h.account]; if (b && b.amount != null) { b.amount += h.amount; back = '（' + h.account + ' 残高 ＋' + nf.format(h.amount) + '円に戻しました）'; } }
      state.history = state.history.filter(x => x.id !== h.id); save(); close(); renderKeep(); toast('記録を削除しました' + back); };
    $('#mOk').onclick = () => {
      const pv = pick.value; const pit = histItems().find(x => x.key === pv);
      const name = (pv === '__other' ? $('#hr-name').value : pit ? pit.name : '').trim(), v = parseAmount($('#hr-amt').value), date = $('#hr-date').value, kind = $('#hr-kind').value, memo = $('#hr-memo').value.trim().slice(0, 40);
      let acc = $('#hr-acc').value;
      if (!name) { toast(pv === '__other' ? '項目名を入力してください' : '項目を選んでください'); return; }
      if (Number.isNaN(v)) { toast('金額は数字で入力してください'); return; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { toast('日付を選んでください'); return; }
      const card = pay === 'card' ? $('#hr-card').value.trim() : '';
      if (pay === 'card' && !card) { toast('どのカードで払ったか選んでください'); return; }
      if (card) acc = '';
      else if (!acc) { toast('口座を選んでください'); return; }
      let extra = card ? '（' + card + '払い：合計・残高には入れていません）' : '';
      if (acc === '__cash') { acc = '現金'; if (!state.accounts.includes(acc)) { state.accounts.push(acc); state.balances[acc] = state.balances[acc] || { amount: null, updatedAt: null }; } }
      if (h) {
        // 残高から引いた記録：金額・口座を直したら、残高も合わせる
        if (h.deducted && !h.auto) {
          const ob = state.balances[h.account], nb = state.balances[acc];
          if (ob && ob.amount != null && h.amount) ob.amount += h.amount;
          if (nb && nb.amount != null && v) nb.amount -= v;
        }
        Object.assign(h, { name, amount: v, date, account: acc, kind, memo, card, edited: true });
      } else {
        const rec = { id: uid('h'), date, name, account: acc, amount: v, kind, memo, card, src: null, auto: false, edited: false };
        if (!card && ded.checked && v) {
          const b = state.balances[acc];
          if (b && b.amount != null) { b.amount -= v; Object.assign(rec, { deducted: true, paid: true, deductChecked: true }); extra = '（' + acc + ' 残高 −' + nf.format(v) + '円 → ' + nf.format(b.amount) + '円）'; }
          else extra = '。' + acc + 'の残高が未入力なので、残高からは引いていません（口座残高で入れると、次から引けます）';
        }
        (state.history = state.history || []).push(rec);
      }
      if (fromScan && !h) { if (card) meta.rcptCard = card; else meta.rcptAcc = acc; if (memo && pv) { meta.rcptMap = meta.rcptMap || {}; meta.rcptMap[memo] = pv; const ks = Object.keys(meta.rcptMap); if (ks.length > 200) delete meta.rcptMap[ks[0]]; } saveMeta(); }
      state.history.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
      histMonth = ymOf(date); flowGoTo(date); save(); close(); renderKeep(); toast((h ? '記録を直しました' : '記録を追加しました') + extra);
    };
  }
  /** カードの候補：登録している項目のうち、名前にカードが入っているもの（なければ全部の項目） */
  function cardOptions(sel) {
    const all = ['variable', 'fixed'].flatMap(k => (state[k] || []).filter(x => !x.hidden).map(x => x.name));
    let names = [...new Set(all.filter(n => /カード|card|VISA|JCB|Master|AMEX|楽天|PayPay/i.test(n)))];
    if (!names.length) names = [...new Set(all)];
    if (sel && !names.includes(sel)) names.unshift(sel);
    return '<option value="">選んでください</option>' + names.map(n => '<option' + (n === sel ? ' selected' : '') + '>' + esc(n) + '</option>').join('');
  }
  /** 現金（財布）の口座か */
  function isCashAcc(a) { return !!a && /現金|財布|ウォレット|さいふ|サイフ/.test(a); }
  /** 固定費を、過去の月の記録にまとめて入れる（同じ日・同じ項目の記録があれば入れない。残高からは引かない） */
  /** 入れる範囲：収支から開いたときは期間ごと、記録のページからは月ごと */
  function backRanges(ym, n) {
    const out = [];
    if (flowRange) { for (let k = 0; k < n; k++) { const d = flowData(flowRange.off - k); out.push({ from: d.from, to: d.to }); } return out; }
    const [y0, m0] = ym.split('-').map(Number);
    for (let k = 0; k < n; k++) { const p = C.addMonth(y0, m0, -k), nx = C.addMonth(p.y, p.m, 1); out.push({ from: { y: p.y, m: p.m, d: 1 }, to: C.addDays({ y: nx.y, m: nx.m, d: 1 }, -1) }); }
    return out;
  }
  function backOpts(ym) {
    const [yy, mm] = ym.split('-').map(Number);
    if (flowRange) return [[1, 'この期間だけ（' + md(flowRange.from) + '〜' + md(flowRange.to) + '）'], [3, 'この期間から3期間さかのぼる'], [6, '6期間分'], [12, '12期間分']];
    return [[1, yy + '年' + mm + '月だけ'], [3, '3か月分（' + mm + '月からさかのぼる）'], [6, '6か月分'], [12, '12か月分']];
  }
  function fixBackPlan(ym, months) {
    const tIso = isoToday();
    const hiddenAcc = new Set(state.hiddenAccounts || []); const have = new Set((state.history || []).map(h => h.date + '|' + h.name + '|' + h.account));
    const out = [];
    for (const rg of backRanges(ym, months)) {
      for (const it of state.fixed || []) {
        if (it.hidden || hiddenAcc.has(it.account) || !state.accounts.includes(it.account) || it.amount == null || it.amount === 0) continue;
        for (const o of C.occurrencesIn(it, rg.from, rg.to, false)) {
          const iso = isoOf(o); if (iso >= tIso) continue;
          const key = iso + '|' + it.name + '|' + it.account; if (have.has(key)) continue;
          have.add(key); out.push({ date: iso, name: it.name, account: it.account, amount: it.amount, src: it.id });
        }
      }
    }
    return out.sort((a, b) => a.date < b.date ? -1 : 1);
  }
  /** 使い始めたばかりの人へ：前の期間の分も記録できることを案内（閉じたら出さない） */
  function pastHintHTML() {
    if (meta.pastHintOff || state.sample) return '';
    const since = state.historySince; if (!since) return '';
    const before = (state.history || []).some(h => h.date < since) || (state.incHistory || []).some(h => h.date < since);
    if (before) return '';
    return '<div class="pasthint"><b>使い始める前の分も記録できます</b><span class="sub">前の期間の引き落としや収入を、登録している項目からまとめて入れられます。口座の残高は変わりません。</span>' +
      '<div class="btnrow"><button class="small" data-act="past-hint-off">閉じる</button><button class="small primary" data-act="past-batch">まとめて記録</button></div></div>';
  }
  /** 1つの締め期間について、登録している項目から記録の候補を作る（今日より前の日だけ） */
  function pastBatchPlan(off) {
    const T = today(), cy = C.cycle(state, T, off), tIso = isoOf(T);
    const from = cy.from, to = cy.to, out = [];
    const near = (a, b) => Math.abs((isoToObj(a) - isoToObj(b)) / 864e5) <= 3;
    const hasOut = (it, iso) => (state.history || []).some(h => (h.src === it.id || h.name === it.name) && near(h.date, iso));
    const hasIn = (it, iso) => (state.incHistory || []).some(h => (h.src === it.id || h.name === it.name) && near(h.date, iso));
    for (const [k, kind] of [['fixed', '固定費'], ['variable', '変動費'], ['once', '1回のみ']]) for (const it of state[k] || []) {
      if (it.hidden) continue;
      for (const o of C.occurrencesIn(it, from, to, false)) { const iso = isoOf(o); if (iso >= tIso) continue;
        let a = C.amountFor(it, o); if (a == null && k !== 'variable') a = it.amount;
        out.push({ side: 'out', key: k + ':' + it.id + ':' + iso, date: iso, name: it.name, account: it.account, amount: a == null ? null : Number(a), kind, src: it.id, done: hasOut(it, iso), est: k === 'variable' });
      }
    }
    for (const i of state.income || []) { if (i.hidden) continue;
      for (const o of C.occurrencesIn(i, from, to, true)) { const iso = isoOf(o); if (iso >= tIso) continue;
        out.push({ side: 'in', key: 'in:' + i.id + ':' + iso, date: iso, name: i.name, account: i.account, amount: i.amount == null ? null : Number(i.amount), src: i.id, done: hasIn(i, iso), est: !!i.vary });
      }
    }
    out.sort((a, b) => a.side !== b.side ? (a.side === 'out' ? -1 : 1) : a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    return { from, to, list: out };
  }
  /** 前の期間をまとめて記録：期間を選び、項目ごとに金額を確かめて入れる（残高は変えない） */
  function openPastBatch(off) {
    const FROM = flowFrom(); const T = today();
    const offs = []; for (let o = -1; o >= FROM; o--) offs.push(o);
    if (!offs.includes(off)) off = -1;
    const m = $('#modal');
    const draw = () => {
      const P = pastBatchPlan(off);
      const row = x => '<label class="pb-row' + (x.done ? ' done' : '') + '"><input type="checkbox" data-pk="' + esc(x.key) + '"' + (x.done ? ' disabled' : x.amount != null ? ' checked' : '') + '>' +
        '<span class="pb-d">' + md(isoToObj(x.date)) + '</span><span class="pb-n">' + esc(x.name) + '<small>' + (x.done ? '記録済み' : esc(x.account || '') + (x.est ? '・金額は要確認' : '')) + '</small></span>' +
        (x.done ? '<span class="pb-a sub">—</span>' : '<input class="amount pb-a" data-nocalc data-pa="' + esc(x.key) + '" inputmode="numeric" autocomplete="off" value="' + yenTxt(x.amount) + '" placeholder="金額">') + '</label>';
      const outs = P.list.filter(x => x.side === 'out'), ins = P.list.filter(x => x.side === 'in');
      m.innerHTML = '<div class="sheet form xsheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">前の期間をまとめて記録</h2>' +
        '<label>期間<select id="pb-off">' + offs.map(o => { const c = C.cycle(state, T, o); return '<option value="' + o + '"' + (o === off ? ' selected' : '') + '>' + md(c.from) + '〜' + md(c.to) + (o === -1 ? '（前回）' : '') + '</option>'; }).join('') + '</select></label>' +
        '<p class="sub" style="margin:0">登録している項目の、この期間の分です。チェックした行を記録に入れます。金額は実際の額に直せます。口座の残高は変わりません。</p>' +
        (outs.length ? '<h3 class="pb-h">引き落とし</h3><div class="pb-list">' + outs.map(row).join('') + '</div>' : '') +
        (ins.length ? '<h3 class="pb-h">収入</h3><div class="pb-list">' + ins.map(row).join('') + '</div>' : '') +
        (P.list.length ? '' : '<p class="sub">この期間に入れられる項目はありません。</p>') +
        (proActive() ? '' : '<p class="note" style="margin:0">選べるのは直近の' + (-FROM) + '期間です（もっと前はプレミアム）。</p>') +
        '<div class="btnrow"><button id="mCancel">やめる</button><button id="mOk" class="primary">記録に入れる</button></div></div>';
      m.hidden = false;
      const close = () => { m.hidden = true; m.innerHTML = ''; };
      $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
      $('#pb-off').addEventListener('change', e => { off = Number(e.target.value); draw(); });
      m.querySelectorAll('[data-pa]').forEach(inp => inp.addEventListener('input', () => { const cb = m.querySelector('[data-pk="' + inp.dataset.pa + '"]'); if (cb && inp.value.trim()) cb.checked = true; }));
      $('#mOk').onclick = () => {
        let nOut = 0, nIn = 0, bad = false, last = null;
        const add = [];
        for (const x of P.list) { if (x.done) continue; const cb = m.querySelector('[data-pk="' + x.key + '"]'); if (!cb || !cb.checked) continue;
          const v = parseAmount(m.querySelector('[data-pa="' + x.key + '"]').value); if (Number.isNaN(v) || v == null) { bad = true; continue; } add.push([x, v]); }
        if (bad) { toast('チェックした行の金額を入れてください'); return; }
        if (!add.length) { toast('記録に入れる行をチェックしてください'); return; }
        for (const [x, v] of add) {
          if (x.side === 'out') { (state.history = state.history || []).push({ id: uid('h'), date: x.date, name: x.name, account: x.account, amount: v, kind: x.kind, src: x.src, auto: false, edited: true, deductChecked: true }); nOut++; }
          else { (state.incHistory = state.incHistory || []).push({ id: uid('r'), date: x.date, name: x.name, amount: v, src: x.src, auto: false, edited: true }); nIn++; }
          last = x.date;
        }
        state.history.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
        meta.pastHintOff = true; saveMeta();
        if (last) flowGoTo(last);
        save(); close(); renderKeep(); toast((nOut ? '引き落とし' + nOut + '件' : '') + (nOut && nIn ? '・' : '') + (nIn ? '収入' + nIn + '件' : '') + 'を記録に入れました');
      };
    };
    draw();
  }
  function openFixBack() {
    if (needPro('まとめて反映')) return;
    const ym = histMonth || isoToday().slice(0, 7); const [yy, mm] = ym.split('-').map(Number);
    const m = $('#modal');
    const opts = backOpts(ym); void yy; void mm;
    m.innerHTML = '<div class="sheet form" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">固定費を記録に反映</h2>' +
      '<p class="sub" style="margin:0">登録している固定費を、今の金額で過去の記録にまとめて入れます。すでに同じ日・同じ項目の記録があるものは入れません。口座の残高からは引きません。</p>' +
      '<label>どこまで入れるか<select id="fb-n">' + opts.map(o => '<option value="' + o[0] + '">' + o[1] + '</option>').join('') + '</select></label>' +
      '<div id="fb-prev" class="fbprev"></div>' +
      '<div class="btnrow"><button id="mCancel">やめる</button><button id="mOk" class="primary">記録に入れる</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    const show = () => { const plan = fixBackPlan(ym, Number($('#fb-n').value)); const sum = plan.reduce((a, x) => a + x.amount, 0);
      $('#fb-prev').innerHTML = plan.length ? '<b>' + plan.length + '件・合計 ' + nf.format(sum) + '円</b><div class="fbl">' + plan.slice(0, 40).map(x => '<div><span>' + md(isoToObj(x.date)) + ' ' + esc(x.name) + '</span><span class="num">' + nf.format(x.amount) + '円</span></div>').join('') + (plan.length > 40 ? '<div class="sub">ほか ' + (plan.length - 40) + '件</div>' : '') + '</div>' : '<span class="sub">入れる記録はありません（すでに入っているか、固定費の引落がありません）</span>';
      $('#mOk').disabled = !plan.length; };
    $('#fb-n').addEventListener('change', show); show();
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    $('#mOk').onclick = () => {
      const plan = fixBackPlan(ym, Number($('#fb-n').value)); if (!plan.length) return;
      state.history = state.history || [];
      for (const x of plan) state.history.push({ id: uid('h'), date: x.date, name: x.name, account: x.account, amount: x.amount, kind: '固定費', src: x.src, auto: false, edited: false, deductChecked: true });
      state.history.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
      save(); close(); renderKeep(); toast('固定費を' + plan.length + '件、記録に入れました');
    };
  }
  /** 記録で選べる、登録している項目（変動費・固定費・1回のみ） */
  function histItems() {
    const out = [];
    for (const [k, label] of [['variable', '変動費'], ['fixed', '固定費'], ['once', '1回のみ']]) for (const it of state[k] || []) out.push({ key: k + ':' + it.id, name: it.name, account: it.account, amount: it.amount, kind: label, group: label, hidden: !!it.hidden, src: it });
    return out;
  }
  function histPickKey(def) {
    if (!def.name) return '';
    const hit = histItems().find(x => x.name === def.name && (!def.account || x.account === def.account)) || histItems().find(x => x.name === def.name);
    return hit ? hit.key : '__other';
  }
  function histPickOptions(def) {
    const sel = histPickKey(def); const items = histItems();
    let h = '<option value=""' + (sel ? '' : ' selected') + '>選んでください</option>';
    for (const g of ['変動費', '固定費', '1回のみ']) {
      const l = items.filter(x => x.group === g); if (!l.length) continue;
      h += '<optgroup label="' + g + '">' + l.map(x => '<option value="' + esc(x.key) + '"' + (x.key === sel ? ' selected' : '') + '>' + esc(x.name) + (x.account ? '（' + esc(x.account) + '）' : '') + (x.hidden ? '・非表示' : '') + '</option>').join('') + '</optgroup>';
    }
    return h + '<optgroup label="その他"><option value="__other"' + (sel === '__other' ? ' selected' : '') + '>臨時・その他（自分で入力）</option></optgroup>';
  }
  /** 収支の、いま選んでいる期間の明細をCSVにする（済みは記録、これからは予定） */
  /** CSVで書き出す期間と種類を選ぶシート */
  function openCsvSheet(side, fd) {
    if (needPro('CSVの書き出し')) return;
    const T = today(), tIso = isoOf(T);
    const p2 = n => String(n).padStart(2, '0');
    const ymd = (y, m, d) => y + '-' + p2(m) + '-' + p2(d);
    const lastD = (y, m) => new Date(y, m, 0).getDate();
    const pm = T.m === 1 ? { y: T.y - 1, m: 12 } : { y: T.y, m: T.m - 1 };
    const pre = {
      cyc: [isoOf(fd.from), isoOf(fd.to), '表示中の期間'],
      tm: [ymd(T.y, T.m, 1), ymd(T.y, T.m, lastD(T.y, T.m)), '今月'],
      pm: [ymd(pm.y, pm.m, 1), ymd(pm.y, pm.m, lastD(pm.y, pm.m)), '先月'],
      ty: [ymd(T.y, 1, 1), ymd(T.y, 12, 31), '今年']
    };
    let sd = side;
    const m = $('#modal');
    m.innerHTML = '<div class="sheet form csvsheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">CSVで書き出す</h2>' +
      '<div class="seg" role="tablist" aria-label="書き出す明細">' + [['out', '支出'], ['in', '収入'], ['both', '両方']].map(k => '<button type="button" data-csvside="' + k[0] + '" class="' + (k[0] === sd ? 'on' : '') + '">' + k[1] + '</button>').join('') + '</div>' +
      '<div class="csvpre">' + Object.keys(pre).map(k => '<button type="button" class="small' + (k === 'cyc' ? ' on' : '') + '" data-csvpre="' + k + '">' + pre[k][2] + '</button>').join('') + '</div>' +
      '<div class="csvrange"><label>はじめ<input type="date" id="csvFrom" value="' + pre.cyc[0] + '"></label><span aria-hidden="true">〜</span><label>おわり<input type="date" id="csvTo" value="' + pre.cyc[1] + '"></label></div>' +
      '<p class="sub" style="margin:0">過ぎた日は記録、今日からあとは予定として書き出します。</p>' +
      '<div class="btnrow"><button id="csvGo" class="primary">書き出す</button><button id="mCancel">やめる</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    m.querySelectorAll('[data-csvside]').forEach(b => b.onclick = () => { sd = b.dataset.csvside; m.querySelectorAll('[data-csvside]').forEach(x => x.classList.toggle('on', x === b)); });
    m.querySelectorAll('[data-csvpre]').forEach(b => b.onclick = () => { const p = pre[b.dataset.csvpre]; $('#csvFrom').value = p[0]; $('#csvTo').value = p[1]; m.querySelectorAll('[data-csvpre]').forEach(x => x.classList.toggle('on', x === b)); });
    ['csvFrom', 'csvTo'].forEach(id => $('#' + id).addEventListener('input', () => m.querySelectorAll('[data-csvpre]').forEach(x => x.classList.remove('on'))));
    $('#csvGo').onclick = () => {
      const f = $('#csvFrom').value, t = $('#csvTo').value;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(f) || !/^\d{4}-\d{2}-\d{2}$/.test(t)) { toast('はじめとおわりの日付を入れてください'); return; }
      if (f > t) { toast('おわりの日付は、はじめより後にしてください'); return; }
      const d = flowData(0, { from: isoToObj(f), to: isoToObj(t) });
      close(); exportFlowCSV(sd, d);
    };
  }
  async function exportFlowCSV(side, d) {
    if (needPro('CSVの書き出し')) return;
    const byD = (a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
    const lst = side === 'both' ? d.incItems.map(x => Object.assign({ io: '収入' }, x)).concat(d.items.map(x => Object.assign({ io: '支出' }, x))).sort(byD)
      : (side === 'in' ? d.incItems : d.items).slice().sort(byD);
    if (!lst.length) { toast('書き出す明細がありません'); return; }
    const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const book = curBook() ? curBook().name : '';
    const head = side === 'both' ? '日付,区分,項目,口座,状態,金額,帳簿' : side === 'in' ? '日付,項目,状態,金額,帳簿' : '日付,項目,口座,状態,金額,帳簿';
    const rows = lst.map(x => (side === 'both' ? [x.date, x.io, x.name, x.account || '', x.past ? (x.io === '収入' ? '入金済み' : '引落済み') : '予定', x.amount, book]
      : side === 'in' ? [x.date, x.name, x.past ? '入金済み' : '予定', x.amount, book] : [x.date, x.name, x.account, x.past ? '引落済み' : '予定', x.amount, book]).map(q).join(','));
    const text = '\ufeff' + [head].concat(rows).join('\r\n');
    const name = (side === 'both' ? '収支' : side === 'in' ? '収入' : '支出') + '_' + book + '_' + isoOf(d.from) + '〜' + isoOf(d.to) + '.csv';
    if (N.isNative) { try { await N.shareFile(name, text); } catch (e) { toast('書き出せませんでした'); } return; }
    const file = new File([text], name, { type: 'text/csv' });
    try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; } } catch (e) { if (e && e.name === 'AbortError') return; }
    const url = URL.createObjectURL(file); const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
  async function exportCSV(scope) {
    if (needPro('CSVの書き出し')) return;
    const rows = (state.history || []).filter(h => scope === 'all' || ymOf(h.date) === histMonth).slice().sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    if (!rows.length) { toast('書き出す記録がありません'); return; }
    const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const book = curBook() ? curBook().name : '';
    const text = '\ufeff' + ['日付,項目,種類,口座,金額,帳簿'].concat(rows.map(h => [h.date, h.name, h.kind, h.account, h.amount == null ? '' : h.amount, book].map(q).join(','))).join('\r\n');
    const name = '引き落とし記録_' + book + '_' + (scope === 'all' ? '全部' : histMonth) + '.csv';
    if (N.isNative) { try { await N.shareFile(name, text); } catch (e) { toast('書き出せませんでした'); } return; }
    const file = new File([text], name, { type: 'text/csv' });
    try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; } } catch (e) { if (e && e.name === 'AbortError') return; }
    const url = URL.createObjectURL(file); const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  /* ---------- その場で追加するシート ---------- */
  function openAddSheet(kind, keep) {
    kind = ['fixed', 'once'].includes(kind) ? kind : 'variable';
    keep = keep || {};
    const kname = { variable: '変動費', fixed: '固定費', once: '1回のみの引落' }[kind];
    const accs = visibleAccounts();
    if (!accs.length) { toast('先に「口座 → 口座の登録」で口座を登録してください'); return; }
    const acc = accs.includes(meta.qacc) ? meta.qacc : '';
    const day = meta.qday === 'close' ? 'close' : meta.qday === 'end' || (Number(meta.qday) >= 1 && Number(meta.qday) <= 31) ? (meta.qday === 'end' ? 'end' : Number(meta.qday)) : 27;
    const m = $('#modal');
    m.innerHTML = '<div class="sheet form xsheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">支出を追加</h2>' +
      '<div class="seg askind" role="tablist" aria-label="支出の種類">' + [['variable', '変動費'], ['fixed', '固定費'], ['once', '1回のみ']].map(k => '<button type="button" role="tab" data-askind="' + k[0] + '" class="' + (k[0] === kind ? 'on' : '') + '" aria-selected="' + (k[0] === kind) + '">' + k[1] + '</button>').join('') + '</div>' +
      '<p class="sub askhint" style="margin:0">' + { variable: '毎月金額が変わるもの（カードの引落など）', fixed: '毎月同じ金額のもの（家賃・保険など）', once: '1回だけ引き落とされるもの（年払い・臨時の支払いなど）' }[kind] + '</p>' +
      '<label>項目名<input class="text" id="as-name" autocomplete="off" placeholder="' + (kind === 'once' ? '例：自動車税' : '例：クレジットカード') + '" value="' + esc(keep.name || '') + '"></label>' +
      '<label>金額（わからなければ空欄）<input class="amount wide" id="as-amt" inputmode="numeric" enterkeyhint="done" autocomplete="off" placeholder="未入力" value="' + esc(keep.amt || '') + '"></label>' +
      '<div class="two"><label>引落日' + (kind === 'once' ? '<input class="text" type="date" id="as-date" value="' + (meta.qdate || isoOf(today())) + '">' : daySelect('as-day', day, meta.qnm, true)) + '</label>' +
      '<label>引落口座<select id="as-acc">' + (acc ? '' : '<option value="" selected>選ぶ</option>') + accs.map(a => '<option' + (a === acc ? ' selected' : '') + '>' + esc(a) + '</option>').join('') + '</select></label></div>' +
      (kind === 'variable' ? '<label>何月分の引落か' + monthSelect('as-month', { month: (() => { const T = today(); const n = C.addMonth(T.y, T.m, T.d > 10 ? 1 : 0); return n.y + '-' + String(n.m).padStart(2, '0'); })(), day: null }) + '</label>' : '') +
      '<label>引落日が休日のとき' + shiftSelect('as-shift', validShift(meta.qshift, 'after')) + '</label>' +
      (kind === 'fixed' ? '<label>終了月（ローンなど。なければ空欄）<input class="text" type="month" id="as-end"></label>' : '') +
      '<p class="note" id="as-last" style="margin:0"></p>' +
      '<div class="btnrow"><button id="mCancel">閉じる</button><button id="as-more">追加して続ける</button><button id="mOk" class="primary">追加</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close;
    m.onclick = e => { if (e.target === m) close(); };
    m.querySelectorAll('[data-askind]').forEach(b => b.addEventListener('click', () => {
      if (b.dataset.askind === kind) return;
      openAddSheet(b.dataset.askind, { name: $('#as-name').value, amt: $('#as-amt').value, acc: $('#as-acc').value });
    }));
    const amt = $('#as-amt');
    amt.addEventListener('blur', () => { const v = parseAmount(amt.value); if (!Number.isNaN(v)) amt.value = yenTxt(v); });
    let added = null;
    const add = () => {
      const name = $('#as-name').value.trim(); const v = parseAmount(amt.value); const a = $('#as-acc').value;
      if (!name) { toast('項目名を入力してください'); $('#as-name').focus(); return false; }
      if (Number.isNaN(v)) { toast('金額は数字で入力してください'); amt.focus(); return false; }
      if (!a) { toast('引落口座を選んでください'); return false; }
      const shift = validShift($('#as-shift').value, 'after');
      const it = { id: uid(kind === 'fixed' ? 'f' : kind === 'once' ? 'o' : 'v'), name, account: a, amount: v, memo: '', updatedAt: new Date().toISOString(), hidden: false, shift };
      const msel = $('#as-month'); if (kind === 'variable' && msel && msel.value) it.month = msel.value;
      if (kind === 'once') {
        const dv = $('#as-date').value; if (!/^\d{4}-\d{2}-\d{2}$/.test(dv)) { toast('引落日を選んでください'); return false; }
        it.date = dv; meta.qdate = dv;
      } else {
        const dv = $('#as-day').value; setDay(it, dv); meta.qday = it.day; meta.qnm = it.nm ? 1 : 0;
      }
      if (kind === 'fixed') { const e = $('#as-end'); it.end = e && e.value ? e.value : null; }
      state.once = state.once || [];
      state[kind].push(it); meta.qacc = a; meta.qshift = shift; saveMeta(); save();
      added = it.id;
      toast('「' + name + '」を' + { variable: '変動費', fixed: '固定費', once: '1回のみの引落' }[kind] + 'に追加しました');
      return true;
    };
    $('#mOk').onclick = () => {
      if (!add()) return;
      close();
      const want = kind === 'fixed' ? 'fixed' : 'variable';
      if (meta.page === 'variable' || meta.page === 'fixed') { if (meta.page !== want) { meta.page = want; saveMeta(); } renderAll(); } else renderKeep();
      const row = main.querySelector('.row[data-id="' + added + '"]');
      if (row) { row.scrollIntoView({ block: 'center' }); row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 1600); }
    };
    $('#as-more').onclick = () => {
      if (!add()) return;
      $('#as-last').textContent = '追加しました：' + $('#as-name').value.trim();
      $('#as-name').value = ''; amt.value = ''; $('#as-name').focus();
      renderKeep();
    };
    $('#as-name').focus();
  }

  /* ---------- バックアップ ---------- */
  function stampFile(t) { const p = n => String(n).padStart(2, '0'); return t.getFullYear() + p(t.getMonth() + 1) + p(t.getDate()) + '-' + p(t.getHours()) + p(t.getMinutes()); }
  async function doBackup() {
    const now = new Date();
    save();
    const data = allBooksData(now);
    const name = '家計バックアップ_' + stampFile(now) + '.json';
    const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
    const done = () => { meta.lastBackupAt = now.toISOString(); saveMeta(); renderKeep(); toast('バックアップを作りました'); };
    if (N.isNative) {
      try { if (await N.shareFile(name, JSON.stringify(data, null, 1))) done(); else toast('バックアップをやめました'); }
      catch (e) { toast('バックアップを作れませんでした'); }
      return;
    }
    try {
      const file = new File([blob], name, { type: 'application/json' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: name });
        done(); return;
      }
    } catch (e) {
      if (e && e.name === 'AbortError') { toast('バックアップをやめました'); return; }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    done();
  }

  function restoreBooksData(raw, title) {
    let list;
    try {
      if (!raw || !Array.isArray(raw.books) || !raw.books.length) throw new Error('帳簿が入っていません');
      list = raw.books.map((b, i) => ({ id: i === 0 ? 'main' : String(b.id && b.id !== 'main' ? b.id : uid('b')), name: String(b.name || '帳簿' + (i + 1)), data: normalize(b.data) }));
    } catch (err) { toast('戻せませんでした：' + (err.message || '形式が違います')); return; }
    const body = '<dl>' + list.map(b => '<dt>' + esc(b.name) + '</dt><dd>口座' + b.data.accounts.length + '・支出' + (b.data.variable.length + b.data.fixed.length + b.data.once.length) + '件</dd>').join('') + '</dl>' +
      '<p class="flag" style="margin:0">今のすべての帳簿は、この時点の内容に置きかわります。</p>';
    confirmSheet(title + 'に戻しますか？', body, 'この時点に戻す', () => {
      try { if (books) books.list.forEach(b => localStorage.removeItem(dataKey(b.id))); } catch (e2) { /* 上書きで置きかわる */ }
      const curIdx = Math.max(0, raw.books.findIndex(b => b.id === raw.current));
      books = { current: list[curIdx].id, list: list.map(b => ({ id: b.id, name: b.name })) };
      list.forEach(b => { try { localStorage.setItem(dataKey(b.id), JSON.stringify(b.data)); } catch (e2) { toast('保存できませんでした'); } });
      saveBooks(); state = readBook(books.current) || emptyState();
      meta.page = 'prep'; saveMeta(); renderAll(); window.scrollTo(0, 0); toast('戻しました');
    }, true);
  }

  function onRestoreFile(e) {
    const f = e.target.files && e.target.files[0]; e.target.value = '';
    if (!f) return;
    const rd = new FileReader();
    rd.onload = () => {
      let raw;
      try { raw = JSON.parse(String(rd.result)); } catch (err) { toast('読み込めませんでした：ファイルの形式が違います'); return; }
      const sum = a => a.reduce((s, x) => s + (x.amount || 0), 0);
      const when = raw.exportedAt ? stampText(raw.exportedAt).replace('更新：', '') : (raw.source ? raw.source + ' から作成' : '不明');
      if (raw && raw.kind === 'books' && Array.isArray(raw.books)) {
        // すべての帳簿のバックアップ
        let list;
        try {
          if (!raw.books.length) throw new Error('帳簿が入っていません');
          list = raw.books.map((b, i) => ({ id: i === 0 ? 'main' : String(b.id && b.id !== 'main' ? b.id : uid('b')), name: String(b.name || '帳簿' + (i + 1)), data: normalize(b.data) }));
        } catch (err) { toast('読み込めませんでした：' + (err.message || 'ファイルの形式が違います')); return; }
        const body = '<dl><dt>ファイル</dt><dd>' + esc(f.name) + '</dd><dt>作成</dt><dd>' + esc(when) + '</dd>' +
          list.map(b => '<dt>' + esc(b.name) + '</dt><dd>口座' + b.data.accounts.length + '・支出' + (b.data.variable.length + b.data.fixed.length + b.data.once.length) + '件</dd>').join('') + '</dl>' +
          (state ? '<p class="flag" style="margin:0">今アプリに入っているすべての帳簿は上書きされ、元に戻せません。</p>' : '');
        confirmSheet('すべての帳簿（' + list.length + '冊）を復元しますか？', body, state ? '上書きして復元' : '読み込む', () => {
          try { if (books) books.list.forEach(b => localStorage.removeItem(dataKey(b.id))); } catch (e2) { /* 上書きで置きかわる */ }
          const curIdx = Math.max(0, raw.books.findIndex(b => b.id === raw.current));
          books = { current: list[curIdx].id, list: list.map(b => ({ id: b.id, name: b.name })) };
          list.forEach(b => { try { localStorage.setItem(dataKey(b.id), JSON.stringify(b.data)); } catch (e2) { toast('保存できませんでした'); } });
          saveBooks(); state = readBook(books.current) || emptyState();
          meta.page = 'prep'; saveMeta(); renderAll(); window.scrollTo(0, 0); toast('読み込みました');
        }, !!state);
        return;
      }
      // 1冊分のデータ（以前の版のバックアップ・初期データ）→ 今の帳簿へ
      let d;
      try { d = normalize(raw); } catch (err) { toast('読み込めませんでした：' + (err.message || 'ファイルの形式が違います')); return; }
      const bn = curBook() ? curBook().name : 'メイン';
      const body = '<dl><dt>ファイル</dt><dd>' + esc(f.name) + '</dd><dt>作成</dt><dd>' + esc(when) + '</dd>' +
        '<dt>変動費</dt><dd>' + d.variable.length + '件・' + nf.format(sum(d.variable)) + '円</dd>' +
        '<dt>固定費</dt><dd>' + d.fixed.length + '件・' + nf.format(sum(d.fixed)) + '円</dd>' +
        (d.once.length ? '<dt>1回のみ</dt><dd>' + d.once.length + '件・' + nf.format(sum(d.once)) + '円</dd>' : '') +
        '<dt>口座</dt><dd>' + d.accounts.length + '口座</dd><dt>読み込み先</dt><dd>帳簿「' + esc(bn) + '」</dd></dl>' +
        (state && (state.accounts.length || state.variable.length || state.fixed.length) ? '<p class="flag" style="margin:0">帳簿「' + esc(bn) + '」の今の内容は上書きされ、元に戻せません。ほかの帳簿はそのままです。</p>' : '');
      confirmSheet('帳簿「' + bn + '」に読み込みますか？', body, '読み込む', () => {
        ensureBooks(); state = d; meta.page = 'prep'; saveMeta(); save(); renderAll(); window.scrollTo(0, 0); toast('読み込みました');
      }, !!state);
    };
    rd.onerror = () => toast('ファイルを読めませんでした');
    rd.readAsText(f);
  }

  /* ---------- 移動ボタン ---------- */
  const PAGES = ['prep', 'variable', 'fixed', 'balance', 'income', 'history', 'settings', 'flow'];
  const TYPING = 'input:not([type="file"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), select, textarea';
  // 指が触れている間は下のタブを出し入れしない（ボタンを押した瞬間にタブが重なるのを防ぐ）
  let pointerDown = false;
  let pdTimer = 0;
  const pointerEnd = () => { clearTimeout(pdTimer); pointerDown = false; setTimeout(syncTyping, 120); };
  // 指を離した合図が届かないこともあるので、1.5秒たったら必ず戻す
  document.addEventListener('pointerdown', () => { pointerDown = true; clearTimeout(pdTimer); pdTimer = setTimeout(pointerEnd, 1500); }, true);
  document.addEventListener('pointerup', pointerEnd, true);
  document.addEventListener('pointercancel', pointerEnd, true);
  document.addEventListener('touchend', pointerEnd, true);
  window.addEventListener('scroll', () => { if (!pointerDown && document.body.classList.contains('typing')) syncTyping(); }, { passive: true });
  // キーボードが一度開いてから閉じたら、入力欄に印が残っていても下のタブを戻す（iPhoneで「完了」を押したときなど）
  const VV = window.visualViewport; let kbSeen = false;
  // 画面のいちばん高いときの高さを覚えておき、見えている高さがそれより大きく減っていたら「キーボードが開いている」とみなす
  // （Safari・Chromeは見える範囲だけが縮み、アプリ版は画面そのものが縮むので、どちらでも分かるようにする）
  let fullH = window.innerHeight;
  const visH = () => VV ? VV.height * (VV.scale || 1) : window.innerHeight;
  window.addEventListener('orientationchange', () => { fullH = 0; setTimeout(() => { fullH = Math.max(window.innerHeight, visH()); syncTyping(); }, 400); });
  window.addEventListener('resize', () => { if (!document.body.classList.contains('typing')) fullH = Math.max(fullH, window.innerHeight); syncTyping(); });
  const kbOpen = () => { fullH = Math.max(fullH, window.innerHeight); return fullH - visH() > 120; };
  function syncTyping() {
    if (pointerDown) return;
    const a = document.activeElement;
    const focused = !!(a && a.isConnected && a !== document.body && a.matches(TYPING));
    if (!focused) kbSeen = false; else if (VV && kbOpen()) kbSeen = true;
    document.body.classList.toggle('typing', focused && !(kbSeen && !kbOpen()));
  }
  if (VV) VV.addEventListener('resize', () => syncTyping());
  const nav = $('#nav');
  nav.addEventListener('click', e => {
    const b = e.target.closest('[data-page]'); if (!b) return;
    if (meta.page === b.dataset.page || (b.dataset.page === 'variable' && meta.page === 'fixed')) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    meta.page = b.dataset.page; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0);
  });
  // 入力中はキーボードと重ならないよう隠す（ファイル選択は除く。描き直しで入力欄が消えた時も戻す）
  document.addEventListener('focusin', () => { kbSeen = false; syncTyping(); setTimeout(syncTyping, 700); });
  document.addEventListener('focusout', () => setTimeout(syncTyping, 120));
  window.addEventListener('focus', () => syncTyping());
  window.addEventListener('pageshow', () => syncTyping());

  $('#helpBtn').addEventListener('click', () => showHelp());
  // シート（使い方など）を開いている間は、後ろの画面がスクロールしないようにする
  (() => { const m = $('#modal'); if (!m || typeof MutationObserver !== 'function') return;
    const sync = () => document.documentElement.classList.toggle('modal-open', !m.hidden);
    new MutationObserver(sync).observe(m, { attributes: true, attributeFilter: ['hidden'] }); sync(); })();

  /* ---------- 表示の明るさ（自動・ライト・ダーク） ---------- */
  const THEMES = [['light', 'ライト', 'いつも明るい表示（標準）'], ['dark', 'ダーク', 'いつも暗い表示'], ['auto', '自動', '端末の設定に合わせる']];
  function themeOf() { return ['auto', 'dark'].includes(meta.theme) ? meta.theme : 'light'; } // 標準はライト
  function applyTheme() {
    const t = themeOf(); const root = document.documentElement;
    if (t === 'auto') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', t);
    const col = proActive() ? colorOf() : 'blue';
    if (col === 'blue') root.removeAttribute('data-color'); else root.setAttribute('data-color', col);
    const bi = document.querySelector('.brand-img'); if (bi && col !== 'blue') bi.setAttribute('src', 'icon-' + col + '-180.png');
    // Webアプリ版：ホーム画面に追加するときのアイコンも、選んだ色にする（追加し直すと反映）
    const ti = document.querySelector('link[rel="apple-touch-icon"]'); if (ti) ti.setAttribute('href', col === 'blue' ? 'apple-touch-icon-v3.png' : 'icon-' + col + '-180.png');
    const dark = t === 'dark' || (t === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    const TC = { blue: ['#E3EEFB', '#13213A'], pink: ['#F7CFDD', '#3A1D2E'], green: ['#C9EBD9', '#173327'], purple: ['#D9CEF7', '#241E3D'], orange: ['#F8D3B8', '#382315'] }[col];
    document.querySelectorAll('meta[name="theme-color"]').forEach(m => { m.setAttribute('content', TC[dark ? 1 : 0]); m.removeAttribute('media'); });

  }
  function openTheme() {
    const t = themeOf(); const m = $('#modal');
    m.innerHTML = '<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="mt"><h2 id="mt">表示の明るさ</h2>' +
      '<div class="theme-seg">' + THEMES.map(x => '<button data-theme-pick="' + x[0] + '" class="' + (x[0] === t ? 'on' : '') + '">' + x[1] + '</button>').join('') + '</div>' +
      '<p class="sub" style="margin:0">' + THEMES.map(x => x[1] + '：' + x[2]).join('　') + '</p>' +
      '<div class="btnrow"><button id="mCancel">閉じる</button></div></div>';
    m.hidden = false;
    const close = () => { m.hidden = true; m.innerHTML = ''; };
    $('#mCancel').onclick = close; m.onclick = e => { if (e.target === m) close(); };
    m.querySelectorAll('[data-theme-pick]').forEach(b => b.addEventListener('click', () => {
      meta.theme = b.dataset.themePick; saveMeta(); applyTheme();
      m.querySelectorAll('[data-theme-pick]').forEach(x => x.classList.toggle('on', x === b));
    }));
  }
  $('#setBtn').addEventListener('click', () => { if (!state) { toast('設定は「空の状態ではじめる」か「サンプルデータで試してみる」を押すと開けます'); return; } meta.page = 'settings'; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0); });
  try { window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme); } catch (e) { /* 古い端末 */ }
  const fabTop = $('#fabTop'), fabAdd = $('#fabAdd');
  const syncFab = () => {
    fabTop.hidden = !state || window.scrollY < 500;
    const pg = meta.page;
    fabAdd.hidden = !state || !(pg === 'variable' || pg === 'fixed' || pg === 'income');
    if (!fabAdd.hidden) fabAdd.textContent = pg === 'fixed' ? '＋ 固定費' : pg === 'income' ? '＋ 収入' : '＋ 変動費';
  };
  window.addEventListener('scroll', () => { cancelAnimationFrame(syncFab._r); syncFab._r = requestAnimationFrame(() => { syncFab(); syncPill(); }); }, { passive: true });
  $('#bookPill').addEventListener('click', openBookSwitch);
  fabTop.addEventListener('click', () => window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }));
  fabAdd.addEventListener('click', () => meta.page === 'income' ? openIncAddSheet(meta.incNewKind) : openAddSheet(meta.page === 'fixed' ? 'fixed' : 'variable'));
  main.addEventListener('click', e => { if (e.target.closest('[data-act="fix-back-list"]')) { flowRange = null; histMonth = isoToday().slice(0, 7); openFixBack(); } });
  $('#books').addEventListener('click', e => {
    const b = e.target.closest('[data-book]'); if (b) { switchBook(b.dataset.book); return; }
    if (e.target.closest('[data-act="book-add"]')) { ensureBooks(); if (books.list.length >= 1 && needPro('帳簿の追加')) return; meta.page = 'balance'; meta.btab = 'books'; meta.reorder = null; saveMeta(); renderAll(); window.scrollTo(0, 0); const n = $('#booknew'); if (n) n.focus(); }
  });

  /* ---------- 起動 ---------- */
  /* ---------- 金額欄の「×」（タップで消す） ---------- */
  // 金額欄が作られるたびに自動で「×」を付ける（描き直し・確認画面の中も）
  function addClear(inp) {
    if (inp._clr || !inp.isConnected) return;
    inp._clr = true;
    const needCalc = !inp.hasAttribute('data-nocalc') && !inp.parentNode.querySelector('.calcbtn');
    const wrap = document.createElement('span'); wrap.className = 'amtwrap';
    // 幅の指定は入れ物に引き継ぐ
    if (inp.classList.contains('wide')) wrap.classList.add('wide');
    inp.parentNode.insertBefore(wrap, inp); wrap.appendChild(inp);
    if (needCalc) { // 金額欄にはどこでも電卓を付ける
      let host = wrap;
      if (inp.classList.contains('wide')) { host = document.createElement('span'); host.className = 'amtcalc'; wrap.parentNode.insertBefore(host, wrap); host.appendChild(wrap); }
      const cb = document.createElement('button'); cb.type = 'button'; cb.className = 'calcbtn'; cb.setAttribute('aria-label', '電卓で計算'); cb.innerHTML = CALC_ICON;
      host === wrap ? wrap.after(cb) : host.appendChild(cb);
      cb.addEventListener('click', e => { e.preventDefault(); e.stopPropagation();
        const lab = inp.closest('label'); const nm = inp.getAttribute('aria-label') || (lab ? (lab.childNodes[0] && lab.childNodes[0].textContent || '').trim() : '') || '金額';
        openCalc(inp, nm.replace(/の金額$/, '')); });
    }
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'clr'; btn.setAttribute('aria-label', '金額を消す'); btn.textContent = '×';
    wrap.appendChild(btn);
    const sync = () => wrap.classList.toggle('has', inp.value !== '');
    inp.addEventListener('input', sync); sync();
    btn.addEventListener('pointerdown', e => e.preventDefault()); // 入力中のキーボードを閉じない
    btn.addEventListener('click', () => {
      inp.value = '';
      inp.dispatchEvent(new Event('input', { bubbles: true })); // 保存・計算は通常の入力と同じ流れ
      inp.dispatchEvent(new Event('blur'));
      sync(); inp.focus();
    });
  }
  function scanAmounts(root) { (root || document).querySelectorAll('input.amount').forEach(addClear); }
  try {
    new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) { if (n.matches && n.matches('input.amount')) addClear(n); else if (n.querySelectorAll) scanAmounts(n); } })
      .observe(document.body, { childList: true, subtree: true });
  } catch (e) { /* 古い端末では「×」なし */ }

  /** 設定 → 表示：アプリ版だけ、Face ID／パスコードのロック */
  let lockKind = 'faceid';
  function lockCardHTML() {
    if (!N.isNative) return '';
    const nm = lockKind === 'touchid' ? 'Touch ID' : lockKind === 'passcode' ? 'パスコード' : 'Face ID';
    return '<div class="card form"><div class="shead">ロック<span class="sub">アプリを開くときと、ホーム画面やほかのアプリから戻ったときに、' + nm + 'で本人確認をします。確認はiPhoneの中だけで行い、どこにも送りません</span></div>' +
      '<label class="switch-row"><span>' + nm + 'でロックする</span><input type="checkbox" id="lockOn"' + (meta.lock ? ' checked' : '') + '></label></div>';
  }
  /** ロック画面：アプリ版でロックがオンのとき、開いたときと、裏から戻ったときに毎回出す */
  function setupLock() {
    if (!N.isNative) return;
    N.authAvailable().then(r => { if (r && r.kind) lockKind = r.kind; });
    let el = null, busy = false, hiddenAt = 0, needAuth = false;
    const show = () => {
      if (el) return;
      el = document.createElement('div'); el.id = 'lockScreen'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'ロック中');
      el.innerHTML = '<img src="icon-' + (['pink', 'green', 'purple', 'orange'].includes(meta.color) ? meta.color : 'blue') + '-180.png" alt="引落ナビ" class="lk-logo"><p>ロックされています</p><button class="primary" id="lkBtn">ロックを解除</button>';
      document.body.appendChild(el); document.documentElement.classList.add('modal-open');
      el.querySelector('#lkBtn').addEventListener('click', ask);
    };
    const hide = () => { if (el) { el.remove(); el = null; } if ($('#modal').hidden) document.documentElement.classList.remove('modal-open'); };
    const ask = async () => {
      if (busy) return; busy = true;
      const r = await N.authenticate('引落ナビを開きます');
      busy = false;
      if (r && r.ok) { needAuth = false; hide(); }
      else if (r && r.available === false) { needAuth = false; meta.lock = false; saveMeta(); hide(); toast('パスコードが設定されていないため、ロックをやめました'); }
    };
    if (meta.lock) { needAuth = true; show(); setTimeout(ask, 300); }
    // 裏に回ったら隠し、戻ったら毎回本人確認する
    const away = () => { if (!meta.lock) return; hiddenAt = Date.now(); needAuth = true; show(); };
    const back = () => {
      if (!meta.lock || !el) return;
      if (busy) return; // 本人確認の途中（パスコード入力など）は何もしない
      if (needAuth) setTimeout(ask, 300); else hide();
    };
    document.addEventListener('visibilitychange', () => { if (document.hidden) away(); else back(); });
    window.addEventListener('pagehide', away);
    N.onAppState && N.onAppState(active => { if (active) back(); else if (!busy) away(); });
  }
  function boot() {
  load();
  applyTheme();
  setTimeout(() => scanAmounts(), 0);
  renderAll();
  showSaved();
  setupLock();
  // 日付が変わったら確認日と集計を更新（入力中は邪魔しない）
  const tick = () => { if (keyOf(today()) !== todayKey && !(document.activeElement && document.activeElement.matches('input,select'))) renderKeep(); };
  setInterval(tick, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { tick(); syncTyping(); } });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  /* ---------- 新しい版のお知らせ（ホーム画面に追加したWeb版） ----------
     開いたとき・戻ったとき・開いている間は5分ごとに、サーバーの sw.js の版名と、いま使っている保存分の版名を比べる。
     違えば「更新する」を出す。勝手には読み込み直さない。 */
  if (!N.isNative && 'serviceWorker' in navigator && location.protocol !== 'file:') {
    let shown = false, lastCheck = 0, regRef = null;
    const showUpdate = () => {
      if (shown) return; shown = true;
      const bar = document.createElement('div'); bar.className = 'updbar'; bar.setAttribute('role', 'status');
      bar.innerHTML = '<span>新しい版があります</span><button type="button" class="primary small" id="updGo">更新する</button><button type="button" class="small updx" id="updLater">あとで</button>';
      document.body.appendChild(bar);
      $('#updGo').onclick = async () => {
        $('#updGo').disabled = true; $('#updGo').textContent = '更新中…';
        try { saveMeta(); } catch (e) {}
        const done = () => location.reload();
        navigator.serviceWorker.addEventListener('controllerchange', done, { once: true });
        try { if (regRef) await regRef.update(); } catch (e) {}
        setTimeout(done, 4000); // 入れ替わりの合図が来なくても読み込み直す
      };
      $('#updLater').onclick = () => { bar.remove(); shown = false; lastCheck = Date.now() + 30 * 60000; }; // 30分は聞かない
    };
    const check = async () => {
      const now = Date.now(); if (shown || now - lastCheck < 60000) return; lastCheck = now;
      try {
        const txt = await (await fetch('sw.js?t=' + now, { cache: 'no-store' })).text();
        const m = txt.match(/const CACHE = '([^']+)'/); if (!m) return;
        const keys = await caches.keys();
        if (keys.length && !keys.includes(m[1])) { if (regRef) regRef.update().catch(() => {}); showUpdate(); }
      } catch (e) { /* つながらないときは何もしない */ }
    };
    navigator.serviceWorker.register('sw.js').then(reg => { regRef = reg; }).catch(() => {});
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    setTimeout(check, 2500);
    setInterval(() => { if (document.visibilityState === 'visible') check(); }, 5 * 60000);
  }
  if (N.isNative) {
    refreshPro(); refreshIcon();
    // iCloudの状態を確認（ウェルカム画面で復元を出す・自動バックアップ）
    N.cloudAvailable().then(async ok => {
      cloud.available = ok;
      if (ok) cloud.data = await N.cloudLoad();
      renderKeep();
      if (ok && state) snapshot();
    });
  }
  }
  Promise.resolve(N.ready).catch(() => {}).then(boot);
})();
