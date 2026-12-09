/**
 * WebRTC P2P Mesh Manager (Tối ưu cho tối đa 3 người)
 * - Quản lý Camera & Mic cục bộ (có hỗ trợ Chế độ Hát / Music Mode)
 * - Thiết lập kết nối P2P trực tiếp giữa các thành viên qua Firebase Signaling
 * - Phát hiện trạng thái đang hát/nói (Voice Activity Indicator)
 */

import { ICE_SERVERS } from "./config.js";

export class WebRTCMesh {
  constructor({
    onRemoteStream,
    onRemoteScreenStream,
    onScreenShareEnded,
    onPeerDisconnected,
    onSpeakingChange,
    onSendSignal,
    onError
  }) {
    this.onRemoteStream = onRemoteStream;
    this.onRemoteScreenStream = onRemoteScreenStream;
    this.onScreenShareEnded = onScreenShareEnded;
    this.onPeerDisconnected = onPeerDisconnected;
    this.onSpeakingChange = onSpeakingChange;
    this.onSendSignal = onSendSignal;
    this.onError = onError;

    this.myPeerId = null;
    this.localStream = null;
    this.screenStream = null;
    this.expectedScreenStreamId = "";
    this.micEnabled = true;
    this.camEnabled = true;
    this.musicMode = false;

    /** @type {Map<string, RTCPeerConnection>} */
    this.peers = new Map();
    /** @type {Map<string, RTCIceCandidateInit[]>} */
    this.pendingCandidates = new Map();
    /** @type {Map<string, boolean>} */
    this.makingOffer = new Map();
    /** @type {Map<string, RTCRtpSender[]>} */
    this.screenSenders = new Map();
    /** @type {Map<string, Map<string, MediaStream>>} */
    this.remotePeerStreams = new Map();

    // Audio level meter (VAD)
    this.audioCtx = null;
    this.analysers = new Map();
    this.vadTimer = null;
  }

  canScreenShare() {
    return Boolean(
      navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === "function"
    );
  }

