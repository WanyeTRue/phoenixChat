const express = require('express');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const multer = require('multer');
const {
  db,
  DATA_DIR,
  newId,
  hashPassword,
  verifyPassword,
  generateInviteCode
} = require('./db');
const {
  broadcastAll,
  broadcastToChannel,
  broadcastToServer,
  sendToUser,
  getOnlineUserIds,
  getVoiceStateSnapshot
} = require('./ws');

const router = express.Router();

const AVATAR_COLORS = ['#ea580c', '#d97706', '#dc2626', '#059669', '#0284c7', '#e11d48', '#ca8a04', '#0d9488'];

// Slowmode tracker: Map<`${channelId}:${userId}`, lastTimestamp>
const slowmodeTracker = new Map();

function makeStorage(subDir) {
  return multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, path.join(DATA_DIR, 'uploads', subDir)),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase().slice(0, 12);
      cb(null, `${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`);
    }
  });
}

const uploadFiles = multer({
  storage: makeStorage('files'),
  limits: { fileSize: 100 * 1024 * 1024, files: 10 }
});

const uploadEmoji = multer({
  storage: makeStorage('emojis'),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 }
});

const uploadAvatar = multer({
  storage: makeStorage('avatars'),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 }
});

function sanitizeUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    display_name: u.display_name,
    avatar_url: u.avatar_url || '',
    avatar_color: u.avatar_color || '#ea580c',
    status: u.status || 'online',
    custom_status: u.custom_status || '',
    bio: u.bio || '',
    created_at: u.created_at
  };
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: '未登录，请先登录' });

  const session = db.prepare('SELECT user_id FROM sessions WHERE token = ?').get(token);
  if (!session) return res.status(401).json({ error: '登录已失效，请重新登录' });

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(session.user_id);
  if (!user) return res.status(401).json({ error: '用户不存在' });

  req.user = user;
  req.token = token;
  next();
}

function hydrateMessages(rows) {
  if (!rows.length) return [];
  const msgIds = rows.map(r => r.id);
  const placeholders = msgIds.map(() => '?').join(',');

  const reactionRows = db.prepare(`
    SELECT r.message_id, r.emoji, r.user_id, u.display_name
    FROM reactions r
    JOIN users u ON u.id = r.user_id
    WHERE r.message_id IN (${placeholders})
    ORDER BY r.created_at ASC
  `).all(...msgIds);

  const reactionsByMsg = new Map();
  for (const r of reactionRows) {
    if (!reactionsByMsg.has(r.message_id)) reactionsByMsg.set(r.message_id, new Map());
    const emojiMap = reactionsByMsg.get(r.message_id);
    if (!emojiMap.has(r.emoji)) {
      emojiMap.set(r.emoji, { emoji: r.emoji, count: 0, userIds: [], userNames: [] });
    }
    const entry = emojiMap.get(r.emoji);
    entry.count++;
    entry.userIds.push(r.user_id);
    entry.userNames.push(r.display_name);
  }

  const replyIds = [...new Set(rows.map(r => r.reply_to_id).filter(Boolean))];
  const replyMap = new Map();
  if (replyIds.length) {
    const rp = replyIds.map(() => '?').join(',');
    const replies = db.prepare(`
      SELECT m.id, m.content, u.display_name as author_name, u.avatar_color as author_color
      FROM messages m
      JOIN users u ON u.id = m.author_id
      WHERE m.id IN (${rp})
    `).all(...replyIds);
    for (const rep of replies) {
      replyMap.set(rep.id, {
        id: rep.id,
        author_name: rep.author_name,
        author_color: rep.author_color,
        content: rep.content.slice(0, 140)
      });
    }
  }

  return rows.map(r => {
    let attachments = [];
    try {
      attachments = JSON.parse(r.attachments_json || '[]');
    } catch {
      attachments = [];
    }
    const rMap = reactionsByMsg.get(r.id);
    return {
      id: r.id,
      channel_id: r.channel_id,
      author_id: r.author_id,
      author: {
        id: r.author_id,
        username: r.username,
        display_name: r.display_name,
        avatar_url: r.avatar_url || '',
        avatar_color: r.avatar_color || '#ea580c',
        role: r.member_role || 'member',
        role_color: r.role_color || ''
      },
      content: r.content,
      attachments,
      reply_to: r.reply_to_id ? (replyMap.get(r.reply_to_id) || { id: r.reply_to_id, deleted: true }) : null,
      pinned: Boolean(r.pinned),
      edited_at: r.edited_at,
      created_at: r.created_at,
      reactions: rMap ? Array.from(rMap.values()) : []
    };
  });
}

function getSingleHydratedMessage(messageId) {
  const row = db.prepare(`
    SELECT m.*, u.username, u.display_name, u.avatar_url, u.avatar_color,
           sm.role as member_role, sm.role_color as role_color
    FROM messages m
    JOIN users u ON u.id = m.author_id
    JOIN channels c ON c.id = m.channel_id
    LEFT JOIN server_members sm ON sm.server_id = c.server_id AND sm.user_id = m.author_id
    WHERE m.id = ?
  `).get(messageId);
  if (!row) return null;
  return hydrateMessages([row])[0];
}

// ==================== NETWORK & RTC ICE/TURN CONFIG ====================
router.get('/network-info', (req, res) => {
  const nets = os.networkInterfaces();
  const lanIps = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        lanIps.push(net.address);
      }
    }
  }
  const port = req.socket.localPort || Number(process.env.PORT) || 3000;
  res.json({ port, lanIps });
});

