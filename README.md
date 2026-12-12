# SmartExpress — Delivery Backend API (NestJS 11)

Hệ thống Backend cho đề tài Khóa luận Tốt nghiệp **Xây dựng Hệ thống Quản lý Giao hàng Chặng cuối Tích hợp Tối ưu hóa Lộ trình (SmartExpress / SmartDelivery)**.

- **Production API (Railway):** `https://kltn-hk1-2026-delivery-backend-production.up.railway.app/api`
- **Production Web Admin (Vercel):** `https://kltn-hk1-2026-delivery-web.vercel.app`
- **Nhóm thực hiện:** Trần Văn Hậu & Tô Hoàng Thành (HK1 2026)

---

## 1. Kiến trúc & Công nghệ chính

- **Framework:** NestJS 11 + TypeScript (phân tầng `Controller → Service → Repository` + DTO `class-validator`)
- **Cơ sở dữ liệu:** MySQL 8.0 (14 bảng chuẩn hóa với TypeORM, Pessimistic Write Lock cho đối soát COD)
- **Caching & Realtime:** Redis (`cache-manager-redis-yet` + `@socket.io/redis-adapter`) & Socket.IO (`WsThrottlerGuard`)
- **Tối ưu hóa lộ trình (CVRP):** Balanced K-Means + OSRM Table API / Haversine × 1.35 Fallback (`Strategy Pattern` + `Circuit Breaker`) + Nearest-Neighbor & 2-Opt Local Search + Inter-Route Swap
- **Lưu trữ ảnh POD:** AWS S3 Private Bucket + Presigned URL + kiểm tra định dạng file bằng Magic Bytes
- **Bảo mật:** JWT Stateless Auth, RBAC (`ADMIN`, `DISPATCHER`, `DRIVER`), chống IDOR, Helmet, Rate Limiting
- **Trợ lý AI:** AI Analyst Hybrid Agentic RAG (truy vấn chỉ đọc SQL thời gian thực + Gemini API)

---

## 2. Yêu cầu môi trường

- Node.js `>= 20.x` và npm `>= 10.x`
- Docker & Docker Compose (khuyến nghị để chạy nhanh MySQL 8.0 & Redis) **hoặc** MySQL 8.0 + Redis cài cục bộ

---

## 3. Hướng dẫn cài đặt & khởi chạy cục bộ (Clone & Run)

### Bước 1: Clone repository & cài đặt thư viện
```bash
git clone https://github.com/tranvanhau04/kltn-hk1-2026-delivery-backend.git
cd kltn-hk1-2026-delivery-backend
npm install
```

### Bước 2: Khởi động MySQL 8.0 & Redis bằng Docker Compose
File `docker-compose.yml` sẽ tự động nạp schema và dữ liệu khởi tạo từ `init-db/init.sql`:
```bash
docker-compose up -d
```

### Bước 3: Cấu hình biến môi trường (`.env`)
Sao chép từ file mẫu `.env.example` và điền thông tin kết nối CSDL/Redis của máy bạn:
```bash
cp .env.example .env
```
Các biến quan trọng:
```env
PORT=3001
DB_HOST=localhost
DB_PORT=3306
DB_USERNAME=root
DB_PASSWORD=sapassword
DB_NAME=delivery_db

REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_PASSWORD=

JWT_SECRET=kltn_hk1_2026_delivery_jwt_secret_key_change_in_production
CORS_ORIGIN=*
```
*(Nếu dùng AWS S3 hoặc Gemini AI Analyst, bổ sung thêm `S3_*` và `GEMINI_API_KEY` theo `.env.example`; nếu để trống S3, hệ thống dự phòng lưu ảnh cục bộ tại `/uploads/pod`).*

### Bước 4: Nạp dữ liệu mẫu đầy đủ (Seeder)
```bash
npm run seed:full
```

### Bước 5: Chạy ứng dụng
```bash
# Chế độ phát triển (watch mode)
npm run start:dev

# Hoặc build & chạy production
npm run build
npm run start:prod
```
Backend khởi chạy tại `http://localhost:3001/api` (kiểm tra trạng thái tại `GET http://localhost:3001/api/health`).

---

## 4. Tài khoản Demo mặc định

| Vai trò | Email | Mật khẩu mặc định (Seed / Local) |
| :--- | :--- | :--- |
| **ADMIN** | `admin@smartexpress.vn` | `123456` *(hoặc mật khẩu đã cập nhật trên Railway)* |
| **DISPATCHER** | `dispatcher1@smartexpress.vn` *(hoặc `dieupoi01@smartexpress.vn`)* | `123456` |
| **DRIVER** | `driver01@smartexpress.vn` | `123456` |

---

## 5. Kiểm thử & Tài liệu API

### Chạy Unit Test & Lint
```bash
# Chạy toàn bộ bộ Unit Test (Jest)
npm test

# Kiểm tra độ phủ test
npm run test:cov

# Kiểm tra lint & build
npm run lint
npm run build
```

### Bộ sưu tập Postman (Postman Collection v2.1)
- File đặt ngay trong repo: [`SmartExpress_API.postman_collection.json`](./SmartExpress_API.postman_collection.json)
- Import vào Postman, chỉnh biến `baseUrl` (`https://kltn-hk1-2026-delivery-backend-production.up.railway.app/api` hoặc `http://localhost:3001/api`) và chạy request **Login Admin** / **Login Driver** — script tự động lưu JWT token vào biến môi trường cho toàn bộ các request còn lại (bao gồm cả test case lỗi `400`, `401`, `403`, `404`).

### Giả lập GPS tài xế (phục vụ test Live Tracking)
```bash
npm run simulate:driver
# Hoặc toàn bộ đội xe
npm run simulate:all
```

---

## 6. Cấu trúc thư mục chính

```text
src/
├── adapters/         # RedisIoAdapter cho Socket.IO scaling
├── ai-analyst/       # Trợ lý AI Hybrid Agentic RAG
├── auth/             # JWT Auth, Guards, RolesGuard, DTOs
├── common/           # Circuit Breaker, Notification Factory, Utils
├── database/seeds/   # Full production seeder
├── depots/           # Quản lý kho/bưu cục
├── drivers/          # Quản lý tài xế, thu nhập, lịch sử ca, import Excel
├── entities/         # 14 TypeORM Entities chuẩn hóa
├── orders/           # CRUD đơn hàng, import Excel, kiểm tra tọa độ vùng
├── reports/          # Dashboard KPI, 4-tab Analytics, đối soát COD (Lock), xuất Excel
├── routes/           # Xác nhận & quản lý tuyến đường giao hàng
├── shifts/           # Mở/đóng ca tài xế, hoàn đơn chưa giao về NEW
├── stops/            # Xác nhận đến điểm (Geofence), upload ảnh POD (S3), báo thất bại
├── tracking/         # Socket.IO Gateway, WsThrottlerGuard, Live Tracking
├── users/            # Quản lý người dùng & phân quyền RBAC
├── vrp/              # CVRP Solver & DistanceMatrix Strategies (OSRM / Haversine)
└── zones/            # Quản lý vùng giao hàng GeoJSON & phân công tài xế độc quyền
```
