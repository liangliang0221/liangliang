"use strict";

const $ = (selector, root = document) => root.querySelector(selector);

function setFavicon() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d");
  if (!context) return;
  const gradient = context.createLinearGradient(0, 0, 32, 32);
  gradient.addColorStop(0, "#8edbff");
  gradient.addColorStop(1, "#568dff");
  context.fillStyle = gradient;
  context.roundRect(0, 0, 32, 32, 8);
  context.fill();
  context.fillStyle = "#06162e";
  context.font = "bold 24px sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText("K", 16, 17);
  canvas.toBlob((icon) => {
    if (icon) $('link[rel="icon"]').href = URL.createObjectURL(icon);
  }, "image/png");
}

setFavicon();

const themeControls = document.querySelectorAll("[data-theme-toggle]");
const onePieceControls = document.querySelectorAll("[data-one-piece-toggle]");
const themeKey = "km-workbench-theme";
const onePieceThemeKey = "km-workbench-one-piece-theme";

function updateThemeColor() {
  const onePiece = document.documentElement.dataset.onePiece === "true";
  const isLight = document.documentElement.dataset.theme === "light";
  $("meta[name=\"theme-color\"]").content = onePiece
    ? isLight ? "#f4ecdb" : "#101c2e"
    : isLight ? "#eef3fa" : "#08090b";
}

function showTheme(theme) {
  const isLight = theme === "light";
  document.documentElement.dataset.theme = isLight ? "light" : "dark";
  updateThemeColor();
  for (const control of themeControls) {
    const target = isLight ? "深色" : "浅色";
    control.setAttribute("aria-label", `切换到${target}模式`);
    $("span", control).textContent = isLight ? "☾" : "☀";
    control.lastElementChild.textContent = target;
  }
}

function showOnePieceTheme(enabled) {
  document.documentElement.dataset.onePiece = String(enabled);
  updateThemeColor();
  for (const control of onePieceControls) {
    const label = enabled ? "经典" : "海贼王";
    control.setAttribute("aria-pressed", String(enabled));
    control.setAttribute("aria-label", `切换到${enabled ? "经典后台" : "海贼王"}风格`);
    $("span:last-child", control).textContent = label;
    $("span[aria-hidden]", control).textContent = enabled ? "⚓" : "☠";
  }
}

let savedTheme;
try {
  savedTheme = localStorage.getItem(themeKey);
} catch {
  // The switch still works for the current page if browser storage is unavailable.
}
showTheme(savedTheme);
let savedOnePieceTheme = false;
try {
  savedOnePieceTheme = localStorage.getItem(onePieceThemeKey) === "true";
} catch {
  // The switch still works for this page if browser storage is unavailable.
}
showOnePieceTheme(savedOnePieceTheme);
for (const control of themeControls) {
  control.onclick = () => {
    const theme = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    showTheme(theme);
    try {
      localStorage.setItem(themeKey, theme);
    } catch {
      // Keep the selected theme for the current page.
    }
  };
}
for (const control of onePieceControls) {
  control.onclick = () => {
    const enabled = document.documentElement.dataset.onePiece !== "true";
    showOnePieceTheme(enabled);
    try {
      localStorage.setItem(onePieceThemeKey, String(enabled));
    } catch {
      // Keep the selected style for the current page.
    }
  };
}
window.addEventListener("storage", (event) => {
  if (event.key === themeKey) showTheme(event.newValue);
  if (event.key === onePieceThemeKey) showOnePieceTheme(event.newValue === "true");
});

const page = $("#page");
const state = {
  user: null, userId: null, role: "", setup: false, view: "", library: [], libraryLoaded: false, environment: null,
  filters: { q: "", status: "", page: 1 }, libraryFilter: "", libraryEngine: "", selected: new Set(),
  detail: "", refreshRequest: 0, appiumAction: null, appiumError: "",
  projects: [], projectsLoaded: false, libraryProject: "", deviceProject: "huange",
  lan: null, lanAddress: "", lanPending: false,
};
const roleLabels = { admin: "管理员", tester: "测试员", viewer: "只读成员" };
const isAdmin = () => state.role === "admin";
const canTest = () => isAdmin() || state.role === "tester";
const canManageLan = () => isAdmin() && ["127.0.0.1", "localhost"].includes(location.hostname);
const labels = {
  queued: "排队中", running: "执行中", passed: "通过", failed: "失败", cancelled: "已取消", interrupted: "已中断", stopped: "已停止", partial: "部分通过", skipped: "跳过",
};
const stepStates = { recorded: "已记录", unverified: "待核对" };
const stepLabels = {
  tap: "点击", swipe: "滑动", text: "输入文本", back: "返回", home: "回到桌面",
  wait: "等待", screenshot: "保存截图", launch: "启动欢歌", expect_app: "校验欢歌在前台",
};
const engineLabels = { yaml: "YAML / Appium", pytest: "原项目 Pytest", adb: "真机回放", health: "环境自检" };
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
const batchURL = (id, action = "") => `/api/runs/${id}${action ? "/" + action : ""}`;
const clock = (value) => value ? dateFormat.format(new Date(value)) : "—";
const badge = (status, text = labels[status]) => `<span class="status ${esc(status)}">${esc(text)}</span>`;
const button = (text, id, css = "secondary") => `<button type="button" class="${css}" id="${id}">${text}</button>`;
const empty = (title, description, action = "") => `<div class="empty"><span class="empty-mark" aria-hidden="true">▤</span><h3>${title}</h3><p>${description}</p>${action}</div>`;
const projectKnowledgeHref = (projectId) => `#project-navigation?${new URLSearchParams({ project: projectId, tab: "knowledge" })}`;
const pageSections = {
  overview: "OVERVIEW",
  "project-navigation": "WORKSPACES",
  "requirement-review": "REQUIREMENT REVIEW",
  requirements: "TEST CASES",
  conversions: "CONVERSION",
  smart: "SCENARIOS",
  library: "AUTOMATION",
  runs: "REPORTS",
  devices: "DEVICES",
  users: "ACCESS MANAGEMENT",
};

function head(title, sub, actions = "") {
  const section = pageSections[state.view];
  return `<header class="page-head">
    <div class="page-head-copy">
      ${section ? `<span class="workspace-overline" lang="en">${section}</span>` : ""}
      <h1>${title}</h1>
      <p>${sub}</p>
    </div>
    ${actions ? `<div class="actions">${actions}</div>` : ""}
  </header>`;
}

async function api(path, method = "GET", data, signal) {
  const options = { method, cache: "no-store", signal };
  if (data !== undefined) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(data);
  }
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && state.user) showLogin(false);
    const error = new Error(result.error || "请求失败。");
    error.status = response.status;
    throw error;
  }
  return result;
}

let toastTimer;
function toast(text) {
  const node = $("#toast");
  node.textContent = text;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 4200);
}

function showError(node, text = "") {
  node.textContent = text;
  node.hidden = !text;
}

async function copyText(value) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const active = document.activeElement;
  const input = document.createElement("textarea");
  input.value = value;
  input.readOnly = true;
  input.style.position = "fixed";
  input.style.opacity = "0";
  (active?.closest("dialog") || document.body).append(input);
  input.select();
  try {
    if (!document.execCommand("copy")) throw new Error("浏览器未允许复制，请手动选中文本复制。");
  } finally {
    input.remove();
    active?.focus({ preventScroll: true });
  }
}

function showLogin(setup) {
  clearRequirementDraft();
  clearSmartDraft();
  state.user = null;
  state.userId = null;
  state.role = "";
  state.setup = setup;
  state.selected.clear();
  state.library = [];
  state.libraryLoaded = false;
  state.projects = [];
  state.projectsLoaded = false;
  state.libraryProject = "";
  state.libraryOrganizer = null;
  state.libraryEngine = "";
  state.deviceProject = "huange";
  state.environment = null;
  state.appiumAction = null;
  state.appiumError = "";
  state.lan = null;
  state.lanAddress = "";
  state.view = "";
  state.detail = "";
  state.refreshRequest++;
  page.replaceChildren();
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  $("#workspace").hidden = true;
  $("#auth").hidden = false;
  $("#authTitle").textContent = setup ? "创建管理员账号" : "登录工作台";
  $("#authDescription").hidden = !setup;
  $("#authSubmit").textContent = setup ? "创建账号并进入" : "登录工作台";
  $("#authForm").reset();
  $("#password").type = "password";
  $("#password").autocomplete = setup ? "new-password" : "current-password";
  $("#togglePassword").textContent = "显示";
  showError($("#authError"));
}

function showWorkspace({ id, username, role }) {
  state.user = username;
  state.userId = id;
  state.role = role;
  $("#username").textContent = username;
  $("#username").title = username;
  $("#userRole").textContent = roleLabels[role];
  for (const name of ["requirement-review", "smart", "conversions", "devices"]) $(`#navigation a[href="#${name}"]`).hidden = !canTest();
  $('#navigation a[href="#users"]').hidden = !isAdmin();
  $("#headerDevice").hidden = !canTest();
  $("#auth").hidden = true;
  $("#workspace").hidden = false;
  route();
  if (state.view === "overview") return;
  runSafely(loadLibrary);
  runSafely(loadProjects);
  if (canTest()) runSafely(() => refreshEnvironment(false));
}

$("#authForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  showError($("#authError"));
  const form = new FormData(event.currentTarget);
  $("#authSubmit").disabled = true;
  try {
    const result = await api(state.setup ? "/api/setup" : "/api/login", "POST", {
      username: form.get("username"), password: form.get("password"), remember: form.has("remember"),
    });
    event.target.reset();
    showWorkspace(result);
  } catch (error) {
    showError($("#authError"), error.message);
  } finally {
    $("#authSubmit").disabled = false;
  }
});
$("#togglePassword").onclick = () => {
  const input = $("#password");
  input.type = input.type === "password" ? "text" : "password";
  $("#togglePassword").textContent = input.type === "text" ? "隐藏" : "显示";
};
$("#logout").onclick = () => runSafely(async () => {
  await api("/api/logout", "POST", {});
  showLogin(false);
});

function runSafely(operation) {
  return Promise.resolve().then(operation).catch((error) => toast(error.message));
}

const mobileNavToggle = $("#mobileNavToggle");
mobileNavToggle.onclick = () => {
  const expanded = mobileNavToggle.getAttribute("aria-expanded") === "true";
  mobileNavToggle.setAttribute("aria-expanded", String(!expanded));
};
$("#navigation").addEventListener("click", (event) => {
  if (event.target.closest("a") && mobileNavToggle.getAttribute("aria-expanded") === "true") {
    mobileNavToggle.setAttribute("aria-expanded", "false");
    if (mobileNavToggle.getClientRects().length) mobileNavToggle.focus({ preventScroll: true });
  }
});

function route() {
  if (!state.user) return;
  const [name, query] = location.hash.slice(1).split("?");
  const nav = Array.from(document.querySelectorAll("#navigation a")).find((item) => item.hash === "#" + name && !item.hidden);
  const next = nav ? name : "overview";
  const breadcrumb = $("#workspaceBreadcrumb");
  if (breadcrumb) breadcrumb.textContent = nav?.querySelector(".nav-title")?.textContent.trim() || "运营总览";
  if (state.view === "smart" && next !== "smart") releaseSmartImage();
  state.view = next;
  for (const item of document.querySelectorAll("#navigation a")) {
    if (item.hash === "#" + next) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  if (next === "overview") renderOverview();
  else if (next === "runs") renderRuns();
  else if (next === "users") renderUsers();
  else if (next === "requirements") renderRequirements(new URLSearchParams(query).get("project"));
  else if (next === "project-navigation") {
    const params = new URLSearchParams(query);
    renderProjectNavigation(params.get("project"), params.get("tab"));
  }
  else if (next === "requirement-review") renderRequirementReview(new URLSearchParams(query).get("project"));
  else if (next === "smart") renderSmartCases(new URLSearchParams(query).get("file"));
  else if (next === "conversions") renderConversions(new URLSearchParams(query));
  else if (next === "library") {
    state.libraryFilter = "";
    renderLibrary();
  } else if (next === "devices") {
    renderDevices();
    runSafely(() => refreshEnvironment(true));
    if (canManageLan()) runSafely(() => updateLan());
  }
}
window.addEventListener("hashchange", route);

let usersRequest = 0;
async function loadUsers() {
  const request = ++usersRequest;
  const users = await api("/api/users");
  if (!isAdmin() || state.view !== "users" || request !== usersRequest) return;
  $("#userRows").innerHTML = users.map((user) => `<tr>
    <td><div class="user-cell"><span class="avatar" aria-hidden="true">${esc(Array.from(user.username)[0]?.toUpperCase())}</span>
      <div><strong>${esc(user.username)}</strong>${user.id === state.userId ? "<small>当前账号</small>" : ""}</div></div></td>
    <td><span class="user-role-label">${roleLabels[user.role]}</span></td><td>${badge(user.enabled ? "passed" : "stopped", user.enabled ? "已启用" : "已停用")}</td>
    <td><button type="button" class="plain" data-user="${user.id}">编辑</button></td></tr>`).join("");
  $("#userTotal").textContent = `${users.length} 个账号`;
  $("#userRows").onclick = (event) => {
    const target = event.target.closest("[data-user]");
    if (target) editUser(users.find((user) => user.id === Number(target.dataset.user)));
  };
}

function renderUsers() {
  page.innerHTML = head("账户与安全", "统一管理成员身份、角色权限与账号状态，保障团队协作安全有序。",
    button("＋ 新建账号", "addUser", "primary")) + `
    <section class="panel" aria-labelledby="userListTitle">
      <div class="panel-top"><h2 id="userListTitle">账号列表</h2><span id="userTotal" class="muted"></span></div>
      <div class="scroll-table"><table class="user-table">
      <thead><tr><th scope="col">账号</th><th scope="col">角色</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
      <tbody id="userRows"><tr><td colspan="4">正在加载…</td></tr></tbody>
    </table></div></section>
    <details class="panel user-permissions" aria-labelledby="rolePermissionsTitle">
      <summary class="workspace-disclosure" id="rolePermissionsTitle">查看角色权限</summary>
      <p class="permissions-note muted">三种角色均可查看仪表盘、项目大厅、用例中心、执行调度和质量看板。</p>
      <ul class="permission-grid">
        <li><h3>管理员</h3><p>拥有测试员权限，可管理账号和项目、重置成员密码、配置执行环境和 Codex，以及删除归档、用例和执行记录。</p></li>
        <li><h3>测试员</h3><p>可生成、审核和编辑用例，上传及整理归档，操作已连接的测试设备，发起转译和执行批次。</p></li>
        <li><h3>只读成员</h3><p>可查看项目导航、用例步骤和执行结果，下载导航、手工用例和测试报告。</p></li>
      </ul>
    </details>`;
  $("#addUser").onclick = () => editUser();
  runSafely(loadUsers);
}

function accountForm(title, fields, save) {
  const dialog = $("#accountDialog");
  dialog.innerHTML = `<form>
    <div class="dialog-head"><h2 id="accountTitle">${title}</h2><button type="button" class="icon-button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body">${fields}<p class="error" role="alert" hidden></p></div>
    <div class="dialog-foot"><button type="button" class="secondary" data-close>取消</button><button type="submit" class="primary">保存</button></div>
  </form>`;
  const form = $("form", dialog);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = $('button[type="submit"]', form);
    const error = $(".error", form);
    submit.disabled = true;
    showError(error);
    try {
      await save(new FormData(form));
      form.reset();
      if (dialog.open && form.isConnected) dialog.close();
    } catch (failure) {
      showError(error, failure.message);
    } finally {
      submit.disabled = false;
    }
  };
  dialog.showModal();
}