router.get('/rtc-config', authMiddleware, async (_req, res) => {
  const iceServers = [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    // Public OpenRelay TURN fallback for symmetric NATs (ports 80/443 TCP+UDP)
    {
      urls: [
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443',
        'turn:openrelay.metered.ca:443?transport=tcp'
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject'
    }
  ];

  // Optional custom Metered TURN API key or custom TURN env vars
  if (process.env.METERED_API_KEY && process.env.METERED_DOMAIN) {
    try {
      const r = await fetch(`https://${process.env.METERED_DOMAIN}/api/v1/turn/credentials?apiKey=${encodeURIComponent(process.env.METERED_API_KEY)}`);
      if (r.ok) {
        const customIce = await r.json();
        if (Array.isArray(customIce) && customIce.length) {
          return res.json({ iceServers: [...customIce, ...iceServers.slice(0, 2)] });
        }
      }
    } catch {}
  }

  if (process.env.TURN_URLS) {
    iceServers.unshift({
      urls: process.env.TURN_URLS.split(',').map(s => s.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || undefined,
      credential: process.env.TURN_CREDENTIAL || undefined
    });
  }

  res.json({ iceServers });
});

// ==================== AUTH (NO AUTO-JOINING ANYONE ELSE'S SERVER!) ====================
router.post('/auth/register', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const displayName = String(req.body.display_name || req.body.username || '').trim();
  const password = String(req.body.password || '');

  if (!/^[a-z0-9_.-]{2,24}$/.test(username)) {
    return res.status(400).json({ error: '用户名需为 2-24 位字母、数字、下划线或点' });
  }
  if (password.length < 4) {
    return res.status(400).json({ error: '密码至少需要 4 位' });
  }
  if (!displayName || displayName.length > 32) {
    return res.status(400).json({ error: '昵称需为 1-32 个字符' });
  }

  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (exists) {
    return res.status(409).json({ error: '该用户名已被注册' });
  }

  const userId = newId();
  const now = Date.now();
  const color = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
  db.prepare(`
    INSERT INTO users (id, username, display_name, password_hash, avatar_color, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'online', ?)
  `).run(userId, username, displayName, hashPassword(password), color, now);

  // NOTE: Just like Discord, newly registered users do NOT auto-join anyone's server!
  // They can create their own private server or join via an invite link/code.

  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, userId, now);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  res.json({ token, user: sanitizeUser(user) });
});

router.post('/auth/login', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: '用户名或密码错误' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, user.id, Date.now());
  res.json({ token, user: sanitizeUser(user) });
});

router.post('/auth/logout', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  res.json({ ok: true });
});

router.get('/auth/me', authMiddleware, (req, res) => {
  res.json({
    user: sanitizeUser(req.user),
    onlineUsers: getOnlineUserIds(),
    voiceRooms: getVoiceStateSnapshot()
  });
});

router.patch('/auth/profile', authMiddleware, (req, res) => {
  const display_name = req.body.display_name !== undefined ? String(req.body.display_name).trim().slice(0, 32) : req.user.display_name;
  const custom_status = req.body.custom_status !== undefined ? String(req.body.custom_status).trim().slice(0, 80) : req.user.custom_status;
  const bio = req.body.bio !== undefined ? String(req.body.bio).trim().slice(0, 300) : req.user.bio;
  const status = ['online', 'idle', 'dnd', 'offline'].includes(req.body.status) ? req.body.status : req.user.status;

  if (!display_name) return res.status(400).json({ error: '昵称不能为空' });

  db.prepare('UPDATE users SET display_name = ?, custom_status = ?, bio = ?, status = ? WHERE id = ?')
    .run(display_name, custom_status, bio, status, req.user.id);

  const updated = sanitizeUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id));
  broadcastAll({ type: 'user_updated', user: updated });
  res.json({ user: updated });
});

router.post('/auth/avatar', authMiddleware, uploadAvatar.single('avatar'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '请选择头像图片' });
  const avatarUrl = `/uploads/avatars/${req.file.filename}`;
  db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').run(avatarUrl, req.user.id);
  const updated = sanitizeUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id));
  broadcastAll({ type: 'user_updated', user: updated });
  res.json({ user: updated });
});

// ==================== INVITE PREVIEW (PUBLIC) ====================
router.get('/invites/:code', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const server = db.prepare('SELECT id, name, icon_color, description, invite_code FROM servers WHERE invite_code = ?').get(code);
  if (!server) return res.status(404).json({ error: '邀请链接无效或已失效' });
  const memberCount = db.prepare('SELECT COUNT(*) as c FROM server_members WHERE server_id = ?').get(server.id).c;
  res.json({ invite: { ...server, memberCount } });
});

// ==================== SERVERS (INVITE-ONLY) ====================
router.get('/servers', authMiddleware, (req, res) => {
  const servers = db.prepare(`
    SELECT s.*, sm.role as my_role
    FROM servers s
    JOIN server_members sm ON sm.server_id = s.id
    WHERE sm.user_id = ?
    ORDER BY s.created_at ASC
  `).all(req.user.id);
  res.json({ servers });
});

