"use strict";

const smartTemplate = "testinfo:\n  - title: 新建用例\ntestcase: []\n";
let smartDraft = {};
let smartImageURL = "";

function releaseSmartImage() {
  if (smartImageURL) URL.revokeObjectURL(smartImageURL);
  smartImageURL = "";
}

function clearSmartDraft() {
  smartDraft = {};
  releaseSmartImage();
}

function smartPendingLocations(source) {
  const locations = smartFlowPendingLocations(source);
  let inSteps = false;
  let stepIndent = -1;
  let fieldIndent;
  for (const line of source.matchAll(/^( *)([^\n]*)/gm)) {
    const [, spaces, content] = line;
    const indent = spaces.length;
    if (!content.trim() || content.startsWith("#")) continue;
    if (!indent && /^(?:testcase|'testcase'|"testcase") *: *(?:#.*)?\r?$/.test(content)) {
      inSteps = true;
      stepIndent = -1;
      continue;
    }
    if (!inSteps) continue;

    const item = /^-(?: +|\r?$)/.exec(content);
    let offset = indent;
    if (item && (stepIndent < 0 || indent === stepIndent)) {
      stepIndent = indent;
      offset += item[0].length;
      fieldIndent = content.slice(item[0].length).trim() ? offset : undefined;
    } else if (stepIndent >= 0 && indent > stepIndent) {
      fieldIndent ??= indent;
      if (indent !== fieldIndent) continue;
    } else {
      inSteps = false;
      continue;
    }

    const field = line[0].slice(offset);
    const pending = /^(?:operate_type|'operate_type'|"operate_type") *: *(?:pending|'pending'|"pending")(?= *(?:#.*)?\r?$)/.exec(field);
    if (pending) locations.push({ line: line.index, start: line.index + offset, end: line.index + offset + pending[0].length });
  }
  return locations.sort((left, right) => left.start - right.start);
}

function smartFlowPendingLocations(source) {
  const locations = [];
  const testcase = /^(?:testcase|'testcase'|"testcase") *:\s*\[/m.exec(source);
  if (!testcase) return locations;

  const pendingField = /(?:operate_type|'operate_type'|"operate_type")\s*:\s*(?:pending|'pending'|"pending")(?=\s*(?:[,}#]|$))/y;
  const nesting = ["["];
  let previous = "[";
  let quote = "";
  for (let index = testcase.index + testcase[0].length; nesting.length && index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (quote === '"' && character === "\\") index += 1;
      else if (character === quote) {
        if (quote === "'" && source[index + 1] === "'") index += 1;
        else quote = "";
      }
      continue;
    }
    if (/\s/.test(character)) continue;
    if (character === "#" && /\s|[\[\{,]/.test(source[index - 1])) {
      index = source.indexOf("\n", index);
      if (index === -1) break;
      continue;
    }
    if (nesting.length === 2 && nesting[1] === "{" && (previous === "{" || previous === ",")) {
      pendingField.lastIndex = index;
      const pending = pendingField.exec(source);
      if (pending) {
        locations.push({ line: index, start: index, end: pendingField.lastIndex });
        index = pendingField.lastIndex - 1;
        previous = "p";
        continue;
      }
    }
    if ((character === '"' || character === "'") && "[{,:".includes(previous)) quote = character;
    else if (character === "[" || character === "{") nesting.push(character);
    else if (character === "]" || character === "}") nesting.pop();
    previous = character;
  }
  return locations;
}

function smartRevealYamlLine(editor, target) {
  const styles = getComputedStyle(editor);
  const mirror = document.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  Object.assign(mirror.style, {
    position: "fixed", top: "0", left: "0", visibility: "hidden", pointerEvents: "none",
    boxSizing: "border-box", width: `${editor.clientWidth}px`, margin: "0", padding: styles.padding,
    font: styles.font, letterSpacing: styles.letterSpacing, wordSpacing: styles.wordSpacing,
    lineHeight: styles.lineHeight, tabSize: styles.tabSize, whiteSpace: "pre-wrap", overflowWrap: "break-word",
  });
  const marker = document.createElement("span");
  marker.textContent = "\u200b";
  mirror.append(editor.value.slice(0, target.line), marker);
  document.body.append(mirror);
  const top = marker.offsetTop;
  mirror.remove();
  editor.focus({ preventScroll: true });
  editor.setSelectionRange(target.start, target.end);
  editor.scrollTop = Math.max(0, top - editor.clientHeight / 3);
}

function smartXPathValue(value) {
  if (!value.includes("'")) return "'" + value + "'";
  if (!value.includes('"')) return '"' + value + '"';
  return "concat(" + value.split("'").map((part) => "'" + part + "'").join(", \"'\", ") + ")";
}

const smartSelectors = {
  "resource-id": "resourceId", "content-desc": "description", text: "text", class: "className",
};

function smartNodeMatch(node, nodes) {
  const keys = Object.keys(smartSelectors).filter((key) => node.getAttribute(key)?.trim());
  const matches = (keys) => nodes.filter((other) => keys.every((key) => other.getAttribute(key) === node.getAttribute(key)));
  for (const key of keys) {
    const found = matches([key]);
    if (found.length === 1) return { keys: [key], found };
  }
  return { keys, found: matches(keys) };
}

function smartPredicate(node, keys) {
  return keys.map((key) => "@" + key + "=" + smartXPathValue(node.getAttribute(key))).join(" and ");
}

function smartAnchoredXPath(node, nodes) {
  const className = node.getAttribute("class");
  if (!className || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(className)) return "";

  const ancestors = [];
  for (let parent = node.parentElement; parent?.tagName === "node"; parent = parent.parentElement) {
    ancestors.push(parent);
  }
  const anchor = ancestors.find((parent) => {
    const id = parent.getAttribute("resource-id");
    return id && nodes.filter((other) => other.getAttribute("resource-id") === id).length === 1;
  });
  if (!anchor) return "";

  const sameClass = nodes.filter((other) => other.getAttribute("class") === className);
  const scoped = sameClass.filter((other) => other !== anchor && anchor.contains(other));
  const prefix = "//*[@resource-id=" + smartXPathValue(anchor.getAttribute("resource-id")) + "]//" + className;
  // A predicate after //Class selects by sibling position under each descendant parent.
  const positions = new Map();
  const ranked = scoped.map((other) => {
    const position = (positions.get(other.parentElement) || 0) + 1;
    positions.set(other.parentElement, position);
    return position;
  });
  const index = scoped.indexOf(node);
  const position = ranked[index];
  if (ranked.filter((rank) => rank === position).length === 1) return prefix + "[" + position + "]";
  return "(" + prefix + ")[" + (index + 1) + "]";
}

function smartLocators(node, nodes) {
  const anchoredXPath = smartAnchoredXPath(node, nodes);
  const { keys, found } = smartNodeMatch(node, nodes);
  const predicate = smartPredicate(node, keys);
  const leaf = predicate ? "*[" + predicate + "]" : "*[@class]";
  let xpath = "//" + leaf;
  if (!anchoredXPath && found.length > 1) {
    // UiAutomator2 may insert windows and uses class names as tags. Anchor by attributes.
    let candidates = found;
    for (let parent = node.parentElement; parent?.tagName === "node"; parent = parent.parentElement) {
      const anchor = smartNodeMatch(parent, nodes);
      if (!anchor.keys.length || anchor.found.length !== 1) continue;
      const withinParent = found.filter((other) => other !== parent && parent.contains(other));
      if (withinParent.length >= candidates.length) continue;
      xpath = "//*[" + smartPredicate(parent, anchor.keys) + "]//" + leaf;
      candidates = withinParent;
      break;
    }
    if (candidates.length > 1) xpath = "(" + xpath + ")[" + (candidates.indexOf(node) + 1) + "]";
  }
  const resource = node.getAttribute("resource-id");
  const text = node.getAttribute("text");
  const unique = (key, value) => value?.trim() && nodes.filter((other) => other.getAttribute(key) === value).length === 1;
  return {
    id: unique("resource-id", resource) ? resource : "",
    xpath: anchoredXPath || xpath,
    android_uiautomator: keys.length && found.length === 1
      ? "new UiSelector()" + keys.map((key) => "." + smartSelectors[key] + "(" + JSON.stringify(node.getAttribute(key)) + ")").join("")
      : "",
    name: unique("text", text) ? text : "",
    contains_name: text?.trim() && nodes.filter((other) => other.getAttribute("text")?.includes(text)).length === 1 ? text : "",
  };
}

function smartYamlValue(value) {
  if (typeof value !== "string") return value;

  // Match the plain-scalar rules and implicit types used by the workbench's YAML loader.
  const requiresEscaping = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff\ufffe\uffff]/u;
  if (requiresEscaping.test(value)) {
    return JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029\ufffe\uffff]/g,
      (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
  }
  const yamlSyntax = /^[,\[\]{}#&*!|>'"%@`]|^[-?:](?:\s|$)|:\s|:$|\s#|\t/;
  const yamlKeyword = /^(?:~|<<|=|null|true|false|yes|no|on|off)$/i;
  const numberLike = /^[+-]?(?:(?:\d|\.\d)[\da-fxob_:.e+-]*|\.(?:inf|nan))$/i;
  const dateLike = /^\d{4}-\d{1,2}-\d{1,2}(?:[Tt ]|$)/;
  if (!value || value !== value.trim() || yamlSyntax.test(value)
      || yamlKeyword.test(value) || numberLike.test(value) || dateLike.test(value)) {
    return "'" + value.replaceAll("'", "''") + "'";
  }
  return value;
}

function smartStepYaml(step) {
  return Object.entries(step).map(([key, value], index) => {
    const encoded = smartYamlValue(value);
    return (index === 0 ? "- " : "  ") + key + ": " + encoded;
  }).join("\n");
}

function smartBounds(node) {
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(node.getAttribute("bounds") || "");
  return match ? match.slice(1).map(Number) : null;
}

function smartBottomTabs(nodes) {
  const barId = "com.subto.osqui:id/rl_bottom_tab";
  const labelId = "com.subto.osqui:id/tab_layout_text_id";
  const bar = nodes.find((node) => node.getAttribute("resource-id") === barId);
  const tabs = new Map();
  if (!bar) return tabs;
  for (const label of bar.querySelectorAll("node")) {
    const text = label.getAttribute("text")?.trim();
    if (label.getAttribute("resource-id") !== labelId || !text) continue;
    const button = label.closest('node[clickable="true"]');
    if (!button || button === bar || !bar.contains(button) || !smartBounds(button)) continue;
    const xpath = `//*[@resource-id=${smartXPathValue(barId)}]//*[@resource-id=${smartXPathValue(labelId)}`
      + ` and @text=${smartXPathValue(text)}]/ancestor::*[@clickable='true'][1]`;
    tabs.set(button, { text, xpath });
  }
  return tabs;
}

function renderSmartCases(requestedFile) {
  releaseSmartImage();
  const draft = smartDraft;
  page.innerHTML = head("场景编排", "结合真机页面与元素定位，设计、编辑并验证自动化测试步骤。") + `
    <div class="smart-layout">
      <section class="panel smart-panel" aria-labelledby="smartStepTitle">
        <div class="panel-top"><h2 id="smartStepTitle">添加步骤</h2></div>
        <div class="smart-body">
          <details class="conversion-folders smart-capture-tools" id="smartCaptureTools" ${draft.captureOpen ? "open" : ""}>
            <summary>从手机页面选取元素</summary>
            <div class="conversion-disclosure-body">
              <label>Android 手机<select id="smartDevice"></select></label>
              <div class="actions">
                <button type="button" class="secondary" id="smartCapture" disabled>读取当前页面</button>
                <button type="button" class="plain" id="smartRefreshDevices">刷新连接</button>
              </div>
              <p id="smartDeviceStatus" class="muted" role="status"></p>
              <p id="smartDeviceError" class="error" role="alert" hidden></p>
              <div class="smart-screen" id="smartScreen" hidden>
                <div class="smart-screen-image">
                  <img id="smartPreview" alt="Android 手机当前页面截图" draggable="false">
                  <div id="smartMarker" class="smart-marker" aria-hidden="true" hidden></div>
                </div>
              </div>
              <div id="smartInspection" hidden>
                <label class="check"><input type="checkbox" id="smartControlPhone"> 点击截图时操作手机</label>
                <label>页面元素<select id="smartElements"></select></label>
                <details class="smart-xml"><summary>页面 XML</summary>
                  <pre id="smartXml" class="log" tabindex="0"></pre>
                  <button type="button" class="secondary" id="smartCopyXml">复制 XML</button></details>
              </div>
            </div>
          </details>
          <div class="field-grid">
            <label>操作<select id="smartAction">
              <option value="click">点击</option><option value="check">校验可见</option>
              <option value="send_keys">输入文字</option><option value="sleep">等待</option><option value="back">返回</option>
            </select></label>
            <label>步骤说明（可选）<input id="smartStepName" maxlength="200"></label>
          </div>
          <p class="muted" id="smartSelectedElement" role="status" hidden></p>
          <details class="conversion-folders" id="smartLocatorFields">
            <summary>查看或手动填写定位</summary>
            <div class="conversion-disclosure-body">
              <label>定位方式<select id="smartLocatorType">
                <option value="id">id</option><option value="xpath" selected>xpath</option>
                <option value="android_uiautomator">android_uiautomator</option>
                <option value="name">name（精确文本）</option><option value="contains_name">contains_name（包含文本）</option>
              </select></label>
              <label>元素定位<span class="smart-locator-entry">
                <textarea id="smartLocator" class="source-editor" rows="2" wrap="soft" maxlength="3000" spellcheck="false" autocomplete="off"></textarea>
                <span class="source-editor" id="smartLocatorMirror" aria-hidden="true"></span>
              </span></label>
              <div class="actions"><button type="button" class="plain" id="smartCopyLocator">复制定位</button>
                <button type="button" class="plain" id="smartCopyXPath">复制 XPath</button></div>
            </div>
          </details>
          <label id="smartStepTextRow" hidden>输入内容<input id="smartStepText" maxlength="3000"></label>
          <label id="smartStepTimesRow" hidden><span id="smartTimesLabel">等待秒数</span><input id="smartTimes" type="number" min="1" max="30" value="1"></label>
          <p id="smartStepHint" class="muted" role="status"></p>
          <p class="error" id="smartStepError" role="alert" hidden></p>
          <div class="actions"><button type="button" class="primary" id="smartAddStep">加入用例</button></div>
          <details class="conversion-folders" id="smartStepPreviewRow" hidden>
            <summary id="smartStepPreviewTitle">步骤预览</summary>
            <div class="conversion-disclosure-body">
              <pre id="smartStepPreview" class="source-editor" tabindex="0" aria-labelledby="smartStepPreviewTitle"></pre>
              <div class="actions"><button type="button" class="plain" id="smartCopyStep">复制 YAML</button></div>
            </div>
          </details>
        </div>
      </section>
      <section class="panel smart-panel" id="smartCasePanel" aria-labelledby="smartCaseTitle">
        <div class="panel-top"><h2 id="smartCaseTitle">YAML 用例</h2>
          <button type="button" class="secondary" id="smartNew">＋ 新建用例</button></div>
        <form class="smart-body" id="smartCaseForm">
          <div class="field-grid">
            <label>项目<select name="projectId"></select></label>
            <label>项目 YAML 文件<select id="smartFiles"><option value="">新建用例</option></select></label>
          </div>
          <label>用例名称<input name="name" placeholder="例如 登录后校验个人主页" maxlength="100" required></label>
          <div class="actions" id="smartPendingTools" hidden>
            <button type="button" id="smartJumpPending" class="secondary">定位待补全</button>
            <span id="smartPendingPosition" class="muted" role="status"></span>
          </div>
          <p id="smartYamlProblem" class="muted" hidden></p>
          <label>YAML 内容<textarea name="yaml" class="source-editor smart-editor" spellcheck="false" rows="12" maxlength="60000" required></textarea></label>
          <p class="error" id="smartCaseError" role="alert" hidden></p>
          <div class="actions"><button type="submit" class="primary">保存 YAML</button>
            <button type="button" id="smartRun" class="secondary" hidden>运行用例</button></div>
          <details class="smart-metadata"><summary>模块、版本和说明</summary>
            <div class="smart-metadata-fields">
              <div class="field-grid">
                <label>模块<input name="module" maxlength="60" placeholder="例如 登录与账号"></label>
                <label>版本<input name="version" maxlength="40" placeholder="例如 3.15.0"></label>
              </div>
              <label>说明<input name="description" maxlength="350"></label>
            </div>
          </details>
          <details class="smart-metadata" id="smartLocation" hidden><summary>文件路径</summary>
            <code id="smartSource" class="smart-source"></code></details>
        </form>
      </section>
    </div>`;

  const casePanel = $("#smartCasePanel");
  const layout = $(".smart-layout", page);
  const c = (id) => $("#" + id, casePanel);
  const d = (id) => $("#" + id, layout);
  const form = c("smartCaseForm");
  const { projectId, name, module, version, description, yaml } = form.elements;
  const caseError = c("smartCaseError");
  const deviceError = d("smartDeviceError");
  const submit = $("button[type=submit]", form);
  const files = c("smartFiles");
  const pendingTools = c("smartPendingTools");
  const jumpPending = c("smartJumpPending");
  const pendingPosition = c("smartPendingPosition");
  const add = d("smartAddStep");
  const action = d("smartAction");
  const locatorType = d("smartLocatorType");
  const locatorValue = d("smartLocator");
  const locatorMirror = d("smartLocatorMirror");
  const stepPreview = d("smartStepPreview");
  const stepName = d("smartStepName");
  const stepText = d("smartStepText");
  const stepTimes = d("smartTimes");
  const stepError = d("smartStepError");
  const preview = d("smartPreview");
  const controlPhone = d("smartControlPhone");
  const captureTools = d("smartCaptureTools");
  const device = d("smartDevice");
  const elements = d("smartElements");
  let documents = [];
  let projectList = [];
  let nodes = [];
  let choices = [];
  let bottomTabs = new Map();
  let selected = null;
  let locators = {};
  let busyCase = false;
  let busyDevice = false;
  let activeFile = draft.file || null;
  let revision = draft.revision || "";
  let baseline = draft.baseline || "";
  let captureSerial = "";
  let lastYaml;
  let pendingLocations = [];
  let pendingIndex = -1;
  const isCurrent = () => form.isConnected && state.user;
  const readForm = () => ({ projectId: projectId.value, name: name.value, module: module.value,
    version: version.value, description: description.value, yaml: yaml.value });
  const signature = () => JSON.stringify(readForm());
  const keepDraft = () => Object.assign(draft, readForm(), { file: activeFile, baseline, revision });
  const needsLocator = () => ["click", "check", "send_keys"].includes(action.value);
  const readyDevice = () => device.selectedOptions[0]?.dataset.online === "true";

  function currentStep() {
    const step = {};
    if (needsLocator()) {
      const value = locatorValue.value.trim();
      if (!value) return null;
      Object.assign(step, { element_info: value, find_type: locatorType.value });
      if (action.value === "send_keys") {
        if (!stepText.value.length) return null;
        step.send_content = stepText.value;
      }
    } else {
      const times = Number(stepTimes.value);
      if (!Number.isInteger(times) || times < 1 || times > 30) return null;
      step.times = times;
    }
    return { ...step, operate_type: action.value, path: stepName.value.trim() || stepName.placeholder };
  }

  function syncStep() {
    const target = needsLocator() && selected
      ? selected.getAttribute("text")?.trim() || selected.getAttribute("content-desc")?.trim()
        || selected.getAttribute("resource-id")?.split("/").pop() || selected.getAttribute("class")?.split(".").pop()
      : "";
    const prefix = action.value === "check" && target ? "校验" : action.selectedOptions[0].textContent;
    stepName.placeholder = (target ? prefix + " " + target + (action.value === "check" ? " 可见" : "") : prefix).slice(0, 200);
    const step = currentStep();
    const valid = Boolean(step);
    add.disabled = busyCase || !projectId.value || !valid;
    d("smartCopyStep").disabled = !valid;
    d("smartLocatorFields").hidden = !needsLocator();
    const elementSummary = d("smartSelectedElement");
    elementSummary.textContent = target ? `已选元素：${target.slice(0, 100)}` : "";
    elementSummary.hidden = !target;
    locatorMirror.textContent = locatorValue.value + "\u200b";
    d("smartCopyLocator").disabled = !locatorValue.value.trim();
    d("smartCopyXPath").disabled = !locators.xpath;
    d("smartStepTextRow").hidden = action.value !== "send_keys";
    d("smartStepTimesRow").hidden = needsLocator();
    d("smartTimesLabel").textContent = action.value === "back" ? "返回次数" : "等待秒数";
    d("smartStepPreviewRow").hidden = !valid;
    stepPreview.textContent = step ? smartStepYaml(step) : "";
    let hint = "";
    if (!valid && needsLocator() && !locatorValue.value.trim()) {
      hint = selected ? "未找到唯一定位，可手动调整。" : "先从手机页面选取元素，或手动填写定位。";
    } else if (!valid) {
      hint = needsLocator() ? "请填写要输入的文字。" : "请输入 1 到 30 的整数。";
    }
    d("smartStepHint").textContent = hint;
    d("smartStepHint").hidden = !hint;
  }

  function syncCase() {
    submit.disabled = busyCase || !projectId.value;
    files.disabled = busyCase || !projectId.value;
    projectId.disabled = busyCase || !projectList.length;
    for (const field of [name, module, version, description]) field.readOnly = Boolean(activeFile);
    c("smartNew").disabled = busyCase;
    syncStep();
    c("smartRun").hidden = !activeFile || activeFile.draft;
    c("smartRun").disabled = busyCase || signature() !== baseline;
    c("smartLocation").hidden = !activeFile;
    c("smartSource").textContent = activeFile ? "KM_PytestAuto/" + activeFile.source : "";
    const problem = c("smartYamlProblem");
    problem.textContent = activeFile?.problem || "";
    problem.hidden = !problem.textContent;
    if (lastYaml !== yaml.value) {
      lastYaml = yaml.value;
      pendingLocations = smartPendingLocations(lastYaml);
      pendingIndex = -1;
    }
    syncPendingTools();
  }

  function syncPendingTools() {
    const count = pendingLocations.length;
    pendingTools.hidden = count === 0;
    jumpPending.disabled = busyCase;
    jumpPending.textContent = pendingIndex >= 0 && count > 1 ? "下一处待补全" : "定位待补全";
    pendingPosition.textContent = pendingIndex < 0 ? `${count} 处待补全` : `${pendingIndex + 1} / ${count}`;
  }

  jumpPending.onclick = () => {
    if (!pendingLocations.length) return;
    pendingIndex = (pendingIndex + 1) % pendingLocations.length;
    smartRevealYamlLine(yaml, pendingLocations[pendingIndex]);
    syncPendingTools();
  };

  function updateFiles() {
    files.replaceChildren(new Option("新建用例", ""));
    for (const item of documents.filter((record) => caseProject(record) === projectId.value)) {
      files.add(new Option(item.source.replace(/^data\//, "") + (item.draft ? "（待补全）" : ""), item.id));
    }
    files.value = activeFile?.id || "";
  }

  function loadForm(file, content = smartTemplate, fileRevision = "") {
    activeFile = file;
    pendingIndex = -1;
    if (file?.converted && file.origin?.caseCodes?.length) yaml.removeAttribute("maxlength");
    else yaml.maxLength = 60000;
    revision = fileRevision;
    if (file) projectId.value = caseProject(file);
    name.value = file?.name || "";
    module.value = file?.module || "";
    version.value = file?.version || "";
    description.value = file?.description || "";
    yaml.value = content;
    baseline = signature();
    updateFiles();
    keepDraft();
    syncCase();
  }

  async function caseWork(job, errorNode = caseError) {
    if (busyCase) return;
    busyCase = true;
    showError(errorNode);
    syncCase();
    try {
      await job();
    } catch (error) {
      if (isCurrent()) showError(errorNode, error.message);
    } finally {
      busyCase = false;
      if (isCurrent()) syncCase();
    }
  }

  for (const field of [name, module, version, description, yaml]) {
    field.value = draft[field.name] ?? (field === yaml ? smartTemplate : "");
  }
  projectId.add(new Option("正在读取项目…", ""));
  syncCase();
  caseWork(async () => {
    const [metadata, library] = await Promise.all([api("/api/requirements/options"), api("/api/yaml-files")]);
    if (!isCurrent()) return;
    projectList = metadata.projects;
    documents = library;
    for (const item of projectList) projectId.add(new Option(item.name, item.id));
    const preferred = draft.projectId || state.libraryProject || "huange";
    projectId.value = projectList.some((item) => item.id === preferred) ? preferred : projectList[0]?.id || "";
    if (activeFile && !documents.some((item) => item.id === activeFile.id)) loadForm(null);
    if (!baseline) baseline = signature();
    updateFiles();
    keepDraft();
    if (requestedFile && requestedFile !== activeFile?.id && discard()) await openFile(requestedFile);
  });

  const discard = () => signature() === baseline || confirm("放弃当前未保存的修改？");
  async function openFile(id) {
    if (!documents.some((file) => file.id === id)) throw new Error("找不到所选项目 YAML 文件。");
    const content = await api("/api/yaml-files/" + id);
    if (isCurrent()) loadForm(content.file, content.yaml, content.revision);
  }
  form.addEventListener("input", () => { keepDraft(); syncCase(); });
  projectId.onchange = () => {
    if (activeFile) {
      const previous = caseProject(activeFile);
      const next = projectId.value;
      projectId.value = previous;
      if (!discard()) return;
      projectId.value = next;
      loadForm(null);
    } else {
      updateFiles();
      keepDraft();
      syncCase();
    }
  };
  c("smartNew").onclick = () => {
    if (discard()) loadForm(null);
  };
  files.onchange = () => {
    const id = files.value;
    files.value = activeFile?.id || "";
    if (!discard()) return;
    const file = documents.find((item) => item.id === id);
    if (!file) { loadForm(null); return; }
    caseWork(() => openFile(file.id));
  };
  function updateStep() {
    showError(stepError);
    syncStep();
  }
  action.onchange = updateStep;
  locatorType.onchange = () => {
    locatorValue.value = locators[locatorType.value] || "";
    updateStep();
  };
  for (const input of [locatorValue, stepName, stepText, stepTimes]) input.oninput = updateStep;
  add.onclick = () => caseWork(async () => {
    const step = currentStep();
    if (!step) return;
    const before = yaml.value;
    const result = await api("/api/smart-cases/step", "POST", {
      yaml: before, name: name.value, action: step.operate_type, label: step.path,
      locatorType: step.find_type, locator: step.element_info, times: step.times, text: step.send_content,
    });
    if (!isCurrent()) return;
    if (yaml.value !== before) throw new Error("YAML 内容已修改，请重新添加步骤。");
    yaml.value = result.yaml;
    yaml.scrollTop = yaml.scrollHeight;
    keepDraft();
    toast("YAML 步骤已加入用例。");
  }, stepError);
  form.onsubmit = (event) => {
    event.preventDefault();
    caseWork(async () => {
      const payload = readForm();
      const submitted = JSON.stringify(payload);
      const result = activeFile
        ? await api("/api/yaml-files/" + activeFile.id, "POST", { yaml: payload.yaml, revision })
        : await api("/api/library", "POST", { ...payload, format: "yaml" }).then((created) => api("/api/yaml-files/" + created.id));
      if (!isCurrent()) return;
      const saved = result.file;
      documents = [saved, ...documents.filter((item) => item.id !== saved.id)];
      const remaining = signature() === submitted ? null : yaml.value;
      loadForm(saved, result.yaml, result.revision);
      if (remaining !== null) {
        yaml.value = remaining;
        keepDraft();
      }
      toast(saved.draft ? "草稿已保存，补全步骤后可执行。" : "YAML 已保存。");
      runSafely(loadLibrary);
    });
  };
  c("smartRun").onclick = () => runSafely(() => openBatch([activeFile.id], false, draft.serial));

  function syncDevice() {
    d("smartCapture").disabled = busyDevice || !readyDevice();
    d("smartRefreshDevices").disabled = device.disabled = busyDevice;
    elements.disabled = !choices.length || busyDevice;
    controlPhone.disabled = busyDevice || !readyDevice();
  }

  async function deviceWork(label, job) {
    if (busyDevice) return;
    busyDevice = true;
    showError(deviceError);
    d("smartDeviceStatus").textContent = label;
    syncDevice();
    try {
      await job();
    } catch (error) {
      if (isCurrent()) {
        d("smartDeviceStatus").textContent = "";
        showError(deviceError, error.message);
      }
    } finally {
      busyDevice = false;
      if (isCurrent()) syncDevice();
    }
  }

  async function refreshDevices() {
    const devices = (await api("/api/devices")).filter((item) => !/^emulator-[0-9]+$/.test(item.serial));
    if (!isCurrent()) return;
    device.replaceChildren(new Option(devices.length ? "选择 Android 手机" : "暂无已连接的 Android 手机", ""));
    for (const item of devices) {
      const status = { device: "", unauthorized: "待授权", offline: "离线", recovery: "恢复模式" }[item.status];
      const option = new Option([item.model === item.serial ? "Android 手机" : item.model, item.serial, status].filter(Boolean).join(" · "), item.serial);
      option.dataset.online = String(item.status === "device");
      device.add(option);
    }
    device.value = devices.some((item) => item.serial === draft.serial)
      ? draft.serial : (devices.find((item) => item.status === "device") || devices[0])?.serial || "";
    updateDevice();
  }

  function updateDevice() {
    draft.serial = device.value;
    if (!readyDevice() || captureSerial !== device.value) resetPreview();
    d("smartDeviceStatus").textContent = readyDevice()
      ? "手机已连接。手机切换页面后，可再次读取。"
      : "请连接手机、开启 USB 调试并在手机上允许调试，然后刷新连接。";
    syncDevice();
  }

  function selectElement(node) {
    selected = node;
    const tab = bottomTabs.get(node);
    locators = node ? smartLocators(node, nodes) : {};
    if (tab) locators.xpath = tab.xpath;
    locatorType.value = locators.id ? "id" : "xpath";
    locatorValue.value = locators[locatorType.value] || "";
    stepName.value = "";
    showError(stepError);
    elements.value = node ? String(choices.indexOf(node)) : "";
    const marker = d("smartMarker");
    const bounds = node && smartBounds(node);
    marker.hidden = !bounds || !preview.naturalWidth;
    if (!marker.hidden) {
      const [left, top, right, bottom] = bounds;
      const { naturalWidth: width, naturalHeight: height } = preview;
      marker.style.left = Math.max(0, left) / width * 100 + "%";
      marker.style.top = Math.max(0, top) / height * 100 + "%";
      marker.style.width = (Math.min(width, right) - Math.max(0, left)) / width * 100 + "%";
      marker.style.height = (Math.min(height, bottom) - Math.max(0, top)) / height * 100 + "%";
    }
    syncDevice();
    syncCase();
  }

  function resetPreview() {
    releaseSmartImage();
    preview.removeAttribute("src");
    d("smartScreen").hidden = d("smartInspection").hidden = true;
    captureSerial = "";
    nodes = choices = [];
    bottomTabs.clear();
    selectElement(null);
  }

  async function capture(tap) {
    const serial = device.value;
    resetPreview();
    const result = await api("/api/devices/current-page", "POST", tap ? { serial, tap } : { serial });
    if (!isCurrent() || device.value !== serial) return;
    releaseSmartImage();
    smartImageURL = URL.createObjectURL(new Blob([Uint8Array.from(atob(result.image), (char) => char.charCodeAt(0))], { type: "image/png" }));
    preview.src = smartImageURL;
    captureSerial = serial;
    d("smartScreen").hidden = d("smartInspection").hidden = false;
    const xml = result.xml ? new DOMParser().parseFromString(result.xml, "application/xml") : null;
    nodes = xml?.documentElement.tagName === "hierarchy" ? [...xml.querySelectorAll("node")] : [];
    bottomTabs = smartBottomTabs(nodes);
    choices = nodes.filter((node) => {
      const bounds = smartBounds(node);
      return bounds && bounds[2] > bounds[0] && bounds[3] > bounds[1];
    });
    elements.replaceChildren(new Option(choices.length ? "请选择页面元素" : "未读取到页面元素", ""));
    choices.forEach((node, index) => {
      const label = bottomTabs.get(node)?.text || node.getAttribute("text") || node.getAttribute("content-desc") ||
        node.getAttribute("resource-id") || node.getAttribute("class") || "元素";
      elements.add(new Option(label.slice(0, 120) + " " + node.getAttribute("bounds"), String(index)));
    });
    d("smartXml").textContent = result.xml || "暂无页面 XML。";
    d("smartCopyXml").disabled = !result.xml;
    selectElement(null);
    d("smartDeviceStatus").textContent = choices.length ? `已读取 ${choices.length} 个可选元素。` : "";
    showError(deviceError, result.message || (!choices.length ? "手机页面结构未包含可选取的元素，请重新读取。" : ""));
  }

  preview.onclick = (event) => {
    if (busyDevice || !preview.naturalWidth || captureSerial !== device.value) return;
    const rect = preview.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    if (!(x >= 0 && x < 1 && y >= 0 && y < 1)) return;
    if (controlPhone.checked) {
      if (readyDevice()) return deviceWork("正在操作手机并读取新页面…", () => capture({ x, y }));
      return;
    }
    if (!choices.length) return;
    const px = x * preview.naturalWidth;
    const py = y * preview.naturalHeight;
    let hit = null;
    let area = Infinity;
    for (const node of choices) {
      const [left, top, right, bottom] = smartBounds(node);
      if (px < left || px >= right || py < top || py >= bottom) continue;
      if (bottomTabs.has(node)) {
        hit = node;
        break;
      }
      const size = (right - left) * (bottom - top);
      if (size <= area) { hit = node; area = size; }
    }
    selectElement(hit);
    if (!hit) toast("此处没有可定位的元素。");
  };
  elements.onchange = () => selectElement(elements.value ? choices[Number(elements.value)] : null);
  const copy = (value) => runSafely(async () => {
    await copyText(value);
    toast("已复制。");
  });
  d("smartCopyLocator").onclick = () => copy(locatorValue.value);
  d("smartCopyXPath").onclick = () => copy(locators.xpath);
  d("smartCopyStep").onclick = () => copy(stepPreview.textContent);
  d("smartCopyXml").onclick = () => copy(d("smartXml").textContent);
  device.onchange = () => {
    showError(deviceError);
    updateDevice();
  };
  d("smartRefreshDevices").onclick = () => deviceWork("正在查找已连接的手机…", refreshDevices);
  d("smartCapture").onclick = () => deviceWork("正在读取手机当前页面…", capture);
  let loadedDevices = false;
  captureTools.ontoggle = () => {
    draft.captureOpen = captureTools.open;
    if (captureTools.open && !loadedDevices) {
      loadedDevices = true;
      d("smartRefreshDevices").onclick();
    }
  };
  if (captureTools.open) captureTools.ontoggle();
}
