// Light/dark mode, shared by every page. Load it in <head> so the right colors are set before the first paint.
// Follows the device setting until the visitor uses the toggle; after that their choice is remembered.
(function () {
  const root = document.documentElement;
  const device = window.matchMedia('(prefers-color-scheme: dark)');
  function saved() {
    try { const t = localStorage.getItem('theme'); return t === 'dark' || t === 'light' ? t : null; } catch (_) { return null; }
  }
  function label() {
    const btn = document.getElementById('themeToggle');
    if (btn) {
      const text = `Switch to ${Theme.isDark() ? 'light' : 'dark'} mode`;
      btn.setAttribute('aria-label', text);
      btn.title = text;
    }
  }
  // Pause transitions while switching so everything changes at once instead of some parts fading behind
  function set(theme) {
    root.classList.add('theme-switching');
    root.dataset.theme = theme;
    label();
    if (document.body) getComputedStyle(document.body).color;
    setTimeout(() => root.classList.remove('theme-switching'), 50);
    window.dispatchEvent(new Event('themechange'));
  }
  function apply() {
    const next = saved() || (device.matches ? 'dark' : 'light');
    if (next !== root.dataset.theme) set(next);
  }
  const Theme = {
    isDark: () => root.dataset.theme === 'dark',
    toggle() {
      const next = Theme.isDark() ? 'light' : 'dark';
      try { localStorage.setItem('theme', next); } catch (_) {}
      set(next);
    }
  };
  window.Theme = Theme;
  apply();
  document.addEventListener('DOMContentLoaded', label);
  device.addEventListener('change', apply);
  window.addEventListener('storage', e => { if (e.key === 'theme' || e.key === null) apply(); });
})();
