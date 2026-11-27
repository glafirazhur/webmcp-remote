/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { initGeminiLive, updateLiveTools } from './gemini-live.js';
import { getAllFrameOrigins } from './utils.js';
import {
  DEFAULT_SETTINGS,
  STORAGE_KEYS,
  TOOL_PRESETS,
  validateAgainstSchema,
} from './shared.js';
import { qrcode } from './js-qrcode.js';

const statusDiv = document.getElementById('status');
const tbody = document.getElementById('tableBody');
const thead = document.getElementById('tableHeaderRow');
const copyToClipboard = document.getElementById('copyToClipboard');
const copyAsScriptToolConfig = document.getElementById('copyAsScriptToolConfig');
const copyAsJSON = document.getElementById('copyAsJSON');
const toolNames = document.getElementById('toolNames');
const inputArgsText = document.getElementById('inputArgsText');
const executeBtn = document.getElementById('executeBtn');
const toolResults = document.getElementById('toolResults');
const toolTestMeta = document.getElementById('toolTestMeta');
const userPromptText = document.getElementById('userPromptText');
const promptBtn = document.getElementById('promptBtn');
const resetBtn = document.getElementById('resetBtn');
const apiKeyBtn = document.getElementById('apiKeyBtn');
const traceBtn = document.getElementById('traceBtn');
const promptResults = document.getElementById('promptResults');
const advancedSection = document.getElementById('advancedSection');
const micBtn = document.getElementById('micBtn');
const suggestUserPromptCheckbox = document.getElementById('suggestUserPromptCheckbox');
const fastWebMcpCheckbox = document.getElementById('fastWebMcpCheckbox');
const forceToolCallCheckbox = document.getElementById('forceToolCallCheckbox');
const singleCommandCheckbox = document.getElementById('singleCommandCheckbox');
const backupMatcherCheckbox = document.getElementById('backupMatcherCheckbox');
const autoVideoToolsCheckbox = document.getElementById('autoVideoToolsCheckbox');

// Remote Phone elements
const remoteEnabledCheckbox = document.getElementById('remoteEnabledCheckbox');
const remoteStatusBadge = document.getElementById('remoteStatusBadge');
const remoteQrCanvas = document.getElementById('remoteQrCanvas');
const remoteAppUrlInput = document.getElementById('remoteAppUrlInput');
const copyPairingUrlBtn = document.getElementById('copyPairingUrlBtn');
const regeneratePairingBtn = document.getElementById('regeneratePairingBtn');
const remoteErrorMsg = document.getElementById('remoteErrorMsg');

// Custom Tools elements
const customToolName = document.getElementById('customToolName');
const customToolDesc = document.getElementById('customToolDesc');
const customToolUrlPattern = document.getElementById('customToolUrlPattern');
const customToolActionType = document.getElementById('customToolActionType');
const customToolSelectorGroup = document.getElementById('customToolSelectorGroup');
const customToolSelector = document.getElementById('customToolSelector');
const customToolValueGroup = document.getElementById('customToolValueGroup');
const customToolValueLabel = document.getElementById('customToolValueLabel');
const customToolValue = document.getElementById('customToolValue');
const customToolInputSchema = document.getElementById('customToolInputSchema');
const customToolOutputSchema = document.getElementById('customToolOutputSchema');
const customToolReadOnly = document.getElementById('customToolReadOnly');
const saveCustomToolBtn = document.getElementById('saveCustomToolBtn');
const clearCustomToolBtn = document.getElementById('clearCustomToolBtn');
const customToolFormMsg = document.getElementById('customToolFormMsg');
const customToolsList = document.getElementById('customToolsList');

let currentTools = [];
let currentSettings = { ...DEFAULT_SETTINGS };
let customTools = [];
let editingToolId = null;

// Request list of tools from content script in top-level frame.
async function requestToolsFromActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    const fromOrigins = await getAllFrameOrigins(tab.id);
    await chrome.tabs.sendMessage(tab.id, { action: 'LIST_TOOLS', fromOrigins }, { frameId: 0 });
  } catch (error) {
    statusDiv.textContent = error;
    statusDiv.hidden = false;
    copyToClipboard.hidden = true;
  }
}

