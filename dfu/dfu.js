// Wrapped in a function scope so no top-level declaration becomes a window
// property. Everything index.html needs is exported on window explicitly below.
(function () {
'use strict';

const DfuFileCheckResult = {
  ok: 0,
  warnOlderFirmware: 4,
  emptyFileName: 1,
  unsupportedFileType: 2,
  fileNameError: 3,
  warnUnverifiedFile: 9,
  deviceHwTypeMismatch: 5,
  deviceHwVersionUnknown: 6,
  deviceHwVersionMismatch: 7,
  fileHwVersionFormatError: 8,
  deviceFwTypeMismatch: 10,
  deviceFwVersionUnknown: 11,
  deviceFwVersionMismatch: 12,
  fileFwVersionFormatError: 13,
  deviceCannotUpgradeToSix: 14,
  invalidImage: 15,
};

const DFU_MANIFEST_URL = 'assets/dfu/manifest.json';
const HW_TYPES_READY = Boolean(
  window.HW_TYPES && window.getHwTypeLabel && window.getHwTypeFileName && window.loadDfuManifest
);

const FileNameHwEnum = window.HW_TYPES?.byId
  ? Object.fromEntries(
      Object.entries(window.HW_TYPES.byId).map(([key, value]) => [Number(key), value.fileName])
    )
  : {};

const FileNameFwEnum = {
  0: 'default',
  1: 'rhinoedge_tracker',
  2: 'elephantedge_tracker',
  3: 'wisentedge_tracker',
  4: 'cattracker_tracker',
  5: 'rangeredge_tracker',
  6: 'rhinopuck_tracker',
  7: 'scanneredge_tracker',
  8: 'collaredge_tracker',
  9: 'freeedge_tracker',
  10: 'fenceedge_tracker',
  11: 'horseedge_tracker',
  12: 'collaredgepico_tracker',
  13: 'collaredgenano_tracker',
  14: 'baboonedge_tracker',
  15: 'pangolinedge_tracker',
};

const HwTypeEnum = {
  unknown: 255,
};

const FwTypeEnum = {
  default: 0,
};

function normalizeHwTypeName(name) {
  if (name === 'rangeredge_airq_nrf52840') {
    return 'rangeredge_nrf52840';
  }
  return name;
}

function formatHwTypeLabel(name) {
  if (name === 'rangeredge_airq_nrf52840') {
    return 'rangeredge_nrf52840 (AirQ)';
  }
  return name;
}

const dfuCheckMessages = {
  [DfuFileCheckResult.ok]: 'DFU file looks good for this device.',
  [DfuFileCheckResult.warnOlderFirmware]: 'Selected firmware is older than the current device firmware. You can continue, but downgrading may not be supported.',
  [DfuFileCheckResult.emptyFileName]: 'Select a DFU file before continuing.',
  [DfuFileCheckResult.unsupportedFileType]: 'Unsupported DFU file type. Use a .bin or .zip file.',
  [DfuFileCheckResult.fileNameError]: 'DFU file name format is not recognized.',
  [DfuFileCheckResult.warnUnverifiedFile]: 'Selected file has not been checked for compatibility! By continuing to use this file, you confirm that you understand the risk of bricking the connected device.',
  [DfuFileCheckResult.deviceHwTypeMismatch]: 'Hardware type does not match the connected device.',
  [DfuFileCheckResult.deviceHwVersionUnknown]: 'Device hardware version is unknown.',
  [DfuFileCheckResult.deviceHwVersionMismatch]: 'Hardware version does not match the connected device.',
  [DfuFileCheckResult.fileHwVersionFormatError]: 'Hardware version in the file name is invalid.',
  [DfuFileCheckResult.deviceFwTypeMismatch]: 'Firmware type does not match the connected device.',
  [DfuFileCheckResult.deviceFwVersionUnknown]: 'Device firmware version is unknown.',
  [DfuFileCheckResult.deviceFwVersionMismatch]: 'Firmware version in the file is older than the device.',
  [DfuFileCheckResult.fileFwVersionFormatError]: 'Firmware version in the file name is invalid.',
  [DfuFileCheckResult.deviceCannotUpgradeToSix]: 'This device cannot be upgraded to 6.0 or newer firmware without first installing the v5 migration firmware.',
  [DfuFileCheckResult.invalidImage]: 'Selected file is not a valid MCUboot image (corrupt or truncated).',
};

const dfuState = {
  deviceInfo: null,
  file: null,
  fileData: null,
  fileImageInfo: null,
  fileVersion: null,
  checkResult: DfuFileCheckResult.emptyFileName,
  bundledEntries: [],
  bundledEntriesAll: [],
  bundledEntriesByPath: new Map(),
  connected: false,
  connecting: false,
  uploadReady: false,
  mcumgr: null,
  existingDevice: null,
  useExistingConnection: false,
  pendingImageState: null,
  imageStateSilent: false,
  awaitingReboot: false,
  expectedImageHash: null,
  expectedImageHashBytes: null,
  expectedImageVersion: null,
  reconnectTimer: null,
  reconnectStart: null,
  reconnectAttempts: 0,
  autoReconnectActive: false,
  reconnectGeneration: 0,
  rebootWatchdog: null,
  rebootResends: 0,
  wakeLock: null,
  uploadStartedAt: null,
  uploadTotalBytes: 0,
  uploadAckedBytes: 0,
  autoActivateArmed: false,
  autoActivateInProgress: false,
  postUploadInProgress: false,
  userConfirmed: false,
  validHwVersionsByType: new Map(),
  uploadInProgress: false,
  bundledLoaded: false,
  firmwarePresence: 'unknown',
  presenceCheckId: 0,
  selectionInProgress: false,
  selectionRequestId: 0,
};

window.isDfuSessionActive = () => Boolean(
  dfuState.uploadInProgress
  || dfuState.awaitingReboot
  || dfuState.autoActivateInProgress
);
window.isDfuConnectionBusy = () => Boolean(dfuState.connected || dfuState.connecting);
window.hasPendingDfuSelection = () => Boolean(dfuState.fileData || dfuState.file);
window.isDfuUploadInProgress = () => Boolean(dfuState.uploadInProgress);

let elements = null;
let lastLoggedProgress = null;
let lastChunkAckLogAt = 0;
let lastChunkAckOffset = 0;
let handlersAttached = false;

const DFU_PENDING_KEY = 'dfuPending';
// After a reset the device is silent while MCUboot swaps the image. Reconnect
// attempts are sequential. Chrome on Windows and Android gives up on a connect after its
// own timeout, but Chrome on macOS (CoreBluetooth) can wait on gatt.connect() forever when
// the device is not advertising at that moment, so each attempt is cut off after
// AUTO_RECONNECT_ATTEMPT_TIMEOUT_MS and started again. After AUTO_RECONNECT_SCAN_OFFER_MS the
// overlay also offers "Scan for device" while the attempts go on.
const AUTO_RECONNECT_INITIAL_DELAY_MS = 3000;
const AUTO_RECONNECT_RETRY_DELAY_MS = 2000;
const AUTO_RECONNECT_ATTEMPT_TIMEOUT_MS = 20000;
const AUTO_RECONNECT_SCAN_OFFER_MS = 60000;
const AUTO_RECONNECT_TOTAL_MS = 180000;
const REBOOT_WATCHDOG_MS = 15000;

function isAppUpdateFile(fileName) {
  return String(fileName || '').trim().toLowerCase() === 'app_update.bin';
}

function bindElements() {
  elements = {
    deviceName: document.getElementById('dfu-device-name'),
    deviceHw: document.getElementById('dfu-device-hw'),
    deviceFw: document.getElementById('dfu-device-fw'),
    deviceUpdated: document.getElementById('dfu-device-updated'),
    deviceWarning: document.getElementById('dfu-device-warning'),
    fileInput: document.getElementById('dfu-file'),
    fileStatus: document.getElementById('dfu-file-status'),
    checkStatus: document.getElementById('dfu-check-status'),
    fileMatchStatus: document.getElementById('dfu-file-match'),
    userStatus: document.getElementById('dfu-user-status'),
    bundledSelect: document.getElementById('dfu-bundled-select'),
    bundledStatus: document.getElementById('dfu-bundled-status'),
    bundledPicker: document.getElementById('dfu-bundled-picker'),
    confirmationPanel: document.getElementById('dfu-confirmation'),
    confirmCancelButton: document.getElementById('dfu-confirm-cancel'),
    confirmProceedButton: document.getElementById('dfu-confirm-proceed'),
    uploadSection: document.getElementById('dfu-upload-section'),
    uploadButton: document.getElementById('dfu-upload'),
    cancelButton: document.getElementById('dfu-cancel'),
    reconnectButton: document.getElementById('dfu-reconnect'),
    resetSessionButton: document.getElementById('dfu-reset-session'),
    finishButton: document.getElementById('dfu-finish'),
    refreshStateButton: document.getElementById('dfu-refresh-state'),
    testImageButton: document.getElementById('dfu-test-image'),
    confirmImageButton: document.getElementById('dfu-confirm-image'),
    imageStateList: document.getElementById('dfu-image-state-list'),
    waitingOverlay: document.getElementById('dfu-waiting-overlay'),
    waitingScanButton: document.getElementById('dfu-waiting-scan'),
    waitingCountdown: document.getElementById('dfu-waiting-countdown'),
    waitingText: document.getElementById('dfu-waiting-text'),
    waitingSpinner: document.getElementById('dfu-waiting-spinner'),
    waitingContinueButton: document.getElementById('dfu-waiting-continue'),
    waitingRetryButton: document.getElementById('dfu-waiting-retry'),
    uploadMtu: document.getElementById('dfu-upload-mtu'),
    uploadTimeout: document.getElementById('dfu-upload-timeout'),
    uploadWindow: document.getElementById('dfu-upload-window'),
    progressBar: document.getElementById('dfu-progress-bar'),
    progressText: document.getElementById('dfu-progress-text'),
    mainLog: document.getElementById('log'),
    disconnectButton: document.getElementById('dfu-disconnect'),
    connectionStatus: document.getElementById('dfu-connection-status'),
    uploadStatusList: document.getElementById('dfu-upload-status-list'),
  };
  return elements;
}

// DFU lines carry the time to the millisecond, so a support log shows how long each step took
// (a disconnect 2 s or 20 s after the upload started point to different causes).
function formatDfuLogTime(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function logDfu(message, isError = false) {
  if (!elements || !elements.mainLog) return;
  const line = document.createElement('div');
  line.textContent = `[${formatDfuLogTime()}] DFU: ${message}`;
  line.classList.add('log-entry');
  if (isError) {
    line.classList.add('error');
  }
  elements.mainLog.appendChild(line);
  elements.mainLog.scrollTop = elements.mainLog.scrollHeight;
}

function setBundledStatus(message) {
  if (!elements || !elements.bundledStatus) return;
  elements.bundledStatus.textContent = message;
}

function setUserStatus(message, status = '') {
  if (!elements || !elements.userStatus) return;
  elements.userStatus.textContent = message;
  elements.userStatus.classList.toggle('hidden', !message);
  elements.userStatus.classList.remove('success', 'warning', 'danger', 'error');
  if (status) {
    elements.userStatus.classList.add(status);
  }
}

// Air quality (AirQ) builds are a separate product for rangeredge collars that carry the air
// quality sensor; the device cannot tell the app which build it needs (the firmware type
// field has no AirQ value), so the list keeps them apart and labels the standard release
// most people need.
function isAirQualityEntry(entry) {
  return /airq/i.test(entry.hwType || '') || /^air-quality/i.test(entry.releaseId || '') || entry.product === 'air-quality';
}

function compareEntriesNewestFirst(a, b) {
  const byVersion = versionCompare(b.firmwareVersion || '0', a.firmwareVersion || '0');
  if (byVersion !== 0) return byVersion;
  const byHwType = String(a.hwType || '').localeCompare(String(b.hwType || ''));
  if (byHwType !== 0) return byHwType;
  return versionCompare(b.hwVersion || '0', a.hwVersion || '0');
}

function latestFirmwareVersion(entries) {
  return entries.reduce((latest, entry) => (
    !latest || versionCompare(entry.firmwareVersion || '0', latest) > 0 ? (entry.firmwareVersion || '0') : latest
  ), '');
}

function buildBundledLabel(entry, { latest = false } = {}) {
  const airq = isAirQualityEntry(entry);
  const tags = [];
  if (latest) tags.push(airq ? 'latest AirQ' : 'latest');
  if (/migration/i.test(entry.releaseId || '')) tags.push('migration');
  const version = entry.firmwareVersion ? `v${entry.firmwareVersion}` : (entry.releaseId || 'unknown');
  const hwTypeLabel = entry.hwType ? formatHwTypeLabel(entry.hwType) : 'unknown hardware';
  const hw = entry.hwType ? `${hwTypeLabel}@${entry.hwVersion || '?'}` : 'unknown hardware';
  return `${version}${tags.length ? ` (${tags.join(', ')})` : ''} • ${hw}`;
}

function appendBundledGroup(select, label, entries, latestVersion) {
  if (!entries.length) return;
  const group = document.createElement('optgroup');
  group.label = label;
  entries.forEach(entry => {
    const option = document.createElement('option');
    option.value = entry.path;
    option.textContent = buildBundledLabel(entry, { latest: entry.firmwareVersion === latestVersion });
    option.title = entry.releaseId || '';
    group.appendChild(option);
  });
  select.appendChild(group);
}

function setBundledHint(message) {
  const hint = document.getElementById('dfu-bundled-hint');
  if (!hint) return;
  hint.textContent = message || '';
  hint.classList.toggle('hidden', !message);
}

function renderBundledOptions(entries, selectedPath = '') {
  if (!elements || !elements.bundledSelect) return;
  dfuState.bundledEntries = entries;
  dfuState.bundledEntriesByPath = new Map(entries.map(entry => [entry.path, entry]));

  elements.bundledSelect.innerHTML = '';

  if (!entries.length) {
    if (elements.bundledPicker) {
      elements.bundledPicker.classList.toggle('hidden', dfuState.bundledLoaded);
    }
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'No updates available';
    elements.bundledSelect.appendChild(option);
    elements.bundledSelect.disabled = true;
    setBundledHint('');
    return;
  }

  if (elements.bundledPicker) {
    elements.bundledPicker.classList.remove('hidden');
  }
  // Newest first, standard builds before AirQ builds, and the latest standard release in a
  // group of its own at the top so it is the obvious pick.
  const standard = entries.filter(entry => !isAirQualityEntry(entry)).sort(compareEntriesNewestFirst);
  const airq = entries.filter(isAirQualityEntry).sort(compareEntriesNewestFirst);
  const latestStandard = latestFirmwareVersion(standard);
  const latestAirq = latestFirmwareVersion(airq);
  const recommended = standard.filter(entry => entry.firmwareVersion === latestStandard);
  const older = standard.filter(entry => entry.firmwareVersion !== latestStandard);

  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = latestStandard
    ? `Select firmware version (most collars need v${latestStandard})`
    : 'Select firmware version';
  elements.bundledSelect.appendChild(placeholder);

  appendBundledGroup(elements.bundledSelect, latestStandard ? `Recommended: latest standard firmware v${latestStandard}` : 'Standard firmware', recommended, latestStandard);
  appendBundledGroup(elements.bundledSelect, 'Older standard firmware', older, latestStandard);
  appendBundledGroup(elements.bundledSelect, 'Air quality (AirQ) builds: only for collars with the air quality sensor', airq, latestAirq);

  if (airq.length && standard.length) {
    setBundledHint(`Most collars need the latest standard firmware (v${latestStandard}). AirQ builds only run on rangeredge collars fitted with the air quality sensor; do not pick one for other collars.`);
  } else if (older.length) {
    setBundledHint(`Most collars need the latest firmware (v${latestStandard}). Older versions are listed for downgrades and migrations.`);
  } else {
    setBundledHint('');
  }
  if (selectedPath && dfuState.bundledEntriesByPath.has(selectedPath)) {
    elements.bundledSelect.value = selectedPath;
  }
  elements.bundledSelect.disabled = false;
}

function normalizeVersionString(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  const parts = trimmed.split('.');
  if (parts.length === 2) {
    return `${parts[0]}.${parts[1]}.0`;
  }
  return trimmed;
}

function getDeviceHwTypeFileName() {
  if (!window.getHwTypeFileName) return '';
  if (!dfuState.deviceInfo || !Number.isFinite(dfuState.deviceInfo.hwType)) {
    return '';
  }
  return window.getHwTypeFileName(dfuState.deviceInfo.hwType) || '';
}

function shouldIncludeBundledEntry(entry) {
  if (!entry) return false;
  const deviceHwTypeName = getDeviceHwTypeFileName();
  const deviceHwVersion = normalizeVersionString(dfuState.deviceInfo?.hwVersion || '');
  const deviceFwVersion = normalizeVersionString(dfuState.deviceInfo?.fwVersion || '');

  const normalizedEntryHwType = entry.hwType ? normalizeHwTypeName(entry.hwType) : '';
  const normalizedDeviceHwType = deviceHwTypeName ? normalizeHwTypeName(deviceHwTypeName) : '';

  if (normalizedDeviceHwType && normalizedEntryHwType && normalizedEntryHwType !== normalizedDeviceHwType) {
    return false;
  }

  if (deviceHwVersion && entry.hwVersion) {
    if (normalizeVersionString(entry.hwVersion) !== deviceHwVersion) {
      return false;
    }
  }

  if (deviceFwVersion && entry.firmwareVersion) {
    const deviceFwVersionFive = versionCompare(deviceFwVersion, '5.0');
    const fileFwVersionSix = versionCompare(entry.firmwareVersion, '6.0');
    if (deviceFwVersionFive === -1 && fileFwVersionSix !== -1) {
      return false;
    }
    if (deviceFwVersionFive !== -1 && fileFwVersionSix === -1) {
      return false;
    }
  }

  return true;
}

function applyBundledFilter() {
  if (!elements || !elements.bundledSelect) return;
  const entries = dfuState.bundledEntriesAll || [];
  const selectedPath = elements.bundledSelect.value || '';
  if (!dfuState.deviceInfo) {
    renderBundledOptions(entries, selectedPath);
    return;
  }
  const filtered = entries.filter(shouldIncludeBundledEntry);
  renderBundledOptions(filtered, selectedPath);
}

function getSelectedBundledEntry() {
  if (!elements || !elements.bundledSelect) return null;
  const path = elements.bundledSelect.value;
  if (!path) return null;
  return dfuState.bundledEntriesByPath.get(path) || null;
}

async function loadBundledManifest() {
  if (!elements || !elements.bundledSelect) return;
  dfuState.bundledLoaded = false;
  elements.bundledSelect.disabled = true;
  setBundledStatus('Loading built-in updates...');
  setUserStatus('Loading available firmware versions...');
  try {
    assertHardwareTypesReady();
    const manifest = await window.loadDfuManifest();
    const releases = Array.isArray(manifest?.releases) ? manifest.releases : [];
    const entries = releases.flatMap(release => {
      const files = Array.isArray(release?.files) ? release.files : [];
      return files.map(file => ({
        releaseId: release.releaseId,
        product: release.product,
        firmwareVersion: release.firmwareVersion,
        hwType: file.hwType,
        hwVersion: file.hwVersion,
        fileName: file.fileName,
        path: file.path,
      }));
    }).filter(entry => entry.path && entry.fileName);

    if (window.getValidHwVersionsByType) {
      dfuState.validHwVersionsByType = await window.getValidHwVersionsByType();
    }

    dfuState.bundledEntriesAll = entries;
    applyBundledFilter();
    if (!entries.length) {
      setBundledStatus('No built-in updates available.');
      setUserStatus('No firmware updates are available for this device.', 'warning');
    } else if (!dfuState.bundledEntries.length && dfuState.deviceInfo) {
      setBundledStatus('No built-in updates match this device.');
      setUserStatus('No firmware updates match this device.', 'warning');
    } else {
      setBundledStatus('Built-in updates available.');
      setUserStatus('');
    }
  } catch (error) {
    dfuState.bundledEntriesAll = [];
    renderBundledOptions([]);
    setBundledStatus('Built-in update list unavailable.');
    setUserStatus('Firmware update list unavailable.', 'error');
    logDfu(`Bundled DFU manifest load failed: ${error.message || error}`, true);
  } finally {
    dfuState.bundledLoaded = true;
    if (dfuState.bundledEntries && dfuState.bundledEntries.length) {
      if (elements.bundledPicker) {
        elements.bundledPicker.classList.remove('hidden');
      }
    } else if (elements.bundledPicker) {
      elements.bundledPicker.classList.add('hidden');
    }
  }
}

async function loadBundledFile(entry) {
  if (!entry || !entry.path || !entry.fileName) return;
  const selectionRequestId = ++dfuState.selectionRequestId;
  dfuState.selectionInProgress = true;
  setBundledStatus(`Loading ${entry.fileName}...`);
  setUserStatus('Checking selected update...');
  updateMainDfuFlowUi();
  try {
    const response = await fetch(entry.path);
    if (!response.ok) {
      throw new Error(`File fetch failed: ${response.status}`);
    }
    const blob = await response.blob();
    if (selectionRequestId !== dfuState.selectionRequestId) {
      return false;
    }
    const file = new File([blob], entry.fileName, { type: 'application/octet-stream' });
    if (elements.fileInput) {
      elements.fileInput.value = '';
    }
    await handleFileSelection({ target: { files: [file] } });
    if (selectionRequestId !== dfuState.selectionRequestId) {
      return false;
    }
    setBundledStatus(`Loaded ${entry.fileName}.`);
    if (isCheckAllowed(dfuState.checkResult)) {
      dfuState.userConfirmed = true;
      showConfirmationPanel(false);
      showUploadSection();
      updateUploadButtons();
      setSelectionReadyStatus('start');
      if (dfuState.connected) {
        evaluateSelectedFirmwarePresence();
      }
    }
    return true;
  } catch (error) {
    setBundledStatus('Failed to load built-in update.');
    setUserStatus('Failed to load the selected update.', 'error');
    logDfu(`Bundled DFU file load failed: ${error.message || error}`, true);
    return false;
  } finally {
    if (selectionRequestId === dfuState.selectionRequestId) {
      dfuState.selectionInProgress = false;
      updateMainDfuFlowUi();
    }
  }
}

function updateUploadStatus(step, state, detail = '') {
  if (!elements || !elements.uploadStatusList) return;
  const item = elements.uploadStatusList.querySelector(`[data-step="${step}"]`);
  if (!item) return;
  item.classList.remove('active', 'completed', 'error', 'warning', 'danger');
  if (state && state !== 'pending') {
    item.classList.add(state);
  }
  const detailSpan = item.querySelector('.status-detail');
  if (detailSpan) {
    detailSpan.textContent = detail;
  }
}

function resetUploadStatus(keepFile = false) {
  if (!elements || !elements.uploadStatusList) return;
  const items = Array.from(elements.uploadStatusList.querySelectorAll('li'));
  items.forEach(item => {
    const step = item.getAttribute('data-step');
    if (keepFile && step === 'file') {
      return;
    }
    item.classList.remove('active', 'completed', 'error', 'warning', 'danger');
    const detailSpan = item.querySelector('.status-detail');
    if (detailSpan) {
      detailSpan.textContent = '';
    }
  });
}

function readDeviceInfo() {
  const stored = sessionStorage.getItem('dfuDeviceInfo');
  if (!stored) {
    return null;
  }
  try {
    return JSON.parse(stored);
  } catch (error) {
    return null;
  }
}

function readPendingDfu() {
  const stored = sessionStorage.getItem(DFU_PENDING_KEY);
  if (!stored) return null;
  try {
    return JSON.parse(stored);
  } catch (error) {
    return null;
  }
}

function savePendingDfu(info) {
  try {
    sessionStorage.setItem(DFU_PENDING_KEY, JSON.stringify(info));
  } catch (error) {
    logDfu('Failed to store pending DFU info.', true);
  }
}

function clearPendingDfu() {
  dfuState.awaitingReboot = false;
  dfuState.expectedImageHash = null;
  dfuState.expectedImageHashBytes = null;
  dfuState.expectedImageVersion = null;
  dfuState.autoActivateArmed = false;
  dfuState.autoActivateInProgress = false;
  if (dfuState.reconnectTimer) {
    clearTimeout(dfuState.reconnectTimer);
    dfuState.reconnectTimer = null;
  }
  clearRebootWatchdog();
  dfuState.reconnectAttempts = 0;
  dfuState.autoReconnectActive = false;
  releaseWakeLock();
  try {
    sessionStorage.removeItem(DFU_PENDING_KEY);
  } catch (error) {
    logDfu('Failed to clear pending DFU info.', true);
  }
}

function setDfuStepGroup(state = 'pending', detail = '') {
  updateUploadStatus('state', state, detail);
  updateUploadStatus('test', state, detail);
  updateUploadStatus('reboot', state, detail);
  updateUploadStatus('reconnect', state, detail);
  updateUploadStatus('verify', state, detail);
  updateUploadStatus('confirm', state, detail);
}

function formatUpdatedAt(timestamp) {
  if (!timestamp) {
    return 'Not available';
  }
  const date = new Date(timestamp);
  return date.toLocaleString('nl-NL');
}

function renderDeviceInfo(info) {
  if (!elements) return;
  if (!info) {
    elements.deviceName.textContent = 'Unknown';
    elements.deviceHw.textContent = 'Unknown';
    elements.deviceFw.textContent = 'Unknown';
    elements.deviceUpdated.textContent = 'Not available';
    elements.deviceWarning.classList.remove('hidden');
    return;
  }

  elements.deviceWarning.classList.add('hidden');
  elements.deviceName.textContent = info.deviceName || 'Unknown';
  elements.deviceHw.textContent = `${info.hwTypeLabel || 'Unknown'} (v${info.hwVersion || '?'})`;
  elements.deviceFw.textContent = `v${info.fwVersion || '?'} (type ${info.fwTypeLabel || 'unknown'})`;
  elements.deviceUpdated.textContent = formatUpdatedAt(info.updatedAt);
}

function checkFilenameBasic(fileName) {
  const trimmed = String(fileName || '').trim();
  if (!trimmed) {
    return DfuFileCheckResult.emptyFileName;
  }
  const lower = trimmed.toLowerCase();
  const parts = lower.split('-');
  if (parts.length < 5) {
    return DfuFileCheckResult.fileNameError;
  }
  const last = parts[parts.length - 1];
  const ext = last.split('.').pop();
  if (!ext || !['bin', 'zip'].includes(ext)) {
    return DfuFileCheckResult.unsupportedFileType;
  }
  return DfuFileCheckResult.ok;
}

function versionCompare(versionA, versionB) {
  const a = String(versionA || '').split('.').map(part => Number.parseInt(part, 10) || 0);
  const b = String(versionB || '').split('.').map(part => Number.parseInt(part, 10) || 0);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff > 0) return 1;
    if (diff < 0) return -1;
  }
  return 0;
}

// The MCUboot header of every OpenCollar build carries version 0.0.0, so the header is no
// source for the version people see. The release version is in the file name
// (open-collar-<hw>-hv<x.y.z>-v<major.minor.patch>.bin); a header version only counts when
// it holds a real number.
function firmwareVersionFromFileName(fileName) {
  const match = String(fileName || '').match(/-v(\d+\.\d+\.\d+)(?:[-_.][a-z0-9_.-]*?)?\.(?:bin|zip)$/i);
  return match ? match[1] : null;
}

function meaningfulVersion(version) {
  const text = version == null ? '' : String(version).trim();
  if (!text || /^0+(\.0+)*$/.test(text)) return null;
  return text;
}

// The version of the selected firmware file: from its name, else from a non-zero header.
function selectedFirmwareVersion() {
  return dfuState.fileVersion || meaningfulVersion(dfuState.fileImageInfo && dfuState.fileImageInfo.version);
}

function checkDfuFileName(fileName, deviceType, deviceFwVersion, deviceHwType, deviceHwVersion) {
  if (!HW_TYPES_READY) {
    return DfuFileCheckResult.warnUnverifiedFile;
  }
  if (isAppUpdateFile(fileName)) {
    return DfuFileCheckResult.warnUnverifiedFile;
  }
  const basic = checkFilenameBasic(fileName);
  if (basic !== 0) {
    return basic;
  }

  const fileNameArray = fileName.toLowerCase().split('-');
  const fileArrayLength = fileNameArray.length;
  const fwVerOrQualifierArray = fileNameArray[fileArrayLength - 1].split('.');
  const indexOfFileType = fwVerOrQualifierArray.length - 1;
  const fileType = fwVerOrQualifierArray[indexOfFileType];

  let fileHwType = '';
  let fileHwVersion = '';
  let fileFwType = '';
  let fileFwVersion = '';

  if (fileNameArray[1] === 'app') {
    fileFwType = fileNameArray[0];
    fileHwType = fileNameArray[2];
    fileHwVersion = fileNameArray[3];
    fileFwVersion = fileNameArray[4];
  } else if (fileNameArray[1] === 'collar') {
    fileFwType = 'default';
    fileHwType = fileNameArray[2];
    fileHwVersion = fileNameArray[3];
    fileFwVersion = fileNameArray[4];
  } else {
    return DfuFileCheckResult.fileNameError;
  }

  if (deviceHwType !== HwTypeEnum.unknown) {
    const hwTypeString = FileNameHwEnum[deviceHwType];
    const normalizedDeviceHw = normalizeHwTypeName(hwTypeString);
    const normalizedFileHw = normalizeHwTypeName(fileHwType);
    if (normalizedDeviceHw !== normalizedFileHw) {
      return DfuFileCheckResult.deviceHwTypeMismatch;
    }

    if (deviceHwVersion === '') {
      return DfuFileCheckResult.deviceHwVersionUnknown;
    }
    const hwVersionString = `hv${deviceHwVersion}.0`;
    if (fileHwVersion.length < 7) {
      return DfuFileCheckResult.fileHwVersionFormatError;
    }
    if (fileHwVersion !== hwVersionString) {
      return DfuFileCheckResult.deviceHwVersionMismatch;
    }
  }

  if (deviceType !== FwTypeEnum.default) {
    const fwTypeString = FileNameFwEnum[deviceType];
    if (fileFwType !== 'default' && fwTypeString !== fileFwType) {
      return DfuFileCheckResult.deviceFwTypeMismatch;
    }

    if (deviceFwVersion === '') {
      return DfuFileCheckResult.deviceFwVersionUnknown;
    }
    const deviceFwVersionString = `${deviceFwVersion}.0`;
    const fileFwVersionString = fileFwVersion.slice(1).replace(`.${fileType}`, '');
    if (fileFwVersionString.length < 5) {
      return DfuFileCheckResult.fileFwVersionFormatError;
    }
    const result = versionCompare(fileFwVersionString, deviceFwVersionString);
    if (result === -1) {
      return DfuFileCheckResult.warnOlderFirmware;
    }

    const fileFwVersionSix = versionCompare(fileFwVersionString, '6.0');
    const deviceFwVersionFive = versionCompare(deviceFwVersionString, '5.0');
    if (fileFwVersionSix !== -1 && deviceFwVersionFive === -1) {
      return DfuFileCheckResult.deviceCannotUpgradeToSix;
    }
  }
  return DfuFileCheckResult.ok;
}

function getCheckStatusType(result) {
  switch (result) {
    case DfuFileCheckResult.ok:
      return 'success';
    case DfuFileCheckResult.warnOlderFirmware:
      return 'warning';
    case DfuFileCheckResult.warnUnverifiedFile:
      return 'danger';
    case DfuFileCheckResult.emptyFileName:
      return '';
    default:
      return 'error';
  }
}

function isCheckAllowed(result) {
  return result === DfuFileCheckResult.ok
    || result === DfuFileCheckResult.warnOlderFirmware
    || result === DfuFileCheckResult.warnUnverifiedFile;
}

function getSelectionReadyStatus(action = 'start') {
  const status = getCheckStatusType(dfuState.checkResult);
  if (dfuState.checkResult === DfuFileCheckResult.warnOlderFirmware) {
    const suffix = action === 'continue'
      ? ' Continuing will activate this already-loaded firmware.'
      : ' Start the update only if you intend to downgrade.';
    return {
      message: `${dfuCheckMessages[DfuFileCheckResult.warnOlderFirmware]}${suffix}`,
      status,
    };
  }
  if (dfuState.checkResult === DfuFileCheckResult.warnUnverifiedFile) {
    const suffix = action === 'continue'
      ? ' Continuing will activate this already-loaded file.'
      : ' Start the update only if you accept this risk.';
    return {
      message: `${dfuCheckMessages[DfuFileCheckResult.warnUnverifiedFile]}${suffix}`,
      status,
    };
  }
  if (action === 'continue') {
    return {
      message: 'Update is already loaded on the device. Continue to activate it.',
      status: 'success',
    };
  }
  return {
    message: 'Update ready. Start the firmware update when you are ready.',
    status: status || 'success',
  };
}

function setSelectionReadyStatus(action = 'start') {
  const ready = getSelectionReadyStatus(action);
  setUserStatus(ready.message, ready.status);
}

function updateCheckStatus(result) {
  if (!elements) return;
  dfuState.checkResult = result;
  const message = dfuCheckMessages[result] || 'DFU file check failed.';
  elements.checkStatus.textContent = message;
  elements.checkStatus.classList.remove('success', 'warning', 'danger', 'error');
  const statusType = getCheckStatusType(result);
  if (statusType) {
    elements.checkStatus.classList.add(statusType);
  }
  if (isCheckAllowed(result)) {
    if (dfuState.userConfirmed) {
      showUploadSection();
    } else {
      hideUploadSection();
    }
  } else {
    hideUploadSection();
  }
}

function showConfirmationPanel(show) {
  if (!elements || !elements.confirmationPanel) return;
  elements.confirmationPanel.classList.toggle('hidden', !show);
}

function resetConfirmationState() {
  dfuState.userConfirmed = false;
  showConfirmationPanel(false);
}

function resetFirmwarePresenceState() {
  dfuState.presenceCheckId += 1;
  dfuState.firmwarePresence = 'unknown';
  if (elements && elements.uploadButton) {
    elements.uploadButton.textContent = 'Start DFU upload';
    elements.uploadButton.classList.remove('hidden');
  }
  if (elements && elements.cancelButton) {
    elements.cancelButton.classList.remove('hidden');
  }
}

function updateFirmwarePresenceUi(presence = null) {
  if (!elements) return;
  const status = presence && presence.status ? presence.status : dfuState.firmwarePresence;
  dfuState.firmwarePresence = status || 'unknown';

  if (elements.uploadButton) {
    elements.uploadButton.classList.toggle('hidden', status === 'active');
    elements.uploadButton.textContent = (status === 'present' || status === 'pending')
      ? 'Continue update'
      : 'Start DFU upload';
  }
  if (elements.cancelButton) {
    elements.cancelButton.classList.toggle('hidden', status === 'active');
  }

  if (status === 'active') {
    setUserStatus('This firmware is already installed.', 'success');
    updateUploadStatus('start', 'completed', 'Already active');
    updateUploadStatus('finish', 'completed', 'Done');
    updateUploadStatus('state', 'completed', 'Checked');
    updateUploadStatus('test', 'completed', 'Not required');
    updateUploadStatus('reboot', 'completed', 'Not required');
    updateUploadStatus('reconnect', 'completed', 'Not required');
    updateUploadStatus('verify', 'completed', 'Active');
    updateUploadStatus('confirm', 'completed', 'Confirmed');
  } else if (status === 'present') {
    setSelectionReadyStatus('continue');
    updateUploadStatus('start', 'completed', 'Skipped');
    updateUploadStatus('finish', 'completed', 'Already loaded');
    updateUploadStatus('state', 'completed', 'Found image');
  } else if (status === 'pending') {
    const ready = getSelectionReadyStatus('continue');
    setUserStatus(`${ready.message} It is already marked for activation.`, ready.status);
    updateUploadStatus('start', 'completed', 'Skipped');
    updateUploadStatus('finish', 'completed', 'Already loaded');
    updateUploadStatus('state', 'completed', 'Found image');
    updateUploadStatus('test', 'completed', 'Already pending');
  } else if (status === 'missing') {
    setSelectionReadyStatus('start');
  } else if (dfuState.userConfirmed && isCheckAllowed(dfuState.checkResult)) {
    setSelectionReadyStatus('start');
  }

  updateUploadButtons();
}

function updateMainDfuFlowUi() {
  if (!elements) return;
  const hasSelection = Boolean(dfuState.fileData && dfuState.userConfirmed);
  const active = dfuState.firmwarePresence === 'active';
  const continuing = dfuState.firmwarePresence === 'present' || dfuState.firmwarePresence === 'pending';
  const busy = Boolean(dfuState.uploadInProgress || dfuState.awaitingReboot || dfuState.autoActivateInProgress);
  const uploadPanelVisible = dfuState.selectionInProgress || dfuState.uploadReady || hasSelection || active || continuing || busy;

  if (elements.bundledPicker) {
    const noBundledOptions = dfuState.bundledLoaded && (!dfuState.bundledEntries || !dfuState.bundledEntries.length);
    elements.bundledPicker.classList.toggle('hidden', dfuState.selectionInProgress || uploadPanelVisible || noBundledOptions);
  }
  if (elements.uploadSection) {
    elements.uploadSection.classList.toggle('hidden', !uploadPanelVisible);
  }
  if (elements.uploadButton) {
    elements.uploadButton.classList.toggle('hidden', active || dfuState.uploadInProgress || dfuState.awaitingReboot);
  }
  if (elements.cancelButton) {
    const canCancelSelection = dfuState.selectionInProgress || (hasSelection && !dfuState.awaitingReboot && !active);
    elements.cancelButton.classList.toggle('hidden', !(dfuState.uploadInProgress || canCancelSelection));
    elements.cancelButton.textContent = dfuState.uploadInProgress ? 'Cancel upload' : 'Cancel';
  }
  if (elements.finishButton) {
    elements.finishButton.classList.toggle('hidden', !active);
  }
  if (elements.progressBar && elements.progressText) {
    const progressWidth = elements.progressBar.style.width || '0%';
    const hasProgress = progressWidth !== '0%' || dfuState.uploadInProgress;
    const showProgress = dfuState.uploadInProgress || dfuState.awaitingReboot || hasProgress;
    elements.progressBar.parentElement.classList.toggle('hidden', !showProgress);
    elements.progressText.classList.toggle('hidden', !showProgress);
  }
}

function updateFileMatchStatus(message = '', status = '') {
  if (!elements || !elements.fileMatchStatus) return;
  if (!message) {
    elements.fileMatchStatus.textContent = '';
    elements.fileMatchStatus.classList.add('hidden');
    elements.fileMatchStatus.classList.remove('success', 'warning', 'error');
    return;
  }
  elements.fileMatchStatus.textContent = message;
  elements.fileMatchStatus.classList.remove('hidden', 'success', 'warning', 'error');
  if (status) {
    elements.fileMatchStatus.classList.add(status);
  }
}

function updateUploadButtons() {
  if (!elements) return;
  updateMainDfuFlowUi();
  const canUpload = dfuState.connected
    && dfuState.uploadReady
    && Boolean(dfuState.fileData)
    && dfuState.userConfirmed
    && dfuState.firmwarePresence !== 'active';
  elements.uploadButton.disabled = !canUpload;
  elements.cancelButton.disabled = dfuState.uploadInProgress && !dfuState.connected;
  if (elements.reconnectButton) {
    elements.reconnectButton.disabled = dfuState.connected || dfuState.connecting;
  }
  if (elements.waitingScanButton) {
    // While the device reboots the scan stays usable next to the automatic attempts.
    elements.waitingScanButton.disabled = dfuState.connecting
      || (dfuState.autoReconnectActive && !dfuState.awaitingReboot);
  }
  if (elements.waitingRetryButton) {
    elements.waitingRetryButton.disabled = dfuState.connecting || dfuState.autoReconnectActive;
  }
  if (elements.refreshStateButton) {
    elements.refreshStateButton.disabled = !dfuState.connected;
  }
  if (elements.testImageButton) {
    elements.testImageButton.disabled = !dfuState.connected;
  }
  if (elements.confirmImageButton) {
    elements.confirmImageButton.disabled = !dfuState.connected;
  }
}

function setWaitingOverlay(visible) {
  if (!elements || !elements.waitingOverlay) return;
  elements.waitingOverlay.classList.toggle('hidden', !visible);
  if (!visible) {
    stopReconnectCountdown();
  }
}

function setWaitingOverlayState({
  message,
  showSpinner = true,
  showCountdown = false,
  showReconnect = false,
  showRetry = false,
  showContinue = false,
} = {}) {
  if (!elements) return;
  if (elements.waitingText && typeof message === 'string') {
    elements.waitingText.textContent = message;
  }
  if (elements.waitingSpinner) {
    elements.waitingSpinner.classList.toggle('hidden', !showSpinner);
  }
  if (elements.waitingCountdown) {
    elements.waitingCountdown.classList.toggle('hidden', !showCountdown);
    if (!showCountdown) {
      stopReconnectCountdown();
    }
  }
  if (elements.waitingScanButton) {
    elements.waitingScanButton.classList.toggle('hidden', !showReconnect);
  }
  if (elements.waitingContinueButton) {
    elements.waitingContinueButton.classList.toggle('hidden', !showContinue);
  }
  if (elements.waitingRetryButton) {
    elements.waitingRetryButton.classList.toggle('hidden', !showRetry);
  }
}

function startReconnectElapsedTimer() {
  if (!elements || !elements.waitingCountdown) return;
  stopReconnectCountdown();
  const update = () => {
    const start = dfuState.reconnectStart || Date.now();
    const elapsedSec = Math.max(0, Math.round((Date.now() - start) / 1000));
    const attempt = dfuState.reconnectAttempts ? ` (attempt ${dfuState.reconnectAttempts})` : '';
    elements.waitingCountdown.textContent = `Waiting for the device... ${elapsedSec}s${attempt}`;
    elements.waitingCountdown.classList.remove('hidden');
  };
  update();
  dfuState.reconnectCountdownTimer = setInterval(update, 1000);
}

function stopReconnectCountdown(options = {}) {
  if (!elements || !elements.waitingCountdown) return;
  if (dfuState.reconnectCountdownTimer) {
    clearInterval(dfuState.reconnectCountdownTimer);
    dfuState.reconnectCountdownTimer = null;
  }
  if (options.clearText !== false) {
    elements.waitingCountdown.textContent = '';
    elements.waitingCountdown.classList.add('hidden');
  }
}

// iOS WebKit has no Wake Lock API. Bluefy offers bluetooth.setScreenDimEnabled(enabled)
// instead ("allows web apps to prevent the device from sleep"); passing false asks it not
// to dim. If the polarity turns out to be the other way round the call is harmless: the
// screen then behaves as it does today.
function setBluefyScreenDim(enabled) {
  const bluetooth = typeof navigator !== 'undefined' ? navigator.bluetooth : null;
  if (!bluetooth || typeof bluetooth.setScreenDimEnabled !== 'function') return false;
  try {
    bluetooth.setScreenDimEnabled(enabled);
    return true;
  } catch (error) {
    logDfu(`Bluefy screen dim control failed: ${error.message || error}`);
    return false;
  }
}

async function acquireWakeLock() {
  if (typeof navigator === 'undefined' || dfuState.wakeLock) return;
  if (!navigator.wakeLock) {
    if (setBluefyScreenDim(false)) {
      dfuState.wakeLock = { bluefy: true, release: async () => { setBluefyScreenDim(true); } };
      logDfu('Screen kept awake through Bluefy.');
    }
    return;
  }
  try {
    const lock = await navigator.wakeLock.request('screen');
    dfuState.wakeLock = lock;
    lock.addEventListener('release', () => {
      if (dfuState.wakeLock === lock) {
        dfuState.wakeLock = null;
      }
    });
    logDfu('Screen wake lock acquired.');
  } catch (error) {
    logDfu(`Screen wake lock unavailable: ${error.message || error}`);
  }
}

async function releaseWakeLock() {
  const lock = dfuState.wakeLock;
  dfuState.wakeLock = null;
  if (!lock) return;
  try {
    await lock.release();
    logDfu('Screen wake lock released.');
  } catch (error) {
    // The lock may already have been released by the browser.
  }
}

function clearRebootWatchdog() {
  if (dfuState.rebootWatchdog) {
    clearTimeout(dfuState.rebootWatchdog);
    dfuState.rebootWatchdog = null;
  }
}

// If the device stays connected after a reset command, send it once more; if it
// still does not restart, hand control back to the user instead of waiting forever.
function armRebootWatchdog(ms = REBOOT_WATCHDOG_MS) {
  clearRebootWatchdog();
  dfuState.rebootWatchdog = setTimeout(() => {
    dfuState.rebootWatchdog = null;
    if (!dfuState.awaitingReboot || !dfuState.connected || dfuState.autoReconnectActive) return;
    if (dfuState.rebootResends < 1 && dfuState.mcumgr) {
      dfuState.rebootResends += 1;
      logDfu('Device did not restart after the reset command; sending reset again.', true);
      dfuState.mcumgr.cmdReset()
        .then(() => armRebootWatchdog(ms))
        .catch(error => logDfu(`Reset retry failed: ${error.message || error}`, true));
      return;
    }
    logDfu('Device did not restart after two reset commands.', true);
    updateUploadStatus('reboot', 'error', 'No restart');
    clearPendingDfu();
    updateUploadButtons();
    setUserStatus('The device did not restart. Power-cycle it and start the update again.', 'error');
    setWaitingOverlayState({
      message: 'The device did not restart after the reset command. Power-cycle it, then return to the device and start the update again.',
      showSpinner: false,
      showCountdown: false,
      showReconnect: false,
      showRetry: false,
      showContinue: true,
    });
  }, ms);
}

function showRebootOverlay() {
  dfuState.rebootResends = 0;
  setWaitingOverlay(true);
  setWaitingOverlayState({
    message: 'Restarting the device to activate the update...',
    showSpinner: true,
    showCountdown: false,
    showReconnect: false,
    showRetry: false,
    showContinue: false,
  });
}

function showManualReconnect(reason) {
  stopReconnectCountdown();
  updateUploadStatus('reconnect', 'warning', 'Manual');
  updateConnectionStatus('Device not reconnected.', 'error');
  setUserStatus(`${reason} Retry, or scan for the device.`, 'warning');
  setWaitingOverlayState({
    message: `${reason} Make sure the device is powered on and nearby, then retry or scan for it.`,
    showSpinner: false,
    showCountdown: false,
    showReconnect: true,
    showRetry: true,
    showContinue: false,
  });
  updateUploadButtons();
}

// The device object the page already holds can be reconnected without a chooser.
async function getReconnectCandidate() {
  if (dfuState.existingDevice && dfuState.existingDevice.gatt) {
    return dfuState.existingDevice;
  }
  if (window.device && window.device.gatt) {
    return window.device;
  }
  if (navigator.bluetooth && navigator.bluetooth.getDevices && dfuState.deviceInfo?.deviceName) {
    try {
      const devices = await navigator.bluetooth.getDevices();
      const match = devices.find(known => known.name === dfuState.deviceInfo.deviceName);
      if (match) return match;
    } catch (error) {
      logDfu(`Known-device lookup failed: ${error.message || error}`, true);
    }
  }
  return null;
}

// One reconnect attempt, cut off after `ms`. A timed-out attempt is cancelled with
// gatt.disconnect(), which also aborts a connect that is still pending.
async function attachWithTimeout(target, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        if (target.gatt) target.gatt.disconnect();
      } catch (error) {
        // Nothing to cancel.
      }
      dfuState.connecting = false;
      reject(new Error(`no answer within ${Math.round(ms / 1000)} s`));
    }, ms);
  });
  try {
    return await Promise.race([dfuState.mcumgr.attachDevice(target), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function offerScanWhileReconnecting() {
  setWaitingOverlayState({
    message: 'The device is restarting with the new firmware. Still trying to reconnect... '
      + 'If the device has restarted and the app does not find it (this happens with Chrome on a Mac), '
      + 'tap "Scan for device" and pick it again.',
    showSpinner: true,
    showCountdown: true,
    showReconnect: true,
    showRetry: false,
    showContinue: false,
  });
  startReconnectElapsedTimer();
}

// Stop the running reconnect loop, for instance because the person picked the device in
// the chooser. The loop notices the new generation and ends without touching the overlay.
function stopAutoReconnectLoop() {
  dfuState.reconnectGeneration = (dfuState.reconnectGeneration || 0) + 1;
  dfuState.autoReconnectActive = false;
  const target = dfuState.existingDevice;
  if (target && target.gatt && !target.gatt.connected) {
    try {
      target.gatt.disconnect();
    } catch (error) {
      // Nothing pending.
    }
  }
}

async function startAutoReconnect({ device = null, immediate = false } = {}) {
  if (dfuState.autoReconnectActive || !dfuState.awaitingReboot || !dfuState.mcumgr) return;
  dfuState.autoReconnectActive = true;
  const generation = (dfuState.reconnectGeneration || 0) + 1;
  dfuState.reconnectGeneration = generation;
  const isCurrent = () => dfuState.reconnectGeneration === generation;
  let scanOffered = false;
  if (!dfuState.reconnectStart || Date.now() >= dfuState.reconnectStart + AUTO_RECONNECT_TOTAL_MS) {
    dfuState.reconnectStart = Date.now();
    dfuState.reconnectAttempts = 0;
  }
  updateUploadButtons();
  updateUploadStatus('reconnect', 'active', 'Reconnecting');
  updateConnectionStatus('Waiting for device to reboot...', 'pending');
  setWaitingOverlay(true);
  setWaitingOverlayState({
    message: 'The device is restarting with the new firmware. Reconnecting automatically...',
    showSpinner: true,
    showCountdown: true,
    showReconnect: false,
    showRetry: false,
    showContinue: false,
  });
  startReconnectElapsedTimer();
  await acquireWakeLock();
  try {
    const target = device || await getReconnectCandidate();
    if (!target) {
      showManualReconnect('No known device to reconnect to.');
      return;
    }
    dfuState.existingDevice = target;
    const deadline = dfuState.reconnectStart + AUTO_RECONNECT_TOTAL_MS;
    if (!immediate) {
      await delay(AUTO_RECONNECT_INITIAL_DELAY_MS);
    }
    while (isCurrent() && dfuState.awaitingReboot && Date.now() < deadline) {
      if (!scanOffered && Date.now() - dfuState.reconnectStart >= AUTO_RECONNECT_SCAN_OFFER_MS) {
        scanOffered = true;
        offerScanWhileReconnecting();
      }
      dfuState.reconnectAttempts += 1;
      const attempt = dfuState.reconnectAttempts;
      try {
        logDfu(`Auto reconnect attempt ${attempt}...`);
        const remaining = Math.max(1000, deadline - Date.now());
        await attachWithTimeout(target, Math.min(AUTO_RECONNECT_ATTEMPT_TIMEOUT_MS, remaining));
        if (!isCurrent()) return;
        const elapsedSec = Math.round((Date.now() - dfuState.reconnectStart) / 1000);
        logDfu(`Auto reconnect succeeded on attempt ${attempt} after ${elapsedSec}s.`);
        return;
      } catch (error) {
        if (!isCurrent()) return;
        logDfu(`Auto reconnect attempt ${attempt} failed: ${error.message || error}`);
        await delay(AUTO_RECONNECT_RETRY_DELAY_MS);
      }
    }
    if (isCurrent() && dfuState.awaitingReboot) {
      showManualReconnect('Automatic reconnect timed out.');
    }
  } finally {
    if (isCurrent()) {
      dfuState.autoReconnectActive = false;
      updateUploadButtons();
    }
  }
}

// After verification, leave DFU mode and run the normal connect flow (PIN, status,
// settings) over the GATT link that is already open.
async function returnToDeviceAfterDfu(version = null, message = null) {
  setWaitingOverlay(true);
  setWaitingOverlayState({
    message: message || (version ? `Firmware v${version} verified. Returning to the device...` : 'Firmware verified. Returning to the device...'),
    showSpinner: true,
    showCountdown: false,
    showReconnect: false,
    showRetry: false,
    showContinue: false,
  });
  await releaseWakeLock();
  const sessionIntact = document.body.classList.contains('connected')
    && document.body.classList.contains('has-settings')
    && hasMainBleUartReady();
  if (sessionIntact) {
    // No reboot happened, so the UART session and loaded settings are still valid.
    if (typeof window.toggleDfuView === 'function') {
      window.toggleDfuView(false);
    }
    resetUi();
    setWaitingOverlay(false);
    if (typeof window.requestStatusMessage === 'function') {
      window.requestStatusMessage();
    }
    return;
  }
  const target = dfuState.existingDevice || window.device || null;
  if (!target || typeof window.connectToDevice !== 'function') {
    setWaitingOverlayState({
      message: 'Firmware verified. Use "Go to device" to return.',
      showSpinner: false,
      showCountdown: false,
      showReconnect: false,
      showRetry: false,
      showContinue: true,
    });
    return;
  }
  try {
    if (!(target.gatt && target.gatt.connected)) {
      let lastError = null;
      for (let attempt = 1; attempt <= 3 && !(target.gatt && target.gatt.connected); attempt += 1) {
        try {
          await target.gatt.connect();
        } catch (error) {
          lastError = error;
          logDfu(`GATT reconnect before returning failed (attempt ${attempt}): ${error.message || error}`, true);
          await delay(2000);
        }
      }
      if (!(target.gatt && target.gatt.connected)) {
        throw lastError || new Error('Device is not connected.');
      }
    }
    // Leave DFU mode first so the main page's BLE lock is released before the
    // PIN, status and settings requests that connectToDevice triggers.
    if (typeof window.toggleDfuView === 'function') {
      window.toggleDfuView(false);
    }
    resetUi();
    setWaitingOverlay(false);
    await window.connectToDevice(target, { reuseConnected: true });
    if (!document.body.classList.contains('connected')) {
      throw new Error('UART service not ready.');
    }
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    logDfu(`Return to device failed: ${message}`, true);
    showToast(`Reconnect failed: ${message}. Use Scan to reconnect.`);
    if (document.body.classList.contains('dfu-active')) {
      setWaitingOverlayState({
        message: `Unable to connect to the device. ${message}`,
        showSpinner: false,
        showCountdown: false,
        showReconnect: true,
        showRetry: false,
        showContinue: true,
      });
    }
  }
}

async function waitForMainConnection(timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const connected = Boolean(window.device && window.device.gatt && window.device.gatt.connected && window.rxCharacteristic);
    if (connected) return true;
    await delay(200);
  }
  return Boolean(window.device && window.device.gatt && window.device.gatt.connected && window.rxCharacteristic);
}

async function getMainBleDevice() {
  if (window.device) {
    return window.device;
  }
  if (!navigator.bluetooth || !navigator.bluetooth.getDevices) {
    return null;
  }
  const desiredName = dfuState.deviceInfo?.deviceName || dfuState.mcumgr?.name || null;
  const devices = await navigator.bluetooth.getDevices();
  if (!devices.length) return null;
  if (desiredName) {
    return devices.find(known => known.name === desiredName) || devices[0];
  }
  return devices[0];
}

function setMainBleRefs(selectedDevice, server, rxChar, txChar) {
  if (selectedDevice) {
    window.device = selectedDevice;
  }
  if (server) {
    window.server = server;
  }
  if (rxChar) {
    window.rxCharacteristic = rxChar;
  }
  if (txChar) {
    window.txCharacteristic = txChar;
  }
}

// index.html exports its lock-aware runner on window; fall back to a plain call.
async function withMainBleAllowed(task) {
  if (typeof window.runMainBleDuringDfu === 'function') {
    return window.runMainBleDuringDfu(task);
  }
  return task();
}

function hasMainBleUartReady() {
  return Boolean(
    window.device
    && window.device.gatt
    && window.device.gatt.connected
    && window.rxCharacteristic
    && window.txCharacteristic
  );
}

async function restoreMainBleSession(options = {}) {
  const { disconnectDfu = false, forceDiscover = false, requestStatus = false } = options;
  if (typeof window.connectToDevice !== 'function') {
    throw new Error('Main connection handler unavailable.');
  }

  if (disconnectDfu && dfuState.mcumgr && dfuState.connected) {
    try {
      dfuState.mcumgr.disconnect();
    } catch (error) {
      logDfu(`DFU disconnect before main connect failed: ${error.message || error}`, true);
    }
    dfuState.connected = false;
    dfuState.connecting = false;
    await delay(400);
  }

  const target = await getMainBleDevice();
  if (!target) {
    throw new Error('No known device to reconnect.');
  }

  await withMainBleAllowed(async () => {
    if (forceDiscover || requestStatus || !hasMainBleUartReady()) {
      await window.connectToDevice(target, { reuseConnected: true });
      setMainBleRefs(target, window.server, window.rxCharacteristic, window.txCharacteristic);
    } else {
      setMainBleRefs(window.device, window.server, window.rxCharacteristic, window.txCharacteristic);
    }
    if (requestStatus && typeof window.requestStatusMessage === 'function') {
      await window.requestStatusMessage();
    }
  });

  const mainConnected = await waitForMainConnection(8000);
  if (!mainConnected) {
    throw new Error('Main UART service not ready yet.');
  }

  logDfu(`Main BLE restored: device=${Boolean(window.device)} gatt=${Boolean(window.device && window.device.gatt)} connected=${Boolean(window.device && window.device.gatt && window.device.gatt.connected)} rx=${Boolean(window.rxCharacteristic)} tx=${Boolean(window.txCharacteristic)}`);
  return true;
}

async function returnToMainDeviceScreen() {
  await returnToDeviceAfterDfu(null, 'Returning to the device...');
}

function formatDurationShort(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function formatElapsedMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'an unknown time';
  return `${(ms / 1000).toFixed(1)} s`;
}

// Firmware before 7.2 restarts the collar when a connection ends in a supervision timeout
// (`disconnected()` in bt_con.c, fixed in 7.2.0), so a link that cannot keep up with three
// packets in flight costs a reboot as well. Those collars start with one packet in flight;
// a value typed into "Packets in flight" always wins.
const PIPELINE_SAFE_BELOW_FW = '7.2';
const PIPELINE_DEFAULT = 3;
const PIPELINE_OLD_FIRMWARE = 1;

function defaultPipelineDepthFor(fwVersion) {
  const version = normalizeVersionString(fwVersion || '');
  if (!version) return PIPELINE_DEFAULT;
  return versionCompare(version, PIPELINE_SAFE_BELOW_FW) < 0 ? PIPELINE_OLD_FIRMWARE : PIPELINE_DEFAULT;
}

function applyFirmwarePipelineDefault() {
  const input = elements && elements.uploadWindow;
  if (!input || input.dataset.userSet === 'true') return;
  const depth = defaultPipelineDepthFor(dfuState.deviceInfo && dfuState.deviceInfo.fwVersion);
  if (String(depth) === input.value) return;
  input.value = String(depth);
  if (depth === PIPELINE_OLD_FIRMWARE) {
    logDfu(`Firmware v${dfuState.deviceInfo.fwVersion} is older than ${PIPELINE_SAFE_BELOW_FW}: uploading one packet at a time.`);
  }
}

function buildUploadProgressText(percentage) {
  const parts = [`Upload progress: ${percentage}%`];
  const { uploadStartedAt, uploadAckedBytes, uploadTotalBytes } = dfuState;
  if (uploadStartedAt && uploadAckedBytes > 0 && uploadTotalBytes > 0) {
    const elapsedSec = (Date.now() - uploadStartedAt) / 1000;
    if (elapsedSec >= 2) {
      const rate = uploadAckedBytes / elapsedSec;
      parts.push(`${(rate / 1024).toFixed(1)} KB/s`);
      if (uploadAckedBytes < uploadTotalBytes) {
        const remaining = formatDurationShort((uploadTotalBytes - uploadAckedBytes) / rate);
        if (remaining) parts.push(`about ${remaining} left`);
      }
    }
  }
  return parts.join(' \u00b7 ');
}

function setUploadProgress(percentage) {
  if (!elements) return;
  const safePercentage = Number.isFinite(percentage) ? percentage : 0;
  elements.progressBar.style.width = `${safePercentage}%`;
  elements.progressText.textContent = buildUploadProgressText(safePercentage);
  updateMainDfuFlowUi();
}

function applyUploadSettings() {
  if (!dfuState.mcumgr || !elements) return;
  const mtuValue = Number.parseInt(elements.uploadMtu?.value, 10);
  const timeoutValue = Number.parseInt(elements.uploadTimeout?.value, 10);
  const windowValue = Number.parseInt(elements.uploadWindow?.value, 10);
  if (Number.isFinite(mtuValue) && mtuValue > 0) {
    dfuState.mcumgr.setMtu(mtuValue);
  }
  if (Number.isFinite(timeoutValue) && timeoutValue > 0) {
    dfuState.mcumgr.setChunkTimeout(timeoutValue);
  }
  if (Number.isFinite(windowValue) && windowValue > 0) {
    dfuState.mcumgr.setPipelineDepth(windowValue);
  }
}

async function attemptStatusRefresh() {
  if (typeof window.requestStatusMessage !== 'function') {
    logDfu('Status refresh skipped: requestStatusMessage not available.');
    return;
  }
  try {
    await restoreMainBleSession({ disconnectDfu: true, requestStatus: true });
    setTimeout(() => {
      hydrateDeviceInfo();
    }, 600);
  } catch (error) {
    logDfu(`Status refresh failed: ${error.message || error}`, true);
  }
}

function resetUploadProgress() {
  if (!elements) return;
  dfuState.uploadStartedAt = null;
  dfuState.uploadTotalBytes = 0;
  dfuState.uploadAckedBytes = 0;
  elements.progressBar.style.width = '0%';
  elements.progressText.textContent = 'Upload progress: 0%';
  updateMainDfuFlowUi();
}

function resetDfuSession() {
  if (!elements) return;
  try {
    sessionStorage.removeItem('dfuDeviceInfo');
  } catch (error) {
    logDfu('Failed to clear DFU device info.', true);
  }
  if (elements.fileInput) {
    elements.fileInput.value = '';
  }
  if (elements.bundledSelect) {
    elements.bundledSelect.value = '';
  }
  setBundledStatus('No built-in update selected.');
  setUserStatus('');
  dfuState.file = null;
  dfuState.fileData = null;
  dfuState.fileImageInfo = null;
  dfuState.fileVersion = null;
  dfuState.checkResult = DfuFileCheckResult.emptyFileName;
  dfuState.selectionInProgress = false;
  dfuState.selectionRequestId += 1;
  resetFirmwarePresenceState();
  resetConfirmationState();
  clearPendingDfu();
  resetUploadProgress();
  resetUploadStatus();
  updateCheckStatus(DfuFileCheckResult.emptyFileName);
  updateFileMatchStatus();
  updateUploadButtons();
  renderDeviceInfo(dfuState.deviceInfo);
  showToast('DFU session reset. Reconnect and reselect a file.');
}

function cancelDfuSelection() {
  if (!elements) return;
  dfuState.selectionInProgress = false;
  dfuState.selectionRequestId += 1;
  dfuState.file = null;
  dfuState.fileData = null;
  dfuState.fileImageInfo = null;
  dfuState.fileVersion = null;
  dfuState.checkResult = DfuFileCheckResult.emptyFileName;
  dfuState.userConfirmed = false;
  resetFirmwarePresenceState();
  clearPendingDfu();
  if (elements.fileInput) {
    elements.fileInput.value = '';
  }
  if (elements.bundledSelect) {
    elements.bundledSelect.value = '';
  }
  setBundledStatus('No built-in update selected.');
  setUserStatus('');
  updateCheckStatus(DfuFileCheckResult.emptyFileName);
  updateFileMatchStatus();
  resetConfirmationState();
  resetUploadProgress();
  resetUploadStatus();
  hideUploadSection();
  updateUploadButtons();
  showToast('DFU selection cancelled.');
}

function cancelCurrentDfuAction() {
  if (dfuState.uploadInProgress) {
    cancelUpload();
    return;
  }
  cancelDfuSelection();
}

function hideUploadSection() {
  if (!elements) return;
  elements.uploadSection.classList.add('hidden');
  dfuState.uploadReady = false;
  resetFirmwarePresenceState();
  updateUploadButtons();
}

function showUploadSection() {
  if (!elements) return;
  elements.uploadSection.classList.remove('hidden');
  dfuState.uploadReady = true;
  updateFirmwarePresenceUi();
  updateUploadButtons();
}

function updateConnectionStatus(message, state = '') {
  if (!elements) return;
  elements.connectionStatus.setAttribute('aria-label', message);
  elements.connectionStatus.dataset.state = state || 'neutral';
  elements.connectionStatus.classList.remove('success', 'error', 'pending', 'neutral');
  if (state) {
    elements.connectionStatus.classList.add(state);
  }
}

function resolveDeviceType(value, mapping, fallbackLabel) {
  if (Number.isFinite(value) && mapping[value]) {
    return mapping[value];
  }
  return fallbackLabel;
}

function decodeHwTypeLabel(hwType) {
  if (window.getHwTypeLabel) {
    return window.getHwTypeLabel(hwType);
  }
  return resolveDeviceType(hwType, {}, 'unknown');
}

function assertHardwareTypesReady() {
  if (!HW_TYPES_READY) {
    throw new Error('Hardware type mappings not loaded. Ensure hardware-types.js loads before dfu/dfu.js.');
  }
}

function decodeFwTypeLabel(fwType) {
  return resolveDeviceType(fwType, FileNameFwEnum, 'unknown');
}

function hydrateDeviceInfo() {
  const info = readDeviceInfo();
  if (!info) {
    dfuState.deviceInfo = null;
    renderDeviceInfo(null);
    updateCheckStatus(DfuFileCheckResult.emptyFileName);
    applyBundledFilter();
    return;
  }

  dfuState.deviceInfo = {
    ...info,
    hwTypeLabel: decodeHwTypeLabel(info.hwType),
    fwTypeLabel: decodeFwTypeLabel(info.fwType),
  };
  renderDeviceInfo(dfuState.deviceInfo);
  applyFirmwarePipelineDefault();
  applyBundledFilter();
}

function hydratePendingDfu() {
  const pending = readPendingDfu();
  if (!pending || !pending.expectedHash) {
    return;
  }
  if (!dfuState.deviceInfo || !dfuState.deviceInfo.deviceName) {
    return;
  }
  if (pending.deviceName !== dfuState.deviceInfo.deviceName) {
    return;
  }
  dfuState.awaitingReboot = true;
  dfuState.expectedImageHash = pending.expectedHash;
  dfuState.expectedImageHashBytes = hashToBytes(pending.expectedHash);
  dfuState.expectedImageVersion = pending.expectedVersion || null;
  dfuState.reconnectStart = pending.startedAt || Date.now();
  showUploadSection();
  resetUploadStatus(true);
  updateUploadStatus('file', 'warning', 'Previous DFU');
  updateUploadStatus('start', 'completed', 'Done');
  updateUploadStatus('finish', 'completed', 'Done');
  updateUploadStatus('state', 'active', 'Waiting for reboot');
  updateUploadStatus('reboot', 'active', 'Waiting');
  updateUploadStatus('reconnect', 'active', 'Waiting');
  updateUploadButtons();
  if (dfuState.connected) {
    verifyRebootedFirmware().catch(error => {
      logDfu(error.message || String(error), true);
      updateUploadStatus('state', 'error', 'Verification failed');
    });
  } else {
    startAutoReconnect().catch(error => logDfu(`Auto reconnect failed: ${error.message || error}`, true));
  }
}

async function handleFileSelection(event) {
  if (!elements) return;
  const file = event.target.files[0];
  if (!file) {
    dfuState.file = null;
    dfuState.fileData = null;
    dfuState.fileImageInfo = null;
    dfuState.fileVersion = null;
    dfuState.selectionInProgress = false;
    clearPendingDfu();
    elements.fileStatus.textContent = 'No file selected.';
    setUserStatus('');
    updateCheckStatus(DfuFileCheckResult.emptyFileName);
    updateFileMatchStatus();
    resetConfirmationState();
    resetUploadProgress();
    resetUploadStatus();
    updateUploadStatus('file', 'pending', '');
    return;
  }

  dfuState.file = file;
  dfuState.fileVersion = firmwareVersionFromFileName(file.name);
  resetFirmwarePresenceState();
  resetConfirmationState();
  elements.fileStatus.textContent = `${file.name} (${(file.size / 1024).toFixed(1)} KB)`;

  const isAppUpdate = isAppUpdateFile(file.name);
  if (!dfuState.deviceInfo && !isAppUpdate) {
    updateCheckStatus(DfuFileCheckResult.deviceHwVersionUnknown);
    setUserStatus('Device details are missing. Wait for the device status to load and try again.', 'error');
    elements.deviceWarning.classList.remove('hidden');
    updateUploadStatus('file', 'error', 'Missing device info');
    return;
  }

  try {
    dfuState.fileData = await file.arrayBuffer();
  } catch (error) {
    dfuState.fileData = null;
  }
  dfuState.fileImageInfo = null;
  if (dfuState.fileData && dfuState.mcumgr) {
    try {
      dfuState.fileImageInfo = await dfuState.mcumgr.imageInfo(dfuState.fileData);
    } catch (error) {
      logDfu(`Image header check failed: ${error.message || error}`, true);
      dfuState.fileImageInfo = null;
    }
  }
  if (dfuState.fileData && dfuState.mcumgr && (!dfuState.fileImageInfo || dfuState.fileImageInfo.hashValid === false)) {
    updateCheckStatus(DfuFileCheckResult.invalidImage);
    setUserStatus(dfuCheckMessages[DfuFileCheckResult.invalidImage], 'error');
    updateUploadStatus('file', 'error', 'Invalid image');
    updateFileMatchStatus();
    resetUploadProgress();
    return;
  }

  const deviceFwType = dfuState.deviceInfo && Number.isFinite(dfuState.deviceInfo.fwType) ? dfuState.deviceInfo.fwType : FwTypeEnum.default;
  const deviceHwType = dfuState.deviceInfo && Number.isFinite(dfuState.deviceInfo.hwType) ? dfuState.deviceInfo.hwType : HwTypeEnum.unknown;

  const result = checkDfuFileName(
    file.name,
    deviceFwType,
    dfuState.deviceInfo ? (dfuState.deviceInfo.fwVersion || '') : '',
    deviceHwType,
    dfuState.deviceInfo ? (dfuState.deviceInfo.hwVersion || '') : ''
  );

  updateCheckStatus(result);
  if (result === DfuFileCheckResult.ok) {
    updateUploadStatus('file', 'completed', file.name);
    setUserStatus('Update checked successfully.', 'success');
  } else if (result === DfuFileCheckResult.warnOlderFirmware) {
    updateUploadStatus('file', 'warning', file.name);
    setUserStatus(dfuCheckMessages[result], 'warning');
  } else if (result === DfuFileCheckResult.warnUnverifiedFile) {
    updateUploadStatus('file', 'danger', file.name);
    setUserStatus(dfuCheckMessages[result], 'danger');
  } else {
    updateUploadStatus('file', 'error', dfuCheckMessages[result] || 'Invalid file');
    setUserStatus('Selected update is not compatible with this device.', 'error');
  }
  updateFileMatchStatus();

  if (isCheckAllowed(result)) {
    resetUploadProgress();
    resetUploadStatus(true);
    updateUploadStatus('start', 'pending', '');
    updateUploadStatus('ack', 'pending', '');
    updateUploadStatus('finish', 'pending', '');
    setDfuStepGroup('pending', '');
    if (result === DfuFileCheckResult.ok) {
      // A clean check needs no extra confirmation; Start is the confirmation.
      dfuState.userConfirmed = true;
      showConfirmationPanel(false);
      showUploadSection();
      setSelectionReadyStatus('start');
      if (dfuState.connected) {
        evaluateSelectedFirmwarePresence();
      }
    } else {
      showConfirmationPanel(true);
      if (dfuState.connected) {
        refreshImageState();
      }
    }
  } else {
    resetUploadProgress();
  }
}

function setupMcuManager() {
  if (!elements) return;
  dfuState.mcumgr = new MCUManager({
    mtu: 240,
    chunkTimeout: 5000,
    autoReconnect: false,
    logger: {
      info: (message) => logDfu(message),
      error: (message) => logDfu(message, true),
    },
  });

  dfuState.mcumgr.onConnecting(() => {
    updateConnectionStatus('Connecting to device...', 'pending');
    dfuState.connecting = true;
    updateUploadButtons();
  });

  dfuState.mcumgr.onConnect(() => {
    dfuState.connected = true;
    dfuState.connecting = false;
    updateConnectionStatus(`Connected to ${dfuState.mcumgr.name || 'device'}`, 'success');
    if (elements.disconnectButton) {
      elements.disconnectButton.disabled = false;
    }
    if (!dfuState.awaitingReboot) {
      resetUploadStatus(true);
    }
    updateUploadButtons();
    if (dfuState.awaitingReboot) {
      setWaitingOverlay(true);
      setWaitingOverlayState({
        message: 'Reconnected. Verifying firmware...',
        showSpinner: true,
        showCountdown: false,
        showReconnect: false,
        showContinue: false,
      });
    } else {
      setWaitingOverlay(false);
    }
    if (!dfuState.awaitingReboot && dfuState.fileData && isCheckAllowed(dfuState.checkResult)) {
      if (dfuState.userConfirmed) {
        evaluateSelectedFirmwarePresence();
      } else {
        refreshImageState();
      }
    }
    if (dfuState.awaitingReboot) {
      updateUploadStatus('reboot', 'completed', 'Done');
      updateUploadStatus('reconnect', 'completed', 'Done');
      verifyRebootedFirmware().catch(error => {
        logDfu(error.message || String(error), true);
        updateUploadStatus('verify', 'error', 'Verification failed');
      });
    }
  });

  dfuState.mcumgr.onDisconnect((error) => {
    dfuState.connected = false;
    dfuState.connecting = false;
    if (dfuState.uploadInProgress && dfuState.uploadStartedAt) {
      const elapsed = formatElapsedMs(Date.now() - dfuState.uploadStartedAt);
      const acked = dfuState.uploadAckedBytes || 0;
      logDfu(dfuState.uploadFirstAckAt
        ? `Connection lost during the upload, ${elapsed} after it started; the device had acknowledged ${acked} of ${dfuState.uploadTotalBytes} bytes.`
        : `Connection lost during the upload, ${elapsed} after it started, before the device acknowledged the first packet.`, true);
    }
    dfuState.uploadInProgress = false;
    const message = error ? `Disconnected: ${error.message || error}` : 'Disconnected';
    updateConnectionStatus(message, 'error');
    if (elements.disconnectButton) {
      elements.disconnectButton.disabled = true;
    }
    if (!dfuState.awaitingReboot) {
      resetUploadStatus(true);
    }
    updateUploadButtons();
    if (dfuState.awaitingReboot) {
      clearRebootWatchdog();
      updateUploadStatus('reboot', 'completed', 'Restarted');
      updateUploadStatus('reconnect', 'active', 'Waiting');
      updateConnectionStatus('Waiting for device to reboot...', 'pending');
      if (!dfuState.autoReconnectActive) {
        startAutoReconnect().catch(err => logDfu(`Auto reconnect failed: ${err.message || err}`, true));
      }
    }
  });

  dfuState.mcumgr.onImageUploadProgress(({ percentage, timeoutAdjusted, newTimeout }) => {
    const safePercentage = Number.isFinite(percentage) ? percentage : 0;
    setUploadProgress(safePercentage);
    updateUploadStatus('start', 'active', `${safePercentage}%`);
    if (timeoutAdjusted && Number.isFinite(newTimeout)) {
      logDfu(`Timeout adjusted to ${newTimeout}ms at ${safePercentage}%`);
    }
    // Every percent of the first five, then every five: a link that drops early shows how far
    // it got.
    const step = safePercentage <= 5 ? 1 : 5;
    if (lastLoggedProgress === null || safePercentage - lastLoggedProgress >= step || safePercentage === 100) {
      logDfu(`Upload progress ${safePercentage}%`);
      lastLoggedProgress = safePercentage;
    }
  });

  dfuState.mcumgr.onImageUploadFinished(() => {
    dfuState.uploadInProgress = false;
    logDfu('Upload finished.');
    showToast('DFU upload finished.');
    setUserStatus('Upload finished. Preparing the device restart...', 'success');
    setUploadProgress(100);
    updateUploadStatus('finish', 'completed', 'Done');
    updateUploadStatus('state', 'active', 'Checking');
    if (dfuState.mcumgr) {
      handlePostUploadFlow().catch(error => {
        logDfu(error.message || String(error), true);
        updateUploadStatus('state', 'error', 'Check failed');
      });
    } else {
      updateUploadStatus('state', 'completed', 'Done');
    }
    updateUploadButtons();
  });

  dfuState.mcumgr.onImageUploadError(({ error, errorCode, consecutiveTimeouts, totalTimeouts }) => {
    dfuState.uploadInProgress = false;
    const detail = [];
    if (Number.isFinite(errorCode)) detail.push(`code=${errorCode}`);
    if (Number.isFinite(consecutiveTimeouts)) detail.push(`consecutive=${consecutiveTimeouts}`);
    if (Number.isFinite(totalTimeouts)) detail.push(`total=${totalTimeouts}`);
    const suffix = detail.length ? ` (${detail.join(', ')})` : '';
    logDfu(`${error || 'Upload failed.'}${suffix}`, true);
    showToast(error || 'DFU upload failed.');
    setUserStatus(error || 'DFU upload failed.', 'error');
    updateUploadStatus('start', 'error', 'Failed');
    updateUploadStatus('finish', 'error', 'Failed');
    releaseWakeLock();
    updateUploadButtons();
  });

  dfuState.mcumgr.onImageUploadCancelled(() => {
    dfuState.uploadInProgress = false;
    logDfu('Upload cancelled.');
    showToast('DFU upload cancelled.');
    setUserStatus('DFU upload cancelled.', 'warning');
    resetUploadProgress();
    updateUploadStatus('start', 'warning', 'Cancelled');
    updateUploadStatus('finish', 'warning', 'Cancelled');
    setDfuStepGroup('warning', 'Cancelled');
    clearPendingDfu();
    updateUploadButtons();
  });

  dfuState.mcumgr.onImageUploadChunkAck(({ off }) => {
    if (off !== undefined) {
      dfuState.uploadAckedBytes = off;
      if (dfuState.uploadTotalBytes > 0) {
        setUploadProgress(Math.floor(off / dfuState.uploadTotalBytes * 100));
      }
      updateUploadStatus('ack', 'completed', `${off.toLocaleString()} bytes`);
      const now = Date.now();
      if (!dfuState.uploadFirstAckAt && dfuState.uploadStartedAt) {
        dfuState.uploadFirstAckAt = now;
        setUserStatus('Uploading firmware...', 'success');
        logDfu(`First ack after ${formatElapsedMs(now - dfuState.uploadStartedAt)} (offset=${off}).`);
        lastChunkAckLogAt = now;
        lastChunkAckOffset = off;
      } else if (off - lastChunkAckOffset >= 65536 || now - lastChunkAckLogAt >= 1500) {
        logDfu(`Chunk ack offset=${off}`);
        lastChunkAckLogAt = now;
        lastChunkAckOffset = off;
      }
    }
  });

  dfuState.mcumgr.onMessage(({ op, group, id, data }) => {
    logDfu(`MCU message op=${op} group=${group} id=${id}`);
    if (group === MGMT_GROUP_ID_IMAGE && id === IMG_MGMT_ID_STATE) {
      if (!dfuState.imageStateSilent) {
        if (data && data.images) {
          updateUploadStatus('state', 'completed', 'Done');
          renderImageState(data);
          updateFileMatchFromState(data);
        } else {
          updateUploadStatus('state', 'error', 'No data');
        }
      }
      if (dfuState.pendingImageState && dfuState.pendingImageState.resolve) {
        dfuState.pendingImageState.resolve(data);
      }
    }
  });
}

function normalizeHash(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    return value.toLowerCase().replace(/^0x/, '');
  }
  if (value instanceof Uint8Array) {
    return Array.from(value, byte => byte.toString(16).padStart(2, '0')).join('');
  }
  if (Array.isArray(value)) {
    return value.map(byte => byte.toString(16).padStart(2, '0')).join('');
  }
  if (typeof value === 'object') {
    if (Number.isFinite(value.length)) {
      const bytes = [];
      for (let i = 0; i < value.length; i += 1) {
        const byte = value[i];
        bytes.push(Number.isFinite(byte) ? byte : 0);
      }
      return bytes.map(byte => byte.toString(16).padStart(2, '0')).join('');
    }
    const keys = Object.keys(value).filter(key => String(Number.parseInt(key, 10)) === key);
    if (keys.length) {
      const sorted = keys.map(key => Number.parseInt(key, 10)).sort((a, b) => a - b);
      return sorted.map(index => {
        const byte = value[index];
        return (Number.isFinite(byte) ? byte : 0).toString(16).padStart(2, '0');
      }).join('');
    }
  }
  if (value.buffer) {
    const bytes = new Uint8Array(value.buffer);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return null;
}

function hexToBytes(hex) {
  const cleaned = String(hex || '').trim().replace(/^0x/, '').toLowerCase();
  if (!cleaned || cleaned.length % 2 !== 0) return null;
  const bytes = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < cleaned.length; i += 2) {
    bytes[i / 2] = Number.parseInt(cleaned.slice(i, i + 2), 16);
  }
  return bytes;
}

function base64ToBytes(base64) {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch (error) {
    return null;
  }
}

function hashToBytes(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return new Uint8Array(value);
  if (typeof value === 'object') {
    if (Number.isFinite(value.length)) {
      const bytes = [];
      for (let i = 0; i < value.length; i += 1) {
        const byte = value[i];
        bytes.push(Number.isFinite(byte) ? byte : 0);
      }
      return new Uint8Array(bytes);
    }
    const keys = Object.keys(value).filter(key => String(Number.parseInt(key, 10)) === key);
    if (keys.length) {
      const sorted = keys.map(key => Number.parseInt(key, 10)).sort((a, b) => a - b);
      const bytes = sorted.map(index => {
        const byte = value[index];
        return Number.isFinite(byte) ? byte : 0;
      });
      return new Uint8Array(bytes);
    }
  }
  if (typeof value === 'string') {
    const hex = hexToBytes(value);
    if (hex) return hex;
    return base64ToBytes(value);
  }
  return null;
}

function pickActiveImage(images) {
  if (!Array.isArray(images) || images.length === 0) return null;
  return images.find(image => image.active) || images.find(image => image.slot === 0) || images[0];
}

async function fetchImageState(timeoutMs = 5000) {
  if (!dfuState.mcumgr || !dfuState.connected) {
    throw new Error('DFU device not connected');
  }
  if (dfuState.pendingImageState) {
    dfuState.pendingImageState = null;
  }
  dfuState.imageStateSilent = true;
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      dfuState.pendingImageState = null;
      dfuState.imageStateSilent = false;
      reject(new Error('Image state request timed out'));
    }, timeoutMs);

    dfuState.pendingImageState = {
      resolve: (data) => {
        clearTimeout(timeoutId);
        dfuState.pendingImageState = null;
        dfuState.imageStateSilent = false;
        resolve(data);
      },
    };

    dfuState.mcumgr.cmdImageState().catch(error => {
      clearTimeout(timeoutId);
      dfuState.pendingImageState = null;
      dfuState.imageStateSilent = false;
      reject(error);
    });
  });
}