router.post('/servers', authMiddleware, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 48);
  const description = String(req.body.description || '').trim().slice(0, 200);
  if (!name) return res.status(400).json({ error: '请输入服务器名称' });

  const serverId = newId();
  const now = Date.now();
  const color = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
  const inviteCode = generateInviteCode();

  db.prepare(`
    INSERT INTO servers (id, name, icon_color, owner_id, invite_code, description, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(serverId, name, color, req.user.id, inviteCode, description, now);

  db.prepare(`
    INSERT INTO server_members (server_id, user_id, role, role_color, joined_at)
    VALUES (?, ?, 'owner', '#fb923c', ?)
  `).run(serverId, req.user.id, now);

  const starterChannels = [
    { name: '综合讨论', type: 'text', category: '文字频道', topic: '仅受邀成员可见 · 无字数限制 · 支持全局自制表情包', pos: 0 },
    { name: '公告通知', type: 'announcement', category: '文字频道', topic: '重要消息与公告', pos: 1 },
    { name: '开黑语音 1', type: 'voice', category: '语音频道', topic: '语音、视频与 1080p 屏幕共享', pos: 2 },
    { name: '放映厅 / 屏幕共享', type: 'voice', category: '语音频道', topic: '一起看电影或直播游戏画面', pos: 3 }
  ];
  const insertCh = db.prepare(`
    INSERT INTO channels (id, server_id, name, type, category, topic, is_private, slowmode_sec, position, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
  `);
  for (const ch of starterChannels) {
    insertCh.run(newId(), serverId, ch.name, ch.type, ch.category, ch.topic, ch.pos, now);
  }

  const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId);
  res.json({ server: { ...server, my_role: 'owner' } });
});

router.patch('/servers/:serverId', authMiddleware, (req, res) => {
  const { serverId } = req.params;
  const member = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, req.user.id);
  if (!member || !['owner', 'admin'].includes(member.role)) {
    return res.status(403).json({ error: '仅群主或管理员可修改服务器设置' });
  }
  const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId);
  if (!server) return res.status(404).json({ error: '服务器不存在' });

  const name = req.body.name !== undefined ? String(req.body.name).trim().slice(0, 48) : server.name;
  const description = req.body.description !== undefined ? String(req.body.description).trim().slice(0, 200) : server.description;
  const icon_color = req.body.icon_color !== undefined ? String(req.body.icon_color).trim().slice(0, 20) : server.icon_color;
  if (!name) return res.status(400).json({ error: '服务器名称不能为空' });

  db.prepare('UPDATE servers SET name = ?, description = ?, icon_color = ? WHERE id = ?')
    .run(name, description, icon_color, serverId);

  const updated = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId);
  broadcastToServer(serverId, { type: 'server_updated', server: updated });
  res.json({ server: updated });
});

router.post('/servers/:serverId/invite/reset', authMiddleware, (req, res) => {
  const { serverId } = req.params;
  const member = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, req.user.id);
  if (!member || !['owner', 'admin'].includes(member.role)) {
    return res.status(403).json({ error: '仅群主或管理员可重置邀请码' });
  }
  const nextCode = generateInviteCode();
  db.prepare('UPDATE servers SET invite_code = ? WHERE id = ?').run(nextCode, serverId);
  const updated = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId);
  broadcastToServer(serverId, { type: 'server_updated', server: updated });
  res.json({ invite_code: nextCode });
});

router.post('/servers/join', authMiddleware, (req, res) => {
  const raw = String(req.body.invite_code || '').trim();
  // Support pasting either raw code OR full invite URL (?invite=XXXX)
  const urlMatch = raw.match(/[?&]invite=([A-Za-z0-9_-]+)/i);
  const code = (urlMatch ? urlMatch[1] : raw).toUpperCase();
  if (!code) return res.status(400).json({ error: '请输入邀请码或邀请链接' });

  const server = db.prepare('SELECT * FROM servers WHERE invite_code = ?').get(code);
  if (!server) return res.status(404).json({ error: '邀请码无效或已失效' });

  const banned = db.prepare('SELECT 1 FROM server_bans WHERE server_id = ? AND user_id = ?').get(server.id, req.user.id);
  if (banned) return res.status(403).json({ error: '你已被该服务器封禁，无法加入' });

  db.prepare(`
    INSERT OR IGNORE INTO server_members (server_id, user_id, role, joined_at)
    VALUES (?, ?, 'member', ?)
  `).run(server.id, req.user.id, Date.now());

  const membership = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(server.id, req.user.id);
  broadcastToServer(server.id, { type: 'server_members_updated', serverId: server.id });
  res.json({ server: { ...server, my_role: membership?.role || 'member' } });
});

router.post('/servers/:serverId/leave', authMiddleware, (req, res) => {
  const { serverId } = req.params;
  const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId);
  if (!server) return res.status(404).json({ error: '服务器不存在' });
  if (server.owner_id === req.user.id) {
    return res.status(400).json({ error: '群主不能直接退出，请在服务器设置中解散服务器' });
  }
  db.prepare('DELETE FROM server_members WHERE server_id = ? AND user_id = ?').run(serverId, req.user.id);
  broadcastToServer(serverId, { type: 'server_members_updated', serverId });
  res.json({ ok: true });
});

router.delete('/servers/:serverId', authMiddleware, (req, res) => {
  const { serverId } = req.params;
  const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId);
  if (!server) return res.status(404).json({ error: '服务器不存在' });
  if (server.owner_id !== req.user.id) {
    return res.status(403).json({ error: '只有群主可以解散服务器' });
  }
  broadcastToServer(serverId, { type: 'server_removed', serverId, reason: '服务器已被群主解散' });
  db.prepare('DELETE FROM servers WHERE id = ?').run(serverId);
  res.json({ ok: true });
});

router.get('/servers/:serverId/details', authMiddleware, (req, res) => {
  const { serverId } = req.params;
  const member = db.prepare('SELECT * FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, req.user.id);
  if (!member) return res.status(403).json({ error: '你不是该服务器成员，需要邀请才能加入' });

  const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId);
  const allChannels = db.prepare('SELECT * FROM channels WHERE server_id = ? ORDER BY position ASC, created_at ASC').all(serverId);
  const isStaff = ['owner', 'admin', 'mod'].includes(member.role);
  const channels = allChannels.filter(c => !c.is_private || isStaff);

  const members = db.prepare(`
    SELECT u.id, u.username, u.display_name, u.avatar_url, u.avatar_color, u.status, u.custom_status, u.bio,
           sm.role, sm.role_color, sm.nickname, sm.joined_at
    FROM server_members sm
    JOIN users u ON u.id = sm.user_id
    WHERE sm.server_id = ?
    ORDER BY CASE sm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'mod' THEN 2 ELSE 3 END, u.display_name ASC
  `).all(serverId);

  res.json({ server: { ...server, my_role: member.role }, channels, members, myRole: member.role });
});

// ==================== ROLES, KICK & BAN ====================
const ROLE_RANK = { owner: 3, admin: 2, mod: 1, member: 0 };

router.patch('/servers/:serverId/members/:userId/role', authMiddleware, (req, res) => {
  const { serverId, userId } = req.params;
  const actor = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, req.user.id);
  const target = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, userId);
  if (!actor || !target) return res.status(404).json({ error: '成员不存在' });
  if (ROLE_RANK[actor.role] < ROLE_RANK.admin || ROLE_RANK[actor.role] <= ROLE_RANK[target.role]) {
    return res.status(403).json({ error: '权限不足' });
  }
  const newRole = ['admin', 'mod', 'member'].includes(req.body.role) ? req.body.role : target.role;
  const roleColors = { admin: '#f59e0b', mod: '#38bdf8', member: '' };
  const roleColor = req.body.role_color !== undefined ? String(req.body.role_color).slice(0, 20) : roleColors[newRole];

  db.prepare('UPDATE server_members SET role = ?, role_color = ? WHERE server_id = ? AND user_id = ?')
    .run(newRole, roleColor, serverId, userId);
  broadcastToServer(serverId, { type: 'server_members_updated', serverId });
  res.json({ ok: true });
});

router.post('/servers/:serverId/members/:userId/kick', authMiddleware, (req, res) => {
  const { serverId, userId } = req.params;
  const actor = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, req.user.id);
  const target = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, userId);
  if (!actor || !target) return res.status(404).json({ error: '成员不存在' });
  if (ROLE_RANK[actor.role] < ROLE_RANK.mod || ROLE_RANK[actor.role] <= ROLE_RANK[target.role]) {
    return res.status(403).json({ error: '权限不足' });
  }
  db.prepare('DELETE FROM server_members WHERE server_id = ? AND user_id = ?').run(serverId, userId);
  sendToUser(userId, { type: 'server_removed', serverId, reason: '你已被移出该服务器' });
  broadcastToServer(serverId, { type: 'server_members_updated', serverId });
  res.json({ ok: true });
});

router.post('/servers/:serverId/members/:userId/ban', authMiddleware, (req, res) => {
  const { serverId, userId } = req.params;
  const actor = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, req.user.id);
  const target = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, userId);
  if (!actor || !target) return res.status(404).json({ error: '成员不存在' });
  if (ROLE_RANK[actor.role] < ROLE_RANK.admin || ROLE_RANK[actor.role] <= ROLE_RANK[target.role]) {
    return res.status(403).json({ error: '权限不足' });
  }
  db.prepare('INSERT OR REPLACE INTO server_bans (server_id, user_id, reason, banned_by, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(serverId, userId, String(req.body.reason || '').slice(0, 120), req.user.id, Date.now());
  db.prepare('DELETE FROM server_members WHERE server_id = ? AND user_id = ?').run(serverId, userId);
  sendToUser(userId, { type: 'server_removed', serverId, reason: '你已被该服务器封禁' });
  broadcastToServer(serverId, { type: 'server_members_updated', serverId });
  res.json({ ok: true });
});

router.get('/servers/:serverId/bans', authMiddleware, (req, res) => {
  const { serverId } = req.params;
  const actor = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, req.user.id);
  if (!actor || ROLE_RANK[actor.role] < ROLE_RANK.admin) return res.status(403).json({ error: '权限不足' });
  const bans = db.prepare(`
    SELECT b.*, u.username, u.display_name
    FROM server_bans b JOIN users u ON u.id = b.user_id
    WHERE b.server_id = ?
  `).all(serverId);
  res.json({ bans });
});

router.delete('/servers/:serverId/bans/:userId', authMiddleware, (req, res) => {
  const { serverId, userId } = req.params;
  const actor = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, req.user.id);
  if (!actor || ROLE_RANK[actor.role] < ROLE_RANK.admin) return res.status(403).json({ error: '权限不足' });
  db.prepare('DELETE FROM server_bans WHERE server_id = ? AND user_id = ?').run(serverId, userId);
  res.json({ ok: true });
});

// ==================== CHANNELS ====================
router.post('/servers/:serverId/channels', authMiddleware, (req, res) => {
  const { serverId } = req.params;
  const member = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, req.user.id);
  if (!member || !['owner', 'admin', 'mod'].includes(member.role)) {
    return res.status(403).json({ error: '仅群主/管理员可创建频道' });
  }

  const name = String(req.body.name || '').trim().slice(0, 40);
  const type = ['text', 'voice', 'announcement'].includes(req.body.type) ? req.body.type : 'text';
  const category = String(req.body.category || (type === 'voice' ? '语音频道' : '文字频道')).trim().slice(0, 32);
  const topic = String(req.body.topic || '').trim().slice(0, 200);
  const isPrivate = req.body.is_private ? 1 : 0;
  const slowmodeSec = Math.min(Math.max(Number(req.body.slowmode_sec) || 0, 0), 3600);
  if (!name) return res.status(400).json({ error: '请输入频道名称' });

  const posRow = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 as nextPos FROM channels WHERE server_id = ?').get(serverId);
  const chId = newId();
  db.prepare(`
    INSERT INTO channels (id, server_id, name, type, category, topic, is_private, slowmode_sec, position, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(chId, serverId, name, type, category, topic, isPrivate, slowmodeSec, posRow.nextPos, Date.now());

  const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(chId);
  broadcastToServer(serverId, { type: 'channel_created', serverId, channel });
  res.json({ channel });
});

router.patch('/channels/:channelId', authMiddleware, (req, res) => {
  const ch = db.prepare('SELECT * FROM channels WHERE id = ?').get(req.params.channelId);
  if (!ch || !ch.server_id) return res.status(404).json({ error: '频道不存在' });

  const member = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(ch.server_id, req.user.id);
  if (!member || !['owner', 'admin'].includes(member.role)) return res.status(403).json({ error: '仅管理员可编辑频道' });

  const name = req.body.name !== undefined ? String(req.body.name).trim().slice(0, 40) : ch.name;
  const topic = req.body.topic !== undefined ? String(req.body.topic).trim().slice(0, 200) : ch.topic;
  const isPrivate = req.body.is_private !== undefined ? (req.body.is_private ? 1 : 0) : ch.is_private;
  const slowmodeSec = req.body.slowmode_sec !== undefined ? Math.min(Math.max(Number(req.body.slowmode_sec) || 0, 0), 3600) : ch.slowmode_sec;

  db.prepare('UPDATE channels SET name = ?, topic = ?, is_private = ?, slowmode_sec = ? WHERE id = ?')
    .run(name, topic, isPrivate, slowmodeSec, ch.id);
  const updated = db.prepare('SELECT * FROM channels WHERE id = ?').get(ch.id);
  broadcastToServer(ch.server_id, { type: 'channel_updated', serverId: ch.server_id, channel: updated });
  res.json({ channel: updated });
});

router.delete('/channels/:channelId', authMiddleware, (req, res) => {
  const ch = db.prepare('SELECT * FROM channels WHERE id = ?').get(req.params.channelId);
  if (!ch || !ch.server_id) return res.status(404).json({ error: '频道不存在' });

  const member = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(ch.server_id, req.user.id);
  if (!member || !['owner', 'admin'].includes(member.role)) {
    return res.status(403).json({ error: '仅管理员可删除频道' });
  }

  db.prepare('DELETE FROM channels WHERE id = ?').run(ch.id);
  broadcastToServer(ch.server_id, { type: 'channel_deleted', serverId: ch.server_id, channelId: ch.id });
  res.json({ ok: true });
});

// ==================== FRIENDS SYSTEM ====================
router.get('/friends', authMiddleware, (req, res) => {
  const accepted = db.prepare(`
    SELECT f.id as rel_id, u.id, u.username, u.display_name, u.avatar_url, u.avatar_color, u.status, u.custom_status
    FROM friends f
    JOIN users u ON u.id = CASE WHEN f.user_id = ? THEN f.friend_id ELSE f.user_id END
    WHERE (f.user_id = ? OR f.friend_id = ?) AND f.status = 'accepted'
    ORDER BY u.display_name ASC
  `).all(req.user.id, req.user.id, req.user.id);

  const incoming = db.prepare(`
    SELECT f.id as rel_id, f.created_at, u.id, u.username, u.display_name, u.avatar_url, u.avatar_color
    FROM friends f
    JOIN users u ON u.id = f.user_id
    WHERE f.friend_id = ? AND f.status = 'pending'
    ORDER BY f.created_at DESC
  `).all(req.user.id);

  const outgoing = db.prepare(`
    SELECT f.id as rel_id, f.created_at, u.id, u.username, u.display_name, u.avatar_url, u.avatar_color
    FROM friends f
    JOIN users u ON u.id = f.friend_id
    WHERE f.user_id = ? AND f.status = 'pending'
    ORDER BY f.created_at DESC
  `).all(req.user.id);

  res.json({ accepted, incoming, outgoing });
});

router.post('/friends/request', authMiddleware, (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const target = username
    ? db.prepare('SELECT id, username, display_name FROM users WHERE username = ?').get(username)
    : db.prepare('SELECT id, username, display_name FROM users WHERE id = ?').get(String(req.body.userId || ''));

  if (!target) return res.status(404).json({ error: '找不到该用户名' });
  if (target.id === req.user.id) return res.status(400).json({ error: '不能添加自己为好友' });

  const existing = db.prepare(`
    SELECT * FROM friends
    WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)
  `).get(req.user.id, target.id, target.id, req.user.id);

  if (existing) {
    if (existing.status === 'accepted') return res.status(409).json({ error: '你们已经是好友了' });
    if (existing.friend_id === req.user.id) {
      db.prepare("UPDATE friends SET status = 'accepted' WHERE id = ?").run(existing.id);
      sendToUser(target.id, { type: 'friends_updated' });
      return res.json({ status: 'accepted', message: `已自动通过 ${target.display_name} 的好友申请` });
    }
    return res.status(409).json({ error: '已经发送过好友申请了' });
  }

  db.prepare("INSERT INTO friends (id, user_id, friend_id, status, created_at) VALUES (?, ?, ?, 'pending', ?)")
    .run(newId(), req.user.id, target.id, Date.now());

  sendToUser(target.id, { type: 'friends_updated', from: req.user.display_name });
  res.json({ status: 'pending', message: `已向 ${target.display_name} 发送好友申请` });
});

router.post('/friends/:relId/accept', authMiddleware, (req, res) => {
  const rel = db.prepare('SELECT * FROM friends WHERE id = ? AND friend_id = ?').get(req.params.relId, req.user.id);
  if (!rel) return res.status(404).json({ error: '好友申请不存在' });
  db.prepare("UPDATE friends SET status = 'accepted' WHERE id = ?").run(rel.id);
  sendToUser(rel.user_id, { type: 'friends_updated' });
  res.json({ ok: true });
});

router.delete('/friends/:relId', authMiddleware, (req, res) => {
  const rel = db.prepare('SELECT * FROM friends WHERE id = ? AND (user_id = ? OR friend_id = ?)').get(req.params.relId, req.user.id, req.user.id);
  if (!rel) return res.status(404).json({ error: '关系不存在' });
  const otherId = rel.user_id === req.user.id ? rel.friend_id : rel.user_id;
  db.prepare('DELETE FROM friends WHERE id = ?').run(rel.id);
  sendToUser(otherId, { type: 'friends_updated' });
  res.json({ ok: true });
});

// ==================== DIRECT MESSAGES ====================
router.get('/users/search', authMiddleware, (req, res) => {
  const q = String(req.query.q || '').trim();
  const rows = q
    ? db.prepare(`
        SELECT id, username, display_name, avatar_url, avatar_color, status, custom_status
        FROM users
        WHERE id != ? AND (username LIKE ? OR display_name LIKE ?)
        LIMIT 20
      `).all(req.user.id, `%${q}%`, `%${q}%`)
    : db.prepare(`
        SELECT id, username, display_name, avatar_url, avatar_color, status, custom_status
        FROM users
        WHERE id != ?
        ORDER BY created_at DESC
        LIMIT 20
      `).all(req.user.id);
  res.json({ users: rows });
});

router.get('/dms', authMiddleware, (req, res) => {
  const dms = db.prepare(`
    SELECT c.id, c.created_at,
           u.id as peer_id, u.username as peer_username, u.display_name as peer_display_name,
           u.avatar_url as peer_avatar_url, u.avatar_color as peer_avatar_color,
           u.status as peer_status, u.custom_status as peer_custom_status
    FROM channels c
    JOIN dm_members m1 ON m1.channel_id = c.id AND m1.user_id = ?
    JOIN dm_members m2 ON m2.channel_id = c.id AND m2.user_id != ?
    JOIN users u ON u.id = m2.user_id
    WHERE c.type = 'dm'
    ORDER BY c.created_at DESC
  `).all(req.user.id, req.user.id);
  res.json({ dms });
});

router.post('/dms', authMiddleware, (req, res) => {
  const targetUserId = String(req.body.userId || '').trim();
  if (!targetUserId || targetUserId === req.user.id) {
    return res.status(400).json({ error: '无效的私信对象' });
  }
  const peer = db.prepare('SELECT id, username, display_name, avatar_url, avatar_color, status, custom_status FROM users WHERE id = ?').get(targetUserId);
  if (!peer) return res.status(404).json({ error: '用户不存在' });

  const existing = db.prepare(`
    SELECT c.id FROM channels c
    JOIN dm_members m1 ON m1.channel_id = c.id AND m1.user_id = ?
    JOIN dm_members m2 ON m2.channel_id = c.id AND m2.user_id = ?
    WHERE c.type = 'dm'
  `).get(req.user.id, targetUserId);

  if (existing) {
    return res.json({ channelId: existing.id, peer });
  }

  const chId = newId();
  const now = Date.now();
  db.prepare(`INSERT INTO channels (id, server_id, name, type, category, topic, is_private, slowmode_sec, position, created_at) VALUES (?, NULL, ?, 'dm', '私信', '', 0, 0, 0, ?)`)
    .run(chId, `dm-${peer.username}`, now);
  db.prepare('INSERT INTO dm_members (channel_id, user_id) VALUES (?, ?)').run(chId, req.user.id);
  db.prepare('INSERT INTO dm_members (channel_id, user_id) VALUES (?, ?)').run(chId, targetUserId);

  sendToUser(targetUserId, { type: 'dms_updated' });
  res.json({ channelId: chId, peer });
});

// ==================== MESSAGES (UNLIMITED LENGTH!) ====================
function canAccessChannel(userId, channelId) {
  const ch = db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId);
  if (!ch) return null;
  if (ch.server_id) {
    const m = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(ch.server_id, userId);
    if (!m) return null;
    if (ch.is_private && !['owner', 'admin', 'mod'].includes(m.role)) return null;
    return { ...ch, memberRole: m.role };
  } else {
    const m = db.prepare('SELECT 1 FROM dm_members WHERE channel_id = ? AND user_id = ?').get(channelId, userId);
    return m ? { ...ch, memberRole: 'member' } : null;
  }
}

