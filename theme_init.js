/**
 * NTD Agency - Synchronous Theme Initializer (theme_init.js)
 * Externalized from inline <script> blocks so Chrome Extension MV3 CSP (script-src 'self')
 * executes cleanly without console errors and prevents light/dark theme flash.
 */
(function () {
  try {
    var stored = localStorage.getItem('ntd_theme');
    var t = stored || 'dark';
    var isDark = t === 'dark' || (!stored && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    if (isDark) {
      document.documentElement.classList.add('ntd-dark-theme');
      document.documentElement.style.backgroundColor = '#070b14';
      document.documentElement.style.colorScheme = 'dark';
    } else {
      document.documentElement.classList.remove('ntd-dark-theme');
      document.documentElement.style.backgroundColor = '#f3f5fa';
      document.documentElement.style.colorScheme = 'light';
    }
    var applyBody = function () {
      if (!document.body) return false;
      if (isDark) {
        document.body.classList.add('ntd-dark-theme');
        document.body.style.backgroundColor = '#070b14';
      } else {
        document.body.classList.remove('ntd-dark-theme');
      }
      return true;
    };
    if (!applyBody() && typeof MutationObserver !== 'undefined') {
      new MutationObserver(function (_, obs) {
        if (applyBody()) obs.disconnect();
      }).observe(document.documentElement, { childList: true });
    }
  } catch (_) {}

  // Restore emergency stop button visibility on panel/index if web runner was active
  if (typeof document !== 'undefined') {
    var showStopBtnIfRunning = function () {
      try {
        if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('ntd_web_running') === 'true') {
          var b = document.getElementById('stopAllBtn');
          if (b) b.style.display = 'inline-flex';
        }
      } catch (_) {}
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', showStopBtnIfRunning, { once: true });
    } else {
      showStopBtnIfRunning();
    }
  }
})();
