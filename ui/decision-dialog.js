import { view, request, requestId, auditResponse, errorText, assert, active } from './shared.js';
let mounts = 0;
export const decisionLabels = { correct: 'Correct the findings', reaudit: 'Re-audit', proceed: 'Proceed' };
export function decisionDialog({ doc, api, signal, begin, finished, recorded, dismissed }) {
  const { el, button, field } = view(doc),
    prefix = `ba-decision-${++mounts}`,
    drafts = new Map(),
    dialog = el('dialog', {
      class: 'ba-run-dialog ba-decision-dialog',
      'aria-labelledby': `${prefix}-title`,
    });
  doc.body.append(dialog);
  let audit = null, draft = null, opener = null, failure = '', busy = false;
  function close() {
    if (busy) return;
    dialog.close();
    if (opener?.isConnected) opener.focus();
    else dismissed?.();
  }
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const controls = [...dialog.querySelectorAll('select:not([disabled]), textarea:not([disabled]), button:not([disabled])')],
      first = controls[0], last = controls.at(-1);
    if (event.shiftKey && doc.activeElement === first) {
      event.preventDefault(); last?.focus();
    } else if (!event.shiftKey && doc.activeElement === last) {
      event.preventDefault(); first?.focus();
    }
  });
  function focus() {
    dialog.querySelector(draft?.pending ? 'button[type="submit"]' : 'select')?.focus();
  }
  function render() {
    const locked = busy || Boolean(draft.pending),
      choice = el('select', { name: 'decisionAction', 'aria-label': 'Decision', disabled: locked },
        Object.entries(decisionLabels).map(([value, label]) =>
          el('option', { value, disabled: value === 'proceed' && audit.policy.mayProceed !== true }, label))),
      rationale = el('textarea', { name: 'decisionRationale', rows: 4, required: true, readonly: locked });
    choice.value = draft.action;
    rationale.value = draft.rationale;
    choice.addEventListener('change', () => { draft.action = choice.value; });
    rationale.addEventListener('input', () => { draft.rationale = rationale.value; });
    const form = el('form', { class: 'ba-form' },
      el('p', { class: 'ba-muted' }, 'Records a decision only. It does not run an audit or change the verdict.'),
      el('dl', { class: 'ba-facts' },
        el('dt', {}, 'Audit'), el('dd', {}, audit.subject),
        ...(audit.snapshot ? [el('dt', {}, 'Snapshot / reference'), el('dd', { class: 'ba-source-text' }, audit.snapshot)] : [])),
      field('Decision', choice),
      audit.policy.mayProceed !== true && el('p', { class: 'ba-muted' }, 'Proceed is unavailable under this audit’s policy.'),
      field('Rationale', rationale),
      failure && el('p', { class: 'ba-error', role: 'alert' }, failure),
      draft.pending && el('p', { class: 'ba-warning' }, 'The decision may already be recorded. Retry sends the same decision and request key without duplicating it.'),
      el('div', { class: 'ba-actions' },
        button(busy ? 'Recording…' : draft.pending ? 'Retry decision' : 'Record decision', null, {
          type: 'submit', class: 'primary', disabled: busy,
        }),
        draft.pending && button('Revise decision', () => {
          draft.pending = null;
          failure = 'The earlier decision may already be recorded. Check the report before saving a changed decision.';
          render(); focus();
        }, { disabled: busy }),
        button('Cancel', close, { disabled: busy })),
    );
    form.addEventListener('submit', (event) => { event.preventDefault(); void submit(); });
    dialog.replaceChildren(el('header', { class: 'ba-heading' },
      el('h2', { id: `${prefix}-title` }, 'Record decision')), form);
  }
  async function submit() {
    if (busy || signal.aborted || !audit) return;
    if (!draft.pending) {
      if (!draft.rationale.trim()) {
        failure = 'Enter a rationale for this decision.';
        render(); dialog.querySelector('textarea')?.focus(); return;
      }
      if (!Object.hasOwn(decisionLabels, draft.action) ||
        (draft.action === 'proceed' && audit.policy.mayProceed !== true)) {
        failure = 'Choose an available decision.';
        render(); focus(); return;
      }
      try {
        draft.pending = { id: audit.id, requestId: requestId(doc.defaultView.crypto), action: draft.action, rationale: draft.rationale };
      } catch (cause) {
        failure = errorText(cause, 'Couldn’t create a secure request key. The decision was not sent.');
        render(); focus(); return;
      }
    }
    if (begin && !begin(audit)) return;
    const target = structuredClone(audit),
      submitted = structuredClone(draft.pending),
      submittedDraft = draft;
    busy = true; failure = ''; render();
    try {
      const data = await request(api, signal, '/decision', 'POST', submitted);
      const result = auditResponse(data.audit, true);
      assert(result.id === target.id && result.snapshot === target.snapshot &&
        result.verdict === target.verdict && result.policy?.mode === target.policy.mode &&
        result.policy.state === target.policy.state && result.policy.mayProceed === target.policy.mayProceed &&
        result.runs.length === target.runs.length && result.runs.every((r, i) =>
          r.id === target.runs[i].id && r.report === target.runs[i].report && r.verdict === target.runs[i].verdict) &&
        result.comparison.report === target.comparison.report &&
        result.decisions?.some((d) => d.requester?.type === 'operator' &&
          d.requestId === submitted.requestId && d.action === submitted.action && d.rationale === submitted.rationale &&
          d.snapshot === target.snapshot && Boolean(d.createdAt.trim())));
      if (signal.aborted) return;
      submittedDraft.pending = null;
      submittedDraft.rationale = '';
      busy = false; dialog.close(); recorded(result);
    } catch (cause) {
      if (!signal.aborted) failure = errorText(cause, 'The decision was not confirmed. Your exact decision is kept for retry.');
    } finally {
      busy = false; finished?.();
      if (!signal.aborted && dialog.open) { render(); focus(); }
    }
  }
  return {
    open(value, trigger) {
      if (busy || signal.aborted || value.legacy || value.canRecordDecision !== true || active(value) || !value.policy) return;
      audit = structuredClone(value);
      if (!drafts.has(value.id)) drafts.set(value.id, { action: 'correct', rationale: '', pending: null });
      draft = drafts.get(value.id);
      opener = trigger || doc.activeElement;
      failure = ''; render();
      if (!dialog.open) dialog.showModal();
      focus();
    },
    discard() { if (dialog.open) dialog.close(); audit = null; },
    dispose() { dialog.remove(); drafts.clear(); audit = null; draft = null; },
  };
}
