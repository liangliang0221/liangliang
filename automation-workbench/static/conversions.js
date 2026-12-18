"use strict";

function renderConversions(requested) {
  page.innerHTML = head("智能转译", "将已审阅的手工用例转化为可执行的 Appium 自动化方案。") + `
    <div class="conversion-layout">
      <section class="panel conversion-settings">
        <div class="panel-top"><h2>选择文档和手机</h2></div>
        <div class="smart-body">
          <label>项目<select id="conversionProject" disabled></select></label>
          <small class="muted" id="conversionReferences" hidden>采集会参考当前项目的<a id="conversionNavigationLink">功能导航</a>和<a id="conversionKnowledgeLink">需求知识库</a>。</small>
          <details class="conversion-folders" id="conversionFolders" hidden>
            <summary>按文件夹筛选 <span id="conversionFolderSummary">全部</span></summary>
            <fieldset id="conversionFolderOptions" aria-label="筛选用例中心文件夹" disabled></fieldset>
          </details>
          <label>用例文档<select id="conversionArchive" disabled></select></label>
          <p id="conversionEmpty" class="muted" hidden>该项目暂无用例归档。<a id="conversionGenerateLink" href="#requirements">生成手工用例</a></p>
          <p id="conversionFolderEmpty" class="muted" role="status" hidden>所选文件夹没有可转译的用例文档。</p>
          <p id="conversionArchiveStatus" class="muted" role="status" hidden></p>
          <label>Android 手机<select id="conversionDevice" disabled></select></label>
          <p id="conversionDeviceStatus" class="muted" role="status"></p>
          <div class="actions">
            <button type="button" class="primary" id="convertArchive" disabled>自动采集并转换</button>
            <button type="button" class="plain" id="conversionRefresh" disabled>刷新设备</button>
            <button type="button" class="plain" id="refreshConversionArchive" disabled>刷新用例</button>
          </div>
          <p id="conversionError" class="error" role="alert" hidden></p>
          <details class="conversion-folders" id="conversionOriginalDisclosure" hidden>
            <summary>查看源用例 <span id="conversionOriginalCount"></span></summary>
            <div id="conversionOriginal" class="conversion-disclosure-body"></div>
          </details>
        </div>
      </section>
      <section class="panel" id="conversionProgressPanel">
        <div class="panel-top"><h2>进度与结果</h2></div>
        <div class="smart-body">
          <p id="conversionIdle" class="muted" hidden>正在启动采集…</p>
          <p id="conversionPollError" class="error" role="status" hidden></p>
          <div id="conversionProgress" class="conversion-progress" aria-live="polite" hidden></div>
          <label id="conversionRecords" hidden>历史转换结果<select id="conversionFiles" disabled></select></label>
          <div class="conversion-result-summary">
            <p id="conversionStatus" class="muted" role="status">选择用例文档后，这里会显示转换结果。</p>
            <p id="conversionProblem" class="muted" hidden></p>
            <div class="actions" id="conversionActions" hidden>
              <button type="button" class="primary" id="conversionRun" hidden>执行用例</button>
              <a class="secondary" id="conversionEdit">编辑 YAML</a>
            </div>
          </div>
          <details class="conversion-folders" id="conversionYaml" hidden>
            <summary>查看原始 YAML</summary>
            <div class="conversion-disclosure-body">
              <code id="conversionPath" class="smart-source"></code>
              <pre id="conversionPreview" class="source-editor conversion-preview" tabindex="0" aria-label="YAML 文件内容"></pre>
              <div class="actions"><button type="button" class="secondary" id="conversionCopy">复制 YAML</button></div>
            </div>
          </details>
        </div>
      </section>
    </div>`;

  const project = $("#conversionProject");
  const folderPicker = $("#conversionFolders");
  const folderOptions = $("#conversionFolderOptions");
  const archiveSelect = $("#conversionArchive");
  const phone = $("#conversionDevice");
  const files = $("#conversionFiles");
  const generate = $("#convertArchive");
  const refresh = $("#conversionRefresh");
  const refreshArchive = $("#refreshConversionArchive");
  const archiveStatus = $("#conversionArchiveStatus");
  const errorNode = $("#conversionError");
  const pollError = $("#conversionPollError");
  const status = $("#conversionStatus");
  const problem = $("#conversionProblem");
  const progress = $("#conversionProgress");
  const idle = $("#conversionIdle");
  const original = $("#conversionOriginal");
  const originalDisclosure = $("#conversionOriginalDisclosure");
  const originalCount = $("#conversionOriginalCount");
  const yamlDisclosure = $("#conversionYaml");
  const preview = $("#conversionPreview");
  const outputPath = $("#conversionPath");
  const actions = $("#conversionActions");
  const edit = $("#conversionEdit");
  const run = $("#conversionRun");
  let records = { archives: [], yaml: [] };
  let folderByArchive = new Map();
  const selectedFolders = new Set();
  let documentSource = null;
  let loadedProject = "";
  let connected = [];
  let busy = false;
  let starting = false;
  let job = null;
  let timer;
  const selected = () => records.archives.find((item) => item.id === archiveSelect.value);
  const current = () => project.isConnected && state.user;
  const active = () => job?.status === "running";

  function updateControls() {
    const locked = busy || active();
    const online = connected.some((item) => item.serial === phone.value && item.status === "device");
    project.disabled = locked || !project.options.length;
    folderOptions.disabled = locked;
    archiveSelect.disabled = locked || archiveSelect.options.length <= 1;
    phone.disabled = locked || !connected.length;
    generate.disabled = locked || !documentSource?.cases.length || !online;
    generate.textContent = starting ? "正在启动转换…" : "自动采集并转换";
    refresh.disabled = locked;
    refreshArchive.disabled = locked;
    files.disabled = busy || !files.options.length;
    run.disabled = locked;
    idle.hidden = !starting || Boolean(job);
    for (const button of progress.querySelectorAll("button")) button.disabled = busy || Boolean(job?.status === "running" && job.message);
  }

  async function work(operation) {
    if (busy) return;
    busy = true;
    showError(errorNode);
    updateControls();
    try {
      await operation();
    } catch (error) {
      if (current()) showError(errorNode, error.message);
    } finally {
      busy = false;
      if (current()) {
        updateControls();
        schedule();
      }
    }
  }

  async function loadDevices(preferred) {
    connected = [];
    phone.replaceChildren();
    const devices = await api("/api/devices");
    if (!current()) return;
    connected = devices;
    const labels = { device: "已连接", offline: "离线", unauthorized: "待授权", recovery: "恢复模式" };
    phone.replaceChildren(...connected.map((item) => new Option(
      [item.model, item.serial, labels[item.status]].filter(Boolean).join(" · "), item.serial)));
    if (connected.some((item) => item.serial === preferred && item.status === "device")) phone.value = preferred;
    else phone.value = (connected.find((item) => item.status === "device") || connected[0])?.serial || "";
    describeDevice();
  }

  function describeDevice() {
    $("#conversionDeviceStatus").textContent = connected.some((item) => item.serial === phone.value && item.status === "device")
      ? "采集期间请保持手机解锁。"
      : "请确认手机已连接，并允许 USB 调试。";
    updateControls();
  }

  function showFile(data) {
    const file = data?.file;
    yamlDisclosure.hidden = actions.hidden = !file;
    outputPath.textContent = file ? "KM_PytestAuto/" + file.source : "";
    preview.textContent = data?.yaml || "";
    problem.textContent = file?.draft ? file.problem || "" : "";
    problem.hidden = !problem.textContent;
    if (!file) {
      yamlDisclosure.open = false;
      status.textContent = selected() ? "这份文档暂无转换结果，点击「自动采集并转换」开始。" : "选择用例文档后，这里会显示转换结果。";
      return;
    }
    edit.href = "#smart?file=" + encodeURIComponent(file.id);
    const pendingCount = file.draft ? smartPendingLocations(preview.textContent).length : 0;
    edit.className = file.draft ? "primary" : "secondary";
    edit.textContent = file.draft ? (pendingCount ? "补全步骤" : "编辑草稿") : "编辑 YAML";
    run.hidden = file.draft;
    run.onclick = () => runSafely(async () => {
      await loadLibrary();
      await openBatch([file.id]);
    });
    status.textContent = file.draft
      ? pendingCount ? `草稿 · ${pendingCount} 处待补全` : "转换草稿"
      : `可执行 · ${file.stepCount} 个 YAML 步骤`;
  }

  async function loadFile() {
    showFile(null);
    if (!files.value) return;
    status.textContent = "正在读取 YAML…";
    const data = await api("/api/yaml-files/" + files.value);
    if (current()) showFile(data);
  }

  function linkedFiles(preferred) {
    const source = selected();
    const linked = source ? records.yaml.filter((file) => file.origin.archiveId === source.id) : [];
    files.replaceChildren(...linked.map((item) => new Option(
      (item.conversionMode === "device" ? "真机采集" : "历史转换")
        + (item.draft ? " · 草稿" : "") + " · " + item.source.split("/").pop(), item.id)));
    files.value = linked.some((item) => item.id === preferred) ? preferred : linked[0]?.id || "";
    $("#conversionRecords").hidden = linked.length < 2;
  }

  function renderArchive() {
    const source = documentSource;
    const expanded = new Set(Array.from(original.querySelectorAll("details[open]"), (item) => item.dataset.caseId));
    originalDisclosure.hidden = !source;
    if (!source) originalDisclosure.open = false;
    originalCount.textContent = source ? `${source.cases.length} 条` : "";
    original.innerHTML = source ? `
      ${source.cases.length ? `<p class="muted">${esc(source.cases[0].start)} → ${esc(source.cases.at(-1).end)}</p>`
        : '<p class="muted">这份文档暂无可转换的用例。</p>'}
      <div class="conversion-steps">${source.cases.map((item) => `
        <details class="requirement-case" data-case-id="${esc(item.id)}" ${expanded.has(item.id) ? "open" : ""}><summary><span class="case-code">${esc(item.id)}</span><strong>${esc(item.feature)}</strong></summary>
          <div class="requirement-case-body"><ol>${item.steps.map((step) =>
            `<li>${esc(step.action)}<small>预期 · ${esc(step.expected)}</small></li>`).join("")}</ol></div>
        </details>`).join("")}</div>` : "";
  }

  function clearStaleJob() {
    const source = documentSource;
    if (job && !active() && (job.archiveId !== source?.id || job.sourceRevision !== source?.revision)) {
      job = null;
      showJob();
    }
  }

  function showArchiveStatus(message = "") {
    archiveStatus.textContent = message;
    archiveStatus.hidden = !message;
  }

  async function selectArchive(preferred) {
    documentSource = null;
    renderArchive();
    linkedFiles(preferred);
    const results = await Promise.allSettled([syncSelectedArchive(), loadFile()]);
    if (current()) clearStaleJob();
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  async function syncSelectedArchive() {
    const archive = selected();
    if (!archive) return null;
    const url = `/api/conversions/${project.value}/${archive.id}`;
    let latest;
    try {
      latest = await api(url, "GET", undefined, AbortSignal.timeout(5000));
    } catch (error) {
      if (current() && selected() === archive && error.status === 404) {
        documentSource = null;
        renderArchive();
        clearStaleJob();
      }
      throw error;
    }
    if (!current() || selected() !== archive) return null;
    const updated = documentSource && latest.revision !== documentSource.revision;
    documentSource = latest;
    archiveSelect.selectedOptions[0].textContent = `${archive.title || latest.title} · ${latest.cases.length} 条`;
    if (updated) {
      clearStaleJob();
      showArchiveStatus("已同步用例中心最新保存的文档。");
    }
    renderArchive();
    return latest;
  }

  function renderArchiveOptions(preferred = "", selectFirst = false) {
    const archives = records.archives.filter((item) =>
      !selectedFolders.size || selectedFolders.has(folderByArchive.get(item.id) || ""));
    archiveSelect.replaceChildren(
      new Option("请选择用例文档", ""),
      ...archives.map((item) => {
        const title = item.title || item.id;
        const count = item.id === documentSource?.id ? ` · ${documentSource.cases.length} 条` : "";
        return new Option(title + count, item.id);
      }),
    );
    archiveSelect.value = archives.some((item) => item.id === preferred) ? preferred
      : selectFirst ? archives[0]?.id || "" : "";
    $("#conversionFolderSummary").textContent = selectedFolders.size ? `已选 ${selectedFolders.size} 个` : "全部";
    $("#conversionFolderEmpty").hidden = !selectedFolders.size || Boolean(archives.length);
  }

  async function loadProject(archiveId, outputId) {
    const id = project.value;
    $("#conversionReferences").hidden = !id;
    $("#conversionNavigationLink").href = "#project-navigation?project=" + encodeURIComponent(id);
    $("#conversionKnowledgeLink").href = projectKnowledgeHref(id);
    const switchingProject = id !== loadedProject;
    if (switchingProject) {
      loadedProject = "";
      records = { archives: [], yaml: [] };
      selectedFolders.clear();
      folderByArchive.clear();
      folderOptions.replaceChildren();
      folderPicker.open = false;
      folderPicker.hidden = true;
      $("#conversionRecords").hidden = true;
      documentSource = null;
      archiveSelect.replaceChildren();
      files.replaceChildren();
      $("#conversionEmpty").hidden = true;
      $("#conversionFolderEmpty").hidden = true;
      renderArchive();
      showFile(null);
    }
    const [archives, outputs, organization] = await Promise.all([
      api("/api/requirements/archives/" + encodeURIComponent(id)),
      api("/api/conversions?" + new URLSearchParams({ projectId: id, filesOnly: "1" })),
      api("/api/archive-organizer/manual/" + encodeURIComponent(id)),
    ]);
    if (!current()) return;
    loadedProject = id;
    records = { archives, yaml: outputs.yaml };
    $("#conversionGenerateLink").href = "#requirements?project=" + encodeURIComponent(id);
    const folderIds = new Set(organization.folders.map((item) => item.id));
    folderByArchive = new Map(organization.items
      .filter((item) => item.name === null && folderIds.has(item.folder))
      .map((item) => [item.id, item.folder]));
    const counts = new Map();
    for (const archive of archives) {
      const folderId = folderByArchive.get(archive.id) || "";
      counts.set(folderId, (counts.get(folderId) || 0) + 1);
    }
    const folders = [...organization.folders, ...(counts.has("") ? [{ id: "", name: "未归档" }] : [])];
    const availableFolders = new Set(folders.map((item) => item.id));
    for (const folderId of selectedFolders) {
      if (!availableFolders.has(folderId)) selectedFolders.delete(folderId);
    }
    folderOptions.innerHTML = folders.map((item) => `
      <label class="check"><input type="checkbox" value="${esc(item.id)}" ${selectedFolders.has(item.id) ? "checked" : ""}>
        <span>${esc(item.name)}</span><small>${counts.get(item.id) || 0} 份</small></label>`).join("");
    folderPicker.hidden = !folders.length;
    renderArchiveOptions(archiveId, switchingProject);
    $("#conversionEmpty").hidden = Boolean(archives.length);
    await selectArchive(outputId);
  }

  function showJob() {
    progress.hidden = !job;
    idle.hidden = !starting || Boolean(job);
    if (!job) {
      progress.replaceChildren();
      return;
    }
    const navigationOpen = progress.querySelector(".conversion-navigation")?.open;
    const labels = { running: job.activity || "正在采集",
      completed: job.file?.draft ? (job.capturedCount ? "已生成转换草稿" : "未采集到可转换的步骤") : "转换完成",
      failed: "转换失败", cancelled: "已取消" };
    progress.innerHTML = `<strong>${esc(labels[job.status])}</strong>
      ${job.total && active() ? `<progress max="${job.total}" value="${job.position}" aria-label="转换进度"></progress>
        <span class="muted">步骤 ${job.position} / ${job.total}</span>` : ""}
      ${job.total && (active() || ["completed", "failed"].includes(job.status)) ? `<div class="conversion-metrics">
        <span><strong>${job.capturedCount || 0}</strong> 已转换</span>
        ${job.directCount ? `<span><strong>${job.directCount}</strong> 真机直接匹配</span>` : ""}
        ${job.reusedCount ? `<span><strong>${job.reusedCount}</strong> 已回放</span>` : ""}
        <span><strong>${job.pendingCount || 0}</strong> 待补全</span></div>` : ""}
      ${job.path && (active() || job.status === "failed") ? `<p class="conversion-current-step">${esc(job.path)}</p>` : ""}
      ${job.message ? `<p class="${job.status === "failed" ? "error" : "muted"}">${esc(job.message)}</p>` : ""}
      ${job.navigationMessage ? `<p class="muted">${esc(job.navigationMessage)}</p>` : ""}
      ${job.model || (active() && job.navigationFile) ? `<details class="conversion-navigation" ${navigationOpen ? "open" : ""}>
        <summary>采集详情</summary>
        ${job.model ? `<p class="muted">模型 ${esc(job.model)}${job.reasoningEffort ? ` · 推理 ${esc(job.reasoningEffort)}` : ""}${job.modelCalls ? ` · ${job.modelCalls} 次请求` : ""}</p>` : ""}
        ${job.modelNote ? `<p class="muted">${esc(job.modelNote)}</p>` : ""}
        ${job.visualCalls ? `<p class="muted">已结合页面截图识别 ${job.visualCalls} 次</p>` : ""}
        ${job.decisionEvidence ? `<p class="muted">识别依据 ${esc(job.decisionEvidence)}</p>` : ""}
        ${active() && job.navigationFile ? `${job.navigation?.length ? `<ul>${job.navigation.map((item) => `<li>
          <strong>${esc(item.feature)}</strong>
          ${item.path ? `<p>${esc(item.path)}</p>` : ""}
          ${item.note ? `<small>${esc(item.note)}</small>` : ""}
        </li>`).join("")}</ul>` : '<p class="muted">当前步骤没有匹配的路径。</p>'}
          <a class="plain" href="#project-navigation?project=${encodeURIComponent(job.projectId)}" target="_blank" rel="noopener">${esc(job.navigationFile)} ↗</a>` : ""}
      </details>` : ""}
      ${active() && !job.saving ? '<div class="actions"><button type="button" class="plain" data-command="cancel">取消转换</button></div>' : ""}`;
    updateControls();
  }

  function schedule() {
    clearTimeout(timer);
    if (current() && active()) timer = setTimeout(poll, 700);
  }

  async function acceptJob(next) {
    const previous = job;
    job = next;
    showJob();
    if (job?.status !== "completed" || !job.file || previous?.status === "completed") return;
    records.yaml = [job.file, ...records.yaml.filter((item) => item.id !== job.file.id)];
    linkedFiles(job.file.id);
    await loadFile();
    if (current()) updateControls();
    runSafely(loadLibrary);
  }

  async function poll() {
    if (!current()) return;
    if (busy) return schedule();
    try {
      const next = await api("/api/conversions/job", "GET", undefined, AbortSignal.timeout(5000));
      if (!current() || busy) return;
      showError(pollError);
      if (next?.id !== job?.id || next?.status !== job?.status || next?.saving !== job?.saving || next?.position !== job?.position
          || next?.message !== job?.message || next?.capturedCount !== job?.capturedCount
          || next?.reusedCount !== job?.reusedCount || next?.directCount !== job?.directCount
          || next?.model !== job?.model || next?.modelCalls !== job?.modelCalls
          || next?.reasoningEffort !== job?.reasoningEffort || next?.modelNote !== job?.modelNote
          || next?.decisionEvidence !== job?.decisionEvidence || next?.visualCalls !== job?.visualCalls
          || next?.activity !== job?.activity || next?.pendingCount !== job?.pendingCount
          || next?.total !== job?.total || next?.path !== job?.path
          || next?.navigationFile !== job?.navigationFile || next?.navigationMessage !== job?.navigationMessage) await acceptJob(next);
    } catch {
      if (current()) showError(pollError, "暂时无法读取转换进度，正在重新连接。");
    } finally {
      schedule();
    }
  }

  project.onchange = () => work(async () => {
    job = null;
    showJob();
    showArchiveStatus();
    await loadProject();
  });
  archiveSelect.onchange = () => work(() => {
    showArchiveStatus();
    return selectArchive();
  });
  folderOptions.onchange = (event) => {
    const checkbox = event.target.closest('input[type="checkbox"]');
    if (!checkbox || busy || active()) return;
    if (checkbox.checked) selectedFolders.add(checkbox.value);
    else selectedFolders.delete(checkbox.value);
    const previous = archiveSelect.value;
    renderArchiveOptions(previous);
    if (archiveSelect.value !== previous) work(() => {
      showArchiveStatus();
      return selectArchive();
    });
    else updateControls();
  };
  phone.onchange = describeDevice;
  refresh.onclick = () => work(() => loadDevices(phone.value));
  refreshArchive.onclick = () => work(async () => {
    await loadProject(archiveSelect.value, files.value);
    if (current()) showArchiveStatus("已重新读取用例归档。");
  });
  files.onchange = () => work(loadFile);
  generate.onclick = () => work(async () => {
    starting = true;
    updateControls();
    try {
      const source = await syncSelectedArchive();
      if (!source?.cases.length) return;
      const started = await api(`/api/conversions/${project.value}/${source.id}`, "POST",
        { revision: source.revision ?? source.origin.reviewVersion, serial: phone.value });
      if (current()) await acceptJob(started);
    } catch (error) {
      if (error.status === 409 && current()) await syncSelectedArchive().catch(() => {});
      throw error;
    } finally {
      starting = false;
    }
  });
  progress.onclick = (event) => {
    const command = event.target.closest("[data-command]")?.dataset.command;
    if (!command || !job) return;
    work(async () => {
      const next = await api("/api/conversions/job/" + job.id, "POST", { command });
      if (!current()) return;
      await acceptJob(next);
    });
  };
  $("#conversionCopy").onclick = () => runSafely(async () => {
    await copyText(preview.textContent);
    toast("已复制 YAML。");
  });

  work(async () => {
    const [, previous] = await Promise.all([loadProjects(), api("/api/conversions/job", "GET", undefined, AbortSignal.timeout(5000))]);
    if (!current()) return;
    const requestedProject = requested.get("project");
    const requestedArchive = requested.get("archive");
    const centerProject = requirementWorkspace.active;
    const preferred = state.projects.some((item) => item.id === requestedProject) ? requestedProject : centerProject;
    const preferredArchive = requestedArchive || requirementWorkspace.drafts.get(preferred)?.selectedArchive?.id;
    job = previous?.status === "running" || (!preferredArchive && previous?.projectId === preferred) ? previous : null;
    project.innerHTML = projectOptions(job?.projectId || preferred);
    showJob();
    await Promise.all([loadProject(job?.archiveId || preferredArchive, job?.file?.id), loadDevices(job?.serial)]);
  });
}
