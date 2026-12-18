"use strict";

const REQUIREMENT_EXAMPLE = `功能：进入訊息页并查看评论入口
起点：桌面（App 未启动）
终点：首頁 → 訊息
覆盖：入口展示
[启动] 点击桌面「歡歌」图标 => 显示歡歌启动后的登录页
[登录] 使用已准备的测试账号完成手机登入 => 进入「首頁」，可见底部导航
点击底部「訊息」 => 显示「訊息」页
查看通知分类列 => 分类列显示「評論」

功能：打开評論页并返回訊息
终点：首頁 → 訊息
覆盖：页面跳转
点击通知分类「評論」 => 打开标题为「評論」的页面
查看頁面顶部 => 标题仍为「評論」
点击左上角返回 => 返回「訊息」
查看通知分类列 => 分类列仍显示「評論」

待确认：若目标版本的未登入启动页有变动，请在真机核对登入入口。`;

const REQUIREMENT_GUEST_EXAMPLE = `功能：启动 App 并查看关于页面
起点：桌面（App 未启动）
终点：首頁
覆盖：页面跳转
[启动] 点击桌面 App 图标 => 显示首頁
点击「设置」 => 显示设置页
点击「关于」 => 显示应用版本信息
返回首頁 => 显示首頁`;

const GENERATION_MODES = { codex: "Codex 模型", local: "本地规则", ollama: "Ollama 本地模型", openai: "OpenAI 模型" };
const REQUIREMENT_FILE_LIMIT_MB = 30;
const DEFAULT_UPLOAD_LIMIT_MB = 12;
const KNOWLEDGE_CONTENT_LIMIT = 250000;
const KNOWLEDGE_FILE_TYPES = ".txt,.md,.markdown,.docx,.pdf,.png,.jpg,.jpeg,.webp";
const REQUIREMENT_DESIGNS = { chained: "串联主流程", standalone: "传统独立用例" };
const REQUIREMENT_DESIGN_METHODS = ["等价类划分", "边界值分析", "判定表", "状态迁移", "场景法", "错误推测", "正交试验"];
const REQUIREMENT_STANDALONE_EXAMPLE = `功能：名称输入达到允许的最大长度
前置条件：已进入资料编辑页，昵称长度上限为 20 字符
覆盖：有效边界
设计方法：边界值分析
测试数据：恰好 20 个字符的昵称
填写 20 个字符的昵称并保存 => 保存成功，显示新昵称
结束状态：资料页显示新昵称

功能：拒绝超长名称
前置条件：已进入资料编辑页，已保存一个有效昵称
覆盖：无效边界
设计方法：边界值分析、等价类划分
测试数据：21 个字符的昵称
填写 21 个字符的昵称并尝试保存 => 提示长度超限，原昵称保持不变
结束状态：昵称未更新`;
let requirementsDraft;
let requirementWorkspace;
clearRequirementDraft();

function clearRequirementDraft() {
  requirementWorkspace = {
    projects: [], active: "",
    drafts: new Map(), providers: ["codex", "local"], loaded: false, codex: null,
  };
  requirementsDraft = null;
}

window.addEventListener("beforeunload", (event) => {
  if (![...requirementWorkspace.drafts.values()].some((draft) => draft.previewEdits.size)) return;
  event.preventDefault();
  event.returnValue = true;
});

function selectRequirementProject(project) {
  const drafts = requirementWorkspace.drafts;
  if (!drafts.has(project.id)) {
    drafts.set(project.id, {
      prefix: project.prefix, text: "", navigation: "", exceptions: false, loginRequired: true, mode: "codex",
      design: "chained",
      files: [], template: null, result: null, archives: null, selectedArchive: null, archiveRequest: null,
      previewEdits: new Map(),
      generating: false, loadingArchives: false, deletingArchive: false,
      job: null, jobLoaded: false, checking: false, submitting: false, error: "", pollError: "",
    });
  }
  requirementsDraft = drafts.get(project.id);
  requirementWorkspace.active = project.id;
}

function currentRequirementProject() {
  return requirementWorkspace.projects.find((item) => item.id === requirementWorkspace.active);
}

function renderProjectPicker() {
  const project = currentRequirementProject();
  $("#requirementProject").innerHTML = requirementWorkspace.projects.map((item) =>
    `<option value="${esc(item.id)}">${esc(item.name)}</option>`).join("");
  $("#requirementProject").value = project.id;
}

function editRequirementProject(project) {
  if (!isAdmin()) return;
  const dialog = $("#projectDialog");
  dialog.innerHTML = `<form>
    <div class="dialog-head"><div><h2>${project ? "编辑项目" : "新增项目"}</h2><p>设置项目名称、用例编号和默认页面导航。</p></div>
      <button type="button" class="icon-button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body">
      <label>项目名称<input name="name" required maxlength="80" value="${esc(project?.name)}" placeholder="例如 星光 App"></label>
      <label>用例编号前缀<input name="prefix" required maxlength="12" pattern="[A-Za-z][A-Za-z0-9]{1,11}" value="${esc(project?.prefix)}" placeholder="例如 XG"></label>
      <label>项目页面导航<textarea name="navigation" rows="6" maxlength="30000"
        placeholder="粘贴功能导航、页面路径、按钮文案或相关 Markdown 内容">${esc(project?.navigation)}</textarea></label>
      <p class="error" role="alert" hidden></p>
    </div>
    <div class="dialog-foot"><button type="button" class="secondary" data-close>取消</button><button type="submit" class="primary">保存项目</button></div>
  </form>`;
  const form = $("form", dialog);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const error = $(".error", form);
    const submit = $("button[type=submit]", form);
    const workspace = requirementWorkspace;
    showError(error);
    submit.disabled = true;
    try {
      const saved = await api("/api/requirements/projects", "POST", { ...Object.fromEntries(new FormData(form)), id: project?.id || "" });
      if (workspace !== requirementWorkspace) return;
      if (project) {
        workspace.projects = workspace.projects.map((item) => item.id === saved.id ? saved : item);
        if (workspace.drafts.get(saved.id)?.prefix === project.prefix) workspace.drafts.get(saved.id).prefix = saved.prefix;
      } else {
        workspace.projects.push(saved);
      }
      const known = state.projects.some((item) => item.id === saved.id);
      state.projects = known ? state.projects.map((item) => item.id === saved.id ? saved : item) : [...state.projects, saved];
      selectRequirementProject(saved);
      dialog.close();
      toast(project ? "项目已更新。" : "项目已创建。");
      if (state.view === "requirements") renderRequirements();
      if (state.view === "project-navigation") {
        renderProjectNavigation(saved.id, new URLSearchParams(location.hash.split("?")[1]).get("tab"));
      }
    } catch (problem) {
      showError(error, problem.message);
    } finally {
      submit.disabled = false;
    }
  };
  dialog.showModal();
}

