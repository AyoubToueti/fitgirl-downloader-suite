// popup/popup.js
// Popup script for FitGirl Downloader Extension

// Cross-browser API compatibility
const browserAPI = typeof browser !== 'undefined' ? browser : chrome;

// Inline SVG icons from shared/icons.js
function popupIcon(name, sizeClass) {
  if (typeof FitGirlIcons !== 'undefined' && typeof FitGirlIcons.icon === 'function') {
    return FitGirlIcons.icon(name, sizeClass);
  }
  return '';
}

// Extension-styled confirmation, replacing the browser's built-in dialog.
async function confirmDialog(options) {
  if (typeof FitGirlDialog !== 'undefined' && typeof FitGirlDialog.confirm === 'function') {
    return FitGirlDialog.confirm(options);
  }
  return window.confirm(options.message || 'Are you sure?');
}

// Performance utilities
const perfUtils = {
  // Debounce function to limit rapid calls
  debounce: (func, wait) => {
    let timeout;
    return function executedFunction(...args) {
      const later = () => {
        clearTimeout(timeout);
        func(...args);
      };
      clearTimeout(timeout);
      timeout = setTimeout(later, wait);
    };
  },
  
  // Throttle function to limit execution rate
  throttle: (func, limit) => {
    let inThrottle;
    return function(...args) {
      if (!inThrottle) {
        func.apply(this, args);
        inThrottle = true;
        setTimeout(() => inThrottle = false, limit);
      }
    };
  },
  
  // Batch DOM updates
  batchUpdate: (callback) => {
    if ('requestIdleCallback' in window) {
      requestIdleCallback(callback);
    } else {
      setTimeout(callback, 0);
    }
  }
};

// DOM Elements - Cached after DOMContentLoaded
let elements = {};

function cacheElements() {
  elements = {
    totalDownloads: document.getElementById('total-downloads'),
    successfulDownloads: document.getElementById('successful-downloads'),
    failedDownloads: document.getElementById('failed-downloads'),
    progressSection: document.getElementById('progress-section'),
    progressFill: document.getElementById('progress-fill'),
    progressPercentage: document.getElementById('progress-percentage'),
    progressText: document.getElementById('progress-text'),
    pauseState: document.getElementById('pause-state'),
    pauseDetails: document.getElementById('pause-details'),
    resumeBtn: document.getElementById('resume-btn'),
    retryAllBtn: document.getElementById('retry-all-btn'),
    failedCountBadge: document.getElementById('failed-count-badge'),
    viewFailedBtn: document.getElementById('view-failed-btn'),
    clearLogsBtn: document.getElementById('clear-logs-btn'),
    failedList: document.getElementById('failed-list'),
    failedItems: document.getElementById('failed-items'),
    closeFailedList: document.getElementById('close-failed-list'),
    statusMessage: document.getElementById('status-message'),
    lastUpdated: document.getElementById('last-updated'),
    fitgirlUiSettings: document.getElementById('fitgirl-ui-settings'),
    fitgirlUiModeModal: document.getElementById('fitgirl-ui-mode-modal'),
    fitgirlUiModeInline: document.getElementById('fitgirl-ui-mode-inline'),
    fitgirlUiModeStatus: document.getElementById('fitgirl-ui-mode-status'),
    fitgirlUiModeInputs: Array.from(document.querySelectorAll('input[name="fitgirl-ui-mode"]')),
    fuckingfastUiSettings: document.getElementById('fuckingfast-ui-settings'),
    fuckingfastUiModeModal: document.getElementById('fuckingfast-ui-mode-modal'),
    fuckingfastUiModeInline: document.getElementById('fuckingfast-ui-mode-inline'),
    fuckingfastUiModeStatus: document.getElementById('fuckingfast-ui-mode-status'),
    fuckingfastUiModeInputs: Array.from(document.querySelectorAll('input[name="fuckingfast-ui-mode"]')),
    dlMethodNative: document.getElementById('dl-method-native'),
    dlMethodApi: document.getElementById('dl-method-api'),
    dlMethodStatus: document.getElementById('dl-method-status'),
    dlMethodInputs: Array.from(document.querySelectorAll('input[name="dl-method"]')),
    hostThemeToggle: document.getElementById('host-theme-toggle'),
    hostThemeStatus: document.getElementById('host-theme-status'),
    themeToggle: document.getElementById('theme-toggle'),
    updateBanner: document.getElementById('update-banner'),
    updateVersionLine: document.getElementById('update-version-line'),
    updateViewBtn: document.getElementById('update-view-btn'),
    updateDismissBtn: document.getElementById('update-dismiss-btn')
  };

  if (typeof FitGirlTheme !== 'undefined' && typeof FitGirlTheme.bindToggle === 'function') {
    FitGirlTheme.bindToggle(elements.themeToggle);
  }
}

