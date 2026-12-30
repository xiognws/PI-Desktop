'use strict';
const { createServer } = require('node:http');
const { timingSafeEqual } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const core = require('./core.cjs');

const STATUS = { hard_credit: 402, soft_rate: 429, session_dead: 401, not_found: 502, server: 502, client: 400 };
function json(res, status, value) {
  const data = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' });
  res.end(data);
}
function fail(res, status, code, message) { json(res, status, { error: { type: code, code, message } }); }
function bearerMatches(header, key) {
  if (typeof header !== 'string') return false;
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
  if (!match) return false;
  const given = Buffer.from(match[1]);
  const expected = Buffer.from(key);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
/**
 * Why a credential read failed, in one bounded sentence.
 *
 * `not_signed_in` is the same 401 for "this machine has no WorkBuddy install",
 * "the sign-in file is there but unreadable", "the refresh token expired" and
 * "the stored credential belongs to the other region", and the caller can only
 * act on the difference. The store already words each case — it names the file
 * it looked for and the reason the refresh failed — so that sentence is
 * forwarded instead of being replaced by the generic one.
 *
 * Paths and reasons only: anything token-shaped is dropped, and the text is
 * bounded, because it reaches the transcript.
 */
function credentialReason(error) {
  const raw = typeof error?.message === "string" ? error.message : String(error ?? "");
  const redacted = raw
    .replace(/Bearer\s+\S+/giu, "Bearer ***")
    .replace(/\b(access[_-]?token|refresh[_-]?token|token)\b\s*[:=]\s*\S+/giu, "$1 ***")
    .replace(/\s+/gu, " ")
    .trim();
  return redacted.slice(0, 300);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', error); req.off('aborted', aborted); };
    const error = (err) => { cleanup(); reject(err); };
    const aborted = () => error(new Error('Request aborted'));
    const data = (chunk) => {
      size += chunk.length;
      if (size > limit) { req.pause(); error(Object.assign(new Error('Request body too large'), { status: 413 })); return; }
      chunks.push(chunk);
    };
    const end = () => { cleanup(); resolve(Buffer.concat(chunks).toString('utf8')); };
    req.on('data', data); req.on('end', end); req.on('error', error); req.on('aborted', aborted);
  });
}

// Only metadata and public catalog rows cross the local HTTP boundary, never credentials.
function modelRows(models, variant) {
  return models.map(m => ({ id: m.id, object: 'model', created: 0, owned_by: variant,
    name: m.name, context_window: m.contextWindow, max_tokens: m.maxTokens,
    supports_images: m.supportsImages, reasoning: m.reasoning,
    // Credit multiplier the upstream reports for this model, verbatim. A row
    // without one is not the same as a zero-rated row, so it stays absent
    // rather than defaulting to a value.
    ...(m.billing?.credits === undefined ? {} : { credits: m.billing.credits }),
    ...(m.billing?.free === true ? { free: true } : {}),
    ...(m.billing?.rateUnknown === true ? { rate_unknown: true } : {}) }));
}
function createRuntime(variant, dependencies = {}) {
  const client = dependencies.client || new core.WorkBuddyUpstreamClient();
  const store = dependencies.store || new core.WorkBuddyCredentialStore({
    variant,
    keyProvider: core.atRestKeyProviderFor(variant),
    refresh: c => client.refreshToken(c)
  });
  const fallback = variant.region === 'cn' ? core.FALLBACK_WORKBUDDY_MODELS : core.FALLBACK_WORKBUDDY_AI_MODELS;
  const saved = dependencies.saved || new core.WorkBuddyCatalogStore({ path: require('node:path').join(require('./home.cjs').resolveDshHome(), variant.catalogFilename) });
  const catalog = new core.WorkBuddyCatalog(fallback);
  let account, updatedAt = 0, inflight, source = 'builtin', fetchedAt = 0, refreshFailed = false;
  async function models(force = false) {
    if (force) updatedAt = 0;
    const credential = await store.resolve();
    const identity = JSON.stringify([credential.uid, credential.enterpriseId || '']);
    if (account !== identity) {
      account = identity; updatedAt = 0;
      const previous = saved.get(identity);
      catalog.set(previous?.models || fallback);
      source = previous ? 'saved' : 'builtin';
      fetchedAt = previous?.fetchedAtMs || 0;
      refreshFailed = false;
    }
    if (Date.now() - updatedAt > 5 * 60 * 1000) {
      // Single-flight within an account. Never return an old account's async fetch.
      if (!inflight || inflight.account !== identity) {
        const promise = (async () => {
          try {
            const rows = await client.fetchModels(credential);
            saved.set(identity, { models: rows, fetchedAtMs: Date.now(), source: 'upstream' });
            if (account === identity) { catalog.set(rows); source = 'upstream'; fetchedAt = Date.now(); refreshFailed = false; }
          } catch {
            if (account === identity) { source = source === 'builtin' ? 'builtin' : 'saved'; refreshFailed = true; }
          }
          if (account === identity) updatedAt = Date.now();
        })();
        inflight = { account: identity, promise };
      }
      const flight = inflight;
      await flight.promise;
      if (inflight === flight) inflight = undefined;
      if (account !== identity) return models();
    }
    return catalog.current();
  }
  return { variant, store, client, models, source: () => source,
    catalogStatus: () => ({ modelCount: catalog.current().length, catalogSource: source, checkedAt: updatedAt, catalogFetchedAt: fetchedAt, catalogRefreshFailed: refreshFailed }) };
}

