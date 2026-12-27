// Lớp tiếng Việt phủ lên cardwriter-data.js (file đó do tools/build-cardwriter-data.mjs tạo tự động, không sửa tay).
// Chỉ phủ phần người dùng nhìn thấy: tên bước, tóm tắt và bong bóng hướng dẫn. Chỉ thị cho AI giữ bản gốc.

/** Nối vào sau quy tắc thường trực, để AI trả lời tiếng Việt dù chỉ thị gốc là tiếng Trung. */
export const LANGUAGE_RULE = `Ngôn ngữ (ưu tiên cao nhất):
  - Trò chuyện, câu hỏi, giải thích và toàn bộ nội dung bên trong yaml đều viết bằng tiếng Việt có dấu, tự nhiên như người Việt viết; trừ khi người viết yêu cầu ngôn ngữ khác.
  - Các chỉ thị, mẫu và ví dụ tiếng Trung chỉ để hiểu yêu cầu: diễn đạt lại bằng tiếng Việt, không dịch từng chữ, không để sót chữ Trung trong nội dung.
  - Tên khoá trong yaml của bản ghi viết tiếng Việt có dấu, trừ các khoá máy đọc: character, 任务名.
  - Giữ nguyên văn từng ký tự, không dịch: <ruby新条目>, <ruby更新条目 编号="X">, <ruby切换/>, <ruby切换 步骤="StepX"/>, <ruby合成>; mã bước (StepW, Step0...); biến và macro dạng {{...}}.
  - JSON trong <ruby合成> giữ nguyên tên khoá tiếng Trung (卡名, 条目, 记录, 书, uid, 条目名, 关键词, 副关键词, 位置, 顺序, 深度, 灯位, 分析任务...) và các giá trị 角色前, 角色后, 蓝灯, 绿灯, 关闭, 主世界书, 聊天世界书; còn tên thẻ, tên mục và từ khoá thì viết tiếng Việt có dấu.`;

const guide = (title, ...blocks) => `<details>
<summary><big><b style="color:#e67e22">${title}</b></big></summary>

${blocks.map((block) => `\`\`\`\n${block}\n\`\`\``).join('\n\n')}

</details>`;

export const STEP_LABELS = {
    StepW: {
        name: 'Bàn về thế giới quan',
        brief: 'đặt nền móng thế giới: thế giới hư cấu thì bàn chính trị và tính hợp lý, thế giới thật thì ghi lại trung thực',
        guide: guide('StepW: Bàn về thế giới quan', `Bước này đặt nền móng cho thế giới.

Thế giới hư cấu: bàn với Ruby về chính trị, tính hợp lý, còn mở rộng được tới đâu.
Thế giới thật: bạn nói, Ruby ghi lại trung thực.

Kết quả là yaml thật gọn. Chia mảng thế nào là do bạn,
mỗi thế lực một bản ghi cũng được, gộp một khối lớn cũng được.

Ruby đánh số từng bản ghi, sau này muốn sửa bản nào thì cập nhật bản đó.`),
    },
    Step0: {
        name: 'Suy nghĩ thẩm mỹ',
        brief: 'ghi lại đúng ý tưởng câu chuyện của người viết, chốt tông truyện và khái niệm thế giới',
        guide: guide('Step0: Suy nghĩ thẩm mỹ - bắt đầu câu chuyện của bạn', `Đây là điểm xuất phát để bạn và Ruby thiết kế cả câu chuyện.

"Suy nghĩ thẩm mỹ" không phải là bàn lý thuyết, mà là ba việc:
  - Ghi đúng: câu chuyện trong đầu bạn ra sao, Ruby nghe hiểu, nhớ đúng, sắp gọn
  - Tông truyện: câu chuyện có vị gì, muốn người chơi trải nghiệm điều gì
  - Khái niệm thế giới: chuyện xảy ra ở thế giới nào (cần thì Ruby giúp dựng)

Ba việc này là nền của mọi bước sau:
nhân vật phải lớn lên trong thế giới này và phục vụ câu chuyện này.

Ở bước này bạn có thể:
  - Nói với Ruby bạn muốn một câu chuyện thế nào
  - Bàn về tông truyện, trải nghiệm cốt lõi, mâu thuẫn
  - Dựng khái niệm thế giới, hoặc chỉ một câu "huyện lỵ thời nay" là đủ

Không cần nói cho đầy đủ ngay. Cứ tả cảm giác, đưa ví dụ,
kể nguồn cảm hứng, nói về tác phẩm bạn thích.

