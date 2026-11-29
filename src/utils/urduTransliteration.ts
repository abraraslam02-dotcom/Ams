/**
 * English-to-Urdu Pharmaceutical & Phonetic Auto-Conversion Engine
 *
 * Designed for Abrar Medical Store System:
 * - Instant, deterministic offline conversion of English medicine/item names into connected Urdu script.
 * - Rich dictionary of Pakistani pharmaceutical brands, generic salts, dosage forms, units, and medical supplies.
 * - Intelligent syllable & suffix phonetic transliteration for any new or arbitrary medicine brand name.
 * - Optional async translation service lookup with automatic offline fallback (zero paid API dependencies).
 */

const EXACT_WORD_DICTIONARY: Record<string, string> = {
  // Dosage forms & packaging
  tablet: 'ٹیبلٹ',
  tablets: 'ٹیبلٹس',
  tab: 'ٹیب',
  tabs: 'ٹیبز',
  capsule: 'کیپسول',
  capsules: 'کیپسولز',
  cap: 'کیپ',
  caps: 'کیپس',
  syrup: 'سیرپ',
  syp: 'سیرپ',
  syr: 'سیرپ',
  suspension: 'سسپنشن',
  susp: 'سسپنشن',
  injection: 'انجیکشن',
  injections: 'انجیکشن',
  inj: 'انجیکشن',
  infusion: 'انفیوژن',
  inf: 'انفیوژن',
  drop: 'ڈراپ',
  drops: 'ڈراپس',
  drp: 'ڈراپس',
  cream: 'کریم',
  crm: 'کریم',
  ointment: 'مرہم',
  oint: 'مرہم',
  gel: 'جیل',
  lotion: 'لوشن',
  solution: 'سلوشن',
  sol: 'سلوشن',
  powder: 'پاؤڈر',
  sachet: 'ساشے',
  sachets: 'ساشے',
  sac: 'ساشے',
  inhaler: 'انہیلر',
  nebule: 'نیبیول',
  nebules: 'نیبیولز',
  respules: 'ریسپیولز',
  spray: 'سپرے',
  nasal: 'نیزل',
  eye: 'آئی',
  ear: 'ایئر',
  oral: 'اورل',
  liquid: 'لیکوئڈ',
  elixir: 'ایلکسر',
  emulsion: 'ایملشن',
  suppository: 'سپوزیٹری',
  pessary: 'پیسری',
  patch: 'پیچ',
  ampoule: 'ایمپیول',
  amp: 'ایمپیول',
  vial: 'وائل',
  strip: 'سٹرپ',
  box: 'باکس',
  pack: 'پیک',
  bottle: 'بوتل',
  bot: 'بوتل',
  tube: 'ٹیوب',
  roll: 'رول',

  // Qualifiers & strengths
  plus: 'پلس',
  forte: 'فورٹ',
  extra: 'ایکسٹرا',
  advance: 'ایڈوانس',
  advanced: 'ایڈوانسڈ',
  active: 'ایکٹو',
  rapid: 'ریپڈ',
  fast: 'فاسٹ',
  junior: 'جونیئر',
  jr: 'جونیئر',
  pediatric: 'پیڈیاٹرک',
  paed: 'پیڈیاٹرک',
  paeds: 'پیڈیاٹرک',
  baby: 'بے بی',
  infant: 'انفینٹ',
  child: 'چائلڈ',
  children: 'چلڈرن',
  adult: 'ایڈلٹ',
  cold: 'کولڈ',
  flu: 'فلو',
  cough: 'کھانسی',
  pain: 'پین',
  relief: 'ریلیف',
  care: 'کیئر',
  free: 'فری',
  sugar: 'شوگر',
  plain: 'پلین',
  compound: 'کمپاؤنڈ',
  co: 'کو',
  ds: 'ڈی ایس',
  sr: 'ایس آر',
  xr: 'ایکس آر',
  mr: 'ایم آر',
  cr: 'سی آر',
  la: 'ایل اے',
  od: 'او ڈی',
  bd: 'بی ڈی',
  iv: 'آئی وی',
  im: 'آئی ایم',
  ors: 'او آر ایس',
  soluble: 'سولوبل',
  dispersible: 'ڈسپرسیبل',
  chewable: 'چیوایبل',
  effervescent: 'ایفرویسنٹ',
  sterile: 'سٹیرائل',

  // Units
  mg: 'ملی گرام',
  mcg: 'مائیکرو گرام',
  ug: 'مائیکرو گرام',
  g: 'گرام',
  gm: 'گرام',
  gms: 'گرام',
  kg: 'کلو گرام',
  ml: 'ملی لیٹر',
  l: 'لیٹر',
  ltr: 'لیٹر',
  iu: 'آئی یو',
  cc: 'سی سی',
  mm: 'ملی میٹر',
  cm: 'سینٹی میٹر',

  // Common Pakistani pharmaceutical brands & generics
  panadol: 'پیناڈول',
  paracetamol: 'پیراسیٹامول',
  acetaminophen: 'ایسیٹامنفین',
  calpol: 'کالپول',
  febrol: 'فیبرول',
  disprin: 'ڈسپرین',
  aspirin: 'ایسپرین',
  ascard: 'ایسکارڈ',
  loprin: 'لوپرین',
  brufen: 'بروفن',
  ibuprofen: 'آئبوپروفین',
  arinac: 'ایرینک',
  ponstan: 'پونسٹان',
  mefenamic: 'میفینامک',
  acid: 'ایسڈ',
  caflam: 'کیفلام',
  dicloran: 'ڈکلوران',
  diclofenac: 'ڈائیکلوفینک',
  voren: 'وورین',
  voltral: 'وولٹرال',
  brexin: 'بریکسن',
  piroxicam: 'پائروکسیکیم',
  feldene: 'فیلڈین',
  nuberol: 'نوبیرول',
  synflex: 'سن فلیکس',
  naproxen: 'نیپروکسین',
  tonoflex: 'ٹونوفلیکس',
  tramadol: 'ٹراماڈول',
  movax: 'موویکس',
  tizanidine: 'ٹیزانیڈین',
  augmentin: 'آگمنٹن',
  calamox: 'کیلاموکس',
  amoxicillin: 'اموکسی سلین',
  amoxil: 'اموکسل',
  wymox: 'وائیموکس',
  velosef: 'ویلوسینف',
  cephradine: 'سیفراڈین',
  cefspan: 'سیف سپین',
  cefixime: 'سیفیکسیم',
  cefiget: 'سیفی گیٹ',
  caricef: 'کیری سیف',
  rocephin: 'روسیفن',
  ceftriaxone: 'سیفٹریاکزون',
  oxidil: 'آکسیڈل',
  titan: 'ٹائٹن',
  ciproxin: 'سپروکسن',
  ciprofloxacin: 'سپروفلوکساسین',
  novidate: 'نوویڈیٹ',
  leflox: 'لی فلوکس',
  levofloxacin: 'لیووفلوکساسین',
  cravit: 'کریوٹ',
  avelox: 'ایویلوکس',
  moxifloxacin: 'موکسی فلوکساسین',
  azomax: 'ایزومیکس',
  azithromycin: 'ایزیتھرومائسین',
  zithromax: 'زتھرومیکس',
  azitma: 'ایزٹما',
  klaricid: 'کلیریسڈ',
  clarithromycin: 'کلیریتھرومائسین',
  erythrocin: 'ایریتھروسن',
  erythromycin: 'ایریتھرومائسین',
  vibramycin: 'وائبرامائسین',
  doxycycline: 'ڈوکسی سائیکلین',
  flagyl: 'فلیجل',
  metronidazole: 'میٹرونیڈازول',
  entamizole: 'اینٹامیزول',
  septran: 'سیپٹران',
  risek: 'رائزک',
  omeprazole: 'اومیپرازول',
  omega: 'اومیگا',
  rulid: 'رولڈ',
  nexum: 'نیکسم',
  esomeprazole: 'ایسومیپرازول',
  esokem: 'ایسوکیم',
  zopent: 'زوپینٹ',
  pantoprazole: 'پینٹوپرازول',
  lansoprazole: 'لینسوپرازول',
  dexilant: 'ڈیکسی لینٹ',
  gaviscon: 'گیوسکون',
  mucaine: 'میوکین',
  digas: 'ڈی گیس',
  eno: 'اینو',
  motilium: 'موٹیلیم',
  domperidone: 'ڈومپیریڈون',
  maxolon: 'میکسولون',
  metoclopramide: 'میٹوکلپرامائیڈ',
  gravinate: 'گریوینیٹ',
  navidoxine: 'نیویڈوکسین',
  stemetil: 'سٹیمیٹل',
  onseron: 'آنسیرون',
  ondansetron: 'اونڈانسیٹرون',
  buscopan: 'بسکوپان',
  spasfon: 'سپاسفون',
  nospa: 'نوسپا',
  imodium: 'اموڈیم',
  loperamide: 'لوپیرامائیڈ',
  entox: 'اینٹوکس',
  duphalac: 'ڈوفالیک',
  lactulose: 'لیکٹولوز',
  lilac: 'لائلک',
  skilax: 'سکیلیکس',
  rigix: 'ریجیکس',
  cetirizine: 'سیٹریزین',
  zyrtec: 'زرٹیک',
  softin: 'سوفٹن',
  loratadine: 'لوراٹاڈین',
  kestine: 'کیسٹین',
  ebastine: 'ایباسٹین',
  fexet: 'فیکسیٹ',
  fexofenadine: 'فیکسوفیناڈین',
  telfast: 'ٹیلفاسٹ',
  avil: 'ایول',
  piriton: 'پریٹون',
  montika: 'مونٹیکا',
  myteka: 'مائٹیکا',
  montelukast: 'مونٹی لوکاسٹ',
  singulair: 'سنگولئیر',
  ventolin: 'وینٹولین',
  salbutamol: 'سالبیوٹامول',
  butovent: 'بیوٹووینٹ',
  hydryllin: 'ہائیڈرلین',
  acefyl: 'ایسیفائل',
  cosome: 'کوسم',
  pulmonol: 'پلمونول',
  sancos: 'سینکوس',
  prospan: 'پروسپین',
  ivy: 'آئی وی',
  leaf: 'لیف',
  concor: 'کونکور',
  bisoprolol: 'بسوپرولول',
  tenormin: 'ٹینورمن',
  atenolol: 'ایٹینولول',
  inderal: 'انڈیرال',
  propranolol: 'پروپرانولول',
  nebil: 'نیبل',
  nebivolol: 'نیبیوولول',
  norvasc: 'نورواسک',
  amlodipine: 'ایملوڈیپین',
  sofvasc: 'سوفواسک',
  eziday: 'ایزی ڈے',
  losartan: 'لوسارٹن',
  losar: 'لوسار',
  exforge: 'ایکسفورج',
  covam: 'کوویم',
  valsartan: 'والسارٹن',
  diovan: 'ڈائیووان',
  capoten: 'کیپوٹین',
  captopril: 'کیپٹوپرل',
  renitec: 'رینیٹیک',
  enalapril: 'اینالاپرل',
  lasix: 'لیسکس',
  furosemide: 'فیوروسمائیڈ',
  spiromide: 'سپائرومڈ',
  aldactone: 'الڈیکٹون',
  lipiget: 'لپی گیٹ',
  atorvastatin: 'ایٹورواسٹیٹن',
  lipitor: 'لپیٹر',
  rovista: 'رووسٹا',
  rosuvastatin: 'روسوواسٹیٹن',
  crestor: 'کریسٹر',
  glucophage: 'گلوکوفیج',
  metformin: 'میٹفورمن',
  getryl: 'گیٹریل',
  glimepiride: 'گلیمی پرائڈ',
  amaryl: 'امیرل',
  diamicron: 'ڈایامیکرون',
  gliclazide: 'گلیکلازائڈ',
  daonil: 'ڈاونل',
  januvia: 'جنوویا',
  sitagliptin: 'سیٹاگلپٹن',
  janumet: 'جنومیٹ',
  trevia: 'ٹریویا',
  galvus: 'گیلوس',
  vildagliptin: 'ولڈاگلپٹن',
  jardiance: 'جارڈینس',
  empagliflozin: 'ایمپاگلیفلوزن',
  dapagliflozin: 'ڈاپاگلیفلوزن',
  mixtard: 'مکسٹارڈ',
  humulin: 'ہیومولین',
  lantus: 'لینٹس',
  insulin: 'انسولین',
  surbex: 'سربیکس',
  neurobion: 'نیوروبیان',
  methycobal: 'میتھیکوبال',
  mecobalamin: 'میکوبالامین',
  cac: 'سی اے سی',
  calcium: 'کیلشیم',
  vitamin: 'وٹامن',
  vit: 'وٹامن',
  folic: 'فولک',
  iron: 'آئرن',
  fefol: 'فیفول',
  iberet: 'آئبریٹ',
  sangobion: 'سینگوبیان',
  sunnyd: 'سنی ڈی',
  indrop: 'انڈراپ',
  cholecalciferol: 'کولیکیلسیفیرول',
  evion: 'ایویون',
  betnovate: 'بیٹنوویٹ',
  betamethasone: 'بیٹامیتھاسون',
  clobevate: 'کلوبیویٹ',
  dermovate: 'ڈرموویٹ',
  hydrocortisone: 'ہائیڈروکورٹیسون',
  polyfax: 'پولی فیکس',
  fucidin: 'فیوسیڈین',
  fusidic: 'فیوسیڈک',
  quench: 'کوئنچ',
  silver: 'سلور',
  sulfadiazine: 'سلفاڈایازین',
  burnol: 'برنول',
  canesten: 'کینیسٹن',
  clotrimazole: 'کلوٹریمازول',
  travocort: 'ٹریووکورٹ',
  kenacomb: 'کیناکومب',
  wintogeno: 'ونٹوجینو',
  iodex: 'آئیوڈیکس',
  deep: 'ڈیپ',
  heat: 'ہیٹ',
  dettol: 'ڈیٹول',
  pyodine: 'پائیوڈین',
  povidone: 'پوویڈون',
  iodine: 'آئیوڈین',
  spirit: 'سپرٹ',
  hydrogen: 'ہائیڈروجن',
  peroxide: 'پرآکسائیڈ',
  cotton: 'کاٹن',
  surgical: 'سرجیکل',
  bandage: 'پٹی',
  crepe: 'کریپ',
  gauze: 'گاز',
  plaster: 'پلاسٹر',
  sunnyplast: 'سنی پلاسٹ',
  syringe: 'سرنج',
  drip: 'ڈرپ',
  set: 'سیٹ',
  cannula: 'کینولا',
  branula: 'برینولا',
  needle: 'سوئی',
  gloves: 'دستانے',
  mask: 'ماسک',
  thermometer: 'تھرمامیٹر',
  strip_test: 'ٹیسٹ سٹرپ',
  xanax: 'زینیکس',
  alprazolam: 'الپرازولم',
  lexotanil: 'لیکسوٹینل',
  bromazepam: 'برومازیپام',
  rivotril: 'ریووٹرل',
  clonazepam: 'کلونازیپام',
  valium: 'ویلیم',
  diazepam: 'ڈایازیپام',
  epival: 'ایپی وال',
  tegral: 'ٹیگرل',
  Kemadrin: 'کیماڈرین',
  prednisolone: 'پریڈنیسولون',
  deltamine: 'ڈیلٹامین',
  deltacortril: 'ڈیلٹاکورٹرل',
  dexamethasone: 'ڈیکسامیتھاسون',
  decadron: 'ڈیکاڈرون',
  solumedrol: 'سولومیڈرول',
  avomine: 'ایوومین',
  phenergan: 'فینرگن',
  calamine: 'کیلامائن',
  scabies: 'سکیبیز',
  lotrix: 'لوٹرکس',
  permethrin: 'پرمیتھرین',
  vermox: 'ورموکس',
  zentel: 'زینٹل',
  albendazole: 'البینڈازول',
  mebendazole: 'میبینڈازول',
};

