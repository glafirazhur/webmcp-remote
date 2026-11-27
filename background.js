/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getAllFrameOrigins } from './utils.js';
import { DEFAULT_SETTINGS, STORAGE_KEYS, generateRandomToken } from './shared.js';
import { runPromptPipeline } from './ai-runner.js';

// Allows users to open the side panel by clicking the action icon.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

const toolsByTab = new Map(); // tabId -> { tools, url, title }
const chatByTab = new Map();
let trace = [];
let lastWebTabId = null;
let remoteStatus = { status: 'disconnected', error: '', roomId: '' };

async function getSettings() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  const merged = { ...DEFAULT_SETTINGS, ...(stored[STORAGE_KEYS.SETTINGS] || {}) };
  let mutated = false;
  if (!merged.remoteRoomId) {
    merged.remoteRoomId = generateRandomToken(6);
    mutated = true;
  }
  if (!merged.remoteToken) {
    merged.remoteToken = generateRandomToken(16);
    mutated = true;
  }
  if (mutated) {
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: merged });
  }
  return merged;
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: next });
  await syncOffscreenRemote(next);
  return next;
}

async function ensureOffscreenDocument() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['WEB_RTC', 'USER_MEDIA'],
    justification: 'Host WebRTC phone remote bridge and optional audio capture',
  });
}

async function sendOffscreenWithRetry(payload, maxAttempts = 10) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      return await chrome.runtime.sendMessage({ target: 'offscreen', ...payload });
    } catch (err) {
      if (i === maxAttempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

async function syncOffscreenRemote(settingsOverride = null) {
  try {
    const settings = settingsOverride || (await getSettings());
    if (settings.remoteEnabled) {
      await ensureOffscreenDocument();
      await sendOffscreenWithRetry({
        type: 'start-remote',
        roomId: settings.remoteRoomId,
        token: settings.remoteToken,
      });
    } else if (await chrome.offscreen.hasDocument()) {
      await sendOffscreenWithRetry({ type: 'stop-remote' }, 2).catch(() => {});
      remoteStatus = { status: 'disconnected', error: '', roomId: settings.remoteRoomId };
    }
  } catch (err) {
    console.warn('[WebMCP] syncOffscreenRemote error:', err?.message || err);
  }
}

// Keep persistent port from offscreen document alive.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'offscreen-bridge') {
    port.onDisconnect.addListener(() => {});
  }
});

// Inject content script in all tabs on install and auto-start remote bridge if enabled.
chrome.runtime.onInstalled.addListener(async () => {
  const tabs = await chrome.tabs.query({});
  tabs.forEach(({ id: tabId }) => {
    chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        files: ['content.js'],
      })
      .catch(() => {});
  });
  await syncOffscreenRemote();
});

chrome.runtime.onStartup.addListener(async () => {
  await syncOffscreenRemote();
});

// Ensure remote bridge starts if service worker wakes up while enabled.
syncOffscreenRemote();

function isWebUrl(url) {
  return Boolean(url && !url.startsWith('chrome-extension://') && !url.startsWith('chrome://'));
}

// Update badge text with the number of tools per tab.
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (isWebUrl(tab?.url)) lastWebTabId = tabId;
  } catch {}
  updateBadge(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (isWebUrl(tab?.url) && tab.active) lastWebTabId = tabId;
  if (changeInfo.status === 'complete' || changeInfo.url) {
    updateBadge(tabId);
  }
});

