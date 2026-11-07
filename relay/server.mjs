#!/usr/bin/env node
/**
 * Relay keluarga — server kecil untuk menghubungkan aplikasi anak (Android)
 * dengan aplikasi orang tua (Windows).
 *
 * Kenapa relay, bukan koneksi langsung: perangkat anak sering berpindah jaringan
 * (Wi-Fi rumah → data seluler), jadi alamatnya tidak bisa dipakai sebagai tujuan.
 * Kedua pihak menghubungi relay ini; relay hanya meneruskan.
 *
 * Tanpa dependensi: cukup `node relay/server.mjs`. Transport yang dipakai adalah
 * HTTP polling (bukan WebSocket) supaya sisi Android hanya butuh OkHttp yang
 * sudah ada di Capacitor, dan supaya tetap jalan di balik proxy apa pun.
 *
 * Kunci keluarga (`FAMILY_KEY`) adalah satu-satunya rahasia; ia tidak pernah
 * dikirim ke perangkat anak. Perangkat anak memegang token sendiri yang didapat
 * dengan menukar kode pairing sekali pakai.
 */
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = process.env.RELAY_DATA ?? path.join(here, 'relay-data.json');
const PORT = Number(process.env.PORT ?? 8788);
const HOST = process.env.HOST ?? '0.0.0.0';
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_EVENTS = 1000;
const MAX_BODY = 12 * 1024 * 1024; // foto/tangkapan layar dikirim sebagai base64
const POLL_MAX_MS = 25_000;

/** @typedef {{ id: string, action: string, args?: unknown, createdAt: number }} Command */

const state = {
  /** @type {string} */ familyKey: '',
  /** @type {Record<string, { code: string, expiresAt: number }>} */ codes: {},
  /** @type {Record<string, { id: string, name: string, platform: string, token: string, lastSeen: number }>} */ devices: {},
  /** @type {Command[]} */ commands: [],
  /** @type {Array<{ seq: number, at: number, deviceId: string, kind: string, payload: unknown }>} */ events: [],
  seq: 0,
};

/** @type {Array<{ deviceId: string, resolve: (commands: Command[]) => void, timer: NodeJS.Timeout }>} */
const waiters = [];

const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
};

async function load() {
  try {
    const parsed = JSON.parse(await readFile(DATA_FILE, 'utf8'));
    Object.assign(state, {
      familyKey: parsed.familyKey ?? '',
      codes: parsed.codes ?? {},
      devices: parsed.devices ?? {},
      commands: parsed.commands ?? [],
      events: parsed.events ?? [],
      seq: parsed.seq ?? 0,
    });
  } catch {
    // First run: nothing to load.
  }

  if (!state.familyKey) {
    // A stable key, printed once so the parent can paste it into the Windows app.
    state.familyKey = randomBytes(24).toString('base64url');
    await save();
    console.log('\n  Kunci keluarga (simpan, jangan dibagikan):');
    console.log(`  ${state.familyKey}\n`);
  }
}

let saving = null;
async function save() {
  // Coalesce writes: several events can land in the same tick.
  if (saving) return saving;
  saving = (async () => {
    await mkdir(path.dirname(DATA_FILE), { recursive: true });
    const payload = {
      familyKey: state.familyKey,
      codes: state.codes,
      devices: state.devices,
      commands: state.commands.slice(-500),
      events: state.events.slice(-MAX_EVENTS),
      seq: state.seq,
    };
    await writeFile(DATA_FILE, JSON.stringify(payload, null, 2), 'utf8');
    saving = null;
  })().catch((error) => {
    saving = null;
    console.error('[relay] gagal menyimpan:', error.message);
  });
  return saving;
}

function send(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  response.end(text);
}