// Storage keys (from config)
const STORAGE_KEYS = {
  COMPLETED_URLS: 'completed_urls',
  FAILED_URLS: 'failed_urls',
  PAUSE_STATE: 'pause_state',
  DOWNLOAD_STATS: 'download_stats',
  USER_PREFERENCES: (typeof CONFIG !== 'undefined' && CONFIG.STORAGE_KEYS?.USER_PREFERENCES) || 'user_preferences'
};

// Cache written by the background `checkForUpdate` handler.
const UPDATE_CHECK_KEY = 'update_check';

const UI_MODES = {
  MODAL: (typeof CONFIG !== 'undefined' && CONFIG.UI_MODES?.MODAL) || 'modal',
  INLINE: (typeof CONFIG !== 'undefined' && CONFIG.UI_MODES?.INLINE) || 'inline'
};

const DEFAULT_UI_MODE = (typeof CONFIG !== 'undefined' && CONFIG.DEFAULT_UI_MODE) || UI_MODES.MODAL;

const UI_MODE_PREFERENCE_KEYS = (typeof CONFIG !== 'undefined' && CONFIG.UI_MODE_PREFERENCE_KEYS) || {
  DEFAULT: 'uiMode',
  FITGIRL: 'fitgirlUiMode',
  FUCKINGFAST: 'fuckingfastUiMode'
};

const DOWNLOAD_METHODS = {
  NATIVE: (typeof CONFIG !== 'undefined' && CONFIG.DOWNLOAD_METHODS?.NATIVE) || 'native',
  API: (typeof CONFIG !== 'undefined' && CONFIG.DOWNLOAD_METHODS?.API) || 'api'
};

const DEFAULT_DOWNLOAD_METHOD =
  (typeof CONFIG !== 'undefined' && CONFIG.DEFAULT_DOWNLOAD_METHOD) || DOWNLOAD_METHODS.NATIVE;

// Initialize popup
async function init() {
  console.log('FitGirl Downloader: Popup initializing...');
  
  // Cache DOM elements first
  cacheElements();
  
  // Load data in parallel
  await Promise.all([
    loadStats(),
    checkPauseState(),
    loadUIModePreference(),
    showUIModeControlsForActiveTab(),
    loadDownloadMethodPreference(),
    loadHostThemePreference(),
    loadUpdateState()
  ]);
  
  bindEventHandlers();

  // Non-blocking: the banner above already rendered from cache.
  checkForUpdate();
  
  // Listen for storage changes with debouncing
  const debouncedStorageHandler = perfUtils.debounce((changes, area) => {
    if (area === 'local') {
      handleStorageChange(changes);
    }
  }, 300);
  
  browserAPI.storage.onChanged.addListener(debouncedStorageHandler);
  
  console.log('FitGirl Downloader: Popup initialized');
}

// Load statistics from storage
async function loadStats() {
  try {
    const keys = [
      STORAGE_KEYS.COMPLETED_URLS,
      STORAGE_KEYS.FAILED_URLS,
      STORAGE_KEYS.DOWNLOAD_STATS
    ];
    
    const result = await browserAPI.storage.local.get(keys);
    const completedUrls = result[STORAGE_KEYS.COMPLETED_URLS] || [];
    const failedUrls = result[STORAGE_KEYS.FAILED_URLS] || [];
    const stats = result[STORAGE_KEYS.DOWNLOAD_STATS] || {
      totalDownloads: 0,
      successfulDownloads: 0,
      failedDownloads: 0,
      lastUpdated: null
    };

    // Update UI
    updateStatsUI(stats, completedUrls.length, failedUrls.length);
    updateFailedList(failedUrls);
  } catch (error) {
    console.error('Error loading stats:', error);
    showStatus('Error loading statistics', 'error');
  }
}