router.get('/channels/:channelId/messages', authMiddleware, (req, res) => {
  const ch = canAccessChannel(req.user.id, req.params.channelId);
  if (!ch) return res.status(403).json({ error: '无权访问该频道' });

  const limit = Math.min(Math.max(Number(req.query.limit) || 60, 1), 150);
  const before = req.query.before ? Number(req.query.before) : null;

  const rows = before
    ? db.prepare(`
        SELECT m.*, u.username, u.display_name, u.avatar_url, u.avatar_color,
               sm.role as member_role, sm.role_color as role_color
        FROM messages m
        JOIN users u ON u.id = m.author_id
        LEFT JOIN server_members sm ON sm.server_id = ? AND sm.user_id = m.author_id
        WHERE m.channel_id = ? AND m.created_at < ?
        ORDER BY m.created_at DESC
        LIMIT ?
      `).all(ch.server_id || '', ch.id, before, limit)
    : db.prepare(`
        SELECT m.*, u.username, u.display_name, u.avatar_url, u.avatar_color,
               sm.role as member_role, sm.role_color as role_color
        FROM messages m
        JOIN users u ON u.id = m.author_id
        LEFT JOIN server_members sm ON sm.server_id = ? AND sm.user_id = m.author_id
        WHERE m.channel_id = ?
        ORDER BY m.created_at DESC
        LIMIT ?
      `).all(ch.server_id || '', ch.id, limit);

  rows.reverse();
  res.json({ messages: hydrateMessages(rows), hasMore: rows.length === limit });
});

