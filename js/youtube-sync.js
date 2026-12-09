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
    this._lastHeartbeatAt = 0;
    this.screenShareActive = false;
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
   * Tạm dừng YouTube cục bộ khi Chủ phòng đang phát trực tiếp qua Share Tab Beat
   */
  setScreenShareOverride(active) {
    const next = Boolean(active);
    if (this.screenShareActive === next) return;
    this.screenShareActive = next;

    if (next) {
      if (this.isReady && this.player) {
        this._setRateSafe(1);
        this._suppress(1000);
        this.player.pauseVideo();
      }
      this.onAutoplayBlocked?.(false);
    } else if (this.lastRemoteState) {
      this.applyRemoteState(this.lastRemoteState);
    }
  }

  /**
   * Áp dụng trạng thái nhận được từ phòng (Firebase hoặc Demo)
   */
  applyRemoteState(state) {
    this.lastRemoteState = state;

    if (this.screenShareActive) {
      return;
    }

    if (!state || !state.videoId) {
      this.currentVideoId = "";
      if (this.isReady && this.player) {
        this._setRateSafe(1);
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
      this._setRateSafe(1);
      if (state.status === "playing") {
        this.player.loadVideoById({ videoId: state.videoId, startSeconds: expectedTime });
        this._checkAutoplayBlocked();
      } else {
        this.player.cueVideoById({ videoId: state.videoId, startSeconds: expectedTime });
      }
    } else {
      const localTime = this.getCurrentTime();
      const drift = Math.abs(localTime - expectedTime);

      if (state.status === "playing") {
        if (!this.isPlaying()) {
          if (drift > 0.35) {
            this.player.seekTo(expectedTime + 0.12, true);
          }
          this.player.playVideo();
          this._checkAutoplayBlocked();
        } else if (drift > 1.5) {
          // Chỉ seek cứng khi lệch > 1.5s; lệch nhỏ sẽ được _startSyncLoop kéo mượt bằng playbackRate
          this._setRateSafe(1);
          this.player.seekTo(expectedTime + 0.12, true);
        }
      } else if (state.status === "paused") {
        this._setRateSafe(1);
        if (drift > 0.35) {
          this.player.seekTo(expectedTime, true);
        }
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
    if (this.screenShareActive) return;
    if (!this.lastRemoteState || !this.lastRemoteState.videoId || !this.isReady) return;
    const expectedTime = this._computeExpectedTime(this.lastRemoteState);
    this._setRateSafe(1);
    this._suppress(1200);
    this.player.seekTo(expectedTime + 0.12, true);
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
    this.screenShareActive = false;
  }

  _setRateSafe(rate) {
    if (!this.isReady || !this.player || typeof this.player.getPlaybackRate !== "function") return;
    try {
      if (this.player.getPlaybackRate() !== rate) {
        this.player.setPlaybackRate(rate);
      }
    } catch {}
  }

  _startSyncLoop() {
    clearInterval(this._syncTimer);
    this._syncTimer = setInterval(() => {
      if (this.screenShareActive) return;
      if (!this.isReady || !this.currentVideoId || !this.lastRemoteState) return;
      if (this.lastRemoteState.status !== "playing" || !this.isPlaying()) {
        this._setRateSafe(1);
        return;
      }

      if (this.isHost()) {
        this._setRateSafe(1);
        // Chủ phòng gửi nhịp thời gian thực mỗi 2s
        const now = Date.now();
        if (now - this._lastHeartbeatAt >= 2000) {
          this._lastHeartbeatAt = now;
          this.onHeartbeat?.({ currentTime: this.getCurrentTime() });
        }
      } else {
        // Máy khách: điều chỉnh mượt bằng playbackRate (0.75x / 1.25x) tránh khựng tiếng do seekTo
        const expectedTime = this._computeExpectedTime(this.lastRemoteState);
        const diff = expectedTime - this.getCurrentTime();
        const absDiff = Math.abs(diff);

        if (absDiff > 1.5) {
          this._setRateSafe(1);
          this._suppress(1200);
          this.player.seekTo(expectedTime + 0.12, true);
        } else if (diff > 0.22) {
          // Đang chậm hơn Chủ phòng -> tăng nhẹ tốc độ để lướt kịp
          this._setRateSafe(1.25);
        } else if (diff < -0.22) {
          // Đang nhanh hơn Chủ phòng -> giảm nhẹ tốc độ để chờ
          this._setRateSafe(0.75);
        } else if (absDiff <= 0.1) {
          // Đã khớp nhịp (< 100ms) -> trả về tốc độ chuẩn 1.0x
          this._setRateSafe(1);
        }
      }
    }, 600);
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

    if (!this.currentVideoId || this.screenShareActive) return;

    // Chỉ Chủ phòng mới được phát lệnh Play/Pause/Tua lên phòng
    if (!this.isHost()) {
      if (code === YTState.PLAYING && this.lastRemoteState?.status === "playing") {
        // Khách vừa bấm vào video để mở khóa âm thanh -> tự kéo khớp với Chủ phòng
        this.forceResync();
      }
      return;
    }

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
