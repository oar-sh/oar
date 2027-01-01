/**
 * The translation rules of the i18n gate, one value at a time (not shipped).
 * checkCatalogs (scripts/i18n-tools.mjs) runs lintTranslation on every
 * translated value and files each finding under its rule's level in
 * RULE_LEVEL: an error fails the gate, a warning is printed.
 *
 * A rule that failed on main when it landed starts as a warning; its keys
 * went to that language's TR slice, and it turns into an error once they are
 * fixed.
 */
import { parseTemplate } from '../server/public/app/i18n-core.mjs';
import { BY_LANG, GLOBAL } from './i18n-stay.mjs';

export const RULE_LEVEL = Object.freeze({
  placeholders: 'error', // each placeholder as often as in the English
  tags: 'error', // tHtml: the English tags, as often; never another tag
  plurals: 'error', // all or none of the locale's plural categories
  'fr-spacing': 'error', // U+00A0 before : ; ? !, never U+202F
  'zh-script': 'error', // simplified in zh-CN, traditional in zh-TW
  // A translated area keeps English only on the STAY list. A warning until the
  // keys it found when it landed are fixed (the I18N-TR-<lang> slices).
  'same-english': 'warning',
  'ja-anata': 'warning', // あなた reads stiff in UI text
  'zh-nin': 'warning', // 您: the glossary uses 你
  'ascii-quotes': 'warning', // the language's own quotes around words
  // The source and test files, not the catalogs.
  'hidden-call': 'error', // a t*() call with a literal key on an i18n-ignore line
  'stale-ignore': 'error', // i18n-ignore: owned by <a converted area>
});

/** The placeholder names of a text, one per occurrence, sorted. */
export function placeholderList(text) {
  try {
    return parseTemplate(text).filter((part) => part.name).map((part) => part.name).sort();
  } catch {
    return [];
  }
}

function counts(list) {
  const map = new Map();
  for (const item of list) map.set(item, (map.get(item) || 0) + 1);
  return map;
}

/** Every tag of a text, normalized (<br/> as <br>), sorted. */
export function tagList(text) {
  return [...String(text ?? '').matchAll(/<\/?[a-zA-Z][^<>]*>/g)]
    .map(([tag]) => (/^<br\b/i.test(tag) ? '<br>' : tag.toLowerCase().replace(/\s+>$/, '>')))
    .sort();
}

const ALLOWED_TAG = /^<\/?(b|i|code)>$|^<br>$/;

// Characters only one of the two scripts uses (common ones). Characters both
// write in some word (后 里 几 冲 …) are left out.
const SIMPLIFIED_ONLY = new Set('们这会话时间务认证网络页码钥应运动选择输显删编辑录继续发关开门图实现线项种进还没过问题无为从与将对设计词态导读写长张头户产亿亏亚仅众优伤伪传侦侧债储儿兴内册军农决况净减凤击划刘则刚创别剧劝办劳势区医华单卖卢卫却厅历压厌县参双变叠号叶吗听启员响哑圆国团围场块坏坚坛垒备复够夺奋妇宁实宝审宪宫寻寿尔尘层届岁岛币师帅帐带帮广庄庆库庙废异弃弹强归当彻径忆忧怀总恋恒恶悬惊惯戏战执扩扫扬扰抚抛护报担拟拥挂挡挤挥损换据掷携摄摆摊敌数斋斗旧晒晓暂术机杀权条来杨极构枪柜标栏树样桥档梦检楼横欢欧歼毁毕气汇汉汤沟泪泽洁洒浅测济浏涨润涩渐温湿满滚滞灭灯灵灾炉点炼烁烂烦烧热爱爷牍牵犹状独狭献猎玛环现珐琐瑶电画畅疗疮疯痒痴盏盐监盖盘矿砖础确碍祷祸离积称稳穷窃窍竞笔笼筑筛签简箩类粮紧纠红纤约级纪纬纯纳纵纷纸纹练组细织终绍经绑结绕绘给络绝统绩维绵综绿缓编缘缝缠缩罗罚罢职联聪肃肠肤肿胀胁胜胶脉脏脑脚脸腊腻舆舰艺节芦苏药荐荡获莱营萧萨蓝蔼虏虑虽虾蚀蚁蛮补衬袜装见观规视览觉触誉计订认讨让训议讯记讲讳许论设访评识诉诊译试诗诚诞询该详语误说请诸诺课谁调谈谊谋谓谢谣谨谬谱贝负贡财责贤败货质贩贪购贯贱贴贵费贺贼资赋赌赏赐赔赖赚赛赞赠赢赵赶趋跃践踪轨转轮软轰轻载较辅辈辉辑辞边辽达迁迈违连迟迹适逊递逻遗邮邻郑释鉴针钟钢钩钮钱铁铃铜铭银铺链销锁锅锈锋错锦键锯镜闪闭闯闲闷闸闹闻阅阐阔队阳阴阵阶际陆陈险随隐难雾静须顶顺顾顿颁预领频颗颜额风飘飞饭饮饰饱饼馆驱驳驶驾骂验骗骤髅鱼鸟鸡鸣鸭鹅麦黄齐龙');
const TRADITIONAL_ONLY = new Set('們這會話時間務認證網絡頁碼鑰應運動選擇輸顯刪編輯錄繼續發關開門圖實現線項種進還沒後過問題無為從與將對設計詞態導讀寫長張頭戶產幾億當總戰擴數舊機殺權條來極構標樣檔夢檢樓歡氣漢滿點熱愛獨環電畫監盤確離積稱穩筆簡類緊紅約級紀純紙練組細織終經結給絡絕統維綠緩編網羅職聯腦臉藝節藥薦獲營藍雖補裝見觀規視覽覺計訂討讓訓議訊記講許論設訪評識訴譯試詢該詳語誤說請課誰調談謝貝負責敗貨質購費資賽贊趨轉輪軟輕載較輯邊達遷運遠違連遲適遞邏遺郵鄰釋鑑針鐘鋼錢鐵銀鋪鏈銷鎖錯鍵鏡閃閉閒閱隊陽陰陣階際陸陳險隨隱難靜須頂順顧頓預領頻顏額風飛飯館驅驗體裡');

