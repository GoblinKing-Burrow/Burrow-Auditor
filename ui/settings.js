import {
  view,
  request,
  configurationResponse,
  errorText,
  lines,
  requestId,
  projectGaps,
  runnerGaps,
  harnessReadiness,
} from './shared.js';
import { runDialog } from './run-dialog.js';

let mounts = 0;
export const settingsSections = [
  { id: 'projects', label: 'Projects', layout: 'form-inventory' },
];

export function mountSettings(ctx) {
  const { primary, overflow, api, confirm, navigate, setDraft } = ctx;
  const prefix = `ba-settings-${++mounts}`;
  const doc = document,
    { el, button, field } = view(doc);
  const sheet = el('section', {
    class: 'setting-section settings-form ba-settings',
  });
  const list = el('section', {
    class: 'ba-projects',
    'aria-label': 'Audit projects',
  });
  primary.replace(sheet);
  ctx.setEntitySelector?.(null);
  sheet.append(
    el('link', {
      rel: 'stylesheet',
      href: new URL('./control.css', import.meta.url).href,
    }),
  );
  if (!overflow || ![confirm, navigate, setDraft].every((fn) => typeof fn === 'function')) {
    sheet.append(
      el(
        'p',
        { class: 'settings-request-error', role: 'alert' },
        'Update Burrow UI to use native project editing and shared draft protection. Saved settings are unchanged.',
      ),
    );
    return () => sheet.remove();
  }
  overflow.replace(list);
  const lifetime = new AbortController();
  let alive = true,
    baseline = null,
    projects = [],
    catalog = null,
    selectedId = '',
    busy = false,
    saving = false,
    refreshing = false,
    failure = '',
    feedback = '';
  let status, error, form, saveButton, discardButton, reloadButton, runButton, runHint, refreshButton;
  const configDirty = () =>
    baseline !== null && JSON.stringify(projects) !== JSON.stringify(baseline.projects);
  const manual = runDialog({
    doc,
    api,
    signal: lifetime.signal,
    changed: () => publish(),
  });
  const selected = () => projects.find((p) => p.id === selectedId);
  const uid = () => requestId(doc.defaultView.crypto);
  const defaultRunner = () => ({
    id: uid(),
    name: '',
    harness: 'burrow',
    connectionId: '',
    model: '',
    reasoningEffort: null,
  });
  const anyBusy = () => busy || manual.busy;
  function publish() {
    if (!alive) return;
    const changed = configDirty();
    if (saveButton) {
      saveButton.disabled = !baseline || anyBusy() || !changed;
      discardButton.disabled = saveButton.disabled;
      saveButton.textContent = saving ? 'Saving…' : 'Save changes';
    }
    if (reloadButton) reloadButton.disabled = anyBusy();
    if (form)
      for (const input of form.querySelectorAll('input, select, textarea, button')) {
        if (input === saveButton || input === discardButton || input === reloadButton) continue;
        input.disabled =
          anyBusy() ||
          input.dataset.unavailable === 'true' ||
          input.hasAttribute('data-last-runner');
      }
    if (refreshButton) {
      refreshButton.disabled = anyBusy();
      refreshButton.textContent = refreshing
        ? 'Refreshing…'
        : catalog?.discovery?.complete === false
          ? 'Retry availability'
          : 'Refresh availability';
    }
    if (runButton)
      runButton.disabled =
        anyBusy() ||
        changed ||
        !baseline?.projects.some((p) => p.id === selectedId) ||
        projectGaps(selected(), catalog).length > 0;
    if (runHint && selected())
      runHint.textContent = changed
        ? 'Save project changes before running an audit.'
        : projectGaps(selected(), catalog).length
          ? 'Complete the project and resolve runner availability before running.'
          : 'Uses this saved project. Tools are the primary workflow; reports are kept in Archive → Auditor.';
    if (status)
      status.textContent = busy
        ? refreshing
          ? 'Refreshing availability…'
          : saving
            ? 'Saving…'
            : 'Loading saved projects…'
        : changed
          ? ['Unsaved changes', feedback].filter(Boolean).join(' · ')
          : feedback;
    if (error) {
      error.hidden = !failure;
      error.textContent = failure;
    }
    for (const node of list.querySelectorAll('button'))
      node.disabled = anyBusy() || !baseline;
    setDraft({
      dirty: changed || manual.dirty,
      busy: anyBusy(),
      save,
      discard,
    });
  }
  function discard() {
    if (!alive || anyBusy() || !baseline) return;
    manual.discard();
    discardProjects();
  }
  function discardProjects() {
    if (!alive || anyBusy() || !baseline) return;
    projects = structuredClone(baseline.projects);
    if (!selected()) selectedId = projects[0]?.id || '';
    failure = '';
    feedback = '';
    render();
  }
  function validate() {
    for (const p of projects) {
      if (!p.name.trim()) return 'Give each project a name.';
      if (!p.targetRoot.trim())
        return `${p.name}: enter a working directory on the execution host.`;
      if (!p.executionHostId) return `${p.name}: choose an execution host.`;
      if (!p.runners.length) return `${p.name}: add at least one runner.`;
      if (p.runners.some((r) => !r.harness || !r.connectionId || !r.model))
        return `${p.name}: choose a harness, connection and model for every runner.`;
    }
    return '';
  }
  async function save() {
    if (!alive || !baseline || anyBusy()) return false;
    if (manual.dirty) return manual.reviewBeforeLeave();
    if (!configDirty()) return true;
    failure = validate();
    if (failure) {
      publish();
      return false;
    }
    const submitted = structuredClone(projects);
    busy = true;
    saving = true;
    failure = '';
    feedback = '';
    publish();
    let saved = false;
    try {
      const data = configurationResponse(
        await request(api, lifetime.signal, '/configuration', 'PUT', {
          revision: baseline.revision,
          projects: submitted,
        }),
      );
      if (!alive) return false;
      const unchanged = JSON.stringify(projects) === JSON.stringify(submitted);
      baseline = data.configuration;
      catalog = data.catalog;
      if (unchanged) projects = structuredClone(baseline.projects);
      if (!selected()) selectedId = projects[0]?.id || '';
      feedback = 'Projects saved.';
      saved = !configDirty();
    } catch (cause) {
      if (alive) failure = errorText(cause, 'Couldn’t save projects. Your draft is kept.');
    } finally {
      busy = false;
      saving = false;
      if (alive) render();
    }
    return alive && saved;
  }
  async function refreshAvailability() {
    if (!alive || anyBusy() || !baseline) return;
    busy = true;
    refreshing = true;
    failure = '';
    feedback = '';
    publish();
    const scrollOwner = sheet.parentElement;
    const scrollTop = scrollOwner?.scrollTop;
    try {
      const data = configurationResponse(
        await request(api, lifetime.signal, '/configuration'),
      );
      if (!alive) return;
      // Discovery refresh never replaces the saved revision, project draft or selections.
      catalog = data.catalog;
      feedback =
        'Availability refreshed. Authentication, quota and inference were not tested.';
    } catch (cause) {
      if (!alive) return;
      // Keep choices visible, but do not leave a stale ready row actionable.
      catalog = {
        ...catalog,
        discovery: {
          complete: false,
          errors: [{ providerId: '*', error: 'catalog_refresh_failed' }],
        },
        hosts: catalog.hosts.map((h) => ({
          ...h,
          available: false,
          blockers: ['Availability not confirmed. Retry availability.'],
        })),
      };
      failure = errorText(
        cause,
        'Couldn’t refresh availability. Your project draft is kept.',
      );
    } finally {
      busy = false;
      refreshing = false;
      if (alive) {
        render();
        if (scrollOwner) scrollOwner.scrollTop = scrollTop;
        refreshButton?.focus({ preventScroll: true });
      }
    }
  }
  async function load() {
    if (!alive || anyBusy()) return;
    busy = true;
    failure = '';
    publish();
    if (!baseline) sheet.append(el('p', { role: 'status' }, 'Loading projects…'));
    try {
      const data = configurationResponse(
        await request(api, lifetime.signal, '/configuration'),
      );
      if (!alive) return;
      baseline = data.configuration;
      catalog = data.catalog;
      projects = structuredClone(baseline.projects);
      if (!selected()) selectedId = projects[0]?.id || '';
      feedback = '';
    } catch (cause) {
      if (alive) failure = errorText(cause, 'Couldn’t load audit projects.');
    } finally {
      busy = false;
      saving = false;
      if (alive) render();
    }
  }
  function changed() {
    failure = '';
    feedback = '';
    paintList();
    publish();
  }
  function choose(id) {
    if (id === selectedId || anyBusy()) return;
    navigate(() => {
      if (!alive) return;
      selectedId = projects.some((p) => p.id === id) ? id : projects[0]?.id || '';
      failure = '';
      feedback = '';
      render();
    });
  }
  function addProject() {
    if (anyBusy()) return;
    navigate(() => {
      if (!alive) return;
      const p = {
        id: uid(),
        name: '',
        description: '',
        auditMode: 'engineer',
        requirements: '',
        repositories: [],
        contractSources: [],
        targets: [],
        targetRoot: '',
        executionHostId: '',
        runners: [defaultRunner()],
      };
      projects.push(p);
      selectedId = p.id;
      failure = '';
      feedback = '';
      render();
      sheet.querySelector('[name="projectName"]')?.focus();
    });
  }
  async function removeProject(p) {
    if (anyBusy()) return;
    const yes = await confirm({
      title: 'Remove project?',
      message: `Remove ${p.name || 'this project'} from configuration? Archived audits are kept. Save changes to apply this change.`,
      confirmLabel: 'Remove project',
      tone: 'danger',
    });
    if (!alive || anyBusy() || !yes) return;
    projects = projects.filter((row) => row.id !== p.id);
    selectedId = projects[0]?.id || '';
    changed();
    render();
  }
  function paintList() {
    const scrolled = list.querySelector('.ba-project-list')?.scrollTop || 0;
    list.replaceChildren(
      el(
        'header',
        { class: 'ba-heading' },
        el('h2', {}, 'Projects'),
        button('Add project', addProject, {
          class: 'primary',
          disabled: anyBusy() || !baseline,
        }),
      ),
      el(
        'div',
        { class: 'ba-project-list' },
        projects.map((p) =>
          button(
            [
              el('strong', {}, p.name || 'New project'),
              el(
                'span',
                { class: 'ba-muted' },
                `${p.runners.length} runner${p.runners.length === 1 ? '' : 's'}`,
              ),
            ],
            () => choose(p.id),
            {
              class: 'ba-project-choice',
              'aria-pressed': p.id === selectedId,
              'data-project-id': p.id,
              disabled: anyBusy(),
            },
          ),
        ),
      ),
      ...(!projects.length
        ? [
            el(
              'p',
              { class: 'settings-help' },
              baseline ? 'No projects configured.' : 'Projects unavailable.',
            ),
          ]
        : []),
    );
    list.querySelector('.ba-project-list').scrollTop = scrolled;
  }
  function text(p, key, name, rows) {
    const input = el(rows ? 'textarea' : 'input', {
      name,
      rows,
      ...(rows ? { class: 'mcp-arguments' } : { type: 'text' }),
    });
    input.value = Array.isArray(p[key]) ? p[key].join('\n') : p[key];
    input.addEventListener('input', () => {
      p[key] = Array.isArray(p[key]) ? lines(input.value) : input.value;
      changed();
    });
    return input;
  }
  function select(name, value, options, onChange, placeholder = 'Choose…') {
    const node = el(
      'select',
      { name },
      placeholder !== null && el('option', { value: '' }, placeholder),
      options.map((o) =>
        el('option', { value: o.id, disabled: o.disabled }, o.label || o.name || o.id),
      ),
    );
    if (value && !options.some((o) => o.id === value))
      node.append(el('option', { value, disabled: true }, `${value} — unavailable`));
    node.value = value;
    node.addEventListener('change', () => {
      onChange(node.value);
      changed();
    });
    return node;
  }
  const pair = (...children) =>
    el('div', { class: 'settings-field-pair ba-field-pair' }, children);
  function hostEditor(p, refreshRunners) {
    const hostSelect = select(
      'executionHostId',
      p.executionHostId,
      catalog.hosts.map((h) => ({
        ...h,
        label: `${h.name}${h.available ? '' : ' — unavailable'}`,
        disabled: !h.available,
      })),
      (id) => {
        p.executionHostId = id;
        refreshHost();
        refreshRunners();
      },
      'Choose execution host…',
    );
    const notice = el('p', { class: 'settings-status warn', role: 'status' });
    function refreshHost() {
      const host = catalog.hosts.find((h) => h.id === p.executionHostId);
      notice.hidden = !p.executionHostId || Boolean(host?.available);
      notice.textContent = host
        ? host.blockers.join(' · ') || 'Execution host unavailable.'
        : 'Execution host unavailable. Refresh availability to check again; the saved selection is kept.';
    }
    refreshHost();
    return [
      pair(
        field('Execution host', hostSelect),
        field('Working directory', text(p, 'targetRoot', 'targetRoot')),
      ),
      el(
        'p',
        { class: 'settings-help' },
        'Absolute path on the selected host; working context, not a sandbox.',
      ),
      notice,
    ];
  }
  function runnerEditor(p, r, index) {
    const hostChosen = Boolean(p.executionHostId);
    const h = catalog.harnesses.find((h) => h.id === r.harness),
      c = h?.connections.find((c) => c.id === r.connectionId),
      m = c?.models.find((m) => m.id === r.model);
    const name = text(r, 'name', `runnerName-${r.id}`);
    const harness = select(
      `harness-${r.id}`,
      r.harness,
      catalog.harnesses.map((h) => {
        const ready = harnessReadiness(h.id, catalog, p.executionHostId);
        return {
          ...h,
          label: `${h.name}${!hostChosen || ready.available ? '' : ' — unavailable'}`,
          disabled: !ready.available,
        };
      }),
      (v) => {
        r.harness = v;
        r.connectionId = '';
        r.model = '';
        r.reasoningEffort = null;
        render();
      },
    );
    const connection = select(
      `connection-${r.id}`,
      r.connectionId,
      h?.connections || [],
      (v) => {
        r.connectionId = v;
        r.model = '';
        r.reasoningEffort = null;
        render();
      },
    );
    const model = select(`model-${r.id}`, r.model, c?.models || [], (v) => {
      r.model = v;
      r.reasoningEffort = null;
      render();
    });
    const effort = select(
      `reasoningEffort-${r.id}`,
      r.reasoningEffort || '',
      (m?.reasoningEfforts || []).map((v) => ({ id: v, label: v })),
      (v) => {
        r.reasoningEffort = v || null;
      },
    );
    effort.options[0].textContent = 'Harness default';
    for (const [control, blocked] of [
      [harness, !hostChosen],
      [connection, !hostChosen || !r.harness],
      [model, !hostChosen || !r.connectionId],
      [effort, !hostChosen || !r.model],
    ]) {
      control.dataset.unavailable = String(blocked);
      control.disabled = blocked;
    }
    const gaps = hostChosen ? runnerGaps(r, catalog, p.executionHostId) : [];
    return el(
      'fieldset',
      { class: 'ba-runner', 'aria-label': `Runner ${index + 1}` },
      el('legend', {}, `Runner ${index + 1}`),
      pair(
        field('Name (optional)', name),
        field('Harness', harness, !hostChosen && 'Choose an execution host first.'),
      ),
      pair(field('Connection', connection), field('Model', model)),
      pair(
        field('Reasoning effort', effort),
        el(
          'div',
          { class: 'ba-runner-action' },
          button(
            'Remove runner',
            () => {
              p.runners = p.runners.filter((row) => row.id !== r.id);
              changed();
              render();
            },
            {
              'aria-label': `Remove runner ${index + 1}`,
              disabled: p.runners.length === 1,
              'data-last-runner': p.runners.length === 1,
            },
          ),
        ),
      ),
      gaps.length > 0 && el('p', { class: 'settings-status warn' }, gaps.join(' · ')),
    );
  }
  function render() {
    if (!alive) return;
    paintList();
    const css = sheet.querySelector('link');
    sheet.replaceChildren(css || el('span'));
    saveButton =
      discardButton =
      reloadButton =
      runButton =
      form =
      status =
      runHint =
      refreshButton =
        null;
    error = el(
      'p',
      { class: 'settings-request-error', role: 'alert', hidden: !failure },
      failure,
    );
    sheet.append(error);
    if (!baseline) {
      sheet.append(
        el('h2', {}, 'Audit projects'),
        button('Retry loading', () => void load()),
      );
      publish();
      return;
    }
    const incomplete = catalog.discovery?.complete === false;
    refreshButton = button(
      incomplete ? 'Retry availability' : 'Refresh availability',
      () => void refreshAvailability(),
      { name: 'refreshAvailability' },
    );
    sheet.append(
      el(
        'div',
        { class: 'ba-availability' },
        el('div', { class: 'ba-actions' }, refreshButton),
        incomplete &&
          el(
            'div',
            { class: 'ba-warning ba-discovery', role: 'status' },
            el(
              'p',
              {},
              'Host discovery incomplete. Some configured hosts may be missing.',
            ),
            catalog.discovery.errors.map((e) =>
              el('p', {}, `${e.providerId}: ${e.error}`),
            ),
          ),
      ),
    );
    discardButton = button('Discard', discardProjects, { class: 'secondary' });
    reloadButton = button('Reload saved settings', () => {
      if (!anyBusy())
        navigate(() => {
          if (alive) void load();
        });
    });
    const p = selected();
    if (!p) {
      saveButton = button('Save changes', () => void save(), {
        class: 'primary',
      });
      status = el('p', { class: 'settings-status', role: 'status' });
      sheet.append(
        el('h2', {}, 'Audit projects'),
        el(
          'p',
          { class: 'settings-help' },
          'Add a project to configure its audit context and runners.',
        ),
        el('div', { class: 'model-actions' }, ...(ctx.sharedActions === true ? [] : [discardButton, saveButton]), reloadButton),
        status,
      );
      publish();
      return;
    }
    const runnerRows = el('div', { class: 'ba-runner-rows' });
    const refreshRunners = () =>
      runnerRows.replaceChildren(
        ...p.runners.map((r, index) => runnerEditor(p, r, index)),
      );
    refreshRunners();
    const policyHint = el('span', { class: 'settings-help', id: `${prefix}-policy-help` });
    const describePolicy = () => {
      policyHint.textContent = p.auditMode === 'strict'
        ? 'Non-Pass results block proceeding with the audited snapshot until corrected and passed, or an operator exception is recorded.'
        : 'Findings are advisory. The engineer records the decision and rationale.';
    };
    describePolicy();
    const policySelect = select(
      'auditMode',
      p.auditMode || 'engineer',
      [{ id: 'engineer', label: 'Engineer' }, { id: 'strict', label: 'Strict' }],
      (mode) => {
        p.auditMode = mode;
        describePolicy();
      },
      null,
    );
    policySelect.setAttribute('aria-label', 'Audit policy');
    policySelect.setAttribute('aria-describedby', policyHint.id);
    const projectFields = el(
      'section',
      { class: 'setting-section settings-stack' },
      el('h2', {}, 'Project'),
      pair(
        field('Project name', text(p, 'name', 'projectName')),
        field('Description (optional)', text(p, 'description', 'description')),
      ),
      field('Baseline requirements', text(p, 'requirements', 'requirements', 3)),
      field('Audit policy', policySelect, policyHint),
      ...hostEditor(p, refreshRunners),
      field(
        'Contract discovery starting points',
        text(p, 'contractSources', 'contractSources', 3),
        'One per line. The auditor also checks other applicable contracts within the submitted scope.',
      ),
      pair(
        field('Repositories (optional)', text(p, 'repositories', 'repositories', 2)),
        field('Targets (optional)', text(p, 'targets', 'targets', 2)),
      ),
    );
    const runners = el(
      'section',
      { class: 'settings-stack ba-runners' },
      el('h2', {}, 'Runners'),
      runnerRows,
      el(
        'div',
        { class: 'ba-actions' },
        button('Add runner', () => {
          p.runners.push(defaultRunner());
          changed();
          render();
        }),
      ),
      el(
        'p',
        { class: 'settings-help' },
        'One or more independent audits. The same harness can use different models. Availability is not a quota or inference check.',
      ),
    );
    saveButton = button('Save changes', null, {
      class: 'primary',
      type: 'submit',
    });
    status = el('p', { class: 'settings-status', role: 'status' });
    form = el(
      'form',
      { class: 'ba-project-form' },
      el(
        'div',
        { class: 'settings-section-pair ba-settings-pair' },
        projectFields,
        runners,
      ),
      el(
        'div',
        { class: 'ba-settings-footer' },
        status,
        el(
          'div',
          { class: 'model-actions' },
          button('Remove project', () => void removeProject(p), {
            class: 'danger',
          }),
          reloadButton,
          ...(ctx.sharedActions === true ? [] : [discardButton, saveButton]),
        ),
      ),
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (ctx.sharedActions !== true) void save();
    });
    sheet.append(form);
    runButton = button(
      'Run audit',
      () =>
        manual.open(
          baseline.projects.find((row) => row.id === selectedId),
          runButton,
        ),
      { class: 'secondary' },
    );
    runHint = el('p', { class: 'settings-help' });
    sheet.append(
      el(
        'section',
        { class: 'ba-manual' },
        el('div', { class: 'ba-heading' }, el('h3', {}, 'Manual audit'), runButton),
        runHint,
      ),
    );
    publish();
  }
  void load();
  return () => {
    alive = false;
    lifetime.abort();
    manual.dispose();
    setDraft(null);
    sheet.remove();
    list.remove();
    projects = [];
  };
}
