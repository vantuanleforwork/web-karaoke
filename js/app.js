/**
 * KaraRoom — Bộ điều phối ứng dụng chính
 */

import { MAX_PARTICIPANTS, isFirebaseConfigured } from "./config.js";
import { FirebaseRoomService } from "./firebase-service.js";
import {
  YouTubeSyncController,
  extractYouTubeId,
  fetchYouTubeTitle,
  getYouTubeThumb
} from "./youtube-sync.js";
import { WebRTCMesh } from "./webrtc-mesh.js";

/* ===================== TIỆN ÍCH ===================== */

const $ = (id) => document.getElementById(id);

function generateId(prefix = "p") {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function sanitizeRoomCode(raw) {
  return (raw || "").toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 12);
}

function getInitials(name) {
  const clean = (name || "?").trim();
  return clean ? clean[0].toUpperCase() : "?";
}

function showToast(message, type = "info") {
  const container = $("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s ease";
    setTimeout(() => el.remove(), 260);
  }, 3200);
}

/* ===================== TRẠNG THÁI ỨNG DỤNG ===================== */

const state = {
  demoMode: false,
  myPeerId: generateId("u"),
  myName: localStorage.getItem("kararoom_name") || "",
  roomId: "",
  hostId: "",
  participants: {},
  remoteStreams: new Map(),
  queue: [],
  playerState: null
};

const firebaseService = new FirebaseRoomService();

const webrtc = new WebRTCMesh({
  onRemoteStream: (peerId, stream) => {
    state.remoteStreams.set(peerId, stream);
    attachStreamToTile(peerId, stream);
  },
  onPeerDisconnected: (peerId) => {
    state.remoteStreams.delete(peerId);
  },
  onSpeakingChange: (peerId, isSpeaking) => {
    const tile = document.querySelector(`.camera-tile[data-peer-id="${peerId}"]`);
    if (tile) tile.classList.toggle("is-speaking", isSpeaking);
  },
  onSendSignal: (toPeerId, payload) => {
    if (!state.demoMode) {
      firebaseService.sendSignal(toPeerId, payload).catch((err) => {
        console.warn("Lỗi gửi signal:", err);
      });
    }
  },
  onError: (msg) => showToast(msg, "warning")
});

const ytController = new YouTubeSyncController({
  elementId: "youtube-player",
  getServerNow: () => (state.demoMode ? Date.now() : firebaseService.now()),
  isHost: () => state.demoMode || state.hostId === state.myPeerId,
  onLocalAction: (patch) => {
    if (!state.playerState?.videoId) return;
    pushPlayerState({
      ...state.playerState,
      ...patch
    });
  },
  onHeartbeat: ({ currentTime }) => {
    if (state.demoMode || !state.playerState?.videoId) return;
    firebaseService.updatePlayerState({
      ...state.playerState,
      status: "playing",
      currentTime
    }).catch(() => {});
  },
  onSongEnded: () => {
    // Chỉ Host (hoặc Demo mode) tự động qua bài để tránh 3 máy cùng pop 3 bài
    if (state.demoMode || state.hostId === state.myPeerId) {
      playNextFromQueue();
    }
  },
  onAutoplayBlocked: (blocked) => {
    $("autoplay-overlay").classList.toggle("hidden", !blocked);
  },
  onPlayerStateUI: ({ hasVideo, isPlaying, title }) => {
    $("player-empty-overlay").classList.toggle("hidden", hasVideo);
    $("now-playing-title").textContent = hasVideo ? title : "Chưa chọn bài hát";
    const playBtn = $("btn-play-pause");
    playBtn.disabled = !hasVideo;
    playBtn.textContent = isPlaying ? "⏸ Tạm dừng" : "▶ Phát";
    $("btn-next-song").disabled = !hasVideo && state.queue.length === 0;
  }
});

/* ===================== KHỞI TẠO LOBBY ===================== */