// Listen for tool updates, background logs, and remote status updates
chrome.runtime.onMessage.addListener(async (msg, sender) => {
  if (msg.target === 'sidebar') {
    if (msg.type === 'prompt-log') {
      logPrompt(msg.text);
    } else if (msg.type === 'remote-status') {
      renderRemoteStatus(msg);
    }
    return;
  }

  const { message, tools, url, type, tabId } = msg;
  if (type) return;
  if (sender.frameId && sender.frameId !== 0) return;
  if (!message && !tools) return;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (sender.tab && tab && sender.tab.id !== tab.id) return;
  if (tabId && tab && tabId !== tab.id) return;

  const haveNewTools = JSON.stringify(currentTools) !== JSON.stringify(tools);
  const prevSelectedName = toolNames.value;
  if (!haveNewTools && toolNames.options.length > 0) {
    statusDiv.textContent = message || '';
    statusDiv.hidden = !message;
    return;
  }

  tbody.innerHTML = '';
  thead.innerHTML = '';
  toolNames.innerHTML = '';

  statusDiv.textContent = message || '';
  statusDiv.hidden = !message;

  currentTools = tools || [];
  if (haveNewTools) updateLiveTools();

  if (!tools || tools.length === 0) {
    const row = document.createElement('tr');
    row.innerHTML = `<td colspan="100%"><i>No tools registered yet in ${url || tab?.url || ''}</i></td>`;
    tbody.appendChild(row);
    inputArgsText.value = '';
    inputArgsText.disabled = true;
    toolNames.disabled = true;
    executeBtn.disabled = true;
    copyToClipboard.hidden = true;
    return;
  }

  inputArgsText.disabled = false;
  toolNames.disabled = false;
  executeBtn.disabled = false;
  copyToClipboard.hidden = false;

  const KEYS = ['description', 'inputSchema', 'outputSchema', 'annotations', 'name'];
  const keys = KEYS.filter((key) => tools.some((tool) => key in tool && tool[key]));
  keys.forEach((key) => {
    const th = document.createElement('th');
    th.textContent = key;
    thead.appendChild(th);
  });

  tools.forEach((item) => {
    const row = document.createElement('tr');
    keys.forEach((key) => {
      const td = document.createElement('td');
      row.appendChild(td);
      if (item[key] == null) return;
      const pre = document.createElement('pre');
      try {
        const value = typeof item[key] === 'object' ? item[key] : JSON.parse(item[key]);
        pre.textContent = JSON.stringify(value, '', '  ');
        td.appendChild(pre);
      } catch {
        td.textContent = item[key];
      }
    });
    tbody.appendChild(row);

    const option = document.createElement('option');
    option.value = item.name;
    option.textContent = `"${item.name}"${item.frameId !== 0 ? ` (${item.frameId})` : ''}`;
    toolNames.appendChild(option);
  });
  if (prevSelectedName && Array.from(toolNames.options).some((o) => o.value === prevSelectedName)) {
    toolNames.value = prevSelectedName;
  } else {
    updateDefaultValueForInputArgs();
  }
});

tbody.ondblclick = () => {
  tbody.classList.toggle('prettify');
};

copyAsScriptToolConfig.onclick = async () => {
  const text = currentTools
    .map(
      (tool) => `script_tools {
  name: ${JSON.stringify(tool.name)}
  description: ${JSON.stringify(tool.description || '')}
  input_schema: ${JSON.stringify(JSON.stringify(tool.inputSchema || { type: 'object', properties: {} }))}
}`,
    )
    .join('\r\n');
  await navigator.clipboard.writeText(text);
};

copyAsJSON.onclick = async () => {
  const tools = currentTools.map(({ name, description, inputSchema, outputSchema }) => ({
    name,
    description,
    inputSchema,
    outputSchema,
  }));
  await navigator.clipboard.writeText(JSON.stringify(tools, '', '  '));
};

