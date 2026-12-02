import { view, request, auditResponse, errorText, assert } from './shared.js';
let mounts = 0;
// Operator capability comes from the server. An exception never rewrites the verdict.
export function exceptionDialog({
  doc,
  api,
  signal,
  begin,
  finished,
  recorded,
  dismissed,
}) {
  const { el, button, field } = view(doc),
    prefix = `ba-exception-${++mounts}`;
  const dialog = el('dialog', {
    class: 'ba-run-dialog ba-exception-dialog',
    'aria-labelledby': `${prefix}-title`,
  });
  doc.body.append(dialog);
  let audit = null,
    opener = null,
    reason = '',
    failure = '',
    busy = false;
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
    const controls = [
      ...dialog.querySelectorAll('textarea:not([disabled]), button:not([disabled])'),
    ];
    const first = controls[0],
      last = controls.at(-1);
    if (event.shiftKey && doc.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && doc.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  });
  function render() {
    const input = el('textarea', {
      name: 'exceptionReason',
      rows: 4,
      required: true,
      readonly: busy,
      'aria-describedby': `${prefix}-scope`,
    });
    input.value = reason;
    input.addEventListener('input', () => {
      reason = input.value;
    });
    const form = el(
      'form',
      { class: 'ba-form' },
      el(
        'p',
        { class: 'ba-muted', id: `${prefix}-scope` },
        'Applies only to this audit and snapshot. The original verdict and reports are kept.',
      ),
      el(
        'dl',
        { class: 'ba-facts' },
        el('dt', {}, 'Audit'),
        el('dd', {}, audit.subject),
        el('dt', {}, 'Snapshot / reference'),
        el('dd', { class: 'ba-source-text' }, audit.snapshot),
      ),
      field('Exception reason', input),
      failure && el('p', { class: 'ba-error', role: 'alert' }, failure),
      el(
        'div',
        { class: 'ba-actions' },
        button(busy ? 'Recording…' : 'Record exception', null, {
          type: 'submit',
          class: 'primary',
          disabled: busy,
        }),
        button('Cancel', close, { disabled: busy }),
      ),
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void submit();
    });
    dialog.replaceChildren(
      el(
        'header',
        { class: 'ba-heading' },
        el('h2', { id: `${prefix}-title` }, 'Record operator exception'),
      ),
      form,
    );
  }
  async function submit() {
    if (busy || signal.aborted || !audit) return;
    if (!reason.trim()) {
      failure = 'Enter a reason for this exception.';
      render();
      dialog.querySelector('textarea')?.focus();
      return;
    }
    if (begin && !begin(audit)) return;
    const target = structuredClone(audit);
    busy = true;
    failure = '';
    render();
    try {
      const data = await request(api, signal, '/exception', 'POST', {
        id: target.id,
        reason,
      });
      auditResponse(data.audit, true);
      const result = data.audit;
      assert(
        result.id === target.id &&
          result.snapshot === target.snapshot &&
          result.policy?.mode === 'strict' &&
          result.policy.state === 'exception' &&
          result.policy.mayProceed === true &&
          result.canRecordException === false &&
          Boolean(result.exception?.reason.trim()) &&
          Boolean(result.exception?.createdAt) &&
          result.verdict === target.verdict &&
          result.runs.length === target.runs.length &&
          result.runs.every(
            (r, i) =>
              r.id === target.runs[i].id &&
              r.report === target.runs[i].report &&
              r.verdict === target.runs[i].verdict,
          ) &&
          result.comparison.report === target.comparison.report,
      );
      if (signal.aborted) return;
      busy = false;
      dialog.close();
      recorded(data.audit);
    } catch (cause) {
      if (!signal.aborted)
        failure = errorText(
          cause,
          'The exception was not confirmed. Your reason is kept; check progress before retrying.',
        );
    } finally {
      busy = false;
      finished?.();
      if (!signal.aborted && dialog.open) {
        render();
        dialog.querySelector('textarea')?.focus();
      }
    }
  }
  return {
    open(value, trigger) {
      if (
        busy ||
        signal.aborted ||
        value.canRecordException !== true ||
        value.policy?.mode !== 'strict' ||
        value.policy.state !== 'blocked' ||
        !value.snapshot?.trim()
      )
        return;
      if (audit?.id !== value.id) reason = '';
      audit = structuredClone(value);
      opener = trigger || doc.activeElement;
      failure = '';
      render();
      if (!dialog.open) dialog.showModal();
      dialog.querySelector('textarea')?.focus();
    },
    discard() {
      if (dialog.open) dialog.close();
      audit = null;
      reason = '';
    },
    dispose() {
      dialog.remove();
      audit = null;
      reason = '';
    },
  };
}
