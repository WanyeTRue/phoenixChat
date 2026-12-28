import { sounds } from './sounds.js';

/**
 * Production WebRTC Voice, Video & 1080p Screen Sharing Engine for phoenixChat.
 * Features:
 * - Synthesized audio feedback on join / leave / peer join / mute / deafen / screen share
 * - True RMS Voice Activity Detection (VAD) on BOTH local mic AND received remote audio streams
 *   -> Avatar ring glows ONLY when real voice audio is detected and turns off cleanly when silent!
 * - Push-to-Talk (hold V) & Voice Activity modes, adjustable sensitivity threshold
 * - Mic / Camera / Speaker device selection (setSinkId)
 * - Perfect Negotiation + persistent transceivers + ICE candidate queueing + TURN relay
 * - Spotlight, Native Fullscreen, and Picture-in-Picture (PiP) for video & 1080p screen share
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
    this.spotlightPeerId = null;
    this.autoplayBlocked = false;

    // Audio settings persisted in localStorage
    this.vadThreshold = Number(localStorage.getItem('phoenix_vad_threshold')) || 0.024;
    this.pttMode = localStorage.getItem('phoenix_ptt_mode') === '1';
    this.pttPressed = false;
    this.selectedMicId = localStorage.getItem('phoenix_mic_id') || '';
    this.selectedCamId = localStorage.getItem('phoenix_cam_id') || '';
    this.selectedSpeakerId = localStorage.getItem('phoenix_speaker_id') || '';

    this.localAudioStream = null;
    this.localVideoStream = null;
    this.localScreenStream = null;
    this.localSpeaking = false;
    this.localLevel = 0; // 0..1 for live mic meter

    // Map<peerUserId, PeerEntry>
    this.peers = new Map();
    this.vadTimer = null;
    this.audioCtx = null;
    this.localAnalyser = null;
    this.localLastLoudAt = 0;

    this.iceConfig = {
      iceServers: [
        { urls: 'stun:stun.cloudflare.com:3478' },
        { urls: 'stun:stun.l.google.com:19302' }
      ]
    };

    this.bindPttKeys();
  }

  bindPttKeys() {
    window.addEventListener('keydown', (e) => {
      if (!this.pttMode || !this.channelId || this.deafened) return;
      if (e.code !== 'KeyV' || e.repeat) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      this.pttPressed = true;
      this.applyMicEnabledState();
      sounds.mute(false);
    });
    window.addEventListener('keyup', (e) => {
      if (!this.pttMode || !this.channelId) return;
      if (e.code !== 'KeyV') return;
      this.pttPressed = false;
      this.applyMicEnabledState();
    });
  }

  applyMicEnabledState() {
    if (!this.localAudioStream) return;
    const shouldTransmit = !this.muted && !this.deafened && (!this.pttMode || this.pttPressed);
    this.localAudioStream.getAudioTracks().forEach(t => { t.enabled = shouldTransmit; });
  }

  setVadThreshold(val) {
    this.vadThreshold = Math.min(Math.max(Number(val) || 0.024, 0.005), 0.15);
    localStorage.setItem('phoenix_vad_threshold', String(this.vadThreshold));
  }

  setPttMode(enabled) {
    this.pttMode = Boolean(enabled);
    this.pttPressed = false;
    localStorage.setItem('phoenix_ptt_mode', this.pttMode ? '1' : '0');
    this.applyMicEnabledState();
    this.onStateChange();
  }

  async setAudioDevices({ micId, camId, speakerId }) {
    if (micId !== undefined) {
      this.selectedMicId = micId;
      localStorage.setItem('phoenix_mic_id', micId);
      if (this.channelId && this.localAudioStream) {
        await this.acquireLocalMic();
        await this.syncLocalTracksToPeers();
      }
    }
    if (camId !== undefined) {
      this.selectedCamId = camId;
      localStorage.setItem('phoenix_cam_id', camId);
      if (this.channelId && this.videoOn) {
        this.stopTrackStream(this.localVideoStream);
        await this.acquireLocalCamera();
        await this.syncLocalTracksToPeers();
        this.renderStage();
      }
    }
    if (speakerId !== undefined) {
      this.selectedSpeakerId = speakerId;
      localStorage.setItem('phoenix_speaker_id', speakerId);
      for (const entry of this.peers.values()) {
        if (entry.audioEl && typeof entry.audioEl.setSinkId === 'function' && speakerId) {
          entry.audioEl.setSinkId(speakerId).catch(() => {});
        }
      }
    }
  }

  async listDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return { mics: [], cams: [], speakers: [] };
    const all = await navigator.mediaDevices.enumerateDevices();
    return {
      mics: all.filter(d => d.kind === 'audioinput'),
      cams: all.filter(d => d.kind === 'videoinput'),
      speakers: all.filter(d => d.kind === 'audiooutput')
    };
  }

  ensureAudioContext() {
    if (!this.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.audioCtx = new AC();
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  computeRms(analyser) {
    const buf = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(buf);
    let sumSq = 0;
    for (let i = 0; i < buf.length; i++) {
      const norm = (buf[i] - 128) / 128;
      sumSq += norm * norm;
    }
    return Math.sqrt(sumSq / buf.length);
  }

  startVadLoop() {
    if (this.vadTimer) clearInterval(this.vadTimer);
    const HOLD_MS = 260;

    this.vadTimer = setInterval(() => {
      if (!this.channelId) return;
      const now = Date.now();
      const meId = this.getMe()?.id;

      // 1. Local mic RMS detection
      const canTalk = !this.muted && !this.deafened && (!this.pttMode || this.pttPressed);
      if (this.localAnalyser && canTalk) {
        const rms = this.computeRms(this.localAnalyser);
        this.localLevel = Math.min(rms * 4, 1);
        if (rms >= this.vadThreshold) {
          this.localLastLoudAt = now;
        }
        const speakingNow = (now - this.localLastLoudAt) < HOLD_MS;
        if (speakingNow !== this.localSpeaking) {
          this.localSpeaking = speakingNow;
          this.updateSpeakingDom('self', meId, speakingNow);
          this.sendWs({ type: 'voice_state', channelId: this.channelId, speaking: speakingNow });
        }
      } else {
        this.localLevel = 0;
        if (this.localSpeaking) {
          this.localSpeaking = false;
          this.updateSpeakingDom('self', meId, false);
          this.sendWs({ type: 'voice_state', channelId: this.channelId, speaking: false });
        }
      }

      // Live meter bar in Audio Settings modal if open
      const meterEl = document.getElementById('mic-live-meter-fill');
      if (meterEl) {
        meterEl.style.width = `${Math.round(this.localLevel * 100)}%`;
        meterEl.style.background = this.localSpeaking ? 'var(--green)' : 'var(--accent)';
      }

      // 2. Remote peers DIRECT received-audio RMS detection!
      // Guarantees the green ring glows ONLY when actual audio is arriving, and turns off cleanly when silent.
      for (const [peerId, entry] of this.peers.entries()) {
        if (entry.analyser && !this.deafened && !entry.user?.muted) {
          const rms = this.computeRms(entry.analyser);
          if (rms >= 0.016) {
            entry.lastLoudAt = now;
          }
          const remoteSpeaking = (now - (entry.lastLoudAt || 0)) < HOLD_MS;
          if (remoteSpeaking !== entry.speaking) {
            entry.speaking = remoteSpeaking;
            this.updateSpeakingDom(peerId, peerId, remoteSpeaking);
          }
        } else if (entry.speaking) {
          entry.speaking = false;
          this.updateSpeakingDom(peerId, peerId, false);
        }
      }
    }, 60);
  }

  updateSpeakingDom(tileId, userId, isSpeaking) {
    const tile = document.querySelector(`[data-tile-id="${tileId}"]`);
    if (tile) tile.classList.toggle('speaking', isSpeaking);
    if (userId) {
      document.querySelectorAll(`[data-voice-uid="${userId}"]`).forEach(el => {
        el.classList.toggle('speaking', isSpeaking);
      });
    }
  }

  async loadIceConfig() {
    try {
      const cfg = await this.fetchRtcConfig();
      if (cfg && Array.isArray(cfg.iceServers) && cfg.iceServers.length) {
        this.iceConfig = { iceServers: cfg.iceServers, iceCandidatePoolSize: 4 };
      }
    } catch {}
  }

  async acquireLocalMic() {
    this.stopTrackStream(this.localAudioStream);
    this.localAudioStream = null;
    this.localAnalyser = null;

    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    };
    if (this.selectedMicId) audioConstraints.deviceId = { ideal: this.selectedMicId };

    this.localAudioStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    this.applyMicEnabledState();

    const ctx = this.ensureAudioContext();
    if (ctx) {
      const src = ctx.createMediaStreamSource(this.localAudioStream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      this.localAnalyser = analyser;
    }
  }

  async acquireLocalCamera() {
    const videoConstraints = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
    if (this.selectedCamId) videoConstraints.deviceId = { ideal: this.selectedCamId };
    this.localVideoStream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints });
  }

  async join(channelId, channelName) {
    if (this.channelId === channelId) {
      this.stageVisible = true;
      this.renderStage();
      return;
    }
    if (this.channelId) {
      this.leave(true);
    }

    await this.loadIceConfig();

    this.channelId = channelId;
    this.channelName = channelName;
    this.stageVisible = true;
    this.spotlightPeerId = null;
    this.muted = false;
    this.localSpeaking = false;

    // Play crisp Discord-like voice join chime immediately!
    sounds.voiceJoin();

    try {
      if (navigator.mediaDevices?.getUserMedia) {
        await this.acquireLocalMic();
      } else {
        throw new Error('no mediaDevices');
      }
    } catch {
      this.muted = true;
      this.toast('未检测到麦克风或未授权，已以「仅收听」模式加入语音');
    }

    this.startVadLoop();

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

  leave(silent = false) {
    if (!this.channelId) return;
    if (!silent) sounds.voiceLeave();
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
    this.localAnalyser = null;
    this.localSpeaking = false;
    this.localLevel = 0;

    if (this.vadTimer) {
      clearInterval(this.vadTimer);
      this.vadTimer = null;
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

  async toggleMute() {
    if (!this.localAudioStream && this.channelId && this.muted) {
      try {
        await this.acquireLocalMic();
        await this.syncLocalTracksToPeers();
      } catch {
        this.toast('无法获取麦克风权限，请在浏览器地址栏左侧允许麦克风');
        return;
      }
    }
    this.muted = !this.muted;
    sounds.mute(this.muted);
    this.applyMicEnabledState();
    if (this.channelId) {
      this.sendWs({ type: 'voice_state', channelId: this.channelId, muted: this.muted, speaking: false });
    }
    this.onStateChange();
    this.renderStage();
  }

  toggleDeafen() {
    this.deafened = !this.deafened;
    sounds.deafen(this.deafened);
    if (this.deafened && !this.muted) {
      this.muted = true;
    }
    this.applyMicEnabledState();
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
        await this.acquireLocalCamera();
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
      sounds.screenShare(false);
    } else {
      try {
        this.localScreenStream = await navigator.mediaDevices.getDisplayMedia({
          video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } },
          audio: true
        });
        this.screenOn = true;
        this.stageVisible = true;
        sounds.screenShare(true);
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
        if (entry.audioTransceiver) await entry.audioTransceiver.sender.replaceTrack(audioTrack);
        if (entry.videoTransceiver) await entry.videoTransceiver.sender.replaceTrack(videoTrack);
      } catch (e) {
        console.warn('replaceTrack failed:', e);
      }
    }
  }

  unlockAllAudio() {
    this.autoplayBlocked = false;
    this.ensureAudioContext();
    for (const entry of this.peers.values()) {
      if (entry.audioEl) {
        entry.audioEl.muted = this.deafened;
        entry.audioEl.play().catch(() => {});
      }
    }
    document.querySelectorAll('#voice-video-grid video').forEach(v => v.play().catch(() => {}));
    this.renderStage();
  }

  attachRemoteAnalyser(entry) {
    try {
      const ctx = this.ensureAudioContext();
      if (!ctx || !entry.remoteAudioStream.getAudioTracks().length) return;
      const src = ctx.createMediaStreamSource(entry.remoteAudioStream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      entry.analyser = analyser;
    } catch {}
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
    if (this.selectedSpeakerId && typeof audioEl.setSinkId === 'function') {
      audioEl.setSinkId(this.selectedSpeakerId).catch(() => {});
    }
    document.getElementById('remote-audio-container').appendChild(audioEl);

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
      analyser: null,
      speaking: false,
      lastLoudAt: 0,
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
        this.attachRemoteAnalyser(entry);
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

  // ==================== WS SIGNALING HANDLERS ====================
  async handleVoiceJoined(peers) {
    for (const peer of peers) {
      if (!this.peers.has(peer.userId)) {
        this.createPeerConnection(peer);
      }
    }
    this.renderStage();
  }

  handlePeerJoined(peer) {
    sounds.peerJoin();
    if (!this.peers.has(peer.userId)) {
      this.createPeerConnection(peer);
    } else {
      this.peers.get(peer.userId).user = peer;
    }
    this.renderStage();
  }

  handlePeerLeft(userId) {
    sounds.peerLeave();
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
    const pttHint = this.pttMode ? ' · 按住 V 键说话' : '';
    titleEl.textContent = `🔊 ${this.channelName} · ${this.peers.size + 1} 人在房间${pttHint}`;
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
      speaking: this.localSpeaking,
      stateText: this.muted ? '已静音' : this.pttMode ? '按键说话 (V)' : '麦克风开启'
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
        speaking: Boolean(entry.speaking),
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

    let videoEl = null;
    if (hasVideo && videoStream) {
      const vid = document.createElement('video');
      vid.autoplay = true;
      vid.playsInline = true;
      vid.muted = true;
      vid.srcObject = videoStream;
      vid.addEventListener('loadedmetadata', () => vid.play().catch(() => {}));
      vid.style.cursor = 'pointer';
      vid.title = isSpotlight ? '点击恢复网格视图' : '点击放大查看画面';
      vid.addEventListener('click', () => {
        this.spotlightPeerId = isSpotlight ? null : id;
        this.renderStage();
      });
      tile.appendChild(vid);
      videoEl = vid;

      // Fullscreen & PiP buttons on video/screen tile
      const mediaTools = document.createElement('div');
      mediaTools.className = 'video-tile-tools';
      mediaTools.innerHTML = `
        <button type="button" class="vt-btn" data-vt="fs" title="全屏观看">⛶</button>
        ${document.pictureInPictureEnabled ? `<button type="button" class="vt-btn" data-vt="pip" title="画中画悬浮窗">⧉</button>` : ''}
      `;
      mediaTools.querySelector('[data-vt="fs"]').addEventListener('click', (e) => {
        e.stopPropagation();
        if (videoEl.requestFullscreen) videoEl.requestFullscreen().catch(() => {});
      });
      mediaTools.querySelector('[data-vt="pip"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (videoEl.requestPictureInPicture) videoEl.requestPictureInPicture().catch(() => {});
      });
      tile.appendChild(mediaTools);
    } else {
      const av = document.createElement('div');
      av.className = 'avatar avatar-lg voice-avatar';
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
