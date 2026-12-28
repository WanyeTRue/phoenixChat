const { WebSocketServer } = require('ws');
const { db } = require('./db');

// Map<userId, Set<WebSocket>>
const userSockets = new Map();
// Map<channelId, Map<userId, VoiceMemberState>>
const voiceRooms = new Map();

function getOnlineUserIds() {
  return Array.from(userSockets.keys());
}

function getVoiceStateSnapshot() {
  const snapshot = {};
  for (const [channelId, membersMap] of voiceRooms.entries()) {
    if (membersMap.size > 0) {
      snapshot[channelId] = Array.from(membersMap.values());
    }
  }
  return snapshot;
}

function sendToUser(userId, payload) {
  const set = userSockets.get(userId);
  if (!set) return;
  const msg = JSON.stringify(payload);
  for (const ws of set) {
    if (ws.readyState === 1) {
      ws.send(msg);
    }
  }
}

function broadcastAll(payload, excludeUserId = null) {
  const msg = JSON.stringify(payload);
  for (const [uid, set] of userSockets.entries()) {
    if (excludeUserId && uid === excludeUserId) continue;
    for (const ws of set) {
      if (ws.readyState === 1) {
        ws.send(msg);
      }
    }
  }
}

function broadcastToChannel(channelId, payload, excludeUserId = null) {
  const ch = db.prepare('SELECT id, server_id, type, is_private FROM channels WHERE id = ?').get(channelId);
  if (!ch) return;

  let memberIds = [];
  if (ch.server_id) {
    if (ch.is_private) {
      memberIds = db.prepare("SELECT user_id FROM server_members WHERE server_id = ? AND role IN ('owner','admin','mod')").all(ch.server_id).map(r => r.user_id);
    } else {
      memberIds = db.prepare('SELECT user_id FROM server_members WHERE server_id = ?').all(ch.server_id).map(r => r.user_id);
    }
  } else {
    memberIds = db.prepare('SELECT user_id FROM dm_members WHERE channel_id = ?').all(channelId).map(r => r.user_id);
  }

  const msg = JSON.stringify(payload);
  for (const uid of memberIds) {
    if (excludeUserId && uid === excludeUserId) continue;
    const set = userSockets.get(uid);
    if (!set) continue;
    for (const ws of set) {
      if (ws.readyState === 1) {
        ws.send(msg);
      }
    }
  }
}

function broadcastToServer(serverId, payload) {
  const memberIds = db.prepare('SELECT user_id FROM server_members WHERE server_id = ?').all(serverId).map(r => r.user_id);
  const msg = JSON.stringify(payload);
  for (const uid of memberIds) {
    const set = userSockets.get(uid);
    if (!set) continue;
    for (const ws of set) {
      if (ws.readyState === 1) {
        ws.send(msg);
      }
    }
  }
}

function leaveAllVoiceRooms(userId) {
  let changed = false;
  for (const [channelId, membersMap] of voiceRooms.entries()) {
    if (membersMap.has(userId)) {
      membersMap.delete(userId);
      changed = true;
      for (const peerId of membersMap.keys()) {
        sendToUser(peerId, { type: 'voice_peer_left', channelId, userId });
      }
      if (membersMap.size === 0) {
        voiceRooms.delete(channelId);
      }
    }
  }
  if (changed) {
    broadcastAll({ type: 'voice_rooms_update', voiceRooms: getVoiceStateSnapshot() });
  }
}