// Update statistics UI
function updateStatsUI(stats, completedCount, failedCount) {
  elements.totalDownloads.textContent = stats.totalDownloads || 0;
  elements.successfulDownloads.textContent = completedCount;
  elements.failedDownloads.textContent = failedCount;
  
  // Update failed count badge
  if (failedCount > 0) {
    elements.failedCountBadge.textContent = failedCount;
    elements.failedCountBadge.style.display = 'inline-block';
    elements.retryAllBtn.disabled = false;
  } else {
    elements.failedCountBadge.style.display = 'none';
    elements.retryAllBtn.disabled = true;
  }
  
  // Update last updated time
  if (stats.lastUpdated) {
    elements.lastUpdated.textContent = `Updated ${formatTimestamp(stats.lastUpdated)}`;
  }
}

// Check pause state
async function checkPauseState() {
  try {
    const result = await browserAPI.storage.local.get([STORAGE_KEYS.PAUSE_STATE]);
    const pauseState = result[STORAGE_KEYS.PAUSE_STATE];

    if (pauseState?.isPaused) {
      // Check if expired
      const isExpired = isPauseExpired(pauseState.pausedAt);

      if (isExpired) {
        // Clear expired pause state
        await browserAPI.storage.local.set({ [STORAGE_KEYS.PAUSE_STATE]: null });
        elements.pauseState.style.display = 'none';
      } else {
        // Show pause state
        showPauseState(pauseState);
      }
    } else {
      elements.pauseState.style.display = 'none';
    }
  } catch (error) {
    console.error('Error checking pause state:', error);
  }
}

// Show pause state
function showPauseState(pauseState) {
  elements.pauseState.style.display = 'flex';
  
  const pageUrl = new URL(pauseState.pageUrl);
  const pageName = pageUrl.pathname.split('/').findLast(Boolean) || 'Unknown';
  const timeAgo = formatTimestamp(pauseState.pausedAt);
  
  elements.pauseDetails.textContent = `Paused ${timeAgo} on ${pageName}`;
  
  elements.resumeBtn.onclick = async () => {
    // Navigate to the paused page, then close the popup.
    try {
      await browserAPI.tabs.create({ url: pauseState.pageUrl });
    } catch (error) {
      console.error('Error opening paused page:', error);
    }
    window.close();
  };
}

// Update failed URLs list (optimized with DocumentFragment and delegation)
function updateFailedList(failedUrls) {
  if (!failedUrls || failedUrls.length === 0) {
    elements.failedItems.innerHTML = '<p class="no-failed">No failed downloads</p>';
    return;
  }
  
  // Use DocumentFragment for better performance
  const fragment = document.createDocumentFragment();
  
  failedUrls.forEach((failed, index) => {
    const url = typeof failed === 'string' ? failed : failed.url;
    const error = typeof failed === 'object' ? failed.error : 'Unknown error';
    const timestamp = typeof failed === 'object' ? failed.timestamp : null;
    
    const item = document.createElement('div');
    item.className = 'failed-item';
    item.innerHTML = `
      <div class="failed-item-header">
        <span class="failed-item-number">#${index + 1}</span>
        <span class="failed-item-time">${timestamp ? formatTimestamp(timestamp) : ''}</span>
      </div>
      <div class="failed-item-url">${escapeHtml(url)}</div>
      <div class="failed-item-error">${escapeHtml(error)}</div>
      <button class="btn btn-xs btn-retry-single" data-url="${url}">
        ${popupIcon('retry', 'fg-icon-sm')}
        <span>Retry</span>
      </button>
    `;
    
    fragment.appendChild(item);
  });
  
  // Clear and append all at once
  elements.failedItems.innerHTML = '';
  elements.failedItems.appendChild(fragment);
  
  // Use event delegation instead of individual listeners
  if (!elements.failedItems.dataset.delegated) {
    elements.failedItems.addEventListener('click', (e) => {
      const retryBtn = e.target.closest('.btn-retry-single');
      if (retryBtn) {
        const url = retryBtn.dataset.url;
        retryFailedUrl(url);
      }
    });
    elements.failedItems.dataset.delegated = 'true';
  }
}

