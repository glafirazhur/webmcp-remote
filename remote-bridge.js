/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Peer } from './js-peer.js';

export class RemotePeerBridge {
  constructor({ onStatus = () => {}, onCommand = () => {}, onAuthenticated = () => {} } = {}) {
    this.onStatus = onStatus;
    this.onCommand = onCommand;
    this.onAuthenticated = onAuthenticated;
    this.peer = null;
    this.activeConn = null;
    this.roomId = '';
    this.token = '';
    this.status = 'disconnected';
    this.destroyed = false;
    this.reconnectTimer = null;
  }

  start({ roomId, token }) {
    if (!roomId || !token) {
      this.stop();
      return;
    }
    if (this.peer && this.roomId === roomId && this.token === token && !this.peer.destroyed) {
      return;
    }

    this.stop();
    this.destroyed = false;
    this.roomId = roomId;
    this.token = token;
    this._setStatus('connecting');

    const peerId = `webmcp-${roomId}`;
    this.peer = new Peer(peerId, {
      debug: 1,
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
        ],
      },
    });

    this.peer.on('open', () => {
      if (this.destroyed) return;
      this._setStatus(this.activeConn?.open ? 'connected' : 'waiting');
    });

    this.peer.on('connection', (conn) => {
      if (this.destroyed) {
        conn.close();
        return;
      }
      this._handleIncomingConnection(conn);
    });

    this.peer.on('disconnected', () => {
      if (this.destroyed || !this.peer || this.peer.destroyed) return;
      this._setStatus(this.activeConn?.open ? 'connected' : 'reconnecting');
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => {
        if (!this.destroyed && this.peer && !this.peer.destroyed && this.peer.disconnected) {
          try {
            this.peer.reconnect();
          } catch {}
        }
      }, 2000);
    });

    this.peer.on('error', (err) => {
      if (this.destroyed) return;
      const msg = err?.message || String(err);
      console.warn('[WebMCP Remote] Peer error:', msg);
      if (err?.type === 'unavailable-id') {
        this._setStatus('error', 'Pairing room ID already in use; regenerate pairing code.');
      } else {
        this._setStatus(this.activeConn?.open ? 'connected' : 'error', msg);
      }
    });
  }

  _handleIncomingConnection(conn) {
    let authed = false;
    const authTimer = setTimeout(() => {
      if (!authed) {
        try {
          conn.send({ type: 'AUTH_ERROR', error: 'Authentication timeout' });
          conn.close();
        } catch {}
      }
    }, 5000);

    conn.on('data', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (!authed) {
        if (msg.type === 'AUTH' && msg.token && msg.token === this.token) {
          authed = true;
          clearTimeout(authTimer);
          if (this.activeConn && this.activeConn !== conn) {
            try {
              this.activeConn.close();
            } catch {}
          }
          this.activeConn = conn;
          this._setStatus('connected');
          conn.send({ type: 'AUTH_OK' });
          this.onAuthenticated(conn);
        } else {
          clearTimeout(authTimer);
          try {
            conn.send({ type: 'AUTH_ERROR', error: 'Invalid pairing token' });
            conn.close();
          } catch {}
        }
        return;
      }

      if (msg.type === 'PING') {
        try {
          conn.send({ type: 'PONG', ts: msg.ts });
        } catch {}
        return;
      }
      this.onCommand(msg, conn);
    });

    conn.on('close', () => {
      clearTimeout(authTimer);
      if (this.activeConn === conn) {
        this.activeConn = null;
        if (!this.destroyed) {
          this._setStatus(this.peer?.open ? 'waiting' : 'disconnected');
        }
      }
    });

    conn.on('error', (err) => {
      console.warn('[WebMCP Remote] DataConnection error:', err?.message || err);
    });
  }

  sendToPhone(payload) {
    if (this.activeConn?.open) {
      try {
        this.activeConn.send(payload);
        return true;
      } catch (err) {
        console.warn('[WebMCP Remote] sendToPhone failed:', err?.message || err);
      }
    }
    return false;
  }

  _setStatus(status, error = '') {
    this.status = status;
    this.onStatus({ status, error, roomId: this.roomId });
  }

  stop() {
    this.destroyed = true;
    clearTimeout(this.reconnectTimer);
    if (this.activeConn) {
      try {
        this.activeConn.close();
      } catch {}
      this.activeConn = null;
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {}
      this.peer = null;
    }
    this.roomId = '';
    this.token = '';
    this._setStatus('disconnected');
  }
}