chrome.webNavigation.onCompleted.addListener(({ tabId, frameId }) => {
  if (frameId === 0) updateBadge(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  toolsByTab.delete(tabId);
  chatByTab.delete(tabId);
  if (lastWebTabId === tabId) lastWebTabId = null;
});

async function resolveTargetTabId(explicitTabId = null) {
  if (explicitTabId != null) return explicitTabId;
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (activeTab && isWebUrl(activeTab.url)) {
    lastWebTabId = activeTab.id;
    return activeTab.id;
  }
  if (lastWebTabId != null) {
    try {
      const tab = await chrome.tabs.get(lastWebTabId);
      if (tab) return tab.id;
    } catch {
      lastWebTabId = null;
    }
  }
  const allTabs = await chrome.tabs.query({ lastFocusedWindow: true });
  const webTab = allTabs.find((t) => isWebUrl(t.url));
  return webTab?.id ?? activeTab?.id ?? null;
}

async function refreshToolsForTab(tabId) {
  if (tabId == null) return [];
  const fromOrigins = await getAllFrameOrigins(tabId).catch(() => []);
  await chrome.tabs.sendMessage(tabId, { action: 'LIST_TOOLS', fromOrigins }, { frameId: 0 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
  return toolsByTab.get(tabId)?.tools || [];
}

async function updateBadge(tabId) {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id !== tabId) return;
  chrome.action.setBadgeText({ text: '', tabId });
  chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
  const fromOrigins = await getAllFrameOrigins(tab.id).catch(() => []);
  const message = { action: 'LIST_TOOLS', fromOrigins };
  chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(({ message: errMsg }) => {
    chrome.runtime.sendMessage({ message: errMsg, tabId }).catch(() => {});
  });
}

async function pushStateToPhone(tabId) {
  const settings = await getSettings();
  if (!settings.remoteEnabled) return;
  if (!(await chrome.offscreen.hasDocument())) return;
  const state = await buildRemoteState(tabId);
  chrome.runtime
    .sendMessage({
      target: 'offscreen',
      type: 'push-to-phone',
      payload: { type: 'STATE_SYNC', ...state },
    })
    .catch(() => {});
}

async function buildRemoteState(explicitTabId = null) {
  const tabId = await resolveTargetTabId(explicitTabId);
  let tabInfo = { id: tabId, url: '', title: '' };
  if (tabId != null) {
    try {
      const tab = await chrome.tabs.get(tabId);
      tabInfo = { id: tab.id, url: tab.url || '', title: tab.title || '' };
    } catch {}
  }
  const entry = toolsByTab.get(tabId);
  return {
    tab: tabInfo,
    tools: entry?.tools || [],
    remoteStatus,
  };
}

function broadcastLog(text, source = 'system') {
  chrome.runtime.sendMessage({ target: 'sidebar', type: 'prompt-log', text, source }).catch(() => {});
  chrome.runtime
    .sendMessage({
      target: 'offscreen',
      type: 'push-to-phone',
      payload: { type: 'PROMPT_LOG', text, source },
    })
    .catch(() => {});
}

async function executeToolInTab(tabId, name, inputArgs, frameId = 0) {
  let toolsReady;
  const toolsPromise = new Promise((resolve) => {
    toolsReady = resolve;
  });

  let targetTabId = tabId;
  let contentScriptReadyResolve;
  const contentScriptReadyPromise = new Promise((r) => {
    contentScriptReadyResolve = r;
  });

  const listener = (msg, sender) => {
    if (msg.type === 'contentScriptReady' && sender.tab) {
      if (sender.tab.id === tabId || sender.tab.openerTabId === tabId) {
        targetTabId = sender.tab.id;
        contentScriptReadyResolve();
      }
    }
    if (msg.tools && sender.tab?.id === targetTabId) {
      toolsReady();
    }
  };
  chrome.runtime.onMessage.addListener(listener);

  try {
    try {
      const result = await chrome.tabs.sendMessage(
        tabId,
        { action: 'EXECUTE_TOOL', name, inputArgs },
        { frameId },
      );
      if (result !== null) return result;
    } catch (error) {
      if (!/message channel (is )?closed/.test(error.message)) throw error;
    }

    await Promise.race([contentScriptReadyPromise, new Promise((r) => setTimeout(r, 2000))]);
    await Promise.race([toolsPromise, new Promise((r) => setTimeout(r, 2000))]);
    await waitForPageLoad(targetTabId);

    return await chrome.tabs.sendMessage(
      targetTabId,
      { action: 'GET_CROSS_DOCUMENT_SCRIPT_TOOL_RESULT' },
      { frameId: targetTabId === tabId ? frameId : 0 },
    );
  } finally {
    chrome.runtime.onMessage.removeListener(listener);
  }
}

function waitForPageLoad(tabId) {
  return new Promise((resolve) => {
    let timeoutId;
    const done = () => {
      clearTimeout(timeoutId);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') done();
    };

    timeoutId = setTimeout(done, 5000);
    chrome.tabs.onUpdated.addListener(listener);

    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab.status === 'complete') done();
      })
      .catch(done);
  });
}

