# Báo cáo thực nghiệm đánh giá định tuyến VRP (SmartExpress)

- Ma trận khoảng cách chung: **Haversine × 1.35 (30 km/h urban)** cho tất cả thuật toán.
- Số lần chạy lặp mỗi kịch bản: **5** seeds (`42, 101, 202, 303, 404`).
- Đơn vị: quãng đường trung bình ± độ lệch chuẩn (km), âm (%) là giảm so với baseline.

| Kịch bản | Thuật toán | Quãng đường (km) | vs Sequential | vs NN | Chi phí NL (VNĐ) | Số xe | Độ lệch tải (stops σ) | Gán thành công | Vi phạm TW | Thời gian chạy (ms) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Small-20 | Sequential Round-Robin | 249.11 ± 18.28 | 0% | +96.52% | 287.223 | 4 | 1.59 | 100% | 0 | 0.36 |
| Small-20 | Nearest Neighbor Only | 126.76 ± 5.53 | -49.12% | 0% | 145.341 | 2.6 | 5.12 | 100% | 0 | 0.29 |
| Small-20 | Clarke-Wright Savings | 73.07 ± 4.72 | -70.67% | -42.35% | 164.964 | 1 | 0 | 100% | 0.6 | 0.71 |
| Small-20 | Proposed (K-Means++ + 2-opt + LS) | 108.52 ± 6.64 | -56.44% | -14.39% | 136.313 | 3.6 | 2.59 | 100% | 0 | 3.78 |
| Medium-50 | Sequential Round-Robin | 744.49 ± 65.52 | 0% | +165.01% | 837.024 | 7 | 1.71 | 100% | 1.2 | 0.1 |
| Medium-50 | Nearest Neighbor Only | 280.93 ± 26.88 | -62.27% | 0% | 276.348 | 4.6 | 5.13 | 100% | 0 | 0.44 |
| Medium-50 | Clarke-Wright Savings | 132.37 ± 9.41 | -82.22% | -52.88% | 298.827 | 1.2 | 2 | 100% | 12.8 | 1.79 |
| Medium-50 | Proposed (K-Means++ + 2-opt + LS) | 229.17 ± 23.61 | -69.22% | -18.42% | 264.433 | 6.6 | 2.77 | 100% | 0 | 11.27 |
| Large-100 | Sequential Round-Robin | 1870.39 ± 93.67 | 0% | +238.89% | 2.353.299 | 10.6 | 4.21 | 100% | 18.8 | 0.15 |
| Large-100 | Nearest Neighbor Only | 551.92 ± 30.77 | -70.49% | 0% | 551.328 | 8 | 4.16 | 100% | 0.8 | 1.19 |
| Large-100 | Clarke-Wright Savings | 229.05 ± 21.29 | -87.75% | -58.5% | 517.070 | 3 | 6.01 | 96.8% | 9.8 | 5.79 |
| Large-100 | Proposed (K-Means++ + 2-opt + LS) | 420.3 ± 27.34 | -77.53% | -23.85% | 474.507 | 10.2 | 3.95 | 100% | 0 | 64.76 |
| XL-150 | Sequential Round-Robin | 3225.96 ± 224.51 | 0% | +289.29% | 4.117.239 | 14 | 4.32 | 100% | 0 | 0.16 |
| XL-150 | Nearest Neighbor Only | 828.68 ± 61.22 | -74.31% | 0% | 791.707 | 11.6 | 4.96 | 100% | 0 | 2.38 |
| XL-150 | Clarke-Wright Savings | 298.83 ± 24.47 | -90.74% | -63.94% | 674.605 | 4 | 7.17 | 94.13% | 0 | 13.68 |
| XL-150 | Proposed (K-Means++ + 2-opt + LS) | 625.41 ± 41.15 | -80.61% | -24.53% | 695.782 | 13.4 | 4.46 | 100% | 0 | 121.81 |
