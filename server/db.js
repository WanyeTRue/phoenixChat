const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'uploads', 'emojis'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'uploads', 'files'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'uploads', 'avatars'), { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'phoenixchat.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    avatar_url TEXT DEFAULT '',
    avatar_color TEXT DEFAULT '#f97316',
    status TEXT DEFAULT 'online',
    custom_status TEXT DEFAULT '',
    bio TEXT DEFAULT '',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    icon_url TEXT DEFAULT '',
    icon_color TEXT DEFAULT '#ea580c',
    owner_id TEXT NOT NULL,
    invite_code TEXT UNIQUE NOT NULL,
    description TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS server_members (
    server_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT DEFAULT 'member',
    role_color TEXT DEFAULT '',
    nickname TEXT DEFAULT '',
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (server_id, user_id),
    FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS server_bans (
    server_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    reason TEXT DEFAULT '',
    banned_by TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (server_id, user_id),
    FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    server_id TEXT,
    name TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'text',
    category TEXT DEFAULT '文字频道',
    topic TEXT DEFAULT '',
    is_private INTEGER DEFAULT 0,
    slowmode_sec INTEGER DEFAULT 0,
    position INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS dm_members (
    channel_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (channel_id, user_id),
    FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    reply_to_id TEXT,
    attachments_json TEXT DEFAULT '[]',
    pinned INTEGER DEFAULT 0,
    edited_at INTEGER,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE,
    FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_messages_channel_created ON messages(channel_id, created_at);

  CREATE TABLE IF NOT EXISTS reactions (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(message_id, user_id, emoji),
    FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS custom_emojis (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    image_url TEXT NOT NULL,
    animated INTEGER DEFAULT 0,
    uploader_id TEXT,
    server_id TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS friends (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    friend_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    UNIQUE(user_id, friend_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (friend_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

// Safe migrations for existing Railway SQLite databases
function safeAddColumn(table, columnDef) {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
  } catch {
    // column already exists
  }
}
safeAddColumn('channels', 'is_private INTEGER DEFAULT 0');
safeAddColumn('channels', 'slowmode_sec INTEGER DEFAULT 0');

function newId() {
  return crypto.randomUUID();
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, key] = stored.split(':');
  if (!salt || !key) return false;
  const hash = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, 'hex');
  if (hash.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(hash, keyBuf);
}

function generateInviteCode() {
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function seedStarterEmojis() {
  const count = db.prepare('SELECT COUNT(*) as c FROM custom_emojis').get().c;
  if (count > 0) return;

  const starters = [
    {
      name: 'phoenix_fire',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="1" x2="1" y2="0"><stop offset="0%" stop-color="#ea580c"/><stop offset="60%" stop-color="#f97316"/><stop offset="100%" stop-color="#facc15"/></linearGradient></defs><path fill="url(#g)" d="M33 4c2 10-7 16-5 24 3-3 7-7 8-12 7 6 12 16 11 26-1 10-8 18-17 18-11 0-19-8-19-19 0-12 9-20 13-29 2-4 5-7 9-8z"/><path fill="#fef08a" d="M32 32c3 5 6 9 5 15-1 5-4 8-8 8-5 0-8-4-8-9 0-6 5-9 11-14z"/></svg>`
    },
    {
      name: 'gg_gold',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="60" height="60" x="2" y="2" rx="16" fill="#1c1917" stroke="#f59e0b" stroke-width="3"/><text x="32" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="900" font-size="28" fill="#fbbf24">GG</text></svg>`
    },
    {
      name: 'no_nitro',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="#18181b" stroke="#22c55e" stroke-width="4"/><text x="32" y="29" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="800" font-size="14" fill="#4ade80">FREE</text><text x="32" y="46" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="800" font-size="12" fill="#e4e4e7">¥0</text></svg>`
    },
    {
      name: 'party_cat',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path fill="#fb923c" d="M12 24 L18 8 L28 18 L36 18 L46 8 L52 24 C55 34 52 54 32 54 C12 54 9 34 12 24Z"/><circle cx="24" cy="34" r="3.5" fill="#18181b"/><circle cx="40" cy="34" r="3.5" fill="#18181b"/><path d="M27 42 Q32 47 37 42" stroke="#18181b" stroke-width="3" fill="none" stroke-linecap="round"/><polygon points="24,14 32,2 40,14" fill="#ef4444"/></svg>`
    },
    {
      name: 'ok_hand',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="58" height="58" x="3" y="3" rx="16" fill="#065f46"/><text x="32" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="900" font-size="26" fill="#ecfdf5">OK</text></svg>`
    },
    {
      name: 'plus_one',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="#ea580c"/><text x="32" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="900" font-size="28" fill="#fff">+1</text></svg>`
    }
  ];

  const insert = db.prepare(`
    INSERT OR IGNORE INTO custom_emojis (id, name, image_url, animated, uploader_id, server_id, created_at)
    VALUES (?, ?, ?, 0, NULL, NULL, ?)
  `);

  for (const s of starters) {
    const filename = `starter_${s.name}.svg`;
    const filePath = path.join(DATA_DIR, 'uploads', 'emojis', filename);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, s.svg, 'utf8');
    }
    insert.run(newId(), s.name, `/uploads/emojis/${filename}`, Date.now());
  }
}

seedStarterEmojis();

module.exports = {
  db,
  DATA_DIR,
  newId,
  hashPassword,
  verifyPassword,
  generateInviteCode
};
