import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import { appendFile, open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_SERVER = 'https://drop.simplenet.ro';
const SUCCESS_STATES = new Set(['live', 'unchanged', 'superseded', 'awaiting_confirmation']);
const OIDC_MISSING_MSG = 'GitHub OIDC token is unavailable. Grant `permissions: id-token: write` to the job.';

class FatalError extends Error {
  /** @param {string} message @param {string} [code] the server's reason, when it gave one */
  constructor(message, code = '') { super(message); this.code = code; }
}

/**
 * @typedef {{ path: string, size: number, hash: string, absPath: string }} LocalFile
 * @typedef {{
 *   state: string, runId?: string, attempt?: number, message?: string,
 *   url?: string, previewUrl?: string, manageUrl?: string, online?: boolean,
 *   code?: string, upload?: string, missing?: string[], partBytes?: number, skipped?: string[],
 * }} Run
 * @typedef {{
 *   env?: Record<string, string | undefined>,
 *   stdout?: { write: (chunk: string) => unknown },
 *   sleep?: (ms: number) => Promise<void>,
 *   timeoutMs?: number, postTimeoutMs?: number, maxWaitMs?: number,
 * }} ActionOptions
 */

/** @param {string} s */
const escapeCmd = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
/** @param {{ write: (chunk: string) => unknown }} out @param {string} name @param {string} msg */
const cmd = (out, name, msg) => { out.write(`::${name}::${escapeCmd(msg)}\n`); };

/** @param {string | undefined} file @param {string} key @param {string} value */
async function appendKeyValue(file, key, value) {
  if (!file) return;
  if (!/[\r\n]/.test(value)) return appendFile(file, `${key}=${value}\n`, 'utf8');
  const marker = `DROP_${randomBytes(8).toString('hex')}`;
  await appendFile(file, `${key}<<${marker}\n${value}\n${marker}\n`, 'utf8');
}

/** @param {string | null} header */
function parseRetryAfter(header) {
  if (!header) return null;
  const s = header.trim();
  if (/^\d+$/.test(s)) return Number(s);
  const ts = Date.parse(s);
  return Number.isNaN(ts) ? null : Math.max(0, Math.ceil((ts - Date.now()) / 1000));
}

/** @param {Response} res */
async function readError(res) {
  const text = await res.text().catch(() => '');
  try {
    const body = /** @type {{ code?: string, error?: string, message?: string }} */ (JSON.parse(text));
    return { code: body.code ?? '', error: body.error || body.message || `HTTP ${res.status}` };
  } catch {
    return { code: '', error: text.trim() || `HTTP ${res.status}` };
  }
}

/** @param {Record<string, string | undefined>} env @param {boolean} requireDir */
function parseConfig(env, requireDir) {
  const link = (env.INPUT_LINK || '').trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(link)) throw new FatalError("Invalid 'link' input: expected 16 hexadecimal characters.");
  const directory = (env.INPUT_DIRECTORY || '').trim();
  if (requireDir && !directory) throw new FatalError("Missing required 'directory' input.");
  let url;
  try { url = new URL((env.INPUT_SERVER || DEFAULT_SERVER).trim()); }
  catch { throw new FatalError("Invalid 'server' input: expected an http(s) URL."); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new FatalError("Invalid 'server' input: expected an http(s) URL.");
  return { directory, audience: url.origin, baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}/api/push/v1/links/${link}` };
}

/** @param {string} rootDir @returns {Promise<LocalFile[]>} */
async function collectFiles(rootDir) {
  const rootStat = await stat(rootDir).catch(() => null);
  if (!rootStat) throw new FatalError(`Publish directory not found: ${rootDir}`);
  if (!rootStat.isDirectory()) throw new FatalError(`Publish path is not a directory: ${rootDir}`);
  /** @type {{ path: string, absPath: string }[]} */
  const entries = [];
  /** @param {string} dir @param {string} prefix */
  async function walk(dir, prefix) {
    const dirents = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      if (d.name.startsWith('.') && d.name !== '.well-known') continue;
      const rel = prefix ? `${prefix}/${d.name}` : d.name;
      const abs = join(dir, d.name);
      if (d.isSymbolicLink()) throw new FatalError(`Symlinks are not supported in publish directory: ${rel}`);
      if (d.isDirectory()) await walk(abs, rel);
      else if (d.isFile()) entries.push({ path: rel, absPath: abs });
    }
  }
  await walk(rootDir, '');
  if (!entries.some((f) => f.path === 'index.html')) throw new FatalError(`No index.html found at the root of ${rootDir}.`);
  /** @type {LocalFile[]} */
  const files = [];
  for (const entry of entries) {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(entry.absPath)) { size += chunk.length; hash.update(chunk); }
    files.push({ ...entry, size, hash: hash.digest('hex') });
  }
  return files;
}

/** @param {Record<string, string | undefined>} env @param {string} audience @param {{ write: (chunk: string) => unknown }} out @param {number} timeoutMs */
async function fetchOidcToken(env, audience, out, timeoutMs) {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: reqUrl, ACTIONS_ID_TOKEN_REQUEST_TOKEN: reqToken } = env;
  if (!reqUrl || !reqToken) throw new FatalError(OIDC_MISSING_MSG);
  const res = await fetch(`${reqUrl}${reqUrl.includes('?') ? '&' : '?'}audience=${encodeURIComponent(audience)}`, {
    headers: { Authorization: `Bearer ${reqToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const { error } = await readError(res);
    const msg = `Failed to obtain GitHub OIDC token (HTTP ${res.status}): ${error}`;
    throw res.status >= 500 || res.status === 408 || res.status === 429 ? new Error(msg) : new FatalError(msg);
  }
  const { value } = /** @type {{ value?: string }} */ (await res.json());
  if (!value) throw new FatalError('GitHub OIDC endpoint returned an empty token.');
  cmd(out, 'add-mask', value);
  return value;
}

/**
 * @param {() => Promise<{ url: string, init: RequestInit }> | { url: string, init: RequestInit }} build
 * @param {{ sleep: (ms: number) => Promise<void>, timeoutMs: number, maxWaitMs: number, out: { write: (chunk: string) => unknown } }} opts
 */
async function request(build, opts) {
  let tries = 0;
  let conflictWaited = 0;
  while (true) {
    let res;
    try {
      const { url, init } = await build();
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(opts.timeoutMs) });
    } catch (err) {
      if (err instanceof FatalError || ++tries >= 5) throw err;
      await opts.sleep(1000 * 2 ** (tries - 1));
      continue;
    }
    if (res.ok) return res;
    const { code, error } = await readError(res);
    if (res.status === 409 && code === 'upload_in_progress') {
      const waitSec = Math.max(1, parseRetryAfter(res.headers.get('retry-after')) ?? 15);
      if (conflictWaited >= opts.maxWaitMs) throw new FatalError(error);
      const delay = Math.min(waitSec * 1000, opts.maxWaitMs - conflictWaited);
      opts.out.write(`Another upload is in progress; waiting ${Math.ceil(delay / 1000)}s...\n`);
      conflictWaited += delay;
      await opts.sleep(delay);
      continue;
    }
    const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
    const retryable = res.status === 408 || (res.status >= 500 && res.status < 600)
      || (res.status === 429 && retryAfter !== null && retryAfter <= 60);
    if (retryable && ++tries < 5) {
      await opts.sleep(res.status === 429 ? /** @type {number} */ (retryAfter) * 1000 : 1000 * 2 ** (tries - 1));
      continue;
    }
    throw new FatalError(error, code);
  }
}

