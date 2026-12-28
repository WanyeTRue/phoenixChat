/**
 * Production WebRTC Voice, Video & 1080p Screen Sharing Engine for phoenixChat.
 * - Uses Perfect Negotiation (polite/impolite) to prevent SDP glare
 * - Uses persistent audio + video transceivers with replaceTrack() for instant cam/screen switching
 * - Queues ICE candidates until remoteDescription is set
 * - Fetches STUN + TURN relay servers from /api/rtc-config for cross-NAT connectivity
 * - Explicitly unlocks browser audio/video playback and shows live ICE connection status
 */
export class VoiceManager {
  constructor({ sendWs, getMe, fetchRtcConfig, onStateChange, toast }) {
    this.sendWs = sendWs;
    this.getMe = getMe;
    this.fetchRtcConfig = fetchRtcConfig;
    this.onStateChange = onStateChange;
    this.toast = toast;

    this.channelId = null;
    this.channelName = '';
    this.muted = false;
    this.deafened = false;
    this.videoOn = false;
    this.screenOn = false;
    this.stageVisible = false;
    this.spotlightPeerId = null; // null | 'self' | peerUserId
    this.autoplayBlocked = false;

    this.localAudioStream = null;
    this.localVideoStream = null;
    this.localScreenStream = null;

    // Map<peerUserId, { pc, audioTransceiver, videoTransceiver, remoteAudioStream, remoteVideoStream, audioEl, user, pendingIce, makingOffer, ignoreOffer, state, volume }>
    this.peers = new Map();
    this.speakingTimer = null;
    this.audioCtx = null;
    this.iceConfig = {
      iceServers: [
        { urls: 'stun:stun.cloudflare.com:3478' },
        { urls: 'stun:stun.l.google.com:19302' }
      ]
    };
  }

  async loadIceConfig() {
    try {
      const cfg = await this.fetchRtcConfig();
      if (cfg && Array.isArray(cfg.iceServers) && cfg.iceServers.length) {
        this.iceConfig = { iceServers: cfg.iceServers, iceCandidatePoolSize: 4 };
      }
    } catch {
      // keep default STUN fallback
    }
  }

