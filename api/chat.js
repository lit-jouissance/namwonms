// api/chat.js  (Vercel Serverless Function)
// "개념 도우미 톡" 서버 프록시 — API 키는 서버(환경변수)에만 두고, 브라우저엔 노출하지 않아요.
// Vercel 프로젝트 설정 > Settings > Environment Variables 에 ANTHROPIC_API_KEY 를 넣어주세요. (넣은 뒤 재배포!)
//
// 선택 설정(환경변수)
//   ALLOWED_ORIGINS : 허용할 주소를 쉼표로. 예) https://my-app.vercel.app,https://my-domain.com
//                     비워 두면 "이 서버와 같은 주소"에서 온 요청만 허용해요.
//   RATE_LIMIT      : 10분당 허용 횟수(기본 40). 같은 IP 기준이에요.
//
// 남용 방지: 허용 모델 목록 · 토큰/메시지/길이 상한 · Origin 확인 · 간단한 횟수 제한

const ALLOWED_MODELS = ['claude-haiku-4-5-20251001', 'claude-sonnet-4-6'];
const DEFAULT_MODEL = 'claude-haiku-4-5-20251001';
const MAX_TOKENS_CAP = 2048;
const MAX_MESSAGES = 30;
const MAX_SYSTEM_CHARS = 12000;
const MAX_TEXT_CHARS = 8000;       // 메시지 하나의 글자 수 상한
const MAX_IMAGE_B64 = 2_000_000;   // 사진 하나(base64) 상한 ≈ 1.5MB
const WINDOW_MS = 10 * 60 * 1000;

// 인스턴스 메모리 기반(서버리스라 완벽하진 않지만 폭주를 막는 데 충분해요)
const hits = new Map();
function limited(ip) {
  const max = parseInt(process.env.RATE_LIMIT || '40', 10);
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) { for (const [k, v] of hits) if (!v.some((t) => now - t < WINDOW_MS)) hits.delete(k); }
  return arr.length > max;
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 같은 주소에서 보낸 일부 요청은 Origin이 없을 수 있어요
  const list = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (list.length) return list.includes(origin);
  try { return new URL(origin).host === req.headers.host; } catch (e) { return false; }
}

// 메시지 정리: 역할/내용 형식 확인 + 길이 상한. 문제가 있으면 null
function cleanMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) return null;
  const out = [];
  for (const m of messages.slice(-MAX_MESSAGES)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) return null;
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content.slice(0, MAX_TEXT_CHARS) });
    } else if (Array.isArray(m.content)) {
      const blocks = [];
      for (const b of m.content) {
        if (b && b.type === 'text' && typeof b.text === 'string') blocks.push({ type: 'text', text: b.text.slice(0, MAX_TEXT_CHARS) });
        else if (b && b.type === 'image' && b.source && b.source.type === 'base64'
          && /^image\/(jpeg|png|gif|webp)$/.test(b.source.media_type) && typeof b.source.data === 'string'
          && b.source.data.length <= MAX_IMAGE_B64) {
          blocks.push({ type: 'image', source: { type: 'base64', media_type: b.source.media_type, data: b.source.data } });
        } else return null;
      }
      if (!blocks.length) return null;
      out.push({ role: m.role, content: blocks });
    } else return null;
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out.length ? out : null;
}

export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (origin && originAllowed(req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST만 허용돼요.' });
  if (!originAllowed(req)) return res.status(403).json({ error: '허용되지 않은 주소에서 온 요청이에요.' });

  const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || 'unknown').split(',')[0].trim();
  if (limited(ip)) return res.status(429).json({ error: '요청이 너무 많아요. 잠시 뒤에 다시 해 주세요.' });

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(500).json({ error: 'ANTHROPIC_API_KEY 환경변수가 설정되지 않았어요.' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const messages = cleanMessages(body.messages);
    if (!messages) return res.status(400).json({ error: '메시지 형식이 올바르지 않아요.' });

    const model = ALLOWED_MODELS.includes(body.model) ? body.model : DEFAULT_MODEL;
    const max_tokens = Math.min(Math.max(parseInt(body.max_tokens, 10) || 1024, 64), MAX_TOKENS_CAP);
    const system = String(body.system || '').slice(0, MAX_SYSTEM_CHARS);

    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens, system, messages }),
    });

    const data = await resp.json();
    if (!resp.ok) {
      const msg = (data && data.error && data.error.message) || ('API 오류 ' + resp.status);
      return res.status(resp.status).json({ error: msg });
    }
    const text = (data.content || []).map((b) => b.text || '').join('\n').trim();
    return res.status(200).json({ text });
  } catch (e) {
    return res.status(500).json({ error: '서버 오류: ' + String(e && e.message || e) });
  }
}