// Bind event handlers (with guard against multiple bindings)
function bindEventHandlers() {
  // Guard against multiple bindings
  if (elements.retryAllBtn.dataset.bound) return;
  
  // Retry all failed button
  elements.retryAllBtn.addEventListener('click', retryAllFailed, { once: false });
  elements.retryAllBtn.dataset.bound = 'true';
  
  // View failed button
  elements.viewFailedBtn.addEventListener('click', () => {
    elements.failedList.style.display = 'block';
  }, { once: false });
  elements.viewFailedBtn.dataset.bound = 'true';
  
  // Close failed list button
  elements.closeFailedList.addEventListener('click', () => {
    elements.failedList.style.display = 'none';
  }, { once: false });
  elements.closeFailedList.dataset.bound = 'true';
  
  // Clear logs button
  elements.clearLogsBtn.addEventListener('click', clearLogs, { once: false });
  elements.clearLogsBtn.dataset.bound = 'true';

  // UI mode controls
  [
    { inputs: elements.fitgirlUiModeInputs, site: 'fitgirl' },
    { inputs: elements.fuckingfastUiModeInputs, site: 'fuckingfast' }
  ].forEach(({ inputs, site }) => {
    inputs.forEach((input) => {
      if (input.dataset.bound) return;
      input.addEventListener('change', (event) => {
        if (event.target.checked) {
          saveUIModePreference(site, event.target.value);
        }
      });
      input.dataset.bound = 'true';
    });
  });

  // Download delivery controls
  elements.dlMethodInputs.forEach((input) => {
    if (input.dataset.bound) return;
    input.addEventListener('change', (event) => {
      if (event.target.checked) {
        saveDownloadMethodPreference(event.target.value);
      }
    });
    input.dataset.bound = 'true';
  });

  // Host-page theme (FitGirl main site + paste dark mode)
  if (elements.hostThemeToggle && !elements.hostThemeToggle.dataset.bound) {
    elements.hostThemeToggle.addEventListener('change', (event) => {
      saveHostThemePreference(event.target.checked);
    });
    elements.hostThemeToggle.dataset.bound = 'true';
  }

  // Update notice controls
  if (elements.updateViewBtn && !elements.updateViewBtn.dataset.bound) {
    elements.updateViewBtn.addEventListener('click', openUpdateRelease);
    elements.updateViewBtn.dataset.bound = 'true';
  }

  if (elements.updateDismissBtn && !elements.updateDismissBtn.dataset.bound) {
    elements.updateDismissBtn.addEventListener('click', () => {
      dismissUpdate(shownUpdateVersion).catch(() => {});
    });
    elements.updateDismissBtn.dataset.bound = 'true';
  }
}

async function showUIModeControlsForActiveTab() {
  try {
    const tabs = await browserAPI.tabs.query({ active: true, currentWindow: true });
    const activeUrl = tabs?.[0]?.url;
    const hostname = activeUrl ? new URL(activeUrl).hostname : '';
    const isFitGirl = hostname === 'fitgirl-repacks.site';
    const isFuckingFast = hostname === 'fuckingfast.co' ||
      hostname.endsWith('.fuckingfast.co') ||
      hostname === 'paste.fitgirl-repacks.site';

    if (elements.fitgirlUiSettings) {
      elements.fitgirlUiSettings.hidden = !isFitGirl;
    }
    if (elements.fuckingfastUiSettings) {
      elements.fuckingfastUiSettings.hidden = !isFuckingFast;
    }
  } catch (error) {
    console.error('Error detecting active site for UI settings:', error);
    if (elements.fitgirlUiSettings) elements.fitgirlUiSettings.hidden = true;
    if (elements.fuckingfastUiSettings) elements.fuckingfastUiSettings.hidden = true;
  }
}

function normalizeUIMode(mode) {
  if (mode === UI_MODES.INLINE) return UI_MODES.INLINE;
  return UI_MODES.MODAL;
}

