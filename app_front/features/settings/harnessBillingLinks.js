/**
 * Provider pages where plans, limits, API credit and costs can be checked by
 * hand. One map feeds the card on each harness Keys tab and the subscription
 * rows of Settings → Usage → Billing, so a link is fixed in one place.
 * Only stable, account-scoped pages (no organisation or billing-account ids).
 */
import { html, render } from 'lit';
import { t } from '../../i18n/index.js';

/** @typedef {{ labelKey: string, url: string }} BillingLink */

/** @type {Readonly<Record<string, readonly BillingLink[]>>} */
export const HARNESS_BILLING_LINKS = Object.freeze({
  claude: Object.freeze([
    { labelKey: 'billingLinks.claudePlanUsage', url: 'https://claude.ai/settings/usage' },
    { labelKey: 'billingLinks.claudePlanBilling', url: 'https://claude.ai/settings/billing' },
    { labelKey: 'billingLinks.anthropicApiBilling', url: 'https://platform.claude.com/settings/billing' },
    { labelKey: 'billingLinks.anthropicApiCost', url: 'https://platform.claude.com/usage/cost' },
    { labelKey: 'billingLinks.anthropicApiLimits', url: 'https://platform.claude.com/settings/limits' },
  ]),
  codex: Object.freeze([
    { labelKey: 'billingLinks.codexUsage', url: 'https://chatgpt.com/codex/settings/usage' },
    { labelKey: 'billingLinks.chatgptBilling', url: 'https://chatgpt.com/#settings/Account' },
    { labelKey: 'billingLinks.openaiApiBilling', url: 'https://platform.openai.com/settings/organization/billing/overview' },
    { labelKey: 'billingLinks.openaiCreditGrants', url: 'https://platform.openai.com/settings/organization/billing/credit-grants' },
    { labelKey: 'billingLinks.openaiApiUsage', url: 'https://platform.openai.com/usage' },
  ]),
  antigravity: Object.freeze([
    { labelKey: 'billingLinks.googleOnePlan', url: 'https://one.google.com/settings' },
    { labelKey: 'billingLinks.googleOneAiActivity', url: 'https://one.google.com/ai/activity' },
    { labelKey: 'billingLinks.googleDevBenefits', url: 'https://developers.google.com/profile/benefits' },
    { labelKey: 'billingLinks.aiStudioBilling', url: 'https://aistudio.google.com/billing' },
    { labelKey: 'billingLinks.aiStudioUsage', url: 'https://aistudio.google.com/usage' },
    { labelKey: 'billingLinks.googleSubscriptions', url: 'https://myaccount.google.com/payments-and-subscriptions' },
  ]),
  openrouter: Object.freeze([
    { labelKey: 'billingLinks.openrouterCredits', url: 'https://openrouter.ai/settings/credits' },
    { labelKey: 'billingLinks.openrouterActivity', url: 'https://openrouter.ai/activity' },
  ]),
  deepseek: Object.freeze([
    { labelKey: 'billingLinks.deepseekUsage', url: 'https://platform.deepseek.com/usage' },
  ]),
});

/**
 * @param {string | null | undefined} harness
 * @returns {readonly BillingLink[]}
 */
export function billingLinksFor(harness) {
  return HARNESS_BILLING_LINKS[String(harness || '').toLowerCase()] || [];
}

/**
 * Inline link list (subscription rows, compact places).
 *
 * @param {readonly BillingLink[]} links
 * @param {(key: string, vars?: any) => string} translate
 */
export function renderBillingLinkList(links, translate = t) {
  return html`<ul class="billing-links">${links.map((link) => html`<li>
    <a href=${link.url} target="_blank" rel="noopener noreferrer">${translate(link.labelKey)}</a>
  </li>`)}</ul>`;
}

/**
 * Card appended to each `harness-<id>-keys` tab that has links. Idempotent.
 *
 * @param {ParentNode} [root]
 */
export function mountHarnessBillingLinks(root = document) {
  for (const [harness, links] of Object.entries(HARNESS_BILLING_LINKS)) {
    const section = root.querySelector(`section[data-settings-tab="harness-${harness}-keys"]`);
    if (!section) continue;
    let host = /** @type {HTMLElement | null} */ (section.querySelector('[data-harness-billing-links]'));
    if (!host) {
      host = document.createElement('div');
      host.className = 'cr-card cr-settings-card';
      host.dataset.harnessBillingLinks = harness;
      section.appendChild(host);
    }
    render(html`<h3 class="settings-section-title">${t('billingLinks.title')}</h3>
      <p class="settings-hint">${t('billingLinks.hint')}</p>
      ${renderBillingLinkList(links)}`, host);
  }
}
