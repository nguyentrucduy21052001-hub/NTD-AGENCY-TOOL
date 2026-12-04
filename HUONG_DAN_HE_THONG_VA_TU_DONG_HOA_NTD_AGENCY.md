# TÀI LIỆU HƯỚNG DẪN VẬN HÀNH & ĐẶC TẢ TỰ ĐỘNG HÓA HỆ THỐNG **NTD AGENCY**

> **Mục đích tài liệu:** Dùng cho **người vận hành** (hướng dẫn sử dụng chi tiết từng tính năng) và dùng làm **ngữ cảnh đầu vào chuẩn xác cho ChatGPT / AI / Developer** để xây dựng hệ thống tự động hóa (bot điều phối, scheduler bên ngoài, dashboard, webhook, AI content pipeline) kết nối trực tiếp vào hệ thống **NTD Agency**.

---

## PHẦN 1: TỔNG QUAN KIẾN TRÚC HỆ THỐNG

Hệ thống **NTD Agency** (`manifest_version: 3`, phiên bản Extension `0.6.2`) hoạt động theo kiến trúc **3 tầng lai (Hybrid Web + Desktop Extension + Cloud)**:

1. **Tầng Giao diện Điều khiển (Web Control Panel)**
   - Hosting tĩnh (Vercel / GitHub Pages), cấu hình đường dẫn sạch trong `vercel.json`.
   - Khi chạy trên trình duyệt máy tính có cài Extension: giao tiếp trực tiếp với Extension thông qua `web_bridge.js` (`window.chrome.runtime.sendToExtension`) và `externally_connectable`.
   - Khi chạy trên **điện thoại (iPhone Safari / Android)** hoặc trình duyệt chưa cài Extension: tự động chuyển sang **Chế độ Điều khiển từ xa (Remote Mode)** qua `remote_controller.js`.
2. **Tầng Thực thi Tự động hóa Trình duyệt (Desktop Chrome Extension Runner - `worker.js` & `remote_worker.js`)**
   - Chạy nền trong Chrome Service Worker (`worker.js` + `remote_worker.js`) trên máy tính Windows/Mac đang bật Chrome.
   - Đảm nhiệm toàn bộ thao tác trình duyệt thật trên Facebook & Google Maps: đăng nhập theo cookie/2FA/proxy, mở tab nhóm Facebook, điền nội dung bài viết + ảnh + màu nền + chia sẻ link, bấm Đăng, lướt feed nuôi tài khoản, cào DOM nhóm & số điện thoại.
   - Tự động gửi nhịp tim (`heartbeat`) lên bảng `ntd_devices` mỗi **25 giây** và thăm dò hàng đợi tác vụ mới mỗi **15 giây** (`POLL_INTERVAL_MS = 15000`).
3. **Tầng Cơ sở dữ liệu & Điều phối Đám mây (Supabase Cloud Backend)**
   - Lưu trữ tập trung tài khoản, phân quyền RBAC (`admin` / `member`), kho nhóm, số điện thoại đã quét, cấu hình workspace và **Hàng đợi Tác vụ Điều khiển từ xa (`ntd_remote_tasks`)**.
   - Hỗ trợ tiếp nhận tác vụ nguyên tử (Atomic Claim) qua RPC PostgreSQL `claim_remote_task` để nhiều máy trạm không bao giờ nhận trùng việc.

---

## PHẦN 2: BẢN ĐỒ CÁC TRANG & TỆP CHỨC NĂNG CHÍNH

