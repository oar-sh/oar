// The Pipelines editor's trigger actions: the Run form (Run… in
// the head) and the Triggers tab with its hooks. pipelines-ui.js keeps the
// editor and hands this its request, its repaint and the open editor; the
// state lives on the editor (editor.run, editor.triggers), so it goes with
// the editor when that closes. Calls only the person's routes
// (routes/pipeline-trigger-routes.mjs).

import { readRunInputs, renderRunForm, renderTriggersTab, runResultText } from './pipeline-triggers-view.mjs';
import { t } from './i18n-core.mjs';

export function createPipelineTriggerActions({ request, pipelineUrl, editor, renderNow, confirm = (text) => globalThis.confirm?.(text), origin = () => globalThis.location?.origin || '', doc = () => globalThis.document }) {
  const ports = () => (Array.isArray(editor()?.model?.inputs) ? editor().model.inputs : []);
  const fresh = () => ({ loading: true, failed: '', schedules: [], hooks: [], ignored: {}, secret: null });

  async function load() {
    const open = editor();
    if (!open?.id) return;
    open.triggers = { ...fresh(), secret: open.triggers?.secret || null };
    renderNow();
    const answer = await request('GET', pipelineUrl(open.id, '/triggers'));
    if (editor() !== open) return;
    open.triggers = answer.ok
      ? { ...fresh(), ...answer.body, loading: false, secret: open.triggers.secret }
      : { ...fresh(), loading: false, failed: answer.error };
    renderNow();
  }

  async function startRun(values) {
    const open = editor();
    if (!open?.id || !open.run || open.run.busy) return;
    const { inputs, problems } = readRunInputs(ports(), values);
    open.run = { ...open.run, values, problems, result: '' };
    if (problems.length) return renderNow();
    open.run.busy = true;
    renderNow();
    const answer = await request('POST', pipelineUrl(open.id, '/runs'), { inputs });
    if (editor() !== open || !open.run) return;
    open.run.busy = false;
    if (answer.ok) open.run.result = runResultText(answer.body);
    else open.run.problems = [answer.error, ...(Array.isArray(answer.details?.problems) ? answer.details.problems.map((problem) => String(problem?.message || '')).filter(Boolean) : [])];
    renderNow();
  }

  async function hookAction(method, rest, body, { ask = '' } = {}) {
    const open = editor();
    if (!open?.id || (ask && !confirm(ask))) return;
    const answer = await request(method, pipelineUrl(open.id, rest), body);
    if (editor() !== open) return;
    if (!answer.ok) {
      open.triggers = { ...(open.triggers || fresh()), loading: false, failed: answer.error };
      return renderNow();
    }
    const hook = answer.body?.hook;
    if (answer.body?.secret && hook) open.triggers = { ...(open.triggers || fresh()), secret: { hookId: hook.id, name: hook.name, secret: answer.body.secret } };
    await load();
  }

  return {
    /** The Run form for the frame's runForm, or null. */
    runForm() {
      const run = editor()?.run;
      return run ? renderRunForm(doc(), { ports: ports(), ...run }) : null;
    },
    /** The Triggers tab's body. */
    body({ readOnly = false } = {}) {
      return renderTriggersTab(doc(), { ...(editor()?.triggers || fresh()), readOnly, hookUrl: (id) => `${origin()}/api/pipelines/hooks/${encodeURIComponent(id)}` });
    },
    load,
    /** A click inside the editor: true when it was one of these. */
    click(hit) {
      const open = editor();
      if (!open) return false;
      let node;
      if (hit('[data-pipeline-run]')) {
        open.run = { values: {}, busy: false, result: '', problems: [] };
        renderNow();
      } else if (hit('[data-pipeline-run-cancel]')) {
        open.run = null;
        renderNow();
      } else if (hit('[data-pipeline-hook-secret-done]')) {
        if (open.triggers) open.triggers.secret = null;
        renderNow();
      } else if ((node = hit('[data-pipeline-hook-rotate]'))) {
        void hookAction('POST', `/hooks/${encodeURIComponent(node.dataset.pipelineHookRotate)}/rotate`, {}, { ask: t('pipelines.triggers.confirmRotate', 'Make a new secret for this hook? Callers with the old one get 401 from now on.') });
      } else if ((node = hit('[data-pipeline-hook-delete]'))) {
        void hookAction('DELETE', `/hooks/${encodeURIComponent(node.dataset.pipelineHookDelete)}`, undefined, { ask: t('pipelines.triggers.confirmDelete', 'Delete this hook? Its calls get 401 from now on.') });
      } else {
        return false;
      }
      return true;
    },
    /** A form sent inside the editor: true when it was one of these. */
    submit(form) {
      if (form.matches('[data-pipeline-run-form]')) {
        const values = {};
        for (const port of ports()) if (form.elements[port.name]) values[port.name] = form.elements[port.name].value;
        void startRun(values);
        return true;
      }
      if (form.matches('[data-pipeline-hook-form]')) {
        const name = String(form.elements.name?.value || '').trim();
        if (name) void hookAction('POST', '/hooks', { name });
        return true;
      }
      return false;
    },
    /** Typing in the Run form: kept across repaints. */
    input(target) {
      const run = editor()?.run;
      const form = target.closest?.('[data-pipeline-run-form]');
      if (!run || !form || !target.name) return false;
      run.values = { ...run.values, [target.name]: target.value };
      return true;
    },
  };
}
