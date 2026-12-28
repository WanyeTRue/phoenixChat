import { escapeHtml, renderMarkdown, formatFileSize, formatTime } from './markdown.js';
import { VoiceManager } from './voice.js';

const UNICODE_EMOJIS = [
  '🔥','😂','🤣','😭','😍','🥰','😎','🤔','👍','👎','👏','🙌','🙏','❤️','🧡','💛','💚','💙','✨','🎉',
  '🚀','💯','👀','💀','🤡','🤯','🥳','😴','😡','😱','🤝','🫡','💪','🎮','🎧','💻','📱','☕','🍕','🐱',
  '🐶','🦊','🐉','⚡','🌟','🎵','🎬','📌','✅','❌','⚠️','💡','🛠️','📦','🏆','🥇','🎯','💬','🫶','🥹'
];

const state = {
  token: localStorage.getItem('phoenix_token') || '',
  me: null,
  ws: null,
  reconnectTimer: null,

  mode: 'server', // 'server' | 'dm'
  servers: [],
  currentServerId: null,
  currentServer: null,
  channels: [],
  members: [],
  dms: [],

  currentChannelId: null,
  currentChannel: null,
  messages: [],
  hasMoreMessages: false,

  onlineUsers: new Set(),
  voiceRooms: {}, // channelId -> member[]
  customEmojis: [],
  emojiMap: new Map(),

  replyTo: null,
  pendingAttachments: [],
  typingUsers: new Map(), // userId -> { name, timer }
  lastTypingSent: 0,

  emojiPickerTab: 'custom',
  emojiPickerTargetMessageId: null, // null = insert into composer; string = react to message
  authMode: 'login'
};

// ==================== HELPERS ====================
function $(id) { return document.getElementById(id); }

function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (options.body && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }
  const res = await fetch(`/api${path}`, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function sendWs(payload) {
  if (state.ws && state.ws.readyState === 1) {
    state.ws.send(JSON.stringify(payload));
  }
}

function renderAvatarHtml(user, sizeClass = 'avatar-md', showStatus = false) {
  const name = user?.display_name || user?.username || '?';
  const color = user?.avatar_color || '#ea580c';
  const isOnline = state.onlineUsers.has(user?.id) || user?.id === state.me?.id;
  const st = isOnline ? (user?.status || 'online') : 'offline';
  const bgStyle = user?.avatar_url
    ? `background-image:url('${escapeHtml(user.avatar_url)}');background-color:${escapeHtml(color)}`
    : `background-color:${escapeHtml(color)}`;
  const inner = user?.avatar_url ? '' : escapeHtml(name[0].toUpperCase());
  const dot = showStatus ? `<span class="status-dot ${st}"></span>` : '';
  return `<div class="avatar ${sizeClass}" style="${bgStyle}">${inner}${dot}</div>`;
}

// ==================== VOICE MANAGER ====================
const voice = new VoiceManager({
  sendWs,
  getMe: () => state.me,
  onStateChange: () => updateVoiceControlsUI(),
  toast
});

function updateVoiceControlsUI() {
  const bar = $('voice-status-bar');
  if (voice.channelId) {
    bar.classList.remove('hidden');
    $('voice-channel-label').textContent = voice.channelName;
  } else {
    bar.classList.add('hidden');
  }
  $('btn-mute').classList.toggle('danger', voice.muted);
  $('btn-deafen').classList.toggle('danger', voice.deafened);
  $('btn-toggle-cam').classList.toggle('active', voice.videoOn);
  $('btn-toggle-screen').classList.toggle('active', voice.screenOn);
  $('btn-stage-cam').classList.toggle('btn-primary', voice.videoOn);
  $('btn-stage-screen').classList.toggle('btn-primary', voice.screenOn);
  renderSidebar();
}

// ==================== AUTH ====================
function setAuthMode(mode) {
  state.authMode = mode;
  $('tab-login').classList.toggle('active', mode === 'login');
  $('tab-register').classList.toggle('active', mode === 'register');
  $('field-display-name').classList.toggle('hidden', mode !== 'register');
  $('auth-submit').textContent = mode === 'register' ? '创建账号并进入 phoenixChat' : '进入 phoenixChat';
  $('auth-error').classList.add('hidden');
}

$('tab-login').addEventListener('click', () => setAuthMode('login'));
$('tab-register').addEventListener('click', () => setAuthMode('register'));

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('auth-username').value.trim();
  const display_name = $('auth-display-name').value.trim();
  const password = $('auth-password').value;
  $('auth-error').classList.add('hidden');

  try {
    const endpoint = state.authMode === 'register' ? '/auth/register' : '/auth/login';
    const body = state.authMode === 'register' ? { username, display_name: display_name || username, password } : { username, password };
    const data = await api(endpoint, { method: 'POST', body });
    state.token = data.token;
    state.me = data.user;
    localStorage.setItem('phoenix_token', data.token);
    await bootApp();
  } catch (err) {
    $('auth-error').textContent = err.message;
    $('auth-error').classList.remove('hidden');
  }
});

// ==================== BOOT & WEBSOCKET ====================
async function bootApp() {
  try {
    const meData = await api('/auth/me');
    state.me = meData.user;
    state.onlineUsers = new Set(meData.onlineUsers || []);
    state.voiceRooms = meData.voiceRooms || {};

    $('auth-screen').classList.add('hidden');
    $('app-shell').classList.remove('hidden');

    renderUserPanel();
    connectWebSocket();

    await Promise.all([loadEmojis(), loadServers(), loadDms()]);
    if (state.servers.length > 0) {
      await selectServer(state.servers[0].id);
    } else {
      await openDmHome();
    }
  } catch {
    state.token = '';
    localStorage.removeItem('phoenix_token');
    $('auth-screen').classList.remove('hidden');
    $('app-shell').classList.add('hidden');
  }
}

function connectWebSocket() {
  if (state.ws) {
    try { state.ws.close(); } catch {}
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'auth', token: state.token }));
  };

  ws.onmessage = (ev) => {
    let data;
    try { data = JSON.parse(ev.data); } catch { return; }
    handleWsEvent(data);
  };

  ws.onclose = () => {
    if (!state.token) return;
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(connectWebSocket, 2500);
  };
}

