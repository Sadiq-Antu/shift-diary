/* ============================================================
   SHIFT LOGBOOK — script.js
   Vanilla JavaScript — No frameworks, no dependencies
   Data stored in a user-selected JSON file via File System Access API.
   shiftdata.json  →  { diaries: [...], draft: {...}|null }
   Theme preference (dark/light) is still kept in localStorage.
   ============================================================ */

'use strict';

// ============================================================
// CONSTANTS & STATE
// ============================================================

// ── File System Access API state ──────────────────────────────
/** FileSystemFileHandle for shiftdata.json; null until user picks a file */
let fileHandle = null;

/** In-memory mirror of the entire diaries array (replaces localStorage) */
let _diariesCache = [];

/** In-memory mirror of the current draft (replaces localStorage) */
let _draftCache = null;

/** True while an async file-write is already in-flight (prevents races) */
let _writePending = false;

// ── Diary editor state ────────────────────────────────────────
/** In-memory state for the diary currently being edited */
let currentDiary = null;   // full diary object being edited (null = new)
let editingEventId = null; // ID of event being edited in modal (null = new)
let autoSaveTimer = null;  // debounce timer handle

// ============================================================
// INITIALISATION
// ============================================================

document.addEventListener('DOMContentLoaded', () => {
  initApp();
});

/**
 * Async startup:
 *  1. Check File System Access API availability.
 *  2. Try to re-use a previously granted file handle (stored in IndexedDB).
 *  3. If none exists, show the file-picker prompt overlay.
 *  4. Once a file handle is available, read the JSON and boot the UI.
 */
async function initApp() {
  if (!('showOpenFilePicker' in window)) {
    showFsaNotSupported();
    return;
  }
  // Always show the file-picker overlay on startup.
  // If a previous handle exists in IndexedDB we surface a "Reopen" button.
  // requestPermission() only works inside a user gesture (button click),
  // so we never call it silently here — we let the overlay buttons do it.
  const savedHandle = await idbGetHandle();
  showFilePickerOverlay(savedHandle);
}

/**
 * Read the JSON file into memory and boot the diary UI.
 */
async function loadFileAndBoot() {
  hideFilePickerOverlay();
  try {
    const file = await fileHandle.getFile();
    const text = await file.text();
    let data = {};
    if (text.trim()) data = JSON.parse(text);
    _diariesCache = Array.isArray(data.diaries) ? data.diaries : [];
    _draftCache   = data.draft || null;
  } catch (e) {
    console.error('Failed to read data file:', e);
    showToast('⚠️ Could not read data file. Starting fresh.', 'warn');
    _diariesCache = [];
    _draftCache   = null;
  }
  loadDraft();
  renderEvents();
  renderArchive();
  updateBackupStats();
  setTodayDate();
  updateFileNameDisplay();
}

/** Let the user CREATE a new shiftdata.json — called from first-run overlay */
async function fsaCreateNewFile() {
  try {
    const handle = await window.showSaveFilePicker({
      suggestedName: 'shiftdata.json',
      types: [{ description: 'Shift Logbook Data', accept: { 'application/json': ['.json'] } }]
    });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify({ diaries: [], draft: null }, null, 2));
    await writable.close();
    fileHandle = handle;
    await idbSaveHandle(handle);
    _diariesCache = [];
    _draftCache   = null;
    await loadFileAndBoot();
  } catch (e) {
    if (e.name !== 'AbortError') showToast('\u274c Could not create file: ' + e.message, 'error');
  }
}

/** Let the user OPEN an existing shiftdata.json — called from first-run overlay */
async function fsaOpenExistingFile() {
  try {
    const [handle] = await window.showOpenFilePicker({
      types: [{ description: 'Shift Logbook Data', accept: { 'application/json': ['.json'] } }],
      multiple: false
    });
    fileHandle = handle;
    await idbSaveHandle(handle);
    await loadFileAndBoot();
  } catch (e) {
    if (e.name !== 'AbortError') showToast('\u274c Could not open file: ' + e.message, 'error');
  }
}

/** Forget current handle — prompt user to pick a new file on next load */
async function fsaChangeFile() {
  if (!confirmAction('Change data file? The app will reload and prompt you to select or create a new data file.')) return;
  await idbClearHandle();
  fileHandle = null;
  location.reload();
}

/** Update the small filename chip in the header */
function updateFileNameDisplay() {
  const el = document.getElementById('fsa-filename-display');
  if (el && fileHandle) {
    el.textContent = '\ud83d\udcc2 ' + fileHandle.name;
    el.title = 'Data file: ' + fileHandle.name + '  — click to change';
  }
}

// ── File-picker overlay helpers ──────────────────────────────

/**
 * Show the file-picker overlay.
 * @param {FileSystemFileHandle|null} savedHandle  — handle from IndexedDB, if any
 */
function showFilePickerOverlay(savedHandle) {
  const box = document.getElementById('fsa-overlay-content');

  if (savedHandle) {
    // Previously used file is known — offer to reopen it (requires a click = user gesture)
    box.innerHTML = `
      <div class="fsa-icon">⚡</div>
      <h2 class="fsa-title">Select Data File</h2>
      <p class="fsa-desc">
        Reopen the last used file, or choose a different one.
      </p>
      <div class="fsa-btn-row">
        <button class="btn btn-primary fsa-btn" id="fsa-reopen-btn">
          📂 Reopen &ldquo;${escapeHtml(savedHandle.name)}&rdquo;
        </button>
      </div>
      <div class="fsa-divider">— or —</div>
      <div class="fsa-btn-row">
        <button class="btn btn-secondary fsa-btn" onclick="fsaCreateNewFile()">📄 Create New File</button>
        <button class="btn btn-secondary fsa-btn" onclick="fsaOpenExistingFile()">📂 Open Different File</button>
      </div>
      <p class="fsa-hint">
        Your browser will ask you to <strong>confirm access</strong> — this is normal and required.
      </p>`;
    // Wire up reopen button — must be a direct click handler (user gesture required)
    document.getElementById('fsa-reopen-btn').addEventListener('click', () => fsaReopenFile(savedHandle));
  } else {
    // No previous file — first run
    box.innerHTML = `
      <div class="fsa-icon">⚡</div>
      <h2 class="fsa-title">Select Data File</h2>
      <p class="fsa-desc">
        Shift Logbook stores all data in a <strong>shiftdata.json</strong> file on your computer.<br>
        Create a new file for first-time setup, or open an existing one to restore your data.
      </p>
      <div class="fsa-btn-row">
        <button class="btn btn-primary fsa-btn" onclick="fsaCreateNewFile()">📄 Create New File</button>
        <button class="btn btn-secondary fsa-btn" onclick="fsaOpenExistingFile()">📂 Open Existing File</button>
      </div>
      <p class="fsa-hint">
        Your browser will ask you to <strong>confirm write access</strong> — this is normal and required.<br>
        The file will be updated automatically whenever you save or edit a diary.
      </p>`;
  }

  document.getElementById('fsa-overlay').classList.remove('hidden');
}

