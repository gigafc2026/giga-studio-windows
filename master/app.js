/**
 * Jendela master: mengatur relay, membuat kode pairing, dan mengirim perintah ke
 * perangkat anak. Semua panggilan lewat `window.giga.family` (preload), jadi
 * halaman ini tidak punya akses Node sama sekali.
 */

const bridge = window.giga?.family;
const $ = (id) => document.getElementById(id);

let state = { configured: false, relayUrl: '', hasKey: false, devices: [], events: [], error: null };
let codeTimer = null;

const esc = (value) =>
  String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

const time = (ms) => new Date(ms).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' });

const ACTION_LABELS = {
  location: 'Lokasi',
  usage: 'Pemakaian',
  photo: 'Minta foto',
  screenshot: 'Tangkapan layar',
  lock: 'Kunci layar',
  unlock: 'Buka kunci',
};

function renderConnection() {
  const label = $('connection');
  if (!state.configured) {
    label.textContent = 'Relay belum diatur — isi form di bawah.';
    $('setup').classList.remove('hidden');
    return;
  }
  $('setup').classList.add('hidden');
  label.textContent = state.error
    ? `${state.relayUrl} · ${state.error}`
    : `${state.relayUrl} · tersambung`;
}

function renderDevices() {
  const list = $('device-list');
  if (!state.devices.length) {
    list.innerHTML = '<p class="muted">Belum ada perangkat. Buat kode pairing lalu masukkan di aplikasi anak.</p>';
    return;
  }

  list.innerHTML = state.devices
    .map((device) => {
      const actions = ['location', 'usage', 'photo', 'screenshot', 'lock', 'unlock']
        .map(
          (action) =>
            `<button class="ghost small" type="button" data-device="${esc(device.id)}" data-action="${action}">${ACTION_LABELS[action]}</button>`,
        )
        .join('');
      return `
        <article class="card">
          <div class="card-head">
            <div>
              <span class="dot ${device.online ? 'on' : ''}"></span>
              <strong>${esc(device.name)}</strong>
              <div class="muted">Terakhir terlihat: ${esc(time(device.lastSeen))}</div>
            </div>
          </div>
          <div class="actions">${actions}</div>
        </article>`;
    })
    .join('');

  for (const button of list.querySelectorAll('button[data-action]')) {
    button.addEventListener('click', () => sendCommand(button.dataset.device, button.dataset.action, button));
  }
}

function renderEvent(event) {
  const payload = event.payload ?? {};
  const kind = event.kind;
  let body = '';

  if (kind === 'usage' && Array.isArray(payload.apps)) {
    const rows = payload.apps
      .map((app) => `<li><span>${esc(app.name)}</span><span>${esc(app.minutes)} mnt</span></li>`)
      .join('');
    body = `<ul class="apps">${rows || '<li><span class="muted">Tidak ada pemakaian</span></li>'}</ul>`;
  } else if (kind === 'location' && typeof payload.lat === 'number') {
    const link = `https://www.google.com/maps?q=${payload.lat},${payload.lng}`;
    body = `<p>${payload.lat.toFixed(5)}, ${payload.lng.toFixed(5)} · akurasi ±${esc(payload.accuracy ?? '?')} m · <a href="${esc(link)}" target="_blank" rel="noreferrer">buka peta</a></p>`;
  } else if ((kind === 'photo' || kind === 'screenshot') && typeof payload.image === 'string') {
    body = `<img alt="${esc(kind)}" src="${esc(payload.image)}" />`;
  } else if (kind === 'ack') {
    body = `<p>${esc(payload.message ?? 'Perintah diterima perangkat.')}</p>`;
  } else if (kind === 'error') {
    body = `<p>${esc(payload.message ?? 'Perangkat melaporkan kesalahan.')}</p>`;
  } else {
    body = `<p class="muted">${esc(JSON.stringify(payload).slice(0, 200))}</p>`;
  }

  return `<article class="event"><time>${esc(time(event.at))} · ${esc(kind)}</time>${body}</article>`;
}

function renderEvents() {
  const list = $('event-list');
  if (!state.events.length) {
    list.innerHTML = '<p class="muted">Belum ada laporan. Perintah lokasi/pemakaian akan muncul di sini.</p>';
    return;
  }
  list.innerHTML = state.events
    .slice()
    .sort((a, b) => b.seq - a.seq)
    .map(renderEvent)
    .join('');
}

function render() {
  renderConnection();
  renderDevices();
  renderEvents();
}

async function sendCommand(deviceId, action, button) {
  if (!deviceId || !action) return;
  button.disabled = true;
  try {
    await bridge.command(deviceId, action, {});
  } catch (error) {
    alert(`Gagal mengirim perintah: ${error.message}`);
  } finally {
    button.disabled = false;
  }
}

$('save-config').addEventListener('click', async () => {
  const status = $('setup-status');
  status.textContent = 'Menyimpan…';
  try {
    state = await bridge.configure({
      relayUrl: $('relay-url').value,
      familyKey: $('relay-key').value,
    });
    status.textContent = state.configured ? 'Tersimpan.' : 'Alamat atau kunci belum lengkap.';
    render();
  } catch (error) {
    status.textContent = error.message;
  }
});

$('make-code').addEventListener('click', async () => {
  try {
    const result = await bridge.pairCode();
    $('code-box').classList.remove('hidden');
    $('code-value').textContent = result.code;
    clearInterval(codeTimer);
    const tick = () => {
      const left = Math.max(0, Math.round((result.expiresAt - Date.now()) / 1000));
      $('code-expiry').textContent = left
        ? `berlaku ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
        : 'kode kedaluwarsa';
      if (!left) clearInterval(codeTimer);
    };
    tick();
    codeTimer = setInterval(tick, 1000);
  } catch (error) {
    alert(`Gagal membuat kode: ${error.message}`);
  }
});

$('refresh').addEventListener('click', async () => {
  state = await bridge.snapshot();
  render();
});

if (bridge) {
  bridge.onUpdate((next) => {
    state = next;
    render();
  });
  bridge.snapshot().then((next) => {
    state = next;
    $('relay-url').value = next.relayUrl ?? '';
    render();
  });
} else {
  $('connection').textContent = 'Jembatan desktop tidak tersedia (halaman dibuka di luar Electron).';
}
