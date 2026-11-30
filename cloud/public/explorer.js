const get = id => document.getElementById(id);
const api = '/panel/api/files/';
const iconPaths = {
  folder: 'M3 7V5a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z',
  folderPlus: 'M3 7V5a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z M12 10v7m-3.5-3.5h7',
  phone: 'M8 3h8a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm3 15h2',
  trash: 'M4 7h16M9 7V4h6v3m3 0-1 14H7L6 7m4 4v6m4-6v6',
  upload: 'M12 16V4m-4 4 4-4 4 4M4 15v5h16v-5',
  download: 'M12 4v12m-4-4 4 4 4-4M4 16v4h16v-4',
  search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zm5 12 4 4',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.1M4 12h.1M4 18h.1',
  grid: 'M4 4h6v6H4zm10 0h6v6h-6zM4 14h6v6H4zm10 0h6v6h-6z',
  image: 'M4 4h16v16H4zm0 13 5-5 4 4 3-3 4 4M9 8h.1',
  audio: 'M9 18V6l11-2v12M9 18c0 3-6 4-6 1s6-4 6-1zm11-2c0 3-6 4-6 1s6-4 6-1z',
  video: 'M3 6h12v12H3zm12 4 6-3v10l-6-3',
  file: 'M6 3h7l5 5v13H6zm7 0v5h5M9 12h6m-6 4h6',
  link: 'M9 14l6-6m-5 9-2 2a4 4 0 0 1-6-6l4-4a4 4 0 0 1 5 0m2-2 2-2a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-5 0',
  restore: 'M4 10a8 8 0 1 1 1 7M4 4v6h6',
};
const typeLabels = {
  folder: 'Carpeta', link: 'Enlace', image: 'Imagen', audio: 'Audio', video: 'Vídeo',
  pdf: 'PDF', text: 'Texto', file: 'Archivo',
};
const numberFormat = new Intl.NumberFormat('es', { maximumFractionDigits: 1 });
const dateFormat = new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeStyle: 'short' });
const selection = new Map();
const dialog = get('file-dialog');
const search = get('search-files');
const filesResult = get('file-results');
let page = 'files';
let currentPath = '';
let currentEntries = [];
let view = 'list';
let requestList;
let searchTimer;
let modalAction;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', iconPaths[name] ?? iconPaths.file);
  svg.append(path);
  return svg;
}

function badge(type) {
  const node = element('span', 'file-badge type-' + type);
  node.append(icon(type === 'file' || type === 'pdf' || type === 'text' ? 'file' : type));
  return node;
}

function control(label, handler, style = '', glyph) {
  const button = element('button', style);
  button.type = 'button';
  if (glyph) button.append(icon(glyph));
  button.append(label);
  button.addEventListener('click', handler);
  return button;
}

function url(route, fields = {}) {
  const query = new URLSearchParams(fields);
  return api + route + (query.size ? '?' + query : '');
}

async function call(route, { fields, body, signal } = {}) {
  const options = body === undefined ? { signal } : {
    method: 'POST', headers: { 'X-Cloud-Panel': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  };
  const response = await fetch(url(route, fields), options);
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    if (response.status === 404 && route !== 'list') refreshAfterMissing();
    throw new Error(failure?.error?.message ?? 'No se ha podido completar la acción.');
  }
  return response.status === 204 ? null : response.json();
}

// «No encontrado» significa que algo cambió por fuera (otra pestaña, Files): se vuelve a pedir lo que hay.
function refreshAfterMissing() {
  void loadTrash();
  if (page === 'files') void loadFiles();
}

function sizeText(bytes) {
  if (bytes === null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) {
    bytes /= 1000;
    unit++;
  }
  return numberFormat.format(bytes) + ' ' + units[unit];
}

function folderRoute(path) {
  return '#/archivos' + (path ? '/' + path.split('/').map(encodeURIComponent).join('/') : '');
}

function folderName(path) {
  return path.split('/').at(-1) || 'Home/Cloud';
}

function folderLink(path, text, className) {
  const node = element('a', className, text);
  node.href = folderRoute(path);
  return node;
}

function crumbs(path, container) {
  const parts = path ? path.split('/') : [];
  const nodes = [];
  for (let index = 0; index <= parts.length; index++) {
    const label = index ? parts[index - 1] : 'Home/Cloud';
    const location = parts.slice(0, index).join('/');
    if (index) nodes.push(element('span', 'crumb-divider', '›'));
    if (index === parts.length) {
      const current = element('span', 'crumb-current', label);
      current.setAttribute('aria-current', 'location');
      nodes.push(current);
    } else {
      nodes.push(folderLink(location, label, index === 0 || index === parts.length - 1 ? '' : 'crumb-intermediate'));
    }
  }
  container.replaceChildren(...nodes);
}

function fileType(entry) {
  return entry.kind === 'file' ? (entry.preview ?? 'file') : entry.kind;
}

