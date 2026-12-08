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

  function fullAddress(c) {
    return [[c.street, c.suite && ('Ste ' + c.suite)].filter(Boolean).join(' '),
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

  /* Applied to saved accounts and to anything read off a website alike. */
  function passes(c, p, dist) {
    if (p.hideChains && isChain(c)) return false;
    if (p.minTier && (!c.cert_tier || c.cert_tier < p.minTier)) return false;
    if (p.mustBeOpen) {
      var iv = (c.hours || {})[p.day];
      if (!Array.isArray(iv) || !iv.length) return false;
    }
    if (p.specs.length) {
      var tags = c.specialty || [];
      if (!p.specs.some(function (w) { return tags.indexOf(w) >= 0; })) return false;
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

  function geocodeRow(r) {
    /* A street with no town or ZIP is not enough to place a pin. Asking
       anyway returns the nearest road of that name, which is how a stop
       ends up miles from the real address and quietly bends the route. */
    if (!r.street || (!r.city && !r.zip)) return Promise.resolve(false);

    /* Leave the suite out - "10881 West Asbury Ave Ste 200, Lakewood, CO"
       finds nothing, the same line without it resolves exactly. */
    var q = [r.street, r.city, r.state, r.zip].filter(Boolean).join(', ');

    return geocodeCensus(q).then(function (hit) {
      return hit || geocodeOSM(q);
    }).then(function (hit) {
      if (!hit) return false;
      r.lat = hit.lat; r.lng = hit.lng; r.geocode_quality = hit.quality;
      return true;
    });
  }

  /* Census needs no throttle; OpenStreetMap asks for one call a second. */
  function geocodeAll(rows, onProgress) {
    var i = 0;
    function next() {
      if (i >= rows.length) return Promise.resolve();
      var r = rows[i++];
      if (onProgress) onProgress(i, rows.length);
      return geocodeRow(r).then(function () {
        return new Promise(function (go) { setTimeout(go, 250); }).then(next);
      });
    }
    return next();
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

  /* ---------------- the one button ---------------- */

  function runSearch() {
    var btn = $('btnFindSearch');
    if (S.searching) { S.searchAgain = true; return; }   // finish this one, then search again
    /* the anchor text drives the directories' own search URLs */
    var jobs = window.RP_SITES
      ? window.RP_SITES.gather({ location: clean($('findAnchor').value),
                                 radius: parseFloat($('findRadius').value) || 5 })
      : [];
    var wantSaved = $('useSaved').checked;

    var wantPro = $('useProllenium') && $('useProllenium').checked;
    if (!wantSaved && !jobs.length && !wantPro) {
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
    msg('Looking up that location…');

    ensureAnchor().then(function (a) {
      if (!a.precise) {
        msg('Matched a wide area — ' + a.label + '. A town or street address gives a tighter cluster.', 'warn');
      }
      var radius = parseFloat($('findRadius').value) || 5;
      var wantPro = $('useProllenium') && $('useProllenium').checked;

      var siteWork = jobs.length
        ? (msg('Reading ' + jobs.length + ' site' + (jobs.length === 1 ? '' : 's') + '…'),
           window.RP_SITES.fetchAll(jobs, function (d, n) { msg('Read ' + d + ' of ' + n + ' sites…'); }))
        : Promise.resolve({ sets: [], notes: [] });

      var proWork = wantPro ? fetchProllenium(a, radius) : Promise.resolve(null);

      return Promise.all([siteWork, proWork]).then(function (both) {
        var out = both[0];
        var pro = both[1];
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
      if (wantSaved) {
        S.all.forEach(function (c) {
          if (typeof c.lat !== 'number' || typeof c.lng !== 'number') return;
          var d = miles(S.anchor, c);
          out.push({ row: c, isNew: false, dist: d, sources: [c.source || 'saved'], conflicts: [], flagged: '' });
        });
      }

      if (fetched.sets.length) {
        var merged = window.RP_SITES.crossReference(fetched.sets, wantSaved ? S.all : []);
        pendingGeo = merged.filter(function (m) {
          return !m.match && typeof m.row.lat !== 'number' && (m.row.street || m.row.zip);
        }).map(function (m) { return m.row; });
        mergedSets = merged;
      }

      return { p: p, out: out, merged: mergedSets, geo: pendingGeo, notes: notes };
    }).then(function (stage) {
      if (!stage) return;
      var p = stage.p, out = stage.out, notes = stage.notes || [];

      return (stage.geo.length
        ? (msg('Locating ' + stage.geo.length + ' new address' + (stage.geo.length === 1 ? '' : 'es') + '…'),
           geocodeAll(stage.geo, function (d, n) { msg('Locating ' + d + ' of ' + n + '…'); }))
        : Promise.resolve()
      ).then(function () {
        (stage.merged || []).forEach(function (m) {
          if (m.match) return;                        /* already saved - the saved copy is listed */
          var d = (typeof m.row.lat === 'number') ? miles(S.anchor, m.row) : null;
          out.push({
            row: m.row, isNew: true, dist: d,
            sources: m.sources, conflicts: m.conflicts || [], flagged: m.flagged || ''
          });
        });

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
      S.pool = {
        items: out,
        radius: p.radius,                        // how far out the websites were searched
        remote: jobs.length > 0 || !!wantPro,    // whether anything came from outside
        notes: notes
      };
      applyFilters();
      });
    }).catch(function (e) {
      msg((e && e.message) || 'Something went wrong.', 'err');
    }).then(function () {
      btn.disabled = false;
      S.searching = false;
      if (S.searchAgain) { S.searchAgain = false; runSearch(); }   // a change came in meanwhile
    });
  }

  /* ---------------- filters, live ---------------- */

  /* Radius, licence, specialty, chains and the open-that-day check are
     applied to what the last search fetched, so changing one updates the
     list at once - and the route follows, the same as unticking a row.
     Accounts the filters hide keep their tick, so loosening a filter
     brings them back as they were. */
  function applyFilters() {
    if (!S.pool) return;
    var p = params();
    S.results = S.pool.items.filter(function (r) { return passes(r.row, p, r.dist); });
    render();

    var out = S.results, notes = S.pool.notes || [];
    var nNew = out.filter(function (x) { return x.isNew; }).length;
    var dayCap = parseInt($('findMaxStops').value, 10) || 15;
    var parts = [out.length + (out.length === 1 ? ' account' : ' accounts')];
    /* Only accounts within reach count as hidden: the far side of the
       state is not "hidden", it is just not near here. */
    var hidden = S.pool.items.filter(function (r) {
      return (r.dist == null || r.dist <= p.radius) && !passes(r.row, p, r.dist);
    }).length;
    if (hidden) parts.push(hidden + ' hidden by the filters');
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
    body.textContent = '';

    if (!S.results.length) {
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
      (r.conflicts || []).forEach(function (c) { notes.push(c.field + ': "' + c.a + '" vs "' + c.b + '"'); });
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
            hours: (r.row.hours && Object.keys(r.row.hours).length) ? r.row.hours : null,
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
      (x.r.conflicts || []).forEach(function (k) { notes.push(k.field + ': "' + k.a + '" vs "' + k.b + '"'); });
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

    /* Route settings re-plan the day straight away. */
    ['findStartTime', 'findMaxStops', 'findEndMode', 'findEndAddr', 'findOrder', 'findDay'].forEach(function (id) {
      $(id).addEventListener('change', function () { scheduleReplan(); });
    });

    /* Search settings change which accounts are on the list; the list
       updates on its own, and the route follows it. */
    ['findAnchor', 'findRadius', 'findTier', 'findDay', 'findChains', 'findOpen'].forEach(function (id) {
      $(id).addEventListener('change', filtersChanged);
    });
    $('findDay').addEventListener('change', showDayDate);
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
