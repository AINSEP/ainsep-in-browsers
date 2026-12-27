import { createConnection } from 'node:net';

const socket = createConnection(process.argv[2]);
const close = () => {
  socket.destroy();
  process.stdin.destroy();
};
socket.on('error', close);
process.stdout.on('error', close);
socket.on('close', close);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