router.get('/channels/:channelId/pins', authMiddleware, (req, res) => {
  const ch = canAccessChannel(req.user.id, req.params.channelId);
  if (!ch) return res.status(403).json({ error: '无权访问该频道' });

  const rows = db.prepare(`
    SELECT m.*, u.username, u.display_name, u.avatar_url, u.avatar_color,
           sm.role as member_role, sm.role_color as role_color
    FROM messages m
    JOIN users u ON u.id = m.author_id
    LEFT JOIN server_members sm ON sm.server_id = ? AND sm.user_id = m.author_id
    WHERE m.channel_id = ? AND m.pinned = 1
    ORDER BY m.created_at DESC
  `).all(ch.server_id || '', ch.id);

  res.json({ messages: hydrateMessages(rows) });
});

router.get('/channels/:channelId/search', authMiddleware, (req, res) => {
  const ch = canAccessChannel(req.user.id, req.params.channelId);
  if (!ch) return res.status(403).json({ error: '无权访问该频道' });

  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ messages: [] });

  const rows = db.prepare(`
    SELECT m.*, u.username, u.display_name, u.avatar_url, u.avatar_color,
           sm.role as member_role, sm.role_color as role_color
    FROM messages m
    JOIN users u ON u.id = m.author_id
    LEFT JOIN server_members sm ON sm.server_id = ? AND sm.user_id = m.author_id
    WHERE m.channel_id = ? AND m.content LIKE ?
    ORDER BY m.created_at DESC
    LIMIT 50
  `).all(ch.server_id || '', ch.id, `%${q}%`);

  res.json({ messages: hydrateMessages(rows) });
});

