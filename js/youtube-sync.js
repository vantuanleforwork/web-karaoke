/**
 * YouTube Beat Sync Controller
 * Quản lý YouTube IFrame Player API, trích xuất ID, lấy tiêu đề tự động và đồng bộ thời gian phát.
 */

/**
 * Trích xuất YouTube Video ID từ nhiều định dạng link khác nhau
 */
export function extractYouTubeId(input) {
  if (!input) return null;
  const trimmed = input.trim();

  // Nếu người dùng dán thẳng Video ID 11 ký tự
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
    return trimmed;
  }

  try {
    const url = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
    const host = url.hostname.replace(/^www\./, "");

    if (host === "youtu.be") {
      const id = url.pathname.split("/").filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }

    if (host.endsWith("youtube.com")) {
      const v = url.searchParams.get("v");
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;

      const parts = url.pathname.split("/").filter(Boolean);
      if (["embed", "shorts", "live", "v"].includes(parts[0]) && parts[1]) {
        return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Lấy tiêu đề video YouTube miễn phí không cần YouTube Data API Key (qua noembed)
 */
export async function fetchYouTubeTitle(videoId) {
  const fallback = `YouTube Beat (${videoId})`;
  try {
    const res = await fetch(
      `https://noembed.com/embed?url=https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
    );
    if (!res.ok) return fallback;
    const data = await res.json();
    return data.title || fallback;
  } catch {
    return fallback;
  }
}

export function getYouTubeThumb(videoId) {
  return `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
}

export class YouTubeSyncController {
  constructor({
    elementId,
    getServerNow,
    isHost,
    onLocalAction,
    onHeartbeat,
    onSongEnded,
    onAutoplayBlocked,
    onPlayerStateUI
  }) {
    this.elementId = elementId;
    this.getServerNow = getServerNow;
    this.isHost = isHost || (() => false);
    this.onLocalAction = onLocalAction;
    this.onHeartbeat = onHeartbeat;
    this.onSongEnded = onSongEnded;
    this.onAutoplayBlocked = onAutoplayBlocked;
    this.onPlayerStateUI = onPlayerStateUI;

    this.player = null;
    this.isReady = false;
    this.currentVideoId = "";
    this.lastRemoteState = null;
    this.volume = 35;

    // Cờ tránh phát ngược sự kiện sync khi chính remote sync vừa điều khiển player
    this._suppressEventsUntil = 0;
    this._pendingState = null;
    this._autoplayTimer = null;
    this._syncTimer = null;
  }

  /**
   * Đợi YouTube IFrame API sẵn sàng và khởi tạo player
   */
  init() {
    if (this.player) return;

    const create = () => {
      this.player = new window.YT.Player(this.elementId, {
        width: "100%",
        height: "100%",
        videoId: "",
        playerVars: {
          autoplay: 0,
          controls: 1,
          rel: 0,
          modestbranding: 1,
          playsinline: 1,
          origin: window.location.origin
        },
        events: {
          onReady: () => {
            this.isReady = true;
            this.player.setVolume(this.volume);
            this._startSyncLoop();
            if (this._pendingState) {
              this.applyRemoteState(this._pendingState);
              this._pendingState = null;
            }
          },
          onStateChange: (e) => this._handlePlayerStateChange(e)
        }
      });
    };

    if (window.YT && window.YT.Player) {
      create();
    } else {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (typeof prev === "function") prev();
        create();
      };
    }
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(100, Number(vol)));
    if (this.isReady && this.player) {
      this.player.setVolume(this.volume);
    }
  }

  getCurrentTime() {
    if (!this.isReady || !this.player || typeof this.player.getCurrentTime !== "function") {
      return 0;
    }
    return this.player.getCurrentTime() || 0;
  }

  isPlaying() {
    if (!this.isReady || !this.player || typeof this.player.getPlayerState !== "function") {
      return false;
    }
    return this.player.getPlayerState() === window.YT.PlayerState.PLAYING;
  }

  /**
   * Áp dụng trạng thái nhận được từ phòng (Firebase hoặc Demo)
   */
  applyRemoteState(state) {
    this.lastRemoteState = state;
    if (!state || !state.videoId) {
      this.currentVideoId = "";
      if (this.isReady && this.player) {
        this._suppress(800);
        this.player.stopVideo();
      }
      this.onPlayerStateUI?.({ hasVideo: false, isPlaying: false, title: "" });
      return;
    }

    if (!this.isReady || !this.player) {
      this._pendingState = state;
      return;
    }

    const expectedTime = this._computeExpectedTime(state);
    const isNewVideo = state.videoId !== this.currentVideoId;

    this._suppress(1400);

    if (isNewVideo) {
      this.currentVideoId = state.videoId;
      if (state.status === "playing") {
        this.player.loadVideoById({ videoId: state.videoId, startSeconds: expectedTime });
        this._checkAutoplayBlocked();
      } else {
        this.player.cueVideoById({ videoId: state.videoId, startSeconds: expectedTime });
      }
    } else {
      const localTime = this.getCurrentTime();
      const drift = Math.abs(localTime - expectedTime);

      // Chỉ tua khi độ lệch > 0.6 giây để khớp nhịp tốt hơn
      if (drift > 0.6) {
        this.player.seekTo(expectedTime + 0.15, true);
      }

      if (state.status === "playing") {
        if (!this.isPlaying()) {
          this.player.playVideo();
          this._checkAutoplayBlocked();
        }
      } else if (state.status === "paused") {
        if (this.isPlaying()) {
          this.player.pauseVideo();
        }
      }
    }

    this.onPlayerStateUI?.({
      hasVideo: true,
      isPlaying: state.status === "playing",
      title: state.title || `YouTube Beat (${state.videoId})`
    });
  }

  /**
   * Chủ động đồng bộ lại ngay với trạng thái gần nhất
   */
  forceResync() {
    if (!this.lastRemoteState || !this.lastRemoteState.videoId || !this.isReady) return;
    const expectedTime = this._computeExpectedTime(this.lastRemoteState);
    this._suppress(1200);
    this.player.seekTo(expectedTime + 0.15, true);
    if (this.lastRemoteState.status === "playing") {
      this.player.playVideo();
    } else {
      this.player.pauseVideo();
    }
  }

  /**
   * Mở khóa autoplay sau khi người dùng bấm nút overlay
   */
  unlockPlayback() {
    if (!this.isReady || !this.player) return;
    this.forceResync();
  }

  destroy() {
    clearTimeout(this._autoplayTimer);
    clearInterval(this._syncTimer);
    this._syncTimer = null;
    if (this.player && typeof this.player.destroy === "function") {
      this.player.destroy();
    }
    this.player = null;
    this.isReady = false;
    this.currentVideoId = "";
    this.lastRemoteState = null;
  }

  _startSyncLoop() {
    clearInterval(this._syncTimer);
    this._syncTimer = setInterval(() => {
      if (!this.isReady || !this.currentVideoId || !this.lastRemoteState) return;
      if (this.lastRemoteState.status !== "playing") return;
      if (!this.isPlaying()) return;

      if (this.isHost()) {
        // Chủ phòng gửi nhịp thời gian thực mỗi 2.5s để các máy khác bù trễ sau khi buffer
        this.onHeartbeat?.({ currentTime: this.getCurrentTime() });
      } else {
        const expectedTime = this._computeExpectedTime(this.lastRemoteState);
        const drift = Math.abs(this.getCurrentTime() - expectedTime);
        if (drift > 0.6) {
          this._suppress(1200);
          this.player.seekTo(expectedTime + 0.15, true);
        }
      }
    }, 2500);
  }

  _computeExpectedTime(state) {
    let expected = Number(state.currentTime) || 0;
    if (state.status === "playing" && state.updatedAt) {
      const elapsedSec = Math.max(0, (this.getServerNow() - state.updatedAt) / 1000);
      expected += elapsedSec;
    }
    return Math.max(0, expected);
  }

  _suppress(ms) {
    this._suppressEventsUntil = Math.max(this._suppressEventsUntil, Date.now() + ms);
  }

  _checkAutoplayBlocked() {
    clearTimeout(this._autoplayTimer);
    this._autoplayTimer = setTimeout(() => {
      if (!this.isReady || !this.player || !this.lastRemoteState) return;
      if (this.lastRemoteState.status === "playing") {
        const st = this.player.getPlayerState();
        // Nếu vẫn ở UNSTARTED (-1) hoặc CUED (5) sau 1.2s => trình duyệt chặn autoplay
        if (st === -1 || st === 5) {
          this.onAutoplayBlocked?.(true);
        } else {
          this.onAutoplayBlocked?.(false);
        }
      }
    }, 1200);
  }

  _handlePlayerStateChange(event) {
    const YTState = window.YT.PlayerState;
    const code = event.data;

    if (code === YTState.PLAYING) {
      this.onAutoplayBlocked?.(false);
    }

    if (code === YTState.ENDED) {
      this.onSongEnded?.();
      return;
    }

    // Bỏ qua nếu thay đổi xuất phát từ lệnh sync nội bộ
    if (Date.now() < this._suppressEventsUntil) {
      return;
    }

    if (!this.currentVideoId) return;

    if (code === YTState.PLAYING) {
      this.onLocalAction?.({
        status: "playing",
        currentTime: this.getCurrentTime()
      });
    } else if (code === YTState.PAUSED) {
      this.onLocalAction?.({
        status: "paused",
        currentTime: this.getCurrentTime()
      });
    }
  }
}