async function initApp() {
  // Kiểm tra cấu hình Firebase
  const configured = isFirebaseConfigured();
  if (!configured) {
    $("config-warning").classList.remove("hidden");
    $("btn-demo-mode").classList.remove("hidden");
  }

  // Điền tên đã lưu
  if (state.myName) {
    $("display-name").value = state.myName;
    $("lobby-avatar").textContent = getInitials(state.myName);
  }

  // Khôi phục âm lượng nhạc beat mặc định (35%) để không át tiếng hát
  const savedVol = Number(localStorage.getItem("kararoom_yt_volume"));
  const initialVol = Number.isFinite(savedVol) && savedVol >= 0 && savedVol <= 100 && localStorage.getItem("kararoom_yt_volume") !== null
    ? savedVol
    : 35;
  $("yt-volume").value = String(initialVol);
  $("yt-volume-val").textContent = `${initialVol}%`;
  ytController.setVolume(initialVol);

  // Đọc mã phòng từ URL nếu bạn bè mở link mời (?room=XXXXXX)
  const params = new URLSearchParams(window.location.search);
  const invitedRoom = sanitizeRoomCode(params.get("room"));
  if (invitedRoom) {
    $("room-code-input").value = invitedRoom;
    showToast(`Đã điền sẵn mã phòng ${invitedRoom}. Nhập tên rồi bấm Vào phòng!`, "info");
  }

  bindLobbyEvents();
  bindRoomEvents();

  // Xin quyền Cam/Mic sớm ở Lobby để xem trước
  await initLobbyMedia();
}

async function initLobbyMedia() {
  const stream = await webrtc.acquireLocalMedia({ musicMode: false });
  const lobbyVideo = $("lobby-video");
  lobbyVideo.srcObject = stream;
  updateLobbyPreviewUI();
}

function updateLobbyPreviewUI() {
  const hasVideo = webrtc.localStream && webrtc.localStream.getVideoTracks().length > 0;
  const camOn = hasVideo && webrtc.camEnabled;
  $("lobby-video-off").classList.toggle("hidden", camOn);
  $("lobby-avatar").textContent = getInitials($("display-name").value || state.myName);

  const micBtn = $("lobby-toggle-mic");
  micBtn.classList.toggle("off", !webrtc.micEnabled);
  micBtn.querySelector(".btn-label").textContent = webrtc.micEnabled ? "Mic Bật" : "Mic Tắt";

  const camBtn = $("lobby-toggle-cam");
  camBtn.classList.toggle("off", !camOn);
  camBtn.querySelector(".btn-label").textContent = camOn ? "Cam Bật" : "Cam Tắt";
}

function bindLobbyEvents() {
  $("display-name").addEventListener("input", (e) => {
    $("lobby-avatar").textContent = getInitials(e.target.value);
  });

  $("lobby-toggle-mic").addEventListener("click", () => {
    webrtc.setMicEnabled(!webrtc.micEnabled);
    updateLobbyPreviewUI();
  });

  $("lobby-toggle-cam").addEventListener("click", () => {
    const ok = webrtc.setCamEnabled(!webrtc.camEnabled);
    if (!ok && (!webrtc.localStream || webrtc.localStream.getVideoTracks().length === 0)) {
      showToast("Thiết bị chưa có Camera hoặc chưa cấp quyền Camera.", "warning");
    }
    updateLobbyPreviewUI();
  });

  $("btn-create-room").addEventListener("click", async () => {
    if (!isFirebaseConfigured()) {
      showToast("Bạn chưa điền FIREBASE_CONFIG trong js/config.js. Hãy dùng chế độ thử nghiệm hoặc xem DEPLOY_GUIDE.md!", "warning");
      return;
    }
    const name = validateAndSaveName();
    if (!name) return;
    const roomCode = generateRoomCode();
    await enterOnlineRoom(roomCode, { createIfMissing: true });
  });

  $("join-room-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!isFirebaseConfigured()) {
      showToast("Bạn chưa điền FIREBASE_CONFIG trong js/config.js.", "warning");
      return;
    }
    const name = validateAndSaveName();
    if (!name) return;
    const roomCode = sanitizeRoomCode($("room-code-input").value);
    if (roomCode.length < 3) {
      showToast("Vui lòng nhập mã phòng hợp lệ.", "warning");
      return;
    }
    await enterOnlineRoom(roomCode, { createIfMissing: false });
  });

  $("btn-demo-mode").addEventListener("click", () => {
    const name = validateAndSaveName(true);
    enterDemoRoom(name);
  });
}

function validateAndSaveName(allowDefault = false) {
  let name = $("display-name").value.trim();
  if (!name) {
    if (allowDefault) {
      name = "Ca sĩ #1";
      $("display-name").value = name;
    } else {
      showToast("Vui lòng nhập tên hiển thị của bạn!", "warning");
      $("display-name").focus();
      return null;
    }
  }
  state.myName = name;
  localStorage.setItem("kararoom_name", name);
  return name;
}