router.post('/channels/:channelId/messages', authMiddleware, (req, res) => {
  const ch = canAccessChannel(req.user.id, req.params.channelId);
  if (!ch) return res.status(403).json({ error: '无权在该频道发言' });

  if (ch.type === 'announcement' && !['owner', 'admin', 'mod'].includes(ch.memberRole)) {
    return res.status(403).json({ error: '公告频道仅群主和管理员可发言' });
  }

  if (ch.slowmode_sec > 0 && !['owner', 'admin', 'mod'].includes(ch.memberRole)) {
    const key = `${ch.id}:${req.user.id}`;
    const last = slowmodeTracker.get(key) || 0;
    const wait = Math.ceil((last + ch.slowmode_sec * 1000 - Date.now()) / 1000);
    if (wait > 0) {
      return res.status(429).json({ error: `慢速模式已开启，请 ${wait} 秒后再发` });
    }
    slowmodeTracker.set(key, Date.now());
  }

  const content = String(req.body.content || '');
  const attachments = Array.isArray(req.body.attachments) ? req.body.attachments : [];
  const replyToId = req.body.reply_to_id || null;

  if (!content.trim() && attachments.length === 0) {
    return res.status(400).json({ error: '消息内容不能为空' });
  }

  const msgId = newId();
  const now = Date.now();
  db.prepare(`
    INSERT INTO messages (id, channel_id, author_id, content, reply_to_id, attachments_json, pinned, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `).run(msgId, ch.id, req.user.id, content, replyToId, JSON.stringify(attachments), now);

  const hydrated = getSingleHydratedMessage(msgId);
  broadcastToChannel(ch.id, { type: 'message_create', message: hydrated });
  res.json({ message: hydrated });
});

