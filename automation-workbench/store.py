"""Persistent workbench data."""

import json
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timezone


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Store:
    def __init__(self, path, default_project=None):
        self.path = path
        with self.connection() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE,
                    salt TEXT NOT NULL, password TEXT NOT NULL,
                    role TEXT NOT NULL CHECK (role IN ('admin', 'tester', 'viewer')),
                    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
                );
                CREATE TABLE IF NOT EXISTS library (id TEXT PRIMARY KEY, document TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS deleted_builtin_cases (id TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS requirement_projects (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE,
                    prefix TEXT NOT NULL, navigation TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS project_navigation (
                    project_id TEXT PRIMARY KEY, filename TEXT NOT NULL, content TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS archive_folders (
                    id TEXT PRIMARY KEY, area TEXT NOT NULL, project TEXT NOT NULL, name TEXT NOT NULL,
                    UNIQUE (area, project, name)
                );
                CREATE TABLE IF NOT EXISTS archive_items (
                    area TEXT NOT NULL, project TEXT NOT NULL, id TEXT NOT NULL,
                    folder TEXT REFERENCES archive_folders(id) ON DELETE SET NULL,
                    name TEXT, content BLOB, PRIMARY KEY (area, project, id)
                );
                CREATE TABLE IF NOT EXISTS project_execution (id TEXT PRIMARY KEY, document TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS station_defaults (
                    user_id INTEGER NOT NULL REFERENCES users(id), computer TEXT NOT NULL,
                    project_id TEXT NOT NULL, document TEXT NOT NULL,
                    PRIMARY KEY (user_id, computer, project_id)
                );
                CREATE TABLE IF NOT EXISTS requirement_generation (
                    project_id TEXT PRIMARY KEY, id TEXT NOT NULL, status TEXT NOT NULL,
                    result TEXT, error TEXT
                );
                CREATE TABLE IF NOT EXISTS requirement_reviews (
                    user_id INTEGER NOT NULL REFERENCES users(id),
                    project_id TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL,
                    result TEXT, error TEXT, PRIMARY KEY (user_id, project_id)
                );
                CREATE TABLE IF NOT EXISTS runs (
                    id TEXT PRIMARY KEY, document TEXT NOT NULL, status TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS run_status ON runs(status);
            """)
            db.execute("BEGIN IMMEDIATE")
            columns = {column["name"] for column in db.execute("PRAGMA table_info(requirement_projects)")}
            if "deleted" not in columns:
                db.execute("ALTER TABLE requirement_projects RENAME TO previous_requirement_projects")
                db.execute("""CREATE TABLE requirement_projects (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE,
                    prefix TEXT NOT NULL, navigation TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
                )""")
                db.execute("""INSERT INTO requirement_projects (id, name, prefix, navigation)
                    SELECT id, name, prefix, navigation FROM previous_requirement_projects""")
                db.execute("DROP TABLE previous_requirement_projects")
            db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS active_project_name
                ON requirement_projects (name) WHERE deleted = 0""")
            db.execute("""CREATE TABLE IF NOT EXISTS project_knowledge (
                project_id TEXT NOT NULL REFERENCES requirement_projects(id) ON DELETE CASCADE,
                id TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (project_id, id)
            )""")
            if default_project:
                db.execute("""INSERT INTO requirement_projects (id, name, prefix, navigation)
                    VALUES (:id, :name, :prefix, :navigation) ON CONFLICT(id) DO NOTHING""", default_project)
            legacy = db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'account'").fetchone()
            if legacy:
                db.execute("INSERT INTO users (id, username, salt, password, role) "
                           "SELECT id, username, salt, password, 'admin' FROM account")
                db.execute("ALTER TABLE sessions RENAME TO legacy_sessions")
            db.execute("""CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY, expiry INTEGER NOT NULL,
                user_id INTEGER NOT NULL REFERENCES users(id)
            )""")
            if legacy:
                db.execute("""INSERT INTO sessions (token, expiry, user_id)
                    SELECT token, expiry, users.id FROM legacy_sessions JOIN users ON users.id = 1
                    WHERE expiry > ?""", (int(time.time()),))
                db.execute("DROP TABLE legacy_sessions")
                db.execute("DROP TABLE account")
            db.execute("CREATE INDEX IF NOT EXISTS session_user ON sessions(user_id)")

    @contextmanager
    def connection(self):
        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        try:
            with db:
                yield db
        finally:
            db.close()

    def library(self):
        with self.connection() as db:
            return [json.loads(row["document"]) for row in db.execute("SELECT document FROM library ORDER BY rowid DESC")]

    def save_case(self, case):
        with self.connection() as db:
            db.execute("""
                INSERT INTO library VALUES (?, ?)
                ON CONFLICT(id) DO UPDATE SET document = excluded.document
            """, (case["id"], json.dumps(case)))

    def delete_case(self, case_id):
        with self.connection() as db:
            return db.execute("DELETE FROM library WHERE id = ?", (case_id,)).rowcount

    def deleted_builtin_cases(self):
        with self.connection() as db:
            return {row["id"] for row in db.execute("SELECT id FROM deleted_builtin_cases")}

    def delete_builtin_case(self, case_id):
        with self.connection() as db:
            db.execute("INSERT INTO deleted_builtin_cases (id) VALUES (?)", (case_id,))

    def projects(self):
        with self.connection() as db:
            return [dict(row) for row in db.execute("""SELECT id, name, prefix, navigation
                FROM requirement_projects WHERE deleted = 0 ORDER BY id <> 'huange', name""")]

    def get_project(self, project_id, *, include_deleted=False):
        with self.connection() as db:
            row = db.execute("""SELECT id, name, prefix, navigation FROM requirement_projects
                WHERE id = ? AND (deleted = 0 OR ?)""", (project_id, include_deleted)).fetchone()
            return dict(row) if row else None

    def navigation_file(self, project_id):
        with self.connection() as db:
            row = db.execute("SELECT filename, content FROM project_navigation WHERE project_id = ?",
                             (project_id,)).fetchone()
            return dict(row) if row else None

    def project_knowledge(self, project_id):
        with self.connection() as db:
            return [dict(row) for row in db.execute("""SELECT knowledge.id, knowledge.title, knowledge.content,
                knowledge.created_at AS createdAt, knowledge.updated_at AS updatedAt
                FROM project_knowledge AS knowledge
                JOIN requirement_projects AS project ON project.id = knowledge.project_id
                WHERE knowledge.project_id = ? AND project.deleted = 0
                ORDER BY knowledge.updated_at DESC, knowledge.rowid DESC""", (project_id,))]

    def save_project_knowledge(self, project_id, document_id, title, content, *, update, expected=None):
        timestamp = now()
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM requirement_projects WHERE id = ? AND deleted = 0", (project_id,)).fetchone():
                return None
            if update:
                row = db.execute("""SELECT title, content, updated_at AS updatedAt FROM project_knowledge
                    WHERE project_id = ? AND id = ?""", (project_id, document_id)).fetchone()
                if row is None:
                    return None
                if expected is not None and any(row[field] != expected[field] for field in row.keys()):
                    raise ValueError("整理期间原需求已被修改，请重新打开后再试。")
                db.execute("""UPDATE project_knowledge SET title = ?, content = ?, updated_at = ?
                    WHERE project_id = ? AND id = ?""", (title, content, timestamp, project_id, document_id))
            else:
                db.execute("""INSERT INTO project_knowledge (project_id, id, title, content, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?)""", (project_id, document_id, title, content, timestamp, timestamp))
            return dict(db.execute("""SELECT id, title, content, created_at AS createdAt, updated_at AS updatedAt
                FROM project_knowledge WHERE project_id = ? AND id = ?""", (project_id, document_id)).fetchone())

    def delete_project_knowledge(self, project_id, document_id):
        with self.connection() as db:
            return bool(db.execute("""DELETE FROM project_knowledge WHERE project_id = ? AND id = ?
                AND EXISTS (SELECT 1 FROM requirement_projects WHERE id = ? AND deleted = 0)""",
                (project_id, document_id, project_id)).rowcount)

    def archive_organization(self, area, project):
        with self.connection() as db:
            folders = db.execute("SELECT id, name FROM archive_folders WHERE area=? AND project=? ORDER BY name", (area, project))
            items = db.execute("""SELECT id, folder, name, length(content) AS size FROM archive_items
                WHERE area=? AND project=? ORDER BY name, id""", (area, project))
            return {"folders": [dict(row) for row in folders], "items": [dict(row) for row in items]}

    def create_archive_folder(self, area, project, folder, name):
        with self.connection() as db:
            db.execute("INSERT INTO archive_folders VALUES (?, ?, ?, ?)", (folder, area, project, name))

    def save_archive_item(self, area, project, item, folder, *, name=None, content=None):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if folder and not db.execute("SELECT 1 FROM archive_folders WHERE id=? AND area=? AND project=?",
                                         (folder, area, project)).fetchone():
                return False
            db.execute("""INSERT INTO archive_items (area, project, id, folder, name, content)
                VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(area, project, id) DO UPDATE SET folder=excluded.folder""",
                (area, project, item, folder or None, name, content))
            return True

    def archive_document(self, area, project, item):
        with self.connection() as db:
            return db.execute("SELECT name, content FROM archive_items WHERE area=? AND project=? AND id=? AND name IS NOT NULL",
                              (area, project, item)).fetchone()

    def delete_archive_item(self, area, project, item, *, document=False):
        with self.connection() as db:
            return db.execute("""DELETE FROM archive_items WHERE area=? AND project=? AND id=?
                AND (name IS NOT NULL)=?""", (area, project, item, document)).rowcount

    def delete_archive_folder(self, area, project, folder):
        with self.connection() as db:
            return db.execute("DELETE FROM archive_folders WHERE area=? AND project=? AND id=?", (area, project, folder)).rowcount

    def save_navigation_file(self, project_id, filename, content):
        with self.connection() as db:
            db.execute("""INSERT INTO project_navigation (project_id, filename, content) VALUES (?, ?, ?)
                ON CONFLICT(project_id) DO UPDATE SET filename = excluded.filename, content = excluded.content""",
                (project_id, filename, content))

    def save_project(self, project, update):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if update:
                return db.execute("UPDATE requirement_projects SET name = :name, prefix = :prefix, "
                                  "navigation = :navigation WHERE id = :id AND deleted = 0", project).rowcount
            return db.execute("INSERT INTO requirement_projects (id, name, prefix, navigation) "
                              "VALUES (:id, :name, :prefix, :navigation)",
                              project).rowcount

    def delete_project(self, project_id):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            for table in ("requirement_generation", "requirement_reviews"):
                if db.execute(f"SELECT 1 FROM {table} WHERE project_id = ? AND status = 'running'", (project_id,)).fetchone():
                    raise ValueError("项目有需求生成或评审任务正在运行，请完成后再删除。")
            for row in db.execute("SELECT document FROM runs WHERE status IN ('queued', 'running')"):
                run = json.loads(row["document"])
                if (run.get("executionProfile") or {}).get("projectId", "huange") == project_id:
                    raise ValueError("项目有排队或正在执行的批次，请完成后再删除。")
            return bool(db.execute("UPDATE requirement_projects SET deleted = 1 WHERE id = ? AND deleted = 0",
                                   (project_id,)).rowcount)

    def execution_profile(self, project_id):
        with self.connection() as db:
            row = db.execute("SELECT document FROM project_execution WHERE id = ?", (project_id,)).fetchone()
            return json.loads(row["document"]) if row else {}

    def save_execution_profile(self, project_id, profile):
        with self.connection() as db:
            db.execute("INSERT INTO project_execution VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET document = excluded.document",
                       (project_id, json.dumps(profile)))

    def station_defaults(self, user_id, computer, project_id):
        with self.connection() as db:
            row = db.execute("SELECT document FROM station_defaults WHERE user_id=? AND computer=? AND project_id=?",
                             (user_id, computer, project_id)).fetchone()
            return json.loads(row["document"]) if row else {}

    def save_station_defaults(self, user_id, computer, project_id, defaults):
        with self.connection() as db:
            db.execute("""INSERT INTO station_defaults VALUES (?, ?, ?, ?)
                          ON CONFLICT (user_id, computer, project_id) DO UPDATE SET document=excluded.document""",
                       (user_id, computer, project_id, json.dumps(defaults)))

    @staticmethod
    def requirement_generation(row):
        if row is None:
            return None
        return {"id": row["id"], "status": row["status"], "error": row["error"],
                "result": json.loads(row["result"]) if row["result"] else None}

    def get_requirement_generation(self, project_id):
        with self.connection() as db:
            row = db.execute("SELECT * FROM requirement_generation WHERE project_id = ?", (project_id,)).fetchone()
            return self.requirement_generation(row)

    def start_requirement_generation(self, project_id, job_id):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM requirement_generation WHERE project_id = ?", (project_id,)).fetchone()
            if row is not None and row["status"] == "running":
                return self.requirement_generation(row), False
            db.execute("""
                INSERT INTO requirement_generation VALUES (?, ?, 'running', NULL, NULL)
                ON CONFLICT(project_id) DO UPDATE SET id = excluded.id, status = 'running', result = NULL, error = NULL
            """, (project_id, job_id))
            return {"id": job_id, "status": "running", "error": None, "result": None}, True

    def finish_requirement_generation(self, project_id, job_id, *, result=None, error=None):
        with self.connection() as db:
            db.execute("""
                UPDATE requirement_generation SET status = ?, result = ?, error = ?
                WHERE project_id = ? AND id = ? AND status = 'running'
            """, ("failed" if error else "completed", json.dumps(result) if result is not None else None,
                  error, project_id, job_id))

    def delete_requirement_generation(self, project_id, job_id):
        with self.connection() as db:
            db.execute("DELETE FROM requirement_generation WHERE project_id = ? AND id = ?", (project_id, job_id))

    def get_requirement_review(self, user_id, project_id):
        with self.connection() as db:
            row = db.execute("SELECT * FROM requirement_reviews WHERE user_id = ? AND project_id = ?",
                             (user_id, project_id)).fetchone()
            return self.requirement_review(row)

    @staticmethod
    def requirement_review(row):
        job = Store.requirement_generation(row)
        if job and job["status"] != "completed":
            job["previousResult"] = job["result"]
            job["result"] = None
        return job

    def start_requirement_review(self, user_id, project_id, job_id):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            updated = db.execute("""
                INSERT INTO requirement_reviews VALUES (?, ?, ?, 'running', NULL, NULL)
                ON CONFLICT(user_id, project_id) DO UPDATE
                SET id = excluded.id, status = 'running', error = NULL
                WHERE requirement_reviews.status <> 'running'
            """, (user_id, project_id, job_id)).rowcount
            row = db.execute("SELECT * FROM requirement_reviews WHERE user_id = ? AND project_id = ?",
                             (user_id, project_id)).fetchone()
            return self.requirement_review(row), bool(updated)

    def finish_requirement_review(self, user_id, project_id, job_id, *, result=None, error=None):
        with self.connection() as db:
            db.execute("""
                UPDATE requirement_reviews SET status = ?, result = COALESCE(?, result), error = ?
                WHERE user_id = ? AND project_id = ? AND id = ? AND status = 'running'
            """, ("failed" if error else "completed", json.dumps(result) if result is not None else None,
                  error, user_id, project_id, job_id))

    @staticmethod
    def run(row):
        return {"status": row["status"], **json.loads(row["document"])} if row else None

    def runs(self):
        with self.connection() as db:
            return [self.run(row) for row in db.execute("SELECT * FROM runs ORDER BY rowid DESC")]

    def get_run(self, run_id):
        with self.connection() as db:
            return self.run(db.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone())

    def enqueue(self, run):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            profile = run.get("executionProfile") or {}
            if profile and not db.execute("SELECT 1 FROM requirement_projects WHERE id = ? AND deleted = 0",
                                          (profile["projectId"],)).fetchone():
                raise ValueError("项目已删除，请选择其他项目。")
            db.execute("INSERT INTO runs VALUES (?, ?, 'queued')", (run["id"], json.dumps(run)))

    def active_appium_run(self, station_id=None):
        with self.connection() as db:
            active = db.execute("SELECT document FROM runs WHERE status IN ('queued', 'running')")
            return any(case.get("engine") in ("pytest", "yaml")
                       for run in (json.loads(row["document"]) for row in active)
                       if run.get("stationId") == station_id for case in run["cases"])

    def active_device_run(self, serial, station_id=None):
        with self.connection() as db:
            active = db.execute("SELECT document FROM runs WHERE status IN ('queued', 'running')")
            return any(run.get("serial") == serial and run.get("stationId") == station_id
                       for run in (json.loads(row["document"]) for row in active))

    def active_case_run(self, case_id, source=None):
        with self.connection() as db:
            active = db.execute("SELECT document FROM runs WHERE status IN ('queued', 'running')")
            return any(case.get("id") == case_id or (source and case.get("source") == source)
                       for row in active for case in json.loads(row["document"])["cases"])

    def claim(self):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM runs WHERE status = 'queued' ORDER BY rowid LIMIT 1").fetchone()
            if row is None:
                return None
            run = self.run(row)
            run.pop("status")
            run["started"] = now()
            db.execute("UPDATE runs SET status = 'running', document = ? WHERE id = ?", (json.dumps(run), run["id"]))
            return run

    def finish(self, run, status, counts):
        run = {**run, "finished": now(), "counts": counts}
        with self.connection() as db:
            db.execute("UPDATE runs SET status = ?, document = ? WHERE id = ?", (status, json.dumps(run), run["id"]))

    def update_run(self, run_id, **fields):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT document FROM runs WHERE id = ? AND status = 'running'", (run_id,)).fetchone()
            if not row:
                return False
            state = json.loads(row["document"])
            db.execute("UPDATE runs SET document = ? WHERE id = ?", (json.dumps({**state, **fields}), run_id))
            return True

    def cancel(self, run_id):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM runs WHERE id = ? AND status = 'queued'", (run_id,)).fetchone()
            if row is None:
                return False
            run = self.run(row)
            run.pop("status")
            run["finished"] = now()
            db.execute("UPDATE runs SET status = 'cancelled', document = ? WHERE id = ?", (json.dumps(run), run_id))
            return True

    def recover(self):
        with self.connection() as db:
            db.execute("""
                UPDATE requirement_generation SET status = 'failed', error = ?
                WHERE status = 'running'
            """, ("工作台已重启，之前的生成任务已中断，请重新提交需求。",))
            db.execute("UPDATE requirement_reviews SET status = 'failed', error = ? WHERE status = 'running'",
                       ("工作台已重启，之前的评审已中断，请重新提交。",))
        for run in self.runs():
            if run.pop("status") == "running":
                self.finish(run, "interrupted", None)
