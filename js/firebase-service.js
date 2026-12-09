/**
 * Firebase Realtime Database Service
 * Quản lý phòng (tối đa 3 người), đồng bộ nhạc YouTube, hàng chờ và WebRTC Signaling.
 */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getDatabase,
  ref,
  set,
  get,
  push,
  update,
  remove,
  onValue,
  onChildAdded,
  onDisconnect,
  runTransaction,
  off
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js";
import { FIREBASE_CONFIG, MAX_PARTICIPANTS } from "./config.js";

export class FirebaseRoomService {
  constructor() {
    this.app = null;
    this.db = null;
    this.roomId = null;
    this.peerId = null;
    this.serverTimeOffset = 0;
    this._unsubs = [];
  }

  init() {
    if (!this.app) {
      this.app = initializeApp(FIREBASE_CONFIG);
      this.db = getDatabase(this.app);

      // Theo dõi độ lệch đồng hồ giữa máy người dùng và server Firebase
      const offsetRef = ref(this.db, ".info/serverTimeOffset");
      onValue(offsetRef, (snap) => {
        this.serverTimeOffset = snap.val() || 0;
      });
    }
  }

  /**
   * Thời gian hiện tại đã đồng bộ theo đồng hồ server Firebase (ms)
   */
  now() {
    return Date.now() + this.serverTimeOffset;
  }

  /**
   * Tạo phòng mới hoặc tham gia phòng có sẵn (có kiểm tra tối đa 3 người bằng Transaction)
   */
  async enterRoom(roomId, peerId, profile, { createIfMissing = false } = {}) {
    this.init();
    const roomRef = ref(this.db, `rooms/${roomId}`);
    const now = this.now();

    // Giữ listener tạm thời và đợi dữ liệu đầu tiên từ server,
    // tránh việc runTransaction nhận null ở lượt đầu tiên và tự hủy.
    let unsubKeepAlive = () => {};
    try {
      const initialRoom = await new Promise((resolve, reject) => {
        let settled = false;
        unsubKeepAlive = onValue(
          roomRef,
          (snap) => {
            if (!settled) {
              settled = true;
              resolve(snap.val());
            }
          },
          (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          }
        );
      });

      if (!createIfMissing && !initialRoom) {
        throw new Error("Không tìm thấy phòng với mã này. Hãy kiểm tra lại mã phòng!");
      }

      const txResult = await runTransaction(roomRef, (currentRoom) => {
        if (!currentRoom) {
          if (!createIfMissing) {
            return;
          }
          return {
            meta: {
              hostId: peerId,
              createdAt: now
            },
            participants: {
              [peerId]: {
                name: profile.name,
                micOn: profile.micOn,
                camOn: profile.camOn,
                joinedAt: now
              }
            },
            player: {
              videoId: "",
              title: "",
              status: "idle",
              currentTime: 0,
              updatedAt: now,
              updatedBy: peerId
            }
          };
        }

        const participants = currentRoom.participants || {};
        const existingCount = Object.keys(participants).length;

        if (!participants[peerId] && existingCount >= MAX_PARTICIPANTS) {
          // Phòng đã đầy 3/3 -> hủy transaction
          return;
        }

        participants[peerId] = {
          name: profile.name,
          micOn: profile.micOn,
          camOn: profile.camOn,
          joinedAt: now
        };
        currentRoom.participants = participants;

        // Nếu host cũ đã thoát, chọn host mới
        if (!currentRoom.meta?.hostId || !participants[currentRoom.meta.hostId]) {
          currentRoom.meta = {
            ...(currentRoom.meta || {}),
            hostId: peerId
          };
        }

        return currentRoom;
      });

      if (!txResult.committed) {
        const snap = await get(roomRef);
        if (!snap.exists()) {
          throw new Error("Không tìm thấy phòng với mã này. Hãy kiểm tra lại mã phòng!");
        }
        const participants = snap.val().participants || {};
        if (Object.keys(participants).length >= MAX_PARTICIPANTS) {
          throw new Error(`Phòng đã đầy (${MAX_PARTICIPANTS}/${MAX_PARTICIPANTS} người).`);
        }
        throw new Error("Không thể vào phòng lúc này, vui lòng thử lại.");
      }

      this.roomId = roomId;
      this.peerId = peerId;

      // Tự động dọn dẹp khi người dùng tắt trình duyệt / mất mạng
      const myParticipantRef = ref(this.db, `rooms/${roomId}/participants/${peerId}`);
      const mySignalInboxRef = ref(this.db, `rooms/${roomId}/signals/${peerId}`);
      await onDisconnect(myParticipantRef).remove();
      await onDisconnect(mySignalInboxRef).remove();

      return txResult.snapshot.val();
    } finally {
      unsubKeepAlive();
    }
  }

  /**
   * Rời phòng chủ động
   */
  async leaveRoom() {
    this._cleanupListeners();
    if (!this.db || !this.roomId || !this.peerId) return;

    const roomId = this.roomId;
    const peerId = this.peerId;
    this.roomId = null;
    this.peerId = null;

    try {
      await remove(ref(this.db, `rooms/${roomId}/participants/${peerId}`));
      await remove(ref(this.db, `rooms/${roomId}/signals/${peerId}`));

      // Nếu không còn ai trong phòng thì xóa luôn phòng cho gọn DB
      const partSnap = await get(ref(this.db, `rooms/${roomId}/participants`));
      if (!partSnap.exists()) {
        await remove(ref(this.db, `rooms/${roomId}`));
      }
    } catch (err) {
      console.warn("Lỗi dọn dẹp khi rời phòng:", err);
    }
  }