function hideFilePickerOverlay() {
  document.getElementById('fsa-overlay').classList.add('hidden');
}

function showFsaNotSupported() {
  const box = document.getElementById('fsa-overlay-content');
  box.innerHTML = `
    <div class="fsa-icon">⚠️</div>
    <h2 class="fsa-title">Browser Not Supported</h2>
    <p class="fsa-desc">The <strong>File System Access API</strong> requires
    <strong>Google Chrome</strong> or <strong>Microsoft Edge</strong> v86+.
    Please open this app in a supported browser.</p>`;
  document.getElementById('fsa-overlay').classList.remove('hidden');
}

/**
 * Reopen a previously used file handle.
 * Must be called from a button click (user gesture) so requestPermission works.
 * @param {FileSystemFileHandle} savedHandle
 */
async function fsaReopenFile(savedHandle) {
  try {
    const perm = await savedHandle.requestPermission({ mode: 'readwrite' });
    if (perm === 'granted') {
      fileHandle = savedHandle;
      await idbSaveHandle(savedHandle); // refresh stored handle
      await loadFileAndBoot();
    } else {
      // User denied — fall back to open picker so they can choose manually
      showToast('⚠️ Permission denied. Please select the file manually.', 'warn');
      await fsaOpenExistingFile();
    }
  } catch (e) {
    if (e.name !== 'AbortError') showToast('❌ Could not reopen file: ' + e.message, 'error');
  }
}

// ── IndexedDB helpers — persist the FileSystemFileHandle across sessions ─────

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('ShiftLogbookFSA', 1);
    req.onupgradeneeded = e => e.target.result.createObjectStore('handles');
    req.onsuccess = e => resolve(e.target.result);
    req.onerror   = e => reject(e.target.error);
  });
}
async function idbSaveHandle(handle) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readwrite');
    tx.objectStore('handles').put(handle, 'dataFile');
    tx.oncomplete = resolve;
    tx.onerror    = e => reject(e.target.error);
  });
}
async function idbGetHandle() {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readonly');
    const req = tx.objectStore('handles').get('dataFile');
    req.onsuccess = e => resolve(e.target.result || null);
    req.onerror   = e => reject(e.target.error);
  });
}
async function idbClearHandle() {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readwrite');
    tx.objectStore('handles').delete('dataFile');
    tx.oncomplete = resolve;
    tx.onerror    = e => reject(e.target.error);
  });
}

/** Set the date field to today's date if it's currently empty */
function setTodayDate() {
  const field = document.getElementById('diary-date');
  if (!field.value) {
    field.value = todayString();
  }
}

/** Returns today as DD/MM/YYYY */
function todayString() {
  const d = new Date();
  const dd   = String(d.getDate()).padStart(2, '0');
  const mm   = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

/**
 * Auto-format date input: accepts ddmmyyyy (8 digits) or dd/mm/yyyy.
 */
function autoFormatDateInput(inputEl) {
  let val = inputEl.value.replace(/\D/g, '');
  if (val.length === 8) {
    inputEl.value = val.slice(0,2) + '/' + val.slice(2,4) + '/' + val.slice(4,8);
  }
}

/**
 * Called when user picks a date from the native calendar picker.
 * Converts YYYY-MM-DD (native picker value) to DD/MM/YYYY in the text field.
 * @param {string} val — YYYY-MM-DD from the native date input
 */
function applyDateFromPicker(val) {
  if (!val) return;
  const [yyyy, mm, dd] = val.split('-');
  document.getElementById('diary-date').value = `${dd}/${mm}/${yyyy}`;
  autoSaveDraft();
}

// ============================================================
// NAVIGATION
// ============================================================

function showPage(name) {
  // Deactivate all pages
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));

  // Activate selected page
  document.getElementById('page-' + name).classList.add('active');
  document.getElementById('nav-' + name).classList.add('active');

  // Refresh archive data when switching to archive tab
  if (name === 'archive') renderArchive();
  if (name === 'backup') updateBackupStats();
}

// ============================================================
// DARK / LIGHT MODE
// ============================================================

function toggleDarkMode() {
  const body = document.body;
  const btn  = document.getElementById('darkModeToggle');
  if (body.classList.contains('dark')) {
    body.classList.replace('dark', 'light');
    btn.textContent = '☀️';
    localStorage.setItem('shiftlog_theme', 'light');
  } else {
    body.classList.replace('light', 'dark');
    btn.textContent = '🌙';
    localStorage.setItem('shiftlog_theme', 'dark');
  }
}

// Restore saved theme preference on load
(function applyTheme() {
  const saved = localStorage.getItem('shiftlog_theme');
  if (saved === 'light') {
    document.body.classList.replace('dark', 'light');
    const btn = document.getElementById('darkModeToggle');
    if (btn) btn.textContent = '☀️';
  }
})();

// ============================================================
// FILE STORAGE HELPERS  (replaces localStorage for diary data)
// ============================================================

/**
 * Return the in-memory diaries array.
 * This is a synchronous read from the in-memory cache.
 */
function loadDiaries() {
  return _diariesCache;
}

/**
 * Persist the diaries array to the in-memory cache AND write the JSON file.
 * @param {Array} diaries
 */
function saveDiaries(diaries) {
  _diariesCache = diaries;
  writeDataFile();
}

/** Return the current draft from the in-memory cache */
function loadDraftData() {
  return _draftCache;
}

/** Persist the draft to the in-memory cache AND write the JSON file */
function saveDraftData(draft) {
  _draftCache = draft;
  writeDataFile();
}

/** Clear the in-memory draft AND write the JSON file */
function clearDraft() {
  _draftCache = null;
  writeDataFile();
}

/**
 * Write the full data payload { diaries, draft } to shiftdata.json.
 * Uses a simple lock flag to prevent concurrent writes.
 */
function writeDataFile() {
  if (!fileHandle) return;            // no file selected yet — silently skip
  if (_writePending) {
    // Schedule another write once the current one finishes
    setTimeout(writeDataFile, 150);
    return;
  }
  _writePending = true;
  const payload = JSON.stringify({ diaries: _diariesCache, draft: _draftCache }, null, 2);
  fileHandle.createWritable()
    .then(writable => writable.write(payload).then(() => writable.close()))
    .catch(err => {
      console.error('File write failed:', err);
      showToast('\u26a0\ufe0f File write failed: ' + err.message, 'error');
    })
    .finally(() => { _writePending = false; });
}

// ============================================================
// DRAFT — load & auto-save
// ============================================================

/**
 * Read a previously saved draft from localStorage and populate the form.
 * This runs on page load.
 */
function loadDraft() {
  const draft = loadDraftData();
  if (draft) {
    currentDiary = draft;
    populateFormFromDiary(draft);
  } else {
    // Start fresh
    currentDiary = createBlankDiary();
  }
}

/**
 * Called on any input change in the diary form.
 * Debounces for 600ms then persists the draft.
 */
