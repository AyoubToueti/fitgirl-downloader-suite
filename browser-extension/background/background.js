// Optimized background service worker (Chrome) / event page (Firefox)

// Chrome loads this script as a service worker, where importScripts exists.
// Firefox loads the background as an event page driven by the manifest's
// `background.scripts` array, which already lists shared/config.js first.
// Guarding on typeof keeps a trimmed fallback from clobbering the real CONFIG.
if (typeof importScripts === 'function') {
  importScripts('../shared/config.js');
}

if (typeof CONFIG === 'undefined' || !CONFIG) {
  throw new Error('FitGirl Downloader: shared/config.js was not loaded before the background script');
}

const browserAPI = typeof browser !== 'undefined' ? browser : chrome;

console.log('FitGirl Downloader: Background service worker loaded');

// Cache for extracted URLs (prevent redundant fetches)
const urlCache = new Map();
const CACHE_EXPIRY = 5 * 60 * 1000; // 5 minutes
const pageDerivedDataInFlight = new Map();

// Size calculation jobs and cache
const sizeJobs = new Map();
const sizeCache = new Map();
const SIZE_JOB_RETENTION_MS = 10 * 60 * 1000; // 10 minutes

// Batch notification queue
let notificationQueue = [];
let notificationTimeout = null;

// HTTP statuses worth retrying: transient server/rate-limit failures.
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

function isRetryableHttpStatus(status) {
  return RETRYABLE_HTTP_STATUSES.has(Number(status));
}

function parseRetryAfterMs(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }

  return null;
}

function createRemoteError(message, options = {}) {
  const error = new Error(message);
  const status = options.status != null ? Number(options.status) : null;
  error.status = Number.isFinite(status) ? status : null;
  error.retryable = typeof options.retryable === 'boolean'
    ? options.retryable
    : isRetryableHttpStatus(error.status);
  error.retryAfterMs = Number.isFinite(options.retryAfterMs) ? options.retryAfterMs : null;
  return error;
}

function createNetworkError(message) {
  return createRemoteError(message, { retryable: true });
}

function serializeExtractionError(error) {
  if (!error) {
    return { error: 'Unknown error', status: null, retryable: false, retryAfterMs: null };
  }
  const status = Number.isFinite(error.status) ? error.status : null;
  return {
    error: error.message || String(error),
    status,
    retryable: typeof error.retryable === 'boolean'
      ? error.retryable
      : (status != null ? isRetryableHttpStatus(status) : false),
    retryAfterMs: Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : null
  };
}

function mapDownloadItem(item) {
  if (!item) return null;
  return {
    id: item.id,
    url: item.url,
    finalUrl: item.finalUrl || null,
    filename: item.filename || null,
    state: item.state,
    error: item.error || null,
    paused: Boolean(item.paused),
    bytesReceived: item.bytesReceived || 0,
    totalBytes: item.totalBytes || 0,
    startTime: item.startTime || null
  };
}

browserAPI.runtime.onMessage.addListener((request, sender, sendResponse) => {
  console.log('Background received message:', request.action);

  switch (request.action) {
    case 'extractDownloadUrl':
      handleExtractDownloadUrl(request, sendResponse);
      return true;

    case 'download':
      handleDownload(request, sendResponse);
      return true;

    case 'preflightDownloadUrl':
      handlePreflightDownloadUrl(request, sendResponse);
      return true;

    case 'findDownloadByUrl':
      handleFindDownloadByUrl(request, sendResponse);
      return true;

    case 'getDownloadStatus':
      handleGetDownloadStatus(request, sendResponse);
      return true;

    case 'removeDownload':
      handleRemoveDownload(request, sendResponse);
      return true;

    case 'getStorage':
      handleGetStorage(request, sendResponse);
      return true;

    case 'setStorage':
      handleSetStorage(request, sendResponse);
      return true;

    case 'showNotification':
      handleShowNotification(request, sendResponse);
      return true;

    case 'updateStats':
      handleUpdateStats(request, sendResponse);
      return true;

    case 'startSizeCalculation':
      handleStartSizeCalculation(request, sendResponse);
      return true;

    case 'getSizeCalculationStatus':
      handleGetSizeCalculationStatus(request, sendResponse);
      return true;

    case 'cancelSizeCalculation':
      handleCancelSizeCalculation(request, sendResponse);
      return true;

    case 'checkForUpdate':
      handleCheckForUpdate(request, sendResponse);
      return true;

    default:
      sendResponse({ success: false, error: 'Unknown action' });
      return false;
  }
});

/**
 * Extract real download URL from fuckingfast.co page
 */
