import { EventEmitter } from 'node:events';
import { encodeMessage } from '../../src/companion/wire.mjs';

export class FakeSocket extends EventEmitter {
  sent = [];
  destroyed = false;
  ended = false;

  write(frame) {
    this.sent.push(JSON.parse(frame));
    return true;
  }

  receive(message) {
    this.emit('data', encodeMessage(message));
  }

  end(frame) {
    this.write(frame);
    this.ended = true;
    return this;
  }

  destroy() {
    if (!this.destroyed) {
      this.destroyed = true;
      queueMicrotask(() => this.emit('close'));
    }
    return this;
  }
}

export class FakeServer extends EventEmitter {
  constructor(accept) {
    super();
    this.on('connection', accept);
  }

  listen(_socket, onListening) {
    this.once('listening', onListening);
    queueMicrotask(() => this.emit('listening'));
    return this;
  }

  close(onClose) {
    queueMicrotask(() => {
      this.emit('close');
      onClose();
    });
    return this;
  }

  connect(message = { type: 'session' }) {
    const socket = new FakeSocket();
    this.emit('connection', socket);
    socket.receive(message);
    return socket;
  }
}
