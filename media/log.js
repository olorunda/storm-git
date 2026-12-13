// @ts-check
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const rowsEl = $('rows');
  const listEl = $('list');
  const detailsEl = $('details');
  const moreEl = $('more');
  const menuEl = $('menu');
  const statusEl = $('status');
  const textEl = /** @type {HTMLInputElement} */ ($('text'));
  const branchEl = /** @type {HTMLInputElement} */ ($('branch'));
  const authorEl = /** @type {HTMLInputElement} */ ($('author'));
  const pathChip = $('pathChip');

  const LANE = 14, H = 24, R = 4;
  const COLORS = ['#4c9aff', '#3fb950', '#e5a50a', '#f778ba', '#a371f7', '#39c5cf', '#ff7b72', '#d29922', '#8b949e', '#56d364'];

  /** @type {any[]} */ let rows = [];
  let selected = -1;
  let hasMore = false;
  let loading = false;
  let showGraph = true;
  let graphWidth = 0;
  let filter = { branch: '', text: '', author: '', path: '' };
  /** @type {any} */ let currentDetails = null;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  function fmtDate(sec) {
    const d = new Date(sec * 1000);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const y = new Date(now); y.setDate(now.getDate() - 1);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (sameDay) return 'Today ' + time;
    if (d.toDateString() === y.toDateString()) return 'Yesterday ' + time;
    return d.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) + ' ' + time;
  }

  function refsHtml(refs) {
    if (!refs) return '';
    return refs.split(', ').map((r) => {
      if (r.startsWith('HEAD -> ')) return `<span class="ref head">${esc(r.slice(8))}</span>`;
      if (r === 'HEAD') return `<span class="ref head">HEAD</span>`;
      if (r.startsWith('tag: ')) return `<span class="ref tag">${esc(r.slice(5))}</span>`;
      if (r.includes('/')) return `<span class="ref remote">${esc(r)}</span>`;
      return `<span class="ref local">${esc(r)}</span>`;
    }).join('');
  }

  function graphSvg(g) {
    if (!g) return '';
    const w = graphWidth * LANE + 8;
    const X = (l) => 7 + l * LANE;
    let paths = '';
    for (const [x1, y1, x2, y2, c] of g.segs) {
      const ax = X(x1), ay = y1 * H, bx = X(x2), by = y2 * H;
      const col = COLORS[c % COLORS.length];
      const d = ax === bx ? `M${ax} ${ay}L${bx} ${by}` : `M${ax} ${ay}C${ax} ${(ay + by) / 2} ${bx} ${(ay + by) / 2} ${bx} ${by}`;
      paths += `<path d="${d}" stroke="${col}" stroke-width="2" fill="none"/>`;
    }
    const col = COLORS[g.color % COLORS.length];
    paths += `<circle cx="${X(g.col)}" cy="${H / 2}" r="${R}" fill="${col}" stroke="var(--vscode-editor-background)" stroke-width="1.5"/>`;
    return `<svg width="${w}" height="${H}">${paths}</svg>`;
  }

  function rowHtml(r, i) {
    const isHead = r.refs && /(^|, )HEAD( ->|$|,)/.test(r.refs);
    return `<tr data-i="${i}" class="${i === selected ? 'selected' : ''} ${isHead ? 'head' : ''}">` +
      (showGraph ? `<td class="graph" style="width:${graphWidth * LANE + 8}px">${graphSvg(r.graph)}</td>` : '') +
      `<td class="subject" title="${esc(r.subject)}">${refsHtml(r.refs)}${esc(r.subject)}</td>` +
      `<td class="author" title="${esc(r.email)}">${esc(r.author)}</td>` +
      `<td class="date">${fmtDate(r.date)}</td>` +
      `<td class="hash">${r.hash.slice(0, 8)}</td></tr>`;
  }

  function render() {
    graphWidth = Math.min(30, rows.reduce((m, r) => Math.max(m, r.graph ? r.graph.width : 0), 1));
    rowsEl.innerHTML = rows.map(rowHtml).join('');
    moreEl.textContent = hasMore ? 'Scroll to load more…' : rows.length ? '' : 'No commits match the filter';
    statusEl.textContent = `${rows.length}${hasMore ? '+' : ''} commits`;
  }

  function select(i, scroll) {
    if (i < 0 || i >= rows.length) return;
    rowsEl.querySelector('tr.selected')?.classList.remove('selected');
    selected = i;
    const tr = rowsEl.querySelector(`tr[data-i="${i}"]`);
    tr?.classList.add('selected');
    if (scroll) tr?.scrollIntoView({ block: 'nearest' });
    vscode.postMessage({ type: 'select', hash: rows[i].hash });
  }

  function renderDetails(d) {
    currentDetails = d;
    const [subject, ...rest] = d.body.split('\n');
    const author = `${esc(d.author)} &lt;${esc(d.email)}&gt;`;
    const committer = d.committer !== d.author ? `<div class="meta">Committed by ${esc(d.committer)} on ${fmtDate(d.commitDate)}</div>` : '';
    const parents = d.parents.map((p) => `<a data-hash="${p}">${p.slice(0, 8)}</a>`).join(', ');
    const files = d.files.map((f, i) => {
      const parts = f.path.split('/');
      const name = parts.pop();
      return `<li data-f="${i}" title="${esc(f.origPath ? f.origPath + ' → ' + f.path : f.path)}"><span class="st ${f.status}">${f.status}</span><span class="name">${esc(name)}</span><span class="dir">${esc(parts.join('/'))}</span></li>`;
    }).join('');
    detailsEl.innerHTML =
      `<h3>${esc(subject)}</h3>` +
      (rest.join('\n').trim() ? `<div class="body">${esc(rest.join('\n').trim())}</div>` : '') +
      `<div class="meta"><a data-copy="${d.hash}" title="Copy hash">${d.hash.slice(0, 10)}</a> by ${author}</div>` +
      `<div class="meta">${fmtDate(d.date)}</div>${committer}` +
      (parents ? `<div class="meta">Parents: ${parents}</div>` : '') +
      (d.refs ? `<div class="meta">${refsHtml(d.refs)}</div>` : '') +
      `<div class="section">${d.files.length} file${d.files.length === 1 ? '' : 's'} changed</div><ul class="files">${files}</ul>` +
      (d.containedIn.length ? `<div class="section">In ${d.containedIn.length + d.moreBranches} branch(es)</div><div class="branches">${d.containedIn.map(esc).join(', ')}${d.moreBranches ? ` and ${d.moreBranches} more` : ''}</div>` : '');
  }

  let fileClickTimer = 0;
  detailsEl.addEventListener('dblclick', (e) => {
    const li = /** @type {HTMLElement} */ (e.target).closest('li[data-f]');
    if (!li || !currentDetails) return;
    clearTimeout(fileClickTimer);
    const f = currentDetails.files[Number(li.getAttribute('data-f'))];
    vscode.postMessage({ type: 'openFileContent', hash: currentDetails.hash, path: f.path });
  });

  detailsEl.addEventListener('click', (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    const li = t.closest('li[data-f]');
    if (li && currentDetails) {
      // Single click shows the diff; wait briefly so a double-click can open the file content instead.
      const f = currentDetails.files[Number(li.getAttribute('data-f'))];
      const d = currentDetails;
      clearTimeout(fileClickTimer);
      if (e.detail > 1) return;
      fileClickTimer = setTimeout(() => vscode.postMessage({ type: 'openFile', hash: d.hash, parent: d.parents[0] || '', file: f }), 250);
      return;
    }
    const copy = t.getAttribute('data-copy');
    if (copy) vscode.postMessage({ type: 'action', action: 'copyHash', hash: copy });
    const hash = t.getAttribute('data-hash');
    if (hash) {
      const i = rows.findIndex((r) => r.hash === hash);
      if (i >= 0) select(i, true);
    }
  });

  rowsEl.addEventListener('mousedown', (e) => {
    const tr = /** @type {HTMLElement} */ (e.target).closest('tr');
    if (tr) select(Number(tr.getAttribute('data-i')), false);
  });

  // Double-click a commit: open the file (the path filter's file, or the commit's changed file) as it was then.
  rowsEl.addEventListener('dblclick', (e) => {
    const tr = /** @type {HTMLElement} */ (e.target).closest('tr');
    if (!tr) return;
    const row = rows[Number(tr.getAttribute('data-i'))];
    if (row) vscode.postMessage({ type: 'openFileContent', hash: row.hash, path: filter.path || undefined });
  });

  listEl.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); select(selected + 1, true); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); select(Math.max(0, selected - 1), true); }
    else if (e.key === 'Home') { e.preventDefault(); select(0, true); }
    else if (e.key === 'End') { e.preventDefault(); select(rows.length - 1, true); }
  });

  listEl.addEventListener('scroll', () => {
    if (hasMore && !loading && listEl.scrollTop + listEl.clientHeight > listEl.scrollHeight - 300) {
      loading = true;
      moreEl.textContent = 'Loading…';
      vscode.postMessage({ type: 'loadMore' });
    }
  });

  // ---- context menu
  function showMenu(x, y, row) {
    const isHead = currentDetails && currentDetails.hash === row.hash ? currentDetails.isHead : /(^|, )HEAD( ->|$|,)/.test(row.refs || '');
    const items = [
      ['copyHash', 'Copy Revision Number'],
      ['createPatch', 'Create Patch...'],
      ['cherryPick', 'Cherry-Pick'],
      '-',
      ['checkout', 'Checkout Revision'],
      ['diffWorkingTree', 'Show Diff with Local'],
      '-',
      ...(isHead ? [['undoCommit', 'Undo Commit...'], ['editMessage', 'Edit Commit Message...']] : []),
      ['reset', 'Reset Current Branch to Here...'],
      ['revert', 'Revert Commit'],
      '-',
      ['newBranch', 'New Branch...'],
      ['newTag', 'New Tag...'],
    ];
    menuEl.innerHTML = items.map((it) => (it === '-' ? '<div class="sep"></div>' : `<div class="item" data-a="${it[0]}">${it[1]}</div>`)).join('');
    menuEl.classList.remove('hidden');
    const r = menuEl.getBoundingClientRect();
    menuEl.style.left = Math.min(x, window.innerWidth - r.width - 4) + 'px';
    menuEl.style.top = Math.min(y, window.innerHeight - r.height - 4) + 'px';
    menuEl.onclick = (e) => {
      const a = /** @type {HTMLElement} */ (e.target).getAttribute('data-a');
      if (a) vscode.postMessage({ type: 'action', action: a, hash: row.hash, subject: row.subject });
      hideMenu();
    };
  }
  const hideMenu = () => menuEl.classList.add('hidden');
  window.addEventListener('click', (e) => { if (!menuEl.contains(/** @type {Node} */ (e.target))) hideMenu(); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideMenu(); });
  rowsEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const tr = /** @type {HTMLElement} */ (e.target).closest('tr');
    if (!tr) return;
    const i = Number(tr.getAttribute('data-i'));
    if (i !== selected) select(i, false);
    showMenu(e.clientX, e.clientY, rows[i]);
  });

  // ---- splitter
  const splitter = $('splitter');
  splitter.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const move = (ev) => {
      const w = Math.max(200, Math.min(window.innerWidth - 250, window.innerWidth - ev.clientX));
      detailsEl.style.width = w + 'px';
    };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  // ---- filters
  function sendFilter() {
    filter = { ...filter, text: textEl.value.trim(), branch: branchEl.value.trim(), author: authorEl.value.trim() };
    vscode.postMessage({ type: 'filter', filter });
  }
  textEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendFilter(); });
  textEl.addEventListener('search', sendFilter);
  authorEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendFilter(); });
  branchEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendFilter(); });
  branchEl.addEventListener('change', sendFilter);
  pathChip.addEventListener('click', () => { filter.path = ''; sendFilter(); });
  $('clear').addEventListener('click', () => {
    textEl.value = branchEl.value = authorEl.value = '';
    filter = { branch: '', text: '', author: '', path: '' };
    vscode.postMessage({ type: 'filter', filter });
  });
  $('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));

  window.addEventListener('message', ({ data }) => {
    switch (data.type) {
      case 'filter':
        filter = data.filter;
        textEl.value = filter.text; branchEl.value = filter.branch; authorEl.value = filter.author;
        pathChip.textContent = filter.path ? `Path: ${filter.path}  ✕` : '';
        pathChip.title = 'Click to clear the path filter';
        pathChip.classList.toggle('hidden', !filter.path);
        break;
      case 'branches':
        $('branches').innerHTML = data.branches.map((b) => `<option value="${esc(b)}">`).join('');
        break;
      case 'rows': {
        loading = false;
        showGraph = data.showGraph;
        hasMore = data.hasMore;
        const prevHash = selected >= 0 && rows[selected] ? rows[selected].hash : undefined;
        rows = data.append ? rows.concat(data.rows) : data.rows;
        if (!data.append) {
          const want = data.select || prevHash;
          selected = want ? rows.findIndex((r) => r.hash === want || r.hash.startsWith(want)) : -1;
        }
        render();
        if (!data.append) {
          if (selected < 0 && rows.length) selected = 0;
          if (selected >= 0) select(selected, true);
          else detailsEl.innerHTML = '<div class="empty">No commits</div>';
        }
        break;
      }
      case 'details':
        renderDetails(data.details);
        break;
      case 'error':
        loading = false;
        rows = [];
        rowsEl.innerHTML = '';
        moreEl.innerHTML = `<div class="error">${esc(data.message)}</div>`;
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
