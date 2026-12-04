import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const COOKIE_NAME = 'qqagent_console';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const SESSION_SECONDS = 8 * 60 * 60;

function equal(left, right) {
  const digest = (value) => createHash('sha256').update(String(value ?? '')).digest();
  return timingSafeEqual(digest(left), digest(right));
}

export function allowConsoleRequest(req, cfg) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!/^(?:[a-z0-9.-]+|\[::1\])(?::\d{1,5})?$/.test(host)) return false;
  let destination;
  try {
    destination = new URL('http://' + host);
  } catch {
    return false;
  }
  const allowed = Array.isArray(cfg?.allowedHosts) ? cfg.allowedHosts : [];
  const local = LOCAL_HOSTS.has(destination.hostname);
  if (!local && (!cfg?.token || !allowed.some((item) => String(item).toLowerCase() === host))) return false;
  const site = req.headers['sec-fetch-site'];
  if (site === 'cross-site' || site === 'same-site') return false;
  const origin = req.headers.origin;
  return !origin || origin === 'http://' + host || origin === 'https://' + host;
}

export function createConsoleAuth() {
  const key = randomBytes(32);
  const signature = (token, until) => createHmac('sha256', key).update(JSON.stringify([token, until])).digest('base64url');
  return {
    authorize(req, token) {
      if (!token || equal(req.headers['x-console-token'], token)) return true;
      const cookie = String(req.headers.cookie || '').split(';').map((value) => value.trim())
        .find((value) => value.startsWith(COOKIE_NAME + '='));
      if (!cookie) return false;
      const [until, hash] = cookie.slice(COOKIE_NAME.length + 1).split('.');
      return /^\d+$/.test(until) && Number(until) > Date.now() && equal(hash, signature(token, until));
    },
    login(req, token, submittedToken) {
      if (!token || !equal(submittedToken, token)) return '';
      const until = String(Date.now() + SESSION_SECONDS * 1000);
      const secure = String(req.headers.origin || '').startsWith('https://') ? '; Secure' : '';
      return `${COOKIE_NAME}=${until}.${signature(token, until)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_SECONDS}${secure}`;
    }
  };
}

export function publicProvider(provider) {
  const { apiKey, ...safe } = provider;
  return { ...safe, hasKey: !!apiKey };
}

export function publicConfig(config) {
  const safe = structuredClone(config);
  if (safe.api && typeof safe.api === 'object') safe.api.hasKey = !!safe.api.apiKey;
  safe.providers = Array.isArray(safe.providers) ? safe.providers.map(publicProvider) : [];
  if (safe.webSearch && typeof safe.webSearch === 'object') delete safe.webSearch.anysearchKeys;
  delete safe.accountsBridge;
  function removeSecrets(object) {
    for (const key of Object.keys(object)) {
      if (/(?:apiKey|apiKeys|token|password|cookie|secret|sessdata)$/i.test(key)) delete object[key];
      else if (object[key] && typeof object[key] === 'object') removeSecrets(object[key]);
    }
  }
  removeSecrets(safe);
  // Readiness flags are separate from stored credential values.
  if (safe.snowluma && typeof safe.snowluma === 'object') {
    safe.snowluma.hasAccessToken = !!config.snowluma.accessToken;
    safe.snowluma.hasHttpAccessToken = !!config.snowluma.httpAccessToken;
  }
  return safe;
}
