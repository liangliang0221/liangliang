"""Look up App paths in the navigation reference used by live case conversion."""

import ctypes
import re
import sys
import unicodedata
from functools import lru_cache


APP_LABEL = re.compile(r"「([^」]+)」")
TERMINAL_LABEL = re.compile(r"(?:頂部|顶部|底部|右上方|右上|左上方|左上)?「([^」]+)」$")
FEATURE_PARTS = re.compile(r"[、／/與与]")
ROOT_LABELS = {"首頁", "Party", "唱歌", "訊息", "我的"}


@lru_cache(maxsize=4096)
def normalize(text):
    text = unicodedata.normalize("NFKC", text).strip().casefold()
    if sys.platform == "win32" and text:
        # Windows' Chinese character mapping also handles simplified input against traditional App labels.
        result = ctypes.create_unicode_buffer(len(text) * 2 + 1)
        if ctypes.windll.kernel32.LCMapStringW(0x0804, 0x02000000, text, -1, result, len(result)):
            text = result.value
    return text


class Navigation:
    def __init__(self, markdown=""):
        self.entries = []
        self.aliases = {}
        self.routes = []
        self.label_paths = {}
        section = ""
        table = ""
        for line in markdown.splitlines():
            line = line.strip()
            if line.startswith("## "):
                section, table = line[3:], ""
                continue
            if not line.startswith("|") or not line.endswith("|"):
                table = ""
                continue
            cells = [cell.strip() for cell in line[1:-1].split("|")]
            if cells[:2] in (["功能", "點擊路徑"], ["功能", "点击路径"]):
                table = "route"
                continue
            if cells[:2] == ["功能或狀態", "真機線索或待核對條件"]:
                table = "conditions"
                continue
            if not table or re.fullmatch(r":?-+:?", cells[0]):
                continue
            if table == "route" and len(cells) == 3:
                feature, path, note = cells
            elif table == "conditions" and len(cells) == 2:
                feature, note = cells
                path = ""
            else:
                continue

            names = [feature, *FEATURE_PARTS.split(feature), *APP_LABEL.findall(path)]
            names += [part.strip() for part in path.split("→") if re.fullmatch(r"[\w ]{2,12}", part.strip())]
            terms = {normalize(name) for name in names if len(name.strip()) >= 2}
            self.entries.append((terms, {"section": section, "feature": feature, "path": path, "note": note}))
            for name in APP_LABEL.findall(path):
                self.label_paths.setdefault(normalize(name), set()).add(path.split("「" + name + "」", 1)[0])

            if path and not re.search(r"[，,；;]|或", path):
                parts = [part.strip() for part in path.split("→")]
                label = TERMINAL_LABEL.fullmatch(parts[-1])
                if label:
                    self.aliases.setdefault(normalize(feature), set()).add(label[1])
                labels = [parts[0] if parts[0] in ROOT_LABELS else ""]
                if labels[0]:
                    for part in parts[1:]:
                        marker = TERMINAL_LABEL.fullmatch(part)
                        if not marker:
                            break
                        if normalize(marker[1]) != normalize(labels[-1]):
                            labels.append(marker[1])
                    self.routes.append((normalize(feature), tuple(labels)))

    def labels_for(self, feature):
        name = normalize(feature)
        labels = self.aliases.get(name) or self.aliases.get(re.sub(r"(?:入口|按钮|按鈕)$", "", name), set())
        return tuple(labels) if len(labels) == 1 else ()

    def route_to(self, target):
        name = re.sub(r"(?:入口|按钮)$", "", normalize(target))
        named, labelled = set(), set()
        for feature, labels in self.routes:
            if feature == name and name in self.aliases and normalize(labels[-1]) in {
                normalize(label) for label in self.aliases[name]
            } and len(labels) > 1:
                named.add(labels)
            for index, label in enumerate(labels[1:], 1):
                if normalize(label) == name:
                    labelled.add(labels[:index + 1])
        matches = named or (labelled if len(self.label_paths.get(name, ())) == 1 else ())
        return next(iter(matches)) if len(matches) == 1 else ()

    def find(self, text, context):
        text, context = normalize(text), normalize(context)
        matches = []
        for terms, entry in self.entries:
            direct = max((len(term) for term in terms if term in text), default=0)
            related = max((len(term) for term in terms if term in context), default=0)
            if direct or related:
                matches.append(((direct, related), entry))
        matches.sort(key=lambda match: match[0], reverse=True)
        return [entry for _, entry in matches[:3]]