| Đường dẫn Web (`vercel.json`) | Tệp HTML / JS | Chức năng chính |
| :--- | :--- | :--- |
| `/activate` | `activate.html` / `activate.js` | Đăng nhập xác thực tài khoản (`ntd_users`), ghim mã máy (`machine_id`). Phiên điện thoại/Remote không khóa mã máy. |
| `/panel` (hoặc `/`) | `panel.html` / `panel.js` | **Trung tâm Đăng bài nhóm Facebook**: soạn 3 biến thể bài viết (Spin-tax, Link Preview, Màu nền, Ảnh), phân công nhóm dùng chung hoặc theo danh mục, điều phối đa tài khoản, đặt lịch nhiều mốc giờ. |
| `/accounts` | `accounts.html` / `accounts.js` | Quản lý **Tài khoản Facebook cá nhân**: cookie (`c_user`, `xs`), 2FA Secret, Proxy, chuyển đổi phiên đăng nhập Chrome (`ACTIVATE_ACCOUNT_SESSION`), nhóm tài khoản (`Acc nuôi`), trạng thái cách ly 3 ngày. |
| `/fanpages` | `fanpages.html` / `fanpages.js` | Quản lý **Fanpage vệ tinh**: quét Fanpage từ nick chính, chuyển ngữ cảnh sang Fanpage để đăng bài vào nhóm. |
| `/groups` | `groups.html` / `groups.js` | **Tìm & Quản lý Kho Nhóm Facebook**: tự động tìm kiếm nhóm theo từ khóa (`GROUP_SEARCH_START`), phân loại Công khai/Riêng tư, Đăng tự do/Cần duyệt bài, lưu thành từng **Danh mục nhóm** (`groupCategories`). |
| `/maps` | `maps.html` / `maps.js` | **Quét Data SĐT**: (1) Quét doanh nghiệp & SĐT trên Google Maps (`MAPS_START_SCAN`); (2) Quét SĐT từ bài viết, ảnh & bình luận trong Nhóm Facebook (`FB_GROUP_START_SCAN`), xuất file Excel `.xlsx`. |
| `/warmup` | `warmup.html` / `warmup.js` | **Nuôi tài khoản Facebook tự động** (`WARMUP_START`): lướt Newfeed, thả cảm xúc, xem Reels, đọc thông báo, kết bạn, tự đăng bài lên trang cá nhân bằng **Kho nội dung dùng chung** + Spin-tax, xem báo cáo & audit logs. |
| `/devices` | `devices.html` / `devices.js` | Giám sát danh sách **Máy tính thực thi (`ntd_devices`)**, hàng đợi **Remote Tasks**, điều khiển Tạm dừng/Tiếp tục/Hủy và xem **Live Logs Console** thời gian thực. |
| `/settings` | `settings.html` / `settings.js` | Cấu hình **Zalo Bot** báo cáo tiến độ/lỗi, bật/tắt chống ngủ máy (`chrome.power`), sao lưu & khôi phục toàn bộ dữ liệu JSON. |
| `/manage` | `manage.html` / `manage.js` | **Dành riêng cho Admin**: Dashboard KPI hoạt động theo ngày giờ VN (GMT+7), quản lý khách hàng, phân quyền `admin`/`member`, gia hạn ngày, quản lý nhiều mã máy (`machine_id`), SQL Setup & đồng bộ Google Sheets. |
| `/dashboard` | `dashboard.html` / `dashboard.js` | Trang Dashboard KPI hoạt động chuyên biệt cho Admin. |

---

## PHẦN 3: HƯỚNG DẪN SỬ DỤNG CHI TIẾT TỪNG TÍNH NĂNG (SOP VẬN HÀNH)

### Bước 0: Cài đặt trên Máy tính thực thi (PC Worker)
1. Tải mã nguồn Extension về thư mục trên máy tính (ví dụ `C:\Users\...\Downloads\WEBSITE`).
2. **Cách 1 (Nhanh):** Chạy file `KHOI_DONG_TU_DONG.bat`.
3. **Cách 2 (Thủ công):** Mở Chrome → truy cập `chrome://extensions` → bật **Developer mode** → bấm **Load unpacked** → chọn thư mục chứa `manifest.json`.
4. Truy cập trang Web Control Panel và đăng nhập tại `/activate`. Khi thấy ở góc trên/dưới thông báo xanh **"✅ Đã kết nối Tiện ích Chrome Runner"** và tại `/devices` thấy máy tính báo **"🟢 Online / Rảnh"** là hệ thống sẵn sàng nhận lệnh cả tại chỗ lẫn từ xa.