function isRetryableImageStateError(error) {
  const message = String(error && error.message ? error.message : error);
  return message.includes('GATT operation already in progress')
    || message.includes('timed out')
    || message.includes('NetworkError');
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchImageStateWithRetry(attempts = 3, delayMs = 600) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      await delay(delayMs);
    }
    try {
      return await fetchImageState();
    } catch (error) {
      lastError = error;
      if (!isRetryableImageStateError(error)) {
        throw error;
      }
    }
  }
  throw lastError || new Error('Image state request failed');
}

function summarizeImageState(state) {
  if (!state || !state.images) return 'No image data.';
  return state.images.map(image => {
    const hash = normalizeHash(image.hash);
    const shortHash = hash ? `${hash.slice(0, 8)}...` : 'unknown';
    return `slot ${image.slot}: active=${Boolean(image.active)} pending=${Boolean(image.pending)} confirmed=${Boolean(image.confirmed)} bootable=${Boolean(image.bootable)} hash=${shortHash}`;
  }).join(' | ');
}

function renderImageState(state) {
  if (!elements || !elements.imageStateList) return;
  if (!state || !state.images || !state.images.length) {
    elements.imageStateList.innerHTML = '<div class="dfu-image-state-empty">No image state loaded.</div>';
    return;
  }
  const cards = state.images.map(image => {
    const hash = normalizeHash(image.hash);
    const shortHash = hash ? `${hash.slice(0, 8)}...` : 'unknown';
    const classes = ['dfu-image-slot'];
    if (image.active) classes.push('active');
    return `
      <div class="${classes.join(' ')}">
        <div class="dfu-image-slot-header">
          <span>Slot #${image.slot}</span>
          <span>${image.active ? 'Active' : 'Standby'}</span>
        </div>
        <div class="dfu-image-slot-grid">
          <div>Version: <span>${meaningfulVersion(image.version) || 'not set in header'}</span></div>
          <div>Bootable: <span>${image.bootable ? 'Yes' : 'No'}</span></div>
          <div>Confirmed: <span>${image.confirmed ? 'Yes' : 'No'}</span></div>
          <div>Pending: <span>${image.pending ? 'Yes' : 'No'}</span></div>
          <div>Hash: <span>${shortHash}</span></div>
        </div>
      </div>
    `;
  }).join('');
  elements.imageStateList.innerHTML = cards;
}

