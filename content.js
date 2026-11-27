/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

(() => {
if (window.__webmcpContentScriptLoaded) return;
window.__webmcpContentScriptLoaded = true;

console.debug(`[WebMCP] Content script injected in ${location.href}`);

const STORAGE_SETTINGS_KEY = 'webmcpSettings';
const STORAGE_CUSTOM_TOOLS_KEY = 'webmcpCustomTools';

let lastFromOrigins = [location.origin].filter((o) => o && o !== 'null');
const registeredExtensionTools = new Map(); // name -> { controller, signature }
const toolExecuteHandlers = new Map(); // name -> async (args, ctx) => result
let syncInFlight = Promise.resolve();

chrome.runtime.onMessage.addListener((message, _, reply) => {
  const { action, name, inputArgs, fromOrigins } = message;
  try {
    if (!document.modelContext) {
      throw new Error('Error: You must run Chrome with the "WebMCP for testing" flag enabled.');
    }
    if (action == 'LIST_TOOLS') {
      if (Array.isArray(fromOrigins) && fromOrigins.length > 0) {
        lastFromOrigins = fromOrigins;
      }
      debouncedListTools(lastFromOrigins);
      document.modelContext.ontoolchange = () => debouncedListTools(lastFromOrigins);
    }
    if (action == 'SYNC_EXTENSION_TOOLS') {
      syncExtensionTools().then(() => reply({ ok: true })).catch((e) => reply({ ok: false, error: e.message }));
      return true;
    }
    if (action == 'EXECUTE_TOOL') {
      console.debug(`[WebMCP] Execute tool "${name}" with ${JSON.stringify(inputArgs)} in ${location.href}`);
      let targetFrame, loadPromise;
      // Check if this tool is associated with a form target
      const formTarget = document.querySelector(`form[toolname="${name}"]`)?.target;
      if (formTarget) {
        // May be null, e.g. for target="_blank"; the result then lives in a
        // new tab and the sidebar retrieves it from there.
        targetFrame = document.querySelector(`[name=${formTarget}]`);
      }
      if (targetFrame) {
        loadPromise = new Promise((resolve) => {
          targetFrame.addEventListener('load', resolve, { once: true });
        });
      }
      // Execute the experimental tool
      document.modelContext
        .getTools()
        .then((tools) => {
          const tool = tools.find((t) => t.name === name && toolSource(t) === window);
          if (!tool) {
            throw new Error(`Tool "${name}" not found in frame ${location.href}`);
          }
          return document.modelContext.executeTool(tool, inputArgs);
        })
        .then(async (result) => {
          // If result is null and we have a target frame, wait for the frame to reload.
          if (result === null && targetFrame) {
            console.debug(`[WebMCP] Waiting for form target ${targetFrame} to load`);
            await loadPromise;
            console.debug('[WebMCP] Get cross document script tool result');
            result = targetFrame.contentWindow.document.querySelector(
              'script[type="application/ld+json"]',
            )?.textContent;
          }
          reply(result);
        })
        .catch(({ message }) => reply(JSON.stringify(message)));
      return true;
    }
    if (action == 'GET_CROSS_DOCUMENT_SCRIPT_TOOL_RESULT') {
      console.debug(`[WebMCP] Get cross document script tool result in ${location.href}`);
      reply(document.querySelector('script[type="application/ld+json"]')?.textContent);
    }
  } catch ({ message }) {
    chrome.runtime.sendMessage({ message }).catch(() => {});
  }
});

let timeout;
function debouncedListTools(fromOrigins) {
  clearTimeout(timeout);
  timeout = setTimeout(() => listTools(fromOrigins), 100);
}

async function listTools(fromOrigins) {
  if (!document.modelContext) return;
  let tools = [];
  for (const tool of await document.modelContext.getTools({ fromOrigins })) {
    const source = toolSource(tool);
    const frameId = source == window ? 0 : await getFrameId(source);
    tools.push({
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema ?? registeredExtensionTools.get(tool.name)?.outputSchema ?? undefined,
      annotations: Object.keys(tool.annotations || {})
        .filter((k) => tool.annotations[k])
        .join(', '),
      name: tool.name,
      frameId,
      injectedByExtension: registeredExtensionTools.has(tool.name),
    });
  }
  console.debug(`[WebMCP] Got ${tools.length} tools`, tools);
  chrome.runtime.sendMessage({ tools, url: location.href }).catch(() => {});
}

async function getFrameId(targetWindow) {
  await chrome.runtime.sendMessage({ action: 'INJECT_GET_FRAME_ID' });
  const promise = new Promise((resolve) => {
    let timeoutId;
    const listener = ({ source, data }) => {
      if (source == targetWindow && data.action === 'GET_FRAME_ID_RESPONSE') {
        window.removeEventListener('message', listener);
        clearTimeout(timeoutId);
        resolve(data.frameId);
      }
    };
    window.addEventListener('message', listener);
    timeoutId = setTimeout(() => {
      window.removeEventListener('message', listener);
      resolve(null);
    }, 2000);
  });
  targetWindow.postMessage({ action: 'GET_FRAME_ID' }, '*');
  return promise;
}

// TODO: Remove when Tool's `window` attribute is renamed to `source` in Chrome Stable.
const toolSource = (tool) => tool.source ?? tool.window;

// TODO: Remove when window.ontoolactivated and window.ontoolcancel are removed in Chrome Stable.
const targetFor = (type, listener, options) => {
  // TODO: Remove about:blank check when https://issues.chromium.org/536794096 is fixed.
  if (location.href === 'about:blank') return;
  (`on${type}` in (document.modelContext ?? {}) ? document.modelContext : window)
    .addEventListener(type, listener, options);
};

targetFor('toolactivated', ({ toolName }) => {
  console.debug(`[WebMCP] Tool "${toolName}" started execution.`);
});

targetFor('toolcancel', ({ toolName }) => {
  console.debug(`[WebMCP] Tool "${toolName}" execution is cancelled.`);
});

// ============================================================================
// Imperative WebMCP Tool Registration, Video Controls & Tier 3A DOM Runner
// ============================================================================

function matchesUrlPattern(url, pattern) {
  if (!pattern || pattern.trim() === '' || pattern.trim() === '*' || pattern.trim() === '*://*/*') {
    return true;
  }
  if (!url) return false;
  const trimmed = pattern.trim();
  const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  try {
    return new RegExp(`^${escaped}$`, 'i').test(url);
  } catch {
    return url.includes(trimmed);
  }
}

function querySelectorAllDeep(selector, root = document) {
  const results = [];
  if (!selector || !root?.querySelectorAll) return results;
  try {
    results.push(...root.querySelectorAll(selector));
  } catch {
    return results;
  }
  const all = root.querySelectorAll('*');
  for (const el of all) {
    if (el.shadowRoot) {
      results.push(...querySelectorAllDeep(selector, el.shadowRoot));
    }
  }
  return results;
}

function querySelectorDeep(selector, root = document) {
  return querySelectorAllDeep(selector, root)[0] || null;
}

function findBestVideo() {
  const videos = querySelectorAllDeep('video');
  if (videos.length === 0) return null;
  const fsEl = document.fullscreenElement;
  if (fsEl) {
    if (fsEl.tagName === 'VIDEO') return fsEl;
    const insideFs = querySelectorAllDeep('video', fsEl)[0];
    if (insideFs) return insideFs;
  }
  const playing = videos.find((v) => !v.paused && !v.ended && v.readyState > 0);
  if (playing) return playing;
  let best = videos[0];
  let bestArea = 0;
  for (const v of videos) {
    const rect = v.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (area > bestArea) {
      bestArea = area;
      best = v;
    }
  }
  return best;
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function buildBuiltinVideoTools() {
  return [
    {
      name: 'video_get_state',
      description: 'Gets the current video playback state (paused, time, duration, volume, muted, speed, fullscreen)',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      execute: async () => {
        const v = findBestVideo();
        if (!v) return JSON.stringify({ error: 'No <video> element found on this page' });
        return JSON.stringify({
          title: document.title,
          paused: v.paused,
          currentTime: Number(v.currentTime.toFixed(2)),
          currentTimeFormatted: formatTime(v.currentTime),
          duration: Number.isFinite(v.duration) ? Number(v.duration.toFixed(2)) : null,
          durationFormatted: Number.isFinite(v.duration) ? formatTime(v.duration) : null,
          playbackRate: v.playbackRate,
          volume: Number(v.volume.toFixed(2)),
          muted: v.muted,
          isFullscreen: Boolean(document.fullscreenElement),
        });
      },
    },
    {
      name: 'video_play_pause',
      description: 'Plays, pauses, or toggles playback of the active video on the page',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['play', 'pause', 'toggle'],
            description: 'Whether to play, pause, or toggle video playback',
          },
        },
        required: ['action'],
      },
      execute: async ({ action = 'toggle' } = {}) => {
        const v = findBestVideo();
        if (!v) return 'No <video> element found on this page.';
        const wantPlay = action === 'play' || (action === 'toggle' && v.paused);
        if (wantPlay) {
          try {
            await Promise.race([
              v.play(),
              new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Playback timed out (media not ready)')), 3000),
              ),
            ]);
            return `Playing at ${formatTime(v.currentTime)}`;
          } catch (err) {
            return `Could not start playback (${err.message}). Try interacting with the tab first or muting.`;
          }
        }
        v.pause();
        return `Paused at ${formatTime(v.currentTime)}`;
      },
    },
    {
      name: 'video_seek',
      description: 'Seeks the video forward or backward by offsetSeconds, or jumps to timestampSeconds',
      inputSchema: {
        type: 'object',
        properties: {
          offsetSeconds: {
            type: 'number',
            description: 'Relative seconds to seek (positive = forward, negative = backward)',
          },
          timestampSeconds: {
            type: 'number',
            minimum: 0,
            description: 'Absolute timestamp in seconds to jump to',
          },
        },
      },
      execute: async ({ offsetSeconds, timestampSeconds } = {}) => {
        const v = findBestVideo();
        if (!v) return 'No <video> element found on this page.';
        const max = Number.isFinite(v.duration) ? v.duration : Infinity;
        let target = v.currentTime;
        if (typeof timestampSeconds === 'number' && Number.isFinite(timestampSeconds)) {
          target = timestampSeconds;
        } else if (typeof offsetSeconds === 'number' && Number.isFinite(offsetSeconds)) {
          target = v.currentTime + offsetSeconds;
        }
        v.currentTime = Math.max(0, Math.min(max, target));
        return `Seeked to ${formatTime(v.currentTime)}`;
      },
    },
    {
      name: 'video_audio',
      description: 'Controls video audio volume (0 to 1), relative deltaVolume, or muted state',
      inputSchema: {
        type: 'object',
        properties: {
          volume: { type: 'number', minimum: 0, maximum: 1, description: 'Volume between 0.0 and 1.0' },
          deltaVolume: { type: 'number', description: 'Relative volume adjustment (e.g. 0.15 or -0.15)' },
          muted: { type: 'boolean', description: 'True to mute, false to unmute' },
        },
      },
      execute: async ({ volume, deltaVolume, muted } = {}) => {
        const v = findBestVideo();
        if (!v) return 'No <video> element found on this page.';
        if (typeof muted === 'boolean') v.muted = muted;
        if (typeof volume === 'number' && Number.isFinite(volume)) {
          v.volume = Math.max(0, Math.min(1, volume));
        } else if (typeof deltaVolume === 'number' && Number.isFinite(deltaVolume)) {
          v.volume = Math.max(0, Math.min(1, v.volume + deltaVolume));
        }
        return `Volume ${Math.round(v.volume * 100)}%${v.muted ? ' (muted)' : ''}`;
      },
    },
    {
      name: 'video_speed',
      description: 'Sets the video playback speed multiplier (e.g. 1, 1.25, 1.5, 2)',
      inputSchema: {
        type: 'object',
        properties: {
          playbackRate: {
            type: 'number',
            minimum: 0.25,
            maximum: 4,
            description: 'Playback speed between 0.25 and 4.0',
          },
        },
        required: ['playbackRate'],
      },
      execute: async ({ playbackRate = 1 } = {}) => {
        const v = findBestVideo();
        if (!v) return 'No <video> element found on this page.';
        const clamped = Math.max(0.25, Math.min(4, Number(playbackRate) || 1));
        v.playbackRate = clamped;
        return `Playback speed set to ${clamped}x`;
      },
    },
    {
      name: 'video_exit_fullscreen',
      description: 'Exits browser fullscreen mode if currently active',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => {
        if (!document.fullscreenElement) return 'Not in fullscreen mode.';
        await document.exitFullscreen();
        return 'Exited fullscreen mode.';
      },
    },
  ];
}

