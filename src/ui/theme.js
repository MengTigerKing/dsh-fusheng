// Apply the saved palette before the first paint, including the collapsed avatar.
(() => {
  const key = 'dsh-voice-agent.theme.v1';
  const root = document.documentElement;
  let theme = 'light';
  try {
    if (localStorage.getItem(key) === 'dark') theme = 'dark';
  } catch { /* The light palette also works without storage. */ }
  root.dataset.theme = theme;

  document.addEventListener('DOMContentLoaded', () => {
    const picker = document.querySelector('#themePicker');
    for (const option of picker.querySelectorAll('input[name="theme"]')) {
      option.checked = option.value === theme;
      option.addEventListener('change', () => {
        if (!option.checked) return;
        root.dataset.theme = option.value;
        try {
          localStorage.setItem(key, option.value);
        } catch {
          document.querySelector('#themeNote').textContent = '主题仅本次生效';
        }
      });
    }
  }, { once: true });
})();