function updateFileMatchFromState(state) {
  if (!state || !state.images || !dfuState.fileImageInfo) {
    updateFileMatchStatus();
    return;
  }
  const fileHash = normalizeHash(dfuState.fileImageInfo.hash);
  if (!fileHash) {
    updateFileMatchStatus();
    return;
  }
  const slot0 = state.images.find(image => image.slot === 0);
  const slot1 = state.images.find(image => image.slot === 1);
  const slot0Hash = slot0 ? normalizeHash(slot0.hash) : null;
  const slot1Hash = slot1 ? normalizeHash(slot1.hash) : null;
  if (slot0Hash && fileHash === slot0Hash) {
    if (slot0 && slot0.confirmed === false) {
      updateFileMatchStatus('Selected file matches Slot #0 (active, not confirmed). Confirming automatically...', 'warning');
      if (!dfuState.autoActivateInProgress) {
        dfuState.autoActivateInProgress = true;
        confirmActiveImage().finally(() => {
          dfuState.autoActivateInProgress = false;
        });
      }
    } else {
      updateFileMatchStatus('Selected file matches Slot #0 (active). No upload needed.', 'success');
    }
    return;
  }
  if (slot1Hash && fileHash === slot1Hash) {
    if (slot1 && slot1.pending) {
      updateFileMatchStatus('Selected file matches Slot #1 (pending). Waiting for reboot and confirm.', 'warning');
      return;
    }
    updateFileMatchStatus('Selected file matches Slot #1 (standby). Will activate without re-upload.', 'warning');
    if (dfuState.userConfirmed && dfuState.connected && isCheckAllowed(dfuState.checkResult) && !dfuState.awaitingReboot && !dfuState.autoActivateInProgress && !dfuState.postUploadInProgress) {
      dfuState.autoActivateArmed = true;
      dfuState.autoActivateInProgress = true;
      testUploadedImage(state).finally(() => {
        dfuState.autoActivateInProgress = false;
      });
    }
    return;
  }
  updateFileMatchStatus('Selected file not found on the device.', 'error');
}