function renderNavigationDocument(content, prefix = "navigation") {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const headings = new Map();
  const slug = (text) => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s+/g, "-");
  const title = /^(#{1,6})\s+(.+?)\s*#*$/;
  const fence = /^ {0,3}(`{3,}|~{3,})/;
  let inCode = null;
  for (const [index, line] of lines.entries()) {
    const marker = line.match(fence)?.[1];
    if (inCode) {
      if (marker?.[0] === inCode[0] && marker.length >= inCode.length) inCode = null;
      continue;
    }
    if (marker) {
      inCode = marker;
      continue;
    }
    const heading = line.match(title);
    if (heading && !headings.has(slug(heading[2]))) headings.set(slug(heading[2]), index);
  }

  const inline = (text) => {
    const tokens = /`([^`]+)`|\[([^\]]+)\]\(([^\s)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
    let result = "";
    let offset = 0;
    for (const match of text.matchAll(tokens)) {
      const [token, code, label, href, bold, italic] = match;
      result += esc(text.slice(offset, match.index));
      if (code) result += `<code>${esc(code)}</code>`;
      else if (bold) result += `<strong>${esc(bold)}</strong>`;
      else if (italic) result += `<em>${esc(italic)}</em>`;
      else if (href.startsWith("#")) {
        let fragment = href.slice(1);
        try { fragment = decodeURIComponent(fragment); } catch { /* Use the fragment as written. */ }
        const index = headings.get(slug(fragment));
        result += index === undefined ? esc(label) :
          `<button type="button" class="navigation-jump" data-heading="${index}">${esc(label)}</button>`;
      } else if (/^https?:\/\//i.test(href)) {
        result += `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
      } else {
        result += `${esc(label)} <code>${esc(href)}</code>`;
      }
      offset = match.index + token.length;
    }
    return result + esc(text.slice(offset));
  };

  const cells = (line) => line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
  const isTable = (header, divider) => Boolean(header?.includes("|") && divider?.includes("|")
    && cells(header).length === cells(divider).length && cells(divider).every((cell) => /^:?-{3,}:?$/.test(cell)));
  const bullet = /^\s*([-+*]|\d+[.)])\s+(.+)/;
  const generatedMarker = /^\s*<!-- km-app-inspection:(?:begin|end) -->\s*$/;
  const blocks = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    if (!line.trim() || generatedMarker.test(line)) {
      index++;
    } else if (title.test(line)) {
      const [, marks, text] = line.match(title);
      const tag = `h${Math.min(6, marks.length + 1)}`;
      blocks.push(`<${tag} id="${prefix}-heading-${index}" tabindex="-1">${inline(text)}</${tag}>`);
      index++;
    } else if (fence.test(line)) {
      const marker = line.match(fence)[1];
      const code = [];
      while (++index < lines.length) {
        const close = lines[index].match(fence)?.[1];
        if (close?.[0] === marker[0] && close.length >= marker.length) break;
        code.push(lines[index]);
      }
      blocks.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
      index++;
    } else if (isTable(line, lines[index + 1])) {
      const headers = cells(line);
      const rows = [];
      index += 2;
      while (lines[index]?.includes("|") && !title.test(lines[index]) && !fence.test(lines[index])) {
        const values = cells(lines[index++]);
        rows.push(`<tr>${headers.map((_, column) => `<td>${inline(values[column] || "")}</td>`).join("")}</tr>`);
      }
      blocks.push(`<div class="navigation-table" tabindex="0" role="region" aria-label="${esc(headers.join("、"))}">
        <table><thead><tr>${headers.map((cell) => `<th scope="col">${inline(cell)}</th>`).join("")}</tr></thead>
        <tbody>${rows.join("")}</tbody></table></div>`);
    } else if (bullet.test(line)) {
      const ordered = /^\d/.test(line.match(bullet)[1]);
      const tag = ordered ? "ol" : "ul";
      const items = [];
      while (index < lines.length) {
        const entry = lines[index].match(bullet);
        if (!entry || /^\d/.test(entry[1]) !== ordered) break;
        items.push(`<li>${inline(entry[2])}</li>`);
        index++;
      }
      blocks.push(`<${tag}>${items.join("")}</${tag}>`);
    } else {
      const paragraph = [line];
      while (++index < lines.length && lines[index].trim() && !title.test(lines[index])
             && !fence.test(lines[index]) && !bullet.test(lines[index]) && !generatedMarker.test(lines[index])
             && !isTable(lines[index], lines[index + 1])) {
        paragraph.push(lines[index]);
      }
      blocks.push(`<p>${inline(paragraph.join("\n"))}</p>`);
    }
  }
  return blocks.join("");
}

function bindNavigationDocument(preview, prefix = "navigation") {
  preview.onclick = (event) => {
    const jump = event.target.closest("button[data-heading]");
    if (!jump) return;
    const heading = preview.querySelector(`#${prefix}-heading-${jump.dataset.heading}`);
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: "start" });
  };
}

function projectKnowledgePanel() {
  return `<section class="project-knowledge dialog-body" id="projectKnowledge" aria-label="需求知识库" hidden>
    <div class="project-knowledge-intro">
      <div class="project-knowledge-heading"><h3>需求知识库</h3><span class="project-knowledge-count" hidden></span></div>
      ${isAdmin() ? '<button type="button" class="primary" id="addProjectKnowledge" disabled>＋ 新增需求</button>' : ""}
    </div>
    <label class="project-knowledge-search" hidden>
      <i class="project-search-icon" aria-hidden="true"></i>
      <input type="search" aria-label="搜索需求" placeholder="搜索需求名称或内容…" autocomplete="off">
    </label>
    <ul class="project-knowledge-list" aria-label="项目需求" hidden></ul>
    <div class="project-knowledge-status" role="status" hidden></div>
    <p class="error" role="alert" hidden></p>
    <section class="project-knowledge-detail" aria-labelledby="projectKnowledgeTitle" hidden>
      <div class="project-knowledge-detail-head">
        <div><h4 id="projectKnowledgeTitle" tabindex="-1"></h4><p class="muted"></p></div>
        ${isAdmin() ? `<div class="actions">
          <button type="button" class="secondary" id="editProjectKnowledge">编辑名称和内容</button>
          <button type="button" class="plain danger-text" id="deleteProjectKnowledge">删除</button>
        </div>` : ""}
      </div>
      <article class="navigation-document" aria-label="需求正文"></article>
    </section>
    ${isAdmin() ? '<dialog id="projectKnowledgeEditor" aria-labelledby="projectKnowledgeEditorTitle"></dialog>' : ""}
  </section>`;
}

function bindProjectKnowledge(panel, isCurrent, openKnowledge) {
  const status = $(".project-knowledge-status", panel);
  const error = $(".error", panel);
  const search = $("input", panel);
  const count = $(".project-knowledge-count", panel);
  const list = $(".project-knowledge-list", panel);
  const detail = $(".project-knowledge-detail", panel);
  const title = $("#projectKnowledgeTitle", detail);
  const updated = $(".muted", detail);
  const content = $("article", detail);
  const dialog = $("#projectKnowledgeEditor", panel);
  const add = $("#addProjectKnowledge", panel);
  const edit = $("#editProjectKnowledge", panel);
  const remove = $("#deleteProjectKnowledge", panel);
  const retry = '<button type="button" class="secondary" id="retryProjectKnowledge">重新加载</button>';
  const url = (id) => `/api/projects/${encodeURIComponent(id)}/knowledge`;
  const activeDocument = () => documents.find((document) => document.id === selected);
  let projectId = "";
  let showingKnowledge = false;
  let documents = [];
  let selected = "";
  let renderedDocument;
  let attempt = 0;
  let loading = false;
  let loaded = false;
  let failed = false;
  let removing = false;

  function render() {
    if (!documents.length) search.value = "";
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = terms.length ? documents.filter((document) => {
      const text = `${document.title}\n${document.content}`.toLowerCase();
      return terms.every((term) => text.includes(term));
    }) : documents;
    const active = matches.find((document) => document.id === selected);
    search.parentElement.hidden = !documents.length;
    count.hidden = !loaded;
    count.textContent = `${matches.length} 条`;
    list.hidden = !matches.length;
    detail.hidden = !active;
    if (add) add.disabled = !loaded || removing;
    if (edit) edit.disabled = remove.disabled = removing;

    if (loading) status.textContent = "正在读取需求…";
    else if (failed) status.innerHTML = retry;
    else if (!documents.length) status.innerHTML = empty("暂无需求", isAdmin() ? "新增需求后，团队可集中查阅规则和流程。" : "项目尚未添加需求资料。");
    else if (!matches.length) status.textContent = "没有找到匹配的需求。";
    else status.textContent = active ? "" : "选择需求以查看详细业务规则。";
    status.hidden = Boolean(active && !loading && !failed);

    list.innerHTML = matches.map((document) => `<li><button type="button" class="archive-node" data-knowledge-document="${esc(document.id)}"
      aria-pressed="${showingKnowledge && document.id === selected}"><i class="nav-icon icon-document" aria-hidden="true"></i><span>${esc(document.title)}</span></button></li>`).join("");
    if (active !== renderedDocument) {
      title.textContent = active?.title || "";
      updated.textContent = active?.updatedAt ? `更新于 ${clock(active.updatedAt)}` : "";
      content.innerHTML = active ? renderNavigationDocument(active.content, "knowledge") : "";
      renderedDocument = active;
    }
  }

  async function load() {
    if (!projectId || loading) return;
    const request = ++attempt;
    loading = true;
    failed = false;
    showError(error);
    render();
    try {
      const result = await api(url(projectId));
      if (!isCurrent() || request !== attempt) return;
      documents = result.documents;
      selected = documents.some((document) => document.id === selected) ? selected : documents[0]?.id || "";
      loaded = true;
    } catch (failure) {
      if (!isCurrent() || request !== attempt) return;
      failed = true;
      showError(error, failure.message);
    } finally {
      if (isCurrent() && request === attempt) {
        loading = false;
        render();
      }
    }
  }

  function setProject(id, open) {
    if (id !== projectId) {
      attempt++;
      projectId = id;
      documents = [];
      selected = search.value = "";
      loading = loaded = failed = removing = false;
      showError(error);
    }
    const changed = showingKnowledge !== open;
    showingKnowledge = open;
    panel.hidden = !open || !id;
    if (id && !loaded && !failed && !loading) load();
    else if (changed) render();
  }

  function openEditor(document) {
    const id = projectId;
    const request = attempt;
    const active = () => isCurrent() && request === attempt && id === projectId;
    dialog.innerHTML = `<form>
      <div class="dialog-head"><h2 id="projectKnowledgeEditorTitle">${document ? "编辑需求名称和内容" : "新增需求"}</h2>
        <button type="button" class="icon-button" data-close aria-label="关闭">×</button></div>
      <div class="dialog-body">
        <div class="knowledge-text-fields" id="knowledgeTextFields">
          <label>需求名称<input name="title" maxlength="120" value="${esc(document?.title)}" placeholder="上传附件时可留空，自动命名"></label>
          <label>需求内容<textarea name="content" rows="12" placeholder="填写业务规则，或添加附件自动整理。">${esc(document?.content)}</textarea></label>
        </div>
        <div class="requirement-upload">
          <div class="requirement-section-title"><strong>需求附件</strong>
            <button type="button" class="secondary" id="addKnowledgeFiles" aria-describedby="knowledgeFileHint">${document ? "用附件重新整理" : "添加附件"}</button>
          </div>
          <input name="files" type="file" accept="${KNOWLEDGE_FILE_TYPES}" multiple hidden>
          <small id="knowledgeFileHint">支持 TXT、Markdown、DOCX、PDF 和截图。最多 4 份，单个 12 MB，合计 16 MB。</small>
          <div id="knowledgeFileList" class="file-summary requirement-file-summary" hidden></div>
          <small id="knowledgeImportHint" hidden>Codex 会把本次资料整理成一条需求，提取业务逻辑、交互细节和例外规则。${document ? "整理结果将替换当前正文。" : "留空标题时将自动按功能命名。"}</small>
          <p class="error" id="knowledgeFileError" role="alert" hidden></p>
        </div>
        <p class="error" id="knowledgeSaveError" role="alert" hidden></p>
      </div>
      <div class="dialog-foot"><button type="button" class="secondary" data-close>取消</button><button type="submit" class="primary">保存需求</button></div>
    </form>`;
    const form = $("form", dialog);
    const formError = $("#knowledgeSaveError", form);
    const submit = $("button[type=submit]", form);
    const { files: input, title, content } = form.elements;
    const addFiles = $("#addKnowledgeFiles", form);
    const fileList = $("#knowledgeFileList", form);
    const textFields = $("#knowledgeTextFields", form);
    const importHint = $("#knowledgeImportHint", form);
    const supportedExtensions = KNOWLEDGE_FILE_TYPES.split(",");
    let files = [];
    let saving = false;
    bindRequirementFilePicker(input, addFiles, fileList, $("#knowledgeFileError", form), {
      getFiles: () => files,
      validate: (entries) => {
        const unsupported = entries.find((file) => !supportedExtensions.some((extension) => file.name.toLowerCase().endsWith(extension)));
        return unsupported ? `「${unsupported.name}」的文件格式不受支持。` : requirementUploadError(entries, { totalLimitMb: 16 });
      },
      setFiles: (entries) => {
        files = entries;
        textFields.hidden = Boolean(document && files.length);
        importHint.hidden = !files.length;
        submit.textContent = files.length ? "整理并保存" : "保存需求";
        showError(formError);
      },
    });
    dialog.oncancel = (event) => { if (saving) event.preventDefault(); };
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (saving || submit.disabled || !active()) return;
      const importing = Boolean(files.length);
      const replace = Boolean(document && importing);
      const data = replace ? { title: title.value.trim(), content: "", updatedAt: document.updatedAt }
        : { title: title.value.trim(), content: content.value.trim() };
      if (!importing && (!data.content || !data.title)) {
        return showError(formError, "请填写需求标题和正文，或添加需求附件。");
      }
      if (data.content.length > KNOWLEDGE_CONTENT_LIMIT && [...data.content].length > KNOWLEDGE_CONTENT_LIMIT) {
        return showError(formError, `需求正文最多 ${KNOWLEDGE_CONTENT_LIMIT.toLocaleString("en-US")} 个字符，请拆成多条需求。`);
      }
      if (document) data.id = document.id;
      saving = submit.disabled = input.disabled = addFiles.disabled = fileList.inert = title.readOnly = content.readOnly = true;
      submit.textContent = importing ? `正在整理 ${files.length} 份附件…` : "保存中…";
      for (const close of form.querySelectorAll("[data-close]")) close.disabled = true;
      showError(formError);
      try {
        if (importing) data.files = await Promise.all(files.map(encodeRequirementFile));
        const { document: saved } = await api(url(id) + (importing ? "/import" : ""), "POST", data);
        if (!active()) return;
        documents = [saved, ...documents.filter((item) => item.id !== saved.id)];
        selected = saved.id;
        search.value = "";
        dialog.close();
        showError(error);
        render();
        $("#projectKnowledgeTitle", panel).focus({ preventScroll: true });
        toast(document ? "需求已更新。" : "需求已保存。");
      } catch (failure) {
        if (active()) {
          const message = importing && failure.status === 404 && failure.message === "找不到该页面。"
            ? "当前后台还未启用附件整理。请重启工作台，再在此窗口重试。"
            : failure instanceof TypeError
              ? "与工作台的连接中断。请检查知识库中是否已生成需求，再决定是否重试。"
              : failure.message;
          showError(formError, message);
        }
      } finally {
        saving = submit.disabled = input.disabled = addFiles.disabled = fileList.inert = title.readOnly = content.readOnly = false;
        submit.textContent = importing ? "整理并保存" : "保存需求";
        for (const close of form.querySelectorAll("[data-close]")) close.disabled = false;
      }
    };
    dialog.showModal();
    title.focus();
  }

  bindNavigationDocument(content, "knowledge");
  search.oninput = render;
  list.onclick = (event) => {
    const id = event.target.closest("[data-knowledge-document]")?.dataset.knowledgeDocument;
    if (!id) return;
    selected = id;
    openKnowledge();
    render();
    list.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
  };
  status.onclick = (event) => {
    if (event.target.closest("#retryProjectKnowledge")) load();
  };
  if (add) {
    add.onclick = () => openEditor();
    edit.onclick = () => openEditor(activeDocument());
    remove.onclick = async () => {
      const document = activeDocument();
      if (!document || removing || !confirm(`删除需求「${document.title}」？`)) return;
      const request = attempt;
      const id = projectId;
      const active = () => isCurrent() && request === attempt && id === projectId;
      removing = true;
      showError(error);
      render();
      try {
        await api(`${url(id)}/${encodeURIComponent(document.id)}`, "DELETE");
        if (!active()) return;
        documents = documents.filter((item) => item.id !== document.id);
        if (!documents.length) search.value = "";
        toast("需求已删除。");
      } catch (failure) {
        if (active()) showError(error, failure.message);
      } finally {
        if (active()) {
          removing = false;
          render();
          (selected ? title : add).focus({ preventScroll: true });
        }
      }
    };
  }
  return setProject;
}

function renderProjectNavigation(requestedProject, requestedTab) {
  page.innerHTML = head("项目空间", "汇聚产品需求、功能导航与项目资料，为测试设计和质量验证建立统一上下文。",
    isAdmin() ? button("＋ 新增项目", "newNavigationProject", "primary") : "") + `
    <div class="project-lobby">
    <section class="panel project-spaces" aria-labelledby="navigationProjectsTitle">
      <div class="project-spaces-heading"><div><h2 id="navigationProjectsTitle">项目</h2><p>切换工作区查看项目资源。</p></div><span id="projectSpaceCount" class="project-space-count"></span></div>
      <ul id="navigationProject" class="project-space-list"><li class="archive-status muted">正在读取项目…</li></ul>
    </section>
    <section class="project-lobby-workspace" aria-labelledby="navigationFileTitle">
      <header class="project-lobby-overview">
        <div><span class="workspace-overline">SELECTED WORKSPACE</span><h2 id="navigationFileTitle">选择一个项目</h2><p id="navigationFileName" role="status"></p></div>
        <div class="project-lobby-controls">
          <a id="navigationGenerate" class="secondary" hidden>用例中心 ↗</a>
          <details class="case-actions-menu" id="navigationProjectActions" hidden>
            <summary>项目设置</summary><div class="actions">
              ${canTest() ? '<button type="button" class="plain" id="navigationUploadToggle" aria-controls="navigationUpload" aria-expanded="false" hidden>上传导航</button>' : ""}
              <a id="navigationDownload" class="plain" hidden>下载导航</a>
              ${isAdmin() ? '<button type="button" class="plain" id="editNavigationProject">编辑项目</button><button type="button" class="plain danger-text" id="deleteNavigationProject">删除项目</button>' : ""}
            </div>
          </details>
        </div>
      </header>
      <div class="workspace-module-tabs" id="projectLobbyTabs" role="tablist" aria-label="项目资源" hidden>
        <button type="button" role="tab" data-project-tab="navigation" aria-controls="projectNavigationPanel">功能导航</button>
        <button type="button" role="tab" data-project-tab="knowledge" aria-controls="projectKnowledge">需求知识库</button>
      </div>
      <p id="projectLobbyError" class="error project-lobby-error" role="alert" hidden></p>
      <div class="dialog-body navigation-file-body" id="projectNavigationPanel">
        ${canTest() ? '<button type="button" class="secondary navigation-upload-empty" id="navigationUploadEmpty" aria-controls="navigationUpload" aria-expanded="false" hidden>上传导航</button>' : ""}
        ${canTest() ? `<form id="navigationUpload" hidden>
          <label>选择 Markdown 或 TXT 文件<input name="file" type="file" accept=".md,.txt" required></label>
          <div class="actions"><button type="button" class="plain" id="navigationUploadCancel">取消</button><button type="submit" class="primary">保存导航</button></div>
        </form>` : ""}
        <p id="navigationError" class="error" role="alert" hidden></p>
        <article id="navigationContent" class="navigation-document" aria-label="功能导航内容" hidden></article>
      </div>
      ${projectKnowledgePanel()}
    </section>
  </div>`;
  const projectList = $("#navigationProject");
  const form = $("#navigationUpload");
  const uploadToggle = $("#navigationUploadToggle");
  const emptyUpload = $("#navigationUploadEmpty");
  const generate = $("#navigationGenerate");
  const download = $("#navigationDownload");
  const filename = $("#navigationFileName");
  const title = $("#navigationFileTitle");
  const preview = $("#navigationContent");
  const error = $("#navigationError");
  const projectError = $("#projectLobbyError");
  const projectCount = $("#projectSpaceCount");
  const actions = $("#navigationProjectActions");
  const edit = $("#editNavigationProject");
  const remove = $("#deleteNavigationProject");
  const tabs = $("#projectLobbyTabs");
  const navigationPanel = $("#projectNavigationPanel");
  const workspace = requirementWorkspace;
  let projectId = "";
  let fileRequest = 0;
  let saving = false;
  let tab = requestedTab === "knowledge" ? "knowledge" : "navigation";
  const current = () => projectList.isConnected && workspace === requirementWorkspace;
  const url = (id) => "/api/projects/" + encodeURIComponent(id) + "/navigation";
  const setKnowledgeProject = bindProjectKnowledge($("#projectKnowledge"), current, () => {
    tab = "knowledge";
    actions.open = false;
    updateProjectTab();
  });

  function updateProjectTab() {
    const isKnowledge = Boolean(projectId && tab === "knowledge");
    const projectUrl = projectId ? "#project-navigation?project=" + encodeURIComponent(projectId) : "#project-navigation";
    history.replaceState(history.state, "", isKnowledge ? projectKnowledgeHref(projectId) : projectUrl);
    tabs.hidden = !projectId;
    for (const item of tabs.querySelectorAll("[data-project-tab]")) {
      item.setAttribute("aria-pressed", String(item.dataset.projectTab === tab));
    }
    filename.hidden = navigationPanel.hidden = isKnowledge;
    setKnowledgeProject(projectId, isKnowledge);
    markProject();
  }

  function showUpload(open) {
    if (!form) return;
    form.hidden = !open;
    uploadToggle.setAttribute("aria-expanded", String(open));
    emptyUpload.setAttribute("aria-expanded", String(open));
    if (open) {
      actions.open = false;
      form.elements.file.focus();
    }
  }

  function markProject() {
    for (const entry of projectList.querySelectorAll("[data-navigation-project]")) {
      entry.disabled = saving;
      entry.setAttribute("aria-pressed", String(entry.dataset.navigationProject === projectId));
    }
    const hasNavigation = !preview.hidden;
    download.hidden = tab !== "navigation" || !hasNavigation;
    if (uploadToggle) uploadToggle.hidden = tab !== "navigation" || (!hasNavigation && error.hidden);
    actions.hidden = !projectId || (download.hidden && (!uploadToggle || uploadToggle.hidden) && !edit);
    if (edit) edit.disabled = remove.disabled = saving;
    if (emptyUpload) emptyUpload.disabled = saving;
    for (const item of tabs.querySelectorAll("[data-project-tab]")) item.disabled = saving;
  }

  function drawProjects() {
    projectCount.textContent = `${workspace.projects.length} 个工作区`;
    projectList.innerHTML = workspace.projects.map((project) => `<li>
      <button type="button" class="project-space-card" data-navigation-project="${esc(project.id)}" aria-pressed="${project.id === projectId}">
        <span class="project-space-icon" aria-hidden="true"><i class="nav-icon icon-project"></i></span>
        <span class="project-space-copy"><strong>${esc(project.name)}</strong><small>${esc(project.prefix)} · ${project.navigationFile ? "已配置项目导航" : "待添加功能导航"}</small></span>
        <span class="project-space-arrow" aria-hidden="true">↗</span>
      </button></li>`).join("") || '<li class="archive-status muted">暂无项目</li>';
    markProject();
  }

  function showNoProject() {
    fileRequest++;
    projectId = "";
    title.textContent = "暂无项目";
    filename.textContent = isAdmin() ? "点击「新增项目」开始管理功能导航。" : "请联系管理员新增项目。";
    preview.hidden = download.hidden = generate.hidden = true;
    if (uploadToggle) uploadToggle.hidden = emptyUpload.hidden = true;
    showUpload(false);
    updateProjectTab();
  }

  function showFile(file, id) {
    filename.textContent = file?.filename || "尚未上传导航文件";
    preview.hidden = download.hidden = !file;
    preview.innerHTML = file ? renderNavigationDocument(file.content) : "";
    download.href = url(id) + "?download=1";
    if (uploadToggle) {
      uploadToggle.hidden = !file;
      emptyUpload.hidden = Boolean(file);
    }
    markProject();
  }

  bindNavigationDocument(preview);
  tabs.onclick = (event) => {
    const selected = event.target.closest("[data-project-tab]")?.dataset.projectTab;
    if (!selected || !projectId || saving || selected === tab) return;
    tab = selected;
    actions.open = false;
    updateProjectTab();
  };

  async function loadFile(id) {
    const request = ++fileRequest;
    projectId = id;
    actions.open = false;
    title.textContent = workspace.projects.find((project) => project.id === id)?.name || "功能导航";
    showError(error);
    showError(projectError);
    filename.textContent = "正在读取导航文件…";
    preview.hidden = download.hidden = true;
    generate.href = "#requirements?project=" + encodeURIComponent(id);
    generate.hidden = false;
    if (form) {
      form.reset();
      showUpload(false);
      uploadToggle.hidden = emptyUpload.hidden = true;
    }
    updateProjectTab();
    try {
      const file = await api(url(id));
      if (current() && request === fileRequest) {
        const project = workspace.projects.find((item) => item.id === id);
        if (project && file) project.navigationFile = file.filename;
        showFile(file, id);
      }
    } catch (failure) {
      if (current() && request === fileRequest) {
        filename.textContent = "导航文件读取失败";
        showError(error, failure.message);
        markProject();
      }
    }
  }

  projectList.onclick = (event) => {
    const selected = event.target.closest("[data-navigation-project]")?.dataset.navigationProject;
    if (saving || !selected) return;
    if (selected !== projectId) loadFile(selected);
    else if (tab === "knowledge") {
      tab = "navigation";
      updateProjectTab();
    }
  };
  if ($("#newNavigationProject")) $("#newNavigationProject").onclick = () => editRequirementProject();
  if (edit) edit.onclick = () => {
    const project = workspace.projects.find(({ id }) => id === projectId);
    if (project && !saving) editRequirementProject(project);
  };
  if (remove) remove.onclick = async () => {
    const project = workspace.projects.find(({ id }) => id === projectId);
    if (!project || saving || !confirm(`删除项目「${project.name}」？删除后，项目及其需求资料将无法访问，已生成的用例和执行报告仍会保留。`)) return;
    const { id } = project;
    saving = true;
    markProject();
    if (uploadToggle) uploadToggle.disabled = true;
    showError(projectError);
    try {
      await api("/api/projects/" + encodeURIComponent(id), "DELETE");
      if (workspace !== requirementWorkspace) return;
      workspace.projects = workspace.projects.filter((item) => item.id !== id);
      workspace.drafts.delete(id);
      state.projects = state.projects.filter((item) => item.id !== id);
      if (state.libraryProject === id) state.libraryProject = "";
      if (state.libraryOrganizer?.project === id) state.libraryOrganizer = null;
      if (state.deviceProject === id) {
        state.deviceProject = workspace.projects[0]?.id || "";
        state.environment = null;
      }
      if (workspace.active === id) {
        if (workspace.projects.length) selectRequirementProject(workspace.projects[0]);
        else {
          workspace.active = "";
          requirementsDraft = null;
        }
      }
      if (current()) {
        drawProjects();
        const next = workspace.projects[0];
        if (next) loadFile(next.id);
        else showNoProject();
      }
      toast("项目已删除。");
    } catch (failure) {
      if (current()) showError(projectError, failure.message);
    } finally {
      if (current()) {
        saving = false;
        if (uploadToggle) uploadToggle.disabled = false;
        markProject();
      }
    }
  };
  const focusUploadEntry = () => (emptyUpload.hidden ? $("summary", actions) : emptyUpload).focus();
  if (form) {
    uploadToggle.onclick = emptyUpload.onclick = () => showUpload(true);
    $("#navigationUploadCancel").onclick = () => {
      showUpload(false);
      focusUploadEntry();
    };
  }
  if (form) form.onsubmit = async (event) => {
    event.preventDefault();
    const id = projectId;
    const submit = $("button[type=submit]", form);
    const file = form.elements.file.files[0];
    if (!file || saving) return;
    showError(error);
    saving = uploadToggle.disabled = submit.disabled = true;
    markProject();
    try {
      if (file.size > 240000) throw new Error("导航文件最多包含 60,000 个字符。");
      const bytes = await file.arrayBuffer();
      let content;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error("请将导航文件保存为 UTF-8 编码后重试。");
      }
      const saved = await api(url(id), "POST", { filename: file.name, content });
      if (!current()) return;
      workspace.projects = workspace.projects.map((project) =>
        project.id === id ? { ...project, navigationFile: saved.filename } : project);
      showFile(saved, id);
      form.reset();
      showUpload(false);
      focusUploadEntry();
      toast("功能导航已保存。");
    } catch (failure) {
      if (current()) showError(error, failure.message);
    } finally {
      saving = uploadToggle.disabled = submit.disabled = false;
      markProject();
    }
  };
  runSafely(async () => {
    try {
      const config = await api("/api/requirements/options");
      if (!current()) return;
      workspace.projects = config.projects;
      workspace.providers = config.providers;
      workspace.loaded = true;
      state.projects = config.projects;
      state.projectsLoaded = true;
      drawProjects();
      const selected = [requestedProject, workspace.active].find((id) => config.projects.some((project) => project.id === id));
      if (selected || config.projects.length) await loadFile(selected || config.projects[0].id);
      else showNoProject();
    } catch (failure) {
      if (current()) {
        filename.textContent = "项目读取失败";
        projectList.replaceChildren();
        showError(projectError, failure.message);
      }
    }
  });
}

function renderRequirements(requestedProject) {
  const workspace = requirementWorkspace;
  const selectedProject = workspace.projects.find((item) => item.id === requestedProject) || currentRequirementProject() || workspace.projects[0];
  if (!selectedProject) {
    page.innerHTML = head("用例中心", "以项目为单位维护手工用例，集中沉淀场景设计与测试归档。") +
      `<section class="panel" id="requirementProjectsEmpty">${workspace.loaded
        ? empty("暂无项目", "新增项目后即可生成和归档用例。", '<a class="secondary" href="#project-navigation">前往项目大厅</a>')
        : '<p class="archive-status muted" role="status">正在读取项目…</p>'}</section>`;
    if (!workspace.loaded) runSafely(async () => {
      const placeholder = $("#requirementProjectsEmpty");
      const config = await api("/api/requirements/options");
      if (requirementWorkspace !== workspace || !placeholder?.isConnected) return;
      workspace.providers = config.providers;
      workspace.projects = config.projects;
      workspace.loaded = true;
      renderRequirements(requestedProject || undefined);
    });
    return;
  }
  selectRequirementProject(selectedProject);
  const draftProject = workspace.active;
  const draft = requirementsDraft;
  if (!draft.organizer) {
    draft.organizer = archiveOrganizer("manual", draftProject, () => {
      if (state.view !== "requirements" || requirementsDraft !== draft) return;
      const visible = (draft.archives || []).filter((archive) => draft.organizer.includes(archive.id));
      if (draft.selectedArchive && !draft.organizer.includes(draft.selectedArchive.id)) {
        runSafely(() => selectRequirementArchive(draft, visible[0]));
      } else if (!draft.selectedArchive && visible.length) {
        runSafely(() => selectRequirementArchive(draft, visible[0]));
      } else {
        renderRequirementArchives();
      }
    });
  }
  page.innerHTML = head("用例中心", "浏览项目测试资产，审阅用例详情，并生成可追溯的测试方案。",
    (canTest() ? button("＋ 生成用例", "toggleRequirementForm", "primary") : "")) + `
    <div class="panel case-archive-layout" id="requirementResults">
      <section class="case-archive-nav" id="requirementArchives" aria-label="项目和文件夹">
        <div class="requirement-project-switcher">
          <label>项目<select id="requirementProject"></select></label>
        </div>
        <div class="archive-organizer" id="requirementOrganizer"></div>
      </section>
      <div class="case-workspace-main">
    <form class="requirement-form" id="requirementForm" hidden>
      <div class="requirement-inputs">
        <div class="requirement-section-title"><h2>生成用例</h2><button class="plain" type="button" id="loadRequirementSample">载入示例</button></div>
        <label>用例方案
          <select name="design" aria-describedby="requirementDesignHint">
            ${Object.entries(REQUIREMENT_DESIGNS).map(([value, name]) => `<option value="${value}"${draft.design === value ? " selected" : ""}>${name}</option>`).join("")}
          </select>
          <small id="requirementDesignHint"></small>
        </label>
        <label class="check" id="requirementLoginOption"${draft.design === "standalone" ? " hidden" : ""}><input name="loginRequired" type="checkbox" ${draft.loginRequired ? "checked" : ""}> App 需要登录</label>
        <label>需求正文<textarea name="text" rows="9" maxlength="60000" placeholder="粘贴需求正文，或上传附件。">${esc(draft.text)}</textarea></label>
        <div class="requirement-upload">
          <div class="requirement-section-title"><strong>需求附件</strong>
            <button type="button" class="secondary" id="addRequirementFiles" aria-describedby="requirementFileHint">添加附件</button>
          </div>
          <input id="requirementFiles" type="file" accept=".txt,.md,.docx,.pdf" multiple hidden>
          <small id="requirementFileHint">支持 TXT、Markdown、Word 和可复制文字的 PDF，有图像模型时也可添加截图。最多 4 份，每份最多 ${REQUIREMENT_FILE_LIMIT_MB} MB。</small>
          <div id="requirementsFileNames" class="file-summary requirement-file-summary" hidden></div>
          <p class="error" id="requirementFileError" role="alert" hidden></p>
        </div>
        <p class="muted" id="requirementKnowledgeHint" hidden>模型会参考当前项目的<a href="#project-navigation?project=${encodeURIComponent(draftProject)}">功能导航</a>和<a href="${esc(projectKnowledgeHref(draftProject))}">需求知识库</a>。</p>
        <div class="generation-status"><p id="generationHint" class="muted" role="status"></p>
          <a class="plain" id="configureGenerationCodex" href="#devices" hidden>配置 Codex</a>
          <button class="plain" id="checkCodex" type="button">重新检测</button></div>
        <details class="requirement-settings" ${draft.generationOptionsOpen ? "open" : ""}>
          <summary>生成设置</summary>
          <div class="requirement-settings-fields">
            <div class="field-grid"><label>生成方式<select name="mode" id="generationMode"></select></label>
            <label>用例编号前缀<input name="prefix" required maxlength="12" pattern="[A-Za-z][A-Za-z0-9]{1,11}" value="${esc(draft.prefix)}"></label></div>
            <label>本次补充的页面路径或按钮文案<textarea name="navigation" rows="3" maxlength="8000" placeholder="补充目标版本或本次需求特有的入口和文案">${esc(draft.navigation)}</textarea></label>
            <label>Excel 模板<input id="requirementTemplate" type="file" accept=".xlsx" aria-describedby="requirementsTemplateName"></label>
            <div id="requirementsTemplateName" class="file-summary"></div>
            <a class="plain requirement-template-link" id="requirementTemplateDownload" href="/api/requirements/template?design=${encodeURIComponent(draft.design)}">下载 Excel 模板</a>
            <label class="check"><input name="exceptions" type="checkbox" ${draft.exceptions ? "checked" : ""}> <span id="requirementExceptionsLabel"></span></label>
          </div>
        </details>
        <p class="error" id="requirementError" hidden role="alert"></p>
        <div class="requirement-submit"><button class="primary" type="submit" id="generateRequirements">生成用例</button><p class="muted" id="requirementStatus" role="status"></p></div>
      </div>
    </form>
        <div id="requirementBrowser">
          <section class="requirement-preview" id="requirementsPreview" aria-label="用例详情" aria-live="polite"></section>
        </div>
      </div>
    </div>${archiveFolderDialog()}
    <dialog id="renameRequirementArchive" aria-labelledby="renameRequirementArchiveTitle"></dialog>`;

  const form = $("#requirementForm");
  const settings = $(".requirement-settings", form);
  settings.ontoggle = () => { draft.generationOptionsOpen = settings.open; };
  form.addEventListener("invalid", (event) => {
    if (settings.contains(event.target)) settings.open = true;
  }, true);
  form.oninput = (event) => {
    const { name, value } = event.target;
    if (name === "design") {
      draft.design = value;
      if (draft.template) {
        draft.template = null;
        $("#requirementTemplate").value = "";
        toast("已切换用例方案，请选择与当前方案匹配的 Excel 模板。");
      }
      renderRequirementDesign();
      describeRequirementTemplate();
    }
    if (["prefix", "text", "navigation", "mode"].includes(name)) draft[name] = value;
    if (name === "exceptions") draft.exceptions = event.target.checked;
    if (name === "loginRequired") draft.loginRequired = event.target.checked;
    if (name === "mode") renderGenerationHint();
  };
  $("#requirementProject").onchange = (event) => {
    selectRequirementProject(requirementWorkspace.projects.find((item) => item.id === event.target.value));
    renderRequirements();
    $("#requirementProject").focus();
  };
  if (canTest()) $("#toggleRequirementForm").onclick = () => {
    draft.generating = !draft.generating;
    showRequirementSection();
    if (draft.generating) {
      form.elements.text.focus();
      if (!requirementWorkspace.codex && draft.mode === "codex") runSafely(checkCodexConnection);
    }
  };
  $("#checkCodex").onclick = () => runSafely(checkCodexConnection);
  $("#loadRequirementSample").onclick = () => {
    if (form.elements.text.value.trim() && !confirm("以示例替换当前需求正文？")) return;
    form.elements.text.value = draft.text = draft.design === "standalone" ? REQUIREMENT_STANDALONE_EXAMPLE
      : draft.loginRequired ? REQUIREMENT_EXAMPLE : REQUIREMENT_GUEST_EXAMPLE;
    form.elements.text.focus();
  };
  const fileInput = $("#requirementFiles");
  const addFiles = $("#addRequirementFiles");
  const fileList = $("#requirementsFileNames");
  const fileError = $("#requirementFileError");
  bindRequirementFilePicker(fileInput, addFiles, fileList, fileError, {
    getFiles: () => draft.files,
    validate: (files) => requirementUploadError(files, { fileLimitMb: REQUIREMENT_FILE_LIMIT_MB }),
    setFiles: (files) => { draft.files = files; },
  });
  $("#requirementTemplate").onchange = (event) => {
    draft.template = event.target.files[0] || null;
    showError(fileError);
    describeRequirementTemplate();
  };
  form.onsubmit = submitRequirements;
  showRequirementSection();
  renderProjectPicker();
  renderGenerationModes();
  describeRequirementTemplate();
  renderRequirementProgress();
  renderRequirementPreview();
  renderRequirementArchives();
  runSafely(loadRequirementArchives);
  runSafely(draft.organizer.load);
  if (canTest()) refreshRequirementJob(draft, requirementWorkspace.active);
  if (draft.generating && !requirementWorkspace.codex && draft.mode === "codex") runSafely(checkCodexConnection);
  if (requestedProject && requestedProject !== draftProject) runSafely(async () => {
    const picker = $("#requirementProject");
    const config = await api("/api/requirements/options");
    if (requirementWorkspace !== workspace || !picker?.isConnected) return;
    workspace.providers = config.providers;
    workspace.projects = config.projects;
    workspace.loaded = true;
    if (state.view === "requirements") {
      const requested = config.projects.find((item) => item.id === requestedProject);
      if (requested || !currentRequirementProject()) {
        if (requested) selectRequirementProject(requested);
        renderRequirements();
        return;
      }
      renderProjectPicker();
      renderGenerationModes();
    }
  });
}

function showRequirementSection() {
  const draft = requirementsDraft;
  const generating = canTest() && draft.generating;
  $("#requirementResults").classList.toggle("is-generating", generating);
  $("#requirementForm").hidden = !generating;
  $("#requirementBrowser").hidden = $("#requirementOrganizer").hidden = generating;
  const toggle = $("#toggleRequirementForm");
  if (!toggle) return;
  toggle.textContent = generating ? "返回用例列表" : draft.job?.status === "running" ? "查看生成进度" : "＋ 生成用例";
  toggle.className = generating ? "secondary" : "primary";
  toggle.setAttribute("aria-expanded", String(generating));
  toggle.setAttribute("aria-controls", "requirementForm");
}

async function loadRequirementArchives() {
  const draft = requirementsDraft;
  if (draft.loadingArchives) return;
  const projectId = requirementWorkspace.active;
  draft.loadingArchives = true;
  try {
    const archives = await api("/api/requirements/archives/" + projectId);
    draft.archives = archives;
  } catch (error) {
    draft.archiveError = error.message;
    if (state.view === "requirements" && requirementsDraft === draft) renderRequirementArchives();
    return;
  } finally {
    draft.loadingArchives = false;
  }
  draft.archiveError = "";
  const visible = draft.archives.filter((archive) => draft.organizer.includes(archive.id));
  const selected = visible.find((archive) => archive.id === draft.selectedArchive?.id) || visible[0];
  if (selected || draft.selectedArchive) await selectRequirementArchive(draft, selected);
  else if (state.view === "requirements" && requirementsDraft === draft) renderRequirementArchives();
}

function renderRequirementArchives() {
  const draft = requirementsDraft;
  const { organizer } = draft;
  const folderList = $("#requirementOrganizer");
  const previousList = $("#requirementDocumentList");
  const scrollTop = previousList?.querySelector(".requirement-document-list")?.scrollTop || 0;
  const archives = (draft.archives || []).filter((archive) => organizer.includes(archive.id));
  const documents = organizer.documents;
  const folder = organizer.selectedFolder;
  const title = folder === null ? "全部文档" : folder ? organizer.folders.find((item) => item.id === folder)?.name : "未归档";
  const list = document.createElement("div");
  list.id = "requirementDocumentList";
  list.className = "requirement-folder-documents";
  const itemMarker = '<i class="requirement-tree-dot" aria-hidden="true"></i>';
  const menu = (name, actions) => `<details class="case-actions-menu requirement-document-actions" name="requirement-document-actions">
    <summary aria-label="${esc("管理 " + name)}" title="更多操作">⋯</summary>
    <div class="actions">${actions}</div></details>`;
  list.innerHTML = `
    ${draft.archiveError ? `<p class="error">${esc(draft.archiveError)}</p><button class="plain" type="button" id="retryRequirementArchives">重试</button>`
      : draft.archives ? "" : '<p class="muted">正在读取项目归档…</p>'}
    ${archives.length || documents.length ? `<ul class="requirement-document-list">
      ${archives.map((archive) => `<li class="requirement-document-row">
        <button class="archive-node requirement-document-select" type="button" data-archive-id="${esc(archive.id)}"
          aria-pressed="${archive.id === draft.selectedArchive?.id}">
          ${itemMarker}<span class="archive-node-label"><strong>${esc(archive.title || archive.id)}</strong></span>
        </button>
      </li>`).join("")}
      ${documents.map(({ id, name }) => `<li class="requirement-document-row">
        <a class="archive-node requirement-document-select" href="${esc(organizer.documentUrl(id))}" download title="${esc("下载 " + name)}">
          ${itemMarker}<span class="archive-node-label"><strong>${esc(name)}</strong><small>附件</small></span>
        </a>
        ${canTest() ? menu(name, `<button type="button" class="plain" data-move-document="${esc(id)}">移动附件</button>
          ${isAdmin() ? `<button type="button" class="plain danger-text" data-delete-document="${esc(id)}">删除附件</button>` : ""}`) : ""}
      </li>`).join("")}
    </ul>` : draft.archives ? '<p class="muted">此处暂无归档文档。</p>' : ""}`;
  list.setAttribute("aria-label", `${title}中的归档条目`);
  organizer.renderFolders(folderList, draft.archives || [], {
    folderContents: list,
    manager: $("#archiveFolderDialog"),
    projectName: currentRequirementProject()?.name || "",
  });
  const documentList = $(".requirement-document-list", list);
  if (documentList) documentList.scrollTop = scrollTop;
  list.onclick = (event) => {
    const target = event.target.closest("button");
    if (!target) return;
    const { archiveId, moveDocument, deleteDocument } = target.dataset;
    if (archiveId) {
      const archive = archives.find((item) => item.id === archiveId);
      if (archiveId === draft.selectedArchive?.id && (draft.archiveRequest || draft.result?.archive?.id === archiveId)) return;
      runSafely(() => selectRequirementArchive(draft, archive, { fromList: true }));
    }
    if (moveDocument) runSafely(() => organizer.move(moveDocument, true));
    if (deleteDocument) runSafely(() => organizer.removeDocument(deleteDocument));
    if (target.id === "retryRequirementArchives") runSafely(loadRequirementArchives);
    target.closest(".requirement-document-actions")?.removeAttribute("open");
  };
}

async function selectRequirementArchive(draft, archive, { fromList = false, focus = false } = {}) {
  const isCurrent = () => state.view === "requirements" && requirementsDraft === draft;
  const request = archive ? Symbol() : null;
  draft.selectedArchive = archive;
  draft.archiveRequest = request;
  if (!archive) draft.result = null;
  draft.previewError = "";
  if (isCurrent()) {
    if (fromList) {
      for (const node of $("#requirementDocumentList").querySelectorAll("[data-archive-id]")) {
        node.setAttribute("aria-pressed", String(node.dataset.archiveId === archive?.id));
      }
    } else {
      renderRequirementArchives();
      if (focus) {
        const item = archive && $(`#requirementDocumentList [data-archive-id="${CSS.escape(archive.id)}"]`);
        (item?.getClientRects().length ? item : $('#requirementOrganizer [data-organize="select-folder"][aria-pressed="true"]'))?.focus({ preventScroll: true });
      }
    }
    if (draft.result) setRequirementPreviewBusy(true, true);
    else renderRequirementPreview();
  }
  if (!archive) return;
  try {
    const record = await api(archive.review);
    if (draft.archiveRequest === request) {
      const current = typeof record.title === "string" ? { ...archive, title: record.title } : archive;
      draft.selectedArchive = current;
      draft.result = { ...record, archive: current };
      if (current.title !== archive.title) {
        rememberRequirementArchive(draft, current);
        if (isCurrent()) renderRequirementArchives();
      }
    }
  } catch (error) {
    if (draft.archiveRequest === request) {
      draft.result = null;
      draft.previewError = error.message;
    }
  } finally {
    if (draft.archiveRequest === request) {
      draft.archiveRequest = null;
      if (isCurrent()) renderRequirementPreview();
    }
  }
}

function openRequirementArchiveRename(draft, archive) {
  const dialog = $("#renameRequirementArchive");
  if (dialog.open) return;
  dialog.innerHTML = `<form>
    <div class="dialog-head"><h2 id="renameRequirementArchiveTitle">重命名用例文件</h2>
      <button type="button" class="icon-button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body">
      <label>文件名<input name="title" required maxlength="70" value="${esc(archive.title || archive.id)}" aria-describedby="requirementArchiveNameHint"></label>
      <small id="requirementArchiveNameHint">下载 Excel 和 JSON 时会自动加上对应的扩展名。</small>
      <p class="error" role="alert" hidden></p>
    </div>
    <div class="dialog-foot"><button type="button" class="secondary" data-close>取消</button>
      <button type="submit" class="primary">保存名称</button></div>
  </form>`;
  const form = $("form", dialog);
  const title = form.elements.title;
  const error = $(".error", form);
  const submit = $("button[type=submit]", form);
  const controls = [...form.querySelectorAll("input, button")];
  dialog.oncancel = (event) => { if (submit.disabled) event.preventDefault(); };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const name = title.value.trim();
    if (!name) {
      showError(error, "请填写文件名。");
      title.focus();
      return;
    }
    showError(error);
    for (const control of controls) control.disabled = true;
    try {
      const renamed = await api(archive.rename, "POST", { title: name });
      rememberRequirementArchive(draft, renamed);
      if (draft.selectedArchive?.id === renamed.id) draft.selectedArchive = renamed;
      if (draft.result?.archive?.id === renamed.id) draft.result = { ...draft.result, title: renamed.title, archive: renamed };
      dialog.close();
      if (state.view === "requirements" && requirementsDraft === draft) {
        renderRequirementArchives();
        if (draft.selectedArchive?.id === renamed.id && !draft.archiveRequest) {
          renderRequirementPreview();
          $("#requirementsPreview .case-actions-menu > summary")?.focus({ preventScroll: true });
        }
      }
      toast("文件名已更新。");
    } catch (failure) {
      showError(error, failure.message);
    } finally {
      for (const control of controls) control.disabled = false;
      if (dialog.open) title.focus();
    }
  };
  dialog.showModal();
  title.select();
}