const UNITS = new Set(['B', 'KB', 'MB', 'GB', 'TB', 'KiB', 'MiB', 'GiB', 'k', 'M', 'tok', 'ms', 's', 'min', 'h', 'd']);

const norm = (word) => word.toLowerCase().replace(/[-\s]+/g, '');
const stayCache = new Map();
function stayPhrases(lang) {
  if (!stayCache.has(lang)) {
    // A text word keeps its hyphens (norm drops them), so a term is matched in
    // each form: word by word ("fan out"), joined at its hyphens ("fan-out",
    // "fanout") and joined whole ("Reasoning-Effort" for "reasoning effort").
    const forms = (term) => [term.split(/[\s-]+/).map(norm), term.split(/\s+/).map(norm), [norm(term)]];
    const phrases = [...new Map([...GLOBAL, ...(BY_LANG[lang] || [])].flatMap(forms).map((terms) => [terms.join(' '), terms])).values()];
    stayCache.set(lang, phrases.sort((a, b) => b.length - a.length));
  }
  return stayCache.get(lang);
}
const sameWord = (word, term) => word === term || word === `${term}s` || `${word}s` === term;

/** The words of a text that are prose: no placeholders, tags, code, URLs, paths, numbers or units. */
export function proseWords(text) {
  return String(text ?? '')
    .replace(/<code>[\s\S]*?<\/code>/g, ' ').replace(/<[^<>]+>/g, ' ').replace(/`[^`]*`/g, ' ')
    .replace(/\{[^{}]*\}/g, ' ').replace(/https?:\/\/\S+/g, ' ').replace(/[\w.-]*\/[\w./-]+/g, ' ')
    .split(/[^\p{L}\p{N}+.'’-]+/u)
    .map((word) => word.replace(/^[.'’-]+|[.'’-]+$/g, ''))
    .filter((word) => /\p{L}/u.test(word) && !UNITS.has(word));
}

/** The prose words of an English text that the STAY list of `lang` does not cover. */
export function uncoveredWords(text, lang) {
  const words = proseWords(text);
  const phrases = stayPhrases(lang);
  const left = [];
  for (let at = 0; at < words.length;) {
    const match = phrases.find((terms) => terms.every((term, n) => at + n < words.length && sameWord(norm(words[at + n]), term)));
    if (match) { at += match.length; continue; }
    left.push(words[at]);
    at += 1;
  }
  return left;
}

/** French spacing problems: U+202F anywhere, or no U+00A0 before : ; ? ! in prose. */
export function frSpacing(value) {
  const found = [];
  if (value.includes('\u202f')) found.push('U+202F (write U+00A0)');
  const prose = value.replace(/<code>[\s\S]*?<\/code>/g, '').replace(/`[^`]*`/g, '').replace(/\{[^{}]*\}/g, 'X').replace(/https?:\/\/\S+/g, '');
  for (const { 0: hit, 1: before, 2: mark, index } of prose.matchAll(/(.)([:;?!])(?=\s|$|[»"”)\u00a0])/gu)) {
    if (before === '\u00a0' || before === '\u202f') continue;
    // Code notation: a key before a dotted path, as in (from: segment.port).
    if (mark === ':' && /^ [\w-]+\.[\w.-]+/.test(prose.slice(index + hit.length))) continue;
    if (mark === ':' && /\d/.test(before)) continue;
    if (mark === '!' && before !== ' ' && !/\p{L}/u.test(before)) continue;
    found.push(before === ' ' ? `a plain space before "${mark}" (write U+00A0)` : `no U+00A0 before "${mark}"`);
  }
  return found;
}

function wrongScript(value, chars) {
  return [...new Set([...value].filter((ch) => chars.has(ch)))].join('');
}

/** ASCII double quotes around words (identifiers, keys and JSON aside). */
export function asciiQuoted(value) {
  const prose = value.replace(/<code>[\s\S]*?<\/code>/g, '').replace(/`[^`]*`/g, '');
  if (/[{[]\s*"[^"]*"\s*:/.test(prose)) return [];
  return [...prose.matchAll(/"([^"\n]+)"/g)].map(([, inner]) => inner).filter((inner) => /\p{L}/u.test(inner.replace(/\{[^{}]*\}/g, '')) && !/^[\w.:/@-]*$/.test(inner));
}

/**
 * The findings for one translated value: [{ rule, message }].
 * `english` is the English of that key (for a plural form, the form of the
 * same category, else other); `englishOther` the other form of a plural;
 * `html` a tHtml key; `strict` the area lists the language as translated.
 */
export function lintTranslation({ lang, value, english, englishOther = null, html = false, strict = false }) {
  const out = [];
  const add = (rule, message) => out.push({ rule, message });
  // Placeholders, as a multiset.
  const got = counts(placeholderList(value));
  if (englishOther === null) {
    const want = counts(placeholderList(english));
    const differs = [...new Set([...got.keys(), ...want.keys()])].some((name) => got.get(name) !== want.get(name));
    if (differs) add('placeholders', `placeholders ${braces(placeholderList(value))} differ from English's ${braces(placeholderList(english))}`);
  } else {
    // A plural form may leave out {count}; each name at most as often as an English form has it.
    const forms = [counts(placeholderList(english)), counts(placeholderList(englishOther))];
    const most = (name) => Math.max(...forms.map((form) => form.get(name) || 0));
    const bad = [...got.keys()].filter((name) => got.get(name) > most(name));
    if (bad.length) add('placeholders', `placeholders ${braces(placeholderList(value))} differ from English's ${braces(placeholderList(englishOther))}`);
  }
  // Tags.
  const tags = tagList(value);
  if (html) {
    const want = tagList(english);
    if (tags.length !== want.length || tags.some((tag, n) => tag !== want[n])) add('tags', `tags ${tags.join('') || '(none)'} differ from English's ${want.join('') || '(none)'}`);
    else if (tags.some((tag) => !ALLOWED_TAG.test(tag))) add('tags', `tags other than <b> <i> <code> <br>: ${tags.filter((tag) => !ALLOWED_TAG.test(tag)).join('')}`);
  } else if (tags.length && !tagList(english).length) {
    add('tags', 'markup in a text that is not a tHtml text');
  }
  if (lang === 'fr') for (const problem of frSpacing(value)) add('fr-spacing', problem);
  if (lang === 'zh-cn') {
    const chars = wrongScript(value, TRADITIONAL_ONLY);
    if (chars) add('zh-script', `traditional characters in zh-CN: ${chars}`);
  }
  if (lang === 'zh-tw') {
    const chars = wrongScript(value, SIMPLIFIED_ONLY);
    if (chars) add('zh-script', `simplified characters in zh-TW: ${chars}`);
  }
  if (strict && value === english) {
    const left = uncoveredWords(english, lang);
    if (left.length) add('same-english', `left in English (${left.join(', ')}); translate it, or add the glossary's decision to scripts/i18n-stay.mjs`);
  }
  if (lang === 'ja' && value.includes('あなた')) add('ja-anata', 'あなた in UI text; leave the subject out');
  if ((lang === 'zh-cn' || lang === 'zh-tw') && value.includes('您')) add('zh-nin', '您; the glossary uses 你');
  const quoted = asciiQuoted(value);
  if (quoted.length) add('ascii-quotes', `ASCII quotes around "${quoted[0]}"; use the language's quotes`);
  return out;
}

function braces(names) {
  return names.length ? names.map((name) => `{${name}}`).join(', ') : '(none)';
}