async function refreshImageState() {
  if (!dfuState.mcumgr || !dfuState.connected) {
    showToast('Connect to the device before checking image state.');
    return null;
  }
  try {
    const state = await fetchImageStateWithRetry();
    logDfu(`Image state: ${summarizeImageState(state)}`);
    renderImageState(state);
    updateFileMatchFromState(state);
    return state;
  } catch (error) {
    if (!dfuState.connected && dfuState.awaitingReboot) {
      // A poll that was in flight when the reset dropped the link; expected.
      return null;
    }
    logDfu(`Image state failed: ${error.message || error}`, true);
    return null;
  }
}

function showAlreadyInstalled(presence) {
  const version = selectedFirmwareVersion()
    || meaningfulVersion(presence && presence.image && presence.image.version);
  const fileName = dfuState.file ? dfuState.file.name : '';
  if (presence && presence.state) {
    renderImageState(presence.state);
  }
  dfuState.file = null;
  dfuState.fileData = null;
  dfuState.fileImageInfo = null;
  dfuState.fileVersion = null;
  dfuState.checkResult = DfuFileCheckResult.emptyFileName;
  dfuState.userConfirmed = false;
  dfuState.selectionInProgress = false;
  dfuState.selectionRequestId += 1;
  resetFirmwarePresenceState();
  clearPendingDfu();
  if (elements.fileInput) {
    elements.fileInput.value = '';
  }
  if (elements.bundledSelect) {
    elements.bundledSelect.value = '';
  }
  resetUploadProgress();
  resetUploadStatus();
  hideUploadSection();
  resetConfirmationState();
  updateCheckStatus(DfuFileCheckResult.emptyFileName);
  updateFileMatchStatus(`${fileName || 'Selected file'} matches the active image. No upload needed.`, 'success');
  setBundledStatus(fileName ? `${fileName} is already installed.` : 'Selected update is already installed.');
  setUserStatus(
    `Firmware ${version ? `v${version} ` : ''}is already installed on this device. Select another version, or use Back to return to the device.`,
    'success'
  );
  updateUploadButtons();
  logDfu(`Selected firmware is already active${version ? ` (v${version})` : ''}; nothing to do.`);
}