function selectionActions() {
  const selected = [...selection.values()];
  get('selection-bar').hidden = !selected.length;
  get('selection-count').textContent = selected.length === 1 ? '1 seleccionado' : selected.length + ' seleccionados';
  get('selection-rename').hidden = selected.length !== 1;
  get('selection-download').replaceChildren(icon('download'),
    selected.length === 1 && selected[0].kind === 'file' ? 'Descargar' : 'Descargar (.zip)');
  for (const check of filesResult.querySelectorAll('input[data-file]')) {
    check.checked = selection.has(check.dataset.file);
    check.closest('[data-item]').classList.toggle('is-selected', check.checked);
  }
  const all = get('select-all');
  if (all) {
    const eligible = currentEntries.filter(entry => entry.kind !== 'link').length;
    all.checked = eligible > 0 && eligible === selection.size;
    all.indeterminate = selection.size > 0 && !all.checked;
  }
}

function fileCheck(entry) {
  const input = element('input', 'file-check');
  input.type = 'checkbox';
  input.dataset.file = entry.path;
  input.setAttribute('aria-label', 'Seleccionar ' + entry.name);
  input.disabled = entry.kind === 'link';
  input.addEventListener('change', () => {
    if (input.checked) selection.set(entry.path, entry);
    else selection.delete(entry.path);
    selectionActions();
  });
  return input;
}

// El servidor admite 256 rutas y 128 KiB por petición de mover o borrar.
const BATCH_ITEMS = 256;
const BATCH_BYTES = 96 * 1024;
// Una URL de .zip tiene que caber en las cabeceras de la petición (16 KiB en el servidor).
const ZIP_URL_BYTES = 12 * 1024;

// Como hace el servidor: si va una carpeta, sobran los elementos de dentro.
function withoutDescendants(paths) {
  const sorted = [...new Set(paths)].sort((left, right) => left.split('/').length - right.split('/').length);
  const kept = [];
  for (const path of sorted) {
    if (!kept.some(parent => path.startsWith(parent + '/'))) kept.push(path);
  }
  return kept;
}

function batches(paths) {
  const result = [];
  let current = [];
  let bytes = 0;
  for (const path of withoutDescendants(paths)) {
    const size = new TextEncoder().encode(JSON.stringify(path)).length + 1;
    if (current.length && (current.length >= BATCH_ITEMS || bytes + size > BATCH_BYTES)) {
      result.push(current);
      current = [];
      bytes = 0;
    }
    current.push(path);
    bytes += size;
  }
  if (current.length) result.push(current);
  return result;
}

// Mover o borrar una selección grande en varias peticiones. Si una falla, se refresca lo ya hecho.
async function inBatches(route, entries, extra = {}) {
  let done = 0;
  try {
    for (const paths of batches(entries.map(entry => entry.path))) {
      await call(route, { body: { ...extra, paths } });
      done += paths.length;
    }
  } catch (error) {
    if (done) {
      selection.clear();
      await Promise.all([loadTrash(), loadFiles()]);
      throw new Error(error.message + ' Se han procesado ' + done + ' elementos; el resto sigue en su sitio.');
    }
    throw error;
  }
}

function downloadUrl(entries) {
  if (entries.length === 1 && entries[0].kind === 'file') return url('download', { path: entries[0].path });
  return url('zip', entries.map(entry => ['path', entry.path]));
}

