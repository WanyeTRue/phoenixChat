/**
 * Zero-dependency Web Audio API Sound Effects & Voice Soundboard Engine.
 * Produces crisp, pleasant Discord-like UI feedback tones without external audio files.
 */
class SoundEngine {
  constructor() {
    this.ctx = null;
    this.enabled = localStorage.getItem('phoenix_sounds') !== '0';
  }

  ensureCtx() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.ctx = new AC();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  setEnabled(val) {
    this.enabled = Boolean(val);
    localStorage.setItem('phoenix_sounds', this.enabled ? '1' : '0');
  }

  tone(freq, startOffset, duration, { type = 'sine', gain = 0.14, slideTo = null } = {}) {
    if (!this.enabled) return;
    const ctx = this.ensureCtx();
    if (!ctx) return;

    const now = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (slideTo) {
      osc.frequency.exponentialRampToValueAtTime(slideTo, now + duration);
    }

    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(gain, now + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(g);
    g.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  // ==================== VOICE & UI FEEDBACK SOUNDS ====================
  voiceJoin() {
    this.tone(523.25, 0.0, 0.16, { type: 'triangle', gain: 0.16 });   // C5
    this.tone(659.25, 0.07, 0.18, { type: 'sine', gain: 0.14 });      // E5
    this.tone(783.99, 0.14, 0.28, { type: 'triangle', gain: 0.16 });  // G5
  }

  voiceLeave() {
    this.tone(659.25, 0.0, 0.14, { type: 'triangle', gain: 0.14 });   // E5
    this.tone(440.0, 0.09, 0.24, { type: 'sine', gain: 0.14 });       // A4
  }

  peerJoin() {
    this.tone(587.33, 0.0, 0.12, { type: 'sine', gain: 0.12 });       // D5
    this.tone(880.0, 0.08, 0.20, { type: 'sine', gain: 0.12 });       // A5
  }

  peerLeave() {
    this.tone(523.25, 0.0, 0.11, { type: 'sine', gain: 0.10 });
    this.tone(392.0, 0.08, 0.18, { type: 'sine', gain: 0.10 });
  }

  mute(isMuted) {
    if (isMuted) {
      this.tone(380, 0, 0.09, { type: 'sine', gain: 0.12, slideTo: 240 });
    } else {
      this.tone(300, 0, 0.09, { type: 'sine', gain: 0.12, slideTo: 480 });
    }
  }

  deafen(isDeafened) {
    if (isDeafened) {
      this.tone(320, 0, 0.09, { type: 'triangle', gain: 0.12 });
      this.tone(220, 0.08, 0.12, { type: 'triangle', gain: 0.12 });
    } else {
      this.tone(260, 0, 0.09, { type: 'triangle', gain: 0.12 });
      this.tone(420, 0.08, 0.12, { type: 'triangle', gain: 0.12 });
    }
  }

  screenShare(on) {
    if (on) {
      this.tone(660, 0, 0.10, { type: 'sine', gain: 0.13 });
      this.tone(990, 0.08, 0.18, { type: 'sine', gain: 0.13 });
    } else {
      this.tone(660, 0, 0.12, { type: 'sine', gain: 0.10, slideTo: 440 });
    }
  }

  messagePop() {
    this.tone(740, 0, 0.08, { type: 'sine', gain: 0.09, slideTo: 920 });
  }

  mentionPing() {
    this.tone(880, 0, 0.10, { type: 'triangle', gain: 0.15 });
    this.tone(1174.66, 0.09, 0.22, { type: 'triangle', gain: 0.15 });
  }

  ringOnce() {
    this.tone(659.25, 0, 0.18, { type: 'sine', gain: 0.15 });
    this.tone(783.99, 0.2, 0.18, { type: 'sine', gain: 0.15 });
    this.tone(987.77, 0.4, 0.25, { type: 'sine', gain: 0.15 });
  }

  // ==================== FREE VOICE SOUNDBOARD (ZERO NITRO!) ====================
  playSoundboard(id) {
    switch (id) {
      case 'fanfare':
        this.tone(523.25, 0.0, 0.14, { type: 'sawtooth', gain: 0.09 });
        this.tone(659.25, 0.13, 0.14, { type: 'sawtooth', gain: 0.09 });
        this.tone(783.99, 0.26, 0.14, { type: 'sawtooth', gain: 0.09 });
        this.tone(1046.5, 0.40, 0.45, { type: 'sawtooth', gain: 0.11 });
        break;
      case 'rimshot':
        this.tone(180, 0.0, 0.08, { type: 'triangle', gain: 0.22, slideTo: 70 });
        this.tone(240, 0.14, 0.09, { type: 'triangle', gain: 0.22, slideTo: 90 });
        this.tone(1200, 0.30, 0.28, { type: 'sawtooth', gain: 0.06, slideTo: 300 });
        break;
      case 'alert':
        this.tone(880, 0.0, 0.16, { type: 'square', gain: 0.08 });
        this.tone(660, 0.18, 0.16, { type: 'square', gain: 0.08 });
        this.tone(880, 0.36, 0.16, { type: 'square', gain: 0.08 });
        break;
      case 'boing':
        this.tone(220, 0.0, 0.35, { type: 'sine', gain: 0.18, slideTo: 780 });
        break;
      case 'powerup':
        [330, 392, 493.88, 587.33, 659.25, 783.99].forEach((f, i) => {
          this.tone(f, i * 0.055, 0.12, { type: 'triangle', gain: 0.12 });
        });
        break;
      case 'sad':
        this.tone(392.0, 0.0, 0.25, { type: 'triangle', gain: 0.14 });
        this.tone(369.99, 0.26, 0.25, { type: 'triangle', gain: 0.14 });
        this.tone(349.23, 0.52, 0.25, { type: 'triangle', gain: 0.14 });
        this.tone(329.63, 0.78, 0.50, { type: 'triangle', gain: 0.14, slideTo: 290 });
        break;
    }
  }
}

export const sounds = new SoundEngine();
