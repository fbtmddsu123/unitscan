/* =========================================================
   단가스캔 (UnitScan) — AI 가격표 인식  /api/analyze
   - POST  /api/analyze  { image: 'data:image/jpeg;base64,...' }
       → 사진(마트 가격표·상품 진열·상품 뒷면)에서 상품 최대 3개를 읽어
         상품명·가격(원)·용량·단위·행사를 JSON으로 돌려준다
   - GET   /api/analyze  → { ok, configured, model, remaining } 상태 확인
   - 무료 Gemini 한도 보호
       · IP당 분당 6회 · 시간당 40회 제한
       · 서버 인메모리 캐시(같은 사진 200건 · 24시간)
       · 일일 글로벌 하드캡(기본 400회, GEMINI_DAILY_CAP 환경변수로 조정)
   - GEMINI_API_KEY 는 서버 환경변수로만 읽는다(클라이언트에 노출 금지)
   ========================================================= */

const GEMINI_MODEL = 'gemini-flash-lite-latest';
// 1차 모델이 과부하(503)·한도(429)일 때만 순서대로 넘어가는 대체 모델
const GEMINI_FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

const RATE_WINDOW_MS = 60 * 1000;
const RATE_MIN_MAX = 6;        // IP당 분당 사진 분석 횟수
const RATE_HOUR_MAX = 40;      // IP당 시간당 사진 분석 횟수
const MINUTE_WINDOWS = new Map();  // ip -> [timestamps]
const HOUR_WINDOWS = new Map();    // ip -> [timestamps]

const MAX_IMAGE_B64 = 3200000; // base64 약 3.2MB(원본 약 2.4MB)까지 허용
const MAX_PRODUCTS = 3;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 200;
const VISION_TIMEOUT_MS = 16000;
const VISION_DEADLINE_MS = 42000;

/* ---------- 일일 글로벌 하드캡 (한국 시간 자정 리셋) ---------- */
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
function capFromEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
const DAILY_CAP = capFromEnv('UNITS_CAN_DAILY_CAP', capFromEnv('GEMINI_DAILY_CAP', 400));
const dailyUsage = { day: '', count: 0 };

function todayKst() {
  return new Date(Date.now() + KST_OFFSET_MS).toISOString().slice(0, 10);
}
function dailyResetIfNeeded() {
  const today = todayKst();
  if (dailyUsage.day !== today) {
    dailyUsage.day = today;
    dailyUsage.count = 0;
  }
}
function dailyRemaining() {
  dailyResetIfNeeded();
  return Math.max(0, DAILY_CAP - dailyUsage.count);
}
function dailyCount(n = 1) {
  dailyResetIfNeeded();
  dailyUsage.count += n;
}

const visionCache = new Map();

/* ---------- 도우미 ---------- */
function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + ':' + s.length;
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  if (Array.isArray(fwd) && fwd.length) return String(fwd[0]).split(',')[0].trim();
  return req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function hitRate(map, ip, windowMs, max) {
  const now = Date.now();
  const arr = (map.get(ip) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) {
    map.set(ip, arr);
    return { ok: false, retryAfter: Math.ceil((windowMs - (now - arr[0])) / 1000) };
  }
  arr.push(now);
  map.set(ip, arr);
  // 메모리 정리(오래된 IP 키 제거)
  if (map.size > 5000) {
    for (const [key, list] of map) {
      if (!list.length || now - list[list.length - 1] > windowMs) map.delete(key);
    }
  }
  return { ok: true };
}

function cacheGet(key) {
  const hit = visionCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    visionCache.delete(key);
    return null;
  }
  return hit.value;
}
function cacheSet(key, value) {
  if (visionCache.size >= CACHE_MAX) {
    const first = visionCache.keys().next();
    if (!first.done) visionCache.delete(first.value);
  }
  visionCache.set(key, { ts: Date.now(), value });
}

function parseAiJson(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const cleaned = rawText.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try { return JSON.parse(match[0]); } catch (__) { return null; }
  }
}

