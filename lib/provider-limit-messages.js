/**
 * Provider says the account is out of credit (DeepSeek "Insufficient Balance",
 * OpenAI/OpenRouter "insufficient_quota" / 402). Account-wide, not per model.
 *
 * @param {unknown} message
 * @returns {boolean}
 */
export function isInsufficientBalanceMessage(message) {
  const text = String(message || '').toLowerCase();
  return /insufficient[\s_-]+(?:balance|funds|credits?|quota)|payment\s+required|out\s+of\s+credits?|credit\s+balance\s+is\s+too\s+low|billing\s+(?:hard\s+)?limit|exceeded\s+your\s+current\s+quota|insufficient_quota|requires\s+more\s+credits|can\s+only\s+afford|arrearage|overdue[\s-]+payment|account\s+(?:is\s+)?(?:suspended|in\s+arrears)|low\s+balance|no\s+credits?\s+(?:left|remaining)|add\s+(?:more\s+)?credits?|top\s+up/.test(text)
    || /(?:status|http|code|error)\D{0,6}402\b/.test(text);
}

/**
 * Provider rejects the model id itself (CodeBuddy `400 model [x] service info
 * not found`, OpenAI-style `model_not_found`) or the account's plan does not
 * include it. Not a quota problem: the same
 * id keeps failing until the account or catalog changes, so the picker must
 * stop choosing it instead of burning one run per attempt.
 *
 * @param {unknown} message
 * @returns {boolean}
 */
export function isModelUnavailableMessage(message) {
  const text = String(message || '').toLowerCase();
  // Quota and balance wording wins: those errors have their own lockout scope.
  if (isUsageLimitMessage(text)) return false;
  // Every pattern names the model: a bare "service info not found" can come
  // from a local tool or MCP server and must not lock a working model.
  return /\bmodel\s+\[[^\]]+\]\s+service\s+info\s+not\s+found|\bmodel_not_found\b|\bmodel\s+\[[^\]]+\]\s+(?:is\s+)?not\s+(?:found|supported|available)/.test(text)
    // Plan does not cover the id (Z.ai coding plan, Codex with a ChatGPT account).
    || /subscription\s+plan\s+does\s+not\s+(?:yet\s+)?include\s+access\s+to|\bmodel\s+is\s+not\s+supported\s+when\s+using/.test(text)
    // Codex: "The selected model may not be available on this ChatGPT account."
    || /\bselected\s+model\s+(?:may\s+)?not\s+(?:be\s+)?available\b/.test(text);
}

export function isUsageLimitMessage(message) {
  const text = String(message || '').toLowerCase();
  if (isInsufficientBalanceMessage(text)) return true;
  // Antigravity: "Individual quota reached. Please upgrade your subscription…".
  return /usage\s+limit|session\s+limit|quota\s+(?:has\s+been\s+)?exhausted|\bquota\s+reached\b|rate\s+limit|too many requests|resource[_ ]exhausted/.test(text)
    || /\b429\b/.test(text);
}