### 1. Quản lý Tài khoản Facebook & Fanpage (`/accounts`, `/fanpages`)
- **Thêm nick mới / Đồng bộ cookie:** Đăng nhập Facebook trên Chrome, mở `/accounts` bấm quét cookie hiện tại (`SYNC_COOKIES_NOW`) hoặc nhập danh sách Cookie / UID / 2FA / Proxy.
- **Nhóm tài khoản (`accountGroup`):** Dùng để phân loại (ví dụ nhóm `"Acc nuôi"`, `"Bán hàng"`...).
- **Cơ chế tự động cách ly bảo vệ nick (3 ngày):** Khi Facebook trả lỗi giới hạn đăng bài (*Spam Rate Limit*), hệ thống tự động gắn `rateLimitRestrictedUntil = now + 3 ngày`, tự đưa nick vào nhóm `"Acc nuôi"` và tạm khóa không cho chọn ở tab Đăng bài cho đến khi hết hạn cách ly (hoặc người dùng bấm bỏ cách ly / chuyển sang Nuôi nick).
- **Chuyển nhanh phiên đăng nhập trên trình duyệt:** Bấm vào tài khoản để chạy `ACTIVATE_ACCOUNT_SESSION`, Extension tự xóa session cũ trên Chrome và nạp cookie + proxy riêng của tài khoản đó.

### 2. Quét Tìm Nhóm Facebook & Phân loại Danh mục (`/groups`)
1. Nhập danh sách từ khóa (mỗi dòng 1 từ khóa).
2. Cấu hình bộ lọc:
   - Số nhóm tối đa mỗi từ khóa (`maxCountPerKeyword`).
   - Số thành viên tối thiểu (`minMembers`).
   - Chế độ lọc quyền riêng tư (`privacyMode`) và kiểm tra duyệt bài (`filterMode`: Tự do đăng / Cần duyệt / Tất cả).
   - Chống trùng lặp với lịch sử đã quét và các danh mục đã lưu (`dedupeHistory`, `dedupeCategories`, `dedupeName`).
3. Bấm **Bắt đầu quét** → Lưu các nhóm chất lượng (`Đăng tự do`) vào từng **Danh mục nhóm** (`groupCategories`) để dùng lại khi đăng bài.

### 3. Đăng bài Tự động Hàng loạt & Đặt lịch (`/panel`)
1. **Bước 1 – Soạn bài:** Hỗ trợ tới **3 biến thể bài viết (`Bài 1`, `Bài 2`, `Bài 3`)**:
   - Hỗ trợ cú pháp **Spin-tax lồng nhau** `{Xin chào|Hi|Chào anh chị}` để mỗi nhóm nhận một câu chữ tự nhiên khác nhau.
   - Hỗ trợ **Đăng bài bằng Link Preview** (`postLinkMode: true`): dán link bài viết gốc/video Facebook, hệ thống tự chờ Facebook load khung xem trước rồi mới đăng.
   - Hỗ trợ **Màu nền Facebook** (`background`, áp dụng cho bài chữ ngắn <= 130 ký tự, không kèm ảnh) và **Ảnh đính kèm** (JPG/PNG/WebP).
   - Tự động kiểm tra **Từ cấm vi phạm chính sách Facebook** trước khi cho phép chạy.
2. **Bước 2 – Cấu hình nhóm & phân công tài khoản:**
   - **Dùng chung nhóm (`groupSourceMode: 'shared'`):** Dán danh sách link nhóm chung; tùy chọn **Chia đều nhóm (`splitSharedGroups: true`)** để mỗi nhóm chỉ 1 nick đăng, tránh trùng lặp giữa các nick.
   - **Theo Danh mục nhóm (`groupSourceMode: 'categories'`):** Gán từng danh mục nhóm riêng cho từng nick FB / Fanpage, đồng thời gán từng nick đăng `Bài 1`, `Bài 2`, hoặc `Bài 3` (`accountPostMap`).
3. **Bước 3 – Tham số an toàn & Điều phối:**
   - `gapMin` / `gapMax` (giây): Khoảng nghỉ ngẫu nhiên giữa 2 nhóm (**bắt buộc tối thiểu 60 giây**, khuyến nghị `180–300` giây).
   - `accountOrder`:
     - `sequential`: Đăng hết nhóm của nick 1 rồi chuyển sang nick 2.
     - `round_robin`: Xen kẽ từng nhóm giữa các nick (nhóm 1 nick A, nhóm 2 nick B...).
     - `parallel`: Điều phối song song thông minh luân chuyển phiên đăng nhập.
   - `enableBreak`, `breakAfter`, `breakMinutes`: Sau mỗi N bài (mặc định 5), nghỉ giải lao M phút (mặc định 10).
   - `enableDailyLimit`, `dailyLimit`: Giới hạn tối đa số bài/ngày trên mỗi tài khoản (mặc định 20 bài/nick/ngày).
   - `mode`: `'auto'` (tự điền & bấm Đăng) hoặc `'preview'` (chỉ mở nhóm và điền sẵn nội dung để kiểm tra).