function archiveFolderDialog() {
  return `<dialog id="archiveFolderDialog" aria-labelledby="archiveFolderTitle">
    <div class="dialog-head">
      <div><h2 id="archiveFolderTitle">管理文件夹</h2><p data-folder-manager-project></p></div>
      <button type="button" class="icon-button" data-close aria-label="关闭">×</button>
    </div>
    <div class="dialog-body">
      <div class="actions"><button type="button" class="primary" data-organize="create">＋ 新建文件夹</button></div>
      <p class="error" data-folder-manager-error role="alert" hidden></p>
      <div data-folder-manager-content></div>
    </div>
  </dialog>`;
}

function archiveOrganizer(area, project, onChange) {
  const endpoint = `/api/archive-organizer/${area}/${project}`;
  const session = state.userId;
  const expanded = new Set(area === "execution" ? [""] : []);
  let allOpen = false;
  let folderContentsExpanded = true;
  let data = null;
  let filter = null;
  let loadError = "";
  let request = 0;

  const folderOf = (id) => data?.items.find((item) => item.id === id)?.folder || "";

  function includes(id) {
    return !filter || (filter.kind === "case" ? filter.id === id : filter.id === folderOf(id));
  }

  function selectFolder(id) {
    filter = id === null ? null : { kind: "folder", id };
    folderContentsExpanded = true;
    if (id !== null) expanded.add(id);
    onChange(id === null ? "clear-filter" : "filter-folder");
  }

  function reveal(id) {
    const folder = folderOf(id);
    if (folder) expanded.add(folder);
  }

  async function load() {
    const ticket = ++request;
    const firstLoad = !data;
    try {
      const fresh = await api(endpoint);
      if (ticket !== request || state.userId !== session) return;
      data = fresh;
      if (filter?.kind === "folder" && filter.id && !data.folders.some((item) => item.id === filter.id)) filter = null;
      const known = new Set(data.folders.map((item) => item.id));
      for (const id of expanded) if (id && !known.has(id)) expanded.delete(id);
      loadError = "";
    } catch (error) {
      if (ticket !== request || state.userId !== session) return;
      loadError = error.message;
    }
    onChange(firstLoad && data ? "initial-load" : undefined);
  }

  function createFolder() {
    accountForm("新建文件夹", '<label>文件夹名称<input name="name" maxlength="80" required></label>', async (form) => {
      const created = await api(endpoint, "POST", { action: "folder", name: form.get("name") });
      expanded.add(created.id);
      await load();
    });
  }

  function upload(folder = "") {
    accountForm("上传归档文档", '<label>文件<input type="file" name="file" required></label><small>单个文件最大 12 MB。</small>', async (form) => {
      const file = form.get("file");
      if (!file.size || file.size > 12 * 1024 * 1024) throw new Error("请选择大小在 12 MB 以内的非空文件。");
      const content = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(",", 2)[1]);
        reader.onerror = () => reject(new Error("无法读取所选文件。"));
        reader.readAsDataURL(file);
      });
      await api(endpoint, "POST", { action: "upload", name: file.name, folder, content });
      if (folder) expanded.add(folder);
      await load();
    });
  }

  async function move(id, isDocument = false) {
    if (!data) await load();
    if (!data || state.userId !== session) return;
    const current = folderOf(id);
    const options = [{ id: "", name: "未归档" }, ...data.folders];
    const choices = options.map((item) => `<option value="${esc(item.id)}" ${item.id === current ? "selected" : ""}>${esc(item.name)}</option>`);
    accountForm("移动到文件夹", `<label>目标文件夹<select name="folder">${choices.join("")}</select></label>`, async (form) => {
      const folder = form.get("folder");
      await api(endpoint, "POST", { action: "move", id, document: isDocument, folder });
      if (folder) expanded.add(folder);
      await load();
      toast("已移动。");
    });
  }

  async function remove(kind, id) {
    const item = (kind === "folder" ? data.folders : data.items).find((entry) => entry.id === id);
    if (!item) return;
    const note = kind === "folder" ? "其中的内容会移回未归档。" : "";
    if (!confirm(`删除「${item.name}」？${note}`)) return;
    await api(`${endpoint}/${kind}/${id}`, "DELETE");
    await load();
  }

  function actions(label, markup) {
    return markup ? `<button type="button" class="archive-action-toggle" data-organize="menu"
      title="${esc(label)}" aria-label="${esc(label)}" aria-expanded="false">⋯</button>
      <div class="actions archive-node-actions" hidden>${markup}</div>` : "";
  }

  function control(action, id, label, danger = false) {
    return `<button type="button" class="plain${danger ? " danger-text" : ""}" data-organize="${action}" data-id="${esc(id)}">${label}</button>`;
  }

  function manage(target) {
    const { organize, id } = target.dataset;
    if (organize === "menu") {
      const menu = target.nextElementSibling;
      menu.hidden = !menu.hidden;
      target.setAttribute("aria-expanded", String(!menu.hidden));
    }
    if (organize === "reload") runSafely(load);
    if (organize === "create") createFolder();
    if (organize === "upload") upload(id);
    if (organize === "move") runSafely(() => move(id, true));
    if (organize === "delete-folder") runSafely(() => remove("folder", id));
    if (organize === "delete-document") runSafely(() => remove("document", id));
  }

  function renderFolders(host, cases, { folderContents, manager, projectName }) {
    const selectedFolderSelector = '[data-organize="select-folder"][aria-pressed="true"]';
    const restoreFolderFocus = folderContents && host.contains(document.activeElement)
      && document.activeElement.matches('[data-organize="select-folder"]');
    const managerSelector = '[data-organize="folder-manager"]';
    const restoreManagerFocus = document.activeElement === $(managerSelector, host);
    const counts = new Map();
    const documents = (data?.items || []).filter((item) => item.name !== null);
    for (const item of [...cases, ...documents]) {
      const folder = folderOf(item.id);
      counts.set(folder, (counts.get(folder) || 0) + 1);
    }
    const options = [
      { id: null, name: "全部文档", count: cases.length + documents.length, icon: "nav-icon icon-overview" },
      ...[{ id: "", name: "未归档" }, ...(data?.folders || [])].map(({ id, name }) => ({
        id, name, count: counts.get(id) || 0, icon: "archive-icon archive-icon-folder",
      })),
    ];
    host.innerHTML = `
      <div class="case-archive-heading"><h2>文件夹</h2>
        ${canTest() ? `<button type="button" class="plain" data-organize="folder-manager" aria-haspopup="dialog" aria-controls="${manager.id}"${data ? "" : " disabled"}>管理文件夹</button>` : ""}
      </div>
      ${loadError ? `<div class="archive-status"><p class="error">${esc(loadError)}</p>${control("reload", "", "重试")}</div>` : ""}
      <ul class="archive-tree" aria-label="文件夹">${options.map(({ id, name, count, icon }) => {
        const selected = id === (filter?.id ?? null);
        const disclosure = folderContents ? `aria-expanded="${selected && folderContentsExpanded}"${selected ? ` aria-controls="${esc(folderContents.id)}"` : ""}` : "";
        const marker = folderContents && id !== null ? "archive-chevron" : icon;
        return `
        <li class="archive-tree-entry">
          <button type="button" class="archive-node archive-folder${id === null ? " archive-all" : ""}" data-organize="select-folder"
            data-id="${esc(id ?? "")}" ${id === null ? "data-all" : ""} aria-pressed="${selected}" ${disclosure}>
            <i class="${marker}" aria-hidden="true"></i><span class="archive-node-label">${esc(name)}</span><small>${count}</small>
          </button>
        </li>`;
      }).join("")}</ul>
      ${area === "execution" && documents.some((item) => includes(item.id)) ? `<details class="archive-attachments" ${$(".archive-attachments", host)?.open ? "open" : ""}>
        <summary class="workspace-disclosure">归档附件</summary>
        <ul class="archive-tree">${documents.filter((item) => includes(item.id)).map(({ id, name }) => `
          <li class="archive-tree-entry">
            <a class="archive-node" href="${endpoint}/document/${encodeURIComponent(id)}" download>
              <i class="archive-icon archive-icon-file" aria-hidden="true"></i><span class="archive-node-label">${esc(name)}</span>
            </a>
            ${actions("管理 " + name, (canTest() ? control("move", id, "移动附件") : "") +
              (isAdmin() ? control("delete-document", id, "删除附件", true) : ""))}
        </li>`).join("")}</ul></details>` : ""}`;
    if (folderContents) {
      const selected = $(selectedFolderSelector, host);
      folderContents.hidden = !folderContentsExpanded;
      selected?.closest(".archive-tree-entry").append(folderContents);
      if (restoreFolderFocus) selected?.focus({ preventScroll: true });
    }
    if (manager.open) renderFolderManager(manager, options.slice(1));
    if (canTest()) {
      manager.onclose = () => {
        if (!manager.open && host.isConnected && state.userId === session) $(managerSelector, host)?.focus({ preventScroll: true });
      };
      if (restoreManagerFocus) $(managerSelector, host)?.focus({ preventScroll: true });
    }
    host.onclick = (event) => {
      const target = event.target.closest("[data-organize]");
      if (!target) return;
      if (target.dataset.organize === "select-folder") {
        if (target.getAttribute("aria-pressed") === "true") {
          if (folderContents) {
            folderContentsExpanded = !folderContentsExpanded;
            folderContents.hidden = !folderContentsExpanded;
            target.setAttribute("aria-expanded", String(folderContentsExpanded));
          }
          return;
        }
        const folder = target.hasAttribute("data-all") ? null : target.dataset.id;
        selectFolder(folder);
        $(selectedFolderSelector, host)?.focus({ preventScroll: true });
      } else if (target.dataset.organize === "folder-manager" && data && canTest()) {
        $("[data-folder-manager-project]", manager).textContent = projectName;
        renderFolderManager(manager, options.slice(1));
        showError($("[data-folder-manager-error]", manager));
        manager.showModal();
      } else {
        manage(target);
      }
    };
  }

  function renderFolderManager(dialog, folders) {
    const content = $("[data-folder-manager-content]", dialog);
    const active = content.contains(document.activeElement) ? document.activeElement : null;
    content.innerHTML = `<ul class="folder-manager-list" aria-label="项目文件夹">${folders.map(({ id, name, count }) =>
      `<li>
        <div class="folder-manager-name"><i class="archive-icon archive-icon-folder" aria-hidden="true"></i>
          <strong>${esc(name)}</strong><small>${count} 项</small></div>
        <div class="actions">${control("upload", id, "上传文档")}${id && isAdmin() ? control("delete-folder", id, "删除", true) : ""}</div>
      </li>`).join("")}</ul>`;
    if (active) {
      const { organize, id } = active.dataset;
      const replacement = [...content.querySelectorAll("[data-organize]")].find((button) =>
        button.dataset.organize === organize && button.dataset.id === id);
      (replacement || $('[data-organize="create"]', dialog)).focus({ preventScroll: true });
    }
    dialog.onclick = async (event) => {
      const target = event.target.closest("button[data-organize]");
      if (!target || !canTest()) return;
      const { organize, id } = target.dataset;
      const error = $("[data-folder-manager-error]", dialog);
      showError(error);
      if (organize === "delete-folder") {
        if (!isAdmin()) return;
        target.disabled = true;
        try {
          await remove("folder", id);
          if (!target.isConnected && dialog.open && !dialog.contains(document.activeElement)) {
            $('[data-organize="create"]', dialog).focus({ preventScroll: true });
          }
        } catch (failure) {
          showError(error, failure.message);
        } finally {
          target.disabled = false;
        }
      } else if (organize === "create" || organize === "upload") {
        manage(target);
        $("#accountDialog").addEventListener("close", () => {
          if (!dialog.open) return;
          const selector = organize === "create" ? '[data-organize="create"]' : `[data-organize="upload"][data-id="${CSS.escape(id)}"]`;
          $(selector, dialog)?.focus({ preventScroll: true });
        }, { once: true });
      }
    };
  }

  function render(host, { cases = [], selected = "", title, context = "", count = "", onSelect } = {}) {
    if (!host) return;
    const scroll = $(".archive-tree", host)?.scrollTop || 0;
    const leaves = new Map();
    const addLeaf = (folder, markup) => {
      if (!leaves.has(folder)) leaves.set(folder, []);
      leaves.get(folder).push(markup);
    };
    const fileIcon = '<i class="archive-icon archive-icon-file" aria-hidden="true"></i>';
    const allCases = cases.map((item) => {
      const active = item.id === selected || (filter?.kind === "case" && filter.id === item.id);
      const markup = `<li><button type="button" class="archive-node archive-case" data-organize="case" data-id="${esc(item.id)}" aria-pressed="${active}">
        ${fileIcon}<span class="archive-node-label"><strong>${esc(item.name)}</strong>${item.detail ? `<small>${esc(item.detail)}</small>` : ""}</span>
      </button></li>`;
      addLeaf(folderOf(item.id), markup);
      return markup;
    }).join("");
    for (const item of data?.items || []) {
      if (item.name === null) continue;
      addLeaf(item.folder || "", `<li class="archive-tree-entry">
        <a class="archive-node" href="${endpoint}/document/${esc(item.id)}" download title="${esc("下载 " + item.name)}">
          ${fileIcon}<span class="archive-node-label">${esc(item.name)}</span>
        </a>
        ${actions("管理 " + item.name, (canTest() ? control("move", item.id, "移动") : "") +
          (isAdmin() ? control("delete-document", item.id, "删除", true) : ""))}
      </li>`);
    }
    const folders = data?.folders || [];
    const rootLeaves = leaves.get("")?.join("") || "";
    const groups = area === "execution" && rootLeaves ? [...folders, { id: "", name: "未归档" }] : folders;
    const branches = groups.map((item) => {
      const open = expanded.has(item.id);
      const active = filter?.kind === "folder" && filter.id === item.id;
      const children = leaves.get(item.id)?.join("") || '<li class="archive-tree-empty">文件夹为空</li>';
      const branchId = `${host.id}-${item.id || "unfiled"}`;
      return `<li class="archive-tree-entry">
        <button type="button" class="archive-node archive-folder${active ? " archive-folder-active" : ""}" data-organize="toggle" data-id="${esc(item.id)}"
          aria-expanded="${open}" aria-controls="${esc(branchId)}">
          <i class="archive-icon archive-icon-folder" aria-hidden="true"></i><span class="archive-node-label">${esc(item.name)}</span>
          <i class="archive-chevron" aria-hidden="true"></i>
        </button>
        ${actions("管理 " + item.name, (canTest() && item.id ? control("upload", item.id, "上传文档") : "") +
          (isAdmin() && item.id ? control("delete-folder", item.id, "删除文件夹", true) : ""))}
        <ul class="archive-branch" id="${esc(branchId)}" ${open ? "" : "hidden"}>${children}</ul>
      </li>`;
    }).join("");
    const allBranchId = `${host.id}-all`;
    const allBranch = `<li>
      <button type="button" class="archive-node archive-folder archive-all" data-organize="all"
        aria-expanded="${allOpen}" aria-controls="${esc(allBranchId)}">
        <i class="nav-icon icon-overview" aria-hidden="true"></i><span class="archive-node-label">全部</span>
        <small>${cases.length}</small><i class="archive-chevron" aria-hidden="true"></i>
      </button>
      <ul class="archive-branch" id="${esc(allBranchId)}" ${allOpen ? "" : "hidden"}>
        ${allCases || '<li class="archive-tree-empty">暂无用例</li>'}
      </ul>
    </li>`;
    const contents = allBranch + branches + (area === "manual" ? rootLeaves : "");
    host.innerHTML = `
      <div class="case-archive-heading">
        <div><h2>${esc(title)}</h2>${context || count ? `<small>${esc(context || count)}</small>` : ""}</div>
        ${canTest() && data ? actions("管理归档", control("create", "", "新建文件夹") + control("upload", "", "上传文档")) : ""}
      </div>
      ${loadError ? `<div class="archive-status"><p class="error">${esc(loadError)}</p>${control("reload", "", "重试")}</div>` : ""}
      <ul class="archive-tree" aria-label="${esc(title)}">${contents}</ul>`;
    const tree = $(".archive-tree", host);
    if (tree) tree.scrollTop = scroll;
    host.onclick = (event) => {
      const target = event.target.closest("[data-organize]");
      if (!target) return;
      const { organize, id } = target.dataset;
      if (organize === "all") {
        if (filter) {
          allOpen = true;
          selectFolder(null);
          $('[data-organize="all"]', host)?.focus();
        } else {
          allOpen = !allOpen;
          target.setAttribute("aria-expanded", String(allOpen));
          document.getElementById(allBranchId).hidden = !allOpen;
        }
      }
      if (organize === "toggle") {
        if (!expanded.delete(id)) expanded.add(id);
        const open = target.getAttribute("aria-expanded") === "false";
        target.setAttribute("aria-expanded", String(open));
        document.getElementById(target.getAttribute("aria-controls")).hidden = !open;
      }
      manage(target);
      const branchId = target.closest(".archive-branch")?.id;
      if (organize === "case" && onSelect) onSelect(id, target);
      else if (organize === "case") {
        filter = { kind: "case", id };
        onChange(organize);
        (document.getElementById(branchId) || host)
          .querySelector(`[data-organize="case"][data-id="${CSS.escape(id)}"]`)?.focus();
      }
    };
  }

  return { project, includes, load, move, render, renderFolders, reveal, selectFolder,
    documentUrl(id) { return `${endpoint}/document/${encodeURIComponent(id)}`; },
    removeDocument(id) { return remove("document", id); },
    get documents() { return (data?.items || []).filter((item) => item.name !== null && includes(item.id)); },
    clearCase(id) { if (filter?.kind === "case" && (!id || filter.id === id)) filter = null; },
    get folders() { return data?.folders || []; },
    get selectedFolder() { return filter?.kind === "folder" ? filter.id : null; },
    get filtered() { return filter !== null; }, get ready() { return Boolean(data); } };
}

