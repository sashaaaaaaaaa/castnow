// Match preferred audio/subtitle tracks by language tag, alias, title, regex, or index.
var LANG_ALIASES = {
  en: ['en', 'eng', 'english'],
  ja: ['ja', 'jpn', 'jap', 'japanese'],
  de: ['de', 'deu', 'ger', 'german'],
  fr: ['fr', 'fra', 'fre', 'french'],
  es: ['es', 'spa', 'spanish'],
  it: ['it', 'ita', 'italian'],
  pt: ['pt', 'por', 'portuguese'],
  ru: ['ru', 'rus', 'russian'],
  zh: ['zh', 'zho', 'chi', 'chinese', 'cmn', 'yue', 'cantonese', 'mandarin'],
  ko: ['ko', 'kor', 'korean'],
  nl: ['nl', 'nld', 'dut', 'dutch'],
  sv: ['sv', 'swe', 'swedish'],
  no: ['no', 'nor', 'nob', 'nno', 'norwegian', 'bokmal', 'nynorsk', 'nb', 'nn'],
  da: ['da', 'dan', 'danish'],
  fi: ['fi', 'fin', 'finnish'],
  pl: ['pl', 'pol', 'polish'],
  cs: ['cs', 'ces', 'cze', 'czech'],
  hu: ['hu', 'hun', 'hungarian'],
  ro: ['ro', 'ron', 'rum', 'romanian'],
  el: ['el', 'ell', 'gre', 'greek'],
  tr: ['tr', 'tur', 'turkish'],
  ar: ['ar', 'ara', 'arabic'],
  he: ['he', 'heb', 'hebrew'],
  hi: ['hi', 'hin', 'hindi'],
  th: ['th', 'tha', 'thai'],
  uk: ['uk', 'ukr', 'ukrainian'],
  vi: ['vi', 'vie', 'vietnamese'],
  id: ['id', 'ind', 'indonesian'],
  ms: ['ms', 'msa', 'may', 'malay'],
  fa: ['fa', 'fas', 'per', 'persian', 'farsi'],
  bg: ['bg', 'bul', 'bulgarian'],
  hr: ['hr', 'hrv', 'croatian'],
  sr: ['sr', 'srp', 'serbian'],
  sk: ['sk', 'slk', 'slo', 'slovak'],
  sl: ['sl', 'slv', 'slovenian'],
  et: ['et', 'est', 'estonian'],
  lv: ['lv', 'lav', 'latvian'],
  lt: ['lt', 'lit', 'lithuanian'],
  ta: ['ta', 'tam', 'tamil'],
  te: ['te', 'tel', 'telugu'],
  ml: ['ml', 'mal', 'malayalam'],
  bn: ['bn', 'ben', 'bengali'],
  pa: ['pa', 'pan', 'punjabi'],
  mr: ['mr', 'mar', 'marathi'],
  ur: ['ur', 'urd', 'urdu']
};

var aliasLookup = {};
Object.keys(LANG_ALIASES).forEach(function(canonical) {
  LANG_ALIASES[canonical].forEach(function(alias) {
    aliasLookup[String(alias).toLowerCase()] = canonical;
  });
});

var canonicalLang = function(value) {
  var v = String(value || '').trim().toLowerCase();
  if (!v) return '';
  if (aliasLookup[v]) return aliasLookup[v];
  // Handle region/script variants like pt-br, en_us, zh-Hans.
  var base = v.split(/[-_]/)[0];
  if (base && aliasLookup[base]) return aliasLookup[base];
  return v;
};

var splitTokens = function(option) {
  if (option === undefined || option === null || option === false) return [];
  var values = Array.isArray(option) ? option.slice() : [option];
  var tokens = [];
  values.forEach(function(value) {
    if (value === undefined || value === null || value === false) return;
    var s = String(value).trim();
    if (!s) return;
    // Split by commas. For non-regex pieces, also split by whitespace for
    // backward compat ("en ja" works), but keep /.../ regex tokens intact.
    s.split(',').forEach(function(part) {
      var p = part.trim();
      if (!p) return;
      if (/^\/[\s\S]*\/[a-z]*$/i.test(p)) {
        tokens.push(p);
        return;
      }
      p.split(/\s+/).forEach(function(sub) {
        sub = sub.trim();
        if (sub) tokens.push(sub);
      });
    });
  });
  return tokens;
};