function download(entries) {
  if (!entries.length) return;
  const address = downloadUrl(entries);
  if (entries.length > BATCH_ITEMS || address.length > ZIP_URL_BYTES) {
    // Antes no pasaba nada al pulsar: la petición era demasiado larga y el navegador la descartaba en silencio.
    get('file-message').textContent = 'Son demasiados elementos para un solo .zip. Selecciona menos o descarga la carpeta entera con su botón «.zip».';
    get('file-message').scrollIntoView({ block: 'nearest' });
    return;
  }
  const anchor = element('a');
  anchor.href = address;
  anchor.download = '';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

function fileName(entry) {
  if (entry.kind === 'folder') return folderLink(entry.path, entry.name, 'file-name');
  if (entry.preview) return control(entry.name, () => preview(entry), 'file-name');
  const name = element('span', 'file-name', entry.name);
  if (entry.kind === 'link') name.append(element('span', 'link-note', 'Enlace'));
  return name;
}

function actionMenu(entry) {
  const menu = element('details', 'row-menu');
  const summary = element('summary', 'menu-toggle', '⋮');
  summary.setAttribute('aria-label', 'Acciones de ' + entry.name);
  const options = element('div', 'menu-options');
  const entryAction = (label, handler) => control(label, () => {
    menu.open = false;
    handler();
  });
  if (entry.preview) options.append(entryAction('Vista previa', () => preview(entry)));
  options.append(
    entryAction(entry.kind === 'folder' ? 'Descargar (.zip)' : 'Descargar', () => download([entry])),
    entryAction('Compartir', () => void shareDialog([entry])),
    entryAction('Mover', () => moveDialog([entry])),
    entryAction('Renombrar', () => nameDialog(entry)),
    entryAction('Borrar', () => trashDialog([entry])),
  );
  menu.append(summary, options);
  return menu;
}

function listView() {
  const table = element('table', 'file-table');
  table.setAttribute('role', 'table');
  const head = table.createTHead().insertRow();
  const pick = element('th', 'check-column');
  pick.scope = 'col';
  const all = element('input', 'file-check');
  all.type = 'checkbox';
  all.id = 'select-all';
  all.setAttribute('aria-label', 'Seleccionar todos los elementos visibles');
  all.addEventListener('change', () => {
    selection.clear();
    if (all.checked) {
      for (const entry of currentEntries) if (entry.kind !== 'link') selection.set(entry.path, entry);
    }
    selectionActions();
  });
  pick.append(all);
  head.append(pick);
  for (const [className, label] of [
    ['name-column', 'Nombre'], ['size-column', 'Tamaño'], ['date-column', 'Fecha'],
    ['device-column', 'Dispositivo'], ['actions-column', 'Acciones'],
  ]) {
    const column = element('th', className, label);
    column.scope = 'col';
    head.append(column);
  }
  const body = table.createTBody();
  for (const entry of currentEntries) {
    const row = body.insertRow();
    row.dataset.item = entry.path;
    row.className = 'file-row';
    row.setAttribute('role', 'row');
    row.insertCell().append(fileCheck(entry));
    const name = row.insertCell();
    name.className = 'entry-name';
    const description = element('div', 'entry-description');
    description.append(fileName(entry));
    const location = entry.path.split('/').slice(0, -1).join('/');
    if (search.value.trim() && location !== currentPath) description.append(element('span', 'row-location', location || 'Home/Cloud'));
    description.append(element('span', 'mobile-meta', [sizeText(entry.size), dateFormat.format(entry.modified), entry.deviceName].filter(Boolean).join(' · ')));
    if (entry.metadata === 'kept') description.append(keptMetadata());
    name.append(badge(fileType(entry)), description);
    const size = row.insertCell();
    size.className = 'file-size desktop-meta';
    size.textContent = sizeText(entry.size);
    const date = row.insertCell();
    date.className = 'desktop-meta';
    date.textContent = dateFormat.format(entry.modified);
    const device = row.insertCell();
    device.className = 'desktop-meta';
    device.append(element('span', entry.deviceName ? 'device-chip' : '', entry.deviceName ?? '—'));
    const actions = row.insertCell();
    actions.className = 'entry-actions';
    if (entry.kind !== 'link') {
      actions.append(control(entry.kind === 'folder' ? '.zip' : 'Bajar', () => download([entry]), 'quick-download', 'download'), actionMenu(entry));
    }
  }
  return table;
}

function gridView() {
  const container = element('div', 'file-groups');
  for (const folderGroup of [true, false]) {
    const group = currentEntries.filter(entry => (entry.kind === 'folder') === folderGroup);
    if (!group.length) continue;
    const grid = element('div', folderGroup ? 'file-grid folders-grid' : 'file-grid');
    for (const entry of group) {
      const card = element('article', 'file-tile');
      card.dataset.item = entry.path;
      const previewPanel = element('div', 'tile-preview');
      if (entry.preview === 'image') {
        const image = element('img');
        image.alt = '';
        image.loading = 'lazy';
        image.src = url('preview', { path: entry.path });
        const open = control('', () => preview(entry), 'thumbnail-button');
        open.setAttribute('aria-label', 'Vista previa de ' + entry.name);
        open.append(image);
        previewPanel.append(open);
      } else {
        previewPanel.append(badge(fileType(entry)));
      }
      const details = element('div', 'tile-details');
      details.append(fileName(entry), element('span', 'tile-meta',
        [entry.kind === 'folder' ? 'Carpeta' : sizeText(entry.size), entry.deviceName].filter(Boolean).join(' · ')));
      if (search.value.trim()) details.append(element('span', 'row-location', entry.path.split('/').slice(0, -1).join('/') || 'Home/Cloud'));
      card.append(previewPanel, fileCheck(entry), details);
      if (entry.kind !== 'link') card.append(actionMenu(entry));
      grid.append(card);
    }
    container.append(element('h3', 'group-label', folderGroup ? 'Carpetas' : 'Archivos'), grid);
  }
  return container;
}

function emptyFiles() {
  const term = search.value.trim();
  const message = element('div', 'empty-files');
  message.append(element('span', 'empty-symbol'), element('h2', '', term ? 'Sin resultados para «' + term + '»' : 'Esta carpeta está vacía'));
  message.firstChild.append(icon(term ? 'search' : 'folder'));
  if (term) {
    message.append(element('p', 'muted', 'No hay elementos con ese nombre en esta carpeta ni en sus subcarpetas.'),
      control('Limpiar búsqueda', () => { search.value = ''; void loadFiles(); search.focus(); }));
  } else {
    const actions = element('div', 'explorer-actions');
    actions.append(control('Subir archivos', () => get('file-picker').click(), 'explorer-primary', 'upload'),
      control('Nueva carpeta', () => nameDialog(), '', 'folderPlus'));
    message.append(element('p', 'muted', 'Arrastra archivos o elige los que quieras guardar aquí.'), actions);
  }
  return message;
}

function renderFiles() {
  filesResult.replaceChildren(currentEntries.length ? (view === 'grid' ? gridView() : listView()) : emptyFiles());
  selectionActions();
}

async function loadFiles() {
  requestList?.abort();
  const request = new AbortController();
  requestList = request;
  const [sort, direction] = get('sort-files').value.split(':');
  try {
    const result = await call('list', { fields: { path: currentPath, q: search.value, sort, direction }, signal: request.signal });
    if (request.signal.aborted) return;
    currentEntries = result.entries;
    for (const path of selection.keys()) {
      if (!currentEntries.some(entry => entry.path === path)) selection.delete(path);
    }
    get('free-space').textContent = sizeText(result.freeBytes) + ' libres';
    get('free-space').hidden = false;
    renderFiles();
  } catch (error) {
    if (request.signal.aborted) return;
    currentEntries = [];
    selection.clear();
    filesResult.replaceChildren();
    selectionActions();
    get('file-message').textContent = error.message;
  }
}

function setupDialog(title, body, submit, action, className = '') {
  if (dialog.open) dialog.close();
  dialog.className = className;
  get('dialog-title').textContent = title;
  get('dialog-content').replaceChildren(body);
  get('dialog-error').textContent = '';
  get('dialog-footer').hidden = !action;
  get('dialog-confirm').textContent = submit;
  get('dialog-confirm').disabled = false;
  modalAction = action;
  dialog.showModal();
}

async function changed(message) {
  selection.clear();
  if (dialog.open) dialog.close();
  if (page === 'trash') get('trash-message').textContent = message;
  else get('file-message').textContent = message;
  await Promise.all([loadTrash(), page === 'files' ? loadFiles() : undefined]);
}

function nameDialog(entry) {
  const content = element('div', 'dialog-fields');
  const input = element('input', 'dialog-input');
  input.id = 'dialog-name';
  input.autofocus = true;
  input.required = true;
  input.value = entry?.name ?? '';
  const label = element('label', '', 'Nombre');
  label.htmlFor = input.id;
  content.append(label, input);
  if (entry) content.append(element('p', 'muted', 'Si ya existe ese nombre, se conservarán ambos elementos.'));
  setupDialog(entry ? 'Renombrar' : 'Nueva carpeta', content, entry ? 'Guardar' : 'Crear', async () => {
    const result = await call(entry ? 'rename' : 'folder', { body: { path: entry?.path ?? currentPath, name: input.value } });
    await changed(entry ? 'Nombre guardado: ' + result.name : 'Carpeta creada: ' + result.name);
  });
  input.select();
}

function moveDialog(entries) {
  if (!entries.length) return;
  const body = element('div', 'move-dialog');
  const tree = element('div', 'folder-tree', 'Cargando carpetas…');
  const current = element('p', 'move-destination');
  body.append(tree, current, element('p', 'muted', 'Si el nombre ya existe en el destino, se conservarán ambos elementos.'));
  let destination = '';
  let revision = 0;
  async function showFolders(path) {
    const version = ++revision;
    destination = path;
    current.textContent = 'Destino: ' + (path || 'Home/Cloud');
    get('dialog-confirm').disabled = true;
    try {
      const result = await call('list', { fields: { path } });
      if (version !== revision || !dialog.open || !tree.isConnected) return;
      tree.replaceChildren();
      if (path) tree.append(control('Volver a ' + folderName(path.split('/').slice(0, -1).join('/')),
        () => void showFolders(path.split('/').slice(0, -1).join('/')), 'folder-option', 'folder'));
      for (const folder of result.entries.filter(entry => entry.kind === 'folder')) {
        const button = control(folder.name, () => void showFolders(folder.path), 'folder-option', 'folder');
        button.disabled = entries.some(entry => folder.path === entry.path || folder.path.startsWith(entry.path + '/'));
        tree.append(button);
      }
      if (!tree.children.length) tree.append(element('p', 'muted', 'No hay subcarpetas.'));
      get('dialog-confirm').disabled = false;
    } catch (error) {
      if (version === revision) tree.textContent = error.message;
    }
  }
  setupDialog(entries.length === 1 ? 'Mover a…' : 'Mover ' + entries.length + ' elementos a…',
    body, 'Mover aquí', async () => {
      await inBatches('move', entries, { destination });
      await changed('Elementos movidos a ' + folderName(destination) + '.');
    });
  void showFolders('');
}

function trashDialog(entries) {
  if (!entries.length) return;
  setupDialog('Mover a la papelera',
    element('p', '', entries.length === 1 ? '«' + entries[0].name + '» se podrá restaurar durante 30 días.' :
      'Podrás restaurar estos ' + entries.length + ' elementos durante 30 días.'),
    'Mover a papelera', async () => {
      await inBatches('trash', entries);
      await changed('Elementos movidos a la papelera.');
    });
}

const sharesApi = '/panel/api/shares';
const expiries = [['1hour', 'Una hora'], ['1day', 'Un día'], ['1week', 'Una semana']];

async function shares(method = 'GET', path = '', body) {
  const response = await fetch(sharesApi + path, method === 'GET' ? {} : {
    method, headers: { 'X-Cloud-Panel': '1', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    throw new Error(failure?.error?.message ?? 'No se ha podido completar la acción.');
  }
  return response.status === 204 ? null : response.json();
}

function sharedNames(share) {
  if (share.count === 1) return share.names[0];
  return share.count + ' archivos: ' + share.names.join(', ') + (share.count > share.names.length ? '…' : '');
}

// El portapapeles moderno solo existe en páginas https, y el panel suele verse por http dentro de casa.
async function copyText(field) {
  try {
    await navigator.clipboard.writeText(field.value);
  } catch {
    field.select();
    document.execCommand('copy');
  }
}

function createdLinks(links) {
  const content = element('div', 'dialog-fields');
  content.append(element('p', '', 'Cópialo ahora: Cloud no guarda el enlace y no podrá volver a enseñártelo.'));
  for (const link of links) {
    const item = element('div', 'share-item');
    const field = element('input', 'dialog-input');
    field.readOnly = true;
    field.value = link.link;
    field.setAttribute('aria-label', 'Enlace de ' + sharedNames(link));
    field.addEventListener('focus', () => field.select());
    const copy = control('Copiar', async () => {
      await copyText(field);
      copy.replaceChildren('Copiado');
    }, 'explorer-primary');
    const row = element('div', 'share-row');
    row.append(field, copy);
    item.append(element('strong', '', sharedNames(link)), row,
      element('span', 'muted', sizeText(link.size) + ' · caduca el ' + dateFormat.format(link.expiresAt) + (link.burn ? ' · de un solo uso' : '')));
    content.append(item);
  }
  content.append(element('p', 'muted', 'Quien tenga el enlace puede descargar el archivo. Puedes cancelarlo desde «Enlaces».'));
  setupDialog(links.length === 1 ? 'Enlace creado' : links.length + ' enlaces creados', content, '', undefined);
}

async function shareDialog(entries) {
  if (!entries.length) return;
  const content = element('div', 'dialog-fields');
  content.append(element('p', 'muted', 'Comprobando…'));
  setupDialog('Compartir con un enlace', content, '', undefined);
  let status;
  try {
    status = await shares();
  } catch (error) {
    content.replaceChildren(element('p', '', error.message));
    return;
  }
  if (!dialog.open || !content.isConnected) return;
  if (!status.enabled) {
    content.replaceChildren(element('p', '', 'Compartir necesita salir por Tor, y este servidor no tiene un proxy de Tor configurado.'));
    return;
  }
  const expire = element('select', 'dialog-input');
  expire.id = 'share-expire';
  for (const [value, label] of expiries) {
    const option = element('option', '', label);
    option.value = value;
    expire.append(option);
  }
  expire.value = '1day';
  const expireLabel = element('label', '', 'El enlace dura');
  expireLabel.htmlFor = expire.id;
  const burn = element('input');
  burn.type = 'checkbox';
  burn.id = 'share-burn';
  const burnLabel = element('label', 'switch-row');
  burnLabel.htmlFor = burn.id;
  burnLabel.append(burn, element('span', '', 'De un solo uso: se destruye la primera vez que alguien lo abre'));
  const body = element('div', 'dialog-fields');
  body.append(
    element('p', '', entries.length === 1 ? '«' + entries[0].name + '»' : entries.length + ' elementos, juntos en un .zip'),
    expireLabel, expire, burnLabel,
    element('p', 'muted', 'Se cifra en tu Umbrel y sale por Tor hacia ' + new URL(status.service).host +
      ', que no puede leerlo. En cada enlace caben ' + numberFormat.format(status.linkBytes / 1e6) + ' MB; si hace falta, se reparte en varios.'),
  );
  setupDialog('Compartir con un enlace', body, 'Crear enlace', async () => {
    const button = get('dialog-confirm');
    button.textContent = 'Creando enlace…';
    try {
      const paths = withoutDescendants(entries.map(entry => entry.path));
      const result = await shares('POST', '', { paths, expire: expire.value, burn: burn.checked });
      selection.clear();
      selectionActions();
      createdLinks(result.links);
    } catch (error) {
      button.textContent = 'Crear enlace';
      throw error;
    }
  });
}

async function sharedDialog() {
  const content = element('div', 'dialog-fields');
  content.append(element('p', 'muted', 'Cargando…'));
  setupDialog('Enlaces compartidos', content, '', undefined);
  const message = element('p', 'feedback');
  message.setAttribute('role', 'status');
  async function show(text = '') {
    let status;
    try {
      status = await shares();
    } catch (error) {
      content.replaceChildren(element('p', '', error.message));
      return;
    }
    if (!dialog.open || !content.isConnected) return;
    content.replaceChildren();
    if (!status.enabled) content.append(element('p', '', 'Compartir necesita salir por Tor, y este servidor no tiene un proxy de Tor configurado.'));
    if (!status.shares.length) content.append(element('p', 'muted', 'No hay ningún enlace vivo.'));
    for (const share of status.shares) {
      const item = element('div', 'share-item');
      const cancel = control('Cancelar enlace', async () => {
        cancel.disabled = true;
        try {
          await shares('DELETE', '/' + share.id);
          await show('Enlace cancelado.');
        } catch (error) {
          cancel.disabled = false;
          message.textContent = error.message;
        }
      }, 'danger');
      const row = element('div', 'share-row');
      row.append(element('span', 'muted', sizeText(share.size) + ' · ' + share.host + ' · caduca el ' + dateFormat.format(share.expiresAt) +
        (share.burn ? ' · de un solo uso' : '')), cancel);
      item.append(element('strong', '', sharedNames(share)), row);
      content.append(item);
    }
    const service = element('input', 'dialog-input');
    service.id = 'share-service';
    service.type = 'url';
    service.value = status.service;
    service.spellcheck = false;
    const label = element('label', '', 'Servicio al que se suben (un PrivateBin con archivos adjuntos activados)');
    label.htmlFor = service.id;
    const save = control('Guardar servicio', async () => {
      save.disabled = true;
      try {
        service.value = (await shares('PUT', '/service', { service: service.value })).service;
        message.textContent = 'Servicio guardado. Los enlaces ya creados siguen donde estaban.';
      } catch (error) {
        message.textContent = error.message;
      } finally {
        save.disabled = false;
      }
    });
    const row = element('div', 'share-row');
    row.append(service, save);
    message.textContent = text;
    content.append(label, row, message);
  }
  await show();
}

const metadataLabels = { clean: 'Quitados', kept: 'Sin quitar: Cloud no sabe limpiar este archivo' };

function keptMetadata() {
  const chip = element('span', 'metadata-chip', 'Con metadatos');
  chip.title = 'Cloud no sabe quitar los metadatos de este archivo y lo ha guardado como llegó.';
  return chip;
}

function preview(entry) {
  if (!entry.preview) return;
  const layout = element('div', 'preview-layout');
  const stage = element('div', 'preview-stage preview-' + entry.preview);
  const meta = element('div', 'preview-meta');
  const src = url('preview', { path: entry.path });
  const description = element('dl');
  for (const [label, value] of [
    ['Tipo', typeLabels[entry.preview]], ['Tamaño', sizeText(entry.size)], ['Fecha', dateFormat.format(entry.modified)],
    ['Dispositivo', entry.deviceName ?? '—'], ['Metadatos', metadataLabels[entry.metadata] ?? '—'], ['Carpeta', entry.path.split('/').slice(0, -1).join('/') || 'Home/Cloud'],
  ]) description.append(element('dt', '', label), element('dd', '', value));
  const actions = element('div', 'preview-actions');
  actions.append(
    control('Descargar', () => download([entry]), 'explorer-primary', 'download'),
    control('Mover', () => moveDialog([entry]), '', 'folder'),
    control('Renombrar', () => nameDialog(entry)),
    control('Mover a papelera', () => trashDialog([entry]), 'danger', 'trash'),
  );
  meta.append(description, actions);
  if (entry.preview === 'text') {
    const pre = element('pre', 'text-preview', 'Cargando texto…');
    stage.append(pre);
    void fetch(src, entry.size > 65_536 ? { headers: { Range: 'bytes=0-65535' } } : {}).then(async response => {
      if (!response.ok) throw new Error();
      pre.textContent = await response.text() + (entry.size > 65_536 ? '\n\nVista previa de los primeros 64 KiB.' : '');
    }).catch(() => { pre.textContent = 'No se ha podido abrir la vista previa.'; });
  } else {
    const tag = { image: 'img', audio: 'audio', video: 'video', pdf: 'iframe' }[entry.preview];
    const media = element(tag);
    if (tag === 'img') media.alt = entry.name;
    if (tag === 'iframe') media.title = 'Vista previa de ' + entry.name;
    if (tag === 'audio' || tag === 'video') {
      media.controls = true;
      media.preload = 'metadata';
    }
    if (tag === 'audio') stage.append(badge('audio'));
    if (tag !== 'iframe') {
      // Archivo borrado o movido por detrás, o formato que el navegador no reproduce.
      media.addEventListener('error', () => {
        stage.replaceChildren(element('p', 'muted', 'No se ha podido abrir la vista previa. Prueba a descargar el archivo.'));
      }, { once: true });
    }
    media.src = src;
    stage.append(media);
  }
  layout.append(stage, meta);
  setupDialog(entry.name, layout, '', undefined, 'preview-dialog');
}

async function loadTrash() {
  try {
    const { entries } = await call('trash');
    const count = get('trash-count');
    count.textContent = String(entries.length);
    count.hidden = !entries.length;
    get('empty-trash').disabled = !entries.length;
    const body = get('trash-results');
    if (!entries.length) {
      const empty = element('div', 'empty-files');
      empty.append(badge('folder'), element('h2', '', 'La papelera está vacía'));
      body.replaceChildren(empty);
      return;
    }
    const table = element('table', 'file-table trash-table');
    const header = table.createTHead().insertRow();
    for (const label of ['Elemento', 'Tamaño', 'Ruta original', 'Borrado', 'Acción']) {
      const th = element('th', '', label);
      th.scope = 'col';
      header.append(th);
    }
    const rows = table.createTBody();
    for (const entry of entries) {
      const row = rows.insertRow();
      const name = row.insertCell();
      name.className = 'trash-entry-name';
      const details = element('div', 'entry-description');
      const origin = entry.damaged ? 'No se puede restaurar; se elimina al vaciar la papelera' : entry.original;
      details.append(element('strong', '', entry.name), element('span', 'mobile-meta', origin + ' · ' + dateFormat.format(entry.deletedAt)));
      name.append(badge(entry.kind), details);
      for (const value of [sizeText(entry.size), origin, dateFormat.format(entry.deletedAt)]) {
        const cell = row.insertCell();
        cell.className = 'desktop-meta';
        cell.textContent = value;
      }
      const action = row.insertCell();
      if (entry.damaged) continue;
      action.append(control('Restaurar', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          const restored = await call('restore', { body: { ids: [entry.id] } });
          await changed('Elemento restaurado: ' + restored.names[0]);
        } catch (error) {
          get('trash-message').textContent = error.message;
          button.disabled = false;
        }
      }, '', 'restore'));
    }
    body.replaceChildren(table);
  } catch (error) {
    get('trash-message').textContent = error.message;
  }
}

const queued = [];
let uploadActive = false;

function queueFiles(files) {
  if (!files.length) return;
  get('upload-tray').hidden = false;
  for (const file of files) {
    const item = { file, target: currentPath, cancelled: false };
    const row = element('div', 'upload-item');
    const label = element('strong', '', file.name);
    item.state = element('p', 'upload-state', 'En cola · ' + sizeText(file.size));
    item.progress = element('progress');
    item.progress.max = Math.max(1, file.size);
    item.progress.value = 0;
    item.progress.setAttribute('aria-label', 'Progreso de ' + file.name);
    item.cancel = control('Cancelar', () => {
      item.cancelled = true;
      item.xhr?.abort();
      item.state.textContent = 'Subida cancelada.';
      item.cancel.remove();
    });
    row.append(label, item.progress, item.state, item.cancel);
    get('upload-list').append(row);
    queued.push(item);
  }
  void uploadNext();
}

async function uploadNext() {
  if (uploadActive) return;
  uploadActive = true;
  try {
    for (const item of queued) {
      if (item.cancelled) continue;
      try {
        const response = await new Promise((resolve, reject) => {
          const xhr = item.xhr = new XMLHttpRequest();
          xhr.open('POST', url('upload', { path: item.target, name: item.file.name }));
          xhr.setRequestHeader('X-Cloud-Panel', '1');
          xhr.responseType = 'json';
          item.state.textContent = 'Subiendo a ' + folderName(item.target) + '…';
          xhr.upload.onprogress = event => {
            item.progress.value = event.loaded;
            item.state.textContent = sizeText(event.loaded) + ' de ' + sizeText(item.file.size);
          };
          xhr.onload = () => {
            if (xhr.status === 201) resolve(xhr.response);
            else if (xhr.status === 404) reject(new Error('La carpeta de destino ya no existe.'));
            else reject(new Error(xhr.response?.error?.message ?? 'No se ha podido subir el archivo.'));
          };
          xhr.onerror = () => reject(new Error('Se ha cortado la conexión.'));
          xhr.onabort = () => reject(new Error('Subida cancelada.'));
          xhr.send(item.file);
        });
        item.progress.value = item.progress.max;
        item.state.textContent = 'Guardado como ' + response.name;
        if (page === 'files' && currentPath === item.target) await loadFiles();
      } catch (error) {
        item.state.textContent = error.message;
        if (item.xhr?.status === 404) refreshAfterMissing();
      } finally {
        item.cancel.remove();
      }
    }
  } finally {
    queued.length = 0;
    uploadActive = false;
  }
}

function route() {
  requestList?.abort();
  clearTimeout(searchTimer);
  const [section, ...parts] = location.hash.slice(2).split('/');
  page = section === 'papelera' ? 'trash' : section === 'moviles' ? 'mobiles' : 'files';
  for (const tab of document.querySelectorAll('.section-nav a')) {
    if (tab.dataset.page === page) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  for (const name of ['files', 'trash', 'mobiles']) get(name + '-page').hidden = name !== page;
  if (page === 'trash') {
    void loadTrash();
    return;
  }
  if (page !== 'files') return;
  try {
    currentPath = parts.map(decodeURIComponent).join('/');
  } catch {
    currentPath = '';
  }
  get('file-message').textContent = '';
  search.value = '';
  selection.clear();
  currentEntries = [];
  filesResult.replaceChildren();
  selectionActions();
  crumbs(currentPath, get('breadcrumbs'));
  void loadFiles();
}

for (const slot of document.querySelectorAll('[data-icon]')) slot.append(icon(slot.dataset.icon));
window.addEventListener('hashchange', route);
search.addEventListener('input', () => {
  get('file-message').textContent = '';
  selection.clear();
  selectionActions();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadFiles, 180);
});
get('sort-files').addEventListener('change', () => void loadFiles());
for (const mode of ['list', 'grid']) {
  get('show-' + mode).addEventListener('click', () => {
    view = mode;
    get('show-list').setAttribute('aria-pressed', String(mode === 'list'));
    get('show-grid').setAttribute('aria-pressed', String(mode === 'grid'));
    renderFiles();
  });
}
get('clear-selection').addEventListener('click', () => { selection.clear(); selectionActions(); });
get('selection-download').addEventListener('click', () => download([...selection.values()]));
get('selection-share').addEventListener('click', () => void shareDialog([...selection.values()]));
get('shared-links').addEventListener('click', () => void sharedDialog());
get('selection-move').addEventListener('click', () => moveDialog([...selection.values()]));
get('selection-rename').addEventListener('click', () => { if (selection.size === 1) nameDialog(selection.values().next().value); });
get('selection-trash').addEventListener('click', () => trashDialog([...selection.values()]));
get('new-folder').addEventListener('click', () => nameDialog());
get('choose-files').addEventListener('click', () => get('file-picker').click());
get('file-picker').addEventListener('change', event => {
  queueFiles([...event.currentTarget.files]);
  event.currentTarget.value = '';
});
get('empty-trash').addEventListener('click', () => setupDialog(
  'Vaciar papelera', element('p', '', 'Los elementos de la papelera se eliminarán definitivamente.'),
  'Vaciar papelera', async () => { await call('empty', { body: {} }); await changed('Papelera vaciada.'); },
));
get('dialog-close').addEventListener('click', () => dialog.close());
get('dialog-cancel').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => { if (!dialog.open) get('dialog-content').replaceChildren(); });
get('file-dialog-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!modalAction) return;
  const button = get('dialog-confirm');
  button.disabled = true;
  get('dialog-error').textContent = '';
  try {
    await modalAction();
  } catch (error) {
    get('dialog-error').textContent = error.message;
    button.disabled = false;
  }
});
get('close-upload-tray').addEventListener('click', () => { get('upload-tray').hidden = true; });
document.addEventListener('click', event => {
  for (const menu of document.querySelectorAll('.row-menu[open]')) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  for (const menu of document.querySelectorAll('.row-menu[open]')) {
    menu.open = false;
    if (menu.contains(document.activeElement)) menu.querySelector('summary').focus();
  }
});
let dragDepth = 0;
const draggingFiles = event => event.dataTransfer?.types.includes('Files');
document.addEventListener('dragenter', event => {
  if (!draggingFiles(event) || page !== 'files') return;
  dragDepth++;
  get('drop-destination').textContent = 'Se guardarán en ' + folderName(currentPath) + '.';
  get('drop-layer').hidden = false;
});
document.addEventListener('dragover', event => {
  if (draggingFiles(event)) event.preventDefault();
});
document.addEventListener('dragleave', () => {
  if (dragDepth > 0 && --dragDepth === 0) get('drop-layer').hidden = true;
});
document.addEventListener('drop', event => {
  if (!draggingFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  get('drop-layer').hidden = true;
  if (page !== 'files') return;
  // Una carpeta soltada llega como un «archivo» que no se puede leer: antes fallaba con «Se ha cortado la conexión».
  const items = [...event.dataTransfer.items ?? []].filter(item => item.kind === 'file');
  const folders = items.filter(item => item.webkitGetAsEntry?.()?.isDirectory).length;
  const files = items.length ? items.filter(item => !item.webkitGetAsEntry?.()?.isDirectory).map(item => item.getAsFile()).filter(Boolean)
    : [...event.dataTransfer.files];
  if (folders) get('file-message').textContent = 'Las carpetas no se pueden subir arrastrándolas. Crea la carpeta aquí y suelta dentro sus archivos.';
  queueFiles(files);
});
// Una subida a medias se pierde al salir: el navegador pregunta antes de cerrar o recargar.
window.addEventListener('beforeunload', event => {
  if (!uploadActive) return;
  event.preventDefault();
  event.returnValue = '';
});
route();
void loadTrash();