function editUser(user) {
  const roles = Object.entries(roleLabels).map(([id, label]) =>
    `<option value="${id}" ${(user?.role || "tester") === id ? "selected" : ""}>${label}</option>`).join("");
  accountForm(user ? "编辑账号" : "新建账号",
    `<label>账号<input name="username" autocomplete="off" maxlength="64" ${user ? "readonly" : "required"} value="${esc(user?.username)}"></label>
    <label>角色<select name="role">${roles}</select></label>
    ${user ? `<label class="check"><input name="enabled" type="checkbox" ${user.enabled ? "checked" : ""}> 启用账号</label>` : ""}
    <label>${user ? "重置密码（留空保留原密码）" : "初始密码"}<input name="password" type="password" autocomplete="new-password"
      minlength="8" maxlength="128" ${user ? "" : "required"}></label>`, async (form) => {
    const payload = { role: form.get("role") };
    const password = form.get("password");
    if (password) payload.password = password;
    if (user) payload.enabled = form.has("enabled");
    else payload.username = form.get("username");
    await api("/api/users" + (user ? "/" + user.id : ""), "POST", payload);
    toast(user ? "账号已更新。" : "账号已创建。");
    if (user?.id === state.userId) {
      const session = await api("/api/session");
      if (!session.username) {
        showLogin(false);
        return;
      }
    }
    runSafely(loadUsers);
  });
}

$("#accountDialog").addEventListener("close", (event) => {
  if (!event.currentTarget.open) $("form", event.currentTarget)?.reset();
});

function switchView(name) {
  if (location.hash === "#" + name) route();
  else location.hash = name;
}

let libraryRequest = 0;
async function loadLibrary() {
  const request = ++libraryRequest;
  const library = (await api("/api/library?includeDrafts=1")).filter((item) => item.engine !== "manual");
  if (!state.user || request !== libraryRequest) return;
  setLibrary(library);
}

function setLibrary(library) {
  state.library = library;
  state.libraryLoaded = true;
  const ids = new Set(library.filter((item) => !item.draft).map((item) => item.id));
  for (const id of state.selected) if (!ids.has(id)) state.selected.delete(id);
  if (state.view === "library") renderLibraryRows();
  if (state.view === "overview") renderOverviewProjects();
}

async function loadProjects() {
  const data = await api("/api/requirements/options");
  if (!state.user) return;
  state.projects = data.projects;
  state.projectsLoaded = true;
  if (!state.projects.some((item) => item.id === state.deviceProject)) {
    state.deviceProject = state.projects[0]?.id || "";
    state.environment = null;
  }
  if (state.view === "devices") renderDevices();
  if (state.view === "library") {
    if (!state.projects.some((item) => item.id === state.libraryProject)) state.libraryProject = "";
    loadLibraryOrganizer();
    renderLibraryRows();
  }
  if (state.view === "overview") renderOverviewProjects();
}

const caseProject = (item) => item.projectId || "huange";

function projectOptions(selected) {
  const projects = state.projectsLoaded ? state.projects : [{ id: "huange", name: "欢歌 App" }];
  return projects.map((item) => `<option value="${esc(item.id)}" ${item.id === selected ? "selected" : ""}>${esc(item.name)}</option>`).join("");
}

const online = () => (state.environment?.devices || []).filter((device) => device.status === "device");

async function refreshEnvironment(force, signal) {
  if (!canTest() || state.appiumAction) return;
  const projectId = state.deviceProject;
  const query = new URLSearchParams({ projectId });
  if (force) query.set("refresh", "1");
  const env = await api("/api/environment?" + query, "GET", undefined, signal);
  if (!canTest() || state.deviceProject !== projectId || state.appiumAction) return;
  const changed = JSON.stringify(state.environment) !== JSON.stringify(env);
  state.environment = env;
  const count = online().length;
  const indicator = $("#headerDevice");
  $(".dot", indicator).classList.toggle("online", count > 0);
  const connection = env.connection;
  const source = connection?.local ? "后台主机" : connection?.online ? connection.name : "";
  const status = connection?.local || connection?.online ? `${count} 台手机在线` : "请配对测试电脑";
  $("span", indicator).textContent = status;
  const detail = source ? `${source} · ${status}` : status;
  indicator.title = detail;
  indicator.setAttribute("aria-label", detail);
  if (state.view === "devices" && changed) renderDevices();
  if (state.view === "overview") renderOverviewDevices();
}

let overviewRunsRequest = 0;
const overviewNumber = new Intl.NumberFormat("zh-CN");
const overviewRunColors = { passed: "pass", failed: "fail", partial: "partial", running: "active", queued: "active" };

function renderOverview() {
  page.innerHTML = head("测试运营中心",
    '<span id="overviewUpdated" class="overview-sync" role="status" data-state="loading">正在读取批次状态…</span>',
    button("刷新总览", "refreshOverview")) +
    `<div class="overview" id="overviewMonitor">
    <section class="overview-flow" aria-label="测试工作流">
      <div class="overview-flow-heading"><div><span class="overview-eyebrow">TEST OPERATIONS</span><h2>从需求到结果</h2><p>贯通需求管理、测试设计、执行验证与质量追踪，统一呈现项目进展与运行状态。</p></div>
        ${canTest() ? button("开始一次测试", "overviewFlowNewBatch", "primary") : ""}</div>
      <ol class="overview-flow-steps">
        <li><a href="#project-navigation"><span class="overview-flow-index">01</span><i class="nav-icon icon-project" aria-hidden="true"></i><span><strong>项目与需求</strong><small>管理业务规则与产品导航</small></span><b aria-hidden="true">↗</b></a></li>
        <li><a href="#requirements"><span class="overview-flow-index">02</span><i class="nav-icon icon-document" aria-hidden="true"></i><span><strong>测试设计</strong><small>构建并审阅测试覆盖</small></span><b aria-hidden="true">↗</b></a></li>
        <li><a href="#library"><span class="overview-flow-index">03</span><i class="nav-icon icon-execute" aria-hidden="true"></i><span><strong>执行验证</strong><small>调度设备运行自动化测试</small></span><b aria-hidden="true">↗</b></a></li>
        <li><a href="#runs"><span class="overview-flow-index">04</span><i class="nav-icon icon-report" aria-hidden="true"></i><span><strong>结果追踪</strong><small>跟进批次状态与测试证据</small></span><b aria-hidden="true">↗</b></a></li>
      </ol>
    </section>
    <section class="overview-metrics" aria-label="运行统计">
      <a class="overview-metric" href="#library"><i class="nav-icon icon-document" aria-hidden="true"></i><span>可执行用例</span><strong id="overviewCases">—</strong></a>
      <a class="overview-metric" href="#runs"><i class="nav-icon icon-report" aria-hidden="true"></i><span>累计批次</span><strong id="overviewRunCount">—</strong></a>
      <a class="overview-metric overview-metric-active" href="#runs"><i class="nav-icon icon-execute" aria-hidden="true"></i><span>运行与排队</span><strong id="overviewActive">—</strong></a>
      ${canTest() ? '<a class="overview-metric overview-metric-device" href="#devices"><i class="nav-icon icon-phone" aria-hidden="true"></i><span>在线真机</span><strong id="overviewOnline">—</strong></a>'
        : '<a class="overview-metric" href="#project-navigation"><i class="nav-icon icon-project" aria-hidden="true"></i><span>测试项目</span><strong id="overviewProjectCount">—</strong></a>'}
    </section>
    <div class="overview-grid">
      <section class="panel overview-panel" aria-labelledby="overviewRunsTitle">
        <div class="overview-panel-heading"><h2 id="overviewRunsTitle">执行结果</h2><span>全部批次</span></div>
        <div id="overviewDistribution" class="overview-distribution"><p class="overview-message">正在读取执行结果…</p></div>
        <div id="overviewTrace" class="overview-trace" hidden></div>
      </section>
      <section class="panel overview-panel" aria-labelledby="overviewContextTitle">
        <div class="overview-panel-heading">
          <h2 id="overviewContextTitle">${canTest() ? "设备与服务" : "测试项目"}</h2>
          <a href="${canTest() ? "#devices" : "#project-navigation"}">查看全部 <span aria-hidden="true">↗</span></a>
        </div>
        <div id="overviewContext"><p class="overview-message">正在读取…</p></div>
      </section>
      <section class="panel overview-panel" aria-labelledby="overviewRecentTitle">
        <div class="overview-panel-heading"><h2 id="overviewRecentTitle">最近执行</h2><a href="#runs">全部报告 <span aria-hidden="true">↗</span></a></div>
        <div id="overviewRecent"><p class="overview-message">正在读取执行记录…</p></div>
      </section>
      ${canTest() ? `<section class="panel overview-panel" aria-labelledby="overviewProjectsTitle">
        <div class="overview-panel-heading"><h2 id="overviewProjectsTitle">测试项目</h2><a href="#project-navigation">项目导航 <span aria-hidden="true">↗</span></a></div>
        <div id="overviewProjects"><p class="overview-message">正在读取项目…</p></div>
      </section>` : ""}
    </div>
  </div>`;
  $("#refreshOverview").onclick = () => refreshOverview(true);
  if (canTest()) $("#overviewFlowNewBatch").onclick = () => runSafely(() => openBatch());
  $("#overviewMonitor").onclick = (event) => {
    const item = event.target.closest("[data-overview-run]");
    if (item) runSafely(() => openDetail(item.dataset.overviewRun));
  };
  renderOverviewProjects();
  if (canTest()) renderOverviewDevices();
  refreshOverview();
}

async function refreshOverview(force = false) {
  const refresh = $("#refreshOverview");
  refresh.disabled = true;
  const tasks = [
    [refreshOverviewRuns(), "执行记录"],
    [loadLibrary(), "自动化用例"],
    [loadProjects(), "测试项目"],
  ];
  if (canTest()) tasks.push([refreshEnvironment(force), "设备状态"]);
  try {
    const results = await Promise.allSettled(tasks.map(([request]) => request));
    if (!refresh.isConnected) return;
    const failed = results.flatMap((result, index) => result.status === "rejected" ? [tasks[index][1]] : []);
    if (failed.length) toast("刷新失败：" + failed.join("、"));
    if (!state.projectsLoaded && failed.includes("测试项目")) {
      const projectPanel = canTest() ? $("#overviewProjects") : $("#overviewContext");
      projectPanel.innerHTML = '<p class="overview-message">无法读取项目，点击刷新重试。</p>';
    }
    if (!state.environment && failed.includes("设备状态")) {
      $("#overviewContext").innerHTML = '<p class="overview-message">无法读取设备状态，点击刷新重试。</p>';
    }
  } finally {
    refresh.disabled = false;
  }
}

