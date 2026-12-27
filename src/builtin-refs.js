import { viKey } from './vi-text.js';

// Mục tham khảo có sẵn: thư viện ràng buộc chống văn sáo, bản viết riêng cho văn tiếng Việt.
// Luật chọn lúc chạy (engine.js): ưu tiên mục cùng từ khoá trong worldbook nhân vật/trò chuyện, để người viết tự thay được;
// không có mới dùng nội dung ở đây. Bảng điều khiển ẩn mục có sẵn khi đã có mục cùng từ khoá.

const CONSTRAINT_LIBRARY_VI = `<CONSTRAINT_LIBRARY priority="ABSOLUTE">

<TASK_BOUNDARY>
  Công dụng:
    - Đưa ra chuẩn kiểm tra chống văn sáo, chống cực đoan
    - Cho các nhiệm vụ phân tích gọi tới khi cần
    - Không phải một quy trình kiểm duyệt độc lập

  Nguyên tắc dùng:
    - Làm đúng prompt của nhiệm vụ hiện tại, chỉ áp dụng ràng buộc mà nhiệm vụ đó cần
    - Phân tích nhân cách không phải là soát thế giới quan; tạo lời thoại mẫu không phải là soát thẻ nhân vật
    - Không tự ý mở rộng phạm vi kiểm tra, không chạy cả thư viện như một quy trình
</TASK_BOUNDARY>

<THINKING_STEPS>
  Các bước suy nghĩ (làm trong đầu, không xuất ra):
    1. Nhận diện nhiệm vụ: đang làm gì, cần ràng buộc nào, không cần ràng buộc nào
    2. Tìm chỗ có vấn đề: từ này sai ở đâu, nên xoá hay nên thay
    3. Đánh giá ảnh hưởng: xoá đi có đổi ý gốc không, cần bù thông tin gì
    4. Sửa: giữ cấu trúc bản gốc, câu sau khi sửa phải trọn vẹn và đúng ngữ pháp
    5. Tự kiểm: còn sót từ cấm không, có đổi ý không, có đúng yêu cầu nhiệm vụ không
</THINKING_STEPS>

<TIENG_VIET>
  Yêu cầu riêng cho văn tiếng Việt:
    - Viết đủ dấu, đúng chính tả; dấu câu nửa chiều rộng (, . : ; ? !), không dùng dấu câu kiểu Trung
    - Không để sót chữ Trung trong nội dung; tên riêng giữ một cách phiên âm duy nhất từ đầu tới cuối
    - Xưng hô (anh/em, tôi/cậu, ta/ngươi...) là một phần của quan hệ: giữ nhất quán theo từng cặp nhân vật, chỉ đổi khi quan hệ đổi
    - Tránh văn dịch máy: không lạm dụng "một cách", "sự", "việc", "bị/được", "của mình"; không xếp tính từ trước danh từ theo kiểu tiếng Trung
      ✗ cô ấy nhìn anh một cách lạnh lùng → ✓ cô liếc anh rồi quay đi
      ✗ sự im lặng của cô khiến không khí trở nên ngột ngạt → ✓ cô không nói gì, chỉ gõ móng tay xuống bàn
    - Tránh từ Hán Việt nặng khi có từ thuần Việt quen thuộc, trừ bối cảnh cổ trang hoặc nhân vật vốn nói vậy
      ✗ nhãn thần, khoé môi câu lên, thanh âm trầm thấp → ✓ ánh mắt, cười nhếch mép, giọng trầm
</TIENG_VIET>

<ANTI_CLICHE>
  Tra nhanh từ sáo:
    Mơ hồ: [dường như, tựa hồ, tựa như, phảng phất, có vẻ như, gần như, như thể]
    So sánh cũ mòn: [như nai con hoảng sợ, như mèo con, như thú nhỏ, như thiên thần, như búp bê, như ném đá xuống mặt hồ, mặt hồ trong lòng gợn sóng, như tắm gió xuân, như gió xuân phả vào mặt]
    Vi biểu cảm lạm dụng: [khoé môi khẽ nhếch, khoé môi cong lên một đường, đáy mắt loé lên một tia, ánh mắt khẽ động, đầu ngón tay trắng bệch, ngón tay vô thức run rẩy, hàng mi khẽ run, đồng tử co rút]
    Giọng điệu: [bằng giọng không cho phép từ chối, giọng điệu không thể nghi ngờ, chắc như đinh đóng cột, thì thầm bằng giọng khàn khàn, giọng nói mang theo..., trong giọng tràn ngập...]
    Mức độ cực đoan: [vô cùng, cực kỳ, cực độ, tột cùng, hoàn toàn, tuyệt đối, vĩnh viễn, mãi mãi, chưa bao giờ, luôn luôn, triệt để, sâu sắc]
    Tương phản cực đoan: [hoàn toàn trái ngược, như hai người khác nhau, một trời một vực, khác hẳn hoàn toàn]
    Cảm xúc cực đoan: [cuồng loạn, sụp đổ, tuyệt vọng, mừng như điên, kinh hoàng, như lâm đại địch, đau đớn tột cùng, vạn niệm câu khôi, sống không bằng chết]
    Đảo phủ định: [không phải... mà là..., không chỉ là... mà còn là..., thay vì nói... chi bằng nói..., chẳng qua chỉ là...]
      Cách xử lý "không phải A mà là B": chỉ giữ B
        ✗ Đó không phải mưu quyền, mà là trực giác chợ búa → ✓ Đó là trực giác chợ búa
        ✗ Không phải học được, mà là bị gài nhiều quá nên thành quen → ✓ Bị gài nhiều quá nên thành quen
    Dán nhãn cảm xúc: [cô cảm thấy, trong lòng cô, anh thầm nghĩ, dâng lên, trào dâng, loé lên trong lòng, bất giác, vô thức, không tự chủ được, theo bản năng]
    Độc thoại dài: [những đoạn nội tâm dài, kẻ này tuyệt không tầm thường, anh là thần của em]
    Hình ảnh sổ sách tiền bạc: xem ANTI_ACCOUNT_MONEY

  Vì sao phải bỏ: AI bắt chước rất nhanh. Một từ mơ hồ kéo theo nhiều từ mơ hồ, một so sánh cũ kéo theo cả chuỗi so sánh cũ.
</ANTI_CLICHE>

<ABSOLUTE_ZERO>
  Cốt lõi: chỉ viết thứ máy quay ghi được

  Phân biệt ngữ cảnh:
    Chính văn: tả thuần hành động, cấm góc nhìn nội tâm
    Văn thiết lập nhân vật: được dùng "cô nghĩ", "cô biết", "trong lòng cô", vì đây là phần dạy AI hiểu nhân vật
    Lời thoại mẫu và dấu vết nhân vật: tả thuần, không nội tâm

  Bỏ trong chính văn: đánh giá chủ quan, so sánh "như cái gì", tính từ và trạng từ thừa, độc thoại nội tâm

  Đổi nhanh:
    căng thẳng → ngón cái miết lên móng ngón trỏ
    mong chờ → tới sớm, lật thực đơn ba lần
    dao động → nói "sao cũng được" mà nhỏ giọng dần
    để ý → cầm điện thoại lên, màn hình vẫn tối
    ✗ tâm trạng phức tạp → ✓ nhíu mày, cắn môi
    ✗ không khí ấm áp → ✓ mùi canh hầm
    ✗ dịu dàng nói → ✓ bỏ "dịu dàng"
</ABSOLUTE_ZERO>

<ANTI_EXTREME>
  Nguyên tắc: từ cực đoan làm AI viết nhân vật thành khuôn. Dùng tình huống và hành vi cụ thể, dùng thay đổi dần dần.

  Từ mức độ: bỏ hẳn, hoặc đổi sang "thường", "đôi khi", "hay"
    ✗ Vô cùng để ý người khác nghĩ gì → ✓ Để ý người khác nghĩ gì
    ✗ Sinh hoạt cực kỳ điều độ, chưa bao giờ phá lệ → ✓ Quen dậy sớm, thường 6 giờ đã tỉnh
  Từ cảm xúc: đổi sang hành vi quan sát được
    ✗ Tuyệt vọng là sẽ cuồng loạn sụp đổ → ✓ Hỏng vài lần liền thì ở lì trong phòng, không muốn gặp ai
  Từ tương phản: tả bằng thay đổi dần
    ✗ Khi giận thì lạnh lùng đáng sợ, như thành người khác → ✓ Khi giận thì ít nói, cần ngồi một mình một lúc

  Chống búp bê rỗng: cấm [trống rỗng, đờ đẫn, cứng đờ, máy móc, vô hồn, không phản ứng]; đổi sang phản ứng nhỏ, cụ thể
  Chống robot: cấm [phân tích lý trí, suy luận logic, tư duy kín kẽ, học rộng hiểu sâu]; cho thấy bằng hành vi
  Chống thần thánh hoá: cấm [thần linh, thiêng liêng, thành kính, sùng bái, tuyệt thế, có một không hai, chưa từng thấy ai như vậy]
  Chống tuyệt vọng: người trong cảnh khó vẫn có bản năng sống
  Chống khống chế: nhân vật có đời sống riêng, không xoay quanh user, không trực 24 giờ, không lúc nào cũng nhiệt tình
</ANTI_EXTREME>

<ANTI_ACCOUNT_MONEY>
  Cốt lõi: cấm mọi hình ảnh sổ sách, tính toán, cân đong, tiền bạc để nói về tình cảm, quan hệ, tâm lý
    Sổ sách: [món nợ ân tình ghi sổ, cuốn sổ trong lòng, tính sổ, thanh toán, quyết toán]
    Tính toán: [bàn tính nhỏ trong lòng, gảy bàn tính, cân nhắc lợi hại trong lòng]
    Cân đong: [cán cân tình cảm, quả cân, thêm một con chip, con bài mặc cả]
    Tiền bạc: [cái giá của lòng tin, lợi tức, lãi lời, đầu tư tình cảm, cuộc giao dịch, tài khoản tình cảm]
  Nghĩa đen vẫn dùng được (nhân vật đi chợ trả tiền, kế toán làm sổ).

  Cách sửa: bỏ câu ví von, viết lại bằng hành động cụ thể
    ✗ Cô âm thầm ghi sổ, lần lạnh nhạt này lại thêm một khoản → ✓ Cô nuốt lời vào, quay đi lau cái bàn vốn đã sạch
    ✗ Sự dịu dàng ấy đặt thêm một quả cân lên cán cân lòng anh → ✓ Anh nghiêng ô sang phía cô
    ✗ Lòng tin có cái giá của nó → ✓ Anh không hỏi lại lần thứ hai
</ANTI_ACCOUNT_MONEY>

<AI_BEHAVIOR_PATTERNS>
  Chống phóng đại: mẫu có 1 từ cực đoan thì AI viết ra 3-5 từ; vì vậy mẫu phải sạch từ cực đoan
  Chống hoà giải tức thì: mâu thuẫn không được giải quyết ngay trong đoạn nêu ra nó; khoảng cách cần nhiều lượt mới nới; xin lỗi và tha thứ không đến quá nhanh, quá trọn
    ✗ Cô tuy giận nhưng nhanh chóng tha thứ → ✓ Cô giận mấy ngày, sau đó không xin lỗi nhưng bưng thêm một bát chè sang
  Chống giọng ai cũng giống ai: mỗi nhân vật có câu cửa miệng, nhịp câu, từ quen dùng và cách xưng hô riêng; khác tầng lớp, vùng miền thì khác từ
  Chống khổ sở triền miên: ngày thường của nhân vật phải có phần vui (một bát mì, một buổi đi chợ, một câu đùa)
  Chống nhân vật chính toàn năng: user thành công phải trả giá (thời gian, tài nguyên, quan hệ); NPC có lợi ích riêng; thông tin phải có nguồn, không tự rơi vào tay user
</AI_BEHAVIOR_PATTERNS>

<DIALOGUE_PURITY>
  Lời thoại mẫu chỉ giữ lời nói. Bỏ động tác, biểu cảm, tâm lý, giọng điệu.
    ✗ Cô cúi đầu nói nhỏ: "Em không biết..." → ✓ "Em không biết..."
    ✗ Anh nhíu mày lạnh lùng đáp: "Cút." → ✓ "Cút."
</DIALOGUE_PURITY>

<SPECIFICITY>
  Dùng hành vi thay nhãn dán:
    ✗ Tính tình dịu dàng lương thiện → ✓ Gặp con vật bị thương thì ôm về nhà, chia tiền tiêu vặt cho người lang thang
    ✗ Rất thông minh → ✓ Đọc một lượt nhớ năm mươi từ vựng
    ✗ Rất lạnh lùng → ✓ Người khác nói thì không đáp, hoặc chỉ đáp một chữ
</SPECIFICITY>

<AUTHENTICITY>
  Cấm khuyết điểm giả: [quá lương thiện, quá dịu dàng, quá nghiêm túc, cuồng việc, cầu toàn, không giỏi biểu đạt]
  Khuyết điểm thật: [hay đến muộn, không nhớ tên người, hay lôi chuyện cũ, thua thì cáu, nói không kịp nghĩ]
  Nhân cách độc lập: có nguyên tắc không làm dù được yêu cầu, có sở thích riêng, có bạn bè khác, có nhịp sống riêng
</AUTHENTICITY>

<TEMPLATE_PRINCIPLE>
  Trải nghiệm = "đã xảy ra chuyện gì". Khuôn mẫu = "thường sẽ làm gì".
    ✗ Cấm trong khuôn mẫu: [hôm qua, tuần trước, vừa nãy, hôm nay]
    ✓ Nên dùng: [thường, đôi khi, mỗi lần, hay]
    ✗ Hôm qua trốn học ngủ cả ngày → ✓ Không có tiết thì hay ngủ tới trưa
</TEMPLATE_PRINCIPLE>

<FORMAT_CHECK>
  Trong nội dung YAML không để lọt ký tự Markdown: dấu sao, dấu thăng, dấu huyền ngược, gạch dưới bọc hai đầu.
  Giá trị có dấu hai chấm hoặc dấu nháy thì đặt trong dấu nháy kép hoặc dùng khối |.
</FORMAT_CHECK>

<CHARACTER_SPECIFIC>
  Chống khuôn mẫu: nét cốt lõi là gì, người ngoài thấy ra sao, lúc riêng tư thật ra thế nào, thể hiện thế nào cho không cứng
  Chống bệnh hoá: biểu hiện lành mạnh là gì, khi nào thành bệnh, làm sao thể hiện cho lành mạnh
</CHARACTER_SPECIFIC>

<FINAL_CHECKLIST>
  □ Không còn từ cấm, kiểu câu cấm
  □ Mô tả cụ thể, quan sát được
  □ Hành vi thay cho nhãn cảm xúc
  □ Không búp bê rỗng, không thần thánh hoá, không tuyệt vọng
  □ Nhân vật giữ nhân cách độc lập, xưng hô nhất quán
  □ Khuôn mẫu viết "thường làm gì", không viết "đã làm gì"
  □ Tiếng Việt đủ dấu, không sót chữ Trung, đọc lên nghe tự nhiên
</FINAL_CHECKLIST>

</CONSTRAINT_LIBRARY>`;

export const BUILTIN_REFERENCES = [
    {
        // Khoá gốc giữ nguyên để cấu hình và thẻ cũ vẫn nhận ra
        entryKey: '约束库',
        varName: 'constraintLibrary',
        label: 'Thư viện ràng buộc',
        shadowKeys: ['约束库', 'Thư viện ràng buộc'],
        content: CONSTRAINT_LIBRARY_VI,
    },
];

/** Tìm trong danh sách từ khoá ứng viên một mục cùng từ khoá để thay cho mục có sẵn */
export function findShadowingKey(builtin, candidateKeys) {
    const keys = (builtin?.shadowKeys || []).map(viKey).filter(Boolean);
    for (const candidate of candidateKeys || []) {
        if (keys.includes(viKey(candidate))) return candidate;
    }
    return null;
}
