const api = '/panel/api';
const byId = id => document.getElementById(id);
const settings = byId('settings');
const addresses = byId('addresses');
const stripMetadata = byId('strip-metadata');
const pairDetails = byId('pair-details');
const pairTime = byId('pair-time');
const pairStatus = byId('pair-status');
const pairQr = byId('pair-qr');
const refreshButton = byId('refresh');
let activeCode;
let initialized = false;
let refreshInProgress = false;
let lastRows;

async function call(path, method = 'GET', body) {
  const options = { method };
  if (method !== 'GET') options.headers = { 'X-Cloud-Panel': '1', 'Content-Type': 'application/json' };
  if (body !== undefined) options.body = JSON.stringify(body);
  const response = await fetch(api + path, options);
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    throw new Error(failure?.error?.message ?? 'El servidor no ha podido completar la petición.');
  }
  return response.status === 204 ? null : response.json();
}

function feedback(target, message) {
  byId(target).textContent = message;
}

async function action(button, status, task) {
  button.disabled = true;
  feedback(status, '');
  try {
    await task();
  } catch (error) {
    feedback(status, error.message || 'No se ha podido completar la acción.');
  } finally {
    button.disabled = false;
  }
}

function headingCell(row, text) {
  const heading = document.createElement('th');
  heading.scope = 'row';
  heading.setAttribute('role', 'rowheader');
  heading.textContent = text;
  row.append(heading);
}

function detailCell(row, label, value) {
  const cell = row.insertCell();
  cell.setAttribute('role', 'cell');
  const caption = document.createElement('span');
  caption.className = 'cell-label';
  caption.textContent = label;
  cell.append(caption, value);
}

function dateCell(row, label, value, formatter) {
  const time = document.createElement('time');
  time.dateTime = new Date(value).toISOString();
  time.textContent = formatter.format(value);
  detailCell(row, label, time);
}

function actionCell(row, control) {
  const cell = row.insertCell();
  cell.setAttribute('role', 'cell');
  cell.className = 'table-action';
  cell.append(control);
}

function renderTable(id, entries, render) {
  byId(id + '-table').hidden = entries.length === 0;
  byId(id + '-empty').hidden = entries.length !== 0;
  byId(id).replaceChildren(...entries.map(entry => {
    const row = document.createElement('tr');
    row.setAttribute('role', 'row');
    render(row, entry);
    return row;
  }));
}

function hideCode(message) {
  activeCode = undefined;
  pairDetails.hidden = true;
  pairQr.removeAttribute('src');
  feedback('pair-code', '');
  pairStatus.textContent = message;
}

function updateTimer() {
  if (!activeCode) return;
  const seconds = Math.max(0, Math.ceil((activeCode.deadline - performance.now()) / 1000));
  if (!seconds) {
    hideCode('El código ha caducado. Genera otro para emparejar.');
    return;
  }
  pairTime.textContent = 'Caduca en ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

async function refresh() {
  if (refreshInProgress) return;
  refreshInProgress = true;
  try {
    const state = await call('/state');
    if (!initialized) {
      byId('app-name').textContent = state.appName;
      document.title = state.appName;
      byId('server-name').textContent = state.serverName;
      addresses.value = state.addresses.join('\n');
      stripMetadata.checked = state.stripMetadata;
      stripMetadata.disabled = false;
      feedback('devices-empty', 'Aún no hay dispositivos emparejados.');
      initialized = true;
    }
    if (activeCode && activeCode.expiresAt !== state.pairExpiresAt) {
      hideCode(state.pairBurned
        ? 'Demasiados intentos fallidos: este código ya no vale. Genera otro.'
        : 'El código ya no está activo.');
    }
    const snapshot = JSON.stringify(state.devices);
    if (snapshot === lastRows) return;
    lastRows = snapshot;
    const count = byId('device-count');
    count.textContent = String(state.devices.length);
    count.hidden = !state.devices.length;
    const formatter = new Intl.DateTimeFormat('es', {
      dateStyle: 'medium', timeStyle: 'short', timeZone: state.timeZone,
    });
    renderTable('devices', state.devices, (row, device) => {
      headingCell(row, device.name);
      dateCell(row, 'Fecha de alta', device.createdAt, formatter);
      dateCell(row, 'Último uso', device.lastUsedAt, formatter);
      // The first 16 characters of the certificate fingerprint, to compare with the one the app shows in Ajustes.
      const fingerprint = document.createElement(device.certFingerprint ? 'code' : 'span');
      // Solo un móvil emparejado antes de la versión 1.4.2 puede no tener llave.
      fingerprint.textContent = device.certFingerprint ?? 'sin llave: hay que volver a emparejarlo';
      detailCell(row, 'Huella', fingerprint);
      const revoke = document.createElement('button');
      revoke.type = 'button';
      revoke.className = 'secondary danger';
      revoke.textContent = 'Revocar';
      revoke.setAttribute('aria-label', 'Revocar acceso de ' + device.name);
      revoke.addEventListener('click', () => {
        if (!window.confirm('¿Revocar el acceso de «' + device.name + '»?')) return;
        void action(revoke, 'devices-status', async () => {
          await call('/devices/' + device.id, 'DELETE');
          await refresh();
          feedback('devices-status', 'Acceso revocado.');
          refreshButton.focus();
        });
      });
      actionCell(row, revoke);
    });
  } finally {
    refreshInProgress = false;
  }
}

byId('generate').addEventListener('click', event => {
  void action(event.currentTarget, 'pair-status', async () => {
    const code = await call('/pair-code', 'POST', { host: location.host });
    activeCode = { expiresAt: code.expiresAt, deadline: performance.now() + code.expiresAt - code.serverNow };
    byId('pair-code').textContent = code.code.slice(0, 3) + ' ' + code.code.slice(3);
    byId('pair-host').textContent = new URL(code.uri).searchParams.get('h');
    pairQr.src = code.qr;
    pairDetails.hidden = false;
    updateTimer();
    pairStatus.textContent = 'Código generado.';
  });
});

settings.addEventListener('submit', event => {
  event.preventDefault();
  void action(event.submitter ?? settings.querySelector('button'), 'settings-status', async () => {
    const saved = await call('/settings', 'PUT', { addresses: addresses.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean) });
    addresses.value = saved.addresses.join('\n');
    feedback('settings-status', 'Direcciones guardadas.');
  });
});

stripMetadata.addEventListener('change', () => {
  const wanted = stripMetadata.checked;
  void action(stripMetadata, 'metadata-status', async () => {
    try {
      const saved = await call('/settings', 'PUT', { stripMetadata: wanted });
      stripMetadata.checked = saved.stripMetadata;
      feedback('metadata-status', saved.stripMetadata
        ? 'A partir de ahora se quitan los metadatos.'
        : 'A partir de ahora los archivos se guardan como llegan.');
    } catch (error) {
      stripMetadata.checked = !wanted;
      throw error;
    }
  });
});

refreshButton.addEventListener('click', () => { void action(refreshButton, 'status', refresh); });
void action(refreshButton, 'status', refresh);
setInterval(updateTimer, 250);
setInterval(() => {
  if (!document.hidden && activeCode) void refresh().catch(() => {});
}, 5000);