Ruby là người sắp xếp, không phải người sáng tác: ý của bạn là nguồn duy nhất.`, `Xong bước này:
  - Ruby xuất bản tóm tắt dạng yaml <step0_aesthetic_summary>
  - Trong đó có câu chuyện đã ghi lại, khái niệm thế giới, định vị truyện,
    thiết lập tương tác, thiết lập kể chuyện, nguyên tắc thẩm mỹ
  - Bạn duyệt xong thì sang bước tiếp theo`),
    },
    Step1: {
        name: 'Bàn về trải nghiệm nhân vật',
        brief: 'kể chuyện nhân vật bằng lời tự nhiên, ra xuất thân và trải nghiệm then chốt',
        guide: guide('Step1: Bàn về trải nghiệm nhân vật', `Bước này kể câu chuyện của nhân vật ra.

Bạn cứ nói bằng lời thường, Ruby lo nghe, hỏi và hiểu,
rồi thuật lại cho bạn đánh giá. Ruby cũng có thể thử viết vài câu
bằng giọng nhân vật để bạn xem đúng vị chưa.

Kết quả là yaml gồm xuất thân + trải nghiệm, chuẩn cao hơn thẻ thường:
phải phong phú, có giọng thú vị, câu thoại mẫu phải là lời người thật nói.

Mỗi nhân vật một bản ghi, kể hỏng thì cập nhật viết lại, không ảnh hưởng nhau.`),
    },
    StepL: {
        name: 'Thiết kế cảm giác người thật',
        brief: 'gom tư liệu để nhân vật sống động: giọng nói, giai thoại, chi tiết đời thường',
        guide: guide('StepL: Thiết kế cảm giác người thật', `Bước này gom tư liệu làm nhân vật sống dậy: nói năng ra sao,
có tật vặt gì, trong ngày thường có chi tiết nào thú vị.

Ruby tự nhặt cảm hứng từ những gì bạn đã kể,
bạn cũng có thể ném ý tưởng sang bất cứ lúc nào, ghi lại là được.

Không ép hỏi: chỗ nào chưa có ý thì để trống,
gom đủ một phần thì ra một bản ghi, bổ sung lúc nào cũng được.`),
    },
    Step2: {
        name: 'Bàn về cốt lõi nhân vật',
        brief: 'phần khó nhất: bàn và mài giũa các lát cắt cốt lõi của nhân vật',
        guide: guide('Step2: Bàn về cốt lõi nhân vật', `Phần quan trọng và khó nhất của cả quy trình.
Cốt lõi nhân vật = hai đến bốn lát cắt,
mỗi lát cắt là một đoạn văn có cơ chế vận hành.

Ruby đi cùng bạn trọn vòng: chốt chủ đề → tìm tư liệu → viết thử → soi lại → chốt bản.
Mỗi bản đều qua phép thử xoá câu, phép thử che tên và tự soát lỗi hay gặp.

Bạn duyệt định nghĩa chủ đề lát cắt rồi Ruby mới viết,
viết hỏng thì chỉ cập nhật bản ghi đó, lát cắt khác giữ nguyên.`),
    },
    Step3: {
        name: 'Dựng thẻ nhân vật',
        brief: 'gộp toàn bộ bản ghi, ra thẻ nhân vật chính hoàn chỉnh',
        guide: guide('Step3: Dựng thẻ nhân vật', `Bước này gom mọi bản ghi trước đó thành một thẻ nhân vật chính hoàn chỉnh.

Ruby gộp theo bản ghi: trải nghiệm về trải nghiệm, lát cắt về lát cắt,
lời thoại và giai thoại chọn từ tư liệu người thật, thiếu mảng nào thì bù tại chỗ.

Trước khi xuất, cả thẻ đi qua một lượt soát giọng văn:
quét sạch câu triết lý, câu răn dạy, ý lặp lại và văn sáo.

Mỗi nhân vật một bản ghi, sửa mảng nào thì cập nhật mảng đó.`),
    },
    Step4: {
        name: 'Viết hồ sơ NSFW',
        brief: 'viết hồ sơ NSFW bổ sung cho nhân vật chính trưởng thành (tuỳ chọn)',
        guide: guide('Step4: Viết hồ sơ NSFW - hồ sơ bổ sung tuỳ chọn', `⚠️ Bước này là tuỳ chọn, chỉ dành cho nhân vật trưởng thành cần thiết lập NSFW.

Tinh thần chính:
  - Hồ sơ mọc ra từ tính cách sẵn có, chỉ đổi bối cảnh, vẫn là con người đó
  - Đúng ba nét, đan vào nhau và mâu thuẫn nhau, không tách rời được

Hồ sơ gồm: nét tính cách, trải nghiệm, ngoại hình bổ sung,
lời thoại mẫu, giới hạn tuyệt đối không làm, chỉ dẫn điều phối.