// Settings & Initialization

async function updateSettings(patch) {
  const res = await chrome.runtime.sendMessage({
    target: 'background',
    type: 'sidebar-update-settings',
    patch,
  });
  if (res?.settings) currentSettings = res.settings;
  if (res?.remoteStatus) renderRemoteStatus(res.remoteStatus);
  syncSettingsUI();
}

function syncSettingsUI() {
  if (currentSettings.apiKey) {
    localStorage.apiKey = currentSettings.apiKey;
  }
  localStorage.model = currentSettings.model;

  promptBtn.disabled = !currentSettings.apiKey && !currentSettings.backupMatcherEnabled;
  apiKeyBtn.textContent = currentSettings.apiKey ? 'Update Gemini API key' : 'Set Gemini API key';

  document.querySelectorAll('input[name="model"]').forEach((radio) => {
    radio.checked = radio.value === currentSettings.model;
  });

  fastWebMcpCheckbox.checked = Boolean(currentSettings.fastWebMcpMode);
  forceToolCallCheckbox.checked = Boolean(currentSettings.forceToolCall);
  singleCommandCheckbox.checked = currentSettings.singleCommandMode !== false;
  backupMatcherCheckbox.checked = currentSettings.backupMatcherEnabled !== false;
  autoVideoToolsCheckbox.checked = currentSettings.autoVideoTools !== false;
  suggestUserPromptCheckbox.checked = currentSettings.suggestUserPrompt !== false;

  remoteEnabledCheckbox.checked = Boolean(currentSettings.remoteEnabled);
  remoteAppUrlInput.value = currentSettings.remoteAppUrl || DEFAULT_SETTINGS.remoteAppUrl;
  renderQrCode();
}

async function initState() {
  let env;
  try {
    env = (await import('./.env.json', { with: { type: 'json' } })).default;
  } catch {}

  const state = await chrome.runtime.sendMessage({
    target: 'background',
    type: 'sidebar-get-state',
  });
  currentSettings = { ...DEFAULT_SETTINGS, ...(state?.settings || {}) };

  // Migrate legacy localStorage settings once if storage has no apiKey yet.
  const patch = {};
  if (!currentSettings.apiKey && (localStorage.apiKey || env?.apiKey)) {
    patch.apiKey = localStorage.apiKey || env.apiKey;
  }
  if (localStorage.model && localStorage.model !== currentSettings.model) {
    if (localStorage.model === 'gemini-2.5-flash') localStorage.model = 'gemini-3-flash-preview';
    if (localStorage.model === 'gemini-3.1-flash-lite-preview') {
      localStorage.model = 'gemini-3.1-flash-lite';
    }
  }
  if (Object.keys(patch).length > 0) {
    await updateSettings(patch);
  } else {
    syncSettingsUI();
    if (state?.remoteStatus) renderRemoteStatus(state.remoteStatus);
  }

  await loadCustomTools();
  await requestToolsFromActiveTab();
}

document.querySelectorAll('input[name="model"]').forEach((radio) => {
  radio.onclick = async () => {
    await updateSettings({ model: radio.value });
    advancedSection.hidePopover();
  };
});

fastWebMcpCheckbox.onchange = () => updateSettings({ fastWebMcpMode: fastWebMcpCheckbox.checked });
forceToolCallCheckbox.onchange = () => updateSettings({ forceToolCall: forceToolCallCheckbox.checked });
singleCommandCheckbox.onchange = () => updateSettings({ singleCommandMode: singleCommandCheckbox.checked });
backupMatcherCheckbox.onchange = () => updateSettings({ backupMatcherEnabled: backupMatcherCheckbox.checked });
autoVideoToolsCheckbox.onchange = async () => {
  await updateSettings({ autoVideoTools: autoVideoToolsCheckbox.checked });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) {
    await chrome.tabs.sendMessage(tab.id, { action: 'SYNC_EXTENSION_TOOLS' }).catch(() => {});
  }
};
suggestUserPromptCheckbox.onchange = () => {
  updateSettings({ suggestUserPrompt: suggestUserPromptCheckbox.checked });
  advancedSection.hidePopover();
};