/* ---------- 이미지 검증 ---------- */
function readImage(body) {
  const raw = body && (body.image || body.photo || body.data);
  if (typeof raw !== 'string' || !raw) {
    return { error: '사진 데이터가 없어요. 사진을 다시 찍거나 선택해 주세요.' };
  }
  const match = raw.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    return { error: '지원하지 않는 사진 형식이에요(JPG·PNG·WEBP만 가능).' };
  }
  const mime = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  const data = match[2].replace(/\s+/g, '');
  if (data.length > MAX_IMAGE_B64) {
    return { error: '사진이 너무 커요. 조금 줄여서 다시 시도해 주세요.' };
  }
  if (data.length < 800) {
    return { error: '사진이 너무 작아요. 가격표가 크게 보이게 다시 찍어 주세요.' };
  }
  return { mime, data };
}

/* ---------- 프롬프트 ---------- */
const VISION_PROMPT = [
  '당신은 한국에서 장 보는 사람을 돕는 가격표 판독 도우미입니다. 사진 한 장에서 단가 비교에 필요한 상품 정보를 뽑아내세요.',
  '',
  '사진은 다음 중 하나입니다.',
  '- 마트·편의점의 가격표(값표)와 상품이 함께 찍힌 진열대 사진',
  '- 상품 뒷면·앞면의 라벨(상품명, 중량·용량, 가격 스티커)',
  '- 행사 안내판(1+1, 2+1, 30% 할인 등)',
  '',
  '규칙:',
  '1. 사진에서 실제로 읽히는 것만 채우세요. 확실하지 않은 값은 null 또는 ""로 두고 절대 지어내지 마세요.',
  '2. 최대 ' + String(MAX_PRODUCTS) + '개의 상품을 고르세요. 한 상품만 보이면 1개만 넣으세요. 가장 크게·선명하게 보이는 상품을 우선합니다.',
  '3. name: 한국어 상품명. 사진의 문구를 그대로 쓰되 브랜드+상품 종류가 드러나게 정리하세요. 예: "파스타소스 500g", "삼겹살 100g". 매장 이름(이마트, GS25 등)은 store에 넣고 name에는 넣지 마세요.',
  '4. price: 고객이 실제로 내는 가격(원, 숫자만). "4,980원" → 4980. 정가와 할인가가 함께 보이면 할인가(행사가)를 price에 넣고, 정가는 priceOriginal에 넣으세요. 가격이 안 보이면 null.',
  '5. amount: 가격표에 적힌 1개(1팩)의 중량·용량·수량(숫자). "500g" → 500, "1.5kg" → 1.5, "12입" → 12. 단위가 안 보이면 null.',
  '6. unit: 다음 중 하나만 — g, kg, ml, L, ea(개), mae(매), m. 개수로 세는 상품(생수 몇 병, 계란 몇 개, 휴지 몇 롤)이면 ea를 쓰고 amount에는 개수를 넣으세요.',
  '7. promo: 행사가 있으면 "1+1", "2+1", "3+1", "bundle"(묶음·%할인), 없으면 "none". 30% 할인처럼 가격 자체가 깎인 경우에도 bundle로 표시하고 bundlePercent에 할인율 숫자를 넣으세요.',
  '8. store: 사진에 보이는 판매처 이름(예: 이마트, 홈플러스, GS25). 모르면 "".',
  '9. confidence: 이 상품 정보를 얼마나 확신하는지 0~1 숫자.',
  '',
  '출력은 아래 JSON 하나만, 다른 설명 없이:',
  '{"products":[{"name":"파스타소스 500g","price":4980,"priceOriginal":6900,"amount":500,"unit":"g","promo":"1+1","bundlePercent":null,"store":"이마트","confidence":0.9}],"note":"사진에서 읽은 특이사항 한 줄(없으면 빈 문자열)"}',
].join('\n');

/* ---------- Gemini 호출 ---------- */
function callGeminiModel(apiKey, model, parts, opts) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  return fetch(url, {
    method: 'POST',
    signal: ctrl.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        temperature: 0.15,
        maxOutputTokens: 1024,
        responseMimeType: 'application/json',
      },
    }),
  }).then(async (res) => {
    if (res.ok) {
      const data = await res.json().catch(() => null);
      return { ok: true, model, data };
    }
    const detail = await res.text().catch(() => '');
    return { ok: false, model, status: res.status, detail: String(detail).slice(0, 160) };
  }).catch((err) => ({
    ok: false,
    model,
    status: 0,
    abort: !!(err && err.name === 'AbortError'),
    detail: String((err && err.message) || '').slice(0, 120),
  })).finally(() => clearTimeout(timer));
}