function handleWsEvent(data) {
  switch (data.type) {
    case 'auth_ok':
      state.onlineUsers = new Set(data.onlineUsers || []);
      state.voiceRooms = data.voiceRooms || {};
      renderMembers();
      renderSidebar();
      break;

    case 'presence_update':
      if (data.online) state.onlineUsers.add(data.userId);
      else state.onlineUsers.delete(data.userId);
      renderMembers();
      if (state.mode === 'dm') renderSidebar();
      break;

    case 'user_updated': {
      if (data.user.id === state.me?.id) {
        state.me = data.user;
        renderUserPanel();
      }
      const idx = state.members.findIndex(m => m.id === data.user.id);
      if (idx >= 0) {
        state.members[idx] = { ...state.members[idx], ...data.user };
        renderMembers();
      }
      break;
    }

    case 'message_create':
      if (data.message.channel_id === state.currentChannelId) {
        if (!state.messages.find(m => m.id === data.message.id)) {
          state.messages.push(data.message);
          renderMessages(true);
        }
      }
      break;

    case 'message_update':
      if (data.message.channel_id === state.currentChannelId) {
        const idx = state.messages.findIndex(m => m.id === data.message.id);
        if (idx >= 0) {
          state.messages[idx] = data.message;
          renderMessages(false);
        }
      }
      break;

    case 'message_delete':
      if (data.channelId === state.currentChannelId) {
        state.messages = state.messages.filter(m => m.id !== data.messageId);
        renderMessages(false);
      }
      break;

    case 'typing':
      if (data.channelId === state.currentChannelId && data.userId !== state.me?.id) {
        const existing = state.typingUsers.get(data.userId);
        if (existing) clearTimeout(existing.timer);
        const timer = setTimeout(() => {
          state.typingUsers.delete(data.userId);
          renderTypingIndicator();
        }, 3200);
        state.typingUsers.set(data.userId, { name: data.displayName, timer });
        renderTypingIndicator();
      }
      break;

    case 'emoji_created':
      if (!state.customEmojis.find(e => e.id === data.emoji.id)) {
        state.customEmojis.unshift(data.emoji);
        rebuildEmojiMap();
        renderEmojiPickerGrid();
        toast(`新全局表情已上线 :${data.emoji.name}:`);
      }
      break;

    case 'emoji_deleted':
      state.customEmojis = state.customEmojis.filter(e => e.id !== data.emojiId);
      rebuildEmojiMap();
      renderEmojiPickerGrid();
      break;

    case 'channel_created':
      if (data.serverId === state.currentServerId) {
        if (!state.channels.find(c => c.id === data.channel.id)) {
          state.channels.push(data.channel);
          renderSidebar();
        }
      }
      break;

    case 'channel_deleted':
      if (data.serverId === state.currentServerId) {
        state.channels = state.channels.filter(c => c.id !== data.channelId);
        renderSidebar();
      }
      break;

    case 'server_members_updated':
      if (data.serverId === state.currentServerId) {
        selectServer(state.currentServerId, true);
      }
      break;

    case 'voice_rooms_update':
      state.voiceRooms = data.voiceRooms || {};
      renderSidebar();
      break;

    case 'voice_joined':
      voice.handleVoiceJoined(data.peers || []);
      break;

    case 'voice_peer_joined':
      voice.handlePeerJoined(data.peer);
      break;

    case 'voice_peer_left':
      voice.handlePeerLeft(data.userId);
      break;

    case 'webrtc_offer': {
      const roomMembers = state.voiceRooms[data.channelId] || [];
      const peerInfo = roomMembers.find(m => m.userId === data.fromUserId);
      voice.handleOffer(data.fromUserId, data.sdp, peerInfo);
      break;
    }

    case 'webrtc_answer':
      voice.handleAnswer(data.fromUserId, data.sdp);
      break;

    case 'webrtc_ice':
      voice.handleIce(data.fromUserId, data.candidate);
      break;
  }
}

// ==================== DATA LOADERS ====================
async function loadEmojis() {
  const data = await api('/emojis');
  state.customEmojis = data.emojis || [];
  rebuildEmojiMap();
}

function rebuildEmojiMap() {
  state.emojiMap.clear();
  for (const e of state.customEmojis) {
    state.emojiMap.set(e.name.toLowerCase(), e);
  }
}

async function loadServers() {
  const data = await api('/servers');
  state.servers = data.servers || [];
  renderServerRail();
}

async function loadDms() {
  const data = await api('/dms');
  state.dms = data.dms || [];
}

async function selectServer(serverId, keepChannel = false) {
  state.mode = 'server';
  state.currentServerId = serverId;
  renderServerRail();

  const data = await api(`/servers/${serverId}/details`);
  state.currentServer = data.server;
  state.channels = data.channels || [];
  state.members = data.members || [];

  $('sidebar-title').textContent = state.currentServer.name;
  $('btn-invite-share').classList.remove('hidden');
  $('btn-new-channel').classList.remove('hidden');

  renderSidebar();
  renderMembers();

  if (!keepChannel) {
    const firstText = state.channels.find(c => c.type !== 'voice') || state.channels[0];
    if (firstText) await selectChannel(firstText);
  }
}

async function openDmHome() {
  state.mode = 'dm';
  state.currentServerId = null;
  state.currentServer = null;
  renderServerRail();
  await loadDms();

  $('sidebar-title').textContent = '私信与好友';
  $('btn-invite-share').classList.add('hidden');
  $('btn-new-channel').classList.add('hidden');
  renderSidebar();
  renderMembers();

  if (state.dms.length > 0) {
    const dm = state.dms[0];
    await selectChannel({ id: dm.id, name: dm.peer_display_name, type: 'dm', topic: `@${dm.peer_username}` });
  } else {
    state.currentChannelId = null;
    state.messages = [];
    $('chat-channel-icon').textContent = '@';
    $('chat-channel-name').textContent = '私信';
    $('chat-channel-topic').textContent = '点击左侧「发起私信」或右侧成员列表开始聊天';
    renderMessages(false);
  }
}

async function selectChannel(channel) {
  if (channel.type === 'voice') {
    await voice.join(channel.id, channel.name);
    return;
  }

  state.currentChannelId = channel.id;
  state.currentChannel = channel;
  state.replyTo = null;
  state.typingUsers.clear();
  renderReplyBar();
  renderTypingIndicator();
  $('side-drawer').classList.add('hidden');

  $('chat-channel-icon').textContent = channel.type === 'dm' ? '@' : '#';
  $('chat-channel-name').textContent = channel.name;
  $('chat-channel-topic').textContent = channel.topic || '';
  $('message-input').placeholder = `在 ${channel.type === 'dm' ? '@' : '#'}${channel.name} 发消息...（无字数限制 · 支持 Markdown · 输入 : 调用全局表情包）`;

  renderSidebar();

  const data = await api(`/channels/${channel.id}/messages?limit=60`);
  state.messages = data.messages || [];
  state.hasMoreMessages = Boolean(data.hasMore);
  $('btn-load-more').classList.toggle('hidden', !state.hasMoreMessages);
  renderMessages(true);
}

