/**
 * WebRTC Full-Mesh Voice, Video & HD Screen Sharing Engine for phoenixChat.
 * Works over LAN and public internet (STUN configured, easily extendable with TURN).
 */
export class VoiceManager {
  constructor({ sendWs, getMe, onStateChange, toast }) {
    this.sendWs = sendWs;
    this.getMe = getMe;
    this.onStateChange = onStateChange;
    this.toast = toast;

    this.channelId = null;
    this.channelName = '';
    this.muted = false;
    this.deafened = false;
    this.videoOn = false;
    this.screenOn = false;
    this.stageVisible = false;

    this.localAudioStream = null;
    this.localVideoStream = null;
    this.localScreenStream = null;

    // Map<peerUserId, { pc, stream, audioEl, user }>
    this.peers = new Map();
    this.speakingTimer = null;
    this.audioCtx = null;

    this.iceConfig = {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
      ]
    };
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

    this.channelId = channelId;
    this.channelName = channelName;
    this.stageVisible = true;

    // Try capturing microphone; gracefully fall back to listen-only if no mic or permission denied
    try {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        this.localAudioStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
        this.startSpeakingDetector(this.localAudioStream);
      }
    } catch (err) {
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
        const speaking = !this.muted && avg > 16;
        if (speaking !== lastSpeaking) {
          lastSpeaking = speaking;
          this.sendWs({ type: 'voice_state', channelId: this.channelId, speaking });
        }
      }, 220);
    } catch {
      // ignore if audio context blocked
    }
  }

  toggleMute() {
    this.muted = !this.muted;
    if (this.localAudioStream) {
      this.localAudioStream.getAudioTracks().forEach(t => { t.enabled = !this.muted; });
    }
    if (this.channelId) {
      this.sendWs({ type: 'voice_state', channelId: this.channelId, muted: this.muted, speaking: false });
    }
    this.onStateChange();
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
      await this.renegotiateAllPeers();
    } else {
      try {
        this.localVideoStream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }
        });
        this.videoOn = true;
        this.stageVisible = true;
        await this.renegotiateAllPeers();
      } catch {
        this.toast('无法打开摄像头，请检查浏览器权限');
        return;
      }
    }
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
      await this.renegotiateAllPeers();
    } else {
      try {
        // 1080p 60fps screen share — completely free, no Nitro!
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
        await this.renegotiateAllPeers();
      } catch {
        this.toast('已取消屏幕共享');
        return;
      }
    }
    this.sendWs({ type: 'voice_state', channelId: this.channelId, screen: this.screenOn });
    this.onStateChange();
    this.renderStage();
  }

  getActiveLocalTracks() {
    const tracks = [];
    if (this.localAudioStream) tracks.push(...this.localAudioStream.getAudioTracks());
    if (this.localScreenStream) {
      tracks.push(...this.localScreenStream.getTracks());
    } else if (this.localVideoStream) {
      tracks.push(...this.localVideoStream.getVideoTracks());
    }
    return tracks;
  }

  createPeerConnection(peerUser) {
    const pc = new RTCPeerConnection(this.iceConfig);
    const remoteStream = new MediaStream();

    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.muted = this.deafened;
    audioEl.srcObject = remoteStream;
    document.getElementById('remote-audio-container').appendChild(audioEl);

    const peerEntry = { pc, stream: remoteStream, audioEl, user: peerUser };
    this.peers.set(peerUser.userId, peerEntry);

    for (const track of this.getActiveLocalTracks()) {
      pc.addTrack(track, new MediaStream([track]));
    }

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

    pc.ontrack = (ev) => {
      ev.streams[0]?.getTracks().forEach(t => {
        if (!remoteStream.getTracks().find(x => x.id === t.id)) {
          remoteStream.addTrack(t);
        }
      });
      if (ev.track && !remoteStream.getTracks().find(x => x.id === ev.track.id)) {
        remoteStream.addTrack(ev.track);
      }
      this.renderStage();
    };

    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) {
        this.cleanupPeer(peerUser.userId);
        this.renderStage();
      }
    };

    return peerEntry;
  }

  async renegotiateAllPeers() {
    const activeTracks = this.getActiveLocalTracks();
    for (const [peerId, entry] of this.peers.entries()) {
      const pc = entry.pc;
      // Remove old senders
      for (const sender of pc.getSenders()) {
        try { pc.removeTrack(sender); } catch {}
      }
      for (const track of activeTracks) {
        pc.addTrack(track, new MediaStream([track]));
      }
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        this.sendWs({
          type: 'webrtc_offer',
          targetUserId: peerId,
          channelId: this.channelId,
          sdp: pc.localDescription
        });
      } catch {}
    }
  }

  cleanupPeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    try { entry.pc.close(); } catch {}
    if (entry.audioEl && entry.audioEl.parentNode) {
      entry.audioEl.parentNode.removeChild(entry.audioEl);
    }
    this.peers.delete(peerId);
  }

  // ==================== WS SIGNALING HANDLERS ====================
  async handleVoiceJoined(peers) {
    for (const peer of peers) {
      const entry = this.createPeerConnection(peer);
      try {
        const offer = await entry.pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
        await entry.pc.setLocalDescription(offer);
        this.sendWs({
          type: 'webrtc_offer',
          targetUserId: peer.userId,
          channelId: this.channelId,
          sdp: entry.pc.localDescription
        });
      } catch {}
    }
    this.renderStage();
  }

  handlePeerJoined(peer) {
    if (!this.peers.has(peer.userId)) {
      this.createPeerConnection(peer);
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
    try {
      await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
      const answer = await entry.pc.createAnswer();
      await entry.pc.setLocalDescription(answer);
      this.sendWs({
        type: 'webrtc_answer',
        targetUserId: fromUserId,
        channelId: this.channelId,
        sdp: entry.pc.localDescription
      });
    } catch {}
  }

  async handleAnswer(fromUserId, sdp) {
    const entry = this.peers.get(fromUserId);
    if (!entry) return;
    try {
      await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
    } catch {}
  }

  async handleIce(fromUserId, candidate) {
    const entry = this.peers.get(fromUserId);
    if (!entry || !candidate) return;
    try {
      await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch {}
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

    const me = this.getMe();
    // Self tile
    const selfTile = document.createElement('div');
    selfTile.className = 'video-tile';
    const myVideoStream = this.localScreenStream || this.localVideoStream;
    if (myVideoStream) {
      const vid = document.createElement('video');
      vid.autoplay = true;
      vid.muted = true;
      vid.playsInline = true;
      vid.srcObject = myVideoStream;
      selfTile.appendChild(vid);
    } else {
      const av = document.createElement('div');
      av.className = 'avatar avatar-lg';
      av.style.backgroundColor = me?.avatar_color || '#ea580c';
      if (me?.avatar_url) av.style.backgroundImage = `url(${me.avatar_url})`;
      else av.textContent = (me?.display_name || '?')[0].toUpperCase();
      selfTile.appendChild(av);
    }
    const selfLbl = document.createElement('div');
    selfLbl.className = 'video-tile-label';
    selfLbl.textContent = `${me?.display_name || '我'} (你)${this.muted ? ' 🔇' : ''}${this.screenOn ? ' 🖥️' : ''}`;
    selfTile.appendChild(selfLbl);
    gridEl.appendChild(selfTile);

    // Remote peer tiles
    for (const [peerId, entry] of this.peers.entries()) {
      const tile = document.createElement('div');
      tile.className = 'video-tile';
      const hasVideo = entry.stream.getVideoTracks().some(t => t.readyState === 'live');
      if (hasVideo) {
        const vid = document.createElement('video');
        vid.autoplay = true;
        vid.playsInline = true;
        vid.muted = true; // audio handled by dedicated audio element
        vid.srcObject = entry.stream;
        tile.appendChild(vid);
      } else {
        const av = document.createElement('div');
        av.className = 'avatar avatar-lg';
        av.style.backgroundColor = entry.user?.avatar_color || '#0284c7';
        if (entry.user?.avatar_url) av.style.backgroundImage = `url(${entry.user.avatar_url})`;
        else av.textContent = (entry.user?.display_name || '?')[0].toUpperCase();
        tile.appendChild(av);
      }
      const lbl = document.createElement('div');
      lbl.className = 'video-tile-label';
      lbl.textContent = entry.user?.display_name || peerId.slice(0, 6);
      tile.appendChild(lbl);
      gridEl.appendChild(tile);
    }
  }
}