/* ===================== VÀO PHÒNG (ONLINE / DEMO) ===================== */

async function enterOnlineRoom(roomCode, { createIfMissing }) {
  setLobbyButtonsDisabled(true);
  try {
    state.demoMode = false;
    state.roomId = roomCode;

    await firebaseService.enterRoom(
      roomCode,
      state.myPeerId,
      {
        name: state.myName,
        micOn: webrtc.micEnabled,
        camOn: webrtc.camEnabled
      },
      { createIfMissing }
    );

    switchToRoomView();
    ytController.init();
    webrtc.start(state.myPeerId);

    // Cập nhật URL để tiện copy hoặc refresh
    const url = new URL(window.location.href);
    url.searchParams.set("room", roomCode);
    window.history.replaceState({}, "", url.toString());

    // Đăng ký lắng nghe dữ liệu realtime từ Firebase
    firebaseService.subscribeParticipants((participants, meta) => {
      const prevIds = new Set(Object.keys(state.participants));
      const newIds = Object.keys(participants);

      // Thông báo khi có bạn mới vào
      for (const id of newIds) {
        if (!prevIds.has(id) && id !== state.myPeerId && prevIds.size > 0) {
          showToast(`${participants[id].name} vừa vào phòng!`, "success");
        }
      }

      state.participants = participants;
      state.hostId = meta?.hostId || "";

      renderCameraGrid();
      webrtc.syncPeers(newIds);
    });

    firebaseService.subscribeSignals((signal) => {
      webrtc.handleSignal(signal);
    });

    firebaseService.subscribePlayer((playerState) => {
      state.playerState = playerState;
      ytController.applyRemoteState(playerState);
    });

    firebaseService.subscribeQueue((queueList) => {
      state.queue = queueList;
      renderQueue();
    });

    showToast(`Đã vào phòng ${roomCode}!`, "success");
  } catch (err) {
    showToast(err.message || "Không thể kết nối tới Firebase.", "error");
    console.error(err);
  } finally {
    setLobbyButtonsDisabled(false);
  }
}

function enterDemoRoom(name) {
  state.demoMode = true;
  state.roomId = "DEMO01";
  state.hostId = state.myPeerId;
  state.participants = {
    [state.myPeerId]: {
      name,
      micOn: webrtc.micEnabled,
      camOn: webrtc.camEnabled,
      joinedAt: Date.now()
    }
  };
  state.queue = [];
  state.playerState = null;

  switchToRoomView();
  $("demo-badge").classList.remove("hidden");
  ytController.init();
  webrtc.start(state.myPeerId);
  renderCameraGrid();
  renderQueue();
  showToast("Đang chạy chế độ thử nghiệm cục bộ (chỉ 1 máy).", "info");
}

function switchToRoomView() {
  $("lobby-view").classList.add("hidden");
  $("room-view").classList.remove("hidden");
  $("room-code-display").textContent = state.roomId;
  $("demo-badge").classList.toggle("hidden", !state.demoMode);
  syncRoomControlButtons();
}

async function leaveCurrentRoom() {
  webrtc.disconnectAll();
  ytController.destroy();

  if (!state.demoMode) {
    await firebaseService.leaveRoom();
  }

  state.roomId = "";
  state.hostId = "";
  state.participants = {};
  state.remoteStreams.clear();
  state.queue = [];
  state.playerState = null;

  $("camera-grid").innerHTML = "";
  $("room-view").classList.add("hidden");
  $("lobby-view").classList.remove("hidden");

  // Xóa ?room=... khỏi URL
  const url = new URL(window.location.href);
  url.searchParams.delete("room");
  window.history.replaceState({}, "", url.toString());

  // Hiển thị lại preview ở Lobby
  $("lobby-video").srcObject = webrtc.localStream;
  updateLobbyPreviewUI();
  showToast("Bạn đã rời khỏi phòng hát.", "info");
}

function setLobbyButtonsDisabled(disabled) {
  $("btn-create-room").disabled = disabled;
  $("btn-join-room").disabled = disabled;
}

/* ===================== SỰ KIỆN TRONG PHÒNG ===================== */

