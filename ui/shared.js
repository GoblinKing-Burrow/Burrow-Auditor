// Supplied project fields, reports and execution evidence are untrusted text.
export function view(doc) {
  function el(tag, attrs = {}, ...children) {
    const node = doc.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) {
      if (value == null || (value === false && !name.startsWith('aria-'))) continue;
      node.setAttribute(
        name,
        value === true && !name.startsWith('aria-') ? '' : String(value),
      );
    }
    node.append(
      ...children.flat(Infinity).filter((child) => child != null && child !== false),
    );
    return node;
  }
  const button = (text, onClick, attrs = {}) => {
    const node = el('button', { type: 'button', class: 'secondary', ...attrs }, text);
    if (onClick) node.addEventListener('click', onClick);
    return node;
  };
  const field = (text, control, hint) =>
    el(
      'label',
      { class: 'field' },
      el('span', {}, text),
      control,
      hint && el('span', { class: 'settings-help' }, hint),
    );
  return { el, button, field };
}
export const states = {
  preparing: 'Preparing',
  queued: 'Queued',
  running: 'Running',
  completed: 'Reports returned',
  partial: 'Partial results',
  succeeded: 'Execution finished',
  failed: 'Execution failed',
  interrupted: 'Interrupted',
  cancelled: 'Cancelled',
};
export const active = (audit) => ['preparing', 'queued', 'running'].includes(audit.status);
export const stamp = (value) =>
  value && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString()
    : 'Not available';
export const lines = (value) =>
  value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
