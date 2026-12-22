# Báo cáo đánh giá mô hình dự báo ETA (SmartExpress)

> **Lưu ý khoa học:** Do CSDL thực tế hiện chưa đủ bản ghi `stops.arrived_at`, thực nghiệm dưới đây chạy trên **dữ liệu mô phỏng giao thông đô thị TP.HCM** (400 mẫu, chia 80/20 theo trình tự thời gian, có dịch chuyển mật độ giao thông giai đoạn sau). Khi triển khai production đủ ≥ 30 mẫu thực tế, chạy `POST /api/eta/train` để huấn luyện lại từ dữ liệu thật.

- Tập train: **320** mẫu | Tập test (hold-out): **80** mẫu

| Mô hình | MAE (phút) | RMSE (phút) | MAPE (%) | Đạt cửa sổ ±15 phút |
|---|---:|---:|---:|---:|
| Baseline (Haversine/OSRM + 8p/điểm) | 21.18 | 25.86 | 20.43% | 40% |
| Ridge Regression (λ = 1.0) | 5.29 | 7.1 | 6.94% | 96.25% |
| Weighted Ridge Regression (λ = 1.0, decay = 0.05/ngày) | 5.01 | 6.77 | 6.91% | 95% |