async function evaluateSelectedFirmwarePresence() {
  if (!dfuState.connected || !dfuState.fileData || !dfuState.userConfirmed || !isCheckAllowed(dfuState.checkResult)) {
    resetFirmwarePresenceState();
    updateUploadButtons();
    return null;
  }
  const checkId = ++dfuState.presenceCheckId;
  setUserStatus('Checking device firmware state...');
  const presence = await getFirmwarePresence();
  if (checkId !== dfuState.presenceCheckId) {
    return null;
  }
  if (presence.status === 'active') {
    showAlreadyInstalled(presence);
    return presence;
  }
  if (presence.state) {
    renderImageState(presence.state);
    updateFileMatchFromState(presence.state);
  }
  updateFirmwarePresenceUi(presence);
  return presence;
}

async function testUploadedImage(stateOverride = null) {
  if (!dfuState.mcumgr || !dfuState.connected) {
    showToast('Connect to the device before testing an image.');
    return;
  }
  const state = stateOverride || await refreshImageState();
  if (!state || !state.images) {
    showToast('Unable to read image state.');
    return;
  }
  const slot1 = state.images.find(image => image.slot === 1);
  const fileHash = normalizeHash(dfuState.fileImageInfo && dfuState.fileImageInfo.hash);
  const slot1Hash = slot1 ? normalizeHash(slot1.hash) : null;
  const targetHash = (fileHash && slot1Hash && fileHash === slot1Hash)
    ? fileHash
    : (slot1Hash || fileHash);
  const targetBytes = hashToBytes(slot1 && slot1.hash) || hashToBytes(dfuState.fileImageInfo && dfuState.fileImageInfo.hash) || hashToBytes(targetHash);
  if (!targetHash || !targetBytes) {
    showToast('No image hash available to test.');
    return;
  }
  updateUploadStatus('test', 'active', 'Marking for test');
  try {
    await markImagePendingAndVerify(targetBytes, targetHash);
    updateUploadStatus('test', 'completed', 'Done');
    updateUploadStatus('reboot', 'active', 'Rebooting');
    dfuState.expectedImageHash = targetHash;
    dfuState.expectedImageHashBytes = targetBytes;
    dfuState.expectedImageVersion = selectedFirmwareVersion() || meaningfulVersion(slot1 && slot1.version);
    dfuState.awaitingReboot = true;
    dfuState.reconnectStart = Date.now();
    updateUploadButtons();
    setUserStatus('Device is rebooting to activate the update...', 'success');
    logDfu('Reboot requested; waiting for reconnect.');
    showRebootOverlay();
    savePendingDfu({
      deviceName: dfuState.deviceInfo ? dfuState.deviceInfo.deviceName : null,
      expectedHash: targetBytes,
      expectedVersion: dfuState.expectedImageVersion,
      startedAt: dfuState.reconnectStart,
    });
    await acquireWakeLock();
    await dfuState.mcumgr.cmdReset();
    armRebootWatchdog();
  } catch (error) {
    updateUploadStatus('test', 'error', 'Failed');
    logDfu(`Test image failed: ${error.message || error}`, true);
  }
}