// ==================== RENDERERS ====================
function renderUserPanel() {
  if (!state.me) return;
  const av = $('me-avatar');
  av.style.backgroundColor = state.me.avatar_color || '#ea580c';
  if (state.me.avatar_url) {
    av.style.backgroundImage = `url('${state.me.avatar_url}')`;
    av.textContent = '';
  } else {
    av.style.backgroundImage = '';
    av.textContent = (state.me.display_name || '?')[0].toUpperCase();
  }
  av.innerHTML = `${state.me.avatar_url ? '' : escapeHtml((state.me.display_name || '?')[0].toUpperCase())}<span class="status-dot ${state.me.status || 'online'}"></span>`;
  $('me-display-name').textContent = state.me.display_name;
  const statusLabels = { online: '在线', idle: '离开', dnd: '请勿打扰', offline: '隐身' };
  $('me-custom-status').textContent = state.me.custom_status || statusLabels[state.me.status] || '在线';
}

function renderServerRail() {
  $('btn-home-dm').classList.toggle('active', state.mode === 'dm');
  const list = $('server-list');
  list.innerHTML = '';
  for (const s of state.servers) {
    const btn = document.createElement('button');
    btn.className = `rail-item${state.mode === 'server' && state.currentServerId === s.id ? ' active' : ''}`;
    btn.style.backgroundColor = s.icon_color || '#ea580c';
    btn.title = s.name;
    btn.textContent = s.name.slice(0, 2);
    btn.addEventListener('click', () => selectServer(s.id));
    list.appendChild(btn);
  }
}

function renderSidebar() {
  const scroll = $('sidebar-scroll');
  scroll.innerHTML = '';

  if (state.mode === 'dm') {
    const startBtn = document.createElement('button');
    startBtn.className = 'btn btn-primary btn-full';
    startBtn.style.marginBottom = '10px';
    startBtn.textContent = '+ 发起私信 / 找好友';
    startBtn.addEventListener('click', openStartDmModal);
    scroll.appendChild(startBtn);

    if (state.dms.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'padding:16px 8px;color:var(--text-muted);font-size:13px;text-align:center;';
      empty.textContent = '还没有私信对话';
      scroll.appendChild(empty);
      return;
    }

    for (const dm of state.dms) {
      const btn = document.createElement('button');
      btn.className = `channel-item${state.currentChannelId === dm.id ? ' active' : ''}`;
      btn.innerHTML = `
        ${renderAvatarHtml({ id: dm.peer_id, display_name: dm.peer_display_name, avatar_url: dm.peer_avatar_url, avatar_color: dm.peer_avatar_color, status: dm.peer_status }, 'avatar-xs', true)}
        <span class="channel-item-name">${escapeHtml(dm.peer_display_name)}</span>
      `;
      btn.addEventListener('click', () => selectChannel({ id: dm.id, name: dm.peer_display_name, type: 'dm', topic: `@${dm.peer_username}` }));
      scroll.appendChild(btn);
    }
    return;
  }

  // Group channels by category
  const groups = new Map();
  for (const ch of state.channels) {
    const cat = ch.category || (ch.type === 'voice' ? '语音频道' : '文字频道');
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(ch);
  }

  for (const [cat, chs] of groups.entries()) {
    const header = document.createElement('div');
    header.className = 'channel-category';
    header.textContent = cat;
    scroll.appendChild(header);

    for (const ch of chs) {
      const isVoice = ch.type === 'voice';
      const isConnectedVoice = isVoice && voice.channelId === ch.id;
      const btn = document.createElement('button');
      btn.className = `channel-item${state.currentChannelId === ch.id ? ' active' : ''}${isConnectedVoice ? ' voice-connected' : ''}`;
      btn.innerHTML = `
        <span class="channel-item-icon">${isVoice ? '🔊' : '#'}</span>
        <span class="channel-item-name">${escapeHtml(ch.name)}</span>
      `;
      btn.addEventListener('click', () => selectChannel(ch));
      scroll.appendChild(btn);

      // Render active voice participants under voice channels
      if (isVoice) {
        const roomMembers = state.voiceRooms[ch.id] || [];
        if (roomMembers.length > 0) {
          const list = document.createElement('div');
          list.className = 'voice-member-list';
          for (const vm of roomMembers) {
            const row = document.createElement('div');
            row.className = `voice-member-row${vm.speaking ? ' speaking' : ''}`;
            const badges = `${vm.screen ? '🖥️' : ''}${vm.video ? '📷' : ''}${vm.muted ? '🔇' : ''}${vm.deafened ? '🔕' : ''}`;
            row.innerHTML = `
              ${renderAvatarHtml({ id: vm.userId, display_name: vm.display_name, avatar_url: vm.avatar_url, avatar_color: vm.avatar_color }, 'avatar-xs', false)}
              <span class="channel-item-name">${escapeHtml(vm.display_name)}</span>
              <span class="voice-member-badges">${badges}</span>
            `;
            list.appendChild(row);
          }
          scroll.appendChild(list);
        }
      }
    }
  }
}

function renderMembers() {
  const container = $('members-list');
  container.innerHTML = '';
  if (state.mode !== 'server') return;

  const online = [];
  const offline = [];
  for (const m of state.members) {
    if (state.onlineUsers.has(m.id) || m.id === state.me?.id) online.push(m);
    else offline.push(m);
  }

  const renderGroup = (title, arr, isOffline) => {
    if (!arr.length) return;
    const h = document.createElement('div');
    h.className = 'members-group-title';
    h.textContent = `${title} — ${arr.length}`;
    container.appendChild(h);

    for (const m of arr) {
      const btn = document.createElement('button');
      btn.className = `member-item${isOffline ? ' offline' : ''}`;
      const roleLabel = m.role === 'owner' ? ' 👑' : m.role === 'admin' ? ' 🛡️' : '';
      btn.innerHTML = `
        ${renderAvatarHtml(m, 'avatar-sm', true)}
        <div class="member-info">
          <div class="member-name" style="${m.role_color ? `color:${escapeHtml(m.role_color)}` : ''}">${escapeHtml(m.display_name)}${roleLabel}</div>
          ${m.custom_status ? `<div class="member-status-text">${escapeHtml(m.custom_status)}</div>` : ''}
        </div>
      `;
      btn.addEventListener('click', () => openMemberProfileModal(m));
      container.appendChild(btn);
    }
  };

  renderGroup('在线', online, false);
  renderGroup('离线', offline, true);
}