async function handleExtractDownloadUrl(request, sendResponse) {
  const { url } = request;

  const bypassCache = Boolean(request.bypassCache);
  try {
    if (bypassCache) {
      urlCache.delete(url);
    }

    // Check cache first
    const cached = urlCache.get(url);
    if (!bypassCache && cached && Date.now() - cached.timestamp < CACHE_EXPIRY) {
      console.log('Using cached download URL');
      sendResponse({ success: true, downloadUrl: cached.downloadUrl });
      return;
    }

    console.log('Extracting download URL from:', url);

    const parsed = await getOrCreatePageDerivedDataRequest(url, {
      timeoutMs: 10000
    });

    if (parsed.downloadUrl) {
      setUrlCacheEntry(url, parsed.downloadUrl);

      if (parsed.sizeResult) {
        setSizeCacheEntry(url, {
          status: parsed.sizeResult.status,
          bytes: parsed.sizeResult.bytes,
          source: parsed.sizeResult.source,
          error: parsed.sizeResult.error || null
        });
      }

      console.log('Extracted download URL:', parsed.downloadUrl);
      sendResponse({ success: true, downloadUrl: parsed.downloadUrl });
      return;
    }

    // Fallback: extract file ID from URL pattern when page fetch yields no result.
    // Do not mask a concrete transient server error with this fallback: the
    // caller needs the status so it can defer and retry with backoff.
    if (parsed.error && (parsed.error.retryable || parsed.error.status)) {
      urlCache.delete(url);
      throw createRemoteError(parsed.error.message || 'Extraction failed', parsed.error);
    }

    const urlFallback = extractDownloadUrlFromUrlPattern(url);
    if (urlFallback) {
      setUrlCacheEntry(url, urlFallback);
      sendResponse({ success: true, downloadUrl: urlFallback });
      return;
    }

    urlCache.delete(url);
    throw createRemoteError('No download URL found', {
      retryable: Boolean(parsed.error && parsed.error.retryable),
      status: parsed.error ? parsed.error.status : null,
      retryAfterMs: parsed.error ? parsed.error.retryAfterMs : null
    });
  } catch (error) {
    urlCache.delete(url);
    if (error.name === 'AbortError') {
      console.error('Request timeout');
      sendResponse({
        success: false,
        error: 'Request timeout',
        status: null,
        retryable: true,
        retryAfterMs: null
      });
    } else {
      console.error('Failed to extract download URL:', error);
      sendResponse({ success: false, ...serializeExtractionError(error) });
    }
  }
}

/**
 * Try to construct a download URL from the fuckingfast.co URL pattern.
 * Extracts file ID and builds /f/{id}/dl as fallback when page fetch fails.
 */
function extractDownloadUrlFromUrlPattern(url) {
  const pattern = CONFIG.PATTERNS.FUCKINGFAST_FILE_REGEX;
  if (!pattern) return null;
  const match = url.match(pattern);
  if (match) {
    const fileId = match[1];
    if (fileId === 'f') return null;
    return 'https://fuckingfast.co/f/' + fileId + '/dl';
  }
  return null;
}

function setUrlCacheEntry(url, downloadUrl) {
  urlCache.set(url, {
    downloadUrl,
    timestamp: Date.now()
  });

  if (urlCache.size > 100) {
    const firstKey = urlCache.keys().next().value;
    urlCache.delete(firstKey);
  }
}