router.patch('/messages/:messageId', authMiddleware, (req, res) => {
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(req.params.messageId);
  if (!msg) return res.status(404).json({ error: '消息不存在' });
  if (msg.author_id !== req.user.id) return res.status(403).json({ error: '只能编辑自己的消息' });

  const content = String(req.body.content || '');
  if (!content.trim()) return res.status(400).json({ error: '内容不能为空' });

  db.prepare('UPDATE messages SET content = ?, edited_at = ? WHERE id = ?').run(content, Date.now(), msg.id);
  const hydrated = getSingleHydratedMessage(msg.id);
  broadcastToChannel(msg.channel_id, { type: 'message_update', message: hydrated });
  res.json({ message: hydrated });
});

router.delete('/messages/:messageId', authMiddleware, (req, res) => {
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(req.params.messageId);
  if (!msg) return res.status(404).json({ error: '消息不存在' });

  const ch = db.prepare('SELECT * FROM channels WHERE id = ?').get(msg.channel_id);
  let allowed = msg.author_id === req.user.id;
  if (!allowed && ch && ch.server_id) {
    const member = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(ch.server_id, req.user.id);
    if (member && ['owner', 'admin', 'mod'].includes(member.role)) allowed = true;
  }
  if (!allowed) return res.status(403).json({ error: '无权删除该消息' });

  db.prepare('DELETE FROM messages WHERE id = ?').run(msg.id);
  broadcastToChannel(msg.channel_id, { type: 'message_delete', channelId: msg.channel_id, messageId: msg.id });
  res.json({ ok: true });
});

