import { escapeHtml, renderMarkdown, formatFileSize, formatTime } from './markdown.js';
import { VoiceManager } from './voice.js';
import { sounds } from './sounds.js';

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

  mode: 'dm', // 'server' | 'dm'
  homeTab: 'friends', // 'friends' | 'dm_chat'
  friendsTab: 'online', // 'online' | 'all' | 'pending' | 'add'
  friends: { accepted: [], incoming: [], outgoing: [] },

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
  unreadChannels: new Set(),

  onlineUsers: new Set(),
  voiceRooms: {},
  customEmojis: [],
  emojiMap: new Map(),

  replyTo: null,
  pendingAttachments: [],
  typingUsers: new Map(),
  lastTypingSent: 0,

  emojiPickerTab: 'custom',
  emojiPickerTargetMessageId: null,
  authMode: 'login',
  pendingInviteCode: new URLSearchParams(location.search).get('invite')?.trim().toUpperCase() || ''
};

// ==================== HELPERS ====================
function $(id) { return document.getElementById(id); }

function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 3600);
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
  fetchRtcConfig: () => api('/rtc-config'),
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

// ==================== AUTH & INVITE PREVIEW ====================
async function checkAuthInviteBanner() {
  if (!state.pendingInviteCode) return;
  try {
    const data = await api(`/invites/${encodeURIComponent(state.pendingInviteCode)}`);
    const inv = data.invite;
    const banner = $('auth-invite-banner');
    banner.textContent = `📩 你收到邀请加入私有服务器「${inv.name}」（${inv.memberCount} 位成员），登录或注册后即可加入！`;
    banner.classList.remove('hidden');
  } catch {
    // invalid invite code
  }
}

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

    await Promise.all([loadEmojis(), loadServers(), loadDms(), loadFriends()]);

    if (state.pendingInviteCode) {
      const code = state.pendingInviteCode;
      state.pendingInviteCode = '';
      history.replaceState({}, '', location.pathname);
      await openDmHome();
      await promptAcceptInvite(code);
      return;
    }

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
    checkAuthInviteBanner();
  }
}

