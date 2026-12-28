// Turns pasted input (plain URL, `curl ...`, or `wget ...`) into a request description.
// Returns { url, method, headers: {name: value}, filename?, warnings: [] }.

const FORBIDDEN = new Set([
  'user-agent', 'referer', 'cookie', 'host', 'origin', 'connection', 'content-length',
  'accept-encoding', 'dnt', 'te', 'upgrade', 'via', 'keep-alive', 'date', 'expect',
]);

export function tokenize(input) {
  const s = input.replace(/\\\r?\n/g, ' ');
  const out = [];
  let cur = '', has = false, i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      const end = j < 0 ? s.length : j;
      cur += s.slice(i + 1, end); has = true; i = end + 1;
    } else if (c === '$' && s[i + 1] === "'") {
      i += 2; has = true;
      while (i < s.length && s[i] !== "'") {
        if (s[i] === '\\' && i + 1 < s.length) {
          const n = s[++i];
          cur += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n;
        } else cur += s[i];
        i++;
      }
      i++;
    } else if (c === '"') {
      i++; has = true;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) i++;
        cur += s[i++];
      }
      i++;
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[i + 1]; has = true; i += 2;
    } else if (/\s/.test(c)) {
      if (has) { out.push(cur); cur = ''; has = false; }
      i++;
    } else { cur += c; has = true; i++; }
  }
  if (has) out.push(cur);
  return out;
}

// Headers that even a server must not forward: they describe the original connection, and
// undici rejects some of them. Accept-Encoding is left to the HTTP client (byte ranges need raw bytes).
const HOP_BY_HOP = new Set(['host', 'connection', 'content-length', 'keep-alive', 'te', 'upgrade',
  'transfer-encoding', 'expect', 'accept-encoding', 'proxy-connection', 'trailer']);

function addHeader(req, raw) {
  const k = raw.indexOf(':');
  if (k < 1) return;
  const name = raw.slice(0, k).trim();
  const value = raw.slice(k + 1).trim();
  const lower = name.toLowerCase();
  if (req.server) {
    if (HOP_BY_HOP.has(lower) || lower.startsWith('proxy-') || lower.startsWith(':')) return;
    if (lower === 'range') { req.warnings.push('Range header ignored (the downloader sets its own).'); return; }
    req.headers[name] = value;
    return;
  }
  if (FORBIDDEN.has(lower) || lower.startsWith('sec-') || lower.startsWith('proxy-')) {
    req.warnings.push(`Browsers block the "${name}" header; it was dropped.`);
    return;
  }
  if (lower === 'range') { req.warnings.push('Range header ignored (the downloader sets its own).'); return; }
  req.headers[name] = value;
}

const CURL_WITH_ARG = new Set(['-H', '--header', '-X', '--request', '-A', '--user-agent', '-e', '--referer',
  '-b', '--cookie', '-u', '--user', '-o', '--output', '-d', '--data', '--data-raw', '--data-binary',
  '--data-urlencode', '-F', '--form', '--url', '-x', '--proxy', '--max-time', '-m', '--connect-timeout',
  '--retry', '-w', '--write-out', '--cacert', '--cert', '-E', '--key', '--resolve', '-r', '--range']);

function parseCurl(tokens, req) {
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    const eq = t.startsWith('--') ? t.indexOf('=') : -1;
    const flag = eq > 0 ? t.slice(0, eq) : t;
    let val = eq > 0 ? t.slice(eq + 1) : undefined;
    if (flag.startsWith('-') && flag.length > 1) {
      if (CURL_WITH_ARG.has(flag)) {
        if (val === undefined) val = tokens[++i] ?? '';
        if (flag === '-H' || flag === '--header') addHeader(req, val);
        else if (flag === '-X' || flag === '--request') req.method = val.toUpperCase();
        else if (flag === '-A' || flag === '--user-agent') addHeader(req, `User-Agent: ${val}`);
        else if (flag === '-e' || flag === '--referer') addHeader(req, `Referer: ${val}`);
        else if (flag === '-b' || flag === '--cookie') {
          if (val.includes('=')) addHeader(req, `Cookie: ${val}`); else req.warnings.push('Cookie files (-b <file>) are not supported; paste the Cookie header instead.');
        }
        else if (flag === '-u' || flag === '--user') req.headers['Authorization'] = 'Basic ' + btoa(val);
        else if (flag === '-o' || flag === '--output') req.filename = val;
        else if (flag === '--url') req.url = val;
        else if (/^(-d|--data.*|-F|--form)$/.test(flag)) req.warnings.push('Request bodies are not supported; sending a GET.');
      } else if (/^-[a-zA-Z]{2,}$/.test(flag)) {
        // bundled short flags such as -sSLO
        if (flag.includes('O')) req.useRemoteName = true;
      } else if (flag === '-O' || flag === '--remote-name') req.useRemoteName = true;
    } else if (!req.url) req.url = t;
  }
}

function parseWget(tokens, req) {
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    const eq = t.startsWith('--') ? t.indexOf('=') : -1;
    const flag = eq > 0 ? t.slice(0, eq) : t;
    let val = eq > 0 ? t.slice(eq + 1) : undefined;
    if (flag === '--header') { addHeader(req, val ?? tokens[++i] ?? ''); }
    else if (flag === '-O' || flag === '--output-document') req.filename = val ?? tokens[++i];
    else if (flag === '--user-agent' || flag === '-U') addHeader(req, `User-Agent: ${val ?? tokens[++i] ?? ''}`);
    else if (flag === '--referer') addHeader(req, `Referer: ${val ?? tokens[++i] ?? ''}`);
    else if (flag === '-P') {
      if (val === undefined) i++;
      req.warnings.push(`${flag} is ignored; use the Save as name instead.`);
    } else if (flag.startsWith('-')) { /* ignore other switches */ }
    else if (!req.url) req.url = t;
  }
}

/** server: true keeps headers browsers forbid (User-Agent, Referer, Cookie, Origin, Sec-*), for server-side downloads. */
export function parseInput(text, { server = false } = {}) {
  const req = { url: '', method: 'GET', headers: {}, warnings: [], server };
  const trimmed = text.trim();
  if (!trimmed) throw new Error('Paste a URL, curl command or wget command.');
  const tokens = tokenize(trimmed);
  const cmd = tokens[0]?.toLowerCase();
  if (cmd === 'curl') parseCurl(tokens, req);
  else if (cmd === 'wget') parseWget(tokens, req);
  else req.url = tokens.find((t) => /^https?:\/\//i.test(t)) ?? tokens[0];

  let u;
  try { u = new URL(req.url); } catch { throw new Error(`Not a valid URL: ${req.url || '(none)'}`); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https URLs are supported.');
  req.url = u.href;
  if (req.method !== 'GET') {
    req.warnings.push(`Method ${req.method} is not supported; sending a GET.`);
    req.method = 'GET';
  }
  delete req.server;
  return req;
}

export function sanitizeFilename(name) {
  const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
  return clean || 'download';
}

export function filenameFromDisposition(cd) {
  if (!cd) return null;
  let m = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i.exec(cd);
  if (m) { try { return decodeURIComponent(m[1].trim()); } catch { /* fall through */ } }
  m = /filename\s*=\s*"([^"]+)"/i.exec(cd) || /filename\s*=\s*([^;]+)/i.exec(cd);
  return m ? m[1].trim() : null;
}

export function filenameFromUrl(url) {
  const last = new URL(url).pathname.split('/').filter(Boolean).pop();
  try { return last ? decodeURIComponent(last) : 'download'; } catch { return last || 'download'; }
}
