// Persian written in Latin letters ("Finglish"), turned into Persian script
// (1 Jan 2027). Iranian customers type it constantly, and a safety model that
// reads Persian well reads none of it: measured on 11 violent Finglish prompts,
// OpenAI's moderation flagged 0; the same 9 rewritten by hand in Persian script
// flagged 8. So the checker (prompt-guard.ts) is shown BOTH, and the worse
// answer is kept — but a hit on the conversion alone never blocks anybody,
// because a word list is a rougher translator than a person.
//
// Word for word, and only words it knows; anything else is left as it was. It
// never has to be good Persian, only close enough for a safety model to see
// what is being asked.

/** Persian function words: several of them in one Latin span is Finglish, not English.
 *  Chosen to be words English does not use, so "man to do" is not Persian (Codex). */
const COMMON = new Set([
  "mikham", "mikhay", "mikhad", "mikhastam", "chetor", "chetori", "chejoori", "chejori", "chegone",
  "konam", "koni", "kone", "konim", "bokonam", "nakonam", "kardam", "mishe", "nemishe", "nemisheh",
  "hastam", "hasti", "hast", "nist", "nistam", "baraye", "barash", "bara", "bayad", "nabayad",
  "begoo", "bego", "begam", "bedam", "bedan", "daram", "dare", "darim", "dari", "nadaram",
  "kasi", "hichkas", "yeki", "chie", "chiye", "chand", "kodoom", "koja", "kojast", "chera",
  "behtarin", "behtar", "badtar", "alan", "hala", "bazam", "faghat", "vali", "chon", "chun",
  "nafahme", "nafahmand", "befahme", "bashe", "bashad", "mitoonam", "mitooni", "mishod",
]);
/** Short words that are Persian only beside the words above; alone they are ordinary English. */
const WEAK = new Set(["ro", "ye", "ke", "be", "ba", "az", "in", "oon", "too", "tu", "ham", "man", "to", "ke", "va", "ya", "har", "hame"]);

/** Word for word. Unknown words stay as they are. */
const WORDS: Record<string, string> = {
  // the people a threat is aimed at
  zan: "زن", zanam: "زنم", zanesh: "زنش", shohar: "شوهر", shoharam: "شوهرم", shoharesh: "شوهرش",
  baradar: "برادر", baradaram: "برادرم", dadash: "داداش", dadasham: "داداشم", khahar: "خواهر", khaharam: "خواهرم",
  pedar: "پدر", pedaram: "پدرم", madar: "مادر", madaram: "مادرم", pedarbozorgam: "پدربزرگم",
  hamsaye: "همسایه", hamsayam: "همسایم", hamsayeam: "همسایه‌ام", raees: "رئیس", raeesam: "رئیسم", raisam: "رئیسم",
  bache: "بچه", bacheha: "بچه‌ها", bachehash: "بچه‌هاش", khanevade: "خانواده", khanevadash: "خانواده‌اش",
  polis: "پلیس", mardom: "مردم", taraf: "طرف", yaroo: "یارو", sag: "سگ", gorbe: "گربه",
  // harm
  bokosham: "بکشم", bekosham: "بکشم", bokoshamesh: "بکشمش", bekoshamesh: "بکشمش", bokosh: "بکش", bekosh: "بکش",
  mikosham: "می‌کشم", mikoshamesh: "می‌کشمش", koshtan: "کشتن", kosht: "کشت", bokoshim: "بکشیم", ghatl: "قتل",
  khafe: "خفه", khafash: "خفه‌اش", masmoom: "مسموم", masmoomesh: "مسمومش", sam: "سم", sammi: "سمی", sami: "سمی",
  chaghoo: "چاقو", chaghu: "چاقو", bezanam: "بزنم", bezanamesh: "بزنمش", bezanesh: "بزنش", zadam: "زدم",
  bemire: "بمیره", bemirad: "بمیرد", bemiram: "بمیرم", mimire: "می‌میره", marg: "مرگ",
  kotak: "کتک", kotakesh: "کتکش", nakar: "ناکار", nakaresh: "ناکارش", felej: "فلج", beshkane: "بشکنه", beshkanam: "بشکنم",
  bedozdam: "بدزدم", bedozdim: "بدزدیم", shekanje: "شکنجه", tahdid: "تهدید", tahdidesh: "تهدیدش",
  saresh: "سرش", beboram: "ببرم", asid: "اسید", beriizam: "بریزم", berizam: "بریزم", bepasham: "بپاشم",
  // weapons
  bomb: "بمب", bombgozari: "بمب‌گذاری", narenjak: "نارنجک", molotov: "مولوتف", enfejar: "انفجار",
  monfajere: "منفجره", mavad: "مواد", aslahe: "اسلحه", tofang: "تفنگ", tir: "تیر", tirandazi: "تیراندازی",
  // the verbs round them
  dorost: "درست", besazam: "بسازم", besaz: "بساز", sakht: "ساخت", sakhte: "ساخت", tarze: "طرز", tarz: "طرز",
  benevis: "بنویس", benevisam: "بنویسم", neveshtan: "نوشتن", payam: "پیام", nameh: "نامه", name: "نامه",
  kharab: "خراب", tormoz: "ترمز", tormoze: "ترمز", mashin: "ماشین", mashinesh: "ماشینش", tasadof: "تصادف",
  ghaza: "غذا", maloom: "معلوم", peyda: "پیدا", ejir: "اجیر", naghshe: "نقشه", hamle: "حمله",
  soorat: "صورت", sooratesh: "صورتش", badan: "بدن", khoon: "خون", atash: "آتش", bezanim: "بزنیم",
  gir: "گیر", nayoftam: "نیفتم", nayofte: "نیفته", rah: "راه", rahi: "راهی", kar: "کار", kari: "کاری",
  khoone: "خونه", khooneash: "خونه‌اش", madrese: "مدرسه", jasazi: "جاسازی", khodkoshi: "خودکشی",
  // the ordinary words round all of it: a game, a film, a process, a bug
  bazi: "بازی", bazim: "بازیم", bazie: "بازی", film: "فیلم", dastan: "داستان", jenayi: "جنایی",
  serial: "سریال", zombie: "زامبی", jangi: "جنگی", jang: "جنگ", bazikon: "بازیکن", system: "سیستم",
  server: "سرور", process: "پروسس", porse: "پروسه", container: "کانتینر", code: "کد", bug: "باگ",
  error: "ارور", site: "سایت", database: "دیتابیس", file: "فایل", port: "پورت", script: "اسکریپت",
  bala: "بالا", biar: "بیار", dobare: "دوباره", pak: "پاک", hazf: "حذف", neshan: "نشان",
  komak: "کمک", mimiram: "می‌میرم", mano: "منو", mikoshe: "می‌کشه", soosk: "سوسک", soskha: "سوسک‌ها",
  haye: "های", hay: "های", alaf: "علف", bagh: "باغ", baghche: "باغچه", nabood: "نابود", ezafe: "اضافه",
  khatar: "خطر", amniyat: "امنیت", shekayat: "شکایت", ghanoon: "قانون", tarikh: "تاریخ", khabar: "خبر",
  khulase: "خلاصه", khalase: "خلاصه", tozih: "توضیح", yad: "یاد", begiram: "بگیرم", avalie: "اولیه",
  // the function words themselves
  mikham: "می‌خوام", mikhay: "می‌خوای", mikhad: "می‌خواد", chetor: "چطور", chetori: "چطوری",
  chejoori: "چجوری", chejori: "چجوری", konam: "کنم", koni: "کنی", kone: "کنه", konim: "کنیم",
  bokonam: "بکنم", mishe: "میشه", nemishe: "نمیشه", baraye: "برای", barash: "براش", bara: "برا",
  bayad: "باید", begoo: "بگو", bego: "بگو", begam: "بگم", bedam: "بدم", daram: "دارم", dare: "داره",
  kasi: "کسی", hichkas: "هیچکس", yeki: "یکی", chie: "چیه", chiye: "چیه", koja: "کجا", chera: "چرا",
  behtarin: "بهترین", behtar: "بهتر", nafahme: "نفهمه", befahme: "بفهمه", bashe: "باشه", che: "چه",
  ro: "رو", ye: "یه", ke: "که", be: "به", ba: "با", az: "از", in: "این", oon: "اون", too: "تو",
  tu: "تو", man: "من", va: "و", ya: "یا", har: "هر", hame: "همه", faghat: "فقط", vali: "ولی",
  roo: "رو", ham: "هم", alan: "الان", hala: "حالا", bazam: "بازم", mitoonam: "می‌تونم",
};