async function markImagePendingAndVerify(hashBytes, hash, attempts = 5, delayMs = 600) {
  if (!hashBytes) {
    throw new Error('No image hash bytes available for test');
  }
  const expectedHash = normalizeHash(hash || hashBytes);
  await dfuState.mcumgr.cmdImageTest(hashBytes);

  let lastState = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      await delay(delayMs);
    } else {
      await delay(250);
    }
    const state = await fetchImageStateWithRetry(2, delayMs);
    lastState = state;
    if (state && state.images) {
      renderImageState(state);
      updateFileMatchFromState(state);
      const image = findImageByHash(state.images, expectedHash);
      if (image && image.pending) {
        return state;
      }
    }
  }

  const summary = lastState && lastState.images ? summarizeImageState(lastState) : 'no image state';
  throw new Error(`Image was not marked pending before reboot (${summary})`);
}

async function confirmActiveImage() {
  if (!dfuState.mcumgr || !dfuState.connected) {
    showToast('Connect to the device before confirming.');
    return;
  }
  const state = await refreshImageState();
  if (!state || !state.images) {
    showToast('Unable to read image state.');
    return;
  }
  const active = pickActiveImage(state.images);
  const hash = normalizeHash(active && active.hash);
  const hashBytes = hashToBytes(active && active.hash);
  if (!hash || !hashBytes) {
    showToast('No active image hash found.');
    return;
  }
  updateUploadStatus('confirm', 'active', 'Confirming');
  try {
    await dfuState.mcumgr.cmdImageConfirm(hashBytes);
    updateUploadStatus('confirm', 'completed', 'Confirmed');
  } catch (error) {
    updateUploadStatus('confirm', 'error', 'Failed');
    logDfu(`Confirm failed: ${error.message || error}`, true);
  }
}