function renderMessages(scrollToBottom = false) {
  const list = $('messages-list');
  list.innerHTML = '';

  let prevAuthor = null;
  let prevTime = 0;

  for (const msg of state.messages) {
    const grouped =
      !msg.reply_to &&
      prevAuthor === msg.author_id &&
      msg.created_at - prevTime < 5 * 60 * 1000;
    prevAuthor = msg.author_id;
    prevTime = msg.created_at;

    const row = document.createElement('div');
    row.className = `msg-row${grouped ? ' grouped' : ''}${msg.pinned ? ' pinned-msg' : ''}`;
    row.dataset.msgId = msg.id;

    // Reply reference
    let replyHtml = '';
    if (msg.reply_to) {
      replyHtml = msg.reply_to.deleted
        ? `<div class="msg-reply-ref"><span class="msg-reply-line"></span><em>原消息已被删除</em></div>`
        : `<div class="msg-reply-ref"><span class="msg-reply-line"></span><strong style="color:${escapeHtml(msg.reply_to.author_color || '#fb923c')}">${escapeHtml(msg.reply_to.author_name)}</strong><span>${escapeHtml(msg.reply_to.content)}</span></div>`;
    }

    // Attachments
    let attHtml = '';
    if (msg.attachments && msg.attachments.length > 0) {
      const items = msg.attachments.map(att => {
        const mime = att.mimetype || '';
        if (mime.startsWith('image/')) {
          return `<img class="att-image" src="${escapeHtml(att.url)}" alt="${escapeHtml(att.name)}" loading="lazy" data-lightbox="${escapeHtml(att.url)}" />`;
        }
        if (mime.startsWith('video/')) {
          return `<video class="att-video" src="${escapeHtml(att.url)}" controls preload="metadata"></video>`;
        }
        if (mime.startsWith('audio/')) {
          return `<audio src="${escapeHtml(att.url)}" controls></audio>`;
        }
        return `<a class="att-file" href="${escapeHtml(att.url)}" download="${escapeHtml(att.name)}" target="_blank">
          <span>📎</span>
          <div style="min-width:0">
            <div class="att-file-name">${escapeHtml(att.name)}</div>
            <div class="att-file-size">${formatFileSize(att.size)}</div>
          </div>
        </a>`;
      }).join('');
      attHtml = `<div class="msg-attachments">${items}</div>`;
    }

    // Reactions (supports Unicode AND :custom_emoji:!)
    let reactHtml = '';
    if (msg.reactions && msg.reactions.length > 0) {
      const pills = msg.reactions.map(r => {
        const reacted = r.userIds.includes(state.me?.id);
        let iconHtml = escapeHtml(r.emoji);
        if (r.emoji.startsWith(':') && r.emoji.endsWith(':')) {
          const em = state.emojiMap.get(r.emoji.slice(1, -1).toLowerCase());
          if (em) iconHtml = `<img src="${escapeHtml(em.image_url)}" alt="${escapeHtml(r.emoji)}" />`;
        }
        return `<button class="reaction-pill${reacted ? ' reacted' : ''}" data-react-msg="${msg.id}" data-react-emoji="${escapeHtml(r.emoji)}" title="${escapeHtml(r.userNames.join(', '))}">
          ${iconHtml}<span>${r.count}</span>
        </button>`;
      }).join('');
      reactHtml = `<div class="msg-reactions">${pills}</div>`;
    }

    const roleBadge = msg.author.role === 'owner' ? `<span class="role-tag">群主</span>` : msg.author.role === 'admin' ? `<span class="role-tag">管理员</span>` : '';
    const canDelete = msg.author_id === state.me?.id || ['owner', 'admin', 'mod'].includes(state.currentServer?.my_role);
    const canEdit = msg.author_id === state.me?.id;

    row.innerHTML = `
      <div class="msg-avatar-col">${renderAvatarHtml(msg.author, 'avatar-md', false)}</div>
      <div class="msg-body-col">
        ${replyHtml}
        ${grouped ? '' : `
          <div class="msg-header">
            <span class="msg-author" style="${msg.author.role_color ? `color:${escapeHtml(msg.author.role_color)}` : ''}">${escapeHtml(msg.author.display_name)}</span>
            ${roleBadge}
            <span class="msg-time">${formatTime(msg.created_at)}</span>
            ${msg.pinned ? '<span class="msg-edited">📌 已置顶</span>' : ''}
            ${msg.edited_at ? '<span class="msg-edited">(已编辑)</span>' : ''}
          </div>
        `}
        <div class="msg-content">${renderMarkdown(msg.content, state.emojiMap)}</div>
        ${attHtml}
        ${reactHtml}
      </div>
      <div class="msg-actions">
        <button class="msg-action-btn" data-action="react" data-id="${msg.id}" title="添加表情回应">😊</button>
        <button class="msg-action-btn" data-action="reply" data-id="${msg.id}" title="回复">↩️</button>
        <button class="msg-action-btn" data-action="pin" data-id="${msg.id}" title="${msg.pinned ? '取消置顶' : '置顶'}">📌</button>
        ${canEdit ? `<button class="msg-action-btn" data-action="edit" data-id="${msg.id}" title="编辑">✏️</button>` : ''}
        ${canDelete ? `<button class="msg-action-btn danger" data-action="delete" data-id="${msg.id}" title="删除">🗑️</button>` : ''}
      </div>
    `;

    list.appendChild(row);
  }

  if (scrollToBottom) {
    const c = $('messages-container');
    c.scrollTop = c.scrollHeight;
  }
}

function renderTypingIndicator() {
  const names = Array.from(state.typingUsers.values()).map(v => v.name);
  $('typing-indicator').textContent = names.length ? `${names.join('、')} 正在输入...` : '';
}

function renderReplyBar() {
  if (!state.replyTo) {
    $('reply-bar').classList.add('hidden');
    return;
  }
  $('reply-bar').classList.remove('hidden');
  $('reply-author').textContent = state.replyTo.author.display_name;
}

function renderPendingAttachments() {
  const el = $('pending-attachments');
  if (!state.pendingAttachments.length) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.classList.remove('hidden');
  el.innerHTML = state.pendingAttachments.map((f, idx) => `
    <span class="pending-att-chip">
      📎 ${escapeHtml(f.name)} (${formatFileSize(f.size)})
      <button type="button" data-remove-att="${idx}">✕</button>
    </span>
  `).join('');
}

// ==================== MESSAGE ACTIONS ====================
$('messages-list').addEventListener('click', async (e) => {
  // Lightbox image
  const img = e.target.closest('[data-lightbox]');
  if (img) {
    $('lightbox-img').src = img.dataset.lightbox;
    $('lightbox').classList.remove('hidden');
    return;
  }

  // Toggle reaction pill
  const pill = e.target.closest('[data-react-msg]');
  if (pill) {
    try {
      await api(`/messages/${pill.dataset.reactMsg}/reactions`, {
        method: 'POST',
        body: { emoji: pill.dataset.reactEmoji }
      });
    } catch (err) { toast(err.message); }
    return;
  }

  // Hover toolbar actions
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const msg = state.messages.find(m => m.id === btn.dataset.id);
  if (!msg) return;

  if (action === 'reply') {
    state.replyTo = msg;
    renderReplyBar();
    $('message-input').focus();
  } else if (action === 'react') {
    state.emojiPickerTargetMessageId = msg.id;
    $('emoji-picker').classList.remove('hidden');
    renderEmojiPickerGrid();
  } else if (action === 'pin') {
    try {
      await api(`/messages/${msg.id}/pin`, { method: 'POST' });
      toast(msg.pinned ? '已取消置顶' : '已置顶消息');
    } catch (err) { toast(err.message); }
  } else if (action === 'delete') {
    try {
      await api(`/messages/${msg.id}`, { method: 'DELETE' });
    } catch (err) { toast(err.message); }
  } else if (action === 'edit') {
    openEditMessageModal(msg);
  }
});

