/* content/host-theme-early.js
   Runs at document_start on the paste host only. Decides whether (and how) the
   host page is themed and sets `data-fg-host` on <html> before the first paint
   so host-theme.css applies with no white flash.

   `data-fg-host` is deliberately separate from the `data-fg-theme` attribute
   that shared/theme.js uses for the extension's own panel. Keeping them apart
   lets the user turn host-page theming off in the popup without affecting the
   extension UI, and stops theme.js from re-darkening the page.

   Standalone: it reads storage directly and keeps itself in sync through
   storage.onChanged, so it does not depend on shared/theme.js. */

(function () {
  'use strict';

  var HOST = 'paste.fitgirl-repacks.site';
  var HOST_ATTR = 'data-fg-host';
  var THEME_KEY = 'theme_mode';        // keep in sync with shared/theme.js
  var PREFS_KEY = 'user_preferences';  // CONFIG.STORAGE_KEYS.USER_PREFERENCES

  if (typeof location === 'undefined' || location.hostname !== HOST) {
    return;
  }

  var root = document.documentElement;
  var api = typeof browser !== 'undefined' ? browser : chrome;

  var state = { theme: 'auto', hostEnabled: true };

  function systemMode() {
    try {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (e) {
      return 'light';
    }
  }

  function resolved() {
    if (!state.hostEnabled) {
      return 'light';
    }
    return state.theme === 'dark' || state.theme === 'light' ? state.theme : systemMode();
  }

  function apply() {
    root.setAttribute(HOST_ATTR, resolved());
  }

  // First paint: assume the default (host theming on, theme follows the OS).
  // This is synchronous, so the stylesheet matches on the very first paint.
  root.setAttribute(HOST_ATTR, systemMode());

  // Refine from the saved theme and preference.
  function readState() {
    try {
      var request = api.storage.local.get([THEME_KEY, PREFS_KEY]);
      return Promise.resolve(request)
        .then(function (result) {
          var theme = result && result[THEME_KEY];
          var prefs = (result && result[PREFS_KEY]) || {};
          state.theme = theme === 'light' || theme === 'dark' ? theme : 'auto';
          state.hostEnabled = prefs.hostTheme !== false;
          apply();
        })
        .catch(function () {});
    } catch (e) {
      return Promise.resolve();
    }
  }

  readState();

  // Live updates: popup theme toggle (theme_mode) and page-theme switch
  // (user_preferences.hostTheme) both flow through storage.onChanged.
  try {
    api.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local') {
        return;
      }
      if (changes[THEME_KEY]) {
        var v = changes[THEME_KEY].newValue;
        state.theme = v === 'light' || v === 'dark' ? v : 'auto';
      }
      if (changes[PREFS_KEY]) {
        var prefs = changes[PREFS_KEY].newValue || {};
        state.hostEnabled = prefs.hostTheme !== false;
      }
      apply();
    });
  } catch (e) {}

  // Follow the OS while the theme is 'auto'.
  try {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', function () {
      if (state.theme === 'auto') {
        apply();
      }
    });
  } catch (e) {}
})();