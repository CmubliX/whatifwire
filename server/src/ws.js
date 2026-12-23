/**
 * 极简 WebSocket 服务端（RFC 6455），零第三方依赖。
 * 只实现本业务需要的部分，但把关键协议细节都做对：
 *   - 握手：Sec-WebSocket-Key → SHA-1 + GUID → Base64 的 Sec-WebSocket-Accept
 *   - 帧：客户端 → 服务端必须加掩码（mask），服务端 → 客户端不加掩码
 *   - 分片（continuation）、ping/pong 心跳、close 握手、负载上限
 * 不依赖 ws / socket.io，正好把计网课上的字节布局落到实处。
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 64 * 1024;
const HEARTBEAT_MS = 20000;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function acceptKey(clientKey) {
  return crypto.createHash('sha1').update(clientKey + GUID).digest('base64');
}

export class WsConn extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.closed = false;
    this.closeSent = false;
    this.alive = true;
    this.fragOpcode = null;
    this.fragChunks = [];
    this.isAlive = true;
    socket.setNoDelay(true);

    socket.on('data', (d) => this._feed(d));
    socket.on('close', () => this._finish(1006, 'tcp closed'));
    socket.on('error', () => this._finish(1006, 'tcp error'));

    this._timer = setInterval(() => {
      if (!this.alive) { this.close(1001, 'heartbeat timeout'); return; }
      this.alive = false;
      this._sendFrame(0x9, Buffer.alloc(0)); // ping
    }, HEARTBEAT_MS);
    if (this._timer.unref) this._timer.unref();

    if (head && head.length) this._feed(head);
  }

  _feed(chunk) {
    if (this.closed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (!this.closed) {
      const buf = this.buf;
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;

      if (rsv) return this.close(1002, 'reserved bits set');
      if (!masked) return this.close(1002, 'client frame must be masked');
      if (len === 126) {
        if (buf.length < off + 2) return;
        len = buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (buf.length < off + 8) return;
        const big = buf.readBigUInt64BE(off);
        if (big > BigInt(MAX_PAYLOAD)) return this.close(1009, 'payload too big');
        len = Number(big);
        off += 8;
      }
      if (len > MAX_PAYLOAD) return this.close(1009, 'payload too big');
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      off += 4;
      const payload = Buffer.from(buf.subarray(off, off + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      this.buf = buf.subarray(off + len);
      this.alive = true;

      if (opcode === 0x8) { this._onCloseFrame(payload); return; }
      if (opcode === 0x9) { this._sendFrame(0xA, payload); continue; } // ping → pong
      if (opcode === 0xA) { continue; } // pong
      if (opcode === 0x0) {
        if (this.fragOpcode === null) return this.close(1002, 'unexpected continuation');
        this.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks);
          const op = this.fragOpcode;
          this.fragChunks = [];
          this.fragOpcode = null;
          this._dispatch(op, full);
        }
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragOpcode !== null) return this.close(1002, 'interleaved data frame');
        if (!fin) {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
          continue;
        }
        this._dispatch(opcode, payload);
        continue;
      }
      return this.close(1002, 'unknown opcode ' + opcode);
    }
  }

  _dispatch(opcode, payload) {
    if (opcode === 0x2) { this.emit('binary', payload); return; }
    let text;
    try { text = utf8.decode(payload); }
    catch { return this.close(1007, 'invalid utf8'); }
    this.emit('message', text);
  }

  _onCloseFrame(payload) {
    let code = 1000;
    if (payload.length >= 2) code = payload.readUInt16BE(0);
    else if (payload.length === 1) code = 1002;
    if (!this.closeSent) {
      const body = Buffer.alloc(2);
      body.writeUInt16BE(code === 1005 || code === 1006 ? 1000 : code, 0);
      this._sendFrame(0x8, body);
      this.closeSent = true;
    }
    try { this.socket.end(); } catch { /* ignore */ }
    this._finish(code, 'client close');
  }

  _sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    let header;
    const len = payload.length;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try { this.socket.write(Buffer.concat([header, payload])); } catch { /* ignore */ }
  }

  send(text) {
    this._sendFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  sendJson(obj) {
    this.send(JSON.stringify(obj));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    if (!this.closeSent) {
      const r = Buffer.from(String(reason), 'utf8').subarray(0, 120);
      const body = Buffer.alloc(2 + r.length);
      body.writeUInt16BE(code, 0);
      r.copy(body, 2);
      this._sendFrame(0x8, body);
      this.closeSent = true;
    }
    try { this.socket.end(); } catch { /* ignore */ }
    const t = setTimeout(() => { try { this.socket.destroy(); } catch { /* ignore */ } }, 200);
    if (t.unref) t.unref();
    this._finish(code, reason || 'server close');
  }

  _finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this._timer);
    this.emit('close', code, reason);
  }
}

/**
 * 把 WebSocket 升级处理器挂到 http.Server 上。
 * onConnection(conn, req, url)：url 是解析后的 URL（含 pathname 与 query）。
 * 返回 false 表示拒绝（此时连接已被关闭）。
 */
export function attachWs(server, { onConnection, verify, allowedOrigins = [] } = {}) {
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => { /* 防止未捕获的 socket 错误导致进程退出 */ });
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return reject(socket, 400, 'Bad Request'); }

    const key = req.headers['sec-websocket-key'];
    const upg = String(req.headers.upgrade || '').toLowerCase();
    if (req.method !== 'GET' || upg !== 'websocket' || !key || !/^[A-Za-z0-9+/]{22}==$/.test(String(key))) {
      return reject(socket, 400, 'Bad WebSocket handshake');
    }
    if (req.headers['sec-websocket-version'] !== '13') {
      return reject(socket, 426, 'Upgrade Required', 'Sec-WebSocket-Version: 13\r\n');
    }
    // 防跨站 WebSocket 劫持：浏览器会带 Origin，必须与 Host（或公网来源白名单）同源
    const origin = req.headers.origin;
    if (origin) {
      let ok = false;
      try { ok = new URL(origin).host === req.headers.host || allowedOrigins.includes(new URL(origin).origin); } catch { ok = false; }
      if (!ok) return reject(socket, 403, 'Cross-origin WebSocket rejected');
    }
    if (verify) {
      const verdict = verify(req, url);
      if (!verdict || !verdict.ok) {
        // 握手前拒绝：用 HTTP 状态码，客户端能读到的只有状态
        const code = verdict && verdict.status ? verdict.status : 401;
        return reject(socket, code, verdict && verdict.reason ? verdict.reason : 'Unauthorized');
      }
    }

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + acceptKey(String(key)) + '\r\n' +
      '\r\n'
    );
    const conn = new WsConn(socket, head);
    onConnection(conn, req, url);
  });
}

function reject(socket, status, reason, extra = '') {
  const text = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 426: 'Upgrade Required' }[status] || 'Error';
  try {
    socket.write('HTTP/1.1 ' + status + ' ' + text + '\r\nConnection: close\r\n' + extra + 'Content-Length: 0\r\n\r\n');
  } catch { /* ignore */ }
  socket.destroy();
}