function findImageByHash(images, hash) {
  if (!Array.isArray(images) || !hash) return null;
  return images.find(image => normalizeHash(image.hash) === hash) || null;
}

async function handlePostUploadFlow(existingState = null) {
  dfuState.postUploadInProgress = true;
  try {
    await handlePostUploadFlowInner(existingState);
  } finally {
    dfuState.postUploadInProgress = false;
  }
}

async function handlePostUploadFlowInner(existingState = null) {
  await delay(400);
  const response = existingState || await fetchImageStateWithRetry(3, 750);
  if (!response || !response.images) {
    updateUploadStatus('state', 'error', 'No data');
    return;
  }

  const expectedHash = normalizeHash(dfuState.fileImageInfo && dfuState.fileImageInfo.hash);
  const expectedHashBytes = hashToBytes(dfuState.fileImageInfo && dfuState.fileImageInfo.hash);
  dfuState.expectedImageHash = expectedHash;
  dfuState.expectedImageHashBytes = expectedHashBytes;
  dfuState.expectedImageVersion = selectedFirmwareVersion();

  if (!expectedHash) {
    updateUploadStatus('state', 'completed', 'Done (no hash)');
    return;
  }

  const uploadedImage = findImageByHash(response.images, expectedHash);
  if (!uploadedImage) {
    updateUploadStatus('state', 'warning', 'Uploaded image not found');
    return;
  }

  updateUploadStatus('state', 'completed', 'Found image');
  if (uploadedImage.active) {
    updateUploadStatus('verify', 'completed', 'Already active');
    updateUploadStatus('confirm', 'completed', 'Confirmed');
    updateFirmwarePresenceUi({ status: 'active', image: uploadedImage, state: response });
    return;
  }

  if (!dfuState.mcumgr || !dfuState.connected) {
    updateUploadStatus('state', 'error', 'Not connected');
    return;
  }

  try {
    if (!uploadedImage.pending) {
      updateUploadStatus('test', 'active', 'Marking for test');
      await markImagePendingAndVerify(expectedHashBytes, expectedHash);
      updateUploadStatus('test', 'completed', 'Done');
    } else {
      updateUploadStatus('test', 'completed', 'Already pending');
    }
    updateUploadStatus('reboot', 'active', 'Rebooting');
    dfuState.awaitingReboot = true;
    dfuState.reconnectStart = Date.now();
    updateUploadButtons();
    setUserStatus('Device is rebooting to activate the update...', 'success');
    logDfu('Reboot requested; waiting for reconnect.');
    showRebootOverlay();
    savePendingDfu({
      deviceName: dfuState.deviceInfo ? dfuState.deviceInfo.deviceName : null,
      expectedHash: expectedHashBytes || expectedHash,
      expectedVersion: dfuState.expectedImageVersion,
      startedAt: dfuState.reconnectStart,
    });
    await acquireWakeLock();
    await dfuState.mcumgr.cmdReset();
    armRebootWatchdog();
  } catch (error) {
    updateUploadStatus('reboot', 'error', 'Reboot failed');
    throw error;
  }
}

async function verifyRebootedFirmware() {
  clearRebootWatchdog();
  stopReconnectCountdown();
  updateUploadStatus('reconnect', 'completed', 'Done');
  updateUploadStatus('verify', 'active', 'Verifying');
  setWaitingOverlayState({
    message: 'Reconnected. Verifying the new firmware...',
    showSpinner: true,
    showCountdown: false,
    showReconnect: false,
    showRetry: false,
    showContinue: false,
  });
  let response = null;
  try {
    response = await fetchImageStateWithRetry(5, 1000);
  } catch (error) {
    logDfu(`Image state after reboot failed: ${error.message || error}`, true);
  }
  if (!response || !response.images) {
    updateUploadStatus('verify', 'error', 'No data');
    setWaitingOverlayState({
      message: 'Reconnected, but the firmware state could not be read. Retry, or go to the device and check the firmware version there.',
      showSpinner: false,
      showCountdown: false,
      showReconnect: false,
      showRetry: true,
      showContinue: true,
    });
    return;
  }
  renderImageState(response);
  const image = dfuState.expectedImageHash
    ? findImageByHash(response.images, dfuState.expectedImageHash)
    : pickActiveImage(response.images);
  if (!dfuState.expectedImageHash) {
    logDfu('No expected image hash recorded; accepting the active image after reboot.', true);
  }
  if (image && image.active) {
    // The file name's version is what was flashed (the hash matched); the header says 0.0.0.
    const version = dfuState.expectedImageVersion || meaningfulVersion(image.version);
    updateUploadStatus('verify', 'completed', version ? `Active (v${version})` : 'Active');
    if (image.confirmed) {
      updateUploadStatus('confirm', 'completed', 'Confirmed by device');
    } else {
      updateUploadStatus('confirm', 'active', 'Confirming');
      try {
        const hashBytes = dfuState.expectedImageHashBytes || hashToBytes(dfuState.expectedImageHash);
        if (!hashBytes) {
          throw new Error('No image hash bytes available for confirm');
        }
        await dfuState.mcumgr.cmdImageConfirm(hashBytes);
        updateUploadStatus('confirm', 'completed', 'Confirmed');
      } catch (error) {
        logDfu(`Confirm failed: ${error.message || error}`, true);
        updateUploadStatus('confirm', 'warning', 'Not confirmed');
      }
    }
    updateFirmwarePresenceUi({ status: 'active', image, state: response });
    clearPendingDfu();
    updateUploadButtons();
    logDfu(`Firmware verified: ${summarizeImageState(response)}`);
    showToast(version ? `DFU complete. Firmware v${version} is active.` : 'DFU complete.');
    await returnToDeviceAfterDfu(version);
    return;
  }
  const active = pickActiveImage(response.images);
  const activeVersion = meaningfulVersion(active && active.version);
  const activeLabel = activeVersion ? `v${activeVersion}` : 'the previous firmware';
  updateUploadStatus('verify', 'error', 'Not active');
  logDfu(`Uploaded image is not active after reboot: ${summarizeImageState(response)}`, true);
  clearPendingDfu();
  updateUploadButtons();
  setUserStatus(`The device restarted but is still running ${activeLabel}. Start the update again.`, 'error');
  setWaitingOverlayState({
    message: `The device restarted but is still running ${activeLabel}. Return to the device and start the update again.`,
    showSpinner: false,
    showCountdown: false,
    showReconnect: false,
    showRetry: false,
    showContinue: true,
  });
}

async function checkFirmwareAlreadyInstalled() {
  if (!dfuState.mcumgr || !dfuState.connected || !dfuState.fileData) {
    return false;
  }
  let info = null;
  try {
    info = await dfuState.mcumgr.imageInfo(dfuState.fileData);
  } catch (error) {
    logDfu(`Unable to read image info: ${error.message || error}`, true);
    return false;
  }

  let state = null;
  try {
    state = await fetchImageStateWithRetry();
  } catch (error) {
    logDfu(`Unable to read device image state: ${error.message || error}`, true);
    return false;
  }

  const active = pickActiveImage(state && state.images ? state.images : []);
  if (!active) return false;

    const fileHash = normalizeHash(info.hash);
    const deviceHash = normalizeHash(active.hash);
    if (fileHash && deviceHash && fileHash === deviceHash) {
      return true;
    }

  const activeVersion = meaningfulVersion(active.version);
  if (activeVersion && activeVersion === meaningfulVersion(info.version)) {
    return true;
  }

  return false;
}

async function getFirmwarePresence() {
  if (!dfuState.mcumgr || !dfuState.connected || !dfuState.fileData) {
    return { status: 'unknown', image: null, state: null };
  }
  let info = null;
  try {
    info = dfuState.fileImageInfo || await dfuState.mcumgr.imageInfo(dfuState.fileData);
  } catch (error) {
    logDfu(`Unable to read image info: ${error.message || error}`, true);
    return { status: 'unknown', image: null, state: null };
  }

  let state = null;
  try {
    state = await fetchImageStateWithRetry();
  } catch (error) {
    logDfu(`Unable to read device image state: ${error.message || error}`, true);
    return { status: 'unknown', image: null, state: null };
  }

  const fileHash = normalizeHash(info.hash);
  if (!fileHash || !state || !state.images) {
    return { status: 'unknown', image: null, state };
  }

  const image = findImageByHash(state.images, fileHash);
  if (!image) {
    return { status: 'missing', image: null, state };
  }
  if (image.active) {
    return { status: 'active', image, state };
  }
  if (image.pending) {
    return { status: 'pending', image, state };
  }
  return { status: 'present', image, state };
}