async function handlePrompt({ tabId: explicitTabId, text, source = 'sidebar', fastMode, singleCommand }) {
  const tabId = await resolveTargetTabId(explicitTabId);
  if (tabId == null) {
    return { ok: false, error: 'No active browser tab found.' };
  }

  let entry = toolsByTab.get(tabId);
  if (!entry || !entry.tools || entry.tools.length === 0) {
    await refreshToolsForTab(tabId);
    entry = toolsByTab.get(tabId);
  }

  const baseSettings = await getSettings();
  const settings = {
    ...baseSettings,
    ...(typeof fastMode === 'boolean' ? { fastWebMcpMode: fastMode } : {}),
    ...(typeof singleCommand === 'boolean' ? { singleCommandMode: singleCommand } : {}),
  };

  const result = await runPromptPipeline({
    tabId,
    message: text,
    tools: entry?.tools || [],
    settings,
    executeTool: executeToolInTab,
    refreshTools: () => refreshToolsForTab(tabId),
    chatSession: settings.singleCommandMode ? null : chatByTab.get(tabId) || null,
    onLog: (line) => broadcastLog(line, source),
    onTrace: (item) => trace.push(item),
  });

  if (result.chat) {
    chatByTab.set(tabId, result.chat);
  }
  return {
    ok: result.ok,
    via: result.via || null,
    model: result.model || null,
    toolCalls: result.toolCalls || [],
    resultText: result.resultText || '',
    notice: result.notice || '',
    error: result.error || '',
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const { action, tools, url, target, type } = message || {};
  const { tab, frameId } = sender || {};

  if (action === 'INJECT_GET_FRAME_ID') {
    chrome.scripting
      .executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: getFrameId,
      })
      .catch(() => {})
      .finally(sendResponse);
    return true;
  }

  if (action === 'GET_FRAME_ID') {
    sendResponse(frameId);
    return;
  }

  if (tools !== undefined && tab) {
    const text = tools.length ? `${tools.length}` : '';
    chrome.action.setBadgeText({ text, tabId: tab.id });
    toolsByTab.set(tab.id, { tools, url: url || tab.url || '', title: tab.title || '' });
    if (isWebUrl(tab.url)) lastWebTabId = tab.id;
    pushStateToPhone(tab.id);
    return;
  }

  if (target !== 'background') return;

  (async () => {
    if (type === 'remote-status') {
      remoteStatus = {
        status: message.status || 'disconnected',
        error: message.error || '',
        roomId: message.roomId || '',
      };
      chrome.runtime
        .sendMessage({ target: 'sidebar', type: 'remote-status', ...remoteStatus })
        .catch(() => {});
      return { ok: true };
    }

    if (type === 'remote-get-state') {
      return await buildRemoteState();
    }

    if (type === 'remote-prompt') {
      return await handlePrompt({
        text: message.text,
        source: 'phone',
        fastMode: message.fastMode,
        singleCommand: message.singleCommand,
      });
    }

    if (type === 'remote-execute-tool') {
      const tabId = await resolveTargetTabId();
      if (tabId == null) return { ok: false, error: 'No active browser tab found.' };
      try {
        const result = await executeToolInTab(tabId, message.name, message.inputArgs || {}, message.frameId ?? 0);
        broadcastLog(`Phone direct tool "${message.name}" result: ${typeof result === 'string' ? result : JSON.stringify(result)}`, 'phone');
        return { ok: true, name: message.name, result };
      } catch (err) {
        return { ok: false, name: message.name, error: err?.message || String(err) };
      }
    }

    if (type === 'sidebar-get-state') {
      const settings = await getSettings();
      if (settings.remoteEnabled && (await chrome.offscreen.hasDocument())) {
        try {
          const s = await sendOffscreenWithRetry({ type: 'get-remote-status' }, 2);
          if (s?.status) remoteStatus = s;
        } catch {}
      }
      return { settings, remoteStatus, trace };
    }

    if (type === 'sidebar-update-settings') {
      const settings = await saveSettings(message.patch || {});
      return { settings, remoteStatus };
    }

    if (type === 'sidebar-regenerate-pairing') {
      const settings = await saveSettings({
        remoteRoomId: generateRandomToken(6),
        remoteToken: generateRandomToken(16),
      });
      return { settings, remoteStatus };
    }

    if (type === 'sidebar-run-prompt') {
      return await handlePrompt({
        tabId: message.tabId,
        text: message.text,
        source: 'sidebar',
      });
    }

    if (type === 'sidebar-execute-tool') {
      const tabId = await resolveTargetTabId(message.tabId);
      const result = await executeToolInTab(tabId, message.name, message.inputArgs || {}, message.frameId ?? 0);
      return { ok: true, result };
    }

    if (type === 'sidebar-reset-chat') {
      const tabId = await resolveTargetTabId(message.tabId);
      if (tabId != null) chatByTab.delete(tabId);
      trace = [];
      return { ok: true };
    }

    if (type === 'sidebar-get-trace') {
      return { trace };
    }
  })()
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));

  return true;
});

// Listen for frameId requests from a window and sends it back.
function getFrameId() {
  if (window.webmcpFrameIdListenerInstalled) return;
  window.webmcpFrameIdListenerInstalled = true;
  window.addEventListener('message', async ({ data, source, origin }) => {
    if (data.action !== 'GET_FRAME_ID') return;
    for (let i = 0; i < 10; i++) {
      const frameId = await chrome.runtime.sendMessage({ action: 'GET_FRAME_ID' });
      if (frameId != null) {
        return source.postMessage({ action: 'GET_FRAME_ID_RESPONSE', frameId }, origin);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    console.debug('[WebMCP] failed to get frameId after 10 attempts');
  });
}
