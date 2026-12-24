"""SQLite 存储。每个项目一个数据库，位于应用数据目录。外部 Agent 只通过 CLI 访问。"""
from __future__ import annotations

import hashlib
import sqlite3
import time
from pathlib import Path

SCHEMA_VERSION = 6

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 内容寻址的源文件快照：批注创建与编译时的文件内容，用于迁移定位
CREATE TABLE IF NOT EXISTS blobs (
  sha256  TEXT PRIMARY KEY,
  content BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS builds (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at    REAL NOT NULL,
  finished_at   REAL,
  status        TEXT NOT NULL CHECK (status IN ('running','ok','failed')),
  pdf_path      TEXT,
  synctex_path  TEXT,
  pdf_sha256    TEXT,
  file_hashes   TEXT,     -- JSON：{项目相对路径: sha256}，编译时各源文件的内容
  page_sizes    TEXT,     -- JSON：[[w,h], ...]
  command       TEXT,
  log_tail      TEXT,
  issues        TEXT      -- JSON：{errors: [...], undefined: [...]}
);

CREATE TABLE IF NOT EXISTS comments (
  id          TEXT PRIMARY KEY,           -- C001
  seq         INTEGER NOT NULL UNIQUE,
  body        TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN
                ('pending','in_progress','awaiting_review','resolved','needs_rework')),
  version     INTEGER NOT NULL DEFAULT 1,
  created_by  TEXT NOT NULL,
  created_at  REAL NOT NULL,
  updated_at  REAL NOT NULL,
  review      TEXT,                       -- JSON：审稿意见 {reviewer, no, round, response, by, where}，见 reviews.py
  change      TEXT                        -- JSON：针对一处修改时，这处修改的内容 {file, old_text, new_text, cut}
);

CREATE TABLE IF NOT EXISTS anchors (
  comment_id      TEXT PRIMARY KEY REFERENCES comments(id),
  kind            TEXT NOT NULL CHECK (kind IN ('text','region')),
  file            TEXT,
  line_start      INTEGER,
  line_end        INTEGER,
  char_start      INTEGER,               -- 源文件中的字符偏移
  char_end        INTEGER,
  selected_text   TEXT,                  -- 作者在 PDF 上选中的文字（框选可为空）
  source_text     TEXT,                  -- 对应的源码片段，迁移时以它为准
  context_before  TEXT,
  context_after   TEXT,
  file_sha256     TEXT,                  -- 定位所依据的源文件版本
  page            INTEGER,
  rects           TEXT,                  -- JSON：[[x0,y0,x1,y1], ...]，bp，左上原点
  rects_norm      TEXT,                  -- JSON：按页面尺寸归一化
  rect_source     TEXT,                  -- 'selection' 作者选区 | 'synctex' 近似
  build_id        INTEGER,
  locate_status   TEXT NOT NULL CHECK (locate_status IN ('ok','needs_confirm')),
  confidence      REAL NOT NULL,
  note            TEXT,
  candidates      TEXT                   -- JSON：待确认时的候选位置，仅供作者选择
);

CREATE TABLE IF NOT EXISTS anchor_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id  TEXT NOT NULL REFERENCES comments(id),
  at          REAL NOT NULL,
  before      TEXT NOT NULL,
  after       TEXT NOT NULL,
  reason      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS replies (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id  TEXT NOT NULL REFERENCES comments(id),
  actor       TEXT NOT NULL CHECK (actor IN ('author','agent')),
  agent_name  TEXT,
  text        TEXT NOT NULL,
  created_at  REAL NOT NULL,
  reply_to    INTEGER                  -- 针对哪一句：某条回复的 id，0 为批注本身，NULL 为没有指明
);

CREATE TABLE IF NOT EXISTS submissions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id  TEXT NOT NULL REFERENCES comments(id),
  revision    INTEGER NOT NULL,
  version     INTEGER NOT NULL,        -- 提交所基于的批注版本
  summary     TEXT,
  agent_name  TEXT,
  created_at  REAL NOT NULL,
  UNIQUE (comment_id, version)        -- 同一版本重复提交只记一次
);

CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          REAL NOT NULL,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  comment_id  TEXT,
  payload     TEXT
);
"""


def connect(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(path), timeout=10, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=10000")
    conn.executescript(SCHEMA)
    if "issues" not in {r[1] for r in conn.execute("PRAGMA table_info(builds)")}:  # v2 -> v3
        try:
            conn.execute("ALTER TABLE builds ADD COLUMN issues TEXT")
        except sqlite3.OperationalError:  # 另一个进程刚刚加过
            pass
    if "change" not in {r[1] for r in conn.execute("PRAGMA table_info(comments)")}:  # v3 -> v4
        try:
            conn.execute("ALTER TABLE comments ADD COLUMN change TEXT")
        except sqlite3.OperationalError:
            pass
    if "reply_to" not in {r[1] for r in conn.execute("PRAGMA table_info(replies)")}:  # v4 -> v5
        try:
            conn.execute("ALTER TABLE replies ADD COLUMN reply_to INTEGER")
        except sqlite3.OperationalError:
            pass
    if "review" not in {r[1] for r in conn.execute("PRAGMA table_info(comments)")}:  # v5 -> v6
        try:
            conn.execute("ALTER TABLE comments ADD COLUMN review TEXT")
        except sqlite3.OperationalError:
            pass
    conn.execute("UPDATE meta SET value = ? WHERE key = 'schema_version' AND CAST(value AS INTEGER) < ?",
                 (str(SCHEMA_VERSION), SCHEMA_VERSION))
    conn.execute(
        "INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)", (str(SCHEMA_VERSION),)
    )
    return conn


class Tx:
    """BEGIN IMMEDIATE 事务，避免两个 CLI 进程同时分配编号或重复提交。"""

    def __init__(self, conn: sqlite3.Connection):
        self.conn = conn

    def __enter__(self):
        self.conn.execute("BEGIN IMMEDIATE")
        return self.conn

    def __exit__(self, exc_type, *_):
        self.conn.execute("ROLLBACK" if exc_type else "COMMIT")
        return False


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def put_blob(conn: sqlite3.Connection, data: bytes) -> str:
    h = sha256_bytes(data)
    conn.execute("INSERT OR IGNORE INTO blobs(sha256, content) VALUES (?, ?)", (h, data))
    return h


def get_blob(conn: sqlite3.Connection, h: str) -> bytes | None:
    row = conn.execute("SELECT content FROM blobs WHERE sha256 = ?", (h,)).fetchone()
    return bytes(row[0]) if row else None


def now() -> float:
    return time.time()
