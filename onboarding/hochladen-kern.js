/* HWM-Hochladen-Kern (13.12.2026) — EINE Upload-Maschine für beide Onboarding-Formulare und die Hochladen-Links.
 *
 * Anlass: Arturis Onboarding (Call 08.12.2026). Am Handy blieb der Upload nach 15 Minuten bei 20 % stehen, sobald der
 * Bildschirm in den Standby ging. Nach dem Neustart waren alle Fotos weg und er musste sie erneut aus der Mediathek
 * heraussuchen, beim zweiten Versuch flog er ganz raus, erst der dritte klappte.
 *
 * Was der Kern dagegen tut:
 *  - Jede ausgewählte Datei liegt sofort im Gerätespeicher (IndexedDB). Neu laden, Tab weg, Akku leer: die Auswahl
 *    bleibt, niemand sucht Fotos zweimal heraus. Fertig hochgeladene Dateien werden aus dem Speicher gelöscht.
 *  - Hochladen direkt an Google (Resumable Upload), 3 Dateien gleichzeitig, mit echtem Fortschritt. Die Stückgröße
 *    passt sich dem gemessenen Netz an (4 MB Start, dann so groß, dass ein Stück ~8 s dauert, 1–32 MB) — weniger Pausen je Datei.
 *  - Fotos über 1,5 MB werden vor dem Hochladen auf 3200 px lange Kante verkleinert (JPEG, Qualität 0,88): für jede
 *    Website mehr als genug, am Handy 2–4× schneller. Logos und PNG bleiben unverändert. (14.12.2026)
 *  - Zwischenablage (Formulare, 14.12.2026): Fotos laden schon hoch, während der Kunde das Formular noch ausfüllt, in
 *    eine Zwischenablage je Abgabe. Beim Absenden verschiebt der Worker sie in ihre Ordner. Absenden = fast sofort fertig.
 *  - Jedes Stück hat ein Zeitlimit und wird bei Abbruch automatisch wiederholt. Nach einer Unterbrechung fragt der Kern
 *    den echten Stand bei Google ab und macht an genau der Stelle weiter; fertige Dateien gehen nie doppelt hoch.
 *  - Während des Hochladens bleibt der Bildschirm an (Wake Lock). Kommt der Tab aus dem Standby zurück, laufen hängende
 *    Anfragen sofort neu an, statt minutenlang zu warten.
 *
 * Quelle: system/apps/hochladen/kern.js — `python3 system/apps/hochladen/bauen.py` kopiert sie in beide Website-Repos
 * (onboarding/hochladen-kern.js) und in den Worker. Nie die Kopien bearbeiten.
 */