4. **Đặt lịch nhiều mốc giờ cố định (`scheduledPostJobs`):** Chọn ngày/giờ hoặc lặp hằng ngày (`08:30`, `11:30`, `20:00`...), chọn chế độ chia bài theo từng mốc giờ; Service Worker tự thức dậy qua `chrome.alarms` để chạy đúng giờ.

### 4. Nuôi Tài khoản Facebook Tự động (`/warmup`)
- Chọn các tài khoản cá nhân muốn nuôi (đặc biệt các nick trong nhóm `"Acc nuôi"`).
- Cấu hình thời lượng mỗi nick (`duration` phút, ví dụ 3–10 phút), thời gian nghỉ giữa các nick (`breakDelay` giây).
- Các hành động tương tác mô phỏng người thật:
  - `feed`: Lướt bảng tin.
  - `like`: Thả cảm xúc (tối đa `maxLikes`).
  - `reels`: Xem video Reels ngẫu nhiên.
  - `notif`: Mở xem thông báo.
  - `acceptFriend` / `addFriend`: Đồng ý / Gửi lời mời kết bạn có giới hạn (`maxAcceptFriends`, `maxAddFriends`).
  - `personalPost`: Tự động đăng bài lên trang cá nhân bằng **Kho nội dung dùng chung** (`ntd_shared_content_library` + Spin-tax) hoặc nội dung tự nhập, có kiểm tra chống đăng trùng nội dung cũ.
- Xuất báo cáo chi tiết số hành động (`warmupReports`) và nhật ký kiểm toán (`warmupAuditLogs`).

### 5. Quét SĐT Google Maps & Nhóm Facebook (`/maps`)
- **Chế độ Quét Google Maps:** Nhập danh sách từ khóa/khu vực (VD: `"spa tại Đà Nẵng"`), hệ thống chia batch truy vấn Google Maps, bóc tách Tên cơ sở, SĐT, Địa chỉ, Website, khử trùng lặp và cho phép tải Excel `.xlsx`.
- **Chế độ Quét số Nhóm Facebook:** Nhập danh sách link nhóm Facebook, cấu hình đọc bài viết (`scanPosts`), đọc ảnh (`scanImages`), đọc bình luận (`scanComments`), số bài tối đa (`maxPosts`), lọc loại SĐT (di động hiện tại, hotline/cố định, đầu số cũ) và xuất `.xlsx`.

### 6. Điều khiển từ xa qua Điện thoại / Web (`/devices` & Remote Mode)
- Mở website trên điện thoại iPhone/Android (đăng nhập cùng tài khoản): mọi tính năng **Đăng bài, Nuôi nick, Quét nhóm, Quét Maps** tự động gửi tác vụ qua Supabase tới máy tính đang Online.
- Có thể **Tạm dừng (`pause_task`)**, **Tiếp tục (`resume_task`)**, **Hủy (`stop_task`)**, hoặc **Dừng toàn bộ (`stop_all`)** và xem **Live Logs** từng bước từ máy tính truyền về.

---

## PHẦN 4: ĐẶC TẢ KỸ THUẬT CHO CHATGPT ĐỂ TỰ ĐỘNG HÓA HỆ THỐNG

Phần này cung cấp **toàn bộ API REST, Cấu trúc Bảng Database, Payload JSON và Quy tắc vận hành** để ChatGPT có thể viết script (Python, Node.js, n8n, Make, Zapier, AI Agent) điều khiển hoàn toàn **NTD Agency** một cách tự động.

### 4.1. Thông số kết nối Supabase Data API (PostgREST)
> ⚠️ **Cách lấy thông tin kết nối:** Xem tại trang `/manage` → Tab **Cơ sở dữ liệu Supabase** hoặc trong file `supabase.js` (`DEFAULT_SUPABASE_URL`, `DEFAULT_SUPABASE_KEY`).