async function refreshOverviewRuns() {
  const notice = $("#overviewUpdated");
  const ticket = ++overviewRunsRequest;
  try {
    const data = await api("/api/runs");
    if (!notice.isConnected || ticket !== overviewRunsRequest) return;
    renderOverviewRuns(data);
    notice.textContent = `批次更新于 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
    notice.dataset.state = "ready";
  } catch (error) {
    if (!notice.isConnected || ticket !== overviewRunsRequest) return;
    notice.textContent = "批次更新失败";
    notice.dataset.state = "error";
    if ($("#overviewRunCount").textContent === "—") {
      $("#overviewDistribution").innerHTML = '<p class="overview-message">暂时无法读取执行结果。</p>';
      $("#overviewRecent").innerHTML = '<p class="overview-message">点击刷新总览以重试。</p>';
    }
    throw error;
  }
}

function renderOverviewRuns({ stats, total, runs }) {
  const count = (key) => stats[key] || 0;
  const distribution = [
    ["通过", "pass", count("passed")],
    ["部分通过", "partial", count("partial")],
    ["失败", "fail", count("failed")],
    ["运行与排队", "active", count("running") + count("queued")],
  ];
  const remaining = total - distribution.reduce((sum, [, , value]) => sum + value, 0);
  if (remaining > 0) distribution.push(["取消、跳过或中断等", "other", remaining]);
  let angle = 0;
  const segments = distribution.filter(([, , value]) => value > 0).map(([, color, value]) => {
    const start = angle;
    angle += value / total * 360;
    return `var(--overview-${color}) ${start}deg ${angle}deg`;
  });
  const fill = segments.length ? `conic-gradient(${segments.join(",")})` : "var(--line)";
  $("#overviewRunCount").textContent = overviewNumber.format(total);
  $("#overviewActive").textContent = overviewNumber.format(count("running") + count("queued"));
  $("#overviewDistribution").innerHTML = `
    <div class="overview-ring-area"><div class="overview-ring" aria-hidden="true">
      <div><strong>${overviewNumber.format(total)}</strong><span>累计批次</span></div>
    </div></div>
    <dl class="overview-legend">${distribution.map(([label, color, value]) =>
      `<div class="overview-tone-${color}"><dt><i aria-hidden="true"></i>${label}</dt><dd>${overviewNumber.format(value)}</dd></div>`).join("")}
    </dl>`;
  $(".overview-ring", $("#overviewDistribution")).style.setProperty("--ring-fill", fill);
  const recent = $("#overviewRecent");
  const trace = $("#overviewTrace");
  const focusedRun = document.activeElement?.closest("[data-overview-run]");
  const focusedPanel = focusedRun?.closest("#overviewTrace, #overviewRecent");
  const traceRuns = runs.slice(0, 12).reverse();
  trace.hidden = !traceRuns.length;
  trace.innerHTML = traceRuns.length ? `
    <div class="overview-trace-heading"><h3>最近 ${traceRuns.length} 个批次</h3><span>由旧到新 →</span></div>
    <ol class="overview-trace-list">${traceRuns.map((run) => {
      const description = `${clock(run.created)} · ${run.name} · ${labels[run.status] || run.status}`;
      const color = overviewRunColors[run.status] || "other";
      return `<li><button type="button" class="overview-tone-${color}" data-overview-run="${esc(run.id)}"
        aria-label="${esc(description)}" title="${esc(description)}"><span aria-hidden="true"></span></button></li>`;
    }).join("")}</ol>` : "";
  recent.innerHTML = runs.length ? `<ul class="overview-recent-list">${runs.slice(0, 5).map((run) =>
    `<li><button class="overview-run" type="button" data-overview-run="${esc(run.id)}">
      <span class="overview-run-name"><strong>${esc(run.name)}</strong><small>${esc(resultSummary(run))}</small></span>
      ${badge(run.status, labels[run.status] || run.status)}<time datetime="${esc(run.created)}">${esc(clock(run.created))}</time>
    </button></li>`).join("")}</ul>` : '<p class="overview-message">提交执行批次后，结果会显示在这里。</p>';
  if (focusedPanel) {
    focusedPanel.querySelector(`[data-overview-run="${CSS.escape(focusedRun.dataset.overviewRun)}"]`)?.focus({ preventScroll: true });
  }
}

function renderOverviewProjects() {
  const cases = state.library.filter((item) => !item.draft);
  if (state.libraryLoaded) $("#overviewCases").textContent = overviewNumber.format(cases.length);
  if (!state.projectsLoaded) return;
  const target = canTest() ? $("#overviewProjects") : $("#overviewContext");
  if (!canTest()) $("#overviewProjectCount").textContent = overviewNumber.format(state.projects.length);
  target.innerHTML = state.projects.length ? `<ul class="overview-project-list">${state.projects.map((project) => {
    const total = cases.filter((item) => caseProject(item) === project.id).length;
    const href = "#project-navigation?project=" + encodeURIComponent(project.id);
    return `<li><a href="${href}" class="overview-project">
      <i aria-hidden="true" class="nav-icon icon-project"></i><span><strong>${esc(project.name)}</strong>
        <small>${state.libraryLoaded ? `${overviewNumber.format(total)} 条可执行用例` : "正在读取用例数…"}</small></span><span aria-hidden="true">↗</span>
    </a></li>`;
  }).join("")}</ul>` : '<p class="overview-message">暂无测试项目。</p>';
}

function renderOverviewDevices() {
  const env = state.environment;
  if (!env) return;
  const devices = online();
  const hasConnection = env.connection?.online;
  $("#overviewOnline").textContent = overviewNumber.format(devices.length);
  const services = [
    ["连接来源", env.connection?.local ? "后台主机" : hasConnection ? env.connection.name : "待配对", hasConnection],
    ["Appium", env.appium?.ready ? "就绪" : env.appium?.state === "starting" ? "启动中" : "未就绪", env.appium?.ready],
    ["ADB", env.adb ? "就绪" : "未就绪", env.adb],
  ];
  $("#overviewContext").innerHTML = `<dl class="overview-service">${services.map(([label, value, ready]) =>
    `<div><dt>${label}</dt><dd class="${ready ? "is-ready" : ""}"><i class="dot${ready ? " online" : ""}" aria-hidden="true"></i> ${esc(value)}</dd></div>`).join("")}</dl>
    <div class="overview-device-list">${devices.length ? devices.slice(0, 3).map((device) =>
      `<span><i aria-hidden="true" class="nav-icon icon-phone"></i>${esc(device.model || device.serial)}</span>`).join("")
      : '<span>暂无在线真机</span>'}${devices.length > 3 ? `<a href="#devices">另有 ${devices.length - 3} 台</a>` : ""}</div>`;
}

function deviceOptions(selected, optional = false, items = online()) {
  return `<option value="">${optional ? "无需设备 / 请选择设备" : "请选择在线设备"}</option>` +
    items.map((device) => `<option value="${esc(device.serial)}" ${selected === device.serial ? "selected" : ""}>${esc(device.model)} · ${esc(device.serial)}</option>`).join("");
}

const runDistributionStatuses = ["passed", "failed", "running", "queued", "partial", "skipped", "stopped", "interrupted", "cancelled"];

function renderRuns() {
  page.innerHTML = head("质量看板", "集中追踪测试批次、执行结论与运行证据，持续掌握项目质量状态。",
    canTest() ? button("＋ 新建批次", "newBatch", "primary") : "") + `
    <section class="panel runs-list">
      <div class="panel-top"><div><h2>执行批次</h2><p id="totalRuns">正在读取执行记录</p></div>
      <div class="actions"><a class="secondary" id="exportRuns">导出当前结果</a>${button("刷新", "refreshRuns")}</div></div>
      <div class="filter-row runs-filters"><input id="runSearch" type="search" placeholder="搜索批次、版本或设备" aria-label="搜索批次">
      <select id="runStatus" aria-label="筛选状态"><option value="">全部状态</option>${Object.entries(labels).map(([key, label]) => `<option value="${key}">${label}</option>`).join("")}</select></div>
      <div class="scroll-table"><table class="runs-table"><thead><tr><th scope="col">执行批次</th><th scope="col">测试版本</th><th scope="col">状态</th><th scope="col">结果</th><th scope="col">创建时间</th><th scope="col">操作</th></tr></thead><tbody id="runRows"></tbody></table></div>
      <div id="runsEmpty" class="empty-container"><div class="empty"><p>正在加载…</p></div></div>
      <div id="pagination" class="table-foot" hidden><span id="pageNumber"></span><div class="actions">${button("上一页", "previousPage")}${button("下一页", "nextPage")}</div></div>
    </section>
    <details class="panel runs-statistics"><summary class="workspace-disclosure">查看执行统计</summary>
    <div class="runs-statistics-body">
    <section id="metrics" class="metrics" aria-label="执行统计">
      ${[["累计批次", "", "▤"], ["通过", "pass", "✓"], ["失败", "fail", "×"], ["执行或排队中", "active", "◷"]].map(([label, css, icon], index) =>
        `<div class="metric ${css}"><small>${label}</small><span class="metric-icon" aria-hidden="true">${icon}</span><strong id="metric${index}">—</strong></div>`).join("")}
    </section>
    <section class="run-distribution" id="runDistribution" aria-labelledby="runDistributionTitle">
      <div class="run-distribution-heading"><h2 id="runDistributionTitle">批次状态分布</h2></div>
      <div class="run-distribution-track" aria-hidden="true">
        ${runDistributionStatuses.map((status) => `<span class="run-distribution-segment" data-status="${status}" hidden></span>`).join("")}
      </div>
      <p class="muted" id="runDistributionMessage">正在读取批次状态…</p>
      <div class="run-distribution-filters" role="group" aria-label="按批次状态筛选" hidden>
        ${["", ...runDistributionStatuses].map((status) => `<button type="button" class="run-distribution-filter" data-run-status-filter="${status}" aria-pressed="false">
          <span>${labels[status] || "全部"}</span><strong>0</strong></button>`).join("")}
      </div>
    </section>
    </div></details>`;
  $("#runSearch").value = state.filters.q;
  const statusSelect = $("#runStatus");
  statusSelect.value = state.filters.status;
  let debounce;
  $("#runSearch").oninput = (event) => {
    state.filters.q = event.target.value;
    state.filters.page = 1;
    state.refreshRequest++;
    clearTimeout(debounce);
    debounce = setTimeout(() => runSafely(refreshRuns), 180);
  };
  const filterByStatus = (status) => {
    statusSelect.value = status;
    state.filters.status = status;
    state.filters.page = 1;
    updateRunDistributionSelection();
    runSafely(refreshRuns);
  };
  statusSelect.onchange = () => filterByStatus(statusSelect.value);
  $("#runDistribution").onclick = (event) => {
    const filter = event.target.closest("[data-run-status-filter]");
    if (filter) filterByStatus(filter.dataset.runStatusFilter);
  };
  $("#previousPage").onclick = () => { state.filters.page--; runSafely(refreshRuns); };
  $("#nextPage").onclick = () => { state.filters.page++; runSafely(refreshRuns); };
  if (canTest()) $("#newBatch").onclick = () => runSafely(() => openBatch());
  $("#refreshRuns").onclick = () => runSafely(refreshRuns);
  $("#runRows").onclick = (event) => {
    const target = event.target.closest("[data-run]");
    if (!target) return;
    if (target.hasAttribute("data-delete")) runSafely(() => deleteRun(target));
    else if (target.hasAttribute("data-log")) runSafely(() => openRunLog(target.dataset.run));
    else runSafely(() => openDetail(target.dataset.run));
  };
  runSafely(refreshRuns);
}

async function refreshRuns() {
  if (state.view !== "runs") return;
  const ticket = ++state.refreshRequest;
  const query = new URLSearchParams(state.filters);
  $("#exportRuns").href = "/api/runs/export?" + query;
  const data = await api("/api/runs?" + query);
  if (state.view !== "runs" || ticket !== state.refreshRequest) return;
  const { stats, total, runs } = data;
  const pages = Math.max(1, Math.ceil(total / 20));
  if (state.filters.page > pages) {
    state.filters.page = pages;
    await refreshRuns();
    return;
  }
  const batchCount = Object.values(stats).reduce((sum, value) => sum + value, 0);
  const metrics = [batchCount, stats.passed, stats.failed, stats.running + stats.queued];
  metrics.forEach((value, index) => { $(`#metric${index}`).textContent = value; });
  updateRunDistribution(stats, batchCount);
  $("#totalRuns").textContent = `${total} 个批次`;
  const rows = $("#runRows");
  const focused = rows.contains(document.activeElement) ? document.activeElement : null;
  const markup = runs.map((run) => `<tr>
    <td><button type="button" class="plain title-button" data-run="${run.id}">${esc(run.name)}</button><small>${run.caseCount} 条用例 · ${run.serial ? "1 台设备" : "环境自检"}</small></td>
    <td>${esc(run.version || "—")}</td><td>${badge(run.status)}</td>
    <td class="run-result"><strong>${resultSummary(run)}</strong>
      ${run.summary?.total > 0 && !["queued", "running"].includes(run.status)
        ? `<progress class="run-pass-rate" value="${esc(run.summary.passed)}" max="${esc(run.summary.total)}" aria-label="通过进度"></progress>` : ""}
      ${!run.summary?.total ? `<small>${esc(run.summary?.conclusion)}</small>` : ""}</td>
    <td class="muted">${clock(run.created)}</td><td><div class="actions"><button type="button" class="plain" data-run="${run.id}">查看报告</button>
      <button type="button" class="plain" data-run="${run.id}" data-log ${run.hasLog ? "" : "disabled"}>查看日志</button>
      ${isAdmin() ? `<button type="button" class="plain danger-text" data-run="${run.id}" data-delete data-name="${esc(run.name)}" ${["queued", "running"].includes(run.status) || deletingRuns.has(run.id) ? "disabled" : ""}>删除</button>` : ""}</div></td></tr>`).join("");
  if (rows.innerHTML !== markup) {
    rows.innerHTML = markup;
    if (focused?.dataset.run) {
      const controls = [...rows.querySelectorAll(`[data-run="${CSS.escape(focused.dataset.run)}"]`)];
      const replacement = controls.find((control) => control.className === focused.className
        && control.hasAttribute("data-log") === focused.hasAttribute("data-log"));
      (replacement && !replacement.disabled ? replacement : controls[0] || $("#refreshRuns"))?.focus({ preventScroll: true });
    }
  }
  $("#runsEmpty").hidden = Boolean(runs.length);
  if (!runs.length) {
    const filtering = state.filters.q || state.filters.status;
    $("#runsEmpty").innerHTML = filtering
      ? empty("没有符合条件的批次", "修改搜索词或状态后重试。")
      : empty("还没有执行批次", "执行结果会保存在这里。");
  }
  $("#pagination").hidden = pages <= 1;
  $("#pageNumber").textContent = `第 ${state.filters.page} / ${pages} 页`;
  $("#previousPage").disabled = state.filters.page === 1;
  $("#nextPage").disabled = state.filters.page >= pages;
}

function updateRunDistribution(stats, batchCount) {
  const chart = $("#runDistribution");
  const message = $("#runDistributionMessage");
  message.textContent = "暂无执行批次";
  message.hidden = batchCount > 0;
  $(".run-distribution-filters", chart).hidden = batchCount === 0;
  for (const segment of chart.querySelectorAll(".run-distribution-segment")) {
    const status = segment.dataset.status;
    const count = stats[status] || 0;
    segment.hidden = count === 0;
    segment.style.flexGrow = count;
    segment.title = `${labels[status]} ${count} 个批次`;
  }
  for (const filter of chart.querySelectorAll("[data-run-status-filter]")) {
    const status = filter.dataset.runStatusFilter;
    const count = status ? stats[status] || 0 : batchCount;
    $("strong", filter).textContent = count;
    filter.dataset.count = count;
  }
  updateRunDistributionSelection();
}

function updateRunDistributionSelection() {
  const chart = $("#runDistribution");
  for (const filter of chart.querySelectorAll("[data-run-status-filter]")) {
    const status = filter.dataset.runStatusFilter;
    const selected = status === state.filters.status;
    filter.hidden = Boolean(status) && filter.dataset.count === "0" && !selected;
    filter.setAttribute("aria-pressed", String(selected));
  }
}

function resultSummary(run) {
  const counts = run.summary || run.counts;
  const parts = [];
  if (counts?.passed) parts.push(`${counts.passed} 通过`);
  if (counts?.failed) parts.push(`${counts.failed} 失败`);
  if (counts?.skipped) parts.push(`${counts.skipped} 跳过`);
  if (counts?.remaining) parts.push(`${counts.remaining} 未完成`);
  return parts.join(" · ") || "—";
}

const deletingRuns = new Set();
async function deleteRun(target) {
  const id = target.dataset.run;
  if (deletingRuns.has(id) || !confirm(`删除批次「${target.dataset.name}」？日志、报告和截图文件也会一起删除。`)) return;
  deletingRuns.add(id);
  target.disabled = true;
  try {
    await api(batchURL(id), "DELETE");
    if (state.detail === id) state.detail = "";
    toast("批次及其文件已删除。");
  } finally {
    deletingRuns.delete(id);
    target.disabled = false;
    if (state.view === "runs") runSafely(refreshRuns);
  }
}

let batchRequest = 0;
const rerunOptions = (selected) => Array.from({ length: 11 }, (_, count) =>
  new Option(`${count} 次`, String(count), false, count === selected));

function preferredReruns() {
  try {
    const saved = localStorage.getItem("app-lab-reruns-" + state.userId);
    if (saved !== null && /^(?:[0-9]|10)$/.test(saved)) return Number(saved);
  } catch {
    // The batch can still be configured without browser storage.
  }
  return 1;
}

async function openBatch(ids = [], retry = false, preferredSerial = "") {
  const dialog = $("#batchDialog");
  const form = $("#batchForm");
  if (dialog.open && !retry) return;
  const ticket = ++batchRequest;
  const project = $("#batchProject");
  const destination = $("#batchExecutionTarget");
  const devices = $("#batchDevices");
  const status = $("#batchDeviceStatus");
  const caseList = $("#batchCases");
  const caseStatus = $("#batchCaseStatus");
  const errorNode = $("#batchError");
  const submit = $("button[type=submit]", form);
  const reload = $("#reloadBatch");
  if (!retry) {
    form.reset();
    $(".batch-options", form).open = false;
    $("#batchReruns").replaceChildren(...rerunOptions(preferredReruns()));
  }
  showError(errorNode);
  reload.hidden = true;
  destination.disabled = project.disabled = devices.disabled = submit.disabled = true;
  destination.onchange = project.onchange = null;
  project.replaceChildren(new Option("正在加载项目…", ""));
  devices.replaceChildren(new Option("正在读取设备…", ""));
  caseList.replaceChildren();
  caseList.hidden = true;
  caseStatus.textContent = "正在加载可执行用例…";
  status.textContent = "";
  if (!dialog.open) dialog.showModal();
  const current = () => dialog.open && ticket === batchRequest && state.user;
  try {
    await Promise.all([loadLibrary(), loadProjects()]);
    if (!current()) return;
    if (!state.projects.length) throw new Error("请先在项目大厅新增项目。");
    const cases = state.library.filter((item) => !item.draft);
    const chosen = cases.filter((item) => ids.includes(item.id) && item.engine !== "health");
    if (new Set(chosen.map(caseProject)).size > 1) throw new Error("请分别执行不同项目的用例。");
    project.innerHTML = projectOptions(chosen.length ? caseProject(chosen[0]) : state.libraryProject || "huange");
    destination.disabled = project.disabled = false;
    let deviceRequest = 0;
    let targetReady = false;
    const updateSubmit = () => {
      const checks = [...caseList.querySelectorAll("input:checked")];
      const needsDevice = destination.value === "virtual" || checks.some((input) => input.dataset.engine !== "health");
      submit.disabled = Boolean(form.dataset.submitting) || !targetReady || !checks.length || (needsDevice && !devices.value);
    };
    const populate = async (selectedCases = ids) => {
      const request = ++deviceRequest;
      showError(errorNode);
      targetReady = false;
      devices.disabled = true;
      devices.replaceChildren(new Option("正在读取设备…", ""));
      status.textContent = "";
      const selected = project.value;
      const virtual = destination.value === "virtual";
      const availableCases = cases.filter((item) => item.engine === "health" || caseProject(item) === selected);
      caseList.innerHTML = availableCases.map((item) =>
        `<label class="check choose-case"><input type="checkbox" name="cases" value="${esc(item.id)}" data-engine="${esc(item.engine)}" ${selectedCases.includes(item.id) ? "checked" : ""}>
        <span>${esc(item.name)}<small>${[item.module, engineLabels[item.engine]].filter(Boolean).map(esc).join(" · ")}</small></span></label>`).join("");
      caseList.hidden = !availableCases.length;
      caseStatus.textContent = availableCases.length ? "" : "当前项目暂无可执行用例。请选择其他项目，或在「用例管理」添加可执行用例。";
      updateSubmit();
      const [discovery, config, connection] = await Promise.all([
        api(virtual ? "/api/devices/virtual" : "/api/devices").then(
          (items) => ({ items: items.filter((item) => item.status === "device") }),
          (error) => ({ items: virtual ? [] : online(), error: error.message }),
        ),
        virtual ? {} : api("/api/projects/" + selected + "/execution").catch((error) => ({ error: error.message })),
        virtual ? null : api("/api/device-connection").catch((error) => ({ error: error.message })),
      ]);
      if (!current() || request !== deviceRequest) return;
      const onlineDefault = discovery.items.some((item) => item.serial === config.serial);
      const preferred = discovery.items.find((item) => item.serial === preferredSerial);
      const serial = preferred?.serial || (onlineDefault ? config.serial : discovery.items[0]?.serial);
      devices.innerHTML = deviceOptions(serial, true, discovery.items);
      targetReady = virtual || Boolean(connection?.online);
      devices.disabled = !targetReady;
      status.textContent = !targetReady ? connection?.error || "请先在「资源与支持」连接这台电脑，然后重新选择执行位置。"
        : discovery.error || config.error || (virtual
        ? (discovery.items.length ? "任务使用后台的测试框架和 Appium 执行。" : "后台没有在线的 Android 模拟器，请先在后台主机启动虚拟设备。")
        : !discovery.items.length
        ? (availableCases.some((item) => item.engine === "health") ? "当前没有在线设备，可以运行工作台环境自检。" : "当前没有在线设备。")
        : config.serial && !onlineDefault ? "项目默认设备已离线，请选择其他设备。" : "");
      updateSubmit();
    };
    caseList.onchange = devices.onchange = updateSubmit;
    project.onchange = () => runSafely(populate);
    destination.onchange = () => runSafely(() => populate([...caseList.querySelectorAll("input:checked")].map((input) => input.value)));
    const item = ids.length === 1 && cases.find((test) => test.id === ids[0]);
    if (!retry) {
      form.elements.name.value = item ? item.name.slice(0, 100) : `执行批次 · ${clock(new Date())}`;
      form.elements.version.value = item?.version || "";
    }
    await populate();
  } catch (error) {
    if (!current()) return;
    caseList.hidden = true;
    caseStatus.textContent = "";
    showError(errorNode, error.message);
    reload.hidden = false;
    reload.onclick = () => runSafely(() => openBatch(ids, true, preferredSerial));
  }
}

$("#batchForm").onsubmit = async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  if (form.dataset.submitting) return;
  const values = new FormData(form);
  const submit = $("button[type=submit]", form);
  form.dataset.submitting = "true";
  submit.disabled = true;
  showError($("#batchError"));
  try {
    const run = await api("/api/runs", "POST", {
      ids: values.getAll("cases"), name: values.get("name"), version: values.get("version"), serial: values.get("serial"),
      projectId: values.get("projectId"), executionTarget: values.get("executionTarget"), reruns: Number(values.get("reruns")),
    });
    $("#batchDialog").close();
    state.selected.clear();
    state.filters = { q: "", status: "", page: 1 };
    switchView("runs");
    await openDetail(run.id);
  } catch (error) {
    showError($("#batchError"), error.message);
  } finally {
    delete form.dataset.submitting;
    if ($("#batchDialog").open) $("#batchCases").onchange?.();
  }
};

