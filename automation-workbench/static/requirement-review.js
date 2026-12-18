"use strict";

const requirementReviewLimit = 20_000;
const requirementReviewFileMegabytes = 30;
const requirementReviewTotalMegabytes = 32;
const requirementReviewFileLimit = requirementReviewFileMegabytes * 1024 * 1024;
const requirementReviewTotalLimit = requirementReviewTotalMegabytes * 1024 * 1024;
const requirementReviewMaxFiles = 4;
const requirementReviewDrafts = new Map();
const requirementReviewFileDrafts = new Map();
let requirementReviewUser;
let requirementReviewProject;

const requirementReviewSeverities = {
  high: { label: "高", tone: "failed" },
  medium: { label: "中", tone: "queued" },
  low: { label: "低", tone: "" },
};

function renderRequirementReview(requestedProject) {
  if (!canTest()) return;
  if (requirementReviewUser !== state.userId) {
    requirementReviewDrafts.clear();
    requirementReviewFileDrafts.clear();
    requirementReviewProject = undefined;
    requirementReviewUser = state.userId;
  }
  const user = state.userId;
  page.innerHTML = head("需求评审", "系统梳理业务规则、流程完整性与验收标准，提前识别需求风险。") + `
    <div class="requirement-review-layout">
      <section class="panel requirement-review-source" aria-labelledby="requirementReviewSource">
        <div class="panel-top requirement-review-heading"><h2 id="requirementReviewSource">提交需求</h2></div>
        <form class="requirement-review-form">
          <label>项目
            <select name="project" required disabled><option value="">正在读取项目…</option></select>
          </label>
          <small class="muted" data-review-references hidden>评审会参考当前项目的<a data-review-navigation>功能导航</a>和<a data-review-knowledge>需求知识库</a>。</small>
          <div class="requirement-review-materials">
            <div class="requirement-review-editor-tools">
              <label for="requirementReviewText">需求资料</label>
              <button type="button" class="secondary" data-review-import disabled>添加附件</button>
              <input type="file" accept=".pdf,application/pdf,.txt,.md,.markdown" multiple hidden data-review-file>
            </div>
            <ul class="requirement-review-files" data-review-files aria-label="已添加的需求附件" hidden></ul>
            <textarea id="requirementReviewText" name="source" rows="5" maxlength="${requirementReviewLimit}"
              aria-describedby="requirementReviewCount" disabled
              placeholder="粘贴需求正文，或添加附件。"></textarea>
            <div class="requirement-review-input-meta">
              <details class="requirement-review-limits">
                <summary>附件格式与限制</summary>
                <small>支持 PDF、TXT 和 Markdown。最多 4 份，合计 ${requirementReviewTotalMegabytes} MB。每份 PDF 最多 ${requirementReviewFileMegabytes} MB、50 页。每份文本最多 20,000 字符。</small>
              </details>
              <small id="requirementReviewCount" hidden></small>
            </div>
          </div>
          <p class="error" data-review-error role="alert" hidden></p>
          <div class="requirement-review-submit">
            <button type="submit" class="primary" disabled>开始评审</button>
          </div>
        </form>
      </section>
      <section class="panel requirement-review-results" aria-labelledby="requirementReviewResult">
        <div class="panel-top requirement-review-heading">
          <h2 id="requirementReviewResult">评审结果</h2>
          <button type="button" class="secondary" data-review-refresh hidden>刷新结果</button>
        </div>
        <p class="requirement-review-status muted" data-review-status role="status"></p>
        <p class="requirement-review-status muted" data-review-previous hidden>上一次成功评审</p>
        <div class="requirement-review-result" data-review-result hidden></div>
      </section>
    </div>`;

  const form = $(".requirement-review-form", page);
  const project = form.elements.project;
  const source = form.elements.source;
  const submit = $("button[type=submit]", form);
  const importButton = $("[data-review-import]", form);
  const file = $("[data-review-file]", form);
  const fileList = $("[data-review-files]", form);
  const count = $("#requirementReviewCount", form);
  const error = $("[data-review-error]", form);
  const status = $("[data-review-status]", page);
  const previous = $("[data-review-previous]", page);
  const refresh = $("[data-review-refresh]", page);
  const output = $("[data-review-result]", page);
  const current = () => form.isConnected && user === state.userId;
  const endpoint = (id) => "/api/requirement-reviews/" + encodeURIComponent(id);
  let generation = 0;
  let submission = false;
  let loading = true;
  let attachments = [];
  let pollTimer;
  let job;
  let renderedResult = "";

  function showError(message = "") {
    error.textContent = message;
    error.hidden = !message;
  }

  function updateFields() {
    const locked = submission || !project.value;
    project.disabled = locked;
    source.disabled = locked;
    importButton.disabled = locked;
    for (const button of fileList.querySelectorAll("[data-review-remove]")) button.disabled = locked;
    const running = job?.status === "running";
    submit.disabled = locked || loading || running || (!attachments.length && !source.value.trim());
    submit.textContent = submission ? "正在提交…" : running ? "评审中…" : "开始评审";
    count.hidden = !source.value.length;
    count.textContent = `${source.value.length.toLocaleString("zh-CN")} / 20,000 字符`;
  }

  function renderFiles() {
    fileList.hidden = !attachments.length;
    fileList.innerHTML = attachments.map((entry, index) => {
      const size = entry.size < 1024 * 1024
        ? `${Math.ceil(entry.size / 1024)} KB`
        : `${(entry.size / (1024 * 1024)).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} MB`;
      return `<li class="requirement-review-pdf">
        <div class="requirement-review-pdf-details"><strong title="${esc(entry.name)}">${esc(entry.name)}</strong><small class="muted">${size}</small></div>
        <div class="actions">
          ${/\.pdf$/i.test(entry.name) ? `<button type="button" class="plain" data-review-open="${index}" aria-label="打开 ${esc(entry.name)}">打开</button>` : ""}
          <button type="button" class="plain" data-review-remove="${index}" aria-label="移除 ${esc(entry.name)}">移除</button>
        </div>
      </li>`;
    }).join("");
    updateFields();
  }

  function showJob() {
    const completed = job?.status === "completed";
    const result = completed ? job.result : job?.previousResult;
    const resultContent = result ? JSON.stringify(result) : "";
    if (renderedResult !== resultContent) {
      if (result) renderRequirementReviewResult(output, result);
      else output.replaceChildren();
      renderedResult = resultContent;
    }
    output.hidden = !result;
    previous.hidden = completed || !result;
    status.hidden = completed;
    status.classList.toggle("error", job?.status === "failed");
    if (job?.status === "failed") {
      status.textContent = job.error || "评审失败，请重新提交。";
    } else if (job?.status === "running") {
      status.textContent = "正在评审需求…";
    } else if (!completed) {
      status.textContent = "提交需求后，评审结果会显示在这里。";
    }
    updateFields();
  }

  async function loadJob() {
    clearTimeout(pollTimer);
    const request = ++generation;
    loading = true;
    refresh.disabled = true;
    updateFields();
    try {
      const latest = await api(endpoint(project.value));
      if (!current() || request !== generation) return;
      job = latest;
      refresh.hidden = true;
      showJob();
    } catch (problem) {
      if (!current() || request !== generation) return;
      status.hidden = false;
      status.classList.add("error");
      status.textContent = problem.message || "评审结果读取失败。";
      refresh.hidden = false;
    } finally {
      if (current() && request === generation) {
        loading = false;
        refresh.disabled = false;
        updateFields();
        if (job?.status === "running") pollTimer = setTimeout(() => { if (current()) loadJob(); }, 1800);
      }
    }
  }

  function selectProject() {
    requirementReviewProject = project.value;
    $("[data-review-references]", form).hidden = !project.value;
    $("[data-review-navigation]", form).href = "#project-navigation?project=" + encodeURIComponent(project.value);
    $("[data-review-knowledge]", form).href = projectKnowledgeHref(project.value);
    file.value = "";
    job = null;
    source.value = requirementReviewDrafts.get(project.value) || "";
    attachments = requirementReviewFileDrafts.get(project.value) || [];
    renderFiles();
    showError();
    refresh.hidden = true;
    status.hidden = false;
    status.classList.remove("error");
    status.textContent = "正在读取评审结果…";
    previous.hidden = true;
    output.hidden = true;
    output.replaceChildren();
    renderedResult = "";
    loadJob();
  }

  project.onchange = selectProject;
  source.oninput = () => {
    requirementReviewDrafts.set(project.value, source.value);
    updateFields();
  };
  importButton.onclick = () => file.click();
  fileList.onclick = (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.reviewOpen !== undefined) {
      const pdf = attachments[Number(button.dataset.reviewOpen)];
      const url = URL.createObjectURL(pdf.slice(0, pdf.size, "application/pdf"));
      window.open(url, "_blank", "noopener,noreferrer");
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } else if (button.dataset.reviewRemove !== undefined) {
      const index = Number(button.dataset.reviewRemove);
      attachments = attachments.filter((_, position) => position !== index);
      requirementReviewFileDrafts.set(project.value, attachments);
      showError();
      renderFiles();
      ($(`[data-review-remove="${Math.min(index, attachments.length - 1)}"]`, fileList) || importButton).focus();
    }
  };
  file.onchange = () => {
    const selected = [...file.files];
    file.value = "";
    if (!selected.length || submission || !project.value) return;
    showError();
    const next = [...attachments];
    for (const entry of selected) {
      if (!/\.(?:pdf|txt|md|markdown)$/i.test(entry.name)) return showError(`「${entry.name}」格式不受支持。`);
      if (!entry.size || entry.size > requirementReviewFileLimit) {
        return showError(`「${entry.name}」须为非空文件且不超过 ${requirementReviewFileMegabytes} MB。`);
      }
      if (!/\.pdf$/i.test(entry.name) && entry.size > requirementReviewLimit * 4 + 3) {
        return showError(`「${entry.name}」最多 20,000 个字符。`);
      }
      if (!next.some((item) => item.name === entry.name && item.size === entry.size && item.lastModified === entry.lastModified)) next.push(entry);
    }
    if (next.length > requirementReviewMaxFiles) return showError("最多可导入 4 份附件，请移除后再添加。");
    if (next.reduce((sum, item) => sum + item.size, 0) > requirementReviewTotalLimit) {
      return showError(`附件合计不得超过 ${requirementReviewTotalMegabytes} MB。`);
    }
    attachments = next;
    requirementReviewFileDrafts.set(project.value, attachments);
    renderFiles();
  };
  refresh.onclick = loadJob;

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const text = source.value.trim();
    const request = ++generation;
    clearTimeout(pollTimer);
    submission = true;
    showError();
    updateFields();
    try {
      const files = await Promise.all(attachments.map(encodeRequirementFile));
      if (!current() || request !== generation) return;
      const path = endpoint(project.value);
      const started = files.length ? await api(path + "/materials", "POST", { source: text, files })
        : await api(path, "POST", { source: text });
      if (!current() || request !== generation) return;
      job = started;
      refresh.hidden = true;
      showJob();
      if (job?.status === "running") pollTimer = setTimeout(() => { if (current()) loadJob(); }, 1200);
    } catch (problem) {
      if (current() && request === generation) {
        showError(problem.message || "提交评审失败，请重试。");
        if (problem.status === 409) loadJob();
      }
    } finally {
      if (current()) {
        submission = false;
        updateFields();
      }
    }
  };

  status.textContent = "正在读取项目…";
  updateFields();
  api("/api/requirements/options").then(({ projects }) => {
    if (!current()) return;
    project.replaceChildren(...projects.map((item) => new Option(item.name, item.id)));
    project.value = [requestedProject, requirementReviewProject, projects[0]?.id]
      .find((id) => projects.some((item) => item.id === id)) || "";
    if (project.value) selectProject();
    else status.textContent = "请先在项目大厅创建项目。";
  }).catch((problem) => {
    if (!current()) return;
    status.classList.add("error");
    status.textContent = problem.message || "项目读取失败，请刷新页面重试。";
  });
}