$('lightbox').addEventListener('click', () => $('lightbox').classList.add('hidden'));

$('btn-load-more').addEventListener('click', async () => {
  if (!state.currentChannelId || !state.messages.length) return;
  const oldest = state.messages[0].created_at;
  const data = await api(`/channels/${state.currentChannelId}/messages?limit=60&before=${oldest}`);
  state.messages = [...(data.messages || []), ...state.messages];
  state.hasMoreMessages = Boolean(data.hasMore);
  $('btn-load-more').classList.toggle('hidden', !state.hasMoreMessages);
  renderMessages(false);
});

// ==================== COMPOSER, UNLIMITED LENGTH & UPLOADS ====================
const msgInput = $('message-input');

function autoResizeInput() {
  msgInput.style.height = 'auto';
  msgInput.style.height = `${Math.min(msgInput.scrollHeight, 220)}px`;

  const len = msgInput.value.length;
  const counter = $('char-counter');
  if (len >= 500) {
    counter.classList.remove('hidden');
    counter.textContent = `${len.toLocaleString()} 字 · ∞ 无限制`;
  } else {
    counter.classList.add('hidden');
  }
}

msgInput.addEventListener('input', () => {
  autoResizeInput();
  updateEmojiAutocomplete();

  const now = Date.now();
  if (state.currentChannelId && now - state.lastTypingSent > 2000) {
    state.lastTypingSent = now;
    sendWs({ type: 'typing', channelId: state.currentChannelId });
  }
});

msgInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    // If autocomplete is open and has items, pick first on Enter? Only on Tab!
    e.preventDefault();
    sendCurrentMessage();
  } else if (e.key === 'Tab' && !$('emoji-autocomplete').classList.contains('hidden')) {
    const first = $('emoji-autocomplete').querySelector('.emoji-ac-item');
    if (first) {
      e.preventDefault();
      first.click();
    }
  }
});

// Paste screenshot or files directly into composer
msgInput.addEventListener('paste', async (e) => {
  const files = Array.from(e.clipboardData?.files || []);
  if (files.length > 0) {
    e.preventDefault();
    await uploadSelectedFiles(files);
  }
});

$('btn-attach-file').addEventListener('click', () => $('file-upload-input').click());
$('file-upload-input').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  if (files.length) await uploadSelectedFiles(files);
});

$('pending-attachments').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-remove-att]');
  if (!btn) return;
  state.pendingAttachments.splice(Number(btn.dataset.removeAtt), 1);
  renderPendingAttachments();
});

async function uploadSelectedFiles(files) {
  const fd = new FormData();
  for (const f of files) fd.append('files', f);
  try {
    toast(`正在上传 ${files.length} 个文件...`);
    const data = await api('/uploads', { method: 'POST', body: fd });
    state.pendingAttachments.push(...(data.files || []));
    renderPendingAttachments();
  } catch (err) {
    toast(err.message);
  }
}

async function sendCurrentMessage() {
  if (!state.currentChannelId) return;
  const content = msgInput.value;
  if (!content.trim() && state.pendingAttachments.length === 0) return;

  const attachments = [...state.pendingAttachments];
  const reply_to_id = state.replyTo ? state.replyTo.id : null;

  msgInput.value = '';
  state.pendingAttachments = [];
  state.replyTo = null;
  autoResizeInput();
  renderPendingAttachments();
  renderReplyBar();
  $('emoji-autocomplete').classList.add('hidden');

  try {
    await api(`/channels/${state.currentChannelId}/messages`, {
      method: 'POST',
      body: { content, attachments, reply_to_id }
    });
  } catch (err) {
    toast(err.message);
    msgInput.value = content;
    autoResizeInput();
  }
}

$('btn-send-message').addEventListener('click', sendCurrentMessage);
$('btn-cancel-reply').addEventListener('click', () => { state.replyTo = null; renderReplyBar(); });

// ==================== :EMOJI: AUTOCOMPLETE & UNIVERSAL PICKER ====================
function updateEmojiAutocomplete() {
  const ac = $('emoji-autocomplete');
  const pos = msgInput.selectionStart;
  const before = msgInput.value.slice(0, pos);
  const match = before.match(/:([a-z0-9_\u4e00-\u9fa5-]{1,24})$/i);
  if (!match) {
    ac.classList.add('hidden');
    return;
  }
  const q = match[1].toLowerCase();
  const hits = state.customEmojis.filter(e => e.name.toLowerCase().includes(q)).slice(0, 8);
  if (!hits.length) {
    ac.classList.add('hidden');
    return;
  }
  ac.classList.remove('hidden');
  ac.innerHTML = hits.map((em, i) => `
    <button type="button" class="emoji-ac-item${i === 0 ? ' selected' : ''}" data-ac-name="${escapeHtml(em.name)}">
      <img src="${escapeHtml(em.image_url)}" alt="${escapeHtml(em.name)}" />
      <span>:${escapeHtml(em.name)}:</span>
    </button>
  `).join('');

  ac.querySelectorAll('.emoji-ac-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.acName;
      const start = pos - match[0].length;
      msgInput.value = `${msgInput.value.slice(0, start)}:${name}: ${msgInput.value.slice(pos)}`;
      const nextPos = start + name.length + 3;
      msgInput.setSelectionRange(nextPos, nextPos);
      msgInput.focus();
      ac.classList.add('hidden');
      autoResizeInput();
    });
  });
}

$('btn-toggle-emoji-picker').addEventListener('click', () => {
  state.emojiPickerTargetMessageId = null;
  $('emoji-picker').classList.toggle('hidden');
  if (!$('emoji-picker').classList.contains('hidden')) {
    renderEmojiPickerGrid();
  }
});

$('ep-tab-custom').addEventListener('click', () => {
  state.emojiPickerTab = 'custom';
  $('ep-tab-custom').classList.add('active');
  $('ep-tab-unicode').classList.remove('active');
  renderEmojiPickerGrid();
});

$('ep-tab-unicode').addEventListener('click', () => {
  state.emojiPickerTab = 'unicode';
  $('ep-tab-unicode').classList.add('active');
  $('ep-tab-custom').classList.remove('active');
  renderEmojiPickerGrid();
});