async function openDetail(id) {
  state.detail = id;
  const run = await api(batchURL(id));
  if (state.detail !== id) return;
  const dialog = $("#detailDialog");
  renderDetail(run);
  if (!dialog.open) dialog.showModal();
}

async function openRunLog(id) {
  const dialog = $("#logDialog");
  const run = await api(batchURL(id, "log-preview"));
  dialog.innerHTML = `<div class="dialog-head"><div><h2>执行日志</h2><p>${esc(run.name)}</p></div>
      <button type="button" class="icon-button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body"><pre class="log" tabindex="0">${esc(run.log || "暂无日志。")}</pre></div>
    <div class="dialog-foot"><button type="button" class="secondary" id="reloadRunLog">刷新日志</button>
      ${run.hasLog && canTest() ? `<a class="primary" href="${batchURL(id, "log")}">下载完整日志</a>` : ""}</div>`;
  $("#reloadRunLog").onclick = () => runSafely(() => openRunLog(id));
  if (!dialog.open) dialog.showModal();
}

function renderConclusion(run) {
  const summary = run.summary;
  const heading = `<div class="report-heading"><h3>执行结论</h3>${badge(run.status)}</div>`;
  if (!summary) return `<section class="report-conclusion">${heading}<p>${esc(resultSummary(run))}</p></section>`;
  const entries = [
    [summary.unit === "step" ? "用例数（按步骤）" : "用例总数", summary.total], ["通过", summary.passed], ["失败", summary.failed],
    ["跳过", summary.skipped], ["未完成", summary.remaining],
    ["通过率", summary.rate == null ? "—" : summary.rate + "%"],
    ["批次耗时", summary.duration == null ? "—" : summary.duration + " 秒"],
  ];
  return `<section class="report-conclusion">${heading}<p>${esc(summary.conclusion)}</p>
    <dl class="report-stats">${entries.map(([label, value]) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl></section>`;
}

function reportCaseBadge(result) {
  return result.status === "passed" && result.failureEvidence?.length
    ? badge("passed", "重跑通过")
    : badge(result.status);
}

function reportFirstFailure(results) {
  for (const result of results) {
    const captured = result.failureEvidence?.[0];
    if (captured) return { result, evidence: captured };
    const step = result.steps?.find((entry) => entry.status === "failed");
    const test = result.tests?.find((entry) => entry.status === "failed");
    if (result.status === "failed" || step || test) {
      return { result, evidence: { step, error: step?.actual || test?.message || result.error,
        test: test?.name, log: test?.detail } };
    }
  }
  return null;
}

function renderReportFailure(run, evidence, disclosureId, fallbackName) {
  const step = evidence.step;
  const stepLabel = [step?.group, step?.number ? `第 ${step.number} 步` : "", step?.name].filter(Boolean).join(" · ");
  const phase = { setup: "准备阶段", call: "用例执行", teardown: "清理阶段" }[evidence.phase];
  const attempts = [evidence.caseAttempt ? `用例第 ${evidence.caseAttempt} 次执行` : "",
    evidence.stepAttempt ? `步骤第 ${evidence.stepAttempt} 次执行` : "", phase].filter(Boolean).join(" · ");
  const screenshot = evidence.screenshot ? esc(batchURL(run.id, evidence.screenshot)) : "";
  return `<div class="report-failure-evidence">
    <div class="report-failure-copy">
      <strong>${esc(stepLabel || evidence.test || fallbackName)}</strong>
      ${attempts ? `<small>${esc(attempts)}</small>` : ""}
      ${evidence.error && evidence.error !== step?.actual ? `<p class="error report-failure-error">${esc(evidence.error)}</p>` : ""}
      ${step?.expected || step?.actual ? `<dl class="report-failure-values">
        ${step.expected ? `<div><dt>预期</dt><dd>${esc(step.expected)}</dd></div>` : ""}
        ${step.actual ? `<div><dt>实际</dt><dd class="error">${esc(step.actual)}</dd></div>` : ""}
      </dl>` : ""}
      ${evidence.log ? `<details class="report-failure-log" id="${disclosureId}"><summary>失败时日志</summary><pre class="log" tabindex="0">${esc(evidence.log)}</pre></details>` : ""}
    </div>
    ${screenshot ? `<a class="report-failure-shot" href="${screenshot}" target="_blank" rel="noopener"><img alt="" src="${screenshot}" loading="lazy"><small>打开截图</small></a>` : ""}
  </div>`;
}

function renderCaseResult(run, result, index, featuredFailure) {
  const groups = [];
  for (const step of result.steps || []) {
    const group = groups.at(-1);
    if (!group || group.source !== step.source || group.name !== step.group || step.number === 1) {
      groups.push({ source: step.source, name: step.group, steps: [] });
    }
    groups.at(-1).steps.push(step);
  }
  const tests = result.tests || [];
  const evidence = result.failureEvidence || [];
  const remainingEvidence = featuredFailure ? evidence.slice(1) : evidence;
  const failureScreenshots = new Set(evidence.map((item) => item.screenshot));
  const screenshots = (result.screenshots || []).filter((file) => !failureScreenshots.has(file));
  return `<details class="result report-case" id="reportCase${index}">
    <summary><span class="report-case-heading"><strong>${esc(result.name)}</strong>
      <small>${result.seconds != null ? `${esc(result.seconds)} 秒` : ""}</small></span>${reportCaseBadge(result)}</summary>
    <div class="report-case-body">
    ${result.module ? `<small>${esc(result.module)}</small>` : ""}
    ${result.source ? `<small><code>${esc(result.source)}</code></small>` : ""}
    ${result.revision ? `<small>用例版本 ${esc(result.caseVersion || "—")} · 内容指纹 <code title="${esc(result.revision)}">${esc(result.revision.slice(0, 12))}</code></small>` : ""}
    ${result.origin ? `<small>关联需求 <a href="/api/requirements/files/${esc(result.origin.projectId)}/${esc(result.origin.archiveId)}/${result.origin.reviewVersion ? "review-" + esc(result.origin.reviewVersion) + ".json" : "test-cases.json"}">${result.origin.caseCodes?.length ? "整份归档" : esc(result.origin.caseCode)} · ${result.origin.reviewVersion ? "审核版本 " + esc(result.origin.reviewVersion) : "原始生成版本"} ↓</a></small>` : ""}
    ${result.error ? `<p class="error">${esc(result.error)}</p>` : ""}
    ${result.evidenceWarning ? `<small>${esc(result.evidenceWarning)}</small>` : ""}
    ${result.stepSource === "legacy" ? '<small>历史步骤根据已保存的日志与用例文件匹配。</small>' : ""}
    ${remainingEvidence.length ? `<details class="report-failure-history" id="reportFailureHistory${index}">
      <summary>${featuredFailure ? "其余失败记录" : "失败记录"} · ${remainingEvidence.length} 条</summary>
      ${remainingEvidence.map((item, attempt) => renderReportFailure(run, item, `reportFailureLog${index}-${attempt}`, result.name)).join("")}
    </details>` : ""}
    ${groups.map((group) => `<section class="case-step-group">
      ${group.name ? `<h4>${esc(group.name)}</h4><small><code>${esc(group.source)}</code></small>` : ""}
      <div class="scroll-table"><table class="result-step-table"><thead><tr><th scope="col">步骤</th><th scope="col">操作 / 校验</th><th scope="col">预期结果</th><th scope="col">实际结果</th></tr></thead>
      <tbody>${group.steps.map((step, index) => `<tr><td>${step.number || index + 1}</td><td>${esc(step.name)}</td><td>${esc(step.expected || "—")}</td>
        <td>${badge(step.status, stepStates[step.status] || labels[step.status])}${step.retries ? '<small>已重试当前步骤</small>' : ""}${step.actual ? `<p>${esc(step.actual)}</p>` : ""}</td></tr>`).join("")}</tbody></table></div></section>`).join("")}
    ${tests.length ? `<details class="test-runner-result" id="reportPytest${index}"><summary>Pytest 执行记录</summary>
      <ul class="report-steps">${tests.map((test, testIndex) => `<li><div>${badge(test.status)} <strong>${esc(test.name)}</strong>
        ${test.time ? ` <small>${esc(test.time)} 秒</small>` : ""}</div>
        ${test.message ? `<p class="${test.status === "failed" ? "error" : "muted"}">${esc(test.message)}</p>` : ""}
        ${test.detail ? `<details id="reportPytestDetail${index}-${testIndex}"><summary>查看原始信息</summary><pre class="log" tabindex="0">${esc(test.detail)}</pre></details>` : ""}</li>`).join("")}</ul></details>` : ""}
    ${screenshots.length ? `<div class="evidence">${screenshots.map((file, screenshotIndex) => {
      const url = esc(batchURL(run.id, file));
      return `<a href="${url}" target="_blank" rel="noopener"><img alt="证据截图 ${screenshotIndex + 1}" src="${url}" loading="lazy"></a>`;
    }).join("")}</div>` : ""}</div></details>`;
}

