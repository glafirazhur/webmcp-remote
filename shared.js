/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export const MODEL_LIST = [
  'gemini-3.5-flash',
  'gemini-3-flash-preview',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash',
];

export const STORAGE_KEYS = {
  SETTINGS: 'webmcpSettings',
  CUSTOM_TOOLS: 'webmcpCustomTools',
};

export const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'gemini-3.5-flash',
  fallbackModels: ['gemini-3-flash-preview', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
  fastWebMcpMode: true,
  forceToolCall: true,
  singleCommandMode: true,
  backupMatcherEnabled: true,
  suggestUserPrompt: true,
  autoVideoTools: true,
  remoteEnabled: false,
  remoteAppUrl: 'https://glafirazhur.github.io/webmcp-remote/remote/',
  remoteRoomId: '',
  remoteToken: '',
};

export const TOOL_PRESETS = {
  click_button: {
    name: 'click_button',
    description: 'Clicks a matching button or interactive element on the page',
    urlPattern: '*://*/*',
    actionType: 'click_element',
    readOnlyHint: false,
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the element to click' },
      },
      required: ['selector'],
    },
    actionConfig: {
      selector: '{{selector}}',
    },
  },
  read_element: {
    name: 'read_element_text',
    description: 'Reads the visible text of a matching element on the page',
    urlPattern: '*://*/*',
    actionType: 'read_text',
    readOnlyHint: true,
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the element to read' },
      },
      required: ['selector'],
    },
    actionConfig: {
      selector: '{{selector}}',
    },
  },
  fill_input: {
    name: 'fill_input_field',
    description: 'Sets the value of an input or textarea element on the page',
    urlPattern: '*://*/*',
    actionType: 'fill_input',
    readOnlyHint: false,
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the input field' },
        value: { type: 'string', description: 'Text value to enter' },
      },
      required: ['selector', 'value'],
    },
    actionConfig: {
      selector: '{{selector}}',
      value: '{{value}}',
    },
  },
  mock_json: {
    name: 'echo_mock_tool',
    description: 'Returns a mock JSON payload for testing WebMCP tool discovery and schemas',
    urlPattern: '*://*/*',
    actionType: 'mock_response',
    readOnlyHint: true,
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Message to echo back' },
      },
      required: ['message'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        echo: { type: 'string' },
      },
      required: ['ok', 'echo'],
    },
    actionConfig: {
      mockValue: '{"ok": true, "echo": "{{message}}"}',
    },
  },
};