$('ep-search').addEventListener('input', renderEmojiPickerGrid);
$('ep-btn-upload').addEventListener('click', () => {
  $('emoji-picker').classList.add('hidden');
  openEmojiStudioModal();
});

function renderEmojiPickerGrid() {
  const grid = $('ep-grid');
  const q = ($('ep-search').value || '').trim().toLowerCase();
  grid.innerHTML = '';

  if (state.emojiPickerTab === 'custom') {
    const list = state.customEmojis.filter(e => !q || e.name.toLowerCase().includes(q));
    if (!list.length) {
      grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;color:var(--text-muted);padding:24px;">还没有匹配的自制表情，点击右上角「+ 上传表情」立即添加！</div>`;
      return;
    }
    for (const em of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ep-cell';
      btn.title = `:${em.name}:`;
      btn.innerHTML = `<img src="${escapeHtml(em.image_url)}" alt=":${escapeHtml(em.name)}:" />`;
      btn.addEventListener('click', () => onPickEmoji(`:${em.name}:`));
      grid.appendChild(btn);
    }
  } else {
    for (const ch of UNICODE_EMOJIS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ep-cell';
      btn.textContent = ch;
      btn.addEventListener('click', () => onPickEmoji(ch));
      grid.appendChild(btn);
    }
  }
}

async function onPickEmoji(token) {
  if (state.emojiPickerTargetMessageId) {
    const msgId = state.emojiPickerTargetMessageId;
    state.emojiPickerTargetMessageId = null;
    $('emoji-picker').classList.add('hidden');
    try {
      await api(`/messages/${msgId}/reactions`, { method: 'POST', body: { emoji: token } });
    } catch (err) { toast(err.message); }
  } else {
    const pos = msgInput.selectionStart || msgInput.value.length;
    msgInput.value = `${msgInput.value.slice(0, pos)}${token} ${msgInput.value.slice(pos)}`;
    msgInput.focus();
    autoResizeInput();
  }
}

// Close emoji picker on outside click
document.addEventListener('click', (e) => {
  const picker = $('emoji-picker');
  if (!picker.classList.contains('hidden')) {
    if (!picker.contains(e.target) && !$('btn-toggle-emoji-picker').contains(e.target) && !e.target.closest('[data-action="react"]')) {
      picker.classList.add('hidden');
      state.emojiPickerTargetMessageId = null;
    }
  }
});

// ==================== SEARCH & PINS DRAWER ====================
$('btn-pins').addEventListener('click', async () => {
  if (!state.currentChannelId) return;
  const data = await api(`/channels/${state.currentChannelId}/pins`);
  openSideDrawer('📌 置顶消息', data.messages || []);
});

$('input-search-messages').addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  const q = e.target.value.trim();
  if (!q || !state.currentChannelId) return;
  const data = await api(`/channels/${state.currentChannelId}/search?q=${encodeURIComponent(q)}`);
  openSideDrawer(`🔍 搜索 "${q}"`, data.messages || []);
});

$('btn-close-drawer').addEventListener('click', () => $('side-drawer').classList.add('hidden'));

function openSideDrawer(title, messages) {
  $('side-drawer-title').textContent = title;
  const body = $('side-drawer-body');
  if (!messages.length) {
    body.innerHTML = `<div style="color:var(--text-muted);text-align:center;padding:24px;">暂无相关消息</div>`;
  } else {
    body.innerHTML = messages.map(m => `
      <div style="background:var(--bg-elevated);padding:10px;border-radius:var(--radius-md);border:1px solid var(--border-subtle);">
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
          <strong>${escapeHtml(m.author.display_name)}</strong>
          <span style="color:var(--text-muted)">${formatTime(m.created_at)}</span>
        </div>
        <div class="msg-content" style="font-size:13px">${renderMarkdown(m.content, state.emojiMap)}</div>
      </div>
    `).join('');
  }
  $('side-drawer').classList.remove('hidden');
}

// ==================== TOP & VOICE CONTROLS ====================
$('btn-home-dm').addEventListener('click', openDmHome);
$('btn-toggle-members').addEventListener('click', () => {
  $('app-shell').classList.toggle('members-hidden');
  $('btn-toggle-members').classList.toggle('active');
});

$('btn-mute').addEventListener('click', () => voice.toggleMute());
$('btn-deafen').addEventListener('click', () => voice.toggleDeafen());
$('btn-toggle-cam').addEventListener('click', () => voice.toggleCamera());
$('btn-toggle-screen').addEventListener('click', () => voice.toggleScreenShare());
$('btn-voice-disconnect').addEventListener('click', () => voice.leave());
$('btn-voice-stage-toggle').addEventListener('click', () => {
  voice.stageVisible = !voice.stageVisible;
  voice.renderStage();
});
$('btn-stage-cam').addEventListener('click', () => voice.toggleCamera());
$('btn-stage-screen').addEventListener('click', () => voice.toggleScreenShare());
$('btn-stage-leave').addEventListener('click', () => voice.leave());
$('btn-stage-minimize').addEventListener('click', () => {
  voice.stageVisible = false;
  voice.renderStage();
});

// ==================== MODALS ====================
function openModal(title, html, onMount) {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = html;
  $('modal-backdrop').classList.remove('hidden');
  if (onMount) onMount($('modal-body'));
}

function closeModal() {
  $('modal-backdrop').classList.add('hidden');
}

$('modal-close').addEventListener('click', closeModal);
$('modal-backdrop').addEventListener('click', (e) => {
  if (e.target === $('modal-backdrop')) closeModal();
});

// 1. Add / Join Server Modal
$('btn-add-server').addEventListener('click', () => {
  openModal('创建或加入服务器', `
    <div class="field">
      <label>创建新服务器</label>
      <div class="copy-row">
        <input id="m-server-name" type="text" placeholder="例如：黑神话开黑群" />
        <button id="m-btn-create-server" class="btn btn-primary" type="button">创建</button>
      </div>
    </div>
    <div style="border-top:1px solid var(--border-subtle);padding-top:14px;" class="field">
      <label>通过邀请码加入好友的服务器</label>
      <div class="copy-row">
        <input id="m-invite-code" type="text" placeholder="输入邀请码，例如 PHOENIX" />
        <button id="m-btn-join-server" class="btn" type="button">加入</button>
      </div>
    </div>
  `, (body) => {
    body.querySelector('#m-btn-create-server').addEventListener('click', async () => {
      const name = body.querySelector('#m-server-name').value.trim();
      if (!name) return;
      try {
        const data = await api('/servers', { method: 'POST', body: { name } });
        state.servers.push(data.server);
        closeModal();
        await selectServer(data.server.id);
        toast(`已创建服务器「${data.server.name}」`);
      } catch (err) { toast(err.message); }
    });
    body.querySelector('#m-btn-join-server').addEventListener('click', async () => {
      const invite_code = body.querySelector('#m-invite-code').value.trim();
      if (!invite_code) return;
      try {
        const data = await api('/servers/join', { method: 'POST', body: { invite_code } });
        if (!state.servers.find(s => s.id === data.server.id)) state.servers.push(data.server);
        closeModal();
        await selectServer(data.server.id);
        toast(`已加入「${data.server.name}」`);
      } catch (err) { toast(err.message); }
    });
  });
});

