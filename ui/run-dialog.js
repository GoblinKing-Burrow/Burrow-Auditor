import { view, request, requestId, auditResponse, errorText, states, assert } from './shared.js';
let mounts = 0;
// Native dialog supplies modal focus containment and Escape semantics, without a second confirmation system.
export function runDialog({ doc, api, signal, changed }) {
  const { el, button, field } = view(doc),
    win = doc.defaultView,
    id = `ba-run-${++mounts}`;
  let project = null,
    pending = null,
    busy = false,
    failure = '',
    accepted = null,
    opener = null;
  let draft = { subject: '', objective: '', references: '' };
  const dialog = el('dialog', { class: 'ba-run-dialog', 'aria-labelledby': `${id}-title` });
  doc.body.append(dialog);
  const dirty = () => Boolean(pending || (!accepted && Object.values(draft).some((v) => v.trim())));
  function publish() {
    changed();
  }
  function close() {
    if (busy) return;
    dialog.close();
    opener?.focus?.();
    publish();
  }
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const controls = [
      ...dialog.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled])',
      ),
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
    const locked = busy || pending !== null;
    const control = (name, rows) => {
      const node = el(rows ? 'textarea' : 'input', {
        name,
        rows,
        required: name !== 'references',
        readonly: locked,
        ...(rows ? {} : { type: 'text', autocomplete: 'off' }),
      });
      node.value = draft[name];
      node.addEventListener('input', () => {
        draft[name] = node.value;
        accepted = null;
        publish();
      });
      return node;
    };
    const actions = el('div', { class: 'ba-actions' }, button('Close', close, { disabled: busy }));
    const body = el('div', { class: 'ba-dialog-body' });
    if (accepted)
      body.append(
        el(
          'p',
          { class: 'ba-message', role: 'status' },
          `Audit accepted · ${states[accepted.status]}. Reports appear in Archive → Auditor.`,
        ),
        el('p', { class: 'ba-muted' }, `Audit ID: ${accepted.id}`),
      );
    else {
      const form = el(
        'form',
        { class: 'ba-form' },
        field('Subject', control('subject')),
        field('Objective', control('objective', 4)),
        field('References (optional)', control('references', 3)),
        el(
          'p',
          { class: 'ba-muted' },
          'References are discovery starting points, not a checklist that limits the audit.',
        ),
        failure && el('p', { class: 'ba-error ba-message', role: 'alert' }, failure),
        pending &&
          el(
            'p',
            { class: 'ba-warning' },
            'The first submission may already exist. Retry keeps its exact request and key; changing it can create a separate audit.',
          ),
        el(
          'div',
          { class: 'ba-actions' },
          button(busy ? 'Submitting…' : pending ? 'Retry submission' : 'Run audit', null, {
            type: 'submit',
            class: 'primary',
            disabled: busy,
          }),
          button(
            'Clear request',
            () => {
              pending = null;
              accepted = null;
              draft = { subject: '', objective: '', references: '' };
              failure = '';
              render();
              publish();
            },
            { disabled: busy, title: 'Clears only this form; does not cancel submitted audits.' },
          ),
          pending &&
            button(
              'Revise request',
              () => {
                pending = null;
                failure = 'Check Archive for the earlier request before submitting a changed one.';
                render();
                publish();
              },
              { disabled: busy },
            ),
        ),
      );
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        void submit();
      });
      body.append(form);
    }
    dialog.replaceChildren(
      el(
        'header',
        { class: 'ba-heading' },
        el(
          'div',
          {},
          el('h2', { id: `${id}-title` }, `Run audit · ${project?.name || 'Project'}`),
          el(
            'p',
            { class: 'ba-muted' },
            `${project?.runners.length || 0} saved runner${project?.runners.length === 1 ? '' : 's'} · saved project configuration`,
          ),
        ),
        actions,
      ),
      body,
    );
  }
  async function submit() {
    if (busy || !project || signal.aborted) return;
    if (!pending) {
      if (!draft.subject.trim() || !draft.objective.trim()) {
        failure = 'Enter a subject and objective.';
        render();
        return;
      }
      try {
        pending = { requestId: requestId(win.crypto), projectId: project.id, ...draft };
      } catch {
        failure = 'This browser cannot create a secure request key. No audit was submitted.';
        render();
        return;
      }
    }
    busy = true;
    failure = '';
    render();
    publish();
    try {
      const data = await request(api, signal, '/audits', 'POST', pending);
      auditResponse(data.audit, true);
      assert(
        data.audit.requestId === pending.requestId && data.audit.projectId === pending.projectId,
      );
      if (signal.aborted) return;
      accepted = data.audit;
      pending = null;
      draft = { subject: '', objective: '', references: '' };
    } catch (cause) {
      if (!signal.aborted)
        failure = errorText(
          cause,
          'Submission was not confirmed. The original request is kept for retry.',
        );
    } finally {
      busy = false;
      if (!signal.aborted) {
        render();
        publish();
      }
    }
  }
  return {
    get dirty() {
      return dirty();
    },
    get busy() {
      return busy;
    },
    open(saved, trigger) {
      if (project?.id !== saved.id && dirty()) return false;
      if (project?.id !== saved.id) {
        draft = { subject: '', objective: '', references: '' };
        accepted = null;
      }
      if (accepted) {
        accepted = null;
        draft = { subject: '', objective: '', references: '' };
      }
      project = structuredClone(saved);
      opener = trigger || doc.activeElement;
      render();
      if (!dialog.open) dialog.showModal();
      return true;
    },
    reviewBeforeLeave() {
      if (!dirty()) return true;
      failure =
        'Run or clear this manual request before leaving. Saving settings does not submit an audit.';
      render();
      if (!dialog.open) dialog.showModal();
      return false;
    },
    discard() {
      pending = null;
      accepted = null;
      failure = '';
      draft = { subject: '', objective: '', references: '' };
      if (dialog.open) dialog.close();
    },
    dispose() {
      dialog.remove();
      pending = null;
      draft = {};
    },
  };
}