function autoSaveDraft() {
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    collectFormIntoDiary();
    saveDraftData(currentDiary);
    showAutosaveIndicator();
  }, 600);
}

function showAutosaveIndicator() {
  const bar = document.getElementById('autosave-indicator');
  bar.classList.remove('hidden');
  clearTimeout(bar._hideTimer);
  bar._hideTimer = setTimeout(() => bar.classList.add('hidden'), 2500);
}

// ============================================================
// DIARY OBJECT STRUCTURE
// ============================================================

/**
 * Create a new blank diary object.
 * @returns {Object} diary
 */
function createBlankDiary() {
  return {
    id:              generateId(),
    createdAt:       new Date().toISOString(),
    updatedAt:       new Date().toISOString(),
    locked:          false,     // once true, diary cannot be edited
    date:            '',
    shift:           '',
    operator1:       '',
    operator2:       '',
    operator3:       '',
    status:          '',
    events:          [],        // array of { id, time, description }
    additionalNotes: '',        // rich-text HTML from the notes editor
    instructions:    ''
  };
}

/** Generate a short unique ID */
function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// ============================================================
// FORM ↔ DIARY SYNC
// ============================================================

/** Read form fields and write values into currentDiary */
function collectFormIntoDiary() {
  currentDiary.date            = document.getElementById('diary-date').value;
  currentDiary.shift           = document.getElementById('diary-shift').value;
  currentDiary.operator1       = document.getElementById('diary-operator1').value.trim();
  currentDiary.operator2       = document.getElementById('diary-operator2').value.trim();
  currentDiary.operator3       = document.getElementById('diary-operator3').value.trim();
  currentDiary.status          = document.getElementById('diary-status').value;
  currentDiary.instructions    = document.getElementById('diary-instructions').value;
  const notesEl = document.getElementById('notes-editor');
  if (notesEl) currentDiary.additionalNotes = notesEl.innerHTML;
  currentDiary.updatedAt       = new Date().toISOString();
}

/** Write diary values into the form fields */
function populateFormFromDiary(diary) {
  document.getElementById('diary-date').value         = diary.date        || '';
  document.getElementById('diary-shift').value        = diary.shift       || '';
  document.getElementById('diary-operator1').value    = diary.operator1   || '';
  document.getElementById('diary-operator2').value    = diary.operator2   || '';
  document.getElementById('diary-operator3').value    = diary.operator3   || '';
  document.getElementById('diary-status').value       = diary.status      || '';
  document.getElementById('diary-instructions').value = diary.instructions|| '';
  const notesEl = document.getElementById('notes-editor');
  if (notesEl) notesEl.innerHTML = diary.additionalNotes || '';
  applyLockState(diary.locked || false);
}

// ============================================================
// LOCK / UNLOCK DIARY
// ============================================================

/**
 * Lock the current diary. Once locked, all fields become read-only.
 * The diary is also automatically saved to the archive.
 */
function lockDiary() {
  if (!confirmAction('Lock this diary? Once locked, it cannot be edited again. It will be saved to the archive.')) return;

  collectFormIntoDiary();

  if (!currentDiary.date || !currentDiary.shift) {
    showToast('Please fill in Date and Shift before locking.', 'warn');
    return;
  }

  currentDiary.locked    = true;
  currentDiary.lockedAt  = new Date().toISOString();
  currentDiary.updatedAt = new Date().toISOString();

  // Persist to archive
  const diaries    = loadDiaries();
  const existingIdx = diaries.findIndex(d => d.id === currentDiary.id);
  if (existingIdx >= 0) {
    diaries[existingIdx] = currentDiary;
  } else {
    diaries.push(currentDiary);
  }
  saveDiaries(diaries);
  clearDraft();

  applyLockState(true);
  renderEvents();
  renderArchive();
  updateBackupStats();
  showToast('🔒 Diary locked and saved. It can no longer be edited.');
}

/**
 * Apply or remove the locked visual/functional state on the diary form.
 * @param {boolean} locked
 */
function applyLockState(locked) {
  const lockBtn   = document.getElementById('lock-diary-btn');
  const saveBtn   = document.querySelector('[onclick="saveDiary()"]');
  const newBtn    = document.querySelector('[onclick="newDiary()"]');
  const fields    = ['diary-date','diary-shift','diary-operator1','diary-operator2','diary-operator3','diary-status','diary-instructions'];
  const notesEl   = document.getElementById('notes-editor');
  const notesBar  = document.getElementById('notes-toolbar');
  const addEvtBtn = document.querySelector('[onclick="openAddEventModal()"]');
  const lockBanner = document.getElementById('lock-banner');

  if (locked) {
    // Disable all form inputs
    fields.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.setAttribute('disabled', 'true');
    });
    if (notesEl) {
      notesEl.setAttribute('contenteditable', 'false');
      notesEl.style.pointerEvents = 'none';
      notesEl.style.opacity = '0.7';
    }
    if (notesBar) notesBar.style.display = 'none';
    if (addEvtBtn) addEvtBtn.style.display = 'none';
    if (saveBtn)   saveBtn.style.display   = 'none';
    if (lockBtn) {
      lockBtn.textContent = '🔒 Locked';
      lockBtn.disabled    = true;
      lockBtn.classList.add('btn-locked');
    }
    if (lockBanner) lockBanner.classList.remove('hidden');
  } else {
    fields.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.removeAttribute('disabled');
    });
    if (notesEl) {
      notesEl.setAttribute('contenteditable', 'true');
      notesEl.style.pointerEvents = '';
      notesEl.style.opacity = '';
    }
    if (notesBar) notesBar.style.display = '';
    if (addEvtBtn) addEvtBtn.style.display = '';
    if (saveBtn)   saveBtn.style.display   = '';
    if (lockBtn) {
      lockBtn.textContent = '🔒 Lock Diary';
      lockBtn.disabled    = false;
      lockBtn.classList.remove('btn-locked');
    }
    if (lockBanner) lockBanner.classList.add('hidden');
  }
}



// ============================================================
// RICH TEXT NOTES EDITOR
// ============================================================

/**
 * Execute a formatting command on the notes editor.
 * @param {string} cmd  — execCommand name (bold, italic, etc.)
 * @param {string} [val] — optional value (e.g. for insertHTML)
 */
function notesCmd(cmd, val = null) {
  document.getElementById('notes-editor').focus();
  document.execCommand(cmd, false, val);
  autoSaveDraft();
}

/** Insert a table into the notes editor */
function notesInsertTable() {
  const rows = parseInt(prompt('Number of rows:', '3'), 10);
  const cols = parseInt(prompt('Number of columns:', '3'), 10);
  if (!rows || !cols || rows < 1 || cols < 1) return;

  let html = '<table class="notes-table"><tbody>';
  for (let r = 0; r < rows; r++) {
    html += '<tr>';
    for (let c = 0; c < cols; c++) {
      html += r === 0
        ? `<th contenteditable="true">Header ${c + 1}</th>`
        : `<td contenteditable="true">&nbsp;</td>`;
    }
    html += '</tr>';
  }
  html += '</tbody></table><p><br></p>';
  document.getElementById('notes-editor').focus();
  document.execCommand('insertHTML', false, html);
  autoSaveDraft();
}