function renderDetail(run) {
  const canControl = canTest() && run.canControl;
  const actions = [
    canControl && run.status === "queued" ? button("取消排队", "cancelRun") : "",
    canControl && run.status === "running" ? `<button class="secondary" type="button" id="stopRun" ${run.stopRequested ? "disabled" : ""}>${run.stopRequested ? "正在停止…" : "停止执行"}</button>` : "",
    canControl && run.canRetryFailed ? button("仅重跑失败用例", "retryFailed") : "",
    canControl && !["queued", "running"].includes(run.status) ? button("重新执行", "retryRun") : "",
    run.hasLog ? button("查看日志", "reportRunLog") : "",
    run.hasSummary ? `<a class="secondary" href="${batchURL(run.id, "summary")}">下载报告 JSON</a>` : "",
    run.hasReport ? `<a class="primary" href="${batchURL(run.id, "report")}">下载报告 XML</a>` : "",
  ].join("");
  const content = $("#details");
  const dialog = $("#detailDialog");
  const sameRun = dialog.open && content.dataset.runId === run.id;
  const opened = sameRun ? Array.from(content.querySelectorAll("details[open][id]"), (node) => node.id) : [];
  const focused = content.contains(document.activeElement) ? document.activeElement : null;
  const focus = focused?.id;
  const summaryFocus = sameRun && focused?.matches("summary") ? focused.parentElement.id : "";
  const results = run.results || [];
  const firstFailure = reportFirstFailure(results);
  const metadata = run.executionProfile || run.serial || run.artifactPath || Number.isInteger(run.reruns);
  content.dataset.runId = run.id;
  content.innerHTML = `<div class="dialog-head"><div><h2>${esc(run.name)}</h2><p>${esc(run.version || "—")} · ${clock(run.created)}</p></div><button type="button" id="closeDetail" class="icon-button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body report-body">
      ${renderConclusion(run)}
      ${run.status === "running" && run.progress ? `<div class="artifact-path" role="status">
        <strong>${run.stopRequested ? "正在停止" : "正在执行"} · ${run.progress.caseIndex} / ${run.caseCount} 组</strong>
        <span>${esc(run.progress.caseName)}${run.progress.step ? " · 步骤 " + esc(run.progress.step.number) + " · " + esc(run.progress.step.name) : ""}</span>
      </div>` : ""}
      ${firstFailure ? `<section class="report-failure">
        <div class="report-heading"><h3>首个失败</h3>${reportCaseBadge(firstFailure.result)}</div>
        <p class="muted">${esc(firstFailure.result.name)}</p>
        ${renderReportFailure(run, firstFailure.evidence, "reportFeaturedLog", "用例执行")}
      </section>` : ""}
      ${results.length ? `<section class="report-cases"><h3>用例执行记录</h3>${results.map((result, index) => renderCaseResult(
        run, result, index, firstFailure?.result === result ? firstFailure.evidence : null,
      )).join("")}</section>` : ""}
      ${metadata ? `<details class="report-metadata" id="reportMetadata"><summary>执行环境</summary><div class="report-case-body">
      ${run.executionProfile ? `<small>${esc(run.executionProfile.projectName || run.executionProfile.projectId)}
        ${run.executionProfile.environment ? " · " + esc(run.executionProfile.environment) : ""}
        ${run.appVersion ? " · " + esc(run.appVersion.package || "") + " · " + esc(run.appVersion.error || [run.appVersion.versionName, run.appVersion.versionCode].filter(Boolean).join(" / ")) : ""}
        ${run.parentRunId ? ` · <button class="plain" type="button" id="parentRun">来源批次</button>` : ""}
      </small>` : ""}
      ${run.serial ? `<small>${run.stationName ? esc(run.stationName) + " · " : ""}设备 <code>${esc(run.serial)}</code>${run.started ? " · 开始 " + clock(run.started) : ""}${run.finished ? " · 结束 " + clock(run.finished) : ""}</small>` : ""}
      ${Number.isInteger(run.reruns) ? `<small>用例失败重跑次数 ${run.reruns} 次</small>` : ""}
      ${run.artifactPath ? `<div class="artifact-path"><strong>报告目录</strong><code>${esc(run.artifactPath)}</code></div>` : ""}
      </div></details>` : ""}
    </div>${actions ? `<div class="dialog-foot report-actions">${actions}</div>` : ""}`;
  for (const id of opened) document.getElementById(id)?.setAttribute("open", "");
  if (dialog.open && focus) document.getElementById(focus)?.focus({ preventScroll: true });
  if (summaryFocus) document.getElementById(summaryFocus)?.querySelector(":scope > summary")?.focus({ preventScroll: true });
  if ($("#reportRunLog")) $("#reportRunLog").onclick = () => runSafely(() => openRunLog(run.id));
  if ($("#cancelRun")) $("#cancelRun").onclick = () => runSafely(async () => {
    await api(batchURL(run.id, "cancel"), "POST", {});
    await Promise.all([openDetail(run.id), refreshRuns()]);
  });
  if ($("#stopRun")) $("#stopRun").onclick = () => runSafely(async () => {
    await api(batchURL(run.id, "stop"), "POST", {});
    await openDetail(run.id);
  });
  if ($("#parentRun")) $("#parentRun").onclick = () => runSafely(() => openDetail(run.parentRunId));
  const rerun = (action) => runSafely(async () => {
    const next = await api(batchURL(run.id, action), "POST", {});
    await Promise.all([openDetail(next.id), refreshRuns()]);
  });
  if ($("#retryRun")) $("#retryRun").onclick = () => {
    if (confirm("使用该批次的项目和设备，按当前用例文件重新执行全部用例？")) rerun("retry");
  };
  if ($("#retryFailed")) $("#retryFailed").onclick = () => {
    if (confirm("按当前用例文件重跑失败用例，保留其前置步骤？")) rerun("retry-failed");
  };
  dialog.dataset.active = String(["queued", "running"].includes(run.status));
}

async function editYamlCase(item) {
  await loadProjects();
  if (!state.projects.length) throw new Error("请先在项目大厅新增项目。");
  const dialog = $("#caseDialog");
  const defaultYaml = [
    "testcase:",
    "  - operate_type: sleep",
    "    times: 1",
    "    path: 等待 App 页面加载",
  ].join("\n");
  const yaml = item ? (await api("/api/library/" + item.id)).yaml : defaultYaml;
  dialog.innerHTML = `<form>
    <div class="dialog-head"><div><h2>${item ? "编辑自动化用例" : "新建自动化用例"}</h2><p>保存为原项目可执行的 YAML 文件。</p></div>
      <button type="button" class="icon-button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body">
      <label>名称<input name="name" required maxlength="100" value="${esc(item?.name)}"></label>
      <div class="field-grid"><label>模块<input name="module" maxlength="60" value="${esc(item?.module)}"></label>
      <label>版本<input name="version" maxlength="40" value="${esc(item?.version)}"></label></div>
      <label>项目<select name="projectId" ${item?.origin ? "disabled" : ""}>${projectOptions(item?.projectId || state.libraryProject || "huange")}</select></label>
      <label>说明<textarea name="description" rows="2" maxlength="350">${esc(item?.description)}</textarea></label>
      <label>YAML 步骤<textarea class="source-editor" name="yaml" rows="11" maxlength="60000" spellcheck="false" required>${esc(yaml)}</textarea></label>
      <p class="muted">用例沿用项目的 operate_type、find_type、element_info 和 path。点击及校验请填写真实元素定位。</p>
      <p class="error" role="alert" hidden></p>
    </div>
    <div class="dialog-foot"><button type="button" class="secondary" data-close>取消</button><button class="primary" type="submit">保存 YAML</button></div>
  </form>`;
  const form = $("form", dialog);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const error = $(".error", form);
    const submit = $("button[type=submit]", form);
    showError(error);
    submit.disabled = true;
    try {
      const saved = await api("/api/library", "POST", { ...Object.fromEntries(new FormData(form)), id: item?.id || "", format: "yaml",
        projectId: form.elements.projectId.value });
      dialog.close();
      await loadLibrary();
      toast("已保存 · KM_PytestAuto/" + saved.source);
    } catch (problem) {
      showError(error, problem.message);
    } finally {
      submit.disabled = false;
    }
  };
  dialog.showModal();
}

function editCase(item) {
  const dialog = $("#caseDialog");
  const steps = structuredClone(item?.steps || []);
  const simpleActions = ["launch", "expect_app", "screenshot", "wait", "tap", "swipe", "back", "home", "text"];
  dialog.innerHTML = `<form>
    <div class="dialog-head"><div><h2>${item ? "编辑用例" : "新建用例"}</h2><p>按顺序添加要在 Android 设备上执行的步骤。</p></div>
      <button type="button" class="icon-button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body">
      <label>名称<input name="name" required maxlength="100" value="${esc(item?.name)}"></label>
      <div class="field-grid"><label>模块<input name="module" maxlength="60" value="${esc(item?.module)}"></label>
      <label>版本<input name="version" maxlength="40" value="${esc(item?.version)}"></label></div>
      <label>说明<textarea name="description" rows="2" maxlength="350">${esc(item?.description)}</textarea></label>
      <ol class="steps" aria-label="执行步骤"></ol>
      <div class="actions"><select id="caseAction" aria-label="步骤类型">
        ${simpleActions.map((type) => `<option value="${type}">${stepLabels[type]}</option>`).join("")}
      </select>${button("＋ 添加步骤", "appendCaseStep")}</div>
      <div id="caseParameters" class="field-grid"></div>
      <p id="caseEditError" class="error" role="alert" hidden></p>
    </div>
    <div class="dialog-foot"><button type="button" class="secondary" data-close>取消</button><button class="primary" type="submit">保存用例</button></div>
  </form>`;
  const form = $("form", dialog);
  const action = $("#caseAction", dialog);
  const parameters = $("#caseParameters", dialog);
  const list = $(".steps", dialog);
  const error = $("#caseEditError", dialog);
  const coordinates = { x: "起点横向", y: "起点纵向", endX: "终点横向", endY: "终点纵向" };
  const coordinateKeys = () => action.value === "tap" ? ["x", "y"] : Object.keys(coordinates);
  const stepName = (step) => {
    const title = stepLabels[step.action] || "原有复用步骤";
    if (step.action === "text") return `${title} · ${step.value}`;
    if (step.action === "wait") return `${title} · ${step.seconds} 秒`;
    if (["tap", "swipe"].includes(step.action)) {
      const point = (x, y) => `${Math.round(x * 100)}%, ${Math.round(y * 100)}%`;
      return `${title} · ${point(step.x, step.y)}${step.action === "swipe" ? " → " + point(step.endX, step.endY) : ""}`;
    }
    return title;
  };
  const renderSteps = () => {
    list.innerHTML = steps.map((step, index) => `<li><span>${index + 1}. ${esc(stepName(step))}</span><div class="actions">
      <button type="button" class="plain" data-index="${index}" data-shift="-1" ${index === 0 ? "disabled" : ""} aria-label="上移步骤 ${index + 1}">↑</button>
      <button type="button" class="plain" data-index="${index}" data-shift="1" ${index === steps.length - 1 ? "disabled" : ""} aria-label="下移步骤 ${index + 1}">↓</button>
      <button type="button" class="plain" data-index="${index}" aria-label="删除步骤 ${index + 1}">×</button></div></li>`).join("");
  };
  action.onchange = () => {
    if (action.value === "wait") {
      parameters.innerHTML = '<label>等待秒数<input type="number" name="seconds" min="1" max="30" value="2"></label>';
    } else if (action.value === "text") {
      parameters.innerHTML = '<label>输入文本<input name="value" maxlength="80" placeholder="英文、数字及常用符号"></label>';
    } else if (["tap", "swipe"].includes(action.value)) {
      parameters.innerHTML = coordinateKeys().map((key) => `<label>${coordinates[key]} (%)<input type="number" min="0" max="100" name="${key}" placeholder="0–100"></label>`).join("");
    } else parameters.innerHTML = "";
  };
  $("#appendCaseStep", dialog).onclick = () => {
    showError(error);
    if (steps.length >= 100) return showError(error, "单条用例最多 100 个步骤。");
    const step = { action: action.value };
    for (const input of parameters.querySelectorAll("input")) {
      if (!input.value || !input.reportValidity()) return showError(error, "请填写有效的步骤参数。");
      if (input.name === "value" && !/^[a-zA-Z0-9 ._@+-]{1,80}$/.test(input.value)) {
        return showError(error, "文本仅支持英文、数字、空格和 . _ @ + -。");
      }
      step[input.name] = input.name === "value" ? input.value : input.valueAsNumber;
      if (Object.hasOwn(coordinates, input.name)) step[input.name] /= 100;
    }
    steps.push(step);
    renderSteps();
  };
  list.onclick = (event) => {
    const target = event.target.closest("[data-index]");
    if (!target) return;
    const index = Number(target.dataset.index);
    const [step] = steps.splice(index, 1);
    if (target.dataset.shift) steps.splice(index + Number(target.dataset.shift), 0, step);
    renderSteps();
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    showError(error);
    if (!steps.length) return showError(error, "请添加至少一个执行步骤。");
    const fields = new FormData(form);
    const submit = $("button[type=submit]", form);
    submit.disabled = true;
    try {
      await api("/api/library", "POST", { id: item?.id || "", name: fields.get("name"), module: fields.get("module"),
        version: fields.get("version"), description: fields.get("description"), steps });
      dialog.close();
      await loadLibrary();
      toast("用例已保存。");
    } catch (problem) {
      if (dialog.open) showError(error, problem.message);
      else toast(problem.message);
    } finally {
      submit.disabled = false;
    }
  };
  renderSteps();
  dialog.showModal();
}

const deletingCases = new Set();

async function removeLibraryCase(item, target) {
  if (deletingCases.has(item.id)) return;
  let details = "";
  if (item.engine === "yaml") details = `\n项目中的 YAML 文件也会删除。\nKM_PytestAuto/${item.source}`;
  if (item.engine === "pytest") details = `\n将从 Python 文件中删除此测试。若它是文件中的唯一测试，也会删除整个文件。\nKM_PytestAuto/${item.source}`;
  if (!confirm(`删除「${item.name}」？${details}`)) return;
  deletingCases.add(item.id);
  target.disabled = true;
  try {
    await api("/api/library/" + item.id, "DELETE");
    libraryRequest++;
    state.libraryOrganizer?.clearCase(item.id);
    setLibrary(state.library.filter((entry) => entry.id !== item.id));
    toast(item.engine === "yaml" ? "已删除用例及其 YAML 文件。" : "已删除用例。");
  } finally {
    deletingCases.delete(item.id);
    target.disabled = false;
    if (state.view === "library") {
      const current = [...$("#libraryRows").querySelectorAll('[data-command="remove"]')]
        .find((button) => button.dataset.item === item.id);
      if (current) current.disabled = false;
    }
  }
}

function renderLibrary() {
  page.innerHTML = head("执行调度", canTest() ? "管理自动化测试资产，编排设备任务并发起批次执行。" : "按项目、文件夹和类型审阅自动化测试资产。",
    canTest() ? button("＋ 新建 YAML 用例", "createCase", "secondary") : "") + `
    <div class="panel case-archive-layout">
      <section class="case-archive-nav" aria-label="项目归档">
        <div class="archive-organizer" id="libraryOrganizer"></div>
      </section>
      <section class="case-workspace-main" aria-labelledby="libraryTitle">
        <div class="library-controls">
          <div class="case-content-heading">
            <div><h2 id="libraryTitle">用例列表</h2><p id="libraryTotal" class="muted"></p></div>
            <div class="actions">
              <details class="case-actions-menu">
                <summary aria-label="更多执行调度操作" title="更多操作">⋯</summary>
                <div class="actions">${button("刷新文件", "refreshLibrary", "plain")}${canTest() ? button("执行设置", "librarySettings", "plain") : ""}</div>
              </details>
              ${canTest() ? button("执行所选", "executeSelected", "primary") : ""}
            </div>
          </div>
          <div class="library-filters library-toolbar">
            <input type="search" id="librarySearch" aria-label="搜索用例" placeholder="搜索用例、模块或版本">
            <select id="libraryProject" aria-label="筛选项目"></select>
            <select id="libraryTypes" aria-label="筛选用例类型"></select>
          </div>
        </div>
        <div id="libraryRows"></div>
      </section>
    </div>${archiveFolderDialog()}`;
  if (canTest()) {
    $("#createCase").onclick = () => runSafely(() => editYamlCase());
    $("#librarySettings").onclick = () => {
      accountForm("执行设置", '<label>默认失败重跑次数<select id="libraryReruns" name="reruns"></select></label>', (form) => {
        try {
          localStorage.setItem("app-lab-reruns-" + state.userId, form.get("reruns"));
        } catch {
          throw new Error("浏览器无法保存默认设置，请在执行批次中选择次数。");
        }
        toast("默认重跑次数已保存。");
      });
      $("#libraryReruns").replaceChildren(...rerunOptions(preferredReruns()));
      $("#libraryReruns").focus();
    };
  }
  $("#refreshLibrary").onclick = () => runSafely(() => Promise.all([loadLibrary(), state.libraryOrganizer?.load()]));
  $("#libraryProject").onchange = (event) => {
    state.libraryProject = event.target.value;
    state.selected.clear();
    loadLibraryOrganizer();
    renderLibraryRows();
  };
  $("#librarySearch").oninput = (event) => {
    state.libraryOrganizer?.clearCase();
    state.libraryFilter = event.target.value;
    renderLibraryRows();
  };
  $("#libraryTypes").onchange = (event) => {
    state.libraryOrganizer?.clearCase();
    state.libraryEngine = event.target.value;
    renderLibraryRows();
  };
  if (canTest()) $("#executeSelected").onclick = () => runSafely(() => openBatch([...state.selected]));
  $("#libraryRows").onchange = (event) => {
    const checkbox = event.target.closest("[data-select]");
    if (!checkbox) return;
    if (checkbox.checked) state.selected.add(checkbox.dataset.select);
    else state.selected.delete(checkbox.dataset.select);
    syncSelection();
  };
  $("#libraryRows").onclick = (event) => {
    const target = event.target.closest("[data-item]");
    if (!target) return;
    const item = state.library.find((entry) => entry.id === target.dataset.item);
    if (!item) return;
    if (target.dataset.command === "edit") {
      if (item.converted && item.origin?.caseCodes?.length) location.hash = "smart?file=" + encodeURIComponent(item.id);
      else if (item.managed) runSafely(() => editYamlCase(item));
      else editCase(item);
    }
    if (target.dataset.command === "run") runSafely(() => openBatch([item.id]));
    if (target.dataset.command === "move") runSafely(() => state.libraryOrganizer.move(item.id));
    if (target.dataset.command === "remove") runSafely(() => removeLibraryCase(item, target));
  };
  loadLibraryOrganizer();
  renderLibraryRows();
}

