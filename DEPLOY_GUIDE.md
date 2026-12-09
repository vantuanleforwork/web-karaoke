# Hướng dẫn cài đặt Firebase & Upload KaraRoom lên Shared Hosting

Ứng dụng **KaraRoom** được viết hoàn toàn bằng HTML/CSS/JS tĩnh nên bạn chỉ cần làm theo 2 bước đơn giản dưới đây là chạy được ngay trên subdomain của mình.

---

## Bước 1: Tạo Firebase Realtime Database miễn phí (mất ~3 phút)

1. Truy cập [Firebase Console](https://console.firebase.google.com/) và đăng nhập bằng tài khoản Google.
2. Bấm **Create a project** (Tạo dự án) -> đặt tên tùy ý (ví dụ `kararoom-online`) -> có thể tắt Google Analytics cho nhanh -> bấm **Create project**.
3. Ở menu bên trái, vào **Build -> Realtime Database** -> bấm **Create Database**:
   - **Location**: Chọn **Singapore (`asia-southeast1`)** để độ trễ tại Việt Nam thấp nhất.
   - **Security rules**: Chọn **Start in test mode** -> bấm **Enable**.
4. Chuyển sang tab **Rules** trong Realtime Database, dán nội dung file `database.rules.json` vào và bấm **Publish**.
5. Lấy mã cấu hình Web:
   - Bấm biểu tượng bánh răng **Project Settings** (góc trên bên trái) -> kéo xuống mục **Your apps** -> bấm biểu tượng Web **`</>`**.
   - Đặt tên app (VD: `kararoom-web`) -> bấm **Register app**.
   - Copy đoạn `firebaseConfig` hiện ra và dán vào file `js/config.js` trong thư mục dự án:

```javascript
export const FIREBASE_CONFIG = {
  apiKey: "...",
  authDomain: "...",
  databaseURL: "https://...-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "...",
  storageBucket: "...",
  messagingSenderId: "...",
  appId: "..."
};
```

> **Lưu ý:** Gói miễn phí (Spark) của Firebase cho phép tối đa **100 kết nối đồng thời** và **10GB băng thông/tháng** cho dữ liệu text (signaling + đồng bộ YouTube). Vì Camera & Mic truyền trực tiếp P2P giữa 3 máy nên không tốn băng thông Firebase!

---

## Bước 2: Upload lên Shared Hosting & Bật HTTPS cho Subdomain

1. Đảm bảo subdomain của bạn (ví dụ `karaoke.tenmien.com`) đã được bật **SSL/HTTPS** (Let's Encrypt / AutoSSL trong cPanel hoặc DirectAdmin).
   - *Quan trọng*: Trình duyệt **bắt buộc HTTPS** mới cho phép bật Camera & Microphone.
2. Mở **File Manager** trên cPanel/DirectAdmin (hoặc dùng FTP/FileZilla), vào thư mục gốc của subdomain (ví dụ `public_html/karaoke/`).
3. Upload toàn bộ các file và thư mục sau:
   - `index.html`
   - `css/style.css`
   - `js/config.js` (đã điền `FIREBASE_CONFIG`)
   - `js/firebase-service.js`
   - `js/youtube-sync.js`
   - `js/webrtc-mesh.js`
   - `js/app.js`
4. Mở trình duyệt truy cập `https://karaoke.tenmien.com` -> Tạo phòng -> bấm **Copy link mời** gửi cho 1–2 người bạn cùng hát!

---

## Mẹo sử dụng để hát mượt nhất

- **Đeo tai nghe** và bấm nút **🎧 Chế độ Hát: Bật** ở thanh dưới cùng để trình duyệt không tự bóp giọng khi hát nốt cao.
- Nếu 1 người bị mạng yếu làm nhạc beat lệch nhịp, chỉ cần bấm nút **🔄 Resync** để khớp lại ngay lập tức.
- **Nếu bạn bè dùng 4G/mạng công ty không thấy hình nhau**: Do mạng đó chặn kết nối P2P trực tiếp (Symmetric NAT). Bạn có thể tạo tài khoản TURN miễn phí tại [Metered.ca](https://www.metered.ca/tools/openrelay/) (miễn phí 500MB–50GB/tháng) rồi thêm vào mảng `ICE_SERVERS` trong file `js/config.js`.
