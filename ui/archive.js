import {
  view,
  request,
  configurationResponse,
  listResponse,
  auditResponse,
  errorText,
  states,
  active,
  stamp,
  assert,
} from './shared.js';
import { exceptionDialog } from './exception-dialog.js';
import { decisionDialog, decisionLabels } from './decision-dialog.js';
const policyStates = { advisory: 'Advisory', pending: 'Pending', blocked: 'Blocked', passed: 'Passed', exception: 'Operator exception' };
const verdictLabels = new Map([
  ['pass', 'Pass'],
  ['fail', 'Fail'],
  ['inconclusive', 'Inconclusive'],
  ['split', 'Split'],
]);
const verdictReasons = new Map([
  ['runner_did_not_complete', 'Auditor assigned this verdict: the runner did not complete.'],
  [
    'runner_verdict_missing_or_invalid',
    'Auditor assigned this verdict: the runner did not return a valid verdict.',
  ],
]);
let mounts = 0;
export function mountArchive(context) {
  const { root, api } = context,
    doc = root.ownerDocument,
    win = doc.defaultView,
    prefix = `ba-archive-${++mounts}`;
  const { el, button, field } = view(doc),
    lifetime = new AbortController();
  // A reference is a passive, exact reader. Never fall back to the first inventory row.
  const recorded = context.reference !== undefined;
  if (recorded) assert(context.reference?.type === 'audit' && typeof context.reference.id === 'string' && context.reference.id.trim());
  let ctx = { ...context, filters: { ...context.filters } },
    rows = [],
    selectedId = context.reference?.id || '',
    records = new Map(),
    projects = new Map(),
    tab = '';
  let loaded = false,
    inventoryIncomplete = false,
    listBusy = false,
    detailBusy = false,
    actionBusy = false,
    listFailure = '',
    detailFailure = '',
    feedback = '';
  let timezone = '',
    hasMore = false,
    cursor = null,
    listEpoch = 0,
    detailEpoch = 0,
    listRequest,
    detailRequest;
  const inventory = el('section', { class: 'archive-results-pane', 'aria-label': 'Audits' });
  const pane = el('section', { class: 'archive-reader-pane', 'aria-label': 'Audit details' });
  const shell = el(
    'div',
    { class: 'ba-archive archive-split-view' },
    el('link', { rel: 'stylesheet', href: new URL('./control.css', import.meta.url).href }),
    !recorded && inventory,
    pane,
  );
  if (recorded) shell.classList.add('ba-recorded');
  root.replaceChildren(shell);
  const alive = () => !lifetime.signal.aborted;
  const filter = () => ({ date: ctx.date || '', projectId: ctx.filters?.participantId || '' });
  const key = () => JSON.stringify(filter());
  const help = (text) => el('p', { class: 'ba-muted' }, text);
  const alert = (text) => el('p', { class: 'ba-error ba-message', role: 'alert' }, text);
  const warning = (...nodes) => el('div', { class: 'ba-warning' }, nodes);
  const actions = (...nodes) => el('div', { class: 'ba-actions' }, nodes);
  function verdictView(value, { missing, runner = false } = {}) {
    const label = (!runner || value !== 'split') && verdictLabels.get(value);
    if (!label && !missing) return;
    return el(
      'span',
      { class: 'ba-verdict' },
      'Verdict: ',
      el(
        'strong',
        { 'data-verdict': label ? value : null },
        label || (value == null ? missing : 'Unavailable'),
      ),
    );
  }
  const current = () => records.get(selectedId);
  let policyScope = '';
  function beginPolicyWrite(audit) {
    if (!alive() || actionBusy || detailBusy || audit.id !== selectedId ||
      current()?.snapshot !== audit.snapshot) return false;
    policyScope = key();
    actionBusy = true;
    // Reads started before a write cannot replace its durable receipt.
    listRequest?.abort();
    detailRequest?.abort();
    listEpoch++;
    detailEpoch++;
    listBusy = false;
    detailBusy = false;
    detailFailure = '';
    feedback = '';
    listPaint();
    detailPaint();
    return true;
  }
  function finishedPolicyWrite() {
    actionBusy = false;
    if (!alive()) return;
    listPaint();
    detailPaint();
    if (policyScope !== key()) void load();
    else if (!doc.querySelector('.ba-exception-dialog[open], .ba-decision-dialog[open]'))
      pane.querySelector('h2')?.focus({ preventScroll: true });
  }
  function dismissedPolicyDialog(selector) {
    if (alive()) (pane.querySelector(selector) || pane.querySelector('h2'))?.focus({ preventScroll: true });
  }
  function recordedPolicyWrite(audit, message) {
    if (!alive() || policyScope !== key()) return;
    records.set(audit.id, audit);
    const at = rows.findIndex((a) => a.id === audit.id);
    if (at >= 0) rows[at] = { ...rows[at], ...audit };
    if (selectedId === audit.id) {
      detailFailure = '';
      feedback = message;
      listPaint();
      detailPaint();
      // The modal is closed before this callback, so the reader is no longer inert.
      pane.querySelector('h2')?.focus({ preventScroll: true });
    }
  }
  const modalContext = {
    doc, api, signal: lifetime.signal, begin: beginPolicyWrite,
    finished: finishedPolicyWrite,
  };
  const exception = exceptionDialog({
    ...modalContext,
    dismissed: () => dismissedPolicyDialog('.ba-policy button'),
    recorded(audit) {
      recordedPolicyWrite(audit, 'Operator exception recorded for this audit and snapshot. The verdict is unchanged.');
    },
  });
  const decision = decisionDialog({
    ...modalContext,
    dismissed: () => dismissedPolicyDialog('.ba-decisions button'),
    recorded(audit) {
      recordedPolicyWrite(audit, 'Decision recorded. The audit policy, verdict and original reports are unchanged.');
    },
  });
  function policyView(audit) {
    const p = audit.policy;
    if (!p) return;
    return el('span', { class: 'ba-policy-label', 'data-policy-state': p.state },
      'Policy: ',
      el('strong', {}, `${p.mode === 'strict' ? 'Strict' : 'Engineer'} · ${policyStates[p.state]}`),
    );
  }
  function policyDetail(audit) {
    if (!audit.policy) return;
    const canRecord = !recorded && audit.canRecordException === true && !active(audit) &&
      audit.policy.mode === 'strict' && audit.policy.state === 'blocked' && audit.snapshot?.trim();
    let record;
    if (canRecord)
      record = button('Record exception', () => exception.open(audit, record), {
        disabled: detailBusy || listBusy || actionBusy || Boolean(detailFailure),
      });
    return el('section', { class: 'ba-policy', 'aria-label': 'Audit policy', 'data-policy-state': audit.policy.state },
      el('div', { class: 'ba-heading' }, policyView(audit), record),
      audit.policy.reason && help(audit.policy.reason),
      audit.snapshot && el('p', { class: 'ba-message ba-source-text' },
        el('strong', {}, 'Snapshot / reference: '), audit.snapshot),
      audit.exception && el('div', { class: 'ba-exception-record' },
        el('p', { class: 'ba-message' }, el('strong', {}, 'Exception reason: '), audit.exception.reason),
        help(`Recorded ${stamp(audit.exception.createdAt)}`),
      ),
    );
  }
  function decisionsView(audit) {
    const canRecord = !recorded && audit.canRecordDecision === true && !active(audit) && audit.policy;
    if (!audit.decisions?.length && !canRecord) return;
    let record;
    if (canRecord)
      record = button('Record decision', () => decision.open(audit, record), {
        disabled: detailBusy || listBusy || actionBusy || Boolean(detailFailure),
      });
    return el('section', { class: 'ba-decisions', 'aria-label': 'Audit decisions' },
      el('div', { class: 'ba-heading' }, el('h3', {}, 'Decisions'), record),
      Boolean(audit.decisions?.length) && el('ol', {}, audit.decisions.map((d) => el('li', {},
        el('p', { class: 'ba-message' }, el('strong', {}, decisionLabels[d.action] || d.action)),
        el('p', { class: 'ba-message ba-source-text' }, d.rationale),
        help([d.requester?.type === 'operator' ? 'Operator' : d.requester?.agentId || d.agentId, stamp(d.createdAt)].filter(Boolean).join(' · ')),
      ))),
    );
  }
  const visible = () => {
    const search = (ctx.filters?.search || '').trim().toLocaleLowerCase();
    return rows.filter(
      (a) =>
        !search ||
        `${a.subject} ${a.projectName || ''} ${states[a.status]}`
          .toLocaleLowerCase()
          .includes(search),
    );
  };
  function header() {
    if (!alive()) return;
    for (const a of rows) if (a.projectId) projects.set(a.projectId, a.projectName || a.projectId);
    const chosen = filter().projectId;
    if (chosen && !projects.has(chosen)) projects.set(chosen, chosen);
    ctx.configureHeader?.({
      categories: [],
      participants: [...projects].map(([id, label]) => ({ id, label })),
      participantLabel: 'Project',
      searchPlaceholder: 'Search loaded audits',
      ...(timezone && timezone !== ctx.timeZone
        ? {
            participantsStatus: `Audit dates use ${timezone}. Timestamps are displayed in your browser’s local time.`,
          }
        : {}),
    });
  }
  function listPaint() {
    if (!alive()) return;
    const scroll = inventory.querySelector('.archive-session-list')?.scrollTop || 0;
    const audits = visible();
    const partial = hasMore || inventoryIncomplete || listFailure;
    const count = listBusy
      ? 'Loading…'
      : ctx.filters?.search?.trim()
        ? `${audits.length} of ${rows.length} · ${partial ? 'Partial search' : 'Search complete'}`
        : `${audits.length}${audits.length !== rows.length ? ` of ${rows.length}` : ''} audits${hasMore ? ' loaded' : ''}`;
    const listing = el(
      'div',
      { class: 'archive-session-list' },
      audits.map((a) =>
        button(
          [
            el(
              'div',
              { class: 'archive-session-main' },
              el(
                'div',
                { class: 'archive-session-meta' },
                el(
                  'span',
                  {},
                  a.legacy ? 'Legacy audit' : a.projectName || a.projectId || 'Project',
                ),
                el('time', { datetime: a.createdAt || '' }, stamp(a.createdAt)),
              ),
              el('h3', {}, a.subject),
              el(
                'p',
                {},
                el(
                  'span',
                  { class: 'ba-outcome-line' },
                  !a.legacy && verdictView(a.verdict),
                  el('span', {}, states[a.status]),
                ),
              ),
              !a.legacy &&
                el(
                  'p',
                  {},
                  `${a.completedRunnerCount || 0}/${a.runnerCount || 0} runners finished`,
                ),
              !a.legacy && a.policy && el('p', {}, policyView(a)),
              a.notificationStatus === 'pending' && help('Notification delivery pending.'),
            ),
          ],
          () => void choose(a.id),
          {
            class: `archive-session-card${selectedId === a.id ? ' selected' : ''}`,
            'aria-pressed': selectedId === a.id,
            'data-audit-id': a.id,
            disabled: actionBusy,
          },
        ),
      ),
    );
    if (!audits.length && !listBusy && !listFailure)
      listing.append(
        help(
          rows.length
            ? 'No loaded audits match this search.'
            : hasMore || inventoryIncomplete ? 'No matching audits loaded yet.' : 'No audits match this project and date.',
        ),
      );
    if (hasMore)
      listing.append(
        button(listBusy ? 'Loading…' : 'Load more audits', () => void load(true), {
          class: 'archive-load-more',
          disabled: listBusy || actionBusy,
        }),
      );
    const fallback =
      !ctx.configureHeader &&
      field(
        'Project',
        (() => {
          const select = el(
            'select',
            { name: 'projectFilter' },
            el('option', { value: '' }, 'All projects'),
            [...projects].map(([id, label]) => el('option', { value: id }, label)),
          );
          select.value = filter().projectId;
          select.addEventListener('change', () =>
            update({ ...ctx, filters: { ...ctx.filters, participantId: select.value } }),
          );
          return select;
        })(),
      );
    inventory.replaceChildren(
      el(
        'div',
        { class: 'archive-pane-heading' },
        el('strong', { role: 'status' }, count),
        button(listBusy ? 'Refreshing…' : 'Refresh', () => void load(), {
          disabled: listBusy || actionBusy,
        }),
      ),
      ...(fallback ? [fallback] : []),
      ...(listFailure ? [alert(listFailure)] : []),
      ...(inventoryIncomplete ? [alert('Some audit records could not be read. These results may be incomplete.')] : []),
      listing,
    );
    listing.scrollTop = scroll;
  }
  async function load(more = false) {
    if (!alive() || actionBusy || (more && (listBusy || !hasMore || !cursor))) return;
    listRequest?.abort();
    const controller = (listRequest = new AbortController()),
      epoch = ++listEpoch,
      queryKey = key();
    listBusy = true;
    listFailure = '';
    listPaint();
    detailPaint();
    const params = new URLSearchParams({ limit: '30' });
    for (const [k, v] of Object.entries(filter())) if (v) params.set(k, v);
    if (more) params.set('cursor', cursor);
    try {
      const data = listResponse(await request(api, controller.signal, `/audits?${params}`));
      if (!alive() || epoch !== listEpoch || key() !== queryKey) return;
      rows = [
        ...new Map((more ? [...rows, ...data.audits] : data.audits).map((a) => [a.id, a])).values(),
      ];
      inventoryIncomplete = (more && inventoryIncomplete) || data.inventoryIncomplete === true;
      loaded = true;
      timezone = typeof data.timezone === 'string' ? data.timezone : '';
      hasMore = data.hasMore;
      cursor = data.nextCursor || null;
      header();
      if (!visible().some((a) => a.id === selectedId)) {
        selectedId = visible()[0]?.id || '';
        tab = '';
      }
    } catch (cause) {
      if (alive() && epoch === listEpoch)
        listFailure = errorText(
          cause,
          more
            ? 'Couldn’t load more audits. Previously loaded results are still shown.'
            : 'Couldn’t load audits. Any previous results below are from the last check.',
        );
    } finally {
      if (alive() && epoch === listEpoch) {
        listBusy = false;
        listPaint();
        if (selectedId) void checkDetail();
        else detailPaint();
      }
    }
  }
  async function choose(id) {
    if (actionBusy || selectedId === id) return;
    selectedId = id;
    tab = '';
    feedback = '';
    detailFailure = '';
    listPaint();
    await checkDetail();
    if (alive() && selectedId === id) pane.querySelector('h2')?.focus({ preventScroll: true });
  }
  async function checkDetail() {
    if (!alive() || !selectedId || actionBusy) return;
    detailRequest?.abort();
    const controller = (detailRequest = new AbortController()),
      epoch = ++detailEpoch,
      id = selectedId;
    if (recorded) records.clear();
    detailBusy = true;
    detailFailure = '';
    detailPaint();
    try {
      const { audit } = await request(
        api,
        controller.signal,
        `/audit?id=${encodeURIComponent(id)}${recorded ? '&recorded=1' : ''}`,
      );
      auditResponse(audit, true);
      assert(audit.id === id);
      if (!alive() || epoch !== detailEpoch || selectedId !== id) return;
      records.set(id, audit);
      const at = rows.findIndex((a) => a.id === id);
      if (at >= 0) rows[at] = { ...rows[at], ...audit };
    } catch (cause) {
      if (alive() && epoch === detailEpoch)
        detailFailure = recorded ? 'This audit is unavailable.' : errorText(
          cause,
          'Couldn’t check this audit. Any report below is from the previous check.',
        );
    } finally {
      if (alive() && epoch === detailEpoch) {
        detailBusy = false;
        if (!recorded) listPaint();
        detailPaint();
      }
    }
  }
  async function mutate(path, body) {
    if (recorded || !alive() || actionBusy || detailBusy) return;
    const id = selectedId,
      queryKey = key();
    actionBusy = true;
    detailFailure = '';
    feedback = '';
    listPaint();
    detailPaint();
    try {
      const data = await request(api, lifetime.signal, path, 'POST', body);
      auditResponse(data.audit, true);
      assert(data.audit.id === id);
      if (!alive() || key() !== queryKey || selectedId !== id) return;
      records.set(id, data.audit);
      const at = rows.findIndex((a) => a.id === id);
      if (at >= 0) rows[at] = { ...rows[at], ...data.audit };
      feedback =
        path === '/cancel'
          ? data.cancellationRequested
            ? 'Cancellation requested. Check progress to confirm the final state.'
            : 'No cancellation requested. Check progress for the current state.'
          : 'Original submission reconciled.';
    } catch (cause) {
      if (alive())
        detailFailure = recorded ? 'This audit is unavailable.' : errorText(
          cause,
          'The action was not confirmed. Check progress before retrying.',
        );
    } finally {
      actionBusy = false;
      if (alive()) {
        listPaint();
        detailPaint();
        if (key() !== queryKey && selectedId) void checkDetail();
      }
    }
  }
  function report(text, label) {
    const status = el('p', { class: 'ba-muted', role: 'status', hidden: true });
    const copy = button('Copy report', async () => {
      copy.disabled = true;
      try {
        await win.navigator.clipboard.writeText(text);
        if (alive() && status.isConnected) {
          status.textContent = 'Report copied.';
          status.hidden = false;
        }
      } catch {
        if (alive() && status.isConnected) {
          status.textContent = 'Couldn’t copy. Select and copy the report below.';
          status.hidden = false;
        }
      } finally {
        if (alive() && copy.isConnected) copy.disabled = false;
      }
    });
    return [
      actions(copy),
      status,
      el('pre', { class: 'ba-report', tabindex: '0', 'aria-label': label }, text),
    ];
  }
  function runView(r) {
    const reason = r.verdict === 'inconclusive' && verdictReasons.get(r.verdictReason);
    const content = [
      el(
        'div',
        { class: 'ba-heading' },
        el('h3', {}, r.name || 'Original report'),
        el('span', { class: 'ba-muted' }, states[r.status]),
      ),
      help(`${r.harness} · ${r.model}${r.reasoningEffort ? ` · ${r.reasoningEffort}` : ''}`),
    ];
    if (reason) content.push(help(reason));
    if (r.error || r.blockers.length || r.warnings.length || (r.status !== 'succeeded' && r.report))
      content.push(
        warning(
          el('strong', {}, r.report ? 'Partial or unconfirmed report' : 'Execution limitations'),
          r.error && el('p', {}, r.error),
          ...r.blockers.map((b) => el('p', {}, b)),
          ...r.warnings.map((w) => el('p', {}, w)),
        ),
      );
    if (!r.evidence.length && !active(r))
      content.push(help('No structured execution evidence retained.'));
    if (r.report?.trim())
      content.push(...report(r.report, `Unedited original report: ${r.name || r.id}`));
    else
      content.push(
        warning(
          active(r)
            ? 'No report text yet.'
            : 'No report returned. An absent report does not verify the subject.',
        ),
      );
    content.push(
      el(
        'details',
        { class: 'ba-disclosure' },
        el('summary', {}, 'Execution evidence'),
        el(
          'dl',
          { class: 'ba-facts' },
          el('dt', {}, 'Job ID'),
          el('dd', {}, r.jobId || 'Not recorded'),
          el('dt', {}, 'Last update'),
          el('dd', {}, stamp(r.updatedAt)),
        ),
        r.evidence.length
          ? el('pre', { class: 'ba-evidence' }, JSON.stringify(r.evidence, null, 2))
          : help('No structured evidence retained.'),
      ),
    );
    return content;
  }
  function comparisonView(audit) {
    const c = audit.comparison;
    const labels = {
      pending: 'Waiting for independent audits',
      running: 'Comparing original reports',
      completed: 'Derived comparison',
      failed: 'Comparison failed',
      unavailable: 'Comparison unavailable',
      not_applicable: 'Single-runner audit',
    };
    const content = [
      el('h3', {}, labels[c.status]),
      help('Derived analysis, not a replacement for the original reports.'),
      c.verdictInputsOutdated === true &&
        help('This preserved comparison may cite older verdict labels. The current runner verdicts are shown above.'),
    ];
    if (c.status === 'pending')
      content.push(help('Comparison starts only after every independent audit is terminal.'));
    if (c.status === 'not_applicable')
      content.push(help('One runner was configured; there are no other reports to compare.'));
    if (c.error) content.push(alert(c.error));
    if (c.report?.trim()) content.push(...report(c.report, 'Derived comparison report'));
    else if (['failed', 'unavailable', 'completed'].includes(c.status))
      content.push(
        warning(
          'No comparison report is available. Original reports remain separate and accessible.',
        ),
      );
    return content;
  }
  function copyReference(id) {
    const value = `[mod:burrow-auditor:audit:${encodeURIComponent(id)}]`;
    const copy = button('Copy reference', async () => {
      try {
        await win.navigator.clipboard.writeText(value);
        copy.textContent = 'Copied';
      } catch {
        const field = el('input', { readonly: true, 'aria-label': 'Audit reference', value });
        copy.replaceWith(field);
        field.select();
      }
    });
    return copy;
  }
  function detailPaint() {
    if (!alive()) return;
    const a = current(),
      summary = a || rows.find((a) => a.id === selectedId);
    if (!selectedId) {
      pane.replaceChildren(
        el(
          'p',
          { class: 'archive-reader-empty' },
          listBusy || !loaded ? 'Loading audits…' : 'Select an audit to read its retained reports.',
        ),
      );
      return;
    }
    const toolbar = el(
      'header',
      { class: 'archive-reader-toolbar' },
      el(
        'div',
        {},
        el('h2', { tabindex: '-1' }, summary?.subject || 'Audit'),
        help(
          `${summary?.legacy ? 'Legacy audit' : summary?.projectName || 'Project'} · ${stamp(summary?.createdAt)}`,
        ),
      ),
      actions(
        a && copyReference(a.id),
        button(detailBusy ? 'Checking…' : recorded ? 'Refresh' : 'Check progress', () => void checkDetail(), {
          disabled: detailBusy || actionBusy,
        }),
      ),
    );
    const body = el('div', { class: 'archive-content-body ba-audit-body' });
    pane.replaceChildren(toolbar, body);
    if (detailFailure) body.append(alert(detailFailure));
    if (!a) {
      if (!detailFailure) body.append(help('Loading audit…'));
      return;
    }
    body.append(
      el(
        'p',
        { class: 'ba-execution ba-outcome-line' },
        verdictView(a.legacy ? null : a.verdict, {
          missing: !a.legacy && a.verdictVersion === 1 ? 'Pending' : 'Not recorded',
        }),
        el('span', { class: 'ba-muted' }, `Execution: ${states[a.status]}`),
        !a.legacy &&
          a.verdict === 'split' &&
          el('span', { class: 'ba-muted' }, 'Runners returned both Pass and Fail.'),
      ),
    );
    if (a.notificationStatus === 'pending') body.append(help('Notification delivery pending. Original reports remain available.'));
    if (!a.legacy) body.append(...[policyDetail(a), decisionsView(a)].filter(Boolean));
    if (feedback) body.append(el('p', { class: 'ba-message', role: 'status' }, feedback));
    if (a.error) body.append(alert(a.error));
    if (a.legacy) {
      body.append(
        warning(
          el('strong', {}, 'Legacy record · read-only'),
          'This audit predates independent project runners. Its execution and history limitations are retained.',
          ...(a.historyWarnings || []).map((w) => el('p', {}, w)),
          !a.reportComplete && el('p', {}, 'The retained report may be incomplete.'),
        ),
        el('h3', {}, 'Original legacy report'),
        ...(a.report?.trim()
          ? report(a.report, 'Unedited legacy report')
          : [warning('No retained report. The subject is not verified.')]),
      );
    } else {
      if (a.status === 'partial')
        body.append(
          warning(
            'Partial results. Some independent audits did not return a complete successful execution. Read each report and its limitations.',
          ),
        );
      if (!recorded && active(a))
        body.append(
          actions(
            button('Request cancellation', () => void mutate('/cancel', { id: a.id }), {
              disabled: detailBusy || actionBusy,
            }),
          ),
        );
      if (!recorded && a.status === 'preparing' && a.requestId)
        body.append(
          actions(
            button(
              'Retry submission',
              () =>
                void mutate('/audits', {
                  requestId: a.requestId,
                  projectId: a.projectId,
                  subject: a.subject,
                  objective: a.objective,
                  references: a.references,
                  ...(a.snapshot === undefined ? {} : { snapshot: a.snapshot }),
                }),
              { disabled: detailBusy || actionBusy },
            ),
          ),
        );
      const options = [
        ...a.runs.map((r, index) => ({
          id: r.id,
          label: r.name || `Runner ${index + 1}`,
          status: states[r.status],
          verdict: verdictView(r.verdict, {
            missing: a.verdictVersion === 1 ? 'Pending' : '',
            runner: true,
          }),
        })),
        { id: 'comparison', label: 'Comparison · derived', status: a.comparison.status },
      ];
      if (!options.some((o) => o.id === tab)) tab = options[0]?.id || 'comparison';
      const tabs = el('div', {
        class: 'ba-report-tabs',
        role: 'tablist',
        'aria-label': 'Independent reports and comparison',
      });
      const panelId = `${prefix}-report-panel`;
      for (const o of options) {
        const tabButton = button(
          [
            el('strong', {}, o.label),
            el(
              'span',
              { class: 'ba-outcome-line' },
              o.verdict,
              el('span', { class: 'ba-muted' }, o.status),
            ),
          ],
          () => {
            tab = o.id;
            detailPaint();
            pane
              .querySelector('[role="tab"][aria-selected="true"]')
              ?.focus({ preventScroll: true });
          },
          {
            role: 'tab',
            id: `${prefix}-tab-${options.indexOf(o)}`,
            'aria-controls': panelId,
            'aria-selected': tab === o.id,
            tabindex: tab === o.id ? '0' : '-1',
          },
        );
        tabButton.addEventListener('keydown', (event) => {
          const index = options.findIndex((o) => o.id === tab),
            next =
              event.key === 'ArrowRight'
                ? (index + 1) % options.length
                : event.key === 'ArrowLeft'
                  ? (index + options.length - 1) % options.length
                  : event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? options.length - 1
                      : -1;
          if (next < 0) return;
          event.preventDefault();
          tab = options[next].id;
          detailPaint();
          pane.querySelector('[aria-selected="true"]')?.focus({ preventScroll: true });
        });
        tabs.append(tabButton);
      }
      body.append(
        tabs,
        el(
          'section',
          {
            id: panelId,
            class: 'ba-report-panel',
            role: 'tabpanel',
            'aria-labelledby': `${prefix}-tab-${options.findIndex((o) => o.id === tab)}`,
          },
          tab === 'comparison' ? comparisonView(a) : runView(a.runs.find((r) => r.id === tab)),
        ),
      );
    }
    const project = a.project || {};
    const facts = a.legacy
      ? [
          ['Original request', a.request],
          ['Supplied references', a.references],
          ['Contract sources', a.contractSources?.join('\n')],
          ['Auditing agent', a.agentId],
        ]
      : [
          ['Objective', a.objective],
          ['Snapshot / reference', a.snapshot],
          ['Audit policy', a.policy ? `${a.policy.mode === 'strict' ? 'Strict' : 'Engineer'} (frozen for this audit)` : 'Not retained'],
          ['References', a.references],
          ['Project requirements', project.requirements],
          ['Repositories', project.repositories?.join('\n')],
          ['Contract starting points', project.contractSources?.join('\n')],
          ['Targets', project.targets?.join('\n')],
          ['Working directory', project.targetRoot],
          ['Execution host', project.executionHostId],
        ];
    body.append(
      el(
        'details',
        { class: 'ba-disclosure ba-request-snapshot' },
        el('summary', {}, 'Original request and frozen project context'),
        el(
          'dl',
          { class: 'ba-facts' },
          facts.map(([label, value]) => [
            el('dt', {}, label),
            el('dd', { class: 'ba-source-text' }, value || 'None retained'),
          ]),
          el('dt', {}, 'Audit ID'),
          el('dd', {}, a.id),
          el('dt', {}, 'Last recorded update'),
          el('dd', {}, stamp(a.updatedAt)),
        ),
      ),
    );
  }
  function update(next) {
    if (!alive() || recorded) return;
    const previous = key();
    ctx = { ...next, filters: { ...next.filters } };
    if (timezone) header();
    if (previous !== key()) {
      exception.discard();
      decision.discard();
      listRequest?.abort();
      detailRequest?.abort();
      listEpoch++;
      detailEpoch++;
      rows = [];
      records.clear();
      selectedId = '';
      tab = '';
      cursor = null;
      hasMore = false;
      loaded = false;
      inventoryIncomplete = false;
      detailFailure = '';
      feedback = '';
      listBusy = false;
      detailBusy = false;
      listPaint();
      detailPaint();
      void load();
    } else {
      if (!visible().some((a) => a.id === selectedId)) {
        selectedId = visible()[0]?.id || '';
        tab = '';
        detailEpoch++;
        detailRequest?.abort();
        detailBusy = false;
        if (selectedId) void checkDetail();
      }
      listPaint();
      detailPaint();
    }
  }
  if (recorded) {
    void checkDetail().then(() => {
      if (alive()) pane.querySelector('h2')?.focus();
    });
  } else {
    header();
    listPaint();
    detailPaint();
    void load();
    // Configuration is optional for reading Archive. Removed projects remain available from retained summaries.
    void request(api, lifetime.signal, '/configuration')
      .then((data) => {
        configurationResponse(data);
        if (!alive()) return;
        for (const p of data.configuration.projects) projects.set(p.id, p.name);
        header();
        if (!ctx.configureHeader) listPaint();
      })
      .catch(() => {});
  }
  return {
    update,
    unmount() {
      lifetime.abort();
      exception.dispose();
      decision.dispose();
      listRequest?.abort();
      detailRequest?.abort();
      listEpoch++;
      detailEpoch++;
      shell.remove();
      records.clear();
    },
  };
}
