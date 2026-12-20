import test from 'node:test';
import assert from 'node:assert/strict';
import { GameRoom } from '../index.js';

class FakeWebSocket {
  static OPEN = 1;
  readyState = FakeWebSocket.OPEN;
  listeners = new Map();
  sent = [];
  closed = false;

  accept() {}
  send(message) { this.sent.push(JSON.parse(message)); }
  addEventListener(type, callback) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(callback);
    this.listeners.set(type, listeners);
  }
  emit(type, event = {}) {
    for (const callback of this.listeners.get(type) ?? []) callback(event);
  }
  close(code = 1000) {
    this.closed = true;
    this.readyState = 3;
    this.emit('close', { code });
  }
  message(data) {
    this.emit('message', { data: JSON.stringify(data) });
  }
}

function createRoom() {
  const values = new Map();
  const storage = {
    get: async (key) => values.get(key),
    put: async (key, value) => values.set(key, value),
    getAlarm: async () => null,
    setAlarm: async () => {},
  };
  return { room: new GameRoom({ storage }, {}), storage };
}

test('resume=0 keeps stable identity and stale socket events cannot remove its replacement', async () => {
  globalThis.WebSocket = FakeWebSocket;
  const { room } = createRoom();
  const oldSocket = new FakeWebSocket();
  await room.handleSession(oldSocket, 'tunnel-host-stable_123', false);
  oldSocket.message({ type: 'create' });

  assert.equal(room.hostClientId, 'tunnel-host-stable_123');
  assert.equal(room.clients.get('tunnel-host-stable_123'), oldSocket);

  const newSocket = new FakeWebSocket();
  await room.handleSession(newSocket, 'tunnel-host-stable_123', false);

  assert.equal(oldSocket.closed, true);
  assert.equal(room.clients.get('tunnel-host-stable_123'), newSocket);
  assert.equal(room.hostClientId, 'tunnel-host-stable_123');

  // A replaced socket must neither speak for the client nor clear its new slot.
  oldSocket.message({ type: 'leave' });
  oldSocket.emit('close');
  assert.equal(room.clients.get('tunnel-host-stable_123'), newSocket);
  assert.equal(room.hostClientId, 'tunnel-host-stable_123');

  newSocket.close();
  assert.equal(room.clients.has('tunnel-host-stable_123'), false);
  assert.equal(room.hostClientId, null);
});

test('resume=1 retains the logical client for 60 seconds, then releases its role', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.WebSocket = FakeWebSocket;
  const { room } = createRoom();
  const socket = new FakeWebSocket();
  const guest = new FakeWebSocket();
  await room.handleSession(socket, 'miniapp-client-stable_123', true);
  await room.handleSession(guest, 'miniapp-guest-client_123', true);
  socket.message({ type: 'create' });
  guest.message({ type: 'join' });
  socket.close(4001);

  assert.equal(room.clients.get('miniapp-client-stable_123'), socket);
  assert.equal(room.hostClientId, 'miniapp-client-stable_123');

  t.mock.timers.tick(60_000);

  assert.equal(room.clients.has('miniapp-client-stable_123'), false);
  assert.equal(room.hostClientId, null);
  assert.equal(room.disconnectTimers.has('miniapp-client-stable_123'), false);
  assert.ok(guest.sent.some((message) => message.type === 'disconnected'
    && message.clientId === 'miniapp-client-stable_123' && message.intentional === false));
});


test('intentional close releases a resumable mini-app seat immediately', async () => {
  globalThis.WebSocket = FakeWebSocket;
  const { room } = createRoom();
  const socket = new FakeWebSocket();
  const guest = new FakeWebSocket();
  await room.handleSession(socket, 'miniapp-client-stable_456', true);
  await room.handleSession(guest, 'miniapp-guest-client_456', true);
  socket.message({ type: 'create' });
  guest.message({ type: 'join' });

  socket.close(1000);

  assert.equal(room.clients.has('miniapp-client-stable_456'), false);
  assert.equal(room.hostClientId, null);
  assert.equal(room.disconnectTimers.has('miniapp-client-stable_456'), false);
  assert.ok(guest.sent.some((message) => message.type === 'disconnected'
    && message.clientId === 'miniapp-client-stable_456' && message.intentional === true));
});