async function deleteRequirementArchive(draft, archive) {
  if (!archive || draft.deletingArchive || !confirm(`删除「${archive.title || archive.id}」整个批次？该批次的 Excel、JSON 和审核记录将一并删除。`)) return;
  draft.deletingArchive = true;
  const control = $("#deleteRequirementBatch");
  if (control) control.disabled = true;
  try {
    await api(archive.delete, "DELETE");
    draft.previewEdits.delete(archive.id);
    if (draft.job?.result?.archive?.id === archive.id) draft.job = null;
    const visible = (draft.archives || []).filter((item) => draft.organizer.includes(item.id));
    const index = visible.findIndex((item) => item.id === archive.id);
    draft.archives = (draft.archives || []).filter((item) => item.id !== archive.id);
    if (draft.selectedArchive?.id === archive.id) {
      if (index >= 0) visible.splice(index, 1);
      const next = visible[Math.max(0, index)] || visible.at(-1);
      await selectRequirementArchive(draft, next, { focus: true });
    } else if (state.view === "requirements" && requirementsDraft === draft) {
      renderRequirementArchives();
    }
    toast("已删除该批次用例。");
  } finally {
    draft.deletingArchive = false;
    if (state.view === "requirements" && requirementsDraft === draft) {
      const currentControl = $("#deleteRequirementBatch");
      if (currentControl) currentControl.disabled = false;
    }
  }
}

