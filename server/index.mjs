import { observer } from './telemetry.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute } from 'node:path';
import { auditPrompt, comparisonPrompt } from './prompt.mjs';
import { captureVerdict, originalVerdict } from './verdict.mjs';
import { auditPolicy } from './policy.mjs';

const CONFIG = 'configuration';
const PREFIX = 'audit:v2:';
const LEGACY_PREFIX = 'audit:';
const TERMINAL = new Set(['succeeded', 'failed', 'interrupted', 'cancelled']);
const JOB_STATUSES = new Set(['queued', 'running', ...TERMINAL]);
const nonblank = v => typeof v === 'string' && v.trim().length > 0;
const now = () => new Date().toISOString();
const response = (status, body) => ({ status, body, headers: { 'cache-control': 'no-store' } });
const ok = (status, data) => response(status, { ok: true, ...data });
class RouteError extends Error { constructor(status, code) { super(code); this.status = status; } }
function safeCode(error, fallback) {
  const code = error?.code ?? error?.message;
  return typeof code === 'string' && /^[a-z][a-z0-9_]{1,100}$/.test(code) ? code : fallback;
}
async function call(operation, fallback) {
  try { return await operation(); } catch (e) { throw new RouteError(503, safeCode(e, fallback)); }
}
function shape(value, allowed, error) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) {
    throw new RouteError(400, error);
  }
}
function authorize(request, mutation) {
  const { enabled, authenticated } = request.auth ?? {};
  if (!((enabled === false && authenticated === false) || (enabled === true && authenticated === true))) {
    throw new RouteError(401, 'operator_authentication_required');
  }
  if (!mutation) return;
  const { host, origin, 'sec-fetch-site': site } = request.headers ?? {};
  if (origin !== undefined) {
    try {
      const parsed = new URL(origin);
      if (parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol) || !host
        || /[\s,/@?#\\]/.test(host) || parsed.host !== new URL(`${parsed.protocol}//${host}`).host
        || (site !== undefined && site !== 'same-origin')) throw Error();
    } catch { throw new RouteError(403, 'browser_origin_not_allowed'); }
  }
  const type = request.headers?.['content-type'];
  if (type !== undefined && (typeof type !== 'string' || type.split(';')[0].trim().toLowerCase() !== 'application/json')) {
    throw new RouteError(415, 'application_json_required');
  }
}
function projectInput(p) {
  const error = 'invalid_configuration';
  shape(p, ['id', 'name', 'description', 'requirements', 'repositories', 'contractSources', 'targets', 'targetRoot', 'executionHostId', 'runners', 'auditMode'], error);
  if (![p.id, p.name, p.targetRoot, p.executionHostId].every(nonblank) || !isAbsolute(p.targetRoot)
    || !Array.isArray(p.runners) || !p.runners.length) throw new RouteError(400, error);
  const out = { ...p, auditMode: p.auditMode ?? 'engineer' };
  if (p.auditMode !== undefined && !['engineer', 'strict'].includes(p.auditMode)) throw new RouteError(400, error);
  for (const name of ['description', 'requirements']) {
    if (out[name] === undefined) out[name] = '';
    if (typeof out[name] !== 'string') throw new RouteError(400, error);
  }
  for (const name of ['repositories', 'contractSources', 'targets']) {
    if (out[name] === undefined) out[name] = [];
    if (!Array.isArray(out[name]) || out[name].some(x => typeof x !== 'string')) throw new RouteError(400, error);
  }
  out.runners = p.runners.map(r => {
    shape(r, ['id', 'name', 'harness', 'connectionId', 'model', 'reasoningEffort'], error);
    if (![r.id, r.harness, r.connectionId, r.model].every(nonblank) || (r.name !== undefined && typeof r.name !== 'string')
      || (r.reasoningEffort !== undefined && r.reasoningEffort !== null && (!nonblank(r.reasoningEffort) || r.reasoningEffort.length > 100))) {
      throw new RouteError(400, error);
    }
    return { ...r, name: r.name ?? '', reasoningEffort: r.reasoningEffort ?? null };
  });
  if (new Set(out.runners.map(r => r.id)).size !== out.runners.length) throw new RouteError(400, error);
  return out;
}
function inputAudit(body) {
  shape(body, ['requestId', 'projectId', 'subject', 'objective', 'references', 'snapshot'], 'invalid_audit_request');
  const input = { requestId: body.requestId, projectId: body.projectId, subject: body.subject,
    objective: body.objective, references: body.references ?? '',
    ...(body.snapshot === undefined ? {} : { snapshot: body.snapshot }) };
  if (![input.requestId, input.projectId, input.subject, input.objective].every(nonblank)
    || typeof input.references !== 'string' || (input.snapshot !== undefined && typeof input.snapshot !== 'string')) throw new RouteError(400, 'invalid_audit_request');
  return input;
}
function requester(caller) {
  if (!nonblank(caller?.agentId)) throw new RouteError(401, 'trusted_caller_required');
  return { type: 'agent', agentId: caller.agentId,
    ...(nonblank(caller.sessionId) ? { sessionId: caller.sessionId } : {}),
    ...(nonblank(caller.runId) ? { runId: caller.runId } : {}) };
}
// Agent tools expose only the calling agent's records; the operator Archive
// remains the complete, independent record (including manual/legacy audits).
function auditVisible(a, agentId) {
  return agentId === null || (!a.legacy && a.requester?.type === 'agent' && a.requester.agentId === agentId);
}
function runVerdict(a, r, original = false) {
  if (a.verdictVersion !== 1 || !TERMINAL.has(r.status)) return { verdict: null };
  if (r.status !== 'succeeded') return { verdict: 'inconclusive', verdictReason: 'runner_did_not_complete' };
  const report = r.report ?? '';
  const verdict = original ? originalVerdict(report) : captureVerdict(report);
  if (!verdict) return { verdict: 'inconclusive', verdictReason: 'runner_verdict_missing_or_invalid' };
  return { verdict };
}
function auditVerdict(a) {
  if (a.verdictVersion !== 1 || !a.runs.every(r => TERMINAL.has(r.status))) return null;
  const verdicts = new Set(a.runs.map(r => runVerdict(a, r).verdict));
  if (verdicts.has('pass') && verdicts.has('fail')) return 'split';
  if (verdicts.has('fail')) return 'fail';
  if (verdicts.size === 1 && verdicts.has('pass')) return 'pass';
  return 'inconclusive';
}
function auditFinal(a) { return ['completed','partial','failed','cancelled','interrupted'].includes(a.status) && (!a.runs.some(r => !TERMINAL.has(r.status))) && (a.runs.length < 2 || !['pending','running'].includes(a.comparison.status)); }
function policyFor(a) { return auditPolicy(a, auditVerdict(a), auditFinal(a)); }
function notification(a) {
  return a.followThroughId ? { notificationStatus: a.followThroughCompleted ? 'completed' : 'pending' } : {};
}
function publicAudit(a, operatorAccess = false) {
  if (a.legacy) return a;
  const { threadEvidence, callingThreadEvidenceRef, callingThreadAssignments, cancellationRequested, wakeRequested, waitRequested, followThroughId, followThroughResult, followThroughCompleted, ...rest } = a;
  const runs = a.runs.map(r => {
    const { submissionAttempted, ...publicRun } = r;
    return { ...publicRun, ...runVerdict(a, r) };
  });
  const { captureVersion, ...comparison } = a.comparison;
  if (comparison.report && a.verdictVersion === 1 && captureVersion !== 2
    && a.runs.some(r => !isDeepStrictEqual(runVerdict(a, r), runVerdict(a, r, true)))) {
    comparison.verdictInputsOutdated = true;
  }
  const policy = policyFor(a);
  return { ...rest, ...notification(a), verdict: auditVerdict(a), runs, comparison, ...(policy ? { policy,
    canRecordException: operatorAccess && policy.mode === 'strict' && policy.state === 'blocked' && nonblank(a.snapshot),
    canRecordDecision: operatorAccess && auditFinal(a) } : {}) };
}
function legacyRecord(a) {
  return { ...a, legacy: true, projectId: null, projectName: 'Legacy audit',
    historyWarnings: a.historyWarnings ?? [], reportComplete: a.reportComplete ?? false };
}
function summary(a) {
  if (a.legacy) return { id: a.id, projectId: null, projectName: a.projectName, subject: a.subject,
    status: a.status, createdAt: a.createdAt, updatedAt: a.updatedAt, runnerCount: 1,
    completedRunnerCount: a.report ? 1 : 0, error: a.error ?? null, legacy: true,
    report: a.report ?? null, historyWarnings: a.historyWarnings, reportComplete: a.reportComplete, agentId: a.agentId };
  return { id: a.id, projectId: a.projectId, projectName: a.projectName, subject: a.subject, status: a.status,
    createdAt: a.createdAt, updatedAt: a.updatedAt, runnerCount: a.runs.length,
    completedRunnerCount: a.runs.filter(r => TERMINAL.has(r.status)).length, error: a.error, verdict: auditVerdict(a), ...notification(a),
    ...(a.snapshot === undefined ? {} : { snapshot: a.snapshot }), ...(policyFor(a) ? { policy: policyFor(a) } : {}) };
}
function eligible(r, project, catalog) {
  const harness = catalog.harnesses?.find(h => h.id === r.harness);
  if (!harness?.available) return 'minion_harness_unavailable';
  const model = harness.connections?.find(c => c.id === r.connectionId)?.models?.find(m => m.id === r.model);
  if (!model) return 'minion_model_unavailable';
  if (r.reasoningEffort !== null && !model.reasoningEfforts?.includes(r.reasoningEffort)) return 'minion_reasoning_effort_unsupported';
  const host = catalog.hosts?.find(h => h.id === project.executionHostId);
  if (!host?.available) return 'minion_host_unavailable';
  if (!host.harnesses?.find(h => h.id === r.harness)?.available) return 'minion_host_harness_unavailable';
  return null;
}
function jobReceipt(reply, expectedId = null) {
  const job = reply?.job;
  if (!nonblank(job?.id) || (expectedId !== null && expectedId !== job.id) || !JOB_STATUSES.has(job.status)
    || (job.error !== null && job.error !== undefined && typeof job.error !== 'string')
    || (job.result !== null && job.result !== undefined && (typeof job.result !== 'object' || Array.isArray(job.result)))
    || (TERMINAL.has(job.status) && job.result !== null && job.result !== undefined
      && (['summary', 'evidence', 'blockers', 'warnings'].some(k => job.result[k] !== undefined
        && (k === 'summary' ? typeof job.result[k] !== 'string'
          : !Array.isArray(job.result[k]) || (k !== 'evidence' && job.result[k].some(x => typeof x !== 'string'))))))) {
    throw new RouteError(503, 'invalid_minion_job_receipt');
  }
  return job;
}
function permanentAdmissionFailure(code) {
  return ['prompt_context_over_budget', 'request_body_too_large', 'mod_minion_selection_unavailable', 'mod_minion_execution_host_unavailable',
    'mod_minion_reasoning_effort_unsupported', 'mod_minion_idempotency_conflict', 'mod_capability_input_invalid'].includes(code);
}
// Preserve existing retry identities, including the separate long-ID namespace.
function reviewerKey(a, r) {
  const legacy = `auditor:${a.id}:${r.id}`;
  return legacy.length <= 256 ? legacy
    : `auditor-v2:${a.id}:${createHash('sha256').update(JSON.stringify(r.id)).digest('hex')}`;
}
function argsFor(a, r, task, key) {
  return { idempotencyKey: key, task, harness: r.harness, connectionId: r.connectionId, model: r.model,
    reasoningEffort: r.reasoningEffort, executionHostId: a.project.executionHostId,
    target: { kind: 'filesystem', root: a.project.targetRoot } };
}
function sortRecords(a, b) { return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id); }
function dateInZone(instant, formatter) {
  const parts = formatter.formatToParts(new Date(instant));
  const part = name => parts.find(x => x.type === name).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}