/**
 * @param {string} baseUrl @param {string} runId @param {number} attempt
 * @param {string} uploadToken @param {LocalFile} file @param {number} partBytes
 * @param {{ sleep: (ms: number) => Promise<void>, timeoutMs: number, maxWaitMs: number, out: { write: (chunk: string) => unknown } }} opts
 */
async function uploadFile(baseUrl, runId, attempt, uploadToken, file, partBytes, opts) {
  const fh = await open(file.absPath, 'r');
  try {
    const parts = Math.max(1, Math.ceil(file.size / partBytes));
    const buf = Buffer.allocUnsafe(Math.min(partBytes, Math.max(1, file.size)));
    for (let part = 1; part <= parts; part++) {
      const offset = (part - 1) * partBytes;
      const len = Math.min(partBytes, file.size - offset);
      for (let filled = 0; filled < len; ) {
        const { bytesRead } = await fh.read(buf, filled, len - filled, offset + filled);
        if (bytesRead === 0) throw new FatalError(`Unexpected EOF reading ${file.path}`);
        filled += bytesRead;
      }
      const url = `${baseUrl}/runs/${encodeURIComponent(runId)}/${encodeURIComponent(String(attempt))}/parts?hash=${encodeURIComponent(file.hash)}&part=${part}`;
      const body = len === 0 ? new Uint8Array(0) : buf.subarray(0, len);
      const res = await request(() => ({
        url,
        init: { method: 'PUT', headers: { 'X-Drop-Upload': uploadToken, 'content-type': 'application/octet-stream' }, body },
      }), opts);
      // An unread answer would keep its connection from being reused for the next part.
      await res.text().catch(() => {});
    }
  } finally {
    await fh.close();
  }
}