  /**
   * Xin quyền Camera & Mic (có fallback chỉ Mic nếu thiết bị không có webcam)
   */
  async acquireLocalMedia({ musicMode = false } = {}) {
    this.musicMode = musicMode;
    this.stopLocalMedia();

    const audioConstraints = this._buildAudioConstraints(musicMode);
    const videoConstraints = {
      width: { ideal: 480, max: 640 },
      height: { ideal: 270, max: 360 },
      frameRate: { ideal: 20, max: 24 },
      facingMode: "user"
    };

    try {
      this.localStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: videoConstraints
      });
      this.micEnabled = true;
      this.camEnabled = true;
    } catch (err) {
      // Fallback 1: Thử chỉ lấy Micro (trường hợp máy bàn không có webcam)
      try {
        this.localStream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraints,
          video: false
        });
        this.micEnabled = true;
        this.camEnabled = false;
        this.onError?.("Không tìm thấy Camera, đang vào chế độ chỉ dùng Micro.");
      } catch (audioErr) {
        // Fallback 2: Chế độ chỉ nghe (không cấp quyền Cam/Mic)
        this.localStream = new MediaStream();
        this.micEnabled = false;
        this.camEnabled = false;
        this.onError?.("Chưa cấp quyền Camera/Micro (hoặc trang chưa chạy HTTPS). Bạn vẫn có thể xem và nghe.");
      }
    }

    this._applyTrackStates();
    if (this.myPeerId && this.localStream.getAudioTracks().length > 0) {
      this._attachAnalyser(this.myPeerId, this.localStream);
    }
    return this.localStream;
  }

  _buildAudioConstraints(musicMode) {
    if (musicMode) {
      // Chế độ Hát (đeo tai nghe): tắt lọc ồn & tự động nén âm để giữ giọng hát tự nhiên
      return {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
        sampleRate: 48000
      };
    }
    return {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    };
  }

  setMicEnabled(enabled) {
    this.micEnabled = Boolean(enabled);
    this._applyTrackStates();
    return this.micEnabled;
  }

  setCamEnabled(enabled) {
    if (!this.localStream || this.localStream.getVideoTracks().length === 0) {
      this.camEnabled = false;
      return false;
    }
    this.camEnabled = Boolean(enabled);
    this._applyTrackStates();
    return this.camEnabled;
  }

  /**
   * Chuyển đổi Chế độ Hát (Music Mode) ngay trong phòng mà không làm rớt cuộc gọi
   */
  async setMusicMode(enabled) {
    this.musicMode = Boolean(enabled);
    if (!this.localStream) return this.musicMode;

    try {
      const newAudioStream = await navigator.mediaDevices.getUserMedia({
        audio: this._buildAudioConstraints(this.musicMode),
        video: false
      });
      const newTrack = newAudioStream.getAudioTracks()[0];
      if (!newTrack) return this.musicMode;

      newTrack.enabled = this.micEnabled;

      // Thay thế track cũ trong localStream
      for (const oldTrack of this.localStream.getAudioTracks()) {
        this.localStream.removeTrack(oldTrack);
        oldTrack.stop();
      }
      this.localStream.addTrack(newTrack);

      // Thay thế track mic đang gửi trên mọi kết nối WebRTC hiện có (không đụng tới track nhạc Share Tab)
      for (const [peerId, pc] of this.peers.entries()) {
        const screenSet = new Set(this.screenSenders.get(peerId) || []);
        const sender = pc
          .getSenders()
          .find((s) => s.track && s.track.kind === "audio" && !screenSet.has(s));
        if (sender) {
          await sender.replaceTrack(newTrack);
        }
      }

      if (this.myPeerId) {
        this._attachAnalyser(this.myPeerId, this.localStream);
      }
    } catch (err) {
      console.warn("Không thể đổi chế độ âm thanh:", err);
      this.musicMode = !this.musicMode;
    }

    return this.musicMode;
  }

  _applyTrackStates() {
    if (!this.localStream) return;
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = this.micEnabled;
    }
    for (const track of this.localStream.getVideoTracks()) {
      track.enabled = this.camEnabled;
    }
  }

  /**
   * Bắt đầu chia sẻ Tab trình duyệt (kèm âm thanh) từ máy Chủ phòng
   */
  async startScreenShare() {
    if (!this.canScreenShare()) {
      throw new Error("Trình duyệt trên thiết bị này không hỗ trợ chia sẻ Tab kèm âm thanh (chỉ hỗ trợ PC/Laptop).");
    }

    await this.stopScreenShare({ notifyEnded: false });

    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: 1280, max: 1920 },
        height: { ideal: 720, max: 1080 },
        frameRate: { ideal: 24, max: 30 }
      },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
    });

    this.screenStream = stream;
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.onended = () => {
        this.stopScreenShare({ notifyEnded: true });
      };
    }

    // Gắn luồng Share Tab vào mọi kết nối P2P hiện tại và thương lượng lại (renegotiate)
    for (const [peerId, pc] of this.peers.entries()) {
      this._attachScreenTracksToPeer(peerId, pc);
      await this._sendOffer(peerId, pc);
    }

    return {
      stream,
      streamId: stream.id,
      hasAudio: stream.getAudioTracks().length > 0
    };
  }

  /**
   * Dừng chia sẻ Tab Beat
   */
  async stopScreenShare({ notifyEnded = false } = {}) {
    if (!this.screenStream) return;

    const oldStream = this.screenStream;
    this.screenStream = null;

    for (const track of oldStream.getTracks()) {
      track.onended = null;
      track.stop();
    }

    for (const [peerId, pc] of this.peers.entries()) {
      const senders = this.screenSenders.get(peerId) || [];
      for (const sender of senders) {
        try {
          pc.removeTrack(sender);
        } catch {}
      }
      this.screenSenders.delete(peerId);
      await this._sendOffer(peerId, pc);
    }

    if (notifyEnded) {
      this.onScreenShareEnded?.();
    }
  }

  /**
   * Cập nhật ID của luồng Screen Share đang phát trong phòng (từ Firebase meta)
   */
  setExpectedScreenStream(streamId) {
    this.expectedScreenStreamId = streamId || "";
    for (const peerId of this.remotePeerStreams.keys()) {
      this._routeRemoteStreams(peerId);
    }
  }

  _attachScreenTracksToPeer(peerId, pc) {
    if (!this.screenStream) return;
    const senders = [];
    for (const track of this.screenStream.getTracks()) {
      const sender = pc.addTrack(track, this.screenStream);
      senders.push(sender);
      if (track.kind === "video") {
        try {
          const params = sender.getParameters();
          if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}];
          }
          // Cho phép bitrate cao hơn (1.5 Mbps) cho màn hình chữ karaoke rõ nét
          params.encodings[0].maxBitrate = 1500000;
          sender.setParameters(params).catch(() => {});
        } catch {}
      }
    }
    this.screenSenders.set(peerId, senders);
  }

  async _sendOffer(remotePeerId, pc) {
    try {
      this.makingOffer.set(remotePeerId, true);
      const offer = await pc.createOffer();
      offer.sdp = this._tuneOpusLowLatency(offer.sdp);
      await pc.setLocalDescription(offer);
      await this.onSendSignal(remotePeerId, {
        type: "offer",
        sdp: pc.localDescription.toJSON()
      });
    } catch (err) {
      console.warn(`Lỗi gửi offer tới ${remotePeerId}:`, err);
    } finally {
      this.makingOffer.set(remotePeerId, false);
    }
  }

  /**
   * Bắt đầu quản lý kết nối Mesh cho phòng
   */
  start(myPeerId) {
    this.myPeerId = myPeerId;
    if (this.localStream && this.localStream.getAudioTracks().length > 0) {
      this._attachAnalyser(myPeerId, this.localStream);
    }
    this._startVadLoop();
  }

  /**
   * Đồng bộ danh sách peer từ Firebase (tối đa 2 peer từ xa)
   */
  async syncPeers(remotePeerIds) {
    if (!this.myPeerId) return;
    const remoteSet = new Set(remotePeerIds.filter((id) => id !== this.myPeerId));

    // 1. Đóng các kết nối của người đã rời phòng
    for (const peerId of Array.from(this.peers.keys())) {
      if (!remoteSet.has(peerId)) {
        this._closePeer(peerId);
      }
    }

    // 2. Tạo kết nối với người mới vào phòng
    for (const remotePeerId of remoteSet) {
      if (!this.peers.has(remotePeerId)) {
        const isInitiator = this.myPeerId > remotePeerId;
        await this._createPeerConnection(remotePeerId, isInitiator);
      }
    }
  }

  /**
   * Xử lý tín hiệu nhận được từ Firebase Signaling
   */
  async handleSignal(signal) {
    const { from, type, sdp, candidate } = signal;
    if (!from || from === this.myPeerId) return;

    let pc = this.peers.get(from);
    if (!pc && type === "offer") {
      pc = await this._createPeerConnection(from, false);
    }
    if (!pc) return;

    try {
      if (type === "offer") {
        // Xử lý đụng độ Offer (Perfect Negotiation) khi renegotiate Share Tab
        const isPolite = this.myPeerId < from;
        const offerCollision = this.makingOffer.get(from) || pc.signalingState !== "stable";
        if (offerCollision) {
          if (!isPolite) {
            return;
          }
          await pc.setLocalDescription({ type: "rollback" });
        }

        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        await this._flushPendingCandidates(from, pc);
        const answer = await pc.createAnswer();
        answer.sdp = this._tuneOpusLowLatency(answer.sdp);
        await pc.setLocalDescription(answer);
        await this.onSendSignal(from, {
          type: "answer",
          sdp: pc.localDescription.toJSON()
        });
      } else if (type === "answer") {
        if (pc.signalingState === "have-local-offer") {
          await pc.setRemoteDescription(new RTCSessionDescription(sdp));
          await this._flushPendingCandidates(from, pc);
        }
      } else if (type === "candidate" && candidate) {
        if (pc.remoteDescription && pc.remoteDescription.type) {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } else {
          const list = this.pendingCandidates.get(from) || [];
          list.push(candidate);
          this.pendingCandidates.set(from, list);
        }
      }
    } catch (err) {
      console.warn(`Lỗi xử lý tín hiệu WebRTC (${type}) từ ${from}:`, err);
    }
  }

  async _createPeerConnection(remotePeerId, isInitiator) {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.peers.set(remotePeerId, pc);
    this.pendingCandidates.set(remotePeerId, []);
    this.remotePeerStreams.set(remotePeerId, new Map());

    // Gắn toàn bộ track Cam/Mic cục bộ vào kết nối
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }

    // Nếu người dùng không có mic/cam, vẫn cần khai báo recvonly để nhận được hình/tiếng của bạn bè
    if (!this.localStream || this.localStream.getAudioTracks().length === 0) {
      pc.addTransceiver("audio", { direction: "recvonly" });
    }
    if (!this.localStream || this.localStream.getVideoTracks().length === 0) {
      pc.addTransceiver("video", { direction: "recvonly" });
    }

    // Giới hạn bitrate video camera (350 kbps) để ưu tiên băng thông cho âm thanh micro
    for (const sender of pc.getSenders()) {
      if (sender.track && sender.track.kind === "video") {
        try {
          const params = sender.getParameters();
          if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}];
          }
          params.encodings[0].maxBitrate = 350000;
          sender.setParameters(params).catch(() => {});
        } catch {}
      }
    }

    // Nếu Chủ phòng đang bật Share Tab Beat sẵn, gắn luôn vào cho người mới vào phòng
    if (this.screenStream) {
      this._attachScreenTracksToPeer(remotePeerId, pc);
    }

    pc.ontrack = (event) => {
      // Giảm bộ đệm phát âm thanh xuống mức tối thiểu để tiếng mic ít trễ nhất
      if (event.receiver && "playoutDelayHint" in event.receiver) {
        try {
          event.receiver.playoutDelayHint = 0;
        } catch {}
      }

      const incoming = (event.streams && event.streams[0]) || new MediaStream([event.track]);
      let streamMap = this.remotePeerStreams.get(remotePeerId);
      if (!streamMap) {
        streamMap = new Map();
        this.remotePeerStreams.set(remotePeerId, streamMap);
      }

      let targetStream = streamMap.get(incoming.id);
      if (!targetStream) {
        targetStream = new MediaStream();
        streamMap.set(incoming.id, targetStream);
      }

      for (const track of incoming.getTracks()) {
        if (!targetStream.getTracks().some((t) => t.id === track.id)) {
          targetStream.addTrack(track);
        }
      }

      this._routeRemoteStreams(remotePeerId);
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.onSendSignal(remotePeerId, {
          type: "candidate",
          candidate: event.candidate.toJSON()
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") {
        console.warn(`Kết nối WebRTC tới ${remotePeerId} bị lỗi (có thể cần TURN server).`);
      }
    };

    if (isInitiator) {
      await this._sendOffer(remotePeerId, pc);
    }

    return pc;
  }

  _routeRemoteStreams(remotePeerId) {
    const streamMap = this.remotePeerStreams.get(remotePeerId);
    if (!streamMap) return;

    for (const [streamId, stream] of streamMap.entries()) {
      if (this.expectedScreenStreamId && streamId === this.expectedScreenStreamId) {
        this.onRemoteScreenStream?.(remotePeerId, stream);
      } else {
        if (stream.getAudioTracks().length > 0) {
          this._attachAnalyser(remotePeerId, stream);
        }
        this.onRemoteStream?.(remotePeerId, stream);
      }
    }
  }

  /**
   * Tối ưu tham số Opus trong SDP để giảm độ trễ khung âm thanh (10ms)
   */
  _tuneOpusLowLatency(sdp) {
    if (!sdp) return sdp;
    return sdp.replace(/a=fmtp:(\d+) (.+)\r\n/g, (match, pt, params) => {
      if (!params.includes("useinbandfec")) return match;
      let updated = params;
      if (!updated.includes("minptime=")) {
        updated += ";minptime=10";
      }
      if (!updated.includes("ptime=")) {
        updated += ";ptime=10";
      }
      return `a=fmtp:${pt} ${updated}\r\n`;
    });
  }

  async _flushPendingCandidates(peerId, pc) {
    const list = this.pendingCandidates.get(peerId) || [];
    this.pendingCandidates.set(peerId, []);
    for (const cand of list) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch (err) {
        console.warn("Lỗi thêm ICE candidate:", err);
      }
    }
  }

  _closePeer(peerId) {
    const pc = this.peers.get(peerId);
    if (pc) {
      pc.ontrack = null;
      pc.onicecandidate = null;
      pc.close();
      this.peers.delete(peerId);
    }
    this.pendingCandidates.delete(peerId);
    this.makingOffer.delete(peerId);
    this.screenSenders.delete(peerId);
    this.remotePeerStreams.delete(peerId);
    this.analysers.delete(peerId);
    this.onPeerDisconnected?.(peerId);
  }

  /* ===================== VOICE ACTIVITY DETECTION ===================== */

  _attachAnalyser(peerId, stream) {
    try {
      if (!this.audioCtx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        this.audioCtx = new AudioCtx();
      }
      if (this.audioCtx.state === "suspended") {
        this.audioCtx.resume().catch(() => {});
      }
      const source = this.audioCtx.createMediaStreamSource(stream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      this.analysers.set(peerId, {
        analyser,
        data: new Uint8Array(analyser.frequencyBinCount),
        speaking: false
      });
    } catch {
      // Bỏ qua nếu trình duyệt hạn chế AudioContext
    }
  }

  _startVadLoop() {
    clearInterval(this.vadTimer);
    this.vadTimer = setInterval(() => {
      for (const [peerId, item] of this.analysers.entries()) {
        item.analyser.getByteFrequencyData(item.data);
        let sum = 0;
        for (let i = 0; i < item.data.length; i++) sum += item.data[i];
        const avg = sum / item.data.length;
        const isSpeaking = avg > 18 && (peerId !== this.myPeerId || this.micEnabled);
        if (isSpeaking !== item.speaking) {
          item.speaking = isSpeaking;
          this.onSpeakingChange?.(peerId, isSpeaking);
        }
      }
    }, 160);
  }

  /**
   * Đóng toàn bộ kết nối WebRTC khi rời phòng (vẫn giữ localStream nếu quay lại Lobby)
   */
  disconnectAll() {
    clearInterval(this.vadTimer);
    this.vadTimer = null;
    if (this.screenStream) {
      for (const track of this.screenStream.getTracks()) {
        track.onended = null;
        track.stop();
      }
      this.screenStream = null;
    }
    this.expectedScreenStreamId = "";
    for (const peerId of Array.from(this.peers.keys())) {
      this._closePeer(peerId);
    }
    this.analysers.clear();
    this.myPeerId = null;
  }

  stopLocalMedia() {
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.stop();
      }
      this.localStream = null;
    }
  }
}