const SINGLE_LETTER_URDU: Record<string, string> = {
  a: 'اے',
  b: 'بی',
  c: 'سی',
  d: 'ڈی',
  e: 'ای',
  f: 'ایف',
  g: 'جی',
  h: 'ایچ',
  i: 'آئی',
  j: 'جے',
  k: 'کے',
  l: 'ایل',
  m: 'ایم',
  n: 'این',
  o: 'او',
  p: 'پی',
  q: 'کیو',
  r: 'آر',
  s: 'ایس',
  t: 'ٹی',
  u: 'یو',
  v: 'وی',
  w: 'ڈبلیو',
  x: 'ایکس',
  y: 'وائی',
  z: 'زیڈ',
};

const PHARMA_SUFFIX_RULES: Array<[RegExp, string]> = [
  [/floxacin$/i, 'فلوکساسین'],
  [/mycin$/i, 'مائسین'],
  [/cillin$/i, 'سلین'],
  [/cef$/i, 'سیف'],
  [/prazole$/i, 'پرازول'],
  [/azole$/i, 'ازول'],
  [/statin$/i, 'سٹیٹن'],
  [/sartan$/i, 'سارٹن'],
  [/artan$/i, 'ارٹن'],
  [/olol$/i, 'ولول'],
  [/dipine$/i, 'ڈیپین'],
  [/pril$/i, 'پرل'],
  [/gliptin$/i, 'گلپٹن'],
  [/gliflozin$/i, 'گلیفلوزن'],
  [/profen$/i, 'پروفین'],
  [/fenac$/i, 'فینک'],
  [/cetamol$/i, 'سیٹامول'],
  [/zepam$/i, 'زیپام'],
  [/zolam$/i, 'زولم'],
  [/tidine$/i, 'ٹیڈین'],
  [/adine$/i, 'اڈین'],
  [/amine$/i, 'امین'],
  [/asone$/i, 'اسون'],
  [/olone$/i, 'ولون'],
  [/caine$/i, 'کین'],
  [/cycline$/i, 'سائیکلین'],
  [/vir$/i, 'ور'],
  [/mab$/i, 'میب'],
  [/nib$/i, 'نب'],
  [/lukast$/i, 'لوکاسٹ'],
  [/setron$/i, 'سیٹرون'],
  [/pride$/i, 'پرائڈ'],
  [/zide$/i, 'زائڈ'],
  [/mide$/i, 'مائیڈ'],
  [/formin$/i, 'فورمن'],
  [/phylline$/i, 'فائلین'],
  [/butamol$/i, 'بیوٹامول'],
  [/cort$/i, 'کورٹ'],
  [/derm$/i, 'ڈرم'],
  [/gesic$/i, 'جیسک'],
  [/spas$/i, 'سپاس'],
  [/zyme$/i, 'زائم'],
  [/plex$/i, 'پلیکس'],
  [/vite$/i, 'وائٹ'],
  [/vit$/i, 'وٹ'],
  [/cal$/i, 'کیل'],
  [/fer$/i, 'فر'],
  [/fol$/i, 'فول'],
  [/bion$/i, 'بیان'],
  [/cobal$/i, 'کوبال'],
  [/get$/i, 'گیٹ'],
  [/max$/i, 'میکس'],
  [/flex$/i, 'فلیکس'],
  [/fast$/i, 'فاسٹ'],
  [/care$/i, 'کیئر'],
  [/mol$/i, 'مول'],
  [/dol$/i, 'ڈول'],
  [/pol$/i, 'پول'],
  [/fen$/i, 'فن'],
  [/cin$/i, 'سن'],
  [/xin$/i, 'کسن'],
  [/lin$/i, 'لین'],
  [/tin$/i, 'ٹن'],
  [/min$/i, 'من'],
  [/rin$/i, 'رن'],
  [/zine$/i, 'زین'],
  [/nine$/i, 'نین'],
  [/dine$/i, 'ڈین'],
  [/line$/i, 'لین'],
  [/tion$/i, 'شن'],
  [/sion$/i, 'ژن'],
];

