(() => {
  "use strict";

  const CATEGORIES = ["烧烤", "火锅", "其他"];
  const USER_KEY = "newyear_menu_editor";
  const SESSION_KEY = "newyear_menu_session";
  // 托管网关要求请求带 sharecode 才放行接口；从无 sharecode 的入口（如客户端预览面板）打开时兜底用默认分享码
  const DEFAULT_SHARE_CODE = "IAWGWRS7XU";
  const SHARE_CODE = new URLSearchParams(location.search).get("sharecode") || DEFAULT_SHARE_CODE;
  let storageOK = true;

  function makeSessionId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
  let SESSION_ID = makeSessionId();
  try {
    SESSION_ID = sessionStorage.getItem(SESSION_KEY) || SESSION_ID;
    sessionStorage.setItem(SESSION_KEY, SESSION_ID);
  } catch {}

  function safeGet(key) {
    try { return localStorage.getItem(key); }
    catch { storageOK = false; return null; }
  }
  function safeSet(key, value) {
    try { localStorage.setItem(key, value); }
    catch {
      storageOK = false;
      toast("浏览器禁用了本地存储，姓名仅在本次会话有效");
    }
  }
  function apiUrl(path) {
    if (!SHARE_CODE) return path;
    return path + (path.includes("?") ? "&" : "?") + "sharecode=" + encodeURIComponent(SHARE_CODE);
  }

  const state = {
    items: [],
    units: [],
    logs: [],
    rev: 0,
    presence: [],
    stale: false,
    category: "火锅",
    filter: "all",
    search: "",
    loading: true,
    editor: (safeGet(USER_KEY) || "").trim().slice(0, 20),
  };

  const $ = (id) => document.getElementById(id);
  const els = {
    tabs: $("tabs"),
    sideNav: $("side-nav"),
    progressText: $("progress-text"),
    progressFill: $("progress-fill"),
    headSummary: $("head-summary"),
    listHead: $("list-head"),
    list: $("list"),
    empty: $("empty"),
    loading: $("loading"),
    search: $("search"),
    filters: $("filters"),
    overlay: $("modal-overlay"),
    fab: $("fab-add"),
    modalTitle: $("modal-title"),
    modalBody: $("modal-body"),
    modalClose: $("modal-close"),
    toast: $("toast"),
    gate: $("name-gate"),
    gateInput: $("gate-input"),
    userName: $("user-name"),
    avatar: $("avatar"),
    syncBanner: $("sync-banner"),
    syncBannerText: $("sync-banner-text"),
    presence: $("presence"),
    presenceTrigger: $("presence-trigger"),
    presenceAvatars: $("presence-avatars"),
    presenceCount: $("presence-count"),
    presencePopover: $("presence-popover"),
    presenceList: $("presence-list"),
  };

  let toastTimer = null;
  function toast(message) {
    els.toast.textContent = message;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 2200);
  }

  function localTimeText(iso) {
    if (!iso) return "";
    const d = new Date(String(iso).replace("+00:00", "Z"));
    if (Number.isNaN(d.getTime())) return String(iso);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function fmtTime(iso) {
    if (!iso) return "";
    const d = new Date(String(iso).replace("+00:00", "Z"));
    if (Number.isNaN(d.getTime())) return "";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  async function api(path, method = "GET", body = null) {
    const payload = method === "GET" ? undefined : JSON.stringify({ ...(body || {}), editor: state.editor });
    let res;
    try {
      res = await fetch(apiUrl(path), {
        method,
        headers: { "Content-Type": "application/json" },
        body: payload,
      });
    } catch {
      const err = new Error("网络连接失败，请检查网络后重试");
      err.network = true;
      throw err;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `操作失败（${res.status}），请重试`);
      err.status = res.status;
      err.conflict = data.conflict;
      throw err;
    }
    return data;
  }

  function applyState(data) {
    state.items = data.items || [];
    state.units = data.units || [];
    state.logs = data.logs || [];
    state.rev = data.rev || 0;
    if (Array.isArray(data.presence)) state.presence = data.presence;
    state.stale = false;
    els.syncBanner.hidden = true;
    if (!CATEGORIES.includes(state.category)) state.category = CATEGORIES[0];
    renderPresence();
  }

  function markStale(message) {
    state.stale = true;
    els.syncBanner.hidden = false;
    els.syncBannerText.textContent = message || "同步失败，当前显示的可能不是最新数据";
  }

  function updateUserChip() {
    const name = state.editor || "我";
    const initial = (state.editor || "?").slice(0, 1);
    els.userName.textContent = name;
    els.avatar.textContent = initial;
    $("user-name-m").textContent = name;
    $("avatar-m").textContent = initial;
    renderPresence();
  }

  function makePresenceAvatar(person, extraClass = "") {
    const span = document.createElement("span");
    span.className = "presence-avatar" + (extraClass ? " " + extraClass : "");
    span.style.background = person.color || "#BF4938";
    span.textContent = (person.name || "?").slice(0, 1).toUpperCase();
    return span;
  }

  function renderPresence() {
    const people = state.presence || [];
    els.presence.hidden = !state.editor;
    els.presenceAvatars.replaceChildren();
    const shown = people.slice(0, 4);
    shown.forEach((p) => {
      const a = makePresenceAvatar(p);
      a.title = p.name + (p.name === state.editor ? "（你）" : "");
      els.presenceAvatars.append(a);
    });
    if (people.length > 4) {
      const more = document.createElement("span");
      more.className = "presence-avatar more";
      more.textContent = "+" + (people.length - 4);
      els.presenceAvatars.append(more);
    }
    els.presenceCount.textContent = people.length ? `${people.length} 人在线` : "仅你在线";

    els.presenceList.replaceChildren();
    if (!people.length) {
      const empty = document.createElement("div");
      empty.className = "presence-empty";
      empty.textContent = "正在同步在线状态…";
      els.presenceList.append(empty);
      return;
    }
    people.forEach((p) => {
      const row = document.createElement("div");
      row.className = "presence-row";
      const who = document.createElement("div");
      who.className = "presence-who";
      const a = makePresenceAvatar(p);
      const name = document.createElement("span");
      name.className = "presence-name";
      name.textContent = p.name;
      who.append(a, name);
      const tags = document.createElement("div");
      tags.className = "presence-tags";
      if (p.name === state.editor) {
        const me = document.createElement("span");
        me.className = "presence-me";
        me.textContent = "你";
        tags.append(me);
      }
      const dot = document.createElement("span");
      dot.className = "presence-dot";
      dot.title = "在线";
      tags.append(dot);
      row.append(who, tags);
      els.presenceList.append(row);
    });
    if (!els.presencePopover.hidden) positionPresencePopover();
  }

  // 弹层挂在 body 上，用 fixed 定位：右边缘对齐触发按钮，超出视口时自动收进来
  function positionPresencePopover() {
    const pop = els.presencePopover;
    if (pop.hidden) return;
    const r = els.presenceTrigger.getBoundingClientRect();
    const w = pop.offsetWidth || 248;
    const h = pop.offsetHeight || 0;
    const gap = 8;
    let left = r.right - w;
    left = Math.max(gap, Math.min(left, window.innerWidth - w - gap));
    let top = r.bottom + gap;
    if (h && top + h > window.innerHeight - gap) top = Math.max(gap, r.top - gap - h);
    pop.style.left = Math.round(left) + "px";
    pop.style.top = Math.round(top) + "px";
  }

  function setPresencePopover(open) {
    els.presencePopover.hidden = !open;
    els.presenceTrigger.setAttribute("aria-expanded", String(open));
    if (open) {
      positionPresencePopover();
      requestAnimationFrame(positionPresencePopover);
    }
  }

  async function sendPresence() {
    if (!state.editor) return;
    try {
      const data = await api("/api/presence", "POST", { session_id: SESSION_ID, name: state.editor });
      state.presence = data.people || [];
      renderPresence();
    } catch {}
  }

  function leavePresence() {
    if (!state.editor) return;
    const payload = JSON.stringify({ session_id: SESSION_ID, name: state.editor, leave: true });
    try {
      if (navigator.sendBeacon) {
        const ok = navigator.sendBeacon(apiUrl("/api/presence"), new Blob([payload], { type: "application/json" }));
        if (ok) return;
      }
      fetch(apiUrl("/api/presence"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: payload, keepalive: true,
      }).catch(() => {});
    } catch {}
  }

  function render() {
    renderTabs();
    renderProgress();
    renderList();
  }

  function renderTabs() {
    els.tabs.replaceChildren();
    els.sideNav.replaceChildren();
    CATEGORIES.forEach((cat) => {
      const count = state.items.filter((i) => i.category === cat).length;
      const active = state.category === cat;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tab" + (active ? " active" : "");
      btn.dataset.cat = cat;
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(active));
      btn.append(document.createTextNode(cat));
      const badge = document.createElement("span");
      badge.className = "tab-count";
      badge.textContent = String(count);
      btn.append(badge);
      btn.addEventListener("click", () => { state.category = cat; render(); });
      els.tabs.append(btn);

      const side = document.createElement("button");
      side.type = "button";
      side.className = "side-nav-btn" + (active ? " active" : "");
      side.append(document.createTextNode(cat));
      const sideCount = document.createElement("span");
      sideCount.className = "side-count";
      sideCount.textContent = String(count);
      side.append(sideCount);
      side.addEventListener("click", () => { state.category = cat; render(); });
      els.sideNav.append(side);
    });
  }

  function renderProgress() {
    const catItems = state.items.filter((i) => i.category === state.category);
    const ready = catItems.filter((i) => i.ready).length;
    const total = catItems.length;
    els.progressText.textContent = `已备好 ${ready}/${total} 项`;
    els.progressFill.style.width = `${total ? Math.round((ready / total) * 100) : 0}%`;
    els.headSummary.textContent = state.category;
    els.listHead.textContent = `共 ${total} 项`;
  }

  function visibleItems() {
    const q = state.search.trim().toLowerCase();
    return state.items.filter((item) => {
      if (item.category !== state.category) return false;
      if (state.filter === "pending" && item.ready) return false;
      if (state.filter === "ready" && !item.ready) return false;
      if (q) {
        const hay = `${item.name} ${item.unit} ${item.qty} ${item.note} ${item.editor}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function makeTag(text, cls) {
    const span = document.createElement("span");
    span.className = "tag " + cls;
    span.textContent = text;
    return span;
  }

  function renderList() {
    els.loading.hidden = !state.loading;
    const items = visibleItems();
    els.list.replaceChildren();
    els.empty.hidden = state.loading || items.length > 0;

    if (!state.loading && items.length === 0) {
      els.empty.replaceChildren();
      els.empty.insertAdjacentHTML("beforeend",
        '<svg class="empty-icon" viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M8 22h24c0 7.2-5.4 12-12 12S8 29.2 8 22Z"/><path d="M6 22h28"/><path d="M14 17c0-2.5 2-4.5 2-7"/><path d="M20 17c0-3 2-5 2-8"/><path d="M26 17c0-2.5 2-4.5 2-7"/></svg>');
      const title = document.createElement("div");
      title.className = "empty-title";
      title.textContent = state.items.some((i) => i.category === state.category)
        ? "没有匹配的食材" : `${state.category}还没有食材`;
      const desc = document.createElement("div");
      desc.textContent = state.items.some((i) => i.category === state.category)
        ? "试试清空搜索或切换筛选条件"
        : "点击「新增食材」或「批量添加」开始";
      els.empty.append(title, desc);
    }

    items.forEach((item) => {
      const row = document.createElement("div");
      row.className = "item" + (item.ready ? " ready" : "");
      row.dataset.id = String(item.id);

      const check = document.createElement("button");
      check.type = "button";
      check.className = "check";
      check.title = item.ready ? "取消「已准备好」" : "标记为已准备好";
      check.setAttribute("aria-label", check.title);
      check.textContent = item.ready ? "✓" : "";
      check.addEventListener("click", () => toggleItem(item));
      row.append(check);

      const main = document.createElement("div");
      main.className = "item-main";

      const nameCell = document.createElement("div");
      nameCell.className = "item-name-cell";
      const name = document.createElement("div");
      name.className = "item-name";
      name.textContent = item.name;
      nameCell.append(name);
      if (item.ready) nameCell.append(makeTag("已备好", "tag-ready"));
      main.append(nameCell);

      const meta = document.createElement("div");
      meta.className = "item-meta";
      if (item.unit) meta.append(makeTag(item.unit, "tag-unit"));
      if (item.qty) meta.append(makeTag("数量 " + item.qty, "tag-qty"));
      if (item.note) meta.append(makeTag(item.note, "tag-note"));
      const who = item.editor ? `${item.editor} · ${fmtTime(item.updated_at)}` : "";
      if (who) meta.append(makeTag(who, "tag-editor"));
      main.append(meta);
      row.append(main);

      const actions = document.createElement("div");
      actions.className = "item-actions";
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "text-btn";
      editBtn.textContent = "编辑";
      editBtn.addEventListener("click", () => openItemModal(item));
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "text-btn del";
      delBtn.textContent = "删除";
      delBtn.addEventListener("click", () => deleteItem(item));
      actions.append(editBtn, delBtn);
      row.append(actions);

      els.list.append(row);
    });
  }

  async function loadState(silent = false) {
    try {
      const data = await api("/api/state");
      applyState(data);
      return true;
    } catch (err) {
      markStale(err.message);
      if (!silent) toast(err.message);
      return false;
    } finally {
      state.loading = false;
      render();
    }
  }

  // 写入前确认数据不是过期状态，避免基于旧内容覆盖他人改动
  async function ensureFresh() {
    if (state.stale) {
      const ok = await loadState(true);
      if (!ok) {
        toast("当前无法同步，请先恢复网络再操作");
        return false;
      }
    }
    return true;
  }

  async function handleConflict(err) {
    if (err.status === 409) {
      toast("该食材已被他人修改，已为你刷新最新内容");
      await loadState(true);
      return true;
    }
    if (err.status === 404) {
      toast(err.message);
      await loadState(true);
      return true;
    }
    return false;
  }

  async function toggleItem(item) {
    if (!(await ensureFresh())) return;
    try {
      await api(`/api/items/${item.id}`, "PUT", { ready: !item.ready, base_version: item.version });
      await loadState();
    } catch (err) {
      if (!(await handleConflict(err))) toast(err.message);
    }
  }

  async function deleteItem(item) {
    if (!window.confirm(`确定删除「${item.name}」吗？`)) return;
    if (!(await ensureFresh())) return;
    try {
      await api(`/api/items/${item.id}`, "DELETE", { base_version: item.version });
      toast("已删除");
      await loadState();
    } catch (err) {
      if (!(await handleConflict(err))) toast(err.message);
    }
  }

  let morphTimer = null;

  function fabAnchor() {
    const fab = els.fab;
    return {
      size: fab.offsetWidth,
      right: parseFloat(getComputedStyle(fab).right) || 32,
    };
  }

  function clearModalStyles(modal) {
    modal.style.transition = "";
    modal.style.width = "";
    modal.style.height = "";
    modal.style.right = "";
    modal.style.borderRadius = "";
    modal.style.backgroundColor = "";
    modal.style.borderColor = "";
    modal.style.boxShadow = "";
  }

  // 收回结束时把按钮的隐藏态瞬间解除：同一帧里由收缩到位的红色圆交接为完整按钮，避免淡入/放大的闪烁
  function revealFabInstantly() {
    const fab = els.fab;
    if (!fab) return;
    fab.classList.add("is-snap");
    fab.classList.remove("is-hidden");
    void fab.offsetWidth;
    requestAnimationFrame(() => fab.classList.remove("is-snap"));
  }

  function openModal(title, fromFab = false, build = null) {
    els.modalTitle.textContent = title;
    els.modalBody.replaceChildren();
    if (build) build();
    clearTimeout(morphTimer);
    const overlay = els.overlay;
    const modal = overlay.querySelector(".modal");
    clearModalStyles(modal);
    overlay.classList.remove("is-morph-seed", "is-morph-reveal", "is-closing", "is-collapsing", "is-open");
    const useFab = Boolean(fromFab && els.fab);
    overlay.dataset.fromFab = useFab ? "1" : "0";

    if (!useFab) {
      overlay.hidden = false;
      void overlay.offsetWidth;
      overlay.classList.add("is-open");
      return;
    }

    const rootStyle = getComputedStyle(document.documentElement);
    const surface = rootStyle.getPropertyValue("--surface").trim() || "#FFFFFF";
    const line = rootStyle.getPropertyValue("--line").trim() || "#ECEAE6";
    const accent = rootStyle.getPropertyValue("--accent").trim() || "#BF4938";
    const anchor = fabAnchor();
    modal.style.right = anchor.right + "px";
    overlay.hidden = false;
    const target = modal.getBoundingClientRect(); // 终态：右边缘对齐按钮
    const radius = parseFloat(getComputedStyle(modal).borderRadius) || 14;

    // 起始帧：与按钮完全重合的纯红圆（先独立绘制一帧，避免被同帧覆盖）
    modal.style.transition = "none";
    modal.style.width = anchor.size + "px";
    modal.style.height = anchor.size + "px";
    modal.style.borderRadius = "50%";
    modal.style.backgroundColor = accent;
    modal.style.borderColor = "transparent";
    overlay.classList.add("is-morph-seed");
    void modal.offsetWidth;

    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (overlay.hidden || overlay.dataset.fromFab !== "1") return;
      // 圆形直接变形为方形窗口，纯红纯色过渡为白色背景
      modal.style.transition = "";
      overlay.classList.remove("is-morph-seed");
      overlay.classList.add("is-morph-reveal", "is-open");
      modal.style.width = target.width + "px";
      modal.style.height = target.height + "px";
      modal.style.borderRadius = radius + "px";
      modal.style.backgroundColor = surface;
      modal.style.borderColor = line;
      els.fab.classList.add("is-hidden");

      morphTimer = setTimeout(() => {
        clearModalStyles(modal);
        overlay.classList.remove("is-morph-reveal");
      }, 480);
    }));
  }

  function finishClose() {
    clearTimeout(morphTimer);
    const overlay = els.overlay;
    overlay.hidden = true;
    overlay.classList.remove("is-morph-seed", "is-morph-reveal", "is-closing", "is-collapsing", "is-open");
    clearModalStyles(overlay.querySelector(".modal"));
    revealFabInstantly();
  }

  function closeModal() {
    const overlay = els.overlay;
    if (overlay.hidden) return;
    clearTimeout(morphTimer);
    const modal = overlay.querySelector(".modal");
    if (overlay.dataset.fromFab === "1" && els.fab) {
      const anchor = fabAnchor();
      const cur = modal.getBoundingClientRect();
      modal.style.transition = "none";
      modal.style.width = cur.width + "px";
      modal.style.height = cur.height + "px";
      overlay.classList.remove("is-morph-seed", "is-morph-reveal", "is-open");
      overlay.classList.add("is-closing");
      void modal.offsetWidth;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (overlay.hidden) return;
        const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#BF4938";
        modal.style.transition = "";
        modal.style.width = anchor.size + "px";
        modal.style.height = anchor.size + "px";
        modal.style.borderRadius = "50%";
        modal.style.backgroundColor = accent;
        modal.style.borderColor = "transparent";
        // 终点与悬浮按钮的投影一致，交接时不会出现阴影跳变
        modal.style.boxShadow = "0 10px 26px rgba(191, 73, 56, .30), 0 2px 8px rgba(191, 73, 56, .16)";
        // 与窗口收缩同步：+ 号从 0% 透明度逐渐回到按钮圆心并淡入到 100%
        overlay.classList.add("is-collapsing");
        morphTimer = setTimeout(finishClose, 460);
      }));
    } else {
      finishClose();
    }
  }

  function field(labelText, control, hint = "") {
    const wrap = document.createElement("div");
    wrap.className = "field";
    const label = document.createElement("label");
    label.textContent = labelText;
    if (hint) {
      const span = document.createElement("span");
      span.className = "hint";
      span.textContent = " " + hint;
      label.append(span);
    }
    wrap.append(label, control);
    return wrap;
  }

  function unitInput(value = "") {
    const wrap = document.createElement("div");
    wrap.className = "unit-row";
    const input = document.createElement("input");
    input.setAttribute("list", "unit-options");
    input.placeholder = "选择或输入自定义单位";
    input.value = value;
    const datalist = document.createElement("datalist");
    datalist.id = "unit-options";
    state.units.forEach((u) => {
      const opt = document.createElement("option");
      opt.value = u;
      datalist.append(opt);
    });
    wrap.append(input, datalist);
    return { wrap, input };
  }

  function categorySelect(value) {
    const select = document.createElement("select");
    CATEGORIES.forEach((c) => {
      const opt = document.createElement("option");
      opt.value = c;
      opt.textContent = c;
      if (c === value) opt.selected = true;
      select.append(opt);
    });
    return select;
  }

  function modalActions(submitText, onSubmit) {
    const bar = document.createElement("div");
    bar.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn-cancel";
    cancel.textContent = "取消";
    cancel.addEventListener("click", closeModal);
    const submit = document.createElement("button");
    submit.type = "button";
    submit.className = "btn btn-primary";
    submit.textContent = submitText;
    submit.addEventListener("click", onSubmit);
    bar.append(cancel, submit);
    return bar;
  }

  function openItemModal(item = null, fromFab = false) {
    openModal(item ? "编辑食材" : "新增食材", fromFab, () => {
    const form = document.createElement("form");
    form.addEventListener("submit", (e) => { e.preventDefault(); save(); });

    const name = document.createElement("input");
    name.placeholder = "例如：肥牛、羊肉串";
    name.value = item ? item.name : "";
    name.required = true;
    form.append(field("食材名称", name));

    const row = document.createElement("div");
    row.className = "field-row";
    const cat = categorySelect(item ? item.category : state.category);
    const qty = document.createElement("input");
    qty.placeholder = "例如：2";
    qty.value = item ? item.qty : "";
    row.append(field("所属菜单", cat), field("数量（可选）", qty));
    form.append(row);

    const { wrap: unitWrap, input: unit } = unitInput(item ? item.unit : "");
    form.append(field("单位（可自定义）", unitWrap, "如 串 / 份 / 盒 / 斤，也可直接输入新单位"));

    const note = document.createElement("input");
    note.placeholder = "例如：要麻辣锅底、少辣";
    note.value = item ? item.note : "";
    form.append(field("备注（可选）", note));

    form.append(modalActions(item ? "保存修改" : "添加", async () => {
      const payload = {
        name: name.value.trim(),
        category: cat.value,
        qty: qty.value.trim(),
        unit: unit.value.trim(),
        note: note.value.trim(),
      };
      if (!payload.name) return toast("请填写食材名称");
      if (!(await ensureFresh())) return;
      try {
        if (item) {
          await api(`/api/items/${item.id}`, "PUT", { ...payload, base_version: item.version });
          toast("已保存");
        } else {
          await api("/api/items", "POST", payload);
          toast("已添加");
        }
        state.category = payload.category;
        closeModal();
        await loadState();
      } catch (err) {
        if (await handleConflict(err)) closeModal();
        else toast(err.message);
      }
    }));
    els.modalBody.append(form);
    name.focus();
    });
  }

  function openBatchModal() {
    openModal("批量添加食材");
    const form = document.createElement("form");
    const hint = document.createElement("div");
    hint.className = "backup-note";
    hint.style.marginBottom = "12px";
    hint.textContent = "多个名称可用空格、逗号、顿号或换行分隔，一次粘贴整段清单即可。";

    const names = document.createElement("textarea");
    names.placeholder = "例如：肥牛 牛眼肉 羊卷 毛肚 宽粉 金针菇";

    const row = document.createElement("div");
    row.className = "field-row";
    const cat = categorySelect(state.category);
    const { wrap: unitWrap, input: unit } = unitInput();
    row.append(field("所属菜单", cat), field("统一单位（可选）", unitWrap));

    form.append(hint, field("食材名称", names), row);
    form.append(modalActions("批量添加", async () => {
      if (!names.value.trim()) return toast("请输入食材名称");
      if (!(await ensureFresh())) return;
      try {
        const data = await api("/api/items/batch", "POST", {
          names: names.value, category: cat.value, unit: unit.value.trim(),
        });
        state.category = cat.value;
        closeModal();
        toast(`已添加 ${data.added} 项`);
        await loadState();
      } catch (err) { toast(err.message); }
    }));
    els.modalBody.append(form);
    names.focus();
  }

  function openUnitsModal() {
    openModal("单位管理");
    const desc = document.createElement("div");
    desc.className = "backup-note";
    desc.textContent = "新增或编辑食材时可直接输入任意单位，输入的新单位会自动加入这里。";

    const row = document.createElement("div");
    row.className = "unit-row";
    const input = document.createElement("input");
    input.placeholder = "输入新单位，如 把 / 扎 / 桶";
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "btn btn-primary";
    addBtn.textContent = "添加";
    row.append(input, addBtn);

    const list = document.createElement("div");
    list.className = "unit-list";

    function renderUnits() {
      list.replaceChildren();
      state.units.forEach((u) => {
        const pill = document.createElement("span");
        pill.className = "unit-pill";
        pill.append(document.createTextNode(u));
        const del = document.createElement("button");
        del.type = "button";
        del.title = "删除单位";
        del.textContent = "×";
        del.addEventListener("click", async () => {
          if (!(await ensureFresh())) return;
          try {
            const data = await api(`/api/units/${encodeURIComponent(u)}`, "DELETE");
            state.units = data.units || [];
            state.logs = data.logs || [];
            renderUnits();
          } catch (err) { toast(err.message); }
        });
        pill.append(del);
        list.append(pill);
      });
    }

    addBtn.addEventListener("click", async () => {
      const name = input.value.trim();
      if (!name) return toast("请输入单位名称");
      if (!(await ensureFresh())) return;
      try {
        const data = await api("/api/units", "POST", { name });
        state.units = data.units || [];
        state.logs = data.logs || [];
        input.value = "";
        renderUnits();
        toast("已添加单位");
      } catch (err) { toast(err.message); }
    });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") addBtn.click(); });

    els.modalBody.append(desc, field("自定义单位", row), list);
    renderUnits();
    input.focus();
  }

  function openBackupModal() {
    openModal("备份 / 恢复");
    const actions = document.createElement("div");
    actions.className = "backup-actions";
    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "btn btn-plain";
    exportBtn.textContent = "下载 JSON 备份";
    exportBtn.addEventListener("click", () => {
      const blob = new Blob([JSON.stringify({ items: state.items, units: state.units, logs: state.logs }, null, 2)],
        { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "跨年食材名单-备份.json";
      a.click();
      URL.revokeObjectURL(a.href);
    });

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".json,application/json";
    fileInput.hidden = true;
    const importBtn = document.createElement("button");
    importBtn.type = "button";
    importBtn.className = "btn btn-plain";
    importBtn.textContent = "从备份恢复（覆盖当前）";
    importBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (!Array.isArray(parsed.items)) throw new Error("备份文件格式不正确");
        if (!window.confirm("恢复备份会覆盖当前全部食材，确定继续吗？\n系统会先自动留存一份恢复前快照。")) return;
        if (!(await ensureFresh())) return;
        const data = await api("/api/restore", "POST", { ...parsed, confirm: true });
        applyState(data);
        closeModal();
        render();
        toast("恢复成功，已自动留存恢复前快照");
      } catch (err) { toast(err.message); }
      fileInput.value = "";
    });
    actions.append(exportBtn, importBtn, fileInput);

    const note = document.createElement("div");
    note.className = "backup-note";
    note.textContent = "数据保存在云端应用的 menu.json 文件，每次改动前自动留存快照；如需长期留存，可下载 JSON 备份。";
    els.modalBody.append(actions, note);
  }

  function openLogsModal() {
    openModal("修改记录");
    const desc = document.createElement("div");
    desc.className = "backup-note";
    desc.style.marginBottom = "12px";
    desc.textContent = "界面显示最近 100 条操作，最多保留 500 条，可导出完整日志。";
    const exportBar = document.createElement("div");
    exportBar.className = "backup-actions";
    const exportLogsBtn = document.createElement("button");
    exportLogsBtn.type = "button";
    exportLogsBtn.className = "btn btn-plain";
    exportLogsBtn.textContent = "导出日志 CSV";
    exportLogsBtn.addEventListener("click", async () => {
      try {
        const { logs } = await api("/api/logs");
        const esc = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
        const lines = ["时间,操作人,动作,对象,详情"];
        (logs || []).forEach((l) => lines.push([
          localTimeText(l.created_at), l.editor, l.action, l.target, l.detail,
        ].map(esc).join(",")));
        const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "跨年食材名单-修改记录.csv";
        a.click();
        URL.revokeObjectURL(a.href);
      } catch (err) { toast(err.message); }
    });
    exportBar.append(exportLogsBtn);
    const list = document.createElement("div");
    list.className = "log-list";
    if (!state.logs.length) {
      const empty = document.createElement("div");
      empty.className = "loading";
      empty.textContent = "暂无修改记录";
      list.append(empty);
    }
    state.logs.forEach((log) => {
      const row = document.createElement("div");
      row.className = "log-row";
      const who = document.createElement("div");
      who.className = "log-who";
      const avatar = document.createElement("span");
      avatar.className = "avatar";
      avatar.textContent = (log.editor || "?").slice(0, 1);
      const name = document.createElement("span");
      name.textContent = log.editor || "未署名";
      who.append(avatar, name);

      const body = document.createElement("div");
      const target = document.createElement("div");
      target.className = "log-target";
      target.textContent = log.target || "—";
      const action = document.createElement("span");
      action.className = "log-action";
      action.textContent = log.action;
      target.append(action);
      body.append(target);
      if (log.detail) {
        const detail = document.createElement("div");
        detail.className = "log-detail";
        detail.textContent = log.detail;
        body.append(detail);
      }
      const time = document.createElement("div");
      time.className = "log-time";
      time.textContent = fmtTime(log.created_at);
      body.append(time);
      row.append(who, body);
      list.append(row);
    });
    els.modalBody.append(desc, exportBar, list);
  }

  function openNameModal() {
    openModal("修改姓名");
    const input = document.createElement("input");
    input.maxLength = 20;
    input.value = state.editor;
    input.placeholder = "输入你的姓名";
    const tip = document.createElement("div");
    tip.className = "backup-note";
    tip.style.marginTop = "10px";
    tip.textContent = "之后的修改会记录在新姓名下，历史记录仍保留原记录人。";
    const form = document.createElement("form");
    form.append(field("我的姓名", input), tip);
    form.append(modalActions("保存", () => {
      const v = input.value.trim();
      if (!v) return toast("请输入姓名");
      state.editor = v;
      safeSet(USER_KEY, v);
      updateUserChip();
      closeModal();
      sendPresence();
      toast("姓名已更新");
    }));
    els.modalBody.append(form);
    input.focus();
    input.select();
  }

  function copyList() {
    const lines = [];
    CATEGORIES.forEach((cat) => {
      const catItems = state.items.filter((i) => i.category === cat);
      if (!catItems.length) return;
      lines.push(`【${cat}】`);
      catItems.forEach((i) => {
        const parts = [(i.ready ? "✓ " : "") + i.name];
        if (i.qty) parts.push(i.qty + (i.unit || ""));
        else if (i.unit) parts.push(i.unit);
        if (i.note) parts.push(`(${i.note})`);
        lines.push("- " + parts.join(" "));
      });
      lines.push("");
    });
    const text = lines.join("\n").trim();
    if (!text) return toast("清单为空");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast("清单已复制，可直接粘贴到微信"))
        .catch(() => fallbackCopy(text));
    } else fallbackCopy(text);
  }

  function showManualCopy(text) {
    openModal("手动复制清单", false, () => {
      const tip = document.createElement("div");
      tip.className = "backup-note";
      tip.style.marginBottom = "10px";
      tip.textContent = "自动复制不可用，请长按或全选下方文本后复制：";
      const ta = document.createElement("textarea");
      ta.readOnly = true;
      ta.value = text;
      ta.style.width = "100%";
      ta.style.minHeight = "220px";
      ta.style.border = "1px solid var(--line)";
      ta.style.borderRadius = "8px";
      ta.style.padding = "10px";
      ta.style.fontSize = "12.5px";
      ta.style.lineHeight = "1.6";
      ta.style.color = "var(--text)";
      ta.style.resize = "vertical";
      const bar = document.createElement("div");
      bar.className = "modal-actions";
      const selectBtn = document.createElement("button");
      selectBtn.type = "button";
      selectBtn.className = "btn btn-plain";
      selectBtn.textContent = "全选文本";
      selectBtn.addEventListener("click", () => { ta.focus(); ta.select(); });
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "btn btn-primary";
      closeBtn.textContent = "关闭";
      closeBtn.addEventListener("click", closeModal);
      bar.append(selectBtn, closeBtn);
      els.modalBody.append(tip, ta, bar);
      ta.focus();
      ta.select();
    });
  }

  function fallbackCopy(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch {}
    ta.remove();
    if (ok) toast("清单已复制，可直接粘贴到微信");
    else showManualCopy(text);
  }

  function enterGate() {
    const name = els.gateInput.value.trim().slice(0, 20);
    if (!name) return toast("请先输入姓名");
    state.editor = name;
    safeSet(USER_KEY, name);
    updateUserChip();
    els.gate.hidden = true;
    loadState();
    sendPresence();
  }

  // Events
  els.gateInput.addEventListener("keydown", (e) => { if (e.key === "Enter") enterGate(); });
  $("gate-submit").addEventListener("click", enterGate);
  els.search.addEventListener("input", (e) => { state.search = e.target.value; renderList(); });
  els.filters.addEventListener("click", (e) => {
    const btn = e.target.closest(".chip");
    if (!btn) return;
    state.filter = btn.dataset.filter;
    els.filters.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c === btn));
    renderList();
  });
  // Radix Collapsible 语义：data-state open/closed + aria-expanded
  document.querySelectorAll("[data-collapsible-trigger]").forEach((trigger) => {
    trigger.addEventListener("click", () => {
      const root = trigger.closest("[data-collapsible]");
      if (!root) return;
      const next = root.dataset.state === "open" ? "closed" : "open";
      root.dataset.state = next;
      trigger.dataset.state = next;
      trigger.setAttribute("aria-expanded", String(next === "open"));
      const content = root.querySelector("[data-collapsible-content]");
      if (content) content.dataset.state = next;
    });
  });

  $("fab-add").addEventListener("click", () => openItemModal(null, true));
  ["btn-batch", "btn-batch-m"].forEach((id) => $(id).addEventListener("click", openBatchModal));
  ["btn-units", "btn-units-m"].forEach((id) => $(id).addEventListener("click", openUnitsModal));
  ["btn-backup", "btn-backup-m"].forEach((id) => $(id).addEventListener("click", openBackupModal));
  ["btn-copy", "btn-copy-m"].forEach((id) => $(id).addEventListener("click", copyList));
  els.syncBanner.addEventListener("click", () => loadState());
  ["btn-logs", "btn-logs-m"].forEach((id) => $(id).addEventListener("click", openLogsModal));
  ["btn-user", "btn-user-m"].forEach((id) => $(id).addEventListener("click", openNameModal));
  els.modalClose.addEventListener("click", closeModal);
  els.overlay.addEventListener("click", (e) => { if (e.target === els.overlay) closeModal(); });
  els.presenceTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = els.presencePopover.hidden;
    setPresencePopover(open);
    if (open) sendPresence();
  });
  document.addEventListener("click", (e) => {
    if (!els.presencePopover.hidden && !els.presence.contains(e.target) && !els.presencePopover.contains(e.target)) {
      setPresencePopover(false);
    }
  });
  window.addEventListener("resize", positionPresencePopover);
  window.addEventListener("scroll", positionPresencePopover, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closeModal(); setPresencePopover(false); }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    sendPresence();
    if (state.stale) loadState(true);
  });
  window.addEventListener("pagehide", leavePresence);
  window.addEventListener("beforeunload", leavePresence);

  // 在线心跳：每 4 秒上报一次，服务端 25 秒无心跳视为离线
  setInterval(() => { if (state.editor && !document.hidden) sendPresence(); }, 4000);
  if (state.editor) sendPresence();

  // 自动刷新：每 5 秒比对 rev，仅在他人改动时更新，避免打断编辑弹窗
  setInterval(async () => {
    if (!state.editor || document.hidden || els.overlay.hidden === false || state.stale) return;
    try {
      const data = await api("/api/state");
      if ((data.rev || 0) !== state.rev) {
        applyState(data);
        render();
        toast("清单已同步最新改动");
      }
    } catch {
      markStale("自动同步失败，点击重试");
    }
  }, 5000);

  // 同步失败后降频自愈：网络恢复时自动重连，成功后清除 stale 与横幅
  setInterval(async () => {
    if (!state.stale || !state.editor || document.hidden) return;
    try {
      const data = await api("/api/state");
      applyState(data);
      render();
      toast("已恢复同步");
    } catch {}
  }, 10000);

  updateUserChip();
  if (state.editor) loadState();
  else { els.gate.hidden = false; els.gateInput.focus(); }
})();