async function connectForDfu(allowPrompt = true) {
  if (!dfuState.mcumgr) {
    setupMcuManager();
  }
  if (dfuState.connected || dfuState.connecting) {
    return;
  }
  dfuState.connecting = true;

  logDfu('Connecting for DFU...');
  if (dfuState.useExistingConnection && dfuState.existingDevice) {
    try {
      if (dfuState.existingDevice.gatt && dfuState.existingDevice.gatt.connected) {
        await dfuState.mcumgr.connectDevice(dfuState.existingDevice, { reuseConnection: true });
        return;
      }
      if (!allowPrompt) {
        if (dfuState.awaitingReboot) {
          updateConnectionStatus('Waiting for device to reboot...', 'pending');
        } else {
          updateConnectionStatus('Reconnect to the device before starting DFU.', 'error');
        }
        dfuState.connecting = false;
        return;
      }
      await dfuState.mcumgr.connectDevice(dfuState.existingDevice);
      return;
    } catch (error) {
      updateConnectionStatus(`Connection failed: ${error.message || error}`, 'error');
      dfuState.connecting = false;
      return;
    }
  }

  const filters = [];
  if (dfuState.deviceInfo && dfuState.deviceInfo.deviceName) {
    filters.push({ namePrefix: dfuState.deviceInfo.deviceName });
  }

  try {
    if (navigator.bluetooth && navigator.bluetooth.getDevices && dfuState.deviceInfo?.deviceName) {
      const devices = await navigator.bluetooth.getDevices();
      const matching = devices.find(device => device.name === dfuState.deviceInfo.deviceName);
      if (matching) {
        await dfuState.mcumgr.connectDevice(matching);
        setConnectButtonVisible(false);
        return;
      }
    }
    if (!allowPrompt) {
      if (dfuState.awaitingReboot) {
        updateConnectionStatus('Waiting for device to reboot...', 'pending');
      } else {
        updateConnectionStatus('DFU device not found. Use Scan to reconnect if needed.', 'error');
      }
      dfuState.connecting = false;
      return;
    }
    if (dfuState.awaitingReboot && filters.length) {
      logDfu('Reboot reconnect: opening device picker without name filter.');
      await dfuState.mcumgr.connect(null);
    } else {
      await dfuState.mcumgr.connect(filters.length ? filters : null);
    }
  } catch (error) {
    updateConnectionStatus(`Connection failed: ${error.message || error}`, 'error');
    dfuState.connecting = false;
  }
}

async function silentReconnectIfAvailable() {
  if (!navigator.bluetooth || !navigator.bluetooth.getDevices || !dfuState.deviceInfo?.deviceName) {
    return;
  }
  try {
    const devices = await navigator.bluetooth.getDevices();
    const matching = devices.find(device => device.name === dfuState.deviceInfo.deviceName);
    if (matching) {
      await dfuState.mcumgr.connectDevice(matching);
    }
  } catch (error) {
    logDfu(`Silent reconnect failed: ${error.message || error}`, true);
  }
}

function connectIfAvailable() {
  if (dfuState.connected) return;
  connectForDfu(false);
}

function disconnectFromDfu() {
  if (!dfuState.mcumgr || !dfuState.connected) {
    return;
  }
  clearPendingDfu();
  dfuState.mcumgr.disconnect();
}

async function startUpload() {
  if (!elements) return;
  if (!dfuState.mcumgr || !dfuState.connected) {
    showToast('Connect to the device before starting DFU.');
    return;
  }
  if (!dfuState.fileData) {
    showToast('Select a DFU file before starting.');
    return;
  }
  if (!isCheckAllowed(dfuState.checkResult)) {
    showToast('DFU file check must pass before starting.');
    return;
  }
  applyUploadSettings();

  const presence = await getFirmwarePresence();
  if (presence.status === 'active') {
    showToast('Selected firmware is already installed on this device.');
    showAlreadyInstalled(presence);
    return;
  }
  if (presence.status === 'present' || presence.status === 'pending') {
    showToast('Firmware already uploaded. Continuing DFU to reboot and verify.');
    setUserStatus('Continuing update...', 'success');
    updateFirmwarePresenceUi(presence);
    updateUploadStatus('start', 'completed', 'Skipped');
    updateUploadStatus('finish', 'completed', 'Skipped');
    updateUploadStatus('state', 'active', 'Checking');
    await handlePostUploadFlow(presence.state);
    return;
  }

  resetUploadProgress();
  lastLoggedProgress = null;
  updateUploadStatus('start', 'active', '0%');
  updateUploadStatus('ack', 'pending', '');
  updateUploadStatus('finish', 'pending', '');
  setDfuStepGroup('pending', '');
  logDfu('Starting DFU upload...');
  // The collar erases its update slot before it answers the first packet (about 16 s
  // measured on a RangerEdge), so the progress bar sits at 0% for a while.
  setUserStatus('Preparing the device for the update, this can take up to 30 seconds...', 'success');
  const mtu = dfuState.mcumgr.getMtu ? dfuState.mcumgr.getMtu() : 'unknown';
  const timeout = dfuState.mcumgr.getChunkTimeout ? dfuState.mcumgr.getChunkTimeout() : 'unknown';
  const fallbacks = dfuState.mcumgr.getMtuFallbacks ? dfuState.mcumgr.getMtuFallbacks() : [];
  const pipeline = dfuState.mcumgr.getPipelineDepth ? dfuState.mcumgr.getPipelineDepth() : 'unknown';
  const sizeKb = (dfuState.fileData.byteLength / 1024).toFixed(1);
  const imageVersion = selectedFirmwareVersion() || 'unknown';
  const headerVersion = dfuState.fileImageInfo && dfuState.fileImageInfo.version ? dfuState.fileImageInfo.version : 'unknown';
  const imageHash = normalizeHash(dfuState.fileImageInfo && dfuState.fileImageInfo.hash);
  logDfu(`Upload config: size=${sizeKb}KB, mtu=${mtu}, timeout=${timeout}ms, pipeline=${pipeline}, fallbacks=${fallbacks.join(', ') || 'none'}`);
  logDfu(`Image info: version=${imageVersion} (header ${headerVersion}), hash=${imageHash || 'unknown'}`);
  dfuState.uploadInProgress = true;
  dfuState.uploadStartedAt = Date.now();
  dfuState.uploadFirstAckAt = null;
  lastChunkAckLogAt = 0;
  lastChunkAckOffset = 0;
  dfuState.uploadTotalBytes = dfuState.fileData.byteLength;
  dfuState.uploadAckedBytes = 0;
  updateUploadButtons();
  await acquireWakeLock();
  try {
    await dfuState.mcumgr.cmdUpload(dfuState.fileData);
  } catch (error) {
    dfuState.uploadInProgress = false;
    logDfu(error.message || String(error), true);
    showToast('Failed to start DFU upload.');
    updateUploadStatus('start', 'error', 'Failed');
  }
}

function cancelUpload() {
  if (!dfuState.mcumgr) {
    return;
  }
  clearPendingDfu();
  dfuState.mcumgr.cancelUpload();
}

function attachHandlers() {
  if (!elements || handlersAttached) return;
  handlersAttached = true;
  if (elements.fileInput) {
    elements.fileInput.addEventListener('change', handleFileSelection);
  }
  if (elements.bundledSelect) {
    elements.bundledSelect.addEventListener('change', async () => {
      const entry = getSelectedBundledEntry();
      if (!entry) {
        return;
      }
      await loadBundledFile(entry);
    });
  }
  if (elements.confirmCancelButton) {
    elements.confirmCancelButton.addEventListener('click', () => {
      cancelDfuSelection();
    });
  }
  if (elements.confirmProceedButton) {
    elements.confirmProceedButton.addEventListener('click', () => {
      dfuState.userConfirmed = true;
      showConfirmationPanel(false);
      showUploadSection();
      setSelectionReadyStatus('start');
      updateUploadButtons();
      if (dfuState.connected) {
        evaluateSelectedFirmwarePresence();
      }
    });
  }
  if (elements.uploadWindow) {
    elements.uploadWindow.addEventListener('input', () => {
      elements.uploadWindow.dataset.userSet = 'true';
    });
  }
  if (elements.disconnectButton) {
    elements.disconnectButton.addEventListener('click', disconnectFromDfu);
  }
  if (elements.uploadButton) {
    elements.uploadButton.addEventListener('click', startUpload);
  }
  if (elements.cancelButton) {
    elements.cancelButton.addEventListener('click', cancelCurrentDfuAction);
  }
  if (elements.reconnectButton) {
    elements.reconnectButton.addEventListener('click', () => {
      updateConnectionStatus('Reconnect requested...', 'pending');
      connectForDfu(true);
    });
  }
  if (elements.waitingScanButton) {
    elements.waitingScanButton.addEventListener('click', async () => {
      try {
        if (!navigator.bluetooth || !navigator.bluetooth.requestDevice) {
          showToast('Bluetooth scan not supported in this browser.');
          return;
        }
        // No exact name filter: macOS and iOS can list a collar under the GATT Device Name
        // they cached ("Zephyr..."), and an exact SP name then matches nothing. The
        // manufacturer filter lists the Smart Parks collars nearby; Bluefy ignores
        // manufacturer filters, so iOS gets every device.
        const optionalServices = [
          '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
          '8d53dc1d-1db7-4cd3-868b-8a527460aa84',
        ];
        const ios = typeof isIosWebKit === 'function' && isIosWebKit();
        const scanOptions = ios
          ? { acceptAllDevices: true, optionalServices }
          : { filters: [{ manufacturerData: [{ companyIdentifier: 0x0A61 }] }], optionalServices };
        let selected;
        try {
          selected = await navigator.bluetooth.requestDevice(scanOptions);
        } catch (error) {
          if (!error || error.name !== 'TypeError') throw error;
          selected = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices });
        }
        if (dfuState.awaitingReboot) {
          // The chooser gave us a fresh device object: stop the attempts on the old one
          // and run the same verify flow on the new one.
          stopAutoReconnectLoop();
          dfuState.existingDevice = selected;
          setMainBleRefs(selected, null, null, null);
          logDfu(`Device picked in the chooser (${selected.name || selected.id}); reconnecting.`);
          await startAutoReconnect({ device: selected, immediate: true });
          return;
        }
        dfuState.existingDevice = selected;
        setMainBleRefs(selected, null, null, null);
        if (typeof window.connectToDevice !== 'function') {
          showToast('Main connection handler unavailable.');
          return;
        }
        if (dfuState.mcumgr && dfuState.connected) {
          try {
            dfuState.mcumgr.disconnect();
          } catch (error) {
            logDfu(`DFU disconnect before scan reconnect failed: ${error.message || error}`, true);
          }
          await delay(400);
        }
        await restoreMainBleSession({ requestStatus: true });
        clearPendingDfu();
        setWaitingOverlayState({
          message: 'Reconnected. Ready to return to the device.',
          showSpinner: false,
          showCountdown: false,
          showReconnect: false,
          showRetry: false,
          showContinue: true,
        });
      } catch (error) {
        if (error && error.name === 'NotFoundError' && dfuState.awaitingReboot) {
          // Chooser closed while the device reboots: keep the session; the automatic
          // attempts (or the Retry button) carry on.
          logDfu('Device chooser closed without a pick.');
          return;
        }
        if (error && error.name === 'NotFoundError') {
          resetDfuSession();
          setWaitingOverlay(false);
          if (typeof window.toggleDfuView === 'function') {
            window.toggleDfuView(false);
          }
          return;
        }
        showToast(`Scan failed: ${error.message || error}`);
      }
    });
  }
  if (elements.waitingRetryButton) {
    elements.waitingRetryButton.addEventListener('click', () => {
      if (!dfuState.awaitingReboot) {
        returnToMainDeviceScreen();
        return;
      }
      dfuState.reconnectStart = Date.now();
      dfuState.reconnectAttempts = 0;
      startAutoReconnect({ immediate: true }).catch(error => logDfu(`Auto reconnect failed: ${error.message || error}`, true));
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && window.isDfuSessionActive && window.isDfuSessionActive()) {
      acquireWakeLock();
    }
  });
  if (elements.waitingContinueButton) {
    elements.waitingContinueButton.addEventListener('click', () => {
      returnToMainDeviceScreen();
    });
  }
  if (elements.resetSessionButton) {
    elements.resetSessionButton.addEventListener('click', resetDfuSession);
  }
  if (elements.finishButton) {
    elements.finishButton.addEventListener('click', async () => {
      try {
        // The GATT link is shared with the settings UART, so there is no need to
        // drop it; leave DFU mode and run the normal connect flow on it.
        await returnToDeviceAfterDfu(null, 'Returning to the device...');
      } catch (error) {
        logDfu(`Finish DFU failed: ${error.message || error}`, true);
        showToast(`Finish DFU failed: ${error.message || error}`);
      }
    });
  }
  if (elements.refreshStateButton) {
    elements.refreshStateButton.addEventListener('click', refreshImageState);
  }
  if (elements.testImageButton) {
    elements.testImageButton.addEventListener('click', testUploadedImage);
  }
  if (elements.confirmImageButton) {
    elements.confirmImageButton.addEventListener('click', confirmActiveImage);
  }
}

function resetUi() {
  if (!elements) return;
  dfuState.file = null;
  dfuState.fileData = null;
  dfuState.fileImageInfo = null;
  dfuState.fileVersion = null;
  dfuState.checkResult = DfuFileCheckResult.emptyFileName;
  dfuState.userConfirmed = false;
  dfuState.selectionInProgress = false;
  dfuState.selectionRequestId += 1;
  dfuState.autoReconnectActive = false;
  stopReconnectCountdown();
  resetFirmwarePresenceState();
  if (elements.fileInput) {
    elements.fileInput.value = '';
  }
  if (elements.bundledSelect) {
    elements.bundledSelect.value = '';
  }
  setBundledStatus('No built-in update selected.');
  setUserStatus('');
  resetUploadProgress();
  resetUploadStatus();
  updateUploadButtons();
  updateCheckStatus(dfuState.checkResult);
  updateFileMatchStatus();
  resetConfirmationState();
  clearPendingDfu();
}

function init(options = null) {
  if (!bindElements()) return;
  dfuState.existingDevice = options && options.device ? options.device : null;
  dfuState.useExistingConnection = options ? Boolean(options.useExistingConnection) : false;
  setBundledStatus('No built-in update selected.');
  hydrateDeviceInfo();
  updateCheckStatus(DfuFileCheckResult.emptyFileName);
  setupMcuManager();
  applyUploadSettings();
  attachHandlers();
  resetUi();
  loadBundledManifest();
  hydratePendingDfu();
  if (dfuState.useExistingConnection && dfuState.existingDevice) {
    logDfu('DFU init: reusing existing BLE connection if available.');
    connectIfAvailable();
  }
}

window.DfuApp = {
  init,
  hydrateDeviceInfo,
  resetUi,
  connect: connectIfAvailable,
  isAwaitingReboot: () => dfuState.awaitingReboot,
  // Pure helpers, exposed for tests/browser-input-check.mjs.
  firmwareVersionFromFileName,
  meaningfulVersion,
  defaultPipelineDepthFor,
  formatDfuLogTime,
  // Reconnect internals, exposed for the harness's post-DFU reconnect scenario only.
  _reconnectTest: { state: dfuState, attachWithTimeout, startAutoReconnect },
};
}());