function bindRoomEvents() {
  // Copy link mời / mã phòng
  const copyInviteLink = async () => {
    const inviteUrl = `${window.location.origin}${window.location.pathname}?room=${state.roomId}`;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      showToast("Đã copy link mời! Gửi cho bạn bè để vào phòng.", "success");
    } catch {
      prompt("Copy link mời phòng này:", inviteUrl);
    }
  };

  $("btn-copy-link").addEventListener("click", copyInviteLink);
  $("room-code-badge").addEventListener("click", copyInviteLink);
  $("btn-leave-room").addEventListener("click", leaveCurrentRoom);

  // Mobile Queue Drawer
  $("btn-toggle-queue-mobile").addEventListener("click", () => {
    $("queue-sidebar").classList.toggle("open");
  });
  $("btn-close-queue-mobile").addEventListener("click", () => {
    $("queue-sidebar").classList.remove("open");
  });

  // Unlock autoplay
  $("btn-unlock-audio").addEventListener("click", () => {
    $("autoplay-overlay").classList.add("hidden");
    ytController.unlockPlayback();
  });

  // Play / Pause đồng bộ
  $("btn-play-pause").addEventListener("click", () => {
    if (!state.playerState?.videoId) return;
    const isPlaying = state.playerState.status === "playing";
    pushPlayerState({
      ...state.playerState,
      status: isPlaying ? "paused" : "playing",
      currentTime: ytController.getCurrentTime()
    });
  });

  // Qua bài tiếp theo
  $("btn-next-song").addEventListener("click", () => {
    playNextFromQueue();
  });

  // Resync chủ động
  $("btn-resync").addEventListener("click", () => {
    ytController.forceResync();
    showToast("Đã đồng bộ lại thời gian nhạc beat!", "info");
  });

  // Âm lượng YouTube (cục bộ)
  $("yt-volume").addEventListener("input", (e) => {
    const val = Number(e.target.value);
    $("yt-volume-val").textContent = `${val}%`;
    ytController.setVolume(val);
    localStorage.setItem("kararoom_yt_volume", String(val));
  });

  // Thêm bài hát YouTube vào hàng chờ
  $("add-song-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("youtube-url-input");
    const raw = input.value.trim();
    const videoId = extractYouTubeId(raw);

    if (!videoId) {
      showToast("Link YouTube không hợp lệ! Hãy copy đúng link video YouTube.", "error");
      return;
    }

    const addBtn = $("btn-add-song");
    addBtn.disabled = true;
    addBtn.textContent = "...";

    try {
      const title = await fetchYouTubeTitle(videoId);
      input.value = "";

      // Nếu chưa có bài nào đang phát -> phát luôn bài này
      if (!state.playerState?.videoId) {
        await pushPlayerState({
          videoId,
          title,
          status: "playing",
          currentTime: 0
        });
        showToast(`Đang phát: ${title}`, "success");
      } else {
        await addSongToQueue({ videoId, title, addedBy: state.myName });
        showToast(`Đã thêm vào hàng chờ: ${title}`, "success");
      }
    } finally {
      addBtn.disabled = false;
      addBtn.textContent = "+ Thêm";
    }
  });

  // Thanh điều khiển đáy: Mic / Cam / Music Mode
  $("btn-toggle-mic").addEventListener("click", async () => {
    const next = webrtc.setMicEnabled(!webrtc.micEnabled);
    syncRoomControlButtons();
    if (state.demoMode) {
      state.participants[state.myPeerId].micOn = next;
      renderCameraGrid();
    } else {
      await firebaseService.updateMyMediaStatus({ micOn: next });
    }
  });

  $("btn-toggle-cam").addEventListener("click", async () => {
    const next = webrtc.setCamEnabled(!webrtc.camEnabled);
    if (!next && (!webrtc.localStream || webrtc.localStream.getVideoTracks().length === 0)) {
      showToast("Không tìm thấy Camera trên thiết bị này.", "warning");
    }
    syncRoomControlButtons();
    if (state.demoMode) {
      state.participants[state.myPeerId].camOn = next;
      renderCameraGrid();
    } else {
      await firebaseService.updateMyMediaStatus({ camOn: next });
    }
  });

  $("btn-music-mode").addEventListener("click", async () => {
    const btn = $("btn-music-mode");
    btn.disabled = true;
    const enabled = await webrtc.setMusicMode(!webrtc.musicMode);
    btn.disabled = false;
    syncRoomControlButtons();
    showToast(
      enabled
        ? "Đã bật Chế độ Hát (tắt lọc ồn trình duyệt). Hãy đeo tai nghe nhé!"
        : "Đã tắt Chế độ Hát (bật lại lọc tiếng ồn tự động).",
      "info"
    );
  });
}

