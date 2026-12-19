// api/mentor.js — облачная функция для Vercel: принимает запрос с сайта и
// отправляет его в GigaChat. Ключ хранится в переменной окружения Vercel
// GIGACHAT_AUTH_KEY и на сайт не попадает.

const https = require("https");
const crypto = require("crypto");

const AUTH_KEY = process.env.GIGACHAT_AUTH_KEY || "";
const OAUTH_URL = process.env.GIGACHAT_OAUTH_URL || "https://ngw.devices.sberbank.ru:9443/api/v2/oauth";
const CHAT_URL = process.env.GIGACHAT_CHAT_URL || "https://api.giga.chat/v1/chat/completions";
const SCOPE = process.env.GIGACHAT_SCOPE || "GIGACHAT_API_PERS";
const MODEL = process.env.GIGACHAT_MODEL || "GigaChat-2-Max";
const MAX_TOKENS = Number(process.env.GIGACHAT_MAX_TOKENS || 2500);
const TIMEOUT_MS = Number(process.env.GIGACHAT_TIMEOUT_MS || 55000);
const MAX_PROMPT = 300 * 1024;

let token = { value: "", expiresAt: 0 };

// HTTPS-запрос с таймаутом. rejectUnauthorized: false нужен из-за
// сертификатов НУЦ Минцифры, которых нет в стандартном наборе Node.
function httpsPost(url, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: "POST",
        headers: headers,
        rejectUnauthorized: false,
        timeout: timeoutMs || 30000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("timeout", () => req.destroy(new Error("Модель не ответила за " + Math.round((timeoutMs || 30000) / 1000) + " с")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function gigachatToken() {
  if (token.value && Date.now() < token.expiresAt - 60000) return token.value;
  if (!AUTH_KEY) throw new Error("не задан ключ авторизации GigaChat (переменная GIGACHAT_AUTH_KEY)");
  const body = "scope=" + encodeURIComponent(SCOPE);
  const res = await httpsPost(
    OAUTH_URL,
    {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      RqUID: crypto.randomUUID(),
      Authorization: "Basic " + AUTH_KEY,
      "Content-Length": Buffer.byteLength(body),
    },
    body,
    20000
  );
  if (res.status !== 200) throw new Error("GigaChat не выдал токен (" + res.status + "): " + res.text.slice(0, 200));
  let data;
  try {
    data = JSON.parse(res.text);
  } catch (e) {
    throw new Error("Не удалось разобрать ответ авторизации GigaChat");
  }
  if (!data.access_token) throw new Error("GigaChat не вернул access_token");
  token = { value: data.access_token, expiresAt: Number(data.expires_at) || Date.now() + 25 * 60000 };
  return token.value;
}

async function askGigaChat(prompt) {
  const t = await gigachatToken();
  const body = JSON.stringify({
    model: MODEL,
    temperature: 0.2,
    max_tokens: MAX_TOKENS,
    messages: [{ role: "user", content: prompt }],
  });
  const res = await httpsPost(
    CHAT_URL,
    {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: "Bearer " + t,
      "Content-Length": Buffer.byteLength(body),
    },
    body,
    TIMEOUT_MS
  );
  if (res.status === 401) {
    token = { value: "", expiresAt: 0 };
    return { error: "GigaChat: токен не принят (401). Проверьте ключ авторизации и scope." };
  }
  if (res.status === 402 || res.status === 403) {
    return { error: "GigaChat: доступ закрыт (" + res.status + "). Проверьте тариф проекта — для физлиц нужен scope GIGACHAT_API_PERS." };
  }
  if (res.status === 429) {
    return { error: "GigaChat: слишком много запросов (429). Подождите минуту и повторите." };
  }
  if (res.status !== 200) {
    return { error: "GigaChat ответил " + res.status + ": " + res.text.slice(0, 300) };
  }
  let data;
  try {
    data = JSON.parse(res.text);
  } catch (e) {
    return { error: "Не удалось разобрать ответ GigaChat" };
  }
  const text =
    data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!text) return { error: "В ответе GigaChat нет текста" };
  return { answer: text, model: data.model || MODEL };
}

function allowOrigin(origin) {
  if (!origin) return true;
  return /^(https:\/\/tevif-igor\.github\.io|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)$/i.test(origin);
}

module.exports = async (req, res) => {
  const origin = (req.headers && req.headers.origin) || "";
  if (allowOrigin(origin) && origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  }
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method === "GET") {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ok: true, service: "mentor", hasKey: Boolean(AUTH_KEY), model: MODEL }));
    return;
  }
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: "method not allowed" }));
    return;
  }

  let payload = req.body;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch (e) {
      payload = null;
    }
  }
  const prompt = String((payload && payload.prompt) || "").trim();
  if (prompt.length < 40) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: "Пустой запрос" }));
    return;
  }
  if (prompt.length > MAX_PROMPT) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: "Слишком длинный запрос" }));
    return;
  }

  let out;
  try {
    out = await askGigaChat(prompt);
  } catch (e) {
    out = { error: "GigaChat: " + (e && e.message ? e.message : String(e)) };
  }
  res.statusCode = out.error ? 502 : 200;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(out));
};