function setupWebSocket(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.userId = null;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let data;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (data.type === 'auth') {
        const session = db.prepare('SELECT user_id FROM sessions WHERE token = ?').get(data.token);
        if (!session) {
          ws.send(JSON.stringify({ type: 'auth_error', message: 'Invalid session' }));
          ws.close();
          return;
        }
        const user = db.prepare('SELECT id, username, display_name, avatar_url, avatar_color, status, custom_status FROM users WHERE id = ?').get(session.user_id);
        if (!user) return;

        ws.userId = user.id;
        ws.user = user;
        if (!userSockets.has(user.id)) {
          userSockets.set(user.id, new Set());
        }
        userSockets.get(user.id).add(ws);

        ws.send(JSON.stringify({
          type: 'auth_ok',
          onlineUsers: getOnlineUserIds(),
          voiceRooms: getVoiceStateSnapshot()
        }));

        broadcastAll({
          type: 'presence_update',
          userId: user.id,
          online: true,
          status: user.status || 'online'
        }, user.id);
        return;
      }

      if (!ws.userId) return;

      switch (data.type) {
        case 'typing': {
          if (!data.channelId) return;
          broadcastToChannel(data.channelId, {
            type: 'typing',
            channelId: data.channelId,
            userId: ws.userId,
            displayName: ws.user.display_name
          }, ws.userId);
          break;
        }

        case 'voice_join': {
          const { channelId } = data;
          if (!channelId) return;

          // Verify user can access this channel (server member or DM member)
          const ch = db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId);
          if (!ch) return;
          if (ch.server_id) {
            const m = db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?').get(ch.server_id, ws.userId);
            if (!m) return;
            if (ch.is_private && !['owner', 'admin', 'mod'].includes(m.role)) return;
          } else {
            const m = db.prepare('SELECT 1 FROM dm_members WHERE channel_id = ? AND user_id = ?').get(channelId, ws.userId);
            if (!m) return;
          }

          leaveAllVoiceRooms(ws.userId);

          if (!voiceRooms.has(channelId)) {
            voiceRooms.set(channelId, new Map());
          }
          const room = voiceRooms.get(channelId);
          const freshUser = db.prepare('SELECT id, username, display_name, avatar_url, avatar_color FROM users WHERE id = ?').get(ws.userId);
          const existingPeers = Array.from(room.values());

          const memberState = {
            userId: freshUser.id,
            username: freshUser.username,
            display_name: freshUser.display_name,
            avatar_url: freshUser.avatar_url,
            avatar_color: freshUser.avatar_color,
            muted: Boolean(data.muted),
            deafened: Boolean(data.deafened),
            video: Boolean(data.video),
            screen: Boolean(data.screen),
            speaking: false
          };
          room.set(ws.userId, memberState);

          ws.send(JSON.stringify({
            type: 'voice_joined',
            channelId,
            peers: existingPeers
          }));

          for (const peer of existingPeers) {
            sendToUser(peer.userId, {
              type: 'voice_peer_joined',
              channelId,
              peer: memberState
            });
          }

          // If this is a DM call and the other participant isn't in the room yet, ring them!
          if (!ch.server_id && existingPeers.length === 0) {
            const dmPeers = db.prepare('SELECT user_id FROM dm_members WHERE channel_id = ? AND user_id != ?').all(channelId, ws.userId);
            for (const p of dmPeers) {
              sendToUser(p.user_id, {
                type: 'dm_incoming_call',
                channelId,
                caller: freshUser
              });
            }
          }

          broadcastAll({ type: 'voice_rooms_update', voiceRooms: getVoiceStateSnapshot() });
          break;
        }

        case 'voice_leave': {
          leaveAllVoiceRooms(ws.userId);
          break;
        }

        case 'voice_state': {
          const { channelId } = data;
          const room = voiceRooms.get(channelId);
          if (!room || !room.has(ws.userId)) return;
          const cur = room.get(ws.userId);
          if (typeof data.muted === 'boolean') cur.muted = data.muted;
          if (typeof data.deafened === 'boolean') cur.deafened = data.deafened;
          if (typeof data.video === 'boolean') cur.video = data.video;
          if (typeof data.screen === 'boolean') cur.screen = data.screen;
          if (typeof data.speaking === 'boolean') cur.speaking = data.speaking;
          broadcastAll({ type: 'voice_rooms_update', voiceRooms: getVoiceStateSnapshot() });
          break;
        }

        case 'webrtc_offer':
        case 'webrtc_answer':
        case 'webrtc_ice': {
          if (!data.targetUserId) return;
          sendToUser(data.targetUserId, {
            type: data.type,
            fromUserId: ws.userId,
            channelId: data.channelId,
            sdp: data.sdp,
            candidate: data.candidate
          });
          break;
        }

        case 'voice_soundboard': {
          const { channelId, soundId, label } = data;
          const room = voiceRooms.get(channelId);
          if (!room || !room.has(ws.userId)) return;
          for (const peerId of room.keys()) {
            sendToUser(peerId, {
              type: 'voice_soundboard',
              channelId,
              soundId,
              label,
              fromName: ws.user?.display_name || '好友'
            });
          }
          break;
        }
      }
    });

    ws.on('close', () => {
      if (!ws.userId) return;
      const set = userSockets.get(ws.userId);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          userSockets.delete(ws.userId);
          leaveAllVoiceRooms(ws.userId);
          broadcastAll({
            type: 'presence_update',
            userId: ws.userId,
            online: false,
            status: 'offline'
          });
        }
      }
    });
  });

  const interval = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);

  wss.on('close', () => clearInterval(interval));
  return wss;
}

module.exports = {
  setupWebSocket,
  broadcastAll,
  broadcastToChannel,
  broadcastToServer,
  sendToUser,
  getOnlineUserIds,
  getVoiceStateSnapshot
};