// JSON serialization preserves lone surrogates rather than UTF-8 replacement identity.
function cursorBinding(projectId, date, timezone, agentId) {
  return createHash('sha256').update(JSON.stringify([projectId, date, timezone, agentId])).digest('hex');
}
function pageInput(query, timezone, agentId) {
  shape(query ?? {}, ['projectId', 'date', 'cursor', 'limit'], 'invalid_audit_query');
  const projectId = query?.projectId ?? '', date = query?.date ?? '', rawLimit = query?.limit ?? 50;
  // Core route query values are strings; tool arguments use JSON integers.
  const limit = typeof rawLimit === 'string' && /^(?:[1-9]\d?|100)$/.test(rawLimit) ? Number(rawLimit) : rawLimit;
  if (typeof projectId !== 'string' || typeof date !== 'string' || (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date)
    || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date))
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RouteError(400, 'invalid_audit_query');
  let after = null;
  if (query?.cursor !== undefined && query.cursor !== '') {
    try {
      if (typeof query.cursor !== 'string' || query.cursor.length > 4096) throw Error();
      const parsed = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
      const bound = parsed?.v === 1
        ? parsed.projectId === projectId && parsed.date === date && parsed.timezone === timezone && (parsed.agentId ?? null) === agentId
        : parsed?.v === 2 && parsed.binding === cursorBinding(projectId, date, timezone, agentId);
      if (bound && parsed.v === 2 && parsed.repair === true && parsed.id === null && parsed.createdAt === null) {
        return { projectId, date, limit, after: null };
      }
      if (!bound || !nonblank(parsed.createdAt) || !nonblank(parsed.id)) throw Error();
      after = parsed;
    } catch { throw new RouteError(400, 'invalid_audit_cursor'); }
  }
  return { projectId, date, limit, after };
}

