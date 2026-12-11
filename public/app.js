const state = {
  clips: [],
  busy: false,
};

const $ = (sel, root = document) => root.querySelector(sel);

const els = {
  dropzone: $('#dropzone'),
  fileInput: $('#fileInput'),
  queue: $('#queue'),
  list: $('#clipList'),
  empty: $('#empty'),
  stat: $('#stat'),
  refresh: $('#refresh'),
  toast: $('#toast'),
  dialog: $('#playerDialog'),
  player: $('#player'),
  playerTitle: $('#playerTitle'),
  playerMeta: $('#playerMeta'),
  playerDownload: $('#playerDownload'),
  playerClose: $('#playerClose'),
  template: $('#clipTemplate'),
};

function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString();
}

function toast(message, isError = false) {
  els.toast.textContent = message;
  els.toast.classList.toggle('error', isError);
  els.toast.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => els.toast.classList.add('hidden'), isError ? 6000 : 3000);
}

async function fetchClips() {
  try {
    const res = await fetch('/api/clips', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.clips = data.clips || [];
    render();
  } catch (err) {
    toast(`读取列表失败：${err.message}`, true);
  }
}

function render() {
  els.list.textContent = '';
  els.empty.classList.toggle('hidden', state.clips.length > 0);
  els.stat.textContent = `${state.clips.length} 个片段`;
  const frag = document.createDocumentFragment();
  for (const clip of state.clips) frag.appendChild(renderClip(clip));
  els.list.appendChild(frag);
}

function renderClip(clip) {
  const node = els.template.content.firstElementChild.cloneNode(true);
  $('.clip-name', node).textContent = clip.name;
  $('.clip-sub', node).textContent = `${fmtBytes(clip.size)} · ${fmtTime(clip.createdAt)}`;
  const badges = $('.clip-badges', node);
  if (clip.faststart) {
    badges.appendChild(badge('moov 前置（原样）', 'fast'));
  } else {
    badges.appendChild(badge('虚拟 moov 前置', 'rewritten'));
  }
  if (clip.sha256) badges.appendChild(badge(`sha256 ${clip.sha256.slice(0, 12)}…`));

  $('.play', node).addEventListener('click', () => openPlayer(clip));

  const dl = $('.dl', node);
  dl.href = `/api/clips/${encodeURIComponent(clip.id)}/download`;
  dl.setAttribute('download', clip.name);

  $('.del', node).addEventListener('click', () => deleteClip(clip, node));
  return node;
}

function badge(text, kind) {
  const span = document.createElement('span');
  span.className = `badge ${kind || ''}`.trim();
  span.textContent = text;
  return span;
}

function openPlayer(clip) {
  els.playerTitle.textContent = clip.name;
  els.playerMeta.textContent = `${fmtBytes(clip.size)} · ${clip.faststart ? 'moov 已前置' : 'moov 原在末尾，按前置布局串流'} · 可拖动进度条`;
  els.playerDownload.href = `/api/clips/${encodeURIComponent(clip.id)}/download`;
  els.playerDownload.setAttribute('download', clip.name);
  els.player.src = `/api/clips/${encodeURIComponent(clip.id)}/file`;
  els.dialog.showModal();
  els.player.play().catch(() => {});
}

els.playerClose.addEventListener('click', () => els.dialog.close());
els.dialog.addEventListener('close', () => {
  els.player.pause();
  els.player.removeAttribute('src');
  els.player.load();
  els.dialog.querySelector('.player-meta').textContent = '';
});
els.dialog.addEventListener('click', (ev) => {
  if (ev.target === els.dialog) els.dialog.close();
});

async function deleteClip(clip, node) {
  if (!window.confirm(`删除片段“${clip.name}”？正在进行的播放会先读完再释放空间。`)) return;
  node.querySelector('.del').disabled = true;
  try {
    const res = await fetch(`/api/clips/${encodeURIComponent(clip.id)}`, { method: 'DELETE' });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.reason || `HTTP ${res.status}`);
    }
    toast('片段已删除');
    await fetchClips();
  } catch (err) {
    node.querySelector('.del').disabled = false;
    toast(`删除失败：${err.message}`, true);
  }
}

// ---- Upload ---------------------------------------------------------------

function queueRow(name) {
  const li = document.createElement('li');
  const label = document.createElement('span');
  label.className = 'q-name';
  label.textContent = name;
  const status = document.createElement('span');
  status.className = 'q-state';
  status.textContent = '等待上传…';
  li.append(label, status);
  els.queue.appendChild(li);
  return status;
}

function uploadOne(file) {
  return new Promise((resolve) => {
    const status = queueRow(file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/clips`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) {
        status.textContent = `上传中 ${fmtBytes(ev.loaded)}`;
        return;
      }
      const pct = Math.floor((ev.loaded / ev.total) * 100);
      status.textContent = `上传中 ${pct}%`;
    };
    xhr.upload.onload = () => {
      status.textContent = '校验中…';
    };
    xhr.onload = () => {
      const row = status.parentElement;
      let body = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* non-JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        row.classList.add('ok');
        status.textContent = '已入库 ✓';
        setTimeout(() => row.remove(), 2500);
        resolve({ ok: true });
      } else {
        row.classList.add('err');
        const reason = body?.reason || `HTTP ${xhr.status}`;
        const at = body?.byteOffset !== undefined && body?.byteOffset !== null ? `（字节 ${body.byteOffset}）` : '';
        status.textContent = `失败：${reason}${at}`;
        resolve({ ok: false, error: reason });
      }
    };
    xhr.onerror = () => {
      status.parentElement.classList.add('err');
      status.textContent = '网络错误，上传失败';
      resolve({ ok: false, error: 'network' });
    };
    xhr.onabort = () => {
      status.parentElement.classList.add('err');
      status.textContent = '已取消';
      resolve({ ok: false, error: 'aborted' });
    };
    xhr.send(file);
  });
}

async function handleFiles(files) {
  const list = Array.from(files || []);
  if (list.length === 0 || state.busy) return;
  state.busy = true;
  els.dropzone.classList.remove('dragging');
  let failures = 0;
  for (const file of list) {
    const result = await uploadOne(file);
    if (!result.ok) failures += 1;
  }
  state.busy = false;
  if (failures === 0) toast('上传完成');
  else toast(`${failures} 个文件未能入库，详见上传队列`, true);
  await fetchClips();
}

els.dropzone.addEventListener('click', () => els.fileInput.click());
els.dropzone.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' || ev.key === ' ') {
    ev.preventDefault();
    els.fileInput.click();
  }
});
els.fileInput.addEventListener('change', () => {
  handleFiles(els.fileInput.files);
  els.fileInput.value = '';
});

for (const type of ['dragenter', 'dragover']) {
  els.dropzone.addEventListener(type, (ev) => {
    ev.preventDefault();
    els.dropzone.classList.add('dragging');
  });
}
for (const type of ['dragleave', 'dragend']) {
  els.dropzone.addEventListener(type, (ev) => {
    ev.preventDefault();
    if (type === 'dragleave' && els.dropzone.contains(ev.relatedTarget)) return;
    els.dropzone.classList.remove('dragging');
  });
}
els.dropzone.addEventListener('drop', (ev) => {
  ev.preventDefault();
  els.dropzone.classList.remove('dragging');
  handleFiles(ev.dataTransfer?.files);
});

els.refresh.addEventListener('click', () => fetchClips());

fetchClips();