function interpolateTemplate(template, args) {
  if (typeof template !== 'string') return '';
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, key) => {
    const val = args?.[key];
    return val === undefined || val === null ? '' : String(val);
  });
}

function setElementValueReactSafe(el, value) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) {
    setter.call(el, value);
  } else {
    el.value = value;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

async function runDomStep(step, args) {
  const type = step.type;
  const selector = interpolateTemplate(step.selector || '', args);
  if (type === 'wait') {
    const ms = Math.min(10000, Math.max(0, Number(step.ms) || 200));
    await new Promise((r) => setTimeout(r, ms));
    return `waited ${ms}ms`;
  }
  if (type === 'click') {
    const el = querySelectorDeep(selector);
    if (!el) throw new Error(`Element not found for selector "${selector}"`);
    el.click();
    return `Clicked "${(el.innerText || el.getAttribute('aria-label') || selector).trim().slice(0, 80)}"`;
  }
  if (type === 'fill') {
    const el = querySelectorDeep(selector);
    if (!el) throw new Error(`Input not found for selector "${selector}"`);
    const val = interpolateTemplate(step.value ?? '', args);
    setElementValueReactSafe(el, val);
    return `Filled "${selector}"`;
  }
  if (type === 'read') {
    const el = querySelectorDeep(selector);
    if (!el) throw new Error(`Element not found for selector "${selector}"`);
    if (step.attribute) {
      return el.getAttribute(step.attribute) ?? '';
    }
    return (el.innerText ?? el.textContent ?? '').trim();
  }
  if (type === 'extract_list') {
    const els = querySelectorAllDeep(selector).slice(0, Number(step.limit) || 20);
    return els.map((el) => ({
      text: (el.innerText ?? el.textContent ?? '').trim(),
      href: el.getAttribute('href') || undefined,
    }));
  }
  throw new Error(`Unsupported DOM step type "${type}"`);
}

function buildCustomToolDefinition(tool) {
  const cfg = tool.actionConfig || {};
  const annotations = {};
  if (tool.readOnlyHint) annotations.readOnlyHint = true;

  const def = {
    name: tool.name,
    description: tool.description || tool.name,
    inputSchema: tool.inputSchema || { type: 'object', properties: {} },
    annotations,
    execute: async (args = {}) => {
      switch (tool.actionType) {
        case 'click_element':
          return await runDomStep({ type: 'click', selector: cfg.selector }, args);
        case 'read_text':
          return await runDomStep(
            { type: 'read', selector: cfg.selector, attribute: cfg.attribute },
            args,
          );
        case 'fill_input':
          return await runDomStep(
            { type: 'fill', selector: cfg.selector, value: cfg.value },
            args,
          );
        case 'extract_list': {
          const items = await runDomStep(
            { type: 'extract_list', selector: cfg.selector, limit: cfg.limit },
            args,
          );
          return JSON.stringify(items);
        }
        case 'multi_step_dom': {
          const outputs = [];
          for (const step of cfg.steps || []) {
            outputs.push(await runDomStep(step, args));
          }
          const last = outputs.at(-1);
          return typeof last === 'string' ? last : JSON.stringify(outputs);
        }
        case 'mock_response':
          return interpolateTemplate(cfg.mockValue ?? '{"ok": true}', args);
        default:
          throw new Error(`Unsupported custom actionType "${tool.actionType}"`);
      }
    },
  };
  if (tool.outputSchema) def.outputSchema = tool.outputSchema;
  return def;
}

async function registerExtensionTool(def) {
  if (!document.modelContext?.registerTool) return;
  const signature = JSON.stringify({
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    outputSchema: def.outputSchema || null,
    annotations: def.annotations || {},
  });

  toolExecuteHandlers.set(def.name, def.execute);
  const existing = registeredExtensionTools.get(def.name);
  if (existing && existing.signature === signature) {
    return; // Contract unchanged; handler updated in-place.
  }
  if (existing) {
    existing.controller.abort();
    registeredExtensionTools.delete(def.name);
  }

  const controller = new AbortController();
  const payload = {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema || { type: 'object', properties: {} },
    annotations: def.annotations || {},
    execute: (args, ctx) => {
      const fn = toolExecuteHandlers.get(def.name);
      if (!fn) throw new Error(`Handler missing for tool "${def.name}"`);
      return fn(args, ctx);
    },
  };
  if (def.outputSchema) {
    payload.outputSchema = def.outputSchema;
  }

  try {
    await document.modelContext.registerTool(payload, { signal: controller.signal });
    registeredExtensionTools.set(def.name, {
      controller,
      signature,
      outputSchema: def.outputSchema || null,
    });
  } catch (err) {
    console.debug(`[WebMCP] Failed to register extension tool "${def.name}":`, err.message);
  }
}

function unregisterExtensionTool(name) {
  const existing = registeredExtensionTools.get(name);
  if (existing) {
    existing.controller.abort();
    registeredExtensionTools.delete(name);
  }
  toolExecuteHandlers.delete(name);
}

function syncExtensionTools() {
  syncInFlight = syncInFlight
    .then(async () => {
      if (!document.modelContext || location.href === 'about:blank') return;
      if (!chrome.storage?.local) return;

      const data = await chrome.storage.local.get([STORAGE_SETTINGS_KEY, STORAGE_CUSTOM_TOOLS_KEY]);
      const settings = data[STORAGE_SETTINGS_KEY] || {};
      const customTools = Array.isArray(data[STORAGE_CUSTOM_TOOLS_KEY])
        ? data[STORAGE_CUSTOM_TOOLS_KEY]
        : [];

      const desiredDefs = [];
      if (settings.autoVideoTools !== false && findBestVideo()) {
        desiredDefs.push(...buildBuiltinVideoTools());
      }

      for (const tool of customTools) {
        if (tool.enabled !== false && tool.name && matchesUrlPattern(location.href, tool.urlPattern)) {
          desiredDefs.push(buildCustomToolDefinition(tool));
        }
      }

      const desiredNames = new Set(desiredDefs.map((d) => d.name));
      for (const existingName of [...registeredExtensionTools.keys()]) {
        if (!desiredNames.has(existingName)) {
          unregisterExtensionTool(existingName);
        }
      }
      for (const def of desiredDefs) {
        await registerExtensionTool(def);
      }

      if (window === window.top && !document.modelContext.ontoolchange) {
        document.modelContext.ontoolchange = () => debouncedListTools(lastFromOrigins);
      }
    })
    .catch((err) => {
      console.debug('[WebMCP] syncExtensionTools error:', err?.message || err);
    });
  return syncInFlight;
}

if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes[STORAGE_SETTINGS_KEY] || changes[STORAGE_CUSTOM_TOOLS_KEY])) {
      syncExtensionTools();
    }
  });
}

let videoMutationTimer;
function watchForVideos() {
  if (!document.documentElement || window.__webmcpVideoObserverInstalled) return;
  window.__webmcpVideoObserverInstalled = true;
  const observer = new MutationObserver(() => {
    clearTimeout(videoMutationTimer);
    videoMutationTimer = setTimeout(() => {
      const hasVideo = Boolean(findBestVideo());
      const hasVideoTool = registeredExtensionTools.has('video_get_state');
      if (hasVideo !== hasVideoTool) {
        syncExtensionTools();
      }
    }, 350);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    watchForVideos();
    syncExtensionTools();
  });
} else {
  watchForVideos();
  syncExtensionTools();
}

if (window === window.top) {
  chrome.runtime.sendMessage({ type: 'contentScriptReady' }).catch(() => {});
}
})();