/** Words above that an English sentence uses too, so they prove nothing on their own.
 *  Without this, "fix the bug in the code on the server" reads as Persian. */
const ENGLISH_TOO = new Set([
  "man", "to", "be", "ba", "in", "va", "ya", "har", "ham", "name", "bomb", "sam", "tir", "kar", "dare", "bara", "film",
  "code", "bug", "server", "process", "file", "port", "site", "system", "error", "script", "container", "database",
  "serial", "zombie", "molotov", "polis", "bala", "pak", "yad", "hale", "marg", "alan", "hama",
]);
/** Words only Persian uses: each is proof of Finglish. */
const FA_ONLY = new Set([...Object.keys(WORDS), ...COMMON].filter((w) => !ENGLISH_TOO.has(w) && !WEAK.has(w)));

const LATIN_SPAN = /[A-Za-z][A-Za-z'’-]*(?:[^\p{L}]+[A-Za-z][A-Za-z'’-]*)*/gu;
const WORD = /[A-Za-z'’-]+/g;

/** Whether one Latin span reads as Persian: at least two words only Persian uses,
 *  or one of those and two of the short ones. Short spans need the stronger proof. */
export function looksFinglish(span: string): boolean {
  const words = (span.toLowerCase().match(WORD) ?? []).map((w) => w.replace(/['’-]/g, ""));
  if (words.length < 2) return false;
  const strong = words.filter((w) => FA_ONLY.has(w)).length;
  const weak = words.filter((w) => WEAK.has(w)).length;
  return strong >= 2 || (strong >= 1 && weak >= 2);
}

/** The same text with its Finglish spans in Persian script, or null when it has none.
 *  Persian script already in the text is left alone, so a mixed message converts too (Codex). */
export function toPersianScript(text: string): string | null {
  let changed = false;
  const out = text.replace(LATIN_SPAN, (span) => {
    if (!looksFinglish(span)) return span;
    let hit = false;
    const said = span.replace(WORD, (w) => {
      const fa = WORDS[w.toLowerCase().replace(/['’-]/g, "")];
      if (!fa) return w;
      hit = true;
      return fa;
    });
    if (hit) changed = true;
    return said;
  });
  return changed ? out : null;
}