function requirementDesignMethodOptions(item, index) {
  return REQUIREMENT_DESIGN_METHODS.map((method) => `<label class="check"><input type="checkbox" name="methods-${index}" value="${method}"${item.designMethods?.includes(method) ? " checked" : ""}> ${method}</label>`).join("");
}

function requirementCaseFields(item, index, standalone) {
  return `<div class="requirement-case-body review-fields">
    <label>功能点<input name="feature-${index}" required maxlength="150" value="${esc(item.feature)}"></label>
    <div class="field-grid"><label>${standalone ? "前置条件" : "起点"}<input name="start-${index}" required maxlength="150" value="${esc(item.start)}"></label>
    <label>${standalone ? "结束状态" : "终点"}<input name="end-${index}" required maxlength="150" value="${esc(item.end)}"></label></div>
    <label>${standalone ? "覆盖维度" : "模块"}<input name="coverage-${index}" required maxlength="80" value="${esc(item.coverage)}"></label>
    ${standalone ? `
      <fieldset><legend>设计方法</legend><div class="field-grid">
        ${requirementDesignMethodOptions(item, index)}
      </div></fieldset>
      <label>测试数据<textarea name="testData-${index}" rows="2" maxlength="600">${esc(item.testData)}</textarea></label>` : ""}
    ${item.steps.map((step, position) => `<div class="requirement-edit-step" data-edit-step>
      <div class="requirement-edit-step-heading">
        <strong>步骤 <span data-step-number>${position + 1}</span>${step.kind === "precondition" ? "（前置）" : ""}</strong>
        <button type="button" class="plain danger-text" data-delete-step aria-label="删除第 ${position + 1} 步"${item.steps.length === 1 ? " disabled title=\"每条用例至少保留一步\"" : ""}>删除步骤</button>
      </div>
      <div class="field-grid">
        <label>操作<textarea name="action-${index}-${position}" rows="3" required maxlength="600">${esc(step.action)}</textarea></label>
        <label>预期结果<textarea name="expected-${index}-${position}" rows="3" required maxlength="600">${esc(step.expected)}</textarea></label>
      </div>
    </div>`).join("")}
  </div>`;
}