function syncRoomControlButtons() {
  const micBtn = $("btn-toggle-mic");
  micBtn.classList.toggle("active", webrtc.micEnabled);
  micBtn.classList.toggle("off", !webrtc.micEnabled);
  micBtn.querySelector(".ctrl-text").textContent = webrtc.micEnabled ? "Tắt Mic" : "Bật Mic";

  const camBtn = $("btn-toggle-cam");
  camBtn.classList.toggle("active", webrtc.camEnabled);
  camBtn.classList.toggle("off", !webrtc.camEnabled);
  camBtn.querySelector(".ctrl-text").textContent = webrtc.camEnabled ? "Tắt Cam" : "Bật Cam";

  const musicBtn = $("btn-music-mode");
  musicBtn.classList.toggle("music-on", webrtc.musicMode);
  musicBtn.querySelector(".ctrl-text").textContent = webrtc.musicMode
    ? "Chế độ Hát: Bật"
    : "Chế độ Hát: Tắt";
}

/* ===================== ĐỒNG BỘ PLAYER & QUEUE ===================== */

async function pushPlayerState(nextState) {
  if (state.demoMode) {
    state.playerState = {
      ...nextState,
      updatedAt: Date.now(),
      updatedBy: state.myPeerId
    };
    ytController.applyRemoteState(state.playerState);
    return;
  }
  await firebaseService.updatePlayerState(nextState);
}

async function addSongToQueue(song) {
  if (state.demoMode) {
    state.queue.push({ id: generateId("s"), ...song, addedAt: Date.now() });
    renderQueue();
    return;
  }
  await firebaseService.addSongToQueue(song);
}

async function removeSongFromQueue(songId) {
  if (state.demoMode) {
    state.queue = state.queue.filter((s) => s.id !== songId);
    renderQueue();
    return;
  }
  await firebaseService.removeSongFromQueue(songId);
}

async function playNextFromQueue() {
  if (state.queue.length === 0) {
    await pushPlayerState({
      videoId: "",
      title: "",
      status: "idle",
      currentTime: 0
    });
    showToast("Đã hết bài trong hàng chờ.", "info");
    return;
  }

  const nextSong = state.queue[0];
  await removeSongFromQueue(nextSong.id);
  await pushPlayerState({
    videoId: nextSong.videoId,
    title: nextSong.title,
    status: "playing",
    currentTime: 0
  });
}

function renderQueue() {
  const listEl = $("queue-list");
  const count = state.queue.length;
  $("queue-count").textContent = String(count);
  $("queue-count-mobile").textContent = String(count);
  $("btn-next-song").disabled = !state.playerState?.videoId && count === 0;

  if (count === 0) {
    listEl.innerHTML = `<li class="queue-empty">Hàng chờ đang trống. Hãy dán link YouTube beat karaoke ở trên!</li>`;
    return;
  }

  listEl.innerHTML = "";
  for (const song of state.queue) {
    const li = document.createElement("li");
    li.className = "queue-item";

    const img = document.createElement("img");
    img.className = "queue-thumb";
    img.src = getYouTubeThumb(song.videoId);
    img.alt = song.title;

    const info = document.createElement("div");
    info.className = "queue-info";

    const titleEl = document.createElement("div");
    titleEl.className = "queue-title";
    titleEl.textContent = song.title;

    const metaEl = document.createElement("div");
    metaEl.className = "queue-meta";
    metaEl.textContent = `Thêm bởi ${song.addedBy || "Bạn"}`;

    info.append(titleEl, metaEl);

    const actions = document.createElement("div");
    actions.className = "queue-item-actions";

    const playNowBtn = document.createElement("button");
    playNowBtn.className = "mini-btn";
    playNowBtn.type = "button";
    playNowBtn.title = "Phát ngay bài này";
    playNowBtn.textContent = "▶";
    playNowBtn.addEventListener("click", async () => {
      await removeSongFromQueue(song.id);
      await pushPlayerState({
        videoId: song.videoId,
        title: song.title,
        status: "playing",
        currentTime: 0
      });
    });

    const delBtn = document.createElement("button");
    delBtn.className = "mini-btn del";
    delBtn.type = "button";
    delBtn.title = "Xóa khỏi hàng chờ";
    delBtn.textContent = "✕";
    delBtn.addEventListener("click", () => removeSongFromQueue(song.id));

    actions.append(playNowBtn, delBtn);
    li.append(img, info, actions);
    listEl.appendChild(li);
  }
}

