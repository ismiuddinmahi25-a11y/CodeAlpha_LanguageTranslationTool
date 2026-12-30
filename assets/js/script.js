(function () {
  'use strict';

  const CONFIG = Object.freeze({
    maxChars: 50000,
    apiEndpoint: 'https://api.mymemory.translated.net/get',
    contactEmail: '',
    maxApiBytes: 500,
    maxChunkBytes: 450,
    maxConcurrentRequests: 3,
    maxRetries: 2,
    retryBaseDelayMs: 1000,
    maxConsecutiveFailures: 3,
    maxCacheEntries: 2000,
    requestTimeoutMs: 15000,
    copiedResetMs: 2000,
    dominantScriptRatio: 0.8,
    desktopMediaQuery: '(min-width: 769px)'
  });

  const LANGUAGES = Object.freeze({
    en: { name: 'English', api: 'en' },
    es: { name: 'Spanish', api: 'es' },
    fr: { name: 'French', api: 'fr' },
    de: { name: 'German', api: 'de' },
    it: { name: 'Italian', api: 'it' },
    pt: { name: 'Portuguese', api: 'pt' },
    nl: { name: 'Dutch', api: 'nl' },
    ru: { name: 'Russian', api: 'ru' },
    ar: { name: 'Arabic', api: 'ar', rtl: true },
    hi: { name: 'Hindi', api: 'hi' },
    bn: { name: 'Bengali', api: 'bn' },
    zh: { name: 'Chinese (Simplified)', api: 'zh-CN', noSpace: true },
    ja: { name: 'Japanese', api: 'ja', noSpace: true },
    ko: { name: 'Korean', api: 'ko' },
    tr: { name: 'Turkish', api: 'tr' },
    ur: { name: 'Urdu', api: 'ur', rtl: true }
  });

  const API_LANGUAGE_CODE = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;

  const ERROR_MESSAGES = Object.freeze({
    network: "Couldn't reach the translation service. Check your internet connection and try again.",
    timeout: 'The translation service took too long to respond. Please try again.',
    server: 'The translation service is temporarily unavailable. Please try again shortly.',
    quota: 'The free translation quota has been reached for now. Please try again later.',
    sameLanguage: 'The source and target languages are the same. Please choose different languages.',
    invalidPair: "This language pair isn't supported by the translation service.",
    service: 'The translation service returned an error. Please try again in a moment.',
    wordTooLong:
      'The text contains a word or unbroken string that is too long to translate reliably. Please add spaces or shorten it.',
    undetected: "Couldn't reliably detect the language of this text. Please choose the source language manually.",
    swapUndetected:
      "Auto Detect can't be swapped because the text's language isn't known yet. Enter more text or choose a source language.",
    swapSame: 'The text is already in the target language, so there is nothing to swap.',
    emptyInput: 'Enter some text to translate.',
    copyFailed: "Couldn't copy to the clipboard. Please select the translation and copy it manually.",
    startup: 'LingoBridge could not start correctly. Please reload the page.'
  });

  // Temporary failures are retried; fatal ones stop the whole queue.
  const RETRYABLE_ERRORS = new Set(['network', 'timeout', 'server']);
  const FATAL_ERRORS = new Set(['quota', 'sameLanguage', 'invalidPair']);

  const textEncoder = new TextEncoder();
  const HAS_SEGMENTER = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function';
  const sentenceSegmenter = HAS_SEGMENTER ? new Intl.Segmenter(undefined, { granularity: 'sentence' }) : null;
  const wordSegmenter = HAS_SEGMENTER ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null;

  // Successful chunks, kept in memory so they are not requested again.
  const translationCache = new Map();

  function byteLength(value) {
    return textEncoder.encode(value).length;
  }

  function normalizeText(value) {
    return value.replace(/\r\n?/g, '\n');
  }

  function isBlank(value) {
    return value.trim() === '';
  }

  function formatNumber(value) {
    return value.toLocaleString('en-US');
  }

  function toApiCode(code) {
    const language = LANGUAGES[code];
    return language ? language.api : code;
  }

  function tooLongMessage() {
    return 'Text is too long. The limit is ' + formatNumber(CONFIG.maxChars) + ' characters.';
  }

  function setVisible(element, visible) {
    if (!element) return;
    element.toggleAttribute('hidden', !visible);
    element.style.display = visible ? '' : 'none';
  }

  const NAMED_ENTITIES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' });

  function decodeHtmlEntities(value) {
    if (value.indexOf('&') === -1) return value;
    return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (match, entity) {
      if (entity.charAt(0) === '#') {
        const isHex = entity.charAt(1).toLowerCase() === 'x';
        const codePoint = parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
        if (codePoint > 0 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)) {
          return String.fromCodePoint(codePoint);
        }
        return match;
      }
      const named = NAMED_ENTITIES[entity.toLowerCase()];
      return named === undefined ? match : named;
    });
  }

  class TranslationError extends Error {
    constructor(code) {
      super(code);
      this.name = 'TranslationError';
      this.code = code;
    }
  }

  const SCRIPT_PATTERNS = Object.freeze({
    latin: /\p{Script=Latin}/gu,
    cyrillic: /\p{Script=Cyrillic}/gu,
    arabic: /\p{Script=Arabic}/gu,
    devanagari: /\p{Script=Devanagari}/gu,
    bengali: /\p{Script=Bengali}/gu,
    hangul: /\p{Script=Hangul}/gu,
    kana: /[\p{Script=Hiragana}\p{Script=Katakana}\u30FC]/gu,
    han: /\p{Script=Han}/gu,
    letters: /\p{L}/gu
  });

  function countMatches(text, pattern) {
    const matches = text.match(pattern);
    return matches ? matches.length : 0;
  }

  function wordSet(list) {
    return new Set(
      list
        .split(' ')
        .filter(Boolean)
        .map(function (word) {
          return word.normalize('NFC');
        })
    );
  }

  function wordsOf(text) {
    return text.normalize('NFC').split(/[^\p{L}\p{M}]+/u).filter(Boolean);
  }

  function countIn(tokens, set) {
    return tokens.reduce(function (total, token) {
      return total + (set.has(token) ? 1 : 0);
    }, 0);
  }

  function leadsClearly(best, second, minScore, margin, ratio) {
    return best >= minScore && best >= second + margin && best >= second * ratio;
  }

  const LATIN_WORDS = Object.freeze({
    en: 'the and is are was were be been to of that it for with on at by this from you your he she we they have has had not but what which who will would can could do does did my our their there hello hi thanks thank please how where when why about just if or yes good morning love hey very more some than then them these those into only also here'.split(' '),
    es: 'el la los las un una unos unas y es son está están estoy estamos que de del en por para con sin pero como muy más esto eso esta ese yo tú usted nosotros ellos ella ellas mi tu su sus me te se lo le les ya sí hola gracias buenos días buenas noches favor qué cómo dónde cuándo porque también hay fue ser tengo tiene tienen puedo quiero bien'.split(' '),
    fr: 'le la les un une des du de et est sont suis es nous vous ils elles je tu il elle on ce cet cette ces mon ma mes ton ta ses son sa notre votre leur que qui quoi dans pour avec sans mais ou où donc car ne pas plus très bien bonjour salut merci bonsoir oui non aussi comment pourquoi quand avoir être fait faire peut veux ai avons avez ont'.split(' '),
    de: 'der die das und ist sind war waren ein eine einen einem einer eines nicht ich du er sie es wir ihr mit von zu zum zur für auf aus bei nach über unter auch aber oder wenn wie was wo wer warum noch schon sehr hallo danke bitte guten morgen tag abend ja nein dass den dem des im am haben hat habe bin bist wird werden kann können muss will wollen'.split(' '),
    it: 'il lo la le gli un uno una è sono sei siamo siete non che di del della dei delle da con su per tra fra ma se come cosa dove quando perché anche più molto ciao grazie prego buongiorno buonasera sì mi ti ci vi si io lui lei noi voi loro mio mia tuo tua suo sua questo questa quello quella ho hai ha abbiamo hanno essere avere fare può voglio'.split(' '),
    pt: 'o os as um uma uns umas é são está estão estou somos não nem que de do da dos das em no na nos nas por para com sem mas ou se como muito mais isso isto esta esse eu tu você nós eles elas ela ele meu minha seu sua me te lhe já sim olá obrigado obrigada bom dia boa noite tarde favor também tem têm foi ser ter fazer posso quero'.split(' '),
    nl: 'de het een en is zijn was waren ben bent niet geen ik jij je u hij zij ze wij we jullie met van voor op aan bij naar over onder ook maar of als hoe wat waar wie waarom nog al zeer heel hallo dank dankjewel bedankt alstublieft goedemorgen goedendag ja nee dat dit die deze dan nu hebben heeft had kan kunnen moet wil willen worden wordt'.split(' '),
    tr: 've bir bu şu o ben sen biz siz onlar için ile de da ki mi mı mu mü ne nasıl neden nerede kim ama veya çok daha var yok evet hayır merhaba teşekkürler teşekkür lütfen günaydın iyi gibi kadar olarak olan değil benim senin bizim sizin'.split(' ')
  });

  const LATIN_MARKERS = Object.freeze({
    es: /[ñÑ¿¡]/gu,
    pt: /[ãõÃÕ]/gu,
    de: /[ßẞ]/gu,
    fr: /[œŒîÎûÛ]/gu,
    tr: /[ğĞışŞİ]/gu
  });

  const LATIN_WORD_OWNERS = (function () {
    const owners = new Map();
    Object.keys(LATIN_WORDS).forEach(function (code) {
      new Set(LATIN_WORDS[code]).forEach(function (word) {
        const normalized = word.normalize('NFC');
        if (!owners.has(normalized)) owners.set(normalized, []);
        owners.get(normalized).push(code);
      });
    });
    return owners;
  })();

  function latinTokens(text) {
    return text
      .normalize('NFC')
      .toLowerCase()
      .split(/[^\p{L}\p{M}]+/u)
      .filter(function (token) {
        return token.length > 1;
      });
  }

  function detectLatinLanguage(text) {
    const tokens = latinTokens(text);
    if (tokens.length === 0) return null;

    const codes = Object.keys(LATIN_WORDS);
    const scores = {};
    const exclusive = {};
    codes.forEach(function (code) {
      scores[code] = 0;
      exclusive[code] = 0;
    });

    tokens.forEach(function (token) {
      const owners = LATIN_WORD_OWNERS.get(token);
      if (!owners) return;
      owners.forEach(function (code) {
        scores[code] += 1;
      });
      if (owners.length === 1) exclusive[owners[0]] += 1;
    });

    codes.forEach(function (code) {
      const marker = LATIN_MARKERS[code];
      if (!marker) return;
      const found = new Set(text.match(marker) || []);
      scores[code] += found.size * 2;
      exclusive[code] += found.size;
    });

    const ranked = codes.slice().sort(function (a, b) {
      return scores[b] - scores[a];
    });
    const winner = ranked[0];
    const best = scores[winner];
    const second = scores[ranked[1]];

    if (best < 1 || exclusive[winner] < 1) return null;
    if (!(best >= second + 1 && best >= second * 1.5)) return null;

    if (best >= 2) {
      if (tokens.length >= 6 && best / tokens.length < 0.15) return null;
      return winner;
    }

    return tokens.length <= 3 && second === 0 ? winner : null;
  }

  const NON_RUSSIAN_CYRILLIC_LETTERS = /[іїєґўјљњћџђѓќѕ]/u;
  const RUSSIAN_LETTERS = /[ыэё]/u;
  const RUSSIAN_WORDS = wordSet(
    'это что его её ее они был была было были мне меня тебя тебе привет спасибо пожалуйста здравствуйте для или есть нет когда где почему очень тоже только если чтобы потому можно нужно сегодня завтра хорошо сейчас здесь ещё еще мой моя мои наш ваш ты вы мы всё какой который этот будет может дела'
  );
  const UKRAINIAN_WORDS = wordSet('що це як він вона вони але дуже привіт дякую будь ласка тому також тільки коли чому немає мене є ми ви');
  const BULGARIAN_WORDS = wordSet('съм със това какво много ще също само когато защо благодаря здравей няма аз ние те тя то има бъде мога искам');
  const SERBO_MACEDONIAN_WORDS = wordSet('није јас што дека тоа ова како јесте је');

  function detectCyrillicLanguage(text) {
    const lower = text.toLowerCase();
    if (NON_RUSSIAN_CYRILLIC_LETTERS.test(lower)) return null;

    const tokens = wordsOf(lower);
    const russian = countIn(tokens, RUSSIAN_WORDS) + (RUSSIAN_LETTERS.test(lower) ? 2 : 0);
    const others = Math.max(
      countIn(tokens, UKRAINIAN_WORDS),
      countIn(tokens, BULGARIAN_WORDS),
      countIn(tokens, SERBO_MACEDONIAN_WORDS)
    );
    return leadsClearly(russian, others, 2, 2, 2) ? 'ru' : null;
  }

  const HINDI_WORDS = wordSet('है हैं नहीं और में यह वह था थी थे मैं क्या लिए कैसे रहा रही रहे मेरा मेरी कुछ बहुत अच्छा आपका आपकी हम तुम हूँ हूं');
  const MARATHI_WORDS = wordSet('आहे आहेत आणि मी तुम्ही काय नाही होते मला तुला आम्ही खूप मध्ये साठी पण किंवा आपण झाले');
  const NEPALI_WORDS = wordSet('छ छन् छैन होइन र तपाईं तपाईंको हामी मलाई लागि पनि हुन् नेपाल तिमी केही धेरै');
  const MARATHI_LETTER = /ळ/u;

  function detectDevanagariLanguage(text) {
    const tokens = wordsOf(text);
    const hindi = countIn(tokens, HINDI_WORDS);
    const marathi = countIn(tokens, MARATHI_WORDS) + (MARATHI_LETTER.test(text) ? 3 : 0);
    const nepali = countIn(tokens, NEPALI_WORDS);

    return leadsClearly(hindi, Math.max(marathi, nepali), 2, 2, 2) ? 'hi' : null;
  }

  const OTHER_ARABIC_SCRIPT_LETTERS = new RegExp(
    '[' +
      '\u067A\u067B\u067C\u067D\u0680\u0681\u0683\u0684\u0685\u0689\u0693\u0695\u0696\u0699\u069A' +
      '\u06A4\u06AA\u06AD\u06B3\u06B5\u06BC\u06C6\u06C7\u06C8\u06CB\u06CD\u06CE\u06D0\u06D5' +
      '\u068C\u068F' +
      ']',
    'u'
  );
  const URDU_ONLY_LETTERS = /[\u0679\u0688\u0691\u06BA\u06D2\u06D3\u06C1]/gu;
  const ARABIC_ONLY_LETTERS = /[\u0643\u064A\u0649\u0629]/gu;
  const PERSIAN_URDU_LETTERS = /[\u067E\u0686\u0698\u06AF\u06A9\u06CC]/gu;
  const DIACRITICS = /[\u064B-\u065F\u0670\u0640]/g;

  const URDU_WORDS = wordSet('ہے ہیں کے کی کا کو سے میں اور نہیں یہ وہ تھا تھی ہوں پر اس شکریہ اپنے کیا آپ ہم ہمارا');
  const ARABIC_WORDS = wordSet('في على إلى الى أن هذا هذه ذلك التي الذي مع عن كان كانت لا هو هي نحن أنا انا أنت انت هل كيف لماذا أين شكرا مرحبا السلام عليكم أهلا');
  const PERSIAN_WORDS = wordSet('است که این را برای نیست می های دارد بود باشد');

  function detectArabicScriptLanguage(rawText) {
    const text = rawText.normalize('NFC').replace(DIACRITICS, '');
    if (OTHER_ARABIC_SCRIPT_LETTERS.test(text)) return null;

    const tokens = wordsOf(text);
    const urduLetters = countMatches(text, URDU_ONLY_LETTERS);
    const arabicLetters = countMatches(text, ARABIC_ONLY_LETTERS);
    const persianUrduLetters = countMatches(text, PERSIAN_URDU_LETTERS);
    const urduWords = countIn(tokens, URDU_WORDS);
    const persianWords = countIn(tokens, PERSIAN_WORDS);
    const arabicWords = countIn(tokens, ARABIC_WORDS);
    const definitePrefixed = tokens.filter(function (token) {
      return token.length > 3 && token.indexOf('\u0627\u0644') === 0;
    }).length;

    if (urduLetters > 0) {
      return urduWords > 0 && persianWords === 0 && arabicLetters === 0 ? 'ur' : null;
    }

    if (persianUrduLetters > 0 || persianWords > 0) return null;
    if (arabicLetters > 0 || arabicWords > 0 || definitePrefixed >= 2) return 'ar';
    return null;
  }

  const SIMPLIFIED_ONLY_CHARS = /[这们个为说时还从吗么谢请欢爱东车马门书问间长电语见现发动两业关经机种对乐你您]/u;
  const TRADITIONAL_ONLY_CHARS = /[這們個為說時還從嗎麼謝請歡愛東車馬門書問間長電語見現發動兩業關經機種對樂沒]/u;

  function detectHanLanguage(text) {
    if (TRADITIONAL_ONLY_CHARS.test(text)) return null;
    return SIMPLIFIED_ONLY_CHARS.test(text) ? 'zh' : null;
  }

  function detectLanguage(rawText) {
    if (typeof rawText !== 'string') return null;
    const text = rawText.normalize('NFC');
    const letters = countMatches(text, SCRIPT_PATTERNS.letters);
    if (letters === 0) return null;

    const kana = countMatches(text, SCRIPT_PATTERNS.kana);
    const han = countMatches(text, SCRIPT_PATTERNS.han);
    const counts = {
      latin: countMatches(text, SCRIPT_PATTERNS.latin),
      cyrillic: countMatches(text, SCRIPT_PATTERNS.cyrillic),
      arabic: countMatches(text, SCRIPT_PATTERNS.arabic),
      devanagari: countMatches(text, SCRIPT_PATTERNS.devanagari),
      bengali: countMatches(text, SCRIPT_PATTERNS.bengali),
      hangul: countMatches(text, SCRIPT_PATTERNS.hangul),
      japanese: kana > 0 ? kana + han : 0,
      han: kana > 0 ? 0 : han
    };

    const dominant = Object.keys(counts).sort(function (a, b) {
      return counts[b] - counts[a];
    })[0];
    if (counts[dominant] / letters < CONFIG.dominantScriptRatio) return null;

    switch (dominant) {
      case 'latin':
        return detectLatinLanguage(text);
      case 'cyrillic':
        return detectCyrillicLanguage(text);
      case 'arabic':
        return detectArabicScriptLanguage(text);
      case 'devanagari':
        return detectDevanagariLanguage(text);
      case 'bengali':
        return /[\u09F0\u09F1]/u.test(text) ? null : 'bn';
      case 'hangul':
        return 'ko';
      case 'japanese':
        return 'ja';
      case 'han':
        return detectHanLanguage(text);
      default:
        return null;
    }
  }

  function splitSentences(text) {
    let segments;
    if (sentenceSegmenter) {
      segments = Array.from(sentenceSegmenter.segment(text), function (part) {
        return part.segment;
      });
    } else {
      segments = text.match(/[^.!?。！？।॥؟۔]+[.!?。！？।॥؟۔]*\s*|[.!?。！？।॥؟۔]+\s*/g) || [text];
    }

    return segments.join('') === text ? segments : [text];
  }

  const NO_SPACE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
  const NO_SPACE_ENDING = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}。！？．、，；：…」』）]$/u;
  const CLAUSE_BOUNDARY = /(?<=[,;:،؛]\s|[，；：、])/u;

  function makeChunk(body, gap, forceSoft) {
    return { text: body, gap: gap, soft: gap === '' && (forceSoft === true || NO_SPACE_ENDING.test(body)) };
  }

  function appendChunk(chunks, raw) {
    if (!raw) return;
    const body = raw.trim();
    if (!body) {
      if (chunks.length > 0) chunks[chunks.length - 1].gap += raw;
      return;
    }
    const lead = raw.slice(0, raw.length - raw.trimStart().length);
    const trail = raw.slice(raw.trimEnd().length);
    if (lead && chunks.length > 0) chunks[chunks.length - 1].gap += lead;
    chunks.push(makeChunk(body, trail));
  }

  function splitUnspacedToken(token) {
    if (!wordSegmenter || !NO_SPACE_SCRIPT.test(token)) throw new TranslationError('wordTooLong');

    const pieces = [];
    let current = '';
    Array.from(wordSegmenter.segment(token)).forEach(function (part) {
      const segment = part.segment;
      if (byteLength(segment) > CONFIG.maxChunkBytes) throw new TranslationError('wordTooLong');
      if (current && byteLength(current + segment) > CONFIG.maxChunkBytes) {
        pieces.push(current);
        current = '';
      }
      current += segment;
    });
    if (current) pieces.push(current);
    return pieces;
  }

  function splitAtWords(sentence) {
    const chunks = [];
    let current = '';

    function flush() {
      appendChunk(chunks, current);
      current = '';
    }

    sentence.split(/(\s+)/).forEach(function (token) {
      if (!token) return;

      if (/^\s+$/.test(token)) {
        current += token;
        return;
      }
      if (byteLength((current + token).trimEnd()) <= CONFIG.maxChunkBytes) {
        current += token;
        return;
      }

      flush();
      if (byteLength(token) <= CONFIG.maxChunkBytes) {
        current = token;
        return;
      }

      const pieces = splitUnspacedToken(token);
      pieces.forEach(function (piece, index) {
        if (index < pieces.length - 1) {
          chunks.push(makeChunk(piece, '', true));
        } else {
          current = piece;
        }
      });
    });

    flush();
    return chunks;
  }

  // Packs segments into chunks, calling splitLarge for any segment that cannot fit.
  function packSegments(segments, splitLarge) {
    const chunks = [];
    let current = '';

    function flush() {
      appendChunk(chunks, current);
      current = '';
    }

    segments.forEach(function (segment) {
      if (byteLength(segment.trim()) > CONFIG.maxChunkBytes) {
        flush();
        splitLarge(segment).forEach(function (chunk) {
          chunks.push(chunk);
        });
        return;
      }
      if (current && byteLength((current + segment).trimEnd()) > CONFIG.maxChunkBytes) flush();
      current += segment;
    });

    flush();
    return chunks;
  }

  // Long sentences are split at clause punctuation first, then between words.
  function splitOversizedSentence(sentence) {
    return packSegments(sentence.split(CLAUSE_BOUNDARY), splitAtWords);
  }

  function chunkLine(line) {
    const chunks = packSegments(splitSentences(line), splitOversizedSentence);
    if (chunks.length > 0) chunks[chunks.length - 1].gap = '';
    return chunks;
  }

  function buildTranslationPlan(rawText) {
    const parts = [];
    const tasks = [];

    normalizeText(rawText)
      .split('\n')
      .forEach(function (line, lineIndex) {
        if (lineIndex > 0) parts.push({ kind: 'text', value: '\n' });

        const core = line.trim();
        if (!core) {
          parts.push({ kind: 'text', value: line });
          return;
        }

        parts.push({ kind: 'text', value: line.slice(0, line.length - line.trimStart().length) });
        const chunks = chunkLine(core);
        chunks.forEach(function (chunk, index) {
          const translatable = /\p{L}/u.test(chunk.text);
          tasks.push({
            text: chunk.text,
            translatable: translatable,
            result: chunk.text,
            status: translatable ? 'pending' : 'done'
          });
          parts.push({ kind: 'chunk', task: tasks.length - 1 });
          if (index < chunks.length - 1) {
            parts.push({ kind: 'gap', value: chunk.gap, soft: chunk.soft });
          }
        });
        parts.push({ kind: 'text', value: line.slice(line.trimEnd().length) });
      });

    return { parts: parts, tasks: tasks };
  }

  function assembleTranslation(plan, targetCode, markIncomplete) {
    const language = LANGUAGES[targetCode];
    const noSpace = Boolean(language && language.noSpace);

    return plan.parts
      .map(function (part) {
        if (part.kind === 'text') return part.value;
        if (part.kind === 'chunk') {
          const task = plan.tasks[part.task];
          if (markIncomplete && task.status !== 'done') return '[… part ' + (part.task + 1) + ' not translated …]';
          return task.result;
        }
        if (noSpace) return '';
        if (part.value) return part.value;
        return part.soft ? ' ' : '';
      })
      .join('');
  }

  async function fetchJson(url, parentSignal) {
    const controller = new AbortController();
    let timedOut = false;

    const timer = setTimeout(function () {
      timedOut = true;
      controller.abort();
    }, CONFIG.requestTimeoutMs);

    function onParentAbort() {
      controller.abort();
    }

    if (parentSignal) {
      if (parentSignal.aborted) {
        onParentAbort();
      } else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        if (response.status === 429) throw new TranslationError('quota');
        const temporary = response.status === 408 || response.status >= 500;
        throw new TranslationError(temporary ? 'server' : 'service');
      }
      return await response.json();
    } catch (error) {
      if (error instanceof TranslationError) throw error;
      if (error && error.name === 'AbortError') {
        if (timedOut) throw new TranslationError('timeout');
        throw error;
      }
      if (error && error.name === 'SyntaxError') throw new TranslationError('service');
      throw new TranslationError('network');
    } finally {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    }
  }

  async function requestTranslation(chunk, apiSource, apiTarget, signal) {
    if (!API_LANGUAGE_CODE.test(apiSource) || !API_LANGUAGE_CODE.test(apiTarget)) {
      throw new TranslationError('invalidPair');
    }
    if (apiSource.toLowerCase() === apiTarget.toLowerCase()) throw new TranslationError('sameLanguage');
    if (byteLength(chunk) > CONFIG.maxApiBytes) throw new TranslationError('service');

    const params = new URLSearchParams({
      q: chunk,
      langpair: apiSource + '|' + apiTarget
    });
    if (CONFIG.contactEmail) params.set('de', CONFIG.contactEmail);

    const data = await fetchJson(CONFIG.apiEndpoint + '?' + params.toString(), signal);
    if (!data || typeof data !== 'object') throw new TranslationError('service');

    const status = Number(data.responseStatus);
    const responseData = data.responseData && typeof data.responseData === 'object' ? data.responseData : {};
    const rawText = responseData.translatedText;
    const details = String(data.responseDetails || '').toUpperCase();
    const textUpper = typeof rawText === 'string' ? rawText.toUpperCase() : '';

    if (
      data.quotaFinished === true ||
      status === 429 ||
      textUpper.indexOf('MYMEMORY WARNING') !== -1 ||
      details.indexOf('MYMEMORY WARNING') !== -1
    ) {
      throw new TranslationError('quota');
    }

    if (/^PLEASE SELECT TWO DISTINCT LANGUAGES/.test(textUpper) || details.indexOf('DISTINCT') !== -1) {
      throw new TranslationError('sameLanguage');
    }
    if (/^INVALID (SOURCE |TARGET )?LANGUAGE/.test(textUpper)) throw new TranslationError('invalidPair');
    if (/^(NO QUERY SPECIFIED|QUERY LENGTH LIMIT EXCEEDED|INVALID EMAIL)/.test(textUpper)) {
      throw new TranslationError('service');
    }

    if (status === 403 || status === 400) throw new TranslationError('invalidPair');
    if (status >= 500) throw new TranslationError('server');

    if (status !== 200 || typeof rawText !== 'string' || !rawText.trim()) {
      throw new TranslationError('service');
    }

    return decodeHtmlEntities(rawText);
  }

  function sleep(ms, signal) {
    return new Promise(function (resolve, reject) {
      function abortError() {
        const error = new Error('Aborted');
        error.name = 'AbortError';
        return error;
      }
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      function onAbort() {
        clearTimeout(timer);
        reject(abortError());
      }
      const timer = setTimeout(function () {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function requestWithRetry(chunk, apiSource, apiTarget, signal) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await requestTranslation(chunk, apiSource, apiTarget, signal);
      } catch (error) {
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        if (signal.aborted || offline || attempt >= CONFIG.maxRetries || !RETRYABLE_ERRORS.has(error.code)) {
          throw error;
        }
        await sleep(CONFIG.retryBaseDelayMs * Math.pow(2, attempt) + Math.random() * 250, signal);
      }
    }
  }

  async function runWithConcurrency(items, limit, worker) {
    let nextIndex = 0;
    let failed = false;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async function () {
      while (!failed && nextIndex < items.length) {
        const current = nextIndex;
        nextIndex += 1;
        try {
          await worker(items[current]);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    });
    await Promise.all(runners);
  }

  function createJob(text, sourceCode, targetCode) {
    return { plan: buildTranslationPlan(text), sourceCode: sourceCode, targetCode: targetCode, error: null };
  }

  function getProgress(job) {
    const progress = { total: 0, done: 0, failed: 0, active: 0, pending: 0, percent: 100, failedParts: [] };
    job.plan.tasks.forEach(function (task, index) {
      if (!task.translatable) return;
      progress.total += 1;
      progress[task.status] += 1;
      if (task.status === 'failed') progress.failedParts.push(index + 1);
    });
    if (progress.total) progress.percent = Math.floor((progress.done / progress.total) * 100);
    return progress;
  }

  // Translates only unfinished chunks. Identical chunks share one request.
  async function runJob(job, signal, onProgress) {
    const apiSource = toApiCode(job.sourceCode);
    const apiTarget = toApiCode(job.targetCode);
    const groups = new Map();
    let stopped = false;
    let failuresInRow = 0;
    job.error = null;

    job.plan.tasks.forEach(function (task) {
      if (task.status === 'done') return;
      task.status = 'pending';
      if (!groups.has(task.text)) groups.set(task.text, []);
      groups.get(task.text).push(task);
    });

    function update(group, status) {
      group.forEach(function (task) {
        task.status = status;
      });
      if (onProgress) onProgress();
    }

    await runWithConcurrency(Array.from(groups.values()), CONFIG.maxConcurrentRequests, async function (group) {
      if (stopped || signal.aborted) return;

      const text = group[0].text;
      const key = JSON.stringify([apiSource, apiTarget, text]);
      let translated = translationCache.get(key);

      if (translated === undefined) {
        update(group, 'active');
        try {
          translated = (await requestWithRetry(text, apiSource, apiTarget, signal)).trim();
          if (!translated) throw new TranslationError('service');
        } catch (error) {
          if (signal.aborted) return;
          failuresInRow += 1;
          const fatal = FATAL_ERRORS.has(error.code);
          if (fatal || !job.error) job.error = error;
          if (fatal || failuresInRow >= CONFIG.maxConsecutiveFailures) stopped = true;
          update(group, 'failed');
          return;
        }
        failuresInRow = 0;
        translationCache.set(key, translated);
        if (translationCache.size > CONFIG.maxCacheEntries) {
          translationCache.delete(translationCache.keys().next().value);
        }
      }

      if (signal.aborted) return;
      group.forEach(function (task) {
        task.result = translated;
      });
      update(group, 'done');
    });
  }

  async function translateText(options) {
    const job = createJob(options.text, options.sourceCode, options.targetCode);
    const signal = options.signal || new AbortController().signal;
    await runJob(job, signal, options.onProgress);

    if (signal.aborted) {
      const aborted = new Error('Aborted');
      aborted.name = 'AbortError';
      throw aborted;
    }
    const progress = getProgress(job);
    if (progress.done < progress.total) throw job.error || new TranslationError('service');

    return assembleTranslation(job.plan, job.targetCode);
  }

  const dropdowns = [];

  function byId(id) {
    const element = document.getElementById(id);
    if (!element) throw new Error('LingoBridge: required element #' + id + ' was not found.');
    return element;
  }

  function optionalById(id) {
    return document.getElementById(id);
  }

  function createLanguageSelect(role, onChange) {
    const root = byId(role + '-lang-select');
    const button = byId(role + '-lang-button');
    const valueElement = byId(role + '-lang-value');
    const panel = byId(role + '-lang-panel');
    const searchInput = byId(role + '-lang-search');
    const listbox = byId(role + '-lang-listbox');
    const emptyMessage = byId(role + '-lang-empty');
    const options = Array.from(listbox.querySelectorAll('.lang-option'));
    let activeOption = null;

    function isOpen() {
      return !panel.hidden;
    }

    function getCode() {
      return valueElement.dataset.langCode;
    }

    function findOption(code) {
      return options.find(function (option) {
        return option.dataset.langCode === code;
      });
    }

    function hasCode(code) {
      return Boolean(findOption(code));
    }

    function getName(code) {
      const match = findOption(code);
      return match ? match.dataset.langName : null;
    }

    function getSelectedOption() {
      return (
        options.find(function (option) {
          return option.classList.contains('is-selected');
        }) || options[0]
      );
    }

    function visibleOptions() {
      return options.filter(function (option) {
        return !option.hidden;
      });
    }

    function setCode(code) {
      const target = findOption(code);
      if (!target) return false;

      options.forEach(function (option) {
        const isSelected = option === target;
        option.classList.toggle('is-selected', isSelected);
        option.setAttribute('aria-selected', String(isSelected));
      });

      valueElement.textContent = target.dataset.langName;
      valueElement.dataset.langCode = code;
      return true;
    }

    function scrollOptionIntoView(option, center) {
      const listRect = listbox.getBoundingClientRect();
      const optionRect = option.getBoundingClientRect();

      if (center) {
        listbox.scrollTop += optionRect.top - listRect.top - (listRect.height - optionRect.height) / 2;
        return;
      }
      if (optionRect.top < listRect.top) {
        listbox.scrollTop -= listRect.top - optionRect.top;
      } else if (optionRect.bottom > listRect.bottom) {
        listbox.scrollTop += optionRect.bottom - listRect.bottom;
      }
    }

    function setActive(option, scrollMode) {
      if (activeOption) activeOption.classList.remove('is-active');
      activeOption = option || null;

      if (activeOption) {
        activeOption.classList.add('is-active');
        searchInput.setAttribute('aria-activedescendant', activeOption.id);
        if (scrollMode) scrollOptionIntoView(activeOption, scrollMode === 'center');
      } else {
        searchInput.removeAttribute('aria-activedescendant');
      }
    }

    function moveActive(step) {
      const list = visibleOptions();
      if (list.length === 0) return;
      const currentIndex = list.indexOf(activeOption);
      let nextIndex;
      if (currentIndex === -1) {
        nextIndex = step > 0 ? 0 : list.length - 1;
      } else {
        nextIndex = (currentIndex + step + list.length) % list.length;
      }
      setActive(list[nextIndex], 'nearest');
    }

    function filterOptions(query) {
      const normalizedQuery = query.trim().toLowerCase();

      options.forEach(function (option) {
        const name = option.dataset.langName.toLowerCase();
        const code = option.dataset.langCode.toLowerCase();
        option.hidden = normalizedQuery !== '' && name.indexOf(normalizedQuery) === -1 && code !== normalizedQuery;
      });

      const list = visibleOptions();
      emptyMessage.hidden = list.length > 0;
      listbox.hidden = list.length === 0;

      const selected = getSelectedOption();
      setActive(list.indexOf(selected) !== -1 ? selected : list[0] || null, false);
    }

    function close(returnFocus) {
      if (!isOpen()) return;
      panel.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      setActive(null, false);
      if (returnFocus) button.focus();
    }

    function open() {
      if (isOpen()) return;
      dropdowns.forEach(function (dropdown) {
        if (dropdown.root !== root) dropdown.close(false);
      });

      panel.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      searchInput.value = '';
      filterOptions('');

      const selected = getSelectedOption();
      if (selected) setActive(selected, 'center');
      searchInput.focus({ preventScroll: true });
    }

    function choose(option) {
      const previousCode = getCode();
      const nextCode = option.dataset.langCode;
      close(true);
      if (nextCode === previousCode) return;
      setCode(nextCode);
      onChange(role, nextCode, previousCode);
    }

    button.addEventListener('click', function () {
      if (isOpen()) {
        close(false);
      } else {
        open();
      }
    });

    button.addEventListener('keydown', function (event) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (isOpen()) {
          searchInput.focus({ preventScroll: true });
        } else {
          open();
        }
      }
    });

    searchInput.addEventListener('input', function () {
      filterOptions(searchInput.value);
    });

    searchInput.addEventListener('keydown', function (event) {
      if (event.ctrlKey || event.metaKey || event.isComposing) return;

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveActive(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveActive(-1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (activeOption) choose(activeOption);
      }
    });

    listbox.addEventListener('click', function (event) {
      const option = event.target.closest('.lang-option');
      if (option && listbox.contains(option)) choose(option);
    });

    listbox.addEventListener('mousemove', function (event) {
      const option = event.target.closest('.lang-option');
      if (option && option !== activeOption) setActive(option, false);
    });

    root.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && isOpen()) {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    });

    root.addEventListener('focusout', function (event) {
      if (isOpen() && event.relatedTarget && !root.contains(event.relatedTarget)) {
        close(false);
      }
    });

    const api = {
      root: root,
      open: open,
      close: close,
      isOpen: isOpen,
      getCode: getCode,
      getName: getName,
      setCode: setCode,
      hasCode: hasCode
    };
    dropdowns.push(api);
    return api;
  }

  function validateLanguageOptions() {
    document.querySelectorAll('.lang-option').forEach(function (option) {
      const code = option.dataset.langCode;
      if (code === 'auto' && option.closest('#source-lang-listbox')) return;
      const language = LANGUAGES[code];
      if (!language || !API_LANGUAGE_CODE.test(language.api)) {
        console.warn('LingoBridge: removed unsupported language option "' + code + '".');
        option.remove();
      }
    });
  }

  const REQUIRED_IDS = [
    'translation-form',
    'source-text',
    'char-counter',
    'char-count',
    'clear-btn',
    'swap-btn',
    'detected-language',
    'detected-language-name',
    'translation-output',
    'output-empty-state',
    'output-skeleton',
    'translated-text',
    'error-message',
    'error-message-text',
    'copy-btn',
    'copy-btn-label',
    'copy-status',
    'translate-btn',
    'translate-btn-label',
    'translate-spinner'
  ].concat(
    ['source', 'target'].reduce(function (list, role) {
      return list.concat(
        ['lang-select', 'lang-button', 'lang-value', 'lang-panel', 'lang-search', 'lang-listbox', 'lang-empty'].map(
          function (suffix) {
            return role + '-' + suffix;
          }
        )
      );
    }, [])
  );

  let started = false;

  function init() {
    if (started) return;
    started = true;

    const missing = REQUIRED_IDS.filter(function (id) {
      return !document.getElementById(id);
    });
    if (missing.length > 0) {
      throw new Error('LingoBridge: required element(s) not found: #' + missing.join(', #'));
    }

    validateLanguageOptions();

    const els = {
      header: optionalById('site-header'),
      navMenu: optionalById('nav-menu'),
      navToggle: optionalById('nav-toggle'),
      currentYear: optionalById('current-year'),
      shortcutModifier: optionalById('shortcut-modifier'),
      charLimit: optionalById('char-limit'),
      form: byId('translation-form'),
      sourceText: byId('source-text'),
      charCounter: byId('char-counter'),
      charCount: byId('char-count'),
      clearBtn: byId('clear-btn'),
      swapBtn: byId('swap-btn'),
      detectedLanguage: byId('detected-language'),
      detectedLanguageName: byId('detected-language-name'),
      translationOutput: byId('translation-output'),
      emptyState: byId('output-empty-state'),
      skeleton: byId('output-skeleton'),
      translatedText: byId('translated-text'),
      errorMessage: byId('error-message'),
      errorMessageText: byId('error-message-text'),
      copyBtn: byId('copy-btn'),
      copyBtnLabel: byId('copy-btn-label'),
      copyStatus: byId('copy-status'),
      translateBtn: byId('translate-btn'),
      translateBtnLabel: byId('translate-btn-label'),
      translateSpinner: byId('translate-spinner')
    };

    const state = {
      isTranslating: false,
      requestId: 0,
      controller: null,
      job: null,
      jobKey: '',
      jobText: '',
      detectedCode: null,
      lastTranslation: '',
      lastSourceText: '',
      lastKey: '',
      copyTimer: null,
      copyToken: 0
    };

    // Built here so no HTML changes are needed.
    function createProgressUI() {
      const panel = document.createElement('div');
      const bar = document.createElement('progress');
      const status = document.createElement('p');
      const retry = document.createElement('button');
      const cancel = document.createElement('button');
      cancel.className = 'progress-cancel-btn';

      bar.max = 100;
      bar.style.width = '100%';
      bar.setAttribute('aria-label', 'Translation progress');
      status.setAttribute('role', 'status');
      retry.type = 'button';
      retry.textContent = 'Retry unfinished parts';
      cancel.type = 'button';
      cancel.textContent = 'Cancel translation';
      panel.append(bar, status, retry, cancel);
      els.translationOutput.insertAdjacentElement('afterend', panel);
      setVisible(panel, false);

      return { panel: panel, bar: bar, status: status, retry: retry, cancel: cancel };
    }

    const progressUI = createProgressUI();

    function initIcons() {
      if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();

        setCopyIcons(els.copyBtn.classList.contains('is-copied'));
        return true;
      }
      return false;
    }

    function showError(message) {
      els.errorMessage.hidden = false;
      els.errorMessageText.textContent = message;
    }

    function clearError() {
      els.errorMessage.hidden = true;
      els.errorMessageText.textContent = '';
    }

    function getErrorMessage(error) {
      if (error instanceof TranslationError && ERROR_MESSAGES[error.code]) {
        return ERROR_MESSAGES[error.code];
      }
      return ERROR_MESSAGES.service;
    }

    function handleUnexpected(error) {
      console.error('LingoBridge:', error);
      state.requestId += 1;
      if (state.controller) {
        state.controller.abort();
        state.controller = null;
      }
      setLoading(false);
      resetOutput();
      showError(ERROR_MESSAGES.service);
    }

    function showDetected(code) {
      const name = languageSelects.source.getName(code) || code.toUpperCase();
      els.detectedLanguageName.textContent = name + ' (estimated)';
      els.detectedLanguage.hidden = false;
    }

    function hideDetected() {
      els.detectedLanguage.hidden = true;
      els.detectedLanguageName.textContent = '';
    }

    function forgetDetected() {
      state.detectedCode = null;
      hideDetected();
    }

    function setCopyIcons(showCheck) {
      setVisible(els.copyBtn.querySelector('.btn__icon--copy'), !showCheck);
      setVisible(els.copyBtn.querySelector('.btn__icon--check'), showCheck);
    }

    function resetCopyButton() {
      clearTimeout(state.copyTimer);
      state.copyTimer = null;
      state.copyToken += 1;
      els.copyBtn.classList.remove('is-copied');
      els.copyBtnLabel.textContent = 'Copy';
      els.copyStatus.textContent = '';
      setCopyIcons(false);
    }

    function showCopied() {
      clearTimeout(state.copyTimer);
      els.copyBtn.classList.add('is-copied');
      els.copyBtnLabel.textContent = 'Copied';
      els.copyStatus.textContent = 'Translation copied to clipboard';
      setCopyIcons(true);
      state.copyTimer = setTimeout(resetCopyButton, CONFIG.copiedResetMs);
    }

    function displayText(text, targetCode) {
      const language = LANGUAGES[targetCode];
      els.emptyState.hidden = true;
      els.skeleton.hidden = true;
      els.translatedText.textContent = text;
      if (language) {
        els.translatedText.setAttribute('lang', language.api);
        els.translatedText.setAttribute('dir', language.rtl ? 'rtl' : 'ltr');
      }
      els.translatedText.hidden = false;
    }

    function showOutput(text, targetCode) {
      displayText(text, targetCode);
      els.translationOutput.setAttribute('aria-busy', 'false');
      els.copyBtn.disabled = false;
      resetCopyButton();
    }

    function resetOutput() {
      els.skeleton.hidden = true;
      els.translatedText.hidden = true;
      els.translatedText.textContent = '';
      els.emptyState.hidden = false;
      els.translationOutput.setAttribute('aria-busy', 'false');
      els.copyBtn.disabled = true;
      state.job = null;
      state.jobKey = '';
      state.jobText = '';
      state.lastTranslation = '';
      state.lastSourceText = '';
      state.lastKey = '';
      setVisible(progressUI.panel, false);
      resetCopyButton();
    }

    function showOutputLoading() {
      els.emptyState.hidden = true;
      els.translatedText.hidden = true;
      els.skeleton.hidden = false;
      els.translationOutput.setAttribute('aria-busy', 'true');
      els.copyBtn.disabled = true;
    }

    // Shows progress and any finished chunks, with unfinished ones clearly marked.
    function renderJob(running, note) {
      const job = state.job;
      if (!job) return;
      const p = getProgress(job);
      const complete = p.done === p.total;
      let summary =
        p.done + ' of ' + p.total + ' parts translated (' + p.percent + '%), ' +
        p.failed + ' failed, ' + (p.pending + p.active) + ' pending.';

      if (!running && !complete) {
        summary = (note || 'Incomplete translation.') + ' ' + summary;
        if (p.failed) {
          summary += ' Failed: ' + p.failedParts.slice(0, 10).join(', ') + (p.failed > 10 ? '…' : '') + '.';
        }
      }

      progressUI.bar.value = p.percent;
      progressUI.status.textContent = summary;
      setVisible(progressUI.panel, true);
      setVisible(progressUI.cancel, running);
      setVisible(progressUI.retry, !running && !complete);

      if (!complete && p.done > 0) {
        displayText(assembleTranslation(job.plan, job.targetCode, true), job.targetCode);
      } else if (!running && !complete) {
        els.skeleton.hidden = true;
        els.translatedText.hidden = true;
        els.emptyState.hidden = false;
      }
      els.translationOutput.setAttribute('aria-busy', String(running));
    }

    function setLoading(isLoading) {
      state.isTranslating = isLoading;
      els.translateBtn.classList.toggle('is-loading', isLoading);
      els.translateBtn.setAttribute('aria-busy', String(isLoading));
      els.translateSpinner.hidden = !isLoading;
      els.translateBtnLabel.textContent = isLoading ? 'Translating…' : 'Translate';

      if (isLoading) showOutputLoading();
    }

    function discardTranslation() {
      state.requestId += 1;
      if (state.controller) {
        state.controller.abort();
        state.controller = null;
      }
      const hadActivity = state.isTranslating || Boolean(state.lastTranslation) || Boolean(state.job);
      if (state.isTranslating) setLoading(false);
      if (hadActivity) resetOutput();
    }

    function cancelTranslation() {
      if (!state.isTranslating || !state.job) return;
      state.requestId += 1;
      if (state.controller) state.controller.abort();
      state.controller = null;
      state.job.plan.tasks.forEach(function (task) {
        if (task.status === 'active') task.status = 'pending';
      });
      setLoading(false);
      renderJob(false, 'Cancelled.');
    }

    function updateCounter() {
      const length = els.sourceText.value.length;
      els.charCount.textContent = formatNumber(length);
      els.charCounter.classList.toggle('is-near-limit', length >= CONFIG.maxChars * 0.9 && length < CONFIG.maxChars);
      els.charCounter.classList.toggle('is-limit', length >= CONFIG.maxChars);
    }

    function updateInputControls() {
      els.translateBtn.disabled = isBlank(els.sourceText.value);
      els.clearBtn.hidden = els.sourceText.value.length === 0;
    }

    function handleInput() {
      updateCounter();
      updateInputControls();
      clearError();
      discardTranslation();
      forgetDetected();
      if (els.sourceText.value.length > CONFIG.maxChars) showError(tooLongMessage());
    }

    function handleClear() {
      discardTranslation();
      els.sourceText.value = '';
      forgetDetected();
      clearError();
      resetOutput();
      updateCounter();
      updateInputControls();
      els.sourceText.focus();
    }

    function handleLanguageChange(role, newCode, previousCode) {
      const otherSelect = role === 'source' ? languageSelects.target : languageSelects.source;

      if (newCode !== 'auto' && newCode === otherSelect.getCode()) {
        if (role === 'source') {
          const fallback = previousCode !== 'auto' ? previousCode : newCode === 'en' ? 'es' : 'en';
          languageSelects.target.setCode(fallback);
        } else {
          languageSelects.source.setCode(previousCode);
        }
      }

      if (role === 'source' || languageSelects.source.getCode() !== 'auto') {
        forgetDetected();
      }
      clearError();
      discardTranslation();
    }

    function handleSwap() {
      dropdowns.forEach(function (dropdown) {
        dropdown.close(false);
      });

      const sourceCode = languageSelects.source.getCode();
      const targetCode = languageSelects.target.getCode();
      const text = normalizeText(els.sourceText.value);
      let newTargetCode = sourceCode;

      if (sourceCode === 'auto') {
        newTargetCode = state.detectedCode || (!isBlank(text) ? detectLanguage(text) : null);
        if (!newTargetCode || !languageSelects.target.hasCode(newTargetCode)) {
          showError(ERROR_MESSAGES.swapUndetected);
          return;
        }
        if (newTargetCode === targetCode) {
          showError(ERROR_MESSAGES.swapSame);
          return;
        }
      }

      const previousTranslation = state.lastTranslation;
      const inputMatchesLastSource = Boolean(previousTranslation) && text === state.lastSourceText;

      clearError();
      discardTranslation();
      languageSelects.source.setCode(targetCode);
      languageSelects.target.setCode(newTargetCode);
      forgetDetected();

      if (inputMatchesLastSource) {
        els.sourceText.value = previousTranslation;
        updateCounter();
        updateInputControls();
      }
    }

    async function runCurrentJob() {
      const job = state.job;
      if (!job || state.isTranslating) return;

      clearError();
      state.requestId += 1;
      const requestId = state.requestId;
      const controller = new AbortController();
      state.controller = controller;
      setLoading(true);
      renderJob(true);

      try {
        await runJob(job, controller.signal, function () {
          if (requestId === state.requestId) renderJob(true);
        });

        if (requestId !== state.requestId) return;

        renderJob(false);
        const progress = getProgress(job);
        if (progress.done === progress.total) {
          state.lastTranslation = assembleTranslation(job.plan, job.targetCode);
          state.lastSourceText = state.jobText;
          state.lastKey = state.jobKey;
          showOutput(state.lastTranslation, job.targetCode);
          state.job = null;
        } else {
          showError(getErrorMessage(job.error));
        }
      } catch (error) {
        if (requestId !== state.requestId) return;

        controller.abort();
        renderJob(false);
        showError(getErrorMessage(error));
      } finally {
        if (requestId === state.requestId) {
          setLoading(false);
          if (state.job) renderJob(false);
          else els.translationOutput.setAttribute('aria-busy', 'false');
          state.controller = null;
        }
      }
    }

    async function handleTranslate() {
      if (state.isTranslating) return;

      clearError();
      dropdowns.forEach(function (dropdown) {
        dropdown.close(false);
      });

      const text = normalizeText(els.sourceText.value);
      if (isBlank(text)) {
        showError(ERROR_MESSAGES.emptyInput);
        els.sourceText.focus();
        return;
      }
      if (text.length > CONFIG.maxChars) {
        showError(tooLongMessage());
        return;
      }

      const selectedSource = languageSelects.source.getCode();
      const targetCode = languageSelects.target.getCode();

      if (selectedSource !== 'auto' && selectedSource === targetCode) {
        showError(ERROR_MESSAGES.sameLanguage);
        return;
      }

      const requestKey = [selectedSource, targetCode, text].join('\u0000');
      if (state.lastTranslation && state.lastKey === requestKey) return;
      if (state.job && state.jobKey === requestKey) {
        await runCurrentJob();
        return;
      }

      let sourceCode = selectedSource;
      if (selectedSource === 'auto') {
        const detected = detectLanguage(text);
        if (!detected) {
          forgetDetected();
          resetOutput();
          showError(ERROR_MESSAGES.undetected);
          return;
        }
        state.detectedCode = detected;
        showDetected(detected);
        if (detected === targetCode) {
          resetOutput();
          showError(
            'This text already looks like ' +
              languageSelects.target.getName(targetCode) +
              '. Choose a different target language, or select the source language manually.'
          );
          return;
        }
        sourceCode = detected;
      }

      resetOutput();
      try {
        state.job = createJob(text, sourceCode, targetCode);
      } catch (error) {
        showError(getErrorMessage(error));
        return;
      }
      state.jobKey = requestKey;
      state.jobText = text;
      await runCurrentJob();
    }

    function fallbackCopy(text) {
      const previouslyFocused = document.activeElement;
      const helper = document.createElement('textarea');
      helper.value = text;
      helper.setAttribute('readonly', '');
      helper.setAttribute('aria-hidden', 'true');
      helper.style.position = 'fixed';
      helper.style.top = '-1000px';
      helper.style.opacity = '0';
      document.body.appendChild(helper);
      helper.select();
      helper.setSelectionRange(0, text.length);

      let succeeded = false;
      try {
        succeeded = document.execCommand('copy');
      } catch (error) {
        succeeded = false;
      }
      document.body.removeChild(helper);
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus({ preventScroll: true });
      }
      return succeeded;
    }

    async function copyToClipboard(text) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext) {
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch (error) {
          // Fall through to the legacy method.
        }
      }
      return fallbackCopy(text);
    }

    async function handleCopy() {
      const text = state.lastTranslation;
      if (!text) return;

      clearError();
      state.copyToken += 1;
      const token = state.copyToken;
      const copied = await copyToClipboard(text);

      if (token !== state.copyToken || text !== state.lastTranslation) return;

      if (copied) {
        showCopied();
      } else {
        showError(ERROR_MESSAGES.copyFailed);
      }
    }

    function isMenuOpen() {
      return Boolean(els.navToggle) && els.navToggle.getAttribute('aria-expanded') === 'true';
    }

    function setMenuOpen(open) {
      if (!els.navToggle || !els.navMenu) return;
      els.navToggle.setAttribute('aria-expanded', String(open));
      els.navToggle.setAttribute('aria-label', open ? 'Close navigation menu' : 'Open navigation menu');
      els.navMenu.classList.toggle('is-open', open);
    }

    const navLinks = Array.from(document.querySelectorAll('.navbar__link'));
    const navTargets = ['translator', 'features', 'site-footer']
      .map(function (id) {
        return { id: id, element: document.getElementById(id) };
      })
      .filter(function (target) {
        return target.element;
      });

    function updateScrollState() {
      if (els.header) els.header.classList.toggle('is-scrolled', window.scrollY > 8);

      const threshold = window.innerHeight * 0.35;
      const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
      let activeId = null;

      navTargets.forEach(function (target) {
        if (target.element.getBoundingClientRect().top <= threshold) activeId = target.id;
      });
      if (atBottom && navTargets.length > 0) activeId = navTargets[navTargets.length - 1].id;

      navLinks.forEach(function (link) {
        const isActive = activeId !== null && link.getAttribute('href') === '#' + activeId;
        link.classList.toggle('is-active', isActive);
        if (isActive) {
          link.setAttribute('aria-current', 'location');
        } else {
          link.removeAttribute('aria-current');
        }
      });
    }

    let scrollFramePending = false;
    function onScroll() {
      if (scrollFramePending) return;
      scrollFramePending = true;
      window.requestAnimationFrame(function () {
        scrollFramePending = false;
        updateScrollState();
      });
    }

    const languageSelects = {
      source: createLanguageSelect('source', handleLanguageChange),
      target: createLanguageSelect('target', handleLanguageChange)
    };

    els.sourceText.removeAttribute('maxlength');
    els.sourceText.setAttribute('dir', 'auto');
    els.translatedText.style.whiteSpace = 'pre-wrap';
    if (els.charLimit) els.charLimit.textContent = formatNumber(CONFIG.maxChars);

    if (els.shortcutModifier) {
      const platform =
        (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '';
      els.shortcutModifier.textContent = /mac|iphone|ipad|ipod/i.test(platform) ? '⌘' : 'Ctrl';
    }
    if (els.currentYear) els.currentYear.textContent = String(new Date().getFullYear());

    els.sourceText.addEventListener('input', handleInput);
    els.clearBtn.addEventListener('click', handleClear);
    els.swapBtn.addEventListener('click', handleSwap);
    els.copyBtn.addEventListener('click', function () {
      handleCopy().catch(handleUnexpected);
    });
    progressUI.cancel.addEventListener('click', cancelTranslation);
    progressUI.retry.addEventListener('click', function () {
      runCurrentJob().catch(handleUnexpected);
    });

    els.form.addEventListener('submit', function (event) {
      event.preventDefault();
      handleTranslate().catch(handleUnexpected);
    });

    els.form.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        if (!event.repeat) handleTranslate().catch(handleUnexpected);
      }
    });

    if (els.navToggle && els.navMenu) {
      els.navToggle.addEventListener('click', function () {
        setMenuOpen(!isMenuOpen());
      });

      els.navMenu.addEventListener('click', function (event) {
        if (event.target.closest('a')) setMenuOpen(false);
      });
    }

    document.addEventListener('pointerdown', function (event) {
      dropdowns.forEach(function (dropdown) {
        if (dropdown.isOpen() && !dropdown.root.contains(event.target)) dropdown.close(false);
      });
      if (isMenuOpen() && els.header && !els.header.contains(event.target)) setMenuOpen(false);
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && isMenuOpen()) {
        setMenuOpen(false);
        els.navToggle.focus();
      }
    });

    const desktopQuery = window.matchMedia(CONFIG.desktopMediaQuery);
    const onBreakpointChange = function (event) {
      if (event.matches) setMenuOpen(false);
    };
    if (typeof desktopQuery.addEventListener === 'function') {
      desktopQuery.addEventListener('change', onBreakpointChange);
    } else if (typeof desktopQuery.addListener === 'function') {
      desktopQuery.addListener(onBreakpointChange);
    }

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });

    window.addEventListener('pagehide', cancelTranslation);

    resetOutput();
    hideDetected();
    clearError();
    setMenuOpen(false);
    updateCounter();
    updateInputControls();
    updateScrollState();

    if (!initIcons()) {
      window.addEventListener('load', initIcons, { once: true });
    }
  }

  function reportStartupFailure(error) {
    console.error('LingoBridge failed to start:', error);
    const box = document.getElementById('error-message');
    const text = document.getElementById('error-message-text');
    if (box && text) {
      text.textContent = ERROR_MESSAGES.startup;
      box.hidden = false;
    }
  }

  function start() {
    try {
      init();
    } catch (error) {
      reportStartupFailure(error);
    }
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }

  if (typeof module === 'object' && module && module.exports) {
    module.exports = {
      CONFIG: CONFIG,
      LANGUAGES: LANGUAGES,
      TranslationError: TranslationError,
      byteLength: byteLength,
      decodeHtmlEntities: decodeHtmlEntities,
      detectLanguage: detectLanguage,
      buildTranslationPlan: buildTranslationPlan,
      assembleTranslation: assembleTranslation,
      requestTranslation: requestTranslation,
      translateText: translateText,
      createJob: createJob,
      runJob: runJob,
      getProgress: getProgress
    };
  }
})();