async function readJson(request) {
  let size = 0;
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('body terlalu besar');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const isParent = (request) => safeEqual(request.headers['x-family-key'] ?? '', state.familyKey);

function deviceFromRequest(request, url) {
  const deviceId = url.searchParams.get('deviceId') ?? '';
  const token = url.searchParams.get('token') ?? request.headers['x-device-token'] ?? '';
  const device = state.devices[deviceId];
  if (!device || !token || !safeEqual(device.token, token)) return null;
  device.lastSeen = Date.now();
  return device;
}

/** Deliver everything queued for a device and clear it. */
function takeCommands(deviceId) {
  const mine = state.commands.filter((command) => command.deviceId === deviceId);
  if (mine.length === 0) return [];
  state.commands = state.commands.filter((command) => command.deviceId !== deviceId);
  void save();
  return mine;
}

function resolveWaiters(deviceId) {
  for (const waiter of waiters.slice()) {
    if (waiter.deviceId !== deviceId) continue;
    const commands = takeCommands(deviceId);
    if (commands.length === 0) continue;
    clearTimeout(waiter.timer);
    waiters.splice(waiters.indexOf(waiter), 1);
    waiter.resolve(commands);
  }
}

function pushEvent(deviceId, kind, payload) {
  state.seq += 1;
  state.events.push({ seq: state.seq, at: Date.now(), deviceId, kind, payload });
  if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
  void save();
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  const route = `${request.method} ${url.pathname}`;
  response.setHeader('access-control-allow-origin', '*');
  response.setHeader('access-control-allow-headers', 'content-type, x-family-key, x-device-token');
  response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');

  if (request.method === 'OPTIONS') {
    response.writeHead(204).end();
    return;
  }

  try {
    if (route === 'GET /api/health') {
      send(response, 200, {
        ok: true,
        devices: Object.values(state.devices).map((device) => ({
          id: device.id,
          name: device.name,
          lastSeen: device.lastSeen,
        })),
      });
      return;
    }

    // ---- parent ---------------------------------------------------------
    if (route === 'POST /api/codes') {
      if (!isParent(request)) return send(response, 401, { error: 'kunci keluarga salah' });
      const code = String(randomInt(100000, 1000000));
      state.codes[code] = { code, expiresAt: Date.now() + CODE_TTL_MS };
      await save();
      return send(response, 200, { code, expiresAt: state.codes[code].expiresAt });
    }

    if (route === 'GET /api/devices') {
      if (!isParent(request)) return send(response, 401, { error: 'kunci keluarga salah' });
      return send(response, 200, {
        devices: Object.values(state.devices).map((device) => ({
          id: device.id,
          name: device.name,
          platform: device.platform,
          lastSeen: device.lastSeen,
          online: Date.now() - device.lastSeen < 60_000,
        })),
      });
    }

    if (route === 'POST /api/command') {
      if (!isParent(request)) return send(response, 401, { error: 'kunci keluarga salah' });
      const body = await readJson(request);
      const device = state.devices[body.deviceId ?? ''];
      if (!device) return send(response, 404, { error: 'perangkat tidak dikenal' });
      if (!body.action) return send(response, 400, { error: 'action wajib' });
      const command = {
        id: randomBytes(8).toString('hex'),
        deviceId: device.id,
        action: String(body.action),
        args: body.args ?? {},
        createdAt: Date.now(),
      };
      state.commands.push(command);
      await save();
      resolveWaiters(device.id);
      return send(response, 200, { queued: command });
    }

    if (route === 'GET /api/events') {
      if (!isParent(request)) return send(response, 401, { error: 'kunci keluarga salah' });
      const after = Number(url.searchParams.get('after') ?? '0');
      return send(response, 200, {
        seq: state.seq,
        events: state.events.filter((event) => event.seq > after),
      });
    }

    // ---- child ----------------------------------------------------------
    if (route === 'POST /api/redeem') {
      const body = await readJson(request);
      const entry = state.codes[String(body.code ?? '')];
      if (!entry || entry.expiresAt < Date.now()) {
        return send(response, 400, { error: 'kode pairing salah atau kedaluwarsa' });
      }
      delete state.codes[entry.code];
      const device = {
        id: randomBytes(8).toString('hex'),
        name: String(body.name ?? 'Perangkat anak').slice(0, 60),
        platform: String(body.platform ?? 'android').slice(0, 20),
        token: randomBytes(24).toString('base64url'),
        lastSeen: Date.now(),
      };
      state.devices[device.id] = device;
      await save();
      return send(response, 200, { deviceId: device.id, token: device.token, relay: url.origin });
    }

    if (route === 'GET /api/poll') {
      const device = deviceFromRequest(request, url);
      if (!device) return send(response, 401, { error: 'token perangkat tidak valid' });
      const immediate = takeCommands(device.id);
      if (immediate.length > 0) return send(response, 200, { commands: immediate });

      const waitMs = Math.min(Number(url.searchParams.get('wait') ?? '20') * 1000, POLL_MAX_MS);
      const commands = await new Promise((resolve) => {
        const waiter = {
          deviceId: device.id,
          resolve,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(waiter), 1);
            resolve([]);
          }, waitMs),
        };
        waiters.push(waiter);
      });
      return send(response, 200, { commands });
    }

    if (route === 'POST /api/report') {
      const device = deviceFromRequest(request, url);
      if (!device) return send(response, 401, { error: 'token perangkat tidak valid' });
      const body = await readJson(request);
      pushEvent(device.id, String(body.kind ?? 'unknown'), body.payload ?? null);
      return send(response, 200, { ok: true });
    }

    send(response, 404, { error: 'tidak ditemukan' });
  } catch (error) {
    send(response, 400, { error: error instanceof Error ? error.message : 'permintaan tidak valid' });
  }
});

await load();
server.listen(PORT, HOST, () => {
  console.log(`[relay] mendengarkan di http://${HOST}:${PORT}`);
  console.log(`[relay] data: ${DATA_FILE}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