function applyUIModeToUI(site, mode) {
  const normalized = normalizeUIMode(mode);
  const isFitGirl = site === 'fitgirl';
  const modalInput = isFitGirl ? elements.fitgirlUiModeModal : elements.fuckingfastUiModeModal;
  const inlineInput = isFitGirl ? elements.fitgirlUiModeInline : elements.fuckingfastUiModeInline;
  if (modalInput) {
    modalInput.checked = normalized === UI_MODES.MODAL;
  }
  if (inlineInput) {
    inlineInput.checked = normalized === UI_MODES.INLINE;
  }
}

async function getStorageViaBackground(keys) {
  try {
    const response = await browserAPI.runtime.sendMessage({
      action: 'getStorage',
      keys
    });

    if (response?.success) {
      return response.data || {};
    }
  } catch (error) {
    console.error('Popup getStorage via background failed:', error);
  }

  return {};
}

async function setStorageViaBackground(data) {
  const response = await browserAPI.runtime.sendMessage({
    action: 'setStorage',
    data
  });

  if (!response?.success) {
    throw new Error((response?.error) || 'Storage save failed');
  }
}

async function loadUIModePreference() {
  const storage = await getStorageViaBackground([STORAGE_KEYS.USER_PREFERENCES]);
  const prefs = storage[STORAGE_KEYS.USER_PREFERENCES] || {};
  const defaultMode = prefs[UI_MODE_PREFERENCE_KEYS.DEFAULT] ?? DEFAULT_UI_MODE;
  applyUIModeToUI('fitgirl', prefs[UI_MODE_PREFERENCE_KEYS.FITGIRL] ?? defaultMode);
  applyUIModeToUI('fuckingfast', prefs[UI_MODE_PREFERENCE_KEYS.FUCKINGFAST] ?? defaultMode);
}

function normalizeDownloadMethod(method) {
  if (method === DOWNLOAD_METHODS.API) return DOWNLOAD_METHODS.API;
  return DOWNLOAD_METHODS.NATIVE;
}

function applyDownloadMethodToUI(method) {
  const normalized = normalizeDownloadMethod(method);
  if (elements.dlMethodNative) {
    elements.dlMethodNative.checked = normalized === DOWNLOAD_METHODS.NATIVE;
  }
  if (elements.dlMethodApi) {
    elements.dlMethodApi.checked = normalized === DOWNLOAD_METHODS.API;
  }
}

function applyHostThemeToUI(enabled) {
  if (elements.hostThemeToggle) {
    elements.hostThemeToggle.checked = enabled;
  }
}

async function loadHostThemePreference() {
  const storage = await getStorageViaBackground([STORAGE_KEYS.USER_PREFERENCES]);
  const prefs = storage[STORAGE_KEYS.USER_PREFERENCES] || {};
  applyHostThemeToUI(prefs.hostTheme !== false);
}

async function saveHostThemePreference(enabled) {
  const next = !!enabled;

  try {
    const storage = await getStorageViaBackground([STORAGE_KEYS.USER_PREFERENCES]);
    const prefs = storage[STORAGE_KEYS.USER_PREFERENCES] || {};
    const nextPrefs = {
      ...prefs,
      hostTheme: next
    };

    await setStorageViaBackground({
      [STORAGE_KEYS.USER_PREFERENCES]: nextPrefs
    });

    applyHostThemeToUI(next);

    if (elements.hostThemeStatus) {
      elements.hostThemeStatus.textContent = next ?
        'FitGirl and paste pages follow the extension theme.' :
        'FitGirl and paste pages keep their own theme.';
    }
    showStatus(next ? 'Page theme enabled' : 'Page theme disabled', 'success');
  } catch (error) {
    console.error('Error saving host theme preference:', error);
    if (elements.hostThemeStatus) {
      elements.hostThemeStatus.textContent = 'Failed to save. Try again.';
    }
    showStatus('Failed to save page theme', 'error');
  }
}

async function loadDownloadMethodPreference() {
  const storage = await getStorageViaBackground([STORAGE_KEYS.USER_PREFERENCES]);
  const prefs = storage[STORAGE_KEYS.USER_PREFERENCES] || {};
  applyDownloadMethodToUI(normalizeDownloadMethod(prefs.downloadMethod));
}

