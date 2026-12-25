// Serialized into a single top-level document. Never return field values or submit.
export function fillHumanLogin({ origin, username, password }) {
  if (window !== window.top || location.protocol !== 'https:' || location.origin !== origin) return false;
  const visible = field => field.isConnected && !field.matches(':disabled, [readonly], [inert] *')
    && field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const inputs = () => [...document.querySelectorAll('input')].filter(visible);
  const passwords = () => inputs().filter(field => field.type === 'password');
  const secrets = passwords();
  const [secret, repeat] = secrets;
  if (!secret || secrets.length > 2 || (repeat && repeat.form !== secret.form)) return false;
  // Sign-up: a new password with an optional repeat field, both get the same value.
  // Two fields of a password change (current + new) must never count as one.
  const described = field => [field.name, field.id, field.placeholder, field.getAttribute('aria-label'),
    ...[...(field.labels || [])].map(label => label.textContent)].join(' ');
  const marked = field => field.autocomplete.includes('new-password');
  const current = field => field.autocomplete.includes('current-password')
    || /current|old|obecn|aktualn|star[ea]/i.test(described(field));
  if (repeat && (secrets.some(current) || !(secrets.every(marked)
    || /again|confirm|repeat|re-?(type|enter)|verify|powt[oó]rz|potwierd/i.test(described(repeat))))) return false;
  if (secret.form && new URL(secret.form.action, location.href).origin !== origin) return false;
  const users = inputs().filter(field => field.form === secret.form &&
    ['text', 'email', 'tel'].includes(field.type) &&
    !/one-time-code|new-password/.test(field.autocomplete));
  const named = users.filter(field => field.autocomplete.includes('username') || field.type === 'email'
    || /user|login|email|identifier|account|nicHandle/i.test(field.name + ' ' + field.id));
  const candidates = named.length ? named : users;
  // Password managers fill both card fields. A page without a login field takes the password alone.
  if (username && candidates.length > 1) return false;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  function write(field, value) {
    set.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (username && candidates.length) write(candidates[0], username);
  // A reactive form may have replaced or unmasked the password input.
  const same = () => {
    const now = passwords();
    return location.origin === origin && now.length === secrets.length && now.every((field, i) => field === secrets[i]);
  };
  if (!same()
      || (secret.form && new URL(secret.form.action, location.href).origin !== origin)) return false;
  write(secret, password);
  if (repeat) {
    if (!same()) return false;
    write(repeat, password);
  }
  return true;
}