- **Base REST URL:** `<SUPABASE_URL>/rest/v1`
- **Base RPC URL:** `<SUPABASE_URL>/rest/v1/rpc`
- **HTTP Headers bắt buộc cho mọi request:**
  ```http
  apikey: <SUPABASE_KEY>
  Content-Type: application/json
  Prefer: return=representation
  ```
  *(Lưu ý: Nếu `<SUPABASE_KEY>` bắt đầu bằng `eyJ...`, thêm header `Authorization: Bearer <SUPABASE_KEY>`; nếu dùng publishable key dạng `sb_publishable_...` thì CHỈ cần header `apikey`, KHÔNG gửi `Authorization: Bearer ...`.)*

---

### 4.2. Sơ đồ 7 Bảng Cơ sở dữ liệu PostgreSQL

1. **`ntd_users`** — Tài khoản người dùng, phân quyền & thống kê theo ngày VN (GMT+7):
   - Cột chính: `id (uuid)`, `username (text unique)`, `password (text)`, `role ('admin'|'member')`, `expiry_date (date)`, `status ('active'|'locked')`, `machine_id (text)`, `note (text)`, `last_login (timestamptz)`, `fb_count (int)`, `acc_nuoi_count (int)`, `fanpage_count (int)`, `today_posts (int)`, `today_group_scans (int)`, `today_maps_scans (int)`.
2. **`ntd_workspaces`** — Kho cấu hình & đồng bộ trạng thái (Unique trên `(owner_username, data_key)`):
   - Cột chính: `owner_username`, `data_key`, `payload (jsonb)`, `item_count (int)`, `updated_at`.
   - Các `data_key` chuẩn (`SYNC_WORKSPACE_KEYS` + hệ thống):
     - `accounts`: Mảng object tài khoản FB cá nhân (`type !== 'fanpage'`) & Fanpage (`type === 'fanpage'`).
     - `accountGroupsList`: Danh sách tên nhóm tài khoản (VD: `["Acc nuôi", "Bán hàng"]`).
     - `groupCategories`: Danh sách danh mục nhóm đã phân loại (`[{ id, name, groups: [...] }]`).
     - `draft`: Bản nháp chiến dịch đăng bài hiện tại trên `/panel`.
     - `scheduledPostJobs`: Danh sách lịch đăng bài tự động theo mốc giờ.
     - `dailyPostStats`: Bộ đếm bài đăng theo ngày cho từng tài khoản (`{ [accountId]: { date: 'YYYY-MM-DD', count, lastPostAt } }`).
     - `dailyTelemetry`: Sổ cái ngày giờ VN theo từng mã thiết bị (`{ date: 'YYYY-MM-DD', devices: { [devKey]: { posts, groupScans, mapsScans } } }`) để tính tổng ngày chính xác và tự reset về `0` khi sang ngày mới `00:00` GMT+7.
     - `warmupConfig`: Cấu hình nuôi nick.
     - `warmupReports`: Mảng báo cáo kết quả nuôi nick.
     - `rinZalo`: Cấu hình thông báo Zalo Bot.
     - `postedGroupHistory`, `scannedGroupHistory`, `lastScannedGroups`, `lastSelectedCategory`.
     - `shared_content_library` (với `owner_username = 'shared_system'`): Kho bài viết dùng chung cho Nuôi tài khoản (~2.2MB).
3. **`ntd_devices`** — Danh sách máy tính PC Worker đang chạy Extension:
   - Cột chính: `id (text PK - machineId)`, `owner_username`, `device_name`, `ext_version`, `status ('online'|'idle'|'running'|'offline')`, `last_heartbeat (timestamptz)`, `current_task_id`, `capabilities (jsonb)`.
   - **Quy tắc kiểm tra máy Online:** `now() - last_heartbeat <= 80 giây`.