var tokenIsRegexLike = function(token) {
  return /[.*+?^$[\](){}|\\]/.test(token);
};

var compileMatcher = function(token) {
  var raw = String(token || '').trim();
  if (!raw) return null;
  var lower = raw.toLowerCase();

  // Numeric selector: 1-based track index, also "#2" or "track:2".
  var n = raw.match(/^(?:#|track:)?(\d+)$/i);
  if (n) {
    var index = parseInt(n[1], 10) - 1;
    return { type: 'index', index: index, raw: raw };
  }

  var m = raw.match(/^\/([\s\S]*)\/([a-z]*)$/i);
  if (m) {
    try { return { type: 'regex', regex: new RegExp(m[1], m[2] || 'i'), raw: raw }; } catch (e) { return null; }
  }

  var canon = canonicalLang(lower);
  var aliasGroup = LANG_ALIASES[canon] ? LANG_ALIASES[canon].slice() : [lower];
  // Ensure the literal token itself is considered.
  if (aliasGroup.indexOf(lower) === -1) aliasGroup.push(lower);

  var titleRegex = null;
  if (tokenIsRegexLike(raw)) {
    // SMPlayer-style regex/expr matching: treat the token as a regex against title/name.
    try { titleRegex = new RegExp(raw, 'i'); } catch (e) { titleRegex = null; }
  } else {
    // Plain words fall back to a safe whole-word match against title/name.
    try { titleRegex = new RegExp('\\b' + raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i'); } catch (e) { titleRegex = null; }
  }

  return {
    type: 'lang',
    raw: raw,
    lower: lower,
    canon: canon,
    aliases: aliasGroup,
    titleRegex: titleRegex
  };
};

var normalizeTrack = function(track) {
  return {
    lang: String((track && track.language) || '').trim().toLowerCase(),
    name: String((track && track.name) || '').trim(),
    title: String((track && (track.title || track.name)) || '').trim()
  };
};

var langMatchesAlias = function(trackLang, matcher) {
  if (!trackLang || trackLang === 'und') return false;
  if (trackLang === matcher.lower) return true;
  var trackCanon = canonicalLang(trackLang);
  if (matcher.canon && trackCanon && trackCanon === matcher.canon) return true;
  return matcher.aliases.indexOf(trackLang) !== -1;
};

exports.findPreferredIndex = function(tracks, options) {
  options = options || {};
  var tokens = [];
  splitTokens(options.language).forEach(function(t) { tokens.push(t); });
  splitTokens(options.track).forEach(function(t) { tokens.push(t); });
  if (!tokens.length) return -1;

  var matchers = tokens.map(compileMatcher).filter(Boolean);
  if (!matchers.length) return -1;

  var normalized = (tracks || []).map(normalizeTrack);

  // Evaluate in user priority order. For language words, prefer tag/alias match
  // before title fallback for that same token.
  for (var m = 0; m < matchers.length; m++) {
    var matcher = matchers[m];

    // Explicit numeric selector.
    if (matcher.type === 'index') {
      if (matcher.index >= 0 && matcher.index < tracks.length) return matcher.index;
      continue;
    }

    // Explicit regex: matches title/name (and language tag).
    if (matcher.type === 'regex') {
      for (var r = 0; r < normalized.length; r++) {
        var rt = normalized[r];
        if ((rt.name && matcher.regex.test(rt.name)) || (rt.title && matcher.regex.test(rt.title)) || (rt.lang && matcher.regex.test(rt.lang))) {
          return r;
        }
      }
      continue;
    }

    // Language token: tag/alias match first.
    for (var i = 0; i < normalized.length; i++) {
      if (langMatchesAlias(normalized[i].lang, matcher)) return i;
    }
    // Then title/name fallback.
    if (matcher.titleRegex) {
      for (var j = 0; j < normalized.length; j++) {
        var t = normalized[j];
        if ((t.name && matcher.titleRegex.test(t.name)) || (t.title && matcher.titleRegex.test(t.title))) return j;
      }
    }
  }

  return -1;
};