function requirementCaseChanges(form, record) {
  const values = new FormData(form);
  const cases = record.cases.map((item, index) => ({
    ...item, ...Object.fromEntries(["feature", "start", "end", "coverage"].map((key) => [key, values.get(key + "-" + index)])),
    ...(record.design === "standalone" ? {
      designMethods: values.getAll("methods-" + index),
      testData: values.get("testData-" + index),
    } : {}),
    steps: item.steps.flatMap((step, position) => {
      const actionName = `action-${index}-${position}`;
      if (!values.has(actionName)) return [];
      return [{ ...step, action: values.get(actionName), expected: values.get(`expected-${index}-${position}`) }];
    }),
  }));
  return { baseVersion: record.version || "", editVersion: record.editVersion || "", cases };
}

function revealInvalidRequirement(event) {
  const section = event.target.closest("details");
  if (section) section.open = true;
}

function configureRequirementEditor(form, remember) {
  form.addEventListener("invalid", revealInvalidRequirement, true);
  if (remember) form.addEventListener("input", remember);
  form.addEventListener("click", (event) => {
    const button = event.target.closest("[data-delete-step]");
    if (!button || button.disabled) return;
    const row = button.closest("[data-edit-step]");
    const fields = row.parentElement;
    const next = row.nextElementSibling || row.previousElementSibling;
    row.remove();
    const steps = [...fields.querySelectorAll("[data-edit-step]")];
    steps.forEach((step, index) => {
      const number = index + 1;
      const stepNumber = $("[data-step-number]", step);
      if (stepNumber) stepNumber.textContent = number;
      const control = $("[data-delete-step]", step);
      control.setAttribute("aria-label", `删除第 ${number} 步`);
      control.disabled = steps.length === 1;
      if (control.disabled) control.title = "每条用例至少保留一步";
    });
    remember?.();
    next?.querySelector("textarea")?.focus();
  });
}