async function generateWithFallback(apiKey, parts, opts) {
  const models = opts.models && opts.models.length ? opts.models : [GEMINI_MODEL];
  let last = null;
  for (const model of models) {
    const remaining = opts.deadlineAt - Date.now();
    if (remaining < 2000) break;
    if (dailyRemaining() <= 0) {
      return { ok: false, model: models[0], status: 429, localLimit: true, detail: 'daily_cap' };
    }
    dailyCount();
    const attempt = await callGeminiModel(apiKey, model, parts, {
      ...opts,
      timeoutMs: Math.min(opts.timeoutMs, remaining),
    });
    if (attempt.ok) return attempt;
    last = attempt;
    if (!RETRYABLE_STATUS.has(attempt.status)) return attempt;
  }
  return last || { ok: false, model: models[0], status: 0, detail: 'no_attempt' };
}

/* ---------- 결과 정규화 ---------- */
const UNIT_SET = new Set(['g', 'kg', 'ml', 'L', 'ea', 'mae', 'm']);
const PROMO_SET = new Set(['none', '1+1', '2+1', '3+1', 'bundle']);

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const cleaned = String(value).replace(/[^\d.]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function normalizeUnit(unit) {
  const u = String(unit || '').trim();
  if (UNIT_SET.has(u)) return u;
  const lower = u.toLowerCase();
  if (lower === 'l' || u === 'ℓ' || u === '리터') return 'L';
  if (lower === 'kg' || u === '킬로' || u === '킬로그램') return 'kg';
  if (lower === 'g' || u === '그램') return 'g';
  if (lower === 'ml' || u === '밀리리터') return 'ml';
  if (u === '개' || u === '입' || u === '병' || u === '팩' || u === '봉' || lower === 'ea' || lower === 'count') return 'ea';
  if (u === '매' || u === '장' || u === '롤') return 'mae';
  if (lower === 'm' || u === '미터') return 'm';
  return 'g';
}

function normalizeProducts(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const price = toNumber(item.price);
    const amount = toNumber(item.amount);
    const unit = normalizeUnit(item.unit);
    if (!name && !price) continue;
    let promo = String(item.promo || 'none').trim();
    if (!PROMO_SET.has(promo)) {
      const m = promo.match(/^(\d)\+(\d)$/);
      promo = m && PROMO_SET.has(m[1] + '+' + m[2]) ? m[1] + '+' + m[2] : 'none';
    }
    const bundlePercent = toNumber(item.bundlePercent);
    out.push({
      name,
      price: price && price > 0 ? Math.round(price) : null,
      priceOriginal: toNumber(item.priceOriginal),
      amount: amount && amount > 0 ? amount : null,
      unit,
      promo,
      bundlePercent: bundlePercent && bundlePercent > 0 && bundlePercent < 100 ? bundlePercent : null,
      store: String(item.store || '').trim().slice(0, 12),
      confidence: toNumber(item.confidence),
    });
    if (out.length >= MAX_PRODUCTS) break;
  }
  return out;
}