async function saveDownloadMethodPreference(method) {
  const normalized = normalizeDownloadMethod(method);

  try {
    const storage = await getStorageViaBackground([STORAGE_KEYS.USER_PREFERENCES]);
    const prefs = storage[STORAGE_KEYS.USER_PREFERENCES] || {};
    const nextPrefs = {
      ...prefs,
      downloadMethod: normalized
    };

    await setStorageViaBackground({
      [STORAGE_KEYS.USER_PREFERENCES]: nextPrefs
    });

    applyDownloadMethodToUI(normalized);

    if (elements.dlMethodStatus) {
      elements.dlMethodStatus.textContent = normalized === DOWNLOAD_METHODS.NATIVE ?
        'Hand-off enabled: your download manager hook intercepts the next download.' :
        'Browser downloader enabled (chrome.downloads API).';
    }
    showStatus('Download delivery saved', 'success');
  } catch (error) {
    console.error('Error saving download method:', error);
    applyDownloadMethodToUI(DEFAULT_DOWNLOAD_METHOD);
    if (elements.dlMethodStatus) {
      elements.dlMethodStatus.textContent = 'Failed to save. Try again.';
    }
    showStatus('Failed to save download delivery', 'error');
  }
}

async function reloadSiteTabsAfterModeSwitch(site) {
  if (!browserAPI.tabs?.query || !browserAPI.tabs.reload) {
    return false;
  }

  try {
    // Promise-based on both engines. Callback style would never settle in
    // Firefox, hanging the saveUIModePreference() await below.
    const urlPatterns = site === 'fitgirl'
      ? ['https://fitgirl-repacks.site/*']
      : [
          'https://fuckingfast.co/*',
          'https://*.fuckingfast.co/*',
          'https://paste.fitgirl-repacks.site/*'
        ];
    const tabs = await browserAPI.tabs.query({ url: urlPatterns });
    const targetTabs = (tabs || []).filter((tab) => tab.id !== undefined);
    if (targetTabs.length === 0) {
      return null;
    }

    const results = await Promise.allSettled(
      targetTabs.map((tab) => browserAPI.tabs.reload(tab.id, {}))
    );
    const failedCount = results.filter((result) => result.status === 'rejected').length;
    if (failedCount > 0) {
      console.error(`Failed to reload ${failedCount} ${site} tab(s) after changing UI mode`);
    }
    return failedCount === 0;
  } catch (error) {
    console.error('Error reloading site tabs after UI mode change:', error);
    return false;
  }
}

async function saveUIModePreference(site, mode) {
  const normalizedMode = normalizeUIMode(mode);
  const preferenceKey = site === 'fitgirl'
    ? UI_MODE_PREFERENCE_KEYS.FITGIRL
    : UI_MODE_PREFERENCE_KEYS.FUCKINGFAST;
  const statusElement = site === 'fitgirl'
    ? elements.fitgirlUiModeStatus
    : elements.fuckingfastUiModeStatus;
  const siteLabel = site === 'fitgirl' ? 'FitGirl' : 'Fuckingfast';
  let previousMode = DEFAULT_UI_MODE;

  try {
    const storage = await getStorageViaBackground([STORAGE_KEYS.USER_PREFERENCES]);
    const prefs = storage[STORAGE_KEYS.USER_PREFERENCES] || {};
    previousMode = normalizeUIMode(
      prefs[preferenceKey] ?? prefs[UI_MODE_PREFERENCE_KEYS.DEFAULT] ?? DEFAULT_UI_MODE
    );
    const nextPrefs = {
      ...prefs,
      [preferenceKey]: normalizedMode
    };

    await setStorageViaBackground({
      [STORAGE_KEYS.USER_PREFERENCES]: nextPrefs
    });

    applyUIModeToUI(site, normalizedMode);
    const reloadResult = await reloadSiteTabsAfterModeSwitch(site);
    const modeLabel = normalizedMode === UI_MODES.MODAL ? 'Button UI' : 'Inline UI';

    if (statusElement) {
      statusElement.textContent = reloadResult === true
        ? `Saved: ${modeLabel}. Open ${siteLabel} tabs reloaded.`
        : reloadResult === null
          ? `Saved: ${modeLabel} for ${siteLabel}. Applies when you open that site.`
          : `Saved: ${modeLabel}. Reload the ${siteLabel} page to apply.`;
    }
    showStatus(reloadResult === true ? `${siteLabel} UI mode saved and page reloaded` : `${siteLabel} UI mode saved`, 'success');
  } catch (error) {
    console.error('Error saving ui mode:', error);
    applyUIModeToUI(site, previousMode);
    if (statusElement) {
      statusElement.textContent = 'Failed to save mode. Try again.';
    }
    showStatus(`Failed to save ${siteLabel} UI mode`, 'error');
  }
}

