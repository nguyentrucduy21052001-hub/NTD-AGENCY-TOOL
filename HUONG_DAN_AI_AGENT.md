# Văn phòng AI Agent trong NTD Agency

Mở mục **Văn phòng AI Agent** ngay trong trang **Đăng bài** (`/panel`) của webapp, bằng hồ sơ Chrome đang kết nối NTD Agency Runner. Nhập bản mô tả chiến dịch, API key OpenAI và chọn chế độ. Giữ tab mở đến khi Runner nhận chiến dịch.

- **Chuẩn bị bài và nhóm** tạo từ khóa, soạn bài và chuyển từ khóa sang bộ quét nhóm tích hợp.
- **Chạy thử trên Runner** chuyển bài và link tìm được tới tài khoản được chọn ở chế độ xem thử.
- **Đăng tự động** thực hiện cả ba bước và gửi một lượt đăng vào hàng đợi NTD Agency. Theo dõi tại **Lịch đăng** và **Tiến độ & Báo cáo**.

Luồng này dùng lại Runner đã kết nối. Mỗi lượt đăng dùng một tài khoản hoặc Fanpage được chọn. Link được lấy từ kết quả của chính lượt quét. Runner áp dụng các cấu hình khoảng cách, số nhóm và giới hạn ngày từ panel.

## Triển khai

Triển khai từ thư mục gốc của repo như cấu hình Vercel hiện tại. `api/agent-ai.js` là endpoint AI trên cùng domain. Nếu cần đổi model, đặt biến môi trường `NTD_AGENT_AI_MODEL`. Mặc định dùng `gpt-5-mini`. API key do người chạy nhập và chỉ dùng trong phiên chạy để gọi OpenAI. Dữ liệu tài khoản Facebook vẫn đi qua các chức năng sẵn có của NTD Agency.

Kiểm thử riêng phần tích hợp bằng `node --test tests/agent-workflow.test.js`. Các dịch vụ AI, quét nhóm và hàng đợi trong kiểm thử dùng dữ liệu giả lập.