// 2. New Channel Modal
$('btn-new-channel').addEventListener('click', () => {
  if (!state.currentServerId) return;
  openModal('新建频道', `
    <div class="field">
      <label>频道类型</label>
      <select id="m-ch-type">
        <option value="text"># 文字频道 (无字数限制 / Markdown / 传大文件)</option>
        <option value="voice">🔊 语音频道 (低延迟语音 / 摄像头 / 1080p 屏幕共享)</option>
      </select>
    </div>
    <div class="field">
      <label>频道名称</label>
      <input id="m-ch-name" type="text" placeholder="例如：游戏攻略 / 开黑2号房" />
    </div>
    <div class="field">
      <label>频道简介 (可选)</label>
      <input id="m-ch-topic" type="text" placeholder="描述这个频道的用途" />
    </div>
    <button id="m-btn-create-ch" class="btn btn-primary btn-full" type="button">创建频道</button>
  `, (body) => {
    body.querySelector('#m-btn-create-ch').addEventListener('click', async () => {
      const type = body.querySelector('#m-ch-type').value;
      const name = body.querySelector('#m-ch-name').value.trim();
      const topic = body.querySelector('#m-ch-topic').value.trim();
      if (!name) return;
      try {
        const data = await api(`/servers/${state.currentServerId}/channels`, {
          method: 'POST',
          body: { name, type, topic }
        });
        closeModal();
        if (data.channel.type !== 'voice') await selectChannel(data.channel);
        toast(`已创建频道「${data.channel.name}」`);
      } catch (err) { toast(err.message); }
    });
  });
});

// 3. Invite & LAN Share Modal
$('btn-invite-share').addEventListener('click', async () => {
  if (!state.currentServer) return;
  const net = await api('/network-info').catch(() => ({ port: location.port || 3000, lanIps: [] }));
  const lanUrls = (net.lanIps || []).map(ip => `http://${ip}:${net.port}`);
  const lanHtml = lanUrls.length
    ? lanUrls.map(url => `
        <div class="copy-row">
          <input type="text" value="${escapeHtml(url)}" readonly />
          <button class="btn btn-sm" data-copy="${escapeHtml(url)}" type="button">复制</button>
        </div>
      `).join('')
    : `<div style="font-size:12.5px;color:var(--text-muted)">当前访问地址：${escapeHtml(location.origin)}</div>`;

  openModal(`邀请好友加入「${state.currentServer.name}」`, `
    <div class="field">
      <label>服务器邀请码</label>
      <div class="copy-row">
        <input type="text" value="${escapeHtml(state.currentServer.invite_code)}" readonly />
        <button class="btn btn-primary btn-sm" data-copy="${escapeHtml(state.currentServer.invite_code)}" type="button">复制邀请码</button>
      </div>
    </div>
    <div class="field">
      <label>局域网联机地址 (同一 Wi-Fi / Tailscale 好友打开即可注册加入)</label>
      ${lanHtml}
    </div>
    <p style="font-size:12px;color:var(--text-muted)">提示：跨公网联机可使用 Tailscale / ZeroTier 组网，或配合 Cloudflare Tunnel / Caddy 一键映射到公网域名。</p>
  `, (body) => {
    body.querySelectorAll('[data-copy]').forEach(btn => {
      btn.addEventListener('click', () => {
        navigator.clipboard?.writeText(btn.dataset.copy);
        toast('已复制到剪贴板！');
      });
    });
  });
});

// 4. Universal Custom Emoji Studio Modal
$('btn-emoji-studio').addEventListener('click', openEmojiStudioModal);

function openEmojiStudioModal() {
  const cards = state.customEmojis.map(em => `
    <div class="emoji-studio-card">
      ${em.uploader_id === state.me?.id ? `<button class="emoji-studio-del" data-del-emoji="${em.id}" title="删除">✕</button>` : ''}
      <img src="${escapeHtml(em.image_url)}" alt=":${escapeHtml(em.name)}:" />
      <span class="emoji-studio-name" title=":${escapeHtml(em.name)}:">:${escapeHtml(em.name)}:</span>
    </div>
  `).join('');

  openModal('全局自制表情包工坊 (跨服通用 · 免费)', `
    <div style="background:var(--bg-elevated);padding:12px;border-radius:var(--radius-md);display:flex;flex-direction:column;gap:10px;">
      <div class="field">
        <label>1. 表情名称 (支持中文/英文/数字，发送时输入 :名称:)</label>
        <input id="m-emoji-name" type="text" placeholder="例如: 摸鱼 / doge_wow" />
      </div>
      <div class="field">
        <label>2. 选择图片或动图 (PNG / JPG / GIF / WebP / SVG，最大 10MB)</label>
        <input id="m-emoji-file" type="file" accept="image/*" />
      </div>
      <button id="m-btn-upload-emoji" class="btn btn-primary" type="button">上传为全局通用表情</button>
    </div>
    <div class="field">
      <label>已收录的全局表情 (${state.customEmojis.length})</label>
      <div class="emoji-studio-grid">${cards}</div>
    </div>
  `, (body) => {
    body.querySelector('#m-btn-upload-emoji').addEventListener('click', async () => {
      const fileInput = body.querySelector('#m-emoji-file');
      const nameInput = body.querySelector('#m-emoji-name');
      const file = fileInput.files[0];
      if (!file) return toast('请先选择一张图片或 GIF');
      const fd = new FormData();
      fd.append('image', file);
      if (nameInput.value.trim()) fd.append('name', nameInput.value.trim());
      if (state.currentServerId) fd.append('server_id', state.currentServerId);
      try {
        const data = await api('/emojis', { method: 'POST', body: fd });
        if (!state.customEmojis.find(e => e.id === data.emoji.id)) {
          state.customEmojis.unshift(data.emoji);
          rebuildEmojiMap();
        }
        toast(`已上传全局表情 :${data.emoji.name}:`);
        openEmojiStudioModal();
      } catch (err) { toast(err.message); }
    });

    body.querySelectorAll('[data-del-emoji]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/emojis/${btn.dataset.delEmoji}`, { method: 'DELETE' });
          state.customEmojis = state.customEmojis.filter(e => e.id !== btn.dataset.delEmoji);
          rebuildEmojiMap();
          openEmojiStudioModal();
        } catch (err) { toast(err.message); }
      });
    });
  });
}