function updateRequirementPreview(draft, archive, record) {
  if (draft.result?.archive?.id !== archive.id) return;
  draft.result = { ...record, archive };
  if (!draft.archiveRequest && state.view === "requirements" && requirementsDraft === draft) renderRequirementPreview();
}

async function openRequirementReview(url) {
  const draft = requirementsDraft;
  const archive = draft.result?.archive;
  const document = await api(url);
  const standalone = document.design === "standalone";
  const dialog = $("#reviewDialog");
  dialog.innerHTML = `<form>
    <div class="dialog-head"><div><h2>审核用例</h2><p>${esc(document.project)} · ${REQUIREMENT_DESIGNS[document.design] || REQUIREMENT_DESIGNS.chained} · ${document.cases.length} 条${document.version ? " · 审核版本 " + esc(document.version) : ""}</p></div>
      <button type="button" class="icon-button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body">
      ${document.questions.length ? `<div class="artifact-path"><strong>执行说明</strong><ul>${document.questions.map((item) => `<li>${esc(item)}</li>`).join("")}</ul></div>` : ""}
      ${document.cases.map((item, index) => `<details class="requirement-case" ${index === 0 ? "open" : ""}><summary>${esc(item.id)} · ${esc(item.feature)}</summary>
        ${requirementCaseFields(item, index, standalone)}
      </details>`).join("")}
      <p class="error" role="alert" hidden></p>
    </div><div class="dialog-foot"><button class="secondary" type="button" data-close>取消</button><button class="primary" type="submit">审核通过并入库</button></div>
  </form>`;
  const form = $("form", dialog);
  configureRequirementEditor(form);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const changes = requirementCaseChanges(form, document);
    const fields = form.querySelectorAll(":is(input, textarea, button):enabled");
    for (const field of fields) field.disabled = true;
    try {
      const saved = await api(url, "POST", changes);
      if (archive?.review === url) updateRequirementPreview(draft, archive, saved);
      dialog.close();
      toast("已审核，可在传统用例归档中查看。");
    } catch (error) {
      showError($(".error", form), error.message);
    } finally {
      for (const field of fields) field.disabled = false;
    }
  };
  if (!dialog.open) dialog.showModal();
}

function renderGenerationModes() {
  const draft = requirementsDraft;
  const select = $("#generationMode");
  const providers = requirementWorkspace.providers;
  select.innerHTML = providers.map((mode) => `<option value="${esc(mode)}">${esc(GENERATION_MODES[mode])}</option>`).join("");
  if (!providers.includes(draft.mode)) draft.mode = providers[0];
  select.value = draft.mode;
  renderRequirementDesign();
}

