// Observe only the HTTP upgrade and the lengths of server-to-client frames.
// Never inject a close frame in the middle of a message or into plain HTTP.
class FrameBoundary {
  constructor() {
    this.header = Buffer.alloc(0);
    this.remaining = 0;
    this.upgraded = false;
    this.ignore = false;
  }
  accept(chunk) {
    if (this.ignore) return;
    let bytes = chunk;
    if (!this.upgraded) {
      const initial = Buffer.concat([this.header, chunk]);
      const end = initial.indexOf('\r\n\r\n');
      if (end < 0 && initial.length < 16384) { this.header = initial; return; }
      this.header = Buffer.alloc(0);
      if (end < 0 || end > 16384 || !/^HTTP\/1\.1 101\b/.test(initial.toString('latin1', 0, 16)) ||
          !/\r\nupgrade:\s*websocket\s*$/im.test(initial.toString('latin1', 0, end))) {
        this.ignore = true;
        return;
      }
      this.upgraded = true;
      bytes = initial.subarray(end + 4);
    } else if (this.header.length) {
      bytes = Buffer.concat([this.header, bytes]);
      this.header = Buffer.alloc(0);
    }
    while (bytes.length) {
      if (this.remaining) {
        const n = Math.min(bytes.length, this.remaining);
        this.remaining -= n;
        bytes = bytes.subarray(n);
        continue;
      }
      const size = bytes[1] & 127;
      const length = size === 127 ? 10 : size === 126 ? 4 : 2;
      if (bytes.length < length) { this.header = Buffer.from(bytes); return; }
      if (bytes[1] & 128 || (bytes[0] & 15) === 8) { this.ignore = true; return; }
      this.remaining = size === 127 ? Number(bytes.readBigUInt64BE(2)) :
        size === 126 ? bytes.readUInt16BE(2) : size;
      bytes = bytes.subarray(length);
    }
  }
  get safe() { return this.upgraded && !this.ignore && !this.remaining && !this.header.length; }
}

function connect(client, port, sockets, onReady) {
  const backend = require('node:net').connect(port, '127.0.0.1');
  const frames = new FrameBoundary();
  const pair = { port, closeForRestart() {
    if (!frames.safe || client.destroyed || client.writableEnded) return;
    backend.unpipe(client);
    client.unpipe(backend);
    // RFC 6455 close frame, code 1012 (service restart).
    client.end(Buffer.from([0x88, 2, 3, 244]));
  } };
  sockets.add(pair);
  backend.on('error', () => client.destroy());
  backend.on('close', () => { if (!client.writableEnded) client.destroy(); });
  client.on('close', () => { sockets.delete(pair); backend.destroy(); });
  backend.on('connect', () => {
    onReady?.();
    backend.on('data', bytes => frames.accept(bytes));
    client.pipe(backend);
    backend.pipe(client);
  });
}
module.exports = { connect, FrameBoundary };