export function generateRandomToken(byteLength = 12) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function matchesUrlPattern(url, pattern) {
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

export function validateAgainstSchema(value, schema, path = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') {
    return { valid: true, errors };
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    if (value !== schema.const) {
      errors.push(`${path}: expected constant ${JSON.stringify(schema.const)}`);
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.includes(value)) {
      errors.push(`${path}: expected one of ${JSON.stringify(schema.enum)}`);
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const anyValid = schema.oneOf.some((sub) => validateAgainstSchema(value, sub, path).valid);
    if (!anyValid) {
      errors.push(`${path}: value did not match any oneOf branch`);
    }
    return { valid: errors.length === 0, errors };
  }

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matchesType = types.some((t) => checkJsonType(value, t));
    if (!matchesType) {
      errors.push(`${path}: expected type ${types.join('|')}, got ${describeType(value)}`);
      return { valid: false, errors };
    }
  }

  if (schema.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, req) || value[req] === undefined) {
          errors.push(`${path}.${req}: missing required property`);
        }
      }
    }
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined) {
          const sub = validateAgainstSchema(value[key], propSchema, `${path}.${key}`);
          errors.push(...sub.errors);
        }
      }
    }
  }

  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    value.forEach((item, idx) => {
      const sub = validateAgainstSchema(item, schema.items, `${path}[${idx}]`);
      errors.push(...sub.errors);
    });
  }

  if ((schema.type === 'number' || schema.type === 'integer') && typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: must be <= ${schema.maximum}`);
    }
  }

  if (schema.type === 'string' && typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: length must be >= ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: length must be <= ${schema.maxLength}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

function checkJsonType(value, type) {
  switch (type) {
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    default:
      return true;
  }
}

function describeType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * 4B backup matcher: translates common spoken/typed commands into a real
 * registered WebMCP tool + args when all free AI models fail.
 */
export function matchBackupToolCall(text, tools) {
  if (!text || !Array.isArray(tools) || tools.length === 0) return null;
  const normalized = text.trim().toLowerCase();
  if (!normalized) return null;

  const findTool = (name) => tools.find((t) => t.name === name);

  // 1. Exit fullscreen
  if (/\b(exit|leave|close)\s+full\s*screen\b/.test(normalized)) {
    const tool = findTool('video_exit_fullscreen');
    if (tool) return { tool, inputArgs: {}, reason: 'matched exit fullscreen' };
  }

  // 2. Playback state / timestamp query
  if (/\b(status|state|timestamp|where am i|what('?s| is) playing|how long)\b/.test(normalized)) {
    const tool = findTool('video_get_state');
    if (tool) return { tool, inputArgs: {}, reason: 'matched playback state' };
  }

  // 3. Play / Pause / Toggle
  if (/\b(toggle|play\s*\/?\s*pause)\b/.test(normalized)) {
    const tool = findTool('video_play_pause');
    if (tool) return { tool, inputArgs: { action: 'toggle' }, reason: 'matched toggle playback' };
  }
  if (/\b(pause|stop(\s+the)?(\s+video)?|hold on)\b/.test(normalized)) {
    const tool = findTool('video_play_pause');
    if (tool) return { tool, inputArgs: { action: 'pause' }, reason: 'matched pause' };
  }
  if (/\b(play|resume|unpause|continue|start(\s+the)?(\s+video)?)\b/.test(normalized)) {
    const tool = findTool('video_play_pause');
    if (tool) return { tool, inputArgs: { action: 'play' }, reason: 'matched play' };
  }

  // 4. Mute / Unmute / Volume
  if (/\bunmute\b|\bsound on\b/.test(normalized)) {
    const tool = findTool('video_audio');
    if (tool) return { tool, inputArgs: { muted: false }, reason: 'matched unmute' };
  }
  if (/\bmute\b|\bsilence\b/.test(normalized)) {
    const tool = findTool('video_audio');
    if (tool) return { tool, inputArgs: { muted: true }, reason: 'matched mute' };
  }
  const volumeMatch = normalized.match(/\bvolume(?:\s+to)?\s+(\d{1,3})\s*%?/);
  if (volumeMatch) {
    const tool = findTool('video_audio');
    if (tool) {
      const pct = Math.max(0, Math.min(100, Number(volumeMatch[1])));
      return { tool, inputArgs: { volume: Number((pct / 100).toFixed(2)), muted: false }, reason: 'matched volume level' };
    }
  }
  if (/\b(louder|volume up|turn up)\b/.test(normalized)) {
    const tool = findTool('video_audio');
    if (tool) return { tool, inputArgs: { deltaVolume: 0.15, muted: false }, reason: 'matched volume up' };
  }
  if (/\b(quieter|softer|volume down|turn down)\b/.test(normalized)) {
    const tool = findTool('video_audio');
    if (tool) return { tool, inputArgs: { deltaVolume: -0.15 }, reason: 'matched volume down' };
  }

  // 5. Playback speed
  const speedMatch = normalized.match(/(?:speed(?:\s+to)?\s*|at\s+)?(\d+(?:\.\d+)?)\s*x\b|\bspeed(?:\s+to)?\s+(\d+(?:\.\d+)?)\b/);
  if (speedMatch) {
    const tool = findTool('video_speed');
    if (tool) {
      const rate = Math.max(0.25, Math.min(4, Number(speedMatch[1] || speedMatch[2])));
      return { tool, inputArgs: { playbackRate: rate }, reason: 'matched playback speed' };
    }
  }
  if (/\bnormal speed\b/.test(normalized)) {
    const tool = findTool('video_speed');
    if (tool) return { tool, inputArgs: { playbackRate: 1 }, reason: 'matched normal speed' };
  }

  // 6. Seek relative or timestamp (e.g., "skip 30 seconds", "back 15s", "jump to 1:30")
  const jumpMatch = normalized.match(/\b(?:jump|go|seek)\s+(?:to\s+)?(\d+):(\d{2})(?::(\d{2}))?\b/);
  if (jumpMatch) {
    const tool = findTool('video_seek');
    if (tool) {
      const parts = jumpMatch.slice(1).filter(Boolean).map(Number);
      const seconds = parts.length === 3
        ? parts[0] * 3600 + parts[1] * 60 + parts[2]
        : parts[0] * 60 + parts[1];
      return { tool, inputArgs: { timestampSeconds: seconds }, reason: 'matched jump timestamp' };
    }
  }

  const seekRelMatch = normalized.match(
    /\b(skip|forward|ahead|fast\s*forward|back|rewind|backward)\b.*?\b(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)?\b/,
  );
  if (seekRelMatch) {
    const tool = findTool('video_seek');
    if (tool) {
      const dir = /back|rewind|backward/.test(seekRelMatch[1]) ? -1 : 1;
      const amount = Number(seekRelMatch[2]);
      const unit = seekRelMatch[3] || 's';
      const mult = /^h/.test(unit) ? 3600 : /^m/.test(unit) ? 60 : 1;
      return { tool, inputArgs: { offsetSeconds: dir * amount * mult }, reason: 'matched relative seek' };
    }
  }
  if (/\b(skip|forward|ahead)\b/.test(normalized)) {
    const tool = findTool('video_seek');
    if (tool) return { tool, inputArgs: { offsetSeconds: 15 }, reason: 'matched default skip forward' };
  }
  if (/\b(back|rewind)\b/.test(normalized)) {
    const tool = findTool('video_seek');
    if (tool) return { tool, inputArgs: { offsetSeconds: -15 }, reason: 'matched default rewind' };
  }

  // 7. Generic exact no-arg custom tool trigger: "run <tool_name>" or "<tool_name>"
  for (const tool of tools) {
    const cleanName = tool.name.toLowerCase().replace(/_/g, ' ');
    if (normalized === tool.name.toLowerCase() || normalized === cleanName || normalized === `run ${cleanName}`) {
      const req = tool.inputSchema?.required;
      if (!Array.isArray(req) || req.length === 0) {
        return { tool, inputArgs: {}, reason: `matched tool "${tool.name}"` };
      }
    }
  }

  return null;
}