function renderRequirementDesign() {
  const draft = requirementsDraft;
  const standalone = draft.design === "standalone";
  $("#requirementDesignHint").textContent = standalone
    ? "每条用例独立执行，按需求选择等价类、边界值、判定表或状态迁移等方法。"
    : "从启动 App 到业务收尾，按同一会话串联主要流程。";
  $("#requirementLoginOption").hidden = standalone;
  $("#requirementExceptionsLabel").textContent = standalone ? "追加需求明确的弱网或兼容场景"
    : "追加需求明确的异常、弱网或兼容场景";
  $("#requirementTemplateDownload").href = "/api/requirements/template?design=" + encodeURIComponent(draft.design);
  $("#loadRequirementSample").hidden = !standalone && requirementWorkspace.active !== "huange";
  renderGenerationHint();
}

async function checkCodexConnection() {
  const workspace = requirementWorkspace;
  const status = await api("/api/requirements/codex");
  if (workspace !== requirementWorkspace) return;
  workspace.codex = status;
  if (state.view === "requirements") renderGenerationHint();
}

function renderGenerationHint() {
  const draft = requirementsDraft;
  const codex = requirementWorkspace.codex;
  const hint = {
    codex: codex ? codex.message + (codex.ready && isAdmin() ? " 当前模型 " + (codex.model || "Codex 默认模型") : "") : "正在检查 Codex 连接…",
    local: draft.design === "standalone"
      ? "按示例填写每条用例的前置条件、设计方法、操作和预期。"
      : "按示例格式整理操作和预期。自由格式 PRD 或截图可使用已配置的模型。",
    ollama: "使用本机 Ollama 处理需求。截图需要支持图像的模型。",
    openai: "提交后会将需求正文、截图和导航资料发送给 OpenAI 生成用例。",
  };
  $("#generationHint").textContent = hint[draft.mode];
  $("#requirementKnowledgeHint").hidden = draft.mode === "local";
  $("#checkCodex").hidden = draft.mode !== "codex";
  $("#configureGenerationCodex").hidden = !isAdmin() || draft.mode !== "codex" || Boolean(codex?.ready);
  $("#requirementFiles").accept = draft.mode === "local" ? ".txt,.md,.docx,.pdf" : ".txt,.md,.docx,.pdf,.png,.jpg,.jpeg,.webp";
}

function bindRequirementFilePicker(input, add, list, error, { getFiles, setFiles, validate }) {
  function render(files) {
    list.hidden = !files.length;
    list.innerHTML = files.length ? `<ul aria-label="已添加的需求附件">
    ${files.map((file, index) => `<li><span>${esc(file.name)}</span>
      <button type="button" class="plain" data-remove-file="${index}" aria-label="移除 ${esc(file.name)}">移除</button></li>`).join("")}
    </ul>${files.length > 1 ? '<button type="button" class="plain" data-clear-files>移除全部</button>' : ""}` : "";
  }

  add.onclick = () => input.click();
  input.onchange = () => {
    const selected = Array.from(input.files);
    input.value = "";
    if (!selected.length) return;
    const files = [...getFiles()];
    for (const entry of selected) {
      if (!files.some((file) => file.name === entry.name && file.size === entry.size && file.lastModified === entry.lastModified)) {
        files.push(entry);
      }
    }
    const message = validate(files);
    showError(error, message);
    if (message) return;
    setFiles(files);
    render(files);
  };
  list.onclick = (event) => {
    const button = event.target.closest("button[data-remove-file], button[data-clear-files]");
    if (!button) return;
    const index = Number(button.dataset.removeFile);
    const files = button.hasAttribute("data-clear-files") ? [] : getFiles().filter((_, position) => position !== index);
    showError(error);
    setFiles(files);
    render(files);
    ($(`[data-remove-file="${Math.min(index, files.length - 1)}"]`, list) || add).focus();
  };
  render(getFiles());
}

function describeRequirementTemplate() {
  const draft = requirementsDraft;
  const template = $("#requirementsTemplateName");
  template.innerHTML = draft.template
    ? `<span>${esc(draft.template.name)}</span><button type="button" class="plain" id="clearRequirementTemplate">移除</button>`
    : "未上传时使用当前方案的内置模板。";
  if (draft.template) $("#clearRequirementTemplate").onclick = () => {
    $("#requirementTemplate").value = "";
    draft.template = null;
    showError($("#requirementFileError"));
    describeRequirementTemplate();
  };
}

function renderRequirementProgress() {
  const draft = requirementsDraft;
  showRequirementSection();
  const running = draft.job?.status === "running";
  $("#generateRequirements").disabled = draft.submitting || running || draft.checking || !draft.jobLoaded;
  $("#generateRequirements").textContent = draft.submitting ? "提交中…" : running ? "生成中…" : "生成用例";
  $("#requirementStatus").textContent = draft.pollError || (draft.submitting ? "正在提交需求资料…"
    : running ? "用例在后台生成，结果返回后会自动显示。"
    : !draft.jobLoaded ? "正在读取生成状态…"
    : draft.job?.status === "completed" ? "生成完成。"
    : "");
  showError($("#requirementError"), draft.error || (draft.job?.status === "failed" ? draft.job.error : ""));
}

function rememberRequirementArchive(draft, archive) {
  if (archive && draft.archives !== null) {
    draft.archives = [archive, ...draft.archives.filter((item) => item.id !== archive.id)]
      .sort((first, second) => second.id.localeCompare(first.id));
  }
}

function showRequirementJob(draft, job) {
  const justCompleted = job?.result && draft.job?.status === "running" && draft.job.id === job.id;
  draft.job = job;
  if (!job?.result) return;
  if (!justCompleted && (job.result.archive || draft.selectedArchive)) return;
  draft.result = job.result;
  draft.selectedArchive = job.result.archive || null;
  draft.archiveRequest = null;
  draft.previewError = "";
  if (justCompleted) draft.generating = false;
  rememberRequirementArchive(draft, draft.selectedArchive);
  if (justCompleted && draft.selectedArchive && !draft.organizer.includes(draft.selectedArchive.id)) {
    draft.organizer.selectFolder(null);
  }
  if (state.view === "requirements" && requirementsDraft === draft) {
    renderRequirementPreview();
    renderRequirementArchives();
  }
}

async function refreshRequirementJob(draft, projectId) {
  const isCurrent = () => state.view === "requirements" && requirementsDraft === draft;
  if (!isCurrent() || draft.checking || draft.submitting) return;
  clearTimeout(draft.pollTimer);
  draft.checking = true;
  renderRequirementProgress();
  try {
    const job = await api("/api/requirements/generation/" + projectId);
    if (job && job.id !== draft.job?.id) draft.error = "";
    draft.jobLoaded = true;
    draft.pollError = "";
    showRequirementJob(draft, job);
  } catch {
    draft.pollError = "暂时无法读取生成状态，正在重新连接…";
  } finally {
    draft.checking = false;
    if (isCurrent()) {
      renderRequirementProgress();
      if (draft.pollError || draft.job?.status === "running") {
        draft.pollTimer = setTimeout(() => refreshRequirementJob(draft, projectId), 2500);
      }
    }
  }
}

function encodeRequirementFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, base64: reader.result.split(",", 2)[1] });
    reader.onerror = () => reject(new Error(`无法读取文件「${file.name}」。`));
    reader.readAsDataURL(file);
  });
}

function requirementUploadError(files, { template, totalLimitMb, fileLimitMb = DEFAULT_UPLOAD_LIMIT_MB } = {}) {
  const filesWithTemplate = template ? [...files, template] : files;
  const megabyte = 1024 * 1024;
  if (files.length > 4) return "最多可添加 4 份需求附件。";
  const empty = filesWithTemplate.find((file) => !file.size);
  if (empty) return `「${empty.name}」是空文件，请选择有内容的文件。`;
  const oversized = files.find((file) => file.size > fileLimitMb * megabyte);
  if (oversized) return `「${oversized.name}」超过单个文件的 ${fileLimitMb} MB 上限。`;
  if (template && template.size > DEFAULT_UPLOAD_LIMIT_MB * megabyte) {
    return `Excel 模板「${template.name}」超过 ${DEFAULT_UPLOAD_LIMIT_MB} MB 上限。`;
  }
  if (totalLimitMb && files.reduce((size, file) => size + file.size, 0) > totalLimitMb * megabyte) {
    return `需求附件合计最多 ${totalLimitMb} MB。`;
  }
  return "";
}

async function submitRequirements(event) {
  event.preventDefault();
  const draft = requirementsDraft;
  if (draft.submitting || draft.checking || draft.job?.status === "running" || !draft.jobLoaded) return;
  draft.error = "";
  showError($("#requirementError"));
  const uploadError = requirementUploadError(draft.files, { template: draft.template, fileLimitMb: REQUIREMENT_FILE_LIMIT_MB });
  if (uploadError) {
    showError($("#requirementError"), uploadError);
    return;
  }
  if (!draft.text.trim() && !draft.files.length) {
    showError($("#requirementError"), "请填写需求正文或添加附件。");
    return;
  }
  const payload = { projectId: requirementWorkspace.active, prefix: draft.prefix, mode: draft.mode, text: draft.text,
    navigation: draft.navigation, exceptions: draft.exceptions, loginRequired: draft.loginRequired, design: draft.design };
  const files = draft.files;
  const template = draft.template;
  const isCurrent = () => state.view === "requirements" && requirementsDraft === draft;
  draft.submitting = true;
  renderRequirementProgress();
  try {
    payload.files = await Promise.all(files.map(encodeRequirementFile));
    if (template) payload.template = await encodeRequirementFile(template);
    showRequirementJob(draft, await api("/api/requirements/generate", "POST", payload));
  } catch (error) {
    draft.error = error.message;
  } finally {
    draft.submitting = false;
    if (isCurrent()) {
      renderRequirementProgress();
      refreshRequirementJob(draft, payload.projectId);
    }
  }
}

function setRequirementPreviewBusy(busy, hasResult) {
  const panel = $("#requirementsPreview");
  panel.setAttribute("aria-busy", String(busy));
  panel.toggleAttribute("inert", busy && hasResult);
}

function requirementPreviewField(name, label, value, limit = 600, required = true) {
  return `<textarea class="requirement-preview-field" name="${name}" aria-label="${label}" rows="1" maxlength="${limit}"${required ? " required" : ""}>${esc(value)}</textarea>`;
}