// WorkBuddy requires upstream SSE even for non-streaming OpenAI callers.
async function collectCompletion(response, model) {
  if (!response.body) throw new Error('Empty upstream response');
  let pending = '', size = 0, done = false;
  const result = { id: 'workbuddy-completion', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [] };
  const choices = new Map();
  function event(block) {
    const data = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
    if (!data) return;
    if (data.trim() === '[DONE]') { done = true; return; }
    const chunk = JSON.parse(data);
    if (chunk.error) throw new Error('Upstream stream returned an error');
    if (chunk.id) result.id = chunk.id;
    if (chunk.model) result.model = chunk.model;
    if (chunk.usage) result.usage = chunk.usage;
    for (const c of chunk.choices || []) {
      const index = c.index ?? 0;
      if (!choices.has(index)) choices.set(index, { index, message: { role: 'assistant', content: '' }, finish_reason: null });
      const target = choices.get(index);
      const delta = c.delta || {};
      if (typeof delta.content === 'string') target.message.content += delta.content;
      if (typeof delta.reasoning_content === 'string') target.message.reasoning_content = (target.message.reasoning_content || '') + delta.reasoning_content;
      for (const t of delta.tool_calls || []) {
        target.message.tool_calls ||= [];
        const i = t.index ?? 0;
        const call = target.message.tool_calls[i] ||= { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (t.id) call.id = t.id;
        if (t.type) call.type = t.type;
        if (t.function?.name) call.function.name += t.function.name;
        if (t.function?.arguments) call.function.arguments += t.function.arguments;
      }
      if (c.finish_reason != null) target.finish_reason = c.finish_reason;
    }
  }
  const decoder = new TextDecoder();
  for await (const bytes of response.body) {
    size += bytes.length;
    if (size > 32 * 1024 * 1024) throw new Error('Upstream completion too large');
    pending += decoder.decode(bytes, { stream: true }).replace(/\r/g, '');
    let end;
    while ((end = pending.indexOf('\n\n')) >= 0) { event(pending.slice(0, end)); pending = pending.slice(end + 2); }
  }
  pending += decoder.decode();
  if (pending.trim()) event(pending);
  if (!done && ![...choices.values()].some(c => c.finish_reason !== null)) throw new Error('Incomplete upstream completion');
  result.choices = [...choices.values()].sort((a, b) => a.index - b.index);
  return result;
}

/**
 * How long one account's balance read is shared.
 *
 * The card, the composer chip and the model picker all read this balance; they
 * are several surfaces of one number, so they share one upstream read. Two
 * requests inside this window cost one upstream call instead of two.
 */
const CREDITS_READ_TTL_MS = 15_000;

async function startBridge({ key, port = 18765, runtimes, maxBodyBytes = 32 * 1024 * 1024, timeoutMs = 180000, autoRefresh = false, refreshIntervalMs = 60000, dashboardSystem, dashboardNow, owner = 'standalone' } = {}) {
  if (typeof key !== 'string' || key.length < 32) throw new Error('Local API key must have at least 32 characters');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
  const products = runtimes || core.WORKBUDDY_VARIANTS.map(createRuntime);
  const active = new Set();
  const refreshState = {};
  /**
   * Does this account still have credit for *this* model?
   *
   * The upstream reports an exhausted account as HTTP 429 on the chat route,
   * which classifies as `soft_rate` — a *retryable* burst limit — so the runtime
   * retried five times and then showed the user a rate-limit error for a
   * condition no retry can fix. The balance is the authority, but reading it
   * costs a request, so the verdict is cached per gateway for one window: the
   * five retries of one turn share one read. A balance we cannot read proves
   * nothing and keeps the upstream kind.
   *
   * A free model is never out of credit, whatever the balance says: it is the
   * one thing a user with an empty account can still run, and telling them it
   * needs credit is exactly the wrong instruction. The same goes for an account
   * whose whole catalog is free.
   */
  const CREDIT_VERDICT_TTL_MS = 60_000;
  const creditVerdicts = new WeakMap();
  /**
   * One in-flight-or-recent balance read per account, shared by every surface.
   *
   * Every workbuddy request in this process carries the same account, so the
   * chip, the popover and the settings card asking at the same moment would
   * otherwise be three upstream reads of one number. Nothing about that burst
   * resembles a client the vendor shipped, so it is coalesced: a read within
   * the window reuses the answer, and a concurrent one joins the call.
   */
  const creditsReads = new Map();
  async function creditsExhausted(runtime, credential, modelId) {
    const cached = creditVerdicts.get(runtime);
    if (cached !== undefined && Date.now() - cached.at < CREDIT_VERDICT_TTL_MS) return cached.exhausted;
    let exhausted = false;
    try {
      let rows = [];
      try { rows = await runtime.models(); } catch { rows = []; }
      const requested = rows.find(row => row.id === modelId);
      const unmetered = requested?.billing?.free === true
        || (rows.length > 0 && rows.every(row => row.billing?.free === true));
      if (!unmetered) {
        const credits = await readCredits(runtime, credential);
        exhausted = typeof credits?.total === "number" && credits.total <= 0;
      }
    } catch {
      exhausted = false;
    }
    creditVerdicts.set(runtime, { at: Date.now(), exhausted });
    return exhausted;
  }
  function readCredits(runtime, credential) {
    const account = String(credential.uid || '') + '|' + String(credential.enterpriseId || '');
    const cached = creditsReads.get(account);
    if (cached !== undefined && Date.now() - cached.at < CREDITS_READ_TTL_MS) return cached.promise;
    const entry = { at: Date.now(), promise: runtime.client.fetchCredits(credential) };
    creditsReads.set(account, entry);
    // A failed read is not cached: the next surface should try again rather
    // than be handed a rejection the first caller already saw.
    entry.promise.catch(() => { if (creditsReads.get(account) === entry) creditsReads.delete(account); });
    return entry.promise;
  }
  let refreshing = false, closing = false, refreshTimer;
  async function refreshProducts() {
    if (refreshing || closing) return;
    refreshing = true;
    try {
      await Promise.all(products.map(async runtime => {
        try {
          const status = await runtime.store.status();
          if (status.state !== 'signed-in') {
            refreshState[runtime.variant.id] = { state: 'signed-out', reasonCode: status.reasonCode || 'no-credential', checkedAt: Date.now() };
            return;
          }
          const rows = await runtime.models();
          const detail = runtime.catalogStatus?.() || {};
          refreshState[runtime.variant.id] = { state: detail.catalogRefreshFailed ? 'catalog-stale' : 'ready', modelCount: rows.length, catalogSource: runtime.source(), checkedAt: Date.now(), ...detail };
        } catch {
          refreshState[runtime.variant.id] = { state: 'refresh-failed', checkedAt: Date.now() };
        }
      }));
    } finally { refreshing = false; }
  }
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) fail(res, 500, 'internal_error', 'Local bridge request failed');
      else res.destroy();
    });
  });
  const dashboard = require('./dashboard.cjs').createDashboard({
    getKey: () => ({value:key,matches:header=>bearerMatches(header,key)}),
    rotateKey: async (value, save) => { await save(value); key = value; },
    products, getService: () => ({ok:true,autoRefresh,owner,products:refreshState}),
    port:()=>server.address()?.port, stop:closeBridge, system:dashboardSystem, now:dashboardNow
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  async function handle(req, res) {
    if (!core.hostIsLoopback(req.headers.host) || !core.originIsLoopback(req.headers.origin)) {
      fail(res, 403, 'forbidden_origin', 'Only loopback Host and Origin are allowed'); return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (await dashboard.handle(req,res,url)) return;
    if (!bearerMatches(req.headers.authorization, key)) { fail(res, 401, 'unauthorized', 'Missing or invalid local API key'); return; }
    if (url.pathname === '/shutdown' && req.method === 'POST') {
      if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) { fail(res, 415, 'unsupported_media_type', 'Content-Type must be application/json'); return; }
      json(res, 200, { ok: true, stopping: true });
      setImmediate(() => void closeBridge());
      return;
    }
    if (url.pathname === '/healthz' && req.method === 'GET') { json(res, 200, { ok: true, service: 'pi-workbuddy-connect', autoRefresh, owner, products: refreshState }); return; }
    const match = /^\/(workbuddy|workbuddy-ai)\/(v1\/models|v1\/credits|v1\/chat\/completions|status)\/?$/.exec(url.pathname);
    if (!match) { fail(res, 404, 'not_found', 'Unknown bridge endpoint'); return; }
    const runtime = products.find(p => p.variant.id === match[1]);
    if (!runtime) { fail(res, 404, 'not_found', 'Product is not configured'); return; }
    if (req.method === 'GET' && match[2] === 'status') { json(res, 200, await runtime.store.status()); return; }
    if (req.method === 'GET' && match[2] === 'v1/models') {
      let rows;
      try { rows = await runtime.models(); }
      catch (error) { fail(res, 401, 'not_signed_in', `WorkBuddy sign-in is unavailable: ${credentialReason(error) || 'no signed-in account found'}; sign in once in the WorkBuddy desktop app, or run the status command`); return; }
      json(res, 200, { object: 'list', data: modelRows(rows, runtime.variant.id), catalog_source: runtime.source() }); return;
    }
    // Remaining credit for the signed-in account. The card, the composer chip
    // and the model picker all read this one route, so their numbers cannot
    // disagree. Billing parsing stays in `core.cjs`; this only renames fields
    // and forwards the upstream kind as an HTTP status.
    if (req.method === 'GET' && match[2] === 'v1/credits') {
      let credential;
      try { credential = await runtime.store.resolve(); }
      catch (error) { fail(res, 401, 'not_signed_in', `WorkBuddy sign-in is unavailable: ${credentialReason(error) || 'no signed-in account found'}; sign in once in the WorkBuddy desktop app, or run the status command`); return; }
      try {
        const credits = await readCredits(runtime, credential);
        // The catalog already decides whether this account is metered at all
        // (`billing.free` from the credits multiplier); a plan where every
        // model is free reports no quota, and the UI hides its chip for it.
        let free = false;
        try { const rows = await runtime.models(); free = rows.length > 0 && rows.every(m => m.billing?.free === true); } catch { free = false; }
        json(res, 200, {
          total: credits.total,
          accounts: credits.accounts.map(a => ({ name: a.packageName, remain: a.remain, size: a.size })),
          free,
          fetchedAt: Date.now()
        }); return;
      } catch (error) {
        // `fetchCredits` reports the upstream kind inside its message; map it
        // through the same table the chat route uses so 402/401 survive.
        const kind = typeof error?.message === 'string' ? /^workbuddy upstream ([a-z_]+) \(http \d+\)/.exec(error.message)?.[1] : undefined;
        fail(res, STATUS[kind] || 502, kind || 'upstream_error', 'WorkBuddy credit read failed; check the account login and remaining credit'); return;
      }
    }
    if (req.method !== 'POST' || match[2] !== 'v1/chat/completions') { fail(res, 405, 'method_not_allowed', 'Unsupported method'); return; }
    if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) { fail(res, 415, 'unsupported_media_type', 'Content-Type must be application/json'); return; }
    let input;
    try {
      input = JSON.parse(await readBody(req, maxBodyBytes));
      if (!input || Array.isArray(input) || typeof input !== 'object' || typeof input.model !== 'string' || !input.model.trim() || !Array.isArray(input.messages) || input.messages.length === 0) throw new Error('invalid chat');
      if (input.stream !== undefined && typeof input.stream !== 'boolean') throw new Error('invalid stream');
    } catch (error) {
      if (error.status === 413) res.setHeader('Connection', 'close');
      fail(res, error.status || 400, 'invalid_request', error.status === 413 ? 'Request body too large' : 'Expected a JSON chat request with model and messages'); return;
    }
    const controller = new AbortController();
    active.add(controller);
    const disconnect = () => { if (!res.writableFinished) controller.abort(); };
    res.on('close', disconnect);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
    try {
      let credential;
      try { credential = await runtime.store.resolve(); }
      catch (error) { fail(res, 401, 'not_signed_in', `WorkBuddy login is unavailable or expired: ${credentialReason(error) || 'no signed-in account found'}; sign in once in the WorkBuddy desktop app, or run the status command`); return; }
      const result = await runtime.client.chatStream(credential, core.prepareChatBody(JSON.stringify(input)), signal);
      if (!result.ok) {
        // An exhausted account arrives as 429/soft_rate far more often than 402,
        // so the balance gets the last word: a metered account with nothing left
        // is a credit failure, and telling the runtime it is retryable buys five
        // more doomed attempts before the user sees the truth.
        let kind = result.kind;
        let note = "";
        if (kind === "soft_rate" && await creditsExhausted(runtime, credential, input.model)) {
          kind = "hard_credit";
          note = "; this account has no credit left";
        }
        // The vendor's own display message when it sent one — never the raw
        // document, which may describe the account, because this text reaches
        // the transcript.
        const detail = core.extractDisplayErrorMessage(result.message);
        // "check account login, credits and model ID" is the right advice for a
        // billing or auth rejection, and the wrong advice for a rejected request:
        // a `client` failure means the request itself was refused, so pointing
        // at the account sends the reader after a problem they do not have. Say
        // what the vendor said and stop there.
        const advice = kind === 'client' ? '' : '; check account login, credits and model ID';
        fail(res, STATUS[kind] || 502, kind, `WorkBuddy request failed (${kind})${note}${detail === void 0 ? "" : `: ${detail}`}${advice}`); return;
      }
      if (!result.response.body) { fail(res, 502, 'upstream_error', 'WorkBuddy returned no response body'); return; }
      if (input.stream !== true) {
        const completion = await collectCompletion(result.response, input.model);
        if (!res.destroyed) json(res, 200, completion);
      } else {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        await pipeline(Readable.fromWeb(result.response.body), res, { signal });
      }
    } catch {
      if (!res.headersSent && !res.destroyed) fail(res, 502, 'upstream_error', 'WorkBuddy response interrupted or timed out');
      else res.destroy();
    } finally { active.delete(controller); res.off('close', disconnect); }
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  if (autoRefresh) {
    if (!Number.isInteger(refreshIntervalMs) || refreshIntervalMs < 10) { await new Promise(resolve => server.close(resolve)); throw new Error('Invalid refresh interval'); }
    void refreshProducts();
    refreshTimer = setInterval(() => void refreshProducts(), refreshIntervalMs);
    refreshTimer.unref();
  }
  async function closeBridge() {
    if (closing) return;
    closing = true;
    dashboard.clear();
    clearInterval(refreshTimer);
    for (const controller of active) controller.abort();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
  return { port: server.address().port, products, close: closeBridge, isRunning: () => !closing && server.listening };
}
module.exports = { startBridge, createRuntime, bearerMatches, collectCompletion, modelRows };