export async function activate(context) {
  const { api, settings, minions, operator } = context;
  const observe = observer(context.telemetry);
  const locks = new Map(), active = new Set(), retries = new Map();
  let stopped = false;
  function isPending(a) { return !auditFinal(a) || Boolean(a.followThroughId && !a.followThroughCompleted); }
  // Only immutable routing fields. Never serve a summary or grant access from this map.
  const routes = new Map(), failedReads = new Set();
  function remember(name, a) {
    if (!a || typeof a.id !== 'string' || !/^[a-f0-9]{64}$/.test(a.id)
      || ![PREFIX + a.id, LEGACY_PREFIX + a.id].includes(name)
      || typeof a.createdAt !== 'string' || !Number.isFinite(Date.parse(a.createdAt))
      || typeof a.updatedAt !== 'string' || !Number.isFinite(Date.parse(a.updatedAt))) return false;
    const owner = a.projectId && !a.legacy && a.requester?.type === 'agent' ? a.requester.agentId : null;
    routes.set(name, { name, id: a.id, createdAt: a.createdAt, projectId: a.projectId || null, owner });
    failedReads.delete(name);
    return true;
  }
  function updateActive(a, id = a.id) {
    remember(PREFIX + id, a);
    if (isPending(a)) active.add(a.id); else active.delete(a.id);
  }
  // Retry an actual failed reconciliation, never periodically read healthy jobs.
  function retry(id, attempt = 1) {
    if (stopped || retries.has(id)) return;
    const t = setTimeout(async () => {
      retries.delete(id);
      if (stopped) return;
      try { if (await advance(id, null, false)) retry(id, attempt + 1); }
      catch { retry(id, attempt + 1); }
    }, Math.min(30_000, 500 * 2 ** Math.min(attempt, 6)));
    t.unref?.(); retries.set(id, t);
  }
  async function locked(key, fn) {
    const prior = locks.get(key) ?? Promise.resolve();
    const work = prior.catch(() => {}).then(fn);
    const tail = work.catch(() => {});
    locks.set(key, tail);
    try { return await work; } finally { if (locks.get(key) === tail) locks.delete(key); }
  }
  const get = (key, fallback = null) => call(() => observe('resolve', async () => settings.get(key, fallback)), 'auditor_settings_read_failed');
  const set = (key, value) => call(() => observe('persist', async () => settings.set(key, value)), 'auditor_settings_write_failed');
  async function configuration() {
    const saved = await get(CONFIG, { revision: 0, projects: [] });
    if (Array.isArray(saved?.projects) && Number.isSafeInteger(saved.revision)) {
      if (saved.projects.some(p => p.auditMode !== undefined && !['engineer', 'strict'].includes(p.auditMode))) throw new RouteError(503, 'invalid_auditor_configuration');
      return { ...saved, projects: saved.projects.map(p => ({ ...p, auditMode: p.auditMode ?? 'engineer' })) };
    }
    if (saved && Object.hasOwn(saved, 'agentId')) return { revision: saved.revision ?? 0, projects: [], legacy: true };
    throw new RouteError(503, 'invalid_auditor_configuration');
  }
  async function zone() {
    const z = await call(() => observe('resolve', async () => operator.timezone()), 'operator_timezone_unavailable');
    if (!nonblank(z?.timezone)) throw new RouteError(503, 'invalid_operator_timezone');
    try { new Intl.DateTimeFormat('en-US', { timeZone: z.timezone }); } catch { throw new RouteError(503, 'invalid_operator_timezone'); }
    return z.timezone;
  }
  async function catalog(hostIds = []) {
    const ids = [...new Set(hostIds)];
    const hosts = new Map(), errors = new Map();
    let catalog, complete = true;
    // Even an empty configuration needs Core's local/default catalog.
    for (let start = 0; start < Math.max(1, ids.length); start += 100) {
      const executionHostIds = ids.slice(start, start + 100);
      const result = await call(() => observe('resolve', async () => minions.catalog({ executionHostIds })), 'minion_catalog_unavailable');
      if (!Array.isArray(result?.harnesses) || !Array.isArray(result.hosts)) throw new RouteError(503, 'invalid_minion_catalog');
      if (ids.length <= 100) return result;
      catalog ??= { ...result };
      for (const host of result.hosts) hosts.set(host.id, host);
      if (result.discovery) {
        complete &&= result.discovery.complete === true;
        for (const error of result.discovery.errors) errors.set(JSON.stringify(error), error);
        catalog.discovery = { complete, errors: [...errors.values()] };
      }
    }
    return { ...catalog, hosts: [...hosts.values()] };
  }
  async function auditInventory(signal) {
    const names = [], cursors = new Set();
    let cursor = null;
    do {
      signal?.throwIfAborted();
      const page = await call(() => observe('resolve', async () => settings.keys({ prefix: LEGACY_PREFIX, cursor, limit: 100 })), 'auditor_inventory_unavailable');
      if (!Array.isArray(page?.names) || typeof page.hasMore !== 'boolean'
        || page.names.some((n, i) => typeof n !== 'string' || !n.startsWith(LEGACY_PREFIX)
          || (cursor !== null && n <= cursor) || (i > 0 && n <= page.names[i - 1]))
        || (page.hasMore && (!page.names.length || page.nextCursor !== page.names.at(-1)
          || cursors.has(page.nextCursor)))
        || (!page.hasMore && page.nextCursor !== null)) throw new RouteError(503, 'invalid_audit_inventory');
      names.push(...page.names);
      if (!page.hasMore) break;
      cursor = page.nextCursor; cursors.add(cursor);
    } while (true);
    return names;
  }
  async function record(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new RouteError(400, 'invalid_audit_id');
    const a = await get(PREFIX + id) ?? await get(LEGACY_PREFIX + id);
    if (!a) throw new RouteError(404, 'audit_not_found');
    return a.projectId ? a : legacyRecord(a);
  }
  async function save(a) {
    a.updatedAt = now();
    await set(PREFIX + a.id, a);
    updateActive(a);
  }
  async function currentAuditInventory(signal) { return (await auditInventory(signal)).filter(name => name.startsWith(PREFIX)); }
  async function completeFollowThrough(a) {
    if (!a.followThroughId || !context.followThrough?.complete || !auditFinal(a) || a.followThroughCompleted) return;
    // Return a small locator and terminal fields; reports can be arbitrarily
    // large. Do not copy or clip the originals into a background prompt.
    const result = { auditId: a.id, readTool: 'auditor_read', status: a.status,
      verdict: auditVerdict(a), comparisonStatus: a.comparison.status, comparisonError: a.comparison.error ?? null,
      ...(a.snapshot === undefined ? {} : { snapshot: a.snapshot }), ...(policyFor(a) ? { policy: policyFor(a) } : {}) };
    if (!a.followThroughResult) {
      // Bound only a new notification, before freezing it. A historical frozen
      // payload may already have been accepted despite a missing acknowledgement.
      a.followThroughResult = Buffer.byteLength(JSON.stringify(result), 'utf8') > 64000
        ? { auditId: a.id, readTool: 'auditor_read', status: a.status, verdict: auditVerdict(a) } : result;
      await save(a);
    }
    try { await observe('deliver', async () => context.followThrough.complete({ id: a.followThroughId, result: a.followThroughResult })); }
    catch { return true; } // Delivery retries must not hide durable reports or abort activation.
    a.followThroughCompleted = true; await save(a);
  }
  function applyRun(a, r, job) {
    r.jobId = job.id; r.status = job.status; r.updatedAt = now();
    if (TERMINAL.has(job.status)) {
      r.report = typeof job.result?.summary === 'string' ? job.result.summary : null;
      r.evidence = job.result?.evidence ?? []; r.blockers = job.result?.blockers ?? []; r.warnings = job.result?.warnings ?? [];
      r.error = job.error ?? (job.status === 'succeeded' && r.report === null ? 'minion_result_summary_missing' : null);
    } else r.error = null;
  }
  async function submitRun(a, r) {
    if (r.jobId || TERMINAL.has(r.status)) return;
    // Never replay an uncertain pre-cutover submission under different task bytes.
    if (r.submissionAttempted && a.evidencePolicyVersion !== 3) {
      r.status = 'interrupted'; r.error = 'prior_submission_unconfirmed'; await save(a); return;
    }
    const task = auditPrompt(a, r);
    if (!r.submissionAttempted) { r.submissionAttempted = true; await save(a); }
    try {
      const args = argsFor(a, r, task, reviewerKey(a, r));
      const result = await call(() => observe('dispatch', async () => minions.submit(args)), 'minion_submit_failed');
      applyRun(a, r, jobReceipt(result)); await save(a);
    } catch (e) {
      r.error = safeCode(e, 'minion_submit_failed');
      if (permanentAdmissionFailure(r.error)) r.status = 'failed';
      await save(a);
    }
  }
  async function compare(a) {
    if (a.comparison.status === 'running' && a.comparison.jobId) {
      try {
        const job = jobReceipt(await call(() => observe('sync', async () => minions.read(a.comparison.jobId)), 'comparison_read_failed'), a.comparison.jobId);
        if (TERMINAL.has(job.status)) await compareReceipt(a, job);
        else if (a.comparison.error !== null) { a.comparison.error = null; await save(a); }
      } catch (e) { a.comparison.error = safeCode(e, 'comparison_read_failed'); await save(a); }
      return;
    }
    if (a.comparison.status !== 'pending' && a.comparison.status !== 'running') return;
    const reports = a.runs.filter(r => typeof r.report === 'string');
    const runner = a.runs.find(r => r.status === 'succeeded');
    if (reports.length < 2 || !runner) {
      a.comparison.status = 'unavailable'; a.comparison.error = 'insufficient_original_reports'; await save(a); return;
    }
    // A comparison whose admission was uncertain must replay with precisely
    // its old inputs. Fresh comparisons use the repaired verdict projection.
    const captureVersion = a.comparison.status === 'pending' ? 2 : a.comparison.captureVersion;
    const original = a.verdictVersion === 1 && captureVersion !== 2;
    const task = comparisonPrompt(a.verdictVersion === 1 ? { ...a, runs: a.runs.map(r => ({ ...r, ...runVerdict(a, r, original) })) } : a, reports, runner);
    a.comparison.status = 'running'; a.comparison.runnerId = runner.id;
    if (captureVersion === 2) a.comparison.captureVersion = captureVersion;
    await save(a);
    try {
      const receipt = jobReceipt(await call(() => observe('dispatch', async () => minions.submit(argsFor(a, runner, task, `auditor-comparison:${a.id}`))), 'comparison_submit_failed'));
      a.comparison.jobId = receipt.id; a.comparison.error = null; await save(a);
      // The submit receipt itself may already be terminal; do not require an additional read.
      if (TERMINAL.has(receipt.status)) await compareReceipt(a, receipt);
    } catch (e) {
      a.comparison.error = safeCode(e, 'comparison_submit_failed');
      if (permanentAdmissionFailure(a.comparison.error)) a.comparison.status = 'failed';
      await save(a);
    }
  }
  async function compareReceipt(a, job) {
    a.comparison.status = job.status === 'succeeded' && typeof job.result?.summary === 'string' ? 'completed' : 'failed';
    a.comparison.report = job.result?.summary ?? null;
    a.comparison.error = job.error ?? (a.comparison.status === 'failed' ? 'comparison_failed' : null);
    await save(a);
  }
  async function cancelWork(a) {
    for (const r of a.runs) {
      if (TERMINAL.has(r.status)) continue;
      if (!r.jobId && !r.submissionAttempted) { r.status = 'cancelled'; r.error = 'cancelled_before_submission'; await save(a); continue; }
      if (!r.jobId) await submitRun(a, r); // Recover a possibly accepted but unacknowledged receipt with the SAME key.
      if (!r.jobId) continue;
      try {
        const job = jobReceipt(await call(() => observe('dispatch', async () => minions.cancel(r.jobId)), 'minion_cancel_failed'), r.jobId);
        applyRun(a, r, job); await save(a);
      } catch (e) { r.error = safeCode(e, 'minion_cancel_failed'); await save(a); }
    }
    if (a.comparison.status === 'running') {
      if (!a.comparison.jobId) {
        // An uncertain comparison submission must be resolved before cancellation.
        await compare(a);
      }
      if (a.comparison.jobId && a.comparison.status === 'running') {
        try {
          const job = jobReceipt(await call(() => observe('dispatch', async () => minions.cancel(a.comparison.jobId)), 'comparison_cancel_failed'), a.comparison.jobId);
          if (TERMINAL.has(job.status)) await compareReceipt(a, job);
        } catch (e) { a.comparison.error = safeCode(e, 'comparison_cancel_failed'); await save(a); }
      }
    } else if (a.comparison.status === 'pending') { a.comparison.status = 'unavailable'; a.comparison.error = 'audit_cancelled'; await save(a); }
  }
  function finishStatus(a) {
    if (a.cancellationRequested && a.runs.some(r => !TERMINAL.has(r.status))) { a.status = 'cancelled'; return; }
    if (a.runs.some(r => !TERMINAL.has(r.status))) { a.status = a.runs.some(r => r.status !== 'preparing') ? 'running' : 'preparing'; return; }
    if (a.cancellationRequested && a.runs.some(r => r.status === 'cancelled')) { a.status = 'cancelled'; return; }
    const successes = a.runs.filter(r => r.status === 'succeeded').length;
    a.status = successes === a.runs.length ? 'completed' : successes ? 'partial'
      : a.runs.every(r => r.status === 'cancelled') ? 'cancelled'
        : a.runs.every(r => r.status === 'interrupted') ? 'interrupted' : 'failed';
  }
  async function reconcile(a) {
    if (a.cancellationRequested) {
      await cancelWork(a);
      const previousStatus = a.status;
      finishStatus(a);
      if (a.status !== previousStatus) await save(a);
      return a;
    }
    // Submit admissions without waiting for investigations; one failed submission does not suppress a peer.
    for (const r of a.runs) if (r.status === 'preparing') await submitRun(a, r);
    for (const r of a.runs) if (r.jobId && !TERMINAL.has(r.status)) {
      try {
        const job = jobReceipt(await call(() => observe('sync', async () => minions.read(r.jobId)), 'minion_read_failed'), r.jobId);
        if (job.status !== r.status || r.error !== null) { applyRun(a, r, job); await save(a); }
      } catch (e) { r.error = safeCode(e, 'minion_read_failed'); await save(a); }
    }
    const previousStatus = a.status;
    finishStatus(a);
    if (a.status !== previousStatus) await save(a);
    if (a.runs.every(r => TERMINAL.has(r.status)) && a.runs.length > 1) await compare(a);
    return a;
  }
  async function list(query = {}, signal, agentId = null) {
    const timezone = await zone();
    const { projectId, date, limit, after } = pageInput(query, timezone, agentId);
    const names = await auditInventory(signal);
    const binding = cursorBinding(projectId, date, timezone, agentId);
    const encode = fields => Buffer.from(JSON.stringify({ v: 2, binding, ...fields })).toString('base64url');
    const present = new Set(names);
    for (const map of [routes, failedReads]) for (const key of map.keys()) if (!present.has(key)) map.delete(key);
    const fresh = new Map();
    async function load(keys) {
      for (let i = 0; i < keys.length; i += 8) {
        signal?.throwIfAborted();
        const batch = keys.slice(i, i + 8);
        const results = await Promise.allSettled(batch.map(name => get(name)));
        signal?.throwIfAborted();
        for (const [j, read] of results.entries()) {
          const name = batch[j];
          if (read.status === 'rejected' || read.value == null) {
            routes.delete(name);
            failedReads.delete(name); // rotate failures behind other retry candidates
            failedReads.add(name);
          } else {
            if (!remember(name, read.value)) throw new RouteError(503, 'invalid_audit_inventory');
            fresh.set(name, read.value.projectId ? read.value : legacyRecord(read.value));
          }
        }
      }
    }
    // Four batches per request to index legacy/new keys or repair missed startup reads.
    // Finish discovery before moving the chronological boundary, even for sparse filters.
    const unseen = names.filter(name => !routes.has(name) && !failedReads.has(name));
    const repair = unseen.slice(0, 32);
    for (const name of failedReads) {
      if (repair.length === 32) break;
      if (present.has(name)) repair.push(name);
    }
    await load(repair);
    const continuation = () => encode({ repair: true, step: randomUUID(), createdAt: after?.createdAt ?? null, id: after?.id ?? null });
    if (unseen.length > repair.length) return { inventoryIncomplete: names.some(name => failedReads.has(name)),
      indexing: true, audits: [], hasMore: true, nextCursor: continuation(), timezone };

    const formatter = date && new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const matches = a => (!projectId || a.projectId === projectId) && (!date || dateInZone(a.createdAt, formatter) === date)
      && (!after || sortRecords(a, after) > 0);
    const candidates = names.map(name => routes.get(name)).filter(a => a && (agentId === null || a.owner === agentId) && matches(a)).sort(sortRecords);
    let incomplete = names.some(name => !routes.has(name));
    const audits = [];
    let offset = 0;
    // At most one extra batch of candidates if reads fail or routing changes mid-page.
    while (offset < Math.min(candidates.length, limit + 8) && audits.length < limit) {
      const chunk = candidates.slice(offset, Math.min(offset + limit - audits.length, limit + 8));
      offset += chunk.length;
      await load(chunk.map(row => row.name).filter(name => !fresh.has(name)));
      for (const row of chunk) {
        const a = fresh.get(row.name);
        if (!a || !auditVisible(a, agentId) || !matches(a) || sortRecords(a, row) !== 0) {
          incomplete = true;
          continue;
        }
        audits.push(summary(a));
      }
    }
    const hasMore = offset < candidates.length, last = audits.at(-1);
    return { inventoryIncomplete: incomplete, audits, hasMore, timezone,
      nextCursor: !hasMore ? null : last ? encode({ createdAt: last.createdAt, id: last.id }) : continuation() };
  }
  async function submit(input, identity, signal, { wake = false, register = null } = {}) {
    const owner = identity.type === 'agent' ? [identity.type, identity.agentId, identity.sessionId ?? ''] : ['operator'];
    const id = createHash('sha256').update(JSON.stringify([owner, input.requestId])).digest('hex');
    return locked(id, async () => {
      signal?.throwIfAborted();
      let a = await get(PREFIX + id);
      if (a) {
        const prior = Object.fromEntries(['requestId', 'projectId', 'subject', 'objective', 'references',
          ...(a.snapshot === undefined ? [] : ['snapshot'])].map(k => [k, a[k]]));
        const wasWake = a.wakeRequested ?? Boolean(a.followThroughId && !a.waitRequested);
        if (!isDeepStrictEqual(prior, input) || wasWake !== wake) throw new RouteError(409, 'audit_request_conflict');
        await continueAudit(a); return a;
      }
      if (wake && !register) throw new RouteError(503, 'audit_wake_unavailable');
      const config = await configuration();
      const project = config.projects.find(p => p.id === input.projectId);
      if (!project) throw new RouteError(404, 'project_not_found');
      if (project.auditMode === 'strict' && !nonblank(input.snapshot)) throw new RouteError(400, 'strict_snapshot_required');
      const cat = await catalog([project.executionHostId]);
      const createdAt = now();
      a = { id, ...input, projectName: project.name, project: structuredClone(project), createdAt, updatedAt: createdAt,
        status: 'preparing', requester: identity, cancellationRequested: false, error: null, verdictVersion: 1, reportDeliveryVersion: 1,
        policyVersion: 1, evidencePolicyVersion: 3, decisions: [], exception: null,
        runs: project.runners.map(r => ({ id: r.id, name: r.name, harness: r.harness, connectionId: r.connectionId,
          model: r.model, reasoningEffort: r.reasoningEffort ?? null, jobId: null, status: 'preparing', report: null,
          evidence: [], blockers: [], warnings: [], error: null, createdAt, updatedAt: createdAt, submissionAttempted: false })),
        comparison: { status: project.runners.length === 1 ? 'not_applicable' : 'pending', report: null, error: null, jobId: null, runnerId: null } };
      for (const r of a.runs) {
        const reason = eligible(r, project, cat);
        if (reason) { r.status = 'failed'; r.error = reason; }
      }
      // Register before work can finish, in the same per-audit critical section
      // used by event handling and idempotent replay. Never replace a return.
      if (register) {
        const registration = await call(() => observe('schedule', async () => register({ key: `auditor:${id}`, ...(!wake ? { wait: true } : {}) })), 'follow_through_registration_failed');
        if (!nonblank(registration?.id)) throw new RouteError(503, 'invalid_follow_through_registration');
        a.wakeRequested = wake;
        a.waitRequested = !wake;
        a.followThroughId = registration.id;
      }
      signal?.throwIfAborted(); await save(a);
      await continueAudit(a); return a;
    });
  }
  async function read(id, signal, agentId = null, recorded = false) {
    return locked(id, async () => {
      signal?.throwIfAborted();
      const a = await record(id);
      if (!auditVisible(a, agentId)) throw new RouteError(404, 'audit_not_found');
      if (a.legacy) return a;
      // Reference opens only project saved state, even if a comparison is due.
      if (!recorded) await continueAudit(a);
      return publicAudit(a, agentId === null);
    });
  }
  async function cancel(id, signal, agentId = null) {
    return locked(id, async () => {
      signal?.throwIfAborted();
      const a = await record(id);
      if (!auditVisible(a, agentId)) throw new RouteError(404, 'audit_not_found');
      if (a.legacy) throw new RouteError(409, 'legacy_audit_read_only');
      const ongoing = a.runs.some(r => !TERMINAL.has(r.status)) || ['running', 'pending'].includes(a.comparison.status) && a.runs.length > 1;
      const newlyRequested = ongoing && !a.cancellationRequested;
      if (newlyRequested) { a.cancellationRequested = true; await save(a); }
      if (a.cancellationRequested) await continueAudit(a);
      return { audit: publicAudit(a, agentId === null), cancellationRequested: newlyRequested };
    });
  }
  async function decide(body, who, signal) {
    shape(body, ['id', 'requestId', 'action', 'rationale'], 'invalid_decision_request');
    if (!nonblank(body.requestId) || !nonblank(body.rationale) || !['correct', 'reaudit', 'proceed'].includes(body.action)) throw new RouteError(400, 'invalid_decision_request');
    return locked(body.id, async () => {
      signal?.throwIfAborted();
      const a = await record(body.id);
      if (!auditVisible(a, who.type === 'operator' ? null : who.agentId)) throw new RouteError(404, 'audit_not_found');
      if (a.legacy || a.policyVersion !== 1) throw new RouteError(409, 'historical_audit_read_only');
      const previous = a.decisions.find(d => (d.requester?.type ?? 'agent') === who.type
        && (who.type === 'operator' || d.agentId === who.agentId) && d.requestId === body.requestId);
      if (previous) {
        if (previous.action !== body.action || previous.rationale !== body.rationale) throw new RouteError(409, 'audit_decision_conflict');
        return publicAudit(a, who.type === 'operator');
      }
      await continueAudit(a);
      if (!auditFinal(a)) throw new RouteError(409, 'audit_not_terminal');
      if (body.action === 'proceed' && !policyFor(a).mayProceed) throw new RouteError(409, 'strict_audit_blocked');
      a.decisions.push({ requestId: body.requestId, action: body.action, rationale: body.rationale,
        requester: who, ...(who.type === 'agent' ? { agentId: who.agentId } : {}), createdAt: now(), ...(a.snapshot === undefined ? {} : { snapshot: a.snapshot }) });
      signal?.throwIfAborted(); await save(a);
      return publicAudit(a, who.type === 'operator');
    });
  }
  async function exception(body, signal) {
    shape(body, ['id', 'reason'], 'invalid_exception_request');
    if (!nonblank(body.reason)) throw new RouteError(400, 'invalid_exception_request');
    return locked(body.id, async () => {
      signal?.throwIfAborted();
      const a = await record(body.id);
      if (a.legacy || a.policyVersion !== 1) throw new RouteError(409, 'historical_audit_read_only');
      if (a.exception) {
        if (a.exception.reason !== body.reason) throw new RouteError(409, 'audit_exception_conflict');
        return publicAudit(a, true);
      }
      await continueAudit(a);
      if (!auditFinal(a)) throw new RouteError(409, 'audit_not_terminal');
      if (policyFor(a).state !== 'blocked' || !nonblank(a.snapshot)) throw new RouteError(409, 'audit_exception_not_applicable');
      a.exception = { auditId: a.id, snapshot: a.snapshot, reason: body.reason, createdAt: now(),
        requester: { type: 'operator' }, verdict: auditVerdict(a) };
      signal?.throwIfAborted(); await save(a);
      return publicAudit(a, true);
    });
  }
  function route(method, path, fn) {
    api[method](path, async (request, { signal } = {}) => {
      try { authorize(request, method !== 'get'); signal?.throwIfAborted(); return await fn(request, signal); }
      catch (e) { return response(e instanceof RouteError ? e.status : 503,
        { ok: false, error: e instanceof RouteError ? e.message : 'auditor_unavailable' }); }
    });
  }
  async function configEnvelope(extraHost = []) {
    const c = await configuration();
    return { configuration: c, catalog: await catalog([...c.projects.map(p => p.executionHostId), ...extraHost]), timezone: await zone() };
  }
  route('get', '/configuration', async ({ query }) => {
    shape(query ?? {}, ['executionHostId'], 'invalid_configuration_query');
    if (query?.executionHostId !== undefined && !nonblank(query.executionHostId)) throw new RouteError(400, 'invalid_configuration_query');
    return ok(200, await configEnvelope(query?.executionHostId ? [query.executionHostId] : []));
  });
  route('put', '/configuration', async ({ body }, signal) => locked(CONFIG, async () => {
    shape(body, ['revision', 'projects'], 'invalid_configuration');
    if (!Number.isSafeInteger(body.revision) || body.revision < 0 || !Array.isArray(body.projects)) throw new RouteError(400, 'invalid_configuration');
    const projects = body.projects.map(projectInput);
    if (new Set(projects.map(p => p.id)).size !== projects.length) throw new RouteError(400, 'invalid_configuration');
    const previous = await configuration();
    if (previous.revision !== body.revision) throw new RouteError(409, 'configuration_conflict');
    // Older clients do not know this optional field. Omission on an existing
    // project preserves its saved policy; only an explicit choice changes it.
    for (const [i, project] of projects.entries()) if (body.projects[i].auditMode === undefined) {
      project.auditMode = previous.projects.find(p => p.id === project.id)?.auditMode ?? 'engineer';
    }
    const cat = await catalog(projects.map(p => p.executionHostId));
    for (const p of projects) for (const r of p.runners) {
      const harness = cat.harnesses.find(h => h.id === r.harness);
      if (!harness) throw new RouteError(400, 'invalid_configuration');
      const model = harness.connections?.find(c => c.id === r.connectionId)?.models?.find(m => m.id === r.model);
      if (model && r.reasoningEffort !== null && !model.reasoningEfforts?.includes(r.reasoningEffort)) throw new RouteError(400, 'invalid_reasoning_effort');
    }
    const next = { revision: previous.revision + 1, projects: structuredClone(projects),
      ...(previous.legacyConfiguration ? { legacyConfiguration: previous.legacyConfiguration }
        : previous.legacy ? { legacyConfiguration: await get(CONFIG) } : {}) };
    signal?.throwIfAborted(); await set(CONFIG, next);
    return ok(200, { configuration: next, catalog: cat, timezone: await zone() });
  }));
  route('post', '/audits', async ({ body }, signal) => ok(202, { audit: publicAudit(await submit(inputAudit(body), { type: 'operator' }, signal), true) }));
  route('get', '/audits', async ({ query }, signal) => ok(200, await list(query, signal)));
  route('get', '/audit', async ({ query }, signal) => {
    shape(query ?? {}, ['id', 'recorded'], 'invalid_audit_query');
    if (query?.recorded !== undefined && query.recorded !== '1') throw new RouteError(400, 'invalid_audit_query');
    return ok(200, { audit: await read(query?.id, signal, null, query?.recorded === '1'), timezone: await zone() });
  });
  route('post', '/cancel', async ({ body }, signal) => { shape(body, ['id'], 'invalid_cancel_request'); return ok(200, await cancel(body.id, signal)); });

  route('post', '/decision', async ({ body }, signal) => ok(200, { audit: await decide(body, { type: 'operator' }, signal) }));
  route('post', '/exception', async ({ body }, signal) => ok(200, { audit: await exception(body, signal) }));

  const specs = [
    ['auditor_projects', { type: 'object', properties: {}, additionalProperties: false }, async body => {
      shape(body, [], 'invalid_tool_arguments');
      const c = await configuration(), cat = await catalog(c.projects.map(p => p.executionHostId));
      return { projects: c.projects.map(p => ({ id: p.id, name: p.name, auditMode: p.auditMode, runners: p.runners.map(r => ({
        id: r.id, harness: r.harness, eligible: eligible(r, p, cat) === null, error: eligible(r, p, cat) })) })) };
    }],
    ['auditor_submit', { type: 'object', required: ['requestId', 'projectId', 'subject', 'objective'], properties: {
      requestId: { type: 'string' }, projectId: { type: 'string' }, subject: { type: 'string' },
      objective: { type: 'string' }, references: { type: 'string' }, snapshot: { type: 'string', description: 'Exact immutable snapshot or inspection reference. Required by Strict projects; a PASS covers only this snapshot, not later changes.' }, wake: { type: 'boolean',
        description: 'True for a standalone audit report the operator requested. Default false: a returned waitReceiptId can be used with native mod_wait when continued work depends on the result.' } }, additionalProperties: false },
    async (body, who, signal, caller) => {
      shape(body, ['requestId', 'projectId', 'subject', 'objective', 'references', 'snapshot', 'wake'], 'invalid_audit_request');
      const { wake = false, ...auditInput } = body;
      if (typeof wake !== 'boolean') throw new RouteError(400, 'invalid_audit_request');
      const register = caller.followThroughOrigin && context.followThrough?.register
        ? request => context.followThrough.register(request) : null;
      const result = await submit(inputAudit(auditInput), who, signal, { wake, register });
      const waitReceiptId = result.waitRequested && register && result.requester.runId === who.runId ? result.followThroughId : null;
      return { audit: publicAudit(result), ...(!wake ? (waitReceiptId ? { waitReceiptId } : { waitUnavailable: 'audit_wait_source_unavailable' }) : {}) };
    }],
    ['auditor_read', { type: 'object', required: ['id'], properties: { id: { type: 'string' },
      recorded: { type: 'boolean', description: 'True for references: read saved state without reconciliation or dispatch.' } }, additionalProperties: false },
    async (body, who, signal) => {
      shape(body, ['id', 'recorded'], 'invalid_audit_query');
      if (body.recorded !== undefined && typeof body.recorded !== 'boolean') throw new RouteError(400, 'invalid_audit_query');
      return { audit: await read(body.id, signal, who.agentId, body.recorded) };
    }],
    ['auditor_list', { type: 'object', properties: { projectId: { type: 'string' }, date: { type: 'string' },
      cursor: { type: 'string' }, limit: { type: 'integer' } }, additionalProperties: false },
    (body, who, signal) => list(body, signal, who.agentId)],
    ['auditor_cancel', { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
    (body, who, signal) => { shape(body, ['id'], 'invalid_cancel_request'); return cancel(body.id, signal, who.agentId); }],
    ['auditor_decide', { type: 'object', required: ['id', 'requestId', 'action', 'rationale'], properties: {
      id: { type: 'string' }, requestId: { type: 'string' }, action: { type: 'string', enum: ['correct', 'reaudit', 'proceed'] },
      rationale: { type: 'string' } }, additionalProperties: false },
    (body, who, signal) => decide(body, who, signal).then(audit => ({ audit }))],
  ];
  for (const [name, inputSchema, handler] of specs) context.tools?.register({ name, description: name === 'auditor_submit'
      ? 'Dispatch independent auditors when an inspection is requested or useful. Reports and verdicts are evidence for the agent to evaluate under the operator’s requirements. Project policy is frozen at submission: Engineer is advisory (record decisions and rationale with auditor_decide); Strict requires a subsequent PASS on the exact corrected snapshot before proceeding after a non-PASS, unless the operator records an exception. Strict does not require audits for every task and does not restrict Core tools. With wake omitted, the returned waitReceiptId supports mod_wait when continued work needs the result; save the original scope and next decision. Set wake:true for a standalone audit report the operator asked for. Result delivery does not choose review or release policy.'
      : name === 'auditor_read' ? 'Read an owned audit. For [mod:burrow-auditor:audit:id] references use {id, recorded:true}. Ordinary reads reconcile work and may start a comparison.'
      : name === 'auditor_list' ? 'List your audits in live chronological pages. Follow nextCursor while hasMore even on empty indexing pages. If inventoryIncomplete, refresh from the start after storage recovers.'
      : name === 'auditor_decide' ? 'Record the engineer’s action and rationale on an owned terminal audit. Engineer findings are advisory; proceeding on blocked Strict work is rejected. Only the operator can authorize an exception through the operator interface. This is a decision record, not a tool or release permission.'
        : `Burrow Auditor: ${name.replaceAll('_', ' ')}`,
    inputSchema, availability: 'mod-authorized', async handler(args, caller) {
      try {
        const who = requester(caller), signal = caller.signal;
        signal?.throwIfAborted();
        return { ok: true, ...await handler(args, who, signal, caller) };
      }
      catch (e) { return { ok: false, error: e instanceof RouteError ? e.message : 'auditor_unavailable' }; }
    } });
  async function advance(id, jobId, scheduleRetry = true, onReadFailure) {
    return locked(id, async () => {
      let a;
      try { a = await get(PREFIX + id); }
      catch (error) {
        if (!onReadFailure) throw error;
        onReadFailure(PREFIX + id);
        return false;
      }
      if (!a) { active.delete(id); return false; }
      updateActive(a, id);
      if (!isPending(a)) return false;
      if (jobId !== null && !a.runs.some(r => r.jobId === jobId || (r.submissionAttempted && !r.jobId))
        && !(a.comparison.jobId === jobId || (a.comparison.status === 'running' && !a.comparison.jobId))) return false;
      return continueAudit(a, scheduleRetry);
    });
  }
  async function continueAudit(a, scheduleRetry = true) {
    let deliveryPending;
    try { await reconcile(a); deliveryPending = await completeFollowThrough(a); }
    catch (error) { if (scheduleRetry) retry(a.id); throw error; }
    const failedOperation = Boolean(deliveryPending) || a.runs.some(r => !TERMINAL.has(r.status) && r.error)
      || (a.comparison.status === 'running' && a.comparison.error);
    if (failedOperation && scheduleRetry) retry(a.id);
    return failedOperation;
  }
  const onCompletion = async ({ jobId }) => {
    if (stopped) return;
    if (jobId === null) {
      for (const name of await currentAuditInventory()) await advance(name.slice(PREFIX.length), null);
    } else {
      const results = await Promise.allSettled([...active].map(id => advance(id, jobId)));
      const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
      if (errors.length) throw new AggregateError(errors, 'audit_event_reconcile_failed');
    }
  };
  if (!minions.onCompleted) throw new RouteError(503, 'minion_completion_feed_unavailable');
  minions.onCompleted(onCompletion);
  for (const name of await currentAuditInventory()) {
    await advance(name.slice(PREFIX.length), null, true, key => {
      context.logger.warn('Auditor startup reconciliation incomplete', { key, reason: 'auditor_settings_read_failed' });
    });
  }
  return async () => { stopped = true; for (const t of retries.values()) clearTimeout(t); await Promise.all([...locks.values()]); };
}
