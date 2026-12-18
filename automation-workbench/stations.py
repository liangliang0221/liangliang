"""Route device work to a desktop paired with a browser session."""

import secrets
import threading
import time
from dataclasses import dataclass, field
from uuid import uuid4

from device import DeviceError


@dataclass
class Task:
    operation: str
    arguments: dict
    delivered: bool = False
    result: dict | None = None


@dataclass
class Station:
    session: str
    user_id: int
    expires: float
    id: str = field(default_factory=lambda: uuid4().hex)
    label: str = ""
    instance: str = ""
    computer: str = ""
    supports_inspection: bool = False
    seen: float = 0
    closed: bool = False
    changed: threading.Condition = field(default_factory=threading.Condition)
    device_lock: threading.Lock = field(default_factory=threading.Lock)
    appium_lock: threading.Lock = field(default_factory=threading.Lock)
    appium_job: dict | None = None
    tasks: dict = field(default_factory=dict)

    @property
    def online(self):
        return not self.closed and bool(self.label) and time.monotonic() - self.seen < 16

    def close(self):
        with self.changed:
            self.closed = True
            self.changed.notify_all()

    def exchange(self, instance, computer, label, active, results, *, supports_inspection=False):
        with self.changed:
            if self.closed or (not self.label and time.monotonic() >= self.expires):
                raise DeviceError("配对已失效，请在网页重新生成配对码。")
            if self.instance and (self.instance != instance or self.computer != computer):
                raise DeviceError("配对码已由另一连接器使用。")
            self.instance = instance
            self.computer = computer
            self.label = label
            self.supports_inspection = supports_inspection
            self.seen = time.monotonic()
            for identifier, result in results.items():
                task = self.tasks.get(identifier)
                if task and task.delivered and task.result is None and isinstance(result, dict):
                    task.result = result
            self.changed.notify_all()
            if not active and not any(not task.delivered for task in self.tasks.values()):
                self.changed.wait_for(lambda: self.closed or any(not task.delivered for task in self.tasks.values()), timeout=2)
            self.seen = time.monotonic()
            tasks = []
            for identifier, task in self.tasks.items():
                if len(tasks) + len(active) >= 4:
                    break
                if identifier not in active and task.result is None and not self.closed:
                    task.delivered = True
                    tasks.append({"id": identifier, "operation": task.operation, "arguments": task.arguments})
            return {"tasks": tasks, "cancel": [item for item in active if self.closed or item not in self.tasks
                                               or self.tasks[item].arguments.get("cancelRequested")]}

    def call(self, operation, *, timeout=20, cancelled=None, **arguments):
        identifier = uuid4().hex
        task = Task(operation, arguments)
        deadline = time.monotonic() + timeout
        with self.changed:
            if not self.online:
                raise DeviceError("本机设备连接器已离线，请重新连接。")
            if len(self.tasks) >= 16:
                raise DeviceError("本机设备连接器正忙，请稍后重试。")
            self.tasks[identifier] = task
            self.changed.notify_all()
            try:
                while task.result is None:
                    if cancelled and cancelled():
                        # Give the connector time to stop and return the artifacts written so far.
                        deadline = min(deadline, time.monotonic() + 12)
                        task.arguments["cancelRequested"] = True
                    if not self.online:
                        raise DeviceError("本机设备连接器已断开。")
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise DeviceError("本机设备操作超时。")
                    self.changed.wait(min(remaining, .4))
                if task.result.get("error"):
                    raise DeviceError(str(task.result["error"]))
                return task.result.get("value")
            finally:
                self.tasks.pop(identifier, None)
                self.changed.notify_all()


class Stations:
    def __init__(self):
        self.lock = threading.Lock()
        self.entries = {}

    def prune(self):
        for token, station in list(self.entries.items()):
            if station.closed or (not station.label and time.monotonic() >= station.expires) or (
                    station.label and time.monotonic() - station.seen >= 86400):
                station.close()
                del self.entries[token]

    def prepare(self, session, user_id):
        with self.lock:
            self.prune()
            for station in self.entries.values():
                if station.session == session:
                    station.close()
            self.prune()
            token = secrets.token_urlsafe(24)
            self.entries[token] = Station(session, user_id, time.monotonic() + 300)
            return token

    def find(self, *, token=None, session=None, identifier=None):
        with self.lock:
            self.prune()
            if token is not None:
                return self.entries.get(token)
            return next((entry for entry in self.entries.values()
                         if (session is not None and entry.session == session)
                         or (identifier is not None and entry.id == identifier)), None)