function renderRequirementReviewResult(container, result) {
  const issues = Array.isArray(result?.issues) ? result.issues : [];
  const questions = Array.isArray(result?.questions) ? result.questions : [];
  const pageCount = result?.pageCount;
  const fileCount = result?.fileCount;
  const summary = esc(result?.summary || "评审已完成。");
  const coverage = fileCount > 0 ? `已评审 ${fileCount} 份附件${pageCount ? ` · PDF 共 ${pageCount} 页` : ""}`
    : pageCount > 0 ? `PDF 已评审 ${pageCount} 页` : "";
  container.innerHTML = `
    ${coverage ? `<small>${coverage}</small>` : ""}
    ${result?.summary?.length > 150 ? `<details class="requirement-review-summary">
      <summary><strong>评审摘要</strong><span class="requirement-review-summary-preview" aria-hidden="true">${summary}</span></summary>
      <p>${summary}</p>
    </details>` : `<p class="requirement-review-summary">${summary}</p>`}
    ${issues.length ? `<div class="requirement-review-issue-controls">
      <div class="requirement-review-counts" role="group" aria-label="按优先级筛选问题">
        <button type="button" class="status" data-review-issue-filter="all" aria-pressed="true">全部 ${issues.length}</button>
        ${Object.entries(requirementReviewSeverities).map(([severity, { label, tone }]) =>
          `<button type="button" class="status ${tone}" data-review-issue-filter="${severity}" aria-pressed="false">${label}优先级 ${issues.filter((item) => item.severity === severity).length}</button>`).join("")}
      </div>
      ${issues.length > 1 ? '<button type="button" class="plain" data-review-toggle-issues>展开全部</button>' : ""}
    </div>
    <div class="requirement-review-issues">
      ${issues.map((issue) => {
        const severity = Object.hasOwn(requirementReviewSeverities, issue.severity)
          ? requirementReviewSeverities[issue.severity] : null;
        const pages = Array.isArray(issue.pages) ? issue.pages.filter((page) => Number.isInteger(page) && page > 0) : [];
        const sources = Array.isArray(issue.sources) ? issue.sources : [];
        const sourceNames = sources.map(({ name, page }) => `${esc(name)}${page ? ` · 第 ${esc(page)} 页` : ""}`);
        return `<details class="requirement-review-issue" data-severity="${severity ? issue.severity : ""}">
          <summary>
            <span class="requirement-review-issue-label">
              <strong>${esc(issue.title)}</strong>
              <span class="requirement-review-tags">
                ${severity ? `<span class="status ${severity.tone}">${severity.label}优先级</span>` : ""}
                ${issue.category ? `<span class="muted">${esc(issue.category)}</span>` : ""}
                ${pages.length ? `<span class="muted">第 ${pages.join("、")} 页</span>` : ""}
                ${sourceNames.length ? `<span class="muted">${sourceNames[0]}${sourceNames.length > 1 ? ` 等 ${sourceNames.length} 处` : ""}</span>` : ""}
              </span>
            </span>
          </summary>
          <div class="requirement-review-issue-body">
            ${sourceNames.length > 1 ? `<small>来源 ${sourceNames.join("；")}</small>` : ""}
            ${issue.evidence ? `<blockquote><span>原文摘录</span><p>${esc(issue.evidence)}</p></blockquote>` : ""}
            <dl class="requirement-review-findings">
              ${issue.impact ? `<div><dt>影响</dt><dd>${esc(issue.impact)}</dd></div>` : ""}
              ${issue.suggestion ? `<div><dt>修改建议</dt><dd>${esc(issue.suggestion)}</dd></div>` : ""}
            </dl>
          </div>
        </details>`;
      }).join("")}
    </div>
    <p class="muted" data-review-filter-empty hidden>当前优先级暂无问题。</p>` : `<p class="muted">未发现明确的需求缺陷。</p>`}
    ${questions.length ? `<div class="requirement-review-questions">
      <h3>待确认问题</h3>
      <ul>${questions.map((question) => `<li>${esc(question)}</li>`).join("")}</ul>
    </div>` : ""}`;

  if (!issues.length) return;
  const filters = container.querySelectorAll("[data-review-issue-filter]");
  const cards = [...container.querySelectorAll(".requirement-review-issue")];
  const empty = $("[data-review-filter-empty]", container);
  const toggleAll = $("[data-review-toggle-issues]", container);
  let visibleCards = cards;

  function updateToggle() {
    if (!toggleAll) return;
    toggleAll.hidden = visibleCards.length < 2;
    toggleAll.textContent = visibleCards.some((card) => card.open) ? "收起全部" : "展开全部";
  }

  for (const filter of filters) {
    filter.onclick = () => {
      const severity = filter.dataset.reviewIssueFilter;
      for (const button of filters) button.setAttribute("aria-pressed", String(button === filter));
      for (const card of cards) card.hidden = severity !== "all" && card.dataset.severity !== severity;
      visibleCards = cards.filter((card) => !card.hidden);
      empty.hidden = visibleCards.length > 0;
      updateToggle();
    };
  }

  if (toggleAll) {
    toggleAll.onclick = () => {
      const open = !visibleCards.some((card) => card.open);
      for (const card of visibleCards) card.open = open;
      updateToggle();
    };
    for (const card of cards) card.addEventListener("toggle", updateToggle);
  }
}
