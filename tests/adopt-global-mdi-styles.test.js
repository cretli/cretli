import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectMdiCssText } from '../app_front/lib/adoptGlobalMdiStyles.js';

const rule = (selectorText, body = 'content: "x";') => ({ selectorText, cssText: `${selectorText} { ${body} }` });

test('collectMdiCssText copies only .mdi class rules', () => {
  const sheets = [
    { cssRules: [{ cssText: '@font-face { font-family: "Material Design Icons"; }' }, rule('.mdi::before, .mdi-set'), rule('.mdi-check-circle::before'), rule('.mdict'), rule('.button')] },
    { cssRules: [rule('.todo-row .mdi')] },
  ];
  const { cssText, count } = collectMdiCssText(sheets);
  assert.equal(count, 3);
  assert.match(cssText, /\.mdi::before, \.mdi-set/);
  assert.match(cssText, /\.mdi-check-circle::before/);
  assert.match(cssText, /\.todo-row \.mdi/);
  assert.doesNotMatch(cssText, /@font-face|\.mdict|\.button/);
});

test('collectMdiCssText skips sheets whose rules cannot be read', () => {
  const crossOrigin = { get cssRules() { throw new Error('SecurityError'); } };
  const { count } = collectMdiCssText([crossOrigin, { cssRules: null }, { cssRules: [rule('.mdi-spin::before')] }]);
  assert.equal(count, 1);
});