  /**
   * Cập nhật trạng thái Mic/Cam của bản thân
   */
  async updateMyMediaStatus({ micOn, camOn }) {
    if (!this.roomId || !this.peerId) return;
    const patch = {};
    if (typeof micOn === "boolean") patch.micOn = micOn;
    if (typeof camOn === "boolean") patch.camOn = camOn;
    await update(ref(this.db, `rooms/${this.roomId}/participants/${this.peerId}`), patch);
  }

  /**
   * Lắng nghe danh sách thành viên & meta phòng
   */
  subscribeParticipants(callback) {
    const partRef = ref(this.db, `rooms/${this.roomId}/participants`);
    const metaRef = ref(this.db, `rooms/${this.roomId}/meta`);

    let latestParticipants = {};
    let latestMeta = {};

    const emit = () => {
      // Nếu host hiện tại không còn trong danh sách, tự động đề cử người vào sớm nhất
      const ids = Object.keys(latestParticipants);
      if (ids.length > 0 && (!latestMeta?.hostId || !latestParticipants[latestMeta.hostId])) {
        const sorted = ids.sort(
          (a, b) => (latestParticipants[a].joinedAt || 0) - (latestParticipants[b].joinedAt || 0)
        );
        if (sorted[0] === this.peerId) {
          update(metaRef, { hostId: this.peerId, screenShare: null }).catch(() => {});
        }
      }
      // Nếu người đang share tab đã rời phòng, dọn trạng thái screenShare
      if (
        latestMeta?.screenShare?.hostId &&
        !latestParticipants[latestMeta.screenShare.hostId] &&
        latestMeta?.hostId === this.peerId
      ) {
        update(metaRef, { screenShare: null }).catch(() => {});
      }
      callback(latestParticipants, latestMeta);
    };

    const unsub1 = onValue(partRef, (snap) => {
      latestParticipants = snap.val() || {};
      emit();
    });

    const unsub2 = onValue(metaRef, (snap) => {
      latestMeta = snap.val() || {};
      emit();
    });

    this._unsubs.push(unsub1, unsub2);
  }

  /**
   * Cập nhật trạng thái Chủ phòng đang Share Tab Beat trực tiếp
   */
  async setScreenShareState(screenShare) {
    if (!this.roomId || !this.peerId) return;
    const shareRef = ref(this.db, `rooms/${this.roomId}/meta/screenShare`);
    if (screenShare) {
      await set(shareRef, {
        ...screenShare,
        hostId: this.peerId,
        updatedAt: this.now()
      });
      await onDisconnect(shareRef).remove();
    } else {
      await onDisconnect(shareRef).cancel().catch(() => {});
      await remove(shareRef);
    }
  }

  /**
   * Lắng nghe trạng thái trình phát YouTube
   */
  subscribePlayer(callback) {
    const playerRef = ref(this.db, `rooms/${this.roomId}/player`);
    const unsub = onValue(playerRef, (snap) => {
      callback(snap.val() || null);
    });
    this._unsubs.push(unsub);
  }

  /**
   * Cập nhật trạng thái trình phát YouTube cho cả phòng
   */
  async updatePlayerState(state) {
    if (!this.roomId) return;
    await update(ref(this.db, `rooms/${this.roomId}/player`), {
      ...state,
      updatedAt: this.now(),
      updatedBy: this.peerId
    });
  }

  /**
   * Lắng nghe hàng chờ bài hát (Queue)
   */
  subscribeQueue(callback) {
    const queueRef = ref(this.db, `rooms/${this.roomId}/queue`);
    const unsub = onValue(queueRef, (snap) => {
      const raw = snap.val() || {};
      const list = Object.entries(raw)
        .map(([id, item]) => ({ id, ...item }))
        .sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
      callback(list);
    });
    this._unsubs.push(unsub);
  }

  async addSongToQueue({ videoId, title, addedBy }) {
    if (!this.roomId) return;
    const queueRef = ref(this.db, `rooms/${this.roomId}/queue`);
    const newItemRef = push(queueRef);
    await set(newItemRef, {
      videoId,
      title,
      addedBy,
      addedAt: this.now()
    });
  }

  async removeSongFromQueue(songId) {
    if (!this.roomId) return;
    await remove(ref(this.db, `rooms/${this.roomId}/queue/${songId}`));
  }

  /* ===================== WEBRTC SIGNALING ===================== */

  /**
   * Gửi tín hiệu WebRTC (offer / answer / candidate) tới 1 peer cụ thể
   */
  async sendSignal(toPeerId, payload) {
    if (!this.roomId || !this.peerId) return;
    const targetRef = ref(this.db, `rooms/${this.roomId}/signals/${toPeerId}`);
    await push(targetRef, {
      from: this.peerId,
      ...payload,
      ts: this.now()
    });
  }

  /**
   * Lắng nghe tín hiệu WebRTC gửi tới bản thân và xóa sau khi đọc
   */
  subscribeSignals(callback) {
    const inboxRef = ref(this.db, `rooms/${this.roomId}/signals/${this.peerId}`);
    const unsub = onChildAdded(inboxRef, (snap) => {
      const data = snap.val();
      if (data) {
        callback(data);
      }
      // Xóa message sau khi xử lý để tránh phình DB
      remove(snap.ref).catch(() => {});
    });
    this._unsubs.push(unsub);
  }

  _cleanupListeners() {
    for (const unsub of this._unsubs) {
      if (typeof unsub === "function") unsub();
    }
    this._unsubs = [];
    if (this.db && this.roomId) {
      off(ref(this.db, `rooms/${this.roomId}`));
    }
  }
}