/**
 * Phonetic English-to-Urdu script converter for arbitrary English words/brands
 */
function transliterateWordToUrdu(rawWord: string): string {
  const clean = rawWord.trim();
  if (!clean) return '';

  // Keep pure numbers or symbols as-is
  if (/^[\d.,/%+-]+$/.test(clean)) {
    return clean;
  }

  // already contains Urdu/Arabic characters
  if (/[\u0600-\u06FF]/.test(clean)) {
    return clean;
  }

  const lower = clean.toLowerCase();

  // Exact dictionary match
  if (EXACT_WORD_DICTIONARY[lower]) {
    return EXACT_WORD_DICTIONARY[lower];
  }

  // Single letter (e.g., Surbex-Z -> زیڈ, Betnovate-N -> این)
  if (lower.length === 1 && SINGLE_LETTER_URDU[lower]) {
    return SINGLE_LETTER_URDU[lower];
  }

  // Check if it's a short all-caps acronym (2-3 letters like DS, SR, IV, ORS)
  if (/^[A-Z]{2,3}$/.test(clean) && !/^(TAB|CAP|SYP|SYR|INJ|INF|DRP|CRM|GEL|SOL|SAC|BOT|AMP|BOX)$/i.test(clean)) {
    return clean
      .toLowerCase()
      .split('')
      .map((ch) => SINGLE_LETTER_URDU[ch] || ch)
      .join(' ');
  }

  // Check pharmaceutical suffixes first for natural Urdu compounding
  for (const [suffixRegex, urduSuffix] of PHARMA_SUFFIX_RULES) {
    const match = lower.match(suffixRegex);
    if (match && match.index !== undefined && match.index >= 2) {
      const prefix = lower.slice(0, match.index);
      const prefixUrdu = EXACT_WORD_DICTIONARY[prefix] || transliteratePhoneticCore(prefix);
      return `${prefixUrdu}${urduSuffix}`;
    }
  }

  return transliteratePhoneticCore(lower);
}