userPromptText.onkeydown = (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    promptBtn.click();
  }
};

promptBtn.onclick = async () => {
  const text = userPromptText.value.trim();
  if (!text) return;
  userPromptText.value = '';
  promptBtn.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const res = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'sidebar-run-prompt',
      tabId: tab?.id,
      text,
    });
    if (!res?.ok) {
      logPrompt(`⚠️ Error: "${res?.error || 'Prompt execution failed'}"`);
    } else if (res.notice) {
      logPrompt(`ℹ️ ${res.notice}`);
    }
  } catch (error) {
    logPrompt(`⚠️ Error: "${error.message || error}"`);
  } finally {
    promptBtn.disabled = !currentSettings.apiKey && !currentSettings.backupMatcherEnabled;
  }
};

resetBtn.onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await chrome.runtime.sendMessage({ target: 'background', type: 'sidebar-reset-chat', tabId: tab?.id });
  userPromptText.value = '';
  promptResults.textContent = '';
};

apiKeyBtn.onclick = async () => {
  const apiKey = prompt('Enter Gemini API key', currentSettings.apiKey || '');
  if (apiKey == null) return;
  localStorage.apiKey = apiKey;
  await updateSettings({ apiKey });
};

traceBtn.onclick = async () => {
  const res = await chrome.runtime.sendMessage({ target: 'background', type: 'sidebar-get-trace' });
  await navigator.clipboard.writeText(JSON.stringify(res?.trace || [], '', ' '));
};

// Direct Tool Execution & Schema Validation Harness

executeBtn.onclick = async () => {
  toolResults.textContent = '';
  toolTestMeta.textContent = '';
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tool = currentTools[toolNames.selectedIndex];
  if (!tool) return;
  const { name, frameId, inputSchema, outputSchema } = tool;

  const startedAt = performance.now();
  try {
    const inputArgs = JSON.parse(inputArgsText.value || '{}');
    const inCheck = validateAgainstSchema(inputArgs, inputSchema);
    const result = await executeTool(tab.id, name, inputArgs, frameId);
    const elapsedMs = Math.round(performance.now() - startedAt);

    let outStatus = '';
    if (outputSchema) {
      let parsedOut = result;
      if (typeof result === 'string') {
        try {
          parsedOut = JSON.parse(result);
        } catch {}
      }
      const outCheck = validateAgainstSchema(parsedOut, outputSchema);
      outStatus = outCheck.valid
        ? ' • Output schema: PASS'
        : ` • Output schema FAIL: ${outCheck.errors.join('; ')}`;
    }
    const inStatus = inCheck.valid ? 'Input schema: PASS' : `Input schema WARN: ${inCheck.errors.join('; ')}`;
    toolTestMeta.textContent = `${elapsedMs} ms • ${inStatus}${outStatus}`;
    toolResults.textContent = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
  } catch (error) {
    const elapsedMs = Math.round(performance.now() - startedAt);
    toolTestMeta.textContent = `${elapsedMs} ms • Error`;
    toolResults.textContent = `⚠️ Error: "${error.message || error}"`;
  }
};

async function executeTool(tabId, name, inputArgs, frameId) {
  const res = await chrome.runtime.sendMessage({
    target: 'background',
    type: 'sidebar-execute-tool',
    tabId,
    name,
    inputArgs,
    frameId,
  });
  if (!res?.ok) {
    throw new Error(res?.error || 'Tool execution failed');
  }
  return res.result;
}

toolNames.onchange = updateDefaultValueForInputArgs;

function updateDefaultValueForInputArgs() {
  const { inputSchema } = currentTools[toolNames.selectedIndex] ?? {};
  const template = inputSchema ? generateTemplateFromSchema(inputSchema) : {};
  inputArgsText.value = JSON.stringify(template, '', ' ');
}

// Remote Phone Pairing UI