// Retry all failed downloads
async function retryAllFailed() {
  try {
    showStatus('Retrying all failed downloads...', 'info');
    
    const result = await browserAPI.storage.local.get([STORAGE_KEYS.FAILED_URLS]);
    const failedUrls = result[STORAGE_KEYS.FAILED_URLS] || [];

    if (failedUrls.length === 0) {
      showStatus('No failed downloads to retry', 'info');
      return;
    }

    // Retry happens on the download page, where the content script can act.
    showStatus(`${failedUrls.length} failed downloads found. Please visit the download page to retry.`, 'info');

    const firstFailed = typeof failedUrls[0] === 'string' ? failedUrls[0] : failedUrls[0].url;
    const shouldOpen = await confirmDialog({
      title: 'Retry failed downloads',
      message: 'Open the download page to retry the failed downloads?',
      confirmLabel: 'Open page',
      cancelLabel: 'Cancel'
    });
    if (shouldOpen) {
      // Try to extract the page URL from the download URL
      const pageUrl = extractPageUrl(firstFailed);
      await browserAPI.tabs.create({ url: pageUrl });
      window.close();
    }
  } catch (error) {
    console.error('Error retrying failed downloads:', error);
    showStatus('Error retrying downloads', 'error');
  }
}

// Retry single failed URL
async function retryFailedUrl(url) {
  try {
    showStatus(`Retrying ${getFilenameFromUrl(url)}...`, 'info');
    
    // Extract page URL and open it
    const pageUrl = extractPageUrl(url);
    browserAPI.tabs.create({ url: pageUrl });
    window.close();
  } catch (error) {
    console.error('Error retrying URL:', error);
    showStatus('Error retrying download', 'error');
  }
}

// Clear all logs
async function clearLogs() {
  const confirmed = await confirmDialog({
    title: 'Clear download logs',
    message: 'This removes the completed history, the failed list and the counters. This cannot be undone.',
    confirmLabel: 'Clear logs',
    cancelLabel: 'Cancel',
    danger: true
  });

  if (!confirmed) return;
  
  try {
    const clearData = {
      [STORAGE_KEYS.COMPLETED_URLS]: [],
      [STORAGE_KEYS.FAILED_URLS]: [],
      [STORAGE_KEYS.DOWNLOAD_STATS]: {
        totalDownloads: 0,
        successfulDownloads: 0,
        failedDownloads: 0,
        lastUpdated: Date.now()
      }
    };
    
    await browserAPI.storage.local.set(clearData);
    showStatus('Logs cleared successfully', 'success');
    await loadStats();

    // Clear badge
    await browserAPI.action.setBadgeText({ text: '' });
  } catch (error) {
    console.error('Error clearing logs:', error);
    showStatus('Error clearing logs', 'error');
  }
}

// Handle storage changes
function handleStorageChange(changes) {
  if (changes[STORAGE_KEYS.DOWNLOAD_STATS] || 
      changes[STORAGE_KEYS.COMPLETED_URLS] || 
      changes[STORAGE_KEYS.FAILED_URLS]) {
    loadStats();
  }
  
  if (changes[STORAGE_KEYS.PAUSE_STATE]) {
    checkPauseState();
  }

  if (changes[UPDATE_CHECK_KEY]) {
    const next = changes[UPDATE_CHECK_KEY].newValue;
    renderUpdateBanner(next);
  }
}

/* ------------------------------------------------------------------ *
 * Update notice
 *
 * Chrome cannot auto-update an unpacked extension. The background checks
 * GitHub at most once a day and caches the result; this renders from the
 * cache immediately and refreshes silently in the background.
 * ------------------------------------------------------------------ */

function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function currentVersion() {
  try {
    return browserAPI.runtime.getManifest().version;
  } catch (e) {
    return '0';
  }
}