function transliteratePhoneticCore(word: string): string {
  let w = word.toLowerCase().trim();
  if (!w) return '';

  if (EXACT_WORD_DICTIONARY[w]) {
    return EXACT_WORD_DICTIONARY[w];
  }

  // Collapse duplicate consonants (except 'll', 'ss', 'ee', 'oo')
  w = w.replace(/([bcdfghjkmnpqrtvwxz])\1+/g, '$1');

  let out = '';
  let i = 0;
  const len = w.length;

  while (i < len) {
    const rem = w.slice(i);
    const isStart = i === 0;
    const isEnd = i === len - 1;

    // Multi-character clusters
    if (rem.startsWith('tion') || rem.startsWith('sion')) {
      out += 'شن';
      i += 4;
      continue;
    }
    if (rem.startsWith('ture')) {
      out += 'چر';
      i += 4;
      continue;
    }
    if (rem.startsWith('ph')) {
      out += 'ف';
      i += 2;
      continue;
    }
    if (rem.startsWith('sh')) {
      out += 'ش';
      i += 2;
      continue;
    }
    if (rem.startsWith('ch')) {
      out += 'چ';
      i += 2;
      continue;
    }
    if (rem.startsWith('th')) {
      out += 'تھ';
      i += 2;
      continue;
    }
    if (rem.startsWith('kh')) {
      out += 'کھ';
      i += 2;
      continue;
    }
    if (rem.startsWith('gh')) {
      out += 'غ';
      i += 2;
      continue;
    }
    if (rem.startsWith('ck')) {
      out += 'ک';
      i += 2;
      continue;
    }
    if (rem.startsWith('qu')) {
      out += 'کو';
      i += 2;
      continue;
    }
    if (rem.startsWith('ee') || rem.startsWith('ea') || rem.startsWith('ie')) {
      out += isStart ? 'ای' : 'ی';
      i += 2;
      continue;
    }
    if (rem.startsWith('oo') || rem.startsWith('ou')) {
      out += isStart ? 'او' : 'و';
      i += 2;
      continue;
    }
    if (rem.startsWith('ai') || rem.startsWith('ay') || rem.startsWith('ei')) {
      out += isStart ? 'اے' : 'ے';
      i += 2;
      continue;
    }
    if (rem.startsWith('au') || rem.startsWith('aw')) {
      out += isStart ? 'آ' : 'و';
      i += 2;
      continue;
    }
    if (rem.startsWith('ll')) {
      out += 'ل';
      i += 2;
      continue;
    }
    if (rem.startsWith('ss')) {
      out += 'س';
      i += 2;
      continue;
    }

    const ch = w[i];
    const nextCh = i + 1 < len ? w[i + 1] : '';

    switch (ch) {
      case 'a':
        out += isStart ? 'ا' : 'ا';
        break;
      case 'b':
        out += 'ب';
        break;
      case 'c':
        out += nextCh === 'e' || nextCh === 'i' || nextCh === 'y' ? 'س' : 'ک';
        break;
      case 'd':
        out += 'ڈ';
        break;
      case 'e':
        if (isStart) {
          out += 'ای';
        } else if (!isEnd) {
          out += 'ی';
        }
        break;
      case 'f':
        out += 'ف';
        break;
      case 'g':
        out += 'گ';
        break;
      case 'h':
        out += 'ہ';
        break;
      case 'i':
        out += isStart ? 'ا' : 'ی';
        break;
      case 'j':
        out += 'ج';
        break;
      case 'k':
        out += 'ک';
        break;
      case 'l':
        out += 'ل';
        break;
      case 'm':
        out += 'م';
        break;
      case 'n':
        out += 'ن';
        break;
      case 'o':
        out += isStart ? 'او' : 'و';
        break;
      case 'p':
        out += 'پ';
        break;
      case 'q':
        out += 'ق';
        break;
      case 'r':
        out += 'ر';
        break;
      case 's':
        out += 'س';
        break;
      case 't':
        out += 'ٹ';
        break;
      case 'u':
        out += isStart ? 'ا' : 'و';
        break;
      case 'v':
      case 'w':
        out += 'و';
        break;
      case 'x':
        out += isStart ? 'ز' : 'کس';
        break;
      case 'y':
        out += isStart ? 'ی' : 'ی';
        break;
      case 'z':
        out += 'ز';
        break;
      default:
        out += ch;
        break;
    }
    i++;
  }

  return out;
}