function getPairingUrl() {
  const base = (currentSettings.remoteAppUrl || DEFAULT_SETTINGS.remoteAppUrl).trim();
  const cleanBase = base.split('#')[0];
  return `${cleanBase}#room=${encodeURIComponent(currentSettings.remoteRoomId)}&token=${encodeURIComponent(currentSettings.remoteToken)}`;
}

function renderQrCode() {
  const ctx = remoteQrCanvas.getContext('2d');
  if (!ctx || !currentSettings.remoteRoomId || !currentSettings.remoteToken) return;
  const url = getPairingUrl();
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  const count = qr.getModuleCount();
  const size = remoteQrCanvas.width;
  const cell = Math.floor(size / (count + 4));
  const margin = Math.floor((size - count * cell) / 2);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#111827';
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) {
        ctx.fillRect(margin + c * cell, margin + r * cell, cell, cell);
      }
    }
  }
}

function renderRemoteStatus({ status = 'disconnected', error = '' }) {
  remoteStatusBadge.className = `status-pill status-${status}`;
  const labels = {
    disconnected: 'Disconnected',
    connecting: 'Connecting...',
    reconnecting: 'Reconnecting...',
    waiting: 'Waiting for phone',
    connected: 'Phone connected',
    error: 'Error',
  };
  remoteStatusBadge.textContent = labels[status] || status;
  remoteErrorMsg.textContent = error;
  remoteErrorMsg.hidden = !error;
}

remoteEnabledCheckbox.onchange = () => updateSettings({ remoteEnabled: remoteEnabledCheckbox.checked });
remoteAppUrlInput.onchange = () => updateSettings({ remoteAppUrl: remoteAppUrlInput.value.trim() || DEFAULT_SETTINGS.remoteAppUrl });

copyPairingUrlBtn.onclick = async () => {
  await navigator.clipboard.writeText(getPairingUrl());
  const old = copyPairingUrlBtn.textContent;
  copyPairingUrlBtn.textContent = 'Copied!';
  setTimeout(() => {
    copyPairingUrlBtn.textContent = old;
  }, 1500);
};

regeneratePairingBtn.onclick = async () => {
  const res = await chrome.runtime.sendMessage({
    target: 'background',
    type: 'sidebar-regenerate-pairing',
  });
  if (res?.settings) currentSettings = res.settings;
  if (res?.remoteStatus) renderRemoteStatus(res.remoteStatus);
  syncSettingsUI();
};

// Custom Imperative Tool Builder

function updateCustomActionFields() {
  const type = customToolActionType.value;
  customToolSelectorGroup.hidden = type === 'mock_response';
  if (type === 'click_element' || type === 'extract_list') {
    customToolValueGroup.hidden = true;
  } else if (type === 'read_text') {
    customToolValueGroup.hidden = false;
    customToolValueLabel.textContent = 'Attribute name (optional, leave empty for text)';
    customToolValue.placeholder = 'e.g. href or leave blank';
  } else if (type === 'fill_input') {
    customToolValueGroup.hidden = false;
    customToolValueLabel.textContent = 'Text to enter (supports {{arg}})';
    customToolValue.placeholder = '{{value}}';
  } else if (type === 'mock_response') {
    customToolValueGroup.hidden = false;
    customToolValueLabel.textContent = 'Mock response JSON or text (supports {{arg}})';
    customToolValue.placeholder = '{"ok": true, "echo": "{{message}}"}';
  }
}

customToolActionType.onchange = updateCustomActionFields;
updateCustomActionFields();

document.querySelectorAll('.preset-btn').forEach((btn) => {
  btn.onclick = () => {
    const preset = TOOL_PRESETS[btn.dataset.preset];
    if (!preset) return;
    editingToolId = null;
    customToolName.value = preset.name;
    customToolDesc.value = preset.description;
    customToolUrlPattern.value = preset.urlPattern;
    customToolActionType.value = preset.actionType;
    customToolSelector.value = preset.actionConfig?.selector || '';
    customToolValue.value =
      preset.actionConfig?.value || preset.actionConfig?.mockValue || preset.actionConfig?.attribute || '';
    customToolInputSchema.value = JSON.stringify(preset.inputSchema || { type: 'object', properties: {} }, null, 2);
    customToolOutputSchema.value = preset.outputSchema ? JSON.stringify(preset.outputSchema, null, 2) : '';
    customToolReadOnly.checked = Boolean(preset.readOnlyHint);
    updateCustomActionFields();
  };
});

