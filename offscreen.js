/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { RemotePeerBridge } from './remote-bridge.js';

let ctx;
let stream;
let worklet;

// Persistent port keeps background service worker synchronized with offscreen WebRTC state.
let bgPort = null;
function ensurePort() {
  if (bgPort) return bgPort;
  try {
    bgPort = chrome.runtime.connect({ name: 'offscreen-bridge' });
    bgPort.onDisconnect.addListener(() => {
      bgPort = null;
      setTimeout(ensurePort, 1000);
    });
  } catch {
    bgPort = null;
  }
  return bgPort;
}
ensurePort();

const remoteBridge = new RemotePeerBridge({
  onStatus: (statusInfo) => {
    chrome.runtime
      .sendMessage({
        target: 'background',
        type: 'remote-status',
        ...statusInfo,
      })
      .catch(() => {});
  },
  onAuthenticated: () => {
    chrome.runtime
      .sendMessage({
        target: 'background',
        type: 'remote-get-state',
      })
      .then((state) => {
        if (state) remoteBridge.sendToPhone({ type: 'STATE_SYNC', ...state });
      })
      .catch(() => {});
  },
  onCommand: async (cmd) => {
    try {
      if (cmd.type === 'PROMPT') {
        const result = await chrome.runtime.sendMessage({
          target: 'background',
          type: 'remote-prompt',
          id: cmd.id,
          text: cmd.text,
          fastMode: cmd.fastMode,
          singleCommand: cmd.singleCommand,
        });
        remoteBridge.sendToPhone({ type: 'PROMPT_DONE', id: cmd.id, ...result });
      } else if (cmd.type === 'EXECUTE_TOOL') {
        const result = await chrome.runtime.sendMessage({
          target: 'background',
          type: 'remote-execute-tool',
          id: cmd.id,
          name: cmd.name,
          inputArgs: cmd.inputArgs || {},
          frameId: cmd.frameId ?? 0,
        });
        remoteBridge.sendToPhone({ type: 'TOOL_RESULT', id: cmd.id, ...result });
      } else if (cmd.type === 'GET_STATE') {
        const state = await chrome.runtime.sendMessage({
          target: 'background',
          type: 'remote-get-state',
        });
        if (state) remoteBridge.sendToPhone({ type: 'STATE_SYNC', ...state });
      }
    } catch (err) {
      remoteBridge.sendToPhone({
        type: 'ERROR',
        id: cmd.id,
        error: err?.message || String(err),
      });
    }
  },
});

chrome.runtime.onMessage.addListener((message, _, sendResponse) => {
  if (message.target !== 'offscreen') return;

  if (message.type === 'start-mic') {
    startMic();
    sendResponse({ ok: true });
    return;
  }
  if (message.type === 'stop-mic') {
    stopMic();
    sendResponse({ ok: true });
    return;
  }
  if (message.type === 'start-remote') {
    remoteBridge.start({ roomId: message.roomId, token: message.token });
    sendResponse({ ok: true, status: remoteBridge.status });
    return;
  }
  if (message.type === 'stop-remote') {
    remoteBridge.stop();
    sendResponse({ ok: true });
    return;
  }
  if (message.type === 'get-remote-status') {
    sendResponse({ status: remoteBridge.status, roomId: remoteBridge.roomId });
    return;
  }
  if (message.type === 'push-to-phone') {
    remoteBridge.sendToPhone(message.payload);
    sendResponse({ ok: true });
    return;
  }
});

async function startMic() {
  if (ctx) return;

  try {
    ctx = new AudioContext({ sampleRate: 16000 });
    await ctx.resume();

    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    await ctx.audioWorklet.addModule(chrome.runtime.getURL('audio-processor.js'));

    const source = ctx.createMediaStreamSource(stream);
    worklet = new AudioWorkletNode(ctx, 'audio-processor');
    source.connect(worklet);

    worklet.port.onmessage = (event) => {
      if (event.data.type === 'audio') {
        const float32Data = event.data.data;
        const int16Data = new Int16Array(float32Data.length);
        for (let i = 0; i < float32Data.length; i++) {
          const s = Math.max(-1, Math.min(1, float32Data[i]));
          int16Data[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        // Encode Int16 directly to Base64 to avoid transferring 4096-element JS arrays across IPC
        const uint8 = new Uint8Array(int16Data.buffer);
        let binary = '';
        for (let i = 0; i < uint8.length; i++) binary += String.fromCharCode(uint8[i]);
        const base64 = btoa(binary);

        chrome.runtime.sendMessage({
          type: 'audio-data',
          data: base64,
        });
      }
    };
  } catch (err) {
    console.error('Offscreen mic start failed:', err);
    chrome.runtime.sendMessage({ type: 'mic-error', error: err.message });
  }
}

function stopMic() {
  if (worklet) {
    worklet.port.onmessage = null;
    worklet.disconnect();
    worklet = null;
  }
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  if (ctx) {
    ctx.close();
    ctx = null;
  }
}