  async join(channelId, channelName) {
    if (this.channelId === channelId) {
      this.stageVisible = true;
      this.renderStage();
      return;
    }
    if (this.channelId) {
      this.leave();
    }

    await this.loadIceConfig();

    this.channelId = channelId;
    this.channelName = channelName;
    this.stageVisible = true;
    this.spotlightPeerId = null;
    this.muted = false;

    // Acquire microphone
    try {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        this.localAudioStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        });
        this.startSpeakingDetector(this.localAudioStream);
      } else {
        throw new Error('no mediaDevices');
      }
    } catch {
      this.muted = true;
      this.toast('未检测到麦克风或未授权，已以「仅收听」模式加入语音');
    }

    this.sendWs({
      type: 'voice_join',
      channelId,
      muted: this.muted,
      deafened: this.deafened,
      video: false,
      screen: false
    });

    this.onStateChange();
    this.renderStage();
  }

  leave() {
    if (!this.channelId) return;
    this.sendWs({ type: 'voice_leave' });

    for (const peerId of Array.from(this.peers.keys())) {
      this.cleanupPeer(peerId);
    }
    this.stopTrackStream(this.localAudioStream);
    this.stopTrackStream(this.localVideoStream);
    this.stopTrackStream(this.localScreenStream);
    this.localAudioStream = null;
    this.localVideoStream = null;
    this.localScreenStream = null;

    if (this.speakingTimer) {
      clearInterval(this.speakingTimer);
      this.speakingTimer = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }

    this.channelId = null;
    this.channelName = '';
    this.videoOn = false;
    this.screenOn = false;
    this.stageVisible = false;
    this.spotlightPeerId = null;
    this.autoplayBlocked = false;
    this.onStateChange();
    this.renderStage();
  }

  stopTrackStream(stream) {
    if (!stream) return;
    stream.getTracks().forEach(t => t.stop());
  }

  startSpeakingDetector(stream) {
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return;
      this.audioCtx = new AudioContextClass();
      const source = this.audioCtx.createMediaStreamSource(stream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      let lastSpeaking = false;

      this.speakingTimer = setInterval(() => {
        if (!this.channelId) return;
        analyser.getByteFrequencyData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i];
        const avg = sum / data.length;
        const speaking = !this.muted && avg > 14;
        if (speaking !== lastSpeaking) {
          lastSpeaking = speaking;
          this.sendWs({ type: 'voice_state', channelId: this.channelId, speaking });
          const selfTile = document.querySelector('[data-tile-id="self"]');
          if (selfTile) selfTile.classList.toggle('speaking', speaking);
        }
      }, 200);
    } catch {}
  }

  async toggleMute() {
    if (!this.localAudioStream && this.channelId && this.muted) {
      // Retry grabbing mic if user previously joined listen-only
      try {
        this.localAudioStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
        this.startSpeakingDetector(this.localAudioStream);
        await this.syncLocalTracksToPeers();
      } catch {
        this.toast('无法获取麦克风权限，请在浏览器地址栏左侧允许麦克风');
        return;
      }
    }
    this.muted = !this.muted;
    if (this.localAudioStream) {
      this.localAudioStream.getAudioTracks().forEach(t => { t.enabled = !this.muted; });
    }
    if (this.channelId) {
      this.sendWs({ type: 'voice_state', channelId: this.channelId, muted: this.muted, speaking: false });
    }
    this.onStateChange();
    this.renderStage();
  }

  toggleDeafen() {
    this.deafened = !this.deafened;
    if (this.deafened && !this.muted) {
      this.muted = true;
      if (this.localAudioStream) {
        this.localAudioStream.getAudioTracks().forEach(t => { t.enabled = false; });
      }
    }
    for (const p of this.peers.values()) {
      if (p.audioEl) p.audioEl.muted = this.deafened;
    }
    if (this.channelId) {
      this.sendWs({ type: 'voice_state', channelId: this.channelId, muted: this.muted, deafened: this.deafened });
    }
    this.onStateChange();
  }

  async toggleCamera() {
    if (!this.channelId) {
      this.toast('请先加入一个语音频道');
      return;
    }
    if (this.videoOn) {
      this.stopTrackStream(this.localVideoStream);
      this.localVideoStream = null;
      this.videoOn = false;
    } else {
      try {
        this.localVideoStream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }
        });
        this.videoOn = true;
        this.stageVisible = true;
      } catch {
        this.toast('无法打开摄像头，请检查浏览器摄像头权限');
        return;
      }
    }
    await this.syncLocalTracksToPeers();
    this.sendWs({ type: 'voice_state', channelId: this.channelId, video: this.videoOn });
    this.onStateChange();
    this.renderStage();
  }

  async toggleScreenShare() {
    if (!this.channelId) {
      this.toast('请先加入一个语音频道');
      return;
    }
    if (this.screenOn) {
      this.stopTrackStream(this.localScreenStream);
      this.localScreenStream = null;
      this.screenOn = false;
    } else {
      try {
        this.localScreenStream = await navigator.mediaDevices.getDisplayMedia({
          video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } },
          audio: true
        });
        this.screenOn = true;
        this.stageVisible = true;
        const vTrack = this.localScreenStream.getVideoTracks()[0];
        if (vTrack) {
          vTrack.onended = () => {
            if (this.screenOn) this.toggleScreenShare();
          };
        }
      } catch {
        this.toast('已取消屏幕共享');
        return;
      }
    }
    await this.syncLocalTracksToPeers();
    this.sendWs({ type: 'voice_state', channelId: this.channelId, screen: this.screenOn });
    this.onStateChange();
    this.renderStage();
  }

  getActiveAudioTrack() {
    return this.localAudioStream?.getAudioTracks()[0] || null;
  }

  getActiveVideoTrack() {
    if (this.localScreenStream) return this.localScreenStream.getVideoTracks()[0] || null;
    if (this.localVideoStream) return this.localVideoStream.getVideoTracks()[0] || null;
    return null;
  }

  async syncLocalTracksToPeers() {
    const audioTrack = this.getActiveAudioTrack();
    const videoTrack = this.getActiveVideoTrack();
    for (const entry of this.peers.values()) {
      try {
        if (entry.audioTransceiver) {
          await entry.audioTransceiver.sender.replaceTrack(audioTrack);
        }
        if (entry.videoTransceiver) {
          await entry.videoTransceiver.sender.replaceTrack(videoTrack);
        }
      } catch (e) {
        console.warn('replaceTrack failed:', e);
      }
    }
  }

  unlockAllAudio() {
    this.autoplayBlocked = false;
    for (const entry of this.peers.values()) {
      if (entry.audioEl) {
        entry.audioEl.muted = this.deafened;
        entry.audioEl.play().catch(() => {});
      }
    }
    document.querySelectorAll('#voice-video-grid video').forEach(v => v.play().catch(() => {}));
    this.renderStage();
  }

  createPeerConnection(peerUser) {
    const pc = new RTCPeerConnection(this.iceConfig);
    const remoteAudioStream = new MediaStream();
    const remoteVideoStream = new MediaStream();

    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.muted = this.deafened;
    audioEl.volume = 1.0;
    audioEl.srcObject = remoteAudioStream;
    document.getElementById('remote-audio-container').appendChild(audioEl);

    // Always allocate persistent audio + video transceivers so replaceTrack() works without renegotiation!
    const audioTransceiver = pc.addTransceiver('audio', { direction: 'sendrecv' });
    const videoTransceiver = pc.addTransceiver('video', { direction: 'sendrecv' });

    const localAudio = this.getActiveAudioTrack();
    const localVideo = this.getActiveVideoTrack();
    if (localAudio) audioTransceiver.sender.replaceTrack(localAudio).catch(() => {});
    if (localVideo) videoTransceiver.sender.replaceTrack(localVideo).catch(() => {});

    const meId = this.getMe()?.id || '';
    const polite = meId < peerUser.userId;

    const entry = {
      pc,
      audioTransceiver,
      videoTransceiver,
      remoteAudioStream,
      remoteVideoStream,
      audioEl,
      user: peerUser,
      pendingIce: [],
      makingOffer: false,
      ignoreOffer: false,
      polite,
      state: 'connecting',
      volume: 1.0
    };
    this.peers.set(peerUser.userId, entry);

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.sendWs({
          type: 'webrtc_ice',
          targetUserId: peerUser.userId,
          channelId: this.channelId,
          candidate: ev.candidate
        });
      }
    };

    pc.onnegotiationneeded = async () => {
      try {
        entry.makingOffer = true;
        await pc.setLocalDescription();
        this.sendWs({
          type: 'webrtc_offer',
          targetUserId: peerUser.userId,
          channelId: this.channelId,
          sdp: pc.localDescription
        });
      } catch (err) {
        console.warn('onnegotiationneeded error:', err);
      } finally {
        entry.makingOffer = false;
      }
    };

    pc.ontrack = (ev) => {
      const track = ev.track;
      if (!track) return;

      if (track.kind === 'audio') {
        remoteAudioStream.getAudioTracks().forEach(t => remoteAudioStream.removeTrack(t));
        remoteAudioStream.addTrack(track);
        audioEl.srcObject = remoteAudioStream;
        audioEl.muted = this.deafened;
        audioEl.play().catch(() => {
          this.autoplayBlocked = true;
          this.renderStage();
        });
      } else if (track.kind === 'video') {
        remoteVideoStream.getVideoTracks().forEach(t => remoteVideoStream.removeTrack(t));
        remoteVideoStream.addTrack(track);
        track.onunmute = () => this.renderStage();
        track.onmute = () => this.renderStage();
        track.onended = () => this.renderStage();
        this.renderStage();
      }
    };

    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState;
      if (s === 'connected' || s === 'completed') {
        entry.state = 'connected';
      } else if (s === 'failed') {
        entry.state = 'failed';
        // Automatic ICE restart on failure
        try { pc.restartIce(); } catch {}
      } else if (s === 'disconnected') {
        entry.state = 'reconnecting';
      } else {
        entry.state = 'connecting';
      }
      this.renderStage();
    };

    return entry;
  }

  cleanupPeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    try { entry.pc.close(); } catch {}
    if (entry.audioEl && entry.audioEl.parentNode) {
      entry.audioEl.parentNode.removeChild(entry.audioEl);
    }
    if (this.spotlightPeerId === peerId) this.spotlightPeerId = null;
    this.peers.delete(peerId);
  }

  // ==================== WS SIGNALING HANDLERS (PERFECT NEGOTIATION) ====================
  async handleVoiceJoined(peers) {
    for (const peer of peers) {
      if (!this.peers.has(peer.userId)) {
        this.createPeerConnection(peer);
      }
    }
    this.renderStage();
  }

  handlePeerJoined(peer) {
    if (!this.peers.has(peer.userId)) {
      this.createPeerConnection(peer);
    } else {
      this.peers.get(peer.userId).user = peer;
    }
    this.renderStage();
  }

  handlePeerLeft(userId) {
    this.cleanupPeer(userId);
    this.renderStage();
  }

  async handleOffer(fromUserId, sdp, peerInfo) {
    let entry = this.peers.get(fromUserId);
    if (!entry) {
      entry = this.createPeerConnection(peerInfo || { userId: fromUserId, display_name: '好友', avatar_color: '#ea580c' });
    }
    const pc = entry.pc;
    try {
      const offerCollision = entry.makingOffer || pc.signalingState !== 'stable';
      entry.ignoreOffer = !entry.polite && offerCollision;
      if (entry.ignoreOffer) return;

      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      await this.flushPendingIce(entry);

      await pc.setLocalDescription();
      this.sendWs({
        type: 'webrtc_answer',
        targetUserId: fromUserId,
        channelId: this.channelId,
        sdp: pc.localDescription
      });
    } catch (err) {
      console.warn('handleOffer error:', err);
    }
  }

  async handleAnswer(fromUserId, sdp) {
    const entry = this.peers.get(fromUserId);
    if (!entry) return;
    try {
      if (entry.pc.signalingState === 'have-local-offer') {
        await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
        await this.flushPendingIce(entry);
      }
    } catch (err) {
      console.warn('handleAnswer error:', err);
    }
  }

  async handleIce(fromUserId, candidate) {
    const entry = this.peers.get(fromUserId);
    if (!entry || !candidate) return;
    if (!entry.pc.remoteDescription || !entry.pc.remoteDescription.type) {
      entry.pendingIce.push(candidate);
      return;
    }
    try {
      await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (err) {
      if (!entry.ignoreOffer) console.warn('addIceCandidate error:', err);
    }
  }

  async flushPendingIce(entry) {
    while (entry.pendingIce.length > 0) {
      const c = entry.pendingIce.shift();
      try {
        await entry.pc.addIceCandidate(new RTCIceCandidate(c));
      } catch {}
    }
  }

  updatePeerStatesFromRooms(voiceRooms) {
    if (!this.channelId || !voiceRooms[this.channelId]) return;
    const roomList = voiceRooms[this.channelId];
    for (const member of roomList) {
      const entry = this.peers.get(member.userId);
      if (entry) {
        entry.user = { ...entry.user, ...member };
      }
    }
    if (this.stageVisible) this.renderStage();
  }

  renderStage() {
    const stageEl = document.getElementById('voice-stage');
    const gridEl = document.getElementById('voice-video-grid');
    const titleEl = document.getElementById('voice-stage-title');
    if (!stageEl || !gridEl) return;

    if (!this.channelId || !this.stageVisible) {
      stageEl.classList.add('hidden');
      return;
    }

    stageEl.classList.remove('hidden');
    titleEl.textContent = `🔊 ${this.channelName} · ${this.peers.size + 1} 人在房间`;
    gridEl.innerHTML = '';

    if (this.autoplayBlocked) {
      const unlockBar = document.createElement('button');
      unlockBar.className = 'btn btn-primary';
      unlockBar.style.cssText = 'grid-column:1/-1;padding:10px;';
      unlockBar.textContent = '🔊 浏览器拦截了自动播放，点这里立即开启对方声音';
      unlockBar.addEventListener('click', () => this.unlockAllAudio());
      gridEl.appendChild(unlockBar);
    }

    const me = this.getMe();
    const myVideoStream = this.localScreenStream || this.localVideoStream;
    gridEl.appendChild(this.buildVideoTile({
      id: 'self',
      name: `${me?.display_name || '我'} (你)`,
      user: me,
      videoStream: myVideoStream,
      hasVideo: Boolean(myVideoStream),
      muted: this.muted,
      screen: this.screenOn,
      speaking: false,
      stateText: this.muted ? '已静音' : '麦克风开启'
    }));

    for (const [peerId, entry] of this.peers.entries()) {
      const vTrack = entry.remoteVideoStream.getVideoTracks()[0];
      const hasLiveVideo = Boolean(vTrack && vTrack.readyState === 'live' && !vTrack.muted && (entry.user?.video || entry.user?.screen || vTrack.enabled));
      const stateMap = {
        connected: '● 已连通',
        connecting: '◌ 连接中...',
        reconnecting: '◌ 重连中...',
        failed: '✕ 连接受阻'
      };
      gridEl.appendChild(this.buildVideoTile({
        id: peerId,
        name: entry.user?.display_name || peerId.slice(0, 6),
        user: entry.user,
        videoStream: entry.remoteVideoStream,
        hasVideo: hasLiveVideo,
        muted: Boolean(entry.user?.muted),
        screen: Boolean(entry.user?.screen),
        speaking: Boolean(entry.user?.speaking),
        stateText: stateMap[entry.state] || '◌ 连接中',
        stateKey: entry.state,
        volume: entry.volume,
        onVolume: (vol) => {
          entry.volume = vol;
          if (entry.audioEl) entry.audioEl.volume = vol;
        },
        onReconnect: () => {
          try { entry.pc.restartIce(); } catch {}
          this.toast('正在重新建立音视频连接...');
        }
      }));
    }
  }

  buildVideoTile({ id, name, user, videoStream, hasVideo, muted, screen, speaking, stateText, stateKey, volume, onVolume, onReconnect }) {
    const tile = document.createElement('div');
    const isSpotlight = this.spotlightPeerId === id;
    tile.className = `video-tile${speaking ? ' speaking' : ''}${isSpotlight ? ' spotlight' : ''}`;
    tile.dataset.tileId = id;

    if (hasVideo && videoStream) {
      const vid = document.createElement('video');
      vid.autoplay = true;
      vid.playsInline = true;
      vid.muted = true; // remote audio comes from dedicated <audio> element
      vid.srcObject = videoStream;
      vid.addEventListener('loadedmetadata', () => vid.play().catch(() => {}));
      tile.appendChild(vid);
      // Click video to toggle large spotlight view (like Discord Watch Stream)
      vid.style.cursor = 'pointer';
      vid.title = isSpotlight ? '点击恢复网格视图' : '点击放大查看画面';
      vid.addEventListener('click', () => {
        this.spotlightPeerId = isSpotlight ? null : id;
        this.renderStage();
      });
    } else {
      const av = document.createElement('div');
      av.className = 'avatar avatar-lg';
      av.style.backgroundColor = user?.avatar_color || '#ea580c';
      if (user?.avatar_url) av.style.backgroundImage = `url('${user.avatar_url}')`;
      else av.textContent = (user?.display_name || name || '?')[0].toUpperCase();
      tile.appendChild(av);
    }

    const lbl = document.createElement('div');
    lbl.className = 'video-tile-label';
    lbl.textContent = `${name}${muted ? ' 🔇' : ''}${screen ? ' 🖥️ 共享中' : ''}`;
    tile.appendChild(lbl);

    const statusBadge = document.createElement('div');
    statusBadge.className = `video-tile-status ${stateKey || ''}`;
    statusBadge.textContent = stateText || '';
    if (stateKey === 'failed' && onReconnect) {
      statusBadge.style.cursor = 'pointer';
      statusBadge.title = '点击重试连接';
      statusBadge.addEventListener('click', (e) => {
        e.stopPropagation();
        onReconnect();
      });
    }
    tile.appendChild(statusBadge);

    if (typeof onVolume === 'function') {
      const volWrap = document.createElement('div');
      volWrap.className = 'video-tile-vol';
      volWrap.innerHTML = `🔊<input type="range" min="0" max="1" step="0.05" value="${volume ?? 1}" title="调整对方音量" />`;
      volWrap.querySelector('input').addEventListener('input', (e) => onVolume(Number(e.target.value)));
      tile.appendChild(volWrap);
    }

    return tile;
  }
}