/** @param {ActionOptions} [options] @returns {Promise<number>} */
export async function runAction(options = {}) {
  const env = options.env ?? process.env;
  const out = options.stdout ?? process.stdout;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const timeoutMs = options.timeoutMs ?? 180_000;
  const postTimeoutMs = options.postTimeoutMs ?? 15_000;
  const maxWaitMs = options.maxWaitMs ?? 600_000;
  /** @param {string} line */
  const summary = (line) => env.GITHUB_STEP_SUMMARY && appendFile(env.GITHUB_STEP_SUMMARY, `${line.replace(/[\r\n]+/g, ' ').trim()}\n`, 'utf8');

  if (env.STATE_POST || env.STATE_RUN_ID || env.STATE_FINISHED) {
    if (env.STATE_FINISHED === '1' || !env.STATE_RUN_ID || !env.STATE_ATTEMPT) return 0;
    try {
      const { baseUrl, audience } = parseConfig(env, false);
      const token = await fetchOidcToken(env, audience, out, postTimeoutMs);
      const url = `${baseUrl}/runs/${encodeURIComponent(env.STATE_RUN_ID)}/${encodeURIComponent(env.STATE_ATTEMPT)}`;
      await fetch(url, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(postTimeoutMs) });
    } catch { /* best-effort lease release; never fail the job */ }
    return 0;
  }

  // Mark entry so post-if: always() recognizes the post phase even if main fails early.
  await appendKeyValue(env.GITHUB_STATE, 'POST', '1');
  const reqOpts = { sleep, timeoutMs, maxWaitMs, out };

  try {
    const { directory, audience, baseUrl } = parseConfig(env, true);
    if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) throw new FatalError(OIDC_MISSING_MSG);
    const files = await collectFiles(directory);
    const authHeaders = async (extra = {}) => ({ ...extra, Authorization: `Bearer ${await fetchOidcToken(env, audience, out, timeoutMs)}` });

    const manifest = JSON.stringify({ files: files.map(({ path, size, hash }) => ({ path, size, hash })) });
    const startRes = await request(async () => ({
      url: `${baseUrl}/runs`,
      init: { method: 'POST', headers: await authHeaders({ 'content-type': 'application/json' }), body: manifest },
    }), reqOpts);
    /** @type {Run} */
    let run = await startRes.json();

    if (run.state === 'uploading' || run.state === 'processing') {
      if (!run.runId || run.attempt === undefined) throw new FatalError('Server response missing runId or attempt.');
      const { runId, attempt } = run;
      await appendKeyValue(env.GITHUB_STATE, 'RUN_ID', runId);
      await appendKeyValue(env.GITHUB_STATE, 'ATTEMPT', String(attempt));

      if (run.state === 'uploading') {
        if (run.skipped?.length) {
          const shown = run.skipped.slice(0, 20);
          const extra = run.skipped.length - shown.length;
          cmd(out, 'notice', `Skipped ${run.skipped.length} unsupported path(s): ${shown.join(', ')}${extra > 0 ? ` (+${extra} more)` : ''}`);
        }
        const missing = [...new Set(run.missing ?? [])];
        if (missing.length) {
          if (!run.upload || !Number.isInteger(run.partBytes) || run.partBytes <= 0) {
            throw new FatalError('Server response missing upload token or valid partBytes.');
          }
          const byHash = new Map();
          for (const f of files) if (!byHash.has(f.hash)) byHash.set(f.hash, f);
          const { upload, partBytes } = run;
          cmd(out, 'add-mask', upload);
          let next = 0;
          let failed = false;
          const worker = async () => {
            while (!failed && next < missing.length) {
              const file = byHash.get(missing[next++]);
              if (!file) throw new FatalError('Server requested an unknown file hash.');
              try { await uploadFile(baseUrl, runId, attempt, upload, file, partBytes, reqOpts); }
              catch (err) { failed = true; throw err; }
            }
          };
          // A newer run took over: not a failure, and `complete` answers with that result.
          await Promise.all(Array.from({ length: Math.min(4, missing.length) }, worker))
            .catch((err) => { if (!(err instanceof FatalError) || err.code !== 'superseded') throw err; });
        }
      }

      const completeUrl = `${baseUrl}/runs/${encodeURIComponent(runId)}/${encodeURIComponent(String(attempt))}/complete`;
      for (let waited = 0; ; ) {
        const res = await request(async () => ({ url: completeUrl, init: { method: 'POST', headers: await authHeaders() } }), reqOpts);
        const text = await res.text();
        run = text ? JSON.parse(text) : { state: 'processing' };
        if (res.status !== 202 && run.state !== 'processing') break;
        if (waited >= maxWaitMs) throw new FatalError(run.message || 'Timed out waiting for publication to finish.');
        waited += 5_000;
        await sleep(5_000);
      }
    }

    await appendKeyValue(env.GITHUB_STATE, 'FINISHED', '1');
    const outputUrl = run.state === 'awaiting_confirmation' ? (run.previewUrl ?? run.url ?? '') : (run.url ?? '');
    await appendKeyValue(env.GITHUB_OUTPUT, 'state', run.state);
    await appendKeyValue(env.GITHUB_OUTPUT, 'url', outputUrl);
    const baseMsg = run.message || (run.state === 'live' && run.online === false ? 'Site published, but is currently offline.' : '');
    const detail = [baseMsg, run.manageUrl && !baseMsg.includes(run.manageUrl) ? run.manageUrl : ''].filter(Boolean).join(' ');
    const summaryLine = [`**${run.state}**`, baseMsg, outputUrl && !baseMsg.includes(outputUrl) ? outputUrl : '', run.manageUrl && run.manageUrl !== outputUrl && !baseMsg.includes(run.manageUrl) ? run.manageUrl : ''].filter(Boolean).join(' — ');
    await summary(summaryLine);

    if (run.state === 'awaiting_confirmation' || run.state === 'superseded') cmd(out, 'notice', detail || run.state);
    else if (run.state === 'live' && run.online === false) cmd(out, 'warning', detail);
    else if (!SUCCESS_STATES.has(run.state)) cmd(out, 'error', detail || `Publish finished with state: ${run.state}`);
    else out.write(`${summaryLine}\n`);
    return SUCCESS_STATES.has(run.state) ? 0 : 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    cmd(out, 'error', message);
    await summary(`**failed** — ${message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await runAction();
}
