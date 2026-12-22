/* Reflect Route Planner — Find

   One flow: say where you are looking and what you want, pick which
   sources to look in, press the button. Saved accounts and anything read
   off the websites you listed come back in a single list, deduplicated,
   ready to drop into a route.

   The settings in step 1 drive every source - they are not a separate
   filter that happens to sit above the site list. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  var S = {
    anchor: null,     /* {label, lat, lng, precise} */
    all: [],          /* saved candidates */
    excl: [],         /* chain name patterns */
    results: [],      /* what is on screen: {row, isNew, dist, sources, conflicts, flagged, off} */
    pool: null        /* everything the last search fetched, before the filters:
                         {items, radius, remote, notes}. The filters in step 1
                         are applied to this, so changing one is instant. */
  };

  var TIER = { 1: 'Esthetician', 2: 'RN', 3: 'NP / PA-C', 4: 'MD / DO' };
  var READER_PROXY = 'https://r.jina.ai/';

  /* ---------------- helpers ---------------- */

  function clean(s) { return (s || '').replace(/\s+/g, ' ').trim(); }

  function miles(a, b) {
    var R = 3958.8, toR = Math.PI / 180;
    var dLat = (b.lat - a.lat) * toR, dLng = (b.lng - a.lng) * toR;
    var la = a.lat * toR, lb = b.lat * toR;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(la) * Math.cos(lb) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.asin(Math.sqrt(h));
  }

  /* ---------------- the way the day runs ----------------
     S.way = { a: start, b: ending point or null, key }. With "End the day"
     set to "Somewhere else", accounts are measured from the straight line
     between the start and the ending point, so the ones on the way count
     as near; otherwise from the start alone, as before. */
  function wayFlat(w) { return Math.cos(((w.a.lat + w.b.lat) / 2) * Math.PI / 180); }

  function wayDist(pt) {
    var w = S.way;
    if (!w || !w.b) return miles((w && w.a) || S.anchor, pt);
    var k = wayFlat(w);
    var bx = (w.b.lng - w.a.lng) * k, by = w.b.lat - w.a.lat;
    var px = (pt.lng - w.a.lng) * k, py = pt.lat - w.a.lat;
    var L2 = bx * bx + by * by;
    var t = L2 ? Math.max(0, Math.min(1, (px * bx + py * by) / L2)) : 0;
    return miles({ lat: w.a.lat + by * t, lng: w.a.lng + (bx * t) / k }, pt);
  }

  /* Points along the line, about `step` miles apart, at most `max`. */
  function wayPoints(step, max) {
    var w = S.way;
    if (!w || !w.b) return [w ? w.a : S.anchor];
    var n = Math.max(1, Math.ceil(miles(w.a, w.b) / step));
    if (n + 1 > max) n = max - 1;
    var pts = [];
    for (var i = 0; i <= n; i++) {
      var t = i / n;
      pts.push({ lat: w.a.lat + (w.b.lat - w.a.lat) * t, lng: w.a.lng + (w.b.lng - w.a.lng) * t });
    }
    return pts;
  }

  /* One circle holding the whole way, for the coarse state check. */
  function wayCircle(radius) {
    var w = S.way;
    if (!w || !w.b) return { c: (w && w.a) || S.anchor, r: radius };
    return { c: { lat: (w.a.lat + w.b.lat) / 2, lng: (w.a.lng + w.b.lng) / 2 }, r: miles(w.a, w.b) / 2 + radius };
  }

  var WAY_DIR_STEP = 0.8;   /* directory points, in radii apart: covers ~92% of the radius either side */
  var WAY_MAX_PTS = 10;     /* at most this many search points along one way */

  var endMemo = null;   /* { label, lat, lng } of the last ending point looked up */

  /* After ensureAnchor: decide the way. An ending point that cannot be
     found leaves the search around the start, and says so. */
  function ensureWay(a) {
    var custom = $('findEndMode').value === 'custom';
    var text = clean($('findEndAddr').value);
    if (!custom || !text) {
      S.way = { a: a, b: null, key: a.label };
      return Promise.resolve(S.way);
    }
    var got = (endMemo && endMemo.label === text) ? Promise.resolve(endMemo)
      : geocodeAnchor(text).then(function (e) { e.label = text; endMemo = e; return e; });
    return got.then(function (e) {
      S.way = { a: a, b: e, key: a.label + ' → ' + text };
      return S.way;
    }, function () {
      S.way = { a: a, b: null, key: a.label, endMissed: text };
      return S.way;
    });
  }

  /* "Ste" goes in front of a bare suite number ("905" -> "Ste 905"), not
     in front of one that already says what it is ("Ste 100", "Unit A1",
     "#400"), or uploads read "Ste Ste 100". */
  function suiteText(v) {
    var t = clean(v);
    if (!t) return '';
    return /^(ste|suite|unit|apt|bldg|building|fl|floor|rm|room|studio|#)\b|^#/i.test(t) ? t : 'Ste ' + t;
  }
  function fullAddress(c) {
    return [[c.street, suiteText(c.suite)].filter(Boolean).join(' '),
            c.city, c.state, c.zip].filter(Boolean).join(', ');
  }

  function msg(text, kind) {
    var el = $('findMsg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'note' + (kind ? ' ' + kind : '');
  }

  function db() { return window.RP_DB; }
  function me() { return window.RP_AUTH && window.RP_AUTH.user; }

  /* ---------------- anchor ---------------- */

  /* A place typed as a town and ZIP - "Denver, CO 80210" - is really the
     ZIP. A free-text lookup answers with the town's centre instead (for
     80210, downtown Denver, four miles north), which shifts every
     distance and the start of the route. With a ZIP and no street
     number, ask for the ZIP itself. A full street address is left to the
     free-text lookup, which places it exactly. */
  function zipOnly(text) {
    var zip = (String(text).match(/\b(\d{5})(?:-\d{4})?\b/) || [])[1];
    return zip && !/^\s*\d+[A-Za-z]?\s+\S/.test(text) ? zip : null;
  }

  function geocodeAnchor(text) {
    var base = 'https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=1&countrycodes=us&';
    var zip = zipOnly(text);
    function ask(query) {
      return fetch(base + query, { headers: { 'Accept': 'application/json' } }).then(function (r) { return r.json(); });
    }
    return (zip ? ask('postalcode=' + zip) : Promise.resolve(null))
      .then(function (j) { return (j && j.length) ? j : ask('q=' + encodeURIComponent(text)); })
      .then(function (j) {
        if (!j || !j.length) throw new Error('not found');
        var hit = j[0], ad = hit.address || {};
        return {
          label: hit.display_name, lat: parseFloat(hit.lat), lng: parseFloat(hit.lon),
          precise: !!(ad.house_number && ad.road)
        };
      });
  }

  function ensureAnchor() {
    var text = clean($('findAnchor').value);
    if (!text) return Promise.reject(new Error('Type where you want to search, or use your current location.'));
    if (S.anchor && S.anchor.label === text) return Promise.resolve(S.anchor);
    return geocodeAnchor(text).then(function (a) {
      a.label = text;
      S.anchor = a;
      return a;
    }).catch(function () { throw new Error('Could not find "' + text + '".'); });
  }

  function useMyLocation() {
    if (!navigator.geolocation) { msg('This browser cannot share a location.', 'err'); return; }
    msg('Getting your location…');
    navigator.geolocation.getCurrentPosition(function (pos) {
      S.anchor = { label: 'Current location', lat: pos.coords.latitude, lng: pos.coords.longitude, precise: true };
      $('findAnchor').value = 'Current location';
      msg('Anchored on your current location.', 'ok');
      if (S.pool) runSearch();                   // every distance changed: search from here
    }, function () { msg('Could not get your location. Type an address instead.', 'err'); },
    { enableHighAccuracy: true, timeout: 10000 });
  }

  /* ---------------- saved accounts ---------------- */

  function loadAll() {
    if (!db() || !me()) return Promise.resolve();
    return db().from('candidates')
      .select('id,name,street,suite,city,state,zip,phone,website,source,specialty,cert_tier,clinicians,hours,lat,lng,is_chain,status')
      .eq('status', 'active')
      .then(function (res) {
        S.all = (res && res.data) ? res.data : [];
        /* Accounts saved with no specialty (website finds saved before the
           name rule, uploads without a Specialty column) get one from the
           name for filtering here. The saved record is not changed. */
        S.all.forEach(function (c) {
          if ((!c.specialty || !c.specialty.length) && window.RP_SITES) {
            c.specialty = window.RP_SITES.inferSpecialty(c.name);
            c._specGuess = true;                 /* from the name only: a directory's own label may replace it */
          }
        });
        $('savedCount').textContent = '(' + S.all.length + ')';
        renderSaved();
        return db().from('exclusions').select('name_pattern');
      })
      .then(function (res) {
        S.excl = ((res && res.data) || []).map(function (r) {
          return (r.name_pattern || '').toLowerCase();
        }).filter(Boolean);
      });
  }

  function isChain(c) {
    if (c.is_chain) return true;
    var n = (c.name || '').toLowerCase();
    for (var i = 0; i < S.excl.length; i++) if (n.indexOf(S.excl[i]) >= 0) return true;
    return false;
  }

  function params() {
    return {
      radius: parseFloat($('findRadius').value) || 5,
      minTier: $('findTier').value ? parseInt($('findTier').value, 10) : null,
      day: $('findDay').value,
      mustBeOpen: $('findOpen').checked,
      hideChains: $('findChains').checked,
      specs: Array.prototype.slice.call(document.querySelectorAll('#findSpecs input:checked'))
                  .map(function (i) { return i.value; })
    };
  }

  /* ---------------- the day of the route ---------------- */

  var DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  var DAY_LONG = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday',
                   fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };

  /* The date the route is for: the next date that falls on the chosen
     day, counting today. Tuesday picked on a Friday is next Tuesday. */
  function routeDateFor(day) {
    var want = DAY_KEYS.indexOf(day);
    if (want < 0) return null;
    var d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + ((want - d.getDay() + 7) % 7));
    return d;
  }
  function isoDate(d) {
    return d ? d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' +
               ('0' + d.getDate()).slice(-2) : null;
  }
  function showDayDate() {
    var el = $('findDayDate'), d = routeDateFor($('findDay').value);
    if (!el) return;
    el.textContent = d ? 'Route for ' + d.toLocaleDateString(undefined,
      { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) : '';
  }

  /* Closed that day, by the account's own listed hours: the day is listed
     as closed, or other days are listed and this one is not. "Contact for
     hours" (null) and no hours at all are unknown, not closed. The same
     rule the Route page uses. */
  function closedOn(c, day) {
    var h = c && c.hours;
    if (!day || !h || typeof h !== 'object' || !Object.keys(h).length) return false;
    var iv = h[day];
    if (iv === null) return false;
    return !Array.isArray(iv) || !iv.length;
  }

  /* Copies of one saved practice: same address (house number, street,
     suite, ZIP) and the same name or the same phone. "One Facial
     Aesthetics and Spa" and "One Facial Aesthetics & Spa" at 1300 E Bridge
     St are one practice; two different names at one address are not. */
  function savedName(n) {
    return String(n || '').toLowerCase().replace(/&/g, ' and ')
      .replace(/\b(llc|pllc|inc|pc|ltd|the)\b/g, ' ').replace(/[^a-z0-9]/g, '');
  }
  function savedAddr(c) {
    var st = window.RP_SITES ? window.RP_SITES.streetKey(c.street || '') : clean(c.street).toLowerCase();
    var su = String(c.suite || '').toLowerCase().replace(/\b(suite|ste|unit|apt)\b|[#.\s]/g, '');
    var z = (String(c.zip || '').match(/\d{5}/) || [''])[0];
    return st && z ? st + '|' + su + '|' + z : '';
  }
  function fullness(c) {
    return ((c.hours && Object.keys(c.hours).length) ? 4 : 0) + (c.phone ? 2 : 0) + ((c.specialty || []).length ? 1 : 0);
  }
  function groupSaved(list) {
    var byAddr = {}, groups = [];
    list.forEach(function (c) {
      var ak = savedAddr(c), g = null;
      if (ak) {
        var nk = savedName(c.name), ph = String(c.phone || '').replace(/\D/g, '').slice(-10);
        (byAddr[ak] || []).some(function (x) {
          if (x.nk === nk || (ph.length === 10 && x.ph.indexOf(ph) >= 0)) { g = x; return true; }
          return false;
        });
        if (!g) { g = { nk: nk, ph: [], list: [] }; (byAddr[ak] = byAddr[ak] || []).push(g); groups.push(g); }
        if (ph.length === 10) g.ph.push(ph);
      } else {
        g = { list: [] }; groups.push(g);
      }
      g.list.push(c);
    });
    /* Same address and suite, and one name inside the other: "The Luxe
       Room" and "The Luxe Room Denver"; "Lisa Gieseke DO", "Defy Medical
       Spa" and "Lisa Gieseke DO (Defy Medical Spa)". Groups at one address
       are joined until nothing more joins; unrelated names stay apart. */
    function names(g) { return g.list.map(function (c) { return savedName(c.name); }).filter(function (n) { return n.length >= 6; }); }
    function related(g, h) {
      var a = names(g), b = names(h);
      return a.some(function (x) { return b.some(function (y) { return x.indexOf(y) >= 0 || y.indexOf(x) >= 0; }); });
    }
    Object.keys(byAddr).forEach(function (ak) {
      var at = byAddr[ak], joined = true;
      while (joined && at.length > 1) {
        joined = false;
        for (var i = 0; i < at.length && !joined; i++) {
          for (var j = i + 1; j < at.length && !joined; j++) {
            if (related(at[i], at[j])) {
              at[i].list = at[i].list.concat(at[j].list);
              at[i].ph = at[i].ph.concat(at[j].ph);
              groups.splice(groups.indexOf(at[j]), 1);
              at.splice(j, 1);
              joined = true;
            }
          }
        }
      }
    });
    groups.forEach(function (g) {
      g.rep = g.list.reduce(function (best, c) { return fullness(c) > fullness(best) ? c : best; }, g.list[0]);
    });
    return groups;
  }

  /* No specialty anywhere: a Specialty filter keeps it, marked. */
  function specUnknown(c) {
    return !((c && c.specialty) || []).length && document.querySelectorAll('#findSpecs input:checked').length > 0;
  }

  /* Applied to saved accounts and to anything read off a website alike. */
  function passes(c, p, dist) {
    if (p.hideChains && isChain(c)) return false;
    if (p.minTier && (!c.cert_tier || c.cert_tier < p.minTier)) return false;
    if (p.mustBeOpen) {
      var iv = (c.hours || {})[p.day];
      if (!Array.isArray(iv) || !iv.length) return false;
    }
    /* Only an account known to be another specialty is left out. One whose
       specialty is not listed anywhere stays in, marked, so the rep
       decides: a directory or a name often does not say. */
    if (p.specs.length) {
      var tags = c.specialty || [];
      if (tags.length && !p.specs.some(function (w) { return tags.indexOf(w) >= 0; })) return false;
    }
    if (dist != null && dist > p.radius) return false;
    return true;
  }

  /* ---------------- geocoding what came off the sites ---------------- */

  /* A row read off a web page has no coordinates, so the radius could not
     be applied to it - which would leave the settings in step 1 only half
     connected. Look each one up, and insist on a house number: a result
     that falls back to a town centre is worse than no result, because it
     lands the stop in the middle of a city and quietly bends the route. */
  /* Two sources, strongest first.

     The US Census geocoder has authoritative street-level data for US
     addresses and only answers when it matches a real one - it never
     falls back to a town centre, which is the failure that puts a stop
     miles from where it belongs. OpenStreetMap is thinner on suburban
     commercial addresses: of ten read off a directory, five had no house
     number in OSM and all five resolved exactly through the Census.

     Census blocks cross-origin calls, so it goes through the same reader
     the websites use. */
  var CENSUS = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress' +
               '?benchmark=Public_AR_Current&format=json&address=';

  function viaCensus(q) {
    return fetch(READER_PROXY + CENSUS + encodeURIComponent(q))
      .then(function (r) { return r.text(); })
      .then(function (t) {
        var m = t.match(/"x"\s*:\s*(-?[\d.]+)\s*,\s*"y"\s*:\s*([\d.-]+)/);
        if (!m) return null;
        return { lat: parseFloat(m[2]), lng: parseFloat(m[1]) };
      })
      .catch(function () { return null; });
  }

  function viaOSM(q) {
    var url = 'https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=1&countrycodes=us&q=' +
              encodeURIComponent(q);
    return fetch(url, { headers: { 'Accept': 'application/json' } })
      .then(function (x) { return x.json(); })
      .then(function (j) {
        if (!j || !j.length) return null;
        var ad = j[0].address || {};
        if (!ad.house_number || !ad.road) return null;   /* a centroid, not an address */
        return { lat: parseFloat(j[0].lat), lng: parseFloat(j[0].lon) };
      })
      .catch(function () { return null; });
  }

  var jsonpN = 0;

  /* The Census geocoder answers JSONP, which sidesteps the cross-origin
     rule without a proxy. */
  function jsonp(url) {
    return new Promise(function (resolve, reject) {
      var cb = '__rpGeo' + (++jsonpN);
      var sc = document.createElement('script');
      var settled = false;

      function cleanup() {
        try { delete window[cb]; } catch (e) { window[cb] = undefined; }
        if (sc.parentNode) sc.parentNode.removeChild(sc);
      }
      window[cb] = function (data) { settled = true; cleanup(); resolve(data); };
      sc.onerror = function () { if (!settled) { cleanup(); reject(new Error('lookup failed')); } };
      sc.src = url + '&callback=' + cb;
      document.head.appendChild(sc);
      setTimeout(function () { if (!settled) { cleanup(); reject(new Error('timed out')); } }, 12000);
    });
  }

  /* Census first: it is the authoritative US address file and it either
     matches a real street address or returns nothing, so there is no
     centroid to guard against. OpenStreetMap is missing house numbers for
     a lot of suburban commercial addresses - 8775 E Orchard Rd and 5889 S
     Greenwood Plaza Blvd are both absent from it and both exact here. */
  function geocodeCensus(q) {
    var url = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress' +
              '?benchmark=Public_AR_Current&format=json&address=' + encodeURIComponent(q);
    return jsonp(url).then(function (d) {
      var m = d && d.result && d.result.addressMatches;
      if (!m || !m.length) return null;
      var c = m[0].coordinates;
      return { lat: c.y, lng: c.x, quality: 'census' };
    }).catch(function () { return null; });
  }

  /* Fallback, with the house-number guard: a result without one is a road
     or town centroid, which puts the stop in the wrong place entirely. */
  function geocodeOSM(q) {
    var url = 'https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=1&countrycodes=us&q=' +
              encodeURIComponent(q);
    return fetch(url, { headers: { 'Accept': 'application/json' } })
      .then(function (x) { return x.json(); })
      .then(function (j) {
        if (!j || !j.length) return null;
        var ad = j[0].address || {};
        if (!ad.house_number || !ad.road) return null;
        return { lat: parseFloat(j[0].lat), lng: parseFloat(j[0].lon), quality: 'house_number' };
      })
      .catch(function () { return null; });
  }

  /* ---- remembered lookups (this computer), so a second search is quick ---- */
  function memo(key) {
    var box = {};
    try { box = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch (e) { box = {}; }
    return {
      has: function (k) { return Object.prototype.hasOwnProperty.call(box, k); },
      get: function (k) { return box[k]; },
      set: function (k, v) {
        box[k] = v;
        try { localStorage.setItem(key, JSON.stringify(box)); } catch (e) { /* full or private: fine */ }
      }
    };
  }
  var addrMemo = memo('rp_geo_addr_v1');   // full address -> {lat,lng,quality}
  var zipMemo = memo('rp_geo_zip_v1');     // ZIP -> {lat,lng} or null
  var revMemo = memo('rp_geo_state_v1');   // rounded point -> state code or ''

  /* Positions found by anyone are shared too (RP_SITES.shared, the
     shared_cache table): an address or ZIP another rep's search looked up
     is not looked up again. Read before a batch of lookups; new finds are
     saved in one go a moment later. Misses are never shared. */
  var GEO_KEEP_MS = 180 * 24 * 60 * 60 * 1000;
  var geoQueue = [], geoTimer = null;
  function sharedApi() { return window.RP_SITES && window.RP_SITES.shared; }
  function shareLater(key, value) {
    if (!sharedApi()) return;
    geoQueue.push({ key: key, value: value });
    clearTimeout(geoTimer);
    geoTimer = setTimeout(function () {
      var batch = geoQueue; geoQueue = [];
      var api = sharedApi();
      if (api && batch.length) api.put(batch);
    }, 1500);
  }
  function rememberAddr(k, hit) { addrMemo.set(k, hit); shareLater('geo|' + k, hit); }
  function goodPt(v) { return v && typeof v.lat === 'number' && typeof v.lng === 'number' && isFinite(v.lat) && isFinite(v.lng); }

  function prefetchAddrs(rows) {
    var api = sharedApi(), ks = [];
    if (!api) return Promise.resolve();
    rows.forEach(function (r) {
      var q = addrQuery(r), k = q.toLowerCase();
      if (q && !addrMemo.has(k) && ks.indexOf(k) < 0) ks.push(k);
    });
    if (!ks.length) return Promise.resolve();
    return api.get(ks.map(function (k) { return 'geo|' + k; }), GEO_KEEP_MS).then(function (got) {
      Object.keys(got).forEach(function (key) { if (goodPt(got[key])) addrMemo.set(key.slice(4), got[key]); });
    });
  }
  function prefetchZips(zips) {
    var api = sharedApi();
    var ks = zips.filter(function (z) { return z && !zipMemo.has(z); });
    if (!api || !ks.length) return Promise.resolve();
    return api.get(ks.map(function (z) { return 'zip|' + z; }), GEO_KEEP_MS).then(function (got) {
      Object.keys(got).forEach(function (key) { if (goodPt(got[key])) zipMemo.set(key.slice(4), got[key]); });
    });
  }

  var STATE_NAMES = {
    AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
    CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia',
    HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas',
    KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts',
    MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
    NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico',
    NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma',
    OR: 'Oregon', PA: 'Pennsylvania', PR: 'Puerto Rico', RI: 'Rhode Island', SC: 'South Carolina',
    SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia',
    WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming'
  };
  var STATE_BY_NAME = {};
  Object.keys(STATE_NAMES).forEach(function (k) { STATE_BY_NAME[STATE_NAMES[k].toLowerCase()] = k; });
  function stateCode(v) {
    var t = clean(v);
    if (!t) return '';
    if (STATE_NAMES[t.toUpperCase()]) return t.toUpperCase();
    return STATE_BY_NAME[t.toLowerCase()] || '';
  }

  function pause(ms) { return new Promise(function (go) { setTimeout(go, ms); }); }

  /* Which state a point is in (OpenStreetMap, one call a second). */
  function stateAt(lat, lng) {
    var k = lat.toFixed(2) + ',' + lng.toFixed(2);
    if (revMemo.has(k)) return Promise.resolve({ code: revMemo.get(k), asked: false });
    var url = 'https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=5&lat=' + lat + '&lon=' + lng;
    return fetch(url, { headers: { 'Accept': 'application/json' } })
      .then(function (x) { return x.json(); })
      .then(function (j) {
        var ad = (j && j.address) || {};
        var iso = String(ad['ISO3166-2-lvl4'] || '');
        var code = /^US-[A-Z]{2}$/.test(iso) ? iso.slice(3) : stateCode(ad.state);
        if (ad.country_code && ad.country_code !== 'us') code = '';
        revMemo.set(k, code);
        return { code: code, asked: true };
      })
      .catch(function () { return { code: '', asked: true }; });
  }

  /* The states the search circle reaches: the centre and eight points on
     its edge. Five miles round Denver is Colorado alone; the same circle
     in Kansas City takes in Kansas and Missouri both. */
  function statesInCircle(a, radius) {
    var pts = [[a.lat, a.lng]];
    for (var b = 0; b < 360; b += 45) {
      var rad = b * Math.PI / 180;
      pts.push([a.lat + (radius / 69) * Math.cos(rad),
                a.lng + (radius / (69 * Math.max(0.2, Math.cos(a.lat * Math.PI / 180)))) * Math.sin(rad)]);
    }
    var found = {}, i = 0;
    function next() {
      if (i >= pts.length || S.stop) return Promise.resolve(Object.keys(found));
      var p = pts[i++];
      return stateAt(p[0], p[1]).then(function (res) {
        if (res.code) found[res.code] = true;
        return res.asked ? pause(1100).then(next) : next();
      });
    }
    return next();
  }

  /* The middle of a ZIP code (OpenStreetMap, one call a second). */
  function zipPoint(zip) {
    if (zipMemo.has(zip)) return Promise.resolve({ pt: zipMemo.get(zip), asked: false });
    var url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&postalcode=' + zip;
    return fetch(url, { headers: { 'Accept': 'application/json' } })
      .then(function (x) { return x.json(); })
      .then(function (j) {
        var pt = (j && j.length) ? { lat: parseFloat(j[0].lat), lng: parseFloat(j[0].lon) } : null;
        zipMemo.set(zip, pt);
        if (goodPt(pt)) shareLater('zip|' + zip, pt);
        return { pt: pt, asked: true };
      })
      .catch(function () { return { pt: null, asked: true }; });
  }

  /* A site that hands over its whole list (a national locator) can send
     thousands of providers with no map position. Looking every one up
     takes the best part of an hour and almost all are then dropped as too
     far. So narrow first, cheapest step first:
       1. state: keep the states the search circle reaches (instant once
          those are known);
       2. ZIP: look up each ZIP once and drop providers whose ZIP is well
          outside the radius (ten miles of slack, as a ZIP can be large);
       3. only then look up the full addresses that are left.
     A short list skips straight to step 3. */
  var NARROW_FROM = 25;

  function narrowBeforeLocating(rows, a, radius) {
    if (rows.length <= NARROW_FROM) return Promise.resolve({ rows: rows, dropped: 0 });
    var total = rows.length;
    msg('Checking which of ' + total + ' providers are in reach…');
    var circ = wayCircle(radius);            /* the start alone, or the whole way */
    return statesInCircle(circ.c, circ.r).then(function (states) {
      var keep = rows;
      if (states.length) {
        keep = rows.filter(function (r) {
          var st = stateCode(r.state) || stateFromZip(r.zip);
          return !st || states.indexOf(st) >= 0;      // no state given: the ZIP step decides
        });
      }
      if (keep.length <= NARROW_FROM || S.stop) return keep;

      var zips = [];
      keep.forEach(function (r) { var z = zip5(r.zip); if (z && zips.indexOf(z) < 0) zips.push(z); });
      var near = {}, i = 0;
      var zipsShared = prefetchZips(zips);
      function next() {
        if (i >= zips.length || S.stop) return Promise.resolve();
        var z = zips[i++];
        msg('Checking ZIP codes near ' + (S.anchor.label || 'the search') + ': ' + i + ' of ' + zips.length + '…');
        return zipPoint(z).then(function (res) {
          near[z] = !res.pt || wayDist(res.pt) <= radius + 10;   // unknown ZIP: let the address decide
          return res.asked ? pause(1100).then(next) : next();
        });
      }
      return zipsShared.then(next).then(function () {
        return keep.filter(function (r) {
          var z = zip5(r.zip);
          return !z || near[z] !== false;
        });
      });
    }).then(function (kept) {
      return { rows: kept, dropped: total - kept.length };
    });
  }

  function zip5(z) { var m = String(z || '').match(/\b(\d{5})\b/); return m ? m[1] : ''; }

  /* A ZIP's state from its first three digits, for a row that gives a ZIP
     but no state. USPS ranges; anything not covered returns ''. */
  var ZIP3 = [
    [5, 5, 'NY'], [6, 9, 'PR'], [10, 27, 'MA'], [28, 29, 'RI'], [30, 38, 'NH'], [39, 49, 'ME'],
    [50, 59, 'VT'], [60, 69, 'CT'], [70, 89, 'NJ'], [100, 149, 'NY'], [150, 196, 'PA'],
    [197, 199, 'DE'], [200, 205, 'DC'], [206, 219, 'MD'], [220, 246, 'VA'], [247, 268, 'WV'],
    [270, 289, 'NC'], [290, 299, 'SC'], [300, 319, 'GA'], [320, 349, 'FL'], [350, 369, 'AL'],
    [370, 385, 'TN'], [386, 397, 'MS'], [398, 399, 'GA'], [400, 427, 'KY'], [430, 459, 'OH'],
    [460, 479, 'IN'], [480, 499, 'MI'], [500, 528, 'IA'], [530, 549, 'WI'], [550, 567, 'MN'],
    [570, 577, 'SD'], [580, 588, 'ND'], [590, 599, 'MT'], [600, 629, 'IL'], [630, 658, 'MO'],
    [660, 679, 'KS'], [680, 693, 'NE'], [700, 715, 'LA'], [716, 729, 'AR'], [730, 749, 'OK'],
    [750, 799, 'TX'], [800, 816, 'CO'], [820, 831, 'WY'], [832, 838, 'ID'], [840, 847, 'UT'],
    [850, 865, 'AZ'], [870, 884, 'NM'], [885, 885, 'TX'], [889, 898, 'NV'], [900, 961, 'CA'],
    [967, 968, 'HI'], [970, 979, 'OR'], [980, 994, 'WA'], [995, 999, 'AK']
  ];
  function stateFromZip(z) {
    var d = zip5(z);
    if (!d) return '';
    var n = parseInt(d.slice(0, 3), 10);
    for (var i = 0; i < ZIP3.length; i++) if (n >= ZIP3[i][0] && n <= ZIP3[i][1]) return ZIP3[i][2];
    return '';
  }

  function geocodeRow(r) {
    /* A street with no town or ZIP is not enough to place a pin. Asking
       anyway returns the nearest road of that name, which is how a stop
       ends up miles from the real address and quietly bends the route. */
    if (!r.street || (!r.city && !r.zip)) return Promise.resolve(false);

    /* Leave the suite out - "10881 West Asbury Ave Ste 200, Lakewood, CO"
       finds nothing, the same line without it resolves exactly. */
    var q = [r.street, r.city, r.state, r.zip].filter(Boolean).join(', ');

    var known = addrMemo.has(q.toLowerCase());
    return (known ? Promise.resolve(addrMemo.get(q.toLowerCase())) : geocodeCensus(q).then(function (hit) {
      return hit || geocodeOSM(q);
    }).then(function (hit) {
      if (hit) rememberAddr(q.toLowerCase(), hit);   // a miss may be a passing failure: ask again next time
      return hit;
    })).then(function (hit) {
      if (!hit) return false;
      r.lat = hit.lat; r.lng = hit.lng; r.geocode_quality = hit.quality;
      return true;
    });
  }

  /* Census needs no throttle; OpenStreetMap asks for one call a second.
     Stops early when the rep presses Stop: what is not located by then is
     left out, the same as an address that cannot be found. */
  function geocodeAll(rows, onProgress) {
    var i = 0;
    var ready = prefetchAddrs(rows);
    function next() {
      if (i >= rows.length || S.stop) return Promise.resolve();
      var r = rows[i++];
      if (onProgress) onProgress(i, rows.length);
      var known = addrMemo.has(addrQuery(r).toLowerCase());   /* remembered: no lookup, no pause */
      return geocodeRow(r).then(function () {
        return known ? next() : new Promise(function (go) { setTimeout(go, 250); }).then(next);
      });
    }
    return ready.then(next);
  }

  /* ---------------- brand directories ---------------- */

  /* Prollenium's locator answers only a cross-origin POST, which a page
     cannot make, so it goes through the reader function. The anchor and
     radius are handed straight to it - the same ones that build the BOTOX
     search URL. */
  function fetchProllenium(anchorPt, radius) {
    var cfg = window.RP_CONFIG || {};
    if (!cfg.FETCH_FN) return Promise.resolve(null);

    return fetch(cfg.FETCH_FN, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': cfg.SUPABASE_KEY,
        'Authorization': 'Bearer ' + cfg.SUPABASE_KEY
      },
      body: JSON.stringify({
        prollenium: { lat: anchorPt.lat, lng: anchorPt.lng, radius: radius }
      })
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var hit = ((d && d.results) || []).filter(function (x) { return x.url === 'prollenium'; })[0];
        if (!hit) return null;
        if (!hit.ok || !hit.rows.length) {
          return { error: hit.error || 'Prollenium returned nothing.' };
        }
        return { source: 'Prollenium directory', rows: hit.rows };
      })
      .catch(function (e) {
        return { error: 'Prollenium: ' + ((e && e.message) || 'could not be reached') };
      });
  }

  /* Xtresse's provider map loads its whole list from one address, with a
     map position for every provider, and allows this page to read it. So
     an Xtresse link is not read as a web page (2,000+ rows with no
     positions, each needing an address lookup). The list is fetched
     directly and the search point filters it at once.

     The positions are Xtresse's own pins, and some sit miles from the
     address they list (checked against the Census geocoder: most within
     half a mile, a few 4 to 15 miles off). So the pins only pick the
     candidates, with XT_SLACK miles to spare, and each candidate's
     address is then looked up so the distance and the route use the
     address the rep drives to. A pin is used only when the address
     cannot be found. */
  var XT_URL = 'https://app.xtresse.com/api/locations';
  var XT_SLACK = 20;
  var XT_SOURCE = 'Xtresse directory';

  /* "3195 Blake Street, Suite 102, Denver, Colorado, United States, 80205" */
  function xtAddress(text) {
    var p = String(text || '').split(',').map(clean).filter(Boolean);
    var out = { street: '', suite: '', city: '', state: '', zip: '' };
    if (p.length && /^\d{5}(-\d{4})?$/.test(p[p.length - 1])) out.zip = p.pop().slice(0, 5);
    if (p.length && /^(united states|usa|us)$/i.test(p[p.length - 1])) p.pop();
    if (p.length >= 3) {
      out.state = stateCode(p.pop()) || '';
      out.city = p.pop();
      out.street = p.shift();
      out.suite = p.join(', ');
    } else if (p.length) {
      out.street = p.join(', ');          /* too short to split: kept, the pin places it */
    }
    return out;
  }

  function xtPhone(v) {
    var d = String(v || '').replace(/\D/g, '');
    if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
    return d.length === 10 ? d : '';
  }

  function fetchXtresse(anchorPt, radius) {
    S.xtAbort = window.AbortController ? new AbortController() : null;
    return fetch(XT_URL, { headers: { 'Accept': 'application/json' }, signal: S.xtAbort ? S.xtAbort.signal : undefined })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (j) {
        var list = j && j.data;
        if (!Array.isArray(list) || !list.length) return { error: 'Xtresse: the provider list came back empty' };
        var rows = [];
        list.forEach(function (x) {
          var g = (x && x.geo_coordinates) || {};
          var pin = { lat: parseFloat(g.latitude), lng: parseFloat(g.longitude) };
          if (!isFinite(pin.lat) || !isFinite(pin.lng)) return;
          if (wayDist(pin) > radius + XT_SLACK) return;
          var ad = xtAddress(x.address);
          var name = clean(x.location_name);
          if (!name) return;
          rows.push({
            name: name, street: ad.street, suite: ad.suite, city: ad.city, state: ad.state, zip: ad.zip,
            phone: xtPhone(x.phone_number), website: clean(x.location_website),
            hours: {}, lat: null, lng: null, _pin: pin
          });
        });
        return { source: XT_SOURCE, rows: rows, total: list.length };
      })
      .catch(function (e) {
        return { error: 'Xtresse: ' + ((e && e.message) || 'could not be reached') };
      });
  }

  /* Look up a short list of addresses quickly: Census asks for no
     throttle, so several at once; OpenStreetMap (one a second) only for
     the few Census misses. Whatever is still not found takes its pin. */
  var XT_LANES = 6, XT_OSM_MAX = 15;

  function addrQuery(r) {
    if (!r.street || (!r.city && !r.zip)) return '';
    return [r.street, r.city, r.state, r.zip].filter(Boolean).join(', ');
  }

  function locateFast(rows, onProgress) {
    var queue = rows.slice(), done = 0, misses = [], pins = 0;
    function put(r, hit) { r.lat = hit.lat; r.lng = hit.lng; r.geocode_quality = hit.quality; }

    function worker() {
      if (S.stop) return Promise.resolve();
      var r = queue.shift();
      if (!r) return Promise.resolve();
      var q = addrQuery(r), k = q.toLowerCase();
      var look = !q ? Promise.resolve(null)
        : addrMemo.has(k) ? Promise.resolve(addrMemo.get(k))
        : geocodeCensus(q).then(function (hit) { if (hit) rememberAddr(k, hit); return hit; });
      return look.then(function (hit) {
        done++;
        if (onProgress) onProgress(done, rows.length);
        if (hit) put(r, hit);
        else if (q) misses.push(r);
        return worker();
      });
    }

    return prefetchAddrs(rows).then(function () {
      var lanes = [];
      for (var L = 0; L < Math.min(XT_LANES, rows.length); L++) lanes.push(worker());
      return Promise.all(lanes);
    }).then(function () {
      var tryOsm = misses.slice(0, XT_OSM_MAX), i = 0;
      function next() {
        if (i >= tryOsm.length || S.stop) return Promise.resolve();
        var r = tryOsm[i++], q = addrQuery(r);
        return geocodeOSM(q).then(function (hit) {
          if (hit) { rememberAddr(q.toLowerCase(), hit); put(r, hit); }
          return pause(1100).then(next);
        });
      }
      return next();
    }).then(function () {
      if (S.stop) return { pins: 0 };
      rows.forEach(function (r) {
        if (typeof r.lat !== 'number' && r._pin) { put(r, { lat: r._pin.lat, lng: r._pin.lng, quality: r._pinQ || 'xtresse_pin' }); pins++; }
        delete r._pin; delete r._pinQ;
      });
      return { pins: pins };
    });
  }

  /* ---------------- the one button ---------------- */

  function hostOf(u) {
    try { return new URL(/^https?:/i.test(u) ? u : 'https://' + u).hostname; } catch (e) { return ''; }
  }

  /* Stop: shown while a search is running. Whatever has been located by
     then is listed; the rest is left out. */
  function stopBtn(on) {
    var b = $('btnFindStop');
    if (b) b.classList.toggle('hide', !on);
  }

  /* A saved account found again on a website keeps what it has; only what
     it lacks is filled in from the website: opening hours (none saved),
     phone, and specialty when none was saved (a guess from the name gives
     way to a directory's own label). Changed in memory at once, so the
     list and the route use it, and saved to the account. */
  function hasHours(h) { return !!(h && typeof h === 'object' && Object.keys(h).length); }
  function fillBlanks(saved, web) {
    if (!saved || !web || !saved.id) return null;
    var patch = null;
    function set(k, v) { (patch = patch || {})[k] = v; saved[k] = v; }
    if (!hasHours(saved.hours) && hasHours(web.hours)) set('hours', web.hours);
    if (!String(saved.phone || '').replace(/\D/g, '') && String(web.phone || '').replace(/\D/g, '').length >= 10) set('phone', web.phone);
    var webSpec = (!web._specGuess && web.specialty && web.specialty.length) ? web.specialty.slice() : null;
    if (webSpec && (!saved.specialty || !saved.specialty.length || saved._specGuess)) { set('specialty', webSpec); delete saved._specGuess; }
    return patch;
  }
  function saveFills(fills) {
    var refused = 0;
    fills.reduce(function (pr, f) {
      return pr.then(function () {
        return Promise.resolve(db().from('candidates').update(f.patch).eq('id', f.id).select('id')).then(function (res) {
          if (!res || res.error || !res.data || !res.data.length) refused++;
        }, function () { refused++; });
      });
    }, Promise.resolve()).then(function () {
      if (!refused) return;
      var el = $('findMsg');
      if (el) el.textContent += ' · Supabase did not allow saving the filled-in details for ' + refused +
        ' (the candidates table needs an update policy; see the README); they are used for this search only';
    });
  }

  function runSearch() {
    var btn = $('btnFindSearch');
    clearTimeout(researchTimer);                         // a search now replaces one waiting to start
    if (S.searching) { S.searchAgain = true; return; }   // finish this one, then search again
    /* the anchor text drives the directories' own search URLs */
    var jobs = window.RP_SITES
      ? window.RP_SITES.gather({ location: clean($('findAnchor').value),
                                 radius: parseFloat($('findRadius').value) || 5 })
      : [];
    var wantSaved = $('useSaved').checked;

    var wantPro = $('useProllenium') && $('useProllenium').checked;

    /* The Revanesse/Prollenium page is a search box: read as a web page it
       holds no providers. A link to it is taken as "search Prollenium", the
       directory's own search by area and radius. */
    var proByLink = false;
    jobs = jobs.filter(function (j) {
      if (/(^|\.)(revanesse|prollenium)\.com/i.test(hostOf(j.url))) { proByLink = true; return false; }
      return true;
    });
    if (proByLink) wantPro = true;

    /* An Xtresse link: its provider list is fetched directly and filtered
       by the search point (see fetchXtresse), not read as a web page. */
    var xtJobs = [];
    jobs = jobs.filter(function (j) {
      if (/(^|\.)xtresse\.com$/i.test(hostOf(j.url))) { xtJobs.push(j); return false; }
      return true;
    });
    if (!wantSaved && !jobs.length && !wantPro && !xtJobs.length) {
      msg('Pick somewhere to look — your saved accounts, Prollenium, or a website.', 'err'); return;
    }
    /* Nothing typed and no GPS fix: point at the box, not just a line of
       text under the button that is easy to miss. */
    if (!clean($('findAnchor').value) && !(S.anchor && S.anchor.label === 'Current location')) {
      var box = $('findAnchor');
      box.classList.add('invalid');
      box.scrollIntoView({ block: 'center', behavior: 'smooth' });
      box.focus();
      msg('Type where you want to search, or use your current location.', 'err');
      return;
    }

    btn.disabled = true;
    S.searching = true;
    S.stop = false;
    S.stopReading = false;
    S.phase = 'reading';
    if (window.RP_SITES) window.RP_SITES.resume();
    stopBtn(true);
    msg('Looking up that location…');

    ensureAnchor().then(ensureWay).then(function (way) {
      var a = way.a;
      if (!a.precise) {
        msg('Matched a wide area — ' + a.label + '. A town or street address gives a tighter cluster.', 'warn');
      }
      var radius = parseFloat($('findRadius').value) || 5;

      /* Along the way: a directory (BOTOX, JUVEDERM) searches a circle
         around one place, so it is asked at points along the line, close
         enough that the circles cover the line and almost all of the
         radius either side of it. Plain pages are read once. */
      var runJobs = jobs, dirPts = null;
      /* a directory is asked around a map point (Allē takes the point
         itself); around the start unless the day ends elsewhere */
      jobs.forEach(function (j) {
        if (j.templated) { j.pt = { lat: a.lat, lng: a.lng }; j.radius = radius; }
      });
      if (way.b) {
        dirPts = wayPoints(WAY_DIR_STEP * radius, WAY_MAX_PTS);
        way.points = 0;                      /* said in the note only when a directory used them */
        runJobs = [];
        jobs.forEach(function (j) {
          var tpl = j.templated && window.RP_SITES.templateFor(j.url.split('?')[0]);
          if (!tpl) { runJobs.push(j); return; }
          way.points = dirPts.length;
          dirPts.forEach(function (pt, i) {
            var loc = (i === 0 && a.label !== 'Current location') ? a.label
              : (i === dirPts.length - 1) ? way.b.label
              : pt.lat.toFixed(4) + ',' + pt.lng.toFixed(4);
            runJobs.push({ source: j.source, url: tpl.build({ location: loc, radius: radius }), templated: true,
                           pt: { lat: pt.lat, lng: pt.lng }, radius: radius });
          });
        });
      }

      var siteWork = runJobs.length
        ? (msg('Reading ' + runJobs.length + ' site search' + (runJobs.length === 1 ? '' : 'es') + '…'),
           window.RP_SITES.fetchAll(runJobs, function (d, n) {
             var pg = window.RP_SITES.progress();
             msg('Read ' + d + ' of ' + n + ' site searches' + (pg ? ' · ' + pg : '') + '…');
           }))
        : Promise.resolve({ sets: [], notes: [] });

      var proWork = !wantPro ? Promise.resolve(null)
        : !way.b ? fetchProllenium(a, radius)
        : (function () {
            /* Prollenium takes any radius: circles a little wider than the
               radius, 1.5 radii apart, cover the line and the full radius. */
            var pts = wayPoints(1.5 * radius, WAY_MAX_PTS);
            return Promise.all(pts.map(function (pt) { return fetchProllenium(pt, radius * 1.25); })).then(function (all) {
              var rows = [], err = null;
              all.forEach(function (x) { if (x && x.rows) rows = rows.concat(x.rows); else if (x && x.error) err = x.error; });
              return rows.length ? { source: 'Prollenium directory', rows: rows } : (err ? { error: err } : null);
            });
          })();

      /* Xtresse: list, filter by the pins, look up the few addresses left.
         If the list cannot be had, the link is read as a page instead. */
      var xtWork = !xtJobs.length ? Promise.resolve(null) : fetchXtresse(a, radius).then(function (xt) {
        if (S.stop || S.stopReading) return null;    /* stopped: no fallback reading */
        if (!xt.rows) {
          return window.RP_SITES.fetchAll(xtJobs).then(function (fb) {
            fb.notes.unshift(xt.error + '; the link was read as a web page instead');
            return { fallback: fb };
          });
        }
        var n = xt.rows.length;
        msg('Xtresse: ' + n + ' of ' + xt.total + ' providers are near ' + (a.label || 'the search') + '. Checking their addresses…');
        return locateFast(xt.rows, function (d, t) {
          msg('Xtresse: checking address ' + d + ' of ' + t + '…');
        }).then(function (loc) {
          var note = 'Xtresse: ' + xt.total + ' providers in its list, ' + n + ' near enough to check';
          if (loc.pins) note += '; ' + loc.pins + ' placed by Xtresse\'s map pin because the address could not be found';
          return { set: xt, note: note };
        });
      });

      return Promise.all([siteWork, proWork, xtWork]).then(function (both) {
        S.phase = 'locating';
        var out = both[0];
        var pro = both[1];
        var xt = both[2];
        var via = out.via || {}, direct = (via.alle || 0) + (via.shared || 0);
        if (direct) {
          out.notes.push('directories read directly from Allē' +
            (via.shared ? ' (' + via.shared + ' of ' + direct + ' search point' + (direct === 1 ? '' : 's') + ' from shared memory)' : ''));
        }
        if (xt && xt.set) { out.sets.push(xt.set); out.notes.push(xt.note); }
        else if (xt && xt.fallback) {
          out.sets = out.sets.concat(xt.fallback.sets);
          out.notes = out.notes.concat(xt.fallback.notes);
        }
        if (pro && pro.rows) {
          /* Prollenium's pins do not always match the address it lists:
             Specialty Dripps is pinned 1.4 mi from 80210 with a Highlands
             Ranch address 12 mi away. The address is what the rep drives
             to, so the pin is set aside and the address looked up, the
             same as a row read off a website. */
          pro.rows.forEach(function (r) {
            if (r.street && (r.city || r.zip)) { r.lat = null; r.lng = null; }
          });
          out.sets.push(pro);
        }
        else if (pro && pro.error) out.notes.push(pro.error);
        return out;
      });
    }).then(function (fetched) {
      var p = params(), out = [];
      var pendingGeo = [], mergedSets = null, notes = fetched.notes;

      /* Every saved account goes into the pool with its distance, filters
         or not: the filters are applied afterwards, so loosening one later
         brings accounts back without searching again. */
      /* Saved accounts always go into the pool; "My saved accounts" decides
         whether the ones no website found are shown (see inPlay), so
         ticking or unticking it updates the list at once. */
      /* A practice saved more than once (copies made before duplicates
         were caught) is listed once, so the route does not visit the same
         door twice. The fullest copy stands for the group; every copy's id
         points to it, so a website match on any copy finds it. */
      var savedItem = {};
      groupSaved(S.all.filter(function (c) { return typeof c.lat === 'number' && typeof c.lng === 'number'; }))
        .forEach(function (g) {
          var c = g.rep, srcs = [];
          g.list.forEach(function (x) {
            /* a saved source can hold several names joined with " + " */
            String(x.source || 'saved').split(/\s*\+\s*/).forEach(function (n) {
              if (n && srcs.indexOf(n) < 0) srcs.push(n);
            });
          });
          var item = { row: c, isNew: false, dist: wayDist(c), sources: srcs,
                       conflicts: [], flagged: '', onlySaved: true, copies: g.list.length };
          g.list.forEach(function (x) { if (x.id) savedItem[x.id] = item; });
          out.push(item);
        });

      if (fetched.sets.length) {
        /* Rows read off websites carry no specialty unless a directory
           labelled them. Fill it from the name the way uploads are, so the
           Specialty filter has something to go on. What stays empty is
           "not listed": shown and marked, not hidden (see passes). */
        fetched.sets.forEach(function (set) {
          set.rows.forEach(function (r) {
            if (!r.specialty || !r.specialty.length) { r.specialty = window.RP_SITES.inferSpecialty(r.name); r._specGuess = true; }
          });
        });
        /* Always compared with the saved list, ticked or not: a practice
           already saved is never treated as new and saved a second time. */
        var merged = window.RP_SITES.crossReference(fetched.sets, S.all);
        pendingGeo = merged.filter(function (m) {
          return !m.match && typeof m.row.lat !== 'number' && (m.row.street || m.row.zip);
        }).map(function (m) { return m.row; });
        mergedSets = merged;
      }

      return { p: p, out: out, merged: mergedSets, geo: pendingGeo, notes: notes, savedItem: savedItem };
    }).then(function (stage) {
      if (!stage) return;
      var p = stage.p, out = stage.out, notes = stage.notes || [];

      if (proByLink) notes.push('the Revanesse link was searched with the Prollenium directory');
      var radius = parseFloat($('findRadius').value) || 5;
      var outOfReach = 0;

      /* Rows from a directory search (BOTOX, JUVEDERM) were already limited
         to this area by the directory, so they skip the state and ZIP
         narrowing and are looked up several at a time. */
      var quick = stage.geo.filter(function (r) { return r._quick; });
      var slow = stage.geo.filter(function (r) { return !r._quick; });
      quick.forEach(function (r) { r._near = true; });
      var fast = quick.length
        ? (msg('Checking ' + quick.length + ' directory address' + (quick.length === 1 ? '' : 'es') + '…'),
           locateFast(quick, function (d, n) { msg('Checking directory address ' + d + ' of ' + n + '…'); }))
        : Promise.resolve();

      return fast.then(function () { return narrowBeforeLocating(slow, S.anchor, radius); }).then(function (nar) {
        outOfReach = nar.dropped;
        var todo = nar.rows;
        nar.rows.forEach(function (r) { r._near = true; });
        return todo.length
          ? (msg('Locating ' + todo.length + ' address' + (todo.length === 1 ? '' : 'es') + ' near ' +
                 (S.anchor.label || 'the search') + '…'),
             geocodeAll(todo, function (d, n) { msg('Locating ' + d + ' of ' + n + ' near ' + (S.anchor.label || 'the search') + '…'); }))
          : null;
      }).then(function () {
        /* A website row with no map position cannot be measured, so it
           cannot be said to be near. It is left out (and counted), never
           listed as if it were in reach or sent to the route. */
        var unplaced = 0, fills = [];
        (stage.merged || []).forEach(function (m) {
          if (m.match) {
            /* Already saved: the saved copy is listed (never a second, new
               copy), shown whether or not "My saved accounts" is ticked,
               because a website found it, with that website as a source. */
            var item = m.match.id && stage.savedItem[m.match.id];
            if (item) {
              item.onlySaved = false;
              m.sources.forEach(function (src) { if (item.sources.indexOf(src) < 0) item.sources.push(src); });
              var patch = fillBlanks(item.row, m.row);
              if (patch) fills.push({ id: item.row.id, patch: patch });
            }
            return;
          }
          if (typeof m.row.lat !== 'number' || typeof m.row.lng !== 'number') {
            if (m.row._near || !stage.geo.length || stage.geo.indexOf(m.row) < 0) unplaced++;
            return;
          }
          out.push({
            row: m.row, isNew: true, dist: wayDist(m.row),
            sources: m.sources, conflicts: m.conflicts || [], flagged: m.flagged || ''
          });
        });
        if (outOfReach) notes.push(outOfReach + ' website provider' + (outOfReach === 1 ? ' was' : 's were') +
                                   ' in other states or ZIP codes out of reach');
        if (unplaced) notes.push(unplaced + ' could not be located and ' + (unplaced === 1 ? 'was' : 'were') + ' left out');
        if (fills.length) {
          var nh = fills.filter(function (f) { return f.patch.hours; }).length;
          notes.push(fills.length + ' saved account' + (fills.length === 1 ? '' : 's') + ' filled in from the directories' +
                     (nh ? ' (' + nh + ' with opening hours)' : ''));
          saveFills(fills);
        }
        if (S.stop) notes.push('stopped early: anything not located by then was left out');
        else if (S.stopReading) notes.push('stopped reading early: the providers read by then are listed; search again to read the rest');

      out.sort(function (a, b) {
        if (a.dist == null) return 1;
        if (b.dist == null) return -1;
        return a.dist - b.dist;
      });
      /* A search that re-ran because a setting changed keeps your ticks:
         an account you unticked stays unticked if it turns up again. */
      if (S.pool) {
        var wasOff = {};
        S.pool.items.forEach(function (r) { if (r.off) wasOff[rowKey(r)] = true; });
        out.forEach(function (r) { if (wasOff[rowKey(r)]) r.off = true; });
      }
      /* Say how the area was searched; one line per thing, however many
         search points said it. */
      if (S.way.b) {
        notes.unshift('searched along the way from ' + S.way.a.label + ' to ' + S.way.b.label +
                      (S.way.points ? ' (' + S.way.points + ' search points for the directories)' : '') +
                      '; distances are from that line');
        var capSeen = {};
        notes = notes.filter(function (n) {
          var m = n.match(/^(.*?): \d+ providers in this area; the first (\d+) were read/);
          if (!m) return true;
          if (capSeen[m[1]]) return false;
          capSeen[m[1]] = true;
          return true;
        }).map(function (n) {
          return n.replace(/: \d+ providers in this area; the first (\d+) were read/,
                           ': more than $1 providers near at least one search point; the first $1 there were read');
        });
      } else if (S.way.endMissed) {
        notes.unshift('could not find the ending point "' + S.way.endMissed + '", so the search is around the start only');
      }
      notes = notes.filter(function (n, i) { return notes.indexOf(n) === i; });

      S.pool = {
        items: out,
        way: S.way.key,                          // the start, or start → ending point, searched
        along: !!S.way.b,
        radius: p.radius,                        // how far out the websites were searched
        remote: jobs.length > 0 || !!wantPro || xtJobs.length > 0,   // whether anything came from outside
        notes: notes
      };
      applyFilters();
      });
    }).catch(function (e) {
      msg((e && e.message) || 'Something went wrong.', 'err');
    }).then(function () {
      btn.disabled = false;
      S.searching = false;
      S.phase = null;
      stopBtn(false);
      if (S.searchAgain) { S.searchAgain = false; runSearch(); }   // a change came in meanwhile
    });
  }

  /* ---------------- filters, live ---------------- */

  /* Radius, licence, specialty, chains and the open-that-day check are
     applied to what the last search fetched, so changing one updates the
     list at once - and the route follows, the same as unticking a row.
     Accounts the filters hide keep their tick, so loosening a filter
     brings them back as they were. */
  /* A saved account no website found this search is shown only while
     "My saved accounts" is ticked. */
  function inPlay(r) { return !r.onlySaved || $('useSaved').checked; }

  function applyFilters() {
    if (!S.pool) return;
    var p = params();
    S.results = S.pool.items.filter(function (r) { return inPlay(r) && passes(r.row, p, r.dist); });
    render();

    var out = S.results, notes = S.pool.notes || [];
    var nNew = out.filter(function (x) { return x.isNew; }).length;
    var dayCap = parseInt($('findMaxStops').value, 10) || 15;
    var parts = [out.length + (out.length === 1 ? ' account' : ' accounts')];
    /* Only accounts within reach count as hidden: the far side of the
       state is not "hidden", it is just not near here. */
    var hidden = S.pool.items.filter(function (r) {
      return inPlay(r) && (r.dist == null || r.dist <= p.radius) && !passes(r.row, p, r.dist);
    }).length;
    if (hidden) parts.push(hidden + ' hidden by the filters');
    if (p.specs.length) {
      var unk = out.filter(function (x) { return specUnknown(x.row); }).length;
      if (unk) parts.push(unk + ' shown with specialty not listed');
    }
    if (out.length > dayCap) parts.push('a route takes the ' + dayCap + ' closest');
    if (nNew) parts.push(nNew + ' new from websites');
    if (notes.length) parts.push(notes.join(' · '));
    var lead = S.loadNote ? S.loadNote + ' ' : '';
    S.loadNote = '';
    msg(lead + parts.join(' — '), notes.length || /left out/.test(lead) ? 'warn' : 'ok');

    if (out.length) scheduleReplan(0);       // nothing ticked? the planner empties the day
    else { window.RP_APP.clearRoute(); routeMsg(''); setViewRoute(false); }
  }

  /* The same account across two searches: saved ones by id, the rest by
     name and ZIP. Used to keep what you unticked when the search re-runs. */
  function rowKey(r) {
    return r.row.id ? 'id:' + r.row.id
                    : 'n:' + clean(r.row.name).toLowerCase() + '|' + (r.row.zip || '');
  }

  /* A filter changed. Most of the time that is a quick re-filter. Two
     things need the search itself run again: a radius wider than the one
     the websites were searched with (there may be accounts out there that
     were never fetched), and a new "Search around" (every distance
     changes). Those run on their own, after a short pause so typing or
     stepping through radius values runs one search, not several. */
  var researchTimer = null;

  function filtersChanged(e) {
    if (!S.pool) return;                         // nothing searched yet: settings wait for Find accounts
    var id = e && e.target && e.target.id;
    var p = params();
    var anchorMoved = id === 'findAnchor';
    var reachGrew = p.radius > S.pool.radius && S.pool.remote;
    if (anchorMoved || reachGrew) {
      msg(anchorMoved ? 'Searching around the new place…' : 'Searching further out…');
      clearTimeout(researchTimer);
      researchTimer = setTimeout(function () { runSearch(); }, 600);
      return;
    }
    applyFilters();
  }

  /* ---------------- results ---------------- */

  function render() {
    var body = $('findBody'), wrap = $('findResults'), empty = $('findEmpty');
    var miHead = $('findMiHead');
    if (miHead) {
      var along = !!(S.pool && S.pool.along);
      miHead.textContent = along ? 'Mi off route' : 'Mi';
      miHead.title = along ? 'Miles from the straight line between the start and the ending point' : 'Miles from the start';
    }
    body.textContent = '';

    if (!S.results.length) {
      /* the heading must change too, or it keeps the last search's count */
      $('findCount').textContent = '0 accounts found';
      wrap.classList.add('hide');
      empty.classList.remove('hide');
      empty.textContent = S.all.length
        ? 'Nothing matched. Widen the radius, or loosen the filters.'
        : 'No saved accounts yet — load a brand list, or add a website above.';
      return;
    }
    empty.classList.add('hide');
    wrap.classList.remove('hide');

    var dayKey = $('findDay').value;
    S.results.forEach(function (r, idx) {
      var tr = document.createElement('tr');
      var shut = closedOn(r.row, dayKey);
      tr.className = (r.isNew ? 'row-new' : '') + (shut ? ' row-closed' : '');

      function td(content, cls) {
        var c = document.createElement('td');
        if (content && content.nodeType) c.appendChild(content);
        else c.textContent = content == null ? '' : String(content);
        if (cls) c.className = cls;
        tr.appendChild(c);
        return c;
      }

      var cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = !r.off && !shut;
      cb.setAttribute('data-idx', String(idx));
      /* A closed account cannot go on the route, so its box is locked.
         Its own tick is kept: pick a day it is open and it comes back. */
      if (shut) {
        cb.disabled = true;
        cb.title = 'Closed on ' + DAY_LONG[dayKey] + 's, so it is left off the route';
      }
      cb.addEventListener('change', function () { r.off = !cb.checked; scheduleReplan(); });
      td(cb);

      td(r.dist == null ? '—' : r.dist.toFixed(1));

      /* names read off a web page land wrong sometimes - fix them here */
      if (r.isNew) {
        var inp = document.createElement('input');
        inp.className = 'name-edit';
        inp.value = r.row.name || '';
        inp.addEventListener('change', function () { r.row.name = clean(inp.value); scheduleReplan(); });
        td(inp);
      } else {
        td(r.row.name);
      }

      td(fullAddress(r.row));
      td(r.row.cert_tier ? TIER[r.row.cert_tier] : 'unverified', r.row.cert_tier ? '' : 'muted');
      td(r.row.phone || '');
      td((r.isNew ? r.sources.length + '× ' : '') + r.sources.join(', '), 'muted');

      var notes = [];
      if (r.isNew) notes.push('new');
      if (shut) notes.push('Closed on ' + DAY_LONG[dayKey] + 's, left off the route');
      if (r.flagged) notes.push(r.flagged);
      if (specUnknown(r.row)) notes.push('specialty not listed');
      if (r.copies > 1) notes.push('saved ' + r.copies + ' times; delete the extra copies in Manage');
      (r.conflicts || []).forEach(function (c) { var t = c.field + ': "' + c.a + '" vs "' + c.b + '"'; if (notes.indexOf(t) < 0) notes.push(t); });
      td(notes.join('; '), (notes.length > 1 || shut) ? 'warn-text' : 'muted');

      /* Saved accounts can be deleted. A row read off a website this search
         is not saved yet, so there is nothing to delete: untick it instead. */
      if (!r.isNew && r.row.id) {
        var del = document.createElement('button');
        del.type = 'button';
        del.className = 'icon-btn sm';
        del.textContent = 'Delete';
        del.title = 'Delete this account from your saved accounts';
        del.addEventListener('click', function () { deleteAccount(r, del); });
        td(del);
      } else {
        td('');
      }

      body.appendChild(tr);
    });

    $('findCount').textContent = S.results.length +
      (S.results.length === 1 ? ' account found' : ' accounts found');
  }

  /* ---------------- saved accounts: list and delete ---------------- */

  /* Removes the account from Supabase for good, then from the list, the
     manager and the route. Supabase answers a delete it is not allowed to
     make with no error and no rows, so the deleted row is asked for back:
     no row back means nothing was deleted, and the account stays. Past
     routes keep their own copy of each stop, so they are not affected. */
  function deleteSaved(id, name, btn, say) {
    name = name || 'this account';
    say = say || msg;
    if (!window.confirm('Delete "' + name + '" from your saved accounts?\n\n' +
                        'It is removed from Supabase and cannot be undone. Past routes are not affected.')) return;
    if (!me() || !db()) { say('Sign in first.', 'err'); return; }

    if (btn) btn.disabled = true;
    say('Deleting "' + name + '"…');
    db().from('candidates').delete().eq('id', id).select('id')
      .then(function (res) {
        if (res && res.error) throw new Error(res.error.message || 'Supabase refused it');
        if (!res || !res.data || !res.data.length) {
          throw new Error('Supabase did not delete it. The candidates table needs a delete policy ' +
                          'for signed-in users (see "Deleting saved accounts" in the README).');
        }
        S.all = S.all.filter(function (c) { return c.id !== id; });
        $('savedCount').textContent = '(' + S.all.length + ')';
        renderSaved();
        var onList = S.results.some(function (x) { return x.row.id === id; });
        if (S.pool) S.pool.items = S.pool.items.filter(function (x) { return x.row.id !== id; });
        S.results = S.results.filter(function (x) { return x.row.id !== id; });
        say('Deleted "' + name + '".', 'ok');
        if (onList) {
          render();
          if (S.results.length) scheduleReplan(0);
          else { window.RP_APP.clearRoute(); routeMsg(''); setViewRoute(false); }
        }
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        say('Could not delete "' + name + '": ' + ((e && e.message) || 'unknown error'), 'err');
      });
  }

  function deleteAccount(r, btn) { deleteSaved(r.row.id, r.row.name, btn); }

  /* Every saved account, filtered as you type, each with Delete. Lets a
     wrong or unwanted account go without searching around it first. */
  function savedNote(text, kind) {
    var el = $('savedNote');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'note' + (kind ? ' ' + kind : '');
  }

  function renderSaved() {
    var body = $('savedBody');
    if (!body || $('savedPanel').classList.contains('hide')) return;
    var q = clean($('savedFilter').value).toLowerCase();
    var list = S.all.filter(function (c) {
      if (!q) return true;
      return [c.name, c.street, c.city, c.zip].join(' ').toLowerCase().indexOf(q) >= 0;
    }).sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || '')); });

    body.innerHTML = '';
    list.forEach(function (c) {
      var tr = document.createElement('tr');
      function td(t, cls) {
        var cell = document.createElement('td');
        if (cls) cell.className = cls;
        if (t instanceof Node) cell.appendChild(t); else cell.textContent = t;
        tr.appendChild(cell);
      }
      td(c.name || '(no name)');
      td(fullAddress(c));
      td(c.source || 'saved', 'muted');
      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'icon-btn sm';
      del.textContent = 'Delete';
      del.addEventListener('click', function () { deleteSaved(c.id, c.name, del, savedNote); });
      td(del);
      body.appendChild(tr);
    });
    if (!S.all.length) savedNote('No saved accounts yet. Upload a file or find accounts on websites to add some.');
    else if (!list.length) savedNote('No saved account matches "' + q + '".');
    else if (!/^(Deleted|Deleting|Could not)/.test($('savedNote').textContent)) {
      savedNote(q ? list.length + ' of ' + S.all.length + ' saved accounts' : S.all.length + ' saved accounts');
    }
  }

  /* View route only does something once there is a route. */
  function setViewRoute(on) {
    var b = $('btnFindView');
    if (b) b.disabled = !on;
  }

  /* ---------------- the route follows this list ---------------- */

  /* Ticked rows are the day. There is no button to press: every change
     on this page - ticking or unticking an account, renaming one, the
     start time, calls in the day, where the day ends, the timing - asks
     for a fresh plan, and Route and Map follow. Changes are gathered for
     a moment first, so ticking several boxes in a row plans once. */
  var replanTimer = null;

  function routeMsg(text, kind) {
    var el = $('findRouteMsg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'note' + (kind ? ' ' + kind : '');
  }

  function scheduleReplan(delay) {
    if (!S.results.length) return;             // nothing found yet - nothing to plan
    clearTimeout(replanTimer);
    routeMsg('Updating the route…');
    replanTimer = setTimeout(planFromFind, delay == null ? 700 : delay);
  }

  /* The day is the ticked rows, less any that are closed on the route's
     day: those are flagged in the list and never planned. */
  function picked() {
    var d = $('findDay').value;
    return S.results.filter(function (r) { return !r.off && !closedOn(r.row, d); });
  }

  function planFromFind() {
    var day = picked();
    var app = window.RP_APP;

    var dayKey = $('findDay').value;
    var shutN = S.results.filter(function (r) { return !r.off && closedOn(r.row, dayKey); }).length;
    var shutText = shutN + ' ticked account' + (shutN === 1 ? ' is' : 's are') + ' closed on ' +
                   (DAY_LONG[dayKey] || 'that day') + ' and left off the route.';

    if (!day.length) {
      app.clearRoute();
      setViewRoute(false);
      routeMsg(shutN ? 'Every ticked account is closed on ' + (DAY_LONG[dayKey] || 'that day') +
                       ', so there is no route. Pick another day, or tick other accounts.'
                     : 'No accounts ticked, so there is no route. Tick accounts to plan one.', 'warn');
      return;
    }

    var endMode = $('findEndMode').value;
    var endAddr = clean($('findEndAddr').value);
    if (endMode === 'custom' && !endAddr) {
      routeMsg('Type where the day should end, or switch back to "Back where I started".', 'err');
      return;
    }

    /* A search can turn up a hundred accounts; a day holds about fifteen.
       Results are sorted by distance, so keeping the first N keeps the
       tight cluster these routes are built on rather than a sprawl. Untick
       one of those and the next closest moves up into the day. */
    var cap = parseInt($('findMaxStops').value, 10) || 15;
    var trimmed = 0;
    if (day.length > cap) {
      trimmed = day.length - cap;
      day = day.slice(0, cap);
    }

    /* Anything found on a website is saved to the account list on the way
       through, so a site only has to be read once. Each row is saved once,
       however many times the day is re-planned. */
    var fresh = day.filter(function (r) { return r.isNew && !r.saved; });
    var user = me();
    var save = (fresh.length && user && db())
      ? (fresh.forEach(function (r) { r.saved = true; }),
         db().from('candidates').insert(fresh.map(function (r) {
          return {
            owner_id: user.id, name: r.row.name,
            street: r.row.street || null, suite: r.row.suite || null,
            city: r.row.city || null, state: r.row.state || null, zip: r.row.zip || null,
            phone: r.row.phone || null,
            website: r.row.website || null,
            hours: (r.row.hours && Object.keys(r.row.hours).length) ? r.row.hours : {},   // NOT NULL column: none is {}
            specialty: r.row.specialty || [],
            lat: (typeof r.row.lat === 'number') ? r.row.lat : null,
            lng: (typeof r.row.lng === 'number') ? r.row.lng : null,
            geocode_quality: r.row.geocode_quality || null,
            source: r.sources.join(' + ')
          };
        })).then(function (res) {
          if (res && res.error) fresh.forEach(function (r) { r.saved = false; });
          else loadAll();
        }))
      : Promise.resolve();
    save.catch(function () { fresh.forEach(function (r) { r.saved = false; }); });

    /* The start is wherever "Search around" says now, which may have been
       edited since the search ran. */
    ensureAnchor().then(function (a) {
      app.setStops(day.map(function (r) {
        return {
          key: rowKey(r),
          name: r.row.name, address: fullAddress(r.row), phone: r.row.phone || '',
          lat: r.row.lat, lng: r.row.lng,
          hours: r.row.hours || null, website: r.row.website || ''
        };
      }));
      return app.planWith({
        startAddr: clean($('findAnchor').value) || 'Current location',
        startLat: a.lat,
        startLng: a.lng,
        startTime: $('findStartTime').value || '09:00',
        roundTrip: endMode === 'start',
        endAddr: endMode === 'custom' ? endAddr : '',
        routeDay: $('findDay').value,
        routeDate: isoDate(routeDateFor($('findDay').value)),
        orderMode: $('findOrder').value
      });
    }).then(function (res) {
      if (!res || res.superseded) return;        // a newer change is already being planned
      if (!res.ok) { routeMsg('Route not updated: ' + res.error, 'err'); return; }
      setViewRoute(true);
      var r = res.route;
      var n = r.items.length;
      var mins = Math.round(r.finishMin) % 1440, h = Math.floor(mins / 60), m = mins % 60;
      var finish = ((h % 12) || 12) + ':' + (m < 10 ? '0' : '') + m + (h < 12 ? ' AM' : ' PM');
      var parts = ['Route updated: ' + n + ' stop' + (n === 1 ? '' : 's') + ', finishing ' + finish + '.'];
      if (shutN) parts.push(shutText);
      if (trimmed) parts.push(trimmed + ' ticked account' + (trimmed === 1 ? '' : 's') +
                              ' further out left off to keep to ' + cap + ' calls.');
      var missing = day.length - n;
      if (missing > 0) parts.push(missing + ' address' + (missing === 1 ? '' : 'es') +
                                  ' could not be located and ' + (missing === 1 ? 'is' : 'are') + ' not in the route.');
      routeMsg(parts.join(' '), (trimmed || shutN || missing > 0) ? 'warn' : 'ok');
    }).catch(function (e) {
      routeMsg('Route not updated: ' + ((e && e.message) || 'something went wrong.'), 'err');
    });
  }

  /* ---------------- excel ---------------- */

  /* The found list, in the shape the route sheets have always taken, with
     the search that produced it written across the top so the file still
     makes sense a month later. */
  /* ---------------- excel ---------------- */

  /* The ticked accounts as a spreadsheet, in the column order these route
     lists have always used. Chains are already excluded upstream; this is
     what you would hand a rep. */
  /* One Excel file for the day. The first sheet is what was asked for: the
     route in one column, in the order it is driven, and every account found
     in a second column beside it, nearest first, each with why it is or is
     not on the route. The details follow on their own sheets. */
  function exportExcel() {
    if (!S.results.length) { msg('Nothing to export yet. Find accounts first.', 'err'); return; }
    if (typeof XLSX === 'undefined') { msg('Spreadsheet library did not load. Reload the page.', 'err'); return; }

    var p = params();
    var app = window.RP_APP;
    var snap = app && app.routeSnapshot ? app.routeSnapshot() : null;
    var dayKey = $('findDay').value;
    var dayLong = DAY_LONG[dayKey] || 'that day';

    /* which Find row is which stop: by row key, or by name and address
       for a route opened from Past routes */
    var byKey = {}, byName = {};
    function nameKey(n, a) { return clean(n).toLowerCase() + '|' + clean(a).toLowerCase(); }
    (snap ? snap.stops : []).forEach(function (st) {
      if (st.key) byKey[st.key] = st.seq;
      byName[nameKey(st.name, st.address)] = st.seq;
    });
    function stopFor(r) {
      var k = rowKey(r);
      if (byKey[k] != null) return byKey[k];
      var n = byName[nameKey(r.row.name, fullAddress(r.row))];
      return n != null ? n : null;
    }
    function statusFor(r, seq) {
      if (seq != null) return 'Stop ' + seq;
      if (closedOn(r.row, dayKey)) return 'Closed on ' + dayLong + 's';
      if (r.off) return 'Unticked';
      if (!snap) return 'Ticked (no route planned)';
      if (snap.saved) return 'Not on this route';
      return 'Left off: further out';
    }

    var listed = S.results.map(function (r) {
      var seq = stopFor(r);
      return { r: r, seq: seq, status: statusFor(r, seq) };
    });

    /* ---- sheet 1: the two columns ---- */
    var title = snap
      ? 'Route' + (snap.dateText ? ' for ' + snap.dateText : '') + ' from ' + snap.startLabel +
        ', leaving ' + snap.startTime + ', finishing ' + snap.finishTime +
        (snap.totalMiles !== '' ? ', ' + snap.totalMiles + ' mi' : '')
      : 'No route planned yet: tick accounts to plan one.';
    var aoa = [
      [title],
      [],
      ['Stop', "Today's route (visit order)", '', 'All accounts found (nearest first)', 'On the route?']
    ];
    var stops = snap ? snap.stops : [];
    var n = Math.max(stops.length, listed.length);
    for (var i = 0; i < n; i++) {
      var st = stops[i], it = listed[i];
      aoa.push([
        st ? st.seq : '', st ? st.name : '', '',
        it ? it.r.row.name || '' : '', it ? it.status : ''
      ]);
    }
    var ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 6 }, { wch: 44 }, { wch: 3 }, { wch: 44 }, { wch: 24 }];
    var wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Route');

    /* ---- sheet 2: each stop in full, in visit order ---- */
    if (snap) {
      var det = [['Stop', 'Arrive', 'Leave', 'Account', 'Address', 'Phone',
                  'Hours ' + (snap.dayName || ''), 'Website', 'Drive (min)', 'Miles']];
      det.push(['Start', '', snap.startTime, snap.startLabel, '', '', '', '', '', '']);
      stops.forEach(function (st) {
        det.push([st.seq, st.arrive, st.depart, st.name, st.address, st.phone,
                  st.hours, st.website, st.drive, st.miles]);
      });
      det.push([snap.roundTrip ? 'Back to start' : 'End', snap.finishTime, '', snap.endLabel,
                '', '', '', '', snap.lastDrive, snap.lastMiles]);
      det.push([]);
      det.push(['Total', '', '', '', '', '', '', '', snap.totalDrive, snap.totalMiles]);
      var ws2 = XLSX.utils.aoa_to_sheet(det);
      ws2['!cols'] = [{ wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 36 }, { wch: 40 }, { wch: 15 },
                      { wch: 26 }, { wch: 30 }, { wch: 11 }, { wch: 7 }];
      XLSX.utils.book_append_sheet(wb, ws2, 'Route details');
    }

    /* ---- sheet 3: every account found, in full ---- */
    var all = [['#', 'Account', 'On the route?', 'Address', 'Suite', 'City', 'State', 'Zip', 'Phone',
                'Specialty', 'Licence', 'Licensed clinician', 'Source', 'Miles', 'Website', 'Notes']];
    listed.forEach(function (x, i) {
      var c = x.r.row, notes = [];
      if (x.r.isNew) notes.push('new');
      if (x.r.flagged) notes.push(x.r.flagged);
      if (!(c.specialty || []).length) notes.push('specialty not listed');
      if (x.r.copies > 1) notes.push('saved ' + x.r.copies + ' times');
      (x.r.conflicts || []).forEach(function (k) { var t = k.field + ': "' + k.a + '" vs "' + k.b + '"'; if (notes.indexOf(t) < 0) notes.push(t); });
      all.push([
        i + 1, c.name || '', x.status, c.street || '', c.suite || '', c.city || '', c.state || '',
        c.zip || '', c.phone || '', (c.specialty || []).join(', '),
        c.cert_tier ? TIER[c.cert_tier] : 'unverified', c.clinicians || '', x.r.sources.join(' + '),
        x.r.dist == null ? '' : +x.r.dist.toFixed(1), c.website || '', notes.join('; ')
      ]);
    });
    var ws3 = XLSX.utils.aoa_to_sheet(all);
    ws3['!cols'] = [{ wch: 4 }, { wch: 36 }, { wch: 22 }, { wch: 30 }, { wch: 8 }, { wch: 16 }, { wch: 6 },
                    { wch: 7 }, { wch: 15 }, { wch: 22 }, { wch: 13 }, { wch: 24 }, { wch: 26 }, { wch: 7 },
                    { wch: 30 }, { wch: 40 }];
    XLSX.utils.book_append_sheet(wb, ws3, 'All accounts');

    /* ---- sheet 4: what the list was built from ---- */
    var about = [
      ['Searched around', S.anchor ? S.anchor.label : ''],
      ['Ending point', (S.pool && S.pool.along && S.way && S.way.b) ? S.way.b.label + ' (accounts along the way; miles are from the line between the two)' : 'back where the day started'],
      ['Within', p.radius + ' miles'],
      ['Minimum licence', p.minTier ? TIER[p.minTier] + ' or above' : 'any, including unverified'],
      ['Specialty', p.specs.length ? p.specs.join(', ') : 'any'],
      ['Day of the route', $('findDay').options[$('findDay').selectedIndex].text +
                           (snap && snap.dateText ? ' (' + snap.dateText + ')' : '')],
      ['National chains', p.hideChains ? 'excluded' : 'included'],
      ['Calls in the day', $('findMaxStops').value],
      ['Accounts found', String(listed.length)],
      ['Stops on the route', String(stops.length)],
      ['Built', new Date().toLocaleString()]
    ];
    var ws4 = XLSX.utils.aoa_to_sheet([['Search', 'Setting']].concat(about));
    ws4['!cols'] = [{ wch: 22 }, { wch: 50 }];
    XLSX.utils.book_append_sheet(wb, ws4, 'How this was built');

    var where = (S.anchor && S.anchor.label ? S.anchor.label : 'accounts')
      .split(',')[0].replace(/[^A-Za-z0-9 ]/g, '').trim() || 'accounts';
    var d = new Date();
    var stamp = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
                String(d.getDate()).padStart(2, '0');
    XLSX.writeFile(wb, where + ' route and accounts ' + stamp + '.xlsx');
    msg('Exported the route (' + stops.length + ' stops) and all ' + listed.length + ' accounts found.', 'ok');
  }

  /* ---------------- wiring ---------------- */

  function boot() {
    if (!$('tab-find')) return;

    $('btnFindLocate').addEventListener('click', useMyLocation);
    $('btnFindSearch').addEventListener('click', runSearch);
    $('btnFindView').addEventListener('click', function () { window.RP_APP.showTab('route'); });
    $('findAnchor').addEventListener('input', function () { $('findAnchor').classList.remove('invalid'); });
    $('btnManageSaved').addEventListener('click', function () {
      var panel = $('savedPanel'), open = panel.classList.toggle('hide') === false;
      $('btnManageSaved').textContent = open ? 'Close' : 'Manage';
      savedNote('');
      if (open) { renderSaved(); $('savedFilter').focus(); }
    });
    $('savedFilter').addEventListener('input', function () { savedNote(''); renderSaved(); });
    $('btnFindExport').addEventListener('click', exportExcel);

    $('findEndMode').addEventListener('change', function () {
      $('findEndWrap').classList.toggle('hide', this.value !== 'custom');
    });

    $('btnFindAll').addEventListener('click', function () {
      var anyOff = S.results.some(function (r) { return r.off; });
      S.results.forEach(function (r) { r.off = !anyOff; });
      Array.prototype.slice.call(document.querySelectorAll('#findBody input[type=checkbox]'))
        .forEach(function (b) { if (!b.disabled) b.checked = anyOff; });
      scheduleReplan();
    });

    /* The ending point changes which accounts are on the way, so with a
       search on screen it searches again (the route follows). */
    ['findEndMode', 'findEndAddr'].forEach(function (id) {
      $(id).addEventListener('change', function () {
        if (!S.pool) return;
        var custom = $('findEndMode').value === 'custom';
        var text = clean($('findEndAddr').value);
        if (custom && !text) return;                 /* still typing where the day ends */
        var key = clean($('findAnchor').value) + (custom ? ' → ' + text : '');
        if (S.pool.way === key || (!custom && !S.pool.along)) return;
        msg(custom ? 'Searching along the way to the new ending point…' : 'Searching around the start only…');
        clearTimeout(researchTimer);
        researchTimer = setTimeout(function () { runSearch(); }, 600);
      });
    });

    /* Route settings re-plan the day straight away. */
    ['findStartTime', 'findMaxStops', 'findEndMode', 'findEndAddr', 'findOrder', 'findDay'].forEach(function (id) {
      $(id).addEventListener('change', function () { scheduleReplan(); });
    });

    /* Search settings change which accounts are on the list; the list
       updates on its own, and the route follows it. */
    ['findAnchor', 'findRadius', 'findTier', 'findDay', 'findChains', 'findOpen', 'useSaved'].forEach(function (id) {
      $(id).addEventListener('change', filtersChanged);
    });
    $('findDay').addEventListener('change', showDayDate);
    /* The page reader's pacing shows in the Find message while searching. */
    if (window.RP_SITES) window.RP_SITES.onWait = function (t) { if (S.searching) msg(t); };
    if ($('btnFindStop')) $('btnFindStop').addEventListener('click', function () {
      if (!S.searching) return;
      /* First press while reading websites: stop reading, but still place
         and list what was already read. A second press (or a press while
         placing) skips the rest. */
      if (S.phase === 'reading' && !S.stopReading) {
        S.stopReading = true;
        if (window.RP_SITES) window.RP_SITES.halt();    /* page reading and its waits end now */
        if (S.xtAbort) { try { S.xtAbort.abort(); } catch (e) {} }
        msg('Stopped reading. Placing the providers already read… press Stop again to skip this too.');
        return;
      }
      S.stop = true;
      if (window.RP_SITES) window.RP_SITES.halt();
      if (S.xtAbort) { try { S.xtAbort.abort(); } catch (e) {} }
      msg('Stopping…');
    });
    showDayDate();
    $('findSpecs').addEventListener('change', filtersChanged);

    $('findAnchor').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); runSearch(); }
    });

    window.RP_FIND = {
      replan: function () { scheduleReplan(); },
      geocodeAll: geocodeAll,
      /* After an account file loads: search with saved accounts on, so the
         new accounts land on the list and in the route straight away. */
      searchSaved: function (note) {
        $('useSaved').checked = true;
        if (!clean($('findAnchor').value)) {
          msg(note + ' Type where to search around, then press Find accounts to see them.', 'ok');
          return;
        }
        S.loadNote = note;
        runSearch();                             // your unticks carry over to the new list
      },
      all: function () { return S.all; },
      reload: function () { return loadAll().then(render); }
    };

    window.RP_AUTH.ready(function (user) {
      if (!user) return;
      loadAll().then(function () {
        if (!S.all.length) msg('No accounts saved yet — load a brand list, or add a website to search.');
      });
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
