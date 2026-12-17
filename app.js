/* =========================================================
   단가스캔 (UnitScan) — app.js
   - 가격표·상품 사진(카메라/앨범)을 /api/analyze(Gemini)로 읽어 이름·가격·용량·행사 자동 입력
   - 100g·100ml·1개당 실질 단가 계산(행사·묶음 할인 반영) → A·B 두 상품 비교
   - 쿠팡 파트너스(AF1719979)·네이버쇼핑 검색 연결, 공유 링크(?p=...)
   - 관리자 모드(?admin=1)에서만 관리자 도구·간편링크 생성기 노출
   ========================================================= */
(function () {
  'use strict';

  var VERSION = 'v1.0.1';
  var PARTNER_ID = 'AF1719979';
  var LS_ADMIN = 'unitscan.admin';
  var LS_PARTNER = 'unitscan.partner';

  var root = document.documentElement;

  /* ---------- 작은 도우미 ---------- */
  function $(id) { return document.getElementById(id); }
  function fmtWon(n) {
    if (!isFinite(n)) return '—';
    var rounded = n >= 100 ? Math.round(n) : Math.round(n * 10) / 10;
    return rounded.toLocaleString('ko-KR') + '원';
  }
  function fmtNum(n, digits) {
    if (!isFinite(n)) return '—';
    var d = typeof digits === 'number' ? digits : (n >= 100 ? 0 : n >= 10 ? 1 : 2);
    return n.toLocaleString('ko-KR', { maximumFractionDigits: d, minimumFractionDigits: 0 });
  }
  var toastTimer = 0;
  function toast(msg) {
    var el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.classList.remove('show');
      setTimeout(function () { el.hidden = true; }, 220);
    }, 2200);
  }
  function status(msg, kind) {
    var el = $('scanStatus');
    if (!el) return;
    if (!msg) { el.hidden = true; el.className = 'scan-status'; return; }
    el.hidden = false;
    el.textContent = msg;
    el.className = 'scan-status' + (kind === 'busy' ? ' is-busy' : kind === 'error' ? ' is-error' : '');
  }

  /* ---------- 관리자 모드 ---------- */
  function isAdmin() {
    try { return localStorage.getItem(LS_ADMIN) === '1'; } catch (e) { return root.getAttribute('data-mode') === 'admin'; }
  }
  function applyAdminUI() {
    var admin = isAdmin();
    root.setAttribute('data-mode', admin ? 'admin' : 'customer');
    var panel = $('adminPanel');
    var chip = $('adminChip');
    var btn = $('btnAdmin');
    if (panel) panel.hidden = !admin;
    if (chip) chip.hidden = !admin;
    if (btn) btn.hidden = true; // 관리자 도구는 ?admin=1 주소로만 연다
    if (admin) {
      var p = $('adminPartner');
      if (p) {
        var saved = '';
        try { saved = localStorage.getItem(LS_PARTNER) || ''; } catch (e) { saved = ''; }
        p.value = saved || PARTNER_ID;
      }
    }
  }
  function setAdmin(on) {
    try {
      if (on) localStorage.setItem(LS_ADMIN, '1');
      else localStorage.removeItem(LS_ADMIN);
    } catch (e) { /* 저장 불가 환경 */ }
    var url = location.pathname + (on ? '?admin=1' : '');
    if (location.hash) url += location.hash;
    location.replace(url);
  }

  /* ---------- 단위와 단가 계산 ---------- */
  var UNIT_INFO = {
    g: { family: 'mass', factor: 1, label: 'g', per: '100g' },
    kg: { family: 'mass', factor: 1000, label: 'kg', per: '100g' },
    ml: { family: 'volume', factor: 1, label: 'ml', per: '100ml' },
    L: { family: 'volume', factor: 1000, label: 'L', per: '100ml' },
    ea: { family: 'count', factor: 1, label: '개', per: '1개' },
    mae: { family: 'count', factor: 1, label: '매', per: '1매' },
    m: { family: 'length', factor: 1, label: 'm', per: '1m' }
  };
  var PROMO_FREE = { none: 0, '1+1': 1, '2+1': 0.5, '3+1': 1 / 3 };
  var PROMO_TEXT = { none: '정가', '1+1': '1+1', '2+1': '2+1', '3+1': '3+1', bundle: '묶음 할인' };

  // 받침 유무에 맞는 조사를 고른다 (쿠팡이 / 마트가)
  function josa(word, withBatchim, withoutBatchim) {
    var s = String(word || '').trim();
    if (!s) return withBatchim;
    var code = s.charCodeAt(s.length - 1);
    if (code >= 0xAC00 && code <= 0xD7A3) return (code - 0xAC00) % 28 === 0 ? withoutBatchim : withBatchim;
    return withoutBatchim;
  }

  function familyLabel(family) {
    if (family === 'mass') return '무게';
    if (family === 'volume') return '용량';
    if (family === 'count') return '개수';
    if (family === 'length') return '길이';
    return '단위';
  }

  /**
   * 실질 단가: 결제 금액 ÷ 실제로 받는 총량
   * - 행사(1+1·2+1·3+1)는 표시 가격·용량에 증정 비율만큼 더 받는 것으로 계산
   * - 묶음 할인은 결제 금액에서 할인율만큼 뺀다
   */
  function calcSide(side) {
    var priceEl = $('price' + side);
    var amountEl = $('amount' + side);
    var unitEl = $('unit' + side);
    var promoEl = $('promo' + side);
    var bundleEl = $('bundle' + side);

    var price = parseFloat(priceEl && priceEl.value);
    var amount = parseFloat(amountEl && amountEl.value);
    var unit = (unitEl && unitEl.value) || 'g';
    var promo = (promoEl && promoEl.value) || 'none';
    var bundle = parseFloat(bundleEl && bundleEl.value);
    var info = UNIT_INFO[unit] || UNIT_INFO.g;

    if (!(price > 0) || !(amount > 0)) return null;

    var paid = price;
    if (promo === 'bundle' && bundle > 0 && bundle < 100) paid = price * (1 - bundle / 100);
    var freeRatio = PROMO_FREE[promo] || 0;
    var totalBase = amount * info.factor * (1 + freeRatio);

    if (!(totalBase > 0)) return null;

    var perBase = paid / totalBase;              // 원 / 기본단위(g, ml, 개, m)
    var per100 = perBase * 100;                  // 100g · 100ml 기준
    if (info.family === 'count' || info.family === 'length') per100 = perBase; // 1개·1m 기준

    return {
      side: side,
      price: price,
      paid: paid,
      amount: amount,
      unit: unit,
      unitLabel: info.label,
      family: info.family,
      perLabel: info.per,
      totalAmount: amount * (1 + freeRatio),
      per100: per100,
      perBase: perBase,
      promo: promo,
      promoText: promo === 'bundle' && bundle > 0 ? '묶음 -' + fmtNum(bundle, 0) + '%' : (PROMO_TEXT[promo] || '정가')
    };
  }

  function renderSide(side, calc) {
    var box = $('result' + side);
    if (!box) return;
    var priceEl = box.querySelector('.pc-unit-price');
    var subEl = box.querySelector('.pc-sub');
    if (!calc) {
      if (priceEl) priceEl.textContent = '—';
      if (subEl) subEl.textContent = '값을 넣으면 바로 계산돼요';
      return;
    }
    if (priceEl) {
      priceEl.textContent = calc.perLabel === '1개' || calc.perLabel === '1매' || calc.perLabel === '1m'
        ? fmtWon(calc.per100) + ' / ' + calc.perLabel
        : fmtWon(calc.per100) + ' / ' + calc.perLabel;
    }
    if (subEl) {
      var parts = [];
      parts.push('받는 양 ' + fmtNum(calc.totalAmount, 2) + calc.unitLabel);
      if (calc.promo !== 'none') parts.push(calc.promoText + ' 적용');
      if (calc.paid !== calc.price) parts.push('결제 ' + fmtWon(calc.paid));
      subEl.textContent = parts.join(' · ');
    }
  }

  function updateCompare() {
    var a = calcSide('A');
    var b = calcSide('B');
    renderSide('A', a);
    renderSide('B', b);

    var verdict = $('verdict');
    var hint = $('compareHint');
    var winA = $('winA');
    var winB = $('winB');
    if (winA) winA.hidden = true;
    if (winB) winB.hidden = true;

    if (!a || !b) {
      if (verdict) verdict.hidden = true;
      if (hint) {
        hint.hidden = false;
        hint.textContent = (a || b)
          ? '한쪽만 채워졌어요. 다른 상품의 가격·용량을 넣으면 어느 쪽이 더 싼지 바로 알려드려요.'
          : '두 상품의 가격·용량을 넣으면 어느 쪽이 100g당 얼마인지 바로 알려드려요.';
      }
      return;
    }

    if (a.family !== b.family) {
      if (verdict) verdict.hidden = true;
      if (hint) {
        hint.hidden = false;
        hint.textContent = '한쪽은 ' + familyLabel(a.family) + ', 다른 쪽은 ' + familyLabel(b.family) +
          ' 기준이라 단가를 나란히 놓을 수 없어요. 같은 단위(예: g·kg)로 맞추면 비교해 드려요.';
      }
      return;
    }

    if (hint) hint.hidden = true;
    if (!verdict) return;
    verdict.hidden = false;

    var cheaper = a.per100 === b.per100 ? 'same' : (a.per100 < b.per100 ? 'A' : 'B');
    var label = $('verdictLabel');
    var value = $('verdictValue');
    var note = $('verdictNote');
    var storeNameA = ($('storeA') && $('storeA').value.trim()) || 'A';
    var storeNameB = ($('storeB') && $('storeB').value.trim()) || 'B';

    if (cheaper === 'same') {
      if (label) label.textContent = '단가가 같아요';
      if (value) value.innerHTML = fmtWon(a.per100) + ' / ' + a.perLabel;
      if (note) note.textContent = '행사·용량까지 반영한 실질 단가가 같습니다. 가까운 쪽이나 필요한 양으로 고르세요.';
    } else {
      var win = cheaper === 'A' ? a : b;
      var lose = cheaper === 'A' ? b : a;
      var winStore = cheaper === 'A' ? storeNameA : storeNameB;
      var loseStore = cheaper === 'A' ? storeNameB : storeNameA;
      var diffPct = (lose.per100 - win.per100) / lose.per100 * 100;
      var diffWon = lose.per100 - win.per100;
      if (label) label.textContent = winStore + josa(winStore, '이', '가') + ' 더 저렴';
      if (value) {
        value.innerHTML = fmtWon(win.per100) + ' / ' + win.perLabel +
          '<em>' + fmtNum(diffPct, 1) + '% 낮음</em>';
      }
      if (note) {
        note.innerHTML = '<b>' + winStore + '</b>(' + fmtWon(win.paid) + ')' + josa(winStore, '이', '가') + ' ' + win.perLabel + '당 <b>' + fmtWon(diffWon) +
          '</b> 더 쌉니다. 같은 양을 살 때 ' + loseStore + josa(loseStore, '보다', '보다') + ' <b>' + fmtNum(diffPct, 1) + '%</b> 덜 내요.';
      }
      var badge = cheaper === 'A' ? winA : winB;
      if (badge) badge.hidden = false;
    }

    // 막대: 단가가 낮을수록 길게
    var max = Math.max(a.per100, b.per100) || 1;
    var barA = $('barA');
    var barB = $('barB');
    if (barA) barA.style.width = Math.max(6, (a.per100 / max) * 100) + '%';
    if (barB) barB.style.width = Math.max(6, (b.per100 / max) * 100) + '%';

    var nameA = $('barNameA');
    var nameB = $('barNameB');
    var storeA = ($('storeA') && $('storeA').value.trim()) || 'A';
    var storeB = ($('storeB') && $('storeB').value.trim()) || 'B';
    if (nameA) nameA.textContent = storeA.slice(0, 6);
    if (nameB) nameB.textContent = storeB.slice(0, 6);
    var priceA = $('barPriceA');
    var priceB = $('barPriceB');
    if (priceA) priceA.textContent = fmtWon(a.per100) + ' / ' + a.perLabel;
    if (priceB) priceB.textContent = fmtWon(b.per100) + ' / ' + b.perLabel;
  }

  /* ---------- 검색 링크 ---------- */
  function partnerId() {
    var saved = '';
    try { saved = localStorage.getItem(LS_PARTNER) || ''; } catch (e) { saved = ''; }
    var p = ($('adminPartner') && $('adminPartner').value.trim()) || '';
    var id = (p || saved || PARTNER_ID).replace(/[^A-Za-z0-9]/g, '');
    return id || PARTNER_ID;
  }

  function coupangSearchUrl(name) {
    var q = encodeURIComponent(name);
    return 'https://www.coupang.com/np/search?q=' + q + '&lptag=' + encodeURIComponent(partnerId()) + '&subId=unitscan';
  }
  function naverSearchUrl(name) {
    return 'https://search.shopping.naver.com/search/all?query=' + encodeURIComponent(name);
  }
  function updateQuickLinks() {
    ['A', 'B'].forEach(function (side) {
      var nameEl = $('name' + side);
      var cEl = $('coupang' + side);
      var nEl = $('naver' + side);
      var name = nameEl ? nameEl.value.trim() : '';
      if (cEl) {
        if (name) { cEl.href = coupangSearchUrl(name); cEl.classList.remove('is-off'); cEl.removeAttribute('aria-disabled'); }
        else { cEl.href = '#'; cEl.classList.add('is-off'); cEl.setAttribute('aria-disabled', 'true'); }
      }
      if (nEl) {
        if (name) { nEl.href = naverSearchUrl(name); nEl.classList.remove('is-off'); nEl.removeAttribute('aria-disabled'); }
        else { nEl.href = '#'; nEl.classList.add('is-off'); nEl.setAttribute('aria-disabled', 'true'); }
      }
    });
  }

  /* ---------- 샘플 ---------- */
  var SAMPLES = {
    sauce: {
      a: { store: '마트', name: '파스타소스 500g', price: 4980, amount: 500, unit: 'g', promo: '1+1' },
      b: { store: '쿠팡', name: '파스타소스 1kg 2팩', price: 9900, amount: 1000, unit: 'g', promo: 'none' }
    },
    detergent: {
      a: { store: '마트', name: '대용량 세제 3L', price: 9900, amount: 3, unit: 'L', promo: 'none' },
      b: { store: '쿠팡', name: '대용량 세제 4L 리필', price: 12800, amount: 4, unit: 'L', promo: 'none' }
    },
    pork: {
      a: { store: '마트', name: '삼겹살 100g', price: 1290, amount: 100, unit: 'g', promo: 'none' },
      b: { store: '쿠팡', name: '삼겹살 500g 구이용', price: 6400, amount: 500, unit: 'g', promo: 'none' }
    },
    water: {
      a: { store: '마트', name: '생수 2L 12병', price: 5980, amount: 12, unit: 'ea', promo: 'none' },
      b: { store: '쿠팡', name: '생수 2L 24병', price: 11900, amount: 24, unit: 'ea', promo: 'none' }
    }
  };

  function fillSide(side, data) {
    if (!data) return;
    var store = $('store' + side);
    var name = $('name' + side);
    var price = $('price' + side);
    var amount = $('amount' + side);
    var unit = $('unit' + side);
    var promo = $('promo' + side);
    if (store && data.store) store.value = data.store;
    if (name) name.value = data.name != null ? data.name : '';
    if (price) price.value = data.price != null ? data.price : '';
    if (amount) amount.value = data.amount != null ? data.amount : '';
    if (unit) unit.value = data.unit || 'g';
    if (promo) promo.value = data.promo || 'none';
    toggleBundle(side);
  }

  function toggleBundle(side) {
    var promo = $('promo' + side);
    var wrap = $('bundleWrap' + side);
    if (!promo || !wrap) return;
    wrap.hidden = promo.value !== 'bundle';
  }

  function applySample(key) {
    var s = SAMPLES[key];
    if (!s) return;
    fillSide('A', s.a);
    fillSide('B', s.b);
    updateQuickLinks();
    updateCompare();
    toast('샘플을 채웠어요 — 단가를 비교해 보세요');
    var target = $('compareSection');
    if (target) {
      try { target.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { target.scrollIntoView(); }
    }
  }

  /* ---------- 텍스트 붙여넣기 파서 ---------- */
  var UNITS = ['kg', 'ml', 'L', 'g', '개', '매', 'm'];
  function parseLine(line) {
    var text = String(line || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    var result = { store: '', name: '', price: null, amount: null, unit: '', promo: 'none' };

    // 행사
    var promoMatch = text.match(/(\d)\s*\+\s*(\d)/);
    if (promoMatch) {
      var key = promoMatch[1] + '+' + promoMatch[2];
      if (PROMO_FREE.hasOwnProperty(key)) result.promo = key;
    }
    var pctMatch = text.match(/(\d{1,2})\s*%\s*(?:할인|DC|dc)/);
    if (pctMatch) { result.promo = 'bundle'; result.bundle = Math.min(90, parseInt(pctMatch[1], 10)); }

    // 가격: 4,980원 / 4980 원 / ₩4980
    var priceMatch = text.match(/(?:₩|￦)?\s*(\d{1,3}(?:,\d{3})+|\d{3,7})\s*(?:원|￦|₩)/);
    if (priceMatch) {
      result.price = parseInt(priceMatch[1].replace(/,/g, ''), 10);
      text = text.replace(priceMatch[0], ' ');
    } else {
      // 원 표기가 없으면 마지막 숫자를 가격으로 본다
      var nums = text.match(/(\d{1,3}(?:,\d{3})+|\d{3,7})/g);
      if (nums && nums.length) {
        var last = nums[nums.length - 1];
        result.price = parseInt(last.replace(/,/g, ''), 10);
      }
    }

    // 용량: 500g / 3L / 1.5kg / 12개 / 2L 12병 / 계란 30구
    var amountRe = /(\d+(?:\.\d+)?)\s*(kg|ml|L|g|개|매|m|병|팩|봉|입|구|롤|장)(?![a-zA-Z])/;
    var amountMatch = text.match(amountRe);
    if (amountMatch) {
      var unitToken = amountMatch[2];
      var countUnit = /^(개|병|팩|봉|입|구|롤|장)$/.test(unitToken);
      result.amount = parseFloat(amountMatch[1]);
      result.unit = countUnit ? (/^(롤|장)$/.test(unitToken) ? 'mae' : 'ea') : unitToken;
      // "2L 12병"처럼 용량 뒤에 개수가 또 있으면 개수 기준으로 바꾼다
      if (!countUnit && /^(L|ml)$/.test(unitToken)) {
        var bottles = text.match(/(\d+)\s*(?:병|팩|봉|입|개)/);
        if (bottles) {
          result.amount = parseInt(bottles[1], 10);
          result.unit = 'ea';
        }
      }
      text = text.replace(amountMatch[0], ' ');
    }

    // 상품명: 남은 글자에서 숫자·특수문자 정리
    var name = text
      .replace(/[₩￦]/g, ' ')
      .replace(/\d{1,3}(?:,\d{3})+/g, ' ')
      .replace(/\d+\s*(?:원)/g, ' ')
      .replace(/\b(?:행사|특가|세일|할인|1\+1|2\+1|3\+1)\b/g, ' ')
      .replace(MAP_KEY_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    result.name = name.slice(0, 60);
    return (result.price || result.name) ? result : null;
  }
  // 상품명 정리에서 'g' 같은 단위 글자만 남는 경우를 지우기 위한 보조 정규식
  var MAP_KEY_RE = /(?:^|\s)(?:kg|ml|L|g|개|매|m)(?=\s|$)/g;

  function parsePaste() {
    var box = $('pasteBox');
    if (!box) return;
    var lines = box.value.split(/\n+/).map(function (l) { return l.trim(); }).filter(Boolean);
    if (!lines.length) { status('붙여넣은 내용이 없어요. 가격표 한 줄을 넣어 주세요.', 'error'); return; }
    var parsed = lines.map(parseLine).filter(Boolean);
    if (!parsed.length) { status('가격을 읽지 못했어요. "상품명 500g 4,980원"처럼 숫자와 단위를 넣어 주세요.', 'error'); return; }
    fillSide('A', parsed[0]);
    if (parsed[1]) fillSide('B', parsed[1]);
    if (parsed[0].bundle) { var bA = $('bundleA'); if (bA) bA.value = parsed[0].bundle; }
    if (parsed[1] && parsed[1].bundle) { var bB = $('bundleB'); if (bB) bB.value = parsed[1].bundle; }
    updateQuickLinks();
    updateCompare();
    status(parsed.length > 1 ? '두 상품을 채웠어요. 아래에서 단가를 확인하세요.' : '한 상품을 채웠어요. 다른 상품도 넣어 보세요.', '');
    if (parsed.length === 1) setTimeout(function () { status('', ''); }, 4000);
    try { $('compareSection').scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* 무시 */ }
  }

  /* ---------- 카메라 ---------- */
  var camStream = null;
  var camFacing = 'environment';

  function stopCamera() {
    if (camStream) {
      camStream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* 무시 */ } });
      camStream = null;
    }
    var video = $('camVideo');
    if (video) { try { video.srcObject = null; } catch (e) { /* 무시 */ } }
    var overlay = $('cameraOverlay');
    if (overlay) overlay.hidden = true;
  }

  async function startCamera(facing) {
    var overlay = $('cameraOverlay');
    var video = $('camVideo');
    if (!overlay || !video) return;
    stopCamera();
    overlay.hidden = false;
    var constraintsList = [
      { video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false },
      { video: { facingMode: facing, width: { ideal: 1280 } }, audio: false },
      { video: true, audio: false }
    ];
    var lastErr = null;
    for (var i = 0; i < constraintsList.length; i += 1) {
      try {
        camStream = await navigator.mediaDevices.getUserMedia(constraintsList[i]);
        break;
      } catch (err) {
        lastErr = err;
        camStream = null;
      }
    }
    if (!camStream) {
      overlay.hidden = true;
      var msg = '카메라를 열 수 없어요.';
      if (lastErr && lastErr.name === 'NotAllowedError') msg += ' 브라우저에서 카메라 권한을 허용해 주세요.';
      else if (lastErr && lastErr.name === 'NotFoundError') msg += ' 카메라가 없는 기기예요. 사진 선택을 이용해 주세요.';
      status(msg + ' 대신 사진 선택으로도 스캔할 수 있어요.', 'error');
      return;
    }
    video.srcObject = camStream;
    video.setAttribute('playsinline', '');
    try { await video.play(); } catch (e) { /* 자동 재생 실패는 무시 */ }
  }

  async function switchCamera() {
    camFacing = camFacing === 'environment' ? 'user' : 'environment';
    await startCamera(camFacing);
    toast(camFacing === 'environment' ? '후면 카메라' : '전면 카메라');
  }

  function captureFrame() {
    var video = $('camVideo');
    if (!video || !video.videoWidth) { status('카메라 화면이 아직 준비되지 않았어요. 잠시 후 다시 눌러 주세요.', 'error'); return; }
    var maxSide = 1400;
    var w = video.videoWidth;
    var h = video.videoHeight;
    var scale = Math.min(1, maxSide / Math.max(w, h));
    var canvas = document.createElement('canvas');
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    var ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    var dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    stopCamera();
    analyzeImage(dataUrl, '카메라');
  }

  /* ---------- 이미지 축소 ---------- */
  function resizeDataUrl(sourceUrl, maxSide, quality) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        var scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        var ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        try { resolve(canvas.toDataURL('image/jpeg', quality || 0.82)); } catch (e) { reject(e); }
      };
      img.onerror = function () { reject(new Error('이미지를 읽을 수 없어요')); };
      img.src = sourceUrl;
    });
  }

  function fileToDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(new Error('파일을 읽지 못했어요')); };
      reader.readAsDataURL(file);
    });
  }

  async function analyzeFile(file, sourceLabel) {
    if (!file) return;
    if (!/^image\//.test(file.type || '')) { status('사진 파일만 올릴 수 있어요.', 'error'); return; }
    if (file.size > 12 * 1024 * 1024) { status('사진이 너무 커요(12MB 이하). 조금 줄여서 다시 올려 주세요.', 'error'); return; }
    status((sourceLabel || '사진') + ' 준비 중…', 'busy');
    try {
      var raw = await fileToDataUrl(file);
      var small = await resizeDataUrl(raw, 1400, 0.82);
      await analyzeImage(small, sourceLabel);
    } catch (err) {
      status('사진을 처리하지 못했어요: ' + (err && err.message ? err.message : '알 수 없는 오류'), 'error');
    }
  }

  /* ---------- AI 분석 ---------- */
  var analyzing = false;
  async function analyzeImage(dataUrl, sourceLabel) {
    if (analyzing) { status('이전 사진을 읽는 중이에요. 잠시만요.', 'busy'); return; }
    analyzing = true;
    status((sourceLabel || '사진') + '에서 가격표를 읽는 중이에요…', 'busy');

    // 캐시된 결과가 있으면 서버 호출 없이 바로 (같은 사진 재스캔 대비)
    var cacheKey = 'unitscan.scan.' + simpleHash(dataUrl);
    try {
      var cachedRaw = localStorage.getItem(cacheKey);
      if (cachedRaw) {
        var cached = JSON.parse(cachedRaw);
        if (cached && cached.ts && Date.now() - cached.ts < 12 * 60 * 60 * 1000 && cached.products) {
          applyProducts(cached.products);
          status('같은 사진의 이전 분석 결과를 썼어요.', '');
          analyzing = false;
          return;
        }
      }
    } catch (e) { /* 캐시 없음 */ }

    try {
      var res = await fetch('./api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: dataUrl })
      });
      var data = null;
      try { data = await res.json(); } catch (e) { data = null; }

      if (!res.ok || !data || data.ok !== true) {
        var reason = (data && data.message) ? data.message : ('분석 서버가 응답하지 않았어요 (HTTP ' + res.status + ')');
        status(reason + ' 직접 입력하거나 텍스트로 채우면 바로 비교할 수 있어요.', 'error');
        analyzing = false;
        return;
      }
      var products = (data.products || []).filter(function (p) { return p && (p.price || p.name); });
      if (!products.length) {
        status('가격표를 못 읽었어요. 상품명이 크게 보이게 다시 찍거나 직접 입력해 주세요.', 'error');
        analyzing = false;
        return;
      }
      applyProducts(products);
      try { localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), products: products })); } catch (e) { /* 저장 실패 무시 */ }
      var label = products.length > 1 ? products.length + '개 상품' : '상품 1개';
      var particle = (products.length > 1 ? '을' : '를');
      status('사진에서 ' + label + particle + ' 읽었어요. 값이 맞는지 확인해 주세요.', '');
      setTimeout(function () { status('', ''); }, 5000);
    } catch (err) {
      status('네트워크 오류로 사진을 보내지 못했어요. 연결을 확인하고 다시 시도해 주세요.', 'error');
    } finally {
      analyzing = false;
    }
  }

  function simpleHash(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i += 97) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + '_' + str.length;
  }

  function applyProducts(products) {
    // 사진에서 읽은 순서(크게·선명하게 보이는 순)대로 A·B에 채운다
    var sorted = products.slice(0, 2);
    var first = sorted[0] || {};
    var second = sorted[1] || {};
    fillSide('A', {
      store: first.store || '마트',
      name: first.name || '',
      price: first.price != null ? first.price : null,
      amount: first.amount != null ? first.amount : null,
      unit: first.unit || 'g',
      promo: first.promo || 'none'
    });
    if (second.price != null || second.name) {
      fillSide('B', {
        store: second.store || '쿠팡',
        name: second.name || '',
        price: second.price != null ? second.price : null,
        amount: second.amount != null ? second.amount : null,
        unit: second.unit || 'g',
        promo: second.promo || 'none'
      });
    }
    updateQuickLinks();
    updateCompare();
    try { $('compareSection').scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* 무시 */ }
  }

  /* ---------- 공유 링크(?p=) ---------- */
  function b64urlEncode(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    for (var i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlDecode(str) {
    var s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function buildShareLink() {
    var name = ($('adminName') && $('adminName').value.trim()) || '';
    var price = parseFloat($('adminPrice') && $('adminPrice').value);
    var link = ($('adminLink') && $('adminLink').value.trim()) || '';
    var note = ($('adminNote') && $('adminNote').value.trim()) || '';
    var partner = ($('adminPartner') && $('adminPartner').value.trim()) || PARTNER_ID;
    var warn = $('shareWarn');
    var out = $('shareOut');

    if (!name) { if (out) { out.hidden = false; out.textContent = '상품명을 먼저 넣어 주세요.'; } return; }
    if (link) {
      var okLink = false;
      try {
        var u = new URL(link);
        okLink = u.protocol === 'https:' && /(^|\.)link\.coupang\.com$/.test(u.hostname);
      } catch (e) { okLink = false; }
      if (!okLink) {
        if (warn) warn.hidden = false;
        if (out) out.hidden = true;
        return;
      }
    }
    if (warn) warn.hidden = true;

    var payload = { v: 1, n: name.slice(0, 60) };
    if (isFinite(price) && price > 0) payload.p = Math.round(price);
    if (note) payload.note = note.slice(0, 70);
    if (link) payload.l = link;
    if (partner) payload.pid = String(partner).replace(/[^A-Za-z0-9]/g, '').slice(0, 20);

    var url = location.origin + location.pathname + '?p=' + b64urlEncode(JSON.stringify(payload));
    if (out) {
      out.hidden = false;
      out.textContent = url;
      out.dataset.url = url;
    }
    var copyBtn = $('btnCopyShare');
    if (copyBtn) copyBtn.hidden = false;
    try { localStorage.setItem(LS_PARTNER, payload.pid || PARTNER_ID); } catch (e) { /* 무시 */ }
    updateQuickLinks();
    toast('공유 링크를 만들었어요');
  }

  async function copyShareLink() {
    var out = $('shareOut');
    var url = (out && (out.dataset.url || out.textContent)) || '';
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast('복사했어요');
    } catch (e) {
      try {
        var range = document.createRange();
        range.selectNodeContents(out);
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('copy');
        toast('복사했어요');
      } catch (err) {
        toast('길게 눌러 직접 복사해 주세요');
      }
    }
  }

  function showPromoFromUrl() {
    var raw = '';
    try { raw = new URLSearchParams(location.search).get('p') || ''; } catch (e) { raw = ''; }
    if (!raw) return;
    var data = null;
    try { data = JSON.parse(b64urlDecode(raw)); } catch (e) { data = null; }
    if (!data || !data.n) return;

    var card = $('promoCard');
    var nameEl = $('promoName');
    var priceEl = $('promoPrice');
    var noteEl = $('promoNote');
    var buy = $('promoBuy');
    if (!card) return;

    if (nameEl) nameEl.textContent = data.n;
    if (priceEl) {
      if (data.p) { priceEl.hidden = false; priceEl.textContent = fmtWon(data.p); }
      else priceEl.hidden = true;
    }
    if (noteEl) {
      if (data.note) { noteEl.hidden = false; noteEl.textContent = data.note; }
      else noteEl.hidden = true;
    }
    if (buy) {
      var href = '';
      if (data.l) {
        try {
          var u = new URL(data.l);
          if (u.protocol === 'https:' && /(^|\.)link\.coupang\.com$/.test(u.hostname)) href = data.l;
        } catch (e) { href = ''; }
      }
      if (!href && data.n) href = coupangSearchUrl(data.n);
      buy.href = href || '#';
    }
    card.hidden = false;

    // 이름 입력칸도 채워 두면 비교를 이어서 할 수 있다
    if ($('nameA') && !$('nameA').value) $('nameA').value = data.n;
    if (data.p && $('priceA') && !$('priceA').value) $('priceA').value = data.p;
    updateQuickLinks();
  }

  /* ---------- 관리자: AI 연결 확인 ---------- */
  async function checkAi() {
    var state = $('aiState');
    if (state) state.textContent = '확인 중…';
    try {
      var res = await fetch('./api/analyze', { method: 'GET' });
      var data = await res.json().catch(function () { return null; });
      if (res.ok && data && data.ok) {
        var parts = [];
        parts.push(data.configured ? 'AI 연결됨' : 'API 키 미설정');
        if (data.model) parts.push(data.model);
        if (data.remaining != null) parts.push('오늘 남은 횟수 ' + data.remaining);
        if (state) state.textContent = parts.join(' · ');
      } else {
        if (state) state.textContent = '응답 이상 (HTTP ' + res.status + ')';
      }
    } catch (e) {
      if (state) state.textContent = '네트워크 오류';
    }
  }

  /* ---------- 이벤트 묶기 ---------- */
  function bind() {
    // 카메라·앨범
    var btnCamera = $('btnCamera');
    var btnAlbum = $('btnAlbum');
    var fileCamera = $('fileCamera');
    var fileAlbum = $('fileAlbum');

    if (btnCamera) {
      btnCamera.addEventListener('click', function () {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          if (fileCamera) fileCamera.click();
          return;
        }
        startCamera(camFacing);
      });
    }
    if (btnAlbum) btnAlbum.addEventListener('click', function () { if (fileAlbum) fileAlbum.click(); });
    if (fileCamera) {
      fileCamera.addEventListener('change', function () {
        var f = fileCamera.files && fileCamera.files[0];
        fileCamera.value = '';
        if (f) analyzeFile(f, '카메라 사진');
      });
    }
    if (fileAlbum) {
      fileAlbum.addEventListener('change', function () {
        var f = fileAlbum.files && fileAlbum.files[0];
        fileAlbum.value = '';
        if (f) analyzeFile(f, '앨범 사진');
      });
    }

    var camClose = $('btnCamClose');
    if (camClose) camClose.addEventListener('click', stopCamera);
    var camSwitch = $('btnCamSwitch');
    if (camSwitch) camSwitch.addEventListener('click', switchCamera);
    var shutter = $('btnShutter');
    if (shutter) shutter.addEventListener('click', captureFrame);
    var overlay = $('cameraOverlay');
    if (overlay) {
      overlay.addEventListener('click', function (e) {
        if (e.target === overlay) stopCamera();
      });
    }
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stopCamera();
    });
    window.addEventListener('pagehide', stopCamera);

    // 텍스트·샘플
    var btnParse = $('btnParse');
    if (btnParse) btnParse.addEventListener('click', parsePaste);
    var chips = $('sampleChips');
    if (chips) {
      chips.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('[data-sample]') : null;
        if (btn) applySample(btn.getAttribute('data-sample'));
      });
    }

    // 입력값 변화 → 즉시 계산
    ['A', 'B'].forEach(function (side) {
      ['price', 'amount', 'unit', 'promo', 'bundle'].forEach(function (key) {
        var el = $(key + side);
        if (!el) return;
        el.addEventListener('input', function () { updateCompare(); });
        el.addEventListener('change', function () {
          if (key === 'promo') toggleBundle(side);
          updateCompare();
        });
      });
      var storeEl = $('store' + side);
      if (storeEl) storeEl.addEventListener('input', updateCompare);
      var nameEl = $('name' + side);
      if (nameEl) nameEl.addEventListener('input', updateQuickLinks);
    });

    // 검색 링크가 비어 있으면 이동 막기
    ['A', 'B'].forEach(function (side) {
      ['coupang', 'naver'].forEach(function (kind) {
        var el = $(kind + side);
        if (!el) return;
        el.addEventListener('click', function (e) {
          var name = ($('name' + side) && $('name' + side).value.trim()) || '';
          if (!name) {
            e.preventDefault();
            toast('상품명을 먼저 넣으면 최저가로 바로 열려요');
          }
        });
      });
    });

    // 공유 카드 닫기
    var promoClose = $('btnPromoClose');
    if (promoClose) {
      promoClose.addEventListener('click', function () {
        var card = $('promoCard');
        if (card) card.hidden = true;
      });
    }

    // 관리자
    var btnAdmin = $('btnAdmin');
    if (btnAdmin) btnAdmin.addEventListener('click', function () { setAdmin(true); });
    var btnExit = $('btnAdminExit');
    if (btnExit) btnExit.addEventListener('click', function () { setAdmin(false); });
    var btnMake = $('btnMakeShare');
    if (btnMake) btnMake.addEventListener('click', buildShareLink);
    var btnCopy = $('btnCopyShare');
    if (btnCopy) btnCopy.addEventListener('click', copyShareLink);
    var btnAi = $('btnAiCheck');
    if (btnAi) btnAi.addEventListener('click', checkAi);
    var partnerEl = $('adminPartner');
    if (partnerEl) {
      partnerEl.addEventListener('change', function () {
        try { localStorage.setItem(LS_PARTNER, partnerEl.value.trim() || PARTNER_ID); } catch (e) { /* 무시 */ }
        updateQuickLinks();
      });
    }
  }

  /* ---------- 서비스 워커 ---------- */
  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    // 새 서비스워커가 페이지를 넘겨받으면 한 번만 새로고침 (폰에 옛 버전이 남지 않게)
    var hadController = !!navigator.serviceWorker.controller;
    var reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!hadController || reloaded) return;
      reloaded = true;
      location.reload();
    });
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').then(function (reg) {
        if (reg && reg.update) reg.update().catch(function () { /* 무시 */ });
      }).catch(function () { /* 등록 실패는 조용히 무시 */ });
    });
  }

  /* ---------- 시작 ---------- */
  function init() {
    applyAdminUI();
    bind();
    ['A', 'B'].forEach(toggleBundle);
    updateQuickLinks();
    updateCompare();
    showPromoFromUrl();
    registerSW();
    root.setAttribute('data-version', VERSION);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
