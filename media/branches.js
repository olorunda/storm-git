// @ts-check
(function () {
  const vscode = acquireVsCodeApi();
  const listEl = /** @type {HTMLElement} */ (document.getElementById('list'));
  const menusEl = /** @type {HTMLElement} */ (document.getElementById('menus'));
  const searchEl = /** @type {HTMLInputElement} */ (document.getElementById('search'));

  const saved = vscode.getState() || {};
  /** @type {Record<string, boolean>} */
  const expanded = Object.assign({ recent: true, local: false, remote: true }, saved.expanded || {});
  /** @type {any} */ let data = null;
  /** @type {any[]} */ let rows = [];
  let sel = -1;
  /** @type {{ el: HTMLElement, items: any[], sel: number, ref: string, trackedBy?: string, rowIndex?: number }[]} */
  let menus = [];
  /** @type {number | undefined} */ let hoverTimer;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const save = () => vscode.setState({ expanded });

  // ------------------------------------------------------------------ rows model

  function buildRows() {
    const out = [];
    if (!data) return out;
    const q = searchEl.value.trim().toLowerCase();
    const k = data.keys;
    const top = [
      { kind: 'top', id: 'update', icon: 'arrow-down', label: 'Update Project...', shortcut: k.update },
      { kind: 'top', id: 'commit', icon: 'git-commit', label: 'Commit...', shortcut: k.commit },
      { kind: 'top', id: 'push', icon: 'arrow-up', label: 'Push...', shortcut: k.push },
      { kind: 'sep' },
      { kind: 'top', id: 'newBranch', icon: 'add', label: 'New Branch...', shortcut: k.newBranch },
      { kind: 'top', id: 'checkoutRev', icon: 'blank', label: 'Checkout Tag or Revision...' },
      { kind: 'sep' },
    ];
    const byName = new Map(data.refs.map((r) => [r.fullName, r]));
    const favFirst = (a, b) => Number(b.favorite) - Number(a.favorite) || a.name.localeCompare(b.name);
    const locals = data.refs.filter((r) => r.type === 'local');
    const remotes = data.refs.filter((r) => r.type === 'remote');

    if (q) {
      // Search mode: matching actions, then a flat list of matching branches.
      const match = (s) => fuzzy(s.toLowerCase(), q);
      out.push(...top.filter((t) => t.kind === 'top' && match(t.label)));
      // Exact substring matches rank above loose (fuzzy) ones, then favorites, then name.
      const rank = (a, b) => Number(b.name.toLowerCase().includes(q)) - Number(a.name.toLowerCase().includes(q)) || favFirst(a, b);
      const ls = locals.filter((r) => match(r.name)).sort(rank);
      const rs = remotes.filter((r) => match(r.name)).sort(rank);
      if (ls.length) out.push({ kind: 'caption', label: 'Local' }, ...ls.map((r) => branchRow(r, r.name, 1)));
      if (rs.length) out.push({ kind: 'caption', label: 'Remote' }, ...rs.map((r) => branchRow(r, r.name, 1)));
      if (!out.length) out.push({ kind: 'empty', label: 'Nothing matches' });
      return out;
    }

    out.push(...top);
    const recent = data.recent.map((n) => byName.get(n)).filter(Boolean);
    if (recent.length) {
      out.push({ kind: 'header', key: 'recent', label: 'Recent', depth: 0 });
      if (expanded.recent) out.push(...recent.map((r) => branchRow(r, r.name, 1)));
    }
    out.push({ kind: 'header', key: 'local', label: 'Local', depth: 0 });
    if (expanded.local) tree(locals, 'local', 1, out, favFirst);
    if (remotes.length) {
      out.push({ kind: 'header', key: 'remote', label: 'Remote', depth: 0 });
      if (expanded.remote) tree(remotes, 'remote', 1, out, favFirst);
    }
    return out;
  }

  function tree(refs, prefix, depth, out, sort) {
    /** @type {Map<string, any[]>} */ const folders = new Map();
    const leaves = [];
    const strip = (r) => r._rest ?? r.name;
    for (const r of refs) {
      const rest = strip(r);
      const i = rest.indexOf('/');
      if (i < 0) leaves.push({ r, leaf: rest });
      else {
        const f = rest.slice(0, i);
        if (!folders.has(f)) folders.set(f, []);
        folders.get(f).push({ ...r, _rest: rest.slice(i + 1), _orig: r._orig || r });
      }
    }
    for (const [name, children] of [...folders].sort(([a], [b]) => a.localeCompare(b))) {
      const key = `${prefix}/${name}`;
      // Remote roots (origin, upstream...) start expanded, like PhpStorm
      if (!(key in expanded) && prefix === 'remote') expanded[key] = true;
      out.push({ kind: 'header', key, label: name, depth, folder: true });
      if (expanded[key]) tree(children, key, depth + 1, out, sort);
    }
    leaves.sort((a, b) => sort(a.r._orig || a.r, b.r._orig || b.r));
    for (const { r, leaf } of leaves) out.push(branchRow(r._orig || r, leaf, depth));
  }

  function branchRow(ref, label, depth) {
    return { kind: 'branch', ref, label, depth };
  }

  function fuzzy(text, q) {
    if (text.includes(q)) return true;
    let i = 0;
    for (const ch of text) if (ch === q[i] && ++i === q.length) return true;
    return false;
  }

  // ------------------------------------------------------------------ rendering

  const selectable = (r) => r && (r.kind === 'top' || r.kind === 'header' || r.kind === 'branch');

  function render() {
    closeMenus();
    rows = buildRows();
    if (!data) {
      listEl.innerHTML = '<div class="empty">No Git repository</div>';
      return;
    }
    listEl.innerHTML = rows.map(rowHtml).join('');
    if (!selectable(rows[sel])) sel = rows.findIndex((r) => r.kind === 'branch' && r.ref.isHead);
    if (!selectable(rows[sel])) sel = rows.findIndex(selectable);
    markSel(false);
  }

  function rowHtml(r, i) {
    const pad = (d) => `style="padding-left:${8 + d * 16}px"`;
    switch (r.kind) {
      case 'sep':
        return '<div class="sep"></div>';
      case 'empty':
        return `<div class="empty">${esc(r.label)}</div>`;
      case 'caption':
        return `<div class="row header" ${pad(0)}><span class="label">${esc(r.label)}</span></div>`;
      case 'top':
        return `<div class="row top" data-i="${i}"><span class="codicon codicon-${r.icon}"></span><span class="label">${esc(r.label)}</span><span class="spacer"></span><span class="shortcut">${esc(r.shortcut || '')}</span></div>`;
      case 'header': {
        const open = !!expanded[r.key];
        return `<div class="row header" data-i="${i}" ${pad(r.depth)}><span class="codicon codicon-chevron-${open ? 'down' : 'right'} twisty"></span>${r.folder ? '<span class="codicon codicon-folder"></span>' : ''}<span class="label">${esc(r.label)}</span></div>`;
      }
      case 'branch': {
        const ref = r.ref;
        const icon = ref.isHead ? 'tag current' : ref.favorite ? 'star-full fav' : 'git-branch plain';
        const iconTitle = ref.favorite ? 'Remove from Favorites' : 'Add to Favorites';
        return `<div class="row branch" data-i="${i}" ${pad(r.depth)} title="${esc(ref.name)}">` +
          `<span class="codicon codicon-${icon.split(' ')[0]} bicon ${icon.split(' ')[1]}" data-fav="1" title="${iconTitle}"></span>` +
          `<span class="label">${esc(r.label)}</span>` +
          (ref.track ? `<span class="track">${esc(ref.track)}</span>` : '') +
          `<span class="spacer"></span><span class="upstream">${esc(ref.upstream)}</span>` +
          `<span class="codicon codicon-chevron-right chev"></span></div>`;
      }
    }
    return '';
  }

  function rowEl(i) {
    return /** @type {HTMLElement | null} */ (listEl.querySelector(`.row[data-i="${i}"]`));
  }

  function markSel(scroll) {
    listEl.querySelectorAll('.row.sel').forEach((e) => e.classList.remove('sel'));
    const el = rowEl(sel);
    if (el) {
      el.classList.add('sel');
      if (scroll) el.scrollIntoView({ block: 'nearest' });
    }
  }

  function move(delta) {
    let i = sel;
    for (let n = 0; n < rows.length; n++) {
      i += delta;
      if (i < 0 || i >= rows.length) return;
      if (selectable(rows[i])) break;
    }
    if (selectable(rows[i])) {
      sel = i;
      markSel(true);
    }
  }

  // ------------------------------------------------------------------ activation

  function activate(i, viaKeyboard) {
    const r = rows[i];
    if (!r) return;
    sel = i;
    markSel(false);
    if (r.kind !== 'branch') closeMenus();
    if (r.kind === 'top') {
      vscode.postMessage({ type: 'top', id: r.id });
    } else if (r.kind === 'header') {
      expanded[r.key] = !expanded[r.key];
      save();
      render();
    } else if (r.kind === 'branch') {
      openMenu(i, viaKeyboard);
    }
  }

  // ------------------------------------------------------------------ cascading menus

  function closeMenus(level = 0) {
    while (menus.length > level) {
      const m = menus.pop();
      m?.el.remove();
    }
    if (level === 0) listEl.querySelectorAll('.row.menu-open').forEach((e) => e.classList.remove('menu-open'));
  }

  function openMenu(rowIndex, focusFirst) {
    const r = rows[rowIndex];
    if (!r || r.kind !== 'branch') return;
    if (menus[0] && menus[0].rowIndex === rowIndex) return;
    closeMenus();
    const anchor = rowEl(rowIndex);
    if (!anchor) return;
    anchor.classList.add('menu-open');
    const rect = anchor.getBoundingClientRect();
    const chev = anchor.querySelector('.chev')?.getBoundingClientRect() ?? rect;
    showMenu(r.ref.actions, r.ref.fullName, undefined, chev.right + 2, rect.top - 5, rowIndex, focusFirst);
  }

  function showMenu(items, ref, trackedBy, x, y, rowIndex, focusFirst) {
    const el = document.createElement('div');
    el.className = 'menu';
    el.innerHTML = items
      .map((a, i) => (a.separator ? '<div class="msep"></div>' : `<div class="mi" data-m="${i}"><span class="ml">${esc(a.label)}</span>${a.submenu ? '<span class="codicon codicon-chevron-right"></span>' : ''}</div>`))
      .join('');
    menusEl.appendChild(el);
    const level = menus.length;
    const menu = { el, items, sel: -1, ref, trackedBy, rowIndex };
    menus.push(menu);

    // Place beside the anchor; if there's no room on the right (narrow sidebar), overlap from the right edge.
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = x;
    if (left + w > vw - 4) left = Math.max(4, vw - w - 4 - (level ? 0 : 0));
    let top = Math.min(y, vh - h - 4);
    top = Math.max(4, top);
    el.style.left = left + 'px';
    el.style.top = top + 'px';

    el.addEventListener('mousemove', (e) => {
      const mi = /** @type {HTMLElement} */ (e.target).closest('.mi');
      if (!mi) return;
      const i = Number(mi.getAttribute('data-m'));
      if (menu.sel !== i) {
        setMenuSel(level, i);
        // Hovering an item with a submenu opens it after a short delay, like a native menu.
        clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => {
          if (items[i].submenu) openSubmenu(level, i, false);
          else closeMenus(level + 1);
        }, 200);
      }
    });
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const mi = /** @type {HTMLElement} */ (e.target).closest('.mi');
      if (mi) runMenuItem(level, Number(mi.getAttribute('data-m')));
    });
    if (focusFirst) setMenuSel(level, items.findIndex((a) => !a.separator));
  }

  function setMenuSel(level, i) {
    const m = menus[level];
    if (!m) return;
    m.sel = i;
    m.el.querySelectorAll('.mi.sel').forEach((e) => e.classList.remove('sel'));
    m.el.querySelector(`.mi[data-m="${i}"]`)?.classList.add('sel');
  }

  function openSubmenu(level, i, focusFirst) {
    const m = menus[level];
    const item = m.items[i];
    if (!item?.submenu) return;
    if (menus[level + 1] && menus[level + 1].ref === item.submenu.fullName) return;
    closeMenus(level + 1);
    const mi = m.el.querySelector(`.mi[data-m="${i}"]`);
    if (!mi) return;
    const r = mi.getBoundingClientRect();
    const parent = m.el.getBoundingClientRect();
    const est = 260;
    if (parent.right - 4 + est <= window.innerWidth - 4) {
      // Room on the right: classic cascade, aligned with the item.
      showMenu(item.submenu.actions, item.submenu.fullName, m.ref, parent.right - 4, r.top - 5, undefined, focusFirst);
    } else {
      // Narrow view: offset the submenu so the item that opened it stays visible (below it, or above if no room).
      const x = Math.max(4, Math.min(parent.left + 24, window.innerWidth - est - 4));
      showMenu(item.submenu.actions, item.submenu.fullName, m.ref, x, r.bottom + 2, undefined, focusFirst);
      const sub = menus[menus.length - 1].el;
      const h = sub.offsetHeight;
      if (r.bottom + 2 + h > window.innerHeight - 4 && r.top - h - 2 >= 4) sub.style.top = r.top - h - 2 + 'px';
    }
  }

  function runMenuItem(level, i) {
    const m = menus[level];
    const item = m?.items[i];
    if (!item || item.separator) return;
    if (item.submenu) {
      openSubmenu(level, i, true);
      return;
    }
    vscode.postMessage({ type: 'action', id: item.id, ref: m.ref, trackedBy: m.trackedBy });
    closeMenus();
    listEl.focus();
  }

  function moveMenu(level, delta) {
    const m = menus[level];
    let i = m.sel;
    for (let n = 0; n < m.items.length; n++) {
      i = (i + delta + m.items.length) % m.items.length;
      if (!m.items[i].separator) break;
    }
    setMenuSel(level, i);
  }

  // ------------------------------------------------------------------ events

  listEl.addEventListener('click', (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    const rowNode = t.closest('.row[data-i]');
    if (!rowNode) return;
    e.stopPropagation();
    const i = Number(rowNode.getAttribute('data-i'));
    const r = rows[i];
    if (r?.kind === 'branch' && t.getAttribute('data-fav')) {
      vscode.postMessage({ type: 'favorite', ref: r.ref.fullName });
      return;
    }
    if (r?.kind === 'branch' && menus[0]?.rowIndex === i) {
      closeMenus();
      return;
    }
    activate(i, false);
  });

  listEl.addEventListener('dblclick', (e) => {
    const rowNode = /** @type {HTMLElement} */ (e.target).closest('.row[data-i]');
    const r = rowNode && rows[Number(rowNode.getAttribute('data-i'))];
    if (r?.kind === 'branch' && !r.ref.isHead) {
      closeMenus();
      vscode.postMessage({ type: 'action', id: 'checkout', ref: r.ref.fullName });
    }
  });

  // While a menu is open, hovering another branch moves the menu to it (like PhpStorm).
  listEl.addEventListener('mousemove', (e) => {
    if (!menus.length) return;
    const rowNode = /** @type {HTMLElement} */ (e.target).closest('.row[data-i]');
    if (!rowNode) return;
    const i = Number(rowNode.getAttribute('data-i'));
    if (rows[i]?.kind === 'branch' && menus[0].rowIndex !== i) {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        sel = i;
        markSel(false);
        openMenu(i, false);
      }, 250);
    }
  });

  document.addEventListener('click', (e) => {
    if (!menusEl.contains(/** @type {Node} */ (e.target))) closeMenus();
  });
  window.addEventListener('blur', () => closeMenus());

  function onKey(e) {
    if (menus.length) {
      const level = menus.length - 1;
      const m = menus[level];
      switch (e.key) {
        case 'ArrowDown': e.preventDefault(); return moveMenu(level, 1);
        case 'ArrowUp': e.preventDefault(); return moveMenu(level, -1);
        case 'ArrowRight': e.preventDefault(); if (m.items[m.sel]?.submenu) openSubmenu(level, m.sel, true); return;
        case 'ArrowLeft':
        case 'Escape': e.preventDefault(); closeMenus(level); if (!level) listEl.focus(); return;
        case 'Enter': e.preventDefault(); return runMenuItem(level, m.sel);
      }
      return;
    }
    if (document.activeElement === searchEl && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return; // caret movement
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); if (document.activeElement === searchEl) listEl.focus(); return move(1);
      case 'ArrowUp': e.preventDefault(); if (sel <= rows.findIndex(selectable)) { searchEl.focus(); return; } return move(-1);
      case 'Enter': e.preventDefault(); return activate(sel, true);
      case 'ArrowRight': {
        const r = rows[sel];
        if (r?.kind === 'branch') { e.preventDefault(); openMenu(sel, true); }
        else if (r?.kind === 'header' && !expanded[r.key]) { e.preventDefault(); activate(sel, true); }
        return;
      }
      case 'ArrowLeft': {
        const r = rows[sel];
        if (r?.kind === 'header' && expanded[r.key] && document.activeElement !== searchEl) { e.preventDefault(); activate(sel, true); }
        return;
      }
      case 'Escape':
        if (searchEl.value) { searchEl.value = ''; render(); }
        return;
    }
  }
  document.addEventListener('keydown', onKey);

  // Typing anywhere in the list goes to the search box, like PhpStorm's speed search.
  listEl.addEventListener('keydown', (e) => {
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && !menus.length) {
      searchEl.focus();
    }
  });
  searchEl.addEventListener('input', () => {
    sel = -1;
    render();
    sel = rows.findIndex((r) => r.kind === 'branch');
    if (sel < 0) sel = rows.findIndex(selectable);
    markSel(true);
  });

  document.getElementById('fetch')?.addEventListener('click', () => vscode.postMessage({ type: 'fetch' }));

  window.addEventListener('message', ({ data: msg }) => {
    if (msg.type === 'data') {
      const prev = rows[sel]?.kind === 'branch' ? rows[sel].ref.fullName : undefined;
      data = msg.data;
      render();
      if (prev) {
        const i = rows.findIndex((r) => r.kind === 'branch' && r.ref.fullName === prev);
        if (i >= 0) { sel = i; markSel(false); }
      }
    } else if (msg.type === 'focusSearch') {
      searchEl.focus();
      searchEl.select();
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