function createSizeTaskId() {
  return `size_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function getSizeCacheEntry(url) {
  const cacheTtl = CONFIG.SIZE_CACHE_TTL_MS || (6 * 60 * 60 * 1000);
  const entry = sizeCache.get(url);
  if (!entry) return null;

  if ((Date.now() - entry.timestamp) > cacheTtl) {
    sizeCache.delete(url);
    return null;
  }

  return entry;
}

function setSizeCacheEntry(url, value) {
  sizeCache.set(url, {
    ...value,
    timestamp: Date.now()
  });

  if (sizeCache.size > 500) {
    const firstKey = sizeCache.keys().next().value;
    sizeCache.delete(firstKey);
  }
}

function parseSizeToNumber(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return Math.floor(parsed);
}

function parseHumanSizeToBytes(sizeValue, sizeUnit) {
  const numeric = Number(String(sizeValue).replace(',', '.'));
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }

  const unit = String(sizeUnit || 'B').toUpperCase();
  const multipliers = {
    B: 1,
    KB: 1024,
    MB: 1024 * 1024,
    GB: 1024 * 1024 * 1024,
    TB: 1024 * 1024 * 1024 * 1024
  };

  if (!multipliers[unit]) {
    return null;
  }

  return Math.floor(numeric * multipliers[unit]);
}

function parseSizeFromHtml(html) {
  if (!html) return null;

  // Expected examples: "Size: 500.0MB | Downloads: 993"
  const sizeMatch = html.match(/Size\s*:\s*([0-9]+(?:[\.,][0-9]+)?)\s*([KMGT]?B)/i);
  if (!sizeMatch) {
    return null;
  }

  const bytes = parseHumanSizeToBytes(sizeMatch[1], sizeMatch[2]);
  if (!bytes) {
    return null;
  }

  return {
    bytes,
    label: `${sizeMatch[1]}${String(sizeMatch[2]).toUpperCase()}`
  };
}

function parseDownloadUrlFromHtml(html) {
  if (!html) return null;

  // 1. Try new HTMX pattern first
  const htmxMatch = html.match(CONFIG.PATTERNS.HTMX_POST_REGEX);
  if (htmxMatch && htmxMatch[1]) {
    return { type: 'htmx_post', path: htmxMatch[1] };
  }

  // 2. Fallback to old window.open pattern
  const match = html.match(CONFIG.PATTERNS.WINDOW_OPEN_REGEX);
  if (match && match[1]) {
    return { type: 'direct', url: match[1] };
  }

  return null;
}

// Non-file routes on fuckingfast.co that look like single-segment paths
const FUCKINGFAST_SITE_ROUTES = new Set([
  'index', 'speedtest', 'help', 'privacy', 'terms', 'contact', 'login',
  'logout', 'register', 'account', 'upload', 'faq', 'about', 'api'
]);

/**
 * Derive the fuckingfast.co file id from a file page URL like
 * https://fuckingfast.co/<id>#<filename>. Returns null for anything else
 * (dl.fuckingfast.co direct links, site pages, URLs with extra segments).
 */
function deriveFuckingFastFileId(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    if (host !== 'fuckingfast.co' && !host.endsWith('.fuckingfast.co')) {
      return null;
    }
    if (host.startsWith('dl.')) {
      return null;
    }
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length !== 1) {
      return null;
    }
    const id = segments[0];
    if (FUCKINGFAST_SITE_ROUTES.has(id.toLowerCase())) {
      return null;
    }
    return /^[A-Za-z0-9_-]{6,}$/.test(id) ? id : null;
  } catch (e) {
    return null;
  }
}

/**
 * Resolve a direct download URL via the new HTMX interface:
 * empty-body POST to https://fuckingfast.co/f/<id>/go -> HX-Redirect header.
 *
 * The server answers with HX-Redirect even on non-2xx statuses, and it does
 * not require any specific headers or a warmed cookie jar, so a plain
 * service-worker fetch is sufficient (cookies are attached automatically
 * thanks to host_permissions).
 */
async function postFuckingFastGo(url, signal) {
  const fileId = deriveFuckingFastFileId(url);
  if (!fileId) {
    return null;
  }

  const postUrl = 'https://fuckingfast.co/f/' + fileId + '/go';
  console.log('POSTing to HTMX go endpoint:', postUrl);

  let response;
  try {
    response = await fetch(postUrl, {
      method: 'POST',
      body: '',
      signal,
      headers: {
        'Accept': '*/*',
        'Content-Type': 'application/x-www-form-urlencoded',
        'HX-Request': 'true',
        'HX-Current-URL': url,
        'HX-Target': 'body'
      }
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw createNetworkError('Network error contacting fuckingfast: ' + error.message);
  }

  // HX-Redirect is returned on the happy path (200); fall back to a standard
  // Location header just in case the server ever switches to a plain redirect.
  const redirect = response.headers.get('HX-Redirect') || response.headers.get('Location');
  if (redirect && redirect.trim()) {
    return redirect.trim();
  }

  const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After'));
  if (!response.ok) {
    throw createRemoteError('Server returned HTTP ' + response.status, {
      status: response.status,
      retryable: isRetryableHttpStatus(response.status),
      retryAfterMs
    });
  }

  console.log('No HX-Redirect in response; status', response.status);
  return null;
}

/**
 * GET a fuckingfast file page and parse size/stat information plus legacy
 * download-url patterns. The GET can legitimately fail (Cloudflare 403 for
 * non-interactive clients); callers must tolerate a null html.
 */
async function fetchFuckingFastPageHtml(url, signal) {
  try {
    const response = await fetch(url, {
      method: 'GET',
      signal
    });

    if (!response.ok) {
      return {
        html: null,
        status: response.status
      };
    }

    return {
      html: await response.text(),
      status: response.status
    };
  } catch (error) {
    if (error.name === 'AbortError') {
      throw error;
    }
    console.warn('Page GET failed (non-fatal):', error.message);
    return { html: null, status: null };
  }
}

/**
 * Fallback resolution using the page HTML: try the HTMX POST path found in the
 * markup, then the legacy window.open('/dl/...') pattern.
 */
async function resolveDownloadUrlFromHtml(html, baseUrl, signal) {
  const parsedUrlData = parseDownloadUrlFromHtml(html);
  if (parsedUrlData && parsedUrlData.type === 'direct') {
    return parsedUrlData.url;
  }

  if (parsedUrlData && parsedUrlData.type === 'htmx_post') {
    try {
      const postUrl = new URL(parsedUrlData.path, new URL(baseUrl)).href;
      const postResponse = await fetch(postUrl, {
        method: 'POST',
        signal,
        headers: {
          'Accept': '*/*',
          'Content-Type': 'application/x-www-form-urlencoded',
          'HX-Request': 'true',
          'HX-Current-URL': baseUrl,
          'HX-Target': 'body'
        }
      });
      const redirect = postResponse.headers.get('HX-Redirect') ||
                       postResponse.headers.get('Location');
      if (redirect && redirect.trim()) {
        return redirect.trim();
      }

      if (!postResponse.ok) {
        throw createRemoteError('Server returned HTTP ' + postResponse.status, {
          status: postResponse.status,
          retryable: isRetryableHttpStatus(postResponse.status),
          retryAfterMs: parseRetryAfterMs(postResponse.headers.get('Retry-After'))
        });
      }
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      console.warn('Legacy HTMX POST resolution failed:', error.message);
      throw error;
    }
  }

  return null;
}

function createAbortControllerWithTimeout(timeoutMs, parentSignal) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  let removeAbortForwarder = null;
  if (parentSignal) {
    const forwardAbort = () => controller.abort();
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener('abort', forwardAbort, { once: true });
      removeAbortForwarder = () => parentSignal.removeEventListener('abort', forwardAbort);
    }
  }

  return {
    controller,
    cleanup: () => {
      clearTimeout(timeoutId);
      if (removeAbortForwarder) {
        removeAbortForwarder();
      }
    }
  };
}

function createAbortError() {
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  return error;
}

function awaitWithParentAbort(promise, parentSignal) {
  if (!parentSignal) {
    return promise;
  }

  if (parentSignal.aborted) {
    return Promise.reject(createAbortError());
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      parentSignal.removeEventListener('abort', onAbort);
      reject(createAbortError());
    };

    parentSignal.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (value) => {
        parentSignal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        parentSignal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

function getOrCreatePageDerivedDataRequest(url, options = {}) {
  const existing = pageDerivedDataInFlight.get(url);
  if (existing) {
    return existing;
  }

  const requestPromise = fetchPageDerivedData(url, options)
    .finally(() => {
      const current = pageDerivedDataInFlight.get(url);
      if (current === requestPromise) {
        pageDerivedDataInFlight.delete(url);
      }
    });

  pageDerivedDataInFlight.set(url, requestPromise);
  return requestPromise;
}

async function extractFileSizeFromPage(url, parentSignal) {
  const timeoutMs = CONFIG.SIZE_CALC_TIMEOUT_MS || 12000;
  try {
    const parsed = await awaitWithParentAbort(getOrCreatePageDerivedDataRequest(url, {
      timeoutMs,
      parentSignal,
      skipGoPost: true
    }), parentSignal);

    if (parsed.downloadUrl) {
      setUrlCacheEntry(url, parsed.downloadUrl);
    }

    if (!parsed.sizeResult) {
      return {
        status: CONFIG.SIZE_STATUS.UNKNOWN,
        bytes: null,
        source: 'size-not-found'
      };
    }

    return parsed.sizeResult;
  } catch (error) {
    if (error.name === 'AbortError') {
      throw error;
    }

    return {
      status: CONFIG.SIZE_STATUS.UNKNOWN,
      bytes: null,
      source: 'request-error',
      error: error.message || 'Unknown error'
    };
  }
}

async function fetchPageDerivedData(url, options = {}) {
  const timeoutMs = Number(options.timeoutMs) || 12000;
  const parentSignal = options.parentSignal;

  const { controller, cleanup } = createAbortControllerWithTimeout(timeoutMs, parentSignal);
  try {
    // Fast path: direct POST to /f/<id>/go (new HTMX interface). No page GET
    // is required; the server replies with the direct URL in HX-Redirect.
    // In parallel, best-effort GET of the page for size/stat parsing and the
    // legacy resolution path. Size-only jobs can skip the download POST.
    const skipGoPost = Boolean(options.skipGoPost);
    const [directResult, pageResult] = await Promise.allSettled([
      skipGoPost ? Promise.resolve(null) : postFuckingFastGo(url, controller.signal),
      fetchFuckingFastPageHtml(url, controller.signal)
    ]);

    const pageHtml = (pageResult.status === 'fulfilled') ? (pageResult.value?.html || null) : null;
    const pageStatus = (pageResult.status === 'fulfilled') ? (pageResult.value?.status ?? null) : null;

    const sizeStructure = pageHtml
      ? (() => {
          const parsedSize = parseSizeFromHtml(pageHtml);
          if (!parsedSize) {
            return {
              status: CONFIG.SIZE_STATUS.UNKNOWN,
              bytes: null,
              source: 'size-not-found'
            };
          }
          return {
            status: CONFIG.SIZE_STATUS.KNOWN,
            bytes: parsedSize.bytes,
            source: 'html-size-text',
            label: parsedSize.label
          };
        })()
      : {
          status: CONFIG.SIZE_STATUS.UNKNOWN,
          bytes: null,
          source: pageStatus ? ('http-status-' + pageStatus) : 'request-error'
        };

    let finalDownloadUrl = (directResult.status === 'fulfilled') ? directResult.value : null;
    let resolutionError = null;

    if (directResult.status === 'rejected') {
      resolutionError = directResult.reason;
      if (resolutionError?.name === 'AbortError') {
        throw resolutionError;
      }
      console.warn('Direct /go POST failed:', resolutionError?.message);
    }

    // Legacy fallback: parse the GET'd HTML for hx-post / window.open patterns.
    if (!finalDownloadUrl && pageHtml) {
      try {
        finalDownloadUrl = await resolveDownloadUrlFromHtml(pageHtml, url, controller.signal);
      } catch (error) {
        resolutionError = error || resolutionError;
        if (error?.name === 'AbortError') throw error;
      }
    }

    let error = null;
    if (!finalDownloadUrl) {
      if (resolutionError) {
        error = {
          message: resolutionError.message || 'Extraction failed',
          status: Number.isFinite(resolutionError.status) ? resolutionError.status : null,
          retryable: typeof resolutionError.retryable === 'boolean'
            ? resolutionError.retryable
            : (Number.isFinite(resolutionError.status) ? isRetryableHttpStatus(resolutionError.status) : true),
          retryAfterMs: Number.isFinite(resolutionError.retryAfterMs) ? resolutionError.retryAfterMs : null
        };
      } else if (pageStatus != null) {
        error = {
          message: pageStatus >= 500
            ? `Server returned HTTP ${pageStatus}`
            : 'No download URL found (HTTP ' + pageStatus + ')',
          status: pageStatus,
          retryable: isRetryableHttpStatus(pageStatus),
          retryAfterMs: null
        };
      } else {
        error = {
          message: 'Failed to reach fuckingfast',
          status: null,
          retryable: true,
          retryAfterMs: null
        };
      }
    }

    return {
      downloadUrl: finalDownloadUrl,
      sizeResult: sizeStructure,
      error
    };
  } finally {
    cleanup();
  }
}

async function runSizeCalculationJob(taskId) {
  const job = sizeJobs.get(taskId);
  if (!job) return;

  const concurrency = Math.max(1, Number(CONFIG.SIZE_CALC_CONCURRENCY || 1));
  const requestGapMs = Math.max(0, Number(CONFIG.SIZE_CALC_REQUEST_GAP_MS || 0));
  job.status = CONFIG.SIZE_STATUS.RUNNING;

  let nextIndex = 0;

  const worker = async () => {
    while (!job.controller.signal.aborted && nextIndex < job.urls.length) {
      const index = nextIndex;
      nextIndex += 1;

      if (index >= job.urls.length) {
        return;
      }

      const url = job.urls[index];

      if (job.controller.signal.aborted) {
        return;
      }

      const cached = getSizeCacheEntry(url);
      const bypassUnknownCache = Boolean(job.ignoreCacheForUnknown && cached && cached.status === CONFIG.SIZE_STATUS.UNKNOWN);
      if (cached && !bypassUnknownCache) {
        job.results[url] = {
          status: cached.status,
          bytes: cached.bytes,
          source: 'cache',
          error: cached.error || null,
          updatedAt: Date.now()
        };
        job.processed += 1;
        continue;
      }

      if (requestGapMs > 0 && index > 0) {
        await new Promise((resolve) => setTimeout(resolve, requestGapMs));
      }

      const result = await extractFileSizeFromPage(url, job.controller.signal);
      job.results[url] = {
        status: result.status,
        bytes: result.bytes,
        source: result.source,
        error: result.error || null,
        updatedAt: Date.now()
      };

      if (result.status === CONFIG.SIZE_STATUS.KNOWN || result.status === CONFIG.SIZE_STATUS.UNKNOWN) {
        setSizeCacheEntry(url, {
          status: result.status,
          bytes: result.bytes,
          source: result.source,
          error: result.error || null
        });
      }

      job.processed += 1;
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, job.urls.length) }, () => worker());

  try {
    await Promise.all(workers);

    if (job.controller.signal.aborted) {
      job.status = CONFIG.SIZE_STATUS.CANCELLED;
    } else {
      job.status = CONFIG.SIZE_STATUS.COMPLETED;
    }
  } catch (error) {
    if (job.controller.signal.aborted || error?.name === 'AbortError') {
      job.status = CONFIG.SIZE_STATUS.CANCELLED;
    } else {
      job.status = CONFIG.SIZE_STATUS.FAILED;
      job.error = error.message || 'Size calculation failed';
    }
  } finally {
    job.completedAt = Date.now();
    job.cleanupAt = Date.now() + SIZE_JOB_RETENTION_MS;
  }
}

async function handleStartSizeCalculation(request, sendResponse) {
  try {
    const inputUrls = Array.isArray(request.urls) ? request.urls : [];
    const urls = [...new Set(inputUrls.filter((url) => typeof url === 'string' && url.trim()))];

    if (urls.length === 0) {
      sendResponse({ success: false, error: 'No valid URLs provided' });
      return;
    }

    const taskId = createSizeTaskId();
    const controller = new AbortController();

    const job = {
      taskId,
      urls,
      status: CONFIG.SIZE_STATUS.IDLE,
      processed: 0,
      total: urls.length,
      results: {},
      ignoreCacheForUnknown: Boolean(request.ignoreCacheForUnknown),
      startedAt: Date.now(),
      completedAt: null,
      cleanupAt: null,
      error: null,
      controller
    };

    sizeJobs.set(taskId, job);

    runSizeCalculationJob(taskId).catch((error) => {
      const currentJob = sizeJobs.get(taskId);
      if (!currentJob) return;
      currentJob.status = CONFIG.SIZE_STATUS.FAILED;
      currentJob.error = error.message || 'Unexpected size calculation error';
      currentJob.completedAt = Date.now();
      currentJob.cleanupAt = Date.now() + SIZE_JOB_RETENTION_MS;
    });

    sendResponse({ success: true, taskId, total: urls.length });
  } catch (error) {
    sendResponse({ success: false, error: error.message || 'Failed to start size calculation' });
  }
}

async function handleGetSizeCalculationStatus(request, sendResponse) {
  const { taskId } = request;
  const job = sizeJobs.get(taskId);

  if (!job) {
    sendResponse({ success: false, error: 'Task not found' });
    return;
  }

  const progress = job.total > 0
    ? Math.round((job.processed / job.total) * 100)
    : 0;

  sendResponse({
    success: true,
    taskId,
    status: job.status,
    processed: job.processed,
    total: job.total,
    progress,
    results: job.results,
    error: job.error || null,
    startedAt: job.startedAt,
    completedAt: job.completedAt
  });
}

async function handleCancelSizeCalculation(request, sendResponse) {
  const { taskId } = request;
  const job = sizeJobs.get(taskId);

  if (!job) {
    sendResponse({ success: false, error: 'Task not found' });
    return;
  }

  job.controller.abort();
  job.status = CONFIG.SIZE_STATUS.CANCELLED;
  job.completedAt = Date.now();
  job.cleanupAt = Date.now() + SIZE_JOB_RETENTION_MS;

  sendResponse({ success: true, taskId });
}

/**
 * Handle download request
 */
async function handleDownload(request, sendResponse) {
  const { url, filename } = request;

  try {
    console.log('Starting download:', { url, filename });

    const downloadId = await browserAPI.downloads.download({
      url: url,
      filename: filename,
      saveAs: false,
      conflictAction: 'uniquify'
    });

    // Subscribe BEFORE reading state, then reconcile with a snapshot. Firefox
    // resolves downloads.download() only once the download is in progress, so
    // a fast file could reach 'complete' before a listener attached afterwards
    // would ever see the delta. Attaching first plus the snapshot closes both
    // orders: anything that already happened shows up in the snapshot, anything
    // later arrives as an event.
    const watcher = monitorDownload(downloadId);

    try {
      const [item] = await browserAPI.downloads.search({ id: downloadId });
      watcher.settleFromSnapshot(item);
    } catch (snapshotError) {
      console.warn('Download state snapshot unavailable:', snapshotError.message);
    }

    sendResponse({ success: true, downloadId: downloadId });
  } catch (error) {
    console.error('Download failed:', error);
    sendResponse({ success: false, error: error.message });
  }
}

/**
 * Make a tiny ranged GET to the direct download URL before handing it to the
 * page. This catches 5xx/HTML error pages before they can replace the page,
 * while only requesting one byte of the file (the body is cancelled as soon as
 * the response headers arrive).
 */
async function handlePreflightDownloadUrl(request, sendResponse) {
  const { url } = request;
  if (!url) {
    sendResponse({ success: false, error: 'Missing URL', retryable: false, status: null });
    return;
  }

  const timeoutMs = CONFIG.PREFLIGHT_TIMEOUT_MS || 15000;
  const { controller, cleanup } = createAbortControllerWithTimeout(timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Range': 'bytes=0-0',
        'Accept': '*/*'
      },
      credentials: 'include',
      cache: 'no-store',
      signal: controller.signal
    });

    const status = response.status;
    const contentType = response.headers.get('content-type') || '';
    const contentDisposition = response.headers.get('content-disposition') || '';
    const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After'));
    const totalBytes = parseResponseTotalBytes(response.headers, status);

    // Release the connection without downloading the file.
    try {
      if (response.body && typeof response.body.cancel === 'function') {
        await response.body.cancel();
      }
    } catch (cancelError) {
      // Ignore body-cancel errors.
    }
    cleanup();

    if (!response.ok) {
      sendResponse({
        success: false,
        status,
        retryable: isRetryableHttpStatus(status),
        retryAfterMs,
        error: `Server returned HTTP ${status}`
      });
      return;
    }

    const looksLikeHtml = /text\/html/i.test(contentType) &&
      !/attachment/i.test(contentDisposition);
    if (looksLikeHtml) {
      sendResponse({
        success: false,
        status,
        retryable: true,
        retryAfterMs,
        error: 'Server returned an HTML page instead of a file'
      });
      return;
    }

    sendResponse({ success: true, status, totalBytes });
  } catch (error) {
    cleanup();
    const aborted = error?.name === 'AbortError';
    sendResponse({
      success: false,
      status: null,
      retryable: true,
      retryAfterMs: null,
      error: aborted ? 'Request timeout' : ('Network error: ' + (error?.message || 'unknown'))
    });
  }
}

function parseResponseTotalBytes(headers, status) {
  const contentRange = headers.get('Content-Range') || '';
  const rangeMatch = /\/(\d+)\s*$/.exec(contentRange);
  const value = rangeMatch
    ? rangeMatch[1]
    : (status === 200 ? headers.get('Content-Length') : null);
  const totalBytes = Number(value);
  return Number.isSafeInteger(totalBytes) && totalBytes > 0 ? totalBytes : null;
}

function downloadStartedAtMs(item) {
  if (!item || !item.startTime) return null;
  if (typeof item.startTime === 'number') return item.startTime;
  const parsed = Date.parse(item.startTime);
  return Number.isFinite(parsed) ? parsed : null;
}

async function handleFindDownloadByUrl(request, sendResponse) {
  const { url, startedAfter } = request;
  try {
    const cutoff = Number.isFinite(startedAfter) ? startedAfter - 1500 : null;
    const matchesDownload = (item) => {
      if (!item) return false;
      const sameUrl = item.url === url || item.finalUrl === url;
      if (!sameUrl) return false;
      if (cutoff == null) return true;
      const startedAt = downloadStartedAtMs(item);
      return startedAt == null || startedAt >= cutoff;
    };

    let matches = [];
    try {
      const directItems = await browserAPI.downloads.search({ url });
      matches = (directItems || []).filter(matchesDownload);
    } catch (searchError) {
      matches = [];
    }

    if (matches.length === 0) {
      try {
        const recentItems = await browserAPI.downloads.search({ limit: 200 });
        matches = (recentItems || []).filter(matchesDownload);
      } catch (searchError) {
        matches = [];
      }
    }

    matches.sort((a, b) => (b.id || 0) - (a.id || 0));
    sendResponse({ success: true, item: mapDownloadItem(matches[0] || null) });
  } catch (error) {
    sendResponse({ success: false, error: error.message || 'Failed to search downloads' });
  }
}

async function handleGetDownloadStatus(request, sendResponse) {
  const { downloadId } = request;
  try {
    let items = [];
    try {
      items = await browserAPI.downloads.search({ id: downloadId });
    } catch (searchError) {
      items = [];
    }
    sendResponse({ success: true, item: mapDownloadItem(items && items[0] || null) });
  } catch (error) {
    sendResponse({ success: false, error: error.message || 'Failed to read download status' });
  }
}

async function handleRemoveDownload(request, sendResponse) {
  const { downloadId } = request;
  try {
    if (typeof browserAPI.downloads.removeFile === 'function') {
      try {
        await browserAPI.downloads.removeFile(downloadId);
      } catch (removeFileError) {
        // Partial downloads cannot always be removed this way.
      }
    }
    if (typeof browserAPI.downloads.erase === 'function') {
      try {
        await browserAPI.downloads.erase({ id: downloadId });
      } catch (eraseError) {
        // History entry may already be gone.
      }
    }
    sendResponse({ success: true });
  } catch (error) {
    sendResponse({ success: false, error: error.message || 'Failed to remove download' });
  }
}

/**
 * Watch a download until it settles.
 *
 * Returns { settleFromSnapshot } so the caller can reconcile the state that
 * existed before/around the subscription. Detaches exactly once, from every
 * path, and re-arms an idle timer on each delta so a suspended MV3 event page
 * cannot keep the listener registered forever.
 */
function monitorDownload(downloadId) {
  let settled = false;
  let idleTimer = null;

  const DETACH_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

  const detach = () => {
    if (settled) return;
    settled = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    try {
      browserAPI.downloads.onChanged.removeListener(listener);
    } catch (error) {
      console.error('Failed to detach download listener:', error);
    }
  };

  const rearmIdleTimer = () => {
    if (settled) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      console.warn(`Download ${downloadId} produced no changes for 30 minutes, detaching watcher`);
      detach();
    }, DETACH_TIMEOUT_MS);
  };

  const settleFromState = (state, errorCode) => {
    if (state === 'complete') {
      console.log(`Download ${downloadId} completed`);
      detach();
      return true;
    }
    if (state === 'interrupted') {
      console.error(`Download ${downloadId} interrupted:`, errorCode || 'unknown reason');
      detach();
      return true;
    }
    return false;
  };

  const listener = (delta) => {
    if (delta.id !== downloadId || settled) return;

    rearmIdleTimer();
    settleFromState(delta.state?.current, delta.error?.current);
  };

  browserAPI.downloads.onChanged.addListener(listener);
  rearmIdleTimer();

  return {
    settleFromSnapshot(item) {
      if (settled || !item) return;
      settleFromState(item.state, item.error);
    }
  };
}

/**
 * Get storage data
 */
async function handleGetStorage(request, sendResponse) {
  const { keys } = request;

  try {
    // Promise-based so this works in Chrome and Firefox. A trailing callback
    // is silently dropped by Firefox's browser.* namespace.
    const result = await browserAPI.storage.local.get(keys);
    sendResponse({ success: true, data: result || {} });
  } catch (error) {
    sendResponse({ success: false, error: error.message });
  }
}

/**
 * Set storage data
 */
async function handleSetStorage(request, sendResponse) {
  const { data } = request;

  try {
    await browserAPI.storage.local.set(data);
    sendResponse({ success: true });
  } catch (error) {
    sendResponse({ success: false, error: error.message });
  }
}

/**
 * Look for a newer extension release on GitHub.
 *
 * Chrome cannot auto-update an unpacked extension, so the popup only shows a
 * "new version available" notice. The result is cached in storage.local and
 * re-checked at most once a day; the popup renders the cache immediately and
 * never waits on the network.
 *
 * /releases/latest is NOT used: it is repo-wide, and the userscript publishes
 * userscript-v* releases in the same repository, so "latest" may not be an
 * extension release at all. Listing and filtering on tag_name avoids that.
 */
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const UPDATE_CHECK_KEY = 'update_check';
const UPDATE_RELEASES_URL =
  'https://api.github.com/repos/AyoubToueti/fitgirl-downloader-suite/releases?per_page=100';

async function handleCheckForUpdate(request, sendResponse) {
  try {
    const result = await browserAPI.storage.local.get([UPDATE_CHECK_KEY]);
    const cached = result[UPDATE_CHECK_KEY] || null;

    // Throttle: at most one network call per day per profile.
    if (cached && typeof cached.checkedAt === 'number' &&
        Date.now() - cached.checkedAt < UPDATE_CHECK_INTERVAL_MS) {
      sendResponse({ success: true, data: cached, cached: true });
      return;
    }

    const response = await fetch(UPDATE_RELEASES_URL, {
      headers: { 'Accept': 'application/vnd.github+json' }
    });

    if (!response.ok) {
      // Rate limit or transient failure: keep the previous cache, report no data.
      sendResponse({ success: false, error: 'HTTP ' + response.status, data: cached });
      return;
    }

    const releases = await response.json();
    if (!Array.isArray(releases)) {
      sendResponse({ success: false, error: 'Unexpected response shape', data: cached });
      return;
    }

    // GitHub returns newest first; take the first extension release.
    const release = releases.find((entry) =>
      entry && typeof entry.tag_name === 'string' &&
      entry.tag_name.startsWith('extension-v') && !entry.draft
    );

    if (!release) {
      sendResponse({ success: false, error: 'No extension release found', data: cached });
      return;
    }

    const next = {
      checkedAt: Date.now(),
      latestVersion: release.tag_name.slice('extension-v'.length),
      latestTag: release.tag_name,
      releaseUrl: release.html_url || ('https://github.com/AyoubToueti/fitgirl-downloader-suite/releases/tag/' + release.tag_name),
      // Preserve a dismissal so the same version is not advertised twice.
      dismissedVersion: cached ? cached.dismissedVersion || null : null
    };

    await browserAPI.storage.local.set({ [UPDATE_CHECK_KEY]: next });
    sendResponse({ success: true, data: next });
  } catch (error) {
    // Offline or blocked: never surface this to the user.
    console.error('FitGirl Downloader: update check failed:', error);
    sendResponse({ success: false, error: error.message });
  }
}

/**
 * Remove pictographic emoji and emoji skin-tone modifiers from a string.
 * Flags, dingbats and symbol glyphs are dropped, ASCII and letters kept.
 */
function stripEmoji(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Show browser notification
 */
async function handleShowNotification(request, sendResponse) {
  const { title, message } = request;

  // Queue notification. Strip any pictographic emoji so the OS notification
  // stays consistent with the extension's text-only UI.
  const cleanTitle = stripEmoji(title);
  const cleanMessage = stripEmoji(message);

  notificationQueue.push({ title: cleanTitle, message: cleanMessage });

  // Clear existing timeout
  if (notificationTimeout) {
    clearTimeout(notificationTimeout);
  }

  // Show last notification after 500ms of inactivity
  notificationTimeout = setTimeout(async () => {
    if (notificationQueue.length === 0) return;

    const notification = notificationQueue[notificationQueue.length - 1];
    notificationQueue = [];

    try {
      await browserAPI.notifications.create({
        type: 'basic',
        iconUrl: browserAPI.runtime.getURL('icons/icon128.png'),
        title: notification.title,
        message: notification.message,
        priority: 1
      });

      sendResponse({ success: true });
    } catch (error) {
      console.error('Notification failed:', error);
      sendResponse({ success: false, error: error.message });
    }
  }, 500);
}

/**
 * Update download statistics
 */
async function handleUpdateStats(request, sendResponse) {
  const { type, url, error } = request;

  try {
    // Promise-based: Firefox drops a trailing callback entirely, which used to
    // leave this handler silent and the popup stats permanently at zero.
    const result = await browserAPI.storage.local.get([
      CONFIG.STORAGE_KEYS.COMPLETED_URLS,
      CONFIG.STORAGE_KEYS.FAILED_URLS,
      CONFIG.STORAGE_KEYS.DOWNLOAD_STATS
    ]) || {};

    const completedUrls = result[CONFIG.STORAGE_KEYS.COMPLETED_URLS] || [];
    const failedUrls = result[CONFIG.STORAGE_KEYS.FAILED_URLS] || [];
    const stats = result[CONFIG.STORAGE_KEYS.DOWNLOAD_STATS] || {
      totalDownloads: 0,
      successfulDownloads: 0,
      failedDownloads: 0,
      lastUpdated: null
    };

    if (type === 'success') {
      if (!completedUrls.includes(url)) {
        completedUrls.push(url);
      }

      // Remove from failed if present
      const failedIndex = failedUrls.findIndex(f => f.url === url);
      if (failedIndex !== -1) {
        failedUrls.splice(failedIndex, 1);
        stats.failedDownloads = Math.max(0, stats.failedDownloads - 1);
      }

      stats.successfulDownloads++;
      stats.totalDownloads++;
    } else if (type === 'failure') {
      const existingFailed = failedUrls.find(f => f.url === url);
      if (existingFailed) {
        existingFailed.error = error;
        existingFailed.timestamp = Date.now();
      } else {
        failedUrls.push({
          url: url,
          error: error,
          timestamp: Date.now()
        });
        stats.failedDownloads++;
      }
      stats.totalDownloads++;
    }

    stats.lastUpdated = Date.now();

    await browserAPI.storage.local.set({
      [CONFIG.STORAGE_KEYS.COMPLETED_URLS]: completedUrls,
      [CONFIG.STORAGE_KEYS.FAILED_URLS]: failedUrls,
      [CONFIG.STORAGE_KEYS.DOWNLOAD_STATS]: stats
    });

    updateBadge(stats);
    sendResponse({ success: true });
  } catch (error) {
    console.error('Failed to update stats:', error);
    sendResponse({ success: false, error: error.message });
  }
}

/**
 * Update extension badge
 */
function updateBadge(stats) {
  const failedCount = stats.failedDownloads || 0;

  if (failedCount > 0) {
    browserAPI.action.setBadgeText({ text: failedCount.toString() });
    browserAPI.action.setBadgeBackgroundColor({ color: '#ef4444' });
  } else {
    browserAPI.action.setBadgeText({ text: '' });
  }
}

/**
 * Initialize extension
 */
async function initialize() {
  console.log('Initializing FitGirl Downloader extension...');

  try {
    const result = await browserAPI.storage.local.get([CONFIG.STORAGE_KEYS.DOWNLOAD_STATS]) || {};
    const stats = result[CONFIG.STORAGE_KEYS.DOWNLOAD_STATS];
    if (stats) {
      updateBadge(stats);
    }
  } catch (error) {
    console.error('Failed to restore badge state:', error);
  }

  console.log('FitGirl Downloader extension initialized');
}

// Initialize on install/update
browserAPI.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    console.log('Extension installed');
    initialize();
  } else if (details.reason === 'update') {
    console.log('Extension updated');
    initialize();
  }
});

initialize();

// Periodic cache cleanup
setInterval(() => {
  const now = Date.now();
  for (const [key, value] of urlCache.entries()) {
    if (now - value.timestamp > CACHE_EXPIRY) {
      urlCache.delete(key);
    }
  }

  for (const [taskId, job] of sizeJobs.entries()) {
    if (job.cleanupAt && now > job.cleanupAt) {
      sizeJobs.delete(taskId);
    }
  }

  const cacheTtl = CONFIG.SIZE_CACHE_TTL_MS || (6 * 60 * 60 * 1000);
  for (const [url, cacheEntry] of sizeCache.entries()) {
    if (now - cacheEntry.timestamp > cacheTtl) {
      sizeCache.delete(url);
    }
  }
}, 60000); // Every minute