// ============================================================
// HIGHLIGHT FEATURE
// ============================================================

/** Predefined highlight color palette */
const HIGHLIGHT_COLORS = [
  { color: '#ffff00', label: 'Yellow'       },
  { color: '#90ee90', label: 'Green'        },
  { color: '#87ceeb', label: 'Sky Blue'     },
  { color: '#ffb347', label: 'Orange'       },
  { color: '#ff9999', label: 'Pink/Red'     },
  { color: '#dda0dd', label: 'Plum'         },
  { color: '#f0e68c', label: 'Khaki'        },
  { color: '#98fb98', label: 'Pale Green'   },
  { color: '#b0e0e6', label: 'Powder Blue'  },
  { color: '#ffd700', label: 'Gold'         },
  { color: '#ffc0cb', label: 'Pink'         },
  { color: '#e0e0e0', label: 'Light Grey'   },
];

/** Currently selected highlight color (default: yellow) */
let _highlightColor = '#ffff00';

/** Build the color grid once on first use */
function initHighlightPicker() {
  const grid = document.getElementById('highlight-color-grid');
  if (!grid || grid.dataset.built) return;
  HIGHLIGHT_COLORS.forEach(({ color, label }) => {
    const btn = document.createElement('button');
    btn.className   = 'highlight-color-swatch';
    btn.title       = label;
    btn.style.background = color;
    btn.dataset.color    = color;
    btn.addEventListener('click', () => {
      setHighlightColor(color);
      closeHighlightPicker();
      notesApplyHighlight();
    });
    grid.appendChild(btn);
  });
  grid.dataset.built = '1';
  updateHighlightSwatch();
}

/** Update the swatch preview on the toolbar button */
function updateHighlightSwatch() {
  const swatch = document.getElementById('highlight-swatch');
  if (swatch) swatch.style.background = _highlightColor;
  // Also mark the active swatch in the grid
  document.querySelectorAll('.highlight-color-swatch').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.color === _highlightColor);
  });
  const customInput = document.getElementById('highlight-custom-color');
  if (customInput) customInput.value = _highlightColor;
}

/** Set the active highlight color */
function setHighlightColor(color) {
  _highlightColor = color;
  updateHighlightSwatch();
}

/** Toggle the highlight color dropdown */
function toggleHighlightPicker(e) {
  e.stopPropagation();
  initHighlightPicker();
  const dropdown = document.getElementById('highlight-dropdown');
  const isOpen   = dropdown.classList.contains('open');
  closeHighlightPicker();
  if (!isOpen) {
    dropdown.classList.add('open');
  }
}

/** Close the dropdown */
function closeHighlightPicker() {
  const dropdown = document.getElementById('highlight-dropdown');
  if (dropdown) dropdown.classList.remove('open');
}

/** Apply highlight to selected text */
function notesApplyHighlight() {
  document.getElementById('notes-editor').focus();
  document.execCommand('hiliteColor', false, _highlightColor);
  autoSaveDraft();
}

/** Remove highlight from selected text */
function notesRemoveHighlight() {
  closeHighlightPicker();
  document.getElementById('notes-editor').focus();
  document.execCommand('hiliteColor', false, 'transparent');
  autoSaveDraft();
}

// Close highlight dropdown when clicking outside
document.addEventListener('click', (e) => {
  const wrap = document.getElementById('highlight-picker-wrap');
  if (wrap && !wrap.contains(e.target)) {
    closeHighlightPicker();
  }
});

/** Check if the notes editor has any meaningful content */
function notesHasContent() {
  const el = document.getElementById('notes-editor');
  if (!el) return false;
  const text = el.innerText.trim();
  const html = el.innerHTML.trim();
  return text.length > 0 || html.includes('<table') || html.includes('<img');
}

/**
 * Clear the form and start a fresh diary.
 * Asks for confirmation if there's unsaved content.
 */
function newDiary() {
  if (!confirmAction('Start a new blank diary? Any unsaved changes will be lost.')) return;
  clearDraft();
  currentDiary = createBlankDiary();
  populateFormFromDiary(currentDiary);
  setTodayDate();
  renderEvents();
  showToast('New diary started.');
}

// ============================================================
// SAVE DIARY TO ARCHIVE
// ============================================================

/**
 * Validate and save the current diary to the archive.
 * Then clear the draft and start a new blank diary.
 */
function saveDiary() {
  collectFormIntoDiary();

  // Basic validation
  if (!currentDiary.date) {
    showToast('Please enter a date before saving.', 'warn');
    document.getElementById('diary-date').focus();
    return;
  }
  if (!currentDiary.shift) {
    showToast('Please select a shift (A, B, or C) before saving.', 'warn');
    document.getElementById('diary-shift').focus();
    return;
  }

  const diaries = loadDiaries();

  // Check if we're updating an existing saved diary
  const existingIdx = diaries.findIndex(d => d.id === currentDiary.id);
  if (existingIdx >= 0) {
    diaries[existingIdx] = currentDiary;
  } else {
    diaries.push(currentDiary);
  }

  saveDiaries(diaries);
  saveDraftData(currentDiary);  // keep draft in sync with the saved state

  showToast('✅ Diary saved.');
  renderArchive();
  updateBackupStats();
}

// ============================================================
// EVENT MANAGEMENT
// ============================================================

/**
 * Sort key for shift-aware chronological ordering.
 * Night shift can start at 18:00 or 22:00 and spans midnight.
 * Any time >= 18:00 is treated as the first part of the shift;
 * times 00:00–11:59 are treated as the second part (next day).
 * Morning/Evening shifts: normal HH:MM order.
 * @param {string} timeStr  HH:MM
 * @param {string} shift    'Morning'|'Evening'|'Night'
 * @returns {number}
 */
function shiftSortKey(timeStr, shift) {
  if (!timeStr) return 9999;
  const [hh, mm] = timeStr.split(':').map(Number);
  const mins = hh * 60 + mm;
  if (shift === 'Night') {
    // Times from 18:00 onward belong to the first part of the shift
    // Times from 00:00–17:59 belong to the second part (next calendar day)
    const NIGHT_START = 18 * 60; // 18:00
    return mins >= NIGHT_START ? mins - NIGHT_START : mins + (24 * 60 - NIGHT_START);
  }
  return mins;
}



/**
 * Render the events table from currentDiary.events.
 * Events are always sorted chronologically by time.
 */