// 5. User Profile & Settings Modal
$('btn-open-profile').addEventListener('click', () => {
  if (!state.me) return;
  openModal('个人资料与设置', `
    <div style="display:flex;align-items:center;gap:14px;">
      ${renderAvatarHtml(state.me, 'avatar-lg', false)}
      <div>
        <div style="font-weight:700;font-size:16px;">${escapeHtml(state.me.display_name)}</div>
        <div style="font-size:12px;color:var(--text-muted)">@${escapeHtml(state.me.username)}</div>
        <label class="btn btn-xs" style="margin-top:6px;display:inline-flex;">
          更换头像 <input id="m-avatar-file" type="file" accept="image/*" hidden />
        </label>
      </div>
    </div>
    <div class="field">
      <label>显示昵称</label>
      <input id="m-prof-name" type="text" value="${escapeHtml(state.me.display_name)}" />
    </div>
    <div class="field">
      <label>在线状态</label>
      <select id="m-prof-status">
        <option value="online" ${state.me.status === 'online' ? 'selected' : ''}>🟢 在线</option>
        <option value="idle" ${state.me.status === 'idle' ? 'selected' : ''}>🟡 离开</option>
        <option value="dnd" ${state.me.status === 'dnd' ? 'selected' : ''}>🔴 请勿打扰</option>
        <option value="offline" ${state.me.status === 'offline' ? 'selected' : ''}>⚫ 隐身</option>
      </select>
    </div>
    <div class="field">
      <label>自定义状态签名</label>
      <input id="m-prof-custom" type="text" value="${escapeHtml(state.me.custom_status || '')}" placeholder="例如：正在开黑 / 写代码中" />
    </div>
    <div class="field">
      <label>个人简介</label>
      <textarea id="m-prof-bio" rows="2" placeholder="介绍一下自己...">${escapeHtml(state.me.bio || '')}</textarea>
    </div>
    <div style="display:flex;gap:8px;justify-content:space-between;">
      <button id="m-btn-logout" class="btn btn-danger" type="button">退出登录</button>
      <button id="m-btn-save-prof" class="btn btn-primary" type="button">保存设置</button>
    </div>
  `, (body) => {
    body.querySelector('#m-avatar-file').addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const fd = new FormData();
      fd.append('avatar', f);
      try {
        const data = await api('/auth/avatar', { method: 'POST', body: fd });
        state.me = data.user;
        renderUserPanel();
        closeModal();
        toast('头像已更新');
      } catch (err) { toast(err.message); }
    });

    body.querySelector('#m-btn-save-prof').addEventListener('click', async () => {
      try {
        const data = await api('/auth/profile', {
          method: 'PATCH',
          body: {
            display_name: body.querySelector('#m-prof-name').value.trim(),
            status: body.querySelector('#m-prof-status').value,
            custom_status: body.querySelector('#m-prof-custom').value.trim(),
            bio: body.querySelector('#m-prof-bio').value.trim()
          }
        });
        state.me = data.user;
        renderUserPanel();
        closeModal();
        toast('资料已保存');
      } catch (err) { toast(err.message); }
    });

    body.querySelector('#m-btn-logout').addEventListener('click', async () => {
      await api('/auth/logout', { method: 'POST' }).catch(() => {});
      voice.leave();
      state.token = '';
      localStorage.removeItem('phoenix_token');
      if (state.ws) state.ws.close();
      closeModal();
      $('app-shell').classList.add('hidden');
      $('auth-screen').classList.remove('hidden');
    });
  });
});

// 6. Member Profile -> Quick DM
function openMemberProfileModal(member) {
  openModal(member.display_name, `
    <div style="display:flex;align-items:center;gap:14px;">
      ${renderAvatarHtml(member, 'avatar-lg', true)}
      <div>
        <div style="font-weight:700;font-size:17px;">${escapeHtml(member.display_name)}</div>
        <div style="font-size:12.5px;color:var(--text-muted)">@${escapeHtml(member.username)}</div>
        ${member.custom_status ? `<div style="font-size:12.5px;margin-top:4px;color:var(--accent-text)">${escapeHtml(member.custom_status)}</div>` : ''}
      </div>
    </div>
    ${member.bio ? `<p style="font-size:13px;color:var(--text-secondary)">${escapeHtml(member.bio)}</p>` : ''}
    ${member.id !== state.me?.id ? `<button id="m-btn-dm-member" class="btn btn-primary btn-full" type="button">💬 发送私信</button>` : ''}
  `, (body) => {
    const dmBtn = body.querySelector('#m-btn-dm-member');
    if (dmBtn) {
      dmBtn.addEventListener('click', async () => {
        const data = await api('/dms', { method: 'POST', body: { userId: member.id } });
        closeModal();
        await openDmHome();
        await selectChannel({ id: data.channelId, name: data.peer.display_name, type: 'dm', topic: `@${data.peer.username}` });
      });
    }
  });
}

// 7. Start DM Modal
async function openStartDmModal() {
  const data = await api('/users/search?q=');
  const users = data.users || [];
  const rows = users.length
    ? users.map(u => `
        <button class="member-item" data-dm-uid="${u.id}" type="button">
          ${renderAvatarHtml(u, 'avatar-sm', true)}
          <div class="member-info">
            <div class="member-name">${escapeHtml(u.display_name)}</div>
            <div class="member-status-text">@${escapeHtml(u.username)}</div>
          </div>
        </button>
      `).join('')
    : `<div style="color:var(--text-muted);text-align:center;padding:16px;">暂无其他已注册用户，快把局域网地址发给朋友来注册吧！</div>`;

  openModal('发起私信', `<div style="display:flex;flex-direction:column;gap:4px;">${rows}</div>`, (body) => {
    body.querySelectorAll('[data-dm-uid]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const res = await api('/dms', { method: 'POST', body: { userId: btn.dataset.dmUid } });
        closeModal();
        await loadDms();
        renderSidebar();
        await selectChannel({ id: res.channelId, name: res.peer.display_name, type: 'dm', topic: `@${res.peer.username}` });
      });
    });
  });
}

// 8. Edit Message Modal
function openEditMessageModal(msg) {
  openModal('编辑消息 (无字数限制)', `
    <textarea id="m-edit-content" rows="6">${escapeHtml(msg.content)}</textarea>
    <button id="m-btn-save-edit" class="btn btn-primary btn-full" type="button">保存修改</button>
  `, (body) => {
    body.querySelector('#m-btn-save-edit').addEventListener('click', async () => {
      const content = body.querySelector('#m-edit-content').value;
      if (!content.trim()) return;
      try {
        await api(`/messages/${msg.id}`, { method: 'PATCH', body: { content } });
        closeModal();
      } catch (err) { toast(err.message); }
    });
  });
}

// ==================== INIT ====================
if (state.token) {
  bootApp();
}
