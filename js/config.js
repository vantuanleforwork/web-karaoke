/**
 * Cấu hình KaraRoom
 * -------------------------------------------------------------------------
 * HƯỚNG DẪN:
 * 1. Tạo project miễn phí tại https://console.firebase.google.com/
 * 2. Bật Realtime Database (chọn khu vực Singapore cho độ trễ thấp tại VN).
 * 3. Vào Project Settings -> Your apps -> Web app (</>) để lấy firebaseConfig.
 * 4. Dán các giá trị tương ứng vào đối tượng FIREBASE_CONFIG bên dưới.
 */

export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyDpWlMihQzEeFKak_6ElwPPY0yYpXvGxXA",
  authDomain: "wekara-vantuanle.firebaseapp.com",
  databaseURL: "https://wekara-vantuanle-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "wekara-vantuanle",
  storageBucket: "wekara-vantuanle.firebasestorage.app",
  messagingSenderId: "362038571771",
  appId: "1:362038571771:web:54e86ab2b88b7d73f8765e",
  measurementId: "G-RW1W6Z6WCM"
};

/**
 * Giới hạn số người hát tối đa trong 1 phòng
 */
export const MAX_PARTICIPANTS = 3;

/**
 * Máy chủ STUN/TURN cho WebRTC (Camera & Mic P2P)
 * STUN của Google là miễn phí và hoạt động tốt với ~85% mạng gia đình.
 * Nếu bạn bè dùng 4G/NAT chặt không kết nối được, có thể thêm TURN server miễn phí (như Metered.ca).
 */
export const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
  { urls: "stun:stun3.l.google.com:19302" }
];

/**
 * Kiểm tra người dùng đã điền cấu hình Firebase thật hay chưa
 */
export function isFirebaseConfigured() {
  return Boolean(
    FIREBASE_CONFIG.apiKey &&
    !FIREBASE_CONFIG.apiKey.startsWith("YOUR_") &&
    FIREBASE_CONFIG.databaseURL &&
    !FIREBASE_CONFIG.databaseURL.includes("YOUR_PROJECT_ID")
  );
}