function renderEvents() {
  const tbody     = document.getElementById('events-tbody');
  const table     = document.getElementById('events-table');
  const emptyMsg  = document.getElementById('events-empty');

  if (!currentDiary || !currentDiary.events || currentDiary.events.length === 0) {
    table.classList.add('hidden');
    emptyMsg.classList.remove('hidden');
    return;
  }

  // Sort events chronologically, accounting for Night shift spanning midnight
  const _shift1 = currentDiary.shift || '';
  const sorted = [...currentDiary.events].sort((a, b) => shiftSortKey(a.time, _shift1) - shiftSortKey(b.time, _shift1));

  const isLocked = currentDiary && currentDiary.locked;

  tbody.innerHTML = '';
  sorted.forEach(evt => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="event-time-cell">${escapeHtml(formatTime24(evt.time))}</td>
      <td>${escapeHtml(evt.description)}</td>
      <td class="event-actions">
        ${isLocked ? '' : `
          <button class="btn btn-sm btn-secondary" onclick="openEditEventModal('${evt.id}')" title="Edit">✏️</button>
          <button class="btn btn-sm btn-danger"    onclick="deleteEvent('${evt.id}')"          title="Delete">🗑</button>
        `}
      </td>
    `;
    tbody.appendChild(tr);
  });

  table.classList.remove('hidden');
  emptyMsg.classList.add('hidden');
}

/** Open the Add Event modal */
function openAddEventModal() {
  editingEventId = null;
  document.getElementById('modal-title').textContent = 'Add Event';
  document.getElementById('event-time').value  = '';
  document.getElementById('event-desc').value  = '';
  document.getElementById('event-modal').classList.remove('hidden');
  // Default to current time
  setNowTime();
  setTimeout(() => document.getElementById('event-desc').focus(), 50);
}

/** Open the Edit Event modal for an existing event */
function openEditEventModal(id) {
  const evt = currentDiary.events.find(e => e.id === id);
  if (!evt) return;
  editingEventId = id;
  document.getElementById('modal-title').textContent = 'Edit Event';
  document.getElementById('event-time').value  = evt.time;
  document.getElementById('event-desc').value  = evt.description;
  document.getElementById('event-modal').classList.remove('hidden');
  setTimeout(() => document.getElementById('event-desc').focus(), 50);
}

/** Save event from modal (add or update) */
function saveEvent() {
  const timeInput = document.getElementById('event-time');
  autoFormatTimeInput(timeInput);                 // normalise 1525 → 15:25
  const rawTime = timeInput.value.trim();
  const desc    = document.getElementById('event-desc').value.trim();

  // Validate 24hr format HH:MM
  const timeRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;
  if (!rawTime) {
    showToast('Please enter a time for the event.', 'warn');
    document.getElementById('event-time').focus();
    return;
  }
  if (!timeRegex.test(rawTime)) {
    showToast('Enter time in 24-hr format, e.g. 14:35 or 08:00.', 'warn');
    document.getElementById('event-time').focus();
    return;
  }
  const time = rawTime; // already clean HH:MM

  if (!desc) {
    showToast('Please enter a description for the event.', 'warn');
    document.getElementById('event-desc').focus();
    return;
  }

  if (editingEventId) {
    // Update existing event
    const evt = currentDiary.events.find(e => e.id === editingEventId);
    if (evt) {
      evt.time        = time;
      evt.description = desc;
    }
  } else {
    // Add new event
    currentDiary.events.push({
      id:          generateId(),
      time:        time,
      description: desc
    });
  }

  closeEventModal();
  renderEvents();
  autoSaveDraft();
}

/** Delete an event (with confirmation) */
function deleteEvent(id) {
  if (!confirmAction('Delete this event entry?')) return;
  currentDiary.events = currentDiary.events.filter(e => e.id !== id);
  renderEvents();
  autoSaveDraft();
  showToast('Event deleted.');
}

/** Set the time field in the event modal to the current time */
function setNowTime() {
  const now  = new Date();
  const hh   = String(now.getHours()).padStart(2, '0');
  const mm   = String(now.getMinutes()).padStart(2, '0');
  document.getElementById('event-time').value = `${hh}:${mm}`;
}

/**
 * Auto-format time input: if user types 4 digits (e.g. 1525), convert to HH:MM (15:25).
 * Fires on blur so user can type freely without interruption.
 */
function autoFormatTimeInput(inputEl) {
  let val = inputEl.value.replace(/\D/g, ''); // strip non-digits
  if (val.length === 3) val = '0' + val;       // e.g. "900" → "0900"
  if (val.length === 4) {
    const hh = val.slice(0, 2);
    const mm = val.slice(2, 4);
    inputEl.value = `${hh}:${mm}`;
  }
  // If already in HH:MM format, leave it alone
}

function closeEventModal() {
  document.getElementById('event-modal').classList.add('hidden');
  editingEventId = null;
}

// ============================================================
// ARCHIVE PAGE
// ============================================================

/**
 * Render the archive list.
 * Filtered by the search box if it has content.
 */
function renderArchive() {
  const diaries    = loadDiaries();
  const searchVal  = (document.getElementById('archive-search')?.value || '').toLowerCase().trim();
  const container  = document.getElementById('archive-list');
  const emptyMsg   = document.getElementById('archive-empty');

  // Filter
  let filtered = diaries;
  if (searchVal) {
    filtered = diaries.filter(d =>
      (d.date       || '').includes(searchVal) ||
      (d.shift      || '').toLowerCase().includes(searchVal) ||
      (d.operator1  || '').toLowerCase().includes(searchVal) ||
      (d.operator2  || '').toLowerCase().includes(searchVal) ||
      (d.operator3  || '').toLowerCase().includes(searchVal)
    );
  }

  // Sort by date descending (most recent first)
  filtered.sort((a, b) => {
    const toSortable = s => { const p = (s||'').split('/'); return p.length===3 ? p[2]+p[1]+p[0] : s; };
    return toSortable(b.date).localeCompare(toSortable(a.date));
  });

  container.innerHTML = '';

  if (filtered.length === 0) {
    emptyMsg.classList.remove('hidden');
    return;
  }

  emptyMsg.classList.add('hidden');

  filtered.forEach(diary => {
    const div = document.createElement('div');
    div.className = 'archive-item';

    const badgeClass = diary.shift ? `shift-badge shift-badge-${diary.shift}` : 'shift-badge';
    const eventCount = diary.events ? diary.events.length : 0;
    const displayDate = diary.date ? formatDateDisplay(diary.date) : 'No date';
    const lockIcon = diary.locked ? '<span class="lock-icon-sm" title="Locked">🔒</span>' : '';

    div.innerHTML = `
      <div class="archive-item-info">
        <div class="archive-item-date">
          ${escapeHtml(displayDate)}
          <span class="${badgeClass}">${escapeHtml(diary.shift || '?')}</span>
          ${lockIcon}
        </div>
        <div class="archive-item-meta">
          ${escapeHtml(diary.operator1 || 'N/A')}
          ${diary.operator2 ? ' &nbsp;·&nbsp; ' + escapeHtml(diary.operator2) : ''}
          ${diary.operator3 ? ' &nbsp;·&nbsp; ' + escapeHtml(diary.operator3) : ''}
          &nbsp;·&nbsp;
          ${eventCount} event${eventCount !== 1 ? 's' : ''}
        </div>
      </div>
      <div class="archive-item-actions">
        <button class="btn btn-sm btn-secondary" onclick="viewArchivedDiary('${diary.id}')">👁 View</button>
        ${diary.locked ? '' : `<button class="btn btn-sm btn-accent" onclick="loadArchivedDiaryForEdit('${diary.id}')">✏️ Edit</button>`}
        <button class="btn btn-sm btn-accent"    onclick="printArchivedDiary('${diary.id}')">🖨 Print</button>
        <button class="btn btn-sm btn-danger"    onclick="deleteArchivedDiary('${diary.id}')">🗑 Delete</button>
      </div>
    `;
    container.appendChild(div);
  });
}

/** Open the view modal for an archived diary */
function viewArchivedDiary(id) {
  const diary = loadDiaries().find(d => d.id === id);
  if (!diary) return;

  const _shiftV = diary.shift || '';
  const sortedEvents = [...(diary.events || [])].sort((a,b) => shiftSortKey(a.time, _shiftV) - shiftSortKey(b.time, _shiftV));

  const eventsHtml = sortedEvents.length === 0
    ? '<p style="color:var(--text-muted);font-size:0.88rem">No events recorded.</p>'
    : `<table class="events-table">
        <thead><tr><th style="width:90px">Time</th><th>Event Description</th></tr></thead>
        <tbody>${sortedEvents.map(e =>
          `<tr>
            <td class="event-time-cell">${escapeHtml(formatTime24(e.time))}</td>
            <td>${escapeHtml(e.description)}</td>
          </tr>`
        ).join('')}</tbody>
      </table>`;

  document.getElementById('view-modal-title').textContent =
    `${formatDateDisplay(diary.date)} — ${diary.shift || '?'} Shift${diary.locked ? '  🔒' : ''}`;

  const notesSection = diary.additionalNotes && diary.additionalNotes.trim()
    ? `<div class="view-section">
        <div class="view-section-title">Additional Notes</div>
        <div class="view-text-block notes-rendered">${diary.additionalNotes}</div>
      </div>`
    : '';

  document.getElementById('view-modal-body').innerHTML = `
    <div class="view-section">
      <div class="view-section-title">Shift Information</div>
      <div class="view-grid">
        <div class="view-field">
          <div class="view-field-label">Date</div>
          <div class="view-field-value">${escapeHtml(formatDateDisplay(diary.date))}</div>
        </div>
        <div class="view-field">
          <div class="view-field-label">Shift</div>
          <div class="view-field-value">${escapeHtml(diary.shift || 'N/A')}</div>
        </div>
        <div class="view-field">
          <div class="view-field-label">Operator 1</div>
          <div class="view-field-value">${escapeHtml(diary.operator1 || 'N/A')}</div>
        </div>
        <div class="view-field">
          <div class="view-field-label">Operator 2</div>
          <div class="view-field-value">${escapeHtml(diary.operator2 || 'N/A')}</div>
        </div>
        <div class="view-field">
          <div class="view-field-label">Operator 3</div>
          <div class="view-field-value">${escapeHtml(diary.operator3 || 'N/A')}</div>
        </div>
        ${diary.locked ? `<div class="view-field">
          <div class="view-field-label">Status</div>
          <div class="view-field-value lock-badge-sm">🔒 Locked ${diary.lockedAt ? '· ' + formatDateTimeDDMMYYYY(diary.lockedAt) : ''}</div>
        </div>` : ''}
      </div>
    </div>
    <div class="view-section">
      <div class="view-section-title">Receiving Status</div>
      <div class="view-text-block">${escapeHtml(diary.status || '(none)')}</div>
    </div>
    <div class="view-section">
      <div class="view-section-title">Shift Event Log (${sortedEvents.length} entries)</div>
      ${eventsHtml}
    </div>
    ${notesSection}
    <div class="view-section">
      <div class="view-section-title">Instructions for Next Shift</div>
      <div class="view-text-block">${escapeHtml(diary.instructions || '(none)')}</div>
    </div>
  `;

  // Wire print button in view modal
  document.getElementById('view-print-btn').onclick = () => {
    closeViewModal();
    printDiaryObject(diary);
  };

  document.getElementById('view-modal').classList.remove('hidden');
}

function closeViewModal() {
  document.getElementById('view-modal').classList.add('hidden');
}

/** Load an archived diary back into the editor */
function loadArchivedDiaryForEdit(id) {
  if (!confirmAction('Load this diary into the editor? The current unsaved draft will be replaced.')) return;
  const diary = loadDiaries().find(d => d.id === id);
  if (!diary) return;
  currentDiary = JSON.parse(JSON.stringify(diary)); // deep clone
  populateFormFromDiary(currentDiary);
  renderEvents();
  showPage('diary');
  showToast('Diary loaded for editing. Click Save Diary when done.');
}

/** Delete an archived diary */
function deleteArchivedDiary(id) {
  if (!confirmAction('Permanently delete this diary from the archive? This cannot be undone.')) return;
  let diaries = loadDiaries();
  diaries = diaries.filter(d => d.id !== id);
  saveDiaries(diaries);
  renderArchive();
  updateBackupStats();
  showToast('Diary deleted from archive.');
}

/** Print a specific archived diary by ID (without opening in editor) */
function printArchivedDiary(id) {
  const diary = loadDiaries().find(d => d.id === id);
  if (!diary) return;
  printDiaryObject(diary);
}

// ============================================================
// PRINT
// ============================================================

/**
 * Print the current diary in the editor.
 */
function printDiary() {
  collectFormIntoDiary();
  printDiaryObject(currentDiary);
}

/**
 * Open a print-friendly window with the given diary data.
 * @param {Object} diary
 */
function printDiaryObject(diary) {
  const _shift3 = diary.shift || '';
  const sortedEvents = [...(diary.events || [])].sort((a,b) => shiftSortKey(a.time, _shift3) - shiftSortKey(b.time, _shift3));

  const eventsRows = sortedEvents.length === 0
    ? '<tr><td colspan="2" style="color:#666;font-style:italic">No events recorded.</td></tr>'
    : sortedEvents.map(e =>
        `<tr>
          <td style="width:80pt;font-weight:bold;white-space:nowrap;padding:4pt 6pt;border-bottom:1px solid #ccc">
            ${escapeHtml(formatTime24(e.time))}
          </td>
          <td style="padding:4pt 6pt;border-bottom:1px solid #ccc">${escapeHtml(e.description)}</td>
        </tr>`
      ).join('');

  // Additional Notes — always shown in print
  const notesSection = `<div class="section">
        <div class="section-title">Additional Notes</div>
        <div class="notes-print-block">${diary.additionalNotes || ''}</div>
      </div>`;

  const lockStamp = diary.locked
    ? `<div style="margin-top:8pt;padding:4pt 8pt;border:1.5px solid #1a3a6b;border-radius:3pt;display:inline-block;font-size:8.5pt;color:#1a3a6b;font-weight:bold;letter-spacing:0.06em;">
        🔒 LOCKED — ${diary.lockedAt ? formatDateTimeDDMMYYYY(diary.lockedAt) : 'Yes'}
      </div>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <title>Shift Diary — ${escapeHtml(diary.date)} ${escapeHtml(diary.shift || '')} Shift</title>
  <style>
    @page { size: A4; margin: 18mm 18mm 20mm 18mm; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: Arial, Helvetica, sans-serif;
      font-size: 10.5pt;
      color: #111;
      background: #fff;
      line-height: 1.55;
    }
    .print-header {
      border-bottom: 3px solid #1a3a6b;
      padding-bottom: 8pt;
      margin-bottom: 12pt;
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
    }
    .print-header h1 {
      font-size: 15pt;
      font-weight: bold;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #1a3a6b;
    }
    .print-header .plant-name {
      font-size: 9pt;
      color: #555;
      letter-spacing: 0.05em;
    }
    .print-header .diary-ref {
      font-size: 9pt;
      color: #555;
      text-align: right;
    }
    .section { margin-bottom: 12pt; }
    .section-title {
      font-size: 8pt;
      font-weight: bold;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: #1a3a6b;
      border-bottom: 1pt solid #1a3a6b;
      padding-bottom: 2pt;
      margin-bottom: 6pt;
    }
    .info-grid {
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      gap: 8pt;
      margin-bottom: 6pt;
    }
    .info-field label {
      font-size: 7.5pt;
      font-weight: bold;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #555;
      display: block;
    }
    .info-field .val {
      font-size: 11pt;
      font-weight: 600;
      color: #111;
      border-bottom: 1px solid #aaa;
      padding-bottom: 1pt;
      min-height: 16pt;
    }
    .text-block {
      border: 1px solid #ccc;
      border-radius: 3pt;
      padding: 6pt 8pt;
      min-height: 48pt;
      font-size: 10pt;
      white-space: pre-wrap;
      background: #fafafa;
    }
    .notes-print-block {
      border: 1px solid #ccc;
      border-radius: 3pt;
      padding: 8pt 10pt;
      min-height: 60pt;
      font-size: 10pt;
      background: #fafafa;
      line-height: 1.6;
    }
    .notes-print-block table {
      border-collapse: collapse;
      width: 100%;
      margin: 6pt 0;
    }
    .notes-print-block th, .notes-print-block td {
      border: 1px solid #aaa;
      padding: 3pt 6pt;
      font-size: 9.5pt;
    }
    .notes-print-block th { background: #eef1f8; font-weight: bold; }
    .notes-print-block ul, .notes-print-block ol { padding-left: 18pt; margin: 4pt 0; }
    table.events-tbl {
      width: 100%;
      border-collapse: collapse;
      font-size: 10pt;
    }
    table.events-tbl thead tr {
      background: #eef1f8;
    }
    table.events-tbl th {
      font-size: 8pt;
      font-weight: bold;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      padding: 4pt 6pt;
      border-bottom: 2px solid #1a3a6b;
      text-align: left;
    }
    .sig-block {
      margin-top: 20pt;
      page-break-inside: avoid;
      border-top: 2px solid #1a3a6b;
      padding-top: 12pt;
    }
    .sig-block h3 {
      font-size: 8.5pt;
      font-weight: bold;
      letter-spacing: 0.1em;
      text-transform: uppercase;
      color: #1a3a6b;
      margin-bottom: 16pt;
    }
    .sig-row-3 {
      display: flex;
      gap: 20pt;
      align-items: flex-end;
    }
    .sig-col {
      flex: 1;
    }
    .sig-col .sig-label {
      font-size: 8.5pt;
      font-weight: bold;
      color: #444;
      margin-bottom: 20pt;
      display: block;
    }
    .sig-col .sig-underline {
      border-bottom: 1.5px solid #333;
      height: 18pt;
    }
    .sig-line {
      display: flex;
      align-items: flex-end;
      gap: 12pt;
      margin-bottom: 18pt;
    }
    .sig-label {
      font-size: 9pt;
      font-weight: bold;
      color: #444;
      white-space: nowrap;
      flex: 0 0 170pt;
    }
    .sig-underline {
      flex: 1;
      border-bottom: 1.5px solid #333;
      height: 18pt;
    }
    .print-footer {
      margin-top: 10pt;
      border-top: 1px solid #ccc;
      padding-top: 5pt;
      font-size: 7.5pt;
      color: #888;
      display: flex;
      justify-content: space-between;
    }
  </style>
</head>
<body>
  <div class="print-header">
    <div>
      <div class="plant-name">OPERATIONS DIVISION — SHIFT DIARY</div>
      <h1>RNPL CCR SHIFT DIARY</h1>
      ${lockStamp}
    </div>
    <div class="diary-ref">
      <div>Date: <strong>${escapeHtml(formatDateDisplay(diary.date))}</strong></div>
      <div>Shift: <strong>${escapeHtml(diary.shift || 'N/A')}</strong></div>
      <div>Printed: ${(d => `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`)(new Date())}</div>
    </div>
  </div>

  <!-- Shift Info -->
  <div class="section">
    <div class="section-title">Shift Information</div>
    <div class="info-grid">
      <div class="info-field">
        <label>Date</label>
        <div class="val">${escapeHtml(formatDateDisplay(diary.date))}</div>
      </div>
      <div class="info-field">
        <label>Shift</label>
        <div class="val">${escapeHtml(diary.shift || 'N/A')}</div>
      </div>
      <div class="info-field">
        <label>Operator Name 1</label>
        <div class="val">${escapeHtml(diary.operator1 || '')}</div>
      </div>
      <div class="info-field">
        <label>Operator Name 2</label>
        <div class="val">${escapeHtml(diary.operator2 || '')}</div>
      </div>
      <div class="info-field">
        <label>Operator Name 3</label>
        <div class="val">${escapeHtml(diary.operator3 || '')}</div>
      </div>
    </div>
  </div>

  <!-- Receiving Status -->
  <div class="section">
    <div class="section-title">Receiving Status / Handover Condition</div>
    <div class="text-block">${escapeHtml(diary.status || '')}</div>
  </div>

  <!-- Events -->
  <div class="section">
    <div class="section-title">Shift Event Log (${sortedEvents.length} entries)</div>
    <table class="events-tbl">
      <thead>
        <tr>
          <th style="width:70pt">Time</th>
          <th>Event Description</th>
        </tr>
      </thead>
      <tbody>${eventsRows}</tbody>
    </table>
  </div>

  <!-- Additional Notes (only if present) -->
  ${notesSection}

  <!-- Instructions -->
  <div class="section">
    <div class="section-title">Instructions for Next Shift</div>
    <div class="text-block">${escapeHtml(diary.instructions || '')}</div>
  </div>

  <!-- Signatures -->
  <div class="sig-block">
    <h3>Signatures</h3>
    <div class="sig-row-3">
      <div class="sig-col">
        <div class="sig-label">Operator 1 (${escapeHtml(diary.operator1 || '_______________')})</div>
        <div class="sig-underline"></div>
      </div>
      <div class="sig-col">
        <div class="sig-label">Operator 2 (${escapeHtml(diary.operator2 || '_______________')})</div>
        <div class="sig-underline"></div>
      </div>
      <div class="sig-col">
        <div class="sig-label">Operator 3 (${escapeHtml(diary.operator3 || '_______________')})</div>
        <div class="sig-underline"></div>
      </div>
    </div>
  </div>

  <div class="print-footer">
    <span>RNPL CCR SHIFT DIARY — Confidential Operations Record</span>
    <span>Diary ID: ${escapeHtml(diary.id)}</span>
  </div>

  <script>
    window.onload = function() { window.print(); };
  </script>
</body>
</html>`;

  const w = window.open('', '_blank', 'width=900,height=700');
  if (w) {
    w.document.write(html);
    w.document.close();
  } else {
    showToast('Pop-up blocked. Please allow pop-ups for this page to print.', 'warn');
  }
}

// ============================================================
// BACKUP — EXPORT
// ============================================================

/**
 * Export all diaries as a JSON file and trigger browser download.
 */
function exportBackup() {
  const diaries = loadDiaries();

  const payload = {
    exportedAt:  new Date().toISOString(),
    appName:     'ShiftLogbook',
    version:     '1.0',
    totalDiaries: diaries.length,
    diaries:     diaries
  };

  const json    = JSON.stringify(payload, null, 2);
  const blob    = new Blob([json], { type: 'application/json' });
  const url     = URL.createObjectURL(blob);
  const a       = document.createElement('a');
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  a.href     = url;
  a.download = `ShiftLogbook_Backup_${dateStr}.json`;
  a.click();
  URL.revokeObjectURL(url);

  showToast(`✅ Exported ${diaries.length} diary record(s).`);
}

// ============================================================
// BACKUP — IMPORT
// ============================================================

function triggerImport() {
  document.getElementById('import-file-input').click();
}

/**
 * Handle the file input change event for importing a backup.
 * @param {Event} event
 */
function importBackup(event) {
  const file = event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = function(e) {
    try {
      const payload = JSON.parse(e.target.result);

      // Validate basic structure
      if (!payload.diaries || !Array.isArray(payload.diaries)) {
        throw new Error('Invalid backup file: missing diaries array.');
      }

      const importMode = document.querySelector('input[name="import-mode"]:checked').value;
      const imported   = payload.diaries;

      if (importMode === 'replace') {
        if (!confirmAction(
          `REPLACE mode: This will delete all ${loadDiaries().length} existing diary record(s) and load ${imported.length} record(s) from the backup. Are you sure?`
        )) {
          event.target.value = '';
          return;
        }
        saveDiaries(imported);
        showToast(`✅ Replaced: ${imported.length} diary record(s) imported.`);

      } else {
        // Merge: add records that don't already exist (matched by ID)
        const existing   = loadDiaries();
        const existingIds = new Set(existing.map(d => d.id));
        const newOnes    = imported.filter(d => !existingIds.has(d.id));
        const merged     = [...existing, ...newOnes];
        saveDiaries(merged);
        showToast(`✅ Merged: ${newOnes.length} new record(s) added (${imported.length - newOnes.length} already existed).`);
      }

      renderArchive();
      updateBackupStats();

    } catch (err) {
      showToast('❌ Import failed: ' + err.message, 'error');
      console.error('Import error:', err);
    }

    // Reset file input so the same file can be re-imported if needed
    event.target.value = '';
  };

  reader.readAsText(file);
}

/** Update stats shown on the backup page */
function updateBackupStats() {
  const diaries = loadDiaries();
  const el = document.getElementById('backup-stats');
  if (el) {
    el.textContent = `${diaries.length} diary record(s) currently stored`;
  }
}

// ============================================================
// MODAL HELPERS
// ============================================================

/** Close modal if user clicks the dark overlay (not the box itself) */
function closeModalOnOverlay(event) {
  if (event.target === event.currentTarget) {
    // Which modal?
    if (event.currentTarget.id === 'event-modal') closeEventModal();
    if (event.currentTarget.id === 'view-modal')  closeViewModal();
  }
}

// ============================================================
// TOAST NOTIFICATIONS
// ============================================================

let toastTimer = null;

/**
 * Show a brief notification toast.
 * @param {string} msg  — message text
 * @param {string} type — '' | 'warn' | 'error'
 */
function showToast(msg, type = '') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast' + (type ? ' toast-' + type : '');
  el.classList.remove('hidden');

  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3500);
}

// ============================================================
// CONFIRM DIALOG
// ============================================================

/**
 * Lightweight wrapper around window.confirm.
 * @param {string} message
 * @returns {boolean}
 */
function confirmAction(message) {
  return window.confirm(message);
}

// ============================================================
// UTILITY HELPERS
// ============================================================

/**
 * Escape HTML special characters to prevent XSS.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Format a HH:MM time string into 24-hour display format, e.g. "14:35 hrs".
 * @param {string} timeStr — e.g. "14:35"
 * @returns {string}       — e.g. "14:35 hrs"
 */
function formatTime24(timeStr) {
  if (!timeStr) return '';
  // timeStr is already in HH:MM (24h) from the time input — just append " hrs"
  return timeStr + ' hrs';
}

/**
 * Format a Date object or ISO string into dd/mm/yyyy HH:MM (locale-safe).
 * @param {Date|string} dt
 * @returns {string} e.g. "05/06/2026 01:51"
 */
function formatDateTimeDDMMYYYY(dt) {
  const d = dt instanceof Date ? dt : new Date(dt);
  const dd   = String(d.getDate()).padStart(2, '0');
  const mm   = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const hh   = String(d.getHours()).padStart(2, '0');
  const min  = String(d.getMinutes()).padStart(2, '0');
  return `${dd}/${mm}/${yyyy} ${hh}:${min}`;
}

/**
 * Format a YYYY-MM-DD date string into a readable display format.
 * @param {string} dateStr — e.g. "2025-06-04"
 * @returns {string}       — e.g. "04 Jun 2025"
 */
function formatDateDisplay(dateStr) {
  if (!dateStr) return 'N/A';
  try {
    // Input is dd/mm/yyyy
    const parts = dateStr.split('/');
    if (parts.length === 3) {
      const [dd, mm, yyyy] = parts.map(Number);
      const dt = new Date(yyyy, mm - 1, dd);
      return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
    }
    return dateStr;
  } catch (e) {
    return dateStr;
  }
}

// ============================================================
// KEYBOARD SHORTCUTS
// ============================================================

document.addEventListener('keydown', (e) => {
  // Ctrl+S → Save diary
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault();
    saveDiary();
  }
  // Escape → close any open modal
  if (e.key === 'Escape') {
    closeEventModal();
    closeViewModal();
  }
});