(function (w) {
  'use strict';
  if (w.HWMHoch) return;
  var MB = 1024 * 1024;               // Stückgrößen sind Vielfache von 256 KiB (Vorgabe Google)
  var STUECK_START = 4 * MB, STUECK_MAX = 32 * MB, STUECK_MIN = 1 * MB, STUECK_UMWEG = 4 * MB;
  var STILL = 45000;                 // 45 s ohne jeden Fortschritt = Anfrage hängt (Standby, Funkloch): abbrechen, Stand holen
  var ZEITLIMIT = 30000;             // Start-/Stand-Anfragen
  var MAXKANTE = 3200, QUALI = 0.88; // Fotos verkleinern
  var MAX_VERSUCHE = 60;             // ~25 Min Wiederholen, dann „bitte nochmal tippen“

  // ── IndexedDB (zwei Speicher: meta = klein, oft geschrieben · blob = Datei, einmal geschrieben) ──
  function oeffne(name) {
    return new Promise(function (ok, nein) {
      if (!w.indexedDB) return nein(new Error('kein IndexedDB'));
      var r = w.indexedDB.open(name, 1);
      r.onupgradeneeded = function () {
        var db = r.result;
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('blob')) db.createObjectStore('blob');
      };
      r.onsuccess = function () { ok(r.result); };
      r.onerror = function () { nein(r.error); };
      r.onblocked = function () { nein(new Error('blockiert')); };
    });
  }
  function tx(db, store, modus, fn) {
    return new Promise(function (ok, nein) {
      var t;
      try { t = db.transaction(store, modus); } catch (e) { return nein(e); }
      var s = t.objectStore(store), erg;
      var r = fn(s);
      if (r) r.onsuccess = function () { erg = r.result; };
      t.oncomplete = function () { ok(erg); };
      t.onerror = function () { nein(t.error); };
      t.onabort = function () { nein(t.error || new Error('abgebrochen')); };
    });
  }
  function tx2(db, fn) {
    return new Promise(function (ok, nein) {
      var t;
      try { t = db.transaction(['meta', 'blob'], 'readwrite'); } catch (e) { return nein(e); }
      fn(t.objectStore('meta'), t.objectStore('blob'));
      t.oncomplete = function () { ok(); };
      t.onerror = function () { nein(t.error); };
      t.onabort = function () { nein(t.error || new Error('abgebrochen')); };
    });
  }
  // Manche Browser (Safari privat, In-App-Browser von WhatsApp/Instagram, WebKit-Testbrowser) speichern keine Datei-Blobs
  // in IndexedDB, wohl aber reine Bytes. Dann landet die Datei in 8-MB-Stücken als ArrayBuffer im Gerät (14.12.2026).
  var TEIL = 8 * 1024 * 1024;
  function teilKey(id, i) { return id + '#' + ('00000' + i).slice(-5); }
  function teilBereich(id) { return w.IDBKeyRange.bound(id + '#', id + '#\uffff'); }
  function bytesVon(b) {
    if (b.arrayBuffer) return b.arrayBuffer();
    return new Promise(function (ok, nein) { var r = new FileReader(); r.onload = function () { ok(r.result); }; r.onerror = function () { nein(r.error); }; r.readAsArrayBuffer(b); });
  }
  function sichereTeile(db, m) {
    var dat = m.datei, n = Math.max(1, Math.ceil(dat.size / TEIL)), i = 0;
    function naechstes() {
      if (i >= n) return Promise.resolve(n);
      var a = i * TEIL, stk = dat.slice(a, Math.min(dat.size, a + TEIL)), k = teilKey(m.id, i);
      return bytesVon(stk).then(function (buf) { return tx(db, 'blob', 'readwrite', function (s) { return s.put(buf, k); }); })
        .then(function () { i++; return naechstes(); });
    }
    return naechstes();
  }
  function holeBlob(db, m) {
    if (!m.teile) return tx(db, 'blob', 'readonly', function (s) { return s.get(m.id); });
    return tx(db, 'blob', 'readonly', function (s) { return s.getAll(teilBereich(m.id)); }).then(function (t) {
      if (!t || t.length !== m.teile) return null;
      var b = new Blob(t, { type: m.mime || '' });
      return b.size === m.size ? b : null;
    });
  }
  var DEKODIER = Promise.resolve();
  function nacheinander(fn) { var p = DEKODIER.then(fn); DEKODIER = p.catch(function () {}); return p; }
  function zufall() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
  function schluessel(f, gruppe) { return gruppe + '|' + f.name + '|' + f.size + '|' + (f.lastModified || 0); }

  function Hoch(o) {
    this.o = o || {};
    this.par = this.o.parallel || 3;
    this.eintraege = [];
    this.verloren = [];
    this.db = null;
    this.laeuft = false;
    this.aktiv = {};          // id → { xhr }
    this.rate = 0;            // Bytes/s (gleitend)
    this._stueck = STUECK_START;
    this._wl = null;
    this._wecker = [];
    var self = this;
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && self.laeuft) { self._sperre(); self._weckeAlle(true); }
    });
    w.addEventListener('online', function () { if (self.laeuft) self._weckeAlle(false); });
    w.addEventListener('beforeunload', function (e) {
      if (self.laeuft && self.offen().length) { e.preventDefault(); e.returnValue = ''; return ''; }
    });
  }

  Hoch.prototype.bereit = function () {
    var self = this;
    if (this._bereit) return this._bereit;
    this._bereit = oeffne(this.o.db || 'hwm-hoch').then(function (db) {
      self.db = db;
      return tx(db, 'meta', 'readonly', function (s) { return s.getAll(); });
    }).then(function (metas) {
      metas = (metas || []).sort(function (a, b) { return (a.t || 0) - (b.t || 0); });
      return Promise.all(metas.map(function (m) {
        if (m.status === 'fertig') return m;
        return holeBlob(self.db, m).then(function (b) {
          if (b) { m.datei = b; if (m.status === 'laeuft') m.status = 'wartet'; }
          else m.status = 'verloren';
          return m;
        }, function () { m.status = 'verloren'; return m; });
      }));
    }).then(function (metas) {
      // Vor dem Laden schon gewählte Dateien: Ist dieselbe Datei gespeichert, übernimmt das FRÜHE Objekt (auf das die
      // Anzeige zeigt) Kennung und Stand des gespeicherten. So gibt es jede Datei genau einmal, nichts Gesichertes wird gelöscht.
      var vorher = self.eintraege, frueh = {}, uebernommen = [];
      vorher.forEach(function (m) { frueh[m.k] = m; });
      metas = metas.map(function (d) {
        var e = frueh[d.k];
        if (!e || uebernommen.indexOf(e) > -1) return d;
        if (e.status === 'laeuft' || e.url || !d.datei) { self._loesche(d.id); return null; }   // läuft schon / nichts gesichert: das frühe Objekt bleibt
        // Gesicherte Metadaten (evtl. verkleinert, mit Sitzung) passen nur zu IHREM gesicherten Blob, nie zum neu gewählten Original.
        var dat = d.datei;
        for (var x in d) if (x !== 'datei') e[x] = d[x];
        e.datei = dat;
        if (e.status === 'verloren' || e.status === 'laeuft') e.status = 'wartet';
        uebernommen.push(e);
        return e;
      }).filter(Boolean);
      self.eintraege = metas.filter(function (m) { return m.status !== 'verloren'; })
        .concat(vorher.filter(function (m) { return uebernommen.indexOf(m) < 0; }));
      // Gilt eine früh gewählte Datei als verloren, ist sie jetzt wieder da: dann nicht mehr als verloren melden.
      var daK = {}; self.eintraege.forEach(function (m) { daK[m.k] = 1; });
      metas = metas.filter(function (m) { return !(m.status === 'verloren' && daK[m.k]) || (self._loesche(m.id), false); });
      // Dateien, die beim Abbruch noch nicht im Gerätespeicher lagen: Namen merken, damit die Seite gezielt nachfragt.
      self.verloren = metas.filter(function (m) { return m.status === 'verloren'; }).map(function (m) { return { name: m.name, gruppe: m.gruppe }; });
      if (self.o.vorab && self.eintraege.some(function (m) { return m.status === 'wartet' && (!m.ziel || m.zwischen); })) setTimeout(function () { self.vorab(); }, 0);
      if (self.eintraege.some(function (m) { return self._mussVerschieben(m); })) setTimeout(function () { self._verschiebeAlle(); }, 0);
      return self.eintraege;
    }).catch(function () { self.db = null; return self.eintraege; });
    return this._bereit;
  };

  Hoch.prototype._speichereMeta = function (m) {
    if (!this.db || m._weg) return Promise.resolve();
    var k = {}; for (var x in m) if (x !== 'datei' && x.charAt(0) !== '_') k[x] = m[x];
    return tx(this.db, 'meta', 'readwrite', function (s) { return s.put(k); }).catch(function () {});
  };
  Hoch.prototype._loesche = function (id) {
    if (!this.db) return Promise.resolve();
    var db = this.db;
    return tx(db, 'blob', 'readwrite', function (s) { s.delete(teilBereich(id)); return s.delete(id); }).catch(function () {})
      .then(function () { return tx(db, 'meta', 'readwrite', function (s) { return s.delete(id); }); }).catch(function () {});
  };

  // Dateien aufnehmen. Gleiche Datei in derselben Gruppe kommt nicht doppelt rein.
  Hoch.prototype.hinzu = function (dateien, gruppe, info) {
    var self = this, neu = [];
    var da = {};
    this.eintraege.forEach(function (m) { da[m.k] = 1; });
    Array.prototype.forEach.call(dateien || [], function (f) {
      if (!f || !f.size) return;                       // Ordner-Einträge / 0-Byte-Dateien lässt Drive scheitern
      var k = schluessel(f, gruppe);
      if (da[k]) return; da[k] = 1;
      var m = { id: zufall(), k: k, gruppe: gruppe, name: f.name || 'datei', mime: f.type || 'application/octet-stream',
                size: f.size, lm: f.lastModified || 0, t: Date.now() + neu.length, status: 'wartet', pos: 0, info: info || null };
      m.datei = f;
      neu.push(m); self.eintraege.push(m);
    });
    if (neu.length && w.navigator.storage && w.navigator.storage.persist) { try { w.navigator.storage.persist(); } catch (e) {} }
    // Gerätespeicher im Hintergrund (Datei einmal, dann Meta). Klappt das nicht, läuft alles trotzdem aus dem Arbeitsspeicher.
    // Erst ALLE Namen in einem Rutsch (dann weiß die Seite nach einem Abbruch genau, was fehlt), dann Datei für Datei.
    this._speicherKette = (this._speicherKette || Promise.resolve()).then(function () { return self.bereit(); }).then(function () {
      var drin = neu.filter(function (m) { return self.eintraege.indexOf(m) > -1; });
      if (!drin.length) return;
      if (!self.db) { drin.forEach(function (m) { m._nurSpeicher = true; }); self.speicherFehler = true; self._melde(); return; }
      return tx(self.db, 'meta', 'readwrite', function (s) {
        drin.forEach(function (m) { var k = {}; for (var x in m) if (x !== 'datei' && x.charAt(0) !== '_') k[x] = m[x]; s.put(k); });
      }).then(function () {
        return drin.reduce(function (p, m) {
          return p.then(function () {
            if (self.eintraege.indexOf(m) < 0 || !m.datei || m.status === 'fertig') return;
            return tx(self.db, 'blob', 'readwrite', function (s) { return s.put(m.datei, m.id); })
              .then(function () { m._gesichert = true; })
              .catch(function () {
                // Blob abgelehnt: als Bytes in Stücken sichern, damit auch dieser Browser nach einem Abbruch weitermacht.
                if (self.eintraege.indexOf(m) < 0 || !m.datei || m.status === 'fertig') return;
                return sichereTeile(self.db, m).then(function (n) { m.teile = n; m._gesichert = true; return self._speichereMeta(m); },
                  function () { m._nurSpeicher = true; self.speicherFehler = true; self._melde(); });
              });
          });
        }, Promise.resolve());
      }, function () { drin.forEach(function (m) { m._nurSpeicher = true; }); self.speicherFehler = true; self._melde(); });
    });
    this._melde();
    if (neu.length && this.o.vorab) setTimeout(function () { self.vorab(); }, 0);
    return neu;
  };

  Hoch.prototype.entfernen = function (m) {
    var i = this.eintraege.indexOf(m);
    if (i > -1) this.eintraege.splice(i, 1);
    m._weg = true;                                       // auch während Start-, Stand-Abfrage oder Wartepause
    var a = this.aktiv[m.id]; if (a && a.xhr) { try { a.xhr.abort(); } catch (e) {} }
    this._loesche(m.id);
    this._melde();
  };
  Hoch.prototype.setze = function (m, felder) { for (var x in felder) m[x] = felder[x]; return this._speichereMeta(m); };
  Hoch.prototype.gruppe = function (g) { return this.eintraege.filter(function (m) { return m.gruppe === g; }); };
  Hoch.prototype.offen = function () { return this.eintraege.filter(function (m) { return m.status === 'wartet' || m.status === 'laeuft'; }); };
  Hoch.prototype.alles = function () { return this.eintraege.slice(); };
  // Alles vergessen (nach erfolgreichem Absenden).
  Hoch.prototype.leeren = function () {
    var self = this;
    this.eintraege.slice().forEach(function (m) { self.entfernen(m); });
    if (this.db) { tx(this.db, 'meta', 'readwrite', function (s) { return s.clear(); }).catch(function () {});
                   tx(this.db, 'blob', 'readwrite', function (s) { return s.clear(); }).catch(function () {}); }
  };

  Hoch.prototype.stand = function () {
    var g = 0, f = 0, n = 0, nf = 0, fe = 0;
    this.eintraege.forEach(function (m) {
      n++; g += m.size;
      if (m.status === 'fehler') { fe++; f += Math.min(m.size, m.pos || 0); return; }
      if (m.status === 'fertig') { nf++; f += m.size; } else f += Math.min(m.size, (m.pos || 0) + (m._live || 0));
    });
    var rest = this.rate > 1000 ? Math.round((g - f) / this.rate) : null;
    return { bytes: g, fertigBytes: f, dateien: n, fertig: nf, fehler: fe, laeuft: this.laeuft, speicherFehler: !!this.speicherFehler,
             prozent: g ? Math.min(100, Math.floor(f / g * 100)) : 100, restSek: rest, wartetAufNetz: !!this._netzweg };
  };
  Hoch.prototype._melde = function () {
    var self = this;
    if (this._meldePlan) return;
    this._meldePlan = setTimeout(function () { self._meldePlan = null; if (self.o.onAenderung) self.o.onAenderung(self.stand(), self); }, 120);
  };

  Hoch.prototype._sperre = function () {
    var self = this;
    try {
      if (!self._wl && w.navigator.wakeLock && document.visibilityState === 'visible') {
        w.navigator.wakeLock.request('screen').then(function (l) {
          self._wl = l; l.addEventListener('release', function () { self._wl = null; });
          if (!self.laeuft) { try { l.release(); } catch (e) {} }
        }).catch(function () {});
      }
    } catch (e) {}
  };
  Hoch.prototype._entsperre = function () { if (this._wl) { try { this._wl.release(); } catch (e) {} this._wl = null; } };

  // Wartepausen, die bei Rückkehr in den Tab oder wieder da seiendem Netz sofort enden.
  Hoch.prototype._warte = function (ms) {
    var self = this;
    return new Promise(function (ok) {
      var t = setTimeout(fertig, ms);
      function fertig() { clearTimeout(t); var i = self._wecker.indexOf(fertig); if (i > -1) self._wecker.splice(i, 1); ok(); }
      self._wecker.push(fertig);
    });
  };
  Hoch.prototype._weckeAlle = function (abbrechen) {
    var self = this;
    this._wecker.slice().forEach(function (f) { f(); });
    if (abbrechen) {
      // Nach dem Standby hängen offene Anfragen oft still: abbrechen, Stand holen, weiter.
      Object.keys(this.aktiv).forEach(function (id) {
        var a = self.aktiv[id];
        if (a && a.xhr && Date.now() - a.seit > 4000) { try { a.xhr.abort(); } catch (e) {} }
      });
    }
  };

  function sende(self, m, url, start, ende) {
    return new Promise(function (ok, nein) {
      var x = new XMLHttpRequest();
      self.aktiv[m.id] = { xhr: x, seit: Date.now() };
      var t0 = Date.now(), b0 = 0, beginn = Date.now(), letzte = Date.now();
      // Kein Gesamtlimit (ein 32-MB-Stück darf im schwachen Netz dauern), aber 45 s ohne einen einzigen Fortschritt = hängt.
      var wache = setInterval(function () { if (Date.now() - letzte > STILL) { clearInterval(wache); try { x.abort(); } catch (e) {} } }, 5000);
      function zu() { clearInterval(wache); delete self.aktiv[m.id]; m._live = 0; }
      x.open('PUT', url, true);
      x.timeout = 15 * 60000;
      x.setRequestHeader('Content-Range', 'bytes ' + start + '-' + (ende - 1) + '/' + m.size);
      x.upload.onprogress = function (e) {
        m._live = e.loaded; letzte = Date.now(); if (self.aktiv[m.id]) self.aktiv[m.id].seit = letzte;
        var dt = (Date.now() - t0) / 1000;
        if (dt > 0.5) { var r = (e.loaded - b0) / dt; self.rate = self.rate ? self.rate * 0.8 + r * 0.2 : r; t0 = Date.now(); b0 = e.loaded; }
        self._melde();
      };
      x.onload = function () {
        zu(); var id = null;
        if (x.status === 200 || x.status === 201) { try { id = JSON.parse(x.responseText).id || null; } catch (e) {} }
        ok({ status: x.status, range: x.getResponseHeader('Range'), id: id, dauer: Date.now() - beginn });
      };
      x.onerror = function () { zu(); nein({ weich: true, grund: 'netz' }); };
      x.ontimeout = function () { zu(); nein({ weich: true, grund: 'zeit' }); };
      x.onabort = function () { zu(); nein({ weich: true, grund: Date.now() - letzte > STILL - 6000 ? 'zeit' : 'abbruch' }); };
      x.send(m.datei.slice(start, ende));
    });
  }

  function mitZeit(p, ms) {
    return new Promise(function (ok, nein) {
      var t = setTimeout(function () { nein({ weich: true, grund: 'zeit' }); }, ms || ZEITLIMIT);
      p.then(function (x) { clearTimeout(t); ok(x); }, function () { clearTimeout(t); nein({ weich: true, grund: 'netz-umweg' }); });
    });
  }

  Hoch.prototype._eine = async function (m) {
    // Gibt es schon eine Sitzung, erst bei Google nachfragen (auch bei 0 Bytes): sie kann längst fertig sein, nur der
    // Stand war vor dem Schließen nicht mehr gespeichert. Sonst entstünde dieselbe Datei doppelt.
    var self = this, o = this.o, versuche = 0, unsicher = !!m.url;
    m.status = 'laeuft'; this._speichereMeta(m); this._melde();
    while (true) {
      if (m._weg) return;
      try {
        if (!m.url) {
          m.pos = 0;
          await this._verkleinere(m);
          if (m._weg) return;
          var zielBeiStart = m.ziel;
          var neuUrl = await mitZeit(Promise.resolve().then(function () { return o.start(m); }), 30000);
          if (m._weg) return;
          m.url = neuUrl; m.sitzZiel = zielBeiStart;
          if (!m.url) throw { weich: true, grund: 'keine Sitzung' };
          await this._speichereMeta(m);
        } else if (unsicher && o.stand) {
          var frage = function () { return mitZeit(Promise.resolve().then(function () { return o.stand(m); }), 30000).catch(function () { return null; }); };
          var st = await frage();                          // { pos, fertig, weg }
          if (m._weg) return;
          // Ein Stück aus dem vorigen Versuch kann bei Google noch ankommen (die Seite ist weg, der Server schreibt weiter).
          // Zwei letzte Stücke gleichzeitig ergeben bei Google ZWEI Dateien (gemessen 13.12.2026). Darum erst warten, bis
          // sich der Stand nicht mehr bewegt, dann weitermachen.
          for (var ruhe = 0; ruhe < 10 && st && typeof st.pos === 'number' && !st.fertig && !st.weg; ruhe++) {
            await this._warte(4000);
            if (m._weg) return;
            var st2 = await frage();
            if (!st2 || st2.weg || st2.fertig || st2.pos !== st.pos) { st = st2 || st; if (!st2 || st2.weg || st2.fertig) break; continue; }
            break;
          }
          if (!st || (typeof st.pos !== 'number' && !st.fertig && !st.weg)) {
            // Stand unbekannt: erst nochmal fragen (bis 3×), dann vorsichtig ab dem lokal bestätigten Stand weiter.
            m._standLeer = (m._standLeer || 0) + 1;
            if (m._standLeer <= 3) throw { weich: true, grund: 'stand' };
          } else m._standLeer = 0;
          if (st && st.fertig) { m.pos = m.size; if (st.id) m.driveId = st.id; break; }
          if (st && st.weg) { m.url = null; unsicher = false; continue; }
          if (st && typeof st.pos === 'number') {
            if (st.pos >= m.size) throw { weich: true, grund: 'unklar' };   // nur ein bestätigter Abschluss zählt
            m.pos = st.pos;
          }
        }
        unsicher = false;
        while (m.pos < m.size) {
          var umweg = !!(self._proxy && o.proxy), gr = umweg ? STUECK_UMWEG : self._stueck;
          var ende = Math.min(m.pos + gr, m.size);
          var r = umweg ? await mitZeit(o.proxy(m, m.pos, ende), 180000) : await sende(self, m, m.url, m.pos, ende);
          if (m._weg) return;
          if (umweg) {
            // Umweg ist langsamer: alle 20 Stücke einmal den Direktweg probieren (Netzwechsel, anfangs nur Funkloch).
            self._umwegN = (self._umwegN || 0) + 1;
            if (self._umwegN % 20 === 0) { self._proxy = false; m._cors = 0; }
          } else {
            self._direktOk = true;
            // Stückgröße ans Netz anpassen: schnell durch → größer (weniger Pausen), zäh → kleiner (weniger Verlust bei Abbruch).
            if (r.dauer > 300 && ende - m.pos === gr) {
              var ziel = (gr / r.dauer) * 8000, viertel = 256 * 1024;   // so groß, dass ein Stück ~8 s dauert
              ziel = Math.max(STUECK_MIN, Math.min(STUECK_MAX, Math.floor(ziel / viertel) * viertel, gr * 2));
              self._stueck = ziel;
            }
          }
          if (r.id) m.driveId = r.id;
          if (r.status === 308) {
            var neuPos = r.range ? parseInt(r.range.split('-')[1], 10) + 1 : ende;
            if (isNaN(neuPos)) neuPos = ende;
            // Letztes Stück, aber Google meldet „noch nicht komplett“ (oder sagt nicht, wie weit): Stand abfragen,
            // nie einfach als fertig werten.
            if (neuPos >= m.size) { unsicher = true; throw { weich: true, grund: 'unklar' }; }
            m.pos = neuPos;
          } else if (r.status === 200 || r.status === 201) {
            m.pos = m.size;
          } else if (r.status === 404 || r.status === 410) {
            m.url = null; throw { weich: true, grund: 'Sitzung abgelaufen' };
          } else if (r.status === 0 || r.status === 429 || r.status >= 500) {
            throw { weich: true, grund: 'Server ' + r.status };
          } else if (r.status === 400 || r.status === 416) {
            // Stand bei Google weicht vom lokalen ab (Stück nur teilweise übernommen): Stand abfragen, an richtiger Stelle weiter.
            m._kaputt = (m._kaputt || 0) + 1;
            if (m._kaputt > 4) throw { hart: true, grund: 'Google ' + r.status };
            unsicher = true; throw { weich: true, grund: 'versatz' };
          } else {
            throw { hart: true, grund: 'Google ' + r.status };
          }
          versuche = 0; self._netzweg = false; m._kaputt = 0;
          this._speichereMeta(m); this._melde();
        }
        break;
      } catch (e) {
        if (m._weg) return;
        if (e && e.hart) { m.status = 'fehler'; m.fehler = e.grund; this._speichereMeta(m); this._melde(); return; }
        // Direkt-Upload von Google abgewiesen (CORS, z. B. alter Worker ohne Origin)? Dann über den Worker-Umweg weiter.
        if (e && e.grund === 'netz' && o.proxy && !self._direktOk && !self._proxy && w.navigator.onLine !== false) {
          m._cors = (m._cors || 0) + 1;
          if (m._cors >= 2) { self._proxy = true; versuche = 0; continue; }
        }
        if (e && (e.grund === 'zeit' || e.grund === 'netz')) self._stueck = Math.max(STUECK_MIN, Math.floor(self._stueck / 2 / (256 * 1024)) * 256 * 1024);
        versuche++; unsicher = !!m.url; self._netzweg = versuche >= 2 || w.navigator.onLine === false; this._melde();
        if (versuche > MAX_VERSUCHE) { m.status = 'fehler'; m.fehler = (e && e.grund) || 'Netz'; this._speichereMeta(m); this._melde(); return; }
        await this._warte(Math.min(20000, 800 * Math.pow(2, Math.min(versuche, 5))));
        if (m._weg) return;
      }
    }
    if (m._weg) return;
    m.status = 'fertig'; m.pos = m.size; self._netzweg = false;
    delete m.datei;
    if (this.db) {
      var k = {}; for (var x in m) if (x !== 'datei' && x.charAt(0) !== '_') k[x] = m[x];
      await tx2(this.db, function (ms, bs) { ms.put(k); bs.delete(m.id); }).catch(function () {});
    }
    this._melde();
    if (o.onFertig) { try { o.onFertig(m); } catch (e) {} }
    if (this._mussVerschieben(m)) this._verschiebeAlle();
  };

  // ── Fotos verkleinern (vor dem Start der Sitzung, damit Größe und Typ feststehen) ──
  Hoch.prototype._verkleinere = function (m) {
    var self = this;
    if (this.o.verkleinern === false || m.klein || !m.datei) return Promise.resolve();
    var typ = String(m.mime || '').toLowerCase(), n = String(m.name || '').toLowerCase();
    var foto = /image\/(jpeg|jpg|pjpeg|heic|heif)/.test(typ) || /\.(jpe?g|heic|heif)$/.test(n);
    if (!foto || m.size < 1.5 * MB || /logo/i.test(m.gruppe || '') || !w.HTMLCanvasElement || !w.URL || !w.URL.createObjectURL) {
      m.klein = 1; return Promise.resolve();
    }
    // Eins nach dem anderen: ein 48-MP-Foto braucht beim Entpacken viel Arbeitsspeicher, zwei zugleich können den Tab abschießen.
    var p = nacheinander(function () {
      return new Promise(function (ok) {
        var url = w.URL.createObjectURL(m.datei), img = new Image(), fertig = false;
        function ende(b) {
          if (fertig) return; fertig = true; clearTimeout(uhr);
          try { w.URL.revokeObjectURL(url); } catch (e) {}
          m.klein = 1;
          if (!b || m._weg || b.size > m.size * 0.8) return ok();
          var neu = { teile: 0, size: b.size, mime: 'image/jpeg', orig: m.size, name: String(m.name || 'foto').replace(/\.(jpe?g|heic|heif)$/i, '') + '.jpg' };
          function nimm() { m.datei = b; for (var y in neu) m[y] = neu[y]; ok(); }
          if (!self.db || m._nurSpeicher) return nimm();
          var k = {}; for (var x in m) if (x !== 'datei' && x.charAt(0) !== '_') k[x] = m[x];
          for (var z in neu) k[z] = neu[z];
          // Erst wenn kleine Datei + passende Angaben zusammen gesichert sind, gilt die kleine. Sonst bleibt das Original.
          tx2(self.db, function (ms, bs) { bs.put(b, m.id); ms.put(k); }).then(nimm, function () {
            // Safari-Fallback: kleine Datei als Bytes-Stücke + Angaben in EINEM Zug, sonst bleibt das Original.
            var n = Math.max(1, Math.ceil(b.size / TEIL)), teile = [];
            for (var i = 0; i < n; i++) teile.push(bytesVon(b.slice(i * TEIL, Math.min(b.size, (i + 1) * TEIL))));
            Promise.all(teile).then(function (bufs) {
              k.teile = n;
              return tx2(self.db, function (ms, bs) { bs.delete(m.id); bs.delete(teilBereich(m.id)); bufs.forEach(function (x, j) { bs.put(x, teilKey(m.id, j)); }); ms.put(k); });
            }).then(function () { neu.teile = n; nimm(); }, function () { m.klein = 1; ok(); });
          });
        }
        var uhr = setTimeout(function () { ende(null); }, 25000);
        img.onerror = function () { ende(null); };
        img.onload = function () {
          try {
            var W = img.naturalWidth, H = img.naturalHeight;
            if (!W || !H || W * H > 60e6) return ende(null);
            var f = MAXKANTE / Math.max(W, H);
            if (f >= 1) return ende(null);
            var c = document.createElement('canvas'); c.width = Math.round(W * f); c.height = Math.round(H * f);
            var g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, c.width, c.height);
            c.toBlob(function (b) { c.width = c.height = 0; ende(b); }, 'image/jpeg', QUALI);
          } catch (e) { ende(null); }
        };
        img.src = url;
      });
    });
    return p;
  };

  // ── Zwischenablage: hochladen, bevor das Ziel feststeht; beim Absenden an den richtigen Ort verschieben ──
  Hoch.prototype._mussVerschieben = function (m) {
    return m.status === 'fertig' && m.endziel && m.sitzZiel && m.sitzZiel !== m.endziel && !m.verschoben;
  };
  // Formular ruft das nach jeder Auswahl: Dateien ohne Ziel gehen in die Zwischenablage und laden sofort hoch.
  Hoch.prototype.vorab = function () {
    var self = this, v = this.o.vorab;
    if (!v || this._keinVorab) return Promise.resolve(false);
    if (this._keinVorabBis && Date.now() < this._keinVorabBis) return Promise.resolve(false);
    if (!this._eingang) {
      // Nie eine abgelehnte Zusage liegen lassen (Safari/Chrome melden das als Seitenfehler): ohne Ablage = null.
      this._eingang = Promise.resolve().then(function () { return v.eingang(); }).catch(function () { return null; }).then(function (id) {
        if (!id) { self._eingang = null; self._keinVorabBis = Date.now() + 60000; }
        return id || null;
      });
    }
    return this._eingang.then(function (id) {
      if (!id) return false;
      var neu = self.eintraege.filter(function (m) { return m.status === 'wartet' && !m.ziel; });
      return Promise.all(neu.map(function (m) { return self.setze(m, { ziel: id, zwischen: 1 }); })).then(function () {
        if (self.eintraege.some(function (m) { return m.ziel && (m.status === 'wartet' || m.status === 'fehler'); })) self.los(function (m) { return !!m.ziel; });
        return true;
      });
    }).catch(function () { return false; });
  };
  // Beim Absenden: jede Datei bekommt ihr echtes Ziel. Noch nicht gestartete laden direkt dorthin, schon (halb) in der
  // Zwischenablage liegende werden nach dem Hochladen verschoben. fn(m) → { ziel, name }
  Hoch.prototype.endziele = function (fn) {
    var self = this;
    return Promise.all(this.eintraege.map(function (m) {
      if (m.status === 'fertig' && !m.zwischen) return;
      if (m.verschoben || m.endziel) return;           // Ziel vom ersten Absenden gilt (Umbenennen + Neuladen ändert es nicht)
      var z = fn(m); if (!z || !z.ziel) return;
      var f = { endziel: z.ziel, zielName: z.name || m.zielName };
      if (!m.url) f.ziel = z.ziel;
      return self.setze(m, f);
    })).then(function () { if (self.eintraege.some(function (m) { return self._mussVerschieben(m); })) return self._verschiebeAlle(); });
  };
  Hoch.prototype._verschiebeAlle = function () {
    var self = this, o = this.o;
    if (!o.verschieben) return Promise.resolve();
    if (this._verschiebt) { this._nochmalVerschieben = true; return this._verschiebt; }
    var runde = 0;
    function eins() {
      var liste = self.eintraege.filter(function (m) { return self._mussVerschieben(m); });
      if (!liste.length) return Promise.resolve();
      runde++;
      return Promise.resolve().then(function () {
        return o.verschieben(liste.map(function (m) { return { k: m.id, id: m.driveId || null, name: m.name, size: m.size, von: m.sitzZiel, nach: m.endziel }; }));
      }).then(function (erg) {
        var gut = {}; ((erg && erg.ok) || []).forEach(function (x) { gut[x.k] = x.id || 1; });
        return Promise.all(liste.filter(function (m) { return gut[m.id]; }).map(function (m) {
          return self.setze(m, { verschoben: 1, driveId: m.driveId || (gut[m.id] !== 1 ? gut[m.id] : null) });
        }));
      }, function () {}).then(function () {
        var rest = self.eintraege.filter(function (m) { return self._mussVerschieben(m); });
        if (!rest.length && !self._nochmalVerschieben) return;
        self._nochmalVerschieben = false;
        if (runde >= 6) return;
        return self._warte(Math.min(15000, 1500 * runde)).then(eins);
      });
    }
    this._verschiebt = eins().then(function () { self._verschiebt = null; self._melde(); }, function () { self._verschiebt = null; });
    return this._verschiebt;
  };

  // Stand aus dem Gerätespeicher nachziehen (ein zweiter Tab kann inzwischen Dateien fertig hochgeladen haben).
  Hoch.prototype._auffrischen = function () {
    var self = this;
    if (!this.db) return Promise.resolve();
    return tx(this.db, 'meta', 'readonly', function (s) { return s.getAll(); }).then(function (metas) {
      var je = {}; (metas || []).forEach(function (x) { je[x.id] = x; });
      self.eintraege.forEach(function (m) {
        if (m.status === 'fertig' || m.status === 'laeuft') return;
        var d = je[m.id];
        if (d && d.status === 'fertig') { m.status = 'fertig'; m.pos = m.size; delete m.datei; return; }
        if (d && d.url && !m.url) {
          ['url', 'pos', 'size', 'name', 'mime', 'klein', 'orig', 'sitzZiel', 'ziel', 'endziel', 'zwischen', 'driveId', 'teile'].forEach(function (f) { if (f in d) m[f] = d[f]; });
          if (d.klein && d.orig) m._blobHolen = true;        // der andere Tab hat verkleinert: dessen Datei nehmen
        }
      });
      return Promise.all(self.eintraege.filter(function (m) { return m._blobHolen; }).map(function (m) {
        return holeBlob(self.db, m).then(function (b) { if (b) m.datei = b; m._blobHolen = false; });
      }));
    }).catch(function () {});
  };

  // Alles Offene hochladen. Löst auf, wenn nichts mehr wartet: { fertig: [...], fehler: [...] }.
  // Über mehrere Tabs hinweg lädt immer nur einer (Web Locks), der andere wartet und übernimmt danach den Stand.
  Hoch.prototype.los = function (filter) {
    var self = this;
    if (this._lauf) return this._lauf;
    this.laeuft = true; this._sperre(); this._melde();
    // Dateien, die nach einem Fehler erneut gestartet werden, bekommen eine neue Chance.
    this.eintraege.forEach(function (m) { if (m.status === 'fehler' && (!filter || filter(m))) { m.status = 'wartet'; m.fehler = null; } });
    function arbeit() {
      return self.bereit().then(function () { return self._auffrischen(); }).then(function () {
        return new Promise(function (ok) {
          var slots = 0, zu = false;
          function naechste() {
            if (zu) return;
            while (slots < self.par) {
              var naechsteDatei = self.eintraege.filter(function (x) { return x.status === 'wartet' && (!filter || filter(x)); })[0];
              if (!naechsteDatei) break;
              slots++;
              (function (m) {                                // je Datei eigener Bezug (sonst hängt der Lauf)
                m.status = 'laeuft';
                self._eine(m).catch(function () {}).then(function () {
                  slots--;
                  if (m._weg && m.status === 'laeuft') m.status = 'weg';
                  if (m.status === 'laeuft') m.status = 'wartet';
                  naechste();
                });
              })(naechsteDatei);
            }
            if (slots === 0) {
              zu = true;
              var alle = self.eintraege.filter(function (x) { return !filter || filter(x); });
              ok({ fertig: alle.filter(function (x) { return x.status === 'fertig'; }),
                   fehler: alle.filter(function (x) { return x.status === 'fehler'; }) });
            }
          }
          naechste();
        });
      });
    }
    var sperre = w.navigator.locks && w.navigator.locks.request;
    var p = (sperre ? w.navigator.locks.request('hwm-hoch:' + (this.o.db || 'hwm-hoch'), arbeit) : arbeit())
      .catch(function () { return arbeit(); })
      .then(function (erg) {
        return (self._verschiebt || Promise.resolve()).then(function () { return erg; });
      })
      .then(function (erg) {
        self.laeuft = false; self._lauf = null; self._entsperre(); self._melde();
        erg.nichtVerschoben = self.eintraege.filter(function (m) { return self._mussVerschieben(m); });
        return erg;
      });
    this._lauf = p;
    return p;
  };

  // Kleine Helfer für die Anzeige
  // Liste je Datei (Formulare): Name → Ziel · Prozent / ✓ / ⚠. Was hängt, sieht man sofort.
  Hoch.liste = function (el, hoch, filter) {
    if (!el || !hoch) return;
    var alle = hoch.alles().filter(function (m) { return !filter || filter(m); });
    if (!alle.length) { el.innerHTML = ''; return; }
    var rang = { laeuft: 0, fehler: 1, wartet: 2, fertig: 3 };
    function rg(x) { return x.status in rang ? rang[x.status] : 9; }
    alle.sort(function (a, b) { return rg(a) - rg(b) || (a.t || 0) - (b.t || 0); });
    var html = '';
    alle.slice(0, 60).forEach(function (m) {
      var p = m.status === 'fertig' ? '✓' : m.status === 'fehler' ? '⚠ nochmal' : m.status === 'laeuft'
        ? Math.min(99, Math.floor(((m.pos || 0) + (m._live || 0)) / (m.size || 1) * 100)) + ' %' : 'wartet';
      var farbe = m.status === 'fertig' ? 'var(--accent)' : m.status === 'fehler' ? '#c0392b' : 'var(--muted)';
      var n = String(m.name || ''); if (n.length > 26) n = n.slice(0, 24) + '…';
      html += '<div style="display:flex;gap:8px;justify-content:space-between;font-size:13px;line-height:1.45;padding:3px 0;border-bottom:1px solid rgba(127,127,127,.15)">'
        + '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text)">' + esc(n) + ' <span style="color:var(--muted)">→ ' + esc(m.zielName || 'Sonstiges') + '</span></span>'
        + '<b style="flex:none;color:' + farbe + ';font-weight:600">' + p + '</b></div>';
    });
    if (alle.length > 60) html += '<div style="font-size:13px;color:var(--muted);padding-top:4px">… und ' + (alle.length - 60) + ' weitere</div>';
    el.innerHTML = html;
  };
  function esc(t) { return String(t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  Hoch.speicherHinweis = 'Achtung: Dieser Browser kann die Fotos nicht zwischenspeichern (z. B. privater Modus). Bitte die Seite bis zum Ende offen lassen.';
  Hoch.mb = function (b) { return b >= 1073741824 ? (b / 1073741824).toFixed(1).replace('.', ',') + ' GB' : b >= 1048576 ? Math.round(b / 1048576) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; };
  Hoch.rest = function (s) { if (s == null) return ''; if (s < 50) return 'gleich fertig'; var mi = Math.round(s / 60); return 'noch ca. ' + (mi <= 1 ? '1 Minute' : mi + ' Minuten'); };
  // Text für den Fortschritt, gleich in Formular und Hochladen-Seite.
  Hoch.zeile = function (st) {
    if (!st.dateien) return '';
    if (st.fertig >= st.dateien) return 'Alle ' + st.dateien + ' Dateien sind angekommen.';
    if (st.fehler && !st.laeuft) return st.fertig + ' von ' + st.dateien + ' Dateien angekommen · ' + st.fehler + ' hängen noch';
    var t = st.fertig + ' von ' + st.dateien + ' Dateien · ' + Hoch.mb(st.fertigBytes) + ' von ' + Hoch.mb(st.bytes);
    if (st.wartetAufNetz) return t + ' · Verbindung kurz weg, es geht von selbst weiter';
    var r = Hoch.rest(st.restSek); return r ? t + ' · ' + r : t;
  };
  // Kleine Leiste unten, solange vor dem Absenden schon hochgeladen wird: man sieht, dass es läuft, und muss nichts tun.
  Hoch.pille = function (hoch, st, aus) {
    var el = document.getElementById('hwmHochPille');
    var zw = hoch.eintraege.filter(function (m) { return m.zwischen; }).length;
    if (aus || !zw || !st.dateien) { if (el) el.style.display = 'none'; return; }
    if (!el) {
      el = document.createElement('div'); el.id = 'hwmHochPille'; el.setAttribute('role', 'status');
      el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:calc(10px + env(safe-area-inset-top,0px));z-index:350;max-width:calc(100% - 24px);'
        + 'background:#fff;color:#1a1a1a;border:1px solid rgba(0,0,0,.08);box-shadow:0 8px 24px rgba(0,0,0,.14);border-radius:999px;padding:8px 14px 8px 12px;'
        + 'font:500 13px/1.3 system-ui,-apple-system,sans-serif;display:flex;align-items:center;gap:9px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none';
      el.innerHTML = '<span style="flex:none;width:44px;height:6px;border-radius:3px;background:rgba(0,0,0,.1);overflow:hidden"><i style="display:block;height:100%;width:0;background:#1f8a4c;border-radius:3px;transition:width .4s"></i></span><span></span>';
      document.body.appendChild(el);
    }
    el.style.display = 'flex';
    el.firstChild.firstChild.style.width = st.prozent + '%';
    el.lastChild.textContent = st.fertig >= st.dateien ? '✓ Alle ' + st.dateien + ' Dateien sind schon hochgeladen'
      : (st.wartetAufNetz ? 'Verbindung kurz weg · geht von selbst weiter' : 'Fotos laden schon hoch · ' + st.fertig + ' von ' + st.dateien + ' · ' + st.prozent + ' %');
  };
  // Vorschaubilder auch nacheinander entpacken: 100 Handyfotos zugleich können Safari den Tab abschießen (= „rausgeflogen“).
  Hoch.nacheinander = nacheinander;
  Hoch.version = '2026-12-14';
  w.HWMHoch = Hoch;
})(window);