4. **`ntd_remote_tasks`** — **Hàng đợi lệnh điều khiển tự động** (Hệ thống ngoài chỉ cần `INSERT` vào bảng này để máy tính PC tự chạy!):
   - Cột chính: `id (uuid PK)`, `owner_username (text)`, `device_id (text, mặc định 'auto')`, `task_type (text)`, `payload (jsonb)`, `scheduled_at (timestamptz)`, `started_at`, `finished_at`, `status ('pending'|'running'|'paused'|'completed'|'failed'|'cancelled')`, `progress (jsonb)`, `result (jsonb)`, `error_message (text)`.
   - **Mẹo hẹn giờ qua API:** Có thể `INSERT` với `scheduled_at` ở tương lai (ISO8601). Function `claim_remote_task` chỉ nhận task có `scheduled_at <= now()`!
5. **`ntd_task_logs`** — Nhật ký thực thi từng bước gửi trực tiếp từ PC:
   - Cột chính: `id`, `task_id (uuid FK -> ntd_remote_tasks)`, `owner_username`, `device_id`, `message`, `details (jsonb)`, `log_level ('info'|'success'|'warning'|'error')`, `created_at`.
6. **`ntd_scanned_phones`** — Kết quả SĐT cào được từ Maps & Group FB (`owner_username`, `dedupe_key`, `source: 'maps'|'fb_group'`, `phone`, `phone_category`, `name`, `category_or_query`, `address_or_snippet`, `group_name`, `source_url`, `scanned_at`).
7. **`ntd_scanned_groups`** — Kho nhóm Facebook đã quét & phân loại (`owner_username`, `group_id`, `group_url`, `group_name`, `privacy: 'public'|'private'|'unknown'`, `approval_status`, `members_count`, `members_text`, `category_name`, `in_saved_category`, `keyword`).

---

### 4.3. Đặc tả JSON Payload để Ra lệnh Tự động qua `POST /rest/v1/ntd_remote_tasks`

Bất kỳ hệ thống bên ngoài nào (ChatGPT Agent, Python script, Node.js, n8n) chỉ cần gửi `POST` vào `/rest/v1/ntd_remote_tasks` với `owner_username` hợp lệ, `device_id: "auto"` (hoặc mã máy cụ thể trong `ntd_devices`), `status: "pending"` và một trong các `task_type` chuẩn sau:

#### Tác vụ 1: `post_campaign` — Chạy chiến dịch Đăng bài Nhóm Facebook
Worker `remote_worker.js` sẽ gọi `executeStartAllCampaign(payload.data)` trên PC.
```json
{
  "owner_username": "dng_duynt121",
  "device_id": "auto",
  "task_type": "post_campaign",
  "status": "pending",
  "payload": {
    "data": {
      "at": 1796200000000,
      "mode": "auto",
      "accountOrder": "sequential",
      "groupSourceMode": "shared",
      "splitSharedGroups": true,
      "targetAccountIds": ["acc_uuid_1", "acc_uuid_2"],
      "links": "https://www.facebook.com/groups/123456/\nhttps://www.facebook.com/groups/789012/",
      "posts": [
        {
          "id": 1,
          "text": "{Xin chào|Chào anh chị}, nội dung bài viết có Spin-tax...",
          "picture": null,
          "background": null,
          "postLinkMode": false
        }
      ],
      "accountPostMap": {
        "acc_uuid_1": 0,
        "acc_uuid_2": 0
      },
      "text": "{Xin chào|Chào anh chị}, nội dung bài viết có Spin-tax...",
      "gap": 180,
      "gapMin": 180,
      "gapMax": 300,
      "enableBreak": true,
      "breakAfter": 5,
      "breakMinutes": 10,
      "enableDailyLimit": true,
      "dailyLimit": 20,
      "randomTag": true,
      "humanBehavior": true,
      "autoSkipOnError": true
    },
    "options": {
      "accounts": [],
      "groupCategories": []
    }
  }
}
```
> **Lưu ý bắt buộc cho `post_campaign`:**
> - `data.at`: timestamp milliseconds (`Date.now()`).
> - `data.gapMin >= 60` (tối thiểu 60 giây), `data.gapMax >= data.gapMin`.
> - `data.mode`: bắt buộc là `"auto"` hoặc `"preview"`.
> - `data.accountOrder`: `"sequential"` | `"round_robin"` | `"parallel"`.
> - Nếu `options.accounts` truyền mảng rỗng `[]`, PC sẽ tự dùng danh sách `accounts` đã đồng bộ sẵn trong máy / `ntd_workspaces` (nhẹ băng thông hơn rất nhiều!). Còn nếu muốn ghi đè theo danh mục nhóm riêng từng nick, dùng `"groupSourceMode": "categories"` kèm `"accountGroups": { "acc_uuid_1": "link1\nlink2" }`.