async function promptAcceptInvite(code) {
  try {
    const data = await api(`/invites/${encodeURIComponent(code)}`);
    const inv = data.invite;
    openModal('收到服务器邀请', `
      <div style="text-align:center;padding:8px 0;">
        <div class="avatar avatar-lg" style="background-color:${escapeHtml(inv.icon_color || '#ea580c')};margin:0 auto 12px;">${escapeHtml(inv.name.slice(0, 2))}</div>
        <div style="font-size:18px;font-weight:700;">${escapeHtml(inv.name)}</div>
        <div style="font-size:13px;color:var(--text-secondary);margin-top:4px;">${escapeHtml(inv.description || '私有服务器 · 仅限受邀成员加入')}</div>
        <div style="font-size:12px;color:var(--text-muted);margin-top:6px;">当前成员：${inv.memberCount} 人</div>
      </div>
      <div style="display:flex;gap:8px;margin-top:8px;">
        <button id="m-decline-inv" class="btn btn-ghost" style="flex:1" type="button">暂不加入</button>
        <button id="m-accept-inv" class="btn btn-primary" style="flex:2" type="button">接受邀请并进入</button>
      </div>
    `, (body) => {
      body.querySelector('#m-decline-inv').addEventListener('click', closeModal);
      body.querySelector('#m-accept-inv').addEventListener('click', async () => {
        try {
          const joined = await api('/servers/join', { method: 'POST', body: { invite_code: code } });
          if (!state.servers.find(s => s.id === joined.server.id)) {
            state.servers.push(joined.server);
          }
          closeModal();
          await selectServer(joined.server.id);
          toast(`已加入服务器「${joined.server.name}」`);
        } catch (err) { toast(err.message); }
      });
    });
  } catch (err) {
    toast(err.message);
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
      voice.updatePeerStatesFromRooms(state.voiceRooms);
      renderMembers();
      renderSidebar();
      if (state.mode === 'dm' && state.homeTab === 'friends') renderFriendsView();
      break;

    case 'presence_update':
      if (data.online) state.onlineUsers.add(data.userId);
      else state.onlineUsers.delete(data.userId);
      renderMembers();
      if (state.mode === 'dm') {
        renderSidebar();
        if (state.homeTab === 'friends') renderFriendsView();
      }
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

    case 'friends_updated':
      loadFriends().then(() => {
        if (data.from) toast(`${data.from} 发来了好友申请`);
        if (state.mode === 'dm' && state.homeTab === 'friends') renderFriendsView();
        renderSidebar();
      });
      break;

    case 'dms_updated':
      loadDms().then(() => { if (state.mode === 'dm') renderSidebar(); });
      break;

    case 'dm_incoming_call':
      openIncomingCallModal(data.channelId, data.caller);
      break;

    case 'message_create': {
      const isMe = data.message.author_id === state.me?.id;
      const mentionedMe = !isMe && (
        data.message.content.includes('@everyone') ||
        data.message.content.includes('@here') ||
        (state.me?.username && data.message.content.toLowerCase().includes(`@${state.me.username.toLowerCase()}`))
      );

      if (data.message.channel_id === state.currentChannelId) {
        if (!state.messages.find(m => m.id === data.message.id)) {
          state.messages.push(data.message);
          renderMessages(true);
        }
        if (!isMe && (document.hidden || mentionedMe)) {
          mentionedMe ? sounds.mentionPing() : sounds.messagePop();
        }
      } else {
        state.unreadChannels.add(data.message.channel_id);
        renderSidebar();
        updateUnreadTitle();
        if (!isMe) {
          mentionedMe ? sounds.mentionPing() : sounds.messagePop();
        }
      }

      if (!isMe && document.hidden && Notification.permission === 'granted') {
        try {
          new Notification(`${data.message.author.display_name} · phoenixChat`, {
            body: data.message.content.slice(0, 100) || '[附件]'
          });
        } catch {}
      }
      break;
    }

    case 'voice_soundboard':
      sounds.playSoundboard(data.soundId);
      toast(`🎵 ${data.fromName} 播放了音效「${data.label || data.soundId}」`);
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

    case 'channel_updated':
      if (data.serverId === state.currentServerId) {
        const i = state.channels.findIndex(c => c.id === data.channel.id);
        if (i >= 0) state.channels[i] = data.channel;
        if (state.currentChannelId === data.channel.id) {
          $('chat-channel-name').textContent = data.channel.name;
          $('chat-channel-topic').textContent = data.channel.topic || '';
        }
        renderSidebar();
      }
      break;

    case 'channel_deleted':
      if (data.serverId === state.currentServerId) {
        state.channels = state.channels.filter(c => c.id !== data.channelId);
        renderSidebar();
        if (state.currentChannelId === data.channelId && state.channels.length) {
          selectChannel(state.channels[0]);
        }
      }
      break;

    case 'server_updated': {
      const idx = state.servers.findIndex(s => s.id === data.server.id);
      if (idx >= 0) state.servers[idx] = { ...state.servers[idx], ...data.server };
      if (state.currentServerId === data.server.id) {
        state.currentServer = { ...state.currentServer, ...data.server };
        $('sidebar-title').textContent = state.currentServer.name;
      }
      renderServerRail();
      break;
    }

    case 'server_removed':
      state.servers = state.servers.filter(s => s.id !== data.serverId);
      renderServerRail();
      if (data.reason) toast(data.reason);
      if (state.currentServerId === data.serverId) {
        openDmHome();
      }
      break;

    case 'server_members_updated':
      if (data.serverId === state.currentServerId) {
        selectServer(state.currentServerId, true);
      }
      break;

    case 'voice_rooms_update':
      state.voiceRooms = data.voiceRooms || {};
      voice.updatePeerStatesFromRooms(state.voiceRooms);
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

async function loadFriends() {
  const data = await api('/friends');
  state.friends = data || { accepted: [], incoming: [], outgoing: [] };
}

function setMainViewMode(view) {
  const isFriends = view === 'friends';
  $('friends-view').classList.toggle('hidden', !isFriends);
  $('messages-container').classList.toggle('hidden', isFriends);
  $('composer-wrap').classList.toggle('hidden', isFriends);
  $('search-box-wrap').classList.toggle('hidden', isFriends);
  $('btn-pins').classList.toggle('hidden', isFriends);
  $('btn-dm-call').classList.toggle('hidden', view !== 'dm');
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
  $('btn-server-settings').classList.remove('hidden');
  $('btn-new-channel').classList.toggle('hidden', !['owner', 'admin', 'mod'].includes(data.myRole));

  setMainViewMode('server');
  renderSidebar();
  renderMembers();

  if (!keepChannel) {
    const firstText = state.channels.find(c => c.type !== 'voice') || state.channels[0];
    if (firstText) await selectChannel(firstText);
  }
}

async function openDmHome() {
  state.mode = 'dm';
  state.homeTab = 'friends';
  state.currentServerId = null;
  state.currentServer = null;
  state.currentChannelId = null;
  state.currentChannel = null;
  renderServerRail();
  await Promise.all([loadDms(), loadFriends()]);

  $('sidebar-title').textContent = '好友与私信';
  $('btn-invite-share').classList.add('hidden');
  $('btn-new-channel').classList.add('hidden');
  $('btn-server-settings').classList.add('hidden');

  $('chat-channel-icon').textContent = '👥';
  $('chat-channel-name').textContent = '好友';
  $('chat-channel-topic').textContent = '管理好友、发起 1 对 1 私信或语音/视频通话';
  setMainViewMode('friends');
  renderSidebar();
  renderMembers();
  renderFriendsView();
}

async function selectChannel(channel) {
  state.unreadChannels.delete(channel.id);

  // If clicking a voice channel, join voice AND open its built-in text chat!
  if (channel.type === 'voice') {
    await voice.join(channel.id, channel.name);
  }

  state.currentChannelId = channel.id;
  state.currentChannel = channel;
  if (channel.type === 'dm') state.homeTab = 'dm_chat';
  state.replyTo = null;
  state.typingUsers.clear();
  renderReplyBar();
  renderTypingIndicator();
  $('side-drawer').classList.add('hidden');

  setMainViewMode(channel.type === 'dm' ? 'dm' : 'server');

  const iconMap = { dm: '@', voice: '🔊', announcement: '📢', text: '#' };
  $('chat-channel-icon').textContent = iconMap[channel.type] || '#';
  $('chat-channel-name').textContent = channel.name;
  const slowTag = channel.slowmode_sec ? ` · 慢速 ${channel.slowmode_sec}s` : '';
  const privTag = channel.is_private ? ' · 🔒 私密频道' : '';
  $('chat-channel-topic').textContent = `${channel.topic || ''}${privTag}${slowTag}`;
  $('message-input').placeholder = `在 ${iconMap[channel.type] || '#'}${channel.name} 发消息...（无字数限制 · Markdown · ||剧透|| · 输入 : 调用全局表情）`;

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
  } else {
    av.style.backgroundImage = '';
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
    const pendingCount = state.friends.incoming?.length || 0;
    const friendsBtn = document.createElement('button');
    friendsBtn.className = `channel-item${state.homeTab === 'friends' ? ' active' : ''}`;
    friendsBtn.innerHTML = `
      <span class="channel-item-icon">👥</span>
      <span class="channel-item-name">好友</span>
      ${pendingCount ? `<span class="role-tag">${pendingCount}</span>` : ''}
    `;
    friendsBtn.addEventListener('click', openDmHome);
    scroll.appendChild(friendsBtn);

    const dmCat = document.createElement('div');
    dmCat.className = 'channel-category';
    dmCat.textContent = '私信消息';
    scroll.appendChild(dmCat);

    if (state.dms.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'padding:12px 8px;color:var(--text-muted);font-size:12.5px;';
      empty.textContent = '在「好友」中加好友或点左侧 + 创建私有服务器';
      scroll.appendChild(empty);
      return;
    }

    for (const dm of state.dms) {
      const btn = document.createElement('button');
      btn.className = `channel-item${state.currentChannelId === dm.id ? ' active' : ''}`;
      const unread = state.unreadChannels.has(dm.id) ? '<span class="unread-dot"></span>' : '';
      btn.innerHTML = `
        ${renderAvatarHtml({ id: dm.peer_id, display_name: dm.peer_display_name, avatar_url: dm.peer_avatar_url, avatar_color: dm.peer_avatar_color, status: dm.peer_status }, 'avatar-xs', true)}
        <span class="channel-item-name">${escapeHtml(dm.peer_display_name)}</span>
        ${unread}
      `;
      btn.addEventListener('click', () => selectChannel({ id: dm.id, name: dm.peer_display_name, type: 'dm', topic: `@${dm.peer_username}` }));
      scroll.appendChild(btn);
    }
    return;
  }

  const canManageCh = ['owner', 'admin'].includes(state.currentServer?.my_role);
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
      const icon = isVoice ? '🔊' : ch.type === 'announcement' ? '📢' : ch.is_private ? '🔒' : '#';
      const unread = state.unreadChannels.has(ch.id) ? '<span class="unread-dot"></span>' : '';

      const btn = document.createElement('button');
      btn.className = `channel-item${state.currentChannelId === ch.id ? ' active' : ''}${isConnectedVoice ? ' voice-connected' : ''}`;
      btn.innerHTML = `
        <span class="channel-item-icon">${icon}</span>
        <span class="channel-item-name">${escapeHtml(ch.name)}</span>
        ${unread}
        ${canManageCh ? `<span class="channel-gear" data-edit-ch="${ch.id}" title="频道设置">⚙️</span>` : ''}
      `;
      btn.addEventListener('click', (e) => {
        if (e.target.closest('[data-edit-ch]')) {
          e.stopPropagation();
          openChannelSettingsModal(ch);
          return;
        }
        selectChannel(ch);
      });
      scroll.appendChild(btn);

      if (isVoice) {
        const roomMembers = state.voiceRooms[ch.id] || [];
        if (roomMembers.length > 0) {
          const list = document.createElement('div');
          list.className = 'voice-member-list';
          for (const vm of roomMembers) {
            const row = document.createElement('div');
            const isSelf = vm.userId === state.me?.id;
            const liveSpeaking = voice.channelId === ch.id
              ? (isSelf ? voice.localSpeaking : Boolean(voice.peers.get(vm.userId)?.speaking))
              : Boolean(vm.speaking);
            row.className = `voice-member-row${liveSpeaking ? ' speaking' : ''}`;
            row.dataset.voiceUid = vm.userId;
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

function renderFriendsView() {
  const el = $('friends-view');
  const { accepted = [], incoming = [], outgoing = [] } = state.friends;
  const onlineFriends = accepted.filter(u => state.onlineUsers.has(u.id));
  const pendingCount = incoming.length + outgoing.length;

  let bodyHtml = '';
  if (state.friendsTab === 'add') {
    bodyHtml = `
      <div style="max-width:520px;display:flex;flex-direction:column;gap:12px;">
        <h3 style="font-size:16px;">通过用户名添加好友</h3>
        <p style="font-size:13px;color:var(--text-secondary);">输入好友的用户名（例如 <code>alex_01</code>），对方同意后即可一键私信或发起 1 对 1 语音/视频通话。</p>
        <div class="copy-row">
          <input id="f-add-username" type="text" placeholder="输入好友用户名..." />
          <button id="f-btn-send-req" class="btn btn-primary" type="button">发送好友申请</button>
        </div>
        <div style="margin-top:14px;padding:14px;background:var(--bg-elevated);border-radius:var(--radius-md);border:1px solid var(--border-subtle);">
          <div style="font-weight:600;margin-bottom:6px;">想要建一个只有自己和朋友能进的服务器？</div>
          <p style="font-size:12.5px;color:var(--text-secondary);margin-bottom:10px;">点击最左侧绿色的 <strong>+</strong> 按钮即可创建私有服务器，别人必须有你的邀请链接或邀请码才能进入。</p>
          <button id="f-btn-quick-server" class="btn btn-sm" type="button">+ 创建或加入私有服务器</button>
        </div>
      </div>
    `;
  } else if (state.friendsTab === 'pending') {
    if (!pendingCount) {
      bodyHtml = `<div style="color:var(--text-muted);padding:24px;">暂无待处理的好友申请</div>`;
    } else {
      bodyHtml = [
        ...incoming.map(u => `
          <div class="friend-row">
            <div class="friend-row-left">
              ${renderAvatarHtml(u, 'avatar-sm', false)}
              <div>
                <div style="font-weight:600;">${escapeHtml(u.display_name)}</div>
                <div style="font-size:12px;color:var(--text-muted);">@${escapeHtml(u.username)} · 收到好友申请</div>
              </div>
            </div>
            <div class="friend-row-actions">
              <button class="btn btn-xs btn-primary" data-f-accept="${u.rel_id}">同意</button>
              <button class="btn btn-xs btn-danger" data-f-del="${u.rel_id}">拒绝</button>
            </div>
          </div>
        `),
        ...outgoing.map(u => `
          <div class="friend-row">
            <div class="friend-row-left">
              ${renderAvatarHtml(u, 'avatar-sm', false)}
              <div>
                <div style="font-weight:600;">${escapeHtml(u.display_name)}</div>
                <div style="font-size:12px;color:var(--text-muted);">@${escapeHtml(u.username)} · 等待对方同意</div>
              </div>
            </div>
            <div class="friend-row-actions">
              <button class="btn btn-xs btn-ghost" data-f-del="${u.rel_id}">撤回</button>
            </div>
          </div>
        `)
      ].join('');
    }
  } else {
    const list = state.friendsTab === 'online' ? onlineFriends : accepted;
    if (!list.length) {
      bodyHtml = `
        <div style="color:var(--text-muted);padding:24px;">
          ${state.friendsTab === 'online' ? '当前没有在线好友' : '还没有添加任何好友，点击上方「添加好友」或点最左侧 + 创建私有服务器邀请朋友吧！'}
        </div>`;
    } else {
      bodyHtml = list.map(u => `
        <div class="friend-row">
          <div class="friend-row-left">
            ${renderAvatarHtml(u, 'avatar-sm', true)}
            <div>
              <div style="font-weight:600;">${escapeHtml(u.display_name)}</div>
              <div style="font-size:12px;color:var(--text-muted);">@${escapeHtml(u.username)}${u.custom_status ? ' · ' + escapeHtml(u.custom_status) : ''}</div>
            </div>
          </div>
          <div class="friend-row-actions">
            <button class="btn btn-xs" data-f-dm="${u.id}">💬 私信</button>
            <button class="btn btn-xs btn-primary" data-f-call="${u.id}">📞 语音</button>
            <button class="btn btn-xs btn-ghost" data-f-del="${u.rel_id}" title="删除好友">✕</button>
          </div>
        </div>
      `).join('');
    }
  }

  el.innerHTML = `
    <div class="friends-tabs">
      <button class="friends-tab${state.friendsTab === 'online' ? ' active' : ''}" data-ftab="online">在线 (${onlineFriends.length})</button>
      <button class="friends-tab${state.friendsTab === 'all' ? ' active' : ''}" data-ftab="all">全部好友 (${accepted.length})</button>
      <button class="friends-tab${state.friendsTab === 'pending' ? ' active' : ''}" data-ftab="pending">待处理 (${pendingCount})</button>
      <button class="friends-tab add-tab" data-ftab="add">+ 添加好友</button>
    </div>
    <div style="display:flex;flex-direction:column;gap:8px;">${bodyHtml}</div>
  `;

  el.querySelectorAll('[data-ftab]').forEach(b => b.addEventListener('click', () => {
    state.friendsTab = b.dataset.ftab;
    renderFriendsView();
  }));

  const sendReqBtn = el.querySelector('#f-btn-send-req');
  if (sendReqBtn) {
    sendReqBtn.addEventListener('click', async () => {
      const username = el.querySelector('#f-add-username').value.trim();
      if (!username) return;
      try {
        const res = await api('/friends/request', { method: 'POST', body: { username } });
        toast(res.message || '已发送好友申请');
        el.querySelector('#f-add-username').value = '';
        await loadFriends();
        renderFriendsView();
      } catch (err) { toast(err.message); }
    });
  }

  const quickSrv = el.querySelector('#f-btn-quick-server');
  if (quickSrv) quickSrv.addEventListener('click', () => $('btn-add-server').click());

  el.querySelectorAll('[data-f-accept]').forEach(b => b.addEventListener('click', async () => {
    await api(`/friends/${b.dataset.fAccept}/accept`, { method: 'POST' });
    await loadFriends();
    renderFriendsView();
    renderSidebar();
    toast('已添加为好友');
  }));

  el.querySelectorAll('[data-f-del]').forEach(b => b.addEventListener('click', async () => {
    await api(`/friends/${b.dataset.fDel}`, { method: 'DELETE' });
    await loadFriends();
    renderFriendsView();
    renderSidebar();
  }));

  el.querySelectorAll('[data-f-dm]').forEach(b => b.addEventListener('click', async () => {
    const res = await api('/dms', { method: 'POST', body: { userId: b.dataset.fDm } });
    await loadDms();
    await selectChannel({ id: res.channelId, name: res.peer.display_name, type: 'dm', topic: `@${res.peer.username}` });
  }));

  el.querySelectorAll('[data-f-call]').forEach(b => b.addEventListener('click', async () => {
    const res = await api('/dms', { method: 'POST', body: { userId: b.dataset.fCall } });
    await loadDms();
    await selectChannel({ id: res.channelId, name: res.peer.display_name, type: 'dm', topic: `@${res.peer.username}` });
    await voice.join(res.channelId, `与 ${res.peer.display_name} 的私密通话`);
  }));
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
      const roleLabel = m.role === 'owner' ? ' 👑' : m.role === 'admin' ? ' 🛡️' : m.role === 'mod' ? ' ⚔️' : '';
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

    let replyHtml = '';
    if (msg.reply_to) {
      replyHtml = msg.reply_to.deleted
        ? `<div class="msg-reply-ref"><span class="msg-reply-line"></span><em>原消息已被删除</em></div>`
        : `<div class="msg-reply-ref"><span class="msg-reply-line"></span><strong style="color:${escapeHtml(msg.reply_to.author_color || '#fb923c')}">${escapeHtml(msg.reply_to.author_name)}</strong><span>${escapeHtml(msg.reply_to.content)}</span></div>`;
    }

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

    const roleBadge = msg.author.role === 'owner' ? `<span class="role-tag">群主</span>` : msg.author.role === 'admin' ? `<span class="role-tag">管理员</span>` : msg.author.role === 'mod' ? `<span class="role-tag">版主</span>` : '';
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
  // Spoiler reveal
  const spoiler = e.target.closest('.spoiler');
  if (spoiler) {
    spoiler.classList.toggle('revealed');
    return;
  }

  // Copy code block
  const copyCode = e.target.closest('[data-copy-code]');
  if (copyCode) {
    const codeText = copyCode.parentElement?.querySelector('code')?.textContent || '';
    navigator.clipboard?.writeText(codeText);
    toast('代码已复制');
    return;
  }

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

// ==================== :EMOJI: & @MENTION AUTOCOMPLETE + UNIVERSAL PICKER ====================
function updateEmojiAutocomplete() {
  const ac = $('emoji-autocomplete');
  const pos = msgInput.selectionStart;
  const before = msgInput.value.slice(0, pos);

  // 1. Check @mention autocomplete
  const mentionMatch = before.match(/(?:^|\s)@([a-z0-9_.\u4e00-\u9fa5-]{0,24})$/i);
  if (mentionMatch) {
    const q = mentionMatch[1].toLowerCase();
    const candidates = [
      { key: 'everyone', label: '@everyone', sub: '通知服务器所有成员' },
      { key: 'here', label: '@here', sub: '通知当前在线成员' },
      ...state.members.map(m => ({ key: m.username, label: `@${m.username}`, sub: m.display_name, user: m }))
    ].filter(c => !q || c.key.toLowerCase().includes(q) || c.sub.toLowerCase().includes(q)).slice(0, 8);

    if (!candidates.length) {
      ac.classList.add('hidden');
      return;
    }
    ac.classList.remove('hidden');
    ac.innerHTML = candidates.map((c, i) => `
      <button type="button" class="emoji-ac-item${i === 0 ? ' selected' : ''}" data-ac-mention="${escapeHtml(c.key)}">
        <span>${c.user ? renderAvatarHtml(c.user, 'avatar-xs', false) : '📢'}</span>
        <strong>${escapeHtml(c.label)}</strong>
        <span style="margin-left:auto;font-size:11.5px;color:var(--text-muted)">${escapeHtml(c.sub)}</span>
      </button>
    `).join('');

    ac.querySelectorAll('.emoji-ac-item').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.acMention;
        const tokenStart = pos - mentionMatch[1].length - 1;
        msgInput.value = `${msgInput.value.slice(0, tokenStart)}@${key} ${msgInput.value.slice(pos)}`;
        const nextPos = tokenStart + key.length + 2;
        msgInput.setSelectionRange(nextPos, nextPos);
        msgInput.focus();
        ac.classList.add('hidden');
        autoResizeInput();
      });
    });
    return;
  }

  // 2. Check :custom_emoji: autocomplete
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

$('btn-dm-call').addEventListener('click', () => {
  if (state.currentChannel && state.currentChannel.type === 'dm') {
    voice.join(state.currentChannel.id, `与 ${state.currentChannel.name} 的私密通话`);
  }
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

function openIncomingCallModal(channelId, caller) {
  sounds.ringOnce();
  const ringTimer = setInterval(() => {
    if ($('modal-backdrop').classList.contains('hidden')) {
      clearInterval(ringTimer);
      return;
    }
    sounds.ringOnce();
  }, 1900);

  openModal('📞 收到语音/视频来电', `
    <div style="text-align:center;padding:10px 0;">
      ${renderAvatarHtml(caller, 'avatar-lg', false)}
      <div style="font-size:17px;font-weight:700;margin-top:10px;">${escapeHtml(caller.display_name)} 正在呼叫你...</div>
    </div>
    <div style="display:flex;gap:8px;margin-top:8px;">
      <button id="m-call-decline" class="btn btn-danger" style="flex:1" type="button">挂断</button>
      <button id="m-call-accept" class="btn btn-primary" style="flex:2" type="button">接听通话</button>
    </div>
  `, (body) => {
    body.querySelector('#m-call-decline').addEventListener('click', () => { clearInterval(ringTimer); closeModal(); });
    body.querySelector('#m-call-accept').addEventListener('click', async () => {
      clearInterval(ringTimer);
      closeModal();
      await loadDms();
      await selectChannel({ id: channelId, name: caller.display_name, type: 'dm', topic: `@${caller.username}` });
      await voice.join(channelId, `与 ${caller.display_name} 的私密通话`);
    });
  });
}

// 1. Add / Join Server Modal (Private Invite-Only!)
$('btn-add-server').addEventListener('click', () => {
  openModal('创建私有服务器或通过邀请加入', `
    <div class="field">
      <label>创建你的私有服务器（仅受邀好友可进入）</label>
      <div class="copy-row">
        <input id="m-server-name" type="text" placeholder="例如：黑神话开黑群" />
        <button id="m-btn-create-server" class="btn btn-primary" type="button">创建</button>
      </div>
    </div>
    <div style="border-top:1px solid var(--border-subtle);padding-top:14px;" class="field">
      <label>输入邀请链接或邀请码加入好友的服务器</label>
      <div class="copy-row">
        <input id="m-invite-code" type="text" placeholder="粘贴邀请链接或 8 位邀请码" />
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
        toast(`已创建私有服务器「${data.server.name}」，快点右上角邀请好友吧！`);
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
        <option value="text"># 文字频道（无字数限制 / Markdown / 100MB 传文件）</option>
        <option value="voice">🔊 语音频道（语音 / 摄像头 / 1080p 屏幕共享 + 内置文字聊）</option>
        <option value="announcement">📢 公告频道（仅群主与管理员可发言）</option>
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
    <div style="display:flex;gap:12px;align-items:center;">
      <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;">
        <input id="m-ch-private" type="checkbox" /> 🔒 私密频道（仅管理员可见）
      </label>
    </div>
    <div class="field">
      <label>慢速模式（发言间隔秒数，0 表示关闭）</label>
      <input id="m-ch-slow" type="number" min="0" max="3600" value="0" />
    </div>
    <button id="m-btn-create-ch" class="btn btn-primary btn-full" type="button">创建频道</button>
  `, (body) => {
    body.querySelector('#m-btn-create-ch').addEventListener('click', async () => {
      const type = body.querySelector('#m-ch-type').value;
      const name = body.querySelector('#m-ch-name').value.trim();
      const topic = body.querySelector('#m-ch-topic').value.trim();
      const is_private = body.querySelector('#m-ch-private').checked;
      const slowmode_sec = Number(body.querySelector('#m-ch-slow').value) || 0;
      if (!name) return;
      try {
        const data = await api(`/servers/${state.currentServerId}/channels`, {
          method: 'POST',
          body: { name, type, topic, is_private, slowmode_sec }
        });
        closeModal();
        await selectChannel(data.channel);
        toast(`已创建频道「${data.channel.name}」`);
      } catch (err) { toast(err.message); }
    });
  });
});

// 2b. Channel Settings Modal
function openChannelSettingsModal(ch) {
  openModal(`频道设置：${ch.name}`, `
    <div class="field">
      <label>频道名称</label>
      <input id="m-ech-name" type="text" value="${escapeHtml(ch.name)}" />
    </div>
    <div class="field">
      <label>频道简介</label>
      <input id="m-ech-topic" type="text" value="${escapeHtml(ch.topic || '')}" />
    </div>
    <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;">
      <input id="m-ech-private" type="checkbox" ${ch.is_private ? 'checked' : ''} /> 🔒 私密频道（仅群主/管理员/版主可见）
    </label>
    <div class="field">
      <label>慢速模式（秒，0 为关闭）</label>
      <input id="m-ech-slow" type="number" min="0" max="3600" value="${ch.slowmode_sec || 0}" />
    </div>
    <div style="display:flex;gap:8px;justify-content:space-between;margin-top:6px;">
      <button id="m-ech-del" class="btn btn-danger" type="button">删除频道</button>
      <button id="m-ech-save" class="btn btn-primary" type="button">保存修改</button>
    </div>
  `, (body) => {
    body.querySelector('#m-ech-save').addEventListener('click', async () => {
      try {
        await api(`/channels/${ch.id}`, {
          method: 'PATCH',
          body: {
            name: body.querySelector('#m-ech-name').value.trim(),
            topic: body.querySelector('#m-ech-topic').value.trim(),
            is_private: body.querySelector('#m-ech-private').checked,
            slowmode_sec: Number(body.querySelector('#m-ech-slow').value) || 0
          }
        });
        closeModal();
        toast('频道已更新');
      } catch (err) { toast(err.message); }
    });
    body.querySelector('#m-ech-del').addEventListener('click', async () => {
      if (!confirm(`确定永久删除频道「${ch.name}」及其中所有消息吗？`)) return;
      try {
        await api(`/channels/${ch.id}`, { method: 'DELETE' });
        closeModal();
        toast('频道已删除');
      } catch (err) { toast(err.message); }
    });
  });
}

// 3. Invite Link Modal (Invite-Only!)
$('btn-invite-share').addEventListener('click', () => {
  if (!state.currentServer) return;
  const inviteUrl = `${location.origin}/?invite=${state.currentServer.invite_code}`;
  const canReset = ['owner', 'admin'].includes(state.currentServer.my_role);

  openModal(`邀请好友加入「${state.currentServer.name}」`, `
    <p style="font-size:13px;color:var(--text-secondary);">你的服务器是<strong>私有</strong>的，其他人必须通过下方邀请链接或邀请码才能进入。</p>
    <div class="field">
      <label>专属邀请链接（发给朋友，点开即可加入）</label>
      <div class="copy-row">
        <input id="m-inv-url" type="text" value="${escapeHtml(inviteUrl)}" readonly />
        <button class="btn btn-primary btn-sm" id="m-copy-url" type="button">复制链接</button>
      </div>
    </div>
    <div class="field">
      <label>邀请码</label>
      <div class="copy-row">
        <input id="m-inv-code" type="text" value="${escapeHtml(state.currentServer.invite_code)}" readonly />
        <button class="btn btn-sm" id="m-copy-code" type="button">复制邀请码</button>
      </div>
    </div>
    ${canReset ? `<button id="m-reset-inv" class="btn btn-ghost btn-sm" type="button">🔄 重置邀请码（使旧链接立即失效）</button>` : ''}
  `, (body) => {
    body.querySelector('#m-copy-url').addEventListener('click', () => {
      navigator.clipboard?.writeText(body.querySelector('#m-inv-url').value);
      toast('邀请链接已复制，快发给朋友吧！');
    });
    body.querySelector('#m-copy-code').addEventListener('click', () => {
      navigator.clipboard?.writeText(body.querySelector('#m-inv-code').value);
      toast('邀请码已复制！');
    });
    const resetBtn = body.querySelector('#m-reset-inv');
    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        try {
          const data = await api(`/servers/${state.currentServerId}/invite/reset`, { method: 'POST' });
          state.currentServer.invite_code = data.invite_code;
          body.querySelector('#m-inv-code').value = data.invite_code;
          body.querySelector('#m-inv-url').value = `${location.origin}/?invite=${data.invite_code}`;
          toast('已生成新邀请码，旧链接已失效');
        } catch (err) { toast(err.message); }
      });
    }
  });
});

// 3b. Server Settings & Bans Modal
$('btn-server-settings').addEventListener('click', async () => {
  if (!state.currentServer) return;
  const isOwner = state.currentServer.my_role === 'owner';
  const isAdmin = ['owner', 'admin'].includes(state.currentServer.my_role);

  let bansHtml = '';
  if (isAdmin) {
    try {
      const banData = await api(`/servers/${state.currentServerId}/bans`);
      const bans = banData.bans || [];
      bansHtml = bans.length
        ? bans.map(b => `
            <div class="friend-row">
              <span>${escapeHtml(b.display_name)} (@${escapeHtml(b.username)})</span>
              <button class="btn btn-xs" data-unban="${b.user_id}">解封</button>
            </div>
          `).join('')
        : `<div style="font-size:12.5px;color:var(--text-muted)">暂无封禁用户</div>`;
    } catch {}
  }

  openModal(`服务器设置：${state.currentServer.name}`, `
    ${isAdmin ? `
      <div class="field">
        <label>服务器名称</label>
        <input id="m-srv-name" type="text" value="${escapeHtml(state.currentServer.name)}" />
      </div>
      <div class="field">
        <label>服务器简介</label>
        <input id="m-srv-desc" type="text" value="${escapeHtml(state.currentServer.description || '')}" />
      </div>
      <button id="m-srv-save" class="btn btn-primary" type="button">保存服务器资料</button>
      <div class="field" style="border-top:1px solid var(--border-subtle);padding-top:12px;">
        <label>封禁名单</label>
        ${bansHtml}
      </div>
    ` : `<p style="font-size:13px;color:var(--text-secondary);">你是该服务器的成员。</p>`}
    <div style="border-top:1px solid var(--border-subtle);padding-top:12px;display:flex;justify-content:flex-end;">
      ${isOwner
        ? `<button id="m-srv-delete" class="btn btn-danger" type="button">解散并删除服务器</button>`
        : `<button id="m-srv-leave" class="btn btn-danger" type="button">退出服务器</button>`
      }
    </div>
  `, (body) => {
    body.querySelector('#m-srv-save')?.addEventListener('click', async () => {
      try {
        await api(`/servers/${state.currentServerId}`, {
          method: 'PATCH',
          body: {
            name: body.querySelector('#m-srv-name').value.trim(),
            description: body.querySelector('#m-srv-desc').value.trim()
          }
        });
        closeModal();
        toast('服务器设置已保存');
      } catch (err) { toast(err.message); }
    });

    body.querySelectorAll('[data-unban]').forEach(b => b.addEventListener('click', async () => {
      await api(`/servers/${state.currentServerId}/bans/${b.dataset.unban}`, { method: 'DELETE' });
      toast('已解封该用户');
      closeModal();
    }));

    body.querySelector('#m-srv-leave')?.addEventListener('click', async () => {
      if (!confirm(`确定退出服务器「${state.currentServer.name}」吗？退出后需要重新受邀才能加入。`)) return;
      await api(`/servers/${state.currentServerId}/leave`, { method: 'POST' });
      state.servers = state.servers.filter(s => s.id !== state.currentServerId);
      closeModal();
      await openDmHome();
      toast('已退出服务器');
    });

    body.querySelector('#m-srv-delete')?.addEventListener('click', async () => {
      if (!confirm(`确定永久解散服务器「${state.currentServer.name}」吗？此操作不可恢复！`)) return;
      await api(`/servers/${state.currentServerId}`, { method: 'DELETE' });
      closeModal();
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

// 6. Member Profile + Moderation (Roles / Kick / Ban / Friend / DM)
function openMemberProfileModal(member) {
  const rank = { owner: 3, admin: 2, mod: 1, member: 0 };
  const myRank = rank[state.currentServer?.my_role || 'member'];
  const targetRank = rank[member.role || 'member'];
  const canMod = member.id !== state.me?.id && myRank > targetRank && myRank >= 1;
  const canAdmin = member.id !== state.me?.id && myRank > targetRank && myRank >= 2;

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
    ${member.id !== state.me?.id ? `
      <div style="display:flex;gap:8px;">
        <button id="m-btn-dm-member" class="btn btn-primary" style="flex:1" type="button">💬 发私信</button>
        <button id="m-btn-add-friend" class="btn" style="flex:1" type="button">👥 加好友</button>
      </div>
    ` : ''}
    ${canAdmin ? `
      <div class="field" style="border-top:1px solid var(--border-subtle);padding-top:12px;">
        <label>身份组管理</label>
        <div class="copy-row">
          <select id="m-role-select" style="flex:1">
            <option value="member" ${member.role === 'member' ? 'selected' : ''}>普通成员</option>
            <option value="mod" ${member.role === 'mod' ? 'selected' : ''}>⚔️ 版主 (管理消息/踢人)</option>
            ${myRank >= 3 ? `<option value="admin" ${member.role === 'admin' ? 'selected' : ''}>🛡️ 管理员 (全部管理权限)</option>` : ''}
          </select>
          <button id="m-btn-save-role" class="btn btn-sm" type="button">保存</button>
        </div>
      </div>
    ` : ''}
    ${canMod ? `
      <div style="display:flex;gap:8px;padding-top:4px;">
        <button id="m-btn-kick" class="btn btn-ghost btn-sm" style="flex:1;color:var(--amber)" type="button">踢出服务器</button>
        ${canAdmin ? `<button id="m-btn-ban" class="btn btn-danger btn-sm" style="flex:1" type="button">封禁 (禁止再进)</button>` : ''}
      </div>
    ` : ''}
  `, (body) => {
    body.querySelector('#m-btn-dm-member')?.addEventListener('click', async () => {
      const data = await api('/dms', { method: 'POST', body: { userId: member.id } });
      closeModal();
      await loadDms();
      await selectChannel({ id: data.channelId, name: data.peer.display_name, type: 'dm', topic: `@${data.peer.username}` });
    });

    body.querySelector('#m-btn-add-friend')?.addEventListener('click', async () => {
      try {
        const res = await api('/friends/request', { method: 'POST', body: { userId: member.id } });
        toast(res.message || '已发送好友申请');
      } catch (err) { toast(err.message); }
    });

    body.querySelector('#m-btn-save-role')?.addEventListener('click', async () => {
      const role = body.querySelector('#m-role-select').value;
      try {
        await api(`/servers/${state.currentServerId}/members/${member.id}/role`, { method: 'PATCH', body: { role } });
        closeModal();
        toast('身份组已更新');
      } catch (err) { toast(err.message); }
    });

    body.querySelector('#m-btn-kick')?.addEventListener('click', async () => {
      if (!confirm(`确定将 ${member.display_name} 踢出服务器吗？`)) return;
      await api(`/servers/${state.currentServerId}/members/${member.id}/kick`, { method: 'POST' });
      closeModal();
      toast(`已踢出 ${member.display_name}`);
    });

    body.querySelector('#m-btn-ban')?.addEventListener('click', async () => {
      if (!confirm(`确定封禁 ${member.display_name} 吗？封禁后即使有邀请码也无法再进入。`)) return;
      await api(`/servers/${state.currentServerId}/members/${member.id}/ban`, { method: 'POST', body: {} });
      closeModal();
      toast(`已封禁 ${member.display_name}`);
    });
  });
}

// 7. Edit Message Modal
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
} else {
  checkAuthInviteBanner();
}

// ==================== POWER-UP FEATURES: VOICE SETTINGS, SOUNDBOARD, CTRL+K, DRAG-DROP, MOBILE, NOTIFICATIONS ====================
function updateUnreadTitle() {
  const count = state.unreadChannels.size;
  document.title = count > 0 ? `(${count}) phoenixChat` : 'phoenixChat — 轻量极速、无 Nitro 限制的聊天与语音平台';
}

window.addEventListener('focus', () => {
  if (state.currentChannelId) {
    state.unreadChannels.delete(state.currentChannelId);
    updateUnreadTitle();
  }
});

// Mobile hamburger menu drawer
$('btn-mobile-menu')?.addEventListener('click', () => {
  $('app-shell').classList.toggle('mobile-nav-open');
});
$('main-stage')?.addEventListener('click', (e) => {
  if ($('app-shell').classList.contains('mobile-nav-open') && !e.target.closest('#btn-mobile-menu')) {
    $('app-shell').classList.remove('mobile-nav-open');
  }
});

// Drag & Drop File Upload anywhere on chat area
let dragCounter = 0;
const mainStage = $('main-stage');
const dropOverlay = $('drop-overlay');
if (mainStage && dropOverlay) {
  mainStage.addEventListener('dragenter', (e) => {
    if (!state.currentChannelId) return;
    if (e.dataTransfer?.types?.includes('Files')) {
      dragCounter++;
      dropOverlay.classList.remove('hidden');
    }
  });
  mainStage.addEventListener('dragover', (e) => {
    if (!state.currentChannelId) return;
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  mainStage.addEventListener('dragleave', () => {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) dropOverlay.classList.add('hidden');
  });
  mainStage.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragCounter = 0;
    dropOverlay.classList.add('hidden');
    if (!state.currentChannelId) return;
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length) await uploadSelectedFiles(files);
  });
}

// Voice & Audio Settings Modal (Mic/Cam/Speaker, Live Meter, Noise Gate, Push-to-Talk, UI Sounds)
async function openVoiceSettingsModal() {
  const devs = await voice.listDevices();
  const micOpts = devs.mics.map(d => `<option value="${escapeHtml(d.deviceId)}" ${voice.selectedMicId === d.deviceId ? 'selected' : ''}>${escapeHtml(d.label || '默认麦克风')}</option>`).join('');
  const camOpts = devs.cams.map(d => `<option value="${escapeHtml(d.deviceId)}" ${voice.selectedCamId === d.deviceId ? 'selected' : ''}>${escapeHtml(d.label || '默认摄像头')}</option>`).join('');
  const spkOpts = devs.speakers.map(d => `<option value="${escapeHtml(d.deviceId)}" ${voice.selectedSpeakerId === d.deviceId ? 'selected' : ''}>${escapeHtml(d.label || '默认扬声器')}</option>`).join('');

  openModal('⚙️ 语音与音效设置', `
    <div class="field">
      <label>实时麦克风音量检测（说话时变绿即代表头像会亮起）</label>
      <div class="mic-meter-track"><div id="mic-live-meter-fill" class="mic-meter-fill"></div></div>
    </div>
    <div class="field">
      <label>语音激活灵敏度 / 噪声门限（调高可过滤键盘/风扇杂音，当前: <span id="vad-val">${Math.round(voice.vadThreshold * 1000)}</span>）</label>
      <input id="m-vad-slider" type="range" min="0.008" max="0.12" step="0.004" value="${voice.vadThreshold}" />
    </div>
    <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;">
      <input id="m-ptt-check" type="checkbox" ${voice.pttMode ? 'checked' : ''} /> 🎙️ 按键说话模式（按住键盘 <code>V</code> 键才开麦）
    </label>
    <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;">
      <input id="m-sounds-check" type="checkbox" ${sounds.enabled ? 'checked' : ''} /> 🔔 开启进入语音 / 消息 / 静音提示音效
    </label>
    <div class="field">
      <label>麦克风输入设备</label>
      <select id="m-mic-sel"><option value="">系统默认</option>${micOpts}</select>
    </div>
    <div class="field">
      <label>扬声器输出设备</label>
      <select id="m-spk-sel"><option value="">系统默认</option>${spkOpts}</select>
    </div>
    <div class="field">
      <label>摄像头设备</label>
      <select id="m-cam-sel"><option value="">系统默认</option>${camOpts}</select>
    </div>
    ${'Notification' in window && Notification.permission !== 'granted' ? `<button id="m-req-notif" class="btn btn-ghost btn-sm" type="button">🔔 开启浏览器桌面消息通知</button>` : ''}
  `, (body) => {
    body.querySelector('#m-vad-slider').addEventListener('input', (e) => {
      voice.setVadThreshold(e.target.value);
      body.querySelector('#vad-val').textContent = Math.round(Number(e.target.value) * 1000);
    });
    body.querySelector('#m-ptt-check').addEventListener('change', (e) => {
      voice.setPttMode(e.target.checked);
      toast(e.target.checked ? '已切换为「按住 V 键说话」模式' : '已切换为「自动语音激活」模式');
    });
    body.querySelector('#m-sounds-check').addEventListener('change', (e) => {
      sounds.setEnabled(e.target.checked);
      if (e.target.checked) sounds.messagePop();
    });
    body.querySelector('#m-mic-sel').addEventListener('change', (e) => voice.setAudioDevices({ micId: e.target.value }));
    body.querySelector('#m-spk-sel').addEventListener('change', (e) => voice.setAudioDevices({ speakerId: e.target.value }));
    body.querySelector('#m-cam-sel').addEventListener('change', (e) => voice.setAudioDevices({ camId: e.target.value }));
    body.querySelector('#m-req-notif')?.addEventListener('click', async () => {
      const perm = await Notification.requestPermission();
      toast(perm === 'granted' ? '已开启桌面消息通知' : '未授予桌面通知权限');
    });
  });
}

$('btn-voice-settings')?.addEventListener('click', openVoiceSettingsModal);
$('btn-stage-settings')?.addEventListener('click', openVoiceSettingsModal);

// Free Voice Soundboard Modal (Zero Nitro!)
const SOUNDBOARD_ITEMS = [
  { id: 'fanfare', label: '🎺 胜利号角' },
  { id: 'rimshot', label: '🥁 咚咚嚓' },
  { id: 'powerup', label: '⚡ 燃起来' },
  { id: 'boing', label: '😂 滑稽弹跳' },
  { id: 'alert', label: '🚨 紧急警报' },
  { id: 'sad', label: '😢 悲伤长号' }
];

function openSoundboardModal() {
  if (!voice.channelId) {
    toast('请先加入一个语音频道再使用音效板');
    return;
  }
  const btns = SOUNDBOARD_ITEMS.map(s => `
    <button type="button" class="soundboard-btn" data-sb-id="${s.id}" data-sb-label="${escapeHtml(s.label)}">${s.label}</button>
  `).join('');

  openModal('🎵 免费语音音效板（全频道所有人都能听到）', `
    <div class="soundboard-grid">${btns}</div>
  `, (body) => {
    body.querySelectorAll('[data-sb-id]').forEach(btn => {
      btn.addEventListener('click', () => {
        sendWs({
          type: 'voice_soundboard',
          channelId: voice.channelId,
          soundId: btn.dataset.sbId,
          label: btn.dataset.sbLabel
        });
      });
    });
  });
}

$('btn-soundboard')?.addEventListener('click', openSoundboardModal);
$('btn-stage-soundboard')?.addEventListener('click', openSoundboardModal);

// Quick Switcher (Ctrl+K / Cmd+K)
function openQuickSwitcherModal() {
  openModal('⌘ 快速跳转（Ctrl + K）', `
    <input id="qs-input" type="text" placeholder="输入服务器、频道或好友名称..." autofocus />
    <div id="qs-results" style="display:flex;flex-direction:column;gap:4px;max-height:300px;overflow-y:auto;"></div>
  `, (body) => {
    const inp = body.querySelector('#qs-input');
    const resEl = body.querySelector('#qs-results');

    const renderList = () => {
      const q = inp.value.trim().toLowerCase();
      const items = [
        ...state.channels.map(c => ({ kind: 'channel', label: `${c.type === 'voice' ? '🔊' : '#'} ${c.name}`, sub: state.currentServer?.name || '当前服务器', data: c })),
        ...state.dms.map(d => ({ kind: 'dm', label: `@ ${d.peer_display_name}`, sub: '私信', data: d })),
        ...state.servers.map(s => ({ kind: 'server', label: `🏠 ${s.name}`, sub: '切换服务器', data: s }))
      ].filter(x => !q || x.label.toLowerCase().includes(q) || x.sub.toLowerCase().includes(q));

      resEl.innerHTML = items.length
        ? items.map((it, i) => `
            <button type="button" class="member-item" data-qs-idx="${i}">
              <div class="member-info">
                <div class="member-name">${escapeHtml(it.label)}</div>
                <div class="member-status-text">${escapeHtml(it.sub)}</div>
              </div>
            </button>
          `).join('')
        : `<div style="color:var(--text-muted);text-align:center;padding:16px;">无匹配结果</div>`;

      resEl.querySelectorAll('[data-qs-idx]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const it = items[Number(btn.dataset.qsIdx)];
          closeModal();
          if (it.kind === 'channel') await selectChannel(it.data);
          else if (it.kind === 'server') await selectServer(it.data.id);
          else if (it.kind === 'dm') await selectChannel({ id: it.data.id, name: it.data.peer_display_name, type: 'dm', topic: `@${it.data.peer_username}` });
        });
      });
    };

    inp.addEventListener('input', renderList);
    renderList();
    setTimeout(() => inp.focus(), 30);
  });
}

$('btn-quick-switcher')?.addEventListener('click', openQuickSwitcherModal);
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    if (!state.me) return;
    e.preventDefault();
    openQuickSwitcherModal();
  }
});