export const assert = (condition) => {
  if (!condition) throw new Error('invalid_auditor_response');
};
const strings = (value) =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');
export function configurationResponse(data) {
  const c = data?.configuration,
    catalog = data?.catalog;
  assert(
    c &&
      Number.isSafeInteger(c.revision) &&
      c.revision >= 0 &&
      Array.isArray(c.projects) &&
      c.projects.every(
        (p) =>
          p &&
          typeof p.id === 'string' &&
          typeof p.name === 'string' &&
          (p.auditMode === undefined || ['engineer', 'strict'].includes(p.auditMode)) &&
          ['description', 'requirements', 'targetRoot', 'executionHostId'].every(
            (k) => typeof p[k] === 'string',
          ) &&
          ['repositories', 'contractSources', 'targets'].every((k) => strings(p[k])) &&
          Array.isArray(p.runners) &&
          p.runners.every(
            (r) =>
              r &&
              ['id', 'name', 'harness', 'connectionId', 'model'].every(
                (k) => typeof r[k] === 'string',
              ) &&
              (r.reasoningEffort === null || typeof r.reasoningEffort === 'string'),
          ),
      ) &&
      catalog &&
      Array.isArray(catalog.hosts) &&
      Array.isArray(catalog.harnesses) &&
      (catalog.discovery === undefined ||
        (catalog.discovery &&
          typeof catalog.discovery.complete === 'boolean' &&
          Array.isArray(catalog.discovery.errors) &&
          catalog.discovery.errors.every(
            (e) => e && typeof e.providerId === 'string' && typeof e.error === 'string',
          ))) &&
      catalog.hosts.every(
        (h) =>
          typeof h.id === 'string' &&
          typeof h.name === 'string' &&
          typeof h.available === 'boolean' &&
          strings(h.blockers) &&
          (h.harnesses === undefined ||
            (Array.isArray(h.harnesses) &&
              h.harnesses.every(
                (r) =>
                  r &&
                  typeof r.id === 'string' &&
                  typeof r.available === 'boolean' &&
                  strings(r.blockers),
              ))),
      ) &&
      catalog.harnesses.every(
        (h) =>
          typeof h.id === 'string' &&
          typeof h.name === 'string' &&
          typeof h.available === 'boolean' &&
          strings(h.blockers) &&
          Array.isArray(h.connections) &&
          h.connections.every(
            (c) =>
              typeof c.id === 'string' &&
              typeof c.name === 'string' &&
              Array.isArray(c.models) &&
              c.models.every(
                (m) =>
                  typeof m.id === 'string' &&
                  typeof m.name === 'string' &&
                  strings(m.reasoningEfforts),
              ),
          ),
      ),
  );
  return data;
}
export function auditResponse(audit, detail = false) {
  assert(
    audit &&
      typeof audit.id === 'string' &&
      audit.id &&
      typeof audit.subject === 'string' &&
      Object.hasOwn(states, audit.status),
  );
  if (audit.policy !== undefined) {
    const p = audit.policy;
    assert(p && ['engineer', 'strict'].includes(p.mode) &&
      ['advisory', 'pending', 'blocked', 'passed', 'exception'].includes(p.state) &&
      typeof p.mayProceed === 'boolean' && typeof p.reason === 'string');
  }
  assert(audit.snapshot === undefined || typeof audit.snapshot === 'string');
  assert(audit.canRecordException === undefined || typeof audit.canRecordException === 'boolean');
  assert(audit.canRecordDecision === undefined || typeof audit.canRecordDecision === 'boolean');
  if (detail) {
    assert(audit.exception === undefined || audit.exception === null ||
      (typeof audit.exception.reason === 'string' && typeof audit.exception.createdAt === 'string'));
    assert(audit.decisions === undefined || (Array.isArray(audit.decisions) &&
      audit.decisions.every((d) => d && ['correct', 'reaudit', 'proceed'].includes(d.action) &&
        ['rationale', 'createdAt'].every((key) => typeof d[key] === 'string') &&
        (d.agentId === undefined || typeof d.agentId === 'string') &&
        (d.requestId === undefined || typeof d.requestId === 'string') &&
        (d.snapshot === undefined || typeof d.snapshot === 'string') &&
        (d.requester === undefined ? typeof d.agentId === 'string' :
          d.requester && (d.requester.type === 'operator' ||
            (d.requester.type === 'agent' && typeof d.requester.agentId === 'string' && Boolean(d.requester.agentId.trim())))))));
    if (audit.legacy) assert(audit.report == null || typeof audit.report === 'string');
    else
      assert(
        typeof audit.projectId === 'string' &&
          typeof audit.objective === 'string' &&
          typeof audit.references === 'string' &&
          Array.isArray(audit.runs) &&
          audit.runs.every(
            (r) =>
              r &&
              typeof r.id === 'string' &&
              typeof r.name === 'string' &&
              typeof r.harness === 'string' &&
              typeof r.model === 'string' &&
              Object.hasOwn(states, r.status) &&
              (r.report === null || typeof r.report === 'string') &&
              strings(r.blockers) &&
              strings(r.warnings) &&
              Array.isArray(r.evidence),
          ) &&
          audit.comparison &&
          [
            'pending',
            'running',
            'completed',
            'failed',
            'unavailable',
            'not_applicable',
          ].includes(audit.comparison.status) &&
          (audit.comparison.report === null || typeof audit.comparison.report === 'string'),
      );
  }
  return audit;
}
export function listResponse(data) {
  assert(
    Array.isArray(data?.audits) &&
      typeof data.hasMore === 'boolean' &&
      (!data.hasMore || (typeof data.nextCursor === 'string' && data.nextCursor.length > 0)),
  );
  data.audits.forEach((a) => auditResponse(a));
  return data;
}
export async function request(api, signal, path, method = 'GET', body) {
  const data = await api(path, {
    method,
    signal,
    ...(body === undefined
      ? {}
      : {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
  });
  signal.throwIfAborted();
  if (data?.ok === false)
    throw Object.assign(new Error(data.error || 'auditor_unavailable'), { code: data.error });
  assert(data?.ok === true);
  return data;
}
const errors = {
  operator_authentication_required: 'Sign in to Burrow to use Auditor.',
  browser_origin_not_allowed:
    'Burrow rejected this browser origin. Reopen Auditor from your Burrow instance.',
  configuration_conflict:
    'Settings changed elsewhere. Your draft is kept. Reload saved settings before trying again.',
  auditor_settings_write_failed:
    'The write was not confirmed. Your draft is kept; retry or reload saved settings.',
  audit_request_conflict:
    'This request key belongs to a different request. Check Archive before starting another.',
  audit_submit_unavailable:
    'Submission was not confirmed. Retry the same request to reconcile it without creating a duplicate.',
  audit_prompt_too_large:
    'The audit request exceeds the message limit. Shorten the objective or references.',
  audit_not_found: 'This audit is no longer available.',
  invalid_auditor_response:
    'Auditor returned an invalid response. The operation was not confirmed.',
};
export function errorText(error, fallback = 'The request was not confirmed. Try again.') {
  const code = error?.code || error?.message;
  return (
    errors[code] ||
    (typeof code === 'string' && /^[a-z][a-z0-9_]+$/.test(code)
      ? `${fallback} (${code})`
      : fallback)
  );
}
export function requestId(crypto) {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  if (typeof crypto?.getRandomValues !== 'function')
    throw new Error('secure_request_id_unavailable');
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
}
export function harnessReadiness(id, catalog, executionHostId) {
  const harness = catalog.harnesses.find((h) => h.id === id);
  const host = catalog.hosts.find((h) => h.id === executionHostId);
  const readiness = host?.harnesses?.find((h) => h.id === id);
  const blockers = [
    !harness
      ? 'Harness unavailable'
      : !harness.available
        ? `${harness.name}: ${harness.blockers.join('; ') || 'unavailable'}`
        : '',
    !executionHostId
      ? 'Choose an execution host first'
      : !host?.available
        ? 'Execution host unavailable'
        : harness && !readiness
          ? `${harness.name} on ${host.name}: readiness not reported`
          : harness && !readiness.available
            ? `${harness.name} on ${host.name}: ${readiness.blockers.join('; ') || 'unavailable'}`
            : '',
  ].filter(Boolean);
  return { available: blockers.length === 0, blockers };
}
export function runnerGaps(runner, catalog, executionHostId) {
  const h = catalog.harnesses.find((h) => h.id === runner.harness);
  const c = h?.connections.find((c) => c.id === runner.connectionId),
    m = c?.models.find((m) => m.id === runner.model);
  return [
    ...harnessReadiness(runner.harness, catalog, executionHostId).blockers,
    !c
      ? 'Connection unavailable'
      : !m
        ? `Model unavailable: ${runner.model || 'not selected'}`
        : '',
    runner.reasoningEffort !== null && !m?.reasoningEfforts.includes(runner.reasoningEffort)
      ? `Reasoning effort unavailable: ${runner.reasoningEffort}`
      : '',
  ].filter(Boolean);
}
export function projectGaps(project, catalog) {
  const host = catalog.hosts.find((h) => h.id === project.executionHostId);
  return [
    ...(!project.executionHostId
      ? ['Choose an execution host first']
      : !host
        ? ['Execution host unavailable']
        : !host.available
          ? host.blockers.length
            ? host.blockers
            : ['Execution host unavailable']
          : []),
    ...(!project.targetRoot.trim() ? ['Working directory required'] : []),
    ...(!project.runners.length
      ? ['At least one runner required']
      : project.runners.flatMap((r, i) =>
          runnerGaps(r, catalog, project.executionHostId).map(
            (g) => `${r.name || `Runner ${i + 1}`}: ${g}`,
          ),
        )),
  ];
}
