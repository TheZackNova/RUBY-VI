# RUBY Analyzer (bản tiếng Việt)

Tiện ích độc lập cho SillyTavern 1.16 trở lên. Theo chu kỳ, RUBY đọc các tầng hội thoại mới, gọi AI chạy những nhiệm vụ phân tích nhân vật do người viết thẻ đặt ra, rồi ghi kết quả vào worldbook của cuộc trò chuyện.

Tài liệu gốc đầy đủ bằng tiếng Trung: [README.zh-CN.md](README.zh-CN.md).

## Tính năng chính

- **Theo dõi nền:** sau mỗi phản hồi AI, RUBY tính vị trí trong chu kỳ và tự chạy nhiệm vụ đến hạn, không chặn hội thoại.
- **Đọc phần mới:** mỗi nhiệm vụ có dấu đọc riêng, chỉ đọc tầng chưa đọc, tối đa 20 tầng và 600.000 ký tự mỗi lần (tắt giới hạn ký tự ở trang Nguồn tóm tắt).
- **Chế độ đạo diễn:** một AI đạo diễn tự xếp lịch nhiệm vụ cho từng chu kỳ theo diễn biến truyện.
- **Nguồn tóm tắt:** dùng bản tóm tắt của 小白x, Long Huyết Huyền Hoàng · Cơ sở dữ liệu, yuzuki-Memory hoặc BaiBaiBook thay cho nguyên văn cũ.
- **Hồ sơ phân tích:** xem kết quả theo nhóm Có mặt / Lịch sử / Cố định, chạy lại từng mục.
- **Viết thẻ:** làm thẻ theo bước, hoặc giao cho Agent đọc và sửa worldbook.
- **Cấu hình theo thẻ:** nhiệm vụ lưu trong `data.extensions` của thẻ nhân vật, xuất thẻ là mang theo. Khoá API chỉ nằm trên máy bạn.

## Cài đặt

SillyTavern → Extensions → Install extension, dán địa chỉ kho Git này. Hoặc chép thư mục vào `SillyTavern/public/scripts/extensions/third-party/` rồi tải lại trang.

## Bộ xử lý chữ tiếng Việt

Phần chung nằm ở `src/vi-text.js`.

| Việc | Cách xử lý |
|---|---|
| Chữ dựng sẵn và chữ có dấu rời (hay gặp khi dán từ macOS, iOS) | Coi là một |
| Hai kiểu đặt dấu: `hoà`/`hòa`, `thuý`/`thúy` | Coi là một |
| Quét từ khoá trong chính văn | Khớp trọn từ, đúng dấu: `An` không khớp `Lan`, `ma` không khớp `mà` |
| Ô lọc trong bảng và lệnh `/ruby read`, `/ruby run` | Gõ không dấu vẫn tìm được |
| Lịch của đạo diễn | Prompt dùng khoá tiếng Việt; đọc được cả khoá không dấu và khoá tiếng Trung cũ |
| Tên nhiệm vụ nhiều chữ như `Nội tâm Lan` | Không bị tách theo dấu cách |
| Tên biến tự tạo | `Nội tâm` thành `ref_noi_tam_…` |
| Lọc văn sáo | Chỉ bỏ cụm mà câu còn lại vẫn trọn nghĩa; `không hoàn toàn` được giữ nguyên |

Từ khoá chữ Latin phải khớp trọn từ, nên từ khoá tiếng Anh như `kiss` không khớp `kissed`. Cần cả hai thì thêm cả hai.

## Những chỗ cố ý giữ tiếng Trung

Đây là tên mà máy dùng để nhận ra dữ liệu. Đổi là thẻ và cuộc trò chuyện cũ không đọc được nữa.

- Tên sách và tên mục RUBY tự tạo: `RUBY-统一聊天世界书`, `ruby写卡初稿`, `ruby-…·剧情分析`, `ruby导演计划`.
- Thẻ và khoá của chế độ viết thẻ: `<ruby新条目>`, `<ruby合成>`, `条目`, `灯位`, `主世界书`.
- Hai khoá báo cáo `单向` / `双向` của script tính đấu (cũng nhận `Một chiều` / `Hai chiều`), và hai trường mặc định `场景类型`, `在场角色` (đổi được trong bảng script).
- Chỉ thị chi tiết từng bước viết thẻ và kho kiến thức của Agent. AI đọc bản tiếng Trung nhưng được yêu cầu trả lời và viết nội dung bằng tiếng Việt có dấu.

## Lệnh

```
/ruby                      Mở bảng điều khiển
/ruby status               Xem trạng thái
/ruby run task=1           Chạy nhiệm vụ số 1 (nhận cả tên, ví dụ task="Nội tâm Lan")
/ruby run all=true         Chạy mọi nhiệm vụ đang bật
/ruby run director=true    Cho đạo diễn xếp lịch ngay
/ruby reload               Nạp lại cấu hình
/ruby preset <tên>         Đổi phương án
/ruby read <từ khoá>       Đọc một mục (thêm json=true cho giao diện HTML)
/ruby write key=<từ khoá>  Ghi thẳng một mục
/ruby cw action=start      Bắt đầu phiên viết thẻ
```

Cách gọi từ HTML trong tin nhắn và cấu trúc JSON trả về: xem [README.zh-CN.md](README.zh-CN.md).

## Kiểm thử

```
node tools/test-vietnamese.mjs
node --experimental-vm-modules tools/test-cardwriter.mjs
```

Các tệp `test-agent-chat`, `test-agent-controller`, `test-cardwriter` và `test-script-runtime` cần cờ `--experimental-vm-modules`.
