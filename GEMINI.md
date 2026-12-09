# Quy tắc làm việc cho dự án KaraRoom

## Tự động đồng bộ Git & GitHub Pages
- Sau mỗi lần chỉnh sửa code theo yêu cầu của người dùng và kiểm tra cú pháp (`node --check js/*.js`) không có lỗi:
  1. Chạy `git status` để kiểm tra các file đã thay đổi.
  2. Chạy `git add` và `git commit` với thông điệp tiếng Việt/tiếng Anh ngắn gọn, rõ ràng mô tả thay đổi.
  3. Chạy `git pull --rebase origin main` (để đồng bộ nếu GitHub Pages có cập nhật file `CNAME`) rồi `git push origin main`.
- Báo lại ngắn gọn mã commit vừa push trong câu trả lời cuối cùng.
