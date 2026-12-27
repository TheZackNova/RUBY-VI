// Tiện ích chữ dùng chung, để bộ xử lý hiểu đúng tiếng Việt có dấu mà không làm hỏng tiếng Trung.
//
// Ba vấn đề riêng của tiếng Việt được gom về đây:
// 1. Cùng một chữ có hai cách lưu: "ế" dựng sẵn (NFC) hoặc "e" + dấu rời (NFD, hay gặp khi gõ/dán từ macOS, iOS).
// 2. Cùng một âm có hai kiểu đặt dấu: "hoà" / "hòa", "thuý" / "thúy".
// 3. Từ tách nhau bằng dấu cách, nên so kiểu "chuỗi con" sẽ nhầm "An" nằm trong "Lan".

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = '[\\p{Script=Latin}\\p{M}\\p{N}_]';

export const nfc = (value) => String(value ?? '').normalize('NFC');

const TONE_NEW_TO_OLD = {
    oà: 'òa', oá: 'óa', oả: 'ỏa', oã: 'õa', oạ: 'ọa',
    oè: 'òe', oé: 'óe', oẻ: 'ỏe', oẽ: 'õe', oẹ: 'ọe',
    uỳ: 'ùy', uý: 'úy', uỷ: 'ủy', uỹ: 'ũy', uỵ: 'ụy',
};
// Chỉ đổi khi cặp nguyên âm đứng cuối âm tiết ("hoàn" giữ nguyên) và không phải "qu" ("quý" giữ nguyên).
const TONE_RE = new RegExp(`(?<!q)(?:${Object.keys(TONE_NEW_TO_OLD).join('|')})(?!\\p{L})`, 'gu');

/** Khoá so sánh giữ dấu: NFC, chữ thường, một kiểu đặt dấu, gộp khoảng trắng. */
export function viKey(value) {
    return nfc(value).toLowerCase()
        .replace(TONE_RE, (pair) => TONE_NEW_TO_OLD[pair])
        .replace(/\s+/g, ' ')
        .trim();
}

/** Bỏ dấu tiếng Việt, chữ thường. Với chuỗi NFC thông thường, độ dài kết quả bằng độ dài gốc. */
export function foldVi(value) {
    return nfc(value).toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .normalize('NFC');
}

/** Lọc trong ô tìm kiếm: gõ có dấu thì so có dấu, gõ không dấu thì so không dấu. */
export function matchesSearch(text, query) {
    const wanted = viKey(query);
    if (!wanted) return true;
    if (viKey(text).includes(wanted)) return true;
    return foldVi(wanted) === wanted && foldVi(text).includes(wanted);
}

/**
 * Tìm một từ khoá trong chính văn.
 * Từ khoá chữ Latin phải khớp trọn từ và đúng dấu; từ khoá có chữ Trung/Nhật/Hàn vẫn so chuỗi con như cũ.
 */
export function includesTerm(text, term) {
    const key = viKey(term);
    if (!key) return false;
    const source = viKey(text);
    if (CJK_RE.test(key)) return source.includes(key);
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const before = new RegExp(`^${WORD}`, 'u').test(key) ? `(?<!${WORD})` : '';
    const after = new RegExp(`${WORD}$`, 'u').test(key) ? `(?!${WORD})` : '';
    return new RegExp(before + escaped + after, 'u').test(source);
}

const compactName = (value) => viKey(value).replace(/[^\p{L}\p{N}]+/gu, '');
const nameWords = (value) => viKey(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Hai tên có trùng nhau không, bỏ qua hoa thường, dấu cách và dấu câu. */
export function namesEqual(a, b) {
    const left = compactName(a);
    return !!left && left === compactName(b);
}

/**
 * Hai tên có gần giống nhau không (tên ngắn nằm trong tên dài).
 * Tên chữ Latin so theo cả cụm từ: "Lan" giống "Nội tâm Lan", nhưng "An" không giống "Lan".
 */
export function namesSimilar(a, b) {
    const left = compactName(a);
    const right = compactName(b);
    if (!left || !right) return false;
    if (left === right) return true;
    if (left.length < 2 || right.length < 2) return false;
    if (CJK_RE.test(left) || CJK_RE.test(right)) return left.includes(right) || right.includes(left);
    const [short, long] = [nameWords(a), nameWords(b)].sort((x, y) => x.length - y.length);
    return ` ${long.join(' ')} `.includes(` ${short.join(' ')} `);
}

const isWordChar = (char) => !!char && /[\p{Script=Latin}\p{M}\p{N}]/u.test(char);

/** Lấy tối đa max ký tự đầu, lùi về ranh giới từ để không cắt đôi một tiếng. */
export function clipStart(value, max) {
    const text = String(value ?? '');
    if (text.length <= max) return text;
    let end = max;
    while (end > 0 && max - end < 12 && isWordChar(text[end - 1]) && isWordChar(text[end])) end--;
    if (isWordChar(text[end - 1]) && isWordChar(text[end])) end = max;
    return text.slice(0, end).trimEnd();
}

/** Lấy tối đa max ký tự cuối, tiến tới ranh giới từ để không cắt đôi một tiếng. */
export function clipEnd(value, max) {
    const text = String(value ?? '');
    if (max <= 0) return '';
    if (text.length <= max) return text;
    const from = text.length - max;
    let start = from;
    while (start < text.length && start - from < 12 && isWordChar(text[start - 1]) && isWordChar(text[start])) start++;
    if (isWordChar(text[start - 1]) && isWordChar(text[start])) start = from;
    return text.slice(start).trimStart();
}