test('page-exit beacon releases only the exact active connection', async () => {
  globalThis.WebSocket = FakeWebSocket;
  const { room } = createRoom();
  const host = new FakeWebSocket();
  const guest = new FakeWebSocket();
  await room.handleSession(host, 'miniapp-host-client_123', true);
  await room.handleSession(guest, 'miniapp-guest-client_123', true);
  host.message({ type: 'create' });
  guest.message({ type: 'join' });

  const hostId = 'miniapp-host-client_123';
  const hostConnectionId = room.connectionIds.get(hostId);
  assert.ok(hostConnectionId);

  const staleResponse = await room.fetch(new Request('https://room.test/rooms/ROOM/leave', {
    method: 'POST',
    body: JSON.stringify({ clientId: hostId, connectionId: 'stale-connection-id' }),
  }));
  assert.deepEqual(await staleResponse.json(), { released: false });
  assert.equal(room.clients.get(hostId), host);

  const response = await room.fetch(new Request('https://room.test/rooms/ROOM/leave', {
    method: 'POST',
    body: JSON.stringify({ clientId: hostId, connectionId: hostConnectionId }),
  }));
  assert.deepEqual(await response.json(), { released: true });
  assert.equal(room.clients.has(hostId), false);
  assert.equal(room.hostClientId, null);
  assert.equal(host.closed, true);
  assert.ok(guest.sent.some((message) => message.type === 'disconnected'
    && message.clientId === hostId && message.connectionId === hostConnectionId
    && message.intentional === true));
});

test('end-room closes both peers and permanently rejects the old room', async () => {
  globalThis.WebSocket = FakeWebSocket;
  const { room, storage } = createRoom();
  const host = new FakeWebSocket();
  const guest = new FakeWebSocket();
  await room.handleSession(host, 'hh-host-client_123', false);
  await room.handleSession(guest, 'hh-guest-client_123', false);
  host.message({ type: 'create' });
  guest.message({ type: 'join' });

  host.message({ type: 'end-room', winner: 'black', reason: 'timeout' });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(await storage.get('roomEnded'), true);
  assert.equal(room.roomEnded, true);
  assert.equal(room.clients.size, 0);
  assert.equal(room.hostClientId, null);
  assert.equal(room.guestClientId, null);
  assert.equal(host.closed, true);
  assert.equal(guest.closed, true);
  assert.ok(host.sent.some((message) => message.type === 'room-ended'));
  const roomEnded = guest.sent.find((message) => message.type === 'room-ended');
  assert.deepEqual({ winner: roomEnded?.winner, reason: roomEnded?.reason }, { winner: 'black', reason: 'timeout' });

  // A fresh Durable Object instance must still reject the old room ID.
  const restoredRoom = new GameRoom({ storage }, {});
  const lateClient = new FakeWebSocket();
  await restoredRoom.handleSession(lateClient, 'hh-guest-client_123', false);
  assert.equal(lateClient.closed, true);
  assert.equal(restoredRoom.clients.size, 0);
});


test('legacy HH sessions notify the peer immediately when a socket closes', async () => {
  globalThis.WebSocket = FakeWebSocket;
  const { room } = createRoom();
  const host = new FakeWebSocket();
  const guest = new FakeWebSocket();
  await room.handleSession(host, null, false);
  await room.handleSession(guest, null, false);
  host.message({ type: 'create' });
  guest.message({ type: 'join' });
  const hostId = room.hostClientId;

  host.close();

  assert.equal(room.clients.has(hostId), false);
  assert.equal(room.hostClientId, null);
  assert.ok(guest.sent.some((message) => message.type === 'disconnected'));
});