#### Tác vụ 2: `warmup` — Chạy Nuôi tài khoản Facebook Tự động
Worker `remote_worker.js` sẽ gọi `WARMUP_START` trên PC.
```json
{
  "owner_username": "dng_duynt121",
  "device_id": "auto",
  "task_type": "warmup",
  "status": "pending",
  "payload": {
    "accountIds": ["acc_uuid_1", "acc_uuid_2"],
    "accounts": [
      { "id": "acc_uuid_1", "name": "Nick 1", "fbId": "1000...", "cookies": "..." }
    ],
    "config": {
      "duration": 5,
      "breakDelay": 15,
      "feed": true,
      "like": true,
      "maxLikes": 5,
      "reels": true,
      "notif": true,
      "acceptFriend": false,
      "maxAcceptFriends": 5,
      "addFriend": false,
      "maxAddFriends": 3,
      "personalPost": true,
      "postCondition": "always",
      "postContentSource": "random_all",
      "customPostContent": "",
      "backgroundMode": false,
      "autoCloseTab": false
    }
  }
}
```
> **Quan trọng:** Tuyệt đối **KHÔNG** nhúng mảng `ntd_shared_content_library` (~2.2 MB) vào `payload.config`! PC (`executeWarmupTask`) sẽ tự nạp kho nội dung dùng chung trực tiếp từ bộ nhớ cục bộ của máy trạm để tiết kiệm 99% băng thông Supabase Egress.

#### Tác vụ 3A: `scan_groups` (Chế độ Tìm nhóm theo từ khóa → `GROUP_SEARCH_START`)
```json
{
  "owner_username": "dng_duynt121",
  "device_id": "auto",
  "task_type": "scan_groups",
  "status": "pending",
  "payload": {
    "params": {
      "keywords": ["thuê nhà đà nẵng", "tìm phòng trọ"],
      "maxCountPerKeyword": 50,
      "filterMode": "all",
      "minMembers": 1000,
      "privacyMode": "all",
      "dedupeHistory": true,
      "dedupeCategories": true,
      "dedupeName": true
    }
  }
}
```

#### Tác vụ 3B: `scan_groups` (Chế độ Cào SĐT từ các link Nhóm Facebook → `FB_GROUP_START_SCAN`)
```json
{
  "owner_username": "dng_duynt121",
  "device_id": "auto",
  "task_type": "scan_groups",
  "status": "pending",
  "payload": {
    "action": "scan_group_phones",
    "job": {
      "groupUrl": "https://www.facebook.com/groups/nhanguyencandanang/",
      "groupIndex": 0,
      "maxPosts": 300,
      "scrollDelay": 3,
      "phoneTypes": { "current": true, "hotline": true, "old": false },
      "options": { "scanPosts": true, "scanImages": true, "scanComments": true },
      "dedupePhones": true
    },
    "phoneTypes": { "current": true, "hotline": true, "old": false },
    "dedupePhones": true
  }
}
```

#### Tác vụ 4: `scan_maps` — Quét Data SĐT Google Maps (`MAPS_START_SCAN`)
```json
{
  "owner_username": "dng_duynt121",
  "device_id": "auto",
  "task_type": "scan_maps",
  "status": "pending",
  "payload": {
    "job": {
      "queries": ["spa đà nẵng", "nha khoa hải châu đà nẵng"],
      "index": 0,
      "maxResults": 100
    },
    "phoneTypes": { "current": true, "hotline": true, "old": false },
    "dedupePhones": true
  }
}
```

#### Tác vụ 5: Các lệnh Điều khiển Tức thì (`pause_task`, `resume_task`, `stop_task`, `stop_all`)
```json
{
  "owner_username": "dng_duynt121",
  "device_id": "fd9cb026b380fbe84471dd86c4f7f04b",
  "task_type": "pause_task",
  "status": "pending",
  "payload": {
    "target_task_id": "<uuid_cua_task_dang_chay>"
  }
}
```
*(Thay `task_type` bằng `"resume_task"`, `"stop_task"`, hoặc `"stop_all"`. Khi hủy task nên `PATCH` thêm `status: "cancelled"` cho task gốc).*

