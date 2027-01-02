(function() {
'use strict';

const browserAPI = typeof browser !== 'undefined' ? browser : chrome;

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const RETRYABLE_DOWNLOAD_ERRORS = new Set([
  'NETWORK_FAILED',
  'NETWORK_TIMEOUT',
  'NETWORK_DISCONNECTED',
  'NETWORK_SERVER_DOWN',
  'NETWORK_INVALID_REQUEST',
  'SERVER_FAILED',
  'SERVER_BAD_CONTENT',
  'SERVER_NO_RANGE',
  'SERVER_CONTENT_LENGTH_MISMATCH',
  'SERVER_UNREACHABLE',
  'SERVER_FORBIDDEN',
  'SERVER_UNAUTHORIZED',
  'FILE_TRANSIENT_ERROR',
  'CRASH'
]);

function isRetryableHttpStatus(status) {
  return RETRYABLE_HTTP_STATUSES.has(Number(status));
}

function createDownloadError(message, options = {}) {
  const error = new Error(message);
  const status = options.status != null ? Number(options.status) : null;
  error.status = Number.isFinite(status) ? status : null;
  error.retryable = typeof options.retryable === 'boolean'
    ? options.retryable
    : isRetryableHttpStatus(error.status);
  error.retryAfterMs = Number.isFinite(options.retryAfterMs) ? options.retryAfterMs : null;
  error.code = options.code || null;
  error.cancelled = Boolean(options.cancelled);
  return error;
}

const CANCELLED_DOWNLOAD_ERRORS = new Set(['USER_CANCELED', 'USER_SHUTDOWN']);

function createInterruptedDownloadError(item) {
  const code = (item && item.error) || 'UNKNOWN';
  if (CANCELLED_DOWNLOAD_ERRORS.has(code)) {
    return createDownloadError(
      code === 'USER_SHUTDOWN' ? 'Download cancelled (browser closed)' : 'Download cancelled',
      {
        code,
        retryable: false,
        cancelled: true
      }
    );
  }
  const retryable = RETRYABLE_DOWNLOAD_ERRORS.has(code);
  return createDownloadError('Download interrupted (' + code + ')', {
    code,
    retryable
  });
}

function computeRetryDelayMs(attemptsMade, retryAfterMs) {
  const base = Number(CONFIG.DOWNLOAD_RETRY_BASE_MS) || 15000;
  const max = Number(CONFIG.DOWNLOAD_RETRY_MAX_MS) || 180000;
  const jitterRatio = Number(CONFIG.DOWNLOAD_RETRY_JITTER);
  const exponent = Math.max(0, (Number(attemptsMade) || 1) - 1);
  const exponential = Math.min(max, base * Math.pow(2, exponent));
  const jitter = Number.isFinite(jitterRatio) ? Math.max(0, Math.min(1, jitterRatio)) : 0;
  const factor = 1 + ((Math.random() * 2) - 1) * jitter;
  let delay = Math.round(exponential * factor);

  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    delay = Math.max(delay, Math.min(retryAfterMs, 10 * 60 * 1000));
  }

  return Math.max(1000, delay);
}

function formatRetryDelay(ms) {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  if (totalSeconds < 60) {
    return totalSeconds + 's';
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? minutes + 'm ' + seconds + 's' : minutes + 'm';
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const scaled = value / Math.pow(1024, exponent);
  const decimals = scaled >= 10 || exponent === 0 ? 0 : 1;
  return scaled.toFixed(decimals) + ' ' + units[exponent];
}

function formatSpeed(bytesPerSecond) {
  const value = Number(bytesPerSecond);
  if (!Number.isFinite(value) || value <= 0) return '0 B/s';
  return formatBytes(value) + '/s';
}

class FitGirlDownloadManager {
  constructor(downloader) {
    this.downloader = downloader;
    this.pendingSizeWrites = new Map();
  }

  icon(name, sizeClass) {
    if (typeof FitGirlIcons !== 'undefined' && typeof FitGirlIcons.icon === 'function') {
      return FitGirlIcons.icon(name, sizeClass);
    }
    return '';
  }

  /**
   * Check if a URL is a fuckingfast.co file page (not /dl/, not FitGirl paste page).
   */
  isFuckingFastFilePage(url) {
    try {
      const u = new URL(url);
      return u.hostname.includes('fuckingfast.co') && !url.includes('/dl/');
    } catch (e) {
      return false;
    }
  }

  /**
   * Check if the given URL is the page this content script is running on
   * (same origin + path + hash). Only then can we click the native button.
   */
  isCurrentFilePage(url) {
    try {
      const a = new URL(url);
      const b = new URL(window.location.href);
      return a.hostname === b.hostname && a.pathname === b.pathname && a.hash === b.hash;
    } catch (e) {
      return false;
    }
  }

  /**
   * Fallback path: trigger the download via the page's native DOWNLOAD button.
   *
   * New fuckingfast interface: `a.link-button` carries hx-post="/f/<id>/go".
   * A capture-phase ad interceptor consumes the first click when the
   * server-injected ad URL (window.dynamic) is set, so the HTMX POST only
   * fires on the next click. We therefore detect whether a POST actually
   * fired (htmx:beforeRequest) and click again when it did not. The POST
   * response carries HX-Redirect and htmx follows it, which starts the
   * native download.
   */
  tryTriggerPageDownload() {
    const nativeBtn = document.querySelector('a.link-button');
    if (!nativeBtn) return false;

    let postFired = false;
    const onBeforeRequest = (e) => {
      const path = e.detail?.requestConfig?.path || '';
      if (path.includes('/go')) {
        postFired = true;
      }
    };
    document.body.addEventListener('htmx:beforeRequest', onBeforeRequest);
    document.body.addEventListener('htmx:afterRequest', () => {
      document.body.removeEventListener('htmx:beforeRequest', onBeforeRequest);
    }, { once: true });

    nativeBtn.click();

    setTimeout(() => {
      document.body.removeEventListener('htmx:beforeRequest', onBeforeRequest);
      if (!postFired) {
        console.log('FitGirl Downloader: first click consumed by ad handler, clicking again');
        nativeBtn.click();
      }
    }, 400);

    return true;
  }

  isRetryableError(error) {
    if (!error) return false;
    if (typeof isExtensionContextError === 'function' && isExtensionContextError(error)) {
      return false;
    }
    if (typeof error.retryable === 'boolean') {
      return error.retryable;
    }
    if (error.code && RETRYABLE_DOWNLOAD_ERRORS.has(error.code)) {
      return true;
    }
    if (error.name === 'AbortError') {
      return true;
    }
    const message = String(error.message || error);
    return /timeout|network|failed to fetch|load failed|http 5\d\d|server error|temporar/i.test(message);
  }

  async waitInterruptible(ms, onTick) {
    const end = Date.now() + Math.max(0, ms);
    let nextTickAt = Date.now();

    while (Date.now() < end) {
      if (this.downloader.shouldStop) {
        return false;
      }

      const remaining = end - Date.now();
      if (onTick && Date.now() >= nextTickAt) {
        onTick(remaining);
        nextTickAt = Date.now() + 1000;
      }

      const step = Math.min(200, remaining);
      if (step > 0) {
        await new Promise((resolve) => setTimeout(resolve, step));
      }
    }

    return !this.downloader.shouldStop;
  }

  /**
   * Extract the direct /dl/ URL for a fuckingfast file page.
   */
  async extractRealDownloadUrl(pageUrl, options = {}) {
    let response;

    try {
      response = await browserAPI.runtime.sendMessage({
        action: 'extractDownloadUrl',
        url: pageUrl,
        bypassCache: Boolean(options.bypassCache)
      });
    } catch (error) {
      // A reloaded extension orphans this page's content script; say so
      // instead of letting the raw message bubble up as an extraction bug.
      if (typeof isExtensionContextError === 'function' && isExtensionContextError(error)) {
        throw new Error('The extension was reloaded. Reload this page, then try again.');
      }
      throw error;
    }

    if (response && response.success) {
      return response.downloadUrl;
    }

    throw createDownloadError((response && response.error) || 'Extraction failed', {
      status: response ? response.status : null,
      retryable: response && typeof response.retryable === 'boolean'
        ? response.retryable
        : true,
      retryAfterMs: response ? response.retryAfterMs : null
    });
  }

  async sendRuntimeMessage(message) {
    try {
      return await browserAPI.runtime.sendMessage(message);
    } catch (error) {
      if (typeof isExtensionContextError === 'function' && isExtensionContextError(error)) {
        throw new Error('The extension was reloaded. Reload this page, then try again.');
      }
      throw error;
    }
  }

  async waitForDownloadCompletion(downloadId, options = {}) {
    const pollInterval = Number(CONFIG.DOWNLOAD_POLL_INTERVAL_MS) || 1000;
    let lastRecordedTotalBytes = 0;

    while (true) {
      const response = await this.sendRuntimeMessage({
        action: 'getDownloadStatus',
        downloadId
      });

      if (!response || !response.success) {
        throw createDownloadError((response && response.error) || 'Failed to read download status', {
          retryable: true
        });
      }

      const item = response.item;
      if (!item) {
        throw createDownloadError('Download record not found', { retryable: true });
      }

      const totalBytes = Number(item.totalBytes);
      if (
        options.originalUrl &&
        Number.isSafeInteger(totalBytes) &&
        totalBytes > 0 &&
        totalBytes !== lastRecordedTotalBytes
      ) {
        lastRecordedTotalBytes = totalBytes;
        this.recordDownloadedSize(options.originalUrl, totalBytes, 'download-response');
      }

      if (item.state === 'complete') {
        return { complete: true, handedOff: false, item };
      }

      if (item.state === 'interrupted') {
        await this.removeInterruptedDownload(downloadId);
        throw createInterruptedDownloadError(item);
      }

      if (typeof options.onUpdate === 'function') {
        options.onUpdate(item);
      }

      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }
  }

  recordDownloadedSize(originalUrl, rawBytes, source) {
    const bytes = Number(rawBytes);
    if (!originalUrl || !Number.isSafeInteger(bytes) || bytes <= 0) return;

    const pending = this.pendingSizeWrites.get(originalUrl);
    if (pending?.bytes === bytes) return;

    const previousWrite = pending?.promise || Promise.resolve();
    const promise = previousWrite
      .then(() => this.persistDownloadedSize(originalUrl, bytes, source))
      .finally(() => {
        if (this.pendingSizeWrites.get(originalUrl)?.promise === promise) {
          this.pendingSizeWrites.delete(originalUrl);
        }
      });

    this.pendingSizeWrites.set(originalUrl, { bytes, promise });
  }

  async persistDownloadedSize(originalUrl, bytes, source) {
    try {
      const pageState = await this.downloader.loadPageState();
      const current = pageState.sizeResults?.[originalUrl];
      if (
        current?.status === CONFIG.SIZE_STATUS.KNOWN &&
        current.bytes === bytes
      ) {
        return;
      }

      const result = {
        status: CONFIG.SIZE_STATUS.KNOWN,
        bytes,
        source
      };
      this.downloader.applySizeResults({
        ...(pageState.sizeResults || {}),
        [originalUrl]: result
      });
      await this.downloader.saveSizeResults({ [originalUrl]: result });
    } catch (error) {
      console.error('Failed to save downloaded file size for ' + originalUrl + ':', error);
    }
  }

  async removeInterruptedDownload(downloadId) {
    if (!downloadId) return;
    try {
      await browserAPI.runtime.sendMessage({
        action: 'removeDownload',
        downloadId
      });
    } catch (error) {
      // Best-effort cleanup only.
    }
  }

  async detectNativeDownload(downloadUrl, startedAfter) {
    const detectTimeout = Number(CONFIG.NATIVE_DOWNLOAD_DETECT_TIMEOUT_MS) || 3000;
    const deadline = Date.now() + detectTimeout;

    while (Date.now() <= deadline) {
      let response;
      try {
        response = await this.sendRuntimeMessage({
          action: 'findDownloadByUrl',
          url: downloadUrl,
          startedAfter
        });
      } catch (error) {
        if (typeof isExtensionContextError === 'function' && isExtensionContextError(error)) {
          throw new Error('The extension was reloaded. Reload this page, then try again.');
        }
        throw error;
      }

      if (response && response.success && response.item) {
        return response.item;
      }

      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    return null;
  }

  async preflightDownloadUrl(downloadUrl) {
    let response;
    try {
      response = await browserAPI.runtime.sendMessage({
        action: 'preflightDownloadUrl',
        url: downloadUrl
      });
    } catch (error) {
      if (typeof isExtensionContextError === 'function' && isExtensionContextError(error)) {
        throw new Error('The extension was reloaded. Reload this page, then try again.');
      }
      throw createDownloadError('Preflight request failed: ' + (error.message || error), {
        retryable: true
      });
    }

    if (!response || !response.success) {
      throw createDownloadError((response && response.error) || 'Download preflight failed', {
        status: response ? response.status : null,
        retryable: response && typeof response.retryable === 'boolean'
          ? response.retryable
          : true,
        retryAfterMs: response ? response.retryAfterMs : null
      });
    }

    return response;
  }

  createProgressReporter(originalUrl) {
    let lastBytes = 0;
    let lastTime = null;
    let smoothedSpeed = null;

    return (item) => {
      if (!item) return;
      const bytes = Number(item.bytesReceived) || 0;
      const hasFilename = Boolean(item.filename);

      // Stay on Processing until the browser has both a chosen target file
      // and real received data. While "Ask where to save" is open, some
      // browsers start buffering bytes before the user confirms a filename;
      // that must not look like a download in progress yet.
      if (bytes <= 0 || !hasFilename) {
        return;
      }

      const now = Date.now();
      let speed = null;

      if (lastTime != null) {
        const dt = (now - lastTime) / 1000;
        if (dt > 0.05) {
          const delta = Math.max(0, bytes - lastBytes);
          const instant = delta / dt;
          smoothedSpeed = smoothedSpeed == null
            ? instant
            : (smoothedSpeed * 0.6 + instant * 0.4);
          speed = smoothedSpeed;
        }
      }

      lastTime = now;
      lastBytes = bytes;
      this.showDownloadObservationProgress(originalUrl, item, speed);
    };
  }

  showDownloadObservationProgress(originalUrl, item, speedBytesPerSecond) {
    const sourceItem = item || {};
    const received = Number(sourceItem.bytesReceived) || 0;
    const total = Number(sourceItem.totalBytes) || 0;
    const hasTotal = total > 0;
    const percent = hasTotal ? Math.min(100, Math.floor((received / total) * 100)) : null;
    const paused = Boolean(sourceItem.paused);
    const speed = Number(speedBytesPerSecond);
    const hasSpeed = Number.isFinite(speed);
    const filename = this.downloader.getFilenameFromUrl(originalUrl);

    const parts = [];
    if (paused) {
      parts.push('Paused');
    }
    if (percent != null) {
      parts.push(percent + '%');
    } else if (received > 0) {
      parts.push(formatBytes(received));
    }
    if (!paused && hasSpeed) {
      parts.push(formatSpeed(speed));
    }

    const badgeText = parts.length > 0 ? parts.join(' · ') : 'Downloading';
    const tooltipParts = [];
    if (hasTotal) {
      tooltipParts.push(formatBytes(received) + ' / ' + formatBytes(total));
    } else if (received > 0) {
      tooltipParts.push(formatBytes(received));
    }
    if (!paused && hasSpeed) {
      tooltipParts.push(formatSpeed(speed));
    }

    this.setFileStatus(originalUrl, CONFIG.STATUS.DOWNLOADING, '', {
      text: badgeText,
      title: tooltipParts.join(' · ')
    });

    if (paused) {
      this.downloader.updateStatus(
        'Download paused: ' + filename + (percent != null ? ' (' + percent + '%)' : '')
      );
    } else {
      let status = 'Downloading: ' + filename;
      if (percent != null) status += ' (' + percent + '%)';
      if (hasSpeed) status += ' · ' + formatSpeed(speed);
      this.downloader.updateStatus(status);
    }
  }

  async downloadSingleFile(url) {
    if (this.downloader.isProcessing) {
      this.downloader.showNotification('Busy', 'A download is already in progress');
      return;
    }

    this.downloader.isProcessing = true;

    const filename = this.downloader.getFilenameFromUrl(url);
    this.setFileStatus(url, CONFIG.STATUS.PROCESSING);
    this.downloader.updateStatus('Processing: ' + filename + '...');

    try {
      await this.attemptFileDownload(url, 1);
      this.setFileStatus(url, CONFIG.STATUS.SUCCESS);
      this.downloader.updateStatus('Downloaded: ' + filename);
      this.downloader.showNotification('Success', filename + ' downloaded');
    } catch (error) {
      if (error && error.cancelled) {
        this.setFileStatus(url, CONFIG.STATUS.CANCELLED, error.message, {
          text: 'Cancelled',
          title: error.message
        });
        this.downloader.updateStatus('Cancelled: ' + filename);
        this.downloader.showNotification('Cancelled', filename + ' download cancelled');
      } else {
        console.error('Download failed for ' + url + ':', error);
        this.setFileStatus(url, CONFIG.STATUS.FAILED, error.message);
        this.downloader.updateStatus('Failed: ' + filename);
        this.downloader.showNotification('Error', error.message);
      }
    } finally {
      this.downloader.isProcessing = false;
    }
  }

  /**
   * Put the Start/Stop pair back into its idle state. Safe to call at any
   * point, including after an early return from startBulkDownload().
   */
  resetRunControls() {
    const { startBtn, stopBtn } = this.downloader.cachedElements || {};

    if (startBtn) {
      startBtn.classList.remove('fg-hidden');
      startBtn.disabled = false;
    }

    if (stopBtn) {
      stopBtn.classList.add('fg-hidden');
      stopBtn.disabled = false;
      stopBtn.innerHTML = this.icon('stop', 'fg-icon-sm') + ' Stop';
    }
  }

  async startBulkDownload(resumeFromIndex = null, resumeFiles = null, resumeRetryState = null) {
    if (this.downloader.isProcessing) {
      this.downloader.showNotification('Busy', 'Download process already running');
      return;
    }

    const selectedFiles = resumeFiles || this.downloader.getSelectedFiles();

    if (selectedFiles.length === 0) {
      this.downloader.showNotification('No files', 'No files selected for download');
      return;
    }

    this.downloader.isProcessing = true;
    this.downloader.shouldStop = false;
    const startIndex = resumeFromIndex !== null ? resumeFromIndex : 0;
    this.downloader.currentIndex = startIndex;

    const { startBtn, stopBtn } = this.downloader.cachedElements;
    startBtn.classList.add('fg-hidden');
    startBtn.disabled = true;

    // A previous run may have left Stop disabled ("Stopping..." state) if the
    // page was cleared or the run ended early. Always re-arm it per run.
    stopBtn.classList.remove('fg-hidden');
    stopBtn.disabled = false;
    stopBtn.innerHTML = this.icon('stop', 'fg-icon-sm') + ' Stop';

    this.downloader.updateStatus('Starting download of ' + selectedFiles.length + ' files...');

    let success = 0;
    let failures = 0;
    let cancelled = 0;
    const manualFailed = [];
    let stoppedByUser = false;
    let consecutiveTransientFailures = 0;
    let dispatchCooldownUntil = 0;

    const maxAttempts = Math.max(1, Number(CONFIG.MAX_DOWNLOAD_ATTEMPTS) || 5);
    const total = selectedFiles.length;
    const terminalStates = new Set(['done', 'failed', 'cancelled', 'skipped']);

    const updateRunProgress = () => {
      const terminal = tasks.filter((task) => terminalStates.has(task.state)).length;
      this.downloader.updateProgress(terminal, total);
    };

    let completedUrls = new Set();
    try {
      const completedResponse = await browserAPI.runtime.sendMessage({
        action: 'getStorage',
        keys: [CONFIG.STORAGE_KEYS.COMPLETED_URLS]
      });
      completedUrls = new Set(completedResponse?.success ?
        completedResponse.data[CONFIG.STORAGE_KEYS.COMPLETED_URLS] || [] : []);
    } catch (error) {
      console.error('Failed to load completed URLs:', error);
    }

    const savedRetryMap = new Map();
    if (Array.isArray(resumeRetryState)) {
      resumeRetryState.forEach((entry) => {
        if (entry && entry.url) {
          savedRetryMap.set(entry.url, entry);
        }
      });
    }

    // Snapshot the already-downloaded list once per run. Files added to it by
    // this run must not make later iterations skip, so the set is frozen here.
    const tasks = selectedFiles.map((file, index) => {
      const saved = savedRetryMap.get(file.url);
      let state = 'pending';

      if (completedUrls.has(file.url)) {
        state = 'skipped';
      } else if (saved) {
        state = saved.state === 'deferred' ? 'deferred' : 'pending';
      } else if (index < startIndex) {
        state = 'skipped';
      }

      return {
        file,
        index,
        url: file.url,
        state,
        attempts: saved && Number.isFinite(saved.attempts) ? saved.attempts : 0,
        nextRetryAt: saved && Number.isFinite(saved.nextRetryAt) ? saved.nextRetryAt : 0,
        lastError: saved?.lastError || ''
      };
    });

    tasks.forEach((task) => {
      if (task.state === 'skipped' && completedUrls.has(task.url)) {
        this.setFileStatus(task.url, CONFIG.STATUS.COMPLETED);
      }
    });
    updateRunProgress();

    const savePauseStateFromTasks = async () => {
      const retryState = tasks
        .filter((task) =>
          task.state === 'pending' ||
          task.state === 'deferred' ||
          task.state === 'processing' ||
          task.state === 'downloading')
        .map((task) => ({
          url: task.url,
          state: task.state === 'deferred' ? 'deferred' : 'pending',
          attempts: task.attempts,
          nextRetryAt: task.nextRetryAt,
          lastError: task.lastError
        }));

      const nextPending = tasks.find((task) => task.state === 'pending');
      const nextDeferred = tasks.find((task) => task.state === 'deferred');
      const nextIndex = nextPending ? nextPending.index : (nextDeferred ? nextDeferred.index : 0);

      await this.downloader.savePauseState(nextIndex, selectedFiles, retryState);
    };

    const activeMonitors = new Set();

    const handleTaskSuccess = async (task) => {
      task.state = 'done';
      task.lastError = '';
      success++;
      consecutiveTransientFailures = 0;
      dispatchCooldownUntil = 0;
      this.setFileStatus(task.url, CONFIG.STATUS.SUCCESS);
      this.downloader.updateStatus('Downloaded: ' + this.downloader.getFilenameFromUrl(task.url));
      await this.downloader.logSuccess(task.url);
      updateRunProgress();
    };

    const handleTaskFailure = async (task, error) => {
      const errorMessage = (error && error.message) || String(error);
      task.lastError = errorMessage;
      const filename = this.downloader.getFilenameFromUrl(task.url);

      if (error && error.cancelled) {
        task.state = 'cancelled';
        cancelled++;
        this.setFileStatus(task.url, CONFIG.STATUS.CANCELLED, errorMessage, {
          text: 'Cancelled',
          title: errorMessage
        });
        this.downloader.updateStatus('Cancelled: ' + filename);
        updateRunProgress();
        return;
      }

      const retryable = this.isRetryableError(error);

      if (retryable && task.attempts < maxAttempts) {
        const delayMs = computeRetryDelayMs(task.attempts, error && error.retryAfterMs);
        task.state = 'deferred';
        task.nextRetryAt = Date.now() + delayMs;

        consecutiveTransientFailures++;
        const cooldownThreshold = Number(CONFIG.SERVER_FAILURE_COOLDOWN_THRESHOLD) || 3;
        if (consecutiveTransientFailures >= cooldownThreshold) {
          dispatchCooldownUntil = Date.now() + (Number(CONFIG.SERVER_FAILURE_COOLDOWN_MS) || 30000);
          consecutiveTransientFailures = 0;
        }

        this.setFileStatus(task.url, CONFIG.STATUS.RETRYING, errorMessage, {
          text: `Retry ${task.attempts + 1}/${maxAttempts} in ${formatRetryDelay(delayMs)}`,
          title: errorMessage
        });
        this.downloader.updateStatus(
          `${filename}: ${errorMessage}. Queued for retry in ${formatRetryDelay(delayMs)}; continuing with next file.`
        );
      } else {
        task.state = 'failed';
        failures++;
        manualFailed.push({ url: task.url, error: errorMessage });

        this.setFileStatus(task.url, CONFIG.STATUS.FAILED, errorMessage, {
          text: task.attempts > 1 ? `Failed after ${task.attempts} attempts` : 'Failed',
          title: errorMessage
        });
        await this.downloader.logFailure(task.url, errorMessage);
        this.downloader.updateStatus(`Failed: ${filename} — ${errorMessage}`);
        this.downloader.showNotification(
          'Manual download needed',
          `${filename} failed after ${task.attempts} attempt(s): ${errorMessage}. Retry it from the list or download it manually.`
        );
      }

      updateRunProgress();
    };

    const startMonitorForTask = (task, monitor) => {
      const reporter = this.createProgressReporter(task.url);
      const monitorPromise = this.waitForDownloadCompletion(monitor.downloadId, {
        onUpdate: reporter,
        originalUrl: task.url
      }).then(
        () => handleTaskSuccess(task),
        (error) => handleTaskFailure(task, error)
      );

      activeMonitors.add(monitorPromise);
      monitorPromise.then(
        () => activeMonitors.delete(monitorPromise),
        () => activeMonitors.delete(monitorPromise)
      );
    };

    try {
      while (true) {
        if (this.downloader.shouldStop) {
          if (activeMonitors.size > 0) {
            // Let already-started downloads settle before saving the pause.
            await new Promise((resolve) => setTimeout(resolve, 250));
            continue;
          }

          const hasRemaining = tasks.some((task) =>
            task.state === 'pending' ||
            task.state === 'deferred' ||
            task.state === 'processing' ||
            task.state === 'downloading');
          if (hasRemaining) {
            stoppedByUser = true;
          }
          break;
        }

        const now = Date.now();
        let task = tasks
          .filter((candidate) => candidate.state === 'deferred' && candidate.nextRetryAt <= now)
          .sort((a, b) => a.nextRetryAt - b.nextRetryAt)[0];

        if (!task) {
          const pendingTask = tasks.find((candidate) => candidate.state === 'pending');
          if (pendingTask && now >= dispatchCooldownUntil) {
            task = pendingTask;
          }
        }

        if (!task) {
          const pendingTask = tasks.find((candidate) => candidate.state === 'pending');
          const deferredTasks = tasks.filter((candidate) => candidate.state === 'deferred');

          if (!pendingTask && deferredTasks.length === 0) {
            if (activeMonitors.size === 0) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
            continue;
          }

          if (activeMonitors.size > 0) {
            // Active downloads keep updating their own progress in the UI.
            await new Promise((resolve) => setTimeout(resolve, 250));
            continue;
          }

          const wakeCandidates = [];
          if (deferredTasks.length) {
            wakeCandidates.push(Math.min(...deferredTasks.map((item) => item.nextRetryAt)));
          }
          if (pendingTask) {
            wakeCandidates.push(Math.max(now, dispatchCooldownUntil));
          }

          const wakeAt = Math.min(...wakeCandidates.filter((value) => Number.isFinite(value)));
          const waitMs = Math.max(0, wakeAt - now);
          const isCooldown = Boolean(pendingTask) && now < dispatchCooldownUntil &&
            (!deferredTasks.length || wakeAt === dispatchCooldownUntil);
          const baseMessage = isCooldown
            ? 'Server is having problems; waiting before continuing'
            : 'Waiting for queued retry';

          const proceed = await this.waitInterruptible(waitMs, (remaining) => {
            this.downloader.updateStatus(baseMessage + ' (' + Math.ceil(remaining / 1000) + 's)');
          });

          if (!proceed) {
            continue;
          }
          continue;
        }

        task.state = 'processing';
        this.downloader.currentIndex = task.index;

        const filename = this.downloader.getFilenameFromUrl(task.url);
        const attemptNumber = task.attempts + 1;
        const isRetry = task.attempts > 0;
        task.attempts = attemptNumber;

        if (isRetry) {
          this.setFileStatus(task.url, CONFIG.STATUS.RETRYING, task.lastError, {
            text: `Retrying ${attemptNumber}/${maxAttempts}`,
            title: task.lastError
          });
          this.downloader.updateStatus(`[Retry ${attemptNumber}/${maxAttempts}] ${filename}`);
        } else {
          this.setFileStatus(task.url, CONFIG.STATUS.PROCESSING);
          this.downloader.updateStatus('Processing: ' + filename);
        }

        const terminalCount = tasks.filter((item) => terminalStates.has(item.state)).length;
        this.downloader.updateProgress(Math.min(total, terminalCount + 1), total);

        try {
          const outcome = await this.attemptFileDownload(task.url, attemptNumber, {
            waitForCompletion: false
          });

          if (outcome && outcome.monitor) {
            task.state = 'downloading';
            startMonitorForTask(task, outcome.monitor);
          } else {
            await handleTaskSuccess(task);
          }
        } catch (error) {
          await handleTaskFailure(task, error);
        }

        const hasMore = tasks.some((item) => item.state === 'pending' || item.state === 'deferred');
        if (hasMore && !this.downloader.shouldStop) {
          const waitMs = Math.max(0, Number(CONFIG.WAIT_BETWEEN) || 0);
          if (waitMs > 0) {
            await this.waitInterruptible(waitMs);
          }
        }
      }

      if (stoppedByUser) {
        await savePauseStateFromTasks();
        this.downloader.updateStatus('Paused');
        this.downloader.showNotification('Paused', 'Download paused. You can resume later.');
      } else {
        await this.downloader.clearPauseState();
        const summary = cancelled > 0
          ? `Complete: ${success} successful, ${failures} failed, ${cancelled} cancelled`
          : `Complete: ${success} successful, ${failures} failed`;
        this.downloader.updateStatus(summary);
        this.downloader.showNotification(
          'Download complete',
          manualFailed.length > 0
            ? `${summary}. ${manualFailed.length} file(s) need manual retry.`
            : summary
        );
      }
    } catch (error) {
      console.error('Bulk download failed unexpectedly:', error);
      try {
        await savePauseStateFromTasks();
      } catch (saveError) {
        console.error('Failed to save pause state after error:', saveError);
      }
      this.downloader.updateStatus('Download stopped due to an error: ' + ((error && error.message) || error));
      this.downloader.showNotification('Error', (error && error.message) || 'Unexpected download error');
    } finally {
      this.downloader.isProcessing = false;
      this.downloader.shouldStop = false;
      this.resetRunControls();
    }
  }

  stopDownload() {
    if (!this.downloader.isProcessing) return;

    this.downloader.shouldStop = true;
    this.downloader.updateStatus('Stopping after current file...');

    const { stopBtn } = this.downloader.cachedElements;
    if (stopBtn) {
      stopBtn.disabled = true;
      stopBtn.innerHTML = this.icon('stop', 'fg-icon-sm') + ' Stopping...';
    }
  }

  /**
   * Run one attempt for a file: extract the fresh direct URL if needed, then
   * hand it to the selected download method with preflight/observation.
   */
  async attemptFileDownload(fileUrl, attemptNumber = 1, options = {}) {
    let downloadUrl = fileUrl;

    if (!downloadUrl.includes('/dl/')) {
      try {
        downloadUrl = await this.extractRealDownloadUrl(fileUrl, {
          bypassCache: attemptNumber > 1
        });
      } catch (extractError) {
        console.warn('Background extraction failed:', extractError.message);

        // Fallback: click the page's native button (only works when this
        // content script runs on the file's own page).
        if (this.isCurrentFilePage(fileUrl) &&
            this.isFuckingFastFilePage(fileUrl) && this.tryTriggerPageDownload()) {
          this.downloader.updateStatus('Download triggered via page button');
          return { handedOff: true, pageButton: true };
        }

        throw extractError;
      }
    }

    if (!downloadUrl) {
      throw createDownloadError('Failed to extract download URL', { retryable: false });
    }

    return this.initiateDownload(downloadUrl, fileUrl, options);
  }

  async initiateDownload(downloadUrl, originalUrl, options = {}) {
    // Refresh preference per initiation so popup changes apply to the next
    // download without a page reload.
    await this.downloader.loadDownloadMethodPreference();

    const waitForCompletion = options.waitForCompletion !== false;
    const onUpdate = options.onUpdate || this.createProgressReporter(originalUrl);

    if (this.downloader.downloadMethod === CONFIG.DOWNLOAD_METHODS.NATIVE) {
      const preflight = await this.preflightDownloadUrl(downloadUrl);
      this.recordDownloadedSize(originalUrl, preflight.totalBytes, 'preflight-response');
      const handoffStartedAt = Date.now();
      this.triggerNativeDownload(downloadUrl);
      const found = await this.detectNativeDownload(downloadUrl, handoffStartedAt);

      if (!found) {
        // No browser download appeared. With Native mode this usually means an
        // external download manager (FDM etc.) intercepted the hand-off.
        if (waitForCompletion) {
          await this.downloader.logSuccess(originalUrl);
        }
        return { handedOff: true };
      }

      if (!waitForCompletion) {
        return {
          handedOff: false,
          monitor: {
            downloadId: found.id
          }
        };
      }

      await this.waitForDownloadCompletion(found.id, { onUpdate, originalUrl });
      await this.downloader.logSuccess(originalUrl);
      return { complete: true };
    }

    const filename = this.downloader.generateFilename(downloadUrl);

    let response;
    try {
      response = await browserAPI.runtime.sendMessage({
        action: 'download',
        url: downloadUrl,
        filename
      });
    } catch (error) {
      if (typeof isExtensionContextError === 'function' && isExtensionContextError(error)) {
        throw new Error('The extension was reloaded. Reload this page, then try again.');
      }
      throw createDownloadError('Download request failed: ' + (error.message || error), {
        retryable: true
      });
    }

    if (!response || !response.success || !response.downloadId) {
      throw createDownloadError((response && response.error) || 'Download failed', {
        retryable: false
      });
    }

    if (!waitForCompletion) {
      return {
        handedOff: false,
        monitor: {
          downloadId: response.downloadId
        }
      };
    }

    await this.waitForDownloadCompletion(response.downloadId, { onUpdate, originalUrl });
    await this.downloader.logSuccess(originalUrl);
    return { complete: true };
  }

  /**
   * Hand the direct URL to the browser in a contained frame. The old
   * implementation clicked a top-level anchor: if the server answered with a
   * 5xx HTML error page instead of a Content-Disposition attachment, the
   * browser navigated the current tab to that error page, destroying the
   * extension UI and the running queue. A hidden target frame keeps the error
   * page (if any) out of the main document. External download managers still
   * intercept the download normally.
   */
  triggerNativeDownload(url) {
    const frameName = 'fg-dl-frame-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const iframe = document.createElement('iframe');
    iframe.name = frameName;
    iframe.className = 'fg-native-download-frame';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    iframe.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;';

    const host = document.body || document.documentElement;
    host.appendChild(iframe);

    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.target = frameName;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    host.appendChild(anchor);
    anchor.click();
    anchor.remove();

    setTimeout(() => {
      try {
        iframe.remove();
      } catch (e) {
        // Frame may already be gone.
      }
    }, 120000);
  }

  setFileStatus(url, status, errorMessage = '', options = {}) {
    const fileItem = this.downloader.fileItems.find((item) => item.url === url);
    if (!fileItem) return;

    const statusContainer = fileItem.element.querySelector('.fg-file-status');
    const actionsContainer = fileItem.element.querySelector('.fg-file-actions');

    if (!statusContainer || !actionsContainer) return;

    statusContainer.innerHTML = '';
    actionsContainer.innerHTML = '';
    actionsContainer.classList.remove('always');

    fileItem.status = status;

    const badge = document.createElement('span');

    const tagClasses = {
      [CONFIG.STATUS.PENDING]: 'fg-tag-pending',
      [CONFIG.STATUS.PROCESSING]: 'fg-tag-proc',
      [CONFIG.STATUS.DOWNLOADING]: 'fg-tag-proc',
      [CONFIG.STATUS.SUCCESS]: 'fg-tag-ok',
      [CONFIG.STATUS.COMPLETED]: 'fg-tag-ok',
      [CONFIG.STATUS.CANCELLED]: 'fg-tag-skip',
      [CONFIG.STATUS.FAILED]: 'fg-tag-err',
      [CONFIG.STATUS.RETRYING]: 'fg-tag-proc',
      [CONFIG.STATUS.SKIPPED]: 'fg-tag-skip'
    };

    const statusTexts = {
      [CONFIG.STATUS.PENDING]: 'Pending',
      [CONFIG.STATUS.PROCESSING]: 'Processing',
      [CONFIG.STATUS.DOWNLOADING]: 'Downloading',
      [CONFIG.STATUS.SUCCESS]: 'Success',
      [CONFIG.STATUS.CANCELLED]: 'Cancelled',
      [CONFIG.STATUS.FAILED]: 'Failed',
      [CONFIG.STATUS.COMPLETED]: 'Completed',
      [CONFIG.STATUS.RETRYING]: 'Retrying',
      [CONFIG.STATUS.SKIPPED]: 'Skipped'
    };

    badge.className = 'fg-tag ' + (tagClasses[status] || 'fg-tag-skip');

    if (status === CONFIG.STATUS.PROCESSING ||
        status === CONFIG.STATUS.DOWNLOADING ||
        status === CONFIG.STATUS.RETRYING) {
      const spinner = document.createElement('i');
      spinner.className = 'fg-spinner';
      badge.appendChild(spinner);
    }

    badge.appendChild(document.createTextNode(options.text || statusTexts[status] || 'Unknown'));

    const badgeTitle = options.title || errorMessage;
    if (badgeTitle) {
      badge.title = badgeTitle;
    }

    statusContainer.appendChild(badge);

    const canRetry =
      status === CONFIG.STATUS.FAILED ||
      status === CONFIG.STATUS.CANCELLED ||
      status === CONFIG.STATUS.SUCCESS ||
      status === CONFIG.STATUS.COMPLETED;

    if (canRetry) {
      const retryBtn = document.createElement('button');
      retryBtn.className = 'fg-btn fg-btn-xs fg-retry-file';
      retryBtn.innerHTML = this.icon('retry', 'fg-icon-sm') + ' Retry';
      retryBtn.dataset.url = url;
      retryBtn.title = status === CONFIG.STATUS.FAILED
        ? 'Retry this download'
        : 'Download this file again';
      actionsContainer.appendChild(retryBtn);

      // Keep the action visible for completed rows even without hover.
      actionsContainer.classList.add('always');
    }
  }

  async retryFile(url) {
    const fileItem = this.downloader.fileItems.find((item) => item.url === url);
    if (!fileItem) return;

    this.setFileStatus(url, CONFIG.STATUS.RETRYING);
    this.downloader.updateStatus('Processing: ' + this.downloader.getFilenameFromUrl(url) + '...');

    try {
      await this.attemptFileDownload(url, 1);
      this.setFileStatus(url, CONFIG.STATUS.SUCCESS);
      this.downloader.showNotification('Retry successful', 'File downloaded successfully');
    } catch (error) {
      if (error && error.cancelled) {
        this.setFileStatus(url, CONFIG.STATUS.CANCELLED, error.message, {
          text: 'Cancelled',
          title: error.message
        });
        this.downloader.updateStatus('Cancelled: ' + this.downloader.getFilenameFromUrl(url));
        this.downloader.showNotification('Cancelled', 'Download cancelled');
        return;
      }
      console.error('Retry failed for ' + url + ':', error);
      this.setFileStatus(url, CONFIG.STATUS.FAILED, error.message);
      this.downloader.showNotification('Retry failed', error.message);
    }
  }
}

if (typeof self !== 'undefined') {
  self.FitGirlDownloadManager = FitGirlDownloadManager;
}

if (typeof window !== 'undefined') {
  window.FitGirlDownloadManager = FitGirlDownloadManager;
}

})();