// Version currently advertised by the banner, kept so dismiss does not have to
// parse it back out of the label.
let shownUpdateVersion = null;

function renderUpdateBanner(cache) {
  const banner = elements.updateBanner;
  if (!banner) return;

  const latest = cache && cache.latestVersion;
  const dismissed = cache && cache.dismissedVersion;
  const isNewer = latest && compareVersions(latest, currentVersion()) > 0;

  if (!isNewer || latest === dismissed) {
    banner.style.display = 'none';
    shownUpdateVersion = null;
    return;
  }

  shownUpdateVersion = latest;
  if (elements.updateVersionLine) {
    elements.updateVersionLine.textContent = 'Version ' + latest + ' is available';
  }
  banner.style.display = 'flex';
}

async function loadUpdateState() {
  try {
    const result = await browserAPI.storage.local.get([UPDATE_CHECK_KEY]);
    renderUpdateBanner(result[UPDATE_CHECK_KEY]);
  } catch (error) {
    console.error('Error loading update state:', error);
  }
}

function checkForUpdate() {
  // Fire and forget: a failure here must never be visible to the user.
  browserAPI.runtime.sendMessage({ action: 'checkForUpdate' })
    .then((response) => {
      if (response && response.success && response.data) {
        renderUpdateBanner(response.data);
      }
    })
    .catch(() => {});
}

async function dismissUpdate(latestVersion) {
  try {
    const result = await browserAPI.storage.local.get([UPDATE_CHECK_KEY]);
    const cache = result[UPDATE_CHECK_KEY] || {};
    cache.dismissedVersion = latestVersion || null;
    await setStorageViaBackground({ [UPDATE_CHECK_KEY]: cache });
    renderUpdateBanner(cache);
  } catch (error) {
    console.error('Error dismissing update:', error);
  }
}

async function openUpdateRelease() {
  try {
    const result = await browserAPI.storage.local.get([UPDATE_CHECK_KEY]);
    const url = (result[UPDATE_CHECK_KEY] || {}).releaseUrl;
    if (!url) return;
    await browserAPI.tabs.create({ url });
  } catch (error) {
    console.error('Could not open the release page:', error);
  } finally {
    window.close();
  }
}

// Show status message
function showStatus(message, type = 'info') {
  elements.statusMessage.textContent = message;
  elements.statusMessage.className = `footer-status status-${type}`;
  
  // Auto-clear after 3 seconds
  setTimeout(() => {
    elements.statusMessage.textContent = 'Ready';
    elements.statusMessage.className = 'footer-status';
  }, 3000);
}

// Utility functions
function formatTimestamp(timestamp) {
  const date = new Date(timestamp);
  const now = new Date();
  const diffMs = now - date;
  const diffMins = Math.floor(diffMs / 60000);
  
  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins} minute${diffMins > 1 ? 's' : ''} ago`;
  
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours} hour${diffHours > 1 ? 's' : ''} ago`;
  
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays} day${diffDays > 1 ? 's' : ''} ago`;
}

function isPauseExpired(pausedAt) {
  const PAUSE_EXPIRATION_TIME = 60 * 60 * 1000; // 1 hour
  const now = Date.now();
  return (now - pausedAt) > PAUSE_EXPIRATION_TIME;
}

function getFilenameFromUrl(url) {
  try {
    const urlObj = new URL(url);
    const pathname = urlObj.pathname;
    const segments = pathname.split('/').filter(s => s);
    return segments[segments.length - 1] || 'unknown';
  } catch (error) {
    const match = url.match(/([^\/#]+)(?=#|$)/);
    return match ? match[1] : 'unknown';
  }
}

function extractPageUrl(downloadUrl) {
  // Try to extract the original page URL from the download URL
  // This is a best-effort approach
  if (downloadUrl.includes('fuckingfast.co')) {
    return downloadUrl.split('/dl/')[0] || downloadUrl;
  }
  return downloadUrl;
}

// Utility: Escape HTML to prevent XSS
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// Initialize on load
document.addEventListener('DOMContentLoaded', init);

// Cleanup on unload to prevent memory leaks
window.addEventListener('beforeunload', () => {
  // Remove listeners if needed
  browserAPI.storage.onChanged.removeListener(handleStorageChange);
});