---

### 4.4. Quy chuẩn Giám sát Tiến độ, Kết quả & Tối ưu Băng thông (Bắt buộc)

1. **Khi theo dõi danh sách hoặc tiến độ tác vụ (`ntd_remote_tasks`):**
   - **LUÔN chỉ định `select` bỏ cột `payload`**, ví dụ:
     `GET /rest/v1/ntd_remote_tasks?owner_username=eq.dng_duynt121&select=id,device_id,task_type,status,progress,error_message,created_at,updated_at&order=created_at.desc&limit=20`
   - Lý do: Cột `payload` có thể chứa danh sách hàng trăm tài khoản/nhóm/bài viết. Bỏ `payload` khi polling giúp giảm >99% băng thông Supabase Egress.
2. **Đọc Nhật ký từng bước (Live Logs):**
   - `GET /rest/v1/ntd_task_logs?task_id=eq.<TASK_ID>&order=created_at.asc&limit=50`
3. **Đọc Dữ liệu Data vừa quét xong:**
   - SĐT Google Maps / Nhóm FB: `GET /rest/v1/ntd_scanned_phones?owner_username=eq.<USER>&order=scanned_at.desc&limit=500`
   - Nhóm Facebook đã quét/lọc: `GET /rest/v1/ntd_scanned_groups?owner_username=eq.<USER>&order=updated_at.desc&limit=500`
4. **Quy tắc Múi giờ & Bộ đếm hàng ngày:**
   - Mọi thống kê hàng ngày (`today_posts`, `today_group_scans`, `today_maps_scans`, `dailyPostStats`, `dailyTelemetry`) tính theo múi giờ **Việt Nam `Asia/Ho_Chi_Minh` (GMT+7)** và tự động reset về `0` sau `00:00`.
5. **Quy tắc An toàn Chống khóa tài khoản Facebook:**
   - Luôn tôn trọng `gapMin >= 60s` (khuyến nghị `180-300s`).
   - Không chạy song song 2 tác vụ lớn (`post_campaign` + `warmup`) cùng lúc trên cùng một `device_id` vì Chrome Profile dùng chung session cookie Facebook đang kích hoạt.
   - Bỏ qua các tài khoản đang có `rateLimitRestrictedUntil > Date.now()` khi lên lịch `post_campaign`, ưu tiên đưa các tài khoản đó vào tác vụ `warmup`.

---

## PHẦN 5: PROMPT MẪU ĐỂ COPY DÁN CHO CHATGPT

Bạn có thể tải file `.md` này lên ChatGPT và dán kèm prompt dưới đây để ChatGPT tự code hệ thống tự động hóa cho bạn:

> *"Đây là tài liệu đặc tả toàn bộ kiến trúc, Database Supabase và JSON Payload của hệ thống NTD Agency. Hãy đóng vai Senior Automation Architect và xây dựng giúp tôi một hệ thống tự động hóa (bằng Python / Node.js / n8n) kết nối trực tiếp vào Supabase REST API theo đúng schema trong tài liệu này.*
> *Yêu cầu hệ thống tự động thực hiện chu trình khép kín hàng ngày theo giờ Việt Nam (GMT+7):*
> *1. Kiểm tra thiết bị Online trong `ntd_devices` (`last_heartbeat <= 80s`) và đọc danh sách tài khoản `accounts` từ `ntd_workspaces`.*
> *2. Tự động lọc ra các nick bị cách ly (`rateLimitRestrictedUntil > now` hoặc `accountGroup == 'Acc nuôi'`) để tạo task `warmup` nuôi nick vào khung giờ sáng.*
> *3. Dùng AI tạo nội dung bài viết có Spin-tax (không chứa từ cấm) và đẩy task `post_campaign` lên `ntd_remote_tasks` cho các nick khỏe vào các khung giờ vàng (`08:30`, `11:30`, `20:00`) bằng `scheduled_at` hoặc cron.*
> *4. Theo dõi tiến độ bằng `select` loại bỏ cột `payload` để tiết kiệm Egress, đọc `ntd_task_logs` và tổng hợp báo cáo kết quả hàng ngày gửi về Telegram/Zalo."*
