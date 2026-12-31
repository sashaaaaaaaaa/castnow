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
  var title = String((track && (track.title || track.name)) || '').trim();
  var name = String((track && track.name) || '').trim();
  var hay = (title + ' ' + name).toLowerCase();
  return {
    lang: String((track && track.language) || '').trim().toLowerCase(),
    name: name,
    title: title,
    hay: hay,
    isDefault: !!(track && track.isDefault),
    isForced: !!(track && track.isForced),
    isHearingImpaired: !!(track && track.isHearingImpaired),
    isSDH: !!(track && (track.isHearingImpaired || /\b(sdh|cc|closed captions?|hearing[ _-]?impaired|hard[ _-]?of[ _-]?hearing)\b/i.test(hay)))
  };
};

var langMatchesAlias = function(trackLang, matcher) {
  if (!trackLang || trackLang === 'und') return false;
  if (trackLang === matcher.lower) return true;
  var trackCanon = canonicalLang(trackLang);
  if (matcher.canon && trackCanon && trackCanon === matcher.canon) return true;
  return matcher.aliases.indexOf(trackLang) !== -1;
};

var tokenWantsForced = function(matcher) {
  return /\b(forced|signs?|songs?)\b/i.test(matcher.raw || '');
};
var tokenWantsSDH = function(matcher) {
  return /\b(sdh|cc|closed captions?|hearing[ _-]?impaired|hi)\b/i.test(matcher.raw || '');
};
var isAttrToken = function(matcher) {
  return matcher && matcher.type === 'lang' && !aliasLookup[matcher.lower] && (tokenWantsForced(matcher) || tokenWantsSDH(matcher));
};

var textMatches = function(t, matcher) {
  if (!matcher || !matcher.titleRegex) return false;
  return (t.name && matcher.titleRegex.test(t.name)) || (t.title && matcher.titleRegex.test(t.title)) || (t.hay && matcher.titleRegex.test(t.hay));
};

var trackMatchesToken = function(t, matcher) {
  if (!matcher) return false;
  if (matcher.type === 'regex') {
    return (t.name && matcher.regex.test(t.name)) || (t.title && matcher.regex.test(t.title)) || (t.lang && matcher.regex.test(t.lang)) || (t.hay && matcher.regex.test(t.hay));
  }
  if (matcher.type !== 'lang') return false;
  if (aliasLookup[matcher.lower] || LANG_ALIASES[matcher.canon]) {
    if (langMatchesAlias(t.lang, matcher)) return true;
  }
  // Attribute/plain-word fallback (SDH, forced, commentary etc.)
  return textMatches(t, matcher);
};

var scoreMatch = function(t, langMatcher, attrMatcher) {
  var score = 0;
  if (langMatcher) score += 100;
  if (attrMatcher) {
    score += 20;
    if (tokenWantsForced(attrMatcher)) score += t.isForced ? 10 : -10;
    if (tokenWantsSDH(attrMatcher)) score += t.isSDH ? 10 : -10;
  } else if (langMatcher) {
    // For plain language preference (e.g. "eng"), prefer normal subs over SDH/forced.
    var titledSdh = /\b(sdh|cc|closed captions?|hearing[ _-]?impaired|hard[ _-]?of[ _-]?hearing)\b/i.test(t.title || t.name || '');
    if (!titledSdh) score += 8;
    if (!t.isForced) score += 4;
    if (!t.isHearingImpaired) score += 2;
    if (!t.isSDH) score += 1;
  }
  if (t.isDefault) score += 1;
  return score;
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

  for (var m = 0; m < matchers.length; m++) {
    var matcher = matchers[m];

    // Explicit numeric selector.
    if (matcher.type === 'index') {
      if (matcher.index >= 0 && matcher.index < tracks.length) return matcher.index;
      continue;
    }

    // Explicit regex: match in user priority order.
    if (matcher.type === 'regex') {
      for (var r = 0; r < normalized.length; r++) {
        if (trackMatchesToken(normalized[r], matcher)) return r;
      }
      continue;
    }


    // Language token: prefer normal language match (non-SDH/non-forced) before SDH variants.
    if (matcher.type === 'lang' && (aliasLookup[matcher.lower] || LANG_ALIASES[matcher.canon])) {
      var bestLang = -1;
      var bestLangScore = -Infinity;
      for (var j = 0; j < normalized.length; j++) {
        var tt = normalized[j];
        if (!langMatchesAlias(tt.lang, matcher)) continue;
        var sc2 = scoreMatch(tt, matcher, null);
        if (sc2 > bestLangScore) { bestLangScore = sc2; bestLang = j; }
      }
      if (bestLang !== -1) return bestLang;
      continue;
    }

    // Attribute / plain-word token (e.g. "SDH", "forced", "commentary").
    for (var k = 0; k < normalized.length; k++) {
      if (trackMatchesToken(normalized[k], matcher)) return k;
    }
  }

  return -1;
};