function loadLibraryOrganizer() {
  if (!state.projectsLoaded) return;
  const project = state.libraryProject || state.projects[0]?.id;
  if (!project) {
    state.libraryOrganizer = null;
    $("#libraryOrganizer").textContent = "暂无项目";
    return;
  }
  if (state.libraryOrganizer?.project !== project) {
    const organizer = archiveOrganizer("execution", project, (change) => {
      if (state.view !== "library" || state.libraryOrganizer !== organizer) return;
      if (change === "case") {
        state.libraryEngine = "";
        state.libraryFilter = "";
        $("#librarySearch").value = "";
      }
      if (change === "case" || change === "filter-folder" || change === "clear-filter") state.selected.clear();
      renderLibraryRows();
    });
    state.libraryOrganizer = organizer;
  }
  if (!state.libraryOrganizer.ready) runSafely(state.libraryOrganizer.load);
}

function syncSelection() {
  const execute = $("#executeSelected");
  if (execute) {
    execute.disabled = !state.selected.size;
    execute.textContent = state.selected.size ? `执行所选（${state.selected.size}）` : "执行所选";
  }
}

function renderLibraryRows() {
  const query = state.libraryFilter.trim().toLowerCase();
  const project = $("#libraryProject");
  project.innerHTML = '<option value="">全部项目</option>' + projectOptions(state.libraryProject);
  project.value = state.libraryProject;
  const organizer = state.libraryOrganizer;
  const filterProject = state.libraryProject || (organizer?.filtered ? organizer.project : "");
  const projectCases = state.library.filter((item) => (item.engine === "health" || !state.projectsLoaded
    || state.projects.some((entry) => entry.id === caseProject(item))) && (!filterProject || caseProject(item) === filterProject)
    && (!organizer || organizer.includes(item.id)));
  if (organizer) {
    organizer.renderFolders($("#libraryOrganizer"), state.library.filter((item) => caseProject(item) === organizer.project), {
      manager: $("#archiveFolderDialog"),
      projectName: state.projects.find((item) => item.id === organizer.project)?.name || "",
    });
  }
  const matches = projectCases.filter((item) =>
    [item.name, item.module, item.version, item.description, item.source].join(" ").toLowerCase().includes(query));
  const engines = Object.keys(engineLabels).filter((engine) => projectCases.some((item) => item.engine === engine));
  if (!engines.includes(state.libraryEngine)) state.libraryEngine = "";
  $("#libraryTypes").replaceChildren(...["", ...engines].map((engine) =>
    new Option(engineLabels[engine] || "全部类型", engine, false, engine === state.libraryEngine)));
  const visible = matches.filter((item) => !state.libraryEngine || item.engine === state.libraryEngine);
  const visibleIds = new Set(visible.filter((item) => !item.draft).map((item) => item.id));
  for (const id of state.selected) if (!visibleIds.has(id)) state.selected.delete(id);
  $("#libraryTotal").textContent = `${visible.length} 条用例`;
  $("#libraryRows").innerHTML = visible.length ? `<ul class="library-case-list">${visible.map(libraryCaseRow).join("")}</ul>`
    : empty("没有匹配的用例", "可切换类型、项目或文件夹，或修改搜索词。");
  syncSelection();
}

function libraryCaseRow(item) {
  const editable = item.managed || !item.source && !item.id.startsWith("builtin-");
  const command = (action, label) => `<button type="button" class="plain${action === "remove" ? " danger-text" : ""}" data-item="${esc(item.id)}"
    data-command="${action}" ${action === "remove" && deletingCases.has(item.id) ? "disabled" : ""}>${label}</button>`;
  const movable = state.libraryOrganizer?.ready && state.libraryOrganizer.project === caseProject(item);
  const more = (editable ? command("edit", "编辑") : "") + (movable ? command("move", "移动") : "") +
    (isAdmin() ? command("remove", "删除") : "");
  return `<li class="library-case">
    ${canTest() && !item.draft ? `<input type="checkbox" data-select="${esc(item.id)}" aria-label="${esc("选择 " + item.name)}"
      ${state.selected.has(item.id) ? "checked" : ""}>` : ""}
    <div class="library-case-copy">
      <h3>${esc(item.name)}${item.draft ? " " + badge("queued", "草稿") : ""}</h3>
      <div class="library-case-meta"><span>${esc(engineLabels[item.engine] || item.engine)}</span>
        ${item.module ? `<span>${esc(item.module)}</span>` : ""}${item.version ? `<span>版本 ${esc(item.version)}</span>` : ""}
        ${item.stepCount ? `<span>${item.stepCount} 步</span>` : ""}</div>
      ${item.source ? `<small><code>${esc(item.source)}</code></small>` : ""}
      ${item.description ? `<small>${esc(item.description)}</small>` : ""}
    </div>
    ${canTest() ? `<div class="library-case-actions">${item.draft ? "" : command("run", "执行")}
      ${more ? `<details class="case-actions-menu" name="library-case-actions"><summary aria-label="${esc("更多操作 " + item.name)}" title="更多操作">⋯</summary>
        <div class="actions">${more}</div></details>` : ""}</div>` : ""}
  </li>`;
}

function renderLan() {
  const panel = $("#lanPanel");
  if (!panel) return;
  const lan = state.lan;
  const enabled = Boolean(lan?.enabled);
  const interfaces = lan?.interfaces || [];
  if (!interfaces.some((item) => item.address === state.lanAddress)) state.lanAddress = interfaces[0]?.address || "";
  panel.innerHTML = `
    <div class="panel-top"><div><h2 id="lanTitle">局域网访问</h2>
    <p>${enabled ? `允许 ${esc(lan.network)} 内的同事登录。` : "开启后，允许范围内的同事可使用自己的账号登录。"}</p></div>
    <label class="check"><input type="checkbox" id="lanToggle" role="switch" ${enabled ? "checked" : ""}
      ${state.lanPending || (!enabled && !interfaces.length) ? "disabled" : ""}>局域网访问</label></div>
    <div class="lan-settings">
    ${enabled ? `<div class="actions"><a href="${esc(lan.url)}" target="_blank" rel="noopener">${esc(lan.url)}</a>
      ${button("复制访问地址", "copyLanAddress")}</div>`
      : interfaces.length ? `<label>本机网卡<select id="lanInterface" ${state.lanPending ? "disabled" : ""}>${interfaces.map((item) =>
        `<option value="${esc(item.address)}" ${item.address === state.lanAddress ? "selected" : ""}>${esc(item.address)} · ${esc(item.network)}</option>`).join("")}</select></label>`
      : `<p class="muted">${state.lanPending ? "正在检测网卡…" : lan ? "未检测到可用的局域网网卡。" : "暂未读取局域网设置。"}</p>
        <div class="actions">${button("刷新网卡", "refreshLan")}</div>`}
    </div>`;
  $("#lanToggle").onchange = (event) => runSafely(() => updateLan({ enabled: event.target.checked, address: state.lanAddress }));
  const adapter = $("#lanInterface");
  if (adapter) adapter.onchange = () => { state.lanAddress = adapter.value; };
  const refresh = $("#refreshLan");
  if (refresh) refresh.onclick = () => runSafely(() => updateLan());
  const copy = $("#copyLanAddress");
  if (copy) copy.onclick = () => runSafely(async () => {
    await copyText(lan.url);
    toast("已复制访问地址。");
  });
}

async function updateLan(change) {
  if (!canManageLan() || state.lanPending) return;
  const user = state.userId;
  state.lanPending = true;
  renderLan();
  try {
    const result = await api("/api/lan", change ? "POST" : "GET", change);
    if (state.userId !== user || !canManageLan()) return;
    state.lan = result;
    if (change) toast(result.enabled ? "局域网访问已开启。" : "局域网访问已关闭。");
  } finally {
    state.lanPending = false;
    renderLan();
  }
}

function renderDevices() {
  const currentLayout = $(".resource-layout", page);
  const active = document.activeElement;
  const focused = currentLayout && page.contains(active) ? active : null;
  const guideOpen = Boolean($(".resource-guide", page)?.open);
  const settingsOpen = Boolean($(".resource-settings", page)?.open);
  const env = state.environment;
  const connection = env?.connection;
  const connectorTitle = env?.connectorVersion ? `连接器 ${esc(env.connectorVersion)}` : "连接器";
  const testProjectError = env?.testProjectError;
  const legacyYamlIncludeError = connection?.online && !connection.local && testProjectError &&
    (/^执行电脑的 Python 缺少 [^。]*\bpyyaml-include\b/.test(testProjectError) ||
      testProjectError.startsWith("执行电脑的 Python 无法加载测试框架所需的 pyyaml-include 接口。"));
  const appium = env?.appium;
  const changing = Boolean(state.appiumAction);
  const appiumLabel = state.appiumAction?.action === "start" ? "正在启动…" : state.appiumAction?.action === "stop" ? "正在关闭…"
    : ({ running: "已就绪", starting: "正在启动…", external: "外部服务已就绪", occupied: "端口已占用", other: "工作台正在使用其他端口", stopped: "已停止" })[appium?.state] || "检测中";
  const appiumColor = changing ? "running" : appium?.ready ? "passed" : appium?.state === "occupied" ? "failed" : "queued";
  const appiumHelp = ({ external: "当前端口已有 Appium，可以直接执行用例。要停止服务，请在启动它的程序中关闭。",
    occupied: "当前端口被其他程序占用。请释放端口，或在执行环境中改用空闲端口。",
    other: "请切换到使用该端口的项目，再关闭工作台启动的 Appium。" })[appium?.state];
  page.innerHTML = head("资源与支持", "配置 Android 执行环境、设备连接与自动化服务，维护团队测试基础设施。", button("重新检测", "refreshDevices")) + `
    <div class="resource-layout">
    ${connection && !connection.local ? `<section class="panel project-picker">
      <div><h2>同事测试电脑的设备</h2><p class="muted">${connection.online ? "设备来源 " + esc(connection.name) : "请在接有自己手机的电脑上运行连接器，并配对此浏览器登录。"}</p></div>
      <div class="actions">${button(`下载${connectorTitle}`, "downloadDeviceConnector")}
        ${connection.online ? button("断开连接", "disconnectDevice") : button("连接这台电脑", "pairDevice", "primary")}</div>
    </section>` : ""}
    <section class="panel project-picker">
      <label>执行项目<select id="deviceProject">${projectOptions(state.deviceProject)}</select></label>
      <p class="muted">${esc(env?.profile?.environment || "未设置测试环境")} · ${esc(env?.profile?.appPackage || "未设置 App")}${env?.profile?.serial ? " · 默认设备 " + esc(env.profile.serial) : ""}</p>
      <div class="actions">${connection?.online && !connection.local ? button("本机手机与 Appium", "editLocalDevice") : ""}
        ${isAdmin() ? button("配置执行环境", "editExecutionProfile") : ""}</div>
    </section>
    <div class="env-grid">
      <section class="panel env-card"><div class="env-heading"><span aria-hidden="true">›_</span><h3>ADB</h3></div>${badge(env?.adb ? "passed" : "failed", env ? (env.adb ? "已找到" : "未安装") : "检测中")}<p class="muted">安卓真机执行使用 ADB。</p></section>
      <section class="panel env-card"><div class="env-heading"><span aria-hidden="true">◎</span><h3>Appium</h3></div><div role="status">${badge(appiumColor, appiumLabel)}</div>
        <p class="muted"><code>${esc(appium?.url || "—")}</code></p>
        <div class="actions">
          <button type="button" class="primary" id="startAppium" ${changing || !appium?.canStart ? "disabled" : ""}>启动 Appium</button>
          <button type="button" class="secondary" id="stopAppium" ${changing || !appium?.canStop ? "disabled" : ""}>关闭 Appium</button>
        </div>
        ${changing ? '<small class="muted">正在等待执行电脑返回 Appium 状态…</small>' : ""}
        ${state.appiumError ? `<p class="error" role="alert">${esc(state.appiumError)}</p>` : ""}
        ${appiumHelp ? `<small class="muted">${appiumHelp}</small>` : ""}
        ${appium?.logPath ? `<small>日志 <code>${esc(appium.logPath)}</code></small>` : ""}
      </section>
      <section class="panel env-card"><div class="env-heading"><span aria-hidden="true">✓</span><h3>Pytest</h3></div>${badge(env?.pytest && !testProjectError ? "passed" : "failed", testProjectError ? "环境检查未通过" : env ? (env.pytest || "未安装") : "检测中")}
        ${legacyYamlIncludeError ? `<p class="error">当前连接器使用旧版 pyyaml-include 检测。请关闭旧窗口，下载并解压${connectorTitle}，重新配对后点击「重新检测」。</p>`
          : testProjectError ? `<p class="error">${esc(testProjectError)}</p>` : '<p class="muted">运行现有欢歌用例。</p>'}</section>
    </div>
    <section class="panel"><div class="panel-top"><div><h2>Android 设备</h2><p>${connection?.local ? "后台主机 · " : ""}${online().length} 台在线</p></div></div>
      <ul class="device-list">${env?.devices.length ? env.devices.map((item) => `<li><strong>${esc(item.model)}</strong> · <code>${esc(item.serial)}</code> · ${badge(item.status === "device" ? "passed" : "failed", ({device:"在线", unauthorized:"待授权", offline:"离线", recovery:"恢复模式"})[item.status])}</li>`).join("") : `<li class="muted">${esc(env?.adbError || "暂无连接的设备，请打开 USB 调试。")}</li>`}</ul></section>
    ${isAdmin() ? `<details class="panel resource-settings" ${settingsOpen ? "open" : ""}><summary class="workspace-disclosure">Codex 与局域网配置</summary>
      <div class="resource-settings-body">` : ""}
    ${isAdmin() ? `<section class="panel project-picker">
      <div><h2>Codex 连接</h2><p class="muted">需求评审、用例中心和智能转译共用此配置。</p></div>
      <div class="actions">${button("配置 Codex", "editCodexToken")}</div>
    </section>` : ""}
    ${canManageLan() ? '<section class="panel lan-panel" id="lanPanel" aria-labelledby="lanTitle"></section>' : ""}
    ${isAdmin() ? "</div></details>" : ""}
    <details class="panel resource-guide" ${guideOpen ? "open" : ""}><summary class="workspace-disclosure">连接与运行说明</summary>
      <ol>
        <li>手机开启开发者选项和 USB 调试，连接电脑后在手机上同意调试授权。</li>
        <li>在执行批次时选择在线设备。批次详情可查看执行日志和截图。</li>
        <li>执行 Pytest 或 YAML 用例前，点击「启动 Appium」。网页可关闭由工作台启动的 Appium 服务。</li>
      </ol>
    </details></div>`;
  $("#refreshDevices").disabled = $("#deviceProject").disabled = changing;
  $("#refreshDevices").onclick = () => runSafely(async () => {
    await Promise.all([refreshEnvironment(true), updateLan()]);
    toast("设备检测完成。");
  });
  $("#deviceProject").onchange = (event) => {
    state.deviceProject = event.target.value;
    state.environment = null;
    state.appiumError = "";
    renderDevices();
    runSafely(() => refreshEnvironment(true));
  };
  if (isAdmin()) {
    $("#editExecutionProfile").disabled = state.projectsLoaded && !state.projects.length;
    $("#editExecutionProfile").onclick = () => runSafely(editExecutionProfile);
    $("#editCodexToken").onclick = () => runSafely(editCodexToken);
  }
  $("#startAppium").onclick = () => runSafely(() => changeAppium("start"));
  $("#stopAppium").onclick = () => runSafely(() => changeAppium("stop"));
  if ($("#downloadDeviceConnector")) $("#downloadDeviceConnector").onclick = () => runSafely(downloadDeviceConnector);
  if ($("#pairDevice")) $("#pairDevice").onclick = () => runSafely(pairDevice);
  if ($("#disconnectDevice")) $("#disconnectDevice").onclick = () => runSafely(async () => {
    await api("/api/device-connection", "POST", { action: "disconnect" });
    await refreshEnvironment(true);
  });
  if ($("#editLocalDevice")) $("#editLocalDevice").onclick = () => runSafely(editLocalDevice);
  renderLan();
  if (focused) {
    const selector = focused.id ? `#${CSS.escape(focused.id)}`
      : focused.matches(".resource-guide summary") ? ".resource-guide summary"
        : focused.matches(".resource-settings summary") ? ".resource-settings summary" : "a[href]";
    const replacement = focused.id || selector !== "a[href]" ? $(selector, page)
      : [...page.querySelectorAll(selector)].find((link) => link.href === focused.href);
    (replacement && !replacement.disabled ? replacement : $("#refreshDevices"))?.focus({ preventScroll: true });
  }
}