/* ---------- 핸들러 ---------- */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', 'same-origin');

  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';

  if (req.method === 'OPTIONS') {
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return res.status(204).end();
  }

  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      service: 'unitscan',
      configured: !!apiKey,
      model: GEMINI_MODEL,
      dailyCap: DAILY_CAP,
      remaining: dailyRemaining(),
      maxProducts: MAX_PRODUCTS,
    });
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return res.status(405).json({ ok: false, error: 'method_not_allowed', message: 'GET 또는 POST만 지원해요.' });
  }

  if (!apiKey) {
    return res.status(503).json({
      ok: false,
      error: 'not_configured',
      message: 'AI 스캔이 아직 설정되지 않았어요. 직접 입력으로 단가를 계산할 수 있어요.',
    });
  }

  /* 본문 파싱 — Vercel은 JSON 본문을 자동 파싱하지만, 문자열로 올 때도 처리 */
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (_) { body = null; }
  }
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ ok: false, error: 'bad_request', message: '요청 본문을 읽지 못했어요.' });
  }

  const img = readImage(body);
  if (img.error) {
    return res.status(400).json({ ok: false, error: 'bad_image', message: img.error });
  }

  /* 레이트 리밋 */
  const ip = clientIp(req);
  const perMin = hitRate(MINUTE_WINDOWS, ip, RATE_WINDOW_MS, RATE_MIN_MAX);
  if (!perMin.ok) {
    res.setHeader('Retry-After', String(Math.max(5, perMin.retryAfter || 30)));
    return res.status(429).json({
      ok: false,
      error: 'rate_limited',
      message: '사진 분석을 너무 빠르게 여러 번 했어요. 잠시(1분) 뒤에 다시 시도해 주세요.',
    });
  }
  const perHour = hitRate(HOUR_WINDOWS, ip, 60 * 60 * 1000, RATE_HOUR_MAX);
  if (!perHour.ok) {
    res.setHeader('Retry-After', String(Math.max(60, perHour.retryAfter || 600)));
    return res.status(429).json({
      ok: false,
      error: 'hour_limited',
      message: '한 시간에 사진 분석을 너무 많이 했어요. 직접 입력으로 단가를 계산하거나 1시간 뒤에 다시 시도해 주세요.',
    });
  }

  /* 같은 사진 캐시 */
  const cacheKey = hashString(img.mime + ':' + img.data);
  const cached = cacheGet(cacheKey);
  if (cached) {
    return res.status(200).json({ ok: true, cached: true, model: GEMINI_MODEL, ...cached });
  }

  if (dailyRemaining() <= 0) {
    return res.status(429).json({
      ok: false,
      error: 'daily_cap',
      message: '오늘 사진 분석 한도를 모두 썼어요. 내일 다시 되고, 지금은 직접 입력으로 단가를 계산할 수 있어요.',
    });
  }

  const parts = [
    { text: VISION_PROMPT },
    { inline_data: { mime_type: img.mime, data: img.data } },
  ];

  const result = await generateWithFallback(apiKey, parts, {
    models: [GEMINI_MODEL, ...GEMINI_FALLBACK_MODELS],
    timeoutMs: VISION_TIMEOUT_MS,
    deadlineAt: Date.now() + VISION_DEADLINE_MS,
  });

  if (!result.ok) {
    if (result.localLimit) {
      return res.status(429).json({
        ok: false,
        error: 'daily_cap',
        message: '오늘 사진 분석 한도를 모두 썼어요. 지금은 직접 입력으로 단가를 계산할 수 있어요.',
      });
    }
    if (result.abort) {
      return res.status(504).json({
        ok: false,
        error: 'timeout',
        message: '사진 읽기가 오래 걸려 멈췄어요. 밝은 곳에서 가격표만 다시 찍어 주세요.',
      });
    }
    if (result.status === 429) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({
        ok: false,
        error: 'quota',
        message: 'AI 사용량이 잠시 꽉 찼어요. 1분 뒤에 다시 시도하거나 직접 입력해 주세요.',
      });
    }
    if (result.status === 503) {
      res.setHeader('Retry-After', '30');
      return res.status(503).json({
        ok: false,
        error: 'model_busy',
        message: 'AI가 잠시 붐비네요. 30초 뒤에 다시 찍어 주세요.',
      });
    }
    return res.status(502).json({
      ok: false,
      error: 'upstream_error',
      status: result.status,
      message: '사진 분석에 실패했어요. 다시 찍거나 직접 입력해 주세요.',
      detail: result.detail ? String(result.detail).slice(0, 120) : undefined,
    });
  }

  const data = result.data || {};
  const candidate = data.candidates && data.candidates[0];
  const text = candidate && candidate.content && candidate.content.parts
    ? candidate.content.parts.map((p) => p.text || '').join('')
    : '';
  const parsed = parseAiJson(text);

  if (!parsed) {
    return res.status(502).json({
      ok: false,
      error: 'bad_response',
      message: '사진에서 가격표를 정리하지 못했어요. 가격표가 크게 보이게 다시 찍어 주세요.',
    });
  }

  const products = normalizeProducts(parsed.products || parsed.items || []);
  if (!products.length) {
    return res.status(200).json({
      ok: true,
      cached: false,
      model: result.model || GEMINI_MODEL,
      products: [],
      note: '사진에서 상품 정보를 찾지 못했어요.',
    });
  }

  const payload = {
    products,
    note: String(parsed.note || '').slice(0, 200),
    remaining: dailyRemaining(),
  };
  cacheSet(cacheKey, payload);

  return res.status(200).json({
    ok: true,
    cached: false,
    model: result.model || GEMINI_MODEL,
    ...payload,
  });
}