async function loadCustomTools() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.CUSTOM_TOOLS);
  customTools = Array.isArray(stored[STORAGE_KEYS.CUSTOM_TOOLS]) ? stored[STORAGE_KEYS.CUSTOM_TOOLS] : [];
  renderCustomToolsList();
}

async function persistCustomTools() {
  await chrome.storage.local.set({ [STORAGE_KEYS.CUSTOM_TOOLS]: customTools });
  renderCustomToolsList();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) {
    await chrome.tabs.sendMessage(tab.id, { action: 'SYNC_EXTENSION_TOOLS' }).catch(() => {});
  }
}

function showCustomFormError(msg) {
  customToolFormMsg.textContent = msg;
  customToolFormMsg.hidden = !msg;
}

saveCustomToolBtn.onclick = async () => {
  showCustomFormError('');
  const name = customToolName.value.trim();
  const description = customToolDesc.value.trim();
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(name)) {
    showCustomFormError('Tool name must be 1–128 ASCII letters, digits, _, -, or .');
    return;
  }
  if (!description) {
    showCustomFormError('Description is required.');
    return;
  }

  let inputSchema;
  let outputSchema = null;
  try {
    inputSchema = JSON.parse(customToolInputSchema.value.trim() || '{"type":"object","properties":{}}');
    if (customToolOutputSchema.value.trim()) {
      outputSchema = JSON.parse(customToolOutputSchema.value.trim());
    }
  } catch (err) {
    showCustomFormError(`Invalid schema JSON: ${err.message}`);
    return;
  }

  const actionType = customToolActionType.value;
  const actionConfig = { selector: customToolSelector.value.trim() };
  if (actionType === 'fill_input') actionConfig.value = customToolValue.value;
  if (actionType === 'read_text') actionConfig.attribute = customToolValue.value.trim();
  if (actionType === 'mock_response') actionConfig.mockValue = customToolValue.value;

  const entry = {
    id: editingToolId || `tool_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    description,
    urlPattern: customToolUrlPattern.value.trim() || '*://*/*',
    actionType,
    actionConfig,
    inputSchema,
    outputSchema,
    readOnlyHint: customToolReadOnly.checked,
    enabled: true,
  };

  const idx = customTools.findIndex((t) => t.id === entry.id || t.name === entry.name);
  if (idx >= 0) {
    entry.enabled = customTools[idx].enabled !== false;
    customTools[idx] = entry;
  } else {
    customTools.push(entry);
  }
  editingToolId = null;
  await persistCustomTools();
  clearCustomToolForm();
};

function clearCustomToolForm() {
  editingToolId = null;
  customToolName.value = '';
  customToolDesc.value = '';
  customToolUrlPattern.value = '*://*/*';
  customToolSelector.value = '';
  customToolValue.value = '';
  customToolInputSchema.value = '{"type": "object", "properties": {}}';
  customToolOutputSchema.value = '';
  customToolReadOnly.checked = false;
  showCustomFormError('');
}

clearCustomToolBtn.onclick = clearCustomToolForm;

function renderCustomToolsList() {
  customToolsList.innerHTML = '';
  if (customTools.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-custom-tools';
    empty.textContent = 'No custom imperative tools saved yet.';
    customToolsList.appendChild(empty);
    return;
  }

  for (const tool of customTools) {
    const item = document.createElement('div');
    item.className = 'custom-tool-item';

    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = tool.enabled !== false;
    toggle.title = 'Enable or disable tool on matching pages';
    toggle.onchange = async () => {
      tool.enabled = toggle.checked;
      await persistCustomTools();
    };

    const info = document.createElement('div');
    info.className = 'custom-tool-info';
    const titleEl = document.createElement('strong');
    titleEl.textContent = tool.name;
    const subEl = document.createElement('span');
    subEl.textContent = ` (${tool.actionType}) • ${tool.urlPattern}`;
    info.appendChild(titleEl);
    info.appendChild(subEl);

    const actions = document.createElement('div');
    actions.className = 'custom-tool-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'secondary mini-btn';
    editBtn.textContent = 'Edit';
    editBtn.onclick = () => {
      editingToolId = tool.id;
      customToolName.value = tool.name;
      customToolDesc.value = tool.description;
      customToolUrlPattern.value = tool.urlPattern;
      customToolActionType.value = tool.actionType;
      customToolSelector.value = tool.actionConfig?.selector || '';
      customToolValue.value =
        tool.actionConfig?.value || tool.actionConfig?.mockValue || tool.actionConfig?.attribute || '';
      customToolInputSchema.value = JSON.stringify(tool.inputSchema || { type: 'object', properties: {} }, null, 2);
      customToolOutputSchema.value = tool.outputSchema ? JSON.stringify(tool.outputSchema, null, 2) : '';
      customToolReadOnly.checked = Boolean(tool.readOnlyHint);
      updateCustomActionFields();
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'secondary mini-btn danger-btn';
    delBtn.textContent = 'Delete';
    delBtn.onclick = async () => {
      customTools = customTools.filter((t) => t.id !== tool.id);
      await persistCustomTools();
    };

    actions.appendChild(editBtn);
    actions.appendChild(delBtn);

    item.appendChild(toggle);
    item.appendChild(info);
    item.appendChild(actions);
    customToolsList.appendChild(item);
  }
}

// Initialize Gemini Live (optional desktop mic)
initGeminiLive({
  micBtn,
  apiKeyBtn,
  getTools: () => currentTools,
  getConfig: () => ({
    systemInstruction: [
      'You are an assistant embedded in a browser tab.',
      'Use the provided tools to query page content or control the page when you need it.',
    ],
    tools: [
      {
        functionDeclarations: currentTools.map(
          ({ frameId = 0, name, description, inputSchema, outputSchema }) => ({
            name: `_${frameId}_${name}`,
            description,
            parametersJsonSchema: inputSchema,
            responseJsonSchema: outputSchema,
          }),
        ),
      },
    ],
  }),
  executeTool,
  logPrompt,
  addToTrace: () => {},
});

function logPrompt(text) {
  promptResults.textContent += `${text}\n`;
  promptResults.scrollTop = promptResults.scrollHeight;
}

function generateTemplateFromSchema(schema) {
  if (!schema || typeof schema !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) return schema.const;
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return generateTemplateFromSchema(schema.oneOf[0]);
  }
  if (Object.prototype.hasOwnProperty.call(schema, 'default')) return schema.default;
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0];

  switch (schema.type) {
    case 'object': {
      const obj = {};
      if (schema.properties) {
        Object.keys(schema.properties).forEach((key) => {
          obj[key] = generateTemplateFromSchema(schema.properties[key]);
        });
      }
      return obj;
    }
    case 'array':
      return schema.items ? [generateTemplateFromSchema(schema.items)] : [];
    case 'string':
      if (schema.enum && schema.enum.length > 0) return schema.enum[0];
      if (schema.format === 'date') return new Date().toISOString().substring(0, 10);
      if (schema.format === 'tel') return '123-456-7890';
      if (schema.format === 'email') return 'user@example.com';
      return 'example_string';
    case 'number':
    case 'integer':
      return schema.minimum !== undefined ? schema.minimum : 0;
    case 'boolean':
      return false;
    case 'null':
      return null;
    default:
      return {};
  }
}

document.querySelectorAll('.collapsible-header').forEach((header) => {
  header.addEventListener('click', () => {
    header.classList.toggle('collapsed');
    const content = header.nextElementSibling;
    if (content?.classList.contains('section-content')) {
      content.classList.toggle('is-hidden');
    }
  });
});

await initState();