/* ===================== RENDER LƯỚI CAMERA (TỐI ĐA 3 NGƯỜI) ===================== */

function renderCameraGrid() {
  const grid = $("camera-grid");
  const entries = Object.entries(state.participants).sort((a, b) => {
    // Luôn đưa bản thân lên ô đầu tiên
    if (a[0] === state.myPeerId) return -1;
    if (b[0] === state.myPeerId) return 1;
    return (a[1].joinedAt || 0) - (b[1].joinedAt || 0);
  });

  const count = entries.length;
  grid.dataset.count = String(Math.max(1, Math.min(MAX_PARTICIPANTS, count)));
  $("member-count-text").textContent = `${count}/${MAX_PARTICIPANTS}`;

  const activeIds = new Set(entries.map(([id]) => id));

  // Xóa tile của người đã rời phòng
  for (const tile of Array.from(grid.querySelectorAll(".camera-tile"))) {
    if (!activeIds.has(tile.dataset.peerId)) {
      tile.remove();
    }
  }

  // Tạo mới hoặc cập nhật thông tin trên tile hiện có (tránh reload <video>)
  for (const [peerId, info] of entries) {
    const isLocal = peerId === state.myPeerId;
    const isHost = peerId === state.hostId;
    let tile = grid.querySelector(`.camera-tile[data-peer-id="${peerId}"]`);

    if (!tile) {
      tile = createCameraTile(peerId, isLocal);
      grid.appendChild(tile);
    }

    // Cập nhật tên, nhãn Host, trạng thái Mic/Cam
    const nameEl = tile.querySelector(".tile-name");
    nameEl.textContent = isLocal ? `${info.name} (Bạn)` : info.name;

    const hostTag = tile.querySelector(".host-tag");
    hostTag.classList.toggle("hidden", !isHost);

    const avatar = tile.querySelector(".avatar-circle");
    avatar.textContent = getInitials(info.name);

    const micPill = tile.querySelector(".mic-pill");
    micPill.textContent = info.micOn ? "🎙️" : "🔇";
    micPill.classList.toggle("muted", !info.micOn);

    const placeholder = tile.querySelector(".video-placeholder");
    placeholder.classList.toggle("hidden", Boolean(info.camOn));

    // Gắn stream vào video
    const stream = isLocal ? webrtc.localStream : state.remoteStreams.get(peerId);
    if (stream) {
      attachStreamToTile(peerId, stream);
    }
  }
}

function createCameraTile(peerId, isLocal) {
  const tile = document.createElement("div");
  tile.className = `camera-tile${isLocal ? " is-local" : ""}`;
  tile.dataset.peerId = peerId;

  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  if (isLocal) {
    video.muted = true; // Tắt tiếng của chính mình để không bị vọng
  }

  const placeholder = document.createElement("div");
  placeholder.className = "video-placeholder";
  placeholder.innerHTML = `<div class="avatar-circle">?</div><span>Camera đang tắt</span>`;

  const topOverlay = document.createElement("div");
  topOverlay.className = "tile-overlay-top";
  topOverlay.innerHTML = `
    <div class="tile-badge">
      <span class="tile-name"></span>
      <span class="host-tag hidden">👑 Chủ phòng</span>
    </div>
    <div class="tile-status-icons">
      <span class="status-pill mic-pill">🎙️</span>
    </div>
  `;

  tile.append(video, placeholder, topOverlay);

  // Chỉ hiện thanh chỉnh âm lượng giọng hát cho người bạn từ xa
  if (!isLocal) {
    const volWrap = document.createElement("div");
    volWrap.className = "tile-volume";
    volWrap.title = "Chỉnh âm lượng giọng người này";
    volWrap.innerHTML = `<span>🔊</span><input type="range" min="0" max="100" value="100" />`;
    const slider = volWrap.querySelector("input");
    slider.addEventListener("input", () => {
      video.volume = Number(slider.value) / 100;
    });
    tile.appendChild(volWrap);
  }

  return tile;
}

function attachStreamToTile(peerId, stream) {
  const tile = document.querySelector(`.camera-tile[data-peer-id="${peerId}"]`);
  if (!tile) return;
  const video = tile.querySelector("video");
  if (video.srcObject !== stream) {
    video.srcObject = stream;
    video.play().catch(() => {});
  }
}

/* ===================== KHỞI CHẠY ===================== */

window.addEventListener("DOMContentLoaded", initApp);
