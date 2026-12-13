// @ts-check
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const list = $('list');
  const detail = $('detail');
  /** @type {any[]} */ let versions = [];
  let sel = -1;
  let mode = 'git';

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmt = (ms) => {
    const d = new Date(ms);
    return d.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };
  const ago = (ms) => {
    const s = (Date.now() - ms) / 1000;
    if (s < 60) return 'just now';
    const units = [[60, 'minute'], [24, 'hour'], [30, 'day'], [12, 'month'], [Infinity, 'year']];
    let v = s / 60;
    for (const [size, name] of units) {
      if (v < /** @type {number} */ (size)) { const n = Math.floor(v); return `${n} ${name}${n === 1 ? '' : 's'} ago`; }
      v /= /** @type {number} */ (size);
    }
    return '';
  };
  const icon = (v) => ({ git: 'git-commit', local: 'save', current: 'file', uncommitted: 'edit' })[v.kind];

  function setTabs() {
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.getAttribute('data-mode') === mode));
  }

  function renderList(note) {
    if (!versions.length) {
      list.innerHTML = `<div class="note">${esc(note || 'No history for these lines.')}</div>`;
      detail.innerHTML = '';
      return;
    }
    list.innerHTML =
      versions
        .map((v, i) => {
          const add = v.diff.filter((d) => d.t === '+').length;
          const del = v.diff.filter((d) => d.t === '-').length;
          const who = v.kind === 'git' ? `${esc(v.author)} · ${v.hash.slice(0, 8)}` : v.kind === 'local' ? 'Local history' : v.kind === 'uncommitted' ? 'Not committed' : 'Editor contents';
          return `<div class="ver" data-i="${i}" title="Double-click to open the file as it was in this version">
            <span class="codicon codicon-${icon(v)}"></span>
            <div class="txt"><div class="t1">${esc(v.title)}</div><div class="t2">${fmt(v.time)} · ${ago(v.time)} · ${who}</div></div>
            <span class="stat">${add ? `<span class="add">+${add}</span> ` : ''}${del ? `<span class="del">−${del}</span>` : ''}</span></div>`;
        })
        .join('') + (note ? `<div class="hint">${esc(note)}</div>` : '') + '<div class="hint">Double-click a version to open the whole file as it was then.</div>';
    select(Math.min(Math.max(sel, 0), versions.length - 1), false);
  }

  function select(i, scroll) {
    if (i < 0 || i >= versions.length) return;
    sel = i;
    list.querySelectorAll('.ver.sel').forEach((e) => e.classList.remove('sel'));
    const el = list.querySelector(`.ver[data-i="${i}"]`);
    el?.classList.add('sel');
    if (scroll) el?.scrollIntoView({ block: 'nearest' });
    renderDetail(versions[i]);
  }

  function renderDetail(v) {
    const lines = v.diff.length
      ? v.diff.map((d) => `<div class="${d.t === '+' ? 'p' : d.t === '-' ? 'm' : ''}"><span class="g">${d.t === ' ' ? '' : d.t === '-' ? '−' : '+'}</span>${esc(d.text) || ' '}</div>`).join('')
      : '<div class="note">The selected lines are empty in this version.</div>';
    const meta = v.kind === 'git'
      ? `${esc(v.author)} · ${fmt(v.time)} · <a data-copy="${v.hash}" title="Copy commit hash">${v.hash.slice(0, 10)}</a>`
      : `${fmt(v.time)} · ${ago(v.time)}`;
    const canCompare = v.kind === 'git' || v.kind === 'local';
    detail.innerHTML = `<div class="head">
        <span class="title" title="${esc(v.title)}">${esc(v.title)}</span>
        <button data-act="open" title="Open the whole file as it was in this version (or double-click the version)"><span class="codicon codicon-go-to-file"></span> Open File</button>
        ${canCompare ? '<button data-act="compare" title="Compare this whole version with the current file"><span class="codicon codicon-diff"></span> Compare with Current</button>' : ''}
        <div class="meta">${meta} · lines ${v.start}–${v.end}</div>
      </div><pre class="diff">${lines}</pre>`;
  }

  list.addEventListener('mousedown', (e) => {
    const el = /** @type {HTMLElement} */ (e.target).closest('.ver');
    if (el) select(Number(el.getAttribute('data-i')), false);
  });
  list.addEventListener('dblclick', (e) => {
    const el = /** @type {HTMLElement} */ (e.target).closest('.ver');
    if (el) vscode.postMessage({ type: 'open', id: versions[Number(el.getAttribute('data-i'))].id });
  });
  list.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); select(sel + 1, true); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); select(sel - 1, true); }
    else if (e.key === 'Enter' && versions[sel]) { e.preventDefault(); vscode.postMessage({ type: 'open', id: versions[sel].id }); }
  });
  detail.addEventListener('click', (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    const act = t.closest('button')?.getAttribute('data-act');
    if (act && versions[sel]) vscode.postMessage({ type: act, id: versions[sel].id });
    const copy = t.getAttribute('data-copy');
    if (copy) vscode.postMessage({ type: 'copyHash', hash: copy });
  });
  document.querySelectorAll('#tabs button').forEach((b) =>
    b.addEventListener('click', () => {
      const m = b.getAttribute('data-mode');
      if (m && m !== mode) { sel = 0; vscode.postMessage({ type: 'mode', mode: m }); }
    }),
  );
  $('split').addEventListener('mousedown', (e) => {
    e.preventDefault();
    const move = (ev) => { list.style.width = Math.max(200, Math.min(window.innerWidth - 250, ev.clientX)) + 'px'; };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'loading') {
      mode = data.mode; setTabs();
      $('where').textContent = data.where;
      list.innerHTML = `<div class="loading"><span class="codicon codicon-loading spin"></span> Loading ${mode === 'git' ? 'Git' : 'local'} history…</div>`;
      detail.innerHTML = '';
    } else if (data.type === 'versions') {
      mode = data.mode; setTabs();
      $('where').textContent = data.where;
      versions = data.versions;
      renderList(data.note);
      list.focus();
    }
  });
  vscode.postMessage({ type: 'ready' });
})();