Giữ trong khoảng 35-45 dòng, chừa khoảng trống cho AI tự viết.`, `Điều kiện: thẻ SFW ở Step3 đã xong. Hồ sơ này là phần bổ sung riêng,
không sửa và không lặp lại thông tin của thẻ gốc.

Không cần thì bỏ qua bước này, thẻ ở Step3 đã đủ dùng.`),
    },
    Step5: { name: 'Thiết kế NPC', brief: 'viết từng NPC theo mẫu rút gọn (có thể ra nhiều lượt)' },
    Step6: { name: 'Bảng nhân vật và mạng quan hệ', brief: 'mục tra nhanh nhân vật và quan hệ, viết cô đọng' },
    Step7: { name: 'Thiết kế nhiệm vụ động', brief: 'bàn hướng đi và viết từng prompt phân tích, mỗi lần chỉ chốt một nhiệm vụ' },
    StepX: { name: 'Tự kiểm tra', brief: 'kiểm tra tính nhất quán và chất lượng của sản phẩm đã có (bước công cụ, dùng khi cần)' },
    Overview: {
        name: 'Hợp thành thẻ nhân vật',
        brief: 'tổng hợp danh sách hợp thành, người viết xác nhận rồi hợp thành thẻ và tải JSON',
        guide: guide('Hợp thành thẻ nhân vật: khép lại việc viết thẻ', `Bước này gộp toàn bộ bản ghi thành thẻ hoàn chỉnh.

Ruby tổng hợp danh sách trước rồi xác nhận từng mục với bạn:
  tên thẻ, nguồn mô tả nhân vật, mọi mục (tên/từ khoá/vị trí/thứ tự/chế độ đèn),
  mọi nhiệm vụ phân tích (tên/từ bắt/mục tham khảo/vị trí chu kỳ)

Bạn nói "hợp thành đi", Ruby xuất thẻ <ruby合成>,
RUBY hiện hộp xác nhận rồi thực hiện:
  ① Dọn worldbook trò chuyện thành các mục sạch
  ② Tự ghi phương án phân tích RubyAnalyzer vào thẻ theo danh sách
  ③ Trình duyệt tự tải JSON thẻ nhân vật v3 đầy đủ`),
    },
    ScanChar: {
        name: 'Hợp thành thẻ - worldbook chính',
        brief: 'kiểm kê các mục sẵn có trong worldbook chính của thẻ hiện tại (uid/từ khoá/chế độ đèn...), làm nền cho danh sách hợp thành',
        guide: guide('Hợp thành thẻ - worldbook chính: dựng lại từ thẻ sẵn có', `Bạn đã có một worldbook chính? Bước này để Ruby làm quen với nó trước.

RUBY quét worldbook chính của thẻ hiện tại:
  uid, tên mục, từ khoá, từ khoá phụ, vị trí, độ sâu, thứ tự,
  chế độ đèn, tính chọn lọc, xác suất, độ dài và đoạn xem trước,
  rồi ghi hết vào phần tiêm thường trực về hiện trạng worldbook.

Ruby báo cáo kiểm kê → bàn cách hợp thành với bạn →
xuất danh sách <ruby合成> có tham chiếu dạng {"记录":"主世界书:5"} (5 thay bằng uid thật).
Bỏ trống trường = giữ như cũ, có điền = ghi đè; sách gốc không bị sửa.

Chỉ vào bằng tay; bấm lại thẻ bước này để kiểm kê lại.`),
    },
    ScanChat: {
        name: 'Hợp thành thẻ - worldbook trò chuyện',
        brief: 'kiểm kê các mục sẵn có trong worldbook trò chuyện (gồm bản ghi và mục không phải của RUBY), làm nền cho danh sách hợp thành',
        guide: guide('Hợp thành thẻ - worldbook trò chuyện: dựng lại từ mục sẵn có', `Cuộc trò chuyện đã gom được một worldbook? Bước này để Ruby làm quen với nó.

RUBY quét worldbook của cuộc trò chuyện hiện tại:
  uid, tên mục, từ khoá, vị trí, chế độ đèn, đoạn xem trước...
  rồi ghi hết vào phần tiêm thường trực về hiện trạng worldbook
  (mục quy trình của RUBY được đánh dấu, cấm tham chiếu).

Ruby báo cáo kiểm kê → bàn cách làm →
xuất danh sách <ruby合成> có tham chiếu dạng {"记录":"聊天世界书:5"} (5 thay bằng uid thật).
Dùng lẫn số hiệu bản ghi và uid đều được.

Chỉ vào bằng tay; bấm lại thẻ bước này để kiểm kê lại.`),
    },
};