async function downloadDeviceConnector() {
  const response = await fetch("/api/device-connection/download", { cache: "no-store" });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.error || "下载连接器失败，请刷新页面后重试。");
  }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  const disposition = response.headers.get("Content-Disposition") || "";
  link.download = /filename="([\w.-]+\.zip)"/i.exec(disposition)?.[1] || "app-lab-device-connector.zip";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function pairDevice() {
  const dialog = $("#accountDialog");
  if (dialog.open) return;
  const { code, connectorVersion } = await api("/api/device-connection", "POST", { action: "pair" });
  if (state.view !== "devices" || dialog.open) return;
  const connectorTitle = connectorVersion ? `连接器 ${esc(connectorVersion)}` : "连接器";
  dialog.innerHTML = `<div class="dialog-head"><h2 id="accountTitle">连接这台电脑</h2>
    <button type="button" class="icon-button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body">
      <ol><li>在接有手机的电脑上下载并完整解压${connectorTitle}，双击 <code>automation-workbench/connect-device.cmd</code>。</li>
        <li>点击「复制连接信息」，回到连接器窗口，直接按回车。</li></ol>
      <p class="muted">连接器需要 Python 3.10 或更新版本。首次安装时勾选 “Add python.exe to PATH”。 <a href="https://www.python.org/downloads/windows/" target="_blank" rel="noopener">下载 Python</a></p>
      <div class="actions">${button(`下载${connectorTitle}`, "downloadPairConnector")}
        ${button("复制连接信息", "copyDeviceConnection", "primary")}</div>
      <details><summary>手动输入地址和配对码</summary>
        <div class="actions"><code>${esc(location.origin)}</code>${button("复制地址", "copyDeviceAddress")}</div>
        <label>配对码（5 分钟内有效）<input value="${esc(code)}" readonly autocomplete="off"></label>
        <div class="actions">${button("复制配对码", "copyDeviceCode")}</div>
      </details>
      <p class="muted" role="status" id="devicePairStatus">等待连接器连接…</p>
    </div>`;
  $("#downloadPairConnector").onclick = () => runSafely(downloadDeviceConnector);
  $("#copyDeviceConnection").onclick = () => runSafely(async () => {
    await copyText(JSON.stringify({ appLabUrl: location.origin, pairingCode: code }));
    toast("连接信息已复制，回到连接器窗口按回车。");
  });
  $("#copyDeviceAddress").onclick = () => runSafely(() => copyText(location.origin));
  $("#copyDeviceCode").onclick = () => runSafely(async () => {
    await copyText(code);
    toast("配对码已复制，回到连接器窗口按回车。");
  });
  dialog.showModal();
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      const status = await api("/api/device-connection");
      if (!dialog.open) return;
      if (status.online) {
        dialog.close();
        await refreshEnvironment(true);
        toast("本机已连接。");
      } else if (!status.pending) {
        $("#devicePairStatus").textContent = "配对码已过期，请关闭后重新连接。";
        clearInterval(timer);
      }
    } catch (error) {
      const message = $("#devicePairStatus");
      if (message) message.textContent = error.message;
    } finally {
      checking = false;
    }
  }, 1800);
  dialog.addEventListener("close", () => {
    clearInterval(timer);
    if ($("#devicePairStatus")) dialog.replaceChildren();
  }, { once: true });
}

async function editLocalDevice() {
  const projectId = state.deviceProject;
  const profile = await api("/api/projects/" + projectId + "/execution");
  accountForm("本机手机与 Appium", `
    <label>默认手机<select name="serial">${deviceOptions(profile.serial, true)}</select></label>
    <label>本机 Appium 端口<input name="port" inputmode="numeric" pattern="[0-9]{1,5}" required value="${esc(profile.port)}"></label>`,
  async (form) => {
    await api("/api/device-connection", "POST", { action: "defaults", projectId, ...Object.fromEntries(form) });
    await refreshEnvironment(true);
    toast("本机设备配置已保存。");
  });
}

async function editCodexToken() {
  const profile = await api("/api/codex");
  if (state.view !== "devices") return;
  const dialog = $("#projectDialog");
  if (dialog.open) return;
  const apiProfile = profile.kind === "api" ? profile : null;
  const setupMessage = profile.readError || apiProfile?.savedToken
    ? profile.message : "请填写 OpenAI API Key，测试通过后点击「保存配置」。";
  dialog.innerHTML = `<form autocomplete="off">
    <div class="dialog-head"><div><h2>配置 Codex</h2><p>用于需求评审、生成手工用例和智能转译。</p></div>
      <button type="button" class="icon-button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body">
      <label>OpenAI API Key<input name="token" type="password" maxlength="16384" autocomplete="off"></label>
      <label>API 地址（Base URL）<input name="baseUrl" type="url" maxlength="1000"
        value="${esc(apiProfile?.baseUrl)}" placeholder="留空使用 OpenAI 官方地址" spellcheck="false" aria-describedby="codexHttpHint">
        <small id="codexHttpHint" hidden>HTTP 会明文传输 API Key 和请求数据。</small></label>
      <label>模型名称<input name="model" value="${esc(apiProfile?.model)}" maxlength="100"></label>
      <p class="muted" id="codexTokenStatus" role="status">${esc(setupMessage)}</p>
      <p class="error" role="alert" hidden></p>
    </div>
    <div class="dialog-foot">
      <button type="button" class="plain danger-text" id="removeCodexToken" hidden>清除 API Key</button>
      <button type="button" class="secondary" id="testCodexToken">测试连接</button>
      <button type="submit" class="primary">保存配置</button>
    </div></form>`;
  const form = $("form", dialog);
  const status = $("#codexTokenStatus", form);
  const errorNode = $(".error", form);
  const submit = $("button[type=submit]", form);
  const test = $("#testCodexToken", form);
  const remove = $("#removeCodexToken", form);
  let savedProfile = apiProfile?.savedToken ? apiProfile : null;
  dialog.addEventListener("close", () => form.reset(), { once: true });

  function refreshFields() {
    const address = form.elements.baseUrl.value.trim();
    const hasSavedKey = Boolean(savedProfile);
    $("#codexHttpHint", form).hidden = !/^http:\/\//i.test(address);
    form.elements.token.required = !hasSavedKey;
    form.elements.token.placeholder = hasSavedKey ? "留空保留已保存的 API Key" : "粘贴 API Key";
    form.elements.model.required = Boolean(address);
    form.elements.model.placeholder = address ? "填写服务商提供的模型名称" : "留空使用默认模型";
    remove.hidden = !hasSavedKey;
  }

  async function update(message, operation) {
    submit.disabled = test.disabled = remove.disabled = true;
    status.textContent = message;
    showError(errorNode);
    try {
      await operation();
    } catch (error) {
      status.textContent = "";
      showError(errorNode, error.message);
    } finally {
      submit.disabled = test.disabled = remove.disabled = false;
    }
  }

  const fields = () => ({ ...Object.fromEntries(new FormData(form)), kind: "api" });
  form.elements.baseUrl.oninput = refreshFields;
  form.onsubmit = (event) => {
    event.preventDefault();
    const data = fields();
    update("正在保存…", async () => {
      const saved = await api("/api/codex", "POST", data);
      savedProfile = saved.savedToken ? saved : null;
      requirementWorkspace.codex = saved;
      form.elements.token.value = "";
      form.elements.baseUrl.value = saved.baseUrl;
      form.elements.model.value = saved.model;
      refreshFields();
      status.textContent = saved.message;
    });
  };
  test.onclick = () => {
    if (!form.reportValidity()) return;
    const data = fields();
    const usingSavedProfile = savedProfile && !data.token.trim()
      && data.baseUrl.trim() === savedProfile.baseUrl && data.model.trim() === savedProfile.model;
    update("正在请求 Codex 模型…", async () => {
      const result = await api("/api/codex/test", "POST", data);
      if (usingSavedProfile) {
        requirementWorkspace.codex = await api("/api/codex");
      }
      status.textContent = usingSavedProfile ? result.message : `${result.message} 点击「保存配置」即可保留本次填写的内容。`;
    });
  };
  remove.onclick = () => {
    if (!confirm("清除已保存的 OpenAI API Key？")) return;
    update("正在清除…", async () => {
      const cleared = await api("/api/codex", "DELETE");
      savedProfile = null;
      requirementWorkspace.codex = cleared;
      form.elements.token.value = "";
      form.elements.baseUrl.value = "";
      form.elements.model.value = "";
      refreshFields();
      status.textContent = "已清除 OpenAI API Key。";
    });
  };
  refreshFields();
  dialog.showModal();
}

async function editExecutionProfile() {
  const project = state.deviceProject;
  const url = "/api/projects/" + project + "/execution";
  const profile = await api(url);
  const sharedAccess = location.hostname !== "127.0.0.1" && location.hostname !== "localhost";
  const dialog = $("#projectDialog");
  dialog.innerHTML = `<form>
    <div class="dialog-head"><div><h2>配置执行环境</h2><p>${esc(profile.projectName)}</p></div>
      <button type="button" class="icon-button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body">
      <label>Android 包名<input name="appPackage" required maxlength="200" value="${esc(profile.appPackage)}"></label>
      <label>启动 Activity<input name="appActivity" required maxlength="200" value="${esc(profile.appActivity)}"></label>
      <div class="field-grid"><label>测试环境<input name="environment" maxlength="100" placeholder="例如 QA、预发布" value="${esc(profile.environment)}"></label>
      ${sharedAccess ? `<input type="hidden" name="port" value="${esc(profile.port)}"><input type="hidden" name="serial" value="">`
        : `<label>本机 Appium 端口<input name="port" inputmode="numeric" pattern="[0-9]{1,5}" required value="${esc(profile.port)}"></label>`}</div>
      ${sharedAccess ? "" : `<label>默认设备<select name="serial">${deviceOptions(profile.serial, true)}</select></label>`}
      <p class="error" role="alert" hidden></p>
    </div><div class="dialog-foot"><button type="button" class="secondary" data-close>取消</button><button type="submit" class="primary">保存配置</button></div>
  </form>`;
  const form = $("form", dialog);
  if (form.elements.serial instanceof HTMLSelectElement && profile.serial && !online().some((item) => item.serial === profile.serial)) {
    form.elements.serial.add(new Option(profile.serial + "（离线）", profile.serial, true, true));
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = $("button[type=submit]", form);
    submit.disabled = true;
    try {
      await api(url, "POST", Object.fromEntries(new FormData(form)));
      dialog.close();
      await refreshEnvironment(true);
      toast("执行环境已保存。");
    } catch (error) {
      showError($(".error", form), error.message);
    } finally {
      submit.disabled = false;
    }
  };
  if (!dialog.open) dialog.showModal();
}

async function changeAppium(action) {
  if (state.appiumAction) return;
  const projectId = state.deviceProject;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const operation = { action };
  state.appiumAction = operation;
  state.appiumError = "";
  renderDevices();
  const transportFailure = (error) => error.name === "TypeError" || error.name === "TimeoutError";
  try {
    let job;
    try {
      job = await api("/api/appium/" + action, "POST", { projectId, jobId: id }, AbortSignal.timeout(5000));
    } catch (error) {
      if (!transportFailure(error)) throw error;
    }
    const deadline = Date.now() + 55000;
    let misses = 0;
    while (state.appiumAction === operation && (!job || job.status === "running") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 750));
      if (state.appiumAction !== operation) return;
      try {
        job = await api("/api/appium/job?id=" + id, "GET", undefined, AbortSignal.timeout(5000));
      } catch (error) {
        if (!transportFailure(error)) throw error;
        job = null;
      }
      misses = job ? 0 : misses + 1;
      if (misses >= 4) break;
    }
    if (state.appiumAction !== operation) return;
    if (!job || job.status === "running") {
      throw new Error("暂时无法确认 Appium 状态。请检查后台连接，保持设备连接器开启，再点击「重新检测」。");
    }
    if (job.status === "failed") throw new Error(job.error);
    const appium = job.appium;
    if (state.environment && state.deviceProject === projectId) state.environment.appium = appium;
    toast(action === "stop" ? "Appium 已关闭。" : appium.ready ? "Appium 已就绪。" : "Appium 正在启动，请稍后重新检测。");
  } catch (error) {
    if (state.appiumAction === operation) state.appiumError = error.message;
  } finally {
    if (state.appiumAction === operation) {
      state.appiumAction = null;
      if (state.view === "devices") renderDevices();
      if (state.appiumError) refreshEnvironment(true, AbortSignal.timeout(5000)).catch(() => {});
    }
  }
}

document.addEventListener("click", (event) => event.target.closest("[data-close]")?.closest("dialog").close());
$("#detailDialog").addEventListener("close", () => { state.detail = ""; });
setInterval(() => {
  if (!state.user || document.hidden) return;
  if (state.view === "runs") runSafely(refreshRuns);
  const details = $("#detailDialog");
  if (details.open && details.dataset.active === "true" && state.detail) runSafely(() => openDetail(state.detail));
}, 2800);
setInterval(() => {
  if (canTest() && !document.hidden) runSafely(() => refreshEnvironment(false));
  if (state.view === "overview" && !document.hidden) refreshOverviewRuns().catch(() => {});
}, 18000);

runSafely(async () => {
  const session = await api("/api/session");
  if (session.username) showWorkspace(session);
  else showLogin(session.setup);
});
