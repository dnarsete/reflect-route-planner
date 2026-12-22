 /* Reflect Route Planner — paste accounts in from directory sites

   Up to ten sources per sweep. Run the same search on each site, paste
   the results into a slot, then cross-reference: rows that appear on
   several sites get merged and carry a confidence count; rows that
   disagree on an address or phone are held back for review rather than
   silently picking a winner.

   That hold-back is the point. The BOTOX directory and Google both
   listed Broadway Plastic Surgery on E Hampden; the practice's own site
   said Lone Tree, nine miles away. A merge that quietly preferred one
   would have buried that. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var MAX_SOURCES = 10;

  var P = { slots: 0, review: null };

  /* ---------------- parsing ---------------- */

  var STREET = /\b(ave|avenue|st|street|rd|road|blvd|boulevard|dr|drive|way|pkwy|parkway|ln|lane|ct|court|cir|circle|pl|place|ter|trail|hwy|highway)\b\.?/i;
  /* Sites write the state either way - "Lakewood, CO 80227" and
     "Lakewood, Colorado 80227" both turn up, sometimes on one site. */
  var STATES = {
    alabama:'AL',alaska:'AK',arizona:'AZ',arkansas:'AR',california:'CA',colorado:'CO',
    connecticut:'CT',delaware:'DE',florida:'FL',georgia:'GA',hawaii:'HI',idaho:'ID',
    illinois:'IL',indiana:'IN',iowa:'IA',kansas:'KS',kentucky:'KY',louisiana:'LA',
    maine:'ME',maryland:'MD',massachusetts:'MA',michigan:'MI',minnesota:'MN',
    mississippi:'MS',missouri:'MO',montana:'MT',nebraska:'NE',nevada:'NV',
    'new hampshire':'NH','new jersey':'NJ','new mexico':'NM','new york':'NY',
    'north carolina':'NC','north dakota':'ND',ohio:'OH',oklahoma:'OK',oregon:'OR',
    pennsylvania:'PA','rhode island':'RI','south carolina':'SC','south dakota':'SD',
    tennessee:'TN',texas:'TX',utah:'UT',vermont:'VT',virginia:'VA',washington:'WA',
    'west virginia':'WV',wisconsin:'WI',wyoming:'WY','district of columbia':'DC'
  };
  function stateCode(v) {
    var t = clean(v);
    if (/^[A-Za-z]{2}$/.test(t)) return t.toUpperCase();
    return STATES[t.toLowerCase()] || '';
  }
  var CSZ    = /([A-Za-z .'\-]+),\s*([A-Za-z]{2}|[A-Za-z]{4,20}(?:\s[A-Za-z]+)?)\.?\s+(\d{5})(?:-\d{4})?/;
  var PHONE  = /\(?(\d{3})\)?[\s.\-]?(\d{3})[\s.\-](\d{4})/;
  var SUITE  = /\b(?:ste|suite|unit|apt|bldg|building|fl|floor|rm|room)\b\.?\s*#?\s*([A-Za-z0-9\-]+)|#\s*([A-Za-z0-9\-]+)/i;

  /* Lines these sites pad their results with — never a name or address. */
  var NOISE = /^(·|•|\||\d+(\.\d+)?\s*mi\b|open\b|clos(ed|es)\b|website|directions|call|share|save|schedule|book|more\b|sponsored|payment plans|onsite services|appointment required|online scheduling|write a review|see photos|see outside|\d+(\.\d+)?\s*\(|\d+(\.\d+)?★|★|reviews?\b|\d+\+?\s*years? in business|highlights?:|products and services:|located in:)/i;

  function clean(s) { return (s || '').replace(/\s+/g, ' ').trim(); }

  /* The reader hands back markdown, so a business name can arrive wearing
     heading hashes, bold stars or link syntax. Strip the decoration, keep
     the name. */
  function cleanName(s) {
    return clean((s || '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')      /* images carry no name */
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')   /* [label](href) -> label */
      .replace(/^[#>\s]+/, '')
      .replace(/^[*_]{1,3}/, '').replace(/[*_]{1,3}$/, '')
      .replace(/^[-\u2013\u2014\s]+/, ''));
  }
  function isNoise(l) {
    if (!l || l.length < 2) return true;
    if (/^!\[|^!?image\s*\d*\s*:/i.test(l)) return true;    /* ![Image 5: …](…) */
    var bare = l.replace(/^[#>*_\-\s]+/, '');
    return NOISE.test(l) || NOISE.test(bare);
  }

  function digits(s) { var m = clean(s).match(PHONE); return m ? m[1] + m[2] + m[3] : ''; }

  function looksAddress(l) {
    return /^\d{2,6}\s/.test(l) && STREET.test(l);
  }

  /* Anchor on the address line: every one of these sites prints one, and
     the business name is the nearest meaningful line above it.

     The address itself is pulled apart from the right: strip the phone
     and bullet separators, take state+ZIP off the end, lift out the
     suite, then split street from city on the LAST street suffix. Doing
     it in that order is what keeps "1035 S Gaylord St Denver" from
     parsing as street "1035", city "S Gaylord St Denver". */
  var SUFFIX = /\b(ave|avenue|st|street|rd|road|blvd|boulevard|dr|drive|way|pkwy|parkway|ln|lane|ct|court|cir|circle|pl|place|ter|terrace|trail|hwy|highway)\b\.?/ig;
  var PHONE_G = /\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]\d{4}/g;
  var STZIP = /\b([A-Z]{2}|[A-Za-z]{4,20})\.?\s+(\d{5})(?:-\d{4})?\b/;

  function splitStreetCity(head) {
    SUFFIX.lastIndex = 0;
    var last = null, m;
    while ((m = SUFFIX.exec(head)) !== null) last = m;
    if (!last) return { street: head, city: '' };
    var cut = last.index + last[0].length;
    return {
      street: clean(head.slice(0, cut)),
      city: clean(head.slice(cut).replace(/^[,\s]+/, ''))
    };
  }

  function parse(text) {
    var lines = (text || '').split(/\r?\n/).map(clean);
    var out = [], i, j;

    for (i = 0; i < lines.length; i++) {
      if (!looksAddress(lines[i])) continue;

      var name = '';
      for (j = i - 1; j >= 0 && j >= i - 6; j--) {
        if (!isNoise(lines[j]) && !looksAddress(lines[j]) && !PHONE.test(lines[j])) { name = lines[j]; break; }
      }
      if (!name) continue;

      /* phone can sit on the address line, just after it, or just before */
      var phone = '';
      for (j = i; j <= i + 4 && j < lines.length && !phone; j++) phone = digits(lines[j]);
      for (j = i - 1; j >= 0 && j >= i - 3 && !phone; j--) phone = digits(lines[j]);

      var raw = clean(lines[i].replace(PHONE_G, ' ').replace(/[\u00b7\u2022|]/g, ' '));

      var state = '', zip = '', city = '';
      var m = raw.match(STZIP);
      if (m) {
        state = stateCode(m[1]); zip = m[2];
        raw = clean(raw.slice(0, m.index).replace(/[,]\s*$/, ''));
      } else {
        for (j = i + 1; j <= i + 3 && j < lines.length; j++) {
          var m2 = lines[j].match(CSZ);
          if (m2) { city = clean(m2[1]); state = stateCode(m2[2]); zip = m2[3]; break; }
        }
      }

      var suite = '';
      /* some sites put the suite on its own line under the street */
      for (j = i + 1; j <= i + 2 && j < lines.length && !suite; j++) {
        if (/^(ste|suite|unit|apt|bldg|fl|floor|rm|room)\b\.?\s*#?\s*[A-Za-z0-9\-]+$|^#\s*[A-Za-z0-9\-]+$/i.test(lines[j])) {
          var bare = lines[j].match(SUITE);
          if (bare) suite = clean(bare[1] || bare[2]);
        }
      }
      var sm = raw.match(SUITE);
      if (!suite && sm) {
        suite = clean(sm[1] || sm[2]);
      }
      if (sm) {
        raw = clean(raw.slice(0, sm.index) + ' ' + raw.slice(sm.index + sm[0].length));
      }

      var sc = splitStreetCity(raw);
      if (!city) city = sc.city;

      /* A second unit designator can trail the first and land in the city:
         "6200 S Syracuse Way Ste 260, Rm 15 Englewood" was parsing its
         town as "Rm 15 Englewood". */
      city = clean(city.replace(/^(?:ste|suite|unit|apt|bldg|fl|floor|rm|room|studio|#)\s*\.?\s*[A-Za-z0-9-]+\s+/i, ''));

      out.push({
        name: cleanName(name), street: sc.street, suite: suite,
        city: city, state: state, zip: zip, phone: phone
      });
    }
    return out;
  }

  /* ---------------- matching ---------------- */

  var BIZ = /(spa|clinic|derm|aesthet|surg|center|centre|institute|group|associates|medicine|medical|health|skin|beauty|laser|wellness|care|plastic|studio|lounge|bar|house|co\b|llc|pllc|pc\b|inc\b)/i;
  var CRED = /\b(m\.?d|d\.?o|r\.?n|p\.?a[-\s]?c|n\.?p|aprn|fnp|dnp|dds|dmd|facs|faad|bsn|msn)\b/i;

  /* A row that is a person rather than a practice: either it carries a
     credential, or it reads like a name with no business words in it. */
  function looksPerson(name) {
    if (CRED.test(name)) return true;
    var words = name.split(/\s+/);
    return words.length <= 3 && !BIZ.test(name);
  }

  function normName(s) {
    return (s || '').toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9 ]/g, ' ')
      .replace(/\b(the|a|an|llc|pllc|inc|pc|co|company|and)\b/g, ' ')
      .replace(/\s+/g, ' ').trim();
  }
  /* House number plus the street's first word, past any N/S/E/W:
     "425 South Cherry street" and "425 S Cherry St" are both "425 cherry",
     while "100 Main St" and "100 Oak Ave" in one ZIP are not the same place.
     (The number alone merged different practices once directories
     brought in a hundred providers at a time.) */
  var DIRS = /^(n|s|e|w|ne|nw|se|sw|north|south|east|west|northeast|northwest|southeast|southwest)\.?$/i;
  function streetNum(s) {
    var m = (s || '').match(/^\d+/);
    if (!m) return '';
    var words = (s || '').slice(m[0].length).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
    while (words.length > 1 && DIRS.test(words[0])) words.shift();
    return m[0] + (words.length ? ' ' + words[0] : '');
  }

  function keys(r) {
    return {
      phone: r.phone || '',
      addr: (streetNum(r.street) + '|' + (r.suite || '').toLowerCase() + '|' + (r.zip || '')),
      addrNoSuite: (streetNum(r.street) + '|' + (r.zip || '')),
      name: normName(r.name) + '|' + (r.zip || '')
    };
  }

  /* The first two words of a name: enough to see that "Beauty Blade
     Plastic Ssurgery" and "Beauty Blade Plastic Surgery" are one practice,
     without merging two businesses that share a building. */
  function nameStem(n) { return normName(n).split(' ').slice(0, 2).join(' '); }

  function sameRow(a, b) {
    var ka = keys(a), kb = keys(b);
    /* A chain can list one central number for every location (Xtresse has
       Eleven11 Littleton and Eleven11 Blake Street, Denver, on one phone),
       so a shared phone in two different ZIP codes is two businesses. */
    if (ka.phone && ka.phone === kb.phone && !(a.zip && b.zip && a.zip !== b.zip)) return 'phone';
    if (ka.addr !== '||' && ka.addr === kb.addr) return 'address';
    /* The same name is the same practice only at the same place: a chain
       (LaserAway, Ideal Image) has many locations under one name. So the
       ZIPs must not differ, and where both have a street, the house numbers
       must match. */
    if (normName(a.name) && ka.name === kb.name) {
      var na = streetNum(a.street), nb = streetNum(b.street);
      var zipsDiffer = a.zip && b.zip && String(a.zip).slice(0, 5) !== String(b.zip).slice(0, 5);
      if (!zipsDiffer && (!na || !nb || na === nb)) return 'name';
    }
    /* "425 South Cherry street Ste 160" and "425 S Cherry St Suite 160":
       same number and ZIP, and the same practice by name */
    if (streetNum(a.street) && ka.addrNoSuite === kb.addrNoSuite &&
        nameStem(a.name).indexOf(' ') > 0 && nameStem(a.name) === nameStem(b.name)) return 'address';
    return null;
  }

  function conflictsBetween(a, b) {
    var out = [], fields = ['street', 'suite', 'city', 'zip', 'phone'];
    fields.forEach(function (f) {
      var va = clean(a[f] || ''), vb = clean(b[f] || '');
      if (!va || !vb) return;
      if (va.toLowerCase() !== vb.toLowerCase()) out.push({ field: f, a: va, b: vb });
    });
    return out;
  }

  /* ---------------- cross-reference ---------------- */

  function gather(opts) {
    var jobs = [];
    for (var i = 1; i <= P.slots; i++) {
      var nameEl = $('srcName' + i), urlEl = $('srcUrl' + i);
      if (!nameEl || !urlEl) continue;
      var u = clean(urlEl.value);
      if (!u) continue;
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      var label = clean(nameEl.value);
      if (!label) { try { label = new URL(u).hostname.replace(/^www\./, ''); } catch (e) { label = 'Site ' + i; } }

      var t = templateFor(u);
      if (t && opts && opts.location) {
        u = t.build(opts);
        if (!clean(nameEl.value)) label = t.label;
      }
      jobs.push({ source: label, url: u, templated: !!t });
    }
    return jobs;
  }

  function crossReference(sets, existing) {
    var merged = [];          /* {row, sources[], conflicts[], match} */
    var flags = [];

    function findMerged(r) {
      for (var i = 0; i < merged.length; i++) {
        var how = sameRow(r, merged[i].row);
        if (how) return { entry: merged[i], how: how };
      }
      return null;
    }

    sets.forEach(function (set) {
      set.rows.forEach(function (r) {
        var hit = findMerged(r);
        if (hit) {
          if (hit.entry.sources.indexOf(set.source) < 0) hit.entry.sources.push(set.source);
          (r.specialty || []).forEach(function (t) {
            var have = hit.entry.row.specialty || (hit.entry.row.specialty = []);
            if (have.indexOf(t) < 0) have.push(t);
          });
          conflictsBetween(hit.entry.row, r).forEach(function (c) {
            /* the same practice turns up at several search points: note each difference once */
            var seen = hit.entry.conflicts.some(function (x) {
              return x.field === c.field && x.a.toLowerCase() === c.a.toLowerCase() && x.b.toLowerCase() === c.b.toLowerCase();
            });
            if (seen) return;
            c.sourceA = hit.entry.sources[0]; c.sourceB = set.source;
            hit.entry.conflicts.push(c);
          });
          /* fill blanks from the later source */
          ['street', 'suite', 'city', 'state', 'zip', 'phone'].forEach(function (f) {
            if (!hit.entry.row[f] && r[f]) hit.entry.row[f] = r[f];
          });
          return;
        }
        merged.push({ row: r, sources: [set.source], conflicts: [], match: null });
      });
    });

    /* same street + zip, different suite -> different business, keep both
       but say so. And a person's name at an address a practice already
       holds is probably staff, not an account. */
    merged.forEach(function (m, i) {
      merged.forEach(function (n, j) {
        if (j <= i) return;
        var km = keys(m.row), kn = keys(n.row);
        if (km.addrNoSuite !== '|' && km.addrNoSuite === kn.addrNoSuite && km.addr !== kn.addr) {
          var person = looksPerson(m.row.name) ? m : (looksPerson(n.row.name) ? n : null);
          var other  = person === m ? n : m;
          if (person && !person.flagged) {
            person.flagged = 'Possibly a clinician at ' + other.row.name + ', not a separate account';
            flags.push(person);
          } else if (!m.flagged && !n.flagged) {
            n.flagged = 'Same building as ' + m.row.name + ', different suite — kept separate';
            flags.push(n);
          }
        }
      });
    });

    /* against what is already saved */
    merged.forEach(function (m) {
      for (var i = 0; i < existing.length; i++) {
        var e = existing[i];
        var how = sameRow(m.row, {
          name: e.name, street: e.street || '', suite: e.suite || '',
          city: e.city || '', zip: e.zip || '', phone: digits(e.phone || '')
        });
        if (how) {
          m.match = e;
          m.conflicts = m.conflicts.concat(conflictsBetween({
            street: e.street || '', suite: e.suite || '', city: e.city || '',
            zip: e.zip || '', phone: digits(e.phone || '')
          }, m.row).map(function (c) { c.sourceA = 'already saved'; c.sourceB = m.sources[0]; return c; }));
          break;
        }
      }
    });

    return merged;
  }

  /* ---------------- slots ---------------- */

  function addSlot(presetName, presetUrl) {
    if (P.slots >= MAX_SOURCES) return;
    P.slots++;
    var i = P.slots;

    var wrap = document.createElement('div');
    wrap.className = 'src-slot';

    var lab = document.createElement('label');
    lab.setAttribute('for', 'srcUrl' + i);
    lab.textContent = 'Site ' + i;

    var nm = document.createElement('input');
    nm.id = 'srcName' + i;
    nm.placeholder = 'Label (optional) - e.g. BOTOX directory, Google';
    nm.setAttribute('list', 'srcSuggest');
    if (presetName) nm.value = presetName;

    var url = document.createElement('input');
    url.id = 'srcUrl' + i;
    url.type = 'url';
    url.placeholder = 'https://…  paste the page address here';
    url.setAttribute('spellcheck', 'false');
    if (presetUrl) url.value = presetUrl;

    /* Picking a known directory from the label suggestions fills its
       address in. A labelled row with an empty box searches nothing, and
       gather() skips it. */
    nm.addEventListener('change', function () {
      if (clean(url.value)) return;
      var v = clean(nm.value).toLowerCase();
      TEMPLATES.forEach(function (t) {
        if (t.start && t.label.toLowerCase() === v) url.value = t.start;
      });
      saveSources();
    });
    nm.addEventListener('input', saveSources);
    url.addEventListener('input', saveSources);

    wrap.appendChild(lab); wrap.appendChild(nm); wrap.appendChild(url);
    $('srcSlots').appendChild(wrap);

    $('btnSrcAdd').disabled = P.slots >= MAX_SOURCES;
    $('srcCount').textContent = P.slots + ' of ' + MAX_SOURCES + ' sites';
  }

  /* ---------------- fetching ---------------- */

  /* A browser cannot read another site directly - the cross-origin rule
     stops it. r.jina.ai fetches the page server-side and hands back its
     rendered text, which is enough to read a name, address and phone.

     It does not execute a site's own scripts, so pages that draw their
     listings after load (botoxcosmetic's /search and /browse) still come
     back empty. Their individual provider pages read perfectly. */
  /* ---------------- shared memory (Supabase) ----------------

     What one rep's search reads, the next rep's search can reuse: a
     directory's answer for an area, a page's text, an address's map
     position. Kept in the shared_cache table (supabase/shared_cache.sql),
     one row per key, each with the time it was saved; a row older than
     its kind allows is ignored and read again. Only public listings go
     in, never anyone's saved accounts.

     Optional by design: with no table, no sign-in or a slow database the
     search goes on exactly as before, and a missing table is not asked
     for again until the page is reloaded. */
  var SHARED_TABLE = 'shared_cache', SHARED_WAIT_MS = 4000, SHARED_CHUNK = 100;
  var SHARED_MAX_CHARS = 400000;                   /* a bigger page is not worth storing */
  var DAY_MS = 24 * 60 * 60 * 1000;
  var sharedOff = false;

  function sharedDb() {
    if (sharedOff) return null;
    var db = window.RP_DB;
    var signedIn = window.RP_AUTH && window.RP_AUTH.user;
    return (db && signedIn) ? db : null;
  }
  function sharedMissing(err) {
    var t = String((err && (err.code + ' ' + err.message)) || '');
    return /42P01|PGRST205|PGRST106|does not exist|could not find the table|schema cache/i.test(t);
  }
  function withTimeout(p, ms, fallback) {
    return new Promise(function (go) {
      var done = false;
      var t = setTimeout(function () { if (!done) { done = true; go(fallback); } }, ms);
      p.then(function (v) { if (!done) { done = true; clearTimeout(t); go(v); } },
             function () { if (!done) { done = true; clearTimeout(t); go(fallback); } });
    });
  }

  /* keys -> { key: value } for rows saved within maxAgeMs; {} on any trouble */
  function sharedGet(keys, maxAgeMs) {
    var db = sharedDb();
    keys = (keys || []).filter(Boolean);
    if (!db || !keys.length) return Promise.resolve({});
    var since = new Date(Date.now() - maxAgeMs).toISOString();
    var chunks = [];
    for (var i = 0; i < keys.length; i += SHARED_CHUNK) chunks.push(keys.slice(i, i + SHARED_CHUNK));
    var out = {};
    return withTimeout(Promise.all(chunks.map(function (ch) {
      return new Promise(function (go) {
        go(db.from(SHARED_TABLE).select('key,value').in('key', ch).gte('saved_at', since));   /* a throw becomes a rejection */
      }).then(function (res) {
        if (res && res.error) { if (sharedMissing(res.error)) sharedOff = true; return; }
        ((res && res.data) || []).forEach(function (r) { out[r.key] = r.value; });
      });
    })).then(function () { return out; }), SHARED_WAIT_MS, out);
  }

  /* fire and forget: a failed save only means the next search reads again */
  function sharedPut(items) {
    var db = sharedDb();
    items = (items || []).filter(function (x) { return x && x.key && x.value != null; });
    if (!db || !items.length) return;
    var now = new Date().toISOString();
    for (var i = 0; i < items.length; i += SHARED_CHUNK) {
      var ch = items.slice(i, i + SHARED_CHUNK).map(function (x) {
        return { key: x.key, value: x.value, saved_at: now };
      });
      try {
        Promise.resolve(db.from(SHARED_TABLE).upsert(ch, { onConflict: 'key' }))
          .then(function (res) { if (res && res.error && sharedMissing(res.error)) sharedOff = true; },
                function () {});
      } catch (e) { /* the search does not depend on this */ }
    }
  }

  var READER = 'https://r.jina.ai/';

  /* Directory pages stream their listings in after loading, so the reader
     sometimes snapshots the empty shell - roughly one read in three came
     back at 5 KB with nothing in it while the same URL gave 32 KB on the
     next try. A short shell is the tell; read it again. */
  /* The reader allows 20 requests a minute from one place without an API
     key (Jina's published limit) and answers 429 "too many requests" past
     that. So reads are paced to READER_PER_MIN a minute; a 429 still waits
     and tries again rather than losing the page; and a page read in the
     last half hour is not read again (a re-search after changing a filter
     or the radius reuses it). */
  var READER_PER_MIN = 18, READER_TRIES = 4, CACHE_MS = 30 * 60 * 1000;
  var started = [], pageCache = new Map();

  /* Stop: ends page reading at once, including any wait for the reader's
     limit, and cancels reads under way. What was read before stays. */
  var halted = false, inFlight = [], sleepers = [];
  function halt() {
    halted = true;
    inFlight.forEach(function (c) { try { c.abort(); } catch (e) {} });
    inFlight = [];
    sleepers.forEach(function (z) { clearTimeout(z.t); z.no(new Error('stopped')); });
    sleepers = [];
  }
  function resume() { halted = false; prog = { planned: 0, done: 0 }; }

  /* Pages planned and read in this search, for the progress message. A
     directory's page count is known once its first page is read. */
  var prog = { planned: 0, done: 0 };
  function progressText() {
    if (!prog.planned) return '';                 /* nothing read as pages (Allē, shared memory) */
    var left = Math.max(0, prog.planned - prog.done);
    var mins = Math.ceil(left / READER_PER_MIN);
    return 'read ' + prog.done + ' of about ' + prog.planned + (prog.planned === 1 ? ' page' : ' pages') +
           (left > READER_PER_MIN ? ', up to about ' + mins + ' min left' : '');
  }
  function counted(p) {
    function tick() { prog.done++; if (!halted) waitNote('Reading site pages · ' + progressText() + '…'); }
    return p.then(function (t) { tick(); return t; }, function (e) { tick(); throw e; });
  }
  function sleep(ms) {
    if (halted) return Promise.reject(new Error('stopped'));
    return new Promise(function (go, no) {
      var z = { no: no };
      z.t = setTimeout(function () { sleepers = sleepers.filter(function (x) { return x !== z; }); go(); }, ms);
      sleepers.push(z);
    });
  }

  function waitNote(t) { if (window.RP_SITES && window.RP_SITES.onWait) window.RP_SITES.onWait(t); }

  /* Full speed until the reader says "too many requests"; then paced to
     READER_PER_MIN a minute for the next PACE_MS. (Measured 15 Dec: about
     20 directory pages in 23 s with none refused, so short bursts above 20
     are accepted; only long searches were refused.) */
  var PACE_MS = 2 * 60 * 1000, pacedUntil = 0;

  function readerSlot() {
    if (halted) return Promise.reject(new Error('stopped'));
    var now = Date.now();
    while (started.length && now - started[0] >= 60000) started.shift();
    if (now >= pacedUntil || started.length < READER_PER_MIN) { started.push(now); return Promise.resolve(); }
    var wait = 60000 - (now - started[0]) + 50;
    waitNote('Waiting for the page reader (it allows ' + READER_PER_MIN + ' pages a minute) · ' + progressText() + '…');
    return sleep(wait).then(readerSlot);
  }

  function fetchOnce(url, tries) {
    tries = tries || 1;
    var hit = pageCache.get(url);
    if (hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.text);
    var ctl = window.AbortController ? new AbortController() : null;
    return readerSlot().then(function () {
      if (ctl) inFlight.push(ctl);
      return fetch(READER + url, { headers: { 'Accept': 'text/plain' }, signal: ctl ? ctl.signal : undefined });
    }).then(function (r) {
      if (ctl) inFlight = inFlight.filter(function (c) { return c !== ctl; });
      if (r.ok) return r.text();
      if (r.status === 429) pacedUntil = Date.now() + PACE_MS;   /* slow down from here on */
      if (r.status === 429 && tries < READER_TRIES) {
        var after = parseInt(r.headers.get('Retry-After'), 10);
        var wait = (after > 0 ? after * 1000 : 20000) * tries;
        waitNote('The page reader asked to slow down; trying again in ' + Math.round(wait / 1000) + ' seconds · ' + progressText() + '…');
        return sleep(wait).then(function () { return fetchOnce(url, tries + 1); });
      }
      return r.text().catch(function () { return ''; }).then(function (body) {
        /* the reader answers 422 when the site's name does not exist */
        if (/could not be resolved/i.test(body)) throw new Error('the site address could not be found; check the link');
        if (r.status === 429) throw new Error('the page reader refused more requests for now (error 429); search again in a minute');
        throw new Error('HTTP ' + r.status);
      });
    });
  }

  function remember(url, text) { pageCache.set(url, { at: Date.now(), text: text }); }

  /* A page read in the last day by anyone (shared memory) is used as it
     is; one read here in the last half hour is too (pageCache). */
  var PAGE_KEEP_MS = DAY_MS;
  function sharedPage(url) {
    var hit = pageCache.get(url);
    if (hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.text);
    return sharedGet(['page|' + url], PAGE_KEEP_MS).then(function (got) {
      var t = got['page|' + url];
      if (typeof t !== 'string' || !t) return null;
      remember(url, t);
      return t;
    });
  }
  function keepPage(url, text) {
    remember(url, text);
    if (text.length <= SHARED_MAX_CHARS) sharedPut([{ key: 'page|' + url, value: text }]);
  }

  function fetchPage(url, attempt, checked) {
    attempt = attempt || 1;
    var first = (attempt === 1 && !checked) ? sharedPage(url) : Promise.resolve(null);
    return first.then(function (kept) {
      if (kept) return kept;
      return fetchOnce(url).then(function (text) {
        var thin = text.length < 10000 && parse(text).length === 0;
        if (thin && attempt < 3) {
          pageCache.delete(url);                 /* an empty shell is not kept */
          return sleep(1500).then(function () { return fetchPage(url, attempt + 1); });
        }
        if (!thin) keepPage(url, text);
        return text;
      });
    });
  }

  /* ---------------- your own page reader (Supabase) ----------------

     A plain page - one whose list is in the page itself - is fetched by
     the app's own Supabase function ("pages" in fetch-accounts), which
     does not share the outside reader's 20-a-minute limit. If it cannot
     help, the outside reader takes over: the function is not there yet
     (it is updated when the code is uploaded), the site refuses it, or
     the page it gets has no provider addresses (a list drawn by script). */
  var ownReaderOff = false;

  function ownReader(url) {
    var cfg = window.RP_CONFIG || {};
    if (ownReaderOff || !cfg.FETCH_FN || halted) return Promise.resolve(null);
    var ctl = window.AbortController ? new AbortController() : null;
    if (ctl) inFlight.push(ctl);
    return withTimeout(fetch(cfg.FETCH_FN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': cfg.SUPABASE_KEY,
                 'Authorization': 'Bearer ' + cfg.SUPABASE_KEY },
      body: JSON.stringify({ pages: [url] }),
      signal: ctl ? ctl.signal : undefined
    }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (d) {
        var hit = d && Array.isArray(d.pages) ? d.pages[0] : null;
        if (!hit) { ownReaderOff = true; return null; }      /* an older function: no "pages" yet */
        return (hit.ok && typeof hit.text === 'string') ? hit.text : null;
      });
    }), 30000, null).then(function (t) {
      if (ctl) inFlight = inFlight.filter(function (c) { return c !== ctl; });
      return t;
    });
  }

  /* shared memory -> own reader -> outside reader */
  function fetchPlain(url) {
    return sharedPage(url).then(function (kept) {
      if (kept) return kept;
      return ownReader(url).then(function (text) {
        if (text && parse(text).length) { keepPage(url, text); return text; }
        return fetchPage(url, 1, true);              /* memory already checked */
      });
    });
  }

  /* ---------------- site templates ---------------- */

  /* Directories have their own search URLs. Rather than make you paste
     one, the anchor and radius from step 1 are used to build it - which
     is the point of setting them there. A URL with a path or a query of
     its own is left alone: that is a specific page you chose. */
  /* Both Allergan directories (BOTOX Cosmetic and JUVÉDERM) take the
     location and distance in the address, show 10 providers a page and
     say how many there are in all ("86 Providers"). Checked around 80210:
     2, 5, 10 and 25 miles all answer; their own sort is by "relevance",
     not distance, and asking them to sort by distance does not work. So
     every page is read (up to DIR_MAX_PAGES), not just the first. */
  function dirMiles(r) { return r <= 2 ? 2 : (r <= 5 ? 5 : (r <= 10 ? 10 : 25)); }

  var TEMPLATES = [
    {
      host: /(^|\.)botoxcosmetic\.com$/i,
      label: 'BOTOX Cosmetic directory',
      start: 'https://www.botoxcosmetic.com/search',   // filled in when this label is picked
      searchPaths: ['', '/', '/search'],
      paged: true,
      alle: 'botox',                                   // its brand in Allē's provider search
      build: function (p) {
        return 'https://www.botoxcosmetic.com/search?location=' +
               encodeURIComponent(p.location) + '&distance=' + dirMiles(p.radius) + '-miles&page=1&sm=ALLE';
      }
    },
    {
      host: /(^|\.)juvederm\.com$/i,
      label: 'JUVEDERM directory',
      start: 'https://discover.juvederm.com/search',
      searchPaths: ['', '/', '/search', '/find-a-specialist'],
      paged: true,
      alle: 'juvederm',
      build: function (p) {
        return 'https://discover.juvederm.com/search?location=' +
               encodeURIComponent(p.location) + '&sort=relevance&distance=' + dirMiles(p.radius) + '-miles&page=1';
      }
    }
  ];

  var DIR_PER_PAGE = 10, DIR_MAX_PAGES = 15;

  /* Both directories print a type above many providers ("MEDICAL SPA",
     "DERMATOLOGY", "PLASTIC SURGERY"; 53 of 100 around 80601 had one).
     Read it from the line just before each provider's heading. */
  var DIR_TYPES = { 'MEDICAL SPA': 'Med spa', 'DERMATOLOGY': 'Dermatology', 'PLASTIC SURGERY': 'Plastic surgery',
                    'FACIAL PLASTIC SURGERY': 'Facial plastics', 'COSMETIC SURGERY': 'Cosmetic surgery' };
  function dirTypes(text) {
    var map = {}, parts = String(text || '').split(/\n#+\s*\[/);
    for (var i = 1; i < parts.length; i++) {
      var name = clean(parts[i].split(']')[0]).toLowerCase();
      var prev = parts[i - 1].trim().split('\n').map(clean).filter(Boolean);
      var t = DIR_TYPES[(prev[prev.length - 1] || '').toUpperCase()];
      if (name && t) map[name] = t;
    }
    return map;
  }
  function withTypes(rows, text) {
    var map = dirTypes(text);
    rows.forEach(function (r) {
      var t = map[clean(r.name).toLowerCase()];
      if (t) r.specialty = [t];
    });
    return rows;
  }

  /* ---------------- Allē: BOTOX Cosmetic and JUVÉDERM directly ----------------

     Both directory pages get their lists from Allergan's Allē provider
     search (api.alle.com), which answers requests from any website,
     checked 19-22 Dec 2026. Asking it directly skips the page reader:
     up to 100 providers per request (about half a second each), with
     phone, practice type, opening hours and a map position. Same query
     and brand filters the two pages use (counts matched them within a
     few: 108 vs 110 BOTOX at 5 mi of 80210; 272 vs 273 JUVEDERM at 25).

     Its map positions mostly match the address (half within 0.05 mi of
     the Census position, 3 of 39 more than half a mile off, one 2.3 mi),
     so they are treated like Xtresse's pins: the area is asked with
     ALLE_SLACK miles to spare, each address is then looked up, and the
     pin is used only when the address cannot be found.

     Not a published service for other apps: if it errors, does not
     answer or answers in a shape not expected, the directory pages are
     read through the page reader instead, as before. */
  var ALLE_URL = 'https://api.alle.com/graphql';
  var ALLE_PER = 100, ALLE_MAX = 1000, ALLE_SLACK = 3, ALLE_LANES = 4, ALLE_WAIT_MS = 20000;
  var ALLE_KEEP_MS = DAY_MS;
  var ALLE_TYPES = { DERMATOLOGY: 'Dermatology', MEDICAL_SPA: 'Med spa', PLASTIC_SURGERY: 'Plastic surgery' };
  var ALLE_DAYS = { MONDAY: 'mon', TUESDAY: 'tue', WEDNESDAY: 'wed', THURSDAY: 'thu',
                    FRIDAY: 'fri', SATURDAY: 'sat', SUNDAY: 'sun' };
  var ALLE_Q = 'query RouteProviders($limit: Int!, $offset: Int!, $searchInput: ProviderSearchInput!) {' +
    ' providerSearch(limit: $limit, offset: $offset, searchInput: $searchInput) {' +
    ' offsetPageInfo { totalResults }' +
    ' edges { node { displayName practiceType phoneNumber' +
    ' address { address1 address2 city state zipcode }' +
    ' geoLocation { latitude longitude }' +
    ' businessHours { day open close closed } } } } }';

  /* "11:00AM"-"7:00PM" per day; closed is []; a day with no times is left out */
  function alleHours(list) {
    var h = {};
    (list || []).forEach(function (d) {
      var k = d && ALLE_DAYS[String(d.day || '').toUpperCase()];
      if (!k) return;
      if (d.closed) { h[k] = []; return; }
      var a = clockMin(String(d.open || ''), false), b = clockMin(String(d.close || ''), true, a);
      if (a == null || b == null || b <= a) return;
      h[k] = [[hm(a), hm(b)]];
    });
    return h;
  }

  function alleRow(n) {
    var ad = (n && n.address) || {}, g = (n && n.geoLocation) || {};
    var suite = clean(ad.address2).replace(/^(?:ste|suite|unit|#)\.?\s*#?\s*/i, '');
    var pin = { lat: parseFloat(g.latitude), lng: parseFloat(g.longitude) };
    var row = {
      name: clean(n.displayName), street: clean(ad.address1), suite: suite,
      city: clean(ad.city), state: stateCode(ad.state) || clean(ad.state).toUpperCase().slice(0, 2),
      zip: String(ad.zipcode || '').replace(/\D/g, '').slice(0, 5),
      phone: digits(n.phoneNumber) || String(n.phoneNumber || '').replace(/\D/g, '').slice(-10),
      hours: alleHours(n.businessHours),
      lat: null, lng: null
    };
    var t = ALLE_TYPES[String(n.practiceType || '').toUpperCase()];
    if (t) row.specialty = [t];
    if (isFinite(pin.lat) && isFinite(pin.lng)) row._pin = pin;
    return row;
  }

  function alleAsk(brand, pt, miles, offset) {
    if (halted) return Promise.reject(new Error('stopped'));
    var ctl = window.AbortController ? new AbortController() : null;
    if (ctl) inFlight.push(ctl);
    var body = { query: ALLE_Q, variables: { limit: ALLE_PER, offset: offset, searchInput: { filters: {
      proximity: { geoPoint: { latitude: pt.lat, longitude: pt.lng }, radiusInMiles: miles },
      profile: { brandNames: [brand] } } } } };
    var ask = fetch(ALLE_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify(body), signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        if (!r.ok) throw new Error('error ' + r.status);
        return r.json();
      })
      .then(function (j) {
        if (j && j.errors && j.errors.length) throw new Error('it answered with an error');
        var p = j && j.data && j.data.providerSearch;
        var total = p && p.offsetPageInfo && p.offsetPageInfo.totalResults;
        if (!p || !Array.isArray(p.edges) || typeof total !== 'number') throw new Error('its answer was not in the expected form');
        return { total: total, nodes: p.edges.map(function (e) { return e && e.node; }).filter(Boolean) };
      });
    var timer = new Promise(function (go, no) {
      setTimeout(function () { no(new Error('it did not answer in time')); }, ALLE_WAIT_MS);
    });
    return Promise.race([ask, timer]).then(function (v) {
      if (ctl) inFlight = inFlight.filter(function (c) { return c !== ctl; });
      return v;
    }, function (e) {
      if (ctl) { inFlight = inFlight.filter(function (c) { return c !== ctl; }); try { ctl.abort(); } catch (x) {} }
      throw (halted ? new Error('stopped') : e);
    });
  }

  /* One search point: shared memory, else every provider Allē has there
     (up to ALLE_MAX), four requests at a time. */
  function fetchAlle(job, brand) {
    var miles = Math.round(((job.radius || 5) + ALLE_SLACK) * 10) / 10;
    var key = 'alle|' + brand + '|' + job.pt.lat.toFixed(3) + '|' + job.pt.lng.toFixed(3) + '|' + miles;
    return sharedGet([key], ALLE_KEEP_MS).then(function (got) {
      var kept = got[key];
      if (kept && Array.isArray(kept.nodes) && typeof kept.total === 'number') return { total: kept.total, nodes: kept.nodes, kept: true };
      waitNote('Asking ' + job.source + ' (Allē) for providers…');
      return alleAsk(brand, job.pt, miles, 0).then(function (first) {
        var nodes = first.nodes.slice(), offs = [];
        for (var o = ALLE_PER; o < Math.min(first.total, ALLE_MAX); o += ALLE_PER) offs.push(o);
        function lane() {
          var o = offs.shift();
          if (o == null) return Promise.resolve();
          return alleAsk(brand, job.pt, miles, o).then(function (p) { nodes = nodes.concat(p.nodes); }).then(lane);
        }
        var lanes = [];
        for (var L = 0; L < Math.min(ALLE_LANES, offs.length); L++) lanes.push(lane());
        return Promise.all(lanes).then(function () {
          sharedPut([{ key: key, value: { total: first.total, nodes: nodes } }]);
          return { total: first.total, nodes: nodes };
        });
      });
    }).then(function (res) {
      var seen = {}, rows = [];
      res.nodes.forEach(function (n) {
        var r = alleRow(n);
        if (!r.name) return;
        var k = (r.name + '|' + r.street + '|' + r.suite + '|' + r.zip).toLowerCase();
        if (seen[k]) return;
        seen[k] = 1;
        r._quick = true;               /* already limited to the area; addresses looked up several at once */
        r._pinQ = 'alle_pin';
        rows.push(r);
      });
      var note = res.total > ALLE_MAX
        ? job.source + ': ' + res.total + ' providers near this point; the first ' + ALLE_MAX + ' were read. A smaller radius reads all of them'
        : '';
      return { rows: rows, total: res.total, text: '', note: note, via: res.kept ? 'shared' : 'alle' };
    });
  }

  /* Allē first when the search point is known; the pages if it fails */
  function fetchDirectory(job) {
    var tpl = templateFor(job.url.split('?')[0]);
    if (!tpl || !tpl.alle || !job.pt || !isFinite(job.pt.lat) || !isFinite(job.pt.lng)) return fetchDirectoryPages(job);
    return fetchAlle(job, tpl.alle).catch(function (e) {
      if (halted) throw e;
      return fetchDirectoryPages(job).then(function (res) {
        var why = job.source + ': Allē did not give the list (' + ((e && e.message) || 'no answer') +
                  '), so the directory pages were read instead';
        res.note = res.note ? why + '; ' + res.note : why;
        res.fellBack = true;
        return res;
      });
    });
  }

  /* page 1 says how many there are; the rest are read four at a time */
  function fetchDirectoryPages(job) {
    prog.planned += 1;
    return counted(fetchPage(job.url)).then(function (first) {
      var rows = withTypes(fromPage(first, job.source), first);
      var m = first.match(/(\d[\d,]*)\s*\n*\s*Providers?\b/i);   // "1 Provider" is singular
      var total = m ? parseInt(m[1].replace(/,/g, ''), 10) : 0;
      var pages = Math.min(Math.ceil(total / DIR_PER_PAGE), DIR_MAX_PAGES);
      var want = [];
      for (var k = 2; k <= pages; k++) want.push(job.url.replace(/([?&]page=)1(?=&|$)/, '$1' + k));
      prog.planned += want.length;

      var missed = 0, got = 1;
      function lane() {
        var u = want.shift();
        if (!u || halted) return Promise.resolve();
        return counted(fetchPage(u)).then(function (t) { got++; rows = rows.concat(withTypes(fromPage(t, job.source), t)); },
                                 function () { if (!halted) missed++; /* the rest still count; this one is reported */ })
          .then(lane);
      }
      var lanes = [];
      for (var L = 0; L < Math.min(4, want.length); L++) lanes.push(lane());
      return Promise.all(lanes).then(function () {
        var seen = {}, out = [];
        rows.forEach(function (r) {
          var k = (r.name + '|' + r.street + '|' + r.zip).toLowerCase();
          if (seen[k]) return;
          seen[k] = 1;
          r._quick = true;            /* the directory already limited these to the area */
          out.push(r);
        });
        var note = '';
        if (halted && got < Math.max(pages, 1)) {
          note = job.source + ': reading stopped after ' + got + ' of ' + pages + ' result pages';
        } else if (missed) {
          note = job.source + ': ' + missed + ' of ' + pages + ' result pages could not be read, so some providers are missing; search again to try them';
        } else if (total > pages * DIR_PER_PAGE) {
          note = job.source + ': ' + total + ' providers in this area; the first ' + (pages * DIR_PER_PAGE) +
                 ' were read (in the directory\'s own order). A smaller radius reads all of them';
        }
        return { rows: out, total: total, text: first, note: note };
      });
    });
  }

  /* Say why a page gave nothing, from what the reader sent back. */
  function whyEmpty(text, job) {
    var t = String(text || '');
    var code = (t.match(/Target URL returned error (\d{3})/) || [])[1];
    if (/Access to this page has been denied|captcha/i.test(t) || code === '403' || code === '401' || code === '429') {
      return job.source + ': the site refused the app\'s page reader' + (code ? ' (error ' + code + ')' : '');
    }
    if (code === '404') return job.source + ': page not found (error 404); check the link';
    if (code) return job.source + ': the site returned error ' + code;
    if (job.templated) {
      /* "0 Providers" is the directory's own answer: none there. Normal
         for a search point along the way; nothing to report. */
      if (/(^|\n)\s*0\s*\n*\s*Providers?\b/i.test(t)) return null;
      return job.source + ': no providers could be read for this area (the page came back without a list). If this repeats, the site may have changed its search page';
    }
    return job.source + ': no provider addresses on the page (its list may only appear after a search on the site)';
  }

  function templateFor(url) {
    var u;
    try { u = new URL(url); } catch (e) { return null; }
    for (var i = 0; i < TEMPLATES.length; i++) {
      var t = TEMPLATES[i];
      if (!t.host.test(u.hostname)) continue;
      if (u.search) return null;                                   /* they gave their own query */
      if (t.searchPaths.indexOf(u.pathname.replace(/\/$/, '')) < 0) return null;  /* a specific page */
      return t;
    }
    return null;
  }

  /* The reader puts the page title on the first line and renders phone
     numbers as tel: links, so those are more reliable than scraping the
     body text for them. */
  function fromPage(text, fallbackName) {
    var title = (text.match(/^Title:\s*(.+)$/m) || [])[1] || '';
    title = cleanName(title).split(/\s[|\-\u2013\u2014]\s/)[0].trim();

    var rows = parse(text);

    if (rows.length > 1) {
      return rows.filter(function (r) { return !looksNoiseName(r.name); });
    }

    if (rows.length === 1) {
      if (!rows[0].name || looksNoiseName(rows[0].name)) rows[0].name = title || fallbackName;
      if (!rows[0].phone) {
        var tel = text.match(/tel:\+?1?(\d{10})/);
        if (tel) rows[0].phone = tel[1];
      }
      return rows;
    }

    /* no address found - still worth keeping if there is a phone */
    var tel2 = text.match(/tel:\+?1?(\d{10})/);
    if (title && tel2) {
      return [{ name: title, street: '', suite: '', city: '', state: '', zip: '', phone: tel2[1] }];
    }
    return [];
  }

  /* The reader's markdown leaves link labels and nav text lying around;
     a "name" that is really a heading or a menu item should not win over
     the page title. */
  function looksNoiseName(n) {
    if (!n) return true;
    var t = n.replace(/^[#*\->\s]+/, '').trim();      /* markdown headings and bullets */
    if (/click here|online store|learn more|read more|sign up|subscribe|book now|schedule now/i.test(t)) return true;
    /* a directory's own page title ("Directory - JUVÉDERM®"), not a practice */
    if (/^(directory|all providers|providers|search results)(\s*[-–|].*)?$/i.test(t)) return true;
    if (/[?!]$/.test(t)) return true;
    return !t || /^!?image\b/i.test(t) ||
           /^(get directions|directions|book|call|website|email|home|menu|location|hours|contact|about|services|our team|find a provider)/i.test(t) ||
           t.length > 70 || t.indexOf('](') >= 0;
  }

  /* ---------------- brand-list loader ---------------- */

  function msg(t, k) {
    var el = $('findMsg');
    if (!el) return;
    el.textContent = t || '';
    el.className = 'note' + (k ? ' ' + k : '');
  }

  /* Specialty is inferred from the business name as a starting point. It
     stays editable, and nothing here claims a clinician was verified. */
  function inferSpecialty(name) {
    var n = (name || '').toLowerCase(), out = [];
    if (/derm/.test(n)) out.push('Dermatology');
    if (/plastic surg/.test(n)) out.push('Plastic surgery');
    if (/facial plastic|facial aesthet/.test(n)) out.push('Facial plastics');
    if (/cosmetic surg/.test(n)) out.push('Cosmetic surgery');
    if (/ob.?gyn|midwif|women/.test(n)) out.push('OB/GYN');
    if (/dental|dentist/.test(n)) out.push('Dentistry');
    if (/\bent\b|sinus/.test(n)) out.push('ENT');
    if (!out.length && /med ?spa|medspa|aesthet|skin|laser|beauty|glow|rejuven/.test(n)) out.push('Med spa');
    return out;
  }

  /* ---------------- account files: JSON, Excel, CSV ---------------- */

  /* Column names people actually use, most specific first. Short hints
     only count as an exact match, so "st" is a State column and never the
     "st" inside "Street". */
  var COL_HINTS = {
    name:      ['name', 'account', 'account name', 'practice', 'practice name', 'business', 'company', 'clinic', 'customer', 'client'],
    address:   ['address', 'street', 'street address', 'address 1', 'address1', 'addr'],
    suite:     ['suite', 'ste', 'unit', 'address 2', 'address2'],
    city:      ['city', 'town'],
    state:     ['state', 'province', 'st'],
    zip:       ['zip', 'zipcode', 'zip code', 'postal', 'postal code', 'postcode'],
    phone:     ['phone', 'telephone', 'tel', 'phone number', 'mobile', 'cell'],
    website:   ['website', 'web', 'url', 'site'],
    specialty: ['specialty', 'speciality', 'type', 'category'],
    lat:       ['lat', 'latitude'],
    lng:       ['lng', 'lon', 'long', 'longitude'],
    /* opening hours: a column per weekday, or one Hours column */
    mon:       ['monday', 'mon'],
    tue:       ['tuesday', 'tue', 'tues'],
    wed:       ['wednesday', 'wed'],
    thu:       ['thursday', 'thu', 'thur', 'thurs'],
    fri:       ['friday', 'fri'],
    sat:       ['saturday', 'sat'],
    sun:       ['sunday', 'sun'],
    hours:     ['opening hours', 'business hours', 'open hours', 'hours']
  };
  var DAYS7 = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  var COL_ORDER = ['lat', 'lng', 'zip', 'state', 'city', 'suite', 'phone', 'website', 'specialty']
    .concat(DAYS7, ['hours', 'address', 'name']);

  function mapColumns(headers) {
    var lower = headers.map(function (h) { return String(h || '').toLowerCase().trim(); });
    var used = {}, map = {};
    function take(key, exact) {
      var hints = COL_HINTS[key];
      for (var j = 0; j < hints.length; j++) {
        for (var i = 0; i < lower.length; i++) {
          if (used[i] || !lower[i]) continue;
          var hit = exact || hints[j].length <= 3 ? lower[i] === hints[j] : lower[i].indexOf(hints[j]) >= 0;
          if (hit) { used[i] = true; map[key] = i; return true; }
        }
      }
      return false;
    }
    COL_ORDER.forEach(function (k) { take(k, true); });         // exact names first
    COL_ORDER.forEach(function (k) { if (!(k in map)) take(k, false); });
    return map;
  }

  /* Spreadsheets often carry a title or a blank row above the headings,
     so the heading row is the one in the first 15 that names the most
     known columns. */
  function sheetAccounts(ws) {
    var aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false });
    var best = -1, bestScore = 0, bestMap = null;
    for (var i = 0; i < Math.min(aoa.length, 15); i++) {
      var m = mapColumns(aoa[i] || []);
      var score = Object.keys(m).length;
      if ('name' in m && score > bestScore) { best = i; bestScore = score; bestMap = m; }
    }
    if (best < 0) return null;
    var out = [];
    aoa.slice(best + 1).forEach(function (r) {
      function cell(k) { return (k in bestMap) ? clean(String(r[bestMap[k]] == null ? '' : r[bestMap[k]])) : ''; }
      if (!cell('name')) return;
      var row = {
        name: cell('name'), address: cell('address'), suite: cell('suite'),
        city: cell('city'), state: cell('state'), zip: cell('zip'),
        phone: cell('phone'), website: cell('website'), specialty: cell('specialty'),
        lat: cell('lat'), lng: cell('lng'), hoursText: cell('hours'), dayText: {}
      };
      DAYS7.forEach(function (d) { if (d in bestMap) row.dayText[d] = cell(d); });
      out.push(row);
    });
    return out;
  }

  /* ---------------- opening hours from a file ---------------- */

  /* "9:30am", "9", "17:00", "5 PM" -> minutes after midnight. Without am/pm,
     an hour before 7 is taken as afternoon when it ends a period
     ("9-5" is 9am to 5pm). */
  function clockMin(txt, isEnd, startMin) {
    var m = /^(\d{1,2})(?::|\.)?(\d{2})?\s*(a\.?m\.?|p\.?m\.?|a|p)?$/i.exec(String(txt).trim());
    if (!m) return null;
    var h = +m[1], mi = +(m[2] || 0), ap = (m[3] || '').toLowerCase().charAt(0);
    if (h > 24 || mi > 59) return null;
    if (ap === 'p' && h < 12) h += 12;
    if (ap === 'a' && h === 12) h = 0;
    var t = h * 60 + mi;
    if (!ap && isEnd && startMin != null && t <= startMin && h < 12) t += 12 * 60;
    return t;
  }

  function hm(t) { return ('0' + Math.floor(t / 60)).slice(-2) + ':' + ('0' + (t % 60)).slice(-2); }

  /* One day's text: "9:30am - 5:00pm", "8-12, 1-5", "Closed". Returns a list
     of ["HH:MM","HH:MM"] (empty for closed), or null when it says nothing
     usable ("Contact for hours", blank, "By appointment"). */
  function parsePeriods(txt) {
    txt = String(txt || '').trim();
    if (!txt) return null;
    if (/^closed\b/i.test(txt)) return [];
    var out = [];
    txt.split(/\s*(?:,|;|&|\band\b)\s*/i).forEach(function (part) {
      var m = /^(.+?)\s*(?:-|\u2013|\u2014|to)\s*(.+)$/i.exec(part.trim());
      if (!m) return;
      var a = clockMin(m[1], false), b = clockMin(m[2], true, a);
      if (a == null || b == null) return;
      /* "9-5pm": the am/pm on the end only */
      if (/p/i.test(m[2]) && !/[ap]/i.test(m[1]) && a + 12 * 60 < b) a += 12 * 60;
      if (b > a) out.push([hm(a), hm(b)]);
    });
    return out.length ? out : null;
  }

  var DAY_WORD = { mon: 'mon', monday: 'mon', tue: 'tue', tues: 'tue', tuesday: 'tue',
    wed: 'wed', weds: 'wed', wednesday: 'wed', thu: 'thu', thur: 'thu', thurs: 'thu', thursday: 'thu',
    fri: 'fri', friday: 'fri', sat: 'sat', saturday: 'sat', sun: 'sun', sunday: 'sun' };
  var DAY_RE = '(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:s|nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)';

  /* One Hours cell: "Mon-Fri 9am-5pm; Sat 9-12; Sun closed". A day range
     ("Mon-Fri") covers the days between. Text with no day names says
     nothing about which days, so it is not used. */
  function parseHoursText(txt) {
    var h = {}, any = false;
    String(txt || '').split(/\s*(?:;|\n|\|)\s*/).forEach(function (seg) {
      var re = new RegExp('^(' + DAY_RE + '(?:\\s*(?:-|\u2013|to|,|&|and)\\s*' + DAY_RE + ')*)\\.?\\s*:?\\s*(.*)$', 'i');
      var m = re.exec(seg.trim());
      if (!m) return;
      var periods = parsePeriods(m[2]);
      if (periods === null) return;
      var days = [];
      m[1].toLowerCase().split(/\s*(?:,|&|and)\s*/).forEach(function (bit) {
        var r = bit.split(/\s*(?:-|\u2013|to)\s*/);
        var a = DAY_WORD[r[0]], b = DAY_WORD[r[r.length - 1]];
        if (!a || !b) return;
        for (var i = DAYS7.indexOf(a); ; i = (i + 1) % 7) {
          days.push(DAYS7[i]);
          if (DAYS7[i] === b || days.length > 7) break;
        }
      });
      days.forEach(function (d) { h[d] = periods; any = true; });
    });
    return any ? h : null;
  }

  /* Day columns first, then a single Hours column. Days the file gives as
     closed are kept as closed; days it says nothing usable about are left
     out, and days it gives as "Contact for hours" are kept as null
     (unknown). The app reads a missing day, when other days are listed,
     as closed - so a file that only gives Mon-Fri reads as shut at
     weekends. */
  function hoursFromRow(r) {
    var h = {}, any = false;
    if (r.dayText) DAYS7.forEach(function (d) {
      if (!(d in r.dayText)) return;
      var p = parsePeriods(r.dayText[d]);
      if (p !== null) { h[d] = p; any = true; }
      /* "Contact for hours", "By appointment": that day is unknown, not
         closed - kept as null so it is not read as shut */
      else if (clean(r.dayText[d])) h[d] = null;
    });
    if (!any && r.hoursText) return parseHoursText(r.hoursText);
    if (!any && r.hours && typeof r.hours === 'object' && !Array.isArray(r.hours)) return r.hours;   // JSON already in the app's shape
    return any ? h : null;
  }

  /* One address cell such as "314 4th St Ste H, Castle Rock, CO 80104"
     is split into its parts when there are no City or Zip columns. */
  function splitAddress(a) {
    var m = a.match(/^(.*?),\s*([^,]+?)\s*,?\s+([A-Za-z]{2})\.?\s+(\d{5})(?:-\d{4})?\s*$/);
    if (!m) return null;
    return { street: m[1], city: m[2], state: m[3].toUpperCase(), zip: m[4] };
  }

  function zip5(z) {
    z = String(z || '').trim();
    if (/^\d{3,4}$/.test(z)) z = ('00000' + z).slice(-5);     // Excel drops leading zeros
    return (z.match(/\d{5}/) || [''])[0];
  }

  /* JSON lists and spreadsheets come in different shapes; both become
     one shape here, so the rest of the loader is the same for both. */
  function normalize(r, source) {
    /* JSON can hold numbers where text is expected (a ZIP, a phone) */
    function clean(x) { return (x == null ? '' : String(x)).replace(/\s+/g, ' ').trim(); }
    var name = clean(r.Name || r.name);
    if (!name) return null;
    var street = clean(r.Address || r.address || r.street);
    var city = clean(r.City || r.city), state = clean(r.State || r.state), zip = zip5(r.Zip || r.zip);
    if (street && !city && !zip) {
      var sp = splitAddress(street);
      if (sp) { street = sp.street; city = sp.city; state = sp.state; zip = sp.zip; }
    }
    var spec = clean(r.Specialty || r.specialty);
    var la = parseFloat(r.lat), ln = parseFloat(r.lng);
    return {
      name: name, street: street || '', suite: clean(r.Suite || r.suite) || '',
      city: city, state: state, zip: zip,
      phone: clean(r.Phone || r.phone),
      website: clean(r.Website || r.website),
      source: (clean(r.Brand || r.brand) || source) + ' list',
      specialty: spec ? spec.split(/\s*[,;/]\s*/).filter(Boolean) : inferSpecialty(name),
      lat: isFinite(la) ? la : null,
      lng: isFinite(ln) ? ln : null,
      hours: hoursFromRow(r)
    };
  }

  function readAccountFile(file) {
    var isSheet = /\.(xlsx|xlsm|xls|csv)$/i.test(file.name);
    var base = file.name.replace(/\.[^.]+$/, '');
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onerror = function () { reject(new Error('That file could not be opened.')); };
      fr.onload = function () {
        if (!isSheet) {
          var rows;
          try { rows = JSON.parse(fr.result); } catch (e) { return reject(new Error('That file is not valid JSON.')); }
          if (!Array.isArray(rows)) return reject(new Error('Expected a list of accounts.'));
          return resolve({ rows: rows, source: 'Brand' });
        }
        if (!window.XLSX) return reject(new Error('The spreadsheet reader did not load. Reload the page and try again.'));
        var wb;
        try { wb = XLSX.read(new Uint8Array(fr.result), { type: 'array' }); }
        catch (e) { return reject(new Error('That spreadsheet could not be read.')); }
        /* the first sheet that has a Name column */
        for (var i = 0; i < wb.SheetNames.length; i++) {
          var got = sheetAccounts(wb.Sheets[wb.SheetNames[i]]);
          if (got) {
            if (!got.length) return reject(new Error('That file has no accounts in it.'));
            return resolve({ rows: got, source: base });
          }
        }
        reject(new Error('No Name column found. The first row should have headings such as Name, Address, City, State, Zip, Phone.'));
      };
      if (isSheet) fr.readAsArrayBuffer(file); else fr.readAsText(file);
    });
  }

  /* A ready-made sheet with the headings the loader looks for. */
  function downloadTemplate() {
    if (!window.XLSX) { msg('The spreadsheet tool did not load. Reload the page and try again.', 'err'); return; }
    var ws = XLSX.utils.aoa_to_sheet([
      ['Name', 'Address', 'Suite', 'City', 'State', 'Zip', 'Phone', 'Specialty', 'Website',
       'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
      ['Example Med Spa', '314 4th St', 'Ste H', 'Castle Rock', 'CO', '80104', '(303) 555-0100', 'Med spa',
       'https://www.example.com', 'Closed', '9:30am - 5:00pm', '9:30am - 5:00pm', '9:30am - 6:00pm',
       '9:30am - 4:00pm', '9:00am - 12:00pm', 'Closed']
    ]);
    ws['!cols'] = [{ wch: 28 }, { wch: 26 }, { wch: 8 }, { wch: 16 }, { wch: 6 }, { wch: 8 }, { wch: 16 }, { wch: 16 },
                   { wch: 26 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 16 }];
    var wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Accounts');
    XLSX.writeFile(wb, 'Account list template.xlsx');
  }

  function importBrandFile(file) {
    var user = window.RP_AUTH && window.RP_AUTH.user;
    var db = window.RP_DB;
    if (!user || !db) { msg('Sign in first.', 'err'); return; }

    readAccountFile(file).then(function (got) {
      var known = {}, savedByKey = {};
      ((window.RP_FIND && window.RP_FIND.all()) || []).forEach(function (c) {
        var key = (c.name || '').toLowerCase() + '|' + (c.zip || '');
        known[key] = true;
        savedByKey[key] = c;
      });

      /* An account already saved is not added again - but if the file has
         its opening hours and the saved copy's differ, the hours are
         updated, so uploading a file with hours fills them in. */
      var fresh = [], hoursUpdates = [];
      got.rows.forEach(function (raw) {
        var r = normalize(raw, got.source);
        if (!r) return;
        var k = r.name.toLowerCase() + '|' + r.zip;
        if (known[k]) {
          var c = savedByKey[k];
          if (c && r.hours && JSON.stringify(c.hours || null) !== JSON.stringify(r.hours)) {
            hoursUpdates.push({ id: c.id, name: c.name, hours: r.hours });
          }
          return;
        }
        known[k] = true;
        fresh.push(r);
      });

      var hoursNote = '';
      var updating = hoursUpdates.reduce(function (pr, u) {
        return pr.then(function (n) {
          return db.from('candidates').update({ hours: u.hours }).eq('id', u.id).select('id').then(function (res) {
            return n + ((res && !res.error && res.data && res.data.length) ? 1 : 0);
          });
        });
      }, Promise.resolve(0)).then(function (n) {
        if (n) hoursNote = ' Updated opening hours for ' + n + ' saved account' + (n === 1 ? '' : 's') + '.';
        if (hoursUpdates.length && n < hoursUpdates.length) {
          hoursNote += ' Supabase did not allow updating hours for ' + (hoursUpdates.length - n) +
                       ' (the candidates table needs an update policy; see the README).';
        }
        return n;
      });

      return updating.then(function (nUpdated) {
      if (!fresh.length) {
        msg('Nothing new in that file - all of it is already loaded.' + hoursNote, 'ok');
        if (nUpdated && window.RP_FIND && window.RP_FIND.reload) {
          return window.RP_FIND.reload().then(function () {
            if (window.RP_FIND.searchSaved) window.RP_FIND.searchSaved('Nothing new in that file - all of it is already loaded.' + hoursNote);
          });
        }
        return;
      }

      /* Rows without coordinates are looked up, the same way as accounts
         read off a website. One that cannot be placed would never show in
         a search, so it is left out and named instead. */
      var need = fresh.filter(function (r) { return r.lat == null; });
      var lookup = need.length && window.RP_FIND && window.RP_FIND.geocodeAll
        ? (msg('Locating ' + need.length + ' address' + (need.length === 1 ? '' : 'es') + '…'),
           window.RP_FIND.geocodeAll(need, function (d, n) { msg('Locating ' + d + ' of ' + n + '…'); }))
        : Promise.resolve();

      return lookup.then(function () {
        var placed = fresh.filter(function (r) { return typeof r.lat === 'number'; });
        var lost = fresh.filter(function (r) { return typeof r.lat !== 'number'; });
        if (!placed.length) {
          msg('Nothing loaded. ' + (lost.length === 1 ? 'The one new account could not be located: '
                                                     : 'None of the ' + lost.length + ' new accounts could be located: ') +
              '' + lost.slice(0, 5).map(function (r) { return r.name; }).join(', ') +
              (lost.length > 5 ? '…' : '') + '. Check that each row has a street and a city or ZIP.', 'err');
          return;
        }
        var batch = placed.map(function (r) {
          return {
            owner_id: user.id, name: r.name,
            street: r.street || null, suite: r.suite || null,
            city: r.city || null, state: r.state || null, zip: r.zip || null,
            phone: r.phone || null, website: r.website || null,
            source: r.source, specialty: r.specialty,
            hours: r.hours || {},          // the column is NOT NULL: no hours is an empty object
            lat: r.lat, lng: r.lng,
            geocode_quality: r.geocode_quality || 'from_list'
          };
        });

        var many = batch.length === 1 ? ' account' : ' accounts';
        msg('Loading ' + batch.length + many + '…');
        var chunks = [];
        for (var i = 0; i < batch.length; i += 100) chunks.push(batch.slice(i, i + 100));
        return chunks.reduce(function (pr, chunk) {
          return pr.then(function () {
            return db.from('candidates').insert(chunk).then(function (res) {
              if (res && res.error) throw new Error(res.error.message || 'the database refused it');
            });
          });
        }, Promise.resolve()).then(function () {
          var withHours = placed.filter(function (r) { return r.hours; }).length;
          var note = 'Loaded ' + batch.length + many + '.' +
            (withHours < batch.length ? ' ' + (withHours ? withHours + ' with opening hours, ' + (batch.length - withHours) + ' without.' : 'None had opening hours.') : '') +
            hoursNote;
          if (lost.length) {
            note += ' ' + lost.length + ' could not be located and ' + (lost.length === 1 ? 'was' : 'were') +
                    ' left out: ' + lost.slice(0, 5).map(function (r) { return r.name; }).join(', ') +
                    (lost.length > 5 ? '…' : '') + '.';
          }
          msg(note, lost.length ? 'warn' : 'ok');
          /* Show them: reload the list, and if a search area is set, search it
             with saved accounts on, so the new accounts land on the list and
             the route at once. */
          if (window.RP_FIND && window.RP_FIND.reload) {
            return window.RP_FIND.reload().then(function () {
              if (window.RP_FIND.searchSaved) window.RP_FIND.searchSaved(note);
            });
          }
        });
      });
      });
    }).catch(function (e) {
      var t = (e && e.message) || 'unknown error';
      msg(/^(That|Expected|No Name|The spreadsheet)/.test(t) ? t : 'Load failed: ' + t, 'err');
    });
  }

  /* ---------------- exports ---------------- */

  /* Fetch every listed site, a few at a time. Different hosts, so there
     is no reason to queue them; four lanes keeps it quick without
     leaning on the reader. */
  /* Provider searches checked in December 2026 that do not let an outside
     app read them. Reading them only costs time and returns nothing, so
     they are skipped and the note says why. */
  var CLOSED = [
    { host: /(^|\.)(evolus\.com|jeuveau\.com)$/i,
      why: 'Evolus (Jeuveau) shares its practice search only with its own website, so the app cannot read it' },
    { host: /(^|\.)restylaneusa\.com$/i,
      why: 'Galderma (Restylane) does not allow outside use of its specialist search' },
    { host: /(^|\.)realself\.com$/i,
      why: 'RealSelf refuses automated page readers' }
  ];
  function closedSite(url) {
    var h = '';
    try { h = new URL(url).hostname; } catch (e) { return null; }
    for (var i = 0; i < CLOSED.length; i++) if (CLOSED[i].host.test(h)) return CLOSED[i].why;
    return null;
  }

  function fetchAll(jobs, onProgress) {
    var sets = [], notes = [], done = 0, via = {};
    var queue = jobs.slice();
    /* pages known up front: one per plain site; a directory adds its own
       only if it has to be read as pages (see fetchDirectoryPages) */
    function pagedDir(j) { var t = j.templated ? templateFor(j.url.split('?')[0]) : null; return !!(t && t.paged); }
    prog.planned += jobs.filter(function (j) { return !closedSite(j.url) && !pagedDir(j); }).length;

    function worker() {
      var job = queue.shift();
      if (!job || halted) return Promise.resolve();
      var shut = closedSite(job.url);
      if (shut) {
        notes.push(job.source + ': ' + shut + '. Nothing was read from it');
        done++;
        if (onProgress) onProgress(done, jobs.length);
        return worker();
      }
      var read = pagedDir(job)
        ? fetchDirectory(job)
        : counted(fetchPlain(job.url)).then(function (text) { return { rows: fromPage(text, job.source), text: text }; });
      return read.then(function (res) {
        if (res.via) via[res.via] = (via[res.via] || 0) + 1;
        if (res.fellBack) via.fellBack = (via.fellBack || 0) + 1;
        if (res.rows.length) sets.push({ source: job.source, rows: res.rows });
        else {
          /* Allē's own answer of 0 providers: none there, nothing to report */
          var why = (res.via && res.total === 0) ? null : whyEmpty(res.text, job);
          if (why) notes.push(why);
        }
        if (res.note) notes.push(res.note);
      }).catch(function (e) {
        if (halted) return;                    /* stopped: not a failure of the site */
        notes.push(job.source + ': ' + ((e && e.message) || 'could not be read'));
      }).then(function () {
        done++;
        if (onProgress) onProgress(done, jobs.length);
        return worker();
      });
    }

    var lanes = [];
    for (var L = 0; L < Math.min(4, jobs.length); L++) lanes.push(worker());
    return Promise.all(lanes).then(function () { return { sets: sets, notes: notes, via: via }; });
  }

  /* ---------------- where to look: remembered ---------------- */

  /* Only the links the rep has entered are searched: nothing is filled in
     for them, and the Prollenium directory is off until ticked. What they
     enter is remembered on this computer, so it is there next time. */
  var LS_SOURCES = 'rp_find_sources_v1';

  function saveSources() {
    var sites = [];
    for (var i = 1; i <= P.slots; i++) {
      var nm = $('srcName' + i), u = $('srcUrl' + i);
      if (!nm || !u) continue;
      if (clean(nm.value) || clean(u.value)) sites.push({ name: clean(nm.value), url: clean(u.value) });
    }
    var pro = $('useProllenium');
    try {
      localStorage.setItem(LS_SOURCES, JSON.stringify({ sites: sites, prollenium: !!(pro && pro.checked) }));
    } catch (e) { /* private window: fine without it */ }
  }

  function loadSources() {
    try {
      var v = JSON.parse(localStorage.getItem(LS_SOURCES) || 'null');
      return v && typeof v === 'object' ? v : null;
    } catch (e) { return null; }
  }

  function boot() {
    if (!$('srcSlots')) return;
    var kept = loadSources();
    var sites = (kept && Array.isArray(kept.sites)) ? kept.sites.slice(0, MAX_SOURCES) : [];
    if (sites.length) sites.forEach(function (x) { addSlot(x && x.name, x && x.url); });
    else addSlot();
    var pro = $('useProllenium');
    if (pro) {
      pro.checked = !!(kept && kept.prollenium);
      pro.addEventListener('change', saveSources);
    }
    $('btnSrcAdd').addEventListener('click', function () { addSlot(); });
    $('btnBrandBrowse').addEventListener('click', function () { $('brandFile').click(); });
    if ($('btnAcctTemplate')) $('btnAcctTemplate').addEventListener('click', downloadTemplate);
    $('brandFile').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (f) importBrandFile(f);
      e.target.value = '';
    });
  }

  window.RP_SITES = {
    gather: gather,
    templateFor: templateFor,
    streetKey: streetNum,
    closedSite: closedSite,
    fetchAll: fetchAll,
    crossReference: crossReference,
    inferSpecialty: inferSpecialty,
    halt: halt,
    resume: resume,
    progress: progressText,
    shared: { get: sharedGet, put: sharedPut, off: function () { return sharedOff; } },
    parse: parse,
    looksPerson: looksPerson,
    clean: clean
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