router.post('/messages/:messageId/pin', authMiddleware, (req, res) => {
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(req.params.messageId);
  if (!msg) return res.status(404).json({ error: '消息不存在' });
  if (!canAccessChannel(req.user.id, msg.channel_id)) return res.status(403).json({ error: '无权操作' });

  const nextPinned = msg.pinned ? 0 : 1;
  db.prepare('UPDATE messages SET pinned = ? WHERE id = ?').run(nextPinned, msg.id);
  const hydrated = getSingleHydratedMessage(msg.id);
  broadcastToChannel(msg.channel_id, { type: 'message_update', message: hydrated });
  res.json({ message: hydrated });
});

router.post('/messages/:messageId/reactions', authMiddleware, (req, res) => {
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(req.params.messageId);
  if (!msg) return res.status(404).json({ error: '消息不存在' });
  if (!canAccessChannel(req.user.id, msg.channel_id)) return res.status(403).json({ error: '无权操作' });

  const emoji = String(req.body.emoji || '').trim();
  if (!emoji || emoji.length > 64) return res.status(400).json({ error: '无效的表情' });

  const existing = db.prepare('SELECT id FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
    .get(msg.id, req.user.id, emoji);

  if (existing) {
    db.prepare('DELETE FROM reactions WHERE id = ?').run(existing.id);
  } else {
    db.prepare('INSERT INTO reactions (id, message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(newId(), msg.id, req.user.id, emoji, Date.now());
  }

  const hydrated = getSingleHydratedMessage(msg.id);
  broadcastToChannel(msg.channel_id, { type: 'message_update', message: hydrated });
  res.json({ message: hydrated });
});

// ==================== UNIVERSAL CUSTOM EMOJIS ====================
router.get('/emojis', authMiddleware, (_req, res) => {
  const emojis = db.prepare('SELECT * FROM custom_emojis ORDER BY created_at DESC').all();
  res.json({ emojis });
});

router.post('/emojis', authMiddleware, uploadEmoji.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '请上传表情图片 (PNG/JPG/GIF/WebP/SVG)' });
  const rawName = String(req.body.name || path.parse(req.file.originalname).name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_\u4e00-\u9fa5-]/g, '');

  if (!rawName || rawName.length > 32) {
    return res.status(400).json({ error: '表情名称需为 1-32 个中英文、数字或下划线' });
  }

  const exists = db.prepare('SELECT id FROM custom_emojis WHERE name = ?').get(rawName);
  if (exists) {
    return res.status(409).json({ error: `表情 :${rawName}: 已存在，请换一个名称` });
  }

  const ext = path.extname(req.file.filename).toLowerCase();
  const animated = ext === '.gif' || ext === '.webp' ? 1 : 0;
  const id = newId();
  const imageUrl = `/uploads/emojis/${req.file.filename}`;

  db.prepare(`
    INSERT INTO custom_emojis (id, name, image_url, animated, uploader_id, server_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, rawName, imageUrl, animated, req.user.id, req.body.server_id || null, Date.now());

  const emoji = db.prepare('SELECT * FROM custom_emojis WHERE id = ?').get(id);
  broadcastAll({ type: 'emoji_created', emoji });
  res.json({ emoji });
});

router.delete('/emojis/:emojiId', authMiddleware, (req, res) => {
  const emoji = db.prepare('SELECT * FROM custom_emojis WHERE id = ?').get(req.params.emojiId);
  if (!emoji) return res.status(404).json({ error: '表情不存在' });
  if (emoji.uploader_id && emoji.uploader_id !== req.user.id) {
    return res.status(403).json({ error: '只能删除自己上传的表情' });
  }
  db.prepare('DELETE FROM custom_emojis WHERE id = ?').run(emoji.id);
  broadcastAll({ type: 'emoji_deleted', emojiId: emoji.id });
  res.json({ ok: true });
});

// ==================== FILE UPLOADS (100MB, ZERO NITRO) ====================
router.post('/uploads', authMiddleware, uploadFiles.array('files', 10), (req, res) => {
  const files = (req.files || []).map(f => ({
    url: `/uploads/files/${f.filename}`,
    name: Buffer.from(f.originalname, 'latin1').toString('utf8'),
    size: f.size,
    mimetype: f.mimetype
  }));
  res.json({ files });
});

module.exports = router;