function renderRequirementCase(item, index, standalone, editing, open) {
  const title = editing ? requirementPreviewField(`feature-${index}`, "功能点", item.feature, 150) : `<strong>${esc(item.feature)}</strong>`;
  const start = editing ? requirementPreviewField(`start-${index}`, standalone ? "前置条件" : "起点", item.start, 150) : esc(item.start);
  const end = editing ? requirementPreviewField(`end-${index}`, standalone ? "结束状态" : "终点", item.end, 150) : esc(item.end);
  const coverage = editing ? requirementPreviewField(`coverage-${index}`, standalone ? "覆盖维度" : "模块", item.coverage, 80) : esc(item.coverage);
  const route = standalone ? `
    ${editing ? `<fieldset class="requirement-case-methods"><legend>设计方法</legend>
      <div>${requirementDesignMethodOptions(item, index)}</div></fieldset>
      <div class="case-route requirement-case-value"><strong>覆盖维度</strong>${coverage}</div>`
      : `<p class="case-route"><strong>设计方法</strong> ${esc(item.designMethods?.join("、"))} · ${coverage}</p>`}
    <div class="case-route requirement-case-value"><strong>前置条件</strong>${start}</div>
    ${editing || item.testData ? `<div class="case-route requirement-case-value"><strong>测试数据</strong>
      ${editing ? requirementPreviewField(`testData-${index}`, "测试数据", item.testData, 600, false) : esc(item.testData)}</div>` : ""}
    <div class="case-route requirement-case-value"><strong>结束状态</strong>${end}</div>` : `
    <div class="case-route requirement-case-path"><span>${start}</span><b aria-label="到达">→</b><span>${end}</span></div>
    ${editing ? `<div class="case-route requirement-case-value"><strong>模块</strong>${coverage}</div>` : ""}`;
  return `<details class="requirement-case" data-case-id="${esc(item.id)}"${open ? " open" : ""}>
    <summary><span class="requirement-case-title"><span class="case-code">${esc(item.id)}</span>${title}</span></summary>
    <div class="requirement-case-body">
      ${route}
      <ol class="requirement-step-list">${item.steps.map((step, position) => {
        const actionLabel = step.kind === "precondition" ? "前置操作" : "操作";
        return `<li${editing ? " data-edit-step" : ""}><div class="requirement-step">
          <div><small>${actionLabel}</small>
            ${editing ? requirementPreviewField(`action-${index}-${position}`, actionLabel, step.action) : esc(step.action)}</div>
          <div><div class="requirement-step-heading"><small>预期结果</small>
            ${editing ? `<button type="button" class="plain danger-text" data-delete-step aria-label="删除第 ${position + 1} 步"${item.steps.length === 1 ? ' disabled title="每条用例至少保留一步"' : ""}>删除步骤</button>` : ""}</div>
            ${editing ? requirementPreviewField(`expected-${index}-${position}`, "预期结果", step.expected) : esc(step.expected)}</div>
        </div></li>`;
      }).join("")}</ol>
    </div>
  </details>`;
}

function renderRequirementPreview(editing = false) {
  const draft = requirementsDraft;
  const result = draft.result;
  const panel = $("#requirementsPreview");
  setRequirementPreviewBusy(Boolean(draft.archiveRequest), Boolean(result));
  const archive = result ? result.archive : draft.archiveRequest ? null : draft.selectedArchive;
  const pending = draft.previewEdits.get(archive?.id);
  editing = Boolean(result && archive && canTest() && (editing || pending));
  const showCaseActions = result && archive && canTest() && !editing;
  const archiveMenu = archive ? `<details class="case-actions-menu">
    <summary>更多操作</summary>
    <div class="actions">
      ${showCaseActions ? '<button type="button" class="plain" data-batch-action="review">审核并入库</button>' : ""}
      ${canTest() && !editing ? '<button type="button" class="plain" data-batch-action="rename">重命名文件</button>' : ""}
      <a class="plain" href="${esc(archive.excel)}">下载原始 Excel</a>
      <a class="plain" href="${esc(archive.json)}">下载原始 JSON</a>
      ${canTest() ? '<button type="button" class="plain" data-batch-action="move">移动批次</button>' : ""}
      ${isAdmin() ? `<button type="button" class="plain danger-text" id="deleteRequirementBatch" data-batch-action="delete"${draft.deletingArchive ? " disabled" : ""}>删除批次</button>` : ""}
    </div>
  </details>` : "";
  panel.onclick = archive ? (event) => {
    const target = event.target.closest("button[data-batch-action]");
    if (!target || draft.archiveRequest) return;
    const menu = target.closest("details");
    menu.open = false;
    $("summary", menu).focus({ preventScroll: true });
    if (target.dataset.batchAction === "review") runSafely(() => openRequirementReview(archive.review));
    if (target.dataset.batchAction === "rename") openRequirementArchiveRename(draft, archive);
    if (target.dataset.batchAction === "move") runSafely(() => draft.organizer.move(archive.id));
    if (target.dataset.batchAction === "delete") runSafely(() => deleteRequirementArchive(draft, archive));
  } : null;
  if (!result) {
    delete panel.dataset.archiveId;
    panel.innerHTML = `<div class="panel-top"><h2>${esc(archive?.title || "用例详情")}</h2>${archiveMenu}</div>
      <div class="preview-placeholder">${draft.archiveRequest ? '<p>正在读取用例…</p>'
        : draft.previewError ? `<p class="error" role="alert">${esc(draft.previewError)}</p><button type="button" class="secondary" id="retryRequirementPreview">重试</button>`
        : "<p>选择归档批次查看步骤和预期结果。</p>"}</div>`;
    const retry = $("#retryRequirementPreview");
    if (retry) retry.onclick = () => runSafely(() => selectRequirementArchive(draft, draft.selectedArchive));
    return;
  }
  const { cases, questions, project } = result;
  const standalone = result.design === "standalone";
  const editRecord = pending ? { ...result, cases: pending.changes.cases, version: pending.changes.baseVersion,
    editVersion: pending.changes.editVersion } : result;
  const archiveId = archive?.id || "";
  const sameBatch = panel.dataset.archiveId === archiveId;
  const expanded = sameBatch ? new Set([...panel.querySelectorAll("details[data-case-id][open]")].map((node) => node.dataset.caseId)) : null;
  panel.dataset.archiveId = archiveId;
  const status = pending ? " · 有未保存的修改" : result.editVersion ? " · 修改已保存" : result.version ? " · 已审核" : "";
  const path = !standalone && cases.length ? `<p class="requirement-path"><strong>串联主线</strong>
    <span data-path-start>${esc(editRecord.cases[0].start)}</span> → <span data-path-end>${esc(editRecord.cases.at(-1).end)}</span></p>` : "";
  const commands = archive ? `<div class="actions">
    ${showCaseActions && !standalone ? `<a class="primary" href="#conversions?${esc(new URLSearchParams({ project: requirementWorkspace.active, archive: archive.id }))}">智能转译</a>` : ""}
    ${showCaseActions ? `<button type="button" class="${standalone ? "primary" : "secondary"}" id="editRequirementPreview">编辑用例</button>` : ""}
    ${editing ? `<button type="submit" class="primary" form="requirementPreviewEdit" id="saveRequirementPreviewEdit">保存修改</button>
      <button type="button" class="secondary" id="cancelRequirementPreviewEdit">取消</button>` : ""}
    ${archiveMenu}
    </div>` : "";
  const cards = cases.length ? `<div class="requirement-cases">${editRecord.cases.map((item, index) =>
    renderRequirementCase(item, index, standalone, editing, expanded ? expanded.has(item.id) : index === 0)).join("")}</div>`
    : empty("本批次未生成用例", "下方保留了该次生成的执行说明。");
  panel.innerHTML = `
    <div class="case-content-heading requirement-detail-heading">
      <div><h2>${esc(result.title || archive?.title || "用例预览")}</h2><p>${esc(project)} · ${REQUIREMENT_DESIGNS[result.design] || REQUIREMENT_DESIGNS.chained} · ${cases.length} 条用例${questions.length ? " · " + questions.length + " 项执行说明" : ""}${status}</p></div>
      ${commands}
      ${editing ? '<p class="error" id="requirementPreviewError" role="alert" hidden></p>' : ""}
    </div>
    ${path}
    ${editing ? `<form id="requirementPreviewEdit">${cards}</form>` : cards}
    ${questions.length ? `<section class="requirement-questions"><h3>执行说明</h3><ul>${questions.map((item) => `<li>${esc(item)}</li>`).join("")}</ul></section>` : ""}`;
  if (!archive || !canTest()) return;
  if (!editing) {
    $("#editRequirementPreview").onclick = () => {
      renderRequirementPreview(true);
      ($("#requirementPreviewEdit details[open] .requirement-preview-field") || $("#requirementPreviewEdit summary"))?.focus({ preventScroll: true });
    };
    return;
  }
  const form = $("#requirementPreviewEdit");
  const cancel = $("#cancelRequirementPreviewEdit");
  const save = $("#saveRequirementPreviewEdit");
  const errorNode = $("#requirementPreviewError");
  const enabledFields = () => [...form.querySelectorAll(":is(input, textarea, button):enabled"), save, cancel];
  if (pending?.saving) {
    for (const field of enabledFields()) field.disabled = true;
    save.textContent = "保存中…";
  }
  showError(errorNode, pending?.error || "");
  cancel.onclick = () => {
    if (draft.previewEdits.has(archive.id) && !confirm("放弃这批用例尚未保存的修改？")) return;
    draft.previewEdits.delete(archive.id);
    renderRequirementPreview();
    $("#editRequirementPreview")?.focus({ preventScroll: true });
  };
  configureRequirementEditor(form, () => {
    const changes = requirementCaseChanges(form, editRecord);
    if (!standalone && cases.length) {
      $("[data-path-start]", panel).textContent = changes.cases[0].start;
      $("[data-path-end]", panel).textContent = changes.cases.at(-1).end;
    }
    if (changes.baseVersion === (result.version || "") && changes.editVersion === (result.editVersion || "")
        && JSON.stringify(changes.cases) === JSON.stringify(result.cases)) {
      draft.previewEdits.delete(archive.id);
    } else {
      draft.previewEdits.set(archive.id, { changes });
    }
  });
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (draft.previewEdits.get(archive.id)?.saving) return;
    const changes = requirementCaseChanges(form, editRecord);
    const pendingSave = { changes, saving: true };
    draft.previewEdits.set(archive.id, pendingSave);
    const enabled = enabledFields();
    for (const field of enabled) field.disabled = true;
    save.textContent = "保存中…";
    showError(errorNode);
    try {
      const url = archive.review.replace("/requirements/review/", "/requirements/preview/");
      const saved = await api(url, "POST", changes);
      draft.previewEdits.delete(archive.id);
      if (draft.selectedArchive?.id === archive.id) {
        draft.archiveRequest = null;
        draft.result = { ...saved, archive };
        draft.previewError = "";
        if (state.view === "requirements" && requirementsDraft === draft) {
          renderRequirementPreview();
          $("#editRequirementPreview")?.focus({ preventScroll: true });
        }
      }
      toast("用例修改已保存。");
    } catch (error) {
      pendingSave.error = error.message;
      pendingSave.saving = false;
      showError(errorNode, error.message);
      if (!form.isConnected && state.view === "requirements" && requirementsDraft === draft
          && draft.result?.archive?.id === archive.id && !draft.archiveRequest) renderRequirementPreview();
    } finally {
      for (const field of enabled) field.disabled = false;
      save.textContent = "保存修改";
    }
  };
}
