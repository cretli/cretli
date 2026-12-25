import { html, nothing } from 'lit';
import { t } from '../../../i18n/index.js';
import { buildTodoStageView } from '../todoStageView.js';

/** Stage stepper: planning -> review -> implementation -> integration -> integrated. */
export function renderTodoStageStepper(item, planInherited) {
  const view = buildTodoStageView(item, { planInherited });
  return html`
    <ol class="todo-stage todo-stage--card" aria-label=${t('todo.stageLabel')} data-current=${view.current}>
      ${view.steps.map((step) =>
        step.id === 'integrated' && view.isIntegrated
          ? html`<li class="todo-stage-badge">${t('todo.stageBadgeIntegrated')}</li>`
          : html`<li
              class="todo-stage-step todo-stage-step--labelled"
              data-state=${step.state}
              data-step=${step.id}
              title=${step.title}
              aria-current=${step.id === view.current ? 'step' : 'false'}
            ><span class="todo-stage-dot" aria-hidden="true"></span><span class="todo-stage-label">${step.label}${step.hint ? html` <span class="todo-stage-hint">(${step.hint})</span>` : nothing}</span></li>`
      )}
    </ol>
  `;
}