/**
 * Converts a full English item name (e.g., "Panadol Extra 500mg Tablet 10x10")
 * into well-formatted Urdu script ("پیناڈول ایکسٹرا 500 ملی گرام ٹیبلٹ 10x10").
 */
export function convertEnglishItemNameToUrdu(englishName: string): string {
  const clean = String(englishName || '').trim();
  if (!clean) return '';

  // Tokenize preserving spaces, parentheses, slashes, and hyphens
  // Expand attached units like "500mg" -> "500 mg", "120ml" -> "120 ml", "1gm" -> "1 gm"
  const normalized = clean.replace(
    /(\d+(?:\.\d+)?)\s*(mg|mcg|ug|gm|gms|g|kg|ml|ltr|l|iu|cc)\b/gi,
    '$1 $2'
  );

  const tokens = normalized.split(/(\s+|[-/(),+]+)/);

  const translatedTokens = tokens.map((tok) => {
    if (!tok) return '';
    if (/^\s+$/.test(tok)) return ' ';
    if (/^[-/(),+]+$/.test(tok)) {
      return tok === '-' ? ' ' : tok;
    }
    // Preserve packing patterns like 10x10, 3x10, 1x14
    if (/^\d+\s*[xX*×]\s*\d+$/.test(tok)) {
      return tok;
    }
    return transliterateWordToUrdu(tok);
  });

  return translatedTokens
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}
