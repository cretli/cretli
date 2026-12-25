import { resolveNewChatUsageLimit, getNewChatLimitResetTime, getNewChatLimitCountdown } from './newChatUsageLimit.js';
import { sortHarnessesByModelStrength, sortModelOptionsByStrength } from '../../../lib/model-strength-sort.js';
import { EFFORT_DISPLAY_ORDER, formatModelDisplay } from './modelDisplay.js';

/** One stable value carries harness, model and (when accounts are listed separately) the account id. */
export function encodeNewChatModelChoice(harness, model, account = '') {
  return JSON.stringify(account ? [harness, model, account] : [harness, model]);
}

/** Validate a custom-select value before applying it to the form. */
export function decodeNewChatModelChoice(value) {
  try {
    const pair = JSON.parse(value);
    if (!Array.isArray(pair) || pair.length < 2 || pair.length > 3 || !pair.every((item) => typeof item === 'string')) return null;
    return { harness: pair[0], model: pair[1], ...(pair[2] ? { account: pair[2] } : {}) };
  } catch {
    return null;
  }
}

/**
 * A harness with several accounts becomes one group per account, adjacent and in the given order.
 * Each account brings its own readiness and lockouts: a spent account must not disable the others.
 */
function expandAccounts(harness) {
  if (!harness.accounts?.length) return [harness];
  return harness.accounts.map((account) => ({ ...harness, ...account, id: harness.id, accountId: account.id,
    label: `${harness.label} · ${account.label}` }));
}

/** Build sorted groups without mutating catalogs or the selected harness. */
export function buildNewChatModelOptions(harnesses, harnessLockouts, t, { locale } = {}) {
  return sortHarnessesByModelStrength(harnesses, locale).flatMap(expandAccounts).flatMap((harness) => {
    const lockouts = harness.lockouts || harnessLockouts;
    const models = harness.models.length ? harness.models : [{ value: '', label: t('chat.newNoModels') }];
    const options = models.map((model) => {
      const limit = resolveNewChatUsageLimit(lockouts, harness.id, model.value);
      // A harness still being checked, or whose check could not finish, stays selectable; only a
      // known problem disables a row.
      const unavailable = harness.ready === false
        || (harness.ready !== true && !harness.checking && !harness.checkFailed);
      const disabled = unavailable || !model.value || !!limit || model.settingsDisabled === true;
      let description = '';
      // A ready model needs no badge; only problems (limit, unavailable, checking) are labelled.
      let status = '';
      if (limit) {
        status = t(limit.code === 'model_unavailable' ? 'chat.newModelUnavailable' : 'chat.newLimitedBadge');
        const time = getNewChatLimitResetTime(limit, locale);
        description = limit.code === 'model_unavailable' ? t('chat.newUnavailable')
          : time ? t('chat.newLimitReset', { time }) : t('chat.newLimit');
        const countdown = getNewChatLimitCountdown(limit);
        if (countdown && time) {
          const remaining = countdown.hours
            ? t('chat.newLimitCountdownHours', { hours: countdown.hours, minutes: countdown.minutes })
            : t('chat.newLimitCountdownMinutes', { minutes: countdown.minutes });
          description = t('chat.newLimitResetIn', { time, remaining });
        }
      } else if (harness.ready === false) {
        status = t('chat.newModelUnavailable');
        description = harness.error;
      } else if (harness.checking && harness.ready !== true) {
        status = t('chat.newChecking');
      } else if (model.settingsDisabled) {
        status = t('chat.newModelUnavailable');
        description = t('chat.newModelDisabledSettings');
      } else if (disabled) {
        status = t('chat.newModelUnavailable');
        description = t('chat.newAvailabilityUnknown');
      } else if (harness.checkFailed && harness.ready !== true) {
        description = harness.error;
      }
      // A real model gets a readable name, an effort pill and its raw id as a muted line;
      // `label` keeps name + effort so closed triggers and aria still tell variants apart.
      const display = model.value ? formatModelDisplay(model.value, model.label) : null;
      const tag = display?.effort ? t(`sdkBlock.effortLevel.${display.effort}`) : '';
      const label = display ? [display.name, tag].filter(Boolean).join(' · ') : model.label;
      // Effort variants of one model collapse into a single picker row with chips.
      const variant = display?.effort ? {
        variantOf: [harness.id, display.id, harness.accountId].filter(Boolean).join('\u0000'),
        variantLabel: t(`sdkBlock.effortShort.${display.effort}`),
        variantRank: EFFORT_DISPLAY_ORDER.indexOf(display.effort),
        isDefault: model.isDefault === true,
      } : {};
      return { value: encodeNewChatModelChoice(harness.id, model.value, harness.accountId), label, ...variant,
        name: display?.name || '', tag, meta: display?.id && display.id !== display.name ? display.id : '',
        group: harness.label, groupMeters: harness.meters, keywords: `${harness.id} ${model.value}`, disabled, status, description,
        modelId: model.modelId || model.value.split('::')[0], strengthModelValue: model.value, params: model.params,
        qualityTier: model.qualityTier, strengthRank: model.strengthRank };
    });
    return sortModelOptionsByStrength(options, locale);
  });
}

// Only relax filters on open. A manual filter change must still show an empty result.
export function revealAvailableModels(picker) {
  if (!picker.favoritesOnly || !picker.availableOnly) return;
  const rows = picker.options || [];
  if (rows.some(row => row.favorite && !row.disabled)) return;
  if (rows.some(row => !row.disabled)) picker.favoritesOnly = false;
  else if (rows.some(row => row.favorite)) picker.availableOnly = false;
}
